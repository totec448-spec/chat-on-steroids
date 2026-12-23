import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import config from '../vitest.config';

const root = path.resolve(__dirname, '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

// The coverage report is informational: opt-in locally, one job on main in CI, never a gate on a pull request.
it('keeps coverage off unless asked for, with the v8 provider and a script to ask', () => {
  const coverage = (config as { test?: { coverage?: { enabled?: boolean; provider?: string; reportsDirectory?: string } } }).test?.coverage;
  expect(coverage?.provider).toBe('v8');
  expect(coverage?.enabled).toBe(false);
  const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string>; devDependencies: Record<string, string> };
  expect(pkg.scripts['coverage']).toContain('--coverage');
  expect(pkg.devDependencies['@vitest/coverage-v8']).toBeTruthy();
  // The sharded CI test runs and `npm test` never pay for it.
  for (const name of ['test', 'verify', 'verify:ci']) expect(pkg.scripts[name] ?? '').not.toContain('coverage');
  expect(read('.gitignore')).toMatch(/^\/?coverage\/?$/m);
});

it('runs the coverage job only on main and on request, and never fails the workflow', () => {
  const workflow = read('.github/workflows/ci.yml');
  const job = workflow.slice(workflow.indexOf('\n  coverage:\n'));
  expect(job).toContain('name: Coverage report');
  expect(job).toContain("if: github.event_name != 'pull_request'");
  expect(job).toContain('continue-on-error: true');
  expect(job).toContain('npm run coverage');
  expect(job).toContain('GITHUB_STEP_SUMMARY');
});
