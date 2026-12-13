import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initDurableStore, resetDurableForTests, readDurable } from '../src/main/durable.js';
import { claimPluginRefresh, failPluginRefresh, pendingPluginRefreshes, publishPluginSurface, rearmPluginRefresh, requestPluginRefreshes, resetPluginRefreshForTests, setPluginRefreshTunnelGraceForTests } from '../src/main/plugin-refresh.js';
import { APP_VERSION } from '../src/main/version.js';
import { makeTempDir, removeTempDir } from './helpers.js';
const name = 'Chat On Steroids Plugins', appId = 'asdk_app_deferred_fixture';
const a = [{ name: 'fixture', description: 'A', inputSchema: { type: 'object' } }];
const b = [{ ...a[0]!, description: 'B' }];
let directory: string;
beforeEach(async () => {
  resetPluginRefreshForTests(); setPluginRefreshTunnelGraceForTests(0);
  resetDurableForTests(); directory = await makeTempDir(); initDurableStore(directory);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
});
afterEach(async () => {
  resetPluginRefreshForTests(); vi.useRealTimers(); resetDurableForTests();
  await removeTempDir(directory);
});
const publish = (tools: typeof a) => publishPluginSurface('plugins', name, APP_VERSION, '', tools);
it.each([false, true])('never revives explicit authority for an abandoned settling publication (restart=%s)', async restart => {
  publish(a);
  const first = (await pendingPluginRefreshes())[0]!;
  expect(await claimPluginRefresh({ ...first, appId, connectorName: name, tools: b })).toBe(true);
  await failPluginRefresh({ id: first.id, error: 'Not confirmed' });
  publish(b);
  await requestPluginRefreshes(APP_VERSION, ['plugins']);
  if (restart) {
    resetPluginRefreshForTests();
    publish(b);
  } else {
    publish(a);
    vi.advanceTimersByTime(20_000);
    expect(await pendingPluginRefreshes(false)).toEqual([]);
    expect((await readDurable('plugin-refresh') as any[])[0]).toMatchObject({ attempted: true, schemaId: first.schemaId });
    publish(b);
  }
  vi.advanceTimersByTime(20_000);
  expect(await pendingPluginRefreshes(false)).toEqual([]);
  const automatic = (await pendingPluginRefreshes())[0]!;
  expect(await claimPluginRefresh({ ...automatic, appId, connectorName: name, tools: a }, false)).toBe(false);
});

it('revokes an explicit request after its carried publication goes away and returns', async () => {
  publish(a);
  const initial = (await pendingPluginRefreshes())[0]!;
  publish(b);
  await requestPluginRefreshes(APP_VERSION, ['plugins']);
  vi.advanceTimersByTime(20_000);
  const carried = (await pendingPluginRefreshes(false))[0]!;
  expect(carried.schemaId).not.toBe(initial.schemaId);
  expect(carried.id).not.toBe(initial.id);

  publish([{ ...a[0]!, description: 'C' }]);
  publish(b);
  vi.advanceTimersByTime(20_000);
  expect(await pendingPluginRefreshes(false)).toEqual([]);
  const lateClaim = { ...carried, appId, connectorName: name, tools: a };
  expect(await claimPluginRefresh(lateClaim, false)).toBe(false);
  expect(await claimPluginRefresh(lateClaim)).toBe(false);
  expect(await failPluginRefresh({ id: carried.id, error: 'Late receipt' })).toBe(false);
  const automatic = (await pendingPluginRefreshes())[0]!;
  expect(automatic.id).not.toBe(carried.id);
  expect(await claimPluginRefresh({ ...lateClaim, id: automatic.id })).toBe(true);
});

it('keeps a carried explicit grant bound when Retry replaces its receipt', async () => {
  publish(a);
  await pendingPluginRefreshes();
  publish(b);
  await requestPluginRefreshes(APP_VERSION, ['plugins']);
  vi.advanceTimersByTime(20_000);
  const first = (await pendingPluginRefreshes(false))[0]!;
  expect(await failPluginRefresh({ id: first.id, error: 'Unreadable fixture' })).toBe(true);
  expect(await rearmPluginRefresh('plugins')).toBe(true);
  const retry = (await pendingPluginRefreshes(false))[0]!;
  expect(retry).toMatchObject({ schemaId: first.schemaId });
  expect(retry.id).not.toBe(first.id);
  expect(await claimPluginRefresh({ ...retry, appId, connectorName: name, tools: a }, false)).toBe(true);
});
