import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as sessionStore from '../src/main/session/store.js';
import { createSession, initSessionStore, readEvents, resetSessionStoreForTests, unsetSessionRootForTests } from '../src/main/session/store.js';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, resetDurableForTests, flushDurable, writeDurableNow } from '../src/main/durable.js';
import { configureInputDelivery, listInputs, resetInputForTests, type InputEntry } from '../src/main/session/input.js';
import { recordDeliveredInput } from '../src/main/session/input-history.js';
import { getLog, resetLoggerForTests } from '../src/main/logger.js';

const T0 = 1793454400000;

// A delivered message whose history entry cannot be written stays pending and is retried. That retry used to be
// silent, so a store that keeps failing left the chat without the message and nothing in the log said why.
describe('a history entry that cannot be recorded yet', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-history-publish-log-'));
    initConfigPath(directory);
    initSessionStore(directory);
    resetSessionStoreForTests();
    resetInputForTests();
    resetDurableForTests();
    resetLoggerForTests();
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
    const session = await createSession({ title: 'History publish log', conversationId: randomUUID() });
    const row: InputEntry = { id: randomUUID(), sessionId: session.id, conversationId: session.conversationId, text: 'Handed out', mode: 'auto',
      dueAt: 0, model: null, reasoningEffort: null, state: 'tool', owner: 'req-1', createdAt: T0, offeredAt: T0 + 5, toolTurnId: 'turn-1' };
    await writeDurableNow('session-input', [row]);
    resetInputForTests();
    configureInputDelivery({ recordDelivered: recordDeliveredInput, applyAutomation: async () => undefined, changed: () => {} });
    return { row, sessionId: session.id };
  };
  const lines = (id: string) => getLog().map(entry => entry.message).filter(line => line.includes(id) && line.includes('history'));

  it('is logged once per message, without the error text, and recorded when the store works again', async () => {
    const { row, sessionId } = await offered();
    const write = vi.spyOn(sessionStore, 'upsertMessageEvent').mockRejectedValue(new Error('fixture-only write failure at /private/path'));
    for (let i = 0; i < 3; i++) await listInputs();
    expect(lines(row.id)).toHaveLength(1);
    expect(lines(row.id)[0]).not.toMatch(/fixture-only|private\/path|Handed out/);
    write.mockRestore();
    await listInputs();
    expect((await readEvents(sessionId, { kinds: ['user_message'] })).filter(event => event.kind === 'user_message')).toHaveLength(1);
    expect((await listInputs())[0]).toMatchObject({ historyRecorded: true });
  });

  it('is not logged again once the retry has succeeded', async () => {
    const { row } = await offered();
    const write = vi.spyOn(sessionStore, 'upsertMessageEvent').mockRejectedValue(new Error('first'));
    await listInputs();
    write.mockRestore();
    await listInputs();
    expect((await listInputs())[0]).toMatchObject({ historyRecorded: true });
    expect(lines(row.id)).toHaveLength(1);
  });

  it('says nothing when the record works', async () => {
    const { row } = await offered();
    await listInputs();
    expect(lines(row.id)).toHaveLength(0);
  });
});
