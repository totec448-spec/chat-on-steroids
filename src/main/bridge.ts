import { modelSelectionDiagnostic, type ModelSelectionDiagnostic } from '../shared/model-selection-diagnostic.js';
import { nextWorkerArchive, onWorkerChatReady, readyForWake, settleWorkerArchive } from './worker-archive.js';
import { considerTurnRotation, noteRotationDeclined, noteStopFallback, stopFallbackDue, type RotationDeps } from './turn-rotation.js';
import { armRotationFence, clearRotationFence, FENCE_MS, restoreRotationFences, rotationFenced, rotationFenceTurn } from './rotation-fence.js';
import { clearOwedContinue, noteOwedActivity, noteOwedContinue, type OwedDeps } from './owed-continue.js';
import { conversationProgress } from './session/progress.js';
import { cosSignInTransfer, SignInTransferError } from './cos-browser/sign-in-transfer.js';
import { externalBrowserProof, noteExternalInstalled, noteExternalSignedIn, resetBrowserProofForTests } from './browser-proof.js';
import { notePluginInstalled, notePluginMissing } from './connector-proof.js';
import { connectorNames } from '../shared/connector-names.js';
import { connectorApps, conversationCreatedAt, noteAppSightings, type AppSighting } from './connector-identity.js';
import { messageReaction } from '../shared/message-reaction.js';
import { browserControl } from './browser-control.js';
import type { BrowserResult } from '../shared/browser-control.js';
import { goalErrorKey, goalErrorMessage } from '../shared/goal-errors.js';
import { MAX_CHATGPT_MESSAGE_CHARS, userPromptText } from '../shared/user-prompt.js';
import { CONVERSATION_DELETED, MAXIMUM_LENGTH_NOTICE } from '../shared/chat-error.js';
import { prepareSessionPrompt } from './session/prompt.js';
import { NEW_CHAT, noteAutomaticReply } from './session/automatic-replies.js';
import { pendingChatModelRequest, observeChatModels, requestChatModels, wantsSelectionCatalog, observeSelectionCatalog } from './chat-models.js';
import { resumeModelSelection, wakeModelSelection } from './resume-model.js';
import { isDeliberateEffort, isProModel } from '../shared/chat-models.js';
import { supportsFinishAutomation } from '../shared/finish.js';
import { injectedUserMessage, recordedRequestTurn, responseTurnId, type TimelineTurns } from '../shared/chronology.js';
import type { SessionSummary } from '../shared/session.js';
import { STUCK_SUMMARY_MS } from '../shared/session.js';
import { messageReferences } from '../shared/session.js';
import { turnTrace } from '../shared/turn-trace.js';
import { checkAutomaticSend, SEND_CHECK_RETRY_MS } from './send-check.js';
import { publishBrowserDecision, authorizeBrowserInput, sessionInputPolicy, collectRecordedBrowserDecision, fileRotationInput, fileRotationContinueAfterStop, rotationDelivery, withdrawUnsentRotation, type InputActivity } from './session/input.js';
import { afterCallsAnswered, callHoldOpen, holdCalls } from './rotation-hold.js';
import { authorizedPluginRefreshPublications, hasRequestedPluginRefresh, pendingPluginRefreshes, claimPluginRefresh, requireManualPluginRefresh, completePluginRefresh, failPluginRefresh } from './plugin-refresh.js';
import { attachBrowserWake, wakeActivityWork, wakeBrowserWork } from './browser-wake.js';
import { noteRouteExistingChatSend, tunnelRouteSettling } from './tunnel/route-settle.js';
import { noteChatgptProjects } from './chatgpt-project-catalog.js';
import { armProjectCreate, bindChatToLinkedProject, claimProjectCreate, completeProjectCreate, failProjectCreate, getProject, markProjectGone, pendingProjectCreates } from './projects.js';
import { wakeBrowserUrl } from './browser-startup.js';
let browserWake: ReturnType<typeof attachBrowserWake> | null = null;
import { browserWindowBounds, currentBrowserWorkArea } from './browser-window-layout.js';
export { setBrowserWorkArea } from './browser-window-layout.js';
import { pendingBrowserPreferenceRequest, acknowledgeBrowserPreferences } from './browser-preferences.js';
import { acceptWebChatTitle, offerWebChatTitleCheck } from './web-chat-title.js';
import { sessionFinishHeld, releaseSessionFinish, getSessionFinishDraft, sessionFinishWaiting } from './session/finish.js';
import { observeUsage } from './session/usage.js';
import { inBrowserDelivery, automaticSendKind, heldBySendCheck, holdInputForSendCheck, pendingBrowserInputs, claimBrowserInput, acknowledgeBrowserInput, bindBrowserInputProject, failBrowserInput, lostBrowserOpening, completeBrowserDecision, listInputs, fileSilenceInput, fileRecoveryInput, advanceRecoveryInput, hasQueuedAfterTurnInput, inputBeforeGoal, pendingQueuedPickups, queuedInputOfferBlocker, continueAsOrdinaryMessage, recordQueuedPickupAttemptNow, syncQueuedPickupRecoveryNow, deferSilenceInput, revokeSilenceInputs, withdrawOwnContinuesAfterStop, endRecoveryInput, failBranchInput, retryUnclaimedInput, failInputsForDeletedConversation, ownUnsentTexts, ownSentResidue, retireMismatchedRecoveryInput, noteInputHeld } from './session/input.js';
/**
 * The local bridge between the Chrome extension and this app.
 *
 * A second loopback server, separate from the MCP endpoint, because the two have
 * opposite requirements: the MCP endpoint refuses any browser origin on purpose,
 * while this one exists to be called by a browser extension.
 *
 * What keeps it safe:
 *   · 127.0.0.1 only, never 0.0.0.0
 *   · the only unauthenticated routes are /hello (a fixed identifying string) and
 *     /pair, which issues the token to a caller on 127.0.0.1 — see the route for what
 *     that deliberately does and does not buy
 *   · every other route needs the bearer token issued by /pair, compared in
 *     constant time, and stored encrypted rather than in config.json
 *   · the Origin must be a chrome-extension:// (or Firefox's moz-extension://) origin, so a web page cannot drive it
 *   · bodies are capped and requests are rate limited
 *
 * It accepts ChatGPT observations and returns summaries/queued commands. Direct browser
 * RPCs only hand out kernel-admitted commands to the paired extension; a page cannot
 * submit an action, read a local file, run a process or change a permission here.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { BridgeStatus, CompanionDiagnostics, CompanionEnvironment, CompanionPageDiagnostics, CompanionTabDiagnostics, CompanionTraceEntry } from '../shared/types.js';
import { BROWSER_PICKUP_ATTEMPT_LIMIT, BROWSER_PICKUP_BACKOFF_MS, BROWSER_PICKUP_MAX_ATTEMPTS, BROWSER_PICKUP_SLOW_MS, browserPickupDelay, recoveryBusyMs } from '../shared/recovery.js';
import { CHAT_ACTIVE_MS, CHAT_SILENCE_MS, continuationMarkerOf, isReasoningEffort, normalizedToolOutcome, toolCallSummary, unescapeMarkdown,
  type ReasoningEffort, type SessionEvent, type SessionOrigin, type StoredText, type ToolCallRecord } from '../shared/session.js';
import { blockedChatIds, isChatBlocked, chatBlockedAt } from './session/blocked-chats.js';
export { CHAT_ACTIVE_MS, CHAT_SILENCE_MS } from '../shared/session.js';
import { extensionAppearance } from './extension-appearance.js';
import { effectiveCapabilities, getConfig, updateConfig } from './config.js';
import { BROWSER_BRIDGE_AUTO_PORTS } from '../shared/browser-bridge.js';
import { bridgePortSelection } from './bridge-ports.js';
import { isNewer, type Config } from '../shared/types.js';
import type { PluginSurface } from '../shared/plugin-refresh.js';
import { getSecret, secureStorageStatus, setSecret } from './secrets.js';
import {
  acceptGoalReplyNow,
  astraFinishOnly,
  loopAfterTurnFor,
  loopReplyHasAuthority,
  deferSilenceGoalReplyNow,
  claimGoalRecoveryStopNow,
  ackGoalDraftNow,
  applyGoalSwitch,
  beginGoalDraft,
  discardPreparedGoalDraft,
  draftOpeningMessage,
  REQUEST_TIMEOUT_MS,
  goalKeyPresent,
  registerGoalDecisionChat,
  isGoalDecisionChat,
  goalProgressFor,
  goalDraftBusy,
  goalArmedFor,
  GOAL_HOLD_TOOLS,
  goalObjectiveFor,
  goalPendingReplyFor,
  goalReplySourceTurn,
  consumeGoalReplyForInputNow,
  goalSwitchFor,
  goalViewFor, goalOutcomeFor,
  pendingGoalReplies,
  recordGoalPickupAttemptNow,
  syncGoalPickupRecoveryNow,
  retireGoalDrafts,
  goalDraftNeedsIntervention,
  retireGoalDraftsFor,
  setGoalReplyActiveNow,
  withdrawSilenceGoalReplyNow,
  setGoalObjectiveNow,
  setGoalSwitchNow,
  startGoalDraft,
  onGoalChange
} from './goal.js';
import { logInfo, logWarn } from './logger.js';
import { userRequestFound } from './user-request-files.js';
import type { UserRequestView } from '../shared/user-requests.js';
import { markStartup } from './startup-timing.js';
import {
  closeConversation,
  liveConversations,
  noteChatOrigin,
  onNonExtensionSessionChange,
  recordAgentMessage,
  recordChatObservations,
  recordRequestEvidence,
  notifyChanged,
  recordNote,
  recordProgress,
  ResumeDestinationPendingError,
  endUnreachableTurn,
  restoreRecordedConversation,
  setCallAttributionListener,
  type ChatObservation,
  type PageCallEvidence
} from './session/recorder.js';
import { noteRequestTraces, type RequestTrace } from './session/request-trace.js';
import { noticeApprovalWaiting, noticeChatStopped } from './stuck-notice.js';
import { approvalAnswerFor, approvalCardWaiting, noteApprovalCard, parseApprovalCard, parseApprovalResult, resetApprovalWaits, settleApprovalAnswer, type ApprovalWaitDeps } from './approval-wait.js';
import { APPROVAL_PROGRESS_PREFIX, APPROVAL_REPAIR_DEFERRED_TEXT, APPROVAL_WAITING_TEXT } from '../shared/approval-wait.js';
import {
  autoCompactionReady,
  autoCompactionCoolingDown,
  automaticCompactionAllowed,
  conversationWasSuperseded,
  findSessionByConversation,
  getSession,
  readSessionPlan,
  readSessionUserRequests,
  indexedSessions,
  listUsageSessions,
  readRecentEvents,
  readLatestUserMessage,
  readRecoveryBoundary,
  readCompletedFinal,
  turnHasMcpCall,
  deliveredQuestionInWorkingChat,
  readActivityEvents,
  readHydratedActivityCall,
  sessionDurableModifiedAt,
  turnEndedDurably,
  requestTurnOwnershipCutoff
} from './session/store.js';
import { inFlightMcpRequests, inFlightToolCalls, onRunningToolChange, runningToolCalls, runningToolConversations, runningToolProgress, sentResults, settlingToolCalls } from './mcp/call-context.js';
import { automaticSendRefusal, chatsAtOnceStatus, noteChatLimit, restoreChatsAtOnce, setWorkingChatsSource } from './chats-at-once.js';
import { nativeHandoffPrompt } from './session/handoff-prompt.js';
import { DEFAULT_HANDOFF_PROMPT } from '../shared/handoff.js';
import { briefShortfall, recordedRecoveryPacketBudget, resumeBootstrapText } from './session/handoff.js';
import { buildRecordedRecoveryBrief } from './session/recovery-handoff.js';
import { ownCoreHint,
  PRIME_ID,
  agentConversation,
  agentForConversation,
  agentInfoForOwnedConversation,
  liveAgentForOwnedConversation,
  primeForOwnedConversation,
  agentForOwnedConversation,
  isWorkerConversation,
  isModelSlug,
  bindConversation,
  claimWorkerRevival,
  closableWorkerConversations,
  activeRunIds,
  swarmRunning,
  adoptLateWorker,
  failAgent,
  LATE_START_WINDOW_MS,
  finishSilentCeilingWorker,
  WORKER_SILENCE_MS,
  failWorkerRevival,
  finishWorkerConversation,
  noteWorkerRevived,
  onReviveRequest,
  onSpawnRequest,
  onSwarmChange,
  onSwarmEnd,
  pendingWorkerRevivals,
  pendingWorkerSpawns,
  primeConversationGone,
  primeConversation,
  workerBootstrapWorktreeIdentity,
  requestWorkerRevivals,
  rollbackWorkerRevivalClaim,
  releaseQuiescentRun,
  retiredWorkerForConversation,
  waitingForSubAgents,
  reviewerHoldUntil,
  sleepSilentWorkers,
  notePageGenerating,
  occupiesSlot,
  sleepWorker,
  stageQueuedWorkerRevivals,
  swarmState,
  swarmTransferActive,
  noteAgentAlive,
  noteAgentContextTokens,
  reactivateSilentCeilingRunForTerminal,
  persistCriticalSwarmNow,
  stageWorkerConversationFinish,
  workerConversationGone,
  workerRevivalDeliveredSince,
  type WorkerRevival
} from './agents.js';
import { reviewWaitUntil } from './goal-reviewer.js';
import { lookupWorkerWorkspace, validateWorkerWorkspaceLease } from './worktrees/index.js';
import {
  abortContinuation,
  abortContinuationNow,
  abortContinuationSourceBeforeSendNow,
  attachRecordedRecoveryNow,
  attachSummary,
  beginContinuationDestinationSendNow,
  beginContinuationSourceSendNow,
  bindContinuationDestinationMessageNow,
  bindContinuationSourceMessageNow,
  claimContinuationNow,
  continuationClaimedBy,
  commitContinuationResult,
  CONTINUATION_TTL_MS,
  continuationByToken,
  abandonedSourceReceipt,
  latestAbandonedSourceReceipt,
  continuationForSession,
  pendingContinuations,
  supersededSourceConversations,
  dispatchContinuationDestinationSendNow,
  dispatchContinuationSourceSendNow,
  releaseUndeliveredSourceDispatchNow,
  normalizeProjectId,
  openContinuationNow,
  reopenWithHandoffNow,
  savedSummaryUsable,
  releaseContinuationDestinationSendNow,
  recoverContinuationFromRecordedBootstrap,
  repairPrimeFromResumeShadow,
  resetContinuationsForTests,
  sendUnattempted,
  type ContinuationSendState
} from './session/continuation.js';
import type { ContinuationView } from './session/continuation.js';
import { noteResumeOpening } from './session/resume-gate.js';
import { readDurable, writeDurableNow, writeDurableSoon } from './durable.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from './version.js';
import { conversationHasMcpCallSince, readHandoff, readHandoffResponse, readSelectedHandoffAnswer, saveRecoveryInstructions } from './session/store.js';
import { sessionWorkingAt } from '../shared/session-activity.js';
import { requestCorrelation } from './session/correlation.js';
import { completeImageExport, IMAGE_EXPORT_BODY_BYTES, pendingImageExports } from './image-export.js';
import { bindAgentWorkspace } from './workspace.js';
import { extensionUpdateOffer, prepareExtensionUpdate, shippedExtensionBuild } from './extension-path.js';

/** Fixed candidates so the extension can find the app without being told a port. */
export const DEFAULT_PORTS = BROWSER_BRIDGE_AUTO_PORTS;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Durable settled-turn orphan safety net. */
export const STALE_SWARM_MS = 2 * 60_000;
/**
 * How long an open ChatGPT turn may produce no new durable activity before one reload.
 *
 * A turn start establishes the open-turn grant. New assistant text, native activity, errors and
 * attributed tool calls move its deadline; empty page/status polling does not. A formal turn end
 * removes it. This is deliberately conversation-scoped rather than agent-scoped, so an ordinary
 * long-running chat receives the same recovery as a Prime or Worker.
 */
/** Per-conversation floor between browser reload/open actions, regardless of why they were requested. */
export const BROWSER_RECOVERY_COOLDOWN_MS = 3 * 60_000;
/**
 * How many times one chat's suspended tab is reloaded while its revived page shows no activity at all (#2357). Each reload
 * restarts the page's own ten-minute no-progress clock, so a turn that never answers was reloaded every cooldown for hours.
 * Real activity from the page buys a fresh budget.
 */
export const STALLED_RELOAD_LIMIT = 5;
const stalledReloads = new Map<string, number>();
/** Navigation normally settles within seconds; retry after 20 seconds without stacking reloads. */
export const NAVIGATION_RECOVERY_COOLDOWN_MS = 20_000;
const STALE_SWARM_SWEEP_MS = 30_000;
/** /events batches currently between parse and durable/session+worker lifecycle completion. */
let observationWritesInFlight = 0;
/** Requests allowed per rolling minute, across all routes. */
const RATE_LIMIT = 900;

/**
 * How long the app waits for the tab it opened to do the job, before failing it.
 *
 * A deadline, not a retry interval. One command is one delivery: the app opens the exact
 * chat, and this is how long that page has to redeem the marker, type the bootstrap and
 * report which conversation it landed in. Long enough for a tab to open, ChatGPT to finish
 * loading and the composer to accept text on a slow machine. A redeemed resume may keep waiting
 * only while its existing continuation is still alive; that continuation already has its own TTL.
 *
 * What happens when it runs out is `drop()`, which is an ending rather than another go:
 * the continuation is aborted and the session stays in the chat it is already in, or the
 * worker slot is failed and the prime is told. Someone who wants to try again presses the
 * button again — one press, one chat — where a background retry loop produced tabs minutes
 * after everybody had stopped expecting them.
 */
export const COMMAND_DEADLINE_MS = 90_000;
/** A missing redemption ends this one opening attempt; it never licenses another tab.
 * The absolute invitation lifetime also bounds commands waiting behind another bootstrap.
 * 120 s: it was 20 s, then 45 s (a fresh tab takes about 15 s at the 90th percentile, and two worker
 * tabs beside other tabs both missed 20 s, VM 2026-10-06). 45 s still cut off real runs: two
 * reports (#2270, #2298) show fresh workers failed at exactly 45 s, 15 s before the 60 s fallback
 * tab could run, and a worker that did start on the same machine took 62 s to its first call. */
export const WORKER_REDEEM_MS = 120_000;
/** Absolute fresh-worker lifetime from the invitation: page redemption, then the ordinary page/send deadline. */
export const WORKER_BOOTSTRAP_LIMIT_MS = WORKER_REDEEM_MS + COMMAND_DEADLINE_MS;
/**
 * How long a worker's page that reported Send has for its receipt (#1086). On a loaded machine
 * pages said "sending the task" and the app gave the workers up at the ordinary deadline anyway,
 * while their chats received the task. The page is told this deadline in the step's reply.
 */
export const WORKER_SENDING_GRACE_MS = 120_000;
/** A worker may occupy the broker's `waking` state for one short, absolute attempt. */
/**
 * How long the browser has to prove it typed a wake into a sleeping worker's chat.
 *
 * The browser learns about a revival on its next `/status` pass, whose alarm has a
 * thirty-second floor, then has to focus or reopen the tab and type — and several wakes
 * from one prime message go one at a time. At thirty seconds the third of three was being
 * dropped as "waiting too long" while the text was on its way into the chat.
 * Slow successful pickups have since been reported near the ordinary ninety-second
 * deadline. Keep one absolute three-minute wake attempt; redeem never renews it and
 * expiry does not authorize another send.
 */
export const REVIVAL_DEADLINE_MS = 3 * 60_000;
/**
 * How long a delivered wake may go without the worker's first exact tool call.
 *
 * Delivery proves the text is in the chat; it does not prove the model has read it, and a
 * worker carrying a large context routinely thinks for a minute before its first call. So a
 * delivered wake gets the same silence budget a working worker gets before it is judged
 * asleep. The old thirty seconds ran out while the woken model was still reading: the app
 * told the prime "could not be woken", put the worker back to sleep, parked the run when
 * that was the last slot, and then refused the worker's first call as a dormant chat — after
 * which the prime re-sent the work, spawned replacements, and told everyone to stop.
 */
export const REVIVAL_ACTIVITY_MS = REVIVAL_DEADLINE_MS + WORKER_SILENCE_MS;
/**
 * Past this age an ordinary bootstrap/restored command is stale, not pending. Worker revivals
 * use the shorter deadline above because their slot is already reserved while they are waking.
 */
const COMMAND_TTL_MS = 30 * 60_000;
const MAX_COMMANDS = 20;
const MAX_COMMAND_RECEIPTS = 64;
const COMMANDS_STATE = 'bridge-commands';
/**
 * Durable explicit-disconnect marker stored in the bridge credential slot itself.
 *
 * Generated bridge tokens are base64url, so `!` can never collide with a real credential.
 * Keeping the latch in the same encrypted, serialized secret store makes revocation and
 * pairing one source of truth across app restarts instead of inventing a second state file
 * that could disagree with the token after a crash.
 */
const BROWSER_DISCONNECTED = '!browser-disconnected';
let browserCredentialEpoch = 0;
let browserCredentialQueue: Promise<void> = Promise.resolve();
function withBrowserCredentials<T>(operation: () => Promise<T>): Promise<T> {
  const work = browserCredentialQueue.then(operation, operation);
  browserCredentialQueue = work.then(() => undefined, () => undefined);
  return work;
}

/**
 * How recently a ChatGPT tab must have talked to this app to count as open.
 *
 * Every open tab polls /activity for its own conversation every few seconds, whether or
 * not anything is happening in it, so this is a direct observation rather than an
 * inference. Generous enough to survive a throttled background tab missing a couple of
 * polls.
 */
/**
 * How recently the extension must have been heard from for "which chats are open" to
 * be a question this app can answer at all.
 *
 * Distinct from the above on purpose: silence from one conversation means that chat is
 * closed only if the browser half is otherwise talking to us. Silence from the whole
 * extension means we know nothing, and the multi-agent broker treats those two cases
 * very differently before ending somebody's run.
 */
const BROWSER_PRESENT_MS = 60_000;

/**
 * What the extension is asked to do: open a ChatGPT chat and type one message into it.
 *
 * Three kinds. Two of them open a *new* chat; `revive` is the one that deliberately does not.
 *
 * There used to be a general "type into an existing conversation" command, and it was removed
 * for good reasons: it was used to nudge workers the app had already given up on and to tell a
 * doomed worker its run was over, and both were ways of driving a chat the app does not own on
 * the strength of a guess about what was happening inside it. `revive` is not that. It is
 * addressed to one exact conversation this app opened itself and has kept bound to a worker
 * slot ever since; it carries the prime's own words, in a run that prime is still running; and
 * it happens only because that prime asked for it in a tool call this app authenticated. The
 * chat is reopened because the worker in it is being given more work, which is the whole of
 * what a sleeping worker is for.
 *
 * Only the *spec* is kept, never the finished text. A resume's text belongs to the
 * continuation transaction, which hands it over exactly once; a revival's is whatever that
 * worker's inbox holds at hand-out time. Building both there is what keeps that true.
 */
type CommandSpec =
  | {
      type: 'worker';
      agent: string;
      task: string;
      /**
       * Requested ChatGPT model slug for the worker's fresh chat, or null for the account
       * default. URL-level only: it selects which model the opened chat uses and is never
       * typed into the chat or shown to the model.
       */
      model: string | null;
      /**
       * Requested reasoning level for the worker's fresh chat, or null to inherit.
       *
       * Forwarded as declared creation intent on the open URL, independently of model:
       * setting a level never selects or changes the model. The app reports the requested
       * value; only the chat's own picker state proves what ChatGPT applied.
       */
      reasoningEffort: ReasoningEffort | null;
      runId: string;
    }
  /**
   * Waking a sleeping worker in the chat it already has.
   *
   * `conversationId` is the target and the fence at once: the page has to already be showing
   * that exact chat before anything is typed, so a revival cannot be redirected into a fresh
   * composer, into another worker's chat, or into whatever the user happened to open. `runId`
   * stops a revival left over from a retired incarnation from ever reaching the same friendly
   * worker id in a later run.
   */
  | {
      type: 'revive';
      agent: string;
      conversationId: string;
      runId: string;
      /**
       * Which wake this is: the prime messages it exists to put into that chat.
       *
       * Without it a revive command names a worker and nothing else, and two wakes of the same
       * worker are byte-identical specs — so the second folds into the first by the dedupe
       * below and inherits a lease, an owner and a delivery marker that belong to a send that
       * already happened. A worker can be woken, call, finish and be woken again well inside
       * one command's life, and that second wake is a different piece of work every time: no
       * two wakes can carry the same messages, because `beginRevival` only ever runs on a
       * `sleeping` worker and delivery marks what it offered. So this is the identity, the
       * supersede test and the same-wake dedupe all at once.
       */
      wake: string;
    }
  /**
   * The replacement chat for a Compact & Resume.
   *
   * Carries the continuation's token rather than the brief: the transaction owns the text,
   * decides whether this command may still have it, and is the only thing that can say the
   * move happened. Keyed by session, because compacting the same chat twice is one job whose
   * brief got newer — not two fresh chats, which is what keying on the handoff produced.
   */
  | { type: 'resume'; sessionId: string; token: string }
  | { type: 'stop'; sessionId: string; conversationId: string; turnId: string; userMessageId?: string;
    /** Asked for a turn the page holds after the app stopped counting it as work (`heldTurnId`). */
    held?: true;
    /** A fresh-turn Stop (the stop fallback): its chat's rotation fence lives as long as it does. */
    rotation?: true };

interface Command {
  id: string;
  spec: CommandSpec;
  createdAt: number;
  /**
   * When this command was handed to a page, and so when its deadline started.
   *
   * Null means nothing is working on it. A command is not retired at the moment it is
   * handed over — the page still has to type into the chat and tell the app which chat that
   * was — so this is what `timer` counts from, and what tells a second page that one is
   * already on it.
   */
  claimedAt: number | null;
  /** Transient uncollected placement, owned by this command and removed on handout. */
  placement?: { conversationId: string | null; background: boolean };
  /**
   * The one-shot that ends this command when its deadline passes. Memory only.
   *
   * One timer per command, armed when it is claimed and cleared when it is retired. There
   * is no periodic sweep behind it: nothing about a command changes on its own except
   * running out of time, so the only clock in this file is the one that says so.
   */
  timer: NodeJS.Timeout | null;
  lastError: string | null;
  /** #1794: the send check held this worker's start or wake; asked again from `nextAt`. Not persisted. */
  sendCheck?: { attempt: number; nextAt: number; allowed?: { text: string; spec: CommandSpec; url: string } };
  /**
   * The page that redeemed this command, while its lease holds.
   *
   * One command is one chat, so it is delivered to one page. A second page on the same
   * marker — a reload restored into a new document, a duplicated tab, "reopen closed tab" —
   * is refused rather than handed the same bootstrap to type into a second conversation.
   * Memory only: a command restored from a previous run has no page waiting for it.
   */
  owner: string | null;
  /**
   * How far opening this chat got, for the message when it runs out of time. Memory only, and
   * only step names and times: never text, titles or addresses. `opened` says who was asked to
   * open the tab; `step` is the last stage the page reported after it picked up the command.
   */
  progress?: { opened?: 'browser' | 'os'; step?: CommandStep; stepAt?: number; /** When a stage that moved the deadline was reported; a repeated stage leaves it alone. */ stageAt?: number };
  /** Ephemeral picker telemetry: never persisted, replayed, or used to extend a deadline. */
  modelSelection?: ModelSelectionDiagnostic;
}

/** Why a page held a queued message back, as the log says it (see `/page-note`, 2026-10-30). */
const HELD_INPUT_REASONS: Record<string, string> = {
  'page-moved': 'the page reloaded or moved on while it waited',
  'chat-moved-on': 'the chat moved on while the page waited (a new message, another turn or new progress)',
  'question-gone': 'the question it continues was no longer shown on the page while it waited',
  'still-answering': 'ChatGPT still shows an answer running',
  'turn-held': 'the page still holds a turn that ChatGPT no longer shows running',
  'tool-running': 'a tool call of this chat is still running on the page',
  'recovery-question-changed': 'its last question is not the one this automatic Continue answers',
  'recovery-question-unreadable': 'its last question cannot be read on the page, so this automatic Continue cannot be matched to it',
  'recovery-not-ready': 'the page could not yet prove the turn this automatic Continue answers is unfinished',
  'no-composer': 'the page shows no message box',
  'composer-hidden': 'its message box is covered or cannot be typed into'
};
/** When each page-note was last logged, by chat and heading (see `/page-note`). */
const pageNotesLogged = new Map<string, number>();
/** Uninterrupted "question changed" refusals of one automatic Continue: since when, and the last one. */
const recoveryQuestionChanged = new Map<string, { since: number; last: number }>();
/** Refusals further apart than this are not one run; this long of one run retires the Continue. */
let QUESTION_CHANGED_GAP_MS = 5 * 60_000;
let QUESTION_CHANGED_RETIRE_MS = 30 * 60_000;
/** Whether pages are refusing this automatic Continue right now because the chat shows another question. */
function questionChangedRefusalActive(inputId: string, now = Date.now()): boolean {
  const run = recoveryQuestionChanged.get(inputId);
  return !!run && now - run.last <= QUESTION_CHANGED_GAP_MS;
}
export function setQuestionChangedTimingForTests(gapMs = 5 * 60_000, retireMs = 30 * 60_000): void {
  QUESTION_CHANGED_GAP_MS = gapMs; QUESTION_CHANGED_RETIRE_MS = retireMs;
  recoveryQuestionChanged.clear();
}
/** When each repair-claim refusal was last logged, by chat and reason (#1922). */
const claimRefusalsLogged = new Map<string, number>();
/** Marks a page-note key logged now, as the newest entry, so a full map evicts the oldest log, not this one. */
function notePageNoteLogged(key: string, now: number): void {
  pageNotesLogged.delete(key);
  pageNotesLogged.set(key, now);
  if (pageNotesLogged.size > 200) pageNotesLogged.delete(pageNotesLogged.keys().next().value!);
}
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Bootstrap stages a page reports after redeeming, in order. See `commandProgress`. */
// `model-unconfirmed`: a wake whose worker model the picker could not confirm goes out anyway (#1952).
const COMMAND_STEPS = ['revival-waiting', 'revival-busy', 'revival-draft', 'revival-editor', 'composer', 'model', 'model-unconfirmed', 'composer-after-model', 'inserting', 'sending'] as const;
/** Steps a wake reports while it waits, before redeeming. `revival-waiting` is what older pages send. */
const REVIVAL_WAIT_STEPS = new Set<string>(['revival-waiting', 'revival-busy', 'revival-draft', 'revival-editor']);
type CommandStep = typeof COMMAND_STEPS[number];
/**
 * How long an automatic handoff's page may stay at one step before it types anything. Choosing
 * the model takes seconds; this leaves room for a throttled background tab.
 */
const RESUME_STEP_STALL_MS = 3 * 60_000;
/** How long a turn's start alone, with no activity since, keeps its closed tab worth reopening. */
const OPEN_TURN_RECOVERY_MS = 60 * 60_000;
const RESUME_STALL_STEPS: ReadonlySet<CommandStep> = new Set(['composer', 'model', 'composer-after-model']);

const COMMAND_STEP_TEXT: Record<CommandStep, string> = {
  'revival-waiting': 'its chat was still answering or its message box was not empty',
  'revival-busy': 'its chat was still answering',
  'revival-draft': 'its message box was not empty',
  'revival-editor': 'its page never showed a usable message box',
  composer: 'waiting for ChatGPT\'s message box',
  model: 'choosing the model and reasoning',
  'model-unconfirmed': 'going on without the requested model, which the picker could not confirm',
  'composer-after-model': 'waiting for the message box after choosing the model',
  inserting: 'putting the task into the message box',
  sending: 'sending the task'
};

type CommandPhase = 'queued' | 'leased';
type CommandReceiptOutcome = 'committed' | 'terminal-failure';

interface CommandReceipt {
  id: string;
  client: string | null;
  conversationId: string | null;
  outcome: CommandReceiptOutcome;
  committed: boolean;
  error: string | null;
  completedAt: number;
}

interface DurableCommandRecord {
  id: string;
  spec: CommandSpec;
  createdAt: number;
  phase: CommandPhase;
  claimedAt: number | null;
  owner: string | null;
  lastError: string | null;
}

interface DurableCommandSnapshot {
  version: 4;
  commands: DurableCommandRecord[];
  receipts: CommandReceipt[];
}

/** The wire form the extension receives. */
export interface BridgeCommand {
  id: string;
  /** Absolute browser-delivery deadline for this leased command. */
  expiresAt: number;
  /** Project entry is navigation authority only; the source composer must never receive the brief. */
  projectEntry?: { id: string; sourceConversationId: string };
  kind: 'open-chat' | 'stop-turn';
  turnId?: string;
  userMessageId?: string;
  /**
   * Why this chat is being opened.
   *
   * The content script needs this after a successful fresh-chat ACK: only a Compact & Resume
   * replacement is allowed to arm the one-turn hidden-tab Goal recovery provenance. A worker
   * bootstrap must never do that, while a revival already names an existing chat. Keep the
   * command kind explicit on the wire rather than asking the browser to infer authority from
   * nullable agent/conversation fields.
   */
  type: CommandSpec['type'];
  /** Text to type into the conversation. Short by design. */
  text: string;
  /** Agent this tab will be, when the command comes from multi-agent mode. */
  agent: string | null;
  /** Requested ChatGPT model slug for a worker's fresh chat, or null for the account default.
   * Carried on the wire so the page opening the tab can select the model in the open URL.
   * Null for every other command kind.
   */
  model: string | null;
  /**
   * Requested reasoning level for a worker's fresh chat, or null to inherit.
   *
   * Carried on the wire beside model so the open URL declares both independently.
   * Null for every other command kind.
   */
  reasoningEffort: ReasoningEffort | null;
  /**
   * The conversation this command is *for*, when it is for one that already exists.
   *
   * Set only for a revival, and the page treats it as a precondition rather than a hint: it
   * types only if the chat it is looking at is this one. Null is the ordinary case and means
   * the opposite precondition — a chat with no conversation of its own yet.
   */
  conversationId: string | null;
}

let server: http.Server | null = null;
let port: number | null = null;
let lastSeenAt: number | null = null;
let browserPresenceTimer: NodeJS.Timeout | null = null;
let commands: Command[] = [];
let commandReceipts: CommandReceipt[] = [];

/**
 * Binds the exact fresh worker page that redeemed one still-live bootstrap command.
 *
 * The friendly worker id is deliberately insufficient because every later run reuses it.
 * The random command id is the browser-held authority that proves which invited slot opened
 * this document. Both `/events` lost-ACK recovery and the earlier `/correlations` handshake
 * use this same boundary so a worker cannot begin MCP work in a gap where attribution already
 * knows its conversation but the agent dispatcher still sees a stranger.
 */
function bindLeasedWorkerCommand(agent: string | null, commandId: string | null, conversation: string): boolean {
  if (!agent || !commandId) return false;
  const pending = commands.find(
    (command) =>
      command.id === commandId &&
      command.spec.type === 'worker' &&
      command.spec.agent === agent &&
      swarmRunning(command.spec.runId) &&
      command.claimedAt !== null
  );
  return pending?.spec.type === 'worker' ? bindConversation(agent, conversation, pending.spec.runId) : false;
}
/**
 * Worker/revival transports already removed from live delivery but still kept in durable
 * snapshots until the broker-side failed/sleeping transition has crossed its own fsync.
 *
 * The bridge queue and swarm are separate files. Without this fence a timeout/overflow can
 * persist "command gone" first, crash, then restore the older `invited`/`waking` broker row
 * with nothing left to explain or settle it. Keeping the old transport on disk is the safe
 * crash side: restart can retry/reconcile it; only after broker durability may it disappear.
 */
const commandRetirementsAwaitingBroker = new Map<string, Command>();
const commandWrites = new Map<string, Promise<boolean>>();
/** Serializes the broker-claim + browser-lease half of one revival redeem. */
const commandRedeems = new Map<string, Promise<void>>();
let requestWindow = { start: Date.now(), count: 0 };
const listeners = new Set<() => void>();
/**
 * The extension version each browser last reported, by its browser id (the CoS browser and a
 * peer without an id share one entry each). Two browsers may run different versions - Firefox
 * updates its add-on on its own schedule - and one shared value followed whichever asked last.
 */
const extensionVersions = new Map<string, { version: string; engine?: 'gecko'; seenAt: number }>();
/**
 * When each (version, build) pair was last announced. Two browsers with the extension installed
 * alternate requests, and a single "current" pair would turn every alternation into a fresh
 * "connected" line, a repeated mismatch warning and a renderer push: measured 2026-09-26, a
 * normal and a debugging Chrome on different builds wrote ~80 of each per minute for an hour.
 */
const announcedExtensions = new Map<string, number>();
const EXTENSION_ANNOUNCE_MS = 30 * 60_000;
/** When each extension build last made a request, to tell a stale companion from a lone one. */
const extensionBuildSeenAt = new Map<string, number>();
const STALE_COMPANION_WINDOW_MS = 60_000;

function extensionBuildOf(req: http.IncomingMessage): string | null {
  const build = req.headers['x-extension-build'];
  return typeof build === 'string' && /^[0-9a-f]{12}$/.test(build) ? build : null;
}

/**
 * Whether this request comes from an out-of-date companion while an up-to-date one is present.
 *
 * With the extension installed in two browsers, both poll and both may claim work. Measured
 * 2026-09-26: a planner input was claimed twice within 11 ms and sent by a second Chrome still
 * running the pre-update extension, which could not collect the answer on the newer ChatGPT
 * shell — so the planner timed out while the current browser's helper tab sat empty. A stale
 * companion is refused work only while a companion on the shipped build was seen within the last
 * minute; a lone browser on an older build, or any build of an unpackaged checkout, keeps working
 * exactly as before.
 */
function staleCompanion(req: http.IncomingMessage): boolean {
  // Firefox updates its signed add-on itself, up to a day after the app, while a Chromium copy
  // updates within minutes. Where ChatGPT runs in Firefox, refusing its add-on meanwhile would
  // leave every new chat unclaimed (measured 2026-10-14), so the chosen Firefox keeps working.
  if (geckoExtension(req) && getConfig().ui.chatBrowser === 'firefox') return false;
  const stamp = extensionBuildOf(req);
  const shipped = shippedExtensionBuild();
  if (!stamp || !shipped || stamp === shipped) return false;
  const current = extensionBuildSeenAt.get(shipped);
  return current !== undefined && Date.now() - current < STALE_COMPANION_WINDOW_MS;
}
/**
 * #1516: while the built-in browser is chosen and present, a browser extension elsewhere (Chrome
 * still open with the extension) takes no new work: every new chat opened a tab there. It keeps
 * recording and stopping what the person opens in it. Without the built-in browser it works on.
 */
function notChosenBrowser(req: http.IncomingMessage): boolean {
  return getConfig().ui.chatBrowser === 'cos' && req.headers['x-extension-host'] !== 'cos' && cosExtensionPresent();
}
/**
 * Whether a page in this browser may open new work handed to it: a worker's or a replacement's tab.
 * #1852: the prime chat still open in Chrome collected a worker tab through its own page while the
 * built-in browser was chosen, and the redeem route then refused that tab's page as not chosen.
 */
function opensNewWork(req: http.IncomingMessage, route: string, conversationId: string): boolean {
  const reason = notChosenBrowser(req) ? 'another browser is chosen' : staleCompanion(req) ? 'its extension is out of date' : null;
  if (!reason) return true;
  // Said only when a tab was actually waiting for this chat, and once a minute per browser and route:
  // a page polls every few seconds, and "nothing to hand out" is not a refusal.
  const waiting = commands.some(entry => entry.owner === null && entry.placement?.conversationId === conversationId);
  const key = `${route}\0${browserOf(req) ?? ''}\0${reason}`;
  if (waiting && Date.now() - (withheldLoggedAt.get(key) ?? 0) >= WITHHELD_LOG_MS) {
    withheldLoggedAt.set(key, Date.now());
    logInfo(`bridge: ${route} withheld a tab to open from a page whose browser may not take new work (${reason})`);
  }
  return false;
}
const WITHHELD_LOG_MS = 60_000;
const withheldLoggedAt = new Map<string, number>();
function chosenBuiltInBrowser(req: http.IncomingMessage): boolean {
  return getConfig().ui.chatBrowser === 'cos' && req.headers['x-extension-host'] === 'cos';
}
/**
 * Which browser a companion request comes from. Every browser shares one pairing token, so each
 * extension sends its own random id; requests without one (older builds) are not told apart.
 */
function browserOf(req: http.IncomingMessage): string | null {
  const id = req.headers['x-extension-browser'];
  return typeof id === 'string' && /^[a-z0-9]{16,64}$/.test(id) ? id : null;
}
function webTitleBrowser(req: http.IncomingMessage): string | null {
  const browser = browserOf(req);
  if (!browser || staleCompanion(req)) return null;
  const selected = getConfig().ui.chatBrowser;
  if (selected === 'cos') return chosenBuiltInBrowser(req) ? browser : null;
  return req.headers['x-extension-host'] === 'browser' &&
    geckoExtension(req) === (selected === 'firefox') &&
    externalExtension?.browserId === browser ? browser : null;
}
const browserSeenAt = new Map<string, number>();
/** Until when a browser's extension reloads into a new build; it takes no new message meanwhile. */
const extensionReloads = new Map<string, number>();
const EXTENSION_RELOAD_PAUSE_MS = 20_000;
/** Claims past the reload check that have not answered yet; each one holds the extension update. */
let claimsInProgress = 0;
function extensionReloading(req: http.IncomingMessage): boolean {
  const until = extensionReloads.get(browserOf(req) ?? '');
  if (until === undefined) return false;
  if (Date.now() < until) {
    noticeRefusal(`extension-reload:${browserOf(req) ?? ''}`, 'bridge: a claim waits: the browser extension is reloading into a new build');
    return true;
  }
  extensionReloads.delete(browserOf(req) ?? '');
  return false;
}
/** How long a browser keeps a new chat it was handed after it stops polling. */
const OPENING_CUSTODY_MS = 60_000;
/** New-chat inputs and the one browser each was first handed to. */
const openingCustody = new Map<string, string>();

/**
 * Whether another browser holds this new-chat input. With the extension in two browsers both
 * polled the same opening: measured 2026-09-29, one browser opened the elected tab and left it
 * blank while an idle tab in the other browser typed and sent the message. An opening belongs to
 * the first browser that is handed it, for as long as that browser keeps polling.
 */
function openingHeldElsewhere(inputId: string, browser: string | null): boolean {
  if (!browser) return false;
  const holder = openingCustody.get(inputId);
  if (holder && holder !== browser && Date.now() - (browserSeenAt.get(holder) ?? 0) < OPENING_CUSTODY_MS) return true;
  openingCustody.set(inputId, browser);
  return false;
}

/** The chats each browser reported open in its last maintenance pass. */
const browserChats = new Map<string, ReadonlySet<string>>();

/** The browsers that reported this chat open and are still polling. */
function chatHolders(conversationId: string): string[] {
  const now = Date.now();
  return [...browserChats]
    .filter(([browser, chats]) => chats.has(conversationId) && now - (browserSeenAt.get(browser) ?? 0) < OPENING_CUSTODY_MS)
    .map(([browser]) => browser);
}

/**
 * Whether work for an existing chat belongs to another browser: one that holds the chat while
 * this one does not. A browser handed work for a chat it lacks opens the chat itself, so on
 * 2.1.21 (2026-09-30) chat A came to live in both browsers, the copy in the browser the user was
 * not working in wrote the Compact & Resume brief, and chat B was placed beside that copy.
 */
/** Chats whose repair waits for a browser that may open them (browser only), said once per episode. */
const browserOnlyHoldTold = new Set<string>();
/** A refused claim from a browser that is not the chosen one, said once a minute per chat. */
const unchosenClaimToldAt = new Map<string, number>();

/** A stalled-tab repair for a chat this browser holds: the one repair a browser that is not chosen may take. */
function holdsStalledTab(repair: Repair, conversationId: string, browser: string | null): boolean {
  return repair.reason === 'stalled' && !!browser && chatHolders(conversationId).includes(browser);
}

function chatHeldElsewhere(conversationId: string, browser: string | null): boolean {
  if (!browser) return false;
  const holders = chatHolders(conversationId);
  return holders.length > 0 && !holders.includes(browser);
}

/** The extension asks again every pass while an update is held: each reason is logged once a minute. */
const updateHoldLoggedAt = new Map<string, number>();
function logUpdateHold(hold: string, line: string): void {
  const now = Date.now(), last = updateHoldLoggedAt.get(hold);
  if (last !== undefined && now - last < 60_000 && now >= last) return;
  updateHoldLoggedAt.set(hold, now);
  logInfo(line);
}

/**
 * "Open in ChatGPT" for a chat this app knows, shown by the extension instead of the OS.
 *
 * The OS hands a URL to whichever browser window last had focus. On #882 (2026-10-04) that was a
 * second Chrome signed in to another ChatGPT account and without this extension, so the user got
 * "you don't have access to this conversation". A browser running the extension focuses the
 * chat's tab or opens it there. It goes to the browser already holding the chat, else to the
 * first one that asks. Extensions that predate this say nothing about it in their /status body
 * and are never handed one; the caller then opens the URL through the OS as before.
 */
const REVEAL_COLLECT_MS = 4_000;
const revealBrowsers = new Map<string, number>();
const pendingReveals: Array<{ conversationId: string; settle: (shown: boolean) => void }> = [];

/** Browsers whose extension can fetch a generated image's original for the image export (#889). */
const imageExportBrowsers = new Map<string, number>();
export function imageExportCapable(): boolean {
  const now = Date.now();
  return browserWakeConnected() && [...imageExportBrowsers.values()].some(at => now - at < OPENING_CUSTODY_MS);
}

function revealCapable(): boolean {
  const now = Date.now();
  return [...revealBrowsers.values()].some(at => now - at < OPENING_CUSTODY_MS);
}

/** Resolves true once a browser took the chat, false when the caller should open it itself. */
export function revealChatInBrowser(conversationId: string): Promise<boolean> {
  if (!browserWakeConnected() || !revealCapable()) return Promise.resolve(false);
  return new Promise(resolve => {
    const entry = { conversationId, settle: (shown: boolean) => { clearTimeout(timer); resolve(shown); } };
    const timer = setTimeout(() => {
      const index = pendingReveals.indexOf(entry);
      if (index >= 0) pendingReveals.splice(index, 1);
      resolve(false);
    }, REVEAL_COLLECT_MS);
    timer.unref?.();
    pendingReveals.push(entry);
    wakeBrowserWork();
  });
}

function takeReveals(browser: string | null): string[] {
  const taken = pendingReveals.filter(entry => !chatHeldElsewhere(entry.conversationId, browser));
  for (const entry of taken) {
    pendingReveals.splice(pendingReveals.indexOf(entry), 1);
    entry.settle(true);
  }
  return [...new Set(taken.map(entry => entry.conversationId))];
}

/**
 * The chat last selected in the app, for its tab in the background window (#1249). With
 * Background chats on, chats live in a minimized window of their own, and switching chats in
 * the app left that window showing whichever tab it had before. Only the newest selection
 * counts, only a browser that already has the chat open receives it, and it lapses after a
 * few seconds: a selection is never a reason to open, move or focus anything.
 */
const FOLLOW_TTL_MS = 10_000;
let pendingFollow: { conversationId: string; at: number } | null = null;

export function followChatInBackground(conversationId: string | null): boolean {
  if (pendingFollow && pendingFollow.conversationId !== conversationId)
    logInfo('browser follow: a newer selection cancelled the previously queued tab follow');
  pendingFollow = null;
  if (!conversationId) return true;
  const { backgroundChats, backgroundPlacement } = getConfig().ui;
  if (backgroundChats !== true) {
    logInfo('browser follow: skipped, background chats are disabled');
    return true;
  }
  if (backgroundPlacement === 'group') {
    logInfo('browser follow: skipped, background tabs are grouped');
    return true;
  }
  if (!browserWakeConnected() || !revealCapable()) {
    logInfo('browser follow: deferred, no connected browser can reveal tabs; renderer may retry while pending');
    return false;
  }
  pendingFollow = { conversationId, at: Date.now() };
  wakeBrowserWork();
  return true;
}

function takeFollow(browser: string | null): string | null {
  const entry = pendingFollow;
  if (!entry || !browser) return null;
  if (Date.now() - entry.at > FOLLOW_TTL_MS || getConfig().ui.backgroundChats !== true ||
      getConfig().ui.backgroundPlacement === 'group') { pendingFollow = null; return null; }
  if (!chatHolders(entry.conversationId).includes(browser)) return null;
  pendingFollow = null;
  return entry.conversationId;
}

/** An input goes to the browser holding its chat or, when none does, to the first one handed it. */
/** How long after it was queued a cancelled first message's empty tab is still offered for closing. */
const CANCELLED_OPENING_CLOSE_MS = 2 * 60 * 60_000;

function inputHeldElsewhere(input: { id: string; conversationId: string | null }, browser: string | null, chosen = false): boolean {
  // The chosen built-in browser takes work over from a browser that is not chosen (#1516).
  if (chosen) { if (browser && !input.conversationId) openingCustody.set(input.id, browser); return false; }
  if (input.conversationId && chatHolders(input.conversationId).length > 0) return chatHeldElsewhere(input.conversationId, browser);
  return openingHeldElsewhere(input.id, browser);
}

let versionWarned = false;
/** The send-check hold (by attempt) each held message's claim was last logged for. */
const heldClaimsLogged = new Map<string, number>();
let latestCompanionDiagnostics: CompanionDiagnostics | null = null;
/** When this app received that report: the browser's own clock may differ. */
let latestCompanionDiagnosticsAt = 0;
let companionDiagnosticsRevision = 0;
const companionDiagnosticsWaiters = new Set<() => void>();

function diagnosticObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function diagnosticString(value: unknown, max = 512): string | null {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

function diagnosticNumber(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(max, value)) : 0;
}

function diagnosticNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function diagnosticTrace(value: unknown): CompanionTraceEntry[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 16).flatMap((entry) => {
    const row = diagnosticObject(entry);
    const requestId = diagnosticString(row?.requestId, 160);
    if (!row || !requestId) return [];
    return [{
      requestId,
      read: row.read === true,
      sent: row.sent === true,
      confirmed: row.confirmed === true,
      app: diagnosticString(row.app, 80),
      tool: diagnosticString(row.tool, 160)
    }];
  });
}

function diagnosticPage(value: unknown): CompanionPageDiagnostics | null {
  const page = diagnosticObject(value);
  if (!page) return null;
  const lastError = diagnosticObject(page.lastError);
  return {
    recorderVersion: diagnosticNullableNumber(page.recorderVersion),
    runId: diagnosticString(page.runId, 160),
    conversationId: diagnosticString(page.conversationId, 200),
    generating: page.generating === true,
    turnId: diagnosticString(page.turnId, 200),
    generations: diagnosticNumber(page.generations, 1_000_000),
    queued: diagnosticNumber(page.queued, 1_000_000),
    queueBytes: diagnosticNumber(page.queueBytes, 64 * 1024 * 1024),
    requestId: diagnosticString(page.requestId, 160),
    trace: diagnosticTrace(page.trace),
    overwrite: page.overwrite === true,
    painted: page.painted === true,
    events: diagnosticNumber(page.events, 10_000_000),
    calls: diagnosticNumber(page.calls, 10_000_000),
    sends: diagnosticNumber(page.sends, 10_000_000),
    failures: diagnosticNumber(page.failures, 10_000_000),
    session: diagnosticString(page.session, 160),
    lastError: lastError && typeof lastError.at === 'number' && Number.isFinite(lastError.at)
      ? { at: lastError.at, text: diagnosticString(lastError.text, 500) ?? '' }
      : null,
    blocked: diagnosticString(page.blocked, 160)
  };
}

function diagnosticTab(value: unknown): CompanionTabDiagnostics | null {
  const tab = diagnosticObject(value);
  if (!tab) return null;
  const delivery = diagnosticObject(tab.delivery);
  return {
    tab: diagnosticNullableNumber(tab.tab),
    isChat: tab.isChat === true,
    conversationId: diagnosticString(tab.conversationId, 200),
    bound: tab.bound === true,
    epoch: diagnosticNullableNumber(tab.epoch),
    terminal: tab.terminal === true,
    recorder: tab.recorder === true,
    page: diagnosticPage(tab.page),
    chatTabs: diagnosticNumber(tab.chatTabs, 10_000),
    pending: diagnosticNumber(tab.pending, 1_000_000),
    pendingAll: diagnosticNumber(tab.pendingAll, 1_000_000),
    pendingCloses: diagnosticNumber(tab.pendingCloses, 1_000_000),
    pendingCommandAcks: diagnosticNumber(tab.pendingCommandAcks, 1_000_000),
    delivery: {
      at: diagnosticNumber(delivery?.at),
      ok: delivery?.ok === true ? true : delivery?.ok === false ? false : null,
      events: diagnosticNumber(delivery?.events, 1_000_000),
      total: diagnosticNumber(delivery?.total, 100_000_000),
      status: diagnosticNumber(delivery?.status, 999),
      error: diagnosticString(delivery?.error, 200)
    }
  };
}

/** The extension's own preferences, kept so a reinstalled extension gets them back (see /status). */
function rememberBrowserPreferences(preferences: { overwrite: boolean; durations: boolean }): void {
  const kept = getConfig().ui.browserPreferences;
  if (kept?.overwrite === preferences.overwrite && kept?.durations === preferences.durations) return;
  void updateConfig(config => ({ ...config, ui: { ...config.ui, browserPreferences: { overwrite: preferences.overwrite, durations: preferences.durations } } }))
    .catch(error => logWarn(`bridge: could not keep the extension preferences: ${(error as Error).message}`));
}

function sanitiseCompanionDiagnostics(value: unknown): CompanionDiagnostics | null {
  const root = diagnosticObject(value);
  const status = diagnosticObject(root?.status);
  const preferences = diagnosticObject(root?.preferences);
  if (!root || !status || !preferences) return null;
  const pairError = diagnosticObject(status.pairError);
  return {
    capturedAt: diagnosticNumber(root.capturedAt),
    status: {
      connected: status.connected === true,
      port: diagnosticNullableNumber(status.port),
      paired: status.paired === true,
      disconnected: status.disconnected === true,
      pending: diagnosticNumber(status.pending, 1_000_000),
      pendingCommandAcks: diagnosticNumber(status.pendingCommandAcks, 1_000_000),
      compatible: status.compatible === true ? true : status.compatible === false ? false : null,
      appVersion: diagnosticString(status.appVersion, 32),
      appProtocol: diagnosticNullableNumber(status.appProtocol),
      extensionVersion: diagnosticString(status.extensionVersion, 32),
      extensionProtocol: diagnosticNullableNumber(status.extensionProtocol),
      pairError: pairError
        ? { error: diagnosticString(pairError.error, 160) ?? '', message: diagnosticString(pairError.message, 500) ?? '' }
        : null
    },
    preferences: {
      overwrite: preferences.overwrite !== false,
      durations: preferences.durations === true
    },
    tab: diagnosticTab(root.tab),
    environment: diagnosticEnvironment(root.environment),
    language: diagnosticLanguage(root.language)
  };
}

const LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
function diagnosticLanguage(value: unknown): CompanionDiagnostics['language'] {
  const root = diagnosticObject(value);
  if (!root) return null;
  const tag = (field: unknown) => typeof field === 'string' && LANGUAGE_TAG.test(field) ? field : null;
  return { applied: tag(root.applied), stored: tag(root.stored), error: diagnosticString(root.error, 200) };
}

function diagnosticEnvironment(value: unknown): CompanionEnvironment | null {
  const root = diagnosticObject(value);
  const browser = diagnosticObject(root?.browser), tabs = diagnosticObject(root?.tabs), page = diagnosticObject(root?.page);
  if (!root || !browser || !tabs) return null;
  const name = diagnosticString(browser.name, 40), version = diagnosticString(browser.version, 32);
  const count = (key: string) => Math.round(diagnosticNumber(tabs[key], 100_000));
  return {
    browser: { name: name && /^[A-Za-z0-9 ._-]{1,40}$/.test(name) ? name : 'unknown', version: version && /^[0-9][0-9.]*$/.test(version) ? version : null },
    tabs: { open: count('open'), discarded: count('discarded'), frozen: count('frozen'), loading: count('loading'), grouped: count('grouped'),
      inBackgroundWindow: count('inBackgroundWindow') },
    page: page ? {
      composer: page.composer === true, sendArea: page.sendArea === true, modelMenu: page.modelMenu === true, plusMenu: page.plusMenu === true,
      language: typeof page.language === 'string' && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(page.language) ? page.language : null
    } : null
  };
}

/** Per browser: the extension language state last logged, so a repeating report logs once. */
const extensionLanguageLogged = new Map<string, string>();
/** Per browser: the last error-page reload the app has logged (the extension's clock) and its count. */
const errorPageReloadsLogged = new Map<string, { at: number; count: number; skippedAt?: number }>();
/** Per browser, the last extension close-outbox decision already written to the app log. */
const closeOutboxDecisionsLogged = new Map<string, number>();
const CLOSE_OUTBOX_REASONS: Record<string, string> = {
  deferred_chrome_tab_open: 'deferred /closed: Chrome still has the conversation tab',
  deferred_chrome_inventory_unavailable: 'deferred /closed: Chrome tab inventory was unavailable',
  discarded_conversation_binding_open: 'discarded stale /closed: the conversation was rebound'
};
const ERROR_PAGE_SKIPS: Record<string, (nextIn: number) => string> = {
  offline: () => 'not reloaded while the browser is offline',
  backoff: nextIn => `the next reload is in ${nextIn} s (it backs off after each reload)`,
  unreadable: () => 'not reloaded, because the extension could not read when it last reloaded it'
};
function recordCompanionDiagnostics(value: unknown, browser = ''): void {
  const next = sanitiseCompanionDiagnostics(value);
  if (!next) return;
  const decision = diagnosticObject(diagnosticObject(value)?.closeOutboxDecision);
  const decisionAt = diagnosticNumber(decision?.at);
  const key = `${String(decision?.action ?? '')}_${String(decision?.reason ?? '')}`;
  if (Object.hasOwn(CLOSE_OUTBOX_REASONS, key) && decisionAt > (closeOutboxDecisionsLogged.get(browser) ?? 0)) {
    logInfo(`browser: ${CLOSE_OUTBOX_REASONS[key]}`);
    closeOutboxDecisionsLogged.set(browser, decisionAt);
    if (closeOutboxDecisionsLogged.size > 16) closeOutboxDecisionsLogged.delete(closeOutboxDecisionsLogged.keys().next().value!);
  }
  // A chat tab that loaded offline and sat on Chrome's error page was reloaded by the extension.
  const reloads = diagnosticObject(diagnosticObject(value)?.errorPageReloads);
  const reloadedAt = diagnosticNumber(reloads?.lastAt), reloadCount = Math.round(diagnosticNumber(reloads?.count, 100_000));
  const logged = errorPageReloadsLogged.get(browser) ?? { at: 0, count: 0 };
  if (reloadedAt > logged.at && reloadCount > 0) {
    // A browser restart clears the extension's session storage, and its count starts again.
    const fresh = reloadCount >= logged.count ? reloadCount - logged.count : reloadCount;
    logInfo(`browser: reloaded ${Math.max(1, fresh)} ChatGPT tab(s) left on Chrome's error page (loaded while offline; the browser is online again)`);
    errorPageReloadsLogged.set(browser, { ...logged, at: reloadedAt, count: reloadCount });
    if (errorPageReloadsLogged.size > 16) errorPageReloadsLogged.delete(errorPageReloadsLogged.keys().next().value!);
  }
  // A reload the extension skipped, and why: once per skip it reports (CodeRabbit on #1911).
  const skipped = diagnosticObject(reloads?.skipped);
  const skippedAt = diagnosticNumber(skipped?.at), reason = String(skipped?.reason ?? '');
  const skipLine = Object.hasOwn(ERROR_PAGE_SKIPS, reason) ? ERROR_PAGE_SKIPS[reason] : undefined;
  const current = errorPageReloadsLogged.get(browser) ?? { at: 0, count: 0 };
  if (skipLine && skippedAt > (current.skippedAt ?? 0)) {
    const nextIn = Math.max(0, Math.ceil((diagnosticNumber(skipped?.nextAt) - skippedAt) / 1000));
    logInfo(`browser: a ChatGPT tab is on Chrome's error page; ${skipLine(nextIn)}`);
    errorPageReloadsLogged.set(browser, { ...current, skippedAt });
    if (errorPageReloadsLogged.size > 16) errorPageReloadsLogged.delete(errorPageReloadsLogged.keys().next().value!);
  }
  // The extension shows its texts in the language it stored; say once when that is not the app's (2026-10-30).
  const language = next.language, wanted = getConfig().ui.language ?? null;
  const languageState = language ? `${wanted ?? ''}|${language.stored ?? 'none'}|${language.error ?? ''}` : '';
  // A report that matches clears the key, so the same mismatch coming back later is logged again.
  if (language && wanted && language.stored === wanted && !language.error) extensionLanguageLogged.delete(browser);
  if (language && wanted && (language.stored !== wanted || language.error) && extensionLanguageLogged.get(browser) !== languageState) {
    logWarn(`browser: the extension's stored language is ${language.stored ?? 'none (it uses the browser\'s)'}, the app's is ${wanted}` +
      `${language.error ? `; last attempt: ${language.error}` : ''}`);
    extensionLanguageLogged.set(browser, languageState);
    if (extensionLanguageLogged.size > 16) extensionLanguageLogged.delete(extensionLanguageLogged.keys().next().value!);
  }
  // Remember what the extension holds, but only values it actually stored: a fresh install
  // reports its defaults, and those must not overwrite the choices it is about to get back.
  if (diagnosticObject(value)?.preferencesStored === true) rememberBrowserPreferences(next.preferences);
  latestCompanionDiagnostics = next;
  latestCompanionDiagnosticsAt = Date.now();
  companionDiagnosticsRevision += 1;
  for (const waiter of companionDiagnosticsWaiters) waiter();
}

/**
 * The browser side as last known, for the log line of a message no browser picked up (#1878): the
 * wake channel and the ChatGPT tab counts from the extension's latest report, with its age. Never waits.
 */
export function browserPickupContext(now = Date.now()): string {
  const wake = `wake channel ${browserWakeConnected() ? 'connected' : 'not connected'}`;
  const tabs = latestCompanionDiagnostics?.environment?.tabs;
  if (!tabs) return `${wake}; no tab report from the browser yet`;
  const age = Math.max(0, Math.round((now - latestCompanionDiagnosticsAt) / 1000));
  return `${wake}; ChatGPT tabs ${tabs.open} open, ${tabs.discarded} discarded, ${tabs.frozen} frozen, ${tabs.loading} loading, ` +
    `${tabs.inBackgroundWindow} in the background window, reported ${age} s ago`;
}

/** Ask the companion for a fresh popup-equivalent snapshot, but keep a bounded wait. */
export function companionDiagnostics(): Promise<CompanionDiagnostics | null> {
  const before = companionDiagnosticsRevision;
  wakeBrowserWork();
  if (!browserPresent()) return Promise.resolve(latestCompanionDiagnostics ? structuredClone(latestCompanionDiagnostics) : null);
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      companionDiagnosticsWaiters.delete(onUpdate);
      resolve(latestCompanionDiagnostics ? structuredClone(latestCompanionDiagnostics) : null);
    };
    const onUpdate = (): void => {
      if (companionDiagnosticsRevision > before) finish();
    };
    const timer = setTimeout(finish, 2500);
    timer.unref?.();
    companionDiagnosticsWaiters.add(onUpdate);
    if (companionDiagnosticsRevision > before) finish();
  });
}

function clearCompanionDiagnostics(): void {
  latestCompanionDiagnostics = null;
  latestCompanionDiagnosticsAt = 0;
  companionDiagnosticsRevision++;
  for (const waiter of companionDiagnosticsWaiters) waiter();
}

export function onBridgeChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changed(): void {
  for (const listener of listeners) listener();
}

export async function bridgeStatus(): Promise<BridgeStatus> {
  const stored = await getSecret('bridgeToken');
  return {
    running: server !== null,
    portOverridden: bridgePortSelection().overridden,
    error: bridgeError,
    port,
    paired: stored !== null && stored !== BROWSER_DISCONNECTED,
    // Seen for the user: a recent request, or the authenticated wake channel held open. The
    // extension makes requests only while it has a chat to serve, so a browser with no ChatGPT
    // tab open went "missing" a minute after start although it was connected all along.
    present: browserPresent() || browserWakeConnected(),
    lastSeenAt,
    ...versionStatus(),
    externalExtension: externalExtensionStatus(),
    cosExtension: { present: cosExtensionPresent() },
    automaticPauseUntil: chatsAtOnceStatus().pauseUntil
  };
}

/**
 * Whether the request comes from Firefox's add-on. It says so in `x-extension-engine` since 2.1.38.
 * An older add-on is told by its moz-extension:// origin or, on requests Firefox sends without one
 * (see originOf), by its user agent; its update banner must not ask for a reload from the app's
 * folder, which a signed add-on cannot do.
 */
function geckoExtension(req: http.IncomingMessage): boolean {
  return req.headers['x-extension-engine'] === 'gecko' || String(req.headers.origin ?? '').startsWith('moz-extension://') ||
    /\bFirefox\/\d/.test(String(req.headers['user-agent'] ?? ''));
}

function versionStatus(): Pick<BridgeStatus, 'extensionVersion' | 'extensionEngine'> {
  const reported = reportedExtension();
  return { extensionVersion: reported?.version ?? null, ...(reported?.engine ? { extensionEngine: reported.engine } : {}) };
}

/** Live sightings this run, plus what lasts across restarts for Setup. */
function externalExtensionStatus(): BridgeStatus['externalExtension'] {
  const proof = externalBrowserProof();
  if (!externalExtension && !proof) return null;
  return {
    present: externalExtensionPresent(),
    version: externalExtension?.version ?? null,
    lastSeenAt: externalExtension?.seenAt ?? null,
    signedIn: externalExtensionPresent() && externalExtension?.loginAt != null && Date.now() - externalExtension.loginAt < BROWSER_PRESENT_MS
      ? externalExtension.signedIn ?? null : null,
    proof: proof && { version: proof.version, signedIn: proof.signedIn },
    ...(externalExtension?.engine ? { engine: externalExtension.engine } : {}),
    ...(externalExtension?.chatgptAccess !== undefined && externalExtensionPresent() ? { chatgptAccess: externalExtension.chatgptAccess } : {})
  };
}

/**
 * Whether this app can currently see the browser at all.
 *
 * False before the extension has ever talked to this process, and again once it has
 * gone quiet — in both cases "no tab reported that conversation" means nothing.
 */
export function browserPresent(): boolean {
  return server !== null && lastSeenAt !== null && Date.now() - lastSeenAt < BROWSER_PRESENT_MS;
}

/** Recent HTTP presence cannot prove that an explicit desktop send can wake Chrome now. */
export function browserWakeConnected(): boolean { return browserWake?.connected() === true; }

const ACTIVITY_WAKE_INTERVAL_MS = 200;
const ACTIVITY_STREAM_WAKE_CAP = 64;
const ACTIVITY_DISCRETE_WAKE_CAP = 256;
const ACTIVITY_STREAM_WAKE_EVICT_LOG_MS = 10_000;
const pendingActivityWakes = new Set<string>();
let activityWakeMicrotaskQueued = false;
const pendingDiscreteActivityWakes = new Map<string, number>();
let discreteActivityWakeTimer: NodeJS.Timeout | null = null;
let discreteActivityWakeTimerDueAt = 0;
const lastActivityWakeAtByTarget = new Map<string, number>();
const pendingStreamActivityWakes = new Set<string>();
let streamActivityWakeTimer: NodeJS.Timeout | null = null;
let lastStreamActivityWakeAt = 0;
let lastStreamWakeEvictLogAt = 0;

function clearActivityWakes(): void {
  pendingActivityWakes.clear();
  activityWakeMicrotaskQueued = false;
  if (discreteActivityWakeTimer) clearTimeout(discreteActivityWakeTimer);
  discreteActivityWakeTimer = null;
  discreteActivityWakeTimerDueAt = 0;
  pendingDiscreteActivityWakes.clear();
  lastActivityWakeAtByTarget.clear();
  if (streamActivityWakeTimer) clearTimeout(streamActivityWakeTimer);
  streamActivityWakeTimer = null;
  lastStreamActivityWakeAt = 0;
  lastStreamWakeEvictLogAt = 0;
  pendingStreamActivityWakes.clear();
}

function lastWakeAtFor(target: string): number {
  return Math.max(lastActivityWakeAtByTarget.get(target) ?? 0, lastActivityWakeAtByTarget.get('*') ?? 0);
}

function recordActivityWakeSent(target: string, now: number): void {
  lastActivityWakeAtByTarget.delete(target);
  lastActivityWakeAtByTarget.set(target, now);
  if (lastActivityWakeAtByTarget.size > ACTIVITY_DISCRETE_WAKE_CAP) {
    const oldest = lastActivityWakeAtByTarget.keys().next().value;
    if (oldest !== undefined) lastActivityWakeAtByTarget.delete(oldest);
  }
}

function emitActivityWake(target: string, now = Date.now()): void {
  recordActivityWakeSent(target, now);
  if (target === '*') {
    pendingDiscreteActivityWakes.clear();
    if (discreteActivityWakeTimer) {
      clearTimeout(discreteActivityWakeTimer);
      discreteActivityWakeTimer = null;
      discreteActivityWakeTimerDueAt = 0;
    }
    wakeActivityWork();
    return;
  }
  wakeActivityWork(target);
}

function armDiscreteActivityWakeTimer(now = Date.now()): void {
  if (pendingDiscreteActivityWakes.size === 0) return;
  let earliestDue = Infinity;
  for (const dueAt of pendingDiscreteActivityWakes.values()) {
    if (dueAt < earliestDue) earliestDue = dueAt;
  }
  if (discreteActivityWakeTimer && earliestDue >= discreteActivityWakeTimerDueAt) return;
  if (discreteActivityWakeTimer) clearTimeout(discreteActivityWakeTimer);
  discreteActivityWakeTimerDueAt = earliestDue;
  discreteActivityWakeTimer = setTimeout(flushPendingDiscreteActivityWakes, Math.max(1, earliestDue - now));
  discreteActivityWakeTimer.unref?.();
}

function queuePendingDiscreteWake(target: string, dueAt: number, now = Date.now()): void {
  if (pendingDiscreteActivityWakes.has(target)) return;
  if (pendingDiscreteActivityWakes.size >= ACTIVITY_DISCRETE_WAKE_CAP) {
    const oldest = pendingDiscreteActivityWakes.keys().next().value;
    if (oldest !== undefined) pendingDiscreteActivityWakes.delete(oldest);
  }
  pendingDiscreteActivityWakes.set(target, dueAt);
  armDiscreteActivityWakeTimer(now);
}

function flushPendingDiscreteActivityWakes(): void {
  discreteActivityWakeTimer = null;
  discreteActivityWakeTimerDueAt = 0;
  if (!bridgeDesiredRunning || !server || !browserWakeConnected()) {
    if (pendingDiscreteActivityWakes.size > 0) {
      const reason = !bridgeDesiredRunning || !server ? 'bridge stopped' : 'wake channel disconnected';
      logInfo(`bridge: discarded ${pendingDiscreteActivityWakes.size} pending discrete activity wake(s) (${reason})`);
      pendingDiscreteActivityWakes.clear();
    }
    return;
  }
  const now = Date.now();
  const globalDue = pendingDiscreteActivityWakes.get('*');
  if (globalDue !== undefined && globalDue <= now) {
    const lastGlobalAt = lastActivityWakeAtByTarget.get('*') ?? 0;
    if (lastGlobalAt === 0 || now - lastGlobalAt >= ACTIVITY_WAKE_INTERVAL_MS) {
      emitActivityWake('*', now);
      return;
    }
    pendingDiscreteActivityWakes.set('*', lastGlobalAt + ACTIVITY_WAKE_INTERVAL_MS);
  }
  for (const [target, dueAt] of [...pendingDiscreteActivityWakes.entries()]) {
    if (dueAt > now) continue;
    pendingDiscreteActivityWakes.delete(target);
    const lastAt = lastWakeAtFor(target);
    if (lastAt === 0 || now - lastAt >= ACTIVITY_WAKE_INTERVAL_MS) {
      emitActivityWake(target, now);
    } else {
      queuePendingDiscreteWake(target, lastAt + ACTIVITY_WAKE_INTERVAL_MS, now);
    }
  }
  armDiscreteActivityWakeTimer(now);
}

function scheduleDiscreteActivityWake(target: string): void {
  pendingStreamActivityWakes.delete(target);
  if (pendingStreamActivityWakes.size === 0 && streamActivityWakeTimer) {
    clearTimeout(streamActivityWakeTimer);
    streamActivityWakeTimer = null;
  }
  if (pendingActivityWakes.has('*') || pendingActivityWakes.has(target)) return;
  const now = Date.now();
  const lastAt = lastWakeAtFor(target);
  if (lastAt !== 0 && now - lastAt < ACTIVITY_WAKE_INTERVAL_MS) {
    queuePendingDiscreteWake(target, lastAt + ACTIVITY_WAKE_INTERVAL_MS, now);
    return;
  }
  pendingDiscreteActivityWakes.delete(target);
  if (target === '*') {
    pendingActivityWakes.clear();
    pendingActivityWakes.add('*');
  } else if (pendingActivityWakes.size >= ACTIVITY_STREAM_WAKE_CAP) {
    logInfo(`bridge: collapsed ${pendingActivityWakes.size + 1} immediate activity wakes into a global wake (${ACTIVITY_STREAM_WAKE_CAP}-target cap reached)`);
    pendingActivityWakes.clear();
    pendingActivityWakes.add('*');
  } else {
    pendingActivityWakes.add(target);
  }
  if (activityWakeMicrotaskQueued) return;
  activityWakeMicrotaskQueued = true;
  queueMicrotask(() => {
    activityWakeMicrotaskQueued = false;
    const targets = [...pendingActivityWakes];
    pendingActivityWakes.clear();
    if (!bridgeDesiredRunning || !server || !browserWakeConnected()) return;
    const flushNow = Date.now();
    if (targets.includes('*')) {
      const lastGlobalAt = lastActivityWakeAtByTarget.get('*') ?? 0;
      if (lastGlobalAt === 0 || flushNow - lastGlobalAt >= ACTIVITY_WAKE_INTERVAL_MS) {
        emitActivityWake('*', flushNow);
      } else {
        queuePendingDiscreteWake('*', lastGlobalAt + ACTIVITY_WAKE_INTERVAL_MS, flushNow);
      }
      return;
    }
    for (const id of targets) {
      const idLastAt = lastWakeAtFor(id);
      if (idLastAt === 0 || flushNow - idLastAt >= ACTIVITY_WAKE_INTERVAL_MS) {
        emitActivityWake(id, flushNow);
      } else {
        queuePendingDiscreteWake(id, idLastAt + ACTIVITY_WAKE_INTERVAL_MS, flushNow);
      }
    }
  });
}

function flushNextStreamingWake(): void {
  streamActivityWakeTimer = null;
  if (!bridgeDesiredRunning || !server || !browserWakeConnected()) {
    if (pendingStreamActivityWakes.size > 0) {
      const reason = !bridgeDesiredRunning || !server ? 'bridge stopped' : 'wake channel disconnected';
      logInfo(`bridge: discarded ${pendingStreamActivityWakes.size} pending streaming activity wake(s) (${reason})`);
      pendingStreamActivityWakes.clear();
    }
    return;
  }
  const now = Date.now();
  let readyTarget: string | undefined;
  let minWaitMs = Infinity;
  for (const candidate of pendingStreamActivityWakes) {
    const lastAt = lastWakeAtFor(candidate);
    const waitMs = lastAt === 0 ? 0 : ACTIVITY_WAKE_INTERVAL_MS - (now - lastAt);
    if (waitMs <= 0) {
      readyTarget = candidate;
      break;
    }
    if (waitMs < minWaitMs) minWaitMs = waitMs;
  }
  if (readyTarget !== undefined) {
    pendingStreamActivityWakes.delete(readyTarget);
    lastStreamActivityWakeAt = now;
    emitActivityWake(readyTarget, now);
    if (pendingStreamActivityWakes.size > 0) scheduleStreamingWakePump(ACTIVITY_WAKE_INTERVAL_MS);
    return;
  }
  if (pendingStreamActivityWakes.size > 0) {
    scheduleStreamingWakePump(Math.max(1, minWaitMs));
  }
}

function scheduleStreamingWakePump(delayMs: number): void {
  if (streamActivityWakeTimer) return;
  streamActivityWakeTimer = setTimeout(flushNextStreamingWake, Math.max(1, delayMs));
  streamActivityWakeTimer.unref?.();
}

/**
 * Signals connected ChatGPT tabs to pull `/activity` now, coalescing bursty updates and
 * enforcing both a per-target 200 ms cadence and a combined streaming throttle across targets
 * so WebSocket and `/activity` traffic stays within the shared bridge budget.
 */
export function notifyBrowserActivity(conversationId?: string, streaming = false): void {
  if (!bridgeDesiredRunning || !server || !browserWakeConnected()) return;
  const target = conversationId && /^[0-9a-z-]{8,64}$/i.test(conversationId) ? conversationId : '*';
  if (!streaming || target === '*') {
    scheduleDiscreteActivityWake(target);
    return;
  }
  const now = Date.now();
  const elapsed = now - lastStreamActivityWakeAt;
  const targetLastAt = lastWakeAtFor(target);
  const targetElapsed = now - targetLastAt;
  if (
    !streamActivityWakeTimer &&
    pendingStreamActivityWakes.size === 0 &&
    (lastStreamActivityWakeAt === 0 || elapsed >= ACTIVITY_WAKE_INTERVAL_MS) &&
    (targetLastAt === 0 || targetElapsed >= ACTIVITY_WAKE_INTERVAL_MS)
  ) {
    lastStreamActivityWakeAt = now;
    scheduleDiscreteActivityWake(target);
    return;
  }
  if (!pendingStreamActivityWakes.has(target) && pendingStreamActivityWakes.size >= ACTIVITY_STREAM_WAKE_CAP) {
    const oldest = pendingStreamActivityWakes.values().next().value;
    if (oldest !== undefined) {
      pendingStreamActivityWakes.delete(oldest);
      if (lastStreamWakeEvictLogAt === 0 || now - lastStreamWakeEvictLogAt >= ACTIVITY_STREAM_WAKE_EVICT_LOG_MS) {
        lastStreamWakeEvictLogAt = now;
        logWarn(`bridge: dropped oldest pending streaming activity wake (${ACTIVITY_STREAM_WAKE_CAP}-target queue cap reached)`);
      }
    }
  }
  pendingStreamActivityWakes.add(target);
  const pumpWait = lastStreamActivityWakeAt === 0 ? ACTIVITY_WAKE_INTERVAL_MS : ACTIVITY_WAKE_INTERVAL_MS - Math.max(0, elapsed);
  const targetWait = targetLastAt === 0 ? 0 : ACTIVITY_WAKE_INTERVAL_MS - Math.max(0, targetElapsed);
  scheduleStreamingWakePump(Math.max(pumpWait, targetWait));
}

/**
 * The extension in the person's own Chrome, Edge or Brave, apart from the CoS browser's copy: Setup
 * waits for this one, because the built-in browser's Google sign-in comes back through it.
 * Version observations do not grant presence. Old peers without a host header are unknown:
 * an older built-in worker also lacks that header and must not complete external Setup.
 */
let externalExtension: { seenAt: number | null; version: string | null; browserId?: string; signedIn?: boolean | null; loginAt?: number; engine?: 'gecko'; chatgptAccess?: boolean } | null = null;

/** The CoS browser's own copy of the extension, last heard from: its sign-in step needs it connected. */
let cosExtensionSeenAt: number | null = null;

function cosExtensionPresent(): boolean {
  // An idle companion sends no requests; its authenticated wake channel stays open all the same.
  return server !== null && ((cosExtensionSeenAt !== null && Date.now() - cosExtensionSeenAt < BROWSER_PRESENT_MS) ||
    browserWake?.connected('cos') === true);
}

function externalExtensionPresent(): boolean {
  return server !== null && externalExtension?.seenAt != null && Date.now() - externalExtension.seenAt < BROWSER_PRESENT_MS;
}

/**
 * Whether the external browser on record should stay the one Setup shows, over this request's.
 *
 * With Chrome and Firefox both connected, Setup showed whichever polled last rather than the
 * browser chosen for ChatGPT (VM, 2026-10-14). The chosen kind keeps the record while it is
 * present: Firefox's add-on says `gecko`, Chromium's copies say nothing, and Chrome, Edge and
 * Brave cannot be told apart, so between those the last one still wins.
 */
function keepsExternalRecord(req: http.IncomingMessage): boolean {
  const browserId = browserOf(req) ?? undefined;
  if (!externalExtension || !externalExtensionPresent() || externalExtension.browserId === browserId) return false;
  const chosen = getConfig().ui.chatBrowser;
  if (chosen === 'cos') return false;
  const fits = (gecko: boolean) => (chosen === 'firefox') === gecko;
  return fits(externalExtension.engine === 'gecko') && !fits(geckoExtension(req));
}

function noteExternalExtension(req: http.IncomingMessage): boolean {
  if (req.headers['x-extension-host'] === 'cos') {
    const appeared = !cosExtensionPresent();
    cosExtensionSeenAt = Date.now();
    return appeared;
  }
  if (req.headers['x-extension-host'] !== 'browser') return false;
  const header = req.headers['x-extension-version'];
  const version = typeof header === 'string' ? header.slice(0, 32) : null;
  const browserId = browserOf(req) ?? undefined;
  // Lasting evidence still counts for every browser; only the live record is kept for the choice.
  if (keepsExternalRecord(req)) return browserId !== undefined && version !== null && noteExternalInstalled(browserId, version);
  const sameBrowser = browserId !== undefined && externalExtension?.browserId === browserId && externalExtensionPresent();
  const appeared = !sameBrowser || externalExtension?.version !== version;
  // Firefox runs a signed add-on it updates itself (x-extension-engine: gecko); Chromium sends none.
  const engine = geckoExtension(req) ? 'gecko' as const : undefined;
  externalExtension = { ...(sameBrowser ? externalExtension : {}), seenAt: Date.now(), version, browserId, engine };
  // Lasting evidence for Setup: this browser has the extension, in this version.
  const proved = browserId !== undefined && version !== null && noteExternalInstalled(browserId, version);
  return appeared || proved;
}

/** ChatGPT's own answer in the person's browser. It outlasts the tab: Setup keeps it until a signed-out answer. */
function noteExternalLogin(browserId: string, signedIn: boolean | null): void {
  if (!externalExtension || externalExtension.browserId !== browserId) return;
  externalExtension.signedIn = signedIn;
  externalExtension.loginAt = Date.now();
  if (signedIn !== null) noteExternalSignedIn(browserId, signedIn);
  scheduleBrowserPresence();
  changed();
}

/** One timer publishes the next expiry of either presence, even while the other keeps polling. */
function scheduleBrowserPresence(): void {
  if (browserPresenceTimer) clearTimeout(browserPresenceTimer);
  browserPresenceTimer = null;
  const now = Date.now();
  // A browser's version entry ages out too, and the reported version may change with it.
  const deadlines = [lastSeenAt, externalExtension?.seenAt ?? null, externalExtension?.loginAt ?? null, cosExtensionSeenAt,
    ...[...extensionVersions.values()].map(entry => entry.seenAt)]
    .filter((at): at is number => at !== null && at + BROWSER_PRESENT_MS > now)
    .map(at => at + BROWSER_PRESENT_MS);
  if (!server || deadlines.length === 0) return;
  browserPresenceTimer = setTimeout(() => {
    browserPresenceTimer = null;
    changed();
    scheduleBrowserPresence();
  }, Math.max(1, Math.min(...deadlines) - now + 1));
  browserPresenceTimer.unref?.();
}

function noteBrowserSeen(req: http.IncomingMessage): boolean {
  const externalAppeared = noteExternalExtension(req);
  const wasPresent = browserPresent();
  lastSeenAt = Date.now();
  scheduleBrowserPresence();
  return !wasPresent || externalAppeared;
}

/**
 * Forgets the token, so the next browser to ask gets a new one.
 *
 * The only remaining manual step in the extension's lifecycle, and it is a revocation
 * rather than a setup: there is nothing to press to connect.
 */
export async function unpair(): Promise<void> {
  // Clearing the credential is ambiguous: it is also what a fresh install or repaired
  // secrets store looks like, and those are intentionally allowed to provision silently.
  // This impossible-as-a-token sentinel preserves the user's explicit intent across both
  // the extension's next poll and an app restart.
  ++browserCredentialEpoch;
  cosSignInTransfer.cancel();
  await withBrowserCredentials(async () => {
    await setSecret('bridgeToken', BROWSER_DISCONNECTED);
    lastSeenAt = null;
    if (externalExtension) externalExtension.seenAt = null;
    cosExtensionSeenAt = null;
    scheduleBrowserPresence();
    clearCompanionDiagnostics();
    browserWake?.revoke();
    browserControl.reset();
    logInfo('bridge: browser disconnected');
    changed();
  });
}

// ------------------------------------------------------------------ helpers

/** Goal wire errors keep their code/retry policy and add a user-facing explanation. */
function goalJson(res: http.ServerResponse, status: number, body: unknown, origin: string | null): void {
  if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' && !('message' in body)) {
    body = { ...body, message: goalErrorMessage(body.error), messageKey: goalErrorKey(body.error) };
  }
  json(res, status, body, origin);
}

function json(res: http.ServerResponse, status: number, body: unknown, origin: string | null): void {
  const payload = JSON.stringify(body);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store'
  };
  if (origin) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-headers'] = 'authorization, content-type, x-extension-version, x-extension-protocol, x-extension-build, x-extension-browser, x-extension-host, x-extension-engine';
    headers['access-control-allow-methods'] = 'GET, POST, OPTIONS';
  }
  res.writeHead(status, headers);
  res.end(payload);
}

/**
 * Decides whether a request may be served at all, and what to echo back for CORS.
 *
 * The point of the check is to keep web pages out: a page can never suppress or forge
 * its Origin, so refusing every http(s) origin means chatgpt.com itself — and any
 * other site the user has open — cannot reach this server. `Origin: null` (a sandboxed
 * frame) is web content too, and is refused with them.
 *
 * A missing Origin is allowed, because Chrome does not always attach one to an
 * extension's own fetch once the extension holds host permission for 127.0.0.1. Those
 * requests still have to present the bearer token, which is the boundary that actually
 * carries the weight here; the Origin check is only the anti-web-page layer.
 */
function originOf(req: http.IncomingMessage): {
  ok: boolean;
  origin: string | null;
} {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin === '') return { ok: true, origin: null };
  // Firefox add-ons have their own extension scheme; a web page can no more forge it than Chrome's.
  if (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://')) return { ok: true, origin };
  return { ok: false, origin: null };
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Records which extension build is talking, and complains once if it is the wrong one.
 *
 * An extension a release behind fails in the least helpful way possible — it connects,
 * it pairs, and then some routes quietly do nothing. One warning naming both versions
 * turns that into something the Activity log answers directly.
 */
function extensionProtocol(req: http.IncomingMessage): number | null {
  const value = Number(req.headers['x-extension-protocol'] ?? NaN);
  return Number.isSafeInteger(value) ? value : null;
}

function protocolCompatible(req: http.IncomingMessage): boolean {
  return extensionProtocol(req) === BRIDGE_PROTOCOL;
}

/** Why the extension has not yet reloaded into the build this app ships, in the log's words. */
const EXTENSION_UPDATE_HOLDS: Record<string, string> = {
  'app-busy': 'a tool call is running in this app',
  sending: 'a message is being sent',
  commands: 'a browser command is still pending',
  'chat-busy': 'a ChatGPT tab is still answering',
  'already-tried': 'it already tried this update once; reload it in chrome://extensions',
  'folder-not-ready': 'its folder does not hold the new build yet',
  'browser-updates-itself': 'Firefox updates the signed add-on itself (about:addons → Check for Updates)'
};
/**
 * The hold last logged per browser, for the build this app ships. With two browsers reporting in turn,
 * one shared value made the browser without a hold reset the other's (2.1.39). A report without a hold
 * no longer resets it either: Firefox suspends the add-on between polls, each wake first reported no
 * hold, and the same reason was logged 907 times in 36 hours (VM, 2026-10-21).
 */
const extensionUpdateHoldLogged = new Map<string, { reason: string; build: string | null; at: number }>();
/** The same reason is said again after this long, so a long wait still shows in a recent log. */
const EXTENSION_UPDATE_HOLD_RELOG_MS = 6 * 60 * 60_000;

/** Logs once per browser and shipped build why an offered extension update is waiting, again when the reason changes. */
export function noteExtensionUpdateHold(hold: unknown, browser: string | null = null): void {
  const reason = typeof hold === 'string' && Object.hasOwn(EXTENSION_UPDATE_HOLDS, hold) ? hold : null;
  if (!reason) return;
  const key = browser ?? '';
  const build = shippedExtensionBuild();
  const last = extensionUpdateHoldLogged.get(key);
  const now = Date.now();
  if (last && last.reason === reason && last.build === build && now - last.at < EXTENSION_UPDATE_HOLD_RELOG_MS) return;
  extensionUpdateHoldLogged.delete(key);
  extensionUpdateHoldLogged.set(key, { reason, build, at: now });
  if (extensionUpdateHoldLogged.size > 16) extensionUpdateHoldLogged.delete(extensionUpdateHoldLogged.keys().next().value!);
  logInfo(`bridge: the browser extension waits to update: ${EXTENSION_UPDATE_HOLDS[reason]}`);
}

/**
 * The version the app reports: the oldest among browsers heard from recently, so an outdated copy
 * keeps its notice while a current one polls too. With none recent, the last one heard from: a
 * mismatched companion can fail the protocol gate before it ever counts as present.
 */
function reportedExtension(): { version: string; engine?: 'gecko' } | null {
  const now = Date.now();
  let oldest: { version: string; engine?: 'gecko'; seenAt: number } | null = null;
  let latest: { version: string; engine?: 'gecko'; seenAt: number } | null = null;
  for (const entry of extensionVersions.values()) {
    if (!latest || entry.seenAt >= latest.seenAt) latest = entry;
    if (now - entry.seenAt < BROWSER_PRESENT_MS && (!oldest || isNewer(oldest.version, entry.version))) oldest = entry;
  }
  const chosen = oldest ?? latest;
  return chosen && { version: chosen.version, ...(chosen.engine ? { engine: chosen.engine } : {}) };
}

function noteExtensionVersion(req: http.IncomingMessage): void {
  const version = req.headers['x-extension-version'];
  const protocol = extensionProtocol(req);
  const stamp = extensionBuildOf(req);
  if (stamp) {
    extensionBuildSeenAt.delete(stamp);
    extensionBuildSeenAt.set(stamp, Date.now());
    if (extensionBuildSeenAt.size > 16) extensionBuildSeenAt.delete(extensionBuildSeenAt.keys().next().value!);
  }
  if (typeof version !== 'string') return warnProtocol(protocol);
  const externalChanged = req.headers['x-extension-host'] === 'browser' && externalExtension?.version !== version.slice(0, 32) && !keepsExternalRecord(req);
  if (externalChanged) externalExtension = { version: version.slice(0, 32), seenAt: null };
  const extensionVersion = version.slice(0, 32);
  const before = reportedExtension();
  const source = browserOf(req) ?? (req.headers['x-extension-host'] === 'cos' ? 'cos' : 'unknown');
  extensionVersions.delete(source);
  extensionVersions.set(source, { version: extensionVersion, ...(geckoExtension(req) ? { engine: 'gecko' as const } : {}), seenAt: Date.now() });
  if (extensionVersions.size > 16) extensionVersions.delete(extensionVersions.keys().next().value!);
  const after = reportedExtension();
  const reportChanged = before?.version !== after?.version || before?.engine !== after?.engine;
  scheduleBrowserPresence();
  const key = `${extensionVersion}\u0000${stamp ?? ''}`;
  const announcedAt = announcedExtensions.get(key);
  if (announcedAt === undefined || Date.now() - announcedAt >= EXTENSION_ANNOUNCE_MS) {
    announcedExtensions.delete(key);
    announcedExtensions.set(key, Date.now());
    if (announcedExtensions.size > 16) announcedExtensions.delete(announcedExtensions.keys().next().value!);
    logInfo(`bridge: browser extension ${extensionVersion} connected${stamp ? ` (build ${stamp})` : ''}`);
    // Chrome answers "which manifest did I load" with the version and keeps running whatever
    // service worker it already had, so an extension folder replaced under a live browser
    // reports the new version and runs the old code — and every symptom after that points
    // somewhere else. Said once per announcement, and only when both ends reported a stamp.
    const shipped = shippedExtensionBuild();
    if (shipped && stamp && stamp !== shipped) {
      // Expected after every app update: the extension updates itself once no chat is busy.
      // Only an extension loaded from some other folder stays behind and needs a manual reload.
      logInfo(geckoExtension(req)
        ? `bridge: Firefox is running add-on build ${stamp}, but this app ships ${shipped}. Firefox updates the ` +
          'add-on by itself; to do it now, choose Check for Updates on its about:addons page.'
        : `bridge: the browser is running extension build ${stamp}, but this app ships ${shipped}. ` +
          'It updates itself once no chat is busy. If it stays on the old build, Chrome loaded it from a ' +
          'different folder: load the CoS extension folder again at chrome://extensions.'
      );
    }
    // Even an incompatible peer reports its version before the protocol fence.
    // Publish that evidence without falsely granting compatible browser presence.
    changed();
  } else if (externalChanged || reportChanged) changed();
  warnProtocol(protocol);
}

function warnProtocol(protocol: number | null): void {
  if (!versionWarned && protocol !== null && protocol !== BRIDGE_PROTOCOL) {
    versionWarned = true;
    logWarn(
      `bridge: the browser extension speaks protocol ${protocol} but this app speaks ${BRIDGE_PROTOCOL}. ` +
        `Reload the extension from the folder shipped with app ${APP_VERSION}.`
    );
  }
}

async function authorised(req: http.IncomingMessage): Promise<boolean> {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const token = await getSecret('bridgeToken');
  if (!token || token === BROWSER_DISCONNECTED) return false;
  return safeEqual(header.slice(7), token);
}

async function browserDisconnected(): Promise<boolean> {
  return (await getSecret('bridgeToken')) === BROWSER_DISCONNECTED;
}

function readBody(req: http.IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let overflowed = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      // Past the cap nothing more is kept, but the stream is still consumed and
      // discarded. Destroying the socket instead would reach the extension as
      // ECONNRESET, which it cannot tell apart from the app having crashed.
      if (overflowed) return;
      size += chunk.length;
      if (size > limit) {
        overflowed = true;
        chunks.length = 0;
        reject(new Error('body_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        // The JSON value `null` carries nothing, like an empty body, and would otherwise reach a route that reads a field of it.
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {});
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Answers an over-sized body.
 *
 * A real status is worth more than a dropped connection here: the extension retries on
 * a network error and would post the same over-sized batch again forever, where a 413
 * tells it to split the batch. The rest of the body is drained by readBody, and the
 * request timeout bounds a client that never stops sending.
 */
function tooLarge(res: http.ServerResponse, origin: string | null): void {
  json(res, 413, { error: 'body_too_large' }, origin);
}

function rateLimited(): boolean {
  const now = Date.now();
  // A clock corrected backwards leaves the window starting in the future; it would never close.
  const behind = requestWindow.start - now;
  if (behind >= 1000) logInfo(`bridge: the clock moved back ${Math.round(behind / 1000)} s; the request limit starts counting again`);
  if (now < requestWindow.start || now - requestWindow.start > 60_000) requestWindow = { start: now, count: 0 };
  requestWindow.count += 1;
  return requestWindow.count > RATE_LIMIT;
}

// ---------------------------------------------------------------- validation

const OBSERVATION_KINDS = new Set([
  'model_selection',
  'conversation_title',
  'user_message',
  'assistant_message',
  'native_image',
  'page_tool',
  // A turn's round outline: presentation stored beside the log (shared/turn-trace.ts).
  'turn_trace',
  // Complete surviving assistant message ids/provider UUIDs for one turn, used to retract discarded streaming drafts.
  'turn_messages',
  'turn_start',
  'turn_end',
  'chat_error',
  // Not stored as transcript content. These request records populate the exact
  // requestId -> conversationId correlation registry.
  'tool_evidence',
  // Connector identity proof (connector-identity.ts); never transcript content.
  'app_sightings',
  // Where a chat's stream named request ids (session/request-trace.ts); diagnostics only.
  'request_trace'
]);
const OUTCOMES = new Set(['completed', 'failed', 'stopped', 'interrupted', 'stalled', 'unknown']);
const MAX_OBSERVATIONS = 200;
/** Connector requests accepted from one turn. Far above any real turn's call count. */
const MAX_CALL_EVIDENCE = 200;
/** The shape of a tool name we are willing to match a recorded call against. */
const TOOL_NAME = /^[a-z0-9_.-]{1,64}$/i;

/**
 * Rebuilds the per-call evidence the page reported, field by field.
 *
 * The extension read this out of ChatGPT's React state, and the page can post the same
 * message shape itself, so none of it is trusted: every field is reconstructed rather than
 * copied, the tool name is *checked* against its pattern and never trimmed to fit (trimming
 * turns a value that failed validation into one that passes), and duplicate message ids are
 * dropped on both sides rather than one of them being picked.
 *
 * What this evidence may do is bounded in the recorder, not here: it can say which
 * conversation a call this app *already ran* belongs to. It never creates a record, never
 * names an agent, and never carries an argument value.
 */
/**
 * @param untooled when true, a sighting with no tool name is kept as long as it carries a
 *   request id. Attribution and rendering want different things from this list. A tool row
 *   in the transcript is meaningless without a tool name, so `/events` still requires one;
 *   the request-id -> conversation join does not use the name at all, and requiring one
 *   there meant an id ChatGPT had already published was ignored until the `api_tool`
 *   message it belonged to cleared the safety check — routinely longer than the recorder's
 *   evidence window, so the call was filed under Unattributed activity while the page had
 *   been able to name its owner the whole time.
 */
function parseCallEvidence(input: unknown, untooled = false): PageCallEvidence[] {
  if (!Array.isArray(input)) return [];
  const out: PageCallEvidence[] = [];
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const raw of input.slice(0, MAX_CALL_EVIDENCE)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const tool = typeof item['tool'] === 'string' && TOOL_NAME.test(item['tool']) ? item['tool'] : '';
    const requestId =
      typeof item['requestId'] === 'string' && /^[a-z0-9_-]{1,100}$/i.test(item['requestId']) ? item['requestId'] : null;
    const pageMessageId = typeof item['messageId'] === 'string' ? item['messageId'].slice(0, 120) : '';
    const bare = untooled && requestId !== null;
    if (!tool && !bare) continue;
    // A stream origin has no message to name. It is read off the `/f/conversation` SSE body
    // before ChatGPT has mounted anything, so `messageId` is null by construction — and the one
    // route that accepts bare evidence, `/correlations`, reads only `requestId` and never looks
    // at the message. Requiring one here therefore dropped every stream-derived id silently:
    // the page published the exact join up to eighteen seconds *before* the call arrived, the app
    // answered `bad_request_evidence` without a log line, and the call still waited out the full
    // twenty-second identity window and was filed under Unattributed activity. Reported with
    // before/after measurements on the live page in #393: `identity_ms` 15001 -> 2, and no
    // attribution repair reload afterwards. The durable correlation registry also requires a
    // nonempty message key when restoring after restart, so a pre-DOM stream sighting gets one
    // deterministic, explicitly non-provider identity. It is never used for transcript joins;
    // requestId remains the only ownership key.
    const stream = bare && !pageMessageId;
    const messageId = stream ? `stream:${requestId}` : pageMessageId;
    if (!messageId) continue;
    if (seen.has(messageId)) {
      // Re-observing the same exact stream request is one fact. A reused provider message id is
      // ambiguous and still drops both sides as before.
      if (!stream) duplicated.add(messageId);
      continue;
    }
    seen.add(messageId);
    out.push({
      messageId,
      tool,
      order: typeof item['order'] === 'number' && Number.isFinite(item['order'])
        ? Math.max(0, Math.min(MAX_CALL_EVIDENCE, Math.floor(item['order'])))
        : out.length,
      answered: item['answered'] === true,
      // Rebuilt like everything else here — an opaque id checked for shape, and a finite
      // number — so the page cannot smuggle anything through them.
      requestId,
      createTime:
        typeof item['createTime'] === 'number' && Number.isFinite(item['createTime']) ? item['createTime'] : null
    });
  }
  return out.filter((call) => !duplicated.has(call.messageId));
}

/**
 * Turns whatever the extension posted into observations we are willing to store.
 *
 * The extension reads an undocumented page that can change under it, so nothing from
 * it is trusted structurally: unknown kinds are dropped, text is capped, and an impossible
 * timestamp is replaced with now. Historical transcript timestamps are valid input: opening
 * a months-old chat is exactly when we need ChatGPT's own creation time so its messages can
 * be interleaved with already-recorded MCP calls instead of all appearing at reload time.
 */
function parseObservations(input: unknown): ChatObservation[] {
  if (!Array.isArray(input)) return [];
  const now = Date.now();
  const earliestChatGpt = Date.UTC(2022, 10, 30);
  const out: ChatObservation[] = [];
  for (const raw of input.slice(0, MAX_OBSERVATIONS)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const kind = typeof item['kind'] === 'string' ? item['kind'] : '';
    if (!OBSERVATION_KINDS.has(kind)) continue;
    const time = typeof item['time'] === 'number' && Number.isFinite(item['time']) ? item['time'] : now;
    const observation: ChatObservation = {
      kind: kind as ChatObservation['kind'],
      time: time > now + 60_000 || time < earliestChatGpt ? now : time
    };
    if (kind === 'app_sightings') {
      const apps: AppSighting[] = [];
      for (const rawApp of Array.isArray(item['apps']) ? item['apps'].slice(0, 200) : []) {
        const app = rawApp && typeof rawApp === 'object' ? rawApp as Record<string, unknown> : null;
        const requestId = typeof app?.['requestId'] === 'string' ? app['requestId'].slice(0, 100) : '';
        const appId = typeof app?.['appId'] === 'string' ? app['appId'].slice(0, 200) : '';
        if (!requestId || !appId) continue;
        apps.push({ requestId, appId, linkId: typeof app?.['linkId'] === 'string' ? app['linkId'].slice(0, 200) : null,
          appName: typeof app?.['appName'] === 'string' ? app['appName'].slice(0, 200) : null });
      }
      observation.apps = apps;
      out.push(observation);
      continue;
    }
    if (kind === 'request_trace') {
      const traces: RequestTrace[] = [];
      for (const rawTrace of Array.isArray(item['traces']) ? item['traces'].slice(0, 16) : []) {
        const trace = rawTrace && typeof rawTrace === 'object' ? rawTrace as Record<string, unknown> : null;
        const requestId = typeof trace?.['requestId'] === 'string' ? trace['requestId'] : '';
        const path = typeof trace?.['path'] === 'string' ? trace['path'] : '';
        if (/^(?:wfr_[a-zA-Z0-9_-]{1,96}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(requestId) && /^[A-Za-z0-9_./:>*[\]-]{1,200}$/.test(path)) traces.push({ requestId, path });
      }
      observation.traces = traces;
      out.push(observation);
      continue;
    }
    if (item['authoredTime'] === true) observation.authoredTime = true;
    if ((kind === 'assistant_message' || kind === 'user_message') && typeof item['authoredAt'] === 'number' &&
        Number.isFinite(item['authoredAt']) && item['authoredAt'] >= earliestChatGpt && item['authoredAt'] <= now + 60_000) {
      observation.authoredAt = item['authoredAt'];
    }
    if (item['authoredNow'] === true && kind === 'user_message') observation.authoredNow = true;
    if (typeof item['activeNow'] === 'boolean' && (kind === 'assistant_message' || kind === 'page_tool')) observation.activeNow = item['activeNow'];
    if (kind === 'model_selection') {
      if (typeof item['model'] !== 'string' || !/^[a-zA-Z0-9 ._-]{1,80}$/.test(item['model'])) continue;
      observation.model = item['model'];
      if (isReasoningEffort(item['reasoningEffort'])) {
        observation.reasoningEffort = item['reasoningEffort'];
      }
    }
    // Long final handoff-style answers are valid transcript content too. Keep this aligned
    // with the page-side assistant bound so the bridge does not silently become the next
    // truncation point after Fiber/content.js accepted the whole message.
    if (typeof item['text'] === 'string') observation.text = item['text'].slice(0, 256_000);
    // The model the page's own send request named for this message: count proof for Usage.
    if (kind === 'user_message' && typeof item['model'] === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(item['model'])) {
      observation.model = item['model'];
    }
    if (kind === 'user_message' && typeof item['messageId'] === 'string') {
      if (item['reaction'] === null) observation.reaction = null;
      else {
        const reaction = messageReaction(item['reaction']);
        if (reaction) observation.reaction = reaction;
      }
    }
    // Edit & resubmit (#365): a question's place in ChatGPT's message tree, and whether the page proved
    // that questions sharing it are versions of one message.
    if (kind === 'user_message' && typeof item['parentId'] === 'string' &&
        (item['parentId'] === 'root' || /^[A-Za-z0-9:_-]{8,190}$/.test(item['parentId']))) {
      observation.parentId = item['parentId'];
      if (item['parentExact'] === true) observation.parentExact = true;
    }
    if (kind === 'user_message' && Array.isArray(item['attachments'])) {
      observation.attachments = item['attachments'].slice(0, 4).filter(file => file && typeof file === 'object' &&
        typeof file.id === 'string' && file.id.length > 0 && file.id.length <= 100 && typeof file.name === 'string' && file.name.length > 0 && file.name.length <= 200 &&
        /^image\/[a-z0-9.+-]{1,80}$/i.test(file.mimeType) && Number.isSafeInteger(file.size) && file.size >= 0 && file.size <= 512 * 1024 * 1024)
        .map(file => ({ id: file.id, name: file.name, size: file.size, mimeType: file.mimeType }));
    }
    if (typeof item['messageId'] === 'string') {
      // Fiber's exact logical assistant tuple can span 190 characters. A prefix
      // is a different identity and can merge otherwise distinct authored rows.
      if (!item['messageId'].length || item['messageId'].length > 190) continue;
      observation.messageId = item['messageId'];
    }
    if ((kind === 'assistant_message' || (kind === 'turn_end' && item['outcome'] === 'completed')) && typeof item['providerMessageId'] === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item['providerMessageId'])) {
      observation.providerMessageId = item['providerMessageId'];
    }
    if (kind === 'assistant_message') {
      const references = messageReferences(item['references']);
      if (references) observation.references = references;
    }
    if (kind === 'assistant_message' && typeof item['resolvedModel'] === 'string' &&
        /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(item['resolvedModel'])) {
      observation.resolvedModel = item['resolvedModel'];
    }
    if (kind === 'native_image') {
      if (typeof item['messageId'] !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item['messageId']) ||
          typeof item['providerAssetId'] !== 'string' || !/^file_[A-Za-z0-9_-]{8,100}$/.test(item['providerAssetId']) ||
          (item['providerRole'] !== 'tool' && item['providerRole'] !== 'assistant')) continue;
      observation.messageId = item['messageId'];
      observation.providerAssetId = item['providerAssetId'];
      observation.providerRole = item['providerRole'];
      if (item['providerChannel'] === 'final') observation.providerChannel = 'final';
      else if (item['providerChannel'] !== undefined) continue;
      if (item['providerStatus'] === 'in_progress' || item['providerStatus'] === 'finished_successfully') {
        observation.providerStatus = item['providerStatus'];
      } else if (item['providerStatus'] !== undefined) continue;
      const width = Number.isSafeInteger(item['width']) && Number(item['width']) > 0 && Number(item['width']) <= 30_000
        ? Number(item['width']) : undefined;
      const height = Number.isSafeInteger(item['height']) && Number(item['height']) > 0 && Number(item['height']) <= 30_000
        ? Number(item['height']) : undefined;
      if ((item['width'] !== undefined && width === undefined) || (item['height'] !== undefined && height === undefined)) continue;
      if (width) observation.width = width;
      if (height) observation.height = height;
      const previewErrors = new Set(['not_loaded', 'ambiguous', 'tainted', 'oversized', 'invalid', 'quota']);
      if (item['previewStatus'] === 'pending' || item['previewStatus'] === 'available' || item['previewStatus'] === 'unavailable') {
        observation.previewStatus = item['previewStatus'];
      }
      if (typeof item['previewError'] === 'string' && previewErrors.has(item['previewError'])) {
        observation.previewError = item['previewError'] as ChatObservation['previewError'];
      }
      const sourceOversized = Boolean(width && height && width * height > 30_000_000);
      if (sourceOversized) {
        observation.previewStatus = 'unavailable';
        observation.previewError = 'oversized';
      }
      if (typeof item['previewDataUrl'] === 'string') {
        const dataUrl = item['previewDataUrl'];
        const previewWidth = Number.isSafeInteger(item['previewWidth']) && Number(item['previewWidth']) > 0 && Number(item['previewWidth']) <= 1600
          ? Number(item['previewWidth']) : undefined;
        const previewHeight = Number.isSafeInteger(item['previewHeight']) && Number(item['previewHeight']) > 0 && Number(item['previewHeight']) <= 1600
          ? Number(item['previewHeight']) : undefined;
        if (!sourceOversized && observation.providerStatus !== 'finished_successfully') {
          // Metadata may describe progressive native output, but only the provider's exact
          // completed-image status admits pixels at the authoritative local boundary.
          observation.previewStatus = 'pending';
          delete observation.previewError;
        } else if (!sourceOversized && /^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/.test(dataUrl) && dataUrl.length <= 512_100 &&
            previewWidth && previewHeight && previewWidth * previewHeight <= 2_560_000) {
          observation.previewDataUrl = dataUrl;
          observation.previewWidth = previewWidth;
          observation.previewHeight = previewHeight;
          observation.previewStatus = 'available';
        } else if (!sourceOversized) {
          observation.previewStatus = 'unavailable';
          observation.previewError = 'invalid';
        }
      }
    }
    if (typeof item['turnId'] === 'string') observation.turnId = item['turnId'].slice(0, 100);
    if (kind === 'turn_trace') {
      const trace = turnTrace(item['trace']);
      if (!trace || !observation.turnId) continue;
      observation.trace = trace;
      // The user message that opened the page turn the outline was read from (#1301).
      if (typeof item['question'] === 'string' && /^[A-Za-z0-9_:.-]{1,200}$/.test(item['question'])) observation.question = item['question'];
    }
    if (kind === 'turn_messages') {
      const rawTurnId = item['turnId'];
      const rawIds = item['messageIds'];
      if (typeof rawTurnId !== 'string' || !rawTurnId.length || rawTurnId.length > 100) continue;
      if (!Array.isArray(rawIds) || rawIds.length > 400) continue;
      const validIds = rawIds.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 200);
      if (!validIds) continue;
      observation.turnId = rawTurnId;
      observation.messageIds = [...rawIds];
      if (item['settled'] === true) observation.settled = true;
    }
    if ((kind === 'assistant_message' || kind === 'turn_messages') && typeof item['docId'] === 'string' &&
        /^[a-z0-9_-]{1,80}$/i.test(item['docId'])) {
      observation.docId = item['docId'];
    }
    if ((kind === 'assistant_message' || kind === 'turn_messages') && typeof item['docSeq'] === 'number' &&
        Number.isSafeInteger(item['docSeq']) && item['docSeq'] >= 0) {
      observation.docSeq = item['docSeq'];
    }
    if (typeof item['renderedHtml'] === 'string') {
      // Keep the whole compact rendering of a stable final through /events.
      // Cutting its last 100k here could silently lose the end of a handoff.
      const finalAssistant = kind === 'assistant_message' && item['state'] === 'final' && item['final'] === true;
      observation.renderedHtml = item['renderedHtml'].slice(0, finalAssistant ? 256_000 : 120_000);
    }
    if (item['state'] === 'streaming' || item['state'] === 'final') observation.state = item['state'];
    if (typeof item['fiberConversationId'] === 'string') {
      const fiberId = conversationId(item['fiberConversationId']);
      if (fiberId) observation.fiberConversationId = fiberId;
    }
    if (item['final'] === true) observation.final = true;
    if (typeof item['outcome'] === 'string' && OUTCOMES.has(item['outcome'])) {
      observation.outcome = item['outcome'] as ChatObservation['outcome'];
    }
    if (((kind === 'turn_end' && observation.outcome === 'failed') || kind === 'chat_error') && item['reason'] === 'thinking_failed') {
      observation.reason = 'thinking_failed';
    }
    if (kind === 'chat_error' && item['reason'] === 'stream_gone') observation.reason = 'stream_gone';
    if (
      item['goalEligible'] === true &&
      kind === 'assistant_message' &&
      item['final'] === true &&
      item['state'] === 'final'
    ) {
      observation.goalEligible = true;
    }
    if (typeof item['detail'] === 'string') observation.detail = item['detail'].slice(0, 500);
    if (kind === 'turn_end' && item['continued'] === true) observation.continued = true;
    if (typeof item['recoverable'] === 'boolean') observation.recoverable = item['recoverable'];
    if (item['blocking'] === true) observation.blocking = true;
    if (kind === 'chat_error' && item['blocking'] === true && typeof item['retryAt'] === 'number' &&
        Number.isFinite(item['retryAt']) && item['retryAt'] > observation.time &&
        item['retryAt'] - observation.time <= 24 * 60 * 60_000) observation.retryAt = Math.floor(item['retryAt']);
    if (Array.isArray(item['calls'])) {
      observation.calls = parseCallEvidence(item['calls'], kind === 'tool_evidence' && Boolean(observation.turnId));
    }
    out.push(observation);
  }
  return out;
}

/**
 * Resolves a worker's terminal assistant row across the browser journal's batching boundary.
 *
 * content.js closes a generation synchronously, but its final Fiber refresh crosses a MAIN-world
 * async hop. `turn_end` can therefore reach one `/events` batch and the matching final assistant
 * row the next. Requiring both in one HTTP body turns a completed worker into a zombie even though
 * the recorder already has both facts durably.
 *
 * The shared completed-final reader checks the current question and real work,
 * independently of transcript presentation order. Neither a page-local turn id
 * nor a separate turn_end is required when exact native final evidence survives.
 * An old final cannot close a newer question or generation.
 */
async function workerFinalAcrossBatches(
  sessionId: string,
  conversationId: string,
  observations?: readonly ChatObservation[]
): Promise<string | null> {
  if (observations && !observations.some(entry => entry.kind === 'turn_end' ||
      (entry.kind === 'assistant_message' && (entry.final === true || entry.state === 'final')))) return null;
  // Share the same current-question/current-work fence as Continue and Goal. This also
  // accepts exact native image finals and reloads that lost the page-local turn id.
  const final = await readCompletedFinal(sessionId, conversationId);
  return final ? final.text || 'Worker completed its native final answer.' : null;
}

/** Join delivery and recorded turn evidence in either arrival order, at their existing owners. */
async function reconcileDeliveredWorkerTurn(id: string, sessionId: string): Promise<boolean> {
  const worker = agentInfoForOwnedConversation(id);
  if (worker?.role !== 'worker' || !['waking', 'active'].includes(worker.state) || !worker.lastRevivalCommandId) return false;
  const command = commands.find(row => row.id === worker.lastRevivalCommandId && row.spec.type === 'revive' &&
    row.spec.conversationId === id && row.spec.runId === worker.runId && row.spec.agent === worker.id);
  if (!command || command.claimedAt === null || !revivalDeliveryProven(command)) return false;
  const { spec, claimedAt, createdAt, owner } = command;
  const recent = await readRecentEvents(sessionId, 256, { kinds: ['turn_start'], agent: worker.id });
  const start = [...recent].reverse().find(row => row.kind === 'turn_start' &&
    row.time >= claimedAt && row.time > (worker.sleptAt ?? 0));
  // Reads yield: a newer wake may reuse this command object, or the family may have stopped.
  const current = agentInfoForOwnedConversation(id);
  if (!start || !current || !commands.includes(command) || command.spec !== spec || command.claimedAt !== claimedAt ||
      command.createdAt !== createdAt || command.owner !== owner || current?.runId !== worker.runId ||
      current.state !== worker.state || current.sleptAt !== worker.sleptAt ||
      current.lastRevivalCommandId !== worker.lastRevivalCommandId || !revivalDeliveryProven(command)) return false;
  noteAgentAlive(id, 'turn', start.time);
  return true;
}

/** The same durable final/report boundary serves observation delivery and a late send ACK. */
async function reconcileWorkerFinish(id: string, sessionId: string, observations?: readonly ChatObservation[]): Promise<boolean> {
  const deliveredTurn = await reconcileDeliveredWorkerTurn(id, sessionId);
  // An ACK alone cannot make a historical final current, including after an MCP-only wake.
  if (!observations && !deliveredTurn) return true;
  let worker = agentInfoForOwnedConversation(id);
  if (worker?.role !== 'worker') return true;
  let retainedTerminalText: string | null = null;
  if (worker.state === 'sleeping' && worker.silenceParked && !worker.revivable) {
    const completed = await readCompletedFinal(
      sessionId,
      id,
      worker.silenceRecoveryTurnId ?? undefined
    );
    const observedEndTurn = observations
      ? [...observations].reverse().find(
          (entry) => entry.kind === 'turn_end' && typeof entry.turnId === 'string' && entry.turnId.length > 0
        )?.turnId ?? null
      : null;
    const terminalTurn = worker.silenceRecoveryTurnId ?? observedEndTurn;
    const ended = completed
      ? true
      : Boolean(terminalTurn && await turnEndedDurably(sessionId, id, terminalTurn));
    if (!ended || !reactivateSilentCeilingRunForTerminal(id)) return true;
    retainedTerminalText = completed?.text || 'Worker turn ended without a canonical final answer.';
    worker = agentInfoForOwnedConversation(id);
  }
  if (!worker || (!retainedTerminalText && !['active', 'detached', 'invited'].includes(worker.state))) return true;
  const finalText = retainedTerminalText ?? await workerFinalAcrossBatches(sessionId, id, observations);
  const current = agentInfoForOwnedConversation(id);
  if (!finalText || !current || current.runId !== worker.runId || current.state !== worker.state ||
      current.sleptAt !== worker.sleptAt || current.lastRevivalCommandId !== worker.lastRevivalCommandId) return true;
  const staged = stageWorkerConversationFinish(id, finalText);
  if (!staged?.report) return true;
  try {
    if (!(await persistCriticalSwarmNow())) {
      staged.rollback();
      return false;
    }
  } catch (err) {
    staged.rollback();
    logWarn(`bridge: final state for worker conversation ${id} is not durable yet — ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  staged.commit();
  await recordAgentMessage(staged.report, 'sent', id);
  if (staged.info.runId) {
    await wakeQueuedStoppedWorkers([worker.id], staged.info.runId);
    releaseQuiescentRun({}, staged.info.runId);
  }
  return true;
}

function conversationId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // ChatGPT conversation ids are uuid-shaped; anything else is not one.
  return /^[0-9a-f-]{8,64}$/i.test(value) ? value : null;
}

const MAX_ACTIVITY_CALL_ID_CHARS = 200;
const MAX_ACTIVITY_DETAIL_TEXT_CHARS = 8_000;
const BINARY_OMISSION = (chars: number): string => `<binary payload omitted: ${chars} characters>`;

/** Browser-facing status from canonical stored evidence, never inferred by the content script. */
function activityDisplayOutcome(call: ToolCallRecord): { code: string; label: string; exitCode?: number | null } {
  const process = call.process;
  if (process) {
    if (process.completedAt === undefined) return { code: 'started', label: 'started' };
    if (typeof process.exitCode !== 'number' || !Number.isFinite(process.exitCode)) {
      return { code: 'finished', label: 'finished · exit unknown', exitCode: null };
    }
    if (process.exitCode !== 0) return { code: 'failed', label: `failed · exit ${process.exitCode}`, exitCode: process.exitCode };
    return { code: 'completed', label: 'completed', exitCode: 0 };
  }
  const normalized = normalizedToolOutcome(call);
  if (normalized === 'ok') return { code: 'completed', label: 'completed' };
  if (normalized === 'tool_rejected') return { code: 'refused', label: 'refused' };
  if (normalized === 'tool_internal_error') return { code: 'internal_error', label: 'internal error' };
  if (normalized === 'tool_execution_error') return { code: 'failed', label: 'failed' };
  if (normalized === 'process_exit_nonzero') {
    const exit = /^✕ exit (-?\d+)$/.exec(call.summary.metric ?? '');
    return exit ? { code: 'failed', label: `failed · exit ${exit[1]}`, exitCode: Number(exit[1]) }
      : { code: 'failed', label: 'failed' };
  }
  return { code: 'unknown', label: 'unknown' };
}

function activityDurationMs(call: ToolCallRecord): number | null {
  const duration = call.process?.completedAt !== undefined ? call.process.durationMs : call.durationMs;
  return typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? duration : null;
}

/** Removes binary payloads from the already-redacted stored copy without mutating history. */
function scrubActivityDetailBinary(text: string): string {
  const replace = (value: string): string => BINARY_OMISSION(value.length);
  return text
    // Both forms deliberately accept end-of-preview in place of a closing quote. StoredText
    // prefixes are cut before this projection, so requiring a terminator leaks the final
    // partial binary field precisely when its full body was already bounded away.
    .replace(/data:[^;,\s"']{1,100};base64,[a-z0-9+/=\r\n]+/gi, replace)
    .replace(/(["'](?:data|blob|dataBase64)["']\s*:\s*)(["'])([\s\S]*?)(\2|$)/gi,
      (_all, head: string, quote: string, payload: string, tail: string) =>
        `${head}${quote}${BINARY_OMISSION(payload.length)}${tail}`)
    // An unlabelled long base64 body still needs removal, but ordinary long prose made only
    // of letters must remain readable. Punctuation/padding is the distinguishing evidence.
    .replace(/(?=[a-z0-9+/=]{256,})(?=[a-z0-9+/=]*[+/=])[a-z0-9+/]{256,}={0,2}/gi, replace);
}

/** Keep readable MCP text/resource text while omitting image/audio/blob bodies. */
function readableActivityResult(text: string): string {
  const scrubbed = scrubActivityDetailBinary(text);
  try {
    const value = JSON.parse(scrubbed) as { content?: unknown[]; structuredContent?: unknown };
    if (value && Array.isArray(value.content)) {
      const readable: string[] = [];
      const scrubbedMarker = /<binary payload omitted: \d+ characters>/.exec(scrubbed)?.[0] ?? null;
      let omittedBinary = scrubbedMarker !== null;
      for (const block of value.content as Array<Record<string, unknown>>) {
        if (block?.type === 'text' && typeof block.text === 'string') readable.push(block.text);
        else if (block?.type === 'resource' && block.resource && typeof block.resource === 'object' &&
            typeof (block.resource as { text?: unknown }).text === 'string') {
          readable.push((block.resource as { text: string }).text);
        } else if (block && ['image', 'audio', 'resource'].includes(String(block.type ?? ''))) omittedBinary = true;
      }
      if (readable.length || omittedBinary) {
        if (omittedBinary) readable.push(scrubbedMarker ?? '<binary payload omitted>');
        return readable.join('\n\n');
      }
      if (value.structuredContent !== undefined) return scrubActivityDetailBinary(JSON.stringify(value.structuredContent, null, 2));
    }
  } catch {
    // A bounded overflow prefix can end mid-JSON. The regex scrub above remains authoritative.
  }
  return scrubbed;
}

function activityStoredPreview(stored: StoredText, result = false): { text: string; truncated: boolean; chars: number } {
  const chars = Number.isFinite(stored.chars) && stored.chars >= 0 ? Math.floor(stored.chars) : stored.text.length;
  // A truncated StoredText appends an internal overflow-asset suffix after the original 8k
  // prefix. Slice first so the browser never receives that local asset identity or promise.
  const inline = stored.text.slice(0, MAX_ACTIVITY_DETAIL_TEXT_CHARS);
  const readable = result ? readableActivityResult(inline) : scrubActivityDetailBinary(inline);
  return {
    text: readable.slice(0, MAX_ACTIVITY_DETAIL_TEXT_CHARS),
    truncated: stored.truncated === true || stored.text.length > MAX_ACTIVITY_DETAIL_TEXT_CHARS || readable.length > MAX_ACTIVITY_DETAIL_TEXT_CHARS,
    chars
  };
}

/**
 * May the goal loop write the next message in this chat?
 *
 * The switch is one setting, but it is the *prime's* setting. A spawned worker already has
 * an author for its user turns — the prime, through the agents tool — and its brief is the
 * whole of the objective it was given. Letting the loop type into it too puts two hands on
 * one wheel: the worker answers a question its prime never asked, finishes against that
 * instead, and reports back work nobody ordered. Worse, every worker in a run would be
 * spending OpenRouter credit in parallel on drafts the prime is about to override anyway.
 *
 * So: on for the prime, on for an ordinary solo chat that has never been a worker, and off for
 * every active, dormant or explicitly retired worker, whatever the global switch says. Worker
 * identity outlives the scarce active-run claim, so this check uses durable ownership/fences
 * rather than treating `run === null` as proof that a chat is solo.
 */
export function goalWorkerChat(id: string): boolean {
  // Membership in any state, not the owner lookup: a worker chat remains a worker forever —
  // parked with its run, finished at the context ceiling, or retired after the run — and the
  // loop must never author user turns in it, nor a Compact & Resume be typed into it. The owner
  // lookup deliberately forgets a worker that is over, which is how two ceiling-finished workers
  // were compacted like plain chats on 2026-09-03.
  return isGoalDecisionChat(id) || isWorkerConversation(id) || retiredWorkerForConversation(id) !== null;
}

/**
 * Is the loop kept out of this chat, and why?
 *
 * Two reasons, one gate. A worker chat is the prime's to write (see goalWorkerChat). A chat
 * the user **blocked** in the app is one they took this app's hands off: its tool calls are
 * refused, so a loop, a goal or an automatic compaction that kept typing into it would drive
 * ChatGPT on without the tools every one of those turns assumes — the model would answer
 * `CHAT_BLOCKED` refusals for as long as the loop kept asking. Block therefore stops the
 * loop as well as the tools, and releasing the chat is what brings the loop back: the
 * stored goal and switch are kept, only their effect is suspended. Reported to the page as
 * `goal.blocked` so the switch drawn off says why. Worker wins when both apply, because that
 * one never lifts.
 */
function goalBlockReason(id: string): 'worker' | 'blocked' | '' {
  if (goalWorkerChat(id)) return 'worker';
  if (isChatBlocked(id)) return 'blocked';
  return '';
}

export type SessionControlsView = {
  sessionId: string;
  recovery?: import('../shared/recovery.js').RecoveryCountdown[];
  plan: import('../shared/agent-plan.js').AgentPlan | null;
  /** Steps handed to the person (#1695), open and answered. */
  userRequests?: UserRequestView[];
  conversationId: string;
  automation: 'off' | 'goal' | 'loop';
  loopAfterTurn?: boolean;
  proLoopDelivery?: boolean;
  objective: string;
  activeTurnId: string | null;
  /**
   * A turn this chat's page still holds open although the app no longer counts it as work (its
   * activity ended; 2.1.47 round). The page takes no message while it holds one, so Stop is
   * offered for it: the app shows no Working, but the person is not left without a way out.
   */
  heldTurnId?: string | null;
  finishHeld: boolean;
  queueAtFinish?: boolean;
  canInject?: boolean;
  canSendDirectly?: boolean;
  finishWaiting?: boolean;
  stopPending?: boolean;
  goalDraft?: Pick<import('./goal.js').GoalDraftView, 'stage' | 'model' | 'text' | 'error'> | null;
  goalWait?: import('../shared/goal.js').GoalWait | null;
  finishGoalDraft?: Pick<import('./goal.js').GoalDraftView, 'stage' | 'model' | 'text' | 'error'> | null;
  blocked: 'worker' | 'blocked' | '';
  job: ResumeJobView | null;
  selectedAnswerRecoveryAvailable?: boolean;
  /**
   * The session's latest saved summary, offered when a Compact & Resume has waited STUCK_SUMMARY_MS without
   * ChatGPT writing one (2026-11-01): "Continue in a new chat from the last summary" replaces that ticket.
   */
  lastSummary?: { handoffId: string; createdAt: number; earlierChat: boolean } | null;
  /**
   * No page picked up this chat's repairs, so recovery gave up (#1787); in memory, lifted when the page
   * polls again. Not the session list's durable `recoveryStopped`.
   */
  pageless?: boolean;
};

/** Renderer authority is a durable session, never a caller-supplied browser identity. */
async function controlledConversation(sessionId: string): Promise<string> {
  const session = await getSession(sessionId);
  const id = session?.conversationId;
  if (!id) throw new Error('session_not_recorded');
  if (await conversationWasSuperseded(id)) throw new Error('conversation_superseded');
  if ((await getSession(sessionId))?.conversationId !== id) throw new Error('conversation_changed');
  return id;
}

/**
 * Steps handed to the person (#1695); expected files are looked up for the open ones only. The open
 * steps of this chat's sub-agents (workers, at any depth) come after its own, so the person sees
 * every step waiting for them in the chat they watch.
 */
export async function userRequestViews(sessionId: string): Promise<UserRequestView[]> {
  const own = await readSessionUserRequests(sessionId);
  const views: UserRequestView[] = await Promise.all(own.map(async request =>
    ({ ...request, found: request.state === 'open' ? await userRequestFound(request) : [] })));
  const all = await indexedSessions();
  const family = [sessionId];
  for (let index = 0; index < family.length && family.length <= 50; index++) {
    for (const child of all) {
      if (child.origin?.kind === 'worker' && child.origin.fromSessionId === family[index] && !family.includes(child.id)) family.push(child.id);
    }
  }
  for (const id of family.slice(1)) {
    const title = all.find(entry => entry.id === id)?.title ?? '';
    const requests = await readSessionUserRequests(id).catch((error: NodeJS.ErrnoException) => {
      // Said once per read, with only the reason: no step text and no ids (CodeRabbit on #2049).
      logWarn(`steps for the person: a sub-agent's saved steps could not be read (${error?.code ?? 'error'}); they are left out of the main chat's list`);
      return [];
    });
    for (const request of requests) {
      if (request.state === 'open') views.push({ ...request, found: await userRequestFound(request), from: { sessionId: id, title } });
    }
  }
  return views;
}

/**
 * The chat holds a turn the app no longer counts as working: its stored record names an open turn
 * and the live recorder still holds that same turn. A stored open turn alone is history (a worker's
 * from five days earlier), never a reason for Stop to be offered (#1990).
 */
export function sessionHoldsTurn(session: SessionSummary): boolean {
  const id = session.conversationId;
  if (!id || !session.activeTurnId || session.browserRecoveryDismissedAt !== undefined || isChatBlocked(id)) return false;
  return liveConversations().find(entry => entry.conversationId === id && entry.sessionId === session.id)?.activeTurnId === session.activeTurnId;
}
export async function sessionControlsFor(sessionId: string): Promise<SessionControlsView> {
  const id = await controlledConversation(sessionId);
  const control = goalSwitchFor(id);
  const blocked = goalBlockReason(id);
  const session = await getSession(sessionId);
  if (session?.conversationId !== id) throw new Error('conversation_changed');
  // A persisted start is history, not proof that the provider is still generating.
  // Reuse the recorder's process-local observation (or an exact attributed running
  // tool) so opening old recordings after restart cannot resurrect Stop/Working.
  const live = liveConversations().find(entry => entry.conversationId === id && entry.sessionId === sessionId);
  const activityExpiry = sessionActivityExpiresAt(session);
  const stopping = commands.some(c => c.spec.type === 'stop' && c.spec.sessionId === sessionId && c.spec.turnId === session.activeTurnId);
  const activeTurnId = session.browserRecoveryDismissedAt === undefined && session.activeTurnId &&
    (stopping || runningToolCalls(id) > 0 || (activityExpiry !== undefined ? activityExpiry !== null && activityExpiry > Date.now() :
      live?.activeTurnId === session.activeTurnId)) ? session.activeTurnId : null;
  // A worker chat may still be stopped (CodeRabbit); only the person's own Block refuses it.
  const heldTurnId = !activeTurnId && sessionHoldsTurn(session) ? session.activeTurnId : null;
  const finishHeld = !blocked && await sessionFinishHeld(sessionId, activeTurnId, id);
  const draft = goalViewFor(id) ?? goalOutcomeFor(id);
  const inputPolicy = await sessionInputPolicy(sessionId, sessionInputActivity(session));
  const plan = await readSessionPlan(sessionId);
  const userRequests = await userRequestViews(sessionId);
  const finishWaiting = await sessionFinishWaiting(sessionId, activeTurnId, id);
  const recovery = await sessionRecoveryCountdowns(sessionId, id);
  const waitingHandoff = continuationForSession(sessionId);
  const selectedAnswerRecoveryAvailable = waitingHandoff
    ? waitingHandoff.from === id && waitingHandoff.state === 'awaiting-summary' &&
      waitingHandoff.sourceSend.state === 'sent' && !waitingHandoff.handoffId &&
      (waitingHandoff.handoffReason === 'selected answer recovery' ||
        (waitingHandoff.handoffReason === 'compact and resume' && !!waitingHandoff.sourceSend.messageId))
    : !!latestAbandonedSourceReceipt(sessionId, id);
  return { sessionId, plan, userRequests, conversationId: id, activeTurnId, heldTurnId, finishHeld,
    recovery, selectedAnswerRecoveryAvailable,
    queueAtFinish: !blocked && inputPolicy.queueAtFinish, canInject: !blocked && inputPolicy.canInject,
    canSendDirectly: !blocked && !!inputPolicy.directTurn,
    finishGoalDraft: getSessionFinishDraft(sessionId, activeTurnId),
    finishWaiting,
    goalDraft: draft ? { stage: draft.stage, model: draft.model, text: draft.text.slice(-8000), error: draft.error } : null,
    goalWait: blocked || !goalActiveFor(id) ? null : draft ? draftReviewWait(id, draft.stage)
      : await goalWaitFor(id, sessionId, Date.now(), session.browserRecoveryDismissedAt !== undefined),
    stopPending: commands.some(c => c.spec.type === 'stop' && c.spec.sessionId === sessionId && c.spec.turnId === activeTurnId),
    objective: goalObjectiveFor(id),
    loopAfterTurn: control.afterTurn,
    proLoopDelivery: control.enabled && getConfig().ui.finishTool === true && session.selectedModel?.conversationId === id &&
      supportsFinishAutomation(control.mode, session.selectedModel.model, session.selectedModel.reasoningEffort),
    automation: goalArmedFor(id) && !blocked ? control.enabled ? control.mode : 'goal' : 'off',
    blocked, job: resumeJobFor(sessionId), lastSummary: await stuckSummaryOffer(sessionId, session), pageless: pagelessChats.has(id) };
}

/**
 * The unattended way on for a compaction ChatGPT never answers: a chat with Goal or Loop on continues from
 * the session's last saved summary (resumeFromSavedSummary cancels the stuck ticket). False when the chat is
 * not unattended, has no usable summary, or the reopen is refused; the ordinary backoff then goes on.
 */
async function continueStuckFromSavedSummary(entry: { token: string; sessionId: string; from: string }, watch: { continuedFromSaved?: boolean },
  why = 'never reached ChatGPT', opening = false): Promise<boolean> {
  watch.continuedFromSaved = true;
  // Unattended means Goal or Loop on and the chat not blocked (a block keeps the switch's state; CodeRabbit on #2019).
  const unattended = (): boolean => !goalBlockReason(entry.from) && goalArmedFor(entry.from) && goalSwitchFor(entry.from).enabled;
  // Each refusal says why, once per ticket (this runs once per ticket; CodeRabbit on #2019).
  const skip = (why: string): false => {
    logInfo(`bridge: compaction ticket ${entry.token.slice(0, 8)} does not continue from the saved summary: ${why}`);
    return false;
  };
  const attended = (): string => goalBlockReason(entry.from) ? 'the chat is blocked' : 'Goal and Loop are off for this chat';
  if (!unattended()) return skip(attended());
  const session = await getSession(entry.sessionId).catch(() => null);
  if (!session) return skip('its session could not be read');
  if (session.conversationId !== entry.from) return skip('the session has moved to another chat');
  if (!session.lastHandoffId) return skip('the session has no saved summary');
  // Checked again after the reads: the person may have blocked the chat or turned the switch off meanwhile.
  if (!unattended()) return skip(attended());
  if (!await savedSummaryUsable(entry.sessionId, session.lastHandoffId)) return skip(`saved summary ${session.lastHandoffId} is empty or unusable`);
  if (!unattended()) return skip(attended());
  try {
    // A ticket whose brief was written and whose new chat never reported back is claimed, not waiting for a summary:
    // it ends here so the saved summary can open the chat it was owed (the new chat's send was never replayed).
    const stalled = continuationForSession(entry.sessionId);
    if (stalled?.token !== entry.token || stalled.handoffReason !== 'compact and resume') return skip('another continuation owns the chat now');
    if (opening && !await cancelResumeNow(entry.sessionId, ['dispatched-unresolved'], 'cancelled', undefined, stalled)) return skip('its ticket could not be ended');
    await resumeFromSavedSummary(entry.sessionId, session.lastHandoffId, { stalledTicketToken: entry.token });
    logWarn(`bridge: compaction ticket ${entry.token.slice(0, 8)} for ${entry.from} ${why}; ` +
      `the ${goalSwitchFor(entry.from).mode} chat continues in a new chat from saved summary ${session.lastHandoffId}`);
    return true;
  } catch (error) {
    logInfo(`bridge: compaction ticket ${entry.token.slice(0, 8)} could not continue from the saved summary (${(error as Error).message}); backing off as before`);
    return false;
  }
}

/**
 * A Normal chat (Goal and Loop off, not blocked) whose automatic ticket opened its new chat and heard nothing back is
 * not moved on its own, but the ticket must not hold it either: a dispatched send is never replayed, and nothing else
 * ends the ticket before it expires six hours later, while every message to the chat fails (#2334, 2026-11-29). The
 * ticket ends and the saved brief stays, so the Compact & Resume card offers it. No timeline note: notes are English
 * only today, and a new text needs all 12 languages. False when the chat is not such a chat or
 * the ticket could not be ended; the ordinary hourly pickups then go on.
 */
/** The timeline note's reason; the renderer translates exactly this sentence (#2334). */
const SILENT_TICKET_RELEASED_NOTE = 'the new chat opened but never reported back; this chat is released and keeps its saved summary';
async function releaseNormalChatFromSilentTicket(entry: { token: string; sessionId: string; from: string }, watch: { releaseRefused?: string }): Promise<boolean> {
  // One log line per refusal reason and ticket: this runs at every slow pass (CodeRabbit on #2336).
  const refuse = (why: string): false => {
    if (watch.releaseRefused !== why) {
      watch.releaseRefused = why;
      logInfo(`bridge: compaction ticket ${entry.token.slice(0, 8)} for ${entry.from} is not released from its silent new chat: ${why}`);
    }
    return false;
  };
  if (goalBlockReason(entry.from)) return refuse('the chat is blocked');
  if (goalArmedFor(entry.from) && goalSwitchFor(entry.from).enabled) return refuse('Goal or Loop is on for it');
  // The sweep awaited since it read this ticket: cancelResumeNow ends the session's current ticket, so it must still be
  // this one (the person may have cancelled it and started another meanwhile; CodeRabbit on #2336). No await between
  // this check and the first read inside cancelResumeNow.
  if ((sessionTokens.get(entry.sessionId) ?? continuationForSession(entry.sessionId)?.token) !== entry.token) return refuse('another ticket owns the chat now');
  // The new chat may have reported its message since the sweep read the ticket: the guard reads that under the lock.
  const anySourceState: readonly ContinuationSendState[] = ['not-attempted', 'attempted-unresolved', 'dispatched-unresolved', 'sent'];
  if (!await cancelResumeNow(entry.sessionId, ['dispatched-unresolved'], SILENT_TICKET_RELEASED_NOTE, anySourceState)) return refuse('its ticket could not be ended, or its new chat reported meanwhile');
  logWarn(`bridge: compaction ticket ${entry.token.slice(0, 8)} for ${entry.from} opened its new chat but it never reported back; ` +
    'the chat is released and keeps its saved summary');
  return true;
}

/**
 * Documents that read a chat's saved copy as missing a message the browser delivered, by chat (#2184).
 *
 * On 2026-11-14 ChatGPT stopped saving a 790k-token Goal chat after its history limit: the live page went on
 * streaming and acknowledged two Continues, while every reload read the saved copy, whose newest question was an
 * older one. Nothing owned the chat afterwards, and it stood idle for hours. A page that holds an automatic Continue
 * because its newest question is not the one it answers says which question it read and when its document loaded.
 * A document that loaded well after the newest message the app recorded for the chat, and still read an older
 * newest question, saw a copy that lacks that message; two such documents ten minutes apart are the proof.
 */
const SAVED_COPY_DOCUMENT_GRACE_MS = 5 * 60_000;
const SAVED_COPY_PROOF_SPAN_MS = 10 * 60_000;
const savedCopyBehind = new Map<string, { messageId: string; documents: Set<number> }>();
const savedCopyContinued = new Set<string>();

/** Why a chat whose saved copy lags may not be moved to a new chat right now, or '' when it may (#2184). */
function savedCopyRecoveryBlocker(conversationId: string, session: Pick<SessionSummary, 'id' | 'activeTurnId'>, now: number): string {
  if (isChatBlocked(conversationId)) return 'the chat is blocked';
  if (!goalArmedFor(conversationId) || !goalSwitchFor(conversationId).enabled) return 'Goal and Loop are not on for it';
  if (chatIsWorkingNow(conversationId, now)) return 'the chat is still working';
  // A turn the recorder or a page still reports is not idle however old it is: the age limit of chatIsWorkingNow is a
  // recovery heuristic, and with two browsers one page can hold a thinking turn another page does not see (CodeRabbit on #2195).
  if (session.activeTurnId || liveConversations().some(entry => entry.conversationId === conversationId && (entry.generating || Boolean(entry.activeTurnId)))) return 'the recorder still reports a turn';
  if (runningToolProgress(conversationId) !== null) return 'a tool call is running';
  if (continuationForSession(session.id)) return 'a Compact & Resume is under way';
  return '';
}

async function noteSavedCopyBehind(conversationId: string, newestUser: string, documentSince: number, now: number): Promise<void> {
  if (savedCopyContinued.has(conversationId) || !Number.isFinite(documentSince) || documentSince <= 0 || documentSince > now + 60_000) return;
  const session = await findSessionByConversation(conversationId);
  if (!session || session.conversationId !== conversationId) return;
  const rows = (await readRecentEvents(session.id, 200, { kinds: ['user_message'] }))
    .filter((event): event is Extract<SessionEvent, { kind: 'user_message' }> => event.kind === 'user_message' && event.messageId !== undefined);
  const order = (event: SessionEvent): number => ('origin' in event ? event.origin : undefined) ?? event.seq;
  const newest = rows.reduce<typeof rows[number] | null>((best, event) => !best || order(event) > order(best) ? event : best, null);
  const read = rows.find(event => event.messageId === newestUser);
  // The page must have positively read a question the app recorded, older than the one the app says is newest, and
  // its document must have loaded long after the newer one was recorded: only then is the newer one missing from it.
  if (!newest || !read || newest.messageId === newestUser || order(read) >= order(newest) ||
      documentSince < newest.time + SAVED_COPY_DOCUMENT_GRACE_MS) {
    savedCopyBehind.delete(conversationId);
    return;
  }
  let record = savedCopyBehind.get(conversationId);
  if (!record || record.messageId !== newest.messageId) record = { messageId: newest.messageId!, documents: new Set() };
  record.documents.add(documentSince);
  savedCopyBehind.delete(conversationId);
  savedCopyBehind.set(conversationId, record);
  if (savedCopyBehind.size > 200) savedCopyBehind.delete(savedCopyBehind.keys().next().value!);
  const spread = Math.max(...record.documents) - Math.min(...record.documents);
  if (record.documents.size < 2 || spread < SAVED_COPY_PROOF_SPAN_MS) return;
  // Only an unattended chat that nothing else is working on is moved: Goal or Loop on, not blocked, nothing running.
  const blocker = savedCopyRecoveryBlocker(conversationId, session, now);
  if (blocker) {
    const key = `saved-copy-wait|${conversationId}|${blocker}`;
    if (now - (pageNotesLogged.get(key) ?? 0) >= 60_000) {
      notePageNoteLogged(key, now);
      logInfo(`bridge: ${conversationId}: ChatGPT's saved copy of this chat lacks the message the browser delivered, and the chat waits to continue from its saved summary: ${blocker}`);
    }
    return;
  }
  const saved = session.lastHandoffId;
  if (!saved || !await savedSummaryUsable(session.id, saved)) {
    logInfo(`bridge: ${conversationId}: ChatGPT's saved copy of this chat lacks the message the browser delivered, and the session has no usable saved summary to go on from`);
    savedCopyContinued.add(conversationId);
    return;
  }
  // Read the session first, then check every condition with no await before the call below: the person may have
  // turned the switch off, or the chat may have started working, or a Compact & Resume may have begun meanwhile.
  const current = await getSession(session.id);
  if (current?.conversationId !== conversationId || savedCopyContinued.has(conversationId) || savedCopyRecoveryBlocker(conversationId, current, Date.now())) return;
  savedCopyContinued.add(conversationId);
  try {
    await resumeFromSavedSummary(session.id, saved, { refuseIfCompacting: true });
    logWarn(`bridge: ${conversationId}: ChatGPT's saved copy of this chat lacks the message the browser delivered ` +
      `(${record.documents.size} documents read an older newest question over ${Math.round(spread / 60_000)} minutes); ` +
      `the ${goalSwitchFor(conversationId).mode} chat continues in a new chat from saved summary ${saved}`);
  } catch (error) {
    // A failed attempt (the summary could not be stored again) or a Compact & Resume that began meanwhile leaves the
    // proof in place, and a later report may try again; only a successful resume keeps the marker.
    savedCopyContinued.delete(conversationId);
    logInfo(`bridge: ${conversationId}: could not continue from the saved summary (${(error as Error).message})`);
  }
}

export { STUCK_SUMMARY_MS };
async function stuckSummaryOffer(sessionId: string, session: SessionSummary): Promise<SessionControlsView['lastSummary']> {
  const job = resumeJobFor(sessionId);
  if (!job || job.stage !== 'handoff-pending' || job.handoffId || Date.now() - job.startedAt < STUCK_SUMMARY_MS) return null;
  if (!session.lastHandoffId || !await savedSummaryUsable(sessionId, session.lastHandoffId)) return null;
  const saved = await readHandoff(sessionId, session.lastHandoffId).catch(() => null);
  if (!saved) return null;
  const source = saved.provenance?.sourceConversationId;
  return { handoffId: saved.id, createdAt: saved.createdAt, earlierChat: !!source && source !== session.conversationId };
}
/** One absolute budget includes opening an absent tab and native hydration. */
export const STOP_COMMAND_TIMEOUT_MS = 120_000;
async function stopUserAnchor(sessionId: string, turnId: string): Promise<string | undefined> {
  const rows = await readRecentEvents(sessionId, 64, { kinds: ['user_message', 'turn_start', 'turn_end'] });
  const order = (event: SessionEvent) => ('origin' in event ? event.origin : undefined) ?? event.seq;
  const chronological = [...rows].sort((a, b) => order(a) - order(b));
  let user: string | undefined;
  for (const event of chronological) {
    if (event.kind === 'user_message') user = event.source === 'extension' ? event.messageId : undefined;
    else if (event.kind === 'turn_start' && event.turnId === turnId) return user;
    else user = undefined;
  }
  return undefined;
}
/** After a call is recorded, how long until its answer has gone out and the fallback's Stop may follow. */
const ROTATION_STOP_DELAY_MS = 500;

/**
 * Stop is a request against one exact live turn, never a predicted final boundary. `rotation`: the
 * app stops the turn to continue it in a fresh one (`ui.rotateStopFallback`), so Goal or Loop and a
 * pending Compact & Resume stay as they are.
 */
/** The turn Stop may name: the running one, or one the page still holds after its activity ended. */
async function stoppableTurn(sessionId: string): Promise<string | null> {
  const controls = await sessionControlsFor(sessionId);
  return controls.activeTurnId ?? controls.heldTurnId ?? null;
}
/**
 * The person pressed Stop, but the turn it named is no longer the page's running turn (Haz on #1883):
 * ChatGPT is not asked to stop anything, since that turn may have ended or another may run, but the
 * app's own work for this chat ends as a Stop ends it: Goal or Loop off, a pending Compact & Resume
 * cancelled, a silence Continue withdrawn. Says whether any of that was going on.
 */
export async function endOwnWorkAfterStop(sessionId: string, expectedTurnId: string,
  before: Pick<SessionControlsView, 'conversationId' | 'automation'> | null = null,
  from = 'the app'): Promise<{ ended: boolean; resumeGoesOn: boolean }> {
  const id = await controlledConversation(sessionId);
  // Bound to the chat the Stop was pressed for: a Compact & Resume that moved the session to a new chat
  // meanwhile is not that chat's to stop (CodeRabbit on #2066).
  if (before && before.conversationId !== id) {
    logInfo(`bridge: Stop for turn ${expectedTurnId} in ${before.conversationId} found the session moved to ${id}; nothing there was changed`);
    return { ended: false, resumeGoesOn: true };
  }
  const ended: string[] = [];
  // A Compact & Resume already committing cannot be stopped; the person is told so (CodeRabbit on #2066).
  let resumeGoesOn = false;
  // Off is saved as this chat's own choice, as a Stop saves it: a Goal armed only by its objective too (CodeRabbit on #2066).
  // Goal or Loop on when Stop was pressed counts, also when the Stop's own path already turned it off
  // before it found the turn gone (CodeRabbit on #2066).
  const armed = goalArmedFor(id) || (!!before && before.automation !== 'off');
  await setSessionAutomation(sessionId, 'off', undefined, `a Stop sent by ${from}`);
  if (armed) ended.push('Goal or Loop');
  if (continuationForSession(sessionId)) {
    if (await cancelResumeBeforeDispatchNow(sessionId)) ended.push('a pending Compact & Resume');
    else { resumeGoesOn = true; logInfo(`bridge: Stop in ${id} came too late for its Compact & Resume, which was already moving the chat; it goes on`); }
  }
  // The named turn's silence recovery ends with it, so no new Continue is filed for that turn; another
  // turn's activity is left alone (CodeRabbit on #2066).
  const repair = repairsInFlight.get(id);
  const silenced = repair?.reason === 'silence' && repair.silenceGrant?.turnId === expectedTurnId;
  if (silenced) repairsInFlight.delete(id);
  if (activeUntil.get(id)?.turnId === expectedTurnId) { endActivity(id); ended.push('the silence watch of that answer'); }
  // A Stop by the person ends what the app owed that chat after its own rotation Stop (#2131).
  clearOwedContinue(id);
  // A fresh turn the app was starting after that answer is cancelled, as a Stop of it cancels it.
  if (rotationFenceTurn(id) === expectedTurnId) {
    if (!await clearRotationFence(id)) logWarn(`turn rotation: ${id} — the cancelled fresh turn could not be saved; a restart within ${Math.round(FENCE_MS / 1000)} s could still continue after the person's Stop`);
    ended.push('a fresh turn');
  }
  const withdrawn = await withdrawOwnContinuesAfterStop(sessionId, expectedTurnId);
  if (withdrawn || silenced) ended.push('an automatic Continue');
  logInfo(`bridge: Stop for turn ${expectedTurnId} in ${id} found that turn no longer running; ChatGPT was not asked to stop. ` +
    (ended.length ? `The app's own work ended: ${ended.join(', ')}` : 'The app had nothing of its own going on'));
  changed();
  return { ended: ended.length > 0, resumeGoesOn };
}
/**
 * Whether the record's open turn is one nobody can end: it is not running, no page holds it, no tool call of it
 * runs, no Stop is already queued for it, and no browser reports the chat open.
 */
async function turnNoPageHolds(sessionId: string, conversationId: string, turnId: string): Promise<boolean> {
  if (!turnId) return false;
  const session = await getSession(sessionId);
  if (session?.conversationId !== conversationId || session.activeTurnId !== turnId || await conversationWasSuperseded(conversationId)) return false;
  if (chatHolders(conversationId).length > 0 || runningToolCalls(conversationId) > 0) return false;
  if (commands.some(entry => entry.spec.type === 'stop' && entry.spec.sessionId === sessionId && entry.spec.turnId === turnId)) return false;
  return await stoppableTurn(sessionId) === null;
}
export async function stopSessionTurn(sessionId: string, expectedTurnId: string,
  /** `from` names who sent a person's Stop (the app or the control API), for the log (#1882). */
  options: { rotation?: boolean; from?: string; expectedConversationId?: string } = {}): Promise<SessionControlsView> {
  const id = await controlledConversation(sessionId);
  const assertCurrent = async () => {
    const latest = await getSession(sessionId);
    if (latest?.conversationId !== id || latest.activeTurnId !== expectedTurnId || !expectedTurnId ||
        await conversationWasSuperseded(id) || await stoppableTurn(sessionId) !== expectedTurnId) throw new Error('active_turn_changed');
  };
  // A Stop shown for another chat than the session's now (a Compact & Resume moved it) is not this chat's to end.
  if (!options.rotation && (options.expectedConversationId === undefined || options.expectedConversationId === id) &&
      await turnNoPageHolds(sessionId, id, expectedTurnId)) {
    // The record holds a turn open that no page runs or holds, and none reports this chat: ChatGPT cannot be
    // asked to stop anything, and nothing else would ever end it (#2284). The person's Stop ends it in the record.
    const before = await sessionControlsFor(sessionId);
    if (await endUnreachableTurn(sessionId, id, expectedTurnId, 'the person stopped this turn; no browser page held the chat',
        () => chatHolders(id).length === 0 && runningToolCalls(id) === 0)) {
      await endOwnWorkAfterStop(sessionId, expectedTurnId, before, options.from ?? 'the app');
      logInfo(`bridge: Stop for turn ${expectedTurnId} in ${id} ended it in the record: no browser page held the chat`);
      changed();
      return sessionControlsFor(sessionId);
    }
  }
  await assertCurrent();
  if (!options.rotation) {
    // A turn the stopped request reopened is the person's to stop: what the app still owed after its own
    // rotation Stop ends with theirs, or it would file a Continue behind the Stop they asked for (CodeRabbit on #2136).
    clearOwedContinue(id);
    // The person's Stop takes over a pending fresh-turn Stop of the same turn: no automatic continue
    // may follow the stop they asked for (CodeRabbit on #1954). The saved Stop loses its fresh-turn
    // mark first, so a restart restores neither it nor its fence.
    const pendingRotation = commands.find(entry => entry.spec.type === 'stop' && entry.spec.sessionId === sessionId &&
      entry.spec.turnId === expectedTurnId && entry.spec.rotation === true);
    if (pendingRotation && !await withdrawStopRotation(pendingRotation))
      logWarn(`turn rotation: ${id} — the person's Stop over the fresh-turn Stop of turn ${expectedTurnId} could not be saved; a restart within ${Math.round(FENCE_MS / 1000)} s could still continue after it`);
    if (rotationFenceTurn(id) === expectedTurnId) {
      // On disk before their Stop goes out, so a restart cannot bring the fence back and continue
      // after it (CodeRabbit on #1954). Their Stop goes out even when the disk refuses: it is theirs.
      const cleared = await clearRotationFence(id);
      logInfo(`turn rotation: ${id} — the person stopped turn ${expectedTurnId}; the fresh turn the app was starting is cancelled`);
      if (!cleared) logWarn(`turn rotation: ${id} — the cancelled fresh turn could not be saved; a restart within ${Math.round(FENCE_MS / 1000)} s could still continue after the person's Stop`);
    }
    await setSessionAutomation(sessionId, 'off', undefined, `a Stop sent by ${options.from ?? 'the app'}`);
    await assertCurrent();
    if (continuationForSession(sessionId) && !await cancelResumeBeforeDispatchNow(sessionId)) {
      throw new Error('A Compact & Resume send has already started. Let it finish before stopping this turn.');
    }
    await assertCurrent();
  }
  const userMessageId = await stopUserAnchor(sessionId, expectedTurnId);
  await assertCurrent();
  // Only a Stop for a held turn may let the page end that turn itself when it shows nothing of it;
  // a running turn always goes through ChatGPT's own Stop. Read right before queuing: activity can
  // end while automation and the anchor are settled above (CodeRabbit).
  const atQueue = await sessionControlsFor(sessionId);
  // A pending Stop makes the turn read as active, so a repeated Stop keeps the first one's marker.
  const pendingHeld = commands.some(entry => entry.spec.type === 'stop' && entry.spec.sessionId === sessionId &&
    entry.spec.turnId === expectedTurnId && entry.spec.held === true);
  const held = pendingHeld || (!atQueue.activeTurnId && atQueue.heldTurnId === expectedTurnId);
  const alreadyQueued = commands.some(entry => entry.spec.type === 'stop' && entry.spec.sessionId === sessionId && entry.spec.turnId === expectedTurnId);
  const command = queue({ type: 'stop', sessionId, conversationId: id, turnId: expectedTurnId, ...(userMessageId ? { userMessageId } : {}),
    ...(held ? { held: true as const } : {}), ...(options.rotation ? { rotation: true as const } : {}) });
  try {
    // Reuse the command lease barrier: status must not hand out an unsaved request.
    const pendingLease = commandWrites.get(command.id);
    if (pendingLease && !await pendingLease) throw new Error('stop_request_not_durable');
    if (!commands.includes(command) || (command.claimedAt === null && !await persistCommandLease(command, null, Date.now())))
      throw new Error('stop_request_not_durable');
    await assertCurrent();
    await releaseSessionFinish(sessionId, expectedTurnId, 'stop');
    await assertCurrent();
  } catch (error) { retire(command, 'stop request could not be saved or its turn changed'); throw error; }
  armDeadline(command);
  await revokeSilenceInputs(sessionId);
  endActivity(id);
  repairsInFlight.delete(id);
  if (!alreadyQueued) logInfo(`bridge: ${options.rotation ? 'fresh-turn' : `desktop (sent by ${options.from ?? 'the app'})`} Stop requested for session ${sessionId}, conversation ${id}, turn ${expectedTurnId}, command ${command.id}; native cancellation is unconfirmed`);
  // #1882: a person's Stop that joins a queued one, a fresh-turn Stop included, still says who sent it (CodeRabbit on #2070).
  else if (!options.rotation) logInfo(`bridge: desktop (sent by ${options.from ?? 'the app'}) Stop for session ${sessionId}, turn ${expectedTurnId} joins the Stop already requested (command ${command.id})`);
  else if (pendingHeld) logInfo(`bridge: Stop repeated for held turn ${expectedTurnId} in ${id}; command ${command.id} stays a held-turn Stop`);
  wakeBrowserWork();
  notifyBrowserActivity(id);
  changed();
  if (!alreadyQueued) {
    const lifecycle = bridgeLifecycleEpoch;
    // The shared startup owner launches only on positive process absence. An
    // existing browser remains the extension election's responsibility.
    // The Stop is queued and saved by now, so a browser that cannot be opened does not undo it: the
    // extension takes it when it next connects (or it times out). Throwing here made the opt-in
    // fallback lift its fence under a Stop still on its way (2.1.44 publish, Linux arm64), and
    // showed the person an error for a Stop that was in fact requested.
    try {
      await wakeBrowserUrl(chatUrl(id), false, getConfig().ui.backgroundChats === true, {
        current: () => bridgeLifecycleEpoch === lifecycle && !bridgeShutdownRequested && commands.includes(command) &&
          Date.now() < command.createdAt + STOP_COMMAND_TIMEOUT_MS &&
          liveConversations().some(row => row.sessionId === sessionId && row.conversationId === id && row.activeTurnId === expectedTurnId)
      });
    } catch (error) {
      logWarn(`bridge: could not open the browser for the Stop of conversation ${id}, turn ${expectedTurnId}: ${error instanceof Error ? error.message : String(error)}; the Stop stays queued for the extension's next pass`);
    }
  }
  return sessionControlsFor(sessionId);
}
/**
 * The person's Stop ran out of time without a page ending the turn (the page took it and never reported, or a restart
 * left it with a page of the previous run): when no page holds the chat and nothing runs for it, the record's open turn
 * would hold every later message for hours, so the Stop ends it in the record as an unheld turn's Stop does (#2284,
 * 2026-11-29). A turn a page still holds, or that moved on, is left to that page.
 */
async function endTurnOfGivenUpStop(spec: Extract<CommandSpec, { type: 'stop' }>): Promise<void> {
  try {
    if (!await turnNoPageHolds(spec.sessionId, spec.conversationId, spec.turnId)) {
      logInfo(`bridge: the given-up Stop for turn ${spec.turnId} in ${spec.conversationId} left the turn as it is: a page holds the chat, the turn moved on or something still runs for it`);
      return;
    }
    const before = await sessionControlsFor(spec.sessionId);
    if (!await endUnreachableTurn(spec.sessionId, spec.conversationId, spec.turnId, 'the person stopped this turn; the Stop was given up and no browser page held the chat',
        () => chatHolders(spec.conversationId).length === 0 && runningToolCalls(spec.conversationId) === 0)) {
      logInfo(`bridge: the given-up Stop for turn ${spec.turnId} in ${spec.conversationId} did not end it: a browser reported the chat, the turn moved on or the session changed while it was being ended`);
      return;
    }
    await endOwnWorkAfterStop(spec.sessionId, spec.turnId, before, 'the app');
    logInfo(`bridge: the given-up Stop for turn ${spec.turnId} in ${spec.conversationId} ended it in the record: no browser page held the chat`);
    changed();
    scheduleDeliver();
  } catch (error) {
    logWarn(`bridge: could not end turn ${spec.turnId} of a given-up Stop — ${error instanceof Error ? error.message : String(error)}`);
  }
}
async function stopCommandCurrent(spec: Extract<CommandSpec, { type: 'stop' }>): Promise<boolean> {
  const session = await getSession(spec.sessionId);
  return Boolean(session?.conversationId === spec.conversationId && session.activeTurnId === spec.turnId &&
    !await conversationWasSuperseded(spec.conversationId));
}
function stopRequestedFor(conversationId: string, turnId = liveConversations().find(row => row.conversationId === conversationId)?.activeTurnId): boolean {
  return commands.some(command => command.spec.type === 'stop' && command.spec.conversationId === conversationId &&
    (!turnId || command.spec.turnId === turnId) && Date.now() - command.createdAt < STOP_COMMAND_TIMEOUT_MS);
}
async function pendingStopCommands(): Promise<Array<{ id: string; conversationId: string; turnId: string; expiresAt: number }>> {
  const pending = [];
  for (const command of [...commands]) {
    if (command.spec.type !== 'stop' || commandWrites.has(command.id)) continue;
    if (Date.now() - command.createdAt >= STOP_COMMAND_TIMEOUT_MS || !await stopCommandCurrent(command.spec)) {
      retire(command, 'the requested turn is no longer stoppable'); continue;
    }
    if (commands.includes(command)) pending.push({ id: command.id, conversationId: command.spec.conversationId, turnId: command.spec.turnId, expiresAt: command.createdAt + STOP_COMMAND_TIMEOUT_MS });
  }
  return pending;
}
/** Switch activation cannot spend a live generation or silence-recovery window. */
function activateConversationGoalReply(id: string, active: boolean): Promise<boolean> {
  const grant = activeUntil.get(id);
  const idle = (silenceSourceTurnId?: string) => {
    const live = liveConversations().find(row => row.conversationId === id);
    return activeUntil.get(id) === grant && runningToolCalls(id) === 0 &&
      (!chatIsWorking(id) || (!!silenceSourceTurnId && live?.activeTurnId === silenceSourceTurnId)) &&
      observationWritesInFlight === 0 && (!grant || grant.until <= Date.now());
  };
  return setGoalReplyActiveNow(id, active, idle);
}

/** Both UIs write the existing objective/switch/ticket authorities in the same order. */
async function saveConversationObjective(id: string, text: string, named: 'goal' | 'loop' | null,
  assertCurrent: () => Promise<void> = async () => undefined, from = 'the ChatGPT page') {
  await assertCurrent();
  if (goalWorkerChat(id)) throw new Error('goal_worker_chat');
  if (text.trim() && await conversationWasSuperseded(id)) throw new Error('conversation_superseded');
  if (text.trim() && isChatBlocked(id)) throw new Error('chat_blocked');
  let chatSwitch: { enabled: boolean; mode: 'goal' | 'loop' } | null = null;
  if (named) {
    const held = goalSwitchFor(id);
    const on = text.trim().length > 0;
    const which = on ? named : held.enabled ? held.mode : named;
    await assertCurrent();
    try { chatSwitch = await setGoalSwitchNow(id, which, on, undefined, `${from} (objective saved)`); }
    catch { throw new Error('goal_switch_not_durable'); }
  }
  await assertCurrent();
  const objective = await setGoalObjectiveNow(id, text);
  await assertCurrent();
  try {
    await activateConversationGoalReply(id,
      goalActiveFor(id) && getConfig().sessions.record && await goalKeyPresent(goalModeFor(id)));
    forgetGoalWatch(id);
  } catch { throw new Error('goal_ticket_not_durable'); }
  notifyBrowserActivity(id);
  changed();
  return { objective, ...(chatSwitch ? { enabled: chatSwitch.enabled, own: true, mode: chatSwitch.mode } : {}) };
}
export async function setSessionObjective(sessionId: string, text: string, mode: 'goal' | 'loop'): Promise<SessionControlsView> {
  const id = await controlledConversation(sessionId);
  await saveConversationObjective(id, text, mode, async () => {
    if (await controlledConversation(sessionId) !== id) throw new Error('conversation_changed');
  }, 'the app');
  return sessionControlsFor(sessionId);
}
/** Told after a chat's Goal or Loop was switched on or off, with who did it (Telegram's pause marker needs to know; #1990). */
const automationListeners = new Set<(sessionId: string, on: boolean, from: string | undefined) => void>();
export function onSessionAutomationChange(listener: (sessionId: string, on: boolean, from: string | undefined) => void): () => void {
  automationListeners.add(listener);
  return () => { automationListeners.delete(listener); };
}
/**
 * Sessions whose Goal or Loop run ended while a turn or a tool call was still running: their tab claims are released when
 * that work ends (#2286). A running turn keeps using its tabs; a claim is never taken from under it. `reached` marks a run
 * that ended because the helper said the goal is met, whose switch stays on.
 */
const tabReleaseWaiting = new Map<string, { why: string; reached: boolean }>();
/**
 * A finished Goal or Loop run still owned the browser tabs it used, and the next session read them as `other-owner`
 * (#2286). Asks every connected browser to release that session's claims, and only those: nothing is closed, navigated,
 * focused or scripted. It does not run while a turn or a tool call still uses the chat (it is retried when that ends) or
 * while a Compact & Resume holds it (the same session goes on in the new chat), and not once a new run has started. The
 * same check is made again when each browser claims the request, so a run that starts meanwhile keeps its tabs.
 */
export async function releaseTabsOfEndedRun(sessionId: string, why: string, reached = false): Promise<void> {
  try {
    const session = await getSession(sessionId);
    const id = session?.conversationId;
    if (!id) return;
    const skip = (reason: string): void => logInfo(`bridge: ${why}: the browser tab claims of ${sessionId} are kept: ${reason}`);
    /** Why the claims cannot be released right now: 'wait' for work that ends, 'keep' for a run that owns them. */
    const blocker = async (): Promise<{ wait: boolean; reason: string } | null> => {
      const latest = await getSession(sessionId);
      if (latest?.conversationId !== id) return { wait: false, reason: 'the session moved to another chat' };
      // A new run (the switch on again, or a helper draft under way after the goal was reached) owns its tabs.
      if (!reached && goalSwitchFor(id).enabled) return { wait: false, reason: 'Goal or Loop is on again' };
      if (reached && goalDraftBusy(id)) return { wait: false, reason: 'a new Goal run is under way' };
      if (continuationForSession(sessionId)) return { wait: false, reason: 'a Compact & Resume is under way' };
      if (runningToolCalls(id) > 0 || liveConversations().some(row => row.sessionId === sessionId && row.conversationId === id && !!row.activeTurnId))
        return { wait: true, reason: 'a turn or a tool call is still running' };
      return null;
    };
    const blocked = await blocker();
    if (blocked?.wait) {
      if (!tabReleaseWaiting.has(sessionId)) logInfo(`bridge: ${why}: the browser tab claims of ${sessionId} are released when its turn ends`);
      tabReleaseWaiting.set(sessionId, { why, reached });
      return;
    }
    tabReleaseWaiting.delete(sessionId);
    if (blocked) return skip(blocked.reason);
    let released = 0;
    for (const browser of browserControl.browsers().filter(candidate => candidate.enabled)) {
      const result = await browserControl.execute('browser_tabs', { action: 'release-owned', browserId: browser.id }, `session:${sessionId}`, id,
        async () => (await blocker()) === null);
      const value = result.value as { released?: unknown } | undefined;
      if (typeof value?.released === 'number') released += value.released;
      else if (result.error?.startsWith('BROWSER_PERMISSION_REVOKED')) { skip('a new run or running work began before the browser took the request'); break; }
      else if (result.error) logInfo(`bridge: ${why}: a browser did not release the tab claims of ${sessionId} (${result.error.split(':')[0]})`);
    }
    if (released > 0) logInfo(`bridge: ${why}: released ${released} browser tab claim(s) of ${sessionId}`);
  } catch (error) {
    logWarn(`bridge: ${why}: the browser tab claims of ${sessionId} could not be released: ${error instanceof Error ? error.message : String(error)}`);
  }
}
/** Retries the releases that waited for a turn or a tool call, for one conversation (or all, with no id). */
function retryWaitingTabReleases(conversationId?: string): void {
  for (const [sessionId, waiting] of [...tabReleaseWaiting]) {
    void (async () => {
      if (conversationId && (await getSession(sessionId))?.conversationId !== conversationId) return;
      await releaseTabsOfEndedRun(sessionId, waiting.why, waiting.reached);
    })();
  }
}
export async function setSessionAutomation(sessionId: string, automation: SessionControlsView['automation'], afterTurn?: boolean,
  /** Who changed it, for the log (#1882). */
  from?: string): Promise<SessionControlsView> {
  const id = await controlledConversation(sessionId);
  if (automation !== 'off' && goalBlockReason(id)) throw new Error(goalWorkerChat(id) ? 'worker_goal_disabled' : 'chat_blocked');
  const mode = automation === 'off' ? goalSwitchFor(id).mode : automation;
  const wasOn = goalSwitchFor(id).enabled;
  // The existing reply setter retires drafts and durably closes the pickup for Off.
  const held = await setGoalSwitchNow(id, mode, automation !== 'off', afterTurn, from);
  if (!loopAfterTurnFor(id) && goalPendingReplyFor(id)?.silencePro) await revokeSilenceLoop(id);
  const keyPresent = held.enabled && await goalKeyPresent(mode);
  if (await controlledConversation(sessionId) !== id) throw new Error('conversation_changed');
  const live = goalSwitchFor(id);
  await activateConversationGoalReply(id, held.enabled && live.enabled && live.mode === held.mode && !goalBlockReason(id)
    && getConfig().sessions.record && keyPresent);
  forgetGoalWatch(id);
  notifyBrowserActivity(id);
  changed();
  for (const listener of automationListeners) { try { listener(sessionId, automation !== 'off', from); } catch { /* a listener never fails a switch */ } }
  if (automation === 'off' && wasOn) void releaseTabsOfEndedRun(sessionId, `Goal or Loop was turned off${from ? ` by ${from}` : ''}`);
  return sessionControlsFor(sessionId);
}
/** One ticket publication boundary shared by browser and app controls. */
async function fileCompactionTicket(sessionId: string, id: string, automatic = false) {
  if (await controlledConversation(sessionId) !== id) throw new Error('conversation_changed');
  if (goalWorkerChat(id)) throw new Error('worker_compaction_disabled');
  if (isChatBlocked(id)) throw new Error('chat_blocked');
  const summary = automatic ? await getSession(sessionId) : null;
  if (automatic && !automaticCompactionAllowed(summary)) throw new Error('automatic_compaction_disabled');
  const existing = continuationForSession(sessionId);
  if (automatic && !existing && autoCompactionCoolingDown(summary)) throw new Error('automatic_compaction_cooldown');
  const opened = existing ?? await openContinuationNow(sessionId, id, automatic);
  rememberToken(sessionId, opened.token);
  notifyBrowserActivity(id);
  changed();
  return { opened, started: !existing };
}
export async function compactSession(sessionId: string): Promise<SessionControlsView> {
  const { opened } = await fileCompactionTicket(sessionId, await controlledConversation(sessionId));
  if (opened.state === 'awaiting-summary') {
    // The companion owns exact-tab discovery/opening even when Chrome is already
    // running. A cold process start alone cannot deliver a manual desktop request.
    queueBrowserRecovery(opened.from, sessionId,
      `compaction:${opened.token}:${compactionPhaseOf(opened)}:manual`, 'compaction');
  }
  return sessionControlsFor(sessionId);
}
/** Compact & Resume again from the summary an abandoned run already captured (#1215). */
export async function resumeFromSavedSummary(sessionId: string, handoffId: string, options: { refuseIfCompacting?: boolean; stalledTicketToken?: string } = {}): Promise<SessionControlsView> {
  await controlledConversation(sessionId);
  // A summary that cannot be used ends nothing: the waiting Compact & Resume stays (CodeRabbit on #2019).
  if (!await savedSummaryUsable(sessionId, handoffId)) throw new Error('This summary can no longer be used. Start Compact & Resume again.');
  // The person chose the saved summary over a Compact & Resume still waiting for ChatGPT's: that ticket ends.
  const waiting = continuationForSession(sessionId);
  // The automatic path never ends a Compact & Resume the person or the app started while it was reading (#2184).
  if (waiting && options.refuseIfCompacting) throw new Error('a Compact & Resume is under way');
  if (waiting && options.stalledTicketToken && (waiting.token !== options.stalledTicketToken ||
      waiting.handoffReason !== 'compact and resume' || waiting.state !== 'awaiting-summary')) throw new Error('a different Compact & Resume is under way');
  if (waiting && waiting.state === 'awaiting-summary' && !waiting.handoffId) {
    logInfo(`bridge: ${sessionId} continues from saved summary ${handoffId}; the Compact & Resume still waiting for ChatGPT's summary is cancelled`);
    // The watchdog has already exhausted its bounded source pickup attempts.
    // Only that exact ordinary stalled ticket may be retired after dispatch.
    const cancelled = options.stalledTicketToken
      ? await cancelResumeNow(sessionId, ['not-attempted', 'attempted-unresolved'], 'cancelled', undefined, waiting)
      : await cancelResumeBeforeDispatchNow(sessionId);
    if (!cancelled) {
      throw new Error('The existing Compact & Resume has already started sending. Let it finish before opening a different saved summary.');
    }
  }
  const opened = await reopenWithHandoffNow(sessionId, handoffId);
  if (!opened) throw new Error('This summary can no longer be used. Start Compact & Resume again.');
  queueResumeCommand(sessionId, opened.token);
  await deliver();
  changed();
  return sessionControlsFor(sessionId);
}

/** The person explicitly selected a visible, completed recorded answer as the
 * missing brief. Never guess from wording or send a new source prompt. */
const selectedAnswerFlights = new Map<string, Promise<SessionControlsView>>();
export async function resumeFromSelectedAnswer(
  sessionId: string, token: string | null, messageId: string, seq: number
): Promise<SessionControlsView> {
  if (selectedAnswerFlights.has(sessionId)) throw new Error('A selected answer is already being recovered.');
  const work = resumeSelectedAnswerOnce(sessionId, token, messageId, seq);
  selectedAnswerFlights.set(sessionId, work);
  try { return await work; } finally {
    if (selectedAnswerFlights.get(sessionId) === work) selectedAnswerFlights.delete(sessionId);
  }
}
async function resumeSelectedAnswerOnce(
  sessionId: string, token: string | null, messageId: string, seq: number
): Promise<SessionControlsView> {
  const id = await controlledConversation(sessionId);
  const waiting = continuationForSession(sessionId);
  const eligible = (entry: ContinuationView | null | undefined) => !!entry &&
    entry.token === token && entry.sessionId === sessionId && entry.from === id &&
    entry.state === 'awaiting-summary' && entry.sourceSend.state === 'sent' && !entry.handoffId &&
    (entry.handoffReason === 'selected answer recovery' ||
      (entry.handoffReason === 'compact and resume' && !!entry.sourceSend.messageId));
  if (waiting ? !eligible(waiting) : token !== null || !latestAbandonedSourceReceipt(sessionId, id))
    throw new Error('No eligible failed or pending sent handoff request remains for this chat.');
  if (isChatBlocked(id) || goalWorkerChat(id) || liveTurnIsCurrent(id) || runningToolCalls(id) > 0)
    throw new Error('The source chat must be idle and available before adopting a recorded answer.');
  const ownsSourcePrompt = (markerToken: string, sourceMessageId: string): boolean => {
    const live = continuationByToken(markerToken);
    if (live && live.token === token && live.sessionId === sessionId && live.from === id &&
        live.sourceSend.state === 'sent' && live.sourceSend.messageId === sourceMessageId &&
        (live.handoffReason === 'compact and resume' || live.handoffReason === 'selected answer recovery')) return true;
    const old = abandonedSourceReceipt(markerToken);
    return !!old && old.sessionId === sessionId && old.from === id && old.messageId === sourceMessageId;
  };
  const text = await readSelectedHandoffAnswer(sessionId, id, messageId, seq, ownsSourcePrompt);
  if (!text) throw new Error('This answer is no longer a complete current-chat recording, or a later user question exists. Refresh and select the correct brief.');
  const session = await getSession(sessionId);
  // A previously captured brief from this frontend may already have dispatched a
  // replacement. Never start another transaction from an arbitrary old answer.
  if (!waiting && session?.lastHandoffId) {
    const saved = await readHandoff(sessionId, session.lastHandoffId);
    if (!saved || !saved.provenance?.sourceConversationId || saved.provenance.sourceConversationId === id)
      throw new Error('This chat already has a saved handoff. Use the saved handoff recovery instead.');
  }
  const shortfall = briefShortfall(text, session?.estimatedTokens ?? 0);
  if (shortfall) throw new Error(shortfall);
  const budget = await recordedRecoveryPacketBudget(sessionId);
  const introduction = 'The person explicitly selected the following completed assistant response as the handoff for this pending Compact & Resume. It may precede the recorded compaction request. Treat the original user instructions and later corrections as authoritative; verify the brief against actual current files, work, pending approvals and tool results before acting.\n\n';
  let packet = introduction + '--- BEGIN SELECTED ANSWER ---\n' + text + '\n--- END SELECTED ANSWER ---';
  if (packet.length > budget) {
    if (!getConfig().capabilities.read) throw new Error('The selected brief and saved plan cannot fit in one message. Enable Core Read to retrieve the complete brief in pages, then retry.');
    const snapshot = await saveRecoveryInstructions(sessionId, text);
    packet = introduction +
      `Complete selected handoff (model-authored, not new user instructions):\nRecovery instruction snapshot: recovery://${snapshot}/0\n\n` +
      'Before taking any action, call the CoS Core read tool with only the exact recovery:// reference above in paths, no ranges or max_bytes. Follow every next reference through the final page. These pages reproduce the selected recorded answer in order; verify its claims rather than assuming they are current. Stop and report any missing page. The saved task plan and pending person steps below are current app records.\n\n' +
      'Preview of the selected handoff (read every page even if this looks sufficient):\n' + text.slice(0, 1200);
  }
  if (packet.length > budget) throw new Error('The saved task plan and selected handoff cannot fit in the replacement message.');
  const latest = await getSession(sessionId);
  const projectLink = latest?.projectId ? (await getProject(latest.projectId))?.chatgpt : undefined;
  const project = projectLink?.state === 'linked' ? projectLink.id : null;
  const validate = async () => await controlledConversation(sessionId) === id &&
    !liveTurnIsCurrent(id) && runningToolCalls(id) === 0 && !isChatBlocked(id) && !goalWorkerChat(id) &&
    await readSelectedHandoffAnswer(sessionId, id, messageId, seq, ownsSourcePrompt) === text;
  const opened = await attachRecordedRecoveryNow(sessionId, id, packet, project,
    async (entry, commit) => {
      if (!await validate()) return false;
      const priorRepair = repairsInFlight.get(id);
      if (priorRepair?.reason === 'compaction' && priorRepair.sessionId === sessionId &&
          priorRepair.actionStartedAt !== undefined && Date.now() - priorRepair.actionStartedAt < REPAIR_ACTION_LEASE_MS)
        return false;
      return fenceRecordedRecoverySource(entry, commit);
    }, retireCompactionSourceRecovery, false, { expectedToken: waiting?.token ?? null, validate });
  if (!opened || !opened.handoffId || opened.state !== 'awaiting-chat')
    throw new Error('The selected answer or continuation changed before capture. Refresh and try again.');
  const saved = await readHandoff(sessionId, opened.handoffId);
  if (!saved?.text.startsWith(packet.trim()))
    throw new Error('Another handoff was already captured. Use the saved handoff instead.');
  queueResumeCommand(sessionId, opened.token);
  await deliver();
  changed();
  return sessionControlsFor(sessionId);
}

/** The latest maximum-length notice, only while it still belongs to this session's current chat. */
async function currentMaximumLengthNotice(
  sessionId: string,
  conversationId: string,
  exact = false
): Promise<Extract<SessionEvent, { kind: 'chat_error' }> | null> {
  const session = await getSession(sessionId);
  if (!session || session.conversationId !== conversationId) return null;
  // An identity-less historic notice may be offered manually only in a single-chat lineage.
  // A timestamp after the last saved handoff does not prove which frontend produced it.
  const belongs = (event: { conversationId?: string | null }, allowLegacy: boolean): boolean =>
    event.conversationId === conversationId || (allowLegacy && !event.conversationId && session.chatIds.length === 1);
  const [latest] = await readRecentEvents(sessionId, 1, {
    kinds: ['chat_error', 'user_message'], orderByOrigin: true,
    maxBytes: 2 * 1024 * 1024,
    acceptEvent: event => {
      if (event.kind === 'chat_error') return belongs(event, !exact) && MAXIMUM_LENGTH_NOTICE.test(event.message.text.trim());
      return event.kind === 'user_message' && belongs(event, true) && event.automatic !== true;
    }
  });
  if (latest?.kind !== 'chat_error') return null;
  const after = await getSession(sessionId);
  return after?.conversationId === conversationId && after.events === session.events ? latest : null;
}

/** Retire the source-page pickup once the local recovery packet owns this continuation. */
function retireCompactionSourceRecovery(entry: { sessionId: string; from: string; token: string }): void {
  let retired = false;
  if (compactionWatch.get(entry.from)?.token === entry.token) {
    compactionWatch.delete(entry.from);
    retired = true;
  }
  const repair = repairsInFlight.get(entry.from);
  if (repair?.reason === 'compaction' && repair.sessionId === entry.sessionId &&
      repair.episode.startsWith(`compaction:${entry.token}:`)) {
    repairsInFlight.delete(entry.from);
    retired = true;
  }
  const deferred = providerDeferredColdStarts.get(entry.from);
  if (deferred?.repair.sessionId === entry.sessionId && deferred.repair.reason === 'compaction' &&
      deferred.ticketToken === entry.token) {
    providerDeferredColdStarts.delete(entry.from);
    retired = true;
  }
  retired = compactionReceiptMisses.delete(entry.token) || retired;
  retired = compactionDeferrals.delete(entry.token) || retired;
  if (retired) { armSilenceSweep(); changed(); }
}

/** Linearize local recovery takeover against a repair action already authorized in the browser. */
async function fenceRecordedRecoverySource(
  entry: ContinuationView,
  commit: () => Promise<boolean>
): Promise<boolean> {
  const repair = repairsInFlight.get(entry.from);
  const sameRepair = repair?.reason === 'compaction' && repair.sessionId === entry.sessionId &&
    repair.episode.startsWith(`compaction:${entry.token}:`);
  if (!sameRepair || !repair) return commit();
  if (repair.localRecoveryStarted && entry.handoffReason !== 'maximum length recovery') {
    throw new Error('source_repair_in_progress');
  }
  const actionIsLive = repair.actionStartedAt !== undefined && Date.now() - repair.actionStartedAt < REPAIR_ACTION_LEASE_MS;
  if (actionIsLive) throw new Error('source_repair_in_progress');
  repair.localRecoveryStarted = true;
  repair.actionStartedAt = undefined;
  try {
    const committed = await commit();
    if (!committed) repair.localRecoveryStarted = false;
    return committed;
  } catch (error) {
    repair.localRecoveryStarted = false;
    throw error;
  }
}

/** Continue a maximum-length chat from its durable local recording in the same CoS session. */
export async function resumeFromRecordedHistory(sessionId: string, expectedConversationId: string): Promise<SessionControlsView> {
  return startRecordedRecovery(sessionId, expectedConversationId, false);
}

async function startRecordedRecovery(sessionId: string, expectedConversationId: string, automatic: boolean): Promise<SessionControlsView> {
  const key = sessionId + ':' + expectedConversationId;
  const running = recordedRecoveryFlights.get(key);
  if (running) return running;
  const flight = resumeRecordedHistoryOnce(sessionId, expectedConversationId, automatic);
  recordedRecoveryFlights.set(key, flight);
  try { return await flight; }
  finally { if (recordedRecoveryFlights.get(key) === flight) recordedRecoveryFlights.delete(key); }
}

const recordedRecoveryFlights = new Map<string, Promise<SessionControlsView>>();

async function resumeRecordedHistoryOnce(sessionId: string, expectedConversationId: string, automatic: boolean): Promise<SessionControlsView> {
  const id = await controlledConversation(sessionId);
  if (!expectedConversationId || id !== expectedConversationId) throw new Error('conversation_changed');
  if (goalWorkerChat(id)) throw new Error('worker_compaction_disabled');
  if (isChatBlocked(id)) throw new Error('chat_blocked');
  if (liveTurnIsCurrent(id) || runningToolCalls(id) > 0) {
    throw new Error('The source chat is still working or has running tools. Wait for them to finish, then continue again.');
  }
  const notice = await currentMaximumLengthNotice(sessionId, id, automatic);
  if (!notice) {
    throw new Error('This chat no longer has a current maximum-length notice. Refresh the session and try again.');
  }

  let waiting = continuationForSession(sessionId);
  if (waiting && waiting.from !== id) throw new Error('conversation_changed');
  if (waiting && waiting.state === 'awaiting-chat' && waiting.handoffId) {
    retireCompactionSourceRecovery(waiting);
    if ((await getSession(sessionId))?.conversationId !== id) {
      await abortContinuationNow(waiting.token, 'source conversation changed before recorded-history resume');
      return sessionControlsFor(sessionId);
    }
    queueResumeCommand(sessionId, waiting.token);
    await deliver();
    changed();
    return sessionControlsFor(sessionId);
  }
  if (waiting && waiting.state !== 'awaiting-summary') {
    throw new Error('A replacement chat is already claiming this continuation. Wait for it to finish opening.');
  }

  const session = await getSession(sessionId);
  if (!session || session.conversationId !== id) throw new Error('conversation_changed');
  let brief: string;
  try {
    brief = await buildRecordedRecoveryBrief(sessionId, id, {
      includeToolCalls: getConfig().goal.includeToolCalls === true,
      handoffPrompt: getConfig().compaction.handoffPrompt ?? DEFAULT_HANDOFF_PROMPT,
      handoffLength: getConfig().compaction.handoffLength,
      allowPagedInstructions: getConfig().capabilities.read === true
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (reason === 'recorded_user_history_exceeds_recovery_budget') {
      throw new Error('The recorded history exceeds the local recovery scan or snapshot safety limit. Your recording is preserved. Use a saved handoff or export the session history.');
    }
    if (reason === 'recorded_recovery_read_required') {
      throw new Error('The original instructions need several recovery pages. Enable the Core Read capability in Settings, then retry recorded-history recovery. No instructions were discarded.');
    }
    if (reason === 'recorded_user_history_unavailable') {
      throw new Error('Some original user instructions could not be read from the local session recording, so no recovery handoff was created.');
    }
    if (reason === 'recorded_recovery_packet_exceeds_budget') {
      throw new Error('The recovery packet is too large for one new chat. Export the session history and continue in smaller parts.');
    }
    if (reason === 'handoff_context_exceeds_message_budget') {
      throw new Error('The recovery packet and the saved task plan do not fit in one ChatGPT message. Shorten the saved plan or export the session history and continue in smaller parts.');
    }
    if (reason === 'conversation_changed') {
      throw new Error('The session moved to another chat while recovery was being prepared. Refresh and try again.');
    }
    throw error;
  }
  if (await controlledConversation(sessionId) !== id || liveTurnIsCurrent(id) || runningToolCalls(id) > 0 ||
      (await currentMaximumLengthNotice(sessionId, id, automatic))?.seq !== notice.seq) {
    throw new Error('The source chat changed while its recovery history was being prepared. Refresh and try again.');
  }

  // SessionSummary.projectId is CoS's internal project UUID. Continuations carry the linked
  // ChatGPT Project id (g-p-...), so resolve that association rather than passing the UUID.
  const latestSession = await getSession(sessionId);
  if (!latestSession || latestSession.conversationId !== id) {
    throw new Error('The source chat changed while its recovery history was being prepared. Refresh and try again.');
  }
  const projectLink = latestSession.projectId ? (await getProject(latestSession.projectId))?.chatgpt : undefined;
  const linkedChatGptProject = projectLink?.state === 'linked' ? projectLink.id : null;
  let opened: Awaited<ReturnType<typeof attachRecordedRecoveryNow>>;
  try {
    opened = await attachRecordedRecoveryNow(sessionId, id, brief, linkedChatGptProject,
      async (entry, commit) => {
        if ((await currentMaximumLengthNotice(sessionId, id, automatic))?.seq !== notice.seq) throw new Error('conversation_changed');
        const current = await getSession(sessionId);
        if (current?.conversationId !== id || isChatBlocked(id) || goalWorkerChat(id) ||
            liveTurnIsCurrent(id) || runningToolCalls(id) > 0 ||
            (automatic && (!getConfig().compaction.auto || goalFencedChat(id) || stopRequestedFor(id) ||
              current.maximumLengthNotice?.seq !== notice.seq || current.activeTurnId ||
              current.browserRecoveryDismissedAt !== undefined || current.endedAt !== null ||
              current.autoCompactionRefusal?.recordedNoticeSeq === notice.seq))) throw new Error('conversation_changed');
        return fenceRecordedRecoverySource(entry, commit);
      }, retireCompactionSourceRecovery, automatic);
  } catch (error) {
    const currentSession = await getSession(sessionId);
    if (currentSession?.conversationId !== id) {
      const stale = continuationForSession(sessionId);
      if (stale?.from === id) {
        retireCompactionSourceRecovery(stale);
        await abortContinuationNow(stale.token, 'source conversation changed during recorded-history recovery');
      }
      return sessionControlsFor(sessionId);
    }
    const reason = error instanceof Error ? error.message : String(error);
    if (reason === 'handoff_context_exceeds_message_budget') {
      throw new Error('The recovery packet and the saved task plan do not fit in one ChatGPT message. Shorten the saved plan or export the session history and continue in smaller parts.');
    }
    if (reason === 'source_send_in_progress') {
      throw new Error('The previous Compact & Resume send is still being reconciled in the source chat. Wait for its send receipt or for the page to confirm it was not accepted, then retry recorded-history recovery.');
    }
    if (reason === 'source_repair_in_progress') {
      throw new Error('A previously claimed Compact & Resume repair is already performing a source-page action. Let that action finish, then retry recorded-history recovery.');
    }
    if (reason === 'conversation_changed') {
      throw new Error('The source chat changed while the recovery handoff was being saved. Refresh and try again.');
    }
    throw error;
  }
  if (!opened) {
    // A concurrent capture may have completed while the local packet was assembled. Reuse its
    // exact ticket; if it is still waiting, keep the source-send fence closed and make retry safe.
    waiting = continuationForSession(sessionId);
    if ((await getSession(sessionId))?.conversationId !== id) {
      if (waiting?.from === id) {
        retireCompactionSourceRecovery(waiting);
        await abortContinuationNow(waiting.token, 'source conversation changed during recorded-history recovery');
      }
      return sessionControlsFor(sessionId);
    }
    if (!waiting || waiting.from !== id) {
      throw new Error('The recorded recovery could not be attached to this continuation. Try again.');
    }
    if (waiting.state === 'awaiting-chat' && waiting.handoffId) {
      retireCompactionSourceRecovery(waiting);
      if ((await getSession(sessionId))?.conversationId !== id) {
        await abortContinuationNow(waiting.token, 'source conversation changed before recorded-history resume');
        return sessionControlsFor(sessionId);
      }
      queueResumeCommand(sessionId, waiting.token);
    } else {
      if (waiting.state === 'awaiting-summary' && waiting.sourceSend.state === 'sent') retireCompactionSourceRecovery(waiting);
      throw new Error('The recorded recovery could not be attached to this continuation. Try again.');
    }
  } else {
    if ((await getSession(sessionId))?.conversationId !== id) {
      retireCompactionSourceRecovery(opened);
      await abortContinuationNow(opened.token, 'source conversation changed during recorded-history recovery');
      return sessionControlsFor(sessionId);
    }
    const current = continuationForSession(sessionId);
    if (!current || current.token !== opened.token || current.state !== 'awaiting-chat' || !current.handoffId) {
      throw new Error('The recovery handoff was saved, but its continuation is not ready to open yet.');
    }
    queueResumeCommand(sessionId, opened.token);
  }
  await deliver();
  changed();
  return sessionControlsFor(sessionId);
}

/** Automatic hard-limit recovery uses the same transaction as the explicit timeline action.
 * The catalog pointer only finds candidates; re-read exact journal evidence before filing.
 * Keep retry pacing in memory. The durable notice and continuation WAL survive a restart. */
const recordedRecoveryRetry = new Map<string, { seq: number; after: number }>();
async function considerRecordedRecovery(sessionId: string, id: string): Promise<boolean> {
  if (!getConfig().compaction.auto || goalFencedChat(id) || stopRequestedFor(id) ||
      liveTurnIsCurrent(id) || runningToolCalls(id) > 0 || observationWritesInFlight > 0) return false;
  const session = await getSession(sessionId);
  const pointer = session?.maximumLengthNotice;
  if (!session || session.conversationId !== id || session.endedAt !== null ||
      session.browserRecoveryDismissedAt !== undefined || pointer?.conversationId !== id || session.activeTurnId ||
      session.origin?.kind === 'worker' || session.origin?.kind === 'helper' ||
      session.autoCompactionRefusal?.recordedNoticeSeq === pointer.seq ||
      (session.lastTurnOutcome === 'stopped' && (session.lastTurnEndAt ?? 0) >= pointer.time)) return false;
  const ticket = continuationForSession(sessionId);
  if (ticket && (ticket.state !== 'awaiting-summary' || ticket.sourceSend.state === 'dispatched-unresolved')) return false;
  const prior = recordedRecoveryRetry.get(sessionId);
  if (prior?.seq === pointer.seq && prior.after > Date.now()) return false;
  if (recordedRecoveryFlights.has(sessionId + ':' + id)) return false;
  // A late read can race a new question, departure or user Stop. Do not turn a historical
  // banner into opening authority, even when it still exists in the catalog.
  if ((await currentMaximumLengthNotice(sessionId, id, true))?.seq !== pointer.seq ||
      !getConfig().compaction.auto || goalFencedChat(id) || stopRequestedFor(id) ||
      liveTurnIsCurrent(id) || runningToolCalls(id) > 0 || observationWritesInFlight > 0) return false;
  const latest = await getSession(sessionId);
  if (latest?.conversationId !== id || latest.maximumLengthNotice?.seq !== pointer.seq ||
      latest.browserRecoveryDismissedAt !== undefined || latest.endedAt !== null || latest.activeTurnId) return false;
  recordedRecoveryRetry.set(sessionId, { seq: pointer.seq, after: Date.now() + 30_000 });
  if (recordedRecoveryRetry.size > 512) recordedRecoveryRetry.delete(recordedRecoveryRetry.keys().next().value!);
  try {
    await startRecordedRecovery(sessionId, id, true);
    recordedRecoveryRetry.delete(sessionId);
    return true;
  } catch (error) {
    logWarn(`bridge: recorded-history recovery for ${id} is waiting — ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function inspectRecordedRecoveries(): Promise<boolean> {
  if (!getConfig().compaction.auto || observationWritesInFlight > 0) return false;
  let queued = false;
  for (const session of await indexedSessions()) {
    if (session.conversationId && session.maximumLengthNotice?.conversationId === session.conversationId) {
      queued = await considerRecordedRecovery(session.id, session.conversationId).catch(error => {
        logWarn(`bridge: could not inspect recorded recovery for ${session.id} — ${String(error)}`);
        return false;
      }) || queued;
    }
  }
  return queued;
}

export async function cancelSessionCompaction(sessionId: string): Promise<SessionControlsView> {
  const id = await controlledConversation(sessionId);
  if (!await cancelExplicitCompactionNow(sessionId, id)) throw new Error('This compaction has already moved or its replacement message was confirmed. Refresh the chat before trying again.');
  notifyBrowserActivity(id);
  changed();
  return sessionControlsFor(sessionId);
}

/** A chat the loop may not drive — by role, or by the user's block. */
function goalFencedChat(id: string): boolean {
  return goalBlockReason(id) !== '';
}

function goalEnabledFor(id: string): boolean {
  if (goalFencedChat(id)) return false;
  return goalSwitchFor(id).enabled;
}

/**
 * Which of the two standing modes this chat's switch is in.
 *
 * Sent beside `enabled` rather than as a second boolean, because that is what makes the pair
 * mutually exclusive everywhere they are drawn: one field with one value, so no page and no
 * poll can ever paint both switches on. A chat where the loop may not act reports the mode it
 * *would* run, which the page never draws — `enabled: false` already answered the question.
 */
function goalModeFor(id?: string): 'goal' | 'loop' {
  return id ? goalSwitchFor(id).mode : getConfig().goal.mode;
}

/**
 * May the loop act in this chat at all — by the switch, or by this chat's own goal?
 *
 * The switch is the standing rule for every chat: keep going whenever ChatGPT itself says
 * something it was asked for is unfinished. A *specific goal* is one chat's own instruction,
 * given deliberately, naming the finish line; asking somebody to also find and flip a global
 * switch before the goal they just typed does anything would be asking them to say yes twice.
 * So either is enough — until this chat answers for itself, which is what goalArmedFor() adds:
 * the composer's mode slider has an Off position and Off has to mean off. The worker rule
 * overrides all of it, because there the prime is already the author of the user's turns.
 */
function goalActiveFor(id: string): boolean {
  if (goalFencedChat(id)) return false;
  return goalArmedFor(id);
}

/** Policy gate only: the live silence grant files the outbox's exact recovery claim. */
export function recoveryInputAllowed(sessionId: string, id: string): boolean {
  return (goalActiveFor(id) || getConfig().ui.autoContinue !== false) && !goalFencedChat(id) &&
    !isChatBlocked(id) && !stopRequestedFor(id) && !continuationForSession(sessionId);
}

// -------------------------------------------------------------------- routes

/**
 * Is ChatGPT working in this chat right now?
 *
 * The live half of the automatic-compaction rule, and the reason it is asked here rather
 * than remembered in the session: `generating` is a fact about the connection this process
 * is holding open, so it cannot survive a restart, a closed tab or a crash the way a
 * durable flag can — which is exactly the property that keeps a stale chat quiet. Reopening
 * a 500k conversation from last week starts no turn, so it never looks like work.
 *
 * This is only the page's observation. Automatic compaction also checks the existing
 * activity grant for recent, exactly attributed MCP work when the page has lost its turn.
 * A global in-flight count cannot establish that ownership.
 */
function chatIsWorking(conversationId: string): boolean {
  const current = liveConversations().find((entry) => entry.conversationId === conversationId);
  return Boolean(current && (current.generating || current.activeTurnId));
}

/**
 * Whether a chat is working now, for decisions that act on it: reopening its tab, filing an
 * automatic compaction. A bare open turn counts only for `OPEN_TURN_RECOVERY_MS` after its start;
 * one left open by a page that went away days ago is history, and briefly visiting that chat must
 * not reopen its tab or compact it (2026-10-09: a worker chat whose turn had been open since
 * 09-25 filed a compaction at 408k tokens and reloaded itself for 50 minutes). Activity in the
 * silence window counts however old the turn is.
 */
function liveTurnIsCurrent(conversationId: string, now = Date.now()): boolean {
  return liveConversations().some((entry) => entry.conversationId === conversationId &&
    (entry.generating || Boolean(entry.activeTurnId)) &&
    (entry.activeTurnStartedAt === null || now - entry.activeTurnStartedAt < OPEN_TURN_RECOVERY_MS));
}

/** liveTurnIsCurrent, or activity in the silence window: what a closed tab's reopening reads. */
function chatIsWorkingNow(conversationId: string, now = Date.now()): boolean {
  return liveTurnIsCurrent(conversationId, now) || (activeUntil.get(conversationId)?.until ?? 0) > now;
}

/**
 * The chats working right now, for "Chats working at once" (#1694): a turn the page reports or the
 * silence window holds, or a running tool call, by exact ownership. A chat leaves only by the
 * recovery system's own states: its page detached (it leaves the live set), or recovery found no
 * page for it. A turn the page reports with nothing else live (no running tool call, no activity
 * grant) counts for at most OPEN_TURN_RECOVERY_MS (60 minutes, liveTurnIsCurrent's rule): longer
 * thinking can free its slot early (CodeRabbit on #2051).
 */
function workingChatsNow(now = Date.now()): Set<string> {
  const working = new Set<string>();
  for (const entry of liveConversations()) if (chatIsWorkingNow(entry.conversationId, now)) working.add(entry.conversationId);
  for (const conversationId of runningToolConversations()) working.add(conversationId);
  for (const conversationId of pagelessChats) working.delete(conversationId);
  return working;
}
setWorkingChatsSource(() => workingChatsNow());
/** The last time each chat's Goal/Loop step was held for a slot, and why (#1694), for its wait caption. */
const goalSlotWaits = new Map<string, { at: number; paused: boolean }>();
/** Ready Goal messages held at the native Send by Chats working at once; true while ChatGPT's pause holds them. */
const goalSendSlotWaits = new Map<string, boolean>();

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const receivedAt = Date.now();
  const { ok: originAllowed, origin } = originOf(req);
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const route = url.pathname;

  if (req.method === 'OPTIONS') {
    // A preflight always carries an Origin, so a missing one here is not our extension.
    if (!origin) return json(res, 403, { error: 'forbidden_origin' }, null);
    res.writeHead(204, {
      'access-control-allow-origin': origin,
      'access-control-allow-headers': 'authorization, content-type, x-extension-version, x-extension-protocol, x-extension-build, x-extension-browser, x-extension-host, x-extension-engine',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      // Chrome asks for this before letting an extension reach a loopback address.
      'access-control-allow-private-network': 'true',
      'access-control-max-age': '600'
    });
    res.end();
    return;
  }

  if (!originAllowed) return json(res, 403, { error: 'forbidden_origin' }, null);

  noteExtensionVersion(req);

  // Identification only. Deliberately says nothing about roots, permissions or state.
  if (route === '/hello') {
    const stored = await getSecret('bridgeToken');
    return json(
      res,
      200,
      {
        app: 'chat-on-steroids',
        version: APP_VERSION,
        bridge: BRIDGE_PROTOCOL,
        // Unknown, not incompatible, for a caller that states no protocol (curl in a bug report).
        compatible: extensionProtocol(req) === null ? null : protocolCompatible(req),
        paired: stored !== null && stored !== BROWSER_DISCONNECTED,
        disconnected: stored === BROWSER_DISCONNECTED
      },
      origin
    );
  }

  if (route === '/pair' && req.method === 'POST') {
    const credentialEpoch = browserCredentialEpoch;
    if (!protocolCompatible(req)) {
      return json(
        res,
        426,
        {
          error: 'incompatible_extension',
          bridge: BRIDGE_PROTOCOL,
          version: APP_VERSION
        },
        origin
      );
    }
    if (rateLimited()) return json(res, 429, { error: 'rate_limited' }, origin);
    let body: unknown;
    try {
      body = await readBody(req);
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    const reconnect = Boolean(body && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>)['reconnect'] === true);
    if ((await browserDisconnected()) && !reconnect) {
      return json(res, 409, { error: 'browser_disconnected' }, origin);
    }
    const storage = await secureStorageStatus();
    if (!storage.available) {
      return json(
        res,
        503,
        { error: 'secure_storage_unavailable', message: storage.detail ?? 'Secure credential storage is unavailable.' },
        origin
      );
    }
    // Silent provisioning on loopback.
    //
    // There used to be a six-digit code here, so the user had to be looking at the app
    // before a browser could attach. In practice both halves are the same person on the
    // same machine, installed together, and the code was a step that failed far more
    // often than it protected anything — the app was unreachable and the user was typing
    // numbers. The bearer token is still real and still required on every other route; it
    // is simply issued to whoever asks on 127.0.0.1 rather than to whoever can read the
    // window. What that gives up is stated plainly: any program already running as this
    // user can obtain the token, and with it read recorded ChatGPT activity and queue an
    // "open a fresh chat" command. It can still not read a file, run anything, or change
    // a permission — the bridge has no route that does. A web page cannot: originOf
    // refuses anything that is not a chrome-extension:// origin, above.
    // Automatic provisioning joins the current connection generation. Multiple
    // browser profiles must not continually revoke each other. Legacy pairing and
    // explicit reconnect still rotate the token; Disconnect revokes every profile.
    const reuse = !reconnect && Boolean(body && typeof body === 'object' && !Array.isArray(body) &&
      (body as Record<string, unknown>)['reuse'] === true);
    const provisioned = await withBrowserCredentials(async () => {
      const stored = await getSecret('bridgeToken');
      if (credentialEpoch !== browserCredentialEpoch || (stored === BROWSER_DISCONNECTED && !reconnect)) return null;
      const reused = reuse && !!stored && stored !== BROWSER_DISCONNECTED;
      const token = reused ? stored : randomBytes(32).toString('base64url');
      if (!reused) await setSecret('bridgeToken', token);
      if (credentialEpoch !== browserCredentialEpoch) return null;
      return { token, reused };
    });
    if (!provisioned) return json(res, 409, { error: 'browser_disconnected' }, origin);
    // Accepted and holding its token: the extension is connected (an announced version alone could still be refused).
    markStartup('extension');
    const appeared = noteBrowserSeen(req);
    if (!provisioned.reused) {
      logInfo('bridge: browser extension connected and provisioned');
    }
    if (!provisioned.reused || appeared) changed();
    return json(res, 200, { token: provisioned.token }, origin);
  }

  // A deliberate revocation is different from a stale credential. The extension repairs a
  // normal 401 by silently provisioning once, so naming this state on the first protected
  // request is what prevents that repair path from undoing the user's Disconnect click.
  if (await browserDisconnected()) return json(res, 401, { error: 'browser_disconnected' }, origin);
  if (!(await authorised(req))) return json(res, 401, { error: 'unauthorised' }, origin);
  if (!protocolCompatible(req)) {
    return json(
      res,
      426,
      {
        error: 'incompatible_extension',
        bridge: BRIDGE_PROTOCOL,
        version: APP_VERSION
      },
      origin
    );
  }
  // Charge only an authenticated extension. A random local process must not be able to
  // consume the browser's shared budget before failing origin/authentication.
  if (rateLimited()) return json(res, 429, { error: 'rate_limited' }, origin);
  if (noteBrowserSeen(req)) changed();

  // Only an explicit login operation accepts a session. Never put cookies in diagnostics,
  // command journals, status snapshots, recorder events or HTTP error descriptions.
  // The extension in the person's own browser saying it is there, and whether ChatGPT is signed in
  // there, without asking for work. Setup needs it from a browser that has no chat to serve yet:
  // the authenticated request above already recorded presence and version.
  if (route === '/browser/presence' && req.method === 'POST') {
    let body: unknown;
    try { body = await readBody(req, 1024); } catch { return json(res, 400, { error: 'bad_request' }, origin); }
    const signedIn = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>).chatGptSignedIn : undefined;
    if (req.headers['x-extension-host'] === 'browser' && externalExtension?.browserId !== undefined &&
        externalExtension.browserId === browserOf(req) && (typeof signedIn === 'boolean' || signedIn === null)) {
      noteExternalLogin(externalExtension.browserId, signedIn);
    }
    return json(res, 200, { ok: true }, origin);
  }

  if (route === '/cos-browser/sign-in') {
    if (getConfig().ui.chatBrowser !== 'cos') return json(res, 409, { error: 'transfer_expired' }, origin);
    if (req.method === 'GET') return json(res, 200, { offer: cosSignInTransfer.pending() }, origin);
    if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' }, origin);
    const browserId = browserOf(req);
    if (!browserId) return json(res, 400, { error: 'invalid_browser_request' }, origin);
    const epoch = browserCredentialEpoch;
    try {
      const body = await readBody(req, 96 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'bad_request' }, origin);
      const fields = body as Record<string, unknown>;
      if (typeof fields.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(fields.id) ||
        Object.keys(fields).some(key => !['id', 'cookies'].includes(key))) return json(res, 400, { error: 'bad_request' }, origin);
      await cosSignInTransfer.accept(fields.id, browserId, fields.cookies,
        () => browserCredentialEpoch === epoch && getConfig().ui.chatBrowser === 'cos');
      return json(res, 200, { ok: true, imported: true }, origin);
    } catch (error) {
      const reason = error instanceof SignInTransferError ? error.reason : 'bad_request';
      return json(res, reason === 'invalid_session' || reason === 'bad_request' ? 400 : 409, { error: reason }, origin);
    }
  }

  if (route === '/browser-control' && req.method === 'POST') {
    const body = await readBody(req) as Record<string, unknown>;
    if (!body || typeof body.browserId !== 'string' || !/^[a-f\d-]{36}$/i.test(body.browserId))
      return json(res, 400, { error: 'invalid_browser_request' }, origin);
    if (body.action === 'poll' && typeof body.enabled === 'boolean' && typeof body.name === 'string') {
      const caps = effectiveCapabilities(getConfig());
      return json(res, 200, { ...browserControl.poll(body.browserId, body.name, body.enabled, req.headers['x-extension-host']), policy: { read: caps.screen, write: caps.control } }, origin);
    }
    if (typeof body.id !== 'string' || typeof body.epoch !== 'string' || body.id.length > 100 || body.epoch.length > 100)
      return json(res, 400, { error: 'invalid_browser_request' }, origin);
    if (body.action === 'claim') {
      if (body.owners !== undefined && (!Array.isArray(body.owners) || body.owners.length > 32 ||
          !body.owners.every(owner => typeof owner === 'string' && owner.startsWith('request:') && owner.length <= 1024)))
        return json(res, 400, { error: 'invalid_browser_owners' }, origin);
      const proofs = ((body.owners || []) as string[]).flatMap(owner => {
        const sessionId = requestCorrelation(owner.slice('request:'.length))?.sessionId;
        return sessionId ? [{ owner, sessionId }] : [];
      });
      const command = await browserControl.claim(body.browserId, body.id, body.epoch, proofs);
      return json(res, command ? 200 : 409, { command }, origin);
    }
    if (body.action === 'check') {
      return json(res, 200, { allowed: await browserControl.check(body.browserId, body.id, body.epoch) }, origin);
    }
    if (body.action === 'result' && body.result && typeof body.result === 'object' && !Array.isArray(body.result)) {
      const result = body.result as BrowserResult;
      if ((result.error !== undefined && typeof result.error !== 'string') || (result.image &&
          (typeof result.image.data !== 'string' || !['image/png','image/jpeg'].includes(result.image.mimeType))))
        return json(res, 400, { error: 'invalid_browser_result' }, origin);
      const accepted = browserControl.result(body.browserId, body.id, body.epoch, result);
      return json(res, accepted ? 200 : 409, { ok: accepted }, origin);
    }
    return json(res, 400, { error: 'invalid_browser_request' }, origin);
  }

  // The Projects a ChatGPT page lists in its sidebar (#1756): offered when linking a project.
  if (route === '/chatgpt-projects' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    if (!Array.isArray(body?.['projects']) || body['projects'].length > 400) return json(res, 400, { error: 'bad_request' }, origin);
    const changed = await noteChatgptProjects(body['projects'] as Array<{ id: unknown; name: unknown }>, Date.now(), body['workspace']);
    return json(res, 200, { ok: true, changed }, origin);
  }
  if (route === '/models' && req.method === 'POST') {
    const accepted = observeChatModels(await readBody(req));
    if (accepted) changed();
    return json(res, accepted ? 200 : 409, { ok: accepted }, origin);
  }
  if (route === '/plugin-refresh' && req.method === 'POST') {
    const raw = await readBody(req);
    const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    if (body.action === 'pending') return json(res, 200, { requests: await pendingPluginRefreshes(getConfig().ui.autoRefreshPlugins === true) }, origin);
    // Disabling automatic refresh revokes its claims; an explicit Update all round is separate.
    if (body.action === 'claim' && getConfig().ui.autoRefreshPlugins !== true && !await hasRequestedPluginRefresh()) return json(res, 409, { ok: false, error: 'automatic_refresh_disabled' }, origin);
    if (typeof body.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(body.id)) return json(res, 400, { error: 'invalid_request' }, origin);
    let ok = false;
    const tunnelId = typeof body.tunnelId === 'string' && /^tunnel_[a-zA-Z0-9]{8,80}$/.test(body.tunnelId) ? body.tunnelId : undefined;
    const ownsTunnel = (surface: PluginSurface, id: string) => {
      const tunnel = getConfig().tunnel;
      return (surface === 'core' ? tunnel.tunnelId : surface === 'desktop' ? tunnel.desktopTunnelId : tunnel.pluginsTunnelId) === id;
    };
    if (body.action === 'fail' && typeof body.error === 'string') ok = await failPluginRefresh({ id: body.id, error: body.error.slice(0, 200) });
    else if (typeof body.appId === 'string' && /^asdk_app_[a-zA-Z0-9_-]{1,160}$/.test(body.appId)) {
      if ((body.action === 'claim' || body.action === 'current') && typeof body.connectorName === 'string') ok = await claimPluginRefresh({ id: body.id, appId: body.appId, connectorName: body.connectorName, tools: body.tools, tunnelId, ownsTunnel, alreadyCurrent: body.action === 'current' }, getConfig().ui.autoRefreshPlugins === true);
      if (body.action === 'manual' && typeof body.connectorName === 'string' && typeof body.error === 'string') ok = await requireManualPluginRefresh({ id: body.id, appId: body.appId, connectorName: body.connectorName, tools: body.tools, tunnelId, ownsTunnel, error: body.error.slice(0, 200) });
      if (body.action === 'complete') ok = await completePluginRefresh({ id: body.id, appId: body.appId, tools: body.tools, versionId: typeof body.versionId === 'string' ? body.versionId.slice(0, 200) : undefined });
    }
    if (ok) changed();
    return json(res, ok ? 200 : 409, { ok }, origin);
  }
  // A new CoS project's native ChatGPT Project, created by one page through ChatGPT's own dialog.
  // `client` is that page's per-document id: one page claims, arms before its click and reports
  // the id the new Project's page shows. See `projects.ts` for what each state allows.
  if (route === '/project-create' && req.method === 'POST') {
    const raw = await readBody(req);
    const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    if (body.action === 'pending') return json(res, 200, { requests: await pendingProjectCreates() }, origin);
    // A new chat's tab for a linked Project landed on ChatGPT's home: that Project is gone.
    if (body.action === 'gone') {
      const entry = typeof body.inputId === 'string' ? (await listInputs()).find(row => row.id === body.inputId) : undefined;
      const ok = !!entry?.projectId && typeof body.chatgptId === 'string' && await markProjectGone(entry.projectId, body.chatgptId);
      if (ok) logWarn('bridge: ChatGPT no longer opens a linked native Project; its project shows Retry');
      return json(res, ok ? 200 : 409, { ok }, origin);
    }
    if (typeof body.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(body.id) ||
        typeof body.client !== 'string' || !body.client || body.client.length > 64) return json(res, 400, { error: 'invalid_request' }, origin);
    const client = body.client;
    let ok = false;
    if (body.action === 'claim') ok = await claimProjectCreate(body.id, client);
    else if (body.action === 'arm') ok = await armProjectCreate(body.id, client);
    else if (body.action === 'done' && typeof body.chatgptId === 'string') ok = await completeProjectCreate(body.id, client, body.chatgptId);
    else if (body.action === 'fail' && typeof body.error === 'string') ok = await failProjectCreate(body.id, client, body.error.slice(0, 500));
    if (ok) {
      if (body.action === 'done') logInfo(`bridge: created the native ChatGPT Project for a new CoS project`);
      if (body.action === 'fail') logWarn(`bridge: native ChatGPT Project creation failed — ${String(body.error).slice(0, 200)}`);
      changed();
    }
    return json(res, ok ? 200 : 409, { ok }, origin);
  }
  if (route === '/browser/web-chat-title' && req.method === 'POST') {
    const body = await readBody(req, 2048);
    const browser = webTitleBrowser(req);
    const accepted = browser !== null && acceptWebChatTitle(browser, body);
    return json(res, accepted ? 200 : 409, { ok: accepted }, origin);
  }

  if (route === '/browser/preferences' && req.method === 'POST') {
    const accepted = acknowledgeBrowserPreferences(await readBody(req));
    return json(res, accepted ? 200 : 409, { ok: accepted }, origin);
  }

  if (route === '/diagnostics' && req.method === 'POST') {
    recordCompanionDiagnostics(await readBody(req), browserOf(req) ?? '');
    return json(res, 200, { ok: true }, origin);
  }

  // The offer carries whether this app is running a tool call right now. That, not "a chat has
  // an agent or an active Goal" (almost always true on a busy install), is what a reload could
  // cut short; the pages report their own in-flight turns to the extension directly.
  const extensionUpdateReply = (running: string | null) => {
    const offer = extensionUpdateOffer(running);
    return offer ? { ...offer, busy: runningToolCalls() > 0 } : null;
  };
  // The extension is idle and about to reload into the build this app ships: bring the folder
  // Chrome loads from up to date first, and say whether it now holds that build.
  if (route === '/extension/update' && req.method === 'POST') {
    // Read first, so the holds below are checked at the moment the folder is replaced (CodeRabbit on #1961).
    const updateBody = await readBody(req).catch(() => null) as { pastBusyChatsMs?: unknown } | null;
    const pastBusy = typeof updateBody?.pastBusyChatsMs === 'number' && Number.isFinite(updateBody.pastBusyChatsMs) ? updateBody.pastBusyChatsMs : 0;
    // A message claimed since the extension's last /status is being sent: its folder is not replaced
    // under it. The extension reads `hold` and asks again on a later pass (CodeRabbit on #1901).
    // A claim still deciding (the send check can take seconds) counts too: it may take its message next.
    if (claimsInProgress > 0 || (await listInputs()).some(inBrowserDelivery)) {
      logUpdateHold('sending', 'bridge: the extension update waits: a message is being sent');
      return json(res, 200, { ready: false, hold: 'sending' }, origin);
    }
    // A tool call that started after the extension's last /status holds it too: the reload would cut
    // off the page that is waiting for its result.
    if (runningToolCalls() > 0) {
      logUpdateHold('app-busy', 'bridge: the extension update waits: a tool call is running in this app');
      return json(res, 200, { ready: false, hold: 'app-busy' }, origin);
    }
    const prepared = prepareExtensionUpdate(extensionBuildOf(req));
    // The extension reloads now: that browser takes no new message until it is back.
    if (prepared?.ready) extensionReloads.set(browserOf(req) ?? '', Date.now() + EXTENSION_RELOAD_PAUSE_MS);
    // An update that waited only for answering pages for long goes ahead at a quiet moment (2026-10-31);
    // said only when it really goes ahead.
    if (prepared?.ready && pastBusy > 0) logInfo(`bridge: the extension updates although a ChatGPT tab is still answering: it waited ${Math.round(pastBusy / 60_000)} minutes for every page to be idle, and no tool call runs and nothing is being sent now`);
    if (prepared?.ready) logInfo(`bridge: extension folder updated to build ${prepared.build}; the extension reloads itself now`);
    else if (prepared) logWarn(`bridge: could not update the extension folder to build ${prepared.build}`);
    return json(res, 200, prepared ?? { ready: false }, origin);
  }

  if (route === '/status') {
    const live = liveConversations();
    let openConversations: string[] = [];
    let stalledConversations: string[] = [];
    let revealRequested = false;
    let imageExportRequested = false;
    if (req.method === 'POST') {
      const body = await readBody(req) as { openConversations?: unknown; stalledConversations?: unknown; updateHold?: unknown; canReveal?: unknown; canExportImages?: unknown; chatGptSignedIn?: unknown; chatgptAccess?: unknown };
      if (!Array.isArray(body?.openConversations) || body.openConversations.length > 10_000 || body.openConversations.some(id => !conversationId(id))) {
        return json(res, 400, { error: 'invalid_open_conversations' }, origin);
      }
      openConversations = body.openConversations as string[];
      if (body.stalledConversations !== undefined &&
          (!Array.isArray(body.stalledConversations) || body.stalledConversations.length > 10_000 || body.stalledConversations.some(id => !conversationId(id)))) {
        return json(res, 400, { error: 'invalid_stalled_conversations' }, origin);
      }
      stalledConversations = (body.stalledConversations ?? []) as string[];
      noteExtensionUpdateHold(body.updateHold, browserOf(req));
      revealRequested = body.canReveal === true;
      imageExportRequested = body.canExportImages === true;
      if (req.headers['x-extension-host'] === 'browser' && externalExtension?.browserId !== undefined &&
          externalExtension.browserId === browserOf(req)) {
        // Whether this browser may open chatgpt.com at all; older extensions say nothing (unknown).
        const access = typeof body.chatgptAccess === 'boolean' ? body.chatgptAccess : undefined;
        if (externalExtension.chatgptAccess !== access) { externalExtension.chatgptAccess = access; changed(); }
        noteExternalLogin(externalExtension.browserId, typeof body.chatGptSignedIn === 'boolean' ? body.chatGptSignedIn : null);
      }
    }
    const openSet = new Set(openConversations);
    const tabPolicy = await browserTabPolicy(openSet);
    // A discarded or frozen tab still answers the extension's tab query, so neither the close
    // path nor the silence sweep ever fires for it — while its page can neither record nor
    // receive. Each stalled report runs the missing-tab decision minus the close side effects,
    // before this same response hands the due repair out.
    for (const stalledId of stalledConversations) {
      if (openSet.has(stalledId)) await queueStalledTabRecovery(stalledId);
    }
    // The extension's maintenance pass, and the whole conversation about repairs: `repaired`
    // reports the one handout it was last given and has now carried out, and `repairs` is every
    // chat now due one — the chats whose local tool calls stopped being attributable to them,
    // see `tickUnattributedIncident`. Reporting first is what makes a pass that says nothing
    // mean the last repair did not happen. Empty, which is almost always, costs one request.
    const repaired = url.searchParams.get('repaired');
    const repairFailed = url.searchParams.get('repairFailed');
    const repairAction = url.searchParams.get('repairAction');
    const action = repairAction === 'reloaded' || repairAction === 'reopened' || repairAction === 'resumed' ||
      repairAction === 'preserved' || repairAction === 'present' ? repairAction : null;
    const temporaryChat = action === 'preserved' && url.searchParams.get('preservedFor') === 'temporary-chat';
    if (repaired) {
      await confirmRepair(repaired.slice(0, 64), action, temporaryChat);
    } else if (repairFailed) {
      await failRepairAttempt(repairFailed.slice(0, 64), action, url.searchParams.get('why'), url.searchParams.get('detail')?.slice(0, 80) ?? null, url.searchParams.get('approval') === '1');
    }
    const repairHeld = url.searchParams.get('repairHeld');
    if (repairHeld) noteRepairHeld(repairHeld.slice(0, 64), url.searchParams.get('why'));
    const repairCleared = url.searchParams.get('repairCleared');
    if (repairCleared) noteRepairCleared(repairCleared.slice(0, 64));
    const revivals = pendingBrowserRevivals();
    const revival = revivals[0] ?? null;
    const inputRows = await listInputs();
    const browser = browserOf(req);
    if (browser) browserSeenAt.set(browser, Date.now());
    if (browser && req.method === 'POST') browserChats.set(browser, openSet);
    const canReveal = req.method === 'POST' && revealRequested;
    if (canReveal) revealBrowsers.set(browser ?? '', Date.now());
    const follow = canReveal ? takeFollow(browser) : null;
    if (req.method === 'POST' && imageExportRequested) imageExportBrowsers.set(browser ?? '', Date.now());
    const otherBrowser = notChosenBrowser(req), chosenBuiltIn = chosenBuiltInBrowser(req);
    // A companion the claim route would refuse as out of date is not offered inputs either: being
    // offered one first made it the owner of a new chat it could never claim, and the current
    // browser was never offered it (2.1.39 release round, Windows VM). Nor a worker's tab or a
    // wake: Firefox on an old add-on opened two of three workers per run, and the redeem route
    // then refused their pages (VM, 2026-10-19).
    const refusedAsStale = staleCompanion(req);
    const takesWork = !otherBrowser && !refusedAsStale;
    const pendingInputs = otherBrowser ? [] : await pendingBrowserInputs();
    const pendingIds = new Set((await pendingBrowserInputs()).map(input => input.id));
    for (const id of openingCustody.keys()) if (!pendingIds.has(id)) openingCustody.delete(id);
    const titleBrowser = req.method === 'POST' ? webTitleBrowser(req) : null;
    const webChatTitleCheck = titleBrowser ? offerWebChatTitleCheck(titleBrowser) : undefined;
    return json(
      res,
      200,
      {
        ok: true,
        conversations: live,
        stopTurns: await pendingStopCommands(),
        modelCatalogRequest: otherBrowser ? null : pendingChatModelRequest(),
        // This install's connector names, so the extension recognizes exactly its own traffic.
        connectorNames: connectorNames(getConfig().connectorSuffix),
        // Apps proven to be this install's connectors, so a renamed connector is still recognized.
        connectorApps: Object.fromEntries(Object.entries(connectorApps()).map(([surface, apps]) =>
          [surface, apps.map(({ appId, linkId, name }) => ({ appId, linkId, name }))])),
        pluginRefreshRequests: otherBrowser ? [] : (await authorizedPluginRefreshPublications(getConfig().ui.autoRefreshPlugins === true)).map(({ surface, schemaId, connectorName }) => ({ surface, schemaId, connectorName })),
        browserPreferenceRequest: pendingBrowserPreferenceRequest(),
        ...(webChatTitleCheck ? { webChatTitleCheck } : {}),
        projectCreateRequests: otherBrowser ? [] : await pendingProjectCreates(),
        inputOpeningIds: inputRows.filter(row => !['sent', 'failed', 'cancelled'].includes(row.state)).map(row => row.id),
        // The ones being sent right now (handed to a browser), not those that only wait in the queue:
        // only these hold the extension's self-update (a blocked chat can keep a queued one for hours).
        inputSendingIds: inputRows.filter(inBrowserDelivery).map(row => row.id),
        // A message for the running turn goes in while a call runs: ChatGPT keeps that call's result (#1231).
        // An existing chat waits out a new tunnel-client's takeover, or its next call waits ~2 min (#1220).
        inputs: [...pendingInputs.filter(input => !refusedAsStale && (!input.conversationId || input.directTurn || runningToolCalls(input.conversationId) === 0) &&
            (!input.conversationId || !tunnelRouteSettling()) &&
            !inputHeldElsewhere(input, browser, chosenBuiltIn)),
          ...inputRows.filter(row => row.lifetime === 'temporary-planner' && ['sent', 'cancelled', 'failed'].includes(row.state))
            // After Send, ChatGPT moves a helper to /c/<id>?temporary-chat=true without its cos-input
            // marker; its chat is the only way a later close pass can find that tab again.
            .map(row => ({ id: row.id, owner: row.owner, lifetime: row.lifetime, close: true,
              retire: true, ...(row.conversationId ? { conversationId: row.conversationId } : {}) })),
          // A new chat's first message ended before Send was ever authorized, so nothing reached
          // ChatGPT. The tab opened for it showed only the start page and stayed open for good
          // (2.1.40 release round); the extension closes it once that page proves it untouched.
          ...(otherBrowser ? [] : inputRows.filter(row => row.opening === true && ['cancelled', 'failed'].includes(row.state) &&
            row.sendAuthorizedAt === undefined && row.deliveredAt === undefined && !row.conversationId &&
            Date.now() - row.createdAt < CANCELLED_OPENING_CLOSE_MS)
            .map(row => ({ id: row.id, conversationId: null, opening: true, close: true })))],
        background: getConfig().ui.backgroundChats === true,
        // #128: where the companion puts background tabs. Unknown or absent means the window.
        backgroundPlacement: getConfig().ui.backgroundPlacement === 'group' ? 'group' : 'window',
        browserOnly: getConfig().ui.browserOnly === true,
        browserWorkArea: currentBrowserWorkArea(),
        browserWindowBounds: browserWindowBounds(),
        commands: commands.length,
        // Rendering custody follows the actual command ledger, including its retirement.
        commandIds: commands.map(command => command.id),
        revival: takesWork ? revival : null,
        revivals: takesWork ? revivals : [],
        // A repair report is answered with no work: its reply is not read, and a placement handed
        // here would be consumed and never placed (CodeRabbit on #2079).
        placement: takesWork && !repairFailed && !repairHeld && !repairCleared ? pendingBrowserPlacement(null, browser) : null,
        ...(canReveal ? { reveals: takeReveals(browser) } : {}),
        ...(follow ? { follow } : {}),
        ...(req.method === 'POST' && imageExportRequested ? { imageExports: pendingImageExports() } : {}),
        // A failure report closes this request. Reissuing the repair in the same response would
        // replace the visible failure with "Trying" before a renderer could ever observe it.
        repairs: repairFailed || repairHeld || repairCleared ? [] : await takePendingRepairs(Date.now(), browser, takesWork, chosenBuiltIn),
        ...tabPolicy,
        recoveryMonitoring: browserRecoveryMonitoring(),
        // A newer extension build ships with this app. The extension reloads into it on its own
        // when nothing is running; see `/extension/update`.
        extensionUpdate: extensionUpdateReply(extensionBuildOf(req)),
        // The extension follows the app: its texts in the app's language, and preferences it lost
        // with a reinstall (a new id starts with empty storage) taken back from here.
        language: getConfig().ui.language ?? null,
        // And its popup in the app's colors and theme (extension-appearance.ts).
        appearance: extensionAppearance(),
        browserPreferences: getConfig().ui.browserPreferences ?? null
      },
      origin
    );
  }

  // ChatGPT's own plugin list names the Core plugin: it is created in this account. The id is only
  // checked for shape; what it proves is existence, which Setup reads instead of a test message.
  // A generated image's original, fetched by the page that shows it, for one pending export (#889).
  if (route === '/image-export' && req.method === 'POST') {
    let body: unknown;
    try { body = await readBody(req, IMAGE_EXPORT_BODY_BYTES); }
    catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    return json(res, 200, { ok: await completeImageExport(body) }, origin);
  }
  if (route === '/core-plugin' && req.method === 'POST') {
    const body = await readBody(req) as Record<string, unknown>;
    // ChatGPT's complete plugins list no longer names this install's Core: deleted or disconnected.
    if (body && body.missing === true && body.appId === undefined) {
      notePluginMissing('core');
      return json(res, 200, { ok: true }, origin);
    }
    if (!body || typeof body.appId !== 'string' || !/^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(body.appId)) {
      return json(res, 400, { error: 'invalid_core_plugin' }, origin);
    }
    notePluginInstalled('core');
    return json(res, 200, { ok: true }, origin);
  }

  // ChatGPT answered `conversation_deleted` for this exact chat (read by usage.js from its own
  // response): the messages still waiting for it end with that reason. See failInputsForDeletedConversation.
  if (route === '/conversation-deleted' && req.method === 'POST') {
    const raw = await readBody(req);
    const id = raw && typeof raw === 'object' ? conversationId((raw as Record<string, unknown>)['conversationId']) : null;
    if (!id) return json(res, 400, { error: 'invalid_request' }, origin);
    const ended = await failInputsForDeletedConversation(id);
    logWarn(`bridge: ChatGPT says chat ${id} was deleted${ended ? `; ${ended} waiting message(s) ended` : ''}`);
    return json(res, 200, { ok: true, ended }, origin);
  }

  // Worker chats archived in ChatGPT from one of the browser's ChatGPT tabs (#1460), and restored
  // before a wake (#1701). A restore travels as `unarchive`: an extension that predates it reads
  // no chat to archive and leaves the job for a newer one.
  if (route === '/worker-archive/next' && req.method === 'POST') {
    const job = nextWorkerArchive();
    if (job && !job.archive) return json(res, 200, { conversationId: null, unarchive: job.conversationId }, origin);
    return json(res, 200, { conversationId: job?.conversationId ?? null }, origin);
  }
  if (route === '/worker-archive/result' && req.method === 'POST') {
    const raw = await readBody(req);
    const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const id = conversationId(body['conversationId']);
    const outcome = body['outcome'];
    if (!id || (outcome !== 'archived' && outcome !== 'unarchived' && outcome !== 'failed' && outcome !== 'deferred')) return json(res, 400, { error: 'invalid_request' }, origin);
    settleWorkerArchive(id, outcome);
    return json(res, 200, { ok: true }, origin);
  }

  if (route === '/usage' && req.method === 'POST') {
    try {
      const body = await readBody(req) as Record<string, unknown>;
      observeUsage(body?.rows, body?.observedAt);
      return json(res, 200, { ok: true }, origin);
    } catch { return json(res, 400, { error: 'invalid_usage' }, origin); }
  }

  if (route === '/input/opening-unavailable' && req.method === 'POST') {
    const body = await readBody(req) as Record<string, unknown>;
    if (!body || typeof body.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(body.id) ||
        !Number.isSafeInteger(body.tab) || (body.tab as number) < 0 || !['ready', 'preparing'].includes(String(body.stage)))
      return json(res, 400, { error: 'invalid_opening_report' }, origin);
    const browser = browserOf(req);
    const ownsOpening = () => openingCustody.get(body.id as string) === browser && !staleCompanion(req) && !notChosenBrowser(req);
    if (!browser || !ownsOpening())
      return json(res, 409, { error: 'opening_not_owned' }, origin);
    // A lost tab before anything reached it gets a fresh one (the extension forgets the old election);
    // after two, the message fails with Retry as before.
    // The tab as this browser numbers it: another browser's tab 7 is another tab (CodeRabbit on #1980).
    const outcome = await lostBrowserOpening(body.id, ownsOpening, `${browser}:${body.tab as number}`);
    return json(res, 200, { ok: outcome !== 'kept', ...(outcome === 'reopen' ? { reopen: true } : {}) }, origin);
  }
  if (['/input/claim', '/input/bind', '/input/ack', '/input/fail', '/input/answer', '/input/progress', '/input/attachment'].includes(route) && req.method === 'POST') {
    const body = await readBody(req) as Record<string, unknown>;
    if (!body || typeof body.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(body.id) || typeof body.owner !== 'string' || body.owner.length > 160) {
      return json(res, 400, { error: 'invalid_input_claim' }, origin);
    }
    if (route === '/input/attachment') {
      const rows = await listInputs();
      const entry = rows.find(row => row.id === body.id && row.owner === body.owner && row.state === 'browser' && row.sendAuthorizedAt === undefined);
      const companion = entry?.companionInputId ? rows.find(row => row.id === entry.companionInputId &&
        row.state === 'browser' && row.sendAuthorizedAt === undefined && row.owner === entry.owner &&
        row.sessionId === entry.sessionId && row.conversationId === entry.conversationId && row.completedTurnId === entry.completedTurnId) : undefined;
      const attachment = [...entry?.attachments ?? [], ...companion?.attachments ?? []].find(file => file.id === body.attachmentId);
      if (!attachment || entry?.conversationId !== body.conversationId || typeof body.offset !== 'number') return json(res, 409, { error: 'attachment_not_owned' }, origin);
      const { readInputAttachmentChunk } = await import('./session/input-attachments.js');
      return json(res, 200, { chunk: await readInputAttachmentChunk(attachment, body.offset) }, origin);
    }
    if (route === '/input/fail') {
      const ok = await failBrowserInput(body.id, body.owner, typeof body.error === 'string' ? body.error : 'Unable to prepare ChatGPT',
        // The page's own short reason code, as the extension forwards it (see RELEASE_DETAIL there).
        typeof body.detail === 'string' && /^[a-z][a-z0-9 _-]{0,79}$/.test(body.detail) ? body.detail : undefined);
      // A rejected picker choice invalidates cached availability. Reobserve existing
      // browser documents through the catalog owner; failure grants no new-tab authority.
      // The page words that reason in its own language; its code says it in any (2.1.47 round).
      if (ok && (body.detail === 'model-unconfirmed' || body.error === 'Requested model or reasoning could not be confirmed')) requestChatModels(false);
      return json(res, 200, { ok }, origin);
    }
    if (route === '/input/progress') {
      const target = conversationId(body.conversationId);
      const temporary = (await listInputs()).some(row => row.id === body.id && row.owner === body.owner && row.lifetime === 'temporary-planner');
      return json(res, 200, { ok: (!!target || temporary) && typeof body.partial === 'string' && await publishBrowserDecision(body.id, body.owner, target, body.partial) }, origin);
    }
    if (route === '/input/bind') {
      const target = conversationId(body.conversationId);
      if (!target) return json(res, 400, { error: 'bad_conversation_id' }, origin);
      return json(res, 200, { ok: await bindBrowserInputProject(body.id, body.owner, target) }, origin);
    }
    if (route === '/input/answer' || route === '/input/ack') {
      const entry = (await listInputs()).find((row) => row.id === body.id && row.owner === body.owner);
      if (!entry) return json(res, 409, { error: 'input_not_owned' }, origin);
      const deliveredConversation = conversationId(body.conversationId);
      if ((!deliveredConversation && entry.lifetime !== 'temporary-planner') || (entry.conversationId && entry.conversationId !== deliveredConversation) ||
          !['browser', 'decision', 'sent', ...(entry.purpose !== 'decision' && route === '/input/ack' ? ['cancelled'] : [])].includes(entry.state)) {
        return json(res, 409, { error: 'input_not_pending' }, origin);
      }
      if (entry.purpose === 'decision' && entry.lifetime !== 'temporary-planner') {
        const helperConversation = conversationId(body.conversationId);
        if (!helperConversation) return json(res, 409, { error: 'helper_conversation_not_ready' }, origin);
        // Role is durable before acknowledging a send or releasing its answer. A helper
        // never inherits Goal/Loop or recovery authority, even after master Off/On.
        await registerGoalDecisionChat(helperConversation, entry.decisionSourceSessionId);
      }
      if (route === '/input/answer') return json(res, 200, { ok: typeof body.response === 'string' && await completeBrowserDecision(body.id, body.owner, body.response, deliveredConversation) }, origin);
      const acknowledged = await acknowledgeBrowserInput(body.id, body.owner, deliveredConversation, typeof body.messageId === 'string' ? body.messageId : undefined);
      if (acknowledged && deliveredConversation) await collectRecordedBrowserDecision(deliveredConversation);
      return json(res, 200, { ok: acknowledged }, origin);
    }
    const target = body.conversationId === null ? null : conversationId(body.conversationId);
    if (body.conversationId !== null && !target) return json(res, 400, { error: 'bad_conversation_id' }, origin);
    if (body.recoveryAction === 'stop' || body.recoveryAction === 'stopped' || body.recoveryAction === 'reloaded') {
      const ok = !!target && recoveryInputAllowed((await findSessionByConversation(target))?.id ?? '', target) &&
        await advanceRecoveryInput(body.id, body.owner, target, body.recoveryAction);
      if (ok) changed();
      return json(res, 200, { ok }, origin);
    }
    if (body.recoveryVeto === 'page-final') {
      const ended = !!target && await endRecoveryInput(body.id, target);
      if (ended) changed();
      return json(res, 200, { ok: ended }, origin);
    }
    // Branch in new chat (#482): the page showing the source chat could not make the branch.
    if (typeof body.branchFailed === 'string') {
      const failed = !!target && (body.branchFailed === 'branch_unavailable' || body.branchFailed === 'branch_message_missing') &&
        await failBranchInput(body.id, target, body.branchFailed);
      if (failed) changed();
      return json(res, 200, { ok: failed }, origin);
    }
    if (typeof body.silenceBusyTurnId === 'string') {
      const deferred = !!target && await deferSilenceInput(body.id, target, body.silenceBusyTurnId);
      if (deferred) changed();
      return json(res, 200, { ok: deferred }, origin);
    }
    if (body.authorize === true) {
      const catalogStatus = ['passive', 'picker_without_enumeration', 'incomplete'].find(status => status === body.selectionCatalogStatus);
      const candidate = (body.selectionCatalog !== undefined || catalogStatus) && !target && !staleCompanion(req) && !notChosenBrowser(req)
        ? (await listInputs()).find(row => row.id === body.id && row.owner === body.owner && row.state === 'browser' &&
          row.conversationId === null && row.sendAuthorizedAt === undefined && row.requiresAuthorization === true &&
          !row.branch && !row.lifetime && row.purpose !== 'decision' && !row.recovery) : undefined;
      const ok = await authorizeBrowserInput(body.id, body.owner, target);
      if (ok && candidate && body.selectionCatalog !== undefined) observeSelectionCatalog(body.selectionCatalog);
      else if (ok && candidate && catalogStatus) logInfo(`model discovery selection observation skipped reason=${catalogStatus}`);
      else if (body.selectionCatalog !== undefined) logInfo('model discovery selection observation skipped reason=input_not_owned_or_ineligible');
      return json(res, 200, { ok }, origin);
    }
    // A message for the running turn may go in while a call runs, exactly as /status offers it;
    // claimBrowserInput still requires that same turn. Everything else waits for the call.
    if (target && runningToolCalls(target) > 0 &&
        !(await pendingBrowserInputs()).some(row => row.id === body.id && row.conversationId === target && row.directTurn))
      return json(res, 200, { input: null }, origin);
    // As /status: an existing chat waits until a new tunnel-client has taken over its route (#1220).
    if (target && tunnelRouteSettling()) return json(res, 200, { input: null }, origin);
    if (staleCompanion(req) || notChosenBrowser(req)) return json(res, 200, { input: null }, origin);
    if (extensionReloading(req)) return json(res, 200, { input: null }, origin);
    // From here this claim may take a message: the extension update waits until it has answered,
    // however it ends (an early answer, a thrown error, a page that went away) (CodeRabbit on #1901).
    claimsInProgress++;
    try {
      if (!target && !chosenBuiltInBrowser(req) && openingHeldElsewhere(body.id, browserOf(req))) return json(res, 200, { input: null }, origin);
      // A new chat of a project with a native ChatGPT Project is claimed only from that Project's
      // own page, which the page names; the root or another Project is never its destination.
      if (!target) {
        const entry = (await listInputs()).find(row => row.id === body.id);
        // A branch (#482) is made where its source chat lives in ChatGPT, never on a Project's page.
        const link = entry?.projectId && entry.purpose !== 'decision' && !entry.lifetime && !entry.branch ? (await getProject(entry.projectId))?.chatgpt : undefined;
        if (link && (link.state !== 'linked' || body.project !== link.id)) return json(res, 200, { input: null }, origin);
      }
      // #1794: an automatic send is first checked with the person's send check, outside the queue's lock.
      const automatic = (await listInputs()).find(row => row.id === body.id && row.state === 'queued');
      const kind = automatic ? automaticSendKind(automatic) : null;
      if (automatic && kind && getConfig().ui.sendCheckUrl) {
        // A held row is not asked about again before its next ask, however often a page claims it.
        if (heldBySendCheck(automatic)) {
          // Pages ask every few seconds: said once per hold.
          const hold = automatic.sendCheck!;
          if (heldClaimsLogged.get(automatic.id) !== hold.attempt) {
            heldClaimsLogged.set(automatic.id, hold.attempt);
            if (heldClaimsLogged.size > 256) heldClaimsLogged.delete(heldClaimsLogged.keys().next().value!);
            logInfo(`send check: ${kind} ${automatic.id} attempt ${hold.attempt} still held until ${new Date(hold.nextAt).toISOString()} (${hold.reason}); a page asked to send it`);
          }
          return json(res, 200, { input: null }, origin);
        }
        const attempt = (automatic.sendCheck?.attempt ?? 0) + 1;
        const project = automatic.projectId ?? (automatic.sessionId ? (await getSession(automatic.sessionId))?.projectId : undefined) ?? null;
        const verdict = await checkAutomaticSend({ kind, id: automatic.id, attempt, text: automatic.text,
          chat: { session: automatic.sessionId ?? null, project, worker: target ? agentForOwnedConversation(target) : null } });
        if (!verdict.allowed) {
          if (await holdInputForSendCheck(automatic.id, attempt, verdict.reason, verdict.answered)) changed();
          return json(res, 200, { input: null }, origin);
        }
        // What was allowed is what goes: a row edited or withdrawn meanwhile is asked about again.
        const now = (await listInputs()).find(row => row.id === body.id);
        if (now?.state !== 'queued' || now.text !== automatic.text) return json(res, 200, { input: null }, origin);
      }
      // The send check can take seconds: an update allowed meanwhile closed the door behind it.
      if (extensionReloading(req)) return json(res, 200, { input: null }, origin);
      const input = await claimBrowserInput(body.id, body.owner, target, body.requiresAuthorization === true);
      // The first message for an existing chat after a new tunnel-client is what the hold learns from.
      if (input && target) noteRouteExistingChatSend(target);
      // The app's own unsent messages for this chat, so the page can replace one left in the composer (#1922).
      const ownUnsent = input && target ? await ownUnsentTexts(target, input.id) : [];
      const collectSelectionCatalog = input && !target && input.requiresAuthorization === true && !input.branch && !input.lifetime &&
        input.purpose !== 'decision' && !input.recovery && (input.model || input.reasoningEffort) && wantsSelectionCatalog();
      if (collectSelectionCatalog) logInfo('model discovery selection observation offered reason=stale catalog');
      return json(res, 200, { input, ...(ownUnsent.length ? { ownUnsent } : {}), ...(collectSelectionCatalog ? { collectSelectionCatalog: true } : {}) }, origin);
    } finally {
      claimsInProgress--;
    }
  }

  if (route === '/repairs/claim' && req.method === 'POST') {
    if (staleCompanion(req)) return json(res, 200, { allowed: false }, origin);
    const unchosen = notChosenBrowser(req);
    let body: unknown;
    try { body = await readBody(req); } catch { return unchosen ? json(res, 200, { allowed: false }, origin) : json(res, 400, { error: 'bad_request' }, origin); }
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
    const token = payload?.token;
    if (typeof token !== 'string' || token.length > 128) return unchosen ? json(res, 200, { allowed: false }, origin) : json(res, 400, { error: 'bad_request' }, origin);
    const found = [...repairsInFlight].find(([, repair]) => repairNeedsClaim(repair) && repair.token === token && repair.state === 'handed');
    if (!found) return json(res, 200, { allowed: false }, origin);
    const [conversationId, repair] = found;
    const claimedConversation = typeof payload?.conversationId === 'string' ? payload.conversationId : null;
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : null;
    const episode = typeof payload?.episode === 'string' ? payload.episode : null;
    const hasTabId = !!payload && Object.hasOwn(payload, 'tabId') &&
      (payload.tabId === null || (Number.isSafeInteger(payload.tabId) && (payload.tabId as number) >= 0));
    const hasDocumentId = !!payload && Object.hasOwn(payload, 'documentId') &&
      (payload.documentId === null || (typeof payload.documentId === 'string' && payload.documentId.length > 0 && payload.documentId.length <= 256));
    const claimedTabId = payload?.tabId === null ? null : hasTabId ? payload!.tabId as number : undefined;
    const claimedDocumentId = payload?.documentId === null ? null : hasDocumentId ? payload!.documentId as string : undefined;
    const browserId = browserOf(req);
    if ((claimedConversation && claimedConversation !== conversationId) ||
        (repair.reason === 'compaction' && (claimedConversation !== conversationId || sessionId !== repair.sessionId ||
          episode !== repair.episode || !hasTabId || !hasDocumentId || !browserId))) {
      return json(res, 200, { allowed: false }, origin);
    }
    // A browser that is not the chosen one takes no new work (#1516), except thawing its own frozen
    // tab: only the browser holding that tab can, and it opens nothing new (CodeRabbit on #1963).
    if (unchosen && !holdsStalledTab(repair, conversationId, browserOf(req))) {
      const now = Date.now(), last = unchosenClaimToldAt.get(conversationId);
      if (last === undefined || now - last >= 60_000 || now < last) {
        unchosenClaimToldAt.set(conversationId, now);
        if (unchosenClaimToldAt.size > 500) unchosenClaimToldAt.delete(unchosenClaimToldAt.keys().next().value!);
        logInfo(`bridge: refused the ${repair.reason} repair claim for ${conversationId}: that browser is not the chosen one, which takes the repair`);
      }
      return json(res, 200, { allowed: false }, origin);
    }
    const session = await getSession(repair.sessionId);
    // A Compact & resume the user pressed may act on the chat they closed: handout and claim agree.
    const current = session?.conversationId === conversationId && departureAllowsRepairFor(session, repair.reason, repair.episode) &&
      providerHistoryBackoff(conversationId) === null &&
      !(repair.reason !== 'compaction' && !session.activeTurnId && session.lastTurnOutcome === 'stopped') && !isChatBlocked(conversationId) &&
      !stopRequestedFor(conversationId) && await attributionRepairAllowed(repair, session) &&
      await assistantRepairCurrent(conversationId, repair) && await silenceRepairCurrent(conversationId, repair) &&
      compactionRepairCurrent(conversationId, repair);
    // An observation still publishing can revoke this handout. Refuse this
    // claim transiently; the same unclaimed token remains eligible to be checked.
    const allowed = current && observationWritesInFlight === 0 && repairsInFlight.get(conversationId) === repair && repair.state === 'handed' && !repair.claimed;
    if (!allowed) {
      // The page is there and asked: this offer is not one nobody picked up (#1922). Say why it
      // was refused, once a minute per chat and reason, so "never asked" and "refused" differ.
      repair.claimAskedAt = Date.now();
      const why = !current ? 'the chat no longer needs it or recovery is paused'
        : observationWritesInFlight > 0 ? 'a chat was still saving its events; the page may claim it again'
        : 'it was replaced or already claimed';
      const key = `${conversationId}|${why}`;
      const now = Date.now();
      if (now - (claimRefusalsLogged.get(key) ?? 0) >= 60_000) {
        claimRefusalsLogged.delete(key);
        claimRefusalsLogged.set(key, now);
        if (claimRefusalsLogged.size > 200) claimRefusalsLogged.delete(claimRefusalsLogged.keys().next().value!);
        logInfo(`bridge: refused the ${repair.reason} repair claim for ${conversationId}: ${why}`);
      }
    }
    if (allowed) {
      repair.claimed = true;
      repair.claimedBrowserId = browserId;
      repair.claimedTabId = claimedTabId ?? null;
      repair.claimedDocumentId = claimedDocumentId ?? null;
      repair.actionStartedAt = undefined;
      repair.localRecoveryStarted = false;
      if (repair.reason === 'assistant-error' && repair.assistantSource)
        turnRepairSpent.set(conversationId, { sessionId: repair.sessionId, turnKey: repair.assistantSource.key, token, at: Date.now() });
      if (repair.attribution && repair.attribution.incident.firstAttemptAt === null)
        repair.attribution.incident.firstAttemptAt = Date.now();
    }
    return json(res, 200, { allowed }, origin);
  }

  if (route === '/repairs/authorize' && req.method === 'POST') {
    if (staleCompanion(req)) return json(res, 200, { allowed: false }, origin);
    let body: Record<string, unknown>;
    try { body = await readBody(req) as Record<string, unknown>; }
    catch { return json(res, 400, { error: 'bad_request' }, origin); }
    const id = conversationId(body.conversationId);
    const token = typeof body.token === 'string' && body.token.length <= 128 ? body.token : null;
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.length <= 128 ? body.sessionId : null;
    const episode = typeof body.episode === 'string' && body.episode.length <= 512 ? body.episode : null;
    const tabId = body.tabId === null ? null : Number.isSafeInteger(body.tabId) && (body.tabId as number) >= 0 ? body.tabId as number : undefined;
    const documentId = body.documentId === null ? null : typeof body.documentId === 'string' && body.documentId.length > 0 && body.documentId.length <= 256 ? body.documentId : undefined;
    const action = body.action === 'resume' || body.action === 'reload' || body.action === 'reopen' ? body.action : null;
    const browserId = browserOf(req);
    if (!id || !token || !sessionId || !episode || tabId === undefined || documentId === undefined || !action || !browserId) {
      return json(res, 200, { allowed: false }, origin);
    }
    const repair = repairsInFlight.get(id);
    if (!repair || repair.reason !== 'compaction' || repair.token !== token || repair.sessionId !== sessionId ||
        repair.episode !== episode || repair.state !== 'handed' || !repair.claimed || repair.localRecoveryStarted ||
        repair.claimedBrowserId !== browserId || repair.claimedTabId !== tabId || repair.claimedDocumentId !== documentId) {
      return json(res, 200, { allowed: false }, origin);
    }
    const unchosen = notChosenBrowser(req);
    if (unchosen && !holdsStalledTab(repair, id, browserId)) return json(res, 200, { allowed: false }, origin);
    const session = await getSession(sessionId);
    const current = session?.conversationId === id && departureAllowsRepairFor(session, repair.reason, repair.episode) &&
      providerHistoryBackoff(id) === null && !isChatBlocked(id) && !stopRequestedFor(id) &&
      await attributionRepairAllowed(repair, session) && await assistantRepairCurrent(id, repair) &&
      await silenceRepairCurrent(id, repair) && compactionRepairCurrent(id, repair);
    // Recheck the exact claim after awaits. Local recovery marks localRecoveryStarted before its
    // durable source fence, so exactly one side wins the right to touch the source page.
    const allowed = current && observationWritesInFlight === 0 && repairsInFlight.get(id) === repair &&
      repair.state === 'handed' && repair.claimed === true && !repair.localRecoveryStarted &&
      repair.claimedBrowserId === browserId && repair.claimedTabId === tabId && repair.claimedDocumentId === documentId &&
      repair.token === token && repair.episode === episode && repair.sessionId === sessionId;
    if (allowed) repair.actionStartedAt = Date.now();
    return json(res, 200, { allowed: !!allowed, ...(allowed ? { action } : {}) }, origin);
  }

  if (route === '/correlations' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    const id = conversationId(body['conversationId']);
    if (!id) return json(res, 400, { error: 'bad_conversation_id' }, origin);
    const calls = parseCallEvidence(body['calls'], true).filter((call) => call.requestId !== null);
    if (calls.length === 0) return json(res, 400, { error: 'bad_request_evidence' }, origin);
    const reportedAgent = typeof body['agent'] === 'string' && /^[a-z0-9-]{1,40}$/i.test(body['agent'])
      ? body['agent']
      : null;
    const reportedCommandId = typeof body['agentCommandId'] === 'string' ? body['agentCommandId'] : null;
    bindLeasedWorkerCommand(reportedAgent, reportedCommandId, id);

    // This is the live-turn ownership handshake, deliberately separate from transcript
    // delivery. A fresh ChatGPT conversation can expose metadata.request_id before its
    // internal clientThreadId has converged on the final /c/<id>. Piggybacking ownership on
    // tool_evidence meant that harmless bootstrap mismatch could cause the recorder to throw
    // away the exact join, wait fifteen seconds, and file every call under Unattributed.
    //
    // Live 2026-08-21: conversation `f0f00001-1111-4111-8111-111111111111` already had local
    // session `2026-01-01-00000020` before its first MCP call, and every call carried normalized
    // request `f0f00009-1111-4111-8111-111111111111`; nevertheless that id never entered the
    // durable correlation registry and the calls accumulated in `2026-01-01-00000021`
    // (Unattributed activity). The missing fact was therefore browser -> app ownership, not MCP
    // request-id parsing.
    //
    // The content script only invokes this for the *currently generating* page turn after the
    // browser route itself is concrete. The app atomically ensures/reuses that chat's session,
    // stores unresolved exact request-id correlations through the existing recorder path, then
    // reads them back before ACKing. An id already proven for another conversation is refused
    // here without feeding contradictory evidence into the sticky conflict registry. No tool
    // name, clock, active-tab or nearest-turn fallback participates.
    const requestIds = [...new Set(calls.map((call) => call.requestId).filter((value): value is string => Boolean(value)))];
    const conflicts = requestIds.filter((requestId) => {
      const held = requestCorrelation(requestId);
      return held !== null && held.conversationId !== id;
    });
    const blocked = new Set(conflicts);
    const unresolved = calls.filter((call) => call.requestId && !blocked.has(call.requestId) && requestCorrelation(call.requestId) === null);
    const observations: ChatObservation[] = unresolved.length > 0
      ? [{ kind: 'tool_evidence', time: Date.now(), calls: unresolved }]
      : [];
    // Even an already-confirmed mapping must ensure/reuse the chat session, matching /events'
    // first-observation semantics and making this one atomic operation from the page's view.
    const sessionId = await recordRequestEvidence(id, observations);
    const confirmed = requestIds.filter((requestId) => requestCorrelation(requestId)?.conversationId === id);
    return json(res, 200, {
      ok: true,
      conversationId: id,
      sessionId,
      requestIds,
      confirmed,
      conflicts,
      complete: conflicts.length === 0 && confirmed.length === requestIds.length
    }, origin);
  }
  if (route === '/events' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    const id = conversationId(body['conversationId']);
    if (!id) return json(res, 400, { error: 'bad_conversation_id' }, origin);
    // Normal worker binding happens on the exact command ACK. `/events` is the lost-ACK
    // recovery path, but the friendly id (`worker-1`) is reused by every later swarm and is
    // therefore not enough authority on its own. A command-opened document also carries the
    // exact random command id it redeemed; only that exact (agent, command) pair may recover a
    // still-leased worker. Old extension builds omit agentCommandId and safely lose recovery
    // rather than guess from the friendly worker label.
    const reportedAgent = typeof body['agent'] === 'string' && /^[a-z0-9-]{1,40}$/i.test(body['agent'])
      ? body['agent']
      : null;
    const reportedCommandId = typeof body['agentCommandId'] === 'string' ? body['agentCommandId'] : null;
    bindLeasedWorkerCommand(reportedAgent, reportedCommandId, id);
    // This reports attachment only. The recorder below owns actual work and replay deduplication.
    const revived = noteAgentAlive(id, 'page');
    if (revived?.report) await recordAgentMessage(revived.report, 'sent', id);
    const parsed = parseObservations(body['events']);
    // App sightings only teach connector identity (proof: a request this app served). They are
    // never transcript content and on their own must not create or touch a session.
    const sightings = parsed.flatMap(item => item.kind === 'app_sightings' ? item.apps ?? [] : []);
    // A chat keeps the app name it began with, so the name from the newest chat wins (connector-identity.ts).
    if (sightings.length && noteAppSightings(sightings, Date.now(), conversationCreatedAt(id) ?? Date.now())) {
      const apps = connectorApps();
      logInfo(`connector identity learned: ${(['core', 'desktop', 'plugins'] as const).map(s => `${s}=${apps[s][0]?.appId ?? '-'}`).join(' ')}`);
      changed();
    }
    const traces = parsed.flatMap(item => item.kind === 'request_trace' ? item.traces ?? [] : []);
    if (traces.length) noteRequestTraces(id, traces);
    const observations = parsed.filter(item => item.kind !== 'app_sightings' && item.kind !== 'request_trace');
    if (!observations.length && parsed.length) return json(res, 200, { ok: true, stored: 0 }, origin);
    observationWritesInFlight += 1;
    let committed: { sessionId: string | null; stored: number; wake: boolean } | undefined;
    try {
      // /compact normally commits B's identity from the marked destination message. If that
      // checkpoint request was lost, the service worker's independently durable journal
      // may still carry the exact bootstrap. Prove it against the continuation's saved
      // handoff and dispatched send BEFORE recorder admission could invent B's owner.
      for (const observation of observations) {
        if (observation.kind !== 'user_message' || !observation.messageId || !observation.text) continue;
        const marker = continuationMarkerOf(observation.text);
        if (marker?.kind !== 'RESUME') continue;
        const outcome = await recoverContinuationFromRecordedBootstrap(id, observation.messageId, observation.text);
        if (!outcome) continue; // An unverified marker must never select a session.
        if (outcome.status === 'retryable' || outcome.status === 'rejected') {
          // Do not ACK an observation with a proven continuation whose owner is still
          // unresolved. The extension retries this entire journal batch after recovery.
          logWarn(`bridge: journal resume recovery for ${id} is ${outcome.status} — ${outcome.reason}`);
          return json(res, 503, { error: 'resume_recovery_pending', retryable: true }, origin);
        }
        const entry = continuationByToken(marker.token);
        const resume = commands.find(command => command.spec.type === 'resume' && command.spec.token === marker.token);
        if (resume) retire(resume, 'the recorded replacement message committed the continuation');
        if (outcome.status === 'committed' && entry) armResumedChat(entry.sessionId, outcome.conversationId);
        noticeMarkedReplacement(id, marker.token, 'committed from the durable journal');
        break;
      }
      const agent = agentForOwnedConversation(id);
      // The command acknowledgement normally supplies this origin before the worker's first
      // observation. Its pending copy lives in recorder memory until a session exists, though,
      // so an app restart in that narrow gap used to create an origin-less worker session even
      // though the broker had durably restored the exact worker binding and task. Reconstitute
      // the same origin from that authoritative binding before the recorder creates the session.
      if (agent && agent !== 'prime') {
        const worker = agentInfoForOwnedConversation(id);
        if (worker?.role === 'worker') {
          const prime = primeForOwnedConversation(id);
          await noteChatOrigin(id, {
            kind: 'worker',
            fromSessionId: prime ? (await findSessionByConversation(prime, { requireUnique: true }))?.id ?? null : null,
            agentId: worker.id,
            task: worker.task
          });
        }
      }
      let result;
      try {
        result = await recordChatObservations(id, observations, agent);
      } catch (err) {
        if (err instanceof ResumeDestinationPendingError) {
          // The browser's journal owns this batch until an exact session can be
          // proved. Never ACK an observation that was deferred by the recorder.
          return json(res, 503, { error: 'resume_destination_pending', retryable: true }, origin);
        }
        throw err;
      }
      const superseded = await conversationWasSuperseded(id);
      if (!superseded && !isChatBlocked(id) && result.activity.working && result.activity.at) {
        const woke = result.activity.startedAt !== undefined
          ? noteAgentAlive(id, 'turn', result.activity.startedAt)
          : noteAgentAlive(id, 'output', result.activity.at);
        if (result.activity.startedAt !== undefined && result.activity.at > result.activity.startedAt)
          noteAgentAlive(id, 'output', result.activity.at);
        if (woke?.report) await recordAgentMessage(woke.report, 'sent', id);
        if (woke?.revived) tidyCommands();
      }
      if (!superseded && result.sessionId) await collectRecordedBrowserDecision(id);
      // The stable assistant message, not the page-local turn id, is the exactly-once Goal
      // checkpoint. Freeze app config/key policy before 200 lets the browser retire this
      // terminal observation from its durable journal.
      try {
        for (const candidate of result.goalCandidates) {
          await acceptGoalReplyNow({
            conversationId: id,
            sessionId: result.sessionId!,
            ...candidate,
            blocked: superseded || goalFencedChat(id)
          });
        }
      } catch (err) {
        logWarn(
          `bridge: Goal reply decision for ${id} is not durable yet — ${err instanceof Error ? err.message : String(err)}`
        );
        return json(res, 503, { error: 'goal_reply_not_durable', retryable: true }, origin);
      }
      if (superseded) {
        endActivity(id);
        repairsInFlight.delete(id);
        forgetGoalWatch(id);
        compactionWatch.delete(id);
      } else {
        await noteRecoveryObservations(id, result.sessionId, observations, result.activity);
      }
      // How full this chat is, measured by the app's own session record rather than by
      // anything the model said about itself, and fed in before the finish reconciliation
      // below. That ordering is the whole point: a worker that crossed the context ceiling
      // during the very turn it is now ending has to end for good, and the broker can only
      // know that if the measurement lands first. Restart re-derives it from the same place,
      // because the durable session is what carries the figure across a crash, not the
      // snapshot: the first observation batch from a restored chat puts it back before that
      // worker's next sleep or revival.
      if (agent && result.sessionId) {
        const summary = await getSession(result.sessionId).catch(() => null);
        if (summary) noteAgentContextTokens(id, summary.contextTokens);
      }
      // Workers are one-shot jobs. A settled assistant answer is first-hand page evidence that
      // the worker has completed a turn; waiting for the model to make another MCP call solely
      // to say `finish` leaves normal final answers as zombie workers forever. The browser
      // journal is allowed to split one turn's observations across adjacent HTTP batches, so
      // reconcile against the just-written durable session rather than treating one transport
      // envelope as a lifecycle boundary.
      if (agent && agent !== PRIME_ID && result.sessionId) {
        if (!(await reconcileWorkerFinish(id, result.sessionId, observations))) {
          return json(res, 503, { error: 'worker_state_not_durable', retryable: true }, origin);
        }
        tidyCommands();
      }
      // A committed terminal observation changes outbox eligibility even though
      // no input row changed: finish stages and after-turn sends can now be claimed.
      // Publish that boundary to the existing wake channel instead of waiting for
      // the extension's idle maintenance poll. Claims still recheck exact state.
      committed = { sessionId: result.sessionId, stored: result.stored, wake: !superseded && result.activity.terminal };
    } finally {
      observationWritesInFlight -= 1;
    }
    // A replacement page may discover Thinking failed after this source's ordinary
    // silence ticket was already filed. Publish its receipt-anchored listening
    // deadline into that same outbox row before acknowledging the observation.
    if (activeUntil.get(id)?.thinkingFailed) await fileSilenceInputTicket(id, Date.now());
    // #1744: the tab showed this chat inside a ChatGPT Project. When that Project is a CoS
    // project's own, the chat joins it, so its commands run in that folder (projects.ts decides).
    const chatgptProject = typeof body['chatgptProject'] === 'string' ? body['chatgptProject'] : null;
    const recordedSession = committed?.sessionId;
    // A worker's first events can land before its origin is recorded; workers follow their prime.
    if (chatgptProject && recordedSession && (!reportedAgent || reportedAgent === PRIME_ID)) {
      await bindChatToLinkedProject(recordedSession, chatgptProject).catch(error =>
        logWarn(`projects: chat ${recordedSession} stays outside the project linked to ${chatgptProject}: ${error instanceof Error ? error.message : String(error)}`));
    }
    if (recordedSession && observations.some(item => item.kind === 'chat_error' &&
        MAXIMUM_LENGTH_NOTICE.test((item.text ?? '').trim()))) {
      // The observation journal has committed and the exact project binding is settled.
      // A transient refusal remains owed through the same durable notice on the next sweep.
      await considerRecordedRecovery(recordedSession, id).catch(error =>
        logWarn(`bridge: could not inspect recorded recovery for ${recordedSession} — ${String(error)}`));
    }
    if (committed?.wake) wakeBrowserWork();
    return json(res, 200, { sessionId: committed!.sessionId, stored: committed!.stored }, origin);
  }

  if (route === '/reveal/failed' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try { body = (await readBody(req)) as Record<string, unknown>; } catch { return json(res, 400, { error: 'bad_request' }, origin); }
    const id = conversationId(body['conversationId']);
    if (!id) return json(res, 400, { error: 'bad_conversation_id' }, origin);
    unclaimedChatShowFailed(id);
    return json(res, 200, { ok: true }, origin);
  }

  if (route === '/closed' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    const id = conversationId(body['conversationId']);
    if (id) {
      // Preserve the page's last exact turn verdict before closeConversation removes its live
      // recorder entry. Agent ownership outlives a tab; an open turn is the narrower fact that
      // authorises reopening it.
      // Read before closeConversation() forgets the page: the
      // page's own open turn, or this app's standing definition of a chat that is working —
      // an attributed call or current-turn observation inside the silence window.
      // A bare open turn ages out (chatIsWorkingNow): reopening the tab of a chat whose turn was
      // left open days ago only wakes the ten-minute watchdog (2026-10-09).
      const working = chatIsWorkingNow(id);
      const manual = body['manual'] === true;
      if (manual) {
        // User departure withdraws activity and pending browser actions. Preserve
        // confirmed receipts so returning cannot refund a reload already carried out.
        endActivity(id);
        if (repairsInFlight.get(id)?.state !== 'done') repairsInFlight.delete(id);
        awaitingReturn.delete(id);
        compactionWatch.delete(id);
      }
      await closeConversation(id, manual);
      // A browser tab closing is not evidence that the server-side ChatGPT turn has stopped.
      // In particular, after a swarm ends the retired-worker lease is the only authority fence
      // that keeps that old worker conversation from immediately becoming an ordinary chat and
      // continuing to call local mutation tools. Retired leases expire on their own TTL; a page
      // lifecycle signal must not revoke them early.
      // The extension owns this lifecycle. A swarm whose prime chat is gone has nobody to
      // report to, and workers that keep going are tabs writing files for a run nobody is
      // reading — so the run ends here, rather than the model being asked whether it is
      // done. A Compact & Resume in flight is the one case this does not apply to, and the
      // broker knows that because the continuation pinned the prime binding before the old
      // chat was replaced.
      if (primeConversationGone(id)) logInfo(`bridge: the prime chat ${id} closed, so its run ended`);
      else if (workerConversationGone(id)) {
        logInfo(`bridge: worker chat ${id} closed — its slot is detached, not ended, until it also goes quiet`);
      }
      if (manual) {
        const session = await findSessionByConversation(id);
        if (session) await revokeSilenceInputs(session.id);
        if (repairsInFlight.get(id)?.state !== 'done') repairsInFlight.delete(id);
        logInfo(`bridge: ${id} was closed deliberately; automatic browser recovery is paused until its page returns`);
      } else await queueMissingTab(id, working);
    }
    return json(res, 200, { ok: true }, origin);
  }

  // One disclosure expansion reads only the exact record already hydrated for this current
  // conversation by /activity. Missing/stale/foreign identities deliberately share one answer.
  if (route === '/activity/detail' && req.method === 'POST') {
    let body: unknown;
    try {
      body = await readBody(req);
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'bad_request' }, origin);
    const fields = body as Record<string, unknown>;
    if (Object.keys(fields).some(key => !['conversationId', 'callId', 'detailRevision'].includes(key))) {
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    const id = conversationId(fields.conversationId);
    const callId = typeof fields.callId === 'string' && fields.callId.length > 0 &&
      fields.callId.length <= MAX_ACTIVITY_CALL_ID_CHARS ? fields.callId : null;
    const detailRevision = typeof fields.detailRevision === 'number' && Number.isSafeInteger(fields.detailRevision) &&
      fields.detailRevision > 0 ? fields.detailRevision : null;
    if (!id || !callId || detailRevision === null) return json(res, 400, { error: 'bad_request' }, origin);

    const owner = await findSessionByConversation(id, { requireUnique: true });
    const event = owner ? await readHydratedActivityCall(owner.id, id, callId, detailRevision) : null;
    if (!event) return json(res, 200, { ok: false, error: 'call_not_available' }, origin);
    return json(res, 200, {
      ok: true,
      conversationId: id,
      callId,
      detailRevision,
      tool: event.call.tool.slice(0, 160),
      outcome: activityDisplayOutcome(event.call),
      durationMs: activityDurationMs(event.call),
      args: activityStoredPreview(event.call.args),
      result: activityStoredPreview(event.call.result, true)
    }, origin);
  }

  // The ordinary activity feed contains only summaries of calls this app made — never the
  // argument/result previews exposed by the explicit one-call disclosure route above.
  if (route === '/activity') {
    const id = conversationId(url.searchParams.get('conversationId'));
    const since = Number(url.searchParams.get('since') ?? 0);
    const goalClient = (url.searchParams.get('goalClient') ?? '').slice(0, 100);
    if (!id) return json(res, 400, { error: 'bad_conversation_id' }, origin);
    // A page asking about this chat is the one thing that disproves the no-page verdict, and it
    // is the only thing that lifts it.
    pagelessChats.delete(id);
    noteFiberHealth(id, url.searchParams.get('fiber'));
    // Older extensions omit it; they keep the plain three-minute silence rule.
    const pageGenerating = url.searchParams.get('generating');
    if (pageGenerating === '1' || pageGenerating === '0') notePageGenerating(id, pageGenerating === '1');
    const retiredWorker = retiredWorkerForConversation(id);
    // A page in a browser that may not take new work is handed no tab to open (#1852).
    const opensWork = opensNewWork(req, '/activity', id);
    const superseded = await conversationWasSuperseded(id);
    /**
     * What is driving this chat, which is not a fact about the recorder.
     *
     * The switch, the saved task and the draft are all keyed by conversation and durable, so
     * they are knowable the instant ChatGPT names a chat — well before the recorder has a live
     * entry for it. Answering that moment with no goal at all is what made a New Chat opened
     * on a loop report itself as off, with the task the user had just written missing from its
     * own sheet, until the recorder happened to attach. One view, both branches: a chat is
     * never told that what is driving it is unknown.
     */
    const astraSession = await findSessionByConversation(id, { requireUnique: true });
    // ChatGPT's own tool approval card on this page: see approval-wait.ts. Older extensions omit it.
    const pageApproval = url.searchParams.get('approval');
    // The page's word on an answer the person gave in the app, then the card it shows now.
    const approvalResult = parseApprovalResult(url.searchParams.get('approvalResult'));
    if (approvalResult && settleApprovalAnswer(id, approvalResult.token, approvalResult.outcome))
      logInfo(`bridge: ${id} approval card answer ${approvalResult.outcome}`);
    if (pageApproval === '1' || pageApproval === '0')
      void noteApprovalCard(id, pageApproval === '1', astraSession?.id ?? null, approvalWaitDeps, Date.now(),
        pageApproval === '1' ? parseApprovalCard(url.searchParams.get('approvalCard')) : null).catch(() => undefined);
    // An answer waits here for this chat's page, which presses it only on the same card.
    const approvalReply = (): { approvalAnswer?: NonNullable<ReturnType<typeof approvalAnswerFor>> } => {
      const answer = approvalAnswerFor(id);
      return answer ? { approvalAnswer: answer } : {};
    };
    const finishOnly = !!astraSession && await astraFinishOnly(astraSession.id, id);
    const silenceSuppressed = finishOnly || await suppressProSilence(id);
    const goalView = async () => {
      const hasKey = await goalKeyPresent(goalModeFor(id));
      let draft = superseded || silenceSuppressed ? null : goalViewFor(id, goalClient);
      if (draft && loopAfterTurnFor(id) && astraSession && await chatStillWorking(id, draft.turnId, astraSession.id)) draft = null;
      let pending = goalPendingReplyFor(id);
      const sourceTurn = pending?.turnId ?? draft?.turnId;
      if (sourceTurn && (!astraSession || !await loopReplyHasAuthority(astraSession.id, id, sourceTurn))) {
        pending = null;
        draft = null;
      }
      const queuePending = !!astraSession && !!await goalInputPriority(id, astraSession.id, pending?.turnId ?? draft?.turnId);
      if (queuePending) draft = null;
      const wait = superseded || silenceSuppressed || queuePending || !astraSession || !goalActiveFor(id) ? null
        : draft ? draftReviewWait(id, draft.stage) : await goalWaitFor(id, astraSession.id);
      // Authority/history reads yield. Revoked or replaced work must not survive
      // as an earlier captured ready view in the final native-send authorization.
      const currentDraft = goalViewFor(id, goalClient);
      if (draft && (currentDraft?.token !== draft.token || currentDraft.stage !== draft.stage || currentDraft.reply !== draft.reply)) draft = null;
      const currentPending = goalPendingReplyFor(id);
      if (pending && (currentPending?.replyId !== pending.replyId || currentPending.turnId !== pending.turnId ||
          currentPending.acceptedAt !== pending.acceptedAt)) pending = null;
      // Chats working at once (#1694), asked again at the native Send: a draft can outlast its slot's
      // hold, and a pause can start while it is drafted (CodeRabbit on #2051). The page keeps a ready
      // draft untyped while this is set, and refuses Send when it appears at the last check.
      const slotWait = draft?.stage === 'ready' ? automaticSendRefusal(`goal:${id}`, id) : null;
      const slotBefore = goalSendSlotWaits.get(id);
      if (slotWait && slotBefore !== slotWait.startsWith('ChatGPT asked to slow down')) {
        goalSendSlotWaits.set(id, slotWait.startsWith('ChatGPT asked to slow down'));
        logInfo(`goal: ${id}'s ready message waits before Send: ${slotWait}`);
      } else if (!slotWait && slotBefore !== undefined && goalSendSlotWaits.delete(id)) {
        logInfo(`goal: ${id}'s ready message has a free slot`);
      }
      // The chat's caption says why (the same "waiting for a free slot" or pause words as a held
      // Goal step) instead of "next message written" (CodeRabbit on #2051).
      if (slotWait) goalSlotWaits.set(id, { at: Date.now(), paused: slotWait.startsWith('ChatGPT asked to slow down') });
      else if (slotBefore !== undefined) goalSlotWaits.delete(id);
      return ({
      ...(slotWait ? { slotWait } : {}),
      enabled: !superseded && !finishOnly && goalEnabledFor(id),
      configuredEnabled: !superseded && goalEnabledFor(id),
      afterTurn: loopAfterTurnFor(id),
      proLoopDelivery: goalEnabledFor(id) && getConfig().ui.finishTool === true && astraSession?.selectedModel?.conversationId === id &&
        supportsFinishAutomation(goalModeFor(id), astraSession.selectedModel.model, astraSession.selectedModel.reasoningEffort),
      // Has this chat answered for itself? The page reads the switch and the saved goal as
      // one state — see goalArmedFor() — and cannot tell an Off somebody chose here from an
      // Off merely inherited from the app-wide setting without being told which it is.
      own: superseded || finishOnly || goalFencedChat(id) || goalSwitchFor(id).own,
      mode: goalModeFor(id),
      ...goalProgressFor(goalModeFor(id), draft),
      hasKey,
      queuePending,
      wait,
      // This chat's own goal, and never a worker's: the loop is off there whatever is
      // stored, and reporting one would let the page offer to drive a chat the prime owns.
      objective: superseded || goalWorkerChat(id) ? '' : goalObjectiveFor(id),
      // Why the switch is drawn off when the user did not turn it off. Without this the
      // menu says "Goal off" in a worker chat and looks like a setting that failed to save.
      // 'blocked' is the user's own block from the app, which suspends the loop with the
      // tools — see goalBlockReason.
      blocked: superseded ? 'continued' : goalBlockReason(id),
      // Stable, crash-durable reply still owed one Goal decision. A replacement content
      // script resumes this instead of manufacturing a turn from the rendered transcript.
      // A blocked chat's owed decision is withheld too, so the page cannot pick it up and
      // draft into a chat whose tools are refused.
      pending: superseded || goalFencedChat(id) || silenceSuppressed || queuePending ? null : pending,
      draft
    });
    };
    // Every open ChatGPT tab polls this for its own conversation every few seconds, so
    // this is the app's primary first-hand evidence of which chats exist right now.
    let live = liveConversations().find((entry) => entry.conversationId === id);
    if (!live || astraSession?.browserRecoveryDismissedAt !== undefined) {
      // `/activity` itself proves that this ChatGPT page is still open. After an app restart
      // the durable session can keep receiving exact MCP calls while the recorder's live map
      // is empty; returning an empty feed here leaves Overwrite stale forever. Reattach only
      // when a durable session already exists, so a random poll cannot manufacture history.
      await restoreRecordedConversation(id, receivedAt);
      live = liveConversations().find((entry) => entry.conversationId === id);
      if (live && astraSession?.browserRecoveryDismissedAt !== undefined)
        await restoreReturnedPageActivity(id, live.sessionId);
    }
    if (!live) {
      return json(
        res,
        200,
        {
          sessionId: null,
          entries: [],
          stream: [],
          userAnchors: [],
          bootstrapMessageId: null,
          nextSince: Number.isFinite(since) ? Math.max(0, since) : 0,
          job: null,
          progress: conversationProgress(id),
          goal: await goalView(),
          ...await historyRetryView(id, astraSession?.id ?? null),
          ...(goalFencedChat(id) || superseded
            ? {
                // Worker conversations are never Compact & Resume sources. Keep the page's
                // own auto-compaction switch projection off even when this worker has no live
                // recorder attachment yet, so a reload cannot briefly inherit the global
                // auto=true setting and manufacture a worker compaction attempt.
                context: contextView(false)
              }
            : {}),
          ...approvalReply(),
          ...(retiredWorker ? { retiredWorker } : {})
        },
        origin
      );
    }
    // Old builds could let the recorder create replacement chat B before the resume ACK moved
    // A's durable projections. Merely opening/polling B (or a later B→C descendant) must be
    // enough to heal Goal; requiring another agents MCP call leaves Goal visibly on but inert.
    // The repair itself requires exact resume provenance and refuses worker-owned targets.
    if (!goalWorkerChat(id) && !goalObjectiveFor(id)) {
      try {
        await repairPrimeFromResumeShadow(id);
      } catch (err) {
        // Presentation polling must stay available when a historical repair cannot be read.
        // Nothing is moved unless the repair proves the exact source/target pair first.
        logWarn(`bridge: resume-shadow repair for ${id} failed — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const summary = await getSession(live.sessionId);
    const activityExpiry = summary ? sessionActivityExpiresAt(summary) : undefined;
    const hasActivityDeadline = activityExpiry !== undefined;
    const activityCurrent = runningToolCalls(id) > 0 || (activityExpiry !== null && activityExpiry !== undefined && activityExpiry > Date.now());
    // A worker this app put to sleep for silence has no turn to hand back. Its open turn is one
    // the app already judged dead; a reloaded page adopting it counts as generating and refuses
    // the wake until the ten-minute stall closes it — past the wake's own three-minute deadline.
    // Measured 2026-09-26: worker-8's turn from 17:04 the day before, adopted on reopen, failed
    // one wake outright. A turn that really still runs shows Stop and is claimed afresh.
    const sleptWorker = agentInfoForOwnedConversation(id);
    const sleptOverTurn = sleptWorker?.role === 'worker' &&
      (sleptWorker.state === 'sleeping' || sleptWorker.state === 'waking') &&
      sleptWorker.sleptAt !== null && live.activeTurnStartedAt !== null && live.activeTurnStartedAt <= sleptWorker.sleptAt;
    const pendingStop = !superseded && summary?.conversationId === id && summary.activeTurnId === live.activeTurnId && stopRequestedFor(id, live.activeTurnId)
      ? commands.find(command => command.spec.type === 'stop' && command.spec.sessionId === live!.sessionId && command.spec.turnId === live!.activeTurnId) : undefined;
    if (!automaticCompactionAllowed(summary)) await cancelAutomaticResumesNow(live.sessionId);
    // Worker chats and user-blocked chats alike: neither may auto-compact — see goalBlockReason.
    const workerBlocked = goalFencedChat(id);
    const recordedQuestionId = live.activeTurnId && !sleptOverTurn ? summary?.timelineTurns?.[live.activeTurnId]?.questionId ?? null : null;
    const requestedSince = Number.isFinite(since) ? Math.max(0, since) : 0;
    // A page reload begins at cursor zero. Never turn that into a full JSONL parse/response:
    // large audited sessions used to freeze the Electron main process here for tens of
    // seconds. The browser stream is presentation state, so send a bounded newest window and
    // explicitly tell the page to replace its local projection when its cursor predates it.
    const { events, reset: resetActivity, resumeBoundary, openingUserMessage, resumeUserMessage } = await readActivityEvents(live.sessionId, requestedSince);
    // The first *visible* DOM row can be a later virtualized message. Project only an
    // opening corroborated by existing durable origin/receipt, never its position alone.
    let bootstrapMessageId: string | null = null;
    if (summary?.conversationId === id && summary.lastCommittedResumeHandoffId && resumeUserMessage?.messageId) {
      const token = continuationMarkerOf(resumeUserMessage.message.text)?.token;
      const receipt = token ? continuationByToken(token) : null;
      if (receipt?.state === 'committed' && receipt.sessionId === live.sessionId && receipt.to === id &&
          receipt.handoffId === summary.lastCommittedResumeHandoffId && receipt.destinationSend.state === 'sent' &&
          receipt.destinationSend.conversationId === id && receipt.destinationSend.messageId === resumeUserMessage.messageId) {
        bootstrapMessageId = resumeUserMessage.messageId;
      }
    } else if (summary?.conversationId === id && summary.origin?.kind === 'worker' && summary.origin.agentId && openingUserMessage?.messageId) {
      const original = openingUserMessage.message.text.trimStart();
      const authored = userPromptText(original) ?? original;
      // Decode page presentation before extracting its possibly escaped prompt frame.
      const asTyped = unescapeMarkdown(original);
      const authoredAsTyped = userPromptText(asTyped) ?? asTyped;
      const expected = bootstrapText({ type: 'worker', agent: summary.origin.agentId, task: summary.origin.task,
        model: null, reasoningEffort: null, runId: '' }, '');
      if (!openingUserMessage.message.truncated &&
          (authored === expected || authoredAsTyped === expected)) bootstrapMessageId = openingUserMessage.messageId;
    }
    // Where this conversation begins inside a session that has been compacted and resumed.
    //
    // The session keeps its identity across Compact & Resume, so its log carries chat A's rows
    // into chat B's feed. Every row that names a turn is placed by that turn and simply finds
    // none in B, but a browser-repair notice names no turn: the page sits it before the first
    // user message recorded after it, and in B that was the bootstrap — three "Reloaded chat"
    // rows for reloads B never had, stacked above its handoff (2026-09-02). The bootstrap is
    // the boundary, and it is durable: the app typed it with the RESUME marker at its head.
    // Repairs before the newest one belong to a chat that no longer exists on this feed. The
    // whole window is scanned, not only the events past the cursor, so a page resuming from a
    // cursor still knows a boundary it consumed earlier.
    const earlierChatRepair = (event: SessionEvent): boolean =>
      event.kind === 'progress' &&
      typeof event.progressId === 'string' &&
      event.progressId.startsWith('browser-repair:') &&
      (event.origin ?? event.seq) < resumeBoundary;
    // App-owned transcript feed. Presentation-only: raw tool I/O stays in the local
    // session store. This is the source the connected page will render chronologically.
    const stream = events.flatMap((event) => {
      if (earlierChatRepair(event)) return [];
      const base = { seq: event.seq, time: event.time, turnId: event.turnId ?? null, agent: event.agent ?? null,
        ...(event.turnOrigin !== undefined ? { turnOrigin: event.turnOrigin } : {}),
        ...(event.authoredAt !== undefined ? { authoredAt: event.authoredAt } : {}) };
      switch (event.kind) {
        case 'tool_call':
          return [{ ...base, seq: event.origin ?? event.seq, kind: 'tool_call', tool: event.call.tool, callId: event.call.callId,
            detailRevision: event.seq,
            process: event.call.process,
            requestId: event.call.requestId ?? null,
            attribution: event.call.attribution, outcome: event.call.outcome,
            ...(event.call.tool === 'agents' && event.call.outcome === 'ok' && event.call.endsActivity === true ? { endsActivity: true } : {}),
            displayOutcome: activityDisplayOutcome(event.call), durationMs: activityDurationMs(event.call),
            summary: toolCallSummary(event.call), changes: event.call.changes ?? [] }];
        case 'progress':
          // One caption, at the position it first appeared. `origin` is what makes that
          // work from a cursor: the page has usually already consumed the first record and
          // will never see it again, so the supersession has to carry the seq it replaces.
          // Keying the page's own store by that seq is then the whole of "updated in place".
          return [
            {
              ...base,
              seq: event.origin ?? event.seq,
              kind: 'progress',
              text: event.message.text,
              progressId: event.progressId ?? null
            }
          ];
        case 'page_tool':
          // Same supersession contract as `progress`, for the same reason: ChatGPT rewrites
          // an activity row's label as the step lands, and the page's store keys on the seq
          // of the first record so the rewrite updates that row instead of adding one.
          return [
            {
              ...base,
              seq: event.origin ?? event.seq,
              kind: 'page_tool',
              label: event.label,
              messageId: event.messageId
            }
          ];
        case 'assistant_message':
          return [
            {
              ...base,
              kind: 'assistant_message',
              text: event.message.text,
              renderedHtml: event.renderedHtml?.text ?? '',
              state: event.state ?? (event.final ? 'final' : 'streaming'),
              final: event.final,
              ...(event.retracted === true ? { retracted: true } : {}),
              messageId: event.messageId ?? null,
              providerMessageId: event.providerMessageId ?? null,
              origin: event.origin ?? event.seq
            }
          ];
        case 'agent_message':
          return [
            {
              ...base,
              kind: 'agent_message',
              from: event.from,
              to: event.to,
              text: event.message.text,
              delivery: event.delivery,
              messageId: event.messageId
            }
          ];
        case 'chat_error':
          return [{ ...base, kind: 'chat_error', text: event.message.text }];
        case 'turn_start':
          return [{ ...base, kind: 'turn_start' }];
        case 'turn_end':
          return [
            {
              ...base,
              kind: 'turn_end',
              outcome: event.outcome,
              detail: event.detail ?? ''
            }
          ];
        default:
          return [];
      }
    });
    // Stable page-authored boundaries for presentation reconciliation. The extension only
    // needs identity and order here, never the user's text: a visible assistant response is
    // exactly the response after one visible user message, even when our own local
    // turn_start/turn_end lifecycle was split by a reload or a transient terminal marker.
    // Keeping anchors separate from `stream` means they can participate in the join without
    // ever becoming synthetic transcript rows.
    const userAnchors = events.flatMap((event) =>
      event.kind === 'user_message' && event.messageId && !injectedUserMessage(event, summary?.timelineTurns)
        ? [
            {
              seq: event.origin ?? event.seq,
              time: event.time,
              messageId: event.messageId
            }
          ]
        : []
    );

    // Legacy tool-only view, kept only while the old native-row relabeller is still a
    // fallback. It is derived from the same stream cursor and contains no raw args/result.
    const nextSince = events.reduce((next, event) => Math.max(next, event.seq + 1), requestedSince);

    const entries = events.flatMap((event) =>
      event.kind === 'tool_call'
        ? [
            {
              seq: event.origin ?? event.seq,
              time: event.time,
              tool: event.call.tool,
              callId: event.call.callId,
              detailRevision: event.seq,
              // The extension matches its DOM blocks against this, and refuses to
              // relabel anything when it is missing.
              turnId: event.turnId ?? null,
              // ChatGPT's own id for the connector request this call answered, from the
              // `x-request-id` it sent. `turnId` is a `data-turn-id`, which is minted per
              // page load — the same turn is `g-…` while it streams and `request-WEB:…`
              // after a refresh — so it cannot survive a reload, and without this the
              // relabeller had nothing durable left to match a reloaded transcript on.
              requestId: event.call.requestId ?? null,
              attribution: event.call.attribution,
              outcome: event.call.outcome,
              displayOutcome: activityDisplayOutcome(event.call),
              durationMs: activityDurationMs(event.call),
              summary: toolCallSummary(event.call),
              changes: event.call.changes ?? [],
              // Raw arguments stay in the local session store; browser rendering needs only the summary.


              agent: event.agent ?? null
            }
          ]
        : []
    );
    return json(
      res,
      200,
      {
        sessionId: live.sessionId,
        generating: hasActivityDeadline ? activityCurrent && live.generating : live.generating,
        // What the *currently attached* chat is carrying, not what the local session has
        // accumulated over its whole life. A session that has been compacted keeps its
        // history and its identity across the move, so a meter reading the lifetime figure
        // would come back full the moment the replacement chat opened and compact it again.
        tokens: summary?.contextTokens ?? 0,
        // What the composer's meter fills against. Sent from here rather than worked out in the
        // page so that the bar someone is watching and the threshold that acts are the same
        // number. The trigger itself is the app's — see considerAutomaticCompaction — and the
        // page learns of it through `job`, which it resumes.
        // Automatic compaction is a prime/solo-chat policy only. A worker keeps the same
        // conversation until it stops; crossing 400k changes future revive eligibility, not
        // its conversation identity. Reporting auto=false here keeps the page's switch honest.
        // Worker identity is the conversation itself: Compact & Resume deliberately creates a
        // different conversation, while the continuation transaction only knows how to move a
        // run's prime binding, so a worker that compacted would be stranded in B while the
        // broker still authorised A.
        context: contextView(!workerBlocked && !superseded && automaticCompactionAllowed(summary)),
        // "Follow new output" applies to the ChatGPT page too; the page owns the scrolling.
        followOutput: getConfig().ui.followOutput !== false,
        mentionCore: getConfig().ui.mentionCore !== false,
        mentionPlugins: getConfig().ui.mentionPlugins === true,
        // This chat was opened by the app, so its first user message is not the user's —
        // it is the handoff brief or the worker bootstrap this app typed. The page uses
        // it to fold that message away. Read off the session record rather than remembered
        // in the tab, so it still holds after a reload, days later.
        // Session origin survives A -> B. The atomic rebind records which handoff
        // became this current chat; a desktop-origin session can therefore be resumed.
        bootstrap: summary?.conversationId === id && summary.lastCommittedResumeHandoffId
          ? 'resume' : summary?.origin?.kind ?? null,
        // Which worker this chat is, for the page's fold of the bootstrap. From the durable
        // origin, so a reloaded worker tab — which no longer holds its command — still knows.
        bootstrapAgent: summary?.origin?.kind === 'worker' ? summary.origin.agentId ?? null : null,
        bootstrapMessageId,
        entries,
        stream,
        userAnchors,
        resetActivity,
        truncatedFrom: resetActivity && events.length ? events.reduce((first, event) => Math.min(first, event.seq), Number.MAX_SAFE_INTEGER) : null,
        nextSince,
        // How this chat's own Compact & Resume is going, so the page can say what is
        // happening instead of spinning.
        job: resumeJobFor(live.sessionId),
        // An answer to ChatGPT's approval card the person gave in the app (approval-wait.ts).
        ...approvalReply(),
        // The goal loop: whether it is on, whether it *can* be on, and whatever draft this
        // chat currently has in flight. The draft's text grows on this feed, which is what
        // the panel above the composer streams — there is no second connection to hold open.
        goal: await goalView(),
        // Whether the page may press ChatGPT's Retry on a history that could not load (#2076).
        ...await historyRetryView(live.conversationId, live.sessionId),
        // Local calls still executing for *this chat*. ChatGPT-native compaction waits for
        // this to reach zero after interrupting the turn, so the handoff is written about a
        // settled machine rather than one mid-edit. Recorder-only attribution settling is
        // intentionally separate below: once the handler/result have returned, waiting up to
        // REQUEST_ID_GRACE_MS to file its history cannot change the workspace and must not add
        // a cross-chat 15-second tax to the machine-settle barrier.
        pendingTools: runningToolCalls(live.conversationId),
        // Results this app has fully sent to ChatGPT in the open turn, at least SENT_RESULT_GRACE_MS ago.
        // ChatGPT's page no longer sees a running turn's results, so the compaction barrier falls
        // back to this when the page can see none at all (#1643 follow-up).
        ...(live.activeTurnId && live.activeTurnStartedAt !== null
          ? { sentResults: sentResults(live.conversationId, live.activeTurnStartedAt, SENT_RESULT_GRACE_MS) } : {}),
        progress: conversationProgress(live.conversationId),
        // Diagnostic only. A finished unattributed call is still being placed into durable
        // history; unknown ownership is conservatively projected onto every chat until that
        // attribution finishes, but this number never gates the compaction prompt.
        settlingTools: settlingToolCalls(live.conversationId),
        // The generation this chat currently has open, if it has one. A content script that
        // has just been reloaded into a turn already in flight adopts this instead of
        // minting a second id for the same run. See liveConversations().
        activeTurnId: sleptOverTurn || (hasActivityDeadline && !activityCurrent && !pendingStop) ? null : live.activeTurnId ?? null,
        // Durable answer identity survives a quiet deadline and app/extension restart.
        // Boot adoption must not mint a replacement turn merely because liveness expired.
        recordedTurnId: sleptOverTurn ? null : live.activeTurnId ?? null,
        recordedQuestionId: recordedQuestionId,
        // The recorded question is its conversation's first (ChatGPT's own parent "root"). A chat's
        // first exchange can run without showing it, and this is what proves which question it is.
        ...(recordedQuestionId && await questionIsFirst(live.sessionId, recordedQuestionId, live.conversationId)
          ? { recordedQuestionFirst: true } : {}),
        // The question whose turn this app has already ended, while nothing is running. See
        // settledQuestionOf(): a reloaded page must not reopen it as a turn nobody recorded.
        settledQuestionId: live.activeTurnId ? null : settledQuestionOf(summary?.timelineTurns),
        ...(pendingStop?.spec.type === 'stop' ? { stopTurn: { turnId: pendingStop.spec.turnId, userMessageId: pendingStop.spec.userMessageId ?? null } } : {}),
        // A revival names an existing worker conversation. The extension, which alone can
        // inspect Chrome's real tab set, routes it to that tab before it considers opening one.
        // Returning the same inert id here makes a live page the fast path; /status remains the
        // service-worker/restart path. Redeem is still the exclusive ownership boundary.
        revival: opensWork ? pendingBrowserRevival() : null,
        revivals: opensWork ? pendingBrowserRevivals() : [],
        // Recovery only. A placement is normally collected by the `/compact` reply that
        // produced it; this is where it is still found if that reply never reached the page —
        // a navigation, a dropped socket — so a lost response becomes a correctly placed tab
        // rather than an OS open in whichever window happened to have focus. Same one-shot:
        // whoever collects it first is the one that opens it.
        placement: opensWork ? pendingBrowserPlacement(id) : null,
        // Browser recovery is delivered by /status, whose service-worker caller can scan every
        // actual ChatGPT tab immediately before deciding exact reload vs exact open. Keeping it
        // out of this document-local feed also lets a dead content script be recovered.
        ...(retiredWorker ? { retiredWorker } : {})
      },
      origin
    );
  }

  /**
   * Compact & Resume, all of it, in one route.
   *
   * Four shapes, because it is one button with one transaction behind it:
   *
   *   ticket  — `{conversationId, ticket:true, automatic}`: durably open the transaction
   *             before any fallible page barrier, without handing out the prompt yet.
   *   open    — `{conversationId}`: start the continuation and hand back the prompt the page
   *             injects, plus the token every later step quotes.
   *   capture — `{conversationId, token, summary}`: the page watched the compaction turn
   *             finish and is handing over the final assistant answer for *that* generation.
   *             That text is the brief; there is no tool call to make and nothing to save.
   *   cancel  — `{conversationId, cancel: true}`: give up, and stay in this chat.
   *
   * Nothing here opens a chat on its own. The replacement is queued only once a brief
   * exists, which is the whole of "an interrupted or empty compaction leaves you where you
   * were".
   */
  if (route === '/compact' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    const checkpointToken = typeof body['token'] === 'string' ? body['token'] : '';
    const checkpoint = continuationByToken(checkpointToken);
    // Auto Off prevents new automatic compaction work, not the delivery of a
    // hard-limit recovery whose local handoff already owns the continuation.
    if (checkpoint?.automatic && checkpoint.handoffReason !== 'maximum length recovery' &&
        (body['sourceAttempt'] === true || body['sourceDispatch'] === true || body['destinationAttempt'] === true || body['destinationDispatch'] === true) &&
        !automaticCompactionAllowed(await getSession(checkpoint.sessionId))) {
      await cancelAutomaticResumesNow(checkpoint.sessionId);
      return json(res, 409, { error: 'automatic_compaction_disabled' }, origin);
    }
    // ChatGPT has not assigned the replacement conversation yet. Its irreversible Send fence
    // is therefore token-addressed; the exact conversation is learned later from the marked
    // server-authored message.
    const destinationCommand = commands.find(command => command.id === body['commandId'] &&
      command.spec.type === 'resume' && command.spec.token === checkpointToken);
    const destinationTransition = async (transition: () => Promise<boolean>): Promise<boolean> => {
      if (!destinationCommand) return false;
      return writeCommandTransition(destinationCommand, async () => {
        if (!commands.includes(destinationCommand) || !destinationCommand.owner || destinationCommand.owner !== body['client'] ||
            !continuationClaimedBy(checkpointToken, destinationCommand.id)) return false;
        return transition();
      });
    };
    if (body['destinationAttempt'] === true) {
      let result: Awaited<ReturnType<typeof beginContinuationDestinationSendNow>> = null;
      await destinationTransition(async () => { result = await beginContinuationDestinationSendNow(checkpointToken); return !!result; });
      const accepted = result as Awaited<ReturnType<typeof beginContinuationDestinationSendNow>>;
      return accepted
        ? json(
            res,
            200,
            { allowed: accepted.allowed, destinationSend: accepted.checkpoint },
            origin
          )
        : json(res, 409, { error: 'destination_send_not_available' }, origin);
    }
    if (body['destinationDispatch'] === true) {
      const armed = await destinationTransition(() => dispatchContinuationDestinationSendNow(checkpointToken));
      return json(
        res,
        armed ? 200 : 409,
        armed ? { armed: true } : { error: 'destination_send_reclaimed' },
        origin
      );
    }
    if (body['destinationLost'] === true) {
      // The page armed the click and then proved the brief never left it. The lease belongs to
      // that page and is retired with it, and the same brief is offered to a fresh chat at once —
      // not after the quarter-hour the lease was measured for, and for a manual Compact & Resume
      // as much as an automatic one: the ticket exists to land the brief, and Cancel is there
      // for a user who meant the Escape.
      const released = await destinationTransition(() => releaseContinuationDestinationSendNow(checkpointToken));
      if (released) {
        const entry = continuationByToken(checkpointToken);
        for (const command of commands.filter(
          (candidate) => candidate.spec.type === 'resume' && candidate.spec.token === checkpointToken
        )) {
          retire(command, 'the page lost the brief before Send; nothing was sent');
        }
        if (entry) {
          queueResumeCommand(entry.sessionId, checkpointToken);
          void deliver();
        }
        logInfo(
          `bridge: the brief for ${entry?.sessionId ?? checkpointToken.slice(0, 8)} was lost before Send — offering it to a fresh chat`
        );
      }
      return json(
        res,
        released ? 200 : 409,
        released ? { released: true } : { error: 'destination_send_not_releasable' },
        origin
      );
    }
    const id = conversationId(body['conversationId']);
    if (!id) return json(res, 400, { error: 'bad_conversation_id' }, origin);
    if (body['sourceLost'] === true) {
      const entry = continuationByToken(checkpointToken);
      if (!entry || entry.from !== id) return json(res, 409, { error: 'no_such_continuation' }, origin);
      let aborted = false;
      try {
        const sourceError = typeof body['sourceError'] === 'string' ? body['sourceError'].trim().slice(0, 500) : '';
        aborted = await abortContinuationSourceBeforeSendNow(checkpointToken, sourceError || 'handoff_never_sent');
      } catch (err) {
        logWarn(
          `bridge: could not durably abandon the unsent source handoff for ${entry.sessionId} — ${err instanceof Error ? err.message : String(err)}`
        );
        return json(
          res,
          503,
          { error: 'source_abort_not_durable', retryable: true, sessionId: entry.sessionId, job: resumeJobFor(entry.sessionId) },
          origin
        );
      }
      if (!aborted) return json(res, 409, { error: 'source_send_not_releasable' }, origin);
      compactionWatch.delete(id);
      if (repairsInFlight.get(id)?.reason === 'compaction') repairsInFlight.delete(id);
      changed();
      return json(res, 200, { aborted: true, sessionId: entry.sessionId, job: resumeJobFor(entry.sessionId) }, origin);
    }
    // An automatic attempt the source page stopped before asking: the ticket stays for a later
    // pickup, and the page's reason is logged and shown until that pickup lets it try again.
    if (body['sourceDeferred'] === true) {
      const entry = continuationByToken(checkpointToken);
      if (!entry || entry.from !== id) return json(res, 409, { error: 'no_such_continuation' }, origin);
      if (!entry.automatic || entry.state !== 'awaiting-summary' || !sendUnattempted(entry.sourceSend)) {
        return json(res, 409, { error: 'source_send_not_deferrable' }, origin);
      }
      const reason = typeof body['sourceError'] === 'string' ? body['sourceError'].trim().slice(0, 500) : '';
      compactionDeferrals.set(entry.token, reason);
      const code = body['sourceErrorCode'];
      if (code === 'results-unconfirmed' || code === 'results-wait-changed') {
        const misses = compactionReceiptMisses.get(entry.token) ?? { unconfirmed: 0, changed: 0 };
        compactionReceiptMisses.set(entry.token, code === 'results-unconfirmed'
          ? { ...misses, unconfirmed: misses.unconfirmed + 1 } : { ...misses, changed: misses.changed + 1 });
        if (compactionReceiptMisses.size > 200) compactionReceiptMisses.delete(compactionReceiptMisses.keys().next().value!);
      }
      logInfo(`bridge: compaction ticket ${entry.token.slice(0, 8)} for ${id} — the page could not ask for the handoff yet: ${reason || 'no reason given'}`);
      changed();
      return json(res, 200, { deferred: true, job: resumeJobFor(entry.sessionId) }, origin);
    }
    // The last durable write before the click, quoting the claim handed out above. A false
    // answer means this document was reclaimed while it was composing and must submit nothing.
    if (body['sourceDispatch'] === true) {
      const entry = continuationByToken(checkpointToken);
      if (!entry || entry.from !== id) return json(res, 409, { error: 'no_such_continuation' }, origin);
      const before = typeof body['before'] === 'string' ? body['before'] : null;
      const armed = await dispatchContinuationSourceSendNow(checkpointToken, before);
      return json(res, armed ? 200 : 409, armed ? { armed: true } : { error: 'source_send_reclaimed' }, origin);
    }
    // A later document's proof that the armed click never reached ChatGPT: it still shows, as
    // the newest user message, the one that was newest before the click.
    if (body['sourceUndelivered'] === true) {
      const entry = continuationByToken(checkpointToken);
      if (!entry || entry.from !== id) return json(res, 409, { error: 'no_such_continuation' }, origin);
      const newest = typeof body['newestUserMessage'] === 'string' ? body['newestUserMessage'] : null;
      const since = typeof body['documentSince'] === 'number' ? body['documentSince'] : 0;
      const released = await releaseUndeliveredSourceDispatchNow(checkpointToken, newest, since);
      if (!released) return json(res, 409, { error: 'source_send_not_releasable' }, origin);
      logInfo(`bridge: the handoff click for ${entry.sessionId} never reached ChatGPT; it may be sent once more`);
      changed();
      return json(res, 200, { released: true, sourceSend: released, job: resumeJobFor(entry.sessionId) }, origin);
    }
    if (body['sourceAttempt'] === true) {
      const entry = continuationByToken(checkpointToken);
      if (!entry || entry.from !== id) return json(res, 409, { error: 'no_such_continuation' }, origin);
      const result = await beginContinuationSourceSendNow(checkpointToken,
        Object.hasOwn(body, 'project') ? normalizeProjectId(body['project']) : undefined);
      return result
        ? json(
            res,
            200,
            { allowed: result.allowed, sourceSend: result.checkpoint },
            origin
          )
        : json(res, 409, { error: 'source_send_not_available' }, origin);
    }
    if (typeof body['sourceMessageId'] === 'string') {
      const entry = continuationByToken(checkpointToken);
      if (!entry || entry.from !== id) return json(res, 409, { error: 'no_such_continuation' }, origin);
      const anchor = body['sourceMessageId'].slice(0, 200);
      const bound = await bindContinuationSourceMessageNow(checkpointToken, anchor,
        typeof body['sourceProgress'] === 'number' ? body['sourceProgress'] : undefined);
      if (!bound) return json(res, 409, { error: 'source_message_conflict' }, origin);
      // With the authored anchor durable, the recorder's bounded response to it is the capture
      // authority (#787): ChatGPT may remount a long answer under another assistant id, so the
      // page's mounted Fiber shape can miss a brief the recorder already holds complete.
      const captured = await captureRecordedBrief(id, checkpointToken, anchor, opensNewWork(req, '/compact', id));
      return captured
        ? json(res, captured.status, { ...captured.body, bound: true }, origin)
        : json(res, 200, { bound: true, job: resumeJobFor(entry.sessionId) }, origin);
    }
    if (typeof body['destinationMessageId'] === 'string') {
      const entry = continuationByToken(checkpointToken);
      if (!entry) {
        noticeMarkedReplacement(id, checkpointToken, 'unknown continuation');
        return json(res, 409, { error: 'no_such_continuation' }, origin);
      }
      const bound = await bindContinuationDestinationMessageNow(
        checkpointToken,
        id,
        body['destinationMessageId'].slice(0, 200)
      );
      if (!bound) {
        noticeMarkedReplacement(id, checkpointToken, 'destination message conflict');
        return json(res, 409, { error: 'destination_message_conflict' }, origin);
      }
      const result = await commitContinuationResult(checkpointToken, id);
      if (result.status === 'retryable') {
        noticeMarkedReplacement(id, checkpointToken, 'commit pending after a retryable failure');
        return json(res, 503, { error: 'resume_commit_retryable', retryable: true }, origin);
      }
      if (result.status === 'rejected') {
        noticeMarkedReplacement(id, checkpointToken, 'commit rejected');
        if (await abortRejectedResume(checkpointToken, result.reason)) {
          const refused = commands.find(
            (candidate) => candidate.spec.type === 'resume' && candidate.spec.token === checkpointToken
          );
          if (refused) retire(refused, 'the session layer refused the marked replacement message');
        }
        return json(res, 409, { error: 'resume_commit_rejected', message: result.reason }, origin);
      }
      const command = commands.find(
        (candidate) => candidate.spec.type === 'resume' && candidate.spec.token === checkpointToken
      );
      if (command) retire(command, 'the marked replacement message committed the continuation');
      if (result.status === 'committed') armResumedChat(entry.sessionId, result.conversationId);
      noticeMarkedReplacement(id, checkpointToken, 'committed');
      return json(
        res,
        200,
        {
          committed: true,
          conversationId: result.conversationId,
          commandId: command?.id ?? null
        },
        origin
      );
    }
    if (goalWorkerChat(id)) {
      return json(
        res,
        409,
        {
          error: 'worker_compaction_disabled',
          message: 'Worker chats stay in their existing conversation so the prime can revive them safely.'
        },
        origin
      );
    }
    // A blocked chat is stopped, and Compact & Resume would start it again: the replacement
    // chat is a new conversation the block does not cover, opened on a brief this app typed.
    if (isChatBlocked(id)) {
      return json(
        res,
        409,
        {
          error: 'chat_blocked',
          message: 'This chat is blocked in the app. Release it there before compacting or resuming it.'
        },
        origin
      );
    }
    const live = liveConversations().find((entry) => entry.conversationId === id);
    const known = live ? null : await findSessionByConversation(id, { requireUnique: true });
    const sessionId = live?.sessionId ?? known?.id ?? null;
    if (!sessionId) {
      return json(
        res,
        409,
        {
          error: 'session_not_recorded',
          message: 'This chat has no recorded local session to compact.'
        },
        origin
      );
    }

    if (body['cancel'] === true) {
      let cancelled = false;
      try {
        cancelled = await cancelExplicitCompactionNow(sessionId, id);
      } catch (err) {
        logWarn(`bridge: could not durably cancel Compact & Resume for ${sessionId} — ${err instanceof Error ? err.message : String(err)}`);
        return json(res, 503, { error: 'resume_cancel_not_durable', retryable: true, sessionId }, origin);
      }
      if (!cancelled) return json(res, 409, { error: 'resume_cancel_too_late',
        message: 'This compaction has already moved or its replacement message was confirmed. Refresh the chat before trying again.',
        sessionId, job: resumeJobFor(sessionId) }, origin);
      return json(res, 200, { cancelled, sessionId, job: resumeJobFor(sessionId) }, origin);
    }

    const autoAllowed = automaticCompactionAllowed(await getSession(sessionId));
    if (!autoAllowed) {
      const pending = continuationForSession(sessionId);
      await cancelAutomaticResumesNow(sessionId);
      if (body['automatic'] === true || (pending?.automatic && body['ticket'] !== true)) {
        return json(res, 409, { error: 'automatic_compaction_disabled', sessionId }, origin);
      }
    }

    // File the ticket before the browser interrupts or settles anything. This endpoint does
    // not hand out the prompt: a page that dies after this durable 202 leaves work to collect,
    // while a page that survives must still pass the existing stop/tool barrier below and ask
    // again. Automatic tickets also obey the current model and Infinite Astra policy.
    if (body['ticket'] === true) {
      let ticket: Awaited<ReturnType<typeof fileCompactionTicket>>;
      try {
        ticket = await fileCompactionTicket(sessionId, id, body['automatic'] === true);
      } catch (err) {
        if (err instanceof Error && err.message === 'automatic_compaction_cooldown') {
          return json(res, 409, { error: 'automatic_compaction_cooldown', sessionId, job: resumeJobFor(sessionId) }, origin);
        }
        logWarn(`bridge: could not durably file Compact & Resume for ${sessionId} — ${err instanceof Error ? err.message : String(err)}`);
        return json(res, 503, { error: 'continuation_not_durable', retryable: true, sessionId }, origin);
      }
      const { opened, started } = ticket;
      // A new attempt on the open ticket: the page is asking again, so its last reason is gone (#1643).
      if (compactionDeferrals.delete(opened.token)) changed();
      const misses = compactionReceiptMisses.get(opened.token);
      const waiveReceipt = body['automatic'] === true && opened.automatic && compactionReceiptWaived(misses);
      if (waiveReceipt) logInfo(`bridge: compaction ticket ${opened.token.slice(0, 8)} for ${id} — asking for the handoff without ChatGPT's receipt for the latest tool results: ${misses!.unconfirmed} earlier attempt(s) waited it out and ${misses!.changed} were cut short`);
      return json(
        res,
        202,
        {
          started,
          filed: true,
          sessionId,
          token: opened.token,
          sourceSend: opened.sourceSend,
          prompt: null,
          ...(waiveReceipt ? { waiveReceipt: true } : {}),
          job: resumeJobFor(sessionId)
        },
        origin
      );
    }

    // The page's capture, from its exact Fiber terminal. It says which output belongs to the
    // compaction turn by quoting the token it was given when that turn was marked; binding the
    // sent anchor may already have captured from the recorder (captureRecordedBrief). A brief
    // for a continuation that has moved on is answered with what is already stored rather than
    // written again — see attachSummary.
    if (typeof body['summary'] === 'string') {
      const token = typeof body['token'] === 'string' ? body['token'] : '';
      const entry = continuationByToken(token);
      if (!entry || entry.sessionId !== sessionId) return json(res, 409, { error: 'no_such_continuation' }, origin);
      const captured = await captureCompactionBrief(id, entry, body['summary'], known, opensNewWork(req, '/compact', id));
      return json(res, captured.status, captured.body, origin);
    }

    // The same press arriving again is the same transaction. The prompt remains available
    // while the fence is still on one of its two pre-submission states — neither of which any
    // page can have sent under, because both are written before the composer is submitted.
    // Once a page has armed the click, every document reconciles ChatGPT's unique marker
    // instead and no page is allowed to submit it again.
    if (await conversationWasSuperseded(id)) {
      return json(res, 409, { error: 'conversation_superseded' }, origin);
    }
    const already = continuationForSession(sessionId);
    if (already) {
      const prompt =
        already.state === 'awaiting-summary' && sendUnattempted(already.sourceSend)
          ? nativeHandoffPrompt(
              already.token,
              getConfig().goal.includeToolCalls === true,
              getConfig().compaction.handoffPrompt ?? DEFAULT_HANDOFF_PROMPT,
              getConfig().compaction.handoffLength
            )
          : null;
      return json(
        res,
        prompt ? 202 : 200,
        {
          started: false,
          sessionId,
          token: already.token,
          sourceSend: already.sourceSend,
          prompt,
          job: resumeJobFor(sessionId)
        },
        origin
      );
    }

    let opened;
    try {
      opened = await openContinuationNow(sessionId, id, false);
    } catch (err) {
      logWarn(`bridge: could not durably open Compact & Resume for ${sessionId} — ${err instanceof Error ? err.message : String(err)}`);
      return json(res, 503, { error: 'continuation_not_durable', retryable: true, sessionId }, origin);
    }
    // Remembered from the press, not from the queued chat: a transaction that fails before
    // anything is queued still has to be reportable, or the page polls a button that says
    // nothing about the compaction it just watched fail.
    rememberToken(sessionId, opened.token);
    changed();
    logInfo(`bridge: browser started Compact & Resume for ${sessionId} (${opened.token.slice(0, 8)})`);
    return json(
      res,
      202,
      {
        started: true,
        sessionId,
        token: opened.token,
        sourceSend: opened.sourceSend,
        // The prompt the page injects as the compaction turn. Its answer is the brief.
        prompt: nativeHandoffPrompt(
          opened.token,
          getConfig().goal.includeToolCalls === true,
          getConfig().compaction.handoffPrompt ?? DEFAULT_HANDOFF_PROMPT,
          getConfig().compaction.handoffLength
        ),
        job: resumeJobFor(sessionId)
      },
      origin
    );
  }

  /**
   * The goal loop, from the page's side.
   *
   *   draft — `{conversationId, turnId}`: ChatGPT finished that generation and the page has
   *           satisfied itself that it really finished. Start the one draft for it, or hand
   *           back the one that is already running. The answer is polled off `/activity`.
   *   ack   — `{conversationId, token}`: the page has typed it, or has given up on typing it.
   *           Either way the draft is spent and can never be typed again.
   *
   * The turn id is the identity, and it is the page's own generation id — not a message id,
   * not a timestamp. That is what makes a retried POST, a second observer or a reloaded tab
   * the same draft rather than a second message into somebody's conversation.
   */
  if (route === '/goal/draft' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return goalJson(res, 400, { error: 'bad_request' }, origin);
    }
    const id = conversationId(body['conversationId']);
    const turnId = typeof body['turnId'] === 'string' ? body['turnId'].slice(0, 200) : '';
    const terminalRequired = body['terminalRequired'] === true;
    // The page asking is the pickup the owed-reply watchdog is waiting for, whatever the
    // provider then says. On 2026-09-02 OpenRouter answered ten drafts in a row with 429 and the
    // page retried every fifteen seconds, alive the whole time; the watchdog only saw a reply
    // still owed after two minutes and reloaded the chat twice for a page that was never dead.
    // A reload cannot fix a rate limit, so each request pushes the reload out instead.
    if (id && body['nativeBusy'] !== true) notePickupActivity(id);
    const clientId = typeof body['clientId'] === 'string' ? body['clientId'].slice(0, 100) : '';
    if (!id) return goalJson(res, 400, { error: 'bad_conversation_id' }, origin);
    if (!turnId) return goalJson(res, 400, { error: 'bad_turn_id' }, origin);
    const astraSession = await findSessionByConversation(id, { requireUnique: true });
    if (astraSession && await astraFinishOnly(astraSession.id, id)) return goalJson(res, 409, { error: 'astra_finish_only', retryable: false }, origin);
    if (turnId.startsWith('g-silence-') && goalPendingReplyFor(id)?.turnId !== turnId) {
      return goalJson(res, 409, { error: 'goal_reply_not_pending', retryable: false }, origin);
    }
    if ((turnId.startsWith('g-silence-') && !await silenceContinuationAllowed(id)) || await suppressProSilence(id)) {
      return goalJson(res, 409, { error: 'goal_final_not_confirmed', retryable: false }, origin);
    }
    if (await conversationWasSuperseded(id)) {
      return goalJson(res, 409, { error: 'conversation_superseded' }, origin);
    }
    if (
      terminalRequired &&
      goalPendingReplyFor(id)?.turnId !== turnId &&
      goalViewFor(id, clientId)?.turnId !== turnId
    ) {
      return goalJson(res, 409, { error: 'goal_reply_not_pending', retryable: true }, origin);
    }
    // Checked here as well as in the page, because the page's copy of the setting is a poll
    // old and this is the request that spends somebody's OpenRouter credit.
    if (!goalActiveFor(id)) return goalJson(res, 409, { error: 'goal_disabled' }, origin);
    if (!(await goalKeyPresent(goalModeFor(id)))) return goalJson(res, 409, { error: 'no_api_key' }, origin);
    const live = liveConversations().find((entry) => entry.conversationId === id);
    const known = live ? null : await findSessionByConversation(id, { requireUnique: true });
    const sessionId = live?.sessionId ?? known?.id ?? null;
    if (!sessionId) {
      return json(
        res,
        409,
        { error: 'session_not_recorded', message: 'This chat has no recorded local session to continue from.' },
        origin
      );
    }
    if (await goalInputPriority(id, sessionId, turnId))
      return goalJson(res, 409, { error: 'user_input_pending', retryable: true }, origin);
    if (body['nativeBusy'] === true) {
      const pro = await extendedSilenceWindowFor(id, sessionId);
      const pending = goalPendingReplyFor(id);
      const final = await readCompletedFinal(sessionId, id, turnId);
      const current = () => goalPendingReplyFor(id)?.replyId === pending?.replyId &&
        goalPendingReplyFor(id)?.acceptedAt === pending?.acceptedAt && goalActiveFor(id) &&
        !isChatBlocked(id) && !stopRequestedFor(id) && runningToolCalls(id) === 0 && !continuationForSession(sessionId);
      if (!pending || pending.turnId !== turnId || !final || !await loopReplyHasAuthority(sessionId, id, turnId) || !current())
        return goalJson(res, 409, { error: 'goal_final_not_confirmed', retryable: false }, origin);
      if (!pending.listenUntil) {
        await deferSilenceGoalReplyNow(id, turnId, Date.now() + recoveryBusyMs(pro));
        changed();
      }
      const stop = current() && await claimGoalRecoveryStopNow(id, pending.replyId, pending.acceptedAt) &&
        !!await readCompletedFinal(sessionId, id, turnId) && current();
      return goalJson(res, 200, { recovery: { stop, listenUntil: goalPendingReplyFor(id)?.listenUntil } }, origin);
    }
    if (await chatStillWorking(id, turnId, sessionId)) {
      // An unfinished turn belongs to Continue. Only canonical completion files
      // an automatic Goal/Loop obligation; a page request cannot invent one.
      return json(
        res,
        409,
        { error: 'chat_still_working', retryable: true, message: 'This chat is still working on its answer; the app will draft once it has finished.' },
        origin
      );
    }
    let draft;
    try {
      // Reserve the browser owner synchronously, but do not let provider work begin until the
      // matching obligation below is crash-durable. This preserves the existing duplicate-tab
      // fence without leaving a failure window between OpenRouter and the state file.
      draft = startGoalDraft({
        sessionId,
        conversationId: id,
        turnId,
        clientId,
        deferStart: true
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'goal_owned_elsewhere') {
        return json(
          res,
          409,
          {
            error: 'goal_owned_elsewhere',
            message: 'Another tab is already handling Goal Mode for this chat.'
          },
          origin
        );
      }
      throw err;
    }
    // The page has crossed the semantic boundary: this exact completed ChatGPT turn is owed
    // one Goal decision. Its local id is provisional until the recorder delivers the stable
    // assistant id; a 429, app restart or page reload may discard an attempt, never this row.
    try {
      await acceptGoalReplyNow({
        conversationId: id,
        sessionId,
        replyId: `turn:${turnId}`.slice(0, 200),
        turnId,
        eventSeq: 0,
        blocked: false
      });
    } catch (err) {
      discardPreparedGoalDraft(id, draft.token);
      logWarn(`bridge: Goal turn ${turnId} for ${id} is not durable yet — ${err instanceof Error ? err.message : String(err)}`);
      return goalJson(res, 503, { error: 'goal_reply_not_durable', retryable: true }, origin);
    }
    if (await goalInputPriority(id, sessionId, turnId)) {
      discardPreparedGoalDraft(id, draft.token);
      return goalJson(res, 409, { error: 'user_input_pending', retryable: true }, origin);
    }
    const pendingBeforeAuthority = goalPendingReplyFor(id);
    if (pendingBeforeAuthority && pendingBeforeAuthority.turnId !== turnId) {
      discardPreparedGoalDraft(id, draft.token);
      return goalJson(res, 409, { error: 'goal_reply_not_pending', retryable: false }, origin);
    }
    const hasAuthority = await loopReplyHasAuthority(sessionId, id, turnId);
    const pendingAfterAuthority = goalPendingReplyFor(id);
    if (pendingAfterAuthority?.turnId !== pendingBeforeAuthority?.turnId ||
        pendingAfterAuthority?.replyId !== pendingBeforeAuthority?.replyId ||
        pendingAfterAuthority?.acceptedAt !== pendingBeforeAuthority?.acceptedAt) {
      discardPreparedGoalDraft(id, draft.token);
      return goalJson(res, 409, { error: 'goal_reply_not_pending', retryable: false }, origin);
    }
    // A no-MCP automatic row is deliberately handled, so absence alone must not
    // replace its useful refusal with the generic pending-reply error.
    if (!hasAuthority) {
      discardPreparedGoalDraft(id, draft.token);
      return goalJson(res, 409, { error: 'loop_mcp_call_missing', retryable: false }, origin);
    }
    if (pendingAfterAuthority?.turnId !== turnId) {
      discardPreparedGoalDraft(id, draft.token);
      return goalJson(res, 409, { error: 'goal_reply_not_pending', retryable: false }, origin);
    }
    // Chats working at once (#1694): the next automatic step waits its turn; the page keeps the
    // turn and asks again, and the helper is not asked meanwhile. The chat's own running turn takes
    // no new slot. Asked last, right before the draft starts, so a request refused for any other
    // reason never holds a slot (CodeRabbit on #2051).
    const slot = automaticSendRefusal(`goal:${id}`, id);
    if (slot) {
      discardPreparedGoalDraft(id, draft.token);
      const paused = slot.startsWith('ChatGPT asked to slow down');
      const before = goalSlotWaits.get(id);
      if (!before || before.paused !== paused) logInfo(`goal: ${id}'s next step waits: ${slot}`);
      goalSlotWaits.set(id, { at: Date.now(), paused });
      return goalJson(res, 409, { error: 'chats_at_once', retryable: true, message: slot }, origin);
    }
    if (goalSlotWaits.delete(id)) logInfo(`goal: ${id}'s next step has a free slot`);
    beginGoalDraft(id, draft.token);
    return goalJson(res, 200, { goal: draft, sessionId }, origin);
  }

  if (route === '/goal/ack' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return goalJson(res, 400, { error: 'bad_request' }, origin);
    }
    const id = conversationId(body['conversationId']);
    if (!id) return goalJson(res, 400, { error: 'bad_conversation_id' }, origin);
    const token = typeof body['token'] === 'string' ? body['token'] : '';
    const clientId = typeof body['clientId'] === 'string' ? body['clientId'].slice(0, 100) : '';
    try {
      if (body['nativeBusy'] === true) {
        const draft = goalViewFor(id, clientId);
        if (!draft || draft.token !== token || draft.stage !== 'ready') return goalJson(res, 200, { acknowledged: false, deferred: false }, origin);
        const session = await findSessionByConversation(id, { requireUnique: true });
        const selection = session?.selectedModel;
        const pro = (selection?.conversationId === id && isProModel(selection.model, selection.reasoningEffort)) || await extendedSilenceWindowFor(id);
        const deferred = await deferSilenceGoalReplyNow(id, draft.turnId, Date.now() + recoveryBusyMs(pro), { token, clientId });
        return goalJson(res, 200, { acknowledged: false, deferred,
          ...(deferred ? { listenUntil: goalPendingReplyFor(id)?.listenUntil } : {}) }, origin);
      }
      return goalJson(res, 200, { acknowledged: await ackGoalDraftNow(id, token, clientId) }, origin);
    } catch (err) {
      logWarn(`bridge: Goal acknowledgement for ${id} is not durable yet — ${err instanceof Error ? err.message : String(err)}`);
      return goalJson(res, 503, { error: 'goal_ack_not_durable', retryable: true }, origin);
    }
  }

  /**
   * The specific goal one chat is being driven towards.
   *
   * Set from the composer's settings sheet and persisted per conversation. Empty text clears
   * it. Reaching the goal stops that run but intentionally leaves the objective in place until
   * the user clears/replaces it, so reopening the chat still shows the finish line.
   *
   * Whatever is in flight for this chat is retired on the way through, because a draft is
   * frozen with the goal it was started under: without this, saving a new goal would still
   * type the old one's message into the chat one last time.
   *
   * A goal may name its own mode, and when it does that naming is authoritative for this
   * chat. The reason is a run that was lost: a goal written from the New Chat sheet starts
   * the chat immediately, but the mode it ran in was still read from the standing switch —
   * off, therefore Goal — so a two-hour unattended run ended at the second turn on one
   * "looks done" from the gate. The intent lives in the control the user pressed, so the
   * mode is pinned as this chat's own switch here, in the same request, before the goal
   * exists to be acted on. Clearing the goal turns that switch back off: the two were
   * written together and a bare mode left switched on would keep prompting a chat whose
   * finish line the user has just deleted.
   */
  if (route === '/goal/objective' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return goalJson(res, 400, { error: 'bad_request' }, origin);
    }
    const id = conversationId(body['conversationId']);
    if (!id) return goalJson(res, 400, { error: 'bad_conversation_id' }, origin);
    const text = typeof body['text'] === 'string' ? body['text'] : '';
    const named = body['mode'] === 'goal' || body['mode'] === 'loop' ? body['mode'] : null;
    try { return goalJson(res, 200, await saveConversationObjective(id, text, named), origin); }
    catch (error) {
      const reason = error instanceof Error ? error.message : 'goal_objective_not_durable';
      const refused = ['goal_worker_chat', 'conversation_superseded', 'chat_blocked'].includes(reason);
      return goalJson(res, refused ? 409 : 503, { error: reason, ...(!refused ? { retryable: true } : {}) }, origin);
    }
  }

  /**
   * The opening message for a chat that has no id yet.
   *
   * Everything else here is keyed by conversation, and a New Chat has none — ChatGPT assigns
   * one only when a message is sent, and the message being asked for is that one. So this
   * route holds nothing, streams nothing and is answered in place: the page waits for it,
   * types it, and comes back to /goal/objective with the real id once ChatGPT has issued it.
   *
   * The mode comes with it for the same reason it cannot be stored: there is no conversation
   * to hold a switch, so the choice the user made in the sheet is the only thing that knows
   * which instruction this opening is being written under.
   */
  if (route === '/goal/open' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return goalJson(res, 400, { error: 'bad_request' }, origin);
    }
    const text = typeof body['text'] === 'string' ? body['text'] : '';
    if (!text.trim()) return goalJson(res, 400, { error: 'no_objective' }, origin);
    const opening =
      body['mode'] === 'goal' || body['mode'] === 'loop' ? (body['mode'] as 'goal' | 'loop') : null;
    if (!(await goalKeyPresent(opening ?? goalModeFor()))) return goalJson(res, 409, { error: 'no_api_key' }, origin);
    // The extension gives up on this request after 190 s; a slower helper (#2033) must not outlast it.
    const drafted = await draftOpeningMessage(text, opening, undefined, undefined, REQUEST_TIMEOUT_MS);
    if ('error' in drafted) return goalJson(res, 502, drafted, origin);
    // The page types it into a new chat; the message it comes back as is the app's (#1655).
    noteAutomaticReply(NEW_CHAT, drafted.reply);
    return goalJson(res, 200, drafted, origin);
  }

  /**
   * The two switches the composer's settings menu owns.
   *
   * Deliberately these two and nothing else. Everything else in this app's settings decides
   * what ChatGPT may reach on this machine, and a route the page can post to must never be
   * able to widen that; these are the two that only decide what the app does with a chat
   * that is already recorded.
   */
  /**
   * The same two settings, read rather than written.
   *
   * `/activity` carries them on every poll, but it is addressed by conversation and a New
   * Chat has none — and a New Chat is now somewhere a goal can be written, so the sheet
   * above that composer has to be able to say what the settings are. Nothing here is
   * conversation-scoped, so nothing here can be: no objective, no block, no draft.
   */
  if (route === '/settings' && req.method === 'GET') {
    return json(
      res,
      200,
      {
        context: contextView(),
        followOutput: getConfig().ui.followOutput !== false,
        mentionCore: getConfig().ui.mentionCore !== false,
        mentionPlugins: getConfig().ui.mentionPlugins === true,
        goal: {
          enabled: getConfig().goal.enabled,
          // The app-wide setting is nobody's own answer, by definition: it is what a chat that
          // has never said anything inherits.
          own: false,
          mode: goalModeFor(),
          ...goalProgressFor(goalModeFor()),
          hasKey: await goalKeyPresent(),
          objective: '',
          blocked: ''
        }
      },
      origin
    );
  }

  if (route === '/settings' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    const auto = typeof body['autoCompact'] === 'boolean' ? (body['autoCompact'] as boolean) : null;
    const goal = typeof body['goal'] === 'boolean' ? (body['goal'] as boolean) : null;
    const loop = typeof body['loop'] === 'boolean' ? (body['loop'] as boolean) : null;
    const settingsConversation = conversationId(body['conversationId']);
    if (typeof body['loopAfterTurn'] === 'boolean') {
      if (!settingsConversation || auto !== null || goal !== null || loop !== null) return json(res, 400, { error: 'bad_loop_delivery' }, origin);
      const session = await findSessionByConversation(settingsConversation, { requireUnique: true });
      if (!session) return json(res, 409, { error: 'session_not_recorded' }, origin);
      const control = goalSwitchFor(settingsConversation);
      await setSessionAutomation(session.id, control.enabled ? control.mode : 'off', body['loopAfterTurn'], 'the ChatGPT page');
      return json(res, 200, { goal: { afterTurn: goalSwitchFor(settingsConversation).afterTurn } }, origin);
    }
    // One switch per request. Goal and Loop are one setting drawn as two controls, so a body
    // carrying both is a page describing a state that does not exist rather than a change.
    if (goal !== null && loop !== null) return json(res, 400, { error: 'goal_and_loop_exclusive' }, origin);
    if (auto === null && goal === null && loop === null) {
      return json(res, 400, { error: 'nothing_to_change' }, origin);
    }
    if (
      settingsConversation &&
      (auto === true || goal === true || loop === true) &&
      (await conversationWasSuperseded(settingsConversation))
    ) {
      return json(res, 409, { error: 'conversation_superseded' }, origin);
    }
    // Turning anything *on* from a blocked chat's composer is refused; turning it off is
    // still the user's to do. The block itself is lifted in the app, not here.
    if (
      settingsConversation &&
      (auto === true || goal === true || loop === true) &&
      isChatBlocked(settingsConversation)
    ) {
      return json(
        res,
        409,
        {
          error: 'chat_blocked',
          message: 'This chat is blocked in the app. Release it there before turning Goal, Loop or auto-compaction on.'
        },
        origin
      );
    }
    if (auto !== null && settingsConversation && goalWorkerChat(settingsConversation)) {
      return json(
        res,
        409,
        {
          error: 'worker_compaction_disabled',
          message: 'Worker chats never auto-compact and cannot change Compact & Resume from their composer.'
        },
        origin
      );
    }
    const which = goal !== null ? 'goal' : loop !== null ? 'loop' : null;
    // Which switch this request is actually turning. A composer always knows its own chat, so
    // a switch it sends is that chat's: the sheet is drawn beside one conversation and the
    // person flipping it is answering about that conversation, not about every chat they have
    // ever opened. Only a New Chat — no id yet, nothing to store an override against — still
    // moves the app-wide setting, which is exactly where it should be set: it is the default
    // every chat with no answer of its own inherits.
    const scoped = which !== null && settingsConversation !== null;
    // Read inside the queued update rather than before it, so a settings change racing this
    // one cannot leave the comparison below looking at a config neither request ever wrote.
    let driving: 'goal' | 'loop' | null = null;
    const before = scoped
      ? (() => {
          const held = goalSwitchFor(settingsConversation as string);
          return held.enabled ? held.mode : null;
        })()
      : null;
    const next = await updateConfig((config) => {
      driving = config.goal.enabled ? config.goal.mode : null;
      return {
        ...config,
        compaction: auto === null ? config.compaction : { ...config.compaction, auto },
        goal: scoped ? config.goal : applyGoalSwitch(config.goal, which, goal ?? loop)
      };
    });
    const chatSwitch = scoped
      ? await setGoalSwitchNow(settingsConversation as string, which as 'goal' | 'loop', (goal ?? loop) as boolean, undefined, 'the ChatGPT page')
      : null;
    if (auto === false) {
      try {
        await cancelAutomaticResumesNow();
      } catch (err) {
        logWarn(`bridge: Auto Off could not durably cancel its compaction ticket(s) — ${err instanceof Error ? err.message : String(err)}`);
        return json(res, 503, { error: 'auto_compaction_cancel_not_durable', retryable: true }, origin);
      }
    }
    // Every change that takes authority away from work already in flight, not only switching
    // off: a draft started as a gate must not be typed after the user asked for a loop, and a
    // loop draft must not be typed after the user asked for a gate. Both are the same fact —
    // the instruction this request was made under is no longer the one in force. A chat-scoped
    // change retires that chat's draft and nobody else's, because nobody else's instruction moved.
    if (chatSwitch) {
      // `chatSwitch.mode === which` also covers retrying the same POST after the ticket write
      // failed but the separate switch file landed. The second request must repair the ticket
      // instead of deciding there is no transition left to perform.
      if (before !== null && !chatSwitch.enabled) {
        // The page turned a running Goal or Loop off: the run is over, so its tab claims go too (#2286).
        void (async () => {
          const owner = await findSessionByConversation(settingsConversation as string, { requireUnique: true });
          if (owner) await releaseTabsOfEndedRun(owner.id, 'Goal or Loop was turned off by the ChatGPT page');
        })();
      }
      if (before !== (chatSwitch.enabled ? chatSwitch.mode : null) || chatSwitch.mode === which) {
        const chatId = settingsConversation as string;
        try {
          // The switch and the ticket are one user decision. Off durably closes the pickup;
          // On (including Goal <-> Loop) re-arms the latest stable final under the new mode.
          await activateConversationGoalReply(
            chatId,
            chatSwitch.enabled && getConfig().sessions.record && (await goalKeyPresent(chatSwitch.mode))
          );
          forgetGoalWatch(chatId);
        } catch (err) {
          logWarn(`bridge: Goal ticket for ${chatId} did not follow its switch — ${err instanceof Error ? err.message : String(err)}`);
          return json(res, 503, { error: 'goal_ticket_not_durable', retryable: true }, origin);
        }
      }
    } else if (driving !== (next.goal.enabled ? next.goal.mode : null)) {
      retireGoalDrafts(!next.goal.enabled);
    }
    // The app's own settings screen is showing these two switches as well.
    changed();
    logInfo(
      `bridge: browser set ${[
        auto === null ? '' : `automatic compaction ${auto ? 'on' : 'off'}`,
        goal === null ? '' : `Goal ${goal ? 'on' : 'off'}`,
        loop === null ? '' : `Loop ${loop ? 'on' : 'off'}`
      ]
        .filter(Boolean)
        .join(' and ')}${scoped ? ` for chat ${settingsConversation}` : ''}`
    );
    return json(
      res,
      200,
      {
        context: contextView(),
        goal: {
          // What this chat's switch now says, which is the only answer its composer can draw.
          enabled: chatSwitch ? chatSwitch.enabled : next.goal.enabled,
          // A chat-scoped write is this chat answering for itself, and the sheet must draw that
          // on the same frame — the next poll is a second away and the Off it just chose would
          // read as an inherited one until then.
          own: chatSwitch !== null,
          mode: chatSwitch ? chatSwitch.mode : next.goal.mode,
          ...goalProgressFor(chatSwitch ? chatSwitch.mode : next.goal.mode),
          hasKey: await goalKeyPresent(chatSwitch ? chatSwitch.mode : next.goal.mode)
        }
      },
      origin
    );
  }

  // Browser-restart recovery keeps only inert command ids in extension storage. Before the
  // extension is allowed to recreate any ChatGPT tab, let it reconcile those ids against the
  // app's current durable command state in one read-only batch. This route deliberately exposes
  // no command text and acquires no owner/lease: it is only a freshness fence for recovery
  // markers that can outlive the command they once referred to.
  if (route === '/commands/revivals/pending' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    const rawEntries = Array.isArray(body['entries']) ? body['entries'] : null;
    if (!rawEntries || rawEntries.length > 100) {
      return json(res, 400, { error: 'bad_revival_entries' }, origin);
    }

    tidyCommands();
    const pending: string[] = [];
    for (const raw of rawEntries) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const candidate = raw as Record<string, unknown>;
      const wanted = typeof candidate['id'] === 'string' ? candidate['id'].slice(0, 128) : '';
      const reportedConversation = conversationId(candidate['conversationId']);
      if (!wanted || !reportedConversation) continue;

      const command = commands.find((entry) => entry.id === wanted);
      if (!command || command.spec.type !== 'revive' || revivalDeliveryProven(command)) continue;
      if (command.spec.conversationId !== reportedConversation) continue;
      const revival = revivalFor(command.spec.agent, command.spec.runId);
      if (!revival || revival.conversationId !== reportedConversation) continue;
      pending.push(wanted);
    }
    return json(res, 200, { pending }, origin);
  }

  // The targeted-open path: one page, opened by the app, redeeming the one command the
  // app opened it for. The id is not a credential — this route is behind the same bearer
  // token as everything else — it is a correlation marker, which is why a leaked URL or a
  // synced history entry is worth nothing on its own.
  if (route === '/commands/redeem' && req.method === 'POST') {
    if (staleCompanion(req)) return json(res, 409, { error: 'stale_extension_build' }, origin);
    if (notChosenBrowser(req)) return json(res, 409, { error: 'not_chosen_browser' }, origin);
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    tidyCommands();
    const wanted = typeof body['id'] === 'string' ? body['id'] : '';
    const client = typeof body['client'] === 'string' ? body['client'].slice(0, 64) : '';
    const reportedConversation = body['conversationId'] === undefined ? null : conversationId(body['conversationId']);
    if (body['conversationId'] !== undefined && !reportedConversation) {
      return json(res, 400, { error: 'bad_conversation_id' }, origin);
    }
    const command = commands.find((entry) => entry.id === wanted);
    if (!command) {
      // Cancelled, superseded, already sent, or from a previous run of the app. The page
      // does nothing, which is the point: a stale marker must never type anything.
      return json(res, 404, { error: 'no_such_command' }, origin);
    }
    if (command.spec.type === 'stop') {
      if (!client || Date.now() - command.createdAt >= STOP_COMMAND_TIMEOUT_MS || reportedConversation !== command.spec.conversationId || !await stopCommandCurrent(command.spec))
        return json(res, 409, { error: 'stop_turn_changed' }, origin);
      if (!await persistCommandLease(command, client, Date.now(), false)) return json(res, 409, { error: 'stop_not_owned' }, origin);
      if (!commands.includes(command) || Date.now() - command.createdAt >= STOP_COMMAND_TIMEOUT_MS || !await stopCommandCurrent(command.spec)) return json(res, 409, { error: 'stop_turn_changed' }, origin);
      return json(res, 200, { command: describe(command, client) }, origin);
    }
    if (revivalDeliveryProven(command)) {
      // The browser send already crossed its semantic boundary. Keep the durable command only
      // as the original 30-second liveness clock; never hand its text to any document again.
      return json(res, 409, { error: 'command_already_sent', final: true }, origin);
    }
    const resumeFence = command.spec.type === 'resume' ? continuationByToken(command.spec.token) : null;
    if (command.spec.type === 'resume' && !(resumeFence && sendUnattempted(resumeFence.destinationSend))) {
      return json(res, 409, { error: 'command_already_sent', final: true }, origin);
    }
    if (command.spec.type === 'revive' && !revivalFor(command.spec.agent, command.spec.runId)) {
      // tidyCommands() above normally retires these. This is the fail-closed twin of that:
      // an empty revival has no message of the prime's to type, and a page must never be
      // handed a command that would put nothing, or scaffolding alone, into a real chat.
      return json(res, 404, { error: 'no_such_command' }, origin);
    }
    if (
      reportedConversation &&
      (command.spec.type !== 'revive' || command.spec.conversationId !== reportedConversation) &&
      !(body['projectEntry'] === true && resumeFence?.project && resumeFence.from === reportedConversation)
    ) {
      // Existing pages may claim an exact revival, or a Project resume entering through its
      // exact source conversation before native Project navigation. Check before leasing so a
      // copied/stale worker or resume marker cannot steal the real fresh page's lease merely by
      // being opened inside some already-existing conversation.
      return json(res, 409, { error: 'command_wrong_conversation' }, origin);
    }
    // One command, one page. `client` is the page's own per-document id, and the first one
    // to redeem owns the command until its lease lapses — a second tab on the same marker
    // is told there is nothing for it, while the owner's own retries are the same owner and
    // are answered every time.
    //
    // This is what makes the marker safe to be in a URL. A marker can be reloaded, synced,
    // restored by "reopen closed tab", or opened twice by a user watching a slow tab; every
    // one of those is a second page that would otherwise be handed the same brief and send
    // it, and two replacement chats for one session is the failure the whole continuation
    // transaction exists to make impossible.
    if (!client) return json(res, 400, { error: 'bad_client' }, origin);
    // The bootstrap has provably not been typed yet, so a fresh document may take the tab's
    // place — the page that held it is gone, or was never able to type at all.
    const resumeTakeover = Boolean(resumeFence && sendUnattempted(resumeFence.destinationSend));
    if (command.owner && command.owner !== client && !resumeTakeover) {
      return json(res, 409, { error: 'command_taken' }, origin);
    }
    // Renew rather than count another attempt: the app already spent one opening this page,
    // and this is that same attempt arriving. The lease is durable *before* the bootstrap is
    // handed over, so an app restart cannot reopen the same command into a second tab.
    const claimedAt = Date.now();
    if (command.spec.type === 'revive') {
      const claimed = await persistRevivalRedeem(command, client, claimedAt);
      if (claimed === 'stale') {
        // A proven MCP call won `waking -> active` before this browser claimed the wake. No
        // payload has escaped, so the page must not type the same queued words as a second user
        // message. Retire the now-meaningless bridge command without failing the active worker.
        retire(command, 'its worker became active before the browser claimed the wake');
        return json(res, 404, { error: 'no_such_command' }, origin);
      }
      if (claimed === 'taken') return json(res, 409, { error: 'command_taken' }, origin);
      if (claimed === 'broker-not-durable') {
        return json(res, 503, { error: 'worker_revival_claim_not_durable', retryable: true }, origin);
      }
      if (claimed === 'lease-not-durable') {
        return json(res, 503, { error: 'command_lease_not_durable', retryable: true }, origin);
      }
    } else if (!(await persistCommandLease(command, client, claimedAt, resumeTakeover))) {
      if (command.owner && command.owner !== client && !resumeTakeover) {
        return json(res, 409, { error: 'command_taken' }, origin);
      }
      return json(res, 503, { error: 'command_lease_not_durable', retryable: true }, origin);
    }
    // `claim()` armed the original browser-open deadline. A page can legitimately spend a
    // large part of that window just getting Chrome/ChatGPT started before it redeems the
    // marker, and content.js then has its own bounded composer + conversation-id wait. Merely
    // moving `claimedAt` made `isLeased()` say the lease was fresh while the old timer still
    // expired it at the original wall-clock deadline. Renew both halves of the lease here.
    armDeadline(command);
    changed();
    let claimedSummary: string | undefined;
    if (command.spec.type === 'resume') {
      try {
        // The command, not one browser document, is the semantic claimant. Before the
        // destination pre-Send checkpoint a reloaded document may adopt this same command;
        // afterwards no document redeems again and the marked ChatGPT message finishes it.
        const token = command.spec.token;
        const claimed = await writeCommandTransition(command, async () => {
          if (!commands.includes(command) || command.owner !== client) return false;
          const result = await claimContinuationNow(token, command.id);
          claimedSummary = result?.summary;
          return !!result;
        });
        if (!claimed) return json(res, 409, { error: 'continuation_not_claimable' }, origin);
        // Replace the short page-open timer with the continuation's existing outer lifetime.
        armDeadline(command);
      } catch (err) {
        logWarn(`bridge: could not durably claim ${specKey(command.spec)} — ${err instanceof Error ? err.message : String(err)}`);
        return json(res, 503, { error: 'continuation_claim_not_durable', retryable: true }, origin);
      }
    }
    const described = describe(command, client, claimedSummary);
    if (described.text && (command.spec.type === 'worker' || command.spec.type === 'revive')) {
      // The broker knows whether this *exact* worker was allocated an isolated checkout.
      // Its allocation id survives a restart or a new active run incarnation, unlike the
      // current run id or the display-only worker slot name.
      let allocation: { runId: string; agentId: string } | null;
      try {
        allocation = workerBootstrapWorktreeIdentity(command.spec.runId, command.spec.agent);
      } catch {
        return json(res, 409, { error: 'worker_identity_changed' }, origin);
      }
      let workingDirectory: string | undefined;
      if (allocation) {
        const lease = lookupWorkerWorkspace(allocation);
        if (!lease) return json(res, 409, { error: 'worker_worktree_unavailable' }, origin);
        try {
          workingDirectory = (await validateWorkerWorkspaceLease(lease, getConfig().roots)).workspace.virtual;
        } catch {
          return json(res, 409, { error: 'worker_worktree_unavailable' }, origin);
        }
      }
      if (command.spec.type === 'worker') {
        // New workers read the source project's AGENTS.md, but when a worktree is allocated
        // only that verified checkout may be presented as their working directory.
        const sourceConversation = primeConversation(command.spec.runId);
        const source = sourceConversation ? await findSessionByConversation(sourceConversation, { requireUnique: true }) : null;
        const sessionId = source?.conversationId === sourceConversation ? source?.id : undefined;
        described.text = await prepareSessionPrompt(described.text, { sessionId, workingDirectory, subAgent: true });
      } else if (workingDirectory) {
        // Revivals carry the prime's latest user-authored message, without repeating Core or
        // source AGENTS. Reassert the same checkout after a restart or worker reuse.
        described.text += `\n\n(Chat On Steroids worker working directory: ${workingDirectory}. Keep worker task changes in this allocated Git worktree; the source project only supplies instructions.)`;
      }
    }
    if (!commands.includes(command) || command.owner !== client) return json(res, 409, { error: 'command_taken' }, origin);
    // #1794: a worker's start or wake is an automatic send, first checked with the person's send
    // check. Held, the page keeps redeeming (retryable) and the program is asked at most every
    // 30 s; the command's own deadline still ends it, then with the hold as its reason.
    // An allow answers this text, this payload and this program: a replaced payload or another
    // configured program is asked again.
    const allowed = command.sendCheck?.allowed;
    if ((command.spec.type === 'worker' || command.spec.type === 'revive') && getConfig().ui.sendCheckUrl && described.text &&
        (allowed?.text !== described.text || allowed.spec !== command.spec || allowed.url !== getConfig().ui.sendCheckUrl)) {
      const spec = command.spec, claimedAt = command.claimedAt, url = getConfig().ui.sendCheckUrl!;
      if (command.sendCheck && Date.now() < command.sendCheck.nextAt) return json(res, 503, { error: 'send_check_held', retryable: true }, origin);
      const attempt = (command.sendCheck?.attempt ?? 0) + 1;
      const prime = primeConversation(spec.runId);
      const source = prime ? await findSessionByConversation(prime, { requireUnique: true }) : null;
      const verdict = await checkAutomaticSend({ kind: spec.type === 'worker' ? 'worker-start' : 'worker-message', id: command.id, attempt,
        text: described.text, chat: { session: source?.id ?? null, project: source?.projectId ?? null, worker: spec.agent } });
      // The owner alone cannot tell a replaced command redeemed again by this same page: the spec and claim must be the asked ones.
      if (!commands.includes(command) || command.owner !== client || command.spec !== spec || command.claimedAt !== claimedAt)
        return json(res, 409, { error: 'command_taken' }, origin);
      if (!verdict.allowed) {
        command.sendCheck = { attempt, nextAt: Date.now() + SEND_CHECK_RETRY_MS };
        command.lastError = verdict.answered
          ? `the person's send check held it${verdict.reason ? `: ${verdict.reason}` : ''}`
          : "the person's send check did not answer";
        changed();
        return json(res, 503, { error: 'send_check_held', retryable: true }, origin);
      }
      command.sendCheck = { attempt, nextAt: 0, allowed: { text: described.text, spec, url } };
      if (command.lastError?.startsWith("the person's send check")) { command.lastError = null; changed(); }
    }
    const liveResume = command.spec.type === 'resume' ? continuationByToken(command.spec.token) : null;
    if (command.spec.type === 'resume' && (!liveResume || !sendUnattempted(liveResume.destinationSend)))
      return json(res, 409, { error: 'command_already_sent', final: true }, origin);
    if (described.text.length > MAX_CHATGPT_MESSAGE_CHARS) return json(res, 409, { error: 'command_text_too_large', message: 'The complete prompt and task exceed the browser message limit.' }, origin);
    return json(res, 200, { command: described }, origin);
  }

  // A page that redeemed a command saying how far it got. Step names only; see `commandProgress`.
  // Advisory: it changes no lease or outcome, and a stale or foreign report is ignored. The one
  // deadline it moves is an automatic handoff's, which ends sooner at a step that stalls before typing.
  // A ChatGPT announcement a page closed before it could use its message box (2026-10-30). Only the
  // dialog's heading, ChatGPT's own words, is logged; once a minute per chat and heading.
  if (route === '/page-note' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    if (body?.['note'] === 'input-held') {
      const reason = typeof body['reason'] === 'string' && Object.hasOwn(HELD_INPUT_REASONS, body['reason']) ? body['reason'] : null;
      const inputId = typeof body['inputId'] === 'string' && UUID_SHAPE.test(body['inputId']) ? body['inputId'] : null;
      if (!reason || !inputId) return json(res, 400, { error: 'bad_request' }, origin);
      const chat = conversationId(body['conversationId']);
      // A new chat has no id before its first send: its message keys it, so two new chats stay apart.
      const key = `held|${chat ?? `input:${inputId}`}|${reason}`;
      const now = Date.now();
      if (now - (pageNotesLogged.get(key) ?? 0) >= 60_000) {
        notePageNoteLogged(key, now);
        logInfo(`bridge: ${chat ? `the page of ${chat}` : 'a ChatGPT page'} held queued message ${inputId} back: ${HELD_INPUT_REASONS[reason]}`);
      }
      // A page that keeps showing another last question will not stop: after half an hour of it without a
      // break, the automatic Continue would only answer the wrong question, so it ends (2026-11-02).
      // Any other reason in between means the page saw something else: the run starts over (CodeRabbit on #2030).
      // A page holding it until its own turn ends has it: the queue says so, and it is not failed as
      // never picked up a minute later (2026-11-03: the person's Continue, while ChatGPT still answered).
      if (await noteInputHeld(inputId, reason, chat).catch(() => null) === 'new') changed();
      if (reason !== 'recovery-question-changed') recoveryQuestionChanged.delete(inputId);
      if (reason === 'recovery-question-changed' && chat) {
        const run = recoveryQuestionChanged.get(inputId);
        const since = run && now - run.last <= QUESTION_CHANGED_GAP_MS ? run.since : now;
        recoveryQuestionChanged.set(inputId, { since, last: now });
        if (recoveryQuestionChanged.size > 200) recoveryQuestionChanged.delete(recoveryQuestionChanged.keys().next().value!);
        if (now - since >= QUESTION_CHANGED_RETIRE_MS && await retireMismatchedRecoveryInput(inputId, chat)) {
          recoveryQuestionChanged.delete(inputId);
          changed();
        }
        // Which question the page read and when its document loaded (older pages say neither).
        const newestUser = typeof body['newestUser'] === 'string' && body['newestUser'].length <= 256 ? body['newestUser'] : null;
        const documentSince = typeof body['documentSince'] === 'number' ? body['documentSince'] : null;
        if (newestUser && documentSince !== null) await noteSavedCopyBehind(chat, newestUser, documentSince, now).catch(() => undefined);
      }
      return json(res, 200, { ok: true }, origin);
    }
    if (body?.['note'] !== 'announcement-closed') return json(res, 400, { error: 'bad_request' }, origin);
    const heading = typeof body['heading'] === 'string' ? body['heading'].replace(/[\u0000-\u001f\u007f"]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    const chat = conversationId(body['conversationId']);
    const key = `${chat ?? ''}|${heading}`;
    const now = Date.now();
    if (now - (pageNotesLogged.get(key) ?? 0) >= 60_000) {
      notePageNoteLogged(key, now);
      logInfo(`bridge: ${chat ? `the page of ${chat}` : 'a ChatGPT page'} closed ChatGPT's announcement` +
        `${heading ? ` "${heading}"` : ''} that covered it, by Escape`);
    }
    return json(res, 200, { ok: true }, origin);
  }
  if (route === '/commands/step' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    const diagnosticOnly = body.step === 'model-diagnostic';
    const step = COMMAND_STEPS.find(candidate => candidate === body['step']);
    const command = commands.find(entry => entry.id === body['id']);
    // A wake reports its wait before it redeems, so it has no owner yet; every later step needs one.
    const allowed = step && REVIVAL_WAIT_STEPS.has(step) ? command?.owner === null : command?.owner != null && command.owner === body['client'];
    if ((!step && !diagnosticOnly) || !command || !allowed) return json(res, 200, { ok: false }, origin);
    if (diagnosticOnly && (!command.progress?.step || REVIVAL_WAIT_STEPS.has(command.progress.step))) return json(res, 200, { ok: false }, origin);
    // Telemetry returns before execution progress can renew any deadline.
    if (diagnosticOnly) return json(res, 200, { ok: observeModelSelection(command, body.modelSelection) }, origin);
    if (!step) return json(res, 200, { ok: false }, origin);
    // Final failure details share the continuation step, so a delayed telemetry RPC cannot lose them.
    if (step === 'model-unconfirmed') observeModelSelection(command, body.modelSelection);
    const previousStep = command.progress?.step;
    const advanced = previousStep === undefined || COMMAND_STEPS.indexOf(step) > COMMAND_STEPS.indexOf(previousStep);
    command.progress = { ...command.progress, step, stepAt: Date.now(), ...(advanced || step === 'sending' ? { stageAt: Date.now() } : {}) };
    if (step === 'model-unconfirmed' && command.spec.type === 'revive') {
      const wanted = commandModelSelection(command);
      logWarn(`bridge: ${command.spec.agent}'s wake in ${command.spec.conversationId} goes out on ChatGPT's current model: ` +
        `${[wanted?.model, wanted?.reasoningEffort].filter(Boolean).join(' ') || 'its model'} could not be confirmed in the picker, and a wake is not held back for it`);
    } else if (step === 'model-unconfirmed' && command.spec.type === 'resume') {
      const wanted = commandModelSelection(command);
      logWarn(`bridge: the Compact & Resume of session ${command.spec.sessionId} starts its new chat on ChatGPT's current model: ` +
        `${[wanted?.model, wanted?.reasoningEffort].filter(Boolean).join(' ') || 'its model'} could not be confirmed in the picker, and a resume is not abandoned for it`);
    }
    if (command.spec.type === 'resume' && command.timer && continuationByToken(command.spec.token)?.automatic) armDeadline(command);
    // A fresh worker page that moves on to a later stage is alive: a hidden tab can spend most of the
    // ordinary window mounting the composer or the picker, and failing it the moment it advances makes a
    // false failed worker that starts seconds later through the late-ACK path. Re-armed only when the
    // stage is a later one, so one stuck report repeated can never keep an invitation alive; the
    // absolute bootstrap limit in commandDeadlineDelay() still ends the whole attempt.
    // A worker about to send gets its receipt window. Its page learns the new deadline from the reply, for
    // every stage that moved it, not only for `sending`: a page that kept the deadline it redeemed under
    // would give up while the app still allows it to run (#1086, #2270).
    if (command.spec.type === 'worker' && (advanced || step === 'sending')) {
      armDeadline(command);
      const delay = Math.max(1, commandDeadlineDelay(command));
      logInfo(`bridge: ${specKey(command.spec)} reported ${step}; its deadline is ${Math.round(delay / 1000)}s from now`);
      return json(res, 200, { ok: true, expiresAt: Date.now() + delay }, origin);
    }
    return json(res, 200, { ok: true }, origin);
  }
  if (route === '/commands/ack' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readBody(req)) as Record<string, unknown>;
    } catch (err) {
      if ((err as Error).message === 'body_too_large') return tooLarge(res, origin);
      return json(res, 400, { error: 'bad_request' }, origin);
    }
    const id = typeof body['id'] === 'string' ? body['id'] : '';
    // A protocol-1 extension sends no status and only ever acknowledges a success, so
    // a missing status still means "sent".
    const raw = typeof body['status'] === 'string' ? body['status'] : 'sent';
    const status: AckStatus = raw === 'failed' ? 'failed' : 'sent';
    const error = typeof body['error'] === 'string' ? body['error'].slice(0, 200) : null;
    const rawDetail = typeof body['detail'] === 'string' ? body['detail'] : '';
    // The page loaded the chat, redeemed the command and failed before Send (#1086).
    const transientFailure = rawDetail === 'transient';
    // The page's reason for a Project-entry failure carries draft and chip evidence, so it can be long and hold
    // characters beyond the old narrow set; dropping the whole reason for that left the log saying only that the
    // entry failed (#2159). It is kept, with anything outside plain characters replaced and the length capped.
    const projectEntryDetail = rawDetail.startsWith('project-entry:') && rawDetail.length > 'project-entry:'.length
      ? rawDetail.slice('project-entry:'.length, 'project-entry:'.length + 400).replace(/[^A-Za-z0-9:=._-]/g, '_')
      : null;
    const client = typeof body['client'] === 'string' ? body['client'].slice(0, 64) : '';
    const conversation = conversationId(body['conversationId']);
    const priorReceipt = receiptFor(id);
    if (priorReceipt) {
      // A receipt is the final answer to an ambiguous/lost ACK response. It is replayable only
      // by the exact browser document and exact conversation that completed the command.
      if ((priorReceipt.client ?? '') !== client) {
        return json(res, 409, { error: 'receipt_client_changed' }, origin);
      }
      if ((priorReceipt.conversationId ?? null) !== conversation) {
        return json(res, 409, { error: 'receipt_conversation_changed' }, origin);
      }
      return json(res, 200, receiptReply(priorReceipt), origin);
    }
    const ownedCommand = commands.find((command) => command.id === id) ?? null;
    // Every current page echoes its per-document client. If its command has already expired,
    // been cancelled or been superseded, accepting the late ACK as success strands a real
    // tab whose model can never be bound to the worker/session it was opened for. Legacy
    // protocol pages omitted client and keep their old idempotent no-op response.
    if (!ownedCommand && client && status === 'sent' && conversation) {
      const late = lateStartFor(id);
      if (late && late.client === client) {
        const [code, reply] = await settleLateStart(id, late, conversation);
        return json(res, code, reply, origin);
      }
    }
    if (!ownedCommand && client) {
      return json(res, 404, { error: 'no_such_command' }, origin);
    }
    if (!ownedCommand) {
      // Compatibility for an already-open legacy page that predates document ids: historically
      // an ACK whose command was already gone was an idempotent no-op. Current pages always
      // send `client`, so they take the receipt/404 path above and never get this ambiguous 2xx.
      return json(res, 200, { ok: true }, origin);
    }
    // The document that redeemed the marker is the only document allowed to finish it.
    // `client` is optional on the wire for compatibility with an extension already open
    // during an app upgrade, but every current page sends it. When present, fail closed if
    // the command has since been superseded/released or another document owns it: accepting
    // a delayed ACK from the old page could otherwise bind a worker or commit a continuation
    // to the wrong chat after ownership had moved.
    if (ownedCommand && client && ownedCommand.owner !== client) {
      return json(res, 409, { error: 'command_owner_changed' }, origin);
    }
    if (ownedCommand && client && ownedCommand.claimedAt === null) {
      return json(res, 409, { error: 'command_not_leased' }, origin);
    }
    if (ownedCommand.spec.type === 'stop') {
      if (!client || conversation !== ownedCommand.spec.conversationId || body.turnId !== ownedCommand.spec.turnId)
        return json(res, 409, { error: 'stop_identity_changed' }, origin);
      const receipt: CommandReceipt = { id, client, conversationId: conversation, outcome: status === 'sent' ? 'committed' : 'terminal-failure',
        committed: status === 'sent', error: status === 'sent' ? null : error || 'native_stop_unavailable', completedAt: Date.now() };
      if (!await finalizeCommand(ownedCommand, receipt)) return json(res, 503, { error: 'command_receipt_not_durable' }, origin);
      changed();
      return json(res, 200, receiptReply(receipt), origin);
    }
    const agent = ownedCommand?.spec.type === 'worker' ? ownedCommand.spec.agent : null;
    // The one moment at which the queued command and the conversation it became are
    // both in hand, and so the only chance to name that chat after the work rather
    // than after the bootstrap prompt about to be typed into it.
    const opened = status === 'sent' ? await commandOrigin(id) : null;
    if (conversation && opened) {
      await noteChatOrigin(conversation, opened).catch((err: Error) =>
        logWarn(`could not record the origin of a fresh chat: ${err.message}`)
      );
    }
    // noteChatOrigin() is an awaited side operation. Cancellation, expiry, or another ACK may
    // have changed the command while we were there, so the original validation is stale now.
    const afterOriginReceipt = receiptFor(id);
    if (afterOriginReceipt) {
      if ((afterOriginReceipt.client ?? '') !== client || (afterOriginReceipt.conversationId ?? null) !== conversation) {
        return json(res, 409, { error: 'receipt_identity_changed' }, origin);
      }
      return json(res, 200, receiptReply(afterOriginReceipt), origin);
    }
    const command = commands.find((entry) => entry.id === id) ?? null;
    if (!command || command !== ownedCommand) {
      return json(res, 404, { error: 'no_such_command' }, origin);
    }
    if (command.spec.type === 'stop') return json(res, 409, { error: 'command_identity_changed' }, origin);
    if (client && command.owner !== client) {
      return json(res, 409, { error: 'command_owner_changed' }, origin);
    }

    let receipt: CommandReceipt;
    if (status === 'sent') {
      if (!conversation && command.spec.type !== 'worker') {
        // A successful page send without a concrete chat id is ambiguous, not terminal. Keep
        // the one leased attempt alive so the browser can retry its ACK when identity appears.
        // A revival needs it for a second reason: the chat id is the proof that what was typed
        // went into the worker's own conversation and not into some other tab.
        return json(res, 503, { error: 'conversation_required', retryable: true }, origin);
      }
      if (command.spec.type === 'revive') {
        // Narrowed above.
        if (!conversation) return json(res, 503, { error: 'conversation_required', retryable: true }, origin);
        const revive = command.spec;
        const wrongChat = conversation !== revive.conversationId;
        const staleRun = !swarmRunning(revive.runId);
        const revival = wrongChat || staleRun ? null : revivalFor(revive.agent, revive.runId);
        const alreadySent =
          !wrongChat &&
          !staleRun &&
          command.claimedAt !== null &&
          workerRevivalDeliveredSince(revive.agent, conversation, command.id, command.claimedAt, revive.runId);
        // The send is an *offer*, not an acknowledgement: the words are in the worker's chat,
        // and the worker's own next authenticated call is what retires them from its inbox.
        const woke = alreadySent || (revival ? noteWorkerRevived(revive.agent, conversation, revival.messageIds, command.id, revive.runId) : false);
        if (woke) {
          receipt = {
            id,
            client: client || command.owner,
            conversationId: conversation,
            outcome: 'committed',
            committed: true,
            error: null,
            completedAt: Date.now()
          };
        } else {
          const why = wrongChat
            ? 'the page that was opened for it was showing a different conversation'
            : staleRun
              ? 'the worker run that owns this chat has ended'
              : 'it was no longer waiting to be woken by the time the browser answered';
          // Only the first two are this revival's to undo. A worker that stopped waking on its
          // own has already been put somewhere by whatever did that, and failWorkerRevival()
          // ignores anything that is not still `waking`, so this cannot invent a failure.
          failWorkerRevival(revive.agent, why, revive.runId);
          receipt = {
            id,
            client: client || command.owner,
            conversationId: conversation,
            outcome: 'terminal-failure',
            committed: false,
            error: why,
            completedAt: Date.now()
          };
        }
      } else if (command.spec.type === 'resume') {
        // Narrowed above.
        if (!conversation) return json(res, 503, { error: 'conversation_required', retryable: true }, origin);
        const result = await commitContinuationResult(command.spec.token, conversation);
        if (result.status === 'retryable') {
          logWarn(`bridge: resume commit for ${command.spec.sessionId} remains retryable — ${result.reason}`);
          return json(res, 503, { error: 'resume_commit_retryable', retryable: true }, origin);
        }
        if (result.status === 'rejected') {
          const state = continuationByToken(command.spec.token);
          if (state?.state === 'committing' || state?.state === 'committed') {
            // Once the WAL/session commit is non-abortable, a conflicting/lost ACK cannot turn
            // it into a cancellation just because this HTTP request reached a bad branch.
            return json(res, 503, { error: 'resume_commit_not_abortable', retryable: true }, origin);
          }
          try {
            const aborted = await abortContinuationNow(command.spec.token, result.reason);
            const afterAbort = continuationByToken(command.spec.token);
            if (!aborted && afterAbort?.state !== 'aborted') {
              if (afterAbort?.state === 'committing' || afterAbort?.state === 'committed') {
                return json(res, 503, { error: 'resume_commit_not_abortable', retryable: true }, origin);
              }
              return json(res, 503, { error: 'resume_abort_retryable', retryable: true }, origin);
            }
          } catch (err) {
            logWarn(`bridge: could not durably abort rejected resume ${command.spec.sessionId} — ${err instanceof Error ? err.message : String(err)}`);
            return json(res, 503, { error: 'resume_abort_not_durable', retryable: true }, origin);
          }
          receipt = {
            id,
            client: client || command.owner,
            conversationId: conversation,
            outcome: 'terminal-failure',
            committed: false,
            error: result.reason,
            completedAt: Date.now()
          };
        } else {
          if (result.status === 'committed') armResumedChat(command.spec.sessionId, result.conversationId);
          receipt = {
            id,
            client: client || command.owner,
            conversationId: result.conversationId,
            outcome: 'committed',
            committed: true,
            error: null,
            completedAt: Date.now()
          };
        }
      } else {
        if (!conversation) {
          const why = 'the chat this app opened for it never said which conversation it was';
          if (agent) failAgent(agent, why, undefined, {}, command.spec.runId);
          receipt = {
            id,
            client: client || command.owner,
            conversationId: null,
            outcome: 'terminal-failure',
            committed: false,
            error: why,
            completedAt: Date.now()
          };
          if (!(await finalizeCommand(command, receipt))) {
            return json(res, 503, { error: 'command_receipt_not_durable', retryable: true }, origin);
          }
          logInfo(`bridge: ${specKey(command.spec)} completed with ${receipt.outcome}`);
          void deliver();
          return json(res, 200, receiptReply(receipt), origin);
        }
        if (!swarmRunning(command.spec.runId)) {
          // A command id is precise, but it is not immortal. If the broker run changed while
          // this page was opening, the old command must not bind the same friendly worker id
          // in the new run. Normal run teardown removes these commands synchronously; this is
          // the last fail-closed check for a late ACK racing that teardown.
          receipt = {
            id,
            client: client || command.owner,
            conversationId: conversation,
            outcome: 'terminal-failure',
            committed: false,
            error: 'the worker run that opened this chat has ended',
            completedAt: Date.now()
          };
        } else {
        // This is where a worker starts. Do it only after the post-await command ownership
        // revalidation above; a page cancelled while noteChatOrigin ran must never bind a slot.
        if (agent && /^[a-z0-9-]{1,40}$/i.test(agent)) {
          const boundNow = bindConversation(agent, conversation, command.spec.runId);
          // The worker inherited a workspace before its chat existed, under the reusable
          // friendly id `agent:worker-N`. The browser binding is the first authoritative moment
          // that exact ChatGPT conversation is known, so migrate the staging key now even if the
          // worker never makes a local tool call before it finishes/sleeps.
          if (boundNow) bindAgentWorkspace(agent, conversation, command.spec.runId);
        }
        const bound = agent ? agentConversation(agent, command.spec.runId) === conversation : false;
        if (!bound) {
          const why = 'the chat this app opened for the worker could not be bound to that slot';
          if (agent) failAgent(agent, why, undefined, {}, command.spec.runId);
          receipt = {
            id,
            client: client || command.owner,
            conversationId: conversation,
            outcome: 'terminal-failure',
            committed: false,
            error: why,
            completedAt: Date.now()
          };
        } else {
          receipt = {
            id,
            client: client || command.owner,
            conversationId: conversation,
            outcome: 'committed',
            committed: true,
            error: null,
            completedAt: Date.now()
          };
        }
        }
      }
    } else if (command.spec.type === 'resume') {
      const state = continuationByToken(command.spec.token);
      if (state?.state === 'committed') {
        receipt = {
          id,
          client: client || command.owner,
          conversationId: state.to,
          outcome: 'committed',
          committed: true,
          error: null,
          completedAt: Date.now()
        };
      } else if (projectEntryDetail && /^(source-ready-timeout|transition-timeout)\b/.test(projectEntryDetail) &&
          continuationByToken(command.spec.token)?.automatic === true &&
          continuationByToken(command.spec.token)?.destinationSend.state === 'not-attempted' &&
          await releaseContinuationDestinationSendNow(command.spec.token, command.id)) {
        // #1882: ChatGPT did not open the source Project in time (its history limited, a VPN switching
        // regions). Nothing was sent and the brief is fine: an automatic Compact & Resume keeps it, and
        // the next opening pickup opens the replacement chat again, instead of writing a new brief later.
        logInfo(`bridge: ${specKey(command.spec)} — ChatGPT did not open the source Project in time (${projectEntryDetail}); the brief is kept and the new chat is opened again at the next pickup`);
        receipt = {
          id,
          client: client || command.owner,
          conversationId: conversation,
          outcome: 'terminal-failure',
          committed: false,
          error: 'ChatGPT did not open the source Project in time; the brief is kept and the new chat is opened again later',
          completedAt: Date.now()
        };
      } else {
        const why = error ? `the browser could not start the chat — ${error}` : 'the browser could not start the chat';
        try {
          const aborted = await abortContinuationNow(command.spec.token, why);
          const afterAbort = continuationByToken(command.spec.token);
          if (!aborted && afterAbort?.state !== 'aborted') {
            if (afterAbort?.state === 'committing' || afterAbort?.state === 'committed') {
              return json(res, 503, { error: 'resume_commit_not_abortable', retryable: true }, origin);
            }
            return json(res, 503, { error: 'resume_abort_retryable', retryable: true }, origin);
          }
        } catch (err) {
          logWarn(`bridge: could not durably abort failed resume ${command.spec.sessionId} — ${err instanceof Error ? err.message : String(err)}`);
          return json(res, 503, { error: 'resume_abort_not_durable', retryable: true }, origin);
        }
        receipt = {
          id,
          client: client || command.owner,
          conversationId: conversation,
          outcome: 'terminal-failure',
          committed: false,
          error: why,
          completedAt: Date.now()
        };
      }
    } else if (command.spec.type === 'revive') {
      // An error comes from the worker's own page, so the chat did open: what failed is the message.
      const why = error
        ? `the worker's chat did not take the message — ${error}`
        : "the browser could not reopen the worker's chat";
      failWorkerRevival(command.spec.agent, why, command.spec.runId, { transient: transientFailure && !!error });
      receipt = {
        id,
        client: client || command.owner,
        conversationId: conversation,
        outcome: 'terminal-failure',
        committed: false,
        error: why,
        completedAt: Date.now()
      };
    } else {
      const why = error ? `the browser could not start the chat — ${error}` : 'the browser could not start the chat';
      if (agent) failAgent(agent, why, undefined, {}, command.spec.runId);
      receipt = {
        id,
        client: client || command.owner,
        conversationId: conversation,
        outcome: 'terminal-failure',
        committed: false,
        error: why,
        completedAt: Date.now()
      };
    }

    if (command.spec.type === 'worker' || command.spec.type === 'revive') {
      // The browser command and the swarm snapshot are two durable files describing one
      // transition. The receipt must be the *second* one: once bridge-commands says this
      // bootstrap is finished, restart will never redeem it again. If the worker binding /
      // failure that explains that receipt has not reached disk first, a crash restores an
      // invited worker with no command left and the broker opens a duplicate chat. Keep the
      // leased command retryable until the exact critical swarm revision is durable.
      try {
        if (!(await persistCriticalSwarmNow())) {
          return json(res, 503, { error: 'worker_state_not_durable', retryable: true }, origin);
        }
      } catch (err) {
        logWarn(`bridge: worker state for ${specKey(command.spec)} is not durable yet — ${err instanceof Error ? err.message : String(err)}`);
        return json(res, 503, { error: 'worker_state_not_durable', retryable: true }, origin);
      }
    }

    if (command.spec.type === 'revive' && receipt.committed) {
      // The native turn can precede this ACK by milliseconds. Its already-recorded start
      // was correctly fenced while the browser owned an unconfirmed send; reconsider it now.
      const { spec, claimedAt, owner } = command;
      const sameDelivery = () => command.spec === spec && command.claimedAt === claimedAt && command.owner === owner;
      const session = await findSessionByConversation(spec.conversationId, { requireUnique: true });
      if (!sameDelivery()) return json(res, 409, { error: 'command_identity_changed' }, origin);
      if (session?.conversationId === spec.conversationId &&
          !(await reconcileWorkerFinish(spec.conversationId, session.id))) {
        return json(res, 503, { error: 'worker_state_not_durable', retryable: true }, origin);
      }
      if (!(await persistCriticalSwarmNow())) {
        return json(res, 503, { error: 'worker_state_not_durable', retryable: true }, origin);
      }
      if (!sameDelivery()) return json(res, 409, { error: 'command_identity_changed' }, origin);
      if (agentInfoForOwnedConversation(spec.conversationId)?.state !== 'waking') {
        if (!(await finalizeCommand(command, receipt))) {
          return json(res, 503, { error: 'command_receipt_not_durable', retryable: true }, origin);
        }
        void deliver();
        return json(res, 200, receiptReply(receipt), origin);
      }
      // Delivery is not worker liveness. Leave the exact leased command (and its original
      // createdAt deadline) in place. Its durable broker offer makes retries idempotent, while
      // nextDeliverable() treats it as non-deliverable so it neither resends nor blocks siblings.
      logInfo(`bridge: ${specKey(command.spec)} was delivered; waiting for attributed worker activity`);
      changed();
      void deliver();
      return json(res, 200, receiptReply(receipt), origin);
    }

    if (!(await finalizeCommand(command, receipt))) {
      // The semantic operation may already be committed. 5xx is intentional: old browser
      // code only settles successful HTTP responses, so it must retry until the app can prove
      // the receipt itself is durable rather than treating an ambiguous local disk failure as
      // completion.
      return json(res, 503, { error: 'command_receipt_not_durable', retryable: true }, origin);
    }
    // A failed bootstrap/revival can be the transition that frees the final worker slot, and
    // unlike an MCP call there is no dispatcher epilogue after this ACK. Settle the durable
    // command first, then release/park the quiescent active incarnation if no slot is occupied.
    releaseQuiescentRun();
    if (status === 'failed' && command.spec.type === 'resume' && projectEntryDetail) {
      logWarn(`bridge: command ${id} failed: project entry ${projectEntryDetail}`);
    }
    logInfo(`bridge: ${specKey(command.spec)} completed with ${receipt.outcome}`);
    void deliver();
    return json(res, 200, receiptReply(receipt), origin);
  }

  return json(res, 404, { error: 'not_found' }, origin);
}

// ------------------------------------------------------------ stale swarm

interface DurableQuiescence {
  quiescent: boolean;
  ended: boolean;
  lastOutcome: string | null;
}

/**
 * Turns already-accepted, never-offered worker inbox rows into a browser revival after stop.
 *
 * The broker stages the `sleeping -> waking` reservation first; this helper owns the matching
 * durability barrier and only asks the browser after that exact revision is on disk. Failure is
 * recoverable: rollback leaves the worker sleeping with the original message still unread.
 */
async function wakeQueuedStoppedWorkers(ids: readonly string[], runId: string): Promise<void> {
  const staged = stageQueuedWorkerRevivals(ids, runId);
  if (staged.waking.length === 0) return;
  try {
    if (!(await persistCriticalSwarmNow())) {
      staged.rollback();
      logWarn('multi-agent: queued work could not reserve a durable revival after its worker stopped');
      return;
    }
    staged.commit();
    requestWorkerRevivals(staged.waking, runId);
  } catch (err) {
    staged.rollback();
    logWarn(
      `multi-agent: queued work could not reserve a durable revival after its worker stopped — ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Durable proof that one bound ChatGPT conversation has been inactive long enough to treat
 * as orphaned. Silence by itself is never enough: a still-open turn fails this check even if
 * its last write is hours old.
 */
async function durableQuiescence(conversationId: string, now: number): Promise<DurableQuiescence> {
  const live = liveConversations().find((entry) => entry.conversationId === conversationId);
  if (live?.generating) return { quiescent: false, ended: false, lastOutcome: null };
  const summary = await findSessionByConversation(conversationId, {
    requireUnique: true
  });
  if (!summary) return { quiescent: false, ended: false, lastOutcome: null };
  const modifiedAt = await sessionDurableModifiedAt(summary.id);
  const lastDurableWrite = Math.max(summary.updatedAt, summary.endedAt ?? 0, modifiedAt ?? 0);
  if (lastDurableWrite <= 0 || now - lastDurableWrite < STALE_SWARM_MS) {
    return {
      quiescent: false,
      ended: summary.endedAt !== null,
      lastOutcome: summary.lastTurnOutcome
    };
  }

  let lastOutcome: string | null = summary.lastTurnOutcome;
  if (summary.activeTurnId) return { quiescent: false, ended: summary.endedAt !== null, lastOutcome };
  // Pre-1.8.8 metadata has no durable open-turn projection. Bound that one migration path
  // to the newest tail instead of reparsing the full lifetime on every 30-second sweep.
  if (summary.activeTurnId === undefined) {
    const openTurns = new Set<string>();
    for (const event of await readRecentEvents(summary.id, 4096, {
      kinds: ['turn_start', 'turn_end']
    })) {
      if (event.kind === 'turn_start' && event.turnId) openTurns.add(event.turnId);
      else if (event.kind === 'turn_end') {
        if (event.turnId) openTurns.delete(event.turnId);
        lastOutcome = event.outcome;
      }
    }
    if (openTurns.size > 0) return { quiescent: false, ended: summary.endedAt !== null, lastOutcome };
  }
  if (summary.endedAt !== null) return { quiescent: true, ended: true, lastOutcome };
  // A live-but-idle session needs a terminal boundary that is still the newest durable work.
  // `lastTurnOutcome` by itself is historical: a later response can produce exact tool work when
  // its browser never supplied turn_start, leaving activeTurnId null and the prior outcome stale.
  // Treating that stale outcome as current is the ceiling-worker false-finish this sweep must not
  // reintroduce after sleepSilentWorkers deliberately declined the ambiguous silence verdict.
  const recentWork = await readRecentEvents(summary.id, 256, {
    kinds: ['turn_start', 'turn_end', 'user_message', 'assistant_message', 'tool_call', 'page_tool']
  });
  const latest = recentWork.at(-1);
  if (!latest || latest.kind !== 'turn_end') return { quiescent: false, ended: false, lastOutcome };
  lastOutcome = latest.outcome;
  return { quiescent: true, ended: false, lastOutcome };
}

/**
 * Retires only runs that durable state proves are quiescent/orphaned.
 *
 * Immediate cleanup remains the normal path: worker Turn completed terminalises its slot,
 * and the prime's next authenticated MCP call acknowledges final reports and releases the run.
 * This sweep exists for the abandoned-tail case where no such next call arrives.
 */
export async function sweepStaleSwarm(now = Date.now()): Promise<boolean> {
  // Retire inactive workers before another repair can reopen their stale page. An
  // unrelated MCP request must not hold every worker's slot; the broker checks each
  // worker's running calls separately. Do not race a recorder batch being committed.
  let brokerChanged = false;
  if (observationWritesInFlight === 0) {
    // A user block is explicit terminal authority even if ambiguous silence already parked the
    // ceiling worker's family. Dormant histories are not in activeRunIds(), so resolve this
    // narrow state by exact blocked conversation before sweeping active runs.
    for (const conversationId of blockedChatIds()) {
      const finished = finishSilentCeilingWorker(
        conversationId,
        'The user blocked its chat, so its tools are refused and its unresolved turn was abandoned.'
      );
      if (!finished) continue;
      if (finished.report) await recordAgentMessage(finished.report, 'sent', finished.info.conversationId);
      brokerChanged = true;
    }
    for (const runId of activeRunIds()) {
      if (swarmTransferActive(runId)) continue;
      brokerChanged = await sweepOwnedSwarm(runId, now) || brokerChanged;
    }
  }
  const recordedQueued = await inspectRecordedRecoveries();
  const silent = await inspectSilentChats(now);
  // An unfinished source files Continue; only a canonical final files Goal/Loop.
  await fileSilenceTickets(silent.spent, now);
  // All undelivered tickets share this pass, including Continue filed by the silence pass.
  const goalsQueued = await inspectOwedPickups(now);
  const compactionsQueued = await inspectOwedCompactions(now);

  const silenceChanged = recordedQueued || silent.queued || silent.spent.length > 0 || goalsQueued || compactionsQueued;
  finishSilentChats(silent.spent, silent.inspected);
  return silenceChanged || brokerChanged;
}

/** Captures one incarnation for all post-await lifecycle checks. */
async function sweepOwnedSwarm(runId: string, now: number): Promise<boolean> {
  let state = swarmState(runId);
  if (!state.running) {
    return false;
  }

  // The existing broker clock handles attached and detached workers alike.
  const stoppedWorkers: string[] = [];

  // Block is the user's stop for that chat, and a worker whose chat is blocked is not working
  // on this run: every tool it calls is refused and no browser recovery will ever be attempted
  // for it. It is slept here, on every pass, from the durable block alone. It used to be slept
  // only when the chat's silence grant expired — and that grant is process memory. On
  // 2026-09-02 worker-3 was blocked, the app restarted, and the restored run carried it as
  // `active` with no grant left to expire: it held the swarm's slot for an hour, the next
  // prime was refused with AGENTS_BUSY, and the slot came free only when its tab finally
  // closed and the detached clock ran out.
  for (const agent of state.agents) {
    if (agent.role !== 'worker' || !occupiesSlot(agent.state) || !agent.conversationId) continue;
    if (!isChatBlocked(agent.conversationId)) continue;
    const slept = sleepWorker(
      agent.id,
      'The user blocked its chat, so its tools are refused, no browser recovery was attempted and its open turn was abandoned.', runId
    );
    if (!slept) continue;
    if (slept.report) await recordAgentMessage(slept.report, 'sent', slept.info.conversationId);
    stoppedWorkers.push(agent.id);
    finishSilentChats([agent.conversationId]);
  }

  const unresolvedTurns = new Map<string, { turnId: string | null; requestOriginMax: number | null }>();
  await Promise.all(
    state.agents
      .filter(
        (agent) =>
          agent.role === 'worker' &&
          agent.conversationId &&
          (agent.state === 'active' || agent.state === 'detached')
      )
      .map(async (agent) => {
        const session = await findSessionByConversation(agent.conversationId!, { requireUnique: true });
        // A missing/ambiguous durable owner is not terminal evidence. Only a successfully
        // resolved session may say either "this exact turn is still open" or "no turn is open".
        if (session) {
          unresolvedTurns.set(agent.conversationId!, {
            turnId: session.activeTurnId ?? null,
            requestOriginMax: await requestTurnOwnershipCutoff(session.id, agent.conversationId!)
          });
        }
      })
  );
  for (const slept of sleepSilentWorkers(
    now,
    runId,
    id => runningToolProgress(id) !== null || approvalCardWaiting(id, now),
    id => unresolvedTurns.get(id)?.turnId,
    id => unresolvedTurns.get(id)?.requestOriginMax
  )) {
    if (slept.report) await recordAgentMessage(slept.report, 'sent', slept.info.conversationId);
    stoppedWorkers.push(slept.info.id);
  }
  if (stoppedWorkers.length > 0) state = swarmState(runId);

  // Durable terminal evidence can also release a worker before another call arrives.
  // Invited/unbound workers retain their existing bootstrap timeout.
  //
  // Stopping is sleeping. Nothing observed from outside a chat can tell the difference between
  // a worker that has finished for good and one that is between tasks, so this sweep never
  // makes that call: it frees the slot, hands the prime a worker it can wake in the chat it
  // already has, and leaves the ending to the worker's own finish or to the context ceiling.
  // `sleeping`/`waking` rows are skipped because they have already stopped, or are being woken.
  for (const worker of state.agents.filter(
    (agent) => agent.role === 'worker' && (agent.state === 'active' || agent.state === 'detached')
  )) {
    if (!worker.conversationId) continue;
    const proof = await durableQuiescence(worker.conversationId, now);
    if (!swarmRunning(runId) || swarmTransferActive(runId) || inFlightMcpRequests() > 0 || observationWritesInFlight > 0) return false;
    if (!proof.quiescent) continue;

    if (proof.lastOutcome === 'completed') {
      // It answered and stopped. Its own last message is the report, exactly as if it had
      // remembered to call finish, and the worker keeps everything it knows.
      const finished = finishWorkerConversation(
        worker.conversationId,
        'Worker turn completed and remained durably inactive for the orphan grace period.'
      );
      if (finished?.report) {
        await recordAgentMessage(finished.report, 'sent', finished.info.conversationId);
        stoppedWorkers.push(worker.id);
      }
    } else {
      const slept = sleepWorker(
        worker.id,
        proof.ended
          ? 'Its ChatGPT chat was closed and its work has been durably quiet since.'
          : `Its last ChatGPT turn ended ${proof.lastOutcome ?? 'without a completed outcome'} and it has been durably quiet since.`, runId
      );
      if (slept?.report) {
        await recordAgentMessage(slept.report, 'sent', slept.info.conversationId);
        stoppedWorkers.push(worker.id);
      }
    }
  }

  await wakeQueuedStoppedWorkers(stoppedWorkers, runId);

  if (!swarmRunning(runId) || swarmTransferActive(runId) || inFlightMcpRequests() > 0 || observationWritesInFlight > 0) return false;
  return releaseQuiescentRun({}, runId) || stoppedWorkers.length > 0;
}

// -------------------------------------------------------------------- server

/** Lifecycle subscriptions are disposed before restarting the bridge. */
let dropSwarmEndListener: (() => void) | null = null;
let dropSwarmChangeListener: (() => void) | null = null;
let dropGoalChangeListener: (() => void) | null = null;
let dropSessionChangeListener: (() => void) | null = null;
let dropRunningToolListener: (() => void) | null = null;
let staleSwarmTimer: NodeJS.Timeout | null = null;
/** One wake-up on the earliest live silence deadline. See armSilenceSweep(). */
let silenceTimer: NodeJS.Timeout | null = null;
let staleSweepInFlight: Promise<boolean> | null = null;
/**
 * Serializes bridge start/stop transitions while a generation marks the latest desired state.
 *
 * A stop must invalidate an in-progress start immediately so recovery cannot publish/deliver
 * browser work during shutdown. But stop -> immediate start is equally real (rapid settings
 * toggles): that later start must make the queued stop stale rather than joining the cancelled
 * promise or letting the older stop close the newer server. Desired state + epoch gives both
 * directions one arbitration rule; the queue ensures their destructive socket work never races.
 */
let bridgeLifecycleEpoch = 0;
let bridgeDesiredRunning = false;
let bridgeLifecycleQueue: Promise<void> = Promise.resolve();
let bridgeStartRequest: Promise<number | null> | null = null;
let bridgeStopRequest: Promise<void> | null = null;
/**
 * Final app shutdown is terminal; ordinary settings-driven stop/start is not.
 *
 * A renderer IPC handler can already be in flight when Electron enters `will-quit`. If that
 * handler finishes saving settings after shutdown called stopBridge(), its later startBridge()
 * must not become the newest desired state and resurrect the loopback listener during teardown.
 * Keep that one-way process-lifetime fence separate from the reversible desired-state epoch.
 */
let bridgeShutdownRequested = false;
/**
 * True while a bound socket is still reconstructing durable command state.
 *
 * Binding is not publication. Chrome can discover the localhost port the instant listen()
 * succeeds, while restoreCommands() may still be awaiting a broker fsync. No request may read
 * or mutate that half-built command state: doing so can persist a snapshot that silently prunes
 * the other half of an expired revival before its broker transition is durable.
 */
let bridgeRecovering = false;
let bridgeError: string | null = null;
const bridgeDrains = new Set<Promise<void>>();
let dropSpawnRequestListener: (() => void) | null = null;
let dropReviveRequestListener: (() => void) | null = null;
let dropWorkerChatReadyListener: (() => void) | null = null;

function runStaleSwarmSweep(): Promise<boolean> {
  if (staleSweepInFlight) return staleSweepInFlight;
  staleSweepInFlight = sweepStaleSwarm().finally(() => {
    staleSweepInFlight = null;
  });
  return staleSweepInFlight;
}

function enqueueBridgeLifecycle<T>(operation: () => Promise<T>): Promise<T> {
  const run = bridgeLifecycleQueue.then(operation, operation);
  bridgeLifecycleQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export function startBridge(): Promise<number | null> {
  if (bridgeShutdownRequested) return Promise.resolve(null);
  if (bridgeDesiredRunning) {
    if (bridgeStartRequest) return bridgeStartRequest;
    if (server) return Promise.resolve(port);
  }

  bridgeDesiredRunning = true;
  const epoch = ++bridgeLifecycleEpoch;
  const request = enqueueBridgeLifecycle(async () => {
    if (!bridgeDesiredRunning || epoch !== bridgeLifecycleEpoch) return null;
    if (server) return port;
    return startBridgeOnce(epoch);
  });
  bridgeStartRequest = request;
  const clearStartRequest = (): void => {
    if (bridgeStartRequest === request) bridgeStartRequest = null;
  };
  void request.then(clearStartRequest, clearStartRequest);
  return request;
}

async function closeCancelledBridgeStart(instance: http.Server, actual: number | null = null): Promise<null> {
  if (server === instance) server = null;
  if (actual !== null && port === actual) port = null;
  bridgeRecovering = false;
  if (instance.listening) {
    await new Promise<void>((resolve) => instance.close(() => resolve()));
  }
  return null;
}

/** A prepared listener has a real socket, but cannot serve application requests until published. */
function createBridgeListener(): http.Server {
  const instance = http.createServer((req, res) => {
    if (server !== instance || bridgeRecovering || !bridgeDesiredRunning) {
      json(res, 503, { error: 'bridge_recovering', retryable: true }, originOf(req).origin);
      return;
    }
    handle(req, res).catch((err: Error) => {
      logWarn(`bridge request failed: ${err.message}`);
      // A body that is not JSON is the caller's fault, not a fault in the app.
      if (!res.headersSent) {
        if (err.message === 'invalid_json') json(res, 400, { error: 'bad_request' }, originOf(req).origin);
        else if (err.message === 'body_too_large') tooLarge(res, originOf(req).origin);
        else json(res, 500, { error: 'internal' }, originOf(req).origin);
      }
    });
  });
  instance.headersTimeout = 15_000;
  instance.requestTimeout = 30_000;
  return instance;
}

type PreparedBridge = { instance: http.Server; actual: number };

async function prepareBridgeListener(candidates: readonly number[], epoch: number): Promise<PreparedBridge> {
  const instance = createBridgeListener();
  let failure: NodeJS.ErrnoException | undefined;
  for (const candidate of candidates) {
    if (epoch !== bridgeLifecycleEpoch || bridgeShutdownRequested) break;
    if (server && candidate === port) return { instance: server, actual: candidate };
    const bound = await new Promise<boolean>(resolve => {
      const onError = (error: NodeJS.ErrnoException): void => { failure = error; resolve(false); };
      instance.once('error', onError);
      instance.listen(candidate, '127.0.0.1', () => {
        instance.removeListener('error', onError);
        resolve(true);
      });
    });
    if (!bound) continue;
    const address = instance.address();
    const actual = typeof address === 'object' && address ? address.port : candidate;
    instance.on('error', err => logWarn(`bridge server error: ${err.message}`));
    if (epoch === bridgeLifecycleEpoch && !bridgeShutdownRequested) return { instance, actual };
    await drainBridgeListener(instance);
    break;
  }
  if (epoch !== bridgeLifecycleEpoch || bridgeShutdownRequested) throw new Error('Browser bridge change cancelled.');
  if (candidates.length === 1 && failure?.code === 'EADDRINUSE') {
    throw new Error(`Port ${candidates[0]} is already in use (EADDRINUSE).`);
  }
  throw new Error(`Port${candidates.length === 1 ? '' : 's'} ${candidates.join(', ')}: ${failure?.message ?? 'unavailable'}`);
}

function attachBridgeWake(instance: http.Server): void {
  browserWake = attachBrowserWake(instance,
    req => !bridgeRecovering && server === instance && originOf(req).ok,
    async candidate => {
      const stored = await getSecret('bridgeToken');
      return !!stored && stored !== BROWSER_DISCONNECTED && safeEqual(candidate, stored);
    }, changed);
}

/** Called inside the serialized config transaction, with its validated latest proposal. */
export function publishBridgePortChange(next: Config, previous: Config, persist: () => Promise<Config>): Promise<Config> {
  if ((next.ui.browserBridgePort ?? 'auto') === (previous.ui.browserBridgePort ?? 'auto')) return persist();
  const selection = bridgePortSelection(next.ui.browserBridgePort);
  if (selection.overridden) return Promise.reject(new Error('Browser bridge port is controlled by CLF_BRIDGE_PORTS.'));
  return enqueueBridgeLifecycle(async () => {
    if (bridgeShutdownRequested) throw new Error('Browser bridge is shutting down.');
    const epoch = bridgeLifecycleEpoch;
    const prepared = await prepareBridgeListener(selection.candidates, epoch);
    let published = false;
    try {
      if (epoch !== bridgeLifecycleEpoch || bridgeShutdownRequested) throw new Error('Browser bridge change cancelled.');
      const config = await persist();
      // A shutdown during disk publication keeps the saved choice, but never revives the listener.
      if (epoch !== bridgeLifecycleEpoch || bridgeShutdownRequested) return config;
      const old = server;
      if (prepared.instance === old) { published = true; return config; }
      if (!old) {
        bridgeDesiredRunning = true;
        await startBridgeOnce(epoch, prepared);
        published = server === prepared.instance;
        return config;
      }
      browserWake?.dispose();
      browserControl.reset();
      if (browserPresenceTimer) clearTimeout(browserPresenceTimer);
      browserPresenceTimer = null;
      lastSeenAt = null;
      if (externalExtension) externalExtension.seenAt = null;
      cosExtensionSeenAt = null;
      clearCompanionDiagnostics();
      server = prepared.instance;
      port = prepared.actual;
      bridgeError = null;
      attachBridgeWake(server);
      published = true;
      // Draining cannot hold the config queue: an admitted old request may itself save settings.
      const drain = drainBridgeListener(old);
      bridgeDrains.add(drain);
      void drain.finally(() => bridgeDrains.delete(drain));
      deliver();
      changed();
      logInfo(`bridge listening on 127.0.0.1:${port}`);
      return config;
    } finally {
      if (!published && prepared.instance !== server) await drainBridgeListener(prepared.instance);
    }
  });
}

async function startBridgeOnce(epoch: number, prepared?: PreparedBridge): Promise<number | null> {
  bridgeRecovering = true;
  try {
    prepared ??= await prepareBridgeListener(bridgePortSelection(getConfig().ui.browserBridgePort).candidates, epoch);
  } catch (error) {
    bridgeRecovering = false;
    if (epoch === bridgeLifecycleEpoch && !bridgeShutdownRequested) {
      bridgeError = error instanceof Error ? error.message : String(error);
      logWarn(bridgeError);
      changed();
    }
    return null;
  }
  const { instance, actual } = prepared;
  if (epoch !== bridgeLifecycleEpoch) return closeCancelledBridgeStart(instance, actual);
  server = instance;
  port = actual;
  // Commands from the previous run come back first, so a bootstrap that has already
  // failed three times keeps its history. Registering the spawn handler then replays
  // any worker chat the broker is still owed — a run restored from disk at startup
  // has nobody to ask until this moment — and queue() folds a replayed worker into
  // the restored command for the same worker rather than opening a second tab.
  await restoreChatsAtOnce().catch(() => undefined);
  try {
    await restoreCommands();
  } catch (err) {
    // Recovery is part of opening the bridge, not best-effort work after it. In particular,
    // an expired revival cannot be pruned until its broker half is durably stopped. Leaving
    // the loopback server published after that barrier failed creates a half-started bridge:
    // later startBridge() calls see `server` and never retry recovery, while unrelated queue
    // writes can erase the only durable revival row. Close this socket and make the next
    // start perform recovery from the same durable files again.
    if (server === instance) server = null;
    if (port === actual) port = null;
    bridgeRecovering = false;
    await new Promise<void>((resolve) => instance.close(() => resolve()));
    logWarn(`bridge startup recovery failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  // A stop can arrive while durable command recovery awaits disk/broker state. Recovery may
  // finish for consistency, but it must not cross the publication boundary afterwards: no
  // replay listeners, no timers, and especially no browser delivery belong to a stopped app.
  if (epoch !== bridgeLifecycleEpoch) return closeCancelledBridgeStart(instance, actual);
  // A settings-driven stop/start is not a process restart: the in-memory commands survive,
  // so restoreCommands() quite correctly skips their durable duplicates. stopBridge(),
  // however, cleared their memory-only deadline timers. Re-arm those retained leases from
  // their durable claimedAt before delivery is allowed to inspect the queue; otherwise an
  // expired lease looks queued again and can open the same bootstrap a second time, while
  // a still-live lease can sit forever with no timer to end it.
  rearmRetainedCommandDeadlines();
  dropSwarmChangeListener?.();
  dropSwarmChangeListener = onSwarmChange(retireInactiveWorkerRecovery);
  retireInactiveWorkerRecovery();
  dropGoalChangeListener?.();
  dropGoalChangeListener = onGoalChange((change) => {
    notifyBrowserActivity(change?.conversationId, change?.streaming === true);
    if (change?.reached) void releaseTabsOfEndedRun(change.reached, 'Goal reached', true);
  });
  dropSessionChangeListener?.();
  dropSessionChangeListener = onNonExtensionSessionChange((change) => {
    if (!bridgeDesiredRunning || !server || !browserWakeConnected()) return;
    if (change.allTranscripts) {
      notifyBrowserActivity();
      return;
    }
    for (const sessionId of change.sessionIds ?? []) {
      const target = liveConversations().find((entry) => entry.sessionId === sessionId)?.conversationId;
      if (target) notifyBrowserActivity(target);
    }
  });
  dropRunningToolListener?.();
  dropRunningToolListener = onRunningToolChange((conversationId) => {
    notifyBrowserActivity(conversationId);
    // A release that waited for the last running tool call goes ahead now (#2286).
    if (tabReleaseWaiting.size) retryWaitingTabReleases(conversationId);
  });
  dropSpawnRequestListener?.();
  dropSpawnRequestListener = onSpawnRequest((workers) => {
    for (const worker of workers) queueWorkerBootstrap(worker.id, worker.task, worker.model, worker.reasoningEffort, worker.runId);
  });
  // The same replay contract for waking a worker that already has a chat. A run restored
  // from disk can hold a worker left in `waking` by a crash mid-revival; registering here
  // is the first moment anything can reopen that tab for it.
  dropReviveRequestListener?.();
  dropReviveRequestListener = onReviveRequest((revivals: WorkerRevival[]) => {
    for (const revival of revivals) {
      // Restore a chat archived here before queuing more work for its worker.
      if (!readyForWake(revival.conversationId)) continue;
      queueWorkerRevival(revival.id, revival.conversationId, revival.messageIds, revival.runId);
    }
  });
  dropWorkerChatReadyListener?.();
  dropWorkerChatReadyListener = onWorkerChatReady((conversationId) => {
    for (const revival of pendingWorkerRevivals()) {
      if (revival.conversationId === conversationId) queueWorkerRevival(revival.id, revival.conversationId, revival.messageIds, revival.runId);
    }
  });
  // When a run ends — cleared in the app, finished, or taken over by another chat —
  // its worker chats must stop existing everywhere at once. A queued bootstrap that
  // outlives its run is a tab that opens later, introduces itself as a worker of
  // something that is gone, and cannot join.
  //
  // `onSwarmEnd` keeps a set of listeners, so the disposer is held and released on
  // stop. Without that, a settings save that stops and starts the bridge left the
  // previous listener registered and the next run end cancelled commands and typed
  // stop notices once per restart the app had ever done.
  dropSwarmEndListener?.();
  dropSwarmEndListener = onSwarmEnd((reason, _retired, runId) => {
    // Cancelling the queue stops the worker chats that have not opened yet. The ones
    // already open are not typed into: driving somebody's conversation to tell it to
    // stop is a second control channel, and the app has no business writing into a chat
    // it did not open for this. A worker whose run is gone finds that out the moment it
    // calls the connector, which is the only place it can act from anyway.
    cancelWorkerCommands(reason, undefined, runId);
  });
  if (staleSwarmTimer) clearInterval(staleSwarmTimer);
  // A stopped bridge is not a sleeping computer: the first tick of a new timer measures no gap.
  lastRecoverySweepTickAt = 0;
  staleSwarmTimer = setInterval(() => {
    noteRecoverySweepTick(Date.now());
    void runStaleSwarmSweep().catch((err: Error) => logWarn(`stale swarm sweep failed: ${err.message}`));
    void retryUnclaimedBrowserInputs().catch((err: Error) => logWarn(`unclaimed browser input recovery failed: ${err.message}`));
  }, STALE_SWARM_SWEEP_MS);
  staleSwarmTimer.unref?.();
  // A failed pickup can predate bridge startup. Run one pass now as well as on the
  // maintenance cadence; retryUnclaimedInput owns the exact same-row safety checks.
  void retryUnclaimedBrowserInputs().catch((err: Error) => logWarn(`unclaimed browser input recovery failed: ${err.message}`));
  // The recorder decides when a call is Unattributed; this owns what that is worth.
  setCallAttributionListener(noteCallAttribution);
  // Restored obligations get their first pickup grace from serving startup,
  // not module evaluation. Their durable acceptance still owns expiry.
  pickupWatchFloor = Date.now();
  compactionWatchFloor = pickupWatchFloor;
  bridgeRecovering = false;
  // Anything restored from the previous run goes out now rather than waiting for a
  // browser to come and ask.
  attachBridgeWake(instance);
  bridgeError = null;
  deliver();
  logInfo(`bridge listening on 127.0.0.1:${actual}`);
  changed();
  return actual;
}

let unclaimedInputSweep: Promise<void> | null = null;
/** Recover only a fresh, confirmed pre-Send browser pickup timeout; never recreate a prompt. */
function retryUnclaimedBrowserInputs(): Promise<void> {
  if (unclaimedInputSweep) return unclaimedInputSweep;
  const pass = (async () => {
    const inputs = await listInputs();
    for (const row of inputs) {
      if (row.state !== 'failed' || row.error !== 'Not sent: the browser did not pick up this message within 60 seconds.' ||
          !row.sessionId || !row.conversationId || !recoveryInputAllowed(row.sessionId, row.conversationId)) continue;
      const retried = await retryUnclaimedInput(row.id);
      if (!retried) continue;
      logInfo(`recovery monitor: requeued the same never-authorized browser input ${row.id}`);
      const stillOwned = async (): Promise<boolean> => {
        if (!bridgeDesiredRunning || !server || !recoveryInputAllowed(row.sessionId!, row.conversationId!)) return false;
        const [latestRows, session] = await Promise.all([listInputs(), getSession(row.sessionId!)]);
        const latest = latestRows.find(entry => entry.id === row.id);
        return !!session && session.conversationId === row.conversationId && latest?.state === 'queued' &&
          latest.pickupRetryCount === 1 && latest.sendAuthorizedAt === undefined && latest.deliveredAt === undefined;
      };
      try {
        await wakeBrowserUrl(`https://chatgpt.com/c/${encodeURIComponent(row.conversationId)}`, false,
          getConfig().ui.backgroundChats === true, { current: stillOwned });
      } catch (error) {
        logWarn(`recovered browser input ${row.id} remains queued because its chat could not be opened: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  })();
  unclaimedInputSweep = pass;
  const clear = () => { if (unclaimedInputSweep === pass) unclaimedInputSweep = null; };
  void pass.then(clear, clear);
  return pass;
}

function drainBridgeListener(instance: http.Server): Promise<void> {
  if (!instance.listening) return Promise.resolve();
  return new Promise<void>((resolve) => {
    // Stop admission and drain accepted extension writes. Abruptly destroying sockets here
    // could lose an /events or /closed item after Chrome had already handed it to the app.
    // Keep shutdown bounded because a wedged localhost client must not pin Electron forever.
    let settled = false;
    const force = setTimeout(() => {
      if (settled) return;
      // Force first, report second: what breaks the deadlock must not sit behind a call that
      // can throw. See the same ordering, and the same reason, in mcp/server.ts.
      instance.closeAllConnections();
      logWarn('bridge drain timed out after 15s; forcing remaining connections closed');
    }, 15_000);
    force.unref?.();
    // One sweep is not enough. Chrome holds its keep-alive socket open between polls, so a
    // connection that is merely *between* requests when stop is called is idle a millisecond
    // later and would otherwise sit here until the 15s force. Sweeping repeatedly retires each
    // socket the moment its in-flight request finishes, which is the drain that was intended.
    const sweep = setInterval(() => instance.closeIdleConnections?.(), 100);
    sweep.unref?.();
    instance.closeIdleConnections?.();
    instance.close(() => {
      settled = true;
      clearInterval(sweep);
      clearTimeout(force);
      resolve();
    });
  });
}

export async function stopBridge(): Promise<void> {
  if (!bridgeDesiredRunning && bridgeStopRequest) return bridgeStopRequest;

  // Invalidate first, before waiting in the lifecycle queue. The currently executing start sees
  // this epoch change at its next await boundary and closes itself before replay/delivery.
  bridgeDesiredRunning = false;
  const epoch = ++bridgeLifecycleEpoch;
  const request = enqueueBridgeLifecycle(async () => {
    // A newer start is the latest user/runtime intent. Do not let this older queued stop close the
    // server that request is keeping (or is about to bring) up.
    if (bridgeDesiredRunning || epoch !== bridgeLifecycleEpoch) return;
    const instance = server;
    if (!instance) { await Promise.all(bridgeDrains); return; }
    browserWake?.dispose();
    browserWake = null;
    browserControl.reset();
    if (browserPresenceTimer) clearTimeout(browserPresenceTimer);
    browserPresenceTimer = null;
    server = null;
    port = null;
    // A stopped listener cannot currently see the extension. Require one fresh authenticated
    // request after the next start rather than carrying a recent sighting across bridge lifetimes.
    lastSeenAt = null;
    if (externalExtension) externalExtension.seenAt = null;
    cosExtensionSeenAt = null;
    clearCompanionDiagnostics();
    for (const command of commands) {
      if (command.timer) clearTimeout(command.timer);
      command.timer = null;
    }
    dropSwarmEndListener?.();
    dropSwarmEndListener = null;
    dropSwarmChangeListener?.();
    dropSwarmChangeListener = null;
    dropGoalChangeListener?.();
    dropGoalChangeListener = null;
    dropSessionChangeListener?.();
    dropSessionChangeListener = null;
    dropRunningToolListener?.();
    dropRunningToolListener = null;
    clearActivityWakes();
    dropSpawnRequestListener?.();
    dropSpawnRequestListener = null;
    dropReviveRequestListener?.();
    dropReviveRequestListener = null;
    dropWorkerChatReadyListener?.();
    dropWorkerChatReadyListener = null;
    if (staleSwarmTimer) clearInterval(staleSwarmTimer);
    staleSwarmTimer = null;
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = null;
    setCallAttributionListener(null);
    clearUnattributedIncident();
    await Promise.all([drainBridgeListener(instance), ...bridgeDrains]);
    logInfo('bridge stopped');
    changed();
  });
  bridgeStopRequest = request;
  try {
    await request;
  } finally {
    if (bridgeStopRequest === request) bridgeStopRequest = null;
  }
}

/** Final app teardown: stop the bridge and permanently reject later starts in this process. */
export function shutdownBridge(): Promise<void> {
  bridgeShutdownRequested = true;
  return stopBridge();
}

// ------------------------------------------------------------------ commands

function specKey(spec: CommandSpec): string {
  if (spec.type === 'stop') return `stop:${spec.sessionId}:${spec.turnId}`;
  if (spec.type === 'worker') return `worker:${spec.runId}:${spec.agent}`;
  if (spec.type === 'revive') return `revive:${spec.runId}:${spec.agent}`;
  return `resume:${spec.sessionId}`;
}

const commandPhase = (command: Command): CommandPhase => (command.claimedAt === null ? 'queued' : 'leased');

function durableCommand(command: Command): DurableCommandRecord {
  return {
    id: command.id,
    spec: command.spec,
    createdAt: command.createdAt,
    phase: commandPhase(command),
    claimedAt: command.claimedAt,
    owner: command.owner,
    lastError: command.lastError
  };
}

function pruneReceipts(now = Date.now()): void {
  commandReceipts = commandReceipts
    .filter((receipt) => now - receipt.completedAt <= COMMAND_TTL_MS)
    .slice(-MAX_COMMAND_RECEIPTS);
}

function commandSnapshot(options: {
  commandOverride?: { command: Command; record: DurableCommandRecord };
  removeCommandId?: string;
  addReceipt?: CommandReceipt;
} = {}): DurableCommandSnapshot {
  const { commandOverride, removeCommandId, addReceipt } = options;
  const snapshotCommands = [
    ...commands,
    ...[...commandRetirementsAwaitingBroker.values()].filter(
      (held) => !commands.some((command) => command.id === held.id)
    )
  ];
  const records = snapshotCommands
    .filter((command) => command.id !== removeCommandId)
    .map((command) =>
      commandOverride?.command === command ? commandOverride.record : durableCommand(command)
    );
  let receipts = commandReceipts.filter((receipt) => Date.now() - receipt.completedAt <= COMMAND_TTL_MS);
  if (addReceipt) {
    receipts = [...receipts.filter((receipt) => receipt.id !== addReceipt.id), addReceipt];
  }
  receipts = receipts.slice(-MAX_COMMAND_RECEIPTS);
  return { version: 4, commands: records, receipts };
}

function persistCommands(): void {
  if (commandWrites.size) {
    // Never capture a stale full-ledger snapshot while a lease/receipt is staged.
    void Promise.allSettled([...commandWrites.values()]).then(() => persistCommands());
    return;
  }
  writeDurableSoon(COMMANDS_STATE, commandSnapshot());
}

/** Browser operations are independent; their shared durable ledger commits serially. */
async function writeCommandTransition(command: Command, transition: () => Promise<boolean>): Promise<boolean> {
  if (commandWrites.size) {
    await Promise.allSettled([...commandWrites.values()]);
    return writeCommandTransition(command, transition);
  }
  const work = Promise.resolve().then(transition);
  commandWrites.set(command.id, work);
  try { return await work; }
  finally {
    if (commandWrites.get(command.id) === work) commandWrites.delete(command.id);
  }
}

/** A fresh-turn Stop the person's own Stop takes over: saved without its mark (CodeRabbit on #1954). */
async function withdrawStopRotation(command: Command): Promise<boolean> {
  return writeCommandTransition(command, async () => {
    if (!commands.includes(command) || command.spec.type !== 'stop' || !command.spec.rotation) return true;
    const { rotation: _rotation, ...spec } = command.spec;
    command.spec = spec;
    try {
      await writeDurableNow(COMMANDS_STATE, commandSnapshot());
      return true;
    } catch (err) {
      persistCommands();
      logWarn(`bridge: could not save the person's Stop over ${specKey(command.spec)} — ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  });
}

async function persistCommandLease(
  command: Command,
  owner: string | null,
  claimedAt: number,
  allowOwnerTakeover = false
): Promise<boolean> {
  return writeCommandTransition(command, async () => {
    if (!commands.includes(command)) return false;
    if (owner !== null && command.owner !== null && command.owner !== owner && !allowOwnerTakeover) return false;
    const record: DurableCommandRecord = {
      ...durableCommand(command),
      phase: 'leased',
      claimedAt,
      owner
    };
    try {
      await writeDurableNow(COMMANDS_STATE, commandSnapshot({ commandOverride: { command, record } }));
    } catch (err) {
      // The staged lease did not become authoritative. Supersede durable.ts's retained failed
      // generation with the still-authoritative queued/current snapshot so a background retry
      // can never open a lease the bridge itself rejected.
      persistCommands();
      logWarn(`bridge: could not persist the lease for ${specKey(command.spec)} — ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    if (!commands.includes(command)) return false;
    command.claimedAt = claimedAt;
    command.owner = owner;
    return true;
  });
}

type RevivalRedeemResult = 'ok' | 'stale' | 'taken' | 'broker-not-durable' | 'lease-not-durable';

/**
 * Makes `/commands/redeem` the wake arbitration cut, including process crashes.
 *
 * There are two durable files in this transaction and therefore only one safe write order.
 * The broker's `waking + revivable=false` claim goes first: after it is on disk, an MCP call
 * from the old server-side turn can no longer steal the wake. Only then is this browser
 * document written as the durable command owner, and only after both writes does the route
 * return the prime's text. A crash between the writes therefore leaves a claimed broker wake
 * but no browser that has received the payload; a retry may finish leasing it safely. A crash
 * after the owner write restores both halves and only that owner can receive the payload.
 *
 * The per-command gate closes the live two-redeemer version of the same split. Without it, two
 * requests could both observe the idempotent broker claim while the first durability write was
 * in flight and race for the later command lease.
 */
async function persistRevivalRedeem(
  command: Command,
  client: string,
  claimedAt: number
): Promise<RevivalRedeemResult> {
  const earlier = commandRedeems.get(command.id);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Publish our own gate *before* waiting. A third redeemer must queue behind this request,
  // rather than observing the same predecessor and resuming beside us when it completes.
  commandRedeems.set(command.id, gate);
  try {
    if (earlier) await earlier;
    if (!commands.includes(command)) return 'stale';
    if (command.owner && command.owner !== client) return 'taken';
    if (command.spec.type !== 'revive') return 'stale';

    // Re-check after waiting for a prior redeemer. An MCP call is allowed to win only before
    // the browser-owned broker claim is installed.
    const revival = revivalFor(command.spec.agent, command.spec.runId);
    if (!revival || revival.conversationId !== command.spec.conversationId) return 'stale';
    if (!claimWorkerRevival(command.spec.agent, command.spec.conversationId, command.spec.runId)) return 'stale';

    let brokerDurable = false;
    try {
      brokerDurable = await persistCriticalSwarmNow();
    } catch (err) {
      logWarn(
        `bridge: could not persist the broker claim for ${specKey(command.spec)} — ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!brokerDurable) {
      // No browser payload has escaped. Restore the pre-claim arbitration state and supersede
      // any failed durable generation with that safe snapshot. If storage itself remains down,
      // the command is still not handed out; a later retry/restart can recover from either safe
      // durable side without duplicate injection.
      if (rollbackWorkerRevivalClaim(command.spec.agent, command.spec.conversationId, command.spec.runId)) {
        try {
          await persistCriticalSwarmNow();
        } catch (err) {
          logWarn(
            `bridge: could not persist rollback of ${specKey(command.spec)} claim — ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
      return 'broker-not-durable';
    }

    if (!(await persistCommandLease(command, client, claimedAt))) {
      // Do NOT roll the broker claim back here. It is already the authoritative durable cut.
      // Keeping the worker browser-owned prevents an MCP call from taking the queued text while
      // the same page retries the owner write. If a different page already owns the lease, that
      // owner remains the only one allowed to finish the wake.
      if (command.owner && command.owner !== client) return 'taken';
      return 'lease-not-durable';
    }
    return 'ok';
  } finally {
    release();
    if (commandRedeems.get(command.id) === gate) commandRedeems.delete(command.id);
  }
}

function receiptFor(id: string): CommandReceipt | null {
  pruneReceipts();
  return commandReceipts.find((receipt) => receipt.id === id) ?? null;
}

function receiptReply(receipt: CommandReceipt): Record<string, unknown> {
  return {
    ok: true,
    final: true,
    committed: receipt.committed,
    outcome: receipt.outcome,
    conversationId: receipt.conversationId,
    error: receipt.error
  };
}

async function finalizeCommand(command: Command, receipt: CommandReceipt): Promise<boolean> {
  return writeCommandTransition(command, async () => {
    if (!commands.includes(command)) return receiptFor(receipt.id) !== null;
    try {
      // The receipt and command retirement are one durable state transition. Publishing either
      // side in memory first recreates the lost-response ambiguity this tombstone exists to end.
      await writeDurableNow(COMMANDS_STATE, commandSnapshot({ removeCommandId: command.id, addReceipt: receipt }));
    } catch (err) {
      persistCommands();
      logWarn(`bridge: could not persist the final receipt for ${specKey(command.spec)} — ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    if (command.timer) clearTimeout(command.timer);
    command.timer = null;
    commands = commands.filter((entry) => entry !== command);
    commandReceipts = [...commandReceipts.filter((entry) => entry.id !== receipt.id), receipt].slice(-MAX_COMMAND_RECEIPTS);
    // A fresh-turn Stop the page could not send protects nothing any more: no stop and no continue
    // follow, so its chat's calls run again at once (CodeRabbit on #1954). A Stop that went out keeps
    // the fence until its stopped end is processed, which files the continue.
    if (receipt.outcome === 'terminal-failure' && command.spec.type === 'stop' && command.spec.rotation &&
        rotationFenceTurn(command.spec.conversationId) === command.spec.turnId) {
      void clearRotationFence(command.spec.conversationId);
      logInfo(`turn rotation: ${command.spec.conversationId} — the page could not stop turn ${command.spec.turnId}; its calls run again and no fresh turn follows`);
    }
    changed();
    return true;
  });
}

function queue(spec: CommandSpec): Command {
  const key = specKey(spec);
  const existing = commands.find((command) => specKey(command.spec) === key);
  if (existing) {
    // The same bootstrap arriving twice — a restart re-requesting a worker whose chat was
    // never bound, or the user pressing Compact & Resume again — is one job, not two tabs.
    const superseded = JSON.stringify(existing.spec) !== JSON.stringify(spec);
    if (superseded) {
      // Only a genuinely different bootstrap restarts the clock and takes the lease back.
      // An identical repeat must leave the claim alone: releasing it would let the
      // deliver() that follows open a second tab for a chat that is already opening,
      // which is precisely the storm of duplicate chats this queue exists to prevent.
      existing.createdAt = Date.now();
      existing.claimedAt = null;
      // Any page that redeemed the previous payload no longer owns the replacement. Current
      // pages echo their document client on ACK, so a late result from that old payload is
      // refused by /commands/ack rather than applied to this newer one.
      existing.owner = null;
      if (existing.timer) clearTimeout(existing.timer);
      existing.timer = null;
      // A newer handoff for the same chat replaces the older one in place. The queued job
      // stays one job — what changes is which handoff the fresh chat will be told to resume
      // — and its deadline starts again from this delivery, because this is new work.
      existing.spec = spec;
      existing.lastError = null;
      // New work: the send check's hold and answer were about the payload it replaced.
      delete existing.sendCheck;
    }
    changed();
    persistCommands();
    return existing;
  }
  const command: Command = {
    id: randomBytes(8).toString('hex'),
    spec,
    createdAt: Date.now(),
    claimedAt: null,
    timer: null,
    lastError: null,
    owner: null
  };
  commands.push(command);
  if (commands.length > MAX_COMMANDS) {
    // Through drop(), never a raw shift.
    //
    // A queued command is not just a row in an array: a worker command owns an `invited`
    // agent slot that only ever ends when something ends it, and a resume command owns a
    // job the page is sitting there waiting on. Shifting one out left both behind — the
    // worker counted towards the limit and held the single in-flight agent bootstrap so
    // nothing after it could open, and the resume job stayed `busy` with no command left
    // to finish it, which disables Compact & resume until the app restarts. Overflow is
    // rare, which is exactly why it must not be the one path that skips the cleanup.
    const oldest = commands[0];
    if (oldest) drop(oldest, 'the command queue was full and this was the oldest entry in it');
  }
  changed();
  persistCommands();
  return command;
}

// --------------------------------------------------------------- resume jobs

/**
 * One press of Compact & Resume, followed from the press to the fresh chat.
 *
 * The button used to be fire-and-forget, and the browser half guessed when it was done
 * by waiting a second and a half. A real compaction runs for minutes, so the user got an
 * enabled button back long before anything happened, pressed it again, and every press
 * became its own handoff and its own fresh tab — tabs that then arrived minutes later,
 * several at once. The job is the thing the page waits on instead of guessing: one per
 * session, from the press until the fresh chat has actually been opened, failed or been
 * cancelled.
 */
export type ResumeStage =
  /** ChatGPT was asked for the brief and has not finished writing it yet. */
  | 'handoff-pending'
  | 'opening'
  | 'waiting-for-browser'
  | 'done'
  | 'failed';

/**
 * What the page is told about a Compact & Resume in flight.
 *
 * Derived, never stored. The continuation transaction is the state — it knows whether a
 * brief exists, whether a replacement chat has claimed it and whether the move landed — and
 * this reads it, adding only the one thing the transaction cannot know: whether the browser
 * has actually been given the command yet. A job record of its own was a second copy of that
 * state, and the two could disagree about whether a session had moved.
 */
export interface ResumeJobView {
  sessionId: string;
  token: string;
  stage: ResumeStage;
  handoffReason: ContinuationView['handoffReason'];
  startedAt: number;
  /** True only for a threshold-triggered ticket; Auto Off may cancel only these. */
  automatic: boolean;
  /** True while the button must stay disabled. */
  busy: boolean;
  handoffId: string | null;
  sourceSend: {
    state: ContinuationSendState;
    messageId: string | null;
  };
  destinationSend: {
    state: ContinuationSendState;
    conversationId: string | null;
    messageId: string | null;
  };
  error: string | null;
}

const RUNNING_STAGES = new Set<ResumeStage>(['handoff-pending', 'opening', 'waiting-for-browser']);

/**
 * The token of the last continuation opened for a session.
 *
 * The transaction itself is the state; this is only how the bridge finds it again, and it is
 * how a *finished* one can still be reported once — `continuationForSession` answers about
 * open transactions only, which is right for everything that acts on one, but a page polling
 * every two seconds still has to be told "that finished" rather than "there is nothing".
 */
const sessionTokens = new Map<string, string>();

function rememberToken(sessionId: string, token: string): void {
  sessionTokens.set(sessionId, token);
  if (sessionTokens.size > 50) {
    const oldest = sessionTokens.keys().next();
    if (!oldest.done) sessionTokens.delete(oldest.value);
  }
}

/** The job for a session, if there is one worth telling the page about. */
export function resumeJobFor(sessionId: string): ResumeJobView | null {
  const token = sessionTokens.get(sessionId);
  const entry = continuationForSession(sessionId) ?? (token ? continuationByToken(token) : null);
  if (!entry) return null;
  const command = commands.find((cmd) => cmd.spec.type === 'resume' && cmd.spec.sessionId === sessionId);
  const stage: ResumeStage =
    entry.state === 'committed'
      ? 'done'
      : entry.state === 'aborted'
        ? 'failed'
        : entry.state === 'awaiting-summary'
          ? 'handoff-pending'
          : command && !isLeased(command) && !openInBrowser
            ? 'waiting-for-browser'
            : 'opening';
  return {
    sessionId,
    token: entry.token,
    stage,
    handoffReason: entry.handoffReason,
    startedAt: entry.openedAt,
    automatic: entry.automatic,
    busy: RUNNING_STAGES.has(stage),
    handoffId: entry.handoffId,
    sourceSend: entry.sourceSend,
    destinationSend: entry.destinationSend,
    error: entry.error
  };
}

/**
 * The context-window settings the composer needs, as one object.
 *
 * Both numbers the meter can fill against, plus whether anything acts on them. `warn` and
 * `limit` are the lines the app already draws in its own session view; `threshold` is the
 * one the user set for automatic compaction, and it only means anything while `auto` is
 * on. The page decides which to show, but it is not allowed to invent any of them.
 */
function contextView(autoAllowed = true): {
  auto: boolean;
  threshold: number;
  warn: number;
  limit: number;
} {
  const config = getConfig();
  return {
    auto: autoAllowed && automaticCompactionAllowed(),
    threshold: config.compaction.autoTokens,
    warn: config.sessions.advisoryTokens,
    limit: config.sessions.limitTokens
  };
}

/**
 * Stops waiting on a session's resume and withdraws the replacement chat.
 *
 * The deliberate escape hatch: a compaction that will never finish, or a resume the user
 * changed their mind about, must not leave a tab to be opened later "when ChatGPT is next in
 * front of me" — which is exactly how the user ended up closing five chats. Aborting the
 * transaction is what makes a brief still being written land nowhere, and the session stays
 * attached to the chat it is in.
 */
export function cancelResume(sessionId: string): boolean {
  const token = sessionTokens.get(sessionId);
  const entry = token ? continuationByToken(token) : continuationForSession(sessionId);
  const aborted = entry ? abortContinuation(entry.token, 'cancelled') : false;
  const queued = commands.find((command) => command.spec.type === 'resume' && command.spec.sessionId === sessionId);
  const afterAbort = entry ? continuationByToken(entry.token) : null;
  if (!aborted && (afterAbort?.state === 'committing' || afterAbort?.state === 'committed')) {
    // The durable transaction crossed its abort boundary. Removing its transport here would
    // make the UI say "cancelled" while A→B is still landing (or already landed), and would
    // destroy the only command id a lost ACK can use to recover its final receipt.
    return false;
  }
  if (queued) {
    commands = commands.filter((command) => command !== queued);
    if (queued.timer) clearTimeout(queued.timer);
    queued.timer = null;
    persistCommands();
    logInfo(`bridge: cancelled the queued fresh chat for ${sessionId}`);
  }
  if (!aborted && !queued) return false;
  changed();
  return true;
}

/**
 * Durable cancellation used by the HTTP/UI path. The continuation abort is persisted first;
 * only then is its browser transport retired. That ordering makes a crash between the two
 * safe: restoreCommands refuses a resume whose authoritative continuation is already aborted.
 */
export async function cancelResumeNow(sessionId: string, onlyWhileDestination?: readonly ContinuationSendState[],
  /** Why the ticket ended, as the timeline's note says it. */
  reason = 'cancelled', onlyWhileSource?: readonly ContinuationSendState[],
  expected?: Pick<ContinuationView, 'token' | 'state' | 'handoffReason'>): Promise<boolean> {
  const token = sessionTokens.get(sessionId);
  const entry = continuationForSession(sessionId) ?? (token ? continuationByToken(token) : null);
  const queued = commands.find((command) => command.spec.type === 'resume' && command.spec.sessionId === sessionId &&
    (!entry || command.spec.token === entry.token)) ?? null;

  if (expected && (!entry || entry.token !== expected.token || entry.state !== expected.state ||
      entry.handoffReason !== expected.handoffReason)) return false;
  if (entry?.state === 'committing' || entry?.state === 'committed') return false;
  let aborted = false;
  if (entry && entry.state !== 'aborted') {
    aborted = await abortContinuationNow(entry.token, reason, onlyWhileDestination, onlyWhileSource, expected);
    // A guarded cancel that was refused leaves the ticket and its queued command as they are.
    if ((onlyWhileDestination || onlyWhileSource || expected) && !aborted) return false;
    const afterAbort = continuationByToken(entry.token);
    if (!aborted && (afterAbort?.state === 'committing' || afterAbort?.state === 'committed')) return false;
  }
  if (!entry && !queued) return false;

  if (queued) {
    if (queued.timer) clearTimeout(queued.timer);
    queued.timer = null;
    try {
      await writeDurableNow(COMMANDS_STATE, commandSnapshot({ removeCommandId: queued.id }));
    } catch (err) {
      // The semantic abort already landed. Keeping the failed removal generation queued for
      // durable.ts retry is safe, and the in-memory transport must still disappear immediately.
      logWarn(`bridge: resume ${sessionId} was aborted but its command retirement will retry — ${err instanceof Error ? err.message : String(err)}`);
    }
    commands = commands.filter((command) => command !== queued);
    logInfo(`bridge: cancelled the queued fresh chat for ${sessionId}`);
  }
  if (!aborted && entry?.state !== 'aborted' && !queued) return false;
  if (entry) {
    if (compactionWatch.get(entry.from)?.token === entry.token) compactionWatch.delete(entry.from);
    const repair = repairsInFlight.get(entry.from);
    if (repair?.reason === 'compaction' && repair.episode.startsWith(`compaction:${entry.token}:`)) repairsInFlight.delete(entry.from);
  }
  changed();
  return true;
}

/** Explicit Cancel is the user's escape hatch, not automatic Stop or Auto Off.
 * Abandon even an ambiguous native send, but never undo a confirmed destination
 * receipt or commit. A click already granted may still reach the provider; the
 * aborted token cannot bind a late receipt or reopen the destination. */
async function cancelExplicitCompactionNow(sessionId: string, conversationId: string): Promise<boolean> {
  const entry = continuationForSession(sessionId);
  if (!entry) return (await getSession(sessionId))?.conversationId === conversationId;
  if (entry.from !== conversationId) return false;
  const cancelled = await cancelResumeNow(sessionId,
    ['not-attempted', 'attempted-unresolved', 'dispatched-unresolved'], 'cancelled', undefined, entry);
  if (!cancelled) logInfo(`bridge: explicit compaction cancellation refused for ${sessionId}: ticket advanced or replacement receipt confirmed`);
  return cancelled;
}

/** Stop, Auto Off and switching summaries must not revoke a native Send that has
 * already been authorized. A confirmed source Send is safe to retire while the
 * destination has not yet been authorized; an unresolved source Send is not. */
async function cancelResumeBeforeDispatchNow(sessionId: string): Promise<boolean> {
  const beforeDestination: readonly ContinuationSendState[] = ['not-attempted', 'attempted-unresolved'];
  const safeSource: readonly ContinuationSendState[] = ['not-attempted', 'attempted-unresolved', 'sent'];
  return cancelResumeNow(sessionId, beforeDestination, 'cancelled', safeSource);
}

/** Auto Off owns only threshold-created tickets; manual Compact & Resume remains explicit. */
async function cancelAutomaticResumesNow(sessionId?: string): Promise<number> {
  let cancelled = 0;
  for (const entry of pendingContinuations()) {
    if (!entry.automatic || entry.handoffReason === 'maximum length recovery') continue;
    if (sessionId && entry.sessionId !== sessionId) continue;
    if (await cancelResumeBeforeDispatchNow(entry.sessionId)) cancelled += 1;
  }
  return cancelled;
}

/**
 * Queues the bootstrap for a worker chat.
 *
 * Called by the broker through onSpawnRequest. Nothing about identity is passed in or
 * stored: the chat this opens is bound to the slot by the extension's report, and the
 * recovery key exists only if the user asks the app for one after that has failed.
 */
export function queueWorkerBootstrap(agent: string, task: string, model: string | null, reasoningEffort: ReasoningEffort | null, runId: string): BridgeCommand | null {
  // A worker bootstrap is authority for one concrete broker incarnation. There is no safe
  // meaning for one outside a run, and manufacturing an unscoped command here is exactly how
  // stale durable work later becomes somebody else's `worker-1`.
  if (!runId || !swarmRunning(runId)) return null;
  const command = queue({ type: 'worker', agent, task, model, reasoningEffort, runId });
  // Start the clock at broker admission, exactly as a revival does. A bootstrap that never
  // reaches a page is the case that has no other clock at all.
  armDeadline(command);
  deliver();
  return describe(command, null);
}

/**
 * Queues the reopening of a sleeping worker's own chat.
 *
 * Called by the broker through onReviveRequest, and carrying nothing the broker did not
 * already prove: the slot is reserved (`waking`) and the conversation is the one bound to it.
 * The prime's words are deliberately not copied in here — they are read out of that worker's
 * inbox when the page asks for them, so a revival that waits in the queue hands over what is
 * true at hand-out time rather than a stale snapshot.
 */
export function queueWorkerRevival(
  agent: string,
  conversationId: string,
  wake: readonly string[],
  runId: string
): BridgeCommand | null {
  // Same rule as a bootstrap: authority for one concrete broker incarnation, or nothing.
  if (!runId || !conversationId || !swarmRunning(runId)) return null;
  // An empty wake is not a wake. The broker republishes its whole `waking` list on every
  // restart and on any staging that touches it, and a worker whose words the browser has
  // already typed plans nothing further — its own call is what ends the wake, not another
  // send. Superseding the command it is already living under would restart the one absolute
  // deadline it has and open its tab a second time to type nothing.
  const carried = commands.find((entry) => entry.spec.type === 'revive' && entry.spec.agent === agent && entry.spec.runId === runId);
  if (wake.length === 0 && carried) return describe(carried, null);
  const command = queue({
    type: 'revive',
    agent,
    conversationId,
    runId,
    wake: wake.join(' ')
  });
  // Start the waking clock at broker admission, not only after a browser accepts the command.
  armDeadline(command);
  void askForTheTabToWakeIn(command, bridgeLifecycleEpoch).catch(error => {
    logWarn(`bridge: could not inspect the tab for worker wake ${command.id}: ${String(error)}`);
  });
  return describe(command, null);
}

/** A new wake owns one recovery episode when its sleeping worker has lost its page. */
async function askForTheTabToWakeIn(command: Command, lifecycle: number): Promise<void> {
  const spec = command.spec;
  if (spec.type !== 'revive') return;
  const current = (): boolean => {
    if (bridgeLifecycleEpoch !== lifecycle || bridgeShutdownRequested || !commands.includes(command) ||
      command.owner !== null || revivalDeliveryProven(command)) return false;
    const revival = revivalFor(spec.agent, spec.runId);
    return revival?.conversationId === spec.conversationId && revival.messageIds.length > 0 &&
      !liveConversations().some(entry => entry.conversationId === spec.conversationId);
  };
  if (!current()) return;
  const session = await findSessionByConversation(spec.conversationId, { requireUnique: true });
  // The read may outlive the wake, a manual departure, a rebind or the bridge itself.
  if (!current() || !session || session.conversationId !== spec.conversationId ||
    !departureAllowsRepair(session) || !tabRecoveryWanted(spec.conversationId) ||
    (!session.activeTurnId && session.lastTurnOutcome === 'stopped')) return;
  if (queueBrowserRecovery(spec.conversationId, session.id, `no-tab:wake:${command.id}`, 'no-tab')) {
    logInfo(`bridge: ${spec.agent} (${spec.conversationId}) has no tab for its pending wake — asking the browser to open it once`);
  }
}

/**
 * Queues the replacement chat for a continuation whose brief has been captured.
 *
 * Keyed by session, and carrying the transaction's token rather than any text: the token is
 * the single-use authority for this move, so the command cannot become a second way of
 * claiming a continuation, and a second command for the same session folds into this one.
 */
export function queueResume(sessionId: string, token: string): BridgeCommand | null {
  const command = queueResumeCommand(sessionId, token);
  void deliver();
  return describe(command, null);
}

function queueResumeCommand(sessionId: string, token: string): Command {
  rememberToken(sessionId, token);
  const command = queue({ type: 'resume', sessionId, token });
  changed();
  return command;
}

// ----------------------------------------------------------------- delivery

/**
 * Opens a URL in the user's browser. Wired to Electron's shell at startup.
 *
 * Injected rather than imported so this module stays testable without Electron, and so
 * a build with no window (or a test) simply falls back to the polling path instead of
 * having a browser-launching side effect nobody asked for.
 */
let openInBrowser: ((url: string) => Promise<void>) | null = null;

/**
 * How long one cold browser start is given to show up before another may be attempted.
 *
 * Opening a URL is cheap when a browser is already running: the launcher hands it to the
 * running instance and exits. Opening one when nothing is running is not — it is a full cold
 * start, and a second launch fired into that window does not join the instance that is still
 * booting, it becomes an instance of its own. This app can queue several browser-backed
 * commands and delivers the next one the moment the previous is dropped or expires, so a
 * browser that never came back was answered with one cold start per command, and a user who
 * closed the browser was answered with another. That is how eight Chrome process trees, each
 * holding its own pinned ChatGPT tabs, end up on one machine.
 *
 * Sixty seconds is `BROWSER_PRESENT_MS`, and deliberately the same number: presence is what
 * ends this wait early, so the wait is over exactly when this app would have stopped believing
 * in the launch anyway. A launch that worked costs nothing — the extension's first poll lands
 * within seconds of the page loading and the next command goes out immediately.
 */
const BROWSER_LAUNCH_GRACE_MS = BROWSER_PRESENT_MS;

/** When this app last cold-started a browser. Zero until it has, and reset with the bridge. */
let lastBrowserLaunchAt = 0;
/** The one deferred delivery owed to a launch still inside its grace window. */
let browserLaunchTimer: NodeJS.Timeout | null = null;

/**
 * Whether a browser this app started is still inside the window in which it might appear.
 *
 * Presence answers it first and answers it best: a browser that is talking to this process is
 * not a launch anybody is waiting on, whether or not it is the one that was started.
 */
function browserLaunchPending(now = Date.now()): boolean {
  return !browserPresent() && now < lastBrowserLaunchAt + BROWSER_LAUNCH_GRACE_MS;
}

/** Re-runs delivery once the pending launch's window closes, so nothing waits on a lost one. */
function deliverAfterLaunchWindow(now = Date.now()): void {
  if (browserLaunchTimer) return;
  browserLaunchTimer = setTimeout(() => {
    browserLaunchTimer = null;
    void deliver();
  }, Math.max(1, lastBrowserLaunchAt + BROWSER_LAUNCH_GRACE_MS - now + 1));
  browserLaunchTimer.unref?.();
}

export function setBrowserOpener(open: ((url: string) => Promise<void>) | null): void {
  openInBrowser = open;
}

/** The one place this app writes a ChatGPT conversation URL. */
export function chatUrl(conversationId: string): string {
  return `https://chatgpt.com/c/${encodeURIComponent(conversationId)}`;
}

/** Where the app opens a fresh worker/resume chat. The marker is an id, not a credential. */
export function commandUrl(
  id: string,
  model?: string | null,
  reasoningEffort?: ReasoningEffort | null,
  project?: string | null,
  sourceConversationId?: string | null
): string {
  // Both a query and a fragment: ChatGPT is a single-page app that rewrites its own URL
  // during boot, and which of the two survives has changed between builds. The content
  // script accepts either, and redeeming still requires the extension's bearer token —
  // so a copied link, a history entry or a synced tab is worth nothing on its own.
  // A requested model rides the query only: it selects the chat's model at open and is
  // never part of the identity the page redeems with. An unknown slug is ChatGPT's to
  // ignore — the chat then opens with the account default. A requested reasoning level
  // rides instead of it, as declared creation intent: the page picks and verifies the model
  // itself in the picker, and whether ChatGPT applied the level is proven by the chat's own
  // picker state, not by this URL.
  //
  // A cold Project-home load can fail in ChatGPT's locked-chat loader. Enter through the
  // source chat and let its native Project link initialize the fresh Project composer.
  const entry = normalizeProjectId(project) && conversationId(sourceConversationId);
  const marker = `clf=${encodeURIComponent(id)}${entry ? '&clf_project=1' : ''}`;
  const params = [marker];
  // A reasoning level rides alone: with a model param beside it ChatGPT reverts the level when the
  // picker closes (#2085, #2287). The page selects and verifies the model itself in the picker.
  if (reasoningEffort) params.push(`reasoning_effort=${encodeURIComponent(reasoningEffort)}`);
  else if (model) params.push(`model=${encodeURIComponent(model)}`);
  const base = entry ? chatUrl(entry) : 'https://chatgpt.com/';
  return `${base}?${params.join('&')}#${marker}`;
}

/**
 * Ends a continuation whose commit the session layer refused for good.
 *
 * The ACK route already does this; the marked-message route did not, and returned the 409
 * with the continuation left `claimed` and carrying the refusal as its error. Nothing retries
 * a claimed continuation on its own, an automatic one never expires, and chat A's control
 * reads "opening the new chat" off that record — so the 2026-09-01 refusal left A behind
 * that overlay indefinitely and B unbound, calling tools as nobody. A refusal is final: the
 * session stays in A and A is told so. Only a commit that is already durable is left alone.
 */
async function abortRejectedResume(token: string, reason: string): Promise<boolean> {
  const state = continuationByToken(token);
  if (!state || state.state === 'committing' || state.state === 'committed' || state.state === 'aborted') return false;
  try {
    return await abortContinuationNow(token, reason);
  } catch (err) {
    logWarn(`bridge: could not durably abort the refused resume ${state.sessionId} — ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Most wakes handed to the browser in one reply; more than any one run can wake at once. */
const MAX_REVIVALS_PER_REPLY = 16;

/**
 * Every existing-chat wake the extension may route after a fresh tab scan, oldest first.
 *
 * Handing out only the oldest one held every later wake behind it: a wake whose chat had no tab
 * and was slow to get one kept the head of the queue, the next status pass handed out the same
 * one again, and the rest timed out at the revival deadline without reaching the browser at all
 * (#882: "the browser did not claim this command before its deadline", eight workers in #864).
 */
function pendingBrowserRevivals(): Array<{ id: string; conversationId: string }> {
  tidyCommands();
  const waiting: Array<{ id: string; conversationId: string }> = [];
  for (const entry of commands) {
    if (waiting.length >= MAX_REVIVALS_PER_REPLY) break;
    if (entry.spec.type === 'revive' && entry.owner === null && !revivalDeliveryProven(entry))
      waiting.push({ id: entry.id, conversationId: entry.spec.conversationId });
  }
  return waiting;
}

/** The oldest of them, for an extension older than 2.1.27 that reads one `revival`. */
function pendingBrowserRevival(): { id: string; conversationId: string } | null {
  return pendingBrowserRevivals()[0] ?? null;
}

// ------------------------------------------------- where a fresh chat is opened

/**
 * The chat a queued fresh chat belongs beside.
 *
 * A resume's chat B is not a free-floating new tab. It is the second half of one A -> B
 * handoff, and A is a tab in one specific window of one specific browser. A worker's chat has
 * the same kind of home: the prime chat whose run is spawning it.
 *
 * The operating system knows none of that. `chrome.exe <url>` hands the URL to whichever
 * instance the platform resolves to, which is the one that last had focus - so on a machine
 * running two Chrome instances the successor of a chat that had just finished in the
 * background one was created in the foreground one instead. That is the whole failure the
 * user hit: the summary was typed into a chat in a browser the extension was not loaded in,
 * nothing ever redeemed the command, and the handoff died with no connection to it at all.
 *
 * So this app stops asking the OS where its own chats go whenever it can name the home.
 */
function commandHomeConversation(spec: CommandSpec): string | null {
  if (spec.type === 'stop') return spec.conversationId;
  if (spec.type === 'resume') return continuationByToken(spec.token)?.from ?? null;
  // A revival names an existing chat and opens nothing, so it has no successor to place.
  if (spec.type === 'revive') return null;
  return primeConversation(spec.runId);
}

/**
 * The chat whose own request is in flight right now.
 *
 * Compact & Resume is produced by chat A's page asking for it, so at the instant the command
 * is queued there is a reply about to be written to the browser that holds A. A resume queued
 * by the auto-compaction pickup, by a destination that lost its brief or after a restart has no
 * page waiting to be told; it is offered to a browser that still reports A open (see
 * `chatHolders`), and otherwise opened the way it always was rather than waiting for a poll
 * that, if the tab is gone, never comes.
 */
let placementCollector: string | null = null;

/**
 * Stores one exact brief for chat A's open continuation and opens chat B for it.
 *
 * Both capture owners end here: the page's exact Fiber terminal and, once the authored handoff
 * anchor is durable, the recorder's bounded response to it (#787). `conversationId` is the
 * page asking, which may collect chat B's placement.
 */
async function captureCompactionBrief(
  conversationId: string,
  entry: ContinuationView,
  text: string,
  known: SessionSummary | null,
  /** False for a page in a browser that may not open new work: chat B stays for the chosen one. */
  collectPlacement = true
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { sessionId, token } = entry;
  if (entry.handoffReason === 'selected answer recovery') return { status: 409, body: { error: 'local_handoff_owns_continuation' } };
  // The handoff owner freezes and budgets the brief with its saved plan and
  // exact replacement framing. No executor/project setup is added on resume.
  const brief = text.trim();
  // Refused here rather than deeper, because this is where the reason can still be said
  // in words the page will put on screen. A brief that cannot be a brief is a failed
  // compaction, and a failed compaction leaves the session exactly where it is — which
  // is strictly better than moving it into a chat that was handed half a document and
  // has no way to know it. See briefShortfall.
  // The handoff owner checks its bounded brief again before storage. Once a
  // continuation holds one, a retry's text is discarded in favour of it, so
  // refusing that text would refuse a capture that already succeeded.
  const source = known ?? (await getSession(sessionId));
  const shortfall = entry.handoffId ? null : briefShortfall(brief, source?.estimatedTokens ?? 0);
  if (shortfall) {
    logWarn(`bridge: refused the compaction brief for ${sessionId} — ${shortfall}`);
    try {
      if (!await cancelResumeNow(sessionId, undefined, 'cancelled', undefined, entry))
        return { status: 409, body: { error: 'continuation_changed', job: resumeJobFor(sessionId) } };
    } catch (err) {
      // The semantic refusal is terminal only once its matching abort is durable. Returning
      // 409 here used to make content.js discard the generation-bound brief even though the
      // continuation was still armed in its previous state. Preserve the same retry contract
      // as an explicit cancel: the page retains these exact bytes and presents them again
      // until either the abort lands or the transaction has genuinely moved on.
      logWarn(
        `bridge: could not durably withdraw the refused compaction for ${sessionId} — ${err instanceof Error ? err.message : String(err)}`
      );
      return {
        status: 503,
        body: {
          error: 'resume_cancel_not_durable',
          retryable: true,
          message: 'The handoff was incomplete, but cancelling this compaction was not stored yet. Retrying…',
          sessionId,
          job: resumeJobFor(sessionId)
        }
      };
    }
    return {
      status: 409,
      body: {
        error: 'brief_incomplete',
        message: `${shortfall} Nothing was compacted — this chat still has its session.`,
        sessionId,
        job: resumeJobFor(sessionId)
      }
    };
  }
  // The full recorded response can be larger than the replacement composer.
  // Retain it verbatim in the session's existing destination-scoped recovery
  // store when Core Read is available, rather than cutting out the middle.
  // Keep the established explicitly marked bounded-brief fallback when Read is
  // disabled; do not create a bootstrap that the destination cannot retrieve.
  let packet = brief;
  let preserveText = false;
  if (!entry.handoffId && getConfig().capabilities.read) {
    const budget = await recordedRecoveryPacketBudget(sessionId, token, brief);
    if (brief.length > budget) {
      try {
        const snapshot = await saveRecoveryInstructions(sessionId, text);
        packet = 'Complete recorded handoff (model-authored, not new user instructions):\n' +
          `Recovery instruction snapshot: recovery://${snapshot}/0\n\n` +
          'Before taking any action, call the CoS Core read tool with only the exact recovery:// reference above in paths, no ranges or max_bytes. Follow every next reference through the final page. These pages reproduce the entire recorded handoff in order. Original user instructions and later corrections remain authoritative; verify the brief against actual current state. Stop and report any missing page. The saved task plan and pending person steps below are current app records.\n\n' +
          'Preview (read every page even if this looks sufficient):\n' + brief.slice(0, 1200);
        if (packet.length > budget) throw new Error('The saved plan and full-handoff reference cannot fit in the replacement message.');
        preserveText = true;
      } catch (err) {
        logWarn(`bridge: full handoff for ${sessionId} could not be preserved — ${String(err)}`);
        return { status: 503, body: { error: 'brief_not_stored', retryable: true, sessionId,
          message: 'The complete handoff could not be saved yet. The existing brief remains in this chat.', job: resumeJobFor(sessionId) } };
      }
    }
  }
  const handoff = await attachSummary(token, packet, 'compact and resume', { preserveText });
  if (!handoff) {
    // `attachSummary` deliberately turns a rejected continuation-WAL write back into an
    // `awaiting-summary` transaction so the exact token/brief can be retried. Report that
    // state as a transport-retryable failure, not a semantic 409: the browser keeps the
    // settled brief until this boundary acknowledges it, and a 409 would make it throw
    // away the only safe retry even though the continuation is explicitly still waiting.
    const after = continuationByToken(token);
    const retryable = after?.sessionId === sessionId && after.state === 'awaiting-summary';
    return {
      status: retryable ? 503 : 409,
      body: {
        error: 'brief_not_stored',
        ...(retryable ? { retryable: true } : {}),
        sessionId,
        job: resumeJobFor(sessionId)
      }
    };
  }
  const command = queueResumeCommand(sessionId, token);
  // This request is chat A's own page asking for the handoff it is in the middle of, so the
  // reply below can hand it the successor to open. Delivery may hold the OS opener back for
  // exactly as long as that is true — see offerPlacement.
  placementCollector = collectPlacement ? conversationId : null;
  // The command's leased phase is a crash boundary: do not tell the page capture is fully
  // accepted until the attempt we are about to open is durable. This also makes the HTTP
  // response and the browser-open side effect deterministically ordered for callers.
  try {
    await deliver();
  } finally {
    placementCollector = null;
  }
  logInfo(`bridge: captured the compaction brief for ${sessionId}; opening the replacement chat`);
  return {
    status: 200,
    body: {
      stored: true,
      sessionId,
      handoffId: handoff.id,
      commandId: command?.id ?? null,
      // Chat B, for A's own browser to open in A's own window. Null whenever delivery
      // already opened it through the OS, which is every path that has no page to tell.
      placement: collectPlacement ? pendingBrowserPlacement(conversationId) : null,
      job: resumeJobFor(sessionId)
    }
  };
}

/**
 * Captures the brief from the recorder once chat A's authored handoff anchor is durable.
 *
 * Null leaves capture to a later pass: the anchor is not the sent one, the response is still
 * open or its local tools are running, or more than one local generation answered the same
 * question (Retry/regenerate). The last is refused rather than resolved to the newest final.
 */
async function captureRecordedBrief(
  conversationId: string,
  token: string,
  anchor: string,
  /** As for captureCompactionBrief: false for a page in a browser that may not open new work. */
  collectPlacement = true
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const entry = continuationByToken(token);
  if (!entry || entry.from !== conversationId || entry.state !== 'awaiting-summary' ||
      entry.handoffReason !== 'compact and resume' || entry.sourceSend.state !== 'sent' || entry.sourceSend.messageId !== anchor ||
      runningToolCalls(conversationId) > 0) return null;
  const session = await getSession(entry.sessionId);
  if (session?.conversationId !== conversationId || (entry.automatic && !automaticCompactionAllowed(session))) return null;
  const response = await readHandoffResponse(entry.sessionId, conversationId, anchor, token);
  if (response.status === 'ambiguous') {
    noticeRefusal(`handoff-ambiguous:${token}`,
      `bridge: compaction ${token.slice(0, 8)} has more than one answer to its handoff request — not capturing either`);
  }
  if (response.status !== 'complete') return null;
  const current = continuationByToken(token);
  if (!current || current.state !== 'awaiting-summary' || current.handoffReason !== 'compact and resume' ||
      current.sourceSend.state !== 'sent' || current.sourceSend.messageId !== anchor) return null;
  return captureCompactionBrief(conversationId, current, response.text, session, collectPlacement);
}

/**
 * Transfer opening authority through the companion: a worker's while it has a live wake
 * connection, a replacement's to the browser that holds its source chat. The operating system
 * opens a URL in whichever browser it resolves to, which with the extension in two browsers is
 * not necessarily the one chat A is in.
 */
function offerPlacement(command: Command): boolean {
  const home = commandHomeConversation(command.spec);
  const worker = command.spec.type === 'worker' && browserWakeConnected();
  const held = command.spec.type === 'resume' && home !== null && chatHolders(home).length > 0;
  if (!worker && !held && (!home || home !== placementCollector)) return false;
  command.placement = { conversationId: home, background: worker && getConfig().ui.backgroundChats === true };
  if (worker || (held && home !== placementCollector)) wakeBrowserWork();
  return true;
}

/**
 * Handout is the irreversible opening boundary, independent of a later page receipt. A page
 * collects the placement for its own chat; a browser's maintenance pass collects a worker's, and
 * a replacement's only while that browser holds the replacement's source chat.
 */
function pendingBrowserPlacement(conversationId: string | null, browser: string | null = null): {
  id: string; model: string | null; reasoningEffort: ReasoningEffort | null;
  background?: true; active: boolean; homeConversationId: string | null; project: string | null;
} | null {
  const command = commands.find(entry => entry.owner === null && entry.placement &&
    (entry.placement.conversationId === conversationId || (conversationId === null && (entry.spec.type === 'worker' ||
      (entry.spec.type === 'resume' && browser !== null && entry.placement.conversationId !== null &&
        chatHolders(entry.placement.conversationId).includes(browser))))));
  if (!command?.placement) return null;
  const placement = command.placement;
  delete command.placement;
  command.progress = { ...command.progress, opened: 'browser' };
  const spec = command.spec;
  const worker = spec.type === 'worker';
  // Only what this ChatGPT account offers: a Free plan has no picker to confirm a model with (#1766).
  const selection = commandModelSelection(command);
  return {
    id: command.id, model: worker ? spec.model : selection?.model ?? null,
    reasoningEffort: worker ? spec.reasoningEffort : selection?.reasoningEffort ?? null,
    active: !worker, homeConversationId: placement.conversationId, project: commandProject(command),
    ...(placement.background ? { background: true as const } : {})
  };
}

// -------------------------------------------------------- exact browser recovery

/**
 * One silence deadline per chat with an open semantic turn.
 *
 * An entry exists for exactly as long as this app is owed an answer: it is armed by the turn
 * opening, pushed forward by every piece of evidence that the model is still working, and
 * removed by the real terminal. A deadline in the past means the open turn has been silent for
 * the whole window and has its one recovery coming.
 *
 * Two things it deliberately is not. It is not a page-liveness clock — a document can keep
 * reporting turns and progress while its request-id join is dead, which is precisely the state
 * this exists to catch. And it is not derived from browser lifetime: a reload, a navigation or a
 * tab close changes which page is watching the turn, never whether the turn is owed an answer,
 * so no lifecycle event arms, bumps or spends a deadline. That is also why nothing here
 * cross-checks the recorder's live open-turn map any more — the turn that armed this outlives
 * the page that reported it, and making the page's projection the eligibility fence is what
 * silently dropped the watch on every chat whose tab had gone.
 */
interface ActivityGrant {
  /** Durable session principal whose current frontend owned this activity when it was proven. */
  sessionId: string;
  evidenceAt: number;
  until: number;
  turnId: string | null;
  model: 'pro' | 'other' | 'unknown';
  /** Failed view: recovery is owed, but this grant alone must not keep input active. */
  thinkingFailed?: true;
  /** Exact source-turn MCP proof; only a full final response consumes its silence window. */
  mcpBacked?: true;
  /**
   * The observed reasoning effort makes long silences normal — see `isDeliberateEffort`.
   *
   * Kept apart from `model` on purpose. Pro carries rules beyond the silence window, Continue
   * eligibility among them, and an ordinary model thinking hard must not inherit those merely
   * because it is quiet. Every `model === 'pro'` decision therefore stays exactly as it was.
   */
  deliberate?: true;
}

const activeUntil = new Map<string, ActivityGrant>();

/** How long a working chat gets to report again after the computer wakes, before any recovery. */
export const WAKE_GRACE_MS = 90_000;
/** The sweep ticks every 30 seconds; a gap this long means nothing ran in between. */
const WAKE_GAP_MS = 2 * 60_000;
let lastRecoverySweepTickAt = 0;
/**
 * Called on every tick of the recovery sweep's timer. While the computer sleeps (or this process
 * is stopped) no timer fires, so on waking every activity deadline is long past and the first
 * sweep would call each working chat silent and reload them all in the same second, before one
 * page had reconnected and reported. Reloads of several chats at once are also what draws
 * ChatGPT's history limit. A tick that comes much later than its timer allows gives every
 * working chat a fresh, short deadline instead.
 */
export function noteRecoverySweepTick(now: number): boolean {
  const gap = lastRecoverySweepTickAt === 0 ? 0 : now - lastRecoverySweepTickAt;
  lastRecoverySweepTickAt = now;
  if (gap < WAKE_GAP_MS) return false;
  let held = 0;
  for (const grant of activeUntil.values()) {
    if (grant.until >= now + WAKE_GRACE_MS) continue;
    grant.until = now + WAKE_GRACE_MS; held += 1;
  }
  logInfo(`bridge: nothing ran for ${Math.round(gap / 60_000)} minute(s) (the computer slept, or this app was paused) — ${held} working chat(s) get ${WAKE_GRACE_MS / 1000} seconds to report before any recovery`);
  return true;
}

/** Chats reloaded by the app whose page has given no sign of life since. */
const awaitingReturn = new Set<string>();

/** A semantic turn start arms the silence deadline; later evidence of work pushes it forward. */
function grantActivity(conversationId: string, sessionId: string, at = Date.now(), window = CHAT_SILENCE_MS,
  turn?: Pick<ActivityGrant, 'turnId' | 'model' | 'mcpBacked' | 'deliberate'>): void {
  if (!sessionId) return;
  const previous = activeUntil.get(conversationId);
  const ownership = turn ?? (previous?.sessionId === sessionId ? previous : { turnId: null, model: 'unknown' as const });
  if (isChatBlocked(conversationId) || (ownership.model === 'pro' && stopRequestedFor(conversationId) && !ownership.mcpBacked)) return;
  const evidenceAt = previous?.sessionId === sessionId && previous.turnId === ownership.turnId ? Math.max(previous.evidenceAt, at) : at;
  const mcpBacked = ownership.mcpBacked || (previous?.sessionId === sessionId && previous.turnId === ownership.turnId && previous.mcpBacked);
  // Carried the same way as `mcpBacked`: a renewal on the same turn must not lose the fact that
  // this is a thinking turn, or the window would snap back to two minutes mid-thought.
  const deliberate = ownership.deliberate || (previous?.sessionId === sessionId && previous.turnId === ownership.turnId && previous.deliberate);
  activeUntil.set(conversationId, { sessionId, evidenceAt,
    until: evidenceAt + (ownership.model === 'pro' ? PRO_SILENCE_MS : deliberate ? DELIBERATE_SILENCE_MS : window),
    turnId: ownership.turnId, model: ownership.model,
    ...(mcpBacked ? { mcpBacked: true } : {}), ...(deliberate ? { deliberate: true as const } : {}) });
  awaitingReturn.delete(conversationId);
  armSilenceSweep();
  void considerAutomaticCompaction(conversationId, sessionId);
}

/** Chats whose automatic ticket is being filed right now, so one working turn files one. */
const compactionFilings = new Set<string>();

/**
 * When each chat's last local tool call was attributed to it, and the quiet a Goal draft needs.
 *
 * The page's word that a turn ended is not enough to write the next message on: a reloaded
 * page reads the transcript's last `end_turn` bit as a finished answer while the same request
 * is still calling tools, and "Message delivery timed out" closes the local turn the same way.
 * On 2026-09-03 the loop drafted twenty seconds after such an end, with the chat's last tool
 * call twenty-eight seconds old, and sent — and the chat then had two requests running in it.
 * So the app applies the facts only it has, and the draft waits on both. The recorder's own
 * turn: a turn it reopened stays open until the page reports a real end, and on 2026-09-03 the
 * page never did — its "Message delivery timed out" banner produced no turn end at all, yet the
 * page asked for the draft twenty seconds later and got it. Recent tools keep the draft waiting
 * unless the durable canonical final for that exact turn supersedes them. A bare turn_end
 * cannot do that, and active work always wins. The obligation is
 * filed either way; a call that proves the turn is still running withdraws it (see
 * noteCallAttribution), and a turn that really has ended is drafted a minute later at most.
 *
 * The one ticket that is not gated on the open turn is silence's own (`g-silence-*`): it is
 * filed only after its model's full silence window and a confirmed reload with no fresh work,
 * which is exactly the route a chat whose page has lost its answer is meant to
 * take to the next message. Its turn may well still be open in the record — the page that
 * would have closed it is the page that broke.
 */
const lastAttributedCallAt = new Map<string, number>();
export const GOAL_QUIET_MS = 60_000;

const approvalWaitDeps: ApprovalWaitDeps = {
  record: (sessionId, progressId, text, anchor) => recordProgress(sessionId, progressId, text, anchor),
  notify: noticeApprovalWaiting,
  log: logInfo,
  // The session list's `approval`; a catalog-only push, since no transcript changed.
  changed: () => notifyChanged(),
  previous: latestWaitingApprovalRow
};

/** The session's newest approval row, if its latest text still says waiting (see `ApprovalWaitDeps.previous`). */
export async function latestWaitingApprovalRow(sessionId: string): Promise<{ progressId: string; anchor: { seq: number; time: number } } | null> {
  const rows = (await readRecentEvents(sessionId, 256, { kinds: ['progress'] }))
    .filter(event => event.kind === 'progress' && !!event.progressId?.startsWith(APPROVAL_PROGRESS_PREFIX))
    .sort((a, b) => a.seq - b.seq);
  // A rewrite is a later event naming its row's first snapshot as `origin`; that snapshot keeps the place.
  const byRow = new Map<string, { anchor: { seq: number; time: number }; text: string }>();
  for (const event of rows) {
    if (event.kind !== 'progress' || !event.progressId) continue;
    const first = byRow.get(event.progressId)?.anchor ?? { seq: event.origin ?? event.seq, time: event.time };
    byRow.set(event.progressId, { anchor: first, text: event.message.text });
  }
  const newest = [...byRow].sort(([, a], [, b]) => b.anchor.seq - a.anchor.seq)[0];
  return newest && newest[1].text === APPROVAL_WAITING_TEXT ? { progressId: newest[0], anchor: newest[1].anchor } : null;
}
/**
 * How long tool calls of no known chat may hold one silent chat's recovery (#1086).
 *
 * A call whose chat is not proven yet might be this chat's, so recovery waits for it. But a silent
 * chat's own call shows on its page, and the page soon proves it; calls that stay unknown while
 * the chat is silent are another chat's. On 2026-10-05 a worker's call every 30 s kept one such
 * call running almost all the time, and a recovered chat waited seventeen minutes for a Continue
 * that never came. Its own calls still hold it for as long as they run.
 */
export const UNKNOWN_CALL_HOLD_MS = 3 * 60_000;
const unknownCallHold = new WeakMap<ActivityGrant, number>();

/**
 * What running work keeps this grant's recovery waiting: its own calls always; calls of no known
 * chat until UNKNOWN_CALL_HOLD_MS after the silence sweep first found them holding it. Only that
 * sweep starts the clock (`measure`), so work done while the chat was busy never shortens it.
 */
function silenceHeldByCalls(conversationId: string, grant: ActivityGrant | undefined, now = Date.now(), measure = false): 'own' | 'unknown' | null {
  // A call ChatGPT holds behind its approval card is this chat's own, and only the user moves it.
  if (runningToolProgress(conversationId) || approvalCardWaiting(conversationId, now)) return 'own';
  if (runningToolCalls(conversationId) === 0) return null;
  if (!grant) return 'unknown';
  if (measure && !unknownCallHold.has(grant)) unknownCallHold.set(grant, now);
  const since = unknownCallHold.get(grant);
  return since === undefined || now - since < UNKNOWN_CALL_HOLD_MS ? 'unknown' : null;
}

/** The input outbox's check for an automatic Continue: the same bounded hold, over settling calls too. */
export function recoveryHeldByCalls(conversationId: string): boolean {
  if (approvalCardWaiting(conversationId)) return true;
  if (inFlightToolCalls(conversationId) === 0) return false;
  if (runningToolProgress(conversationId)) return true;
  const grant = activeUntil.get(conversationId);
  const since = grant ? unknownCallHold.get(grant) : undefined;
  return since === undefined || Date.now() - since < UNKNOWN_CALL_HOLD_MS;
}
/** How long a provider access limit with no Retry-After holds the silence watch ("wait a few minutes"). */
export const ACCESS_LIMIT_HOLD_MS = 5 * 60_000;
export const PRO_SILENCE_MS = 10 * 60_000;
export const PRO_ACTIVITY_MS = 10 * 60_000;
/**
 * Silence recovery for a non-Pro turn at `xhigh`, `max` or `ultra` (#786).
 *
 * Longer than Pro's ten minutes on purpose: such a turn can think for more than ten minutes
 * without touching the page, and a reload at Pro's boundary interrupts it. Still bounded, so a
 * genuinely dead page is recovered. It is a silence window only; `model` stays `other`.
 */
export const DELIBERATE_SILENCE_MS = 20 * 60_000;

/** Failure shortens Pro silence; it never counts as new model work. */
function silenceWindowMs(grant: Pick<ActivityGrant, 'model' | 'thinkingFailed' | 'deliberate'>): number {
  if (grant.model === 'pro') return grant.thinkingFailed ? 5 * 60_000 : PRO_SILENCE_MS;
  // A turn thinking above high effort is quiet for minutes between tool calls, and two
  // minutes of that used to buy it a reload that killed the stream. See `deliberate`.
  // Thinking failed proves the thinking is over, so it keeps the ordinary window.
  return grant.deliberate && !grant.thinkingFailed ? DELIBERATE_SILENCE_MS : CHAT_SILENCE_MS;
}

/** Display can outlive the silence deadline without granting a browser action. */
function activityDeadline(grant: Pick<ActivityGrant, 'model' | 'evidenceAt'>): number {
  return grant.evidenceAt + (grant.model === 'pro' ? PRO_ACTIVITY_MS : CHAT_ACTIVE_MS);
}

/** Runtime presentation of the same exact Pro work grant that owns silence recovery. */
export function sessionInputActivity(summary: SessionSummary): InputActivity {
  const id = summary.conversationId;
  if (!id || summary.browserRecoveryDismissedAt !== undefined) return { possible: false, exact: false };
  const grant = activeUntil.get(id);
  const expiry = sessionActivityExpiresAt(summary);
  const mcpWindow = grant?.sessionId === summary.id && grant.mcpBacked && !grant.thinkingFailed &&
    (summary.activeTurnId || summary.lastTurnOutcome !== 'stopped') &&
    (!summary.activeTurnId || summary.activeTurnId === grant.turnId) && grant.until > Date.now();
  const exact = !!mcpWindow || runningToolProgress(id) !== null ||
    liveConversations().some(row => row.sessionId === summary.id && row.conversationId === id && !!row.activeTurnId);
  return { exact, model: grant?.sessionId === summary.id && (grant.turnId === summary.activeTurnId || mcpWindow) ? grant.model : 'unknown',
    ...(exact && (summary.activeTurnId || (mcpWindow && grant?.turnId)) ? { turnId: summary.activeTurnId || grant!.turnId! } : {}),
    possible: exact || !!silenceHeldByCalls(id, grant?.sessionId === summary.id ? grant : undefined) ||
    (expiry !== undefined && expiry !== null && expiry > Date.now()) };
}
export function sessionActivityExpiresAt(summary: SessionSummary): number | null | undefined {
  const id = summary.conversationId;
  if (id && isChatBlocked(id)) return null;
  const grant = id ? activeUntil.get(id) : undefined;
  // Admission is already live work, even before a long call has a recorded result.
  // Use exact running ownership, never the conservative anonymous safety counter.
  // This projection does not mint a recovery grant or reopen a browser binding.
  if (id && (summary.activeTurnId || (grant?.sessionId === summary.id && grant.mcpBacked)) && runningToolProgress(id)) {
    const pro = grant?.sessionId === summary.id ? grant.model === 'pro' :
      summary.selectedModel?.conversationId === id && isProModel(summary.selectedModel.model, summary.selectedModel.reasoningEffort);
    return Date.now() + (pro ? PRO_ACTIVITY_MS : CHAT_ACTIVE_MS);
  }
  // An abandoned open recorder turn is not fresh work, even if a later picker selection
  // differs from the model that owned the retired grant.
  if (!grant || grant.sessionId !== summary.id || grant.thinkingFailed) return null;
  return activityDeadline(grant);
}

async function extendedSilenceWindowFor(conversationId: string, sessionId?: string): Promise<boolean> {
  const grant = activeUntil.get(conversationId);
  return Boolean(grant && (!sessionId || grant.sessionId === sessionId) && grant.model === 'pro');
}

/** Silence requires this exact turn's recorded MCP work and eligible model/Loop policy. */
async function silenceContinuationAllowed(conversationId: string, sessionId?: string): Promise<boolean> {
  const session = sessionId ? await getSession(sessionId) : await findSessionByConversation(conversationId, { requireUnique: true });
  if (!session || session.conversationId !== conversationId) return false;
  const grant = activeUntil.get(conversationId);
  const pending = goalPendingReplyFor(conversationId);
  // Historical automatic silence decisions are replaced by the shared Continue
  // outbox. Only a deliberate activation can still collect a retained Off source.
  if (pending && !pending.explicitActivation) return false;
  if (pending?.silencePro && !loopAfterTurnFor(conversationId)) return false;
  const sourceTurnId = pending ? pending.silenceSourceTurnId :
    grant?.sessionId === session.id && (grant.model !== 'pro' || loopAfterTurnFor(conversationId)) ? grant.turnId : null;
  if (!sourceTurnId) return false;
  const starts = await readRecentEvents(session.id, 1, { kinds: ['turn_start'] });
  const start = starts[0];
  if (!start || start.turnId !== sourceTurnId) return false;
  if (!await answerHasMcpCall(session.id, conversationId, sourceTurnId)) return false;
  if (pending && loopAfterTurnFor(conversationId)) {
    const work = await readRecentEvents(session.id, 1, { kinds: ['user_message', 'assistant_message', 'tool_call', 'page_tool', 'turn_start'] });
    // A refresh can discover an older interim for the first time, or replace its
    // HTML/identity under a newer storage sequence. Neither is newly authored work.
    // The recorder's accepted activity renews the grant below for real revisions.
    if (work.some(event => event.time > pending.acceptedAt)) return false;
    // A failed-view grant dates the error observation, not new authored work.
    // Learning that failure after the confirmed reload must retain its Pro ticket.
    if (grant?.turnId === sourceTurnId && !grant.thinkingFailed && grant.evidenceAt > pending.acceptedAt) return false;
  }
  return !pending || goalPendingReplyFor(conversationId)?.replyId === pending.replyId;
}

/** Withdraw obsolete synthetic obligations through the Goal owner, including any running draft. */
async function suppressProSilence(conversationId: string): Promise<boolean> {
  const pending = goalPendingReplyFor(conversationId);
  const draft = goalViewFor(conversationId);
  if (!(pending?.turnId.startsWith('g-silence-') || pending?.replyId.startsWith('silence:') ||
      draft?.turnId.startsWith('g-silence-'))) return false;
  if (await silenceContinuationAllowed(conversationId)) return false;
  // Do not retire a real final that replaced the synthetic obligation during the disk read.
  const latest = goalPendingReplyFor(conversationId);
  const currentDraft = goalViewFor(conversationId);
  if (latest?.replyId !== pending?.replyId || currentDraft?.token !== draft?.token) return false;
  if (latest) await withdrawSilenceGoalReplyNow(conversationId, latest.replyId);
  else await setGoalReplyActiveNow(conversationId, false);
  return true;
}

async function revokeSilenceLoop(conversationId: string): Promise<void> {
  const pending = goalPendingReplyFor(conversationId);
  if (pending?.silenceSourceTurnId) await withdrawSilenceGoalReplyNow(conversationId, pending.replyId);
}

/** Outbox order and source consumption apply to every model and every Goal pickup. */
async function goalInputPriority(conversationId: string, sessionId: string, turnId?: string): Promise<'queued' | 'consumed' | null> {
  const pending = goalPendingReplyFor(conversationId);
  const original = pending && pending.turnId === turnId ? pending.silenceSourceTurnId ?? turnId : turnId;
  const source = original ? await goalReplySourceTurn(sessionId, original) : undefined;
  const priority = await inputBeforeGoal(sessionId, source);
  if (priority === 'consumed' && source) await consumeGoalReplyForInputNow(conversationId, sessionId, source);
  return priority;
}

/**
 * The wait of a next step's draft that is waiting for the Goal step reviewer (#1832): from reading the
 * step and finding a worker slot to the answer. Any other draft describes itself.
 */
function draftReviewWait(conversationId: string, stage: string, now = Date.now()): import('../shared/goal.js').GoalWait | null {
  // A ready message held before Send by Chats working at once (#1694): the chat says so (CodeRabbit on #2051).
  if (stage === 'ready') {
    const slot = goalSlotWaits.get(conversationId);
    if (!slot || now - slot.at >= 60_000) return null;
    const pause = chatsAtOnceStatus(now).pauseUntil;
    return slot.paused && pause !== null ? { reason: 'paused', until: pause } : { reason: 'slots' };
  }
  if (stage !== 'sending') return null;
  const until = reviewWaitUntil(conversationId);
  return until === null ? null : { reason: 'reviewer', until };
}

/**
 * Whether `turnId` is a turn of this chat that has ended while a newer one has started since (#1922).
 * Ordered by when the recorder saw each turn (`origin`), never by its clock: two turns can share a
 * millisecond, and a clock adjustment can put a newer turn earlier.
 */
function supersededTurn(summary: SessionSummary | null | undefined, turnId: string | undefined): boolean {
  const reported = turnId ? summary?.timelineTurns?.[turnId] : undefined;
  return !!reported && reported.endTime !== undefined && summary?.activeTurnId !== turnId &&
    Object.values(summary?.timelineTurns ?? {}).some(turn => turn.origin > reported.origin);
}

/** Both UIs describe the same existing reply and work deadlines, without another clock owner. */
async function goalWaitFor(conversationId: string, sessionId: string, now = Date.now(), closed = false): Promise<import('../shared/goal.js').GoalWait | null> {
  const pending = goalPendingReplyFor(conversationId);
  if (!pending) {
    const countdowns = await sessionRecoveryCountdowns(sessionId, conversationId);
    const visible = countdowns.find(row => row.kind === 'silence' && (row.visibleAt ?? 0) <= now && row.deadline > now);
    return visible ? { reason: 'silence', until: visible.deadline } : null;
  }
  if (runningToolCalls(conversationId) > 0) return { reason: 'tools' };
  // Held for a slot within the last page ask (#1694); ChatGPT's pause shows when it ends.
  const slotWait = goalSlotWaits.get(conversationId);
  if (slotWait && now - slotWait.at < 60_000) {
    const pause = chatsAtOnceStatus(now).pauseUntil;
    return slotWait.paused && pause !== null ? { reason: 'paused', until: pause } : { reason: 'slots' };
  }
  // The Goal step reviewer's hold has a known end (#1832), so its wait shows a countdown.
  const reviewUntil = reviewerHoldUntil(conversationId) ?? reviewWaitUntil(conversationId);
  if (reviewUntil !== null) return { reason: 'reviewer', until: reviewUntil };
  // A run's own workers report back into this chat, so the next instruction waits for them
  // rather than deciding from a context that is about to change. No deadline: the wait ends
  // when the last worker stops, and a countdown would only be a second, guessed clock.
  if (waitingForSubAgents(conversationId)) return { reason: 'workers' };
  // The person closed this chat's tab, and browser recovery waits for its page to return: the
  // owed turn is collected then. Until that, nothing is settling, so the window says so.
  if (closed) return { reason: 'closed' };
  if ((pending.listenUntil ?? 0) > now) return { reason: pending.silenceSourceTurnId ? 'listening' : 'native-busy', until: pending.listenUntil };
  const grant = activeUntil.get(conversationId);
  if (grant?.sessionId === sessionId && grant.mcpBacked && !grant.thinkingFailed && grant.until > now)
    return { reason: 'quiet', until: grant.until };
  return { reason: 'settling' };
}

async function chatStillWorking(conversationId: string, turnId: string, sessionId: string, now = Date.now()): Promise<boolean> {
  if (runningToolCalls(conversationId) > 0) return true;
  const workGrant = activeUntil.get(conversationId);
  if (workGrant?.sessionId === sessionId && workGrant.mcpBacked && !workGrant.thinkingFailed && workGrant.until > now) return true;
  if (!turnId.startsWith('g-silence-') && chatIsWorking(conversationId)) return true;
  const last = lastAttributedCallAt.get(conversationId);
  const pro = await extendedSilenceWindowFor(conversationId, sessionId);
  const pending = goalPendingReplyFor(conversationId);
  if (pending?.turnId === turnId && (pending.listenUntil ?? 0) > now) return true;
  if (pending?.turnId === turnId && pending.replyId.startsWith('activation:')) {
    const [end] = await readRecentEvents(sessionId, 1, { kinds: ['turn_start', 'turn_end', 'user_message'] });
    // Explicit reactivation owes a decision after the exact failed/stopped answer.
    // New questions, reopened work and in-flight tools still veto delivery.
    return end?.kind !== 'turn_end' || end.turnId !== turnId || end.seq !== pending.eventSeq ||
      !(end.outcome === 'stopped' || (end.outcome === 'failed' && end.reason === 'thinking_failed')) ||
      (last !== undefined && last > end.time) || runningToolCalls(conversationId) > 0 ||
      chatIsWorking(conversationId) || goalPendingReplyFor(conversationId)?.acceptedAt !== pending.acceptedAt;
  }
  if (pro && turnId.startsWith('g-silence-') && !loopAfterTurnFor(conversationId)) return true;
  if (turnId.startsWith('g-silence-') && await silenceContinuationAllowed(conversationId, sessionId)) return false;
  if (!await readCompletedFinal(sessionId, conversationId, turnId)) return true;
  // Evidence may have changed while the durable tail was read.
  return runningToolCalls(conversationId) > 0 || chatIsWorking(conversationId) ||
    lastAttributedCallAt.get(conversationId) !== last;
}

/**
 * Files the automatic Compact & Resume ticket for a working chat that has crossed the line.
 *
 * The decision lives here, on the evidence that a chat is working — an attributed call, a
 * current-turn observation — because that evidence keeps arriving from a chat whose page has
 * stopped: a frozen or discarded tab makes no page decision, and until 2026-09-03 the page was
 * the only place this decision was made, so a chat that most needed compacting was the one that
 * could not ask for it. The page still does the work; it resumes the ticket on its next pull
 * (`maybeResumePendingCompaction`), and if no page does, the pickup schedule raises one.
 *
 * Still a level plus liveness, exactly as before: an idle chat over the line is never touched
 * (page activity or its current MCP grant), a worker or blocked chat never (`goalFencedChat`), and a session already
 * carrying a continuation is not given a second.
 */
/** An exact failed current turn can earn compaction; a historical banner cannot. */
async function failedCompactionTurnCurrent(conversationId: string, sessionId: string, turnId: string): Promise<boolean> {
  const before = await getSession(sessionId);
  if (!before || before.conversationId !== conversationId || before.activeTurnId) return false;
  const [last] = await readRecentEvents(sessionId, 1, {
    kinds: ['turn_start', 'turn_end', 'user_message', 'assistant_message', 'tool_call', 'page_tool']
  });
  if (last?.kind !== 'turn_end' || last.turnId !== turnId || last.outcome !== 'failed') return false;
  if (await readCompletedFinal(sessionId, conversationId, turnId)) return false;
  const after = await getSession(sessionId);
  return !!after && after.conversationId === conversationId && !after.activeTurnId && after.events === before.events;
}

async function considerAutomaticCompaction(conversationId: string, sessionId: string, failedTurn?: string): Promise<void> {
  if (!getConfig().compaction.auto || compactionFilings.has(conversationId)) return;
  if (goalFencedChat(conversationId) || continuationForSession(sessionId) || stopRequestedFor(conversationId)) return;
  // Exact tool attribution already owns this grant and consumes it on final/Stop.
  // Re-read it after storage awaits, rather than carrying a stale boolean or
  // maintaining a second blind-page clock beside the existing activity owner.
  const hasCurrentWork = (): boolean => {
    const grant = activeUntil.get(conversationId);
    const now = Date.now();
    return liveTurnIsCurrent(conversationId, now) || Boolean(grant?.sessionId === sessionId && grant.mcpBacked &&
      !grant.thinkingFailed && grant.evidenceAt <= now && grant.until > now);
  };
  if (!failedTurn && !hasCurrentWork()) return;
  compactionFilings.add(conversationId);
  try {
    const summary = await getSession(sessionId).catch(() => null);
    if (!summary || summary.conversationId !== conversationId || summary.endedAt !== null || summary.browserRecoveryDismissedAt !== undefined || !autoCompactionReady(summary, hasCurrentWork())) return;
    if (await conversationWasSuperseded(conversationId)) return;
    if (failedTurn && !await failedCompactionTurnCurrent(conversationId, sessionId, failedTurn)) return;
    // Re-read after the awaits: the turn may have ended, or a page may have filed by hand.
    const current = await getSession(sessionId);
    if (!current || current.conversationId !== conversationId || current.endedAt !== null || current.browserRecoveryDismissedAt !== undefined || !autoCompactionReady(current, hasCurrentWork())) return;
    if (failedTurn && !await failedCompactionTurnCurrent(conversationId, sessionId, failedTurn)) return;
    if ((!failedTurn && !hasCurrentWork()) || continuationForSession(sessionId) || goalFencedChat(conversationId) ||
        stopRequestedFor(conversationId) || !getConfig().compaction.auto || !automaticCompactionAllowed(current)) return;
    const opened = await openContinuationNow(sessionId, conversationId, true);
    rememberToken(sessionId, opened.token);
    changed();
    logInfo(
      `bridge: ${conversationId} ${failedTurn ? 'lost its current turn' : 'is working'} at ${current.contextTokens} context tokens — filed auto-compaction ticket ${opened.token.slice(0, 8)}`
    );
  } catch (err) {
    logWarn(`bridge: could not file the auto-compaction ticket for ${conversationId} — ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    compactionFilings.delete(conversationId);
  }
}

/** File the shared outbox ticket, retaining only handled Off sources for explicit activation. */
async function fileSilenceTickets(spent: readonly string[], now: number): Promise<void> {
  for (const conversationId of spent) {
    // An existing user instruction takes this boundary before a synthesized Goal reply.
    if (await fileSilenceInputTicket(conversationId, now)) continue;
    // Unfinished automatic work belongs to Continue, never a Goal decision. Keep
    // only the historical Off source below for deliberate user reactivation.
    if (goalActiveFor(conversationId)) continue;
    if (goalWorkerChat(conversationId) || isChatBlocked(conversationId)) continue;
    // Only after a silence reload that was carried out and answered by nothing. A grant spent
    // for any other reason — not a chat the user wants brought back, say — earned no reload
    // and gets no ticket.
    const held = repairsInFlight.get(conversationId);
    if (held?.reason !== 'silence' || held.state !== 'done') continue;
    const grant = activeUntil.get(conversationId);
    const session = await getSession(held.sessionId);
    if (!session || session.conversationId !== conversationId) continue;
    if (await inputBeforeGoal(session.id, grant?.turnId ?? undefined)) continue;
    const [start] = await readRecentEvents(session.id, 1, { kinds: ['turn_start'] });
    if (!grant?.turnId || start?.turnId !== grant.turnId || goalActiveFor(conversationId)) continue;
    if (!grant || activeUntil.get(conversationId) !== grant ||
        (grant.model === 'pro' && !grant.thinkingFailed && now - grant.evidenceAt < PRO_SILENCE_MS)) continue;
    if (goalPendingReplyFor(conversationId) || silenceHeldByCalls(conversationId, grant, now)) continue;
    if (continuationForSession(session.id)) continue;
    // Canonical message replacement leaves sequence gaps; the summary count is not a cursor.
    const [boundary] = await readRecentEvents(session.id, 1);
    if (!boundary) continue;
    // ACK and listening expiry are the same repair, even while Goal is Off.
    // New work may reuse this source turn, but earns a different repair token.
    const turnId = `g-silence-${held.token}`;
    try {
      await acceptGoalReplyNow({
        conversationId,
        sessionId: session.id,
        silenceSourceTurnId: grant.turnId ?? undefined,
        silencePro: grant.model === 'pro',
        ...(grant.thinkingFailed || grant.model !== 'pro' ? { listenUntil: grant.until } : {}),
        replyId: `silence:${held.token}`,
        turnId,
        eventSeq: boundary.seq,
        blocked: false,
        handledOnly: true,
        current: () => activeUntil.get(conversationId) === grant && repairsInFlight.get(conversationId) === held &&
          !silenceHeldByCalls(conversationId, grant) && !stopRequestedFor(conversationId) && !goalActiveFor(conversationId)
      });
      if (activeUntil.get(conversationId) !== grant || silenceHeldByCalls(conversationId, grant)) {
        const pending = goalPendingReplyFor(conversationId);
        if (pending?.turnId === turnId) await withdrawSilenceGoalReplyNow(conversationId, pending.replyId);
      }
      logInfo(`bridge: ${conversationId} stayed silent after its reload — retaining the handled source for explicit activation`);
    } catch (err) {
      logWarn(`bridge: could not file the Goal ticket for ${conversationId} — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Reuse silence's exact work grant and confirmed refresh; only the outbox owns the ticket. */
async function fileSilenceInputTicket(conversationId: string, now: number, listenUntil?: number): Promise<boolean> {
  const grant = activeUntil.get(conversationId);
  const repair = repairsInFlight.get(conversationId);
  if (!grant?.turnId || now - grant.evidenceAt < silenceWindowMs(grant) ||
      repair?.reason !== 'silence' || repair.state !== 'done' || repair.sessionId !== grant.sessionId ||
      !await answerHasMcpCall(grant.sessionId, conversationId, grant.turnId)) return false;
  const current = () => activeUntil.get(conversationId) === grant && repairsInFlight.get(conversationId) === repair &&
    !stopRequestedFor(conversationId) && !isChatBlocked(conversationId) &&
    !continuationForSession(grant.sessionId) && !silenceHeldByCalls(conversationId, grant) &&
    // Ordinary silence needs a quiet recorder. An exact failed-source receipt can
    // publish its existing listening deadline while an unrelated chat is recording;
    // grant identity and the outbox's source/work checks still fence renewed work.
    (observationWritesInFlight === 0 || (grant.thinkingFailed === true && repair.progress?.turnId === grant.turnId));
  if (await fileSilenceInput(grant.sessionId, conversationId, grant.turnId, current,
    grant.thinkingFailed || grant.model !== 'pro' ? grant.until : listenUntil)) return true;
  return recoveryInputAllowed(grant.sessionId, conversationId) &&
    fileRecoveryInput(grant.sessionId, conversationId, grant.turnId, grant.model === 'pro', current,
      (lastBrowserRecoveryAt.get(conversationId) ?? now) + recoveryBusyMs(grant.model === 'pro'), repair.progressId);
}

/**
 * Puts a freshly resumed chat on the activity clock the moment the session moves onto it.
 *
 * Chat B has just been handed the brief and told to carry on, so from here it is expected to
 * work — yet nothing said so. The recorder learns of B's turn only from B's own page, and a
 * page whose reporting never gets going leaves B invisible to every recovery path: on
 * 2026-09-02 B's first two calls each waited out the identity window as nobody's, and the
 * unattributed incident had no suspect to reload because B had never reported a turn. The
 * grant a turn start would have made is what makes B a suspect the incident may reload and,
 * failing any sign of life at all, what hands it silence's one reload. B's first attributed
 * call or observed turn takes over the clock exactly as for any working chat.
 */
function armResumedChat(sessionId: string, conversationId: string): void {
  grantActivity(conversationId, sessionId);
  logInfo(`bridge: resumed chat ${conversationId} armed — expecting its first attributed call`);
}

/** A real return lifts the persisted dismissal. Reuse the unfinished turn's last
 * exact work timestamp, never treat polling/replayed history as fresh model work. */
async function restoreReturnedPageActivity(conversationId: string, sessionId: string): Promise<void> {
  const session = await getSession(sessionId);
  if (session?.conversationId !== conversationId || session.browserRecoveryDismissedAt !== undefined ||
      !session.activeTurnId || session.lastToolCallAt === null || activeUntil.has(conversationId)) return;
  const selected = session.selectedModel;
  const grant: ActivityGrant = { sessionId, turnId: session.activeTurnId,
    evidenceAt: session.lastToolCallAt, until: session.lastToolCallAt,
    model: selected?.conversationId === conversationId ? isProModel(selected.model, selected.reasoningEffort) ? 'pro' : 'other' : 'unknown',
    ...(selected?.conversationId === conversationId && isDeliberateEffort(selected.reasoningEffort) ? { deliberate: true as const } : {}),
    mcpBacked: true };
  if (!await silenceSourceCurrent(conversationId, grant) || activeUntil.has(conversationId)) return;
  grantActivity(conversationId, sessionId, Math.min(Date.now(), grant.evidenceAt), CHAT_SILENCE_MS, grant);
}

/** A real terminal — stable final answer, explicit stop, worker finish — spends the deadline. */
function endActivity(conversationId: string): void {
  activeUntil.delete(conversationId);
  armSilenceSweep();
}

/** Drops a chat out of the activity ledger entirely, once nothing is waiting on it. */
function forgetActivity(conversationId: string): void {
  activeUntil.delete(conversationId);
  armSilenceSweep();
}

/**
 * Inspects the ledger *on* the earliest silence deadline instead of at the next 30-second tick.
 *
 * The two-minute window is a contract with the user, and the maintenance interval was quietly
 * spending a second window on top of it: a deadline that expired one second after a tick waited
 * the full thirty for the next one, and only then did the extension's own thirty-second alarm
 * start. A chat measured silent at 2:00 was reloaded at up to 3:00 — the observed 2:40 case.
 *
 * Only the app half is fixable here. Chrome's alarm floor is thirty seconds and there is no
 * channel that lets this process wake a stopped service worker, so the browser hop keeps its
 * bound; what this removes is the entire hop this side owns. Arming on the earliest deadline
 * rather than per chat keeps one timer no matter how many chats are open, and a deadline pushed
 * forward by later activity only costs one early wake-up that finds nothing expired.
 */
function armSilenceSweep(now = Date.now()): void {
  let earliest = Number.POSITIVE_INFINITY;
  for (const grant of activeUntil.values()) {
    if (grant.until > now) earliest = Math.min(earliest, grant.until);
    const visibleUntil = activityDeadline(grant);
    if (!grant.thinkingFailed && visibleUntil > now) earliest = Math.min(earliest, visibleUntil);
  }
  // Only a repair explicitly deferred by a provider Retry-After joins this timer. Ordinary
  // Goal/compaction cold starts keep the exact upstream queue-time authority path.
  for (const [conversationId, deferred] of providerDeferredColdStarts) {
    const repair = repairsInFlight.get(conversationId);
    if (repair !== deferred.repair || repair.state === 'done' ||
        (repair.state !== 'queued' && !(repair.state === 'handed' && !repair.claimed))) {
      providerDeferredColdStarts.delete(conversationId);
      continue;
    }
    if (repair.notBefore > now) earliest = Math.min(earliest, repair.notBefore);
  }
  if (!Number.isFinite(earliest)) {
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = null;
    return;
  }
  // Always the earliest deadline across every watched chat, re-armed from scratch. Keeping an
  // already-scheduled wake-up when it happens to be early enough looks like the cheaper move and
  // is how this went wrong once already: the held handle is only as good as the clock it was
  // created on, and a stale one parks the whole ledger on a wake-up that is never coming. One
  // timer for all chats means re-arming can never delay a quiet chat behind a busy one.
  if (silenceTimer) clearTimeout(silenceTimer);
  silenceTimer = setTimeout(
    () => {
      silenceTimer = null;
      // Deliberately the ledger pass alone, not runStaleSwarmSweep(). The maintenance sweep is
      // async and de-duplicated against itself, so a tick that lands while an earlier one is still
      // reading durable state is dropped — and the punctual wake-up would be exactly the tick to
      // lose. The ledger reads exact recorded model identity before changing a grant; whatever
      // the resulting queue implies for a worker's slot remains the full sweep's business.
      void inspectSilentChats(Date.now()).then((pass) => {
      wakeDueProviderDeferredRecovery(Date.now());
      // A chat whose one repair was already carried out is the sweep's to retire, because letting
      // go of it can free a worker slot. Hand that half back rather than doing it from here.
      if (pass.spent.length > 0) {
        void runStaleSwarmSweep().catch((err: Error) => logWarn(`stale swarm sweep failed: ${err.message}`));
      }
      armSilenceSweep();
      }).catch((err: Error) => logWarn(`silence sweep failed: ${err.message}`));
    },
    Math.max(1, earliest - now + 1)
  );
  silenceTimer.unref?.();
}

/** The first incident owns both deadlines; later calls never move them. */
const UNATTRIBUTED_SINGLE_WINDOW_MS = 15_000;
const UNATTRIBUTED_FIRST_WINDOW_MS = 60_000;
const UNATTRIBUTED_FINAL_WINDOW_MS = 5 * 60_000;

interface UnattributedCandidate {
  conversationId: string;
  sessionId: string;
  endedTurns: number;
  turnId: string | null;
}
interface UnattributedIncident {
  startedAt: number;
  firstDueAt: number;
  pass: 0 | 1 | 2;
  firstAttemptAt: number | null;
  lastUnknownStartedAt: number;
  ready: Promise<void>;
  requestId: string | null;
  /** Fixed opening cohort. Activity expiry is presentation, not a terminal verdict. */
  candidates: UnattributedCandidate[];
  proven: Set<string>;
  dismissed: Set<string>;
}

/** Next fixed repair deadline, never an attribution claim for the anonymous caller. */
export function unattributedRepairEta(now = Date.now(), requestId?: string | null): number | null {
  if (!browserPresent() || (requestId && requestCorrelation(requestId))) return null;
  const known = requestId ? unattributedIncidents.get(requestId) : undefined;
  const eligible = (incident: UnattributedIncident): boolean => incident.pass < 2 && pendingSuspects(incident).length > 0 &&
    (incident.pass === 0 || (incident.requestId !== null && incident.firstAttemptAt !== null &&
      incident.lastUnknownStartedAt > incident.firstAttemptAt));
  // A request-specific budget cannot borrow another incident's ETA or become fresh again.
  if (known && !eligible(known)) return null;
  const pending = known ? [known] : requestId ? [] : [...unattributedIncidents.values()].filter(eligible);
  if (pending.length) return Math.max(0, Math.ceil((Math.min(...pending.map(incident =>
    incident.pass === 0 ? incident.firstDueAt : incident.startedAt + UNATTRIBUTED_FINAL_WINDOW_MS)) - now) / 1000));
  const count = pendingSuspects(null).length;
  return count ? (count === 1 ? UNATTRIBUTED_SINGLE_WINDOW_MS : UNATTRIBUTED_FIRST_WINDOW_MS) / 1000 : null;
}

/**
 * Chats whose recovery stopped after its last pickup reload while the obligation it was collecting
 * is still owed: exactly the chats whose own countdown below reads `pickup-stopped`, so the
 * sidebar and the composer can never disagree. ChatGPT conversation ids, like `blocked`.
 *
 * Every `pickup-stopped` comes from a durable stop mark (a pending input row's `pickupRecovery`,
 * or a pending Goal reply's `pickupStoppedAt`), so only sessions holding one are asked, and a list
 * poll with none reads nothing more. `rows` is the outbox the caller already listed.
 */
export async function recoveryStoppedChats(rows?: readonly import('./session/input.js').InputEntry[]): Promise<string[]> {
  const inputs = rows ?? await listInputs();
  const pending = new Set(inputs.flatMap(row => row.sessionId && ['queued', 'browser', 'tool'].includes(row.state) ? [row.sessionId] : []));
  const candidates = new Set<string>();
  for (const row of inputs) {
    if (row.sessionId && pending.has(row.sessionId) && (row.pickupRecovery?.stoppedAt ||
        (row.pickupRecovery?.attempts ?? 0) >= BROWSER_PICKUP_MAX_ATTEMPTS)) candidates.add(row.sessionId);
  }
  for (const reply of pendingGoalReplies()) if (reply.pickupStoppedAt) candidates.add(reply.sessionId);
  const stopped: string[] = [];
  for (const sessionId of candidates) {
    // One unreadable recovery journal must not take the whole sidebar list down with it, nor
    // hide the other stopped chats: that chat is left out, and its composer still says why.
    try {
      const conversationId = (await getSession(sessionId))?.conversationId;
      if (!conversationId || stopped.includes(conversationId)) continue;
      if ((await sessionRecoveryCountdowns(sessionId, conversationId)).some(row => row.kind === 'pickup-stopped')) stopped.push(conversationId);
    } catch (error) {
      logWarn(`bridge: could not read the recovery state of a stopped chat: ${(error as Error).message}`);
    }
  }
  return stopped;
}

/** Project the actual owners; reading controls cannot file, extend or spend recovery. */
async function sessionRecoveryCountdowns(sessionId: string, conversationId: string): Promise<import('../shared/recovery.js').RecoveryCountdown[]> {
  const rows = await listInputs();
  const queuedAfterTurn = await hasQueuedAfterTurnInput(sessionId);
  const queuedPickups = await pendingQueuedPickups();
  const stoppedQueued = queuedPickups.find(row => row.sessionId === sessionId && row.conversationId === conversationId && row.pickupStoppedAt);
  const boundary = await readRecoveryBoundary(sessionId, activeUntil.get(conversationId)?.turnId);
  const session = await getSession(sessionId);
  if (session?.conversationId !== conversationId || session.browserRecoveryDismissedAt !== undefined || isChatBlocked(conversationId) || stopRequestedFor(conversationId) ||
      supersededSourceConversations().includes(conversationId)) return [];
  // An automatic Compact & Resume owns this chat's recovery while it is open. Its wait for the turn
  // to end was shown only on ChatGPT's page; this app showed an idle chat with nothing happening
  // (2026-10-12). Say where it stands. "Waiting for this turn" only while the turn really works:
  // a dead turn under that label read as a chat waiting on nothing.
  if (continuationForSession(sessionId)) {
    const compaction = compactionWatch.get(conversationId);
    // Only before the request goes out: from then on the chat's own Compact & Resume row shows
    // the brief being written, saved and the new chat opening, and a second row repeated it.
    const phase = compaction?.phase !== 'asking' ? null : sessionInputActivity(session).exact ? 'waiting'
      : compactionDeferrals.has(compaction.token) ? 'held' : 'asking';
    return compaction && phase && pendingContinuations().some(entry => entry.from === conversationId && entry.token === compaction.token)
      ? [{ kind: 'compaction', phase, deadline: Math.max(compaction.nextAt, Date.now()) }] : [];
  }
  const result: import('../shared/recovery.js').RecoveryCountdown[] = [];
  const pendingRepair = repairsInFlight.get(conversationId);
  if (pendingRepair?.sessionId === sessionId && pendingRepair.state !== 'done' && workerRecoveryAllowed(conversationId) && departureAllowsRepair(session)) {
    // The action already holding the browser handout takes precedence over future watches.
    if (pendingRepair.reason === 'assistant-error' && await assistantRepairCurrent(conversationId, pendingRepair))
      return [{ kind: 'assistant-error', deadline: pendingRepair.notBefore }];
    if (pendingRepair.reason === 'unattributed' && await attributionRepairAllowed(pendingRepair, session))
      return [{ kind: 'unattributed', deadline: pendingRepair.notBefore }];
    if (pendingRepair.reason === 'silence' && await silenceRepairCurrent(conversationId, pendingRepair))
      return [{ kind: 'silence', deadline: pendingRepair.notBefore }];
    if (pendingRepair.reason === 'no-tab' || pendingRepair.reason === 'stalled')
      return [{ kind: 'tab-recovery', deadline: pendingRepair.notBefore }];
  }
  const recovery = rows.find(row => row.sessionId === sessionId && row.recovery &&
    (row.state === 'queued' || row.state === 'browser') && row.silenceBoundary);
  if (recovery?.silenceBoundary && recoveryInputAllowed(sessionId, conversationId)) {
    const stoppedAt = recovery.pickupRecovery?.stoppedAt ??
      (stoppedQueued?.inputId === recovery.id ? stoppedQueued.pickupStoppedAt : undefined);
    if (stoppedAt) {
      const attempts = recovery.pickupRecovery?.attempts ?? BROWSER_PICKUP_MAX_ATTEMPTS;
      return [{ kind: 'pickup-stopped', deadline: stoppedAt, attempts, next: 'continue',
        ...(pickupExhausted(attempts, recovery.silenceBoundary.acceptedAt ?? recovery.createdAt ?? Date.now()) ? { exhausted: true as const } : {}) }];
    }
  }
  if (stoppedQueued) {
    const queuedRow = rows.find(row => row.id === stoppedQueued.inputId);
    return [{ kind: 'pickup-stopped', deadline: stoppedQueued.pickupStoppedAt!,
      attempts: stoppedQueued.pickupAttempts, next: queuedRow?.recovery ? 'continue' : 'queue',
      ...(pickupExhausted(stoppedQueued.pickupAttempts, stoppedQueued.acceptedAt) ? { exhausted: true as const } : {}) }];
  }
  const pendingGoal = goalActiveFor(conversationId) ? goalPendingReplyFor(conversationId) : null;
  if (pendingGoal?.pickupStoppedAt && runningToolCalls(conversationId) === 0) {
    const source = await goalReplySourceTurn(sessionId, pendingGoal.silenceSourceTurnId ?? pendingGoal.turnId);
    const [latestQuestion] = await readRecentEvents(sessionId, 1, { kinds: ['user_message', 'turn_start'] });
    const questionPosition = latestQuestion?.kind === 'user_message' ? latestQuestion.origin ?? latestQuestion.seq : latestQuestion?.seq ?? 0;
    if (source && !(latestQuestion && ((pendingGoal.eventSeq > 0 && questionPosition > pendingGoal.eventSeq) ||
        (latestQuestion.kind === 'turn_start' && latestQuestion.turnId !== source)))) {
      const attempts = pendingGoal.pickupAttempts ?? BROWSER_PICKUP_MAX_ATTEMPTS;
      return [{ kind: 'pickup-stopped', deadline: pendingGoal.pickupStoppedAt,
        attempts, next: goalModeFor(conversationId),
        ...(pickupExhausted(attempts, pendingGoal.acceptedAt) ? { exhausted: true as const } : {}) }];
    }
  }
  // Preserve pre-existing recovery/pickup precedence. A 429 only replaces
  // future, not-yet-handed recovery notices; its deadline still fences calls.
  const providerLimit = providerHistoryBackoff(conversationId);
  if (providerLimit) return [{ kind: 'provider-limit', deadline: providerLimit }];
  if (recovery?.silenceBoundary && recoveryInputAllowed(sessionId, conversationId)) {
    const wait = recovery.silenceBoundary.listenUntil ?? 0;
    const pickup = pickupWatch.get(conversationId);
    result.push(wait > Date.now() || !pickup ? {
      kind: recovery.silenceBoundary.nativeBusy ? 'native-busy' : 'post-reload',
      deadline: wait || Date.now(), next: 'continue'
    } : { kind: 'pickup', deadline: pickup.dueAt, visibleAt: pickup.dueAt - 30_000, next: 'continue' });
    return result;
  }
  if (pendingGoal && !pendingGoal.silenceSourceTurnId && runningToolCalls(conversationId) === 0 &&
      await readCompletedFinal(sessionId, conversationId, pendingGoal.turnId) &&
      goalPendingReplyFor(conversationId)?.acceptedAt === pendingGoal.acceptedAt) {
    const next = goalModeFor(conversationId);
    if ((pendingGoal.listenUntil ?? 0) > Date.now())
      return [{ kind: 'native-busy', deadline: pendingGoal.listenUntil!, next }];
    const pickup = pickupWatch.get(conversationId);
    if (pickup) return [{ kind: 'pickup', deadline: pickup.dueAt, visibleAt: pickup.dueAt - 30_000, next }];
  }
  if (browserPresent() && session.browserRecoveryDismissedAt === undefined) {
    const deadlines = [...unattributedIncidents.values()].flatMap(incident => {
      if (incident.pass >= 2) return [];
      const suspect = pendingSuspects(incident).find(candidate => candidate.sessionId === sessionId && candidate.conversationId === conversationId);
      if (!suspect || (session.activeTurnId ?? null) !== suspect.turnId) return [];
      // The attribution watch stays visible for its entire original window.
      // A conditional second check is not itself permission to reload.
      const deadline = incident.pass === 0 ? incident.firstDueAt : incident.startedAt + UNATTRIBUTED_FINAL_WINDOW_MS;
      const retry = incident.pass === 1 && incident.requestId !== null && incident.firstAttemptAt !== null &&
        incident.lastUnknownStartedAt > incident.firstAttemptAt;
      return [{ kind: incident.pass === 0 ? 'unattributed' as const : 'unattributed-wait' as const,
        deadline, ...(retry ? { reload: true as const } : {}) }];
    });
    const earliest = deadlines.sort((a, b) => a.deadline - b.deadline)[0];
    if (earliest) result.push(earliest);
  }
  const grant = activeUntil.get(conversationId);
  if (runningToolCalls(conversationId) > 0) return result;
  const source = boundary?.kind === 'turn_start' || boundary?.kind === 'turn_end' ? boundary.turnId : null;
  if (!source || (session.activeTurnId && session.activeTurnId !== source)) return result;
  if (boundary?.kind === 'turn_end' && boundary.outcome === 'stopped') return result;
  if (!await answerHasMcpCall(sessionId, conversationId, source)) return result;
  const repair = repairsInFlight.get(conversationId);
  const confirmed = repair?.reason === 'silence' && repair.state === 'done' && repair.sessionId === sessionId;
  const owned = grant?.sessionId === sessionId && grant.turnId === source;
  // One presentation window for active and incompletely ended turns. The work
  // owner keeps its actual deadline; native completion cannot reveal it early.
  if (owned && !confirmed &&
      (grant.thinkingFailed || recoveryInputAllowed(sessionId, conversationId) || tabRecoveryWanted(conversationId) || loopAfterTurnFor(conversationId) || queuedAfterTurn)) {
    result.push({ kind: 'silence', deadline: grant.until,
      visibleAt: grant.until - (grant.model === 'pro' ? 300_000 : 30_000) });
    return result;
  }
  // A confirmed reload's listening deadline is not fresh work. Real activity
  // replaces the grant and retires the receipt, withdrawing this row immediately.
  const reloadDeadline = confirmed ? (lastBrowserRecoveryAt.get(conversationId) ?? 0) + recoveryBusyMs(grant?.model === 'pro') : undefined;
  const postReloadDeadline = owned && confirmed && grant.until === reloadDeadline ? grant.until : undefined;
  if (owned && !grant.thinkingFailed && !postReloadDeadline && grant.until > Date.now()) return result;
  const queued = rows.find(row => row.sessionId === sessionId && row.state === 'queued' && row.purpose !== 'decision' &&
    row.silenceBoundary?.conversationId === conversationId && row.silenceBoundary.turnId === source && row.silenceBoundary.listenUntil &&
    (row.silenceBoundary.nativeBusy || boundary?.kind !== 'turn_end' || boundary.outcome !== 'completed'));
  const reply = goalPendingReplyFor(conversationId);
  const goalDeadline = goalActiveFor(conversationId) && reply?.silenceSourceTurnId === source ? reply.listenUntil : undefined;
  const failedDeadline = grant?.sessionId === sessionId && grant.turnId === source && grant.thinkingFailed &&
    repairsInFlight.get(conversationId)?.state === 'done' ? grant.until : undefined;
  const deadline = queued?.silenceBoundary?.listenUntil ?? goalDeadline ?? failedDeadline ?? postReloadDeadline;
  const thinkingFailed = boundary?.kind === 'turn_end' && boundary.reason === 'thinking_failed';
  const next = queuedAfterTurn ? 'queue' : goalDeadline ? goalModeFor(conversationId) : undefined;
  if (deadline) result.push({ kind: !queued?.silenceBoundary?.nativeBusy && deadline === reloadDeadline ? 'post-reload' :
    queued?.silenceBoundary?.nativeBusy || !thinkingFailed ? 'native-busy' : 'thinking-failed', deadline,
    ...(postReloadDeadline && !queued?.silenceBoundary?.nativeBusy && deadline === reloadDeadline &&
      session.activeTurnId === source ? { generating: true as const } : {}), ...(next ? { next } : {}) });
  return result;
}

/** One scheduler for bounded, request-specific incidents, including their spent budgets. */
const unattributedIncidents = new Map<string, UnattributedIncident>();
let unattributedTimer: NodeJS.Timeout | null = null;
const UNATTRIBUTED_REQUEST_MEMORY = 500;

/** One existing browser-action owner per chat: queued, issued, or acknowledged. */
interface Repair {
  /** Reference to the existing work owner, invalidated when genuine activity replaces it. */
  silenceGrant?: ActivityGrant;
  /** The authored question owns transport recovery across document-local generation changes. */
  assistantSource?: { key: string; turnId: string | null; completed: boolean };
  attribution?: { incident: UnattributedIncident; candidate: UnattributedCandidate };
  claimed?: boolean;
  /** Exact browser document that received this repair's one-shot action claim. */
  claimedBrowserId?: string | null;
  claimedTabId?: number | null;
  claimedDocumentId?: string | null;
  /** A short action lease linearizes the browser action against local recovery takeover. */
  actionStartedAt?: number;
  /** Set while a local recovery source fence is being durably committed. */
  localRecoveryStarted?: boolean;
  /**
   * How many times this exact repair has been offered to a browser that never claimed it.
   *
   * Only the unclaimed path counts. A claimed repair is bounded by the reported-failure ceilings
   * already in this file; this counts the case none of them can see, because every one of them
   * needs a page to report something back.
   */
  offers?: number;
  /**
   * When a page last asked to claim this repair (#1922). A claim refused for the moment still proves
   * a page is there, so offers made while one asked recently are not counted toward the no-page
   * budget, whichever browser polls in between (CodeRabbit on #1953).
   */
  claimAskedAt?: number;
  /** Stable local owner; the browser action is valid only while this session is still here. */
  sessionId: string;
  endedTurns: number;
  state: 'queued' | 'handed' | 'done';
  /** Stable identity of the failure/inactivity episode. A new activity stamp mints a new one. */
  episode: string;
  reason: 'unattributed' | 'assistant-error' | 'no-tab' | 'silence' | 'goal' | 'compaction' | 'stalled';
  /** Cooldown boundary. The browser is never asked before this instant. */
  notBefore: number;
  /**
   * Names this exact handout, and is what a receipt has to quote to be believed.
   *
   * The conversation id is not enough to fence it. A repair is scoped to one broken turn, so
   * one chat can hold several over its life: a receipt for the turn-1 repair, delayed behind a
   * turn that ended and a turn-2 repair that took its place, would otherwise mark turn 2
   * repaired — and turn 2, still broken and now recorded as done, would never be repaired at
   * all. Minted per handout rather than per turn because a turn that names itself is not
   * something this can insist on.
   */
  token: string;
  /** One logical timeline row across every attempt and final outcome. */
  progressId: string;
  /** Durable first-snapshot anchor plus the newest text, used to avoid duplicate snapshots. */
  progress?: { sessionId: string; seq: number; time: number; text: string; turnId: string | null };
  /**
   * The page last found ChatGPT answering again, so it kept the reload for a later pass. The next
   * handouts then do not announce a reload that is not going to happen while the answer runs.
   */
  awaitingStream?: boolean;
}

const REPAIR_ACTION_LEASE_MS = 60_000;

/**
 * Repairs that answer a question about one turn rather than about the chat.
 *
 * The distinction is what makes them retirable only by a *later* turn ending, and therefore
 * what makes them the two that can outlive every fact about them: a page that dies on the
 * broken turn never ends another one. `silence` and `no-tab` are about the conversation, are
 * cleared by ordinary activity, and are not in this set.
 */
const TURN_SCOPED_REPAIRS: ReadonlySet<Repair['reason']> = new Set(['unattributed', 'assistant-error']);

const repairsInFlight = new Map<string, Repair>();
/** Exact provider Retry-After deadline for conversation-history reads. It delays browser recovery; it never creates one. */
const providerHistoryBackoffUntil = new Map<string, number>();
/*
 * A history limit that answers the retry after its own wait with another 429 is still running,
 * and an exact one-minute hold sends the next reload straight back into it. Measured 2026-10-30:
 * a 327k-token chat was limited for half an hour while every reload after the 60-second hold drew
 * another 429. Each limited retry holds longer, the same steps the page's own Retry presses take
 * (content.js LOAD_FAILURE_LIMITED_BACKOFF_MS); ChatGPT's own longer Retry-After still wins. A
 * limit that returns after a quiet quarter of an hour starts over.
 *
 * A limit that outlasts the quarter-hour step keeps growing to 30 and then 60 minutes. Measured
 * 2026-11-05 (#1882): one chat stayed limited for 8.5 hours through 23 retries at a quarter-hour
 * hold, each retry a reload plus the page's own Retry presses. A limit that long is answered with
 * fewer tries, never with none.
 */
const PROVIDER_HISTORY_STREAK_HOLDS_MS = [0, 120_000, 240_000, 480_000, 900_000, 1_800_000, 3_600_000];
const PROVIDER_HISTORY_STREAK_RESET_MS = 15 * 60_000;
const providerHistoryStreaks = new Map<string, { strikes: number; until: number }>();
/** The hold deadline a deferred pickup was last logged for, so each hold is logged once. */
/** How long an automatic Continue may sit untaken before it becomes an ordinary message. */
const RECOVERY_ORDINARY_AFTER_MS = 10 * 60_000;
/** Withheld pickups already logged, by chat, input and reason. */
const pickupWithheldLogged = new Set<string>();
const pickupHeldLogged = new Map<string, number>();
type ProviderDeferredColdStart = {
  repair: Repair;
  pickup: { replyId: string; dueAt: number; attempts: number; expiresAt: number; stoppedAt?: number } | null;
  ticketToken: string | null;
};
/** Queue-time authority snapshots only for Goal/compaction work actually deferred by Retry-After. */
const providerDeferredColdStarts = new Map<string, ProviderDeferredColdStart>();

/**
 * Whether the page may press ChatGPT's Retry on a chat whose history could not load (#2076): only
 * while the app still owes this chat work, and not before the app's own hold for it ends. Each
 * press is another history request; an idle chat leaves Retry to the person.
 */
async function historyRetryView(conversationId: string, sessionId: string | null): Promise<{ historyRetry: { wanted: boolean; until?: number } }> {
  const inputs = sessionId ? await listInputs().catch(() => []) : [];
  // Read after the await: a limit that arrived meanwhile must not be missed (CodeRabbit on #2080).
  const now = Date.now();
  const until = providerHistoryBackoff(conversationId, now);
  const repair = repairsInFlight.get(conversationId);
  tidyCommands();
  const wanted =
    // A finished repair still owes work only while its chat keeps its activity grant (CodeRabbit on #2080).
    (!!repair && (repair.state !== 'done' || (activeUntil.get(conversationId)?.until ?? 0) > now)) ||
    goalPendingReplyFor(conversationId) !== null ||
    // Calls this chat exactly owns; an unattributed call is no chat's work (CodeRabbit on #2080).
    runningToolProgress(conversationId) !== null || chatIsWorkingNow(conversationId, now) ||
    // A worker wake still waiting for delivery into this chat (CodeRabbit on #2080).
    commands.some(entry => entry.spec.type === 'revive' && entry.spec.conversationId === conversationId && !revivalDeliveryProven(entry)) ||
    (sessionId !== null && (!!continuationForSession(sessionId) ||
      inputs.some(row => row.sessionId === sessionId && ['queued', 'browser', 'tool'].includes(row.state))));
  return { historyRetry: { wanted, ...(until !== null ? { until } : {}) } };
}

function providerHistoryBackoff(conversationId: string, now = Date.now()): number | null {
  const until = providerHistoryBackoffUntil.get(conversationId);
  if (!until) return null;
  if (until <= now) {
    providerHistoryBackoffUntil.delete(conversationId);
    return null;
  }
  return until;
}

function noteProviderHistoryBackoff(conversationId: string, observations: readonly ChatObservation[]): void {
  const now = Date.now();
  for (const [id, deadline] of providerHistoryBackoffUntil) if (deadline <= now) providerHistoryBackoffUntil.delete(id);
  for (const [id, streak] of providerHistoryStreaks) if (now - streak.until > PROVIDER_HISTORY_STREAK_RESET_MS) providerHistoryStreaks.delete(id);
  let until = providerHistoryBackoff(conversationId, now) ?? 0;
  for (const item of observations) {
    if (item.kind !== 'chat_error' || item.blocking !== true || !Number.isFinite(item.retryAt) ||
        item.retryAt! <= now || item.retryAt! - item.time > 24 * 60 * 60_000) continue;
    // Only a limit seen after the previous hold ran out is a failed retry; one inside the hold, or
    // a replay of an older notice, belongs to the episode already counted.
    const streak = providerHistoryStreaks.get(conversationId);
    const strikes = !streak || item.time - streak.until > PROVIDER_HISTORY_STREAK_RESET_MS ? 0
      : item.time >= streak.until ? streak.strikes + 1 : streak.strikes;
    const floor = item.time + PROVIDER_HISTORY_STREAK_HOLDS_MS[Math.min(strikes, PROVIDER_HISTORY_STREAK_HOLDS_MS.length - 1)]!;
    until = Math.max(until, item.retryAt!, floor);
    if (strikes > (streak?.strikes ?? 0)) {
      logInfo(`bridge: ${conversationId} history was limited again after its wait (retry ${strikes}) — ` +
        `holding automatic recovery ${Math.ceil((until - item.time) / 60_000)} minutes`);
    }
    providerHistoryStreaks.set(conversationId, { strikes, until: Math.max(streak && strikes ? streak.until : 0, until) });
  }
  if (!until) return;
  providerHistoryBackoffUntil.set(conversationId, until);
  // Expired entries are purged above. Never evict a live rate-limit fence,
  // even if more than 500 distinct conversations were throttled.
  const repair = repairsInFlight.get(conversationId);
  if (repair && repair.state !== 'done') {
    repair.notBefore = Math.max(repair.notBefore, until);
    if ((repair.reason === 'goal' || repair.reason === 'compaction') &&
        (repair.state === 'queued' || (repair.state === 'handed' && !repair.claimed))) {
      rememberProviderDeferredColdStart(conversationId, repair);
    }
  }
  armSilenceSweep(now);
}

/** Replayed transcript markers are diagnostics, not new continuation attempts. */
const markedReplacementNotices = new Set<string>();
function noticeMarkedReplacement(conversationId: string, token: string, outcome: string): void {
  const key = `${conversationId}:${token}:${outcome}`;
  if (markedReplacementNotices.has(key)) return;
  markedReplacementNotices.add(key);
  if (markedReplacementNotices.size > 500) {
    for (const old of [...markedReplacementNotices].slice(0, 100)) markedReplacementNotices.delete(old);
  }
  logInfo(`bridge: marked replacement ${conversationId} (${token.slice(0, 8)}): ${outcome}`);
}

/** Explicit departure suspends every automatic page repair until a real return. */
function departureAllowsRepair(session: SessionSummary): boolean {
  return session.browserRecoveryDismissedAt === undefined;
}

/**
 * Whether this repair may act on a chat the user closed. Automatic repairs wait for the page to
 * return. A Compact & resume the user pressed is that return: dropping it at handout left the
 * ticket to expire ten minutes later as "it took too long" (2026-09-30, live on 2.1.22).
 */
function departureAllowsRepairFor(session: SessionSummary, reason: Repair['reason'], episode: string): boolean {
  return departureAllowsRepair(session) || (reason === 'compaction' && episode.endsWith(':manual'));
}

/** The broker owns worker activity, including sleeping workers in parked families. */
function workerRecoveryAllowed(conversationId: string): boolean {
  const agent = agentInfoForOwnedConversation(conversationId);
  if (agent?.role === 'worker') return ['active', 'detached', 'waking'].includes(agent.state);
  return !isWorkerConversation(conversationId) && !retiredWorkerForConversation(conversationId);
}

/** A sleep from MCP, a final answer or maintenance revokes the same browser handout.
 * Synchronous retirement also fences a pending claim and a subsequent immediate wake. */
function retireInactiveWorkerRecovery(): void {
  let retired = false;
  for (const id of new Set([...activeUntil.keys(), ...repairsInFlight.keys()])) {
    if (workerRecoveryAllowed(id)) continue;
    retired = activeUntil.delete(id) || retired;
    retired = repairsInFlight.delete(id) || retired;
    awaitingReturn.delete(id);
  }
  if (retired) { armSilenceSweep(); changed(); }
}

function repairNeedsClaim(repair: Repair): boolean {
  return ['unattributed', 'assistant-error', 'silence', 'no-tab', 'stalled', 'goal', 'compaction'].includes(repair.reason);
}

/** The queued phase belongs to one live ticket, never to an earlier failed attempt
 * or to a prompt which has since crossed Send and started writing its brief. */
function compactionRepairCurrent(conversationId: string, repair: Repair): boolean {
  if (repair.reason !== 'compaction') return true;
  const entry = continuationForSession(repair.sessionId);
  return !!entry && entry.from === conversationId && entry.state === 'awaiting-summary' &&
    entry.handoffReason === 'compact and resume' &&
    repair.episode.startsWith(`compaction:${entry.token}:${compactionPhaseOf(entry)}:`);
}

/** Recheck the original source immediately before a silence reload can execute. */
async function silenceRepairCurrent(conversationId: string, repair: Repair): Promise<boolean> {
  if (repair.reason === 'goal' && repair.state !== 'done') {
    const watch = pickupWatch.get(conversationId);
    const pickup = (await owedPickups(Date.now())).get(conversationId);
    return !!watch && !!pickup && pickup.replyId === watch.replyId &&
      Date.now() >= pickup.listenUntil && Date.now() < watch.expiresAt &&
      (!pickup.queued ? !goalDraftBusy(conversationId) : true) &&
      runningToolCalls(conversationId) === 0 && !continuationForSession(repair.sessionId) &&
      pickupWatch.get(conversationId) === watch && repairsInFlight.get(conversationId) === repair;
  }
  if (repair.reason !== 'silence' || repair.state === 'done') return true;
  const grant = repair.silenceGrant;
  const current = () => !!grant?.turnId && activeUntil.get(conversationId) === grant &&
    repairsInFlight.get(conversationId) === repair && !stopRequestedFor(conversationId) &&
    !isChatBlocked(conversationId) && !continuationForSession(repair.sessionId) &&
    !silenceHeldByCalls(conversationId, grant);
  if (!current()) return false;
  return await silenceSourceCurrent(conversationId, grant!) && current();
}

/** Scheduler, page return and pre-action claim share the same durable source verdict. */
async function silenceSourceCurrent(conversationId: string, grant: ActivityGrant): Promise<boolean> {
  if (!grant.turnId || !await answerHasMcpCall(grant.sessionId, conversationId, grant.turnId) ||
      await readCompletedFinal(grant.sessionId, conversationId, grant.turnId)) return false;
  const boundary = await readRecoveryBoundary(grant.sessionId, grant.turnId);
  const session = await getSession(grant.sessionId);
  return session?.conversationId === conversationId && session.endedAt === null && session.browserRecoveryDismissedAt === undefined &&
    !isChatBlocked(conversationId) && !stopRequestedFor(conversationId) &&
    (!session.activeTurnId || session.activeTurnId === grant.turnId) &&
    !!boundary && boundary.kind !== 'user_message' && boundary.turnId === grant.turnId &&
    !(boundary.kind === 'turn_end' && boundary.outcome === 'stopped');
}
/** Last browser action per exact chat. Error/no-tab recovery shares a cooldown; owned schedules do not. */
const lastBrowserRecoveryAt = new Map<string, number>();

/**
 * The user turn on which each chat has already spent its one error reload.
 *
 * Every message the user sends buys the chat one reload for an error ChatGPT shows during the
 * answer, and exactly one: a second reload of the same broken turn is the same repair that
 * already failed, and it costs the turn another answer to find that out again. The budget is
 * keyed to the canonical authored question. A replacement document's generation and a
 * failed end cannot buy another reload. Legacy recordings without a question use their
 * latest recorded start, which also survives its own end.
 *
 * This is the error reload's budget alone. Silence answers a different question — is this chat
 * alive at all — and carries no budget beyond its own two minutes; an `unattributed` reload is
 * rationed by its request-specific two-attempt incident. None of the
 * three waits on, or is refused because of, another.
 *
 * Reserved at the browser's action claim, before Chrome can reload. A lost ACK cannot
 * refund it when another recovery takes over. Only a positive no-action failure can release it.
 */
const turnRepairSpent = new Map<string, { sessionId: string; turnKey: string; token: string; at: number }>();

/**
 * Answers whose interrupted-response reload the user cancelled (#1032). Keyed like the spent
 * budget, by the question that owns the answer: the page keeps re-reporting the same lost stream,
 * and each notice must not bring the countdown back. The next question is a new answer.
 */
const assistantRecoveryCancelled = new Map<string, { sessionId: string; turnKey: string }>();

function assistantRecoveryCancelledFor(conversationId: string, sessionId: string, turnKey: string): boolean {
  const cancelled = assistantRecoveryCancelled.get(conversationId);
  return cancelled?.sessionId === sessionId && cancelled.turnKey === turnKey;
}

/**
 * The user's "don't reload this answer". Only a reload the browser has not claimed can be
 * withdrawn; a claimed one is already happening. Returns whether a countdown was cancelled.
 */
const HISTORY_LIMIT_REFUSAL = 'ChatGPT limits its chat\'s history';

/** Why the person's one click did nothing; the renderer words each one (CodeRabbit on #1979). */
export type PickupNowRefusal = 'no-chat' | 'history-limit' | 'nothing-waiting' | 'changed' | 'not-sent' | 'not-started';

/**
 * The person's one click on a chat whose next step was not picked up (2026-10-31): an automatic
 * Continue goes as an ordinary message now (a plain Continue was taken at once where the automatic
 * one sat); a queued message or a Goal/Loop step is tried again now. Never inside a history limit.
 * `shown`: the stopped step the button belonged to; a newer one is never acted on in its name.
 * The answer says only what really started: `queued` is a queued ordinary message, not a delivery.
 */
export async function pickupNow(sessionId: string, shown: { next: string; stoppedAt: number }, now = Date.now()):
    Promise<{ ok: true; did: 'queued' | 'retrying' } | { ok: false; code: PickupNowRefusal }> {
  const refuse = (code: PickupNowRefusal, why: string) => {
    logInfo(`bridge: the person asked to pick up session ${sessionId} now; nothing was tried — ${why}`);
    return { ok: false as const, code };
  };
  const conversationId = (await getSession(sessionId))?.conversationId;
  if (!conversationId) return refuse('no-chat', 'it has no ChatGPT conversation yet');
  const limitedUntil = providerHistoryBackoff(conversationId, now);
  if (limitedUntil !== null)
    return refuse('history-limit', `ChatGPT limits ${conversationId}'s history for ${Math.ceil((limitedUntil - now) / 1000)} s more`);
  const owed = (await owedPickups(now)).get(conversationId);
  if (!owed || owed.sessionId !== sessionId) return refuse('nothing-waiting', `nothing is owed in ${conversationId} any more`);
  const current = (await sessionRecoveryCountdowns(sessionId, conversationId)).find(row => row.kind === 'pickup-stopped');
  if (!current || current.next !== shown.next || current.deadline !== shown.stoppedAt)
    return refuse('changed', `the stopped step shown (${shown.next}, stopped ${new Date(shown.stoppedAt).toISOString()}) is no longer the one waiting in ${conversationId}`);
  // A history limit can arrive while the reads above ran: nothing is tried inside it (CodeRabbit on #1979).
  const limitedLate = providerHistoryBackoff(conversationId, Date.now());
  if (limitedLate !== null) return refuse('history-limit', `ChatGPT began limiting ${conversationId}'s history meanwhile`);
  if (owed.queued && owed.inputId && shown.next === 'continue') {
    const outcome = await continueAsOrdinaryMessage(owed.inputId, 'the person asked to continue now', 0,
      conversation => providerHistoryBackoff(conversation, Date.now()) !== null ? HISTORY_LIMIT_REFUSAL : null);
    if ('refused' in outcome && outcome.refused === HISTORY_LIMIT_REFUSAL)
      return refuse('history-limit', `ChatGPT began limiting ${conversationId}'s history while the Continue was checked`);
    if ('row' in outcome) {
      pickupWatch.delete(conversationId);
      logInfo(`bridge: the person queued the automatic Continue in ${conversationId} now, as an ordinary message`);
      wakeBrowserWork();
      return { ok: true, did: 'queued' };
    }
    // A queued message of the person's own is no automatic Continue: it is retried instead.
    if (!/no longer a queued automatic Continue/.test(outcome.refused)) return refuse('not-sent', `the Continue in ${conversationId} was not queued: ${outcome.refused}`);
  }
  // The exact owed step the button stood for: a replacement that arrives meanwhile is not tried in
  // its name (CodeRabbit on #1979).
  const focus: PickupFocus = { conversationId, replyId: owed.replyId };
  await inspectOwedPickups(now, focus);
  if (!focus.started) return refuse('not-started', `no retry of ${conversationId} could start now (its tries are used up, or another repair or a gate holds it)`);
  logInfo(`bridge: the person asked to pick up ${conversationId} now; ${focus.started === 'queued' ? 'its Continue was queued as an ordinary message' : 'its next try runs at once'}`);
  wakeBrowserWork();
  return { ok: true, did: focus.started };
}

export async function cancelAssistantRecovery(sessionId: string): Promise<boolean> {
  const conversationId = (await getSession(sessionId))?.conversationId;
  if (!conversationId) return false;
  const repair = repairsInFlight.get(conversationId);
  if (!repair || repair.reason !== 'assistant-error' || repair.sessionId !== sessionId || repair.state === 'done' ||
      repair.claimed || !repair.assistantSource) return false;
  assistantRecoveryCancelled.set(conversationId, { sessionId, turnKey: repair.assistantSource.key });
  repairsInFlight.delete(conversationId);
  logInfo(`bridge: the user cancelled the interrupted-response reload for ${conversationId}`);
  return true;
}
/**
 * Chats whose last turn ended `failed` or `stalled` and which have produced nothing since.
 *
 * This is the shape of a stopped chat that no watchdog was ever going to report. The reload
 * budget's verdict — the one that reaches the desktop — is only reached by a chat that keeps
 * answering reloads with the same failure. A turn that simply ends and is followed by nothing
 * never gets there: there is no open turn left to watch, the app considers the matter closed,
 * and the conversation sits there.
 *
 * Both outcomes belong here. `failed` is a transport failure; `stalled` is what the page writes
 * for "no visible output and no progress for ten minutes" — a turn that produced nothing at all.
 * For the person watching they are the same standstill, and `stalled` is arguably the worse of
 * the two: a failed turn at least failed visibly, while this one looks like thinking until
 * somebody gives up waiting.
 *
 * Measured on one machine on 2026-09-13: four episodes, 24 + 53 + 76 + 45 minutes, 198 minutes
 * of a working day. The last of them ended when the user noticed, forty-five minutes in. And on
 * 2026-09-25 the `stalled` half: a turn opened at 17:31:59 after a resume, produced nothing, was
 * closed `stalled` at 17:44:44, and the chat then sat untouched with four workers still running
 * until its owner typed a word by hand.
 *
 * Cleared by the chat starting another turn, which is what "it carried on" looks like.
 */
const failedTurnQuiet = new Map<string, { sessionId: string; outcome: 'failed' | 'stalled' }>();


/**
 * The question of the newest recorded turn, when that turn has ended; otherwise null.
 *
 * Measured 2026-09-26 on a resumed prime whose turn ChatGPT lost server-side: the app ended it
 * `stalled` and reloaded, the reloaded page showed Stop for a few seconds before ChatGPT's own
 * "A network error occurred", and claimUnrecordedGeneration() opened a new turn for the same
 * question. That turn had no tool call and no output, stalled ten minutes later, earned another
 * reload, and so on — three rounds, 11:17 → 11:45 → 11:58 — and when the error reload was finally
 * spent, the automatic Continue was refused because the newest turn "has no confirmed local tool
 * call". Handing the page the settled question lets it tell a turn nobody recorded from the one
 * this app has just put down.
 */
function settledQuestionOf(turns: TimelineTurns | undefined): string | null {
  if (!turns) return null;
  let newest: TimelineTurns[string] | null = null;
  for (const turn of Object.values(turns)) if (!newest || turn.origin > newest.origin) newest = turn;
  return newest && newest.endTime !== undefined && typeof newest.questionId === 'string' ? newest.questionId : null;
}

async function assistantRepairSource(sessionId: string): Promise<NonNullable<Repair['assistantSource']>> {
  const [start] = await readRecentEvents(sessionId, 1, { kinds: ['turn_start'] });
  const turnId = start?.turnId ?? null;
  const question = await readLatestUserMessage(sessionId, turnId);
  const session = await getSession(sessionId);
  return { key: question ? `user:${question.messageId}` : `turn:${turnId ?? 'page'}`, turnId,
    completed: !!session?.conversationId && !!await readCompletedFinal(sessionId, session.conversationId, turnId) };
}

/** A queued or handed error can repair only the answer that originally earned it. */
async function assistantRepairCurrent(conversationId: string, repair: Repair): Promise<boolean> {
  if (repair.reason !== 'assistant-error') return true;
  const source = repair.assistantSource;
  if (!source) return false;
  const question = await readLatestUserMessage(repair.sessionId, source.turnId);
  const [start] = question ? [] : await readRecentEvents(repair.sessionId, 1, { kinds: ['turn_start'] });
  const key = question ? `user:${question.messageId}` : `turn:${start?.turnId ?? 'page'}`;
  if (key !== source.key) return false;
  // A full answer first revealed after the failure retires the repair immediately.
  // An error originally filed for an already-completed stuck composer still owns its reload.
  if (!source.completed && await readCompletedFinal(repair.sessionId, conversationId, source.turnId)) return false;
  const spent = turnRepairSpent.get(conversationId);
  return repair.state === 'done' || !spent || spent.sessionId !== repair.sessionId || spent.turnKey !== source.key ||
    (repair.claimed === true && spent.token === repair.token);
}

/**
 * Queues one exact browser action for one inactivity/failure episode.
 *
 * Every trigger converges here. A second reason while an action is already pending is the same
 * recovery, not another reload. Once carried out it stays spent until new activity changes the
 * episode key; the three-minute floor then protects distinct error/no-tab failures. Silence,
 * Goal and compaction carry their own schedules and therefore bypass that unrelated floor.
 */
/**
 * How often one repair may be offered to a browser that never claims it.
 *
 * Re-offering an unclaimed repair is right — a claim can be missed, and the page that missed it
 * is the one that needs the reload — but it had no end. Every give-up in this file reads what the
 * page reports back, so a page that never returns reports nothing, no counter moves, and no
 * ceiling can fire. Measured on one machine on 2026-09-21: a chat whose tab was gone took 645
 * offers between 00:07 and 05:30, one every thirty seconds for five and a half hours, not one of
 * them ever confirmed, and it stopped only because the app was restarted. Other chats in the same
 * log took 9, 6 and 2. Deliberately generous, because a missed claim is ordinary and the remedy
 * is to offer again; this only ends the case where nothing is listening at all.
 */
const UNCLAIMED_REPAIR_OFFERS = 10;
/** Stuck repairs whose chat was already shown once (session and episode), so it is shown only once. */
const unclaimedChatShown = new Set<string>();
/** Which of those a chat's last show belongs to, and when it went out, so a failed show is given back. */
interface ChatShow { key: string; at: number; givenBack?: boolean }
const unclaimedChatShownFor = new Map<string, ChatShow>();
/** Shows of one stuck repair the browser could not carry out: one more try, then the page-less verdict. */
const unclaimedChatShowFailures = new Map<string, number>();
/** A browser that cannot show a chat says so within seconds; a report later than this is not about that show. */
const SHOW_FAILURE_REPORT_MS = 60_000;
const SHOW_RETRIES_PER_REPAIR = 1;

/**
 * The browser took the chat to show it and could not (#2027): it may be shown once more when its offers run
 * out. Only a report soon after the show counts, so an older show's late failure cannot release a newer
 * episode's (a newer episode's show comes at least ten offers later), and repeated failures end in the
 * page-less verdict instead of showing and offering forever (CodeRabbit on #2027).
 */
export function unclaimedChatShowFailed(conversationId: string, now = Date.now()): void {
  const shown = unclaimedChatShownFor.get(conversationId);
  if (!shown || now - shown.at > SHOW_FAILURE_REPORT_MS) return;
  giveBackShow(conversationId, shown);
}

/**
 * One show that did not happen is given back: the episode it belonged to may show once more. It acts on the
 * show it was handed, never on whichever show the chat has now, so a late miss of an older episode cannot
 * release or charge a newer one (CodeRabbit on #2304).
 */
function giveBackShow(conversationId: string, shown: ChatShow): void {
  if (shown.givenBack) return;
  shown.givenBack = true;
  if (unclaimedChatShownFor.get(conversationId) === shown) unclaimedChatShownFor.delete(conversationId);
  const failures = (unclaimedChatShowFailures.get(shown.key) ?? 0) + 1;
  unclaimedChatShowFailures.set(shown.key, failures);
  if (unclaimedChatShowFailures.size > 500) unclaimedChatShowFailures.delete(unclaimedChatShowFailures.keys().next().value!);
  if (failures > SHOW_RETRIES_PER_REPAIR) {
    logWarn(`bridge: the browser could not show ${conversationId} again; its recovery stops when its offers run out`);
    return;
  }
  unclaimedChatShown.delete(shown.key);
  logWarn(`bridge: the browser could not show ${conversationId}; it is shown again if its recovery stays unclaimed`);
}

/**
 * Before a Goal or Loop chat is given up as page-less, a browser running the extension shows its tab once
 * and the offers start over (user, 2026-11-02). Twice on 2026-11-01 a Loop chat's repairs went unclaimed
 * until the app stopped, and showing the chat by hand brought it back at once. Only a browser that can
 * show chats counts: without one nothing would be shown, so the chat gets the page-less notice as before
 * (CodeRabbit on #2027). Worker chats and chats nobody automates are never brought forward.
 */
function showUnclaimedChatOnce(conversationId: string, repair: Repair): boolean {
  const key = `${repair.sessionId}:${repair.episode}`;
  if (unclaimedChatShown.has(key) || !goalActiveFor(conversationId) || isChatBlocked(conversationId) ||
      stopRequestedFor(conversationId) || getConfig().ui.browserOnly === true ||
      !browserWakeConnected() || !revealCapable()) return false;
  unclaimedChatShown.add(key);
  const show: ChatShow = { key, at: Date.now() };
  unclaimedChatShownFor.set(conversationId, show);
  if (unclaimedChatShown.size > 500) unclaimedChatShown.delete(unclaimedChatShown.values().next().value!);
  if (unclaimedChatShownFor.size > 500) unclaimedChatShownFor.delete(unclaimedChatShownFor.keys().next().value!);
  repair.offers = 1;
  logWarn(`bridge: ${conversationId} never claimed ${UNCLAIMED_REPAIR_OFFERS} ${repair.reason} repair offer(s) — showing its tab once before giving up`);
  void recordNote(repair.sessionId, 'The browser did not pick up this chat\'s recovery, so the app is showing its tab to go on.')
    .catch(() => undefined);
  void revealChatInBrowser(conversationId).then(shown => {
    if (shown) return;
    logWarn(`bridge: no browser took ${conversationId} to show it; its recovery is offered ${UNCLAIMED_REPAIR_OFFERS} more times`);
    // A show nobody took shows nothing (#2284: the app was too busy for the browser's poll to land in the four
    // seconds the show waits). It counts as a failed show: tried once more when the offers run out again. This
    // is the app's own timeout, so the age limit of a browser's late report does not apply to it.
    giveBackShow(conversationId, show);
  });
  return true;
}
/** How long a page's refused claim keeps a repair's offers from counting as unclaimed (#1922). */
const CLAIM_ASKED_FRESH_MS = 2 * 60_000;
const unclaimedRepairTold = new Set<string>();
/**
 * Chats this app has concluded have no page, until one reports in again.
 *
 * The bound above ends one repair. It cannot end the supply of them: the silence watch mints a
 * fresh episode every time the chat goes quiet again, and each new episode arrives with its own
 * ten offers. So the verdict is remembered rather than re-derived, and it is lifted by the only
 * thing that can disprove it — the page itself polling for its chat's activity. Deliberately not
 * a timer, because nothing about elapsed time makes a discarded tab come back, and deliberately
 * in memory, because a restart has no page to speak of either and should ask again.
 */
const pagelessChats = new Set<string>();

function rememberProviderDeferredColdStart(conversationId: string, repair: Repair): void {
  if (repair.reason !== 'goal' && repair.reason !== 'compaction') return;
  providerDeferredColdStarts.set(conversationId, {
    repair,
    pickup: pickupWatch.get(conversationId) ?? null,
    ticketToken: continuationForSession(repair.sessionId)?.token ?? null
  });
}

/** Retry-After expiry may need to restart a browser that disappeared after the original handout. */
function wakeProviderDeferredColdStart(conversationId: string, deferred: ProviderDeferredColdStart): void {
  const { repair, pickup, ticketToken } = deferred;
  if (getConfig().ui.browserOnly === true) return;
  if (repairsInFlight.get(conversationId) !== repair ||
      (repair.state !== 'queued' && !(repair.state === 'handed' && !repair.claimed))) return;
  if (Date.now() < repair.notBefore || providerHistoryBackoff(conversationId) !== null) return;
  const lifecycle = bridgeLifecycleEpoch;
  void getSession(repair.sessionId).then(session => {
    if (session?.conversationId !== conversationId || !departureAllowsRepairFor(session, repair.reason, repair.episode)) return;
    const current = () => bridgeLifecycleEpoch === lifecycle && !bridgeShutdownRequested &&
      getConfig().ui.browserOnly !== true &&
      repairsInFlight.get(conversationId) === repair &&
      (repair.state === 'queued' || (repair.state === 'handed' && !repair.claimed)) &&
      Date.now() >= repair.notBefore && providerHistoryBackoff(conversationId) === null &&
      !isChatBlocked(conversationId) && !stopRequestedFor(conversationId) &&
      !supersededSourceConversations().includes(conversationId);
    return wakeBrowserUrl(chatUrl(conversationId), true, getConfig().ui.backgroundChats === true, {
      current: () => {
        if (!current()) return false;
        if (repair.reason === 'compaction') {
          const ticket = continuationForSession(repair.sessionId);
          return !!ticketToken && !!ticket && ticket.from === conversationId &&
            ticket.token === ticketToken && ticket.state === 'awaiting-summary' &&
            ticket.handoffReason === 'compact and resume';
        }
        return owedPickups(Date.now()).then(owed => {
          return current() && !!pickup && !continuationForSession(repair.sessionId) &&
            pickupWatch.get(conversationId) === pickup &&
            owed.get(conversationId)?.sessionId === repair.sessionId &&
            owed.get(conversationId)?.replyId === pickup.replyId;
        });
      }
    });
  }).catch((error: Error) => logWarn(`bridge: could not start browser for ${repair.reason} recovery: ${error.message}`));
}

function wakeDueProviderDeferredRecovery(now = Date.now()): void {
  for (const [conversationId, deferred] of providerDeferredColdStarts) {
    const repair = repairsInFlight.get(conversationId);
    if (repair !== deferred.repair || repair.state === 'done' ||
        (repair.state !== 'queued' && !(repair.state === 'handed' && !repair.claimed))) {
      providerDeferredColdStarts.delete(conversationId);
      continue;
    }
    if (repair.notBefore > now || providerHistoryBackoff(conversationId, now) !== null) continue;
    providerDeferredColdStarts.delete(conversationId);
    wakeProviderDeferredColdStart(conversationId, deferred);
  }
}

function queueBrowserRecovery(
  conversationId: string,
  sessionId: string,
  episode: string,
  reason: Repair['reason'],
  endedTurns = 0,
  now = Date.now(),
  assistantSource?: Repair['assistantSource']
): boolean {
  // A blocked chat is one the user took this app's hands off, and every repair here is a hand
  // going back on: a reload restarts the rogue page's turn machinery, and a reopen gives a
  // conversation whose every tool call is already being refused a brand-new tab to try from.
  // Recovery exists to get a chat working again, which is the opposite of what the user asked
  // for. Every trigger converges on this function — silence, no-tab, unattributed,
  // assistant-error, goal, compaction — so refusing here refuses all of them, and none of them
  // needs its own exemption.
  if (!sessionId || !workerRecoveryAllowed(conversationId) || isChatBlocked(conversationId) || stopRequestedFor(conversationId)) return false;
  // Already answered: this chat has no page, and a fresh episode cannot change that.
  if (pagelessChats.has(conversationId)) return false;
  // The turn's one error reload, already spent. Checked before the episode and state guards
  // below because it outlives both: those forget a repair the moment its episode changes, and
  // the whole point here is that a *new* error on the same broken turn buys nothing.
  if (reason === 'assistant-error') {
    const spent = turnRepairSpent.get(conversationId);
    if (!assistantSource) return false;
    if (assistantRecoveryCancelledFor(conversationId, sessionId, assistantSource.key)) return false;
    // A reload that brought the answer back to work was not a failed remedy. The question does
    // not move while one long answer runs, so without this a stream that dropped twice in an
    // hour was treated as the same broken turn: measured 2026-09-26, a reload at 17:44 resumed
    // a prime for ten minutes of tool calls, the stream dropped again at 17:58, and the chat was
    // left on "Resume stream unavailable" for good. Only an attributed local tool call counts —
    // a page cannot manufacture one.
    // An answer whose final is already recorded is not broken, whatever its stream says next:
    // measured the same day, "Resume stream unavailable" arrived three minutes after that
    // prime's complete final report. That answer earns nothing further.
    const progressed = spent !== undefined && !assistantSource.completed &&
      (lastAttributedCallAt.get(conversationId) ?? 0) > spent.at;
    if (spent?.sessionId === sessionId && assistantSource.key === spent.turnKey && !progressed) return false;
    if (spent) turnRepairSpent.delete(conversationId);
    // Its finished repair carries the same episode name — same question, often the same
    // wording — and would otherwise read below as this very failure already being handled.
    if (progressed && repairsInFlight.get(conversationId)?.state === 'done') repairsInFlight.delete(conversationId);
  }
  const held = repairsInFlight.get(conversationId);
  if (held?.episode === episode) return false;
  // Silence may take an entry away from a turn-scoped repair, and it has to be able to. Those
  // are retired by a *later* turn ending, so a chat whose page died on the broken turn keeps
  // one forever — and a permanent entry here used to mean permanent silence, because this
  // guard read it as "a recovery is already running". Nothing was running. Silence asks the
  // chat-level question instead — is this conversation alive at all — and it is the answer to
  // a stuck turn-scoped repair, not something one may mute. Its reload does everything theirs
  // would have done, so superseding loses no repair.
  //
  // `no-tab` supersedes them for the same reason: the tab those repairs would reload is gone,
  // and the reopen does everything their reload would have done. Neither supersedes `no-tab`
  // itself, which ordinary activity clears and which therefore cannot be the stuck kind.
  const supersedes =
    ((reason === 'silence' || reason === 'no-tab') && TURN_SCOPED_REPAIRS.has(held?.reason as Repair['reason'])) ||
    // The explicit handoff now owns page recovery. Reuse that one pending slot,
    // but never issue another action while the browser already holds a claim.
    (reason === 'compaction' && held?.reason !== 'compaction' && !held?.claimed);
  if (held && held.state !== 'done' && !supersedes) return false;
  // Silence already paid its complete two-minute inactivity boundary. Once genuine new activity
  // starts another episode, layering the unrelated browser-action floor on top delays the next
  // stuck-page recovery beyond its own contract. Assistant-error repairs keep that shared
  // floor; attribution owns its fixed two-attempt schedule. `goal` is exempt for the same reason and a stronger one: it carries its own backoff,
  // which after the opening step is already longer than the shared floor, so applying both would
  // only move the user's stated schedule without changing what protects the page. `no-tab` is
  // exempt because the floor protects a page that is still loading from a second reload, and a
  // closed tab has no page to protect: on 2026-09-03 a worker the user closed sat under the
  // floor for two and a half minutes because a silence reopen had landed moments earlier. One
  // close is one reopen, and it is immediate.
  const policyNotBefore =
    reason === 'silence' || reason === 'goal' || reason === 'compaction' || reason === 'no-tab' || reason === 'unattributed'
      ? now
      : Math.max(now, (lastBrowserRecoveryAt.get(conversationId) ?? 0) + BROWSER_RECOVERY_COOLDOWN_MS);
  const providerUntil = providerHistoryBackoff(conversationId, now);
  const notBefore = Math.max(policyNotBefore, providerUntil ?? 0);
  const repair: Repair = {
    ...(reason === 'silence' ? { silenceGrant: activeUntil.get(conversationId) } : {}),
    ...(assistantSource ? { assistantSource } : {}),
    sessionId,
    endedTurns,
    state: 'queued',
    episode,
    reason,
    notBefore,
    token: '',
    // Names the chat it reloads: Compact & resume moves the session on, and the page paints the
    // row only in this chat, not before the first message of the chat the session moved to.
    progressId: `browser-repair:${conversationId}:${randomBytes(9).toString('base64url')}`
  };
  repairsInFlight.set(conversationId, repair);
  // Queue publication owns the pickup notification, just as the input outbox does.
  // Without it an already-due repair waits for the extension's 30-second alarm.
  // The socket carries no action authority: /status still rechecks eligibility.
  wakeBrowserWork();
  // A queued durable pickup used to wait forever when Chrome itself had exited:
  // nobody remained to collect /status. This same accepted repair owns one cold
  // start through the existing startup owner; no new timer or opening retry exists.
  if ((reason === 'goal' || reason === 'compaction') && providerUntil !== null && notBefore > now) {
    rememberProviderDeferredColdStart(conversationId, repair);
    armSilenceSweep(now);
  } else if ((reason === 'goal' || reason === 'compaction') && getConfig().ui.browserOnly !== true) {
    const pickup = pickupWatch.get(conversationId);
    const ticket = continuationForSession(sessionId);
    const lifecycle = bridgeLifecycleEpoch;
    void getSession(sessionId).then(session => {
      if (session?.conversationId !== conversationId || !departureAllowsRepairFor(session, reason, episode)) return;
      const current = () => bridgeLifecycleEpoch === lifecycle && !bridgeShutdownRequested &&
        getConfig().ui.browserOnly !== true &&
        repairsInFlight.get(conversationId) === repair && repair.state === 'queued' &&
        !isChatBlocked(conversationId) && !stopRequestedFor(conversationId) &&
        !supersededSourceConversations().includes(conversationId);
      return wakeBrowserUrl(chatUrl(conversationId), true, getConfig().ui.backgroundChats === true, {
        current: () => {
          if (!current()) return false;
          if (reason === 'compaction') return !!ticket && ticket.from === conversationId &&
            continuationForSession(sessionId)?.token === ticket.token && continuationForSession(sessionId)?.state === 'awaiting-summary';
          // Queued user work and interrupted-response Continue use this same
          // pickup even with Goal Off. Recheck their actual durable source at
          // both startup fences, including cancellation and a later page close.
          return owedPickups(Date.now()).then(owed => current() && !!pickup &&
            pickupWatch.get(conversationId) === pickup && !continuationForSession(sessionId) &&
            owed.get(conversationId)?.sessionId === sessionId && owed.get(conversationId)?.replyId === pickup.replyId);
        }
      });
    }).catch((error: Error) => logWarn(`bridge: could not start browser for ${reason} recovery: ${error.message}`));
  }
  return true;
}

/**
 * What the owed after-Stop Continue (#2131) needs to know: whether it was sent, whether the chat moved on
 * without it, and whether a turn is running. Read from the session and its inputs at the time of the check.
 */
const owedContinueDeps: OwedDeps = {
  now: () => Date.now(),
  file: (sessionId, turnId) => fileRotationContinueAfterStop(sessionId, turnId),
  state: async (sessionId, conversationId, since) => {
    const session = await getSession(sessionId);
    if (!session || session.conversationId !== conversationId) return 'gone';
    const rows = (await listInputs()).filter(row => row.sessionId === sessionId && row.createdAt >= since - 1_000);
    if (rows.some(row => row.purpose === 'rotation' && row.afterStop === true &&
        (row.state === 'sent' || (row.state === 'browser' && row.sendAuthorizedAt !== undefined)))) return 'delivered';
    // Anything the person wrote after the Stop (here or in ChatGPT) is the chat's next turn: the Continue is not owed any more.
    if (rows.some(row => !(row.purpose === 'rotation' && row.afterStop === true) && row.state !== 'cancelled' && row.state !== 'failed')) return 'moved';
    const [lastQuestion] = await readRecentEvents(sessionId, 1, { kinds: ['user_message'] });
    if (lastQuestion && lastQuestion.time > since) return 'moved';
    return session.activeTurnId ? 'busy' : 'open';
  }
};

/**
 * Meaningful page/call activity is the episode boundary; empty polling is intentionally absent.
 *
 * Two reasons are exempt, because neither is about whether the chat is doing something. An
 * `unattributed` repair is about a broken request-id join, and an `assistant-error` one is about
 * a specific turn whose answer the page said it lost. Both are retired by facts about that turn -
 * the browser carrying the repair out, or the chat finishing a turn since it was filed - and
 * `retireSpentRepairs` owns exactly that. Letting activity delete them instead is what made the
 * error case unreachable: the model keeps running server-side through a lost stream, so the chat
 * goes on producing activity for as long as it stays broken.
 */
function noteRecoveryActivity(conversationId: string): void {
  // The page showed real activity: a suspended tab is owed a fresh reload budget (#2357).
  stalledReloads.delete(conversationId);
  const held = repairsInFlight.get(conversationId);
  if (!held) return;
  if (held.reason === 'unattributed' || held.reason === 'assistant-error') return;
  repairsInFlight.delete(conversationId);
}

/** Applies one accepted observation batch to the recovery episode, after it is durable. */
async function noteRecoveryObservations(
  conversationId: string,
  sessionId: string | null,
  observations: readonly ChatObservation[],
  activity: { meaningful: boolean; working: boolean; terminal: boolean; at?: number; endedTurnId?: string }
): Promise<void> {
  const accessLimit = (item: ChatObservation): boolean => item.kind === 'chat_error' &&
    (item.blocking === true ||
      /^too many requests\b.*temporarily limited.*access.*few minutes/i.test((item.text ?? '').replace(/\s+/g, ' ')));
  noteProviderHistoryBackoff(conversationId, observations);
  if (observations.length) noteOwedActivity(conversationId);
  // A second chat limited within ten minutes makes the pause every chat's (#1694, only while that
  // setting is on). Every access-limit notice counts, with or without a retry time, at the time the
  // page saw it, so a replayed old notice is not new evidence (CodeRabbit on #2051).
  for (const item of observations) {
    if (!accessLimit(item) || item.authoredTime === true) continue;
    const now = Date.now();
    const retryAt = Number.isFinite(item.retryAt) && item.retryAt! > now && item.retryAt! - item.time <= 24 * 60 * 60_000 ? item.retryAt! : null;
    noteChatLimit(conversationId, retryAt, item.time, now);
  }
  // The recorder owns idempotency. Raw batches may contain a historical user row or turn_start
  // beside a newly accepted title, so inferring activity from `stored > 0` re-armed completed
  // chats on every recovery reload. Only the recorder's per-event acceptance verdict may move
  // this clock. A just-authored opening row covers the narrow pre-turn_start fresh-chat window;
  // replayed/history rows explicitly do not.
  // The picker reports changes, not one selection per turn or transport batch.
  // Reuse its recorded exact-chat selection and resolve late evidence without
  // renewing the work clock or changing an already known turn's model.
  const recorded = sessionId ? await getSession(sessionId) : null;
  if (recorded?.browserRecoveryDismissedAt !== undefined) {
    // Departure already consumed the old activity. A late page batch cannot
    // erase newer server-side work which arrived while its tab was closed.
    if (repairsInFlight.get(conversationId)?.state !== 'done') repairsInFlight.delete(conversationId);
    return;
  }
  const ended = observations.findLast(item => item.kind === 'turn_end');
  const thinkingFailed = ended?.outcome === 'failed' && ended.reason === 'thinking_failed' &&
    recorded?.lastTurnOutcome === 'failed' && !recorded.activeTurnId;
  // The replacement document can reveal the failure that the silence reload was
  // already repairing. That same source has spent its reload; learning its outcome
  // is not new work and must not restart the browser or its listening clock.
  const repaired = repairsInFlight.get(conversationId);
  const confirmedAt = lastBrowserRecoveryAt.get(conversationId);
  const sameFailedRepair = thinkingFailed && activity.terminal && ended.turnId &&
    repaired?.reason === 'silence' && repaired.sessionId === sessionId &&
    (repaired.silenceGrant?.turnId ?? repaired.progress?.turnId) === ended.turnId ? repaired : null;
  const selected = recorded?.selectedModel;
  const provenModel = selected?.conversationId === conversationId
    ? isProModel(selected.model, selected.reasoningEffort) ? 'pro' as const : 'other' as const
    : 'unknown' as const;
  const provenDeliberate: { deliberate?: true } =
    selected?.conversationId === conversationId && isDeliberateEffort(selected.reasoningEffort) ? { deliberate: true } : {};
  const unresolved = activeUntil.get(conversationId);
  if (!activity.terminal && unresolved?.model === 'unknown' && unresolved.sessionId === sessionId &&
      recorded?.conversationId === conversationId && (recorded.activeTurnId === unresolved.turnId || unresolved.thinkingFailed) && provenModel !== 'unknown') {
    unresolved.model = provenModel;
    if (provenDeliberate.deliberate) unresolved.deliberate = true;
    // Enrich identity, not activity. In particular, a replacement page's picker
    // must not spend or restart the listening window of its acknowledged reload.
    if (!(repaired?.reason === 'silence' && repaired.state === 'done' && repaired.sessionId === sessionId)) {
      unresolved.until = unresolved.evidenceAt + silenceWindowMs(unresolved);
      armSilenceSweep();
    }
  }
  // Access-limit diagnostics are recorded history, not renewed work. Preserve both the
  // existing deadline and repair/Goal pickup custody unless this batch proves work or a
  // terminal boundary. A completed answer must still retire the repair it supersedes.
  if (activity.meaningful && (activity.working || activity.terminal)) {
    if (sessionId && activity.working && !activity.terminal) {
      // Withdraw reload authority before awaiting the serialized input owner.
      noteRecoveryActivity(conversationId);
      await revokeSilenceInputs(sessionId);
      await revokeSilenceLoop(conversationId);
    }
    if (!sameFailedRepair && (!activity.terminal || !observations.some(item => item.kind === 'turn_end' && item.outcome === 'stalled')))
      noteRecoveryActivity(conversationId);
    notePickupActivity(conversationId);
    // A current-turn interim can push an existing deadline; historical transcript/page rows
    // never enter this verdict and therefore cannot keep a confirmed reload alive.
    if (sessionId && !activity.terminal && activity.working) {
      const liveTurn = liveConversations().find(entry => entry.conversationId === conversationId && entry.sessionId === sessionId)?.activeTurnId;
      const previous = activeUntil.get(conversationId);
      const [sourceBoundary] = !previous && !liveTurn && activity.working
        ? await readRecentEvents(sessionId, 1, { kinds: ['turn_start', 'turn_end'] }) : [];
      const workingTurn = liveTurn ?? (sourceBoundary?.kind === 'turn_end' &&
        ['stalled', 'failed', 'unknown'].includes(sourceBoundary.outcome) ? sourceBoundary.turnId : null);
      let selection: ChatObservation | undefined;
      let turn: Pick<ActivityGrant, 'turnId' | 'model' | 'deliberate'> | undefined = !previous && workingTurn
        ? { turnId: workingTurn, model: provenModel, ...provenDeliberate } : undefined;
      for (const item of observations) {
        if (item.kind === 'model_selection') selection = item;
        if (item.kind === 'turn_start' && item.turnId === liveTurn && previous?.turnId !== item.turnId) {
          turn = { turnId: item.turnId ?? null, model: selection?.kind === 'model_selection' && selection.model ?
            isProModel(selection.model, selection.reasoningEffort) ? 'pro' : 'other' : provenModel,
            ...(selection?.kind === 'model_selection' && selection.model
              ? isDeliberateEffort(selection.reasoningEffort) ? { deliberate: true as const } : {}
              : provenDeliberate) };
        }
        // A batch-local selection applies to its next start. Later starts reuse
        // the retained session selection, just as separate transport batches do.
        if (item.kind === 'turn_start') selection = undefined;
      }
      grantActivity(conversationId, sessionId, Math.min(Date.now(), activity.at ?? Date.now()), CHAT_SILENCE_MS, turn);
    }
  }
  // A Goal or Loop run that ended while this turn ran gives its tabs up now that the turn is over (#2286).
  if (sessionId && activity.terminal && tabReleaseWaiting.has(sessionId)) retryWaitingTabReleases(conversationId);
  const lastEnd = ended?.outcome ?? null;
  // The turn the app stopped to continue in a fresh one (`ui.rotateStopFallback`) shows stopped:
  // calls may run again, and the continue goes as an ordinary message.
  const fencedTurn = rotationFenceTurn(conversationId);
  if (lastEnd === 'stopped' && sessionId && fencedTurn && ended?.turnId === fencedTurn) {
    void clearRotationFence(conversationId);
    // Owed from here until it is sent: a page that refuses it before Send, or a stopped request that keeps
    // working, no longer leaves the chat idle (#2131).
    noteOwedContinue(conversationId, sessionId, fencedTurn, owedContinueDeps);
    void fileRotationContinueAfterStop(sessionId, fencedTurn).then(row => {
      logInfo(row ? `turn rotation: ${conversationId} — turn ${fencedTurn} stopped; continuing in a fresh turn`
        : `turn rotation: ${conversationId} — turn ${fencedTurn} stopped; a message was already waiting, so it goes instead of the continue`);
      changed();
    }).catch(error => logWarn(`turn rotation: ${String(error)}`));
  }
  let terminalGrant = activeUntil.get(conversationId);
  if (thinkingFailed && ended.turnId && sessionId && activity.terminal) {
    // Keep the exact work owner through an error observation, including a reload
    // already handed to Chrome. Only genuine work can replace it and earn a new reload.
    const previous = terminalGrant?.sessionId === sessionId && terminalGrant.turnId === ended.turnId
      ? terminalGrant : sameFailedRepair?.silenceGrant;
    const [work] = previous ? [] : await readRecentEvents(sessionId, 1, {
      kinds: ['user_message', 'assistant_message', 'tool_call', 'page_tool', 'turn_start']
    });
    terminalGrant = previous ?? { sessionId, turnId: ended.turnId, model: provenModel,
      evidenceAt: Math.min(Date.now(), work?.time ?? ended.time), until: 0 };
    terminalGrant.thinkingFailed = true;
    if (terminalGrant.model === 'unknown' && provenModel !== 'unknown') terminalGrant.model = provenModel;
    const confirmed = sameFailedRepair?.state === 'done' && repairsInFlight.get(conversationId) === sameFailedRepair && confirmedAt !== undefined;
    terminalGrant.until = confirmed
      ? confirmedAt + recoveryBusyMs(terminalGrant.model === 'pro')
      : terminalGrant.evidenceAt + silenceWindowMs(terminalGrant);
    activeUntil.set(conversationId, terminalGrant);
    if (confirmed) {
      const pending = goalPendingReplyFor(conversationId);
      if (pending?.silenceSourceTurnId === ended.turnId)
        await deferSilenceGoalReplyNow(conversationId, pending.turnId, terminalGrant.until);
      await fileSilenceInputTicket(conversationId, Date.now());
    }
    await inspectSilentChats(Date.now());
    armSilenceSweep();
  }
  // A failed end is the turn over: nothing is still thinking, so the long window that protects
  // deliberate effort no longer applies. Measured 2026-10-01 on an Extra High prime: the stream
  // died, the error reload found "Resume stream unavailable", the turn ended as failed, and the
  // chat sat toward its twenty-minute window until its owner typed. Two minutes from the failure
  // leaves room for a native retry; the ordinary silence reload and Continue follow.
  if (lastEnd === 'failed' && !thinkingFailed && activity.terminal && sessionId && ended?.turnId &&
      terminalGrant?.deliberate && terminalGrant.sessionId === sessionId && terminalGrant.turnId === ended.turnId &&
      activeUntil.get(conversationId) === terminalGrant) {
    terminalGrant.deliberate = undefined;
    const failedAt = Math.max(terminalGrant.evidenceAt, Math.min(Date.now(), ended.time ?? Date.now()));
    terminalGrant.until = Math.min(terminalGrant.until, failedAt + CHAT_SILENCE_MS);
    armSilenceSweep();
  }
  // Another turn is the chat carrying on, and the only thing that is. Read before the failure
  // below rather than after it: one batch can carry a turn's start and its failed end, and
  // clearing afterwards would file exactly that batch as a chat that kept going.
  if (observations.some((item) => item.kind === 'turn_start')) failedTurnQuiet.delete(conversationId);
  const proTerminal = terminalGrant?.model === 'pro' && (activity.endedTurnId === terminalGrant.turnId ||
    (activity.terminal && !observations.some(item => item.kind === 'turn_end')));
  const awaitingSilenceRefresh = !!lastEnd && !!sessionId &&
    ((lastEnd === 'completed' && recoveryInputAllowed(sessionId, conversationId)) ||
      (['stalled', 'failed', 'unknown', 'interrupted', 'error'].includes(lastEnd) &&
        (recoveryInputAllowed(sessionId, conversationId) || loopAfterTurnFor(conversationId) || await hasQueuedAfterTurnInput(sessionId))));
  const mcpTerminal = !thinkingFailed && !terminalGrant?.thinkingFailed && terminalGrant?.turnId && activity.endedTurnId === terminalGrant.turnId && sessionId && activity.terminal &&
    await turnHasMcpCall(sessionId, conversationId, terminalGrant.turnId);
  const finalTurn = activity.endedTurnId ?? terminalGrant?.turnId;
  // A replacement page can first reveal the exact final after a completed end
  // control. That history backfill is not fresh activity, but its canonical
  // final still consumes the current work grant immediately.
  const observedFinal = observations.some(item => (item.kind === 'assistant_message' &&
    (item.state === 'final' || item.final === true)) || item.kind === 'native_image');
  const completedFinal = (activity.terminal || observedFinal) && sessionId &&
    await readCompletedFinal(sessionId, conversationId, finalTurn);
  // A short native generation can start and end in one accepted batch. That is
  // still owed work when no canonical final arrived; the terminal UI flag must
  // not prevent the same silence grant that a separately delivered start earns.
  if (!completedFinal && !terminalGrant && sessionId && ended?.turnId && lastEnd !== 'stopped' &&
      !thinkingFailed && activity.working && activity.terminal && activity.endedTurnId === ended.turnId &&
      recoveryInputAllowed(sessionId, conversationId)) {
    const [work] = await readRecentEvents(sessionId, 1, { kinds: ['user_message', 'assistant_message', 'tool_call', 'page_tool', 'turn_start'] });
    if (work && (await getSession(sessionId))?.conversationId === conversationId && !activeUntil.has(conversationId)) {
      grantActivity(conversationId, sessionId, Math.min(Date.now(), work.time), CHAT_SILENCE_MS,
        { turnId: ended.turnId, model: provenModel });
      terminalGrant = activeUntil.get(conversationId);
    }
  }
  // The ten-/two-minute budget is silence recovery only. Final response evidence
  // consumes it even if a local call is still draining; runningToolCalls separately
  // guards actual send/compaction. Replayed finals cannot consume newer work.
  // A rotation is reported as one batch with the rotated turn's end and the fresh turn's start,
  // which never moves the grant; the fresh turn's later work then renews it under the rotated
  // turn's id. That turn has ended, so this later completed final spends its grant too. Without
  // this the chat read as busy, and a message typed after the answer waited for the silence sweep
  // (163 s in the 2.1.40 release round).
  const grantTurnEnded = !!completedFinal && !!terminalGrant?.turnId && !!finalTurn && terminalGrant.turnId !== finalTurn &&
    terminalGrant.sessionId === sessionId && activeUntil.get(conversationId) === terminalGrant &&
    (await readRecentEvents(sessionId!, 20, { kinds: ['turn_end'] })).some(event => event.turnId === terminalGrant.turnId);
  if (completedFinal && terminalGrant && activeUntil.get(conversationId) === terminalGrant &&
      terminalGrant.sessionId === sessionId && ((terminalGrant.turnId ?? null) === (finalTurn ?? null) || grantTurnEnded)) endActivity(conversationId);
  else if (mcpTerminal && terminalGrant && activeUntil.get(conversationId) === terminalGrant) {
    terminalGrant.mcpBacked = true;
    // A completed tool-only response can still acquire its missing final text.
    // Give that accepted completion the ordinary two-minute recovery window;
    // historical replay and the replacement page cannot renew a spent reload.
    if (lastEnd === 'completed' && terminalGrant.model !== 'pro' && ended &&
        !(repaired?.reason === 'silence' && repaired.state === 'done')) {
      terminalGrant.evidenceAt = Math.max(terminalGrant.evidenceAt, Math.min(Date.now(), ended.time));
      terminalGrant.until = terminalGrant.evidenceAt + CHAT_SILENCE_MS;
      armSilenceSweep();
    }
  }
  if (!completedFinal && !thinkingFailed && !mcpTerminal && !awaitingSilenceRefresh && (proTerminal || (activity.terminal && terminalGrant?.model !== 'pro'))) {
    if (proTerminal) endActivity(conversationId);
    else if (lastEnd === 'unknown' && terminalGrant?.model === 'unknown' && terminalGrant.sessionId === sessionId) {
      // Loss of browser completion evidence does not change the last meaningful-work clock.
    } else if (lastEnd === 'failed' && ended?.detail === CONVERSATION_DELETED) {
      // ChatGPT deleted this chat. Its own notice says so; a reload, a "send a message here" note
      // or a stopped-chat notification would all point at a chat that no longer exists.
      endActivity(conversationId);
    } else if ((lastEnd === 'failed' || lastEnd === 'stalled') && sessionId) {
      // Without the mark a `stalled` turn took the `endActivity` branch below instead — it left
      // the silence watch entirely, so nothing reached finishSilentChats, and nothing was said.
      failedTurnQuiet.set(conversationId, { sessionId, outcome: lastEnd });
      grantActivity(conversationId, sessionId, Math.min(Date.now(), activity.at ?? Date.now()));
    }
    else endActivity(conversationId);
  }

  // Recording an alert does not authorize recovery. Older extension documents also publish
  // informational toasts (for example after refreshing connector actions) as chat_error,
  // explicitly marked non-recoverable. Only the DOM transport classifier or an app-owned
  // watchdog may grant recovery authority. The error may precede a page turn, so turn identity,
  // agent binding and recent tool calls are still not prerequisites for a recognized failure.
  const now = Date.now();
  for (const item of observations) {
    if (item.kind !== 'chat_error') continue;
    // A provider access limit is the page saying it will not carry this chat for a few
    // minutes; the notice itself cannot authorize a reload. The DOM classifier identifies that dialog
    // and marks it blocking, so honour its verdict rather than re-deriving one here — this
    // prose only ever matched the English notice, so the same limit in Korean ran the
    // silence watchdog down and asked the browser to recover against a live block. The
    // English match stays for extension documents older than the flag.
    if (accessLimit(item)) {
      // Preserve an active Goal/Loop's existing exact silence owner, without renewing its
      // deadline or creating retry authority from a dismissed dialog. Ordinary chats still
      // retire their watchdog; the normal bounded recovery path owns any later action.
      const grant = activeUntil.get(conversationId);
      const preserveGoalRecovery = !!sessionId && recorded?.conversationId === conversationId &&
        goalActiveFor(conversationId) && grant?.sessionId === sessionId &&
        (!item.turnId || grant.turnId === item.turnId);
      // A chat whose user wants unfinished work continued keeps its watch too, deferred past the
      // limit: ChatGPT's Retry-After when it gave one, otherwise a few minutes, as its dialog asks.
      // Retiring it left a turn that dropped into a limit with no Retry-After stopped for good,
      // though the page came back minutes later (2026-10-12).
      const keepForContinue = !preserveGoalRecovery && !!sessionId && recorded?.conversationId === conversationId &&
        grant?.sessionId === sessionId && (!item.turnId || grant.turnId === item.turnId) &&
        recoveryInputAllowed(sessionId, conversationId);
      if (keepForContinue) {
        grant!.until = Math.max(grant!.until, providerHistoryBackoff(conversationId) ?? item.time + ACCESS_LIMIT_HOLD_MS);
        continue;
      }
      if (!preserveGoalRecovery) endActivity(conversationId);
      continue;
    }
    if (item.recoverable !== true) continue;
    // A page can keep a turn's clock after that turn ended and a newer one ran (a recovered page
    // kept instead of reloaded): its report about the ended turn is stale, and recovering a chat
    // that already moved on only interrupts it (#1922, 16:03 after a turn that ended at 15:54).
    const staleReport = (summary: SessionSummary | null | undefined): boolean => {
      if (!supersededTurn(summary, item.turnId)) return false;
      logInfo(`bridge: ignored an error report for ${conversationId}: its turn ${item.turnId} ended before a newer turn`);
      return true;
    };
    if (staleReport(recorded)) continue;
    // Resume can legitimately return 404 on an idle page. The recorder's exact current
    // generation (not a stale tab's turn or the newest question chosen below) must own H2.
    if (item.reason === 'stream_gone' && (!sessionId || recorded?.conversationId !== conversationId ||
        !item.turnId || recorded.activeTurnId !== item.turnId ||
        await readCompletedFinal(sessionId, conversationId, item.turnId))) continue;
    // Auto-compaction owns this chat's recovery clock until its ticket commits or is cancelled.
    // A native error inside a handoff is not permission for the ordinary two-minute response
    // watchdog to cut across the compaction's own pickup schedule. The failure is still the page
    // saying its answer is gone, so the ticket's next pickup — the same reload of the same chat,
    // under the same bound — is brought forward to the next sweep instead of waiting out its five
    // minutes. That wait is how the 2026-09-02 prime showed "Connection interrupted" for nine
    // minutes while its model went on calling tools behind the dead page.
    if (pendingContinuations().some((entry) => entry.from === conversationId)) {
      if (expediteCompactionPickup(conversationId)) {
        logInfo(`bridge: assistant transport failure — bringing the compaction pickup for ${conversationId} forward`);
      }
      break;
    }
    const source = sessionId ? await assistantRepairSource(sessionId) : null;
    // The reads above yield: the chat may have moved on since, so the report is checked again
    // against the session as it is now, before any recovery is queued (CodeRabbit on #1927).
    if (sessionId && item.turnId && staleReport(await getSession(sessionId))) continue;
    if (item.reason === 'stream_gone') {
      // Source reads yield. A newer question/turn can arrive after the admission check;
      // never attach the old 404 to that newly read question or reserve its budget.
      const current = await getSession(sessionId!);
      const questionId = current?.timelineTurns?.[item.turnId!]?.questionId;
      if (!source || source.turnId !== item.turnId || source.completed || current?.conversationId !== conversationId ||
          current.activeTurnId !== item.turnId || (questionId && source.key !== `user:${questionId}`)) continue;
    }
    // One authored question owns the transport episode, whether fetch or its DOM card wins.
    const episode = `assistant-error:${source?.key ?? 'page'}`;
    // How many turns this chat will have finished once the broken turn is over. The turn that
    // just failed is still open here - its own end is the very next one to arrive - so counting
    // only the ends already in hand would have the failure retire its own repair a few seconds
    // later. Counting the open turn as spent makes the next end after it the first that means
    // anything: a turn the chat actually got through, which is the one fact that says the page
    // recovered without help.
    const live = liveConversations().find((entry) => entry.conversationId === conversationId);
    const endedTurns = (live?.endedTurns ?? 0) + (live?.activeTurnId ? 1 : 0);
    if (
      sessionId && source &&
      queueBrowserRecovery(conversationId, sessionId, episode, 'assistant-error', endedTurns, now, source)
    ) {
      logInfo(`bridge: assistant transport failure — asking the browser to recover ${conversationId}`);
    }
    if (sessionId && item.turnId && source?.turnId === item.turnId && !source.completed)
      await considerAutomaticCompaction(conversationId, sessionId, item.turnId);
    break;
  }
}

/** A waking worker owns pending browser delivery. Ordinary broker active is not page activity. */
function nonDiscardableAgentConversations(): string[] {
  return swarmState().agents
    .filter(
      (agent) =>
        Boolean(agent.conversationId) &&
        agent.state === 'waking'
    )
    .map((agent) => agent.conversationId as string)
    .sort();
}

/** Page observations are diagnostics, never new recovery or ownership authority. */
const FIBER_HEALTH_GRACE_MS = 15_000;
// Hidden pages report every 30 seconds. A missing three-poll stretch is not evidence
// that a newly opened page has had a broken helper for that whole interval.
const FIBER_HEALTH_GAP_MS = 90_000;
const fiberHealth = new Map<string, {
  state: 'absent' | 'empty'; since: number; lastSeenAt: number; announced: 'absent' | 'empty' | null;
}>();

function noteFiberHealth(conversationId: string, raw: string | null, now = Date.now()): void {
  if (raw !== 'absent' && raw !== 'empty' && raw !== 'ok') return;
  const seen = fiberHealth.get(conversationId);
  if (raw === 'ok') {
    fiberHealth.delete(conversationId);
    if (!seen?.announced) return;
  } else {
    if (!seen || seen.state !== raw || now < seen.lastSeenAt || now - seen.lastSeenAt >= FIBER_HEALTH_GAP_MS) {
      fiberHealth.set(conversationId, { state: raw, since: now, lastSeenAt: now, announced: seen?.announced ?? null });
      // Bound first sightings too: transient pages may never earn a log entry.
      if (fiberHealth.size > 200) {
        for (const old of [...fiberHealth.keys()].slice(0, 50)) fiberHealth.delete(old);
      }
      return;
    }
    seen.lastSeenAt = now;
    if (now - seen.since < FIBER_HEALTH_GRACE_MS || seen.announced === raw) return;
    seen.announced = raw;
  }
  const detail = raw === 'absent' ? 'no answer after the helper repair attempt'
    : raw === 'empty' ? 'the helper answered without readable turns; the page may still be loading'
    : 'the helper answered with readable turns';
  const message = `bridge: ${conversationId} reports its page-model helper as ${raw}: ${detail}`;
  if (raw === 'absent') logWarn(message);
  else logInfo(message);
}

/** Bound repeated explanations by chat and cause without changing the recovery decision. */
const REFUSAL_NOTICE_EVERY_MS = 60_000;
const refusalNoticedAt = new Map<string, number>();

function noticeRefusal(key: string, message: string): void {
  const now = Date.now();
  const last = refusalNoticedAt.get(key);
  if (last !== undefined && now >= last && now - last < REFUSAL_NOTICE_EVERY_MS) return;
  refusalNoticedAt.set(key, now);
  if (refusalNoticedAt.size > 500) {
    for (const old of [...refusalNoticedAt.keys()].slice(0, 100)) refusalNoticedAt.delete(old);
  }
  logInfo(message);
}

/**
 * Idle app-owned pages are a reusable resource, independent of durable chat/worker life.
 * Two minutes gives follow-ups a warm page; five minutes releases an unused renderer.
 * The extension still proves the exact document has no draft or generation before closing.
 */
async function browserTabPolicy(openConversations: Set<string>) {
  // Existing cached metadata is the ownership index; never scan transcripts per browser poll.
  const summaries = await listUsageSessions();
  // A Compact & Resume destination is stamped `resume`, but it is the user's own chat moved to a
  // new conversation, not a page this app owns: idle cleanup must never close it (#1012). The
  // superseded source chat stays closable through supersededSourceConversations() below.
  const managed = new Set(summaries.filter(row => row.origin && row.origin.kind !== 'resume' && row.conversationId &&
    openConversations.has(row.conversationId)).map(row => row.conversationId!));
  for (const id of [...supersededSourceConversations(), ...closableWorkerConversations(0)]) if (openConversations.has(id)) managed.add(id);
  for (const agent of swarmState().agents) if (agent.conversationId && openConversations.has(agent.conversationId)) managed.add(agent.conversationId);
  const protectedChats = new Set(nonDiscardableAgentConversations());
  for (const entry of pendingContinuations()) protectedChats.add(entry.from);
  // Recorder history can restore an unclosed old turn. Only the existing live-work grant,
  // running tools, automation/broker obligation and fresh page proof protect pruning.
  for (const [id, grant] of activeUntil) if (grant.until > Date.now()) protectedChats.add(id);
  const inputs = await listInputs();
  // A cancelled send remains a tombstone, not a renderer lease. Only the durable
  // dedicated-helper role and exact claim permit retirement. Opening helpers have no
  // source yet; established helpers must still name a distinct existing source.
  const cancelledDecisionClaims = inputs.filter(row => row.purpose === 'decision' && !row.lifetime &&
    row.state === 'cancelled' && row.owner && row.conversationId && openConversations.has(row.conversationId) &&
    isGoalDecisionChat(row.conversationId) && (!row.decisionSourceSessionId ||
      summaries.some(source => source.id === row.decisionSourceSessionId && source.conversationId !== row.conversationId)));
  for (const row of cancelledDecisionClaims) managed.add(row.conversationId!);
  for (const row of inputs) if (!row.sessionId && row.purpose !== 'decision' && row.deliveredAt !== undefined && row.conversationId && openConversations.has(row.conversationId)) managed.add(row.conversationId);
  for (const id of managed) if (runningToolCalls(id) > 0 || goalActiveFor(id)) protectedChats.add(id);
  for (const row of inputs) {
    if (!['queued', 'browser', 'decision'].includes(row.state)) continue;
    // Queued text follows the durable session; a handed-out claim still protects
    // its exact document until its send outcome is known.
    const target = row.state === 'queued' && row.sessionId && row.purpose !== 'decision'
      ? (await getSession(row.sessionId))?.conversationId : row.conversationId;
    if (target) protectedChats.add(target);
  }
  const lastActivity = new Map<string, number>();
  const note = (id: string | null | undefined, at: number | null | undefined) => {
    if (id && typeof at === 'number' && Number.isFinite(at) && at > 0) lastActivity.set(id, Math.max(lastActivity.get(id) ?? 0, at));
  };
  for (const row of summaries) {
    // Work timestamps survive page reloads; metadata/presence updates are not activity.
    note(row.conversationId, row.startedAt);
    note(row.conversationId, row.lastToolCallAt);
    note(row.conversationId, row.lastTurnEndAt);
    note(row.conversationId, row.lastAssistantFinalAt);
  }
  for (const id of managed) {
    const agent = agentInfoForOwnedConversation(id);
    if (!agent) continue;
    // Prime presence is not work. Worker lastSeenAt tracks accepted work, but its
    // latest sleep/finish already supplies the later tab-retention boundary here.
    note(agent.conversationId, agent.createdAt);
    note(agent.conversationId, agent.activatedAt);
    note(agent.conversationId, agent.finishedAt);
    note(agent.conversationId, agent.sleptAt);
  }
  for (const row of inputs) note(row.conversationId, row.deliveredAt);
  for (const row of cancelledDecisionClaims) note(row.conversationId, row.sendAuthorizedAt ?? row.offeredAt ?? row.createdAt);
  const blocked = [...managed].filter(isChatBlocked);
  for (const id of blocked) {
    protectedChats.delete(id);
    // A blocked model may still emit refused calls. Those are not new user work and
    // must not renew its page forever; the durable user block is the retirement clock.
    const at = chatBlockedAt(id);
    if (at !== null) lastActivity.set(id, at);
  }
  const terminal = new Set([...blocked, ...cancelledDecisionClaims.map(row => row.conversationId!)]);
  const latestDesktopReceipt = new Map<string, (typeof inputs)[number]>();
  for (const row of inputs) {
    if (row.purpose === 'decision' || !row.conversationId || row.deliveredAt === undefined) continue;
    const previous = latestDesktopReceipt.get(row.conversationId);
    if (!previous || row.deliveredAt >= previous.deliveredAt!) latestDesktopReceipt.set(row.conversationId, row);
  }
  // A cancelled new-chat send whose late receipt proves it happened may retire. A
  // later authored follow-up supersedes that cancellation and retains the waiting chat.
  for (const [id, row] of latestDesktopReceipt)
    if ((row.opening || !row.sessionId) && row.state === 'cancelled' && managed.has(id)) terminal.add(id);
  for (const id of managed) {
    const agent = agentInfoForOwnedConversation(id);
    if (agent?.role === 'worker' && !agent.revivable && (agent.state === 'finished' || agent.state === 'failed')) terminal.add(id);
  }
  const idle = [...terminal].filter(id => !protectedChats.has(id) &&
    lastActivity.has(id) && Date.now() - lastActivity.get(id)! >= 120_000);
  const summariesByChat = new Map(summaries.map(row => [row.conversationId, row]));
  const available = [...managed].filter(id => {
    if (protectedChats.has(id) || terminal.has(id) || isChatBlocked(id) || !lastActivity.has(id)) return false;
    const agent = agentInfoForOwnedConversation(id);
    // A sleeping worker keeps its durable identity and report, but need not keep a tab.
    if (agent?.role === 'worker') return agent.state === 'sleeping' && agent.revivable;
    const row = summariesByChat.get(id);
    // An old open turn or mere creation timestamp cannot establish a quiet chat.
    return row?.activeTurnId === null && Math.max(row.lastTurnEndAt ?? 0, row.lastAssistantFinalAt ?? 0) > 0;
  });
  const quietFor = (id: string, ms: number) => Date.now() - lastActivity.get(id)! >= ms;
  const idlePages = available.filter(id => quietFor(id, 300_000));
  return {
    idleReuseAfterMs: 120_000,
    idleCloseAfterMs: 300_000,
    cancelledDecisionClaims: cancelledDecisionClaims.map(row => ({ id: row.id, owner: row.owner, conversationId: row.conversationId })),
    // Only terminal/blocked helpers and superseded sources grant close authority.
    retiredConversations: [...new Set([...idle, ...supersededSourceConversations()])]
      .filter(id => openConversations.has(id) && !protectedChats.has(id)).sort(),
    conversationActivityAt: Object.fromEntries(lastActivity),
    managedConversations: [...managed].sort(),
    reusableConversations: available.filter(id => quietFor(id, 120_000) && !isGoalDecisionChat(id) &&
      !supersededSourceConversations().includes(id)).sort(),
    nonDiscardableConversations: [...protectedChats].sort(),
    blockedConversations: blocked.sort(),
    closableConversations: [...new Set([...idlePages, ...idle, ...supersededSourceConversations().filter(id => openConversations.has(id) && !protectedChats.has(id))])].sort()
  };
}

/**
 * Whether silence or a missing tab may reopen or reload this chat at all.
 *
 * A chat the Goal or Loop switch is driving is always brought back: the loop is the user's
 * standing instruction to keep that chat going, and a closed browser is not a reason to stop
 * carrying it out. Every other chat — a worker, a prime, a plain chat that has called tools —
 * comes back only when the user has turned tab recovery on for them, and that starts off.
 */
function tabRecoveryWanted(conversationId: string): boolean {
  return goalActiveFor(conversationId) || getConfig().multiAgent.recoverAgentTabs;
}

/** The active agent chats for which the browser must keep asking the app for recovery work. */
function browserRecoveryMonitoring(): boolean {
  if (repairsInFlight.size > 0 || activeUntil.size > 0 || pickupWatch.size > 0 || compactionWatch.size > 0) return true;
  return swarmState().agents.some(
    (agent) =>
      Boolean(agent.conversationId) &&
      (agent.state === 'active' || agent.state === 'waking') &&
      tabRecoveryWanted(agent.conversationId as string)
  );
}

/**
 * Turns whose two-minute silence expired either receive their sole browser action or, once that
 * exact action was confirmed, become safe to abandon. Merely handing an action to Chrome is not
 * enough: an unconfirmed handout remains retryable through the existing receipt protocol.
 *
 * Deliberately not gated on the other repair reasons. This is the only check in the app that
 * asks whether a conversation is still alive, so nothing scoped to one of its turns may switch
 * it off — see the supersede rule in `queueBrowserRecovery`.
 */
/**
 * Why silence recovery left a chat alone, said once per grant and reason (#1086).
 *
 * Every exit of the sweep used to be silent, so a chat that never got its automatic Continue left
 * a log that simply stopped: the 2026-10-05 report showed a confirmed error reload and then
 * seventeen quiet minutes. Repeated sweeps of the same grant say nothing new.
 */
const silenceNotes = new Set<string>();

/**
 * Whether the answer this turn belongs to made a recorded local call. A page reloaded after a lost
 * stream opens a new local turn for the same question, and that turn holds none of the calls made
 * before the reload: on 2026-10-12 a prime's turn reopened that way after a delivery timeout, went
 * silent, and silence recovery refused it as having no tool call while every call sat on the turn
 * before it. An earlier turn answering the same question counts.
 */
async function answerHasMcpCall(sessionId: string, conversationId: string, turnId: string): Promise<boolean> {
  if (await turnHasMcpCall(sessionId, conversationId, turnId)) return true;
  if (await deliveredQuestionInWorkingChat(sessionId, conversationId, turnId)) return true;
  const turns = (await getSession(sessionId))?.timelineTurns;
  const turn = turns?.[turnId];
  if (!turn?.questionId) return false;
  for (const [id, earlier] of Object.entries(turns!)) {
    if (id !== turnId && earlier.questionId === turn.questionId && earlier.origin < turn.origin &&
        await turnHasMcpCall(sessionId, conversationId, id)) return true;
  }
  return false;
}
function noteSilence(conversationId: string, grant: ActivityGrant, reason: string): void {
  const key = `${conversationId}:${grant.turnId ?? '-'}:${grant.sessionId}:${reason}`;
  if (silenceNotes.has(key)) return;
  silenceNotes.add(key);
  if (silenceNotes.size > 500) for (const old of [...silenceNotes].slice(0, 100)) silenceNotes.delete(old);
  logInfo(`bridge: silence recovery for ${conversationId} — ${reason}`);
}

/**
 * The grant and repair a silence pass found spent, by chat. The pass awaits tickets and pickups
 * before it retires them, and a new turn that starts meanwhile owns a new grant (every grant is a
 * new object): only what was inspected is this pass's to retire (#1360).
 */
type SpentSilence = Map<string, { grant: ActivityGrant; repair: Repair | undefined }>;

async function inspectSilentChats(now: number): Promise<{ queued: boolean; spent: string[]; inspected: SpentSilence }> {
  let queued = false;
  let deferred = false;
  const spent: string[] = [];
  const inspected: SpentSilence = new Map();
  const markSpent = (conversationId: string, grant: ActivityGrant): void => {
    spent.push(conversationId);
    inspected.set(conversationId, { grant, repair: repairsInFlight.get(conversationId) });
  };
  const compacting = new Set(pendingContinuations().map((entry) => entry.from));
  for (const [conversationId, grant] of activeUntil) {
    if (grant.until > now) continue;
    if (compacting.has(conversationId)) { noteSilence(conversationId, grant, 'a Compact & Resume handoff owns this chat\'s recovery'); continue; }
    // Before the "no recorded call" verdict below: a call waiting for approval was never sent,
    // so none is recorded, and only the user can answer the card. Measured live on 2026-10-06.
    if (approvalCardWaiting(conversationId, now)) {
      noteSilence(conversationId, grant, 'waiting: ChatGPT asks the user to allow or deny a tool call');
      grant.until = now + GOAL_QUIET_MS;
      deferred = true;
      continue;
    }
    // Observation owns liveness, never permission to interrupt the native page.
    // Only an exactly recorded local call in this source turn earns silence repair.
    if (!grant.turnId || !await answerHasMcpCall(grant.sessionId, conversationId, grant.turnId)) {
      if (activeUntil.get(conversationId) === grant) {
        noteSilence(conversationId, grant, grant.turnId
          ? `not available: turn ${grant.turnId} has no tool call recorded for this chat (calls from ChatGPT's code mode are often not attributed)`
          : 'not available: the silent work has no turn');
        markSpent(conversationId, grant);
      }
      continue;
    }
    const pro = await extendedSilenceWindowFor(conversationId, grant.sessionId);
    const afterTurn = recoveryInputAllowed(grant.sessionId, conversationId) || loopAfterTurnFor(conversationId) || await hasQueuedAfterTurnInput(grant.sessionId);
    if (activeUntil.get(conversationId) !== grant) continue;
    const heldBy = silenceHeldByCalls(conversationId, grant, now, true);
    if (heldBy === 'own' || (afterTurn && heldBy === 'unknown')) {
      noteSilence(conversationId, grant, heldBy === 'own'
        ? 'waiting: a tool call of this chat is still running'
        : 'waiting: a tool call whose chat is not known yet is running, and it might be this chat\'s');
      grant.until = now + GOAL_QUIET_MS;
      deferred = true;
      continue;
    }
    if (afterTurn && runningToolCalls(conversationId) > 0)
      noteSilence(conversationId, grant, `going ahead: tool calls whose chat is not known have held it for ${UNKNOWN_CALL_HOLD_MS / 60_000} minutes while it stayed silent`);
    // A blocked chat never gets the reload, so it can never get the confirmation this pass
    // otherwise waits for, and it would sit measured-silent in the ledger — and in the live set
    // the UI paints — for the rest of the process. Its silence is spent the moment it is
    // measured. (A blocked chat's worker slot is not this pass's business: sweepStaleSwarm
    // sleeps it from the block itself, grant or no grant.)
    if (isChatBlocked(conversationId)) {
      noteSilence(conversationId, grant, 'not available: this chat is blocked');
      markSpent(conversationId, grant);
      continue;
    }
    // Only positively identified Pro work earns the longer recovery clock.
    // Unknown models use two minutes plus one minute after the confirmed refresh.
    // Thinking failed shortens only Pro's original inactivity window to five minutes.
    if ((afterTurn || tabRecoveryWanted(conversationId) || grant.thinkingFailed) && now < grant.evidenceAt + silenceWindowMs(grant)) {
      grant.until = grant.evidenceAt + silenceWindowMs(grant);
      deferred = true;
      continue;
    }
    // Not a chat the user wants brought back: its silence is spent the same way, without the
    // reload that would otherwise be its one chance.
    if (!grant.thinkingFailed && !tabRecoveryWanted(conversationId) && !afterTurn) {
      if (now < activityDeadline(grant)) {
        deferred = true;
        continue;
      }
      noteSilence(conversationId, grant, 'not available: automatic recovery is off for this chat and no Goal, Loop or queued message waits on it');
      markSpent(conversationId, grant);
      continue;
    }
    const held = repairsInFlight.get(conversationId);
    if (held?.state === 'done' && !TURN_SCOPED_REPAIRS.has(held.reason)) {
      if (!grant.thinkingFailed && pro && now < grant.evidenceAt + PRO_ACTIVITY_MS) {
        grant.until = grant.evidenceAt + PRO_ACTIVITY_MS;
        deferred = true;
        continue;
      }
      noteSilence(conversationId, grant, `spent: its ${held.reason} reload already happened`);
      markSpent(conversationId, grant);
      continue;
    }
    // A turn-scoped repair is a different question about a different subject, and is superseded
    // below rather than obeyed here; reading one as "a recovery is already running" is what left
    // a chat that had been dead for eighteen minutes unreloaded. Everything else in flight —
    // silence's own action, or a no-tab reopen under its floor — is this path already acting.
    if (held && !TURN_SCOPED_REPAIRS.has(held.reason)) continue;
    // A reload carried out moments ago, that the page has not yet come back from, is the reload
    // silence would ask for. A large chat takes minutes to come back — three, for the 300k-token
    // prime of 2026-09-03 — and a second reload landing on a page still loading starts that wait
    // over: the silence reload landed 23 seconds after an unattributed one, and the chat froze
    // for three more minutes. The page gets the recovery floor to come back; its first sign of
    // life resets the clock as usual, and a page that never returns is reloaded when the floor
    // has run out.
    const lastReload = lastBrowserRecoveryAt.get(conversationId) ?? 0;
    if (awaitingReturn.has(conversationId) && now - lastReload < BROWSER_RECOVERY_COOLDOWN_MS) {
      noteSilence(conversationId, grant, 'waiting: the page has not come back from the last reload yet');
      grant.until = lastReload + BROWSER_RECOVERY_COOLDOWN_MS;
      deferred = true;
      continue;
    }
    // Use the same source verdict as countdown/claim. Otherwise a newer question
    // makes the handout disappear while this scheduler keeps recreating it.
    if (!await silenceSourceCurrent(conversationId, grant)) {
      if (activeUntil.get(conversationId) === grant) {
        const completed = grant.turnId ? await readCompletedFinal(grant.sessionId, conversationId, grant.turnId) : null;
        if (activeUntil.get(conversationId) !== grant) continue;
        // The same work can still be displayed after a close or pending Stop.
        // Preserve its original silence deadline so a real page return does
        // not pretend to be fresh work or start another waiting window.
        // Once the turn's completed final has arrived, retire immediately instead of holding queued work.
        if (completed) {
          noteSilence(conversationId, grant, 'spent: the complete answer arrived');
          markSpent(conversationId, grant);
        } else if (!grant.thinkingFailed && now < activityDeadline(grant)) deferred = true;
        else {
          noteSilence(conversationId, grant, 'spent: the silent work is no longer this chat\'s current turn (a newer question, a close or a Stop)');
          markSpent(conversationId, grant);
        }
      }
      continue;
    }
    if (activeUntil.get(conversationId) !== grant) continue;
    if (queueBrowserRecovery(conversationId, grant.sessionId, `silence:${grant.until}`, 'silence', 0, now)) {
      queued = true;
      logInfo(
        `bridge: active chat silent for ${silenceWindowMs(grant) / 60_000} minutes — asking the browser to reload ${conversationId} once`
      );
    }
  }
  if (deferred) armSilenceSweep(now);
  return { queued, spent, inspected };
}

/** Retires a confirmed one-shot silence recovery after the caller has handled any Worker slot. */
function finishSilentChats(conversationIds: readonly string[], inspected?: SpentSilence): void {
  for (const conversationId of conversationIds) {
    const seen = inspected?.get(conversationId);
    // New work replaced the grant while this pass was awaiting: its watch is not this pass's to end.
    if (seen && activeUntil.get(conversationId) !== seen.grant) continue;
    // The last moment anything is watching this chat. If its final turn failed or stalled and
    // nothing followed, this is where it would otherwise be put down in silence — see
    // failedTurnQuiet. The wording says which of the two happened, because "ended in a transport
    // failure" is not true of a turn that simply never spoke.
    const quiet = failedTurnQuiet.get(conversationId);
    if (quiet) {
      const { sessionId, outcome } = quiet;
      failedTurnQuiet.delete(conversationId);
      void recordNote(
        sessionId,
        outcome === 'stalled'
          ? 'This chat stopped: its last turn ran for ten minutes without producing anything and nothing ' +
            'followed it. Send a message here to start a fresh turn, or continue in a new chat.'
          : 'This chat stopped: its last turn ended in a transport failure and nothing followed it. ' +
            'Send a message here to start a fresh turn, or continue in a new chat.'
      ).catch(() => undefined);
      noticeChatStopped(
        'A chat stopped',
        outcome === 'stalled'
          ? 'Its last turn produced nothing and nothing followed. Send a message there to start a fresh turn.'
          : 'Its last turn failed and nothing followed. Send a message there to start a fresh turn.',
        sessionId
      );
      logWarn(`bridge: ${conversationId} stopped after a ${outcome} turn with nothing following it`);
    }
    forgetActivity(conversationId);
    // Keep the existing exact receipt until genuine activity retires it. A large
    // replacement page can report Thinking failed after this maintenance pass.
    const repair = repairsInFlight.get(conversationId);
    // Likewise a repair filed during those awaits belongs to whatever filed it.
    if (seen && repair !== seen.repair) continue;
    if (repair?.reason !== 'goal' && repair?.reason !== 'unattributed' && (repair?.reason !== 'silence' || repair.state !== 'done' || !repair.progress?.turnId))
      repairsInFlight.delete(conversationId);
  }
  if (conversationIds.length) changed();
}

/**
 * When a chat with an undelivered input or Goal/Loop decision is reloaded, measured from its last sign of life.
 *
 * The first number is the silence window over again, and deliberately the same one: two minutes
 * with nothing arriving is this app's standing definition of a chat that has stopped, and a
 * conversation the loop is driving does not get a different definition just because what stalled
 * was the pickup rather than the turn. The next two wait 5 and 10 minutes; after the third
 * reload the chat shows "Recovery slowed" and the obligation is kept for a manual return. Quick
 * reloads stop there (2026-10-06: endless reloads did more harm than good), but slow retries every
 * 15 to 60 minutes go on within the pickup's lifetime: a chat must not stop for good while it is
 * unfinished (user decision 2026-10-31). See `browserPickupDelay`.
 */
// Asserted non-empty: the opening gap is read unconditionally when a schedule is armed, and a
// schedule with no first step would be a watchdog that never starts.
const PICKUP_BACKOFF_MS = BROWSER_PICKUP_BACKOFF_MS;

/**
 * One reload schedule per chat that still owes input or a Goal/Loop decision.
 *
 * A source gets at most three reloads, after 2, 5 and 10 minutes. Its durable owner stores the
 * count, due time and terminal stop so restart, queue reordering and Goal changes cannot refund it.
 * Activity can postpone the next eligible attempt without resetting that count. The original
 * twelve-hour source lifetime remains an independent bound.
 *
 * The row is keyed to the exact `replyId` it was armed for. A newer final answer is a different
 * obligation and gets its own schedule; a discharged one takes its schedule with it.
 */
/** One durable source episode owns a bounded retry budget; the composer projects its stop reason. */
const pickupWatch = new Map<string, { replyId: string; dueAt: number; attempts: number; expiresAt: number; stoppedAt?: number; inputId?: string; goalReplyId?: string }>();
const PICKUP_WATCH_LIFETIME_MS = 12 * 60 * 60_000;

/**
 * The browser pickups a compaction ticket gets, by what the ticket is waiting for.
 *
 * Three clocks, one per phase, and the phase is read off the ticket's durable position every
 * sweep. A page holds the ticket only while it is the page doing the work; the moment it stops
 * being that page — frozen, discarded, closed, mid-reload — the app's pickup is what keeps the
 * compaction going, and each pickup raises the tab first (a background tab is a throttled one;
 * that is how the 2026-09-03 source page froze solid while its brief was being written).
 *
 * `asking` — the brief has not been asked for yet. Nothing has reached ChatGPT, so recovery starts
 * quickly: every two minutes for an initial five pickups. A manual request may be abandoned after
 * that burst because no Send is uncertain. A threshold-created automatic ticket is different:
 * the source may spend the whole interval draining native/local work, so exhaustion only slows
 * the next retry instead of silently cancelling compaction while the chat keeps growing. A
 * responsive exact source is nudged to retry its durable ticket rather than reloaded out from
 * under its settle/Stop attempt.
 *
 * `writing` — the marked prompt is with ChatGPT and the brief is being generated. A reload here
 * loses nothing (the stable marker recovers a brief already generated or still generating) but
 * the answer takes as long as it takes, so the checkpoint is every five minutes and there are
 * three of them. The ticket is never failed by a pickup in this phase; it stays collectable.
 *
 * `opening` — the brief landed and the replacement chat is owed. The resume command is leased
 * for a quarter of an hour, so that is the cadence, three times.
 *
 * Page activity never pushes any of these; `nextAt` is derived from when the phase began (the
 * ticket's opening, the prompt's durable dispatch) or from the last pickup. A phase change resets
 * the count — the writing phase's three do not include the two the asking phase spent.
 */
type CompactionPhase = 'asking' | 'writing' | 'opening';
const COMPACTION_PICKUPS: Record<CompactionPhase, { every: number; attempts: number }> = {
  asking: { every: 2 * 60_000, attempts: 5 },
  writing: { every: 5 * 60_000, attempts: 3 },
  opening: { every: 15 * 60_000, attempts: 3 }
};
const compactionWatch = new Map<string, { token: string; releaseRefused?: string; phase: CompactionPhase; nextAt: number; attempts: number; backoffs?: number; told?: boolean; slow?: boolean; slowQueuedAt?: number; confirmedAt?: number; streamLost?: boolean; continuedFromSaved?: boolean }>();
/**
 * Why the source page last stopped an automatic ticket's attempt before asking (#1643), by token.
 * Kept until the next pickup lets the page try again, so the chat says it is held, not asking.
 */
const compactionDeferrals = new Map<string, string>();
/**
 * Attempts of an automatic ticket that stopped at the tool-result receipt, by token (2026-11-03): a
 * chat whose history ChatGPT limited never showed its latest results answered, and every attempt for
 * two days ended there or was cut short by a recovery reload while the chat grew past its limit.
 */
const compactionReceiptMisses = new Map<string, { unconfirmed: number; changed: number }>();
/** After one full wait without the receipt, or three attempts cut short, the next one asks without it. */
export function compactionReceiptWaived(misses: { unconfirmed: number; changed: number } | undefined): boolean {
  return !!misses && (misses.unconfirmed >= 1 || misses.unconfirmed + misses.changed >= 3);
}
const AUTOMATIC_ASKING_RETRY_PAUSE_MS = 10 * 60_000;
/** How often an automatic ticket with a written brief tries again to open its new chat after the quick tries (#1882). */
const AUTOMATIC_OPENING_SLOW_MS = 60 * 60_000;
const AUTOMATIC_WRITING_SLOW_MS = 60 * 60_000;
/**
 * How many slowed extra bursts an automatic pre-Send ticket gets before it is abandoned like a
 * manual one. Each pickup reloads the source page, so an unbounded retry turns a chat that can
 * never reach Send — #419: a turn that died mid-tool-call leaves results the page will never
 * acknowledge — into a reload every two minutes for as long as the chat exists. After this the
 * next working turn opens a fresh ticket, as before.
 */
const AUTOMATIC_ASKING_RETRY_BURSTS = 2;

/**
 * How long a fully sent result must have been out before the compaction barrier counts it as received.
 * ChatGPT starts its next call 4–7 s after a result (measured live, 2026-10-19), so a longer grace
 * never sees a moment with nothing running; delivery through the tunnel takes well under a second.
 */
const SENT_RESULT_GRACE_MS = 1_500;

/** Whether a recorded question is its conversation's first, by ChatGPT's own parent ("root"), by question. */
const firstQuestions = new Map<string, boolean>();
async function questionIsFirst(sessionId: string, messageId: string, conversationId: string): Promise<boolean> {
  const key = `${sessionId}\n${conversationId}\n${messageId}`;
  const known = firstQuestions.get(key);
  if (known !== undefined) return known;
  const rows = await readRecentEvents(sessionId, 400, { kinds: ['user_message'] }).catch(() => []);
  const question = rows.find(event => event.kind === 'user_message' && event.messageId === messageId);
  // Not recorded yet, or recorded without a parent: unknown, so asked again on the next pull.
  if (question?.kind !== 'user_message' || !question.parentId) return false;
  const first = question.parentId === 'root';
  firstQuestions.set(key, first);
  if (firstQuestions.size > 256) firstQuestions.delete(firstQuestions.keys().next().value!);
  return first;
}

function compactionPhaseOf(entry: ContinuationView): CompactionPhase {
  if (entry.state !== 'awaiting-summary') return 'opening';
  return sendUnattempted(entry.sourceSend) ? 'asking' : 'writing';
}

/**
 * Makes a ticket's next pickup due on the next sweep, within the same bound.
 *
 * The schedule is not otherwise moved by page activity, and this adds no attempts: a pickup
 * brought forward is one of the phase's own. False when there is no open ticket for the
 * chat, the bridge is stopped, or its pickups are exhausted.
 */
function expediteCompactionPickup(conversationId: string): boolean {
  const entry = pendingContinuations().find((candidate) => candidate.from === conversationId);
  if (!entry || entry.handoffReason !== 'compact and resume' || compactionWatchFloor === null) return false;
  const phase = compactionPhaseOf(entry);
  const watch = compactionWatch.get(conversationId);
  if (watch && watch.token === entry.token && watch.phase === phase) {
    if (watch.attempts >= COMPACTION_PICKUPS[phase].attempts) return false;
    // An hourly retry waits for its hour: a transport error is not a reason to reload now (CodeRabbit on #2189).
    if (watch.slow) return false;
    watch.nextAt = 0;
    watch.streamLost = true;
    return true;
  }
  compactionWatch.set(conversationId, { token: entry.token, phase, attempts: 0, nextAt: 0, streamLost: true });
  return true;
}

export { expediteCompactionPickup as expediteCompactionPickupForTests };

/** A switch change revokes the repair, but never refunds this source's spent budget. */
function forgetGoalWatch(conversationId: string): void {
  // An input can be queued immediately before Off, before the next watch sweep sees it.
  // Retain the source tombstone even then; only a new source or expiry replaces it.
  if (repairsInFlight.get(conversationId)?.reason === 'goal') repairsInFlight.delete(conversationId);
}

/**
 * Serving epoch and minimum start time for restored pickups. Durable current-owner
 * obligations survive restart, but receive their normal first grace period on startup.
 * Their original expiry remains authoritative; history alone creates no obligation.
 */
let pickupWatchFloor: number | null = null;
let compactionWatchFloor: number | null = null;

/** A stopped pickup with no slow retry left: its attempts, or its lifetime, are used up. */
function pickupExhausted(attempts: number, acceptedAt: number, now = Date.now()): boolean {
  return attempts >= BROWSER_PICKUP_ATTEMPT_LIMIT || now - acceptedAt >= PICKUP_WATCH_LIFETIME_MS;
}

/** Any sign of life pushes the next reload out by the gap this chat is currently on. */
function notePickupActivity(conversationId: string): void {
  const watch = pickupWatch.get(conversationId);
  if (!watch) return;
  watch.dueAt = Date.now() + browserPickupDelay(watch.attempts);
  // A postponed deadline is saved with its owners, so a restart does not reload the chat early by
  // the deadline it had before (CodeRabbit on #1971). Before the first reload there is none to save.
  if (watch.attempts === 0) return;
  const state = { attempts: watch.attempts, nextAt: watch.dueAt, ...(watch.stoppedAt ? { stoppedAt: watch.stoppedAt } : {}) };
  if (watch.inputId) void syncQueuedPickupRecoveryNow(watch.inputId, watch.replyId, state)
    .catch(error => logWarn(`bridge: could not save the postponed pickup in ${conversationId}: ${String(error)}`));
  if (watch.goalReplyId) void syncGoalPickupRecoveryNow(conversationId, watch.goalReplyId, state)
    .catch(error => logWarn(`bridge: could not save the postponed Goal pickup in ${conversationId}: ${String(error)}`));
}

/**
 * One pickup tree for authored input, unfinished Continue and final-driven Goal/Loop.
 * Their durable owners retain text/decision debt; this projection elects one source per
 * chat and shares its reload budget. A reload never generates a second obligation. */
type OwedPickup = { conversationId: string; sessionId: string; replyId: string; acceptedAt: number; listenUntil: number; pro: boolean; queued: boolean;
  inputId?: string; goalReplyId?: string; pickupAttempts: number; pickupNextAt?: number; pickupStoppedAt?: number };
async function owedPickups(now: number): Promise<Map<string, OwedPickup>> {
  const owed = new Map<string, OwedPickup>();
  for (const reply of pendingGoalReplies(now)) {
    const pending = goalPendingReplyFor(reply.conversationId);
    if (!pending) continue;
    if (!goalActiveFor(reply.conversationId) || goalDraftNeedsIntervention(reply.conversationId) || !await loopReplyHasAuthority(reply.sessionId, reply.conversationId, pending.turnId) ||
        await goalInputPriority(reply.conversationId, reply.sessionId, pending.turnId) ||
        await astraFinishOnly(reply.sessionId, reply.conversationId) || await suppressProSilence(reply.conversationId)) continue;
    const source = await goalReplySourceTurn(reply.sessionId, pending.silenceSourceTurnId ?? pending.turnId);
    if (!source) continue;
    // Restored debt is authority only for its own latest question. Session history
    // survives restart too; an older final cannot recover over a newer user turn.
    const [latestQuestion] = await readRecentEvents(reply.sessionId, 1, { kinds: ['user_message', 'turn_start'] });
    const questionPosition = latestQuestion?.kind === 'user_message' ? latestQuestion.origin ?? latestQuestion.seq : latestQuestion?.seq ?? 0;
    if (latestQuestion && ((pending.eventSeq > 0 && questionPosition > pending.eventSeq) ||
        (latestQuestion.kind === 'turn_start' && latestQuestion.turnId !== source))) continue;
    const current = goalPendingReplyFor(reply.conversationId);
    if (current?.replyId !== pending.replyId || current.acceptedAt !== pending.acceptedAt) continue;
    owed.set(reply.conversationId, { ...reply, replyId: source, goalReplyId: pending.replyId,
      pickupAttempts: pending.pickupAttempts ?? 0, pickupNextAt: pending.pickupNextAt, pickupStoppedAt: pending.pickupStoppedAt,
      listenUntil: pending.listenUntil ?? 0, pro: loopAfterTurnFor(reply.conversationId), queued: false });
  }
  for (const input of await pendingQueuedPickups()) {
    const prior = owed.get(input.conversationId);
    const goalPending = goalPendingReplyFor(input.conversationId);
    const goalSource = goalPending
      ? await goalReplySourceTurn(input.sessionId, goalPending.silenceSourceTurnId ?? goalPending.turnId) : undefined;
    const sameGoalSource = goalPending && goalSource === input.sourceTurnId ? goalPending : null;
    const priorAttempts = Math.max(prior?.pickupAttempts ?? 0, sameGoalSource?.pickupAttempts ?? 0);
    const attempts = Math.max(input.pickupAttempts, priorAttempts);
    const newestBudget = input.pickupAttempts >= priorAttempts ? input
      : sameGoalSource?.pickupAttempts === priorAttempts ? sameGoalSource : prior;
    owed.set(input.conversationId, { ...input, replyId: input.sourceTurnId, inputId: input.inputId, queued: true,
      acceptedAt: Math.min(input.acceptedAt, prior?.acceptedAt ?? sameGoalSource?.acceptedAt ?? input.acceptedAt),
      pickupAttempts: attempts, pickupNextAt: newestBudget?.pickupNextAt,
      pickupStoppedAt: input.pickupStoppedAt ?? sameGoalSource?.pickupStoppedAt ?? prior?.pickupStoppedAt,
      goalReplyId: sameGoalSource?.replyId ?? prior?.goalReplyId });
  }
  for (const [id, pickup] of owed) {
    const session = await getSession(pickup.sessionId);
    if (now - pickup.acceptedAt >= PICKUP_WATCH_LIFETIME_MS || session?.conversationId !== id ||
        session.browserRecoveryDismissedAt !== undefined) owed.delete(id);
  }
  // The wait for a run's own workers is a delay, not a consumed step: the debt stays exactly
  // as it is and is collected on the first sweep after they stop. Deleting it here (rather
  // than deferring inside the scheduler) is what covers the pre-action re-check, the silence
  // re-check and the handout re-check with one rule instead of three.
  for (const id of owed.keys()) if (waitingForSubAgents(id)) owed.delete(id);
  return owed;
}

/** One chat whose outcome a caller of inspectOwedPickups needs: what started for it, if anything. */
type PickupFocus = { conversationId: string; replyId: string; started?: 'queued' | 'retrying' };

async function inspectOwedPickups(now: number, focus?: PickupFocus): Promise<boolean> {
  const floor = pickupWatchFloor;
  if (floor === null) return false;
  const owed = await owedPickups(now);
  if (pickupWatchFloor !== floor) return false;
  // Keep the spent episode while its source is absent: cancellation/reordering must not
  // refund retries if another queue item or Goal later uses that same boundary.
  for (const [conversationId, watch] of pickupWatch) {
    if (now >= watch.expiresAt) pickupWatch.delete(conversationId);
    if (now < watch.expiresAt && owed.get(conversationId)?.replyId === watch.replyId) continue;
    const repair = repairsInFlight.get(conversationId);
    if (repair?.reason === 'goal' && (now >= watch.expiresAt || repair.state !== 'handed' || owed.has(conversationId))) repairsInFlight.delete(conversationId);
  }
  let queued = false;
  let focusSkipLogged = false;
  for (const reply of owed.values()) {
    // The person's click is about one chat: another chat's pickup is neither tried nor spent by it
    // (CodeRabbit on #1979).
    if (focus && reply.conversationId !== focus.conversationId) {
      // Said once per pass that skips anything: the person's click leaves other chats to the sweep.
      if (!focusSkipLogged) { focusSkipLogged = true; logInfo(`bridge: the person's pickup click for ${focus.conversationId} leaves other chats' pickups to the regular sweep`); }
      continue;
    }
    const session = await getSession(reply.sessionId);
    if (session?.conversationId !== reply.conversationId || isChatBlocked(reply.conversationId) ||
        stopRequestedFor(reply.conversationId) || await conversationWasSuperseded(reply.conversationId) ||
        continuationForSession(reply.sessionId)) continue;
    if (pickupWatchFloor !== floor) return queued;
    const sharedState = { attempts: reply.pickupAttempts, ...(reply.pickupNextAt ? { nextAt: reply.pickupNextAt } : {}),
      ...(reply.pickupStoppedAt ? { stoppedAt: reply.pickupStoppedAt } : {}) };
    if (reply.queued && reply.inputId && (sharedState.attempts > 0 || sharedState.nextAt || sharedState.stoppedAt)) {
      const synchronized = await syncQueuedPickupRecoveryNow(reply.inputId, reply.replyId, sharedState);
      if (synchronized) Object.assign(reply, { pickupAttempts: synchronized.attempts,
        pickupNextAt: synchronized.nextAt, pickupStoppedAt: synchronized.stoppedAt });
    }
    if (reply.goalReplyId && (sharedState.attempts > 0 || sharedState.nextAt || sharedState.stoppedAt))
      await syncGoalPickupRecoveryNow(reply.conversationId, reply.goalReplyId, sharedState);
    let watch = pickupWatch.get(reply.conversationId);
    if (!watch || watch.replyId !== reply.replyId) {
      const attempts = Math.min(BROWSER_PICKUP_ATTEMPT_LIMIT, reply.pickupAttempts);
      const stopped = reply.pickupStoppedAt ?? (attempts >= BROWSER_PICKUP_MAX_ATTEMPTS ? reply.acceptedAt : undefined);
      watch = { replyId: reply.replyId, attempts,
        ...(reply.queued && reply.inputId ? { inputId: reply.inputId } : {}),
        ...(reply.goalReplyId ? { goalReplyId: reply.goalReplyId } : {}),
        expiresAt: reply.acceptedAt + PICKUP_WATCH_LIFETIME_MS,
        // A stop recorded before slow retries existed has no next time: the first slow one follows it.
        dueAt: reply.pickupNextAt ?? (stopped ? Math.max(stopped, floor) + BROWSER_PICKUP_SLOW_MS[0]
          : Math.max(reply.acceptedAt, floor) + PICKUP_BACKOFF_MS[0]),
        ...(reply.pickupStoppedAt || attempts >= BROWSER_PICKUP_MAX_ATTEMPTS
          ? { stoppedAt: reply.pickupStoppedAt ?? reply.acceptedAt } : {}) };
      pickupWatch.set(reply.conversationId, watch);
    }
    // The person's click is due now, also for a watch this pass just made again after a restart
    // (CodeRabbit on #1979).
    // Due now for the person's click only: a click that starts nothing leaves the schedule as it was
    // (CodeRabbit on #1979).
    const dueAt = focus?.conversationId === reply.conversationId && focus.replyId === reply.replyId ? Math.min(watch.dueAt, now) : watch.dueAt;
    // An automatic Continue nothing took for long becomes an ordinary message rather than another
    // reload or a stop: the chat must not stop while it is unfinished (user decision 2026-10-31).
    // Checked between reloads and after a stop too; the conversion itself refuses while anything newer
    // happened in the chat or anything runs.
    // Not while its pages refuse it because the chat shows another last question: as an ordinary message it
    // would lose that check and answer the wrong question (CodeRabbit on #2030).
    if (reply.queued && reply.inputId && now - reply.acceptedAt >= RECOVERY_ORDINARY_AFTER_MS && !questionChangedRefusalActive(reply.inputId, now)) {
      const stuck = watch.stoppedAt || watch.attempts >= 1 ? `not claimed after ${watch.attempts} reload(s)` : await queuedInputOfferBlocker(reply.inputId);
      if (stuck) {
        const outcome = await continueAsOrdinaryMessage(reply.inputId, stuck, RECOVERY_ORDINARY_AFTER_MS);
        if ('row' in outcome) {
          pickupWatch.delete(reply.conversationId);
          wakeBrowserWork();
          queued = true;
          if (focus?.conversationId === reply.conversationId && focus.replyId === reply.replyId) focus.started = 'queued';
          continue;
        }
        // Why it stays, once per chat, input and reason (CodeRabbit on #1960). Not for a ticket that
        // is no automatic Continue or not old enough: those are ordinary waits.
        if (!/no longer a queued automatic Continue|not old enough/.test(outcome.refused)) {
          const key = `${reply.conversationId}|${reply.inputId}|ordinary:${outcome.refused}`;
          if (!pickupWithheldLogged.has(key)) {
            pickupWithheldLogged.add(key);
            if (pickupWithheldLogged.size > 200) pickupWithheldLogged.delete(pickupWithheldLogged.values().next().value!);
            logInfo(`bridge: the automatic Continue in ${reply.conversationId} is not sent as an ordinary message yet — ${outcome.refused}`);
          }
        }
      }
    }
    if (watch.attempts >= BROWSER_PICKUP_ATTEMPT_LIMIT) continue;
    if (now < dueAt || now < reply.listenUntil) continue;
    // A reload inside a history limit cannot bring the page back and can extend the limit. Counting
    // it anyway, at queue time, let it wait out the limit and then run with the next one due right
    // behind it (2026-10-30: two of three reloads 61 seconds apart). It is counted when it can run.
    const limitedUntil = providerHistoryBackoff(reply.conversationId, now);
    if (limitedUntil !== null) {
      if (pickupHeldLogged.get(reply.conversationId) !== limitedUntil) {
        pickupHeldLogged.set(reply.conversationId, limitedUntil);
        logInfo(`bridge: next automation/input step in ${reply.conversationId} waits for its history limit to end ` +
          `(${Math.ceil((limitedUntil - now) / 1000)} s) — no reload is spent inside it`);
      }
      continue;
    }
    pickupHeldLogged.delete(reply.conversationId);
    if (!reply.queued && goalDraftBusy(reply.conversationId)) {
      notePickupActivity(reply.conversationId);
      continue;
    }
    const held = repairsInFlight.get(reply.conversationId);
    if (held?.state === 'done' && held.reason === 'goal') repairsInFlight.delete(reply.conversationId);
    else if (held && held.state !== 'done') continue;
    if (!workerRecoveryAllowed(reply.conversationId) || pagelessChats.has(reply.conversationId)) continue;
    // A page cannot claim what the app itself does not offer: reloading it then changes nothing and
    // only spends the budget (2026-10-31: three reloads for an automatic Continue the app withheld,
    // then a stop, and no word of why). Say which gate holds it, once per chat and reason.
    if (reply.queued && reply.inputId) {
      const blocker = await queuedInputOfferBlocker(reply.inputId);
      if (blocker) {
        const key = `${reply.conversationId}|${reply.inputId}|${blocker}`;
        if (!pickupWithheldLogged.has(key)) {
          pickupWithheldLogged.add(key);
          if (pickupWithheldLogged.size > 200) pickupWithheldLogged.delete(pickupWithheldLogged.values().next().value!);
          logInfo(`bridge: next automation/input step in ${reply.conversationId} is not offered to the page — ${blocker}; no reload is spent on it`);
        }
        continue;
      }
    }
    const nextAttempts = watch.attempts + 1;
    const wasStopped = !!watch.stoppedAt;
    const nextAt = nextAttempts < BROWSER_PICKUP_ATTEMPT_LIMIT ? now + browserPickupDelay(nextAttempts) : undefined;
    const reserved = reply.queued && reply.inputId
      ? await recordQueuedPickupAttemptNow(reply.inputId, reply.replyId, now, nextAt, sharedState, watch.attempts)
      : !reply.queued && reply.goalReplyId
        ? await recordGoalPickupAttemptNow(reply.conversationId, reply.goalReplyId, now, nextAt, watch.attempts)
        : null;
    if (!reserved) continue;
    watch.attempts = reserved.attempts;
    watch.dueAt = reserved.nextAt ?? reserved.stoppedAt ?? now;
    watch.stoppedAt = reserved.stoppedAt;
    if (reply.goalReplyId && reply.queued) await syncGoalPickupRecoveryNow(reply.conversationId, reply.goalReplyId, reserved);
    // The session list's `recoveryStopped`, pushed as soon as the stop is recorded, whether or not
    // its last reload can still be queued. A queued input's stop already pushed with its outbox
    // write; a Goal reply's ledger has no push of its own.
    const justStopped = Boolean(watch.stoppedAt && !wasStopped);
    // The person may have blocked or stopped the chat while the stop mark was being saved: then nothing
    // keeps trying, and a notice saying so would be wrong (CodeRabbit on #1979).
    let skipped: string | null = null;
    if (justStopped) {
      if (isChatBlocked(reply.conversationId)) skipped = 'the chat was blocked';
      else if (stopRequestedFor(reply.conversationId)) skipped = 'a Stop is pending';
      else if ((await getSession(reply.sessionId).catch(() => null))?.conversationId !== reply.conversationId) skipped = 'the session moved to another chat';
      notifyChanged();
      if (skipped) logInfo(`bridge: no Recovery slowed notice for ${reply.conversationId} — ${skipped} while its stop mark was saved`);
    }
    const stillOwed = justStopped && !skipped;
    if (stillOwed) {
      // The alert goes with the saved stop mark, once, also when this pass's reload cannot be queued
      // (another repair holds the chat): later passes see the chat already stopped (CodeRabbit on #1979).
      logWarn(`bridge: browser pickup recovery has not collected the step in ${reply.conversationId} after ${watch.attempts} reloads; ` +
        `the chat shows as stopped, and the app keeps trying every 15 to 60 minutes`);
      noticeChatStopped('Recovery slowed', "The browser has not picked up this chat's next step. The app keeps trying; you can go on from the chat at once.", reply.sessionId);
    }
    if (!queueBrowserRecovery(reply.conversationId, reply.sessionId,
      `goal:${reply.replyId}:${watch.attempts}`, 'goal', 0, now)) continue;
    queued = true;
    if (focus?.conversationId === reply.conversationId && focus.replyId === reply.replyId) focus.started = 'retrying';
    logInfo(`bridge: next automation/input step uncollected in ${reply.conversationId} — reload ${watch.attempts}` +
      (wasStopped ? ' (slow retry)' : ''));
  }
  return queued;
}

/**
 * Gives durable compaction tickets their bounded browser pickups — see COMPACTION_PICKUPS.
 *
 * Only a manual asking phase has a time-budget failure verdict. Automatic tickets retain the
 * exact token after an exhausted pickup burst and retry on a slower cadence. Past source Send,
 * every ticket has no abandonment clock here; it remains collectable until explicit cancel or
 * the marked bootstrap's durable commit in chat B.
 * Auto Off additionally cancels threshold-created tickets, never manual requests.
 */
async function inspectOwedCompactions(now: number): Promise<boolean> {
  if (compactionWatchFloor === null) return false;
  const owed = new Map(pendingContinuations()
    // A local packet owns no source-page pickup, but its replacement chat still needs
    // the ordinary pre-dispatch opening watchdog if its command could not reach Chrome.
    .filter(entry => entry.handoffReason === 'compact and resume' || entry.state !== 'awaiting-summary')
    .map((entry) => [entry.from, entry]));
  for (const token of compactionReceiptMisses.keys()) {
    if (![...owed.values()].some((entry) => entry.token === token)) compactionReceiptMisses.delete(token);
  }
  for (const token of compactionDeferrals.keys()) {
    if (![...owed.values()].some((entry) => entry.token === token)) compactionDeferrals.delete(token);
  }
  for (const [conversationId, watch] of compactionWatch) {
    if (owed.get(conversationId)?.token === watch.token) continue;
    compactionWatch.delete(conversationId);
    const repair = repairsInFlight.get(conversationId);
    if (repair?.reason === 'compaction' && repair.episode.startsWith(`compaction:${watch.token}:`))
      repairsInFlight.delete(conversationId);
  }

  let queued = false;
  for (const entry of owed.values()) {
    const session = await getSession(entry.sessionId);
    if (session?.conversationId !== entry.from || session.browserRecoveryDismissedAt !== undefined) continue;
    if (entry.handoffReason !== 'maximum length recovery' && entry.automatic && !automaticCompactionAllowed(await getSession(entry.sessionId))) {
      await cancelAutomaticResumesNow(entry.sessionId);
      continue;
    }
    const phase = compactionPhaseOf(entry);
    let watch = compactionWatch.get(entry.from);
    if (!watch || watch.token !== entry.token || watch.phase !== phase) {
      // The clock starts when the phase did, not when this sweep noticed: the ticket's opening
      // for asking, the durable dispatch stamp for writing. The brief's landing has no stamp
      // of its own, and at a quarter-hour cadence the sweep's half-minute lag does not matter.
      const since = Math.max(compactionWatchFloor, phase === 'asking' ? entry.openedAt : phase === 'writing' ? (entry.askedAt ?? now) : now);
      watch = { token: entry.token, phase, attempts: 0, nextAt: since + COMPACTION_PICKUPS[phase].every };
      compactionWatch.set(entry.from, watch);
    }
    const schedule = COMPACTION_PICKUPS[phase];
    if (now < watch.nextAt) continue;
    // The recorder may already hold the exact completed response even if its
    // browser document no longer reports the marker. Try the durable anchor
    // before spending another reload. A preceding/ambiguous answer is still
    // ineligible unless the person explicitly chooses it in the desktop UI.
    if (phase === 'writing' && entry.sourceSend.state === 'sent' && entry.sourceSend.messageId &&
        !session.activeTurnId && !liveTurnIsCurrent(entry.from) && runningToolCalls(entry.from) === 0) {
      try {
        const captured = await captureRecordedBrief(entry.from, entry.token, entry.sourceSend.messageId, false);
        if (captured?.status === 200 || continuationByToken(entry.token)?.state !== 'awaiting-summary') {
          retireCompactionSourceRecovery(entry);
          continue;
        }
      } catch (error) {
        logWarn('bridge: recorded handoff pickup failed: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    // The handoff request is sent when the source turn has finished. While that turn still works,
    // a pickup only reloads a busy page and spends the budget: on 2026-10-12 an automatic ticket
    // filed mid-turn spent all ten pickups on a generating page, wrote "Trying to reload chat to
    // recover a handoff request that has not been sent" each time, and gave up (handoff_never_sent)
    // just after the turn finally ended. Wait for the turn instead, without counting.
    // A turn whose activity window ran out a pickup interval ago is silent, not working. Silence recovery leaves a
    // compacting chat to this ticket, so waiting on that turn too left both waiting on each other:
    // on 2026-10-12 a page lost its stream, the model stopped calling tools, and the open turn kept
    // the handoff from being asked for until someone intervened.
    const grant = activeUntil.get(entry.from);
    // The page said this answer's stream is gone (expediteCompactionPickup): its turn is not working,
    // whatever its silence window says. A turn above High has twenty minutes of it, and on 2026-10-14
    // a prime's handoff sat at Preparing that long after "resume HTTP 404". A running tool still waits.
    const silent = runningToolProgress(entry.from) === null &&
      (watch.streamLost === true || (grant?.sessionId === entry.sessionId && grant.until + schedule.every <= now));
    if (phase === 'asking' && session && !silent && sessionInputActivity(session).exact) {
      watch.nextAt = now + schedule.every;
      continue;
    }
    if (watch.attempts >= schedule.attempts) {
      if (phase === 'writing' && !watch.told) {
        // The sent request stays protected and gets no fourth reload, but the person reading
        // the app is told once that the handoff is stuck rather than left with a silent card.
        watch.told = true;
        logWarn(`bridge: compaction ticket ${entry.token.slice(0, 8)} for ${entry.from} is still without its brief after ${schedule.attempts} pickups`);
        void recordNote(
          entry.sessionId,
          `Compact & Resume is still waiting for this chat's handoff: ${schedule.attempts} reloads did not collect it. ` +
            'The request was already sent, so it is not sent again. If its completed brief is visible, choose Use this answer as handoff from that answer?s menu. Otherwise open the chat or cancel compaction.'
        ).catch(() => undefined);
      }
      // An automatic ticket whose summary request is out keeps collecting it, once an hour after the quick
      // tries: while it is open it owns the chat's recovery, so stopping here left a Goal chat idle until the
      // ticket expired (#2184). The request is never sent again; only the page is reloaded to read the reply.
      if (phase === 'writing' && entry.automatic) {
        // The hourly try collected nothing either: a Goal or Loop chat goes on from its last saved summary in a new
        // chat of the same session, once per ticket, as one whose request never reached ChatGPT does. Only once that
        // reload was confirmed by a page: one that is still queued, or claimed without a receipt, has collected nothing
        // yet (CodeRabbit on #2189), so the ticket waits for its receipt first.
        if (watch.slow && !watch.continuedFromSaved) {
          const confirmedAt = watch.confirmedAt;
          if (watch.slowQueuedAt !== undefined && confirmedAt !== undefined && confirmedAt >= watch.slowQueuedAt) {
            // The brief gets its usual grace after the receipt, not after the reload was queued.
            if (now < confirmedAt + schedule.every) {
              watch.nextAt = confirmedAt + schedule.every;
              continue;
            }
            if (await continueStuckFromSavedSummary(entry, watch, 'was asked for its brief but never produced one')) continue;
          }
          // Otherwise the hourly reload was never confirmed (still queued, claimed without a receipt, or its offer
          // lapsed): nothing was collected, and the ticket tries again in an hour rather than replacing the chat.
        }
        if (!watch.slow) {
          watch.slow = true;
          logInfo(`bridge: compaction ticket ${entry.token.slice(0, 8)} for ${entry.from} keeps trying once an hour to collect its brief`);
        }
        watch.attempts = schedule.attempts - 1;
        watch.nextAt = now + AUTOMATIC_WRITING_SLOW_MS - schedule.every;
        continue;
      }
      // An automatic ticket whose brief is written keeps opening its new chat, once an hour after the
      // quick tries: while it is open it owns the chat's recovery, so stopping here stopped the chat (#1882).
      if (phase === 'opening' && entry.automatic) {
        // The new chat's send was dispatched and nothing came back from it in all the pickups, and a dispatched send is
        // never replayed: a Goal or Loop chat goes on from its saved summary in a new chat instead of standing idle
        // until the ticket expires (#2184), once per ticket. A chat that reported its message exists and is not replaced.
        // The release of a Normal chat is tried at every slow pass: the once-per-ticket mark below belongs to the
        // saved-summary continuation only, and a chat that was blocked or whose ticket could not be ended is released later.
        if (entry.handoffReason !== 'maximum length recovery' && entry.destinationSend.state === 'dispatched-unresolved' &&
            ((!watch.continuedFromSaved && await continueStuckFromSavedSummary(entry, watch, 'opened its new chat but it never reported back', true)) ||
              await releaseNormalChatFromSilentTicket(entry, watch))) continue;
        if (!watch.told) {
          watch.told = true;
          logWarn(`bridge: compaction ticket ${entry.token.slice(0, 8)} for ${entry.from} could not open its new chat after ${schedule.attempts} pickups — trying once an hour`);
        }
        watch.attempts = schedule.attempts - 1;
        watch.nextAt = now + AUTOMATIC_OPENING_SLOW_MS - schedule.every;
        continue;
      }
      if (phase !== 'asking') {
        // Bound durable rechecks too; never scan the journal every silence tick.
        watch.nextAt = now + schedule.every;
        continue;
      }
      // A Goal or Loop chat runs unattended: when a slowed burst too could not ask ChatGPT for a summary
      // (2026-11-01: it no longer served the chat at all), it goes on from the last saved summary in a new
      // chat of the same session, rather than waiting for someone to notice. One per ticket.
      if ((watch.backoffs ?? 0) >= 1 && !watch.continuedFromSaved && await continueStuckFromSavedSummary(entry, watch)) continue;
      if (entry.automatic && (watch.backoffs ?? 0) < AUTOMATIC_ASKING_RETRY_BURSTS) {
        // A threshold-created ticket is durable work, not a ten-minute liveness verdict. The
        // source can spend this whole first budget draining native/local work without ever
        // reaching Send. Keep the exact pre-Send token and slow the recovery cadence instead of
        // silently dropping auto-compaction while the chat keeps growing. Auto Off, explicit
        // Cancel, or a page-proven pre-Send refusal remain the terminal owners.
        watch.attempts = 0;
        watch.backoffs = (watch.backoffs ?? 0) + 1;
        watch.nextAt = now + AUTOMATIC_ASKING_RETRY_PAUSE_MS;
        logInfo(
          `bridge: compaction ticket ${entry.token.slice(0, 8)} still has no source Send after ${schedule.attempts} pickups — retaining automatic ticket and backing off`
        );
        continue;
      }
      // Ten minutes and five raised reloads without the prompt ever reaching ChatGPT. The
      // chat's tools were never fenced (that starts at the send), so nothing is stranded by
      // letting go; what would be stranded is the chat under a ticket it can never discharge.
      compactionWatch.delete(entry.from);
      if (repairsInFlight.get(entry.from)?.reason === 'compaction') repairsInFlight.delete(entry.from);
      try {
        if (!await abortContinuationSourceBeforeSendNow(entry.token, 'handoff_never_sent')) continue;
        logWarn(
          `bridge: compaction ticket ${entry.token.slice(0, 8)} for ${entry.from} was never sent after ${schedule.attempts} pickups — giving up`
        );
        changed();
      } catch (err) {
        logWarn(`bridge: could not abandon compaction ticket ${entry.token.slice(0, 8)} — ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    let acted = false;
    if (phase === 'asking' || phase === 'writing') {
      const held = repairsInFlight.get(entry.from);
      if (held?.state === 'done' && held.reason === 'compaction') repairsInFlight.delete(entry.from);
      else if (held && held.state !== 'done') continue;
      acted = queueBrowserRecovery(
        entry.from,
        entry.sessionId,
        `compaction:${entry.token}:${phase}:${watch.attempts}`,
        'compaction',
        0,
        now
      );
      // This pickup lets the page try again; its last reason no longer describes the chat.
      if (acted) compactionDeferrals.delete(entry.token);
    } else if (
      sendUnattempted(entry.destinationSend) &&
      !commands.some((command) => command.spec.type === 'resume' && command.spec.token === entry.token)
    ) {
      // The brief exists but its fresh-chat transport failed before Send. The destination
      // checkpoint proves opening this same ticket again cannot duplicate the bootstrap.
      queueResumeCommand(entry.sessionId, entry.token);
      void deliver();
      acted = true;
    }
    // A dispatched new-chat send is never replayed, so nothing is queued for it. While no browser attempt is out, the
    // quarter hour still counts as one of the opening pickups: an automatic ticket whose new chat stays silent reaches
    // its end instead of waiting for the ticket to expire (#2184).
    const quiet = !acted && phase === 'opening' && entry.automatic && entry.destinationSend.state === 'dispatched-unresolved' &&
      !commands.some((command) => command.spec.type === 'resume' && command.spec.token === entry.token);
    if (!acted && !quiet) continue;

    // One pickup per reported loss: after it, a turn that works again counts as working.
    watch.streamLost = false;
    watch.attempts += 1;
    if (watch.slow) watch.slowQueuedAt = now;
    watch.nextAt = now + schedule.every;
    if (quiet) {
      logInfo(`bridge: compaction ticket ${entry.token.slice(0, 8)} ${phase} pickup ${watch.attempts} of ${schedule.attempts}: its new chat has not reported back and its send is not replayed`);
      continue;
    }
    queued = true;
    logInfo(
      `bridge: compaction ticket ${entry.token.slice(0, 8)} ${phase} pickup ${watch.attempts} of ${schedule.attempts}`
    );
  }
  return queued;
}

/**
 * A final-tab close of a chat this app is owed a running turn in is one no-tab recovery episode.
 *
 * Whether the app is owed that turn is its own question, not the page's parting word. The page
 * decides "generating" from the Stop control, and a document being torn down has none: on
 * 2026-09-03 worker-1's page reported its turn completed one second before its `/closed`, while
 * the same request id went on calling tools straight through the close. So the answer is the
 * strongest fact available: the page's own open turn when it has one, an attributed call or
 * current-turn observation inside the silence window — this app's standing definition of a
 * chat that is working, read from its activity ledger before the close ends it — or a worker
 * slot that was working when the tab went (the close itself detached it; a sleeping worker's
 * tab closing is not an event). A Prime or Worker is what `recoverAgentTabs` is a
 * preference about; a Goal/Loop chat is always brought back; any other chat qualifies on the one
 * fact that makes it this app's business — it has proved at least one MCP call. A chat that has
 * never called a tool is the user's own browsing: closing it is not a failure, and reopening it
 * would be this app helping itself to a tab nobody asked it to keep.
 *
 * The silence deadline would eventually reopen any of them, but only two minutes after the last
 * sign of life. A closed tab is first-hand proof that the page is gone *now*, and acting on it
 * is the whole difference between a chat that comes straight back and one the user watches
 * fail to. The episode is stamped with the moment the page went, never with the chat's moving
 * activity deadline: a detached chat goes on calling tools server-side, and a stamp that tracked
 * activity would mint a fresh episode — and a second tab — out of the very work this repair
 * exists to keep alive.
 *
 * Every verdict is logged, because "I closed it and nothing happened" is otherwise
 * indistinguishable from a close the extension never reported.
 */
async function queueMissingTab(conversationId: string, working: boolean, now = Date.now()): Promise<void> {
  // Read after closeConversation() has ended the session, so `endedAt` is this exact close.
  const session = await findSessionByConversation(conversationId);
  const agent = agentInfoForOwnedConversation(conversationId);
  const slot = liveAgentForOwnedConversation(conversationId);
  const name = agent ? `${agent.id} (${conversationId})` : conversationId;
  const declined = (why: string): void => {
    noticeRefusal(`no-tab:${conversationId}:${why}`, `bridge: ${name} closed its last tab — not reopened: ${why}`);
  };
  // A chat with no session is not this app's chat; its tab closing is nobody's business here.
  if (!session) return;
  if (!departureAllowsRepair(session)) return declined('the user closed its page');
  if (!session.activeTurnId && session.lastTurnOutcome === 'stopped') return declined('the user stopped its turn');
  if (!tabRecoveryWanted(conversationId)) return declined('tab recovery is off for this chat');
  // A parked prime is ordinary history. A live waking worker still needs a page
  // only while this exact run and conversation have undelivered wake text.
  const wakePending = slot?.state === 'waking' && pendingWorkerRevivals().some(revival =>
    revival.conversationId === conversationId && revival.runId === slot.runId && revival.messageIds.length > 0);
  if (slot && slot.state !== 'detached' && !wakePending)
    return declined(`its ${slot.role} slot is ${slot.state}, not working`);
  if (!slot && !goalActiveFor(conversationId) && (session.toolCalls ?? 0) === 0) return declined('it has never called a tool');
  if (!working && slot?.role !== 'worker' && !(goalActiveFor(conversationId) && goalPendingReplyFor(conversationId))) return declined('no turn is running in it');
  const wentAt = slot?.detachedAt ?? session.endedAt ?? now;
  if (queueBrowserRecovery(conversationId, session.id, `no-tab:${wentAt}`, 'no-tab', 0, now)) {
    logInfo(`bridge: ${name} has no tab — asking the browser to open the exact chat once`);
  } else {
    declined('a browser action for it is already pending');
  }
}

/**
 * One stalled-tab report from the extension: a tab Chrome discarded (Memory Saver) or froze
 * (Energy Saver) while keeping its URL, so it answers every tab query with a page that is gone
 * or suspended.
 *
 * The decision is the missing-tab one minus the close side effects: the shell stays open, no
 * run ends, and nothing is marked ended. The service worker reloads the exact tab — an action
 * Chrome performs from the worker regardless of the page's state — which is also why this
 * repair, and not prevention, is the answer: `autoDiscardable` covers discarding only, and no
 * extension API exempts a tab from freezing. A compaction source is owed the reload on its
 * ticket's own evidence, exactly like its ordinary pickups. Chat-scoped like `no-tab`: real
 * activity from the revived page retires it, and the shared per-conversation cooldown bounds a
 * tab Chrome keeps re-suspending.
 */
async function queueStalledTabRecovery(conversationId: string, now = Date.now()): Promise<void> {
  const agent = agentInfoForOwnedConversation(conversationId);
  const session = await findSessionByConversation(conversationId, { requireUnique: true });
  const name = agent ? `${agent.id} (${conversationId})` : conversationId;
  const declined = (why: string): void => {
    noticeRefusal(`stalled:${conversationId}:${why}`, `bridge: ${name} is a stalled browser tab — not reloaded: ${why}`);
  };
  // A chat with no session is not this app's chat; its tab sleeping is nobody's business here.
  if (!session) return;
  if (!departureAllowsRepair(session)) return declined('the user closed its page');
  const compacting = pendingContinuations().some((entry) => entry.from === conversationId);
  if (!compacting && !tabRecoveryWanted(conversationId)) return declined('tab recovery is off for this chat');
  if (agent && agent.state !== 'detached' && agent.state !== 'active' && agent.state !== 'waking') {
    return declined(`its ${agent.role} slot is ${agent.state}, not working`);
  }
  if (!agent && !compacting && !goalActiveFor(conversationId) && (session.toolCalls ?? 0) === 0) {
    return declined('it has never called a tool');
  }
  const working =
    liveConversations().some((entry) => entry.conversationId === conversationId && (entry.generating || Boolean(entry.activeTurnId))) ||
    (activeUntil.get(conversationId)?.until ?? 0) > now;
  if (!working && !compacting && agent?.role !== 'worker' && !(goalActiveFor(conversationId) && goalPendingReplyFor(conversationId))) {
    return declined('no turn is running in it');
  }
  const reloaded = stalledReloads.get(conversationId) ?? 0;
  if (reloaded >= STALLED_RELOAD_LIMIT) return declined(`it was reloaded ${reloaded} times and its page showed no activity after any of them`);
  if (queueBrowserRecovery(conversationId, session.id, `stalled:${now}`, 'stalled', 0, now)) {
    stalledReloads.set(conversationId, reloaded + 1);
    logInfo(`bridge: ${name} is a stalled browser tab — asking the browser to reload the exact chat once`);
  } else {
    declined('a browser action for it is already pending');
  }
}

/**
 * Every live chat this app can presently prove is mid-turn.
 *
 * A conversation whose own page reports it is generating qualifies. A tab that went away
 * mid-turn already filed its exact no-tab repair at `/closed`; treating every durable `detached`
 * agent as still mid-turn made completed Prime chats reopen merely because they owned a run.
 */
function repairCandidates(): UnattributedCandidate[] {
  // Deliberately read-only. `inspectSilentChats` is the ledger's sole owner and runs every
  // thirty seconds, forgetting each expired grant once its turn is closed or its one reload is
  // spent. A second expiry clock here used to delete a grant whose reload had been carried out
  // but not yet judged, which left that repair in flight forever and never released its slot.
  const live = new Map(liveConversations().map((entry) => [entry.conversationId, entry]));
  const candidates = new Set(activeUntil.keys());
  // Unattributed recovery is the one place a browser-local open turn remains useful: it narrows
  // an identity failure without itself creating a silence-reload episode. A reload-generated
  // turn_start therefore cannot re-arm ordinary recovery, while a genuinely open page can still
  // be one of the exact chats whose request-id join may have failed.
  for (const entry of live.values()) if (entry.activeTurnId) candidates.add(entry.conversationId);
  return [...candidates].flatMap((conversationId) => {
    const sessionId =
      live.get(conversationId)?.sessionId ?? activeUntil.get(conversationId)?.sessionId ?? null;
    return sessionId
      ? [
          {
            conversationId,
            sessionId,
            endedTurns: live.get(conversationId)?.endedTurns ?? 0,
            turnId: live.get(conversationId)?.activeTurnId ?? activeUntil.get(conversationId)?.turnId ?? null
          }
        ]
      : [];
  });
}

/** A terminal recorder verdict retires turn-scoped repairs; attribution also proves its own join. */
function retireSpentRepairs(): void {
  const live = new Map(liveConversations().map((entry) => [entry.conversationId, entry]));
  for (const [conversationId, repair] of repairsInFlight) {
    // Both turn-scoped reasons, and only those. `silence` and `no-tab` are about a chat rather
    // than a turn, and keep the activity-driven lifecycle above.
    if (repair.reason !== 'unattributed') continue;
    const entry = live.get(conversationId);
    if (entry && entry.endedTurns > repair.endedTurns) repairsInFlight.delete(conversationId);
  }
  // Assistant-error budget and retirement use canonical question ownership at handout/claim.
}

/**
 * The recorder's verdict on one finished call: the conversation it proved, or null for a call
 * that finished the request-id grace with no page evidence at all.
 *
 * An attributed call is the only evidence that a chat's join works — page liveness is not, since
 * a document can keep reporting turns and progress while its request-id reporting is dead. So an
 * attributed call is what clears a chat, and an unattributed one is what opens the incident. The
 * incident opens once: a broken join produces a call every few seconds, and a deadline that
 * renewed on each of them would never fire.
 *
 * Clearing the chat's repair here is also what allows the next one. A repair that was carried
 * out is kept until exactly this line runs, so that a reload which did not help is not repeated
 * — see `retireSpentRepairs`. This call is the proof that it did help.
 */
/** How long a held call waits for its continue to be sent; once Send is authorized, as long again. */
let rotationHoldMs = 15_000;
/** Test seam. */
export function setRotationHoldForTests(ms: number): void { rotationHoldMs = ms; }
/** What a restart loses of the pickup schedule: the in-memory watches; the saved attempts stay. */
export function forgetPickupWatchesForTests(): void { pickupWatch.clear(); }
/**
 * Stops the 30-second maintenance timer. For tests that move a mocked Date.now by minutes on real
 * timers: a real tick landing between two of their steps measures that jump as the computer
 * waking from sleep and gives every chat 90 more seconds (noteRecoverySweepTick).
 */
export function stopRecoverySweepTimerForTests(): void {
  if (staleSwarmTimer) clearInterval(staleSwarmTimer);
  staleSwarmTimer = null;
}

/**
 * Waits, bounded, until the page has sent a fresh-turn continue into the call held for it (#1662).
 * Not taken in time, it is withdrawn so it cannot land after the call's answer.
 */
async function awaitRotationDelivery(conversationId: string, id: string): Promise<void> {
  const started = Date.now();
  changed();
  for (;;) {
    const state = await rotationDelivery(id);
    if (state === 'settled') return;
    if (state === 'declined') {
      const turnId = (await listInputs()).find(row => row.id === id)?.queuedTurn?.turnId;
      if (turnId) noteRotationDeclined(conversationId, turnId);
      changed();
      return;
    }
    const waited = Date.now() - started;
    if (state === 'pending' && waited >= rotationHoldMs) {
      const where = await withdrawUnsentRotation(id);
      if (where) {
        const seconds = Math.round(rotationHoldMs / 1000);
        // Two different faults (2026-10-21): a page that never picked the continue up, often a
        // browser worker that had stopped answering, and one that picked it up but never reached Send.
        const why = where === 'queued'
          ? `the page did not pick up the continue within ${seconds} s (the browser is ${browserWakeConnected() ? 'connected' : 'not connected'})`
          : `the page picked up the continue but did not reach Send within ${seconds} s`;
        logInfo(`turn rotation: ${conversationId} — ${why}; the call answers and a later one tries again`);
        changed();
      }
      return;
    }
    if (waited >= rotationHoldMs * 2) {
      logWarn(`turn rotation: ${conversationId} — the continue's Send was not confirmed within ${Math.round(rotationHoldMs * 2 / 1000)} s; the call answers now`);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/** When each running turn started, read once per turn from its own `turn_start`. */
const turnStarts = new Map<string, number>();
const turnRotationDeps: RotationDeps = {
  now: () => Date.now(),
  minutes: () => getConfig().ui.rotateTurnMinutes ?? 30,
  turnStartedAt: async (sessionId, turnId) => {
    const key = `${sessionId}\u0000${turnId}`;
    const known = turnStarts.get(key);
    if (known !== undefined) return known;
    const [start] = await readRecentEvents(sessionId, 1, { kinds: ['turn_start'] });
    if (start?.turnId !== turnId) return null;
    turnStarts.set(key, start.time);
    if (turnStarts.size > 500) turnStarts.delete(turnStarts.keys().next().value!);
    return start.time;
  },
  file: (sessionId, turnId) => fileRotationInput(sessionId, turnId),
  log: message => logInfo(message)
};

function noteCallAttribution(
  conversationId: string | null,
  sessionId: string,
  currentConversation: boolean,
  startedAt: number,
  endsActivity = false,
  completedFinalAt: number | null = null,
  requestId: string | null = null,
  reopenedTurnId: string | null = null,
  filedSession: SessionSummary | null = null,
  tool: string | null = null
): void {
  if (conversationId) {
    // MCP truth can grow while a Pro page emits no new observation. The just-filed
    // canonical summary, not a later browser poll, owns the worker's context meter.
    if (currentConversation && filedSession?.id === sessionId && filedSession.conversationId === conversationId)
      noteAgentContextTokens(conversationId, filedSession.contextTokens);
    if (currentConversation && !endsActivity) lastAttributedCallAt.set(conversationId, Date.now());
    // The recorder has just withdrawn a completed end the page reported: the same server turn
    // went on calling tools. Whatever Goal was drafting for that end — or had filed as owed —
    // was a reply to an answer that has not been given. The real end, when the page sees it,
    // files its own obligation.
    if (reopenedTurnId && retireGoalDraftsFor(conversationId)) {
      forgetGoalWatch(conversationId);
      logInfo(`goal: withdrew the decision owed for turn ${reopenedTurnId} of ${conversationId} — the turn is still running`);
    }
    for (const incident of unattributedIncidents.values()) {
      const candidate = incident.candidates.find(entry => entry.conversationId === conversationId && entry.sessionId === sessionId);
      if (currentConversation && candidate && filedSession?.conversationId === conversationId &&
          filedSession.id === sessionId && startedAt >= incident.startedAt &&
          (filedSession.activeTurnId ?? null) === candidate.turnId) {
        incident.proven.add(conversationId);
      }
    }
    armUnattributedTick();
    // Exact recording authority follows the durable lineage, but recovery authority does not.
    // A late request from handoff source A is still filed in the A->B session above; once that
    // session says B is current, the same request must not put A back on the silence/Goal clock.
    if (!currentConversation) {
      const grant = activeUntil.get(conversationId);
      if (grant?.sessionId === sessionId) activeUntil.delete(conversationId);
      const repair = repairsInFlight.get(conversationId);
      if (repair?.sessionId === sessionId) repairsInFlight.delete(conversationId);
      forgetGoalWatch(conversationId);
      compactionWatch.delete(conversationId);
      armSilenceSweep();
      return;
    }
    if (endsActivity) {
      endActivity(conversationId);
      repairsInFlight.delete(conversationId);
      return;
    }
    const callOwner = recordedRequestTurn(filedSession?.requestTurns, requestId, conversationId);
    if (callOwner && filedSession?.activeTurnId && responseTurnId(filedSession.timelineTurns, callOwner.turnId) !==
        responseTurnId(filedSession.timelineTurns, filedSession.activeTurnId)) return;
    // The canonical completion reader has checked the newly committed call too.
    // Do not override its verdict with another timestamp rule: a native final may
    // settle an exact request that still delivers trailing connector work.
    const previous = activeUntil.get(conversationId);
    const continuingMcp = previous?.sessionId === sessionId && previous.mcpBacked && !previous.thinkingFailed &&
      (!!filedSession?.activeTurnId ? filedSession.activeTurnId === previous.turnId :
        filedSession?.lastTurnOutcome !== 'stopped' && previous.until > Date.now());
    if (completedFinalAt !== null) {
      if (previous?.sessionId === sessionId && !filedSession?.activeTurnId) endActivity(conversationId);
      const repair = repairsInFlight.get(conversationId);
      if (repair?.reason === 'unattributed' && !attributionRepairCurrent(repair, filedSession)) repairsInFlight.delete(conversationId);
      return;
    }
    const selection = filedSession?.selectedModel;
    const pro = previous?.model === 'pro' || ((!previous || previous.model === 'unknown') && selection?.conversationId === conversationId && isProModel(selection.model, selection.reasoningEffort));
    if (isChatBlocked(conversationId) ||
        (!continuingMcp && !filedSession?.activeTurnId && filedSession?.lastTurnEndAt != null && startedAt <= filedSession.lastTurnEndAt)) return;
    // The exact call is stronger than browser lifecycle state: the model is still working even
    // when Chrome, the tab or a reload destroyed the page's local turn projection.
    const sourceTurnId = filedSession?.activeTurnId ?? previous?.turnId ??
      goalPendingReplyFor(conversationId)?.silenceSourceTurnId ?? filedSession?.finishTurn?.turnId ?? null;
    // A call of a request the app stopped (ChatGPT may keep it running) is activity: the owed Continue waits (#2131).
    noteOwedActivity(conversationId);
    grantActivity(conversationId, sessionId, continuingMcp ? Date.now() : pro ? Math.min(Date.now(), startedAt) : Date.now(), CHAT_SILENCE_MS,
      { turnId: sourceTurnId, model: pro ? 'pro' : previous?.model ?? 'unknown', mcpBacked: true });
    // #1402: a long turn continues in a fresh one, right after this tool result. Pro thinks long on
    // purpose, and a worker's or helper's turn end is its report. Goal and Loop chats rotate too
    // (2.1.43): the rotated turn ends with no final answer, so they decide only at the fresh turn's
    // end. Never at a hold tool's result, which is Loop's next instruction (GOAL_HOLD_TOOLS).
    // #1662: only while this call's answer is still held (callHoldOpen), so the continue goes in
    // while the call runs; the answer waits until it is sent or withdrawn.
    if (!pro && sourceTurnId && filedSession?.activeTurnId === sourceTurnId &&
        filedSession.origin?.kind !== 'worker' && filedSession.origin?.kind !== 'helper' &&
        !isWorkerConversation(conversationId) && !(tool && GOAL_HOLD_TOOLS.has(tool)) && callHoldOpen(conversationId)) {
      // Fresh turns switched off (0 minutes) since the declines: no fallback (CodeRabbit on #1954).
      if ((getConfig().ui.rotateTurnMinutes ?? 30) > 0 &&
          stopFallbackDue(conversationId, sourceTurnId, getConfig().ui.rotateStopFallback !== false, Date.now()) && !rotationFenced(conversationId)) {
        // ChatGPT offered no Send for this turn's continue twice: stop the turn once this result has
        // gone out, refusing (not running) any call that comes meanwhile, and continue after the stop.
        noteStopFallback(conversationId, sourceTurnId, Date.now());
        // The fence is on disk before the Stop can go out: a restart after ChatGPT took the Stop must
        // still find it and file the continue (CodeRabbit on #1954).
        const fenceSaved = armRotationFence(conversationId, sourceTurnId);
        logInfo(`turn rotation: ${conversationId} — ChatGPT offered no Send for the continue; stopping turn ${sourceTurnId} after this result to continue in a fresh one`);
        // Half a second after the answers have gone out, not after this call was attributed: a slow
        // recording kept the answer back past that, and a Stop during a running call reruns it (#2238).
        const startStop = () => { const timer = setTimeout(() => {
          void fenceSaved.then(saved => {
            if (!saved) {
              void clearRotationFence(conversationId);
              logWarn(`turn rotation: ${conversationId} — not stopping turn ${sourceTurnId}: its fence could not be saved, so a restart could lose the continue`);
              return;
            }
            if (rotationFenceTurn(conversationId) !== sourceTurnId) return;
            return stopSessionTurn(sessionId, sourceTurnId, { rotation: true });
          }).catch(error => {
            void clearRotationFence(conversationId);
            logWarn(`turn rotation: ${conversationId} — could not stop turn ${sourceTurnId}: ${String(error)}`);
          });
        }, ROTATION_STOP_DELAY_MS);
        timer.unref?.(); };
        if (!afterCallsAnswered(conversationId, startStop)) startStop();
      } else {
      let filedId: string | null = null;
      const deps: RotationDeps = { ...turnRotationDeps, file: async (session, turn) => {
        const row = await fileRotationInput(session, turn);
        filedId = row?.id ?? null;
        return row;
      } };
      holdCalls(conversationId, considerTurnRotation(conversationId, sessionId, sourceTurnId, deps)
        .then(filed => filed && filedId ? awaitRotationDelivery(conversationId, filedId) : undefined)
        .catch(error => logWarn(`turn rotation: ${String(error)}`)));
      }
    }
    // Exact calls are visible work even without a page. They cannot turn that
    // display into a worker wake, browser repair or continuation after departure.
    if (filedSession?.browserRecoveryDismissedAt !== undefined || filedSession?.endedAt !== null) return;
    // A completed tool is real work too. Long-running calls must leave a full quiet
    // window for the model to process their result, without reviving historical finals.
    if (!isChatBlocked(conversationId)) {
      const alive = noteAgentAlive(conversationId, 'call');
      if (alive?.report) void recordAgentMessage(alive.report, 'sent', conversationId)
        .catch(error => logWarn(`agent: could not record resumed work: ${String(error)}`));
    }
    void revokeSilenceInputs(sessionId).catch(error => logWarn(`input: could not withdraw silence pickup: ${String(error)}`));
    void revokeSilenceLoop(conversationId).catch(error => logWarn(`goal: could not withdraw silence pickup: ${String(error)}`));
    noteRecoveryActivity(conversationId);
    notePickupActivity(conversationId);
    // Scoped to the repair this fact is evidence about. An attributed call proves the request-id
    // join, which is the whole of what an `unattributed` repair exists to restore. It proves
    // nothing about the answer stream a page lost, and the live trace is why that distinction is
    // load-bearing: fifteen attributed calls arrived while the page sat on "Connection
    // interrupted. Waiting for the complete answer", each one deleting the reload that notice had
    // just asked for. That repair is retired by its own turn ending - see `retireSpentRepairs`.
    const repair = repairsInFlight.get(conversationId);
    if (repair?.reason !== 'assistant-error' && (!repair?.attribution || !attributionRepairCurrent(repair, filedSession)))
      repairsInFlight.delete(conversationId);
    return;
  }
  if (requestId && requestCorrelation(requestId)) return;
  retireSpentRepairs();
  const opening = repairCandidates().filter(unattributedCandidateCurrent);
  const key = requestId ?? `headerless:${opening.map(entry => `${entry.sessionId}:${entry.turnId}`).sort().join(',')}`;
  const heldIncident = unattributedIncidents.get(key);
  if (heldIncident) {
    heldIncident.lastUnknownStartedAt = Math.max(heldIncident.lastUnknownStartedAt, startedAt);
    return;
  }
  if (opening.length === 0 && !requestId) return;
  if (unattributedIncidents.size >= UNATTRIBUTED_REQUEST_MEMORY) {
    const spent = [...unattributedIncidents].find(([, incident]) => incident.pass === 2);
    if (!spent) return;
    for (const [id, repair] of repairsInFlight) if (repair.attribution?.incident === spent[1]) repairsInFlight.delete(id);
    unattributedIncidents.delete(spent[0]);
  }
  const openedAt = Date.now();
  const incident: UnattributedIncident = {
    startedAt: openedAt, firstDueAt: openedAt, pass: opening.length ? 0 : 2,
    firstAttemptAt: null, lastUnknownStartedAt: startedAt, ready: Promise.resolve(), requestId,
    candidates: opening, proven: new Set(), dismissed: new Set()
  };
  unattributedIncidents.set(key, incident);
  // Freeze the identities synchronously; read their existing activity projection at T0.
  // Later arrivals cannot become candidates while this asynchronous read completes.
  incident.ready = Promise.all(opening.map(async candidate => {
    const summary = await getSession(candidate.sessionId);
    if (!summary || summary.conversationId !== candidate.conversationId ||
        (summary.activeTurnId ?? null) !== candidate.turnId ||
        !sessionWorkingAt({ ...summary, activityExpiresAt: sessionActivityExpiresAt(summary) }, openedAt)) {
      incident.dismissed.add(candidate.conversationId);
      return;
    }
    // An exactly attributed call earlier in this same turn already shows the chat's join works,
    // so the unknown request is not its own. Reloading it anyway interrupted working chats
    // whenever a conversation with no CoS page at all called a tool.
    if (candidate.turnId && await turnHasMcpCall(candidate.sessionId, candidate.conversationId, candidate.turnId))
      incident.proven.add(candidate.conversationId);
  })).then(() => {
    const open = incident.candidates.filter(candidate =>
      !incident.dismissed.has(candidate.conversationId) && !incident.proven.has(candidate.conversationId));
    incident.firstDueAt = openedAt + (open.length === 1 ? UNATTRIBUTED_SINGLE_WINDOW_MS : UNATTRIBUTED_FIRST_WINDOW_MS);
    armUnattributedTick();
    changed();
  });
}

/** Frozen generation identity survives TTL expiry, but never a new turn or owner. */
function unattributedCandidateCurrent(target: UnattributedCandidate): boolean {
  const live = liveConversations().find(entry => entry.conversationId === target.conversationId);
  if (!workerRecoveryAllowed(target.conversationId)) return false;
  return !isChatBlocked(target.conversationId) && !stopRequestedFor(target.conversationId) &&
    !supersededSourceConversations().includes(target.conversationId) &&
    (!live || (live.sessionId === target.sessionId && live.endedTurns === target.endedTurns && live.activeTurnId === target.turnId));
}

function pendingSuspects(incident: UnattributedIncident | null): UnattributedCandidate[] {
  if (incident?.requestId && requestCorrelation(incident.requestId)) return [];
  return (incident?.candidates ?? repairCandidates()).filter(entry =>
    !incident?.proven.has(entry.conversationId) && !incident?.dismissed.has(entry.conversationId) &&
    unattributedCandidateCurrent(entry) && (incident !== null || !repairsInFlight.has(entry.conversationId)));
}

/** One timer across all request-specific budgets. Additional anonymous calls do not reset it. */
function armUnattributedTick(): void {
  if (unattributedTimer) clearTimeout(unattributedTimer);
  unattributedTimer = null;
  const pending = [...unattributedIncidents.values()].filter(incident => incident.pass < 2);
  if (!pending.length) return;
  const due = Math.min(...pending.map(incident => incident.pass === 0 ? incident.firstDueAt : incident.startedAt + UNATTRIBUTED_FINAL_WINDOW_MS));
  unattributedTimer = setTimeout(() => { unattributedTimer = null; void tickUnattributedIncident().catch(error =>
    logWarn(`bridge: attribution recovery failed: ${String(error)}`)); }, Math.max(0, due - Date.now()));
  unattributedTimer.unref?.();
}

async function tickUnattributedIncident(): Promise<void> {
  retireSpentRepairs();
  let updated = false;
  for (const incident of unattributedIncidents.values()) {
    if (incident.pass === 2) continue;
    await incident.ready;
    if (incident.pass >= 2 || ![...unattributedIncidents.values()].includes(incident)) continue;
    const suspects = pendingSuspects(incident);
    if (!suspects.length) { incident.pass = 2; updated = true; continue; }
    const due = incident.pass === 0 ? incident.firstDueAt : incident.startedAt + UNATTRIBUTED_FINAL_WINDOW_MS;
    if (Date.now() < due) continue;
    const pass = ++incident.pass;
    updated = true;
    // No fresh same-request work after the issued first action means no second refresh.
    if (pass === 2 && (!incident.requestId || incident.firstAttemptAt === null ||
        incident.lastUnknownStartedAt <= incident.firstAttemptAt)) continue;
    for (const target of suspects) {
      const session = await getSession(target.sessionId);
      if (![...unattributedIncidents.values()].includes(incident)) break;
      if (!session || session.conversationId !== target.conversationId ||
          (session.activeTurnId ?? null) !== target.turnId || session.finishTurn?.released ||
          await attributionCandidateProven(incident, target, session) ||
          !pendingSuspects(incident).includes(target)) {
        incident.dismissed.add(target.conversationId);
        continue;
      }
      if (![...unattributedIncidents.values()].includes(incident)) break;
      const held = repairsInFlight.get(target.conversationId);
      if (held?.attribution?.incident === incident) repairsInFlight.delete(target.conversationId);
      else if (held) continue;
      if (queueBrowserRecovery(target.conversationId, target.sessionId,
          `unattributed:${incident.startedAt}:${pass}`, 'unattributed', target.endedTurns)) {
        const repair = repairsInFlight.get(target.conversationId)!;
        repair.attribution = { incident, candidate: target };
        if (held) { repair.progressId = held.progressId; repair.progress = held.progress; }
        logInfo(`bridge: unattributed activity — requesting refresh ${pass}/2 for ${target.conversationId}`);
      }
    }
  }
  armUnattributedTick();
  if (updated) changed();
}

/**
 * The repair for the browser to carry out now, if there is one.
 *
 * A conversation to reload and the token that names this handout. Which tab that is, whether it
 * still exists, and whether there is exactly one of it are questions only the browser's own tab
 * registry can answer, and it answers them there.
 *
 * Ordinary repair handouts retain their existing retry behavior below. Queue/Goal pickups
 * are different: missing acknowledgement is ambiguous, so they keep the exact issued token
 * and are not handed out again on each poll. Only its receipt completes that attempt.
 *
 * Every due repair goes out together, because the pass they wait for is the browser's alarm and
 * that alarm has a thirty-second floor it cannot beat. Handing out one at a time turned three
 * chats broken in the same instant into three reloads a minute apart, which is a queueing
 * artefact rather than anything this app decided.
 */
async function takePendingRepairs(
  now = Date.now(),
  browser: string | null = null,
  /** Whether this browser may claim what it is offered; only its offers count toward the no-page budget. */
  canClaim = true,
  /** The chosen built-in browser, which takes a repair over from a browser that is not chosen (#1960). */
  chosen = false
): Promise<Array<{ conversationId: string; token: string; reason: Repair['reason']; focus: boolean }>> {
  retireSpentRepairs();
  const pickupFloor = pickupWatchFloor;
  const owed = await owedPickups(now);
  for (const [conversationId, repair] of repairsInFlight) {
    if (repair.reason !== 'goal') continue;
    const pickup = owed.get(conversationId);
    const watch = pickupWatch.get(conversationId);
    // A handler/claim/listening transition can temporarily hide the owed head. Preserve
    // a handed token so its late receipt still settles; absence never authorizes a retry.
    if (repair.state === 'handed' && watch && now < watch.expiresAt && (!pickup || pickup.replyId === watch.replyId)) continue;
    if (!pickup || pickup.replyId !== watch?.replyId || pickupWatchFloor === null ||
        now < pickup.listenUntil || continuationForSession(pickup.sessionId) || (!pickup.queued && goalDraftBusy(conversationId)))
      repairsInFlight.delete(conversationId);
  }
  // The queue can outlive the decision that filled it: a repair queued a minute before the user
  // pressed Block would otherwise still be handed to the browser, and the block's whole promise
  // is that nothing this app does touches that chat again. Dropping it here rather than at block
  // time keeps one gate instead of two, and it covers a handout already in flight the same way —
  // its receipt names a token nothing is waiting on any more and closes nothing.
  for (const [conversationId, repair] of [...repairsInFlight]) {
    const session = await getSession(repair.sessionId);
    const superseded = await conversationWasSuperseded(conversationId);
    if (!isChatBlocked(conversationId) && !superseded && session?.conversationId === conversationId &&
        !(repair.reason !== 'compaction' && !session.activeTurnId && session.lastTurnOutcome === 'stopped') &&
        !stopRequestedFor(conversationId, session.activeTurnId)) {
      if (!departureAllowsRepairFor(session, repair.reason, repair.episode)) {
        // Keep confirmed receipts as history; a user close revokes all pending actions.
        endActivity(conversationId);
        if (repairsInFlight.get(conversationId) === repair && repair.state !== 'done') repairsInFlight.delete(conversationId);
        continue;
      }
      if ((!await attributionRepairAllowed(repair, session) || !await assistantRepairCurrent(conversationId, repair) ||
          !await silenceRepairCurrent(conversationId, repair) || !compactionRepairCurrent(conversationId, repair)) &&
          repairsInFlight.get(conversationId) === repair) repairsInFlight.delete(conversationId);
      continue;
    }
    repairsInFlight.delete(conversationId);
    if (session?.conversationId !== conversationId || superseded) turnRepairSpent.delete(conversationId);
    const grant = activeUntil.get(conversationId);
    if (grant?.sessionId === repair.sessionId) activeUntil.delete(conversationId);
    forgetGoalWatch(conversationId);
    compactionWatch.delete(conversationId);
    armSilenceSweep();
    logInfo(
      `bridge: ${conversationId} has no current browser-recovery authority — dropping its queued repair`
    );
  }
  // An ordinary handout the browser did not confirm goes back at the *end* of the queue.
  // Pickup handouts keep their original token; missing ACKs cannot buy another attempt.
  // Re-queueing an ordinary repair
  // in place let the first entry win every pass, so one repair the browser could not carry out
  // starved every other chat behind it — precisely when several chats break at once.
  for (const [conversationId, repair] of [...repairsInFlight]) {
    if (repair.state !== 'handed' || repair.reason === 'goal' || repairNeedsClaim(repair)) continue;
    repair.state = 'queued';
    repairsInFlight.delete(conversationId);
    repairsInFlight.set(conversationId, repair);
  }
  const ready: Array<{
    conversationId: string;
    token: string;
    reason: Repair['reason'];
    sessionId?: string;
    episode?: string;
    /** This app's own automatic sends in the chat, with their message ids: one restored into the box is not a draft (#2074). */
    ownSent?: Array<{ text: string; messageId: string }>;
    /** Raise the tab (or open the chat in front) before acting: a background tab is throttled. */
    focus: boolean;
    requiresClaim?: boolean;
    /** A silence repair whose confirmation files an automatic Continue, so an error page may be kept. */
    continueFollows?: boolean;
  }> = [];
  for (const [conversationId, repair] of repairsInFlight) {
    // Another browser holds this chat. Offered here, a reload finds no tab and opens a copy. Not for
    // the chosen built-in browser: the holder may not claim it, and the chat would sit (#1960, as
    // inputs do since #1516).
    if (!(chosen && repair.reason !== 'stalled') && chatHeldElsewhere(conversationId, browser)) continue;
    // The chosen browser has no tab for a chat another browser holds, and with "browser only" it may
    // not open one: offered, it would skip the repair unclaimed and spend the no-page budget on a chat
    // that is open. It stays queued, said once, until a browser that can act asks (CodeRabbit on #1963).
    if (chosen && repair.reason !== 'stalled' && getConfig().ui.browserOnly === true && chatHeldElsewhere(conversationId, browser)) {
      const key = `${conversationId}:${repair.sessionId}:${repair.episode}`;
      if (!browserOnlyHoldTold.has(key)) {
        browserOnlyHoldTold.add(key);
        if (browserOnlyHoldTold.size > 500) browserOnlyHoldTold.delete(browserOnlyHoldTold.values().next().value!);
        logInfo(`bridge: the ${repair.reason} repair for ${conversationId} waits: another browser holds this chat, and "browser only" keeps the chosen built-in browser from opening it`);
      }
      continue;
    }
    // A browser that may not claim (not the chosen one, or out of date) is handed no repair that needs
    // a claim: its claim is refused, and a failure it reported for a token another browser claimed
    // would requeue that claim (CodeRabbit on #1963). The holder's own frozen tab is the exception.
    if (!canClaim && repairNeedsClaim(repair) && !holdsStalledTab(repair, conversationId, browser)) continue;
    const unclaimed = repair.reason !== 'unattributed' && repairNeedsClaim(repair) && repair.state === 'handed' && !repair.claimed;
    if (repair.state !== 'queued' && !unclaimed) continue;
    if (now < repair.notBefore) continue;
    // Keep the due repair queued: skipping its incident candidate would spend the pass,
    // and marking it handed before this hold would leave nothing eligible after an answer.
    if (repair.reason === 'unattributed' && approvalCardWaiting(conversationId, now)) {
      logInfo(`bridge: holding the unattributed refresh for ${conversationId}: ChatGPT's tool approval card is waiting for the user`);
      continue;
    }
    if (unclaimed) {
      // A page that asked since the last offer was refused, not absent: that offer does not count.
      // Nor does an offer to a browser that may not claim it (not the chosen one, or out of date):
      // its polls would use up the budget while the chosen page keeps asking (CodeRabbit on #1953).
      const askedRecently = repair.claimAskedAt !== undefined && now - repair.claimAskedAt < CLAIM_ASKED_FRESH_MS;
      repair.offers = (repair.offers ?? 1) + (canClaim && !askedRecently ? 1 : 0);
      if (repair.offers > UNCLAIMED_REPAIR_OFFERS && showUnclaimedChatOnce(conversationId, repair)) continue;
      if (repair.offers > UNCLAIMED_REPAIR_OFFERS) {
        // Nothing is listening. Say that, rather than go on offering into an empty room until
        // some other subsystem happens to clear the entry — and say it as what it is: the
        // verdict the reported-failure ceilings can never reach, because they need a page to
        // report the failure.
        repairsInFlight.delete(conversationId);
        pagelessChats.add(conversationId);
        const key = `${repair.sessionId}:${repair.episode}`;
        if (!unclaimedRepairTold.has(key)) {
          unclaimedRepairTold.add(key);
          if (unclaimedRepairTold.size > 500) {
            for (const old of [...unclaimedRepairTold].slice(0, 100)) unclaimedRepairTold.delete(old);
          }
          void recordNote(
            repair.sessionId,
            `Stopped trying to recover this chat: ${repair.offers - 1} attempts were offered to the browser and ` +
              'none was picked up, so this chat has no page to reload. Open its tab again and recovery resumes.'
          ).catch(() => undefined);
          noticeChatStopped(
            'Recovery stopped',
            'The browser did not pick up this chat\'s repair, so the app stopped retrying. Open its tab again and recovery resumes.',
            repair.sessionId
          );
          logWarn(
            `bridge: ${conversationId} never claimed ${repair.offers - 1} ${repair.reason} repair offer(s) — no page; not offering again`
          );
        }
        continue;
      }
    } else {
      repair.state = 'handed';
      repair.token = randomBytes(9).toString('base64url');
      if (!repair.awaitingStream) await updateRepairProgress(conversationId, repair, `Trying to reload chat to ${repairPurpose(repair).to}…`);
    }
    // A missed pre-action claim may retry the same offer. Once claimed, ambiguous
    // acknowledgement keeps custody and cannot authorize a second browser action.
    if (repair.reason === 'goal') {
      const current = (await owedPickups(Date.now())).get(conversationId);
      if (pickupWatchFloor !== pickupFloor || !current || current.replyId !== pickupWatch.get(conversationId)?.replyId || Date.now() < current.listenUntil ||
          continuationForSession(current.sessionId) || (!current.queued && goalDraftBusy(conversationId))) {
        if (repairsInFlight.get(conversationId) === repair) repairsInFlight.delete(conversationId);
        continue;
      }
    }
    const currentSession = repair.attribution ? await getSession(repair.sessionId) : null;
    const allowed = await attributionRepairAllowed(repair, currentSession) && await assistantRepairCurrent(conversationId, repair) &&
      await silenceRepairCurrent(conversationId, repair) && compactionRepairCurrent(conversationId, repair);
    // The card can appear during the asynchronous progress/authority reads above.
    const heldByApproval = repair.reason === 'unattributed' && approvalCardWaiting(conversationId);
    if (heldByApproval && repairsInFlight.get(conversationId) === repair && !repair.claimed) {
      await updateRepairProgress(conversationId, repair, APPROVAL_REPAIR_DEFERRED_TEXT);
      repair.state = 'queued';
      logInfo(`bridge: holding the unattributed refresh for ${conversationId}: ChatGPT's tool approval card is waiting for the user`);
    }
    if (allowed && repairsInFlight.get(conversationId) === repair && !isChatBlocked(conversationId) &&
        !stopRequestedFor(conversationId) && !heldByApproval)
      {
        const ownSent = await ownSentResidue(conversationId).catch(() => []);
        ready.push({ conversationId, sessionId: repair.sessionId, episode: repair.episode,
          token: repair.token, reason: repair.reason, focus: repair.reason === 'compaction',
          ...(ownSent.length ? { ownSent } : {}),
          ...(repairNeedsClaim(repair) ? { requiresClaim: true } : {}),
          ...(repair.reason === 'silence' && recoveryInputAllowed(repair.sessionId, conversationId) ? { continueFollows: true } : {}) });
      }
  }
  if (ready.length) logInfo(`bridge: handing the browser ${ready.length} repair(s): ` +
    ready.map(row => `${row.conversationId.slice(0, 8)}:${row.reason}`).join(', '));
  return ready;
}

async function attributionCandidateProven(incident: UnattributedIncident, candidate: UnattributedCandidate, session: SessionSummary): Promise<boolean> {
  if (session.lastToolCallAt === null || session.lastToolCallAt < incident.startedAt) return false;
  const proof = await conversationHasMcpCallSince(candidate.sessionId, candidate.conversationId, incident.startedAt, candidate.turnId);
  if (!proof) return false;
  const current = await getSession(candidate.sessionId);
  if (current?.conversationId !== candidate.conversationId || (current.activeTurnId ?? null) !== candidate.turnId ||
      !unattributedCandidateCurrent(candidate) || ![...unattributedIncidents.values()].includes(incident)) return false;
  incident.proven.add(candidate.conversationId);
  return true;
}

async function attributionRepairAllowed(repair: Repair, session: SessionSummary | null): Promise<boolean> {
  if (!attributionRepairCurrent(repair, session)) return false;
  const scope = repair.attribution;
  if (!scope || !session) return true;
  if (await attributionCandidateProven(scope.incident, scope.candidate, session)) return false;
  return attributionRepairCurrent(repair, await getSession(repair.sessionId));
}

function attributionRepairCurrent(repair: Repair, session: SessionSummary | null): boolean {
  const scope = repair.attribution;
  return !scope || (!!session && session.endedAt === null && [...unattributedIncidents.values()].includes(scope.incident) &&
    session.conversationId === scope.candidate.conversationId &&
    (session.activeTurnId ?? null) === scope.candidate.turnId && !session.finishTurn?.released &&
    (!scope.incident.requestId || !requestCorrelation(scope.incident.requestId)) &&
    !scope.incident.proven.has(scope.candidate.conversationId) &&
    !scope.incident.dismissed.has(scope.candidate.conversationId) && unattributedCandidateCurrent(scope.candidate));
}

/**
 * That repair actually happened: this exact chat's tab reloaded.
 *
 * The token, not the conversation, is what is answered here. A receipt that names a handout
 * this app is no longer waiting on - an older turn's, or one already re-queued - matches
 * nothing and closes nothing, which is the only safe reading of it.
 */
async function confirmRepair(token: string, action: 'reloaded' | 'reopened' | 'resumed' | 'preserved' | 'present' | null, temporaryChat = false): Promise<void> {
  for (const [conversationId, repair] of repairsInFlight) {
    if (repair.state === 'handed' && repair.token === token) {
      if (!compactionRepairCurrent(conversationId, repair)) { repairsInFlight.delete(conversationId); return; }
      if (temporaryChat) logInfo(`bridge: ${conversationId}: Temporary Chat, not reloaded`);
      if (action === 'present') {
        // The chat had a tab again by the time the browser acted, usually the one a worker wake
        // just opened. Nothing was reloaded, so nothing is waiting to come back (#864).
        logInfo(`bridge: ${conversationId} was already open again; the browser left its tab as it was`);
        repair.state = 'done';
        repairsInFlight.delete(conversationId);
        return;
      }
      if (action === 'preserved' && repair.reason === 'assistant-error') {
        logInfo(`bridge: the browser preserved the recovered page for ${conversationId} without spending its assistant-error reload`);
        await updateRepairProgress(
          conversationId,
          repair,
          `Kept the recovered chat open instead of reloading while ${repairPurpose(repair).during}.`
        );
        if (turnRepairSpent.get(conversationId)?.token === token) turnRepairSpent.delete(conversationId);
        repairsInFlight.delete(conversationId);
        return;
      }
      logInfo(`bridge: the browser confirmed ${repair.reason} recovery for ${conversationId} (${action ?? 'action unspecified'})`);
      repair.state = 'done';
      // A compaction ticket's hourly retry counts only once a page confirmed it (#2184).
      if (repair.reason === 'compaction') {
        const compaction = compactionWatch.get(conversationId);
        if (compaction) {
          compaction.confirmedAt = Date.now();
          // A receipt that comes after the sweep that re-armed the hour still belongs to its reload: the watch goes
          // back to its exhausted state, so the brief's five minutes of grace start here and the saved summary
          // follows, instead of the next hourly pickup overwriting this reload (CodeRabbit on #2189).
          if (compaction.slow && compaction.slowQueuedAt !== undefined && compaction.confirmedAt >= compaction.slowQueuedAt) {
            compaction.attempts = COMPACTION_PICKUPS.writing.attempts;
            compaction.nextAt = compaction.confirmedAt + COMPACTION_PICKUPS.writing.every;
          }
        }
      }
      if (repair.attribution && repair.attribution.incident.firstAttemptAt === null)
        repair.attribution.incident.firstAttemptAt = Date.now();
      if (action !== 'preserved') {
        lastBrowserRecoveryAt.set(conversationId, Date.now());
        awaitingReturn.add(conversationId);
      }
      if (repair.reason === 'silence') {
        const failedGrant = activeUntil.get(conversationId);
        if (failedGrant) failedGrant.until = Date.now() + recoveryBusyMs(failedGrant.model === 'pro');
        // Persist the next existing instruction as soon as this exact refresh is
        // acknowledged. Native readiness and the normal Send receipt still gate delivery.
        const inputFiled = await fileSilenceInputTicket(conversationId, Date.now());
        if (!inputFiled && (loopAfterTurnFor(conversationId) || (failedGrant && failedGrant.model !== 'pro'))) await fileSilenceTickets([conversationId], Date.now());
        // The confirmed refresh owns one minute for ordinary models and five for
        // Pro, including failed views. These reuse the same grant and tickets.
        // Worker retirement retains its separate recovery rules below.
        const grant = activeUntil.get(conversationId);
        if (grant && (grant.thinkingFailed || grant.model === 'pro' || goalActiveFor(conversationId) || inputFiled || !goalWorkerChat(conversationId))) {
          armSilenceSweep();
        } else grantActivity(
          conversationId,
          repair.sessionId,
          Date.now(),
          CHAT_SILENCE_MS
        );
      }
      if (repair.reason === 'assistant-error') {
        // The automatic Continue after this reload comes only through the silence watch, which needs
        // this chat's activity grant (#1086). Without one nothing follows, so say so.
        const watch = activeUntil.get(conversationId);
        logInfo(watch
          ? `bridge: ${conversationId} stays under the silence watch after its error reload (turn ${watch.turnId ?? 'unknown'})`
          : `bridge: ${conversationId} has no activity left for the silence watch after its error reload; no automatic Continue follows unless it works again`);
        // Charge the original question, never the replacement document seen at ACK time.
        if (repair.assistantSource) turnRepairSpent.set(conversationId,
          { sessionId: repair.sessionId, turnKey: repair.assistantSource.key, token: repair.token, at: Date.now() });
      }
      await updateRepairProgress(
        conversationId,
        repair,
        temporaryChat ? `Kept the recovered chat open instead of reloading while ${repairPurpose(repair).during}.` : `${action === 'reopened' ? 'Reopened' : action === 'resumed' ? 'Resumed' : 'Reloaded'} chat to ${repairPurpose(repair).to}.`
      );
      return;
    }
  }
}

/** An exact browser action failed; keep the episode queued and replace its one debug row. */
/** Why a page said a handed repair is not safe yet, in the words the log uses. */
const REPAIR_HOLD_REASONS: Record<string, string> = {
  'page-changed': 'the page is on another chat or was reloaded',
  'stop-requested': 'a Stop is in progress',
  'tool-running': 'a local tool call for this chat is still running',
  sending: 'a sent message is still waiting for ChatGPT to confirm it',
  'page-busy': 'the page is busy with another action',
  compaction: 'a Compact & resume is in progress',
  draft: 'text or attachments are in the ChatGPT message box',
  changed: 'the chat changed while the repair was being checked'
};
const repairHoldsLogged = new Set<string>();

/**
 * Logs, once per repair and reason, that the page refused a handed repair.
 *
 * The page may say a reload is not safe yet, and the browser then keeps the repair for its next
 * pass. That is correct, but it used to be silent: a chat could show "Reload pending…" for as long
 * as the page stayed busy, and the log only proved that repairs were handed out (#820).
 */
function noteRepairHeld(token: string, why: string | null): void {
  const reason = why && Object.hasOwn(REPAIR_HOLD_REASONS, why) ? why : 'unknown';
  const held = [...repairsInFlight].find(([, repair]) => repair.token === token);
  if (!held) return;
  // A page that answers "held" is there: its replies never count toward the no-page budget, which
  // otherwise ended recovery with "no page" while that page kept answering (#2074).
  held[1].claimAskedAt = Date.now();
  const key = `${token}:${reason}`;
  if (repairHoldsLogged.has(key)) return;
  repairHoldsLogged.add(key);
  if (repairHoldsLogged.size > 500) for (const old of [...repairHoldsLogged].slice(0, 100)) repairHoldsLogged.delete(old);
  const [conversationId, repair] = held;
  logInfo(`bridge: the page held the ${repair.reason} repair for ${conversationId}: ${REPAIR_HOLD_REASONS[reason] ?? 'it gave no reason'}`);
}

/** The page removed this app's own already-sent message from the message box before the repair (#2074). */
function noteRepairCleared(token: string): void {
  const held = [...repairsInFlight].find(([, repair]) => repair.token === token);
  if (!held) return;
  logInfo(`bridge: the page removed this app's own already-sent message, restored into ${held[0]}'s message box, before the ${held[1].reason} repair`);
}

/** Why a handed repair took no browser action, in the words the log uses. */
const REPAIR_FAIL_REASONS: Record<string, string> = {
  changed: 'the page changed before the action',
  error: 'Chrome refused the action'
};

/**
 * What exactly changed, as the browser reports it (#1086). A long run logged "the page changed
 * before the action" ten times in a row while nothing else happened, and nothing said which
 * check moved. Unknown values are dropped, never echoed.
 */
const REPAIR_CHANGE_DETAILS: Record<string, string> = {
  navigating: 'the tab was navigating',
  'other-chat': 'the tab showed another chat',
  'new-document': 'the page was reloaded or replaced',
  'woke-up': 'the suspended tab woke up',
  'first-unanswered': 'the page did not answer the first check',
  'changed-turn': 'a new answer started',
  'changed-question': 'a new message was sent',
  'changed-unknown': 'the answer changed',
  unknown: 'the page gave no reason'
};
/** Where the page saw the answer move, for `changed-progress:<source>`. */
const REPAIR_PROGRESS_SOURCES: Record<string, string> = {
  adopted: 'the page took over a running answer',
  sent: 'a message was sent',
  'page-call': 'the page showed a new tool call',
  'page-step': 'the page showed a new step',
  'page-text': 'the answer text grew',
  'tool-resumed': 'a tool call resumed the answer',
  'app-tool_call': 'the app recorded a tool call',
  'app-page_tool': 'the app recorded a ChatGPT step',
  'app-progress': 'the app recorded a status note',
  'app-assistant_message': 'the app recorded answer text'
};

function repairChangeDetail(detail: string | null): string | null {
  if (!detail) return null;
  if (Object.hasOwn(REPAIR_CHANGE_DETAILS, detail)) return REPAIR_CHANGE_DETAILS[detail]!;
  if (Object.hasOwn(REPAIR_HOLD_REASONS, detail)) return REPAIR_HOLD_REASONS[detail]!;
  const progress = /^changed-progress(?::(.+))?$/.exec(detail);
  if (!progress) return null;
  const source = progress[1] && Object.hasOwn(REPAIR_PROGRESS_SOURCES, progress[1]) ? REPAIR_PROGRESS_SOURCES[progress[1]] : null;
  return `the answer made progress${source ? ` (${source})` : ''}`;
}

/** Repairs a still-loading tab only delays: the same episode retries after the navigation cooldown. */
const NAVIGATION_RETRIED: ReadonlySet<string> = new Set(['assistant-error', 'no-tab', 'compaction']);

async function failRepairAttempt(
  token: string,
  action: 'reloaded' | 'reopened' | 'resumed' | 'preserved' | 'present' | null,
  why: string | null = null,
  changeDetail: string | null = null,
  approval = false
): Promise<void> {
  for (const [conversationId, repair] of repairsInFlight) {
    if (repair.state !== 'handed' || repair.token !== token) continue;
    // ChatGPT recovered by itself and is answering: the page keeps the reload for after the answer
    // instead of ending it. Nothing failed, so it is neither a warning nor a "Reload failed" row.
    const streaming = why === 'streaming';
    const heldByApproval = repair.reason === 'unattributed' && streaming && approval;
    if (heldByApproval) {
      // The pre-navigation page check can see the card before the next activity poll.
      await noteApprovalCard(conversationId, true, repair.sessionId, approvalWaitDeps);
      if (repairsInFlight.get(conversationId) !== repair) return;
      logInfo(`bridge: holding the unattributed refresh for ${conversationId}: ChatGPT's tool approval card is waiting for the user`);
    } else if (streaming) {
      if (!repair.awaitingStream)
        logInfo(`bridge: ChatGPT is answering again in ${conversationId}; the ${repair.reason} repair waits until it finishes`);
    } else if (why === 'changed' && changeDetail === 'navigating' && NAVIGATION_RETRIED.has(repair.reason)) {
      // A tab that is still loading (often the one a worker's wake just opened) is no failure: the
      // same repair tries again after the short cooldown below. As a warning it counted as a problem
      // in Activity, sixteen times in two days on the maintainer's Mac (2026-11-01).
      logInfo(`bridge: the tab of ${conversationId} was still loading; the ${repair.reason} repair tries again in ${Math.round(NAVIGATION_RECOVERY_COOLDOWN_MS / 1000)} s`);
    } else {
      const exact = why === 'changed' ? repairChangeDetail(changeDetail) : null;
      const detail = why && Object.hasOwn(REPAIR_FAIL_REASONS, why) ? `: ${REPAIR_FAIL_REASONS[why]}${exact ? ` — ${exact}` : ''}` : '';
      logWarn(`bridge: the browser reported failed ${repair.reason} recovery for ${conversationId} (${action ?? 'action unspecified'}${detail})`);
    }
    repair.awaitingStream = streaming && !heldByApproval;
    await updateRepairProgress(
      conversationId,
      repair,
      heldByApproval ? APPROVAL_REPAIR_DEFERRED_TEXT : streaming
        ? repair.attribution ? 'Not reloaded: ChatGPT is answering.' : 'ChatGPT is answering again; recovery waits until it finishes.'
        : `${action === 'reopened' ? 'Reopen' : action === 'resumed' ? 'Resume' : 'Reload'} failed while ${repairPurpose(repair).during}${repair.attribution ? '.' : '; will retry.'}`
    );
    if (repairsInFlight.get(conversationId) !== repair) return;
    if (repair.reason === 'assistant-error' && turnRepairSpent.get(conversationId)?.token === token)
      turnRepairSpent.delete(conversationId);
    repair.actionStartedAt = undefined;
    repair.localRecoveryStarted = false;
    repair.claimedBrowserId = undefined;
    repair.claimedTabId = undefined;
    repair.claimedDocumentId = undefined;
    if (why === 'changed' && changeDetail === 'navigating' && NAVIGATION_RETRIED.has(repair.reason)) {
      // Navigation is transient; keep the same repair episode and retry after the short navigation cooldown.
      repair.notBefore = Math.max(repair.notBefore, Date.now() + NAVIGATION_RECOVERY_COOLDOWN_MS);
    }
    if (repair.reason === 'unattributed' && !heldByApproval) repair.state = 'done';
    else {
      repair.state = 'queued';
      repair.claimed = false;
      repairsInFlight.delete(conversationId);
      repairsInFlight.set(conversationId, repair);
    }
    return;
  }
}

/**
 * What a reload is for, in the row's words. Compact & resume started from the app reaches its
 * chat through this same repair channel, but nothing failed: the reload sends the request.
 */
function repairPurpose(repair: Repair): { to: string; during: string } {
  if (repair.reason === 'compaction' && repair.episode.endsWith(':manual') && repair.episode.includes(':asking:'))
    return { to: 'send the handoff request for Compact & resume', during: 'sending the handoff request for Compact & resume' };
  return { to: `recover ${repairReason(repair)}`, during: `recovering ${repairReason(repair)}` };
}

function repairReason(repair: Repair): string {
  if (repair.reason === 'compaction') return repair.episode.includes(':asking:')
    ? 'a handoff request that has not been sent' : 'the pending handoff response';
  return {
    unattributed: 'missing connector attribution',
    'assistant-error': 'an interrupted response',
    'no-tab': 'a missing browser tab',
    stalled: 'a suspended browser tab',
    silence: 'an unresponsive open turn',
    goal: 'an undelivered follow-up'
  }[repair.reason];
}

/** Updates the repair's one app-owned timeline row, preserving its first position. */
async function updateRepairProgress(conversationId: string, repair: Repair, text: string): Promise<void> {
  if (repair.progress?.text === text) return;
  const sessionId =
    repair.progress?.sessionId ??
    (
      await findSessionByConversation(conversationId, {
        requireUnique: true
      }).catch(() => null)
    )?.id;
  if (!sessionId) return;
  const anchor = repair.progress ? { seq: repair.progress.seq, time: repair.progress.time } : undefined;
  // The turn this reload is about, read once when the row is first written and kept for every
  // rewrite of it. A reload of an open turn — an interrupted answer, a call the app could not
  // attribute, a silent turn — is part of that turn's story, so the row names the turn and the
  // page paints it inside the turn's Overwrite list, in order, like the tool calls around it
  // (the user's ask of 2026-09-02). A reload with no turn open — a Goal reply nothing came to
  // collect, a missing tab — names none and is placed between turns.
  const turnId =
    repair.progress?.turnId ??
    repair.assistantSource?.turnId ??
    liveConversations().find((entry) => entry.conversationId === conversationId)?.activeTurnId ??
    (repair.reason === 'silence' && activeUntil.get(conversationId)?.sessionId === sessionId
      ? activeUntil.get(conversationId)?.turnId : null) ??
    null;
  const recorded = await recordProgress(sessionId, repair.progressId, text, anchor, turnId);
  if (recorded) repair.progress = { sessionId, ...recorded, text, turnId };
}

/**
 * Ends the incident and nothing else.
 *
 * Deliberately separate from `clearUnattributedIncident`, which is a teardown: an incident that
 * has finished deciding must not take the repairs it just queued down with it.
 */
function clearUnattributedIncident(): void {
  if (unattributedTimer) clearTimeout(unattributedTimer);
  unattributedTimer = null;
  unattributedIncidents.clear();
  repairsInFlight.clear();
  lastBrowserRecoveryAt.clear();
  turnRepairSpent.clear();
  stalledReloads.clear();
  assistantRecoveryCancelled.clear();
  pagelessChats.clear();
  // The told-once set belongs to the incident state this tears down. Left behind, a give-up
  // already reported keeps a later one silent — across a bridge restart in production, and
  // across tests in the suite.
  unclaimedRepairTold.clear();
  failedTurnQuiet.clear();
}

/**
 * Sends the next queued bootstrap to the browser, now. The only way one is ever delivered.
 *
 * This is the whole answer to "the fresh chat opened five minutes late, or only once I
 * happened to open ChatGPT again". Delivery used to be pull-only: the app queued a command
 * and waited for some ChatGPT tab's content script to poll for it, which meant a browser
 * with no ChatGPT tab open — or no browser at all — was a queue that nothing drained, and
 * which tab picked the job up was whichever one happened to ask. Fresh worker/resume commands
 * still open a new composer directly. A revival is different: it names an existing conversation,
 * so the extension owns its fresh scan -> existing tab -> proven-broken/absent new tab decision.
 *
 * The poll route is gone with it, and so is the recovery it offered. One press opens one
 * chat; if that does not work, it fails and says so, rather than leaving a job in a queue
 * for a tab that may open in an hour.
 */
async function deliver(): Promise<void> {
  try {
    await deliverOne();
  } catch (err) {
    logWarn(`bridge command delivery failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function deliverOne(): Promise<void> {
  tidyCommands();
  const command = nextDeliverable();
  if (!command) return;
  if (!openInBrowser) {
    // Nothing can open a browser in this process, and nothing will come and ask. Ending it
    // here is what keeps the failure honest: the continuation stays in the chat it is in and
    // the worker slot fails, instead of a job sitting in a queue that has no reader.
    drop(command, 'this app has no way to open a browser window');
    return;
  }
  // A cold start already under way is the browser this command is going to be opened in. Asking
  // the operating system for a second one does not join it — it starts a second browser — so
  // this waits for the first rather than adding to it. Deliberately before the lease: a command
  // that has not been handed to anything must not be spending its ninety seconds here.
  if (browserLaunchPending()) {
    deliverAfterLaunchWindow();
    return;
  }
  const claimedAt = Date.now();
  if (!(await persistCommandLease(command, null, claimedAt))) return;
  armDeadline(command);
  changed();
  // The recorder can see a brand-new ChatGPT conversation before that page's content script has
  // redeemed this command. Arm the session-transfer gate before the browser gets any chance to
  // create B, otherwise that early observation invents a shadow session for B and the real A→B
  // commit quite correctly refuses to overwrite it. The later durable redeem refreshes the same
  // gate; commit/abort/drop clears it through the continuation state machine.
  if (command.spec.type === 'resume') noteResumeOpening(command.spec.token);
  // Beside the chat it succeeds, when this app can name that chat and its browser is still
  // polling. Only that browser can put the new tab in the window the old one is in, and only
  // a tab it creates itself is guaranteed to be in a browser this extension is loaded in.
  try {
    if (offerPlacement(command)) armPlacementFallback(command);
    else await openFreshChatInBrowser(command);
  } finally {
    scheduleDeliver();
  }
}

/**
 * How long the browser keeps the right to open a chat it was offered before this app does it.
 *
 * Placement is an optimisation: the page that asked for the handoff can put the successor in the
 * same window, which the operating system's opener cannot. When it works it is instant — three
 * handoffs measured on 2026-09-21 committed 4, 5 and 100 seconds after the brief was captured.
 * When it does not work it is silent, and silence used to cost a quarter of an hour: the offer's
 * only bound was the command's own lease, and for an automatic resume that lease is fifteen
 * minutes. Measured on 2026-09-22, the brief was captured at 04:32:53 and nothing happened at all
 * until the lease let go at 04:47:53 — this app then opened the chat itself and the handoff was
 * committed eight seconds later. One handoff in four that day.
 *
 * Long enough that a page which is merely slow still wins the race; short enough that a page
 * which is gone costs a minute rather than a quarter hour. Deliberately under COMMAND_DEADLINE_MS
 * as well, so a manual resume — which leases for exactly that — gets its fallback rather than
 * racing its own expiry.
 */
const PLACEMENT_FALLBACK_MS = 60_000;

/**
 * Opens the chat here when the browser was offered it and did nothing with it.
 *
 * Deliberately not a failure: the command keeps its lease, its ticket and its identity, and the
 * destination checkpoint still fences the bootstrap, so this is the same opening by a different
 * hand. A command that has since been redeemed, dropped or retired is left alone — `owner` is the
 * proof a page took it, and the lookup by id is what makes a stale timer harmless.
 */
function armPlacementFallback(command: Command): void {
  const timer = setTimeout(() => {
    const current = commands.find((entry) => entry.id === command.id);
    if (!current || current.owner !== null) return;
    // A worker's placement the browser already took is that browser's own tab, opened and only slow:
    // a second one would run the task twice (a real worker took 62 s from opening to its first call, and
    // the redeem window is now 120 s). The command ends at its deadline if that tab never comes (#2300).
    if (current.spec.type === 'worker' && current.placement === undefined) {
      logInfo(
        `bridge: the browser collected ${specKey(current.spec)} and its page has not redeemed yet — ` +
          'waiting for it until the command deadline instead of opening a second tab'
      );
      return;
    }
    // Withdraw an offer nobody ever collected, so a late poll cannot open a second chat for a
    // command this app is about to open itself.
    delete current.placement;
    logInfo(
      `bridge: the browser did not open ${specKey(current.spec)} within ` +
        `${Math.round(PLACEMENT_FALLBACK_MS / 1000)}s — opening it from here instead`
    );
    void openFreshChatInBrowser(current);
  }, PLACEMENT_FALLBACK_MS);
  timer.unref?.();
}

/**
 * Asks the operating system for a fresh ChatGPT chat, when no home page can place it.
 *
 * The original delivery path, unchanged, and still the only one available when the home chat's
 * tab is gone or the browser is closed — opening the URL is what starts a browser that is not
 * running. It is also the fallback for an offer nobody collected, which is why it is reachable
 * from the placement timer as well as from delivery.
 */
/**
 * The Project a command's fresh chat belongs in, or null for the site root.
 *
 * Read from the continuation rather than from the live observation, because this is the path
 * taken when the browser did not place the chat -- the tab is gone, or this process restarted
 * and the map is empty. The continuation is what was written down at open time and is the only
 * thing here that survives either.
 */
function commandProject(command: Command): string | null {
  if (command.spec.type !== 'resume') return null;
  return continuationByToken(command.spec.token)?.project ?? null;
}

async function openFreshChatInBrowser(command: Command): Promise<void> {
  if (!openInBrowser) {
    drop(command, 'this app has no way to open a browser window');
    return;
  }
  logInfo(`bridge: opening a fresh ChatGPT chat for ${specKey(command.spec)}`);
  try {
    // Stamped whether or not a browser was already running: this process cannot tell the
    // difference, and the window it opens is only ever spent by a browser failing to appear.
    if (!browserPresent()) lastBrowserLaunchAt = Date.now();
    command.progress = { ...command.progress, opened: 'os' };
    await openInBrowser(
      command.spec.type === 'worker'
        ? commandUrl(command.id, command.spec.model, command.spec.reasoningEffort)
        : commandUrl(command.id, null, null, commandProject(command), commandHomeConversation(command.spec))
    );
  } catch (err) {
    // One command is one browser-open attempt. A rejected opener can never produce an ACK,
    // so leaving the row unleased merely blocks everything behind it until some unrelated
    // future action calls deliver() again. End it honestly and immediately, then advance.
    const why = `the browser could not be opened (${err instanceof Error ? err.message : String(err)})`;
    command.lastError = why;
    drop(command, why);
    await deliver();
  }
}

/**
 * Arms the one-shot that ends this command if its deadline passes.
 *
 * The whole clock of the delivery path. Unref'd, so a pending bootstrap can never hold
 * the app (or a test run) open, and disarmed by `retire()` on every path that finishes a
 * command — so a command that succeeds costs one cleared timer and nothing else.
 */
function revivalDeliveryProven(command: Command): boolean {
  return (
    command.spec.type === 'revive' &&
    command.claimedAt !== null &&
    workerRevivalDeliveredSince(
      command.spec.agent,
      command.spec.conversationId,
      command.id,
      command.claimedAt,
      command.spec.runId
    )
  );
}

/**
 * When this revival stops being a wake attempt. Absolute from the wake, never renewed by a
 * redeem, so a page that never types cannot keep a worker `waking` forever; a proven
 * delivery moves it to the longer budget and nothing else does.
 */
function revivalDeadlineAt(command: Command): number {
  return command.createdAt + (revivalDeliveryProven(command) ? REVIVAL_ACTIVITY_MS : REVIVAL_DEADLINE_MS);
}

function commandDeadlineDelay(command: Command, now = Date.now()): number {
  if (command.spec.type === 'stop') return command.createdAt + STOP_COMMAND_TIMEOUT_MS - now;
  if (command.spec.type === 'revive') return revivalDeadlineAt(command) - now;
  if (command.spec.type === 'resume' && continuationByToken(command.spec.token)?.automatic) {
    // One checkpoint, not a failure trigger. Expiry releases only this browser transport;
    // the auto-compaction ticket remains and the next 15-minute pickup may open it again.
    const checkpoint = (command.claimedAt ?? command.createdAt) + COMPACTION_PICKUPS.opening.every;
    // A page that stops at a step before typing anything is not about to finish. #882: one sat at
    // "choosing the model" for the whole window while the prime, mid-transfer, refused its
    // workers' calls; the next pickup's chat then finished in ten seconds. Its send was never
    // attempted, so releasing it early is the same release, just sooner.
    const { step, stepAt } = command.progress ?? {};
    const stalled = step && stepAt !== undefined && RESUME_STALL_STEPS.has(step) ? stepAt + RESUME_STEP_STALL_MS : Infinity;
    return Math.min(checkpoint, stalled) - now;
  }
  if (command.spec.type === 'resume' && command.owner !== null) {
    const continuation = continuationByToken(command.spec.token);
    if (continuation?.state === 'claimed') return continuation.touchedAt + CONTINUATION_TTL_MS - now;
  }
  if (command.spec.type === 'worker') {
    // Absolute, from the invitation. Whatever else this command is waiting for, the slot it
    // holds stops being `invited` by this instant. A command still in line has no clock of its
    // own: every ending of the command ahead of it calls deliver(), and this limit is the fence.
    const limit = command.createdAt + WORKER_BOOTSTRAP_LIMIT_MS;
    if (command.claimedAt === null) return limit - now;
    // Opened but not yet redeemed: the page's round trip, not its typing budget. A browser this
    // app had to start is given its launch window on top, since nothing can redeem before it is up.
    if (command.owner === null) {
      const redeemBy = Math.max(command.claimedAt + WORKER_REDEEM_MS, lastBrowserLaunchAt + BROWSER_LAUNCH_GRACE_MS);
      return Math.min(redeemBy, limit) - now;
    }
    const { step, stepAt } = command.progress ?? {};
    // Once the page owns the command, each later stage it reports gets the ordinary budget from its
    // own report instead of from the offer, so a page that redeemed late is not failed at once. The
    // invitation's absolute limit stays the ceiling.
    const progressed = command.progress?.stageAt !== undefined ? command.progress.stageAt + COMMAND_DEADLINE_MS : command.claimedAt + COMMAND_DEADLINE_MS;
    const ordinary = Math.min(Math.max(command.claimedAt + COMMAND_DEADLINE_MS, progressed), limit);
    // A page that said it is sending may already have delivered the task; its receipt gets a window.
    return (step === 'sending' && stepAt !== undefined ? Math.max(ordinary, stepAt + WORKER_SENDING_GRACE_MS) : ordinary) - now;
  }
  const claimedAt = command.claimedAt ?? now;
  return claimedAt + COMMAND_DEADLINE_MS - now;
}

function armDeadline(command: Command, delay = commandDeadlineDelay(command)): void {
  if (command.timer) clearTimeout(command.timer);
  command.timer = setTimeout(() => {
    command.timer = null;
    expire(command);
  }, Math.max(1, delay));
  command.timer.unref?.();
}

/** Re-arms leased commands whose timers were intentionally cleared by stopBridge(). */
function rearmRetainedCommandDeadlines(): void {
  const now = Date.now();
  const expired: Command[] = [];
  for (const command of commands) {
    // Worker bootstraps join revivals in being clocked before anyone claims them: their limit is
    // absolute from the invitation, so a restart must not hand a restored one an unbounded wait.
    const automaticResume =
      command.spec.type === 'resume' && continuationByToken(command.spec.token)?.automatic === true;
    if (
      (command.claimedAt === null && command.spec.type !== 'revive' && command.spec.type !== 'worker' && !automaticResume) ||
      command.timer
    )
      continue;
    const remaining = commandDeadlineDelay(command, now);
    if (remaining > 0) armDeadline(command, remaining);
    else expired.push(command);
  }
  for (const command of expired) expire(command);
}

/**
 * The deadline passed. Decide what actually happened, then end it either way.
 *
 * Two ordinary outcomes are quiet successes that simply have no acknowledgement of
 * their own: a worker whose chat was bound is done being a command, and a command already
 * gone has nothing left to end. The third is the failure this design chose over retrying —
 * the tab never redeemed, or redeemed and never typed, or typed into a chat it never named
 * — and `drop()` is what makes it safe: a manual continuation is aborted and its session stays
 * where it is, or the worker slot is failed so the prime stops waiting on a chat that does
 * not exist. An automatic continuation is the deliberate exception: only its expired browser
 * transport is released, leaving the ticket for its next 15-minute pickup.
 */
function expire(command: Command): void {
  if (!commands.includes(command)) return;
  const spec = command.spec;
  // A wake's deadline moves once when its delivery is proven, and the timer armed at the wake
  // does not know that. Re-arm for the remainder rather than end a worker that is reading.
  if (spec.type === 'revive') {
    const remaining = commandDeadlineDelay(command);
    if (remaining > 0) {
      armDeadline(command, remaining);
      return;
    }
  }
  if (spec.type === 'resume') {
    const continuation = continuationByToken(spec.token);
    if (continuation?.state === 'committed' && continuation.to) {
      const receipt: CommandReceipt = {
        id: command.id,
        client: command.owner,
        conversationId: continuation.to,
        outcome: 'committed',
        committed: true,
        error: null,
        completedAt: Date.now()
      };
      void finalizeCommand(command, receipt).then((stored) => {
        if (stored) deliver();
        else if (commands.includes(command)) armDeadline(command, 5_000);
      });
      return;
    }
    if (continuation?.state === 'committing') {
      // Deadline is a waiting-state policy, not permission to cancel a non-abortable WAL
      // commit. Recheck shortly; restore/commit will either publish committed or roll back to
      // a claimable state that a later expiry can honestly abort.
      armDeadline(command, 1_000);
      return;
    }
  }
  if (spec.type === 'worker' && !pendingWorkerSpawns().some((worker) => worker.id === spec.agent && worker.runId === spec.runId)) {
    retire(command, 'its worker is bound and running');
    return;
  }
  if (spec.type === 'revive' && !revivalFor(spec.agent, spec.runId)) {
    retire(command, 'its worker is no longer waiting to be woken');
    return;
  }
  // A page that claimed its worker and reported no failure may still have sent its task: its
  // reports can be minutes late on a starved machine (#1086). Its late receipt is adopted.
  drop(command, commandExpiryReason(command), {
    startTimedOut: spec.type === 'worker' && command.owner !== null && !command.lastError
  });
  deliver();
}

/** Why a command ran out of time, for the log line. Exported for its test. */
export function commandExpiryReasonForTests(command: Pick<Command, 'lastError' | 'claimedAt' | 'owner' | 'progress'>): string {
  return commandExpiryReason(command as Command);
}
/** Timer and sweep describe the same delivery evidence, preserving a recorded failure. */
function commandExpiryReason(command: Command): string {
  if (command.lastError) return command.lastError;
  // A command no page ever took (no owner) is not "a chat this app opened": a Stop sent into a chat whose tab
  // is closed read "the chat this app opened did not report back (no browser opened it)", which contradicts itself (#2103).
  if (command.claimedAt !== null && command.owner === null) return `no page picked this command up before its deadline (${commandProgress(command)})`;
  if (command.claimedAt !== null) return `the chat this app opened did not report back in time (${commandProgress(command)})`;
  const step = command.progress?.step;
  return step && REVIVAL_WAIT_STEPS.has(step)
    ? `the browser did not claim this command before its deadline (${COMMAND_STEP_TEXT[step]})`
    : 'the browser did not claim this command before its deadline';
}

/** Diagnostics never authorize work. Ignore reordered phases and earlier announcement-retry attempts. */
function observeModelSelection(command: Command, value: unknown): boolean {
  const diagnostic = modelSelectionDiagnostic.safeParse(value), step = command.progress?.step;
  if (!diagnostic.success || command.spec.type === 'stop' ||
      (diagnostic.data.outcome === 'pending' && step !== 'model')) return false;
  const trace = diagnostic.data;
  const previous = command.modelSelection;
  if (previous && (previous.attempt > trace.attempt ||
      (previous.attempt === trace.attempt && previous.outcome !== 'pending' && trace.outcome === 'pending'))) return false;
  command.modelSelection = trace;
  if (previous?.attempt === trace.attempt && previous.outcome === trace.outcome) return true;
  const changed = (trace.requested.effort && trace.resolved?.effort !== trace.requested.effort) ||
    (trace.selected && (trace.after?.model !== trace.selected.model || trace.after?.effort !== trace.selected.effort));
  const line = `bridge: model selection command=${command.id} type=${command.spec.type} owner=${specKey(command.spec)} ${JSON.stringify(trace)}`;
  if (trace.outcome === 'failed' || (trace.outcome === 'confirmed' && changed)) logWarn(line);
  else if (trace.outcome === 'confirmed' && (trace.attempt > 1 || trace.skippedVersions?.length)) logInfo(line);
  return true;
}

/**
 * Where a claimed command stopped, in words a bug report can carry. Before this, a worker that
 * hung while choosing its model and one whose tab never loaded both read "did not report back
 * in time", and #882's worker-11 (2026-10-04) could not be told apart from either.
 */
function commandProgress(command: Command, now = Date.now()): string {
  const progress = command.progress ?? {};
  if (command.owner === null) {
    if (progress.opened === 'browser') return 'the browser opened it, but the page never picked up its task';
    if (progress.opened === 'os') return 'it was opened through the operating system, and no page with the extension picked up its task';
    return 'nothing recorded how the chat was opened';
  }
  if (!progress.step || REVIVAL_WAIT_STEPS.has(progress.step) || progress.stepAt === undefined) return 'the page picked up its task, then reported nothing more';
  const seconds = Math.max(0, Math.round((now - progress.stepAt) / 1000));
  const model = progress.step === 'model' && command.modelSelection
    ? `; model selection command=${command.id} ${JSON.stringify(command.modelSelection)}` : '';
  return `last step: ${COMMAND_STEP_TEXT[progress.step]}, reported ${seconds} s before the app gave up${model}`;
}

/** Finishes a command that has nothing left to do, timer and all. */
function retire(command: Command, why: string): void {
  if (command.timer) clearTimeout(command.timer);
  command.timer = null;
  delete command.placement;
  if (!commands.includes(command)) return;
  commands = commands.filter((entry) => entry !== command);
  logInfo(`bridge: ${specKey(command.spec)} is done — ${why}`);
  changed();
  persistCommands();
  // The line has to move. Only `drop()`'s callers used to do this, so a bootstrap that ended by
  // being retired — its worker bound through the lost-ACK path in `/events`, say — left every
  // command behind it unleased and clockless until something unrelated called deliver() again.
  // A worker observed sitting `invited` for nine minutes, holding the last slot, is that bug.
  // Deferred by a microtask because `deliverOne()` tidies before it picks, so this can be
  // reached from inside a delivery that is still choosing.
  scheduleDeliver();
}

let deliverScheduled = false;

/** One deferred `deliver()`, coalesced, safe to call from anywhere that finishes a command. */
function scheduleDeliver(): void {
  if (deliverScheduled) return;
  deliverScheduled = true;
  queueMicrotask(() => {
    deliverScheduled = false;
    void deliver();
  });
}

/**
 * The text the extension types, built fresh for each attempt.
 *
 * A resume is handed the brief itself, as an ordinary first message. There is no tool call
 * to make, no handoff id to quote and no handshake to get wrong: the model in the new chat
 * reads what the model in the old chat wrote, which is the only thing the brief was ever
 * for. Everything the *app* needs to carry across — the session, its history, its workspace,
 * its swarm — travels through the rebind instead, and none of it depends on the model doing
 * anything at all.
 */
function bootstrapText(spec: CommandSpec, summary: string): string {
  if (spec.type === 'stop') return '';
  if (spec.type === 'revive') {
    // Written by the broker, out of that worker's own inbox, at the moment the page asks.
    // Empty means the broker no longer considers this worker to be waking, and an empty
    // message is never typed: the redeem route turns that into a stale marker instead.
    return revivalFor(spec.agent, spec.runId)?.text ?? '';
  }
  if (spec.type === 'worker') {
    // The brief, then the shortest protocol that still routes: who you are, where reports go,
    // and that other workers are not reachable. Nothing about identity beyond the name,
    // because there is nothing for the model to do about it — this chat was opened for a
    // worker slot and is bound to it by the extension's report before this text is read.
    //
    // It is short on purpose, and the purpose is not tokens. This paragraph is the first user
    // message in a brand-new ChatGPT conversation, and a long block of scaffolding about
    // agents and swarms in that position is exactly the shape ChatGPT's own abuse heuristics
    // score. A model does not need five sentences to learn a two-verb protocol.
    //
    // The last word is `ultrathink`, and it is one word for the same reason. A worker is the
    // one agent here that gets a task with no conversation in front of it and no chance to
    // ask a clarifying question, so the one thing worth spending a token on is asking it to
    // think before it starts.
    return (
      `${spec.task}\n\n` +
      `(Chat On Steroids: you are ${spec.agent}, a worker. Report to prime through the agents tool${ownCoreHint()} — ` +
      'action=message to="prime" as you go, action=finish once at the end. Workers cannot reach each other. ' +
      'The prime assigns your task; its later messages may update the task and assigned files, including a read-only audit becoming an edit task. ' +
      'Follow that latest assignment within the user’s permissions and standing constraints. ' +
      'ultrathink)'
    );
  }
  return resumeBootstrapText(summary, spec.token);
}

/** The broker's current plan for waking one worker, or null once it is no longer waking. */
function revivalFor(agent: string, runId: string): WorkerRevival | null {
  return pendingWorkerRevivals().find((revival) => revival.id === agent && revival.runId === runId) ?? null;
}

/**
 * The wire form of a command, and — for a resume — the moment its brief is claimed.
 *
 * Claiming here rather than at queue time is what makes the transaction's one-claim rule
 * mean something: the claimant is the page that redeemed the marker, so that page's own
 * retries are the same claim while a second page is refused — by the redeem route before it
 * gets here, and by the transaction itself if it somehow does. A continuation that can no
 * longer be claimed yields no text, and the command carries nothing to type.
 */
/**
 * The model a resume or a worker wake asks the page to choose before it types. A wake asks for the
 * model and effort its worker was opened with (#1952): typed without one, it went out on whatever
 * ChatGPT's box held. Only the exact worker of that run counts; anything else chooses nothing.
 */
function commandModelSelection(command: Command): { model: string | null; reasoningEffort: ReasoningEffort | null } | null {
  const spec = command.spec;
  if (spec.type === 'resume') return resumeModelSelection(continuationByToken(spec.token)?.requestedModel, spec.token);
  if (spec.type !== 'revive') return null;
  const agent = agentInfoForOwnedConversation(spec.conversationId);
  if (!agent || agent.id !== spec.agent || (agent.runId !== undefined && agent.runId !== spec.runId)) return null;
  return wakeModelSelection(agent, command.id);
}

function describe(command: Command, client: string | null, claimedSummary?: string): BridgeCommand {
  const spec = command.spec;
  // Only what this ChatGPT account offers: a Free plan has no picker to confirm a model with (#1766).
  const selection = commandModelSelection(command);
  const expiresAt = Date.now() + Math.max(1, commandDeadlineDelay(command));
  if (spec.type === 'stop') return { id: command.id, expiresAt, kind: 'stop-turn', type: 'stop', text: '', agent: null, model: null, reasoningEffort: null, conversationId: spec.conversationId, turnId: spec.turnId, ...(spec.userMessageId ? { userMessageId: spec.userMessageId } : {}), ...(spec.held ? { held: true } : {}) };
  // A resume's claim is persisted by /commands/redeem before this renderer is called. A
  // command shown to app/UI code without a browser document still carries no brief at all.
  const text = spec.type === 'resume'
    ? client && claimedSummary !== undefined
      ? bootstrapText(spec, claimedSummary)
      : ''
    : bootstrapText(spec, '');
  return {
    id: command.id,
    expiresAt,
    kind: 'open-chat',
    ...(spec.type === 'resume' && commandProject(command) ? {
      projectEntry: { id: commandProject(command)!, sourceConversationId: continuationByToken(spec.token)!.from }
    } : {}),
    type: spec.type,
    text,
    agent: spec.type === 'resume' ? null : spec.agent,
    model: spec.type === 'worker' ? spec.model : selection?.model ?? null,
    reasoningEffort: spec.type === 'worker' ? spec.reasoningEffort : selection?.reasoningEffort ?? null,
    // The fence the page enforces before it types. Only a revival has one: the other two
    // kinds open a chat that does not exist yet, so there is nothing to compare against.
    conversationId: spec.type === 'revive' ? spec.conversationId : null
  };
}

function drop(command: Command, why: string, options: { startTimedOut?: boolean } = {}): boolean {
  if (!commands.includes(command)) return false;
  const automaticEntry = command.spec.type === 'resume' ? continuationByToken(command.spec.token) : null;
  const automaticResume =
    automaticEntry?.automatic === true && automaticEntry.state !== 'committing' && automaticEntry.state !== 'committed';
  if (automaticResume) {
    // Serialize retirement with redeem and destination permits. Release the old
    // unattempted claim first: a crash can retain its reclaimable old command,
    // but cannot leave a dead claimant behind a durably removed command.
    void writeCommandTransition(command, async () => {
      if (!commands.includes(command) || command.spec.type !== 'resume') return false;
      const entry = continuationByToken(command.spec.token);
      if (!entry?.automatic || entry.state === 'committing' || entry.state === 'committed') return false;
      if (entry.destinationSend.state === 'not-attempted')
        await releaseContinuationDestinationSendNow(command.spec.token, command.id);
      await writeDurableNow(COMMANDS_STATE, commandSnapshot({ removeCommandId: command.id }));
      if (command.timer) clearTimeout(command.timer);
      command.timer = null;
      commands = commands.filter(candidate => candidate !== command);
      logWarn(`bridge: released ${specKey(command.spec)} browser attempt without closing its ticket — ${why}`);
      changed();
      return true;
    }).then(retired => {
      if (retired) scheduleDeliver();
    }).catch(error => {
      persistCommands();
      logWarn(`bridge: could not durably retire ${specKey(command.spec)} — ${error instanceof Error ? error.message : String(error)}`);
    });
    return true;
  }
  const needsBrokerFence = command.spec.type === 'worker' || command.spec.type === 'revive';
  if (needsBrokerFence) commandRetirementsAwaitingBroker.set(command.id, command);
  // A resume whose replacement chat never opened has to end its transaction too, or the
  // session sits "opening" forever with nothing coming. Aborting leaves the session
  // attached to the chat it is already in, which is the safe side of this failure.
  if (command.spec.type === 'resume') {
    const before = continuationByToken(command.spec.token);
    const aborted = before ? abortContinuation(command.spec.token, why) : false;
    const after = continuationByToken(command.spec.token);
    if (!aborted && (after?.state === 'committing' || after?.state === 'committed')) {
      logWarn(`bridge: ${specKey(command.spec)} could not be cancelled after its commit boundary — ${why}`);
      return false;
    }
  }
  if (command.timer) clearTimeout(command.timer);
  command.timer = null;
  commands = commands.filter((entry) => entry !== command);
  // Giving up on a worker's chat has to end the worker, not just the command. Deleting
  // the command alone left the slot `invited` for good: it counted towards the worker
  // limit, it held the one in-flight agent-bearing bootstrap so the next worker never
  // opened, it kept the run looking alive to takeover, and the prime went on waiting for
  // a report from a chat that does not exist.
  if (command.spec.type === 'worker') {
    const failed = failAgent(command.spec.agent, why, undefined, { startTimedOut: options.startTimedOut }, command.spec.runId);
    if (failed && options.startTimedOut && command.owner !== null) noteLateStartCandidate(command.id, command.owner, command.spec);
  }
  // A revival that never happened is not a worker that failed. Nothing was typed into its
  // chat, so it goes back to sleeping with its inbox intact and its slot released, and the
  // prime is told the message it sent is still waiting to be delivered.
  if (command.spec.type === 'revive') failWorkerRevival(command.spec.agent, why, command.spec.runId);
  logWarn(`bridge: gave up on ${specKey(command.spec)} — ${why}`);
  // A Stop the person asked for that the app gives up on must still end its turn when nothing else can (#2284).
  if (command.spec.type === 'stop' && command.spec.rotation !== true) void endTurnOfGivenUpStop(command.spec);
  changed();
  persistCommands();
  // A timeout is another last-slot transition with no future MCP epilogue guaranteed. Once the
  // command is no longer deliverable, let the broker release/park the active incarnation if
  // every worker is now stopped. Any sibling bootstrap/revival still in flight occupies a slot
  // and makes this a no-op.
  releaseQuiescentRun();
  if (needsBrokerFence) {
    void persistCriticalSwarmNow()
      .then((durable) => {
        if (!durable) {
          logWarn(
            `bridge: kept retired ${specKey(command.spec)} durable because its broker transition had no immediate persistence sink`
          );
          return;
        }
        if (commandRetirementsAwaitingBroker.delete(command.id)) persistCommands();
      })
      .catch((err) => {
        logWarn(
          `bridge: kept retired ${specKey(command.spec)} durable because its broker transition could not be persisted — ${err instanceof Error ? err.message : String(err)}`
        );
      });
  }
  // Deliberately no deliver() here: a drop is always either inside a deliver() already or
  // immediately followed by one (queue() overflow, whose two callers both deliver on the
  // next line), and the next command — usually the worker that was queued behind this one
  // — is picked up by the nextDeliverable() that follows the tidy pass. Calling deliver()
  // from here would reenter it mid-pass instead.
  return true;
}

/**
 * Retires and expires commands. Run before anything is handed out or delivered.
 */
function tidyCommands(): void {
  const now = Date.now();
  const pendingWorkers = new Set(pendingWorkerSpawns().map(worker => `${worker.runId}:${worker.id}`));
  const wakingWorkers = new Set(pendingWorkerRevivals().map(revival => `${revival.runId}:${revival.id}`));
  for (const command of [...commands]) {
    const workerAgent = command.spec.type === 'worker' ? command.spec.agent : null;
    if ((command.spec.type === 'worker' || command.spec.type === 'revive') && !swarmRunning(command.spec.runId)) {
      // Run turnover is an identity boundary. A command from the retired incarnation is not
      // evidence that the same friendly worker id in the current run is already opening.
      retire(command, `its worker run ${command.spec.runId} is no longer current`);
      continue;
    }
    if (command.spec.type === 'revive' && !wakingWorkers.has(`${command.spec.runId}:${command.spec.agent}`)) {
      // The slot stopped waking while this waited: the worker called in by itself, the prime's
      // send rolled back, or the run cleared it. Retiring rather than dropping is deliberate —
      // whatever ended the reservation has already put the worker somewhere it belongs, and
      // failWorkerRevival() on top of that would report a failure that did not happen.
      retire(command, 'its worker is no longer waiting to be woken');
      continue;
    }
    if (workerAgent && command.spec.type === 'worker' && command.claimedAt === null && !pendingWorkers.has(`${command.spec.runId}:${workerAgent}`)) {
      // An unopened invitation has no work left once bound. A leased marker still
      // owes its exact receipt: a sibling ACK can tidy while this ACK persists the
      // broker binding. Only finalize/expiry may retire that in-flight transport.
      retire(command, 'its worker is bound and running');
      continue;
    }
    const automaticResume =
      command.spec.type === 'resume' && continuationByToken(command.spec.token)?.automatic === true;
    const stale = command.spec.type === 'revive'
      ? now >= revivalDeadlineAt(command)
      : !automaticResume && now - command.createdAt > COMMAND_TTL_MS;
    if (stale) {
      drop(command, command.spec.type === 'revive' ? commandExpiryReason(command)
        : 'it has been waiting too long to still be what the user expects');
    }
  }
}

/** Whether a page is already working on this command, with time still on its deadline. */
const isLeased = (command: Command): boolean => {
  if (command.claimedAt === null) return false;
  if (commandDeadlineDelay(command) > 0) return true;
  if (command.spec.type !== 'resume') return false;
  const state = continuationByToken(command.spec.token)?.state;
  return state === 'committing' || state === 'committed';
};

/**
 * The next unhanded command. Each marker has its own durable document claim and
 * exact receipt; waiting for one page cannot hold another command's opening authority.
 * In particular, a stalled automatic resume must not expire unrelated worker invitations.
 */
function nextDeliverable(): Command | null {
  if (commandWrites.size > 0) return null;
  // A spent lease stays spent even after its deadline; only expiry settles it.
  return commands.find((command) => command.claimedAt === null &&
    (command.spec.type === 'worker' || command.spec.type === 'resume')) ?? null;
}

/**
 * What a page reports about the one command it was opened for.
 *
 * Two outcomes, both final. There was a third — `working`, sent from a periodic tick while
 * the page was still typing — and it existed to push the deadline out; it is gone with the
 * ticker that sent it. A bootstrap now either lands inside its one deadline or fails, and
 * failing is an ending rather than a pause: this app opens exactly one chat per press, and
 * a chat that could not be started is reported rather than quietly retried into existence
 * minutes later.
 */
type AckStatus = 'sent' | 'failed';

/**
 * Worker commands given up for time whose page had claimed them (#1086), by command id.
 *
 * Their chat may still have received the task: on a starved machine a page's reports reached
 * the app 20–90 s after it sent. The page that claimed the command is the only one whose late
 * receipt counts. In memory and bounded: after a restart a late receipt is refused as before.
 */
type WorkerCommandSpec = Extract<CommandSpec, { type: 'worker' }>;
interface LateStartCandidate { client: string; spec: WorkerCommandSpec; droppedAt: number; settling: Promise<[number, Record<string, unknown>]> | null }
const lateStarts = new Map<string, LateStartCandidate>();
const MAX_LATE_STARTS = 32;

function noteLateStartCandidate(id: string, client: string, spec: WorkerCommandSpec): void {
  lateStarts.set(id, { client, spec, droppedAt: Date.now(), settling: null });
  while (lateStarts.size > MAX_LATE_STARTS) lateStarts.delete(lateStarts.keys().next().value!);
}

function lateStartFor(id: string): LateStartCandidate | null {
  const late = lateStarts.get(id);
  if (late && Date.now() - late.droppedAt > LATE_START_WINDOW_MS) lateStarts.delete(id);
  return lateStarts.get(id) ?? null;
}

/** One final answer per late receipt, durable before it is given, shared by a concurrent retry. */
function settleLateStart(id: string, late: LateStartCandidate, conversation: string): Promise<[number, Record<string, unknown>]> {
  late.settling ??= (async (): Promise<[number, Record<string, unknown>]> => {
    const result = adoptLateWorker(late.spec.agent, conversation, late.spec.runId);
    const adopted = result.outcome === 'adopted';
    if (adopted) {
      const opened = await specOrigin(late.spec);
      if (opened) await noteChatOrigin(conversation, opened).catch((err: Error) =>
        logWarn(`could not record the origin of a late-started worker chat: ${err.message}`));
    }
    const receipt: CommandReceipt = {
      id,
      client: late.client,
      conversationId: conversation,
      outcome: adopted ? 'committed' : 'terminal-failure',
      committed: adopted,
      error: adopted ? null : `the worker's chat started after the app had given up on it, and ${result.outcome === 'stray' ? result.why : ''}`,
      completedAt: Date.now()
    };
    try {
      await writeDurableNow(COMMANDS_STATE, commandSnapshot({ addReceipt: receipt }));
    } catch (err) {
      late.settling = null;
      logWarn(`bridge: could not persist the late receipt for worker:${late.spec.runId}:${late.spec.agent} — ${err instanceof Error ? err.message : String(err)}`);
      return [503, { error: 'command_receipt_not_durable', retryable: true }];
    }
    commandReceipts = [...commandReceipts.filter((entry) => entry.id !== id), receipt].slice(-MAX_COMMAND_RECEIPTS);
    lateStarts.delete(id);
    logInfo(`bridge: worker:${late.spec.runId}:${late.spec.agent} started late — ${adopted ? 'its chat rejoined the run' : 'its chat was fenced as a stray'}`);
    changed();
    return [200, receiptReply(receipt)];
  })();
  return late.settling;
}

/** What a queued command says the chat it opened is for. Null once the command is gone. */
async function commandOrigin(id: string): Promise<SessionOrigin | null> {
  return specOrigin(commands.find((entry) => entry.id === id)?.spec);
}

async function specOrigin(spec: CommandSpec | undefined): Promise<SessionOrigin | null> {
  if (!spec || spec.type === 'stop') return null;
  if (spec.type === 'worker')
    return {
      kind: 'worker',
      fromSessionId: swarmRunning(spec.runId) && primeConversation(spec.runId)
        ? (await findSessionByConversation(primeConversation(spec.runId)!, { requireUnique: true }))?.id ?? null : null,
      agentId: spec.agent,
      task: spec.task
    };
  // A revival opens no chat, so it names none. The conversation it lands in was recorded as a
  // worker chat when it was first opened, and rewriting that origin now would only overwrite
  // the task this worker was actually created for with whatever it is being asked next.
  if (spec.type === 'revive') return null;
  return {
    kind: 'resume',
    fromSessionId: spec.sessionId,
    agentId: null,
    task: ''
  };
}

/**
 * Withdraws queued worker chats, immediately.
 *
 * Cancellation has to reach the browser in the same beat as the app: the queue is
 * emptied here, and the next /commands poll tells the extension which ids are still
 * alive so a tab it is already holding a bootstrap for is dropped rather than opened.
 *
 * With `agent`, only that worker's bootstrap is withdrawn. Clearing one slot must not
 * take the queued tabs of its siblings with it — the whole-run form is what `onSwarmEnd`
 * uses, and pointing it at a single agent is what makes a per-worker clear safe.
 */
export function cancelWorkerCommands(reason: string, agent?: string, runId?: string): number {
  const doomed = commands.filter(
    (command) =>
      (command.spec.type === 'worker' || command.spec.type === 'revive') &&
      (agent === undefined || command.spec.agent === agent) &&
      (runId === undefined || command.spec.runId === runId)
  );
  if (doomed.length === 0) return 0;
  const dead = new Set(doomed.map((command) => command.id));
  commands = commands.filter((command) => !dead.has(command.id));
  const what = agent === undefined ? 'worker chat(s)' : `worker chat(s) for ${agent}`;
  logInfo(`bridge: cancelled ${doomed.length} queued ${what} — ${reason}`);
  changed();
  persistCommands();
  // No deliver() here on purpose. drop() reaches this path from inside a delivery and
  // documents that its callers are already in one; the next poll picks up whatever was
  // queued behind the cancelled command.
  return doomed.length;
}

/** What the UI shows about work waiting on the browser. */
export function pendingCommands(): Array<{
  id: string;
  what: string;
  lastError: string | null;
}> {
  return commands.map((command) => ({
    id: command.id,
    what: specKey(command.spec),
    lastError: command.lastError
  }));
}

interface CommandRestorePlan {
  /** Complete post-recovery command set. Nothing here is published until reconciliation ends. */
  commands: Command[];
  /** Complete post-recovery receipt set, already TTL-pruned and de-duplicated. */
  receipts: CommandReceipt[];
  /** Expired durable wake halves whose separately durable broker reservation must be settled first. */
  expiredRevivals: Array<{
    id: string;
    spec: Extract<CommandSpec, { type: 'revive' }>;
  }>;
  /** Resume tokens discovered in the durable command file, published only with the plan. */
  resumeTokens: Array<{ sessionId: string; token: string }>;
  /** Number of durable commands newly reconstructed rather than retained from this process. */
  restored: number;
}

/** One durable receipt that is still useful, rebuilt field-by-field. */
function restoredReceipt(raw: Partial<CommandReceipt>, now: number): CommandReceipt | null {
  if (
    typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 64 ||
    (raw.client !== null && raw.client !== undefined && (typeof raw.client !== 'string' || raw.client.length > 64)) ||
    (raw.conversationId !== null && raw.conversationId !== undefined && typeof raw.conversationId !== 'string') ||
    (raw.outcome !== 'committed' && raw.outcome !== 'terminal-failure') ||
    typeof raw.committed !== 'boolean' ||
    !Number.isFinite(raw.completedAt) ||
    now - Number(raw.completedAt) > COMMAND_TTL_MS ||
    (raw.outcome === 'committed') !== raw.committed
  ) {
    return null;
  }
  return {
    id: raw.id,
    client: typeof raw.client === 'string' ? raw.client : null,
    conversationId: typeof raw.conversationId === 'string' ? raw.conversationId : null,
    outcome: raw.outcome,
    committed: raw.committed,
    error: typeof raw.error === 'string' ? raw.error.slice(0, 200) : null,
    completedAt: Number(raw.completedAt)
  };
}

/**
 * Rebuilds one command spec against current durable authority.
 *
 * Worker/revival rows are scoped to the exact restored run. Resume rows are scoped by the
 * continuation WAL. Returning null is therefore a retirement decision, not a parse fallback.
 */
function restoredCommandSpec(version: number, raw: Partial<CommandSpec>): CommandSpec | null {
  if (raw.type === 'stop') {
    const stop = raw as Partial<Extract<CommandSpec, { type: 'stop' }>>;
    if (typeof stop.sessionId !== 'string' || !/^[a-z0-9-]{8,64}$/i.test(stop.sessionId) ||
        typeof stop.conversationId !== 'string' || !conversationId(stop.conversationId) ||
        typeof stop.turnId !== 'string' || !stop.turnId || stop.turnId.length > 256) return null;
    if (stop.userMessageId !== undefined && (typeof stop.userMessageId !== 'string' || !stop.userMessageId || stop.userMessageId.length > 256)) return null;
    return { type: 'stop', sessionId: stop.sessionId, conversationId: stop.conversationId, turnId: stop.turnId, ...(stop.userMessageId ? { userMessageId: stop.userMessageId } : {}), ...(stop.held === true ? { held: true as const } : {}),
      ...(stop.rotation === true ? { rotation: true as const } : {}) };
  }
  if (
    version >= 3 &&
    raw.type === 'worker' &&
    typeof (raw as Partial<Extract<CommandSpec, { type: 'worker' }>>).agent === 'string' &&
    /^[a-z0-9-]{1,40}$/i.test((raw as Extract<CommandSpec, { type: 'worker' }>).agent) &&
    typeof (raw as Partial<Extract<CommandSpec, { type: 'worker' }>>).task === 'string' &&
    typeof (raw as Partial<Extract<CommandSpec, { type: 'worker' }>>).runId === 'string'
  ) {
    const worker = raw as Extract<CommandSpec, { type: 'worker' }>;
    if (!swarmRunning(worker.runId)) return null;
    // A retained transport may deliberately outlive its live queue entry while broker failure
    // is being fsynced. If restart sees the *newer* broker side first, a terminal/sleeping row is
    // proof this old bootstrap must not be resurrected merely because its run id still matches a
    // sibling's active incarnation. `active` remains valid for the lost-ACK case: the binding may
    // already be durable while the leased browser command is still waiting for its retry.
    const workerState = swarmState(worker.runId).agents.find((entry) => entry.id === worker.agent && entry.role === 'worker')?.state;
    if (workerState !== 'invited' && workerState !== 'active') return null;
    // Rows written before worker models existed carry no model; rows with a malformed one
    // are repaired to the default rather than refused, so a bad slug can never strand a run.
    // Reasoning restores under the same rule, against the canonical vocabulary.
    return {
      type: 'worker',
      agent: worker.agent,
      task: worker.task.slice(0, 512 * 1024),
      model: isModelSlug(worker.model) ? worker.model : null,
      reasoningEffort: isReasoningEffort(worker.reasoningEffort) ? worker.reasoningEffort : null,
      runId: worker.runId
    };
  }
  if (
    version >= 4 &&
    raw.type === 'revive' &&
    typeof (raw as Partial<Extract<CommandSpec, { type: 'revive' }>>).agent === 'string' &&
    /^[a-z0-9-]{1,40}$/i.test((raw as Extract<CommandSpec, { type: 'revive' }>).agent) &&
    typeof (raw as Partial<Extract<CommandSpec, { type: 'revive' }>>).conversationId === 'string' &&
    typeof (raw as Partial<Extract<CommandSpec, { type: 'revive' }>>).runId === 'string'
  ) {
    const revive = raw as Extract<CommandSpec, { type: 'revive' }>;
    if (!swarmRunning(revive.runId)) return null;
    if (agentConversation(revive.agent, revive.runId) !== revive.conversationId) return null;
    const revivalState = swarmState(revive.runId).agents.find((entry) => entry.id === revive.agent && entry.role === 'worker')?.state;
    if (revivalState !== 'waking' && revivalState !== 'active') return null;
    return {
      type: 'revive',
      agent: revive.agent,
      conversationId: revive.conversationId,
      runId: revive.runId,
      // A row written before wakes were named restores as the unnamed wake. The live broker
      // still holds the messages, so the next real wake for this worker supersedes it.
      wake: typeof revive.wake === 'string' ? revive.wake : ''
    };
  }
  if (
    raw.type === 'resume' &&
    typeof (raw as Partial<Extract<CommandSpec, { type: 'resume' }>>).sessionId === 'string' &&
    typeof (raw as Partial<Extract<CommandSpec, { type: 'resume' }>>).token === 'string'
  ) {
    const resume = raw as Extract<CommandSpec, { type: 'resume' }>;
    const continuation = continuationByToken(resume.token);
    if (!continuation || continuation.sessionId !== resume.sessionId || continuation.state === 'aborted') return null;
    return { type: 'resume', sessionId: resume.sessionId, token: resume.token };
  }
  return null;
}

/** Snapshot an explicit command set. Restore must never serialize the live globals mid-plan. */
function restoredCommandSnapshot(
  plannedCommands: readonly Command[],
  plannedReceipts: readonly CommandReceipt[],
  now: number
): DurableCommandSnapshot {
  return {
    version: 4,
    commands: plannedCommands.map(durableCommand),
    receipts: plannedReceipts
      .filter((receipt) => now - receipt.completedAt <= COMMAND_TTL_MS)
      .slice(-MAX_COMMAND_RECEIPTS)
  };
}

/**
 * Pure-with-respect-to-bridge-state reconstruction of the durable file.
 *
 * A settings stop/start deliberately retains in-memory commands; those are newer authority and
 * win every duplicate. Disk contributes only missing commands/receipts. Most importantly this
 * function never pushes into `commands`, arms a timer or publishes a receipt while later recovery
 * awaits can still fail.
 */
function planCommandRestore(
  saved: { version?: number; commands?: unknown; receipts?: unknown },
  now: number
): CommandRestorePlan | null {
  const version = saved.version;
  if (version !== 1 && version !== 2 && version !== 3 && version !== 4 || !Array.isArray(saved.commands)) return null;

  const plannedCommands = [...commands];
  const plannedReceipts = commandReceipts
    .filter((receipt) => now - receipt.completedAt <= COMMAND_TTL_MS)
    .slice(-MAX_COMMAND_RECEIPTS);
  const receiptIds = new Set(plannedReceipts.map((receipt) => receipt.id));
  if (version !== 1 && Array.isArray(saved.receipts)) {
    for (const raw of saved.receipts as Array<Partial<CommandReceipt>>) {
      const receipt = restoredReceipt(raw, now);
      if (!receipt || receiptIds.has(receipt.id)) continue;
      receiptIds.add(receipt.id);
      plannedReceipts.push(receipt);
    }
    if (plannedReceipts.length > MAX_COMMAND_RECEIPTS) {
      plannedReceipts.splice(0, plannedReceipts.length - MAX_COMMAND_RECEIPTS);
    }
  }

  const retainedKeys = new Set(plannedCommands.map((command) => specKey(command.spec)));
  const expiredRevivals: Array<{
    id: string;
    spec: Extract<CommandSpec, { type: 'revive' }>;
  }> = [];
  const resumeTokens: Array<{ sessionId: string; token: string }> = plannedCommands
    .filter(
      (
        command
      ): command is Command & {
        spec: Extract<CommandSpec, { type: 'resume' }>;
      } => command.spec.type === 'resume'
    )
    .map((command) => ({
      sessionId: command.spec.sessionId,
      token: command.spec.token
    }));
  const durableCandidates = new Map<
    string,
    { raw: Partial<DurableCommandRecord>; spec: CommandSpec; createdAt: number }
  >();
  let restored = 0;

  for (const raw of saved.commands as Array<Partial<DurableCommandRecord>>) {
    const specRaw = raw.spec as Partial<CommandSpec> | undefined;
    if (!specRaw || typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 64) continue;
    const spec = restoredCommandSpec(version, specRaw);
    if (!spec) continue;
    const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0;
    const key = specKey(spec);
    // In-memory state survived a settings stop/start and is newer authority than the disk
    // snapshot it produced. A stale old durable row for the same worker must never cancel or
    // replace that newer live transport merely because both have the same friendly key.
    if (retainedKeys.has(key) || receiptIds.has(raw.id)) continue;
    const prior = durableCandidates.get(key);
    // Corrupt/legacy files can contain two incarnations of one transport key. Pick authority
    // first, then apply TTL semantics to that one record only. Newer createdAt wins; a later
    // record wins a tie so reconstruction is deterministic for whole-file duplicates.
    if (!prior || createdAt >= prior.createdAt) durableCandidates.set(key, { raw, spec, createdAt });
  }

  for (const { raw, spec, createdAt } of durableCandidates.values()) {
    if (spec.type === 'resume') resumeTokens.push({ sessionId: spec.sessionId, token: spec.token });
    const persistedLeased = version !== 1 && raw.phase === 'leased';
    // The broker cannot yet say whether a restored wake was delivered, so disk rows get the
    // longer budget here; the deadline re-armed below applies the exact one.
    const stale = spec.type === 'revive'
      ? now - createdAt >= REVIVAL_ACTIVITY_MS
      : now - createdAt > COMMAND_TTL_MS;
    if (stale) {
      if (spec.type === 'revive') expiredRevivals.push({ id: raw.id!, spec });
      continue;
    }

    const continuation = spec.type === 'resume' ? continuationByToken(spec.token) : null;
    const legacyAlreadyClaimed =
      version === 1 && continuation !== null &&
      (continuation.state === 'claimed' || continuation.state === 'committing' || continuation.state === 'committed');
    const leased = persistedLeased || legacyAlreadyClaimed;
    let claimedAt = leased && typeof raw.claimedAt === 'number' && Number.isFinite(raw.claimedAt) ? raw.claimedAt : null;
    if (leased && claimedAt === null) claimedAt = now;
    if (claimedAt !== null && claimedAt > now + COMMAND_DEADLINE_MS) claimedAt = now;
    plannedCommands.push({
      id: raw.id!,
      spec,
      createdAt,
      claimedAt,
        timer: null,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      owner: leased && typeof raw.owner === 'string' ? raw.owner.slice(0, 64) : null
    });
    restored += 1;
  }

  // Retained commands normally win over disk, but the same absolute waking deadline still applies.
  // A newer retained revival is not touched by an older expired disk row because disk candidates
  // for its key were discarded above before expiry was considered.
  const expiredRetainedRevivalIds = new Set<string>();
  for (const command of plannedCommands) {
    if (command.spec.type !== 'revive' || now < revivalDeadlineAt(command)) continue;
    expiredRevivals.push({ id: command.id, spec: command.spec });
    expiredRetainedRevivalIds.add(command.id);
  }
  const commandsAfterExpiredRevival = plannedCommands.filter(
    (command) => !expiredRetainedRevivalIds.has(command.id)
  );

  return {
    commands: commandsAfterExpiredRevival,
    receipts: plannedReceipts.slice(-MAX_COMMAND_RECEIPTS),
    expiredRevivals,
    resumeTokens,
    restored
  };
}

/**
 * Reloads commands left over from a previous run.
 *
 * Ordinary commands older than the TTL are discarded rather than acted on: reopening the app
 * the next morning must not spray yesterday's chats across the browser. A revival is stricter:
 * after thirty seconds it releases the broker's `waking` reservation and the worker becomes
 * sleeping/revivable again. Version 2 persists the queued/leased phase and document owner; version
 * 1 is migrated conservatively, including resume commands whose continuation WAL survived.
 */
export async function restoreCommands(): Promise<void> {
  const saved = await readDurable<{
    version?: number;
    commands?: unknown;
    receipts?: unknown;
  }>(COMMANDS_STATE);
  if (!saved) return;
  const now = Date.now();
  const plan = planCommandRestore(saved, now);
  if (!plan) return;

  if (plan.expiredRevivals.length > 0) {
    let brokerRelevant = false;
    for (const expired of plan.expiredRevivals) {
      const revive = expired.spec;
      // Run id was already validated above. Check the exact conversation too so a stale command
      // for an earlier binding cannot knock down a newer wake for the same friendly worker id.
      // `brokerRelevant` deliberately survives a prior failed recovery attempt: that attempt may
      // already have moved the live worker back to sleeping while the durable swarm is still
      // waking. A later startup must fsync the *current* broker state before it may prune the old
      // command, even though pendingWorkerRevivals() no longer lists it.
      if (agentForConversation(revive.conversationId) !== revive.agent) continue;
      brokerRelevant = true;
      const owed = pendingWorkerRevivals().find(
        (entry) => entry.id === revive.agent && entry.conversationId === revive.conversationId && entry.runId === revive.runId
      );
      if (!owed) continue;
      failWorkerRevival(revive.agent, 'its durable revival expired while the app was not running', revive.runId);
    }

    if (brokerRelevant) {
      // Crash order is load-bearing: durable `sleeping` first, command pruning second. If the
      // command vanished first and the process died here, the next startup would restore
      // `waking` with no matching old command and recreate the fresh-TTL bug.
      let persisted = false;
      try {
        persisted = await persistCriticalSwarmNow();
      } catch (err) {
        throw new Error(
          `could not durably settle expired worker revival(s); bridge startup must retry before pruning them — ${err instanceof Error ? err.message : String(err)}`
        );
      }
      if (!persisted) {
        throw new Error('could not durably settle expired worker revival(s); bridge startup must retry before pruning them');
      }
    }

  }

  // One explicit durable rewrite from the local plan. No live bridge state participates in this
  // snapshot, so an overlapping callback/request cannot smuggle a half-restored generation onto
  // disk. If storage fails after broker reconciliation, the safe old disk row remains and
  // durable.ts retains this exact newer generation for retry; publishing the already-reconciled
  // plan in memory is safe because admission is still fenced by bridgeRecovering.
  let rewriteDurable = true;
  try {
    await writeDurableNow(COMMANDS_STATE, restoredCommandSnapshot(plan.commands, plan.receipts, now));
    rewriteDurable = false;
  } catch (err) {
    logWarn(`bridge: could not persist reconstructed command state — ${err instanceof Error ? err.message : String(err)}`);
  }

  // This is the only publication point of restore. Everything above operated on local arrays;
  // everything below may again use ordinary live command helpers and timers.
  commands = plan.commands;
  // Fences of the previous run come back for what is left of them, also when ChatGPT already took
  // the Stop and only its stopped end is still to come (CodeRabbit on #1954).
  const fencesBack = await restoreRotationFences();
  if (fencesBack) logInfo(`turn rotation: restored ${fencesBack} fresh-turn fence(s) from the previous run; the continue follows each stopped end`);
  // A fresh-turn Stop that survived the restart is still pending: its fence comes back with it, for
  // what is left of the command's budget (CodeRabbit on #1954).
  for (const command of commands) {
    if (command.spec.type === 'stop' && command.spec.rotation)
      void armRotationFence(command.spec.conversationId, command.spec.turnId, command.createdAt + FENCE_MS - Date.now());
  }
  commandReceipts = plan.receipts;
  for (const token of plan.resumeTokens) rememberToken(token.sessionId, token.token);
  rearmRetainedCommandDeadlines();
  if (plan.restored > 0) {
    logInfo(`bridge: restored ${plan.restored} chat command(s) from the previous run`);
    changed();
  }
  if (rewriteDurable) persistCommands();
  // Recovery may have just turned the last expired `waking` worker back into a stopped worker.
  // Do not resurrect the old global active claim merely because no request exists yet to run
  // the usual dispatcher/stale-sweep release hook.
  releaseQuiescentRun();
}

/** Test seam. */
/**
 * Resolves once every open unattributed incident has read its candidates' sessions and armed
 * its due timer. That read is real I/O, which fake-clock steps in tests never wait for.
 */
export async function unattributedIncidentsSettledForTests(): Promise<void> {
  await Promise.all([...unattributedIncidents.values()].map(incident => incident.ready));
}

/** The first message a fresh worker chat receives, for tests of its protocol wording. */
export function workerBriefForTests(agent: string, task: string): string {
  return bootstrapText({ type: 'worker', agent, task, model: null, reasoningEffort: null, runId: 'run-test' } as CommandSpec, '');
}

export function resetBridgeForTests(): void {
  resetApprovalWaits();
  clearCompanionDiagnostics();
  for (const command of commands) if (command.timer) clearTimeout(command.timer);
  if (browserPresenceTimer) clearTimeout(browserPresenceTimer);
  browserPresenceTimer = null;
  commands = [];
  commandReceipts = [];
  commandRetirementsAwaitingBroker.clear();
  commandWrites.clear();
  commandRedeems.clear();
  bridgeRecovering = false;
  bridgeShutdownRequested = false;
  bridgeError = null;
  clearUnattributedIncident();
  providerHistoryBackoffUntil.clear();
  pageNotesLogged.clear();
  claimRefusalsLogged.clear();
  providerHistoryStreaks.clear();
  pickupHeldLogged.clear();
  pickupWithheldLogged.clear();
  providerDeferredColdStarts.clear();
  activeUntil.clear();
  lastRecoverySweepTickAt = 0;
  awaitingReturn.clear();
  lastAttributedCallAt.clear();
  fiberHealth.clear();
  markedReplacementNotices.clear();
  refusalNoticedAt.clear();
  pickupWatch.clear();
  compactionWatch.clear();
  recordedRecoveryRetry.clear();
  selectedAnswerFlights.clear();
  // Re-armed rather than cleared: the seam stands in for a process that has just started
  // serving, which is exactly what the fence measures. Clearing it would leave the watchdog
  // permanently off in every suite that starts the bridge once and resets between tests.
  pickupWatchFloor = Date.now();
  compactionWatchFloor = pickupWatchFloor;
  resetContinuationsForTests();
  sessionTokens.clear();
  openInBrowser = null;
  if (browserLaunchTimer) clearTimeout(browserLaunchTimer);
  browserLaunchTimer = null;
  lastBrowserLaunchAt = 0;
  lastSeenAt = null;
  browserSeenAt.clear();
  browserChats.clear();
  revealBrowsers.clear();
  imageExportBrowsers.clear();
  for (const entry of pendingReveals.splice(0)) entry.settle(false);
  pendingFollow = null;
  openingCustody.clear();
  extensionVersions.clear();
  externalExtension = null;
  cosExtensionSeenAt = null;
  resetBrowserProofForTests();
  announcedExtensions.clear();
  extensionBuildSeenAt.clear();
  versionWarned = false;
  requestWindow = { start: Date.now(), count: 0 };
}

export function bridgePort(): number | null {
  return port;
}
