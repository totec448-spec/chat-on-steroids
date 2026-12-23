import { describe, expect, it } from 'vitest';
import { SourceFile, type Replacement } from '../src/main/codex/apply-patch/text-file.js';

const rewrite = (contents: string, replacements: Replacement[]): string => {
  const file = SourceFile.parse(contents);
  file.applyReplacements(replacements);
  return file.intoContents();
};

describe('SourceFile.parse', () => {
  it.each([
    ['empty text', '', []],
    ['one unterminated line', 'abc', ['abc']],
    ['LF lines', 'a\nb\n', ['a', 'b']],
    ['CRLF lines', 'a\r\nb\r\n', ['a', 'b']],
    ['CR lines', 'a\rb\r', ['a', 'b']],
    ['an unterminated last line', 'a\nb', ['a', 'b']],
    ['blank lines', 'a\n\nb\n', ['a', '', 'b']],
    ['a lone terminator', '\n', ['']],
    ['two lone CRLF terminators', '\r\n\r\n', ['', '']],
    ['CR then CRLF', 'a\r\r\nb', ['a', '', 'b']],
    ['LF then CR', 'a\n\rb', ['a', '', 'b']],
    ['mixed endings', 'a\r\nb\nc\rd', ['a', 'b', 'c', 'd']]
  ])('splits %s into lines without their endings', (_name, contents, expected) => {
    expect(SourceFile.parse(contents).lineTexts()).toEqual(expected);
  });

  it('keeps astral characters and a byte-order mark inside the line text', () => {
    expect(SourceFile.parse('﻿😀 x\n').lineTexts()).toEqual(['﻿😀 x']);
  });

  it('does not treat other Unicode line separators as line breaks', () => {
    expect(SourceFile.parse('a b\u0085c\u000bd\u000ce\n').lineTexts()).toEqual(['a b\u0085c\u000bd\u000ce']);
  });
});

describe('SourceFile.intoContents without changes', () => {
  it.each([
    '',
    'abc',
    'a\nb\n',
    'a\r\nb\r\n',
    'a\rb\r',
    'a\nb',
    'a\r\nb\nc\rd',
    'a\r\r\nb\n\n',
    '\n\n\n',
    '﻿bom\r\nline\r\n'
  ])('returns %j byte for byte', (contents) => {
    expect(SourceFile.parse(contents).intoContents()).toBe(contents);
  });
});

describe('SourceFile.applyReplacements', () => {
  it('replaces a middle line and keeps the others as they were', () => {
    expect(rewrite('a\nb\nc\n', [[1, 1, ['B']]])).toBe('a\nB\nc\n');
  });

  it('inserts lines without removing any when the old length is zero', () => {
    expect(rewrite('a\nc\n', [[1, 0, ['b']]])).toBe('a\nb\nc\n');
    expect(rewrite('a\n', [[0, 0, ['x', 'y']]])).toBe('x\ny\na\n');
  });

  it('deletes lines when the new segment is empty', () => {
    expect(rewrite('a\nb\nc\n', [[1, 1, []]])).toBe('a\nc\n');
    expect(rewrite('a\nb\nc\n', [[0, 3, []]])).toBe('');
  });

  it('replaces several lines with a different number of lines', () => {
    expect(rewrite('a\nb\nc\nd\n', [[1, 2, ['X']]])).toBe('a\nX\nd\n');
    expect(rewrite('a\nb\n', [[0, 1, ['1', '2', '3']]])).toBe('1\n2\n3\nb\n');
  });

  it('applies several source-ordered replacements against original indexes', () => {
    expect(rewrite('a\nb\nc\nd\ne\n', [[0, 1, ['A']], [2, 1, ['C', 'C2']], [4, 1, []]])).toBe('A\nb\nC\nC2\nd\n');
  });

  it('appends at the end when the start index equals the line count', () => {
    expect(rewrite('a\nb\n', [[2, 0, ['c']]])).toBe('a\nb\nc\n');
  });

  it('makes no change for an empty replacement list, apart from ending an unterminated last line', () => {
    expect(rewrite('a\nb\n', [])).toBe('a\nb\n');
    expect(rewrite('a\nb', [])).toBe('a\nb\n');
  });

  it('gives the last line an ending when it had none, using the preferred ending', () => {
    expect(rewrite('a\r\nb', [[0, 1, ['A']]])).toBe('A\r\nb\r\n');
    expect(rewrite('abc', [[0, 1, ['xyz']]])).toBe('xyz\n');
  });

  it('keeps an unchanged unterminated last line terminated once anything is written', () => {
    expect(rewrite('a\nb', [[0, 1, ['A']]])).toBe('A\nb\n');
  });

  it('ends an inserted block in an empty file with LF', () => {
    expect(rewrite('', [[0, 0, ['a', 'b']]])).toBe('a\nb\n');
  });

  it('clamps a replacement that runs past the end of the source instead of failing', () => {
    expect(rewrite('a\nb\n', [[1, 5, ['X']]])).toBe('a\nX\n');
    expect(rewrite('a\n', [[3, 0, ['x']]])).toBe('a\nx\n');
  });

  describe('line endings', () => {
    it('writes inserted lines with the first ending found in the file', () => {
      expect(rewrite('a\r\nb\r\n', [[1, 0, ['x']]])).toBe('a\r\nx\r\nb\r\n');
      expect(rewrite('a\rb\r', [[1, 0, ['x']]])).toBe('a\rx\rb\r');
      expect(rewrite('a\nb\n', [[1, 0, ['x']]])).toBe('a\nx\nb\n');
    });

    it('takes the preferred ending from the first line break, not the most common one', () => {
      expect(rewrite('a\r\nb\nc\n', [[3, 0, ['x']]])).toBe('a\r\nb\nc\nx\r\n');
      expect(rewrite('a\nb\r\nc\r\n', [[3, 0, ['x']]])).toBe('a\nb\r\nc\r\nx\n');
    });

    it('keeps the original ending of every line it does not replace', () => {
      expect(rewrite('a\r\nb\nc\rd\n', [[1, 1, ['B']]])).toBe('a\r\nB\r\nc\rd\n');
    });

    it('turns a replaced line into one with the preferred ending', () => {
      expect(rewrite('a\nb\r\nc\n', [[1, 1, ['B']]])).toBe('a\nB\nc\n');
    });

    it('defaults to LF for a file with no line break', () => {
      expect(rewrite('only', [[1, 0, ['next']]])).toBe('only\nnext\n');
    });
  });
});
