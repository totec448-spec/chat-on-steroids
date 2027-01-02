import { REASONING_EFFORTS } from '../shared/session.js';
/** Successful account choices survive restart; request/opening authority never does. */
import { randomUUID } from 'node:crypto';
import { wakeBrowserWork } from './browser-wake.js';
import { z } from 'zod';
import { logInfo } from './logger.js';
import type { ChatModelCatalog } from '../shared/chat-models.js';
import { readDurable, writeDurableSoon, writeDurableNow } from './durable.js';
/** Separate receipt: older builds must continue to parse the exact two-field catalog. */
const failedRefreshName = 'chat-model-refresh';
const failedRefreshReceipt = z.object({
  observedAt: z.number().finite().positive(),
  failed: z.literal(true)
}).strict();
const restoredFailureMessage = 'ChatGPT model choices could not be confirmed. Check the native picker in the selected browser, then retry.';
const observation = z.object({
  nonce: z.string().uuid(),
  error: z.enum(['picker_unavailable', 'picker_close_failed', 'model_unconfirmed', 'power_unknown', 'power_unconfirmed', 'power_changed', 'restore_failed', 'inspection_failed', 'versions_skipped']).optional(),
  // The locked Instant fallback was accepted (#2571); a note beside the models, never a failure, and independent of `error`.
  instantFallback: z.literal(true).optional(),
  // Version rows that could not be read during discovery (#2571): short names only, never chat text.
  skippedVersions: z.array(z.string().trim().min(1).max(80).regex(/^[\p{L}\p{N}._: -]+$/u)).max(20).optional(),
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
let changed = (): void => {};
let wake: ((nonce: string, allowOpen: boolean) => Promise<void>) | null = null;
/** One fresh-chat selection probe per stale catalog or settled failure episode. */
let selectionOfferInputId: string | null = null;
export async function restoreChatModels(): Promise<void> {
  const saved = z.object({ observedAt: z.number().finite().positive(), models: observation.shape.models.unwrap() }).strict().safeParse(await readDurable('chat-models'));
  if (!saved.success || request || catalog.state !== 'unknown') return;
  const models = saved.data.models;
  if (new Set(models.map(model => model.id)).size !== models.length || models.some(model => new Set(model.efforts).size !== model.efforts.length)) return;
  const failure = failedRefreshReceipt.safeParse(await readDurable(failedRefreshName));
  if (request || catalog.state !== 'unknown') return;
  const restoredFailure = failure.success && failure.data.observedAt === saved.data.observedAt;
  catalog = { state: 'ready', requestedAt: null, observedAt: saved.data.observedAt, models,
    ...(restoredFailure ? { error: restoredFailureMessage } : {}) };
  if (restoredFailure) logInfo('model discovery restored retained choices after a settled failed refresh');
}
function failed(error: string): void {
  catalog = { ...catalog, state: catalog.models.length ? 'ready' : 'unavailable', waiting: undefined, error };
  selectionOfferInputId = null;
  // A crash during an unfinished refresh is not evidence of failure. Only settled
  // failures acquire this receipt; expiry/launch failures have no HTTP ACK to wait for.
  if (catalog.observedAt !== null && catalog.models.length)
    writeDurableSoon(failedRefreshName, { observedAt: catalog.observedAt, failed: true });
}
/** HTTP must not ACK a settled failure until the sidecar is atomic on disk. */
export async function persistFailedChatModelRefresh(): Promise<void> {
  if (catalog.error && catalog.observedAt !== null && catalog.models.length)
    await writeDurableNow(failedRefreshName, { observedAt: catalog.observedAt, failed: true });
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
  if (request || catalog.observedAt === null || !catalog.models.length || selectionOfferInputId !== null) return false;
  const age = Date.now() - catalog.observedAt;
  return Boolean(catalog.error) || age < 0 || age >= 60 * 60_000;
}
/** Claim the one passive catalog read only when a real eligible fresh Send is claimed. */
export function claimSelectionCatalogOffer(inputId: string): boolean {
  if (!wantsSelectionCatalog()) return false;
  selectionOfferInputId = inputId;
  logInfo('model discovery selection observation offered reason=stale_or_failed_catalog_once');
  return true;
}
/** Called only after the exact fresh-chat input claim authorizes Send. No discovery request is created. */
export function observeSelectionCatalog(raw: unknown, inputId?: string): boolean {
  const offered = inputId === undefined ? wantsSelectionCatalog() :
    selectionOfferInputId === inputId && request === null;
  if (!offered) { logInfo('model discovery selection observation skipped reason=catalog_not_stale_or_request_pending'); return false; }
  const parsed = observation.shape.models.safeParse(raw);
  const models = parsed.success ? parsed.data : null;
  if (!models || new Set(models.map(model => model.id)).size !== models.length ||
      models.some(model => !model.efforts.length || new Set(model.efforts).size !== model.efforts.length)) {
    logInfo('model discovery selection observation skipped reason=invalid_catalog'); return false;
  }
  catalog = { ...catalog, state: 'ready', models, observedAt: Math.max(Date.now(), (catalog.observedAt ?? 0) + 1), waiting: undefined, error: undefined };
  selectionOfferInputId = null;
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
  logInfo(`model discovery observed id=${request.nonce} models=${models?.length ?? 0} elapsed_ms=${Date.now() - (catalog.requestedAt ?? Date.now())} error=${parsed.data.error ?? 'none'}${parsed.data.instantFallback ? ' instant_fallback=true' : ''}${parsed.data.skippedVersions?.length ? ` skipped_versions=${parsed.data.skippedVersions.join(',')}` : ''}`);
  const error = parsed.data.error === 'picker_unavailable'
    ? 'ChatGPT\'s native model picker could not be read. Check the loaded ChatGPT page in the selected browser, close native dialogs, then retry.'
    : parsed.data.error === 'restore_failed' ? 'The original ChatGPT model selection could not be restored. Check the native picker before retrying.'
    : parsed.data.error === 'picker_close_failed' ? 'The native ChatGPT model picker did not close. Close it before retrying.'
    : 'ChatGPT model choices could not be confirmed. Check the native picker in the selected browser, then retry.';
  if (models) {
    catalog = { ...catalog, state: 'ready', models, observedAt: Math.max(Date.now(), (catalog.observedAt ?? 0) + 1), waiting: undefined, error: undefined };
    selectionOfferInputId = null;
    writeDurableSoon('chat-models', { observedAt: catalog.observedAt, models });
  } else failed(error);
  request = null;
  if (deadline) clearTimeout(deadline); deadline = null;
  changed(); wakeBrowserWork(); return true;
}
export function resetChatModelsForTests(): void {
  if (deadline) clearTimeout(deadline); deadline = null; launch = null;
  request = null; lastProblem = null; selectionOfferInputId = null; unofferedAsked.clear(); catalog = { state: 'unknown', requestedAt: null, observedAt: null, models: [] };
}
