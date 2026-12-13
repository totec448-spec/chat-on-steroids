/**
 * The chat a pasted ChatGPT address names (#1989).
 *
 * Same rule as the page's own reader (`conversationFromPath` in `extension/chatgpt-dom.js`, which is plain JS and
 * cannot import this): `/c/<id>` with one optional `/g/<slug>` segment in front, a uuid-shaped id, and nothing
 * after it. `/share/c/<id>` is a public read-only snapshot, not a chat this app recorded, so it is refused.
 * Only a text that is nothing but the address counts: an address inside a sentence is searched as words.
 */
const CHAT_HOSTS = new Set(['chatgpt.com', 'chat.openai.com']);
const CHAT_PATH = /^\/(?:g\/[^/]+\/)?c\/([0-9a-f-]{8,64})\/?$/i;

/** The chat id (lower case) in `text` when it is exactly one ChatGPT chat address, else null. */
export function conversationIdFromChatUrl(text: string): string | null {
  const trimmed = text.trim();
  // A bare `chatgpt.com/c/...` is what the address bar copies on some browsers.
  if (!trimmed || trimmed.length > 400 || /\s/.test(trimmed)) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : /^[a-z0-9.-]+\//i.test(trimmed) ? `https://${trimmed}` : null;
  if (!withScheme) return null;
  let url: URL;
  try { url = new URL(withScheme); } catch { return null; }
  if (url.username || url.password || !CHAT_HOSTS.has(url.hostname.toLowerCase())) return null;
  const match = CHAT_PATH.exec(url.pathname);
  return match ? match[1]!.toLowerCase() : null;
}
