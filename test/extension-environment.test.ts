import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';

/**
 * 2026-10-15: the diagnostics report names the browser, counts ChatGPT tabs by state and says which
 * of ChatGPT's controls the extension still finds. Names, versions, counts and booleans only.
 */
const source = readFileSync('extension/background.js', 'utf8');
it.each([
  { selected: 'chrome', brands: ['Chromium', 'Google Chrome'], ua: 'Chrome/154', brave: false },
  { selected: 'edge', brands: ['Chromium', 'Microsoft Edge'], ua: 'Edg/154', brave: false },
  { selected: 'edge', brands: [], ua: 'Edg/154', brave: false },
  { selected: 'brave', brands: ['Chromium', 'Google Chrome'], ua: 'Chrome/154', brave: true },
  { selected: null, brands: ['Chromium'], ua: 'Chrome/154', brave: false },
])('derives advisory catalog provenance from native browser signals ($selected)', async ({ selected, brands, ua, brave }) => {
  const first = source.indexOf('async function detectCatalogBrowserKind()');
  const code = source.slice(first, source.indexOf('\nlet catalogBrowserKind =', first));
  const navigator = {
    userAgent: ua,
    brave: { isBrave: async () => brave },
    userAgentData: { brands: brands.map(brand => ({ brand, version: '154' })) }
  };
  const context = vm.createContext({ chrome: { runtime: {} }, globalThis: {}, navigator });
  const detect = vm.runInContext(`${code}\ndetectCatalogBrowserKind`, context) as () => Promise<string | null>;
  expect(await detect()).toBe(selected);
});
it('sends only its positive native browser-kind observation, never a guessed one', () => {
  const first = source.indexOf('function versionHeaders()');
  const code = source.slice(first, source.indexOf('\n/**', first));
  const fixture = (kind: string | null) => vm.runInNewContext(`${code}\nversionHeaders()`, {
    chrome: { runtime: { getManifest: () => ({ version: '2.1.60' }) } },
    BRIDGE_PROTOCOL: 23, workerStampValue: '', browserId: 'a'.repeat(32),
    globalThis: {}, catalogBrowserKind: kind
  }) as Record<string, unknown>;
  expect(fixture('brave')['x-extension-browser-kind']).toBe('brave');
  expect(fixture('edge')['x-extension-browser-kind']).toBe('edge');
  expect(fixture(null)).not.toHaveProperty('x-extension-browser-kind');
});
const start = source.indexOf('async function browserIdentity()');
const code = source.slice(start, source.indexOf('\n/** Snapshot sent only to the current paired bridge', start));

type Tab = { id: number; windowId: number; url: string; status?: string; discarded?: boolean; frozen?: boolean; groupId?: number; incognito?: boolean; lastAccessed?: number };
function environment(options: { tabs: Tab[]; browser?: unknown; navigator?: unknown; backgroundWindow?: number | null; reply?: (id: number) => unknown }) {
  const tabReply = vi.fn(async (id: number) => {
    const answer = options.reply ? options.reply(id) : { composer: true, sendArea: true, modelMenu: true, plusMenu: true, renameControl: false, language: 'de-DE' };
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const context = vm.createContext({
    chrome: { tabs: { query: async () => options.tabs } },
    ...(options.browser ? { browser: options.browser } : {}),
    navigator: options.navigator ?? {},
    CHATGPT_TAB_URLS: ['https://chatgpt.com/*'],
    storedBackgroundWindow: async () => options.backgroundWindow ? { id: options.backgroundWindow } : null,
    tabReply
  });
  const run = vm.runInContext(`${code}\nenvironmentDiagnostics`, context) as () => Promise<unknown>;
  return { run, tabReply };
}

const tabs: Tab[] = [
  { id: 1, windowId: 5, url: 'https://chatgpt.com/c/a', status: 'complete', lastAccessed: 100 },
  { id: 2, windowId: 5, url: 'https://chatgpt.com/c/b', status: 'complete', discarded: true, lastAccessed: 900 },
  { id: 3, windowId: 9, url: 'https://chatgpt.com/c/c', status: 'complete', frozen: true, groupId: 4, lastAccessed: 800 },
  { id: 4, windowId: 9, url: 'https://chatgpt.com/c/d', status: 'loading', groupId: 4, lastAccessed: 700 },
  { id: 6, windowId: 5, url: 'https://chatgpt.com/c/e', status: 'complete', lastAccessed: 500 }
];

it('names Chrome-family browsers by their brand and counts ChatGPT tabs by state', async () => {
  const navigator = { userAgentData: { brands: [], getHighEntropyValues: async () => ({ fullVersionList: [
    { brand: 'Not)A;Brand', version: '99.0.0.0' }, { brand: 'Chromium', version: '154.0.7400.12' }, { brand: 'Google Chrome', version: '154.0.7400.12' }] }) } };
  const { run, tabReply } = environment({ tabs, navigator, backgroundWindow: 9 });
  expect(await run()).toEqual({
    browser: { name: 'Google Chrome', version: '154.0.7400.12' },
    tabs: { open: 5, discarded: 1, frozen: 1, loading: 1, grouped: 2, inBackgroundWindow: 2 },
    page: { composer: true, sendArea: true, modelMenu: true, plusMenu: true, renameControl: false, language: 'de-DE' }
  });
  // The most recently used tab that is awake and loaded answers, not a discarded or frozen one.
  // The picker's shape may need one re-read five seconds later, so this one question gets a longer answer window.
  expect(tabReply).toHaveBeenCalledExactlyOnceWith(6, { type: 'clf-page-checks' }, undefined, 9000);
});

it('names Firefox from its own browser info', async () => {
  const { run } = environment({ tabs: [], browser: { runtime: { getBrowserInfo: async () => ({ name: 'Firefox', version: '144.0' }) } } });
  expect(await run()).toEqual({ browser: { name: 'Firefox', version: '144.0' },
    tabs: { open: 0, discarded: 0, frozen: 0, loading: 0, grouped: 0, inBackgroundWindow: 0 }, page: null });
});

it('keeps only names, versions and booleans, whatever a page or the browser answers', async () => {
  const navigator = { userAgentData: { brands: [{ brand: 'Evil <b>Brand</b> with a very long name that goes on', version: '1' }] } };
  const { run } = environment({ tabs: [tabs[0]!], navigator,
    reply: () => ({ composer: 'yes', sendArea: true, modelMenu: 1, plusMenu: false, renameControl: 'private text', language: 'en', text: 'private chat text' }) });
  expect(await run()).toEqual({ browser: { name: 'unknown', version: null },
    tabs: { open: 1, discarded: 0, frozen: 0, loading: 0, grouped: 0, inBackgroundWindow: 0 },
    page: { composer: false, sendArea: true, modelMenu: false, plusMenu: false, language: 'en' } });
});

it('keeps the model picker shape only when it is one word of the closed set', async () => {
  for (const shape of ['ok', 'not-shown', 'hydrating', 'unknown', 'drift:no-owner', 'drift:selection-mismatch']) {
    const { run } = environment({ tabs: [tabs[0]!], reply: () => ({ composer: true, sendArea: true, modelMenu: true, plusMenu: true, language: 'en', modelPicker: shape }) });
    expect(((await run()) as { page: { modelPicker?: string } }).page.modelPicker).toBe(shape);
  }
  for (const shape of ['drift:Neuer Auswahlmodus', 'drift:', 'GPT-6 Pro', 7, null, 'ok '])  {
    const { run } = environment({ tabs: [tabs[0]!], reply: () => ({ composer: true, sendArea: true, modelMenu: true, plusMenu: true, language: 'en', modelPicker: shape }) });
    expect(((await run()) as { page: Record<string, unknown> }).page).not.toHaveProperty('modelPicker');
  }
});

it('keeps the picker episode only when it is a page id and a count', async () => {
  const answer = (modelPickerEpisode: unknown) => ({ composer: true, sendArea: true, modelMenu: true, plusMenu: true, language: 'en', modelPicker: 'drift:no-owner', modelPickerEpisode });
  const { run } = environment({ tabs: [tabs[0]!], reply: () => answer('a1b2c3d4.12') });
  expect(((await run()) as { page: { modelPickerEpisode?: string } }).page.modelPickerEpisode).toBe('a1b2c3d4.12');
  for (const bad of ['GPT-6 Pro', 'a1b2c3d4', 'A1B2C3D4.1', 'a1b2c3d4.0', 'a1b2c3d4.1234567', 7, null]) {
    const { run: again } = environment({ tabs: [tabs[0]!], reply: () => answer(bad) });
    expect(((await again()) as { page: Record<string, unknown> }).page).not.toHaveProperty('modelPickerEpisode');
  }
});

it('reports no page when no tab can answer', async () => {
  const { run } = environment({ tabs: [tabs[0]!], reply: () => new Error('no receiver') });
  expect((await run() as { page: unknown }).page).toBeNull();
});
