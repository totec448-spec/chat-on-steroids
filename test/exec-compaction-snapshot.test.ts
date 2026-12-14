import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { formatPlanStateFooter, spillOversizedExecOutput } from '../src/main/codex/exec-spill.js';
import { EXEC_OUTPUT_CEILING_POLICY } from '../src/main/codex/manager.js';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { addProject } from '../src/main/projects.js';
import { validateNewRoot } from '../src/main/sandbox.js';
import { prepareSessionPrompt } from '../src/main/session/prompt.js';
import { flushRecorder, resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  flushSessions,
  initSessionStore,
  resetSessionStoreForTests,
  unsetSessionRootForTests
} from '../src/main/session/store.js';
import { removeTempDir } from './helpers.js';

let dirs: string[] = [];
let endpoint: McpEndpoint | null = null;

afterEach(async () => {
  if (endpoint) await endpoint.stop().catch(() => undefined);
  endpoint = null;
  await flushRecorder();
  await Promise.all([flushSessions(), flushDurable()]);
  resetRecorderForTests();
  resetSessionStoreForTests();
  unsetSessionRootForTests();
  resetDurableForTests();
  for (const dir of dirs) await removeTempDir(dir);
  dirs = [];
});

function sseJson(body: string): unknown {
  const data = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trimStart())
    .join('\n');
  return JSON.parse(data === '' ? body : data);
}

it('spills oversized failing exec output to a temp log with error tail highlights', async () => {
  const spillDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-spill-test-'));
  dirs.push(spillDir);

  const noise = Array.from({ length: 400 }, (_, i) => `compiling module-${i}... ok`).join('\n');
  const full = `${noise}\nsrc/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\nFAIL test/app.test.ts\n`;
  const note = await spillOversizedExecOutput(
    {
      chunkId: 'chunk-1',
      wallTimeMs: 1200,
      exitCode: 1,
      processId: null,
      completedSessionId: 42,
      rawOutput: Buffer.from(full, 'utf8'),
      truncationPolicy: EXEC_OUTPUT_CEILING_POLICY,
      maxOutputTokens: undefined,
      originalTokenCount: 9000,
      outputOmittedBytes: 4000
    },
    { benign: false, thresholdBytes: 1024, spillDir }
  );

  expect(note).toBeTruthy();
  expect(note).toContain('saved to ');
  expect(note).toContain('Tail highlights:');
  expect(note).toContain('TS2322');
  expect(note).toContain('FAIL test/app.test.ts');

  const logFiles = await fs.readdir(spillDir);
  expect(logFiles).toHaveLength(1);
  expect(await fs.readFile(path.join(spillDir, logFiles[0]!), 'utf8')).toBe(full);
});

it('attaches spill path in supplemental_context for oversized MCP exec_command calls without breaking output budget', async () => {
  const dir = await validateNewRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'clf-spill-mcp-')), []);
  dirs.push(dir);
  const logBody = `${Array.from({ length: 6000 }, (_, i) => `row-${i}-${'x'.repeat(24)}`).join('\n')}\nError: simulated boom\n`;
  await fs.writeFile(path.join(dir, 'big.log'), logBody, 'utf8');

  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  await saveConfig({ ...cfg, roots: [{ name: 'probe', path: dir }], readOnly: false });
  endpoint = await startMcpServer(() => ({
    roots: [{ name: 'probe', path: dir }],
    caps: cfg.capabilities,
    readOnly: false,
    sessionTools: false,
    agentTools: false
  }));

  const cmd = process.platform === 'win32'
    ? "Get-Content -Raw -LiteralPath 'big.log'"
    : "cat 'big.log'";
  const response = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'exec_command', arguments: { cmd, workdir: '/probe' } }
    })
  });
  expect(response.status).toBe(200);
  const body = sseJson(await response.text()) as {
    result?: {
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: { supplemental_context?: string };
    };
  };
  const text = body.result?.content?.[0]?.text ?? '';
  const supplemental = body.result?.structuredContent?.supplemental_context ?? '';
  expect(text).toContain('Warning: truncated output');
  expect(text.length).toBeLessThan(60_000);
  expect(supplemental).toContain('saved to ');
  const pathMatch = supplemental.match(/saved to (.+\.log)/);
  expect(pathMatch?.[1]).toBeTruthy();
  const spilled = await fs.readFile(pathMatch![1]!, 'utf8');
  expect(spilled).toContain('Error: simulated boom');
  await fs.rm(pathMatch![1]!, { force: true });
});

it('formats a single-line plan state footer when steps exist', () => {
  expect(formatPlanStateFooter(null)).toBeNull();
  const footer = formatPlanStateFooter({
    updatedAt: 1,
    plan: [
      { step: 'Inspect logs', status: 'completed' },
      { step: 'Fix parser', status: 'in_progress' },
      { step: 'Run tests', status: 'pending' }
    ]
  });
  expect(footer).toBe('State: plan 1/3 done (next: Fix parser)');
});

it('injects a compact <=10-line workspace snapshot on turn-1 project prompts', async () => {
  const dir = await validateNewRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'clf-snapshot-')), []);
  dirs.push(dir);
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'src', 'index.ts'), 'export const ok = true;\n', 'utf8');
  await fs.writeFile(path.join(dir, 'package.json'), '{"name":"demo"}\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });

  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  await saveConfig({ ...cfg, roots: [{ name: 'demo', path: dir }] });
  const project = await addProject(dir);

  const prompt = await prepareSessionPrompt('Fix the build', { projectId: project.id });
  expect(prompt).toContain('[Workspace snapshot]');
  expect(prompt).toContain('Git:');
  expect(prompt).toContain('main');
  expect(prompt).toContain('src/');
  expect(prompt).toContain('package.json');
  const snapshotBlock = prompt.slice(prompt.indexOf('[Workspace snapshot]')).split('\n\n')[0]!;
  expect(snapshotBlock.split('\n').length).toBeLessThanOrEqual(10);
});
