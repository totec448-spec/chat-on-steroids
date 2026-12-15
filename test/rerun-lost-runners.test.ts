import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
// @ts-expect-error The helper is a plain Node script without type declarations.
import { decideRerun as decideHelper, isSuperseded as supersededHelper, logLine as logLineHelper, rerunLostRunners as rerunHelper } from '../scripts/rerun-lost-runners.mjs';

type Step = { name: string; status: string; conclusion: string | null; started_at: string | null };
type Job = { id: number; name: string; status: string; conclusion: string | null; runner_id: number | null; created_at: string; completed_at: string | null; steps: Step[] };
type Decision = { rerun: boolean; jobIds: number[]; reason: string };
const decideRerun = decideHelper as (input: { attempt: number; conclusion: string; jobs: Job[] }) => Decision;
const isSuperseded = supersededHelper as (runId: number, runs: Array<{ id: number }>) => boolean;
const logLine = logLineHelper as (input: { runId: number; attempt: number; conclusion: string; jobs: Job[]; decision: Decision }) => string;
const rerunLostRunners = rerunHelper as (
  request: (path: string, init?: { method: string }) => Promise<unknown>,
  input: { repository: string; run: { id: number; run_attempt: number; conclusion: string; head_branch: string; event: string; workflow_id: number } }
) => Promise<string>;

const CREATED = '2026-12-14T21:09:45Z';
const step = (extra: Partial<Step> = {}): Step => ({ name: 'Set up job', status: 'completed', conclusion: 'success', started_at: CREATED, ...extra });
const job = (id: number, extra: Partial<Job> = {}): Job =>
  ({ id, name: `job ${id}`, status: 'completed', conclusion: 'success', runner_id: 7, created_at: CREATED, completed_at: '2026-12-14T21:20:00Z', steps: [step()], ...extra });
// What the API returns for a job that never got a runner: no steps, no runner, cancelled after a long wait.
const lost = (id: number, extra: Partial<Job> = {}): Job =>
  job(id, { conclusion: 'cancelled', runner_id: 0, completed_at: '2026-12-14T21:58:29Z', steps: [], ...extra });

// 2026-12-15, user: the maintainer reruns jobs that were lost on the runner side by hand with
// `gh run rerun <id> --failed`; one automatic rerun of exactly those, never of a real failure.
it('reruns once when every job that did not pass was lost on the runner side', () => {
  const decision = decideRerun({ attempt: 1, conclusion: 'cancelled', jobs: [job(1), lost(2), lost(3), job(4, { conclusion: 'skipped', steps: [] })] });
  expect(decision.rerun).toBe(true);
  expect(decision.jobIds).toEqual([2, 3]);
});

it('reruns nothing when one job really failed, even if others were lost', () => {
  const failed = job(5, { conclusion: 'failure', steps: [step(), step({ name: 'Test', conclusion: 'failure' })] });
  const decision = decideRerun({ attempt: 1, conclusion: 'failure', jobs: [lost(2), failed] });
  expect(decision).toMatchObject({ rerun: false, jobIds: [] });
  expect(decision.reason).toContain('real failure');
});

it('reruns nothing after the first attempt', () => {
  expect(decideRerun({ attempt: 2, conclusion: 'cancelled', jobs: [lost(2)] })).toMatchObject({ rerun: false, jobIds: [] });
  expect(decideRerun({ attempt: 3, conclusion: 'failure', jobs: [lost(2)] }).rerun).toBe(false);
});

it('reruns nothing for a job a person cancelled after it started', () => {
  const cancelledByHand = job(2, { conclusion: 'cancelled', steps: [step(), step({ name: 'Test', status: 'in_progress', conclusion: 'cancelled' })] });
  expect(decideRerun({ attempt: 1, conclusion: 'cancelled', jobs: [cancelledByHand] })).toMatchObject({ rerun: false, jobIds: [] });
  // Even a step that only has a start time counts as started.
  expect(decideRerun({ attempt: 1, conclusion: 'cancelled', jobs: [lost(2, { steps: [step({ status: 'queued', conclusion: null })] })] }).rerun).toBe(false);
});

it('reruns nothing for a job cancelled soon after it was queued or that had a runner', () => {
  // A new push cancels queued jobs of the older run within minutes; a lost one waits for a quarter of an hour or more.
  expect(decideRerun({ attempt: 1, conclusion: 'cancelled', jobs: [lost(2, { completed_at: '2026-12-14T21:16:00Z' })] }).rerun).toBe(false);
  expect(decideRerun({ attempt: 1, conclusion: 'cancelled', jobs: [lost(2, { runner_id: 1000072799 })] }).rerun).toBe(false);
  expect(decideRerun({ attempt: 1, conclusion: 'cancelled', jobs: [lost(2, { completed_at: null })] }).rerun).toBe(false);
});

it('reruns nothing for a timed out or still unfinished job', () => {
  expect(decideRerun({ attempt: 1, conclusion: 'failure', jobs: [lost(2), job(3, { conclusion: 'timed_out', steps: [] })] }).rerun).toBe(false);
  expect(decideRerun({ attempt: 1, conclusion: 'failure', jobs: [lost(2), job(3, { conclusion: null, status: 'in_progress' })] }).rerun).toBe(false);
});

it('reruns nothing for a green run, a run without jobs, or a conclusion that is not a failure', () => {
  expect(decideRerun({ attempt: 1, conclusion: 'success', jobs: [job(1), job(2)] })).toMatchObject({ rerun: false, jobIds: [] });
  expect(decideRerun({ attempt: 1, conclusion: 'failure', jobs: [job(1), job(2)] }).rerun).toBe(false);
  expect(decideRerun({ attempt: 1, conclusion: 'failure', jobs: [] })).toMatchObject({ rerun: false, jobIds: [] });
  expect(decideRerun({ attempt: 1, conclusion: 'action_required', jobs: [lost(2)] }).rerun).toBe(false);
});

it('does not rerun a run that a newer run of the same branch replaced', () => {
  expect(isSuperseded(100, [{ id: 100 }, { id: 99 }])).toBe(false);
  expect(isSuperseded(100, [{ id: 101 }, { id: 100 }])).toBe(true);
});

it('writes one line with the run, the jobs examined and the decision, and keeps job names from starting a log command', () => {
  const jobs = [job(1), lost(2, { name: '::error::injected\nsecond line' })];
  const line = logLine({ runId: 42, attempt: 1, conclusion: 'cancelled', jobs, decision: decideRerun({ attempt: 1, conclusion: 'cancelled', jobs }) });
  expect(line).toMatch(/^rerun-lost-runners: run 42 attempt 1 cancelled, 2 jobs examined/);
  expect(line).toContain('rerun failed jobs');
  expect(line).not.toContain('\n');
  expect(line.startsWith('::')).toBe(false);
});

it('reads the jobs and the newer runs, then posts exactly one rerun for a lost run', async () => {
  const calls: string[] = [];
  const request = async (path: string, init?: { method: string }) => {
    calls.push(`${init?.method ?? 'GET'} ${path}`);
    if (path.includes('/jobs')) return { jobs: [job(1), lost(2)] };
    if (path.includes('/workflows/')) return { workflow_runs: [{ id: 100 }] };
    return null;
  };
  const message = await rerunLostRunners(request, { repository: 'o/r', run: { id: 100, run_attempt: 1, conclusion: 'cancelled', head_branch: 'feat/x y', event: 'pull_request', workflow_id: 9 } });
  expect(message).toContain('rerun failed jobs');
  expect(calls.filter(call => call.startsWith('POST'))).toEqual(['POST /repos/o/r/actions/runs/100/rerun-failed-jobs']);
  expect(calls.find(call => call.includes('/workflows/'))).toContain('branch=feat%2Fx+y');
});

it('posts nothing when a newer run exists, on a second attempt, or when the jobs show a real failure', async () => {
  const posts: string[] = [];
  const make = (jobs: Job[], newer: number[]) => async (path: string, init?: { method: string }) => {
    if (init?.method === 'POST') posts.push(path);
    if (path.includes('/jobs')) return { jobs };
    if (path.includes('/workflows/')) return { workflow_runs: [...newer, 100].map(id => ({ id })) };
    return null;
  };
  const run = { id: 100, run_attempt: 1, conclusion: 'cancelled', head_branch: 'main', event: 'push', workflow_id: 9 };
  expect(await rerunLostRunners(make([lost(2)], [101]), { repository: 'o/r', run })).toContain('newer run');
  expect(await rerunLostRunners(make([lost(2)], []), { repository: 'o/r', run: { ...run, run_attempt: 2 } })).toContain('attempt');
  expect(await rerunLostRunners(make([lost(2), job(3, { conclusion: 'failure' })], []), { repository: 'o/r', run })).toContain('real failure');
  expect(posts).toEqual([]);
});

// The workflow runs with the base repository's rights on runs of fork pull requests, so it must not execute their code.
it('the workflow is a trusted workflow_run job with minimal rights, pinned actions and no pull request code', () => {
  const workflow = readFileSync(path.resolve(__dirname, '../.github/workflows/rerun-lost-runners.yml'), 'utf8');
  expect(workflow).toMatch(/workflow_run:\s+workflows: \[CI\]\s+types: \[completed\]/);
  expect(workflow).toContain('github.event.workflow_run.run_attempt == 1');
  expect(workflow).toMatch(/permissions:\s+actions: write\s+contents: read/);
  expect(workflow).not.toMatch(/head_sha|head_branch|head_repository|\.ref\b/);
  expect(workflow).not.toMatch(/\$\{\{[^}]*(head_branch|title|body|ref_name)[^}]*\}\}/);
  for (const uses of workflow.matchAll(/uses: (\S+)/g)) expect(uses[1]).toMatch(/@[0-9a-f]{40}$/);
  expect(workflow).toContain('persist-credentials: false');
});
