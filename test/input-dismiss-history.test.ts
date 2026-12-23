import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as sessionStore from '../src/main/session/store.js';
import { createSession, initSessionStore, readEvents, resetSessionStoreForTests, unsetSessionRootForTests } from '../src/main/session/store.js';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, resetDurableForTests, flushDurable, writeDurableNow } from '../src/main/durable.js';
import { configureInputDelivery, dismissUnconfirmedInput, listInputs, resetInputForTests, type InputEntry } from '../src/main/session/input.js';
import { recordDeliveredInput } from '../src/main/session/input-history.js';

const T0 = 1793454400000;

// #2440: dismissing an unconfirmed tool message must not drop the history record that was still waiting to be written.
describe('dismissing an unconfirmed tool message', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-dismiss-history-'));
    initConfigPath(directory);
    initSessionStore(directory);
    resetSessionStoreForTests();
    resetInputForTests();
    resetDurableForTests();
    initDurableStore(directory);
    configureInputDelivery({ recordDelivered: recordDeliveredInput, applyAutomation: async () => undefined, changed: () => {} });
    await saveConfig(defaultConfig());
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await flushDurable();
    resetInputForTests();
    resetDurableForTests();
    configureInputDelivery({ applyAutomation: async () => undefined, changed: () => {} });
    resetSessionStoreForTests();
    unsetSessionRootForTests();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const offered = async (): Promise<{ row: InputEntry; sessionId: string }> => {
    const session = await createSession({ title: 'Dismiss history', conversationId: randomUUID() });
    const row: InputEntry = { id: randomUUID(), sessionId: session.id, conversationId: session.conversationId, text: 'Handed out', mode: 'auto',
      dueAt: 0, model: null, reasoningEffort: null, state: 'tool', owner: 'req-1', createdAt: T0, offeredAt: T0 + 5, toolTurnId: 'turn-1' };
    await writeDurableNow('session-input', [row]);
    resetInputForTests();
    configureInputDelivery({ recordDelivered: recordDeliveredInput, applyAutomation: async () => undefined, changed: () => {} });
    return { row, sessionId: session.id };
  };
  const userMessages = async (sessionId: string) => (await readEvents(sessionId, { kinds: ['user_message'] }))
    .filter((event) => event.kind === 'user_message');

  it('still writes the history record its failed first attempt left pending', async () => {
    const { row, sessionId } = await offered();
    const write = vi.spyOn(sessionStore, 'upsertMessageEvent').mockRejectedValue(new Error('temporary write failure'));
    await listInputs();
    expect(await userMessages(sessionId)).toHaveLength(0);
    expect(await dismissUnconfirmedInput(row.id)).toBe('dismissed');
    write.mockRestore();
    await listInputs();
    expect(await userMessages(sessionId)).toEqual([expect.objectContaining({ messageId: 'input:' + row.id, inputId: row.id, inputDelivery: 'offered' })]);
    expect((await listInputs())[0]).toMatchObject({ state: 'cancelled', historyRecorded: true });
  });

  it('keeps it unconfirmed, cancelled and not offered again after a restart', async () => {
    const { row } = await offered();
    expect(await dismissUnconfirmedInput(row.id)).toBe('dismissed');
    await flushDurable();
    resetInputForTests();
    configureInputDelivery({ recordDelivered: recordDeliveredInput, applyAutomation: async () => undefined, changed: () => {} });
    const [reloaded] = await listInputs();
    expect(reloaded).toMatchObject({ id: row.id, state: 'cancelled', cancelledByUser: true });
    const { offerToolInput } = await import('../src/main/session/input.js');
    const batch = await offerToolInput(row.sessionId, row.conversationId, 'req-2', T0 + 100);
    expect(batch.messages).toEqual([]);
  });

  it('does not record a cancelled browser claim as a handout', async () => {
    const session = await createSession({ title: 'Cancelled claim', conversationId: randomUUID() });
    const claim: InputEntry = { id: randomUUID(), sessionId: session.id, conversationId: session.conversationId, text: 'Claimed', mode: 'auto',
      dueAt: 0, model: null, reasoningEffort: null, state: 'cancelled', cancelledByUser: true, owner: 'page', createdAt: T0, offeredAt: T0 + 5,
      requiresAuthorization: true, error: 'Not sent: this delivery was cancelled before Send was authorized.' };
    await writeDurableNow('session-input', [claim]);
    resetInputForTests();
    configureInputDelivery({ recordDelivered: recordDeliveredInput, applyAutomation: async () => undefined, changed: () => {} });
    await listInputs();
    expect(await userMessages(session.id)).toEqual([]);
  });
});
