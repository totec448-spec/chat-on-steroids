import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const handler = source.slice(source.indexOf('  async model_catalog('), source.indexOf('  async load_failure('));
const nonce = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
function harness() {
  const call = vi.fn(async () => ({ ok: true }));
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
