import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { TaskRequestError } from '../src/main/task-request.js';

// Loaded CI runners (Windows especially) can take longer than waitFor's 1 s default to reach
// the asynchronous follow-up; the conditions themselves are unchanged.
const WAIT = { timeout: 10_000 };
const hooks = vi.hoisted(() => ({ caller: { sessionId: '', conversationId: '' }, startedAt: 2000, followup: vi.fn(), enqueue: vi.fn(), hasInput: true, delivered: [] as Array<{ id: string; sessionId: string; text: string; state: string }>, inputListeners: new Set<() => void>(), suppressSessionChanges: false }));
vi.mock('../src/main/session/input.js', () => ({
  hasEligibleToolInput: async () => hooks.hasInput,
  finishNeedsBrowserInput: async () => false,
  listInputs: async () => hooks.delivered,
  enqueueInput: hooks.enqueue,
  onInputChange: (listener: () => void) => { hooks.inputListeners.add(listener); return () => hooks.inputListeners.delete(listener); }
}));
vi.mock('../src/main/session/recorder.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/main/session/recorder.js')>();
  return {
    ...actual,
    onSessionChange: (listener: Parameters<typeof actual.onSessionChange>[0]) =>
      actual.onSessionChange((...args) => { if (!hooks.suppressSessionChanges) listener(...args); })
  };
});
vi.mock('../src/main/goal.js', async importOriginal => ({ ...await importOriginal<object>(), draftFastFollowup: hooks.followup }));
vi.mock('../src/main/mcp/call-context.js', async (importOriginal) => ({
  ...await importOriginal<object>(), currentCall: () => ({ caller: { ...hooks.caller }, startedAt: hooks.startedAt })
}));
const { defaultConfig, getConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initSessionStore, createSession, getSession, rebindSession, appendEvent, readRecentEvents, flushSessions, resetSessionStoreForTests, observeSessionModel } = await import('../src/main/session/store.js');
const { resetRecorderForTests } = await import('../src/main/session/recorder.js');
const { announceSessionFinish: announceTransport, sessionFinishDeadline, settleSessionFinishForTests, requestSessionFinishGoal, sessionFinishWaiting, setFinishNotifier, releaseSessionFinish, sessionFinishHeld, getSessionFinishDraft } = await import('../src/main/session/finish.js');
const { setGoalSwitchNow, automaticFinishEnabled, snapshotGoalSwitches, restoreGoalSwitches, registerGoalDecisionChat, goalOutcomeFor, setGoalObjective } = await import('../src/main/goal.js');
const { resetAgentsForTests, spawn, bindConversation, finishAgent, waitingForSubAgents } = await import('../src/main/agents.js');
const { makeTempDir, removeTempDir } = await import('./helpers.js');
async function announceSessionFinish(sessionId: string, summary: string, deadline?: number): Promise<string> {
  const result = await announceTransport(sessionId, summary, deadline);
  await settleSessionFinishForTests();
  return result;
}
let directory: string;
let sessionId: string;
const notify = vi.fn();
const configureUnverifiedHelperStop = async (setting: boolean | undefined) => {
  await saveConfig({
    ...defaultConfig(),
    ui: { ...defaultConfig().ui, finishTool: true, finishAction: 'goal', ...(setting === undefined ? {} : { finishHoldOnStop: setting }) },
    goal: { ...defaultConfig().goal, enabled: true, includeToolCalls: true }
  });
  hooks.hasInput = false;
  hooks.followup.mockResolvedValueOnce(null);
  await setGoalSwitchNow(hooks.caller.conversationId, 'goal', true);
};
beforeAll(async () => {
  directory = await makeTempDir('clf-session-finish-');
  initConfigPath(directory); initSessionStore(directory);
});
beforeEach(async () => {
  hooks.hasInput = true; hooks.delivered = []; hooks.suppressSessionChanges = false;
  hooks.followup.mockReset().mockResolvedValue('Check the remaining requirement');
  hooks.enqueue.mockReset().mockImplementation(async (input, owner) => ({ ...input, finishOwner: owner, state: 'queued' }));
  notify.mockReset(); setFinishNotifier(notify);
  await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, finishTool: true, finishAction: 'goal' },
    goal: { ...defaultConfig().goal, enabled: true, includeToolCalls: true } });
  const conversationId = randomUUID();
  const session = await createSession({ conversationId, title: 'Finish test' });
  sessionId = session.id;
  hooks.caller = { sessionId, conversationId }; hooks.startedAt = 2000;
  await appendEvent(sessionId, { source: 'extension', kind: 'turn_start', turnId: 'turn-one', time: 1000 });
});
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks();
  // Switching clocks discards fake timers, but the recorder still owns its pending
  // notification handle. Clear that owner too or later End turn notifications never fire.
  resetRecorderForTests();
});
afterAll(async () => { setFinishNotifier(null); resetSessionStoreForTests(); await removeTempDir(directory); });
describe('session finish turn identity', () => {
  it.each(['goal', 'loop'] as const)('honours explicit chat %s Off over the global automatic finish default, including restore', async mode => {
    await setGoalSwitchNow(hooks.caller.conversationId, mode, true);
    await setGoalSwitchNow(hooks.caller.conversationId, mode, false);
    restoreGoalSwitches(snapshotGoalSwitches());
    const visibleDrafts: unknown[] = [];
    notify.mockImplementation(() => { visibleDrafts.push(getSessionFinishDraft(sessionId, 'turn-one')); });
    const result = await announceSessionFinish(sessionId, 'Wrapping up with automation off');
    await announceSessionFinish(sessionId, 'Still waiting for the user');
    expect(automaticFinishEnabled(hooks.caller.conversationId)).toBe(false);
    expect(result).not.toContain('Automatic Goal generation');
    expect(hooks.followup).not.toHaveBeenCalled();
    expect(hooks.enqueue).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(visibleDrafts).toEqual([null]);
  });
  it('does not let the global automatic finish default arm a decision helper', async () => {
    await registerGoalDecisionChat(hooks.caller.conversationId);
    expect(automaticFinishEnabled(hooks.caller.conversationId)).toBe(false);
    await announceSessionFinish(sessionId, 'Helper is not an executor');
    expect(hooks.followup).not.toHaveBeenCalled();
    expect(hooks.enqueue).not.toHaveBeenCalled();
  });
  it('aborts an in-flight finish decision only when its own chat switches Off, even if re-enabled before a late reply', async () => {
    let complete!: (text: string) => void;
    let signal!: AbortSignal;
    hooks.followup.mockImplementationOnce((_id, currentSignal) => {
      signal = currentSignal;
      return new Promise<string>(resolve => { complete = resolve; });
    });
    await announceTransport(sessionId, 'Wrapping up');
    await vi.waitFor(() => expect(complete).toBeTypeOf('function'), WAIT);
    try {
      expect(getSessionFinishDraft(sessionId, 'turn-one')?.stage).toBe('sending');
      expect(getSessionFinishDraft('another-session', 'turn-one')).toBeNull();
      await setGoalSwitchNow(randomUUID(), 'goal', false);
      expect(signal.aborted).toBe(false);
      await setGoalSwitchNow(hooks.caller.conversationId, 'goal', false);
      const abortedWhileOff = signal.aborted;
      await setGoalSwitchNow(hooks.caller.conversationId, 'goal', true);
      complete('A late reply from the revoked request');
      await settleSessionFinishForTests();
      expect(abortedWhileOff).toBe(true);
      expect(hooks.enqueue).not.toHaveBeenCalled();
      expect(getSessionFinishDraft(sessionId, 'turn-one')).toBeNull();
    } finally {
      complete('Release the test provider');
      await settleSessionFinishForTests();
    }
  });
  it('cancels a pending finish retry when its chat switches Off despite the global automatic default', async () => {
    let fail!: (error: Error) => void;
    hooks.followup.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    await announceTransport(sessionId, 'Wrapping up');
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'), WAIT);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fail(new TaskRequestError('http_503: busy', true));
      await vi.advanceTimersByTimeAsync(0);
      await setGoalSwitchNow(hooks.caller.conversationId, 'goal', false);
      await vi.advanceTimersByTimeAsync(15_000);
    } finally { vi.useRealTimers(); }
    await settleSessionFinishForTests();
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    expect(hooks.enqueue).not.toHaveBeenCalled();
    expect(getSessionFinishDraft(sessionId, 'turn-one')).toBeNull();
  });
  it('spends only the remaining ingress budget after late identity resolution', async () => {
    hooks.hasInput = false;
    let complete!: (text: string) => void;
    hooks.followup.mockImplementationOnce(() => new Promise<string>(resolve => { complete = resolve; }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const ingress = Date.now() - 24_000;
    let settled = false;
    const call = announceTransport(sessionId, 'Ready', sessionFinishDeadline(ingress)).then(value => { settled = true; return value; });
    try {
      await vi.waitFor(() => expect(hooks.followup).toHaveBeenCalledTimes(1), WAIT);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(true);
      expect(await call).toContain('HELD:');
    } finally {
      complete('Continue verification');
      await settleSessionFinishForTests();
      vi.useRealTimers();
    }
  });
  it('keeps one Goal operation through transient retries and queues its eventual result once', async () => {
    let fail!: (error: Error) => void;
    hooks.followup.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    await announceTransport(sessionId, 'Ready');
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'), WAIT);
    vi.useFakeTimers();
    fail(new TaskRequestError('rate_limited: busy', true));
    await vi.advanceTimersByTimeAsync(0);
    await announceTransport(sessionId, 'Still waiting');
    await vi.advanceTimersByTimeAsync(14999);
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    expect(hooks.enqueue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await settleSessionFinishForTests();
    expect(hooks.followup).toHaveBeenCalledTimes(2);
    expect(hooks.enqueue).toHaveBeenCalledTimes(1);
    expect(hooks.enqueue).toHaveBeenCalledWith(expect.objectContaining({ sessionId, mode: 'auto', text: 'Check the remaining requirement' }),
      { turnId: 'turn-one', periodic: false, mode: 'goal' });
    await announceSessionFinish(sessionId, 'Again');
    expect(hooks.followup).toHaveBeenCalledTimes(2);
  });
  it.each(['new input', 'turn release'])('cancels a pending Goal retry on %s', async reason => {
    let fail!: (error: Error) => void;
    hooks.followup.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    await announceTransport(sessionId, 'Ready');
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'), WAIT);
    vi.useFakeTimers();
    fail(new TaskRequestError('http_503: busy', true));
    await vi.advanceTimersByTimeAsync(0);
    if (reason === 'new input') {
      hooks.delivered.push({ id: 'new-user-work', sessionId, text: 'Changed instructions', state: 'sent' });
      for (const listener of hooks.inputListeners) listener();
    } else {
      hooks.suppressSessionChanges = true;
      try {
        await releaseSessionFinish(sessionId, 'turn-one');
        // Drain pure microtasks (zero fake-timer advance, session-change events suppressed) so only releaseListeners can cancel.
        for (let i = 0; i < 50 && hooks.inputListeners.size > 0; i += 1) await Promise.resolve();
        expect(hooks.inputListeners.size).toBe(0);
      } finally {
        hooks.suppressSessionChanges = false;
      }
    }
    vi.useRealTimers();
    await settleSessionFinishForTests();
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    expect(hooks.enqueue).not.toHaveBeenCalled();
    expect(hooks.inputListeners.size).toBe(0);
  });
  it.each(['goal', 'loop'] as const)('uses the selected Astra %s mode at finish and suppresses Notify', async mode => {
    await observeSessionModel(sessionId, hooks.caller.conversationId, 'gpt-6-pro', Date.now());
    await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, finishTool: true, finishAction: 'notify' } });
    const { setGoalSwitchNow } = await import('../src/main/goal.js');
    await setGoalSwitchNow(hooks.caller.conversationId, mode, true);
    await announceSessionFinish(sessionId, 'Wrapping up');
    expect(hooks.followup.mock.calls.map(call => call[4])).toEqual([mode]);
    expect(notify).not.toHaveBeenCalled();
    expect(hooks.enqueue).toHaveBeenCalledWith(expect.objectContaining({ mode: 'auto' }), { turnId: 'turn-one', periodic: false, mode });
  });
  it('releases the exact finish hold when Goal completes without fabricating a final or a queued instruction', async () => {
    hooks.hasInput = false;
    hooks.followup.mockResolvedValueOnce(null);
    await setGoalSwitchNow(hooks.caller.conversationId, 'goal', true);
    expect(await announceSessionFinish(sessionId, 'Requested work is complete')).toContain('RELEASED:');
    expect(hooks.followup).toHaveBeenCalledOnce();
    expect(hooks.enqueue).not.toHaveBeenCalled();
    expect((await getSession(sessionId))?.finishTurn?.released).toBe(true);
    expect((await getSession(sessionId))?.activeTurnId).toBe('turn-one');
    expect(await readRecentEvents(sessionId, 10, { kinds: ['turn_end'] })).toEqual([]);
    await announceSessionFinish(sessionId, 'Repeated finish');
    expect(hooks.followup).toHaveBeenCalledOnce();
  });
  it('keeps the finish hold and notifies when the Goal helper stops without checking the work', async () => {
    await configureUnverifiedHelperStop(true);
    expect(await announceSessionFinish(sessionId, 'Requested work is complete', Date.now() + 1500)).toContain('HELD:');
    expect(hooks.followup).toHaveBeenCalledOnce();
    expect(hooks.enqueue).not.toHaveBeenCalled();
    expect((await getSession(sessionId))?.finishTurn?.released).toBe(false);
    expect((await getSession(sessionId))?.activeTurnId).toBe('turn-one');
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(
      'Goal result needs review',
      'The Goal helper thinks the work is complete, but this has not been checked. Review the chat or send another instruction.',
      sessionId,
      'turn-one'
    );
    const events = await readRecentEvents(sessionId, 10);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'helper_stop_unverified' })]));
  });
  it.each([undefined, false])('still releases the finish hold on helper stop when finishHoldOnStop is %s (default unchanged)', async setting => {
    await configureUnverifiedHelperStop(setting);
    expect(await announceSessionFinish(sessionId, 'Requested work is complete', Date.now() + 1500)).toContain('RELEASED:');
    expect(hooks.followup).toHaveBeenCalledOnce();
    expect(hooks.enqueue).not.toHaveBeenCalled();
    expect((await getSession(sessionId))?.finishTurn?.released).toBe(true);
    expect(notify).not.toHaveBeenCalled();
    const events = await readRecentEvents(sessionId, 10);
    expect(events.some(event => 'reason' in event && event.reason === 'helper_stop_unverified')).toBe(false);
  });
  describe('the plan question count', () => {
    const closeout = () => ({ text: 'Before this is finished', commit: vi.fn(), accept: vi.fn(), release: vi.fn() });
    const withCloseout = (prepared: ReturnType<typeof closeout>) =>
      hooks.followup.mockReset().mockImplementationOnce(async (_id: unknown, _signal: unknown, _context: unknown, _publish: unknown, _mode: unknown, onCloseout?: (value: unknown) => void) => {
        onCloseout?.(prepared);
        return null;
      });

    it('ends the count when the stop is accepted and the hold is released', async () => {
      const prepared = closeout();
      await configureUnverifiedHelperStop(false);
      withCloseout(prepared);
      expect(await announceSessionFinish(sessionId, 'Requested work is complete', Date.now() + 1500)).toContain('RELEASED:');
      expect(prepared.accept).toHaveBeenCalledOnce();
      expect(prepared.commit).not.toHaveBeenCalled();
      expect(prepared.release).toHaveBeenCalled();
    });

    /** A finish that stays held until its deadline, on a fake clock: the deadline passes by advancing it, not by waiting. */
    const announceHeldUntilDeadline = async (): Promise<string> => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const call = announceTransport(sessionId, 'Requested work is complete', Date.now() + 1_500);
        await vi.waitFor(() => expect(hooks.followup).toHaveBeenCalledOnce(), WAIT);
        await vi.advanceTimersByTimeAsync(1_500);
        return await call;
      } finally {
        vi.useRealTimers();
        await settleSessionFinishForTests();
      }
    };

    it('keeps the count while the stop is held for review', async () => {
      const prepared = closeout();
      await configureUnverifiedHelperStop(true);
      withCloseout(prepared);
      expect(await announceHeldUntilDeadline()).toContain('HELD:');
      expect(prepared.accept).not.toHaveBeenCalled();
      expect(prepared.release).toHaveBeenCalled();
    });

    it('keeps the count when the release receipt cannot be saved', async () => {
      const prepared = closeout();
      await configureUnverifiedHelperStop(false);
      withCloseout(prepared);
      const recorder = await import('../src/main/session/recorder.js');
      const record = recorder.recordProgress;
      const progress = vi.spyOn(recorder, 'recordProgress').mockImplementation((...args) =>
        String(args[1]).startsWith('finish-release:') ? Promise.resolve(null) : record(...args));
      try {
        await announceHeldUntilDeadline();
        expect((await getSession(sessionId))?.finishTurn?.released).toBe(false);
        expect(prepared.accept).not.toHaveBeenCalled();
      } finally { progress.mockRestore(); }
    });
  });
  // #2387 (CodeRabbit on #2556): a helper that says only the user can act is not "no remaining work" and not "the goal is met".
  it.each([undefined, false, true])('tells the user what to do when the Goal helper needs their action (finishHoldOnStop %s)', async setting => {
    await configureUnverifiedHelperStop(setting);
    hooks.followup.mockReset().mockResolvedValueOnce({ userAction: 'Sign in to the dashboard' });
    await announceSessionFinish(sessionId, 'Needs the user', Date.now() + 1500);
    expect(hooks.followup).toHaveBeenCalledOnce();
    expect(hooks.enqueue).not.toHaveBeenCalled();
    // Nothing is held for a step that will not come, and no completion is claimed.
    expect((await getSession(sessionId))?.finishTurn?.released).toBe(true);
    const events = await readRecentEvents(sessionId, 20);
    expect(events.some(event => 'reason' in event && event.reason === 'helper_stop_unverified')).toBe(false);
    const text = JSON.stringify(events);
    expect(text).toContain('Sign in to the dashboard');
    expect(text).not.toContain('no remaining requested work');
    expect(text).not.toContain('the goal is met');
    // The window's Goal row reads the same outcome the page-driven path keeps.
    expect(goalOutcomeFor(hooks.caller.conversationId)).toMatchObject({ stage: 'no-reply', turnId: 'turn-one', userAction: 'Sign in to the dashboard' });
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith('Goal needs your action', 'Sign in to the dashboard', sessionId, 'turn-one');
  });
  // #2387 (CodeRabbit on #2556): objective B saved while objective A's hold release waits must not receive A's action.
  it('discards a needs-your-action result when the objective changes while the hold is being released', async () => {
    await configureUnverifiedHelperStop(undefined);
    setGoalObjective(hooks.caller.conversationId, 'Objective A');
    hooks.followup.mockReset().mockResolvedValueOnce({ userAction: 'Sign in for A' });
    const recorder = await import('../src/main/session/recorder.js');
    const record = recorder.recordProgress;
    const progress = vi.spyOn(recorder, 'recordProgress').mockImplementation((...args) => {
      if (String(args[1]).startsWith('finish-release:')) setGoalObjective(hooks.caller.conversationId, 'Objective B');
      return record(...args);
    });
    try {
      await announceSessionFinish(sessionId, 'Needs the user', Date.now() + 1500);
    } finally { progress.mockRestore(); }
    expect(hooks.followup).toHaveBeenCalledOnce();
    expect(goalOutcomeFor(hooks.caller.conversationId)).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    expect(JSON.stringify(await readRecentEvents(sessionId, 20))).not.toContain('Sign in for A');
  });
  // #2387 (CodeRabbit on #2556): the checked turn ending normally during the release is not a revoked decision.
  it('keeps a needs-your-action result when the checked turn completes while the hold is being released', async () => {
    await configureUnverifiedHelperStop(undefined);
    hooks.followup.mockReset().mockResolvedValueOnce({ userAction: 'Sign in for the turn' });
    const recorder = await import('../src/main/session/recorder.js');
    const record = recorder.recordProgress;
    const progress = vi.spyOn(recorder, 'recordProgress').mockImplementation(async (...args) => {
      const receipt = await record(...args);
      if (String(args[1]).startsWith('finish-release:')) await appendEvent(sessionId, { source: 'extension', kind: 'turn_end', turnId: 'turn-one', outcome: 'completed', time: 3000 });
      return receipt;
    });
    try {
      await announceSessionFinish(sessionId, 'Needs the user', Date.now() + 1500);
    } finally { progress.mockRestore(); }
    expect((await getSession(sessionId))?.activeTurnId).toBeNull();
    expect(goalOutcomeFor(hooks.caller.conversationId)).toMatchObject({ stage: 'no-reply', userAction: 'Sign in for the turn' });
    expect(notify).toHaveBeenCalledWith('Goal needs your action', 'Sign in for the turn', sessionId, 'turn-one');
  });
  // #2387 (CodeRabbit on #2556): the finish path ends the plan-question count for a needs_user stop too.
  it('ends the plan question count when a finish check accepts a needs_user stop', async () => {
    const { planCloseoutAsk, resetPlanCloseoutForTests } = await import('../src/main/goal-plan-closeout.js');
    const { updateSessionPlan } = await import('../src/main/session/store.js');
    resetPlanCloseoutForTests();
    const conversationId = hooks.caller.conversationId;
    expect(await updateSessionPlan(sessionId, conversationId, { plan: [{ step: 'Write the migration', status: 'in_progress' }] }, 1_500)).toBe(true);
    for (let index = 0; index < 2; index++) (await planCloseoutAsk(sessionId, conversationId, 'm')).commit();
    expect((await planCloseoutAsk(sessionId, conversationId, 'm')).text).toBeNull();
    await configureUnverifiedHelperStop(undefined);
    hooks.followup.mockReset().mockResolvedValueOnce({ userAction: 'Sign in to the dashboard' });
    await announceSessionFinish(sessionId, 'Needs the user', Date.now() + 1500);
    expect(goalOutcomeFor(conversationId)).toMatchObject({ userAction: 'Sign in to the dashboard' });
    const again = await planCloseoutAsk(sessionId, conversationId, 'm');
    expect(again.text).not.toBeNull();
    again.release();
    resetPlanCloseoutForTests();
  });
  // #2387 (CodeRabbit on #2556): the turn may end before the release even reads the session, not only after its receipt.
  it('keeps a needs-your-action result when the checked turn completes before the hold release reads the session', async () => {
    await configureUnverifiedHelperStop(undefined);
    hooks.followup.mockReset().mockResolvedValueOnce({ userAction: 'Sign in before release' });
    const store = await import('../src/main/session/store.js');
    const read = store.getSession;
    let ended = false;
    const spy = vi.spyOn(store, 'getSession').mockImplementation(async (...args) => {
      if (!ended && new Error().stack?.includes('releaseSessionFinish')) {
        ended = true;
        await appendEvent(sessionId, { source: 'extension', kind: 'turn_end', turnId: 'turn-one', outcome: 'completed', time: 3000 });
      }
      return read(...args);
    });
    try {
      await announceSessionFinish(sessionId, 'Needs the user', Date.now() + 1500);
    } finally { spy.mockRestore(); }
    expect(ended).toBe(true);
    expect(goalOutcomeFor(hooks.caller.conversationId)).toMatchObject({ stage: 'no-reply', userAction: 'Sign in before release' });
    expect(notify).toHaveBeenCalledWith('Goal needs your action', 'Sign in before release', sessionId, 'turn-one');
  });
  it('keeps "no remaining work" and no Goal outcome for a plain helper stop', async () => {
    await configureUnverifiedHelperStop(undefined);
    await announceSessionFinish(sessionId, 'Requested work is complete', Date.now() + 1500);
    expect(JSON.stringify(await readRecentEvents(sessionId, 20))).toContain('no remaining requested work');
    expect(goalOutcomeFor(hooks.caller.conversationId)).toBeNull();
  });
  it('does not repeat the unverified notification when the held turn checks in again without new work', async () => {
    await configureUnverifiedHelperStop(true);
    hooks.followup.mockResolvedValue(null);
    expect(await announceSessionFinish(sessionId, 'Requested work is complete', Date.now() + 1500)).toContain('HELD:');
    expect(await announceSessionFinish(sessionId, 'Still complete', Date.now() + 1500)).toContain('HELD:');
    expect(hooks.followup).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledOnce();
    expect((await getSession(sessionId))?.finishTurn?.released).toBe(false);
  });
  it('reports an unrecorded unverified finish result while retaining the hold', async () => {
    await configureUnverifiedHelperStop(true);
    const recorder = await import('../src/main/session/recorder.js');
    const logger = await import('../src/main/logger.js');
    const record = recorder.recordProgress;
    const progress = vi.spyOn(recorder, 'recordProgress').mockImplementation((...args) =>
      args[6] === 'helper_stop_unverified' ? Promise.resolve(null) : record(...args));
    const warning = vi.spyOn(logger, 'logWarn');
    try {
      expect(await announceSessionFinish(sessionId, 'Requested work is complete', Date.now() + 1500)).toContain('HELD:');
      expect((await getSession(sessionId))?.finishTurn?.released).toBe(false);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('unverified stop could not be recorded'));
    } finally { progress.mockRestore(); warning.mockRestore(); }
  });
  it.each(['goal', 'loop'] as const)('revokes an in-flight %s decision across a mode switch and switch back', async mode => {
    await setGoalSwitchNow(hooks.caller.conversationId, mode, true);
    let complete!: (text: string) => void;
    let signal!: AbortSignal;
    hooks.followup.mockImplementationOnce((_id, currentSignal) => {
      signal = currentSignal;
      return new Promise<string>(resolve => { complete = resolve; });
    });
    await announceTransport(sessionId, 'Wrapping up');
    await vi.waitFor(() => expect(complete).toBeTypeOf('function'), WAIT);
    try {
      await setGoalSwitchNow(hooks.caller.conversationId, mode === 'goal' ? 'loop' : 'goal', true);
      const revoked = signal.aborted;
      await setGoalSwitchNow(hooks.caller.conversationId, mode, true);
      complete('Obsolete mode decision');
      await settleSessionFinishForTests();
      expect(revoked).toBe(true);
      expect(hooks.enqueue).not.toHaveBeenCalled();
    } finally { complete('Release the fixture'); await settleSessionFinishForTests(); }
  });
  it.each(['auto', 'finish', 'after-turn'])('suppresses notices and decisions while %s input remains queued, including future schedules', async mode => {
    await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, finishTool: true, finishAction: 'notify' } });
    hooks.delivered.push({ id: 'pending', sessionId, text: 'User work', state: 'queued', mode, dueAt: Date.now() + 60000 } as typeof hooks.delivered[number]);
    expect(await announceSessionFinish(sessionId, 'Ready')).toContain('Queued user instructions');
    expect(notify).not.toHaveBeenCalled();
    expect(hooks.followup).not.toHaveBeenCalled();
  });
  it('notifies once with exact turn identity and supports a user-requested Goal in notify mode', async () => {
    await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, finishTool: true, finishAction: 'notify' } });
    await setGoalSwitchNow(hooks.caller.conversationId, 'goal', false);
    await announceSessionFinish(sessionId, 'Ready');
    await announceSessionFinish(sessionId, 'Again');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('Astra is wrapping up', expect.any(String), sessionId, 'turn-one');
    await expect(requestSessionFinishGoal(sessionId, 'turn-one')).rejects.toThrow('expired');
    hooks.hasInput = false;
    const waiting = announceTransport(sessionId, 'Wait for user input');
    await vi.waitFor(() => expect(hooks.inputListeners.size).toBe(1), WAIT);
    expect(await sessionFinishWaiting(sessionId, 'turn-one', hooks.caller.conversationId)).toBe(true);
    hooks.delivered.push({ id: 'user-priority', sessionId, text: 'First do this', state: 'queued' });
    expect(await sessionFinishWaiting(sessionId, 'turn-one', hooks.caller.conversationId)).toBe(false);
    await expect(requestSessionFinishGoal(sessionId, 'turn-one')).rejects.toThrow('already queued');
    hooks.delivered = [];
    await requestSessionFinishGoal(sessionId, 'turn-one');
    expect(hooks.enqueue).toHaveBeenCalledWith(expect.objectContaining({ sessionId }), { turnId: 'turn-one', periodic: false, mode: 'goal', userRequested: true });
    await releaseSessionFinish(sessionId, 'turn-one');
    await waiting;
    expect(await sessionFinishWaiting(sessionId, 'turn-one', hooks.caller.conversationId)).toBe(false);
    await expect(requestSessionFinishGoal(sessionId, 'turn-one')).rejects.toThrow('expired');
  });
  it('accepts a notification action during its own publication before the transport wait starts', async () => {
    await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, finishTool: true, finishAction: 'notify' } });
    hooks.hasInput = false;
    let action: Promise<string> | undefined;
    notify.mockImplementationOnce(() => { action = requestSessionFinishGoal(sessionId, 'turn-one'); return true; });
    const call = announceTransport(sessionId, 'Ready');
    await vi.waitFor(() => expect(action).toBeDefined(), WAIT);
    await action;
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    expect(hooks.enqueue).toHaveBeenCalledTimes(1);
    await releaseSessionFinish(sessionId, 'turn-one');
    await call;
    expect(await sessionFinishWaiting(sessionId, 'turn-one', hooks.caller.conversationId)).toBe(false);
  });
  it('keeps a slow Goal provider outside the 25-second transport deadline and suppresses notifications', async () => {
    hooks.hasInput = false;
    let complete!: (text: string) => void;
    hooks.followup.mockImplementationOnce(() => new Promise<string>(resolve => { complete = resolve; }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const call = announceTransport(sessionId, 'Ready');
      await vi.waitFor(() => expect(hooks.followup).toHaveBeenCalledTimes(1), WAIT);
      await vi.advanceTimersByTimeAsync(25000);
      expect(await call).toContain('later tool call');
      expect(hooks.enqueue).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      complete('Continue with verification');
      await settleSessionFinishForTests();
      expect(hooks.enqueue).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('lets a newly queued user instruction take priority over a provider reply in flight', async () => {
    hooks.followup.mockImplementationOnce(async () => {
      hooks.delivered.push({ id: 'new-user', sessionId, text: 'Do this first', state: 'queued' });
      return 'Old automatic instruction';
    });
    await announceSessionFinish(sessionId, 'Wrapping up');
    expect(JSON.stringify(await readRecentEvents(sessionId, 100, { kinds: ['progress'] }))).toContain('took priority');
    expect(hooks.enqueue).not.toHaveBeenCalled();
  });
  it('does not bill another decision for tool output excluded from the actual provider context', async () => {
    await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, finishTool: true, finishAction: 'goal' },
      goal: { ...defaultConfig().goal, enabled: true, includeToolCalls: false } });
    await announceSessionFinish(sessionId, 'First check');
    await appendEvent(sessionId, { source: 'mcp', kind: 'tool_call', turnId: 'turn-one', time: 3000,
      call: { callId: randomUUID(), tool: 'read', attribution: 'request_id', requestId: 'tool-context', conversationId: hooks.caller.conversationId, attributionMethod: 'request_id', args: { text: '{}', chars: 2, truncated: false },
        result: { text: 'New private tool output', chars: 23, truncated: false }, outcome: 'ok', durationMs: 1,
        summary: { title: 'Read', tone: 'neutral', kind: 'read' } } });
    await announceSessionFinish(sessionId, 'Same provider-visible context');
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(hooks.followup.mock.calls[0]?.[2])).not.toContain('New private tool output');
  });
  it('records a Stop release as an unconfirmed stop request rather than permission to write a final answer', async () => {
    await releaseSessionFinish(sessionId, 'turn-one', 'stop');
    const progress = await readRecentEvents(sessionId, 100, { kinds: ['progress'] });
    const release = progress.find(event => event.kind === 'progress' && event.progressId === 'finish-release:turn-one');
    expect(release).toMatchObject({ message: { text: expect.stringContaining('Stop requested.') } });
    expect(release).toMatchObject({ message: { text: expect.stringContaining('has not yet confirmed') } });
    expect(JSON.stringify(release)).not.toContain('write its final answer');
    expect((await getSession(sessionId))?.activeTurnId).toBe('turn-one');
    expect(await sessionFinishHeld(sessionId, 'turn-one', hooks.caller.conversationId)).toBe(false);
    const result = await announceSessionFinish(sessionId, 'After stop');
    expect(result).toContain('RELEASED:');
    expect(result).not.toContain('you may write the final answer');
    expect(result).not.toContain('The user already released');
  });
  it('labels End turn as release of the hold without claiming provider Stop', async () => {
    await releaseSessionFinish(sessionId, 'turn-one');
    const progress = await readRecentEvents(sessionId, 100, { kinds: ['progress'] });
    expect(progress.find(event => event.kind === 'progress' && event.progressId === 'finish-release:turn-one'))
      .toMatchObject({ message: { text: 'Finish hold released. ChatGPT may finish its answer; generation has not been stopped.' } });
  });
  it('retains authority and decision dedup past 4096 rows, restart and legacy metadata rebuild', async () => {
    await appendEvent(sessionId, { source: 'extension', kind: 'progress', progressId: 'actual-work', turnId: 'turn-one', time: 1200,
      message: { text: 'A real requirement remains', chars: 26, truncated: false } });
    await announceSessionFinish(sessionId, 'First');
    await appendEvent(sessionId, { source: 'extension', kind: 'progress', progressId: 'actual-work', turnId: 'turn-one', time: 1300,
      message: { text: 'A real requirement remains', chars: 26, truncated: false } });
    await announceSessionFinish(sessionId, 'Identical streaming revision');
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 4200; index++) await appendEvent(sessionId, {
      source: 'app', kind: 'progress', progressId: `noise-${index}`, turnId: 'turn-one', time: 3000 + index,
      message: { text: 'Status', chars: 6, truncated: false }
    });
    expect(await announceSessionFinish(sessionId, 'After a long hold')).toContain('HELD:');
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    await flushSessions(); resetSessionStoreForTests(); initSessionStore(directory);
    expect(await announceSessionFinish(sessionId, 'Restart')).toContain('HELD:');
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    await releaseSessionFinish(sessionId, 'turn-one');
    for (let index = 0; index < 4200; index++) await appendEvent(sessionId, {
      source: 'app', kind: 'progress', progressId: `after-release-${index}`, turnId: 'turn-one', time: 8000 + index,
      message: { text: 'Status', chars: 6, truncated: false }
    });
    await flushSessions(); resetSessionStoreForTests();
    const metaFile = path.join(directory, 'sessions', sessionId, 'meta.json');
    const legacy = JSON.parse(await fs.readFile(metaFile, 'utf8'));
    delete legacy.finishTurn;
    await fs.writeFile(metaFile, JSON.stringify(legacy));
    initSessionStore(directory);
    expect(await sessionFinishHeld(sessionId, 'turn-one', hooks.caller.conversationId)).toBe(false);
    expect((await getSession(sessionId))?.finishTurn).toMatchObject({ turnId: 'turn-one', startedAt: 1000, notified: false, released: true });
    expect(await announceSessionFinish(sessionId, 'Legacy restart')).toContain('RELEASED:');
    expect(notify).not.toHaveBeenCalled();
    expect(hooks.followup).toHaveBeenCalledTimes(1);
  }, 180_000); // Writes 8,400 durable events and rebuilds metadata across two restarts under the full parallel suite.
  it('preserves same-turn repair receipts but resets them for the next turn and frontend rebind', async () => {
    await announceSessionFinish(sessionId, 'First');
    await releaseSessionFinish(sessionId, 'turn-one');
    await appendEvent(sessionId, { source: 'extension', kind: 'turn_end', turnId: 'turn-one', outcome: 'completed', time: 3000 });
    await appendEvent(sessionId, { source: 'app', kind: 'turn_start', turnId: 'turn-one', detail: 'Reopened by exact tool evidence', time: 3500 });
    expect((await getSession(sessionId))?.finishTurn).toMatchObject({ startedAt: 1000, notified: false, released: true });
    await appendEvent(sessionId, { source: 'extension', kind: 'turn_start', turnId: 'turn-two', time: 4000 });
    expect((await getSession(sessionId))?.finishTurn).toMatchObject({ turnId: 'turn-two', startedAt: 4000, notified: false, released: false, decisionRevision: null });
    expect(await rebindSession(sessionId, hooks.caller.conversationId, randomUUID())).toBe(true);
    expect((await getSession(sessionId))?.finishTurn).toBeNull();
    await flushSessions(); resetSessionStoreForTests();
    const metaFile = path.join(directory, 'sessions', sessionId, 'meta.json');
    const legacy = JSON.parse(await fs.readFile(metaFile, 'utf8'));
    delete legacy.finishTurn;
    await fs.writeFile(metaFile, JSON.stringify(legacy));
    initSessionStore(directory);
    expect(await getSession(sessionId)).toMatchObject({ activeTurnId: null, finishTurn: null });
  });
  it('returns HELD at the bounded timeout without repeating provider work, and feature Off releases', async () => {
    hooks.hasInput = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const result = announceSessionFinish(sessionId, 'Waiting');
      await vi.waitFor(() => expect(hooks.inputListeners.size).toBe(1), WAIT);
      await vi.advanceTimersByTimeAsync(25000);
      expect(await result).toContain('HELD:');
      expect(hooks.followup).toHaveBeenCalledTimes(1);
      await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, finishTool: false } });
      expect(await announceSessionFinish(sessionId, 'Disabled')).toContain('RELEASED:');
      expect(hooks.followup).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
  it('waits for input without consuming it and keeps the same turn held', async () => {
    hooks.hasInput = false;
    const result = announceSessionFinish(sessionId, 'Waiting');
    await vi.waitFor(() => expect(hooks.inputListeners.size).toBe(1), WAIT);
    hooks.hasInput = true;
    for (const listener of hooks.inputListeners) listener();
    expect(await result).toContain('HELD:');
    expect(hooks.hasInput).toBe(true);
    expect(hooks.inputListeners.size).toBe(0);
  });
  it('persists End turn even when the feature is currently off', async () => {
    await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, finishTool: false } });
    await releaseSessionFinish(sessionId, 'turn-one');
    await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, finishTool: true } });
    expect(await sessionFinishHeld(sessionId, 'turn-one', hooks.caller.conversationId)).toBe(false);
  });
  it('releases durably, wakes a waiting call and does not release the next turn', async () => {
    hooks.hasInput = false;
    const released = vi.fn();
    const result = announceSessionFinish(sessionId, 'Waiting').then(value => { released(); return value; });
    await vi.waitFor(() => expect(hooks.inputListeners.size).toBe(1), WAIT);
    await releaseSessionFinish(sessionId, 'turn-one');
    // A real recorder notification must wake this call; the 25-second transport
    // deadline used to mask a leaked fake notification timer from an earlier test.
    await vi.waitFor(() => expect(released).toHaveBeenCalledOnce(), WAIT);
    expect(await result).toContain('RELEASED:');
    await flushSessions(); resetSessionStoreForTests(); initSessionStore(directory);
    expect(await sessionFinishHeld(sessionId, 'turn-one', hooks.caller.conversationId)).toBe(false);
    await appendEvent(sessionId, { source: 'extension', kind: 'turn_start', turnId: 'turn-two', time: 4000 });
    await expect(releaseSessionFinish(sessionId, 'turn-one')).rejects.toThrow('active turn changed');
    expect(await sessionFinishHeld(sessionId, 'turn-two', hooks.caller.conversationId)).toBe(true);
  });
  it('coalesces concurrent calls and deduplicates later requests from durable progress', async () => {
    const results = await Promise.all([announceSessionFinish(sessionId, 'First'), announceSessionFinish(sessionId, 'Repeated')]);
    expect(results[0]).toBe(results[1]);
    expect(notify).not.toHaveBeenCalled();
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    await flushSessions(); resetSessionStoreForTests(); initSessionStore(directory);
    expect(await announceSessionFinish(sessionId, 'After restart')).toContain('Automatic Goal');
    expect(notify).not.toHaveBeenCalled();
    const progress = await readRecentEvents(sessionId, 100, { kinds: ['progress'] });
    const identities = new Set(progress.filter(event => event.kind === 'progress').map(event => event.progressId));
    expect(identities.has('finish:turn-one')).toBe(false);
    expect([...identities].filter(id => id?.startsWith('finish-goal:turn-one:'))).toHaveLength(1);
  });
  it('decides again after a delivered continuation was worked through with tools only (#558)', async () => {
    // Live report: after one automatic Goal continuation the executor worked only through MCP,
    // and every later session_finish answered "context is unchanged" and held the turn forever.
    const recordTool = (tool: string, time: number, result = 'ok') => appendEvent(sessionId, {
      source: 'mcp', kind: 'tool_call', turnId: 'turn-one', time,
      call: { callId: randomUUID(), tool, attribution: 'request_id', requestId: `r-${time}`, conversationId: hooks.caller.conversationId,
        attributionMethod: 'request_id', args: { text: '{"cmd":"PRIVATE_ARGUMENT"}', chars: 26, truncated: false },
        result: { text: `PRIVATE_RESULT ${result}`, chars: 20, truncated: false }, outcome: 'ok', durationMs: 1,
        summary: { title: tool, tone: 'neutral', kind: 'other' } }
    });
    await appendEvent(sessionId, { source: 'extension', kind: 'user_message', time: 1100, messageId: 'u-558', message: { text: 'Audit the project', chars: 17, truncated: false } });
    await appendEvent(sessionId, { source: 'extension', kind: 'assistant_message', turnId: 'turn-one', time: 1200, messageId: 'a-558', final: false,
      message: { text: 'Auditing the project now.', chars: 25, truncated: false } });
    await recordTool('exec_command', 1300);
    await announceSessionFinish(sessionId, 'First pass done');
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    await recordTool('session_finish', 2100, 'HELD');
    await announceSessionFinish(sessionId, 'Waiting for the continuation');
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    // The continuation arrives through the tool outbox and is worked through with tools only.
    await recordTool('exec_command', 2300);
    await recordTool('apply_patch', 2400);
    await announceSessionFinish(sessionId, 'Second pass done');
    expect(hooks.followup).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(hooks.followup.mock.calls[1]?.[2])).not.toMatch(/PRIVATE_|exec_command|apply_patch/);
    // Hold calls alone are still not work.
    await recordTool('session_finish', 2600, 'HELD');
    await announceSessionFinish(sessionId, 'Empty wait');
    expect(hooks.followup).toHaveBeenCalledTimes(2);
  });

  it('does not repeat for tool-only work even with legacy opt-in, but reconsiders delivered app input', async () => {
    const recordTool = (tool: string, result: string) => appendEvent(sessionId, {
      source: 'mcp', kind: 'tool_call', turnId: 'turn-one', time: 2200,
      call: { callId: randomUUID(), tool, attribution: 'request_id', requestId: 'same-server-turn', conversationId: hooks.caller.conversationId,
        attributionMethod: 'request_id', args: { text: '{}', chars: 2, truncated: false },
        result: { text: result, chars: result.length, truncated: false }, outcome: 'ok', durationMs: 25000,
        summary: { title: tool, tone: 'neutral', kind: 'other' } }
    });
    await announceSessionFinish(sessionId, 'First');
    await recordTool('keep_astra_on_forever', 'HELD: Keep waiting');
    await announceSessionFinish(sessionId, 'Empty wait');
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    await recordTool('exec_command', 'The validation exposed a missing requirement');
    await announceSessionFinish(sessionId, 'Real tool output');
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    hooks.delivered.push({ id: 'new-instruction', sessionId, text: 'Also cover the image workflow', state: 'tool' });
    await announceSessionFinish(sessionId, 'New app instruction');
    expect(hooks.followup).toHaveBeenCalledTimes(1); // Undelivered user input goes first.
    hooks.delivered[0]!.state = 'sent';
    await announceSessionFinish(sessionId, 'ACK alone');
    expect(hooks.followup).toHaveBeenCalledTimes(2);
    expect(notify).not.toHaveBeenCalled();
  });
  it('reconsiders new authored progress once while preserving the notification receipt', async () => {
    await announceSessionFinish(sessionId, 'First');
    await announceSessionFinish(sessionId, 'Empty wait with a different summary');
    expect(hooks.followup).toHaveBeenCalledTimes(1);
    await appendEvent(sessionId, { source: 'extension', kind: 'progress', progressId: 'real-work', turnId: 'turn-one', time: 2200,
      message: { text: 'Implemented the first part; validation still shows a failure.', chars: 60, truncated: false } });
    await announceSessionFinish(sessionId, 'New work');
    expect(hooks.followup).toHaveBeenCalledTimes(2);
    await appendEvent(sessionId, { source: 'extension', kind: 'progress', progressId: 'real-work', turnId: 'turn-one', time: 2300,
      message: { text: 'Implemented the first part; validation still shows a failure.', chars: 60, truncated: false } });
    await announceSessionFinish(sessionId, 'Another empty wait');
    expect(hooks.followup).toHaveBeenCalledTimes(2);
    expect(notify).not.toHaveBeenCalled();
  });
  it('allows the next actual turn but rejects a call that began before that turn', async () => {
    await announceSessionFinish(sessionId, 'First');
    await appendEvent(sessionId, { source: 'extension', kind: 'turn_end', turnId: 'turn-one', outcome: 'completed', time: 3000 });
    await appendEvent(sessionId, { source: 'extension', kind: 'turn_start', turnId: 'turn-two', time: 4000 });
    await expect(announceSessionFinish(sessionId, 'Stale')).rejects.toThrow('start could not be verified');
    hooks.startedAt = 5000;
    await announceSessionFinish(sessionId, 'Second');
    expect(notify).not.toHaveBeenCalled();
  });
  it('refuses another conversation and an idle session without notifying', async () => {
    hooks.caller.conversationId = randomUUID();
    await expect(announceSessionFinish(sessionId, 'Wrong caller')).rejects.toThrow('exact active session');
    await appendEvent(sessionId, { source: 'extension', kind: 'turn_end', turnId: 'turn-one', outcome: 'completed', time: 3000 });
    await expect(announceSessionFinish(sessionId, 'Idle')).rejects.toThrow('exact active session');
    expect(notify).not.toHaveBeenCalled();
  });
  it('does not notify or draft if the durable reservation cannot be written', async () => {
    vi.spyOn(fs, 'appendFile').mockRejectedValueOnce(new Error('disk unavailable'));
    await expect(announceSessionFinish(sessionId, 'Uncommitted')).rejects.toThrow('could not be recorded');
    expect(notify).not.toHaveBeenCalled(); expect(hooks.followup).not.toHaveBeenCalled();
  });
  it('reports an unavailable notification and backend error without repeating either', async () => {
    setFinishNotifier(null);
    hooks.followup.mockRejectedValueOnce(new Error('Offline Goal waits for the final marker'));
    const result = await announceSessionFinish(sessionId, 'Wrapping up');
    expect(result).toContain('Automatic Goal');
    expect(JSON.stringify(await readRecentEvents(sessionId, 100, { kinds: ['progress'] }))).toContain('Offline Goal waits');
    await announceSessionFinish(sessionId, 'Retry');
    expect(hooks.followup).toHaveBeenCalledTimes(1);
  });
  it('discards a follow-up when its source turn changes during provider work', async () => {
    hooks.followup.mockImplementationOnce(async () => {
      await appendEvent(sessionId, { source: 'extension', kind: 'turn_end', turnId: 'turn-one', outcome: 'completed', time: 3000 });
      await appendEvent(sessionId, { source: 'extension', kind: 'turn_start', turnId: 'turn-two', time: 4000 });
      return 'Stale follow-up must not escape';
    });
    const result = await announceSessionFinish(sessionId, 'Wrapping up');
    expect(JSON.stringify(await readRecentEvents(sessionId, 100, { kinds: ['progress'] }))).toContain('discarded');
    expect(result).not.toContain('Stale follow-up must not escape');
  });
  it('releases the hold without asking the provider while this chat’s own sub-agents are still working', async () => {
    const previous = getConfig();
    try {
      // The chat's workers report back into this same chat, so deciding the next step now would
      // read a context that is about to change. The hold is released rather than left held: the
      // answer may finish, and the reply obligation the pickup tree already tracks is what the
      // next automatic step will be decided from.
      await saveConfig({ ...previous, multiAgent: { ...previous.multiAgent, enabled: true, waitForSubAgents: true } });
      spawn({ workers: [{ task: 'finish the half I cannot' }], caller: { conversationId: hooks.caller.conversationId } });
      expect(bindConversation('worker-1', 'finish-wait-worker')).toBe(true);
      expect(waitingForSubAgents(hooks.caller.conversationId)).toBe(true);

      // The model is told the turn stays open; the provider is never asked and nothing is
      // queued. `announceSessionFinish` returns that hold and `settleFinishForTests` drains the
      // automatic operation, so the side effects below are the whole decision.
      expect(await announceSessionFinish(sessionId, 'Handing the rest to my workers')).toContain('HELD:');
      expect(hooks.followup).not.toHaveBeenCalled();
      expect(hooks.enqueue).not.toHaveBeenCalled();
      expect((await getSession(sessionId))?.finishTurn?.released).toBe(true);
      expect(JSON.stringify(await readRecentEvents(sessionId, 100, { kinds: ['progress'] }))).not.toContain('finish-goal:');
    } finally { await saveConfig(previous); resetAgentsForTests(); }
  });
  it('decides as usual once the last sub-agent has reported', async () => {
    const previous = getConfig();
    try {
      await saveConfig({ ...previous, multiAgent: { ...previous.multiAgent, enabled: true, waitForSubAgents: true } });
      spawn({ workers: [{ task: 'finish the half I cannot' }], caller: { conversationId: hooks.caller.conversationId } });
      expect(bindConversation('worker-1', 'finish-wait-worker')).toBe(true);
      finishAgent({ conversationId: 'finish-wait-worker' }, 'both halves are done');
      expect(waitingForSubAgents(hooks.caller.conversationId)).toBe(false);

      await announceSessionFinish(sessionId, 'Everything is done');
      expect(hooks.followup).toHaveBeenCalledTimes(1);
      expect(hooks.enqueue).toHaveBeenCalledWith(expect.objectContaining({ mode: 'auto' }), expect.anything());
      expect((await getSession(sessionId))?.finishTurn?.released).toBe(false);
    } finally { await saveConfig(previous); resetAgentsForTests(); }
  });
  it('never holds a notice-only finish on a chat with busy sub-agents', async () => {
    const previous = getConfig();
    try {
      await saveConfig({ ...previous, ui: { ...previous.ui, finishAction: 'notify' }, goal: { ...previous.goal, enabled: false },
        multiAgent: { ...previous.multiAgent, enabled: true, waitForSubAgents: true } });
      spawn({ workers: [{ task: 'keep the chat busy' }], caller: { conversationId: hooks.caller.conversationId } });
      expect(bindConversation('worker-1', 'finish-notice-worker')).toBe(true);

      const result = await announceSessionFinish(sessionId, 'Wrapping up with no automation');
      expect(result).not.toContain('sub-agents');
      expect(hooks.followup).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledTimes(1);
      expect((await getSession(sessionId))?.finishTurn?.released).toBe(false);
    } finally { await saveConfig(previous); resetAgentsForTests(); }
  });
});
