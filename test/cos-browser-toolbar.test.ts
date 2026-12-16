import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { manualNavigationUrl } from '../src/shared/cos-browser-navigation.js';

const electron = vi.hoisted(() => ({
  send: vi.fn(),
  exposed: new Map<string, unknown>(),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>()
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (key: string, value: unknown) => electron.exposed.set(key, value) },
  ipcRenderer: { send: electron.send, on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => electron.listeners.set(channel, listener) }
}));

let dom: JSDOM | undefined;
beforeEach(() => {
  vi.resetModules();
  electron.send.mockClear();
  electron.exposed.clear();
  electron.listeners.clear();
});
afterEach(() => { dom?.window.close(); vi.unstubAllGlobals(); });

async function mount() {
  await import('../src/preload/cos-browser.js');
  const page = new JSDOM(readFileSync('src/renderer/cos-browser.html', 'utf8'));
  dom = page;
  vi.stubGlobal('window', Object.assign(page.window, { cosBrowser: electron.exposed.get('cosBrowser') }));
  vi.stubGlobal('document', page.window.document);
  vi.stubGlobal('HTMLImageElement', page.window.HTMLImageElement);
  await import('../src/renderer/cos-browser.js');
  const doc = page.window.document;
  const address = doc.getElementById('address') as HTMLInputElement;
  const form = doc.getElementById('addressForm') as HTMLFormElement;
  const newTab = doc.getElementById('newTab') as HTMLButtonElement;
  const paint = (ids: number[], active: number | null, url = 'https://example.test/', working = false) => electron.listeners.get('cos-browser:state')!({}, {
    tabs: ids.map(id => ({ id, title: 'Example', url, favicon: null, active: id === active, loading: false, working })),
    navigation: { back: false, forward: false, loading: false },
    connected: null, companionIcon: null, tokens: {}, insets: { left: 8, right: 138 }
  });
  const state = (id = 1, url = 'https://example.test/', working = false) => paint([id], id, url, working);
  const edit = (value: string) => { address.value = value; address.dispatchEvent(new page.window.Event('input', { bubbles: true })); };
  return { page, address, form, newTab, state, paint, edit, doc };
}

it('keeps new tab and address controls disabled until state, and uses the real preload IPC only on user action', async () => {
  const { address, form, newTab, state, edit, doc } = await mount();
  expect(address.disabled).toBe(true);
  expect(newTab.disabled).toBe(true);
  state();
  expect(address.getAttribute('aria-label')).toBe('Search or enter address');
  expect(newTab.getAttribute('aria-label')).toBe('New tab');
  expect(address.value).toBe('https://example.test/');
  expect(electron.send).not.toHaveBeenCalled();
  edit('two words');
  state(1, 'https://example.test/changed', true);
  expect(address.value).toBe('two words');
  expect(electron.send).not.toHaveBeenCalled();
  form.requestSubmit();
  expect(electron.send).toHaveBeenCalledExactlyOnceWith('cos-browser:toolbar', 'navigate', 1, 'two words');
  newTab.click();
  expect(electron.send).toHaveBeenLastCalledWith('cos-browser:toolbar', 'new-tab', undefined);
  state(2, 'about:blank');
  electron.listeners.get('cos-browser:focus-address')!({});
  expect(address.value).toBe('');
  expect(doc.activeElement).toBe(address);
});

it('rejects unsupported input visibly, restores on Escape, and drops stale drafts when tabs switch', async () => {
  const { page, address, form, state, edit, doc } = await mount();
  state();
  edit('file:///tmp/private');
  form.requestSubmit();
  expect(address.validationMessage).toContain('valid web address');
  expect(electron.send).not.toHaveBeenCalled();
  address.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(address.value).toBe('https://example.test/');
  expect(address.validationMessage).toBe('');
  edit('draft for tab one');
  state(2, 'https://other.test/');
  expect(address.value).toBe('https://other.test/');
  const tab = doc.querySelector('[role=tab]') as HTMLElement;
  expect(tab.tabIndex).toBe(0);
  tab.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(electron.send).toHaveBeenCalledExactlyOnceWith('cos-browser:toolbar', 'activate', 2);
});

it('keeps keyboard focus in the toolbar when the focused tab is removed', async () => {
  const { paint, doc, newTab } = await mount();
  paint([1, 2, 3], 2);
  const selected = doc.querySelector('[role=tab][aria-selected=true]') as HTMLElement;
  const close = selected.querySelector('button') as HTMLButtonElement;
  close.focus();
  close.click();
  expect(electron.send).toHaveBeenCalledExactlyOnceWith('cos-browser:toolbar', 'close', 2);
  paint([1, 3], 3);
  expect(doc.activeElement).toBe(doc.querySelector('[role=tab][aria-selected=true]'));
  paint([], null);
  expect(doc.activeElement).toBe(newTab);
});

it('does not steal focus from the address field when an unrelated tab disappears', async () => {
  const { paint, doc, address, edit } = await mount();
  paint([1, 2], 1);
  address.focus();
  edit('keep my draft');
  paint([1], 1);
  expect(doc.activeElement).toBe(address);
  expect(address.value).toBe('keep my draft');
  expect(electron.send).not.toHaveBeenCalled();
});

it('interprets only web addresses, the blank page and plain search terms', () => {
  expect(manualNavigationUrl(' HTTP://example.test:8080/a ')).toBe('http://example.test:8080/a');
  expect(manualNavigationUrl('example.test:8080/a')).toBe('https://example.test:8080/a');
  expect(manualNavigationUrl('localhost:8080')).toBe('https://localhost:8080/');
  expect(manualNavigationUrl('about:blank')).toBe('about:blank');
  expect(manualNavigationUrl('one & two')).toBe('https://www.google.com/search?q=one+%26+two');
  for (const value of ['about:config', 'javascript:alert(1)', 'file:///tmp/x', 'chrome-extension://id', 'data:text/html,x',
    'ftp://example.test', 'https://', 'https://name:secret@example.test', '//example.test', 'http:\\example.test', 'a\nb', 'x'.repeat(8193), 123]) {
    expect(manualNavigationUrl(value), String(value).slice(0, 40)).toBeNull();
  }
});
