import { expect, it, vi } from 'vitest';
import { inboxChat, listed, mountChat, settle, waitFor } from './renderer-state.harness.js';

// The terminal and the desktop pet need browser APIs jsdom lacks and have nothing to do with the names here.
vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), newTab: vi.fn(() => null),
  tabs: vi.fn(() => []), selectTab: vi.fn(), closeTab: vi.fn()
}) }));
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false }) }));

// The rendered counterpart of renderer-control-names.test.ts: that file reads the source, this one
// mounts the real renderer and looks at the attributes a screen reader and the tooltip use.

const GROUP_TITLES = ['Look at files', 'Change files', 'Browser and desktop control', 'Run programs'];
const SUB_AGENTS = 'Expose or hide the sub-agent tools in ChatGPT';

/** The five permission switches, in page order: the four group boxes and the sub-agents box. */
function switches(doc: Document): HTMLInputElement[] {
  const boxes = [...doc.querySelectorAll<HTMLInputElement>('#groups .group-box')];
  const subAgents = doc.getElementById('homeMaEnabled') as HTMLInputElement;
  return [...boxes, subAgents];
}
const names = (doc: Document) => switches(doc).map(box => ({ label: box.getAttribute('aria-label'), title: box.getAttribute('title') }));

it('names all five permission switches and keeps the names in step with an in-window language change', async () => {
  const { window: w } = await mountChat();
  const doc = w.document;
  expect(switches(doc)).toHaveLength(5);
  const english = [...GROUP_TITLES.map(title => `Turn everything in "${title}" on or off`), SUB_AGENTS];
  expect(names(doc)).toEqual(english.map(text => ({ label: text, title: text })));

  (doc.querySelector('[data-language="de"]') as HTMLButtonElement).click();
  const german = names(doc);
  expect(doc.documentElement.lang).toBe('de');
  expect(german.map(name => name.label)).not.toEqual(english);
  for (const [index, name] of german.entries()) {
    expect(name.label, `switch ${index}`).toBeTruthy();
    expect(name.label, `switch ${index} is not still English`).not.toBe(english[index]);
    expect(name.label, `switch ${index}: the name and the tooltip say the same`).toBe(name.title);
  }
  expect(german[4]!.label).toBe('Die Unteragenten-Tools in ChatGPT anbieten oder ausblenden');

  (doc.querySelector('[data-language="en"]') as HTMLButtonElement).click();
  expect(names(doc)).toEqual(english.map(text => ({ label: text, title: text })));
});

/** Mounts with one listed chat per title and returns a way to open a chat and to start a new one. */
async function mountWithChats(titles: string[]) {
  const chats = titles.map((title, index) => inboxChat(`chat-${index}`, { title, updatedAt: Date.now() - index }));
  const mounted = await mountChat({}, [], {
    listSessions: async () => listed(chats),
    getSession: async (id: string) => ({ ok: true as const, data: { summary: chats.find(chat => chat.id === id), events: [], nextCursor: null } })
  });
  const doc = mounted.window.document;
  const heading = () => doc.getElementById('chatTitle')!;
  const open = async (index: number) => {
    await waitFor(() => expect(doc.querySelector(`#sessionList .sess[data-id="chat-${index}"]`)).not.toBeNull());
    (doc.querySelector(`#sessionList .sess[data-id="chat-${index}"]`) as HTMLElement).click();
    await settle();
  };
  const startNew = async () => { (doc.getElementById('newChat') as HTMLButtonElement).click(); await settle(); };
  return { heading, open, startNew, doc, window: mounted.window };
}

it('replaces the chat title tooltip when New chat replaces an opened chat', async () => {
  const page = await mountWithChats(['Quarterly report']);
  await page.open(0);
  expect(page.heading().textContent).toBe('Quarterly report');
  expect(page.heading().getAttribute('title')).toBe('Quarterly report');

  await page.startNew();
  expect(page.heading().textContent).toBe('New chat');
  // A tooltip left over from the old chat would name a chat that is no longer open: it says what the header says.
  expect(page.heading().getAttribute('title')).toBe('New chat');
});

it.each([
  ['a very long title', `Release checklist ${'and then some more words '.repeat(12)}end`],
  ['a non-Latin title', '日本語のとても長いタイトル — Ünïcödé, русский, العربية 🙂'],
])('shows %s whole in the tooltip', async (_kind, title) => {
  const page = await mountWithChats([title]);
  await page.open(0);
  expect(page.heading().textContent).toBe(title);
  // The header cuts the text with an ellipsis; the tooltip is where the whole title stays readable.
  expect(page.heading().getAttribute('title')).toBe(title);
});
