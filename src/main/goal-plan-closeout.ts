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
 * Chats with a count open right now; a count is dropped as soon as a stop is accepted or the plan has nothing open. A count
 * is never evicted to make room: with the table full a chat that is not in it simply has its stop accepted, because
 * forgetting another chat's count would hand that chat a third ask. Counts untouched for a day are released first.
 */
const asked = new Map<string, { count: number; at: number }>();
export const MAX_TRACKED_CHATS = 200;
const STALE_COUNT_MS = 24 * 60 * 60 * 1000;

export function resetPlanCloseoutForTests(): void {
  asked.clear();
}

/** A prepared question. Nothing is counted until the caller has accepted it: call `commit` when it is really going to the chat. */
export interface PlanCloseout {
  readonly text: string;
  commit(): void;
}

/**
 * The message that gives the chat one more chance to close its plan, or null when the stop should stand: nothing is
 * unfinished, the plan cannot be read, the chat was already asked {@link MAX_PLAN_CLOSEOUT_ASKS} times, or the table of
 * counts is full. Preparing the question counts nothing, so a caller that drops it (a retired draft, a finish follow-up
 * that a newer turn replaced) costs the chat none of its asks. Every decision writes one log line; the ask itself is
 * logged by `commit`. Goal only: Loop repeats its message whatever the plan says (#2346).
 */
export async function planCloseoutAsk(sessionId: string, conversationId: string, model: string): Promise<PlanCloseout | null> {
  let inspected;
  try {
    inspected = await inspectSessionPlan(sessionId);
  } catch (error) {
    asked.delete(conversationId);
    logWarn(`goal: could not read the plan of ${conversationId} (${error instanceof Error ? error.name : 'error'}); accepting that ${model} says the goal is met`);
    return null;
  }
  if (inspected.damage) {
    asked.delete(conversationId);
    logWarn(`goal: the plan of ${conversationId} is damaged (${inspected.damage}) and cannot be read; accepting that ${model} says the goal is met`);
    return null;
  }
  const { plan } = inspected;
  const open = plan?.plan.filter(step => step.status !== 'completed') ?? [];
  if (!open.length) {
    asked.delete(conversationId);
    logInfo(`goal: ${plan ? 'every update_plan step is completed' : 'there is no update_plan'} in ${conversationId}; accepting that ${model} says the goal is met`);
    return null;
  }
  const count = asked.get(conversationId)?.count ?? 0;
  if (count >= MAX_PLAN_CLOSEOUT_ASKS) {
    asked.delete(conversationId);
    logInfo(`goal: asked ${count} times about ${open.length} unfinished step(s); accepting completion in ${conversationId} as ${model} says the goal is met`);
    return null;
  }
  if (!asked.has(conversationId) && !makeRoom()) {
    logInfo(`goal: ${MAX_TRACKED_CHATS} chats already have a plan question open; not asking about ${open.length} unfinished step(s) in ${conversationId} and accepting that ${model} says the goal is met`);
    return null;
  }
  // Written in the interface language the renderer published (MAIN_TEXTS); a step's own words go in after translation.
  const listed = open.slice(0, MAX_LISTED_STEPS)
    .map(step => mainText(step.status === 'in_progress' ? '- {0} (in progress)' : '- {0} (pending)').replace('{0}', () => step.step)).join('\n');
  const text = mainText('Before this is finished: update_plan still lists these steps as unfinished:') + '\n' + listed +
    (open.length > MAX_LISTED_STEPS ? '\n' + mainText('- and {0} more').replace('{0}', () => String(open.length - MAX_LISTED_STEPS)) : '') +
    '\n' + mainText('For each one, either finish it and mark it completed in update_plan, or mark it completed and say in one line why it is no longer needed (for example because the request changed).') +
    ' ' + mainText('If only I can do a step, say which one. Then give the final answer.');
  let committed = false;
  return {
    text,
    commit() {
      if (committed) return;
      committed = true;
      const now = asked.get(conversationId)?.count ?? 0;
      if (now >= MAX_PLAN_CLOSEOUT_ASKS || (!asked.has(conversationId) && !makeRoom())) return;
      asked.delete(conversationId);
      asked.set(conversationId, { count: now + 1, at: Date.now() });
      logInfo(`goal: ${model} says the goal is met in ${conversationId} but update_plan has ${open.length} unfinished step(s); asking the chat to close or retire them (${now + 1}/${MAX_PLAN_CLOSEOUT_ASKS})`);
    }
  };
}

/** True when a chat that is not tracked yet can be: the table has a free place, or counts left alone for a day were released. */
function makeRoom(): boolean {
  if (asked.size < MAX_TRACKED_CHATS) return true;
  const cutoff = Date.now() - STALE_COUNT_MS;
  for (const [id, entry] of asked) if (entry.at < cutoff) asked.delete(id);
  return asked.size < MAX_TRACKED_CHATS;
}
