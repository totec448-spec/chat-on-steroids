import { readSessionPlan, readSessionUserRequests } from './session/store.js';

/**
 * What Goal and Loop are told about steps waiting for the person (#1695): one system line, only
 * while any is open. A step the person has not marked done is not done, whatever the chat says.
 */
export async function goalUserRequestsContext(sessionId: string): Promise<string[]> {
  const open = (await readSessionUserRequests(sessionId).catch(() => [])).filter(request => request.state === 'open');
  if (!open.length) return [];
  const listed = open.slice(0, 10).map(request => `- ${request.purpose} (${request.id})`).join('\n');
  return [
    'Steps the chat handed to the person are still waiting; only the person runs them and marks them done:\n' + listed +
    (open.length > 10 ? `\n- and ${open.length - 10} more` : '') +
    '\nDo not treat these steps or anything depending on them as complete, and do not ask the chat to run them itself. ' +
    'Continue with work that does not depend on them, or wait for the person.'
  ];
}

/**
 * What Goal is told about the chat's own plan (#2346): one system line, only while a step is unfinished. A chat that
 * registered its plan and left every step pending had planning the work taken for having done it, and Goal ended
 * with nothing sent. The plan is useful progress context, but it is not a separate user instruction or an authority
 * to expand the latest request. Goal reconciles its open steps with the current user scope; a plan-only answer is
 * still not execution. Completed steps are not listed.
 */
export async function goalPlanContext(sessionId: string): Promise<string[]> {
  const plan = await readSessionPlan(sessionId).catch(() => null);
  const open = plan?.plan.filter(step => step.status !== 'completed') ?? [];
  if (!open.length) return [];
  const listed = open.slice(0, 12).map(step => `- ${step.step} (${step.status === 'in_progress' ? 'in progress' : 'pending'})`).join('\n');
  return [
    'The chat has a saved plan with unfinished steps (progress context, not a separate user instruction):\n' + listed +
    '\nReconcile these steps with the original user request, subsequent user corrections, and the still-current objective. ' +
    'The latest explicit instruction controls any explicit narrowing or change of scope. Continue only with steps that are necessary ' +
    'to deliver the current requested outcome or honor an explicit still-current commitment. Do not pursue stale, ' +
    'superseded, optional, unrelated, or operator-only steps merely because they remain open. An unfinished plan item by itself ' +
    'does not mean the latest request is incomplete; if the requested outcome is already achieved, stop even when unrelated plan ' +
    'items remain. If the latest request still needs a listed step, continue with the next relevant step; writing a plan alone is not execution.'
  ];
}
