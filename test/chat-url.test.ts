import { describe, expect, it } from 'vitest';
import { conversationIdFromChatUrl } from '../src/shared/chat-url.js';

const ID = '6761f1a2-0c5e-4d3b-9a77-2f6c1d0e8b44';

// #1989: a pasted ChatGPT address names one chat. Same rule as the page's own reader (extension/chatgpt-dom.js
// conversationFromPath): `/c/<id>` with one optional `/g/<slug>` segment, never `/share/c/<id>`.
describe('conversationIdFromChatUrl', () => {
  it.each([
    [`https://chatgpt.com/c/${ID}`, ID],
    [`  https://chatgpt.com/c/${ID}  `, ID],
    [`https://chatgpt.com/c/${ID}/`, ID],
    [`https://chatgpt.com/c/${ID}?model=gpt-5#top`, ID],
    [`chatgpt.com/c/${ID}`, ID],
    [`http://chatgpt.com/c/${ID}`, ID],
    [`https://chat.openai.com/c/${ID}`, ID],
    [`https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-demo/c/${ID}`, ID],
    [`https://chatgpt.com/c/${ID.toUpperCase()}`, ID]
  ])('reads the chat id of %s', (text, expected) => {
    expect(conversationIdFromChatUrl(text)).toBe(expected);
  });

  it.each([
    ['', 'nothing'],
    ['flaky bridge test', 'plain words'],
    [`see https://chatgpt.com/c/${ID} for details`, 'a sentence that holds an address'],
    [`https://chatgpt.com/share/c/${ID}`, 'a shared read-only snapshot'],
    [`https://chatgpt.com/share/${ID}`, 'a share link'],
    [`https://chatgpt.com/`, 'the home page'],
    [`https://chatgpt.com/c/not-an-id`, 'an id that is not uuid-shaped'],
    [`https://chatgpt.com/c/${ID}/extra`, 'a longer path than a chat'],
    [`https://example.com/c/${ID}`, 'another site'],
    [`https://chatgpt.com.evil.example/c/${ID}`, 'a look-alike host'],
    [`https://evil.example/?next=https://chatgpt.com/c/${ID}`, 'an address inside a query'],
    [`https://user@chatgpt.com/c/${ID}`, 'an address with credentials'],
    [ID, 'a bare id']
  ])('does not read %s (%s)', text => {
    expect(conversationIdFromChatUrl(text)).toBeNull();
  });
});
