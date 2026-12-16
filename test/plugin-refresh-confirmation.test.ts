import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initDurableStore, readDurable, resetDurableForTests } from '../src/main/durable.js';
import { authorizedPluginRefreshPublications, claimPluginRefresh, completePluginRefresh, failPluginRefresh, pendingPluginRefreshes, pluginRefreshStatuses, publishPluginSurface, rearmPluginRefresh, requestPluginRefreshes, resetPluginRefreshForTests, setPluginRefreshTunnelGraceForTests } from '../src/main/plugin-refresh.js';
import { APP_VERSION } from '../src/main/version.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const appId = 'asdk_app_confirmation_fixture';
const connectorName = 'Chat On Steroids Plugins';
const current = [{ name: 'fixture_brush', description: 'Current declaration', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['plan', 'record_footprint', 'plan_footprints'] }, footprint_only: { type: 'boolean' } } } }];
const stale = [{ name: 'fixture_brush', description: 'Old declaration', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['plan'] } } } }];
let directory: string;
beforeEach(async () => {
  resetPluginRefreshForTests();
  setPluginRefreshTunnelGraceForTests(0);
  resetDurableForTests();
  directory = await makeTempDir();
  initDurableStore(directory);
});
afterEach(async () => {
  resetPluginRefreshForTests();
  resetDurableForTests();
  vi.restoreAllMocks();
  await removeTempDir(directory);
});
async function failedRound() {
  publishPluginSurface('plugins', connectorName, APP_VERSION, '', current);
  const round = (await pendingPluginRefreshes())[0]!;
  expect(await claimPluginRefresh({ ...round, appId, connectorName, tools: stale })).toBe(true);
  expect(await failPluginRefresh({ id: round.id, error: 'Unconfirmed' })).toBe(true);
  expect((await pluginRefreshStatuses()).plugins).toMatchObject({ state: 'failed', failure: 'confirmation' });
  return round;
}
it('rechecks a consumed failed Plugins refresh on explicit Restart without authorizing another click', async () => {
  const first = await failedRound();
  expect(await rearmPluginRefresh('plugins')).toBe(true);
  // Explicit Restart works with automatic refresh turned off.
  const observation = (await pendingPluginRefreshes(false))[0]!;
  expect(observation).toMatchObject({ appId, schemaId: first.schemaId, observeOnly: true });
  expect(observation.id).not.toBe(first.id);
  expect(await rearmPluginRefresh('plugins')).toBe(false);
  expect(await claimPluginRefresh({ ...observation, appId, connectorName, tools: stale })).toBe(false);
  expect(await completePluginRefresh({ ...first, appId, tools: current })).toBe(false);
  expect(await completePluginRefresh({ ...observation, appId, tools: current })).toBe(false);
  expect(await failPluginRefresh({ id: observation.id, error: 'Still behind' })).toBe(true);
  expect((await pluginRefreshStatuses()).plugins).toMatchObject({ state: 'failed', failure: 'inspection' });
  expect(await completePluginRefresh({ ...observation, appId, tools: current })).toBe(false);
  // A duplicate failure receipt for this ended observation cannot relabel
  // the original read-only round as a newly claimed click.
  expect(await failPluginRefresh({ id: observation.id, error: 'Late duplicate' })).toBe(true);
  expect((await pluginRefreshStatuses()).plugins).toMatchObject({ state: 'failed', failure: 'inspection' });
  expect((await readDurable('plugin-refresh') as any[])[0]).toMatchObject({ attempted: true, completedSchemaId: null, observe: false });
  expect(await pendingPluginRefreshes()).toEqual([]);
  resetPluginRefreshForTests();
  setPluginRefreshTunnelGraceForTests(0);
  publishPluginSurface('plugins', connectorName, APP_VERSION, '', current);
  expect(await completePluginRefresh({ ...observation, appId, tools: current })).toBe(false);
  expect(await rearmPluginRefresh('plugins')).toBe(true);
  const second = (await pendingPluginRefreshes(false))[0]!;
  expect(second.observeOnly).toBe(true);
  expect(await claimPluginRefresh({ ...second, appId, connectorName, tools: current, alreadyCurrent: true }, false)).toBe(true);
  expect((await pluginRefreshStatuses()).plugins).toMatchObject({ state: 'current' });
  expect(await pendingPluginRefreshes()).toEqual([]);
});
it('never substitutes a different App ID for the enrolled connector during exact observation', async () => {
  const first = await failedRound();
  await requestPluginRefreshes(APP_VERSION, ['plugins']);
  const observation = (await pendingPluginRefreshes(false))[0]!;
  expect(observation).toMatchObject({ appId, observeOnly: true, schemaId: first.schemaId });
  expect(await claimPluginRefresh({ ...observation, appId: 'asdk_app_other_fixture', connectorName, tools: current, alreadyCurrent: true }, false)).toBe(false);
  expect((await readDurable('plugin-refresh') as any[])[0]).toMatchObject({ appId, attempted: true, completedSchemaId: null });
  expect(await claimPluginRefresh({ ...observation, appId, connectorName, tools: current, alreadyCurrent: true }, false)).toBe(true);
});
it('does not spend the old click fence on an intermediate publication that never becomes eligible', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const first = await failedRound();
    // Restart briefly publishes a cached/reconnecting catalog; browser polls in the debounce.
    publishPluginSurface('plugins', connectorName, APP_VERSION, '', stale);
    expect(await pendingPluginRefreshes()).toEqual([]);
    expect((await readDurable('plugin-refresh') as any[])[0]).toMatchObject({ id: first.id, attempted: true, schemaId: first.schemaId });
    publishPluginSurface('plugins', connectorName, APP_VERSION, '', current);
    vi.advanceTimersByTime(20_000);
    expect(await pendingPluginRefreshes()).toEqual([]);
    expect((await readDurable('plugin-refresh') as any[])[0]).toMatchObject({ id: first.id, attempted: true, schemaId: first.schemaId });
    publishPluginSurface('plugins', connectorName, APP_VERSION, '', stale);
    vi.advanceTimersByTime(20_000);
    const next = (await pendingPluginRefreshes())[0]!;
    expect(next.schemaId).not.toBe(first.schemaId);
    expect(next.id).not.toBe(first.id);
    expect((await readDurable('plugin-refresh') as any[])[0]).toMatchObject({ attempted: false, completedSchemaId: null });
  } finally {
    resetPluginRefreshForTests();
    vi.useRealTimers();
  }
});
it.each([false, true])('keeps Update all scoped to a settling publication (catalog reverts=%s)', async reverts => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const first = await failedRound();
    publishPluginSurface('plugins', connectorName, APP_VERSION, '', stale);
    await requestPluginRefreshes(APP_VERSION, ['plugins']);
    expect(await pendingPluginRefreshes(false)).toEqual([]);
    expect((await readDurable('plugin-refresh') as any[])[0]).toMatchObject({ schemaId: first.schemaId, attempted: true });
    expect(await authorizedPluginRefreshPublications(false)).toHaveLength(1);
    if (reverts) publishPluginSurface('plugins', connectorName, APP_VERSION, '', current);
    vi.advanceTimersByTime(20_000);
    const pending = await pendingPluginRefreshes(false);
    if (reverts) {
      expect(pending).toEqual([]);
      expect(await authorizedPluginRefreshPublications(false)).toEqual([]);
      expect(await pendingPluginRefreshes()).toEqual([]);
    } else {
      expect(pending).toHaveLength(1);
      expect(pending[0]?.schemaId).not.toBe(first.schemaId);
      expect(await claimPluginRefresh({ ...pending[0]!, appId, connectorName, tools: current }, false)).toBe(true);
    }
  } finally {
    resetPluginRefreshForTests();
    vi.useRealTimers();
  }
});

it('removes the obsolete Refresh mark when a native card reuses connected buttons', async () => {
  const dom = new JSDOM('<main><button id="a">Refresh tools</button><button id="b">Edit</button></main>', {
    runScripts: 'outside-only', url: 'https://chatgpt.com/settings/plugins-settings/plugin_' + appId
  });
  try {
    const win = dom.window;
    Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return [{}]; } });
    win.postMessage = (data: unknown) => queueMicrotask(() => win.dispatchEvent(new win.MessageEvent('message', { data, source: win as unknown as Window, origin: win.location.origin })));
    const a = win.document.getElementById('a') as any, b = win.document.getElementById('b') as any;
    const connector = { id: appId, name: connectorName, tunnel_id: 'tunnel_synthetic01', actions: stale.map(({name, description, inputSchema}) => ({name, description, params: inputSchema})) };
    const owner = { memoizedProps: { connector } };
    const set = (node: any, refresh: boolean) => { node.__reactFiber$fixture = { memoizedProps: { color: 'secondary', ...(refresh ? { loading: false } : {}) }, return: owner }; };
    set(a, true); set(b, false);
    win.eval(readFileSync(new URL('../extension/fiber.js', import.meta.url), 'utf8'));
    win.eval(readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8'));
    const api = (win as any).CLF_DOM;
    expect((await api.pluginRefreshView(connectorName, current, appId, 'plugins'))?.refresh.id).toBe('a');
    connector.actions = current.map(({name, description, inputSchema}) => ({name, description, params: inputSchema})) as any;
    set(a, false); set(b, true);
    expect((await api.pluginRefreshView(connectorName, current, appId, 'plugins'))).toMatchObject({ tools: current, refresh: b });
    expect(a.hasAttribute('data-clf-plugin-refresh')).toBe(false);
    expect(b.hasAttribute('data-clf-plugin-refresh')).toBe(true);
    set(b, false);
    expect((await api.pluginRefreshView(connectorName, current, appId, 'plugins'))).toMatchObject({ tools: current, refresh: null });
    expect(b.hasAttribute('data-clf-plugin-refresh')).toBe(false);
  } finally { dom.window.close(); }
});
