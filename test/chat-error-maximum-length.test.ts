// @vitest-environment jsdom
import { expect, it } from 'vitest';
import type { SessionEvent } from '../src/shared/session.js';
import { chatErrorPresentation } from '../src/renderer/chat-error.js';
import { setLanguage } from '../src/renderer/i18n.js';

const SENTENCE = 'You\u2019ve reached the maximum length for this conversation, but you can keep talking by starting a new chat.';
const full: Extract<SessionEvent, { kind: 'chat_error' }> = {
  seq: 1, time: 100, source: 'extension', kind: 'chat_error', turnId: 'turn-a', recoverable: false,
  message: { text: SENTENCE, chars: SENTENCE.length, truncated: false }
};

it('shows ChatGPT\'s maximum-length notice in every interface language, not in English (#2284)', () => {
  const english = chatErrorPresentation(full);
  try {
    for (const language of ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'] as const) {
      setLanguage(language);
      const shown = chatErrorPresentation(full);
      expect(shown.title, language).not.toBe(english.title);
      expect(shown.message, language).not.toBe(english.message);
      expect(shown.next, language).not.toBe(english.next);
    }
  } finally { setLanguage('en'); }
});
