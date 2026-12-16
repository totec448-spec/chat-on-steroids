import { logInfo, logWarn } from './logger.js';
import { mainText } from './main-texts.js';
import { inspectSessionPlan } from './session/store.js';

/**
 * How often one chat is asked about unfinished update_plan steps after the helper said the goal is met (#2508). Small
 * on purpose: each ask is one more turn sent to the chat, and the plan is the chat's own note, not a contract. After
 * this many asks the completion is believed, whatever the plan still lists.
 */
export const MAX_PLAN_CLOSEOUT_ASKS = 2;

const MAX_LISTED_STEPS = 12;
/**
 * Chats with a count open right now. `count` is the asks that reached the chat, `held` the questions prepared and not yet
 * handed on or dropped: both count against the bound, so two callers preparing for one chat (a Goal draft waiting on the
 * send check, a finish follow-up of a later turn) cannot together send a third. A count is dropped when a stop is accepted.
 * It is never evicted to make room: with the table full a chat that is not in it simply has its stop accepted, because
 * forgetting another chat's count would hand that chat a third ask. Counts untouched for a day are released first.
 */
const asked = new Map<string, { count: number; held: number; at: number }>();
export const MAX_TRACKED_CHATS = 200;
const STALE_COUNT_MS = 24 * 60 * 60 * 1000;

export function resetPlanCloseoutForTests(): void {
  asked.clear();
}

/**
 * What the closeout decided for one stop. A question that is prepared holds one of the chat's asks until the caller says
 * what became of it, because a caller can still discard it (a retired draft, a follow-up that a newer turn replaced):
 * - `text` is the question, or null when the stop should stand;
 * - `commit()` turns the held ask into a counted one once the question is really handed on;
 * - `accept()` ends the chat's count once the stop is really accepted (not while it is held for review);
 * - `release()` gives the held ask back when the caller drops the result. Always safe to call.
 */
export interface PlanCloseout {
  readonly text: string | null;
  commit(): void;
  accept(): void;
  release(): void;
}

/**
 * Ends one chat's count of used asks, keeping any held reservations. Called when a stop is accepted, and also for a stop
 * because only the user can act: that one skips the question, but once the person acts the chat starts afresh (#2387).
 */
export function endPlanCloseoutCount(conversationId: string): void {
  const entry = asked.get(conversationId);
  if (!entry) return;
  if (entry.held > 0) entry.count = 0; else asked.delete(conversationId);
}

/** True when one more chat can be tracked: a place is free, or counts left alone for a day were released. */
function makeRoom(): boolean {
  if (asked.size < MAX_TRACKED_CHATS) return true;
  const cutoff = Date.now() - STALE_COUNT_MS;
  for (const [id, entry] of asked) if (entry.held === 0 && entry.at < cutoff) asked.delete(id);
  return asked.size < MAX_TRACKED_CHATS;
}

/**
 * Decides what a stop that the helper called "goal met" should do about unfinished update_plan steps: ask the chat
 * (`text`) or let the stop stand (`text` null) because nothing is unfinished, the plan cannot be read, the chat was
 * already asked (or has questions held) {@link MAX_PLAN_CLOSEOUT_ASKS} times, or the table of counts is full. A question
 * holds its ask from here until `commit` or `release`. Every decision writes one log line; the ask itself is logged by
 * `commit`. Goal only: Loop repeats its message whatever the plan says (#2346).
 */
export async function planCloseoutAsk(sessionId: string, conversationId: string, model: string): Promise<PlanCloseout> {
  const stands = (): PlanCloseout => ({
    text: null, commit() {}, release() {},
    accept() { endPlanCloseoutCount(conversationId); }
  });
  let inspected;
  try {
    inspected = await inspectSessionPlan(sessionId);
  } catch (error) {
    logWarn(`goal: could not read the plan of ${conversationId} (${error instanceof Error ? error.name : 'error'}); accepting that ${model} says the goal is met`);
    return stands();
  }
  if (inspected.damage) {
    logWarn(`goal: the plan of ${conversationId} is damaged (${inspected.damage}) and cannot be read; accepting that ${model} says the goal is met`);
    return stands();
  }
  const { plan } = inspected;
  const open = plan?.plan.filter(step => step.status !== 'completed') ?? [];
  if (!open.length) {
    logInfo(`goal: ${plan ? 'every update_plan step is completed' : 'there is no update_plan'} in ${conversationId}; accepting that ${model} says the goal is met`);
    return stands();
  }
  const existing = asked.get(conversationId);
  const used = (existing?.count ?? 0) + (existing?.held ?? 0);
  if (used >= MAX_PLAN_CLOSEOUT_ASKS) {
    logInfo(`goal: asked ${used} times about ${open.length} unfinished step(s); accepting completion in ${conversationId} as ${model} says the goal is met`);
    return stands();
  }
  if (!existing && !makeRoom()) {
    logInfo(`goal: ${MAX_TRACKED_CHATS} chats already have a plan question open; not asking about ${open.length} unfinished step(s) in ${conversationId} and accepting that ${model} says the goal is met`);
    return stands();
  }
  const entry = existing ?? { count: 0, held: 0, at: Date.now() };
  entry.held += 1;
  asked.set(conversationId, entry);
  // Written in the interface language the renderer published (MAIN_TEXTS); a step's own words go in after translation.
  const listed = open.slice(0, MAX_LISTED_STEPS)
    .map(step => mainText(step.status === 'in_progress' ? '- {0} (in progress)' : '- {0} (pending)').replace('{0}', () => step.step)).join('\n');
  const text = mainText('Before this is finished: update_plan still lists these steps as unfinished:') + '\n' + listed +
    (open.length > MAX_LISTED_STEPS ? '\n' + mainText('- and {0} more').replace('{0}', () => String(open.length - MAX_LISTED_STEPS)) : '') +
    '\n' + mainText('For each one, either finish it and mark it completed in update_plan, or mark it completed and say in one line why it is no longer needed (for example because the request changed).') +
    ' ' + mainText('If only I can do a step, say which one. Then give the final answer.');
  let done = false;
  /** Gives the held ask back; the chat leaves the table when it has neither a count nor a held ask. */
  const letGo = (counted: boolean): number => {
    done = true;
    const current = asked.get(conversationId);
    if (!current) return 0;
    current.held = Math.max(0, current.held - 1);
    if (counted) { current.count += 1; current.at = Date.now(); }
    if (current.count === 0 && current.held === 0) asked.delete(conversationId);
    return current.count;
  };
  return {
    text,
    commit() {
      if (done) return;
      const now = letGo(true);
      logInfo(`goal: ${model} says the goal is met in ${conversationId} but update_plan has ${open.length} unfinished step(s); asking the chat to close or retire them (${now}/${MAX_PLAN_CLOSEOUT_ASKS})`);
    },
    accept() {},
    release() { if (!done) letGo(false); }
  };
}
