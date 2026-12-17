/** A text line ends at LF, CRLF, or bare CR. CRLF consumes one line ending. */
export function lineEndings(text: string, from = 0): IterableIterator<RegExpMatchArray> {
  const pattern = /\r\n?|\n/g;
  pattern.lastIndex = from;
  return text.matchAll(pattern);
}

export function lineEndingKind(text: string): 'crlf' | 'cr' | 'lf' {
  return text === '\r\n' ? 'crlf' : text === '\r' ? 'cr' : 'lf';
}
