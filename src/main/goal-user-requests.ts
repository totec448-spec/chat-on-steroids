import { logWarn } from './logger.js';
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

export interface UnfinishedPlanStep {
  step: string;
  status: 'pending' | 'in_progress';
}

export async function unfinishedPlanSteps(sessionId: string): Promise<UnfinishedPlanStep[]> {
  const plan = await readSessionPlan(sessionId).catch(error => {
    const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : 'ERR_READ_PLAN';
    logWarn(`goal: could not read session plan for ${sessionId} (${code}); treating unfinished steps as empty`);
    return null;
  });
  const open = plan?.plan.filter(step => step.status !== 'completed') ?? [];
  return open.map(step => ({ step: step.step, status: step.status === 'in_progress' ? 'in_progress' : 'pending' }));
}

export function formatUnfinishedPlanSteps(steps: readonly UnfinishedPlanStep[]): string {
  return steps.slice(0, 12).map(step => `- ${step.step} (${step.status === 'in_progress' ? 'in progress' : 'pending'})`).join('\n');
}

/**
 * What Goal is told about the chat's own plan (#2346): one system line, only while a step is unfinished. A chat that
 * registered its plan and left every step pending had planning the work taken for having done it, and Goal ended
 * with nothing sent. The plan is the chat's own statement of what is left, so the request is not complete while it holds
 * an unfinished step. Completed steps are not listed.
 */
export async function goalPlanContext(sessionId: string): Promise<string[]> {
  const open = await unfinishedPlanSteps(sessionId);
  if (!open.length) return [];
  const listed = formatUnfinishedPlanSteps(open);
  return [
    'The chat registered a plan with unfinished steps:\n' + listed +
    '\nThe request is not complete while any of these is unfinished, even when the plan itself is agreed and written down. ' +
    'Do not answer that nothing more is needed because the plan exists. Write the message that moves the chat on to the next unfinished step, ' +
    'unless it is waiting for the person or for a step that only the person can run.'
  ];
}
