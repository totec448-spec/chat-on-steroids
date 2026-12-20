import { expect, it } from 'vitest';
// @ts-expect-error The helper is a plain Node script without type declarations.
import { collect as collectHelper, findFlakes as findFlakesHelper, flakeSection as flakeSectionHelper } from '../scripts/ci-flakes.mjs';
// @ts-expect-error The digest is a plain Node script without type declarations.
import { digest as buildDigest, fitBody as fitBodyHelper, readFlakes as readFlakesHelper } from '../scripts/weekly-digest.mjs';

type Job = { name: string; conclusion: string | null };
type Run = { id: number; url: string; attempts: Array<{ attempt: number; jobs: Job[] }> };
type Flake = { name: string; run: number; url: string; attempt: number; conclusion: string };
const findFlakes = findFlakesHelper as (runs: Run[]) => Flake[];
const flakeSection = flakeSectionHelper as (flakes: Flake[], days?: number, maxChars?: number) => string[];
const collect = collectHelper as (repository: string, token: string, days?: number, workflow?: string, options?: { signal?: AbortSignal; fetch?: typeof fetch }) => Promise<Run[]>;
const fitBody = fitBodyHelper as (body: string, limit?: number) => string;
const readFlakes = readFlakesHelper as (read: () => Promise<Run[]>, warn: (message: string) => void) => Promise<Flake[] | undefined>;
const digest = buildDigest as (input: { date: string; prs: []; issues: []; flakes?: Flake[] }) => string;
const run = (id: number, ...attempts: Job[][]): Run => ({ id, url: `https://example.invalid/runs/${id}`, attempts: attempts.map((jobs, index) => ({ attempt: index + 1, jobs })) });

// A flake is a job that failed or lost its runner in one attempt and passed in a later attempt of the same run.
it('lists a job that failed and then passed on rerun, and nothing else', () => {
  const flakes = findFlakes([
    run(1, [{ name: 'Verify Windows x64 (2/3)', conclusion: 'failure' }, { name: 'Typecheck', conclusion: 'success' }],
      [{ name: 'Verify Windows x64 (2/3)', conclusion: 'success' }]),
    run(2, [{ name: 'Verify Linux x64 (1/2)', conclusion: 'success' }]),
    run(3, [{ name: 'UI checks (macOS 1/2)', conclusion: 'failure' }], [{ name: 'UI checks (macOS 1/2)', conclusion: 'failure' }]),
    run(4, [{ name: 'Verify macOS arm64 (1/2)', conclusion: 'cancelled' }], [{ name: 'Verify macOS arm64 (1/2)', conclusion: 'success' }])
  ]);
  expect(flakes).toEqual([
    { name: 'Verify Windows x64 (2/3)', run: 1, url: 'https://example.invalid/runs/1', attempt: 1, conclusion: 'failure' },
    { name: 'Verify macOS arm64 (1/2)', run: 4, url: 'https://example.invalid/runs/4', attempt: 1, conclusion: 'cancelled' }
  ]);
});

it('does not call a job a flake when the rerun failed too, or when it passed first time', () => {
  expect(findFlakes([run(1, [{ name: 'A', conclusion: 'failure' }], [{ name: 'A', conclusion: 'failure' }])])).toEqual([]);
  expect(findFlakes([run(2, [{ name: 'A', conclusion: 'success' }], [{ name: 'A', conclusion: 'success' }])])).toEqual([]);
  expect(findFlakes([])).toEqual([]);
});

it('writes a short Markdown section that counts each job and says so when there is nothing', () => {
  expect(flakeSection([])).toEqual(['### Jobs that failed and then passed on rerun (last 7 days)', '', 'Nothing right now.', '']);
  const lines = flakeSection([
    { name: 'Verify Windows x64 (2/3)', run: 1, url: 'https://example.invalid/runs/1', attempt: 1, conclusion: 'failure' },
    { name: 'Verify Windows x64 (2/3)', run: 5, url: 'https://example.invalid/runs/5', attempt: 1, conclusion: 'failure' },
    { name: 'Verify macOS arm64 (1/2)', run: 4, url: 'https://example.invalid/runs/4', attempt: 1, conclusion: 'cancelled' }
  ]).join('\n');
  expect(lines).toContain('- Verify Windows x64 (2/3): 2 times (failure) [run 5](https://example.invalid/runs/5), [run 1](https://example.invalid/runs/1)');
  expect(lines).toContain('- Verify macOS arm64 (1/2): 1 time (cancelled) [run 4](https://example.invalid/runs/4)');
});

it('adds the flake section to the weekly digest only when it is asked for, and keeps the old digest unchanged', () => {
  const plain = digest({ date: '2026-12-14', prs: [], issues: [] });
  expect(plain).not.toContain('passed on rerun');
  const withFlakes = digest({ date: '2026-12-14', prs: [], issues: [], flakes: [] });
  expect(withFlakes).toContain('### Jobs that failed and then passed on rerun (last 7 days)');
});

// The weekly digest is one GitHub issue body: at most 65,536 characters, or GitHub answers 422 after the old digest is closed.
it('caps the flake section and says how many links it left out', () => {
  const flakes: Flake[] = Array.from({ length: 800 }, (_, index) => ({ name: `Job ${index % 13}`, run: index, url: `https://example.invalid/runs/${index}`, attempt: 1, conclusion: 'cancelled' }));
  const text = flakeSection(flakes, 7, 5000).join('\n');
  expect(text.length).toBeLessThanOrEqual(5000);
  expect(text).toMatch(/\d+ more run link\(s\) left out/);
  expect(text).toContain('- Job 0: ');
  expect(flakeSection(flakes.slice(0, 3)).join('\n')).not.toContain('left out');
});

it('keeps the whole digest body under the issue limit before anything is closed', () => {
  expect(fitBody('short')).toBe('short');
  const fitted = fitBody('x'.repeat(70_000));
  expect(fitted.length).toBeLessThanOrEqual(65_000);
  expect(fitted).toContain('cut to fit');
});

it('reads every page of runs before it looks for reruns', async () => {
  const pages = [
    { workflow_runs: Array.from({ length: 100 }, (_, index) => ({ id: index + 1, run_attempt: 1, html_url: `u${index}` })) },
    { workflow_runs: [{ id: 500, run_attempt: 2, html_url: 'u500' }] }
  ];
  const urls: string[] = [];
  const fetchMock = (async (url: string) => {
    urls.push(url);
    if (url.includes('/actions/workflows/')) return { ok: true, json: async () => pages[Number(new URL(url).searchParams.get('page')) - 1] ?? { workflow_runs: [] } };
    const attempt = Number(url.match(/attempts\/(\d)/)![1]);
    return { ok: true, json: async () => ({ jobs: [{ name: 'A', conclusion: attempt === 1 ? 'failure' : 'success' }] }) };
  }) as unknown as typeof fetch;
  const runs = await collect('o/r', 't', 7, 'ci.yml', { fetch: fetchMock });
  expect(runs.map(item => item.id)).toEqual([500]);
  expect(urls.filter(url => url.includes('/actions/workflows/')).length).toBe(2);
});

it('stops collecting when the deadline passes, and publishes the digest without the section', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(collect('o/r', 't', 7, 'ci.yml', { signal: controller.signal, fetch: (async (_url: string, init?: { signal?: AbortSignal }) => {
    if (init?.signal?.aborted) throw new Error('aborted');
    return { ok: true, json: async () => ({ workflow_runs: [] }) };
  }) as unknown as typeof fetch })).rejects.toThrow();
  const warnings: string[] = [];
  expect(await readFlakes(async () => { throw new Error('GitHub /x failed with HTTP 500'); }, message => warnings.push(message))).toBeUndefined();
  expect(warnings).toEqual(['ci flakes: GitHub /x failed with HTTP 500']);
  expect(await readFlakes(async () => [], () => undefined)).toEqual([]);
});

it('ignores an unknown conclusion even when a later attempt passed', () => {
  expect(findFlakes([run(1, [{ name: 'A', conclusion: 'skipped' }, { name: 'B', conclusion: 'action_required' }, { name: 'C', conclusion: null }],
    [{ name: 'A', conclusion: 'success' }, { name: 'B', conclusion: 'success' }, { name: 'C', conclusion: 'success' }])])).toEqual([]);
});
