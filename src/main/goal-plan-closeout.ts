import { logInfo, logWarn } from './logger.js';
import { mainText } from './main-texts.js';
import { readSessionPlan } from './session/store.js';

/**
 * How often one chat is asked about unfinished update_plan steps after the helper said the goal is met (#2508). Small
 * on purpose: each ask is one more turn sent to the chat, and the plan is the chat's own note, not a contract. After
 * this many asks the completion is believed, whatever the plan still lists.
 */
export const MAX_PLAN_CLOSEOUT_ASKS = 2;

const MAX_LISTED_STEPS = 12;
/** Chats with a count open right now; a count is dropped as soon as a stop is accepted or the plan has nothing open. */
const asked = new Map<string, number>();
const MAX_TRACKED_CHATS = 200;

export function resetPlanCloseoutForTests(): void {
  asked.clear();
}

/**
 * The message that gives the chat one more chance to close its plan, or null when the stop should stand: nothing is
 * unfinished, the plan cannot be read, or the chat was already asked {@link MAX_PLAN_CLOSEOUT_ASKS} times. Writes one
 * log line for every decision it takes. Goal only: Loop repeats its message whatever the plan says (#2346).
 */
export async function planCloseoutAsk(sessionId: string, conversationId: string, model: string): Promise<string | null> {
  let plan;
  try {
    plan = await readSessionPlan(sessionId);
  } catch (error) {
    asked.delete(conversationId);
    logWarn(`goal: could not read the plan of ${conversationId} (${error instanceof Error ? error.name : 'error'}); accepting that ${model} says the goal is met`);
    return null;
  }
  const open = plan?.plan.filter(step => step.status !== 'completed') ?? [];
  if (!open.length) {
    asked.delete(conversationId);
    return null;
  }
  const count = asked.get(conversationId) ?? 0;
  if (count >= MAX_PLAN_CLOSEOUT_ASKS) {
    asked.delete(conversationId);
    logInfo(`goal: asked ${count} times about ${open.length} unfinished step(s); accepting completion in ${conversationId} as ${model} says the goal is met`);
    return null;
  }
  asked.delete(conversationId);
  asked.set(conversationId, count + 1);
  while (asked.size > MAX_TRACKED_CHATS) asked.delete(asked.keys().next().value!);
  logInfo(`goal: ${model} says the goal is met in ${conversationId} but update_plan has ${open.length} unfinished step(s); asking the chat to close or retire them (${count + 1}/${MAX_PLAN_CLOSEOUT_ASKS})`);
  // Written in the interface language the renderer published (MAIN_TEXTS); a step's own words go in after translation.
  const listed = open.slice(0, MAX_LISTED_STEPS)
    .map(step => mainText(step.status === 'in_progress' ? '- {0} (in progress)' : '- {0} (pending)').replace('{0}', () => step.step)).join('\n');
  return mainText('Before this is finished: update_plan still lists these steps as unfinished:') + '\n' + listed +
    (open.length > MAX_LISTED_STEPS ? '\n' + mainText('- and {0} more').replace('{0}', () => String(open.length - MAX_LISTED_STEPS)) : '') +
    '\n' + mainText('For each one, either finish it and mark it completed in update_plan, or mark it completed and say in one line why it is no longer needed (for example because the request changed).') +
    ' ' + mainText('If only I can do a step, say which one. Then give the final answer.');
}
