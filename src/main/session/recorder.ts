/**
 * The bridge between what happens and what is stored.
 *
 * Two sources feed it. The MCP server reports every tool call with the exact arguments
 * and result. The Chrome extension reports canonical ChatGPT message observations, turn
 * lifecycle, visible page-native activity, errors, and request-id evidence.
 *
 * Tool ownership has one path only: normalized HTTP x-request-id -> ChatGPT
 * message.metadata.request_id -> conversationId. The correlation registry records that
 * exact proof. ConversationId then maps to a session and, independently, to swarm role.
 * If the exact request cannot be proven, the caller stays unidentified. A separately
 * labelled, reversible single-turn recording context may place its history, but cannot
 * choose a caller, permission, workspace, agent, inbox or terminal owner.
 */

import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { userTitle } from './title.js';
import type {
  ActivitySummary,
  AgentMessage,
  AssetRef,
  CallAttribution,
  SessionChange,
  SessionEvent,
  SessionOrigin,
  SessionSummary,
  StoredText,
  ToolCallRecord,
  ToolOutcome,
  TurnOutcome
} from '../../shared/session.js';
import { CHAT_ACTIVE_MS, estimateTokens, isUnattributedSession, originTitle, UNATTRIBUTED_SESSION_TITLE } from '../../shared/session.js';
import { isProModel } from '../../shared/chat-models.js';
import { chatErrorMessageKey, MAXIMUM_LENGTH_NOTICE } from '../../shared/chat-error.js';
import { continuedRequestTurn, effectiveFinalTurnId, overlappingRequestTurns, recordedRequestTurn, responseTurnId, turnOpenAt } from '../../shared/chronology.js';
import { getConfig } from '../config.js';
import { logInfo, logWarn } from '../logger.js';
import { requestTraceNote } from './request-trace.js';
import { redactCredentialText } from '../redaction.js';
import { currentCall, emptyEvidence, runningToolCalls, type CallEvidence } from '../mcp/call-context.js';
import {
  MAX_MESSAGE_CHARS,
  MAX_TOOL_ARGS_CHARS,
  MAX_TOOL_RESULT_CHARS,
  MAX_USER_MESSAGE_CHARS,
  MAX_ASSET_BYTES,
  GLOBAL_ASSET_QUOTA_EXCEEDED,
  SESSION_ASSET_QUOTA_EXCEEDED,
  appendEvent,
  recordProcessCall,
  reviseProvisionalCall,
  completeProcessCall,
  observeSessionModel,
  conversationAttachment,
  createSession,
  conversationWasSuperseded,
  endSession,
  findSessionByConversation,
  getSession,
  readAsset,
  readEvents,
  readRecentEvents,
  readLatestUserMessage,
  readCompletedFinal,
  indexedSessions,
  renameSession,
  reopenSession,
  retractTurnStreamingMessages,
  rewriteUnattributedToolCalls,
  setSessionOrigin,
  upsertMessageEvent,
  upsertNativeImageEvent,
  writeAsset,
  writeRecordedOverflowText,
  type RecordedTextOwner,
  writeTurnTrace
} from './store.js';
import {
  awaitRequestCorrelation,
  commitRequestCorrelations,
  observeRequestCorrelations,
  onRequestCorrelation,
  requestCorrelation,
  resetCorrelationRegistryForTests,
} from './correlation.js';
import { RESUME_CLAIM_WINDOW_MS, dispatchedResumeFromSession, dispatchedResumeMarkerIn, resumeOpeningChat } from './resume-gate.js';
import { summarizeToolCall } from './summarize.js';
import { editReplacement, replacedQuestion } from './edits.js';
import { takeAutomaticReply } from './automatic-replies.js';
import { noteRouteRequestSighted } from '../tunnel/route-settle.js';
import { isChatBlocked } from './blocked-chats.js';
import { APP_NOTES, fillNote } from '../../shared/app-notes.js';

interface LiveConversation {
  /** Recording-only workflow continuity, advanced solely by explicit continued turn ends. */
  recordingLineage?: RecordingLineage;
  /** Fresh page proof in this process, not reconstructed from historical turns. */
  pageRequest?: { requestId: string; at: number; createAt?: number; turnId?: string };
  questionId?: string;
  questionOrigin?: number;
  questionAt?: number;
  turnQuestionAt?: number;
  conversationId: string;
  sessionId: string;
  /** Durable local turn lifecycle only. Never used as MCP ownership evidence. */
  turnStartedAt: number | null;
  turnId: string | null;
  /**
   * Turns this session's log started and has not ended.
   *
   * Only these may be closed by the reload-recovery path. A cold page reports a final
   * assistant message tagged with whatever turn id it can read, and those ids are reused
   * turn after turn, so trusting the id alone let a reload append a second completion for
   * a turn that ended long before. Seeded from the log at pickup, so it is right after an
   * app restart and not only for a page that stayed open.
   */
  openTurns: Set<string>;
  /** Durable starts and ends not superseded by an app-authored reopen; browser replay stays idempotent. */
  knownTurnStarts: Set<string>;
  knownTurnEnds: Set<string>;
  /** Newest durable turn verdict, used only to interpret post-reload final/call evidence. */
  lastTurnOutcome: TurnOutcome | null;
  /** Start of that turn, so its final may predate a later detach/end while old finals cannot. */
  lastTurnStartedAt: number | null;
  /** ChatGPT request ids — one per server turn — that called tools while the open turn ran. */
  turnRequestIds: Set<string>;
  /**
   * #2082: a turn the person stopped that a late call reopened. When its calls stop, the app ends
   * it as stopped again itself, so a hidden or reloaded page cannot leave it open for good.
   */
  reopenedStop?: { turnId: string; lastCallAt: number; timer: ReturnType<typeof setTimeout> | null; pro: boolean; outcome: 'stopped' | 'completed' } | null;
  /**
   * The newest turn the page reported ended, with the server requests it was calling under.
   *
   * A request id is minted per server turn and outlives anything the page does: a reload,
   * a lost stream, a Stop click. So a call under one of these ids that *starts* after the
   * reported end is proof the end was the page's mistake — ChatGPT is still working that
   * turn — and the recorder reopens it rather than let Goal answer a turn that has not
   * finished. See reopenFalselyEndedTurn. After restart the durable request-turn index can
   * restore this proof only from calls recorded before the reported end.
   */
  endedTurn: { turnId: string; startedAt: number | null; endedAt: number; requestIds: Set<string>;
    /** What ended this turn, kept with it: `lastTurnOutcome` can be overwritten by a recovered Goal verdict (#2103). */
    outcome?: TurnOutcome } | null;
  /** Visible ChatGPT-native activity rows, updated by the page's stable row identity. */
  pageTools: Map<string, ProgressRecord>;
}

interface ProgressRecord {
  /** Seq of the first record written for this item — where every reader positions it. */
  seq: number;
  /** And the time it was first seen, for the same reason. */
  time: number;
  /** Most recent observation of this logical item, used only to validate a re-parent alias. */
  updatedAt: number;
  text: string;
  /** The turn it belongs to, so a re-stamp is only ever matched within its own turn. */
  turnId?: string;
  /** Semantic work stamp; zero is a historical native row first seen on reload. */
  contentSeq?: number;
}

/** Exact per-call edit review: at most this many files, each and all together bounded. */
const MAX_REVIEW_FILES = 32;
const MAX_REVIEW_BYTES = 512 * 1024;
const MAX_REVIEW_CALL_BYTES = 2 * 1024 * 1024;
const conversations = new Map<string, LiveConversation>();
/** One full first-sight initialization per ChatGPT conversation at a time. */
const sessionInitializations = new Map<string, Promise<string | null>>();
/**
 * conversationId → what this app opened that chat for, until the session exists.
 *
 * The extension reports the conversation it just typed a bootstrap into before the page
 * has told the app anything about that conversation, so the origin routinely arrives
 * first. Holding it here is what lets the session be named correctly at creation rather
 * than being created under the bootstrap prompt and renamed a moment later.
 */
const pendingOrigins = new Map<string, SessionOrigin>();
const MAX_PENDING_ORIGINS = 50;
/** Calls whose exact request id never resolves to a conversation are stored here. */
let unattributedSessionId: string | null = null;
let unattributedInitialization: Promise<string | null> | null = null;
let lastActiveSessionId: string | null = null;

/**
 * How long a session must have been closed before its return is worth a log line.
 *
 * Reloads, back/forward-cache round-trips and short disconnects all close and reopen a
 * session; only an absence long enough that the user might have gone and done something
 * else is news. The reopen itself always happens — this is purely about what is said.
 */
const REOPEN_NOTICE_MS = 60_000;

const NOTIFY_COOLDOWN_MS = 180;

const listeners = new Set<(change: SessionChange) => void>();
const nonExtensionListeners = new Set<(change: SessionChange) => void>();
let notifyTimer: NodeJS.Timeout | null = null;
let lastNotifyAt = -Infinity;
/** Every local session written during the current burst; one push names all of them. */
const changedSessions = new Set<string>();
/** Sessions in the current burst with at least one non-extension change (for anti-echo wakes). */
const changedNonExtensionSessions = new Set<string>();

export function onSessionChange(listener: (change: SessionChange) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Subscribes to session changes that include at least one non-extension write in the burst. */
export function onNonExtensionSessionChange(listener: (change: SessionChange) => void): () => void {
  nonExtensionListeners.add(listener);
  return () => nonExtensionListeners.delete(listener);
}

function scheduleNotifyFlush(): void {
  if (notifyTimer) return;
  const delay = Math.max(0, NOTIFY_COOLDOWN_MS - (performance.now() - lastNotifyAt));
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    lastNotifyAt = performance.now();
    const change: SessionChange = { sessionIds: [...changedSessions] };
    const nonExtensionChange: SessionChange | null = changedNonExtensionSessions.size > 0
      ? { sessionIds: [...changedNonExtensionSessions] }
      : null;
    changedSessions.clear();
    changedNonExtensionSessions.clear();
    for (const listener of listeners) listener(change);
    if (nonExtensionChange) {
      for (const listener of nonExtensionListeners) listener(nonExtensionChange);
    }
  }, delay);
  notifyTimer.unref?.();
}

/** Publishes the exact sessions whose durable projection this recorder just wrote. */
export function notifyChanged(...sessionIds: string[]): void {
  for (const id of sessionIds) {
    changedSessions.add(id);
    changedNonExtensionSessions.add(id);
  }
  scheduleNotifyFlush();
}

/** Publishes extension-originated observations without triggering browser activity echo wakes. */
function notifyExtensionChanged(...sessionIds: string[]): void {
  for (const id of sessionIds) changedSessions.add(id);
  scheduleNotifyFlush();
}

export function recordingEnabled(): boolean {
  return getConfig().sessions.record;
}

// ------------------------------------------------------------- sessions

/**
 * The session a conversation writes to, created on first sight.
 *
 * First sight can race: two extension batches, or an extension batch and another recorder
 * path, may reach a conversation before either has installed its live map entry. Sharing the
 * whole initialization promise prevents both callers from independently passing the disk
 * lookup and creating two durable sessions for the same chat.
 */
export async function sessionForConversation(
  conversationId: string | null,
  title?: string,
  /** An observed authored user message, not a guessed route or page label. */
  openingUserMessage?: string,
  extensionOrigin = false
): Promise<string | null> {
  if (!conversationId) return initializeSessionForConversation(conversationId, title, openingUserMessage, extensionOrigin);

  const pending = sessionInitializations.get(conversationId);
  if (pending) {
    const sessionId = await pending;
    if (sessionId) {
      // A caller that arrived while initialization was in flight may carry evidence the first
      // caller did not yet have: command origin or the first authored user title. Apply both
      // after the shared initialization rather than dropping the later evidence.
      if (pendingOrigins.has(conversationId)) await applyOrigin(sessionId, conversationId);
      await promoteGenericTitle(sessionId, title, extensionOrigin);
    }
    return sessionId;
  }

  const initializing = initializeSessionForConversation(conversationId, title, openingUserMessage, extensionOrigin);
  sessionInitializations.set(conversationId, initializing);
  try {
    const sessionId = await initializing;
    // noteChatOrigin() can race the find/create window too. Its pending entry is authoritative
    // and must be stamped before this first caller returns even if it arrived after the
    // initializer sampled pendingOrigins.
    if (sessionId) {
      if (pendingOrigins.has(conversationId)) await applyOrigin(sessionId, conversationId);
      await promoteGenericTitle(sessionId, title, extensionOrigin);
    }
    return sessionId;
  } finally {
    if (sessionInitializations.get(conversationId) === initializing) {
      sessionInitializations.delete(conversationId);
    }
  }
}

/**
 * Reattaches an already-recorded ChatGPT conversation after process-memory loss.
 *
 * A browser `/activity` poll is first-hand evidence that the page is open, but it must not
 * create a brand-new session for a conversation this app has never recorded. Check durable
 * history first, then use the ordinary reopen path so live turn/session state is rebuilt from
 * the existing log exactly as if the page had just reported an observation.
 */
export async function restoreRecordedConversation(conversationId: string, pageObservedAt = Date.now()): Promise<string | null> {
  if (!recordingEnabled() || !conversationId) return null;
  const existing = conversations.get(conversationId);
  const known = existing ? await getSession(existing.sessionId) : await findSessionByConversation(conversationId);
  if (!known) return null;
  if (known.browserRecoveryDismissedAt !== undefined) {
    // A poll accepted before Close cannot undo a newer user decision after an await.
    if (pageObservedAt <= known.browserRecoveryDismissedAt) return null;
    await reopenSession(known.id, pageObservedAt);
  }
  if (existing) return existing.sessionId;
  return sessionForConversation(conversationId);
}

/**
 * Honor the continuation's existing claim window before creating an unknown conversation.
 * An independent shorter deadline can mint a shadow session while the destination still
 * legitimately awaits its commit. Cap each wait at one claim window so overlapping claims
 * cannot indefinitely prevent an unrelated new chat from being recorded.
 */
async function settleResumeCommit(): Promise<void> {
  const deadline = Date.now() + RESUME_CLAIM_WINDOW_MS;
  while (resumeOpeningChat() && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 50);
      timer.unref?.();
    });
  }
}

/** Retry the same observation after the unresolved handoff transfers its session. */
export class ResumeDestinationPendingError extends Error {
  constructor() {
    super('a dispatched replacement chat is still waiting for its original local session');
    this.name = 'ResumeDestinationPendingError';
  }
}

async function initializeSessionForConversation(
  conversationId: string | null,
  title?: string,
  openingUserMessage?: string,
  extensionOrigin = false
): Promise<string | null> {
  if (!recordingEnabled()) return null;
  if (!conversationId) return ensureUnattributedSession();
  const existing = conversations.get(conversationId);
  if (existing) {
    lastActiveSessionId = existing.sessionId;
    if (pendingOrigins.has(conversationId)) await applyOrigin(existing.sessionId, conversationId);
    await promoteGenericTitle(existing.sessionId, title, extensionOrigin);
    return existing.sessionId;
  }
  // Reuse a session already recorded for this conversation, so closing and reopening
  // the tab continues the same history instead of fragmenting it.
  let known = await findSessionByConversation(conversationId);
  if (!known && resumeOpeningChat()) {
    // A compaction is opening its replacement chat right now, and this unknown conversation
    // may be it. Creating a session here is what breaks the move: the commit that follows
    // finds its own destination owned by a session it has never heard of and refuses to
    // rebind. Wait within the claim's existing bound, then resolve this conversation to the
    // session that was moved onto it so the batch is recorded in the right place. See
    // resume-gate.ts for what this cost the session it was written for.
    await settleResumeCommit();
    const moved = conversations.get(conversationId);
    if (moved) {
      lastActiveSessionId = moved.sessionId;
      return moved.sessionId;
    }
    known = await findSessionByConversation(conversationId);
    const origin = pendingOrigins.get(conversationId);
    const exactResumeCommand = origin?.kind === 'resume' && !!origin.fromSessionId &&
      dispatchedResumeFromSession(origin.fromSessionId);
    if (!known && resumeOpeningChat() && (dispatchedResumeMarkerIn(openingUserMessage) || exactResumeCommand)) {
      // Only an observed marker or the ACK of this app's exact Resume command may
      // defer admission after the ordinary claim window. An unrelated new chat
      // must not be held hostage by a handoff that can remain open for hours.
      // Neither hint grants rebind authority; /events validates the full bootstrap.
      throw new ResumeDestinationPendingError();
    }
  }
  if (!known && (await conversationWasSuperseded(conversationId))) {
    // Compact & Resume moved this chat's session onto its replacement. Whatever the old page
    // still reports — the brief re-rendered with its HTML, a lingering turn, the user typing
    // into it — is history of that one session, never a chat of its own: on 2026-09-02 the
    // brief's late re-render minted a second session holding nothing but the summary.
    // recordChatObservationsNow() files such messages into the lineage; nothing else may
    // mint a session for a conversation this app has already replaced.
    logInfo(`conversation ${conversationId} was replaced by Compact & Resume; its late observation gets no session of its own`);
    return null;
  }
  // A chat this app opened is named for the command that opened it. The alternative —
  // the first thing said in the chat — is this app's own bootstrap prompt.
  const origin = pendingOrigins.get(conversationId) ?? null;
  const summary =
    known ??
    (await createSession({
      conversationId,
      title: origin && origin.kind !== 'desktop' ? await titleForOrigin(origin) : title,
      origin,
      titleSource: 'fallback'
    }));
  if (origin && !known) pendingOrigins.delete(conversationId);
  // Reopening a chat that was closed earlier makes its session live again. Appending
  // to a session still stamped with an end time left the UI showing a finished session
  // that was visibly still growing.
  if (known && known.endedAt !== null) {
    const closedFor = Date.now() - known.endedAt;
    await reopenSession(known.id).catch(() => undefined);
    // Only worth saying when the session was actually away. A reload, a bfcache
    // round-trip or a brief disconnect closes and reopens within seconds and changes
    // nothing the user could act on; announcing each one filled the Activity log with
    // ten identical lines in seventy seconds across five tabs.
    if (closedFor >= REOPEN_NOTICE_MS) {
      logInfo(`session ${known.id} reopened — its ChatGPT conversation is active again`);
    }
  }
  const history = known
    ? await storedHistory(summary.id)
    : {
        openTurns: new Set<string>(),
        knownTurnStarts: new Set<string>(),
        knownTurnEnds: new Set<string>(),
        lastTurnStartedAt: null,
        activeTurnId: null,
        activeTurnStartedAt: null,
        pageTools: new Map<string, ProgressRecord>()
      };

  // `storedHistory()` can take long enough for Compact & Resume to durably move this exact
  // session from chat A to chat B while first-sight initialisation of A is still in flight.
  // The lookup at the top of this function is therefore no longer authority after that await.
  // Re-check the session itself immediately before publishing the live map and returning its
  // id. If durable metadata no longer names A, this stale initializer must publish nothing and
  // return nothing; a later observation from A can then take the normal "new session" path
  // rather than resurrecting the moved session behind B's back.
  if (known) {
    const current = await getSession(summary.id);
    if (!current || current.conversationId !== conversationId) {
      logInfo(
        `session ${summary.id} moved away from conversation ${conversationId} while that conversation was being restored; discarded stale live initialization`
      );
      return null;
    }
  }
  conversations.set(conversationId, {
    conversationId,
    sessionId: summary.id,
    // A running turn survives an app/content-script restart. The durable log is the only
    // component that can still know the old document's generation id, so restore it here
    // and let /activity hand it back to the replacement content script.
    turnStartedAt: history.activeTurnStartedAt,
    turnId: history.activeTurnId,
    openTurns: history.openTurns,
    knownTurnStarts: history.knownTurnStarts,
    knownTurnEnds: history.knownTurnEnds,
    lastTurnOutcome: summary.lastTurnOutcome,
    lastTurnStartedAt: history.lastTurnStartedAt,
    turnRequestIds: new Set<string>(),
    endedTurn: null,
    pageTools: history.pageTools
  });
  if (!known) {
    await appendEvent(summary.id, {
      time: Date.now(),
      source: 'extension',
      kind: 'session_start',
      conversationId,
      title: summary.title
    });
    logInfo(`session started for a ChatGPT conversation (${summary.id})`);
  }
  if (origin && known) await applyOrigin(summary.id, conversationId);
  if (known) await promoteGenericTitle(summary.id, title, extensionOrigin);
  if (known) {
    // There are two awaited metadata niceties above. A rebind that starts after the pre-publish
    // check can therefore still commit before this initializer returns. Re-check once more and
    // retract only our own stale A→S publication if durable ownership moved in that window.
    // No await follows this check before return, so a caller can never receive S from an
    // initializer that has already observed S belonging to B.
    const current = await getSession(summary.id);
    if (!current || current.conversationId !== conversationId) {
      const published = conversations.get(conversationId);
      if (published?.sessionId === summary.id) conversations.delete(conversationId);
      logInfo(
        `session ${summary.id} moved away from conversation ${conversationId} before restore completed; retracted stale live initialization`
      );
      return null;
    }
  }
  lastActiveSessionId = summary.id;
  if (extensionOrigin) notifyExtensionChanged(summary.id);
  else notifyChanged(summary.id);
  return summary.id;
}

/** Generic placeholders yield to authored previews; store owns naming precedence. */
async function promoteGenericTitle(sessionId: string, title?: string, extensionOrigin = false): Promise<void> {
  const next = title?.trim();
  if (!next) return;
  const summary = await getSession(sessionId);
  if (!summary || summary.title !== 'ChatGPT session') return;
  await renameSession(sessionId, next, 'fallback');
  if (extensionOrigin) notifyExtensionChanged(sessionId);
  else notifyChanged(sessionId);
}

/** Provider titles may arrive before message history, after a receipt, or after restart. */
async function promoteConversationTitle(sessionId: string, title?: string, conversationId?: string, extensionOrigin = false): Promise<void> {
  const next = title?.trim();
  if (!next) return;
  await renameSession(sessionId, next, 'provider', conversationId);
  if (extensionOrigin) notifyExtensionChanged(sessionId);
  else notifyChanged(sessionId);
}

/**
 * Records that this app opened a chat, so the session can be named for the work rather
 * than for the bootstrap prompt.
 *
 * Called from the bridge the moment the extension acknowledges having typed a command
 * into a fresh tab — the only point at which the queued command and the conversation it
 * became are both known.
 */
export async function noteChatOrigin(conversationId: string, origin: SessionOrigin): Promise<void> {
  if (!conversationId) return;
  pendingOrigins.set(conversationId, origin);
  while (pendingOrigins.size > MAX_PENDING_ORIGINS) {
    const oldest = pendingOrigins.keys().next();
    if (oldest.done) break;
    pendingOrigins.delete(oldest.value);
  }
  if (!recordingEnabled()) return;
  const live = conversations.get(conversationId);
  const sessionId =
    live?.sessionId ??
    (await findSessionByConversation(conversationId))?.id ??
    null;
  // No session yet is the common case: the ack beats the page's first observation.
  // sessionForConversation picks the origin up out of pendingOrigins when it creates one.
  if (sessionId) await applyOrigin(sessionId, conversationId);
}

/** The name for a chat this app opened, taking a resume's name from its source. */
async function titleForOrigin(origin: SessionOrigin): Promise<string> {
  const source = origin.fromSessionId ? await getSession(origin.fromSessionId) : null;
  return originTitle(origin, source?.title ?? null);
}

/** Stamps a pending origin onto an existing session, once. */
async function applyOrigin(sessionId: string, conversationId: string): Promise<void> {
  const origin = pendingOrigins.get(conversationId);
  if (!origin) return;
  pendingOrigins.delete(conversationId);
  const summary = await getSession(sessionId);
  // Already stamped: a worker's bootstrap can be acknowledged more than once, and a
  // second stamp would rename a session that has since become the user's to name.
  if (!summary) return;
  if (summary.origin) {
    // Older workers omitted their prime link. Repair only that missing relation from
    // exact broker ownership; keep the user's title and original task unchanged.
    if (summary.origin.kind === 'worker' && origin.kind === 'worker' &&
        summary.origin.agentId === origin.agentId && !summary.origin.fromSessionId && origin.fromSessionId) {
      await setSessionOrigin(sessionId, { ...summary.origin, fromSessionId: origin.fromSessionId }, summary.title);
      notifyChanged(sessionId);
    }
    return;
  }
  await setSessionOrigin(sessionId, origin, origin.kind === 'desktop' ? summary.title : await titleForOrigin(origin)).catch((err: Error) =>
    logWarn(`could not name the ${origin.kind} session: ${err.message}`)
  );
  logInfo(`session ${sessionId} named for the ${origin.kind} chat this app opened`);
  notifyChanged(sessionId);
}

/** What a session's own log already says, for a conversation being picked up again. */
interface StoredHistory {
  /** Turns this log started and never ended — the only ones a recovery may close. */
  openTurns: Set<string>;
  /** Every durable turn start, including starts whose turn has already ended. */
  knownTurnStarts: Set<string>;
  /** Durable turn ends not superseded by an app-authored reopen. */
  knownTurnEnds: Set<string>;
  /** Durable start time of the newest turn that ended in the recovered tail. */
  lastTurnStartedAt: number | null;
  /** Current generation from lifecycle replay; older unended turns are history, not active work. */
  activeTurnId: string | null;
  /** Durable start time of activeTurnId. */
  activeTurnStartedAt: number | null;
  /** Latest stable ChatGPT-native activity row by website thought/message identity. */
  pageTools: Map<string, ProgressRecord>;
}

/**
 * Reads what a session already contains.
 *
 * Read once when a conversation is picked up again, so both de-duplication and turn
 * recovery survive an app restart rather than only a page that was never reloaded.
 *
 * The open-turn ledger is what stops a reload from resurrecting a finished turn. A cold
 * page reports a final assistant message carrying whatever turn id the page has, and
 * those ids are reused; without knowing which turns this log actually left open, the
 * recovery path appended a second completion for a turn that had ended many turns ago.
 */
async function storedHistory(sessionId: string): Promise<StoredHistory> {
  const openTurns = new Set<string>();
  const knownTurnStarts = new Set<string>();
  const knownTurnEnds = new Set<string>();
  let lastTurnEndedAt: number | null = null;
  let lastTurnStartedAt: number | null = null;
  let activeTurnId: string | null = null;
  let activeTurnStartedAt: number | null = null;
  const turnStarts = new Map<string, number>();
  const pageTools = new Map<string, ProgressRecord>();
  try {
    const events = await readRecentEvents(sessionId, 4096, {
      kinds: ['turn_start', 'turn_end', 'page_tool'],
      maxBytes: 2 * 1024 * 1024
    });
    // Presentation groups a turn's starts before its end. Lifecycle replay must
    // instead retain an app-authored reopen that was committed after that end.
    for (const event of events.sort((a, b) => a.seq - b.seq)) {
      if (event.kind === 'turn_start') {
        if (event.turnId) {
          knownTurnStarts.add(event.turnId);
          knownTurnEnds.delete(event.turnId);
          openTurns.add(event.turnId);
          turnStarts.set(event.turnId, event.time);
          // Match live recording: each committed start replaces the current generation.
          // An older turn missing its end remains forensic history; it must not become
          // active again after a later turn completes and the user closes/revisits the chat.
          activeTurnId = event.turnId;
          activeTurnStartedAt = event.time;
        }
      } else if (event.kind === 'turn_end') {
        if (event.turnId) {
          knownTurnEnds.add(event.turnId);
          openTurns.delete(event.turnId);
          if (activeTurnId === event.turnId) {
            activeTurnId = null;
            activeTurnStartedAt = null;
          }
        }
        if (lastTurnEndedAt === null || event.time >= lastTurnEndedAt) {
          lastTurnEndedAt = event.time;
          lastTurnStartedAt = event.turnId ? turnStarts.get(event.turnId) ?? null : null;
        }
      } else if (event.kind === 'page_tool' && event.messageId) {
        const held = pageTools.get(pageToolKey(event.messageId));
        if (!held) {
          pageTools.set(pageToolKey(event.messageId), {
            seq: event.origin ?? event.seq,
            time: event.time,
            updatedAt: event.time,
            text: event.label,
            contentSeq: event.contentSeq,
            ...(event.turnId ? { turnId: event.turnId } : {})
          });
        } else {
          held.updatedAt = Math.max(held.updatedAt, event.time);
          held.text = event.label;
          if (!held.turnId && event.turnId) held.turnId = event.turnId;
        }
      }
    }
  } catch (err) {
    logWarn(`could not read stored session history: ${(err as Error).message}`);
  }
  return { openTurns, knownTurnStarts, knownTurnEnds, lastTurnStartedAt, activeTurnId, activeTurnStartedAt, pageTools };
}

async function ensureUnattributedSession(): Promise<string | null> {
  if (!recordingEnabled()) return null;
  if (unattributedSessionId) return unattributedSessionId;
  if (unattributedInitialization) return unattributedInitialization;
  const initializing = (async () => {
    const summary = await createSession({ title: UNATTRIBUTED_SESSION_TITLE });
    await appendEvent(summary.id, {
      time: Date.now(), source: 'app', kind: 'session_start', conversationId: null, title: summary.title
    });
    unattributedSessionId = summary.id;
    lastActiveSessionId = summary.id;
    notifyChanged(summary.id);
    return summary.id;
  })();
  unattributedInitialization = initializing;
  try {
    return await initializing;
  } finally {
    if (unattributedInitialization === initializing) unattributedInitialization = null;
  }
}

/** The session the UI opens by default: whatever was written to most recently. */
export function activeSessionId(): string | null {
  return lastActiveSessionId;
}

/** The live recorded session owned by one concrete ChatGPT conversation. */
export function sessionIdForConversation(conversationId: string | null): string | null {
  if (!conversationId) return null;
  return conversations.get(conversationId)?.sessionId ?? null;
}

/**
 * `activeTurnId` is the generation id of the turn this conversation currently has open, or
 * null. It exists so a reloaded content script can adopt the turn it is standing in the
 * middle of instead of minting a second one.
 *
 * The extension's turn ids are `g-<run>-<epoch>-<n>`, where `<run>` is a namespace random
 * per *document*. That is what makes them unique, and it is also why a reload cannot
 * reconstruct one: the old document's namespace died with it. So the new document sees a
 * stop button, believes it is watching a turn nobody has reported, and opens another —
 * splitting one assistant run across two local lifecycle generations. This app holds the
 * durable half of that lifecycle identity, so this is where it has to come from.
 */
export function liveConversations(): Array<{
  conversationId: string;
  sessionId: string;
  generating: boolean;
  activeTurnId: string | null;
  /** When the active turn was opened (its durable turn_start time); null while none is. */
  activeTurnStartedAt: number | null;
  /**
   * How many turns of this chat have finished. Only ever goes up, for the life of the entry.
   *
   * `knownTurnEnds` is the recorder's idempotency set for turn ends, so its size is already an
   * exact count of them - including the ends recovered from a final assistant message after a
   * page reload. It answers the one question a turn id cannot: whether the turn that was live a
   * moment ago is the turn that is live now. A reload mints a fresh local id for a generation
   * that never ended, so id inequality means "or the page came back", while this counter moves
   * only when a turn is actually over.
   */
  endedTurns: number;
  /** Newest durable turn verdict; null when this chat has never reported an end. */
  lastTurnOutcome: TurnOutcome | null;
}> {
  return [...conversations.values()].map((entry) => ({
    conversationId: entry.conversationId,
    sessionId: entry.sessionId,
    generating: entry.turnStartedAt !== null,
    activeTurnId: entry.turnStartedAt !== null ? entry.turnId : null,
    activeTurnStartedAt: entry.turnStartedAt,
    endedTurns: entry.knownTurnEnds.size,
    lastTurnOutcome: entry.lastTurnOutcome
  }));
}

/**
 * Shortens the evidence waits for the test suite, and only for it.
 *
 * These windows exist because a real browser reports a request id up to several seconds
 * after the connector already answered. The suite has no browser: it hands the recorder its
 * evidence in the same process, microseconds later, or deliberately never. So every test
 * that asserts "this ends up unattributed" paid the full twenty seconds to prove a
 * negative, and a handful of them dominated the whole run.
 *
 * Never set outside the test runner, so production keeps the measured windows. The value is
 * also clamped to the production one, so this can only ever make a wait shorter.
 */
export function evidenceWindow(production: number): number {
  const raw = process.env.CLF_EVIDENCE_MS;
  if (raw === undefined) return production;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? Math.min(parsed, production) : production;
}

/**
 * How long a completed MCP call may wait for its exact page-side request id observation.
 *
 * This wait is request-specific: only the identical normalized x-request-id can satisfy it.
 * Chrome-off or missing evidence ends in Unattributed activity rather than a tool, time or
 * generation guess.
 *
 * Exported because it is also the depth to which *enforcement* has to resolve identity. Any
 * rule that refuses a call by conversation — the user's chat block — must not settle for less
 * evidence than the timeline the user is looking at will settle for, or the app ends up showing
 * a call attributed to a chat whose calls it claims to be refusing. See kernel.ts.
 */
export const REQUEST_ID_GRACE_MS = evidenceWindow(20_000);

/**
 * Late exact request-id evidence can arrive after a call already fell into Unattributed.
 *
 * Correlation is deliberately durable and request-specific, so once that evidence exists
 * there is no reason to leave the old call stranded until the next app restart. Coalesce a
 * burst of page evidence into one deterministic repair pass. This never uses timestamps,
 * active tabs, tool names or turn position: `repairDeterministicAttribution()` moves only
 * calls carrying the exact request id whose owner the page has proved.
 */
let attributionRepairTimer: NodeJS.Timeout | null = null;
let attributionRepairRequested = false;
let fullAttributionRepair = false;
/** One delayed storage retry per page-evidence/startup trigger, using the same timer. */
let attributionRepairRetryUsed = false;
const repairRequestIds = new Set<string>();
// Derived negative-read cache only: exact ownership still comes from correlation.ts.
const repairBuckets = new Map<string, { toolCalls: number; updatedAt: number; requestIds: Set<string> }>();
/**
 * Chats whose provisional calls the last repair pass read and found without proof, by the revision it read. A call
 * that never gets proof stays provisional for good, and every later page-evidence trigger rescanned the chat's whole
 * journal for it (20 such chats of 113 MB: 133 MB read per pass). A pass triggered by other request ids skips a chat
 * whose revision is unchanged and whose unproved ids it does not name.
 */
const provisionalScans = new Map<string, { revision: string; requestIds: Set<string>; skipLogged?: boolean }>();
const MAX_REPAIR_BUCKETS = 128;
const MAX_REPAIR_REQUEST_IDS = 50_000;
let attributionRepairChain: Promise<void> = Promise.resolve();

/** Relocation and process completion must revise the same current call snapshot in order. */
function serializeAttributionMutation<T>(run: () => Promise<T>): Promise<T> {
  const work = attributionRepairChain.then(run);
  attributionRepairChain = work.then(() => undefined, () => undefined);
  return work;
}

function startAttributionRepair(): void {
  if (!attributionRepairRequested) return;
  attributionRepairRequested = false;
  const affected = fullAttributionRepair ? undefined : new Set(repairRequestIds);
  fullAttributionRepair = false;
  repairRequestIds.clear();
  void repairDeterministicAttribution(affected)
    .catch(err => {
      logWarn(`late request attribution repair failed: ${(err as Error).message}`);
      retryFailedAttributionRepair();
    })
    .then(() => { if (attributionRepairRequested && !attributionRepairTimer) startAttributionRepair(); });
}

/**
 * Queues the startup repair on the same serialized chain as late request-evidence repairs.
 * `flushRecorder()` waits this chain during shutdown, so maintenance can never escape the final
 * recorder/session flush just because startup deliberately did not block the first window on it.
 */
export function queueDeterministicAttributionRepair(): void {
  attributionRepairRetryUsed = false;
  attributionRepairRequested = true;
  fullAttributionRepair = true;
  if (attributionRepairTimer) {
    clearTimeout(attributionRepairTimer);
    attributionRepairTimer = null;
  }
  startAttributionRepair();
}

function scheduleAttributionRepair(requestId: string): void {
  if (attributionRepairRetryUsed && attributionRepairTimer) {
    clearTimeout(attributionRepairTimer);
    attributionRepairTimer = null;
  }
  attributionRepairRetryUsed = false;
  attributionRepairRequested = true;
  repairRequestIds.add(requestId);
  if (repairRequestIds.size > 50_000) { repairRequestIds.clear(); fullAttributionRepair = true; }
  if (attributionRepairTimer) return;
  attributionRepairTimer = setTimeout(() => {
    attributionRepairTimer = null;
    startAttributionRepair();
  }, 250);
  attributionRepairTimer.unref?.();
}

function retryFailedAttributionRepair(): void {
  if (attributionRepairRetryUsed) {
    logWarn('request attribution: automatic storage retry exhausted; pending calls await new evidence or startup');
    return;
  }
  attributionRepairRetryUsed = true;
  attributionRepairRequested = true;
  fullAttributionRepair = true;
  if (attributionRepairTimer) clearTimeout(attributionRepairTimer);
  logInfo('request attribution: storage repair failed; scheduling one retry in 1000ms using existing exact proof');
  attributionRepairTimer = setTimeout(() => {
    attributionRepairTimer = null;
    startAttributionRepair();
  }, 1000);
  attributionRepairTimer.unref?.();
}

// Native page proof already schedules repair in noteCallEvidence. Provider-session proof
// can arrive independently of page observations and must use that same repair owner.
onRequestCorrelation(owner => { if (owner.providerSessionAnchor) scheduleAttributionRepair(owner.requestId); });

/**
 * Feeds the one request-correlation registry.
 *
 * The outer conversation id comes from the tab URL. `fiberConversationId` comes from the
 * React tree that also supplied these request messages. When both exist and disagree, none
 * of the batch is ownership evidence: choosing either side would silently cross-attribute.
 *
 * Disagreement discards the batch and nothing else. A page whose URL and React tree disagree
 * is a page caught in the middle of something, which is the common case rather than the
 * corrupt one: a chat being switched, a model still mounted from the conversation before it,
 * a fresh chat whose client-side thread id is not yet the server's. Every one of those
 * resolves a moment later, so the batch is worth nothing as evidence and worth nothing as a
 * verdict either.
 */
function noteCallEvidence(
  conversationId: string,
  sessionId: string,
  fiberConversationId: string | null | undefined,
  calls: readonly PageCallEvidence[],
  at: number,
  turnId?: string
): boolean {
  if (fiberConversationId && fiberConversationId !== conversationId) {
    // Name the discarded ids. Without them this line says a batch was dropped but not
    // *which* calls it cost, so a chat whose every call lands in Unattributed activity
    // reads identically in the log to one that lost a single stale sighting — and the
    // 2026-08-21 outage, where this branch swallowed an entire conversation's evidence
    // because the page turn id was absent, was invisible here for exactly that reason.
    const dropped = calls.map((call) => call.requestId).filter((id): id is string => !!id);
    logWarn(
      `request attribution: ignoring ${calls.length} sighting(s) — URL conversation ${conversationId} disagrees ` +
        `with Fiber conversation ${fiberConversationId}. Later agreeing evidence can still prove these calls.` +
        (dropped.length > 0 ? ` Discarded request ids: ${dropped.join(', ')}.` : '')
    );
    return false;
  }
  const observedAt = Math.min(at, Date.now());
  const evidencedCalls = calls.filter((call): call is PageCallEvidence & { requestId: string } => !!call.requestId);
  // One ChatGPT workflow request id can legitimately cover dozens of connector calls, so read
  // the owners once up front and report a refusal once per id rather than once per call.
  const priorOwners = new Map(
    evidencedCalls.map((call) => [call.requestId, requestCorrelation(call.requestId)?.conversationId ?? null] as const)
  );
  const results = observeRequestCorrelations(
    evidencedCalls.map((call) => ({
      requestId: call.requestId,
      conversationId,
      sessionId,
      messageId: call.messageId,
      tool: call.tool,
      observedAt
    }))
  );
  const refusals = new Set<string>();
  let stored = false;
  for (const [index, call] of evidencedCalls.entries()) {
    const result = results[index]!;
    if (result === 'refused') {
      // A note, not a problem. Nothing is lost when a claim is refused - the calls under this id
      // go on reaching the conversation that proved it - so this must not join the count of
      // things wrong with the run. It was a warning while a contradiction destroyed the owner,
      // which was a real fault and was worth shouting about.
      if (!refusals.has(call.requestId)) {
        refusals.add(call.requestId);
        logInfo(
          `request attribution: ${call.requestId} stays with conversation ${priorOwners.get(call.requestId)}` +
            `; conversation ${conversationId} claimed it too and was refused`
        );
      }
    } else if (result === 'stored') {
      stored = true;
      const createAt = typeof call.createTime === 'number' && Number.isFinite(call.createTime)
        ? (call.createTime > 1e12 ? call.createTime : call.createTime * 1000)
        : undefined;
      const live = conversations.get(conversationId);
      if (live && (turnId || live.turnStartedAt === null || createAt === undefined ||
          (live.turnQuestionAt !== undefined && createAt >= live.turnQuestionAt))) {
        live.pageRequest = {
          requestId: call.requestId,
          at: observedAt,
          ...(createAt !== undefined ? { createAt } : {}),
          ...(turnId ? { turnId } : {})
        };
      }
      logInfo(`request attribution: ${call.requestId} -> conversation ${conversationId}`);
      noteRouteRequestSighted(call.requestId, conversationId, observedAt, createAt ?? null);
      scheduleAttributionRepair(call.requestId);
    } else if (result === 'same' && turnId) {
      const createAt = typeof call.createTime === 'number' && Number.isFinite(call.createTime)
        ? (call.createTime > 1e12 ? call.createTime : call.createTime * 1000)
        : undefined;
      const live = conversations.get(conversationId);
      if (live && (!live.turnId || live.turnId === turnId)) {
        live.pageRequest = {
          requestId: call.requestId,
          at: observedAt,
          ...(createAt !== undefined ? { createAt } : {}),
          turnId
        };
      }
    }
  }
  return stored;
}

export function freshCallOrigin(tool: string, after: number, requestId: string | null = null): string | null {
  void tool;
  void after;
  return requestCorrelation(requestId)?.conversationId ?? null;
}

export async function awaitFreshCallOrigin(
  tool: string,
  after: number,
  within: number,
  options: { exact?: boolean; requestId?: string | null } = {}
): Promise<string | null> {
  void tool;
  void after;
  void options.exact;
  const correlation = await awaitRequestCorrelation(options.requestId ?? null, within);
  return correlation?.conversationId ?? null;
}

/**
 * Repairs every call in an old Unattributed bucket whose deterministic owner is now known.
 *
 * 1.8.1 could forget a previously-proved request id after ten minutes. A historical bucket can
 * also contain several workflows because all unknown work shared one global sink. Repair is
 * therefore per exact request id, not all-or-nothing: calls with a proven owner move to that
 * conversation, while calls that still have no proof remain in Unattributed activity. Several
 * proven owners in one bucket are split correctly; no tool name, clock or active-tab guess is
 * ever involved.
 *
 * Calls keep their original callId, so a crash after copying some rows but before rewriting the
 * old bucket is idempotent on the next launch. Assets are copied before any history is removed.
 */
export function repairDeterministicAttribution(affected?: ReadonlySet<string>): Promise<{ sessions: number; calls: number }> {
  return serializeAttributionMutation(() => repairAttributionNow(affected));
}

async function repairAttributionNow(affected?: ReadonlySet<string>): Promise<{ sessions: number; calls: number }> {
  if (!recordingEnabled()) return { sessions: 0, calls: 0 };
  let repairedSessions = 0;
  let repairedCalls = 0;
  /** The rewritten source and every target session gained or lost transcript rows. */
  const changed = new Set<string>();
  let storageFailed = false;

  for (const summary of await indexedSessions()) try {
    if ((summary.provisionalToolCalls ?? 0) > 0 || (summary.providerSessionToolCalls ?? 0) > 0) {
      const revision = `${summary.toolCalls}:${summary.updatedAt}:${summary.provisionalToolCalls ?? 0}:${summary.providerSessionToolCalls ?? 0}`;
      const scanned = provisionalScans.get(summary.id);
      if (affected && scanned?.revision === revision && ![...affected].some(id => scanned.requestIds.has(id))) {
        if (!scanned.skipLogged) {
          scanned.skipLogged = true;
          logInfo(`request attribution: not rereading ${summary.id} for its provisional call(s): unchanged since the last pass and none of its request ids has new evidence`);
        }
      } else {
      provisionalScans.delete(summary.id);
      const events = await readEvents(summary.id, { kinds: ['tool_call'] });
      let repaired = 0;
      // Whether nothing here still needs another look, and the ids of the provisional calls that were read.
      let unproved = true;
      const unprovedIds = new Set<string>();
      for (const event of events) {
        if (event.kind !== 'tool_call' || event.call.attributionMethod !== 'generation' && !event.call.providerSessionAnchor || !event.call.requestId) continue;
        try {
          // Every id counts, proved or not: new evidence for any of them is a reason to look again.
          unprovedIds.add(event.call.requestId);
          const proof = requestCorrelation(event.call.requestId);
          if (!proof) continue;
          if (!await getSession(proof.sessionId)) { unproved = false; continue; }
          if (event.call.providerSessionAnchor && proof.providerSessionAnchor === event.call.providerSessionAnchor &&
            proof.sessionId === summary.id && proof.conversationId === event.call.conversationId) continue;
          const same = proof.sessionId === summary.id;
          const corrected = { ...event, call: { ...event.call, conversationId: proof.conversationId,
            attribution: 'request_id' as const, attributionMethod: 'request_id' as const } };
          if (proof.providerSessionAnchor) corrected.call.providerSessionAnchor = proof.providerSessionAnchor;
          else delete corrected.call.providerSessionAnchor;
          // A provisional turn cannot establish an exact turn in a different conversation.
          if (!same || proof.conversationId !== event.call.conversationId) delete corrected.turnId;
          if (!same) {
            // Logical positions belong to the source session; the destination assigns its own.
            delete corrected.origin;
            const assets = new Map<string, string>();
            for (const value of [event.call.args, event.call.result]) if (value.assetId) assets.set(value.assetId, 'text/plain');
            for (const change of event.call.changes ?? []) if (change.reviewAssetId) assets.set(change.reviewAssetId, 'text/plain');
            for (const asset of event.call.assets ?? []) assets.set(asset.id, asset.mimeType);
            let complete = true;
            for (const [id, mime] of assets) {
              const bytes = await readAsset(summary.id, id, undefined, { throwOnReadError: true });
              if (!bytes) { complete = false; break; }
              await writeAsset(proof.sessionId, bytes, mime);
            }
            if (!complete) {
              logInfo(`request attribution: skipped provisional repair for call ${event.call.callId}, request ${event.call.requestId}; source asset is missing`);
              // Not "without proof": this call has proof and must be retried by the next pass, so the chat is not cached.
              unproved = false;
              continue;
            }
            const existing = await readEvents(proof.sessionId, { kinds: ['tool_call'] });
            if (!existing.some(row => row.kind === 'tool_call' && row.call.callId === event.call.callId)) {
              const { seq: _seq, ...copy } = corrected;
              await (copy.call.process || copy.call.providerSessionAnchor ? recordProcessCall : appendEvent)(proof.sessionId, copy);
              changed.add(proof.sessionId);
            }
          }
          const { seq: _seq, ...replacement } = corrected;
          await reviseProvisionalCall(summary.id, event.call.callId, same ? replacement : null);
          changed.add(summary.id); changed.add(proof.sessionId);
          repairedCalls++; repaired++;
        } catch (err) {
          storageFailed = true;
          logWarn(`request attribution: provisional repair failed for call ${event.call.callId}, request ${event.call.requestId}; left pending for retry: ${(err as Error).message}`);
        }
      }
      if (repaired) { repairedSessions++; logInfo(`request attribution: corrected ${repaired} provisional call(s) with exact request proof`); }
      else if (unproved && !storageFailed && unprovedIds.size <= MAX_REPAIR_REQUEST_IDS) {
        let kept = unprovedIds.size;
        for (const scan of provisionalScans.values()) kept += scan.requestIds.size;
        while (provisionalScans.size > 0 && (provisionalScans.size >= MAX_REPAIR_BUCKETS || kept > MAX_REPAIR_REQUEST_IDS)) {
          const oldest = provisionalScans.keys().next().value!;
          kept -= provisionalScans.get(oldest)!.requestIds.size;
          provisionalScans.delete(oldest);
        }
        provisionalScans.set(summary.id, { revision, requestIds: unprovedIds });
      }
      }
    }
    if (!isUnattributedSession(summary)) continue;
    const cached = repairBuckets.get(summary.id);
    if (affected && cached?.toolCalls === summary.toolCalls && cached.updatedAt === summary.updatedAt &&
        ![...affected].some((id) => cached.requestIds.has(id))) continue;
    const events = await readEvents(summary.id);
    const scannedThroughSeq = events.reduce((highest, event) => Math.max(highest, event.seq), 0);
    const tools = events.filter(
      (event): event is Extract<SessionEvent, { kind: 'tool_call' }> => event.kind === 'tool_call'
    );
    const requestIds = new Set<string>();
    for (const event of tools) {
      if (event.call.requestId) requestIds.add(event.call.requestId);
      if (requestIds.size > MAX_REPAIR_REQUEST_IDS) break;
    }
    repairBuckets.delete(summary.id);
    if (requestIds.size <= MAX_REPAIR_REQUEST_IDS) {
      let total = requestIds.size;
      for (const bucket of repairBuckets.values()) total += bucket.requestIds.size;
      while (repairBuckets.size >= MAX_REPAIR_BUCKETS || total > MAX_REPAIR_REQUEST_IDS) {
        const oldest = repairBuckets.keys().next().value!;
        total -= repairBuckets.get(oldest)!.requestIds.size;
        repairBuckets.delete(oldest);
      }
      repairBuckets.set(summary.id, { toolCalls: summary.toolCalls, updatedAt: summary.updatedAt, requestIds });
    }
    if (tools.length === 0) continue;
    if (events.some((event) => event.kind !== 'session_start' && event.kind !== 'tool_call')) continue;

    const owned = new Map<
      string,
      Array<{ event: Extract<SessionEvent, { kind: 'tool_call' }>; conversationId: string }>
    >();
    const unknown: Extract<SessionEvent, { kind: 'tool_call' }>[] = [];
    for (const event of tools) {
      // A superseded request is already fully attributed and deliberately isolated here.
      // Replaying the same correlation must never turn retired execution into live history.
      if (event.call.attributionMethod === 'superseded' || event.call.attribution === 'superseded') {
        unknown.push(event);
        continue;
      }
      const requestId = event.call.requestId;
      const correlation = requestId ? requestCorrelation(requestId) : null;
      if (!correlation) {
        unknown.push(event);
        continue;
      }
      const group = owned.get(correlation.sessionId);
      const placed = { event, conversationId: correlation.conversationId };
      if (group) group.push(placed);
      else owned.set(correlation.sessionId, [placed]);
    }
    if (owned.size === 0) continue;

    // Resolve all destinations and pre-copy every referenced file before appending anything.
    // If one source asset is gone, leave the bucket untouched rather than making history less
    // complete merely to clean up its presentation.
    const destinations = new Map<string, string>();
    let assetsComplete = true;
    try {
      for (const [targetSessionId, group] of owned) {
        const target = await getSession(targetSessionId);
        if (!target || targetSessionId === summary.id) {
          assetsComplete = false;
          break;
        }
        destinations.set(targetSessionId, targetSessionId);

        const assets = new Map<string, string>();
        for (const { event } of group) {
          if (event.call.args.assetId) assets.set(event.call.args.assetId, 'text/plain');
          if (event.call.result.assetId) assets.set(event.call.result.assetId, 'text/plain');
          for (const change of event.call.changes ?? []) if (change.reviewAssetId) assets.set(change.reviewAssetId, 'text/plain');
          for (const asset of event.call.assets ?? []) assets.set(asset.id, asset.mimeType);
        }
        for (const [assetId, mimeType] of assets) {
          const data = await readAsset(summary.id, assetId, undefined, { throwOnReadError: true });
          if (!data) {
            assetsComplete = false;
            break;
          }
          await writeAsset(targetSessionId, data, mimeType);
        }
        if (!assetsComplete) break;
      }
    } catch (err) {
      assetsComplete = false;
      storageFailed = true;
      logWarn(`could not repair unattributed session ${summary.id}: ${(err as Error).message}`);
    }
    if (!assetsComplete) continue;

    let firstTargetSessionId: string | null = null;
    try {
      for (const [sessionKey, group] of owned) {
        const targetSessionId = destinations.get(sessionKey)!;
        firstTargetSessionId ??= targetSessionId;
        const existingCallIds = new Set(
          (await readEvents(targetSessionId, { kinds: ['tool_call'] }))
            .filter((event): event is Extract<SessionEvent, { kind: 'tool_call' }> => event.kind === 'tool_call')
            .map((event) => event.call.callId)
        );
        for (const { event, conversationId } of group) {
          if (existingCallIds.has(event.call.callId)) continue;
          const providerAnchor = event.call.requestId ? requestCorrelation(event.call.requestId)?.providerSessionAnchor : undefined;
          await (providerAnchor ? recordProcessCall : appendEvent)(targetSessionId, {
            time: event.time,
            source: 'mcp',
            kind: 'tool_call',
            call: {
              ...event.call,
              attribution: 'request_id',
              conversationId,
              attributionMethod: 'request_id',
              ...(providerAnchor ? { providerSessionAnchor: providerAnchor } : {})
            },
            ...(event.agent ? { agent: event.agent } : {}),
            ...(event.turnId ? { turnId: event.turnId } : {})
          });
          changed.add(targetSessionId);
          existingCallIds.add(event.call.callId);
          repairedCalls += 1;
        }
      }
    } catch (err) {
      // Keep the source intact; a later trigger retries copied UUIDs without duplicating them.
      storageFailed = true;
      repairBuckets.delete(summary.id);
      logWarn(`could not repair unattributed session ${summary.id}; destination read or append failed: ${(err as Error).message}`);
      continue;
    }

    let repaired: { retained: number; deleted: boolean };
    try {
      repaired = await rewriteUnattributedToolCalls(summary.id, unknown, scannedThroughSeq, summary.id !== unattributedSessionId);
    } finally {
      // Concurrent arrivals can replace removed rows with the same count and max timestamp.
      // The old negative-read cache cannot describe the rewritten bucket, even after an
      // uncertain filesystem failure; its next lookup must rebuild from the authoritative log.
      repairBuckets.delete(summary.id);
    }
    if (repaired.retained === 0 && lastActiveSessionId === summary.id) lastActiveSessionId = firstTargetSessionId;
    if (!repaired.deleted && unattributedSessionId === null) unattributedSessionId = summary.id;
    repairedSessions += 1;
    changed.add(summary.id);
    for (const id of destinations.values()) changed.add(id);
    logInfo(
      `repaired ${tools.length - unknown.length} deterministically attributed call(s) from session ${summary.id}; ` +
        `${repaired.retained} remain unknown`
    );
  } catch (err) {
    // An unreadable source/checkpoint must not block other sessions or their notifications.
    storageFailed = true;
    repairBuckets.delete(summary.id);
    logWarn(`request attribution: repair failed for source session ${summary.id}; left pending for retry: ${(err as Error).message}`);
  }

  if (changed.size > 0) notifyChanged(...changed);
  if (storageFailed) retryFailedAttributionRepair();
  return { sessions: repairedSessions, calls: repairedCalls };
}

// ---------------------------------------------------------------- helpers

/**
 * Stores text for one event: bounded inline, complete in an asset when it overflows.
 *
 * `truncated` means "not all of it is on this line", never "the rest is gone" — the
 * whole redacted original goes next to the log and its id travels in the event, so the
 * exact arguments of an edit or the exact output of a build stay recoverable. The one
 * case where material really is lost is text beyond even the overflow limit, and then
 * the inline note says exactly that instead of implying a complete record.
 */
async function storeText(
  sessionId: string,
  text: string,
  cap: number,
  owner?: RecordedTextOwner
): Promise<StoredText> {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (value.length <= cap) return { text: value, truncated: false, chars: value.length };
  const { assetId, retired } = await writeRecordedOverflowText(sessionId, value, owner);
  const note = retired
    ? `\n…[${value.length - cap} more characters removed to free storage]`
    : assetId
      ? `\n…[${value.length - cap} more characters stored in full as ${assetId}]`
      : `\n…[${value.length - cap} more characters were too large to store and are lost]`;
  return {
    text: `${value.slice(0, cap)}${note}`,
    truncated: true,
    chars: value.length,
    ...(assetId ? { assetId } : {})
  };
}

/**
 * Fields that must never reach disk, whatever tool they arrive on.
 *
 * Nothing in the multi-agent surface carries a credential any more — an agent *is* the
 * conversation it runs in, and that id is recorded on purpose — so this is now a guard
 * against a field named like a secret arriving on some other tool, rather than a rule about
 * agent identity. Writing one into events.jsonl would publish it to session_history, to the
 * Activity feed the extension is sent, and to anything built from the raw log.
 */
const CREDENTIAL_FIELDS = new Set(['secret']);

/**
 * Removes the argument values that must never be written to disk.
 *
 * Environment overrides can carry credentials, a base64 blob is megabytes of noise,
 * and clipboard text is the one input the user may not have meant to hand over.
 * Everything else is stored verbatim: the point of the record is exact recovery.
 */
function redactArgs(tool: string, args: unknown): unknown {
  if (!args || typeof args !== 'object') return args;
  const copy: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  // Native file values carry download credentials, not reproducible tool input.
  // Keep the destination and result for recovery without persisting the URL or file token.
  if (tool === 'download_artifact' && Object.hasOwn(copy, 'file')) copy['file'] = '<native file credentials not stored>';
  if (copy['env'] && typeof copy['env'] === 'object') {
    copy['env'] = Object.fromEntries(Object.keys(copy['env'] as object).map((key) => [key, '***']));
  }
  if (typeof copy['dataBase64'] === 'string') {
    copy['dataBase64'] = `<${(copy['dataBase64'] as string).length} base64 characters not stored>`;
  }
  if (tool === 'write_clipboard' && typeof copy['text'] === 'string') {
    copy['text'] = `<${copy['text'].length} characters not stored>`;
  }
  // Clipboard text arrives inside computer's action list, so the redaction follows the
  // action rather than the tool name: the text the user copied is theirs, and one of these
  // steps buried in a batch of clicks must not be the thing that writes it to disk.
  if (tool === 'computer' && Array.isArray(copy['actions'])) {
    copy['actions'] = (copy['actions'] as unknown[]).map((action) => {
      if (!action || typeof action !== 'object') return action;
      const step = action as Record<string, unknown>;
      if (step['type'] !== 'write_clipboard' || typeof step['text'] !== 'string') return action;
      return { ...step, text: `<${(step['text'] as string).length} characters not stored>` };
    });
  }
  for (const field of Object.keys(copy)) {
    if (CREDENTIAL_FIELDS.has(field)) copy[field] = '<removed>';
  }
  return copy;
}

function redactResult(tool: string, text: string): string {
  text = redactCredentialText(text);
  if (tool === 'read_clipboard') return '<clipboard text not stored>';
  // The other half of the clipboard rule: what was read comes back as its own line in
  // computer's reply, and only that line is dropped, so the rest of the result — which
  // actions ran, where the pointer ended up — still says what happened.
  if (tool === 'computer' && text.includes('Clipboard read ')) {
    return text
      .split('\n')
      .map((line) =>
        line.startsWith('Clipboard read ')
          ? `${line.slice(0, line.indexOf(':') + 1)} <clipboard text not stored>`
          : line
      )
      .join('\n');
  }
  return text;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? null, null, 0) ?? 'null';
  } catch {
    return '"<arguments could not be serialised>"';
  }
}

// -------------------------------------------------------------- tool calls

export interface ToolContentPart {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ToolCallInput {
  /** Provenance captured at admission, retained if native proof changes during execution. */
  providerSessionAnchor?: string;
  /** Captured before the handler. Presentation only; never binds caller or agent identity. */
  recordingContext?: RecordingContext | null;
  /** Proven by dispatcher nesting, never inferred from request ids or timing. */
  nested?: boolean;
  tool: string;
  args: unknown;
  content: readonly ToolContentPart[];
  /** External MCP responses can carry structured results and resource blocks alongside text. */
  protocolResult?: unknown;
  outcome: ToolOutcome;
  durationMs: number;
  startedAt: number;
  evidence?: CallEvidence;
  agent?: string | null;
  /** Agent to bind to this call's conversation once it is identified. See CallContext. */
  bind?: string | null;
  /**
   * ChatGPT's id for the HTTP request that carried this call, when it sent one.
   *
   * The page's evidence for the same call carries the same id, so this places the call in
   * the conversation that issued it outright — including when two workers call one tool at
   * the same instant, which no window or ordering rule can separate. See inbound.ts.
   */
  requestId?: string | null;
  /** Exact conversation already proven for this request by the dispatcher, when available. */
  conversationId?: string | null;
  /** Durable local session principal carried by the exact request correlation, when available. */
  sessionId?: string | null;
  /** A successful worker finish report is a hard activity boundary, not fresh work. */
  endsActivity?: boolean;
}

/** A workflow orders its calls before identity resolves; a session orders their storage.
 * Neither queue can make an unrelated proven chat wait for browser evidence. */
const requestRecordings = new Map<string, Promise<void>>();
const sessionRecordings = new Map<string, Promise<void>>();
const pendingRecordings = new Set<Promise<unknown>>();

/** A process-local witness, never a provider identity or a durable request correlation. */
export interface RecordingContext {
  conversationId: string;
  sessionId: string;
  turnId: string;
  lineage: RecordingLineage;
  cohort: Array<{ live: LiveConversation; lineage?: RecordingLineage }>;
}

interface RecordingLineage {
  turnId: string;
  continuing?: true;
  /** One evidenced continuous response, independent of when tools first run or change ID. */
  anchor?: RecordingContext;
}

/** #1752: ChatGPT can hide a tool workflow's id even from its response stream.
 * Capture the only observed response before work starts, anchored by fresh exact page proof
 * at its origin. Other chats, restored history and headerless/local clients cannot
 * manufacture this context. The caller still needs exact proof for workspace/inbox access. */
export function captureRecordingContext(startedAt: number): RecordingContext | null {
  if (!getConfig().multiAgent.allowUnattributedCalls || getConfig().multiAgent.strictChatAllowlist) return null;
  const active = [...conversations.values()].filter(live => live.turnId && live.turnStartedAt !== null);
  if (active.length !== 1) return null;
  const live = active[0]!;
  if (isChatBlocked(live.conversationId) || live.turnStartedAt! > startedAt) return null;
  const previous = live.recordingLineage?.anchor;
  if (previous) {
    // A steering message can precede the very first tool and ChatGPT can change its
    // workflow ID. The explicit response lineage, not a prior tool call, owns placement.
    return recordingContextCurrent(previous) ? { ...previous, turnId: live.turnId! } : null;
  }
  const page = live.pageRequest;
  if (!page || (page.turnId ? page.turnId !== live.turnId : page.at < live.turnStartedAt! ||
      (page.createAt !== undefined && (live.turnQuestionAt === undefined || page.createAt < live.turnQuestionAt))) ||
      page.at > startedAt || requestCorrelation(page.requestId)?.sessionId !== live.sessionId) return null;
  const lineage = live.recordingLineage ??= { turnId: live.turnId! };
  const context = { conversationId: live.conversationId, sessionId: live.sessionId, turnId: live.turnId!, lineage,
    cohort: [...conversations.values()].map(live => ({ live, lineage: live.recordingLineage })) };
  lineage.anchor = context;
  logInfo(`request attribution: anchored recording context in ${live.conversationId}; page-proven continuous response`);
  return context;
}

export function recordingContextCurrent(context: RecordingContext | null | undefined): boolean {
  if (!context || !getConfig().multiAgent.allowUnattributedCalls || getConfig().multiAgent.strictChatAllowlist ||
      isChatBlocked(context.conversationId) || context.cohort.length !== conversations.size) return false;
  const owner = conversations.get(context.conversationId);
  return context.cohort.every(({ live, lineage }) => conversations.get(live.conversationId) === live && live.recordingLineage === lineage) &&
    owner?.recordingLineage === context.lineage && (owner.turnId === context.lineage.turnId ||
      (owner.turnId === null && owner.lastTurnOutcome === 'completed' && owner.endedTurn?.turnId === context.lineage.turnId));
}

function serializeRecording<T>(queues: Map<string, Promise<void>>, key: string, run: () => Promise<T>): Promise<T> {
  const work = (queues.get(key) ?? Promise.resolve()).then(run);
  const settled = work.then(() => undefined, () => undefined);
  queues.set(key, settled);
  void settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
  return work;
}

/**
 * Records one MCP tool call.
 *
 * Never throws into the caller: a broken recorder must not break the connector, so a
 * storage failure is logged and the tool result is returned to ChatGPT regardless.
 *
 * The returned promise includes preparation and durable append. The dispatcher awaits it
 * for a proven caller. Unresolved identity can still need browser evidence, so that degraded
 * path releases the response and keeps this promise charged to its settling/shutdown barrier.
 *
 * Evidence windows open at admission. Calls from the same request keep their admission order,
 * and known sessions serialize preparation plus append. A late owner may append behind another
 * workflow already committed to that session: seq remains commit/cursor order, while the existing
 * turn-local chronology uses the original startedAt. Unknown identity must never reserve every
 * other session's writer merely to impose a global order that no individual chat needs.
 *
 * The unidentified path has a crash window: a call whose evidence has not
 * resolved yet exists only in memory, so a power loss inside those couple of seconds
 * loses it, where the old inline write would not have. Quitting flushes. That is the
 * whole of the tradeoff, and it is bounded by REQUEST_ID_GRACE_MS.
 */
export function recordToolCall(input: ToolCallInput): Promise<ToolCallRecord | null> {
  if (!recordingEnabled()) return Promise.resolve(null);
  let attributing: Promise<Target>;
  if (input.conversationId) {
    const live = conversations.get(input.conversationId);
    const correlation = input.requestId ? requestCorrelation(input.requestId) : null;
    const target: Target = {
      conversationId: input.conversationId,
      sessionId:
        input.sessionId ??
        (correlation?.conversationId === input.conversationId ? correlation.sessionId : null),
      attribution: 'request_id',
      turnId: live?.turnId ?? null
    };
    if (input.providerSessionAnchor) {
      target.conversationId = correlation?.conversationId ?? null;
      target.sessionId = correlation?.sessionId ?? null;
      target.attribution = correlation ? 'request_id' : 'unattributed';
      if (target.conversationId !== input.conversationId) target.turnId = null;
    }
    if (input.bind) bindAgentConversation(input.bind, input.conversationId);
    attributing = Promise.resolve(target);
  } else {
    // Open the evidence wait before entering this workflow's queue, so sequential calls never
    // restart its deadline. No other request or page state can satisfy this exact join.
    attributing = input.requestId
      ? awaitRequestCorrelation(input.requestId, REQUEST_ID_GRACE_MS).then((correlation) => {
          const conversationId = correlation?.conversationId ?? null;
          if (!conversationId && recordingContextCurrent(input.recordingContext)) {
            const context = input.recordingContext!;
            return { conversationId: context.conversationId, sessionId: context.sessionId,
              attribution: 'generation' as const, turnId: context.turnId };
          }
          // Say which request id gave up, not just that something did. `unattributed` is the
          // one outcome whose cause always lives in the browser half of the join, so the log
          // has to carry the id that the page never confirmed — it is the only handle anyone
          // has for matching this against what the extension believed it sent.
          if (!conversationId) {
            logWarn(
              `request attribution: no page evidence for ${input.requestId} within ` +
                `${REQUEST_ID_GRACE_MS}ms; filing ${input.tool} under Unattributed activity${requestTraceNote(input.requestId!)}`
            );
          }
          if (input.bind && conversationId) bindAgentConversation(input.bind, conversationId);
          return {
            conversationId,
            sessionId: correlation?.sessionId ?? null,
            attribution: conversationId ? ('request_id' as const) : ('unattributed' as const),
            turnId: conversationId ? conversations.get(conversationId)?.turnId ?? null : null
          };
        })
      : Promise.resolve<Target>({ conversationId: null, sessionId: null, attribution: 'unattributed', turnId: null });
  }
  const file = async (): Promise<ToolCallRecord | null> => {
    const target = await attributing;
    const owner = target.sessionId ?? (target.conversationId ? conversations.get(target.conversationId)?.sessionId : null);
    // Cold/historical owners use the existing targetSession authority, never a guessed chat.
    const sessionId = owner ?? await targetSession(target);
    if (!sessionId) return null;
    return serializeRecording(sessionRecordings, sessionId, () => fileToolCall(input, target));
  };
  const filed = (input.requestId ? serializeRecording(requestRecordings, input.requestId, file) : file())
    .catch((err: Error) => { logWarn(`session recorder could not admit a tool call: ${err.message}`); return null; });
  pendingRecordings.add(filed);
  void filed.then(() => pendingRecordings.delete(filed));
  return filed;
}

/** Waits for every queued tool call to be written. Called before the app quits. */
export async function flushRecorder(): Promise<void> {
  // Admission is synchronous even while a request is still waiting for its owner. Include work
  // admitted during a flush too; endpoint/bridge shutdown closes producers before this barrier.
  for (;;) {
    while (pendingRecordings.size) await Promise.all([...pendingRecordings]);
    if (attributionRepairTimer) {
      clearTimeout(attributionRepairTimer);
      attributionRepairTimer = null;
      startAttributionRepair();
    }
    const chain = attributionRepairChain;
    await chain.catch(() => undefined);
    // A just-resolved process promise can enqueue completion while this barrier yields.
    if (!pendingRecordings.size && !attributionRepairTimer && chain === attributionRepairChain) break;
  }
}

async function fileToolCall(input: ToolCallInput, target: Target): Promise<ToolCallRecord | null> {
  if (!recordingEnabled()) return null;
  try {
    // Exact request evidence proves who called; it does not keep a replaced frontend
    // executable. A remains part of the durable transcript after A -> B, but any *new* call
    // from A is an incident, not new history in B's live context. Preserve the proof on the
    // row while routing it to the one non-chat stream, and make that verdict terminal so the
    // ordinary late-correlation repair cannot put it back later.
    if (
      target.conversationId &&
      (await conversationAttachment(target.conversationId, target.sessionId)) === 'superseded'
    ) {
      target = { ...target, attribution: 'superseded', turnId: null };
    }
    const evidence = input.evidence ?? currentCall()?.evidence ?? emptyEvidence();
    const sessionId = await targetSession(target);
    if (!sessionId) return null;
    if (target.attribution === 'request_id' && target.conversationId && input.requestId) {
      const stored = await getSession(sessionId);
      const owner = recordedRequestTurn(stored?.requestTurns, input.requestId, target.conversationId);
      // The request keeps its recorded generation after completion, reload, and a
      // newer user turn. A current live turn is only used for a previously unseen request.
      // Preserve the second document's observation long enough for the store to
      // record their exact same-request relation. A later question/ended response
      // still cannot steal this request from its original owner.
      // The one exception is a request that continued past its turn's end (#1301): a call that
      // started after that end belongs to the live turn that began then.
      const continued = owner ? continuedRequestTurn(stored?.timelineTurns, owner.turnId, target.turnId, input.startedAt) : undefined;
      // And a late result of a call that started before the request continued keeps the turn
      // that was open when it started.
      const ownerStart = owner ? stored?.timelineTurns?.[responseTurnId(stored?.timelineTurns, owner.turnId)]?.time : undefined;
      const earlier = owner && ownerStart !== undefined && input.startedAt < ownerStart ? turnOpenAt(stored?.timelineTurns, input.startedAt) : undefined;
      if (earlier && owner && continuedRequestTurn(stored?.timelineTurns, earlier, owner.turnId, Number.MAX_SAFE_INTEGER) === responseTurnId(stored?.timelineTurns, owner.turnId)) {
        target = { ...target, turnId: earlier };
      } else if (!continued && owner !== undefined && !(owner && target.turnId &&
          overlappingRequestTurns(stored?.timelineTurns, owner.turnId, target.turnId, stored?.requestTurns, input.requestId))) {
        target = { ...target, turnId: owner?.turnId ?? null };
      }
    }
    // A proven request can outlive the swarm object and even the worker tab that issued it.
    // Request-id correlation still recovers the exact old conversation/session in that case,
    // but the live broker can no longer answer `agentForCaller()`. Worker origin is already
    // durable first-hand evidence: the bridge stamped it when this app opened and bound the
    // worker chat. Recover only that worker id, never a guessed prime/current agent.
    let eventAgent = input.agent ?? null;
    let callModel: Pick<ToolCallRecord, 'model' | 'reasoningEffort'> = {};
    if (target.conversationId) {
      const summary = await getSession(sessionId);
      const selection = summary?.selectedModel;
      const live = conversations.get(target.conversationId);
      // Selection evidence must precede this exact turn, not merely arrive before the
      // tool result is recorded. A user changing next-turn settings cannot reprice the
      // model still executing the old turn. Unknown/historical calls stay unattributed.
      if (selection?.conversationId === target.conversationId && live?.turnId === target.turnId &&
          live.turnStartedAt !== null && live.turnStartedAt !== undefined &&
          selection.observedAt <= live.turnStartedAt && selection.observedAt <= input.startedAt) {
        callModel = { model: selection.model, ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}) };
      }
      const origin = summary?.origin;
      if (target.attribution !== 'generation' && origin?.kind === 'worker' && origin.agentId && /^worker-\d+$/.test(origin.agentId)) {
        // Request/session ownership is older and stronger than whatever live broker role this
        // conversation may hold now. A stale request from worker-1 must stay worker-1 even if
        // the same ChatGPT conversation later participates in another run as prime.
        eventAgent = origin.agentId;
      }
    }

    const textParts = input.content.filter((part) => part.type === 'text').map((part) => part.text ?? '');
    // Scrub before summarisation too. A failed tool may put the first line of its
    // result into ActivitySummary.detail; scrubbing only in storeText would keep the
    // raw capability out of args/result while still leaking it through that summary to
    // events.jsonl, the renderer and the extension activity feed.
    const authoredResultText = redactResult(input.tool, textParts.join('\n'));
    const resultText = input.protocolResult === undefined ? authoredResultText : redactResult(input.tool, safeJson(input.protocolResult));
    const assets: AssetRef[] = [...evidence.assets];
    let missingImages = 0;
    const imageRecordingReasons = new Set<string>();
    for (const part of input.content) {
      if (part.type !== 'image') continue;
      try {
        assets.push(await storeImage(sessionId, part.data ?? '', part.mimeType ?? 'image/png'));
      } catch (err) {
        missingImages++;
        // Only fixed storage diagnostics may enter the transcript; arbitrary fs errors
        // can contain private paths. Recording failure never changes the MCP payload.
        const message = err instanceof Error ? err.message : '';
        const reason = message === GLOBAL_ASSET_QUOTA_EXCEEDED
          ? 'recording storage limit reached'
          : message === SESSION_ASSET_QUOTA_EXCEEDED
            ? 'chat recording limit reached (192 MiB)'
            : message === 'Session image exceeds the recording limit' ? 'recording image size limit' : 'recording write failed';
        imageRecordingReasons.add(reason);
        // The store reports being full once, as a state (#1406); other reasons keep their line.
        if (message !== GLOBAL_ASSET_QUOTA_EXCEEDED) logWarn(`session image not stored: ${reason}`);
      }
    }

    const summary: ActivitySummary = summarizeToolCall({
      tool: input.tool,
      args: input.args,
      evidence,
      outcome: input.outcome,
      durationMs: input.durationMs,
      resultHead: authoredResultText.split('\n', 1)[0] ?? ''
    });
    if (missingImages) {
      const notice = `${missingImages} image preview(s) not saved: ${[...imageRecordingReasons].join('; ')}. Image content remains in the tool response.`;
      summary.detail = summary.detail ? `${summary.detail} · ${notice}` : notice;
      if (summary.tone !== 'bad') summary.tone = 'warn';
    }

    // Review belongs to the exact applied operation, not HEAD or the file's later state.
    // Keep source out of the JSONL row and cap retained snapshots at the recorder owner.
    const changes = evidence.changes.map(change => ({ ...change }));
    if (input.outcome === 'ok') {
      let reviewBytes = 0;
      evidence.reviews.forEach((review, position) => {
        const change = changes[review.changeIndex];
        if (change) change.reviewUnavailable = position < MAX_REVIEW_FILES ? undefined : 'not-kept';
      });
      for (const review of evidence.reviews.slice(0, MAX_REVIEW_FILES)) {
        const change = changes[review.changeIndex];
        if (!change) continue;
        const bytes = Buffer.from(JSON.stringify({ before: review.before, after: review.after }), 'utf8');
        if (bytes.length > MAX_REVIEW_BYTES) { change.reviewUnavailable = 'too-large'; continue; }
        if (reviewBytes + bytes.length > MAX_REVIEW_CALL_BYTES) { change.reviewUnavailable = 'not-kept'; continue; }
        try {
          const asset = await writeAsset(sessionId, bytes, 'text/plain');
          change.reviewAssetId = asset.id;
          delete change.reviewUnavailable;
          reviewBytes += bytes.length;
        } catch {
          // A recording quota must not turn a successful file edit into a failed tool call.
          change.reviewUnavailable = 'not-kept';
        }
      }
      for (const change of changes) if (change.reviewUnavailable === undefined) delete change.reviewUnavailable;
    }

    const call: ToolCallRecord = {
      ...(input.nested === true ? { nested: true } : {}),
      ...((target.attribution === 'request_id' || target.attribution === 'generation') && target.conversationId && evidence.processCompletion && evidence.processSessionId && input.tool === 'exec_command'
        ? { process: { sessionId: evidence.processSessionId } } : {}),
      ...callModel,
      callId: randomUUID(),
      tool: input.tool,
      attribution: target.attribution,
      ...(target.attribution === 'request_id' && input.requestId && requestCorrelation(input.requestId)?.providerSessionAnchor
        ? { providerSessionAnchor: requestCorrelation(input.requestId)!.providerSessionAnchor } : {}),
      requestId: input.requestId ?? null,
      conversationId: target.conversationId,
      attributionMethod:
        target.attribution === 'superseded'
          ? 'superseded'
          : target.attribution === 'generation'
            ? 'generation'
            : target.conversationId && input.requestId
              ? 'request_id'
              : 'unattributed',
      args: await storeText(sessionId, redactCredentialText(safeJson(redactArgs(input.tool, input.args))), MAX_TOOL_ARGS_CHARS),
      result: await storeText(sessionId, resultText, MAX_TOOL_RESULT_CHARS),
      outcome: input.outcome,
      durationMs: input.durationMs,
      summary,
      ...(changes.length > 0 ? { changes } : {}),
      ...(assets.length > 0 ? { assets } : {}),
      ...(input.endsActivity === true && target.attribution !== 'generation' ? { endsActivity: true as const } : {})
    };

    const event = {
      time: input.startedAt,
      source: 'mcp' as const,
      kind: 'tool_call' as const,
      call,
      ...(eventAgent ? { agent: eventAgent } : {}),
      ...(target.turnId ? { turnId: target.turnId } : {})
    };
    if (target.attribution === 'generation') {
      const admitted = await recordProcessCall(sessionId, event, () => recordingContextCurrent(input.recordingContext));
      if (!admitted) {
        logInfo(`request attribution: provisional admission rejected for call ${call.callId}, request ${input.requestId ?? 'none'}; recording context no longer current, retrying as unattributed`);
        return fileToolCall(input, { conversationId: null, sessionId: null, turnId: null, attribution: 'unattributed' });
      }
    } else if (call.providerSessionAnchor) {
      const admitted = await recordProcessCall(sessionId, event, () => {
        const proof = requestCorrelation(input.requestId);
        // Unchanged since this call resolved its owner: the proof names target.sessionId, which is not the
        // session filed in when that one was deleted and the chat's current session took the call (#2301).
        return proof?.sessionId === (target.sessionId ?? sessionId) && proof.conversationId === target.conversationId &&
          proof.providerSessionAnchor === call.providerSessionAnchor;
      });
      if (!admitted) {
        const proof = requestCorrelation(input.requestId);
        logInfo(`request attribution: provider-session proof changed before recording call ${call.callId}; rereading its owner`);
        return fileToolCall(input, { conversationId: proof?.conversationId ?? null,
          sessionId: proof?.sessionId ?? null, attribution: proof ? 'request_id' : 'unattributed', turnId: null });
      }
    } else await (call.process ? recordProcessCall : appendEvent)(sessionId, event);
    if (call.process && evidence.processCompletion) {
      // Bind once to the recorded call, never look up a reusable numeric process id.
      // A process that exited during recorder admission resolves this same promise.
      void evidence.processCompletion.then(completion => {
        const complete = async () => {
          // Exact proof may have moved this UUID while the process was running. Update
          // both retained copies if source removal failed; terminal custody never changes.
          const exact = target.attribution === 'generation' && input.requestId ? requestCorrelation(input.requestId)?.sessionId : undefined;
          const sessions = new Set([sessionId, ...(exact ? [exact] : [])]);
          for (const id of sessions) {
            try {
              if (!await getSession(id)) continue;
              await completeProcessCall(id, call.callId, completion);
              notifyChanged(id);
            } catch (err) {
              logWarn(`session recorder could not store process completion for call ${call.callId} in session ${id}: ${(err as Error).message}`);
            }
          }
        };
        const work = (target.attribution === 'generation' ? serializeAttributionMutation(complete) : complete())
          .catch(() => logWarn('session recorder could not store process completion'));
        pendingRecordings.add(work);
        void work.then(() => pendingRecordings.delete(work));
      });
    }
    if (target.attribution === 'generation') {
      // Provisional placement still lacks exact proof. Preserve stream diagnostics and
      // register the unresolved id so a trace arriving later is reported too.
      const trace = input.requestId ? requestTraceNote(input.requestId) : '';
      logInfo(`request attribution: ${input.requestId} provisionally recorded in ${target.conversationId}; only observed running turn, not caller identity${trace || '; no matching stream trace observed'}`);
      notifyChanged(sessionId);
      if (input.requestId && requestCorrelation(input.requestId)) scheduleAttributionRepair(input.requestId);
      // Presentation cannot reopen a turn, bind an agent, transfer a terminal or grant
      // activity to the bridge. Only exact request proof may trigger those effects.
      return call;
    }
    const reopenedTurnId = input.endsActivity === true ? null : await serializeObservations(target.conversationId ?? sessionId, () => reopenFalselyEndedTurn(
      sessionId,
      target.conversationId,
      input.requestId ?? null,
      input.startedAt,
      eventAgent,
      target.turnId
    ));
    notifyChanged(sessionId);
    try {
      const completed = target.conversationId ? await readCompletedFinal(sessionId, target.conversationId) : null;
      const filed = await getSession(sessionId);
      const currentConversation =
        target.conversationId !== null &&
        filed?.conversationId === target.conversationId &&
        !(await conversationWasSuperseded(target.conversationId));
      attributionListener?.(
        target.conversationId,
        sessionId,
        currentConversation,
        input.startedAt,
        input.endsActivity === true,
        completed?.completedAt ?? null,
        // The one thing an unattributed call still carries: the server turn it belongs to.
        input.requestId ?? null,
        reopenedTurnId,
        filed,
        input.tool
      );
    } catch (err) {
      logWarn(`call attribution listener failed: ${(err as Error).message}`);
    }
    return call;
  } catch (err) {
    logWarn(`session recorder could not store a tool call: ${(err as Error).message}`);
    return null;
  }
}

/** The turn a fresh exact observation at `at` would reopen because its view failed while thinking, if any. */
async function thinkingFailureToReopen(sessionId: string, live: LiveConversation | undefined, at: number,
  owner?: string): Promise<string | null> {
  if (!live || live.turnId) return null;
  const [boundary] = await readRecentEvents(sessionId, 1, { kinds: ['turn_start', 'turn_end', 'user_message'] });
  if (live.turnId || boundary?.kind !== 'turn_end' || boundary.reason !== 'thinking_failed' ||
      !boundary.turnId || (owner && boundary.turnId !== owner) || at <= boundary.time) return null;
  return boundary.turnId;
}

/** A fresh exact observation can disprove a failed view, including after reload/restart. */
async function reopenThinkingFailure(sessionId: string, live: LiveConversation | undefined, at: number,
  owner?: string): Promise<string | null> {
  const turnId = await thinkingFailureToReopen(sessionId, live, at, owner);
  if (!turnId || !live || live.turnId) return null;
  await appendEvent(sessionId, { source: 'app', time: at, kind: 'turn_start', turnId,
    detail: 'fresh work resumed the same turn after its native view failed' });
  live.knownTurnEnds.delete(turnId);
  live.openTurns.add(turnId);
  live.turnId = turnId;
  live.turnStartedAt = live.lastTurnStartedAt ?? at;
  live.lastTurnOutcome = null;
  live.endedTurn = null;
  return turnId;
}

/**
 * Files one attributed call against its conversation's turn lifecycle.
 *
 * While a turn is open the call's request id is remembered as one of the server turns that
 * turn runs under. With no turn open, the same request id calling again — starting after the
 * end the page reported — is the earliest fact that contradicts that end: ChatGPT does not
 * mint a new request id for a turn it is still working, so the turn never ended, and only the
 * page's view of it did. Live 2026-09-02: a reload mid-turn adopted the open turn and closed it
 * "completed" four seconds later from interim prose; the same request id then called tools for
 * twenty-four more minutes, and Goal typed the next message against an answer that had never
 * been given. The reopening is app-authored and durable — a second `turn_start` for the same
 * id, named as such — so the page's real end is accepted afterwards, the projection hands the
 * open id back to the next document, and Goal is told (through the attribution listener) that
 * the decision it was drafting was owed to nothing.
 *
 * Deliberately narrow: a call that *started* before the reported end is the ordinary in-flight
 * call finishing late and proves nothing; a different request id is a different server turn.
 * Returns the reopened turn id, or null when this call changed no lifecycle.
 */
async function reopenFalselyEndedTurn(
  sessionId: string,
  conversationId: string | null,
  requestId: string | null,
  startedAt: number,
  agent: string | null,
  callTurnId: string | null
): Promise<string | null> {
  if (!conversationId || !requestId) return null;
  const live = conversations.get(conversationId);
  if (!live || live.sessionId !== sessionId) return null;
  const failed = await reopenThinkingFailure(sessionId, live, startedAt, callTurnId ?? undefined);
  if (failed) {
    live.turnRequestIds.add(requestId);
    return failed;
  }
  if (live.turnStartedAt !== null) {
    if (callTurnId === live.turnId) live.turnRequestIds.add(requestId);
    if (live.reopenedStop && live.reopenedStop.turnId === live.turnId && live.turnRequestIds.has(requestId)) {
      live.reopenedStop.lastCallAt = Math.max(live.reopenedStop.lastCallAt, Date.now());
    }
    return null;
  }
  // Read before the reopen below clears it: only a turn the page ended as stopped or completed is closed again when quiet.
  const closable = (outcome: unknown): 'stopped' | 'completed' | null => outcome === 'stopped' || outcome === 'completed' ? outcome : null;
  let endOutcome = closable(live.endedTurn?.outcome);
  const previousEnd = live.endedTurn;
  let ended = previousEnd;
  const current = (): boolean => conversations.get(conversationId) === live &&
    live.endedTurn === previousEnd && live.turnStartedAt === null;
  if (!ended) {
    // A returned/restarted page may already have forgotten this ended turn.
    // Recover only request ownership recorded before the end; the new call
    // itself cannot manufacture that predecessor proof or reopen a closed tab.
    const [boundary] = await readRecentEvents(sessionId, 1, { kinds: ['turn_start', 'turn_end', 'user_message'] });
    const summary = await getSession(sessionId);
    const owner = recordedRequestTurn(summary?.requestTurns, requestId, conversationId);
    if (!current() || summary?.conversationId !== conversationId || boundary?.kind !== 'turn_end' ||
        !boundary.turnId || !owner || owner.origin >= boundary.seq ||
        responseTurnId(summary.timelineTurns, owner.turnId) !== responseTurnId(summary.timelineTurns, boundary.turnId)) return null;
    ended = { turnId: boundary.turnId, startedAt: live.lastTurnStartedAt,
      endedAt: boundary.time, requestIds: new Set([requestId]) };
    endOutcome = closable(boundary.outcome);
  }
  if (!ended || !ended.requestIds.has(requestId) || startedAt <= ended.endedAt) return null;
  // A request id proves conversation ownership, not that the selected native
  // answer is still generating. Pro can issue same-request work after its public
  // terminal message. Only a completion inferred without that native final is
  // contradicted by the late call.
  if (await readCompletedFinal(sessionId, conversationId, ended.turnId) || !current()) return null;
  await appendEvent(sessionId, {
    time: startedAt,
    source: 'app',
    kind: 'turn_start',
    turnId: ended.turnId,
    detail: 'the same ChatGPT request kept calling tools after the page reported this turn ended',
    ...(agent ? { agent } : {})
  });
  live.endedTurn = null;
  live.knownTurnEnds.delete(ended.turnId);
  live.openTurns.add(ended.turnId);
  live.turnId = ended.turnId;
  live.turnStartedAt = ended.startedAt ?? startedAt;
  live.lastTurnOutcome = null;
  live.turnRequestIds = new Set(ended.requestIds);
  logInfo(
    `session ${sessionId} reopened turn ${ended.turnId} — request ${requestId} kept calling tools after the page reported it ended`
  );
  // A mark from an earlier reopening belongs to that one; this reopening decides afresh (CodeRabbit on #2087).
  if (live.reopenedStop?.timer) clearTimeout(live.reopenedStop.timer);
  live.reopenedStop = null;
  if (endOutcome) {
    // The reopen is already committed: a failed read only loses the longer Pro window, never the timer.
    let pro = false;
    try {
      const model = (await getSession(sessionId))?.selectedModel;
      pro = model?.conversationId === conversationId && isProModel(model.model, model.reasoningEffort);
    } catch { /* the normal window */ }
    armReopenedStop(sessionId, conversationId, live, ended.turnId, pro, endOutcome);
  }
  return ended.turnId;
}

/**
 * #2082: how long a stopped-then-reopened turn's request may stay silent before the app ends it
 * again. Past the bridge's silence recovery (2 min) and chat activity window (3 min), so a reload of
 * the page still comes first; Pro past its 10-minute silence window, as Pro can think quietly.
 */
export const REOPENED_STOP_QUIET_MS = CHAT_ACTIVE_MS + 60_000;
export const REOPENED_STOP_PRO_QUIET_MS = 11 * 60_000;
/**
 * #2103: a turn the page ended as completed and that the same request then reopened. Nobody asked for
 * this end, so the app waits as long as for Pro (past every silence recovery) before it ends the turn again.
 */
export const REOPENED_COMPLETED_QUIET_MS = 11 * 60_000;

function reopenedStopQuietMs(live: LiveConversation): number {
  if (live.reopenedStop?.outcome === 'completed') return REOPENED_COMPLETED_QUIET_MS;
  return live.reopenedStop?.pro ? REOPENED_STOP_PRO_QUIET_MS : REOPENED_STOP_QUIET_MS;
}

function armReopenedStop(sessionId: string, conversationId: string, live: LiveConversation, turnId: string, pro: boolean, outcome: 'stopped' | 'completed'): void {
  if (live.reopenedStop?.timer) clearTimeout(live.reopenedStop.timer);
  live.reopenedStop = { turnId, lastCallAt: Date.now(), timer: null, pro, outcome };
  scheduleReopenedStop(sessionId, conversationId, live, turnId, reopenedStopQuietMs(live));
}

function scheduleReopenedStop(sessionId: string, conversationId: string, live: LiveConversation, turnId: string, delay: number): void {
  if (live.reopenedStop?.turnId !== turnId) return;
  const timer = setTimeout(() => {
    void endQuietReopenedStop(sessionId, conversationId, live, turnId).catch(error =>
      logWarn(`session ${sessionId}: the reopened turn ${turnId} could not be ended again: ${error instanceof Error ? error.message : String(error)}`));
  }, delay);
  timer.unref?.();
  live.reopenedStop.timer = timer;
}

/**
 * The person stopped this turn, a call ChatGPT had already lined up reopened it, and the request has
 * now made no call for the quiet window with none running. The page that should end it again may be hidden
 * or reloaded (#2082), so the app ends it as stopped itself; a later call reopens it as before.
 */
async function endQuietReopenedStop(sessionId: string, conversationId: string, live: LiveConversation, turnId: string): Promise<void> {
  const mark = live.reopenedStop;
  if (!mark || mark.turnId !== turnId) return;
  if (conversations.get(conversationId) !== live || live.turnId !== turnId || live.turnStartedAt === null) {
    live.reopenedStop = null;
    return;
  }
  const quiet = reopenedStopQuietMs(live), quietFor = Date.now() - mark.lastCallAt;
  if (quietFor < quiet || runningToolCalls(conversationId) > 0) {
    scheduleReopenedStop(sessionId, conversationId, live, turnId, Math.max(1_000, quiet - quietFor));
    return;
  }
  // The mark stays until the end is written: a failed write tries again rather than leaving the turn
  // open for good (CodeRabbit on #2087).
  const time = Date.now();
  try {
    await appendEvent(sessionId, {
      time, source: 'app', kind: 'turn_end', turnId, outcome: mark.outcome,
      detail: mark.outcome === 'stopped'
        ? 'the person stopped this turn; after a late call reopened it, ChatGPT made no further call'
        : 'the page reported this turn completed; after a late call reopened it, ChatGPT made no further call'
    });
  } catch (error) {
    logWarn(`session ${sessionId}: the reopened turn ${turnId} could not be ended again (${error instanceof Error ? error.message : String(error)}); trying again in 30 s`);
    if (live.reopenedStop === mark) scheduleReopenedStop(sessionId, conversationId, live, turnId, 30_000);
    return;
  }
  if (live.reopenedStop === mark) live.reopenedStop = null;
  if (conversations.get(conversationId) !== live || live.turnId !== turnId) return;
  live.openTurns.delete(turnId);
  live.knownTurnEnds.add(turnId);
  live.lastTurnOutcome = mark.outcome;
  live.lastTurnStartedAt = live.turnStartedAt;
  live.endedTurn = { turnId, startedAt: live.turnStartedAt, endedAt: time, requestIds: live.turnRequestIds, outcome: mark.outcome };
  live.turnRequestIds = new Set<string>();
  live.turnStartedAt = null;
  live.turnId = null;
  logInfo(`session ${sessionId} ended turn ${turnId} again as ${mark.outcome} — after the page's end its request made no call for ${Math.round(quiet / 60_000)} min`);
}

/**
 * The person stopped a turn that the record holds open but that no browser page holds (#2284):
 * recovery gave up with no page, or the app restarted and nothing reported the chat since. No page will
 * ever end such a turn, so the app does, as stopped, and what waited behind it (queued messages,
 * Goal) is released. False when the turn is not the session's open turn any more.
 */
const endingUnreachableTurns = new Set<string>();
export async function endUnreachableTurn(sessionId: string, conversationId: string, turnId: string, detail: string,
  /** Checked again right before the end is written: a browser that reported the chat meanwhile holds it. */
  stillUnheld: () => boolean = () => true): Promise<boolean> {
  // One end at a time per turn: a second Stop that arrives meanwhile finds it taken and is refused, as one that arrives after.
  const key = `${sessionId}\0${turnId}`;
  if (endingUnreachableTurns.has(key)) {
    logInfo(`session ${sessionId}: a Stop for turn ${turnId} is refused: another Stop is already ending that turn in the record`);
    return false;
  }
  endingUnreachableTurns.add(key);
  try {
    return await endUnreachableTurnNow(sessionId, conversationId, turnId, detail, stillUnheld);
  } finally {
    endingUnreachableTurns.delete(key);
  }
}
async function endUnreachableTurnNow(sessionId: string, conversationId: string, turnId: string, detail: string, stillUnheld: () => boolean): Promise<boolean> {
  const session = await getSession(sessionId);
  if (!session || session.conversationId !== conversationId || session.activeTurnId !== turnId || !stillUnheld()) return false;
  const time = Date.now();
  await appendEvent(sessionId, { time, source: 'app', kind: 'turn_end', turnId, outcome: 'stopped', detail });
  const live = conversations.get(conversationId);
  if (live && live.sessionId === sessionId && live.turnId === turnId) {
    if (live.reopenedStop?.timer) clearTimeout(live.reopenedStop.timer);
    live.reopenedStop = null;
    live.openTurns.delete(turnId);
    live.knownTurnEnds.add(turnId);
    live.lastTurnOutcome = 'stopped';
    if (live.turnStartedAt !== null) {
      live.lastTurnStartedAt = live.turnStartedAt;
      live.endedTurn = { turnId, startedAt: live.turnStartedAt, endedAt: time, requestIds: live.turnRequestIds, outcome: 'stopped' };
    }
    live.turnRequestIds = new Set<string>();
    live.turnStartedAt = null;
    live.turnId = null;
  }
  logInfo(`session ${sessionId} ended turn ${turnId} as stopped: ${detail}`);
  return true;
}
interface Target {
  conversationId: string | null;
  /** Exact durable session epoch carried by request correlation, when proven. */
  sessionId: string | null;
  attribution: CallAttribution;
  turnId: string | null;
}

/** Set by the agent broker so a worker's calls land in that worker's own session. */
let agentConversationLookup: (agent: string) => string | null = () => null;
let agentBinder: (agent: string, conversationId: string) => void = () => undefined;

export function setAgentConversationLookup(lookup: (agent: string) => string | null): void {
  agentConversationLookup = lookup;
}

/**
 * Set by the bridge. Called once per filed call with the verdict this module just reached: the
 * conversation the request-id join proved, or null for a call that finished the grace with no
 * page evidence at all. Both are already durable when it runs.
 *
 * One hook rather than two, because the two facts are one fact — which chats' reporting works
 * and which activity nobody claimed — and splitting them invites a second attribution clock
 * somewhere else. Nothing here decides what a verdict is worth; the bridge owns that.
 */
let attributionListener:
  | ((
      conversationId: string | null,
      sessionId: string,
      currentConversation: boolean,
      startedAt: number,
      endsActivity: boolean,
      completedFinalAt: number | null,
      requestId: string | null,
      reopenedTurnId: string | null,
      filedSession: SessionSummary | null,
      tool: string
    ) => void)
  | null = null;

export function setCallAttributionListener(
  listen:
    | ((
        conversationId: string | null,
        sessionId: string,
        currentConversation: boolean,
        startedAt: number,
        endsActivity: boolean,
        completedFinalAt: number | null,
        requestId: string | null,
        /** The turn this call reopened, when it proved the page's completed end false. */
        reopenedTurnId: string | null,
        filedSession: SessionSummary | null,
        tool: string
      ) => void)
    | null
): void {
  attributionListener = listen;
}

/** Set by the agent broker, for the deferred prime binding in recordToolCall. */
export function setAgentBinder(bind: (agent: string, conversationId: string) => void): void {
  agentBinder = bind;
}

function bindAgentConversation(agent: string, conversationId: string): void {
  try {
    agentBinder(agent, conversationId);
  } catch (err) {
    logWarn(`could not bind ${agent} to its conversation: ${(err as Error).message}`);
  }
}

function agentConversation(agent: string): string | null {
  try {
    return agentConversationLookup(agent);
  } catch {
    return null;
  }
}

/**
 * The session an event is physically written to.
 *
 * Anything that could not be tied to a conversation goes to the unattributed stream.
 * The previous behaviour — fall back to whichever session was written to last — was
 * the dangerous one: with two workers generating at once it appended one agent's calls
 * into the other's raw history, and nothing downstream could tell that had happened.
 */
/** Deleted sessions already named in the log, so a running request logs the decision once, not per call. */
const deletedSessionsNoted = new Set<string>();
async function targetSession(target: Target): Promise<string | null> {
  if (target.attribution === 'superseded') return ensureUnattributedSession();
  if (target.conversationId) {
    if (target.sessionId) {
      const exact = await getSession(target.sessionId);
      if (exact && exact.chatIds.includes(target.conversationId)) return exact.id;
      // A session that still exists but no longer holds this chat is a newer conversation epoch: refuse.
      // One that was deleted is not an epoch at all. Its running request goes on calling, and its calls
      // belong to the chat's new session, which the conversation already started (#2298: 18 calls over six
      // minutes were left out of the record after a person deleted the session of a running turn).
      if (exact) {
        logWarn(
          `request attribution session ${target.sessionId} for conversation ${target.conversationId} is unavailable; refusing to downgrade to a newer conversation epoch`
        );
        return null;
      }
      if (!deletedSessionsNoted.has(target.sessionId)) {
        deletedSessionsNoted.add(target.sessionId);
        if (deletedSessionsNoted.size > 64) deletedSessionsNoted.delete(deletedSessionsNoted.values().next().value!);
        logInfo(`request attribution: session ${target.sessionId} was deleted; filing its running request's calls under the chat's current session`);
      }
    }
    const live = conversations.get(target.conversationId);
    if (live) return live.sessionId;
    // Request-id ownership is allowed to outlive the browser tab and a Compact & Resume
    // rebind. Append to that durable session without calling sessionForConversation(), whose
    // semantics correctly mean "the page reopened" and would clear endedAt. Historical chat
    // lineage is safe here only because target.conversationId came from exact request proof.
    const durable = await findSessionByConversation(target.conversationId, { includeHistorical: true });
    if (durable) return durable.id;
    // First ever evidence for this exact conversation can still be an MCP call. There is no
    // existing session to resurrect, so creating one through the ordinary path is correct.
    return sessionForConversation(target.conversationId);
  }
  return ensureUnattributedSession();
}

async function storeImage(sessionId: string, base64: string, mimeType: string): Promise<AssetRef> {
  const data = Buffer.from(base64, 'base64');
  if (data.length === 0 || data.length > MAX_ASSET_BYTES) throw new Error('Session image exceeds the recording limit');
  const smaller = mimeType === 'image/png' ? await losslessWebp(data) : null;
  return smaller ? writeAsset(sessionId, smaller, 'image/webp') : writeAsset(sessionId, data, mimeType);
}

/** Below this a conversion saves too little to be worth it, and the PNG is kept as it came. */
const WEBP_MIN_SAVING_BYTES = 1024;
/**
 * A recorded screenshot as lossless WebP (the maintainer, 2026-10-27: screenshots were most of the
 * recording storage): the same pixels in usually far fewer bytes. Kept only when it saves at least
 * 1 KB and a tenth; anything it can't read stays the PNG it was. Measured on 40 real screenshots:
 * 54 % smaller, every pixel and color profile the same, about 0.1 s each off the main thread.
 * Only the recording changes: what ChatGPT received is the tool's own result.
 */
async function losslessWebp(png: Buffer): Promise<Buffer | null> {
  try {
    const image = sharp(png, { limitInputPixels: 40_000_000, animated: false });
    // WebP holds 8 bits a channel: a deeper PNG would lose precision, so it stays as it came (CodeRabbit).
    const { depth } = await image.metadata();
    if (depth && depth !== 'uchar' && depth !== 'char') return keptPng(`it has ${depth === 'ushort' ? 16 : 'more than 8'}-bit channels`);
    // `exact` keeps the colors under transparent pixels and the color profile is kept: otherwise
    // a "lossless" copy can still show different colors (measured on real screenshots).
    const webp = await image.keepIccProfile().webp({ lossless: true, effort: 4, exact: true }).toBuffer();
    if (webp.length + WEBP_MIN_SAVING_BYTES <= png.length && webp.length <= png.length * 0.9) return webp;
    return keptPng('WebP would save too little');
  } catch (error) {
    return keptPng(`it could not be converted: ${(error instanceof Error ? error.message : String(error)).slice(0, 120)}`);
  }
}

/** Each reason a screenshot stays PNG is logged, at most once a minute, so many screenshots don't flood the log. */
const keptPngLogged = new Map<string, number>();
function keptPng(reason: string): null {
  const now = Date.now();
  if (now - (keptPngLogged.get(reason) ?? 0) >= 60_000) {
    keptPngLogged.set(reason, now);
    if (keptPngLogged.size > 32) keptPngLogged.delete(keptPngLogged.keys().next().value!);
    logInfo(`recording: kept a screenshot as PNG because ${reason}`);
  }
  return null;
}

// ------------------------------------------------------- extension events

/** One observation from the ChatGPT page. Validated by the bridge before it lands. */
export interface ChatObservation {
  kind:
    | 'model_selection'
    | 'conversation_title'
    | 'user_message'
    | 'assistant_message'
    | 'native_image'
    | 'page_tool'
    | 'turn_trace'
    | 'turn_messages'
    | 'turn_start'
    | 'turn_end'
    | 'chat_error'
    | 'tool_evidence'
    | 'app_sightings'
    | 'request_trace';
  time: number;
  /** app_sightings only: connector result rows as the page saw them (connector-identity.ts). */
  apps?: import('../connector-identity.js').AppSighting[];
  /** request_trace only: where the page's stream named request ids (request-trace.ts, #1752). */
  traces?: import('./request-trace.js').RequestTrace[];
  /** Current native selection evidence, not a historical message or requested worker model. */
  model?: string;
  reasoningEffort?: import('../../shared/session.js').ReasoningEffort;
  /** True when `time` is ChatGPT's own authored create_time, not local observation time. */
  authoredTime?: boolean;
  /** Provider time retained for display without changing local recovery clocks. */
  authoredAt?: number;
  /** True only for the newest DOM user row that this document proved was just sent. */
  authoredNow?: boolean;
  /** True only when the current page generation owns this assistant revision now. */
  activeNow?: boolean;
  text?: string;
  /** Exact native user-message attachment metadata; no remote URL or image bytes. */
  attachments?: import('../../shared/input.js').InputAttachment[];
  reaction?: string | null;
  /** user_message: its parent in ChatGPT's message tree ("root" for the first question). */
  parentId?: string;
  /** user_message: ChatGPT's own proof that questions sharing `parentId` are versions of one message. */
  parentExact?: boolean;
  /** ChatGPT's already-rendered authored markup for this same logical message. */
  renderedHtml?: string;
  messageId?: string;
  /** Raw public provider message UUID, retained as evidence, never used to guess ownership. */
  providerMessageId?: string;
  /** Server-reported model of an assistant reply; see SessionEvent.resolvedModel. */
  resolvedModel?: string;
  /** Sources an assistant reply cites inline; see SessionEvent.references. */
  references?: import('../../shared/session.js').MessageReference[];
  /** Exact non-secret provider asset id for a native generated image. */
  providerAssetId?: string;
  providerRole?: 'tool' | 'assistant';
  providerChannel?: 'final';
  providerStatus?: 'in_progress' | 'finished_successfully';
  width?: number;
  height?: number;
  previewWidth?: number;
  previewHeight?: number;
  previewStatus?: 'pending' | 'available' | 'unavailable';
  previewError?: 'not_loaded' | 'ambiguous' | 'tainted' | 'oversized' | 'invalid' | 'quota';
  previewDataUrl?: string;
  turnId?: string;
  /** A `turn_trace` observation's round outline (shared/turn-trace.ts). */
  trace?: import('../../shared/turn-trace.js').TurnTrace;
  /** On `turn_messages`: complete surviving assistant message ids/provider UUIDs for `turnId`. */
  messageIds?: string[];
  /** On `assistant_message` and `turn_messages`: document id & monotonic sequence for staleness fencing. */
  docId?: string;
  docSeq?: number;
  /** On `turn_messages`: true when the page turn has already settled (`endMessageId` or `terminalWithoutFinal`). */
  settled?: boolean;
  /** On `turn_trace`: the user message that opened the page turn it was read from (#1301). */
  question?: string;
  final?: boolean;
  state?: 'streaming' | 'final';
  /** Internal React conversation id used only to cross-check the URL conversation id. */
  fiberConversationId?: string;
  outcome?: TurnOutcome;
  /** Thinking failed closes input; stream_gone files a transport episode; maximum_length records the native notice only. */
  reason?: 'thinking_failed' | 'stream_gone' | 'maximum_length';
  /** On `turn_end`: a message sent into the running answer ended this turn and the response went on (#1301). */
  continued?: true;
  detail?: string;
  /** Browser terminal proof; app-owned Goal policy is applied only after this is durable. */
  goalEligible?: boolean;
  /** chat_error only: explicit recovery authority from a transport failure or app watchdog. */
  recoverable?: boolean;
  /** chat_error only: the DOM classifier identified a provider access limit, in any language. */
  blocking?: boolean;
  /** chat_error only: provider Retry-After deadline for loading this exact conversation history. */
  retryAt?: number;
  /** tool_evidence only: the connector requests this turn's message model holds. */
  calls?: PageCallEvidence[];
}

/**
 * One connector request, as the page's own message model describes it.
 *
 * Deliberately tiny. Request id is the ownership key. Tool/name/order remain diagnostics;
 * nothing here carries an argument value, result body, or other hidden request payload.
 */
export interface PageCallEvidence {
  /** ChatGPT's message id for the request, which is what makes this idempotent. */
  messageId: string;
  tool: string;
  /** Position within the turn, recorded only for diagnostics/presentation. */
  order: number;
  /** Whether the page has seen a result come back yet. Recorded for diagnosis only. */
  answered: boolean;
  /**
   * ChatGPT's own request id, and its own creation time in seconds.
   *
   * The id is what ties this request to the MCP call it issued: the connector request
   * arrives carrying the same `wfr_…`. `at` cannot do that job — it is when the extension
   * *observed* the row, a poll tick that is phase-shifted per tab, so it cannot even order
   * two workers' requests reliably, whatever it looks like it is doing.
   */
  requestId?: string | null;
  createTime?: number | null;
}

/** Metadata-first persistence for one exact ChatGPT-native generated image. */
async function recordNativeImage(
  sessionId: string,
  item: ChatObservation,
  base: { time: number; source: 'extension'; turnId?: string; agent?: string }
): Promise<number> {
  if (!item.messageId || !item.providerAssetId || !item.providerRole) return 0;
  const metadata = await upsertNativeImageEvent(sessionId, {
    ...base,
    kind: 'native_image',
    messageId: item.messageId,
    providerAssetId: item.providerAssetId,
    providerRole: item.providerRole,
    ...(item.providerChannel ? { providerChannel: item.providerChannel } : {}),
    ...(item.providerStatus ? { providerStatus: item.providerStatus } : {}),
    ...(item.width ? { width: item.width } : {}),
    ...(item.height ? { height: item.height } : {}),
    previewStatus: item.previewDataUrl ? 'pending' : item.previewStatus ?? 'pending',
    ...(item.previewError ? { previewError: item.previewError } : {})
  });
  // A false `changed` can mean either an idempotent same-owner replay or an explicit
  // role/agent refusal. Only the store's canonical-owner verdict may admit preview bytes.
  if (!metadata.accepted) return 0;
  let changed = metadata.changed ? 1 : 0;
  if (!item.previewDataUrl || metadata.event.asset) return changed;
  try {
    if (!/^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/.test(item.previewDataUrl) || item.previewDataUrl.length > 512_100) {
      throw new Error('invalid native image preview');
    }
    const data = Buffer.from(item.previewDataUrl.slice(item.previewDataUrl.indexOf(',') + 1), 'base64');
    if (data.length === 0 || data.length > 384_000) throw new Error('invalid native image preview');
    const decoded = sharp(data, { limitInputPixels: 2_560_000, animated: false });
    const info = await decoded.metadata();
    if (info.format !== 'webp' || !info.width || !info.height || info.width > 1600 || info.height > 1600 ||
        info.width * info.height > 2_560_000 || info.width !== item.previewWidth || info.height !== item.previewHeight) {
      throw new Error('invalid native image preview');
    }
    await decoded.stats();
    const asset = await writeAsset(sessionId, data, 'image/webp');
    const enriched = await upsertNativeImageEvent(sessionId, {
      ...base,
      kind: 'native_image',
      messageId: item.messageId,
      providerAssetId: item.providerAssetId,
      providerRole: item.providerRole,
      ...(item.providerChannel ? { providerChannel: item.providerChannel } : {}),
      ...(item.providerStatus ? { providerStatus: item.providerStatus } : {}),
      ...(item.width ? { width: item.width } : {}),
      ...(item.height ? { height: item.height } : {}),
      previewStatus: 'available',
      previewWidth: info.width,
      previewHeight: info.height,
      asset
    });
    if (enriched.changed) changed += 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason = message === SESSION_ASSET_QUOTA_EXCEEDED
      ? 'session_quota'
      : message === GLOBAL_ASSET_QUOTA_EXCEEDED || /quota/i.test(message)
        ? 'quota'
        : 'invalid';
    logWarn(`native generated image preview unavailable: ${message}`);
    const unavailable = await upsertNativeImageEvent(sessionId, {
      ...base,
      kind: 'native_image',
      messageId: item.messageId,
      providerAssetId: item.providerAssetId,
      providerRole: item.providerRole,
      ...(item.providerChannel ? { providerChannel: item.providerChannel } : {}),
      ...(item.providerStatus ? { providerStatus: item.providerStatus } : {}),
      ...(item.width ? { width: item.width } : {}),
      ...(item.height ? { height: item.height } : {}),
      previewStatus: 'unavailable',
      previewError: reason
    });
    if (unavailable.changed) changed += 1;
  }
  return changed;
}

/**
 * Stores one visible ChatGPT-native activity row, superseding the record it already has.
 *
 * The same contract as `recordProgress`, for the same reason. ChatGPT rewrites an activity
 * row's label as the step finishes, and the extension used to name each row by its position
 * in the turn plus a hash of that label — so "Inspecting project files" and "Inspected
 * project files" were two different rows, and a re-layout that shifted the row's index made
 * a third. One recorded session held fifty-four `page_tool` events for what the page had
 * shown as roughly a dozen steps.
 */
/**
 * One native thought row under either of ChatGPT's two renderers. The older one keys its row
 * `thought-<message id>-<item>`; the newer shell names the thought message itself. The same
 * row re-reported after that switch must stay the same row, not become new work: measured
 * 2026-09-26, a worker chat reopened across the switch replayed three day-old rows as fresh
 * output and closed its own wake without the wake ever being typed.
 */
function pageToolKey(id: string): string {
  const match = /^thought-(.+)-0$/.exec(id);
  return match ? match[1]! : id;
}

async function recordPageTool(
  sessionId: string,
  live: LiveConversation | undefined,
  item: ChatObservation,
  base: { time: number; source: 'extension'; turnId?: string; agent?: string }
): Promise<boolean> {
  const id = item.messageId;
  const label = (item.text ?? '').slice(0, 300).trim();
  if (!id || !label) return false;
  if (!live) {
    await appendEvent(sessionId, { ...base, kind: 'page_tool', messageId: id, label });
    return true;
  }

  const held = live.pageTools.get(pageToolKey(id));
  if (held && held.text === label) return false;

  const event = await appendEvent(sessionId, {
    ...base,
    ...(held?.turnId ? { turnId: held.turnId } : {}),
    time: held ? held.time : base.time,
    kind: 'page_tool',
    messageId: id,
    label,
    ...(held?.contentSeq !== undefined ? { contentSeq: held.contentSeq } : item.activeNow === false && !held ? { contentSeq: 0 } : {}),
    ...(held ? { origin: held.seq } : {})
  });
  live.pageTools.set(pageToolKey(id), {
    seq: held ? held.seq : event.seq,
    time: held ? held.time : base.time,
    updatedAt: base.time,
    text: label,
    turnId: held?.turnId ?? base.turnId,
    contentSeq: event.kind === 'page_tool' ? event.contentSeq : undefined
  });
  return true;
}

const observationChains = new Map<string, Promise<void>>();

function observedUserTitle(first?: string): string | undefined {
  return first ? userTitle(first) || undefined : undefined;
}

function observationTitle(observations: readonly ChatObservation[]): string | undefined {
  const title = observations.find((item) => item.kind === 'conversation_title')?.text?.trim();
  const first = observations.find((item) => item.kind === 'user_message')?.text;
  return title || observedUserTitle(first);
}

/** The one ownership ingress used by both /correlations and transcript batches.
 * Exact proof needs a committed session/lineage, but must never wait behind that chat's
 * streamed text, HTML or image writes. Session initialization already has its own owner. */
export async function recordRequestEvidence(
  conversationId: string,
  observations: readonly ChatObservation[]
): Promise<string | null> {
  if (!recordingEnabled()) return null;
  const lineage = !conversations.has(conversationId) ? await supersededLineage(conversationId) : null;
  const firstUser = observations.find((item) => item.kind === 'user_message' && item.messageId && item.text);
  const sessionId = lineage ?? await sessionForConversation(conversationId, observationTitle(observations), firstUser?.text, true);
  if (!sessionId) return null;
  // Proof identifies even a retired caller; kernel/recorder attachment checks then refuse it
  // as superseded. Never turn an exact historical owner into anonymous executable authority.
  let storedOwner = false;
  for (const item of observations) {
    if (item.kind === 'tool_evidence' && item.calls?.length) {
      storedOwner = noteCallEvidence(conversationId, sessionId, item.fiberConversationId, item.calls, item.time, item.turnId) || storedOwner;
    }
  }
  if (storedOwner) await commitRequestCorrelations();
  return sessionId;
}

export function recordChatObservations(
  conversationId: string,
  observations: readonly ChatObservation[],
  agent?: string | null
): Promise<{
  sessionId: string | null;
  stored: number;
  activity: { meaningful: boolean; working: boolean; terminal: boolean; at?: number; startedAt?: number; endedTurnId?: string };
  goalCandidates: Array<{ replyId: string; turnId: string; eventSeq: number }>;
}> {
  const hasEvidence = observations.some((item) => item.kind === 'tool_evidence');
  const ownership = hasEvidence ? recordRequestEvidence(conversationId, observations) : null;
  // Observe rejection now even if an earlier transcript batch is still blocked. The queued
  // work below rethrows it to the journal owner, which retains the batch for its normal retry.
  void ownership?.catch(() => undefined);
  const transcript = hasEvidence ? observations.filter((item) => item.kind !== 'tool_evidence') : observations;
  return serializeObservations(conversationId, async () => {
    await ownership;
    return recordChatObservationsNow(conversationId, transcript, agent);
  });
}

/** Transcript and MCP lifecycle changes share the same per-conversation publication order. */
function serializeObservations<T>(conversationId: string, action: () => Promise<T>): Promise<T> {
  const prior = observationChains.get(conversationId) ?? Promise.resolve();
  const work = prior.then(action);
  const tracked = work.then(
    () => undefined,
    () => undefined
  );
  observationChains.set(conversationId, tracked);
  void tracked.finally(() => {
    if (observationChains.get(conversationId) === tracked) observationChains.delete(conversationId);
  });
  return work;
}

/**
 * The session a replaced Compact & Resume source chat still writes its prose to.
 *
 * Null for every conversation that is current somewhere or unknown; those take the ordinary
 * path. Only a chat that is a past frontend of exactly one session, and current on none, has
 * a lineage to file into.
 */
async function supersededLineage(conversationId: string): Promise<string | null> {
  if (!conversationId || !(await conversationWasSuperseded(conversationId))) return null;
  if (await findSessionByConversation(conversationId)) return null;
  const lineage = await findSessionByConversation(conversationId, { includeHistorical: true });
  return lineage && lineage.conversationId !== conversationId ? lineage.id : null;
}

/**
 * What a replaced chat may still add to its session: its messages, and nothing else.
 *
 * The session's live turn, activity clock, Goal obligations and title belong to the chat
 * that replaced it, so a lingering page on the old chat records prose only — the brief's
 * final rendering arriving after the commit, or the user carrying on in the old tab — and
 * moves none of the projections the replacement now owns.
 */
async function recordSupersededMessages(
  sessionId: string,
  conversationId: string,
  observations: readonly ChatObservation[]
): Promise<number> {
  let stored = 0;
  for (const item of observations) {
    if (!item.messageId) continue;
    const base = {
      time: item.time,
      ...(item.authoredAt !== undefined ? { authoredAt: item.authoredAt } : {}),
      source: 'extension' as const,
      ...(item.turnId ? { turnId: item.turnId } : {})
    };
    let written: { changed: boolean } | null = null;
    if (item.kind === 'user_message') {
      written = await upsertMessageEvent(
        sessionId,
        {
          ...base,
          kind: 'user_message',
          message: await storeText(sessionId, item.text ?? '', MAX_USER_MESSAGE_CHARS, {
            kind: 'user_message',
            messageId: item.messageId
          }),
          ...(conversationId ? { conversationId } : {}),
          ...(item.attachments?.length ? { attachments: item.attachments } : {}),
          ...(item.reaction !== undefined ? { reaction: item.reaction } : {}),
          ...(item.model ? { model: item.model } : {}),
          messageId: item.messageId
        },
        { preferTime: item.authoredTime === true, work: false }
      );
    } else if (item.kind === 'assistant_message') {
      const state = item.state ?? (item.final === true ? 'final' : 'streaming');
      written = await upsertMessageEvent(
        sessionId,
        {
          ...base,
          kind: 'assistant_message',
          message: await storeText(sessionId, item.text ?? '', 256_000, {
            kind: 'assistant_message',
            messageId: item.messageId,
            providerMessageId: item.providerMessageId
          }),
          ...(item.renderedHtml
            ? {
                renderedHtml: await storeText(sessionId, item.renderedHtml, 120_000, {
                  kind: 'assistant_message',
                  messageId: item.messageId,
                  providerMessageId: item.providerMessageId
                })
              }
            : {}),
          messageId: item.messageId,
          state,
          ...(item.providerMessageId ? { providerMessageId: item.providerMessageId } : {}),
          ...(item.resolvedModel ? { resolvedModel: item.resolvedModel } : {}),
          ...(item.references ? { references: item.references } : {}),
          final: state === 'final'
        },
        { preferTime: item.authoredTime === true }
      );
    } else if (item.kind === 'native_image') {
      stored += await recordNativeImage(sessionId, item, base);
      continue;
    }
    if (written?.changed) stored++;
  }
  if (stored > 0) notifyExtensionChanged(sessionId);
  return stored;
}

/** The questions the record holds before a batch is applied: their ids and the time of the newest one. */
async function recordedQuestions(sessionId: string): Promise<{ known: Set<string>; lastTime: number }> {
  const known = new Set<string>();
  let lastTime = 0;
  for (const event of await readEvents(sessionId, { kinds: ['user_message'] })) {
    if (event.kind !== 'user_message') continue;
    if (event.messageId) known.add(event.messageId);
    lastTime = Math.max(lastTime, event.time);
  }
  return { known, lastTime };
}

/** One note per chat in ten minutes: a long history arrives in several batches, and each is the same gap. */
const GAP_NOTE_COOLDOWN_MS = 10 * 60_000;
const gapNotedAt = new Map<string, number>();
async function noteRecordGap(sessionId: string, conversationId: string, evidence: { messageId: string; time: number }): Promise<void> {
  const now = Date.now();
  const last = gapNotedAt.get(conversationId);
  if (last !== undefined && now - last < GAP_NOTE_COOLDOWN_MS) return;
  gapNotedAt.set(conversationId, now);
  logInfo(`recorder: session ${sessionId} adopted a page whose history holds a newer question the record never had (${evidence.messageId}); noting that the record may be incomplete`);
  await recordAppNote(sessionId, APP_NOTES.recordGap);
}

async function recordChatObservationsNow(
  conversationId: string,
  observations: readonly ChatObservation[],
  agent?: string | null
): Promise<{
  sessionId: string | null;
  stored: number;
  activity: { meaningful: boolean; working: boolean; terminal: boolean; at?: number; startedAt?: number; endedTurnId?: string };
  goalCandidates: Array<{ replyId: string; turnId: string; eventSeq: number }>;
}> {
  const activity: { meaningful: boolean; working: boolean; terminal: boolean; at?: number; startedAt?: number; endedTurnId?: string } = { meaningful: false, working: false, terminal: false };
  if (!recordingEnabled()) return { sessionId: null, stored: 0, activity, goalCandidates: [] };
  if (!conversations.has(conversationId)) {
    const lineage = await supersededLineage(conversationId);
    if (lineage) {
      const stored = await recordSupersededMessages(lineage, conversationId, observations);
      return { sessionId: lineage, stored, activity, goalCandidates: [] };
    }
  }
  let firstUser: ChatObservation | undefined;
  let pageTitle: ChatObservation | undefined;
  const explicitEnds = new Set<string>();
  const batchTurnStarts = new Map<string, number>();
  let batchUncertainEndId: string | null = null;
  // This batch is hot while ChatGPT is streaming. Collect the three facts needed before the
  // write loop in one pass instead of find + find + filter + map (the latter two also allocated
  // an intermediate array for every batch).
  for (const item of observations) {
    if (!firstUser && item.kind === 'user_message') firstUser = item;
    if (item.kind === 'conversation_title') pageTitle = item;
    if (item.kind === 'turn_start' && item.turnId) batchTurnStarts.set(item.turnId, item.time);
    if (item.kind === 'turn_end' && item.turnId) {
      explicitEnds.add(item.turnId);
      if (item.outcome !== 'completed' && item.outcome !== 'stopped') batchUncertainEndId = item.turnId;
    }
  }
  const sessionId = await sessionForConversation(
    conversationId,
    pageTitle?.text?.trim() || observedUserTitle(firstUser?.text),
    firstUser?.messageId ? firstUser.text : undefined,
    true
  );
  if (!sessionId) return { sessionId: null, stored: 0, activity, goalCandidates: [] };
  const live = conversations.get(conversationId);
  let stored = 0;
  let recoveredGoalSeen = false;
  const goalCandidates: Array<{ replyId: string; turnId: string; eventSeq: number }> = [];
  // Reload can lose or replace the page's turn id. The canonical message store keeps
  // the first exact owner of that stable assistant message through every revision.
  // Decide recovery from its committed result, never the replacement page's hint.
  // Only a turn already open before this batch qualifies; apply the end after all
  // observations so a newer turn or an explicit verdict cannot be overwritten.
  const recoverableTurns = new Set(live?.openTurns);
  // #2436: a page adopted after a gap republishes the chat's history. A question from that history that the
  // record has never held, and that is newer than every question it holds, is evidence the page was away.
  const gapBefore = observations.some((item) => item.kind === 'user_message' && item.messageId && item.authoredTime === true && item.authoredNow !== true)
    ? await recordedQuestions(sessionId) : null;
  let gapEvidence: { messageId: string; time: number } | null = null;
  let recoveredFinal: { turnId: string; time: number; seq: number; origin: number; native: boolean } | undefined;
  let terminalFinalAt: number | undefined;

  for (const item of observations) {
    const base = {
      time: item.time,
      source: 'extension' as const,
      ...(item.authoredAt !== undefined ? { authoredAt: item.authoredAt } : {}),
      ...(item.turnId ? { turnId: item.turnId } : {}),
      ...(agent ? { agent } : {})
    };
    switch (item.kind) {
      case 'model_selection':
        if (item.model) await observeSessionModel(sessionId, conversationId, item.model, item.time, item.reasoningEffort);
        break;
      case 'conversation_title':
        // Apply after canonical messages so legacy preview proof exists in either batch order.
        break;
      case 'user_message': {
        // A message with no ChatGPT identity cannot participate in the canonical transcript.
        // Dropping it is safer than minting a local id that can collide on reload.
        if (!item.messageId) continue;
        const written = await upsertMessageEvent(sessionId, {
          ...base,
          kind: 'user_message',
          message: await storeText(sessionId, item.text ?? '', MAX_USER_MESSAGE_CHARS, {
            kind: 'user_message',
            messageId: item.messageId
          }),
          ...(item.attachments?.length ? { attachments: item.attachments } : {}),
          ...(item.reaction !== undefined ? { reaction: item.reaction } : {}),
          ...(item.model ? { model: item.model } : {}),
          ...(item.parentId ? { parentId: item.parentId } : {}),
          ...(editReplacement(item.messageId) ? { replaces: editReplacement(item.messageId), replacesConfirmed: true as const }
            : item.parentId && item.parentExact === true ? await replacedQuestion(sessionId, item.messageId, item.parentId) : {}),
          ...(takeAutomaticReply(conversationId, item.text ?? '') ? { automatic: true as const } : {}),
          ...(conversationId ? { conversationId } : {}),
          messageId: item.messageId
        }, { preferTime: item.authoredTime === true, work: item.authoredNow === true });
        if (live) {
          if (item.authoredNow === true) {
            live.questionId = item.messageId;
            live.questionOrigin = written.event.origin ?? written.event.seq;
            const authoredAt = item.authoredTime === true ? written.event.time : written.event.authoredAt;
            if (authoredAt !== undefined) live.questionAt = authoredAt;
            else delete live.questionAt;
          } else if (item.authoredTime === true && live.questionId === item.messageId) {
            if (live.questionOrigin !== undefined) {
              if (live.questionAt === undefined) live.questionAt = written.event.time;
            } else if (live.turnId && live.turnStartedAt !== null && live.turnQuestionAt === undefined) {
              live.turnQuestionAt = written.event.time;
              if (live.pageRequest && !live.pageRequest.turnId && live.pageRequest.createAt !== undefined) {
                if (live.pageRequest.createAt >= written.event.time && live.pageRequest.createAt <= live.turnStartedAt &&
                    live.turnStartedAt - written.event.time <= 15_000) {
                  live.pageRequest.turnId = live.turnId;
                } else {
                  logInfo(
                    `request attribution: ${live.pageRequest.requestId} not bound to turn ${live.turnId}; ` +
                      'creation time is outside the question/turn-start window'
                  );
                }
              }
            }
          }
        }
        if (written.changed && gapBefore && gapBefore.known.size > 0 && item.authoredTime === true && item.authoredNow !== true &&
            !gapBefore.known.has(item.messageId) && written.event.time > gapBefore.lastTime && !gapEvidence) {
          gapEvidence = { messageId: item.messageId, time: written.event.time };
        }
        if (!written.changed) continue;
        if (item.authoredNow === true) {
          activity.meaningful = true; activity.at = Math.max(activity.at ?? 0, item.time);
          activity.working = true;
        }
        break;
      }
      case 'assistant_message': {
        if (!item.messageId) continue;
        const state = item.state ?? (item.final === true ? 'final' : 'streaming');
        // A reload can destroy the document-local generation id after this recorder already
        // made the only honest lifecycle verdict it could: unknown/failed/interrupted/stalled.
        // A new stable final reply is stronger evidence about Goal than that lost id, but an
        // old final seen merely by opening an idle chat is not. The prior uncertain boundary is
        // therefore the exact fence; the stable reply id is the durable exactly-once identity.
        const batchUncertainStartedAt = batchUncertainEndId
          ? batchTurnStarts.get(batchUncertainEndId) ??
            (live?.turnId === batchUncertainEndId ? live.turnStartedAt : null)
          : null;
        const priorUncertainStartedAt =
          live?.turnStartedAt === null &&
          live.lastTurnOutcome !== null &&
          live.lastTurnOutcome !== 'completed' &&
          live.lastTurnOutcome !== 'stopped'
            ? live.lastTurnStartedAt
            : null;
        const uncertainTurnStartedAt = batchUncertainStartedAt ?? priorUncertainStartedAt;
        const terminalActivity =
          state === 'final' &&
          (item.activeNow === true ||
            (uncertainTurnStartedAt !== null && item.time >= uncertainTurnStartedAt));
        const recoveredGoalEligible =
          state === 'final' &&
          !item.turnId &&
          live !== undefined &&
          uncertainTurnStartedAt !== null &&
          item.time >= uncertainTurnStartedAt;
        const goalEligible = item.goalEligible === true || recoveredGoalEligible;
        // A progress note of a turn that already ended is not new work, even reported as just
        // appeared: ChatGPT draws a finished turn's steps as one collapsed group, and the note
        // written before its tool calls can reach the page only then (2.1.48 release round). As
        // new work it kept Goal waiting for a newer final forever. A final, or a reopened turn, counts.
        // A turn whose view failed while thinking is reopened by its fresh note below, so that note is work,
        // and a streaming continuation still reported under its continued predecessor writes work into the live turn
        // only when the stored message itself is proven to belong to that continuation.
        const endedTurnNote = state !== 'final' && !!item.turnId && !!live &&
          live.knownTurnEnds.has(item.turnId) && !live.openTurns.has(item.turnId);
        const liveTurn = live?.turnId;
        const priorTurns = endedTurnNote && item.activeNow === true && !!liveTurn && liveTurn !== item.turnId
          ? (await getSession(sessionId))?.timelineTurns : undefined;
        const liveOrigin = priorTurns && liveTurn ? priorTurns[liveTurn]?.origin : undefined;
        const liveResponse = priorTurns && liveTurn ? responseTurnId(priorTurns, liveTurn) : undefined;
        const itemResponse = priorTurns && item.turnId ? responseTurnId(priorTurns, item.turnId) : undefined;
        const itemOrigin = priorTurns && itemResponse ? priorTurns[itemResponse]?.origin : undefined;
        let continuesIntoLiveTurn = false;
        if (liveOrigin !== undefined && liveResponse && itemOrigin !== undefined && item.turnId &&
            effectiveFinalTurnId(priorTurns, {
              kind: 'assistant_message', seq: liveOrigin, origin: liveOrigin, contentSeq: liveOrigin,
              time: item.time, turnId: item.turnId, final: false
            }) === liveResponse) {
          const boundaryEvents = await readRecentEvents(sessionId, 100, { kinds: ['assistant_message', 'user_message'] });
          const existing = boundaryEvents.find(
            (event): event is Extract<SessionEvent, { kind: 'assistant_message' }> =>
              event.kind === 'assistant_message' && event.messageId === item.messageId
          );
          if (existing && existing.final !== true && existing.state !== 'final') {
            const alreadyInLiveTurn = effectiveFinalTurnId(priorTurns, existing) === liveResponse;
            const steeredParentMatch = boundaryEvents.some(
              (event) =>
                event.kind === 'user_message' &&
                event.parentId === item.messageId &&
                (event.origin ?? event.seq) > itemOrigin &&
                (event.origin ?? event.seq) < liveOrigin
            );
            continuesIntoLiveTurn = alreadyInLiveTurn || steeredParentMatch;
          }
        }
        const lateNoteOfEndedTurn = endedTurnNote && !continuesIntoLiveTurn &&
          !(item.activeNow === true && await thinkingFailureToReopen(sessionId, live, item.time, item.turnId));
        const written = await upsertMessageEvent(sessionId, {
          ...base,
          kind: 'assistant_message',
          // Keep normal 15k–20k-token handoff-style answers inline rather than making the
          // local transcript itself look truncated while the continuation carries more.
          message: await storeText(sessionId, item.text ?? '', 256_000, {
            kind: 'assistant_message',
            messageId: item.messageId,
            providerMessageId: item.providerMessageId
          }),
          ...(item.renderedHtml
            ? {
                renderedHtml: await storeText(sessionId, item.renderedHtml, 120_000, {
                  kind: 'assistant_message',
                  messageId: item.messageId,
                  providerMessageId: item.providerMessageId
                })
              }
            : {}),
          messageId: item.messageId,
          state,
          final: state === 'final',
          ...(item.providerMessageId ? { providerMessageId: item.providerMessageId } : {}),
          ...(item.resolvedModel ? { resolvedModel: item.resolvedModel } : {}),
          ...(item.references ? { references: item.references } : {}),
          ...(goalEligible && state === 'final' ? { goalEligible: true } : {})
        }, {
          preferTime: item.authoredTime === true,
          work: item.activeNow === true && !lateNoteOfEndedTurn,
          observation: {
            time: item.time,
            ...(item.docId ? { docId: item.docId } : {}),
            ...(item.docSeq !== undefined ? { docSeq: item.docSeq } : {})
          }
        });
        if (lateNoteOfEndedTurn && item.activeNow === true && written.contentChanged) {
          logInfo(`session recorder: ${conversationId} reported a message of turn ${item.turnId} after that turn ended; kept in history, not counted as new work`);
        }
        const canonicalTurn = written.event.turnId;
        if (live && !live.turnId && live.questionOrigin !== undefined &&
            (written.event.origin ?? written.event.seq) > live.questionOrigin &&
            item.activeNow === true && item.authoredTime !== true && !lateNoteOfEndedTurn && !canonicalTurn &&
            (live.questionAt === undefined || written.event.authoredAt === undefined || written.event.authoredAt >= live.questionAt)) {
          delete live.questionId;
          delete live.questionOrigin;
          delete live.questionAt;
        }
        // A stopped partial answer stays streaming in history. Re-observing its
        // DOM after restart cannot renew work, nor can an old message borrow a
        // newer page turn. Preserve the revision while using its canonical owner
        // and the recorder's terminal boundary to decide activity.
        const [uncertainEnd] = canonicalTurn && !live?.turnId
          ? await readRecentEvents(sessionId, 1, { kinds: ['turn_start', 'turn_end', 'user_message'] }) : [];
        // A fresh exact interim can resume an uncertain failure without inventing
        // a new user turn. Old messages and explicit completed/stopped turns cannot.
        const resumedUncertainTurn = uncertainEnd?.kind === 'turn_end' && uncertainEnd.turnId === canonicalTurn &&
          uncertainEnd.outcome !== 'completed' && uncertainEnd.outcome !== 'stopped' && item.time > uncertainEnd.time;
        // HTML, provider identity and authored-time promotion revise history, not work.
        // In particular a post-failure Fiber backfill must not reopen the dead turn.
        const turns = canonicalTurn && written.event.kind === 'assistant_message' &&
          (state === 'final' || (written.contentChanged && item.activeNow === true && !!live?.turnId && canonicalTurn !== live.turnId))
          ? priorTurns ?? (await getSession(sessionId))?.timelineTurns : undefined;
        const effectiveTurn = written.event.kind === 'assistant_message' && turns
          ? effectiveFinalTurnId(turns, written.event)
          : canonicalTurn;
        const activeLiveTurn = live?.turnId;
        const sameLiveTurn = !!activeLiveTurn && (canonicalTurn === activeLiveTurn || effectiveTurn === activeLiveTurn ||
          (!!turns && !!canonicalTurn && responseTurnId(turns, effectiveTurn ?? canonicalTurn) === responseTurnId(turns, activeLiveTurn)));
        const workingActivity = written.contentChanged && !lateNoteOfEndedTurn && state !== 'final' && item.activeNow === true &&
          (!canonicalTurn || sameLiveTurn || resumedUncertainTurn) &&
          !(live?.turnStartedAt === null && (live.lastTurnOutcome === 'stopped' || live.lastTurnOutcome === 'completed'));
        const rejectedRetracted = written.event.kind === 'assistant_message' && written.event.retracted === true;
        const finishingTurn = canonicalTurn && sameLiveTurn ? activeLiveTurn : null;
        if (!rejectedRetracted && state === 'final' && written.event.kind === 'assistant_message' && finishingTurn && recoverableTurns.has(finishingTurn) &&
            !explicitEnds.has(finishingTurn)) {
          recoveredFinal = { turnId: finishingTurn, time: item.time,
            seq: written.event.finalContentSeq ?? written.event.origin ?? written.event.seq,
            origin: written.event.origin ?? written.event.seq, native: Boolean(written.event.providerMessageId) };
        }
        if (
          !rejectedRetracted &&
          written.event.kind === 'assistant_message' &&
          written.event.goalEligible === true &&
          state === 'final' &&
          written.event.messageId
        ) {
          goalCandidates.push({
            replyId: written.event.messageId,
            turnId: effectiveTurn ?? written.event.turnId ?? `reply:${written.event.messageId}`.slice(0, 200),
            eventSeq: written.event.origin ?? written.event.seq
          });
        }
        if (!rejectedRetracted && recoveredGoalEligible && live) {
          // This is an in-memory verdict for later call/reload decisions, not a fabricated
          // turn_end. The canonical message keeps goalEligible monotonically, so an HTTP 503
          // can still replay the same obligation even after this stronger final evidence wins.
          recoveredGoalSeen = true;
        }
        if (!written.changed) continue;
        if (state === 'final' && written.event.kind === 'assistant_message' && written.event.providerMessageId &&
            uncertainEnd?.kind === 'turn_end' && uncertainEnd.reason === 'thinking_failed' &&
            uncertainEnd.turnId === canonicalTurn && (written.event.finalContentSeq ?? written.event.seq) > uncertainEnd.seq &&
            live && !live.turnId && runningToolCalls(conversationId) === 0) {
          await appendEvent(sessionId, { ...base, kind: 'turn_end', turnId: canonicalTurn, outcome: 'completed',
            detail: 'the exact native final superseded the failed view' });
          live.lastTurnOutcome = 'completed';
          activity.endedTurnId = canonicalTurn;
          activity.terminal = true;
          activity.meaningful = true;
        }
        if (workingActivity && canonicalTurn &&
            await reopenThinkingFailure(sessionId, live, item.time, canonicalTurn)) {
          activity.terminal = false;
        }
        if (terminalActivity) terminalFinalAt = Math.max(terminalFinalAt ?? 0, item.time);
        if (workingActivity) { activity.meaningful = true; activity.at = Math.max(activity.at ?? 0, item.time); }
        if (workingActivity) activity.working = true;
        break;
      }
      case 'native_image': {
        // Native media is transcript content only. It does not renew activity, close a turn,
        // create a Goal candidate, or masquerade as a locally executed tool call.
        stored += await recordNativeImage(sessionId, item, base);
        continue;
      }
      case 'turn_trace': {
        // Presentation beside the log: no event, no activity, no work or completion evidence.
        if (item.turnId && item.trace && await writeTurnTrace(sessionId, item.turnId, item.trace, item.question)) notifyExtensionChanged(sessionId);
        continue;
      }
      case 'turn_messages': {
        if (!item.turnId || !Array.isArray(item.messageIds)) continue;
        const retracted = await retractTurnStreamingMessages(sessionId, item.turnId, item.messageIds, {
          observedAt: item.time,
          ...(item.docId ? { docId: item.docId } : {}),
          ...(item.docSeq !== undefined ? { docSeq: item.docSeq } : {}),
          ...(item.settled === true ? { settled: true } : {})
        });
        if (retracted > 0) {
          notifyExtensionChanged(sessionId);
          logInfo(`session recorder: ${conversationId} retracted ${retracted} discarded streaming message(s) in turn ${item.turnId}`);
        }
        continue;
      }
      case 'page_tool': {
        const newlyObserved = !!live && !!item.messageId && !live.pageTools.has(pageToolKey(item.messageId));
        const written = await recordPageTool(sessionId, live, item, base);
        if (!written) continue;
        if (newlyObserved && item.activeNow !== false && item.turnId && await reopenThinkingFailure(sessionId, live, item.time, item.turnId)) {
          activity.terminal = false;
          activity.working = true;
          activity.meaningful = true;
          activity.at = Math.max(activity.at ?? 0, item.time);
        }
        if (newlyObserved && item.activeNow !== false && item.turnId === live?.turnId && live.turnStartedAt !== null && item.time >= live.turnStartedAt) {
          // A new exact native thought/tool row is work for every model. A label
          // revision or a replay of its stable identity remains presentation only.
          activity.meaningful = true;
          activity.working = true;
          activity.at = Math.max(activity.at ?? 0, item.time);
        }
        break;
      }
      case 'chat_error': {
        if (item.reason === 'thinking_failed' && !item.turnId) continue;
        if (item.reason === 'stream_gone' && (!item.turnId || live?.turnId !== item.turnId ||
            await readCompletedFinal(sessionId, conversationId, item.turnId))) continue;
        // Reloads lose/remint document turn ids. A recoverable notice belongs to the
        // canonical question, not that document. Keep the original notice throughout
        // recovery; a genuinely new question gives the same error a new owner.
        const text = chatErrorMessageKey(item.text ?? '', item.recoverable === true);
        const hardLimit = item.reason === 'maximum_length' && item.recoverable === false &&
          item.blocking !== true && MAXIMUM_LENGTH_NOTICE.test((item.text ?? '').trim());
        if (hardLimit) {
          // A terminal banner can survive a document reload. The first typed notice
          // for this exact conversation and authored question owns that episode.
          const [boundary] = await readRecentEvents(sessionId, 1, {
            kinds: ['chat_error', 'user_message'], orderByOrigin: true, before: Number.POSITIVE_INFINITY,
            acceptEvent: event => event.kind === 'chat_error'
              ? event.conversationId === conversationId && event.reason === 'maximum_length' &&
                event.recoverable === false && event.blocking !== true &&
                typeof event.message?.text === 'string' && MAXIMUM_LENGTH_NOTICE.test(event.message.text.trim())
              : event.kind === 'user_message' && event.conversationId === conversationId && event.automatic !== true
          });
          if (boundary?.kind === 'chat_error') continue;
        }
        const question = item.recoverable === true ? await readLatestUserMessage(sessionId) : undefined;
        const recent = await readRecentEvents(sessionId, 32, { kinds: ['chat_error'], maxBytes: 256 * 1024 });
        // A history limit that keeps answering the same way is one notice, not one per retry: on
        // 2026-10-11 a throttled history wrote eight identical blocking notices in eight minutes. The
        // same limit is said again only after another blocking error came in between, or after half an
        // hour. A passing transport failure (a stream 404) does not change the limit, and repeating it
        // after each one still stacked the same notice (2026-10-12). Only the history limit (it carries
        // its Retry-After): the provider access dialog keeps being recorded again after 30 s, as before.
        const newest = recent.reduce<SessionEvent | undefined>((latest, event) =>
          event.kind === 'chat_error' && event.blocking === true && (!latest || event.seq > latest.seq) ? event : latest, undefined);
        if (item.blocking === true && Number.isFinite(item.retryAt) && newest?.kind === 'chat_error' && newest.blocking === true &&
            item.time - newest.time <= 30 * 60_000 &&
            chatErrorMessageKey(newest.message.text, newest.recoverable === true) === text) continue;
        if (!hardLimit && recent.some(event => event.kind === 'chat_error' && event.reason !== 'maximum_length' &&
            ((question && event.recoverable === true && event.seq > (question.origin ?? question.seq)) ||
            ((Math.abs(item.time - event.time) <= 30_000 ||
              (item.reason === 'thinking_failed' && event.reason === item.reason && event.turnId === item.turnId)) &&
            (item.blocking === true || (event.turnId ?? '') === (item.turnId ?? '')) &&
            (!question || event.seq > (question.origin ?? question.seq)))) &&
            (chatErrorMessageKey(event.message.text, event.recoverable === true) === text ||
              (item.recoverable === true && event.recoverable === true &&
                (item.reason === 'stream_gone' || event.reason === 'stream_gone'))))) continue;
        await appendEvent(sessionId, {
          ...base,
          kind: 'chat_error',
          ...(item.reason === 'thinking_failed' || item.reason === 'stream_gone' ? { reason: item.reason } : {}),
          ...(hardLimit ? { reason: 'maximum_length' as const, conversationId } : {}),
          ...(typeof item.recoverable === 'boolean' ? { recoverable: item.recoverable } : {}),
          ...(typeof item.blocking === 'boolean' ? { blocking: item.blocking } : {}),
          // The same bounds the bridge applies before it honors a Retry-After.
          ...(item.blocking === true && Number.isFinite(item.retryAt) && item.retryAt! > item.time &&
            item.retryAt! - item.time <= 24 * 60 * 60_000 ? { retryAt: item.retryAt } : {}),
          message: await storeText(sessionId, item.text ?? '', 2000)
        });
        activity.meaningful = true;
        break;
      }
      case 'turn_start':
        // Lifecycle without a durable local id is not a lifecycle boundary a later reader
        // can reconcile. In particular, a reloaded page once emitted an unnamed turn_end
        // between two named generations; accepting it cleared the live turn and made the
        // next observation open a third copy of the same ChatGPT response. Modern content.js
        // always mints/adopts a local id before announcing a start, so an unnamed boundary is
        // stale/legacy noise and must fail closed here as well.
        if (!item.turnId) continue;
        // /events is intentionally at-least-once. A response can be lost after commit, so the
        // service worker may replay the exact same local lifecycle id. Never turn that transport
        // retry into a second durable boundary or reopen a turn that already ended.
        if (live?.knownTurnStarts.has(item.turnId) || live?.knownTurnEnds.has(item.turnId)) continue;
        await appendEvent(sessionId, { ...base, kind: 'turn_start' });
        // Commit before publishing the lifecycle projection. If append rejects, the same
        // browser event remains eligible for its normal at-least-once retry.
        if (live) {
          const prior = live.recordingLineage;
          const continuing = live.turnId === null && prior?.continuing === true &&
            live.endedTurn?.turnId === prior.turnId && item.time >= live.endedTurn.endedAt && live.lastTurnOutcome === 'completed';
          live.recordingLineage = continuing ? prior : { turnId: item.turnId };
          live.recordingLineage.turnId = item.turnId;
          delete live.recordingLineage.continuing;
          if (continuing && prior.anchor) logInfo(
            `request attribution: continued recording context in ${conversationId}; explicit continued turn`
          );
          const questionAt = continuing ? undefined : live.questionAt;
          if (continuing) delete live.questionId;
          delete live.questionOrigin;
          delete live.questionAt;
          live.turnQuestionAt = questionAt;
          if (live.pageRequest && !continuing && !live.pageRequest.turnId &&
              live.pageRequest.createAt !== undefined && questionAt !== undefined) {
            if (live.pageRequest.createAt >= questionAt && live.pageRequest.createAt <= item.time &&
                item.time - questionAt <= 15_000) {
              live.pageRequest.turnId = item.turnId;
            } else {
              logInfo(
                `request attribution: ${live.pageRequest.requestId} not bound to turn ${item.turnId}; ` +
                  'creation time is outside the question/turn-start window'
              );
            }
          }
          live.knownTurnStarts.add(item.turnId);
          // Turn lifecycle is presentation/recovery state only in 1.8. It is never consulted
          // for MCP ownership, so a replayed journal timestamp cannot misattribute a call.
          live.turnStartedAt = item.time;
          live.turnId = item.turnId;
          live.openTurns.add(item.turnId);
          // A page-authored start is a new send; whatever end came before it is settled.
          live.turnRequestIds = new Set<string>();
          live.endedTurn = null;
        }
        // An accepted start can wake a reported worker; a later first capture of
        // its old interim cannot. Replayed starts never reach this point.
        activity.startedAt = Math.max(activity.startedAt ?? 0, item.time);
        activity.meaningful = true; activity.at = Math.max(activity.at ?? 0, item.time);
        activity.working = true;
        break;
      case 'turn_end': {
        // An unnamed end closes nothing durable and, worse, used to clear whichever named
        // turn happened to be live. Ignore it. A stale named end is still useful history for
        // the turn it names, but it must not tear down a newer active generation.
        if (!item.turnId) continue;
        const stopOverride = live?.knownTurnEnds.has(item.turnId) && item.outcome === 'stopped';
        if (live?.knownTurnEnds.has(item.turnId)) {
          // An explicit Stop can arrive after automation's interrupted end or a
          // failed view. The latest exact source may strengthen to stopped once;
          // an old stop must never close a new question or generation.
          if (!stopOverride || (live.turnId && live.turnId !== item.turnId)) continue;
          const [latest] = await readRecentEvents(sessionId, 1, { kinds: ['turn_start', 'turn_end', 'user_message'] });
          if (latest?.kind !== 'turn_end' || latest.turnId !== item.turnId ||
              latest.outcome === 'stopped' || item.time < latest.time) continue;
        }
        if (live?.turnId === item.turnId) {
          const [latest] = await readRecentEvents(sessionId, 1, { kinds: ['turn_start', 'turn_end'] });
          // A replay of the pre-reopen end cannot undo newer app-owned work.
          if (latest?.kind === 'turn_start' && latest.source === 'app' && latest.turnId === item.turnId &&
              latest.time >= item.time) continue;
        }
        await appendEvent(sessionId, {
          ...base,
          kind: 'turn_end',
          outcome: item.outcome ?? 'unknown',
          ...(item.outcome === 'completed' && item.providerMessageId ? { providerMessageId: item.providerMessageId } : {}),
          ...(item.outcome === 'failed' && item.reason === 'thinking_failed' ? { reason: item.reason } : {}),
          ...(item.detail ? { detail: item.detail } : {}),
          ...(item.continued === true ? { continued: true as const } : {})
        });
        // Anchor the response before closing it, even when no tool has run yet. Its next
        // continued turn may be the first place ChatGPT starts a hidden tool workflow.
        if (live?.turnId === item.turnId && item.outcome === 'completed' && item.continued === true) {
          captureRecordingContext(Math.min(item.time, Date.now()));
        }
        // As above, durable journal state owns idempotency; in-memory state follows it.
        if (live) {
          if (live.turnId === item.turnId || stopOverride) {
            if (item.outcome !== 'completed') live.recordingLineage = { turnId: item.turnId };
            else if (live.recordingLineage) {
              if (item.continued === true) live.recordingLineage.continuing = true;
              else delete live.recordingLineage.continuing;
            }
          }
          const endedStartedAt = live.turnId === item.turnId ? live.turnStartedAt : null;
          if (live.turnId === item.turnId || stopOverride) activity.endedTurnId = item.turnId;
          live.knownTurnEnds.add(item.turnId);
          live.openTurns.delete(item.turnId);
          live.lastTurnOutcome = item.outcome ?? 'unknown';
          live.lastTurnStartedAt = endedStartedAt;
          // A Stop request is not proof that the provider obeyed it. Preserve
          // exact request ownership through every page-local end; a canonical
          // final is checked separately before later work can reopen the turn.
          live.endedTurn =
            live.turnId === item.turnId
              ? { turnId: item.turnId, startedAt: endedStartedAt, endedAt: item.time, requestIds: live.turnRequestIds, outcome: item.outcome ?? 'unknown' }
              : null;
          live.turnRequestIds = new Set<string>();
          if (live.turnId === item.turnId) {
            if (live.questionOrigin === undefined) {
              delete live.questionId;
              delete live.questionAt;
            }
            delete live.turnQuestionAt;
            if (live.pageRequest && (live.pageRequest.turnId === item.turnId || live.pageRequest.at <= item.time)) {
              delete live.pageRequest;
            }
            live.turnStartedAt = null;
            live.turnId = null;
          }
        }
        if (item.outcome !== 'unknown') {
          activity.meaningful = true;
          activity.at = Math.max(activity.at ?? 0, item.time);
          activity.terminal = true;
        }
        break;
      }
    }
    stored++;
  }
  if (pageTitle) await promoteConversationTitle(sessionId, pageTitle.text, conversationId, true);
  if (gapEvidence) await noteRecordGap(sessionId, conversationId, gapEvidence);
  // Completion and delivery readiness are separate: retain the exact native final
  // while a tool drains. The input owner keeps its in-flight fence until sending is safe.
  // Reload republishes historical request-owned finals as activeNow, including HTML-only
  // revisions. They cannot retire current activity or its recovery deadline. Use the same
  // canonical completion verdict after the whole batch, including any newer question/work.
  const completion = recoveredFinal || terminalFinalAt !== undefined
    ? await readCompletedFinal(sessionId, conversationId, live?.turnId ?? recoveredFinal?.turnId) : null;
  if (terminalFinalAt !== undefined && completion) {
    activity.meaningful = true;
    activity.at = Math.max(activity.at ?? 0, terminalFinalAt);
    activity.terminal = true;
  }
  if (recoveredFinal && completion && live?.turnId === recoveredFinal.turnId && live.openTurns.has(recoveredFinal.turnId)) {
    const { turnId, time } = recoveredFinal;
    await appendEvent(sessionId, {
      time, source: 'extension', kind: 'turn_end', turnId, outcome: 'completed',
      detail: 'recovered from a final assistant message after the ChatGPT page reloaded',
      ...(agent ? { agent } : {})
    });
    // Commit before publishing, preserving the same late-tool evidence as an explicit end.
    live.openTurns.delete(turnId);
    live.knownTurnEnds.add(turnId);
    live.lastTurnOutcome = 'completed';
    live.lastTurnStartedAt = live.turnStartedAt;
    // Native message time may be its creation time, long before this final was observed.
    live.endedTurn = { turnId, startedAt: live.turnStartedAt, endedAt: Date.now(), requestIds: live.turnRequestIds, outcome: 'completed' };
    live.turnRequestIds = new Set<string>();
    live.turnStartedAt = null;
    live.turnId = null;
    activity.meaningful = true;
    activity.at = Math.max(activity.at ?? 0, time);
    activity.terminal = true;
    activity.endedTurnId = turnId;
    stored++;
  }
  if (recoveredGoalSeen && live) live.lastTurnOutcome = 'completed';
  notifyExtensionChanged(sessionId);
  return { sessionId, stored, activity, goalCandidates };
}

/** Records something the app itself decided, e.g. a saved handoff. */
/**
 * The timeline shows `t(key, args)` instead of the recorded sentence, so the arguments must hold everything the recorded
 * sentence does (it keeps 4000 characters). A note whose argument is longer than that is recorded without its key and shows
 * as recorded, in English, rather than shown cut short.
 */
const NOTE_ARG_LIMIT = 4000;
const fitsTranslation = (args: readonly string[] | undefined): boolean => (args ?? []).every(arg => typeof arg === 'string' && arg.length <= NOTE_ARG_LIMIT);

export async function recordNote(sessionId: string, text: string, continuation?: string, translation?: { key: string; args?: string[] }): Promise<void> {
  if (!recordingEnabled()) return;
  await appendEvent(sessionId, {
    time: Date.now(),
    source: 'app',
    kind: 'note',
    message: await storeText(sessionId, text, 4000),
    ...(continuation ? { continuation } : {}),
    ...(translation && fitsTranslation(translation.args) ? { key: translation.key, ...(translation.args?.length ? { args: translation.args } : {}) } : {})
  }).catch(() => undefined);
  notifyChanged(sessionId);
}

/** A note that can be shown in the person's language: its English sentence is recorded, its key and arguments beside it (#2343). */
export function recordAppNote(sessionId: string, key: string, args?: string[], continuation?: string): Promise<void> {
  return recordNote(sessionId, fillNote(key, args), continuation, { key, ...(args ? { args } : {}) });
}

/**
 * Records one app-owned status whose later snapshots replace its text in-place.
 *
 * The first durable snapshot owns chronology. Callers retain that anchor and reuse the
 * progress id, so a retry can move from trying to failed to successful without leaving three
 * contradictory rows in the transcript.
 */
export async function recordProgress(
  sessionId: string,
  progressId: string,
  text: string,
  anchor?: { seq: number; time: number },
  turnId?: string | null,
  finishControl?: { state: 'released' | 'notified' | 'decision'; conversationId: string; revision?: string; inputRevision?: string; workSeq?: number },
  reason?: 'helper_stop_unverified'
): Promise<{ seq: number; time: number } | null> {
  if (!recordingEnabled() || !progressId) return null;
  const time = anchor?.time ?? Date.now();
  // `turnId` is the turn this row happened inside, when the caller can name one. A row that
  // names its turn is a member of that turn on every reader — the desktop transcript and the
  // page's Overwrite alike — and sits in it chronologically like a tool call; a row that names
  // none belongs to no turn and is placed between turns instead.
  const event = await appendEvent(sessionId, {
    time,
    source: 'app',
    kind: 'progress',
    progressId,
    ...(finishControl ? { finishControl } : {}),
    ...(reason ? { reason } : {}),
    ...(anchor ? { origin: anchor.seq } : {}),
    ...(turnId ? { turnId } : {}),
    message: await storeText(sessionId, text, 4000)
  }).catch(() => null);
  if (!event) return null;
  notifyChanged(sessionId);
  return anchor ?? { seq: event.seq, time };
}

/**
 * Records a brokered message in the relevant agent's own session.
 *
 * Called twice per message and on purpose. `sent` goes into the sender's history when
 * the broker accepts it; `delivered` goes into the recipient's when the recipient
 * proves it received it. Without the second one a worker's report would live only in
 * the worker's session and the broker's volatile queue, so compacting the prime — the
 * exact thing Compact & Resume does while workers keep running — would produce a brief
 * that omits everything the workers had told it.
 *
 * A message can be offered several times before it is acknowledged; only the single
 * acknowledgement produces a `delivered` record, so retries never duplicate history.
 */
export async function recordAgentMessage(
  message: AgentMessage,
  delivery: 'sent' | 'delivered',
  ownerConversationId: string | null = null
): Promise<void> {
  if (!recordingEnabled()) return;
  const owner = delivery === 'sent' ? message.from : message.to;
  try {
    // A friendly agent id is unique only inside one active incarnation. Dormant histories are
    // intentionally allowed to each own their own `prime`/`worker-1`, so an acknowledged message
    // from an exact MCP caller must carry that conversation through instead of resolving the
    // same friendly id against whichever other prime happens to be active now.
    const conversationId = ownerConversationId ?? agentConversation(owner);
    // Broker reports are history, not evidence that a closed browser page returned.
    const sessionId = conversationId
      ? (await findSessionByConversation(conversationId, { includeHistorical: true }))?.id ?? await sessionForConversation(conversationId)
      : await ensureUnattributedSession();
    if (!sessionId) return;
    await appendEvent(sessionId, {
      time: delivery === 'sent' ? message.time : Date.now(),
      source: 'app',
      kind: 'agent_message',
      agent: owner,
      messageId: message.id,
      from: message.from,
      to: message.to,
      ...(message.fromRunId ? { fromRunId: message.fromRunId } : {}),
      message: await storeText(sessionId, message.text, MAX_MESSAGE_CHARS),
      delivery
    });
    notifyChanged(sessionId);
  } catch (err) {
    logWarn(`session recorder could not store an agent message: ${(err as Error).message}`);
  }
}

export async function recordHandoff(
  sessionId: string,
  handoffId: string,
  chars: number,
  reason: string,
  continuation?: string
): Promise<void> {
  await appendEvent(sessionId, {
    time: Date.now(),
    source: 'app',
    kind: 'handoff',
    handoffId,
    chars,
    reason,
    ...(continuation ? { continuation } : {})
  });
  notifyChanged(sessionId);
}

/**
 * Repairs the narrow crash window after a continuation WAL committed its prepared handoff
 * but before the session timeline published it.
 *
 * Normal publication is one append and does not pay for a journal scan. Recovery is rare and
 * must be idempotent: blindly appending an old recovered handoff would make it the session's
 * newest handoff again even when a later compaction already exists. Search by the durable
 * handoff id first, then append only when that exact semantic event is absent.
 */
export async function ensureHandoffRecorded(
  sessionId: string,
  handoffId: string,
  chars: number,
  reason: string,
  continuation?: string
): Promise<boolean> {
  const existing = await readEvents(sessionId, { kinds: ['handoff'] });
  if (existing.some((event) => event.kind === 'handoff' && event.handoffId === handoffId)) return false;
  await recordHandoff(sessionId, handoffId, chars, reason, continuation);
  return true;
}

/**
 * Called when a conversation page goes away.
 *
 * Browser lifetime owns the *binding* — which tab speaks for this conversation — and
 * nothing else. `pagehide` cannot tell a reload from a navigation from a real close, and
 * in every one of those cases ChatGPT keeps the server generation running while no page
 * is watching it. So a detach is not evidence about the turn, not even weak evidence:
 * synthesising a `turn_end` here closed the exact turn the recovery path was supposed to
 * reopen, and a closed turn can never be resolved by later real evidence. The open turn
 * stays open; the detach is recorded as a note, which the timeline shows without ending
 * anything, and recordChatObservations writes the real terminal when the chat comes back.
 */
export async function closeConversation(conversationId: string, dismissBrowserRecovery = false): Promise<void> {
  const live = conversations.get(conversationId);
  if (!live) {
    const known = dismissBrowserRecovery ? await findSessionByConversation(conversationId) : null;
    if (known) await endSession(known.id, true, conversationId);
    return;
  }
  if (live.turnStartedAt !== null) {
    await appendEvent(live.sessionId, {
      time: Date.now(),
      source: 'extension',
      kind: 'note',
      ...(live.turnId ? { turnId: live.turnId } : {}),
      message: await storeText(
        live.sessionId,
        'the ChatGPT page detached while this turn was still open; the turn stays open until real evidence ends it',
        4000
      )
    }).catch(() => undefined);
  }
  conversations.delete(conversationId);
  await endSession(live.sessionId, dismissBrowserRecovery, conversationId);
  notifyExtensionChanged(live.sessionId);
}

/**
 * Points the live recorder at the ChatGPT conversation that has replaced this session's.
 *
 * The in-memory half of the Compact & Resume commit. Chat B is a different page, so
 * everything that describes the *page* starts empty — its open turns and page-native row
 * identities belong to chat A's DOM and would otherwise contaminate B's first observations.
 * Everything that describes the *session* —
 * which is to say the session id itself, and through it the whole recorded history — is
 * exactly what does not move.
 *
 * Chat A's entry is dropped outright. A stale tab still sitting on A must not go on
 * appending into a session that has moved; without the mapping its next observation starts
 * a fresh session of its own, which is the honest outcome.
 *
 * Recovery can publish the move again after its durable completion write failed. If B
 * already has this session's recorder, preserve B's own turns and page identities.
 * Only initialize when B does not already have that recorder.
 */
export function rebindConversation(sessionId: string, fromConversationId: string, toConversationId: string): void {
  const previous = conversations.get(fromConversationId);
  if (previous?.sessionId === sessionId) conversations.delete(fromConversationId);
  if (conversations.get(toConversationId)?.sessionId !== sessionId) conversations.set(toConversationId, {
    conversationId: toConversationId,
    sessionId,
    turnStartedAt: null,
    turnId: null,
    openTurns: new Set<string>(),
    knownTurnStarts: new Set<string>(),
    knownTurnEnds: new Set<string>(),
    lastTurnOutcome: null,
    lastTurnStartedAt: null,
    turnRequestIds: new Set<string>(),
    endedTurn: null,
    pageTools: new Map()
  });
  lastActiveSessionId = sessionId;
  notifyChanged(sessionId);
}

/**
 * Detaches a session from everything still pointing at it, before it is deleted.
 *
 * Deleting a session whose ChatGPT tab is still open used to leave the conversation
 * mapped to a folder that no longer existed, so the next observation from that tab
 * appended into nothing and recording for that chat silently stopped. Forgetting the
 * mapping means the next event starts a fresh session instead, which is the only
 * outcome that keeps recording alive.
 */
export function forgetSession(sessionId: string): string[] {
  const affected: string[] = [];
  for (const [conversationId, entry] of conversations) {
    if (entry.sessionId !== sessionId) continue;
    conversations.delete(conversationId);
    affected.push(conversationId);
  }
  if (unattributedSessionId === sessionId) unattributedSessionId = null;
  if (lastActiveSessionId === sessionId) lastActiveSessionId = null;
  if (affected.length > 0) {
    logInfo(`session ${sessionId} deleted while live; ${affected.length} conversation(s) will start a new session`);
  }
  return affected;
}

/** Rough token estimate for a session, from the text actually stored. */
export async function sessionTokens(sessionId: string): Promise<number> {
  const summary = await getSession(sessionId);
  return summary?.estimatedTokens ?? 0;
}

export function estimate(text: string): number {
  return estimateTokens(text);
}

/** Test seam. */
export function resetRecorderForTests(): void {
  resetCorrelationRegistryForTests();
  conversations.clear();
  gapNotedAt.clear();
  observationChains.clear();
  sessionInitializations.clear();
  pendingOrigins.clear();
  unattributedSessionId = null;
  unattributedInitialization = null;
  requestRecordings.clear();
  sessionRecordings.clear();
  pendingRecordings.clear();
  lastActiveSessionId = null;
  if (attributionRepairTimer) {
    clearTimeout(attributionRepairTimer);
    attributionRepairTimer = null;
  }
  attributionRepairRequested = false;
  attributionRepairChain = Promise.resolve();
  fullAttributionRepair = false;
  repairRequestIds.clear();
  repairBuckets.clear();
  provisionalScans.clear();
  attributionRepairRetryUsed = false;
  agentConversationLookup = () => null;
  agentBinder = () => undefined;
  // The attribution listener is deliberately not cleared here: it belongs to the bridge's
  // start/stop lifecycle, and a recorder reset between tests must not silently unwire it.
  if (notifyTimer) {
    clearTimeout(notifyTimer);
    notifyTimer = null;
  }
  changedSessions.clear();
  changedNonExtensionSessions.clear();
  lastNotifyAt = -Infinity;
}

export type { SessionSummary, SessionEvent };
