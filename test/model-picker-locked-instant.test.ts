import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';
import { modelSelectionDiagnostic } from '../src/shared/model-selection-diagnostic.js';

// #2571: with the shared ChatGPT allowance used up, ChatGPT forces the account onto its Instant
// fallback. A reporter read these attributes on the closed picker trigger in that state:
//   data-composer-navigation-target="reasoning"   data-selected-reasoning-effort="medium"
//   data-clf-selected-model="gpt-instant-fallback" data-clf-selected-effort="none"
// The native reasoning control keeps the saved preference (medium) instead of the effective effort
// (none). Model discovery and every selection compared it with the detected effort and refused.

const domSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const fiberSource = readFileSync(new URL('../extension/fiber.js', import.meta.url), 'utf8');
let page: JSDOM;
afterEach(() => { page?.window.close(); vi.useRealTimers(); });

const FALLBACK = 'gpt-instant-fallback';

/** One picker version whose only available lane is the Instant fallback; the thinking lanes are locked. */
function lockedFixture(instantSlug = FALLBACK, nativeEffort: string | null = 'medium') {
  page = new JSDOM('<form><div id="prompt-textarea" contenteditable="true"></div><div data-testid="composer-trailing-actions"><button type="button" aria-haspopup="menu">Instant</button><button data-testid="send-button">Send</button></div></form>', { url: 'https://chatgpt.com/c/locked', runScripts: 'outside-only' });
  const win = page.window, doc = win.document;
  Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{}]; } });
  win.postMessage = (data: unknown) => queueMicrotask(() => win.dispatchEvent(new win.MessageEvent('message', { data, source: win as unknown as Window, origin: win.location.origin })));
  const choice = (bucket: number, modelSlug: string, modelLane: string, thinkingEffort: string, available: boolean) => ({ bucket, modelSlug, thinkingEffort,
    availability: { status: available ? 'available' : 'upgrade_required' },
    category: { modelLane, shortLabel: modelLane === 'instant' ? 'Instant' : '5.6 Sol' } });
  const versions = [{ id: 'latest', displayTextForIntelligence: 'Current', enabled: true }];
  const selections = [choice(1, instantSlug, 'instant', 'min', true), choice(2, 'gpt-5-6-thinking', 'thinking', 'standard', false), choice(3, 'gpt-5-6-thinking', 'thinking', 'extended', false)];
  const state = { bucketSelections: selections, currentBucket: 1, selectedVersionEntry: versions[0]!, currentSelection: selections[0]! };
  const props = { modelsData: { versions }, composerIntelligencePickerState: state, modelSwitcherDenialsBySlug: {} };
  const trigger = doc.querySelector('button')!;
  trigger.setAttribute('data-composer-navigation-target', 'reasoning');
  if (nativeEffort !== null) trigger.setAttribute('data-selected-reasoning-effort', nativeEffort);
  (trigger as any).__reactFiber$test = { memoizedProps: props, return: null };
  const actions = vi.fn();
  const render = () => {
    let panel = doc.querySelector('[data-testid="composer-intelligence-picker-content"]') as HTMLElement;
    if (!panel) { panel = doc.createElement('div'); panel.dataset.testid = 'composer-intelligence-picker-content'; doc.body.append(panel); }
    (panel as any).__reactFiber$test = { memoizedProps: props, return: null };
    panel.innerHTML = '<div role="menuitem" aria-expanded="false">Select model</div><div role="menuitem" aria-keyshortcuts="ArrowLeft ArrowRight" aria-label="Power"></div>';
    panel.querySelector('[aria-keyshortcuts]')!.addEventListener('keydown', () => { actions('effort'); });
  };
  trigger.addEventListener('keydown', event => { if (event.key === 'Enter') render(); });
  doc.addEventListener('keydown', event => {
    if (event.key === 'Escape') doc.querySelector('[data-testid="composer-intelligence-picker-content"]')?.remove();
  });
  win.eval(fiberSource); win.eval(domSource);
  return { api: (win as any).CLF_DOM, trigger, state, props, selections, actions, doc };
}
const panelOpen = () => page.window.document.querySelector('[data-testid="composer-intelligence-picker-content"]');

it('reads the reporter\'s exact trigger attributes after a picker read', async () => {
  const f = lockedFixture();
  await f.api.inspectModelSettings(); // The MAIN-world read stamps the trigger.
  expect(f.trigger.getAttribute('data-clf-selected-model')).toBe(FALLBACK);
  expect(f.trigger.getAttribute('data-clf-selected-effort')).toBe('none');
  expect(f.trigger.getAttribute('data-selected-reasoning-effort')).toBe('medium');
  expect(f.trigger.getAttribute('data-clf-picker-route')).toBe('/c/locked');
});

it('discovers the Instant fallback instead of failing restore_failed, and names the decision', async () => {
  const f = lockedFixture(), failures: string[] = [];
  expect(await f.api.inspectModelSettings(() => true, (reason: string) => failures.push(reason)))
    .toEqual([{ id: FALLBACK, label: 'Instant', efforts: ['none'], aliases: [FALLBACK], legacyPickerRows: [{row:'cos-row-41704246',label:'Current',effort:'none',providerModel:FALLBACK}] }]);
  expect(failures).toEqual(['instant_fallback']);
  expect(f.state.currentBucket).toBe(1);
  expect(panelOpen()).toBeNull();
  expect(f.actions).not.toHaveBeenCalled();
});

it.each([
  ['the model and effort', FALLBACK, 'none'],
  ['the effort alone', null, 'none'],
  ['the model alone', FALLBACK, null]
] as const)('confirms the shown Instant fallback for a request of %s without opening the picker', async (_name, model, effort) => {
  const f = lockedFixture(), reports: unknown[] = [], opened = vi.fn();
  f.trigger.addEventListener('keydown', opened);
  expect(await f.api.selectModelSettings(model, effort, () => true, (record: unknown) => reports.push(record))).toBe(true);
  expect(opened).not.toHaveBeenCalled();
  expect(panelOpen()).toBeNull();
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'confirmed', resolved: { model: FALLBACK, effort: 'none' }, lockedFallback: true });
});

it('confirms the shown Instant fallback after closing an opened picker too', async () => {
  const f = lockedFixture(), reports: unknown[] = [];
  f.trigger.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter' }));
  expect(panelOpen()).not.toBeNull();
  expect(await f.api.selectModelSettings(FALLBACK, 'none', () => true, (record: unknown) => reports.push(record))).toBe(true);
  expect(panelOpen()).toBeNull();
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'confirmed', closed: true, lockedFallback: true });
});

it('writes no locked-fallback mark when the native control agrees with none', async () => {
  const f = lockedFixture(FALLBACK, 'none'), reports: unknown[] = [], failures: string[] = [];
  expect(await f.api.selectModelSettings(FALLBACK, 'none', () => true, (record: unknown) => reports.push(record))).toBe(true);
  expect(reports.at(-1)).not.toHaveProperty('lockedFallback');
  expect(await f.api.inspectModelSettings(() => true, (reason: string) => failures.push(reason))).toHaveLength(1);
  expect(failures).toEqual([]);
});

// The safeguards stay: only this exact fallback lane is excused from the native value.
it('still refuses an ordinary Instant lane whose native reasoning control says Medium', async () => {
  const f = lockedFixture('gpt-6-instant'), failures: string[] = [], reports: unknown[] = [];
  expect(await f.api.inspectModelSettings(() => true, (reason: string) => failures.push(reason))).toBeNull();
  expect(failures).toContain('restore_failed');
  expect(await f.api.selectModelSettings('gpt-6-instant', 'none', () => true, (record: unknown) => reports.push(record))).toBe(false);
  expect(reports.at(-1)).not.toHaveProperty('lockedFallback');
  expect(panelOpen()).toBeNull();
});

it('does not excuse the fallback model when it is not the Instant lane', async () => {
  const f = lockedFixture();
  f.selections[0]!.category.modelLane = 'thinking'; f.selections[0]!.thinkingEffort = 'extended';
  const failures: string[] = [];
  expect(await f.api.inspectModelSettings(() => true, (reason: string) => failures.push(reason))).toBeNull();
  expect(failures).toContain('restore_failed');
});

it('does not excuse a native control the extension does not own', async () => {
  const f = lockedFixture();
  f.trigger.removeAttribute('data-composer-navigation-target');
  const failures: string[] = [];
  // Without the reasoning marker there is no native proof to compare: the legacy layout path applies.
  expect(await f.api.inspectModelSettings(() => true, (reason: string) => failures.push(reason))).toHaveLength(1);
  expect(failures).toEqual([]);
});

it('never substitutes the fallback for a model or effort the request names', async () => {
  const f = lockedFixture();
  for (const [model, effort] of [['gpt-5-6-thinking', 'high'], ['gpt-5-6-thinking', 'none'], ['gpt-6', 'none']] as const) {
    expect(await f.api.selectModelSettings(model, effort), `${model}/${effort}`).toBe(false);
    expect(f.state.currentBucket).toBe(1);
    expect(panelOpen()).toBeNull();
  }
});

// The existing rounding rule (nearest effort of the same model) is unchanged: the request is not hidden, the
// diagnostic still says High was asked and none was resolved.
it('keeps the existing same-model effort rounding visible in the diagnostic', async () => {
  const f = lockedFixture(), reports: unknown[] = [];
  expect(await f.api.selectModelSettings(FALLBACK, 'high', () => true, (record: unknown) => reports.push(record))).toBe(true);
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ requested: { model: FALLBACK, effort: 'high' }, resolved: { model: FALLBACK, effort: 'none' } });
});

it('still rejects fallback drift while the picker closes', async () => {
  const f = lockedFixture(), doc = page.window.document;
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    f.selections[0]!.modelSlug = 'another-instant';
  });
  f.trigger.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter' }));
  expect(await f.api.selectModelSettings(FALLBACK, 'none')).toBe(false);
  expect(f.api.modelSelectionFailure()).toContain('after closing');
});
