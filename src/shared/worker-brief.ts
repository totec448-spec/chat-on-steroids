import type { WorkerRolePreset } from './session.js';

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

export const WORKER_ROLE_BRIEF_PREFIX = {
  explorer: '[Role: explorer — Inspect files, symbols, and architecture read-only; do not edit files or run mutating commands.]',
  reviewer: '[Role: reviewer — Inspect code, diffs, and tests critically for bugs or regressions; do not modify files or spawn workers.]',
  'test-runner': '[Role: test-runner — Run targeted checks and report pass/fail diagnostics; do not edit source files. Commands can write test or build artifacts.]'
} as const satisfies Record<Exclude<WorkerRolePreset, 'general'>, string>;

// Persisted briefs from before the command-role wording changed still need to display their task.
const LEGACY_TEST_RUNNER_PREFIX = '[Role: test-runner — Run targeted build, typecheck, and test commands and report pass/fail diagnostics without modifying files.]';

/** A role-like instruction in authored text is not evidence that the app added it. */
export function workerOwnTask(brief: string, preset: WorkerRolePreset = 'general'): string {
  const prefixes: string[] = preset === 'general' ? [] : [WORKER_ROLE_BRIEF_PREFIX[preset]];
  if (preset === 'test-runner') prefixes.push(LEGACY_TEST_RUNNER_PREFIX);
  let own = brief;
  if (brief.startsWith(CONTEXT_HEADING)) {
    const first = brief.indexOf(TASK_HEADING);
    if (first >= 0 && brief.indexOf(TASK_HEADING, first + TASK_HEADING.length) < 0) {
      own = brief.slice(first + TASK_HEADING.length).trim() || brief;
    } else if (first >= 0) {
      // A heading in the shared context or the task is ambiguous unless exactly
      // one heading introduces the matching generated role instruction.
      const matches = prefixes.flatMap(prefix => {
        const marker = `${TASK_HEADING}${prefix}`;
        const at = brief.indexOf(marker);
        if (at < 0) return [];
        const next = brief.indexOf(marker, at + marker.length);
        return next < 0 ? [at] : [at, next];
      });
      if (matches.length === 1) own = brief.slice(matches[0]! + TASK_HEADING.length).trim() || brief;
    }
  }
  for (const prefix of prefixes) {
    if (!own.startsWith(prefix)) continue;
    const rest = own.slice(prefix.length);
    if (/^(?:\r?\n){2}/.test(rest)) return rest.trim() || own;
  }
  return own;
}
