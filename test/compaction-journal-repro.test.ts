import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { initConfigPath, defaultConfig, saveConfig } from '../src/main/config.js';
import {
  appendEvent, createSession, flushSessions, initSessionStore, readHandoffResponse,
  rebindSession, resetSessionStoreForTests, upsertMessageEvent
} from '../src/main/session/store.js';

let dir: string;
beforeEach(async () => {
  dir = await makeTempDir('clf-compaction-repro-');
  initConfigPath(dir);
  initSessionStore(dir);
  await saveConfig(defaultConfig());
});
afterEach(async () => {
  await flushSessions();
  resetSessionStoreForTests();
  await removeTempDir(dir);
});

const token = 'HandoffReplayToken12345';
const conversationId = 'f0f01301-1111-4111-8111-111111111111';
const brief = 'A complete handoff brief with a distinct task and verified outcomes.';
const message = (text: string) => ({ text, truncated: false, chars: text.length });

describe('compaction journal replay with a late final', () => {
  it.each([
    { scenario: 'a continued previous turn', continued: true, answers: 'one', expected: 'complete' },
    { scenario: 'a completed previous turn', continued: false, answers: 'one', expected: 'complete' },
    { scenario: 'only the old final', continued: true, answers: 'none', expected: 'pending' },
    { scenario: 'two finals in the handoff turn', continued: true, answers: 'two-finals', expected: 'ambiguous' },
    { scenario: 'two generations for the handoff question', continued: true, answers: 'retry', expected: 'ambiguous' },
    { scenario: 'unscoped old messages after rebind', continued: false, answers: 'one', expected: 'ambiguous', rebound: true },
    { scenario: 'exact same-chat old messages after rebind', continued: false, answers: 'one', expected: 'complete', rebound: true, scoped: true }
  ])('handles $scenario', async ({ scenario, continued, answers, expected, rebound, scoped }) => {
    const previousChat = 'f0f01301-2222-4222-8222-222222222222';
    const session = await createSession({ title: scenario, conversationId: rebound ? previousChat : conversationId });
    if (rebound) expect(await rebindSession(session.id, previousChat, conversationId)).toBe(true);
    const scope = scoped ? { conversationId } : {};
    let time = 1000;
    const user = (messageId: string, text: string) => upsertMessageEvent(session.id, {
      kind: 'user_message', source: 'extension', time: ++time, messageId, message: message(text), ...scope
    });
    const assistant = (messageId: string, turnId: string, text: string, final: boolean) =>
      upsertMessageEvent(session.id, {
        kind: 'assistant_message', source: 'extension', time: ++time, turnId, messageId, message: message(text), final
      });
    const start = (turnId: string) => appendEvent(session.id, {
      kind: 'turn_start', source: 'extension', time: ++time, turnId
    });
    const end = (turnId: string, continued = false) => appendEvent(session.id, {
      kind: 'turn_end', source: 'extension', time: ++time, turnId, outcome: 'completed', ...(continued ? { continued } : {})
    });

    await user('previous-question', 'Original task');
    await start('old-turn');
    await assistant('earlier-commentary', 'old-turn', 'Working on original task', false);
    await user('handoff-question', '[[CLF-HANDOFF:' + token + ']]\nWrite a handoff brief');
    await end('old-turn', continued);
    await start('handoff-turn');
    await assistant('late-answer', 'old-turn', 'Final answer to the original task.', true);
    if (answers !== 'none') await assistant('correct-brief', 'handoff-turn', brief, true);
    if (answers === 'two-finals') await assistant('second-brief', 'handoff-turn', 'Another brief.', true);
    await end('handoff-turn');
    if (answers === 'retry') {
      await start('retry-turn');
      await assistant('second-brief', 'retry-turn', 'Another brief.', true);
      await end('retry-turn');
    }

    const result = await readHandoffResponse(session.id, conversationId, 'handoff-question', token);
    expect(result.status).toBe(expected);
    if (expected === 'complete') expect(result).toMatchObject({ text: brief, messageId: 'correct-brief' });
  });
});
