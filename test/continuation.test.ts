/**
 * The Compact & Resume transaction: moving one durable local session from chat A to chat B.
 *
 * Every test here is about the failure half of that move rather than the happy path. The
 * invariant the whole design exists to protect is that a commit either lands completely or
 * leaves the session attached to chat A — never a session on disk in B with its swarm, its
 * workspace or its recorded history still in A. So these drive the races directly: two
 * claimants, a claim arriving mid-commit, a sweep firing mid-commit, an abort mid-commit, a
 * durable write that fails, and a handover deadline crossed while the write is in flight.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const {
  beginPrimeTransfer,
  bindConversation,
  cancelPrimeTransfer,
  commitPrimeTransfer,
  finishAgent,
  freezePrimeTransfer,
  noteAgentContextTokens,
  pendingWorkerRevivals,
  primeConversation,
  primeConversationGone,
  releaseQuiescentRun,
  repairPrimeConversationAfterRecovery,
  resetAgentsForTests,
  sendMessage,
  snapshotSwarm,
  restoreSwarm,
  spawn,
  swarmRunning,
  swarmStateForCaller,
  thawPrimeTransfer,
  WORKER_CONTEXT_CEILING_TOKENS
} = await import('../src/main/agents.js');
const {
  AUTOMATIC_HANDOVER_TTL_MS,
  CONTINUATION_PRO_WRITING_TTL_MS,
  CONTINUATION_TTL_MS,
  CONTINUATION_WRITING_TTL_MS,
  abortContinuation,
  abortContinuationNow,
  abortContinuationSourceBeforeSendNow,
  attachRecordedRecoveryNow,
  attachSummary,
  beginContinuationDestinationSendNow,
  beginContinuationSourceSendNow,
  bindContinuationSourceMessageNow,
  bindContinuationDestinationMessageNow,
  claimContinuationNow,
  commitContinuation,
  compactingConversation,
  continuationByToken,
  continuationForSession,
  dispatchContinuationDestinationSendNow,
  dispatchContinuationSourceSendNow,
  openContinuationNow,
  releaseContinuationDestinationSendNow,
  reopenWithHandoffNow,
  repairPrimeFromResumeShadow,
  resetContinuationsForTests,
  restoreContinuations,
  setContinuationRecoveryHooks,
  snapshotContinuations,
  supersededSourceConversations
} = await import('../src/main/session/continuation.js');
const { RESUME_CLAIM_WINDOW_MS, resumeOpeningChat } = await import('../src/main/session/resume-gate.js');
const { briefShortfall, handoffContinuationId, prepareHandoff, resumeBootstrapText } = await import('../src/main/session/handoff.js');
const { createSession, getSession, initSessionStore, resetSessionStoreForTests, sessionsRoot } = await import(
  '../src/main/session/store.js'
);
const store = await import('../src/main/session/store.js');
const { noteChatOrigin, recordChatObservations, resetRecorderForTests, ResumeDestinationPendingError, sessionForConversation } = await import('../src/main/session/recorder.js');
const { resetWorkspaces, setWorkspaceFor, workspaceEntries } = await import('../src/main/workspace.js');
const {
  goalObjectiveFor,
  goalPendingReplyFor,
  goalSwitchFor,
  restoreGoalReplies,
  setGoalSwitchNow,
  resetGoalStateForTests,
  setGoalObjective
} = await import('../src/main/goal.js');
const { makeTempDir, removeTempDir, SAMPLE_BRIEF } = await import('./helpers.js');

let dir: string;

/** The chat this session is attached to right now. */
async function attachedChat(sessionId: string): Promise<string | null> {
  return (await getSession(sessionId))?.conversationId ?? null;
}

/** How many handoffs this session has on disk. One per continuation, ever. */
async function handoffCount(sessionId: string): Promise<number> {
  try {
    return (await fs.readdir(path.join(sessionsRoot(), sessionId, 'handoffs'))).length;
  } catch {
    return 0;
  }
}

const CHAT_A = 'chat-a';
const CHAT_B = 'chat-b';
const CHAT_C = 'chat-c';

beforeAll(async () => {
  dir = await makeTempDir('clf-continuation-');
  initConfigPath(dir);
  initSessionStore(dir);
  const config = defaultConfig();
  await saveConfig({ ...config, multiAgent: { ...config.multiAgent, enabled: true, maxWorkers: 3 } });
});

afterAll(async () => {
  await removeTempDir(dir);
});

beforeEach(async () => {
  resetContinuationsForTests();
  resetAgentsForTests();
  resetRecorderForTests();
  resetWorkspaces();
  resetGoalStateForTests();
  await resetSessionStoreForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A session attached to chat A with its brief already captured, ready to be claimed. */
async function readyContinuation(): Promise<{ sessionId: string; token: string }> {
  const summary = await createSession({ title: 'work', conversationId: CHAT_A });
  const opened = await openContinuationNow(summary.id, CHAT_A);
  await attachSummary(opened.token, SAMPLE_BRIEF);
  return { sessionId: summary.id, token: opened.token };
}

describe('reopening from a saved summary (#1215)', () => {
  /** A run that captured its brief and was then abandoned, as when chat B never opened. */
  async function abandonedAfterCapture(): Promise<{ sessionId: string; token: string; handoffId: string }> {
    const { sessionId, token } = await readyContinuation();
    const handoffId = (await getSession(sessionId))!.lastHandoffId!;
    expect(await abortContinuationNow(token, 'the new chat could not be opened')).toBe(true);
    return { sessionId, token, handoffId };
  }

  it('opens chat B from the captured summary through the ordinary claim and commit', async () => {
    const { sessionId, token, handoffId } = await abandonedAfterCapture();
    const reopened = await reopenWithHandoffNow(sessionId, handoffId);
    expect(reopened).toMatchObject({ sessionId, state: 'awaiting-chat' });
    expect(reopened!.token).not.toBe(token);
    // A fresh handoff bound to this run, with the same brief: no second summary was asked for.
    const second = (await getSession(sessionId))!.lastHandoffId!;
    expect(second).not.toBe(handoffId);
    expect(await handoffCount(sessionId)).toBe(2);
    // Each timeline handoff names its own run, so the reopened row can show its summary.
    const handoffs = (await store.readEvents(sessionId, { kinds: ['handoff'] })).map((event) =>
      event.kind === 'handoff' ? [event.handoffId, event.continuation] : []);
    expect(handoffs).toEqual([[handoffId, token], [second, reopened!.token]]);
    const claim = await claimContinuationNow(reopened!.token, 'page-b');
    expect(claim?.summary.trim().startsWith(SAMPLE_BRIEF.trim().slice(0, 60))).toBe(true);
    expect(await commitContinuation(reopened!.token, CHAT_B)).toBe(true);
    expect(await attachedChat(sessionId)).toBe(CHAT_B);
  });

  it('survives a restart: its handoff belongs to the reopened run', async () => {
    const { sessionId, handoffId } = await abandonedAfterCapture();
    const reopened = await reopenWithHandoffNow(sessionId, handoffId);
    const snapshot = snapshotContinuations();
    resetContinuationsForTests();
    await restoreContinuations(snapshot);
    expect(continuationByToken(reopened!.token)).toMatchObject({ state: 'awaiting-chat' });
    expect(await claimContinuationNow(reopened!.token, 'page-b')).not.toBeNull();
    expect(await commitContinuation(reopened!.token, CHAT_B)).toBe(true);
  });

  it('retries a nearly full saved brief with its exact contents and connector headroom', async () => {
    const session = await createSession({ title: 'large saved handoff', conversationId: CHAT_A });
    const text = 'TASK: preserve all authored instructions.\n' +
      'Evidence and unfinished work.\n'.repeat(3500).slice(0, 95670) +
      '\nNEXT: verify the final outstanding task.\nDO NOT: lose the record.';
    const opened = await openContinuationNow(session.id, CHAT_A);
    const first = await attachSummary(opened.token, text);
    expect(first).not.toBeNull();
    expect(first!.text).toBe(text);
    expect(await abortContinuationNow(opened.token, 'the browser could not start the chat')).toBe(true);
    const reopened = await reopenWithHandoffNow(session.id, first!.id);
    expect(reopened).toMatchObject({ state: 'awaiting-chat' });
    const claim = await claimContinuationNow(reopened!.token, 'page-b');
    expect(claim?.summary).toBe(text);
    expect(resumeBootstrapText(claim!.summary, reopened!.token).length + 81).toBeLessThanOrEqual(96000);
    expect(await commitContinuation(reopened!.token, CHAT_B)).toBe(true);
    expect(await attachedChat(session.id)).toBe(CHAT_B);
  });

  it('refuses while a run is open, for an older summary, and once the session moved on', async () => {
    const { sessionId, token } = await readyContinuation();
    const handoffId = (await getSession(sessionId))!.lastHandoffId!;
    expect(await reopenWithHandoffNow(sessionId, handoffId)).toBeNull();
    expect(await abortContinuationNow(token, 'the new chat could not be opened')).toBe(true);
    expect(await reopenWithHandoffNow(sessionId, 'not-the-latest-handoff')).toBeNull();
    const reopened = await reopenWithHandoffNow(sessionId, handoffId);
    expect(await claimContinuationNow(reopened!.token, 'page-b')).not.toBeNull();
    expect(await commitContinuation(reopened!.token, CHAT_B)).toBe(true);
    // The session lives in chat B now, with a newer handoff: the old row's button does nothing.
    expect(await reopenWithHandoffNow(sessionId, handoffId)).toBeNull();
    expect(await attachedChat(sessionId)).toBe(CHAT_B);
  });

  // 2026-11-01: chat B stopped being served by ChatGPT ("temporarily limited access to this conversation
  // history") before it wrote a summary of its own. The last summary, written in chat A, can still start
  // chat C, and says that work went on after it.
  it('continues from the last summary of an earlier chat when the current chat never wrote one', async () => {
    const { sessionId, handoffId } = await abandonedAfterCapture();
    const reopened = await reopenWithHandoffNow(sessionId, handoffId);
    expect(await claimContinuationNow(reopened!.token, 'page-b')).not.toBeNull();
    expect(await commitContinuation(reopened!.token, CHAT_B)).toBe(true);
    const latest = (await getSession(sessionId))!.lastHandoffId!;
    const again = await reopenWithHandoffNow(sessionId, latest);
    expect(again).toMatchObject({ sessionId, state: 'awaiting-chat' });
    const claim = await claimContinuationNow(again!.token, 'page-c');
    expect(claim!.summary).toMatch(/^This summary was written in an earlier chat of this conversation \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\)\. Work may have continued after it/);
    expect(claim!.summary).toContain(SAMPLE_BRIEF.trim().slice(0, 60));
    expect(await commitContinuation(again!.token, CHAT_C)).toBe(true);
    expect(await attachedChat(sessionId)).toBe(CHAT_C);
  });
});

describe('capturing the brief', () => {
  it('attaches local maximum-length recovery to the existing ticket and persists its reason', async () => {
    const projectId = 'g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const session = await createSession({ title: 'local maximum-length recovery', conversationId: CHAT_A });
    const ticket = await openContinuationNow(session.id, CHAT_A, false, projectId);
    const recovered = await attachRecordedRecoveryNow(session.id, CHAT_A,
      'RECOVERY SOURCE: local session journal\n\n' + 'Continue the original unfinished task and preserve every user instruction. '.repeat(40), projectId);

    expect(recovered).toMatchObject({ token: ticket.token, from: CHAT_A, state: 'awaiting-chat', project: projectId, handoffId: expect.any(String) });
    expect(continuationByToken(ticket.token)).toMatchObject({
      sourceSend: { state: 'sent', messageId: null }
    });
    const handoffs = await store.readEvents(session.id, { kinds: ['handoff'] });
    expect(handoffs.at(-1)).toMatchObject({ kind: 'handoff', reason: 'maximum length recovery', continuation: ticket.token });

    const snapshot = snapshotContinuations();
    expect(JSON.stringify(snapshot)).toContain('"handoffReason":"maximum length recovery"');
    resetContinuationsForTests();
    await restoreContinuations(snapshot);
    expect(continuationByToken(ticket.token)).toMatchObject({ state: 'awaiting-chat' });
    expect(JSON.stringify(snapshotContinuations())).toContain('"handoffReason":"maximum length recovery"');
  });

  it('creates a new same-session continuation from local history when no handoff ticket exists', async () => {
    const projectId = 'g-p-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const session = await createSession({ title: 'fresh local recovery', conversationId: CHAT_A });
    const recovered = await attachRecordedRecoveryNow(session.id, CHAT_A,
      'RECOVERY SOURCE: local session journal\n\n' + 'Continue the original unfinished task and preserve every user instruction. '.repeat(40), projectId);
    expect(recovered).toMatchObject({ sessionId: session.id, from: CHAT_A, state: 'awaiting-chat', project: projectId });
    expect(continuationForSession(session.id)?.token).toBe(recovered?.token);
    expect((await attachedChat(session.id))).toBe(CHAT_A);
  });

  it('freezes exact source model intent across selection changes and durable restore', async () => {
    const summary = await createSession({ title: 'model transfer', conversationId: CHAT_A });
    await store.observeSessionModel(summary.id, CHAT_A, 'gpt-5.6-sol', 10, 'high');
    const opened = await openContinuationNow(summary.id, CHAT_A);
    expect(opened.requestedModel).toEqual({ model: 'gpt-5.6-sol', reasoningEffort: 'high' });
    opened.requestedModel!.model = 'caller-mutated';
    await store.observeSessionModel(summary.id, CHAT_A, 'gpt-6-astra', 20, 'ultra');
    expect((await openContinuationNow(summary.id, CHAT_A)).requestedModel).toEqual({ model: 'gpt-5.6-sol', reasoningEffort: 'high' });
    const snapshot = snapshotContinuations();
    resetContinuationsForTests();
    await restoreContinuations(snapshot);
    expect(continuationByToken(opened.token)?.requestedModel).toEqual({ model: 'gpt-5.6-sol', reasoningEffort: 'high' });
  });

  it('does not borrow selection from another conversation or invent missing effort', async () => {
    const summary = await createSession({ title: 'source evidence', conversationId: CHAT_A });
    await store.observeSessionModel(summary.id, CHAT_A, 'gpt-5.6-sol', 10);
    expect((await openContinuationNow(summary.id, CHAT_A)).requestedModel).toEqual({ model: 'gpt-5.6-sol', reasoningEffort: null });
    resetContinuationsForTests();
    await store.rebindSession(summary.id, CHAT_A, CHAT_B);
    expect((await openContinuationNow(summary.id, CHAT_B)).requestedModel).toBeNull();
  });

  it.each([undefined, { model: '<invalid>', reasoningEffort: 'high' }, { model: 'gpt-5.6-sol', reasoningEffort: 'invented' }])(
    'keeps legacy or invalid restored model intent unknown (%j)', async requestedModel => {
      const { token } = await readyContinuation();
      const snapshot = snapshotContinuations();
      Object.assign(snapshot.entries[0]!, { requestedModel });
      resetContinuationsForTests();
      await restoreContinuations(snapshot);
      expect(continuationByToken(token)?.requestedModel).toBeNull();
    }
  );

  it('keeps a pre-send automatic refusal across restart, scoped to its original turn', async () => {
    const summary = await createSession({ title: 'refused turn', conversationId: CHAT_A });
    await store.appendEvent(summary.id, { time: 1, source: 'extension', kind: 'turn_start', turnId: 'refused' });
    const ticket = await openContinuationNow(summary.id, CHAT_A, true);
    expect(await abortContinuationSourceBeforeSendNow(ticket.token, 'handoff_never_sent')).toBe(true);
    await store.flushSessions();
    await resetSessionStoreForTests();
    const restored = (await getSession(summary.id))!;
    expect(store.autoCompactionReady({ ...restored, contextTokens: 1_000_000 })).toBe(false);
    await store.appendEvent(summary.id, { time: 2, source: 'extension', kind: 'turn_start', turnId: 'next' });
    expect(store.autoCompactionReady({ ...(await getSession(summary.id))!, contextTokens: 1_000_000 })).toBe(true);
  });

  it.each([false, true])('keeps an explicit automatic cancellation after a handoff turn across restart (handoff=%s)', async handoffStarted => {
    const summary = await createSession({ title: 'cancel automatic handoff', conversationId: CHAT_A });
    await store.appendEvent(summary.id, { time: 1, source: 'extension', kind: 'turn_start', turnId: 'work' });
    const ticket = await openContinuationNow(summary.id, CHAT_A, true);
    if (handoffStarted) {
      await beginContinuationSourceSendNow(ticket.token);
      await dispatchContinuationSourceSendNow(ticket.token);
      await bindContinuationSourceMessageNow(ticket.token, 'handoff-message');
      await store.appendEvent(summary.id, { time: 2, source: 'extension', kind: 'turn_start', turnId: 'handoff' });
    }
    expect(await abortContinuationNow(ticket.token, 'cancelled')).toBe(true);
    expect(await dispatchContinuationSourceSendNow(ticket.token)).toBe(false);
    await store.flushSessions();
    await resetSessionStoreForTests();
    const restored = (await getSession(summary.id))!;
    expect(restored.autoCompactionRefusal).toMatchObject({ conversationId: CHAT_A, turnId: handoffStarted ? 'handoff' : 'work' });
    expect(store.autoCompactionReady({ ...restored, contextTokens: 1_000_000 })).toBe(false);
    await store.appendEvent(summary.id, { time: 3, source: 'extension', kind: 'turn_end', turnId: handoffStarted ? 'handoff' : 'work', outcome: 'completed' });
    expect(store.autoCompactionReady({ ...(await getSession(summary.id))!, contextTokens: 1_000_000 })).toBe(false);
    await store.appendEvent(summary.id, { time: 4, source: 'extension', kind: 'turn_start', turnId: 'new-request' });
    expect(store.autoCompactionReady({ ...(await getSession(summary.id))!, contextTokens: 1_000_000 })).toBe(true);
  });

  it('does not add an automatic refusal when cancelling a manual handoff', async () => {
    const { sessionId, token } = await readyContinuation();
    expect(await abortContinuationNow(token, 'cancelled')).toBe(true);
    expect((await getSession(sessionId))?.autoCompactionRefusal).toBeUndefined();
  });

  it('retains the automatic ticket if its cancellation refusal cannot be persisted', async () => {
    const summary = await createSession({ title: 'cancel write failure', conversationId: CHAT_A });
    const ticket = await openContinuationNow(summary.id, CHAT_A, true);
    vi.spyOn(store, 'refuseAutomaticCompactionNow').mockRejectedValueOnce(new Error('disk full'));
    await expect(abortContinuationNow(ticket.token, 'cancelled')).rejects.toThrow('disk full');
    expect(continuationForSession(summary.id)?.token).toBe(ticket.token);
    expect(await abortContinuationNow(ticket.token, 'cancelled')).toBe(true);
  });

  it('does not let a late handoff write revive a cancelled continuation', async () => {
    const summary = await createSession({ title: 'late handoff', conversationId: CHAT_A });
    const ticket = await openContinuationNow(summary.id, CHAT_A);
    const handoffs = await import('../src/main/session/handoff.js');
    const prepare = handoffs.prepareHandoff;
    let entered = false;
    let release = (): void => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(handoffs, 'prepareHandoff').mockImplementationOnce(async input => {
      entered = true;
      await held;
      return prepare(input);
    });
    const capture = attachSummary(ticket.token, SAMPLE_BRIEF);
    await vi.waitFor(() => expect(entered).toBe(true));
    expect(await abortContinuationNow(ticket.token, 'cancelled')).toBe(true);
    release();
    expect(await capture).toBeNull();
    expect(continuationByToken(ticket.token)).toMatchObject({ state: 'aborted', handoffId: null });
    expect(await claimContinuationNow(ticket.token, 'late-page')).toBeNull();
  });

  it('aborts only while the source checkpoint still proves no prompt was sent', async () => {
    const untouched = await createSession({ title: 'untouched source', conversationId: CHAT_A });
    const untouchedContinuation = await openContinuationNow(untouched.id, CHAT_A, true);
    expect(await abortContinuationSourceBeforeSendNow(untouchedContinuation.token, 'handoff_never_sent')).toBe(true);
    expect(continuationByToken(untouchedContinuation.token)).toMatchObject({
      state: 'aborted',
      error: 'handoff_never_sent'
    });

    const claimed = await createSession({ title: 'claimed source', conversationId: CHAT_B });
    const claimedContinuation = await openContinuationNow(claimed.id, CHAT_B, true);
    expect((await beginContinuationSourceSendNow(claimedContinuation.token))?.allowed).toBe(true);
    expect(await abortContinuationSourceBeforeSendNow(claimedContinuation.token, 'handoff_never_sent')).toBe(true);
    expect(continuationByToken(claimedContinuation.token)?.state).toBe('aborted');

    const armed = await createSession({ title: 'armed source', conversationId: CHAT_C });
    const armedContinuation = await openContinuationNow(armed.id, CHAT_C, true);
    expect((await beginContinuationSourceSendNow(armedContinuation.token))?.allowed).toBe(true);
    expect(await dispatchContinuationSourceSendNow(armedContinuation.token)).toBe(true);
    expect(await abortContinuationSourceBeforeSendNow(armedContinuation.token, 'handoff_never_sent')).toBe(false);
    expect(continuationByToken(armedContinuation.token)).toMatchObject({
      state: 'awaiting-summary',
      sourceSend: { state: 'dispatched-unresolved' }
    });
  });

  it('does not steal a dispatched source click for recorded-history recovery', async () => {
    const summary = await createSession({ title: 'source click already authorized', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);
    expect((await beginContinuationSourceSendNow(opened.token))?.allowed).toBe(true);
    expect(await dispatchContinuationSourceSendNow(opened.token, 'prior-user-message')).toBe(true);

    await expect(attachRecordedRecoveryNow(summary.id, CHAT_A, SAMPLE_BRIEF)).rejects.toThrow('source_send_in_progress');
    expect(continuationByToken(opened.token)).toMatchObject({
      state: 'awaiting-summary', sourceSend: { state: 'dispatched-unresolved' }, handoffReason: 'compact and resume'
    });
    expect(await handoffCount(summary.id)).toBe(0);

    expect(await bindContinuationSourceMessageNow(opened.token, 'accepted-source-prompt')).toBe(true);
    const recovered = await attachRecordedRecoveryNow(summary.id, CHAT_A, SAMPLE_BRIEF);
    expect(recovered).toMatchObject({
      token: opened.token, state: 'awaiting-chat', sourceSend: { state: 'sent', messageId: 'accepted-source-prompt' },
      handoffReason: 'maximum length recovery'
    });
    expect(await handoffCount(summary.id)).toBe(1);
  });

  it('keeps local recovery ownership durable when saving its handoff fails, and allows a later retry', async () => {
    const summary = await createSession({ title: 'retry local recovery', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);
    vi.spyOn(store, 'saveHandoff').mockRejectedValueOnce(new Error('disk full'));

    await expect(attachRecordedRecoveryNow(summary.id, CHAT_A, SAMPLE_BRIEF)).rejects.toThrow('disk full');
    expect(continuationByToken(opened.token)).toMatchObject({
      state: 'awaiting-summary', sourceSend: { state: 'sent', messageId: null }, handoffReason: 'maximum length recovery'
    });
    const durable = snapshotContinuations();
    await restoreContinuations(durable);
    expect(continuationByToken(opened.token)).toMatchObject({
      state: 'awaiting-summary', sourceSend: { state: 'sent', messageId: null }, handoffReason: 'maximum length recovery'
    });

    const recovered = await attachRecordedRecoveryNow(summary.id, CHAT_A, SAMPLE_BRIEF);
    expect(recovered).toMatchObject({ token: opened.token, state: 'awaiting-chat', handoffReason: 'maximum length recovery' });
    expect(await handoffCount(summary.id)).toBe(1);
  });

  it('reuses the exact local recovery packet after a capture WAL failure and restart', async () => {
    const summary = await createSession({ title: 'local recovery WAL retry', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);
    const durable = await import('../src/main/durable.js');
    await expect(attachRecordedRecoveryNow(summary.id, CHAT_A, SAMPLE_BRIEF, null, undefined, () => {
      vi.spyOn(durable, 'writeDurableNow').mockRejectedValueOnce(new Error('capture WAL rejected'));
    })).rejects.toThrow('capture WAL rejected');
    expect((await getSession(summary.id))?.lastHandoffId).toBeNull();
    expect(continuationByToken(opened.token)).toMatchObject({
      state: 'awaiting-summary', handoffReason: 'maximum length recovery', handoffId: null
    });
    const [filename] = await fs.readdir(path.join(sessionsRoot(), summary.id, 'handoffs'));
    const id = filename!.replace(/\.json$/, '');
    const prepared = await store.readHandoff(summary.id, id);
    const snapshot = snapshotContinuations();
    resetContinuationsForTests();
    await restoreContinuations(snapshot);

    // A delayed source-page response must not claim the locally prepared packet.
    expect(await attachSummary(opened.token, SAMPLE_BRIEF)).toBeNull();
    const recovered = await attachRecordedRecoveryNow(summary.id, CHAT_A, SAMPLE_BRIEF + '\nLater journal text.');
    expect(recovered).toMatchObject({
      token: opened.token, state: 'awaiting-chat', handoffReason: 'maximum length recovery',
      handoffId: id
    });
    expect(await handoffCount(summary.id)).toBe(1);
    expect(await store.readHandoff(summary.id, id)).toEqual(prepared);
    expect(await store.readEvents(summary.id, { kinds: ['handoff'] })).toEqual([
      expect.objectContaining({ kind: 'handoff', reason: 'maximum length recovery', continuation: opened.token })
    ]);
  });

  it('does not let a delayed ordinary capture cross the local source fence', async () => {
    const summary = await createSession({ title: 'competing handoff capture', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);
    let entered = false;
    let release = (): void => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    const recovery = attachRecordedRecoveryNow(summary.id, CHAT_A, SAMPLE_BRIEF, null, async (_entry, commit) => {
      entered = true;
      await held;
      return commit();
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    const ordinary = attachSummary(opened.token, SAMPLE_BRIEF + '\nOrdinary source response.');
    release();
    expect(await ordinary).toBeNull();
    const recovered = await recovery;
    expect(recovered).toMatchObject({
      token: opened.token, state: 'awaiting-chat', handoffReason: 'maximum length recovery'
    });
    expect((await store.readHandoff(summary.id, recovered!.handoffId!))?.text).toBe(SAMPLE_BRIEF.trim());
    expect(await handoffCount(summary.id)).toBe(1);
  });

  it('answers a repeated capture with the handoff it already wrote', async () => {
    const summary = await createSession({ title: 'work', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);

    const first = await attachSummary(opened.token, SAMPLE_BRIEF);
    // The connector loses tool results, so the page reports the same finished generation
    // again. That retry must read as the success it is, not as a failure worth another flow.
    const again = await attachSummary(opened.token, SAMPLE_BRIEF);

    expect(first).not.toBeNull();
    expect(again?.id).toBe(first?.id);
    expect(await handoffCount(summary.id)).toBe(1);
  });

  it('writes one handoff even when two captures race', async () => {
    const summary = await createSession({ title: 'work', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);

    // Both see `awaiting-summary` before either write lands. Without a lock taken before the
    // first await, both would write, and the second brief would silently win.
    const [first, second] = await Promise.all([
      attachSummary(opened.token, SAMPLE_BRIEF),
      attachSummary(opened.token, SAMPLE_BRIEF)
    ]);

    expect(first?.id).toBe(second?.id);
    expect(await handoffCount(summary.id)).toBe(1);
  });

  it('gives every waiter the same retryable answer when the write fails', async () => {
    const summary = await createSession({ title: 'work', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);
    const spy = vi.spyOn(store, 'saveHandoff').mockRejectedValueOnce(new Error('disk full'));

    // The duplicate joins the attempt already in flight. It must not receive a rejected
    // promise for a step that simply has to be done again.
    const both = await Promise.all([
      attachSummary(opened.token, SAMPLE_BRIEF),
      attachSummary(opened.token, SAMPLE_BRIEF)
    ]);
    expect(both).toEqual([null, null]);

    spy.mockRestore();
    expect(await attachSummary(opened.token, SAMPLE_BRIEF)).not.toBeNull();
    expect(await handoffCount(summary.id)).toBe(1);
  });

  it.each([false, true])('reuses the exact prepared handoff after WAL failure (restart=%s)', async restart => {
    const summary = await createSession({ title: 'work', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);
    const durable = await import('../src/main/durable.js');
    vi.spyOn(durable, 'writeDurableNow').mockRejectedValueOnce(new Error('continuation state disk full'));

    // The handoff file write succeeds; only the semantic continuation transition fails. A
    // failed compaction must remain invisible as the session's "latest handoff", otherwise a
    // fresh chat can recover a brief this transaction explicitly rejected.
    expect(await attachSummary(opened.token, SAMPLE_BRIEF)).toBeNull();
    expect(continuationForSession(summary.id)?.state).toBe('awaiting-summary');
    expect((await getSession(summary.id))?.lastHandoffId).toBeNull();
    const [filename] = await fs.readdir(path.join(sessionsRoot(), summary.id, 'handoffs'));
    const id = filename!.replace(/\.json$/, '');
    const prepared = await store.readHandoff(summary.id, id);
    expect(prepared?.provenance).toMatchObject({
      sourceConversationId: CHAT_A, sourceGeneration: 1,
      continuationId: handoffContinuationId(opened.token)
    });
    expect(await handoffCount(summary.id)).toBe(1);
    expect(await attachRecordedRecoveryNow(summary.id, CHAT_A, SAMPLE_BRIEF)).toBeNull();
    if (restart) {
      const snapshot = snapshotContinuations();
      resetContinuationsForTests();
      await restoreContinuations(snapshot);
    }
    const retry = await attachSummary(opened.token, SAMPLE_BRIEF + '\nDifferent observed text.');
    expect(retry).toEqual(prepared);
    expect(await handoffCount(summary.id)).toBe(1);
    expect((await getSession(summary.id))?.lastHandoffId).toBe(id);
    expect((await store.readEvents(summary.id, { kinds: ['handoff'] }))).toHaveLength(1);
  });

  it('refuses to overwrite a prepared handoff whose provenance cannot be established', async () => {
    const summary = await createSession({ title: 'prepared provenance', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);
    const durable = await import('../src/main/durable.js');
    vi.spyOn(durable, 'writeDurableNow').mockRejectedValueOnce(new Error('WAL rejected'));
    expect(await attachSummary(opened.token, SAMPLE_BRIEF)).toBeNull();
    const [filename] = await fs.readdir(path.join(sessionsRoot(), summary.id, 'handoffs'));
    const target = path.join(sessionsRoot(), summary.id, 'handoffs', filename!);
    const prepared = JSON.parse(await fs.readFile(target, 'utf8'));
    prepared.provenance.sourceTurnId = 'another-turn';
    const damaged = JSON.stringify(prepared);
    await fs.writeFile(target, damaged);

    expect(await attachSummary(opened.token, SAMPLE_BRIEF)).toBeNull();
    expect(await fs.readFile(target, 'utf8')).toBe(damaged);
    expect((await getSession(summary.id))?.lastHandoffId).toBeNull();
    expect(await handoffCount(summary.id)).toBe(1);
  });

  it('syncs the complete handoff file before publishing its final name', async () => {
    const summary = await createSession({ title: 'durable handoff file', conversationId: CHAT_A });
    const originalOpen = fs.open.bind(fs);
    const originalRename = fs.rename.bind(fs);
    const order: string[] = [];
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      const writeFile = handle.writeFile.bind(handle);
      const sync = handle.sync.bind(handle);
      const close = handle.close.bind(handle);
      Object.defineProperty(handle, 'writeFile', { configurable: true, value: async (...writeArgs: Parameters<typeof handle.writeFile>) => {
        order.push('write');
        return writeFile(...writeArgs);
      } });
      Object.defineProperty(handle, 'sync', { configurable: true, value: async () => {
        order.push('sync');
        return sync();
      } });
      Object.defineProperty(handle, 'close', { configurable: true, value: async () => {
        order.push('close');
        return close();
      } });
      return handle;
    });
    vi.spyOn(fs, 'rename').mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
      order.push('rename');
      return originalRename(...args);
    });

    await prepareHandoff({ sessionId: summary.id, text: SAMPLE_BRIEF });
    expect(order).toEqual(['write', 'sync', 'close', 'rename']);
  });

  it('does not rename or leave a temporary handoff when syncing its bytes fails', async () => {
    const summary = await createSession({ title: 'failed handoff sync', conversationId: CHAT_A });
    const originalOpen = fs.open.bind(fs);
    const rename = vi.spyOn(fs, 'rename');
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      Object.defineProperty(handle, 'sync', { configurable: true, value: async () => { throw new Error('handoff sync failed'); } });
      return handle;
    });

    await expect(prepareHandoff({ sessionId: summary.id, text: SAMPLE_BRIEF })).rejects.toThrow('handoff sync failed');
    expect(rename).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(sessionsRoot(), summary.id, 'handoffs'))).toEqual([]);
  });

  it('repairs a handoff event after a crash between continuation WAL commit and session publication', async () => {
    const summary = await createSession({ title: 'work', conversationId: CHAT_A });
    const recoveryToken = 'recovery-handoff-token';
    const prepared = await prepareHandoff({
      sessionId: summary.id,
      text: SAMPLE_BRIEF,
      continuationToken: recoveryToken,
      sourceConversationId: CHAT_A
    });
    expect((await getSession(summary.id))?.lastHandoffId).toBeNull();

    // This is the exact durable state after the continuation WAL landed but before the
    // following session handoff event could be appended. Recovery must publish that event
    // once, rather than losing handoff discovery or aborting a semantically committed capture.
    await restoreContinuations({
      version: 1,
      savedAt: Date.now(),
      entries: [
        {
          token: recoveryToken,
          sessionId: summary.id,
          from: CHAT_A,
          to: null,
          openedAt: Date.now(),
          state: 'awaiting-chat',
          summary: SAMPLE_BRIEF,
          handoffId: prepared.id,
          claimedBy: null,
          armed: true,
          error: null
        }
      ]
    });

    expect((await getSession(summary.id))?.lastHandoffId).toBe(prepared.id);
    // Idempotent recovery must not append a second handoff event or reorder the timeline.
    await restoreContinuations({
      version: 1,
      savedAt: Date.now(),
      entries: [
        {
          token: recoveryToken,
          sessionId: summary.id,
          from: CHAT_A,
          to: null,
          openedAt: Date.now(),
          state: 'awaiting-chat',
          summary: SAMPLE_BRIEF,
          handoffId: prepared.id,
          claimedBy: null,
          armed: true,
          error: null
        }
      ]
    });
    const handoffEvents = (await store.readEvents(summary.id, { kinds: ['handoff'] })).filter(
      (event) => event.kind === 'handoff' && event.handoffId === prepared.id
    );
    expect(handoffEvents).toHaveLength(1);
  });

  it('stores a non-authority transaction fingerprint instead of the continuation token in provenance', async () => {
    const summary = await createSession({ title: 'provenance', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);
    const handoff = await attachSummary(opened.token, SAMPLE_BRIEF);

    expect(handoff).toMatchObject({
      version: 1,
      sessionId: summary.id,
      provenance: {
        sourceConversationId: CHAT_A,
        sourceGeneration: 1,
        sourceTurnId: null,
        continuationId: handoffContinuationId(opened.token)
      }
    });
    const disk = JSON.parse(
      await fs.readFile(path.join(sessionsRoot(), summary.id, 'handoffs', `${handoff!.id}.json`), 'utf8')
    ) as { provenance: { continuationId: string } };
    expect(disk.provenance.continuationId).not.toBe(opened.token);
  });

  it('aborts a pre-commit restart when the saved handoff belongs to another continuation', async () => {
    const now = Date.now();
    const summary = await createSession({ title: 'provenance mismatch', conversationId: CHAT_A });
    const first = await openContinuationNow(summary.id, CHAT_A);
    const handoff = await attachSummary(first.token, SAMPLE_BRIEF);
    expect(handoff).not.toBeNull();
    const saved = snapshotContinuations();

    resetContinuationsForTests();
    const wrongToken = 'different-transaction-token';
    await restoreContinuations({
      ...saved,
      entries: saved.entries.map(entry => ({
        ...entry,
        token: wrongToken,
        openedAt: now,
        touchedAt: now
      }))
    });

    expect(continuationByToken(wrongToken)).toMatchObject({
      state: 'aborted',
      error: 'The saved handoff belongs to a different continuation.'
    });
    expect(await attachedChat(summary.id)).toBe(CHAT_A);
  });

  it('keeps a durable committed rebind when handoff provenance is corrupt, without repairing it from that file', async () => {
    const summary = await createSession({ title: 'committed provenance mismatch', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);
    const handoff = await attachSummary(opened.token, SAMPLE_BRIEF);
    expect(handoff).not.toBeNull();
    expect(await store.rebindSession(summary.id, CHAT_A, CHAT_B)).toBe(true);
    const saved = snapshotContinuations();

    resetContinuationsForTests();
    const wrongToken = 'committed-wrong-token';
    await restoreContinuations({
      ...saved,
      entries: saved.entries.map(entry => ({
        ...entry,
        token: wrongToken,
        state: 'committed' as const,
        to: CHAT_B,
        claimedBy: CHAT_B
      }))
    });

    expect(continuationByToken(wrongToken)?.state).toBe('committed');
    expect(await attachedChat(summary.id)).toBe(CHAT_B);
    expect((await getSession(summary.id))?.lastCommittedResumeHandoffId).toBeNull();
  });

  it('keeps the first brief when a re-observation differs, and still reports success', async () => {
    const summary = await createSession({ title: 'work', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);
    const first = await attachSummary(opened.token, SAMPLE_BRIEF);

    const again = await attachSummary(opened.token, `${SAMPLE_BRIEF}

(re-rendered slightly differently)`);

    expect(again?.id).toBe(first?.id);
    expect(again?.text).toBe(first?.text);
    expect(await handoffCount(summary.id)).toBe(1);
  });

  it('refuses an empty or interrupted answer and stays in chat A', async () => {
    const summary = await createSession({ title: 'work', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A);

    expect(await attachSummary(opened.token, '   ')).toBeNull();
    expect(continuationForSession(summary.id)?.state).toBe('awaiting-summary');
    expect(await claimContinuationNow(opened.token, 'tab-1')).toBeNull();
    expect(await attachedChat(summary.id)).toBe(CHAT_A);
  });
});

describe('claiming', () => {
  it('serves one claimant and refuses a second', async () => {
    const { token } = await readyContinuation();

    expect((await claimContinuationNow(token, 'tab-1'))?.summary).toContain(SAMPLE_BRIEF);
    expect(await claimContinuationNow(token, 'tab-2')).toBeNull();
    expect((await claimContinuationNow(token, 'tab-1'))?.summary).toContain(SAMPLE_BRIEF);
  });

  it('does not move the state backwards while a commit is in flight', async () => {
    const { sessionId, token } = await readyContinuation();
    await claimContinuationNow(token, 'tab-1');

    // Hold the durable write open, so the commit is provably mid-flight.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const real = store.rebindSession;
    const spy = vi.spyOn(store, 'rebindSession').mockImplementation(async (...args) => {
      await held;
      return real(...args);
    });

    const commit = commitContinuation(token, CHAT_B);
    await Promise.resolve();
    expect(continuationForSession(sessionId)?.state).toBe('committing');

    // The retrying claimant wants its brief; what it must not get is the state put back to
    // `claimed`, which was the one way a second commit could enter behind the first.
    expect((await claimContinuationNow(token, 'tab-1'))?.summary).toContain(SAMPLE_BRIEF);
    expect(continuationForSession(sessionId)?.state).toBe('committing');
    const second = await commitContinuation(token, 'chat-c');
    expect(second).toBe(false);

    release();
    expect(await commit).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await attachedChat(sessionId)).toBe(CHAT_B);
  });
});

describe('committing', () => {
  it('moves the session, its history, workspace and saved Goal objective together', async () => {
    const { sessionId, token } = await readyContinuation();
    const before = await sessionForConversation(CHAT_A);
    expect(before).toBe(sessionId);
    setWorkspaceFor(`chat:${CHAT_A}`, { virtual: '/workspace/project', real: dir });
    setGoalObjective(CHAT_A, 'finish the overnight release');
    await setGoalSwitchNow(CHAT_A, 'loop', true, true);
    restoreGoalReplies({ version: 1, savedAt: Date.now(), replies: [{ conversationId: CHAT_A,
      sessionId, replyId: 'source-final', turnId: 'source-turn', eventSeq: 1, acceptedAt: Date.now(), state: 'pending' }] });
    await claimContinuationNow(token, 'tab-1');
    const committedHandoffId = continuationForSession(sessionId)?.handoffId;

    expect(await commitContinuation(token, CHAT_B)).toBe(true);

    const moved = await getSession(sessionId);
    expect(moved?.conversationId).toBe(CHAT_B);
    expect(moved?.lastCommittedResumeHandoffId).toBe(committedHandoffId);
    // Same durable session, with chat A kept as lineage rather than replaced.
    expect(moved?.chatIds).toEqual([CHAT_A, CHAT_B]);
    // The context meter is per attached chat, or the next turn would re-compact immediately.
    expect(moved?.contextTokens).toBe(0);
    expect(await sessionForConversation(CHAT_B)).toBe(sessionId);
    expect(workspaceEntries().map((held) => held.key)).toEqual([`chat:${CHAT_B}`]);
    expect(goalObjectiveFor(CHAT_A)).toBe('');
    expect(goalObjectiveFor(CHAT_B)).toBe('finish the overnight release');
    expect(goalSwitchFor(CHAT_B)).toMatchObject({ enabled: true, mode: 'loop', afterTurn: true });
    expect(goalSwitchFor(CHAT_A).own).toBe(false);
    expect(goalPendingReplyFor(CHAT_A)).toBeNull();
    expect(goalPendingReplyFor(CHAT_B)).toBeNull();
    // An app start replays this committed handoff. With the broker's hooks installed, as the app
    // installs them, a chat that never led sub-agents has nothing to warn about (2026-10-06:
    // every start warned "recovered without a broker prime repair hook" per kept handoff).
    const { getLog } = await import('../src/main/logger.js');
    const { primeFleetIn } = await import('../src/main/agents.js');
    setContinuationRecoveryHooks({ repairPrimeTransfer: repairPrimeConversationAfterRecovery, hasPrimeFleet: primeFleetIn });
    const logged = getLog().length;
    await restoreContinuations(snapshotContinuations());
    expect(getLog().slice(logged).filter(entry => /prime repair hook|fleet is still led/.test(entry.message))).toEqual([]);
    expect(goalSwitchFor(CHAT_B)).toMatchObject({ enabled: true, mode: 'loop', afterTurn: true });
  });

  it('refuses a chat B that is not a distinct conversation', async () => {
    const { sessionId, token } = await readyContinuation();
    await claimContinuationNow(token, 'tab-1');

    expect(await commitContinuation(token, '')).toBe(false);
    expect(await commitContinuation(token, CHAT_A)).toBe(false);
    expect(await attachedChat(sessionId)).toBe(CHAT_A);
  });

  it('leaves the session in chat A when the durable write fails, and stays retryable', async () => {
    const { sessionId, token } = await readyContinuation();
    await claimContinuationNow(token, 'tab-1');
    const committedHandoffId = continuationForSession(sessionId)?.handoffId;
    const spy = vi.spyOn(store, 'rebindSession').mockResolvedValueOnce(false);

    expect(await commitContinuation(token, CHAT_B)).toBe(false);
    expect(await attachedChat(sessionId)).toBe(CHAT_A);
    expect((await getSession(sessionId))?.lastCommittedResumeHandoffId).toBeNull();
    expect(continuationForSession(sessionId)?.state).toBe('claimed');
    expect(workspaceEntries()).toEqual([]);

    spy.mockRestore();
    expect(await commitContinuation(token, CHAT_B)).toBe(true);
    expect(await attachedChat(sessionId)).toBe(CHAT_B);
    expect((await getSession(sessionId))?.lastCommittedResumeHandoffId).toBe(committedHandoffId);
  });

  it('treats a repeated ack as the commit that already landed', async () => {
    const { sessionId, token } = await readyContinuation();
    await claimContinuationNow(token, 'tab-1');

    expect(await commitContinuation(token, CHAT_B)).toBe(true);
    expect(await commitContinuation(token, CHAT_B)).toBe(true);
    expect((await getSession(sessionId))?.chatIds).toEqual([CHAT_A, CHAT_B]);
  });

  it('records the sent resume message of the committed chat when its first call committed first', async () => {
    // 2026-09-30, live: B's first attributed tool call committed the resume 50 ms before the
    // page reported the message it typed, and the report was refused as a conflict. Without
    // it the feed knows no resume boundary, and A's reload notice sat above B's first message.
    const { token } = await readyContinuation();
    await claimContinuationNow(token, 'tab-1');
    expect((await beginContinuationDestinationSendNow(token))?.allowed).toBe(true);
    expect(await dispatchContinuationDestinationSendNow(token)).toBe(true);
    expect(await commitContinuation(token, CHAT_B)).toBe(true);

    expect(await bindContinuationDestinationMessageNow(token, CHAT_A, 'resume-message-b')).toBe(false);
    expect(await bindContinuationDestinationMessageNow(token, 'some-other-chat', 'resume-message-b')).toBe(false);
    expect(await bindContinuationDestinationMessageNow(token, CHAT_B, 'resume-message-b')).toBe(true);
    expect(continuationByToken(token)).toMatchObject({
      state: 'committed',
      destinationSend: { state: 'sent', conversationId: CHAT_B, messageId: 'resume-message-b' }
    });
    // Once recorded it is the proof, and a different message is still a conflict.
    expect(await bindContinuationDestinationMessageNow(token, CHAT_B, 'another-message')).toBe(false);
  });

  it('hands an armed replacement dispatch back on proof that nothing left the page, never once sent', async () => {
    // 2026-09-02: the brief landed in the replacement chat and the user's Escape emptied the
    // composer in the same instant. The armed dispatch then sat for its six hours.
    const { token } = await readyContinuation();
    await claimContinuationNow(token, 'tab-1');
    expect((await beginContinuationDestinationSendNow(token))?.allowed).toBe(true);
    expect(await dispatchContinuationDestinationSendNow(token)).toBe(true);
    expect((await beginContinuationDestinationSendNow(token))?.allowed).toBe(false);

    expect(await releaseContinuationDestinationSendNow(token)).toBe(true);
    expect(continuationByToken(token)).toMatchObject({
      state: 'awaiting-chat',
      destinationSend: { state: 'not-attempted' }
    });
    // A fresh command claims what the retired one held; the release is what makes that legal.
    expect(await claimContinuationNow(token, 'cmd-2')).not.toBeNull();
    expect((await beginContinuationDestinationSendNow(token))?.allowed).toBe(true);
    expect(await dispatchContinuationDestinationSendNow(token)).toBe(true);
    expect(await bindContinuationDestinationMessageNow(token, CHAT_B, 'resume-message-b')).toBe(true);
    // Sent is past the point of no return: the marked message or a cancel ends it, not a page.
    expect(await releaseContinuationDestinationSendNow(token)).toBe(false);
    expect(continuationByToken(token)?.destinationSend.state).toBe('sent');
    expect(await releaseContinuationDestinationSendNow('0000000000000000000000000000dead')).toBe(false);
  });

  it.each(['unattempted', 'attempted', 'dispatched', 'sent'])('command retirement only releases its own unattempted claim (%s)', async state => {
    const { token } = await readyContinuation();
    await claimContinuationNow(token, 'old-command');
    expect(await releaseContinuationDestinationSendNow(token, 'foreign-command')).toBe(false);
    if (state !== 'unattempted') await beginContinuationDestinationSendNow(token);
    if (state === 'dispatched' || state === 'sent') await dispatchContinuationDestinationSendNow(token);
    if (state === 'sent') await bindContinuationDestinationMessageNow(token, CHAT_B, 'exact-resume-message');
    const before = snapshotContinuations();
    expect(await releaseContinuationDestinationSendNow(token, 'old-command')).toBe(state === 'unattempted');
    if (state === 'unattempted') {
      expect(await claimContinuationNow(token, 'new-command')).not.toBeNull();
      expect(await releaseContinuationDestinationSendNow(token, 'old-command')).toBe(false);
      expect(snapshotContinuations().entries.find(row => row.token === token)?.claimedBy).toBe('new-command');
    } else expect(snapshotContinuations().entries).toEqual(before.entries);
  });

  it('retains the old claimant when retiring its claim cannot be saved', async () => {
    const { token } = await readyContinuation();
    await claimContinuationNow(token, 'old-command');
    const durable = await import('../src/main/durable.js');
    vi.spyOn(durable, 'writeDurableNow').mockRejectedValueOnce(new Error('disk full'));
    await expect(releaseContinuationDestinationSendNow(token, 'old-command')).rejects.toThrow('disk full');
    expect(snapshotContinuations().entries.find(row => row.token === token)?.claimedBy).toBe('old-command');
    expect(await claimContinuationNow(token, 'new-command')).toBeNull();
  });

  it('re-proves the exact destination message after the continuation already committed', async () => {
    const { token } = await readyContinuation();
    await claimContinuationNow(token, 'tab-1');
    expect((await beginContinuationDestinationSendNow(token))?.allowed).toBe(true);
    expect(await dispatchContinuationDestinationSendNow(token)).toBe(true);
    expect(await bindContinuationDestinationMessageNow(token, CHAT_B, 'resume-message-b')).toBe(true);
    expect(await commitContinuation(token, CHAT_B)).toBe(true);

    // A reloaded replacement document has lost its page-local proof, but the WAL still names
    // the exact message that committed B. Reading that exact tuple back is safe and idempotent;
    // any other chat or message remains a contradiction.
    expect(await bindContinuationDestinationMessageNow(token, CHAT_B, 'resume-message-b')).toBe(true);
    expect(await bindContinuationDestinationMessageNow(token, CHAT_C, 'resume-message-b')).toBe(false);
    expect(await bindContinuationDestinationMessageNow(token, CHAT_B, 'other-message')).toBe(false);
  });
});

describe('the commit lock', () => {
  it('keeps a commit behind an earlier automatic cancellation until its refusal is durable', async () => {
    const summary = await createSession({ title: 'cancel before commit', conversationId: CHAT_A });
    const ticket = await openContinuationNow(summary.id, CHAT_A, true);
    await attachSummary(ticket.token, SAMPLE_BRIEF);
    await claimContinuationNow(ticket.token, 'tab-1');
    const refuse = store.refuseAutomaticCompactionNow;
    let entered = false;
    let release = (): void => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(store, 'refuseAutomaticCompactionNow').mockImplementationOnce(async (...args) => {
      entered = true;
      await held;
      return refuse(...args);
    });
    const cancel = abortContinuationNow(ticket.token, 'cancelled');
    await vi.waitFor(() => expect(entered).toBe(true));
    const commit = commitContinuation(ticket.token, CHAT_B);
    release();
    expect(await cancel).toBe(true);
    expect(await commit).toBe(false);
    expect(await attachedChat(summary.id)).toBe(CHAT_A);
    expect(continuationByToken(ticket.token)?.state).toBe('aborted');
  });

  it('does not cancel a commit while its staged intent is still being written', async () => {
    const { sessionId, token } = await readyContinuation();
    await claimContinuationNow(token, 'tab-1');
    const durable = await import('../src/main/durable.js');
    const real = durable.writeDurableNow;
    let entered = false;
    let release = (): void => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (...args) => {
      entered = true;
      await held;
      return real(...args);
    });
    const commit = commitContinuation(token, CHAT_B);
    await vi.waitFor(() => expect(entered).toBe(true));
    const cancel = abortContinuationNow(token, 'cancelled');
    release();
    expect(await commit).toBe(true);
    expect(await cancel).toBe(false);
    expect(continuationByToken(token)?.state).toBe('committed');
    expect(await attachedChat(sessionId)).toBe(CHAT_B);
  });

  /** Runs `body` while the durable write is suspended, then lets the commit finish. */
  async function duringDurableWrite(
    token: string,
    to: string,
    body: () => void | Promise<void>
  ): Promise<boolean> {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const real = store.rebindSession;
    vi.spyOn(store, 'rebindSession').mockImplementation(async (...args) => {
      await held;
      return real(...args);
    });
    const commit = commitContinuation(token, to);
    await Promise.resolve();
    await body();
    release();
    return commit;
  }

  it('cannot be aborted once the durable write has started', async () => {
    const { sessionId, token } = await readyContinuation();
    await claimContinuationNow(token, 'tab-1');

    const committed = await duringDurableWrite(token, CHAT_B, () => {
      // An abort here would clear the frozen prime handover under a write that is still
      // going to land — the split this transaction exists to make impossible.
      expect(abortContinuation(token, 'user changed their mind')).toBe(false);
    });

    expect(committed).toBe(true);
    expect(await attachedChat(sessionId)).toBe(CHAT_B);
  });

  it('is not swept away by a lookup that happens to cross the deadline', async () => {
    vi.useFakeTimers();
    const { sessionId, token } = await readyContinuation();
    await claimContinuationNow(token, 'tab-1');

    const committed = await duringDurableWrite(token, CHAT_B, () => {
      vi.setSystemTime(Date.now() + CONTINUATION_TTL_MS + 1_000);
      // Any passing lookup runs the sweep. It must not expire a commit already in flight.
      continuationForSession(sessionId);
    });

    expect(committed).toBe(true);
    expect(await attachedChat(sessionId)).toBe(CHAT_B);
  });
});

describe('the swarm handover', () => {
  const startSwarm = (conversationId: string): void => {
    spawn({ workers: [{ task: 'read the tests' }], caller: { conversationId } });
  };

  it('adopts a pending continuation when its prime fleet starts after the compact ticket', async () => {
    // Production timeline: the durable continuation existed 17 seconds before
    // the prime/worker run was created. That run must inherit the still-open
    // handover, rather than vetoing the eventual destination session rebind.
    const session = await createSession({ title: 'late prime', conversationId: CHAT_A });
    const opened = await openContinuationNow(session.id, CHAT_A, true);
    startSwarm(CHAT_A);
    expect(bindConversation('worker-1', 'worker-late-prime')).toBe(true);
    finishAgent({ conversationId: 'worker-late-prime' }, 'work finished, available to revive');
    expect(releaseQuiescentRun()).toBe(true);
    expect(swarmRunning()).toBe(false);
    await attachSummary(opened.token, SAMPLE_BRIEF);
    await claimContinuationNow(opened.token, 'replacement-tab');
    expect(freezePrimeTransfer(CHAT_A)).toBe('frozen');
    expect(await commitContinuation(opened.token, CHAT_B)).toBe(true);
    expect(await attachedChat(session.id)).toBe(CHAT_B);
    // An entirely parked family has no active prime incarnation. Its durable
    // owner is proved by the worker history projected to B, not primeConversation().
    expect(swarmStateForCaller({ conversationId: CHAT_B }).agents.find(a => a.id === 'worker-1'))
      .toMatchObject({ state: 'sleeping', conversationId: 'worker-late-prime' });
  });

  it('does not arm a different conversation’s late prime group from the pending ticket', async () => {
    const session = await createSession({ title: 'only A owns this ticket', conversationId: CHAT_A });
    const opened = await openContinuationNow(session.id, CHAT_A, true);
    startSwarm(CHAT_C);
    expect(freezePrimeTransfer(CHAT_C)).toBe('unavailable');
    await attachSummary(opened.token, SAMPLE_BRIEF);
    await claimContinuationNow(opened.token, 'replacement-tab');
    expect(await commitContinuation(opened.token, CHAT_B)).toBe(true);
    expect(await attachedChat(session.id)).toBe(CHAT_B);
    expect(swarmStateForCaller({ conversationId: CHAT_B }).agents).toEqual([]);
    expect(swarmStateForCaller({ conversationId: CHAT_C }).agents.some(agent => agent.id === 'prime')).toBe(true);
  });

  it('moves a parked prime worker history to the replacement chat and revives the exact old worker', async () => {
    const summary = await createSession({ title: 'parked reusable workers', conversationId: CHAT_A });
    startSwarm(CHAT_A);
    expect(bindConversation('worker-1', 'worker-history-chat')).toBe(true);
    finishAgent({ conversationId: 'worker-history-chat' }, 'first piece complete');
    expect(releaseQuiescentRun()).toBe(true);
    expect(swarmRunning()).toBe(false);
    expect(swarmStateForCaller({ conversationId: CHAT_A }).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: true,
      conversationId: 'worker-history-chat'
    });

    const opened = await openContinuationNow(summary.id, CHAT_A);
    await attachSummary(opened.token, SAMPLE_BRIEF);
    await claimContinuationNow(opened.token, 'replacement-tab');
    expect(await commitContinuation(opened.token, CHAT_B)).toBe(true);

    expect(swarmRunning()).toBe(false);
    expect(swarmStateForCaller({ conversationId: CHAT_B }).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: true,
      conversationId: 'worker-history-chat'
    });
    expect(swarmStateForCaller({ conversationId: CHAT_A }).agents).toEqual([]);

    sendMessage({ conversationId: CHAT_B }, 'worker-1', 'continue from the exact chat you already know');
    expect(pendingWorkerRevivals()).toEqual([
      expect.objectContaining({ id: 'worker-1', conversationId: 'worker-history-chat' })
    ]);
  });

  it('carries the same Goal and dormant worker history through repeated overnight resumptions', async () => {
    const summary = await createSession({ title: 'overnight chain', conversationId: CHAT_A });
    setGoalObjective(CHAT_A, 'finish every requested release task overnight');
    startSwarm(CHAT_A);
    expect(bindConversation('worker-1', 'worker-overnight-chat')).toBe(true);
    finishAgent({ conversationId: 'worker-overnight-chat' }, 'sleep until the prime needs me again');
    expect(releaseQuiescentRun()).toBe(true);

    const first = await openContinuationNow(summary.id, CHAT_A);
    await attachSummary(first.token, SAMPLE_BRIEF);
    await claimContinuationNow(first.token, 'replacement-tab-b');
    expect(await commitContinuation(first.token, CHAT_B)).toBe(true);
    expect(goalObjectiveFor(CHAT_A)).toBe('');
    expect(goalObjectiveFor(CHAT_B)).toBe('finish every requested release task overnight');
    expect(swarmStateForCaller({ conversationId: CHAT_B }).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: true,
      conversationId: 'worker-overnight-chat'
    });

    const second = await openContinuationNow(summary.id, CHAT_B);
    await attachSummary(second.token, SAMPLE_BRIEF);
    await claimContinuationNow(second.token, 'replacement-tab-c');
    expect(await commitContinuation(second.token, CHAT_C)).toBe(true);

    expect(goalObjectiveFor(CHAT_B)).toBe('');
    expect(goalObjectiveFor(CHAT_C)).toBe('finish every requested release task overnight');
    expect(swarmStateForCaller({ conversationId: CHAT_A }).agents).toEqual([]);
    expect(swarmStateForCaller({ conversationId: CHAT_B }).agents).toEqual([]);
    expect(swarmStateForCaller({ conversationId: CHAT_C }).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: true,
      conversationId: 'worker-overnight-chat'
    });

    sendMessage({ conversationId: CHAT_C }, 'worker-1', 'wake after the second resume');
    expect(pendingWorkerRevivals()).toEqual([
      expect.objectContaining({ id: 'worker-1', conversationId: 'worker-overnight-chat' })
    ]);
  });

  it('repairs parked worker ownership after a crash between durable session move and projection publish', async () => {
    const summary = await createSession({ title: 'parked crash recovery', conversationId: CHAT_A });
    setGoalObjective(CHAT_A, 'keep the recovery objective attached to this work');
    spawn({
      workers: [{ task: 'reusable recovery history' }, { task: 'terminal recovery history' }],
      caller: { conversationId: CHAT_A }
    });
    expect(bindConversation('worker-1', 'worker-recovery-chat')).toBe(true);
    expect(bindConversation('worker-2', 'worker-recovery-terminal')).toBe(true);
    finishAgent({ conversationId: 'worker-recovery-chat' }, 'ready for later reuse');
    noteAgentContextTokens('worker-recovery-terminal', WORKER_CONTEXT_CEILING_TOKENS);
    finishAgent({ conversationId: 'worker-recovery-terminal' }, 'terminal before crash');
    expect(releaseQuiescentRun()).toBe(true);
    const swarmSnapshot = snapshotSwarm()!;

    const opened = await openContinuationNow(summary.id, CHAT_A);
    await attachSummary(opened.token, SAMPLE_BRIEF);
    await claimContinuationNow(opened.token, 'replacement-tab');
    const continuationSnapshot = snapshotContinuations();
    const saved = continuationSnapshot.entries.find((entry) => entry.token === opened.token)!;
    saved.state = 'committing';
    saved.to = CHAT_B;

    // This is the exact crash boundary continuation recovery is designed for: durable session
    // authority already says B, but the in-memory worker ownership projection still says A.
    expect(await store.rebindSession(summary.id, CHAT_A, CHAT_B)).toBe(true);
    expect((await getSession(summary.id))?.lastCommittedResumeHandoffId).toBeNull();
    resetAgentsForTests();
    restoreSwarm(swarmSnapshot);
    resetGoalStateForTests();
    // This suite deliberately uses short synthetic chat ids (`chat-a`/`chat-b`) that the Goal
    // persistence validator would reject as unlike real ChatGPT ids. Goal's own restart test
    // covers durable decode with a valid id; seed the equivalent restored A projection here so
    // this integration test isolates the continuation recovery move A→B.
    setGoalObjective(CHAT_A, 'keep the recovery objective attached to this work');
    resetContinuationsForTests();
    setContinuationRecoveryHooks({ repairPrimeTransfer: repairPrimeConversationAfterRecovery });

    await restoreContinuations(continuationSnapshot);

    expect(await attachedChat(summary.id)).toBe(CHAT_B);
    expect((await getSession(summary.id))?.lastCommittedResumeHandoffId).toBe(saved.handoffId);
    expect(swarmRunning()).toBe(false);
    expect(swarmStateForCaller({ conversationId: CHAT_B }).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: true,
      conversationId: 'worker-recovery-chat'
    });
    expect(swarmStateForCaller({ conversationId: CHAT_B }).agents.find((agent) => agent.id === 'worker-2')).toMatchObject({
      state: 'finished',
      revivable: false,
      conversationId: 'worker-recovery-terminal'
    });
    expect(goalObjectiveFor(CHAT_A)).toBe('');
    expect(goalObjectiveFor(CHAT_B)).toBe('keep the recovery objective attached to this work');
    expect(swarmStateForCaller({ conversationId: CHAT_A }).agents).toEqual([]);
  });

  it('carries the full sleeping and terminal worker history plus Goal through repeated overnight resumes', async () => {
    const summary = await createSession({ title: 'overnight owner chain', conversationId: CHAT_A });
    spawn({
      workers: [{ task: 'reusable history' }, { task: 'terminal history' }],
      caller: { conversationId: CHAT_A }
    });
    expect(bindConversation('worker-1', 'worker-chain-sleeper')).toBe(true);
    expect(bindConversation('worker-2', 'worker-chain-terminal')).toBe(true);
    finishAgent({ conversationId: 'worker-chain-sleeper' }, 'sleep and reuse me later');
    noteAgentContextTokens('worker-chain-terminal', WORKER_CONTEXT_CEILING_TOKENS);
    finishAgent({ conversationId: 'worker-chain-terminal' }, 'this chat is genuinely full');
    expect(releaseQuiescentRun()).toBe(true);
    setGoalObjective(CHAT_A, 'finish the overnight release without losing any requested work');

    const move = async (from: string, to: string, claimant: string): Promise<void> => {
      const opened = await openContinuationNow(summary.id, from);
      await attachSummary(opened.token, SAMPLE_BRIEF);
      await claimContinuationNow(opened.token, claimant);
      expect(await commitContinuation(opened.token, to)).toBe(true);
    };

    await move(CHAT_A, CHAT_B, 'overnight-tab-b');
    expect(goalObjectiveFor(CHAT_A)).toBe('');
    expect(goalObjectiveFor(CHAT_B)).toBe('finish the overnight release without losing any requested work');
    expect(swarmStateForCaller({ conversationId: CHAT_B }).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: true,
      conversationId: 'worker-chain-sleeper'
    });
    expect(swarmStateForCaller({ conversationId: CHAT_B }).agents.find((agent) => agent.id === 'worker-2')).toMatchObject({
      state: 'finished',
      revivable: false,
      conversationId: 'worker-chain-terminal'
    });

    await move(CHAT_B, CHAT_C, 'overnight-tab-c');
    expect(goalObjectiveFor(CHAT_B)).toBe('');
    expect(goalObjectiveFor(CHAT_C)).toBe('finish the overnight release without losing any requested work');
    const finalHistory = swarmStateForCaller({ conversationId: CHAT_C }).agents;
    expect(finalHistory.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: true,
      conversationId: 'worker-chain-sleeper'
    });
    expect(finalHistory.find((agent) => agent.id === 'worker-2')).toMatchObject({
      state: 'finished',
      revivable: false,
      conversationId: 'worker-chain-terminal'
    });
    expect(swarmStateForCaller({ conversationId: CHAT_A }).agents).toEqual([]);
    expect(swarmStateForCaller({ conversationId: CHAT_B }).agents).toEqual([]);

    // Revival authority follows the owner chain but the worker conversation itself never moves.
    sendMessage({ conversationId: CHAT_C }, 'worker-1', 'resume in the exact old worker chat');
    expect(pendingWorkerRevivals()).toEqual([
      expect.objectContaining({ id: 'worker-1', conversationId: 'worker-chain-sleeper' })
    ]);
    expect(() => sendMessage({ conversationId: CHAT_C }, 'worker-2', 'do not revive terminal history')).toThrow(
      /finished|cannot be messaged|context/i
    );
  });

  it('moves the prime with the session', async () => {
    const summary = await createSession({ title: 'work', conversationId: CHAT_A });
    startSwarm(CHAT_A);
    const opened = await openContinuationNow(summary.id, CHAT_A);
    await attachSummary(opened.token, SAMPLE_BRIEF);
    await claimContinuationNow(opened.token, 'tab-1');

    expect(await commitContinuation(opened.token, CHAT_B)).toBe(true);
    expect(primeConversation()).toBe(CHAT_B);
  });

  it('commits a handover however long the handoff turn took', async () => {
    // 2026-09-01: an automatic compaction opened its continuation, the handoff turn then took
    // eleven minutes to produce the brief, and the swarm handover — which had a ten-minute
    // clock of its own — was already expired when the replacement chat committed. The commit
    // was refused with a perfectly live continuation, and the session was stranded between A
    // and B. The handover has no clock now: the continuation is the only authority over it.
    vi.useFakeTimers();
    const summary = await createSession({ title: 'work', conversationId: CHAT_A });
    startSwarm(CHAT_A);
    const opened = await openContinuationNow(summary.id, CHAT_A, true);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await attachSummary(opened.token, SAMPLE_BRIEF);
    await claimContinuationNow(opened.token, 'tab-1');
    vi.setSystemTime(Date.now() + 60_000);

    expect(freezePrimeTransfer(CHAT_A)).toBe('frozen');
    expect(await commitContinuation(opened.token, CHAT_B)).toBe(true);
    expect(await attachedChat(summary.id)).toBe(CHAT_B);
    expect(primeConversation()).toBe(CHAT_B);
  });

  it('refuses the whole commit when the prime session has no usable handover', async () => {
    const summary = await createSession({ title: 'work', conversationId: CHAT_A });
    startSwarm(CHAT_A);
    const opened = await openContinuationNow(summary.id, CHAT_A);
    await attachSummary(opened.token, SAMPLE_BRIEF);
    await claimContinuationNow(opened.token, 'tab-1');

    // The handover is gone while the continuation itself is still perfectly live — so the
    // refusal below can only be the swarm preflight, never generic expiry. (In production
    // this is the run ending, or being reset, between the button and the new chat.)
    cancelPrimeTransfer(CHAT_A);
    expect(continuationForSession(summary.id)?.state).toBe('claimed');
    expect(freezePrimeTransfer(CHAT_A)).toBe('unavailable');

    expect(await commitContinuation(opened.token, CHAT_B)).toBe(false);
    expect(await attachedChat(summary.id)).toBe(CHAT_A);
    expect(primeConversation()).toBe(CHAT_A);
    // Refused before anything was written: still claimable, and its error says why.
    expect(continuationForSession(summary.id)?.state).toBe('claimed');
    expect(continuationForSession(summary.id)?.error).toMatch(/handover/);
  });

  it('commits a session that owns no swarm at all', async () => {
    const { sessionId, token } = await readyContinuation();
    await claimContinuationNow(token, 'tab-1');

    expect(freezePrimeTransfer(CHAT_A)).toBe('absent');
    expect(await commitContinuation(token, CHAT_B)).toBe(true);
    expect(await attachedChat(sessionId)).toBe(CHAT_B);
  });

  it('keeps reusable workers attached to the run across an ordinary prime pause and a handover', async () => {
    startSwarm(CHAT_A);
    expect(primeConversationGone(CHAT_A)).toBe(false);
    expect(swarmRunning()).toBe(true);

    resetAgentsForTests();
    startSwarm(CHAT_A);
    beginPrimeTransfer(CHAT_A);
    expect(primeConversationGone(CHAT_A)).toBe(false);
    expect(swarmRunning()).toBe(true);
  });

  it('keeps a handover open until the continuation commits or cancels it', () => {
    vi.useFakeTimers();
    startSwarm(CHAT_A);
    beginPrimeTransfer(CHAT_A);

    vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
    expect(freezePrimeTransfer(CHAT_A)).toBe('frozen');
    // Frozen means committed-to: the move cannot decline.
    expect(primeConversationGone(CHAT_A)).toBe(false);
    expect(commitPrimeTransfer(CHAT_A, CHAT_B)).toBe(true);
    expect(primeConversation()).toBe(CHAT_B);

    resetAgentsForTests();
    startSwarm(CHAT_A);
    beginPrimeTransfer(CHAT_A);
    expect(freezePrimeTransfer(CHAT_A)).toBe('frozen');
    thawPrimeTransfer(CHAT_A);
    vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
    // A thawed handover is still open, however long ago it was opened.
    expect(primeConversationGone(CHAT_A)).toBe(false);
    expect(freezePrimeTransfer(CHAT_A)).toBe('frozen');
    thawPrimeTransfer(CHAT_A);
    // Only the continuation ends it.
    cancelPrimeTransfer(CHAT_A);
    expect(freezePrimeTransfer(CHAT_A)).toBe('unavailable');
  });

  it('will not hand a swarm to a chat that is not the one being replaced', () => {
    startSwarm(CHAT_A);
    beginPrimeTransfer(CHAT_A);

    expect(commitPrimeTransfer('someone-else', CHAT_B)).toBe(false);
    expect(primeConversation()).toBe(CHAT_A);
  });

  it('does not revive an already-expired waiting continuation after restart', async () => {
    vi.useFakeTimers();
    const openedAt = Date.now();
    const summary = await createSession({ title: 'expired restore', conversationId: CHAT_A });
    spawn({ workers: [{ task: 'read the tests' }], caller: { conversationId: CHAT_A } });

    vi.setSystemTime(openedAt + CONTINUATION_WRITING_TTL_MS + 1);
    await restoreContinuations({
      version: 1,
      savedAt: openedAt,
      entries: [
        {
          token: 'expired-wait-token',
          sessionId: summary.id,
          from: CHAT_A,
          to: null,
          openedAt,
          state: 'awaiting-summary',
          summary: '',
          handoffId: null,
          claimedBy: null,
          armed: false,
          error: null
        }
      ]
    });

    // Recovery must not mint a fresh transfer lease for a transaction whose writing
    // deadline already elapsed. The reusable worker run is independent of that expired
    // continuation, so losing the prime browser view pauses the run rather than destroying it.
    expect(continuationByToken('expired-wait-token')).toBeNull();
    expect(primeConversationGone(CHAT_A)).toBe(false);
    expect(swarmRunning()).toBe(true);
  });

  it('keeps an automatic ticket open past ordinary continuation deadlines and restart', async () => {
    vi.useFakeTimers();
    const summary = await createSession({ title: 'durable auto ticket', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A, true);
    const saved = snapshotContinuations();

    vi.setSystemTime(Date.now() + CONTINUATION_TTL_MS * 6);
    expect(continuationByToken(opened.token)).toMatchObject({
      state: 'awaiting-summary',
      automatic: true
    });

    resetContinuationsForTests();
    await restoreContinuations(saved);
    expect(continuationByToken(opened.token)).toMatchObject({
      state: 'awaiting-summary',
      automatic: true
    });
  });
});

describe('restart lifetime recovery', () => {
  it('gives up an automatic handover that never lands, so the source chat gets its tools back', async () => {
    vi.useFakeTimers();
    const summary = await createSession({ title: 'stuck auto handover', conversationId: CHAT_A });
    const opened = await openContinuationNow(summary.id, CHAT_A, true);

    // Intended but not yet asked for: the chat may be mid-turn for as long as it likes.
    vi.setSystemTime(Date.now() + AUTOMATIC_HANDOVER_TTL_MS * 2);
    expect(continuationForSession(summary.id)?.state).toBe('awaiting-summary');
    expect(compactingConversation(CHAT_A)).toBeNull();

    // Asked for: from here chat A is refused every tool until the handover lands, so this is
    // where the clock starts. A handover the model never finishes must not fence A for good.
    expect((await beginContinuationSourceSendNow(opened.token))?.allowed).toBe(true);
    expect(await dispatchContinuationSourceSendNow(opened.token)).toBe(true);
    expect(compactingConversation(CHAT_A)?.token).toBe(opened.token);
    vi.setSystemTime(Date.now() + AUTOMATIC_HANDOVER_TTL_MS - 1);
    expect(compactingConversation(CHAT_A)?.token).toBe(opened.token);
    const saved = snapshotContinuations();

    vi.setSystemTime(Date.now() + 2);
    expect(compactingConversation(CHAT_A)).toBeNull();
    expect(continuationForSession(summary.id)).toBeNull();

    // The same verdict when a restart finds the record on disk.
    resetContinuationsForTests();
    await restoreContinuations(saved);
    expect(compactingConversation(CHAT_A)).toBeNull();
    expect(continuationForSession(summary.id)).toBeNull();
  });

  it('keeps a committed record committed when the session has since moved on again', async () => {
    const now = Date.now();
    const summary = await createSession({ title: 'moved twice', conversationId: CHAT_A });
    expect(await store.rebindSession(summary.id, CHAT_A, CHAT_B)).toBe(true);
    expect(await store.rebindSession(summary.id, CHAT_B, CHAT_C)).toBe(true);

    await restoreContinuations({
      version: 1,
      savedAt: now,
      entries: [
        {
          token: 'first-move-token-0',
          sessionId: summary.id,
          from: CHAT_A,
          to: CHAT_B,
          openedAt: now - 1_000,
          state: 'committed',
          summary: SAMPLE_BRIEF,
          handoffId: null,
          claimedBy: CHAT_B,
          armed: true,
          error: null
        }
      ]
    });

    // A later handover out of B does not make the first move any less real: A stays a
    // superseded chat rather than the record being aborted for an "unexpected" attachment.
    expect(continuationByToken('first-move-token-0')?.state).toBe('committed');
    expect(supersededSourceConversations()).toContain(CHAT_A);
    expect(await attachedChat(summary.id)).toBe(CHAT_C);
  });

  it('does not roll an expired pre-commit record back into a fresh transfer', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const summary = await createSession({ title: 'expired committing restore', conversationId: CHAT_A });
    spawn({ workers: [{ task: 'read the tests' }], caller: { conversationId: CHAT_A } });

    await restoreContinuations({
      version: 1,
      savedAt: now,
      entries: [
        {
          token: 'expired-commit-token',
          sessionId: summary.id,
          from: CHAT_A,
          to: CHAT_B,
          openedAt: now - CONTINUATION_TTL_MS - 1,
          state: 'committing',
          summary: SAMPLE_BRIEF,
          handoffId: null,
          claimedBy: CHAT_B,
          armed: true,
          error: null
        }
      ]
    });

    // The session still being on A proves the durable move never landed. Recovery may not
    // convert that expired intent back to `claimed` and mint a new transfer lifetime.
    expect(continuationByToken('expired-commit-token')?.state).toBe('aborted');
    expect(primeConversationGone(CHAT_A)).toBe(false);
    expect(swarmRunning()).toBe(true);
    expect(await attachedChat(summary.id)).toBe(CHAT_A);
  });

  it('keeps a terminal commit replayable during the second TTL window', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const summary = await createSession({ title: 'committed restore', conversationId: CHAT_A });
    expect(await store.rebindSession(summary.id, CHAT_A, CHAT_B)).toBe(true);

    await restoreContinuations({
      version: 1,
      savedAt: now,
      entries: [
        {
          token: 'terminal-replay-token',
          sessionId: summary.id,
          from: CHAT_A,
          to: CHAT_B,
          openedAt: now - CONTINUATION_TTL_MS - 1,
          state: 'committed',
          summary: SAMPLE_BRIEF,
          handoffId: null,
          claimedBy: CHAT_B,
          armed: true,
          error: null
        }
      ]
    });

    expect(await commitContinuation('terminal-replay-token', CHAT_B)).toBe(true);
    expect(await attachedChat(summary.id)).toBe(CHAT_B);
  });
});


/**
 * The brief a session is worth moving for.
 *
 * On 2026-08-23 a compaction turn was declared finished 28 characters in, and `TASK\nContinue
 * implementing ` — cut off at an opening backtick — was stored as the whole handoff for a
 * session holding 455 events and 318,422 tokens. It was typed into a replacement chat that
 * had no way to tell it from a complete document, because no receiver has: a brief is prose,
 * and a truncated one is still prose.
 *
 * So the check has to happen before it is stored, and it cannot be a check on meaning. Length
 * against the size of what is being handed over is the one property that separates the two
 * outcomes here — and the direction of the failure is what makes a crude test acceptable. A
 * refused brief costs a second press; an accepted truncated one costs the session.
 */
describe('a brief that cannot be the whole handoff', () => {
  it('refuses nothing at all', () => {
    expect(briefShortfall('', 50_000)).toMatch(/nothing/i);
    expect(briefShortfall('   \n  ', 50_000)).toMatch(/nothing/i);
  });

  it('refuses the twenty-eight characters that started this', () => {
    const cut = 'TASK\nContinue implementing `';
    const refusal = briefShortfall(cut, 318_422);
    expect(refusal).toBeTruthy();
    expect(refusal).toContain('28 characters');
  });

  it('refuses a plausible-looking brief that is far too small for the session it carries', () => {
    // Long enough to read as a document, and nowhere near enough to be one. This is the
    // shape a turn cut off mid-way actually produces.
    const partial = `TASK — ${'continue the rewrite. '.repeat(12)}`;
    expect(partial.length).toBeGreaterThan(200);
    expect(briefShortfall(partial, 300_000)).toMatch(/cannot be the whole handoff/i);
    // The same text is a fine brief for a session that has barely started.
    expect(briefShortfall(partial, 900)).toBeNull();
  });

  it('accepts a real one', () => {
    expect(briefShortfall(SAMPLE_BRIEF, 318_422)).toBeNull();
  });
});

/**
 * The 302 milliseconds that lost a session.
 *
 * When a resume opens chat B, two things race to react to B appearing: the recorder, which
 * invents a session for any conversation it has not seen, and the commit, which moves the
 * *existing* session onto B. The recorder won, the commit found its own destination already
 * owned — "the replacement chat already belongs to another local session" — and refused to
 * rebind. The prime role moved to the new chat anyway; the session did not follow it.
 *
 * The gate is one boolean the recorder can ask before inventing anything. These are about
 * when it is armed and, more importantly, when it stops being: an armed gate that nothing
 * clears would make every unrelated new chat wait.
 */
describe('the window in which a replacement chat is expected', () => {
  it('keeps an early destination observation with the original session after a slow resume commit', async () => {
    const { sessionId, token } = await readyContinuation();
    const destination = '92929292-1111-4222-8333-444444444444';
    await claimContinuationNow(token, 'slow-resume-command');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const create = vi.spyOn(store, 'createSession');
    const gate = vi.spyOn(await import('../src/main/session/resume-gate.js'), 'resumeOpeningChat');
    const observation = sessionForConversation(destination);
    // Both gate checks come after disk reads, not timers; a busy Windows runner takes over a second.
    await vi.waitFor(() => expect(gate.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 15_000 });
    await vi.advanceTimersByTimeAsync(6_000);

    // The command still owns its sixty-second claim. Five seconds without its ACK
    // cannot authorize a second durable session for the destination.
    expect(resumeOpeningChat()).toBe(true);
    expect(await commitContinuation(token, destination)).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(await observation).toBe(sessionId);
    expect(create).not.toHaveBeenCalled();
    expect((await store.findSessionByConversation(destination))?.id).toBe(sessionId);
  });

  it('re-arms the destination ownership gate when Send is dispatched after a long post-claim wait', async () => {
    const { sessionId, token } = await readyContinuation();
    const destination = '93939393-2222-4333-8444-555555555555';
    await claimContinuationNow(token, 'slow-picker-resume-command');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await vi.advanceTimersByTimeAsync(RESUME_CLAIM_WINDOW_MS + 100);
    expect(resumeOpeningChat()).toBe(false);

    expect((await beginContinuationDestinationSendNow(token))?.allowed).toBe(true);
    expect(await dispatchContinuationDestinationSendNow(token)).toBe(true);
    expect(resumeOpeningChat()).toBe(true);

    const create = vi.spyOn(store, 'createSession');
    const observation = sessionForConversation(destination);
    expect(await commitContinuation(token, destination)).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(await observation).toBe(sessionId);
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps the destination ownership gate armed while an already-dispatched resume still awaits its chat id', async () => {
    const { sessionId, token } = await readyContinuation();
    const destination = '94949494-2222-4333-8444-666666666666';
    await claimContinuationNow(token, 'very-slow-resume-command');
    expect((await beginContinuationDestinationSendNow(token))?.allowed).toBe(true);
    expect(await dispatchContinuationDestinationSendNow(token)).toBe(true);

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await vi.advanceTimersByTimeAsync(RESUME_CLAIM_WINDOW_MS + 100);

    // Once dispatch is durable, ChatGPT may already hold the bootstrap in a conversation whose
    // id the page still cannot expose. The recorder fence therefore belongs to the dispatched
    // continuation, not to the age of the original browser-opening claim.
    expect(resumeOpeningChat()).toBe(true);

    const create = vi.spyOn(store, 'createSession');
    const observation = sessionForConversation(destination);
    expect(await commitContinuation(token, destination)).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(await observation).toBe(sessionId);
    expect(create).not.toHaveBeenCalled();
  });

  it('never creates another local session for a delayed dispatched resume after the recorder wait expires', async () => {
    const { sessionId, token } = await readyContinuation();
    const destination = '94949494-2222-4333-8444-777777777777';
    await claimContinuationNow(token, 'delayed-resume-command');
    expect((await beginContinuationDestinationSendNow(token))?.allowed).toBe(true);
    expect(await dispatchContinuationDestinationSendNow(token)).toBe(true);

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const create = vi.spyOn(store, 'createSession');
    const gate = vi.spyOn(await import('../src/main/session/resume-gate.js'), 'resumeOpeningChat');
    const observation = sessionForConversation(destination, undefined, resumeBootstrapText(SAMPLE_BRIEF, token));
    // Register the rejection handler before advancing fake time; otherwise Node
    // reports a transient unhandled rejection before the later assertion awaits it.
    const deferred = expect(observation).rejects.toBeInstanceOf(ResumeDestinationPendingError);
    await vi.waitFor(() => expect(gate.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 15_000 });
    await vi.advanceTimersByTimeAsync(RESUME_CLAIM_WINDOW_MS + 100);

    // The resume gate still owns this dispatched handoff. A timeout is not evidence that
    // an unknown conversation is unrelated, and must never create a competing session.
    expect(resumeOpeningChat()).toBe(true);
    await deferred;
    expect(create).not.toHaveBeenCalled();
    expect(await commitContinuation(token, destination)).toBe(true);
    expect(await sessionForConversation(destination)).toBe(sessionId);
    expect((await store.findSessionByConversation(destination))?.id).toBe(sessionId);
  });

  it('records unrelated /events after the bounded wait even while a dispatched resume remains unresolved', async () => {
    const { token } = await readyContinuation();
    const unrelated = '94949494-2222-4333-8444-888888888888';
    await claimContinuationNow(token, 'delayed-resume-unrelated-chat');
    expect((await beginContinuationDestinationSendNow(token))?.allowed).toBe(true);
    expect(await dispatchContinuationDestinationSendNow(token)).toBe(true);

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const gate = vi.spyOn(await import('../src/main/session/resume-gate.js'), 'resumeOpeningChat');
    const recorded = recordChatObservations(unrelated, [
      { kind: 'user_message', time: Date.now(), text: 'A separate conversation about dinner.', messageId: 'unrelated-chat-message' }
    ]);
    void recorded.catch(() => undefined);
    await vi.waitFor(() => expect(gate.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 15_000 });
    await vi.advanceTimersByTimeAsync(RESUME_CLAIM_WINDOW_MS + 100);

    expect(await recorded).toMatchObject({ stored: 1 });
    const own = await store.findSessionByConversation(unrelated);
    expect(own?.conversationId).toBe(unrelated);
    expect(resumeOpeningChat()).toBe(true);
  });

  it('keeps a command-acknowledged Resume destination deferred even before its user message is visible', async () => {
    const { sessionId, token } = await readyContinuation();
    const destination = '94949494-2222-4333-8444-999999999999';
    await claimContinuationNow(token, 'acknowledged-resume-command');
    expect((await beginContinuationDestinationSendNow(token))?.allowed).toBe(true);
    expect(await dispatchContinuationDestinationSendNow(token)).toBe(true);
    await noteChatOrigin(destination, { kind: 'resume', fromSessionId: sessionId, agentId: null, task: '' });

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const create = vi.spyOn(store, 'createSession');
    const gate = vi.spyOn(await import('../src/main/session/resume-gate.js'), 'resumeOpeningChat');
    const observed = sessionForConversation(destination);
    const rejected = expect(observed).rejects.toBeInstanceOf(ResumeDestinationPendingError);
    await vi.waitFor(() => expect(gate.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 15_000 });
    await vi.advanceTimersByTimeAsync(RESUME_CLAIM_WINDOW_MS + 100);
    await rejected;
    expect(create).not.toHaveBeenCalled();
    expect(await store.findSessionByConversation(destination)).toBeNull();
    expect(await commitContinuation(token, destination)).toBe(true);
    expect(await sessionForConversation(destination)).toBe(sessionId);
  });

  it('does not treat a foreign Resume marker as this dispatched handoff', async () => {
    const { token } = await readyContinuation();
    const unrelated = '94949494-2222-4333-8444-aaaaaaaaaaaa';
    await claimContinuationNow(token, 'foreign-marker-resume-command');
    expect((await beginContinuationDestinationSendNow(token))?.allowed).toBe(true);
    expect(await dispatchContinuationDestinationSendNow(token)).toBe(true);

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const gate = vi.spyOn(await import('../src/main/session/resume-gate.js'), 'resumeOpeningChat');
    const recorded = recordChatObservations(unrelated, [
      { kind: 'user_message', time: Date.now(), text: resumeBootstrapText('Not this pending ticket', 'another_pending_ticket_123'), messageId: 'foreign-marker-user' }
    ]);
    void recorded.catch(() => undefined);
    await vi.waitFor(() => expect(gate.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 15_000 });
    await vi.advanceTimersByTimeAsync(RESUME_CLAIM_WINDOW_MS + 100);
    expect(await recorded).toMatchObject({ stored: 1 });
    expect((await store.findSessionByConversation(unrelated))?.conversationId).toBe(unrelated);
    expect(resumeOpeningChat()).toBe(true);
  });

  it.each(['abort', 'expiry'] as const)('releases unrelated new recording when the resume claim ends by %s', async reason => {
    const { token } = await readyContinuation();
    await claimContinuationNow(token, 'unfinished-resume-command');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const unrelated = reason === 'abort' ? '93939393-1111-4222-8333-444444444444' : '94949494-1111-4222-8333-444444444444';
    const gate = vi.spyOn(await import('../src/main/session/resume-gate.js'), 'resumeOpeningChat');
    const observation = sessionForConversation(unrelated);
    // Both gate checks come after disk reads, not timers; a busy Windows runner takes over a second.
    await vi.waitFor(() => expect(gate.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 15_000 });
    if (reason === 'abort') abortContinuation(token, 'cancelled before destination');
    await vi.advanceTimersByTimeAsync(reason === 'expiry' ? RESUME_CLAIM_WINDOW_MS + 100 : 100);
    const sessionId = await observation;
    expect(sessionId).toBeTruthy();
    expect((await getSession(sessionId!))?.conversationId).toBe(unrelated);
    expect(resumeOpeningChat()).toBe(false);
  });

  it('is armed by a claim and cleared by the commit', async () => {
    expect(resumeOpeningChat()).toBe(false);
    const { sessionId, token } = await readyContinuation();
    await claimContinuationNow(token, CHAT_B);
    expect(resumeOpeningChat()).toBe(true);

    await commitContinuation(token, CHAT_B);
    expect(await attachedChat(sessionId)).toBe(CHAT_B);
    expect(resumeOpeningChat()).toBe(false);
  });

  it('is cleared by an abort as well, so a failed move does not hold new chats up', async () => {
    const { token } = await readyContinuation();
    await claimContinuationNow(token, CHAT_B);
    expect(resumeOpeningChat()).toBe(true);
    abortContinuation(token, 'gave up');
    expect(resumeOpeningChat()).toBe(false);
  });

  it('expires on its own when the replacement chat never appears', async () => {
    const { token } = await readyContinuation();
    await claimContinuationNow(token, CHAT_B);
    expect(resumeOpeningChat()).toBe(true);
    // A crash between the claim and the commit, or a browser that never opened the tab.
    // Failing to wait costs a visible stub session; waiting forever would stop the app
    // recording new chats at all, so this expires in the safe direction.
    expect(resumeOpeningChat(Date.now() + RESUME_CLAIM_WINDOW_MS + 1)).toBe(false);
    expect(resumeOpeningChat()).toBe(false);
  });

  it('is not armed by a durable claim whose write failed', async () => {
    const { token } = await readyContinuation();
    const durable = await import('../src/main/durable.js');
    vi.spyOn(durable, 'writeDurableNow').mockRejectedValueOnce(new Error('disk full'));
    await expect(claimContinuationNow(token, CHAT_B)).rejects.toThrow(/disk full/);
    // Nothing was claimed, so nothing may be waited for. Arming before the write is what
    // would have made every unrelated new chat pay the settle window for a claim that does
    // not exist.
    expect(resumeOpeningChat()).toBe(false);
  });

  it('is re-armed for a continuation recovered still holding its claim', async () => {
    const { sessionId, token } = await readyContinuation();
    await claimContinuationNow(token, CHAT_B);
    const snapshot = {
      version: 1 as const,
      savedAt: Date.now(),
      entries: [
        {
          token,
          sessionId,
          from: CHAT_A,
          to: null,
          openedAt: Date.now(),
          state: 'claimed' as const,
          summary: SAMPLE_BRIEF,
          handoffId: continuationForSession(sessionId)?.handoffId ?? null,
          claimedBy: CHAT_B,
          armed: true,
          error: null
        }
      ]
    };

    // The restart. The claim that armed the gate happened in a process that is gone, and
    // the replacement chat may be sitting in a tab about to report in — which is exactly
    // the restart most likely to hit the collision this exists to prevent.
    resetContinuationsForTests();
    expect(resumeOpeningChat()).toBe(false);
    await restoreContinuations(snapshot);
    expect(resumeOpeningChat()).toBe(true);
  });

  it('restores a dispatched destination as transaction-owned instead of aging it out after restart', async () => {
    const { token } = await readyContinuation();
    await claimContinuationNow(token, 'restart-after-dispatch');
    expect((await beginContinuationDestinationSendNow(token))?.allowed).toBe(true);
    expect(await dispatchContinuationDestinationSendNow(token)).toBe(true);
    const snapshot = snapshotContinuations();

    resetContinuationsForTests();
    await restoreContinuations(snapshot);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await vi.advanceTimersByTimeAsync(RESUME_CLAIM_WINDOW_MS + 100);

    expect(resumeOpeningChat()).toBe(true);
  });

  it('is not re-armed for a continuation that was already finished', async () => {
    const { sessionId, token } = await readyContinuation();
    resetContinuationsForTests();
    await restoreContinuations({
      version: 1 as const,
      savedAt: Date.now(),
      entries: [
        {
          token,
          sessionId,
          from: CHAT_A,
          to: CHAT_B,
          openedAt: Date.now(),
          state: 'aborted' as const,
          summary: SAMPLE_BRIEF,
          handoffId: null,
          claimedBy: CHAT_B,
          armed: true,
          error: 'gave up'
        }
      ]
    });
    expect(resumeOpeningChat()).toBe(false);
  });

  it('is cleared by the test reset, so one case cannot slow the next one down', async () => {
    const { token } = await readyContinuation();
    await claimContinuationNow(token, CHAT_B);
    expect(resumeOpeningChat()).toBe(true);
    resetContinuationsForTests();
    expect(resumeOpeningChat()).toBe(false);
  });

  it('lets the exact app-opened shadow chat recover the prime after the historical collision', async () => {
    const from = '81818181-1111-2222-3333-444444444444';
    const to = '82828282-1111-2222-3333-444444444444';
    const source = await createSession({ title: 'prime before broken resume', conversationId: from });
    setGoalObjective(from, 'finish the release from the replacement chat');
    setWorkspaceFor(`chat:${from}`, { virtual: '/workspace/project', real: dir });
    spawn({ workers: [{ task: 'keep the reusable worker alive' }], caller: { conversationId: from } });
    const opened = await openContinuationNow(source.id, from);
    const handoff = await attachSummary(opened.token, SAMPLE_BRIEF);
    expect(handoff).not.toBeNull();
    await claimContinuationNow(opened.token, 'resume-shadow-owner');

    // The buggy recorder beat the ACK and stamped B as an app-created resume session. The real
    // continuation then refused to overwrite that session and the bridge durably aborted it.
    await createSession({
      title: 'Resumed · prime before broken resume',
      conversationId: to,
      origin: { kind: 'resume', fromSessionId: source.id, agentId: null, task: '' }
    });
    await recordChatObservations(to, [
      { kind: 'user_message', time: Date.now(), text: resumeBootstrapText(handoff!.text), messageId: 'm-shadow-bootstrap' }
    ]);
    expect(await commitContinuation(opened.token, to)).toBe(false);
    abortContinuation(opened.token, 'the replacement chat already belongs to another local session');
    expect(primeConversation()).toBe(from);
    expect(goalObjectiveFor(from)).toBe('finish the release from the replacement chat');

    // A random recorded conversation is not repair authority. In particular it cannot steal
    // the objective/workspace just because some other resume attempt from A once collided.
    const unrelated = '83838383-1111-2222-3333-444444444444';
    await createSession({ title: 'ordinary unrelated chat', conversationId: unrelated });
    setContinuationRecoveryHooks({ repairPrimeTransfer: repairPrimeConversationAfterRecovery });
    expect(await repairPrimeFromResumeShadow(unrelated)).toBe(false);
    expect(goalObjectiveFor(from)).toBe('finish the release from the replacement chat');
    expect(goalObjectiveFor(unrelated)).toBe('');
    expect(workspaceEntries().filter((held) => held.key.startsWith('chat:')).map((held) => held.key)).toEqual([`chat:${from}`]);

    expect(await repairPrimeFromResumeShadow(to)).toBe(true);
    expect(primeConversation()).toBe(to);
    expect(goalObjectiveFor(from)).toBe('');
    expect(goalObjectiveFor(to)).toBe('finish the release from the replacement chat');
    expect(workspaceEntries().filter((held) => held.key.startsWith('chat:')).map((held) => held.key)).toEqual([`chat:${to}`]);

    // The broker hook itself intentionally treats an already-satisfied replay as success. The
    // resume-shadow wrapper reports actual projection changes, so a later browser poll is a no-op.
    expect(await repairPrimeFromResumeShadow(to)).toBe(false);

    // Same-origin-looking data without the exact authored bootstrap is not takeover authority.
    const stranger = '84848484-1111-2222-3333-444444444444';
    await createSession({
      title: 'unrelated resume-looking chat',
      conversationId: stranger,
      origin: { kind: 'resume', fromSessionId: source.id, agentId: null, task: '' }
    });
    expect(await repairPrimeFromResumeShadow(stranger)).toBe(false);
    expect(primeConversation()).toBe(to);
  });

  it('counts two concurrent exact-shadow repair attempts as one mutation', async () => {
    const from = '81818181-aaaa-bbbb-cccc-444444444444';
    const to = '82828282-aaaa-bbbb-cccc-444444444444';
    const source = await createSession({ title: 'prime before concurrent shadow repair', conversationId: from });
    spawn({ workers: [{ task: 'keep ownership alive during the concurrent repair' }], caller: { conversationId: from } });
    const opened = await openContinuationNow(source.id, from);
    const handoff = await attachSummary(opened.token, SAMPLE_BRIEF);
    expect(handoff).not.toBeNull();
    await claimContinuationNow(opened.token, 'concurrent-shadow-owner');
    await createSession({
      title: 'Resumed · prime before concurrent shadow repair',
      conversationId: to,
      origin: { kind: 'resume', fromSessionId: source.id, agentId: null, task: '' }
    });
    await recordChatObservations(to, [
      { kind: 'user_message', time: Date.now(), text: resumeBootstrapText(handoff!.text), messageId: 'm-concurrent-shadow' }
    ]);
    expect(await commitContinuation(opened.token, to)).toBe(false);
    abortContinuation(opened.token, 'the replacement chat already belongs to another local session');
    setContinuationRecoveryHooks({ repairPrimeTransfer: repairPrimeConversationAfterRecovery });

    const results = await Promise.all([repairPrimeFromResumeShadow(to), repairPrimeFromResumeShadow(to)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(primeConversation()).toBe(to);
  });

  it('repairs a stranded Goal onto the current descendant of an aged-out resume shadow', async () => {
    const from = '85858585-1111-2222-3333-444444444444';
    const shadowChat = '86868686-1111-2222-3333-444444444444';
    const currentChat = '87878787-1111-2222-3333-444444444444';
    const source = await createSession({ title: 'source before old shadow collision', conversationId: from });
    setGoalObjective(from, 'finish the release on the current resumed descendant');
    setWorkspaceFor(`chat:${from}`, { virtual: '/workspace/project', real: dir });
    spawn({ workers: [{ task: 'survive long enough for the old WAL to age out' }], caller: { conversationId: from } });

    const broken = await openContinuationNow(source.id, from);
    const handoff = await attachSummary(broken.token, SAMPLE_BRIEF);
    expect(handoff).not.toBeNull();
    await claimContinuationNow(broken.token, 'old-shadow-owner');
    const shadow = await createSession({
      title: 'Resumed · source before old shadow collision',
      conversationId: shadowChat,
      origin: { kind: 'resume', fromSessionId: source.id, agentId: null, task: '' }
    });
    await recordChatObservations(shadowChat, [
      {
        kind: 'user_message',
        time: Date.now(),
        text: resumeBootstrapText(handoff!.text).replace('previous chat', `previous\u00c2\u00a0chat`),
        messageId: 'm-old-shadow-bootstrap'
      }
    ]);
    expect(await commitContinuation(broken.token, shadowChat)).toBe(false);
    abortContinuation(broken.token, 'the replacement chat already belongs to another local session');

    // Model the exact live history: the old collision proof has aged out, but the shadow session
    // itself later completed a normal Compact & Resume B→C and kept its original resume origin.
    resetContinuationsForTests();
    const descendant = await openContinuationNow(shadow.id, shadowChat);
    await attachSummary(descendant.token, SAMPLE_BRIEF);
    await claimContinuationNow(descendant.token, 'shadow-descendant-owner');
    expect(await commitContinuation(descendant.token, currentChat)).toBe(true);
    expect((await getSession(shadow.id))?.chatIds).toEqual([shadowChat, currentChat]);
    expect((await getSession(shadow.id))?.origin).toMatchObject({ kind: 'resume', fromSessionId: source.id });
    expect(goalObjectiveFor(from)).toBe('finish the release on the current resumed descendant');
    expect(goalObjectiveFor(shadowChat)).toBe('');
    expect(goalObjectiveFor(currentChat)).toBe('');

    setContinuationRecoveryHooks({ repairPrimeTransfer: repairPrimeConversationAfterRecovery });
    expect(await repairPrimeFromResumeShadow(currentChat)).toBe(true);
    expect(primeConversation()).toBe(currentChat);
    expect(goalObjectiveFor(from)).toBe('');
    expect(goalObjectiveFor(shadowChat)).toBe('');
    expect(goalObjectiveFor(currentChat)).toBe('finish the release on the current resumed descendant');
    expect(workspaceEntries().filter((held) => held.key.startsWith('chat:')).map((held) => held.key)).toEqual([
      `chat:${currentChat}`
    ]);
  });

  it('does not use a resume origin alone to repair an aged-out shadow without the exact bootstrap', async () => {
    const from = '88888888-1111-2222-3333-444444444444';
    const to = '89898989-1111-2222-3333-444444444444';
    const source = await createSession({ title: 'source with an uncommitted handoff', conversationId: from });
    setGoalObjective(from, 'do not let an unrelated resume-looking chat steal this');
    spawn({ workers: [{ task: 'keep prime ownership available for the negative check' }], caller: { conversationId: from } });
    const broken = await openContinuationNow(source.id, from);
    await attachSummary(broken.token, SAMPLE_BRIEF);
    abortContinuation(broken.token, 'the replacement chat already belongs to another local session');
    await createSession({
      title: 'resume-looking but not the handoff recipient',
      conversationId: to,
      origin: { kind: 'resume', fromSessionId: source.id, agentId: null, task: '' }
    });
    await recordChatObservations(to, [
      { kind: 'user_message', time: Date.now(), text: 'some other user text', messageId: 'm-not-the-bootstrap' }
    ]);

    resetContinuationsForTests();
    setContinuationRecoveryHooks({ repairPrimeTransfer: repairPrimeConversationAfterRecovery });
    expect(await repairPrimeFromResumeShadow(to)).toBe(false);
    expect(primeConversation()).toBe(from);
    expect(goalObjectiveFor(from)).toBe('do not let an unrelated resume-looking chat steal this');
    expect(goalObjectiveFor(to)).toBe('');
  });

  it('preserves newer Goal and workspace state already learned by an exact resumed descendant', async () => {
    const from = '8a8a8a8a-1111-2222-3333-444444444444';
    const to = '8b8b8b8b-1111-2222-3333-444444444444';
    const source = await createSession({ title: 'source whose old projections are stranded', conversationId: from });
    setGoalObjective(from, 'older goal stranded on A');
    setWorkspaceFor(`chat:${from}`, { virtual: '/workspace/older', real: dir });

    const broken = await openContinuationNow(source.id, from);
    const handoff = await attachSummary(broken.token, SAMPLE_BRIEF);
    expect(handoff).not.toBeNull();
    await claimContinuationNow(broken.token, 'projection-shadow-owner');
    await createSession({
      title: 'Resumed · source whose old projections are stranded',
      conversationId: to,
      origin: { kind: 'resume', fromSessionId: source.id, agentId: null, task: '' }
    });
    await recordChatObservations(to, [
      { kind: 'user_message', time: Date.now(), text: resumeBootstrapText(handoff!.text), messageId: 'm-projection-bootstrap' }
    ]);
    expect(await commitContinuation(broken.token, to)).toBe(false);
    abortContinuation(broken.token, 'the replacement chat already belongs to another local session');

    // The user kept working in B/C before upgrading. Late historical healing must never replace
    // those newer target-owned choices with stale A state; it only removes A's stale projections.
    setGoalObjective(to, 'newer goal already chosen in the resumed chat');
    setWorkspaceFor(`chat:${to}`, { virtual: '/workspace/newer', real: dir });
    setContinuationRecoveryHooks({ repairPrimeTransfer: repairPrimeConversationAfterRecovery });
    expect(await repairPrimeFromResumeShadow(to)).toBe(true);
    expect(goalObjectiveFor(from)).toBe('');
    expect(goalObjectiveFor(to)).toBe('newer goal already chosen in the resumed chat');
    expect(workspaceEntries().filter((held) => held.key.startsWith('chat:'))).toEqual([
      { key: `chat:${to}`, virtual: '/workspace/newer' }
    ]);
  });

  it('finishes missing projection repair when the same old run already moved its prime ownership to the shadow', async () => {
    const from = '8c8c8c8c-1111-2222-3333-444444444444';
    const to = '8d8d8d8d-1111-2222-3333-444444444444';
    const source = await createSession({ title: 'source with separately repaired ownership', conversationId: from });
    setGoalObjective(from, 'goal still stranded after ownership repaired first');
    setWorkspaceFor(`chat:${from}`, { virtual: '/workspace/same-run', real: dir });
    spawn({ workers: [{ task: 'prove this is the same live run' }], caller: { conversationId: from } });

    const broken = await openContinuationNow(source.id, from);
    const handoff = await attachSummary(broken.token, SAMPLE_BRIEF);
    expect(handoff).not.toBeNull();
    await claimContinuationNow(broken.token, 'same-run-shadow-owner');
    await createSession({
      title: 'Resumed · source with separately repaired ownership',
      conversationId: to,
      origin: { kind: 'resume', fromSessionId: source.id, agentId: null, task: '' }
    });
    await recordChatObservations(to, [
      { kind: 'user_message', time: Date.now(), text: resumeBootstrapText(handoff!.text), messageId: 'm-same-run-bootstrap' }
    ]);
    expect(await commitContinuation(broken.token, to)).toBe(false);
    abortContinuation(broken.token, 'the replacement chat already belongs to another local session');

    // This models the exact live machine: old code/another recovery path already repaired only
    // swarm ownership A→B/C, while Goal/workspace stayed on A. Source A is no longer an owner.
    expect(repairPrimeConversationAfterRecovery(from, to)).toBe(true);
    expect(primeConversation()).toBe(to);
    expect(goalObjectiveFor(from)).toBe('goal still stranded after ownership repaired first');

    setContinuationRecoveryHooks({ repairPrimeTransfer: repairPrimeConversationAfterRecovery });
    expect(await repairPrimeFromResumeShadow(to)).toBe(true);
    expect(primeConversation()).toBe(to);
    expect(goalObjectiveFor(from)).toBe('');
    expect(goalObjectiveFor(to)).toBe('goal still stranded after ownership repaired first');
    expect(workspaceEntries().filter((held) => held.key.startsWith('chat:')).map((held) => held.key)).toEqual([`chat:${to}`]);
  });

  it('refuses to merge an old parked prime into the same shadow chat after that chat starts an independent fresh run', async () => {
    const from = '8e8e8e8e-1111-2222-3333-444444444444';
    const to = '8f8f8f8f-1111-2222-3333-444444444444';
    const source = await createSession({ title: 'old parked owner before shadow', conversationId: from });
    setGoalObjective(from, 'old parked goal must stay isolated');
    setWorkspaceFor(`chat:${from}`, { virtual: '/workspace/old-owner', real: dir });
    spawn({ workers: [{ task: 'park this old owner before a fresh run starts' }], caller: { conversationId: from } });

    const broken = await openContinuationNow(source.id, from);
    const handoff = await attachSummary(broken.token, SAMPLE_BRIEF);
    expect(handoff).not.toBeNull();
    await claimContinuationNow(broken.token, 'independent-run-shadow-owner');
    await createSession({
      title: 'Resumed · old parked owner before shadow',
      conversationId: to,
      origin: { kind: 'resume', fromSessionId: source.id, agentId: null, task: '' }
    });
    await recordChatObservations(to, [
      { kind: 'user_message', time: Date.now(), text: resumeBootstrapText(handoff!.text), messageId: 'm-independent-bootstrap' }
    ]);
    expect(await commitContinuation(broken.token, to)).toBe(false);
    abortContinuation(broken.token, 'the replacement chat already belongs to another local session');

    expect(bindConversation('worker-1', 'worker-old-owner')).toBe(true);
    finishAgent({ conversationId: 'worker-old-owner' }, 'park the old owner now');
    expect(releaseQuiescentRun()).toBe(true);
    expect(swarmRunning()).toBe(false);

    // C later begins a distinct run while A's complete history remains parked. PRIME on both
    // conversations proves these are two owners, even though C still has the genuine old bootstrap.
    spawn({ workers: [{ task: 'fresh independent run in the descendant chat' }], caller: { conversationId: to } });
    expect(primeConversation()).toBe(to);
    setContinuationRecoveryHooks({ repairPrimeTransfer: repairPrimeConversationAfterRecovery });
    expect(await repairPrimeFromResumeShadow(to)).toBe(false);
    expect(goalObjectiveFor(from)).toBe('old parked goal must stay isolated');
    expect(goalObjectiveFor(to)).toBe('');
    // Workers now retain their exact conversation workspace while sleeping; the unrelated
    // descendant must still receive neither the old prime nor its worker workspace.
    expect(workspaceEntries().filter((held) => held.key.startsWith('chat:')).map((held) => held.key).sort()).toEqual([`chat:${from}`, 'chat:worker-old-owner'].sort());
    expect(swarmStateForCaller({ conversationId: from }).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      conversationId: 'worker-old-owner',
      state: 'sleeping'
    });
  });
});

/**
 * Issue #21: a handoff that was still being written got declared dead before the browser
 * recovery schedule could finish.
 *
 * The deadline is a limit on *waiting*, but it was measured from the moment the transaction
 * opened — so a brief ChatGPT was still generating looked exactly like one nobody had touched.
 * On a 730k-token chat under Pro reasoning the generation took longer than that, and the reported
 * consequence was worse than a lost handoff: once the running continuation expired,
 * auto-compaction treated the compaction itself as an eligible turn, stopped it, and started
 * another one on top.
 *
 * A chat that has genuinely gone quiet still expires on its phase-specific deadline, which the
 * second test here is for.
 */
describe('an exact handoff response owns its waiting deadline', () => {
  it('survives growing output and restart but expires after unchanged snapshots', async () => {
    vi.useFakeTimers();
    try {
      const session = await createSession({ title: 'long handoff', conversationId: CHAT_A });
      const opened = await openContinuationNow(session.id, CHAT_A);
      await beginContinuationSourceSendNow(opened.token);
      await dispatchContinuationSourceSendNow(opened.token);
      await bindContinuationSourceMessageNow(opened.token, 'exact-user-message');
      vi.setSystemTime(Date.now() + CONTINUATION_TTL_MS - 60_000);
      expect(await bindContinuationSourceMessageNow(opened.token, 'wrong-message', 500)).toBe(false);
      expect(await bindContinuationSourceMessageNow('wrong-token', 'exact-user-message', 500)).toBe(false);
      expect(await bindContinuationSourceMessageNow(opened.token, 'exact-user-message', 500)).toBe(true);
      vi.setSystemTime(Date.now() + 2 * 60_000);
      expect(continuationByToken(opened.token)?.state).toBe('awaiting-summary');
      const snapshot = snapshotContinuations();
      resetContinuationsForTests();
      await restoreContinuations(snapshot);
      expect(continuationByToken(opened.token)?.state).toBe('awaiting-summary');
      expect(await bindContinuationSourceMessageNow(opened.token, 'exact-user-message', 500)).toBe(true);
      vi.setSystemTime(Date.now() + CONTINUATION_WRITING_TTL_MS);
      expect(continuationByToken(opened.token)?.state).toBe('aborted');
      expect(await bindContinuationSourceMessageNow(opened.token, 'exact-user-message', 1000)).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    { name: 'a pro effort selection', model: 'gpt-6', effort: 'pro', pro: true },
    { name: 'a pro model slug', model: 'gpt-5.6-pro', effort: null, pro: true },
    { name: 'an ordinary model', model: 'gpt-5.6-sol', effort: 'high', pro: false },
    { name: 'an unobserved selection', model: null, effort: null, pro: false }
  ] as const)('uses a retry-safe writing deadline for ordinary and Pro handoff selections ($name)', async ({ model, effort, pro }) => {
    vi.useFakeTimers();
    try {
      const session = await createSession({ title: 'writing deadline identity', conversationId: CHAT_A });
      if (model !== null) await store.observeSessionModel(session.id, CHAT_A, model, 10, effort ?? undefined);
      const opened = await openContinuationNow(session.id, CHAT_A);
      await beginContinuationSourceSendNow(opened.token);
      await dispatchContinuationSourceSendNow(opened.token);
      expect(await bindContinuationSourceMessageNow(opened.token, 'exact-user-message')).toBe(true);

      const sentAt = Date.now();

      // All handoff briefs get time for three five-minute browser pickups. Pro reasoning is not
      // visible transcript growth, so its frozen selection still receives the longer window.
      vi.setSystemTime(sentAt + CONTINUATION_WRITING_TTL_MS - 1);
      expect(continuationByToken(opened.token)?.state).toBe('awaiting-summary');
      vi.setSystemTime(sentAt + CONTINUATION_WRITING_TTL_MS + 1);
      expect(continuationByToken(opened.token)?.state).toBe(pro ? 'awaiting-summary' : 'aborted');

      // The Pro writing clock is still a clock: a genuinely silent ticket expires.
      vi.setSystemTime(Date.now() + CONTINUATION_PRO_WRITING_TTL_MS);
      expect(continuationForSession(session.id)).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('restores a Pro ticket still inside its writing window instead of dropping it as ancient', async () => {
    vi.useFakeTimers();
    try {
      const session = await createSession({ title: 'pro restore', conversationId: CHAT_A });
      await store.observeSessionModel(session.id, CHAT_A, 'gpt-5.6-pro', 10);
      const opened = await openContinuationNow(session.id, CHAT_A);
      await beginContinuationSourceSendNow(opened.token);
      await dispatchContinuationSourceSendNow(opened.token);
      await bindContinuationSourceMessageNow(opened.token, 'exact-user-message');

      // Past twice the ordinary manual TTL: the restore-time retention window used to drop
      // this record silently even though the live sweep would still have kept it.
      vi.setSystemTime(Date.now() + CONTINUATION_TTL_MS * 2 + 1);
      const snapshot = snapshotContinuations();
      resetContinuationsForTests();
      await restoreContinuations(snapshot);
      expect(continuationByToken(opened.token)?.state).toBe('awaiting-summary');

      // Past the Pro writing clock after restore, it expires on the same terms as live.
      vi.setSystemTime(Date.now() + CONTINUATION_PRO_WRITING_TTL_MS);
      expect(continuationByToken(opened.token)?.state).toBe('aborted');
    } finally { vi.useRealTimers(); }
  });

  it('returns a captured Pro brief to the ordinary clock for the app-paced phases', async () => {
    vi.useFakeTimers();
    try {
      const session = await createSession({ title: 'pro captured', conversationId: CHAT_A });
      await store.observeSessionModel(session.id, CHAT_A, 'gpt-5.6-pro', 10);
      const opened = await openContinuationNow(session.id, CHAT_A);
      await beginContinuationSourceSendNow(opened.token);
      await dispatchContinuationSourceSendNow(opened.token);
      await bindContinuationSourceMessageNow(opened.token, 'exact-user-message');
      // Twenty minutes of invisible Pro reasoning must not lose the ticket.
      vi.setSystemTime(Date.now() + 20 * 60_000);
      expect(continuationByToken(opened.token)?.state).toBe('awaiting-summary');

      expect(await attachSummary(opened.token, SAMPLE_BRIEF)).not.toBeNull();
      expect(continuationByToken(opened.token)?.state).toBe('awaiting-chat');
      // Opening the replacement is app-paced work; the ordinary ten-minute clock is back.
      vi.setSystemTime(Date.now() + CONTINUATION_TTL_MS + 1);
      expect(continuationByToken(opened.token)?.state).toBe('aborted');
    } finally { vi.useRealTimers(); }
  });
});
