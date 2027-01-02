import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ app: { getPath: () => '/tmp' }, safeStorage: { isEncryptionAvailable: () => false }, Notification: class { static isSupported() { return false; } } }));
const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initSecretsPath } = await import('../src/main/secrets.js');
const { initDurableStore, resetDurableForTests, flushDurable, writeDurableSoon } = await import('../src/main/durable.js');
const { appendEvent, createSession, initSessionStore, resetSessionStoreForTests } = await import('../src/main/session/store.js');
const goal = await import('../src/main/goal.js');
const helpers = await import('../src/main/max-helpers.js');
const { makeTempDir, removeTempDir } = await import('./helpers.js');
let directory: string;
beforeAll(async () => {
  directory = await makeTempDir('clf-max-helpers-');
  initConfigPath(directory); initSecretsPath(directory); initSessionStore(directory); initDurableStore(directory);
});
beforeEach(async () => {
  goal.resetGoalStateForTests(); helpers.resetMaxHelpersForTests();
  const base = defaultConfig();
  await saveConfig({ ...base, goal: { ...base.goal, enabled: true, backend: 'templates' }, multiAgent: { ...base.multiAgent, enabled: true, maxWorkers: 8 } });
});
afterAll(async () => { goal.resetGoalStateForTests(); resetSessionStoreForTests(); resetDurableForTests(); await removeTempDir(directory); });

let clock = Date.now() - 3_600_000, turn = 0;
async function addTurn(sessionId: string, tool: boolean): Promise<string> {
  const turnId = `turn-${++turn}`, text = `Step ${turn} is not finished.\n\n[[COS_GOAL:CONTINUE]]`;
  const say = { source: 'extension' as const, turnId };
  await appendEvent(sessionId, { source: 'extension', kind: 'user_message', time: clock += 1000, messageId: `u-${turn}`, message: { text: `Do step ${turn}`, chars: 12, truncated: false } });
  await appendEvent(sessionId, { ...say, kind: 'turn_start', time: clock += 1000 });
  if (tool) await appendEvent(sessionId, { source: 'mcp', kind: 'tool_call', turnId, time: clock += 1000,
    call: { callId: `c-${turn}`, tool: 'exec_command', attribution: 'request_id', requestId: `r-${turn}`, conversationId: 'chat-helpers', args: { text: '{}', chars: 2, truncated: false }, result: { text: 'ok', chars: 2, truncated: false }, ok: true, durationMs: 1, summary: { kind: 'run', title: 'Ran a command' } } } as never);
  await appendEvent(sessionId, { ...say, kind: 'assistant_message', messageId: `a-${turn}`, state: 'final', final: true, time: clock += 1000, message: { text, chars: text.length, truncated: false } });
  await appendEvent(sessionId, { ...say, kind: 'turn_end', outcome: 'completed', time: clock += 1000 });
  return turnId;
}
async function next(sessionId: string, turnId: string) {
  goal.startGoalDraft({ conversationId: 'chat-helpers', sessionId, turnId });
  await vi.waitFor(() => expect(['ready', 'no-reply', 'failed']).toContain(goal.goalViewFor('chat-helpers')?.stage), { timeout: 8000 });
  return goal.goalViewFor('chat-helpers')!;
}


it('remembers the switch across a restart, and starts empty from a missing, damaged or older state', async () => {
  await helpers.restoreMaxHelpers();
  expect(helpers.maxHelpersFor('session-one')).toBe(false);
  helpers.setMaxHelpers('session-one', true); helpers.setMaxHelpers('session-two', true); helpers.setMaxHelpers('session-two', false);
  await flushDurable(); helpers.resetMaxHelpersForTests();
  await helpers.restoreMaxHelpers();
  expect([helpers.maxHelpersFor('session-one'), helpers.maxHelpersFor('session-two')]).toEqual([true, false]);
  for (const damaged of [{ version: 1, sessions: 'x' }, { version: 2, sessions: ['session-one'] }, { version: 1, sessions: [7, '../escape', null] }]) {
    writeDurableSoon(helpers.MAX_HELPERS_STATE, damaged); await flushDurable(); await helpers.restoreMaxHelpers();
    expect(helpers.maxHelpersFor('session-one')).toBe(false); expect(helpers.maxHelpersFor('../escape')).toBe(false);
  }
});
it('asks for the configured number of helpers, and for none while sub-agents are off', async () => {
  expect(helpers.maxHelpersInstruction()).toContain('8 helpers working at the same time');
  const base = defaultConfig();
  await saveConfig({ ...base, multiAgent: { ...base.multiAgent, enabled: false } });
  expect(helpers.maxHelpersInstruction()).toBe('');
});
it('keeps the request on Goal’s own follow-ups while the switch is on, before the template marker', async () => {
  const session = await createSession({ title: 'Helpers', conversationId: 'chat-helpers' });
  await goal.setGoalSwitchNow('chat-helpers', 'goal', true, true);
  expect((await next(session.id, await addTurn(session.id, true))).reply).not.toContain('Max helpers is on');
  helpers.setMaxHelpers(session.id, true);
  const reply = (await next(session.id, await addTurn(session.id, true))).reply;
  expect(reply).toContain('8 helpers working at the same time'); expect(reply.trimEnd()).toMatch(/omit both markers\.$/);
});
