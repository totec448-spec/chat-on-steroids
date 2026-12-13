#!/usr/bin/env node
/**
 * Decides whether a pull request changes only notes that no code, test or workflow reads, so CI can skip
 * the test matrix and the UI checks for it (they take 20 to 60 minutes and queue on scarce macOS runners).
 *
 * Deliberately narrow: a Markdown file under docs/ that nothing reads. README.md, CONTRIBUTING.md, AGENTS.md,
 * CHANGELOG.md, the licence and release-note folders, images, and the few docs a test reads all still run
 * everything. test/ci-scope.test.ts scans the repository and fails when a document that code reads is classified
 * as skippable, so a new test that reads a note cannot be missed here.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Documents under docs/ that tests or code read, and folders that carry licence or release evidence. */
const READ_BY_CODE = [
  /^docs\/(?:README|setup|tool-surface|usage-model-attribution)\.md$/,
  /^docs\/archive\/(?:README|bug-audit-2026-08-24)\.md$/,
  /^docs\/(?:licenses|release-notes)\//
];

export function skippableDoc(file) {
  return /^docs\/[A-Za-z0-9_.\/-]+\.md$/.test(file) && !file.split('/').includes('..') && !READ_BY_CODE.some(pattern => pattern.test(file));
}

/** The files a pull request changes, `range` being `origin/<base>...HEAD`. Renames are off: a moved file counts as both paths. */
export function changedFiles(range, cwd) {
  return execFileSync('git', ['diff', '--name-only', '--no-renames', range], { cwd, encoding: 'utf8' }).split('\n').filter(Boolean);
}

/** True only when there is at least one changed file and every one is a skippable note. */
export function docsOnly(files) {
  return files.length > 0 && files.every(skippableDoc);
}

function main() {
  const base = process.env.BASE_REF;
  const output = process.env.GITHUB_OUTPUT;
  let value = false;
  // Only a pull request is narrowed; a push to main and a manual run always run everything.
  if (base && process.env.EVENT_NAME === 'pull_request') {
    const files = changedFiles(`origin/${base}...HEAD`);
    value = docsOnly(files);
    console.log(`${files.length} changed file(s); docs only: ${value}`);
  } else console.log('Not a pull request: everything runs.');
  if (output) appendFileSync(output, `docs_only=${value}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
