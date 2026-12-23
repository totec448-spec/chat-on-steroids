/**
 * ChatGPT's response-annotation marker (#2461). After a person annotates an answer, ChatGPT can end the next turn with
 * only the literal marker `:codex-annotation`, without its `{index id}` part. ChatGPT itself ends that turn, so the app
 * keeps it as the page's canonical record (no new outcome, no edited text); this only makes the case visible in the log.
 */
const MARKER_ONLY = /^(?::codex-annotation(?:\{[^}]*\})?\s*)+$/;

export const isAnnotationOnly = (text: string): boolean => MARKER_ONLY.test(text.trim());

const NOTED_LIMIT = 500;
const noted = new Set<string>();

export function resetAnnotationNotes(): void {
  noted.clear();
}

/** One log line per message within the last 500 messages: the decision (the turn is kept as ChatGPT ended it) and why, never the text. */
export function noteAnnotationOnly(conversationId: string, messageId: string | undefined, log: (line: string) => void): void {
  const key = `${conversationId}:${messageId ?? ''}`;
  if (noted.has(key)) return;
  // A bounded window of the most recent messages: the oldest key goes, so a replay of a recent message is still recognised.
  if (noted.size >= NOTED_LIMIT) noted.delete(noted.values().next().value as string);
  noted.add(key);
  log(`bridge: the final answer of a turn in ${conversationId} is only ChatGPT's annotation marker; the turn is kept as ChatGPT ended it`);
}
