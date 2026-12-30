import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const handler = source.slice(source.indexOf('  async model_catalog('), source.indexOf('  async load_failure('));
const nonce = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
function harness() {
  const call = vi.fn(async (_path: string, _options: { method: string; body: string }) => ({ ok: true }));
  const target = { nonce, tab: 7, url: 'https://chatgpt.com/?cos-model-catalog=' + nonce, documentId: 'document', navigationEpoch: 1 };
  const tabs = { get: vi.fn(async () => ({ id: 7, url: target.url })) };
  const modelCatalog = vm.runInNewContext(`({ ${handler} }).model_catalog`, {
    chrome: { tabs },
    ownsDocument: () => true,
    currentModelCatalogTarget: async () => target,
    call
  });
  return { call, modelCatalog: modelCatalog as (message: any, sender: any, source: any) => Promise<any>, source: { tab: 7, documentId: 'document', navigationEpoch: 1 } };
}
it('forwards optional skipped version names in the /models body (#2571)', async () => {
  const h = harness();
  expect(await h.modelCatalog({ type: 'model_catalog', nonce, models: [{ id: 'gpt-5-6-sol', label: 'GPT-5.6 Sol', efforts: ['high'] }], error: 'versions_skipped', skippedVersions: ['6.1 Sol'] }, null, h.source)).toEqual({ ok: true });
  expect(h.call).toHaveBeenCalledExactlyOnceWith('/models', {
    method: 'POST',
    body: JSON.stringify({ nonce, models: [{ id: 'gpt-5-6-sol', label: 'GPT-5.6 Sol', efforts: ['high'] }], error: 'versions_skipped', skippedVersions: ['6.1 Sol'] })
  });
});
it('keeps the /models body unchanged when no skipped version names are sent (#2571)', async () => {
  const h = harness();
  expect(await h.modelCatalog({ type: 'model_catalog', nonce, models: null, error: 'picker_unavailable', instantFallback: true }, null, h.source)).toEqual({ ok: true });
  expect(h.call).toHaveBeenCalledExactlyOnceWith('/models', {
    method: 'POST',
    body: JSON.stringify({ nonce, models: null, error: 'picker_unavailable', instantFallback: true })
  });
});
it('trims optional skipped version names before dropping a valid catalog over the body limit (#2571)', async () => {
  const h = harness();
  const label = 'b'.repeat(80), aliasBase = 'c'.repeat(80);
  const models = Array.from({ length: 20 }, (_, i) => ({
    id: 'a'.repeat(75) + String(i).padStart(5, '0'), label, efforts: ['medium'],
    aliases: Array.from({ length: 4 }, (_, j) => aliasBase.slice(0, 75) + String(i * 4 + j).padStart(5, '0'))
  }));
  const skippedVersions = Array.from({ length: 20 }, (_, i) => 'v'.repeat(75) + String(i).padStart(5, '0'));
  const payload = { nonce, models, error: 'versions_skipped' };
  expect(JSON.stringify(payload).length).toBeLessThanOrEqual(12000);
  expect(JSON.stringify({ ...payload, skippedVersions }).length).toBeGreaterThan(12000);
  expect(await h.modelCatalog({ type: 'model_catalog', ...payload, skippedVersions }, null, h.source)).toEqual({ ok: true });
  expect(h.call).toHaveBeenCalledTimes(1);
  const request = h.call.mock.calls[0]?.[1];
  expect(request).toBeDefined();
  const body = JSON.parse(request!.body);
  expect(body.models).toEqual(models);
  expect(body.error).toBe('versions_skipped');
  expect(body.skippedVersions).toEqual(skippedVersions.slice(0, 11));
  expect(request!.body.length).toBeLessThanOrEqual(12000);
});
it('still rejects a catalog that exceeds the body limit without optional names (#2571)', async () => {
  const h = harness();
  const models = Array.from({ length: 20 }, (_, i) => ({
    id: 'a'.repeat(75) + String(i).padStart(5, '0'), label: 'b'.repeat(80), efforts: ['medium'],
    aliases: Array.from({ length: 20 }, (_, j) => 'c'.repeat(75) + String(i * 20 + j).padStart(5, '0'))
  }));
  expect(await h.modelCatalog({ type: 'model_catalog', nonce, models, error: 'versions_skipped', skippedVersions: ['6.1 Sol'] }, null, h.source)).toEqual({ ok: false });
  expect(h.call).not.toHaveBeenCalled();
});
it('omits optional skipped version names when no name prefix fits the remaining body limit (#2571)', async () => {
  const h = harness();
  const models = [{ id: 'gpt-5-6-sol', label: 'GPT-5.6 Sol', efforts: ['high'], aliases: ['d'.repeat(11830)] }];
  const payload = { nonce, models, error: 'versions_skipped' };
  expect(JSON.stringify(payload).length).toBeLessThanOrEqual(12000);
  const skippedVersions = ['v'.repeat(80)];
  expect(JSON.stringify({ ...payload, skippedVersions }).length).toBeGreaterThan(12000);
  expect(await h.modelCatalog({ type: 'model_catalog', ...payload, skippedVersions }, null, h.source)).toEqual({ ok: true });
  expect(h.call).toHaveBeenCalledExactlyOnceWith('/models', { method: 'POST', body: JSON.stringify(payload) });
});
