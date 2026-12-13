import { afterEach, expect, it, vi } from 'vitest';
import { createSession, initSessionStore, rebindSession, flushSessions, upsertMessageEvent } from '../src/main/session/store.js';
import { initDurableStore, flushDurable } from '../src/main/durable.js';
import * as durable from '../src/main/durable.js';
import * as store from '../src/main/session/store.js';
import { clearOwedContinue, owedContinueFor, noteOwedContinue, setOwedQuietForTests, resetOwedContinuesForTests } from '../src/main/owed-continue.js';
import { acknowledgeBrowserInput, authorizeBrowserInput, claimBrowserInput, deliveryProof, enqueueInput, fileRotationContinueAfterStop, listInputs, pendingBrowserInputs, resetInputForTests, ownUnsentTexts, withdrawOwnContinuesAfterStop, rotationDelivery, hasQueuedAfterTurnInput, publishBrowserDecision } from '../src/main/session/input.js';
import { makeTempDir, removeTempDir } from './helpers.js';

afterEach(() => { resetOwedContinuesForTests(); resetInputForTests(); });

async function fixture(conversationId = 'chat-A') {
  const dir = await makeTempDir('cos-continue-rebind-');
  initSessionStore(dir);
  initDurableStore(dir);
  resetInputForTests();
  const session = await createSession({ conversationId });
  return { dir, session, async close() { resetOwedContinuesForTests(); await flushSessions(); await flushDurable(); await removeTempDir(dir); } };
}

it('files a valid after-Stop Continue in its original chat without reviving unsent authority on restart', async () => {
  const { session, close } = await fixture();
  try {
    const row = await fileRotationContinueAfterStop(session.id, 'turn-A', 'chat-A');
    expect(row).toMatchObject({ state: 'queued', conversationId: 'chat-A', queuedTurn: { conversationId: 'chat-A', turnId: 'turn-A' } });
    expect((await listInputs()).find(entry => entry.id === row!.id)?.state).toBe('queued');
    resetInputForTests();
    expect((await listInputs()).find(entry => entry.id === row!.id)).toMatchObject({
      state: 'cancelled', conversationId: 'chat-A', queuedTurn: { conversationId: 'chat-A', turnId: 'turn-A' }
    });
  } finally { await close(); }
});

it('retires an already filed after-Stop Continue on rebind, including after restart', async () => {
  const { session, close } = await fixture();
  try {
    const row = await fileRotationContinueAfterStop(session.id, 'turn-A', 'chat-A');
    expect(row).not.toBeNull();
    expect(await rebindSession(session.id, 'chat-A', 'chat-B')).toBe(true);
    expect((await listInputs()).find(entry => entry.id === row!.id)?.state).toBe('cancelled');
    resetInputForTests();
    expect((await pendingBrowserInputs()).some(entry => entry.id === row!.id)).toBe(false);
    expect(await claimBrowserInput(row!.id, 'page-B', 'chat-B', true)).toBeNull();
    expect((await listInputs()).find(entry => entry.id === row!.id)).toMatchObject({
      state: 'cancelled', conversationId: 'chat-A'
    });
    resetInputForTests();
    expect((await listInputs()).find(entry => entry.id === row!.id)?.state).toBe('cancelled');
  } finally { await close(); }
});

it('does not enqueue an owed Continue in B when Compact & Resume rebinds A to B after the retry check', async () => {
  const { session, close } = await fixture();
  let release!: () => void, entered!: () => void, done!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const inFile = new Promise<void>(resolve => { entered = resolve; });
  const filed = new Promise<void>(resolve => { done = resolve; });
  try {
    setOwedQuietForTests(5);
    noteOwedContinue('chat-A', session.id, 'turn-A', {
      now: Date.now, state: async () => 'open',
      file: async (id, turn, conversation, stillOwed) => {
        entered(); await hold;
        try { return await fileRotationContinueAfterStop(id, turn, conversation, stillOwed); }
        finally { done(); }
      }
    });
    await inFile;
    expect(await rebindSession(session.id, 'chat-A', 'chat-B')).toBe(true);
    release(); await filed;
    expect((await listInputs()).filter(row => row.sessionId === session.id)).toEqual([]);
  } finally { release(); await close(); }
});

it('manual Stop cancels an owed Continue while its retry awaits filing', async () => {
  const { session, close } = await fixture();
  let release!: () => void, entered!: () => void, done!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const inFile = new Promise<void>(resolve => { entered = resolve; });
  const filed = new Promise<void>(resolve => { done = resolve; });
  try {
    setOwedQuietForTests(5);
    noteOwedContinue('chat-A', session.id, 'turn-A', {
      now: Date.now, state: async () => 'open',
      file: async (id, turn, conversation, stillOwed) => {
        entered(); await hold;
        try { return await fileRotationContinueAfterStop(id, turn, conversation, stillOwed); }
        finally { done(); }
      }
    });
    await inFile;
    clearOwedContinue('chat-A');
    release(); await filed;
    expect((await listInputs()).filter(row => row.sessionId === session.id)).toEqual([]);
  } finally { release(); await close(); }
});

it('withdraws an owed Continue revoked during its durable filing, before it can be claimed', async () => {
  const { session, close } = await fixture();
  let release!: () => void, entered!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const inWrite = new Promise<void>(resolve => { entered = resolve; });
  let current = true;
  const write = durable.writeDurableNow;
  const spy = vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (...args) => {
    expect(args[0]).toBe('session-input');
    entered(); await hold;
    return write(...args);
  });
  const filing = fileRotationContinueAfterStop(session.id, 'turn-A', 'chat-A', () => current);
  try {
    await inWrite;
    current = false;
    release();
    expect(await filing).toBeNull();
    expect((await listInputs()).filter(row => row.sessionId === session.id && row.state === 'queued')).toEqual([]);
    resetInputForTests();
    expect((await listInputs()).filter(row => row.sessionId === session.id && row.state === 'queued')).toEqual([]);
  } finally { release(); await filing; spy.mockRestore(); await close(); }
});

it('retires a revoked after-Stop row before any subsequent offer or claim', async () => {
  const { session, close } = await fixture();
  let owed = true;
  try {
    const row = await fileRotationContinueAfterStop(session.id, 'turn-A', 'chat-A', () => owed);
    expect(row?.state).toBe('queued');
    owed = false;
    expect((await listInputs()).find(entry => entry.id === row!.id)?.state).toBe('cancelled');
    expect((await pendingBrowserInputs()).some(entry => entry.id === row!.id)).toBe(false);
    expect(await claimBrowserInput(row!.id, 'page-A', 'chat-A', true)).toBeNull();
  } finally { await close(); }
});

it.each([false, true])('retires a row from the crash boundary after first durable filing (compensation failure=%s)', async fail => {
  const { dir, session, close } = await fixture();
  let owed = true;
  let snapshot: unknown;
  const write = durable.writeDurableNow;
  const spy = vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (...args) => {
    await write(...args);
    snapshot = await durable.readDurable('session-input', { strict: true });
    owed = false;
  });
  if (fail) spy.mockRejectedValueOnce(new Error('injected compensation write failure'));
  try {
    const filing = fileRotationContinueAfterStop(session.id, 'turn-A', 'chat-A', () => owed);
    if (fail) await expect(filing).rejects.toThrow('injected compensation write failure');
    else await expect(filing).resolves.toBeNull();
    expect(snapshot).toEqual([expect.objectContaining({ state: 'queued', afterStop: true })]);
    spy.mockRestore();
    // Restore the real durable first-write snapshot; discard process-local retries.
    durable.resetDurableForTests();
    initDurableStore(dir);
    if (!fail) await write('session-input', snapshot);
    resetInputForTests();
    resetOwedContinuesForTests();
    const rows = await listInputs();
    expect(rows).toEqual([expect.objectContaining({ state: 'cancelled', conversationId: 'chat-A', afterStop: true })]);
    expect((await pendingBrowserInputs()).some(row => row.id === rows[0]!.id)).toBe(false);
    expect(await claimBrowserInput(rows[0]!.id, 'page-A', 'chat-A', true)).toBeNull();
    expect(await durable.readDurable('session-input')).toEqual([expect.objectContaining({ state: 'cancelled' })]);
  } finally { spy.mockRestore(); await close(); }
});

it('cold recovery preserves authorized and ambiguous legacy receipts and authored rows, failing closed if repair cannot save', async () => {
  const { dir, session, close } = await fixture();
  try {
    const row = await fileRotationContinueAfterStop(session.id, 'turn-A', 'chat-A');
    expect(row).not.toBeNull();
    const now = Date.now();
    const next = [
      row!,
      { ...row!, id: '11111111-1111-4111-8111-111111111111', state: 'browser', owner: 'authorized-page', offeredAt: now, requiresAuthorization: true, sendAuthorizedAt: now },
      { ...row!, id: '22222222-2222-4222-8222-222222222222', state: 'browser', owner: 'legacy-page', offeredAt: now, requiresAuthorization: false },
      { ...row!, id: '33333333-3333-4333-8333-333333333333', state: 'browser', owner: 'unspent-page', offeredAt: now, requiresAuthorization: true },
      { ...row!, id: '44444444-4444-4444-8444-444444444444', purpose: undefined, afterStop: undefined, authoredSource: 'text', text: 'Authored user work' }
    ];
    await durable.writeDurableNow('session-input', next);
    durable.resetDurableForTests(); initDurableStore(dir); resetInputForTests();
    const spy = vi.spyOn(durable, 'writeDurableNow').mockRejectedValueOnce(new Error('cannot save recovery'));
    try { await expect(listInputs()).rejects.toThrow('cannot save recovery'); }
    finally { spy.mockRestore(); }
    const recovered = await listInputs();
    expect(recovered.find(item => item.id === row!.id)?.state).toBe('cancelled');
    expect(recovered.find(item => item.id === '33333333-3333-4333-8333-333333333333')?.state).toBe('cancelled');
    expect(recovered.find(item => item.id === '11111111-1111-4111-8111-111111111111')).toMatchObject({ state: 'cancelled', owner: 'authorized-page', sendAuthorizedAt: now });
    expect(recovered.find(item => item.id === '22222222-2222-4222-8222-222222222222')).toMatchObject({ state: 'cancelled', owner: 'legacy-page' });
    expect(recovered.find(item => item.id === '44444444-4444-4444-8444-444444444444')).toMatchObject({ state: 'queued', text: 'Authored user work' });
  } finally { await close(); }
});

it('does not publish Send authority if the owed Continue is revoked during authorization', async () => {
  const { session, close } = await fixture();
  let owed = true;
  try {
    const row = await fileRotationContinueAfterStop(session.id, 'turn-A', 'chat-A', () => owed);
    expect(row).not.toBeNull();
    expect(await claimBrowserInput(row!.id, 'page-A', 'chat-A', true)).not.toBeNull();
    const write = durable.writeDurableNow;
    const spy = vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (...args) => {
      await write(...args);
      owed = false;
    });
    try { expect(await authorizeBrowserInput(row!.id, 'page-A', 'chat-A')).toBe(false); }
    finally { spy.mockRestore(); }
    resetInputForTests();
    const retired = (await listInputs()).find(item => item.id === row!.id)!;
    expect(retired.state).toBe('cancelled');
    expect(deliveryProof(retired)).toBe('not_sent');
    expect(retired.sendAuthorizedAt).toBeUndefined();
    expect(await claimBrowserInput(row!.id, 'other-page', 'chat-A', true)).toBeNull();
  } finally { await close(); }
});

const nativeChat = '00000000-0000-4000-8000-000000000123';
const nativeMessage = '00000000-0000-4000-8000-000000000124';
async function authored(sessionId: string) {
  return enqueueInput({ id: '00000000-0000-4000-8000-000000000125', sessionId, text: 'Keep my authored instruction', mode: 'auto', dueAt: 0, model: null, reasoningEffort: null });
}
async function cold(dir: string) {
  durable.resetDurableForTests(); initDurableStore(dir); resetInputForTests(); resetOwedContinuesForTests();
}
it('after-Stop revocation frees the queue even when its compensating authorization write fails', async () => {
  const { dir, session, close } = await fixture(nativeChat);
  let owed = true;
  try {
    const row = (await fileRotationContinueAfterStop(session.id, 'turn-A', nativeChat, () => owed))!;
    expect(await claimBrowserInput(row.id, 'page-A', nativeChat, true)).not.toBeNull();
    const write = durable.writeDurableNow;
    const spy = vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (...args) => { await write(...args); owed = false; })
      .mockRejectedValueOnce(new Error('withdrawal write failed'));
    try { await expect(authorizeBrowserInput(row.id, 'page-A', nativeChat)).rejects.toThrow('withdrawal write failed'); }
    finally { spy.mockRestore(); }
    const retired = (await listInputs()).find(item => item.id === row.id)!;
    expect(retired.state).toBe('cancelled');
    expect(deliveryProof(retired)).toBe('not_sent');
    expect(retired.sendAuthorizedAt).toBeUndefined();
    expect(await acknowledgeBrowserInput(row.id, 'page-A', nativeChat, nativeMessage)).toBe(false);
    const user = await authored(session.id);
    await cold(dir);
    expect((await listInputs()).find(item => item.id === user.id)).toMatchObject({ state: 'queued', text: user.text });
    expect(await claimBrowserInput(row.id, 'page-A', nativeChat, true)).toBeNull();
    expect(await claimBrowserInput(user.id, 'page-user', nativeChat, true)).not.toBeNull();
  } finally { await close(); }
});

it.each(['before-reply', 'after-reply', 'failed-withdrawal'] as const)('after-Stop crash at authorization boundary (%s) releases queue without replay and accepts exact late receipt', async phase => {
  const { dir, session, close } = await fixture(nativeChat);
  let owed = true;
  try {
    const row = (await fileRotationContinueAfterStop(session.id, 'turn-A', nativeChat, () => owed))!;
    expect(await claimBrowserInput(row.id, 'page-A', nativeChat, true)).not.toBeNull();
    const write = durable.writeDurableNow;
    let snapshot: unknown;
    const spy = vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (...args) => {
      await write(...args);
      snapshot = await durable.readDurable('session-input', { strict: true });
      if (phase !== 'after-reply') owed = false;
    });
    if (phase === 'failed-withdrawal') spy.mockRejectedValueOnce(new Error('withdrawal write failed'));
    try {
      const sending = authorizeBrowserInput(row.id, 'page-A', nativeChat);
      if (phase === 'failed-withdrawal') await expect(sending).rejects.toThrow('withdrawal write failed');
      else await expect(sending).resolves.toBe(phase === 'after-reply');
    } finally { spy.mockRestore(); }
    expect(snapshot).toEqual([expect.objectContaining({ state: 'browser', sendAuthorizedAt: expect.any(Number) })]);
    // Replay the real bytes written before the response could leave the app.
    // The cold process cannot distinguish that boundary from a delivered reply.
    await cold(dir); await write('session-input', snapshot);
    const retired = (await listInputs()).find(item => item.id === row.id)!;
    expect(retired.state).toBe('cancelled');
    expect(deliveryProof(retired)).toBe('unconfirmed');
    expect(await claimBrowserInput(row.id, 'page-A', nativeChat, true)).toBeNull();
    expect(await authorizeBrowserInput(row.id, 'page-A', nativeChat)).toBe(false);
    expect(await fileRotationContinueAfterStop(session.id, 'turn-A', nativeChat)).toBeNull();
    const user = await authored(session.id);
    expect(await claimBrowserInput(user.id, 'page-user', nativeChat, true)).not.toBeNull();
    expect(await acknowledgeBrowserInput(row.id, 'other-page', nativeChat, nativeMessage)).toBe(false);
    expect(await acknowledgeBrowserInput(row.id, 'page-A', 'wrong-chat', nativeMessage)).toBe(false);
    expect(await acknowledgeBrowserInput(row.id, 'page-A', nativeChat)).toBe(false);
    // A genuinely delivered Send may still be acknowledged after the crash.
    if (phase === 'after-reply') {
      expect(await acknowledgeBrowserInput(row.id, 'page-A', nativeChat, nativeMessage)).toBe(true);
      const confirmed = (await listInputs()).find(item => item.id === row.id)!;
      expect(deliveryProof(confirmed)).toBe('sent');
    }
    expect((await listInputs()).find(item => item.id === user.id)).toMatchObject({ text: user.text, state: 'browser' });
    await cold(dir);
    expect((await listInputs()).find(item => item.id === row.id)?.state).toBe('cancelled');
    expect(await claimBrowserInput(row.id, 'page-A', nativeChat, true)).toBeNull();
    expect((await listInputs()).find(item => item.id === user.id)?.text).toBe(user.text);
  } finally { await close(); }
});

it('after-Stop claims require separate authorization and refuse pre-grant ACK', async () => {
  const { session, close } = await fixture(nativeChat);
  try {
    const row = (await fileRotationContinueAfterStop(session.id, 'turn-A', nativeChat))!;
    expect(await claimBrowserInput(row.id, 'old-page', nativeChat, false)).toBeNull();
    expect(await claimBrowserInput(row.id, 'page-A', nativeChat, true)).not.toBeNull();
    expect(await acknowledgeBrowserInput(row.id, 'page-A', nativeChat, nativeMessage)).toBe(false);
    expect(await authorizeBrowserInput(row.id, 'page-A', nativeChat)).toBe(true);
    expect(await acknowledgeBrowserInput(row.id, 'page-A', nativeChat, nativeMessage)).toBe(true);
    expect(await fileRotationContinueAfterStop(session.id, 'turn-A', nativeChat)).toBeNull();
  } finally { await close(); }
});


it('counts only the current Stop retirement and retains the exact unsent draft after a composer remount', async () => {
  const { session, close } = await fixture(nativeChat);
  let owed = true;
  try {
    const row = (await fileRotationContinueAfterStop(session.id, 'turn-A', nativeChat, () => owed))!;
    expect(await claimBrowserInput(row.id, 'page-A', nativeChat, true)).not.toBeNull();
    owed = false;
    expect(await withdrawOwnContinuesAfterStop(session.id, 'turn-A')).toBe(1);
    expect(await withdrawOwnContinuesAfterStop(session.id, 'turn-A')).toBe(0);
    const retired = (await listInputs()).find(item => item.id === row.id)!;
    expect(retired).toMatchObject({ state: 'cancelled', owner: null, offeredAt: expect.any(Number), requiresAuthorization: true });
    expect(deliveryProof(retired)).toBe('not_sent');
    expect(await ownUnsentTexts(nativeChat, 'next-input')).toContain(row.text);
    expect(await acknowledgeBrowserInput(row.id, 'page-A', nativeChat, nativeMessage)).toBe(false);
  } finally { await close(); }
});

it.each([false, true])('after-Stop authorization checks a newly recorded question without mistaking an automatic echo for the person (%s)', async automatic => {
  const { session, close } = await fixture(nativeChat);
  try {
    const row = (await fileRotationContinueAfterStop(session.id, 'turn-A', nativeChat))!;
    expect(await claimBrowserInput(row.id, 'page-A', nativeChat, true)).not.toBeNull();
    const write = durable.writeDurableNow;
    const spy = vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (...args) => {
      await write(...args);
      await upsertMessageEvent(session.id, { kind: 'user_message', time: row.createdAt + 1, source: 'extension',
        conversationId: nativeChat, messageId: nativeMessage,
        message: { text: automatic ? row.text : 'My new question', chars: automatic ? row.text.length : 15, truncated: false },
        ...(automatic ? { automatic: true as const } : {}) }, { work: true });
    });
    try { expect(await authorizeBrowserInput(row.id, 'page-A', nativeChat)).toBe(automatic); }
    finally { spy.mockRestore(); }
    const result = (await listInputs()).find(item => item.id === row.id)!;
    if (!automatic) {
      expect(deliveryProof(result)).toBe('not_sent');
      expect(await acknowledgeBrowserInput(row.id, 'page-A', nativeChat, nativeMessage)).toBe(false);
    } else {
      expect(result.sendAuthorizedAt).toBeDefined();
      expect(await acknowledgeBrowserInput(row.id, 'page-A', nativeChat, nativeMessage)).toBe(true);
    }
  } finally { await close(); }
});

it.each((['claim', 'authorize'] as const).flatMap(phase =>
  (['old-provider-time', 'unknown-provider-time', 'new-provider-time', 'new-live-proof'] as const).map(scenario => ({ phase, scenario }))))(
  'after-Stop $phase distinguishes $scenario history first discovered after filing', async ({ phase, scenario }) => {
    const { session, close } = await fixture(nativeChat);
    try {
      const owed = noteOwedContinue(nativeChat, session.id, 'turn-A', {
        now: Date.now, state: async () => 'pending', file: async () => null
      });
      const row = (await fileRotationContinueAfterStop(session.id, 'turn-A', nativeChat, owed))!;
      if (phase === 'authorize') expect(await claimBrowserInput(row.id, 'page-A', nativeChat, true)).not.toBeNull();
      const write = durable.writeDurableNow;
      const authoredAt = scenario === 'old-provider-time' ? row.createdAt - 60_000
        : scenario === 'new-provider-time' ? row.createdAt + 1 : undefined;
      const spy = vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (...args) => {
        await write(...args);
        const historical = await upsertMessageEvent(session.id, {
          kind: 'user_message', time: authoredAt ?? row.createdAt + 1, source: 'extension',
          ...(authoredAt !== undefined ? { authoredAt } : {}), conversationId: nativeChat, messageId: nativeMessage,
          message: { text: 'Discovered question', chars: 19, truncated: false }
        }, { work: false, preferTime: authoredAt !== undefined });
        expect((await store.getSession(session.id))?.nativeQuestion?.origin).toBe(historical.event.origin);
        // A subsequent sparse re-observation must not turn the same history into new work.
        await upsertMessageEvent(session.id, {
          kind: 'user_message', time: row.createdAt + 2, source: 'extension',
          conversationId: nativeChat, messageId: nativeMessage,
          message: { text: 'Discovered question', chars: 19, truncated: false }, model: 'GPT-6'
        }, { work: false });
        if (scenario === 'new-live-proof') await upsertMessageEvent(session.id, {
          kind: 'user_message', time: row.createdAt + 2, source: 'extension',
          conversationId: nativeChat, messageId: nativeMessage,
          message: { text: 'Discovered question', chars: 19, truncated: false }, model: 'GPT-6'
        }, { work: true });
      });
      const shouldSend = scenario === 'old-provider-time' || scenario === 'unknown-provider-time';
      try {
        const allowed = phase === 'claim' ? !!await claimBrowserInput(row.id, 'page-A', nativeChat, true)
          : await authorizeBrowserInput(row.id, 'page-A', nativeChat);
        expect(allowed).toBe(shouldSend);
      } finally { spy.mockRestore(); }
      expect(owedContinueFor(nativeChat) !== null).toBe(shouldSend);
      if (shouldSend && phase === 'claim') expect(await authorizeBrowserInput(row.id, 'page-A', nativeChat)).toBe(true);
      expect(await acknowledgeBrowserInput(row.id, 'page-A', nativeChat, nativeMessage)).toBe(shouldSend);
    } finally { await close(); }
  }
);

it.each([true, false])('uses the Stop time even when history was recorded before the retry was filed (newer=%s)', async newer => {
  const { session, close } = await fixture(nativeChat);
  const clock = { now: Date.now() };
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
  try {
    const stoppedAt = clock.now;
    const owed = noteOwedContinue(nativeChat, session.id, 'turn-A', {
      now: Date.now, state: async () => 'pending', file: async () => null
    });
    // The watchdog has checked the chat, but history lands before the filing
    // takes the session fence. That question is already in the filing's origin.
    clock.now = stoppedAt + 45_000;
    const authoredAt = stoppedAt + (newer ? 30_000 : -30_000);
    await upsertMessageEvent(session.id, {
      kind: 'user_message', time: authoredAt, authoredAt, source: 'extension',
      conversationId: nativeChat, messageId: nativeMessage,
      message: { text: 'History before filing', chars: 21, truncated: false }
    }, { work: false, preferTime: true });
    const row = (await fileRotationContinueAfterStop(session.id, 'turn-A', nativeChat, owed))!;
    expect(row.createdAt).toBe(stoppedAt + 45_000);
    expect(!!await claimBrowserInput(row.id, 'page-A', nativeChat, true)).toBe(!newer);
    expect(owedContinueFor(nativeChat) === null).toBe(newer);
    if (newer) {
      const retired = (await listInputs()).find(entry => entry.id === row.id)!;
      expect(deliveryProof(retired)).toBe('not_sent');
    } else {
      expect(await authorizeBrowserInput(row.id, 'page-A', nativeChat)).toBe(true);
    }
  } finally { spy.mockRestore(); await close(); }
});

it.each(['rotationDelivery', 'hasQueuedAfterTurnInput', 'publishBrowserDecision'] as const)('serializes retirement in %s with concurrent authored enqueue', async reader => {
  const { dir, session, close } = await fixture(nativeChat);
  let release!: () => void, entered!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const inRead = new Promise<void>(resolve => { entered = resolve; });
  let owed = true;
  try {
    const row = (await fileRotationContinueAfterStop(session.id, 'turn-A', nativeChat, () => owed))!;
    owed = false;
    const get = store.getSession;
    const spy = vi.spyOn(store, 'getSession').mockImplementationOnce(async id => {
      entered(); await hold; return get(id);
    });
    const read = reader === 'rotationDelivery' ? rotationDelivery(row.id)
      : reader === 'hasQueuedAfterTurnInput' ? hasQueuedAfterTurnInput(session.id)
        : publishBrowserDecision('missing', 'page', nativeChat, 'partial');
    let enqueue: ReturnType<typeof authored> | undefined;
    try {
      await inRead;
      enqueue = authored(session.id);
      // Give the ready outbox chain its turn; while the reader owns it, enqueue cannot enter load().
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { release(); await read; if (enqueue) await enqueue; spy.mockRestore(); }
    const user = await enqueue!;
    expect((await listInputs()).find(item => item.id === user.id)?.text).toBe(user.text);
    await cold(dir);
    expect((await listInputs()).find(item => item.id === user.id)?.text).toBe(user.text);
  } finally { release(); await close(); }
});
