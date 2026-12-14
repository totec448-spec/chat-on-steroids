/**
 * A worker's brief: the run's shared context, when the prime gave one, before the worker's own
 * task. Both sides live here, so the format the worker receives and the task the app shows from
 * it cannot drift apart.
 */
const CONTEXT_HEADING = 'Shared context for every worker in this run:';
const TASK_HEADING = '\n\nYour task:\n';

export function workerBrief(context: string, task: string): string {
  if (!context) return task;
  return `${CONTEXT_HEADING}\n${context}${TASK_HEADING}${task}`;
}

/** The worker's own task from its brief: the shared context, the same for every worker, removed. */
export const WORKER_ROLE_BRIEF_PREFIX = {
  explorer: '[Role: explorer — Inspect files, symbols, and architecture read-only; do not edit files or run mutating commands.]',
  reviewer: '[Role: reviewer — Inspect code, diffs, and tests critically for bugs or regressions; do not modify files or spawn workers.]',
  'test-runner': '[Role: test-runner — Run targeted build, typecheck, and test commands and report pass/fail diagnostics without modifying files.]'
} as const;

const GENERATED_ROLE_PREFIXES: readonly string[] = Object.values(WORKER_ROLE_BRIEF_PREFIX);

export function stripGeneratedRolePrefix(text: string): string {
  for (const prefix of GENERATED_ROLE_PREFIXES) {
    if (text.startsWith(prefix)) {
      const after = text.slice(prefix.length);
      const nlMatch = /^\r?\n{2}/.exec(after);
      if (nlMatch) return after.slice(nlMatch[0].length).trim() || text;
    }
  }
  return text;
}

export function workerOwnTask(brief: string, preset?: 'general' | 'explorer' | 'reviewer' | 'test-runner'): string {
  let own = brief;
  if (brief.startsWith(CONTEXT_HEADING)) {
    const at = brief.indexOf(TASK_HEADING);
    if (at >= 0 && brief.indexOf(TASK_HEADING, at + TASK_HEADING.length) < 0) {
      own = brief.slice(at + TASK_HEADING.length).trim() || brief;
    }
  }
  if (preset === 'general') return own;
  if (preset) {
    const prefix = WORKER_ROLE_BRIEF_PREFIX[preset];
    if (own.startsWith(prefix)) {
      const nlMatch = /^\r?\n{2}/.exec(own.slice(prefix.length));
      if (nlMatch) return own.slice(prefix.length + nlMatch[0].length).trim() || own;
    }
    return own;
  }
  return stripGeneratedRolePrefix(own);
}
