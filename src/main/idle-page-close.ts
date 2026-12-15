/**
 * Opt-in idle page closer (#2303): the app lets the browser close the ChatGPT page of a chat that
 * has been quiet for the time the person chose, so a long-running browser stops holding the memory
 * of every conversation it ever opened.
 *
 * This module only decides whether the app grants closure. The extension still proves, on the
 * exact document, that nothing is typed or generating, never closes a pinned tab, and keeps the
 * tab the person is looking at or used recently. The chat, its history and its queue stay in the
 * app; the next message for it opens the page again through the ordinary outbox.
 *
 * Rules, checked in this order (the first that applies decides):
 *   off            the setting is 0                                  -> nothing is decided or logged
 *   no-record      no recorded work to time the idle period from     -> keep
 *   within-grace   the last work is newer than the chosen time       -> keep (not a decision; silent)
 *   turn-open      the chat has an open turn                         -> keep
 *   tool-running   a local tool call of the chat runs                -> keep
 *   queued-input   a message is queued or being sent for the chat    -> keep
 *   approval       the page shows ChatGPT's approval card            -> keep
 *   goal-active    Goal or Loop drives the chat                      -> keep
 *   app-hold       a live-work grant, continuation or waking worker  -> keep
 *   continuation-destination  the chat an unfinished Compact & Resume moves into -> keep
 *   idle           none of the above                                 -> grant
 */

export const IDLE_PAGE_CLOSE_MIN_MINUTES = 5;
export const IDLE_PAGE_CLOSE_MAX_MINUTES = 1440;
const MINUTE_MS = 60_000;
/** Chats whose last decision is remembered, so a repeated poll does not repeat its log line. */
const LOGGED_LIMIT = 1000;

/** The chosen idle time in milliseconds, or null while the setting is off or damaged. */
export function idlePageCloseAfterMs(minutes: unknown): number | null {
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes <= 0) return null;
  return Math.min(IDLE_PAGE_CLOSE_MAX_MINUTES, Math.max(IDLE_PAGE_CLOSE_MIN_MINUTES, minutes)) * MINUTE_MS;
}

export interface IdlePageFacts {
  conversationId: string;
  /** The newest recorded work of the chat (a turn, a tool call, a delivered message), or null. */
  lastWorkAt: number | null;
  turnOpen: boolean;
  runningToolCalls: number;
  /** A message for the chat is queued, handed to the browser or being sent. */
  queuedInput: boolean;
  approvalWaiting: boolean;
  goalActive: boolean;
  /** The app holds the page for live work, a pending continuation or a waking worker. */
  appHold: boolean;
  /**
   * The chat is the destination of a Compact & Resume whose ticket is still open (#1012): the new
   * chat the brief is typed into or already sits in, before the move is committed or given up.
   * The source chat of an open ticket is already `appHold`.
   */
  continuationDestination: boolean;
}

export type IdlePageKeep = 'off' | 'no-record' | 'within-grace' | 'turn-open' | 'tool-running' | 'queued-input' |
  'approval-waiting' | 'goal-active' | 'app-hold' | 'continuation-destination';
export type IdlePageDecision = { close: true; reason: 'idle' } | { close: false; reason: IdlePageKeep };

export function decideIdlePageClose(facts: IdlePageFacts, afterMs: number | null, now: number): IdlePageDecision {
  if (afterMs === null) return { close: false, reason: 'off' };
  if (facts.lastWorkAt === null || !Number.isFinite(facts.lastWorkAt)) return { close: false, reason: 'no-record' };
  if (now - facts.lastWorkAt < afterMs) return { close: false, reason: 'within-grace' };
  if (facts.turnOpen) return { close: false, reason: 'turn-open' };
  if (facts.runningToolCalls > 0) return { close: false, reason: 'tool-running' };
  if (facts.queuedInput) return { close: false, reason: 'queued-input' };
  if (facts.approvalWaiting) return { close: false, reason: 'approval-waiting' };
  if (facts.goalActive) return { close: false, reason: 'goal-active' };
  if (facts.appHold) return { close: false, reason: 'app-hold' };
  if (facts.continuationDestination) return { close: false, reason: 'continuation-destination' };
  return { close: true, reason: 'idle' };
}

const KEEP_TEXT: Record<Exclude<IdlePageKeep, 'off' | 'within-grace'>, string> = {
  'no-record': 'it has no recorded work to count its idle time from',
  'turn-open': 'a turn of it is still open',
  'tool-running': 'a tool call of it is running',
  'queued-input': 'a message is queued or being sent for it',
  'approval-waiting': 'ChatGPT shows an approval card that waits for an answer',
  'goal-active': 'Goal or Loop is driving it',
  'app-hold': 'the app holds it for live work, a continuation or a waking worker',
  'continuation-destination': 'a Compact & Resume is still moving into it'
};

/** The last decision logged per chat: a repeated poll with the same decision says nothing new. */
const logged = new Map<string, string>();

/**
 * The chats whose pages the app grants for closing. Writes one log line per chat and decision:
 * the grant, or the rule that keeps an otherwise idle page open. Not being idle long enough yet is
 * the default state of every chat, not a decision, and is silent.
 */
export function selectIdlePages(
  facts: IdlePageFacts[], afterMs: number | null, now: number, log: (line: string) => void,
  /** Every chat any connected browser still shows; a decision is forgotten only when none does. */
  openAnywhere?: ReadonlySet<string>
): string[] {
  if (afterMs === null) {
    logged.clear();
    return [];
  }
  const closable: string[] = [];
  const present = new Set<string>();
  const minutes = Math.round(afterMs / MINUTE_MS);
  for (const chat of facts) {
    present.add(chat.conversationId);
    const decision = decideIdlePageClose(chat, afterMs, now);
    if (decision.close) closable.push(chat.conversationId);
    if (decision.reason === 'within-grace' || decision.reason === 'off') {
      logged.delete(chat.conversationId);
      continue;
    }
    if (logged.get(chat.conversationId) === decision.reason) continue;
    logged.delete(chat.conversationId);
    logged.set(chat.conversationId, decision.reason);
    log(decision.close
      ? `idle pages: ${chat.conversationId} has been idle for ${minutes} minutes or more with nothing running, queued or waiting; its page may close, and its chat stays in the app`
      : `idle pages: ${chat.conversationId} is idle but its page stays open: ${KEEP_TEXT[decision.reason]}`);
  }
  for (const id of [...logged.keys()]) if (!present.has(id) && !openAnywhere?.has(id)) logged.delete(id);
  while (logged.size > LOGGED_LIMIT) logged.delete(logged.keys().next().value as string);
  return closable;
}

export function resetIdlePageCloseForTests(): void {
  logged.clear();
}
