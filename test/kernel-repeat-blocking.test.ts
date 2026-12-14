import { beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

const ran = vi.hoisted(() => ({ calls: [] as Array<{ name: string; args: unknown }> }));

vi.mock('../src/main/agents.js', async (original) => ({
  ...await original<typeof import('../src/main/agents.js')>(),
  isReviewerConversation: () => false,
  offerMessagesForCaller: () => null,
  acknowledgeOffersForCaller: () => null,
  noteAgentAlive: () => null,
  releaseQuiescentRun: () => undefined
}));
vi.mock('../src/main/session/recorder.js', async (original) => ({
  ...await original<typeof import('../src/main/session/recorder.js')>(),
  freshCallOrigin: (_tool: string, _at: number, request: string | null) => request?.startsWith('req-') ? request.slice(4) : null,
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

import { createRegistrar, fail, failIdentity, ok, resetToolClock } from '../src/main/mcp/kernel.js';
import { withInboundRequestId } from '../src/main/mcp/inbound.js';
import { defaultConfig } from '../src/main/config.js';

beforeEach(() => {
  ran.calls.length = 0;
  resetToolClock();
});

function setup(behavior: (name: string, args: Record<string, unknown>) => ReturnType<typeof ok>) {
  const calls = new Map<string, (args: object) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>();
  const server = { registerTool: (name: string, _schema: unknown, callback: (args: object) => Promise<never>) => { calls.set(name, callback); } };
  const caps = { ...defaultConfig().capabilities, read: true, edit: true, create: true, command: true };
  const registrar = createRegistrar(server as never, { roots: [], caps, readOnly: false }, 'core');
  const reg = (name: string, schema: z.ZodTypeAny, readOnly = false) => registrar.register(name, {
    description: name,
    inputSchema: schema,
    ...(readOnly ? { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } } : {})
  }, async (args) => {
    ran.calls.push({ name, args });
    return behavior(name, args as Record<string, unknown>);
  });
  reg('exec_command', z.object({ cmd: z.string() }));
  reg('write_stdin', z.object({ session_id: z.number(), chars: z.string().optional() }));
  reg('apply_patch', z.object({ patch: z.string() }));
  reg('read', z.object({ paths: z.array(z.string()) }), true);
  reg('agents', z.object({ action: z.string() }));
  return (name: string, chat: string, args: object = {}) =>
    withInboundRequestId(`req-${chat}`, () => calls.get(name)!(args));
}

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

it('blocks a 4th consecutive failed apply_patch on the same file until read inspects it', async () => {
  let failPatch = true;
  const call = setup((name) => name === 'apply_patch' && failPatch ? fail('context mismatch') : ok('ok'));

  for (const line of ['a', 'b', 'c']) {
    const res = await call('apply_patch', 'chat-1', {
      patch: `*** Begin Patch\n*** Update File: /proj/src/app.ts\n@@\n-${line}\n+x\n*** End Patch`
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toBe('context mismatch');
  }

  const blocked = await call('apply_patch', 'chat-1', {
    patch: '*** Begin Patch\n*** Update File: /proj/src/app.ts\n@@\n-d\n+x\n*** End Patch'
  });
  expect(blocked.isError).toBe(true);
  expect(blocked.content[0]!.text).toContain('MUTATION_RECOVERY_REQUIRED');
  expect(ran.calls.filter(entry => entry.name === 'apply_patch')).toHaveLength(3);

  // Reading the target file clears the mutation-recovery block.
  expect((await call('read', 'chat-1', { paths: ['/proj/src/app.ts:1-40'] })).isError).not.toBe(true);
  failPatch = false;
  const applied = await call('apply_patch', 'chat-1', {
    patch: '*** Begin Patch\n*** Update File: /proj/src/app.ts\n@@\n-d\n+x\n*** End Patch'
  });
  expect(applied.isError).not.toBe(true);
});

it('tracks providerSessionKey callers, keeps active callers via LRU, and counts shell-intercepted patches', async () => {
  const { checkRepeatBlock, recordRepeatOutcome, repeatCallerKey } = await import('../src/main/mcp/repeat-guard.js');

  const pskKey = repeatCallerKey({ providerSessionKey: 'psk-desktop-1' });
  expect(pskKey).toBe('psk:psk-desktop-1');

  for (const line of ['l1', 'l2', 'l3']) {
    recordRepeatOutcome(pskKey, 'core', 'exec_command', {
      cmd: `apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: /proj/src/index.ts\n@@\n-${line}\n+ok\n*** End Patch\nPATCH`
    }, 'failed');
  }

  // Keep pskKey hot across >512 other callers via LRU refresh in checkRepeatBlock.
  for (let i = 0; i < 600; i++) {
    if (i === 300) {
      const checkMid = checkRepeatBlock(pskKey, 'core', 'read', { paths: ['/proj/other.ts'] });
      expect(checkMid.blocked).toBe(false);
    }
    recordRepeatOutcome(`chat:other-${i}`, 'core', 'exec_command', { cmd: `echo ${i}` }, 'failed');
  }

  const verdict = checkRepeatBlock(pskKey, 'core', 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /proj/src/index.ts\n@@\n-l4\n+ok\n*** End Patch'
  });
  expect(verdict.blocked).toBe(true);
  if (verdict.blocked) expect(verdict.kind).toBe('patch_streak');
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

  recordRepeatOutcome('psk:psk-late', 'core', 'read', { paths: ['/x'] }, 'failed');
  recordRepeatOutcome('psk:psk-late', 'core', 'read', { paths: ['/x'] }, 'failed');
  promoteRepeatCallerKey('psk:psk-late', 'chat:late-1');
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
  const fsp = await import('node:fs/promises');
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const { initConfigPath, saveConfig } = await import('../src/main/config.js');
  const { initSessionStore, resetSessionStoreForTests, unsetSessionRootForTests } = await import('../src/main/session/store.js');
  const { initDurableStore, resetDurableForTests } = await import('../src/main/durable.js');
  const { startMcpServer } = await import('../src/main/mcp/server.js');
  const { validateNewRoot } = await import('../src/main/sandbox.js');

  const dir = await validateNewRoot(await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'cos-rg-int-')), []);
  await fsp.mkdir(nodePath.join(dir, 'a', 'src'), { recursive: true });
  await fsp.mkdir(nodePath.join(dir, 'b', 'src'), { recursive: true });
  await fsp.writeFile(nodePath.join(dir, 'a', 'src', 'app.ts'), 'export const v = 1;\n');
  await fsp.writeFile(nodePath.join(dir, 'b', 'src', 'app.ts'), 'export const v = 2;\n');
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  await saveConfig({ ...cfg, roots: [{ name: 'proj', path: dir }], readOnly: false });
  const endpoint = await startMcpServer(() => ({
    roots: [{ name: 'proj', path: dir }],
    caps: { ...cfg.capabilities, read: true, edit: true, create: true, command: true },
    readOnly: false,
    sessionTools: false,
    agentTools: false
  }));
  let seq = 1;
  const callTool = async (name: string, args: Record<string, unknown>, chat = 'req-rg-chat') => {
    const res = await fetch(endpoint.urls.core, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-request-id': chat
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: seq++, method: 'tools/call', params: { name, arguments: args } })
    });
    const text = await res.text();
    const dataLine = text.split(/\r?\n/).find(l => l.startsWith('data:'));
    return JSON.parse(dataLine ? dataLine.slice(5).trim() : text).result as { isError?: boolean; content?: Array<{ text?: string }> };
  };

  try {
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
  } finally {
    await endpoint.stop().catch(() => undefined);
    resetSessionStoreForTests();
    unsetSessionRootForTests();
    resetDurableForTests();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

it('preserves remote POSIX path case/backslashes and ignores recovery refusals through dispatch', async () => {
  const fsp = await import('node:fs/promises');
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const { canonicalRepeatTargetKey } = await import('../src/main/mcp/repeat-guard.js');
  const { initConfigPath, saveConfig } = await import('../src/main/config.js');
  const { initSessionStore, resetSessionStoreForTests, unsetSessionRootForTests } = await import('../src/main/session/store.js');
  const { initDurableStore, resetDurableForTests } = await import('../src/main/durable.js');
  const { startMcpServer } = await import('../src/main/mcp/server.js');
  const { validateNewRoot } = await import('../src/main/sandbox.js');

  expect(canonicalRepeatTargetKey('ssh:srv:22', '/srv/App.ts')).not.toBe(canonicalRepeatTargetKey('ssh:srv:22', '/srv/app.ts'));
  expect(canonicalRepeatTargetKey('ssh:srv:22', '/srv/a\\b')).not.toBe(canonicalRepeatTargetKey('ssh:srv:22', '/srv/a/b'));

  const dir = await validateNewRoot(await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'cos-rg-disp-')), []);
  await fsp.writeFile(nodePath.join(dir, 'a.ts'), 'export const a = 1;\n');
  await fsp.writeFile(nodePath.join(dir, 'b.ts'), 'export const b = 1;\n');
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  await saveConfig({ ...cfg, roots: [{ name: 'proj', path: dir }], readOnly: false });
  const endpoint = await startMcpServer(() => ({
    roots: [{ name: 'proj', path: dir }],
    caps: { ...cfg.capabilities, read: true, edit: true, create: true, command: true },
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
    expect(await fsp.readFile(nodePath.join(dir, 'b.ts'), 'utf8')).toBe('export const b = 2;\n');
  } finally {
    await endpoint.stop().catch(() => undefined);
    resetSessionStoreForTests();
    unsetSessionRootForTests();
    resetDurableForTests();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
