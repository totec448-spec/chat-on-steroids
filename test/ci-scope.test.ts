import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
// @ts-expect-error The helper is a plain Node script without type declarations.
import { changedFiles as changedFilesHelper, docsOnly as docsOnlyHelper, skippableDoc as skippableDocHelper } from '../scripts/ci-scope.mjs';

const docsOnly = docsOnlyHelper as (files: string[]) => boolean;
const skippableDoc = skippableDocHelper as (file: string) => boolean;
const changedFiles = changedFilesHelper as (range: string, cwd?: string) => string[];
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

// A rename shows only its new path unless renames are switched off: `docs/setup.md` (read by a test) renamed to a free
// name must still count as a change to `docs/setup.md`.
it('sees both paths of a rename, so moving a read document to a free name still runs everything', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cos-ci-scope-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
  try {
    git('init', '-q', '-b', 'main');
    mkdirSync(path.join(dir, 'docs'));
    writeFileSync(path.join(dir, 'docs/setup.md'), '# Setup\n'.repeat(40));
    writeFileSync(path.join(dir, 'docs/other.md'), 'other\n');
    git('add', '.'); git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'topic');
    renameSync(path.join(dir, 'docs/setup.md'), path.join(dir, 'docs/audit.md'));
    git('add', '-A'); git('commit', '-q', '-m', 'rename');
    const files = changedFiles('main...HEAD', dir).sort();
    expect(files).toEqual(['docs/audit.md', 'docs/setup.md']);
    expect(docsOnly(files)).toBe(false);
    // An ordinary edit of a free note still skips.
    git('checkout', '-q', 'main'); git('checkout', '-q', '-b', 'edit');
    writeFileSync(path.join(dir, 'docs/other.md'), 'other, edited\n');
    git('add', '-A'); git('commit', '-q', '-m', 'edit');
    expect(docsOnly(changedFiles('main...HEAD', dir))).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
