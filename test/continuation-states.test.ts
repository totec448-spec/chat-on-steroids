/**
 * Transitions of the Compact & Resume ticket that docs/compact-resume.md maps and that had no test of their own.
 *
 * These are pinning tests: they describe what the code does today, so a change to one of these exits is a
 * visible, deliberate act. None of them changes behavior. Each one says which exit it pins.
 */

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
const { resetAgentsForTests } = await import('../src/main/agents.js');
const {
  CONTINUATION_TTL_MS,
  SOURCE_UNDELIVERED_AFTER_MS,
  abortContinuationNow,
  anyContinuationOpen,
  attachSummary,
  beginContinuationSourceSendNow,
  claimContinuationNow,
  commitContinuation,
  compactingConversation,
  continuationByToken,
  continuationForSourceConversation,
  continuationForSession,
  dispatchContinuationSourceSendNow,
  openContinuationNow,
  pendingContinuations,
  releaseUndeliveredSourceDispatchNow,
  resetContinuationsForTests,
  restoreContinuations,
  snapshotContinuations
} = await import('../src/main/session/continuation.js');
const { createSession, getSession, initSessionStore, resetSessionStoreForTests } = await import('../src/main/session/store.js');
const store = await import('../src/main/session/store.js');
const { resetRecorderForTests } = await import('../src/main/session/recorder.js');
const { resetWorkspaces } = await import('../src/main/workspace.js');
const { resetGoalStateForTests } = await import('../src/main/goal.js');
const { makeTempDir, removeTempDir, SAMPLE_BRIEF } = await import('./helpers.js');

let dir: string;
const CHAT_A = 'chat-a';
const CHAT_B = 'chat-b';
const CHAT_C = 'chat-c';

beforeAll(async () => {
  dir = await makeTempDir('clf-continuation-states-');
  initConfigPath(dir);
  initSessionStore(dir);
  await saveConfig(defaultConfig());
});
afterAll(async () => { await removeTempDir(dir); });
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

/** A claimed manual ticket with its brief stored, the shape a commit starts from. */
async function claimedTicket(): Promise<{ sessionId: string; token: string }> {
  const summary = await createSession({ title: 'states', conversationId: CHAT_A });
  const opened = await openContinuationNow(summary.id, CHAT_A);
  await attachSummary(opened.token, SAMPLE_BRIEF);
  expect(await claimContinuationNow(opened.token, 'cmd-1')).not.toBeNull();
  return { sessionId: summary.id, token: opened.token };
}

/** The record of a ticket as the app's last durable write left it, with a stage and an age forced onto it. */
function recordAs(token: string, patch: Record<string, unknown>) {
  const saved = snapshotContinuations();
  const record = saved.entries.find(entry => entry.token === token)!;
  Object.assign(record, patch);
  return saved;
}

describe('the exits of a Compact & Resume ticket that were not pinned', () => {
  // Exit: awaiting-summary, source Send dispatched -> attempted-unresolved (the click never reached ChatGPT).
  it('hands the armed source Send back only on the page proof, after 15 seconds, and then lets it be sent once more', async () => {
    vi.useFakeTimers();
    const summary = await createSession({ title: 'undelivered click', conversationId: CHAT_A });
    const { token } = await openContinuationNow(summary.id, CHAT_A);
    expect((await beginContinuationSourceSendNow(token))?.allowed).toBe(true);
    expect(await dispatchContinuationSourceSendNow(token, 'm-before')).toBe(true);
    const dispatchedAt = continuationByToken(token)!.sourceSend.dispatchedAt!;

    // Too early: a document right after the click proves nothing, the acceptance evidence arrives seconds later.
    vi.setSystemTime(dispatchedAt + SOURCE_UNDELIVERED_AFTER_MS - 1);
    expect(await releaseUndeliveredSourceDispatchNow(token, 'm-before', dispatchedAt + 1)).toBeNull();

    vi.setSystemTime(dispatchedAt + SOURCE_UNDELIVERED_AFTER_MS);
    // A newer message than the one before the click means ChatGPT may hold the prompt: never released.
    expect(await releaseUndeliveredSourceDispatchNow(token, 'm-newer', dispatchedAt + 1)).toBeNull();
    // A document that is not newer than the click saw nothing after it.
    expect(await releaseUndeliveredSourceDispatchNow(token, 'm-before', dispatchedAt)).toBeNull();
    expect(continuationByToken(token)!.sourceSend.state).toBe('dispatched-unresolved');

    const released = await releaseUndeliveredSourceDispatchNow(token, 'm-before', dispatchedAt + 1);
    expect(released).toMatchObject({ state: 'attempted-unresolved', messageId: null });
    // The next Send is the first one: the fence can be armed again, exactly once.
    expect(await dispatchContinuationSourceSendNow(token, 'm-before')).toBe(true);
    expect(await dispatchContinuationSourceSendNow(token, 'm-before')).toBe(false);
  });

  // Exit: committing, session still in chat A, not expired -> claimed or awaiting-chat, retryable.
  it.each([
    { claimed: true, back: 'claimed' },
    { claimed: false, back: 'awaiting-chat' }
  ])('restores a commit intent whose session move never landed as retryable ($back)', async ({ claimed, back }) => {
    const { token, sessionId } = await claimedTicket();
    const saved = recordAs(token, { state: 'committing', to: CHAT_B, ...(claimed ? {} : { claimedBy: null }) });
    resetContinuationsForTests();
    await restoreContinuations(saved);

    expect(continuationByToken(token)).toMatchObject({
      state: back, to: null, error: 'Recovered before the durable session move; the continuation can be retried.'
    });
    expect((await getSession(sessionId))?.conversationId).toBe(CHAT_A);
    // Retryable means the same commit can now land.
    if (claimed) {
      expect(await commitContinuation(token, CHAT_B)).toBe(true);
      expect((await getSession(sessionId))?.conversationId).toBe(CHAT_B);
    }
  });

  // Exit: committing, session still in chat A, past the 10 minute wait -> aborted (not a fresh lifetime).
  it('aborts an expired commit intent that has its handoff, with the expiry reason', async () => {
    const { token, sessionId } = await claimedTicket();
    const now = Date.now();
    // The older test of this exit stores no handoff, so it ends in the "handoff could not be recovered" branch
    // and never reaches the expiry branch. This one has the handoff, so the expiry decides.
    const saved = recordAs(token, { state: 'committing', to: CHAT_B, openedAt: now - CONTINUATION_TTL_MS - 1, touchedAt: now - CONTINUATION_TTL_MS - 1 });
    resetContinuationsForTests();
    await restoreContinuations(saved);

    expect(continuationByToken(token)).toMatchObject({
      state: 'aborted', to: null, error: 'Recovery found the continuation had already expired before the durable session move.'
    });
    expect((await getSession(sessionId))?.conversationId).toBe(CHAT_A);
  });

  // Exit: committing, session attached to a third chat -> aborted, nothing guessed.
  it('aborts a commit intent whose session sits in a chat it was never meant for', async () => {
    const { token, sessionId } = await claimedTicket();
    const saved = recordAs(token, { state: 'committing', to: CHAT_B });
    expect(await store.rebindSession(sessionId, CHAT_A, CHAT_C)).toBe(true);
    resetContinuationsForTests();
    await restoreContinuations(saved);

    expect(continuationByToken(token)).toMatchObject({
      state: 'aborted', error: 'Recovery found an unexpected session attachment and refused to guess a chat.'
    });
    expect((await getSession(sessionId))?.conversationId).toBe(CHAT_C);
  });

  // The questions other parts of the app ask about open tickets, and what each one counts as "open".
  it('answers "is there a ticket", "is the chat being compacted" and "what is pending" differently before and after the brief is asked for', async () => {
    const summary = await createSession({ title: 'queries', conversationId: CHAT_A });
    expect(anyContinuationOpen()).toBe(false);
    const { token } = await openContinuationNow(summary.id, CHAT_A);

    // Filed, not asked for: the ticket exists, the chat is not yet fenced.
    expect(anyContinuationOpen()).toBe(true);
    expect(pendingContinuations().map(entry => entry.token)).toEqual([token]);
    expect(continuationForSourceConversation(CHAT_A)?.token).toBe(token);
    expect(continuationForSession(summary.id)?.token).toBe(token);
    expect(compactingConversation(CHAT_A)).toBeNull();

    // The prompt is armed to go out: from here chat A is the one being compacted.
    expect((await beginContinuationSourceSendNow(token))?.allowed).toBe(true);
    expect(compactingConversation(CHAT_A)).toBeNull();
    expect(await dispatchContinuationSourceSendNow(token)).toBe(true);
    expect(compactingConversation(CHAT_A)?.token).toBe(token);
    expect(continuationForSourceConversation(CHAT_B)).toBeNull();

    // Ended: every question answers "nothing".
    expect(await abortContinuationNow(token, 'test')).toBe(true);
    expect(anyContinuationOpen()).toBe(false);
    expect(pendingContinuations()).toEqual([]);
    expect(continuationForSourceConversation(CHAT_A)).toBeNull();
    expect(compactingConversation(CHAT_A)).toBeNull();
  });
});
