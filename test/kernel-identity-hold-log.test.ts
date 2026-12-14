import { afterEach, beforeEach, expect, it, vi } from 'vitest';
// Real recorder and correlation registry: the shared per-request deadline is part of what is tested.
// Both windows become 100 ms (the setting only ever shortens them), equal, so a second hold in the
// same call always finds the first one's deadline already spent.
vi.hoisted(() => { process.env.CLF_EVIDENCE_MS = '100'; });
const fixture = vi.hoisted(() => ({ blocked: false, info: [] as string[], warn: [] as string[] }));
vi.mock('../src/main/logger.js', async original => ({
  ...await original<typeof import('../src/main/logger.js')>(),
  logInfo: (line: string) => { fixture.info.push(line); },
  logWarn: (line: string) => { fixture.warn.push(line); }
}));
vi.mock('../src/main/config.js', async original => {
  const real = await original<typeof import('../src/main/config.js')>();
  return { ...real, getConfig: () => {
    const config = real.getConfig();
    return { ...config, multiAgent: { ...config.multiAgent, allowUnattributedCalls: false } };
  } };
});
vi.mock('../src/main/session/recorder.js', async original => ({
  ...await original<typeof import('../src/main/session/recorder.js')>(),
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
import { observeRequestCorrelation, resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';

// Date, performance and the timers move together, so the tests check the evidence deadline and
// not how busy the runner is. Nothing here waits on the wall clock.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  resetToolClock(); resetCorrelationRegistryForTests();
  fixture.blocked = false; fixture.info = []; fixture.warn = [];
});
afterEach(() => { vi.useRealTimers(); });
const isHold = (line: string) => line.startsWith('request attribution: held ');
const holds = () => [...fixture.info, ...fixture.warn].filter(isHold);
const prove = (requestId: string) => observeRequestCorrelation({
  requestId, conversationId: 'chat-a', sessionId: 'session-a', messageId: 'message', tool: '', observedAt: Date.now()
});
/** Reports whether a call has settled, without letting any time pass. */
function start(run: Promise<unknown>) {
  const state = { settled: false };
  void run.then(() => { state.settled = true; });
  return state;
}

it('warns once, with the reason and no ids, when no page evidence arrives during the hold', async () => {
  fixture.blocked = true;
  const call = dispatch('browser_tabs', {}, null, 'secret-request-id', 'desktop', async () => ok('done'));
  const state = start(call);
  await vi.advanceTimersByTimeAsync(99);
  expect(state.settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await call;
  expect(fixture.info.filter(isHold)).toHaveLength(0);
  const lines = fixture.warn.filter(isHold);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('held browser_tabs on desktop');
  expect(lines[0]).toContain('reason=chat_blocked');
  expect(lines[0]).toContain('no page evidence after 100ms');
  expect(lines[0]).not.toContain('secret-request-id');
});

it('logs a proof that arrives during the hold at info level, never as a warning', async () => {
  fixture.blocked = true;
  const call = dispatch('read', {}, null, 'request-a', 'core', async () => ok('done'));
  const state = start(call);
  await vi.advanceTimersByTimeAsync(30);
  expect(state.settled).toBe(false);
  prove('request-a');
  await call;
  expect(fixture.warn.filter(isHold)).toHaveLength(0);
  const lines = fixture.info.filter(isHold);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('page proved the request after 30ms');
});

it('does not hold or log when the page already proved the request', async () => {
  fixture.blocked = true; prove('request-a');
  const before = Date.now();
  const state = start(dispatch('read', {}, null, 'request-a', 'core', async () => ok('done')));
  await vi.advanceTimersByTimeAsync(0);
  expect(state.settled).toBe(true);
  expect(Date.now()).toBe(before);
  expect(holds()).toHaveLength(0);
});

it('does not hold or log when the call carries no request id', async () => {
  fixture.blocked = true;
  const before = Date.now();
  const state = start(dispatch('read', {}, null, null, 'core', async () => ok('done')));
  await vi.advanceTimersByTimeAsync(0);
  expect(state.settled).toBe(true);
  expect(Date.now()).toBe(before);
  expect(holds()).toHaveLength(0);
});

it('does not hold or log when nothing requires proof', async () => {
  const state = start(dispatch('read', {}, null, 'request-a', 'core', async () => ok('done')));
  await vi.advanceTimersByTimeAsync(0);
  expect(state.settled).toBe(true);
  expect(holds()).toHaveLength(0);
});

it('writes one line for a call whose later hold finds the shared deadline already spent', async () => {
  // exec waits for its exact chat first, then the blocked-chat hold runs on the same request id.
  fixture.blocked = true;
  const state = start(dispatch('exec', {}, null, 'request-a', 'core', async () => ok('done')));
  await vi.advanceTimersByTimeAsync(99);
  expect(state.settled).toBe(false);
  // One window in total: a second full hold would still be waiting here.
  await vi.advanceTimersByTimeAsync(1);
  expect(state.settled).toBe(true);
  const lines = holds();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('reason=exec_unattributed_off');
  expect(lines.some(line => line.includes('chat_blocked'))).toBe(false);
});
