import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';

/**
 * #1985: the chat search can be limited to the chats the person started. The toggle asks the main
 * process for `primeOnly` searches, starts off whenever the dialog opens, and is never saved.
 */
let dom: JSDOM | undefined;
afterEach(() => { dom?.window.close(); vi.resetModules(); });

async function app(select: (id: string, match?: string) => void = () => {}) {
  const html = await readFile(path.join(process.cwd(), 'src', 'renderer', 'index.html'), 'utf8');
  dom = new JSDOM(html, { url: 'https://local.test/', pretendToBeVisual: true });
  const w = dom.window;
  Object.assign(w.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.setAttribute('open', ''); },
    close(this: HTMLDialogElement) { this.removeAttribute('open'); this.dispatchEvent(new w.Event('close')); }
  });
  const searchSessions = vi.fn(async (_query: string, _primeOnly?: boolean) => ({ ok: true, data: { results: [], indexed: 0, total: 0 } }));
  (w as any).api = { searchSessions };
  Object.assign(globalThis, { window: w, document: w.document, HTMLElement: w.HTMLElement, Element: w.Element, Node: w.Node,
    HTMLInputElement: w.HTMLInputElement, HTMLButtonElement: w.HTMLButtonElement, KeyboardEvent: w.KeyboardEvent, Event: w.Event });
  const { initChatSearch } = await import('../src/renderer/chat-search.js');
  const chatSearch = initChatSearch({ select, selectedId: () => null, recent: () => [], epoch: () => 1, actions: () => [] });
  const dialog = w.document.getElementById('searchDialog') as HTMLDialogElement;
  const field = w.document.getElementById('chatSearch') as HTMLInputElement;
  const prime = w.document.getElementById('chatSearchPrime') as HTMLButtonElement;
  const type = async (text: string) => {
    field.value = text;
    field.dispatchEvent(new w.Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(searchSessions.mock.calls.some(call => call[0] === text)).toBe(true), { timeout: 5000, interval: 20 });
  };
  return { w, chatSearch, dialog, field, prime, searchSessions, type };
}

it('asks for every chat until the toggle is pressed, then only for the prime chats', async () => {
  const { chatSearch, prime, searchSessions, type } = await app();
  expect(prime.getAttribute('aria-pressed')).toBe('false');
  expect(prime.textContent).toBe('Prime chats');
  chatSearch.open();
  await type('parser');
  expect(searchSessions).toHaveBeenLastCalledWith('parser');
  prime.click();
  expect(prime.getAttribute('aria-pressed')).toBe('true');
  await vi.waitFor(() => expect(searchSessions).toHaveBeenLastCalledWith('parser', true), { timeout: 5000, interval: 20 });
  prime.click();
  expect(prime.getAttribute('aria-pressed')).toBe('false');
  await vi.waitFor(() => expect(searchSessions).toHaveBeenLastCalledWith('parser'), { timeout: 5000, interval: 20 });
});

it('starts off again each time the dialog opens, and keeps no saved setting', async () => {
  const { chatSearch, dialog, prime, w, type, searchSessions } = await app();
  chatSearch.open();
  prime.click();
  expect(prime.getAttribute('aria-pressed')).toBe('true');
  dialog.close();
  expect(prime.getAttribute('aria-pressed')).toBe('false');
  chatSearch.open();
  await type('again');
  expect(searchSessions).toHaveBeenLastCalledWith('again');
  expect(w.localStorage.length).toBe(0);
});

it('drops the old results the moment the filter changes, so Enter cannot open a row the filter would hide', async () => {
  const select = vi.fn();
  const { chatSearch, field, prime, searchSessions, type, w } = await app(select);
  const worker = { ok: true, data: { results: [{ id: 'worker-chat-0001', title: 'Worker parser', projectId: null }], indexed: 1, total: 1 } };
  searchSessions.mockImplementationOnce(async () => worker as never);
  chatSearch.open();
  await type('parser');
  await vi.waitFor(() => expect(w.document.querySelector('[data-search-id="worker-chat-0001"]')).not.toBeNull(), { timeout: 5000, interval: 20 });
  // The filtered request is still pending when Enter is pressed.
  let answer: (reply: unknown) => void = () => {};
  searchSessions.mockImplementationOnce(() => new Promise(resolve => { answer = resolve as never; }) as never);
  prime.click();
  expect(w.document.querySelector('[data-search-id="worker-chat-0001"]')).toBeNull();
  field.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  expect(select).not.toHaveBeenCalled();
  // The reply that arrives later is painted as usual.
  answer({ ok: true, data: { results: [{ id: 'prime-chat-0001', title: 'Parser refactor', projectId: null }], indexed: 1, total: 1 } });
  await vi.waitFor(() => expect(w.document.querySelector('[data-search-id="prime-chat-0001"]')).not.toBeNull(), { timeout: 5000, interval: 20 });
});
