import { expect, it } from 'vitest';
// @ts-expect-error The helper is a plain Node script without type declarations.
import { findFlakes as findFlakesHelper, flakeSection as flakeSectionHelper } from '../scripts/ci-flakes.mjs';
// @ts-expect-error The digest is a plain Node script without type declarations.
import { digest as buildDigest } from '../scripts/weekly-digest.mjs';

type Job = { name: string; conclusion: string | null };
type Run = { id: number; url: string; attempts: Array<{ attempt: number; jobs: Job[] }> };
type Flake = { name: string; run: number; url: string; attempt: number; conclusion: string };
const findFlakes = findFlakesHelper as (runs: Run[]) => Flake[];
const flakeSection = flakeSectionHelper as (flakes: Flake[]) => string[];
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
  expect(lines).toContain('- Verify Windows x64 (2/3): 2 times (failure) [run 1](https://example.invalid/runs/1), [run 5](https://example.invalid/runs/5)');
  expect(lines).toContain('- Verify macOS arm64 (1/2): 1 time (cancelled) [run 4](https://example.invalid/runs/4)');
});

it('adds the flake section to the weekly digest only when it is asked for, and keeps the old digest unchanged', () => {
  const plain = digest({ date: '2026-12-14', prs: [], issues: [] });
  expect(plain).not.toContain('passed on rerun');
  const withFlakes = digest({ date: '2026-12-14', prs: [], issues: [], flakes: [] });
  expect(withFlakes).toContain('### Jobs that failed and then passed on rerun (last 7 days)');
});
