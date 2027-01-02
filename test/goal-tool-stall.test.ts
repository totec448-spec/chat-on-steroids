import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
const compact = vi.hoisted(() => vi.fn(async (_id: string, _focus?: string) => ({})));
vi.mock('../src/main/bridge.js', () => ({ compactSession: compact }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp' }, safeStorage: { isEncryptionAvailable: () => false }, Notification: class { static isSupported() { return false; } } }));
const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initSecretsPath } = await import('../src/main/secrets.js');
const { initDurableStore, resetDurableForTests } = await import('../src/main/durable.js');
const { appendEvent, createSession, initSessionStore, readEvents, resetSessionStoreForTests } = await import('../src/main/session/store.js');
const goal = await import('../src/main/goal.js');
const stall = await import('../src/main/tool-stall.js');
const { makeTempDir, removeTempDir } = await import('./helpers.js');
let directory: string;
beforeAll(async () => {
  directory = await makeTempDir('clf-goal-stall-');
  initConfigPath(directory); initSecretsPath(directory); initSessionStore(directory); initDurableStore(directory);
});
beforeEach(async () => {
  goal.resetGoalStateForTests(); stall.resetToolStallsForTests(); compact.mockClear();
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
    call: { callId: `c-${turn}`, tool: 'exec_command', attribution: 'request_id', requestId: `r-${turn}`, conversationId: 'chat-stalled', args: { text: '{}', chars: 2, truncated: false }, result: { text: 'ok', chars: 2, truncated: false }, ok: true, durationMs: 1, summary: { kind: 'run', title: 'Ran a command' } } } as never);
  await appendEvent(sessionId, { ...say, kind: 'assistant_message', messageId: `a-${turn}`, state: 'final', final: true, time: clock += 1000, message: { text, chars: text.length, truncated: false } });
  await appendEvent(sessionId, { ...say, kind: 'turn_end', outcome: 'completed', time: clock += 1000 });
  return turnId;
}
async function next(sessionId: string, turnId: string) {
  goal.startGoalDraft({ conversationId: 'chat-stalled', sessionId, turnId });
  await vi.waitFor(() => expect(['ready', 'no-reply', 'failed']).toContain(goal.goalViewFor('chat-stalled')?.stage), { timeout: 8000 });
  return goal.goalViewFor('chat-stalled')!;
}

it('nudges once, moves the work to a fresh chat, and keeps Goal on', async () => {
  const session = await createSession({ title: 'Stalled', conversationId: 'chat-stalled' });
  await goal.setGoalSwitchNow('chat-stalled', 'goal', true, true);
  const working = await next(session.id, await addTurn(session.id, true));
  expect(working.stage).toBe('ready'); expect(working.reply).not.toContain('exec_command');
  const nudged = await next(session.id, await addTurn(session.id, false));
  expect(nudged.stage).toBe('ready'); expect(nudged.reply.startsWith(stall.TOOL_NUDGE)).toBe(true); expect(compact).not.toHaveBeenCalled();
  const moved = await next(session.id, await addTurn(session.id, false));
  expect(moved.stage).toBe('no-reply'); expect(moved.reply).toBe('');
  expect(compact).toHaveBeenCalledExactlyOnceWith(session.id, stall.STALL_FOCUS);
  expect(goal.goalSwitchFor('chat-stalled').enabled).toBe(true);
  const notes = (await readEvents(session.id, { kinds: ['note'] })) as Array<{ message: { text: string } }>;
  expect(notes.map(note => note.message.text).join()).toContain('without using its tools');
});
it('tries two fresh chats, then slows down, and starts afresh once tools are used again', async () => {
  const session = await createSession({ title: 'Ladder', conversationId: 'chat-ladder' });
  clock = Date.now() - 1000;
  await addTurn(session.id, true); await addTurn(session.id, false);
  expect((await stall.nextStallStep(session.id)).step).toBe('nudge');
  await addTurn(session.id, false); expect((await stall.nextStallStep(session.id)).step).toBe('move');
  stall.noteStallMove(session.id, clock);
  for (const step of ['nudge', 'nudge', 'move']) { await addTurn(session.id, false); expect((await stall.nextStallStep(session.id)).step).toBe(step); }
  stall.noteStallMove(session.id, clock);
  for (const step of ['nudge', 'nudge', 'wait']) { await addTurn(session.id, false); expect((await stall.nextStallStep(session.id)).step).toBe(step); }
  await addTurn(session.id, true); expect((await stall.nextStallStep(session.id)).step).toBe('none');
  await addTurn(session.id, false); await addTurn(session.id, false);
  expect((await stall.nextStallStep(session.id)).step).toBe('move');
});
it('sends the message when the move cannot start', async () => {
  const session = await createSession({ title: 'No move', conversationId: 'chat-stalled' });
  await goal.setGoalSwitchNow('chat-stalled', 'goal', true, true);
  compact.mockRejectedValueOnce(new Error('compaction_focus_conflict'));
  await addTurn(session.id, true); await addTurn(session.id, false);
  const sent = await next(session.id, await addTurn(session.id, false));
  expect(sent.stage).toBe('ready'); expect(sent.reply).toContain(stall.TOOL_NUDGE.trim());
  expect(sent.reply.trimEnd()).toMatch(/omit both markers\.$/);
});
