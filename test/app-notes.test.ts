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
