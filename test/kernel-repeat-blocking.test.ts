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
