import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
// @ts-expect-error The helper is a plain Node script without type declarations.
import { docsOnly as docsOnlyHelper, skippableDoc as skippableDocHelper } from '../scripts/ci-scope.mjs';

const docsOnly = docsOnlyHelper as (files: string[]) => boolean;
const skippableDoc = skippableDocHelper as (file: string) => boolean;
const root = path.resolve(__dirname, '..');

// A pull request may skip the test matrix only when every file it changes is a note no code or test reads.
it('skips the heavy jobs only for notes under docs/ that nothing reads', () => {
  expect(docsOnly(['docs/archive/bug-audit-2026-08-24.md'])).toBe(false); // read by a test
  expect(docsOnly(['docs/a-new-note.md'])).toBe(true);
  expect(docsOnly(['docs/a-new-note.md', 'docs/pr-evidence/x.md'])).toBe(true);
});

it('runs everything when anything but such a note changes, or when nothing is known', () => {
  expect(docsOnly([])).toBe(false);
  expect(docsOnly(['docs/a-new-note.md', 'src/main/bridge.ts'])).toBe(false);
  for (const file of ['README.md', 'CONTRIBUTING.md', 'AGENTS.md', 'CHANGELOG.md', 'SECURITY.md', 'docs/README.md', 'docs/setup.md',
    'docs/tool-surface.md', 'docs/licenses/README.md', 'docs/release-notes/v2.1.22.md', 'docs/images/a.png', 'docs/screenshots/a.png',
    'package.json', '.github/workflows/ci.yml', 'scripts/ci-scope.mjs', 'test/ci-scope.test.ts', 'docs/a.md/../../src/x.ts', 'docs/x.txt'])
    expect(docsOnly([file])).toBe(false);
});

it('never classifies a document that code, a test or a workflow reads as skippable', () => {
  const tracked = execFileSync('git', ['ls-files', 'docs'], { cwd: root, encoding: 'utf8' }).split('\n').filter(file => file.endsWith('.md'));
  const readers: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(path.join(root, dir))) {
      const rel = `${dir}/${name}`;
      if (name === 'node_modules' || name === 'locales' || rel === 'test/ci-scope.test.ts') continue;
      if (statSync(path.join(root, rel)).isDirectory()) walk(rel);
      // A comment that merely names a note ("docs/x.md maps this") does not read it.
      else if (/\.(ts|js|mjs|cjs|yml|json)$/.test(name)) readers.push(readFileSync(path.join(root, rel), 'utf8').split('\n')
        .filter(line => !/^\s*(?:\/\/|\/?\*|#)/.test(line)).join('\n'));
    }
  };
  for (const dir of ['test', 'scripts', 'src', 'extension', '.github']) walk(dir);
  readers.push(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const text = readers.join('\n');
  const read = tracked.filter(file => skippableDoc(file) && (text.includes(file) || text.includes(path.basename(file))));
  expect(read).toEqual([]);
});

it('gates every heavy CI job on the scope decision, and leaves the typecheck and privacy job always running', () => {
  const workflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  const jobs = Object.fromEntries([...workflow.slice(workflow.indexOf('\njobs:\n')).matchAll(/^  ([a-z-]+):\n([\s\S]*?)(?=^  [a-z-]+:\n|(?![\s\S]))/gm)].map(match => [match[1], match[2]]));
  expect(Object.keys(jobs)).toEqual(['scope', 'checks', 'verify', 'ui', 'ui-windows']);
  for (const name of ['verify', 'ui', 'ui-windows']) {
    expect(jobs[name]).toContain('needs: scope');
    expect(jobs[name]).toContain("if: needs.scope.outputs.docs_only != 'true'");
  }
  expect(jobs['checks']).not.toContain('needs:');
  expect(jobs['checks']).not.toContain('if:');
  // A push and a manual run are never narrowed: only a pull request reaches the classifier with a base.
  expect(workflow).toContain('EVENT_NAME: ${{ github.event_name }}');
});
