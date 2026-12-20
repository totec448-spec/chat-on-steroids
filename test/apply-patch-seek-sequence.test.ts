import { describe, expect, it } from 'vitest';
import { seekSequence } from '../src/main/codex/apply-patch/seek-sequence.js';

const LF = 'normalize_to_lf' as const;
const KEEP = 'preserve_line_endings' as const;

describe('seekSequence', () => {
  describe('trivial inputs', () => {
    it('returns the start for an empty pattern, even past the end of the file', () => {
      expect(seekSequence(['a', 'b'], [], 1, false, LF)).toBe(1);
      expect(seekSequence([], [], 0, false, LF)).toBe(0);
      expect(seekSequence(['a'], [], 7, true, KEEP)).toBe(7);
    });

    it('returns null when the pattern is longer than the file', () => {
      expect(seekSequence(['a'], ['a', 'b'], 0, false, LF)).toBeNull();
      expect(seekSequence([], ['a'], 0, true, LF)).toBeNull();
    });

    it('finds a pattern as long as the file only at index 0', () => {
      expect(seekSequence(['a', 'b'], ['a', 'b'], 0, false, LF)).toBe(0);
      expect(seekSequence(['a', 'b'], ['a', 'b'], 1, false, LF)).toBeNull();
    });
  });

  describe('start offset', () => {
    const lines = ['x', 'a', 'x', 'a', 'x'];

    it('returns the first match at or after start', () => {
      expect(seekSequence(lines, ['a'], 0, false, LF)).toBe(1);
      expect(seekSequence(lines, ['a'], 1, false, LF)).toBe(1);
      expect(seekSequence(lines, ['a'], 2, false, LF)).toBe(3);
    });

    it('never matches before start', () => {
      expect(seekSequence(lines, ['a'], 4, false, LF)).toBeNull();
      expect(seekSequence(lines, ['a'], 99, false, LF)).toBeNull();
    });

    it('matches a multi-line pattern only when every line matches in order', () => {
      const file = ['a', 'b', 'a', 'c', 'a', 'b', 'c'];
      expect(seekSequence(file, ['a', 'b', 'c'], 0, false, LF)).toBe(4);
      expect(seekSequence(file, ['b', 'a'], 0, false, LF)).toBe(1);
      expect(seekSequence(file, ['c', 'b'], 0, false, LF)).toBeNull();
    });
  });

  describe('strictness ladder', () => {
    it('matches exactly first, even when a looser match sits earlier', () => {
      expect(seekSequence(['a  ', 'a'], ['a'], 0, false, LF)).toBe(1);
      expect(seekSequence([' a', 'a'], ['a'], 0, false, LF)).toBe(1);
    });

    it('then ignores trailing whitespace on both sides', () => {
      expect(seekSequence(['x', 'a \t'], ['a'], 0, false, LF)).toBe(1);
      expect(seekSequence(['x', 'a'], ['a  '], 0, false, LF)).toBe(1);
    });

    it('prefers a trailing-whitespace match over an earlier leading-whitespace match', () => {
      expect(seekSequence(['  a', 'a  '], ['a'], 0, false, LF)).toBe(1);
    });

    it('then ignores leading and trailing whitespace', () => {
      expect(seekSequence(['x', '\t  a  '], ['a'], 0, false, LF)).toBe(1);
      expect(seekSequence(['x', 'a'], ['   a'], 0, false, LF)).toBe(1);
    });

    it('does not mix strictness levels across lines of one pattern', () => {
      // Line 0 needs the trailing-whitespace rule and line 1 the full trim rule: only the
      // trim pass accepts both, and it does.
      expect(seekSequence(['a  ', '  b'], ['a', 'b'], 0, false, LF)).toBe(0);
    });

    it('keeps interior whitespace significant', () => {
      expect(seekSequence(['a  b'], ['a b'], 0, false, LF)).toBeNull();
      expect(seekSequence(['a\tb'], ['a b'], 0, false, LF)).toBeNull();
    });

    it('is case sensitive', () => {
      expect(seekSequence(['Foo'], ['foo'], 0, false, LF)).toBeNull();
    });
  });

  describe('typographic punctuation', () => {
    it.each([
      ['hyphen', '‐'],
      ['non-breaking hyphen', '‑'],
      ['figure dash', '‒'],
      ['en dash', '–'],
      ['em dash', '—'],
      ['horizontal bar', '―'],
      ['minus sign', '−']
    ])('treats a %s as an ASCII hyphen', (_name, dash) => {
      expect(seekSequence([`a ${dash} b`], ['a - b'], 0, false, LF)).toBe(0);
      expect(seekSequence(['a - b'], [`a ${dash} b`], 0, false, LF)).toBe(0);
    });

    it.each(['‘', '’', '‚', '‛'])('treats %s as an apostrophe', (quote) => {
      expect(seekSequence([`it${quote}s`], ["it's"], 0, false, LF)).toBe(0);
    });

    it.each(['“', '”', '„', '‟'])('treats %s as a straight double quote', (quote) => {
      expect(seekSequence([`say ${quote}hi${quote}`], ['say "hi"'], 0, false, LF)).toBe(0);
    });

    // The fold covers U+00A0, U+2002..U+200A, U+202F, U+205F and U+3000, as Codex's list does.
    it.each([
      '00a0', '2002', '2003', '2004', '2005', '2006', '2007', '2008', '2009', '200a', '202f', '205f', '3000'
    ])('treats U+%s inside a line as a plain space', (hex) => {
      const space = String.fromCodePoint(parseInt(hex, 16));
      expect(seekSequence([`a${space}b`], ['a b'], 0, false, LF)).toBe(0);
      expect(seekSequence(['a b'], [`a${space}b`], 0, false, LF)).toBe(0);
    });

    it('does not fold U+2000 or U+2001 inside a line, though trim removes them at the edges', () => {
      expect(seekSequence(['a\u2000b'], ['a b'], 0, false, LF)).toBeNull();
      expect(seekSequence(['a\u2001b'], ['a b'], 0, false, LF)).toBeNull();
      expect(seekSequence(['\u2000a\u2001'], ['a'], 0, false, LF)).toBe(0);
    });

    it('does not fold unrelated characters', () => {
      expect(seekSequence(['a ~ b'], ['a - b'], 0, false, LF)).toBeNull();
      expect(seekSequence(['“x”'], ["'x'"], 0, false, LF)).toBeNull();
    });

    it('trims the edges before folding, so edge whitespace and punctuation differences combine', () => {
      expect(seekSequence(['  a – b  '], ['a - b'], 0, false, LF)).toBe(0);
      expect(seekSequence(['a - b'], ['\t“a” — b '], 0, false, LF)).toBeNull();
      expect(seekSequence(['"a" - b'], ['\t“a” — b '], 0, false, LF)).toBe(0);
    });

    it('prefers an exact match over an earlier punctuation-folded one', () => {
      expect(seekSequence(['a – b', 'a - b'], ['a - b'], 0, false, LF)).toBe(1);
    });

    it('applies the fold to every line of a multi-line pattern', () => {
      expect(seekSequence(['x', '“a”', 'b — c'], ['"a"', 'b - c'], 0, false, LF)).toBe(1);
    });
  });

  describe('byte-order mark', () => {
    it('is trimmed by the JavaScript trim, so it matches at the lenient pass', () => {
      expect(seekSequence(['\ufefffoo'], ['foo'], 0, false, LF)).toBe(0);
      expect(seekSequence(['foo'], ['\ufefffoo'], 0, false, LF)).toBe(0);
    });
  });

  describe('end-of-file anchoring', () => {
    const lines = ['a', 'b', 'a', 'b'];

    it('without eof finds the first occurrence', () => {
      expect(seekSequence(lines, ['a', 'b'], 0, false, LF)).toBe(0);
    });

    it('with eof looks at the last possible position', () => {
      expect(seekSequence(lines, ['a', 'b'], 0, true, LF)).toBe(2);
      expect(seekSequence(lines, ['a', 'b'], 0, true, KEEP)).toBe(2);
    });

    it('with eof does not fall back to an earlier occurrence', () => {
      expect(seekSequence(['a', 'b', 'c'], ['a', 'b'], 0, true, LF)).toBeNull();
      expect(seekSequence(['a', 'b', 'c'], ['a', 'b'], 0, true, KEEP)).toBeNull();
    });

    it('with eof still applies the lenient passes at the last position', () => {
      expect(seekSequence(['x', ' b  '], ['b'], 0, true, LF)).toBe(1);
      expect(seekSequence(['x', 'a – b'], ['a - b'], 0, true, LF)).toBe(1);
    });

    it('in LF mode lets eof move the search before start', () => {
      expect(seekSequence(lines, ['a', 'b'], 3, true, LF)).toBe(2);
    });

    it('in preserve mode keeps eof from moving the search before start', () => {
      expect(seekSequence(lines, ['a', 'b'], 3, true, KEEP)).toBeNull();
      expect(seekSequence(lines, ['a', 'b'], 2, true, KEEP)).toBe(2);
    });
  });
});
