import { beforeEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({
  blocked: false, proved: null as string | null, provedAfterWait: null as string | null, waitMs: 0, logs: [] as string[]
}));
vi.mock('../src/main/logger.js', async original => ({
  ...await original<typeof import('../src/main/logger.js')>(),
  logInfo: (line: string) => { fixture.logs.push(line); },
  logWarn: (line: string) => { fixture.logs.push(line); }
}));
vi.mock('../src/main/session/recorder.js', async original => ({
  ...await original<typeof import('../src/main/session/recorder.js')>(),
  freshCallOrigin: () => fixture.proved,
  awaitFreshCallOrigin: async () => {
    if (fixture.waitMs > 0) await new Promise(resolve => setTimeout(resolve, fixture.waitMs));
    return fixture.provedAfterWait ?? fixture.proved;
  },
  recordToolCall: async () => null
}));
vi.mock('../src/main/session/store.js', async original => ({
  ...await original<typeof import('../src/main/session/store.js')>(), conversationAttachment: async () => 'current'
}));
vi.mock('../src/main/session/blocked-chats.js', () => ({
  BLOCKED_CHAT_REFUSAL: 'CHAT_BLOCKED', anyChatBlocked: () => fixture.blocked, isChatBlocked: () => false
}));
vi.mock('../src/main/session/input.js', () => ({ offerToolInput: async () => ({ messages: [], reminder: '' }), acknowledgeToolInput: async () => {}, TOOL_INPUT_HEADER: '' }));
vi.mock('../src/main/durable.js', async original => ({
  ...await original<typeof import('../src/main/durable.js')>(), writeDurableSnapshotSoon: () => {}
}));
import { dispatch, ok, resetToolClock } from '../src/main/mcp/kernel.js';
import { resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';

beforeEach(() => {
  resetToolClock(); resetCorrelationRegistryForTests();
  fixture.blocked = false; fixture.proved = null; fixture.provedAfterWait = null; fixture.waitMs = 0; fixture.logs = [];
});
const holdLines = () => fixture.logs.filter(line => line.startsWith('request attribution: held '));

it('says which condition held a call for page evidence and that none arrived', async () => {
  fixture.blocked = true; fixture.waitMs = 20;
  await dispatch('browser_tabs', {}, null, 'secret-request-id', 'desktop', async () => ok('done'));
  const lines = holdLines();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('held browser_tabs on desktop');
  expect(lines[0]).toContain('reason=chat_blocked');
  expect(lines[0]).toContain('no page evidence');
  expect(lines[0]).not.toContain('secret-request-id');
});

it('logs a proof that arrived during the hold, and nothing when the call needed no hold', async () => {
  fixture.blocked = true; fixture.waitMs = 20; fixture.provedAfterWait = 'chat-a';
  await dispatch('read', {}, null, 'request-a', 'core', async () => ok('done'));
  expect(holdLines()).toHaveLength(1);
  expect(holdLines()[0]).toContain('page proved the request');
  fixture.logs = []; fixture.blocked = false;
  await dispatch('read', {}, null, 'request-b', 'core', async () => ok('done'));
  expect(holdLines()).toHaveLength(0);
});
