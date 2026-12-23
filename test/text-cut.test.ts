import { describe, expect, it } from 'vitest';
import { textBefore, textFrom } from '../src/shared/text-cut.js';

describe('cutting text without splitting a surrogate pair', () => {
  const text = 'ab\u{1F600}cd';
  it('keeps a whole pair or drops it, never half', () => {
    expect(textBefore(text, 2)).toBe('ab');
    expect(textBefore(text, 3)).toBe('ab');
    expect(textBefore(text, 4)).toBe('ab\u{1F600}');
    expect(textFrom(text, 3)).toBe('cd');
    expect(textFrom(text, 2)).toBe('\u{1F600}cd');
    expect(textFrom(text, 4)).toBe('cd');
  });

  it('is the plain cut for text without a pair, and clamps its limits', () => {
    expect(textBefore('hello', 3)).toBe('hel');
    expect(textFrom('hello', 3)).toBe('lo');
    expect(textBefore('hello', 99)).toBe('hello');
    expect(textBefore('hello', -2)).toBe('');
    expect(textFrom('hello', 99)).toBe('');
    expect(textFrom('hello', -2)).toBe('hello');
  });
});
