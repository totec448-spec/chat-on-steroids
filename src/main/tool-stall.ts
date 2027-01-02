/**
 * A Goal chat that answers without touching its tools.
 *
 * Measured on one person's recorded chats (1,271 turns, 2027-01-02): after a turn that used tools, 13% of the next turns
 * used none; after one that used none, 66%; after five in a row, about 90%. The chat copies its own "no tool was used in
 * this turn" answer, so wording the next prompt differently does not get it out. A fresh chat does not hold those answers.
 * So Goal nudges once, then moves the work to a fresh chat with Compact & Resume, and when fresh chats do not help either
 * it slows down instead of typing a new prompt every half minute.
 */
import { readRecentEvents } from './session/store.js';
import type { SessionEvent } from '../shared/session.js';

/** Turns in a row without a tool call before the work moves to a fresh chat. */
export const STALL_TURNS = 2;
/** After a move, the old chat's own summary turn also has no tool call, so one more is needed. */
export const STALL_TURNS_AFTER_MOVE = 3;
/** A chat that never used a tool may have a goal that needs none (writing, say): it gets this much more patience. */
export const UNUSED_NUDGE_TURNS = 3;
export const UNUSED_STALL_TURNS = 5;
/** Fresh chats tried in a row before Goal slows down. */
export const MAX_STALL_MOVES = 2;
export const STALL_WAIT_MS = 10 * 60_000;

/** Calls that only wait are not work, exactly as Goal's own count reads them. */
const HOLD_TOOLS: ReadonlySet<string> = new Set(['session_finish', 'keep_astra_on_forever']);

const READ_EVENTS = 400;
interface StallState { moves: number; since: number }
const stalls = new Map<string, StallState>();
export function resetToolStallsForTests(): void { stalls.clear(); }

/**
 * How many of the newest completed turns (started after `since`) ran without one local tool call, counting back from the
 * last.
 */
export function toollessStreak(events: readonly SessionEvent[], since = 0): number {
  const starts = new Map<string, number>();
  const turns: Array<{ id: string; from: number; to: number }> = [];
  const calls: Array<{ turnId?: string; time: number }> = [];
  for (const event of events) {
    if (event.kind === 'turn_start' && event.turnId) { if (!starts.has(event.turnId)) starts.set(event.turnId, event.time); }
    else if (event.kind === 'turn_end' && event.turnId) {
      const from = starts.get(event.turnId);
      // A stopped or failed turn says nothing about whether ChatGPT would have used its tools.
      if (from !== undefined && event.outcome === 'completed') turns.push({ id: event.turnId, from, to: event.time });
    } else if (event.kind === 'tool_call' && event.source === 'mcp' && !HOLD_TOOLS.has(event.call.tool)) {
      calls.push({ ...(event.turnId ? { turnId: event.turnId } : {}), time: event.time });
    }
  }
  let streak = 0;
  for (const turn of turns.reverse()) {
    if (turn.from <= since) break;
    // Attribution can name the turn late or not at all; a call inside the turn's own time is its call too.
    if (calls.some(call => call.turnId === turn.id || (call.time >= turn.from && call.time <= turn.to + 2_000))) break;
    streak++;
  }
  return streak;
}

export type StallStep = 'none' | 'nudge' | 'move' | 'wait';

export function stallStep(events: readonly SessionEvent[], streak: number, state?: StallState): StallStep {
  if (!streak) return 'none';
  // The read is bounded, so a long run of turns without tools could push the last call out of it: that is no fresh chat.
  const unused = !state && events.length < READ_EVENTS && !events.some(event => event.kind === 'tool_call' && event.source === 'mcp');
  if (unused && streak < UNUSED_STALL_TURNS) return streak < UNUSED_NUDGE_TURNS ? 'none' : 'nudge';
  if (streak < (state ? STALL_TURNS_AFTER_MOVE : STALL_TURNS)) return 'nudge';
  return (state?.moves ?? 0) < MAX_STALL_MOVES ? 'move' : 'wait';
}

/** What Goal does about this chat before its next message. */
export async function nextStallStep(sessionId: string): Promise<{ step: StallStep; streak: number }> {
  const events = await readRecentEvents(sessionId, READ_EVENTS, { kinds: ['turn_start', 'turn_end', 'tool_call'] });
  const state = stalls.get(sessionId);
  const streak = toollessStreak(events, state?.since ?? 0);
  if (!streak) {
    // Any completed turn since the last move that did use tools ends the episode.
    if (state && events.some(event => event.kind === 'tool_call' && event.source === 'mcp' && event.time > state.since)) stalls.delete(sessionId);
    return { step: 'none', streak };
  }
  return { step: stallStep(events, streak, state), streak };
}

export function noteStallMove(sessionId: string, now = Date.now()): void {
  stalls.set(sessionId, { moves: (stalls.get(sessionId)?.moves ?? 0) + 1, since: now });
}
/** After the wait the whole ladder starts again. */
export function noteStallWaited(sessionId: string): void { stalls.delete(sessionId); }

/** Goes before the next message: one concrete call, said first. */
export const TOOL_NUDGE = 'Your last answer used no tools, so nothing was done. Begin this answer with a real call to the Chat On Steroids Core tool `exec_command` ' +
  '(for example `pwd && ls` in the project folder), before any prose, then keep calling tools until the next piece of work is finished. ' +
  'The tools are connected. If a call fails, quote its exact error.\n\n';

/** What the old chat is asked to put into its summary for the fresh one. */
export const STALL_FOCUS = 'the exact next actions, file paths and commands. This chat stopped calling its tools, so the work moves to a fresh chat: ' +
  'describe only the work and its real state, leave out every remark about tools not being used or available, and make the first next step a concrete exec_command call.';
