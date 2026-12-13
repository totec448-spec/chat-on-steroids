import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initDurableStore, resetDurableForTests, readDurable } from '../src/main/durable.js';
import { claimPluginRefresh, failPluginRefresh, pendingPluginRefreshes, publishPluginSurface, requestPluginRefreshes, resetPluginRefreshForTests, setPluginRefreshTunnelGraceForTests } from '../src/main/plugin-refresh.js';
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
