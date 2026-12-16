import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

  it('skips banner lines that contain braces and finds the JSON after them', () => {
    expect(parseDiagnostics('notice {cache}\n{"diagnostics":[]}')).toEqual([]);
    expect(parseDiagnostics('{"a":1}\n{"diagnostics":[{"code":"x"}]}')).toHaveLength(1);
  });

  it('answers null, not a throw, for output that is not the expected JSON', () => {
    expect(parseDiagnostics('')).toBeNull();
    expect(parseDiagnostics('Failed to run tsgolint')).toBeNull();
    expect(parseDiagnostics('{"other":1}')).toBeNull();
  });
});

// The script as a command: whatever the linter does, it prints one result and exits 0. The linter is launched with
// process.execPath (no shell, no .cmd shim), so a stand-in script exercises the same path on every runner.
describe('lint report command', () => {
  const script = path.join(root, 'scripts', 'lint-report.mjs');
  let dir = '';
  // Hooks, not a test: a filtered run (`-t`) still creates and removes the directory around the tests it selects.
  beforeAll(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'lint-report-')); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
  // An inherited COS_LINT_REPORT_LINTER must not leak in: no stand-in means the installed linter (the script treats '' as unset).
  const childEnv = (linter?: string) => ({ ...process.env, COS_LINT_REPORT_LINTER: linter ?? '' });
  const run = (linter?: string) => spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8', env: childEnv(linter) });
  const stub = (name: string, source: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, source);
    return file;
  };

  it('prints the summary of a working linter and exits 0', () => {
    const json = JSON.stringify({ diagnostics: [diagnostic('eslint(eqeqeq)', 'src/main/a.ts')] });
    const result = run(stub('ok.mjs', `console.log('banner {x}'); console.log(${JSON.stringify(json)});`));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('1 findings');
    expect(result.stdout).toContain('src/main/a.ts');
  });

  it('prints the skip message and exits 0 when the linter is missing', () => {
    const result = run(path.join(dir, 'does-not-exist.mjs'));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Lint report skipped');
  });

  it('prints the skip message and exits 0 when the linter crashes or prints no JSON', () => {
    for (const source of ["console.error('boom'); process.exit(2);", "console.log('Failed to run tsgolint');"]) {
      const result = run(stub('bad.mjs', source));
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Lint report skipped');
    }
  });

  it('does not let an inherited stand-in replace the installed linter, and still honours an explicit one', () => {
    const before = process.env.COS_LINT_REPORT_LINTER;
    process.env.COS_LINT_REPORT_LINTER = path.join(dir, 'inherited.mjs');
    try {
      expect(childEnv().COS_LINT_REPORT_LINTER).toBe('');
      expect(childEnv('explicit.mjs').COS_LINT_REPORT_LINTER).toBe('explicit.mjs');
    } finally {
      if (before === undefined) delete process.env.COS_LINT_REPORT_LINTER; else process.env.COS_LINT_REPORT_LINTER = before;
    }
  });

  // Opt-in: it runs the real type-aware linter over src/, which the verify run and the CI shards must not pay for.
  it.skipIf(process.env.COS_LINT_REPORT_SMOKE !== '1')('runs the installed linter by default', () => {
    const result = run();
    expect(result.status).toBe(0);
    // A missing or crashing linter also exits 0, so the header of a real run is what proves the scan worked.
    expect(result.stdout).toContain('Lint report (informational, nothing is gated):');
    expect(result.stdout).not.toContain('Lint report skipped');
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

  it('keeps the scan of the real linter out of the normal suite: opt-in, and the way to ask is documented', () => {
    expect(read('test/lint-report.test.ts')).toContain('it.skipIf(process.env.COS_LINT_REPORT_SMOKE !== \'1\')');
    expect(read('AGENTS.md')).toContain('COS_LINT_REPORT_SMOKE=1');
  });

  it('is not part of verify and not a CI step', () => {
    for (const name of ['test', 'verify', 'verify:ci']) expect(pkg.scripts[name] ?? '').not.toContain('lint');
    expect(read('.github/workflows/ci.yml')).not.toMatch(/lint[:-]report|oxlint/);
  });
});
