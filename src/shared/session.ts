/**
 * Types for the session recorder, compaction and the multi-agent broker.
 *
 * Shared by the main process, the renderer and — in JSON form — the Chrome extension.
 * No runtime logic here beyond a couple of pure helpers the UI and the recorder must
 * agree on exactly.
 */
import { workerOwnTask } from './worker-brief.js';
import { textBefore } from './text-cut.js';

/** Where an event came from. The extension is untrusted UI observation; mcp is ours. */
export type EventSource = 'extension' | 'mcp' | 'app';

/**
 * How long the native Active badge keeps showing a chat as working after its last activity.
 *
 * Deliberately longer than the recovery window below, and this is the whole point of them being
 * two constants rather than one. They answer different questions. Recovery asks "has this chat
 * been quiet long enough that its page needs putting back together?", and two minutes is the
 * answer that was measured. The badge answers "is this chat still the one doing something?",
 * which stays true across the reload that the first question triggers — a page being reloaded on
 * the app's own instruction is a chat mid-repair, not an idle one.
 *
 * Sharing the two-minute duration made the badge go dark first and the reload arrive afterwards:
 * the label expired exactly on the boundary while the browser action still had the sweep and the
 * extension's alarm ahead of it. A user watching that sees a chat go idle and then, half a minute
 * later, reload itself for no visible reason. One minute of headroom covers both hops.
 */
export const CHAT_ACTIVE_MS = 3 * 60_000;

/** The inactivity window after which exact-chat browser recovery reloads an open turn once. */
export const CHAT_SILENCE_MS = 2 * 60_000;

/**
 * How a ChatGPT turn ended.
 *
 * Deliberately more than "done" and "failed". Guessing "output limit reached" for
 * every unexplained stop is exactly the fake precision this project avoids, so an
 * unexplained stop stays `interrupted` or `unknown` unless ChatGPT actually said why.
 */
export type TurnOutcome =
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'interrupted'
  | 'stalled'
  | 'unknown';

export const TURN_OUTCOME_LABELS: Record<TurnOutcome, string> = {
  completed: 'completed',
  failed: 'failed with a visible error',
  stopped: 'stopped by the user',
  interrupted: 'interrupted before it finished',
  stalled: 'stalled — no visible progress',
  unknown: 'ended for an unknown reason'
};

/**
 * Text stored in an event, with an explicit note when it was cut.
 *
 * The inline copy is bounded so the JSONL stays readable and one huge command output
 * cannot push a line past the reader's limit. Nothing is actually lost by that: when
 * the text is cut, the full redacted original is written beside the log as an asset
 * and named here, so recovery reads the whole thing. `truncated` therefore means
 * "not all of it is in this line", never "the rest is gone".
 */
export interface StoredText {
  text: string;
  /** True when the original was longer than the per-event cap. */
  truncated: boolean;
  /** Length of the original, so a summary can say what it lost. */
  chars: number;
  /** Asset holding the complete redacted text, present only when truncated. */
  assetId?: string;
  /**
   * Digest of the complete text, for events whose identity has to survive being cut.
   *
   * Written for messages, which are the events a reloaded page reports again and which
   * must therefore be recognisable as ones already stored. `text` alone cannot do that
   * once it has been capped, and a length plus a head cannot tell two answers apart that
   * begin the same way — the exact case ChatGPT's reused turn ids produce.
   */
  digest?: string;
}

/** A screenshot or other binary kept beside the log rather than inside it. */
export interface AssetRef {
  id: string;
  mimeType: string;
  bytes: number;
  /** Present only for images. */
  width?: number;
  height?: number;
}

export interface SessionImageStorageInfo {
  sessionId: string;
  usedBytes: number;
  limitBytes: number;
  imageBytes: number;
  textBytes: number;
}

/** Recording-asset storage is global; cleanup never changes the configured ceiling. */
export interface ImageStorageInfo {
  /** All bytes charged to the global session-asset quota, including preserved non-image assets. */
  usedBytes: number;
  limitBytes: number;
  /** Usage within the requested chat when inspected from a chat (#2198). */
  session?: SessionImageStorageInfo;
}

export interface ImageStorageClearResult extends Omit<ImageStorageInfo, 'usedBytes'> {
  /** Global bytes used after cleanup, or `null` when a post-cleanup global recount fails. */
  usedBytes: number | null;
  /** Physical bytes removed by this explicit user operation. */
  freedBytes: number;
  removedFiles: number;
}

/**
 * `oldest-gib` and `all` remove images only across all chats. `old-chats-gib` empties whole chats
 * unused for a week, oldest first, of images and long texts until about 1 GiB is free (#1406).
 * `session-images` and `session-texts` target only one chat (#2198).
 */
export type ImageStorageClearMode = 'oldest-gib' | 'all' | 'old-chats-gib' | 'session-images' | 'session-texts';

/** The recording storage sizes Settings offers, in GiB. The first is the default. */
export const RECORDING_STORAGE_LIMITS_GIB = [2, 5, 10, 20, 50] as const;
export type RecordingStorageLimitGiB = (typeof RECORDING_STORAGE_LIMITS_GIB)[number];
export const DEFAULT_RECORDING_STORAGE_GIB: RecordingStorageLimitGiB = 2;

/** Compact human-readable presentation of one tool call. */
export interface ActivitySummary {
  /** Short verb phrase: "Edited src/main/mcp/server.ts". */
  title: string;
  /** Optional qualifier: "lines 200–420", "30 matches". */
  detail?: string;
  /** Optional right-aligned metric: "+18 −4", "✓ 4.8s", "✕ exit 1". */
  metric?: string;
  /**
   * An exec the app recorded as having ended (exit 0, not timed out): its `✓ <duration>` is the
   * command's own. A `✓ <duration>` without this flag may be the yield window of a command that
   * was still running (recorded before the app kept that state), so the browser hides it (#2239).
   */
  ended?: true;
  tone: 'neutral' | 'good' | 'bad' | 'warn';
  /** Family the entry belongs to, for icons and filtering. */
  kind:
    | 'edit'
    | 'create'
    | 'delete'
    | 'move'
    | 'read'
    | 'search'
    | 'browse'
    | 'run'
    | 'process'
    | 'screen'
    | 'input'
    | 'clipboard'
    | 'session'
    | 'agent'
    | 'other';
}

export interface FileChange {
  path: string;
  added: number;
  removed: number;
  /** True when the counts come from a bounded heuristic rather than a full diff. */
  approximate: boolean;
  /** Immutable before/after text from this exact tool call, stored beside its session log. */
  reviewAssetId?: string;
  /** Why no review was kept for this change, so the UI can say so instead of offering nothing. */
  reviewUnavailable?: 'too-large' | 'not-kept';
}

/** The latest recorded edit of a path within the selected chat's local project. */
export interface ChatEdit {
  path: string;
  callId: string;
  index: number;
  position: number;
  state: 'changed' | 'deleted' | 'missing' | 'unavailable';
  reviewable: boolean;
}

export interface ChatEdits {
  rows: ChatEdit[];
  limited: boolean;
}

/** Historical edit evidence, independent of the current Git working tree. */
export interface ToolEditReview {
  callId: string;
  changeIndex: number;
  path: string;
  added: number;
  removed: number;
  baseText: string;
  currentText: string;
}

/** Only `tool_internal_error` is a connector defect. */
export type ToolOutcome = 'ok' | 'process_exit_nonzero' | 'tool_rejected' | 'tool_execution_error' | 'tool_internal_error';

/**
 * How confident the recorder is that this call belongs to the session it landed in.
 *
 * Four grades, strongest first. `agent` is caller identity. `turn` is per-call evidence
 * out of the page's own message model, or a connector block it drew. `generation` is the
 * one ChatGPT chat that was demonstrably mid-turn when the call arrived. `inferred` means
 * nothing identified the caller — those calls are stored in the unattributed stream rather
 * than guessed into somebody's history. The extension refuses to rewrite ChatGPT's UI for
 * an inferred call.
 */
export type CallAttribution =
  | 'request_id'
  | 'unattributed'
  | 'superseded'
  | 'turn'
  | 'agent'
  | 'generation'
  | 'inferred';

/**
 * What each grade of attribution actually rests on, in the words shown to the user.
 *
 * Deliberately not interchangeable. `agent` is caller identity: a key only that agent
 * holds, bound to a chat the app itself opened. `turn` is the page having shown a
 * connector block — good evidence about which conversation made *a* connector call, but
 * the collapsed row does not name the connector, so it is a match rather than an identity.
 *
 * `generation` is weaker again and is stated as what it is. The connector belongs to a
 * ChatGPT account rather than to a browser, so a chat being mid-turn here does not prove
 * this call came from here rather than from the same account on a phone. It is used
 * because the alternative measured worse in practice by a wide margin: requiring per-call
 * page evidence sent roughly half of one session's own work into `Unattributed activity`,
 * and a record that is missing half the work is not more truthful than one that says how
 * it placed each call.
 *
 * `inferred` is on the records in the unattributed stream, which is where everything else
 * goes rather than being guessed into somebody's history.
 */
export const ATTRIBUTION_LABELS: Record<CallAttribution, string> = {
  request_id: 'exact request id',
  unattributed: 'request id not resolved',
  superseded: 'retired conversation',
  agent: 'agent key',
  turn: 'tool block on the page',
  generation: 'the only chat generating',
  inferred: 'not placed in a chat'
};

export interface ToolCallRecord {
  /** Internal code-mode invocation: retained for audit, never a separate model exchange. */
  nested?: boolean;
  /** Child lifetime, independent of the initial tool response and output delivery. */
  process?: { sessionId: string; completedAt?: number; exitCode?: number | null; durationMs?: number; benignExit?: boolean };
  /** Recorded model evidence, when known; absence is not the current picker selection. */
  model?: string;
  reasoningEffort?: ReasoningEffort;
  callId: string;
  tool: string;
  attribution: CallAttribution;
  /** Normalized inbound HTTP x-request-id, retained for forensic correlation. */
  requestId: string | null;
  /** Recorded conversation; generation placement is provisional and never caller proof. */
  conversationId: string | null;
  /** Exact, provisional, unresolved or deliberately retired recording placement. */
  attributionMethod: 'request_id' | 'unattributed' | 'superseded' | 'generation';
  /** Native request that anchored a verified host conversation-metadata correlation. */
  providerSessionAnchor?: string;
  /** Exact arguments as JSON. Cut inline past the cap, with the whole text in an asset. */
  args: StoredText;
  result: StoredText;
  outcome: ToolOutcome;
  durationMs: number;
  summary: ActivitySummary;
  /** Files this call demonstrably changed, with line counts where computable. */
  changes?: FileChange[];
  assets?: AssetRef[];
  /** Image assets explicitly removed from local recording storage; same-call replay cannot restore them. */
  retiredImageAssetIds?: string[];
  /**
   * This call was the caller's last word: a worker's successful finish report. Recorded so
   * the session itself, not only the in-memory swarm, knows the worker stopped working here.
   */
  endsActivity?: true;
}

export type MessageState = 'streaming' | 'final';

/**
 * A source ChatGPT cites in a reply, as its citation pill holds it: `index` is the position in the
 * reply's `content_references`, which an inline `:chatgpt-content-reference{index="…"}` names.
 * The first source is the one the pill shows; the rest are the "+N" its card pages through.
 */
export interface MessageReference {
  index: number;
  sources: Array<{ title: string; url: string; source?: string; date?: number; snippet?: string }>;
}

export const MAX_MESSAGE_REFERENCES = 32;
export const MAX_REFERENCE_SOURCES = 8;
/**
 * Characters of titles, links, source names and snippets one reply's references may hold in all.
 * The per-field limits alone allowed megabytes per message revision; this bounds it whatever they are.
 */
export const MAX_REFERENCES_CHARS = 32_000;

/** Revalidates references that crossed from the page: bounded, http(s) links only, anything else dropped. */
export function messageReferences(value: unknown): MessageReference[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const text = (item: unknown, max: number): string =>
    typeof item === 'string' ? item.replace(/\s+/g, ' ').trim().slice(0, max) : '';
  const out: MessageReference[] = [];
  const indexes = new Set<number>();
  let budget = MAX_REFERENCES_CHARS;
  for (const entry of value.slice(0, MAX_MESSAGE_REFERENCES)) {
    if (!entry || typeof entry !== 'object') continue;
    const { index, sources } = entry as { index?: unknown; sources?: unknown };
    if (!Number.isInteger(index) || (index as number) < 0 || (index as number) > 9999 || indexes.has(index as number) || !Array.isArray(sources)) continue;
    const kept: MessageReference['sources'] = [];
    for (const source of sources.slice(0, MAX_REFERENCE_SOURCES)) {
      if (!source || typeof source !== 'object') continue;
      const { title, url, source: name, date, snippet } = source as { title?: unknown; url?: unknown; source?: unknown; date?: unknown; snippet?: unknown };
      const link = text(url, 2000);
      if (!/^https?:\/\/[^\s]+$/i.test(link)) continue;
      const label = text(name, 80), summary = text(snippet, 300), heading = text(title, 300) || link;
      const size = heading.length + link.length + label.length + summary.length;
      if (size > budget) break;
      budget -= size;
      const published = typeof date === 'number' && Number.isFinite(date) && date > 0 && date < 1e13 ? Math.round(date) : undefined;
      kept.push({ title: heading, url: link, ...(label ? { source: label } : {}),
        ...(published ? { date: published } : {}), ...(summary ? { snippet: summary } : {}) });
    }
    if (!kept.length) continue;
    indexes.add(index as number);
    out.push({ index: index as number, sources: kept });
  }
  return out.length ? out : undefined;
}

/** A tool call still running for a chat, as its live caption names it. */
export interface RunningToolActivity {
  /** Present-tense summary built from the call's own arguments, e.g. "Running git status". */
  title: string;
  /** The kind its finished row will have, so the live row wears the same icon. */
  kind: ActivitySummary['kind'];
  since: number;
}

/** A persisted launch acknowledgement never proves that its child is still alive. */
export function toolCallSummary(call: Pick<ToolCallRecord, 'tool' | 'summary'>): ActivitySummary {
  return call.tool === 'exec_command' && call.summary.metric === 'running'
    ? { ...call.summary, metric: 'started' } : call.summary;
}

/** Rendering, identity and process-status revisions are cursors, not new work. */
export function workSequence(event: SessionEvent): number {
  if (event.kind === 'user_message') return event.contentSeq ?? event.origin ?? event.seq;
  if (event.kind === 'assistant_message') return event.contentSeq ?? event.finalContentSeq ?? event.origin ?? event.seq;
  if (event.kind === 'page_tool') return event.contentSeq ?? event.origin ?? event.seq;
  return event.kind === 'tool_call' ? event.origin ?? event.seq : event.seq;
}

/** A historical sighting without a provider-authored time proves no new human question. */
export function humanQuestionAuthoredAfter(event: SessionEvent, since: number): boolean {
  if (event.kind !== 'user_message' || event.automatic === true) return false;
  const authored = event.authoredAt ?? (event.historyOnly ? undefined : event.time);
  return authored !== undefined && Number.isFinite(authored) && authored > since;
}

/** Reads current outcomes and only self-proving legacy `error` rows; ambiguous legacy errors abstain. */
export function normalizedToolOutcome(
  call: Pick<ToolCallRecord, 'tool' | 'summary'> & { outcome: unknown }
): ToolOutcome | null {
  if (
    call.outcome === 'ok' ||
    call.outcome === 'process_exit_nonzero' ||
    call.outcome === 'tool_rejected' ||
    call.outcome === 'tool_execution_error' ||
    call.outcome === 'tool_internal_error'
  ) {
    return call.outcome;
  }
  if (call.outcome === 'rejected') return 'tool_rejected';
  if (
    call.outcome === 'error' &&
    (call.tool === 'exec_command' || call.tool === 'write_stdin') &&
    /^✕ exit -?\d+$/.test(call.summary.metric ?? '')
  ) {
    return 'process_exit_nonzero';
  }
  return null;
}

interface BaseEvent {
  /** Selection verified for this exact delivered native message, never enqueue intent. */
  model?: string;
  reasoningEffort?: ReasoningEffort;
  /** 1-based, strictly increasing within a session. Ordering never relies on time. */
  seq: number;
  time: number;
  /** Provider timestamp for transcript presentation, independent of local activity. */
  authoredAt?: number;
  /** Read projection: owning start outside this page, or null for an unowned row. */
  turnOrigin?: number | null;
  source: EventSource;
  /** Multi-agent attribution. Absent when no swarm is running. */
  agent?: string;
  /** ChatGPT's own turn id when the extension could read it. */
  turnId?: string;
}

export type SessionEvent =
  | (BaseEvent & { kind: 'session_start'; conversationId: string | null; title: string })
  | (BaseEvent & {
      kind: 'user_message';
      message: StoredText;
      messageId?: string;
      /** Exact app outbox identity, attached after a tool handout or proven native delivery. */
      inputId?: string;
      /** #1826: the message was a run of the chat's schedule, due then, and sent late when `late`. */
      scheduled?: { dueAt: number; late: boolean };
      /** Sent by the person from elsewhere: a reply to a Telegram notification (Haz on #1990). */
      via?: 'telegram';
      /** Tool handout remains unconfirmed until a later exact invocation proves receipt. */
      inputDelivery?: 'offered' | 'confirmed';
      /** Original app-authored text, excluding transport-only control instructions. */
      authoredText?: string;
      /** Estimated token weight of the complete native payload actually sent to ChatGPT. */
      wireTokenEstimate?: number;
      /** Native badge on this exact user message. Missing means unobserved; null means absent. */
      reaction?: string | null;
      /** Its parent in ChatGPT's message tree ("root" for a chat's first question), as first seen. */
      parentId?: string;
      /** Edit & resubmit (#365): the question this one is a later version of, in ChatGPT's own edit. */
      replaces?: string;
      /** The app acknowledged this exact edit; read-time inference cannot revoke its replacement link. */
      replacesConfirmed?: true;
      /** A Goal or Loop follow-up its page typed: the app's message, not the person's (#1655). */
      automatic?: true;
      attachments?: import('./input.js').InputAttachment[];
      assets?: AssetRef[];
      /** Image assets explicitly removed from local recording storage; same-message replay cannot restore them. */
      retiredImageAssetIds?: string[];
      /** Overflow text assets explicitly removed from local recording storage; same-message replay cannot restore them. */
      retiredTextAssetIds?: string[];
      /** First sequence assigned to this stable website message; revisions keep this anchor. */
      origin?: number;
      /** Seen only in history, without live authorship proof. Local sighting time is not authorship. */
      historyOnly?: true;
      /** Store-owned authored-content revision; metadata and rehydration preserve it. */
      contentSeq?: number;
      /** ChatGPT conversation id that observed this message, scoping multi-chat/rotated echo matching. */
      conversationId?: string;
    })
  | (BaseEvent & {
      kind: 'assistant_message';
      message: StoredText;
      /**
       * Stable ChatGPT website identity used by the local canonical store.
       *
       * For streaming commentary this is an exact tuple of ChatGPT's parent/working-turn/
       * turn-exchange ids when those are available, so it remains stable even if React rotates
       * the child text-message UUID before the thought row mounts. Older page shapes with a
       * proven thought parent may use that thought `message.id`; a text object with no stronger
       * relation uses its own ChatGPT message id. Local turn ids, text prefixes and DOM
       * positions do not participate in this identity.
       */
      messageId?: string;
      /** ChatGPT's canonical rendered representation captured from the page. */
      renderedHtml?: StoredText;
      /** Public provider object UUID. Evidence for identity drift; not a canonical key or turn owner. */
      providerMessageId?: string;
      /**
       * The model ChatGPT's server says produced this reply (`resolved_model_slug`). Proof for
       * counting sends per model; deliberately not `model`, which drives token attribution.
       */
      resolvedModel?: string;
      /** Sources the reply cites inline, from ChatGPT's page model. */
      references?: MessageReference[];
      state?: MessageState;
      /** Compatibility mirror for older consumers; equivalent to state === 'final'. */
      final: boolean;
      /** ChatGPT withdrew this unfinalized streaming message from the turn before completing it. */
      retracted?: true;
      /** This exact stable reply was proven terminal and may enter Goal policy. */
      goalEligible?: boolean;
      /** Store-owned sequence of the latest final text/state change; rendering/metadata cannot advance it. */
      finalContentSeq?: number;
      /** Local acceptance time of final content; provider time can predate its last tools. */
      finalObservedAt?: number;
      /** Store-observed streaming-to-final boundary; first-seen finals have no proven settlement order. */
      settledAtSeq?: number;
      /** First sequence assigned to this logical message; later revisions keep this anchor. */
      origin?: number;
      /** Store-owned text/state revision, including interim progress before the final. */
      contentSeq?: number;
      /** Overflow text assets explicitly removed from local recording storage; same-message replay cannot restore them. */
      retiredTextAssetIds?: string[];
    })
  | (BaseEvent & {
      /** ChatGPT-native generated media, independent of assistant prose and local MCP calls. */
      kind: 'native_image';
      /** Exact provider message UUID that owns this output. */
      messageId: string;
      /** Stable non-secret id from the typed sediment image pointer. */
      providerAssetId: string;
      providerRole: 'tool' | 'assistant';
      providerChannel?: 'final';
      /** Exact typed provider lifecycle for this image payload; it is not a turn boundary. */
      providerStatus?: 'in_progress' | 'finished_successfully';
      /** Provider-declared source geometry, used only to reserve truthful layout space. */
      width?: number;
      height?: number;
      /** Locally retained preview geometry and content-addressed bytes, when capture succeeded. */
      previewWidth?: number;
      previewHeight?: number;
      previewStatus: 'pending' | 'available' | 'unavailable';
      previewError?: 'not_loaded' | 'ambiguous' | 'tainted' | 'oversized' | 'invalid' | 'quota' | 'session_quota' | 'removed';
      asset?: AssetRef;
      /** First sequence assigned to this exact provider-message/asset tuple. */
      origin?: number;
    })
  /**
   * One visible ChatGPT commentary item, as it stood when this snapshot was taken.
   *
   * `progressId` is the identity of the *logical* item — one caption block the page keeps
   * growing — not of the snapshot. ChatGPT re-lays-out, reparents, shrinks and redraws that
   * block many times inside a turn, and treating each redraw as a new event is what put the
   * same sentence on screen a dozen times, split across duplicate rows. So a later snapshot
   * of the same item supersedes the earlier one instead of following it: readers keep the
   * newest text at the *earliest* record's position, which is both where the commentary
   * belongs chronologically and the only way one caption stays one row.
   *
   * `origin` names the seq of that earliest record, so a reader working from a cursor can
   * still place a supersession whose anchor it has already consumed. Both are optional: an
   * event written before this model existed, or by a page whose commentary had no readable
   * identity, is still a plain standalone caption.
   */
  | (BaseEvent & { kind: 'progress'; message: StoredText; progressId?: string; origin?: number;
      /** Set by foldProgress: when its newest update came; `time` stays when it began. */
      updatedAt?: number; reason?: 'helper_stop_unverified'; finishControl?: { state: 'released' | 'notified' | 'decision'; conversationId: string; revision?: string; inputRevision?: string; workSeq?: number } })
  /**
   * Visible ChatGPT-native tool activity that never passed through this MCP server.
   *
   * `messageId` is ChatGPT's own thought/message identity for the activity. The rendered row
   * may be replaced entirely and its label may change from "Inspecting" to "Inspected";
   * neither affects identity. `origin` names the seq of the first record of that site object,
   * for readers working from a cursor that has already consumed it.
   */
  | (BaseEvent & { kind: 'page_tool'; messageId: string; label: string; origin?: number; contentSeq?: number })
  /**
   * `detail` names an app-authored reopening: the page reported this turn ended, and a tool
   * call under the same server turn then proved it had not. Absent on the page's own starts.
   */
  | (BaseEvent & { kind: 'turn_start'; detail?: string })
  | (BaseEvent & { kind: 'turn_end'; outcome: TurnOutcome; detail?: string; reason?: 'thinking_failed'; providerMessageId?: string;
      /** The user sent a message into this running answer and ChatGPT carried the response on into the next turn (#1301). */
      continued?: true })
  /**
   * `retryAt` is the first time ChatGPT said a blocking history limit may be retried, kept for the
   * timeline to show. The live hold follows each newer deadline; this one is never an authority.
   */
  | (BaseEvent & { kind: 'chat_error'; message: StoredText; recoverable?: boolean; blocking?: boolean; retryAt?: number; reason?: 'thinking_failed' | 'stream_gone' })
  | (BaseEvent & { kind: 'tool_call'; call: ToolCallRecord; origin?: number })
  /**
   * An app-authored line. `continuation` names the Compact & Resume it is about, so the
   * timeline can fold the note into that compaction's one row instead of showing it loose.
   */
  /** `key` and `args` (src/shared/app-notes.ts) let the timeline show the note in the person's language; `message` stays the English record. */
  | (BaseEvent & { kind: 'note'; message: StoredText; continuation?: string; key?: string; args?: string[] })
  /**
   * A message routed between agents.
   *
   * Recorded twice and deliberately so: once in the sender's session when the broker
   * accepts it, once in the recipient's when the recipient acknowledges it. Without the
   * second one a worker's report would exist only in the worker's own history and the
   * volatile queue, so compacting the prime — the whole point of Compact & Resume while
   * workers keep running — would silently omit everything the workers had told it.
   * `messageId` is stable across both, so the pair can be matched and re-offers of the
   * same message never produce a second record.
   */
  | (BaseEvent & {
      kind: 'agent_message';
      messageId: string;
      from: string;
      to: string;
      /** Prime-family reply address for a cross-family message. */
      fromRunId?: string;
      message: StoredText;
      delivery: 'sent' | 'delivered';
    })
  | (BaseEvent & {
      kind: 'handoff';
      handoffId: string;
      chars: number;
      /** What triggered it: manual compaction, resume, or an automatic suggestion. */
      reason: string;
      /** The Compact & Resume run that saved it, so its timeline row can claim it (#1215). */
      continuation?: string;
    });

export type SessionEventKind = SessionEvent['kind'];

/**
 * The marker Compact & Resume puts at the head of the two prompts it types itself: the brief
 * request in the source chat and the bootstrap in its replacement. Group 1 says which, group
 * 2 is the continuation token that ties the pair together. Mirrors `CONTINUATION_MARKER` in
 * `extension/content.js`, which cannot import; the renderer uses this one to fold a
 * compaction's three rows into one.
 */
export const CONTINUATION_MARKER = /^\s*\[\[CLF-(HANDOFF|RESUME):([A-Za-z0-9_-]{16,64})\]\](?:\s|$)/;

/** Page readback may escape ASCII punctuation. Letters and digits cannot be escaped. A message
 * that mentions an app is stored as Markdown, so the marker's line ends in a hard break (`\`).
 * Keep this grammar in sync with markedAs() in the unbundled extension/content.js. */
const CONTINUATION_MARKER_ESCAPED = /^\s*(?:\\?\[){2}CLF\\?-(HANDOFF|RESUME)\\?:((?:[A-Za-z0-9]|\\?[_-]){16,64})(?:\\?\]){2}\\?(?:\s|$)/;

/**
 * Undo one layer of ASCII-punctuation escaping in page readback only. Callers try exact
 * text first; authored Send instructions and ordinary user-message receipts remain unchanged.
 */
export function unescapeMarkdown(value: string): string {
  // A backslash before a line break is the composer's Markdown hard break (see asTyped in
  // shared/user-prompt.ts); ASCII punctuation is the other escape the page applies, and an
  // indented line's first space comes back as `&#x20;` (#821).
  return value.replace(/\\\r?\n/g, '\n').replace(/\\([!-/:-@[-`{-~])/g, '$1').replace(/(^|\n)&#x20;/g, '$1 ');
}

/** The continuation marker at the head of `text`, as typed or as the composer escaped it. */
export function continuationMarkerOf(text: string | null | undefined):
  { kind: 'HANDOFF' | 'RESUME'; token: string; marker: string } | null {
  const value = typeof text === 'string' ? text : '';
  const match = CONTINUATION_MARKER.exec(value) ?? CONTINUATION_MARKER_ESCAPED.exec(value.slice(0, 200));
  if (!match) return null;
  return { kind: match[1] as 'HANDOFF' | 'RESUME', token: match[2]!.replace(/\\/g, ''), marker: match[0] };
}

/**
 * An event before the store assigns its sequence number.
 *
 * Written as a distributive conditional because a plain Omit over a union keeps only
 * the keys every member shares, which would silently reduce every event to its base
 * fields and let a caller append a tool_call with no call in it.
 */
export type NewSessionEvent = SessionEvent extends infer Event
  ? Event extends SessionEvent
    ? Omit<Event, 'seq'>
    : never
  : never;

/**
 * How a chat came to exist, when this app is the one that opened it.
 *
 * Recorded when the extension acknowledges that it typed the bootstrap into a fresh
 * tab, which is the first and only moment at which the app can connect the command it
 * queued to the conversation that command became.
 */
export interface SessionOrigin {
  kind: 'resume' | 'worker' | 'helper' | 'desktop';
  /** The session this chat continues. Null when the source session no longer exists. */
  fromSessionId: string | null;
  /** Agent id for a worker chat ("worker-1"). Null for a resume. */
  agentId: string | null;
  /** The worker's task, verbatim from `agents action=spawn`. Empty for a resume. */
  task: string;
  /** Optional worker role preset when created with a preset (`general`, `explorer`, ...). */
  workerPreset?: WorkerRolePreset;
  /**
   * Branch in new chat (#482): the ChatGPT chat and exact native reply this chat was branched
   * from, with `fromSessionId` naming the source session. Presentation only; nothing carries over.
   */
  branchOf?: { conversationId: string; messageId: string };
}

/** Historical presentation projected from an accepted broker snapshot; grants no worker authority. */
export interface WorkerAssignmentSummary {
  conversationId: string;
  agentId: string;
  label: string;
  task: string;
  workerPreset?: WorkerRolePreset;
  recordedAt: number;
}

const RESUMED_PREFIX = 'Resumed · ';

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${textBefore(flat, max - 1).trimEnd()}…` : flat;
}

/**
 * The name to give a chat this app opened, in place of its bootstrap prompt.
 *
 * A resumed or worker chat opens with a long instruction this app typed itself, and
 * the ordinary "name a session after the first thing the user said" rule turned that
 * instruction into the session's name. The result was a list of near-identical rows
 * reading `Continue the previous ChatGPT ...` and `You are worker agent "worker-1"...`
 * with nothing in them to say which run a row belonged to. The command that opened the
 * chat already knows what the chat is for, so the name comes from there instead.
 */
export function originTitle(origin: SessionOrigin, source: string | null): string {
  if (origin.kind === 'desktop') return source || 'New chat';
  if (origin.kind === 'helper') return 'Task helper';
  if (origin.kind === 'worker') {
    const who = origin.agentId ?? 'worker';
    // Its own task: the run's shared context opens every worker's brief alike.
    const task = clip(workerOwnTask(origin.task, origin.workerPreset ?? 'general'), 60);
    return task ? `${who} · ${task}` : who;
  }
  // A resumed chat is itself resumable, and often is. Stacking the prefix each time
  // would bury the part of the name that identifies the work.
  const from = clip((source ?? '').replace(new RegExp(`^(?:${RESUMED_PREFIX})+`), ''), 80);
  return from ? `${RESUMED_PREFIX}${from}` : 'Resumed session';
}

export interface SessionSummary {
  /** Rebuildable transcript boundaries; no message bodies or execution authority. */
  timelineTurns?: import('./chronology.js').TimelineTurns;
  /** Rebuildable request-to-turn proof from recorded MCP calls, never a caller permission. */
  requestTurns?: import('./chronology.js').RequestTurns;
  /** Rebuildable native question boundary; tool-result instructions never replace it. */
  nativeQuestion?: { messageId: string; origin: number } | null;
  /** Durable naming authority; absent only on legacy recordings. */
  titleSource?: 'fallback' | 'provider' | 'manual';
  /**
   * While the user's own name is shown (`titleSource: 'manual'`), the title the app would show
   * otherwise, kept current, so clearing the name brings back ChatGPT's present title (#1107).
   */
  autoTitle?: { title: string; source: 'fallback' | 'provider' };
  /** Latest proven native picker selection; scoped to its frontend, never worker creation intent. */
  selectedModel?: { conversationId: string; model: string; observedAt: number; reasoningEffort?: ReasoningEffort };
  /** Explicit local project; durable across frontend conversation replacement. */
  projectId?: string;
  /**
   * The person moved this chat to its project, or out of one (#1919). The app then never binds it
   * to a project by itself again, as it does for a chat started in a linked ChatGPT Project.
   */
  projectChosen?: true;
  /** Moved into its project since the person's last message: the next one names the folder once. */
  projectNotePending?: true;
  id: string;
  title: string;
  /**
   * The ChatGPT conversation this session is attached to *right now*.
   *
   * The local session is the durable identity; a ChatGPT chat is only the frontend
   * currently attached to it. Compact & Resume moves this from chat A to chat B in one
   * commit, and nothing else ever changes it.
   */
  conversationId: string | null;
  /**
   * Every ChatGPT conversation this session has lived in, oldest first, current last.
   *
   * Kept so a recorded history that spans a compaction can still be traced back to the
   * chats it was written in, and so a stale tab reporting for a superseded conversation
   * can be recognised rather than silently filed as if nothing had moved.
   */
  chatIds: string[];
  /** Durable departure times from the same rebind commit. Used only to recover plans
   * accepted before a historical frontend was replaced, never to infer caller identity. */
  retiredChatAt?: Record<string, number>;
  startedAt: number;
  updatedAt: number;
  /** Null while the session is still the active one. */
  endedAt: number | null;
  /** Explicit user departure suspends activity and automatic recovery until the exact page returns. */
  browserRecoveryDismissedAt?: number;
  events: number;
  userMessages: number;
  toolCalls: number;
  /** Calls provisionally placed by the only observed running turn; never caller proof. */
  provisionalToolCalls?: number;
  /** Provider-proven calls whose provenance can be upgraded by native request evidence. */
  providerSessionToolCalls?: number;
  /** Start time of the newest exact attributed tool call, independent of later page noise. */
  lastToolCallAt: number | null;
  /**
   * Compact projection of the newest recorded tool action.
   *
   * The full tool row remains in session history. This exists so overview surfaces can show
   * useful worker activity without loading each worker transcript.
   */
  lastToolActivity?: (Pick<ActivitySummary, 'kind' | 'title'> & { tone?: 'bad' | 'warn' }) | null;
  workerAssignment?: WorkerAssignmentSummary;
  /** Observation time of the newest stable final assistant message. */
  lastAssistantFinalAt?: number | null;
  /** First line of that answer, plain and bounded: a worker's dock line once it answered (#1831). */
  lastAnswerLine?: string | null;
  /** Since when ChatGPT's tool approval card holds this chat; null once answered or moved on (#1831). */
  approvalWaitingAt?: number | null;
  /**
   * Time of the newest turn end, whatever ended it: the model finishing, the user pressing
   * stop, or an error. The other end of "recent activity" beside `lastAssistantFinalAt`, which
   * a stopped turn never sets — so a prime the user blocked and stopped stayed `active` for
   * three minutes on the strength of the refused call before the stop (2026-09-02). Undefined
   * on metadata written before this field existed.
   */
  lastTurnEndAt?: number | null;
  /** Runtime-only activity deadline from the bridge; null means no current activity grant. */
  activityExpiresAt?: number | null;
  /**
   * Start time of the newest successful worker finish report in this session.
   *
   * A worker's finish is its final answer as far as this app is concerned, and it is durable
   * here because the swarm that also knows it parks the moment its last worker stops: a list
   * that read only the swarm showed a finished worker as `active` for three minutes and then
   * as nothing at all. Undefined on metadata written before this field existed.
   */
  lastFinishReportAt?: number | null;
  processExitNonzero: number;
  toolRejected: number;
  /** Connector/tool implementation failures; the tool reliability numerator. */
  toolInternalErrors: number;
  /** Chat errors plus `toolInternalErrors`. */
  errors: number;
  /** Rough local estimate for the whole session — never ChatGPT's private counter. */
  estimatedTokens: number;
  /**
   * The same estimate, but only for what the *currently attached* ChatGPT chat is carrying.
   *
   * This is what the composer meter fills against and what automatic compaction fires on,
   * and it is why one durable session surviving a compaction does not mean an ever-rising
   * meter: the rebind into chat B resets this to zero while `estimatedTokens` keeps
   * counting the session's whole life. Chat B genuinely starts with only the handoff in
   * its context, so measuring it against the session's lifetime total would re-fire
   * compaction immediately after every compaction.
   */
  contextTokens: number;
  /** Id of the newest stored handoff, or null when the session was never compacted. */
  lastHandoffId: string | null;
  lastHandoffAt: number | null;
  /**
   * Handoff that positively became the opening user message of the currently attached resumed
   * chat, or null when no successful Compact & Resume has been durably proven.
   *
   * Distinct from `lastHandoffId`: a handoff is published as soon as capture is durable, before
   * the replacement-chat rebind commits. A later aborted compaction may therefore advance
   * `lastHandoffId` without ever becoming ChatGPT context. This field moves only with the same
   * atomic metadata write that moves `conversationId` to the replacement chat.
   */
  lastCommittedResumeHandoffId?: string | null;
  /** Outcome of the most recent finished turn. */
  lastTurnOutcome: TurnOutcome | null;
  /** Durable open-turn projection. Undefined only on pre-1.8.8 metadata. */
  activeTurnId?: string | null;
  /** A pre-Send automatic handoff refusal lasts until a different turn or frontend. */
  autoCompactionRefusal?: { conversationId: string; turnId: string | null };
  /** Constant-size projection of app finish receipts for the most recently started turn. */
  finishTurn?: {
    turnId: string;
    conversationId: string | null;
    startedAt: number;
    notified: boolean;
    released: boolean;
    decisionRevision: string | null;
    workSeq: number;
    decisionSeq: number;
    decisionInputRevision: string | null;
    decisionAt?: number;
  } | null;
  /** Agents seen in this session, prime first. Empty when no swarm ran. */
  agents: string[];
  /** Set only for a chat this app opened itself. Null for one the user started. */
  origin: SessionOrigin | null;
}

/**
 * Committed Compact & Resume predecessors for the conversation currently attached to this
 * session, nearest first. This is pure projection of durable metadata: callers that need an
 * authorization decision must first obtain the unique authoritative session summary.
 */
export function committedResumeAncestorsFromSummary(
  summary: Pick<SessionSummary, 'conversationId' | 'chatIds' | 'lastCommittedResumeHandoffId'>,
  conversationId: string
): string[] {
  if (!conversationId || summary.conversationId !== conversationId || !summary.lastCommittedResumeHandoffId) return [];
  const current = summary.chatIds.lastIndexOf(conversationId);
  if (current !== summary.chatIds.length - 1 || current < 1) return [];
  return summary.chatIds.slice(0, current).reverse();
}

/**
 * What one `session:changed` push says about transcripts. A push without it refreshes only
 * the session catalog and controls; the selected transcript is reread only for its owner.
 */
export interface SessionChange {
  /** Exact local sessions whose durable transcript projection changed in this burst. */
  sessionIds?: string[];
  /** A cross-session mutation without enumerable owners; every open transcript is stale. */
  allTranscripts?: true;
}

export interface HandoffProvenance {
  /** ChatGPT frontend that authored the brief. */
  sourceConversationId: string | null;
  /** One-based position of that frontend in the durable session lineage, when known. */
  sourceGeneration: number | null;
  /** Exact source turn pinned by the continuation transaction, when one existed. */
  sourceTurnId: string | null;
  /**
   * Non-authority fingerprint of the continuation transaction.
   *
   * This is derived from the one-time continuation token. Provenance stores the fingerprint
   * instead of the raw token because handoffs are readable through ordinary session IPC.
   */
  continuationId: string | null;
}

export interface Handoff {
  /** New writes are v1. Absent means a legacy handoff written before provenance existed. */
  version?: 1;
  id: string;
  sessionId: string;
  createdAt: number;
  /** The continuation brief itself. */
  text: string;
  /** How the raw session looked when this was made, for honest staleness reporting. */
  sourceEvents: number;
  sourceTokens: number;
  /** Set when the model stopped early or the pack dropped material. */
  notes: string[];
  /** Immutable source identity for new versioned handoffs. */
  provenance?: HandoffProvenance;
}

// ---------------------------------------------------------------- agents

export type AgentRole = 'prime' | 'worker';
/**
 * Where an agent is in its life, and — for `detached` — where its *browser view* is.
 *
 * `detached` is the state that separates the two. A ChatGPT turn runs on OpenAI's servers,
 * so closing the tab of a worker that is mid-task stops nothing: its tool calls keep
 * arriving here, correlated to the same conversation by the same request id. Treating the
 * closed tab as the end of the worker was reading the browser's lifecycle as if it were the
 * turn's. A detached worker is still working, still holds its slot, still has an inbox, and
 * can still report; it only sleeps once it has also gone quiet.
 *
 * `sleeping` is the state that makes a worker reusable rather than disposable.
 *
 * A worker used to be a one-shot job: it reported, its slot was a tombstone, and the only
 * way to get more work done was another `spawn` — another ChatGPT conversation, thrown away
 * again a few minutes later. That is both what ChatGPT itself pushes back on and a waste of
 * everything the worker had already learned about the task. So the end of a worker's *turn*
 * is no longer the end of the worker: it goes to sleep in the chat it already has, keeping
 * its conversation, its transcript, its workspace and its inbox. The prime wakes it by
 * messaging it, and the app reopens that exact chat and types the message into it.
 *
 * A sleeping worker holds no slot — that is the whole point of the state — so a run can
 * accumulate more sleeping workers than `maxWorkers` while never having more than
 * `maxWorkers` of them awake at once.
 *
 * `waking` is the short window between the prime's message being accepted and the woken chat
 * proving it is running — its first tool call, or a turn that begins after the sleep. It holds
 * the slot the revival reserved, so two revivals cannot claim the same one; a revival that
 * fails puts the worker back to sleep and gives the slot back. Nothing observed from outside
 * can stop a waking worker: a settled answer or finish that arrives then is the old turn's,
 * and the wake ends only through its own proof or failure.
 *
 * `finished` and `failed` remain the two terminal states, and a worker only reaches
 * `finished` once its own chat has grown past the context ceiling: past that point there is
 * nothing left to reuse, so the next time it stops working it stops for good.
 */
export type AgentState =
  | 'invited'
  | 'active'
  | 'detached'
  | 'waking'
  | 'sleeping'
  | 'finished'
  | 'failed';

/**
 * Canonical reasoning levels for a worker's chat, shared with the Hermes runtime
 * vocabulary (hermes_constants.VALID_REASONING_EFFORTS plus "none").
 *
 * "none" is a real level — reasoning disabled — and is distinct from null, which means
 * inherit the account default. This is the single vocabulary authority; the broker, the
 * bridge restore and the extension all check membership against this list.
 */
export const REASONING_EFFORTS = [
  'pro', // ChatGPT browser Power tier; never forwarded as an API reasoning effort.
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value);
}

export const WORKER_ROLE_PRESETS = ['general', 'explorer', 'reviewer', 'test-runner'] as const;
export type WorkerRolePreset = (typeof WORKER_ROLE_PRESETS)[number];
export function isWorkerRolePreset(value: unknown): value is WorkerRolePreset {
  return typeof value === 'string' && (WORKER_ROLE_PRESETS as readonly string[]).includes(value);
}

export interface AgentInfo {
  /** Broker owner projection. IDs such as worker-1 are local to this incarnation. */
  runId?: string;
  /** Immutable broker allocation identity; survives a sleeping family's new incarnation. */
  workerAllocationRunId?: string;
  /** Durable requirement for a marker-proven Git worktree; never fall back to the prime cwd. */
  managedWorktree?: boolean;
  /** Cleanup acknowledgment; does not remove the durable isolation requirement. */
  managedWorktreeCleaned?: boolean;
  primeConversationId?: string;
  id: string;
  role: AgentRole;
  /** Optional spawn capability/prompt preset for sub-workers ('general' omitted/default). */
  workerPreset?: WorkerRolePreset;
  /** Current job name; preserved on reuse unless the prime explicitly renames it. */
  label: string;
  /** Spawn brief, or a bounded inbox preview for the current reused assignment. */
  task: string;
  /** The job's name from the spawn brief, kept when a wake replaces `task`; display only. */
  jobTitle?: string;
  /**
   * Requested reasoning level for this worker's chat, or null to inherit the default.
   *
   * Canonical vocabulary shared with the Hermes runtime (VALID_REASONING_EFFORTS plus
   * "none"). "none" is a real level — reasoning disabled — distinct from null. Stored
   * where the worker's model is stored and matched, snapshotted and restored the same way.
   */
  reasoningEffort: ReasoningEffort | null;
  /**
   * ChatGPT model slug this worker's chat was opened with, or null for the account default.
   *
   * Chosen by the prime at spawn, never by the worker: the model is fixed by the fresh-chat
   * URL the tab opens with, so a worker keeps it for the life of its conversation, including
   * across sleep/wake reuse. Null for the prime, which runs in the user's own chat.
   */
  model: string | null;
  state: AgentState;
  createdAt: number;
  /**
   * When the app bound this agent to its conversation and started it.
   *
   * Set by the app, never by the model: a worker is activated by the extension reporting the
   * chat it opened for the slot, which happens before that chat has said anything.
   */
  activatedAt: number | null;
  finishedAt: number | null;
  /** Current completion report; cleared when work resumes. Prior reports remain in history/inbox. */
  result: string | null;
  /**
   * The Goal step reviewer (#1832): a worker the app puts into a Goal chat's family to read each
   * step's changes. It only reads, and it holds that chat's next Goal step while it works.
   */
  reviewer?: boolean;
  /** When the app last asked the reviewer for a review; the hold lasts at most REVIEW_MAX_MS from it. */
  reviewAskedAt?: number | null;
  /** Messages waiting for this agent, including offered-but-unacknowledged ones. */
  pending: number;
  /** Of those, how many have gone out at least once and are awaiting proof of receipt. */
  awaitingAck: number;
  /** Messages this agent has demonstrably received. */
  delivered: number;
  /**
   * The ChatGPT conversation this agent is running in.
   *
   * For the prime this is the run's identity and is set exactly once, by a successful
   * spawn; it moves only through the app's authenticated Compact & Resume transfer. For a
   * worker it is reported first-hand by the extension that opened the tab, and is what
   * lets `join` answer from the conversation the call came from.
   */
  conversationId: string | null;
  /**
   * When this agent's last ChatGPT view went away, while the agent itself did not.
   *
   * Set with `detached`, cleared on revival. Only the browser is gone at this point: the
   * ChatGPT turn is server-side and may still be issuing tool calls.
   */
  detachedAt: number | null;
  /**
   * The last moment this app had first-hand evidence that this agent's conversation exists.
   *
   * Exactly two things stamp it: an MCP call proved by the request-id correlation, and the
   * agent's own page reporting to the bridge. One clock, so a worker whose tab is open is
   * never on the silence clock at all. It is what revives a detached agent, and — when it
   * stops advancing — what eventually ends one nobody can see any more.
   */
  lastSeenAt: number | null;
  /**
   * Whether this agent can be brought back — by the prime, or by its own next call.
   *
   * True for every ordinary sleeping worker under the context ceiling, and for one that ended for a
   * reason that says nothing about the turn itself (its chat was closed, or it went quiet
   * after that). False for a worker whose tab never opened, one a person cleared, and one
   * whose chat crossed the ceiling. A worker parked only because of ambiguous silence records
   * silenceParked; when the recorder also knows the exact unresolved response, it stores that
   * identity in silenceRecoveryTurnId. Neither field grants new work at the ceiling.
   */
  revivable: boolean;
  /** Durable reason that this stopped worker released its slot on ambiguous silence, not completion. */
  silenceParked?: boolean;
  /**
   * Exact unresolved server-turn identity retained alongside silenceParked when recorder evidence
   * has one. This never grants a new-task wake; only exact same-turn recovery may consume it.
   */
  silenceRecoveryTurnId?: string | null;
  /**
   * Highest durable journal origin that existed when silence parked this worker. Same-turn MCP
   * recovery accepts only request ownership already present at or before this boundary.
   */
  silenceRecoveryRequestOriginMax?: number | null;
  /**
   * Bridge command id of the most recent revival whose user message ChatGPT accepted.
   *
   * This is crash-recovery evidence for the narrow window where the worker snapshot was
   * fsynced but the bridge command receipt was not. It is never used to decide whether a worker
   * may be revived; it only makes a retry of that exact browser ACK idempotent.
   */
  lastRevivalCommandId?: string | null;
  /**
   * When this agent last stopped working without ending, or null.
   *
   * Distinct from `finishedAt`, which is only ever set by a terminal state. A worker that
   * has slept three times and been woken twice has a `sleptAt` and no `finishedAt` at all.
   */
  sleptAt: number | null;
  /**
   * This chat's own estimated context, as the local session store measures it.
   *
   * Never a number a model reported: it is the same estimate the composer meter fills
   * against, read off the durable session that records this exact conversation. It is what
   * decides whether a worker is still worth reviving — see {@link revivable}.
   */
  contextTokens: number;
}

/**
 * One brokered message, with delivery tracked at-least-once — within a stated limit.
 *
 * Marking a message delivered at the moment it is written into a tool result would be
 * a lie the moment the connector drops between the result being built and ChatGPT
 * receiving it — a failure this project has already reproduced — and the message would
 * be gone for good. So a message is only *offered* when it goes out, and retired when
 * the recipient proves it got it by making another authenticated call. The cost is
 * that a message can be shown twice; `id` is stable so the model and the recorder can
 * both tell a repeat from a new message, and a repeat is much cheaper than a loss.
 *
 * The limit, stated rather than glossed: another authenticated call is *evidence* that
 * the previous result arrived, not proof of it. The connector supplies no session id and
 * no request identity (see transportIdentityStatus), so a retry of a call whose result
 * was lost is indistinguishable from the next call of one that arrived — and retirement
 * on that call would drop a message the model never saw. `offeredOnFinish` narrows the
 * one place where that is unrecoverable rather than merely annoying.
 */
export interface AgentMessage {
  id: string;
  from: string;
  to: string;
  /**
   * Prime-family address of the sender when a message crosses between existing prime families.
   *
   * Agent ids are only unique inside one family, so a bare `from: "prime"` cannot be replied
   * to across that boundary. This is routing metadata only; it grants no status or worker access
   * to the receiving prime.
   */
  fromRunId?: string;
  time: number;
  text: string;
  /** When it was last written into a tool result. Re-offered until acknowledged. */
  offeredAt: number | null;
  /** How many times it has been offered, so a repeat can be labelled as one. */
  offers: number;
  /**
   * Last written into a result for a `finish_agent` call.
   *
   * That is the one call an agent repeats verbatim when its result goes missing, and the
   * one whose next call therefore proves nothing — a finish that never came back is
   * answered by another finish. Retiring on it would hand the agent's own retry as
   * evidence that it read something it never saw, and then terminalise it. So a message
   * carrying this flag is not retired by a finish; it is re-offered, and only an ordinary
   * tool call — the kind an agent makes because it went back to work — retires it.
   */
  offeredOnFinish: boolean;
  /**
   * This row was delivered by the browser as a real user message while reviving a sleeping
   * worker, rather than merely being copied into an MCP result.
   *
   * That distinction is durable and stronger than an ordinary offer. Once ChatGPT accepted
   * the injected user message, replaying the same row through the worker's next tool result
   * would duplicate the prime's instruction inside one turn. A later authenticated worker call
   * may acknowledge the row, but the broker must never *offer* it again, including after an app
   * restart where ordinary result offers deliberately become uncertain and are reset.
   */
  offeredViaRevival: boolean;
  /** Set once the recipient has demonstrably received it. */
  ackedAt: number | null;
}

export interface SwarmState {
  enabled: boolean;
  /** True while at least one worker is invited or active. */
  running: boolean;
  /**
   * Local-app presentation hint: worker histories exist but are parked outside the active run.
   * Caller/model status remains scoped separately and never uses this to reveal another owner.
   */
  retainedHistory?: boolean;
  /** Local UI projection of dormant workers; never grants caller/model access. */
  retainedWorkers?: AgentInfo[];
  agents: AgentInfo[];
}

/**
 * The result of the user clearing one agent row in the app.
 *
 * `cleared` is what actually happened, not what was asked for: clearing the prime ends the
 * whole run, clearing a worker frees that one slot, and clearing a row that had already
 * ended does nothing at all. The UI reports this rather than assuming the click worked.
 */
export interface ClearAgentResult {
  cleared: 'run' | 'worker' | 'none';
  reason: string;
  swarm: SwarmState;
}

/** A user-reviewable cleanup offer, not filesystem or worker-execution authority. */
export interface WorkerWorktreeCleanupOffer {
  runId: string;
  agentId: string;
  reason: string;
  /** User-facing job name; older stored checkout offers may not have one. */
  label?: string;
  /** Approved-root virtual path only; never expose a native filesystem path. */
  workspace: string;
  dirty: boolean;
  ignoredFiles: boolean;
  uniqueCommits: boolean;
  /** Count only: ignored/untracked native filenames stay within the main process. */
  changeCount: number;
}

export interface WorkerWorktreeCleanupResult {
  removed: boolean;
  branchPreserved: boolean;
}

// ---------------------------------------------------------------- helpers

/**
 * Rough token estimate for locally held text.
 *
 * Four characters per token is the usual English approximation. It is deliberately
 * not presented as ChatGPT's context counter: hidden reasoning, system prompts and
 * the tool schema are all invisible from here, so the number is only ever used to
 * suggest compaction, never to claim a limit was reached.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/** Recorder clipping changes storage, not the text already sent to the model. */
export function storedTextTokens(value: StoredText): number {
  const chars = value.truncated && Number.isSafeInteger(value.chars) && value.chars >= 0
    ? value.chars : value.text.length;
  return Math.ceil(chars / 4);
}

/** Local estimation policy for one MCP return, independent of recorder/transport limits. */
export const MAX_TOOL_RESULT_TOKENS = 10_000;

/** Token weight of recorded context; previews, assets and HTML are not extra context. */
export function eventTokens(event: SessionEvent): number {
  switch (event.kind) {
    case 'user_message':
      return Math.max(
        storedTextTokens(event.message),
        Number.isFinite(event.wireTokenEstimate) ? Math.max(0, Math.floor(event.wireTokenEstimate!)) : 0
      );
    case 'assistant_message':
      if (event.retracted === true) return 0;
      return storedTextTokens(event.message);
    case 'chat_error':
    case 'note':
      return storedTextTokens(event.message);
    case 'progress':
      // Live progress/reasoning captions are useful audit evidence but are not stable
      // conversation context, and often restate work that later appears in the final
      // assistant message. Counting every transient caption made the advisory meter
      // roughly double what users saw in the actual conversation on tool-heavy turns.
      return 0;
    case 'agent_message':
      // Real context, unlike a progress caption: a brokered message is appended to a tool
      // result the model actually reads, so it occupies the conversation the same way a
      // tool result does. Leaving it at zero made the meter under-report exactly the runs
      // most likely to need compacting — the multi-agent ones.
      return storedTextTokens(event.message);
    case 'tool_call':
      if (event.call.nested === true) return 0;
      return (
        storedTextTokens(event.call.args) +
        Math.min(MAX_TOOL_RESULT_TOKENS, storedTextTokens(event.call.result)) +
        estimateTokens(event.call.summary.title)
      );
    case 'handoff':
      return 0;
    default:
      return 0;
  }
}

/**
 * Collapses every stored snapshot of one page-observed item back into one event.
 *
 * The recorder writes a `progress` or `page_tool` event again whenever the thing it is
 * watching has changed on screen. That is the honest thing to store — an append-only log
 * cannot rewrite a line it has already written — but it is not what anything should
 * *display*: one caption that grew four times is one caption, not four, and one activity
 * row whose label was rewritten as it finished is one step, not two. Rendering the
 * snapshots as siblings is exactly the duplicated-and-reordered transcript this fold
 * exists to undo.
 *
 * The surviving event keeps the *first* snapshot's position (seq, time, turn, agent) and
 * the *last* snapshot's text. Position first, because the thing happened when it first
 * appeared — placing it at the newest snapshot would drag it below tool calls it actually
 * preceded, which is the other half of the same bug. Snapshots with no identity are left
 * exactly as they are: nothing about them says they belong together.
 *
 * Identity is namespaced by kind. A `progressId` and a `messageId` are minted by different
 * code paths and are not required to be disjoint; folding them into one keyspace would let
 * a caption swallow an activity row that happened to be named the same thing.
 */
export function foldProgress(events: readonly SessionEvent[]): SessionEvent[] {
  const anchor = new Map<string, number>();
  const out: Array<SessionEvent | null> = [...events];
  for (let index = 0; index < out.length; index++) {
    const event = out[index];
    if (!event) continue;
    let key: string | null = null;
    if (event.kind === 'progress' && event.progressId) key = `progress\u0000${event.progressId}`;
    else if (event.kind === 'tool_call') key = `tool_call\u0000${event.call.callId}`;
    else if (event.kind === 'page_tool' && event.messageId) key = `page_tool\u0000${event.messageId}`;
    if (!key) continue;
    const at = anchor.get(key);
    if (at === undefined) {
      anchor.set(key, index);
      continue;
    }
    const held = out[at];
    if (held && held.kind === 'progress' && event.kind === 'progress') {
      out[at] = { ...held, message: event.message, updatedAt: event.time };
    } else if (held && held.kind === 'page_tool' && event.kind === 'page_tool') {
      out[at] = { ...held, label: event.label };
    } else if (held && held.kind === 'tool_call' && event.kind === 'tool_call') {
      out[at] = event.seq >= held.seq ? { ...event, origin: held.origin ?? held.seq, time: held.time } : held;
    }
    out[index] = null;
  }
  // A page-local stopped verdict is not provider cancellation confirmation.
  // Preserve the recorded request instead of manufacturing a stronger receipt.
  return out.filter((event): event is SessionEvent => event !== null);
}

export interface TokenPressure {
  estimated: number;
  advisory: number;
  limit: number;
  level: 'ok' | 'large' | 'huge';
}

export function tokenPressure(estimated: number, advisory: number, limit: number): TokenPressure {
  return {
    estimated,
    advisory,
    limit,
    level: estimated >= limit ? 'huge' : estimated >= advisory ? 'large' : 'ok'
  };
}

/** One chat found by `sessions:search` (#1107). */
export interface SessionSearchResult {
  id: string;
  title: string;
  projectId: string | null;
  /** Where the query's words are in `title`, as ranges into it; absent when none are. */
  titleMatches?: Array<[number, number]>;
  /** A line of the chat around the first match, with match ranges into `text`; absent for a title match. */
  snippet?: { text: string; matches: Array<[number, number]> };
}
/** The longest bookmark excerpt, ellipsis included; the renderer cuts it before it is sent. */
export const BOOKMARK_EXCERPT_MAX = 160;

/** An answer you bookmarked in a chat, to jump back to it from the chat's header. */
export interface SessionBookmark {
  /** ChatGPT's id of the answer. */
  messageId: string;
  /** The start of the answer as plain text, one line, at most `BOOKMARK_EXCERPT_MAX` characters. */
  excerpt: string;
  /** When the answer appeared: the list is in this order, like the chat. */
  messageTime: number;
  /** When it was bookmarked. */
  at: number;
}

/** The message a text match was found in, to open the chat there (`sessions:locate-match`). */
export interface SessionSearchLocation {
  /** The message's event, as the timeline holds it. */
  seq: number;
  kind: 'user_message' | 'assistant_message';
  messageId: string | null;
  /** Where the message first appeared, in the timeline's paging order (origin, else seq). */
  position: number;
}
export interface SessionSearchReply {
  results: SessionSearchResult[];
  /** Chats whose words are indexed so far, out of all chats; equal once indexing is done. */
  indexed: number;
  total: number;
  /** More chats match than `results` holds. */
  limited?: true;
}

/**
 * Stored title of the chat that collects tool calls no chat could be named for. It doubles as the
 * marker the app finds that chat by (with no conversation), so it stays English on disk and the
 * window shows it in the interface language.
 */
export const UNATTRIBUTED_SESSION_TITLE = 'Unattributed activity';

/**
 * The chat that collects unplaceable tool calls. No conversation alone does not make one: a new
 * chat whose first message has not gone out yet has none either (#1759). The bucket is created
 * without an origin, while such a chat starts with one, so even a chat renamed to the bucket's
 * title stays a chat.
 */
export function isUnattributedSession(summary: { conversationId: string | null; title: string; origin?: SessionOrigin | null }): boolean {
  return summary.conversationId === null && !summary.origin && summary.title === UNATTRIBUTED_SESSION_TITLE;
}

/** How long a Compact & Resume may wait for ChatGPT's summary before the last saved one is offered (2026-11-01). */
export const STUCK_SUMMARY_MS = 15 * 60_000;
