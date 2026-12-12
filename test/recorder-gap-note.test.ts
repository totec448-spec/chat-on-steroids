import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { recordChatObservations, resetRecorderForTests } from '../src/main/session/recorder.js';
import { APP_NOTES } from '../src/shared/app-notes.js';
import { flushSessions, initSessionStore, readEvents, resetSessionStoreForTests } from '../src/main/session/store.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let directory: string;
beforeAll(async () => {
  directory = await makeTempDir('cos-gap-note-');
  initConfigPath(directory);
  initSessionStore(directory);
  await saveConfig(defaultConfig());
});
beforeEach(() => { resetRecorderForTests(); });
afterAll(async () => { resetRecorderForTests(); resetSessionStoreForTests(); await removeTempDir(directory); });

// #2436: turns written while no page was attached reach the record from the page's history when it is adopted; say so.
const history = (messageId: string, time: number, text = 'history') =>
  ({ kind: 'user_message' as const, messageId, text, time, authoredTime: true });
const gapNotes = async (sessionId: string) =>
  (await readEvents(sessionId, { kinds: ['note'] })).filter(event => event.kind === 'note' && event.key === APP_NOTES.recordGap);

it('notes a gap when the page history adds a newer question the record did not have', async () => {
  const opened = await recordChatObservations('gap-new-question', [{ kind: 'user_message', messageId: 'q1', text: 'First', time: 1_000, authoredNow: true }]);
  await flushSessions();
  await recordChatObservations('gap-new-question', [history('q1', 1_000, 'First'), history('q2', 5_000, 'Written while away')]);
  const notes = await gapNotes(opened.sessionId!);
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({ source: 'app', kind: 'note' });
});

it.each([
  ['a history that only repeats the record', ['q1']],
  ['an older question the record never had', ['q0']],
] as const)('does not note %s', async (_name, ids) => {
  const conversation = 'gap-none-' + ids.join('-');
  const opened = await recordChatObservations(conversation, [{ kind: 'user_message', messageId: 'q1', text: 'First', time: 1_000, authoredNow: true }]);
  await recordChatObservations(conversation, ids.map(id => history(id, id === 'q0' ? 500 : 1_000)));
  expect(await gapNotes(opened.sessionId!)).toHaveLength(0);
});

it('does not note the first adoption of a chat the record has never seen', async () => {
  const opened = await recordChatObservations('gap-first-adoption', [history('a1', 100), history('a2', 200)]);
  expect(await gapNotes(opened.sessionId!)).toHaveLength(0);
});

it('does not note a message the person just sent from the page, and notes a gap only once per burst', async () => {
  const opened = await recordChatObservations('gap-live-and-burst', [{ kind: 'user_message', messageId: 'q1', text: 'First', time: 1_000, authoredNow: true }]);
  await recordChatObservations('gap-live-and-burst', [{ kind: 'user_message', messageId: 'q2', text: 'Typed now', time: 2_000, authoredNow: true }]);
  expect(await gapNotes(opened.sessionId!)).toHaveLength(0);
  await recordChatObservations('gap-live-and-burst', [history('q3', 5_000)]);
  await recordChatObservations('gap-live-and-burst', [history('q4', 6_000)]);
  expect(await gapNotes(opened.sessionId!)).toHaveLength(1);
});
