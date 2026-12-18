// @vitest-environment jsdom
import { expect, it } from 'vitest';
import type { SessionEvent } from '../src/shared/session.js';
import { chatErrorPresentation } from '../src/renderer/chat-error.js';
import { setLanguage } from '../src/renderer/i18n.js';
import { chatUsesProModel } from '../src/shared/chat-models.js';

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

it('does not tell a Pro chat to lower the automatic-compaction threshold, which cannot start for it', () => {
  const ordinary = chatErrorPresentation(full);
  const pro = chatErrorPresentation(full, [], { proModel: true });
  expect(ordinary.next).toContain('Compact automatically');
  expect(pro.next).not.toContain('Compact automatically');
  expect(pro.next).toContain('Compact & Resume');
  expect(pro.next).toContain('Automatic compaction does not run for Pro');
  expect(pro.message).toBe(ordinary.message);
});

it('shows the Pro guidance in every interface language', () => {
  const english = chatErrorPresentation(full, [], { proModel: true });
  try {
    for (const language of ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'] as const) {
      setLanguage(language);
      const shown = chatErrorPresentation(full, [], { proModel: true });
      expect(shown.next, language).not.toBe(english.next);
      expect(shown.next, language).not.toBe(chatErrorPresentation(full).next);
    }
  } finally { setLanguage('en'); }
});

it('treats a chat as Pro only while its selected model belongs to its current conversation', () => {
  const pro = { conversationId: 'c1', model: 'gpt-6-pro', observedAt: 1 };
  expect(chatUsesProModel({ conversationId: 'c1', selectedModel: pro })).toBe(true);
  expect(chatUsesProModel({ conversationId: 'c2', selectedModel: pro })).toBe(false);
  expect(chatUsesProModel({ conversationId: 'c1', selectedModel: { ...pro, model: 'gpt-6-thinking' } })).toBe(false);
  expect(chatUsesProModel({ conversationId: 'c1', selectedModel: { ...pro, model: 'gpt-6', reasoningEffort: 'pro' } })).toBe(true);
  expect(chatUsesProModel(null)).toBe(false);
});
