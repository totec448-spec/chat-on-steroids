#!/usr/bin/env node
/**
 * Informational code health report: `npm run lint:report`.
 *
 * Runs oxlint (with type information, for no-floating-promises) over src/ with the small rule set in
 * .oxlintrc.json and prints the number of findings per rule, per directory and the files with the most.
 * It reads the baseline: nothing is fixed, nothing fails. The exit code is always 0, also when the linter
 * cannot run, and neither `npm run verify` nor CI calls it.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The first two path segments (`src/main`), so the report groups by area and not by file. */
export function groupDirectory(file) {
  const parts = String(file).replaceAll('\\', '/').split('/').filter(Boolean);
  return parts.length < 2 ? '.' : parts.slice(0, 2).join('/');
}

function countBy(items, key) {
  const counts = new Map();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  // Largest first; equal counts in name order so two runs print the same text.
  return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** Counts findings per rule, per directory and per file. `topFiles` limits only the file list. */
export function summarize(diagnostics, topFiles = 10) {
  const list = Array.isArray(diagnostics) ? diagnostics : [];
  return {
    total: list.length,
    byRule: countBy(list, d => String(d.code ?? 'unknown')),
    byDirectory: countBy(list, d => groupDirectory(d.filename)),
    topFiles: countBy(list, d => String(d.filename ?? 'unknown').replaceAll('\\', '/')).slice(0, topFiles)
  };
}

/** The `diagnostics` array of oxlint's JSON output, or null when the text is not that. Tolerates lines before the JSON. */
export function parseDiagnostics(text) {
  const start = String(text).indexOf('{');
  if (start < 0) return null;
  try {
    const parsed = JSON.parse(String(text).slice(start));
    return Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : null;
  } catch {
    return null;
  }
}

function table(title, rows) {
  const width = Math.max(0, ...rows.map(([name]) => name.length));
  return [title, ...rows.map(([name, count]) => `  ${name.padEnd(width)}  ${String(count).padStart(6)}`)].join('\n');
}

export function formatReport(summary) {
  const sections = [`Lint report (informational, nothing is gated): ${summary.total} findings`];
  if (summary.total > 0) {
    sections.push(table('By rule', summary.byRule), table('By directory', summary.byDirectory), table(`Top files (${summary.topFiles.length})`, summary.topFiles));
  }
  return sections.join('\n\n');
}

function main() {
  const linter = path.join(root, 'node_modules', 'oxlint', 'bin', 'oxlint');
  const run = spawnSync(process.execPath, [linter, '--type-aware', '-c', '.oxlintrc.json', '-f', 'json', 'src'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024
  });
  const diagnostics = parseDiagnostics(run.stdout ?? '');
  if (!diagnostics) {
    const why = (run.error?.message ?? run.stderr ?? '').trim().split('\n').slice(0, 5).join('\n');
    console.log(`Lint report skipped: the linter gave no readable result (run \`npm ci\` first).${why ? `\n${why}` : ''}`);
    return;
  }
  console.log(formatReport(summarize(diagnostics)));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main();
  } catch (error) {
    console.log(`Lint report skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exitCode = 0;
}
