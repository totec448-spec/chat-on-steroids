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
import type { Handoff, SessionEvent, ToolCallRecord } from '../../shared/session.js';
import { continuationMarkerOf, unescapeMarkdown } from '../../shared/session.js';
import { shortPath } from '../../shared/virtual-path.js';
import { formatDelta } from '../diffstat.js';
import { logInfo, logWarn } from '../logger.js';
import { getSessionProject } from '../projects.js';
import { workspaceForChat } from '../workspace.js';
import { getSession, readRecentEvents, readSessionPlan, readSessionUserRequests, saveHandoff } from './store.js';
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

const MAX_SNAPSHOT_EVENTS = 400;
const MAX_SNAPSHOT_READ_BYTES = 4 * 1024 * 1024;
const MAX_SNAPSHOT_FILES = 30;
const MAX_SNAPSHOT_COMMANDS = 12;
const MAX_SNAPSHOT_CHARS = 4_000;

export interface SnapshotProjectRoot {
  virtual?: string | null;
  real?: string | null;
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '');
}

function relativeToRoot(rawPath: string, root: string | null | undefined, caseInsensitive: boolean): string | null {
  if (!root) return null;
  const cleanPath = normalizeSlashes(rawPath);
  const cleanRoot = normalizeSlashes(root);
  if (!cleanRoot) return null;
  const cmpPath = caseInsensitive ? cleanPath.toLowerCase() : cleanPath;
  const cmpRoot = caseInsensitive ? cleanRoot.toLowerCase() : cleanRoot;
  if (cmpPath === cmpRoot) return '.';
  if (cmpPath.startsWith(`${cmpRoot}/`)) return cleanPath.slice(cleanRoot.length + 1);
  return null;
}

/**
 * Formats a recorded file change path for the handoff snapshot and returns a canonical key
 * for deduplication:
 * - Paths inside the session's project/workspace root become project-relative (`src/auth.ts`)
 *   and share one identity across virtual and native spellings.
 * - Virtual paths outside the known project keep their virtual root qualifier (`/other/src/index.ts`)
 *   so edits in a second approved root never collide with project-relative paths.
 * - Native OS home paths outside any known project collapse `C:\Users\<name>\…`, `/Users/<name>/…`,
 *   and `/home/<name>/…` to `~/…` for display while keeping distinct canonical keys.
 */
function resolveSnapshotPath(
  rawPath: string,
  projectRoot?: SnapshotProjectRoot | null
): { key: string; display: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) return { key: '', display: '' };
  const normalized = normalizeSlashes(trimmed);
  const isWindowsAbs = /^[a-z]:\//i.test(normalized);
  const isWindowsRoot = /^[a-z]:\//i.test(normalizeSlashes(projectRoot?.real ?? ''));

  const fromVirtual = relativeToRoot(normalized, projectRoot?.virtual, false);
  if (fromVirtual !== null) {
    return { key: `project:${isWindowsRoot ? fromVirtual.toLowerCase() : fromVirtual}`, display: fromVirtual };
  }

  const fromReal = relativeToRoot(normalized, projectRoot?.real, isWindowsAbs || isWindowsRoot);
  if (fromReal !== null) {
    return { key: `project:${isWindowsAbs || isWindowsRoot ? fromReal.toLowerCase() : fromReal}`, display: fromReal };
  }

  if (isWindowsAbs) {
    const winHome = /^[a-z]:\/users\/[^/]+(?:\/(.*))?$/i.exec(normalized);
    const display = winHome ? (winHome[1] ? `~/${winHome[1]}` : '~') : normalized;
    return { key: `real:${normalized.toLowerCase()}`, display };
  }
  const posixHome = /^\/(?:Users|home)\/[^/]+(?:\/(.*))?$/.exec(normalized);
  if (posixHome) {
    return { key: `real:${normalized}`, display: posixHome[1] ? `~/${posixHome[1]}` : '~' };
  }

  if (normalized.startsWith('/')) {
    // Keep the virtual root qualifier when a project root is known so files in another
    // approved root stay distinct from project-relative paths.
    const display = projectRoot?.virtual || projectRoot?.real ? normalized : shortPath(normalized);
    return { key: `virtual:${normalized}`, display };
  }
  return { key: `rel:${normalized}`, display: normalized };
}

export function formatSnapshotPath(rawPath: string, projectRoot?: SnapshotProjectRoot | null): string {
  return resolveSnapshotPath(rawPath, projectRoot).display;
}

/**
 * Compact, machine-verified appendix built strictly from recorded tool calls in the current
 * generation (after the previous handoff). Gives the replacement chat ground truth for edited
 * files and recent command outcomes without relying on the model's fading memory.
 */
export function handoffVerifiedSnapshotNotice(
  events: readonly SessionEvent[],
  sourceConversationId: string | null,
  projectRoot?: SnapshotProjectRoot | null
): { text: string; files: number; commands: number } {
  let startIndex = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.kind === 'handoff') {
      startIndex = i + 1;
      break;
    }
  }

  // Deduplicate by callId keeping the latest revision (e.g. completed process exit codes)
  // while preserving original invocation order.
  const callsById = new Map<string, ToolCallRecord>();
  const callOrder: string[] = [];
  for (let i = startIndex; i < events.length; i++) {
    const event = events[i];
    if (!event || event.kind !== 'tool_call') continue;
    const call = event.call;
    if (sourceConversationId && call.conversationId && call.conversationId !== sourceConversationId) continue;
    if (!callsById.has(call.callId)) callOrder.push(call.callId);
    callsById.set(call.callId, call);
  }

  const fileMap = new Map<string, { display: string; added: number; removed: number; approximate: boolean; deleted: boolean; order: number }>();
  const commands: string[] = [];
  let order = 0;

  for (const callId of callOrder) {
    const call = callsById.get(callId)!;
    if (call.outcome === 'ok' && call.changes?.length) {
      const isDelete = call.summary.kind === 'delete';
      for (const change of call.changes) {
        const resolved = resolveSnapshotPath(change.path, projectRoot);
        const prev = fileMap.get(resolved.key);
        fileMap.set(resolved.key, {
          display: resolved.display,
          added: (prev?.added ?? 0) + change.added,
          removed: (prev?.removed ?? 0) + change.removed,
          approximate: (prev?.approximate ?? false) || change.approximate,
          deleted: isDelete && change.added === 0 && change.removed > 0,
          order: ++order
        });
      }
    }
    if (call.tool === 'exec_command' && (call.outcome === 'ok' || call.outcome === 'process_exit_nonzero')) {
      const title = call.summary.title.trim();
      const metric = call.summary.metric?.trim();
      if (title) commands.push(metric ? `- ${title} (${metric})` : `- ${title}`);
    }
  }

  if (fileMap.size === 0 && commands.length === 0) return { text: '', files: 0, commands: 0 };

  const blocks: string[] = ['\n\nVerified tool evidence from this chat (recorded by the app, not model claims):'];

  if (fileMap.size > 0) {
    const sorted = [...fileMap.values()].sort((a, b) => b.order - a.order);
    const shown = sorted.slice(0, MAX_SNAPSHOT_FILES).map((stat) => {
      if (stat.deleted) return `- ${stat.display} (deleted)`;
      const delta = formatDelta({ added: stat.added, removed: stat.removed });
      const tag = delta ? ` (${stat.approximate ? '~' : ''}${delta})` : '';
      return `- ${stat.display}${tag}`;
    });
    if (sorted.length > MAX_SNAPSHOT_FILES) {
      shown.push(`- and ${sorted.length - MAX_SNAPSHOT_FILES} more`);
    }
    blocks.push(`Modified files (${fileMap.size}):\n${shown.join('\n')}`);
  }

  if (commands.length > 0) {
    const recent = commands.slice(-MAX_SNAPSHOT_COMMANDS);
    const hidden = commands.length - recent.length;
    const header = hidden > 0 ? `Recent commands (latest ${recent.length} of ${commands.length}):` : `Recent commands (${recent.length}):`;
    blocks.push(`${header}\n${recent.join('\n')}`);
  }

  blocks.push('Verify volatile workspace state before assuming nothing changed externally since compaction.');
  let text = blocks.join('\n');
  if (text.length > MAX_SNAPSHOT_CHARS) {
    const cut = text.lastIndexOf('\n', MAX_SNAPSHOT_CHARS - 24);
    text = `${text.slice(0, cut > 0 ? cut : MAX_SNAPSHOT_CHARS - 24)}\n[… snapshot capped …]`;
  }
  return { text, files: fileMap.size, commands: commands.length };
}

/**
 * The exact ordinary user message typed into the replacement ChatGPT conversation.
 *
 * Keep this beside the stored handoff rather than in bridge.ts: Compact & Resume has two
 * consumers of the same semantic message. The browser command types it into chat B, and Goal
 * reconstructs that chat-facing conversation from the durable session after the local session
 * has been rebound. Sharing one formatter prevents those two model contexts from drifting.
 */
export function resumeBootstrapText(summary: string, token = ''): string {
  const identity = destinationContinuationMarker(token);
  return (
    (identity ? `${identity}\n\n` : '') +
    'Continuing a Chat On Steroids session that was compacted. This is the brief the previous chat wrote about ' +
    'its own work; carry on from it rather than starting again.\n\n' +
    summary
  );
}

const MIDDLE_OMISSION_MARKER =
  '\n\n[… the middle of this brief was longer than the app carries across and was left out …]\n\n';
const SECTION_OMISSION_MARKER =
  '\n[… section trimmed — middle left out to fit budget …]\n';

interface FenceState {
  char: '`' | '~';
  len: number;
  info: string;
}

const FENCE_LINE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const MARKDOWN_HEADING = /^#{1,3}\s+\S/;
const CAPS_HEADING = /^[A-Z][A-Z0-9 /_-]{1,36}(?:\s*(?:—|–|:).*)?$/;
const CRITICAL_HEADING =
  /^(?:#{1,3}\s+)?(?:TASK|USER SPECIFICATION|CURRENT STATE|IN PROGRESS|FAILED|UNRESOLVED|NEXT|DO NOT)\b/i;

/**
 * Removes an optional leading `<analysis>...</analysis>` scratchpad emitted before the brief.
 *
 * Only a closed leading block is removed: inline mentions in prose/code and an unclosed opening
 * tag are left untouched so valid handoff content is never silently discarded.
 */
export function stripAnalysisScratchpad(text: string): string {
  const trimmed = text.trim();
  const match = /^<analysis>\s*[\s\S]*?<\/analysis>(?:\s*)/i.exec(trimmed);
  return match ? trimmed.slice(match[0].length).trim() : trimmed;
}

function advanceFence(state: FenceState | null, line: string): FenceState | null {
  const match = FENCE_LINE.exec(line.replace(/\r$/, ''));
  if (!match) return state;
  const marker = match[1]!;
  const rest = match[2]!;
  if (!state) {
    return { char: marker[0] as '`' | '~', len: marker.length, info: rest.trimEnd() };
  }
  if (marker[0] === state.char && marker.length >= state.len && rest.trim() === '') {
    return null;
  }
  return state;
}

function fenceStateAtOffset(text: string, offset: number): FenceState | null {
  let state: FenceState | null = null;
  let pos = 0;
  for (const line of text.split('\n')) {
    const nextPos = pos + line.length + 1;
    if (pos >= offset) break;
    state = advanceFence(state, line);
    pos = nextPos;
  }
  return state;
}

/**
 * Head + tail truncation that preserves line boundaries and keeps Markdown fenced code blocks
 * balanced around the omission marker.
 */
function sliceFenceSafe(text: string, maxChars: number, marker: string): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= marker.length + 8) return text.slice(0, Math.max(0, maxChars));

  const buildCut = (pad: number) => {
    const room = Math.max(8, maxChars - marker.length - pad);
    const headRoom = Math.floor(room * 0.4);
    const tailRoom = room - headRoom;

    let headEnd = headRoom;
    const headBreak = text.lastIndexOf('\n', headEnd);
    if (headBreak > headEnd - 400 && headBreak > 0) headEnd = headBreak;

    let tailStart = text.length - tailRoom;
    const tailBreak = text.indexOf('\n', tailStart);
    if (tailBreak >= 0 && tailBreak < tailStart + 400 && tailBreak + 1 < text.length) {
      tailStart = tailBreak + 1;
    }

    const head = text.slice(0, headEnd);
    const tail = text.slice(tailStart);
    const headFence = fenceStateAtOffset(text, headEnd);
    const tailFence = fenceStateAtOffset(text, tailStart);
    const closeHead = headFence ? `\n${headFence.char.repeat(headFence.len)}` : '';
    const reopenTail = tailFence ? `${tailFence.char.repeat(tailFence.len)}${tailFence.info.slice(0, 16)}\n` : '';
    return {
      assembled: `${head}${closeHead}${marker}${reopenTail}${tail}`,
      fenceOverhead: closeHead.length + reopenTail.length
    };
  };

  // Reserve room for closing/reopening fences; if a cut lands inside a wider fence than
  // budgeted, re-slice with the updated overhead until it fits so retained delimiters are never clipped.
  let pad = 32;
  let attempt = buildCut(pad);
  for (let i = 0; i < 4 && attempt.assembled.length > maxChars; i++) {
    const nextPad = Math.max(pad + 1, attempt.fenceOverhead);
    if (nextPad >= maxChars - marker.length - 8) break;
    pad = nextPad;
    attempt = buildCut(pad);
  }
  if (attempt.assembled.length <= maxChars) return attempt.assembled;

  // Pathological case (e.g. a fence wider than the remaining budget): keep only the longest
  // fence-balanced prefix before the omission marker rather than clipping a fence delimiter.
  const safePrefixRoom = Math.max(0, maxChars - marker.length);
  let safeEnd = 0;
  let pos = 0;
  let state: FenceState | null = null;
  for (const line of text.split('\n')) {
    const lineEnd = pos + line.length;
    if (lineEnd > safePrefixRoom) break;
    state = advanceFence(state, line);
    if (state === null) safeEnd = lineEnd;
    pos = lineEnd + 1;
  }
  return `${text.slice(0, safeEnd)}${marker}`.slice(0, maxChars);
}

interface BriefSection {
  heading: string;
  text: string;
  priority: 1 | 2;
}

function isSectionHeading(line: string, prevBlankOrStart: boolean): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (MARKDOWN_HEADING.test(trimmed)) return true;
  if (prevBlankOrStart && CAPS_HEADING.test(trimmed)) return true;
  return false;
}

function splitBriefSections(text: string): BriefSection[] {
  const lines = text.split('\n');
  const raw: { heading: string; lines: string[] }[] = [];
  let fence: FenceState | null = null;
  let prevBlankOrStart = true;

  for (const line of lines) {
    const insideFence = fence !== null;
    if (!insideFence && isSectionHeading(line, prevBlankOrStart)) {
      raw.push({ heading: line.trim(), lines: [line] });
    } else if (raw.length === 0) {
      raw.push({ heading: '', lines: [line] });
    } else {
      raw[raw.length - 1]!.lines.push(line);
    }
    fence = advanceFence(fence, line);
    prevBlankOrStart = line.trim() === '';
  }

  return raw
    .map((section) => ({
      heading: section.heading,
      text: section.lines.join('\n').trim()
    }))
    .filter((section) => section.text.length > 0)
    .map((section, index, all) => ({
      ...section,
      priority: (
        index === 0 ||
        index >= all.length - 2 ||
        CRITICAL_HEADING.test(section.heading)
      ) ? 2 : 1
    }));
}

function trimPriorityPass(
  sections: BriefSection[],
  priority: 1 | 2,
  targetTotal: number,
  trimmedSections: string[]
): void {
  const joinCost = Math.max(0, sections.length - 1) * 2;
  const currentTotal = () => sections.reduce((sum, s) => sum + s.text.length, 0) + joinCost;
  let excess = currentTotal() - targetTotal;
  if (excess <= 0) return;

  const candidates = sections
    .map((section, index) => ({
      index,
      section,
      floor: Math.min(section.text.length, Math.max(240, section.heading.length + SECTION_OMISSION_MARKER.length + 80))
    }))
    .filter((item) => item.section.priority === priority && item.section.text.length > item.floor);

  let remainingShrinkable = candidates.reduce((sum, item) => sum + (item.section.text.length - item.floor), 0);
  if (remainingShrinkable <= 0) return;

  for (const item of candidates) {
    if (excess <= 0 || remainingShrinkable <= 0) break;
    const shrinkable = item.section.text.length - item.floor;
    const share = Math.min(shrinkable, Math.ceil((shrinkable / remainingShrinkable) * excess));
    remainingShrinkable -= shrinkable;
    const budget = Math.max(item.floor, item.section.text.length - share);
    if (budget < item.section.text.length) {
      item.section.text = sliceFenceSafe(item.section.text, budget, SECTION_OMISSION_MARKER);
      trimmedSections.push(item.section.heading || `section-${item.index + 1}`);
      excess = currentTotal() - targetTotal;
    }
  }
}

/**
 * Keep critical sections (TASK, USER SPECIFICATION, CURRENT STATE, FAILED/UNRESOLVED, NEXT, DO NOT)
 * intact when a brief exceeds the replacement message budget by trimming large bulk sections first
 * and preserving balanced Markdown code fences.
 */
function boundBrief(text: string, maxChars: number): { text: string; truncated: boolean; trimmedSections: string[] } {
  if (text.length <= maxChars) return { text, truncated: false, trimmedSections: [] };

  const sections = splitBriefSections(text);
  if (sections.length < 3) {
    return { text: sliceFenceSafe(text, maxChars, MIDDLE_OMISSION_MARKER), truncated: true, trimmedSections: [] };
  }

  const trimmedSections: string[] = [];
  trimPriorityPass(sections, 1, maxChars, trimmedSections);
  trimPriorityPass(sections, 2, maxChars, trimmedSections);

  const joined = sections.map((s) => s.text).join('\n\n');
  if (joined.length <= maxChars) {
    return { text: joined, truncated: true, trimmedSections };
  }
  return { text: sliceFenceSafe(joined, maxChars, MIDDLE_OMISSION_MARKER), truncated: true, trimmedSections };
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
  const expected = canonical(resumeBootstrapText(summary));
  const normalized = canonical(recorded);
  return strip(normalized) === expected || strip(unescapeMarkdown(normalized)) === expected;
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
  const brief = stripAnalysisScratchpad(text);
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
  const cleaned = stripAnalysisScratchpad(input.text);
  if (!cleaned) throw new Error('A handoff cannot be empty');
  const summary = await getSession(input.sessionId);
  if (!summary) throw new Error('That session no longer exists');
  const sourceConversationId = input.sourceConversationId === undefined
    ? summary.conversationId
    : input.sourceConversationId;
  // Freeze the actual saved plan, open user steps, and verified tool snapshot with the brief.
  // A pointer to the removed session tool cannot supply them to the replacement model.
  const recentToolEvents = await readRecentEvents(input.sessionId, MAX_SNAPSHOT_EVENTS, {
    kinds: ['tool_call', 'handoff'],
    maxBytes: MAX_SNAPSHOT_READ_BYTES,
    orderByOrigin: true
  }).catch((err) => {
    logWarn(`handoff snapshot: skipped for ${input.sessionId} because reading recent events failed (${err instanceof Error ? err.message : String(err)})`);
    return [];
  });
  const projectRoot = (await getSessionProject(input.sessionId).catch(() => null))
    ?? workspaceForChat(sourceConversationId);
  const snapshot = handoffVerifiedSnapshotNotice(recentToolEvents, sourceConversationId, projectRoot);
  if (snapshot.text) {
    logInfo(`handoff snapshot: attached ${snapshot.files} modified file(s) and ${snapshot.commands} command(s) for ${input.sessionId}`);
  }
  const planNotice = handoffPlanNotice(await readSessionPlan(input.sessionId)) +
    handoffUserRequestsNotice(await readSessionUserRequests(input.sessionId)) +
    snapshot.text;
  const overhead = resumeBootstrapText('', input.continuationToken).length + planNotice.length;
  const maxBriefChars = MAX_CHATGPT_MESSAGE_CHARS - overhead;
  const bounded = boundBrief(cleaned, maxBriefChars);
  const text = bounded.text;
  const notes = [...(input.notes ?? [])];
  if (bounded.truncated) {
    const scope = bounded.trimmedSections.length ? ` (${bounded.trimmedSections.join(', ')})` : '';
    const note = `Brief trimmed from ${cleaned.length} to ${text.length} characters to fit the ${MAX_CHATGPT_MESSAGE_CHARS}-character replacement message budget${scope}.`;
    notes.push(note);
    logInfo(`handoff budget: ${note}`);
  }
  // Checked again here, and not only at the bridge route that can word the refusal well,
  // because this is the one function that writes a handoff to disk. A stub that reaches the
  // store is indistinguishable from a real brief for the rest of its life.
  const shortfall = briefShortfall(text, input.sourceTokens ?? summary.estimatedTokens);
  if (shortfall) throw new Error(shortfall);
  const sourceIndex = sourceConversationId ? summary.chatIds.indexOf(sourceConversationId) : -1;
  const handoff: Handoff = {
    version: 1,
    id: newHandoffId(),
    sessionId: input.sessionId,
    createdAt: Date.now(),
    text: text + planNotice,
    sourceEvents: input.sourceEvents ?? summary.events,
    sourceTokens: input.sourceTokens ?? summary.estimatedTokens,
    // The working folder is deliberately not here. It belongs to the durable local session
    // and moves with the session's rebind (see `moveChatWorkspace`), so writing it into the
    // brief as well would be a second, weaker copy of state the commit already carries.
    notes,
    provenance: {
      sourceConversationId,
      sourceGeneration: sourceIndex >= 0 ? sourceIndex + 1 : null,
      sourceTurnId: input.sourceTurnId ?? null,
      continuationId: handoffContinuationId(input.continuationToken)
    }
  };
  await saveHandoff(handoff);
  logInfo(`handoff ${handoff.id} prepared (${handoff.text.length} characters)`);
  return handoff;
}
