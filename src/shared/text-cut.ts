/**
 * Cutting text by UTF-16 units must not split a surrogate pair: an emoji or a rare character cut
 * between its two halves leaves a lone surrogate, which is not valid text for a request body, the
 * ChatGPT composer or a notification. These cut one unit earlier or later instead, so the result
 * is never longer than the limit asked for.
 */

/** The text before `end`, without the first half of a pair left at its end. */
export function textBefore(text: string, end: number): string {
  const cut = Math.max(0, Math.min(end, text.length));
  const last = cut > 0 ? text.charCodeAt(cut - 1) : 0;
  return text.slice(0, last >= 0xd800 && last <= 0xdbff && cut < text.length ? cut - 1 : cut);
}

/** The text from `start`, without the second half of a pair left at its start. */
export function textFrom(text: string, start: number): string {
  const cut = Math.max(0, Math.min(start, text.length));
  const first = text.charCodeAt(cut);
  return text.slice(first >= 0xdc00 && first <= 0xdfff && cut > 0 ? cut + 1 : cut);
}
