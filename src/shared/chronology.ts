/**
 * The order a recorded turn is *read* in, which is not the order it was written in.
 *
 * A tool call is only handed to the recorder once its tool has finished and its attribution
 * has resolved, so it is appended late — but it is stamped with `startedAt`, because that is
 * when it happened. Everything the page observed in the meantime already has a lower `seq`.
 * Reading the log by `seq` therefore shows a call after the commentary it ran underneath, and
 * a slow call after the `turn_end` of the turn that made it: `2026-01-01-00000017` seq 390,
 * `time` 1786982781914, sits after a `turn_start` stamped 1786982783350 — a second and a half
 * in the future of the row above it.
 *
 * The fix is not to sort the log by time. `seq` is the append order and the cursor domain,
 * and it has to stay immutable and gap-free or incremental delivery breaks. And a global
 * sort by time would be actively wrong: a reloaded page re-reports the transcript it can see,
 * and those events carry the time they were *observed*, not the time they were said, so
 * sorting the whole log by time drags days-old history into the middle of the live turn.
 *
 * So ordering is turn-local. A turn this log opened is a durable, bounded group — everything
 * in it carries the same generation id, which the extension mints per turn — and inside that
 * group the recorded times are all live observations of one run, directly comparable. Outside
 * it nothing moves: unowned messages and events retain their recorded position. Store reads
 * carry the owning start as presentation metadata even when it lies outside the loaded page.
 *
 * Both consumers use this. The desktop transcript and the stream the extension injects back
 * into ChatGPT are the same record, and they must not be able to disagree about its order.
 */

/** The minimum an entry needs to be placed. Both consumers' shapes satisfy it structurally. */
export interface Chronological {
  seq: number;
  /** First position of a mutable canonical item; seq may be its newer revision cursor. */
  origin?: number;
  /** When the item logically happened: `startedAt` for a call, first appearance for prose. */
  time: number;
  /** Provider creation time is presentation metadata, never an execution clock. */
  authoredAt?: number;
  /** Recorded owning start, supplied before pagination; null means no proven group. */
  turnOrigin?: number | null;
  messageId?: string;
  inputId?: string;
  kind: string;
  source?: string;
  agent?: string;
  call?: { requestId?: string | null; conversationId?: string | null; attribution?: string };
  turnId?: string | null;
  /** ChatGPT's own terminal flag for the one message that ended a turn. See `closing()`. */
  final?: boolean;
  /** Sequence of the latest authored content of a canonical message. See `residenceOf()`. */
  contentSeq?: number;
  /** Store-proven first terminal observation after a recorded streaming state. */
  settledAtSeq?: number;
  /** On a turn end: the response went on into the next turn (#1301). */
  continued?: boolean;
  state?: string;
}

export type TimelineTurns = Record<string, {
  origin: number; time: number; endTime?: number; endOrigin?: number;
  questionId?: string;
  /** Another document observed the same exact request while this response was open. */
  responseTurnId?: string;
  /** Ended by a message the user sent into the running answer; the response went on (#1301). */
  continued?: true;
}>;

export interface TurnIdentity {
  timelineTurns?: TimelineTurns;
  requestTurns?: RequestTurns;
  /** Latest native question, excluding instructions handed out inside tool results. */
  nativeQuestion?: { messageId: string; origin: number } | null;
}

export function injectedUserMessage(entry: Chronological, turns?: TimelineTurns): boolean {
  // Browser-delivered app messages also retain inputId, and their native echo
  // can carry a provider turn id. Only the tool-input key or a recorded local
  // generation establishes injection; inputId alone is not transport evidence.
  return entry.kind === 'user_message' && !!entry.inputId &&
    (entry.messageId?.startsWith('input:') === true ||
      (!!entry.turnId && !!turns && Object.hasOwn(turns, entry.turnId)));
}

/** The journal keeps document-local ids; this derived relation names their one response. */
export function responseTurnId(turns: TimelineTurns | undefined, id: string): string {
  const turn = turns?.[id], owner = turn?.responseTurnId;
  return owner && turns?.[owner] && turns[owner].origin < turn.origin ? owner : id;
}

/** Only usable alongside a matching, exactly attributed request. A question alone is
 * insufficient: retries after an end and different native questions remain distinct. */
export function overlappingRequestTurns(
  turns: TimelineTurns | undefined, left: string, right: string, requests: RequestTurns | undefined, requestId: string
): boolean {
  if (!turns) return false;
  const first = responseTurnId(turns, left), second = responseTurnId(turns, right);
  const a = turns[first], b = turns[second];
  if (!a || !b || !a.questionId || a.questionId !== b.questionId) return false;
  // A late old call can arrive while Regenerate is already answering the same
  // question. Its new request is positive evidence of a different response,
  // even if the earlier document has not published its end yet.
  if (first !== second && Object.entries(requests ?? {}).some(([id, owner]) => id !== requestId && owner &&
      [first, second].includes(responseTurnId(turns, owner.turnId)))) return false;
  const earlier = a.origin <= b.origin ? a : b, later = earlier === a ? b : a;
  return earlier.endOrigin === undefined || later.origin < earlier.endOrigin;
}

/**
 * The turn a request continued into after its first turn ended (#1301).
 *
 * ChatGPT keeps one request id across a message the user sends while it works, and the page
 * ends the local turn at that message. A call that *started* after that turn ended cannot be
 * part of it; it belongs to the turn that began at or after that end. A late result of a call
 * that started before the end stays where it was. Undefined when the request did not continue.
 */
export function continuedRequestTurn(
  turns: TimelineTurns | undefined, held: string, later: string | null | undefined, startedAt: number
): string | undefined {
  if (!turns || !later) return undefined;
  const ended = turns[responseTurnId(turns, held)];
  const next = turns[responseTurnId(turns, later)];
  if (!ended || !next || responseTurnId(turns, held) === responseTurnId(turns, later)) return undefined;
  if (ended.continued !== true || ended.endTime === undefined || !(startedAt > ended.endTime) || next.time < ended.endTime || startedAt < next.time) return undefined;
  return responseTurnId(turns, later);
}

function orderedTurns(turns: TimelineTurns) {
  return Object.entries(turns).sort(([, a], [, b]) => a.origin - b.origin);
}

/**
 * The turn a consolidated assistant message belongs to when a steered continuation
 * reused the same message id (#1301). Both a settled final and an unfinished message
 * whose content sequence advances past a `continued` end move into that continuation.
 */
export function effectiveFinalTurnId(turns: TimelineTurns | undefined, entry: Chronological): string | undefined {
  return resolveFinal(turns, entry, orderedTurns);
}

// The caller supplies ordered so all rows in a page can reuse one lazy sort of the turn starts.
function resolveFinal(
  turns: TimelineTurns | undefined, entry: Chronological, ordered: typeof orderedTurns
): string | undefined {
  if (!entry.turnId || !turns) return entry.turnId ?? undefined;
  let currentId = responseTurnId(turns, entry.turnId);
  let candidate = turns[currentId];
  if (candidate?.continued === true && entry.kind === 'assistant_message') {
    const isFinal = entry.final === true || entry.state === 'final';
    if (!isFinal && entry.contentSeq === 0) return entry.turnId;
    const finalAt = isFinal ? (settledPositionOf(entry) ?? authoredContentSeq(entry)) : authoredContentSeq(entry);
    if (finalAt <= (candidate.endOrigin ?? candidate.origin)) return entry.turnId;
    const starts = ordered(turns);
    let low = 0;
    while (candidate?.continued === true && finalAt > (candidate.endOrigin ?? candidate.origin)) {
      // Origins strictly increase across continuations. Preserve the first
      // eligible start at a tied origin, even across a chain of steers.
      let high = starts.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        const origin = starts[mid]![1].origin;
        if (origin <= candidate.origin || origin < (candidate.endOrigin ?? candidate.origin)) low = mid + 1;
        else high = mid;
      }
      const next = starts[low];
      if (!next || next[1].origin > finalAt) break;
      [currentId, candidate] = next;
      low++;
    }
    if (currentId !== responseTurnId(turns, entry.turnId)) return responseTurnId(turns, currentId);
  }
  return entry.turnId;
}

/** The turn that was open when something started: the latest one begun by then and not yet ended. */
export function turnOpenAt(turns: TimelineTurns | undefined, at: number): string | undefined {
  let found: string | undefined;
  for (const [id, turn] of Object.entries(turns ?? {})) {
    if (turn.time > at || (turn.endTime !== undefined && at > turn.endTime)) continue;
    if (!found || turns![found]!.time < turn.time) found = id;
  }
  return found ? responseTurnId(turns, found) : undefined;
}

/** Sets an own key, even a name like `__proto__`, as an object literal's computed key does. */
function defineEntry<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}
/**
 * Store-owned, rebuildable identity projection. Raw events and MCP attribution stay intact.
 *
 * Each change replaces the two maps with a copy, so a reader holding the old map (the latest-question
 * cache compares `timelineTurns` by identity) never sees it change. Copying the whole map for every
 * call made replaying a long journal quadratic: 83 MB (22,000 calls) took 94 s. A replay builds the
 * projection nobody else holds yet, so it passes `inPlace` and each event costs one assignment.
 */
export function applyTurnIdentity(identity: TurnIdentity, event: Chronological, options: { inPlace?: boolean } = {}): void {
  const inPlace = options.inPlace === true;
  const origin = positionOf(event);
  if (event.kind === 'user_message' && event.messageId && !injectedUserMessage(event, identity.timelineTurns) &&
      (!identity.nativeQuestion || origin > identity.nativeQuestion.origin)) {
    identity.nativeQuestion = { messageId: event.messageId, origin };
  }
  let turns = identity.timelineTurns ?? {};
  if (inPlace) identity.timelineTurns = turns;
  const setTurn = (id: string, value: TimelineTurns[string]): void => {
    if (inPlace) defineEntry(turns, id, value);
    else identity.timelineTurns = turns = { ...turns, [id]: value };
  };
  if (event.turnId && event.kind === 'turn_start' && !Object.hasOwn(turns, event.turnId)) {
    setTurn(event.turnId, { origin, time: event.time,
      ...(identity.nativeQuestion ? { questionId: identity.nativeQuestion.messageId } : {}) });
  } else if (event.turnId && event.kind === 'turn_start' && turns[event.turnId]?.endOrigin !== undefined &&
      origin > turns[event.turnId]!.endOrigin!) {
    // The turn reopened after an end its page reported too early (the same request kept calling
    // tools). Held as ended, untagged rows of its reopened stretch (worker reports) had no turn and
    // were drawn after its final answer (2026-10-12). It is open until its next end.
    const { endTime: _endTime, endOrigin: _endOrigin, ...open } = turns[event.turnId]!;
    setTurn(event.turnId, open);
  } else if (event.turnId && event.kind === 'turn_end' && turns[event.turnId]) {
    const start = turns[event.turnId]!;
    setTurn(event.turnId, { ...start,
      endTime: Math.max(start.endTime ?? 0, event.time), endOrigin: Math.min(start.endOrigin ?? Infinity, origin),
      ...(event.continued === true || start.continued ? { continued: true as const } : {}) });
  }
  if (event.kind !== 'tool_call' || event.source !== 'mcp' || !event.turnId ||
      event.call?.attribution !== 'request_id' || !event.call.requestId || !event.call.conversationId) return;
  const { requestId, conversationId } = event.call;
  const requests = identity.requestTurns ?? {};
  if (inPlace) identity.requestTurns = requests;
  const setRequest = (value: RequestTurns[string]): void => {
    if (inPlace) defineEntry(requests, requestId, value);
    else identity.requestTurns = { ...requests, [requestId]: value };
  };
  const held = recordedRequestTurn(requests, requestId, conversationId);
  let owner = responseTurnId(turns, event.turnId);
  if (held && responseTurnId(turns, held.turnId) !== owner &&
      continuedRequestTurn(turns, held.turnId, owner, event.time) === owner) {
    // The request continued into a newer turn (#1301): later calls of it belong there.
    setRequest({ turnId: owner, conversationId, origin });
    return;
  }
  const heldTurn = held ? turns[responseTurnId(turns, held.turnId)] : undefined;
  if (held && heldTurn && responseTurnId(turns, held.turnId) !== owner &&
      continuedRequestTurn(turns, owner, held.turnId, Number.MAX_SAFE_INTEGER) === responseTurnId(turns, held.turnId) &&
      event.time <= (turns[owner]?.endTime ?? -Infinity)) {
    // A late result of a call that ran before the request continued keeps its own turn and
    // leaves the request with the newer one.
    return;
  }
  if (held && responseTurnId(turns, held.turnId) !== owner) {
    if (!overlappingRequestTurns(turns, held.turnId, owner, requests, requestId)) {
      setRequest(null);
      return;
    }
    const prior = responseTurnId(turns, held.turnId);
    const earlier = turns[prior]!.origin <= turns[owner]!.origin ? prior : owner;
    const later = earlier === prior ? owner : prior;
    const joined: TimelineTurns = inPlace ? turns : { ...turns };
    for (const [id, turn] of Object.entries(turns)) {
      if (id === later || turn.responseTurnId === later) defineEntry<TimelineTurns[string]>(joined, id, { ...turn, responseTurnId: earlier });
    }
    identity.timelineTurns = turns = joined;
    owner = earlier;
  }
  if (held === null) {
    if (requests[requestId] !== null) setRequest(null);
    return;
  }
  if (held && held.turnId === owner && held.origin <= origin) return;
  setRequest({ turnId: owner, conversationId, origin: Math.min(held?.origin ?? Infinity, origin) });
}
/** Derived from exact, already turn-owned MCP records. Null retains contradictory proof. */
export type RequestTurns = Record<string, { turnId: string; conversationId: string; origin: number } | null>;

/** Undefined is unobserved; null is conflicting. Neither grants a turn or a conversation. */
export function recordedRequestTurn(
  requests: RequestTurns | undefined, requestId: string | null | undefined, conversationId: string | null | undefined
): RequestTurns[string] | undefined {
  if (!requestId || !requests || !Object.hasOwn(requests, requestId)) return undefined;
  const owner = requests[requestId];
  return owner && owner.conversationId === conversationId ? owner : null;
}

/** The older canonical assistant key already contains this exact provider timestamp. */
export function authoredTimeOf(entry: Chronological): number | undefined {
  if (Number.isFinite(entry.authoredAt) && entry.authoredAt! > 0) return entry.authoredAt;
  if (entry.kind !== 'assistant_message') return undefined;
  const id = entry.messageId?.match(/^assistant:([a-f0-9-]{36})?:([a-f0-9-]{36})?:(\d{13})$/i);
  return id && (id[1] || id[2]) ? Number(id[3]) : undefined;
}

/** Both canonical formats retain the native response's working/exchange UUIDs.
 * The parent or creation stamp identifies a message inside it, not another response. */
function assistantResponseKey(entry: Chronological): string | undefined {
  if (entry.kind !== 'assistant_message' || entry.source !== 'extension') return undefined;
  const parts = entry.messageId?.split(':');
  if (parts?.length !== 4 || parts[0] !== 'assistant') return undefined;
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  const timestamped = /^\d{13}$/.test(parts[3]!);
  if (!timestamped && !uuid.test(parts[1]!)) return undefined;
  const working = parts[timestamped ? 1 : 2]!, exchange = parts[timestamped ? 2 : 3]!;
  if (!uuid.test(working) || !uuid.test(exchange)) return undefined;
  return `${entry.agent ?? ''}\u0000${working.toLowerCase()}:${exchange.toLowerCase()}`;
}

/** Attach the session's recorded boundaries before selecting/rendering a small page.
 * These fields affect presentation only; seq, origin, time and turnId stay untouched. */
export function projectTimeline<T extends Chronological>(
  entries: readonly T[], turns: TimelineTurns = {}, requests: RequestTurns = {},
  messages: Iterable<Chronological> = entries
): T[] {
  if (entries.length === 0) return [];
  // A page of already-owned rows needs no turn sort. Share one lazy order
  // across all continuation and placement lookups in this projection only.
  let sorted: ReturnType<typeof orderedTurns> | undefined;
  const order = () => sorted ??= orderedTurns(turns);
  // Reload can lose the document-local owner of later public prose. An earlier
  // canonical message of that exact native response still proves its display group.
  // Resolve from all canonical messages, including anchors/conflicts outside this
  // page. This neither coalesces sibling messages nor grants a lifecycle turnId.
  const responses = new Map<string, TimelineTurns[string] | null>();
  // Only an unowned assistant paragraph can consume this index. Tool-only pages need no history walk.
  if (entries.some(entry => !entry.turnId && assistantResponseKey(entry))) {
    for (const message of messages) {
      if (!message.turnId) continue;
      const key = assistantResponseKey(message);
      if (!key) continue;
      const resolved = resolveFinal(turns, message, order);
      const boundary = resolved ? turns[responseTurnId(turns, resolved)] ?? null : null;
      if (!responses.has(key)) responses.set(key, boundary);
      else if (!boundary || responses.get(key)?.origin !== boundary.origin) responses.set(key, null);
    }
  }
  return entries.map(entry => {
    const resolvedTurnId = entry.kind === 'assistant_message' ? resolveFinal(turns, entry, order) : entry.turnId;
    let boundary = resolvedTurnId ? turns[responseTurnId(turns, resolvedTurnId)] : undefined;
    if (!entry.turnId) {
      const response = assistantResponseKey(entry);
      if (response) boundary = responses.get(response) ?? undefined;
    }
    // Older recorders dropped the local turn after its end. Its earlier exact request
    // proof still places the call, including when that proof lies outside this page.
    const requestOwner = !entry.turnId && entry.kind === 'tool_call' && entry.source === 'mcp' && entry.call?.attribution === 'request_id'
      ? recordedRequestTurn(requests, entry.call.requestId, entry.call.conversationId) : undefined;
    if (requestOwner) boundary = turns[responseTurnId(turns, requestOwner.turnId)];
    // A paragraph the page reported only after a newer turn began (a reload re-read it, 23 minutes
    // late in one run) was positioned at that late write and drawn below the newer turn's work. Its
    // provider timestamp names the turn it was written in.
    const written = !boundary && !entry.turnId && entry.kind === 'assistant_message' ? authoredTimeOf(entry) : undefined;
    if (written !== undefined && order().some(([, start]) => start.time > written && start.origin < positionOf(entry))) {
      const owner = turnOpenAt(turns, written);
      if (owner) boundary = turns[owner];
    }
    if (!boundary && requestOwner === undefined && !entry.turnId && entry.kind !== 'user_message' && entry.kind !== 'assistant_message' && entry.kind !== 'native_image') {
      const starts = order();
      let low = 0, high = starts.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (starts[mid]![1].origin < positionOf(entry)) low = mid + 1; else high = mid;
      }
      const candidate = starts[low - 1]?.[1];
      if (candidate && (candidate.endTime === undefined || entry.time <= candidate.endTime)) boundary = candidate;
    }
    const authoredAt = authoredTimeOf(entry);
    return { ...entry, turnOrigin: boundary?.origin ?? null, ...(authoredAt !== undefined ? { authoredAt } : {}) };
  });
}

/** Entries recorded from one read of the page land within this many milliseconds of each other. */
const SAME_READ_MS = 50;
/** A call ChatGPT issued reaches this app through the tunnel within this many milliseconds. */
const CALL_TRANSIT_MS = 1_000;

/** Where an entry sits in the log: its first appearance if it has revisions, else its seq. */
export function positionOf(entry: Chronological): number {
  return typeof entry.origin === 'number' && Number.isFinite(entry.origin) ? entry.origin : entry.seq;
}

/** A terminal snapshot/revision alone cannot establish when the parent settled. */
export function settledPositionOf(entry: Chronological): number | undefined {
  const at = entry.settledAtSeq;
  return entry.kind === 'assistant_message' && (entry.final === true || entry.state === 'final') &&
    typeof at === 'number' && Number.isSafeInteger(at) && at > positionOf(entry) && at <= entry.seq ? at : undefined;
}

/**
 * Which page of history an entry lives on: its position, except for an answer that ended a turn.
 *
 * ChatGPT can open its answer message early in a long turn and fill it only at the end. In one
 * report it was opened at 18:12 and became the final summary at 18:42, after about 200 calls.
 * The answer is drawn at the end of its turn (see `closing()`), but pages were cut by where the
 * message first appeared, so the newest page never held it and the chat seemed to stop at its
 * last work heading. A final answer therefore lives where its final text was written, beside its
 * turn's end. Display order and turn identity keep `positionOf`.
 */
/** Sequence of the latest authored content of an assistant message (`positionOf` when absent). */
function authoredContentSeq(entry: Chronological): number {
  const position = positionOf(entry);
  return entry.kind === 'assistant_message' && typeof entry.contentSeq === 'number' && Number.isFinite(entry.contentSeq)
    ? Math.max(position, entry.contentSeq) : position;
}

export function residenceOf(entry: Chronological): number {
  return entry.kind === 'assistant_message' && entry.final === true
    ? authoredContentSeq(entry) : positionOf(entry);
}

/**
 * The assistant message that ended a turn, if this group holds one.
 *
 * A message carries the `create_time` ChatGPT stamped when it *opened* that message, and
 * ChatGPT can open the final answer and still run another connector call before the prose is
 * written. Session `2026-01-01-00000019` is the live case: the answer of turn `…-1-9` is
 * stamped 08:40:34, with `write_stdin` at 08:40:37 and `git show` at 08:40:42 after it. Order
 * that group by time alone and two tool rows are drawn *underneath* the finished answer —
 * which is neither what ChatGPT itself shows nor a thing that can have happened.
 *
 * The message that ended a turn is the last thing in that turn by definition: nothing else in
 * the turn can follow the message that closed it. So it is placed there, rather than trusted
 * to a timestamp that describes when it was opened.
 *
 * Only one message per group moves, the one furthest along the log. A turn re-observed after a
 * reload can have every message marked final, and interim prose must keep interleaving with
 * the tool calls it ran between — the terminal message is the only one whose position is a
 * matter of definition rather than observation.
 *
 * When a turn ends with `continued: true`, an answer that was consolidated after that end
 * belongs to the continuation and must not close this turn. An answer that completed at or
 * before the continued end remains the closing message of its turn.
 */
function closing<T extends Chronological>(group: readonly T[], isContinued = false): T | null {
  const continuedEnd = group.find(entry => entry.kind === 'turn_end' && entry.continued === true);
  const endPosition = continuedEnd ? positionOf(continuedEnd) : undefined;
  let found: T | null = null;
  for (const entry of group) {
    if (entry.kind !== 'assistant_message') continue;
    if (entry.final !== true && entry.state !== 'final') continue;
    if (endPosition !== undefined && residenceOf(entry) > endPosition) continue;
    if (!found) {
      found = entry;
      continue;
    }
    const order = isContinued
      ? residenceOf(entry) > residenceOf(found)
      : positionOf(entry) > positionOf(found);
    if (order) found = entry;
  }
  return found;
}

/**
 * Reorders one window of recorded events for reading.
 *
 * Stable, total and deterministic: equal times fall back to `seq`, so nothing depends on the
 * order the window happened to arrive in and re-running it on a rebuilt window gives the same
 * answer. Never mutates the input.
 */
export function chronological<T extends Chronological>(entries: readonly T[]): T[] {
  const position = (entry: T): number => positionOf(entry);
  const bySeq = [...entries].sort((a, b) => position(a) - position(b) || a.seq - b.seq);
  // A page retains the durable start even when the start row is outside its window.
  // Old callers with no projection still use only boundaries they actually hold.
  const anchors = new Map<string, number>();
  // Where each opened turn stops, so an event that names no turn can be told whether it
  // happened inside one. A turn still running has no end and holds everything after it.
  const ends = new Map<number, number>();
  const turnEndOrigins = new Map<string, { endOrigin: number; continued: boolean }>();
  const turnStarts: Array<{ turnId: string; origin: number }> = [];
  for (const entry of bySeq) {
    // A new delta can join this exact local turn to an earlier response origin.
    // Apply the store's monotonic proof to older rows already resident in the UI.
    if (entry.turnId && Number.isFinite(entry.turnOrigin))
      anchors.set(entry.turnId, Math.min(anchors.get(entry.turnId) ?? Infinity, entry.turnOrigin!));
    if (entry.kind === 'turn_start' && entry.turnId) {
      if (!anchors.has(entry.turnId)) anchors.set(entry.turnId, position(entry));
      turnStarts.push({ turnId: entry.turnId, origin: position(entry) });
    }
  }
  for (const entry of bySeq) {
    if (entry.kind === 'turn_end' && entry.turnId) {
      const anchor = anchors.get(entry.turnId);
      if (anchor !== undefined) ends.set(anchor, Math.max(ends.get(anchor) ?? 0, entry.time));
      const existing = turnEndOrigins.get(entry.turnId);
      turnEndOrigins.set(entry.turnId, {
        endOrigin: Math.max(existing?.endOrigin ?? 0, position(entry)),
        continued: entry.continued === true || existing?.continued === true
      });
    }
  }

  const continuedTo = new Map<string, string>();
  for (const [turnId, endInfo] of turnEndOrigins) {
    if (!endInfo.continued) continue;
    const startAnchor = anchors.get(turnId);
    const nextStart = turnStarts.find(s => s.origin >= endInfo.endOrigin && (startAnchor === undefined || s.origin > startAnchor));
    if (nextStart) continuedTo.set(turnId, nextStart.turnId);
  }

  const terminalContinuedTurn = (turnId: string, at: number): string => {
    let current = turnId;
    const seen = new Set<string>();
    while (continuedTo.has(current) && !seen.has(current)) {
      const next = continuedTo.get(current)!;
      const nextAnchor = anchors.get(next);
      if (nextAnchor === undefined || nextAnchor > at) break;
      seen.add(current);
      current = next;
    }
    return current;
  };

  // Position within a turn. The boundaries are the boundaries whatever their timestamps say:
  // a turn cannot begin after its own first observation or end before its last, and the times
  // on those two events are the moment the page noticed, not the moment the turn moved. The
  // message that ended the turn sits between the two for the same reason — see `closing()`.
  const rank = (entry: T, ends: T | null): number =>
    entry.kind === 'turn_start' ? -1 : entry.kind === 'turn_end' ? 1 : entry === ends ? 0.5 : 0;

  /*
   * A native ChatGPT step (a web search, a round's recap) carries only the moment it was read,
   * while prose carries the moment ChatGPT opened it — and ChatGPT opens a paragraph before the
   * steps drawn above it can be read. Compared as they are, a round's recap fell after the paragraph
   * that follows it and headed the next round. A step read after a paragraph was opened but no later
   * than its text (the same pass included) is placed just before the paragraph.
   *
   * A call carries the moment it reached this app, after its trip through the tunnel. One ChatGPT
   * issued just before opening the paragraph arrives a moment after it, so a call that arrived
   * within CALL_TRANSIT_MS of the opening is placed before the paragraph too. A later one stays
   * below it even when the paragraph was read later still: a hidden tab is read slowly.
   */
  const readBefore = new Map<T, number>();
  const promotedTime = new Map<T, number>();
  const sortPos = new Map<T, number>();
  const placeBefore = (group: readonly T[], exclude: ReadonlySet<T>): void => {
    const paragraphs = group.filter(entry => entry.kind === 'assistant_message' && !exclude.has(entry) && authoredTimeOf(entry) !== undefined)
      .sort((a, b) => position(a) - position(b) || a.seq - b.seq);
    // A call only moves above prose read live: the turn went on after it. A paragraph first seen
    // after a reload was read long after the work below it.
    const live = paragraphs.filter(entry => group.some(later => later.kind !== 'turn_end' && later.time > entry.time))
      .sort((a, b) => authoredTimeOf(a)! - authoredTimeOf(b)!);
    for (const work of group) {
      if ((work.kind !== 'page_tool' && work.kind !== 'tool_call') || authoredTimeOf(work) !== undefined) continue;
      // A step belongs to the paragraph after it on the page, which is read after it: when a whole
      // turn is read late in one pass, every step still keeps to its own paragraph.
      const prose = work.kind === 'page_tool'
        ? paragraphs.find(entry => position(entry) > position(work) && authoredTimeOf(entry)! < work.time && work.time <= entry.time + SAME_READ_MS)
        : live.find(entry => authoredTimeOf(entry)! < work.time && work.time <= authoredTimeOf(entry)! + CALL_TRANSIT_MS);
      if (!prose) continue;
      // One scale for steps and calls alike, so the ones moved before a paragraph keep their order.
      const opened = authoredTimeOf(prose)!, span = Math.max(prose.time + SAME_READ_MS, opened + CALL_TRANSIT_MS) - opened;
      // Strictly between anything that happened before the paragraph opened and the paragraph itself.
      readBefore.set(work, opened - 1 + 0.9 * (work.time - opened) / span);
    }
  };

  // An entry with no usable time is ordered by its stable position (`origin` for a mutable
  // canonical item, otherwise `seq`) rather than being flung to one end of its turn: a
  // missing timestamp is not evidence about when the thing happened.
  const byTime = (a: T, b: T): number => {
    const apart =
      (promotedTime.get(a) ?? readBefore.get(a) ?? authoredTimeOf(a) ?? a.time) -
      (promotedTime.get(b) ?? readBefore.get(b) ?? authoredTimeOf(b) ?? b.time);
    return Number.isFinite(apart) && apart !== 0
      ? apart
      : (sortPos.get(a) ?? position(a)) - (sortPos.get(b) ?? position(b)) || a.seq - b.seq;
  };

  const groups = new Map<number, T[]>();
  // The previous implementation found the open turn for every untagged event by rescanning
  // `bySeq` from the beginning. A long session with many app-authored/untagged rows therefore
  // became O(n²) and could freeze Electron's main process for tens of seconds. `bySeq` is
  // already ordered, so carry the latest start from strictly earlier positions forward once.
  // Starts sharing the same canonical position are intentionally activated only when the
  // position advances, matching the old `position(candidate) >= position(entry)` boundary.
  let activeAnchor: number | undefined;
  let pendingAnchor: number | undefined;
  let currentPosition: number | undefined;
  for (const entry of bySeq) {
    const entryPosition = position(entry);
    if (currentPosition === undefined || entryPosition !== currentPosition) {
      if (pendingAnchor !== undefined) activeAnchor = pendingAnchor;
      pendingAnchor = undefined;
      currentPosition = entryPosition;
    }
    let inferredAnchor: number | undefined;
    if (entry.turnOrigin !== null && !entry.turnId && entry.kind !== 'user_message' && activeAnchor !== undefined) {
      const end = ends.get(activeAnchor);
      if (end === undefined || entry.time <= end) inferredAnchor = activeAnchor;
    }
    let turnAnchor = entry.turnId ? anchors.get(entry.turnId) : undefined;
    if (entry.kind === 'assistant_message') {
      const isFinal = entry.final === true || entry.state === 'final';
      const at = isFinal ? (settledPositionOf(entry) ?? authoredContentSeq(entry)) : authoredContentSeq(entry);
      if (entry.turnOrigin !== undefined && entry.turnOrigin !== null &&
          (isFinal || (entryPosition < entry.turnOrigin && at >= entry.turnOrigin))) {
        // A projected final's (or post-steer promoted streaming message's) origin is authoritative
        // when present, while an ordinary streaming revision still yields to a newly proved lower
        // turn anchor on its local turn.
        turnAnchor = entry.turnOrigin;
      } else if (entry.turnId && continuedTo.has(entry.turnId) && (isFinal || entry.contentSeq !== 0)) {
        const endInfo = turnEndOrigins.get(entry.turnId);
        if (endInfo && at > endInfo.endOrigin) {
          const terminalTurn = terminalContinuedTurn(entry.turnId, at);
          const terminalAnchor = anchors.get(terminalTurn);
          if (terminalAnchor !== undefined) turnAnchor = terminalAnchor;
        }
      }
    }
    const anchor = turnAnchor ?? entry.turnOrigin ?? inferredAnchor ?? entryPosition;
    const held = groups.get(anchor);
    if (held) held.push(entry);
    else groups.set(anchor, [entry]);
    if (entry.kind === 'turn_start' && entry.turnId) pendingAnchor = anchors.get(entry.turnId);
  }

  const continuedAnchors = new Set<number>();
  for (const [sourceTurn, targetTurn] of continuedTo) {
    const sAnchor = anchors.get(sourceTurn);
    if (sAnchor !== undefined) continuedAnchors.add(sAnchor);
    const tAnchor = anchors.get(targetTurn);
    if (tAnchor !== undefined) continuedAnchors.add(tAnchor);
  }

  const out: T[] = [];
  for (const anchor of [...groups.keys()].sort((a, b) => a - b)) {
    const group = groups.get(anchor)!;
    const isContinued = continuedAnchors.has(anchor) || group.some(entry => entry.kind === 'turn_end' && entry.continued === true);
    const ends = closing(group, isContinued);
    // A streaming message opened before this turn and updated after it started cannot rely on
    // its pre-steer timestamp or origin inside the continuation; floor it by prior group items
    // and tie-break by authoredContentSeq so it stays in live order until closing().
    const promotedStreaming = new Set<T>();
    for (const entry of group) {
      if (entry.kind === 'assistant_message' && entry.final !== true && entry.state !== 'final' &&
          position(entry) < anchor && authoredContentSeq(entry) > anchor) {
        promotedStreaming.add(entry);
        sortPos.set(entry, authoredContentSeq(entry));
      }
    }
    placeBefore(group, promotedStreaming);
    for (const entry of promotedStreaming) {
      const at = sortPos.get(entry)!;
      let floorTime = authoredTimeOf(entry) ?? entry.time;
      for (const other of group) {
        if (promotedStreaming.has(other) || other.kind === 'turn_end') continue;
        if (position(other) > at) continue;
        const otherTime = readBefore.get(other) ?? authoredTimeOf(other) ?? other.time;
        if (Number.isFinite(otherTime) && (!Number.isFinite(floorTime) || otherTime > floorTime)) floorTime = otherTime;
      }
      if (Number.isFinite(floorTime)) promotedTime.set(entry, floorTime);
    }
    group.sort((a, b) => rank(a, ends) - rank(b, ends) || byTime(a, b));
    out.push(...group);
  }
  return out;
}
