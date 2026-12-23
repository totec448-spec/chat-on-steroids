import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const domSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const section = source.slice(source.indexOf('  let pluginRefreshBusy = false;'), source.indexOf('  function catalogPageReady('));
const askSection = source.slice(source.indexOf('  async function ask(message, current = null) {'), source.indexOf('  /**\n   * Whether a worker reply'));
const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const tools = [{ name: 'read', description: 'Read current.', inputSchema: { type: 'object' } }];
function workflow(options: { unchanged?: boolean; deny?: boolean; navigateDuringClaim?: boolean; navigateHrefDuringClaim?: boolean; refreshAvailable?: boolean; href?: string; observeOnly?: boolean; requestAppId?: string; manualRecreation?: boolean } = {}) {
  let refreshed = false;
  const click = vi.fn(() => { refreshed = true; });
  const href = options.href ?? `https://chatgpt.com/?cos-plugin-refresh=${id}#settings/Plugins/plugin_asdk_app_synthetic`;
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1,
    t: (_key: string, fallback: string) => fallback,
    location: { pathname: new URL(href).pathname, href },
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true,
      pluginRefreshView: () => ({ appId: 'asdk_app_synthetic', refresh: options.refreshAvailable === false ? null : { click }, tools: options.unchanged || refreshed ? tools : [{ ...tools[0], description: 'Old description.' }] }) }
  });
  const ask = vi.fn(async (message: { action: string }) => {
    if (message.action === 'claim' && options.navigateDuringClaim) context.epoch = 2;
    if (message.action === 'claim' && options.navigateHrefDuringClaim) context.location.href = `https://chatgpt.com/plugins/plugin_asdk_app_synthetic?cos-plugin-refresh=${id}`;
    return { data: { ok: !(message.action === 'claim' && options.deny) } };
  });
  context.ask = ask;
  vm.runInContext(`${section}\nwaitPageView = async (read, current) => current() ? read() : null; globalThis.run = refreshManagedPlugin;`, context);
  return { click, ask, run: () => (context.run as Function)({ id, appId: options.requestAppId ?? 'asdk_app_synthetic', connectorName: 'Chat On Steroids Core', tools, observeOnly: options.observeOnly, manualRecreation: options.manualRecreation }) };
}
it('claims before exactly one click and completes only a newly observed matching schema', async () => {
  const h = workflow();
  expect(await h.run()).toBe(true);
  expect(h.click).toHaveBeenCalledTimes(1);
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual(['claim', 'complete']);
  expect(h.ask.mock.invocationCallOrder[0]).toBeLessThan(h.click.mock.invocationCallOrder[0]!);
});
it.each([false, true])('manual recreation reports only a complete current replacement declaration (current=%s)', async unchanged => {
  const h = workflow({ unchanged, observeOnly: true, manualRecreation: true, requestAppId: 'asdk_app_previous',
    href: `https://chatgpt.com/settings/plugins-settings/plugin_asdk_app_synthetic?cos-plugin-refresh=${id}` });
  expect(await h.run()).toBe(unchanged);
  expect(h.click).not.toHaveBeenCalled();
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual([unchanged ? 'current' : 'fail']);
  if (unchanged) expect(h.ask.mock.calls[0]![0]).toMatchObject({ appId: 'asdk_app_synthetic', tools });
});
// Measured on Windows 2026-10-13 (2.1.36 release round). ChatGPT's plugin page does not show the
// tool list, so the new tools arriving after the click change no element on the page. The only
// change the wait could notice was the Refresh button turning active again, about 10 s later; when
// that came after 12 s, a refresh that had worked was recorded as failed (2 of 3 runs).
it('notices refreshed tools that arrive without any change on the page', async () => {
  const dom = new JSDOM('<html><body></body></html>');
  let clickedAt = 0;
  const click = vi.fn(() => { clickedAt = Date.now(); });
  const ask = vi.fn(async (_message: { action: string }) => ({ data: { ok: true } }));
  const context = vm.createContext({ URL, setTimeout, clearTimeout, setInterval, clearInterval, pageViewChecks: new Set(), MutationObserver: dom.window.MutationObserver,
    document: dom.window.document, alive: true, generating: false, epoch: 1, ask, t: (_key: string, fallback: string) => fallback,
    location: { pathname: '/', href: `https://chatgpt.com/?cos-plugin-refresh=${id}#settings/Plugins/plugin_asdk_app_synthetic` },
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true,
      // The page's data, not its elements: new tools 300 ms after the click.
      pluginRefreshView: () => ({ appId: 'asdk_app_synthetic', refresh: { click },
        tools: clickedAt && Date.now() - clickedAt >= 300 ? tools : [{ ...tools[0], description: 'Old description.' }] }) }
  });
  vm.runInContext(`${section}\nglobalThis.run = refreshManagedPlugin;`, context);
  const started = Date.now();
  expect(await (context.run as Function)({ id, appId: 'asdk_app_synthetic', connectorName: 'Chat On Steroids Core', tools })).toBe(true);
  expect(Date.now() - started).toBeLessThan(4000);
  expect(click).toHaveBeenCalledTimes(1);
  expect(ask.mock.calls.map(([message]) => message.action)).toEqual(['claim', 'complete']);
  dom.window.close();
}, 10_000);
it.each([false, true])('waits for readable tool schemas before claim (navigation=%s)', async navigate => {
  const dom = new JSDOM('<html><body></body></html>');
  let ready = false, refreshed = false;
  const click = vi.fn(() => { refreshed = true; });
  const ask = vi.fn(async () => ({ data: { ok: true } }));
  const context = vm.createContext({ URL, setTimeout, clearTimeout, setInterval, clearInterval, pageViewChecks: new Set(), MutationObserver: dom.window.MutationObserver,
    document: dom.window.document, alive: true, generating: false, epoch: 1, ask,
    location: { pathname: '/', href: `https://chatgpt.com/?cos-plugin-refresh=${id}#settings/Plugins/plugin_asdk_app_synthetic` },
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true,
      pluginRefreshView: () => ({ appId: 'asdk_app_synthetic', refresh: { click },
        tools: ready ? (refreshed ? tools : [{ ...tools[0], description: 'Old' }]) : null }) }
  });
  vm.runInContext(`${section}\nglobalThis.run = refreshManagedPlugin;`, context);
  const pending = (context.run as Function)({ id, appId: null, connectorName: 'Chat On Steroids Core', tools });
  expect(ask).not.toHaveBeenCalled(); expect(click).not.toHaveBeenCalled();
  ready = true;
  if (navigate) context.epoch = 2;
  dom.window.document.body.setAttribute('data-hydrated', 'true');
  expect(await pending).toBe(!navigate);
  expect(click).toHaveBeenCalledTimes(navigate ? 0 : 1);
  expect(context.pageViewChecks.size).toBe(0);
  expect(ask.mock.calls.length).toBe(navigate ? 0 : 2);
  dom.window.close();
});
it('keeps a loading settings index pending and restores custody after its installed button drops the marker', async () => {
  const replace = vi.fn(), ask = vi.fn();
  let buttons: Array<{ click: () => void }> | null = null;
  const location = { pathname: '/', href: `https://chatgpt.com/?cos-plugin-refresh=${id}#settings/Plugins`, replace };
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1, ask,
    location, history: { replaceState: replace },
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true, pluginInstalledButtons: () => buttons,
      pluginRefreshView: () => ({ appId: 'asdk_app_synthetic' }) }
  });
  vm.runInContext(`${section}\nwaitPageView = async (read, current) => current() ? read() : null; globalThis.run = refreshManagedPlugin;`, context);
  const run = () => (context.run as Function)({ id, appId: null, connectorName: 'Chat On Steroids Core', tools });
  expect(await run()).toBe(false);
  expect(ask).not.toHaveBeenCalled(); // no durable missing-plugin verdict while loading
  buttons = [{ click: () => { location.href = 'https://chatgpt.com/#settings/Plugins/plugin_asdk_app_synthetic'; } }];
  expect(await run()).toBe(true);
  expect(replace).toHaveBeenCalledExactlyOnceWith(undefined, '', `https://chatgpt.com/?cos-plugin-refresh=${id}#settings/Plugins/plugin_asdk_app_synthetic`);
  expect(ask).not.toHaveBeenCalled();
});
it('records an already current schema without clicking Refresh and invalidating old chats', async () => {
  const h = workflow({ unchanged: true });
  expect(await h.run()).toBe(true);
  expect(h.click).not.toHaveBeenCalled();
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual(['current']);
});
it('keeps a legacy known-absent row on its existing failure path', async () => {
  const ask = vi.fn(), assign = vi.fn();
  const href = `https://chatgpt.com/?cos-plugin-refresh=${id}#settings/Plugins`;
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1, ask,
    location: { pathname: '/', href, assign },
    t: (_key: string, fallback: string) => fallback,
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true, pluginInstalledButtons: () => [] } });
  vm.runInContext(`${section}\nwaitPageView = async (read, current) => current() ? read() : null; globalThis.run = refreshManagedPlugin;`, context);
  expect(await (context.run as Function)({ id, appId: null, surface: 'core', connectorName: 'Chat On Steroids Core', tools })).toBe(false);
  expect(ask.mock.calls.map(([message]) => message.action)).toEqual(['fail']);
  expect(assign).not.toHaveBeenCalled();
});
it('records an already current schema when the workspace exposes no Refresh control', async () => {
  const h = workflow({ unchanged: true, refreshAvailable: false });
  expect(await h.run()).toBe(true);
  expect(h.click).not.toHaveBeenCalled();
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual(['current']);
});
it.each([false, true])('observes declarations without authorizing Refresh (already current=%s)', async unchanged => {
  const h = workflow({ unchanged, observeOnly: true });
  expect(await h.run()).toBe(unchanged);
  expect(h.click).not.toHaveBeenCalled();
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual([unchanged ? 'current' : 'fail']);
});
it('stops automatic retry when a changed schema has no Refresh control', async () => {
  const h = workflow({ refreshAvailable: false });
  expect(await h.run()).toBe(true);
  expect(h.click).not.toHaveBeenCalled();
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual(['manual']);
  expect(h.ask.mock.calls[0]?.[0]).toMatchObject({
    appId: 'asdk_app_synthetic',
    connectorName: 'Chat On Steroids Core',
    tools: [{ name: 'read', description: 'Old description.' }]
  });
});
it('opens an enrolled exact App Id directly in marked settings without name discovery', async () => {
  const background = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  const code = background.slice(background.indexOf('let pluginRefreshFlight = null;'), background.indexOf('async function catalogProbe('));
  const create = vi.fn(async () => ({ id: 9 }));
  const context = vm.createContext({ URL, setTimeout, clearTimeout, CHATGPT_TAB_URLS: ['https://chatgpt.com/*'],
    call: async () => ({ ok: true, data: { requests: [{ id, appId: 'asdk_app_synthetic', surface: 'core' }] } }), createChatTab: create,
    chrome: { storage: { session: { get: async () => ({}), set: async () => {} } }, tabs: { query: async () => [] } }
  });
  vm.runInContext(`${code}\nglobalThis.run = inspectRequestedPluginRefresh;`, context);
  await (context.run as Function)([{ surface: 'core' }], true);
  expect(create).toHaveBeenCalledExactlyOnceWith(`https://chatgpt.com/settings/plugins-settings/plugin_asdk_app_synthetic?cos-plugin-refresh=${id}`, true);
});
it.each([{ deny: true }, { navigateDuringClaim: true }, { navigateHrefDuringClaim: true }])('never clicks or blames a moved page after denied claim or changed navigation: %j', async options => {
  const h = workflow(options);
  expect(await h.run()).toBe(false);
  expect(h.click).not.toHaveBeenCalled();
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual(options.deny ? ['claim', 'fail'] : ['claim']);
});
it.each(['unpinned', 'pinned', 'pinned-during-proof'])('reuses management tabs and respects pinning (%s)', async mode => {
  const background = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  const code = background.slice(background.indexOf('let pluginRefreshFlight = null;'), background.indexOf('async function catalogProbe('));
  let requests: object[] = [{ id }];
  const tabs = [{ id: 7, url: `https://chatgpt.com/?cos-plugin-refresh=${id}#settings/Plugins`, pinned: false }, { id: 8, url: 'https://chatgpt.com/c/user-conversation', pinned: false }];
  const create = vi.fn(async () => ({ id: 9 }));
  const remove = vi.fn();
  const sendMessage = vi.fn(async (): Promise<object> => ({ ok: true }));
  const context = vm.createContext({ URL, setTimeout, clearTimeout, CHATGPT_TAB_URLS: ['https://chatgpt.com/*'],
    call: async () => ({ ok: true, data: { requests } }), createChatTab: create,
    chrome: { storage: { session: { get: async () => ({}), set: async () => {} } }, tabs: { query: async () => tabs, get: async (id: number) => tabs.find(tab => tab.id === id), remove, sendMessage } }
  });
  vm.runInContext(`${code}\nglobalThis.run = inspectRequestedPluginRefresh;`, context);
  const run = () => (context.run as Function)([{ surface: 'core' }], true);
  await Promise.all([run(), run()]);
  expect(create).not.toHaveBeenCalled();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  requests = [{ id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff' }];
  sendMessage.mockRejectedValueOnce(new Error('old document unavailable'));
  await run();
  expect(create).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  requests = [];
  tabs[0]!.pinned = mode === 'pinned';
  sendMessage.mockImplementation(async () => {
    if (mode === 'pinned-during-proof') tabs[0]!.pinned = true;
    return { safe: true };
  });
  await run();
  if (mode === 'unpinned') expect(remove).toHaveBeenCalledExactlyOnceWith(7);
  else expect(remove).not.toHaveBeenCalled();
});

/**
 * A page this document owns, whose card it cannot read.
 *
 * Measured on 2026-09-11: ChatGPT had replaced the connector settings card, `pluginSnapshot()`
 * refused, and this path returned false without telling anyone. The app's durable row carried
 * no `error` after thirty hours — the one field that would have said what was wrong. Reporting
 * is not terminal (`failPluginRefresh` only records the reason; maintenance may reobserve), so
 * the cost of saying so is nothing and the cost of staying quiet was the whole investigation.
 */
it('reports why a page it owns produced no readable view, instead of returning in silence', async () => {
  const ask = vi.fn(async (_message: { action: string; error?: string }) => ({ data: { ok: true } }));
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1, ask, t: (_key: string, fallback: string) => fallback,
    location: { pathname: '/', href: `https://chatgpt.com/?cos-plugin-refresh=${id}#settings/Plugins/plugin_asdk_app_synthetic` },
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true, pluginRefreshView: () => null }
  });
  vm.runInContext(`${section}\nwaitPageView = async (read, current) => current() ? read() : null; globalThis.run = refreshManagedPlugin;`, context);
  expect(await (context.run as Function)({ id, appId: 'asdk_app_synthetic', connectorName: 'Chat On Steroids Core', tools })).toBe(false);
  expect(ask.mock.calls.map(([message]) => message.action)).toEqual(['fail']);
  expect(String(ask.mock.calls[0]?.[0].error)).toMatch(/card|settings/i);
});

// The newer shell redirects `/#settings/Plugins/plugin_<app>` to a real path and keeps our query.
// Measured 2026-09-26: unrecognised there, one request had accumulated five helper tabs.
const pathRouted = `https://chatgpt.com/settings/plugins-settings/plugin_asdk_app_synthetic?cos-plugin-refresh=${id}`;
function registrationGatedWorkflow(action: 'current' | 'manual' | 'claim' | 'fail' | 'complete') {
  let release!: (value: { ok: boolean }) => void, entered!: () => void, refreshed = false;
  const gate = new Promise<{ ok: boolean }>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  let registration = action === 'complete' ? Promise.resolve({ ok: true }) : gate;
  const click = vi.fn(() => { refreshed = true; });
  const sendToWorker = vi.fn(async (message: { action: string }) => {
    // Completion has its own registration await, after the legitimate owned claim/click.
    if (message.action === 'claim' && action === 'complete') registration = gate;
    return { data: { ok: true } };
  });
  const location = { pathname: '/settings/plugins-settings/plugin_asdk_app_synthetic', href: pathRouted };
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1, location, sendToWorker, observed: {},
    t: (_key: string, fallback: string) => fallback,
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true,
      pluginRefreshView: () => action === 'fail' ? null : { appId: 'asdk_app_synthetic',
        tools: action === 'current' || refreshed ? tools : [{ ...tools[0], description: 'Old description.' }],
        refresh: action === 'manual' ? null : { click } } } });
  Object.defineProperty(context, 'documentReady', {
    get() { if (registration === gate) entered(); return registration; },
    set(value) { registration = value; }
  });
  vm.runInContext(`${askSection}\n${section}\nwaitPageView = async (read, current) => current() ? read() : null; globalThis.run = refreshManagedPlugin;`, context);
  return { click, sendToWorker, location, waiting, release,
    run: () => (context.run as Function)({ id, appId: 'asdk_app_synthetic', connectorName: 'Chat On Steroids Core', tools }) as Promise<boolean> };
}
it.each(['current', 'manual', 'claim', 'fail', 'complete'] as const)(
  'keeps %s publication owned across the real document-registration await', async action => {
    for (const navigate of [false, true]) {
      const h = registrationGatedWorkflow(action);
      const pending = h.run();
      await h.waiting;
      if (navigate) {
        h.location.href = pathRouted.replace('/settings/plugins-settings/', '/plugins/');
        h.location.pathname = '/plugins/plugin_asdk_app_synthetic'; // Same epoch, App Id and request marker.
      }
      h.release({ ok: true });
      expect(await pending).toBe(!navigate && action !== 'fail');
      expect(h.sendToWorker.mock.calls.map(([message]) => message.action)).toEqual(navigate ? (action === 'complete' ? ['claim'] : []) :
        action === 'claim' || action === 'complete' ? ['claim', 'complete'] : [action]);
      expect(h.click).toHaveBeenCalledTimes(action === 'complete' || (!navigate && action === 'claim') ? 1 : 0);
    }
  }
);
const nativeFixtures: JSDOM[] = [];
afterEach(() => { for (const dom of nativeFixtures.splice(0)) dom.window.close(); });
function nativeInstalledWorkflow(appId: string | null = null, observeOnly = true, realWait = false, manualRecreation = false) {
  const listed = `https://chatgpt.com/settings/plugins-settings?cos-plugin-refresh=${id}`;
  const dom = new JSDOM('<main><a href="/settings/plugins-settings/plugin_asdk_app_synthetic"><span>Chat On Steroids Core</span></a></main>', { runScripts: 'outside-only', url: listed });
  nativeFixtures.push(dom);
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{}]; } });
  dom.window.eval(domSource);
  const link = dom.window.document.querySelector('a')!;
  const click = vi.spyOn(link, 'click').mockImplementation(() => {});
  const api = (dom.window as any).CLF_DOM;
  if (appId) {
    api.setConnectorApps({ core: [{ appId, name: 'Chat On Steroids Core' },
      { appId: 'asdk_app_other', name: 'Other proven Core' }], desktop: [], plugins: [] });
    link.insertAdjacentHTML('afterend', '<a href="/settings/plugins-settings/plugin_asdk_app_other"><span>Other proven Core</span></a>');
  }
  const installed = vi.fn(api.pluginInstalledButtons), view = vi.fn(() => null);
  const assign = vi.fn(), ask = vi.fn(), replace = vi.fn();
  const location = { pathname: '/settings/plugins-settings', href: listed, assign };
  const checks = new Set();
  const context = vm.createContext({ URL, setTimeout, clearTimeout, setInterval, clearInterval, pageViewChecks: checks,
    MutationObserver: dom.window.MutationObserver, document: dom.window.document,
    alive: true, generating: false, epoch: 1, ask, location, history: { replaceState: replace },
    t: (_key: string, fallback: string) => fallback,
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true, pluginInstalledButtons: installed, pluginRefreshView: view } });
  vm.runInContext(`${section}\n${realWait ? '' : 'waitPageView = async (read, current) => current() ? read() : null;'} globalThis.run = refreshManagedPlugin;`, context);
  return { dom, link, click, installed, view, assign, ask, replace, location, checks,
    run: () => (context.run as Function)({ id, appId, surface: 'core', connectorName: 'Chat On Steroids Core', tools, observeOnly, manualRecreation }) as Promise<boolean> };
}
it('navigates the sole reverified native link with custody attached before inspecting its card', async () => {
  const h = nativeInstalledWorkflow();
  expect(await h.run()).toBe(true);
  expect(h.installed).toHaveBeenCalledTimes(2);
  expect(h.assign).toHaveBeenCalledExactlyOnceWith(pathRouted);
  expect(h.click).not.toHaveBeenCalled();
  expect(h.view).not.toHaveBeenCalled(); // An unreadable/unhydrated card cannot delay route custody.
  expect(h.ask).not.toHaveBeenCalled();
  expect(h.replace).not.toHaveBeenCalled();
});
it('keeps unambiguous proven-ID discovery before initial enrollment when the installed name changed', async () => {
  const h = nativeInstalledWorkflow(null, false);
  (h.dom.window as any).CLF_DOM.setConnectorApps({ core: [{ appId: 'asdk_app_synthetic', name: 'Chat On Steroids Core' }], desktop: [], plugins: [] });
  h.link.querySelector('span')!.textContent = 'User renamed it 日本語';
  expect(await h.run()).toBe(true);
  expect(h.assign).toHaveBeenCalledExactlyOnceWith(pathRouted);
  expect(h.installed).toHaveBeenCalledTimes(2);
  expect(h.click).not.toHaveBeenCalled();
  expect(h.view).not.toHaveBeenCalled();
  expect(h.ask).not.toHaveBeenCalled(); // Discovery is not a claim; main still has to validate the card's tunnel.
});
it.each(['unbound', 'bound', 'duplicate'])('inspects a recreated configured-name row only without a bound target or duplicate (%s)', async mode => {
  const h = nativeInstalledWorkflow(mode === 'bound' ? 'asdk_app_previous' : null, mode === 'bound');
  (h.dom.window as any).CLF_DOM.setConnectorApps({ core: [{ appId: 'asdk_app_previous', name: 'Chat On Steroids Core' }], desktop: [], plugins: [] });
  if (mode === 'duplicate') h.link.after(h.link.cloneNode(true));
  expect(await h.run()).toBe(mode === 'unbound');
  expect(h.assign.mock.calls.map(([url]) => url)).toEqual(mode === 'unbound' ? [pathRouted] : []);
  expect(h.click).not.toHaveBeenCalled();
  expect(h.view).not.toHaveBeenCalled();
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual(mode === 'unbound' ? [] : ['fail']);
});
it.each(['absent', 'present', 'hidden', 'disabled', 'duplicate'])('manual recreation reads a replacement only when the previous native link is absent (%s)', async mode => {
  const previous = 'asdk_app_previous';
  const h = nativeInstalledWorkflow(previous, true, false, true);
  if (mode === 'duplicate') h.link.after(h.link.cloneNode(true));
  if (['present', 'hidden', 'disabled'].includes(mode)) {
    const old = h.dom.window.document.createElement('a');
    old.href = '/settings/plugins-settings/plugin_' + previous;
    old.innerHTML = '<span>Old renamed connector</span>';
    if (mode === 'hidden') old.hidden = true;
    if (mode === 'disabled') Object.defineProperty(old, 'disabled', { value: true });
    h.link.after(old);
  }
  expect(await h.run()).toBe(mode === 'absent' || mode === 'present');
  if (mode === 'absent') expect(h.assign).toHaveBeenCalledExactlyOnceWith(pathRouted);
  else if (mode === 'present') expect(h.assign).toHaveBeenCalledExactlyOnceWith(pathRouted.replace('asdk_app_synthetic', previous));
  else expect(h.assign).not.toHaveBeenCalled();
  expect(h.click).not.toHaveBeenCalled();
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual(mode === 'absent' || mode === 'present' ? [] : ['fail']);
});
it.each(['hidden', 'disabled'])('does not replace a proven-ID row that is still installed but unavailable (%s)', async mode => {
  const h = nativeInstalledWorkflow(null, false);
  (h.dom.window as any).CLF_DOM.setConnectorApps({ core: [{ appId: 'asdk_app_previous', name: 'Chat On Steroids Core' }], desktop: [], plugins: [] });
  const previous = h.dom.window.document.createElement('a');
  previous.href = '/settings/plugins-settings/plugin_asdk_app_previous';
  previous.innerHTML = '<span>Previously renamed 日本語</span>';
  if (mode === 'hidden') previous.hidden = true;
  else Object.defineProperty(previous, 'disabled', { value: true });
  h.link.after(previous);
  expect(await h.run()).toBe(false);
  expect(h.assign).not.toHaveBeenCalled();
  expect(h.click).not.toHaveBeenCalled();
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual(['fail']);
});
it.each(['hidden', 'disabled'])('does not treat a visible configured-name row as unique while another match is unavailable (%s)', async mode => {
  const h = nativeInstalledWorkflow(null, false);
  const duplicate = h.link.cloneNode(true) as HTMLAnchorElement;
  duplicate.href = '/settings/plugins-settings/plugin_asdk_app_other';
  if (mode === 'hidden') duplicate.hidden = true;
  else Object.defineProperty(duplicate, 'disabled', { value: true });
  h.link.after(duplicate);
  expect(await h.run()).toBe(false);
  expect(h.assign).not.toHaveBeenCalled();
  expect(h.click).not.toHaveBeenCalled();
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual(['fail']);
});
it.each(['configured-hidden', 'configured-disabled', 'proven-hidden', 'proven-disabled'])(
  'reports a known unavailable native target once after the existing eight-second wait (%s)', async mode => {
    vi.useFakeTimers();
    try {
      const h = nativeInstalledWorkflow(null, false, true);
      const other = h.link.cloneNode(true) as HTMLAnchorElement;
      other.href = '/settings/plugins-settings/plugin_asdk_app_other';
      if (mode.startsWith('proven')) {
        (h.dom.window as any).CLF_DOM.setConnectorApps({ core: [{ appId: 'asdk_app_other', name: 'Chat On Steroids Core' }], desktop: [], plugins: [] });
        other.innerHTML = '<span>Previously renamed 日本語</span>';
      }
      if (mode.endsWith('hidden')) other.hidden = true;
      else Object.defineProperty(other, 'disabled', { value: true });
      h.link.after(other);
      const pending = h.run();
      await vi.advanceTimersByTimeAsync(7999);
      expect(h.ask).not.toHaveBeenCalled(); expect(h.assign).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toBe(false);
      expect(h.ask).toHaveBeenCalledExactlyOnceWith({ type: 'plugin_refresh', action: 'fail', id,
        error: 'Installed plugin identity is unavailable or ambiguous' }, expect.any(Function));
      expect(h.click).not.toHaveBeenCalled(); expect(h.checks.size).toBe(0);
    } finally { vi.useRealTimers(); }
  }
);
it.each(['resolved', 'absent', 'navigated'])('reobserves native ambiguity during hydration without stale failure attribution (%s)', async outcome => {
  vi.useFakeTimers();
  try {
    const h = nativeInstalledWorkflow(null, false, true);
    const duplicate = h.link.cloneNode(true) as HTMLAnchorElement;
    duplicate.href = '/settings/plugins-settings/plugin_asdk_app_other'; duplicate.hidden = true;
    h.link.after(duplicate);
    const pending = h.run();
    await vi.advanceTimersByTimeAsync(4000);
    if (outcome === 'navigated') {
      h.location.href = pathRouted; h.location.pathname = new URL(pathRouted).pathname;
      h.dom.window.document.body.setAttribute('data-navigation', 'changed');
    } else {
      duplicate.remove();
      if (outcome === 'absent') h.link.remove();
    }
    await vi.advanceTimersByTimeAsync(4000);
    expect(await pending).toBe(outcome === 'resolved');
    expect(h.ask).not.toHaveBeenCalled(); expect(h.click).not.toHaveBeenCalled();
    expect(h.assign.mock.calls.map(([url]) => url)).toEqual(outcome === 'resolved' ? [pathRouted] : []);
    expect(h.checks.size).toBe(0);
  } finally { vi.useRealTimers(); }
});
it.each(['original', 'renamed'])('rechecks the exact enrolled installed link before an observation with two proven Core IDs (%s)', async name => {
  const h = nativeInstalledWorkflow('asdk_app_synthetic');
  if (name === 'renamed') h.link.querySelector('span')!.textContent = 'User renamed it 日本語';
  expect(await h.run()).toBe(true);
  expect(h.installed).toHaveBeenCalledTimes(2);
  expect(h.installed).toHaveBeenNthCalledWith(1, 'Chat On Steroids Core', 'asdk_app_synthetic', 'core', true);
  expect(h.installed).toHaveBeenNthCalledWith(2, 'Chat On Steroids Core', 'asdk_app_synthetic', 'core', true);
  expect(h.assign).toHaveBeenCalledExactlyOnceWith(pathRouted);
  expect(h.click).not.toHaveBeenCalled();
  expect(h.view).not.toHaveBeenCalled();
  expect(h.ask).not.toHaveBeenCalled();
});
it.each(['absent', 'duplicate', 'foreign-name', 'button'])('does not bypass installed-link proof for an exact observation target (%s)', async mode => {
  const h = nativeInstalledWorkflow('asdk_app_synthetic');
  if (mode === 'absent') h.link.remove();
  if (mode === 'duplicate') h.link.after(h.link.cloneNode(true));
  if (mode === 'foreign-name') { h.link.href = '/settings/plugins-settings/plugin_asdk_app_foreign'; h.link.textContent = 'Chat On Steroids Core'; }
  if (mode === 'button') h.link.outerHTML = '<button><span>Chat On Steroids Core</span></button>';
  expect(await h.run()).toBe(false);
  expect(h.assign).not.toHaveBeenCalled();
  expect(h.click).not.toHaveBeenCalled();
  expect(h.view).not.toHaveBeenCalled();
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual(['fail']);
});
it.each(['changed-target', 'replaced', 'hidden', 'duplicate'])('retains exact installed-link custody across discovery await (%s)', async mode => {
  const h = nativeInstalledWorkflow('asdk_app_synthetic');
  const pending = h.run();
  if (mode === 'changed-target') h.link.href = '/settings/plugins-settings/plugin_asdk_app_other';
  if (mode === 'replaced') h.link.replaceWith(h.link.cloneNode(true));
  if (mode === 'hidden') h.link.hidden = true;
  if (mode === 'duplicate') h.link.after(h.link.cloneNode(true));
  expect(await pending).toBe(false);
  expect(h.assign).not.toHaveBeenCalled();
  expect(h.click).not.toHaveBeenCalled();
  expect(h.view).not.toHaveBeenCalled();
  expect(h.ask).not.toHaveBeenCalled();
});
it.each(['external', 'catalog', 'hash', 'changed-target', 'ambiguous', 'detached', 'hidden', 'replaced'])(
  'refuses a native link whose ownership changes across discovery await (%s)', async mode => {
    const h = nativeInstalledWorkflow();
    const pending = h.run();
    if (mode === 'external') h.link.href = 'https://example.com/settings/plugins-settings/plugin_asdk_app_synthetic';
    if (mode === 'catalog') h.link.href = '/plugins/plugin_asdk_app_synthetic';
    if (mode === 'hash') h.link.href += '#unowned';
    if (mode === 'changed-target') h.link.href = '/settings/plugins-settings/plugin_asdk_app_other';
    if (mode === 'ambiguous') h.link.after(h.link.cloneNode(true));
    if (mode === 'detached') h.link.remove();
    if (mode === 'hidden') h.link.hidden = true;
    if (mode === 'replaced') h.link.replaceWith(h.link.cloneNode(true));
    expect(await pending).toBe(false);
    expect(h.assign).not.toHaveBeenCalled();
    expect(h.click).not.toHaveBeenCalled();
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.view).not.toHaveBeenCalled();
  }
);
it('does not use list discovery on another marked settings URL with the same epoch', async () => {
  const h = nativeInstalledWorkflow();
  const pending = h.run();
  h.location.href = pathRouted;
  h.location.pathname = '/settings/plugins-settings/plugin_asdk_app_synthetic';
  expect(await pending).toBe(false);
  expect(h.assign).not.toHaveBeenCalled();
  expect(h.click).not.toHaveBeenCalled();
  expect(h.ask).not.toHaveBeenCalled();
  expect(h.view).not.toHaveBeenCalled();
});
it.each(['matching', 'unreadable'])('does not claim or fail after a management read moved to another URL (%s)', async outcome => {
  let release!: (value: object | null) => void;
  const reading = new Promise<object | null>(resolve => { release = resolve; });
  const click = vi.fn(), ask = vi.fn();
  const location = { pathname: '/settings/plugins-settings/plugin_asdk_app_synthetic', href: pathRouted };
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1, ask, location,
    t: (_key: string, fallback: string) => fallback,
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true, pluginRefreshView: () => reading } });
  vm.runInContext(`${section}\nwaitPageView = async (read, current) => { const value = await read(); return current() ? value : null; }; globalThis.run = refreshManagedPlugin;`, context);
  const pending = (context.run as Function)({ id, appId: 'asdk_app_synthetic', connectorName: 'Chat On Steroids Core', tools });
  location.href = pathRouted.replace('/settings/plugins-settings/', '/plugins/');
  location.pathname = '/plugins/plugin_asdk_app_synthetic';
  release(outcome === 'matching' ? { appId: 'asdk_app_synthetic', tools, refresh: { click } } : null);
  expect(await pending).toBe(false);
  expect(click).not.toHaveBeenCalled();
  expect(ask).not.toHaveBeenCalled();
});
it('reuses and retires helper tabs on the path-routed settings page too', async () => {
  const background = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  const code = background.slice(background.indexOf('let pluginRefreshFlight = null;'), background.indexOf('async function catalogProbe('));
  let requests: object[] = [{ id }];
  const tabs = [{ id: 7, url: pathRouted, pinned: false }];
  const create = vi.fn(async () => ({ id: 9 }));
  const remove = vi.fn();
  const sendMessage = vi.fn(async (): Promise<object> => ({ ok: true }));
  const context = vm.createContext({ URL, setTimeout, clearTimeout, CHATGPT_TAB_URLS: ['https://chatgpt.com/*'],
    call: async () => ({ ok: true, data: { requests } }), createChatTab: create,
    chrome: { storage: { session: { get: async () => ({}), set: async () => {} } }, tabs: { query: async () => tabs, get: async (id: number) => tabs.find(tab => tab.id === id), remove, sendMessage } }
  });
  vm.runInContext(`${code}\nglobalThis.run = inspectRequestedPluginRefresh;`, context);
  const run = () => (context.run as Function)([{ surface: 'core' }], true);
  await run();
  expect(create).not.toHaveBeenCalled();
  expect(sendMessage).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'clf-plugin-refresh' }));
  requests = [];
  sendMessage.mockImplementation(async () => ({ safe: true }));
  await run();
  expect(remove).toHaveBeenCalledExactlyOnceWith(7);
});
it.each([
  [`https://chatgpt.com/plugins/plugin_asdk_app_synthetic?cos-plugin-refresh=${id}`, true],
  ['https://chatgpt.com/plugins/plugin_asdk_app_synthetic', false],
  [`https://chatgpt.com/plugins?cos-plugin-refresh=${id}`, false]
])('recognises %s as its own helper page: %s', async (url, own) => {
  // English reloads land on /plugins/plugin_<app>; the bare catalog is the user's page, never ours.
  const background = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  const code = background.slice(background.indexOf('let pluginRefreshFlight = null;'), background.indexOf('async function catalogProbe('));
  const context = vm.createContext({ URL });
  vm.runInContext(`${code}\nglobalThis.marker = pluginRefreshMarker;`, context);
  expect((context.marker as Function)({ url })).toBe(own ? id : null);
});
it('retains the last completed schema diagnostic when the final poll is still pending at the deadline', async () => {
  vi.useFakeTimers();
  const dom = new JSDOM('<html><body></body></html>', { runScripts: 'outside-only', url: pathRouted });
  try {
    const win = dom.window;
    win.setTimeout = setTimeout as any; win.clearTimeout = clearTimeout as any;
    const start = Date.now();
    let pendingPolls = 0;
    win.postMessage = (data: any) => {
      if (data.source !== 'clf-plugin-ask') return;
      if (Date.now() - start >= 59_750) { pendingPolls++; return; }
      queueMicrotask(() => win.dispatchEvent(new win.MessageEvent('message', {
        data: { source: 'clf-plugin-reply', v: 1, nonce: data.nonce, plugin: null, diagnostic: 'schema_bound' },
        source: win as unknown as Window, origin: win.location.origin
      })));
    };
    win.eval(domSource);
    const api = (win as any).CLF_DOM;
    const ask = vi.fn(async (_message: { action: string; diagnostic?: string }) => ({ data: { ok: true } }));
    const context = vm.createContext({ URL, Date, setTimeout, clearTimeout, setInterval, clearInterval,
      pageViewChecks: new Set(), MutationObserver: win.MutationObserver, document: win.document,
      alive: true, generating: false, epoch: 1, ask, location: win.location,
      t: (_key: string, fallback: string) => fallback,
      CLF_DOM: { generating: () => false, pluginManagementIdle: () => true, pluginRefreshView: api.pluginRefreshView }
    });
    vm.runInContext(section + '\nglobalThis.run = refreshManagedPlugin;', context);
    const result = (context.run as Function)({ id, appId: 'asdk_app_synthetic', connectorName: 'Chat On Steroids Core', tools });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toBe(false);
    expect(pendingPolls).toBeGreaterThan(0);
    expect(ask.mock.calls.map(([message]) => [message.action, message.diagnostic])).toEqual([['fail', 'schema_bound']]);
    expect(context.pageViewChecks.size).toBe(0);
  } finally { dom.window.close(); vi.useRealTimers(); }
});
it('relays the schema refusal reason only for the owned failed card', async () => {
  const ask = vi.fn(async (_message: { action: string; diagnostic?: string }) => ({ data: { ok: true } }));
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1, ask, t: (_key: string, fallback: string) => fallback,
    location: { pathname: '/settings/plugins-settings/plugin_asdk_app_synthetic', hash: '', href: pathRouted },
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true, pluginRefreshView: (...args: any[]) => { args[4]?.('schema_bound'); return null; } }
  });
  vm.runInContext(`${section}\nwaitPageView = async (read, current) => current() ? read() : null; globalThis.run = refreshManagedPlugin;`, context);
  expect(await (context.run as Function)({ id, appId: 'asdk_app_synthetic', connectorName: 'Chat On Steroids Core', tools })).toBe(false);
  expect(ask.mock.calls.map(([message]) => [message.action, message.diagnostic])).toEqual([['fail', 'schema_bound']]);
});
it('retains a closed schema diagnostic during an explicit replacement read without claiming Refresh', async () => {
  const ask = vi.fn(async (_message: { action: string; diagnostic?: string }) => ({ data: { ok: true } }));
  const read = vi.fn((...args: any[]) => { args[4]?.('schema_accessor'); return null; });
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1, ask, t: (_key: string, fallback: string) => fallback,
    location: { pathname: '/settings/plugins-settings/plugin_asdk_app_synthetic', hash: '', href: pathRouted },
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true, pluginRefreshView: read }
  });
  vm.runInContext(`${section}\nwaitPageView = async (read, current) => current() ? read() : null; globalThis.run = refreshManagedPlugin;`, context);
  expect(await (context.run as Function)({ id, appId: 'asdk_app_previous', connectorName: 'Chat On Steroids Core', tools, observeOnly: true, manualRecreation: true })).toBe(false);
  expect(read.mock.calls[0]?.[2]).toBeNull();
  expect(ask.mock.calls.map(([message]) => [message.action, message.diagnostic])).toEqual([['fail', 'schema_accessor']]);
});
it('owns the path-routed settings page, so an unreadable card is reported rather than silent', async () => {
  const ask = vi.fn(async (_message: { action: string; error?: string }) => ({ data: { ok: true } }));
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1, ask, t: (_key: string, fallback: string) => fallback,
    location: { pathname: '/settings/plugins-settings/plugin_asdk_app_synthetic', hash: '', href: pathRouted },
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true, pluginRefreshView: () => null }
  });
  vm.runInContext(`${section}\nwaitPageView = async (read, current) => current() ? read() : null; globalThis.run = refreshManagedPlugin;`, context);
  expect(await (context.run as Function)({ id, appId: 'asdk_app_synthetic', connectorName: 'Chat On Steroids Core', tools })).toBe(false);
  expect(ask.mock.calls.map(([message]) => message.action)).toEqual(['fail']);
});

// Measured 2026-09-27: every refresh on the path-routed page failed with "card could not be read".
it.each([pathRouted, `https://chatgpt.com/plugins/plugin_asdk_app_synthetic?cos-plugin-refresh=${id}`])('refreshes on the path-routed page %s', async href => {
  const h = workflow({ href });
  expect(await h.run()).toBe(true);
  expect(h.click).toHaveBeenCalledTimes(1);
  expect(h.ask.mock.calls.map(([message]) => message.action)).toEqual(['claim', 'complete']);
});
it('never refreshes a path-routed page whose route names another app', async () => {
  const h = workflow({ href: pathRouted.replace('asdk_app_synthetic', 'asdk_app_other') });
  expect(await h.run()).toBe(false);
  expect(h.click).not.toHaveBeenCalled();
});
it('continues from the installed list on the path-routed settings page', async () => {
  const listed = `https://chatgpt.com/settings/plugins-settings?cos-plugin-refresh=${id}`;
  const assign = vi.fn(), replace = vi.fn(), ask = vi.fn();
  const location = { pathname: '/settings/plugins-settings', href: listed, assign };
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1, ask, location, history: { replaceState: replace },
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true,
      pluginInstalledButtons: () => [{ click: () => { location.pathname = '/settings/plugins-settings/plugin_asdk_app_synthetic'; location.href = 'https://chatgpt.com/settings/plugins-settings/plugin_asdk_app_synthetic'; } }],
      pluginRefreshView: () => ({ appId: 'asdk_app_synthetic' }) }
  });
  vm.runInContext(`${section}\nwaitPageView = async (read, current) => current() ? read() : null; globalThis.run = refreshManagedPlugin;`, context);
  expect(await (context.run as Function)({ id, appId: 'asdk_app_synthetic', connectorName: 'Chat On Steroids Core', tools })).toBe(true);
  expect(assign).toHaveBeenCalledExactlyOnceWith(pathRouted);
  expect(await (context.run as Function)({ id, appId: null, connectorName: 'Chat On Steroids Core', tools })).toBe(true);
  expect(replace).toHaveBeenCalledExactlyOnceWith(undefined, '', pathRouted);
  expect(ask).not.toHaveBeenCalled();
});
it('opens the installed list by its path when the App Id is not known yet', async () => {
  // The old `#settings/Plugins` hash without an app now lands on the home page.
  const background = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  const code = background.slice(background.indexOf('let pluginRefreshFlight = null;'), background.indexOf('async function catalogProbe('));
  const create = vi.fn(async () => ({ id: 9 }));
  const context = vm.createContext({ URL, setTimeout, clearTimeout, CHATGPT_TAB_URLS: ['https://chatgpt.com/*'],
    call: async () => ({ ok: true, data: { requests: [{ id, appId: null, surface: 'core' }] } }), createChatTab: create,
    chrome: { storage: { session: { get: async () => ({}), set: async () => {} } }, tabs: { query: async () => [] } }
  });
  vm.runInContext(`${code}\nglobalThis.run = inspectRequestedPluginRefresh;`, context);
  await (context.run as Function)([{ surface: 'core' }], true);
  expect(create).toHaveBeenCalledExactlyOnceWith(`https://chatgpt.com/settings/plugins-settings?cos-plugin-refresh=${id}`, true);
});
it('refreshes a settled empty Plugins page and passes its tunnel id to the claim', async () => {
  let refreshed = false;
  const click = vi.fn(() => { refreshed = true; });
  const ask = vi.fn(async (_message: Record<string, unknown>) => ({ data: { ok: true } }));
  const href = `https://chatgpt.com/settings/plugins-settings/plugin_asdk_app_synthetic?cos-plugin-refresh=${id}`;
  const refresh = { click };
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1, ask, location: { pathname: new URL(href).pathname, href }, ...clock(),
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true,
      pluginRefreshView: () => ({ appId: 'asdk_app_synthetic', refresh, tunnelId: 'tunnel_synthetic01', settled: true, tools: refreshed ? tools : [] }) } });
  vm.runInContext(`${section}\n${ticking}; globalThis.run = refreshManagedPlugin;`, context);
  expect(await (context.run as Function)({ id, appId: null, connectorName: 'Chat On Steroids Plugins', tools })).toBe(true);
  expect(click).toHaveBeenCalledTimes(1);
  expect(ask.mock.calls.map(([message]) => message.action)).toEqual(['claim', 'complete']);
  expect(ask.mock.calls[0]?.[0]).toMatchObject({ tunnelId: 'tunnel_synthetic01', tools: [] });
});
it.each(['claim', 'current'])('forwards the page tunnel id for %s from the extension to the app, and only a well-formed one', async action => {
  // Measured 2026-09-27: the background relay rebuilt the body without it, so the app never saw
  // the proof and every stale Desktop/Plugins enrollment was refused.
  const background = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  const handler = background.slice(background.indexOf('  async plugin_refresh('), background.indexOf('  async model_catalog('));
  const call = vi.fn(async (_route: string, _init: { body: string }) => ({ ok: true, data: { ok: true } }));
  const context = vm.createContext({ call, ownsDocument: () => true, maintain: () => {}, pluginRefreshMarker: () => id,
    chrome: { tabs: { get: async () => ({ url: pathRouted }) } } });
  vm.runInContext(`globalThis.handlers = {\n${handler}\n};`, context);
  const send = (tunnelId: unknown) => (context.handlers as any).plugin_refresh({ action, id, appId: 'asdk_app_synthetic', connectorName: 'Chat On Steroids Desktop', tools, tunnelId }, null, { tab: 7 });
  await send('tunnel_synthetic01');
  expect(JSON.parse(call.mock.calls[0]![1].body)).toMatchObject({ action, tunnelId: 'tunnel_synthetic01' });
  await send('tunnel_x"; drop');
  expect(JSON.parse(call.mock.calls[1]![1].body)).not.toHaveProperty('tunnelId');
});

// A stand-in clock: each read of a ticking wait advances it by 250 ms, like the real interval.
function clock() { const now = { t: 1_000_000 }; return { Date: { now: () => now.t }, advance: (ms: number) => { now.t += ms; } }; }
const ticking = 'waitPageView = async (read, current) => { for (let i = 0; i < 60; i++) { if (!current()) return null; const value = await read(); if (value) return value; advance(250); } return null; }';
it('waits for the Refresh control that renders just after the tools, and settles before clicking', async () => {
  // Measured 2026-09-27: tools at t, "Refresh tools" at t+100 ms. A read in the gap reported
  // "no Refresh control", which the app records as manual and never retries.
  const click = vi.fn(); const ask = vi.fn(async (_message: Record<string, unknown>) => ({ data: { ok: true } }));
  let reads = 0; const refresh = { click };
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1, ask, t: (_key: string, fallback: string) => fallback,
    location: { pathname: new URL(pathRouted).pathname, href: pathRouted }, ...clock(),
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true,
      pluginRefreshView: () => ({ appId: 'asdk_app_synthetic', settled: true, refresh: ++reads > 1 ? refresh : null, tools: [{ ...tools[0], description: 'Old' }] }) } });
  vm.runInContext(`${section}\n${ticking}; globalThis.run = refreshManagedPlugin;`, context);
  await (context.run as Function)({ id, appId: 'asdk_app_synthetic', connectorName: 'Chat On Steroids Core', tools });
  expect(ask.mock.calls.map(([message]) => message.action)[0]).toBe('claim');
  expect(click).toHaveBeenCalledTimes(1);
  expect(reads).toBeGreaterThanOrEqual(1 + 1500 / 250);
});
it('reports a missing Refresh control only after it stayed absent', async () => {
  const ask = vi.fn(async (_message: Record<string, unknown>) => ({ data: { ok: true } }));
  let reads = 0;
  const context = vm.createContext({ URL, alive: true, generating: false, epoch: 1, ask, t: (_key: string, fallback: string) => fallback,
    location: { pathname: new URL(pathRouted).pathname, href: pathRouted }, ...clock(),
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true,
      pluginRefreshView: () => (++reads, { appId: 'asdk_app_synthetic', settled: true, refresh: null, tools: [{ ...tools[0], description: 'Old' }] }) } });
  vm.runInContext(`${section}\n${ticking}; globalThis.run = refreshManagedPlugin;`, context);
  await (context.run as Function)({ id, appId: 'asdk_app_synthetic', connectorName: 'Chat On Steroids Core', tools });
  expect(ask.mock.calls.map(([message]) => message.action)).toEqual(['manual']);
  expect(reads).toBeGreaterThanOrEqual(1 + 4000 / 250);
});

it('waits for slow provider settings hydration without consuming inspection failures', async () => {
  vi.useFakeTimers();
  const dom = new JSDOM('<html><body></body></html>');
  const ask = vi.fn(async () => ({ data: { ok: true } }));
  let ready = false;
  const context = vm.createContext({ URL, Date, setTimeout, clearTimeout, setInterval, clearInterval,
    pageViewChecks: new Set(), MutationObserver: dom.window.MutationObserver,
    t: (_key: string, fallback: string) => fallback,
    document: dom.window.document, alive: true, generating: false, epoch: 1, ask,
    location: { pathname: '/settings/plugins-settings/plugin_asdk_app_synthetic',
      href: `https://chatgpt.com/settings/plugins-settings/plugin_asdk_app_synthetic?cos-plugin-refresh=${id}` },
    CLF_DOM: { generating: () => false, pluginManagementIdle: () => true,
      pluginRefreshView: () => ready ? { appId: 'asdk_app_synthetic', refresh: null, tools, settled: true } : null }
  });
  try {
    vm.runInContext(`${section}\nglobalThis.run = refreshManagedPlugin;`, context);
    const pending = (context.run as Function)({ id, appId: 'asdk_app_synthetic', connectorName: 'Chat On Steroids Core', tools });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ask).not.toHaveBeenCalled();
    ready = true;
    dom.window.document.body.setAttribute('data-hydrated', 'true');
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBe(true);
    expect(ask.mock.calls.map(([message]: any) => message.action)).toEqual(['current']);
    expect(context.pageViewChecks.size).toBe(0);
  } finally { dom.window.close(); vi.useRealTimers(); }
});
