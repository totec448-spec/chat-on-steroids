import { promises as fs } from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({ update: vi.fn(), show: vi.fn(), hide: vi.fn(), newTab: vi.fn(() => null),
  tabs: vi.fn(() => []), selectTab: vi.fn(), closeTab: vi.fn(), moveTab: vi.fn() }) }));

let dom: JSDOM | null = null;
afterEach(() => { dom?.window.close(); dom = null; vi.resetModules(); });

async function boot(multiAgent: unknown) {
  const html = await fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'index.html'), 'utf8');
  dom = new JSDOM(html, { url: 'https://local.test/', pretendToBeVisual: true });
  const w = dom.window;
  Object.assign(globalThis, {
    window: w, document: w.document, HTMLElement: w.HTMLElement, Element: w.Element, Node: w.Node, Event: w.Event,
    DocumentFragment: w.DocumentFragment, HTMLInputElement: w.HTMLInputElement, HTMLSelectElement: w.HTMLSelectElement,
    HTMLTextAreaElement: w.HTMLTextAreaElement, HTMLButtonElement: w.HTMLButtonElement
  });
  const ok = (data: unknown) => Promise.resolve({ ok: true as const, data });
  const api = new Proxy({
    listSessions: () => ok({ sessions: [], activeId: null, pressure: [], total: 0, nextCursor: null, blocked: [] }),
    getSwarm: () => ok({ running: false, runId: null, agents: [], maxWorkers: 2, pendingReports: 0 }),
    onSessionChanged: () => () => undefined, onSwarmChanged: () => () => undefined
  }, { get: (target, prop) => prop in target ? (target as any)[prop] : () => ok(null) });
  Object.defineProperty(w, 'api', { value: api, configurable: true });
  const { initChat } = await import('../src/renderer/chat.js');
  initChat({ save: async () => true, state: () => ({ config: { sessions: { record: true, limitTokens: 533000 }, compaction: { auto: true, autoTokens: 400000 }, ui: { developerMode: true }, multiAgent } }) as any });

  return w;
}

it('switches Max helpers on and off for a new chat, and names the limit', async () => {
  const w = await boot({ enabled: true, maxWorkers: 8 }), button = w.document.getElementById('maxHelpers')!;
  expect(button.getAttribute('aria-pressed')).toBe('false'); expect(button.title).toContain('up to 8');
  button.click(); expect(button.getAttribute('aria-pressed')).toBe('true');
  button.click(); expect(button.getAttribute('aria-pressed')).toBe('false');
});
it.each([[{ enabled: false, maxWorkers: 8 }], [undefined]])('stays off and says why while sub-agents are off', async multiAgent => {
  const w = await boot(multiAgent), button = w.document.getElementById('maxHelpers')!;
  button.click(); expect(button.getAttribute('aria-pressed')).toBe('false');
  expect(w.document.body.textContent).toContain('Turn on Sub-agents in Settings first.');
});
