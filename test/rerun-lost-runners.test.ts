import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
// @ts-expect-error The helper is a plain Node script without type declarations.
import { decideRerun as decideHelper, github as githubHelper, isSuperseded as supersededHelper, logLine as logLineHelper, rerunLostRunners as rerunHelper } from '../scripts/rerun-lost-runners.mjs';

type Step = { name: string; status: string; conclusion: string | null; started_at: string | null };
type Job = { id: number; name: string; status: string; conclusion: string | null; runner_id: number | null; created_at: string; completed_at: string | null; steps: Step[] };
type Decision = { rerun: boolean; jobIds: number[]; reason: string };
const decideRerun = decideHelper as (input: { attempt: number; conclusion: string; jobs: Job[] }) => Decision;
type RunRef = { id: number; head_repository?: { id: number } };
const isSuperseded = supersededHelper as (run: RunRef, runs: RunRef[]) => boolean;
const githubClient = githubHelper as (path: string, token: string, init: object, fetchImpl: (url: string, init: object) => Promise<Response>) => Promise<unknown>;
const logLine = logLineHelper as (input: { runId: number; attempt: number; conclusion: string; jobs: Job[]; decision: Decision }) => string;
const rerunLostRunners = rerunHelper as (
  request: (path: string, init?: { method: string }) => Promise<unknown>,
  input: { repository: string; run: { id: number; run_attempt: number; conclusion: string; head_branch: string; event: string; workflow_id: number; head_repository: { id: number } } }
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

const REPO_A = { id: 11 };
const REPO_B = { id: 22 };
it('does not rerun a run that a newer run of the same branch and head repository replaced', () => {
  const run = { id: 100, head_repository: REPO_A };
  expect(isSuperseded(run, [{ id: 100, head_repository: REPO_A }, { id: 99, head_repository: REPO_A }])).toBe(false);
  expect(isSuperseded(run, [{ id: 101, head_repository: REPO_A }, { id: 100, head_repository: REPO_A }])).toBe(true);
});

// CodeRabbit thread: two fork pull requests can both use a branch named `main`; CI cancels per pull request, so a newer run of the other fork replaced nothing.
it('ignores a newer run that comes from another head repository with the same branch name', () => {
  expect(isSuperseded({ id: 100, head_repository: REPO_A }, [{ id: 150, head_repository: REPO_B }])).toBe(false);
  expect(isSuperseded({ id: 100, head_repository: REPO_A }, [{ id: 150, head_repository: REPO_B }, { id: 120, head_repository: REPO_A }])).toBe(true);
});

it('writes one line with the run, the jobs examined and the decision, and keeps job names from starting a log command', () => {
  const jobs = [job(1), lost(2, { name: '::error::injected\nsecond line' })];
  const line = logLine({ runId: 42, attempt: 1, conclusion: 'cancelled', jobs, decision: decideRerun({ attempt: 1, conclusion: 'cancelled', jobs }) });
  expect(line).toMatch(/^rerun-lost-runners: run 42 attempt 1 cancelled, 2 jobs examined/);
  expect(line).toContain('rerun failed jobs');
  expect(line).not.toContain('\n');
  expect(line.startsWith('::')).toBe(false);
});

type RunInput = { id: number; run_attempt: number; conclusion: string; head_branch: string; event: string; workflow_id: number; head_repository: { id: number } };
const RUN: RunInput = { id: 100, run_attempt: 1, conclusion: 'cancelled', head_branch: 'main', event: 'pull_request', workflow_id: 9, head_repository: REPO_A };
const NOT_ACQUIRED = [{ annotation_level: 'failure', message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }, { annotation_level: 'notice', message: 'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.' }];

type Api = { jobs?: Job[]; newer?: unknown; annotations?: Record<number, unknown>; currentAttempt?: number; fail?: (method: string, path: string) => boolean; totalCount?: number | null; runsTotal?: number | null };
/** A fake of the GitHub API that records every call; `fail` makes one call reject. */
function fakeApi(api: Api = {}) {
  const calls: string[] = [];
  const request = async (path: string, init?: { method: string }) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${path}`);
    if (api.fail?.(method, path)) throw new Error(`GitHub ${method} ${path} failed with HTTP 500`);
    if (method === 'POST') return null;
    if (path.includes('/attempts/')) {
      const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
      const all = api.jobs ?? [job(1), lost(2)];
      const total_count = 'totalCount' in api ? api.totalCount : all.length;
      return { ...(total_count === null ? {} : { total_count }), jobs: all.slice((page - 1) * 100, page * 100) };
    }
    if (path.includes('/workflows/')) {
      const newer = 'newer' in api ? api.newer : { workflow_runs: [{ id: 100, head_repository: REPO_A }] };
      const list = (newer as { workflow_runs?: unknown })?.workflow_runs;
      if (!Array.isArray(list)) return newer;
      const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
      const total_count = 'runsTotal' in api ? api.runsTotal : list.length;
      return { ...(total_count === null ? {} : { total_count }), workflow_runs: list.slice((page - 1) * 100, page * 100) };
    }
    if (path.includes('/annotations')) {
      const id = Number(/check-runs\/(\d+)\//.exec(path)?.[1]);
      return api.annotations && id in api.annotations ? api.annotations[id] : NOT_ACQUIRED;
    }
    if (path.endsWith(`/actions/runs/${RUN.id}`)) return { id: RUN.id, run_attempt: api.currentAttempt ?? 1 };
    throw new Error(`unexpected call ${method} ${path}`);
  };
  return { request, calls, posts: () => calls.filter(call => call.startsWith('POST')) };
}
const run = (extra: Partial<RunInput> = {}) => ({ repository: 'o/r', run: { ...RUN, ...extra } });

it('reads the jobs of the attempt, the newer runs and the annotations, then posts exactly one rerun for a lost run', async () => {
  const api = fakeApi();
  const message = await rerunLostRunners(api.request, run({ head_branch: 'feat/x y' }));
  expect(message).toContain('rerun failed jobs');
  expect(api.posts()).toEqual(['POST /repos/o/r/actions/runs/100/rerun-failed-jobs']);
  expect(api.calls.find(call => call.includes('/workflows/'))).toContain('branch=feat%2Fx+y');
  expect(api.calls[0]).toContain('/actions/runs/100/attempts/1/jobs');
  // The attempt is read again right before the POST.
  expect(api.calls.at(-2)).toBe('GET /repos/o/r/actions/runs/100');
});

it('posts nothing when a newer run exists, on a second attempt, or when the jobs show a real failure', async () => {
  const newer = (id: number, repo = REPO_A) => ({ workflow_runs: [{ id, head_repository: repo }, { id: 100, head_repository: REPO_A }] });
  const superseded = fakeApi({ newer: newer(101) });
  expect(await rerunLostRunners(superseded.request, run())).toContain('newer run');
  const second = fakeApi();
  expect(await rerunLostRunners(second.request, run({ run_attempt: 2 }))).toContain('attempt');
  const failed = fakeApi({ jobs: [lost(2), job(3, { conclusion: 'failure' })] });
  expect(await rerunLostRunners(failed.request, run())).toContain('real failure');
  expect([superseded, second, failed].flatMap(api => api.posts())).toEqual([]);
  // A newer run of another fork's branch with the same name is no replacement.
  const otherFork = fakeApi({ newer: newer(150, REPO_B) });
  expect(await rerunLostRunners(otherFork.request, run())).toContain('rerun failed jobs');
  expect(otherFork.posts()).toHaveLength(1);
});

// CodeRabbit thread: a maintainer cancels a queued job by hand after more than 14 minutes; nothing in the job object says who cancelled it,
// but the check run annotations carry the platform's own reason ("not acquired by Runner" only for a lost runner).
it('reruns nothing for a queued job that was cancelled for another reason than a lost runner', async () => {
  const byPerson = [{ annotation_level: 'failure', message: 'The operation was canceled.' }];
  const byPush = [{ annotation_level: 'failure', message: 'Canceling since a higher priority waiting request for ci-CI-refs/heads/main exists' }];
  for (const annotations of [byPerson, byPush, []]) {
    const api = fakeApi({ jobs: [lost(2), lost(3)], annotations: { 3: annotations } });
    const message = await rerunLostRunners(api.request, run());
    expect(message).toContain('no rerun');
    expect(message).toContain('job 3');
    expect(api.posts()).toEqual([]);
  }
});

// CodeRabbit thread: a handler that waited while a maintainer completed attempt 2 reads attempt 2's jobs yet asked for another rerun.
it('reads the jobs of its own attempt and does not rerun when the run is already on a later attempt', async () => {
  const api = fakeApi({ currentAttempt: 2 });
  const message = await rerunLostRunners(api.request, run());
  expect(message).toContain('no rerun');
  expect(message).toContain('attempt 2');
  expect(api.posts()).toEqual([]);
  expect(api.calls.filter(call => call.includes('/jobs')).every(call => call.includes('/attempts/1/jobs'))).toBe(true);
});

it('reads every page of more than 100 jobs and decides on all of them', async () => {
  const passing = Array.from({ length: 100 }, (_, index) => job(1000 + index));
  const api = fakeApi({ jobs: [...passing, lost(2)] });
  const message = await rerunLostRunners(api.request, run());
  expect(api.calls.filter(call => call.includes('/jobs'))).toEqual([
    'GET /repos/o/r/actions/runs/100/attempts/1/jobs?per_page=100&page=1', 'GET /repos/o/r/actions/runs/100/attempts/1/jobs?per_page=100&page=2'
  ]);
  expect(message).toContain('101 jobs examined');
  expect(api.posts()).toHaveLength(1);
  // A real failure on the second page stops the rerun even though the first page only holds passed jobs.
  const hidden = fakeApi({ jobs: [...passing, job(2000, { conclusion: 'failure' })] });
  expect(await rerunLostRunners(hidden.request, run())).toContain('real failure');
  expect(hidden.posts()).toEqual([]);
});

it('fails instead of deciding when there are more jobs than the pages it reads', async () => {
  const api = fakeApi({ jobs: Array.from({ length: 1001 }, (_, index) => job(1000 + index)) });
  await expect(rerunLostRunners(api.request, run())).rejects.toThrow(/more than 1000 jobs/);
  expect(api.posts()).toEqual([]);
});

// CodeRabbit thread: a short response (total_count 2, one job listed) was taken as the whole list, so an omitted real failure escaped decideRerun.
it('rejects and posts nothing when the jobs listed are fewer than total_count, or total_count is missing', async () => {
  for (const totalCount of [2, 101, null, 'x' as unknown as number]) {
    const api = fakeApi({ jobs: [lost(2)], totalCount });
    await expect(rerunLostRunners(api.request, run()), String(totalCount)).rejects.toThrow(/total_count/);
    expect(api.posts()).toEqual([]);
  }
  // The same holds across pages: the second page comes back empty although total_count says there is more.
  const passing = Array.from({ length: 100 }, (_, index) => job(1000 + index));
  const cutOff = fakeApi({ jobs: passing, totalCount: 101 });
  await expect(rerunLostRunners(cutOff.request, run())).rejects.toThrow(/total_count/);
  expect(cutOff.posts()).toEqual([]);
});

it('rejects and posts nothing when a read fails, including a later jobs page', async () => {
  const many = [...Array.from({ length: 100 }, (_, index) => job(1000 + index)), lost(2)];
  const failures: Array<[string, Api]> = [
    ['second jobs page', { jobs: many, fail: (_method, path) => path.includes('page=2') }],
    ['first jobs page', { fail: (_method, path) => path.includes('/attempts/') }],
    ['newer runs', { fail: (_method, path) => path.includes('/workflows/') }],
    ['annotations', { fail: (_method, path) => path.includes('/annotations') }],
    ['current attempt', { fail: (method, path) => method === 'GET' && path.endsWith('/actions/runs/100') }]
  ];
  for (const [name, api] of failures) {
    const fake = fakeApi(api);
    await expect(rerunLostRunners(fake.request, run()), name).rejects.toThrow(/HTTP 500/);
    expect(fake.posts(), name).toEqual([]);
  }
});

const otherForkRuns = (count: number, firstId: number) => Array.from({ length: count }, (_, index) => ({ id: firstId - index, head_repository: REPO_B }));

// CodeRabbit thread: 100 newer runs of other forks with the same branch name pushed a same-fork replacement to page 2.
it('finds a same-fork replacement on a later page of the newer runs', async () => {
  const runs = [...otherForkRuns(100, 900), { id: 500, head_repository: REPO_A }, { id: 100, head_repository: REPO_A }];
  const api = fakeApi({ newer: { workflow_runs: runs } });
  expect(await rerunLostRunners(api.request, run())).toContain('newer run');
  expect(api.calls.filter(call => call.includes('/workflows/')).map(call => /[?&]page=(\d+)/.exec(call)?.[1])).toEqual(['1', '2']);
  expect(api.posts()).toEqual([]);
  // Without a replacement on any page the run is still rerun, and the search ends at the run itself.
  const none = fakeApi({ newer: { workflow_runs: [...otherForkRuns(100, 900), { id: 100, head_repository: REPO_A }, ...otherForkRuns(100, 99)] } });
  expect(await rerunLostRunners(none.request, run())).toContain('rerun failed jobs');
  expect(none.calls.filter(call => call.includes('/workflows/'))).toHaveLength(2);
  expect(none.posts()).toHaveLength(1);
});

// CodeRabbit thread: total_count 2 with only the current run listed was taken as a complete short page, so a missing newer run escaped isSuperseded.
it('rejects and posts nothing when the newer runs listed do not match total_count', async () => {
  const own = { id: 100, head_repository: REPO_A };
  const cases: Array<[string, Api]> = [
    ['one row, count 2', { newer: { workflow_runs: [own] }, runsTotal: 2 }],
    ['no count', { newer: { workflow_runs: [own] }, runsTotal: null }],
    ['short first page of a long list', { newer: { workflow_runs: otherForkRuns(99, 900) }, runsTotal: 150 }],
    ['empty later page', { newer: { workflow_runs: otherForkRuns(100, 900) }, runsTotal: 101 }]
  ];
  for (const [name, api] of cases) {
    const fake = fakeApi(api);
    await expect(rerunLostRunners(fake.request, run()), name).rejects.toThrow(/total_count/);
    expect(fake.posts(), name).toEqual([]);
  }
  // A complete one-row list (the run itself, count 1) still allows the rerun.
  const complete = fakeApi({ newer: { workflow_runs: [own] }, runsTotal: 1 });
  expect(await rerunLostRunners(complete.request, run())).toContain('rerun failed jobs');
  expect(complete.posts()).toHaveLength(1);
});

it('skips the rerun when the newer runs cannot be searched to the end', async () => {
  const api = fakeApi({ newer: { workflow_runs: otherForkRuns(1500, 5000) } });
  const message = await rerunLostRunners(api.request, run());
  expect(message).toContain('no rerun');
  expect(message).toContain('not searched to the end');
  expect(api.calls.filter(call => call.includes('/workflows/'))).toHaveLength(10);
  expect(api.posts()).toEqual([]);
});

it('rejects when the rerun request itself is rejected', async () => {
  const api = fakeApi({ fail: method => method === 'POST' });
  await expect(rerunLostRunners(api.request, run())).rejects.toThrow(/POST .*rerun-failed-jobs failed/);
  expect(api.posts()).toHaveLength(1);
});

// CodeRabbit thread: an unreadable supersession body became an empty run list, then a rerun without the replacement check.
it('rejects and posts nothing when a response has no list, so a missing replacement check never allows a rerun', async () => {
  for (const newer of [null, undefined, {}, { workflow_runs: 'x' }]) {
    const api = fakeApi({ newer });
    await expect(rerunLostRunners(api.request, run())).rejects.toThrow(/workflow_runs/);
    expect(api.posts()).toEqual([]);
  }
  const noAnnotations = fakeApi({ annotations: { 2: null } });
  await expect(rerunLostRunners(noAnnotations.request, run())).rejects.toThrow(/annotations/);
  expect(noAnnotations.posts()).toEqual([]);
});

it('the GitHub client rejects a body it cannot read or parse and accepts an empty body', async () => {
  const unreadable = new ReadableStream({ start: controller => controller.error(new Error('connection reset')) });
  await expect(githubClient('/x', 't', {}, async () => new Response(unreadable, { status: 200 }))).rejects.toThrow();
  await expect(githubClient('/x', 't', {}, async () => new Response('{"workflow_runs": [', { status: 200 }))).rejects.toThrow();
  await expect(githubClient('/x', 't', {}, async () => new Response('', { status: 201 }))).resolves.toBeNull();
  await expect(githubClient('/x', 't', {}, async () => new Response(null, { status: 204 }))).resolves.toBeNull();
  await expect(githubClient('/x', 't', {}, async () => new Response('{"id":1}', { status: 200 }))).resolves.toEqual({ id: 1 });
  await expect(githubClient('/x', 't', {}, async () => new Response('no', { status: 502 }))).rejects.toThrow(/HTTP 502/);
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
