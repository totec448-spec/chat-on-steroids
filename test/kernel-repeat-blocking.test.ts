import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

const ran = vi.hoisted(() => ({ calls: [] as Array<{ name: string; args: unknown }>, lateOwner: false, proveOnAck: true, swarm: false, restriction: '' }));

vi.mock('../src/main/agents.js', async (original) => ({
  ...await original<typeof import('../src/main/agents.js')>(),
  swarmRunning: () => ran.swarm,
  workerPrimeOwner: (id: string) => id === 'chat-1' && ran.restriction === 'profile'
    ? { owned: true, setupProfileId: 'other' } : { owned: false },
  isReviewerConversation: (id: string) => id === 'chat-1' && ran.restriction === 'reviewer',
  retiredWorkerForConversation: (id: string) => id === 'chat-1' && ran.restriction === 'retired'
    ? { id: 'worker-1', reason: 'test' } : null,
  dormantWorkerNotice: (id: string) => id === 'chat-1' && ran.restriction === 'dormant' ? 'WORKER_DORMANT' : null,
  endedWorkerNotice: (id: string) => id === 'chat-1' && ran.restriction === 'ended' ? 'WORKER_ENDED' : null,
  silentCeilingWorkerNotice: (id: string) => id === 'chat-1' && ran.restriction === 'silent' ? 'WORKER_SILENT' : null,
  offerMessagesForCaller: () => null,
  acknowledgeOffersForCaller: () => null,
  noteAgentAlive: () => null,
  releaseQuiescentRun: () => undefined
}));
vi.mock('../src/main/session/recorder.js', async (original) => ({
  ...await original<typeof import('../src/main/session/recorder.js')>(),
  awaitFreshCallOrigin: async () => null,
  freshCallOrigin: (_tool: string, _at: number, request: string | null) => request === 'req-late' ? (ran.lateOwner ? 'chat-1' : null) : request?.startsWith('req-') ? request.slice(4) : null,
  recordToolCall: async () => null
}));
vi.mock('../src/main/session/store.js', async (original) => ({
  ...await original<typeof import('../src/main/session/store.js')>(),
  conversationAttachment: async (id: string) => id === 'chat-1' && ran.restriction === 'superseded' ? 'superseded' : 'current',
  replacementOf: async () => null
}));
vi.mock('../src/main/session/continuation.js', async original => ({
  ...await original<typeof import('../src/main/session/continuation.js')>(),
  compactingConversation: (id: string) => id === 'chat-1' && ran.restriction === 'compacting' ? {} : null
}));
vi.mock('../src/main/rotation-fence.js', async original => ({
  ...await original<typeof import('../src/main/rotation-fence.js')>(),
  rotationFenced: (id: string) => id === 'chat-1' && ran.restriction === 'rotation'
}));
vi.mock('../src/main/session/input.js', () => ({
  offerToolInput: async () => ({ messages: [], reminder: '' }),
  acknowledgeToolInput: async (_session: unknown, _chat: unknown, request: string | null) => {
    if (request === 'req-late' && ran.proveOnAck) ran.lateOwner = true;
  },
  TOOL_INPUT_HEADER: '\n--- New instructions from the user ---\n'
}));

import { createRegistrar, fail, failIdentity, ok, resetToolClock } from '../src/main/mcp/kernel.js';
import { withInboundRequestId } from '../src/main/mcp/inbound.js';
import { defaultConfig, getConfig } from '../src/main/config.js';

beforeEach(() => {
  ran.calls.length = 0;
  ran.lateOwner = false;
  ran.proveOnAck = true;
  ran.swarm = false;
  ran.restriction = '';
  resetToolClock();
});

function setup(behavior: (name: string, args: Record<string, unknown>) => ReturnType<typeof ok> | Promise<ReturnType<typeof ok>>) {
  const calls = new Map<string, (args: object) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>();
  const server = { registerTool: (name: string, _schema: unknown, callback: (args: object) => Promise<never>) => { calls.set(name, callback); } };
  const caps = { ...defaultConfig().capabilities, read: true, edit: true, create: true, command: true };
  const registrar = createRegistrar(server as never, { roots: [], caps, readOnly: false, setupProfileId: 'local' }, 'core');
  const reg = (name: string, schema: z.ZodTypeAny, readOnly = false) => registrar.register(name, {
    description: name,
    inputSchema: schema,
    ...(readOnly ? { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } } : {})
  }, async (args) => {
    ran.calls.push({ name, args });
    return behavior(name, args as Record<string, unknown>);
  });
  reg('exec_command', z.object({ cmd: z.string(), workdir: z.string().optional() }));
  reg('write_stdin', z.object({ session_id: z.number(), chars: z.string().optional() }));
  reg('apply_patch', z.object({ patch: z.string() }));
  reg('read', z.object({ paths: z.array(z.string()) }), true);
  reg('agents', z.object({ action: z.string() }));
  return (name: string, chat: string, args: object = {}, provider: string | null = null) =>
    withInboundRequestId(`req-${chat}`, () => calls.get(name)!(args), undefined, undefined, false, provider);
}

it.each([
  ['read', { paths: ['/workspace/missing.txt'] }],
  ['exec_command', { cmd: 'npm test' }]
] as const)('blocks %s when its owner becomes known before admission', async (tool, args) => {
  const call = setup(() => fail('operation failed'));
  await call(tool, 'chat-1', args);
  await call(tool, 'chat-1', args);
  const blocked = await call(tool, 'late', args);
  expect(blocked.isError).toBe(true);
  expect(blocked.content[0]?.text).toContain('REPEAT_BLOCKED');
  expect(ran.calls).toHaveLength(2);
  await call(tool, 'chat-2', args);
  expect(ran.calls).toHaveLength(3);
});

it.each([false, true])('uses provider failures only for a proven, uncontested owner (conflict: %s)', async conflict => {
  const { observeRequestCorrelation, resetCorrelationRegistryForTests } = await import('../src/main/session/correlation.js');
  const { recordRepeatOutcome } = await import('../src/main/mcp/repeat-guard.js');
  const provider = 'a'.repeat(64);
  const args = { paths: ['/proj/absent'] };
  const call = setup(() => fail('not found'));
  const prove = (chat: string) => observeRequestCorrelation({
    requestId: `req-${chat}`, conversationId: chat, sessionId: `session-${chat}`,
    messageId: `message-${chat}`, tool: 'read', observedAt: Date.now(), providerSessionKeys: [provider]
  });
  try {
    recordRepeatOutcome(`psk:${provider}`, 'core', 'read', args, 'failed');
    recordRepeatOutcome(`psk:${provider}`, 'core', 'read', args, 'failed');
    expect(prove('primary')).toBe('stored');
    if (conflict) expect(prove('other')).toBe('stored');
    const result = await call('read', 'primary', args, provider);
    expect(result.content[0]?.text).toContain(conflict ? 'not found' : 'REPEAT_BLOCKED');
    expect(ran.calls).toHaveLength(conflict ? 1 : 0);
    expect((await call('read', 'other', args)).content[0]?.text).toContain('not found');
  } finally {
    resetCorrelationRegistryForTests();
  }
});

it('blocks the 3rd consecutive identical failing call without running the handler', async () => {
  const call = setup(() => fail('command failed'));

  expect((await call('exec_command', 'chat-1', { cmd: 'npm test' })).isError).toBe(true);
  expect((await call('exec_command', 'chat-1', { cmd: 'npm test' })).isError).toBe(true);
  const blocked = await call('exec_command', 'chat-1', { cmd: 'npm test' });

  expect(blocked.isError).toBe(true);
  expect(blocked.content[0]!.text).toContain('REPEAT_BLOCKED');
  expect(ran.calls).toHaveLength(2);

  // Another conversation stays unaffected.
  expect((await call('exec_command', 'chat-2', { cmd: 'npm test' })).content[0]!.text).toBe('command failed');
  expect(ran.calls).toHaveLength(3);
});

it('resets the repeat streak when arguments change or another tool succeeds', async () => {
  let failExec = true;
  const call = setup((name) => name === 'exec_command' && failExec ? fail('boom') : ok('passed'));

  await call('exec_command', 'chat-1', { cmd: 'npm test' });
  await call('exec_command', 'chat-1', { cmd: 'npm test' });
  expect((await call('exec_command', 'chat-1', { cmd: 'npm test' })).content[0]!.text).toContain('REPEAT_BLOCKED');

  // Changing arguments is allowed.
  failExec = false;
  const changed = await call('exec_command', 'chat-1', { cmd: 'npm run typecheck' });
  expect(changed.isError).not.toBe(true);

  // After a successful call, the previous signature can run again if needed.
  failExec = true;
  const retried = await call('exec_command', 'chat-1', { cmd: 'npm test' });
  expect(retried.content[0]!.text).toBe('boom');
});

it('never repeat-blocks identity recovery refusals or polling/idempotent tools', async () => {
  const call = setup((name) => name === 'exec_command'
    ? failIdentity('CALLER_IDENTITY_REQUIRED: retry soon')
    : fail('still waiting'));

  for (let attempt = 0; attempt < 4; attempt++) {
    expect((await call('exec_command', 'chat-1', { cmd: 'echo hi' })).content[0]!.text).toContain('CALLER_IDENTITY_REQUIRED');
    expect((await call('write_stdin', 'chat-1', { session_id: 1, chars: '' })).content[0]!.text).toBe('still waiting');
    expect((await call('agents', 'chat-1', { action: 'status' })).content[0]!.text).toBe('still waiting');
    expect((await call('agents', 'chat-1', { action: 'finish' })).content[0]!.text).toBe('still waiting');
  }
  expect(ran.calls).toHaveLength(16);
});

it('refuses a fourth mutation until a successful ranged read of that file', async () => {
  await withPatchServer(async (call, dir) => {
    const patch = (line: string) => ({
      patch: `*** Begin Patch\n*** Update File: /proj/a.ts\n@@\n-${line}\n+ok\n*** End Patch`
    });
    for (const line of ['one', 'two', 'three']) {
      const failure = await call('apply_patch', patch(line));
      expect(failure.isError).toBe(true);
      expect(failure.content?.[0]?.text).not.toContain('MUTATION_RECOVERY_REQUIRED');
    }
    const valid = patch('export const a = 1;');
    const blocked = await call('apply_patch', valid);
    expect(blocked.isError).toBe(true);
    expect(blocked.content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
    expect(await readFile(`${dir}/a.ts`, 'utf8')).toBe('export const a = 1;\n');
    const read = await call('read', { paths: ['/proj/a.ts:1-40'] });
    expect(read.isError, read.content?.[0]?.text).not.toBe(true);
    const applied = await call('apply_patch', valid);
    expect(applied.isError, applied.content?.[0]?.text).not.toBe(true);
    expect(await readFile(`${dir}/a.ts`, 'utf8')).toBe('ok\n');
  });
});

it('keeps active provider sessions and evicts inactive ones at the caller limit', async () => {
  const { checkRepeatBlock, recordRepeatOutcome, repeatCallerKey } = await import('../src/main/mcp/repeat-guard.js');
  const key = repeatCallerKey({ providerSessionKey: 'psk-desktop-1' });
  expect(key).toBe('psk:psk-desktop-1');
  const args = { paths: ['/proj/missing.ts'] };
  for (const caller of [key, 'chat:inactive']) {
    recordRepeatOutcome(caller, 'core', 'read', args, 'failed');
    recordRepeatOutcome(caller, 'core', 'read', args, 'failed');
  }
  for (let i = 0; i < 600; i++) {
    if (i === 300) expect(checkRepeatBlock(key, 'core', 'read', args).blocked).toBe(true);
    recordRepeatOutcome(`chat:other-${i}`, 'core', 'read', args, 'failed');
  }
  expect(checkRepeatBlock(key, 'core', 'read', args).blocked).toBe(true);
  expect(checkRepeatBlock('chat:inactive', 'core', 'read', args).blocked).toBe(false);
});

it('resets repeat streak on tool switch, exempts all coordination/lifecycle tools, and reconciles providerSessionKey & late proof', async () => {
  const { checkRepeatBlock, promoteRepeatCallerKey, recordRepeatOutcome, repeatCallerKey } = await import('../src/main/mcp/repeat-guard.js');

  const keyA = repeatCallerKey({ providerSessionKey: 'psk-1', requestId: 'req-1' });
  const keyB = repeatCallerKey({ providerSessionKey: 'psk-1', requestId: 'req-2' });
  expect(keyA).toBe('psk:psk-1');
  expect(keyB).toBe('psk:psk-1');

  recordRepeatOutcome(keyA, 'core', 'exec_command', { cmd: 'npm test' }, 'failed');
  recordRepeatOutcome(keyA, 'core', 'exec_command', { cmd: 'npm test' }, 'failed');
  expect(checkRepeatBlock(keyB, 'core', 'exec_command', { cmd: 'npm test' }).blocked).toBe(true);
  recordRepeatOutcome(keyB, 'core', 'find', { query: 'foo' }, 'failed');
  expect(checkRepeatBlock(keyB, 'core', 'exec_command', { cmd: 'npm test' }).blocked).toBe(false);

  for (let i = 0; i < 4; i++) {
    for (const tool of ['write_stdin', 'user_request_status', 'session_finish', 'usage', 'exec'] as const) {
      recordRepeatOutcome(keyA, 'core', tool, { x: 1 }, 'failed');
      expect(checkRepeatBlock(keyA, 'core', tool, { x: 1 }).blocked).toBe(false);
    }
  }

  recordRepeatOutcome('req:late-request', 'core', 'read', { paths: ['/x'] }, 'failed');
  recordRepeatOutcome('req:late-request', 'core', 'read', { paths: ['/x'] }, 'failed');
  promoteRepeatCallerKey('req:late-request', 'chat:late-1');
  expect(checkRepeatBlock('chat:late-1', 'core', 'read', { paths: ['/x'] }).blocked).toBe(true);
});

it('counts nonzero exec_command process exit (isError: false) as failed while leaving benignExit as ok', async () => {
  const { noteExec } = await import('../src/main/mcp/call-context.js');
  const calls = new Map<string, (args: object) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>();
  const server = { registerTool: (name: string, _schema: unknown, callback: (args: object) => Promise<never>) => { calls.set(name, callback); } };
  const caps = { ...defaultConfig().capabilities, command: true };
  const registrar = createRegistrar(server as never, { roots: [], caps, readOnly: false }, 'core');
  let benign = false;
  registrar.register('exec_command', { description: 'exec', inputSchema: z.object({ cmd: z.string() }) }, async () => {
    ran.calls.push({ name: 'exec_command', args: { benign } });
    noteExec({ exitCode: 1, running: false, benignExit: benign });
    return ok('Process exited with code 1');
  });

  await withInboundRequestId('req-exec-c1', () => calls.get('exec_command')!({ cmd: 'npm test' }));
  await withInboundRequestId('req-exec-c1', () => calls.get('exec_command')!({ cmd: 'npm test' }));
  const blocked = await withInboundRequestId('req-exec-c1', () => calls.get('exec_command')!({ cmd: 'npm test' }));
  expect(blocked.isError).toBe(true);
  expect(blocked.content[0]!.text).toContain('REPEAT_BLOCKED');
  expect(ran.calls).toHaveLength(2);

  benign = true;
  for (let i = 0; i < 4; i++) {
    const res = await withInboundRequestId('req-exec-c2', () => calls.get('exec_command')!({ cmd: 'rg nope' }));
    expect(res.isError).not.toBe(true);
  }
  expect(ran.calls).toHaveLength(6);
});

it('isolates patch streaks by resolved workdir, allows Add File after missing Update failures, and clears only read-succeeded/glob targets', async () => {
  await withPatchServer(async (callTool, dir) => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    for (const [folder, value] of [['a', 1], ['b', 2]]) {
      await mkdir(`${dir}/${folder}/src`, { recursive: true });
      await writeFile(`${dir}/${folder}/src/app.ts`, `export const v = ${value};\n`);
    }
    for (const bad of ['x1', 'x2', 'x3']) {
      const r = await callTool('exec_command', {
        workdir: '/proj/a',
        cmd: `apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: src/app.ts\n@@\n-${bad}\n+ok\n*** End Patch\nPATCH`
      });
      expect(r.isError).toBe(true);
    }
    const blockedA = await callTool('apply_patch', {
      patch: '*** Begin Patch\n*** Update File: /proj/a/src/app.ts\n@@\n-x4\n+ok\n*** End Patch'
    });
    expect(blockedA.content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
    const appliedB = await callTool('exec_command', {
      workdir: '/proj/b',
      cmd: `apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: src/app.ts\n@@\n-export const v = 2;\n+export const v = 20;\n*** End Patch\nPATCH`
    });
    expect(appliedB.isError).not.toBe(true);

    const partial = await callTool('read', { paths: ['/proj/b/src/app.ts', '/proj/a/src/nonexistent-keep.ts'] });
    expect(partial.isError).not.toBe(true);
    const stillBlockedA = await callTool('apply_patch', {
      patch: '*** Begin Patch\n*** Update File: /proj/a/src/app.ts\n@@\n-x5\n+ok\n*** End Patch'
    });
    expect(stillBlockedA.content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');

    const globRead = await callTool('read', { paths: ['/proj/a/src/*.ts'] });
    expect(globRead.isError).not.toBe(true);
    const unblockedA = await callTool('apply_patch', {
      patch: '*** Begin Patch\n*** Update File: /proj/a/src/app.ts\n@@\n-export const v = 1;\n+export const v = 10;\n*** End Patch'
    });
    expect(unblockedA.isError).not.toBe(true);

    for (const bad of ['m1', 'm2', 'm3']) {
      const miss = await callTool('apply_patch', {
        patch: `*** Begin Patch\n*** Update File: /proj/a/src/new-file.ts\n@@\n-${bad}\n+ok\n*** End Patch`
      });
      expect(miss.isError).toBe(true);
    }
    const blockedMiss = await callTool('apply_patch', {
      patch: '*** Begin Patch\n*** Update File: /proj/a/src/new-file.ts\n@@\n-m4\n+ok\n*** End Patch'
    });
    expect(blockedMiss.content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
    const addOk = await callTool('apply_patch', {
      patch: '*** Begin Patch\n*** Add File: /proj/a/src/new-file.ts\n+export const created = true;\n*** End Patch'
    });
    expect(addOk.isError).not.toBe(true);
  });
});

it('keeps distinct POSIX target names separate', async () => {
  const { canonicalRepeatTargetKey } = await import('../src/main/mcp/repeat-guard.js');
  expect(canonicalRepeatTargetKey('ssh:srv:22', '/srv/App.ts')).not.toBe(canonicalRepeatTargetKey('ssh:srv:22', '/srv/app.ts'));
  expect(canonicalRepeatTargetKey('ssh:srv:22', '/srv/a\\b')).not.toBe(canonicalRepeatTargetKey('ssh:srv:22', '/srv/a/b'));
  expect(canonicalRepeatTargetKey('ssh:srv:22', '/srv/app.ts ')).not.toBe(canonicalRepeatTargetKey('ssh:srv:22', '/srv/app.ts'));
});

type ToolCall = (name: string, args: Record<string, unknown>) => Promise<{ isError?: boolean; content?: Array<{ text?: string }> }>;

async function withPatchServer(
  run: (call: ToolCall, dir: string) => Promise<void>,
  { read = true, remote = false } = {}
) {
  const fsp = await import('node:fs/promises');
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const { initConfigPath, saveConfig } = await import('../src/main/config.js');
  const { initSessionStore, resetSessionStoreForTests, unsetSessionRootForTests } = await import('../src/main/session/store.js');
  const { initDurableStore, resetDurableForTests } = await import('../src/main/durable.js');
  const { startMcpServer } = await import('../src/main/mcp/server.js');
  const { validateNewRoot } = await import('../src/main/sandbox.js');

  const dir = await validateNewRoot(await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'cos-rg-disp-')), []);
  await fsp.writeFile(nodePath.join(dir, 'a.ts'), 'export const a = 1;\n');
  await fsp.writeFile(nodePath.join(dir, 'b.ts'), 'export const b = 1;\n');
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  const roots = remote
    ? [{ name: 'proj', path: `devbox:${dir}`, remote: { host: 'devbox', path: dir } }]
    : [{ name: 'proj', path: dir }];
  await saveConfig({ ...cfg, roots, readOnly: false });
  const endpoint = await startMcpServer(() => ({
    roots,
    caps: { ...cfg.capabilities, read, metadata: true, edit: true, create: true, move: true, deleteFile: true, command: true },
    readOnly: false,
    sessionTools: false,
    agentTools: false
  }));
  let seq = 1;
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(endpoint.urls.core, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-request-id': 'req-rg-disp' },
      body: JSON.stringify({ jsonrpc: '2.0', id: seq++, method: 'tools/call', params: { name, arguments: args } })
    });
    const text = await res.text();
    const dataLine = text.split(/\r?\n/).find(l => l.startsWith('data:'));
    return JSON.parse(dataLine ? dataLine.slice(5).trim() : text).result as { isError?: boolean; content?: Array<{ text?: string }> };
  };

  try {
    await run(callTool, dir);
  } finally {
    await endpoint.stop().catch(() => undefined);
    resetSessionStoreForTests();
    unsetSessionRootForTests();
    resetDurableForTests();
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

it.skipIf(process.platform === 'win32')('does not treat ordinary shell text as a patch attempt', async () => {
  await withPatchServer(async (call, dir) => {
    for (const value of ['one', 'two', 'three']) {
      const reply = await call('exec_command', {
        cmd: `cat <<'DOC'\n*** Begin Patch\n*** Update File: a.ts\n${value}\n*** End Patch\nDOC\nexit 1`, workdir: '/proj'
      });
      expect(reply.content?.[0]?.text).toContain(value);
    }
    const applied = await call('apply_patch', {
      patch: '*** Begin Patch\n*** Update File: a.ts\n@@\n-export const a = 1;\n+ok\n*** End Patch'
    });
    expect(applied.isError, applied.content?.[0]?.text).not.toBe(true);
    expect(await readFile(`${dir}/a.ts`, 'utf8')).toBe('ok\n');
  });
});

it('does not penalize a resolved file when another path is missing', async () => {
  await withPatchServer(async (call, dir) => {
    const edit = '*** Begin Patch\n*** Update File: /proj/a.ts\n@@\n-export const a = 1;\n+ok\n';
    for (const value of ['one', 'two', 'three']) {
      const reply = await call('apply_patch', { patch: `${edit}*** Update File: /proj/missing.ts\n@@\n-${value}\n+x\n*** End Patch` });
      expect(reply.isError).toBe(true);
      expect(reply.content?.[0]?.text).toContain('missing.ts');
    }
    const applied = await call('apply_patch', { patch: `${edit}*** End Patch` });
    expect(applied.isError, applied.content?.[0]?.text).not.toBe(true);
    expect(await readFile(`${dir}/a.ts`, 'utf8')).toBe('ok\n');
  });
});

it('ignores recovery refusals through dispatch', async () => {
  await withPatchServer(async (callTool, dir) => {
    for (const bad of ['x1', 'x2', 'x3']) {
      expect((await callTool('apply_patch', {
        patch: `*** Begin Patch\n*** Update File: /proj/a.ts\n@@\n-${bad}\n+ok\n*** End Patch`
      })).isError).toBe(true);
    }
    for (const mix of ['m1', 'm2']) {
      const refDirect = await callTool('apply_patch', {
        patch: `*** Begin Patch\n*** Update File: /proj/a.ts\n@@\n-${mix}\n+ok\n*** Update File: /proj/b.ts\n@@\n-export const b = 1;\n+export const b = 2;\n*** End Patch`
      });
      expect(refDirect.isError).toBe(true);
      expect(refDirect.content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
    }
    const refShell = await callTool('exec_command', {
      workdir: '/proj',
      cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: a.ts\n@@\n-m3\n+ok\n*** Update File: b.ts\n@@\n-export const b = 1;\n+export const b = 2;\n*** End Patch\nPATCH"
    });
    expect(refShell.isError).toBe(true);
    expect(refShell.content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');

    const bOk = await callTool('apply_patch', {
      patch: '*** Begin Patch\n*** Update File: /proj/b.ts\n@@\n-export const b = 1;\n+export const b = 2;\n*** End Patch'
    });
    expect(bOk.isError).not.toBe(true);
    expect(await readFile(`${dir}/b.ts`, 'utf8')).toBe('export const b = 2;\n');
  });
});

it.each([false, true])('rejects late proof of a blocked chat before command execution (swarm: %s)', async swarm => {
  const registry = await import('../src/main/session/blocked-chats.js');
  const policy = getConfig().multiAgent;
  const previous = policy.allowUnattributedCalls;
  policy.allowUnattributedCalls = false;
  ran.swarm = swarm;
  const call = setup(() => ok('ran'));
  try {
    vi.spyOn(registry, 'isChatBlocked').mockImplementation(id => id === 'chat-1');
    vi.spyOn(registry, 'anyChatBlocked').mockReturnValue(true);
    const { getLog } = await import('../src/main/logger.js');
    const start = getLog().length;
    const reply = await call('exec_command', 'late', { cmd: 'npm test', workdir: '/proj' });
    expect(ran.lateOwner).toBe(true);
    expect(ran.calls).toHaveLength(0);
    expect(reply.isError).toBe(true);
    expect(getLog().slice(start).filter(e => /exec_command.*CHAT_BLOCKED/.test(e.message))).toHaveLength(1);
  } finally {
    policy.allowUnattributedCalls = previous;
    vi.restoreAllMocks();
  }
});

it.each([false, true])('keeps only failures after recovery when merging histories (reverse: %s)', async reverse => {
  const { checkResolvedPatchStreak, recordRepeatOutcome, promoteRepeatCallerKey, checkRepeatBlock } =
    await import('../src/main/mcp/repeat-guard.js');
  const from = 'req:late', to = 'chat:primary';
  const [first, second] = reverse ? [to, from] : [from, to];
  const targets = [{ key: 'a', displayPath: '/a', kind: 'mutate' as const }];
  const failPatch = (key: string) => recordRepeatOutcome(key, 'core', 'apply_patch', {}, 'failed', { resolvedPatchTargets: targets });
  for (let i = 0; i < 3; i++) failPatch(first);
  recordRepeatOutcome(second, 'core', 'read', {}, 'ok', { resolvedReadTargets: ['a'] });
  failPatch(first);
  promoteRepeatCallerKey(from, to);
  expect(checkRepeatBlock(to, 'core', 'apply_patch', {}).blocked).toBe(false);
  expect(checkResolvedPatchStreak(to, targets).blocked).toBe(false);
  failPatch(to);
  expect(checkRepeatBlock(to, 'core', 'apply_patch', {}).blocked).toBe(true);
  expect(checkResolvedPatchStreak(to, targets).blocked).toBe(false);
  failPatch(to);
  expect(checkResolvedPatchStreak(to, targets).blocked).toBe(true);
});

it('does not clear a mutation block for a file skipped at the read output limit', async () => {
  await withPatchServer(async (call, dir) => {
    const { writeFile } = await import('node:fs/promises');
    const { MAX_READ_BYTES } = await import('../src/main/fsops.js');
    await writeFile(`${dir}/large.txt`, 'abcdefghij\n'.repeat(Math.ceil(MAX_READ_BYTES / 11)));
    const patch = (line: string) => call('apply_patch', {
      patch: `*** Begin Patch\n*** Update File: /proj/a.ts\n@@\n-${line}\n+ok\n*** End Patch`
    });
    for (const bad of ['one', 'two', 'three']) expect((await patch(bad)).isError).toBe(true);
    const read = await call('read', { paths: ['/proj/large.txt', '/proj/a.ts'], max_bytes: MAX_READ_BYTES });
    expect(read.content?.[0]?.text?.includes('read the remaining paths')).toBe(true);
    expect((await patch('export const a = 1;')).content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
    expect(await readFile(`${dir}/a.ts`, 'utf8')).toBe('export const a = 1;\n');
  });
});

it('keeps a mutation blocked when a range returns no lines from a nonempty file', async () => {
  await withPatchServer(async call => {
    const patch = (line: string) => call('apply_patch', {
      patch: `*** Begin Patch\n*** Update File: /proj/a.ts\n@@\n-${line}\n+ok\n*** End Patch`
    });
    for (const bad of ['one', 'two', 'three']) expect((await patch(bad)).isError).toBe(true);
    const read = await call('read', { paths: ['/proj/a.ts'], start_line: 100 });
    expect(read.content?.[0]?.text).toContain('no lines');
    expect((await patch('export const a = 1;')).content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
  });
});

it('does not penalize a valid hunk when verification fails on another file', async () => {
  await withPatchServer(async (call, dir) => {
    const edit = '*** Begin Patch\n*** Update File: /proj/a.ts\n@@\n-export const a = 1;\n+ok\n';
    for (const bad of ['one', 'two', 'three']) {
      const reply = await call('apply_patch', { patch: `${edit}*** Update File: /proj/b.ts\n@@\n-${bad}\n+x\n*** End Patch` });
      expect(reply.content?.[0]?.text).toContain('verification failed');
    }
    const blocked = await call('apply_patch', {
      patch: '*** Begin Patch\n*** Update File: /proj/b.ts\n@@\n-export const b = 1;\n+ok\n*** End Patch'
    });
    expect(blocked.content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
    const applied = await call('apply_patch', { patch: `${edit}*** End Patch` });
    expect(applied.isError, applied.content?.[0]?.text).not.toBe(true);
    expect(await readFile(`${dir}/a.ts`, 'utf8')).toBe('ok\n');
  });
});

it.each([
  ['profile', 'WORKER_CONNECTION_PROFILE_MISMATCH'],
  ['retired', 'WORKER_RETIRED'], ['dormant', 'WORKER_DORMANT'], ['ended', 'WORKER_ENDED'],
  ['silent', 'WORKER_SILENT'], ['compacting', 'COMPACTION_IN_PROGRESS'],
  ['superseded', 'CONVERSATION_SUPERSEDED'], ['rotation', 'TURN_CONTINUING'], ['reviewer', 'TOOL_DISABLED']
])('enforces the %s restriction even when exact proof arrives during acknowledgement', async (restriction, code) => {
  ran.restriction = restriction;
  const call = setup(() => ok('ran'));
  const args = { patch: 'test' };
  for (const caller of ['chat-1', 'late']) {
    const result = await call('apply_patch', caller, args);
    expect(result.content[0]?.text, caller).toContain(code);
    expect(ran.calls).toHaveLength(0);
  }
  expect(ran.lateOwner).toBe(true);
  await call('apply_patch', 'other', args);
  expect(ran.calls).toHaveLength(1);
});

it('evicts the oldest of 65 paths and clears both kinds of history on endpoint reset', async () => {
  const { checkResolvedPatchStreak, checkRepeatBlock, recordRepeatOutcome } = await import('../src/main/mcp/repeat-guard.js');
  const caller = 'chat:primary';
  const target = (n: number) => ({ key: String(n), displayPath: `/${n}`, kind: 'mutate' as const });
  for (let n = 0; n < 65; n++) {
    for (let i = 0; i < 3; i++) {
      recordRepeatOutcome(caller, 'core', 'apply_patch', { n, i }, 'failed', { resolvedPatchTargets: [target(n)] });
    }
  }
  const blocked = (n: number) => checkResolvedPatchStreak(caller, [target(n)]).blocked;
  expect(blocked(0)).toBe(false);
  expect(blocked(1)).toBe(true);
  expect(blocked(64)).toBe(true);
  const args = { cmd: 'test' };
  for (let i = 0; i < 2; i++) recordRepeatOutcome(caller, 'core', 'exec_command', args, 'failed');
  expect(checkRepeatBlock(caller, 'core', 'exec_command', args).blocked).toBe(true);
  resetToolClock();
  expect(blocked(64)).toBe(false);
  expect(checkRepeatBlock(caller, 'core', 'exec_command', args).blocked).toBe(false);
});

async function failUpdates(call: ToolCall, path: string): Promise<void> {
  for (const line of ['one', 'two', 'three']) {
    const result = await call('apply_patch', {
      patch: `*** Begin Patch\n*** Update File: /proj/${path}\n@@\n-${line}\n+ok\n*** End Patch`
    });
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).not.toContain('MUTATION_RECOVERY_REQUIRED');
  }
}

it.each(['direct', 'shell'])('uses pre-patch presence for repeated targets and move destinations (%s)', async mode => {
  await withPatchServer(async (call, dir) => {
    const root = mode === 'direct' ? '/proj/' : '';
    const run = async (body: string) => {
      const patch = `*** Begin Patch\n${body}*** End Patch`;
      const result = mode === 'direct' ? await call('apply_patch', { patch })
        : await call('exec_command', { cmd: `apply_patch <<'PATCH'\n${patch}\nPATCH`, workdir: '/proj' });
      return result.content?.[0]?.text;
    };
    await failUpdates(call, 'b.ts');
    const move = (to: string) => `*** Update File: ${root}a.ts\n*** Move to: ${root}${to}\n@@\n-export const a = 1;\n+moved\n`;
    expect(await run(move('b.ts'))).toContain('MUTATION_RECOVERY_REQUIRED');
    expect(await run(`*** Delete File: ${root}b.ts\n*** Add File: ${root}b.ts\n+new\n`)).toContain('MUTATION_RECOVERY_REQUIRED');
    expect(await readFile(`${dir}/b.ts`, 'utf8')).toBe('export const b = 1;\n');
    await failUpdates(call, 'moved.ts');
    expect(await run(move('moved.ts'))).toContain('Exit code: 0');
    expect(existsSync(`${dir}/a.ts`)).toBe(false);
    expect(await readFile(`${dir}/moved.ts`, 'utf8')).toBe('moved\n');
  });
});

it.each(['direct', 'shell'])('allows edits to a file just created within the same patch (%s)', async mode => {
  await withPatchServer(async (call, dir) => {
    await failUpdates(call, 'new.ts');
    const path = mode === 'direct' ? '/proj/new.ts' : 'new.ts';
    const patch = `*** Begin Patch\n*** Add File: ${path}\n+one\n*** Update File: ${path}\n@@\n-one\n+two\n*** Update File: ${path}\n@@\n-two\n+three\n*** End Patch`;
    const result = mode === 'direct' ? await call('apply_patch', { patch })
      : await call('exec_command', { cmd: `apply_patch <<'PATCH'\n${patch}\nPATCH`, workdir: '/proj' });
    expect(result.content?.[0]?.text).toContain('Exit code: 0');
    expect(await readFile(`${dir}/new.ts`, 'utf8')).toBe('three\n');
  });
});

it.each(['a', 'b', 'c'])('charges only the failed write in a rolled-back batch (%s)', async failed => {
  const { localFs } = await import('../src/main/remote/project-fs.js');
  const { join } = await import('node:path');
  const { writeFile } = await import('node:fs/promises');
  await withPatchServer(async (call, dir) => {
    const files = ['a', 'b', 'c'];
    const initial = (file: string) => `export const ${file} = 1;`;
    await writeFile(join(dir, 'c.ts'), `${initial('c')}\n`);
    const edit = (file: string, value: string) => `*** Update File: /proj/${file}.ts\n@@\n-${initial(file)}\n+${value}\n`;
    const patch = (body: string) => call('apply_patch', { patch: `*** Begin Patch\n${body}*** End Patch` });
    const write = localFs.writeFile;
    let attempts = 0;
    const fault = vi.spyOn(localFs, 'writeFile').mockImplementation(async (path, bytes) => {
      if (path === join(dir, `${failed}.ts`)) {
        attempts++;
        throw new Error('simulated write failure');
      }
      return write(path, bytes);
    });
    try {
      for (const value of ['one', 'two', 'three']) {
        const result = await patch(files.map(file => edit(file, value)).join(''));
        expect(result.content?.[0]?.text).toContain('Exit code: 1');
        for (const file of files) expect(await readFile(join(dir, `${file}.ts`), 'utf8')).toBe(`${initial(file)}\n`);
      }
      const next = await patch(files.map(file => edit(file, 'four')).join(''));
      expect(next.content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
      expect(attempts).toBe(3);
    } finally {
      fault.mockRestore();
    }
    for (const file of files.filter(file => file !== failed)) {
      expect((await patch(edit(file, 'ok'))).isError).not.toBe(true);
      expect(await readFile(join(dir, `${file}.ts`), 'utf8')).toBe('ok\n');
    }
    expect((await patch(edit(failed, 'ok'))).content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
    await call('read', { paths: [`/proj/${failed}.ts`] });
    expect((await patch(edit(failed, 'ok'))).isError).not.toBe(true);
    expect(await readFile(join(dir, `${failed}.ts`), 'utf8')).toBe('ok\n');
  });
});

it('refuses when late proof disappears during the attachment check', async () => {
  const store = await import('../src/main/session/store.js');
  const check = vi.spyOn(store, 'conversationAttachment').mockImplementationOnce(async () => {
    ran.lateOwner = false;
    return 'current';
  });
  try {
    const result = await setup(() => ok('ran'))('exec_command', 'late', { cmd: 'test' });
    expect(result.content[0]?.text).toContain('CALLER_IDENTITY_CHANGED');
    expect(ran.calls).toHaveLength(0);
  } finally {
    check.mockRestore();
  }
});

it('does not grant late proof the workspace identity required by an active swarm', async () => {
  const policy = getConfig().multiAgent;
  const previous = policy.allowUnattributedCalls;
  policy.allowUnattributedCalls = false;
  ran.swarm = true;
  try {
    const call = setup(() => ok('ran'));
    const result = await call('exec_command', 'late', { cmd: 'test' });
    expect(ran.lateOwner).toBe(true);
    expect(result.content[0]?.text).toContain('CALLER_IDENTITY_REQUIRED');
    expect(ran.calls).toHaveLength(0);
    await call('exec_command', 'chat-1', { cmd: 'test' });
    expect(ran.calls).toHaveLength(1);
  } finally {
    policy.allowUnattributedCalls = previous;
  }
});

it('does not replace an earlier strict allowlist refusal with a late identity', async () => {
  const policy = getConfig().multiAgent;
  const previous = policy.strictChatAllowlist;
  const store = await import('../src/main/session/store.js');
  const trust = await import('../src/main/session/trusted-chats.js');
  const lookup = vi.spyOn(store, 'findSessionByConversation').mockResolvedValue(null);
  const trusted = vi.spyOn(trust, 'isChatTrusted').mockImplementation(id => id === 'chat-1');
  policy.strictChatAllowlist = true;
  try {
    const call = setup(() => ok('ran'));
    const result = await call('exec_command', 'late', { cmd: 'test' });
    expect(ran.lateOwner).toBe(true);
    expect(result.content[0]?.text).toContain('CHAT_NOT_TRUSTED');
    expect(ran.calls).toHaveLength(0);
    await call('exec_command', 'chat-1', { cmd: 'test' });
    expect(ran.calls).toHaveLength(1);
  } finally {
    lookup.mockRestore();
    trusted.mockRestore();
    policy.strictChatAllowlist = previous;
  }
});

it.each(['ingress', 'acknowledgement'])('promotes the same request history before admission at %s', async timing => {
  const call = setup(() => fail('failed'));
  const args = { cmd: 'test' };
  ran.proveOnAck = false;
  await call('exec_command', 'late', args);
  await call('exec_command', 'late', args);
  ran.lateOwner = timing === 'ingress';
  ran.proveOnAck = true;
  expect((await call('exec_command', 'late', args)).content[0]?.text).toContain('REPEAT_BLOCKED');
  expect((await call('exec_command', 'chat-1', args)).content[0]?.text).toContain('REPEAT_BLOCKED');
  expect(ran.calls).toHaveLength(2);
  await call('exec_command', 'other', args);
  expect(ran.calls).toHaveLength(3);
});

it.each([
  { reset: false, slowSuccess: false, blocked: true },  // second failure finishes last
  { reset: false, slowSuccess: true, blocked: false },  // success clears both newer failures
  { reset: true, slowSuccess: false, blocked: false },  // prior endpoint cannot add a failure
  { reset: true, slowSuccess: true, blocked: true }      // prior endpoint cannot erase failures
])('orders concurrent outcomes (reset: $reset, slow success: $slowSuccess)', async ({ reset, slowSuccess, blocked }) => {
  let enter!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  const call = setup(async () => {
    if (first) {
      first = false;
      enter();
      await wait;
      if (slowSuccess) return ok('finished');
    }
    return fail('failed');
  });
  const run = () => call('exec_command', `parallel-${slowSuccess}`, { cmd: 'test' });
  const slow = run();
  await started;
  if (reset) resetToolClock();
  await run();
  if (slowSuccess) await run();
  release();
  expect((await slow).content[0]?.text).toContain(slowSuccess ? 'finished' : 'failed');
  expect((await run()).content[0]?.text?.includes('REPEAT_BLOCKED')).toBe(blocked);
});

it('does not count a metadata-only response as inspection', async () => {
  await withPatchServer(async call => {
    const patch = (line: string) => call('apply_patch', {
      patch: `*** Begin Patch\n*** Update File: /proj/a.ts\n@@\n-${line}\n+ok\n*** End Patch`
    });
    for (const bad of ['one', 'two', 'three']) expect((await patch(bad)).isError).toBe(true);
    const read = await call('read', { paths: ['/proj/a.ts'] });
    expect(read.content?.[0]?.text).toContain('file contents need the Read files permission');
    expect((await patch('export const a = 1;')).content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
  }, { read: false });
});

it.each(['apply_patch', 'exec_command'])('requires recovery before %s overwrites an existing file with Add File', async tool => {
  await withPatchServer(async (call, dir) => {
    for (const bad of ['one', 'two', 'three']) {
      const reply = await call('apply_patch', {
        patch: `*** Begin Patch\n*** Update File: /proj/a.ts\n@@\n-${bad}\n+ok\n*** End Patch`
      });
      expect(reply.isError).toBe(true);
    }
    const path = tool === 'apply_patch' ? '/proj/a.ts' : 'a.ts';
    const patch = `*** Begin Patch\n*** Add File: ${path}\n+replacement\n*** End Patch`;
    const overwrite = () => tool === 'apply_patch' ? call(tool, { patch })
      : call(tool, { cmd: `apply_patch <<'PATCH'\n${patch}\nPATCH`, workdir: '/proj' });
    const blocked = await overwrite();
    expect(await readFile(`${dir}/a.ts`, 'utf8')).toBe('export const a = 1;\n');
    expect(blocked.content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
    await call('read', { paths: ['/proj/a.ts'] });
    expect((await overwrite()).isError).not.toBe(true);
    expect(await readFile(`${dir}/a.ts`, 'utf8')).toBe('replacement\n');
  });
});

const sftpServer = ['/usr/lib/ssh/sftp-server', '/usr/lib/openssh/sftp-server', '/usr/libexec/sftp-server'].find(existsSync);
it.skipIf(!sftpServer || process.platform !== 'linux')('keeps SFTP case variants distinct even with Windows host rules', async () => {
  const { spawn } = await import('node:child_process');
  const { SftpClient } = await import('../src/main/remote/sftp.js');
  const { setSftpOpenerForTests, closeRemoteSessions } = await import('../src/main/remote/ssh.js');
  const server = spawn(sftpServer!, [], { stdio: 'pipe' });
  setSftpOpenerForTests(() => SftpClient.start(server.stdout, server.stdin));
  try {
    await withPatchServer(async (call, dir) => {
      for (const bad of ['one', 'two', 'three']) {
        const failed = await call('apply_patch', {
          patch: `*** Begin Patch\n*** Update File: /proj/a.ts\n@@\n-${bad}\n+ok\n*** End Patch`
        });
        expect(failed.content?.[0]?.text).toContain('verification failed');
      }
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      try {
        Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
        const result = await call('apply_patch', {
          patch: '*** Begin Patch\n*** Add File: /proj/A.ts\n+new\n*** Add File: /proj/a.ts\n+overwrite\n*** End Patch'
        });
        expect(result.content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
      expect(await readFile(`${dir}/a.ts`, 'utf8')).toBe('export const a = 1;\n');
      expect(existsSync(`${dir}/A.ts`)).toBe(false);
    }, { remote: true });
  } finally {
    closeRemoteSessions();
    setSftpOpenerForTests(null);
    server.kill();
  }
});

it('recovers an image only when read actually returns it', async () => {
  await withPatchServer(async (call, dir) => {
    const { writeFile } = await import('node:fs/promises');
    const path = '/proj/pixel.png';
    const file = `${dir}/pixel.png`;
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    await writeFile(file, png);
    const patch = (line: string) => call('apply_patch', {
      patch: `*** Begin Patch\n*** Update File: ${path}\n@@\n-${line}\n+ok\n*** End Patch`
    });
    for (const bad of ['one', 'two', 'three']) expect((await patch(bad)).isError).toBe(true);
    expect((await patch('four')).content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
    await writeFile(file, 'invalid image');
    const partial = await call('read', { paths: [path, '/proj/a.ts'] });
    expect(partial.isError).not.toBe(true);
    expect(partial.content?.[0]?.text).toContain('ERROR');
    expect((await patch('five')).content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
    await writeFile(file, png);
    const read = await call('read', { paths: [path] });
    expect(read.content).toContainEqual(expect.objectContaining({ type: 'image', mimeType: 'image/png' }));
    const retried = await patch('six');
    expect(retried.content?.[0]?.text).toContain('verification failed');
    expect(await readFile(file)).toEqual(png);
  });
});

it.each(['writeFile', 'remove'] as const)('attributes a failed move to the actual %s target', async operation => {
  const { localFs } = await import('../src/main/remote/project-fs.js');
  const { join } = await import('node:path');
  await withPatchServer(async (call, dir) => {
    const failed = operation === 'writeFile' ? 'b' : 'a';
    const other = failed === 'a' ? 'b' : 'a';
    const patch = (body: string) => call('apply_patch', { patch: `*** Begin Patch\n${body}*** End Patch` });
    const fault = vi.spyOn(localFs, operation).mockRejectedValue(new Error('simulated move failure'));
    try {
      for (const value of ['one', 'two', 'three']) {
        const result = await patch(`*** Update File: /proj/a.ts\n*** Move to: /proj/b.ts\n@@\n-export const a = 1;\n+${value}\n`);
        expect(result.content?.[0]?.text).toContain('Exit code: 1');
        expect(await readFile(join(dir, 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
        expect(await readFile(join(dir, 'b.ts'), 'utf8')).toBe('export const b = 1;\n');
      }
      expect(fault).toHaveBeenCalledTimes(3);
    } finally {
      fault.mockRestore();
    }
    const update = (file: string) => patch(`*** Update File: /proj/${file}.ts\n@@\n-export const ${file} = 1;\n+ok\n`);
    expect((await update(failed)).content?.[0]?.text).toContain('MUTATION_RECOVERY_REQUIRED');
    expect((await update(other)).isError).not.toBe(true);
    expect(await readFile(join(dir, `${other}.ts`), 'utf8')).toBe('ok\n');
  });
});
