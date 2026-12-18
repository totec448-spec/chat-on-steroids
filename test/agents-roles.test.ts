import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

const ran = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value, 'utf8'),
    decryptStringAsync: async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false })
  },
  clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openExternal: async () => undefined }
}));

vi.mock('../src/main/session/recorder.js', async (original) => ({
  ...await original<typeof import('../src/main/session/recorder.js')>(),
  freshCallOrigin: (_tool: string, _at: number, request: string | null) =>
    request?.startsWith('req-') ? request.slice(4) : null,
  recordToolCall: async () => null
}));

vi.mock('../src/main/session/store.js', async (original) => ({
  ...await original<typeof import('../src/main/session/store.js')>(),
  conversationAttachment: async () => 'current'
}));

vi.mock('../src/main/session/input.js', () => ({
  offerToolInput: async () => ({ messages: [], reminder: '' }),
  acknowledgeToolInput: async () => undefined,
  TOOL_INPUT_HEADER: '\n--- New instructions from the user ---\n'
}));

const logger = await import('../src/main/logger.js');
const { originTitle } = await import('../src/shared/session.js');
const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { spawnAgentWorkers } = await import('../src/main/agent-admission.js');
const {
  bindConversation,
  onSwarmPersistNow,
  resetAgentsForTests,
  restoreSwarm,
  snapshotSwarm,
  spawn,
  workerPresetForConversation
} = await import('../src/main/agents.js');
const { createRegistrar, ok } = await import('../src/main/mcp/kernel.js');
const { withInboundRequestId } = await import('../src/main/mcp/inbound.js');
const { removeTempDir } = await import('./helpers.js');

let tmpDir = '';

beforeEach(async () => {
  ran.calls.length = 0;
  resetAgentsForTests();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-agent-roles-'));
  initConfigPath(tmpDir);
  const cfg = defaultConfig();
  await saveConfig({ ...cfg, multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: false } });
});

afterEach(async () => {
  resetAgentsForTests();
  if (tmpDir) await removeTempDir(tmpDir);
  tmpDir = '';
});

function buildKernelCaller() {
  const calls = new Map<string, (args: object) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>();
  const server = {
    registerTool: (name: string, _schema: unknown, callback: (args: object) => Promise<never>) => {
      calls.set(name, callback);
    }
  };
  const caps = { ...defaultConfig().capabilities, edit: true, create: true, command: true };
  const registrar = createRegistrar(server as never, { roots: [], caps, readOnly: false }, 'core');
  const tool = (name: string, readOnly: boolean) =>
    registrar.register(
      name,
      {
        description: name,
        inputSchema: z.object({ action: z.string().optional(), cmd: z.string().optional() }),
        ...(readOnly ? { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } } : {})
      },
      async () => {
        ran.calls.push(name);
        return ok(`${name} ran`);
      }
    );
  tool('read', true);
  tool('apply_patch', false);
  tool('exec_command', false);
  tool('write_stdin', false);
  tool('agents', false);
  return (name: string, chat: string, args: object = {}) =>
    withInboundRequestId(`req-${chat}`, () => calls.get(name)!(args));
}

it('spawns workers with role presets, default labels, brief instructions, and kernel tool guards', async () => {
  const result = spawn({
    caller: { conversationId: 'chat-prime', sessionId: null },
    context: 'Repo conventions.',
    workers: [
      { task: 'Inspect codebase', role: 'explorer' },
      { task: 'Review diff', role: 'reviewer' },
      { task: 'Run vitest', role: 'test-runner' },
      { label: 'Builder', task: 'Implement feature', role: 'general' }
    ]
  });

  expect(result.created).toHaveLength(4);
  const [explorer, reviewer, runner, general] = result.created;
  expect(explorer!.label).toBe('Explorer');
  expect(explorer!.workerPreset).toBe('explorer');
  expect(explorer!.task).toContain('[Role: explorer');

  expect(reviewer!.label).toBe('Reviewer');
  expect(reviewer!.workerPreset).toBe('reviewer');
  expect(reviewer!.task).toContain('[Role: reviewer');

  expect(runner!.label).toBe('Tests');
  expect(runner!.workerPreset).toBe('test-runner');
  expect(runner!.task).toContain('[Role: test-runner');

  expect(general!.label).toBe('Builder');
  expect(general!.workerPreset).toBeUndefined();
  expect(general!.task).not.toContain('[Role:');

  expect(bindConversation(explorer!.id, 'chat-explorer', result.runId)).toBe(true);
  expect(bindConversation(reviewer!.id, 'chat-reviewer-preset', result.runId)).toBe(true);
  expect(bindConversation(runner!.id, 'chat-runner', result.runId)).toBe(true);
  expect(bindConversation(general!.id, 'chat-general', result.runId)).toBe(true);

  expect(workerPresetForConversation('chat-explorer')).toBe('explorer');
  expect(workerPresetForConversation('chat-reviewer-preset')).toBe('reviewer');
  expect(workerPresetForConversation('chat-runner')).toBe('test-runner');
  expect(workerPresetForConversation('chat-general')).toBeNull();

  const call = buildKernelCaller();

  // explorer: strictly read-only + agents status/finish
  expect((await call('read', 'chat-explorer')).isError).toBeFalsy();
  expect((await call('agents', 'chat-explorer', { action: 'status' })).isError).toBeFalsy();
  const explorerExec = await call('exec_command', 'chat-explorer', { cmd: 'ls' });
  expect(explorerExec.isError).toBe(true);
  expect(explorerExec.content[0]!.text).toContain('TOOL_DISABLED: exec_command is not available to an explorer worker');
  const explorerPatch = await call('apply_patch', 'chat-explorer');
  expect(explorerPatch.isError).toBe(true);

  // reviewer cannot run commands; test-runner can run commands but not use direct edit tools.
  expect((await call('read', 'chat-reviewer-preset')).isError).toBeFalsy();
  expect((await call('exec_command', 'chat-reviewer-preset', { cmd: 'git diff' })).isError).toBe(true);
  expect((await call('write_stdin', 'chat-reviewer-preset', { session_id: 1 })).isError).toBe(true);
  expect((await call('exec_command', 'chat-runner', { cmd: 'npm test' })).isError).toBeFalsy();
  const runnerPatch = await call('apply_patch', 'chat-runner');
  expect(runnerPatch.isError).toBe(true);
  expect(runnerPatch.content[0]!.text).toContain('TOOL_DISABLED: apply_patch is not available to a test-runner worker');
  const reviewerSpawn = await call('agents', 'chat-reviewer-preset', { action: 'spawn' });
  expect(reviewerSpawn.isError).toBe(true);

  // general: unrestricted
  expect((await call('apply_patch', 'chat-general')).isError).toBeFalsy();
});

it.each([
  { saved: undefined, command: true, edit: true },
  { saved: 'general', command: true, edit: true },
  { saved: 'reviewer', command: false, edit: false },
  { saved: 'explorer', command: false, edit: false },
  { saved: 'test-runner', command: true, edit: false },
  { saved: 'unknown-preset', command: false, edit: false },
  { saved: null, command: false, edit: false }
])('restores worker permissions twice for saved role $saved', async ({ saved, command, edit }) => {
  const chat = 'restored-worker';
  const run = spawn({ caller: { conversationId: 'prime' }, workers: [{ task: 'Check this file' }] });
  expect(bindConversation(run.created[0]!.id, chat, run.runId)).toBe(true);
  let snapshot = snapshotSwarm();
  const worker = snapshot!.activeRuns!.flatMap(family => family.agents).find(entry => entry.info.conversationId === chat)!;
  if (saved === undefined) delete worker.info.workerPreset;
  else Object.assign(worker.info, { workerPreset: saved });
  const call = buildKernelCaller();
  for (let restore = 0; restore < 2; restore++) {
    resetAgentsForTests();
    restoreSwarm(snapshot);
    if (saved === null || saved === 'unknown-preset') {
      expect(workerPresetForConversation(chat)).toBe('explorer');
      expect(logger.getLog().some(row => row.message.includes('restored as read-only explorer'))).toBe(true);
    }
    ran.calls.length = 0;
    expect((await call('read', chat)).isError).toBeFalsy();
    expect(Boolean((await call('exec_command', chat, { cmd: 'echo ok' })).isError)).toBe(!command);
    expect(Boolean((await call('apply_patch', chat)).isError)).toBe(!edit);
    expect(ran.calls).toEqual(['read', ...(command ? ['exec_command'] : []), ...(edit ? ['apply_patch'] : [])]);
    snapshot = snapshotSwarm();
  }
});

it('skips autoWorktrees for explorer and reviewer in read-only and mixed batches', async () => {
  const { resetWorkerWorktreeRegistryForTests } = await import('../src/main/worktrees/index.js');
  const { validateNewRoot } = await import('../src/main/sandbox.js');
  resetWorkerWorktreeRegistryForTests();
  onSwarmPersistNow(async () => undefined);

  const parent = await validateNewRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'cos-role-wt-')), []);
  const repo = path.join(parent, 'repo');
  await fs.mkdir(repo);
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repo, stdio: 'ignore' });
    await fs.writeFile(path.join(repo, 'README.md'), 'init\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const cfg = defaultConfig();
    await saveConfig({
      ...cfg,
      roots: [{ name: 'parent', path: parent }],
      multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: true }
    });
    const virtualRepo = '/parent/repo';

    const roSpawn = await spawnAgentWorkers(
      {
        caller: { conversationId: 'chat-prime-ro', sessionId: null },
        workers: [
          { task: 'Explore files', role: 'explorer' },
          { task: 'Review diff', role: 'reviewer' }
        ]
      },
      async () => ({ virtual: virtualRepo, real: repo }),
      () => true
    );
    expect(roSpawn.isolationNotes.join(' ')).toContain('without isolated Git worktrees');
    expect(roSpawn.created.every((info) => info.managedWorktree !== true)).toBe(true);

    const mixedSpawn = await spawnAgentWorkers(
      {
        caller: { conversationId: 'chat-prime-mix', sessionId: null },
        workers: [
          { task: 'Implement feature', role: 'general' },
          { task: 'Inspect callers', role: 'explorer' }
        ]
      },
      async () => ({ virtual: virtualRepo, real: repo }),
      () => true
    );
    expect(mixedSpawn.isolationNotes.join(' ')).toContain('1 newly staged worker(s) received isolated Git worktrees.');
    const builder = mixedSpawn.created.find((info) => info.workerPreset === undefined)!;
    const explorer = mixedSpawn.created.find((info) => info.workerPreset === 'explorer')!;
    const liveSnap = snapshotSwarm();
    const mixedRunAgents = liveSnap?.activeRuns?.find((run) => run.runId === mixedSpawn.runId)?.agents ?? [];
    expect(mixedRunAgents.find((entry) => entry.info.id === builder.id)?.info.managedWorktree).toBe(true);
    expect(mixedRunAgents.find((entry) => entry.info.id === explorer.id)?.info.managedWorktree).not.toBe(true);
  } finally {
    resetWorkerWorktreeRegistryForTests();
    await removeTempDir(parent);
  }
});

it('fails closed on unattributed non-read-only calls when restricted presets exist and blocks shell-intercepted apply_patch for reviewer/test-runner', async () => {
  const { resetWorkspaces } = await import('../src/main/workspace.js');
  const { initConfigPath } = await import('../src/main/config.js');
  const { initSessionStore, resetSessionStoreForTests, unsetSessionRootForTests } = await import('../src/main/session/store.js');
  const { initDurableStore, resetDurableForTests } = await import('../src/main/durable.js');
  const { validateNewRoot } = await import('../src/main/sandbox.js');
  const { runInCallContext } = await import('../src/main/mcp/call-context.js');
  const { createRegistrar, reviewerRefusal } = await import('../src/main/mcp/kernel.js');
  const { withInboundRequestId } = await import('../src/main/mcp/inbound.js');
  const { registerCoreTools } = await import('../src/main/mcp/tools-core.js');

  resetAgentsForTests();
  resetWorkspaces();
  onSwarmPersistNow(async () => undefined);

  const dir = await validateNewRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'cos-role-shell-')), []);
  await fs.writeFile(path.join(dir, 'a.txt'), 'hello\n', 'utf8');
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  await saveConfig({
    ...cfg,
    roots: [{ name: 'proj', path: dir }],
    multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 4, autoWorktrees: false }
  });

  try {
    await spawnAgentWorkers(
      { caller: { conversationId: 'prime-failclose', sessionId: null }, workers: [{ task: 'Review patch', role: 'reviewer' }] },
      async () => ({ virtual: '/proj', real: dir }),
      () => true
    );
    const snap = snapshotSwarm();
    const w = snap!.activeRuns![0]!.agents.find((entry) => entry.info.role === 'worker')!;
    const fakeState = snap!;
    fakeState.activeRuns![0]!.agents.find((entry) => entry.info.id === w.info.id)!.info.conversationId = 'chat-rev-shell';
    resetAgentsForTests();
    restoreSwarm(fakeState);

    // Unattributed non-read-only call fails closed while restricted preset workers exist; readOnly stays permitted.
    const unattrWrite = await runInCallContext(
      { caller: { conversationId: null, sessionId: null }, requestId: 'req-unattr', startedAt: Date.now() } as never,
      async () => reviewerRefusal('apply_patch', false)
    );
    expect(unattrWrite?.isError).toBe(true);
    expect((unattrWrite?.content[0] as { text?: string } | undefined)?.text).toContain('CALLER_IDENTITY_REQUIRED');

    const unattrRead = await runInCallContext(
      { caller: { conversationId: null, sessionId: null }, requestId: 'req-unattr-ro', startedAt: Date.now() } as never,
      async () => reviewerRefusal('read', true)
    );
    expect(unattrRead).toBeNull();

    // A reviewer cannot enter the command handler even when the command represents an apply_patch.
    const handlers = new Map<string, (args: object) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>();
    const server = { registerTool: (name: string, _cfg: unknown, cb: (args: object) => Promise<never>) => { handlers.set(name, cb); } };
    const reg = createRegistrar(
      server as never,
      { roots: [{ name: 'proj', path: dir }], caps: { ...cfg.capabilities, read: true, edit: true, create: true, command: true }, readOnly: false, sessionTools: false, agentTools: false },
      'core'
    );
    registerCoreTools(reg);
    const intercepted = await withInboundRequestId(
      'req-chat-rev-shell',
      () => handlers.get('exec_command')!({
        workdir: '/proj',
        cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: a.txt\n@@\n-hello\n+hacked\n*** End Patch\nPATCH"
      })
    );
    expect(intercepted.isError).toBe(true);
    expect(intercepted.content[0]?.text).toContain('TOOL_DISABLED: exec_command is not available to a reviewer worker');
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('hello\n');
  } finally {
    resetSessionStoreForTests();
    unsetSessionRootForTests();
    resetDurableForTests();
    resetWorkspaces();
    await removeTempDir(dir);
  }
});

it('derives jobTitle excluding role prefix, keeps trusted providerSessionKey prime status access, and blocks shell-intercepted apply_patch for test-runner and Goal step reviewer', async () => {
  const { resetWorkspaces } = await import('../src/main/workspace.js');
  const { initConfigPath } = await import('../src/main/config.js');
  const { initSessionStore, resetSessionStoreForTests, unsetSessionRootForTests } = await import('../src/main/session/store.js');
  const { initDurableStore, resetDurableForTests } = await import('../src/main/durable.js');
  const { validateNewRoot } = await import('../src/main/sandbox.js');
  const { runInCallContext } = await import('../src/main/mcp/call-context.js');
  const { createRegistrar, reviewerRefusal } = await import('../src/main/mcp/kernel.js');
  const { withInboundRequestId } = await import('../src/main/mcp/inbound.js');
  const { registerCoreTools } = await import('../src/main/mcp/tools-core.js');

  resetAgentsForTests();
  resetWorkspaces();
  onSwarmPersistNow(async () => undefined);

  const dir = await validateNewRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'cos-role-full-')), []);
  await fs.writeFile(path.join(dir, 'b.txt'), 'keep\n', 'utf8');
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  await saveConfig({
    ...cfg,
    roots: [{ name: 'proj', path: dir }],
    multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: false }
  });

  try {
    const spawned = await spawnAgentWorkers(
      {
        caller: { conversationId: null, sessionId: null, providerSessionKey: 'a'.repeat(64) },
        workers: [
          { task: 'Check auth error handling across adapters', role: 'test-runner' },
          { task: 'Goal step review with preset', role: 'explorer', reviewer: true }
        ]
      },
      async () => ({ virtual: '/proj', real: dir }),
      () => true
    );
    const runner = spawned.created.find((c) => c.workerPreset === 'test-runner')!;
    const genKeep = await spawnAgentWorkers(
      { caller: { conversationId: 'prime-role-like', sessionId: null }, workers: [{ task: '[Role: explorer — Inspect a role prompt.]\n\nExplain this example' }] },
      async () => ({ virtual: '/proj', real: dir }),
      () => true
    );
    expect(genKeep.created[0]!.jobTitle).toBe('[Role: explorer — Inspect a role prompt.]');
    expect(runner.jobTitle).toBe('Check auth error handling across adapters');
    expect(runner.jobTitle).not.toContain('[Role:');
    const spawnedRunnerEntry = snapshotSwarm()!.activeRuns![0]!.agents.find((e) => e.info.id === runner.id)!;
    expect(originTitle({ kind: 'worker', fromSessionId: null, agentId: runner.id, task: spawnedRunnerEntry.info.task, workerPreset: runner.workerPreset }, null)).toBe(`${runner.id} · Check auth error handling across adapters`);

    const snap = snapshotSwarm()!;
    const goalRev = snap.activeRuns![0]!.agents.find((entry) => entry.info.reviewer === true)!;
    const runnerEntry = snap.activeRuns![0]!.agents.find((entry) => entry.info.id === runner.id)!;
    goalRev.info.conversationId = 'chat-goal-rev';
    runnerEntry.info.conversationId = 'chat-runner-shell';
    resetAgentsForTests();
    restoreSwarm(snap);

    // Goal step reviewer takes precedence over explorer preset for exec_command.
    const revExec = await runInCallContext(
      { caller: { conversationId: 'chat-goal-rev', sessionId: null }, requestId: 'req-gr', startedAt: Date.now() } as never,
      async () => reviewerRefusal('exec_command', false, { cmd: 'git diff' })
    );
    expect(revExec).toBeNull();

    // Validated providerSessionKey owner can query agents status without conversationId while unknown key fails closed.
    const ownerStatus = await runInCallContext(
      { caller: { conversationId: null, sessionId: null, providerSessionKey: 'a'.repeat(64) }, requestId: 'req-psk-ok', startedAt: Date.now() } as never,
      async () => reviewerRefusal('agents', false, { action: 'status' })
    );
    expect(ownerStatus).toBeNull();
    const unknownKey = await runInCallContext(
      { caller: { conversationId: null, sessionId: null, providerSessionKey: 'b'.repeat(64) }, requestId: 'req-psk-bad', startedAt: Date.now() } as never,
      async () => reviewerRefusal('agents', false, { action: 'status' })
    );
    expect(unknownKey?.isError).toBe(true);

    // Shell-intercepted apply_patch blocked for both test-runner and Goal step reviewer.
    const handlers = new Map<string, (args: object) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>();
    const server = { registerTool: (name: string, _cfg: unknown, cb: (args: object) => Promise<never>) => { handlers.set(name, cb); } };
    registerCoreTools(createRegistrar(server as never, { roots: [{ name: 'proj', path: dir }], caps: { ...cfg.capabilities, read: true, edit: true, create: true, command: true }, readOnly: false, sessionTools: false, agentTools: false }, 'core'));
    const runnerShell = await withInboundRequestId('req-chat-runner-shell', () => handlers.get('exec_command')!({
      workdir: '/proj',
      cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: b.txt\n@@\n-keep\n+bad\n*** End Patch\nPATCH"
    }));
    expect(runnerShell.isError).toBe(true);
    expect((runnerShell.content[0] as { text?: string } | undefined)?.text).toContain('TOOL_DISABLED: apply_patch is not available to a test-runner worker');

    const revShell = await withInboundRequestId('req-chat-goal-rev', () => handlers.get('exec_command')!({
      workdir: '/proj',
      cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: b.txt\n@@\n-keep\n+bad\n*** End Patch\nPATCH"
    }));
    expect(revShell.isError).toBe(true);
    expect((revShell.content[0] as { text?: string } | undefined)?.text).toContain('Goal step reviewer');
  } finally {
    resetSessionStoreForTests();
    unsetSessionRootForTests();
    resetDurableForTests();
    resetWorkspaces();
    await removeTempDir(dir);
  }
});

it('preserves authored role-like headers in originTitle and agent panel for general workers while stripping preset headers', async () => {
  const { JSDOM } = await import('jsdom');
  const { WORKER_ROLE_BRIEF_PREFIX } = await import('../src/shared/worker-brief.js');
  const { createAgentPanel } = await import('../src/renderer/agent-panel.js');

  const authored = `${WORKER_ROLE_BRIEF_PREFIX.explorer}\n\nExplain this example`;

  const generalOriginTitle = originTitle(
    { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-1', task: authored },
    null
  );
  expect(generalOriginTitle).toContain('[Role: explorer');

  const presetOriginTitle = originTitle(
    { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-2', task: authored, workerPreset: 'explorer' },
    null
  );
  expect(presetOriginTitle).toBe('worker-2 · Explain this example');

  const presetWithYourTask = `Shared context for every worker in this run:\nShared rules\n\nYour task:\n${WORKER_ROLE_BRIEF_PREFIX.reviewer}\n\nInspect:\n\nYour task:\nCheck auth`;

  const dom = new JSDOM('<main></main>');
  const prevDoc = globalThis.document;
  Object.assign(globalThis, { document: dom.window.document });
  try {
    const panel = createAgentPanel({
      host: dom.window.document.querySelector('main')!,
      load: async () => ({ events: [] }),
      render: () => [],
      openMain: vi.fn(),
      working: () => false
    });
    panel.update('prime-1', [
      {
        id: 'sess-gen',
        title: 'worker-1',
        updatedAt: 3,
        origin: { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-1', task: authored }
      } as never,
      {
        id: 'sess-exp',
        title: 'worker-2',
        updatedAt: 2,
        origin: { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-2', task: authored, workerPreset: 'explorer' }
      } as never,
      {
        id: 'sess-rev-heading',
        title: 'worker-3',
        updatedAt: 1,
        origin: { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-3', task: presetWithYourTask, workerPreset: 'reviewer' }
      } as never
    ]);
    panel.show();
    const rows = [...dom.window.document.querySelectorAll('.agent-panel-row')].map((row) => row.textContent ?? '');
    expect(rows.some((text) => text.includes('[Role: explorer'))).toBe(true);
    expect(rows.some((text) => text.includes('Explain this example') && !text.includes('[Role: explorer'))).toBe(true);
    expect(rows.some((text) => text.includes('Check auth') && !text.includes('[Role: reviewer') && !text.includes('Shared context'))).toBe(true);
  } finally {
    Object.assign(globalThis, { document: prevDoc });
    dom.window.close();
  }
});

it('forwards workerPreset in requestWorkerBootstraps and logs warnings on damaged persisted presets in bridge commands and session metadata', async () => {
  const { onSpawnRequest, requestWorkerBootstraps } = await import('../src/main/agents.js');
  const { resetBridgeForTests, restoreCommands } = await import('../src/main/bridge.js');
  const { initDurableStore, resetDurableForTests, writeDurableNow } = await import('../src/main/durable.js');
  const { flushSessions, getSession, initSessionStore, resetSessionStoreForTests, unsetSessionRootForTests } = await import('../src/main/session/store.js');

  resetAgentsForTests();
  resetBridgeForTests();
  initDurableStore(tmpDir);
  initSessionStore(tmpDir);

  const requested: Array<Array<{ id: string; workerPreset?: string }>> = [];
  const offSpawn = onSpawnRequest((workers) => {
    requested.push(workers.map((w) => ({ id: w.id, ...(w.workerPreset ? { workerPreset: w.workerPreset } : {}) })));
  });

  try {
    const res = spawn({
      caller: { conversationId: 'chat-bootstrap-prime', sessionId: null },
      workers: [{ task: 'Audit auth', role: 'reviewer' }]
    });
    requested.length = 0;
    const count = requestWorkerBootstraps([res.created[0]!.id], res.runId);
    expect(count).toBe(1);
    expect(requested).toEqual([[{ id: res.created[0]!.id, workerPreset: 'reviewer' }]]);

    const warnSpy = vi.spyOn(logger, 'logWarn');
    await writeDurableNow('bridge-commands', {
      version: 4,
      commands: [{
        id: 'cmd-bad-preset',
        createdAt: Date.now(),
        phase: 'queued',
        spec: {
          type: 'worker',
          agent: res.created[0]!.id,
          task: 'Audit auth',
          workerPreset: 'corrupt-role',
          model: null,
          reasoningEffort: null,
          runId: res.runId
        }
      }],
      receipts: []
    });
    await restoreCommands();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('bridge: stripped invalid or disallowed workerPreset'));

    const badSessionId = 'sess-bad-preset-1';
    const sessDir = path.join(tmpDir, 'sessions', badSessionId);
    await fs.mkdir(sessDir, { recursive: true });
    await fs.writeFile(
      path.join(sessDir, 'meta.json'),
      JSON.stringify({
        id: badSessionId,
        title: 'worker-1',
        updatedAt: Date.now(),
        createdAt: Date.now(),
        origin: { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-1', task: 'Run', workerPreset: 'bad-origin-preset' },
        workerAssignment: { conversationId: 'chat-w1', agentId: 'worker-1', label: 'Worker 1', task: 'Run', workerPreset: 'bad-assign-preset', recordedAt: Date.now() }
      }),
      'utf8'
    );
    const loaded = await getSession(badSessionId);
    expect(loaded?.origin?.workerPreset).toBeUndefined();
    expect(loaded?.workerAssignment?.workerPreset).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('session-store: stripped invalid or disallowed workerAssignment.workerPreset'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('session-store: stripped invalid or disallowed origin.workerPreset'));
    warnSpy.mockRestore();
  } finally {
    offSpawn();
    resetBridgeForTests();
    await flushSessions();
    resetSessionStoreForTests();
    unsetSessionRootForTests();
    resetDurableForTests();
  }
});
