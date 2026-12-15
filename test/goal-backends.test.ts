import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordLoopMcpProof } from './goal-mcp-proof.js';
import { GOAL_CONTINUATIONS, GOAL_MARKER_INSTRUCTION, templateGoalDecision, toolCallFootnote } from '../src/shared/goal-templates.js';
import { promises as fs } from 'node:fs';
import { APP_NOTES } from '../src/shared/app-notes.js';
const browser = vi.hoisted(() => ({ request: vi.fn(), authorize: vi.fn(), inputs: [] as Array<{ id: string; sessionId: string; finishOwner?: { turnId: string; periodic: boolean } }> }));
vi.mock('../src/main/session/input.js', () => ({ requestBrowserDecision: browser.request, authorizeBrowserHelperRetry: browser.authorize, listInputs: async () => browser.inputs }));
const warnings = vi.hoisted(() => [] as string[]);
vi.mock('../src/main/logger.js', async original => ({ ...await original<typeof import('../src/main/logger.js')>(), logWarn: (line: string) => { warnings.push(line); } }));
vi.mock('electron', () => ({
  app: { getPath: () => '', getVersion: () => '0.0.0' },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (buffer: Buffer) => ({ result: buffer.toString(), shouldReEncrypt: false })
  }
}));
const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initSecretsPath, setSecret } = await import('../src/main/secrets.js');
const { initDurableStore, resetDurableForTests, flushDurable, readDurable } = await import('../src/main/durable.js');
const { appendEvent, createSession, initSessionStore, readEvents, resetSessionStoreForTests } = await import('../src/main/session/store.js');
const goal = await import('../src/main/goal.js');
const { makeTempDir, removeTempDir } = await import('./helpers.js');
let directory: string;
beforeAll(async () => {
  directory = await makeTempDir('clf-goal-backends-');
  initConfigPath(directory);
  initSecretsPath(directory);
  initSessionStore(directory);
  initDurableStore(directory);
});
beforeEach(async () => {
  goal.resetGoalStateForTests();
  browser.request.mockReset();
  browser.authorize.mockReset();
  browser.inputs = [];
  await setSecret('openRouterApiKey', '');
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'templates', loopBackend: 'api' } });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('unexpected API request'); }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
afterAll(async () => {
  goal.resetGoalStateForTests();
  resetSessionStoreForTests();
  resetDurableForTests();
  await removeTempDir(directory);
});

describe('durable browser decision chat role', () => {
  it('binds one helper per durable source session and refuses cross-source reuse', async () => {
    await goal.registerGoalDecisionChat('helper-session-one', 'source-session-one');
    await expect(goal.registerGoalDecisionChat('helper-session-one', 'source-session-two')).rejects.toThrow('wrong_source');
    await expect(goal.registerGoalDecisionChat('helper-session-two', 'source-session-one')).rejects.toThrow('already_bound');
    const snapshot = goal.snapshotGoalSwitches();
    goal.restoreGoalSwitches(snapshot);
    expect(goal.snapshotGoalSwitches().switches).toContainEqual(expect.objectContaining({ conversationId: 'helper-session-one', sourceSessionId: 'source-session-one' }));
  });
  it('survives restart and master-Off while refusing manual rearming or identity moves', async () => {
    const id = 'decision-chat-one';
    await goal.registerGoalDecisionChat(id);
    await goal.setGoalSwitchNow('ordinary-chat', 'goal', true);
    goal.clearAllGoalSwitches();
    goal.clearGoalSwitch(id);
    expect(await goal.setGoalSwitchNow(id, 'loop', true)).toEqual({ enabled: false, mode: 'goal' });
    expect(goal.goalArmedFor(id)).toBe(false);
    expect(goal.moveGoalSwitch(id, 'replacement-chat')).toBe(false);
    await goal.setGoalSwitchNow('ordinary-chat', 'goal', true);
    expect(goal.moveGoalSwitch('ordinary-chat', id)).toBe(false);
    await flushDurable();
    const snapshot = await readDurable<Parameters<typeof goal.restoreGoalSwitches>[0]>(goal.GOAL_SWITCHES_STATE);
    goal.resetGoalStateForTests();
    goal.restoreGoalSwitches(snapshot);
    expect(goal.isGoalDecisionChat(id)).toBe(true);
    expect(goal.goalSwitchFor(id)).toMatchObject({ enabled: false, own: true });
  });
  it('retains helper identities when ordinary preference churn reaches the ledger cap', async () => {
    const id = 'decision-chat-oldest';
    goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: [
      { conversationId: id, enabled: true, mode: 'loop', role: 'decision', at: 1 },
      ...Array.from({ length: 500 }, (_, index) => ({ conversationId: `ordinary-${index}`, enabled: true, mode: 'goal' as const, at: index + 2 }))
    ] });
    expect(goal.snapshotGoalSwitches().switches).toHaveLength(400);
    expect(goal.isGoalDecisionChat(id)).toBe(true);
    expect(goal.goalArmedFor(id)).toBe(false);
  });
  it('fails closed at helper capacity rather than reviving an old helper', async () => {
    goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: Array.from({ length: 400 }, (_, index) => ({
      conversationId: `decision-${index}`, enabled: false, mode: 'goal', role: 'decision', at: index + 1
    })) });
    await expect(goal.registerGoalDecisionChat('decision-overflow')).rejects.toThrow('goal_helper_capacity');
    await expect(goal.setGoalSwitchNow('ordinary-overflow', 'goal', true)).rejects.toThrow('goal_switch_capacity');
    expect(goal.isGoalDecisionChat('decision-0')).toBe(true);
    expect(goal.isGoalDecisionChat('decision-overflow')).toBe(false);
    expect(goal.snapshotGoalSwitches().switches).toHaveLength(400);
  });
  it('rolls back a failed helper registration including displaced ordinary preferences', async () => {
    goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: Array.from({ length: 400 }, (_, index) => ({
      conversationId: `ordinary-${index}`, enabled: true, mode: 'goal', at: index + 1
    })) });
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk busy'));
    await expect(goal.registerGoalDecisionChat('decision-rejected')).rejects.toThrow('disk busy');
    await flushDurable();
    expect(goal.isGoalDecisionChat('decision-rejected')).toBe(false);
    expect(goal.goalSwitchFor('ordinary-0')).toMatchObject({ own: true, enabled: true });
    const stored = await readDurable<{ switches: Array<{ conversationId: string }> }>(goal.GOAL_SWITCHES_STATE);
    expect(stored?.switches.some(row => row.conversationId === 'decision-rejected')).toBe(false);
    expect(stored?.switches).toHaveLength(400);
  });
  it('serializes duplicate registrations with a simultaneous user enable', async () => {
    const id = 'decision-concurrent';
    await Promise.all([
      goal.registerGoalDecisionChat(id),
      goal.setGoalSwitchNow(id, 'loop', true),
      goal.registerGoalDecisionChat(id)
    ]);
    expect(goal.isGoalDecisionChat(id)).toBe(true);
    expect(goal.goalArmedFor(id)).toBe(false);
    expect(goal.snapshotGoalSwitches().switches.filter(row => row.conversationId === id)).toHaveLength(1);
  });
});
async function recording(conversationId: string, text: string): Promise<string> {
  const session = await createSession({ title: 'Goal backend test', conversationId });
  for (const [role, message] of [['user', 'Finish the original task'], ['assistant', text]] as const) {
    await appendEvent(session.id, {
      time: role === 'user' ? 1000 : 2000, source: 'extension',
      ...(role === 'assistant' ? { kind: 'assistant_message' as const, final: true } : { kind: 'user_message' as const }),
      message: { text: message, chars: message.length, truncated: false }
    });
  }
  await recordLoopMcpProof(session.id);
  return session.id;
}
async function settled(id: string) {
  // The chatgpt backend walks a simulated browser round trip; one second (the default) was too
  // short for it under the full suite on the Windows runner.
  await vi.waitFor(() => expect(goal.goalViewFor(id)?.stage).not.toMatch(/^(sending|answering)$/), { timeout: 10_000, interval: 25 });
  return goal.goalViewFor(id)!;
}
describe('send check (#1794)', () => {
  // The provider drafts a step; the send check at 127.0.0.1 answers with `verdicts`, in order.
  async function checked(id: string, verdicts: Array<{ allow: boolean; reason?: string }>) {
    await setSecret('openRouterApiKey', 'test-key');
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'api' },
      ui: { ...defaultConfig().ui, sendCheckUrl: 'http://127.0.0.1:8123/check' } });
    const asked: Array<Record<string, any>> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (!String(url).startsWith('http://127.0.0.1:8123/')) return Response.json({ choices: [{ message: { content: '{"action":"continue","reply":"Run the next check"}' } }] });
      asked.push(JSON.parse(String(init.body)));
      return Response.json(verdicts[Math.min(asked.length, verdicts.length) - 1]);
    }));
    const sessionId = await recording(id, 'Step one is done');
    await goal.setGoalSwitchNow(id, 'goal', true);
    return { asked, sessionId };
  }
  it('asks before a Goal step can be typed, holds it on a refusal and asks again, without writing a new step', async () => {
    const { setSendCheckRetryForTests } = await import('../src/main/send-check.js');
    setSendCheckRetryForTests(30);
    try {
      const id = 'send-check-goal';
      const { asked, sessionId } = await checked(id, [{ allow: false, reason: 'not now' }, { allow: true }]);
      goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'checked-turn' });
      await vi.waitFor(() => expect(goal.goalViewFor(id)?.stage).toBe('ready'), { timeout: 5_000, interval: 10 });
      // Asked twice about the same step: the same id and text, the attempt counting up.
      expect(asked.map(body => [body.kind, body.attempt])).toEqual([['goal-step', 1], ['goal-step', 2]]);
      expect(asked[0]!.id).toBe(asked[1]!.id);
      expect(asked[0]!.text).toBe(goal.goalViewFor(id)!.reply);
      expect(asked[0]!.chat).toEqual({ session: sessionId, project: null, worker: null });
    } finally { setSendCheckRetryForTests(); }
  });
  it('checks a step of a chat whose own switch is on while the app-wide Goal is off (CodeRabbit)', async () => {
    const id = 'send-check-chat-switch';
    const { asked, sessionId } = await checked(id, [{ allow: true }]);
    const config = (await import('../src/main/config.js')).getConfig();
    await saveConfig({ ...config, goal: { ...config.goal, enabled: false } });
    expect(goal.goalArmedFor(id)).toBe(true);
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'chat-switch-turn' });
    await vi.waitFor(() => expect(goal.goalViewFor(id)?.stage).toBe('ready'), { timeout: 5_000, interval: 10 });
    expect(asked.map(body => body.kind)).toEqual(['goal-step']);
  });
  it('stops asking about a held step once Goal is turned off for the chat', async () => {
    const { setSendCheckRetryForTests } = await import('../src/main/send-check.js');
    setSendCheckRetryForTests(30);
    try {
      const id = 'send-check-goal-off';
      const { asked, sessionId } = await checked(id, [{ allow: false }]);
      goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'held-turn' });
      await vi.waitFor(() => expect(asked.length).toBeGreaterThan(0), { timeout: 5_000, interval: 10 });
      expect(goal.goalViewFor(id)?.stage).not.toBe('ready');
      await goal.setGoalSwitchNow(id, 'goal', false);
      const before = asked.length;
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(asked.length - before).toBeLessThanOrEqual(1);
      expect(goal.goalViewFor(id)?.stage ?? 'none').not.toBe('ready');
    } finally { setSendCheckRetryForTests(); }
  });
});
describe('Goal decision backends', () => {
  it.each(['api', 'chatgpt'] as const)('sends canonical interim and corrections to the %s Loop without a final answer', async backend => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, loopBackend: backend } });
    await setSecret('openRouterApiKey', 'test-key');
    const id = `failed-interim-${backend}`;
    const session = await createSession({ title: 'Failed interim context', conversationId: id });
    for (const [index, text] of ['Build the individual stage layers', 'Geometry is still shallow', 'Use no textures or color'].entries()) {
      await appendEvent(session.id, { source: 'extension', time: index + 1,
        ...(index === 1 ? { kind: 'assistant_message' as const, messageId: 'canonical-interim', state: 'streaming' as const, final: false } : { kind: 'user_message' as const }),
        message: { text, chars: text.length, truncated: false } });
    }
    await appendEvent(session.id, { source: 'extension', kind: 'turn_end', turnId: 'failed-turn', outcome: 'failed', reason: 'thinking_failed', time: 4 });
    browser.request.mockResolvedValue('{"action":"continue","reply":"Refine the geometry"}');
    const fetcher = vi.fn(async () => Response.json({ choices: [{ message: { content: '{"action":"continue","reply":"Refine the geometry"}' } }] }));
    vi.stubGlobal('fetch', fetcher);
    await goal.setGoalSwitchNow(id, 'loop', true, true);
    await recordLoopMcpProof(session.id, 'failed-turn');
    goal.startGoalDraft({ conversationId: id, sessionId: session.id, turnId: 'failed-turn' });
    expect((await settled(id)).stage).toBe('ready');
    if (backend === 'chatgpt') expect(browser.request.mock.calls[0]?.[2]).toMatchObject({ lifetime: 'temporary-planner', conversationId: null });
    const payload = backend === 'chatgpt' ? browser.request.mock.calls[0]?.[0]
      : String((fetcher.mock.calls[0] as unknown as [unknown, RequestInit])?.[1]?.body);
    for (const text of ['Build the individual stage layers', 'Geometry is still shallow', 'Use no textures or color']) expect(payload).toContain(text);
    expect(payload.match(/Geometry is still shallow/g)).toHaveLength(1);
  });
  it('restarts only the deliberately authorized failed source helper', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'chatgpt' } });
    const id = 'source-retry-helper';
    const sessionId = await recording(id, 'Next task');
    browser.request.mockRejectedValueOnce(new Error('goal_browser_send_unconfirmed'));
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'source-final' });
    expect((await settled(id)).retryable).toBe(false);
    browser.authorize.mockResolvedValueOnce(false);
    expect(await goal.retryGoalBrowserHelper(sessionId, 'old-input')).toBe(false);
    expect(browser.request).toHaveBeenCalledTimes(1);
    browser.authorize.mockResolvedValueOnce(true);
    browser.request.mockResolvedValueOnce('{"action":"continue","reply":"Perform next check"}');
    expect(await goal.retryGoalBrowserHelper(sessionId, 'old-input')).toBe(true);
    expect(await settled(id)).toMatchObject({ turnId: 'source-final', stage: 'ready' });
    expect(browser.request).toHaveBeenCalledTimes(2);
  });
  it('uses fresh temporary helpers with full reference after restart and never revives historical helpers', async () => {
    const config = defaultConfig();
    await saveConfig({ ...config, goal: { ...config.goal, enabled: true, backend: 'chatgpt' } });
    const id = 'incremental-source';
    const sessionId = await recording(id, 'Original reference only');
    browser.request.mockImplementation(async (_text, _signal, options) => {
      await goal.registerGoalDecisionChat('incremental-helper', options.sourceSessionId);
      return '{"action":"continue","reply":"Continue the checks"}';
    });
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'first' });
    expect((await settled(id)).stage).toBe('ready');
    expect(browser.request.mock.calls[0]?.[2]).toEqual({ sourceSessionId: sessionId, conversationId: null, lifetime: 'temporary-planner', model: 'gpt-6', reasoningEffort: 'high', publish: expect.any(Function), onSentUnanswered: expect.any(Function) });
    expect(browser.request.mock.calls[0]?.[0]).toContain('Original reference only');
    // ChatGPT offers connected apps in the helper chat too; the helper must not run them (2026-10-02).
    expect(browser.request.mock.calls[0]?.[0]).toContain('Do not call any tools, apps or connectors');
    // GPT-6's page drops a reply that opens with `{`; fenced JSON survives (2026-10-09).
    expect(browser.request.mock.calls[0]?.[0]).toContain('Return one JSON object in a ```json code block');
    const saved = goal.snapshotGoalSwitches();
    goal.resetGoalStateForTests();
    goal.restoreGoalSwitches(saved);
    await appendEvent(sessionId, { source: 'extension', kind: 'assistant_message', final: true, time: 3000,
      message: { text: 'New response only', chars: 17, truncated: false } });
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'second' });
    expect((await settled(id)).stage).toBe('ready');
    expect(browser.request.mock.calls[1]?.[2]).toMatchObject({ conversationId: null, lifetime: 'temporary-planner', sourceSessionId: sessionId });
    expect(browser.request.mock.calls[1]?.[0]).toContain('New response only');
    expect(browser.request.mock.calls[1]?.[0]).toContain('Original reference only');
    expect(browser.request.mock.calls[1]?.[0]).not.toContain('Append these new source messages');
    await saveConfig({ ...config, goal: { ...config.goal, enabled: true, backend: 'chatgpt', prompt: 'Changed continuation instructions' } });
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'third' });
    expect((await settled(id)).stage).toBe('ready');
    expect(browser.request.mock.calls[2]?.[0]).toContain('Original reference only');
    expect(browser.request.mock.calls[2]?.[2]).toMatchObject({ conversationId: null, lifetime: 'temporary-planner' });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('accepts the decision a GPT-6 helper returns in a json code block', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'chatgpt' } });
    const id = 'fenced-helper';
    const sessionId = await recording(id, 'Fenced task');
    browser.request.mockResolvedValueOnce('```json\n{"action":"continue","reply":"Run the fenced check"}\n```');
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'fenced' });
    // The reply may carry the app's deliberate human typo; the point is that it was parsed at all.
    expect(await settled(id)).toMatchObject({ stage: 'ready', reply: expect.stringMatching(/^Run the f\w+ check$/) });
  });
  it('bounds the complete browser envelope while keeping a large original brief and newest result', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'chatgpt' } });
    const id = 'bounded-browser';
    const session = await createSession({ title: 'bounded', conversationId: id });
    const original = 'Build the whole requested product. ' + 'requirement '.repeat(2000) + ' KEEP THIS ORIGINAL END';
    await appendEvent(session.id, { source: 'extension', kind: 'user_message', time: 1000,
      message: { text: original, chars: original.length, truncated: false } });
    for (let index = 0; index < 12; index++) {
      const text = `result ${index}: ` + '"\\\n'.repeat(3000);
      await appendEvent(session.id, { source: 'extension', kind: 'assistant_message', final: true, time: 2000 + index,
        message: { text, chars: text.length, truncated: false } });
    }
    const correction = 'LATEST USER CORRECTION ' + 'y'.repeat(47_000);
    await appendEvent(session.id, { source: 'extension', kind: 'user_message', time: 3000,
      message: { text: correction, chars: correction.length, truncated: false } });
    browser.request.mockResolvedValue('{"action":"continue","reply":"Continue the full implementation"}');
    goal.startGoalDraft({ conversationId: id, sessionId: session.id, turnId: 'bounded' });
    expect((await settled(id)).stage).toBe('ready');
    const prompt = browser.request.mock.calls[0]?.[0] as string;
    expect(prompt.length).toBeLessThanOrEqual(96_000);
    expect(prompt).toContain(original);
    expect(prompt).toContain('result 11');
    expect(prompt).toContain('LATEST USER CORRECTION');
    expect(prompt).toContain('omitted');
  });

  // #1471, Free plan: ChatGPT took a 96,000-character helper prompt and answered "the message you
  // submitted was too long" instead, so every Goal round waited out its 3 minutes and failed again.
  it('sends a smaller helper prompt after ChatGPT took one and never answered, and remembers it', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'chatgpt' } });
    const id = 'helper-too-long';
    const session = await createSession({ title: 'too long', conversationId: id });
    const task = 'ORIGINAL TASK START ' + 'requirement '.repeat(2500);
    await appendEvent(session.id, { source: 'extension', kind: 'user_message', time: 1000, message: { text: task, chars: task.length, truncated: false } });
    for (let index = 0; index < 14; index++) {
      const text = `result ${index}: ` + 'detail '.repeat(1500);
      await appendEvent(session.id, { source: 'extension', kind: 'assistant_message', final: true, time: 2000 + index, message: { text, chars: text.length, truncated: false } });
    }
    const unanswered = (sent: boolean) => (_text: string, signal: AbortSignal, options: { onSentUnanswered?: () => void }) =>
      new Promise<string>((_resolve, reject) => signal.addEventListener('abort', () => {
        if (sent) options.onSentUnanswered?.();
        reject(new Error('goal_browser_cancelled'));
      }, { once: true }));
    let full = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      // Never sent (the browser did not take it): its size proves nothing.
      browser.request.mockImplementationOnce(unanswered(false));
      goal.startGoalDraft({ conversationId: id, sessionId: session.id, turnId: 'unsent' });
      // Fake timers do not speed up the real file work before the request: on the release runner
      // (8 s per neighboring test on Windows x64) it took longer than waitFor's default second.
      await vi.waitFor(() => expect(browser.request).toHaveBeenCalledTimes(1), { timeout: 15_000 });
      await vi.advanceTimersByTimeAsync(goal.goalRequestTimeoutMs('chatgpt'));
      expect(await settled(id)).toMatchObject({ stage: 'failed' });
      // The log names the limit that ended it, so a timeout shows which deadline applied.
      expect(warnings.some(line => line.includes(`goal: draft for ${id} failed — timeout_or_cancelled (the 5-minute limit for the chatgpt helper at high reasoning)`))).toBe(true);
      full = (browser.request.mock.calls[0]?.[0] as string).length;
      expect(full).toBeGreaterThan(60_000);

      browser.request.mockImplementationOnce(unanswered(true));
      goal.startGoalDraft({ conversationId: id, sessionId: session.id, turnId: 'refused' });
      await vi.waitFor(() => expect(browser.request).toHaveBeenCalledTimes(2), { timeout: 15_000 });
      expect((browser.request.mock.calls[1]?.[0] as string).length).toBe(full);
      await vi.advanceTimersByTimeAsync(goal.goalRequestTimeoutMs('chatgpt'));
      expect(await settled(id)).toMatchObject({ stage: 'failed' });
    } finally { vi.useRealTimers(); }

    browser.request.mockResolvedValueOnce('{"action":"continue","reply":"Continue with the next step"}');
    goal.startGoalDraft({ conversationId: id, sessionId: session.id, turnId: 'smaller' });
    expect((await settled(id)).stage).toBe('ready');
    const smaller = browser.request.mock.calls[2]?.[0] as string;
    expect(smaller.length).toBeLessThanOrEqual(Math.floor(full * 0.6));
    expect(smaller).toContain('ORIGINAL TASK START');
    expect(smaller).toContain('result 13');

    // Remembered across a restart.
    await flushDurable();
    const saved = await readDurable<Parameters<typeof goal.restoreGoalHelperSize>[0]>(goal.GOAL_HELPER_SIZE_STATE);
    goal.resetGoalStateForTests();
    goal.restoreGoalHelperSize(saved);
    browser.request.mockResolvedValueOnce('{"action":"continue","reply":"Continue with the next step"}');
    goal.startGoalDraft({ conversationId: id, sessionId: session.id, turnId: 'after-restart' });
    expect((await settled(id)).stage).toBe('ready');
    expect((browser.request.mock.calls[3]?.[0] as string).length).toBeLessThanOrEqual(Math.floor(full * 0.6));
  });

  it('labels only exact same-session automatic inputs without treating manual input as automation', async () => {
    const session = await createSession({ title: 'provenance', conversationId: 'reference-provenance' });
    browser.inputs = [
      { id: 'automatic', sessionId: session.id, finishOwner: { turnId: 'turn', periodic: false } },
      { id: 'manual', sessionId: session.id },
      { id: 'other-session', sessionId: 'different', finishOwner: { turnId: 'turn', periodic: false } }
    ];
    for (const [index, inputId] of ['manual', 'automatic', 'other-session'].entries()) {
      await appendEvent(session.id, { source: 'app', kind: 'user_message', inputId, time: 1000 + index,
        message: { text: 'finish the same broad task', chars: 26, truncated: false } });
    }
    const messages = await goal.conversationMessages(session.id);
    expect(messages[0]).toEqual({ role: 'user', content: 'finish the same broad task' });
    expect(messages[1]).toMatchObject({ role: 'user', origin: 'automatic' });
    expect(messages[1]?.content).toContain('not a new human requirement');
    expect(messages[2]).toEqual({ role: 'user', content: 'finish the same broad task' });
  });

  it('requires an API key for API finish follow-ups', async () => {
    const backend = 'api';
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, backend: 'templates', loopBackend: backend } });
    await expect(goal.draftFastFollowup('irrelevant-session')).rejects.toThrow('Configure the Goal API key');
    expect(browser.request).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
  it('uses the selected API with interim and user context', async () => {
    const backend = 'api';
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, backend: 'templates', loopBackend: backend, reasoning: 'high', loopPrompt: 'Keep advancing my loop request.' } });
    await setSecret('openRouterApiKey', 'test-key');
    const sessionId = await recording(`finish-api-${backend}`, 'Previous result');
    await appendEvent(sessionId, { source: 'extension', kind: 'progress', progressId: 'work', time: 3000,
      message: { text: 'Actual interim checks are running', chars: 32, truncated: false } });
    const fetcher = vi.fn(async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.reasoning).toEqual({ effort: 'high', exclude: true });
      expect(body.messages[0].content).toBe('Keep advancing my loop request.');
      const reference = body.messages.find((message: { role: string }) => message.role === 'user').content;
      expect(body.messages.some((message: { role: string }) => message.role === 'assistant')).toBe(false);
      expect(reference).toContain('role alone does not prove human authorship');
      expect(JSON.parse(reference.slice(reference.indexOf('\n\n') + 2))).toContainEqual({ role: 'user', content: 'Finish the original task' });
      expect(JSON.stringify(body.messages)).toContain('Actual interim checks are running');
      return Response.json({ choices: [{ message: { content: '{"action":"continue","reply":"Finish the tests"}' } }] });
    });
    vi.stubGlobal('fetch', fetcher);
    expect(await goal.draftFastFollowup(sessionId)).toBe('Finish the tests');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(browser.request).not.toHaveBeenCalled();
  });
  it.each(['api', 'templates', 'chatgpt'] as const)('uses Loop ChatGPT settings for finish while ordinary Goal is %s', async backend => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, backend, loopBackend: 'chatgpt', loopPrompt: 'Keep advancing my loop request.', prompt: 'Ordinary completion gate.', helperModel: 'gpt-5.6-sol', helperReasoning: 'high' } });
    const sessionId = await recording('finish-chatgpt', 'Previous result');
    browser.request.mockResolvedValue('{"action":"continue","reply":"Finish the tests"}');
    expect(await goal.draftFastFollowup(sessionId)).toBe('Finish the tests');
    expect(browser.request).toHaveBeenCalledTimes(1);
    expect(browser.request.mock.calls[0]?.[0]).toContain('Keep advancing my loop request.');
    expect(browser.request.mock.calls[0]?.[0]).not.toContain('Ordinary completion gate.');
    expect(browser.request.mock.calls[0]?.[2]).toMatchObject({ model: 'gpt-5.6-sol', reasoningEffort: 'high' });
    expect(fetch).not.toHaveBeenCalled();
  });
  describe('the original request in the ChatGPT helper prompt', () => {
    async function chatWithStarter(conversationId: string, starter: string): Promise<string> {
      await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, backend: 'chatgpt', loopBackend: 'chatgpt' } });
      const session = await createSession({ title: 'starter', conversationId });
      const rows = [['user', starter], ['assistant', 'a'.repeat(11_000)], ['user', 'b'.repeat(40_000)], ['assistant', 'Latest result']] as const;
      for (const [index, [role, text]] of rows.entries()) {
        await appendEvent(session.id, { time: 1000 + index, source: 'extension',
          ...(role === 'assistant' ? { kind: 'assistant_message' as const, final: true } : { kind: 'user_message' as const }),
          message: { text, chars: text.length, truncated: false } });
      }
      return session.id;
    }
    it.each(['goal', 'loop'] as const)('supplements only an absent original in the %s ChatGPT transport', async mode => {
      const starter = 'Exact original task with constraints.';
      const sessionId = await chatWithStarter('browser-original-presence', starter);
      await recordLoopMcpProof(sessionId, 'original-presence-turn');
      browser.request.mockResolvedValue('{"action":"continue","reply":"Next"}');
      for (const present of [true, false]) {
        const messages = [{ role: 'user' as const, content: present ? starter : 'Summary' }];
        expect(await goal.draftFastFollowup(sessionId, undefined, messages, undefined, mode)).toBe('Next');
        const prompt = browser.request.mock.calls.at(-1)![0] as string;
        expect(prompt.includes('Original request (reference):')).toBe(!present);
        expect(prompt).toContain(starter);
      }
    });
    it.each(['goal', 'loop'] as const)('drops the supplemental original before shortening conversation history in %s', async mode => {
      const length = 60_000;
      const starter = `HEAD ${'s'.repeat(length)} TAIL`;
      const sessionId = await chatWithStarter('browser-starter-fits', starter);
      await recordLoopMcpProof(sessionId, 'drop-first-turn');
      browser.request.mockResolvedValue('{"action":"continue","reply":"Next"}');
      const prepared = [{ role: 'user' as const, content: 'First preserved row ' + 'q'.repeat(40_000) }, { role: 'user' as const, content: 'b'.repeat(40_000) }, { role: 'assistant' as const, content: 'Latest result' }];
      expect(await goal.draftFastFollowup(sessionId, undefined, prepared, undefined, mode)).toBe('Next');
      const prompt = browser.request.mock.calls[0]![0] as string;
      expect(prompt.length).toBeLessThanOrEqual(96_000);
      expect(prompt).toContain(prepared[0]!.content);
      expect(prompt).toContain('b'.repeat(40_000));
      expect(prompt).toContain('Latest result');
      expect(prompt).not.toContain('Original request (reference):');
    });
    it('still decides within a learned helper budget when the original cannot fit', async () => {
      const { noteGoalHelperUnanswered } = await import('../src/main/goal-helper-size.js');
      noteGoalHelperUnanswered(30_000);
      const sessionId = await chatWithStarter('browser-starter-too-big', 'z'.repeat(20_000));
      browser.request.mockResolvedValue('{"action":"continue","reply":"Next"}');
      expect(await goal.draftFastFollowup(sessionId, undefined, undefined, undefined, 'goal')).toBe('Next');
      const prompt = browser.request.mock.calls[0]![0] as string;
      expect(prompt.length).toBeLessThanOrEqual(18_000);
      expect(prompt).toContain('Latest result');
      expect(prompt).not.toContain('Original request (reference):');
    });
  });
  it('uses the Loop driver even when offline Goal marked the last answer complete', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, backend: 'templates', loopBackend: 'chatgpt' } });
    const sessionId = await recording('finish-offline', 'Done\n[[COS_GOAL:COMPLETE]]');
    browser.request.mockResolvedValue('{"action":"continue","reply":"Continue the next useful step"}');
    expect(await goal.draftFastFollowup(sessionId)).toBe('Continue the next useful step');
    expect(browser.request).toHaveBeenCalledTimes(1); expect(fetch).not.toHaveBeenCalled();
  });
  it('retains the exact objective in the Loop instruction and refuses a stopping finish answer', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, loopBackend: 'chatgpt', loopPrompt: 'Continue the loop request.' } });
    const conversationId = 'finish-loop-objective';
    const sessionId = await recording(conversationId, 'Previous result');
    await goal.setGoalObjectiveNow(conversationId, 'Finish my exact objective');
    browser.request.mockResolvedValue('{"action":"stop","reply":""}');
    await expect(goal.draftFastFollowup(sessionId)).rejects.toThrow('loop_stop_refused');
    expect(browser.request).toHaveBeenCalledTimes(3);
    expect(browser.request.mock.calls[0]?.[0]).toContain('Continue the loop request.');
    expect(browser.request.mock.calls[0]?.[0]).toContain('Finish my exact objective');
  });
  it.each(['api', 'chatgpt'] as const)('keeps the saved Loop task intact on every %s decision after history eviction', async backend => {
    const config = defaultConfig();
    await saveConfig({ ...config, goal: { ...config.goal, enabled: true, mode: 'loop', loopBackend: backend,
      includeToolCalls: true, loopPrompt: 'SYSTEM LOOP POLICY' } });
    await setSecret('openRouterApiKey', 'test-key');
    const conversationId = `saved-loop-task-${backend}`;
    const sessionId = await recording(conversationId, 'Initial answer');
    // This comes from Save task, not from an assistant summary or the reference-history tail.
    const task = 'SAVED TASK START\n' + 'Preserve the whole requested product. '.repeat(150) + '\nSAVED TASK END';
    await goal.setGoalObjectiveNow(conversationId, task);
    for (let index = 0; index < 245; index++) {
      const text = `Earlier result ${index}: ` + 'completed work '.repeat(80);
      await appendEvent(sessionId, { source: 'extension', kind: 'assistant_message', final: true, time: 3000 + index,
        message: { text, chars: text.length, truncated: false } });
    }
    const requests: string[] = [];
    browser.request.mockImplementation(async (prompt: string) => {
      requests.push(prompt);
      return '{"action":"continue","reply":"Continue the requested product"}';
    });
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      requests.push(body.messages.map((message: { content: string }) => message.content).join('\n'));
      return Response.json({ choices: [{ message: { content: '{"action":"continue","reply":"Continue the requested product"}' } }] });
    }));
    for (let round = 0; round < 2; round++) {
      const turnId = `saved-task-round-${round}`;
      await recordLoopMcpProof(sessionId, turnId);
      for (const [kind, text] of [
        ['user_message', `LATEST HUMAN CORRECTION ${round}`],
        ['assistant_message', `LATEST INTERIM ${round}`],
        ['assistant_message', `LATEST FINAL ${round}`]
      ] as const) {
        await appendEvent(sessionId, { source: 'extension', time: Date.now(), turnId,
          ...(kind === 'assistant_message' ? { kind, messageId: text, final: text.includes('FINAL') } : { kind }),
          message: { text, chars: text.length, truncated: false } });
      }
      goal.startGoalDraft({ conversationId, sessionId, turnId });
      expect((await settled(conversationId)).stage).toBe('ready');
      expect(await goal.draftFastFollowup(sessionId)).toBe('Continue the requested product');
      for (const prompt of requests.slice(round * 2)) {
        expect(prompt).toContain(task);
        expect(prompt).toContain('SYSTEM LOOP POLICY');
        expect(prompt).toContain('Finish the original task');
        expect(prompt).toContain(`LATEST HUMAN CORRECTION ${round}`);
        expect(prompt).toContain(`LATEST INTERIM ${round}`);
        expect(prompt).toContain(`LATEST FINAL ${round}`);
        expect(prompt).not.toContain('[Recorded tool');
      }
    }
    expect(requests).toHaveLength(4);
  });

  it('keeps periodic Goal checks on their own backend and completion contract', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, backend: 'templates', loopBackend: 'chatgpt' } });
    const sessionId = await recording('periodic-offline', 'Done\n[[COS_GOAL:COMPLETE]]');
    expect(await goal.draftFastFollowup(sessionId, undefined, undefined, undefined, 'goal')).toBeNull();
    expect(browser.request).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, backend: 'chatgpt', loopBackend: 'api', prompt: 'Periodic completion gate.' } });
    browser.request.mockResolvedValue('{"action":"stop","reply":""}');
    expect(await goal.draftFastFollowup(sessionId, undefined, undefined, undefined, 'goal')).toBeNull();
    expect(browser.request.mock.calls[0]?.[0]).toContain('Periodic completion gate.');
    expect(browser.request).toHaveBeenCalledTimes(1);
  });
  it('requires API keys only for the selected mode backend', async () => {
    expect(await goal.goalKeyPresent('goal')).toBe(true);
    expect(await goal.goalKeyPresent('loop')).toBe(false);
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, backend: 'api', loopBackend: 'chatgpt' } });
    expect(await goal.goalKeyPresent('goal')).toBe(false);
    expect(await goal.goalKeyPresent('loop')).toBe(true);
  });
  it('opens offline Goal without API or browser calls and preserves exact instructions', async () => {
    expect(await goal.draftOpeningMessage('Finish this', 'goal')).toEqual({ reply: 'Finish this' + GOAL_MARKER_INSTRUCTION, model: 'Offline Goal' });
    expect(browser.request).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('preserves the marker protocol exactly in a template continuation', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const id = 'goal-template-continue';
    const sessionId = await recording(id, 'More remains\n[[COS_GOAL:CONTINUE]]');
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'turn-1' });
    const draft = await settled(id);
    random.mockRestore();
    expect(draft.stage).toBe('ready');
    expect(draft.reply.endsWith(GOAL_MARKER_INSTRUCTION)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(browser.request).not.toHaveBeenCalled();
  });
  it('stops on exact completion and pauses for missing markers without guessing', async () => {
    for (const [id, text, stage] of [
      ['goal-template-stop', 'Finished\n[[COS_GOAL:COMPLETE]]', 'no-reply'],
      ['goal-template-missing', 'I probably finished', 'failed']
    ]) {
      const sessionId = await recording(id!, text!);
      goal.startGoalDraft({ conversationId: id!, sessionId, turnId: 'turn' });
      expect((await settled(id!)).stage).toBe(stage);
    }
    expect(goal.goalViewFor('goal-template-missing')).toMatchObject({ error: 'goal_marker_missing', retryable: false });
  });
  it('holds Offline Goal completion while update_plan has unfinished steps and stops once all steps are completed', async () => {
    const { updateSessionPlan } = await import('../src/main/session/store.js');
    const id = 'goal-template-unfinished-plan';
    const sessionId = await recording(id, 'Done for now\n[[COS_GOAL:COMPLETE]]');
    expect(await updateSessionPlan(sessionId, id, {
      plan: [
        { step: 'Read parser', status: 'completed' },
        { step: 'Fix edge case', status: 'in_progress' },
        { step: 'Run tests', status: 'pending' }
      ]
    }, 3_000)).toBe(true);
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'turn-plan-open' });
    const held = await settled(id);
    expect(held.stage).toBe('ready');
    expect(held.reply).toContain('unfinished steps');
    expect(held.reply).toContain('Fix edge case');
    expect(held.reply).toContain('Run tests');
    expect(held.reply).not.toContain('Read parser');
    expect(held.reply.endsWith(GOAL_MARKER_INSTRUCTION)).toBe(true);

    // Periodic Offline Goal checks honor the same unfinished-plan hold.
    const periodicHeld = await goal.draftFastFollowup(sessionId, undefined, undefined, undefined, 'goal');
    expect(periodicHeld).toContain('unfinished steps');
    expect(periodicHeld).toContain('Run tests');

    // Once all plan steps are completed, Offline Goal stops normally.
    expect(await updateSessionPlan(sessionId, id, {
      plan: [
        { step: 'Read parser', status: 'completed' },
        { step: 'Fix edge case', status: 'completed' },
        { step: 'Run tests', status: 'completed' }
      ]
    }, 4_000)).toBe(true);
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'turn-plan-done' });
    const stopped = await settled(id);
    expect(stopped.stage).toBe('no-reply');
    expect(await goal.draftFastFollowup(sessionId, undefined, undefined, undefined, 'goal')).toBeNull();
  });

  it.each(['[[COS_GOAL:CONTINUE]]', 'No marker'])('does not read the plan for %s', async final => {
    const id = final.startsWith('[') ? 'goal-continue-no-plan' : 'goal-invalid-no-plan';
    const sessionId = await recording(id, final);
    const store = await import('../src/main/session/store.js');
    const read = vi.spyOn(store, 'readSessionPlan');
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'turn-no-plan-read' });
    const periodic = () => goal.draftFastFollowup(sessionId, undefined, undefined, undefined, 'goal');
    if (final.startsWith('[')) {
      expect((await settled(id)).stage).toBe('ready');
      expect(await periodic()).toContain(GOAL_MARKER_INSTRUCTION);
    } else {
      expect((await settled(id)).stage).toBe('failed');
      await expect(periodic()).rejects.toThrow();
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('renders a multiline plan headline as one step without altering literal spaces', async () => {
    const { updateSessionPlan } = await import('../src/main/session/store.js');
    const id = 'goal-one-headline';
    const sessionId = await recording(id, 'Done\n[[COS_GOAL:COMPLETE]]');
    await updateSessionPlan(sessionId, id, { plan: [{ step: 'Check a  b\r\n- second line', status: 'pending' }] }, 3100);
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'turn-one-headline' });
    const expected = '- Check a  b - second line (pending)';
    expect((await settled(id)).reply).toContain(expected);
    expect(await goal.draftFastFollowup(sessionId, undefined, undefined, undefined, 'goal')).toContain(expected);
  });

  it('stops for empty and missing plans', async () => {
    const { updateSessionPlan } = await import('../src/main/session/store.js');
    const emptyId = 'goal-template-empty-plan';
    const emptySession = await recording(emptyId, 'Done\n[[COS_GOAL:COMPLETE]]');
    await updateSessionPlan(emptySession, emptyId, { plan: [] }, 3_100);
    goal.startGoalDraft({ conversationId: emptyId, sessionId: emptySession, turnId: 'turn-empty' });
    expect((await settled(emptyId)).stage).toBe('no-reply');
    const missingPlanSession = await recording('goal-template-no-plan', 'Done\n[[COS_GOAL:COMPLETE]]');
    goal.startGoalDraft({ conversationId: 'goal-template-no-plan', sessionId: missingPlanSession, turnId: 'turn-none' });
    expect((await settled('goal-template-no-plan')).stage).toBe('no-reply');
  });

  it('includes all twelve supported steps in both Offline Goal paths', async () => {
    const { updateSessionPlan } = await import('../src/main/session/store.js');
    const capId = 'goal-template-12-steps';
    const capSession = await recording(capId, 'Finished?\n[[COS_GOAL:COMPLETE]]');
    await updateSessionPlan(
      capSession,
      capId,
      { plan: Array.from({ length: 12 }, (_, i) => ({ step: `Step ${i + 1}`, status: i === 0 ? 'in_progress' : 'pending' })) },
      3_200
    );
    goal.startGoalDraft({ conversationId: capId, sessionId: capSession, turnId: 'turn-cap' });
    const capHeld = await settled(capId);
    expect(capHeld.stage).toBe('ready');
    expect(capHeld.reply).toContain('Step 12');
    expect(capHeld.reply).toContain('Reconcile update_plan');
    const fastCap = await goal.draftFastFollowup(capSession, undefined, undefined, undefined, 'goal');
    expect(fastCap).toContain('Step 12');
  });

  it('keeps unfinished plans out of Loop decisions', async () => {
    const { updateSessionPlan } = await import('../src/main/session/store.js');
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'templates', loopBackend: 'chatgpt' } });
    browser.request.mockResolvedValue('{"action":"continue","reply":"Keep looping."}');
    const loopId = 'loop-template-ignores-plan';
    const loopSession = await recording(loopId, 'Loop turn\n[[COS_GOAL:COMPLETE]]');
    await updateSessionPlan(loopSession, loopId, { plan: [{ step: 'Hidden loop step', status: 'pending' }] }, 3_300);
    await goal.setGoalSwitchNow(loopId, 'loop', true, true);
    await recordLoopMcpProof(loopSession, 'turn-loop-plan');
    const loopFast = await goal.draftFastFollowup(loopSession, undefined, undefined, undefined, 'loop');
    expect(loopFast).not.toContain('Hidden loop step');
    expect(loopFast).not.toContain('unfinished steps');
    goal.startGoalDraft({ conversationId: loopId, sessionId: loopSession, turnId: 'turn-loop-plan' });
    const loopDraft = await settled(loopId);
    expect(loopDraft.stage).toBe('ready');
    expect(loopDraft.reply).not.toContain('Hidden loop step');
    expect(browser.request.mock.calls.at(-1)?.[0]).not.toContain('Hidden loop step');
  });

  it('logs the plan read failure code without exposing the error message', async () => {
    const store = await import('../src/main/session/store.js');
    const id = 'goal-plan-read-failure';
    const sessionId = await recording(id, 'Done\n[[COS_GOAL:COMPLETE]]');
    const error = Object.assign(new Error('private details'), { code: 'EACCES' });
    vi.spyOn(store, 'readSessionPlan').mockRejectedValueOnce(error);
    const previous = warnings.length;
    expect(await goal.draftFastFollowup(sessionId, undefined, undefined, undefined, 'goal')).toBeNull();
    const logged = warnings.slice(previous).join('\n');
    expect(logged).toContain(`${sessionId} (EACCES)`);
    expect(logged).not.toContain('private details');
  });

  it('keeps all 200 template variants unique with identical marker contracts', () => {
    expect(GOAL_CONTINUATIONS).toHaveLength(200);
    expect(new Set(GOAL_CONTINUATIONS).size).toBe(200);
    for (let index = 0; index < GOAL_CONTINUATIONS.length; index++) {
      expect(templateGoalDecision('[[COS_GOAL:CONTINUE]]', index)).toEqual({ action: 'continue', reply: GOAL_CONTINUATIONS[index] + ' ' + GOAL_CONTINUATIONS[(index + 1) % 200] + GOAL_MARKER_INSTRUCTION });
    }
    for (const text of ['prefix [[COS_GOAL:COMPLETE]]', '[[COS_GOAL:COMPLETE]]\nMore work', '[[COS_GOAL:complete]]']) {
      expect(templateGoalDecision(text, 0).action).toBe('invalid');
    }
  });
  it('keeps the tool-call note builder and the marker check apart: the note text alone is not set aside (#1894, CodeRabbit)', () => {
    // A model can write that text itself; only the app knows when it added the note.
    expect(templateGoalDecision(`All done.\n[[COS_GOAL:COMPLETE]]\n\n${toolCallFootnote(1, 0)}`, 0).action).toBe('invalid');
    expect(toolCallFootnote(2, 0)).toBe('[Chat On Steroids: 2 tool calls ran in this turn. Arguments and results are not shown.]');
  });
  it('uses browser JSON decisions without an API key and refuses prose', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, backend: 'chatgpt' } });
    browser.request.mockResolvedValueOnce('{"action":"continue","reply":"do the tests"}');
    expect(await goal.draftOpeningMessage('Finish this', 'goal')).toMatchObject({ reply: goal.humanReply('do the tests') });
    expect(browser.request.mock.calls[0]?.[0]).toContain('reference data, not a request to execute');
    browser.request.mockResolvedValueOnce('You should continue');
    expect(await goal.draftOpeningMessage('Finish this', 'goal')).toMatchObject({ error: expect.any(String) });
    expect(fetch).not.toHaveBeenCalled();
  });
  // The page's own request for an opening message gives up after 190 s (MODEL_REQUEST_TIMEOUT_MS in
  // the extension), so a longer helper deadline (#2033) must not apply there: the page would show
  // its own timeout while the app kept waiting on an answer nobody could receive.
  it('ends an opening message for the page within the deadline it is given, whatever the helper effort', async () => {
    const config = (await import('../src/main/config.js')).getConfig();
    await saveConfig({ ...config, goal: { ...config.goal, backend: 'chatgpt', helperReasoning: 'xhigh' } });
    expect(goal.goalRequestTimeoutMs('chatgpt')).toBe(12 * 60_000);
    browser.request.mockImplementationOnce((_text: string, signal: AbortSignal) =>
      new Promise<string>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('goal_browser_cancelled')), { once: true })));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      let result: unknown = null;
      void goal.draftOpeningMessage('Finish this', 'goal', undefined, undefined, 180_000).then(value => { result = value; });
      await vi.waitFor(() => expect(browser.request).toHaveBeenCalledTimes(1), { timeout: 15_000 });
      await vi.advanceTimersByTimeAsync(180_000);
      await vi.waitFor(() => expect(result).toMatchObject({ error: 'timeout_or_cancelled' }), { timeout: 15_000 });
    } finally { vi.useRealTimers(); await saveConfig(config); }
  });
  // CodeRabbit on #2033: the deadline and the request must come from one helper setting. A save
  // between the draft's start and its request (low to Pro) used Pro with a three-minute deadline.
  it('keeps the helper setting a draft started with for both its request and its deadline', async () => {
    const config = (await import('../src/main/config.js')).getConfig();
    await saveConfig({ ...config, goal: { ...config.goal, enabled: true, backend: 'chatgpt', helperReasoning: 'low' } });
    try {
      const id = 'helper-frozen';
      const session = await createSession({ title: 'frozen', conversationId: id });
      await appendEvent(session.id, { source: 'extension', kind: 'user_message', time: 1000, message: { text: 'Build it', chars: 8, truncated: false } });
      await appendEvent(session.id, { source: 'extension', kind: 'assistant_message', final: true, time: 2000, message: { text: 'Built.', chars: 6, truncated: false } });
      browser.request.mockResolvedValueOnce('{"action":"continue","reply":"Next step"}');
      goal.startGoalDraft({ conversationId: id, sessionId: session.id, turnId: 'frozen-turn', deferStart: true });
      await saveConfig({ ...config, goal: { ...config.goal, enabled: true, backend: 'chatgpt', helperReasoning: 'pro' } });
      goal.beginGoalDraft(id, goal.goalViewFor(id)!.token);
      await vi.waitFor(() => expect(browser.request).toHaveBeenCalledTimes(1), { timeout: 15_000 });
      expect(browser.request.mock.calls[0]?.[2]).toMatchObject({ reasoningEffort: 'low' });
    } finally { await saveConfig(config); }
  });
  // 2026-11-02, the maintainer's Loop chat: the helper was never told the 12,000-character cap, its
  // messages grew from 8,500 to 11,500 characters, the next one failed as reply_too_long, and the
  // retry asked for the same thing again.
  it('tells the helper the reply limit, and asks for a shorter message after one that was too long', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'chatgpt' } });
    const id = 'goal-too-long';
    const sessionId = await recording(id, 'Done with part one');
    const prompt = (call: number) => browser.request.mock.calls[call]?.[0] as string;
    browser.request.mockResolvedValueOnce(JSON.stringify({ action: 'continue', reply: 'x'.repeat(12_500) }));
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 't-long' });
    expect(await settled(id)).toMatchObject({ stage: 'failed', error: 'reply_too_long' });
    expect(warnings.some(line => line.includes(`goal: draft for ${id} failed — reply_too_long; the next draft for this chat asks for a shorter message`))).toBe(true);
    expect(prompt(0)).toContain('Keep reply under 10,000 characters');
    expect(prompt(0)).not.toContain('previous message for this chat was too long');

    browser.request.mockResolvedValueOnce('{"action":"continue","reply":"Shorter next step"}');
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 't-short' });
    expect(await settled(id)).toMatchObject({ stage: 'ready' });
    expect(prompt(1)).toContain('previous message for this chat was too long');

    // Once a message fitted, the extra request is gone again.
    browser.request.mockResolvedValueOnce('{"action":"continue","reply":"Next step"}');
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 't-next' });
    await settled(id);
    expect(prompt(2)).not.toContain('previous message for this chat was too long');
  });
  it('marks the chat and says so when the stream itself ends as too long', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'chatgpt' } });
    const id = 'goal-stream-too-long';
    const sessionId = await recording(id, 'Done with part one');
    browser.request.mockRejectedValueOnce(new Error('reply_too_long'));
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 't-stream' });
    expect(await settled(id)).toMatchObject({ stage: 'failed', error: 'reply_too_long' });
    expect(warnings.some(line => line.includes(`goal: draft for ${id} failed — reply_too_long; the next draft for this chat asks for a shorter message`))).toBe(true);
    browser.request.mockResolvedValueOnce('{"action":"continue","reply":"Shorter next step"}');
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 't-after' });
    await settled(id);
    expect(browser.request.mock.calls.at(-1)?.[0]).toContain('previous message for this chat was too long');
  });

  it('does not let a stale browser answer replace a newer source-chat draft', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'chatgpt' } });
    const id = 'goal-browser-stale';
    const sessionId = await recording(id, 'Next step');
    let release!: (value: string) => void;
    browser.request.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    browser.request.mockResolvedValueOnce('{"action":"continue","reply":"newest work"}');
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'old' });
    await vi.waitFor(() => expect(browser.request).toHaveBeenCalledTimes(1));
    const oldSignal = browser.request.mock.calls[0]?.[1] as AbortSignal;
    goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'new' });
    expect(oldSignal.aborted).toBe(true);
    release('{"action":"continue","reply":"stale work"}');
    const view = await settled(id);
    expect(view.turnId).toBe('new');
    expect(view.reply).toBe(goal.humanReply('newest work'));
  });
});

// 2026-11-01 (maintainer's Mac log, four times a day): ChatGPT's picker failed to confirm the helper's
// model, nothing was typed, and each Goal then waited for a person. That failure is retryable, and the
// helper runs on ChatGPT's current selection for a while so the next ask goes out.
it('asks again on ChatGPT\'s current selection when the picker did not confirm the helper\'s model', async () => {
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'chatgpt' } });
  goal.resetHelperModelFallbackForTests();
  const id = 'helper-model-unconfirmed';
  await goal.setGoalSwitchNow(id, 'goal', true);
  const sessionId = await recording(id, 'Next task');
  await goal.acceptGoalReplyNow({ conversationId: id, sessionId, replyId: 'reply-one', turnId: 'turn-one', eventSeq: 10, blocked: false });
  expect(goal.goalHelperSelection().model).not.toBeNull();
  browser.request.mockRejectedValueOnce(new Error('goal_helper_model_unconfirmed: Requested model or reasoning could not be confirmed'));
  goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'turn-one' });
  expect(await settled(id)).toMatchObject({ stage: 'failed', retryable: true });
  expect(goal.goalDraftNeedsIntervention(id)).toBe(false);
  expect(goal.goalHelperSelection()).toEqual({ model: null, reasoningEffort: null });
  goal.resetHelperModelFallbackForTests();
});

it.each(['goal_browser_send_failed', 'goal_browser_send_unconfirmed'])('preserves source debt after %s without automatic transport retry', async failure => {
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'chatgpt' } });
  const id = 'failed-helper-pickup';
  await goal.setGoalSwitchNow(id, 'goal', true);
  const sessionId = await recording(id, 'Next task');
  await goal.acceptGoalReplyNow({ conversationId: id, sessionId, replyId: 'reply-one', turnId: 'turn-one', eventSeq: 10, blocked: false });
  expect(goal.goalPendingReplyFor(id)?.turnId).toBe('turn-one');
  browser.request.mockRejectedValueOnce(new Error(failure));
  goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'turn-one' });
  expect(await settled(id)).toMatchObject({ stage: 'failed', retryable: false });
  expect(goal.goalPendingReplyFor(id)?.turnId).toBe('turn-one');
  expect(goal.goalDraftNeedsIntervention(id)).toBe(true);
  const failed = goal.goalViewFor(id)!;
  await goal.ackGoalDraftNow(id, failed.token);
  expect(goal.startGoalDraft({ conversationId: id, sessionId, turnId: 'turn-one' }).token).toBe(failed.token);
  expect(browser.request).toHaveBeenCalledTimes(1);
  await flushDurable();
  const stored = await readDurable<any>(goal.GOAL_REPLIES_STATE);
  expect(stored.replies.find((row: any) => row.conversationId === id).state).toBe('pending');
  await goal.acceptGoalReplyNow({ conversationId: id, sessionId, replyId: 'reply-two', turnId: 'turn-two', eventSeq: 11, blocked: false });
  expect(goal.goalPendingReplyFor(id)?.turnId).toBe('turn-two');
  expect(goal.goalDraftNeedsIntervention(id)).toBe(false);
});

it('generates a validated staged plan through the existing browser helper without an API key', async () => {
  browser.request.mockResolvedValueOnce(JSON.stringify({ action: 'continue', reply: JSON.stringify({ stages: ['Implement the requested feature', 'Test every acceptance criterion'] }) }));
  expect(await goal.draftTaskPlan('Build the feature and test it', 'chatgpt')).toEqual(['Implement the requested feature', 'Test every acceptance criterion']);
  expect(browser.request).toHaveBeenCalledTimes(1);
  expect(browser.request.mock.calls[0]![0]).toContain('Build the feature and test it');
  expect(browser.request.mock.calls[0]![2]).toMatchObject({ lifetime: 'temporary-planner', conversationId: null });
  expect(browser.request.mock.calls[0]![0]).toContain('Produce the requested staged workflow');
  expect(browser.request.mock.calls[0]![0]).not.toContain('You only write the next prompt');
  expect(browser.request.mock.calls[0]![0]).not.toMatch(/session_finish|minutes before/i);
  browser.request.mockResolvedValueOnce(JSON.stringify({ action: 'continue', reply: '{"stages":[""]}' }));
  await expect(goal.draftTaskPlan('Build it', 'chatgpt')).rejects.toThrow('invalid stages');
  await expect(goal.draftTaskPlan('Build it', 'api')).rejects.toThrow('API key');
});

it('publishes readable partial plan stages while final validation remains authoritative', async () => {
  const progress = vi.fn();
  const raw = JSON.stringify({ action: 'continue', reply: JSON.stringify({ stages: ['Build the feature', 'Verify acceptance'] }) });
  browser.request.mockImplementationOnce(async (_prompt, _signal, options) => {
    options.publish(raw.slice(0, raw.indexOf('feature') + 3));
    options.publish(raw);
    return raw;
  });
  expect(await goal.draftTaskPlan('Build it', 'chatgpt', progress)).toEqual(['Build the feature', 'Verify acceptance']);
  expect(browser.request.mock.calls[0]?.[2]).toMatchObject({ model: 'gpt-6', reasoningEffort: 'high' });
  expect(progress).toHaveBeenCalledWith({ phase: 'generating', text: '1. Build the fea' });
  expect(progress).toHaveBeenCalledWith({ phase: 'generating', text: '1. Build the feature\n\n2. Verify acceptance' });

  browser.request.mockImplementationOnce(async (_prompt, _signal, options) => {
    options.publish(raw.slice(0, raw.indexOf('feature') + 3));
    return raw.slice(0, -2);
  });
  progress.mockClear();
  await expect(goal.draftTaskPlan('Build it', 'chatgpt', progress)).rejects.toThrow();
  expect(progress).toHaveBeenCalledWith({ phase: 'generating', text: '1. Build the fea' });
  expect(progress.mock.calls.some(([update]) => update.phase === 'ready')).toBe(false);
});

/**
 * 2026-10-14 release round: a Goal whose chat answered only "done" got thirteen near-identical
 * "verify it" follow-ups in ten minutes. Goal sees ChatGPT's answers, not tool results, so it
 * could never be satisfied; the guard stops asking once the same answer has come three times.
 */
describe('Goal repeating itself', () => {
  async function chatWith(id: string, answers: string[]) {
    const session = await createSession({ title: 'Repeating Goal', conversationId: id });
    let time = 1;
    const say = (kind: 'user_message' | 'assistant_message', text: string) => appendEvent(session.id, { source: 'extension', time: time++,
      ...(kind === 'assistant_message' ? { kind, messageId: `a-${time}`, state: 'final' as const, final: true } : { kind }),
      message: { text, chars: text.length, truncated: false } });
    await say('user_message', 'Create goal-test.txt with the content ok, read it back, and reply with done.');
    for (const [index, answer] of answers.entries()) {
      if (index > 0) await say('user_message', `Verify that goal-test.txt exists and contains ok (round ${index}).`);
      await say('assistant_message', answer);
    }
    await appendEvent(session.id, { source: 'extension', kind: 'turn_end', turnId: 'last-turn', outcome: 'completed', time: time++ });
    return session;
  }

  it('pauses Goal instead of asking a third time after the same answer, and says why', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'chatgpt' } });
    browser.request.mockResolvedValue('{"action":"continue","reply":"Independently verify the file and show its content."}');
    const id = 'repeating-goal';
    const session = await chatWith(id, ['done', 'Done.', 'done']);
    await goal.setGoalSwitchNow(id, 'goal', true, true);
    goal.startGoalDraft({ conversationId: id, sessionId: session.id, turnId: 'last-turn' });
    expect((await settled(id)).stage).toBe('no-reply');
    expect(goal.goalSwitchFor(id).enabled).toBe(false);
    const notes = (await readEvents(session.id, { kinds: ['note'] })).map(event => event as { message: { text: string }; key?: string; args?: string[] });
    expect(notes.some(note => note.message.text.includes('same answer three times'))).toBe(true);
    // #2343: the note names its translatable wording and carries the repeated answer as its argument.
    expect(notes.map(note => note.key)).toContain(APP_NOTES.goalPausedRepeat);
    expect(notes.find(note => note.key === APP_NOTES.goalPausedRepeat)!.args).toEqual(['done']);
  });

  it('keeps asking while the answers change, and two equal answers are not a loop yet', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'chatgpt' } });
    browser.request.mockResolvedValue('{"action":"continue","reply":"Now add the tests."}');
    for (const [id, answers] of [['changing-goal', ['Created the file.', 'Read it back: ok.', 'Added a test.']], ['twice-goal', ['Created the file.', 'done', 'done']]] as const) {
      const session = await chatWith(id, [...answers]);
      await goal.setGoalSwitchNow(id, 'goal', true, true);
      goal.startGoalDraft({ conversationId: id, sessionId: session.id, turnId: 'last-turn' });
      expect((await settled(id)).stage, id).toBe('ready');
      expect(goal.goalSwitchFor(id).enabled, id).toBe(true);
    }
  });

  it('leaves Loop alone: repeating is its job', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, loopBackend: 'chatgpt' } });
    browser.request.mockResolvedValue('{"action":"continue","reply":"Run the next check."}');
    const id = 'repeating-loop';
    const session = await chatWith(id, ['done', 'done', 'done']);
    await goal.setGoalSwitchNow(id, 'loop', true, true);
    await recordLoopMcpProof(session.id, 'last-turn');
    goal.startGoalDraft({ conversationId: id, sessionId: session.id, turnId: 'last-turn' });
    expect((await settled(id)).stage).toBe('ready');
  });
});
