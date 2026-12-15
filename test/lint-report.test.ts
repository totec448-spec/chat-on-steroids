import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatReport, groupDirectory, parseDiagnostics, summarize } from '../scripts/lint-report.mjs';

const root = path.resolve(__dirname, '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

const diagnostic = (code: string, filename: string) => ({ code, filename, labels: [{ span: { line: 1, column: 1 } }] });

// The lint report is informational (2026-12): it counts findings per rule, per directory and per file, and never fails.
describe('lint report summary', () => {
  const diagnostics = [
    diagnostic('typescript(no-explicit-any)', 'src/main/a.ts'),
    diagnostic('typescript(no-explicit-any)', 'src/main/a.ts'),
    diagnostic('typescript(no-explicit-any)', 'src/renderer/b.ts'),
    diagnostic('eslint(eqeqeq)', 'src/main/computer/c.ts'),
    diagnostic('typescript(no-floating-promises)', 'src/shared/d.ts')
  ];

  it('counts per rule, per directory and per file, largest first', () => {
    const summary = summarize(diagnostics, 2);
    expect(summary.total).toBe(5);
    expect(summary.byRule).toEqual([
      ['typescript(no-explicit-any)', 3],
      ['eslint(eqeqeq)', 1],
      ['typescript(no-floating-promises)', 1]
    ]);
    expect(summary.byDirectory).toEqual([
      ['src/main', 3],
      ['src/renderer', 1],
      ['src/shared', 1]
    ]);
    expect(summary.topFiles).toEqual([
      ['src/main/a.ts', 2],
      ['src/main/computer/c.ts', 1]
    ]);
  });

  it('groups a file under its first two path segments and normalises Windows separators', () => {
    expect(groupDirectory('src/main/computer/index.ts')).toBe('src/main');
    expect(groupDirectory('src\\renderer\\chat.ts')).toBe('src/renderer');
    expect(groupDirectory('index.ts')).toBe('.');
  });

  it('reports a clean tree without dividing by zero', () => {
    const text = formatReport(summarize([]));
    expect(text).toContain('0 findings');
    expect(text).not.toMatch(/NaN|Infinity/);
  });

  it('prints every section with the counts', () => {
    const text = formatReport(summarize(diagnostics, 2));
    expect(text).toContain('5 findings');
    expect(text).toMatch(/By rule/);
    expect(text).toMatch(/typescript\(no-explicit-any\)\s+3/);
    expect(text).toMatch(/By directory/);
    expect(text).toMatch(/src\/main\s+3/);
    expect(text).toMatch(/Top files/);
    expect(text).toMatch(/src\/main\/a\.ts\s+2/);
  });
});

describe('lint report input', () => {
  it('reads the linter JSON, tolerating log lines before it', () => {
    const json = JSON.stringify({ diagnostics: [diagnostic('eslint(eqeqeq)', 'src/x.ts')] });
    expect(parseDiagnostics(`some banner\n${json}\n`)).toHaveLength(1);
    expect(parseDiagnostics(json)).toHaveLength(1);
  });

  it('answers null, not a throw, for output that is not the expected JSON', () => {
    expect(parseDiagnostics('')).toBeNull();
    expect(parseDiagnostics('Failed to run tsgolint')).toBeNull();
    expect(parseDiagnostics('{"other":1}')).toBeNull();
  });
});

// Informational only: a developer script, never part of the gate, never a workflow step.
describe('lint report wiring', () => {
  const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string>; devDependencies: Record<string, string> };

  it('has a script, a small rule set, and an exact-version linter', () => {
    expect(pkg.scripts['lint:report']).toBe('node scripts/lint-report.mjs');
    expect(pkg.devDependencies['oxlint']).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.devDependencies['oxlint-tsgolint']).toMatch(/^\d+\.\d+\.\d+$/);
    const config = JSON.parse(read('.oxlintrc.json')) as { rules: Record<string, string> };
    expect(Object.keys(config.rules)).toEqual(expect.arrayContaining(['no-empty', 'typescript/no-explicit-any', 'typescript/no-floating-promises']));
    // Report only: nothing in the config is an error.
    expect(Object.values(config.rules).filter(level => level === 'error' || level === 'deny')).toEqual([]);
  });

  it('is not part of verify and not a CI step', () => {
    for (const name of ['test', 'verify', 'verify:ci']) expect(pkg.scripts[name] ?? '').not.toContain('lint');
    expect(read('.github/workflows/ci.yml')).not.toMatch(/lint[:-]report|oxlint/);
  });
});
