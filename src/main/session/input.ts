import { REASONING_EFFORTS, workSequence } from '../../shared/session.js';
/** User-authored input has one durable owner across browser and MCP delivery.
 * A claimed browser send is never automatically retried: losing the ACK is ambiguous.
 * Tool delivery repeats under a stable message id until a later request proves receipt.
 */
import { z } from 'zod';
import { getChatModels } from '../chat-models.js';
import { noteAutomaticReply } from './automatic-replies.js';
import { clearOwedContinue, type OwedAuthority } from '../owed-continue.js';
import { authoredTextOf, browserInputModel, manualInput, queuedFollowup, MAX_INPUT_IMAGES, type InputImage } from '../../shared/input.js';
import type { SessionSummary } from '../../shared/session.js';
import { getConfig } from '../config.js';
import { randomUUID } from 'node:crypto';
import { userTitle } from './title.js';
import { readDurable, writeDurableNow, writeDurableSoon } from '../durable.js';
import { getSession, findSessionByConversation, createSession, deleteSession, rebindSession, conversationWasSuperseded, readRecentEvents, listUsageSessions, turnHasMcpCall, questionHasMcpCall, sessionDirectoryMissing, readCompletedFinal, readLatestUserMessage, readEvents, withSessionMutationFence, afterStopQuestionState } from './store.js';
import { assertSessionNotRemoving } from './removal.js';
import { noteEditReplacement, noteEditReplacements } from './edits.js';
import { userPromptText } from '../../shared/user-prompt.js';
import type { SessionEvent } from '../../shared/session.js';
import { assignSessionProject, getProject, getSessionProject, localProjectPath, projectWorkspace } from '../projects.js';
import { isChatBlocked } from './blocked-chats.js';
import { wakeBrowserWork } from '../browser-wake.js';
import os from 'node:os';
import { logInfo, logWarn } from '../logger.js';
import { noteChatOrigin } from './recorder.js';
import { seedBranchHistory } from './branch-history.js';
import { DEFAULT_HELPER_CHAT_MODEL, isAstraModel, isProModel, isPickerRow, isProviderSlug } from '../../shared/chat-models.js';
import { inFlightToolCalls } from '../mcp/call-context.js';
import { automaticPauseRefusal, automaticSendRefusal } from '../chats-at-once.js';
import { automaticFinishEnabled, goalDrivingMode, consumeGoalReplyForInputNow } from '../goal.js';
import { finishInstruction } from '../../shared/finish.js';
import { QUEUE_WAIT_REASONS, queueWaitLogText, visibleQueueWait, type QueueWaitReason } from '../../shared/queue-wait.js';
import { CONVERSATION_DELETED } from '../../shared/chat-error.js';
import { attachmentSchema, validateInputAttachments, normalizeInputAttachments } from './input-attachments.js';
import { MAX_CHATGPT_MESSAGE_CHARS } from '../../shared/user-prompt.js';
import type { PromptLimits } from './prompt.js';
import { BROWSER_PICKUP_ATTEMPT_LIMIT, BROWSER_PICKUP_MAX_ATTEMPTS, recoveryMessage, recoveryBusyMs, rotationMessage } from '../../shared/recovery.js';
import { invokedSkills } from '../../shared/skill-invocation.js';
import { SKILL_ID_PATTERN } from '../../shared/skills.js';
import { autoSelectManagedSkills } from '../skill-routing.js';
import { SEND_CHECK_RETRY_MS, type SendCheckKind } from '../send-check.js';
import { asksForImage } from './image-request.js';
import { readyForWake, wakeIsHeld } from '../worker-archive.js';

/** ChatGPT's own conversation and message ids; synthetic interim ids never name a branch point. */
const NATIVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const inputArgs = z.object({
  projectId: z.string().uuid().nullable().optional(),
  automation: z.enum(['off', 'goal', 'loop']).optional(),
  loopAfterTurn: z.boolean().optional(),
  objective: z.string().trim().max(16000).optional(),
  /** Which existing field holds the human request, before generated workflow wrapping. */
  authoredSource: z.enum(['text', 'objective', 'none']).optional(),
  /** Sent with /image (#1701): the person asked for a picture, so it goes without the Core mention. */
  imageRequest: z.literal(true).optional(),
  stages: z.array(z.string().trim().min(1).max(16000)).max(11).optional(),
  images: z.array(z.object({ name: z.string().min(1).max(110), dataUrl: z.string().max(512100).regex(/^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/) })).max(MAX_INPUT_IMAGES).optional(),
  attachments: z.array(attachmentSchema).max(20).optional(),
  /** User selected the next exact local-tool response, even before the first call. */
  delivery: z.literal('tool').optional(),
  attachmentDelivery: z.literal('tool').optional(),
  id: z.string().uuid(),
  sessionId: z.string().min(8).max(64).nullable(),
  text: z.string().trim().min(1).max(MAX_CHATGPT_MESSAGE_CHARS),
  mode: z.enum(['auto', 'after-turn', 'finish']),
  afterTurn: z.boolean().optional(),
  dueAt: z.number().int().nonnegative(),
  model: z.string().max(80).nullable(),
  reasoningEffort: z.enum(REASONING_EFFORTS).nullable(),
  /**
   * Branch in new chat (#482): this first message of a new chat is sent into ChatGPT's own branch
   * of `conversationId` at the exact native reply `messageId`, made by the page just before Send.
   */
  branch: z.object({
    sessionId: z.string().min(8).max(64),
    conversationId: z.string().regex(NATIVE_ID),
    messageId: z.string().regex(NATIVE_ID)
  }).strict().optional(),
  /**
   * Edit & resubmit (#365): this message replaces the chat's question `messageId` through ChatGPT's
   * own edit, which keeps the old version beside it and continues the chat from the new one.
   */
  edit: z.object({ messageId: z.string().regex(NATIVE_ID) }).strict().optional(),
  /** Scheduled runs (#1826): this message is a run of the chat's schedule, due at `dueAt`; `late` when it went out after a missed time. */
  scheduled: z.object({ scheduleId: z.string().uuid(), dueAt: z.number().int().nonnegative(), late: z.boolean() }).strict().optional(),
  /** Sent by the person from somewhere else: a reply to a Telegram notification (Haz on #1990). Main sets it, never the window. */
  via: z.literal('telegram').optional()
});
export type InputArgs = z.infer<typeof inputArgs>;
const pickerProofSchema = z.object({row:z.string().refine(isPickerRow),model:z.string().refine(isProviderSlug),effort:z.enum(REASONING_EFFORTS)}).strict();
const entrySchema = inputArgs.extend({
  pickerProof: pickerProofSchema.optional(),
  /** A fresh-turn continue sent as an ordinary message after the app stopped the turn (`ui.rotateStopFallback`). */
  afterStop: z.literal(true).optional(),
  /** An edit of the chat's first question: its new version carries the chat's setup again. */
  editFramed: z.literal(true).optional(),
  /** This exact outbox row owns the first native send of its reserved local session. */
  opening: z.literal(true).optional(),
  /** An explicit retry can keep its unbound local chat instead of reserving another. */
  requestedSessionId: inputArgs.shape.sessionId.optional(),
  /** Frozen automatic routing decision. Empty means routing ran and deliberately chose none. */
  autoSkills: z.array(z.object({ id: z.string().regex(SKILL_ID_PATTERN), revision: z.string().regex(/^[0-9a-f]{64}$/i) }).strict()).max(1).optional(),
  /** Frozen image projection; authored attachment IDs remain the replay identity. */
  toolImages: inputArgs.shape.images,
  /** One after-turn pickup earned by confirmed silence or settled Thinking failed. */
  silenceBoundary: z.object({ turnId: z.string().min(1).max(256), conversationId: z.string().min(1).max(256), workSeq: z.number().int().nonnegative(), acceptedAt: z.number().nonnegative().optional(), listenUntil: z.number().nonnegative().optional(), nativeBusy: z.boolean().optional() }).optional(),
  /** The active turn at admission; its final may already be waiting in the browser journal. */
  queuedTurn: z.object({ conversationId: z.string().min(1).max(256), turnId: z.string().min(1).max(256) }).optional(),
  /** Shared unfinished-response fallback belongs to this question in every mode. */
  /** An automatic Continue the app sent on as an ordinary message (`continueAsOrdinaryMessage`). */
  continuedFrom: z.literal('recovery').optional(),
  /**
   * A new chat's tab vanished before anything reached it, and a fresh one was opened this often (max 2).
   * A damaged count reads as used up: it must never make the outbox unreadable, nor grant more tabs.
   */
  openingReopens: z.number().int().min(1).max(2).optional().catch(2),
  /**
   * The lost tab the last fresh one was granted for, as `<browser>:<tab>` (tab ids are per browser
   * session): a repeat report of it gets the same grant.
   */
  openingReopenedTab: z.string().min(1).max(220).optional().catch(undefined),
  /** The question that Continue continues, still checked until it is sent (CodeRabbit on #1960). */
  continuesQuestionId: z.string().max(200).optional(),
  recovery: z.object({ questionId: z.string(), episode: z.string().max(200).optional(), pro: z.boolean(), busyUntil: z.number(), phase: z.enum(['ready', 'stopping', 'reloading', 'resumed']), reloadOwner: z.string().optional(),
    /** First release of an unbroken run of pages withdrawing this Continue before Send (#820). */
    withdrawnSince: z.number().optional(),
    /** A page refused this Continue before claiming it, so it ended unsent; see endRecoveryInput. */
    ended: z.literal('page-final').optional() }).optional(),
  /** Exact tool-free turn this explicit browser correction may interrupt. */
  directTurn: z.object({ id: z.string().min(1).max(256), startedAt: z.number() }).optional(),
  finishOwner: z.object({ turnId: z.string().min(1).max(256), periodic: z.boolean(), mode: z.enum(['goal', 'loop']).optional(), userRequested: z.boolean().optional() }).optional(),
  requestedMode: z.enum(['auto', 'after-turn', 'finish']).optional(),
  transportIntent: z.enum(['tool', 'browser']).optional(),
  text: z.string().min(1).max(240000),
  deliveryText: z.string().min(1).max(240000).optional(),
  /** One checkpoint shares this browser send and its receipt with the user's correction. */
  companionInputId: z.string().uuid().optional(),
  /** `rotation`: the app's automatic continue that starts a fresh turn in a long one (#1402). */
  purpose: z.enum(['user', 'decision', 'rotation']).optional(),
  lifetime: z.literal('temporary-planner').optional(),
  decisionSourceSessionId: z.string().min(8).max(64).optional(),
  response: z.string().max(16000).optional(),
  state: z.enum(['queued', 'browser', 'tool', 'sent', 'cancelled', 'failed', 'decision']),
  offeredAt: z.number().optional(),
  /** Tool-result corrections remain inside their original generation in history. */
  toolTurnId: z.string().min(1).max(256).optional(),
  sendAuthorizedAt: z.number().optional(),
  requiresAuthorization: z.boolean().optional(),
  /** Null until the first pickup pass after a stale Send claim has been durably requeued. */
  rebindPickupAt: z.number().int().nonnegative().nullable().optional(),
  /** A browser pickup timeout is safely replayable only before Send authorization. */
  pickupFailedAt: z.number().optional(),
  /** One automatic retry is permitted for an exact, never-authorized browser pickup. */
  pickupRetryCount: z.number().int().nonnegative().optional(),
  /** Times a Send the page proved untaken (its exact text still in the composer) was requeued. */
  notTakenRetries: z.number().int().nonnegative().optional(),
  /** Cumulative eligible browser-pickup time for a scheduled row; held time is excluded. */
  scheduledPickupMs: z.number().int().min(0).max(60_000).optional(),
  /** Start of the current continuously eligible scheduled browser-pickup window. */
  scheduledPickupSince: z.number().int().nonnegative().optional(),
  /** Browser reload budget for this exact queued input; survives app restart. */
  pickupRecovery: z.object({ attempts: z.number().int().min(0).max(BROWSER_PICKUP_ATTEMPT_LIMIT),
    nextAt: z.number().int().positive().optional(), stoppedAt: z.number().int().positive().optional() }).optional(),
  cancelledByUser: z.literal(true).optional(),
  /** A tool handout whose record a person retired (#2440): it keeps its history entry, never a receipt. */
  dismissedHandout: z.literal(true).optional(),
  error: z.string().max(200).optional(),
  owner: z.string().nullable(),
  createdAt: z.number(),
  conversationId: z.string().nullable(),
  deliveredSessionId: z.string().min(8).max(64).nullable().optional(),
  messageId: z.string().min(1).max(256).optional(),
  deliveredAt: z.number().optional(),
  stagesApplied: z.boolean().optional(),
  historyRecorded: z.boolean().optional(),
  /** Canonical message exists even when optional image assets could not be saved. */
  historyAnchored: z.boolean().optional(),
  /** Store origin proving the canonical row was committed; never a wall-clock guess. */
  historySeq: z.number().int().positive().optional(),
  completedTurnId: z.string().max(256).optional(),
  queueOrder: z.number().int().nonnegative().optional(),
  /** #1794: the send check held this automatic send; it is asked again from `nextAt`. */
  sendCheck: z.object({ attempt: z.number().int().positive(), nextAt: z.number(), reason: z.string().max(200), answered: z.boolean() }).optional(),
  /** Shown, never saved: this automatic send waits for a free slot or ChatGPT's pause (#1694). */
  slotWait: z.enum(['slots', 'paused']).optional(),
  /** Shown, never saved: why this queued message is not on its way yet, when the queue can tell. */
  waitReason: z.enum(QUEUE_WAIT_REASONS).optional(),
  /**
   * "Chats working at once" holds this message back (#1694): `at` is the last time it did (refreshed
   * while `open`) or when the hold ended. The app never offered it meanwhile, so the one-minute
   * pickup deadline counts from `at`; saved, so a restart keeps it (CodeRabbit on #2051).
   */
  slotHold: z.object({ at: z.number(), open: z.boolean() }).optional(),
  /**
   * A page has this message and holds it back until its own turn ends (2026-11-03): ChatGPT still
   * answering, a turn the page still holds, or a running tool call. The browser did pick it up, so
   * the one-minute pickup deadline counts from the last such hold, and the queue says why it waits.
   */
  pageHold: z.object({ reason: z.enum(['still-answering', 'turn-held', 'tool-running']), at: z.number(),
    /** The chat whose page holds it; a hold counts only while the message still goes there (CodeRabbit on #2054). */
    conversationId: z.string().nullable().optional(),
    /** When the window was last told, so its wording is refreshed before it lapses (CodeRabbit on #2054). */
    toldAt: z.number().optional() }).optional()
});
export type InputEntry = z.infer<typeof entrySchema>;

/**
 * Which kind of automatic send a row is for the send check (#1794), or null for one a person sent,
 * which is never asked about. Finish replies are asked before they are filed, as they can also
 * reach ChatGPT in a tool result.
 */
export function automaticSendKind(row: Pick<InputEntry, 'recovery' | 'purpose' | 'afterStop' | 'scheduled' | 'continuedFrom'>): SendCheckKind | null {
  // An automatic Continue sent as an ordinary message is still the app's own send (CodeRabbit on #1960).
  if (row.recovery || row.continuedFrom === 'recovery') return 'continue';
  if (row.purpose === 'rotation' || row.afterStop) return 'fresh-turn';
  if (row.scheduled) return 'scheduled';
  return null;
}

/**
 * Whether "Chats working at once" (#1694) applies: only the app's own sends wait. A message the
 * person sent, and a finish step they asked for, never do. The Goal helper's own question belongs
 * to a Goal step that was already admitted at /goal/draft.
 */
function slotGated(row: InputEntry): boolean {
  return automaticSendKind(row) !== null || (!!row.finishOwner && row.finishOwner.userRequested !== true);
}
/** Why each automatic send waits for a slot now, for its row and the offer log; never saved. */
const slotWaits = new Map<string, string>();
/** How often a held message's saved `slotHold` is refreshed: well inside the one-minute pickup deadline. */
const SLOT_HELD_REFRESH_MS = 15_000;
function noteSlotWait(id: string, reason: string | null): void {
  const before = slotWaits.get(id);
  if (reason === null) {
    if (before !== undefined) { slotWaits.delete(id); logInfo(`input ${id}: a slot is free; the automatic send goes out`); deliveryHooks?.changed(); }
    return;
  }
  if (before === reason) return;
  slotWaits.set(id, reason);
  // Once per kind of wait (a slot, or ChatGPT's pause), not per poll or per count.
  const kind = (text: string) => text.startsWith('ChatGPT asked to slow down') ? 'paused' : 'slots';
  if (before === undefined || kind(before) !== kind(reason)) logInfo(`input ${id} waits: ${queueWaitLogText('slot', reason)}`);
  deliveryHooks?.changed();
}

/** Held by the send check until its next ask; clearing the check's address releases it at once. */
export function heldBySendCheck(row: InputEntry, now = Date.now()): boolean {
  return !!row.sendCheck && !!getConfig().ui.sendCheckUrl && row.sendCheck.nextAt > now;
}
const STATE = 'session-input';
const TOOL_INPUT_TEXT_BYTES = 128000;
/** A confirmed send receipt lands in seconds. This only bounds one that is never reported. */
const UNCERTAIN_SEND_MS = 15 * 60_000;
const UNCLAIMED_PICKUP_RETRY_MIN_MS = 2 * 60_000;
const UNCLAIMED_PICKUP_RETRY_MAX_AGE_MS = 30 * 60_000;
/**
 * The same bound for the sends the one above leaves in custody: an automatic Continue, a new
 * chat's first message and a combined delivery. Their own paths normally settle them in seconds
 * to minutes. Measured 2026-09-27, seven such rows had waited in `browser` for up to ten days;
 * each kept its chat protected and told the extension an input was still in flight.
 */
const ABANDONED_SEND_MS = 6 * 60 * 60_000;
const UNCONFIRMED_SEND = 'Stopped waiting for delivery confirmation. The message may already have been sent; it will not be resent.';
/**
 * The page clicked native Send, but no row it could read proved the message arrived (#821: an
 * opening read back with `&#x20;` for spaces). The same code in extension/content.js.
 */
const RECEIPT_UNCONFIRMED = 'Native Send receipt was not confirmed.';
/** extension/content.js reports this, word for word, when ChatGPT offered no Send for a fresh-turn continue. */
export const ROTATION_DECLINED = 'Fresh-turn continue declined: no Send while ChatGPT works.';
/**
 * Continues the page declined, for the call held for each to answer at once. Kept here, not as the
 * row's error: a cancelled continue with an error is shown in the chat as a failed message.
 */
const declinedRotations = new Set<string>();
/** The page clicked Send, yet its exact text stayed in the composer and no new user row appeared. */
const SEND_NOT_TAKEN = 'Native Send did not take the message.';
const NOT_TAKEN_FAILED = 'Not sent: ChatGPT did not accept the message.';
/**
 * The page asked for authorization but never clicked: ChatGPT drew its editor again while the app
 * answered, and the page took its exact text back out of the composer. The same code in
 * extension/content.js.
 */
const SEND_WITHDRAWN = 'Native Send was withdrawn before its click.';
export const TOOL_INPUT_HEADER = '\n--- New instructions from the user ---\n';
export interface ToolInputBatch {
  messages: Array<{ text: string; images: InputImage[] }>;
  /** One transport instruction after the complete batch, including its images. */
  reminder: string;
}
export interface InputActivity { possible: boolean; exact: boolean; model?: 'pro' | 'other' | 'unknown'; turnId?: string }
type InputDeliveryHooks = {
  recoveryAllowed?: (sessionId: string, conversationId: string) => boolean;
  /** Whether running calls still hold this chat's automatic Continue; without it, any call does. */
  callsHoldRecovery?: (conversationId: string) => boolean;
  activity?: (session: SessionSummary) => InputActivity;
  wakeDecision?: (entry: Readonly<InputEntry>, signal: AbortSignal) => Promise<void>;
  bindHelper?: (conversationId: string, sourceSessionId: string | null) => Promise<void>;
  /** Trust an exact CoS composer opening under the same session-policy fence as Trust IPC. */
  trustOpening?: (sessionId: string, conversationId: string) => Promise<boolean>;
  recordDelivered?: (entry: Readonly<InputEntry>, anchorCommitted: (seq: number) => void) => Promise<boolean>;
  prepareText?: (entry: Readonly<InputEntry>, limits: PromptLimits, authored: string) => string | Promise<string>;
  applyAutomation: (conversationId: string, automation: NonNullable<InputArgs['automation']>, phase: 'before-send' | 'after-send', objective?: string, loopAfterTurn?: boolean) => Promise<void>;
  changed: () => void;
  /** What the browser side looked like, for the log line of a message no browser picked up (#1878). */
  pickupContext?: () => string;
};
let deliveryHooks: InputDeliveryHooks | null = null;
/** Installed once by IPC before bridge/MCP startup; avoids a Goal/input import cycle. */
export function configureInputDelivery(hooks: InputDeliveryHooks): void { deliveryHooks = hooks; }
/** One delivery policy for composer presentation, admission and the final send fence. */
export async function sessionInputPolicy(sessionId: string, observedActivity?: InputActivity): Promise<{ queueAtFinish: boolean; canInject: boolean; injectionTurnId: string | null; directTurn: InputEntry['directTurn'] | null; browserAllowed: boolean; settled: boolean; stoppedIdle?: boolean; stoppedWait?: string }> {
  const [end] = await readRecentEvents(sessionId, 1, { kinds: ['turn_start', 'turn_end'] });
  const session = await getSession(sessionId);
  if (!session?.conversationId || isChatBlocked(session.conversationId)) return { queueAtFinish: false, canInject: false, injectionTurnId: null, directTurn: null, browserAllowed: false, settled: false };
  const activity = observedActivity ?? deliveryHooks?.activity?.(session) ?? { possible: !!session.activeTurnId, exact: !!session.activeTurnId };
  const stopped = session.finishTurn?.released === true;
  const selection = session.selectedModel?.conversationId === session.conversationId ? session.selectedModel : null;
  // A message for the running turn goes through ChatGPT's own composer, which accepts it while the
  // turn works and folds it in, a call still running included. A message inside a tool result never
  // reached the model: ChatGPT hands it only a command's output and treats any other result's text
  // as untrusted (measured 2026-10-09, #1231). Pro turns and an unproven model keep tool injection.
  const directTurn = !stopped && activity.exact && end?.kind === 'turn_start' &&
    !!end.turnId && end.turnId === session.activeTurnId && !!selection?.model &&
    activity.model !== 'pro' && activity.model !== 'unknown' &&
    !isProModel(selection.model, selection.reasoningEffort)
    ? { id: end.turnId, startedAt: end.time } : null;
  const canInject = !stopped && activity.exact && !directTurn;
  // The bridge's retained exact MCP grant can outlive a native UI end. Project
  // that same turn for image custody, never invent an active recorder turn.
  const injectionTurnId = canInject ? session.activeTurnId ?? (activity.turnId === end?.turnId ? activity.turnId ?? null : null) : null;
  const astra = session.origin?.kind !== 'worker' && session.origin?.kind !== 'helper' &&
    session.selectedModel?.conversationId === session.conversationId && isAstraModel(session.selectedModel.model, session.selectedModel.reasoningEffort);
  const completed = !session.activeTurnId
    ? await readCompletedFinal(sessionId, session.conversationId) : null;
  const current = await getSession(sessionId);
  if (current?.conversationId !== session.conversationId || current?.activeTurnId !== session.activeTurnId)
    return { queueAtFinish: false, canInject: false, injectionTurnId: null, directTurn: null, browserAllowed: false, settled: false };
  const terminal = end?.kind === 'turn_end' && !!end.turnId && end.outcome !== 'unknown';
  // A stalled end ("no visible progress for ten minutes") settles like a completed one, but only once nothing can still be
  // working: a message typed into that turn went by tool and no completed end would ever release it (#2284, 8 h 38 min).
  const settled = (terminal && (((end.outcome === 'completed' || end.outcome === 'stalled') && !activity.possible && !activity.exact) ||
    (end.outcome === 'failed' && end.reason === 'thinking_failed'))) ||
    (!astra && !!completed && !activity.possible && !activity.exact);
  const executing = inFlightToolCalls(session.conversationId) > 0;
  return { canInject, injectionTurnId, directTurn, queueAtFinish: astra && canInject && getConfig().ui.finishTool === true,
    // An adopted idle chat may have no recorded turn boundary. Explicit input can
    // use its native composer; queued checkpoints still require `settled` below.
    browserAllowed: !session.activeTurnId && !activity.possible && !activity.exact && !executing,
    // ChatGPT showed the turn stopped and nothing runs. The stopped turn's work keeps its activity
    // window for the app's own sends (ChatGPT may still be working on its side), but a message you
    // typed goes out now: it waited out that window, 3 minutes or 10 for Pro (measured 2026-10-20).
    stoppedIdle: !session.activeTurnId && terminal && end.outcome === 'stopped' && !activity.exact && !executing,
    // Why a typed message still waits after a stopped end, for the log.
    ...(!session.activeTurnId && terminal && end.outcome === 'stopped' && (activity.exact || executing)
      ? { stoppedWait: executing ? 'a tool call still runs' : 'ChatGPT or a running command still shows work' } : {}),
    // Completion already reconciles trailing same-request calls. A separate time
    // comparison would leave the composer unsettled after the activity clock stopped.
    settled: settled && !executing && (!!completed || (session.lastToolCallAt ?? 0) <= (end?.time ?? 0)) };
}
/** How late a page may report a deliberate tab close after the person closed it. */
const CLOSE_REPORT_GRACE_MS = 5_000;
/** Whether the chat's closed browser tab withholds this message: the one condition both the send gate and the reported reason use. */
function tabDismissalRejects(entry: InputEntry, dismissedAt: number | undefined): boolean {
  return dismissedAt !== undefined && (!manualInput(entry) || (entry.createdAt <= dismissedAt && (
    entry.scheduled !== undefined || entry.createdAt <= dismissedAt - CLOSE_REPORT_GRACE_MS ||
    (entry.offeredAt !== undefined && entry.offeredAt <= dismissedAt))));
}
async function browserInputAllowed(entry: InputEntry): Promise<boolean> {
  if (entry.error?.startsWith('Local chat setup failed:')) return false;
  // Scheduled messages are always browser sends after the chat is idle. Refuse any
  // legacy or malformed row that still carries active-turn/tool custody.
  if (entry.scheduled && (entry.directTurn || entry.transportIntent === 'tool' ||
      entry.delivery === 'tool' || entry.attachmentDelivery === 'tool')) return false;
  // Authored Inject-now custody never changes transports. Its exact turn either
  // offers it from an MCP response or expires it visibly below.
  if (entry.delivery === 'tool') return false;
  if (entry.attachmentDelivery === 'tool') return false;
  if (entry.opening && entry.sessionId && !entry.deliveredAt) {
    const session = await getSession(entry.sessionId);
    if (session?.origin?.kind === 'desktop' && !session.conversationId) return true;
  }
  if (entry.mode === 'finish' && entry.sessionId && entry.afterTurn !== true) {
    const session = await getSession(entry.sessionId);
    const selection = session?.selectedModel;
    if (selection?.conversationId === session?.conversationId && isAstraModel(selection?.model, selection?.reasoningEffort)) return false;
  }
  if (!entry.sessionId) return entry.transportIntent !== 'tool';
  const session = await getSession(entry.sessionId);
  // Unlike authored messages, an after-Stop rotation belongs to its stopped chat and live obligation.
  if (afterStopRotation(entry) &&
      (!entry.conversationId || session?.conversationId !== entry.conversationId || isChatBlocked(entry.conversationId) ||
       rotationAuthorities.get(entry.id)?.current() !== true)) return false;
  // Departure suspends already accepted delivery through the final Send check.
  // A new explicit immediate message remains a user action that may open the chat. The page
  // reports a close a moment after it happens, so a message typed within that moment counts as new
  // too (2.1.47 round: it expired unclaimed), unless it was already offered to the closing tab. A
  // scheduled run is not typed, and gets no such grace (CodeRabbit on #1910).
  if (tabDismissalRejects(entry, session?.browserRecoveryDismissedAt)) return false;
  // Silence can leave the recorder's original turn open. Its durable ticket
  // proves the exact unchanged work; the native page must still be idle for Send.
  if (entry.silenceBoundary) return await eligibleStageEnd(entry) === entry.silenceBoundary.turnId;
  const policy = await sessionInputPolicy(entry.sessionId);
  if (entry.completedTurnId && await eligibleStageEnd(entry) !== entry.completedTurnId) return false;
  if (entry.directTurn) {
    const session = await getSession(entry.sessionId);
    if (!session || session.conversationId !== entry.conversationId) return false;
    if (session.activeTurnId) return policy.directTurn?.id === entry.directTurn.id;
    const [end] = await readRecentEvents(entry.sessionId, 1, { kinds: ['turn_start', 'turn_end'] });
    return (policy.browserAllowed || typedAfterStop(entry, policy)) && end?.kind === 'turn_end' && end.turnId === entry.directTurn.id;
  }
  // Only a never-offered ordinary input may change routes after positive terminal evidence.
  // A tool handout or ambiguous browser claim retains its original exclusive custody.
  const allowed = policy.browserAllowed || typedAfterStop(entry, policy);
  return allowed && (entry.transportIntent !== 'tool' ||
    (entry.mode === 'auto' && !entry.finishOwner && entry.purpose !== 'decision' && entry.state === 'queued' &&
      entry.owner === null && entry.offeredAt === undefined && policy.settled));
}
/** A message you typed, for a chat ChatGPT shows stopped with nothing running: it need not wait. */
function typedAfterStop(entry: InputEntry, policy: { stoppedIdle?: boolean; stoppedWait?: string }): boolean {
  // The app's own continue after it stopped the turn to start a fresh one goes the same way.
  const typed = (manualInput(entry) && !entry.recovery) || (entry.purpose === 'rotation' && entry.afterStop === true);
  // A row with an error shows that error and is left out of the wait reports, here as in the reporting pass.
  if (typed && policy.stoppedWait && !entry.error) noteQueueWait(entry.id, waits('turn-running', `its chat was stopped and ${policy.stoppedWait}`));
  return policy.stoppedIdle === true && typed;
}
/** The last release reason said out loud per ticket, so a loop is visible without being noisy. */
const recoveryReleaseTold = new Map<string, string>();

const inputListeners = new Set<() => void>();
export function onInputChange(listener: () => void): () => void {
  inputListeners.add(listener);
  return () => { inputListeners.delete(listener); };
}
/** Observation only: the kernel remains the sole tool-input consumer. */
export function hasEligibleToolInput(sessionId: string, finishBoundary = false): Promise<boolean> {
  return serial(async () => {
    const current = ordered(await load());
    if (current.some(row => row.sessionId === sessionId && row.state === 'browser')) return false;
    const head = current.find(row => row.sessionId === sessionId && !row.scheduled && queuedFollowup(row) && ['queued', 'tool'].includes(row.state));
    for (const row of current) {
      // A scheduled run is owned exclusively by the browser route, including
      // when it is still 'auto' and a tool call happens before its page Send.
      if (row.sessionId !== sessionId || row.scheduled || row.dueAt > Date.now()) continue;
      if (row.attachments?.length && row.attachmentDelivery !== 'tool' && row.delivery !== 'tool') continue;
      if (row.mode === 'after-turn' || (row.mode === 'finish' && !finishBoundary)) continue;
      if (row.mode === 'finish' && row !== head) continue;
      if (row.state === 'tool') return true;
      if (row.state === 'queued') return row.mode === 'auto' || (finishBoundary && row.mode === 'finish');
    }
    return false;
  });
}
let entries: InputEntry[] | null = null;
// A retry obligation belongs to this process, not just to a chat ID.
const rotationAuthorities = new Map<string, { current: () => boolean; questionOrigin: number; since: number }>();
// A durable authorization write is not proof its response reached the page.
// While this process still owns that response, it can prove no grant escaped.
// Keep that proof across a failed compensating write, but never across a crash.
const unpublishedRotationSends = new Set<string>();
const afterStopRotation = (row: InputEntry): boolean => row.purpose === 'rotation' && row.afterStop === true;
const unspentAfterStop = (row: InputEntry): boolean => afterStopRotation(row) &&
  (row.state === 'queued' || (row.state === 'browser' && row.requiresAuthorization === true && row.sendAuthorizedAt === undefined));
function retireUnpublishedRotation(row: InputEntry): InputEntry {
  return { ...row, state: 'cancelled', owner: null,
    offeredAt: row.state === 'browser' && row.requiresAuthorization === true ? row.offeredAt : undefined, sendAuthorizedAt: undefined };
}
async function revokeUnpublishedRotation(id: string): Promise<void> {
  const current = entries ?? [];
  await commit(current.map(row => row.id === id ? retireUnpublishedRotation(row) : row));
  logInfo(`input ${id}: after-Stop Continue retired before Send permission was published`);
}
async function afterStopCurrent(row: InputEntry): Promise<boolean> {
  if (!afterStopRotation(row)) return true;
  if (!row.sessionId || !row.conversationId) return false;
  const authority = rotationAuthorities.get(row.id);
  const conversationId = row.conversationId;
  const current = () => authority?.current() === true && rotationAuthorities.get(row.id) === authority && !isChatBlocked(conversationId);
  if (!authority || !current()) return false;
  // Recheck the native boundary after the outbox write, under the recorder's queue.
  // A historical message can have a fresh origin without a fresh human Send.
  const state = await afterStopQuestionState(row.sessionId, conversationId, authority.questionOrigin, authority.since);
  if (state === 'newer') {
    if (current()) clearOwedContinue(conversationId);
    logInfo(`input ${row.id}: after-Stop Continue withdrawn: a newer question was recorded`);
  }
  return state === 'current' && current();
}
let chain: Promise<unknown> = Promise.resolve();
// A timestamp written before the claim commit cannot prove that its response was
// available. Restart discards this evidence and repeats the stable message id.
const offered = new Map<string, number>();
const terminal = (row: InputEntry): boolean => ['sent', 'cancelled', 'failed'].includes(row.state);
/** Native Send was never authorized: the row was not claimed, or its claim still awaited authorization. */
const neverAuthorized = (row: InputEntry): boolean => row.sendAuthorizedAt === undefined &&
  (row.offeredAt === undefined || row.requiresAuthorization === true);

export type DeliveryProof = 'sent' | 'not_sent' | 'unconfirmed' | 'pending';
/**
 * What the row itself proves about delivery, and nothing more. `sent` needs the receipt
 * (`deliveredAt`, which a late ACK can add to a row already cancelled). `not_sent` needs a
 * terminal row whose Send was never authorized. Any other terminal row, and any claim whose
 * Send was authorized or whose tool result was handed out, may have reached ChatGPT, so it is
 * `unconfirmed` and is never resent. Turn ids on the row (`completedTurnId`, `queuedTurn`,
 * `silenceBoundary`, `directTurn`) name the source turn, not the message, and prove nothing.
 */
export function deliveryProof(row: Readonly<InputEntry>): DeliveryProof {
  if (row.deliveredAt !== undefined) return 'sent';
  // A dismissed handout may have arrived, whatever browser metadata the row still carries (#2440).
  if (row.dismissedHandout === true) return 'unconfirmed';
  // `sent` says the page or the exact request confirmed it, so a row with that state and no
  // receipt is a gap in the record, not proof that nothing was sent.
  if (row.state === 'sent') return 'unconfirmed';
  // This exact terminal error is written only after the page positively proved that
  // ChatGPT did not take the authorized Send (the composer still held the text).
  // Authorization alone must not turn that durable no-send receipt into ambiguity.
  if (row.state === 'failed' && row.error === NOT_TAKEN_FAILED) return 'not_sent';
  if (terminal(row)) return neverAuthorized(row) ? 'not_sent' : 'unconfirmed';
  return row.state === 'queued' || (row.state === 'browser' && neverAuthorized(row)) ? 'pending' : 'unconfirmed';
}
const preparable = (row: InputEntry): boolean => row.state === 'queued' ||
  (row.state === 'browser' && row.requiresAuthorization === true && row.sendAuthorizedAt === undefined);
/** A schedule is appended behind authored work and may not jump its delivery custody. */
function hasPendingUserInput(rows: InputEntry[], sessionId: string, now = Date.now()): boolean {
  return rows.some(row => row.sessionId === sessionId && !row.scheduled && row.purpose !== 'decision' &&
    (row.state === 'browser' || row.state === 'tool' || (row.state === 'queued' && row.dueAt <= now)));
}
const needsHistory = (row: InputEntry): boolean => row.purpose !== 'decision' && !row.historyRecorded &&
  (((row.state === 'tool' || (row.state === 'cancelled' && row.dismissedHandout === true)) && Number.isFinite(row.offeredAt)) ||
    ((row.state === 'sent' || row.state === 'cancelled') && !!row.messageId));
const pendingStages = (row: InputEntry): boolean => row.state === 'sent' && !!row.stages?.length && !row.stagesApplied;
const ordered = (rows: InputEntry[]): InputEntry[] => [...rows].sort((a, b) =>
  (a.queueOrder ?? a.dueAt) - (b.queueOrder ?? b.dueAt) || a.createdAt - b.createdAt);
const companionOf = (rows: InputEntry[], row: InputEntry): InputEntry | undefined => rows.find(root => root.companionInputId === row.id);
const sameDelivery = (root: InputEntry, row: InputEntry): boolean => row.id === root.id || row.id === root.companionInputId;
function combinedInput(root: InputEntry, companion?: InputEntry): InputEntry {
  if (!companion) return root;
  const images = inputArgs.shape.images.parse([...root.images ?? [], ...companion.images ?? []]);
  const attachments = inputArgs.shape.attachments.parse([...root.attachments ?? [], ...companion.attachments ?? []]);
  return { ...root, text: `${root.text}\n\nNext queued instruction:\n${companion.text}`,
    ...(images?.length ? { images } : {}), ...(attachments?.length ? { attachments } : {}) };
}

function serial<T>(work: () => Promise<T>): Promise<T> {
  const result = chain.then(work, work);
  chain = result.catch(() => undefined);
  return result;
}

/**
 * Versions before opening reservations left ordinary New Chat rows without a sidebar owner.
 * Recover only that original authored opening: helpers, generated finish work, checkpoints and
 * either half of a combined delivery keep their existing owners. A confirmed delivery may only
 * join an exact current conversation owner below; it never creates retrospective history.
 *
 * Undelivered rows reserve their immutable outbox UUID. Existing offer/authorization/state and
 * frozen deliveryText travel unchanged, so a browser claim remains exclusive and cannot replay.
 * A provider ownership conflict therefore gets a visible unbound local chat, never a guessed
 * provider binding; a later exact receipt must still pass bindOpening's collision checks.
 */
async function migrateLegacyOpeningOwners(current: InputEntry[]): Promise<boolean> {
  let changed = false;
  for (let index = 0; index < current.length; index++) {
    const row = current[index]!;
    const combined = !!row.companionInputId || !!companionOf(current, row);
    const ordinaryOpening = !row.opening && row.sessionId === null && row.deliveredSessionId == null &&
      row.deliveredAt === undefined && !row.messageId && !row.historyAnchored && !row.historyRecorded &&
      manualInput(row) && ['queued', 'browser', 'failed', 'cancelled'].includes(row.state) && !combined;
    if (!ordinaryOpening) continue;

    if (row.conversationId) {
      const exact = await findSessionByConversation(row.conversationId, { requireUnique: true });
      const projectCompatible = exact && (!row.projectId || !exact.projectId || exact.projectId === row.projectId);
      const ordinaryOwner = projectCompatible && exact.origin?.kind !== 'worker' && exact.origin?.kind !== 'helper';
      if (exact && ordinaryOwner) {
        try {
          if (row.projectId && !exact.projectId) await assignSessionProject(exact.id, row.projectId);
          const migrated = { ...row, opening: true as const, requestedSessionId: null, sessionId: exact.id };
          await materializeOpening(migrated);
          current[index] = migrated;
          changed = true;
          continue;
        } catch {
          // Preserve the original row and recover it through an unbound reservation below.
        }
      }
    }

    const migrated = { ...row, opening: true as const, requestedSessionId: null, sessionId: row.id };
    try {
      // Materialize before publishing the migrated row. If publication is interrupted, the
      // unchanged legacy row deterministically reuses this same reserved session on next load.
      await materializeOpening(migrated);
    } catch {
      // A partial create can still have published the exact session. Keep it visible when that
      // identity exists; otherwise leave the legacy row untouched for a later safe retry.
      const partial = await getSession(row.id);
      if (!partial || partial.origin?.kind !== 'desktop' ||
          (partial.conversationId && partial.conversationId !== row.conversationId)) continue;
    }
    current[index] = migrated;
    changed = true;
  }
  return changed;
}

async function load(): Promise<InputEntry[]> {
  if (entries) return expireQueued(entries);
  // The outbox is authoritative: a transient read or damaged JSON must never look like an empty
  // queue, or the next enqueue could replace messages we have not been able to inspect. ENOENT
  // remains the normal first-run case and strict durable reads return null for it.
  const raw = await readDurable<unknown>(STATE, { strict: true });
  const parsed = z.array(entrySchema).safeParse(raw ?? []);
  if (!parsed.success) throw new Error('The message outbox could not be read safely');
  let scheduledRoutingChanged = false, scheduledRepaired = 0, recoveredRotations = 0, uncertainRotations = 0;
  const routed = parsed.data.map((row): InputEntry => {
    // Cold start cannot recover the live retry obligation. The first filing may
    // have landed just before revocation or a failed compensating write.
    // A crash after the authorization write cannot distinguish a lost reply
    // from a page that received it and clicked. Release the queue in either
    // case, retaining the exact ambiguous receipt without replaying it.
    if (afterStopRotation(row) && (row.state === 'queued' || row.state === 'browser')) {
      recoveredRotations++;
      if (unspentAfterStop(row)) return retireUnpublishedRotation(row);
      uncertainRotations++;
      return { ...row, state: 'cancelled', error: UNCONFIRMED_SEND };
    }
    // A live eligibility window cannot include time while the app was closed.
    // Keep only checkpointed eligible milliseconds across restart.
    if (row.scheduled && row.scheduledPickupSince !== undefined) row = { ...row, scheduledPickupSince: undefined };
    if (!row.scheduled) return row;
    const activeTurnRoute = !!row.directTurn || row.transportIntent === 'tool' || row.delivery === 'tool' ||
      row.attachmentDelivery === 'tool' || row.toolTurnId !== undefined;
    const legacyAfterTurn = row.mode === 'finish' || row.requestedMode === 'after-turn';
    if (row.state === 'queued' && row.owner === null && row.offeredAt === undefined && row.sendAuthorizedAt === undefined &&
        (activeTurnRoute || legacyAfterTurn || (row.mode === 'after-turn' && row.requestedMode !== undefined))) {
      // A pre-fix queued schedule was never handed to a page or tool, so its exact
      // outbox id can be retained while moving it to browser-only after-turn custody.
      // Keep the source turn as a release boundary when the old route recorded one.
      const turnId = row.directTurn?.id ?? row.toolTurnId ?? row.queuedTurn?.turnId;
      const conversationId = row.queuedTurn?.conversationId ?? row.conversationId;
      const { directTurn: _direct, toolTurnId: _toolTurn, delivery: _delivery, attachmentDelivery: _attachmentDelivery,
        requestedMode: _requestedMode, transportIntent: _transportIntent, ...rest } = row;
      const repaired: InputEntry = {
        ...rest,
        mode: legacyAfterTurn ? (turnId && conversationId ? 'after-turn' : 'auto')
          : activeTurnRoute && turnId && conversationId ? 'after-turn' : row.mode,
        ...(activeTurnRoute && turnId && conversationId ? { queuedTurn: { conversationId, turnId } } : {}),
        transportIntent: 'browser'
      };
      if (activeTurnRoute && !(turnId && conversationId)) repaired.mode = 'auto';
      scheduledRoutingChanged = true; scheduledRepaired++;
      return repaired;
    }
    return row;
  });
  if (scheduledRoutingChanged || recoveredRotations) {
    // Keep entries null until the repair is durable. A failed write refuses
    // offers/claims instead of publishing the unspent row.
    await writeDurableNow(STATE, routed, { onPersisted: () => deliveryHooks?.changed() });
    if (scheduledRoutingChanged) logInfo('input: ' + scheduledRepaired + ' scheduled message(s) moved to browser-only custody on load (legacy routing repaired)');
    if (recoveredRotations) logInfo('input: ' + recoveredRotations + ' after-Stop Continue(s) retired on load: no live retry obligation survives restart; ' + uncertainRotations + ' uncertain Send receipt(s) preserved without replay');
  }
  entries = routed;
  const legacyOpeningRepair = await migrateLegacyOpeningOwners(entries);
  // One failed/deleted project must not prevent unrelated accepted work loading.
  let openingRepair = legacyOpeningRepair;
  for (const entry of entries) if (entry.opening && !terminal(entry)) {
    try {
      await materializeOpening(entry);
      if (entry.error?.startsWith('Local chat setup failed:')) { delete entry.error; openingRepair = true; }
    } catch (error) {
      entry.error = ('Local chat setup failed: ' + (error as Error).message).slice(0, 200);
      openingRepair = true;
    }
  }
  if (openingRepair) await commit(entries);
  for (const row of entries) await removeWithdrawnOpening(row, entries);
  try { await retireRemovedSessionReceipts(entries); }
  catch (error) { entries = null; throw error; }
  // Old receipts are recovery evidence, not a reason to replay every already-stamped
  // transcript before the sidebar appears. The existing catalog proves an origin is
  // durable; only missing/ambiguous rows need the normal origin repair path below.
  const stamped = new Set<string>();
  const seen = new Set<string>();
  if (entries.some(row => row.conversationId && (row.purpose === 'decision' || (!row.sessionId && row.deliveredAt !== undefined)))) {
    for (const summary of await listUsageSessions()) {
      if (!summary.conversationId) continue;
      if (seen.has(summary.conversationId)) stamped.delete(summary.conversationId);
      else if (summary.origin) stamped.add(summary.conversationId);
      seen.add(summary.conversationId);
    }
  }
  const confirmedEdits = new Map<string, Array<{ messageId: string; replaced: string }>>();
  for (const row of entries) {
    const sessionId = row.sessionId ?? row.deliveredSessionId;
    if (!row.edit || !row.messageId || !sessionId || !Number.isFinite(row.deliveredAt) ||
        (row.state !== 'sent' && row.state !== 'cancelled')) continue;
    const edits = confirmedEdits.get(sessionId) ?? [];
    edits.push({ messageId: row.messageId, replaced: row.edit.messageId });
    confirmedEdits.set(sessionId, edits);
  }
  for (const [sessionId, edits] of confirmedEdits) {
    await noteEditReplacements(sessionId, edits, (messageId, error) =>
      logWarn(`input: could not restore confirmed edit ${messageId} (${String(error)})`))
      .catch((error: Error) => logWarn(`input: could not read confirmed edits for session ${sessionId} (${error.message})`));
  }
  // Durable decision receipts recover helper provenance even when recording/ACK raced
  // or this version first opens a helper recorded before origins were stamped.
  for (const row of entries) {
    // Re-project wrapped receipts once when loading the outbox, so recordings made
    // before authoredText existed recover their original visible text too. This
    // is canonical history only; it never reopens transport or resends an input.
    if (row.historyRecorded && row.deliveryText && row.deliveryText !== row.text) row.historyRecorded = false;
    if (!row.sessionId && row.purpose !== 'decision' && row.conversationId && row.deliveredAt !== undefined && !stamped.has(row.conversationId)) {
      await noteChatOrigin(row.conversationId, { kind: 'desktop', fromSessionId: null, agentId: null, task: '' });
    }
    if (row.purpose === 'decision' && row.lifetime !== 'temporary-planner' && row.conversationId && !stamped.has(row.conversationId)) await deliveryHooks?.bindHelper?.(row.conversationId, row.decisionSourceSessionId ?? null);
  }
  const recovered = entries.map((row): InputEntry => row.purpose === 'decision' && !terminal(row) && !decisionWaiters.has(row.id)
    ? { ...row, state: 'cancelled' } : row);
  if (recovered.some((row, i) => row !== entries![i])) {
    try { await commit(recovered); }
    catch (error) { entries = null; throw error; }
  }
  return expireQueued(entries);
}
/** The outbox retains delivery proof until its exact history owner is removed.
 * Run under its existing serial queue, before origin repair or checkpoint publication.
 * Unconfirmed sends and missing/corrupt metadata never establish removal. */
async function retireRemovedSessionReceipts(current: InputEntry[], pendingOnly = false): Promise<InputEntry[]> {
  const missing = new Map<string, boolean>();
  const removed = new Set<string>();
  for (const row of current) {
    const sessionId = row.sessionId ?? row.deliveredSessionId;
    if (!sessionId || row.purpose === 'decision' || !['sent', 'cancelled'].includes(row.state) ||
        !row.messageId || !Number.isFinite(row.deliveredAt) ||
        (pendingOnly && !needsHistory(row) && !pendingStages(row))) continue;
    if (!missing.has(sessionId)) missing.set(sessionId, await sessionDirectoryMissing(sessionId));
    if (missing.get(sessionId)) removed.add(row.id);
  }
  // A combined delivery keeps both originals until both can be retired together.
  for (const row of current) {
    if (row.companionInputId && removed.has(row.id) !== removed.has(row.companionInputId)) {
      removed.delete(row.id); removed.delete(row.companionInputId);
    }
  }
  if (!removed.size) return current;
  const next = current.filter(row => !removed.has(row.id));
  await commit(next);
  return next;
}
/** When a page last held this message, counted only while the message still goes to that page's chat. */
async function heldUntil(row: InputEntry): Promise<number> {
  const hold = row.pageHold;
  if (!hold) return 0;
  if (hold.conversationId === undefined) return hold.at;
  const goesTo = await target(row).catch(() => undefined);
  return goesTo !== undefined && (goesTo ?? null) === hold.conversationId ? hold.at : 0;
}

/** Mirrors every main-process gate before counting a scheduled browser pickup second. */
async function scheduledPickupEligible(row: InputEntry, current: InputEntry[]): Promise<boolean> {
  if (!row.scheduled || row.state !== 'queued' || row.dueAt > Date.now() || heldBySendCheck(row) || companionOf(current, row)) return false;
  try {
    if (row.sessionId && hasPendingUserInput(current, row.sessionId)) return false;
    if (queuedFollowup(row) && !await completedStageBoundary(row, current)) return false;
    if (!await browserInputAllowed(row)) return false;
    const conversationId = await target(row);
    if (conversationId && !readyForWake(conversationId)) return false;
    const chatgptProject = !conversationId && row.projectId && row.purpose !== 'decision' && !row.lifetime && !row.branch
      ? (await getProject(row.projectId))?.chatgpt : undefined;
    if (chatgptProject && chatgptProject.state !== 'linked') return false;
    // This is the same last admission gate used by pendingBrowserInputs. A refusal
    // pauses the pickup clock; an admitted slot belongs to this exact outbox row.
    if (slotGated(row) && automaticSendRefusal(`input:${row.id}`, conversationId)) return false;
    return true;
  } catch {
    return false;
  }
}

async function expireQueued(current: InputEntry[]): Promise<InputEntry[]> {
  // Slot admission is ordered and stateful, so inspect scheduled rows serially in the
  // same queue order as pendingBrowserInputs before calculating their eligible time.
  const releasedScheduledClaims: string[] = [];
  const retiredRotations: Array<{ id: string; reason: string }> = [];
  const scheduledEligibility = new Map<string, boolean>();
  for (const row of ordered(current)) if (row.scheduled && row.state === 'queued')
    scheduledEligibility.set(row.id, await scheduledPickupEligible(row, current));
  const next = await Promise.all(current.map(async (storedRow): Promise<InputEntry> => {
    let row = storedRow;
    if (companionOf(current, row)) return row;
    if (afterStopRotation(row) && !terminal(row) && unpublishedRotationSends.has(row.id)) {
      retiredRotations.push({ id: row.id, reason: 'Send permission never published; completing interrupted withdrawal' });
      return retireUnpublishedRotation(row);
    }
    if (unspentAfterStop(row)) {
      const session = row.sessionId ? await getSession(row.sessionId) : null;
      const reason = !row.conversationId || session?.conversationId !== row.conversationId ? 'its session left the stopped conversation'
        : isChatBlocked(row.conversationId) ? 'chat blocked'
        : rotationAuthorities.get(row.id)?.current() !== true ? 'live obligation withdrawn' : null;
      if (reason) {
        retiredRotations.push({ id: row.id, reason });
        return retireUnpublishedRotation(row);
      }
    }
    if (row.scheduled && row.state !== 'queued' && row.scheduledPickupSince !== undefined)
      row = { ...row, scheduledPickupSince: undefined };
    if (row.recovery && row.state === 'browser' && row.sendAuthorizedAt !== undefined &&
        row.sessionId && row.conversationId && row.silenceBoundary?.conversationId === row.conversationId &&
        !row.companionInputId) {
      const session = await getSession(row.sessionId);
      // A committed handoff ends this generated Continue's wait in its old chat.
      // Keep the original claim and authorization for an exact late receipt; this
      // neither proves non-delivery nor authorizes a replay. Authored queue rows
      // still follow the session, and time alone never releases an uncertain send.
      if (session?.conversationId && session.conversationId !== row.conversationId &&
          session.chatIds.includes(row.conversationId)) return { ...row, state: 'cancelled' };
    }
    if (row.recovery && !terminal(row) && row.sendAuthorizedAt === undefined) {
      const reason = await recoveryInvalidReason(row);
      if (reason) return { ...row, state: 'cancelled', error: `Automatic Continue cancelled: ${reason}.` };
    }
    if (row.continuesQuestionId && !terminal(row) && row.sendAuthorizedAt === undefined) {
      const reason = await continuedInvalidReason(row);
      if (reason) return { ...row, state: 'cancelled', error: `Automatic Continue cancelled: ${reason}.` };
    }
    if (row.finishOwner && !terminal(row) && !(await finishInputCurrent(row)))
      return { ...row, state: 'cancelled', error: 'Automatic follow-up cancelled because its active turn or setting changed.' };
    if (row.purpose === 'decision') return row;
    if (row.state === 'queued' && row.delivery === 'tool' && row.toolTurnId) {
      const session = row.sessionId ? await getSession(row.sessionId) : null;
      const activity = session ? deliveryHooks?.activity?.(session) : null;
      const observedTurn = session?.activeTurnId ?? (activity?.exact ? activity.turnId : null);
      const [boundary] = row.sessionId ? await readRecentEvents(row.sessionId, 1, { kinds: ['turn_start', 'turn_end'] }) : [];
      const targetEnded = !observedTurn && boundary?.kind === 'turn_end' && boundary.turnId === row.toolTurnId;
      const newerTurn = !!observedTurn && observedTurn !== row.toolTurnId;
      const newerBoundary = !observedTurn && !!boundary?.turnId && boundary.turnId !== row.toolTurnId;
      const ownerChanged = !session || session.conversationId !== row.conversationId;
      if (targetEnded || newerTurn || newerBoundary || ownerChanged) return { ...row, state: 'failed',
        error: 'Not injected: the selected turn ended before an eligible tool call.' };
    }
    if (row.state === 'tool') return settleToolInputFromFinal(row);
    if (row.state === 'queued' && row.scheduled) {
      const now = Date.now();
      const eligible = scheduledEligibility.get(row.id) === true;
      const since = row.scheduledPickupSince;
      const interval = since === undefined ? 0 : Math.max(0, now - since);
      const eligibleMs = (row.scheduledPickupMs ?? 0) + (eligible ? interval : 0);
      if (eligible && eligibleMs >= 60_000) return { ...row, state: 'failed', pickupFailedAt: now,
        scheduledPickupMs: undefined, scheduledPickupSince: undefined,
        error: 'Not sent: the browser did not pick up this message within 60 seconds.' };
      if (!eligible) {
        // A hold may have started between polls. Discard the uncheckpointed interval
        // rather than count any time that might have belonged to the hold.
        return since === undefined ? row : { ...row, scheduledPickupSince: undefined };
      }
      // Only pendingBrowserInputs starts this clock after it actually advertises the row.
      if (since === undefined) return row;
      // Checkpoint eligible time in bounded chunks so restarts retain progress while
      // a newly observed hold can never make the held interval count toward the minute.
      if (interval >= 5_000) return { ...row, scheduledPickupMs: eligibleMs, scheduledPickupSince: now };
    }
    // Only an ordinary browser attempt has an unclaimed startup deadline. Tool
    // intent survives a later terminal observation/restart; legacy bound-chat
    // rows are ambiguous and cannot safely be reclassified from today's activity.
    // A message the app itself holds ("Message queued. Finish Setup to send: …", or after a failed
    // browser start) was never offered to a browser. It stays queued with its reason and Retry;
    // failing it here lost it and blamed the browser instead.
    if (row.state === 'queued' && row.mode === 'auto' && !row.scheduled && !row.opening && !row.finishOwner && !row.silenceBoundary &&
        (row.transportIntent === 'browser' || (!row.transportIntent && !row.sessionId)) &&
        row.rebindPickupAt !== null && !row.error?.startsWith('Message queued. ') &&
        // Time the person's send check held it is not the browser's: its minute starts when the hold ends (#1794).
        // Nor is time a page held it until its own turn ended: that page has it (2026-11-03).
        // Nor time "Chats working at once" held it back: the app never offered it then (#1694, CodeRabbit on #2051).
        Date.now() - Math.max(row.createdAt, row.dueAt, row.rebindPickupAt ?? 0, row.sendCheck?.nextAt ?? 0,
          await heldUntil(row), row.slotHold?.at ?? 0) >= 60_000)
      return { ...row, state: 'failed', pickupFailedAt: Date.now(), error: 'Not sent: the browser did not pick up this message within 60 seconds.' };
    // Preparation can expire before Send. Once authorized, this exact claim owns
    // the uncertain outcome until receipt or explicit cancellation, regardless of
    // how long ChatGPT takes to assign its durable conversation identity.
    const companion = current.find(other => other.id === row.companionInputId);
    if (row.state === 'browser' && row.sendAuthorizedAt === undefined && row.requiresAuthorization === true &&
        Date.now() - (row.offeredAt ?? row.createdAt) >= (row.attachments?.length || companion?.attachments?.length ? 720_000 : row.images?.length || companion?.images?.length ? 120_000 : 60_000)) {
      // A never-authorized Continue still owes delivery. Retain its ticket and
      // pickup budget, but never replay a possibly consumed Stop after losing a page.
      if (row.recovery) return releaseRecoveryClaim(row);
      if (row.scheduled) {
        // A browser claim that never obtained Send permission is provably
        // unsent. Preserve the same id, but discard any legacy tool/finish route
        // that made the original browser claim unclaimable on Astra.
        const activeTurnRoute = !!row.directTurn || row.transportIntent === 'tool' || row.delivery === 'tool' ||
          row.attachmentDelivery === 'tool' || row.toolTurnId !== undefined;
        const legacyAfterTurn = row.mode === 'finish' || row.mode === 'after-turn' || row.requestedMode === 'after-turn';
        const turnId = row.completedTurnId ?? row.directTurn?.id ?? row.toolTurnId ?? row.queuedTurn?.turnId;
        const boundaryConversation = row.queuedTurn?.conversationId ?? row.conversationId;
        const { directTurn: _direct, toolTurnId: _toolTurn, delivery: _delivery, attachmentDelivery: _attachmentDelivery,
          requestedMode: _requestedMode, transportIntent: _transportIntent, ...rest } = row;
        const afterTurn = legacyAfterTurn || activeTurnRoute;
        releasedScheduledClaims.push(row.id);
        return { ...rest, mode: afterTurn ? (turnId && boundaryConversation ? 'after-turn' : 'auto') : row.mode,
          ...(afterTurn && turnId && boundaryConversation ? { queuedTurn: { conversationId: boundaryConversation, turnId } } : {}),
          transportIntent: 'browser', state: 'queued', owner: null, offeredAt: undefined,
          requiresAuthorization: undefined, completedTurnId: undefined,
          deliveryText: undefined, error: undefined, scheduledPickupMs: undefined, scheduledPickupSince: undefined };
      }
      // A message the user sent into the running answer that the page could not take (its answer
      // broke and was reloaded, 2026-10-14) was never sent: keep it for after that turn rather than
      // cancelling what the person typed.
      if (row.directTurn && manualInput(row) && !row.opening && !row.companionInputId) {
        const { directTurn: _turn, owner: _owner, offeredAt: _offered, requiresAuthorization: _authorization, ...rest } = row;
        return { ...rest, state: 'queued', mode: 'after-turn', owner: null,
          error: 'Kept for after the running answer: ChatGPT could not take it into the answer.' };
      }
      return { ...row, state: 'cancelled', error: row.requiresAuthorization && row.sendAuthorizedAt === undefined
        ? 'Not sent: browser preparation timed out. This attempt was cancelled.'
        : UNCONFIRMED_SEND };
    }
    // An authorized claim that never reports its outcome is already unsendable: a
    // browser row past authorization is not preparable, so no path re-offers or
    // replays it. Left in place it still owns its whole session, so every later
    // message waits behind an outcome nobody will ever publish. Retire it visibly
    // after a bounded wait; a late receipt still records the delivery. Automatic
    // Continue and a combined delivery keep their existing custody. A new chat's
    // first send is retired the same way: held for hours it was invisible and kept
    // every automatic extension update waiting (2.1.41 release round).
    if (row.state === 'browser' && row.sendAuthorizedAt !== undefined && !row.recovery &&
        !row.companionInputId && manualInput(row) && Date.now() - row.sendAuthorizedAt >= UNCERTAIN_SEND_MS)
      return { ...row, state: 'cancelled', error: UNCONFIRMED_SEND };
    if (row.state === 'browser' && row.sendAuthorizedAt !== undefined && Date.now() - row.sendAuthorizedAt >= ABANDONED_SEND_MS)
      return { ...row, state: 'cancelled', error: UNCONFIRMED_SEND };
    return row;
  }));
  for (let i = 0; i < next.length; i++) {
    const root = companionOf(next, next[i]!);
    if (root && root.state !== next[i]!.state) next[i] = { ...next[i]!, state: root.state, error: root.error };
  }
  if (next.some((row, index) => row !== current[index])) {
    const notify = next.some((row, index) => {
      const previous = current[index]!;
      const { scheduledPickupMs: _nextMs, scheduledPickupSince: _nextSince, ...nextVisible } = row;
      const { scheduledPickupMs: _previousMs, scheduledPickupSince: _previousSince, ...previousVisible } = previous;
      return JSON.stringify(nextVisible) !== JSON.stringify(previousVisible);
    });
    await commit(next, { notify });
    // After the write: a failed save leaves the claim where it was, and the log must not say it was released.
    for (const id of releasedScheduledClaims) logInfo(`input ${id}: scheduled claim released: its browser never authorized Send before the timeout; it queues again`);
    for (const { id, reason } of retiredRotations) logInfo('input ' + id + ': after-Stop Continue retired: ' + reason);
    for (const [index, row] of next.entries()) if (row.pickupFailedAt !== undefined && current[index]?.pickupFailedAt === undefined) {
      const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
      let context = '';
      try { context = deliveryHooks?.pickupContext?.() ?? ''; } catch { /* the line still says what happened */ }
      logWarn(`input ${row.id}: not sent, no browser picked it up within 60 s (${context ? `${context}; ` : ''}${gb(os.freemem())} GB of ${gb(os.totalmem())} GB memory free)`);
    }
    for (const [index, row] of next.entries()) if (row.recovery && row.state === 'cancelled' &&
      current[index]?.state !== 'cancelled')
      logInfo(`input ${row.id}: ${row.error ?? 'Automatic Continue wait retired after its session left the chat.'} conversation=${row.conversationId} turn=${row.silenceBoundary?.turnId}`);
  }
  const live = entries!;
  if (!live.some(row => row.state === 'queued' && row.rebindPickupAt === null)) return live;
  // Start after all blocking queue writes. Only the timestamp is a background
  // checkpoint: the requeue is already durable, and a cold load of null grants
  // another pickup window without restoring any Send authorization.
  const rebindPickupAt = Date.now();
  entries = live.map(row => row.state === 'queued' && row.rebindPickupAt === null ? { ...row, rebindPickupAt } : row);
  writeDurableSoon(STATE, durableRows(entries));
  return entries;
}
/** Requeue the same durable row once when the browser never claimed it. */
export function retryUnclaimedInput(id: string): Promise<InputEntry | null> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === id);
    const now = Date.now();
    if (!row || row.state !== 'failed' || row.error !== 'Not sent: the browser did not pick up this message within 60 seconds.' ||
        !Number.isFinite(row.pickupFailedAt) || (row.pickupRetryCount !== undefined && row.pickupRetryCount !== 0) ||
        now - row.pickupFailedAt! < UNCLAIMED_PICKUP_RETRY_MIN_MS || now - row.pickupFailedAt! > UNCLAIMED_PICKUP_RETRY_MAX_AGE_MS ||
        now < row.createdAt || now - row.createdAt > UNCLAIMED_PICKUP_RETRY_MAX_AGE_MS || row.sendAuthorizedAt !== undefined || row.deliveredAt !== undefined ||
        row.mode !== 'auto' || row.transportIntent !== 'browser' || row.purpose === 'decision' || row.opening || row.requiresAuthorization ||
        row.cancelledByUser || row.recovery || row.silenceBoundary || row.finishOwner || row.directTurn || row.queuedTurn ||
        row.companionInputId || row.attachments?.length || row.images?.length || row.toolImages?.length || row.delivery ||
        row.attachmentDelivery || row.toolTurnId || row.automation || row.objective || row.stages?.length || row.loopAfterTurn ||
        !row.sessionId || !row.conversationId) return null;
    const session = await getSession(row.sessionId);
    const activity = session ? deliveryHooks?.activity?.(session) ?? { possible: !!session.activeTurnId, exact: !!session.activeTurnId } : null;
    if (!session || session.conversationId !== row.conversationId || activity?.possible || activity?.exact ||
        deliveryHooks?.recoveryAllowed?.(row.sessionId, row.conversationId) !== true ||
        session.browserRecoveryDismissedAt !== undefined || isChatBlocked(row.conversationId) ||
        await conversationWasSuperseded(row.conversationId) || inFlightToolCalls(row.conversationId) > 0) return null;
    const [boundary] = await readRecentEvents(row.sessionId, 1, { kinds: ['turn_start', 'turn_end'] });
    if (boundary?.kind !== 'turn_end' || boundary.time > row.createdAt || boundary.outcome === 'stopped') return null;
    const [newerMessage] = await readRecentEvents(row.sessionId, 1, { kinds: ['user_message'] });
    if (newerMessage && newerMessage.time > row.createdAt) return null;
    if (current.some(other => other.id !== row.id && other.sessionId === row.sessionId &&
        (!terminal(other) || other.createdAt > row.createdAt))) return null;
    const next: InputEntry = { ...row, state: 'queued', owner: null, dueAt: now, offeredAt: undefined,
      completedTurnId: undefined, error: undefined, pickupFailedAt: undefined, pickupRetryCount: 1 };
    await commit(current.map(entry => entry.id === row.id ? next : entry));
    logInfo(`input ${row.id}: requeued the same browser message after one proven pre-Send pickup timeout`);
    return next;
  });
}
type InputCommitOptions = {
  notify?: boolean;
  stillCurrent?: () => boolean | Promise<boolean>;
  onStale?: () => InputEntry[];
};
function durableRows(rows: InputEntry[]): InputEntry[] {
  // A temporary planner keeps only ownership metadata across restart, never its task or answer.
  return rows.map(row => row.lifetime === 'temporary-planner'
    ? { ...row, text: '[Temporary planner]', deliveryText: undefined, response: undefined } : row);
}
async function commit(next: InputEntry[], options: InputCommitOptions = {}): Promise<boolean> {
  let accepted = true;
  try {
    await writeDurableNow(STATE, durableRows(next));
    // Repair a write whose authority changed before publishing any state to callers.
    const validity = options.stillCurrent?.() ?? true;
    if (!(typeof validity === 'boolean' ? validity : await validity)) {
      const fallback = options.onStale?.();
      await writeDurableNow(STATE, durableRows(fallback ?? entries ?? []));
      if (!fallback) return false;
      next = fallback;
      accepted = false;
    }
  }
  catch (error) {
    // durable.ts retries failed generations. Never let a rejected send claim or
    // enqueue become live later behind the caller's back.
    writeDurableSoon(STATE, durableRows(entries ?? []));
    throw error;
  }
  entries = next;
  for (const id of rotationAuthorities.keys()) {
    const row = next.find(entry => entry.id === id);
    if (!row || terminal(row)) rotationAuthorities.delete(id);
  }
  for (const id of unpublishedRotationSends) {
    const row = next.find(entry => entry.id === id);
    if (!row || terminal(row)) unpublishedRotationSends.delete(id);
  }
  wakeBrowserWork();
  for (const listener of inputListeners) { try { listener(); } catch { /* observer only */ } }
  if (options.notify !== false) {
    try { deliveryHooks?.changed(); } catch { /* a detached renderer does not undo a durable commit */ }
  }
  return accepted;
}
/** Reserve the attempt durably before crossing into Goal's control ledger. The failed
 * row is the crash tombstone: an ambiguous settings write is never replayed after a
 * later user Off. Only this live operation may replace it with the successful delivery.
 */
async function transition(current: InputEntry[], next: InputEntry[], automated: InputEntry[], phase: 'before-send' | 'after-send'): Promise<void> {
  if (automated.length) {
    if (!deliveryHooks) throw new Error('Input delivery is not ready');
    const reserved = new Map(automated.flatMap(entry => next.filter(row => sameDelivery(entry, row)).map(row => [row.id, row] as const)));
    await commit(current.map((entry): InputEntry => {
      const claimed = reserved.get(entry.id);
      return claimed ? { ...claimed, state: 'failed', error: phase === 'after-send'
        ? 'Message sent, but automation was not confirmed. Check its chat settings.'
        : 'Automation was not confirmed; this message was not sent. Send again to retry.' } : entry;
    }));
    for (const entry of automated) await deliveryHooks.applyAutomation(entry.conversationId!, entry.automation!, phase, entry.objective, entry.loopAfterTurn);
  }
  await commit(next);
}
/** Freeze the exact transport bytes with its durable claim, never the authored enqueue payload. */
async function prepare(entry: InputEntry, suffix = ''): Promise<InputEntry> {
  if (entry.purpose === 'decision') return entry;
  // Generated openings and plans cannot replace the user's complete request.
  // Keep the authored text intact; freeze the complete objective in the same
  // delivery claim so retries cannot reconstruct a different opening message.
  const text = entry.stages !== undefined && entry.mode !== 'finish'
    ? `Original user request:\n${entry.objective || entry.text}\n\nComplete workflow:\n${[entry.text, ...entry.stages].map((stage, index) => `${index + 1}. ${stage}`).join('\n\n')}\n\nBegin the complete implementation now. Later queued messages are verification checkpoints; do not wait for them to learn or implement requirements. Carry out and verify each received checkpoint before asking for the next one with session_finish; never call it repeatedly just to collect the queue.`
    : entry.objective && (entry.opening || !entry.sessionId)
      ? `Original user request:\n${entry.objective}\n\nOpening instruction:\n${entry.text}\n\nFollow the complete original request, including all constraints, throughout this task.`
      : entry.text;
  const mandatoryOverhead = `${TOOL_INPUT_HEADER}\n\n${finishInstruction(getConfig().ui.finishLeadMinutes)}`;
  const deliveryText = entry.deliveryText ?? await deliveryHooks?.prepareText?.({ ...entry, text: text + suffix }, {
    maxChars: MAX_CHATGPT_MESSAGE_CHARS, maxBytes: TOOL_INPUT_TEXT_BYTES - Buffer.byteLength(mandatoryOverhead)
  }, entry.authoredSource === 'none' ? '' : entry.authoredSource === 'objective' ? entry.objective ?? '' : entry.text) ?? text + suffix;
  // A single input must fit the tool envelope by itself. Aggregate batching below
  // may defer a second input, but cannot silently defer an individually impossible one.
  const envelope = `${TOOL_INPUT_HEADER}${deliveryText}\n\n${finishInstruction(getConfig().ui.finishLeadMinutes)}`;
  if (!deliveryText || deliveryText.length > MAX_CHATGPT_MESSAGE_CHARS || Buffer.byteLength(envelope) > TOOL_INPUT_TEXT_BYTES)
    throw new Error('Prepared message exceeds the delivery limit; shorten the request or plan');
  return { ...entry, deliveryText };
}
function append(current: InputEntry[], entry: InputEntry, stackDirect = false): InputEntry[] {
  if (queuedFollowup(entry)) {
    const positioned = current.filter(row => row.sessionId === entry.sessionId && queuedFollowup(row) && !terminal(row) && row.queueOrder !== undefined);
    if (positioned.length) entry = { ...entry, queueOrder: Math.max(...positioned.map(row => row.queueOrder!)) + 1 };
  }
  // Admission is per durable session. Native composer custody stays with each claim.
  if (!stackDirect && !entry.scheduled && entry.purpose !== 'decision' && !queuedFollowup(entry) && current.some(row => row.sessionId === entry.sessionId && row.purpose !== 'decision' &&
      !(!entry.finishOwner && row.finishOwner && row.state === 'tool') &&
      (!row.scheduled || row.state === 'browser' || row.state === 'tool') &&
      (!queuedFollowup(row) || row.state === 'browser') && ['queued', 'browser', 'tool'].includes(row.state))) {
    throw new Error('One message is already awaiting delivery. Cancel it before sending another.');
  }
  const active = current.filter((row) => !terminal(row) || needsHistory(row) || pendingStages(row));
  const reserved = (row: InputEntry) => row.stagesApplied ? [] : row.stages ?? [];
  if ([...active, entry].reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify({ ...row, images: undefined, toolImages: undefined, stages: reserved(row) })), 0) > 1024000) {
    throw new Error('The message queue is full');
  }
  const imageBytes = (row: InputEntry): number => [...row.images ?? [], ...row.toolImages ?? []].reduce((sum, image) => sum + image.dataUrl.length, 0) +
    (row.attachments ?? []).reduce((sum, file) => sum + (file.preview?.length ?? 0), 0);
  if ([...active, entry].reduce((sum, row) => sum + imageBytes(row), 0) > 4 * 1024 * 1024) throw new Error('The image queue is full');
  const history = current.filter((row) => terminal(row) && !needsHistory(row) && !pendingStages(row)).slice(-50);
  const bytes = (row: InputEntry): number => Buffer.byteLength(row.text) + Buffer.byteLength(row.deliveryText ?? '') + Buffer.byteLength(row.response ?? '') + Buffer.byteLength(JSON.stringify(row.stages ?? [])) + imageBytes(row);
  let retainedBytes = [...history, ...active, entry].reduce((sum, row) => sum + bytes(row), 0);
  while (history.length && retainedBytes > 2048000) retainedBytes -= bytes(history.shift()!);
  // A frozen delivery needs both originals for restart/history until both can be
  // discarded together. Never retain a dangling companion id after trimming.
  const retained = new Set([...history, ...active, entry].map(row => row.id));
  return [...history.filter(row => {
    const root = companionOf(current, row);
    return (!row.companionInputId || retained.has(row.companionInputId)) && (!root || retained.has(root.id));
  }), ...active, ...current.filter(row => !retained.has(row.id) && active.some(root => sameDelivery(root, row) || root.id === row.companionInputId)), entry];
}
/**
 * Whether a message of yours must reach this chat through ChatGPT's composer, never a tool result.
 *
 * On a model that is not Pro, text inside a tool result never reached the model (#1231). Measured
 * 2026-10-12 on GPT-6 Thinking: while the page kept closing a turn whose request kept calling tools,
 * four messages in a row were folded into tool results, never appeared in the conversation and were
 * not acted on as the user's words. Pro turns, images and attachments keep the tool path.
 */
function composerOnlyText(entry: Pick<InputEntry, 'images' | 'attachments' | 'attachmentDelivery' | 'toolImages'> & Parameters<typeof manualInput>[0],
  session: Pick<SessionSummary, 'conversationId' | 'selectedModel'> | null | undefined): boolean {
  const selection = session?.selectedModel;
  return manualInput(entry) && !entry.images?.length && !entry.attachments?.length && !entry.toolImages?.length &&
    !!session?.conversationId && selection?.conversationId === session.conversationId && !!selection.model &&
    !isProModel(selection.model, selection.reasoningEffort);
}
async function target(entry: InputEntry): Promise<string | null> {
  if (entry.purpose === 'decision') {
    if (entry.conversationId && isChatBlocked(entry.conversationId)) throw new Error('Unblock this helper conversation before sending');
    return entry.conversationId;
  }
  if (!entry.sessionId) return null;
  const session = await getSession(entry.sessionId);
  if (entry.opening && session?.origin?.kind === 'desktop' && !session.conversationId) return null;
  if (!session?.conversationId) throw new Error('This recording has no ChatGPT conversation');
  if (isChatBlocked(session.conversationId)) throw new Error('Unblock this conversation before sending');
  // An after-Stop Continue must never be retargeted to a successor conversation.
  // The eligibility gate separately requires the original chat still to own the session.
  if (entry.purpose === 'rotation' && entry.afterStop) {
    if (entry.conversationId && isChatBlocked(entry.conversationId)) throw new Error('Unblock this conversation before sending');
    return entry.conversationId;
  }
  return session.conversationId;
}
/**
 * A branch is the first plain message of a new chat, from a chat that still shows that ChatGPT
 * conversation. Whether the reply exists there is the page's to prove, just before Send.
 */
async function assertBranchSource(input: InputArgs, requested: SessionSummary | null, retryOpening: boolean): Promise<void> {
  const branch = input.branch;
  // A branch that has not started yet retries only in its own reserved chat, at the same reply:
  // anything else would quietly turn it into an unrelated new chat.
  const reserved = requested?.origin?.branchOf;
  if (input.sessionId && (!reserved || !retryOpening || !branch || reserved.conversationId !== branch.conversationId ||
      reserved.messageId !== branch.messageId || requested?.origin?.fromSessionId !== branch.sessionId))
    throw new Error('This branch can only start at the reply it was made from');
  if (!branch) throw new Error('This branch can only start at the reply it was made from');
  if (input.mode !== 'auto' || input.stages?.length || input.delivery || input.attachmentDelivery)
    throw new Error('Start a branch with one plain message');
  const source = await getSession(branch.sessionId);
  if (!source || source.origin?.kind === 'worker' || source.origin?.kind === 'helper')
    throw new Error('This chat cannot be branched');
  if (source.conversationId !== branch.conversationId)
    throw new Error('The chat you branched from changed; branch again from its reply');
  if (isChatBlocked(branch.conversationId)) throw new Error('Unblock this conversation before sending');
  // Its page is opened a second time to make the branch; never beside a turn still working there.
  if (source.activeTurnId) throw new Error('Wait until the chat you branch from finishes its turn, then send again');
}
/**
 * An edit replaces one recorded question of the chat's current ChatGPT conversation, its newest
 * version, as one plain message sent now, never beside a running turn. Whether the question is
 * still on the page is the page's to prove, just before Send.
 */
async function assertEditSource(input: InputArgs, entry: InputEntry): Promise<void> {
  const edit = input.edit!;
  if (!input.sessionId || entry.opening) throw new Error('Edit a message in the chat it was sent in');
  if (input.branch) throw new Error('Edit a message in the chat it was sent in');
  if (input.mode !== 'auto' || input.stages?.length || input.delivery || input.attachmentDelivery || input.images?.length || input.attachments?.length)
    throw new Error('Send an edit as one plain message');
  const session = await getSession(input.sessionId);
  if (!session || session.origin?.kind === 'worker' || session.origin?.kind === 'helper') throw new Error('This chat\'s messages cannot be edited');
  if (!session.conversationId) throw new Error('This recording has no ChatGPT conversation');
  if (isChatBlocked(session.conversationId)) throw new Error('Unblock this conversation before sending');
  if (session.activeTurnId) throw new Error('Wait until this chat finishes its turn, then edit again');
  // Only the chat ChatGPT shows now: a chat left through Compact & Resume has its own messages.
  const since = Math.max(0, ...Object.values(session.retiredChatAt ?? {}));
  const questions = (await readEvents(input.sessionId, { kinds: ['user_message'] }))
    .filter((event): event is Extract<SessionEvent, { kind: 'user_message' }> => event.kind === 'user_message');
  const versions = questions.filter(event => event.messageId === edit.messageId);
  const latest = versions.at(-1);
  if (!latest || versions[0]!.time < since) throw new Error('That message is no longer in this ChatGPT chat, so it cannot be edited');
  if (questions.some(event => event.replaces === edit.messageId)) throw new Error('That message was edited already; edit its newest version');
  if (userPromptText(latest.message.text) !== null) entry.editFramed = true;
}
async function finishInputCurrent(entry: InputEntry): Promise<boolean> {
  // Periodic generation was retired; persisted rows cannot regain delivery authority.
  if (!entry.finishOwner || entry.finishOwner.periodic || !entry.sessionId) return false;
  const session = await getSession(entry.sessionId), config = getConfig();
  return !!session?.conversationId && session.conversationId === entry.conversationId &&
    session.activeTurnId === entry.finishOwner.turnId && session.finishTurn?.turnId === entry.finishOwner.turnId &&
    !session.finishTurn.released && config.ui.finishTool === true && !isChatBlocked(session.conversationId) &&
    session.origin?.kind !== 'worker' && session.origin?.kind !== 'helper' &&
    // Earlier finish decisions always used Loop. A mode change cannot deliver
    // either a legacy Loop instruction or a newly drafted decision for the old mode.
    (entry.finishOwner.mode ?? 'loop') === goalDrivingMode(session.conversationId) &&
    (entry.finishOwner.userRequested === true || automaticFinishEnabled(session.conversationId));
}
/** The accepted outbox identity repairs a partially materialized session after restart. */
async function materializeOpening(entry: InputEntry): Promise<void> {
  if (!entry.opening || !entry.sessionId) return;
  const existing = await getSession(entry.sessionId);
  const recoveredExactOwner = !!existing && entry.requestedSessionId === null && !!entry.conversationId &&
    existing.conversationId === entry.conversationId &&
    existing.origin?.kind !== 'worker' && existing.origin?.kind !== 'helper';
  const session = recoveredExactOwner ? existing : await createSession({ reservedId: entry.sessionId,
    title: userTitle(entry.text, authoredTextOf(entry)), titleSource: 'fallback',
    origin: entry.branch
      ? { kind: 'desktop', fromSessionId: entry.branch.sessionId, agentId: null, task: '',
        branchOf: { conversationId: entry.branch.conversationId, messageId: entry.branch.messageId } }
      : { kind: 'desktop', fromSessionId: null, agentId: null, task: '' } });
  if (session.conversationId && session.conversationId !== entry.conversationId)
    throw new Error('Reserved opening session belongs to another ChatGPT conversation');
  if (entry.projectId && session.projectId !== entry.projectId) await assignSessionProject(session.id, entry.projectId);
}
/**
 * Files the app's automatic continue into a long running turn (#1402).
 *
 * Turns past about 35 minutes almost always broke (stream lost, delivery timeout); Stop and
 * "continue" by hand never did. A native send into the running turn is exactly that: ChatGPT ends
 * the turn as interrupted and continues in a fresh one, and a command in flight keeps its result
 * (measured 2026-10-09). The row is the ordinary direct message for that turn, marked `rotation`:
 * it is no one's typed message, so a page that cannot take it drops it rather than keeping it for
 * after the turn, and a message of the user's own replaces it before it is handed out. Filed only
 * for that exact running turn, never beside another pending message, never for Pro or a blocked chat.
 */
export function fileRotationInput(sessionId: string, turnId: string): Promise<InputEntry | null> {
  return serial(async () => {
    const current = await load();
    if (current.some(row => row.sessionId === sessionId && !terminal(row))) return null;
    const session = await getSession(sessionId);
    if (!session?.conversationId || session.activeTurnId !== turnId || isChatBlocked(session.conversationId)) return null;
    const policy = await sessionInputPolicy(sessionId);
    if (policy.directTurn?.id !== turnId) return null;
    const now = Date.now();
    const entry: InputEntry = { id: randomUUID(), sessionId, text: rotationMessage(), mode: 'auto', dueAt: now, model: null, reasoningEffort: null,
      authoredSource: 'none', purpose: 'rotation', directTurn: policy.directTurn, transportIntent: 'browser',
      queuedTurn: { conversationId: session.conversationId, turnId }, state: 'queued', owner: null, createdAt: now,
      conversationId: session.conversationId };
    await commit(append(current, entry));
    // The page types it itself and ChatGPT sends it back as a sent message: noted, so the recorder marks that one
    // message automatic and the timeline does not show the app's own rotation prompt as a person's steer.
    noteAutomaticReply(session.conversationId, entry.text);
    return { ...entry };
  });
}

/**
 * The fresh-turn continue for a turn the app stopped (`ui.rotateStopFallback`): an ordinary message,
 * sent once ChatGPT shows the stop and nothing runs. Nothing else of the person's may be waiting.
 */
export function fileRotationContinueAfterStop(sessionId: string, turnId: string, expectedConversationId: string,
  stillOwed: (() => boolean) & Partial<Pick<OwedAuthority, 'since'>> = () => true): Promise<InputEntry | null> {
  const since = stillOwed.since ?? Date.now();
  return serial(async () => {
    const current = await load();
    if (current.some(row => row.sessionId === sessionId && !terminal(row))) {
      logInfo('turn rotation: after-Stop Continue not filed: a message is already waiting');
      return null;
    }
    if (current.some(row => afterStopRotation(row) && row.sessionId === sessionId && row.conversationId === expectedConversationId &&
        row.queuedTurn?.turnId === turnId && ['sent', 'unconfirmed'].includes(deliveryProof(row)))) {
      logInfo(`turn rotation: after-Stop Continue not filed: previous Send for this stopped turn may have reached ChatGPT`);
      return null;
    }
    return withSessionMutationFence(sessionId, async session => {
      const refusal = session.conversationId !== expectedConversationId ? 'conversation changed'
        : session.activeTurnId ? 'a turn is running' : isChatBlocked(expectedConversationId) ? 'chat blocked'
        : !stillOwed() ? 'obligation withdrawn' : null;
      if (refusal) {
        logInfo(`turn rotation: after-Stop Continue not filed: ${refusal}`);
        return null;
      }
      const now = Date.now();
      const entry: InputEntry = { id: randomUUID(), sessionId, text: rotationMessage(), mode: 'auto', dueAt: now, model: null, reasoningEffort: null,
        authoredSource: 'none', purpose: 'rotation', afterStop: true, transportIntent: 'browser',
        queuedTurn: { conversationId: expectedConversationId, turnId }, state: 'queued', owner: null, createdAt: now,
        conversationId: expectedConversationId };
      rotationAuthorities.set(entry.id, { current: stillOwed, questionOrigin: session.nativeQuestion?.origin ?? 0, since });
      let published = false;
      try {
        if (!await commit(append(current, entry), { stillCurrent: () => stillOwed() && !isChatBlocked(expectedConversationId) })) {
          logInfo('turn rotation: after-Stop Continue withdrawn during outbox save: obligation or permission changed');
          return null;
        }
        published = true;
      } finally { if (!published) rotationAuthorities.delete(entry.id); }
      // The page types it itself and ChatGPT sends it back as a sent message: noted, so the recorder marks that one
      // message automatic and the timeline does not show the app's own rotation prompt as a person's steer.
      noteAutomaticReply(expectedConversationId, entry.text);
      return { ...entry };
    });
  });
}

/**
 * Where a fresh-turn continue (#1402) stands, for the tool call held for it (#1662): not yet sent,
 * being sent (Send is authorized), or settled either way.
 */
export function rotationDelivery(id: string): Promise<'pending' | 'sending' | 'declined' | 'settled'> {
  return serial(async () => {
    const row = (await load()).find(entry => entry.id === id);
    if (!row || row.purpose !== 'rotation') return 'settled';
    if (row.state === 'cancelled' && declinedRotations.has(id)) return 'declined';
    if (row.state === 'queued' || (row.state === 'browser' && row.sendAuthorizedAt === undefined)) return 'pending';
    return row.state === 'browser' ? 'sending' : 'settled';
  });
}

/**
 * Withdraws a fresh-turn continue that has not been sent, once the call it was held for has to
 * answer. Sent after that answer it would land in the gap where ChatGPT queues it behind the
 * reply. Nobody's message, so it leaves no notice; the turn is tried again at a later call.
 * Says where it was: still `queued` (no page picked it up) or claimed by a `browser` page that
 * had not reached Send; null when there was nothing left to withdraw.
 */
export function withdrawUnsentRotation(id: string): Promise<'queued' | 'browser' | null> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === id && entry.purpose === 'rotation' &&
      (entry.state === 'queued' || (entry.state === 'browser' && entry.sendAuthorizedAt === undefined)));
    if (!row) return null;
    await commit(current.map(entry => entry === row ? { ...entry, state: 'cancelled' as const } : entry));
    return row.state === 'queued' ? 'queued' : 'browser';
  });
}

export function enqueueInput(raw: InputArgs, finishOwner?: InputEntry['finishOwner'], options: InputCommitOptions = {}): Promise<InputEntry> {
  return serial(async () => {
    const input = inputArgs.parse(raw);
    const localId = input.sessionId ?? input.id;
    assertSessionNotRemoving(localId, 'enqueue input');
    const scheduled = input.scheduled !== undefined;
    if (scheduled) {
      if (finishOwner) throw new Error('Scheduled messages cannot be attached to a finish turn');
      // The schedule owns a future browser message. Callers cannot turn it into an
      // Inject-now/tool send by supplying a different mode or delivery hint.
      input.mode = 'auto';
      delete input.delivery;
      delete input.attachmentDelivery;
    }
    if (input.stages !== undefined && JSON.stringify([input.text, ...input.stages]).length > 12000)
      throw new Error('Keep the complete plan below 12,000 characters');
    const current = await load();
    assertSessionNotRemoving(localId, 'enqueue input');
    const prior = current.find((entry) => entry.id === input.id);
    if (prior) {
      const comparablePrior = { ...prior, sessionId: prior.opening ? prior.requestedSessionId ?? null : prior.sessionId,
        mode: scheduled ? 'auto' as const : prior.requestedMode ?? prior.mode };
      if (scheduled) {
        delete comparablePrior.delivery;
        delete comparablePrior.attachmentDelivery;
        delete comparablePrior.transportIntent;
      }
      if (JSON.stringify(inputArgs.parse(comparablePrior)) !== JSON.stringify(input)) throw new Error('Message id already belongs to different input');
      if (!terminal(prior)) await materializeOpening(prior);
      return { ...prior };
    }
    const requestedSession = input.sessionId ? await getSession(input.sessionId) : null;
    // Explicit injection has its own recipient and can never spend a browser completion.
    const activity = requestedSession && input.delivery !== 'tool' && input.attachmentDelivery !== 'tool'
      ? deliveryHooks?.activity?.(requestedSession) : null;
    // Ordinary inputs can attach to an exact browser-observed turn. Scheduled
    // delivery has no tool/direct-turn route and requires a recorded boundary.
    const sourceTurn = requestedSession?.activeTurnId ?? (activity?.exact ? activity.turnId ?? null : null);
    const queuedTurn = requestedSession?.conversationId && sourceTurn
      ? { conversationId: requestedSession.conversationId, turnId: sourceTurn } : undefined;
    let policy = input.sessionId ? await sessionInputPolicy(input.sessionId) : null;
    // An unrecorded browser-only activity has no durable completion boundary;
    // leave it browser-only auto and wait for the idle transport fence.
    if (scheduled) input.mode = requestedSession?.activeTurnId ? 'after-turn' : 'auto';
    const previousOpening = [...current].reverse().find(row => row.opening && row.sessionId === input.sessionId);
    // An explicit reviewed resend may replace a proven pre-send failure in the same
    // local chat. An ambiguous native Send still owns its receipt; never replay it.
    const retryOpening = !!(input.sessionId && requestedSession?.origin?.kind === 'desktop' && !requestedSession.conversationId &&
      previousOpening && terminal(previousOpening) && neverAuthorized(previousOpening));
    const requestedMode = input.mode;
    let toolImages: InputImage[] | undefined;
    let injectionOwner: { conversationId: string; turnId: string } | undefined;
    // Inject now reaches the model only as a real message (see sessionInputPolicy): when the running
    // turn takes one, the explicit choice goes through the composer too. Files keep the tool path.
    if (input.delivery === 'tool' && !input.attachmentDelivery && !input.attachments?.length && !input.images?.length &&
        input.mode === 'auto' && !finishOwner && !input.stages?.length && policy?.directTurn) delete input.delivery;
    // Not a Pro turn and no direct turn to join: the text waits for the composer instead.
    if (!finishOwner && !input.stages?.length && composerOnlyText({ ...input, mode: input.mode }, requestedSession)) {
      if (input.delivery === 'tool') delete input.delivery;
      if (policy?.canInject) policy = { ...policy, canInject: false };
    }
    const toolDelivery = input.delivery === 'tool' || input.attachmentDelivery === 'tool';
    if (toolDelivery) {
      const turnId = policy?.directTurn?.id ?? policy?.injectionTurnId;
      if (!input.sessionId || input.mode !== 'auto' || finishOwner || input.stages?.length || !turnId ||
          (input.images?.length ?? 0) + (input.attachments?.length ?? 0) > MAX_INPUT_IMAGES)
        throw new Error(`Inject up to ${MAX_INPUT_IMAGES} images into an active chat; otherwise use Send or After this turn`);
      const owner = await getSession(input.sessionId);
      if (!owner?.conversationId) throw new Error('Inject into an active chat');
      injectionOwner = { conversationId: owner.conversationId, turnId };
      if (input.attachments?.length) toolImages = await normalizeInputAttachments(input.attachments);
    } else if (input.attachments?.length) {
      await validateInputAttachments(input.attachments);
      // Native files belong to the next browser message, never a tool-result injection.
      if (finishOwner) throw new Error('Automatic finish messages cannot attach files');
      if (input.mode === 'finish' || (input.mode === 'auto' && (policy?.canInject || policy?.directTurn))) input.mode = 'after-turn';
    } else if (!scheduled && input.mode === 'after-turn' && policy?.queueAtFinish) input.mode = 'finish';
    if (input.mode === 'finish' || input.stages?.length) {
      const session = input.sessionId ? await getSession(input.sessionId) : null;
      if ((input.mode === 'finish' && !session?.conversationId) || session?.origin?.kind === 'worker') throw new Error('Queue staged tasks in a normal chat');
    }
    // Unattributed work can fence browser Send without making this chat a tool recipient.
    // Leave that input neutral until the existing serialized claim selects a safe transport.
    const transportIntent = scheduled ? 'browser' as const : toolDelivery ? 'tool' as const : input.attachments?.length ? 'browser' as const : input.mode === 'auto' && !finishOwner
      ? policy?.canInject ? 'tool' as const : !policy || policy.browserAllowed || policy.directTurn ? 'browser' as const : undefined : undefined;
    const directTurn = !scheduled && !toolDelivery && input.mode === 'auto' && !finishOwner && input.dueAt <= Date.now() ? policy?.directTurn : null;
    const entry: InputEntry = { ...input, ...(queuedTurn ? { queuedTurn } : {}), ...(toolImages ? { toolImages } : {}), ...(directTurn ? { directTurn } : {}),
      ...(injectionOwner ? { toolTurnId: injectionOwner.turnId } : {}), ...(transportIntent ? { transportIntent } : {}),
      ...(!scheduled && requestedMode !== input.mode ? { requestedMode } : {}), ...(finishOwner ? { finishOwner } : {}), state: 'queued', owner: null, createdAt: Date.now(), conversationId: null };
    if (input.projectId) {
      await projectWorkspace(input.projectId);
      if (input.sessionId) {
        const session = await getSession(input.sessionId);
        if (session?.projectId !== input.projectId) throw new Error('Message project does not match the session');
        await getSessionProject(input.sessionId);
      }
    }
    const authoredOrdinary = (input.authoredSource ?? 'text') === 'text' && input.mode !== 'finish' &&
      !finishOwner && !input.stages?.length;
    if (getConfig().ui.autoSelectSkills === true && authoredOrdinary && invokedSkills(input.text).length === 0) {
      const folder = input.sessionId ? await getSessionProject(input.sessionId)
        : input.projectId ? await projectWorkspace(input.projectId) : null;
      entry.autoSkills = await autoSelectManagedSkills(input.text, { projectPath: localProjectPath(folder) });
    }
    if (retryOpening) { entry.opening = true; entry.requestedSessionId = input.sessionId; }
    entry.conversationId = await target(entry);
    if (!input.sessionId) {
      entry.opening = true;
      entry.sessionId = input.id;
    }
    if (input.branch || (requestedSession?.origin?.branchOf && !requestedSession.conversationId))
      await assertBranchSource(input, requestedSession, retryOpening);
    if (input.edit) await assertEditSource(input, entry);
    if (finishOwner && !(await finishInputCurrent(entry))) throw new Error('The automatic follow-up no longer belongs to an active turn');
    if (injectionOwner) {
      policy = await sessionInputPolicy(input.sessionId!);
      const owner = await getSession(input.sessionId!);
      const turnId = policy.directTurn?.id ?? policy.injectionTurnId;
      if (turnId !== injectionOwner.turnId || owner?.conversationId !== injectionOwner.conversationId || entry.conversationId !== injectionOwner.conversationId)
        throw new Error(input.delivery === 'tool'
          ? 'The active chat changed while preparing injection; send again'
          : 'The active chat changed while preparing images; send again');
    }
    if (scheduled && input.sessionId) {
      // Recheck after all asynchronous preparation. A turn can begin after the
      // runner's summary lookup or during enqueue; keep the row browser-only and
      // let the normal idle/after-turn gates decide when it may be claimed.
      policy = await sessionInputPolicy(input.sessionId);
      const latestSession = await getSession(input.sessionId);
      // Browser activity without a recorded turn has no completion boundary;
      // its scheduled send remains 'auto' and the idle browser gate waits.
      const latestTurnId = latestSession?.activeTurnId ?? null;
      entry.mode = latestTurnId ? 'after-turn' : 'auto';
      delete entry.requestedMode;
      if (latestTurnId && latestSession?.conversationId)
        entry.queuedTurn = { conversationId: latestSession.conversationId, turnId: latestTurnId };
      else delete entry.queuedTurn;
      delete entry.directTurn;
      delete entry.toolTurnId;
      delete entry.delivery;
      delete entry.attachmentDelivery;
      entry.transportIntent = 'browser';
    }
    // User input supersedes only automatic work that has never been handed out.
    // Offered tool receipts retain their identity until a later request proves receipt.
    const prioritized = !finishOwner ? current.map(row => row.sessionId === entry.sessionId &&
      ((row.finishOwner && row.state === 'queued') || (row.recovery && !terminal(row) && row.sendAuthorizedAt === undefined) ||
        (row.purpose === 'rotation' && !terminal(row) && row.sendAuthorizedAt === undefined))
      ? { ...row, state: 'cancelled' as const, error: 'Replaced by your new instruction before delivery.' } : row) : current;
    let next = append(prioritized, entry, !scheduled && input.mode === 'auto' && !finishOwner && policy?.canInject === true);
    // A finish plan belongs to an existing session now. Publish every editable
    // checkpoint atomically; no composer text or first-send receipt owns its life.
    if (entry.mode === 'finish') next = materializeStages(next, entry);
    assertSessionNotRemoving(localId, 'enqueue input');
    await commit(next, options);
    try { await materializeOpening(entry); }
    catch (error) {
      const failed = { ...entry, error: ('Local chat setup failed: ' + (error as Error).message).slice(0, 200) };
      await commit(next.map(row => row.id === entry.id ? failed : row), options);
      throw error;
    }
    return { ...next.find(row => row.id === entry.id)! };
  });
}
function materializeStages(current: InputEntry[], entry: InputEntry): InputEntry[] {
  const sessionId = entry.sessionId ?? entry.deliveredSessionId;
  if (!sessionId || entry.stages === undefined || entry.stagesApplied) return current;
  let next = current.map(row => row.id === entry.id ? { ...row, stagesApplied: true } : row);
  // Checkpoints inherit the current chat model, including later user selections.
  for (const [index, text] of entry.stages.entries()) next = append(next, {
    id: randomUUID(), sessionId, projectId: entry.projectId, text, authoredSource: 'none', mode: 'finish', dueAt: entry.createdAt + index,
    model: null, reasoningEffort: null, state: 'queued', owner: null, createdAt: entry.createdAt + index, conversationId: entry.conversationId,
    ...(entry.queuedTurn ? { queuedTurn: entry.queuedTurn } : {})
  });
  return next;
}
const attachmentIdsByOutbox = new WeakMap<InputEntry[], Set<string>>();
/** Read the published queue without taking its lock: admission can itself be
 * waiting for the staging lock that calls this at the point of pruning. */
export function outboxRetainsAttachment(id: string): boolean {
  const current = entries;
  if (!current) return true; // An unloaded queue cannot establish that a file is unreferenced.
  let ids = attachmentIdsByOutbox.get(current);
  if (!ids) {
    ids = new Set(current.filter(row => !terminal(row)).flatMap(row => row.attachments?.map(file => file.id) ?? []));
    attachmentIdsByOutbox.set(current, ids);
  }
  return ids.has(id);
}

/**
 * The last reason found per queued message, so a wait is told once and again only when it changes.
 * Every change is recorded, including to a reason told elsewhere, so a turn wait that comes back
 * after a slot wait is told again. One record per queued message: `recordQueueWaits` drops the
 * record when the row leaves the queue, so a live row is never forgotten.
 */
const waitTold = new Map<string, QueueWaitReason>();
function noteQueueWait(id: string, wait: QueueWait | null): void {
  if (!wait) { waitTold.delete(id); return; }
  const before = waitTold.get(id);
  waitTold.set(id, wait.reason);
  // A send-check hold and a slot wait are already told, once each, where they are decided.
  if (before === wait.reason || wait.reason === 'slot' || wait.reason === 'send-check') return;
  logInfo(`input ${id} waits: ${queueWaitLogText(wait.reason, wait.text)}`);
}
/**
 * The reason each queued message was last found waiting by the pass that offers messages to pages,
 * for `listInputs` to show; never saved. Filled there, where those gates are already read, so the
 * list itself stays a plain read.
 */
const queueWaits = new Map<string, QueueWaitReason>();
/** Looks at what the offer pass did not offer, and records why. Read-only: the gates decide, this reports. */
async function recordQueueWaits(rows: InputEntry[], offeredIds: ReadonlySet<string>): Promise<void> {
  let changedShown = false;
  for (const entry of rows) {
    if (entry.state !== 'queued' || entry.error || entry.dueAt > Date.now() || offeredIds.has(entry.id)) {
      if (queueWaits.delete(entry.id)) changedShown = true;
      waitTold.delete(entry.id);
      continue;
    }
    let wait: QueueWait | null = null;
    try { wait = await offerWait(entry, rows, true); } catch { /* an unreadable chat is shown by its own error */ }
    noteQueueWait(entry.id, wait);
    const before = queueWaits.get(entry.id);
    if (wait) queueWaits.set(entry.id, wait.reason); else queueWaits.delete(entry.id);
    if (visibleQueueWait(before) !== visibleQueueWait(wait?.reason)) changedShown = true;
  }
  const present = new Set(rows.map(row => row.id));
  for (const id of [...queueWaits.keys()]) if (!present.has(id)) queueWaits.delete(id);
  for (const id of [...waitTold.keys()]) if (!present.has(id)) waitTold.delete(id);
  if (changedShown) deliveryHooks?.changed();
}
export function listInputs(): Promise<InputEntry[]> {
  return serial(async () => {
    const current = await retireRemovedSessionReceipts(await load(), true);
    let next: InputEntry[] = [];
    for (const entry of current) {
      if (entry.purpose !== 'decision' && (entry.state === 'sent' || (entry.state === 'cancelled' && entry.deliveredAt !== undefined)) && !entry.sessionId && entry.conversationId && !entry.deliveredSessionId) {
        const session = await findSessionByConversation(entry.conversationId, { requireUnique: true });
        next.push(session ? { ...entry, deliveredSessionId: session.id } : entry);
      } else next.push(entry);
    }
    for (const entry of [...next]) {
      if (entry.state === 'sent') next = materializeStages(next, entry);
    }
    if (next.length !== current.length || next.some((entry, index) => entry !== current[index])) await commit(next);
    await publishHistory();
    return ordered(await load()).map((entry) => {
      const slot = entry.state === 'queued' ? slotWaits.get(entry.id) : undefined;
      const waitReason = entry.state === 'queued' && !entry.error ? visibleQueueWait(queueWaits.get(entry.id)) : undefined;
      return { ...entry, ...(slot ? { slotWait: slot.startsWith('ChatGPT asked to slow down') ? 'paused' as const : 'slots' as const } : {}),
        ...(waitReason ? { waitReason } : {}) };
    });
  });
}
export interface PickupRecoveryState { attempts: number; nextAt?: number; stoppedAt?: number }

async function rowsForPickupSource(current: InputEntry[], sessionId: string, sourceTurnId: string): Promise<InputEntry[]> {
  const matching: InputEntry[] = [];
  for (const entry of current) {
    if (entry.sessionId !== sessionId || entry.purpose === 'decision' || entry.opening) continue;
    if (await eligibleStageEnd(entry) === sourceTurnId) matching.push(entry);
  }
  return matching;
}

function mergedPickupState(rows: InputEntry[], inherited?: PickupRecoveryState): PickupRecoveryState {
  const attempts = Math.min(BROWSER_PICKUP_ATTEMPT_LIMIT,
    Math.max(inherited?.attempts ?? 0, ...rows.map(row => row.pickupRecovery?.attempts ?? 0)));
  // The next slow retry belongs to the newest reload, before and after the chat shows as stopped.
  const nextAt = (inherited?.attempts === attempts ? inherited.nextAt : undefined) ??
    rows.find(row => row.pickupRecovery?.attempts === attempts)?.pickupRecovery?.nextAt;
  const stoppedAt = inherited?.stoppedAt ?? rows.find(row => row.pickupRecovery?.stoppedAt)?.pickupRecovery?.stoppedAt;
  if (stoppedAt || attempts >= BROWSER_PICKUP_MAX_ATTEMPTS) return { attempts, stoppedAt: stoppedAt ?? Date.now(), ...(nextAt ? { nextAt } : {}) };
  return { attempts, ...(nextAt ? { nextAt } : {}) };
}

/** Copies a source-turn budget to every durable input owner, so reorder/replacement cannot reset it. */
export function syncQueuedPickupRecoveryNow(inputId: string, sourceTurnId: string, state: PickupRecoveryState): Promise<PickupRecoveryState | null> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === inputId && entry.state === 'queued');
    if (!row?.sessionId || row.purpose === 'decision' || await eligibleStageEnd(row) !== sourceTurnId) return null;
    const matches = await rowsForPickupSource(current, row.sessionId, sourceTurnId);
    const merged = mergedPickupState(matches, state);
    const next = current.map(entry => matches.includes(entry) && !samePickupState(entry.pickupRecovery, merged)
      ? { ...entry, pickupRecovery: merged } : entry);
    if (next.some((entry, index) => entry !== current[index])) await commit(next);
    return merged;
  });
}

function samePickupState(a: PickupRecoveryState | undefined, b: PickupRecoveryState): boolean {
  return a?.attempts === b.attempts && a?.nextAt === b.nextAt && a?.stoppedAt === b.stoppedAt;
}

/** Reserve a source-turn reload against all of its queued owners before browser handout. */
/**
 * `expected`: the attempts the caller read before deciding a retry is due. Another pass that reserved
 * meanwhile moved the count past it, and this one then reserves nothing (CodeRabbit on #1979).
 */
export function recordQueuedPickupAttemptNow(inputId: string, sourceTurnId: string, at: number, nextAt?: number, inherited?: PickupRecoveryState, expected?: number): Promise<PickupRecoveryState | null> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === inputId);
    if (!row || !row.sessionId || row.purpose === 'decision' || row.state !== 'queued' ||
        await eligibleStageEnd(row) !== sourceTurnId) return null;
    const session = await getSession(row.sessionId);
    if (!session || session.conversationId !== row.conversationId || session.browserRecoveryDismissedAt !== undefined) return null;
    const matches = await rowsForPickupSource(current, row.sessionId, sourceTurnId);
    const prior = mergedPickupState(matches, inherited);
    if (expected !== undefined && prior.attempts > expected) return null;
    // Past the quick burst the chat shows as stopped, and slow retries go on until the hard bound.
    if (prior.attempts >= BROWSER_PICKUP_ATTEMPT_LIMIT) {
      const next = current.map(entry => matches.includes(entry) && !samePickupState(entry.pickupRecovery, prior)
        ? { ...entry, pickupRecovery: prior } : entry);
      if (next.some((entry, index) => entry !== current[index])) await commit(next);
      return null;
    }
    const attempts = prior.attempts + 1;
    const stoppedAt = prior.stoppedAt ?? (attempts >= BROWSER_PICKUP_MAX_ATTEMPTS ? at : undefined);
    const pickupRecovery = { attempts, ...(nextAt !== undefined ? { nextAt } : {}), ...(stoppedAt ? { stoppedAt } : {}) };
    const next = current.map(entry => matches.includes(entry) ? { ...entry, pickupRecovery } : entry);
    await commit(next);
    return { attempts, ...('nextAt' in pickupRecovery && pickupRecovery.nextAt ? { nextAt: pickupRecovery.nextAt } : {}),
      ...('stoppedAt' in pickupRecovery && pickupRecovery.stoppedAt ? { stoppedAt: pickupRecovery.stoppedAt } : {}) };
  });
}
/** A sent receipt survives a recorder failure. Existing outbox reads retry publication,
 * never transport; the stable canonical key makes a lost recording ACK idempotent. */
/** Messages whose pending history entry was already reported, so a store that keeps failing logs one line each. */
const historyRetryLogged = new Set<string>();
async function publishHistory(): Promise<void> {
  const current = await load();
  const recorded = new Set<string>();
  const anchored = new Map<string, number>();
  for (const row of current) {
    if (!needsHistory(row) || companionOf(current, row)) continue;
    const anchorCommitted = (seq: number) => {
      anchored.set(row.id, seq);
      if (row.companionInputId) anchored.set(row.companionInputId, seq);
    };
    try { if (deliveryHooks?.recordDelivered && await deliveryHooks.recordDelivered(combinedInput(row, current.find(other => other.id === row.companionInputId)), anchorCommitted)) {
      recorded.add(row.id);
      if (row.companionInputId) recorded.add(row.companionInputId);
    } }
    catch {
      // Delivered, retained, and still visible until canonical recording succeeds. The retry is silent by
      // design, so say once per message that it is waiting, never why (the error can hold paths).
      if (!historyRetryLogged.has(row.id)) {
        historyRetryLogged.add(row.id);
        logWarn(`input ${row.id}: its history entry could not be recorded yet; it stays pending and is retried`);
      }
    }
  }
  for (const id of recorded) historyRetryLogged.delete(id);
  if (recorded.size || current.some(row => anchored.has(row.id) && (!row.historyAnchored || row.historySeq !== anchored.get(row.id)))) {
    try { await commit(current.map(row => recorded.has(row.id) || anchored.has(row.id)
      ? { ...row, ...(recorded.has(row.id) ? { historyRecorded: true } : {}), ...(anchored.has(row.id) ? { historyAnchored: true, historySeq: anchored.get(row.id) } : {}) } : row)); }
    catch { /* the durable delivery receipt remains; canonical retry is idempotent */ }
  }
}
export function cancelInput(id: string): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const selected = current.find((entry) => entry.id === id);
    const found = selected && (companionOf(current, selected) ?? selected);
    if (!found || !['queued', 'browser', 'failed', 'cancelled'].includes(found.state)) return false;
    await commit(current.map((entry) => sameDelivery(found, entry) ? { ...entry, state: 'cancelled', cancelledByUser: true,
      error: found.state === 'browser' ? found.requiresAuthorization && found.sendAuthorizedAt === undefined
        ? 'Not sent: this delivery was cancelled before Send was authorized.'
        : 'Cancelled locally. Delivery to ChatGPT is unconfirmed; the message may already have been sent.'
        : found.state === 'queued' ? undefined : entry.error } : entry));
    decisionWaiters.get(id)?.reject(new Error('goal_browser_cancelled'));
    decisionWaiters.delete(id);
    await removeWithdrawnOpening(entries!.find(row => row.id === found.id)!, entries!);
    return true;
  });
}

export type DismissUnconfirmed = 'dismissed' | 'not_found' | 'refused';

/**
 * Retire the record of a message that was handed out as a tool result and never confirmed (#2440).
 * Cancel refuses it because the message may have reached ChatGPT, and that refusal stays: this is
 * for a person who looked at the chat and decided it did not arrive. The row ends as cancelled with
 * the same "will not be resent" outcome the app already shows, so its delivery stays `unconfirmed`
 * (it is not claimed as unsent) and nothing offers it again. A tool call still running in the chat
 * may be carrying it, so that is refused too.
 */
export function dismissUnconfirmedInput(id: string): Promise<DismissUnconfirmed> {
  return serial(async () => {
    const current = await load();
    const row = current.find((entry) => entry.id === id);
    if (!row) return 'not_found';
    if (row.state !== 'tool' || row.deliveredAt !== undefined || row.offeredAt === undefined || row.purpose === 'decision' ||
        row.opening || row.companionInputId || current.some((other) => other.companionInputId === row.id) ||
        (row.conversationId && inFlightToolCalls(row.conversationId) > 0)) return 'refused';
    await commit(current.map((entry) => entry === row
      ? { ...entry, state: 'cancelled', cancelledByUser: true, dismissedHandout: true, error: UNCONFIRMED_SEND } : entry));
    offered.delete(id);
    return 'dismissed';
  });
}

/** Retire an unbound chat's opening before Remove deletes its local reservation.
 * Unlike Cancel delivery, Remove detaches any late receipt from that reservation.
 * Keep the admission tombstone and Send evidence: an authorized Send may have happened. */
export function retireRemovedOpening(sessionId: string): Promise<string[]> {
  return serial(async () => {
    const current = await load();
    const retired = new Set<string>();
    const next = current.map((row): InputEntry => {
      if (!row.opening || row.sessionId !== sessionId || row.deliveredAt !== undefined ||
          !(row.state === 'queued' || row.state === 'browser' || (row.state === 'cancelled' && row.owner))) return row;
      retired.add(row.id);
      return { ...row, state: 'cancelled', cancelledByUser: true, owner: null };
    });
    if (retired.size) {
      await commit(next);
      logInfo(`session ${sessionId}: retired its pending opening before local deletion`);
    }
    return [...retired];
  });
}

/** Only explicit withdrawal of a provably unsent opening retires its empty reservation.
 * The cancelled outbox row remains the tombstone; timeout/failure never grants deletion.
 * Runs under the input queue, which also owns initial provider binding and Send authority. */
async function removeWithdrawnOpening(row: InputEntry, current: InputEntry[]): Promise<void> {
  if (!row.opening || !row.sessionId || row.state !== 'cancelled' ||
      !(row.cancelledByUser || row.error === 'Not sent: this delivery was cancelled before Send was authorized.') ||
      !neverAuthorized(row) || row.deliveredAt !== undefined || row.messageId || row.conversationId ||
      current.some(other => other.id !== row.id && other.sessionId === row.sessionId && !terminal(other))) return;
  const session = await getSession(row.sessionId);
  if (!session || session.origin?.kind !== 'desktop' || session.conversationId || session.chatIds?.length !== 0 || session.events !== 0) return;
  await deleteSession(session.id);
  try { deliveryHooks?.changed(); } catch { /* deletion is already committed */ }
}

/** The last tool in a turn may be followed by a final rather than another MCP call.
 * Join that final to the recorded exact request, preserving restart proof and rejecting
 * interim prose, old finals, foreign turns and calls still publishing their response. */
async function settleToolInputFromFinal(row: InputEntry): Promise<InputEntry> {
  if (!row.sessionId || !row.conversationId || !row.owner || row.offeredAt === undefined ||
      inFlightToolCalls(row.conversationId) > 0) return row;
  const session = await getSession(row.sessionId);
  if (session?.conversationId !== row.conversationId || session.lastAssistantFinalAt == null) return row;
  const calls = await readRecentEvents(row.sessionId, 256, { kinds: ['tool_call'] });
  const call = calls.find(event => event.kind === 'tool_call' && event.source === 'mcp' && event.turnId &&
    (!row.toolTurnId || event.turnId === row.toolTurnId) &&
    event.call.attribution === 'request_id' && event.call.requestId === row.owner &&
    event.call.conversationId === row.conversationId && event.time <= row.offeredAt!);
  if (!call?.turnId) return row;
  const final = await readCompletedFinal(row.sessionId, row.conversationId, call.turnId);
  if (!final || final.completedAt <= row.offeredAt || final.contentSeq <= call.seq ||
      inFlightToolCalls(row.conversationId) > 0) return row;
  return { ...row, state: 'sent', toolTurnId: call.turnId, messageId: `input:${row.id}`, deliveredAt: final.completedAt, historyRecorded: false };
}

/** Editing is possible only before handout. Recovery shares delivery custody,
 * but its frozen message and source never belong to the authored task order. */
export function reorderQueuedInputs(sessionId: string, ids: string[]): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const queue = current.filter(row => row.sessionId === sessionId && !row.scheduled && queuedFollowup(row) && !row.recovery && row.state === 'queued');
    // A stale snapshot must not move claimed input or omit newly queued work.
    if (!ids.length || ids.length !== queue.length || new Set(ids).size !== ids.length ||
        queue.some(row => !ids.includes(row.id))) return false;
    const positions = new Map(ids.map((id, index) => [id, index]));
    const ticket = queue.find(row => row.silenceBoundary)?.silenceBoundary;
    await commit(current.map(row => positions.has(row.id) ? { ...row, queueOrder: positions.get(row.id)!,
      ...(ticket ? { silenceBoundary: row.id === ids[0] ? ticket : undefined } : {}) } : row));
    return true;
  });
}

/** Called inside the existing serialized settings transaction after publishing Off
 * and before re-enabling On (also recovering a failed earlier retirement).
 * A later On cannot revive these durable cancellations, even across restart. */
export function cancelFinishInputs(periodicOnly: boolean): Promise<void> {
  return serial(async () => {
    const current = await load();
    const next = current.map(row => row.finishOwner && (!periodicOnly || row.finishOwner.periodic) && !terminal(row)
      ? { ...row, state: 'cancelled' as const, error: 'Automatic follow-up cancelled by settings. Already offered input may have reached ChatGPT.' } : row);
    if (next.some((row, index) => row !== current[index])) await commit(next);
  });
}

export function editQueuedInput(id: string, text: string, afterTurn?: boolean): Promise<boolean> {
  return serial(async () => {
    const value = inputArgs.shape.text.parse(text);
    const current = await load();
    const row = current.find(entry => entry.id === id && entry.state === 'queued' && queuedFollowup(entry) && !entry.recovery);
    if (!row) return false;
    if (current.filter(entry => !terminal(entry)).reduce((sum, entry) => sum + Buffer.byteLength(entry === row ? value : entry.text), 0) > 1024000) throw new Error('Queued messages exceed the text limit');
    await commit(current.map(entry => entry === row ? { ...row, text: value, authoredSource: 'text',
      ...(afterTurn === undefined ? {} : { afterTurn }), deliveryText: undefined, autoSkills: undefined } : entry));
    return true;
  });
}

/**
 * Sends one queued follow-up into the running turn now, the way Send directly would (Codex calls
 * this Steer). Only a plain text message waiting for the end of the turn qualifies, and only while
 * that turn can be joined through ChatGPT's own composer; otherwise it keeps waiting.
 */
export function sendQueuedInputNow(id: string): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === id && !entry.scheduled && entry.state === 'queued' && entry.mode === 'after-turn' && queuedFollowup(entry) &&
      !entry.recovery && !entry.finishOwner && !entry.attachments?.length && !entry.images?.length && !entry.stages?.length && !!entry.sessionId);
    if (!row) return false;
    const policy = await sessionInputPolicy(row.sessionId!);
    if (!policy.directTurn) return false;
    // The person chose immediate delivery for this message; it is no longer an after-turn request.
    const { requestedMode: _requested, silenceBoundary: _silence, ...rest } = row;
    await commit(current.map(entry => entry === row ? { ...rest, mode: 'auto' as const, directTurn: policy.directTurn!, transportIntent: 'browser' as const,
      dueAt: Math.min(row.dueAt, Date.now()) } : entry));
    return true;
  });
}

/** Revalidate the same durable claim immediately before sending; never hand out text again. */
export function authorizeBrowserInput(id: string, owner: string, conversationId: string | null): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const row = current.find(row => row.id === id && row.owner === owner && row.state === 'browser' && row.conversationId === conversationId);
    if (!row || row.sendAuthorizedAt !== undefined || companionOf(current, row)) return false;
    if (row.scheduled && row.sessionId && hasPendingUserInput(current, row.sessionId)) {
      // Authored work can arrive after this scheduled row was claimed. The claim
      // has no Send authority yet, so release the same UUID and let user work go first.
      await commit(current.map(entry => sameDelivery(row, entry)
        ? { ...entry, state: 'queued', owner: null, offeredAt: undefined,
          requiresAuthorization: undefined, completedTurnId: undefined,
          deliveryText: undefined, error: undefined, scheduledPickupSince: undefined }
        : entry));
      logInfo(`input ${row.id}: scheduled claim released before Send: authored work arrived first`);
      return false;
    }
    if (!(await browserInputAllowed(row)) || await target(row) !== conversationId) {
      if (row.scheduled) {
        // A new turn may begin after the browser claimed a completed boundary.
        // No Send was authorized, so release that exact claim rather than leaving
        // a stale completedTurnId that prevents every subsequent browser pickup.
        await commit(current.map(entry => sameDelivery(row, entry)
          ? { ...entry, state: 'queued', owner: null, offeredAt: undefined,
            requiresAuthorization: undefined, completedTurnId: undefined,
            deliveryText: undefined, error: undefined,
            ...(entry.scheduled ? { scheduledPickupSince: undefined } : {}) }
          : entry));
        logInfo(`input ${row.id}: scheduled claim released before Send: the chat moved on or the browser may no longer take it`);
      }
      return false;
    }
    if (await continuedInvalidReason(row)) return false;
    // Its slot was admitted at the offer; ChatGPT's pause may have started since (CodeRabbit on #2051).
    // Refused like any other last-moment veto: nothing is sent and the claim's own retry rules apply.
    if (slotGated(row)) {
      const paused = automaticPauseRefusal();
      if (paused) { logInfo(`input ${row.id}: Send not authorized: ${paused}`); return false; }
    }
    if (row.companionInputId) {
      const companion = current.find(other => other.id === row.companionInputId && other.state === 'browser' && other.owner === owner && other.sessionId === row.sessionId);
      const session = row.sessionId ? await getSession(row.sessionId) : null;
      if (!companion || !session || !queuedAfterTurn({ ...companion, state: 'queued' }, session)) return false;
    }
    if (afterStopRotation(row)) {
      // The generated rotation has no authored companion or Goal completion.
      // Keep the no-publication evidence only on a failed/vetoed operation,
      // never expose a pending successful authorization as a revoked one.
      try {
        await commit(current.map(entry => entry === row ? { ...entry, sendAuthorizedAt: Date.now() } : entry));
        if (!await afterStopCurrent(row)) {
          unpublishedRotationSends.add(row.id);
          await revokeUnpublishedRotation(row.id);
          return false;
        }
        return true;
      } catch (error) {
        unpublishedRotationSends.add(row.id);
        throw error;
      }
    }
    const sessionId = row.sessionId;
    const followsSession = sessionId && (manualInput(row) || row.scheduled) && row.purpose !== 'decision' &&
      !row.opening && !row.branch && !row.edit && !row.directTurn && !row.silenceBoundary && !row.recovery;
    const authorized = await commit(current.map(entry => sameDelivery(row, entry)
      ? { ...entry, sendAuthorizedAt: Date.now() } : entry), followsSession ? {
      stillCurrent: async () => (await getSession(sessionId))?.conversationId === conversationId,
      onStale: () => current.map(entry => sameDelivery(row, entry)
        ? { ...entry, state: 'queued', owner: null, offeredAt: undefined, requiresAuthorization: undefined,
          completedTurnId: undefined, deliveryText: undefined, companionInputId: undefined, error: undefined,
          ...(entry.scheduled ? { scheduledPickupMs: undefined, scheduledPickupSince: undefined } : { rebindPickupAt: null }) }
        : entry)
    } : {});
    if (!authorized) {
      logInfo(`input ${row.id}: Send authorization revoked: the session moved during the write; input requeued`);
      return false;
    }
    // Recorder work is serialized independently and can arrive during the durable
    // claim write. Keep the spent claim, but never publish stale Send permission.
    if (row.recovery && !await recoveryCurrent(row)) return false;
    // Recovery still has a native final veto after this await. Its browser claim
    // holds Goal until either the exact send receipt or a known pre-click abort.
    if (!row.recovery && row.completedTurnId && row.sessionId && conversationId)
      await consumeGoalReplyForInputNow(conversationId, row.sessionId, row.completedTurnId);
    return !row.recovery || await recoveryCurrent(row);
  });
}
/** The same outbox serialization owns mode changes and browser ACK. A late ACK
 * must observe Off; an ACK that won first is followed by the exact bound-chat Off. */
export function setInputAutomation(id: string, automation: NonNullable<InputArgs['automation']>, loopAfterTurn?: boolean): Promise<boolean> {
  return serial(async () => {
    const mode = z.enum(['off', 'goal', 'loop']).parse(automation);
    const delivery = z.boolean().optional().parse(loopAfterTurn);
    const current = await load();
    const entry = current.find(row => row.id === id && row.purpose !== 'decision' && ['queued', 'browser', 'sent', 'tool'].includes(row.state));
    if (!entry) return false;
    const conversationId = entry.conversationId;
    if (conversationId && await conversationWasSuperseded(conversationId)) return false;
    const sessionId = entry.sessionId ?? entry.deliveredSessionId;
    if (sessionId && (await getSession(sessionId))?.conversationId !== conversationId) return false;
    await commit(current.map(row => row === entry ? { ...row, automation: mode,
      ...(delivery === undefined ? {} : { loopAfterTurn: delivery }) } : row));
    if (conversationId && (mode === 'off' || entry.state !== 'queued')) {
      if (!deliveryHooks) throw new Error('Input delivery is not ready');
      // Mode changes preserve the chat's current objective. Only the delivery
      // transition transfers the opening text; an old outbox row must not overwrite
      // an objective the user edited after this message was delivered.
      await deliveryHooks.applyAutomation(conversationId, mode, entry.state === 'sent' ? 'after-send' : 'before-send', undefined, delivery);
    }
    return true;
  });
}
/** How often a new chat whose tab vanished before anything reached it gets a fresh tab. */
export const OPENING_REOPENS = 2;

/** A missing elected tab is not replay authority. End only a never-handed-out opening. */
export function failUnclaimedBrowserOpening(id: string, currentOwner: () => boolean, tab?: string): Promise<boolean> {
  return lostBrowserOpening(id, currentOwner, tab).then(outcome => outcome === 'failed');
}

/**
 * A new chat whose elected tab vanished before anything reached it (#1950 follow-up, 2026-10-31):
 * nothing was offered, authorized or delivered, so its message was typed nowhere. It gets a fresh
 * tab, twice at most, rather than "Not sent" at once; after that it fails as before. Anything that
 * may have reached a page is never reopened.
 */
export function lostBrowserOpening(id: string, currentOwner: () => boolean, tab?: string): Promise<'reopen' | 'failed' | 'kept'> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === id);
    if (!currentOwner() || !row?.opening || row.state !== 'queued' || row.owner !== null || row.offeredAt !== undefined ||
        row.sendAuthorizedAt !== undefined || row.deliveredAt !== undefined || row.conversationId ||
        !row.sessionId || row.purpose || row.lifetime || row.branch) return 'kept';
    const session = await getSession(row.sessionId);
    if (!currentOwner() || session?.origin?.kind !== 'desktop' || session.conversationId) return 'kept';
    const reopens = row.openingReopens ?? 0;
    // The extension asks again for the same lost tab when the answer did not reach it: that is the
    // grant it already has, not another tab spent (CodeRabbit on #1980).
    if (tab !== undefined && reopens > 0 && row.openingReopenedTab === tab) {
      logInfo(`input ${id}: the lost tab ${tab} was reported again; the fresh tab already granted for it stands`);
      return 'reopen';
    }
    if (reopens < OPENING_REOPENS) {
      await commit(current.map(entry => entry === row ? { ...entry, openingReopens: reopens + 1,
        ...(tab !== undefined ? { openingReopenedTab: tab } : {}) } : entry));
      logInfo(`input ${id}: its new chat's tab vanished before anything reached it; opening a fresh one (${reopens + 1} of ${OPENING_REOPENS})`);
      return 'reopen';
    }
    await commit(current.map(entry => entry === row ? { ...entry, state: 'failed',
      error: 'Not sent: the browser tab for this new chat was closed or lost. Review the message and send again.' } : entry));
    logWarn(`input ${id}: not sent; its elected opening tab is absent before any browser claim, after ${OPENING_REOPENS} fresh tab(s)`);
    return 'failed';
  });
}
export function noteInputStartupError(id: string, error: string | null): Promise<InputEntry | null> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === id);
    if (!row) return null;
    if (row.state !== 'queued') return { ...row };
    // Retry session materialization through its accepted identity before releasing
    // browser delivery. A failed project write must not be hidden by a wake result.
    try { await materializeOpening(row); }
    catch (failure) { error = 'Local chat setup failed: ' + (failure as Error).message; }
    // Releasing the app's own hold makes the message due now: the browser's 60-second pickup
    // window starts here, not when the message was first sent and held.
    const released = !error && !!row.error?.startsWith('Message queued. ');
    const next = { ...row, error: error ? error.slice(0, 200) : undefined, ...(released ? { dueAt: Math.max(row.dueAt, Date.now()) } : {}) };
    await commit(current.map(entry => entry === row ? next : entry));
    return { ...next };
  });
}
/** The same exact source boundary must still apply at claim and final Send authorization. */
async function eligibleStageEnd(entry: InputEntry): Promise<string | null> {
  if (!entry.sessionId) return null;
  if (entry.recovery) return await recoveryCurrent(entry) &&
    ['ready', 'resumed'].includes(entry.recovery.phase) && (entry.silenceBoundary?.listenUntil ?? 0) <= Date.now()
    ? entry.silenceBoundary!.turnId : null;
  const session = await getSession(entry.sessionId);
  if (!session || session.origin?.kind === 'worker') return null;
  const [end] = await readRecentEvents(entry.sessionId, 1, { kinds: ['turn_start', 'turn_end'] });
  // A later native final cannot erase an actual busy rejection. Keep this
  // existing delay for the exact source turn until its native retry is due.
  if (entry.silenceBoundary?.nativeBusy && (entry.silenceBoundary.listenUntil ?? 0) > Date.now()) return null;
  // Explicit corrections bypass only the failed-view wait. Ordinary silence still
  // needs its confirmed refresh, and fresh work/in-flight custody always veto Send.
  if (manualInput(entry) && !session.activeTurnId && end?.kind === 'turn_end' && end.turnId &&
      end.outcome === 'failed' && end.reason === 'thinking_failed' &&
      (session.lastToolCallAt ?? 0) <= end.time && session.conversationId &&
      !isChatBlocked(session.conversationId) && inFlightToolCalls(session.conversationId) === 0) return end.turnId;
  if (entry.silenceBoundary) {
    const boundary = entry.silenceBoundary;
    if (session.conversationId !== boundary.conversationId || isChatBlocked(boundary.conversationId) ||
        (session.activeTurnId && session.activeTurnId !== boundary.turnId) || inFlightToolCalls(boundary.conversationId) > 0) return null;
    if (end?.turnId !== boundary.turnId) return null;
    if (!(end.kind === 'turn_end' && end.outcome === 'completed') &&
        !await turnHasMcpCall(entry.sessionId, boundary.conversationId, boundary.turnId)) return null;
    if (end.kind !== 'turn_end' || end.outcome !== 'completed') {
      if ((boundary.listenUntil ?? 0) > Date.now() ||
          (end.kind === 'turn_end' && (session.lastToolCallAt ?? 0) > end.time)) return null;
      const [work] = await readRecentEvents(entry.sessionId, 1, { kinds: INPUT_WORK_KINDS });
      return work && workSequence(work) === boundary.workSeq ? boundary.turnId : null;
    }
    // A real final supersedes the silence assumption and spends the same source turn.
  }
  if (session.activeTurnId) return null;
  // A failure releases manual input immediately. Automatic follow-ups require
  // the confirmed refresh ticket above; only a real completion bypasses it.
  if (end?.kind !== 'turn_end' || end.outcome !== 'completed' || !end.turnId) return null;
  // Queue intent names the turn we were waiting for, not when Chrome reported it.
  // Other turns and legacy rows retain the later-completion rule. A rebind cannot
  // lend this reference to another frontend, even if its turn id happens to match.
  // A silence ticket names its source turn the same way: that turn completing releases the message
  // even when it completed before the message was queued, which is when the app still took a chat
  // whose final it could not read yet for busy (2026-10-19). Its end is the one it waited for.
  const queuedHere = (entry.queuedTurn?.conversationId === session.conversationId && entry.queuedTurn?.turnId === end.turnId) ||
    (entry.silenceBoundary?.conversationId === session.conversationId && entry.silenceBoundary.turnId === end.turnId);
  if (!queuedHere && end.time < entry.createdAt) return null;
  if (!(await sessionInputPolicy(entry.sessionId)).settled) return null;
  return end.turnId;
}
const INPUT_WORK_KINDS: import('../../shared/session.js').SessionEvent['kind'][] =
  ['user_message', 'assistant_message', 'tool_call', 'page_tool', 'turn_start', 'turn_end'];

function queuedAfterTurn(row: InputEntry, session: SessionSummary): boolean {
  const astra = session.selectedModel?.conversationId === session.conversationId &&
    isAstraModel(session.selectedModel.model, session.selectedModel.reasoningEffort);
  return !row.scheduled && row.sessionId === session.id && (queuedFollowup(row) || (manualInput(row) && row.offeredAt === undefined)) && row.state === 'queued' && row.dueAt <= Date.now() &&
    (row.mode !== 'finish' || row.afterTurn === true || !astra);
}
export function hasQueuedAfterTurnInput(sessionId: string): Promise<boolean> {
  return serial(async () => {
    const session = await getSession(sessionId);
    return !!session && (await load()).some(row => queuedAfterTurn(row, session));
  });
}

/** Read the same visible head as claims, including its still-running listening window.
 * Historical restored tickets without an acceptance timestamp never arm browser recovery. */
export function pendingQueuedPickups(): Promise<Array<{ inputId: string; conversationId: string; sessionId: string; sourceTurnId: string; acceptedAt: number; listenUntil: number; pro: boolean; pickupAttempts: number; pickupNextAt?: number; pickupStoppedAt?: number }>> {
  return serial(async () => {
    const rows = await load();
    const result: Array<{ inputId: string; conversationId: string; sessionId: string; sourceTurnId: string; acceptedAt: number; listenUntil: number; pro: boolean; pickupAttempts: number; pickupNextAt?: number; pickupStoppedAt?: number }> = [];
    // Scheduled runs are ordinary browser deliveries, never silence/Goal pickups.
    const pending = ordered(rows).filter(row => row.sessionId && !row.scheduled && row.purpose !== 'decision' && ['queued', 'browser', 'tool'].includes(row.state));
    for (const sessionId of new Set(pending.map(row => row.sessionId))) {
      const candidates = pending.filter(row => row.sessionId === sessionId);
      const row = candidates.find(row => manualInput(row) && row.silenceBoundary) ?? candidates[0]!;
      if (!row.sessionId) continue;
      if (row.state !== 'queued' || (!queuedFollowup(row) && !manualInput(row)) || row.dueAt > Date.now()) continue;
      // A held send is waiting for the send check, not for a page that failed to pick it up.
      if (heldBySendCheck(row)) continue;
      const session = await getSession(row.sessionId);
      if (!session?.conversationId || !queuedAfterTurn(row, session)) continue;
      const probe = row.silenceBoundary ? { ...row, silenceBoundary: { ...row.silenceBoundary, listenUntil: undefined } } : row;
      const sourceTurnId = await eligibleStageEnd(probe);
      if (!sourceTurnId || rows.some(other => other.sessionId === row.sessionId &&
          (consumedTurn(other, sourceTurnId) || other.state === 'browser' || other.state === 'tool'))) continue;
      const [end] = await readRecentEvents(row.sessionId, 1, { kinds: ['turn_start', 'turn_end'] });
      const completed = end?.kind === 'turn_end' && end.outcome === 'completed';
      const acceptedAt = row.silenceBoundary?.acceptedAt ?? (!row.silenceBoundary && completed ? end.time : undefined);
      if (acceptedAt === undefined) continue;
      const selection = session.selectedModel;
      const sourceOwners = await rowsForPickupSource(rows, row.sessionId, sourceTurnId);
      const pickupRecovery = mergedPickupState(sourceOwners);
      result.push({ inputId: row.id, conversationId: session.conversationId, sessionId: row.sessionId, sourceTurnId, acceptedAt,
        listenUntil: completed && !row.silenceBoundary?.nativeBusy ? 0 : row.silenceBoundary?.listenUntil ?? 0,
        pro: selection?.conversationId === session.conversationId && isProModel(selection.model, selection.reasoningEffort),
        pickupAttempts: pickupRecovery.attempts,
        ...(pickupRecovery.nextAt ? { pickupNextAt: pickupRecovery.nextAt } : {}),
        ...(pickupRecovery.stoppedAt ? { pickupStoppedAt: pickupRecovery.stoppedAt } : {}) });
    }
    return result;
  });
}

function consumedTurn(row: InputEntry, turnId: string): boolean {
  return row.completedTurnId === turnId &&
    (row.sendAuthorizedAt !== undefined || row.deliveredAt !== undefined || row.requiresAuthorization === false);
}

/** The visible outbox precedes automatic Goal work, including an ineligible head.
 * A spent completion also belongs to its user input after that row leaves the queue. */
export function inputBeforeGoal(sessionId: string, sourceTurnId?: string): Promise<'queued' | 'consumed' | null> {
  return serial(async () => {
    const rows = await load();
    if (rows.some(row => row.sessionId === sessionId && row.purpose !== 'decision' &&
      ['queued', 'browser', 'tool'].includes(row.state))) return 'queued';
    return sourceTurnId && rows.some(row => row.sessionId === sessionId && consumedTurn(row, sourceTurnId)) ? 'consumed' : null;
  });
}

/** A native-only queue head needs the held answer to finish before it can send. */
export function finishNeedsBrowserInput(sessionId: string): Promise<boolean> {
  return serial(async () => {
    const head = ordered(await load()).find(row => row.sessionId === sessionId && !row.scheduled && row.purpose !== 'decision' &&
      ['queued', 'browser', 'tool'].includes(row.state));
    if (!head || head.state !== 'queued' || head.dueAt > Date.now() ||
      !(head.mode === 'after-turn' || (head.attachments?.length && head.attachmentDelivery !== 'tool'))) return false;
    const session = await getSession(sessionId);
    return !!session && queuedAfterTurn(head, session);
  });
}

// Control-only turn_end observations (including our own Stop) are not renewed work.
const RECOVERY_WORK_KINDS: import('../../shared/session.js').SessionEvent['kind'][] =
  ['user_message', 'assistant_message', 'tool_call', 'page_tool', 'turn_start'];
/**
 * Hands a recovery ticket back to the queue, keeping the reason it came back.
 *
 * The ticket surviving is the point — a Continue that was never authorized is still owed, and its
 * pickup budget is deliberately retained. What was lost with it was the explanation: the page tells
 * the app exactly why it could not send, `failBrowserInput` carried that string, and this dropped it
 * on the floor while every other branch there keeps it. So a row could be claimed and released over
 * and over with nothing written down anywhere.
 *
 * Measured on 2026-09-26: one recovery row claimed twelve times in three minutes, back to `queued`
 * each time, no `error` on the receipt and not one line in the log. The loop was only visible at all
 * because the claims themselves are logged.
 */
function releaseRecoveryClaim(row: InputEntry, error?: string): InputEntry {
  return { ...row, state: 'queued', owner: null, offeredAt: undefined, completedTurnId: undefined,
    ...(error ? { error: error.slice(0, 200) } : {}),
    recovery: { ...row.recovery!, phase: row.recovery!.phase === 'ready' ? 'ready' : 'resumed' } };
}
async function recoveryCurrent(row: InputEntry): Promise<boolean> {
  const conversationId = row.silenceBoundary?.conversationId;
  // Unassigned calls conservatively block every chat while attribution settles, for a bounded
  // time once the chat was found silent (#1086). They cannot prove that this frozen source
  // resumed. Hold the ticket, rechecking around asynchronous validation; actual recorded work
  // still retires it below.
  const held = (id: string) => deliveryHooks?.callsHoldRecovery ? deliveryHooks.callsHoldRecovery(id) : inFlightToolCalls(id) > 0;
  return !!conversationId && !held(conversationId) &&
    await recoveryInvalidReason(row) === null && !held(conversationId);
}
/** Keep the rejection on the existing outbox receipt so an audit can identify the veto. */
async function recoveryInvalidReason(row: InputEntry): Promise<string | null> {
  const boundary = row.silenceBoundary;
  if (!row.recovery || !row.sessionId || !boundary) return 'the recovery source is missing';
  if (Date.now() - row.createdAt >= 12 * 60 * 60_000) return 'the twelve-hour recovery window expired';
  const unavailable = () => isChatBlocked(boundary.conversationId) ? 'this chat is blocked' :
    deliveryHooks?.recoveryAllowed?.(row.sessionId!, boundary.conversationId) !== true ? 'automatic continuation is off or paused' : null;
  const reason = unavailable();
  if (reason) return reason;
  const session = await getSession(row.sessionId);
  if (!session || session.conversationId !== boundary.conversationId) return 'the session moved to another chat';
  if (session.browserRecoveryDismissedAt !== undefined) return 'the browser chat was closed';
  if (session.origin?.kind === 'worker' || session.origin?.kind === 'helper') return 'this task has a separate recovery owner';
  if (session.activeTurnId && session.activeTurnId !== boundary.turnId) return 'another turn started';
  if (session.finishTurn?.released) return 'the turn was released';
  const [end] = await readRecentEvents(row.sessionId, 1, { kinds: ['turn_start', 'turn_end'] });
  if (end?.turnId !== boundary.turnId) return 'the recorded turn changed';
  if (end.kind === 'turn_end' && end.outcome === 'stopped') return 'the user stopped the turn';
  if (!await questionHasMcpCall(row.sessionId, boundary.conversationId, boundary.turnId)) return 'the source has no confirmed local tool call';
  if (await readCompletedFinal(row.sessionId, boundary.conversationId)) return 'the complete answer arrived';
  const question = await readLatestUserMessage(row.sessionId, boundary.turnId);
  const [work] = await readRecentEvents(row.sessionId, 1, { kinds: RECOVERY_WORK_KINDS });
  if (question?.messageId !== row.recovery.questionId) return 'another user message arrived';
  if (!work || workSequence(work) !== boundary.workSeq) return 'the source received new work';
  const changed = unavailable();
  if (changed) return changed;
  return (await getSession(row.sessionId))?.conversationId === boundary.conversationId ? null : 'the session moved to another chat';
}

const recoveryRefusalsTold = new Set<string>();

/** Shared unfinished-response ticket; mode policy belongs to the bridge hook. */
export function fileRecoveryInput(sessionId: string, conversationId: string, turnId: string, pro: boolean,
  currentOwner: () => boolean, busyUntil = Date.now() + recoveryBusyMs(pro), episode = `turn:${turnId}`): Promise<boolean> {
  // Every refusal says why, once per turn and reason. Silent refusals cost a stopped chat its
  // only automatic restart with nothing anywhere naming the cause (2026-09-26: a prime's restart
  // was refused twice and the log said only that the chat had stopped).
  const refused = (why: string): false => {
    const key = `${conversationId}:${turnId}:${why}`;
    if (!recoveryRefusalsTold.has(key)) {
      recoveryRefusalsTold.add(key);
      if (recoveryRefusalsTold.size > 500) recoveryRefusalsTold.delete(recoveryRefusalsTold.values().next().value!);
      logInfo(`input: automatic Continue for ${conversationId} not filed — ${why} (turn ${turnId})`);
    }
    return false;
  };
  return serial(async () => {
    const current = await load();
    // Never overtake authored input, retry an ambiguous send, or reuse a spent source.
    if (current.some(row => row.sessionId === sessionId && !terminal(row))) return refused('an earlier message of this session is still awaiting delivery');
    const question = await readLatestUserMessage(sessionId, turnId);
    const [work] = await readRecentEvents(sessionId, 1, { kinds: RECOVERY_WORK_KINDS });
    if (!question?.messageId) return refused('the session has no recorded question to continue');
    if (!work) return refused('the session has no recorded work to continue');
    if (!currentOwner()) return false;
    // One live ticket per turn, and never a replay of an authorized send — but a ticket that ended
    // without ever reaching Send answered nothing and must not stand in for one. Watched live on
    // 2026-09-23: a rescue was filed at 20:32:35 when the chat stopped, and cancelled fifteen
    // seconds later as "the source received new work" — correct, the chat had resumed by itself.
    // Two minutes after that the same turn broke again: its error reload was spent, three silence
    // reloads came back with the same failure, the watch gave up, and this check refused the
    // second rescue on the strength of the cancelled first. The chat sat until its owner typed.
    // `sendAuthorizedAt` keeps its own veto: an authorized send is ambiguous forever and is never
    // retried, whatever state its row reached.
    if (current.some(row => row.sessionId === sessionId && row.recovery && row.silenceBoundary?.turnId === turnId &&
        (row.sendAuthorizedAt !== undefined ||
          (!terminal(row) && (!row.recovery.episode || row.recovery.episode === episode))))) return refused('this turn already has its restart');
    // A Continue a page already refused for this exact work is not filed again unchanged.
    if (current.some(row => row.sessionId === sessionId && row.recovery?.ended && row.silenceBoundary?.turnId === turnId &&
        row.silenceBoundary.workSeq === workSequence(work))) return refused('pages refused this restart and nothing has changed since');
    const now = Date.now();
    const row: InputEntry = { id: randomUUID(), sessionId, conversationId, owner: null, state: 'queued',
      mode: 'after-turn', dueAt: now, createdAt: now, model: null, reasoningEffort: null,
      text: recoveryMessage({ playful: getConfig().ui.playfulContinue === true, custom: getConfig().ui.customContinue }),
      recovery: { questionId: question.messageId, episode, pro, busyUntil, phase: 'ready' },
      silenceBoundary: { turnId, conversationId, workSeq: workSequence(work), acceptedAt: now } };
    if (!await recoveryCurrent(row)) {
      const why = await recoveryInvalidReason(row);
      return refused(why ?? 'a local tool call is still running');
    }
    if (!currentOwner()) return false;
    await commit(append(current, row));
    return true;
  });
}

/** Stop consumes an exact durable claim once; the same document then sends.
 * Only the shared pickup schedule may reload a ticket that remains uncollected. */
export function advanceRecoveryInput(id: string, owner: string, conversationId: string,
  action: 'stop' | 'stopped' | 'reloaded'): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === id && entry.state === 'browser' && entry.owner === owner &&
      entry.conversationId === conversationId && entry.sendAuthorizedAt === undefined);
    if (!row?.recovery || !await recoveryCurrent(row)) return false;
    const phase = row.recovery.phase;
    if (action === 'stop' && (phase !== 'ready' || !row.silenceBoundary?.nativeBusy ||
        (row.silenceBoundary.listenUntil ?? Infinity) > Date.now())) return false;
    if (action === 'stopped' && phase !== 'stopping') return false;
    if (action === 'reloaded' && phase !== 'reloading') return false;
    const next: InputEntry = action === 'reloaded'
      ? { ...row, state: 'queued', owner: null, offeredAt: undefined, completedTurnId: undefined,
          deliveryText: undefined, recovery: { ...row.recovery, phase: 'resumed', reloadOwner: owner } }
      : { ...row, recovery: { ...row.recovery, phase: action === 'stop' ? 'stopping' : 'resumed' } };
    await commit(current.map(entry => entry === row ? next : entry));
    // Recording can accept resumed work while this write is pending. A written
    // Stop claim is spent even when its permission was revoked before publication.
    return recoveryCurrent(next);
  });
}

/** File on the existing outbox row, never in a parallel retry/ticket ledger. */
export function fileSilenceInput(sessionId: string, conversationId: string, turnId: string, currentOwner: () => boolean, listenUntil?: number): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const session = await getSession(sessionId);
    if (!currentOwner() || !session || session.conversationId !== conversationId || isChatBlocked(conversationId) ||
        session.origin?.kind === 'worker' || session.origin?.kind === 'helper' || inFlightToolCalls(conversationId) > 0) return false;
    const [boundary] = await readRecentEvents(sessionId, 1, { kinds: ['turn_start', 'turn_end'] });
    // The producer's exact MCP grant and elapsed silence window own this pickup;
    // a provider-authored end may already have closed the recorder's projection.
    if (!boundary || boundary.turnId !== turnId || (boundary.kind !== 'turn_start' && boundary.kind !== 'turn_end')) return false;
    if (!await turnHasMcpCall(sessionId, conversationId, turnId) || !currentOwner()) return false;
    if (current.some(row => row.sessionId === sessionId &&
      (consumedTurn(row, turnId) || (row.silenceBoundary?.turnId === turnId && row.state === 'browser')))) return true;
    if (current.some(row => row.sessionId === sessionId && (row.state === 'browser' || row.state === 'tool'))) return false;
    const candidates = ordered(current).filter(row => row.sessionId === sessionId && !row.scheduled && row.state === 'queued');
    const row = candidates.find(row => manualInput(row) && row.offeredAt === undefined && row.dueAt <= Date.now()) ?? candidates.find(queuedFollowup);
    if (!row || !queuedAfterTurn(row, session)) return false;
    if (row.recovery) return true; // Its frozen source and conditional busy deadline belong to the outbox.
    const [work] = await readRecentEvents(sessionId, 1, { kinds: INPUT_WORK_KINDS });
    if (!work || !currentOwner()) return false;
    const previous = current.find(entry => entry.sessionId === sessionId && entry.silenceBoundary?.turnId === turnId)?.silenceBoundary;
    const listening = Math.max(listenUntil ?? 0, previous?.listenUntil ?? 0);
    if (row.silenceBoundary?.turnId === turnId && row.silenceBoundary.workSeq === workSequence(work) &&
        (row.silenceBoundary.listenUntil ?? 0) === listening) return true;
    await commit(current.map(entry => entry === row ? { ...entry,
      silenceBoundary: { turnId, conversationId, workSeq: workSequence(work), acceptedAt: previous ? previous.acceptedAt : Date.now(), ...(listening ? { listenUntil: listening } : {}), ...(previous?.nativeBusy ? { nativeBusy: true } : {}) } }
      : entry.sessionId === sessionId && entry.state === 'queued' && entry.silenceBoundary?.turnId === turnId ? { ...entry, silenceBoundary: undefined } : entry));
    return true;
  });
}

/** Native Stop after refresh or settled failure extends listening, never Send authority. */
export function deferSilenceInput(id: string, conversationId: string, turnId: string): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === id && entry.state === 'queued' && entry.offeredAt === undefined);
    const session = row?.sessionId ? await getSession(row.sessionId) : null;
    if (!row?.sessionId || session?.conversationId !== conversationId || await eligibleStageEnd(row) !== turnId) return false;
    let boundary = row.silenceBoundary;
    if (!boundary) {
      // A manual failed-view send can be offered before automatic refresh. Its
      // first real busy rejection owns the same per-input delay, without MCP debt.
      const [end] = await readRecentEvents(row.sessionId, 1, { kinds: ['turn_start', 'turn_end'] });
      if (!manualInput(row) || end?.kind !== 'turn_end' || end.turnId !== turnId || end.outcome !== 'failed' || end.reason !== 'thinking_failed') return false;
      const [work] = await readRecentEvents(row.sessionId, 1, { kinds: INPUT_WORK_KINDS });
      if (!work) return false;
      boundary = { conversationId, turnId, workSeq: workSequence(work), acceptedAt: Date.now() };
    }
    if (boundary.conversationId !== conversationId || boundary.turnId !== turnId) return false;
    if (row.recovery && boundary.nativeBusy) return false; // One half-window, never a rolling extension.
    await commit(current.map(entry => entry === row ? { ...row,
      silenceBoundary: { ...boundary!, listenUntil: row.recovery
        ? row.recovery.busyUntil
        : Date.now() + recoveryBusyMs(session.selectedModel?.conversationId === conversationId &&
            isProModel(session.selectedModel.model, session.selectedModel.reasoningEffort)), nativeBusy: true } } : entry));
    return true;
  });
}

function withoutSilenceClaim(row: InputEntry, preserveBoundary = false): InputEntry {
  if (row.recovery) return { ...row, state: 'cancelled', error: 'Automatic Continue cancelled by new activity.' };
  return { ...row, state: 'queued', owner: null, silenceBoundary: preserveBoundary ? row.silenceBoundary : undefined, completedTurnId: undefined,
    ...(manualInput(row) ? { transportIntent: 'tool' } : {}),
    companionInputId: undefined, offeredAt: undefined, sendAuthorizedAt: undefined, requiresAuthorization: undefined, deliveryText: undefined, error: undefined };
}
/**
 * The person's Stop for an answer that had already ended (#2066): every unsent Continue of the app's
 * own for this chat goes, counted in the same step that withdraws it, so a send authorized meanwhile is
 * neither withdrawn nor counted. Silence tickets go as revokeSilenceInputs takes them; a Continue the app
 * had turned into an ordinary message and the fresh-turn Continue of the named turn are cancelled too
 * (CodeRabbit on #2066). Returns how many automatic Continues were cancelled.
 */
export function withdrawOwnContinuesAfterStop(sessionId: string, turnId: string): Promise<number> {
  return serial(async () => {
    // This load can itself durably retire the row whose obligation Stop just revoked.
    // Count only a transition made in this operation, not an earlier terminal receipt.
    const unspent = new Set((entries ?? []).filter(row => row.sessionId === sessionId &&
      row.queuedTurn?.turnId === turnId && unspentAfterStop(row)).map(row => row.id));
    const current = await load();
    let cancelled = current.filter(row => unspent.has(row.id) && row.state === 'cancelled' && deliveryProof(row) === 'not_sent').length;
    const next = current.map(row => {
      if (row.sessionId !== sessionId || !(row.state === 'queued' || (row.state === 'browser' && row.sendAuthorizedAt === undefined))) return row;
      if (row.silenceBoundary || row.completedTurnId) {
        const out = withoutSilenceClaim(row);
        if (out.state === 'cancelled') cancelled++;
        return out;
      }
      if (row.continuedFrom === 'recovery' || (row.purpose === 'rotation' && row.queuedTurn?.turnId === turnId)) {
        cancelled++;
        return { ...row, state: 'cancelled' as const, owner: null, error: 'Automatic Continue cancelled: you pressed Stop.' };
      }
      return row;
    });
    if (next.some((row, index) => row !== current[index])) await commit(next);
    return cancelled;
  });
}

/** New work revokes an unspent ticket. Authorized sends retain custody until their exact receipt/failure. */
export function revokeSilenceInputs(sessionId: string): Promise<void> {
  return serial(async () => {
    const current = await load();
    const next = current.map(row => row.sessionId === sessionId && (row.silenceBoundary || row.completedTurnId) &&
      (row.state === 'queued' || (row.state === 'browser' && row.sendAuthorizedAt === undefined)) ? withoutSilenceClaim(row) : row);
    if (next.some((row, index) => row !== current[index])) await commit(next);
  });
}

/** Metadata only. Text is disclosed to one document only after an exclusive durable claim. */
async function completedStageBoundary(entry: InputEntry, current: InputEntry[]): Promise<string | null> {
  if (!entry.sessionId || !queuedFollowup(entry)) return null;
  // Match the displayed order. A finish-only/file/delayed head cannot be silently
  // skipped by a later after-turn row just because that transport is ready first.
  const first = ordered(current).find(row => row.sessionId === entry.sessionId && !!row.scheduled === !!entry.scheduled &&
    queuedFollowup(row) && row.state === 'queued');
  if (first?.id !== entry.id || first.dueAt > Date.now() || !await browserInputAllowed(first)) return null;
  const turnId = await eligibleStageEnd(entry);
  if (!turnId) return null;
  // A deferred ticket still owns this boundary. Later queue rows cannot overtake it.
  if (current.some(row => row !== entry && row.sessionId === entry.sessionId && row.state === 'queued' &&
      row.silenceBoundary?.turnId === turnId)) return null;
  if (current.some(row => row.sessionId === entry.sessionId && (consumedTurn(row, turnId) || row.state === 'tool' || row.state === 'browser'))) return null;
  if (current.some(row => row.sessionId === entry.sessionId && !row.scheduled && !queuedFollowup(row) && row.purpose !== 'decision' &&
      row.dueAt <= Date.now() && ['queued', 'browser', 'tool'].includes(row.state))) return null;
  return turnId;
}
export function pendingBrowserInputs(): Promise<Array<{ id: string; conversationId: string | null; recovery?: { questionId: string; stop: boolean }; silenceTurnId?: string; directTurn?: InputEntry['directTurn']; supersededConversationId?: string; lifetime?: 'temporary-planner'; project?: string; branch?: { conversationId: string; messageId: string }; edit?: { messageId: string } }>> {
  return serial(async () => {
    const result: Array<{ id: string; conversationId: string | null; recovery?: { questionId: string; stop: boolean }; silenceTurnId?: string; directTurn?: InputEntry['directTurn']; supersededConversationId?: string; lifetime?: 'temporary-planner'; project?: string; branch?: { conversationId: string; messageId: string }; edit?: { messageId: string } }> = [];
    const current = await load();
    const slotHeld = new Map<string, NonNullable<InputEntry['slotHold']>>();
    const scheduledPickupStarts = new Map<string, number>();
    const scheduledPickupPauses = new Set<string>();
    const offeredIds = new Set<string>();
    for (const entry of ordered(current)) {
      const pauseScheduledPickup = () => {
        if (entry.scheduled && entry.scheduledPickupSince !== undefined) scheduledPickupPauses.add(entry.id);
      };
      if (companionOf(current, entry)) { pauseScheduledPickup(); continue; }
      if (!preparable(entry) || entry.dueAt > Date.now() || heldBySendCheck(entry)) { pauseScheduledPickup(); continue; }
      if (entry.scheduled && entry.sessionId && hasPendingUserInput(current, entry.sessionId)) { pauseScheduledPickup(); continue; }
      if (queuedFollowup(entry) && !(entry.state === 'browser' && entry.completedTurnId) && !(await completedStageBoundary(entry, current))) { pauseScheduledPickup(); continue; }
      if (!(await browserInputAllowed(entry))) { pauseScheduledPickup(); continue; }
      try {
        const conversationId = await target(entry);
        // A message to a worker chat archived here waits for its restore gate (#1701).
        if (conversationId && !readyForWake(conversationId)) { pauseScheduledPickup(); continue; }
        // A new chat of a project with a native ChatGPT Project opens in that Project and nowhere
        // else: it waits while the Project is being created or could not be, never the root.
        // A branch is made where its source chat lives in ChatGPT, never on a Project's page.
        const chatgptProject = !conversationId && entry.projectId && entry.purpose !== 'decision' && !entry.lifetime && !entry.branch
          ? (await getProject(entry.projectId))?.chatgpt : undefined;
        if (chatgptProject && chatgptProject.state !== 'linked') { pauseScheduledPickup(); continue; }
        // Chats working at once (#1694): the app's own send waits its turn; the line is kept by first wait.
        // Last, after every other reason not to offer it: a message that cannot go yet anyway must not
        // hold a slot others could use (CodeRabbit on #2051).
        if (entry.state === 'queued' && slotGated(entry)) {
          const refusal = automaticSendRefusal(`input:${entry.id}`, conversationId);
          noteSlotWait(entry.id, refusal);
          const now = Date.now(), hold = entry.slotHold;
          if (refusal ? !hold?.open || now - hold.at >= SLOT_HELD_REFRESH_MS : hold?.open) slotHeld.set(entry.id, { at: now, open: !!refusal });
          if (refusal) { pauseScheduledPickup(); continue; }
        }
        const [end] = !entry.silenceBoundary && manualInput(entry) && entry.sessionId
          ? await readRecentEvents(entry.sessionId, 1, { kinds: ['turn_start', 'turn_end'] }) : [];
        const silenceTurnId = entry.silenceBoundary?.turnId ?? (end?.kind === 'turn_end' && end.outcome === 'failed' &&
          end.reason === 'thinking_failed' && end.turnId && await eligibleStageEnd(entry) === end.turnId ? end.turnId : undefined);
        result.push({ id: entry.id, conversationId,
          ...(entry.recovery ? { recovery: { questionId: entry.recovery.questionId, stop: entry.silenceBoundary?.nativeBusy === true && entry.recovery.phase === 'ready' } } : {}),
          ...(silenceTurnId ? { silenceTurnId } : {}),
          ...(entry.directTurn ? { directTurn: entry.directTurn } : {}),
          ...(entry.state === 'queued' && entry.purpose !== 'decision' && entry.sessionId && entry.conversationId && entry.conversationId !== conversationId
            ? { supersededConversationId: entry.conversationId } : {}),
          ...(entry.lifetime ? { lifetime: entry.lifetime } : {}),
          ...(chatgptProject?.state === 'linked' ? { project: chatgptProject.id } : {}),
          ...(entry.branch && !conversationId ? { branch: { conversationId: entry.branch.conversationId, messageId: entry.branch.messageId } } : {}),
          ...(entry.edit && conversationId ? { edit: { messageId: entry.edit.messageId } } : {}) });
        offeredIds.add(entry.id);
        if (entry.scheduled && entry.state === 'queued' && entry.scheduledPickupSince === undefined)
          scheduledPickupStarts.set(entry.id, Date.now());
      } catch { pauseScheduledPickup(); /* blocked/deleted stays user-visible */ }
    }
    await recordQueueWaits(current, offeredIds);
    if (slotHeld.size || scheduledPickupStarts.size || scheduledPickupPauses.size) {
      const next = current.map(row => {
        let updated = row;
        if (scheduledPickupPauses.has(row.id)) updated = { ...updated, scheduledPickupSince: undefined };
        else if (scheduledPickupStarts.has(row.id) && updated.scheduledPickupSince === undefined)
          updated = { ...updated, scheduledPickupSince: scheduledPickupStarts.get(row.id)! };
        if (slotHeld.has(row.id) && row.state === 'queued') updated = { ...updated, slotHold: slotHeld.get(row.id)! };
        return updated;
      });
      // Pickup-clock metadata is durable but not a renderer-visible outbox change.
      await commit(next, { notify: slotHeld.size > 0 });
    }
    return result;
  });
}
export interface QueueWait { reason: QueueWaitReason; text: string }
const waits = (reason: QueueWaitReason, text: string): QueueWait => ({ reason, text });
/**
 * Why a queued message is not on the offer list, in the order `pendingBrowserInputs` checks; null
 * when it is offered. A page cannot claim a message the app itself withholds, so reloading the page
 * for it changes nothing (2026-10-31: an automatic Continue sat withheld after a silence reload, the
 * pickup reloaded the chat for it and then gave up, and nothing anywhere said which gate held it).
 */
/** The text alone, for callers that only print it; `queuedInputOfferWait` also names the reason. */
export function queuedInputOfferBlocker(id: string): Promise<string | null> {
  return queuedInputOfferWait(id).then(wait => wait?.text ?? null);
}
export function queuedInputOfferWait(id: string): Promise<QueueWait | null> {
  return serial(async () => {
    const current = await load();
    const entry = current.find(row => row.id === id);
    return entry ? offerWait(entry, current) : waits('not-queued', 'it is no longer queued');
  });
}
/**
 * Inside the serialized step: why `entry` is not offered to a page, or null when it is. `observeOnly`
 * is for the list shown to the person: it must change nothing, so it does not ask the archive gate to restore.
 */
async function offerWait(entry: InputEntry, current: InputEntry[], observeOnly = false): Promise<QueueWait | null> {
  if (entry.state !== 'queued') return waits('not-queued', 'it is no longer queued');
  if (!preparable(entry)) return waits('not-offerable', 'it cannot be prepared for the browser');
  if (entry.dueAt > Date.now()) return waits('not-due', 'it is not due yet');
  if (heldBySendCheck(entry)) return waits('send-check', `the send check holds it (${entry.sendCheck?.reason ?? 'no answer yet'})`);
  if (entry.scheduled && entry.sessionId && hasPendingUserInput(current, entry.sessionId)) {
    const earlier = ordered(current).find(row => row.sessionId === entry.sessionId && !row.scheduled && row.purpose !== 'decision' &&
      (row.state === 'browser' || row.state === 'tool' || (row.state === 'queued' && row.dueAt <= Date.now())));
    return waits('earlier-message', earlier ? `an earlier user message (${earlier.id}) goes first` : 'an earlier user message goes first');
  }
  if (queuedFollowup(entry) && !await completedStageBoundary(entry, current)) {
    const first = ordered(current).find(row => row.sessionId === entry.sessionId && !!row.scheduled === !!entry.scheduled &&
      queuedFollowup(row) && row.state === 'queued');
    if (first && first.id !== entry.id) return waits('earlier-message', `an earlier queued message of this chat (${first.id}) goes first`);
    if (!await browserInputAllowed(entry)) return await notAllowedWait(entry);
    const turnId = await eligibleStageEnd(entry);
    if (!turnId) {
      if (entry.recovery) {
        const invalid = await recoveryInvalidReason(entry);
        if (invalid) return waits('recovery', `its automatic Continue no longer applies: ${invalid}`);
        if (!['ready', 'resumed'].includes(entry.recovery.phase)) return waits('recovery', `its recovery is still ${entry.recovery.phase}`);
        if ((entry.silenceBoundary?.listenUntil ?? 0) > Date.now()) return waits('recovery', 'it still listens for the turn to finish by itself');
      }
      return waits('turn-running', 'the turn it follows has not ended');
    }
    if (current.some(row => row !== entry && row.sessionId === entry.sessionId && row.state === 'queued' && row.silenceBoundary?.turnId === turnId))
      return waits('earlier-message', 'another queued message owns the same turn');
    const other = current.find(row => row.sessionId === entry.sessionId && (consumedTurn(row, turnId) || row.state === 'tool' || row.state === 'browser'));
    if (other) return waits('earlier-message', other.state === 'browser' || other.state === 'tool'
      ? `another message of this chat (${other.id}) is still being sent` : `another message (${other.id}) already continued this turn`);
    return waits('earlier-message', 'a message to send right away goes first');
  }
  if (!await browserInputAllowed(entry)) return await notAllowedWait(entry);
  try {
    const conversationId = await target(entry);
    // Asking the archive gate starts a restore; a display only looks at whether one already holds the message.
    if (conversationId && !(observeOnly ? !wakeIsHeld(conversationId) : readyForWake(conversationId))) return waits('chat-restoring', 'its chat is being restored from ChatGPT\'s archive');
  } catch { return waits('chat-unresolved', 'its chat cannot be resolved'); }
  const slot = slotGated(entry) ? slotWaits.get(entry.id) : undefined;
  if (slot) return waits('slot', `it waits for a free slot: ${slot}`);
  return null;
}

async function notAllowedWait(entry: InputEntry): Promise<QueueWait> {
  if (entry.error?.startsWith('Local chat setup failed:')) return waits('setup-failed', 'its local chat setup failed');
  if (entry.delivery === 'tool' || entry.attachmentDelivery === 'tool') return waits('tool-result', 'it goes out with a tool result, not through the page');
  const session = entry.sessionId ? await getSession(entry.sessionId) : null;
  if (tabDismissalRejects(entry, session?.browserRecoveryDismissedAt)) return waits('tab-closed', 'its chat\'s tab was closed');
  // A person's own message that ChatGPT's page rejected as busy listens for a while before it tries again.
  if (manualInput(entry) && !entry.recovery && entry.silenceBoundary?.nativeBusy && (entry.silenceBoundary.listenUntil ?? 0) > Date.now())
    return waits('busy-retry', 'ChatGPT\'s page was busy and the app tries this message again once the wait is over');
  if (entry.silenceBoundary) return waits('recovery', 'the turn it continues is no longer the chat\'s open turn');
  if (!session?.conversationId) return waits('chat-unresolved', 'its chat has no ChatGPT conversation yet');
  if (isChatBlocked(session.conversationId)) return waits('chat-blocked', 'its chat is blocked');
  // A message typed into a running turn goes with that turn's next tool result, or through the page when it ends.
  if (session.activeTurnId) return waits(entry.transportIntent === 'tool' ? 'tool-result' : 'turn-running', 'its chat\'s turn is still running');
  const policy = await sessionInputPolicy(entry.sessionId!);
  // The stopped wait first: the same unchanged wait must not be told as two reasons.
  if (policy.stoppedWait) return waits('turn-running', `its chat was stopped and ${policy.stoppedWait}`);
  if (entry.directTurn) return waits('not-offerable', 'the turn it was typed into has ended');
  if (!policy.browserAllowed) return waits('turn-running', 'ChatGPT or a running tool call still shows work in its chat');
  return waits('tool-result', 'it waits for a tool result, not for the page');
}

/**
 * An automatic Continue no page took becomes an ordinary message, once: the chat must not stop
 * while it is unfinished (user decision 2026-10-31). On 2026-10-30/31 such a Continue sat unclaimed
 * after a silence reload, the pickup stopped after its reloads, and a plain "Continue" typed into the
 * same chat was taken in under a second, twice. Only while the app's own record shows nothing newer:
 * the chat's latest question is still the one the Continue answers, no turn runs and no tool call is
 * in flight. Returns the converted row, or null with nothing changed.
 */
/**
 * `lastGate`: the caller's own final check on the chat, run inside this one serialized step right
 * before the commit (a history limit can arrive during the reads above; CodeRabbit on #1979). It
 * returns why the conversion must wait, or null.
 */
export function continueAsOrdinaryMessage(id: string, why: string, minAgeMs = 0, lastGate?: (conversationId: string) => string | null): Promise<{ row: InputEntry } | { refused: string }> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === id);
    if (!row?.recovery || row.state !== 'queued' || row.sendAuthorizedAt !== undefined || !row.sessionId) return { refused: 'it is no longer a queued automatic Continue' };
    // Its own age, not a pickup it shares with an older Goal step (CodeRabbit on #1960).
    const since = row.silenceBoundary?.acceptedAt ?? row.createdAt;
    if (Date.now() - since < minAgeMs) return { refused: 'it is not old enough yet' };
    const session = await getSession(row.sessionId);
    if (!session?.conversationId) return { refused: 'its chat has no ChatGPT conversation' };
    if (session.activeTurnId) return { refused: 'its turn is still open in the record' };
    if (isChatBlocked(session.conversationId)) return { refused: 'its chat is blocked' };
    if (session.browserRecoveryDismissedAt !== undefined) return { refused: 'its chat\'s tab was closed' };
    if (inFlightToolCalls(session.conversationId) > 0) return { refused: 'a tool call of its chat is still running' };
    const question = await readLatestUserMessage(row.sessionId);
    if (question?.messageId !== row.recovery.questionId) return { refused: 'a newer question arrived in its chat' };
    const gated = lastGate?.(session.conversationId);
    if (gated) return { refused: gated };
    const { recovery: _recovery, silenceBoundary: _boundary, pickupRecovery: _pickup, requestedMode: _requested, ...rest } = row;
    const ordinary: InputEntry = { ...rest, mode: 'auto', dueAt: Date.now(), continuedFrom: 'recovery', continuesQuestionId: row.recovery.questionId };
    await commit(current.map(entry => entry === row ? ordinary : entry));
    logInfo(`input ${id}: no page took the automatic Continue (${why}); sending it as an ordinary message — the chat's latest question is still the one it continues and nothing runs`);
    return { row: ordinary };
  });
}

/**
 * Why an automatic Continue sent on as an ordinary message no longer applies, or null: a newer
 * question in its chat, or the complete answer arrived after all. Checked until Send, as the
 * automatic Continue itself was (CodeRabbit on #1960).
 */
async function continuedInvalidReason(row: InputEntry): Promise<string | null> {
  if (!row.continuesQuestionId || !row.sessionId) return null;
  const question = await readLatestUserMessage(row.sessionId);
  if (question?.messageId !== row.continuesQuestionId) return 'another user message arrived';
  const session = await getSession(row.sessionId);
  if (session?.conversationId && await readCompletedFinal(row.sessionId, session.conversationId)) return 'the complete answer arrived';
  return null;
}

/** Holds a queued automatic send the send check refused, until its next ask in 30 s (#1794). */
export function holdInputForSendCheck(id: string, attempt: number, reason: string, answered: boolean): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === id);
    if (!row || row.state !== 'queued' || !automaticSendKind(row)) return false;
    await commit(current.map(entry => entry === row
      ? { ...entry, sendCheck: { attempt, nextAt: Date.now() + SEND_CHECK_RETRY_MS, reason, answered } } : entry));
    return true;
  });
}

const PAGE_HOLD_REASONS = new Set(['still-answering', 'turn-held', 'tool-running']);
const discardedHoldLogged = new Map<string, number>();
/** A page holding a hold note this recent is not rewritten: pages repeat it every few seconds. */
const PAGE_HOLD_REFRESH_MS = 15_000;
/** How often a still-held message's window is told again; with the refresh above, always under 75 s. */
const PAGE_HOLD_TELL_MS = 45_000;
/**
 * A page reported it holds this queued message until its own turn ends (2026-11-03). Only those
 * reasons keep it: a page with no message box, or one that moved on, will not send it by waiting.
 * `new` when the queue's wording changes (a first hold, or another reason), `held` when it stays
 * held, null when this hold does not keep it.
 */
export function noteInputHeld(id: string, reason: string, conversationId: string | null = null): Promise<'new' | 'held' | null> {
  return serial(async () => {
    if (!PAGE_HOLD_REASONS.has(reason)) return null;
    const current = await load();
    const row = current.find(entry => entry.id === id);
    if (!row || row.state !== 'queued' || row.sendAuthorizedAt !== undefined) return null;
    // Only the page of the chat the message goes to now holds it: after a Compact & Resume that is the
    // new chat, not the one the row was queued for; a new chat has none yet (CodeRabbit on #2054).
    const goesTo = await target(row).catch(() => undefined);
    const now = Date.now();
    if (goesTo === undefined || (goesTo ?? null) !== conversationId) {
      // Pages repeat their note every few seconds: say once a minute per chat that it does not count.
      const said = `${id}:${conversationId ?? ''}`;
      const last = discardedHoldLogged.get(said);
      if (last === undefined || now - last >= 60_000) {
        for (const [key, at] of discardedHoldLogged) if (now - at >= 60_000) discardedHoldLogged.delete(key);
        discardedHoldLogged.set(said, now);
        logInfo(`input ${id}: a hold from ${conversationId ?? 'a page with no chat'} does not keep it: ` +
          (goesTo === undefined ? 'its chat could not be looked up' : `it goes to ${goesTo ?? 'a new chat'}`));
      }
      return null;
    }
    // Another chat's hold (before a Compact & Resume moved the message) is not this one's (CodeRabbit on #2054).
    const same = row.pageHold?.reason === reason && (row.pageHold.conversationId ?? conversationId) === conversationId;
    if (same && now - row.pageHold!.at < PAGE_HOLD_REFRESH_MS) return 'held';
    // The window shows the reason for 75 s after the hold it last heard of: tell it again well before.
    const tell = !same || now - (row.pageHold!.toldAt ?? row.pageHold!.at) >= PAGE_HOLD_TELL_MS;
    const toldAt = tell ? now : row.pageHold?.toldAt ?? row.pageHold?.at ?? now;
    await commit(current.map(entry => entry === row
      ? { ...entry, pageHold: { reason: reason as NonNullable<InputEntry['pageHold']>['reason'], at: now, toldAt, conversationId } } : entry));
    return tell ? 'new' : 'held';
  });
}

/** How long, and how many, of a chat's own unsent messages a page may recognise as the app's leftover. */
const OWN_UNSENT_MS = 24 * 60 * 60_000;
const OWN_UNSENT_MAX = 5;

/**
 * The exact texts this app put into a chat's composer that never reached Send (#1922): claimed by a page,
 * then failed or withdrawn before any Send was authorized, or clicked without a receipt (#2391), with nothing attached. ChatGPT can keep such a
 * text after the composer changes under it, and every later message for that chat was then refused as if
 * it were the person's draft. A page that finds exactly one of these in the composer replaces it.
 */
export async function ownUnsentTexts(conversationId: string, exceptId: string, now = Date.now()): Promise<string[]> {
  const rows = await listInputs();
  // A claim that combined a message with a queued companion went out as one composer text; neither row
  // alone is what was inserted, so neither is listed (CodeRabbit on #2028).
  const companions = new Set(rows.flatMap(row => row.companionInputId ? [row.companionInputId] : []));
  return rows
    .filter(row => row.id !== exceptId && row.conversationId === conversationId && (row.state === 'failed' || row.state === 'cancelled') &&
      // Only a claim that needed Send authorization proves, by its missing authorization, that Send never ran;
      // an older saved claim without it may have been sent (CodeRabbit on #2028). The one authorized claim
      // listed is a Send the page clicked and could not prove: it left its own text in the composer, and no
      // later message could replace it (#2391). That text is still exactly the app's own, so replacing it
      // loses nothing; a Send that did go out would have emptied the composer.
      row.requiresAuthorization === true && row.offeredAt !== undefined && row.deliveredAt === undefined &&
      (row.sendAuthorizedAt === undefined || row.error === UNCONFIRMED_SEND) &&
      !row.companionInputId && !companions.has(row.id) &&
      !row.images?.length && !row.attachments?.length && now - row.createdAt < OWN_UNSENT_MS)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, OWN_UNSENT_MAX)
    .map(row => row.deliveryText ?? row.text);
}

/**
 * Each chat's latest automatic send ChatGPT confirmed with a message id (#2074), kept apart from the
 * outbox: its history keeps only the newest 50 finished rows across all chats, so a busy app could
 * forget the very Continue a repair needs to recognise while it is still the chat's latest message
 * (CodeRabbit on #2079). One per chat, at most 200 chats; texts over 20,000 characters are not kept.
 */
const OWN_SENT_STATE = 'own-sent-receipts';
const OWN_SENT_RECEIPTS_MAX = 200;
const OWN_SENT_TEXT_MAX = 20_000;
const ownSentReceiptSchema = z.object({ conversationId: z.string().min(1).max(256), text: z.string().min(1).max(OWN_SENT_TEXT_MAX),
  messageId: z.string().min(1).max(256), at: z.number() });
type OwnSentReceipt = z.infer<typeof ownSentReceiptSchema>;
/**
 * Saved as `{ version: 1, receipts, forgotten }`. `forgotten` names chats deleted in the last 24 h:
 * a send still being acknowledged for one of them must not record it again (CodeRabbit on #2079).
 */
type OwnSentStore = { receipts: OwnSentReceipt[]; forgotten: Array<{ conversationId: string; at: number }> };
const ownSentForgottenSchema = z.object({ conversationId: z.string().min(1).max(256), at: z.number() });
let ownSentStore: OwnSentStore | null = null;
/**
 * Every change to the store runs in this chain, its own and not the input queue: deletion calls it
 * from outside that queue, and failInputsForDeletedConversation from inside it (CodeRabbit on #2079).
 */
let ownSentChain: Promise<unknown> = Promise.resolve();
function withOwnSentLock<T>(work: () => Promise<T>): Promise<T> {
  const run = ownSentChain.then(work, work);
  ownSentChain = run.catch(() => undefined);
  return run;
}
let ownSentPruneTimer: NodeJS.Timeout | null = null;
/** Receipts that could not be saved because the store was unreadable; added once it reads again (CodeRabbit on #2079). */
let ownSentUnsaved: OwnSentReceipt[] = [];
/** One shared read: two first callers must not each install their own snapshot (CodeRabbit on #2079). */
let ownSentLoad: Promise<OwnSentStore> | null = null;
function loadOwnSentStore(): Promise<OwnSentStore> {
  if (ownSentStore) return Promise.resolve(ownSentStore);
  // Read strictly: a file whose JSON is damaged still holds its text on disk and is replaced below,
  // while a missing or unreadable one is simply empty (CodeRabbit on #2079).
  let damaged = false;
  ownSentLoad ??= readDurable<unknown>(OWN_SENT_STATE, { strict: true }).catch((error: Error & { damaged?: boolean }) => {
    if (error?.damaged === true) { damaged = true; return null; }
    // Unreadable for the moment: not cached as empty, or the next write would replace what is there.
    // The next access reads the file again (CodeRabbit on #2079).
    logWarn(`own-sent records could not be read now; trying again on the next access (${error?.message ?? 'error'})`);
    ownSentLoad = null;
    throw error;
  }).then(saved => {
    const record = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as { receipts?: unknown; forgotten?: unknown } : null;
    // A damaged entry is dropped, never guessed at; the rest stay.
    const valid = <T>(rows: unknown, schema: z.ZodType<T>): T[] => (Array.isArray(rows) ? rows : []).flatMap(row => {
      const parsed = schema.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    });
    if (!ownSentStore) {
      const loaded = {
        receipts: valid(record ? record.receipts : saved, ownSentReceiptSchema),
        forgotten: valid(record?.forgotten, ownSentForgottenSchema)
      };
      ownSentStore = trimOwnSent(loaded);
      // Sends whose receipt could not be saved while the store was unreadable, unless their chat was deleted since.
      const late = ownSentUnsaved.filter(row => !ownSentStore!.forgotten.some(gone => gone.conversationId === row.conversationId));
      ownSentUnsaved = [];
      if (late.length) {
        const chats = new Set(late.map(row => row.conversationId));
        ownSentStore = trimOwnSent({ ...ownSentStore, receipts: [...ownSentStore.receipts.filter(row => !chats.has(row.conversationId)), ...late] });
        damaged = true;
      }
      // Expired, damaged or rejected text leaves the disk when the store is read, not only on the next
      // send: whatever differs from the cleaned store is rewritten (CodeRabbit on #2079).
      if (damaged || (saved !== null && JSON.stringify(saved) !== JSON.stringify({ version: 1, ...ownSentStore })))
        writeDurableSoon(OWN_SENT_STATE, { version: 1, ...ownSentStore });
      // And while the app stays open: once an hour.
      ownSentPruneTimer ??= setInterval(() => { void pruneOwnSent().catch(() => undefined); }, 60 * 60_000);
      ownSentPruneTimer.unref?.();
    }
    return ownSentStore;
  });
  return ownSentLoad;
}
/** Drops what is older than 24 h and saves it, if anything was. */
function pruneOwnSent(now = Date.now()): Promise<void> {
  return withOwnSentLock(async () => {
    const store = await loadOwnSentStore();
    const next = trimOwnSent(store, now);
    if (next.receipts.length === store.receipts.length && next.forgotten.length === store.forgotten.length) return;
    ownSentStore = next;
    writeDurableSoon(OWN_SENT_STATE, { version: 1, ...next });
  });
}
async function loadOwnSentReceipts(): Promise<OwnSentReceipt[]> { return (await loadOwnSentStore()).receipts; }
/** Kept without anything older than the window a page may use it in. */
function trimOwnSent(store: OwnSentStore, now = Date.now()): OwnSentStore {
  return {
    receipts: store.receipts.filter(row => now - row.at < OWN_UNSENT_MS).slice(-OWN_SENT_RECEIPTS_MAX),
    forgotten: store.forgotten.filter(row => now - row.at < OWN_UNSENT_MS).slice(-OWN_SENT_RECEIPTS_MAX)
  };
}
async function rememberOwnSent(entry: InputEntry, current: InputEntry[], conversationId: string, messageId: string): Promise<void> {
  const text = entry.deliveryText ?? entry.text;
  if (automaticSendKind(entry) === null || entry.images?.length || entry.attachments?.length || entry.companionInputId ||
      current.some(row => row.companionInputId === entry.id) || messageId.startsWith('input:') || text.length > OWN_SENT_TEXT_MAX) return;
  // An unreadable store never fails the acknowledgement it rides on; the receipt waits in memory and is
  // added once the store reads again.
  const receipt = { conversationId, text, messageId, at: Date.now() };
  await withOwnSentLock(async () => {
    const store = await loadOwnSentStore();
    // A chat deleted meanwhile stays forgotten, even when its send is acknowledged late (CodeRabbit on #2079).
    if (store.forgotten.some(row => row.conversationId === conversationId)) return;
    ownSentStore = trimOwnSent({ ...store, receipts: [...store.receipts.filter(row => row.conversationId !== conversationId),
      receipt] });
    writeDurableSoon(OWN_SENT_STATE, { version: 1, ...ownSentStore });
  }).catch((error: Error) => {
    logWarn(`input ${entry.id}: its own-sent record waits until the store can be read (${error.message})`);
    ownSentUnsaved = [...ownSentUnsaved.filter(row => row.conversationId !== conversationId), receipt].slice(-OWN_SENT_RECEIPTS_MAX);
  });
}
/**
 * A deleted chat's receipt goes with it (CodeRabbit on #2079): a scheduled run's text can be the
 * person's own words. Called with every ChatGPT conversation the deleted chat had, before the chat
 * itself is removed, and saved before it returns: a crash right after cannot bring the text back.
 */
export async function forgetOwnSent(conversationIds: readonly string[], now = Date.now()): Promise<void> {
  const ids = new Set(conversationIds.filter(Boolean));
  if (!ids.size) return;
  // A receipt still waiting for an unreadable store goes too, at once.
  ownSentUnsaved = ownSentUnsaved.filter(row => !ids.has(row.conversationId));
  await withOwnSentLock(async () => {
    const store = await loadOwnSentStore();
    const next = trimOwnSent({
      receipts: store.receipts.filter(row => !ids.has(row.conversationId)),
      forgotten: [...store.forgotten.filter(row => !ids.has(row.conversationId)), ...[...ids].map(conversationId => ({ conversationId, at: now }))]
    }, now);
    await writeDurableNow(OWN_SENT_STATE, { version: 1, ...next });
    ownSentStore = next;
  });
}

/**
 * The app's own automatic messages ChatGPT received in a chat, with their message ids (#2074): what a
 * repair's page may treat as the app's leftover when ChatGPT puts one back into the message box after
 * a reload. Only sends with a known ChatGPT message id (an automatic Continue, a fresh turn, a scheduled
 * run); never the person's messages, never anything with an image, a file or a companion message, and
 * never an unsent text, which has no message to prove it (CodeRabbit on #2079). The page also requires
 * that exact message to be the chat's latest user message.
 */
export async function ownSentResidue(conversationId: string, now = Date.now()): Promise<Array<{ text: string; messageId: string }>> {
  await pruneOwnSent(now);
  const rows = await listInputs();
  const companions = new Set(rows.flatMap(row => row.companionInputId ? [row.companionInputId] : []));
  return rows
    .filter(row => row.conversationId === conversationId && automaticSendKind(row) !== null && !!row.messageId &&
      !row.companionInputId && !companions.has(row.id) && !row.images?.length && !row.attachments?.length &&
      now - row.createdAt < OWN_UNSENT_MS)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, OWN_UNSENT_MAX)
    .map(row => ({ text: row.deliveryText ?? row.text, messageId: row.messageId! }))
    .concat((await loadOwnSentReceipts()).filter(row => row.conversationId === conversationId && now - row.at < OWN_UNSENT_MS)
      .map(row => ({ text: row.text, messageId: row.messageId })))
    .filter((row, index, all) => !row.messageId.startsWith('input:') && all.findIndex(other => other.messageId === row.messageId) === index);
}

export function claimBrowserInput(id: string, owner: string, conversationId: string | null, requiresAuthorization = false): Promise<InputEntry | null> {
  return serial(async () => {
    const current = await load();
    const entry = current.find((row) => row.id === id);
    if (!entry || !preparable(entry) || (entry.state === 'browser' && !requiresAuthorization) || entry.dueAt > Date.now() || !owner) return null;
    // An older browser that would Send immediately from claim cannot take this
    // automatic rotation: it must pass the separate durable Send fence.
    if (afterStopRotation(entry) && !requiresAuthorization) {
      logInfo(`input ${id}: after-Stop claim refused: browser requires the explicit Send authorization protocol`);
      return null;
    }
    if (entry.recovery && entry.state === 'browser' && entry.owner !== owner) return null;
    if (entry.recovery?.reloadOwner === owner) return null;
    if (companionOf(current, entry)) return null;
    if (entry.scheduled && entry.sessionId && hasPendingUserInput(current, entry.sessionId)) return null;
    if (await continuedInvalidReason(entry)) return null;
    const completedTurnId = entry.state === 'browser' ? entry.completedTurnId : queuedFollowup(entry)
      ? await completedStageBoundary(entry, current) : manualInput(entry) ? await eligibleStageEnd(entry) : undefined;
    if (queuedFollowup(entry) && !completedTurnId) return null;
    if (await target(entry) !== conversationId) return null;
    if (!(await browserInputAllowed(entry))) return null;
    // Chats working at once (#1694), asked again at the claim: a pause may have started, or the
    // slot gone, since the offer (CodeRabbit on #2051). Refused, it simply stays queued.
    if (entry.state === 'queued' && slotGated(entry)) {
      const refusal = automaticSendRefusal(`input:${entry.id}`, conversationId);
      noteSlotWait(entry.id, refusal);
      if (refusal) return null;
    }
    if (entry.purpose === 'decision' && !decisionWaiters.has(id)) return null;
    if (entry.projectId) await projectWorkspace(entry.projectId);
    if (entry.sessionId) {
      if (current.some((row) => !sameDelivery(entry, row) && row.sessionId === entry.sessionId && ['browser', 'tool'].includes(row.state))) return null;
      // A row the send check holds waits apart: it never holds back a later message (#1794).
      const first = ordered(current).find((row) => row.sessionId === entry.sessionId && !!row.scheduled === !!entry.scheduled &&
        row.state === 'queued' && queuedFollowup(row) === queuedFollowup(entry) &&
        row.dueAt <= Date.now() && !heldBySendCheck(row));
      // Follow-ups were already elected by completedStageBoundary with live
      // transport eligibility. Direct messages retain their separate FIFO.
      if (entry.state === 'queued' && !queuedFollowup(entry) && first !== entry) return null;
    }
    // The completion appendix is mandatory text too: budget it before optional AGENTS.md,
    // then freeze the complete message once. A repeated claim keeps those exact bytes.
    const session = entry.sessionId ? await getSession(entry.sessionId) : null;
    // Freeze at most the visible next checkpoint into the same exclusive browser
    // claim. Both authored rows remain intact and share one acceptance receipt.
    const queueHead = session && manualInput(entry) && entry.silenceBoundary && (entry.silenceBoundary.listenUntil ?? 0) <= Date.now() && entry.state === 'queued' &&
      await turnHasMcpCall(session.id, entry.silenceBoundary.conversationId, entry.silenceBoundary.turnId)
      ? ordered(current).find(row => row.sessionId === entry.sessionId && !row.scheduled && queuedFollowup(row) && row.state === 'queued') : undefined;
    let companion = entry.companionInputId ? current.find(row => row.id === entry.companionInputId)
      : queueHead && session && queuedAfterTurn(queueHead, session) && !queueHead.finishOwner && queueHead.purpose !== 'decision' && queueHead.attachmentDelivery !== 'tool' ? queueHead : undefined;
    if (entry.companionInputId && (!companion || companion.state !== 'browser' || companion.owner !== entry.owner || companion.sessionId !== entry.sessionId)) return null;
    // An optional checkpoint cannot make an otherwise deliverable correction too
    // large. Leave that exact head queued; never skip it to collect a later one.
    if (companion && !entry.companionInputId &&
        (!inputArgs.shape.images.safeParse([...entry.images ?? [], ...companion.images ?? []]).success ||
         !inputArgs.shape.attachments.safeParse([...entry.attachments ?? [], ...companion.attachments ?? []]).success)) companion = undefined;
    const observed = session?.selectedModel?.conversationId === conversationId ? session?.selectedModel : null;
    const selection = browserInputModel(entry);
    // The catalog is only a hint for pre-send presentation, never confirmation for history.
    let provider: string | null | undefined = selection.model;
    if (isPickerRow(selection.model)) {
      const models = getChatModels().models;
      const lanes = models.some(m => isPickerRow(m.id))
        ? models.filter(m => m.id === selection.model).flatMap(m => m.pickerLanes ?? [])
        : models.flatMap(m => m.legacyPickerRows ?? []).filter(l => l.row === selection.model);
      const matching = lanes.filter(l => l.effort === selection.reasoningEffort);
      provider = matching.length === 1 && isProviderSlug(matching[0]?.providerModel) ? matching[0].providerModel : undefined;
    }
    const settings = getConfig().ui;
    const instruction = settings.finishTool && entry.purpose !== 'decision' && session?.origin?.kind !== 'worker' && session?.origin?.kind !== 'helper' &&
      isAstraModel(selection.model ? provider : observed?.model, selection.model ? selection.reasoningEffort ?? undefined : observed?.reasoningEffort)
      ? finishInstruction(settings.finishLeadMinutes) : '';
    const suffix = instruction && !entry.text.includes(instruction) ? '\n\n' + instruction : '';
    let claimed: InputEntry;
    const prepareClaim = (checkpoint?: InputEntry) => prepare({ ...combinedInput(entry, checkpoint), ...(checkpoint ? { companionInputId: checkpoint.id } : {}), ...(completedTurnId ? { completedTurnId } : {}),
      ...(entry.transportIntent === 'tool' ? { transportIntent: 'browser' } : {}),
      state: 'browser', owner, conversationId, offeredAt: entry.offeredAt ?? Date.now(), requiresAuthorization }, suffix);
    try {
      try { claimed = await prepareClaim(companion); }
      catch (error) {
        if (!companion || entry.companionInputId || !(error instanceof Error) || !error.message.includes('Prepared message exceeds the delivery limit')) throw error;
        companion = undefined;
        claimed = await prepareClaim();
      }
      claimed = { ...claimed, text: entry.text, images: entry.images, attachments: entry.attachments };
    }
    catch (error) {
      // A never-handed-out oversized legacy row needs a visible terminal result,
      // not an endless series of browser claims. Existing claims keep their receipt.
      if (entry.state === 'queued') await commit(current.map(row => row === entry
        ? { ...entry, state: 'failed', error: (error as Error).message.slice(0, 200) } : row));
      throw error;
    }
    // Preparation may await project and prompt reads. Recheck scheduled and
    // after-Stop rotation custody immediately before the durable browser claim.
    if ((entry.scheduled || (entry.purpose === 'rotation' && entry.afterStop)) && !(await browserInputAllowed(entry))) return null;
    await transition(current, current.map((row) => row === entry ? claimed : row === companion ? { ...row,
      state: 'browser', owner, conversationId, offeredAt: claimed.offeredAt, requiresAuthorization, completedTurnId: claimed.completedTurnId } : row),
      entry.state === 'queued' && entry.automation && conversationId && entry.purpose !== 'decision' ? [claimed] : [], 'before-send');
    if (!requiresAuthorization && completedTurnId && entry.sessionId && conversationId)
      await consumeGoalReplyForInputNow(conversationId, entry.sessionId, completedTurnId);
    logInfo(`input ${id}: browser claimed after ${Math.max(0, Date.now() - entry.createdAt)} ms`);
    const withoutMention = await imageRequestWithoutMention(entry, session, companion);
    if (withoutMention) logInfo('input ' + id + ': asks for an image, so it goes out without the Core mention');
    if (afterStopRotation(entry) && !await afterStopCurrent(entry)) {
      unpublishedRotationSends.add(id);
      await revokeUnpublishedRotation(id);
      return null;
    }
    return { ...combinedInput(claimed, companion), ...selection, text: claimed.deliveryText ?? claimed.text,
      ...(withoutMention ? { coreMention: false as const } : {}) };
  });
}
/**
 * The person's own message asking ChatGPT for a picture goes out without the Core mention: ChatGPT
 * switches its image tool off for a message that mentions an app (see image-request.ts). Generated
 * messages (Goal, Loop, recovery, workers, the Goal helper) keep the mention as before.
 */
async function imageRequestWithoutMention(entry: InputEntry, session: SessionSummary | null, companion?: InputEntry): Promise<boolean> {
  // A combined message also carries the next queued instruction, which may need the app.
  if (companion || entry.purpose === 'decision' || entry.recovery || entry.finishOwner || (entry.authoredSource ?? 'text') !== 'text') return false;
  if (session?.origin?.kind === 'worker' || session?.origin?.kind === 'helper') return false;
  // /image: asked for outright, in whatever words ("you have the concept, design it").
  if (entry.imageRequest === true) return true;
  const attachedImage = (entry.images?.length ?? 0) > 0 || (entry.attachments ?? []).some(file => file.mimeType.startsWith('image/'));
  // Shortly after ChatGPT made a picture, "make it brighter" changes that picture: the picture
  // answered one of the last two questions, so one failed edit in between still counts.
  let afterImage = false;
  if (session) {
    const recent = await readRecentEvents(session.id, 64, { kinds: ['user_message', 'native_image'] }).catch(() => []);
    const questions = recent.flatMap((event, index) => event.kind === 'user_message' ? [index] : []);
    const since = questions.length >= 2 ? questions.at(-2)! : questions.at(-1);
    afterImage = since !== undefined && recent.slice(since + 1).some(event => event.kind === 'native_image' && event.providerStatus !== 'in_progress');
  }
  return asksForImage(entry.text, { attachedImage, afterImage });
}
/** Initial provider binding uses the same reserved session as local admission. */
async function bindOpening(entry: InputEntry, conversationId: string): Promise<boolean> {
  if (!entry.opening || !entry.sessionId) return false;
  if (entry.conversationId && entry.conversationId !== conversationId) return false;
  if (await conversationWasSuperseded(conversationId)) return false;
  await materializeOpening(entry);
  const session = await getSession(entry.sessionId);
  if (!session || (session.conversationId && session.conversationId !== conversationId)) return false;
  const strictAtAuthoritativeBind = !session.conversationId && getConfig().multiAgent.strictChatAllowlist === true;
  let boundSessionNow = false;
  if (!session.conversationId) {
    if (!await rebindSession(session.id, null, conversationId)) return false;
    boundSessionNow = true;
    // A branch (#482) gets the history it continues before its first question is recorded.
    if (session.origin?.branchOf) await seedBranchHistory(session.id, conversationId)
      .catch((err: Error) => logWarn(`session ${session.id}: could not copy the branched history (${err.message})`));
  }
  // This is the first exact provider attachment that can prove the chat was opened by the CoS
  // composer: the durable outbox row is an opening, the browser proved its exact owner/id pair,
  // and this operation committed the reserved session's null -> conversation bind while strict
  // mode was already on. Recovered outbox rows whose session attached earlier may reconcile their
  // row here, but that stale first outbox binding cannot mint Trust. Direct/browser-created chats
  // never traverse this boundary. Keep strict-off openings out of the explicit Trust registry.
  if (boundSessionNow && strictAtAuthoritativeBind && getConfig().multiAgent.strictChatAllowlist === true) {
    if (!deliveryHooks?.trustOpening || !await deliveryHooks.trustOpening(session.id, conversationId)) return false;
  }
  return true;
}
/** Bind exact opening/project ownership before the document publishes request evidence. */
export function bindBrowserInputProject(id: string, owner: string, conversationId: string): Promise<boolean> {
  return serial(async () => {
    if (!owner || !/^[0-9a-z-]{8,256}$/i.test(conversationId)) return false;
    const current = await load();
    const entry = current.find(row => row.id === id && row.owner === owner);
    if (!entry || !['browser', 'sent'].includes(entry.state) || (!entry.opening && !entry.projectId) || entry.purpose === 'decision') return false;
    if (entry.requiresAuthorization && entry.sendAuthorizedAt === undefined) return false;
    if (entry.conversationId && entry.conversationId !== conversationId) return false;
    if (await conversationWasSuperseded(conversationId)) return false;
    const bound = { ...entry, conversationId };
    if (!entry.conversationId) await commit(current.map(row => row === entry ? bound : row));
    if (entry.opening) return bindOpening(bound, conversationId);
    // Legacy pre-reservation project inputs keep their exact receipt binding.
    const heldSessionId = entry.sessionId ?? entry.deliveredSessionId;
    const session = heldSessionId ? await getSession(heldSessionId) :
      await findSessionByConversation(conversationId, { requireUnique: true }) ?? await createSession({ conversationId, title: userTitle(entry.text, entry.text), titleSource: 'fallback' });
    if (!session || session.conversationId !== conversationId) return false;
    await assignSessionProject(session.id, entry.projectId!);
    const latest = await load();
    await commit(latest.map(row => row.id === id ? { ...row, deliveredSessionId: session.id } : row));
    return true;
  });
}
export function acknowledgeBrowserInput(id: string, owner: string, conversationId?: string | null, messageId?: string, proof?: unknown, proofStored?: () => void): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const entry = current.find((row) => row.id === id && row.owner === owner);
    if (entry && companionOf(current, entry)) return false;
    if (entry && afterStopRotation(entry) && (neverAuthorized(entry) || conversationId !== entry.conversationId || !messageId)) return false;
    if (!owner || !entry || !['browser', 'sent', 'decision', 'cancelled'].includes(entry.state) ||
      (entry.state === 'cancelled' && entry.purpose === 'decision')) return false;
    if (conversationId !== undefined && !(entry.lifetime === 'temporary-planner' && conversationId === null) && (!conversationId || !/^[0-9a-z-]{8,256}$/i.test(conversationId))) return false;
    if (conversationId && entry.conversationId && entry.conversationId !== conversationId) return false;
    // A fresh user send is not complete until ChatGPT assigns its exact conversation.
    // Keep the authored sessionId unchanged so retrying the original enqueue is idempotent.
    if ((entry.opening || !entry.sessionId) && entry.purpose !== 'decision' && !conversationId && !entry.conversationId) return false;
    if (messageId !== undefined && (!messageId || messageId.length > 256)) return false;
    const parsed = pickerProofSchema.safeParse(proof);
    const pickerProof = parsed.success && parsed.data.row === entry.model && (!entry.reasoningEffort || parsed.data.effort === entry.reasoningEffort) &&
      (!parsed.data.row.slice(17) || parsed.data.row.slice(17) === parsed.data.model) ? parsed.data : undefined;
    if ((entry.state !== 'browser' && entry.state !== 'cancelled') || (entry.state === 'cancelled' && entry.deliveredAt !== undefined)) {
      // An older desktop may already have accepted the send but not its selection evidence.
      // Only enrich the exact witnessed receipt, never redeliver or replace a first proof.
      if (pickerProof && conversationId === entry.conversationId && messageId && messageId === entry.messageId && entry.deliveredAt !== undefined) {
        if (!entry.pickerProof) {
          await commit(current.map(row => row === entry ? {...row, pickerProof, historyRecorded:false} : row));
          proofStored?.();
        } else if (entry.pickerProof.row === pickerProof.row && entry.pickerProof.model === pickerProof.model && entry.pickerProof.effort === pickerProof.effort) proofStored?.();
      }
      await publishHistory(); return true;
    }
    const deliveredConversation = conversationId ?? entry.conversationId;
    if (entry.opening && deliveredConversation) {
      if (entry.state === 'cancelled' && entry.requiresAuthorization && entry.sendAuthorizedAt === undefined) return false;
      if (!await bindOpening(entry, deliveredConversation)) return false;
    }
    if (!entry.sessionId && entry.purpose !== 'decision' && deliveredConversation) {
      await noteChatOrigin(deliveredConversation, { kind: 'desktop', fromSessionId: null, agentId: null, task: '' });
    }
    const delivered = entry.sessionId ? await getSession(entry.sessionId) : deliveredConversation
      ? await findSessionByConversation(deliveredConversation, { requireUnique: true }) : null;
    if (entry.purpose === 'decision' && entry.lifetime !== 'temporary-planner' && deliveredConversation) await deliveryHooks?.bindHelper?.(deliveredConversation, entry.decisionSourceSessionId ?? null);
    const acknowledged: InputEntry = { ...entry, ...(pickerProof && {pickerProof}), conversationId: deliveredConversation,
      deliveredSessionId: delivered?.id ?? null, state: entry.state === 'cancelled' ? 'cancelled' : entry.purpose === 'decision' ? 'decision' : 'sent',
      ...(entry.state === 'cancelled' ? { error: 'Cancelled locally; delivery was later confirmed in ChatGPT.' } : {}),
      ...(messageId ? { messageId } : {}), deliveredAt: Date.now() };
    await transition(current, current.map((row) => row === entry ? acknowledged : row.id === entry.companionInputId ? { ...row,
      state: acknowledged.state, error: acknowledged.error, deliveredSessionId: acknowledged.deliveredSessionId,
      messageId: acknowledged.messageId, deliveredAt: acknowledged.deliveredAt } : row),
      entry.state !== 'cancelled' && (entry.opening || !entry.sessionId) && entry.automation && deliveredConversation && entry.purpose !== 'decision' ? [acknowledged] : [], 'after-send');
    if (pickerProof) proofStored?.();
    if (entry.completedTurnId && entry.sessionId && deliveredConversation)
      await consumeGoalReplyForInputNow(deliveredConversation, entry.sessionId, entry.completedTurnId);
    if (messageId && deliveredConversation && entry.state !== 'cancelled') await rememberOwnSent(entry, current, deliveredConversation, messageId);
    // The page saw its edit replace the question: that is known now, before ChatGPT draws its versions.
    if (entry.edit && messageId && entry.sessionId) await noteEditReplacement(entry.sessionId, messageId, entry.edit.messageId)
      .catch((err: Error) => logWarn(`input ${id}: could not mark the edited question (${err.message})`));
    logInfo(`input ${id}: browser acknowledged after ${Math.max(0, Date.now() - entry.createdAt)} ms`);
    await publishHistory();
    return true;
  });
}
/** A later exact call proves receipt of an earlier tool response, never of a queued task. */
function toolInputReceipt(entry: InputEntry, sessionId: string, conversationId: string, startedAt: number): InputEntry {
  const deliveredAt = offered.get(entry.id);
  return entry.sessionId === sessionId && entry.conversationId === conversationId && entry.state === 'tool' &&
    deliveredAt !== undefined && startedAt > deliveredAt
    ? { ...entry, state: 'sent', messageId: `input:${entry.id}`, deliveredAt, historyRecorded: false } : entry;
}
/** Commit incoming receipt evidence before a handler decides whether user work remains. */
export function acknowledgeToolInput(sessionId: string | null | undefined, conversationId: string | null | undefined, requestId: string | null | undefined, startedAt: number): Promise<void> {
  return serial(async () => {
    if (!sessionId || !conversationId || !requestId || isChatBlocked(conversationId)) return;
    if ((await getSession(sessionId))?.conversationId !== conversationId) return;
    const current = await load();
    const next = current.map(entry => toolInputReceipt(entry, sessionId, conversationId, startedAt));
    if (!next.some((entry, index) => entry !== current[index])) return;
    await commit(next);
    for (const entry of next) if (terminal(entry)) offered.delete(entry.id);
    await publishHistory();
  });
}

export function offerToolInput(sessionId: string | null | undefined, conversationId: string | null | undefined, requestId: string | null | undefined, startedAt: number, finishBoundary = false): Promise<ToolInputBatch> {
  return serial(async () => {
    const batch: ToolInputBatch = { messages: [], reminder: '' };
    if (!sessionId || !conversationId || !requestId || isChatBlocked(conversationId)) return batch;
    const session = await getSession(sessionId);
    if (session?.conversationId !== conversationId) return batch;
    const finishSettings = getConfig().ui;
    finishBoundary = finishBoundary && finishSettings.finishTool === true && session.origin?.kind !== 'worker';
    const finishReminder = finishSettings.finishTool === true && !session.finishTurn?.released &&
      session.origin?.kind !== 'worker' && session.origin?.kind !== 'helper' &&
      session.selectedModel?.conversationId === conversationId && isAstraModel(session.selectedModel.model, session.selectedModel.reasoningEffort)
      ? finishInstruction(finishSettings.finishLeadMinutes) : '';
    const current = await load();
    // A claimed browser send owns this session until its send outcome is known.
    if (current.some((entry) => entry.sessionId === sessionId && entry.state === 'browser')) return batch;
    const head = ordered(current).find(row => row.sessionId === sessionId && !row.scheduled && queuedFollowup(row) &&
      ['queued', 'tool'].includes(row.state) && !terminal(toolInputReceipt(row, sessionId, conversationId, startedAt)));
    const delivered: string[] = [];
    let inputTaken = false;
    let payloadBytes = Buffer.byteLength(TOOL_INPUT_HEADER);
    let payloadImages = 0;
    let payloadFull = false;
    const observedActivity = deliveryHooks?.activity?.(session);
    const activeToolTurn = session.activeTurnId ?? (observedActivity?.exact ? observedActivity.turnId : undefined);
    const prepareEntry = async (entry: InputEntry): Promise<InputEntry> => {
      // Schedules are never injected into a model response, even if a legacy or
      // externally supplied row still says `auto` or carries tool delivery state.
      if (entry.scheduled) return entry;
      if (entry.sessionId !== sessionId || entry.dueAt > Date.now()) return entry;
      if (entry.attachments?.length && entry.attachmentDelivery !== 'tool' && entry.delivery !== 'tool') return entry;
      if (entry.delivery === 'tool' && entry.toolTurnId !== activeToolTurn) return entry;
      // A message for the running turn goes through the composer only: in a tool result the model
      // never saw it (#1231). If the page cannot take it, it is sent once the turn has ended.
      if (entry.directTurn && entry.state === 'queued') return entry;
      if (entry.state === 'queued' && entry.delivery !== 'tool' && composerOnlyText(entry, session)) return entry;
      // ChatGPT may reuse one request id for the whole server turn. Receipt follows
      // the actual invocation start, never a change in that grouping id.
      const received = toolInputReceipt(entry, sessionId, conversationId, startedAt);
      if (received !== entry) return received;
      if (payloadFull || (inputTaken && (entry.mode === 'finish' || entry.finishOwner)) || (entry.finishOwner && entry.createdAt >= startedAt)) return entry;
      if (entry.mode === 'finish' && !finishBoundary) return entry;
      if (entry.mode === 'finish' && entry !== head) return entry;
      // After-turn tasks own a future browser turn; they cannot block an explicit
      // Inject now message from the current tool response. Their own FIFO is unchanged.
      if ((entry.state === 'queued' && (entry.mode === 'finish' || entry.mode === 'auto')) || entry.state === 'tool') {
        let prepared: InputEntry;
        try { prepared = await prepare({ ...entry, conversationId }); }
        catch (error) { return { ...entry, state: 'failed', error: (error as Error).message.slice(0, 200) }; }
        const message = prepared.deliveryText ?? prepared.text;
        const reminder = finishReminder || batch.reminder || (entry.mode === 'finish' ? 'Work on this user task now.' : '');
        const messageBytes = Buffer.byteLength(message) + (inputTaken ? 2 : 0);
        const reminderBytes = reminder ? Buffer.byteLength(reminder) + 2 : 0;
        const images = [...entry.images ?? [], ...entry.toolImages ?? []];
        if (payloadBytes + messageBytes + reminderBytes > TOOL_INPUT_TEXT_BYTES || payloadImages + images.length > MAX_INPUT_IMAGES) { payloadFull = true; return entry; }
        payloadBytes += messageBytes;
        payloadImages += images.length;
        inputTaken = true;
        batch.messages.push({ text: message, images });
        batch.reminder = reminder;
        delivered.push(entry.id);
        return { ...prepared, state: 'tool', toolTurnId: entry.toolTurnId ?? session.activeTurnId ?? deliveryHooks?.activity?.(session).turnId,
          offeredAt: entry.offeredAt ?? Date.now(), owner: entry.state === 'tool' ? entry.owner : requestId, conversationId };
      }
      return entry;
    };
    const next: InputEntry[] = [];
    for (const entry of ordered(current).sort((a, b) => Number(a.mode === 'finish' || !!a.finishOwner) - Number(b.mode === 'finish' || !!b.finishOwner))) next.push(await prepareEntry(entry));
    if (next.some((entry, index) => entry !== current[index])) {
      const automated = next.filter((entry) => entry.state === 'tool' && entry.automation && current.some((row) => row.id === entry.id && row.state === 'queued'));
      await transition(current, next, automated, 'before-send');
    }
    for (const id of delivered) if (!offered.has(id)) offered.set(id, Date.now());
    for (const entry of next) if (terminal(entry)) offered.delete(entry.id);
    await publishHistory();
    return batch;
  });
}

export function resetInputForTests(): void {
  ownSentStore = null; ownSentLoad = null; ownSentChain = Promise.resolve(); ownSentUnsaved = [];
  if (ownSentPruneTimer) { clearInterval(ownSentPruneTimer); ownSentPruneTimer = null; } entries = null; chain = Promise.resolve(); offered.clear(); waitTold.clear(); queueWaits.clear(); historyRetryLogged.clear(); decisionWaiters.clear(); declinedRotations.clear(); slotWaits.clear(); rotationAuthorities.clear(); unpublishedRotationSends.clear(); }

export async function pausedBrowserHelpers(): Promise<Array<{ id: string; sourceSessionId: string }>> {
  return (await listInputs()).filter(row => row.purpose === 'decision' && row.state === 'cancelled' && row.cancelledByUser === true && !row.conversationId && row.decisionSourceSessionId)
    .map(row => ({ id: row.id, sourceSessionId: row.decisionSourceSessionId! }));
}

/** A deliberate user action withdraws exactly one ambiguous attempt's retry fence.
 * Its old owner remains terminal forever; this never replays the previous send. */
export function authorizeBrowserHelperRetry(id: string, sourceSessionId: string): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === id && entry.decisionSourceSessionId === sourceSessionId
      && entry.purpose === 'decision' && entry.state === 'cancelled' && !entry.conversationId);
    if (!row || current.some(entry => entry.decisionSourceSessionId === sourceSessionId && !terminal(entry))) return false;
    await commit(current.map(entry => entry === row ? { ...entry, state: 'failed', error: 'User authorized a new helper' } : entry));
    return true;
  });
}

/**
 * Only a pre-send failure can be declared failed. An ambiguous click stays claimed, unless the
 * page reports that its receipt was never confirmed: that retires it as an uncertain send.
 */
/**
 * How long pages may keep withdrawing one automatic Continue before Send. Measured in #820: a page
 * that refuses for a reason it cannot get past released the same ticket about once a second for
 * many minutes, its text left in the composer. Past this, the Continue ends and the log says why.
 */
export const RECOVERY_WITHDRAW_LIMIT_MS = 3 * 60_000;
/** What the chat shows for a Continue that found no safe moment; the exact reason is in the log. */
export const RECOVERY_WITHDRAWN_ERROR = 'Automatic Continue found no safe moment to send for 3 minutes. Send Continue yourself to go on.';

/**
 * Ends an automatic Continue that a page refuses before ever claiming it, because ChatGPT shows
 * the native final of its turn.
 *
 * Measured 2026-10-02: a Continue was filed for a turn whose final the app had missed. Every page
 * it was offered to saw that final and refused before claiming, and said nothing, so the withdraw
 * limit above never started, and the pickup schedule reloaded the chat every fifteen minutes for
 * six hours. A typed message is never ended here. Only an unsent, unclaimed automatic Continue is.
 */
export function endRecoveryInput(id: string, conversationId: string): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === id && entry.recovery && entry.state === 'queued' &&
      entry.offeredAt === undefined && entry.sendAuthorizedAt === undefined);
    if (!row?.sessionId || !row.recovery || (await getSession(row.sessionId))?.conversationId !== conversationId) return false;
    const error = 'Automatic Continue was not needed: the page shows a finished answer.';
    logWarn(`input ${row.id}: ${error}`);
    await commit(current.map(entry => entry === row
      ? { ...entry, state: 'cancelled', owner: null, error, recovery: { ...row.recovery!, ended: 'page-final' } } : entry));
    return true;
  });
}

/**
 * An automatic Continue whose chat pages kept showing another last question, without a break, for half an
 * hour (see the bridge's `/page-note`): it would answer the wrong question, so it ends unsent with that
 * reason. On 2026-11-02 one stayed queued for eleven hours, refused on every offer.
 */
export function retireMismatchedRecoveryInput(id: string, conversationId: string): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const row = current.find(entry => entry.id === id && entry.recovery && entry.state === 'queued' && entry.sendAuthorizedAt === undefined);
    if (!row?.sessionId || !row.recovery || (await getSession(row.sessionId))?.conversationId !== conversationId) return false;
    const error = 'Automatic Continue was not sent: the chat\'s last question is no longer the one it answers.';
    logWarn(`input ${row.id}: ${error}`);
    await commit(current.map(entry => entry === row
      ? { ...entry, state: 'cancelled', owner: null, error, recovery: { ...row.recovery!, ended: 'page-final' } } : entry));
    return true;
  });
}

/** Why a page could not make a branch, as the chat shows it; the page sends only the code. */
export const BRANCH_ERRORS = {
  branch_unavailable: 'ChatGPT did not offer Branch in new chat for that reply. Open the original chat, then try again.',
  branch_message_missing: 'That reply is no longer in the original ChatGPT chat, so it cannot be branched.'
} as const;
/**
 * The page showing the exact source chat could not make the branch, before any claim or Send.
 * Nothing was typed or sent; the new chat keeps the message so it can be sent again.
 */
export function failBranchInput(id: string, conversationId: string, reason: keyof typeof BRANCH_ERRORS): Promise<boolean> {
  return serial(async () => {
    if (!Object.hasOwn(BRANCH_ERRORS, reason)) return false;
    const current = await load();
    const row = current.find(entry => entry.id === id && entry.opening && entry.branch?.conversationId === conversationId &&
      entry.state === 'queued' && entry.offeredAt === undefined && entry.sendAuthorizedAt === undefined);
    if (!row) return false;
    logWarn(`input ${row.id}: the page could not branch the chat (${reason})`);
    await commit(current.map(entry => entry === row ? { ...entry, state: 'failed', owner: null, error: BRANCH_ERRORS[reason] } : entry));
    return true;
  });
}

/**
 * A message a browser is sending right now: handed to a page (`browser`), or a Goal helper's question
 * waiting there (`decision`). One handed to a tool caller (`tool`) or still queued is not (#1901).
 */
export function inBrowserDelivery(row: Pick<InputEntry, 'state'>): boolean {
  return row.state === 'browser' || row.state === 'decision';
}

export function failBrowserInput(id: string, owner: string, error: string, detail?: string): Promise<boolean> {
  return serial(async () => {
    const current = await load();
    const entry = current.find((row) => row.id === id && row.owner === owner && row.state === 'browser');
    if (!entry || companionOf(current, entry)) return false;
    // ChatGPT showed Stop and offered no Send for a fresh-turn continue; nothing was sent. The call
    // held for it answers now, and a later tool result may try again (turn-rotation.ts).
    if (entry.purpose === 'rotation' && entry.sendAuthorizedAt === undefined && error === ROTATION_DECLINED) {
      logInfo(`input ${entry.id}: ChatGPT offered no Send for the fresh-turn continue; a later tool result tries again`);
      await commit(current.map(row => row === entry ? { ...row, state: 'cancelled', owner: null } : row));
      declinedRotations.add(entry.id);
      if (declinedRotations.size > 200) declinedRotations.delete(declinedRotations.values().next().value!);
      return true;
    }
    // The page clicked Send and could not prove the result (#821). This is the outcome an
    // unreported send reaches in expireQueued, without the wait: the session is free again,
    // nothing is replayed, and a late exact receipt still confirms it (acknowledgeBrowserInput
    // accepts a cancelled row). Openings and Continue included: they held their chat until then.
    if (entry.sendAuthorizedAt !== undefined && error === RECEIPT_UNCONFIRMED) {
      logWarn(`input ${entry.id}: native Send was clicked, but its receipt was not confirmed`);
      await commit(current.map(row => sameDelivery(entry, row) ? { ...row, state: 'cancelled', error: UNCONFIRMED_SEND } : row));
      decisionWaiters.get(id)?.reject(new Error('goal_browser_send_failed: ' + UNCONFIRMED_SEND));
      decisionWaiters.delete(id);
      return true;
    }
    // Unlike an unconfirmed receipt, this is proof the click did not deliver: ChatGPT left the
    // exact text in its composer and showed no new user message, and the page has cleared that
    // draft. Seen when a message for the running turn was clicked in the second the turn ended.
    // One requeue sends it again; a second refusal is reported instead of retried forever.
    // Withdrawn before the click is the same proof, made before any click: one requeue as well. A
    // claim this app never authorized was never sendable, so the report changes nothing.
    if (error === SEND_WITHDRAWN && entry.sendAuthorizedAt === undefined) {
      logInfo(`input ${entry.id}: ignored the page's withdrawn-Send report: this app never authorized that Send`);
      return false;
    }
    if (entry.sendAuthorizedAt !== undefined && (error === SEND_NOT_TAKEN || error === SEND_WITHDRAWN)) {
      // A scheduled browser message can be withdrawn by the page when a new
      // model turn begins after our authorization. This is positive no-send
      // evidence, so it may safely retry the same durable id once after idle.
      const retry = (entry.notTakenRetries ?? 0) === 0 && (manualInput(entry) || !!entry.scheduled) && !entry.recovery && !entry.opening &&
        entry.purpose !== 'decision' && !entry.lifetime;
      logWarn(`input ${entry.id}: ${error === SEND_WITHDRAWN ? 'the page withdrew the authorized Send before clicking it'
        : 'ChatGPT did not take the clicked Send'}; ${retry ? 'queued once more' : 'reported as not sent'}`);
      await commit(current.map(row => sameDelivery(entry, row) ? retry
        ? { ...row, state: 'queued', owner: null, offeredAt: undefined, sendAuthorizedAt: undefined, requiresAuthorization: undefined,
          ...(row.scheduled ? { completedTurnId: undefined } : {}),
          ...(row.scheduled ? { scheduledPickupSince: undefined } : {}),
          deliveryText: undefined, error: undefined, notTakenRetries: (row.notTakenRetries ?? 0) + 1 }
        : { ...row, state: 'failed', error: NOT_TAKEN_FAILED } : row));
      if (!retry) {
        decisionWaiters.get(id)?.reject(new Error('goal_browser_send_failed: ' + NOT_TAKEN_FAILED));
        decisionWaiters.delete(id);
      }
      return true;
    }
    if (entry.recovery && entry.requiresAuthorization === true && entry.sendAuthorizedAt === undefined) {
      // Said once per reason, not once per attempt: the pickup schedule can hand the same ticket to
      // the same page every few seconds, and an unbounded log is its own kind of silence.
      const told = detail ? `${error} (${detail})` : error;
      if (recoveryReleaseTold.get(entry.id) !== told) {
        recoveryReleaseTold.set(entry.id, told);
        if (recoveryReleaseTold.size > 200) for (const old of [...recoveryReleaseTold.keys()].slice(0, 50)) recoveryReleaseTold.delete(old);
        logWarn(`input ${entry.id}: the browser could not send this recovery message — ${told.slice(0, 200)}`);
      }
      const now = Date.now();
      const since = entry.recovery.withdrawnSince ?? now;
      if (now - since >= RECOVERY_WITHDRAW_LIMIT_MS) {
        logWarn(`input ${entry.id}: automatic Continue ended — pages withdrew it before Send for ` +
          `${Math.round((now - since) / 60_000)} minutes (last: ${told.slice(0, 160)})`);
        await commit(current.map(row => row === entry
          ? { ...row, state: 'failed', owner: null, error: RECOVERY_WITHDRAWN_ERROR } : row));
        return true;
      }
      await commit(current.map(row => row === entry
        ? { ...releaseRecoveryClaim(row, error), recovery: { ...releaseRecoveryClaim(row, error).recovery!, withdrawnSince: since } } : row));
      return true;
    }
    // The document reports this only while its native Send has never been attempted.
    // A final can arrive after authorization and veto that click. Retain the spent
    // claim, but do not let an unsent Continue consume the final's Goal/Loop decision.
    if (entry.recovery && entry.requiresAuthorization === true && error === 'After-turn pickup was withdrawn before Send.') {
      await commit(current.map(row => row === entry
        ? { ...row, state: 'failed', completedTurnId: undefined, error } : row));
      return true;
    }
    // A generic transport failure supplies no proof that native Send was skipped.
    if (entry.recovery && entry.sendAuthorizedAt !== undefined) return false;
    // The page's own reason, which no record keeps: the only trace of why an attempt stopped short.
    if (error === 'After-turn pickup was withdrawn before Send.') {
      logInfo(`input ${entry.id}: the page withdrew it before Send${entry.sendAuthorizedAt !== undefined ? ' after authorization' : ''}${detail ? ` (${detail.slice(0, 120)})` : ''}`);
    }
    const pickupCancelled = !!(entry.silenceBoundary || entry.completedTurnId) && entry.requiresAuthorization === true &&
      entry.sendAuthorizedAt === undefined && error === 'After-turn pickup was withdrawn before Send.';
    // Losing a document before Send does not lose a still-valid refresh ticket.
    // Real work revokes its source proof independently and must earn a new window.
    const preserveBoundary = pickupCancelled && await eligibleStageEnd(entry) === entry.completedTurnId;
    await commit(current.map((row) => sameDelivery(entry, row) ? pickupCancelled
      ? withoutSilenceClaim(row, row === entry && preserveBoundary)
      : { ...row, state: entry.companionInputId ? 'cancelled' : 'failed', error: error.slice(0, 200) } : row));
    // Every other failure is said once here, after it is recorded, with the page's reason and code:
    // the chat showed it, the log did not (2.1.47 round).
    if (error !== 'After-turn pickup was withdrawn before Send.') {
      logWarn(`input ${entry.id}: the browser could not send it — ${error.slice(0, 200)}${detail ? ` (${detail.slice(0, 80)})` : ''}; ` +
        (entry.companionInputId ? 'cancelled with its companion' : 'reported as not sent'));
    }
    // Only the picker failed to confirm the helper's model: nothing was typed, so Goal may ask again
    // (on ChatGPT's current selection) instead of stopping for a person (2026-11-01, Mac log).
    const code = detail === 'model-unconfirmed' && entry.purpose === 'decision' ? 'goal_helper_model_unconfirmed' : 'goal_browser_send_failed';
    decisionWaiters.get(id)?.reject(new Error(code + ': ' + error.slice(0, 200)));
    decisionWaiters.delete(id);
    return true;
  });
}

/**
 * Ends every message still waiting for a chat that ChatGPT says it deleted.
 *
 * Measured 2026-10-11: opening a deleted chat sends the tab to ChatGPT's home page, and a
 * message for it waited in the queue with no status; one already claimed failed as "Requested
 * model or reasoning could not be confirmed". Nothing can be delivered into that chat any more,
 * so each one fails with the real reason instead of reopening it. Sent messages are untouched.
 */
export function failInputsForDeletedConversation(conversationId: string): Promise<number> {
  return serial(async () => {
    // ChatGPT deleted it: its own-sent receipt goes too (#2074).
    await forgetOwnSent([conversationId]).catch((error: Error) => logWarn(`own-sent record of ${conversationId} not removed (${error.message})`));
    const current = await load();
    const ended = new Set<string>();
    for (const row of current) {
      if (row.state !== 'queued' && row.state !== 'browser') continue;
      let destination = row.conversationId;
      if (!destination) { try { destination = await target(row); } catch { destination = null; } }
      if (destination === conversationId) ended.add(row.id);
    }
    if (!ended.size) return 0;
    await commit(current.map(row => ended.has(row.id) ? { ...row, state: 'failed', owner: null, error: CONVERSATION_DELETED } : row));
    for (const id of ended) {
      decisionWaiters.get(id)?.reject(new Error('goal_browser_send_failed: ' + CONVERSATION_DELETED));
      decisionWaiters.delete(id);
    }
    return ended.size;
  });
}

// The browser is an alternative decision transport, using this same exclusive outbox.
// A timeout cancels authority; late answers cannot become messages in the source chat.
const decisionWaiters = new Map<string, { resolve: (text: string) => void; reject: (reason: unknown) => void; publish?: (text: string) => void }>();
/** Presentation only, fenced by the same exact decision claim as its eventual answer. */
export function publishBrowserDecision(id: string, owner: string, conversationId: string | null, text: string): Promise<boolean> {
  return serial(async () => {
    if (text.length > 8000) return false;
    const entry = (await load()).find(row => row.id === id && row.owner === owner && row.purpose === 'decision' &&
      row.conversationId === conversationId && ['browser', 'decision'].includes(row.state));
    const waiter = decisionWaiters.get(id);
    if (!entry || !waiter) return false;
    waiter.publish?.(text); return true;
  });
}
export async function requestBrowserDecision(text: string, signal: AbortSignal, options: {
  lifetime?: 'temporary-planner';
  sourceSessionId?: string; conversationId?: string | null; model?: string | null;
  reasoningEffort?: InputArgs['reasoningEffort'] | null;
  publish?: (text: string) => void;
  /** ChatGPT took the prompt (exact receipt) and it ended without an answer. */
  onSentUnanswered?: () => void;
} = {}): Promise<string> {
  if (!text.trim() || text.length > MAX_CHATGPT_MESSAGE_CHARS) throw new Error('goal_context_too_large');
  signal.throwIfAborted();
  const id = randomUUID();
  let resolveAnswer!: (text: string) => void;
  let rejectAnswer!: (reason: unknown) => void;
  const answer = new Promise<string>((resolve, reject) => { resolveAnswer = resolve; rejectAnswer = reject; });
  void answer.catch(() => undefined);
  decisionWaiters.set(id, { resolve: resolveAnswer, reject: rejectAnswer, publish: options.publish });
  const cancel = () => {
    decisionWaiters.delete(id);
    rejectAnswer(new Error('goal_browser_cancelled'));
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const queued = await serial(async () => {
      signal.throwIfAborted();
      const current = await load();
      if (current.filter((row) => row.purpose === 'decision' && ['queued', 'browser', 'decision'].includes(row.state)).length >= 4) throw new Error('goal_browser_busy');
      if (options.sourceSessionId && current.some(row => row.decisionSourceSessionId === options.sourceSessionId && !terminal(row))) throw new Error('goal_browser_busy');
      // Only a helper cancelled before any receipt is ambiguous: it may or may not have reached a
      // chat nobody can name, so a second one could duplicate it. A confirmed Temporary Chat send
      // keeps no conversation id and is not ambiguous; refusing its retry stopped every Goal whose
      // helper answer was lost (2026-10-02) with "could not confirm" about a confirmed prompt.
      // A helper the app itself cancelled (a newer turn superseded it, Goal or Loop was switched off,
      // the request timed out) never blocks the next one: at worst its old Temporary Chat answers a
      // planning prompt nobody reads (user decision 2026-10-09). Only a person's cancellation pauses.
      if (options.sourceSessionId && !options.conversationId && current.some(row => row.decisionSourceSessionId === options.sourceSessionId &&
          row.state === 'cancelled' && row.cancelledByUser === true && !row.conversationId && row.deliveredAt === undefined)) {
        throw new Error('goal_browser_send_unconfirmed');
      }
      const entry = entrySchema.parse({ id, sessionId: null, text, mode: 'after-turn', dueAt: Date.now(),
        // null means ChatGPT's current selection; only an omitted value gets the historical default.
        model: options.model === undefined ? DEFAULT_HELPER_CHAT_MODEL : options.model,
        reasoningEffort: options.reasoningEffort === undefined ? 'high' : options.reasoningEffort,
        decisionSourceSessionId: options.sourceSessionId, lifetime: options.lifetime, purpose: 'decision', state: 'queued', owner: null,
        createdAt: Date.now(), conversationId: options.conversationId ?? null });
      await commit(append(current, entry));
      return entry;
    });
    signal.throwIfAborted();
    await deliveryHooks?.wakeDecision?.(queued, signal);
    signal.throwIfAborted();
    return await answer;
  } finally {
    decisionWaiters.delete(id);
    signal.removeEventListener('abort', cancel);
    // Catch an abort that raced enqueue before the answer was awaited.
    void answer.catch(() => undefined);
    let sentUnanswered = false;
    await serial(async () => {
      const current = await load();
      sentUnanswered = current.some(row => row.id === id && row.state === 'decision');
      if (current.some((row) => row.id === id && !terminal(row))) {
        await commit(current.map((row) => row.id === id && !terminal(row) ? { ...row, state: 'cancelled' } : row));
      }
    });
    if (sentUnanswered) options.onSentUnanswered?.();
  }
}
export function completeBrowserDecision(id: string, owner: string, response: string, conversationId?: string | null): Promise<boolean> {
  return serial(async () => {
    if (!response.trim() || response.length > 16000) return false;
    const current = await load();
    if (current.some((entry) => entry.id === id && entry.owner === owner && entry.purpose === 'decision' && entry.state === 'sent' && entry.response === response)) return true;
    if (!decisionWaiters.has(id)) return false;
    const row = current.find((entry) => entry.id === id && entry.owner === owner && entry.purpose === 'decision' && ['browser', 'decision'].includes(entry.state));
    if (!row) return false;
    if (conversationId && row.conversationId && conversationId !== row.conversationId) return false;
    await commit(current.map((entry) => entry === row ? { ...entry, conversationId: conversationId ?? row.conversationId, state: 'sent', response } : entry));
    const waiter = decisionWaiters.get(id);
    if (!waiter) await commit((await load()).map((entry) => entry.id === id ? { ...entry, state: 'cancelled', response: undefined } : entry));
    waiter?.resolve(response);
    return !!waiter;
  });
}

/** The outbox's exact native-send receipt survives losing the helper document.
 * Collect through the existing completion transaction when the recorder carries that
 * user's final answer. This grants no new browser claim and never resubmits a prompt.
 */
export async function collectRecordedBrowserDecision(conversationId: string): Promise<void> {
  const pending = (await listInputs()).filter(row => row.purpose === 'decision' && row.state === 'decision' &&
    row.conversationId === conversationId && row.messageId && row.owner && decisionWaiters.has(row.id));
  if (pending.length !== 1 || isChatBlocked(conversationId) || await conversationWasSuperseded(conversationId)) return;
  const row = pending[0]!;
  const session = await findSessionByConversation(conversationId, { requireUnique: true });
  if (!session || (row.deliveredSessionId && session.id !== row.deliveredSessionId)) return;
  const events = await readRecentEvents(session.id, 32, { kinds: ['user_message', 'assistant_message'], maxBytes: 1_048_576 });
  const user = events.findLastIndex(event => event.kind === 'user_message');
  const prompt = events[user];
  const final = events.at(-1);
  if (user < 0 || prompt?.kind !== 'user_message' || prompt.messageId !== row.messageId ||
      final?.kind !== 'assistant_message' || !final.final || final.state !== 'final' || !final.messageId ||
      final.message.truncated || final.message.text.length > 16000) return;
  await completeBrowserDecision(row.id, row.owner!, final.message.text, conversationId);
}
