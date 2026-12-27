import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { BRIDGE_PROTOCOL } from '../src/main/version.js';

// Most fixtures omit debugger; rendering cases run the real lease owner as well.
const source = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8').replace(/^import .*$/gm, '');
const activeTabsSource = readFileSync(new URL('../extension/active-tabs.js', import.meta.url), 'utf8').replace('export function', 'function');
const firstId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const secondId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';

it('missing models retain the elected Work document without a New Chat or helper fallback', async () => {
  const h = await worker([]);
  const original = { id: 8, url: `https://chatgpt.com/c/${secondId}` }; h.tabs.push(original);
  await h.authorizeDocument({ tab: { id: 8 }, documentId: 'work-page', frameId: 0, url: original.url }, { navigationEpoch: 1 });
  h.sendMessage.mockImplementation(async (tabId, message): Promise<any> => {
    const tab = h.tabs.find(row => row.id === tabId)!;
    if (message.type === 'clf-model-catalog-state') return { ready: true };
    if (message.type === 'clf-model-catalog') {
      if (tabId === 8) return { ok: false, prepare: true, preSend: true, url: tab.url };
      return { ok: true };
    }
    if (message.type === 'clf-prepare-model-catalog') return { ready: false, fallback: true, preSend: true, url: tab.url };
    if (message.type === 'clf-input-reuse-state') return { safe: tabId !== 8, navigationEpoch: 1 };
    if (message.type === 'clf-prepare-desktop-input') { tab.url = `https://chatgpt.com/?cos-input=${firstId}`; return { ready: true }; }
    return { ok: true };
  });
  const request = { nonce: firstId, expiresAt: Date.now() + 60000, allowOpen: true };
  await h.inspectModels(request, true);
  await h.inspectModels(request, true);
  expect(h.saved.modelCatalogOwner).toMatchObject({ nonce: firstId, tab: 8 });
  expect(h.create).not.toHaveBeenCalled();
  expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-prepare-model-catalog')).toHaveLength(0);
  expect(original.url).toBe(`https://chatgpt.com/c/${secondId}`);
});

it.each(['passive', 'missing-receipt', 'closed', 'cancelled'])('catalog %s cannot authorize a fallback tab', async reason => {
  const h = await worker([]);
  h.tabs.push({ id: 8, url: `https://chatgpt.com/c/${secondId}` });
  await h.authorizeDocument({ tab: { id: 8 }, documentId: 'work-page', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
  h.sendMessage.mockImplementation(async (_tabId, message): Promise<any> => {
    if (message.type === 'clf-model-catalog-state') return { ready: true };
    if (message.type === 'clf-model-catalog') return { prepare: true, preSend: true, url: h.tabs[0]?.url };
    if (message.type === 'clf-prepare-model-catalog') {
      if (reason === 'closed') h.tabs.splice(0);
      if (reason === 'missing-receipt') return undefined;
      return { ready: false, fallback: reason !== 'cancelled', preSend: true, url: `https://chatgpt.com/c/${secondId}` };
    }
    return { ok: true };
  });
  const request = { nonce: firstId, expiresAt: Date.now() + 60000, allowOpen: reason !== 'passive' };
  await h.inspectModels(request, true); await h.inspectModels(request, true);
  expect(h.create).not.toHaveBeenCalled();
  expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-prepare-model-catalog')).toHaveLength(0);
});
it('waits for an existing hydrating or busy ChatGPT tab rather than opening another catalog helper', async () => {
  const h = await worker([]);
  h.tabs.push({ id: 8, url: 'https://chatgpt.com/' });
  h.sendMessage.mockResolvedValue({ ok: true, ready: false });
  await h.inspectModels({ nonce: firstId, expiresAt: Date.now() + 60000, allowOpen: true }, true);
  expect(h.create).not.toHaveBeenCalled();
});
it.each([false, true])('never borrows a command-owned opening for model discovery (allowOpen=%s)', async allowOpen => {
  const marker = `https://chatgpt.com/?clf=${firstId}#clf=${firstId}`;
  const h = await worker([], undefined, {}, { discardProtectedTabs: {
    7: { commandId: firstId, at: Date.now(), url: marker, conversationId: null }
  } });
  h.tabs.push({ id: 7, url: marker });
  await h.inspectModels({ nonce: secondId, expiresAt: Date.now() + 60000, allowOpen }, true);
  expect(h.sendMessage.mock.calls.filter(([id, message]) => id === 7 && message.type.startsWith('clf-model-catalog'))).toHaveLength(0);
  if (allowOpen) {
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.saved.modelCatalogOwner).toMatchObject({ nonce: secondId });
  } else {
    expect(h.create).not.toHaveBeenCalled();
  }
});
it.each(['generating', 'draft', 'attachments', 'input_busy', 'composer_hidden', 'picker_unreadable'])('explicit refresh uses one helper without touching a %s user tab', async reason => {
  const h = await worker([]);
  const userTab = { id: 8, url: `https://chatgpt.com/c/${secondId}` }; h.tabs.push(userTab);
  h.sendMessage.mockResolvedValue({ ready: false, reason } as never);
  const request = { nonce: firstId, expiresAt: Date.now() + 60000, allowOpen: true };
  await h.inspectModels(request, true); await h.inspectModels(request, true);
  expect(h.create).toHaveBeenCalledTimes(1);
  expect(h.saved.modelCatalogOwner).toMatchObject({ nonce: firstId, tab: 2 });
  expect(userTab.url).toBe(`https://chatgpt.com/c/${secondId}`);
  expect(h.sendMessage.mock.calls.filter(([id, message]) => id === 8 && message.type !== 'clf-model-catalog-state')).toHaveLength(0);
  expect(h.update.mock.calls.some(([id]) => id === 8)).toBe(false);
  expect(h.remove).not.toHaveBeenCalled(); expect(h.reload).not.toHaveBeenCalled();
});
it.each(['passive', 'unreachable', 'hydrating', 'existing-helper', 'elected', 'expired'])('refresh never grants another tab for %s', async mode => {
  const h = await worker([]);
  h.tabs.push({ id: 8, url: mode === 'existing-helper' ? `https://chatgpt.com/?cos-model-catalog=${secondId}` : `https://chatgpt.com/c/${secondId}` });
  if (mode === 'elected') h.saved.modelCatalogOwner = { nonce: firstId, tab: 8 };
  h.sendMessage.mockImplementation(async () => {
    if (mode === 'unreachable') throw new Error('No recorder');
    return { ready: false, reason: mode === 'hydrating' ? 'composer_missing' : 'generating' } as never;
  });
  await h.inspectModels({ nonce: firstId, expiresAt: Date.now() + (mode === 'expired' ? -1 : 60000), allowOpen: mode !== 'passive' }, true);
  expect(h.create).not.toHaveBeenCalled();
  if (mode === 'passive') expect(h.fetch.mock.calls.some(([url, init]) => new URL(url).pathname === '/models' && JSON.parse(String(init?.body)).waiting === 'generating')).toBe(true);
});
it('never forwards page prose as a discovery reason', async () => {
  const h = await worker([]); h.tabs.push({ id: 8, url: 'https://chatgpt.com/' });
  h.sendMessage.mockResolvedValue({ ready: false, reason: 'private-page-text' } as never);
  await h.inspectModels({ nonce: firstId, expiresAt: Date.now() + 60000, allowOpen: true }, true);
  const bodies = h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/models').map(([, init]) => String(init?.body));
  expect(bodies).toHaveLength(1); expect(bodies[0]).not.toContain('private-page-text');
  expect(JSON.parse(bodies[0]!)).toEqual({ nonce: firstId, waiting: 'inspection_failed' });
  expect(h.create).not.toHaveBeenCalled();
});
it('completes busy-tab refresh through its single helper after hydration', async () => {
  const h = await worker([]); h.tabs.push({ id: 8, url: `https://chatgpt.com/c/${secondId}` });
  h.sendMessage.mockResolvedValue({ ready: false, reason: 'generating' } as never);
  const request = { nonce: firstId, expiresAt: Date.now() + 60000, allowOpen: true };
  await h.inspectModels(request, true);
  const tab = h.tabs.find(candidate => candidate.id !== 8)!;
  tab.url = tab.pendingUrl; delete tab.pendingUrl;
  const sender = { tab: { id: tab.id }, documentId: 'hydrated-catalog', frameId: 0, url: tab.url };
  const source = await h.authorizeDocument(sender, { navigationEpoch: 1 });
  const models = [{ id: 'future', label: 'Future', efforts: ['high'] }];
  h.sendMessage.mockImplementation(async (id, message) => {
    if (message.type === 'clf-model-catalog-state') return { ready: id === tab.id, reason: id === 8 ? 'generating' : null } as never;
    expect(id).toBe(tab.id);
    return await h.catalog({ nonce: firstId, models }, sender, source);
  });
  await h.inspectModels(request, true);
  expect(h.fetch.mock.calls.some(([url, init]) => new URL(url).pathname === '/models' && JSON.parse(String(init?.body)).models?.[0]?.id === 'future')).toBe(true);
  expect(h.create).toHaveBeenCalledTimes(1);
});
it('retains the elected observation beyond 35 seconds until the app request deadline', async () => {
  vi.useFakeTimers();
  try {
    const h = await worker([]);
    const tab = { id: 8, url: `https://chatgpt.com/?cos-model-catalog=${firstId}` }; h.tabs.push(tab);
    const sender = { tab: { id: 8 }, documentId: 'slow-picker', frameId: 0, url: tab.url };
    const source = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    let finish!: () => void;
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-model-catalog-state') return { ready: true } as never;
      return await new Promise(resolve => { finish = () => resolve({ ok: true }); });
    });
    const work = h.inspectModels({ nonce: firstId, expiresAt: Date.now() + 60000, allowOpen: true }, true);
    await vi.advanceTimersByTimeAsync(36000);
    expect(h.saved.modelCatalogTarget).toMatchObject({ nonce: firstId, tab: 8, documentId: 'slow-picker' });
    expect((await h.catalog({ nonce: firstId, models: [{ id: 'actual', label: 'Actual', efforts: ['high'] }] }, sender, source)).ok).toBe(true);
    finish(); await work;
    expect(h.saved.modelCatalogTarget).toBeUndefined(); expect(h.create).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
it('elects the usable chat when an older Settings tab reports its composer hidden', async () => {
  const h = await worker([]);
  h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${firstId}#settings/Plugins` }, { id: 8, url: `https://chatgpt.com/c/${secondId}` });
  h.sendMessage.mockImplementation(async (id, message) => message.type === 'clf-model-catalog-state' ? { ok: true, ready: id === 8 } : { ok: true });
  await h.inspectModels({ nonce: firstId, expiresAt: Date.now() + 60000, allowOpen: true }, true);
  expect(h.saved.modelCatalogOwner).toMatchObject({ nonce: firstId, tab: 8 });
  expect(h.sendMessage).toHaveBeenCalledWith(8, expect.objectContaining({ type: 'clf-model-catalog' }));
  expect(h.sendMessage.mock.calls.filter(([id, message]) => id === 7 && message.type === 'clf-model-catalog')).toHaveLength(0);
  expect(h.create).not.toHaveBeenCalled();
});
it.each(['empty', 'draft', 'navigated', 'rejected', 'transport', 'pinned', 'pinned-during-proof'])('terminal worker failure retires only the exact empty document (%s)', async mode => {
  const h = await worker([]);
  const source = { tab: 8, documentId: 'failed-worker', navigationEpoch: 1 };
  h.tabs.push({ id: 8, url: `https://chatgpt.com/?clf=${firstId}`, pinned: mode === 'pinned' });
  await h.authorizeDocument({ tab: { id: 8 }, documentId: source.documentId, frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
  h.fetch.mockImplementation(async input => ({ ok: mode !== 'transport', status: mode === 'transport' ? 503 : 200,
    json: async () => new URL(input).pathname === '/hello'
      ? { app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true }
      : { ok: true, outcome: mode === 'rejected' ? 'committed' : 'terminal-failure', committed: false } }));
  h.sendMessage.mockImplementation(async (_tabId, message): Promise<any> => {
    if (message.type === 'clf-tab-close-check') {
      if (mode === 'navigated') h.tabs[0]!.url = `https://chatgpt.com/c/${secondId}`;
      if (mode === 'pinned-during-proof') h.tabs[0]!.pinned = true;
      return { safe: mode !== 'draft', conversationId: null, navigationEpoch: 1 };
    }
    return { ok: true };
  });
  await (h as any).ackCommand(firstId, 'failed', 'model unavailable', null, null, 'worker-client', source);
  expect(h.remove).toHaveBeenCalledTimes(mode === 'empty' ? 1 : 0);
  if (mode === 'empty') expect(h.sendMessage).toHaveBeenCalledWith(8, { type: 'clf-tab-close-check', conversationId: null, failedCommand: { id: firstId, client: 'worker-client' } }, { documentId: source.documentId });
});
// 2026-10-10: a failed Compact & resume Project entry left its source tab (?clf=<id>&clf_project=1)
// open every time, because only a chat-less tab could be retired.
it.each(['helper', 'unmarked', 'other-command'])('terminal Project-entry failure retires only its own marked source tab (%s)', async mode => {
  const h = await worker([]);
  const source = { tab: 8, documentId: 'failed-entry', navigationEpoch: 1 };
  const marker = mode === 'unmarked' ? '' : `?clf=${mode === 'other-command' ? 'someone-else' : firstId}&clf_project=1`;
  h.tabs.push({ id: 8, url: `https://chatgpt.com/g/g-p-11111111222233334444555555555555-homelab/c/${secondId}${marker}` });
  await h.authorizeDocument({ tab: { id: 8 }, documentId: source.documentId, frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
  h.fetch.mockImplementation(async input => ({ ok: true, status: 200,
    json: async () => new URL(input).pathname === '/hello'
      ? { app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true }
      : { ok: true, outcome: 'terminal-failure', committed: false } }));
  h.sendMessage.mockImplementation(async (_tabId, message): Promise<any> =>
    message.type === 'clf-tab-close-check' ? { safe: true, conversationId: secondId, navigationEpoch: 1 } : { ok: true });
  await (h as any).ackCommand(firstId, 'failed', 'project entry', null, null, 'resume-client', source);
  expect(h.remove).toHaveBeenCalledTimes(mode === 'helper' ? 1 : 0);
  if (mode === 'helper') expect(h.sendMessage).toHaveBeenCalledWith(8, { type: 'clf-tab-close-check', conversationId: secondId,
    failedCommand: { id: firstId, client: 'resume-client' } }, { documentId: source.documentId });
});
it('executes a due refresh before an unrelated input readiness probe settles', async () => {
  const h = await worker([{ id: firstId, conversationId: null }]);
  h.tabs.push({ id: 8, url: `https://chatgpt.com/c/${secondId}` }, { id: 9, url: 'https://chatgpt.com/' });
  await h.authorizeDocument({ tab: { id: 9 }, documentId: 'idle-page', frameId: 0, url: h.tabs[1]!.url }, { navigationEpoch: 1 });
  const originalFetch = h.fetch.getMockImplementation()!;
  h.fetch.mockImplementation(async (url, init) => {
    const reply = await originalFetch(url, init);
    if (new URL(url).pathname === '/status') return { ...reply, json: async () => ({ ok: true,
      inputs: [{ id: firstId, conversationId: null }], repairs: [{ conversationId: secondId, token: 'due-repair' }] }) };
    return reply;
  });
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { entered = resolve; });
  h.sendMessage.mockImplementation(async (_tabId, message) => {
    if (message.type === 'clf-input-reuse-state') { entered(); await held; }
    return { ok: true };
  });
  const flight = h.maintain();
  try {
    await reached;
    expect(h.reload).toHaveBeenCalledExactlyOnceWith(8);
    expect(h.fetch.mock.calls.some(([url]) => new URL(url).searchParams.get('repaired') === 'due-repair')).toBe(true);
  } finally { release(); await flight; }
});

it('withholds queued input from a document being refreshed in the same pass', async () => {
  const h = await worker([{ id: firstId, conversationId: secondId }]);
  h.tabs.push({ id: 8, url: `https://chatgpt.com/c/${secondId}` });
  const originalFetch = h.fetch.getMockImplementation()!;
  h.fetch.mockImplementation(async (url, init) => {
    const reply = await originalFetch(url, init);
    if (new URL(url).pathname === '/status') return { ...reply, json: async () => ({ ok: true,
      inputs: [{ id: firstId, conversationId: secondId }], repairs: [{ conversationId: secondId, token: 'due-repair' }] }) };
    return reply;
  });
  await h.maintain();
  expect(h.reload).toHaveBeenCalledExactlyOnceWith(8);
  expect(h.sendMessage.mock.calls.some(([, message]) => message.type === 'clf-desktop-input')).toBe(false);
  expect(h.create).not.toHaveBeenCalled();
});

it('carries the direct-turn offer only to the elected existing conversation', async () => {
  const directTurn = { id: 'tool-free-turn', startedAt: 1000 };
  const h = await worker([{ id: firstId, conversationId: secondId, directTurn }]);
  h.tabs.push({ id: 8, url: `https://chatgpt.com/c/${secondId}` });
  await h.maintain();
  expect(h.sendMessage).toHaveBeenCalledWith(8, { type: 'clf-desktop-input', id: firstId, conversationId: secondId, directTurn });
  expect(h.create).not.toHaveBeenCalled();
});

type Tab = { id: number; url?: string; pendingUrl?: string; windowId?: number; active?: boolean; pinned?: boolean };
async function worker(inputs: Array<{ id: string; conversationId: string | null; directTurn?: { id: string; startedAt: number }; supersededConversationId?: string; project?: string; branch?: { conversationId: string; messageId: string } }>, modelCatalogRequest?: { nonce: string; expiresAt: number }, priorLocal: Record<string, unknown> = {}, priorSession: Record<string, unknown> = {}, rendered?: Set<number>, hooks: { revoke?: () => Promise<void> } = {}) {
  const tabs: Tab[] = [];
  const event = { addListener: () => {} };
  const tabUpdated = { addListener: vi.fn() };
  const localSaved: Record<string, unknown> = { port: 8765, token: 'test-pairing', ...priorLocal };
  const local = { get: async () => ({ ...localSaved }), set: vi.fn(async (value: object) => { Object.assign(localSaved, value); }), remove: async (keys: string | string[]) => { for (const key of [keys].flat()) delete localSaved[key]; } };
  const saved: Record<string, unknown> = { ...priorSession };
  // A key listed in `__unreadable` fails to read, as session storage can.
  const session = { get: async (key?: string) => { if (typeof key === 'string' && (saved.__unreadable as string[] | undefined)?.includes(key)) throw new Error('storage unavailable'); return { ...saved }; }, set: async (value: object) => { Object.assign(saved, value); }, remove: async (key: string) => { delete saved[key]; } };
  const create = vi.fn(async ({ url, windowId }: { url: string; windowId?: number }): Promise<Tab> => {
    const tab = { id: tabs.length + 1, pendingUrl: url, windowId }; tabs.push(tab); return tab;
  });
  const windows = {
    get: vi.fn(async (id: number) => ({ id })),
    create: vi.fn(async ({ url }: { url: string }) => ({ id: 80, tabs: [await create({ url, windowId: 80 })] })),
    update: vi.fn()
  };
  const remove = vi.fn(async (_id: number) => {});
  const query = vi.fn(async () => [...tabs]);
  const reload = vi.fn(async (_id: number) => {});
  const runtimeReload = vi.fn();
  const sendMessage = vi.fn(async (_id: number, _message: any): Promise<{ ok: boolean; ready?: boolean }> => ({ ok: true, ready: true }));
  const debuggerApi = {
    onEvent: event, onDetach: event,
    attach: vi.fn(async () => {}),
    detach: vi.fn(async ({ tabId }: { tabId: number }) => { rendered?.delete(tabId); }),
    sendCommand: vi.fn(async ({ tabId }: { tabId: number }, method: string) => {
      if (method === 'Emulation.setFocusEmulationEnabled') rendered?.add(tabId);
    }),
    getTargets: async () => [...(rendered || [])].map(tabId => ({ tabId, attached: true }))
  };
  // tabs.update only clears the pending URL when the call itself navigates the tab;
  // policy flips like autoDiscardable leave a still-loading page's target intact.
  const update = vi.fn(async (id: number, patch: Partial<Tab>) => { const tab = tabs.find(tab => tab.id === id)!; Object.assign(tab, patch); if (patch.url !== undefined) delete tab.pendingUrl; return tab; });
  const fetch = vi.fn(async (input: string, _init?: RequestInit): Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> => ({
    ok: true, status: 200,
    json: async () => new URL(input).pathname === '/hello'
      ? { app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true }
      : { ok: true, inputs, background: true, modelCatalogRequest,
        ...(rendered ? { inputOpeningIds: inputs.map(input => input.id), commandIds: [], nonDiscardableConversations: inputs.map(input => input.conversationId).filter(Boolean) } : {}) }
  }));
  const scripting = { executeScript: vi.fn(async ({ target, func }: any): Promise<any[]> => {
    const documentId = (saved.tabDocuments as Record<string, string> | undefined)?.[target.tabId];
    return func && target.documentIds?.includes(documentId)
      ? [{ documentId, frameId: 0, result: tabs.find(tab => tab.id === target.tabId)?.url }] : [];
  }), insertCSS: async () => {} };
  const browserNavigator = { onLine: true };
  // The worker's clock, which `advance` moves on: its once-a-minute checks run again only after it.
  let clockOffset = 0;
  const WorkerDate = class extends Date { static override now() { return Date.now() + clockOffset; } };
  const advance = (ms: number) => { clockOffset += ms; };
  const context = vm.createContext({
    Date: WorkerDate,
    navigator: browserNavigator,
    chrome: {
      ...(rendered ? { debugger: debuggerApi } : {}),
      storage: { local, session },
      windows,
      runtime: { getManifest: () => ({ version: '2.0.5' }), reload: runtimeReload, onMessage: event, onInstalled: event, onStartup: event },
      tabs: { query, get: async (id: number) => tabs.find(tab => tab.id === id), remove, reload, create, update, sendMessage, onCreated: event, onUpdated: tabUpdated, onRemoved: event },
      alarms: { onAlarm: event, create: () => {}, clear: async () => true },
      scripting
    },
    createBrowserControl: () => ({ pump: async () => {}, revoke: async () => hooks.revoke?.() }),
    fetch, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, TextEncoder, console
  });
  vm.runInContext(activeTabsSource, context);
  vm.runInContext(`${source}\nglobalThis.testMaintenance = { load, maintain, releaseTab, serializeTab, noteTabConversation, createChatTab, authorizeDocument, ackDesktopInput, drainCommandAcks, inspectRequestedModels, reloadForExtensionUpdate, setWorkerStamp: (value) => { workerStampValue = value; }, desktopInput: HANDLERS.desktop_input, catalog: HANDLERS.model_catalog, events: HANDLERS.events, bind: HANDLERS.bind, closed: HANDLERS.closed, loadFailure: HANDLERS.load_failure, correlate: HANDLERS.correlate, unpair: HANDLERS.unpair, pair: HANDLERS.pair, applyRequestedBrowserPreferences };`, context);
  const api = context.testMaintenance as { releaseTab(...args: any[]): Promise<any>; serializeTab(tab: number, operation: () => Promise<any>): Promise<any>; noteTabConversation(source: any, conversationId: string): Promise<any>; applyRequestedBrowserPreferences(request: object): Promise<void>; authorizeDocument(sender: unknown, message: unknown): Promise<any>; catalog(message: unknown, sender: unknown, source: unknown): Promise<any>; load(): Promise<void>; maintain(): Promise<void>; createChatTab(url: string, background: boolean): Promise<Tab> };
  await api.load();
  Object.assign(api, { query });
  const updated = (id: number, change: object) => tabUpdated.addListener.mock.calls[0]![0](id, change, tabs.find(tab => tab.id === id));
  vm.runInContext('Object.assign(testMaintenance, { offerStopTurns, noteTabConversation, ackCommand })', context);
  return { ...api, scripting, updated, update, advance, navigator: browserNavigator, inspectModels: (context.testMaintenance as any).inspectRequestedModels as (request: unknown, background: boolean) => Promise<void>, ackDesktopInput: (context.testMaintenance as any).ackDesktopInput as (...args: unknown[]) => Promise<any>, drainCommandAcks: (context.testMaintenance as any).drainCommandAcks as () => Promise<any>, desktopInput: (context.testMaintenance as any).desktopInput as (...args: any[]) => Promise<any>, events: (context.testMaintenance as any).events as (message: any, sender: any, source: any) => Promise<any>, bind: (context.testMaintenance as any).bind as (message: any, sender: any, source: any) => Promise<any>, correlate: (context.testMaintenance as any).correlate as (message: any, sender: any, source: any) => Promise<any>, closed: (context.testMaintenance as any).closed as (message: any, sender: any, source: any) => Promise<any>, loadFailure: (context.testMaintenance as any).loadFailure as (message: any, sender: any, source: any) => Promise<any>, unpair: (context.testMaintenance as any).unpair as () => Promise<any>, pair: (context.testMaintenance as any).pair as () => Promise<any>, reloadForExtensionUpdate: (context.testMaintenance as any).reloadForExtensionUpdate as (...args: any[]) => Promise<void>, setWorkerStamp: (context.testMaintenance as any).setWorkerStamp as (value: string) => void, query, create, sendMessage, tabs, fetch, windows, remove, reload, runtimeReload, local, localSaved, saved };
}

// 2.1.47 round: a chat tab that loaded offline in the app's background window stayed on Chrome's
// error page (Chrome reloads those only in a visible tab), no recorder could be injected, and every
// send to that chat expired. Online again, the maintenance pass reloads it, backing off.
describe('a chat tab left on Chrome\'s error page', () => {
  const errorPage = async (online: boolean, prior: Record<string, unknown> = {}, failure = 'Frame with ID 0 is showing error page', healthy = false) => {
    const h = await worker([], undefined, {}, prior);
    h.navigator.onLine = online;
    h.tabs.push({ id: 8, url: `https://chatgpt.com/c/${secondId}`, status: 'complete' } as Tab);
    h.sendMessage.mockImplementation(async (_tabId: number, message: any) => {
      if (message.type === 'clf-recorder-ping') {
        if (healthy) return { ok: true, recorderVersion: 22 };
        throw new Error('Could not establish connection. Receiving end does not exist.');
      }
      return { ok: true };
    });
    h.scripting.executeScript.mockImplementation(async () => { throw new Error(failure); });
    await h.maintain();
    return h;
  };
  const backoff = (tries: number, nextAt: number, count = tries, lastAt = Date.now() - 1_000) =>
    ({ errorPageReloads: { tabs: [[8, { tries, nextAt }]], count, lastAt } });
  it('is reloaded once the browser is online', async () => {
    const h = await errorPage(true);
    expect(h.reload).toHaveBeenCalledExactlyOnceWith(8);
    // The app's log learns of it through the next diagnostics report.
    await vi.waitFor(() => expect(h.fetch.mock.calls.some(([url, init]: any) => new URL(url).pathname === '/diagnostics' &&
      JSON.parse(init.body).errorPageReloads?.count === 1)).toBe(true), { timeout: 5_000 });
  });
  // Each skip once, by when it happened: a report sent again (a change while one was in flight) carries
  // the same skip, and the app logs it once by that time (#1940 made the snapshot's read bounded).
  const reported = (h: Awaited<ReturnType<typeof errorPage>>) => [...new Map(h.fetch.mock.calls
    .filter(([url]: any) => new URL(url).pathname === '/diagnostics').map(([, init]: any) => JSON.parse(init.body).errorPageReloads?.skipped).filter(Boolean)
    .map((skip: any) => [`${skip.reason}:${skip.at}`, skip])).values()];
  // CodeRabbit on #1911: a skipped reload says why in the app's log, once per reason.
  const pings = (h: Awaited<ReturnType<typeof errorPage>>) => h.sendMessage.mock.calls.filter(([, message]: any) => message.type === 'clf-recorder-ping').length;
  // The next recorder check, a minute later on the worker's clock.
  const nextCheck = async (h: Awaited<ReturnType<typeof errorPage>>, ms = 61_000) => {
    const before = pings(h);
    h.advance(ms);
    await h.maintain();
    await vi.waitFor(() => expect(pings(h)).toBeGreaterThan(before), { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
  };
  it('is left alone while the browser is offline, says so once, and is reloaded once online', async () => {
    const h = await errorPage(false);
    expect(h.reload).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(reported(h)).toEqual([expect.objectContaining({ reason: 'offline' })]), { timeout: 5_000 });
    // Still offline at the next check: the same skip, reported once (later reports carry it; the app logs it by when it happened).
    await nextCheck(h);
    expect(h.reload).not.toHaveBeenCalled();
    expect(new Set(reported(h).map((skip: any) => skip.at)).size).toBe(1);
    h.navigator.onLine = true;
    await nextCheck(h);
    expect(h.reload).toHaveBeenCalledExactlyOnceWith(8);
  });
  it('says when a reload waits out its backoff', async () => {
    const nextAt = Date.now() + 60_000;
    const h = await errorPage(true, backoff(1, nextAt));
    await vi.waitFor(() => expect(reported(h)).toEqual([expect.objectContaining({ reason: 'backoff', nextAt })]), { timeout: 5_000 });
  });
  // CodeRabbit on #1911: an unreadable saved backoff is not "no backoff". Nothing is reloaded or
  // overwritten, and a later check reads it again and keeps to it.
  it('neither reloads nor overwrites its saved backoff while that cannot be read, and keeps to it once read', async () => {
    const nextAt = Date.now() + 3 * 60_000;
    const h = await errorPage(true, { ...backoff(1, nextAt), __unreadable: ['errorPageReloads'] });
    expect(h.reload).not.toHaveBeenCalled();
    expect((h.saved as any).errorPageReloads.tabs).toEqual([[8, { tries: 1, nextAt }]]);
    await vi.waitFor(() => expect(reported(h)).toEqual([expect.objectContaining({ reason: 'unreadable' })]), { timeout: 5_000 });
    // Still unreadable a minute later: still nothing reloaded or saved.
    await nextCheck(h);
    expect(h.reload).not.toHaveBeenCalled();
    expect((h.saved as any).errorPageReloads.tabs).toEqual([[8, { tries: 1, nextAt }]]);
    // Readable again within the saved backoff: it is kept to.
    (h.saved as any).__unreadable = [];
    await nextCheck(h);
    expect(h.reload).not.toHaveBeenCalled();
    expect(reported(h).at(-1)).toMatchObject({ reason: 'backoff', nextAt });
    // Past it: reloaded, and the backoff goes on from the saved tries.
    await nextCheck(h, 2 * 60_000);
    expect(h.reload).toHaveBeenCalledExactlyOnceWith(8);
    expect((h.saved as any).errorPageReloads.tabs[0]).toEqual([8, expect.objectContaining({ tries: 2 })]);
  });
  // CodeRabbit on #1911: the backoff and the counter outlive a stopped worker.
  it('waits out its backoff, also after the worker restarted', async () => {
    const h = await errorPage(true, backoff(1, Date.now() + 60_000));
    expect(h.reload).not.toHaveBeenCalled();
  });
  it('is reloaded once its backoff ran out, which then doubles, and the count goes on', async () => {
    const before = Date.now();
    const h = await errorPage(true, backoff(2, before - 1, 2));
    expect(h.reload).toHaveBeenCalledExactlyOnceWith(8);
    const saved = (h.saved as any).errorPageReloads;
    expect(saved.count).toBe(3);
    const [[id, state]] = saved.tabs;
    expect([id, state.tries]).toEqual([8, 3]);
    expect(state.nextAt - before).toBeGreaterThanOrEqual(4 * 60_000);
    expect(state.nextAt - Date.now()).toBeLessThanOrEqual(4 * 60_000);
  });
  it('waits at most 15 minutes between reloads', async () => {
    const h = await errorPage(true, backoff(9, Date.now() - 1));
    expect(h.reload).toHaveBeenCalledOnce();
    expect((h.saved as any).errorPageReloads.tabs[0][1].nextAt - Date.now()).toBeLessThanOrEqual(15 * 60_000);
  });
  it('is not reloaded for any other injection failure', async () => {
    const h = await errorPage(true, {}, 'Cannot access contents of the page.');
    expect(h.reload).not.toHaveBeenCalled();
  });
  // Saved data: nothing older than this version stored it; a damaged value is read as nothing.
  it.each([['not an object', 'garbage'], ['broken entries', { tabs: [['8', { tries: 'x' }], [8], null], count: 'many', lastAt: -1 }]])(
    'reads a damaged saved backoff (%s) as none', async (_name, value) => {
      const h = await errorPage(true, { errorPageReloads: value });
      expect(h.reload).toHaveBeenCalledExactlyOnceWith(8);
      const saved = (h.saved as any).errorPageReloads;
      expect(saved.tabs.map(([id, state]: any) => [id, state.tries])).toEqual([[8, 1]]);
      expect(saved.count).toBe(1);
    });
  it('forgets its backoff once its recorder answers', async () => {
    const h = await errorPage(true, backoff(3, Date.now() + 60_000), undefined, true);
    expect(h.reload).not.toHaveBeenCalled();
    expect((h.saved as any).errorPageReloads.tabs).toEqual([]);
  });
});

describe('one browser maintenance flight per desktop outbox publication', () => {
  it.each(['same', 'missing', 'wrong-document', 'wrong-url', 'wrong-frame', 'replaced-during-proof'])('uses exact Chrome document proof for loading+URL events (%s)', async scenario => {
    const h = await worker([]);
    const tab = { id: 7, url: `https://chatgpt.com/c/${secondId}` };
    h.tabs.push(tab);
    const sender = { tab, documentId: 'source-document', frameId: 0, url: tab.url };
    const source = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    await h.noteTabConversation(source, secondId);
    const originalUrl = tab.url;
    tab.url = 'https://chatgpt.com/';
    h.scripting.executeScript.mockImplementationOnce(async () => {
      if (scenario === 'replaced-during-proof') await h.authorizeDocument({ ...sender, documentId: 'replacement', url: tab.url }, { navigationEpoch: 2 });
      return scenario === 'missing' ? [] : [{
        documentId: scenario === 'wrong-document' ? 'replacement' : sender.documentId,
        frameId: scenario === 'wrong-frame' ? 3 : 0,
        result: scenario === 'wrong-url' ? originalUrl : tab.url
      }];
    });
    h.updated(7, { status: 'loading', url: tab.url });
    await new Promise<void>(resolve => setImmediate(resolve));
    await h.serializeTab(7, async () => {});
    expect(h.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({
      target: { tabId: 7, documentIds: ['source-document'] }, injectImmediately: true
    }));
    if (scenario === 'same' || scenario === 'replaced-during-proof') {
      expect((h.saved.terminalDocuments as any)?.[7]).toBeUndefined();
      expect((h.saved.tabDocuments as any)?.[7]).toBe(scenario === 'same' ? 'source-document' : 'replacement');
      expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/closed')).toBe(false);
    } else {
      expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/closed')).toBe(true);
    }
  });

  it('bounds a frozen document probe and ignores its late reply after releasing navigation', async () => {
    vi.useFakeTimers();
    try {
      const h = await worker([]), tab = { id: 7, url: `https://chatgpt.com/c/${secondId}` };
      h.tabs.push(tab);
      const source = await h.authorizeDocument({ tab, documentId: 'frozen', frameId: 0, url: tab.url }, { navigationEpoch: 1 });
      await h.noteTabConversation(source, secondId);
      let finish!: (value: any[]) => void;
      h.scripting.executeScript.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      tab.url = 'https://chatgpt.com/';
      h.updated(7, { status: 'loading', url: tab.url });
      let released = false;
      const drained = h.serializeTab(7, async () => { released = true; });
      await vi.advanceTimersByTimeAsync(2999);
      expect(released).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await drained;
      expect(released).toBe(true);
      finish([{ documentId: 'frozen', frameId: 0, result: tab.url }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/closed')).toHaveLength(1);
      expect(h.create).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('opens the native Project helper for the first pending request, past one whose page is gone (#1176)', async () => {
    const h = await worker([]);
    const original = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url, init) => {
      const reply = await original(url, init);
      if (new URL(url).pathname !== '/status') return reply;
      return { ...reply, json: async () => ({ ...(await reply.json() as object), projectCreateRequests: [
        { id: firstId, projectId: secondId, name: 'held-by-a-closed-page', state: 'claimed' },
        { id: secondId, projectId: firstId, name: 'my-app', state: 'requested' }] }) };
    });
    await h.maintain();
    for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ url: `https://chatgpt.com/projects?cos-project-create=${secondId}`, active: true }));
    expect(h.create.mock.calls.some(([options]) => String(options.url).includes(firstId))).toBe(false);
  });

  it('preserves the project helper owner while its catalog is unavailable and still delivers unrelated input', async () => {
    const owner = { id: firstId, tab: 7, openedAt: Date.now() };
    const h = await worker([{ id: secondId, conversationId: null }], undefined, {}, { projectCreateOwner: owner });
    h.tabs.push({ id: 7, url: `https://chatgpt.com/projects?cos-project-create=${firstId}` });
    const original = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url, init) => {
      const reply = await original(url, init);
      if (new URL(url).pathname !== '/status') return reply;
      return { ...reply, json: async () => ({ ...(await reply.json() as object), projectCreateRequests: null }) };
    });
    await h.maintain();
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ url: expect.stringContaining(`cos-input=${secondId}`) }));
    expect(h.saved.projectCreateOwner).toEqual(owner);
    expect(h.remove).not.toHaveBeenCalledWith(7);
    expect(h.sendMessage.mock.calls.some(([, message]) => message.type === 'clf-project-create-state')).toBe(false);
  });

  it('clears the project helper owner when the catalog returns a valid empty list', async () => {
    const owner = { id: firstId, tab: 7, openedAt: Date.now() };
    const h = await worker([], undefined, {}, { projectCreateOwner: owner });
    h.tabs.push({ id: owner.tab, url: `https://chatgpt.com/projects?cos-project-create=${owner.id}` });
    h.sendMessage.mockImplementation(async (_tabId, message) => ({
      ok: true, ready: true, safe: message.type === 'clf-project-create-state',
    }));
    const original = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url, init) => {
      const reply = await original(url, init);
      if (new URL(url).pathname !== '/status') return reply;
      return { ...reply, json: async () => ({ ...(await reply.json() as object), projectCreateRequests: [] }) };
    });
    await h.maintain();
    // Project inspection runs separately from the awaited desktop-input pass.
    await vi.waitFor(() => expect(h.saved).not.toHaveProperty('projectCreateOwner'), { timeout: 5_000 });
    expect(h.sendMessage).toHaveBeenCalledWith(owner.tab, { type: 'clf-project-create-state', id: owner.id });
    expect(h.remove).toHaveBeenCalledWith(owner.tab);
  });

  it.each(['complete', 'loading'] as const)('reports a linked Project ChatGPT no longer opens when its tab ends on the home page (%s)', async status => {
    const project = `g-p-${'e'.repeat(32)}`;
    const h = await worker([{ id: firstId, conversationId: null, project }], undefined, { inputOpenings: { [firstId]: { tab: 7, stage: 'ready', project } } });
    h.tabs.push({ id: 7, url: 'https://chatgpt.com/', status } as never);
    await h.maintain();
    const gone = h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/project-create')
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(gone).toEqual(status === 'complete' ? [{ action: 'gone', inputId: firstId, chatgptId: project }] : []);
    expect(h.create).not.toHaveBeenCalled();
  });

  it("opens a fresh tab for the Project a retry created, without blaming it for the earlier one's landing", async () => {
    const earlier = `g-p-${'e'.repeat(32)}`, project = `g-p-${'f'.repeat(32)}`;
    const h = await worker([{ id: firstId, conversationId: null, project }], undefined, { inputOpenings: { [firstId]: { tab: 7, stage: 'ready', project: earlier } } });
    h.tabs.push({ id: 7, url: 'https://chatgpt.com/', status: 'complete' } as never);
    await h.maintain();
    expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/project-create')).toBe(false);
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ url: `https://chatgpt.com/g/${project}/project?cos-input=${firstId}#cos-input=${firstId}` }));
  });

  describe('branch in new chat (#482)', () => {
    const source = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const branch = { conversationId: source, messageId: '2b06482d-0dc6-4847-bf7a-2e1a0f671e89' };
    const offers = (h: Awaited<ReturnType<typeof worker>>) => h.sendMessage.mock.calls
      .filter(([, message]) => message.type === 'clf-desktop-input').map(([tab, message]) => ({ ...message, tab }));

    it('opens the source chat for the branch, never by borrowing a home tab', async () => {
      const h = await worker([{ id: firstId, conversationId: null, branch }]);
      const home = { id: 7, url: 'https://chatgpt.com/' };
      h.tabs.push(home);
      await h.authorizeDocument({ tab: home, documentId: 'idle-home', frameId: 0, url: home.url }, { navigationEpoch: 1 });
      h.sendMessage.mockImplementation(async (_id, message): Promise<any> =>
        message.type === 'clf-input-reuse-state' ? { safe: true, navigationEpoch: 1 } : { ok: true });
      await h.maintain();
      expect(h.sendMessage.mock.calls.some(([id, message]) => id === 7 && message.type === 'clf-prepare-desktop-input')).toBe(false);
      expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ url: `https://chatgpt.com/c/${source}?cos-input=${firstId}#cos-input=${firstId}` }));
    });

    it('offers the branch point to its tab, and again once that tab shows ChatGPT\'s local draft', async () => {
      const h = await worker([{ id: firstId, conversationId: null, branch }], undefined, { inputOpenings: { [firstId]: { tab: 7, stage: 'ready' } } });
      h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${source}?cos-input=${firstId}#cos-input=${firstId}`, status: 'complete' } as never);
      await h.maintain();
      expect(offers(h)).toEqual([expect.objectContaining({ tab: 7, id: firstId, conversationId: null, branch })]);
      h.sendMessage.mockClear();
      h.tabs[0] = { id: 7, url: 'https://chatgpt.com/c/local-chatgpt:4754b9e6-4fd8-4c76-87b2-731ee7a8cde0', status: 'complete' } as never;
      await h.maintain();
      expect(offers(h)).toEqual([expect.objectContaining({ tab: 7, id: firstId, conversationId: null, branch })]);
      expect(h.create).not.toHaveBeenCalled();
    });

    it.each([[7, true], [8, false]] as const)('lets only the elected tab claim from a draft whose marker ChatGPT dropped (tab %s)', async (tabId, allowed) => {
      // Live 2.1.41 (VM): ChatGPT rewrote the draft's URL after its own navigation, without the marker.
      const h = await worker([{ id: firstId, conversationId: null, branch }], undefined, { inputOpenings: { [firstId]: { tab: 7, stage: 'ready' } } });
      const url = 'https://chatgpt.com/c/local-chatgpt%3A18dba412-03e9-4b2d-a284-6ac4d6d4e5ac';
      h.tabs.push({ id: tabId, url } as never);
      const sender = { tab: { id: tabId }, documentId: 'draft', frameId: 0, url };
      const owner = await h.authorizeDocument(sender, { navigationEpoch: 1 });
      h.fetch.mockClear();
      const reply = await h.desktopInput({ id: firstId, conversationId: null, requiresAuthorization: true }, sender, owner);
      const claimed = h.fetch.mock.calls.some(([target]) => new URL(target).pathname === '/input/claim');
      expect(claimed).toBe(allowed);
      if (!allowed) expect(reply).toEqual({ ok: false });
    });

    it("never takes another tab's local draft for this branch", async () => {
      const h = await worker([{ id: firstId, conversationId: null, branch }], undefined, { inputOpenings: { [firstId]: { tab: 7, stage: 'ready' } } });
      h.tabs.push({ id: 8, url: 'https://chatgpt.com/c/local-chatgpt:4754b9e6-4fd8-4c76-87b2-731ee7a8cde0', status: 'complete' } as never);
      await h.maintain();
      expect(offers(h)).toEqual([]);
      expect(h.create).not.toHaveBeenCalled();
    });
  });

  it("opens a new chat of a linked project on its native Project's page, never by borrowing a home tab (#1176)", async () => {
    const project = `g-p-${'e'.repeat(32)}`;
    const h = await worker([{ id: firstId, conversationId: null, project }]);
    const home = { id: 7, url: 'https://chatgpt.com/' };
    h.tabs.push(home);
    await h.authorizeDocument({ tab: home, documentId: 'idle-home', frameId: 0, url: home.url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message): Promise<any> =>
      message.type === 'clf-input-reuse-state' ? { safe: true, navigationEpoch: 1 } : { ok: true });
    await h.maintain();
    expect(h.sendMessage.mock.calls.some(([id, message]) => id === 7 && message.type === 'clf-prepare-desktop-input')).toBe(false);
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({
      url: `https://chatgpt.com/g/${project}/project?cos-input=${firstId}#cos-input=${firstId}` }));
  });

  it.each(['home', 'catalog'])('protects a hidden %s before preparing and offering its first input', async surface => {
    const rendered = new Set<number>(), inputs = [{ id: firstId, conversationId: null }];
    const h = await worker(inputs, undefined, {}, {}, rendered);
    const tab = { id: 7, url: surface === 'home' ? 'https://chatgpt.com/' : `https://chatgpt.com/?cos-model-catalog=${secondId}`, active: false };
    h.tabs.push(tab);
    await h.authorizeDocument({ tab, documentId: 'hidden-idle', frameId: 0, url: tab.url }, { navigationEpoch: 1 });
    const observed: boolean[] = [];
    h.sendMessage.mockImplementation(async (_id, message): Promise<any> => {
      if (message.type === 'clf-input-reuse-state') return { safe: true, navigationEpoch: 1 };
      if (message.type === 'clf-prepare-desktop-input') {
        observed.push(rendered.has(7));
        if (!rendered.has(7)) return { ready: false };
        tab.url = `https://chatgpt.com/?cos-input=${firstId}#cos-input=${firstId}`;
        h.updated(7, { status: 'loading', url: tab.url });
        h.updated(7, { status: 'complete' });
        return { ready: true };
      }
      if (message.type === 'clf-desktop-input') observed.push(rendered.has(7));
      return { ok: true };
    });
    await h.maintain();
    expect(observed.length).toBeGreaterThanOrEqual(2);
    expect(observed.every(Boolean)).toBe(true);
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-prepare-desktop-input')).toHaveLength(1);
    expect([...rendered]).toEqual([7]);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update.mock.calls.some(([, patch]) => patch.active)).toBe(false);
    inputs.splice(0);
    await h.maintain();
    expect([...rendered]).toEqual([]);
  });

  it.each(['owned-home', 'foreign-chat', 'replacement-document', 'extra-navigation'])('keeps a reused conversation rendering only through its authorized transition (%s)', async transition => {
    const rendered = new Set<number>();
    const h = await worker([{ id: firstId, conversationId: null }], undefined, {}, {}, rendered);
    const tab: Tab = { id: 7, url: `https://chatgpt.com/c/${secondId}`, active: false };
    h.tabs.push(tab);
    const sender = { tab, documentId: 'reused-document', frameId: 0, url: tab.url };
    await h.authorizeDocument(sender, { navigationEpoch: 1 });
    const originalFetch = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url, init) => {
      const response = await originalFetch(url, init);
      return new URL(url).pathname === '/status'
        ? { ...response, json: async () => ({ ...await response.json() as object, reusableConversations: [secondId] }) } : response;
    });
    const observed: boolean[] = [];
    h.sendMessage.mockImplementation(async (_id, message): Promise<any> => {
      if (message.type === 'clf-input-reuse-state') return { safe: true, navigationEpoch: 1 };
      if (message.type === 'clf-prepare-desktop-input') {
        observed.push(rendered.has(7));
        tab.url = transition === 'foreign-chat' ? `https://chatgpt.com/c/${firstId}` : 'https://chatgpt.com/';
        await h.authorizeDocument({ ...sender, url: tab.url,
          documentId: transition === 'replacement-document' ? 'other-document' : sender.documentId },
          { navigationEpoch: transition === 'extra-navigation' ? 3 : 2 });
        h.updated(7, { status: 'loading', url: tab.url });
        h.updated(7, { status: 'complete' });
        await new Promise<void>(resolve => setImmediate(resolve));
        observed.push(rendered.has(7));
        if (transition !== 'owned-home') return { ready: false };
        tab.url = `https://chatgpt.com/?cos-input=${firstId}`;
        h.updated(7, { status: 'loading', url: tab.url });
        h.updated(7, { status: 'complete' });
        return { ready: true };
      }
      if (message.type === 'clf-desktop-input') observed.push(rendered.has(7));
      return { ok: true };
    });
    await h.maintain();
    if (transition === 'owned-home') {
      expect(observed.length).toBeGreaterThanOrEqual(3);
      expect(observed.every(Boolean)).toBe(true);
    } else expect(observed).toEqual([true, false]);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update.mock.calls.some(([, patch]) => patch.active)).toBe(false);
  });

  it.each(['page-report', 'user-later'] as const)('tells the app that borrowing an idle chat\'s tab was its own doing (%s)', async variant => {
    // #1086: a new chat took an idle app-owned chat's tab. The page then reported that chat as
    // closed, the app read it as the user closing it on purpose, and paused its recovery for good.
    const h = await worker([{ id: firstId, conversationId: null }]);
    const tab: Tab = { id: 7, url: `https://chatgpt.com/c/${secondId}`, active: false };
    h.tabs.push(tab);
    const sender = { tab, documentId: 'reused-document', frameId: 0, url: tab.url };
    const source = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    const originalFetch = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url, init) => {
      const response = await originalFetch(url, init);
      return new URL(url).pathname === '/status'
        ? { ...response, json: async () => ({ ...await response.json() as object, reusableConversations: [secondId] }) } : response;
    });
    h.sendMessage.mockImplementation(async (_id, message): Promise<any> => {
      if (message.type === 'clf-input-reuse-state') return { safe: true, navigationEpoch: 1 };
      if (message.type === 'clf-prepare-desktop-input') {
        // The page moves to a new chat in the same document and reports the old one as left.
        await h.closed({ conversationId: secondId }, sender, source);
        tab.url = `https://chatgpt.com/?cos-input=${firstId}`;
        return { ready: true };
      }
      return { ok: true };
    });
    await h.maintain();
    const closes = () => h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/closed')
      .map(([, init]) => JSON.parse(String(init!.body)));
    expect(closes()).toEqual([{ conversationId: secondId, manual: false }]);
    if (variant === 'user-later') {
      // The record is spent: a later departure of the same chat is the user's again.
      tab.url = `https://chatgpt.com/c/${secondId}`;
      const back = await h.authorizeDocument({ ...sender, url: tab.url, documentId: 'reused-document' }, { navigationEpoch: 3 });
      tab.pendingUrl = 'https://chatgpt.com/';
      await h.closed({ conversationId: secondId }, { ...sender, url: tab.url }, back);
      expect(closes().at(-1)).toEqual({ conversationId: secondId, manual: true });
    }
  });

  it.each([true, false])('does not take a chat leaving ChatGPT\'s "could not be loaded" page for the user closing it (reported: %s)', async reported => {
    // #1086: Retry on ChatGPT's load-failure surface (pressed by the page's own recovery or by the
    // user) took the tab to the home page, and the app paused the chat's recovery as if closed.
    const h = await worker([]);
    const tab: Tab = { id: 7, url: `https://chatgpt.com/c/${secondId}`, active: false };
    h.tabs.push(tab);
    const sender = { tab, documentId: 'failed-document', frameId: 0, url: tab.url };
    const source = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    await h.noteTabConversation(source, secondId);
    if (reported) expect(await h.loadFailure({ conversationId: secondId }, sender, source)).toEqual({ ok: true });
    // The page reported departure while Chrome is navigating to home; its
    // committed tab.url still names the now-left conversation.
    tab.pendingUrl = 'https://chatgpt.com/';
    await h.closed({ conversationId: secondId }, sender, source);
    const closes = h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/closed')
      .map(([, init]) => JSON.parse(String(init!.body)));
    expect(closes).toEqual([{ conversationId: secondId, manual: !reported }]);
  });

  it('accepts a load-failure report only for the chat its own document shows', async () => {
    const h = await worker([]);
    const tab = { id: 7, url: `https://chatgpt.com/c/${secondId}`, active: false };
    h.tabs.push(tab);
    const sender = { tab, documentId: 'failed-document', frameId: 0, url: tab.url };
    const source = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    await h.noteTabConversation(source, secondId);
    expect(await h.loadFailure({ conversationId: firstId }, sender, source)).toEqual({ ok: false });
    expect(await h.loadFailure({ conversationId: 'not-a-chat' }, sender, source)).toEqual({ ok: false });
  });

  it.each(['returned', 'absent', 'foreign', 'original-present'] as const)('resumes a pending exact-chat input only in an already returned tab (%s)', async state => {
    const input = { id: firstId, conversationId: secondId };
    const h = await worker([input], undefined, { inputOpenings: { [firstId]: { tab: 7, stage: 'ready', conversationId: secondId } } });
    if (state !== 'absent') h.tabs.push({ id: 8, url: `https://chatgpt.com/c/${state === 'foreign' ? firstId : secondId}` });
    if (state === 'original-present') h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    await h.maintain();
    const offers = h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input');
    expect(offers).toEqual(state === 'returned' || state === 'original-present'
      ? [[state === 'returned' ? 8 : 7, { type: 'clf-desktop-input', ...input }]] : []);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.reload).not.toHaveBeenCalled();
  });

  it('reoffers unclaimed input when its elected page finishes loading without waiting for the alarm', async () => {
    const h = await worker([{ id: firstId, conversationId: secondId }]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    h.sendMessage.mockResolvedValue({ ok: false }); // Registration beat page readiness.
    await h.maintain();
    const offers = () => h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input');
    expect(offers()).toHaveLength(1);
    h.sendMessage.mockResolvedValue({ ok: true });
    h.updated(7, { status: 'complete' });
    await vi.waitFor(() => expect(offers()).toHaveLength(2));
    expect(h.create).not.toHaveBeenCalled();
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.localSaved.inputOpenings).toMatchObject({ [firstId]: { tab: 7 } });
  });

  it('a load-complete wake rereads cancelled input and ignores unrelated tab updates', async () => {
    const inputs = [{ id: firstId, conversationId: secondId }];
    const h = await worker(inputs);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    await h.maintain();
    h.fetch.mockClear(); h.sendMessage.mockClear();
    h.updated(8, { status: 'complete' });
    h.updated(7, { title: 'Updated title' });
    await Promise.resolve();
    expect(h.fetch).not.toHaveBeenCalled();
    inputs.splice(0);
    h.updated(7, { status: 'complete' });
    await vi.waitFor(() => expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/status')).toBe(true));
    await h.maintain();
    expect(h.sendMessage.mock.calls.some(([, message]) => message.type === 'clf-desktop-input')).toBe(false);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('coalesces a burst of load-complete events into one follow-up pass', async () => {
    const h = await worker([{ id: firstId, conversationId: secondId }]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    await h.maintain();
    const original = h.fetch.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let passes = 0;
    h.fetch.mockImplementation(async (url, init) => {
      if (new URL(url).pathname === '/status' && ++passes === 1) await held;
      return original(url, init);
    });
    h.updated(7, { status: 'complete' });
    await vi.waitFor(() => expect(passes).toBe(1));
    for (let i = 0; i < 20; i++) h.updated(7, { status: 'complete' });
    // Let every event join the held flight, without advancing an alarm or a retry timer.
    await new Promise(resolve => setTimeout(resolve, 0));
    const flight = h.maintain();
    release();
    await flight;
    expect(passes).toBe(2);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.reload).not.toHaveBeenCalled();
  });

  it('retains an unready input for later ordinary maintenance after the extra load wake', async () => {
    const h = await worker([{ id: firstId, conversationId: secondId }]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    h.sendMessage.mockResolvedValue({ ok: false });
    await h.maintain();
    h.updated(7, { status: 'complete' });
    const offers = () => h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input');
    await vi.waitFor(() => expect(offers()).toHaveLength(2));
    h.sendMessage.mockResolvedValue({ ok: true });
    await h.maintain(); // The unchanged alarm/wake path when readiness arrives later.
    expect(offers()).toHaveLength(3);
    expect(offers().every(([tab]) => tab === 7)).toBe(true);
    expect(h.create).not.toHaveBeenCalled();
  });

  it.each(['same', 'document', 'epoch', 'url', 'nonce'])('recovers model observation custody across MV3 restart only for the exact original owner (%s)', async change => {
    const first = await worker([]);
    const url = `https://chatgpt.com/?cos-model-catalog=${firstId}`;
    first.tabs.push({ id: 7, url });
    const sender = { tab: { id: 7 }, documentId: 'catalog-document', frameId: 0, url };
    const source = await first.authorizeDocument(sender, { navigationEpoch: 1 });
    first.saved.modelCatalogOwner = { nonce: firstId, tab: 7 };
    first.saved.modelCatalogTarget = { tab: 7, nonce: change === 'nonce' ? secondId : firstId,
      url: change === 'url' ? 'https://chatgpt.com/' : url,
      documentId: change === 'document' ? 'different-document' : sender.documentId, navigationEpoch: change === 'epoch' ? 2 : 1 };
    const restarted = await worker([], undefined, {}, first.saved);
    restarted.tabs.push({ id: 7, url });
    const result = await restarted.catalog({ nonce: firstId, models: null, error: 'picker_unavailable' }, sender, source);
    expect(result.ok).toBe(change === 'same');
    expect(restarted.fetch.mock.calls.some(([input]) => new URL(input).pathname === '/models')).toBe(change === 'same');
    expect(restarted.create).not.toHaveBeenCalled();
  });
  it('moves a queued checkpoint to its existing compacted successor once, including legacy elections', async () => {
    const input = { id: firstId, conversationId: secondId, supersededConversationId: firstId };
    const h = await worker([input], undefined, { inputOpenings: { [firstId]: { tab: 7, stage: 'ready' } } });
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${firstId}` }, { id: 8, url: `https://chatgpt.com/c/${secondId}` });
    await h.maintain();
    expect(h.sendMessage).toHaveBeenCalledWith(8, expect.objectContaining({ type: 'clf-desktop-input', id: firstId, conversationId: secondId }));
    expect(h.create).not.toHaveBeenCalled();
    h.tabs.splice(1, 1, { id: 9, url: `https://chatgpt.com/c/${secondId}` });
    h.sendMessage.mockClear();
    await h.maintain();
    expect(h.sendMessage.mock.calls.some(([id, message]) => id === 9 && message.type === 'clf-desktop-input')).toBe(true);
    expect(h.create).not.toHaveBeenCalled();
    const restarted = await worker([input], undefined, h.localSaved);
    restarted.tabs.push({ id: 9, url: `https://chatgpt.com/c/${secondId}` });
    await restarted.maintain();
    expect(restarted.sendMessage.mock.calls.some(([, message]) => message.type === 'clf-desktop-input')).toBe(true);
    expect(restarted.create).not.toHaveBeenCalled();
  });

  it('does not open a missing successor for an already elected checkpoint', async () => {
    const h = await worker([{ id: firstId, conversationId: secondId, supersededConversationId: firstId }], undefined,
      { inputOpenings: { [firstId]: { tab: 7, conversationId: firstId, stage: 'ready' } } });
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${firstId}` });
    await h.maintain();
    expect(h.create).not.toHaveBeenCalled();
    expect(h.sendMessage.mock.calls.some(([, message]) => message.type === 'clf-desktop-input')).toBe(false);
  });

  it.each(['closed', 'navigated'])('does not reopen an elected input tab after it is %s, including browser restart', async reason => {
    const input = { id: firstId, conversationId: null };
    const h = await worker([input]);
    await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(1);
    if (reason === 'closed') h.tabs.length = 0;
    else { h.tabs[0]!.url = 'https://chatgpt.com/'; delete h.tabs[0]!.pendingUrl; }
    await h.maintain(); await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(1);
    const restarted = await worker([input], undefined, h.localSaved);
    await restarted.maintain();
    expect(restarted.create).not.toHaveBeenCalled();
  });
  it.each(['ready', 'preparing'])('reports a missing %s opening tab without replacing it, including after restart', async stage => {
    const input = { id: firstId, conversationId: null };
    const local = { inputOpenings: { [firstId]: { tab: 7, stage, conversationId: null } } };
    const h = await worker([input], undefined, local);
    await h.maintain();
    const reports = h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/input/opening-unavailable');
    expect(reports).toHaveLength(1);
    expect(JSON.parse(String(reports[0]![1]?.body))).toEqual({ id: firstId, tab: 7, stage });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.sendMessage.mock.calls.some(([, message]) => message.type === 'clf-desktop-input')).toBe(false);
    expect(h.localSaved.inputOpenings).toEqual(local.inputOpenings);
    const restarted = await worker([input], undefined, h.localSaved);
    await restarted.maintain();
    expect(restarted.create).not.toHaveBeenCalled();
    expect(restarted.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/input/opening-unavailable')).toBe(true);
  });
  // #1950 follow-up: the app proved nothing reached the lost tab and grants a fresh one.
  it('opens a fresh tab for a lost new chat only when the app answers reopen', async () => {
    const input = { id: firstId, conversationId: null };
    const h = await worker([input], undefined, { inputOpenings: { [firstId]: { tab: 7, stage: 'ready', conversationId: null } } });
    const fetch = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation((url, init) => new URL(url).pathname === '/input/opening-unavailable'
      ? Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, reopen: true }) }) : fetch(url, init));
    await h.maintain();
    await vi.waitFor(() => expect((h.localSaved.inputOpenings as Record<string, unknown> | undefined)?.[firstId]).toBeUndefined(), { timeout: 10_000, interval: 20 });
    expect(h.create).not.toHaveBeenCalled();
    await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(1);
    expect((h.localSaved.inputOpenings as Record<string, unknown> | undefined)?.[firstId]).toMatchObject({ stage: expect.any(String) });
  });

  // CodeRabbit on #1980: an election saved under the old key must not come back after a restart.
  it('forgets a lost opening saved under the old key too, so a restart does not report it again', async () => {
    const input = { id: firstId, conversationId: null };
    const h = await worker([input], undefined, { desktopInputTabs: { [firstId]: { tab: 7, stage: 'ready', conversationId: null } } });
    expect(h.localSaved.desktopInputTabs).toBeUndefined();
    const fetch = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation((url, init) => new URL(url).pathname === '/input/opening-unavailable'
      ? Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, reopen: true }) }) : fetch(url, init));
    await h.maintain();
    await vi.waitFor(() => expect((h.localSaved.inputOpenings as Record<string, unknown> | undefined)?.[firstId]).toBeUndefined(), { timeout: 10_000, interval: 20 });
    const restarted = await worker([input], undefined, h.localSaved);
    await restarted.maintain();
    expect(restarted.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/input/opening-unavailable')).toBe(false);
    expect(restarted.create).toHaveBeenCalledTimes(1);
  });

  it('does not hold later input opening or the next maintenance pass behind a slow missing-tab report', async () => {
    const inputs = [{ id: firstId, conversationId: null }, { id: secondId, conversationId: null }];
    const h = await worker(inputs, undefined, { inputOpenings: { [firstId]: { tab: 7, stage: 'ready' } } });
    const fetch = h.fetch.getMockImplementation()!;
    let finish!: (response: any) => void;
    const pending = new Promise<any>(resolve => { finish = resolve; });
    h.fetch.mockImplementation((url, init) => new URL(url).pathname === '/input/opening-unavailable'
      ? pending : fetch(url, init));
    try {
      await h.maintain();
      await vi.waitFor(() => expect(h.fetch.mock.calls.filter(([url]) =>
        new URL(url).pathname === '/input/opening-unavailable')).toHaveLength(1));
      // A slow bridge does not delay creation of an unrelated new chat.
      expect(h.create).toHaveBeenCalledTimes(1);
      await h.maintain();
      expect(h.create).toHaveBeenCalledTimes(1);
      expect(h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/input/opening-unavailable')).toHaveLength(1);
      expect(h.localSaved.inputOpenings).toMatchObject({ [firstId]: { tab: 7, stage: 'ready' } });
    } finally { finish({ ok: true, status: 200, json: async () => ({ ok: true }) }); }
  });
  it('bounds concurrent missing-tab reports and retries a failed report on a later pass', async () => {
    const ids = [firstId, secondId, 'cccccccc-dddd-4eee-8fff-111111111111',
      'dddddddd-eeee-4fff-8aaa-222222222222', 'eeeeeeee-ffff-4111-8bbb-333333333333'];
    const inputs = ids.map(id => ({ id, conversationId: null }));
    const openings = Object.fromEntries(ids.map((id, i) => [id, { tab: i + 7, stage: 'ready' }]));
    const h = await worker(inputs, undefined, { inputOpenings: openings });
    const fetch = h.fetch.getMockImplementation()!;
    const finishes: Array<(response: any) => void> = [];
    h.fetch.mockImplementation((url, init) => new URL(url).pathname === '/input/opening-unavailable'
      ? new Promise(resolve => { finishes.push(resolve); }) : fetch(url, init));
    const reportCalls = () => h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/input/opening-unavailable');
    const succeed = { ok: true, status: 200, json: async () => ({ ok: true }) };
    try {
      await h.maintain();
      await vi.waitFor(() => expect(reportCalls()).toHaveLength(3));
      expect(h.create).not.toHaveBeenCalled();
      await h.maintain();
      expect(reportCalls()).toHaveLength(3); // Same IDs are not reported twice in flight.
      finishes[0]!({ ok: false, status: 503, json: async () => ({ error: 'temporarily_unavailable' }) });
      await vi.waitFor(() => expect(finishes).toHaveLength(3));
      await h.maintain();
      await vi.waitFor(() => expect(reportCalls()).toHaveLength(4));
      // The rejected first ID retries on the next normal pass; neither it nor
      // the other queued work is held by the two outstanding bridge requests.
      const body = JSON.parse(String(reportCalls()[3]![1]?.body));
      expect(body.id).toBe(firstId);
      expect(h.create).not.toHaveBeenCalled();
    } finally { for (const finish of finishes) finish(succeed); }
  });
  it.each(['existing-unmarked', 'alternate-marker', 'unreadable-scan', 'ambiguous-create', 'unknown-stage', 'missing-tab-value'])('retains opening custody without a missing-tab report for %s', async scenario => {
    const input = { id: firstId, conversationId: null };
    const h = await worker([input], undefined, { inputOpenings: { [firstId]: {
      tab: ['ambiguous-create', 'missing-tab-value'].includes(scenario) ? null : 7,
      stage: scenario === 'ambiguous-create' ? 'opening' : scenario === 'unknown-stage' ? 'unknown' : 'ready'
    } } });
    if (scenario === 'existing-unmarked') h.tabs.push({ id: 7, url: 'https://example.com/' });
    if (scenario === 'alternate-marker') h.tabs.push({ id: 8, url: `https://chatgpt.com/?cos-input=${firstId}` });
    if (scenario === 'unreadable-scan') {
      const query = h.query.getMockImplementation()!;
      let allTabScans = 0;
      h.query.mockImplementation(async (...args: any[]) => {
        // The first all-tab scan belongs to ordinary window layout; refuse the
        // later absence check without failing unrelated maintenance first.
        if (args[0] && Object.keys(args[0]).length === 0 && ++allTabScans === 2) throw new Error('tab scan unavailable');
        return query();
      });
    }
    await h.maintain();
    expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/input/opening-unavailable')).toBe(false);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.sendMessage.mock.calls.some(([, message]) => message.type === 'clf-desktop-input')).toBe(false);
  });
  it('spends input opening authority before creation and permits a new explicit operation', async () => {
    const inputs = [{ id: firstId, conversationId: null }];
    const h = await worker(inputs);
    h.create.mockImplementationOnce(async () => { throw new Error('Chrome rejected creation'); });
    await expect(h.maintain()).rejects.toThrow('Chrome rejected creation'); await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(1);
    inputs.splice(0, 1, { id: secondId, conversationId: null });
    await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(2);
  });
  it('does not create behind a failed custody write', async () => {
    const h = await worker([{ id: firstId, conversationId: null }]);
    h.local.set.mockImplementation(async value => {
      if ('inputOpenings' in value) throw new Error('disk full');
      Object.assign(h.localSaved, value);
    });
    await expect(h.maintain()).rejects.toThrow('disk full'); await h.maintain();
    expect(h.create).not.toHaveBeenCalled();
  });
  it('restores the pre-create checkpoint without reopening after a crash before tab-id persistence', async () => {
    const input = { id: firstId, conversationId: null };
    const h = await worker([input], undefined, { inputOpenings: { [firstId]: { tab: null } } });
    await h.maintain();
    expect(h.create).not.toHaveBeenCalled();
    h.tabs.push({ id: 9, url: `https://chatgpt.com/?cos-input=${firstId}` });
    await h.maintain();
    expect(h.sendMessage).toHaveBeenCalledWith(9, expect.objectContaining({ type: 'clf-desktop-input', id: firstId }));
    expect(h.create).not.toHaveBeenCalled();
  });
  it('does not confuse a temporarily withheld offer with retired opening authority', async () => {
    const input = { id: firstId, conversationId: null };
    const inputs = [input];
    const h = await worker(inputs);
    await h.maintain(); h.tabs.length = 0;
    inputs.length = 0;
    await h.maintain();
    inputs.push(input);
    await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(1);
  });
  it.each(['unpinned', 'pinned', 'pinned-during-proof'])('respects pinning when retiring a temporary planner (%s)', async mode => {
    const h = await worker([{ id: firstId, conversationId: null, owner: '7:planner:1', lifetime: 'temporary-planner', close: true, retire: true } as any]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/?temporary-chat=true&cos-input=${firstId}`, pinned: mode === 'pinned' });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'planner', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async () => {
      if (mode === 'pinned-during-proof') h.tabs[0]!.pinned = true;
      return { safe: true } as never;
    });
    await h.maintain();
    if (mode === 'unpinned') expect(h.remove).toHaveBeenCalledWith(7);
    else expect(h.remove).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });
  it.each(['untouched', 'typed-into', 'pinned', 'became-a-chat'])('closes the tab of a first message cancelled before Send (%s)', async mode => {
    // 2.1.40 release round: cancelling a new chat's first message left the tab the app had opened
    // for it on ChatGPT's empty start page for good. Only that exact, untouched page closes.
    const h = await worker([{ id: firstId, conversationId: null, opening: true, close: true } as any]);
    const url = mode === 'became-a-chat' ? `https://chatgpt.com/c/${secondId}?cos-input=${firstId}` : `https://chatgpt.com/?cos-input=${firstId}`;
    h.tabs.push({ id: 7, url, pinned: mode === 'pinned' });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'opening', frameId: 0, url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_tab, message: any) =>
      (message.type === 'clf-close-cancelled-opening' ? { safe: mode !== 'typed-into' } : { ok: true }) as never);
    await h.maintain();
    if (mode === 'untouched') expect(h.remove).toHaveBeenCalledWith(7);
    else expect(h.remove).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });
  it.each(['left-over', 'recent', 'active', 'listed', 'typed-into', 'no-list'])('closes a start page the app opened for a message it no longer lists (%s)', async mode => {
    // 2.1.41 bug hunt: a new chat's opening tab outlived its message (claimed, then the chosen browser
    // changed and the app restarted) and sat on ChatGPT's start page for 13 hours. The cancel path's
    // close entry never came. A marked, untouched start page the app no longer lists now closes.
    const inputs = mode === 'listed' ? [{ id: firstId, conversationId: null }] : [];
    const h = await worker(inputs, undefined, {}, {}, mode === 'no-list' ? undefined : new Set<number>());
    const url = `https://chatgpt.com/?cos-input=${firstId}#cos-input=${firstId}`;
    h.tabs.push({ id: 7, url, active: mode === 'active', lastAccessed: Date.now() - (mode === 'recent' ? 60_000 : 13 * 3_600_000) } as any);
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'opening', frameId: 0, url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_tab, message: any) =>
      (message.type === 'clf-close-cancelled-opening' ? { safe: mode !== 'typed-into' } : { ok: true, ready: true }) as never);
    await h.maintain();
    await new Promise<void>(resolve => setImmediate(resolve));
    if (mode === 'left-over') expect(h.remove).toHaveBeenCalledWith(7);
    else expect(h.remove).not.toHaveBeenCalledWith(7);
    expect(h.create).not.toHaveBeenCalled();
  });
  it.each(['left-over', 'live', 'typed-into'])('closes the start page of a worker or handoff the app no longer lists (%s)', async mode => {
    // 2.1.41 bug hunt: a worker that failed before its first message (memory-starved VM) left its
    // `?clf=` start page open after the run had parked.
    const h = await worker([], undefined, {}, {}, new Set<number>());
    if (mode === 'live') h.fetch.mockImplementation(async (input: string) => ({ ok: true, status: 200, json: async () => new URL(input).pathname === '/hello'
      ? { app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true }
      : { ok: true, inputs: [], background: true, inputOpeningIds: [], commandIds: ['df36e44ae2a5446f'] } }));
    const url = 'https://chatgpt.com/?clf=df36e44ae2a5446f#clf=df36e44ae2a5446f';
    h.tabs.push({ id: 7, url, lastAccessed: Date.now() - 10 * 60_000 } as any);
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'worker', frameId: 0, url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_tab, message: any) =>
      (message.type === 'clf-close-cancelled-opening' ? { safe: mode !== 'typed-into' && message.command === 'df36e44ae2a5446f' } : { ok: true, ready: true }) as never);
    await h.maintain();
    await new Promise<void>(resolve => setImmediate(resolve));
    if (mode === 'left-over') expect(h.remove).toHaveBeenCalledWith(7);
    else expect(h.remove).not.toHaveBeenCalledWith(7);
  });
  it('never opens a helper for passive model observation, including repeated maintenance', async () => {
    const h = await worker([]);
    const request = { nonce: firstId, expiresAt: Date.now() + 60000, allowOpen: false };
    await h.inspectModels(request, true); await h.inspectModels(request, true);
    expect(h.create).not.toHaveBeenCalled();
    h.tabs.push({ id: 8, url: `https://chatgpt.com/c/${secondId}` });
    await h.inspectModels(request, true);
    expect(h.sendMessage).toHaveBeenCalledWith(8, expect.objectContaining({ type: 'clf-model-catalog' }));
    expect(h.create).not.toHaveBeenCalled();
  });
  it('retains model discovery custody when a user closes its elected tab', async () => {
    const h = await worker([]);
    const request = { nonce: firstId, expiresAt: Date.now() + 60000 };
    await h.inspectModels(request, true);
    expect(h.create).toHaveBeenCalledTimes(1);
    h.tabs.length = 0;
    await h.inspectModels(request, true); await h.inspectModels(request, true);
    expect(h.create).toHaveBeenCalledTimes(1);
    // Only a new explicit request can authorize another tab.
    await h.inspectModels({ ...request, nonce: secondId }, true);
    expect(h.create).toHaveBeenCalledTimes(2);
  });
  it('immediately closes an exact temporary helper after its answer is accepted', async () => {
    const h = await worker([]);
    const url = `https://chatgpt.com/?temporary-chat=true&cos-input=${firstId}`;
    h.tabs.push({ id: 7, url });
    const sender = { tab: { id: 7 }, documentId: 'planner', frameId: 0, url };
    const owner = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    h.sendMessage.mockResolvedValue({ safe: true } as never);
    expect((await h.desktopInput({ id: firstId, owner: '7:planner:1', lifetime: 'temporary-planner', response: 'Plan complete' }, sender, owner)).ok).toBe(true);
    expect(h.remove).toHaveBeenCalledWith(7);
  });
  it('closes a helper that ChatGPT moved to /c/<id>?temporary-chat=true after Send', async () => {
    // Current ChatGPT routes a sent temporary chat, dropping cos-input; the helper stayed open all night.
    const h = await worker([]);
    const url = `https://chatgpt.com/c/f0f00020-2222-4222-8222-222222222222?temporary-chat=true`;
    h.tabs.push({ id: 7, url });
    const sender = { tab: { id: 7 }, documentId: 'planner', frameId: 0, url };
    const owner = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    h.sendMessage.mockResolvedValue({ safe: true } as never);
    expect((await h.desktopInput({ id: firstId, owner: '7:planner:1', lifetime: 'temporary-planner', response: 'Plan complete' }, sender, owner)).ok).toBe(true);
    expect(h.remove).toHaveBeenCalledWith(7);
  });
  it('keeps an ordinary chat tab even when the page reports it safe', async () => {
    const h = await worker([]);
    const url = `https://chatgpt.com/c/f0f00020-2222-4222-8222-222222222222`;
    h.tabs.push({ id: 7, url });
    const sender = { tab: { id: 7 }, documentId: 'planner', frameId: 0, url };
    const owner = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    h.sendMessage.mockResolvedValue({ safe: true } as never);
    await h.desktopInput({ id: firstId, owner: '7:planner:1', lifetime: 'temporary-planner', response: 'Plan complete' }, sender, owner);
    expect(h.remove).not.toHaveBeenCalled();
  });
  it.each(['draft', 'pinned', 'pinned-during-proof', 'navigation', 'document', 'rejected'])('keeps a temporary helper after answer publication when %s prevents closing', async reason => {
    const h = await worker([]);
    const url = `https://chatgpt.com/?temporary-chat=true&cos-input=${firstId}`;
    h.tabs.push({ id: 7, url, pinned: reason === 'pinned' });
    const sender = { tab: { id: 7 }, documentId: 'planner', frameId: 0, url };
    const owner = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    if (reason === 'rejected') h.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: false }) });
    h.sendMessage.mockImplementation(async () => {
      if (reason === 'pinned-during-proof') h.tabs[0]!.pinned = true;
      if (reason === 'navigation') h.tabs[0]!.url = 'https://chatgpt.com/';
      if (reason === 'document') await h.authorizeDocument({ ...sender, documentId: 'new-document' }, { navigationEpoch: 1 });
      return { safe: reason !== 'draft' } as never;
    });
    await h.desktopInput({ id: firstId, owner: '7:planner:1', lifetime: 'temporary-planner', response: 'Plan complete' }, sender, owner);
    expect(h.remove).not.toHaveBeenCalled();
  });
  it('closes a terminal temporary helper without waiting for replacement app work', async () => {
    const h = await worker([{ id: firstId, conversationId: null, owner: '7:planner:1', lifetime: 'temporary-planner', close: true } as any]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/?temporary-chat=true&cos-input=${firstId}` }, { id: 8, url: `https://chatgpt.com/c/${firstId}` });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'planner', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message) => message.type === 'clf-close-temporary-planner' ? { safe: true } as never : { ok: true });
    await h.maintain();
    expect(h.remove.mock.calls).toEqual([[7]]);
    expect(h.create).not.toHaveBeenCalled();
  });
  it('closes a sent temporary helper that ChatGPT moved to its own chat', async () => {
    // After Send the helper lives at /c/<id>?temporary-chat=true and no longer carries cos-input.
    const h = await worker([{ id: firstId, conversationId: secondId, owner: '7:planner:1', lifetime: 'temporary-planner', close: true, retire: true } as any]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}?temporary-chat=true` });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'planner', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message) => message.type === 'clf-close-temporary-planner' ? { safe: true } as never : { ok: true });
    await h.maintain();
    expect(h.remove.mock.calls).toEqual([[7]]);
  });
  it.each(['draft', 'navigation'])('keeps a retiring helper when %s prevents safe closure', async reason => {
    const work = { id: secondId, conversationId: null };
    const h = await worker([{ id: firstId, conversationId: null, owner: '7:planner:1', lifetime: 'temporary-planner', close: true, replacements: [work] } as any]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/?temporary-chat=true&cos-input=${firstId}` }, { id: 8, url: `https://chatgpt.com/?cos-input=${secondId}` });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'planner', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type !== 'clf-close-temporary-planner') return { ok: true };
      if (reason === 'navigation') h.tabs[0]!.url = 'https://chatgpt.com/';
      return { safe: reason !== 'draft' } as never;
    });
    await h.maintain(); expect(h.remove).not.toHaveBeenCalled();
  });
  it('creates a small owned restore size, then minimizes without changing geometry again', async () => {
    const h = await worker([{ id: firstId, conversationId: null }]);
    h.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true, ok: true, inputs: [{ id: firstId, conversationId: null }], background: true, browserWindowBounds: { left: -1510, top: 220, width: 800, height: 600 } }) });
    await h.maintain();
    expect(h.windows.create).toHaveBeenCalledWith(expect.objectContaining({ focused: false, left: -1510, top: 220, width: 800, height: 600 }));
    expect(h.windows.update).toHaveBeenCalledExactlyOnceWith(80, { state: 'minimized', focused: false });
  });
  it('reuses an idle conversation without opening or navigating a helper', async () => {
    const h = await worker([]);
    h.tabs.push({ id: 8, url: `https://chatgpt.com/c/${secondId}` });
    await h.inspectModels({ nonce: firstId, expiresAt: Date.now() + 30000 }, true);
    expect(h.sendMessage).toHaveBeenCalledWith(8, expect.objectContaining({ type: 'clf-model-catalog', nonce: firstId }));
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });
  it.each(['owned', 'wrong owner', 'incognito', 'existing', 'oversized'])('forwards only bounded fresh-chat catalog evidence (%s)', async kind => {
    const h = await worker([]);
    const tab = { id: 7, url: kind === 'existing' ? `https://chatgpt.com/c/${secondId}` : `https://chatgpt.com/?cos-input=${firstId}`, incognito: kind === 'incognito' };
    h.tabs.push(tab);
    const sender = { tab, documentId: 'selection-page', frameId: 0, url: tab.url };
    const source = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    const selectionCatalog = [{ id: 'example', label: kind === 'oversized' ? 'x'.repeat(256 * 1024 + 1) : 'Example', efforts: ['high'] }];
    await h.desktopInput({ id: firstId, owner: kind === 'wrong owner' ? '7:other:1' : '7:selection-page:1',
      conversationId: kind === 'existing' ? secondId : null, authorize: true, selectionCatalog }, sender, source);
    const call = h.fetch.mock.calls.find(([url]) => new URL(String(url)).pathname === '/input/claim');
    expect(call).toBeTruthy();
    expect(JSON.parse(String(call?.[1]?.body)).selectionCatalog).toEqual(kind === 'owned' ? selectionCatalog : undefined);
  });
  it('keeps catalog discovery minimized and unfocused even when foreground chats are preferred', async () => {
    const h = await worker([]);
    await h.inspectModels({ nonce: firstId, expiresAt: Date.now() + 30000 }, false);
    expect(h.windows.create).toHaveBeenCalledWith(expect.objectContaining({ focused: false, width: 800, height: 600 }));
    expect(h.windows.update).toHaveBeenCalledWith(80, { state: 'minimized', focused: false });
    expect(h.windows.update).toHaveBeenCalledTimes(1);
  });
  it('places an offered worker in its unfocused background window with discard protection', async () => {
    const h = await worker([]);
    let offered = true;
    h.fetch.mockImplementation(async (input) => ({ ok: true, status: 200, json: async () => {
      if (new URL(input).pathname === '/hello') return { app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true };
      const placement = offered ? { id: firstId, background: true, model: 'gpt-5.6-sol', reasoningEffort: 'medium' } : null;
      offered = false;
      return { ok: true, placement, inputs: [], background: true };
    } }));
    await h.maintain();
    expect(h.windows.create).toHaveBeenCalledWith(expect.objectContaining({ focused: false, width: 800, height: 600 }));
    expect(h.windows.update).toHaveBeenCalledWith(80, { state: 'minimized', focused: false });
    expect(h.windows.update).toHaveBeenCalledTimes(1);
    expect(h.update).toHaveBeenCalledWith(1, { autoDiscardable: false });
    // A requested level rides alone: a model param beside it makes ChatGPT revert the level at picker close.
    expect(String(h.create.mock.calls[0]?.[0]?.url)).toContain('reasoning_effort=medium');
    expect(String(h.create.mock.calls[0]?.[0]?.url)).not.toContain('model=');
    await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(1);
  });
  it.each(['ready', 'loading'])('renders an owned fresh worker before its composer hydrates (%s)', async readiness => {
    const rendered = new Set<number>(), h = await worker([], undefined, {}, {}, rendered);
    let offered = true, live = true;
    h.fetch.mockImplementation(async input => ({ ok: true, status: 200, json: async () => {
      if (new URL(input).pathname === '/hello') return { app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true };
      const placement = offered ? { id: firstId, background: true } : null; offered = false;
      return { ok: true, placement, commandIds: live ? [firstId] : [], inputs: [], background: true };
    } }));
    h.create.mockImplementation(async ({ url, windowId }) => {
      const tab = { id: 1, windowId, ...(readiness !== 'loading' ? { url } : { pendingUrl: url }) };
      h.tabs.push(tab); return tab;
    });
    await h.maintain();
    if (readiness === 'loading') {
      expect([...rendered]).toEqual([]);
      const tab = h.tabs[0]!; tab.url = tab.pendingUrl; delete tab.pendingUrl;
      await h.authorizeDocument({ tab, documentId: 'worker-document', frameId: 0, url: tab.url }, { navigationEpoch: 1 });
      h.updated(1, { status: 'complete' });
    }
    await vi.waitFor(() => expect([...rendered]).toEqual([1]));
    expect(h.windows.update).toHaveBeenCalledWith(80, { state: 'minimized', focused: false });
    expect(h.update.mock.calls.some(([, patch]) => patch.active)).toBe(false);
    live = false; await h.maintain();
    expect([...rendered]).toEqual([]);
    expect(h.create).toHaveBeenCalledTimes(1);
  });
  it.each(['foreign-tab', 'retired-command', 'changed-marker', 'contradictory-marker', 'foreign-route', 'expired'])('does not lend worker rendering custody to %s', async scenario => {
    const rendered = new Set<number>();
    const original = `https://chatgpt.com/?clf=${firstId}#clf=${firstId}`;
    const h = await worker([], undefined, {}, { discardProtectedTabs: scenario === 'foreign-tab' ? {} : {
      7: { commandId: firstId, at: Date.now() - (scenario === 'expired' ? 31 * 60_000 : 0), conversationId: null }
    } }, rendered);
    h.tabs.push({ id: 7, url: scenario === 'changed-marker' ? `https://chatgpt.com/?clf=${secondId}` :
      scenario === 'contradictory-marker' ? `https://chatgpt.com/?clf=${firstId}#clf=${secondId}` :
      scenario === 'foreign-route' ? `https://chatgpt.com/c/${secondId}` : original });
    if (scenario === 'foreign-route') h.saved.tabConversations = { 7: secondId };
    h.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, app: 'chat-on-steroids',
      bridge: BRIDGE_PROTOCOL, compatible: true, paired: true, commandIds: scenario === 'retired-command' ? [] : [firstId], inputs: [] }) });
    await h.maintain();
    expect([...rendered]).toEqual([]);
    expect(h.create).not.toHaveBeenCalled();
  });
  // #1086 (2.1.41, Windows VM): a worker tab got its rendering lease only at the next status pass, up
  // to 40 s after it opened. Until then the hidden, throttled page loaded, chose its model and waited for
  // ChatGPT's composer so slowly that workers missed their start deadline. Its page asks for the lease
  // the moment it registers.
  it('renders a command tab as soon as its page registers, without waiting for the next pass', async () => {
    const rendered = new Set<number>(), marker = `https://chatgpt.com/?clf=${firstId}`;
    const h = await worker([], undefined, {}, { discardProtectedTabs: { 7: { commandId: firstId, at: Date.now(), url: marker, conversationId: null } } }, rendered);
    const tab = { id: 7, url: marker }; h.tabs.push(tab);
    h.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, app: 'chat-on-steroids',
      bridge: BRIDGE_PROTOCOL, compatible: true, paired: true, commandIds: [firstId], inputs: [], nonDiscardableConversations: [] }) });
    await h.authorizeDocument({ tab, documentId: 'first', frameId: 0, url: marker }, { navigationEpoch: 1 });
    await vi.waitFor(() => expect([...rendered]).toEqual([7]));
  });
  it('releases command rendering after document replacement and hands a bound worker to ordinary live activity', async () => {
    const rendered = new Set<number>(), marker = `https://chatgpt.com/?clf=${firstId}`;
    const h = await worker([], undefined, {}, { discardProtectedTabs: { 7: { commandId: firstId, at: Date.now(), url: marker, conversationId: null } } }, rendered);
    const tab = { id: 7, url: marker }; h.tabs.push(tab);
    let liveChat = false;
    h.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, app: 'chat-on-steroids',
      bridge: BRIDGE_PROTOCOL, compatible: true, paired: true, commandIds: [firstId], inputs: [],
      nonDiscardableConversations: liveChat ? [secondId] : [] }) });
    await h.authorizeDocument({ tab, documentId: 'first', frameId: 0, url: marker }, { navigationEpoch: 1 });
    await h.maintain(); expect([...rendered]).toEqual([7]);
    await h.authorizeDocument({ tab, documentId: 'replacement', frameId: 0, url: marker }, { navigationEpoch: 1 });
    await h.maintain(); expect([...rendered]).toEqual([]);
    tab.url = `https://chatgpt.com/c/${secondId}`;
    liveChat = true; await h.maintain(); expect([...rendered]).toEqual([7]);
    liveChat = false; await h.maintain(); expect([...rendered]).toEqual([]);
  });
  it('retains the completed exact dedicated catalog for first-message reuse', async () => {
    const h = await worker([]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/?cos-model-catalog=${firstId}` }, { id: 8, url: `https://chatgpt.com/c/${secondId}` });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'catalog', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message) => message.type === 'clf-tab-close-check'
      ? { ok: true, safe: true, conversationId: null, navigationEpoch: 1 } as never : { ok: true, ready: true });
    h.remove.mockImplementation(async id => { h.tabs.splice(h.tabs.findIndex(tab => tab.id === id), 1); });
    const request = { nonce: secondId, expiresAt: Date.now() + 60000 };
    await h.inspectModels(request, true);
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.saved.modelCatalogOwner).toEqual({ nonce: secondId, tab: 7 });
    await h.inspectModels(request, true);
    await h.inspectModels(null, true);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });
  it('retains a sole completed catalog after its draft clears', async () => {
    const h = await worker([]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/?cos-model-catalog=${firstId}` });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'catalog', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    let safe = false;
    h.sendMessage.mockImplementation(async (_id, message) => message.type === 'clf-tab-close-check'
      ? { ok: true, safe, conversationId: null, navigationEpoch: 1 } as never : { ok: true, ready: true });
    await h.inspectModels({ nonce: firstId, expiresAt: Date.now() + 60000 }, true);
    expect(h.remove).not.toHaveBeenCalled();
    safe = true;
    await h.inspectModels(null, true);
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });
  it('preserves a draft on a catalog marker and waits for unreachable old helpers instead of accumulating tabs', async () => {
    const h = await worker([]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/?cos-model-catalog=${firstId}` });
    h.sendMessage.mockRejectedValueOnce(new Error('document loading'));
    await h.inspectModels({ nonce: secondId, expiresAt: Date.now() + 60000 }, true);
    expect(h.create).not.toHaveBeenCalled();
    h.sendMessage.mockResolvedValue({ ok: true, ready: false });
    await h.inspectModels(null, true);
    expect(h.remove).not.toHaveBeenCalled();
  });
  it('hands the retained catalog to the first new input and never reopens it after the user closes it', async () => {
    const h = await worker([{ id: firstId, conversationId: null }]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/?cos-model-catalog=${secondId}` });
    h.saved.modelCatalogOwner = { nonce: secondId, tab: 7 };
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'warm', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-input-reuse-state') return { ok: true, safe: true, navigationEpoch: 1 } as never;
      if (message.type === 'clf-prepare-desktop-input') h.tabs[0]!.url = `https://chatgpt.com/?cos-input=${firstId}#cos-input=${firstId}`;
      return { ok: true, ready: true };
    });
    await h.maintain();
    expect(h.sendMessage).toHaveBeenCalledWith(7, { type: 'clf-prepare-desktop-input', id: firstId }, { documentId: 'warm' });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled(); expect(h.remove).not.toHaveBeenCalled();
    await h.maintain();
    expect(h.sendMessage).toHaveBeenCalledWith(7, { type: 'clf-desktop-input', id: firstId, conversationId: null });
    h.tabs.splice(0);
    await h.maintain();
    await h.inspectModels({ nonce: secondId, expiresAt: Date.now() + 60000 }, true);
    expect(h.create).not.toHaveBeenCalled();
  });
  it.each(['https://chatgpt.com/', `https://chatgpt.com/c/${secondId}`])('reuses a safe unmarked idle page %s for a new input', async url => {
    const h = await worker([{ id: firstId, conversationId: null }]);
    h.tabs.push({ id: 7, url, active: true });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'idle', frameId: 0, url }, { navigationEpoch: 1 });
    h.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true, ok: true, inputs: [{ id: firstId, conversationId: null }], reusableConversations: [secondId] }) });
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-input-reuse-state') return { ok: true, safe: true, navigationEpoch: 1 } as never;
      if (message.type === 'clf-prepare-desktop-input') h.tabs[0]!.url = `https://chatgpt.com/?cos-input=${firstId}`;
      return { ok: true, ready: true };
    });
    await h.maintain(); await h.maintain();
    expect(h.create).not.toHaveBeenCalled();
    expect(h.sendMessage).toHaveBeenCalledWith(7, { type: 'clf-desktop-input', id: firstId, conversationId: null });
    expect((h.localSaved.inputOpenings as any)[firstId].tab).toBe(7);
  });
  it.each(['pinned', 'pinned-during-proof'])('preserves a %s conversation instead of recycling it for New Chat', async scenario => {
    const h = await worker([{ id: firstId, conversationId: null }]);
    const tab = { id: 7, url: `https://chatgpt.com/c/${secondId}`, pinned: scenario === 'pinned' };
    h.tabs.push(tab);
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'idle', frameId: 0, url: tab.url }, { navigationEpoch: 1 });
    h.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true, ok: true,
      inputs: [{ id: firstId, conversationId: null }], reusableConversations: [secondId] }) });
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-input-reuse-state') { tab.pinned = true; return { ok: true, safe: true, navigationEpoch: 1 } as never; }
      return { ok: true };
    });
    await h.maintain();
    expect(h.sendMessage.mock.calls.some(([, message]) => message.type === 'clf-prepare-desktop-input')).toBe(false);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(tab.url).toContain(`/c/${secondId}`);
  });
  it('bounds a hung reuse observation before electing one fresh tab for the same input', async () => {
    vi.useFakeTimers();
    let resolveReuse: ((value: unknown) => void) | undefined;
    try {
      const h = await worker([{ id: firstId, conversationId: null }]);
      h.tabs.push({ id: 7, url: 'https://chatgpt.com/', active: true });
      await h.authorizeDocument({ tab: { id: 7 }, documentId: 'idle', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
      h.sendMessage.mockImplementation(async (_id, message) => {
        if (message.type === 'clf-input-reuse-state') return new Promise(resolve => { resolveReuse = resolve; }) as never;
        return { ok: true, ready: true };
      });

      let released = false;
      const firstWake = h.maintain().then(() => { released = true; });
      await vi.advanceTimersByTimeAsync(3000);
      await Promise.resolve();
      expect(released).toBe(true);
      await firstWake;

      const marked = h.tabs.filter(tab => String(tab.pendingUrl || tab.url || '').includes(`cos-input=${firstId}`));
      expect(marked).toHaveLength(1);
      expect(h.create).toHaveBeenCalledTimes(1);
      expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-prepare-desktop-input')).toHaveLength(0);
      expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input')).toHaveLength(0);

      resolveReuse?.({ ok: true, safe: true, navigationEpoch: 1 });
      await Promise.resolve();
      await h.maintain();
      expect(h.create).toHaveBeenCalledTimes(1);
      expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-prepare-desktop-input')).toHaveLength(0);
      expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input'))
        .toEqual([[marked[0]!.id, { type: 'clf-desktop-input', id: firstId, conversationId: null }]]);
    } finally {
      resolveReuse?.({ ok: true, safe: true, navigationEpoch: 1 });
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });
  it('bounds a hung preparation receipt without granting fallback or send authority', async () => {
    vi.useFakeTimers();
    let resolvePrepare: ((value: unknown) => void) | undefined;
    try {
      const h = await worker([{ id: firstId, conversationId: null }]);
      h.tabs.push({ id: 7, url: 'https://chatgpt.com/', active: true });
      await h.authorizeDocument({ tab: { id: 7 }, documentId: 'idle', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
      h.sendMessage.mockImplementation(async (_id, message) => {
        if (message.type === 'clf-input-reuse-state') return { ok: true, safe: true, navigationEpoch: 1 } as never;
        if (message.type === 'clf-prepare-desktop-input') return new Promise(resolve => { resolvePrepare = resolve; }) as never;
        return { ok: true };
      });

      let released = false;
      const wake = h.maintain().then(() => { released = true; });
      await vi.advanceTimersByTimeAsync(15000);
      await Promise.resolve();
      expect(released).toBe(true);
      await wake;
      expect((h.localSaved.inputOpenings as any)[firstId]).toEqual({ tab: 7, stage: 'preparing', documentId: 'idle', navigationEpoch: 1, url: 'https://chatgpt.com/' });
      expect(h.create).not.toHaveBeenCalled();
      expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-prepare-desktop-input')).toHaveLength(1);
      expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input')).toHaveLength(0);

      resolvePrepare?.({ ready: false, fallback: true, preSend: true });
      await Promise.resolve();
      expect((h.localSaved.inputOpenings as any)[firstId]).toEqual({ tab: 7, stage: 'preparing', documentId: 'idle', navigationEpoch: 1, url: 'https://chatgpt.com/' });
      expect(h.create).not.toHaveBeenCalled();
      expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input')).toHaveLength(0);
    } finally {
      resolvePrepare?.({ ready: false, fallback: true, preSend: true });
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });
  it.each(['unsafe', 'missing', 'stale'])('retains preparing custody when later reuse proof is %s', async proof => {
    const h = await worker([{ id: firstId, conversationId: null, reopenUnclaimed: true } as any], undefined,
      { inputOpenings: { [firstId]: { tab: 7, stage: 'preparing' } } });
    h.tabs.push({ id: 7, url: 'https://chatgpt.com/' });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'idle', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message) => message.type === 'clf-input-reuse-state'
      ? (proof === 'unsafe' ? { ok: true, safe: false, navigationEpoch: 1 }
        : proof === 'stale' ? { ok: true, safe: true, navigationEpoch: 2 } : undefined) as never
      : { ok: true, ready: true });
    await h.maintain();
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-input-reuse-state')).toHaveLength(1);
    expect((h.localSaved.inputOpenings as any)[firstId]).toEqual({ tab: 7, stage: 'preparing' });
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-prepare-desktop-input')).toHaveLength(0);
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input')).toHaveLength(0);
    expect(h.create).not.toHaveBeenCalled();
  });
  it('ignores a stale conversation registry entry on the exact elected home document', async () => {
    const h = await worker([{ id: firstId, conversationId: null } as any], undefined,
      { inputOpenings: { [firstId]: { tab: 7, stage: 'preparing' } } });
    h.tabs.push({ id: 7, url: 'https://chatgpt.com/' });
    const source = await h.authorizeDocument({ tab: { id: 7 }, documentId: 'idle', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    await h.noteTabConversation(source, secondId);
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-input-reuse-state') return { ok: true, safe: true, navigationEpoch: 1 } as never;
      if (message.type === 'clf-prepare-desktop-input') {
        h.tabs[0]!.url = `https://chatgpt.com/?cos-input=${firstId}`;
        return { ready: true } as never;
      }
      return { ok: true };
    });
    await h.maintain();
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-input-reuse-state')).toHaveLength(1);
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-prepare-desktop-input')).toHaveLength(1);
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input')).toHaveLength(1);
    expect((h.localSaved.inputOpenings as any)[firstId]).toEqual({ tab: 7, stage: 'ready' });
    expect(h.create).not.toHaveBeenCalled();
  });
  it('still protects a concrete non-reusable conversation during preparing recovery', async () => {
    const h = await worker([{ id: firstId, conversationId: null } as any], undefined,
      { inputOpenings: { [firstId]: { tab: 7, stage: 'preparing' } } });
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'other-chat', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockResolvedValue({ ok: true, safe: true, navigationEpoch: 1 } as never);
    await h.maintain();
    expect((h.localSaved.inputOpenings as any)[firstId]).toEqual({ tab: 7, stage: 'preparing' });
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-input-reuse-state')).toHaveLength(0);
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-prepare-desktop-input')).toHaveLength(0);
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input')).toHaveLength(0);
    expect(h.create).not.toHaveBeenCalled();
  });
  it('retries the same preparation only after an exact idle proof for its owned document', async () => {
    const h = await worker([{ id: firstId, conversationId: null, reopenUnclaimed: true } as any], undefined,
      { inputOpenings: { [firstId]: { tab: 7, stage: 'preparing' } } });
    h.tabs.push({ id: 7, url: 'https://chatgpt.com/' });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'idle', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-input-reuse-state') return { ok: true, safe: true, navigationEpoch: 1 } as never;
      if (message.type === 'clf-prepare-desktop-input') {
        h.tabs[0]!.url = `https://chatgpt.com/?cos-input=${firstId}`;
        return { ready: true } as never;
      }
      return { ok: true };
    });
    await h.maintain();
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-input-reuse-state')).toHaveLength(1);
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-prepare-desktop-input'))
      .toEqual([[7, { type: 'clf-prepare-desktop-input', id: firstId }, { documentId: 'idle' }]]);
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input'))
      .toEqual([[7, { type: 'clf-desktop-input', id: firstId, conversationId: null }]]);
    expect((h.localSaved.inputOpenings as any)[firstId]).toEqual({ tab: 7, stage: 'ready' });
    expect(h.create).not.toHaveBeenCalled();
  });
  it('resumes one offer when the exact preparing tab already carries the input marker', async () => {
    const h = await worker([{ id: firstId, conversationId: null, reopenUnclaimed: true } as any], undefined,
      { inputOpenings: { [firstId]: { tab: 7, stage: 'preparing' } } });
    h.tabs.push({ id: 7, url: `https://chatgpt.com/?cos-input=${firstId}#cos-input=${firstId}` });
    await h.maintain();
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-input-reuse-state')).toHaveLength(0);
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-prepare-desktop-input')).toHaveLength(0);
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input'))
      .toEqual([[7, { type: 'clf-desktop-input', id: firstId, conversationId: null }]]);
    expect(h.create).not.toHaveBeenCalled();
  });
  it('continues to an independent repair when the final input offer never resolves', async () => {
    let resolveOffer!: (value: unknown) => void;
    const pendingOffer = new Promise(resolve => { resolveOffer = resolve; });
    let wake: Promise<void> | undefined;
    try {
      const input = { id: firstId, conversationId: secondId };
      const h = await worker([input]);
      h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` }, { id: 8, url: `https://chatgpt.com/c/${firstId}` });
      h.fetch.mockImplementation(async request => ({ ok: true, status: 200, json: async () => new URL(request).pathname === '/hello'
        ? { app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true }
        : { ok: true, inputs: [input], inputOpeningIds: [firstId], repairs: [{ conversationId: firstId, token: 'repair-one' }] } }));
      h.sendMessage.mockImplementation(async (_id, message) => message.type === 'clf-desktop-input'
        ? pendingOffer as never : { ok: true, ready: true });

      wake = h.maintain();
      await vi.waitFor(() => expect(h.sendMessage.mock.calls.some(([, message]) => message.type === 'clf-desktop-input')).toBe(true));
      expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input'))
        .toEqual([[7, { type: 'clf-desktop-input', id: firstId, conversationId: secondId }]]);
      expect(h.reload).toHaveBeenCalledExactlyOnceWith(8);
      expect((h.localSaved.inputOpenings as any)[firstId]).toEqual({ tab: 7, stage: 'ready', conversationId: secondId });
      expect(h.create).not.toHaveBeenCalled();
      resolveOffer({ ok: true });
      await wake;
    } finally {
      resolveOffer({ ok: true });
      await wake;
    }
  });
  it('repairs a conversation before offering its queued input on a later status pass', async () => {
    const input = { id: firstId, conversationId: secondId };
    const h = await worker([input]);
    let repaired = false;
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    h.fetch.mockImplementation(async request => ({ ok: true, status: 200, json: async () => {
      const url = new URL(request);
      if (url.pathname === '/hello') return { app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true };
      if (url.searchParams.has('repaired')) { repaired = true; return { ok: true }; }
      return { ok: true, inputs: [input], inputOpeningIds: [firstId],
        repairs: repaired ? [] : [{ conversationId: secondId, token: 'repair-same' }] };
    } }));
    await h.maintain();
    expect(h.reload).toHaveBeenCalledExactlyOnceWith(7);
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input')).toHaveLength(0);
    expect((h.localSaved.inputOpenings as any)[firstId]).toBeUndefined();
    expect(h.create).not.toHaveBeenCalled();
    await h.maintain();
    expect(h.sendMessage.mock.calls.filter(([, message]) => message.type === 'clf-desktop-input'))
      .toEqual([[7, { type: 'clf-desktop-input', id: firstId, conversationId: secondId }]]);
    expect((h.localSaved.inputOpenings as any)[firstId]).toEqual({ tab: 7, stage: 'ready', conversationId: secondId });
  });
  it('opens one clean chat on the first offer when the existing surface is unavailable', async () => {
    const h = await worker([{ id: firstId, conversationId: null }]);
    const url = 'https://chatgpt.com/#settings';
    h.tabs.push({ id: 7, url });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'unavailable', frameId: 0, url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message) => message.type === 'clf-input-reuse-state'
      ? { safe: false, navigationEpoch: 1 } as never : { ok: true });
    await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.tabs[0]!.url).toBe(url);
    expect(h.tabs[1]!.pendingUrl).toBe(`https://chatgpt.com/?cos-input=${firstId}#cos-input=${firstId}`);
    expect(h.sendMessage.mock.calls.some(([, message]) => message.type === 'clf-prepare-desktop-input')).toBe(false);
    await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.sendMessage).toHaveBeenCalledWith(h.tabs[1]!.id, { type: 'clf-desktop-input', id: firstId, conversationId: null });
  });
  it.each(['explicit-failure', 'ambiguous', 'closed'])('allows a single pre-send fallback only for %s', async reason => {
    const h = await worker([{ id: firstId, conversationId: null }]);
    h.tabs.push({ id: 7, url: 'https://chatgpt.com/' });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'idle', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-input-reuse-state') return { ok: true, safe: true, navigationEpoch: 1 } as never;
      if (message.type === 'clf-prepare-desktop-input') {
        if (reason === 'ambiguous') throw new Error('lost response');
        if (reason === 'closed') h.tabs.length = 0;
        return { ready: false, fallback: true, preSend: true } as never;
      }
      return { ok: false };
    });
    await h.maintain(); await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(reason === 'explicit-failure' ? 1 : 0);
    h.tabs.length = 0;
    await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(reason === 'explicit-failure' ? 1 : 0);
  });
  it.each(['empty', 'draft', 'navigated', 'pinned', 'personal', 'epoch-changed'])('retires an abandoned managed New Chat after fallback only with exact empty proof (%s)', async mode => {
    const h = await worker([{ id: firstId, conversationId: null }]);
    const initial = mode === 'personal' ? 'https://chatgpt.com/' : `https://chatgpt.com/c/${secondId}`;
    h.tabs.push({ id: 7, url: initial });
    const sender = { tab: { id: 7 }, documentId: 'reuse-source', frameId: 0, url: initial };
    await h.authorizeDocument(sender, { navigationEpoch: 1 });
    h.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true, ok: true,
      inputs: [{ id: firstId, conversationId: null }], reusableConversations: [secondId] }) });
    h.sendMessage.mockImplementation(async (_id, message): Promise<any> => {
      if (message.type === 'clf-input-reuse-state') return { safe: true, navigationEpoch: 1 };
      if (message.type === 'clf-prepare-desktop-input') {
        h.tabs[0] = { id: 7, url: 'https://chatgpt.com/' };
        await h.authorizeDocument({ ...sender, url: h.tabs[0].url }, { navigationEpoch: 2 });
        return { ready: false, fallback: true, preSend: true };
      }
      if (message.type === 'clf-tab-close-check') {
        expect(h.create).toHaveBeenCalledTimes(1);
        if (mode === 'navigated') h.tabs[0]!.url = `https://chatgpt.com/c/${firstId}`;
        if (mode === 'pinned') h.tabs[0]!.pinned = true;
        if (mode === 'epoch-changed') await h.authorizeDocument({ ...sender, url: h.tabs[0]!.url }, { navigationEpoch: 3 });
        return { safe: mode !== 'draft', conversationId: null, navigationEpoch: 2 };
      }
      return { ok: true };
    });
    await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.remove).toHaveBeenCalledTimes(mode === 'empty' ? 1 : 0);
    if (mode === 'empty') expect(h.remove).toHaveBeenCalledWith(7);
  });
  it('delivers follow-up messages into an already open waiting conversation without closing or creating tabs', async () => {
    const h = await worker([{ id: firstId, conversationId: secondId }]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    await h.maintain(); await h.maintain();
    expect(h.sendMessage).toHaveBeenCalledWith(7, { type: 'clf-desktop-input', id: firstId, conversationId: secondId });
    expect(h.create).not.toHaveBeenCalled(); expect(h.remove).not.toHaveBeenCalled(); expect(h.update).not.toHaveBeenCalled();
  });
  it('does not overwrite a draft to reuse a catalog document', async () => {
    const h = await worker([{ id: firstId, conversationId: null }]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/?cos-model-catalog=${secondId}` });
    await h.authorizeDocument({ tab: { id: 7 }, documentId: 'draft', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message) => message.type === 'clf-tab-close-check'
      ? { ok: true, safe: false, conversationId: null, navigationEpoch: 1 } as never : { ok: true, ready: true });
    await h.maintain();
    expect(h.update.mock.calls.some(([id, patch]) => id === 7 && 'url' in patch)).toBe(false);
    expect(h.remove).not.toHaveBeenCalled();
  });
  it('adopts the oldest ready catalog and retires only its exact empty duplicate after restart', async () => {
    const h = await worker([]);
    h.tabs.push({ id: 8, url: `https://chatgpt.com/?cos-model-catalog=${secondId}` }, { id: 7, url: `https://chatgpt.com/?cos-model-catalog=${firstId}` },
      { id: 9, url: `https://chatgpt.com/c/${firstId}` }, { id: 10, url: 'https://chatgpt.com/?cos-model-catalog=personal' });
    await h.authorizeDocument({ tab: { id: 8 }, documentId: 'duplicate', frameId: 0, url: h.tabs[0]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message) => message.type === 'clf-tab-close-check'
      ? { ok: true, safe: true, conversationId: null, navigationEpoch: 1 } as never : { ok: true, ready: true });
    h.remove.mockImplementation(async id => { h.tabs.splice(h.tabs.findIndex(tab => tab.id === id), 1); });
    await h.inspectModels({ nonce: secondId, expiresAt: Date.now() + 60000 }, true);
    expect(h.sendMessage).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'clf-model-catalog' }));
    expect(h.sendMessage).toHaveBeenCalledWith(8, { type: 'clf-tab-close-check', conversationId: null }, { documentId: 'duplicate' });
    expect(h.remove.mock.calls).toEqual([[8]]);
    await h.inspectModels(null, true);
    expect(h.remove).toHaveBeenCalledTimes(1);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });
  it.each(['draft', 'navigation', 'document', 'unregistered', 'pinned', 'pinned-during-proof'])('preserves a catalog duplicate with %s uncertainty', async reason => {
    const h = await worker([]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/?cos-model-catalog=${firstId}` }, { id: 8, url: `https://chatgpt.com/?cos-model-catalog=${secondId}` });
    h.tabs[1]!.pinned = reason === 'pinned';
    const sender = { tab: { id: 8 }, documentId: 'duplicate', frameId: 0, url: h.tabs[1]!.url };
    if (reason !== 'unregistered') await h.authorizeDocument(sender, { navigationEpoch: 1 });
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type !== 'clf-tab-close-check') return { ok: true, ready: true };
      if (reason === 'navigation') h.tabs[1] = { id: 8, url: `https://chatgpt.com/c/${secondId}` };
      if (reason === 'pinned-during-proof') h.tabs[1]!.pinned = true;
      if (reason === 'document') await h.authorizeDocument({ ...sender, documentId: 'replacement' }, { navigationEpoch: 1 });
      return { ok: true, safe: reason !== 'draft', conversationId: null, navigationEpoch: 1 } as never;
    });
    await h.inspectModels(null, true);
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });
  it('retires a newly hydrated duplicate on existing maintenance after catalog completion', async () => {
    const h = await worker([]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/?cos-model-catalog=${firstId}` }, { id: 8, url: `https://chatgpt.com/?cos-model-catalog=${secondId}` });
    await h.inspectModels({ nonce: secondId, expiresAt: Date.now() + 60000 }, true);
    expect(h.remove).not.toHaveBeenCalled();
    await h.authorizeDocument({ tab: { id: 8 }, documentId: 'hydrated', frameId: 0, url: h.tabs[1]!.url }, { navigationEpoch: 1 });
    h.sendMessage.mockClear();
    h.sendMessage.mockImplementation(async (_id, message) => message.type === 'clf-tab-close-check'
      ? { ok: true, safe: true, conversationId: null, navigationEpoch: 1 } as never : { ok: true, ready: true });
    await h.inspectModels(null, true);
    expect(h.remove.mock.calls).toEqual([[8]]);
    expect(h.sendMessage.mock.calls.some(([, message]) => message.type === 'clf-model-catalog')).toBe(false);
  });
  it('durably replays an exact input ACK after HTTP loss and worker restart without sending text', async () => {
    const h = await worker([]);
    h.fetch.mockImplementation(async () => ({ ok: false, status: 503, json: async () => ({}) } as never));
    const receipt = { id: firstId, owner: '7:original-document:0', conversationId: 'conversation-a', messageId: 'native-user-a', pickerProof:{row:'cos-row-01234567',model:'gpt-6-pro',effort:'low'} };
    expect(await h.ackDesktopInput(receipt.id, receipt.owner, receipt.conversationId, receipt.messageId, receipt.pickerProof)).toMatchObject({ ok: true, queued: true });
    expect(h.localSaved.commandAckOutbox).toEqual([expect.objectContaining({ kind: 'input', ...receipt })]);
    const restarted = await worker([], undefined, JSON.parse(JSON.stringify(h.localSaved)));
    const baseFetch = restarted.fetch.getMockImplementation()!;
    restarted.fetch.mockImplementation(async (url, init) => new URL(url).pathname === '/input/ack'
      ? {ok:true,status:200,json:async()=>({ok:true,pickerProofStored:true})} as never : baseFetch(url,init));
    await restarted.drainCommandAcks();
    const requests = restarted.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/input/ack');
    expect(requests).toHaveLength(1);
    expect(JSON.parse(String(requests[0]?.[1]?.body))).toEqual(receipt);
    expect(restarted.localSaved.commandAckOutbox).toEqual([]);
    expect(restarted.create).not.toHaveBeenCalled();
    expect(restarted.sendMessage).not.toHaveBeenCalled();
  });
  it('keeps picker evidence after a legacy desktop receipt until a proof-aware desktop takes custody', async () => {
    const h = await worker([]);
    const base = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url, init) => new URL(url).pathname === '/input/ack'
      ? {ok:true,status:200,json:async()=>({ok:true})} as never : base(url,init));
    const proof = { row:'cos-row-01234567',model:'gpt-6-pro',effort:'low' };
    expect(await h.ackDesktopInput(firstId,'owner','conversation-a','native-a',proof)).toMatchObject({ok:true,queued:false});
    await h.ackDesktopInput(secondId,'owner','conversation-a','native-b');
    expect(h.localSaved.commandAckOutbox).toEqual([]);
    expect(h.localSaved.legacyProofOutbox).toEqual([expect.objectContaining({id:firstId,pickerProof:proof})]);
    const saved=JSON.parse(JSON.stringify(h.localSaved)); saved.legacyProofOutbox[0].proofRetryAfter=Date.now()-1;
    const updated=await worker([],undefined,saved);
    const fresh=updated.fetch.getMockImplementation()!;
    updated.fetch.mockImplementation(async (url,init)=>new URL(url).pathname==='/input/ack'
      ? {ok:true,status:200,json:async()=>({ok:true,pickerProofStored:true})} as never : fresh(url,init));
    await updated.drainCommandAcks();
    expect(updated.localSaved.commandAckOutbox).toEqual([]);
    expect(updated.localSaved.legacyProofOutbox).toEqual([]);
    expect(updated.sendMessage).not.toHaveBeenCalled();
  });
  it('frees delivery capacity on upgrade from 200 already accepted legacy proofs', async () => {
    const seed=await worker([]);
    const proof={row:'cos-row-01234567',model:'gpt-6-pro',effort:'low'};
    const delivered=Array.from({length:200},(_,i)=>({id:'old-'+i,kind:'input',owner:'old',messageId:'native-'+i,
      conversationId:firstId,pickerProof:proof,proofRetryAfter:Date.now()+60_000}));
    const h=await worker([],undefined,{...seed.localSaved,commandAckOutbox:delivered});
    h.tabs.push({id:7,url:`https://chatgpt.com/c/${firstId}`});
    const sender={tab:{id:7},documentId:'document-a',frameId:0,url:h.tabs[0]!.url};
    const source=await h.authorizeDocument(sender,{navigationEpoch:1});
    const receipt={id:secondId,owner:'7:document-a:0',conversationId:firstId,messageId:'new-native',pickerProof:proof,ack:true};
    const base=h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url,init)=>new URL(url).pathname==='/input/ack'
      ? {ok:true,status:200,json:async()=>({ok:true})} as never : base(url,init));
    await expect(h.desktopInput(receipt,sender,source)).resolves.toMatchObject({ok:true});
    expect(h.localSaved.commandAckOutbox).toEqual([]);
    expect(h.localSaved.legacyProofOutbox).toHaveLength(200);
    const retained = h.localSaved.legacyProofOutbox as Array<{id:string}>;
    expect(retained.at(-1)).toMatchObject({id:secondId,pickerProof:proof});
    expect(retained.some(entry => entry.id === 'old-0')).toBe(false);
    expect(h.fetch.mock.calls.filter(([url])=>new URL(url).pathname==='/input/ack')).toHaveLength(1);
    expect(h.create).not.toHaveBeenCalled();
  });
  it('skips malformed and duplicate legacy receipts and fairly retries the others after restart', async () => {
    const proof={row:'cos-row-01234567',model:'gpt-6-pro',effort:'low'};
    const a={kind:'input',id:firstId,owner:'owner',conversationId:firstId,messageId:'a',pickerProof:proof,proofRetryAfter:0};
    const b={...a,id:secondId,messageId:'b'};
    const h=await worker([],undefined,{commandAckOutbox:[a,b],legacyProofOutbox:[null,{...b,pickerProof:{}},a]},
      {commandAckOutbox:[{...b,id:'stale-session'}]});
    const seen:string[]=[];
    const base=h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url,init)=>{
      if(new URL(url).pathname!=='/input/ack')return base(url,init);
      const id=JSON.parse(String(init?.body)).id; seen.push(id);
      return {ok:id!==firstId,status:id===firstId?503:200,json:async()=>({ok:true,pickerProofStored:true})} as never;
    });
    await h.drainCommandAcks(); await h.drainCommandAcks(); await h.drainCommandAcks();
    expect(seen).toEqual([firstId,secondId]);
    expect(h.localSaved.legacyProofOutbox).toEqual([expect.objectContaining({id:firstId,proofRetryAfter:expect.any(Number)})]);
    expect(h.sendMessage).not.toHaveBeenCalled();
  });
  it('retains the first native proof when two acknowledgements race for the same delivery', async () => {
    const h = await worker([]);
    h.fetch.mockImplementation(async () => ({ ok: false, status: 503, json: async () => ({}) } as never));
    const args = [firstId, 'owner', 'conversation-a', 'native-a'];
    const proofs = ['gpt-a', 'gpt-b'].map(model => ({ row: 'cos-row-01234567', effort: 'low', model }));
    const outcomes = await Promise.all(proofs.map(proof => h.ackDesktopInput(...args, proof)));
    expect(outcomes.filter(item => item.ok)).toHaveLength(1);
    expect(outcomes.filter(item => item.error === 'conflicting_send_receipt')).toHaveLength(1);
    expect(h.localSaved.commandAckOutbox).toEqual([expect.objectContaining({pickerProof: proofs[outcomes.findIndex(item => item.ok)]})]);
  });
  it('rejects a different receipt for the same input and never acknowledges failed durable custody', async () => {
    const h = await worker([]);
    h.fetch.mockImplementation(async () => ({ ok: false, status: 503, json: async () => ({}) } as never));
    await h.ackDesktopInput(firstId, 'owner', 'conversation-a', 'native-a');
    expect(await h.ackDesktopInput(firstId, 'owner', 'conversation-b', 'native-b')).toMatchObject({ ok: false, error: 'conflicting_send_receipt' });
    h.local.set.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(h.ackDesktopInput(secondId, 'owner', 'conversation-b', 'native-b')).rejects.toThrow('storage unavailable');
  });
  it('journals only a receipt belonging to the current exact document and conversation', async () => {
    const h = await worker([]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${firstId}` });
    const sender = { tab: { id: 7 }, documentId: 'document-a', frameId: 0, url: h.tabs[0]!.url };
    const source = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    const receipt = { id: firstId, owner: '7:document-a:0', conversationId: firstId, messageId: 'native-a', ack: true };
    h.tabs[0]!.url = `https://chatgpt.com/c/${secondId}`;
    expect(await h.desktopInput(receipt, sender, source)).toMatchObject({ ok: false, error: 'stale_send_receipt' });
    expect(h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/input/ack')).toHaveLength(0);
    h.tabs[0]!.url = sender.url;
    expect(await h.desktopInput(receipt, sender, source)).toMatchObject({ ok: true });
    expect(h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/input/ack')).toHaveLength(1);
  });
  it('binds an exact input project before publishing tool evidence and retains the batch on rejection', async () => {
    const h = await worker([]);
    const conversationId = 'cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa';
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${conversationId}` });
    const sender = { tab: { id: 7 }, documentId: 'project-document', frameId: 0, url: h.tabs[0]!.url };
    const source = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    const message = { conversationId, projectInput: { id: firstId, owner: '7:project-document:1' }, entries: [{ conversationId, event: { kind: 'tool_evidence', time: Date.now(), calls: [{ requestId: 'exact-request', tool: 'read' }] } }] };
    const original = h.fetch.getMockImplementation()!;
    let accepted = false;
    h.fetch.mockImplementation(async (url, init) => new URL(url).pathname === '/input/bind'
      ? { ok: true, status: 200, json: async () => ({ ok: accepted }) } : original(url, init));
    expect((await h.events(message, sender, source)).ok).toBe(false);
    expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/events')).toBe(false);
    accepted = true;
    expect((await h.events(message, sender, source)).projectBound).toBe(firstId);
    const routes = h.fetch.mock.calls.map(([url]) => new URL(url).pathname);
    expect(routes.indexOf('/events')).toBeGreaterThan(routes.lastIndexOf('/input/bind'));
    h.fetch.mockClear();
    expect((await h.events({ ...message, projectInput: { id: firstId, owner: '7:another-document:1' } }, sender, source)).ok).toBe(false);
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it('binds the reserved opening before route promotion releases provisional history', async () => {
    const h = await worker([]);
    const conversationId = 'dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb';
    const tab = { id: 7, url: `https://chatgpt.com/?cos-input=${firstId}` }; h.tabs.push(tab);
    const sender = { tab: { id: 7 }, documentId: 'opening-document', frameId: 0, url: tab.url };
    const source = await h.authorizeDocument(sender, { navigationEpoch: 0 });
    const event = { kind: 'model_selection', model: 'gpt-5.6-sol', time: Date.now() };
    await h.events({ entries: [{ event }] }, sender, source);
    expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/events')).toBe(false);
    tab.url = `https://chatgpt.com/c/${conversationId}`;
    const message = { conversationId, projectInput: { id: firstId, owner: '7:opening-document:0' } };
    const original = h.fetch.getMockImplementation()!;
    let accepted = false;
    h.fetch.mockImplementation(async (url, init) => new URL(url).pathname === '/input/bind'
      ? { ok: true, status: 200, json: async () => ({ ok: accepted }) } : original(url, init));

    expect((await h.bind(message, sender, source)).ok).toBe(false);
    expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/events')).toBe(false);
    accepted = true;
    expect(await h.bind(message, sender, source)).toMatchObject({ ok: true, projectBound: firstId });
    const routes = h.fetch.mock.calls.map(([url]) => new URL(url).pathname);
    expect(routes.indexOf('/events')).toBeGreaterThan(routes.lastIndexOf('/input/bind'));
    const histories = h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/events');
    expect(histories).toHaveLength(1);
    expect(JSON.parse(String(histories[0]![1]?.body))).toMatchObject({ conversationId, events: [event] });
    expect(h.create).not.toHaveBeenCalled(); expect(h.sendMessage).not.toHaveBeenCalled();
  });
  it('binds an exact fresh opening before publishing its first request correlation', async () => {
    const h = await worker([]);
    const conversationId = 'dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb';
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${conversationId}` });
    const sender = { tab: { id: 7 }, documentId: 'opening-document', frameId: 0, url: h.tabs[0]!.url };
    const source = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    // The accepted Send owned epoch 0; same-document SPA promotion registered epoch 1.
    // The app still validates the exact full owner, while the worker proves the live document.
    const message = { conversationId, projectInput: { id: firstId, owner: '7:opening-document:0' },
      calls: [{ requestId: 'first-opening-request', tool: 'read' }] };
    const original = h.fetch.getMockImplementation()!;
    let accepted = false;
    h.fetch.mockImplementation(async (url, init) => new URL(url).pathname === '/input/bind'
      ? { ok: true, status: 200, json: async () => ({ ok: accepted }) } : original(url, init));

    expect((await h.correlate(message, sender, source)).ok).toBe(false);
    expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/correlations')).toBe(false);
    accepted = true;
    expect((await h.correlate(message, sender, source)).data).toMatchObject({ projectBound: firstId });
    const routes = h.fetch.mock.calls.map(([url]) => new URL(url).pathname);
    expect(routes.indexOf('/correlations')).toBeGreaterThan(routes.lastIndexOf('/input/bind'));
  });
  it.each(['wrong-owner', 'new-document', 'new-route'] as const)('does not publish an opening binding or correlation after %s takes ownership', async reason => {
    const h = await worker([]);
    const conversationId = 'eeeeeeee-ffff-4aaa-8bbb-cccccccccccc';
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${conversationId}` });
    const sender = { tab: { id: 7 }, documentId: 'opening-document', frameId: 0, url: h.tabs[0]!.url };
    const source = await h.authorizeDocument(sender, { navigationEpoch: 2 });
    const message = { conversationId, projectInput: { id: firstId,
      owner: reason === 'wrong-owner' ? '7:other-document:1' : '7:opening-document:1' },
      calls: [{ requestId: 'stale-opening-request', tool: 'read' }] };
    const original = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url, init) => {
      if (new URL(url).pathname !== '/input/bind') return original(url, init);
      if (reason === 'new-document') await h.authorizeDocument({ ...sender, documentId: 'replacement-document' }, { navigationEpoch: 2 });
      if (reason === 'new-route') h.tabs[0]!.url = `https://chatgpt.com/c/${secondId}`;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });

    expect((await h.correlate(message, sender, source)).ok).toBe(false);
    expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/correlations')).toBe(false);
    h.tabs[0]!.url = sender.url;
    await h.authorizeDocument(sender, { navigationEpoch: 2 });
    expect((await h.bind(message, sender, source)).ok).toBe(false);
    expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/events')).toBe(false);
  });
  it('acknowledges preferences without replaying a change over a newer popup value', async () => {
    const h = await worker([]);
    const request = { nonce: firstId, expiresAt: Date.now() + 60000, patch: { overwrite: false, durations: true } };
    await h.applyRequestedBrowserPreferences(request);
    expect(h.localSaved).toMatchObject({ renderStreamEnabled: false, showStreamTimes: true });
    h.localSaved.renderStreamEnabled = true;
    await h.applyRequestedBrowserPreferences(request);
    expect(h.local.set).toHaveBeenCalledTimes(1);
    expect(h.localSaved.renderStreamEnabled).toBe(true);
    const receipts = h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/browser/preferences').map(([, init]) => JSON.parse(String(init?.body)));
    expect(receipts).toEqual([expect.objectContaining({ nonce: firstId, values: { overwrite: false, durations: true } }), expect.objectContaining({ nonce: firstId, values: { overwrite: false, durations: true } })]);
    await h.applyRequestedBrowserPreferences({ nonce: secondId, expiresAt: Date.now() + 60000, patch: {} });
    expect(JSON.parse(String(h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/browser/preferences').at(-1)?.[1]?.body)).values).toEqual({ overwrite: true, durations: true });
  });
  it('does not replay a preference write interrupted after its durable reservation', async () => {
    const h = await worker([]);
    h.saved.browserPreferenceReceipt = { nonce: firstId, values: null, error: 'Write was interrupted' };
    await h.applyRequestedBrowserPreferences({ nonce: firstId, expiresAt: Date.now() + 60000, patch: { durations: true } });
    expect(h.local.set).not.toHaveBeenCalled();
    expect(JSON.parse(String(h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/browser/preferences').at(-1)?.[1]?.body))).toMatchObject({ values: null, error: 'Write was interrupted' });
  });
  it('accepts only a requested document observation and keeps the helper open', async () => {
    const h = await worker([]);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/?cos-model-catalog=${firstId}` });
    const sender = { tab: { id: 7 }, documentId: 'catalog-document', frameId: 0, url: h.tabs[0]!.url };
    const source = await h.authorizeDocument(sender, { navigationEpoch: 1 });
    expect(source.ok).toBe(true);
    const message = { nonce: firstId, models: null, close: true };
    expect((await h.catalog(message, sender, source)).ok).toBe(false);
    h.sendMessage.mockImplementation(async (_id: number, request: any) => {
      if (request.type === 'clf-model-catalog-state') return { ok: true, ready: true };
      expect((await h.catalog(message, sender, source)).ok).toBe(true);
      return { ok: true };
    });
    await h.inspectModels({ nonce: firstId, expiresAt: Date.now() + 60000 }, true);
    expect(h.remove).not.toHaveBeenCalled();
    h.remove.mockClear();
    h.tabs[0]!.url = 'https://chatgpt.com/c/some-user-chat';
    expect((await h.catalog(message, sender, source)).ok).toBe(false);
    expect(h.remove).not.toHaveBeenCalled();
    h.tabs[0]!.url = `https://chatgpt.com/?cos-model-catalog=${firstId}`;
    await h.authorizeDocument({ ...sender, documentId: 'replacement-document' }, { navigationEpoch: 1 });
    expect((await h.catalog(message, sender, source)).ok).toBe(false);
    expect(h.remove).not.toHaveBeenCalled();
  });
  it('reserves initial catalog opening before Chrome acts and never retries an ambiguous failure', async () => {
    const h = await worker([]);
    const request = { nonce: firstId, expiresAt: Date.now() + 120000, allowOpen: true };
    h.windows.create.mockImplementation(async () => {
      expect(h.saved.modelCatalogOwner).toEqual({ nonce: firstId, opening: true });
      throw new Error('Chrome may already have created the window');
    });
    await h.inspectModels(request, true);
    await h.inspectModels(request, true);
    expect(h.windows.create).toHaveBeenCalledTimes(1);
    expect(h.saved.modelCatalogOwner).toEqual({ nonce: firstId, opening: true });
  });
  it('opens one owned blank catalog tab without blocking maintenance on DOM inspection', async () => {
    const request = { nonce: firstId, expiresAt: Date.now() + 120000 };
    const h = await worker([], request);
    await h.maintain();
    await vi.waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
    expect(h.tabs[0]!.pendingUrl).toBe(`https://chatgpt.com/?cos-model-catalog=${firstId}`);
    let finish!: () => void;
    h.sendMessage.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true, ready: true }); }));
    await h.maintain();
    await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalled());
    await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    finish();
  });
  it('reuses its own minimized window and never minimizes a user window', async () => {
    const h = await worker([]);
    h.tabs.push({ id: 90, windowId: 3, url: 'https://chatgpt.com/c/user-chat' });
    await Promise.all([h.createChatTab('https://chatgpt.com/?first', true), h.createChatTab('https://chatgpt.com/?second', true)]);
    expect(h.windows.create).toHaveBeenCalledTimes(1);
    expect(h.windows.create).toHaveBeenCalledWith(expect.objectContaining({ width: 800, height: 600, focused: false }));
    expect(h.create.mock.calls.every(([args]) => args.windowId === 80)).toBe(true);
    expect(h.windows.update).toHaveBeenCalledExactlyOnceWith(80, { state: 'minimized', focused: false });
    h.create.mockRejectedValueOnce(new Error('tab failed'));
    await expect(h.createChatTab('https://chatgpt.com/?third', true)).rejects.toThrow('tab failed');
    expect(h.windows.create).toHaveBeenCalledTimes(1);
    h.windows.get.mockRejectedValueOnce(new Error('window closed'));
    await h.createChatTab('https://chatgpt.com/?fourth', true);
    expect(h.windows.create).toHaveBeenCalledTimes(2);
  });
  it('coalesces simultaneous passes while Chrome has not returned the first created tab', async () => {
    const h = await worker([{ id: firstId, conversationId: null }, { id: secondId, conversationId: null }]);
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const normalCreate = h.create.getMockImplementation()!;
    h.create.mockImplementationOnce(async (args) => { entered(); await held; return normalCreate(args); });
    const one = h.maintain();
    await reached;
    const two = h.maintain();
    expect(two).toBe(one);
    expect(h.create).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([one, two]);
    expect(h.create).toHaveBeenCalledTimes(2);
    expect(h.tabs.map(tab => new URL(tab.pendingUrl!).searchParams.get('cos-input'))).toEqual([firstId, secondId]);
    await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(2);
    expect(h.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('releases a failed flight without granting another opening after ambiguous Chrome failure', async () => {
    const h = await worker([{ id: firstId, conversationId: null }]);
    h.tabs.push({ id: 50, url: `https://chatgpt.com/?other=cos-input=${firstId}` });
    h.create.mockRejectedValueOnce(new Error('Chrome temporarily refused tab creation'));
    await expect(h.maintain()).rejects.toThrow('temporarily refused');
    await h.maintain();
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.tabs).toHaveLength(1);
  });
});

describe('Stop owns one exact existing or newly opened browser document', () => {
  const command = () => ({ id: '1122334455667700', conversationId: firstId, turnId: 'exact-turn', expiresAt: Date.now() + 120000 });
  it('opens once and delivers after the elected new page registers', async () => {
    const h = await worker([]) as any;
    const request = command();
    await Promise.all([h.offerStopTurns([request]), h.offerStopTurns([request])]);
    expect(h.create).toHaveBeenCalledExactlyOnceWith({ url: `https://chatgpt.com/c/${firstId}`, active: true });
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(h.localSaved.stopOpenings[request.id]).toMatchObject({ tab: 1, turnId: 'exact-turn', conversationId: firstId });
    h.tabs[0].url = h.tabs[0].pendingUrl; delete h.tabs[0].pendingUrl;
    const source = await h.authorizeDocument({ tab: { id: 1 }, documentId: 'opened-stop', frameId: 0, url: h.tabs[0].url }, { navigationEpoch: 1 });
    await h.noteTabConversation(source, firstId);
    await h.offerStopTurns([request]);
    expect(h.sendMessage).toHaveBeenCalledWith(1, { type: 'clf-stop-turn', id: request.id, conversationId: firstId, turnId: request.turnId }, { documentId: 'opened-stop' });
    expect(h.create).toHaveBeenCalledTimes(1);
  });
  it.each(['loading', 'unregistered'])('elects an existing %s exact tab instead of opening another', async mode => {
    const h = await worker([]) as any;
    h.tabs.push({ id: 7, [mode === 'loading' ? 'pendingUrl' : 'url']: `https://chatgpt.com/c/${firstId}` });
    const request = command();
    await h.offerStopTurns([request]); await h.offerStopTurns([request]);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(h.localSaved.stopOpenings[request.id].tab).toBe(7);
  });
  it.each(['closed', 'navigated', 'lost-create-reply'])('retains spent opening custody across suspension after %s', async mode => {
    const h = await worker([]) as any;
    const request = command();
    if (mode === 'lost-create-reply') h.create.mockRejectedValueOnce(new Error('ambiguous creation'));
    await h.offerStopTurns([request]);
    expect(h.create).toHaveBeenCalledTimes(1);
    const restarted = await worker([], undefined, JSON.parse(JSON.stringify(h.localSaved))) as any;
    if (mode === 'navigated') restarted.tabs.push({ id: 1, url: `https://chatgpt.com/c/${secondId}` });
    await restarted.offerStopTurns([request]);
    expect(restarted.create).not.toHaveBeenCalled();
    expect(restarted.sendMessage).not.toHaveBeenCalled();
  });
  it('does not treat query failure or an expired command as permission to open', async () => {
    const h = await worker([]) as any;
    h.query.mockRejectedValueOnce(new Error('Chrome unavailable'));
    await h.offerStopTurns([command()]);
    expect(h.create).not.toHaveBeenCalled();
    await h.offerStopTurns([{ ...command(), expiresAt: Date.now() - 1 }]);
    expect(h.create).not.toHaveBeenCalled();
  });
  it('requires durable opening custody before creating a tab', async () => {
    const h = await worker([]) as any;
    h.local.set.mockRejectedValueOnce(new Error('disk failure'));
    await h.offerStopTurns([command()]);
    expect(h.create).not.toHaveBeenCalled();
  });
  it('targets only the registered conversation document, never opens a tab, and ignores navigation', async () => {
    const h = await worker([]) as any;
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${firstId}` });
    h.tabs.push({ id: 8, url: `https://chatgpt.com/c/${secondId}` });
    const source = await h.authorizeDocument({ tab: { id: 7 }, documentId: 'stop-document', frameId: 0, url: h.tabs[0].url }, { navigationEpoch: 1 });
    await h.noteTabConversation(source, firstId);
    const command = { id: '1122334455667788', conversationId: firstId, turnId: 'exact-turn' };
    h.offerStopTurns([command]);
    await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledWith(7, { type: 'clf-stop-turn', ...command }, { documentId: 'stop-document' }));
    expect(h.create).not.toHaveBeenCalled();
    h.sendMessage.mockClear(); h.tabs[0].url = `https://chatgpt.com/c/${secondId}`;
    h.offerStopTurns([{ ...command, id: '1122334455667799' }]);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });
  it('retains exact turn identity in the existing ACK journal across restart', async () => {
    const h = await worker([]) as any;
    h.fetch.mockImplementation(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    await h.ackCommand('1122334455667788', 'sent', null, firstId, null, 'stop-document', null, 'exact-turn');
    expect(h.localSaved.commandAckOutbox[0]).toMatchObject({ turnId: 'exact-turn', conversationId: firstId });
    const restarted = await worker([], undefined, JSON.parse(JSON.stringify(h.localSaved)));
    await restarted.drainCommandAcks();
    const ack = restarted.fetch.mock.calls.find(([url]) => new URL(url).pathname === '/commands/ack');
    expect(JSON.parse(String(ack?.[1]?.body))).toMatchObject({ turnId: 'exact-turn', conversationId: firstId, client: 'stop-document' });
    expect(restarted.sendMessage).not.toHaveBeenCalled();
  });
});

it('releases departed-chat ownership so input claims and model discovery cannot deadlock each other', async () => {
  const inputs: Array<{ id: string; conversationId: string | null }> = [];
  const h = await worker(inputs, { nonce: firstId, expiresAt: Date.now() + 60000 });
  const tab = { id: 7, url: `https://chatgpt.com/c/${secondId}` }; h.tabs.push(tab);
  const sender = { tab: { id: 7 }, documentId: 'reused-document', frameId: 0 };
  const source = await h.authorizeDocument(sender, { navigationEpoch: 1 });
  await h.noteTabConversation(source, secondId);
  // Chrome reports A's departure as New Chat prepares B in the elected tab.
  tab.url = `https://chatgpt.com/?cos-input=${firstId}#cos-input=${firstId}`;
  inputs.push({ id: firstId, conversationId: null });
  let claimed = false, catalogObserved = false;
  h.sendMessage.mockImplementation(async (id, message) => {
    if (message.type === 'clf-model-catalog-state') return { ok: true, ready: true };
    if (message.type === 'clf-model-catalog') {
      await h.serializeTab(id, async () => {
        const current = await h.authorizeDocument(sender, { navigationEpoch: 1 });
        const result = await h.catalog({ nonce: firstId, models: [{ id: 'observed-model', label: 'Observed model', efforts: ['high'] }] }, sender, current);
        catalogObserved = result.ok;
      });
    }
    if (message.type === 'clf-desktop-input') {
      // Real desktop_input IPC uses the same serializeTab queue as releaseTab.
      await h.serializeTab(id, async () => {
        const current = await h.authorizeDocument(sender, { navigationEpoch: 1 });
        const result = await h.desktopInput({ id: firstId, conversationId: null, requiresAuthorization: true }, sender, current);
        claimed = result.ok;
      });
    }
    return { ok: true };
  });
  let released = false;
  const departure = h.serializeTab(7, () => h.releaseTab(7, secondId, sender.documentId, 1))
    .then(() => { released = true; });
  // A bounded observation exposes the circular wait in the old implementation.
  await vi.waitFor(() => { expect(released).toBe(true); expect(claimed).toBe(true); expect(catalogObserved).toBe(true); });
  await departure; await h.maintain();
  expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/closed')).toBe(true);
  expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/input/claim')).toBe(true);
  expect(h.fetch.mock.calls.some(([url]) => new URL(url).pathname === '/models')).toBe(true);
  expect(h.localSaved.inputOpenings).toMatchObject({ [firstId]: { tab: 7, stage: 'ready' } });
  expect(h.create).not.toHaveBeenCalled();
});

it.each(['declined', 'unreachable'] as const)('retries a %s desktop input offer before the 30-second alarm', async mode => {
  vi.useFakeTimers();
  try {
    const inputs = [{ id: firstId, conversationId: secondId }];
    const h = await worker(inputs);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    let attempts = 0;
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type !== 'clf-desktop-input') return { ok: true, ready: true };
      attempts += 1;
      if (attempts === 1) {
        if (mode === 'unreachable') throw new Error('Receiving end does not exist');
        return { ok: false };
      }
      inputs.length = 0;
      return { ok: true };
    });

    await h.maintain();
    expect(attempts).toBe(1);

    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(attempts).toBe(2), { timeout: 5000 });
    expect(h.create).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('cancels a pending fast retry before it fires once the input is retired', async () => {
  vi.useFakeTimers();
  try {
    // Positive control: keeping the input active after a declined offer triggers a fast retry at 1500 ms.
    const activeInputs = [{ id: firstId, conversationId: secondId }];
    const active = await worker(activeInputs);
    active.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    let activeOffers = 0;
    active.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type !== 'clf-desktop-input') return { ok: true, ready: true };
      activeOffers += 1;
      if (activeOffers >= 2) activeInputs.length = 0;
      return { ok: activeOffers >= 2 };
    });
    await active.maintain();
    expect(activeOffers).toBe(1);
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(activeOffers).toBe(2), { timeout: 5000 });

    // Retirement scenario: declining schedules a fast retry, then retiring removes it before firing.
    const inputs = [{ id: firstId, conversationId: secondId }];
    const h = await worker(inputs);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    let retiredOffers = 0;
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-desktop-input') { retiredOffers += 1; return { ok: false }; }
      return { ok: true, ready: true };
    });

    await h.maintain();
    expect(retiredOffers).toBe(1);
    inputs.length = 0;
    await h.maintain();

    const statusCallsBeforeAdvance = h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/status').length;
    await vi.advanceTimersByTimeAsync(5_000);
    const statusCallsAfterAdvance = h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/status').length;
    expect(statusCallsAfterAdvance).toBe(statusCallsBeforeAdvance);
    expect(retiredOffers).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it('cancels a pending fast retry when the elected tab closes mid-backoff', async () => {
  vi.useFakeTimers();
  try {
    const inputs = [{ id: firstId, conversationId: secondId }];
    const h = await worker(inputs);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    let offers = 0;
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-desktop-input') { offers += 1; return { ok: false }; }
      return { ok: true, ready: true };
    });

    await h.maintain();
    expect(offers).toBe(1);

    h.tabs.splice(0, 1);
    await h.maintain();

    const statusCallsBeforeAdvance = h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/status').length;
    await vi.advanceTimersByTimeAsync(5_000);
    const statusCallsAfterAdvance = h.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/status').length;
    expect(statusCallsAfterAdvance).toBe(statusCallsBeforeAdvance);
    expect(offers).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['accepted', 'rejected'] as const)('does not let an obsolete %s offer clear a replacement tab retry', async outcome => {
  vi.useFakeTimers();
  try {
    const inputs = [{ id: firstId, conversationId: secondId }];
    const h = await worker(inputs);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    let resolveStale!: (value: { ok: boolean }) => void;
    let rejectStale!: (reason?: unknown) => void;
    const staleOffer = new Promise<{ ok: boolean }>((resolve, reject) => {
      resolveStale = resolve;
      rejectStale = reject;
    });
    let tab8Attempts = 0;
    h.sendMessage.mockImplementation(async (tabId, message) => {
      if (message.type !== 'clf-desktop-input') return { ok: true, ready: true };
      if (tabId === 7) return staleOffer;
      tab8Attempts += 1;
      if (tab8Attempts === 1) return { ok: false };
      inputs.length = 0;
      return { ok: true };
    });

    await h.maintain();
    // Tab 7 closes while its offer is still in flight; tab 8 takes over the election and declines.
    h.tabs.splice(0, 1, { id: 8, url: `https://chatgpt.com/c/${secondId}` });
    await h.maintain();
    expect(tab8Attempts).toBe(1);

    if (outcome === 'accepted') resolveStale({ ok: true });
    else rejectStale(new Error('stale tab gone'));
    await Promise.resolve();
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(tab8Attempts).toBe(2), { timeout: 5000 });
  } finally {
    vi.useRealTimers();
  }
});

it('resets fast desktop input retry budget when unpair disconnects and reconnects', async () => {
  vi.useFakeTimers();
  try {
    const inputs = [{ id: firstId, conversationId: secondId }];
    const h = await worker(inputs);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    h.fetch.mockImplementation(async request => {
      const path = new URL(request).pathname;
      if (path === '/hello') return { ok: true, status: 200, json: async () => ({ app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true }) };
      if (path === '/pair') return { ok: true, status: 200, json: async () => ({ ok: true, token: 'reconnected-token' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, inputs: [...inputs], inputOpeningIds: inputs.map(row => row.id), background: true }) };
    });
    let offers = 0;
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-desktop-input') { offers += 1; return { ok: false }; }
      return { ok: true, ready: true };
    });

    await h.maintain();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(offers).toBe(5);

    await h.unpair();
    await h.pair();
    await h.maintain();
    expect(offers).toBe(6);

    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(offers).toBe(7), { timeout: 5000 });
  } finally {
    vi.useRealTimers();
  }
});

it('clears fast retries scheduled while unpair awaits browserController.revoke()', async () => {
  vi.useFakeTimers();
  try {
    const inputs = [{ id: firstId, conversationId: secondId }];
    let revokeStarted = false;
    let releaseRevoke!: () => void;
    const revokePending = new Promise<void>(resolve => { releaseRevoke = resolve; });
    const h = await worker(inputs, undefined, {}, {}, new Set(), {
      revoke: async () => { revokeStarted = true; await revokePending; }
    });
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    h.fetch.mockImplementation(async request => {
      const path = new URL(request).pathname;
      if (path === '/hello') return { ok: true, status: 200, json: async () => ({ app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true }) };
      if (path === '/pair') return { ok: true, status: 200, json: async () => ({ ok: true, token: 'reconnected-token' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, inputs: [...inputs], inputOpeningIds: inputs.map(row => row.id), background: true }) };
    });
    let offers = 0;
    let resolveInFlightOffer!: (value: { ok: boolean }) => void;
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type !== 'clf-desktop-input') return { ok: true, ready: true };
      offers += 1;
      if (offers === 5) return new Promise<{ ok: boolean }>(resolve => { resolveInFlightOffer = resolve; });
      return { ok: false };
    });

    await h.maintain();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(offers).toBe(5);

    const unpairing = h.unpair();
    await vi.waitFor(() => expect(revokeStarted).toBe(true), { timeout: 5000 });

    // Offer 5 settles as declined while revoke() is awaiting, attempting to latch exhausted retries.
    resolveInFlightOffer({ ok: false });
    await Promise.resolve();
    await Promise.resolve();

    releaseRevoke();
    await unpairing;

    await h.pair();
    await h.maintain();
    expect(offers).toBe(6);

    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(offers).toBe(7), { timeout: 5000 });
  } finally {
    vi.useRealTimers();
  }
});

it('clears pending fast retries when latchAppDisconnect or reloadForExtensionUpdate runs mid-backoff', async () => {
  vi.useFakeTimers();
  try {
    // App-initiated disconnect via /status { disconnected: true } clears mid-backoff retry and resets budget on reconnect.
    const disconnectInputs = [{ id: firstId, conversationId: secondId }];
    const d = await worker(disconnectInputs);
    d.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    let appDisconnected = false;
    let disconnectOffers = 0;
    d.fetch.mockImplementation(async request => {
      const path = new URL(request).pathname;
      if (path === '/hello') return { ok: true, status: 200, json: async () => ({ app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true }) };
      if (path === '/pair') return { ok: true, status: 200, json: async () => ({ ok: true, token: 'reconnected-token' }) };
      if (appDisconnected) return { ok: false, status: 401, json: async () => ({ error: 'browser_disconnected' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, inputs: [...disconnectInputs], inputOpeningIds: disconnectInputs.map(row => row.id), background: true }) };
    });
    d.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-desktop-input') { disconnectOffers += 1; return { ok: false }; }
      return { ok: true, ready: true };
    });

    await d.maintain();
    expect(disconnectOffers).toBe(1);
    appDisconnected = true;
    await d.maintain();
    const statusAfterDisconnect = d.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/status').length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(d.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/status').length).toBe(statusAfterDisconnect);
    appDisconnected = false;
    await d.pair();
    await d.maintain();
    expect(disconnectOffers).toBe(2);
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(disconnectOffers).toBe(3), { timeout: 5000 });

    // Extension auto-reload resumes a retry whose timer expired while /extension/update was pending and held, and clears retries once committed.
    const reloadInputs = [{ id: firstId, conversationId: secondId }];
    const r = await worker(reloadInputs);
    r.setWorkerStamp('aaaaaaaaaaaa');
    r.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    let updateCommit = false;
    let updateRequested = false;
    let resolvePendingUpdate: ((value: any) => void) | null = null;
    r.fetch.mockImplementation(async request => {
      const path = new URL(request).pathname;
      if (path === '/hello') return { ok: true, status: 200, json: async () => ({ app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true }) };
      if (path === '/extension/update') {
        if (!updateCommit) {
          updateRequested = true;
          return {
            ok: true, status: 200,
            json: async () => new Promise(resolve => { resolvePendingUpdate = resolve; })
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, build: 'bbbbbbbbbbbb', ready: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, inputs: [...reloadInputs], inputOpeningIds: reloadInputs.map(row => row.id), background: true }) };
    });
    let reloadOffers = 0;
    r.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-desktop-input') { reloadOffers += 1; return { ok: false }; }
      if (message.type === 'clf-recorder-ping') return { ok: true, busy: false };
      return { ok: true, ready: true };
    });

    await r.maintain();
    expect(reloadOffers).toBe(1);

    const heldUpdate = r.reloadForExtensionUpdate({ build: 'bbbbbbbbbbbb', busy: false }, new Set(), new Set(), new Set());
    await vi.waitFor(() => expect(updateRequested && resolvePendingUpdate !== null).toBe(true), { timeout: 5000 });
    // Advance past the 1000 ms retry timer deadline while /extension/update is still in flight.
    await vi.advanceTimersByTimeAsync(1500);
    expect(reloadOffers).toBe(1);

    resolvePendingUpdate!({ ok: true, hold: 'app-busy' });
    await heldUpdate;
    expect(r.runtimeReload).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(reloadOffers).toBe(2), { timeout: 5000 });

    updateCommit = true;
    await r.reloadForExtensionUpdate({ build: 'bbbbbbbbbbbb', busy: false }, new Set(), new Set(), new Set());
    expect(r.runtimeReload).toHaveBeenCalledTimes(1);
    const statusBeforeAdvance = r.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/status').length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(r.fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/status').length).toBe(statusBeforeAdvance);

    // Delayed offer reply that declines while /extension/update is pending still retries once the update holds.
    const delayedInputs = [{ id: firstId, conversationId: secondId }];
    const p = await worker(delayedInputs);
    p.setWorkerStamp('aaaaaaaaaaaa');
    p.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    let pendingUpdateRequested = false;
    let resolveDelayedUpdate: ((value: any) => void) | null = null;
    p.fetch.mockImplementation(async request => {
      const path = new URL(request).pathname;
      if (path === '/hello') return { ok: true, status: 200, json: async () => ({ app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true }) };
      if (path === '/extension/update') {
        pendingUpdateRequested = true;
        return {
          ok: true, status: 200,
          json: async () => new Promise(resolve => { resolveDelayedUpdate = resolve; })
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, inputs: [...delayedInputs], inputOpeningIds: delayedInputs.map(row => row.id), background: true }) };
    });
    let delayedOffers = 0;
    let resolveFirstOffer: ((value: { ok: boolean }) => void) | null = null;
    p.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-desktop-input') {
        delayedOffers += 1;
        if (delayedOffers === 1) return new Promise<{ ok: boolean }>(resolve => { resolveFirstOffer = resolve; });
        return { ok: false };
      }
      if (message.type === 'clf-recorder-ping') return { ok: true, busy: false };
      return { ok: true, ready: true };
    });

    await p.maintain();
    await vi.waitFor(() => expect(resolveFirstOffer !== null).toBe(true), { timeout: 5000 });
    const delayedHoldUpdate = p.reloadForExtensionUpdate({ build: 'bbbbbbbbbbbb', busy: false }, new Set(), new Set(), new Set());
    await vi.waitFor(() => expect(pendingUpdateRequested && resolveDelayedUpdate !== null).toBe(true), { timeout: 5000 });

    resolveFirstOffer!({ ok: false });
    await Promise.resolve();
    await Promise.resolve();

    resolveDelayedUpdate!({ ok: true, hold: 'app-busy' });
    await delayedHoldUpdate;
    expect(p.runtimeReload).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(delayedOffers).toBe(2), { timeout: 5000 });
  } finally {
    vi.useRealTimers();
  }
});

it('bounds fast desktop input offer retries and clears pending retries once retired', async () => {
  vi.useFakeTimers();
  const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const inputs = [{ id: firstId, conversationId: secondId }];
    const h = await worker(inputs);
    h.tabs.push({ id: 7, url: `https://chatgpt.com/c/${secondId}` });
    h.fetch.mockImplementation(async request => ({
      ok: true, status: 200,
      json: async () => new URL(request).pathname === '/hello'
        ? { app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, compatible: true, paired: true }
        : { ok: true, inputs: [...inputs], inputOpeningIds: inputs.map(row => row.id), background: true }
    }));
    let offers = 0;
    h.sendMessage.mockImplementation(async (_id, message) => {
      if (message.type === 'clf-desktop-input') { offers += 1; return { ok: false }; }
      return { ok: true, ready: true };
    });

    await h.maintain();
    expect(offers).toBe(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(offers).toBe(5);

    // Further maintain + decline keeps retry exhaustion logged once rather than repeating per decline.
    await h.maintain();
    expect(offers).toBe(6);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(offers).toBe(6);
    expect(infoSpy.mock.calls.filter(([text]) => typeof text === 'string' && text.includes('fast retries exhausted'))).toHaveLength(1);

    // A fresh maintain clears retry state once the input is retired.
    inputs.length = 0;
    await h.maintain();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(offers).toBe(6);
  } finally {
    infoSpy.mockRestore();
    vi.useRealTimers();
  }
});
