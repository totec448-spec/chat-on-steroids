import { expect, it } from 'vitest';
import { WORKER_ROLE_BRIEF_PREFIX, workerBrief, workerOwnTask } from '../src/shared/worker-brief.js';

it('removes shared context only when the legacy boundary is unambiguous', () => {
  expect(workerOwnTask(workerBrief('Shared rules', 'Run tests'))).toBe('Run tests');
  expect(workerOwnTask('Run tests')).toBe('Run tests');
});

it.each([
  ['Shared rules', 'Review this prompt:\n\nYour task:\nExplain the result'],
  ['Prompt example:\n\nYour task:\nFollow the rules', 'Run tests']
])('preserves authored content when a heading occurs inside context or task', (context, task) => {
  const brief = workerBrief(context, task);
  expect(workerOwnTask(brief)).toBe(brief);
  expect(workerOwnTask(brief)).toContain(task);
});

it('strips shared context and generated role prefix for restricted presets even when the user task contains Your task:', () => {
  const taskWithHeading = 'Inspect this prompt:\n\nYour task:\nExplain the bug';
  const brief = workerBrief('Shared rules', `[Role: explorer — Inspect files, symbols, and architecture read-only; do not edit files or run mutating commands.]\n\n${taskWithHeading}`);
  expect(workerOwnTask(brief, 'explorer')).toBe(taskWithHeading);
  expect(workerOwnTask(brief, 'general')).toBe(brief);
});

it('does not infer a role from authored text when a saved assignment has no role', () => {
  const task = `${WORKER_ROLE_BRIEF_PREFIX.reviewer}\n\nQuote this header verbatim`;
  expect(workerOwnTask(task)).toBe(task);
  expect(workerOwnTask(task, 'explorer')).toBe(task);
});

it('removes a matching role header with CRLF separators', () => {
  const task = `${WORKER_ROLE_BRIEF_PREFIX.reviewer}\r\n\r\nInspect the changes`;
  expect(workerOwnTask(task, 'reviewer')).toBe('Inspect the changes');
});
