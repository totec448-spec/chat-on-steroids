import { lineEndingKind, lineEndings } from '../line-endings.js';

/**
 * Port of `codex-rs/apply-patch/src/text_file.rs`.
 *
 * The line scanner walks byte offsets in Rust and UTF-16 offsets here. Both are exact for this
 * purpose: CR and LF are single units in either encoding and can never appear inside a
 * multi-unit character, so the two cursors split at the same places.
 */

/** `(start_index, old_len, new_lines)`. */
export type Replacement = [number, number, string[]];

type LineEnding = 'lf' | 'crlf' | 'cr';

const LINE_ENDING_TEXT: Record<LineEnding, string> = { lf: '\n', crlf: '\r\n', cr: '\r' };

interface SourceLine {
  text: string;
  ending: LineEnding | null;
}

export class SourceFile {
  private lines: SourceLine[];
  private readonly preferredEnding: LineEnding;

  private constructor(lines: SourceLine[], preferredEnding: LineEnding) {
    this.lines = lines;
    this.preferredEnding = preferredEnding;
  }

  /**
   * Splits contents into logical lines while retaining each line ending.
   *
   * The first existing ending becomes the preferred style for inserted lines; files without an
   * ending default to LF.
   */
  static parse(contents: string): SourceFile {
    const lines: SourceLine[] = [];
    let preferredEnding: LineEnding | null = null;
    let lineStart = 0;
    for (const match of lineEndings(contents)) {
      const cursor = match.index!;
      const ending = lineEndingKind(match[0]);
      preferredEnding ??= ending;
      lines.push({ text: contents.slice(lineStart, cursor), ending });
      lineStart = cursor + match[0].length;
    }

    if (lineStart < contents.length) {
      lines.push({ text: contents.slice(lineStart), ending: null });
    }

    return new SourceFile(lines, preferredEnding ?? 'lf');
  }

  lineTexts(): string[] {
    return this.lines.map((line) => line.text);
  }

  /**
   * Rebuilds the file from source-ordered, non-overlapping replacements.
   *
   * Unchanged lines retain their original endings, inserted lines use the preferred ending, and
   * every resulting line receives an ending to match apply-patch's historical trailing-newline
   * behavior. Optional trace offsets are half-open UTF-16 spans in the serialized output.
   * A null source index marks an insertion, or a deletion if the span is empty.
   */
  applyReplacements(
    replacements: readonly Replacement[],
    trace?: (start: number, end: number, sourceIndex: number | null) => void
  ): void {
    const sourceLines = this.lines;
    const newLines: SourceLine[] = [];
    let offset = 0;
    const append = (line: SourceLine, origin: number | null): void => {
      line.ending ??= this.preferredEnding;
      newLines.push(line);
      if (trace) {
        const start = offset;
        offset += line.text.length + LINE_ENDING_TEXT[line.ending].length;
        trace(start, offset, origin);
      }
    };

    // Stands in for Rust's `by_ref().take(n)`: a shared cursor that a short source simply
    // exhausts rather than overruns.
    let cursor = 0;
    let sourceIndex = 0;

    for (const [startIndex, oldLength, newSegment] of replacements) {
      for (let taken = 0; taken < startIndex - sourceIndex && cursor < sourceLines.length; taken++) {
        append(sourceLines[cursor]!, cursor);
        cursor++;
      }
      for (let taken = 0; taken < oldLength && cursor < sourceLines.length; taken++) cursor++;
      if (oldLength && !newSegment.length) trace?.(offset, offset, null);
      for (const text of newSegment) append({ text, ending: this.preferredEnding }, null);
      sourceIndex = startIndex + oldLength;
    }
    while (cursor < sourceLines.length) {
      append(sourceLines[cursor]!, cursor);
      cursor++;
    }
    this.lines = newLines;
  }

  intoContents(): string {
    let contents = '';
    for (const line of this.lines) {
      contents += line.text;
      if (line.ending !== null) contents += LINE_ENDING_TEXT[line.ending];
    }
    return contents;
  }
}
