import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  execLogOwnerKey,
  formatPlanStateFooter,
  readVirtualExecLog,
  resetExecLogs,
  spillOversizedExecOutput
} from '../src/main/codex/exec-spill.js';
import { EXEC_OUTPUT_CEILING_POLICY } from '../src/main/codex/manager.js';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { validateNewRoot } from '../src/main/sandbox.js';
import { prepareSessionPrompt } from '../src/main/session/prompt.js';
import { addProject } from '../src/main/projects.js';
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
  resetExecLogs();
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

it('retains oversized failing exec output in an owner-isolated virtual log with tail highlights', async () => {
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
    { benign: false, ownerKey: 'chat:owner-a', thresholdBytes: 1024 }
  );

  expect(note).toBeTruthy();
  expect(note).toContain('via read at /.cos/exec-logs/');
  expect(note).toContain('Tail highlights:');
  expect(note).toContain('TS2322');
  expect(note).not.toContain('Full output');
  expect(note).toContain('4000 bytes omitted');
  expect(note).toContain('FAIL test/app.test.ts');

  const logPath = note!.match(/\/\.cos\/exec-logs\/exec-[a-f0-9-]+\.log/)?.[0];
  expect(logPath).toBeTruthy();

  // Owning chat can read targeted tail lines; another chat cannot.
  const slice = readVirtualExecLog(logPath!, 'chat:owner-a', { startLine: 400, endLine: 402 });
  expect(slice?.text).toContain('TS2322');
  expect(slice?.text).toContain('FAIL test/app.test.ts');
  expect(readVirtualExecLog(logPath!, 'chat:owner-b')).toBeNull();
});

it('retains access after exact correlation without granting the log to a different chat or session', async () => {
  const { observeRequestCorrelation, resetCorrelationRegistryForTests } = await import('../src/main/session/correlation.js');
  resetCorrelationRegistryForTests();
  try {
    const note = await spillOversizedExecOutput({ rawOutput: Buffer.from('original log\n') } as Parameters<typeof spillOversizedExecOutput>[0], {
      benign: true, ownerKey: 'req:original-call', requestId: 'original-call', thresholdBytes: 1
    });
    const path = note!.match(/\/\.cos\/exec-logs\/exec-[a-f0-9-]+\.log/)![0];
    const owner = { conversationId: 'original-chat', sessionId: 'original-session' };
    expect(readVirtualExecLog(path, 'req:original-call')?.text).toBe('original log');
    expect(readVirtualExecLog(path, 'chat:original-chat', owner)).toBeNull();
    expect(observeRequestCorrelation({ ...owner, requestId: 'original-call', messageId: 'msg-original', tool: 'exec_command', observedAt: Date.now() })).toBe('stored');
    expect(readVirtualExecLog(path, 'chat:original-chat', owner)?.text).toBe('original log');
    expect(readVirtualExecLog(path, 'chat:another-chat', owner)).toBeNull();
    expect(readVirtualExecLog(path, 'chat:original-chat', { sessionId: 'another-session' })).toBeNull();
  } finally {
    resetCorrelationRegistryForTests();
  }
});

it('serves spilled MCP exec_command logs natively via read without writing to temp dirs', async () => {
  const dir = await validateNewRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'clf-spill-mcp-')), []);
  dirs.push(dir);
  const logBody = `${Array.from({ length: 6000 }, (_, i) => `row-${i}-${'x'.repeat(24)}`).join('\n')}\nError: simulated boom\n`;
  await fs.writeFile(path.join(dir, 'big.log'), logBody, 'utf8');

  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  let allowRead = true;
  await saveConfig({ ...cfg, roots: [{ name: 'probe', path: dir }], readOnly: false });
  endpoint = await startMcpServer(() => ({
    roots: [{ name: 'probe', path: dir }],
    caps: { ...cfg.capabilities, read: allowRead },
    readOnly: false,
    sessionTools: false,
    agentTools: false
  }));

  const cmd = process.platform === 'win32'
    ? `& '${process.execPath.replace(/'/g, "''")}' -e "process.stdout.write(require('fs').readFileSync('big.log'))"`
    : "cat 'big.log'";
  const execRes = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-request-id': 'req-spill-1' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'exec_command', arguments: { cmd, workdir: '/probe' }, _meta: { 'openai/session': 'psk-spill', 'openai/subject': 'u1' } }
    })
  });
  expect(execRes.status).toBe(200);
  const execBody = sseJson(await execRes.text()) as {
    result?: {
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: { supplemental_context?: string };
    };
  };
  const text = execBody.result?.content?.[0]?.text ?? '';
  const supplemental = execBody.result?.structuredContent?.supplemental_context ?? '';
  expect(text).toContain('Warning: truncated output');
  expect(text.length).toBeLessThan(60_000);
  const logPath = supplemental.match(/\/\.cos\/exec-logs\/exec-[a-f0-9-]+\.log/)?.[0];
  expect(logPath).toBeTruthy();

  const otherRead = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-request-id': 'req-spill-other' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'read', arguments: { paths: [logPath!], start_line: 1, end_line: 5 }, _meta: { 'openai/session': 'psk-other', 'openai/subject': 'u2' } }
    })
  });
  const otherBody = sseJson(await otherRead.text()) as { result?: { content?: Array<{ text?: string }> } };
  expect(otherBody.result?.content?.[0]?.text).toContain('Not found:');

  const anonRead = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'read', arguments: { paths: [logPath!], start_line: 1, end_line: 5 } }
    })
  });
  const anonBody = sseJson(await anonRead.text()) as { result?: { content?: Array<{ text?: string }> } };
  expect(anonBody.result?.content?.[0]?.text).toContain('Not found:');

  const readRes = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-request-id': 'req-spill-2' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'read', arguments: { paths: [logPath!], start_line: 5999, end_line: 6002 }, _meta: { 'openai/session': 'psk-spill', 'openai/subject': 'u1' } }
    })
  });
  expect(readRes.status).toBe(200);
  const readBody = sseJson(await readRes.text()) as {
    result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  };
  expect(readBody.result?.isError).not.toBe(true);
  const readText = readBody.result?.content?.[0]?.text ?? '';
  expect(readText).toContain(`--- ${logPath!} — lines 5999-6001 of 6001`);
  expect(readText).toContain('6001\tError: simulated boom');

  const tightRes = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-request-id': 'req-spill-tight' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'read', arguments: { paths: [logPath!], start_line: 1, end_line: 2, max_bytes: 16 }, _meta: { 'openai/session': 'psk-spill', 'openai/subject': 'u1' } }
    })
  });
  const tightBody = sseJson(await tightRes.text()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean } };
  expect(tightBody.result?.isError).toBe(true);
  expect(tightBody.result?.content?.[0]?.text).toContain('larger than max_bytes=16');

  allowRead = false;
  const disabledReadRes = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-request-id': 'req-spill-disabled' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'read', arguments: { paths: [logPath!], start_line: 1, end_line: 5 }, _meta: { 'openai/session': 'psk-spill', 'openai/subject': 'u1' } }
    })
  });
  const disabledReadBody = sseJson(await disabledReadRes.text()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean } };
  expect(disabledReadBody.result?.isError).not.toBe(true);
  expect(disabledReadBody.result?.content?.[0]?.text).toContain('(file contents need the Read files permission)');
  expect(disabledReadBody.result?.content?.[0]?.text).not.toContain('row-0-');
});

it('counts trailing-newline lines consistently between supplemental note and virtual read', async () => {
  resetExecLogs();
  const raw = Array.from({ length: 5000 }, (_, i) => String(i + 1)).join('\n') + '\n';
  const note = await spillOversizedExecOutput(
    {
      chunkId: 'chunk-nl',
      wallTimeMs: 5,
      exitCode: 0,
      processId: null,
      completedSessionId: 99,
      rawOutput: Buffer.from(raw, 'utf8'),
      truncationPolicy: EXEC_OUTPUT_CEILING_POLICY,
      maxOutputTokens: undefined,
      originalTokenCount: 5000,
      outputOmittedBytes: 0
    },
    { benign: true, ownerKey: 'chat:newline-parity' }
  );
  expect(note).toContain('Full output (5000 lines,');
  const match = /\/\.cos\/exec-logs\/exec-[a-f0-9-]+\.log/.exec(note ?? '');
  expect(match).not.toBeNull();
  const slice = readVirtualExecLog(match![0], 'chat:newline-parity', { startLine: 4999, endLine: 5000 });
  expect(slice?.totalLines).toBe(5000);
  expect(slice?.text).toBe('4999\n5000');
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

it('injects a compact <=10-line workspace snapshot on turn-1 project prompts and omits donor snapshot when workingDirectory is set', async () => {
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

  // Worker with explicit workingDirectory must not receive donor project's snapshot.
  const workerPrompt = await prepareSessionPrompt('Worker task', {
    projectId: project.id,
    workingDirectory: '/demo-worktree',
    subAgent: true
  });
  expect(workerPrompt).not.toContain('[Workspace snapshot]');
});

it('skips short/empty outputs, rejects unattributed virtual spills, flattens multiline plan steps, and rotates epoch tokens on reset', async () => {
  resetExecLogs();
  expect(execLogOwnerKey(null)).toBeNull();
  expect(execLogOwnerKey({ providerSessionKey: 'p1', requestId: 'r1' })).toBe('psk:p1');

  for (const raw of ['', 'ok\n', 'x'.repeat(16 * 1024)]) {
    const note = await spillOversizedExecOutput(
      { chunkId: 'c0', wallTimeMs: 1, exitCode: 0, processId: null, completedSessionId: 1, rawOutput: Buffer.from(raw), truncationPolicy: EXEC_OUTPUT_CEILING_POLICY, maxOutputTokens: undefined, originalTokenCount: 1, outputOmittedBytes: 0 },
      { benign: false, ownerKey: 'chat:short' }
    );
    expect(note).toBeNull();
  }

  const unowned = await spillOversizedExecOutput(
    { chunkId: 'c1', wallTimeMs: 1, exitCode: 0, processId: null, completedSessionId: 2, rawOutput: Buffer.from('a\n'.repeat(20_000)), truncationPolicy: EXEC_OUTPUT_CEILING_POLICY, maxOutputTokens: undefined, originalTokenCount: 20_000, outputOmittedBytes: 0 },
    { benign: true, ownerKey: null }
  );
  expect(unowned).toBeNull();

  const tailNote = await spillOversizedExecOutput(
    { chunkId: 'c2', wallTimeMs: 1, exitCode: 0, processId: null, completedSessionId: 3, rawOutput: Buffer.from('0123456789\n'.repeat(2000)), truncationPolicy: EXEC_OUTPUT_CEILING_POLICY, maxOutputTokens: undefined, originalTokenCount: 2000, outputOmittedBytes: 0 },
    { benign: true, ownerKey: 'chat:cap', maxSingleBytes: 1024 }
  );
  expect(tailNote).toContain('Retained tail (');
  const tailPath = tailNote!.match(/\/.cos\/exec-logs\/exec-[a-f0-9-]+\.log/)![0];
  resetExecLogs();
  expect(readVirtualExecLog(tailPath, 'chat:cap')).toBeNull();

  const multilineFooter = formatPlanStateFooter({
    updatedAt: 1,
    plan: [{ step: 'line one\nline two', status: 'in_progress' }]
  });
  expect(multilineFooter).toBe('State: plan 0/1 done (next: line one line two)');
});

it('covers snapshot disabled read, remote root skip, budget drop, control-char filenames, non-git folder, and git timeout/failure', async () => {
  const { captureWorkspaceSnapshot } = await import('../src/main/session/workspace-snapshot.js');
  const { fitSessionPrompt } = await import('../src/main/session/prompt.js');
  const dir = await validateNewRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'clf-snap-edge-')), []);
  dirs.push(dir);
  await fs.writeFile(path.join(dir, 'plain.txt'), 'ok', 'utf8');
  if (process.platform !== 'win32') {
    await fs.writeFile(path.join(dir, 'bad\nname.txt'), 'ok', 'utf8');
  }

  const nonGitSnap = await captureWorkspaceSnapshot(dir);
  expect(nonGitSnap).toContain('[Workspace snapshot]');
  expect(nonGitSnap).not.toContain('Git:');
  expect(nonGitSnap.split('\n').length).toBeLessThanOrEqual(3);

  await fs.writeFile(path.join(dir, '.git'), 'not-a-git-repo', 'utf8');
  const brokenGitSnap = await captureWorkspaceSnapshot(dir);
  expect(brokenGitSnap).toContain('[Workspace snapshot]');
  expect(brokenGitSnap).not.toContain('Git:');

  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  await saveConfig({ ...cfg, roots: [{ name: 'demo', path: dir }], capabilities: { ...cfg.capabilities, read: false } });
  const project = await addProject(dir);
  const noReadPrompt = await prepareSessionPrompt('Inspect files', { projectId: project.id });
  expect(noReadPrompt).not.toContain('[Workspace snapshot]');

  const remoteCfg = defaultConfig();
  await saveConfig({ ...remoteCfg, roots: [{ name: 'srv', path: '/srv/app', remote: { host: 'example.com', path: '/srv/app' } }] });
  const remotePrompt = await prepareSessionPrompt('Remote task', { workingDirectory: '/srv/app' });
  expect(remotePrompt).not.toContain('[Workspace snapshot]');

  const fittedNoSnap = fitSessionPrompt('Hello', 'Core', null, { maxChars: 60, maxBytes: 60 }, [], undefined, nonGitSnap);
  expect(fittedNoSnap).not.toContain('[Workspace snapshot]');

  if (process.platform !== 'win32') {
    const fakeBin = path.join(dir, 'fake-bin');
    await fs.mkdir(fakeBin, { recursive: true });
    await fs.writeFile(path.join(fakeBin, 'git'), '#!/bin/sh\nsleep 0.5\n', { mode: 0o755 });
    await fs.rm(path.join(dir, '.git'), { force: true });
    await fs.mkdir(path.join(dir, '.git'), { recursive: true });
    const prevPath = process.env.PATH ?? '';
    process.env.PATH = `${fakeBin}:${prevPath}`;
    try {
      const timedOutSnap = await captureWorkspaceSnapshot(dir, { timeoutMs: 25 });
      expect(timedOutSnap).toContain('[Workspace snapshot]');
      expect(timedOutSnap).toContain('plain.txt');
      expect(timedOutSnap).not.toContain('Git:');
    } finally {
      process.env.PATH = prevPath;
    }
  }

  expect(await captureWorkspaceSnapshot(path.join(dir, 'missing-dir'))).toBe('');
});

async function retain(text: string, maxSingleBytes?: number, ownerKey = 'chat:bounded'): Promise<string> {
  const note = await spillOversizedExecOutput({
    chunkId: 'bounded', wallTimeMs: 1, exitCode: 0, processId: null, completedSessionId: 1,
    rawOutput: Buffer.from(text), truncationPolicy: EXEC_OUTPUT_CEILING_POLICY,
    maxOutputTokens: undefined, originalTokenCount: 1, outputOmittedBytes: null
  }, { benign: true, ownerKey, thresholdBytes: 0, maxSingleBytes });
  return note!.match(/\/\.cos\/exec-logs\/exec-[a-f0-9-]+\.log/)![0];
}

it.each([
  ['abc😀abc', 5, 'abc'],
  ['long line ending in LF\n', 3, 'LF'],
  ['old\nkeep\nlast', 9, 'keep\nlast']
] as const)('keeps the intact UTF-8 tail at a %s boundary', async (text, limit, expected) => {
  const entry = readVirtualExecLog(await retain(text, limit), 'chat:bounded');
  expect(entry?.text).toBe(expected);
  expect(entry?.bytes).toBe(Buffer.byteLength(expected) + (text.endsWith('\n') ? 1 : 0));
});

it.each([[24, 1], [4, 1024 * 1024]])('evicts the oldest of %i logs when the next would exceed capacity', async (count, size) => {
  const paths = [];
  const text = 'a'.repeat(size);
  for (let i = 0; i <= count; i++) paths.push(await retain(text));
  expect(readVirtualExecLog(paths[0]!, 'chat:bounded')).toBeNull();
  expect(readVirtualExecLog(paths[1]!, 'chat:bounded')?.bytes).toBe(size);
});

it('stops trusting a provider key when two different native owners claim it', async () => {
  const registry = await import('../src/main/session/correlation.js');
  const key = 'a'.repeat(64);
  try {
    const log = await retain('private', undefined, `psk:${key}`);
    for (const id of ['first', 'second']) {
      registry.observeRequestCorrelation({ requestId: id, conversationId: id, sessionId: id, messageId: id,
        tool: 'exec_command', observedAt: Date.now(), providerSessionKeys: [key] });
    }
    expect(registry.providerSessionConflicting(key)).toBe(true);
    expect(readVirtualExecLog(log, execLogOwnerKey({ providerSessionKey: key }))).toBeNull();
  } finally {
    registry.resetCorrelationRegistryForTests();
  }
});

it('does not hold the first prompt for a stalled directory open', async () => {
  const { captureWorkspaceSnapshot } = await import('../src/main/session/workspace-snapshot.js');
  const { rawPromises } = await import('../src/main/rawfs.js');
  const open = vi.spyOn(rawPromises, 'opendir').mockImplementationOnce(() => new Promise(() => {}));
  vi.useFakeTimers();
  try {
    const result = Promise.race([captureWorkspaceSnapshot('/slow', { timeoutMs: 25 }),
      new Promise(resolve => setTimeout(() => resolve('late'), 30))]);
    await vi.advanceTimersByTimeAsync(30);
    expect(await result).toBe('');
  } finally {
    vi.useRealTimers();
    open.mockRestore();
  }
});

it('matches line-array ranges for empty, Unicode and unterminated lines', async () => {
  for (const text of ['\n', '\n\n', 'α\r\n\r\n😀\nend', 'abc\n\nlast\r\n', 'one']) {
    const log = await retain(text);
    const lines = text.split(/\r?\n/);
    if (text.endsWith('\n')) lines.pop();
    for (let start = 1; start <= lines.length + 1; start++) {
      for (let end = start; end <= lines.length + 1; end++) {
        const part = readVirtualExecLog(log, 'chat:bounded', { startLine: start, endLine: end });
        expect(part).toMatchObject({
          text: lines.slice(start - 1, end).join('\n'), totalLines: lines.length,
          firstLine: start, lastLine: Math.min(end, lines.length), hasMore: end < lines.length
        });
      }
    }
  }
});
