/**
 * Preparing and publishing a handoff.
 *
 * One store, one writer: the ChatGPT conversation being compacted writes its own brief as
 * its final answer, and this is where that brief is saved. The id is minted here rather
 * than taken from the text — a model that invents its own handoff id can collide with a
 * real one, overwrite it, or hand the next chat an id that resolves to somebody else's
 * brief.
 */

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Handoff } from '../../shared/session.js';
import { continuationMarkerOf, unescapeMarkdown } from '../../shared/session.js';
import { logInfo } from '../logger.js';
import { getSession, readHandoff, readSessionPlan, readSessionUserRequests, saveHandoff, sessionsRoot } from './store.js';
import type { UserRequest } from '../../shared/user-requests.js';
import { destinationContinuationMarker } from './handoff-prompt.js';
import { MAX_CHATGPT_MESSAGE_CHARS, userPromptText } from '../../shared/user-prompt.js';
import type { AgentPlan } from '../../shared/agent-plan.js';

export interface PrepareHandoffInput {
  sessionId: string;
  /** The brief itself. */
  text: string;
  notes?: readonly string[];
  /** How the recording looked when the brief was written. Defaults to the session's own counts. */
  sourceEvents?: number;
  sourceTokens?: number;
  /** Reserve the exact replacement message's framing before persisting its brief. */
  continuationToken?: string;
  /** Exact frontend/turn that authored this continuation brief. */
  sourceConversationId?: string | null;
  sourceTurnId?: string | null;
  /** Refuse rather than silently trim a locally assembled recovery packet. */
  preserveText?: boolean;
}

/** A public, non-authority id for provenance. The raw continuation token is never persisted here. */
export function handoffContinuationId(token: string | null | undefined): string | null {
  if (!token || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  return createHash('sha256').update(token, 'utf8').digest('base64url');
}

/**
 * New handoffs prove which continuation created them. Legacy handoffs have no such proof and
 * remain readable for compatibility; callers must rely on the older transaction evidence.
 */
export function handoffMatchesContinuation(
  handoff: Handoff,
  token: string,
  sourceConversationId: string,
  sourceTurnId: string | null
): boolean {
  if (handoff.version === undefined && handoff.provenance === undefined) return true;
  if (handoff.version !== 1 || !handoff.provenance) return false;
  const continuationId = handoffContinuationId(token);
  return !!continuationId &&
    handoff.provenance?.continuationId === continuationId &&
    handoff.provenance.sourceConversationId === sourceConversationId &&
    handoff.provenance.sourceTurnId === sourceTurnId;
}

function handoffPlanNotice(plan: AgentPlan | null): string {
  if (!plan?.plan.length) return '';
  const steps = plan.plan.map((step, index) =>
    `${index + 1}. [${step.status}] ${step.step}${step.details ? `\n${step.details}` : ''}`).join('\n');
  return '\n\nSaved task plan at handoff (reported progress, not verification evidence):\n' +
    (plan.explanation ? `${plan.explanation}\n` : '') + steps +
    '\nContinue the unfinished work using this plan and the brief. Report progress with update_plan.';
}

/** Steps still waiting for the person (#1695): the next chat must not assume their results. */
export function handoffUserRequestsNotice(requests: readonly UserRequest[]): string {
  const open = requests.filter(request => request.state === 'open');
  if (!open.length) return '';
  return '\n\nSteps still waiting for the person (handed over with ask_user_to_run; they run them, not you):\n' +
    // Bounded, so many open steps cannot crowd out the brief itself; status names every one.
    open.slice(0, 10).map(request => `- ${request.id}: ${request.purpose}\n  Command: ${request.command.length > 300 ? `${request.command.slice(0, 300)}…` : request.command}\n  Folder: ${request.folder}`).join('\n') +
    (open.length > 10 ? `\n- and ${open.length - 10} more` : '') +
    '\nDo not assume their results. Check them with user_request_status before relying on them.';
}

/**
 * The exact ordinary user message typed into the replacement ChatGPT conversation.
 *
 * Keep this beside the stored handoff rather than in bridge.ts: Compact & Resume has two
 * consumers of the same semantic message. The browser command types it into chat B, and Goal
 * reconstructs that chat-facing conversation from the durable session after the local session
 * has been rebound. Sharing one formatter prevents those two model contexts from drifting.
 */
function legacyResumeBootstrapText(summary: string, token = ''): string {
  const identity = destinationContinuationMarker(token);
  return (
    (identity ? `${identity}\n\n` : '') +
    (summary.startsWith('RECOVERY SOURCE: ChatGPT refused further messages because the source conversation reached its maximum length.')
      ? 'Continuing a Chat On Steroids session from its recorded history. CoS assembled this recovery packet; carry on from it rather than starting again.\n\n'
      : 'Continuing a Chat On Steroids session that was compacted. This is the brief the previous chat wrote about ' +
        'its own work; carry on from it rather than starting again.\n\n') +
    summary
  );
}

/** The complete saved brief stays intact. Near the browser's message ceiling,
 * spend fewer characters on our own introduction, leaving room for the
 * connector chip (its display name can be up to 80 characters). The threshold
 * depends only on the summary so receipt matching is independent of the token. */
const COMPACT_RESUME_FRAME_AT = MAX_CHATGPT_MESSAGE_CHARS - 2_000;
export function resumeBootstrapText(summary: string, token = ''): string {
  if (summary.length < COMPACT_RESUME_FRAME_AT) return legacyResumeBootstrapText(summary, token);
  const identity = destinationContinuationMarker(token);
  return (identity ? `${identity}\n\n` : '') +
    'Resume this CoS session from the brief below.\n\n' + summary;
}

/** The recovery builder must prioritize authored instructions over optional evidence,
 * after reserving the same plan and pending-request suffix as prepareHandoff. A
 * maximal marker length leaves room for whichever continuation token is minted. */
export async function recordedRecoveryPacketBudget(sessionId: string, token = 'x'.repeat(64), text = ''): Promise<number> {
  const notice = handoffPlanNotice(await readSessionPlan(sessionId)) +
    handoffUserRequestsNotice(await readSessionUserRequests(sessionId));
  return MAX_CHATGPT_MESSAGE_CHARS - (legacyResumeBootstrapText(text, token).length - text.length) - notice.length;
}

/** Keep TASK and NEXT / DO NOT when a brief exceeds the replacement message budget. */
function boundBrief(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '\n\n[… the middle of this brief was longer than the app carries across and was left out …]\n\n';
  const room = maxChars - marker.length;
  const headRoom = Math.floor(room * 0.4);
  const head = text.slice(0, headRoom);
  const tail = text.slice(text.length - (room - headRoom));
  const headBreak = head.lastIndexOf('\n');
  const tailBreak = tail.indexOf('\n');
  return (headBreak > headRoom - 400 ? head.slice(0, headBreak) : head) + marker +
    (tailBreak >= 0 && tailBreak < 400 ? tail.slice(tailBreak + 1) : tail);
}

/**
 * Whether a recorded user row is the exact Compact & Resume bootstrap for one stored handoff.
 *
 * ChatGPT's rendered text has historically changed ordinary indentation spaces into NBSP. One
 * Windows/DOM path then surfaced those bytes as the literal mojibake pair `Â ` (U+00C2 U+00A0)
 * in the recorder. That is presentation damage, not authored-content drift. Canonicalise only
 * those known space artifacts plus line endings. An exact comparison precedes the narrow
 * page-readback punctuation escape fallback below; deliberately do not trim/collapse
 * ordinary whitespace or normalize arbitrary Unicode, because this comparison is provenance.
 */
export function resumeBootstrapMatches(recorded: string, summary: string): boolean {
  const canonical = (value: string): string =>
    value.replace(/\u00c2\u00a0/g, ' ').replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n');
  const strip = (value: string): string => {
    const prompt = userPromptText(value) ?? value;
    const marker = continuationMarkerOf(prompt);
    const end = marker?.marker.trimEnd().length ?? 0;
    // Decode the marker independently so a marker-only escape does not rewrite literal
    // backslashes in the brief. Keep the original exact two-newline framing requirement.
    return marker?.kind === 'RESUME' && prompt === prompt.trimStart() && prompt.slice(end, end + 2) === '\n\n'
      ? prompt.slice(end + 2) : prompt;
  };
  // Pending or recorded bootstraps from older builds keep their exact old frame.
  const expected = new Set([canonical(resumeBootstrapText(summary)), canonical(legacyResumeBootstrapText(summary))]);
  const normalized = canonical(recorded);
  return expected.has(strip(normalized)) || expected.has(strip(unescapeMarkdown(normalized)));
}

/**
 * The shortest a brief may be before it is refused, for any session at all.
 *
 * Far below what the brief rules ask for — they target 10,000-30,000 tokens — because this
 * is not a quality bar. It is the line under which a document cannot be a handoff of
 * anything, whatever the session held.
 */
const MIN_BRIEF_CHARS = 200;
/** Above this much recorded context, a session's brief has real work to describe. */
const SUBSTANTIAL_SESSION_TOKENS = 20_000;
/** The floor that applies to those sessions. Still roughly a fortieth of the target. */
const MIN_SUBSTANTIAL_BRIEF_CHARS = 1_000;

/**
 * Why this text cannot be the brief for this session, or null if it can.
 *
 * Nothing downstream checks a brief. The chat that receives one has no way to tell a whole
 * handoff from the first line of one and acts on it either way, which is what makes a
 * truncated capture so much worse than a failed one. On 2026-08-23 a compaction turn was
 * declared finished 28 characters in and the app stored `TASK`, a newline and
 * `Continue implementing ` as the handoff for a session holding 455 events and 318,422
 * tokens; the replacement chat asked its own session for the handoff history, was told the
 * session had no recorded events, and rebuilt the work off the filesystem.
 *
 * The page-side settle window is what stops that happening. This is the floor underneath it,
 * and refusing here is cheap: a refused compaction leaves the user in the chat they were
 * already in, with the reason on screen and the button still there.
 */
export function briefShortfall(text: string, sourceTokens: number): string | null {
  const brief = text.trim();
  if (!brief) return 'ChatGPT answered the compaction request with nothing.';
  if (brief.length < MIN_BRIEF_CHARS) {
    return `ChatGPT wrote only ${brief.length} characters before its compaction turn looked finished, which is too little to continue any session from.`;
  }
  if (sourceTokens >= SUBSTANTIAL_SESSION_TOKENS && brief.length < MIN_SUBSTANTIAL_BRIEF_CHARS) {
    return `The brief is ${brief.length} characters for a session carrying about ${Math.round(sourceTokens / 1000)}k tokens of work, so it cannot be the whole handoff.`;
  }
  return null;
}

/** A fresh, unique handoff id. Never taken from a caller, and never from a model. */
export function newHandoffId(now: Date = new Date()): string {
  return `${now.toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
}

/** A retry can find the one prepared file even if its final WAL write never landed. */
function preparedHandoffId(token: string): string {
  if (!handoffContinuationId(token)) throw new Error('Invalid continuation token');
  // A 128-bit derived identifier is sufficient for the immutable prepared file and
  // remains distinguishable in diagnostic logs (which deliberately mask long tokens).
  return createHash('sha256').update('prepared-handoff:', 'utf8').update(token, 'utf8').digest('hex').slice(0, 32);
}

export async function readPreparedHandoff(
  sessionId: string,
  token: string,
  sourceConversationId: string,
  sourceTurnId: string | null,
  sourceGeneration: number | null
): Promise<Handoff | null> {
  const id = preparedHandoffId(token);
  // readHandoff deliberately collapses missing, unreadable and malformed files. Only
  // a genuinely missing prepared name permits a new write; never overwrite uncertain data.
  if (!/^[0-9a-z-]{8,64}$/i.test(sessionId)) throw new Error('Invalid session id');
  try {
    const stat = await fs.lstat(path.join(sessionsRoot(), sessionId, 'handoffs', `${id}.json`));
    if (!stat.isFile()) throw new Error('Prepared handoff is not a regular file');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const saved = await readHandoff(sessionId, id);
  if (!saved || saved.version !== 1 ||
      !handoffMatchesContinuation(saved, token, sourceConversationId, sourceTurnId) ||
      saved.provenance?.sourceGeneration !== sourceGeneration) {
    throw new Error('Prepared handoff could not be recovered with exact provenance');
  }
  return saved;
}

/**
 * Writes one handoff file without publishing it into the session timeline yet.
 *
 * Compact & Resume has a second durable boundary after this file: the continuation WAL
 * transition that says this exact handoff is claimable. Publishing the session `handoff`
 * event here used to cross those boundaries in the wrong order. If the WAL write then
 * failed, `summary.lastHandoffId` already advertised a brief the transaction had rejected,
 * and the retry wrote a second one. The continuation publishes the prepared file only after
 * its semantic state is durable; restart recovery repairs the tiny opposite crash window.
 */
export async function prepareHandoff(input: PrepareHandoffInput): Promise<Handoff> {
  let text = input.text.trim();
  if (!text) throw new Error('A handoff cannot be empty');
  const summary = await getSession(input.sessionId);
  if (!summary) throw new Error('That session no longer exists');
  const sourceConversationId = input.sourceConversationId === undefined
    ? summary.conversationId
    : input.sourceConversationId;
  const sourceIndex = sourceConversationId ? summary.chatIds.indexOf(sourceConversationId) : -1;
  const sourceGeneration = sourceIndex >= 0 ? sourceIndex + 1 : null;
  if (input.continuationToken) {
    if (!sourceConversationId) throw new Error('A continuation handoff needs its source conversation');
    const prepared = await readPreparedHandoff(input.sessionId, input.continuationToken,
      sourceConversationId, input.sourceTurnId ?? null, sourceGeneration);
    if (prepared) return prepared;
  }
  // Freeze the actual saved plan with the brief. A pointer to the removed session
  // tool cannot supply it to the replacement model. Budget this same snapshot once.
  const planNotice = handoffPlanNotice(await readSessionPlan(input.sessionId)) +
    handoffUserRequestsNotice(await readSessionUserRequests(input.sessionId));
  // Keep the previous conservative brief budget even when the wire formatter
  // uses its shorter introduction. Reopening a full-size saved brief must not
  // shave off more of its contents merely to make space for the connector.
  const overhead = legacyResumeBootstrapText(text, input.continuationToken).length - text.length + planNotice.length;
  const available = MAX_CHATGPT_MESSAGE_CHARS - overhead;
  if (input.preserveText && text.length > available) {
    throw new Error('handoff_context_exceeds_message_budget');
  }
  if (!input.preserveText) text = boundBrief(text, available);
  // Checked again here, and not only at the bridge route that can word the refusal well,
  // because this is the one function that writes a handoff to disk. A stub that reaches the
  // store is indistinguishable from a real brief for the rest of its life.
  const shortfall = briefShortfall(text, input.sourceTokens ?? summary.estimatedTokens);
  if (shortfall) throw new Error(shortfall);
  const handoff: Handoff = {
    version: 1,
    id: input.continuationToken ? preparedHandoffId(input.continuationToken) : newHandoffId(),
    sessionId: input.sessionId,
    createdAt: Date.now(),
    text: text + planNotice,
    sourceEvents: input.sourceEvents ?? summary.events,
    sourceTokens: input.sourceTokens ?? summary.estimatedTokens,
    // The working folder is deliberately not here. It belongs to the durable local session
    // and moves with the session's rebind (see `moveChatWorkspace`), so writing it into the
    // brief as well would be a second, weaker copy of state the commit already carries.
    notes: [...(input.notes ?? [])],
    provenance: {
      sourceConversationId,
      sourceGeneration,
      sourceTurnId: input.sourceTurnId ?? null,
      continuationId: handoffContinuationId(input.continuationToken)
    }
  };
  await saveHandoff(handoff);
  logInfo(`handoff ${handoff.id} prepared (${handoff.text.length} characters)`);
  return handoff;
}
