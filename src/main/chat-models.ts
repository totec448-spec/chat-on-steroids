import { REASONING_EFFORTS } from '../shared/session.js';
/** Successful account choices survive restart; request/opening authority never does. */
import { randomUUID } from 'node:crypto';
import { wakeBrowserWork } from './browser-wake.js';
import { z } from 'zod';
import { logInfo } from './logger.js';
import type { ChatModelCatalog } from '../shared/chat-models.js';
import { readDurable, writeDurableNow, writeDurableSoon } from './durable.js';
const observation = z.object({
  nonce: z.string().uuid(),
  error: z.enum(['picker_unavailable', 'picker_close_failed', 'model_unconfirmed', 'power_unknown', 'power_unconfirmed', 'power_changed', 'restore_failed', 'inspection_failed', 'versions_skipped']).optional(),
  models: z.array(z.object({
    id: z.string().min(1).max(80).regex(/^[a-zA-Z0-9._-]+$/),
    label: z.string().trim().min(1).max(80),
    efforts: z.array(z.enum(REASONING_EFFORTS)).max(REASONING_EFFORTS.length),
    aliases: z.array(z.string().min(1).max(80).regex(/^[a-zA-Z0-9._-]+$/)).max(20).optional()
  }).strict()).min(1).max(20).nullable()
}).strict();
const progress = z.object({
  nonce: z.string().uuid(),
  waiting: z.enum(['generating', 'input_busy', 'draft', 'attachments', 'composer_missing', 'composer_hidden',
    'inspection_busy', 'page_unreachable', 'page_changed', 'opening', 'inspecting', 'inspection_failed', 'result_unconfirmed', 'picker_unreadable'])
}).strict();
const waitingReasons: Record<z.infer<typeof progress>['waiting'], string> = {
  generating: 'ChatGPT is still generating. The running response is left untouched.',
  input_busy: 'Waiting for the current browser input operation to finish.',
  draft: 'An unsent browser draft is protected. Discovery needs an empty composer.',
  attachments: 'Browser attachments are protected. Discovery needs an empty composer.',
  composer_missing: 'Waiting for the ChatGPT composer to finish loading.',
  composer_hidden: 'The ChatGPT composer is hidden. Close native settings or dialogs to use this tab.',
  inspection_busy: 'The native model picker is already being inspected.',
  page_unreachable: 'The browser extension has not answered the page readiness check.',
  page_changed: 'The discovery page changed or closed. Retry to start a new inspection.',
  opening: 'Opening one separate discovery page. Existing chats are left untouched.',
  inspecting: 'Reading the native model versions and restoring the original selection.',
  inspection_failed: 'The browser model inspection did not complete.',
  result_unconfirmed: 'The model inspection returned without an accepted catalog.',
  picker_unreadable: 'The open chats show no readable model picker. Refresh opens a separate discovery page.'
};
let lastProblem: string | null = null;
let catalog: ChatModelCatalog = { state: 'unknown', requestedAt: null, observedAt: null, models: [] };
let request: { nonce: string; expiresAt: number; allowOpen: boolean } | null = null;
let deadline: ReturnType<typeof setTimeout> | null = null;
let launch: { nonce: string; allowOpen: boolean; work: Promise<void> } | null = null;
// The browser must never inspect a retained catalog until an unfinished native
// Refresh is durably marked unverified. A pending request is process-local; only
// the failure fence is restored, never the nonce or browser-open permission.
let refreshFence: { nonce: string; ready: boolean; work: Promise<boolean> } | null = null;
// A missing-page startup may exhaust the first passive inspection before any ChatGPT
// document exists. Once a chosen open page reports itself, allow exactly one more
// non-opening inspection in that failure episode, not a wake/reconnect retry loop.
let unavailablePageReturnRetried = false;
let changed = (): void => {};
let wake: ((nonce: string, allowOpen: boolean) => Promise<void>) | null = null;
export async function restoreChatModels(): Promise<void> {
  const saved = z.object({
    observedAt: z.number().finite().positive(),
    models: observation.shape.models.unwrap(),
    // Only an actual failed native refresh can mark previously observed choices
    // unverified. A restart must not turn that failure into a fresh denial of a
    // requested Resume/Wake model or reasoning effort.
    refreshFailed: z.boolean().optional()
  }).strict().safeParse(await readDurable('chat-models'));
  if (!saved.success || request || catalog.state !== 'unknown') return;
  const models = saved.data.models;
  if (new Set(models.map(model => model.id)).size !== models.length || models.some(model => new Set(model.efforts).size !== model.efforts.length)) return;
  catalog = { state: 'ready', requestedAt: null, observedAt: saved.data.observedAt, models,
    ...(saved.data.refreshFailed === true ? {
      error: 'The previous ChatGPT model refresh was not confirmed. Retained choices are not fresh model availability evidence.'
    } : {}) };
}
function failed(error: string): void {
  catalog = { ...catalog, state: catalog.models.length ? 'ready' : 'unavailable', waiting: undefined, error };
  if (catalog.models.length > 0 && catalog.observedAt !== null) {
    // Persist only the failed-refresh fence; never persist a nonce, browser
    // authority or permission to open a page. A later successful native
    // observation/selection writes the unmarked catalog again.
    writeDurableSoon('chat-models', { observedAt: catalog.observedAt, models: catalog.models, refreshFailed: true });
  }
}
/** The HTTP completion receipt must not acknowledge a retained failed refresh
 * before its crash-recovery fence has reached disk. The ordinary synchronous
 * model observer still supports non-terminal progress; only the exact terminal
 * failure needs this additional durable barrier.
 */
export async function persistFailedChatModelRefreshNow(): Promise<void> {
  if (!catalog.models.length || catalog.observedAt === null || !catalog.error) return;
  await writeDurableNow('chat-models', {
    observedAt: catalog.observedAt, models: catalog.models, refreshFailed: true
  });
}
export function configureChatModelDiscovery(options: { changed: () => void; wake: (nonce: string, allowOpen: boolean) => Promise<void> }): void { changed = options.changed; wake = options.wake; }
function scheduleDeadline(at: number): void {
  if (deadline) clearTimeout(deadline);
  deadline = setTimeout(() => { deadline = null; expire(); changed(); wakeBrowserWork(); }, Math.max(0, at - Date.now()));
  deadline.unref?.();
}
function expire(): void {
  if (request && Date.now() >= request.expiresAt) {
    logInfo(`model discovery expired id=${request.nonce}`); request = null;
    failed(`Model discovery timed out. ${lastProblem ?? catalog.waiting ?? 'Check the browser extension and the signed-in ChatGPT page, then retry.'}`);
  }
}
export function getChatModels(): ChatModelCatalog {
  expire(); return structuredClone(catalog);
}
/** A fresh-chat Send may reuse catalog evidence its native selection already read. */
export function wantsSelectionCatalog(): boolean {
  expire();
  if (request || catalog.observedAt === null || !catalog.models.length) return false;
  // A failed native Refresh invalidates the *authority* of a formerly fresh
  // catalog, not the models retained for display. A later authorized Send can
  // give us positive native-picker evidence immediately, even if the retained
  // observation is only seconds old. Without this, the 1h refresh threshold
  // prevents that evidence from repairing the durable failure across restarts.
  if (catalog.error) return true;
  const age = Date.now() - catalog.observedAt;
  return age < 0 || age >= 60 * 60_000;
}
/** Called only after the exact fresh-chat input claim authorizes Send. No discovery request is created. */
export function observeSelectionCatalog(raw: unknown): boolean {
  if (!wantsSelectionCatalog()) { logInfo('model discovery selection observation skipped reason=catalog_not_stale_or_request_pending'); return false; }
  const parsed = observation.shape.models.safeParse(raw);
  const models = parsed.success ? parsed.data : null;
  if (!models || new Set(models.map(model => model.id)).size !== models.length ||
      models.some(model => !model.efforts.length || new Set(model.efforts).size !== model.efforts.length)) {
    logInfo('model discovery selection observation skipped reason=invalid_catalog'); return false;
  }
  catalog = { ...catalog, state: 'ready', models, observedAt: Date.now(), waiting: undefined, error: undefined };
  writeDurableSoon('chat-models', { observedAt: catalog.observedAt, models });
  logInfo(`model discovery observed models=${models.length} reason=fresh chat selection`);
  changed(); return true;
}
export function requestChatModels(allowOpen = true): ChatModelCatalog {
  expire();
  if (!request) {
    const now = Date.now(); request = { nonce: randomUUID(), expiresAt: now + 120000, allowOpen };
    logInfo(`model discovery requested id=${request.nonce}`);
    lastProblem = null;
    catalog = { ...catalog, state: 'pending', requestedAt: now, waiting: undefined, error: undefined };
    scheduleDeadline(request.expiresAt);
    changed();
    wakeBrowserWork();
  } else if (allowOpen && !request.allowOpen) {
    // Explicit refresh promotes the existing nonce once. Time spent waiting for the
    // companion during passive startup must not consume the user's inspection budget.
    request.allowOpen = true;
    request.expiresAt = Date.now() + 120000;
    scheduleDeadline(request.expiresAt);
    changed();
    wakeBrowserWork();
  }
  return getChatModels();
}
function prepareRefreshFence(): { nonce: string; ready: boolean; work: Promise<boolean> } | null {
  if (!request || catalog.observedAt === null || !catalog.models.length) return null;
  if (refreshFence?.nonce === request.nonce) return refreshFence;
  const nonce = request.nonce;
  const entry: { nonce: string; ready: boolean; work: Promise<boolean> } = {
    nonce, ready: false, work: Promise.resolve(false)
  };
  const retained = { observedAt: catalog.observedAt, models: catalog.models, refreshFailed: true };
  entry.work = writeDurableNow('chat-models', retained).then(() => {
    entry.ready = true;
    if (request?.nonce === nonce) { changed(); wakeBrowserWork(); }
    return true;
  }, () => {
    // No browser could have received this nonce through /status or the wake
    // dispatch. Revoke it rather than opening the native picker without a fence.
    if (request?.nonce === nonce) {
      request = null;
      if (deadline) clearTimeout(deadline); deadline = null;
      failed('Model refresh could not start because the local state was not saved. Retry after restoring local storage.');
      changed(); wakeBrowserWork();
    }
    return false;
  });
  refreshFence = entry;
  return entry;
}
/** A /status reply never offers a Refresh nonce until its retained catalog has
 * a committed crash fence. Disk I/O stays off the maintenance response path.
 */
export function offerPendingChatModelRequest(): { nonce: string; expiresAt: number; allowOpen: boolean } | null {
  expire();
  const current = request;
  if (!current) return null;
  const fence = prepareRefreshFence();
  return !fence || (fence.nonce === current.nonce && fence.ready) ? { ...current } : null;
}
/** An explicit UI request starts only the local browser bridge, never MCP/tunnel exposure. */
export async function startChatModelDiscovery(allowOpen = true): Promise<ChatModelCatalog> {
  // Showing an existing app window is neither a refresh nor permission to open Chrome.
  if (!allowOpen && catalog.state !== 'unknown') return getChatModels();
  requestChatModels(allowOpen);
  const nonce = request!.nonce;
  if (!launch || launch.nonce !== nonce || (request!.allowOpen && !launch.allowOpen)) {
    const previous = launch?.nonce === nonce ? launch.work : null;
    const attempt = { nonce, allowOpen: request!.allowOpen, work: Promise.resolve() };
    const work = (async () => {
      try {
        if (previous) await previous;
        if (request?.nonce !== nonce) return;
        const fence = prepareRefreshFence();
        if (fence && (!await fence.work || request?.nonce !== nonce)) return;
        if (!wake) throw new Error('Model discovery is not ready');
        await wake(nonce, attempt.allowOpen);
        // Wake dispatch is separate from the exact model_catalog completion receipt.
        logInfo(`model discovery browser wake dispatched id=${nonce}`);
      }
      catch (error) {
        if (request?.nonce !== nonce) return;
        request = null;
        if (deadline) clearTimeout(deadline); deadline = null;
        failed(`${(error as Error).message}. Retry model discovery.`.slice(0, 240));
        changed(); wakeBrowserWork();
      }
    })();
    attempt.work = work;
    launch = attempt;
    void work.finally(() => { if (launch === attempt) launch = null; });
  }
  // The request deadline and observation own completion. OS wake is only dispatch;
  // an unresolved handoff must never hold the renderer's Refresh/Send promise.
  await Promise.resolve();
  return getChatModels();
}
const unofferedAsked = new Set<string>();
/**
 * A choice saved in Settings that the stored catalog does not offer may be newer than the catalog:
 * a restored catalog is never observed again on its own, so one saved before a rollout hid the new
 * model for good. Asks an already open ChatGPT page, never a new browser, once per saved choice; a
 * fresh catalog that still lacks it is the account's answer, not a reason to ask again.
 */
export function refreshForUnoffered(saved: string): void {
  if (catalog.observedAt === null || unofferedAsked.has(saved)) return;
  unofferedAsked.add(saved);
  requestChatModels(false);
}
export function pendingChatModelRequest(): { nonce: string; expiresAt: number; allowOpen: boolean } | null {
  expire(); return request ? { ...request } : null;
}
export function observeChatModels(raw: unknown): boolean {
  expire();
  const pending = progress.safeParse(raw);
  if (pending.success) {
    if (!request || pending.data.nonce !== request.nonce) return false;
    const waiting = waitingReasons[pending.data.waiting];
    if (!['opening', 'inspecting'].includes(pending.data.waiting)) lastProblem = waiting;
    if (catalog.waiting !== waiting) {
      catalog = { ...catalog, waiting };
      logInfo(`model discovery waiting id=${request.nonce} reason=${pending.data.waiting}`);
      changed();
    }
    return true;
  }
  const parsed = observation.safeParse(raw);
  if (!parsed.success || !request || parsed.data.nonce !== request.nonce) return false;
  const models = parsed.data.models;
  if (models && (new Set(models.map(model => model.id)).size !== models.length ||
    models.some(model => new Set(model.efforts).size !== model.efforts.length))) return false;
  logInfo(`model discovery observed id=${request.nonce} models=${models?.length ?? 0} elapsed_ms=${Date.now() - (catalog.requestedAt ?? Date.now())} error=${parsed.data.error ?? 'none'}`);
  const error = parsed.data.error === 'picker_unavailable'
    ? 'ChatGPT\'s native model picker could not be read. Check the loaded ChatGPT page in the selected browser, close native dialogs, then retry.'
    : parsed.data.error === 'restore_failed' ? 'The original ChatGPT model selection could not be restored. Check the native picker before retrying.'
    : parsed.data.error === 'picker_close_failed' ? 'The native ChatGPT model picker did not close. Close it before retrying.'
    : 'ChatGPT model choices could not be confirmed. Check the native picker in the selected browser, then retry.';
  if (models) {
    catalog = { ...catalog, state: 'ready', models, observedAt: Date.now(), waiting: undefined, error: undefined };
    unavailablePageReturnRetried = false;
    writeDurableSoon('chat-models', { observedAt: catalog.observedAt, models });
  } else failed(error);
  request = null;
  if (deadline) clearTimeout(deadline); deadline = null;
  changed(); wakeBrowserWork(); return true;
}
export function resetChatModelsForTests(): void {
  if (deadline) clearTimeout(deadline); deadline = null; launch = null;
  request = null; refreshFence = null; lastProblem = null; unavailablePageReturnRetried = false; unofferedAsked.clear(); catalog = { state: 'unknown', requestedAt: null, observedAt: null, models: [] };
}

/**
 * An authenticated /activity report proves that a previously absent ChatGPT page
 * exists now. The failed startup request did not prove the account lacks models.
 * Reinspect *only existing pages* once after the exact page-unreachable failure;
 * never open another tab, grant a Send, or loop on repeated heartbeat/reconnects.
 */
export function retryPassiveCatalogOnPageReturn(): boolean {
  expire();
  if (request || unavailablePageReturnRetried || catalog.state !== 'unavailable' ||
      catalog.models.length > 0 || lastProblem !== waitingReasons.page_unreachable) return false;
  unavailablePageReturnRetried = true;
  logInfo('model discovery: existing ChatGPT page returned after unreachable startup; retrying passive catalog once without opening a tab');
  requestChatModels(false);
  return true;
}
