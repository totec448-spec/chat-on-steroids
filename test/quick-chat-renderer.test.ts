import { afterEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const chat = vi.hoisted(() => ({ chatApply: vi.fn(), chatVisible: vi.fn(), initChat: vi.fn(), openChatSearch: vi.fn(), selectedChatId: vi.fn() }));
vi.mock('../src/renderer/chat.js', () => chat);
vi.mock('../src/renderer/appearance.js', () => ({ applyAppearance: vi.fn() }));
vi.mock('../src/renderer/i18n.js', () => ({
  initLanguage: vi.fn(), setLanguage: vi.fn(), currentLanguage: () => 'en', t: (key: string) => key, ui: vi.fn()
}));
vi.mock('../src/renderer/dom.js', () => ({ icon: () => document.createElement('span'), toast: vi.fn() }));

let dom: JSDOM | undefined;
afterEach(() => { dom?.window.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.clearAllMocks(); vi.resetModules(); });

it.each([false, true])('recovers from failed startup and show reads on the first state push (hidden: %s)', async hidden => {
  dom = new JSDOM('<body><header class="app-topbar"><span id="chatTitle"></span></header><textarea id="chatInput"></textarea><div id="timelineEmpty"><span></span></div></body>', { pretendToBeVisual: true });
  const w = dom.window;
  let isHidden = hidden;
  Object.defineProperty(w.document, 'hidden', { get: () => isHidden });
  Object.defineProperty(w.document, 'fonts', { value: { ready: Promise.resolve() } });
  Object.assign(w, { matchMedia: () => ({ matches: false, addEventListener: vi.fn() }) });
  vi.stubGlobal('window', w); vi.stubGlobal('document', w.document);
  const next = { config: { ui: { theme: 'dark' } } };
  const getState = vi.fn().mockResolvedValueOnce({ ok: false, error: 'startup' }).mockRejectedValueOnce(Error('show'));
  let push!: (value: typeof next) => void;
  let shown!: () => void;
  let ready!: () => void;
  const initialized = new Promise<void>(resolve => { ready = resolve; });
  Object.assign(w, {
    api: { getState, onStateChanged: (fn: typeof push) => { push = fn; } },
    quickChat: { ready, onShown: (fn: typeof shown) => { shown = fn; } }
  });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await import('../src/renderer/quick-chat.js');
  await initialized;
  shown();
  await vi.waitFor(() => expect(warning).toHaveBeenCalledTimes(2), { timeout: 10000 });
  expect(getState).toHaveBeenCalledTimes(2);
  expect(chat.chatVisible).not.toHaveBeenCalled();
  push(next);
  expect(chat.chatApply).toHaveBeenCalledWith(next, undefined);
  if (hidden) {
    expect(chat.chatVisible).not.toHaveBeenCalled();
    isHidden = false;
    w.document.dispatchEvent(new w.Event('visibilitychange'));
  }
  expect(chat.chatVisible).toHaveBeenCalledExactlyOnceWith(true);
});
