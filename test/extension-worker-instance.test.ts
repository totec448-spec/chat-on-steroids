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
  return vm.runInContext(`${code}\n({ versionHeaders, workerInstanceHeaders })`, context) as
    { versionHeaders: () => Record<string, string>; workerInstanceHeaders: (path: string) => Record<string, string> };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

it('sends the proof the app handed this worker on browser-control requests, once it has it', async () => {
  const call = vi.fn(async () => 'proof-1');
  const { workerInstanceHeaders, versionHeaders } = headers({ call });
  expect(workerInstanceHeaders('/browser-control')).toEqual({});
  expect(versionHeaders()['x-extension-host']).toBe('cos');
  await settle();
  expect(workerInstanceHeaders('/browser-control')).toEqual({ 'x-extension-instance': 'proof-1' });
  expect(call).toHaveBeenCalledTimes(1);
  expect(call).toHaveBeenCalledWith('cos.workerInstance', []);
});

it('never sends the proof to discovery, pairing or any other route, so a listener that only answers /hello never sees it', async () => {
  const { workerInstanceHeaders, versionHeaders } = headers({ call: async () => 'proof-1' });
  workerInstanceHeaders('/browser-control'); await settle();
  for (const path of ['/hello', '/pair', '/provision', '/presence', '/browser/web-chat-title']) expect(workerInstanceHeaders(path), path).toEqual({});
  expect(versionHeaders()).not.toHaveProperty('x-extension-instance');
});

it('asks again after the app has not answered, and asks once at a time', async () => {
  const call = vi.fn().mockRejectedValueOnce(new Error('No handler registered')).mockResolvedValue('proof-2');
  const { workerInstanceHeaders } = headers({ call });
  workerInstanceHeaders('/browser-control'); workerInstanceHeaders('/browser-control');
  expect(call).toHaveBeenCalledTimes(1);
  await settle();
  expect(workerInstanceHeaders('/browser-control')).toEqual({});
  await settle();
  expect(workerInstanceHeaders('/browser-control')).toEqual({ 'x-extension-instance': 'proof-2' });
});

it('ignores a reply that is not a string', async () => {
  const { workerInstanceHeaders } = headers({ call: async () => ({ ok: true }) });
  workerInstanceHeaders('/browser-control'); await settle();
  expect(workerInstanceHeaders('/browser-control')).toEqual({});
});

it('sends nothing in an ordinary browser', async () => {
  const { workerInstanceHeaders, versionHeaders } = headers(undefined);
  workerInstanceHeaders('/browser-control'); await settle();
  expect(versionHeaders()).toMatchObject({ 'x-extension-host': 'browser' });
  expect(workerInstanceHeaders('/browser-control')).toEqual({});
});
