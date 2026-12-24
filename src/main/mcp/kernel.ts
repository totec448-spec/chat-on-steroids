import { offerToolInput, acknowledgeToolInput, TOOL_INPUT_HEADER } from '../session/input.js';
import { STRICT_REFUSAL_PROGRESS_PREFIX, UNPROVEN_WORKER_NOTICE, UNTRUSTED_NOTICE, UNTRUSTED_WORKER_NOTICE } from '../../shared/trust-notices.js';
import { noteConnectorUse } from '../connector-proof.js';
import { beginPluginToolCall } from '../plugin-refresh.js';
import { pluginManager } from '../plugins/manager.js';
import { WINDOWS_COMPUTER_STATE_INPUT_METHODS } from '../../shared/windows-computer.js';
/**
 * The machinery every model-facing tool sits on, independent of which surface it lives on.
 *
 * The tools themselves are split by connector — `tools-core.ts` and `tools-desktop.ts` —
 * because a connector is a discovery boundary and that split is the whole point of the
 * design (see `docs/tool-surface.md` §6.4). None of what is in this file is surface-shaped:
 * error mapping, the call clock, the recording context, the agent key and the result
 * formatters behave identically wherever a tool is registered, and duplicating them per
 * surface is how two connectors would quietly start reporting the same thing differently.
 *
 * A tool first appears when its capability is enabled. For the lifetime of a running MCP
 * endpoint the exposed surface is monotonic: if that permission is later revoked, the tool
 * stays registered so a cached ChatGPT tool snapshot does not break, while the live handler
 * returns TOOL_DISABLED. Read-only mode is applied upstream in effectiveCapabilities, so a
 * fresh endpoint starts with every write tool absent.
 *
 * Annotations matter for real behaviour, not just documentation: ChatGPT treats a tool
 * without readOnlyHint as a write action and asks the user to confirm each call, so every
 * genuinely read-only tool is marked as such.
 */

import { rawPromises as fs } from '../rawfs.js';
import { randomUUID } from 'node:crypto';
import { beginRecorderTiming, beginToolTiming, inboundRequestId, inboundPublication, inboundProviderRequest, inboundProviderSessionKey } from './inbound.js';
import { McpServer, type ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Capabilities, RemoteFolder, Root } from '../../shared/types.js';
import { fsForRoot } from '../remote/project-fs.js';
import { CAPABILITY_LABELS, WRITE_CAPABILITIES } from '../../shared/types.js';
import { FsOpError, formatBytes, type FileInfo } from '../fsops.js';
import { logInfo, logWarn } from '../logger.js';
import { toolSchema } from './tool-declarations.js';
import { checkRepeatBlock, promoteRepeatCallerKey, recordRepeatOutcome, repeatCallerKey, repeatGeneration, resetRepeatGuard } from './repeat-guard.js';
import {
  SandboxError,
  isAbsoluteVirtualPath,
  isNativeWindowsPath,
  resolvePath,
  type Resolved
} from '../sandbox.js';
import { currentWorkspace, forgetMissingWorkspace, learnedEntriesFor, learnWorkspace, setCurrentWorkspace } from '../workspace.js';
import { lookupWorkerWorkspace, validateWorkerWorkspaceLease } from '../worktrees/index.js';
import { boundLocalProjectWorkspace, getSessionProject, sessionSecretsShieldOff } from '../projects.js';
import { shieldToolResult } from '../secrets-shield.js';
import { firstTaskRoot, resolveLinkedSkillAlias } from '../skill-access.js';
import { isUserSkillVirtualPath, resolveUserSkillPath } from '../user-skills.js';
import { ExecError } from '../exec.js';
import { ComputerError } from '../computer/index.js';
import { getConfig } from '../config.js';
import { noteToolCall, toolOutcome } from '../diagnostics-facts.js';
import {
  AgentError,
  IdentityLostError,
  currentRunId,
  acknowledgeOffersForCaller,
  currentRunForCaller,
  agentFamiliesForCaller,
  reconcileAgentRequestOwners,
  dormantWorkerNotice,
  reactivateDormantRunForConversation,
  reactivateSilentCeilingRunForTerminal,
  recoverSilentCeilingWorker,
  silentCeilingRecoveryAuthority,
  silentCeilingWorkerNotice,
  endedWorkerNotice,
  hasDormantWorkerLeases,
  pendingWorkerSpawns,
  sleepSilentWorkers,
  noteAgentAlive,
  agentForCaller,
  managedWorkerAllocationIdentity,
  managedWorkerIsolationRequired,
  externalProjectForCaller,
  agentForOwnedConversation,
  agentForFinishCaller,
  hasRetiredWorkerLeases,
  offerMessagesForCaller,
  persistCriticalSwarmNow,
  workerPrimeOwner,
  requestWorkerRevivals,
  releaseQuiescentRun,
  retiredWorkerForConversation,
  stageQueuedWorkerRevivals,
  swarmRunning,
  isReviewerConversation
} from '../agents.js';
import type { SurfaceId } from './surfaces.js';
import { noteServedRequest } from '../connector-identity.js';
import {
  currentCall,
  emptyEvidence,
  noteOutcome,
  holdWhileSettling,
  runInCallContext,
  noteCallReleased,
  runningToolProgress,
  setRequestOwner,
  trackInFlight,
  trackMcpRequest,
  type CallContext,
  type CallCaller
} from './call-context.js';
import { openCallHold } from '../rotation-hold.js';
import {
  REQUEST_ID_GRACE_MS,
  awaitFreshCallOrigin,
  evidenceWindow,
  freshCallOrigin,
  captureRecordingContext,
  recordingContextCurrent,
  recordAgentMessage,
  recordProgress,
  recordToolCall
} from '../session/recorder.js';
import { requestCorrelation } from '../session/correlation.js';
import { summarizeRunningCall } from '../session/summarize.js';
import { anyChatBlocked, BLOCKED_CHAT_REFUSAL, isChatBlocked } from '../session/blocked-chats.js';
import { ROTATION_FENCE_REFUSAL, rotationFenced } from '../rotation-fence.js';
import { STRICT_CHAT_REFUSAL, conversationAccessRefusal, strictChatAllowlistEnabled } from '../session/conversation-access.js';
import { anyContinuationOpen, compactingConversation } from '../session/continuation.js';
import {
  acknowledgeBackgroundExecOutput,
  backgroundExecRecoveryNotices,
  executionPrincipal,
  offerBackgroundExecOutput
} from '../codex/ownership.js';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../codex/unified-exec-constants.js';
import { unattributedRepairEta } from '../bridge.js';
import {
  conversationAttachment,
  replacementOf,
  findSessionByConversation,
  getSession,
  requestBelongsToActiveTurn,
  requestTurnOwnershipCutoff
} from '../session/store.js';
import { sessionFinishDeadline } from '../session/finish.js';
import type { ToolOutcome } from '../../shared/session.js';

/** The page's exact proof of a request id, by which a running call counts for its chat. */
const requestOwner = (requestId: string): string | null => requestCorrelation(requestId)?.conversationId ?? null;

const WORKER_CONNECTION_PROFILE_REFUSAL =
  'WORKER_CONNECTION_PROFILE_MISMATCH: this worker belongs to a different Chat On Steroids Setup profile. ' +
  'No local tool was run. Return to the owning prime and switch back to the connection that created this worker family; ' +
  'cross-profile worker routing is not automatic.';

function workerConnectionProfileRefusal(caller: CallCaller, conversationId = caller.conversationId): string | null {
  const owner = conversationId ? workerPrimeOwner(conversationId) : null;
  return owner?.owned && owner.setupProfileId && caller.setupProfileId &&
    owner.setupProfileId !== caller.setupProfileId ? WORKER_CONNECTION_PROFILE_REFUSAL : null;
}

const untrustedNoticeEpisodes = new Map<string, true>();
const UNTRUSTED_NOTICE_MAX = 128;

/**
 * One timeline-only explanation per continuous refusal episode.
 *
 * Recording requires the same exact request/session/conversation proof as the call itself. The
 * key is reserved before awaits so parallel retries cannot race two rows into the transcript.
 * A later exact call that is no longer strict-refused clears the episode and permits one future
 * notice if the user revokes trust again.
 */
function untrustedRefusalEpisodeKey(context: CallContext): string | null {
  const { caller } = context;
  return caller.conversationId && caller.sessionId ? `${caller.sessionId}\0${caller.conversationId}` : null;
}

function clearUntrustedRefusalEpisode(context: CallContext): void {
  const key = untrustedRefusalEpisodeKey(context);
  if (key) untrustedNoticeEpisodes.delete(key);
}

async function recordUntrustedRefusalNotice(context: CallContext): Promise<void> {
  const { caller } = context;
  const key = untrustedRefusalEpisodeKey(context);
  if (!key || !caller.conversationId || !caller.sessionId) return;
  if (untrustedNoticeEpisodes.has(key)) return;
  untrustedNoticeEpisodes.set(key, true);
  const exact = requestCorrelation(caller.requestId);
  if (exact?.conversationId !== caller.conversationId || exact.sessionId !== caller.sessionId ||
      await conversationAttachment(caller.conversationId, caller.sessionId) !== 'current') {
    untrustedNoticeEpisodes.delete(key);
    return;
  }
  const worker = workerPrimeOwner(caller.conversationId);
  const durableWorker = worker.owned
    ? false
    : (await getSession(caller.sessionId).catch(() => null))?.origin?.kind === 'worker';
  const message = worker.owned
    ? worker.primeConversationId ? UNTRUSTED_WORKER_NOTICE : UNPROVEN_WORKER_NOTICE
    : durableWorker ? UNPROVEN_WORKER_NOTICE : UNTRUSTED_NOTICE;
  // A progress id is a presentation identity: reusing it would make foldProgress() collapse a
  // later refusal episode into the old row. The in-memory exact-pair map does deduplication;
  // the durable row therefore gets a fresh identity for each episode.
  const recorded = await recordProgress(caller.sessionId, `${STRICT_REFUSAL_PROGRESS_PREFIX}${randomUUID()}`, message);
  if (!recorded) {
    untrustedNoticeEpisodes.delete(key);
    return;
  }
  while (untrustedNoticeEpisodes.size > UNTRUSTED_NOTICE_MAX) {
    const oldest = untrustedNoticeEpisodes.keys().next().value as string | undefined;
    if (!oldest) break;
    untrustedNoticeEpisodes.delete(oldest);
  }
}

export interface ToolContext {
  exposedFinishTool?: boolean;
  /** Stable Setup-profile provenance captured by the MCP endpoint generation. */
  setupProfileId?: string;
  roots: Root[];
  /** Capabilities currently allowed by the live settings. */
  caps: Capabilities;
  /**
   * Capabilities whose tools must remain registered for the lifetime of the local MCP
   * endpoint. This prevents an already-cached ChatGPT tool snapshot from turning into
   * UNKNOWN when the user disables a permission mid-session. Calls are still checked
   * against `caps` and return TOOL_DISABLED instead of executing.
   */
  exposedCaps?: Capabilities;
  readOnly: boolean;
  /** When on, an unspecified screenshot captures only the foreground window. */
  privacyScreenshots?: boolean;
  /** Whether session recording is live right now. Defaults to the live setting. */
  sessionTools?: boolean;
  /** Whether multi-agent mode is live right now. Defaults to the live setting. */
  agentTools?: boolean;
  /**
   * Whether these feature tools must stay registered for the lifetime of the endpoint,
   * for the same reason as `exposedCaps`: ChatGPT caches a tools/list snapshot, and a
   * tool that disappears from under a cached snapshot surfaces as a transport-level
   * failure rather than a tidy error. Default to the live values.
   */
  exposedSessionTools?: boolean;
  exposedAgentTools?: boolean;
  /**
   * Whether the steps-for-the-person tools (#1695) stay registered, for the same reason. They
   * follow Run programs, and also Read-only over it, which switches the command tools off.
   */
  exposedUserRequests?: boolean;
  /**
   * Whether `find` must stay registered for the lifetime of the endpoint.
   *
   * `find` and the exec pair are mutually exclusive, and that choice cannot be derived
   * from `exposedCaps.command` on each request: `exposedCaps` only ever widens, so a user
   * switching command execution on mid-run would silently *delete* `find` from under a
   * cached ChatGPT snapshot — the exact stale-snapshot failure the monotonic rule exists
   * to prevent. So the decision is made once, from the live capabilities, and then only
   * ever added to. Defaults to the live answer when the caller does not track it.
   */
  exposedFind?: boolean;
  /** Monotone native Linux tool exposure for one MCP endpoint; execution uses the live opt-in. */
  exposedLinuxDesktop?: boolean;
}

export type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export type ToolResult = { content: ToolContent[]; structuredContent?: Record<string, unknown>; isError?: boolean };

export const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
export const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

// Typed local refusals only: arbitrary tool/plugin text cannot arm a recovery notice.
const identityRefusals = new WeakSet<ToolResult>();
export function failIdentity(text: string): ToolResult {
  const result = fail(text);
  identityRefusals.add(result);
  return result;
}

const recoveryRefusals = new WeakSet<ToolResult>();
export function failRepeatRecovery(text: string): ToolResult {
  const result = fail(text);
  recoveryRefusals.add(result);
  return result;
}

// Advisory, process-local history; never ownership or permission. Exact correlation
// remains the only join, including when late proof belongs to an earlier request.
const identityRecovery = new Map<string, { tools: Set<string>; offer?: CallContext['publication'] }>();
const MAX_IDENTITY_RECOVERY = 2_000;

function rememberIdentityRefusal(requestId: string | null, tool: string): void {
  if (!requestId) return;
  const previous = identityRecovery.get(requestId);
  const pending = previous && !previous.offer ? previous : { tools: new Set<string>() };
  if (pending.tools.size < 8) pending.tools.add(tool.slice(0, 100));
  identityRecovery.delete(requestId);
  identityRecovery.set(requestId, pending);
  if (identityRecovery.size > MAX_IDENTITY_RECOVERY) identityRecovery.delete(identityRecovery.keys().next().value!);
}

async function withIdentityRecoveredNotice(context: CallContext, result: ToolResult): Promise<ToolResult> {
  const { caller, publication } = context;
  if (!identityRecovery.size || !publication || !caller.conversationId || !caller.sessionId) return result;
  const exact = requestCorrelation(caller.requestId);
  if (exact?.conversationId !== caller.conversationId || exact.sessionId !== caller.sessionId) return result;
  if (await conversationAttachment(caller.conversationId, caller.sessionId) !== 'current') return result;
  // Recheck live restrictions after the await, including identity learned during a handler.
  if (isChatBlocked(caller.conversationId) || compactingConversation(caller.conversationId) ||
      retiredWorkerForConversation(caller.conversationId) || dormantWorkerNotice(caller.conversationId) ||
      silentCeilingWorkerNotice(caller.conversationId) || endedWorkerNotice(caller.conversationId)) return result;
  const pending: Array<{ tools: Set<string>; offer?: CallContext['publication'] }> = [];
  for (const [requestId, entry] of identityRecovery) {
    if (entry.offer && !entry.offer.failed) {
      if (entry.offer.completedAt !== null) identityRecovery.delete(requestId);
      continue;
    }
    const owner = requestCorrelation(requestId);
    if (owner?.conversationId === caller.conversationId && owner.sessionId === caller.sessionId) pending.push(entry);
  }
  if (!pending.length) return result;
  const tools = [...new Set(pending.flatMap(entry => [...entry.tools]))].slice(0, 8).join(', ');
  const text = '\n--- Identity recovered ---\n' +
    `Your request is now matched to this ChatGPT conversation. Earlier ${tools} calls were refused because chat identity was missing. ` +
    'You can now retry any still-needed operation that was not performed because of that refusal. ' +
    'Do not repeat completed operations. Other permissions and lifecycle restrictions still apply.';
  const used = result.content.reduce((bytes, part) => bytes + (part.type === 'text' ? Buffer.byteLength(part.text, 'utf8') : 0), 0);
  if (used + Buffer.byteLength(text, 'utf8') > DEFAULT_MAX_OUTPUT_TOKENS * 4) return result;
  // Reserve synchronously across parallel outer results. A failed local publication
  // can re-offer; successful publication suppresses repetition, not proof of comprehension.
  for (const entry of pending) entry.offer = publication;
  return { ...result, content: [...result.content, { type: 'text', text }] };
}

/** Maps runtime errors to short model-facing text without ever exposing real paths. */
export function friendlyError(err: unknown): string {
  if (err instanceof SandboxError || err instanceof ComputerError) return err.message;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return 'Not found';
  if (code === 'EACCES' || code === 'EPERM') return 'Access denied by the operating system';
  if (code === 'EBUSY') return 'The file is in use by another program';
  if (code === 'ENOTEMPTY') return 'Directory is not empty';
  if (code === 'EEXIST') return 'Already exists';
  // Node filesystem errors routinely embed the absolute host path in `err.message`.
  // Unknown errno values (ELOOP, ENAMETOOLONG, EINVAL, ENOSPC, …) used to fall through
  // verbatim and violate the model-facing virtual-path contract. Keep the errno useful
  // without echoing the path Windows supplied.
  if (typeof code === 'string' && code.length > 0) return `Filesystem error (${code})`;
  return err instanceof Error ? err.message : String(err);
}

/**
 * Epoch ms of the last tool ChatGPT actually ran, or null if it never has.
 *
 * Deliberately separate from "a request arrived". ChatGPT connects, initialises and
 * lists tools on every connect even when the model is then forbidden to use them —
 * which is precisely what an account with Developer mode switched off looks like from
 * here. Only a tool that ran proves the whole chain, model included, works.
 *
 * Kept per surface as well as overall. "Has ChatGPT ever run a tool here" is the only
 * honest proof a connector was created and works, and with two connectors the answer for
 * one says nothing about the other — a user whose Core connector is fine and whose
 * Desktop connector was never added would otherwise see setup reported as finished.
 */
let toolCallSeenAt: number | null = null;
const surfaceToolCallAt = new Map<SurfaceId, number>();

export function lastToolCallAt(surface?: SurfaceId): number | null {
  if (surface === undefined) return toolCallSeenAt;
  return surfaceToolCallAt.get(surface) ?? null;
}

/** Cleared with the server, so the answer is always about the current session. */
export function resetToolClock(): void {
  identityRecovery.clear();
  untrustedNoticeEpisodes.clear();
  toolCallSeenAt = null;
  surfaceToolCallAt.clear();
  transportIdentity = { checked: false, present: false };
  resetRepeatGuard();
}

/**
 * Turns any thrown error into a tool execution error the model can act on, and keeps
 * unexpected internals out of the response. Error results are logged with only their
 * first line, so Activity stays useful without copying command output or file contents.
 */
export async function guard(name: string, fn: () => Promise<ToolResult>): Promise<ToolResult> {
  const started = Date.now();
  // Counted before the work, and counted even when the tool is disabled or fails:
  // the question this answers is whether the model may call us at all.
  toolCallSeenAt = started;
  try {
    const result = await fn();
    const elapsed = Date.now() - started;
    if (result.isError) {
      const summary = result.content
        .find((item): item is Extract<ToolContent, { type: 'text' }> => item.type === 'text')
        ?.text.split(/\r?\n/, 1)[0]
        ?.slice(0, 500);
      // A rejected edit, disabled permission, stale cursor, etc. is a normal tool
      // outcome, not evidence that the connector itself is unhealthy.
      noteOutcomeSafely('tool_rejected');
      logInfo(`tool ${name} rejected in ${elapsed} ms${summary ? `: ${summary}` : ''}`);
    } else {
      noteOutcomeSafely('ok');
      logInfo(`tool ${name} ok in ${elapsed} ms`);
    }
    return result;
  } catch (err) {
    const message = friendlyError(err);
    const elapsed = Date.now() - started;
    if (
      err instanceof SandboxError ||
      err instanceof ComputerError ||
      err instanceof FsOpError ||
      err instanceof ExecError ||
      err instanceof AgentError
    ) {
      noteOutcomeSafely('tool_rejected');
      logInfo(`tool ${name} rejected in ${elapsed} ms: ${message}`);
    } else {
      noteOutcomeSafely('tool_internal_error');
      logWarn(`tool ${name} failed in ${elapsed} ms: ${message}`);
    }
    return err instanceof IdentityLostError ? failIdentity(message) : fail(message);
  }
}

// noteOutcome is only meaningful inside a call context; guard is also used by tests and
// by internal paths that have none, and a missing context must not turn into an error.
function noteOutcomeSafely(outcome: ToolOutcome): void {
  try {
    noteOutcome(outcome);
  } catch {
    /* no call context: nothing to record against */
  }
}

/**
 * The conversation this call was made from, if this call itself proved it.
 *
 * The only identity any agent has, and the reason no tool here carries a key. It reads one
 * thing: ChatGPT's own message model naming *this* tool request, in exactly one conversation,
 * at or after the moment this call started. Not `provenConversation()` — that reports whichever
 * chat has drawn connector rows lately and keeps answering for a minute after that chat went
 * quiet, which on a machine with one busy chat says the same thing whoever is calling. Not the
 * active chat, not the last chat, not a guess.
 *
 * Deliberately non-blocking, and deliberately after the handler has run. Non-blocking because
 * this is on the path of every ordinary read and exec, and waiting on the browser to answer a
 * question about attribution would make the browser a dependency of reading a file. After the
 * handler because the page reports on its own tick: a call that took a second has had a second
 * for its evidence to arrive, which is exactly the calls whose attribution matters most.
 *
 * A call that cannot be placed simply has no agent. It is not refused — most calls in most
 * installs are an ordinary chat with no swarm anywhere near it, and a phone talking to the same
 * connector is not a worker impersonation attempt. What it does not get is somebody else's
 * inbox, and control of the run: `agents` establishes identity for itself, and refuses without
 * it by name.
 */
function callerConversation(tool: string, startedAt: number, requestId: string | null): string | null {
  return freshCallOrigin(tool, startedAt, requestId);
}

/** Publishes both halves of one exact request proof into the call context. */
function setCallerConversation(context: CallContext, conversationId: string | null): void {
  context.caller.conversationId = conversationId;
  const exact = conversationId ? requestCorrelation(context.caller.requestId) : null;
  context.caller.sessionId = exact?.conversationId === conversationId ? exact.sessionId : null;
  context.caller.providerSessionAnchor = exact?.conversationId === conversationId ? exact.providerSessionAnchor : undefined;
}

/** SDK handler context fields used here; request identity comes from ingress ALS. */
type McpCallContext = Pick<ServerContext, 'sessionId'> & { mcpReq?: Pick<ServerContext['mcpReq'], 'signal'> };

/**
 * ChatGPT's id for this request, from `x-request-id`, without the per-attempt suffix.
 *
 * The header arrives as `wfr_<id>/<suffix>` and ChatGPT's own message model holds the
 * `wfr_<id>` half, so the suffix is dropped rather than matched on. Measured live on
 * 2026-08-18: header `wfr_00000000000000000000000000000001/yqy1`, page evidence
 * `read#wfr_00000000000000000000000000000001`.
 *
 * This is what makes caller identity a lookup instead of an inference. Before it, two
 * workers of the same run calling `agents` seconds apart were indistinguishable — both
 * conversations had named an unclaimed `agents` request inside the same window — and both
 * were refused WORKER_IDENTITY_LOST. Nothing about timing needs to be assumed now.
 */
function requestIdOf(mcpCtx: McpCallContext | undefined): string | null {
  // server.ts normalizes x-request-id exactly once at raw HTTP ingress and binds that value
  // to this async request. Re-reading the SDK header here would create a second parser/source
  // of truth for the correlation key.
  void mcpCtx;
  return inboundRequestId();
}

/**
 * Whether the MCP transport ever gave us a session id, once a real call has arrived.
 *
 * Recorded rather than assumed, because it is the one thing that would let this app know
 * which conversation is calling without asking the browser at all. Until it does, identity
 * comes from page evidence. This is what the Activity log reports on the first tool call of
 * each run.
 */
let transportIdentity: { checked: boolean; present: boolean } = { checked: false, present: false };

export function transportIdentityStatus(): { checked: boolean; present: boolean } {
  return { ...transportIdentity };
}

function noteTransportIdentity(transportKey: string | null): void {
  if (transportIdentity.checked) return;
  transportIdentity = { checked: true, present: transportKey !== null };
  logInfo(
    transportKey
      ? 'MCP transport supplied a session id — agent identity could be bound to the transport'
      : 'MCP transport supplied no session id (stateless connector) — agent identity comes from page evidence'
  );
}

/** Deliver bounded completed output after all other appendices have spent their text budget. */
/**
 * #1797: a tool's own output as ChatGPT should receive it, with credentials masked.
 *
 * Off only when Settings turns it off for everyone or this chat's project turns it off. The
 * project is looked up only once something was found, so ordinary output costs one quick test.
 * A project that cannot be read keeps the shield on. The log names what was hidden, never the value.
 */
async function shieldOutput(context: CallContext, name: string, result: ToolResult): Promise<ToolResult> {
  if (getConfig().ui.secretsShield === false) return result;
  const shielded = shieldToolResult(result);
  if (!shielded.masked.length) return result;
  const counts = new Map<string, number>();
  for (const kind of shielded.masked) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  const what = [...counts].map(([kind, count]) => `${count} ${kind}${count > 1 ? 's' : ''}`).join(', ');
  const sessionId = context.caller.sessionId;
  const projectOff = sessionId ? await sessionSecretsShieldOff(sessionId).catch(error => {
    logWarn(`secrets shield: could not read this chat's project (${error instanceof Error ? error.message : String(error)}); masking anyway`);
    return false;
  }) : false;
  if (projectOff) {
    logInfo(`secrets shield: off for this chat's project; the ${name} result went out with ${what} unmasked`);
    return result;
  }
  logInfo(`secrets shield: hid ${what} in the ${name} result`);
  return shielded.result;
}

async function withBackgroundExecRecovery(
  context: CallContext,
  result: ToolResult,
  name: string
): Promise<ToolResult> {
  const { publication, caller } = context;
  if (!publication || !caller.requestId) return result;
  const principal = executionPrincipal(caller.requestId, caller.sessionId);
  if (!principal) return result;
  const used = result.content.reduce((bytes, part) => bytes + (part.type === 'text' ? Buffer.byteLength(part.text, 'utf8') : 0), 0);
  const budget = Math.min(12_000, DEFAULT_MAX_OUTPUT_TOKENS * 4 - used) - 64;
  if (budget < 1_024) return result;
  const output = await offerBackgroundExecOutput(principal, publication, budget);
  // The page is the priority. Running-terminal reminders can wait for a later response.
  const text = output ?? backgroundExecRecoveryNotices(principal, publication).join('\n');
  if (!text) return result;
  // A background command's output is tool output too.
  const recovered = await shieldOutput(context, `${name} background command`, ok(`\n--- Background command results ---\n${text}`));
  return { ...result, content: [...result.content, ...recovered.content] };
}

/**
 * Reports an attribution gap without inventing the unknown caller's recovery target.
 *
 * A broken request-id join is invisible from inside the conversation. The tools answer, the
 * turn reads normally, and the model has no way to know the app cannot tell who is calling —
 * and recovery may reload an eligible active page. The notice must preserve the distinction
 * between a completed local operation, its unknown attribution, and an undelivered agent
 * message: none of those facts implies that completed work is about to disappear.
 */
/** Tools whose answer does not depend on which chat called them. */
const IDENTITY_FREE_TOOLS: ReadonlySet<string> = new Set(['usage']);

function withUnattributedNotice(
  conversationId: string | null | undefined,
  result: ToolResult,
  requestId: string | null,
  allowUnattributed: boolean,
  provisional = false,
  providerSessionKey?: string | null
): ToolResult {
  if (conversationId || providerSessionKey) return result;
  const requestOwnershipNotice =
    'This request id owns its workspace, update_plan, terminals and agents/subagents. Use the process and run ids returned to this request; later exact proof attaches that state to its chat. ';
  if (provisional) return { ...result, content: [...result.content, { type: 'text', text:
    '\n--- Recording context ---\n' +
    'Exact caller identity is not available. The recorder may provisionally place this operation in the only observed running chat, ' +
    'pending exact request evidence. This does not grant access to that chat’s workspace, messages, workers or terminals. ' +
    'Continue using enabled self-contained tools with their existing permissions. Do not repeat a completed operation to repair attribution. ' +
    requestOwnershipNotice
  }] };
  if (allowUnattributed && getConfig().mcp.suppressUnattributedNotices === true) return result;
  const eta = unattributedRepairEta(Date.now(), requestId);
  const recovery = eta === null ? '' : `The next attribution recovery check is in about ${eta}s. `;
  return {
    ...result,
    content: [
      ...result.content,
      {
        type: 'text',
        text: allowUnattributed
          ? '\n--- Identity notice ---\n' +
            'This call is filed as Unattributed because its exact ChatGPT conversation is not known yet. ' +
            'Unattributed does not switch on Read-only mode or disable tools. Continue using every enabled tool, ' +
            'including apply_patch, exec_command, Desktop and Plugins; their existing permissions still apply. ' +
            (requestId
              ? requestOwnershipNotice
              : 'This call has no request id, so request-owned plans and worker families cannot be created until a request id or exact chat proof is available. ') +
            'A refusal about a particular process, worker or chat target applies only to that operation, not to file edits or other tools. ' +
            'Report the actual tool result; do not claim mutation or terminal tools are unavailable because of this notice, and never replay successful work. ' +
            recovery
          : '\n--- Identity notice ---\n' +
            'This app could not tell which ChatGPT conversation made this call, so it is filed as ' +
            'Unattributed. ' + recovery +
            'This does not identify this chat as a reload target. The result above still states what ran. ' +
            'Attribution does not change tool permissions or mean Read-only; report a refusal only for the operation that actually failed. ' +
            'Do not repeat a successful mutation to repair attribution. A later exact request-id match can ' +
            'reattach this recorded call. Retry a refused operation once, and preserve any undelivered report in the chat.'
      }
    ]
  };
}

/**
 * Appends the messages waiting for this agent to the tool result.
 *
 * This is the push-like delivery: an agent gets whatever has been said to it since its last
 * call, at the end of every result, with no polling loop. It works for a call this app could
 * place in a conversation, which is most of them and never all of them — so nothing is
 * retired here, and a message the page could not confirm is simply offered again next time.
 *
 * Messages are *offered* here, not retired. They are retired when this agent calls
 * again, because that is the first real evidence this result reached ChatGPT.
 */
function withInbox(
  caller: CallCaller,
  agent: string | null,
  result: ToolResult,
  onFinish = false
): ToolResult {
  // Conversation ownership is the durable authority. This matters most for a parked prime:
  // there is deliberately no live `agent:prime` while another history may be active, but its
  // exact conversation still owns final worker reports queued before parking. The finish flag
  // also preserves the one dormant-worker exception: retrying a lost finish result may re-offer
  // rows that rode on that finish, without re-authorising ordinary worker activity.
  const scoped = offerMessagesForCaller(caller, onFinish, onFinish);
  const recipient = scoped?.agentId ?? agent;
  const messages = scoped?.messages ?? [];
  if (messages.length === 0) return result;
  const lines = messages
    .map((message) => {
      const route = message.fromRunId
        ? ` [source_run_id=${message.fromRunId}]${message.runId ? ` [received_on_run_id=${message.runId}]` : ''}`
        : message.runId
          ? ` [run_id=${message.runId}]`
          : '';
      return `• ${message.from}${route}${message.offers > 1 ? ' (delivery retry)' : ''}: ${message.text}`;
    })
    .join('\n');
  return {
    ...result,
    content: [
      ...result.content,
      { type: 'text', text: `\n--- ${messages.length} message(s) for ${recipient ?? 'this conversation'} ---\n${lines}` }
    ]
  };
}

/**
 * Runs one tool call inside a recording context.
 *
 * Registration is wrapped rather than each handler, so the arguments and the result
 * recorded are exactly the ones that crossed the wire — the recorder never has to
 * reconstruct a call from a log line — and so identity is resolved in one place.
 *
 * `finishing` replaces the old `name === 'finish_agent'` test: with the collapsed
 * `agents` tool the terminal call is an *action* rather than a tool name, and the
 * re-offer rule has to follow the action.
 */
export async function dispatch(
  name: string,
  args: unknown,
  transportKey: string | null,
  requestId: string | null,
  surface: SurfaceId,
  run: () => Promise<ToolResult>,
  parent?: CallContext,
  setupProfileId: string | null = null,
  signal?: AbortSignal
): Promise<ToolResult> {
  // The context is built here, one layer out from where the work happens, because the
  // compaction barrier asks about the whole request and not just the handler. A call is
  // still unsettled while it waits for its request-id evidence, while its outcome is being
  // recorded, and while its result is on the way back — and a handoff written in any of
  // those gaps describes a machine that has not finished changing. The counter therefore
  // opens with the request and closes with it.
  const context: CallContext = {
    signal: parent?.signal ?? signal,
    recordingContext: parent?.recordingContext ?? (inboundProviderRequest() && requestId ? captureRecordingContext(Date.now()) : null),
    publication: parent?.publication ?? inboundPublication() ?? { completedAt: null, failed: false },
    startedAt: Date.now(),
    tool: name,
    activity: summarizeRunningCall(name, args, emptyEvidence()),
    repeatGeneration: parent?.repeatGeneration ?? repeatGeneration,
    transportKey,
    agent: null,
    allowUnattributed: getConfig().multiAgent.allowUnattributedCalls,
    caller: parent
      ? { ...parent.caller }
      : { transportKey, requestId, conversationId: null, sessionId: null, setupProfileId,
        providerSessionKey: inboundProviderSessionKey() },
    outcome: null,
    evidence: emptyEvidence()
  };
  // Every call runs through here, so the proof is installed before any call can be running.
  setRequestOwner(requestOwner);
  const confirmUse = !parent && inboundProviderRequest() ? beginPluginToolCall(surface) : null;
  try {
    const result = await trackMcpRequest(() =>
      trackInFlight(context, () => dispatchTracked(context, name, args, transportKey, requestId, surface, run, !!parent))
    );
    // In-process callers have no socket; resolving their outer invocation publishes it.
    if (!parent && !inboundPublication()) context.publication!.completedAt = Date.now();
    // Only a provider request has a response ChatGPT receives; in-process callers prove nothing.
    if (!parent && inboundPublication()) noteCallReleased(context);
    if (!result.isError) confirmUse?.();
    return result;
  } catch (error) {
    if (!parent) {
      context.publication!.failed = true;
      if (inboundPublication()) noteCallReleased(context);
    }
    throw error;
  }
}

/**
 * Refused to a chat whose session is being compacted into a fresh chat.
 *
 * The brief is the whole point of that window and the one thing the model is asked for, so
 * the refusal is written to steer a turn that is still busy with its old task straight into
 * writing it — and to make a chat with an unstoppable turn harmless, since nothing it calls
 * now can change the machine the brief describes.
 */
export const COMPACTION_IN_PROGRESS_REFUSAL =
  'COMPACTION_IN_PROGRESS: this chat is being compacted into a fresh chat, and no local tool was run. ' +
  'Nothing will run here until the handoff is done. Make no further tool calls of any kind. The latest ' +
  'user message asks for the handoff brief: write that brief now, as plain text, and then stop. ' +
  'Work continues in the replacement chat.';

/** A wait shorter than this is a registry lookup, not a hold worth a log line. */
const HOLD_LOG_MIN_MS = 5;

/**
 * Waits for the page to prove which chat a request belongs to, and says in one line why the
 * call was held and how it ended. The wait itself is unchanged: this only names the condition
 * that caused it (the log used to show only the 20 s warning after the fact) and never carries
 * a request id, a chat id or any argument.
 */
async function holdForPageEvidence(
  reason: string,
  hint: string,
  name: string,
  surface: SurfaceId,
  startedAt: number,
  windowMs: number,
  requestId: string
): Promise<string | null> {
  const began = Date.now();
  const conversationId = await awaitFreshCallOrigin(name, startedAt, windowMs, { requestId });
  const waited = Date.now() - began;
  if (waited < HOLD_LOG_MIN_MS) return conversationId;
  const head = `request attribution: held ${name} on ${surface} for page evidence (reason=${reason}, limit ${windowMs}ms); `;
  if (conversationId) logInfo(`${head}page proved the request after ${waited}ms. ${hint}`);
  else {
    logWarn(
      `${head}no page evidence after ${waited}ms, so the call goes on without a proven chat. ${hint} ` +
        'To get proof: keep the chat open in the app\'s own browser window with the extension connected.'
    );
  }
  return conversationId;
}

async function dispatchTracked(
  context: CallContext,
  name: string,
  args: unknown,
  transportKey: string | null,
  requestId: string | null,
  surface: SurfaceId,
  run: () => Promise<ToolResult>,
  nested: boolean
): Promise<ToolResult> {
  noteTransportIdentity(transportKey);
  const markTiming = beginToolTiming();
  const callStartedAt = Date.now();
  // Recorded here rather than in `guard` because only this layer knows which server
  // answered, and "was this connector ever actually used from ChatGPT" is a per-connector
  // question the setup screen has to answer honestly.
  surfaceToolCallAt.set(surface, Date.now());
  noteConnectorUse(surface, 'tool');
  // Proof for connector identity: this exact request reached this surface's own endpoint.
  if (!nested) noteServedRequest(requestId, surface);
  const isFinish = isFinishCall(name, args);
  const startedAt = context.startedAt;
  const allowUnattributed = context.allowUnattributed === true;
  // Cheap, non-blocking ingress identity. When the page has already reported this exact
  // request id, identity-sensitive handlers (workspace/session/agents) see it before they
  // touch state. If the page is one tick late this stays null; only handlers that actually
  // require identity wait for their own exact mate. Ordinary absolute reads/execs never wait.
  if (!nested) setCallerConversation(context, callerConversation(name, startedAt, requestId));
  await reconcileAgentRequestOwners().catch(error => {
    logWarn(`Worker ownership recovery deferred: ${error instanceof Error ? error.message : String(error)}`);
  });
  if (!context.caller.conversationId) setCallerConversation(context, callerConversation(name, startedAt, requestId));
  // Only calls that need an *existing* per-chat workspace before the handler runs are
  // identity-sensitive here. An absolute read or an exec with an explicit absolute workdir is
  // self-contained and must stay fast; if its exact page mate is late, workspace.ts simply
  // declines to learn a guessed workspace. Relative paths, omitted exec workdir and a patch with
  // no explicit base really do consume caller state, so they wait for their exact request-id
  // mate while a swarm is active. Use the full exact-id window, not the shorter prime window:
  // the live worker failure that motivated IDENTITY_EVIDENCE_MS arrived ~8 seconds late.
  const identitySensitive = needsWorkspaceIdentity(name, args);
  // update_plan and session_finish consume this exact session, even outside a swarm. Resolve it
  // before the shared blocked/superseded checks rather than guessing from selection.
  // Observation and its dependent input must resolve the same caller before either
  // handler runs. Recording a late identity cannot recover a discarded anonymous frame.
  const desktopContext = surface === 'desktop' && (name === 'get_window_state' ||
    (WINDOWS_COMPUTER_STATE_INPUT_METHODS as readonly string[]).includes(name));
  // Identity and the finish hold share one ingress deadline; late proof must not
  // add another complete hold interval to an already waiting provider request.
  const finishDeadline = name === 'session_finish' ? sessionFinishDeadline(startedAt) : null;
  // A step for the person (#1695) waits for its chat at most the ordinary identity window in total,
  // across every later identity check too (CodeRabbit on #2088).
  const stepDeadline = name === 'ask_user_to_run' || name === 'user_request_status' ? startedAt + IDENTITY_EVIDENCE_MS : null;
  const deadline = finishDeadline ?? stepDeadline;
  const identityWindow = (requested: number): number => deadline === null
    ? requested : Math.min(requested, Math.max(0, deadline - Date.now()));
  // Windows observation/input gets one short grace even under the opt-in. Exact proof can then
  // alias the observation directly to the durable session, while a genuinely headless caller
  // falls back to its request principal instead of waiting the old full identity window.
  // A step for the person (#1695) is shown in its own chat and refused without it, so it waits for
  // the page's proof like session_finish: ChatGPT can hand one before that proof arrives (VM, 2026-11-07).
  const stepForPerson = name === 'ask_user_to_run' || name === 'user_request_status';
  const needsExactIdentity = name === 'session_finish' || stepForPerson || desktopContext || (!allowUnattributed && (
    name === 'exec' || name === 'update_plan' || (identitySensitive && swarmRunning())
  ));
  if (!context.caller.conversationId && needsExactIdentity && requestId) {
    // A step for the person keeps the ordinary identity window, also while a worker starts (CodeRabbit on #2088).
    const wait = name === 'session_finish' || (workerStarting() && !desktopContext && !stepForPerson)
      ? SPAWN_EVIDENCE_MS
      : desktopContext && allowUnattributed
      ? UNATTRIBUTED_DESKTOP_EVIDENCE_MS
      : IDENTITY_EVIDENCE_MS;
    const exactReason = name === 'session_finish' ? 'session_finish' : stepForPerson ? 'step_for_person'
      : desktopContext ? 'desktop_state' : name === 'exec' || name === 'update_plan' ? `${name}_unattributed_off` : 'swarm_workspace';
    setCallerConversation(
      context,
      await holdForPageEvidence(exactReason, 'This tool needs its exact chat before it runs.', name, surface, startedAt, identityWindow(wait), requestId)
    );
  }
  // A run that ended leaves an explicit short-lived lease tombstone for each open worker
  // chat. Resolve exact request identity before ordinary tools too while such leases exist;
  // otherwise an explicit-workdir exec could keep mutating after its worker was retired.
  if (!context.caller.conversationId && hasRetiredWorkerLeases() && requestId) {
    setCallerConversation(
      context,
      await holdForPageEvidence('retired_worker_leases', 'A retired worker chat still holds a lease, so each call waits for its own proof.',
        name, surface, startedAt, identityWindow(IDENTITY_EVIDENCE_MS), requestId)
    );
  }
  // Dormant histories are long-lived identity fences, not active slot claims. An old worker tab
  // may still issue a stale server-side call after its run parked, and without exact request-id
  // attribution an absolute read/exec would otherwise look like an unrelated ordinary chat and
  // run successfully. Resolve the exact mate for every call while such worker conversations
  // exist, just as we do for short-lived retired worker leases.
  if (!context.caller.conversationId && hasDormantWorkerLeases() && requestId) {
    setCallerConversation(
      context,
      await holdForPageEvidence('dormant_worker_leases', 'A parked worker chat still holds a lease, so each call waits for its own proof.',
        name, surface, startedAt, identityWindow(workerStarting() ? SPAWN_EVIDENCE_MS : IDENTITY_EVIDENCE_MS), requestId)
    );
  }
  // And the user's own block, which needs identity resolved to the same depth as everything
  // above and used to be the one rule here that read it without ever waiting.
  //
  // Attribution waits: an unproven call is held for REQUEST_ID_GRACE_MS and then filed under
  // whichever conversation the page proves inside that window. Enforcement did not, so a call
  // that arrived before its page evidence — the first calls of a turn, and every call of a turn
  // whose wedged page reports late — passed the block check as "no proven owner", ran the tool,
  // and *then* appeared in the blocked chat's own timeline. That is exactly the failure the user
  // sees: a chat marked blocked going on using tools, correctly attributed to it while it does.
  // Enforcement losing a race that attribution wins is not a policy about unknown callers, it is
  // a bug in how long enforcement is willing to look.
  //
  // So look as long as the recorder does, and only when there is a block to enforce: with no
  // blocked chat this is a `Map.size` check on the way past, and a request id that is already
  // proven — every later call of a turn — resolves from the registry without waiting at all.
  // Unproven still means unblocked, as everywhere else here; what changes is that "unproven"
  // now means the page never proved it, not that the page had not proved it yet.
  //
  // A chat being compacted is refused on the same terms, so it waits on the same terms.
  if (
    !context.caller.conversationId &&
    (strictChatAllowlistEnabled() || anyChatBlocked() || anyContinuationOpen()) &&
    requestId
  ) {
    const blockReason = [
      anyChatBlocked() ? 'chat_blocked' : '', anyContinuationOpen() ? 'compact_open' : '',
      strictChatAllowlistEnabled() ? 'strict_allowlist' : ''
    ].filter(Boolean).join('+');
    setCallerConversation(
      context,
      await holdForPageEvidence(blockReason,
        'While a chat is blocked, a Compact & Resume is open or the strict chat allowlist is on, every call without proof waits so a block cannot be bypassed.',
        name, surface, startedAt, identityWindow(REQUEST_ID_GRACE_MS), requestId)
    );
  }
  if (!context.caller.conversationId) {
    const resolved = callerConversation(name, startedAt, requestId);
    if (resolved) setCallerConversation(context, resolved);
  }
  let supersededConversation = context.caller.conversationId
    ? (await conversationAttachment(context.caller.conversationId, context.caller.sessionId ?? null)) === 'superseded'
    : false;
  // Named so ChatGPT can send the person on: without it, a replaced chat only learns it is dead (#1688).
  // A lookup that fails leaves the refusal as it was; it never turns into an error of its own.
  const replacement = supersededConversation
    ? await replacementOf(context.caller.conversationId!, context.caller.sessionId ?? null).catch(() => null)
    : null;
  // Preserve the pre-strict fast path exactly: when strict mode is off, Block is a synchronous
  // exact-chat lookup and ordinary calls do not acquire extra microtask yields. Interactive PTYs
  // are timing-sensitive enough that needless awaits can change which terminal frame a poll sees.
  // Connection provenance is an admission fence, not just a handler error: a refused call
  // must not revive its worker or consume/receive input owned by the other connection.
  const conversationPolicyRefusal = (strictChatAllowlistEnabled()
    ? await conversationAccessRefusal(context.caller.conversationId)
    : isChatBlocked(context.caller.conversationId) ? BLOCKED_CHAT_REFUSAL : null) ??
    workerConnectionProfileRefusal(context.caller) ??
    // A turn being stopped to continue in a fresh one: nothing runs until the stop shows.
    (rotationFenced(context.caller.conversationId) ? ROTATION_FENCE_REFUSAL : null);
  let silentFinishAuthorized = false;
  // Two things about liveness, both before the agent is resolved so that the answer this
  // call gets is the state this call itself established.
  //
  // Use the same three-minute work clock as bridge maintenance for attached and
  // detached workers. Record this call's proven liveness first; unrelated and
  // unidentified calls cannot renew a worker's deadline or protect its slot.
  // A superseded frontend is durable historical identity, not liveness. Letting its refused
  // call pass through the broker bookkeeping used to revive the very worker/chat the store had
  // just retired, which kept the session card on "active" after A -> B.
  //
  // Before any of that: a proven call from a worker whose family was parked when it was
  // thought asleep takes the free execution slot back for that family, so the liveness
  // bookkeeping below sees the same run it would have seen had the parking not happened. A
  // chat the user stopped from the app is refused below anyway and reclaims nothing.
  if (!supersededConversation && !conversationPolicyRefusal) {
    const conversationId = context.caller.conversationId;
    const recoveryAuthority = silentCeilingRecoveryAuthority(conversationId);
    let recovered = false;
    if (conversationId && recoveryAuthority && requestId) {
      const session = await findSessionByConversation(conversationId, { requireUnique: true });
      if (
        session &&
        await requestBelongsToActiveTurn(
          session.id,
          conversationId,
          requestId,
          recoveryAuthority.turnId,
          recoveryAuthority.requestOriginMax
        )
      ) {
        // An exact late finish is terminal evidence, so restore its old turn without publishing
        // the transient "still working" correction before the finish handler closes it.
        if (isFinish) {
          silentFinishAuthorized = reactivateSilentCeilingRunForTerminal(conversationId);
          recovered = silentFinishAuthorized;
        } else {
          recovered = Boolean(recoverSilentCeilingWorker(conversationId, recoveryAuthority.turnId, true));
        }
      }
    }
    if (!recovered && !isFinish) reactivateDormantRunForConversation(conversationId);
  }
  const alive = supersededConversation || conversationPolicyRefusal ? null : noteAgentAlive(context.caller.conversationId);
  const callerSession = !supersededConversation && !conversationPolicyRefusal && context.caller.conversationId
    ? await findSessionByConversation(context.caller.conversationId, { requireUnique: true }).catch(() => null)
    : null;
  const callerRequestOriginMax = callerSession && context.caller.conversationId
    ? await requestTurnOwnershipCutoff(callerSession.id, context.caller.conversationId).catch(() => null)
    : null;
  const quietWorkers = supersededConversation || conversationPolicyRefusal ? [] : sleepSilentWorkers(
    Date.now(),
    undefined,
    id => runningToolProgress(id) !== null,
    id => callerSession?.conversationId === id ? callerSession.activeTurnId ?? null : undefined,
    id => callerSession?.conversationId === id ? callerRequestOriginMax : undefined
  );
  for (const quiet of quietWorkers) {
    if (quiet.report) await recordAgentMessage(quiet.report, 'sent', quiet.info.conversationId);
  }
  // And this call is itself first-hand evidence that its own conversation is alive. That is
  // what undoes a worker given up on because its tab went away — the turn never stopped, so
  // the call arrives from a chat the app had written off, and the write-off was wrong.
  if (alive?.report) await recordAgentMessage(alive.report, 'sent', context.caller.conversationId);
  // A prime message accepted while a worker's tab was closed could not safely be injected while
  // that server-side turn might still be running. If the silence check above has now proved the
  // worker stopped, carry that already-durable unread work into a revival instead of leaving it
  // stranded until the prime happens to send a second message. Do this after noteAgentAlive so a
  // tool call from the supposedly quiet worker wins and simply keeps the worker active.
  const quietByRun = new Map<string, string[]>();
  for (const entry of quietWorkers) {
    const runId = entry.info.runId ?? (entry.info.conversationId ? currentRunId(entry.info.conversationId) : null);
    if (!runId) continue;
    quietByRun.set(runId, [...(quietByRun.get(runId) ?? []), entry.info.id]);
  }
  for (const [runId, ids] of quietByRun) {
    const deferredWake = stageQueuedWorkerRevivals(ids, runId);
    if (deferredWake.waking.length > 0) {
      try {
        if (await persistCriticalSwarmNow()) {
          deferredWake.commit();
          requestWorkerRevivals(deferredWake.waking, runId);
        } else {
          deferredWake.rollback();
          logWarn('multi-agent: could not durably reserve queued work for a worker that just fell asleep');
        }
      } catch (err) {
        deferredWake.rollback();
        logWarn(
          `multi-agent: could not durably reserve queued work for a worker that just fell asleep — ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }
  context.agent = isFinish ? agentForFinishCaller(context.caller) : agentForCaller(context.caller);
  // The user's own verdict on this chat, and the only one that outranks every other. It is not
  // a lifecycle state the broker derived: somebody looked at a rogue turn they could not stop
  // from the page and stopped it here instead, so it applies to every tool on every surface,
  // `agents` finish included. A blocked chat has nothing left to finish.
  // A chat whose session is on its way to a fresh chat. Compact & Resume interrupts the turn
  // from the page and waits for the app's in-flight count to reach zero, but neither is a
  // fact about the model: ChatGPT's Stop control can vanish while the server-side turn goes
  // on calling tools, and a count of zero between two calls is not a turn that has ended. On
  // 2026-09-01 that is exactly what happened — the "stopped" turn kept calling tools, the
  // handoff prompt was typed into it, and the model spent eleven more minutes on its task,
  // applying patches, before it got round to the brief. So the refusal lives here, where
  // every call passes: from the moment the continuation is filed until its commit hands the
  // chat over to `superseded`, chat A gets no tool at all, and each refusal tells the model
  // the only thing it can usefully do is write the brief.
  let compacting = !conversationPolicyRefusal && compactingConversation(context.caller.conversationId) !== null;
  const retiredLeaseAmbiguous =
    !allowUnattributed && hasRetiredWorkerLeases() && !context.caller.conversationId;
  const dormantLeaseAmbiguous =
    !allowUnattributed && hasDormantWorkerLeases() && !context.caller.conversationId;
  // In a swarm, a relative/defaulted filesystem operation is not safe to execute after the
  // exact caller lookup timed out: its workspace is part of the requested operation. Falling
  // back to the first approved root turns an attribution outage into wrong-project mutation.
  // Refuse and let the model retry once page evidence is healthy instead.
  // The arrival of this exact call acknowledges earlier injected input before the
  // handler reads the queue. New queued input is still offered only with its result.
  if (!nested && !workerConnectionProfileRefusal(context.caller)) await acknowledgeToolInput(context.caller.sessionId, context.caller.conversationId, requestId, startedAt)
    .catch(() => logWarn('Prior user input receipt could not be saved; its existing claim is preserved'));
  // Permission can change while the liveness/recovery bookkeeping above awaits disk or browser
  // evidence. A prior refusal is monotonic, while a new revoke must take effect before any
  // background result is acknowledged or the requested handler is entered.
  let preAckPolicyRefusal = conversationPolicyRefusal;
  if (!preAckPolicyRefusal && strictChatAllowlistEnabled()) {
    preAckPolicyRefusal = await conversationAccessRefusal(context.caller.conversationId);
  }
  if (!nested && requestId && !preAckPolicyRefusal && !supersededConversation && !compacting) {
    const explicitPoll = name === 'write_stdin' && args && typeof args === 'object'
      ? (args as { session_id?: number }).session_id : undefined;
    const principal = executionPrincipal(requestId, context.caller.sessionId);
    await acknowledgeBackgroundExecOutput(principal, startedAt, explicitPoll);
  }
  let admissionRefusal = preAckPolicyRefusal;
  if (!admissionRefusal && strictChatAllowlistEnabled()) {
    admissionRefusal = await conversationAccessRefusal(context.caller.conversationId);
  }
  // Proof arriving during acknowledgement may restrict this call. It cannot
  // confer a workspace, revive a worker or satisfy a missing-identity gate.
  const lateOwner = !admissionRefusal && requestId && !context.caller.conversationId
    ? callerConversation(name, startedAt, requestId) : null;
  const owner = context.caller.conversationId ?? lateOwner;
  if (lateOwner) {
    const proof = requestCorrelation(requestId);
    const sessionId = proof?.conversationId === lateOwner ? proof.sessionId : null;
    supersededConversation = await conversationAttachment(lateOwner, sessionId) === 'superseded';
    const current = requestCorrelation(requestId);
    if (callerConversation(name, startedAt, requestId) !== lateOwner ||
        current?.sessionId !== proof?.sessionId || current?.providerSessionAnchor !== proof?.providerSessionAnchor) {
      admissionRefusal = 'CALLER_IDENTITY_CHANGED: caller proof changed during admission. No local tool was run.';
    }
    context.lateRestrictionOwner = lateOwner;
  }
  // Strict mode still checks the original principal, not late evidence.
  if (!admissionRefusal && strictChatAllowlistEnabled()) {
    admissionRefusal = await conversationAccessRefusal(context.caller.conversationId);
  }
  if (!admissionRefusal) {
    admissionRefusal = isChatBlocked(owner) ? BLOCKED_CHAT_REFUSAL
      : workerConnectionProfileRefusal(context.caller, owner) ??
        (rotationFenced(owner) ? ROTATION_FENCE_REFUSAL : null);
    if (!admissionRefusal) clearUntrustedRefusalEpisode(context);
  }
  if (admissionRefusal === STRICT_CHAT_REFUSAL) await recordUntrustedRefusalNotice(context);
  compacting ||= !admissionRefusal && compactingConversation(owner) !== null;
  const retiredWorker = retiredWorkerForConversation(owner);
  // A ceiling-silenced worker is deliberately neither reusable nor terminal. The only ordinary
  // call allowed through is one whose request id proved the exact retained turn and therefore
  // cleared the marker above. Conversation identity by itself is not enough: a new user turn in
  // the same chat must remain fenced from local tools.
  const silentCeilingWorker = isFinish && silentFinishAuthorized
    ? null
    : silentCeilingWorkerNotice(owner);
  // Parking a run releases its global execution claim without retiring its worker chats. Those
  // exact conversations remain workers, though: a stale sleeping/terminal worker tab must not
  // turn into an ordinary unidentified chat and keep running local tools merely because another
  // prime currently owns the active run (or because no run is active at all). Only the owning
  // prime's explicit agents message may wake a sleeping worker.
  const dormantWorker = isFinish ? null : dormantWorkerNotice(owner);
  // A worker that really is over learns so on its own next call. Without this its calls
  // resolved to nobody and ran anyway, so a chat the user had ended went on writing files
  // in the name of no agent at all.
  // A terminal worker may do exactly one thing: retry its own idempotent finish after a lost
  // result. It still has a tombstone identity for that call so the dispatcher can re-offer the
  // inbox that rode on the missing result. Every other tool call from the same chat is refused
  // by endedWorkerNotice as before.
  const endedWorker = isFinish ? null : endedWorkerNotice(owner);
  let handlerRan = false;
  markTiming('identity');
  const preRepeatKey = repeatCallerKey(context.caller);
  const invokeHandler = (): Promise<ToolResult> => {
    if (context.repeatGeneration === repeatGeneration) {
      const key = lateOwner ? repeatCallerKey({ conversationId: lateOwner }) : preRepeatKey;
      context.repeatKey = key;
      // A provider may use one request ID for several calls in the same turn.
      if (owner) {
        promoteRepeatCallerKey(repeatCallerKey({ requestId }), key);
        promoteRepeatCallerKey(repeatCallerKey({ providerSessionKey: context.caller.providerSessionKey }), key);
      }
      const repeat = checkRepeatBlock(key, surface, name, args);
      if (repeat.blocked) {
        logInfo(`mcp: repeat-blocked ${name} after ${repeat.count} consecutive failures`);
        return Promise.resolve(fail(repeat.message));
      }
    }
    handlerRan = true;
    return run();
  };
  const refuse = (reason: string): Promise<ToolResult> => {
    // Keep only the diagnostic code, never the replacement title or chat ID.
    const code = /^[A-Z_]+(?=:|$)/.exec(reason)?.[0] ?? 'ACCESS_DENIED';
    logInfo(`mcp: ${name} refused before execution: ${code}`);
    return Promise.resolve(fail(reason));
  };
  let result = await runInCallContext(context, () =>
      admissionRefusal
        ? refuse(admissionRefusal)
        : compacting
        ? refuse(COMPACTION_IN_PROGRESS_REFUSAL)
        : supersededConversation
        ? refuse(
            'CONVERSATION_SUPERSEDED: Compact & Resume replaced this ChatGPT conversation. Its transcript remains readable, but it can no longer execute local tools. ' +
              (replacement
                ? `The work continues in https://chatgpt.com/c/${replacement.conversationId}${replacement.title.trim() ? `, shown in Chat On Steroids as ${JSON.stringify(replacement.title.trim())}` : ''}. Tell the user to continue there; no local tool was run.`
                : 'Continue only in the replacement chat; no local tool was run.')
          )
        : silentCeilingWorker
        ? refuse(silentCeilingWorker)
        : dormantWorker
        ? refuse(dormantWorker)
        : retiredWorker
        ? refuse(
            `WORKER_RETIRED: ${retiredWorker.id} was retired because ${retiredWorker.reason}. This chat can no longer use local tools. Stop working and return to the prime chat.`
          )
        : endedWorker
        ? refuse(endedWorker)
        : retiredLeaseAmbiguous
        ? Promise.resolve(
            failIdentity(
              'CALLER_IDENTITY_REQUIRED: a recently retired worker tab may still be open, and the connector could not prove this call belongs to a different chat. No local tool was run. For a browser chat, restore the companion connection and retry. Scheduled or headless runs may have no browser identity: the user can enable "Allow unattributed calls" in the app settings to permit self-contained calls recorded as Unattributed. Exact retired-worker restrictions still apply.'
            )
          )
        : dormantLeaseAmbiguous && workerStarting()
        ? Promise.resolve(failIdentity(WORKER_STARTING_REFUSAL))
        : dormantLeaseAmbiguous
        ? Promise.resolve(
            failIdentity(
              'CALLER_IDENTITY_REQUIRED: a dormant worker chat still belongs to its prime history, and the connector could not prove this call belongs to a different conversation. No local tool was run. For a browser chat, restore the companion connection and retry. Scheduled or headless runs may have no browser identity: the user can enable "Allow unattributed calls" in the app settings to permit self-contained calls recorded as Unattributed. This does not identify the caller or grant access to another chat’s workspace or processes.'
            )
          )
        : !allowUnattributed && swarmRunning() && identitySensitive && !context.caller.conversationId && workerStarting()
        ? Promise.resolve(failIdentity(WORKER_STARTING_REFUSAL))
        : !allowUnattributed && swarmRunning() && identitySensitive && !context.caller.conversationId
        ? Promise.resolve(
            failIdentity(
              'CALLER_IDENTITY_REQUIRED: this operation needs this chat’s exact workspace, but the connector could not prove which ChatGPT conversation made the call. Retry after the extension reconnects; no file or command was changed.'
            )
          )
        : nested && (name === 'exec' || name === 'session_finish' || isFinish)
        ? Promise.resolve(fail('DIRECT_CALL_REQUIRED: call this lifecycle tool directly, outside exec. No action was taken.'))
        : invokeHandler()
  );
  markTiming('handler');
  if (identityRefusals.has(result)) rememberIdentityRefusal(requestId, name);
  // Identity, once, from this call's own evidence — see callerConversation. `agents` has
  // already established its own inside the call and adopted it, and re-reading here would
  // only be able to disagree with the stronger answer it waited for.
  if (!context.caller.conversationId) {
    const resolved = callerConversation(name, startedAt, requestId);
    if (resolved) setCallerConversation(context, resolved);
  }
  await reconcileAgentRequestOwners().catch(error => {
    logWarn(`Worker ownership recovery deferred after tool completion: ${error instanceof Error ? error.message : String(error)}`);
  });
  const deliveryPolicyRefusal = (strictChatAllowlistEnabled()
    ? await conversationAccessRefusal(context.caller.conversationId)
    : isChatBlocked(context.caller.conversationId) ? BLOCKED_CHAT_REFUSAL : null) ??
    workerConnectionProfileRefusal(context.caller);
  const currentProviderProof = context.caller.providerSessionAnchor ? requestCorrelation(requestId) : null;
  const providerIdentityChanged = !!context.caller.providerSessionAnchor &&
    (!currentProviderProof || currentProviderProof.conversationId !== context.caller.conversationId || currentProviderProof.sessionId !== context.caller.sessionId);
  if (providerIdentityChanged) {
    logWarn(`provider session delivery refused for request ${requestId}; caller proof changed while the operation ran`);
    result = failIdentity('CALLER_IDENTITY_CHANGED: caller proof changed while this operation ran. Its result was withheld. ' +
      'The operation may already have completed; do not repeat it to repair attribution.');
    context.outcome = 'tool_internal_error';
    context.evidence = emptyEvidence();
    context.caller = { ...context.caller, conversationId: null, sessionId: null, runId: undefined };
    context.agent = null;
    rememberIdentityRefusal(requestId, name);
  }
  // Nested exec children are counted under their own names, like direct calls.
  noteToolCall(name, toolOutcome(result), Date.now() - callStartedAt);
  if (handlerRan && context.repeatGeneration === repeatGeneration) {
    const postRepeatKey = repeatCallerKey(context.caller);
    if (!providerIdentityChanged) promoteRepeatCallerKey(preRepeatKey, postRepeatKey);
    const outcomeFailed =
      result.isError ||
      context.outcome === 'process_exit_nonzero' ||
      context.outcome === 'tool_internal_error';
    const repeatOutcome = providerIdentityChanged || identityRefusals.has(result) || recoveryRefusals.has(result)
      ? 'ignored'
      : outcomeFailed ? 'failed' : 'ok';
    recordRepeatOutcome(postRepeatKey, surface, name, args, repeatOutcome, {
      resolvedReadTargets: context.evidence.repeatReadTargets,
      resolvedPatchTargets: context.evidence.repeatPatchTargets
    });
  }
  const deliveryFenced = providerIdentityChanged || Boolean(admissionRefusal) || compacting || supersededConversation || Boolean(silentCeilingWorker) ||
    Boolean(deliveryPolicyRefusal) ||
    compactingConversation(context.caller.conversationId) !== null || Boolean(context.caller.conversationId &&
      (await conversationAttachment(context.caller.conversationId, context.caller.sessionId ?? null)) === 'superseded');
  // Never erase an identity a handler proved more strongly (agents::callerNow). The old
  // post-handler pass could fail to rediscover evidence that callerNow had already reserved
  // and then set agent back to null, which is the live WORKER_IDENTITY_LOST / missing-inbox
  // split brain worker-1 observed.
  const exactRole = context.caller.conversationId ? agentForOwnedConversation(context.caller.conversationId) : null;
  const recoveredWorkerRole = context.agent === 'prime' && exactRole && exactRole !== 'prime' ? exactRole : null;
  if (recoveredWorkerRole) {
    // A provisional spawn selected its newly-created fleet before the page proved that
    // this caller was already a worker. That fleet now belongs to the real prime; retain
    // the worker's own role/inbox rather than using its old provisional selection.
    context.caller.runId = undefined;
    context.agent = recoveredWorkerRole;
  }
  const provenAgent = isFinish ? agentForFinishCaller(context.caller) : agentForCaller(context.caller);
  if (!context.agent || (context.caller.conversationId && provenAgent)) context.agent = provenAgent;
  // This call is the best evidence there is that the previous result reached the agent's
  // conversation, so anything offered then can be retired and written to its history —
  // except what was offered on a finish result, which this call may itself be the model's
  // retry after a lost result. The SDK exposes the JSON-RPC id, but a model-issued retry is
  // a new MCP request with a new id, so that id cannot prove the previous finish result was
  // seen. The broker therefore re-offers rather than assuming; see acknowledgeOffers.
  const acknowledgedForConversation = deliveryFenced || nested
    ? null
    : acknowledgeOffersForCaller(
        context.caller,
        isFinish,
        startedAt,
        isFinish
      );
  const acknowledged = acknowledgedForConversation?.messages ?? [];
  for (const message of acknowledged) {
    // The exact caller conversation is stronger than the friendly recipient id and remains
    // unique after a run parks. Without this override, a parked Prime A acknowledging its report
    // while Prime B is active could file the delivery into B's `prime` session (or Unattributed).
    await recordAgentMessage(message, 'delivered', context.caller.conversationId);
  }
  // Inbox messages are part of the MCP result ChatGPT actually receives. Build the delivered
  // result before recording so the app transcript retains the delivered wire value rather than a
  // subtly earlier internal value that omits the worker report most likely to matter later.
  // The Plugins handler owns validation/redaction of external results. A dispatcher refusal
  // never visited that owner and therefore needs its own single redaction pass.
  // #1797: the tool's own output is masked once, on the outer call, before anything the app adds
  // (inbox, notices, the user's own new messages) — those are not tool output.
  const ownResult = surface === 'plugins' && !handlerRan ? pluginManager.redactResult(result) as ToolResult : result;
  const baseResult = nested ? ownResult : await shieldOutput(context, name, ownResult);
  // A tool that reads nothing belonging to a chat (usage) answers before the page's evidence
  // for its request arrives; the attribution notice would only add noise to every such answer.
  const identityFree = IDENTITY_FREE_TOOLS.has(name);
  let delivered = nested ? baseResult : identityFree ? (deliveryFenced ? baseResult : withInbox(context.caller, context.agent, baseResult, isFinish)) : withUnattributedNotice(
    context.caller.conversationId,
    deliveryFenced ? baseResult : withInbox(context.caller, context.agent, baseResult, isFinish),
    context.caller.requestId,
    context.allowUnattributed === true,
    recordingContextCurrent(context.recordingContext),
    context.caller.providerSessionKey
  );
  if (!nested && recoveredWorkerRole && !deliveryFenced) delivered = {
    ...delivered,
    content: [...delivered.content, { type: 'text', text: '\n--- Worker ownership recovered ---\n' +
      `Exact request proof identifies this caller as ${recoveredWorkerRole}. Any provisional fleet created by this request is attached to its real prime. ` +
      'Keep your worker role and continue using enabled tools for your assignment; do not repeat completed work.' }]
  };
  // Ordinary tools carry direct user input, but only the explicit finish signal
  // advances a planned stage. Successful work is not evidence that a stage is done.
  const userInput = nested || deliveryFenced ? { messages: [], reminder: '' } : await offerToolInput(context.caller.sessionId, context.caller.conversationId, context.caller.requestId, startedAt, name === 'session_finish' && !result.isError).catch(() => {
    logWarn('User input could not be attached; the completed tool result is preserved');
    return { messages: [], reminder: '' };
  });
  if (userInput.messages.length) {
    const attachments: ToolResult['content'] = [];
    for (const [index, message] of userInput.messages.entries()) {
      attachments.push({ type: 'text', text: (index === 0 ? TOOL_INPUT_HEADER : '\n\n') + message.text });
      for (const image of message.images) attachments.push({ type: 'image', mimeType: 'image/webp', data: image.dataUrl.slice(image.dataUrl.indexOf(',') + 1) });
    }
    if (userInput.reminder) attachments.push({ type: 'text', text: '\n\n' + userInput.reminder });
    delivered = { ...delivered, content: [...delivered.content, ...attachments] };
  }
  if (!nested && handlerRan && !deliveryFenced) {
    delivered = await withBackgroundExecRecovery(context, delivered, name);
  }
  if (!nested) delivered = await withIdentityRecoveredNotice(context, delivered);
  if (surface === 'plugins' && delivered.content.length > baseResult.content.length) {
    // All delivery projections above append to the immutable handler result. Only these
    // new app-authored blocks need redacting; traversing its large external payload again
    // wastes work and can make the recorded result differ from what the caller received.
    const added = pluginManager.redactResult({ content: delivered.content.slice(baseResult.content.length) });
    delivered = { ...delivered, content: [...baseResult.content, ...added.content as ToolResult['content']] };
  }
  // Some hosts consume structured results instead of content. Core owns these shapes;
  // project its final app appendices once without changing the underlying tool data.
  if (surface === 'core' && delivered.structuredContent) {
    const supplemental = delivered.content.slice(baseResult.content.length)
      .filter((part): part is Extract<ToolContent, { type: 'text' }> => part.type === 'text')
      .map(part => part.text).join('\n');
    // A handler may already have put its own app context there (exec_command's notes); keep it
    // ahead of what delivery appended rather than replacing it.
    const own = delivered.structuredContent['supplemental_context'];
    const merged = [typeof own === 'string' ? own : '', supplemental].filter(Boolean).join('\n');
    if (supplemental) delivered = { ...delivered, structuredContent: { ...delivered.structuredContent, supplemental_context: merged } };
  }
  const recorderStartedAt = Date.now();
  // Event duration includes identity/handler/delivery work. Recorder and local HTTP finish
  // are measured separately because a row cannot contain the time of its own later commit.
  const durationMs = recorderStartedAt - startedAt;
  markTiming('delivery');
  // #1662: a call recorded while its answer is still held lets a due fresh-turn continue go in
  // while ChatGPT still sees the call running; the answer waits for it below, bounded.
  const closeHold = !nested && context.caller.conversationId ? openCallHold(context.caller.conversationId) : null;
  const recordPhase = context.caller.conversationId ? beginRecorderTiming() : undefined;
  const recording = recordToolCall({
    recordPhase,
    recordingContext: context.recordingContext,
    nested,
    tool: name,
    args: surface === 'plugins' ? pluginManager.redact(args) : args,
    content: delivered.content,
    ...(surface === 'plugins' ? { protocolResult: delivered } : {}),
    // guard() already marks unexpected defects; an unclassified isError is an expected rejection.
    outcome: context.outcome ?? (result.isError ? 'tool_rejected' : 'ok'),
    durationMs,
    startedAt,
    evidence: context.evidence,
    agent: context.agent,
    bind: context.bindOnAttribution ?? null,
    requestId: context.caller.requestId,
    conversationId: context.caller.conversationId,
    sessionId: context.caller.sessionId ?? null,
    ...(context.caller.providerSessionAnchor ? { providerSessionAnchor: context.caller.providerSessionAnchor } : {}),
    endsActivity: isFinish && !result.isError
  });
  // Exact request-id identity needs no browser wait, so make its durable session append part
  // of completing the MCP call. The recorder catches storage failures and returns null, so a
  // broken history never breaks the tool itself. Only the degraded/unidentified path remains
  // fire-and-forget because it may still spend a grace window waiting for page evidence.
  if (context.caller.conversationId) {
    try { await recording; } finally {
      recordPhase?.('reconcile');
      if (closeHold) {
        await closeHold();
        recordPhase?.('hold');
      }
    }
  } else {
    void recording.then(() => logInfo(`mcp recording surface=${surface} recorder_async_ms=${Date.now() - recorderStartedAt}`));
    holdWhileSettling(context, recording);
  }
  // Retire a completed run only after this call has had every chance to acknowledge and
  // receive its inbox. Doing it inside acknowledgeOffers would let `agents status` destroy
  // the run halfway through identifying itself; here the handler and result are already done.
  const callerRunId = currentRunForCaller(context.caller);
  if (!deliveryFenced && callerRunId) releaseQuiescentRun({}, callerRunId);
  else if (!deliveryFenced && !context.caller.runId) {
    for (const family of agentFamiliesForCaller(context.caller)) if (family.running) releaseQuiescentRun({}, family.run_id);
  }
  markTiming('recorder', true);
  return delivered;
}

/** Whether this handler must know which chat it is before resolving its paths. */
function needsWorkspaceIdentity(name: string, args: unknown): boolean {
  const input = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const relative = (value: unknown): boolean =>
    typeof value === 'string' && !isAbsoluteVirtualPath(value) && !isNativeWindowsPath(value);
  if (name === 'read') {
    const paths = Array.isArray(input['paths']) ? input['paths'] : [];
    return paths.some(relative);
  }
  if (name === 'find') return relative(input['path']);
  if (name === 'apply_patch') {
    // Codex's apply_patch surface has no cwd argument. Relative paths consume connector
    // workspace state; absolute paths are self-contained. This flag matters only when the
    // unattributed opt-in is off, because an allowed request id can own that workspace itself.
    return true;
  }
  if (name === 'exec_command') {
    // With the opt-in off, every swarm exec needs exact caller identity for workspace/process
    // ownership even when cwd is explicit. Allowed unattributed calls use a request principal.
    const workdir = input['workdir'];
    return swarmRunning() || workdir === undefined || relative(workdir);
  }
  return false;
}

/**
 * Adopts an identity established *inside* a tool call.
 *
 * The dispatcher can only resolve a caller from what the call carried, which for the prime
 * is nothing at all. The `agents` tool proves who is calling from evidence rendered after
 * that call began, and this is how that answer gets back to the layers that need it: the
 * record this call will be filed under, and the inbox attached to its result. Called only
 * from the one tool that does that work, and only with an id it has just proven.
 */
export async function adoptAgent(agent: string | null): Promise<void> {
  const context = currentCall();
  if (!context || !agent) return;
  context.agent = agent;
  // Identity adoption is intentionally pure. A handler may prove identity more strongly than
  // ingress could, but it must not also retire inbox state: the dispatcher owns exactly one ACK
  // point after the handler, where it knows whether this call is a finish retry and can apply
  // the finish-specific at-least-once rule correctly.
}

function isFinishCall(name: string, args: unknown): boolean {
  if (name !== 'agents') return false;
  if (!args || typeof args !== 'object') return false;
  return (args as Record<string, unknown>)['action'] === 'finish';
}

/**
 * A path named by a tool call, resolved against the chat's workspace when it is relative.
 *
 * Every path argument in every tool goes through here rather than calling `resolvePath`
 * directly, for two reasons. Shorthand then means the same thing in `read` as in `exec` as in
 * `apply_patch` — a model that learns it once has learned it everywhere — and the workspace is
 * learned from every absolute path a call has *proved* it can reach, so no tool has to
 * remember to teach it.
 *
 * The sandbox underneath is untouched. `resolvePath` still performs every root, containment,
 * `..` and symlink check it ever did; the workspace only supplies a prefix for a path that
 * arrived without one, before any of that runs. A chat with no workspace gets the same
 * refusal it would have got for a relative path before, which is why ambiguity here costs a
 * retry rather than reaching the wrong file.
 */
export async function validatedWorkspace() {
  return (await liveWorkspace()).workspace;
}

/** The workspace, plus the virtual path of a learned one just dropped because its folder is gone. */
async function liveWorkspace(): Promise<{ workspace: { virtual: string; real: string } | null; missing: string | null }> {
  const call = currentCall();
  const sessionId = call?.caller.sessionId;
  const externalProject = call ? externalProjectForCaller(call.caller) : undefined;
  const externalWorkspace = externalProject ? await boundLocalProjectWorkspace(externalProject) : null;
  // Session project metadata is inherited by workers for grouping; the broker's exact
  // worktree allocation must take precedence, including after a restart or revival.
  // An evicted managed broker family is not permission to use the inherited Prime project.
  // Exact-chat managed allocation/tombstone proof survives the finite broker-history window;
  // ordinary and older unmanaged workers never acquire an isolation requirement by origin.
  if (call && managedWorkerIsolationRequired(call.caller)) {
    const allocation = managedWorkerAllocationIdentity(call.caller);
    const lease = allocation && call.agent === allocation.agentId ? lookupWorkerWorkspace(allocation) : null;
    if (!lease) {
      throw new Error('WORKTREE_OWNER_UNAVAILABLE: the required isolated worker checkout has no verified owner. Relative file and command operations are blocked.');
    }
    // Cache provenance is not filesystem ownership: another process may replace the
    // directory while this worker sleeps. Recheck marker, inode and Git owner now.
    const verified = await validateWorkerWorkspaceLease(lease, getConfig().roots);
    setCurrentWorkspace(verified.workspace);
    return { workspace: verified.workspace, missing: null };
  }
  // Explicit project bindings are durable authority, even after a cwd was learned.
  // Validate first so a revoked or moved project never becomes a first-root fallback.
  const project = externalWorkspace ?? (sessionId ? await getSessionProject(sessionId) : null);
  if (project) {
    setCurrentWorkspace(project);
    return { workspace: project, missing: null };
  }
  const learned = currentWorkspace();
  if (!learned) return { workspace: null, missing: null };
  // A learned folder can be deleted while its chat sleeps. Keeping it would make every
  // relative path and every command without a workdir fail with "Not found" for that folder.
  // A folder on a server (#1469) is checked there. Only a folder that is gone is forgotten: a
  // connection that failed keeps it, and the call that needs it says why it cannot reach it.
  // What held the folder before the check: a call that learns it again meanwhile keeps its entry.
  const seen = learnedEntriesFor(learned.real);
  const name = learned.virtual.split('/').find(part => part.length > 0)?.toLowerCase();
  const server = getConfig().roots.find(root => root.remote !== undefined && root.name.toLowerCase() === name);
  const exists = server
    ? await fsForRoot(server).getMetadata(learned.real).then(meta => meta.isDirectory,
      (error: { code?: string }) => error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR')
    : await fs.stat(learned.real).then((stat) => stat.isDirectory(), () => false);
  if (exists) return { workspace: learned, missing: null };
  forgetMissingWorkspace(learned.real, seen);
  return { workspace: null, missing: learned.virtual };
}

export async function resolveIn(
  roots: Parameters<typeof resolvePath>[0],
  requested: string,
  options: { allowMissing?: boolean; base?: string | null; access?: 'read'; remote?: boolean } = {}
): Promise<Resolved> {
  // The user's own Skill folders are served only to read tools, and never become a workspace.
  if (isUserSkillVirtualPath(requested)) {
    if (options.access !== 'read') throw new SandboxError(`${requested} is a read-only Skill folder. Copy the Skill into an approved folder to change it.`);
    return (await resolveUserSkillPath(requested))!;
  }
  // An explicit adapter-supplied base beats the workspace; otherwise the workspace is the base.
  // Either way the joining happens inside `resolvePath`, ahead of validation,
  // so a `..` in the caller's text still meets `checkSegment` instead of being normalised
  // away first. Doing that join here is how a relative patch path could climb out of the
  // workspace: `posix.normalize('/root/a/../../elsewhere')` is a perfectly clean-looking
  // `/elsewhere`, and nothing downstream can tell it apart from a path that was always that.
  const workspace = await validatedWorkspace();
  const base = options.base !== undefined ? options.base : (workspace?.virtual ?? null);
  const resolveOptions = {
    ...(options.allowMissing === undefined ? {} : { allowMissing: options.allowMissing }),
    ...(options.remote === undefined ? {} : { remote: options.remote }),
    base
  };
  const resolved = await resolveLinkedSkillAlias(roots, requested, resolveOptions) ??
    await resolvePath(roots, requested, resolveOptions);
  // Absolute only: a workspace learned from a relative path would let one loose resolution
  // decide where the next loose resolution points. See workspace.ts.
  if (isAbsoluteVirtualPath(requested) || isNativeWindowsPath(requested)) await learnWorkspace(resolved);
  return resolved;
}

export interface ResolvedCwd {
  real: string;
  virtual: string;
  /** True when the caller named no folder, so the workspace or first root was used instead. */
  defaulted: boolean;
  /** Set when the folder is on a server (#1469): commands then run there over ssh. */
  remote?: RemoteFolder;
}

/**
 * The working directory a command tool may use, restricted to an approved root.
 *
 * The caller is told which folder this turned out to be, and whether it was a default,
 * because omitting `workdir` while working inside a nested project is a quiet way to run the
 * wrong build: a live run meant for `…/minecraft-web-demo` fell back to the first root and
 * rebuilt the parent Electron app instead, and nothing in the reply said so.
 */
export async function resolveCwd(ctx: ToolContext, virtualPath: string | undefined): Promise<ResolvedCwd> {
  // The chat's own folder before the first root: a command with no `workdir` should run where the
  // chat has been working, which is the whole point of the workspace and is exactly the case
  // the note above describes going wrong.
  const { workspace, missing } = await liveWorkspace();
  // Codex treats an explicitly empty workdir exactly like an omitted one.
  const provided = virtualPath !== undefined && virtualPath !== '';
  // Only a chat that is part of a sub-agent run must name its folder: there the first approved one
  // may be another agent's. Any other chat falls back as usual, even while another chat has a run
  // (2026-10-21: with one run anywhere, every new chat outside a project had its first command
  // refused). A call without a known chat stays as strict as before.
  const conversationId = currentCall()?.caller.conversationId ?? null;
  const inRun = conversationId ? currentRunId(conversationId) !== null : swarmRunning();
  if (!provided && !workspace && inRun) {
    throw new SandboxError(
      missing
        ? `WORKSPACE_REQUIRED: the folder this chat was working in (${missing}) no longer exists. Supply an explicit approved workdir before running a command.`
        : 'WORKSPACE_REQUIRED: this multi-agent chat has no proven workspace. Supply an explicit approved workdir before running a command.'
    );
  }
  const fallback = firstTaskRoot(ctx.roots);
  const target = provided ? virtualPath : (workspace?.virtual ?? (fallback ? `/${fallback.name}` : ''));
  if (!target) throw new SandboxError('No folder is approved, so there is nowhere to run');
  const resolved = await resolveIn(ctx.roots, target, { remote: true });
  const { remote } = resolved.root;
  if (remote) {
    if (!(await fsForRoot(resolved.root).getMetadata(resolved.real)).isDirectory) throw new SandboxError('workdir must be a folder');
    return { real: resolved.real, virtual: resolved.virtual, defaulted: !provided, remote };
  }
  const stat = await fs.stat(resolved.real);
  if (!stat.isDirectory()) throw new SandboxError('workdir must be a folder');
  return { real: resolved.real, virtual: resolved.virtual, defaulted: !provided };
}

// ------------------------------------------------------------------ shared args

export const pathArg = z.string().min(1).max(4096);
export const lineNumberArg = z.number().int().min(1).max(100_000_000);
export const windowIdArg = z.number().int().min(1).max(4_294_967_295);
export const imageCoordinateArg = z.number().int().min(-100_000).max(100_000);
// Zod's plain object parser strips unknown keys even though its generated JSON Schema says
// additionalProperties=false. Keep runtime validation as strict as the wire contract so a
// misspelled coordinate/crop field cannot be silently discarded.
export const pointArg = z.object({ x: imageCoordinateArg, y: imageCoordinateArg }).strict();
export const cropArg = z
  .object({
    x: z.number().int().min(0).max(100_000),
    y: z.number().int().min(0).max(100_000),
    width: z.number().int().min(1).max(100_000),
    height: z.number().int().min(1).max(100_000)
  })
  .strict();
export const mouseButtonArg = z.enum(['left', 'right', 'middle']);
// ------------------------------------------------------------------ registration

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/**
 * What a surface module is handed to register its tools with.
 *
 * Passing a small object rather than the raw `McpServer` is what keeps the two surface
 * modules from being able to diverge on the things that must not differ: every tool goes
 * through `dispatch`, every tool gets the agent key under the same condition, and every
 * capability refusal reads the same. A surface decides *which* tools exist, never how a
 * tool is wired up.
 */
export interface SurfaceRegistrar {
  ctx: ToolContext;
  caps: Capabilities;
  exposedCaps: Capabilities;
  sessionToolsLive: boolean;
  sessionToolsExposed: boolean;
  agentToolsLive: boolean;
  agentToolsExposed: boolean;
  /** Whether `find` is part of this endpoint's surface. See ToolContext.exposedFind. */
  findExposed: boolean;
  register<Schema extends z.ZodType>(
    name: string,
    config: {
      title?: string;
      description: string;
      inputSchema: Schema;
      outputSchema?: z.ZodType;
      annotations?: ToolAnnotations;
      /**
       * Opaque host metadata advertised verbatim in tools/list.
       * Never interpreted here.
       */
      _meta?: Record<string, unknown>;
    },
    handler: (args: z.output<Schema>) => Promise<ToolResult>
  ): void;
  /** Runs `fn` only while `cap` is live, and explains the refusal otherwise. */
  guarded(cap: keyof Capabilities, name: string, fn: () => Promise<ToolResult>): Promise<ToolResult>;
  /** Refusal used when a whole feature is off but its tool is still exposed. */
  featureDisabled(feature: string, setting: string): ToolResult;
  /** Names actually registered on this server, in registration order. */
  registered(): string[];
  /** Same registered handler/schema, with a fresh child recording context and inherited proof. */
  invokeNested(name: string, args: unknown, parent: CallContext): Promise<ToolResult>;
  descriptions(): Array<{ name: string; description: string }>;
}

export function createRegistrar(server: McpServer | null, ctx: ToolContext, surface: SurfaceId, observe?: (name: string, config: { description: string; inputSchema: z.ZodType; annotations?: ToolAnnotations }) => void): SurfaceRegistrar {
  const caps = ctx.caps;
  const exposedCaps = ctx.exposedCaps ?? caps;
  // These two do not follow a capability checkbox: they are whole features the user
  // switches on in the app, and neither touches the filesystem. Like the capability
  // tools they are exposed monotonically and disabled at the handler, so switching a
  // feature off does not delete a tool a cached ChatGPT snapshot still believes in.
  const sessionToolsLive = ctx.sessionTools ?? getConfig().sessions.record;
  const agentToolsLive = ctx.agentTools ?? getConfig().multiAgent.enabled;
  const sessionToolsExposed = ctx.exposedSessionTools ?? sessionToolsLive;
  const agentToolsExposed = ctx.exposedAgentTools ?? agentToolsLive;
  const findExposed = ctx.exposedFind ?? (!exposedCaps.command && exposedCaps.search);
  const names: string[] = [];
  const handlers = new Map<string, { description: string; run: (args: unknown) => Promise<ToolResult> }>();

  return {
    ctx,
    caps,
    exposedCaps,
    sessionToolsLive,
    sessionToolsExposed,
    agentToolsLive,
    agentToolsExposed,
    findExposed,
    registered: () => [...names],
    descriptions: () => [...handlers].map(([name, entry]) => ({ name, description: entry.description })),
    invokeNested(name, args, parent) {
      return dispatch(name, args, parent.caller.transportKey, parent.caller.requestId, surface, async () => {
        const entry = handlers.get(name);
        return entry ? entry.run(args) : fail('UNKNOWN_TOOL: this tool is not available on this connector.');
      }, parent);
    },
    register(name, config, unchecked) {
      names.push(name);
      const readOnly = config.annotations?.readOnlyHint === true;
      const handler: typeof unchecked = async args => reviewerRefusal(name, readOnly, args) ?? unchecked(args);
      handlers.set(name, { description: config.description, run: async args => {
        const parsed = await config.inputSchema.safeParseAsync(args);
        if (parsed.success) return handler(parsed.data);
        // Preserve the schema owner's corrective explanation for code-mode children too.
        // Zod issues omit input values; bound paths/messages and the number of diagnostics.
        const details = parsed.error.issues.slice(0, 3).map(issue =>
          `${issue.path.map(String).join('.').slice(0, 80) || 'arguments'}: ${issue.message.slice(0, 300)}`
        ).join('; ');
        return fail(`INVALID_ARGUMENTS: ${details}`);
      } });
      observe?.(name, config);
      // No identity field is ever added here. Every tool's schema is exactly what its
      // surface declared: who is calling is a fact about the conversation, established from
      // page evidence in `dispatch`, and never something the model is asked to carry.
      server?.registerTool(name, {
        ...config,
        inputSchema: toolSchema(config.inputSchema),
        ...(config.outputSchema ? { outputSchema: toolSchema(config.outputSchema) } : {})
      }, ((args: never, mcpCtx?: McpCallContext) =>
        dispatch(
          name,
          args,
          mcpCtx?.sessionId ?? null,
          requestIdOf(mcpCtx),
          surface,
          () => handler(args),
          undefined,
          ctx.setupProfileId ?? null,
          mcpCtx?.mcpReq?.signal
        )) as never);
    },
    guarded(cap, name, fn) {
      return guard(name, async () => {
        if (!caps[cap]) {
          // The effective capability can be off because Read-only overrides its checkbox.
          // Name that owner, otherwise use the same permission label as Settings.
          return fail(
            ctx.readOnly && WRITE_CAPABILITIES.includes(cap)
              ? `TOOL_DISABLED: ${name} is disabled because Read-only mode is on. Ask the user to turn Read-only off in the app, then retry.`
              : `TOOL_DISABLED: ${name} requires the "${CAPABILITY_LABELS[cap]}" permission. Ask the user to enable "${CAPABILITY_LABELS[cap]}" in the app, then retry.`
          );
        }
        return fn();
      });
    },
    featureDisabled(feature, setting) {
      return fail(
        `FEATURE_DISABLED: ${feature} is switched off in Chat On Steroids. ` +
          `Ask the user to enable "${setting}" in the app, then try again.`
      );
    }
  };
}

/** What the Goal step reviewer may run besides read-only tools: commands, to read diffs and run tests. */
const REVIEWER_TOOLS = new Set(['exec_command', 'write_stdin']);
/** The agents actions a reviewer keeps: seeing its run and finishing with its report, never starting or waking a worker. */
const REVIEWER_AGENT_ACTIONS = new Set(['status', 'finish']);

/**
 * The Goal step reviewer reviews; it does not author (#1832, Haz's review on #1879). In its own
 * chat, a tool not marked read-only is refused before it runs, and so is every agents action but
 * status and finish, so it can't have another worker write the Goal's files. Commands stay: it
 * reads diffs and runs tests with them. They are not read-only, and the Settings row and AGENTS.md
 * say so rather than promising it. A call whose chat is not known is not a reviewer's.
 */
export function reviewerRefusal(name: string, readOnly: boolean, args?: unknown): ToolResult | null {
  const call = currentCall();
  if (readOnly || REVIEWER_TOOLS.has(name) || !isReviewerConversation(call?.caller.conversationId ?? call?.lateRestrictionOwner)) return null;
  const action = name === 'agents' && args && typeof args === 'object' ? (args as { action?: unknown }).action : undefined;
  if (name === 'agents' && typeof action === 'string' && REVIEWER_AGENT_ACTIONS.has(action)) return null;
  const what = name === 'agents' ? `agents${typeof action === 'string' ? ` action=${action}` : ''}` : name;
  logInfo(`goal review: ${what} refused in the reviewer's chat, which reviews and does not change files or start workers`);
  return fail(`TOOL_DISABLED: ${what} is not available to the Goal step reviewer: it reviews the step and may run commands such as tests, ` +
    'but it does not change files or start or message workers. Report what should change instead; the Goal chat makes the changes.');
}

// ------------------------------------------------------------------ formatters

/**
 * How long a prime-role `agents` call waits for the calling chat to show its own block.
 *
 * The prime holds no credential, so this window *is* its identity, and it has to be
 * evidence from this call: a block rendered after the call began, in exactly one
 * conversation. Shorter than a join because a prime calls `agents` repeatedly during a run
 * and a join happens once, but long enough that a page reporting on its own tick lands
 * inside it. Nothing falls back to "the only chat that has been active lately".
 */
export const PRIME_EVIDENCE_MS = evidenceWindow(2_500);

/**
 * The same window for a call ChatGPT gave a request id, which is waiting for one exact
 * page record rather than for whichever block turns up.
 *
 * Two and a half seconds was measured too short for the case that matters most: a worker's
 * first `agents` call runs seconds after its tab opened, and on 2026-08-18 worker-1 was
 * told WORKER_IDENTITY_LOST at 16:33:56 with the page evidence for that very call arriving
 * at 16:34:04. The wait is event-driven and ends the instant the mate lands, so the extra
 * seconds are only ever spent by a call that was going to be refused anyway.
 */
export const IDENTITY_EVIDENCE_MS = evidenceWindow(15_000);

/**
 * A worker the app started whose chat has not reported in yet (its page proves its calls late on
 * a busy computer). Its first calls arrive unproven; waiting `SPAWN_EVIDENCE_MS` for them, and
 * saying to call again rather than to restore a connection, keeps a slow start from ending a
 * worker's task (VM, 2026-10-20: proof 138 s after the first command; the model gave up after one retry).
 */
function workerStarting(): boolean {
  return pendingWorkerSpawns().length > 0;
}
const WORKER_STARTING_REFUSAL =
  'CALLER_IDENTITY_REQUIRED: this chat is not proven yet. A sub-agent chat that has just started reports in late on a busy computer, and until it does the app cannot tell which chat made this call. No local tool was run. Call this tool again in about 30 seconds with this same app and the same arguments; repeat a few times if needed.';

/** Brief exact-proof preference before allowed Desktop calls fall back to request-scoped state. */
export const UNATTRIBUTED_DESKTOP_EVIDENCE_MS = evidenceWindow(250);

/**
 * The same window again for the two `agents` actions whose refusal cannot be retried cheaply.
 *
 * Everything else that waits for identity is asking about work it can decline and be asked
 * for again a moment later. `spawn` is not: a refused `spawn` ends the turn with
 * no run, and the model's own retry costs the user another full generation — on 2026-08-21 it
 * cost two, and the run still never started. The wait is event-driven and returns the instant
 * the page's request-id mate lands, so a longer ceiling is only ever spent by a call that was
 * going to be refused anyway; against that, the live evidence shows ids arriving twenty
 * seconds after the window that refused them. Kept well inside ChatGPT's own connector
 * timeout, so a slow proof still comes back as a spawned run rather than as a dead call.
 */
export const SPAWN_EVIDENCE_MS = evidenceWindow(30_000);

/** Splits on blank lines so a part never ends mid-sentence unless a block is huge. */
export function chunkText(text: string, size: number): string[] {
  if (text.length <= size) return [text];
  const parts: string[] = [];
  let current = '';
  for (const block of text.split(/\n{2,}/)) {
    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length <= size) {
      current = candidate;
      continue;
    }
    if (current) parts.push(current);
    if (block.length <= size) {
      current = block;
    } else {
      for (let at = 0; at < block.length; at += size) parts.push(block.slice(at, at + size));
      current = '';
    }
  }
  if (current) parts.push(current);
  return parts.length > 0 ? parts : [''];
}

/** The per-path header `read` prints. This is what `file_info` used to be. */
export function formatFileInfo(info: FileInfo): string {
  const lines = [
    `path: ${info.virtualPath}`,
    `type: ${info.type}`,
    `size: ${formatBytes(info.bytes)}`,
    `modified: ${info.modified}`,
    `created: ${info.created}`
  ];
  if (info.readOnly) lines.push('readonly: true');
  if (info.binary !== null) lines.push(`binary: ${info.binary}`);
  if (info.lines !== null) lines.push(`lines: ${info.lines}`);
  if (info.sha256) lines.push(`sha256: ${info.sha256}`);
  return lines.join('\n');
}
