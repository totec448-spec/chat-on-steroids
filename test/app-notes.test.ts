import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { resetLoggerForTests } from '../src/main/logger.js';
import { recordAppNote, recordChatObservations, resetRecorderForTests } from '../src/main/session/recorder.js';
import { initSessionStore, readEvents, resetSessionStoreForTests } from '../src/main/session/store.js';
import { APP_NOTES, fillNote, isAppNoteKey } from '../src/shared/app-notes.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const LOCALES = ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'];
let directory = '';

beforeAll(async () => {
  directory = await makeTempDir('clf-app-notes-');
  initConfigPath(directory);
  initSessionStore(directory);
  await saveConfig(defaultConfig());
});
beforeEach(() => { resetLoggerForTests(); resetRecorderForTests(); resetSessionStoreForTests(); });
afterAll(async () => { resetLoggerForTests(); resetRecorderForTests(); resetSessionStoreForTests(); await removeTempDir(directory); });

it('fills a note template with its arguments, and leaves a missing one visible', () => {
  expect(fillNote('Paused after {0} tries ("{1}")', ['3', 'same answer'])).toBe('Paused after 3 tries ("same answer")');
  expect(fillNote('Paused after {0} tries', [])).toBe('Paused after {0} tries');
  expect(fillNote('No arguments', undefined)).toBe('No arguments');
});

it('keeps the English sentences that the recovery banner and the stopped-chat detection read', () => {
  // renderer/recovery-episode.ts and the banner recognise these by their recorded words; migrating a site must not change them.
  expect(fillNote(APP_NOTES.recoveryGivenUp, ['10'])).toBe('Stopped trying to recover this chat: 10 attempts were offered to the browser and none was picked up, so this chat has no page to reload. Open its tab again and recovery resumes.');
  expect(fillNote(APP_NOTES.compactionWaiting, ['3'])).toBe("Compact & Resume is still waiting for this chat's handoff: 3 reloads did not collect it. The request was already sent, so it is not sent again. Open the chat to let it finish, or cancel compaction to return to it.");
  expect(fillNote(APP_NOTES.goalPausedRepeat, ['done'])).toBe('Goal paused: ChatGPT gave the same answer three times in a row ("done"). Goal sees answers, not tool results, so asking again would only repeat itself. Check the chat, then send a message or switch Goal back on.');
  expect(fillNote(APP_NOTES.goalPausedReview, ['x'])).toBe('Goal paused: the reviewer found a problem Goal cannot safely go past ("x"). Check it, then send a message or switch Goal back on.');
  expect(fillNote(APP_NOTES.goalReachedReviewerHeld, ['x'])).toBe("Goal reached. The reviewer's findings on the last step were not sent to ChatGPT: x");
  expect(APP_NOTES.chatStoppedStalled.startsWith('This chat stopped: its last turn ran for ten minutes without producing anything')).toBe(true);
  expect(APP_NOTES.chatStoppedTransport.startsWith('This chat stopped: its last turn ended in a transport failure')).toBe(true);
});

it('knows only the notes it lists, so a stored key cannot name any catalog entry', () => {
  for (const key of Object.values(APP_NOTES)) expect(isAppNoteKey(key), key).toBe(true);
  expect(isAppNoteKey('Settings')).toBe(false);
  expect(isAppNoteKey(undefined)).toBe(false);
});

it('has every app note in every language catalog, with the same placeholders', () => {
  const placeholders = (value: string) => (value.match(/\{\d+\}/g) ?? []).sort();
  for (const locale of LOCALES) {
    const catalog = JSON.parse(readFileSync(`src/renderer/locales/${locale}.json`, 'utf8')) as Record<string, string>;
    for (const key of Object.values(APP_NOTES)) {
      expect(Object.hasOwn(catalog, key), `${locale}: ${key}`).toBe(true);
      expect(placeholders(catalog[key]!), `${locale}: ${key}`).toEqual(placeholders(key));
    }
  }
});

it('records the English sentence as the forensic text and the key and arguments beside it', async () => {
  const opened = await recordChatObservations('conv-app-notes', [{ kind: 'user_message', time: 10, messageId: 'u1', text: 'hello' }]);
  const sessionId = opened.sessionId!;
  await recordAppNote(sessionId, APP_NOTES.recoveryTabShown);
  const notes = (await readEvents(sessionId, { kinds: ['note'] })).filter(event => event.kind === 'note');
  expect(notes).toHaveLength(1);
  const note = notes[0]!;
  expect(note.kind === 'note' && note.message.text).toBe(APP_NOTES.recoveryTabShown);
  expect(note.kind === 'note' && note.key).toBe(APP_NOTES.recoveryTabShown);
  expect(note.kind === 'note' && note.args).toBeUndefined();
});

it('keeps a long argument whole in the record, and drops the key when it is longer than the recorded sentence can hold', async () => {
  const opened = await recordChatObservations('conv-app-notes-long', [{ kind: 'user_message', time: 10, messageId: 'u1', text: 'hello' }]);
  const sessionId = opened.sessionId!;
  const long = 'finding '.repeat(300).trim();
  await recordAppNote(sessionId, APP_NOTES.goalReachedReviewerHeld, [long]);
  await recordAppNote(sessionId, APP_NOTES.goalReachedReviewerHeld, ['x'.repeat(5000)]);
  const notes = (await readEvents(sessionId, { kinds: ['note'] })).filter(event => event.kind === 'note');
  expect(notes).toHaveLength(2);
  const [whole, tooLong] = notes as Array<{ key?: string; args?: string[] }>;
  // 2399 characters: the whole finding is in the arguments, as it is in the sentence.
  expect(whole!.key).toBe(APP_NOTES.goalReachedReviewerHeld);
  expect(whole!.args).toEqual([long]);
  // Beyond what the record holds, the note keeps only the recorded sentence.
  expect(tooLong!.key).toBeUndefined();
  expect(tooLong!.args).toBeUndefined();
});
