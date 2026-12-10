import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';

/**
 * #2356: the extension worker inside the app's own browser asks the app for its instance proof over the worker's channel and
 * sends it on its polls. A copy running in an ordinary browser has no such channel and sends nothing.
 */
const source = readFileSync('extension/background.js', 'utf8');
const start = source.indexOf(' * The proof the app minted for this worker');
const code = source.slice(start - 4, source.indexOf('\n/**\n * Finds the app, preferring the port that worked last time.', start));

function headers(worker: unknown) {
  const context = vm.createContext({
    chrome: { runtime: { getManifest: () => ({ version: '9.9.9' }) } },
    BRIDGE_PROTOCOL: 7, workerStampValue: '', browserId: 'b', ...(worker ? { __cosBrowserWorker: worker } : {})
  });
  return vm.runInContext(`${code}\n({ versionHeaders })`, context) as { versionHeaders: () => Record<string, string> };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

it('sends the proof the app handed this worker, once it has it', async () => {
  const call = vi.fn(async () => 'proof-1');
  const { versionHeaders } = headers({ call });
  expect(versionHeaders()['x-extension-instance']).toBeUndefined();
  expect(versionHeaders()['x-extension-host']).toBe('cos');
  await settle();
  expect(versionHeaders()['x-extension-instance']).toBe('proof-1');
  expect(call).toHaveBeenCalledTimes(1);
  expect(call).toHaveBeenCalledWith('cos.workerInstance', []);
});

it('asks again after the app has not answered, and asks once at a time', async () => {
  const call = vi.fn().mockRejectedValueOnce(new Error('No handler registered')).mockResolvedValue('proof-2');
  const { versionHeaders } = headers({ call });
  versionHeaders(); versionHeaders();
  expect(call).toHaveBeenCalledTimes(1);
  await settle();
  expect(versionHeaders()['x-extension-instance']).toBeUndefined();
  await settle();
  expect(versionHeaders()['x-extension-instance']).toBe('proof-2');
});

it('ignores a reply that is not a string', async () => {
  const { versionHeaders } = headers({ call: async () => ({ ok: true }) });
  versionHeaders(); await settle();
  expect(versionHeaders()['x-extension-instance']).toBeUndefined();
});

it('sends nothing in an ordinary browser', async () => {
  const { versionHeaders } = headers(undefined);
  versionHeaders(); await settle();
  expect(versionHeaders()).toMatchObject({ 'x-extension-host': 'browser' });
  expect(versionHeaders()).not.toHaveProperty('x-extension-instance');
});
