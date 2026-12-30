import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { getLog, resetLoggerForTests } from '../src/main/logger.js';
import { recordChatObservations, resetRecorderForTests } from '../src/main/session/recorder.js';
import { initSessionStore, readEvents, resetSessionStoreForTests } from '../src/main/session/store.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const SENTENCE = 'You’ve reached the maximum length for this conversation, but you can keep talking by starting a new chat.';
let directory = '';

beforeAll(async () => {
  directory = await makeTempDir('clf-length-log-');
  initConfigPath(directory);
  initSessionStore(directory);
  await saveConfig(defaultConfig());
});
beforeEach(() => { resetLoggerForTests(); resetRecorderForTests(); resetSessionStoreForTests(); });
afterAll(async () => { resetLoggerForTests(); resetRecorderForTests(); resetSessionStoreForTests(); await removeTempDir(directory); });

const lengthLines = () => getLog().map(entry => entry.message).filter(message => message.includes('maximum conversation length'));

it('logs once that ChatGPT\'s own length limit came first when its notice is recorded, and not for another error (#2513)', async () => {
  const opened = await recordChatObservations('conv-length-log', [{ kind: 'user_message', time: 10, messageId: 'u1', text: 'hello' }]);
  const sessionId = opened.sessionId!;
  await recordChatObservations('conv-length-log', [{ kind: 'chat_error', time: 20, turnId: 't1', recoverable: false, text: 'Something else went wrong.' }]);
  expect(lengthLines()).toEqual([]);

  await recordChatObservations('conv-length-log', [{ kind: 'chat_error', time: 30_000_000, turnId: 't2', recoverable: false, text: SENTENCE }]);
  const line = `session ${sessionId}: ChatGPT reported its own maximum conversation length; the context meter is an estimate and does not know that limit`;
  expect(lengthLines()).toEqual([line]);
  // The page reports the same notice again a moment later: it is the same notice, recorded once, said once.
  await recordChatObservations('conv-length-log', [{ kind: 'chat_error', time: 30_000_500, turnId: 't2', recoverable: false, text: SENTENCE }]);
  expect(lengthLines()).toEqual([line]);
  expect((await readEvents(sessionId, { kinds: ['chat_error'] })).filter(event => event.kind === 'chat_error' && event.message.text === SENTENCE)).toHaveLength(1);
});
