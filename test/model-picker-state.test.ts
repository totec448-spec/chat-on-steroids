import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';
import { modelSelectionDiagnostic } from '../src/shared/model-selection-diagnostic.js';

const domSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const fiberSource = readFileSync(new URL('../extension/fiber.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
let page: JSDOM;
afterEach(() => { page?.window.close(); vi.useRealTimers(); });
it('reveals the native New Chat control through the compact sidebar before reuse', async () => {
  page = new JSDOM('<button data-testid="open-sidebar-button" aria-expanded="false" aria-controls="stage-popover-sidebar">Menu</button>', { url: 'https://chatgpt.com/c/existing', runScripts: 'outside-only' });
  Object.defineProperty(page.window.HTMLElement.prototype, 'getClientRects', { value: () => [{}] });
  page.window.eval(domSource);
  const button = page.window.document.querySelector('button')!;
  const click = vi.fn(() => {
    button.setAttribute('aria-expanded', 'true');
    const sidebar = page.window.document.createElement('aside'); sidebar.id = 'stage-popover-sidebar';
    sidebar.innerHTML = '<a data-testid="create-new-chat-button" data-sidebar-item="true" href="/">New Chat</a>';
    page.window.document.body.append(sidebar);
  });
  button.addEventListener('click', click);
  const api = (page.window as any).CLF_DOM;
  expect(await api.newChatControl(() => false)).toBeNull(); expect(click).not.toHaveBeenCalled();
  const control = await api.newChatControl();
  expect(control?.getAttribute('data-testid')).toBe('create-new-chat-button');
  expect(click).toHaveBeenCalledTimes(1);
});
it('switches the observed Work surface to Chat once without relying on translated labels', async () => {
  page = new JSDOM('<button role="radio" data-tpp-toggle-value="chatgpt" aria-checked="false">Unterhaltung</button><button role="radio" data-tpp-toggle-value="work" aria-checked="true">Arbeit</button>', { url: 'https://chatgpt.com/', runScripts: 'outside-only' });
  Object.defineProperty(page.window.HTMLElement.prototype, 'getClientRects', { value: () => [{}] });
  page.window.eval(domSource);
  const chat = page.window.document.querySelector('[data-tpp-toggle-value="chatgpt"]')!;
  const click = vi.fn(() => {
    chat.setAttribute('aria-checked', 'true');
    page.window.document.querySelector('[data-tpp-toggle-value="work"]')!.setAttribute('aria-checked', 'false');
  });
  chat.addEventListener('click', click);
  const api = (page.window as any).CLF_DOM;
  expect(await api.prepareChatModelSurface(() => false)).toBe(false); expect(click).not.toHaveBeenCalled();
  expect(await api.prepareChatModelSurface()).toBe(true); expect(click).toHaveBeenCalledTimes(1);
  expect(await api.prepareChatModelSurface()).toBe(true); expect(click).toHaveBeenCalledTimes(1);
});
// Independent expectation for the discovered legacy row provenance.
function nativeLanes(version: string, label: string, providerModel: string, ...efforts: string[]) {
  let n=2166136261;
  for (let i=0;i<version.length;i++) n=Math.imul(n^version.charCodeAt(i),16777619);
  const row='cos-row-'+(n>>>0).toString(16).padStart(8,'0');
  return efforts.map(effort=>({row,label,providerModel,effort}));
}
function fixture(versionCaption = '', closeDelay: number | null = 0, retained = false, portal = false, nativeCaptions = false, checkedSlider = false) {
  page = new JSDOM('<form><div id="prompt-textarea" contenteditable="true"></div><div data-testid="composer-trailing-actions"><button type="button" aria-haspopup="menu">Denkaufwand</button><button data-testid="send-button">Senden</button></div></form>', { url: 'https://chatgpt.com/', runScripts: 'outside-only' });
  const win = page.window, doc = win.document;
  Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{}]; } });
  win.postMessage = (data: unknown) => queueMicrotask(() => win.dispatchEvent(new win.MessageEvent('message', { data, source: win as unknown as Window, origin: win.location.origin })));
  const choice = (bucket: number, modelSlug: string, thinkingEffort: string, available = true) => ({ bucket, modelSlug, thinkingEffort,
    availability: { status: available ? 'available' : 'upgrade_required' },
    category: { modelLane: modelSlug.endsWith('pro') ? 'pro' : 'thinking', shortLabel: modelSlug.startsWith('future') ? 'Neues Modell' : modelSlug.endsWith('pro') ? '6 Pro' : '5.6 Sol' } });
  const versions = [{ id: 'latest', displayTextForIntelligence: 'Aktuell', enabled: true }, { id: 'future', displayTextForIntelligence: 'Neues Modell', enabled: true }];
  const selections = [[choice(1, 'gpt-5-6-thinking', 'standard'), choice(2, 'gpt-5-6-thinking', 'extended'), choice(3, 'gpt-6-pro', 'standard', false)],
    [choice(10, 'future-model', 'low'), choice(11, 'future-model', 'ultra')]];
  const state = { bucketSelections: selections[0]!, currentBucket: 2, selectedVersionEntry: versions[0]!, currentSelection: selections[0]![1]! };
  const props = { modelsData: { versions }, composerIntelligencePickerState: state, modelSwitcherDenialsBySlug: {}, conversation: { privateSecret: 'must-never-cross' } };
  const trigger = doc.querySelector('button')!;
  (trigger as any).__reactFiber$test = { memoizedProps: props, return: null };
  const actions = vi.fn();
  let frozen = false;
  const unreachable = new Set<string>(), disabled = new Set<string>();
  const render = () => {
    let panel = doc.querySelector('[data-testid="composer-intelligence-picker-content"]') as HTMLElement;
    if (!panel) { panel = doc.createElement('div'); panel.dataset.testid = 'composer-intelligence-picker-content'; doc.body.append(panel); }
    (panel as any).__reactFiber$test = { memoizedProps: props, return: null };
    doc.querySelector('#older-list')?.remove();
    panel.innerHTML = '<div role="menuitem" aria-expanded="false">Modell auswählen</div><div role="menuitem" aria-keyshortcuts="ArrowLeft ArrowRight" aria-label="Leistung"></div>';
    if(nativeCaptions) {
      const row = panel.querySelector('[aria-expanded]')!; row.setAttribute('aria-label','Välj modell');
      row.textContent = 'Modell ' + state.currentBucket + ' · Nivå ' + state.currentSelection.thinkingEffort;
      const slider=panel.querySelector('[aria-keyshortcuts]')!;
      slider.setAttribute('data-reasoning-slider','true');
      slider.innerHTML = '<span role="slider" aria-valuemin="0" aria-valuemax="'+(state.bucketSelections.length-1)+'" aria-valuenow="'+state.bucketSelections.findIndex(c=>c.bucket===state.currentBucket)+'"></span>';
    }
    panel.querySelector('[aria-expanded]')!.addEventListener('click', () => {
      panel.innerHTML = '';
      const older = doc.createElement('div'); older.id = 'older-list'; older.setAttribute('role','menu'); older.hidden = true;
      if (portal) {
        const control=doc.createElement('div'); control.setAttribute('role','menuitem');control.setAttribute('aria-haspopup','menu');control.setAttribute('aria-controls',older.id);
        control.addEventListener('keydown', e => { if(e.key==='ArrowRight'){control.setAttribute('aria-expanded','true');older.hidden=false;} });
        panel.append(control); panel.after(older);
      }
      for (const version of versions) {
        if (unreachable.has(version.id)) continue;
        const row = doc.createElement('div'); row.setAttribute('role', 'menuitemradio');
        if (retained || checkedSlider) row.setAttribute('aria-checked', String(state.selectedVersionEntry === version));
        if (disabled.has(version.id)) row.setAttribute('aria-disabled', 'true');
        const content = doc.createElement('div'), heading = doc.createElement('div'), name = doc.createElement('div');
        name.textContent = version.displayTextForIntelligence; heading.append(name); content.append(heading); row.append(content);
        if (versionCaption) { const caption = doc.createElement('div'); caption.textContent = versionCaption; content.append(caption); }
        row.addEventListener('keydown', event => { if (event.key !== 'Enter') return; actions('version'); if (frozen) return;
          state.selectedVersionEntry = version; state.bucketSelections = selections[versions.indexOf(version)]!;
          state.currentBucket = state.bucketSelections[0]!.bucket; state.currentSelection = state.bucketSelections[0]!; render();
          if (retained && version !== versions[0]) (panel.querySelector('[aria-expanded]') as HTMLElement)?.click(); }); (portal && version !== versions[0] ? older : panel).append(row);
      }
    });
    panel.querySelector('[aria-keyshortcuts]')!.addEventListener('keydown', (event: any) => {
      actions('effort'); if (frozen) return;
      const at = state.bucketSelections.findIndex(c => c.bucket === state.currentBucket) + (event.key === 'ArrowRight' ? 1 : -1);
      if (!state.bucketSelections[at]) return;
      state.currentBucket = state.bucketSelections[at]!.bucket; state.currentSelection = state.bucketSelections[at]!; render();
    });
  };
  trigger.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      render();
      if (retained && state.selectedVersionEntry !== versions[0]) (doc.querySelector('[aria-expanded]') as HTMLElement)?.click();
    }
  });
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || closeDelay === null) return;
    const close = () => doc.querySelector('[data-testid="composer-intelligence-picker-content"]')?.remove();
    if (closeDelay) win.setTimeout(close, closeDelay); else close();
  });
  win.eval(fiberSource); win.eval(domSource);
  return { api: (win as any).CLF_DOM, state, props, selections, versions, actions, unreachable, disabled, freeze: () => { frozen = true; } };
}
it('confirms the exact selected pair without moving through other model versions', async () => {
  const f = fixture('', 30);
  f.freeze(); // Unrelated version changes cannot be completed by this native owner.
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(true);
  expect(f.actions).not.toHaveBeenCalled();
  expect(f.state.currentBucket).toBe(2);
  expect(page.window.document.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
});
it('collects the complete catalog during an already required selection without extra picker actions', async () => {
  const baseline = fixture();
  expect(await baseline.api.selectModelSettings('future-model', 'ultra')).toBe(true);
  const actions = baseline.actions.mock.calls.slice();
  page.window.close();
  const f = fixture(), catalog = vi.fn();
  expect(await f.api.selectModelSettings('future-model', 'ultra', () => true, undefined, catalog)).toBe(true);
  expect(f.actions.mock.calls).toEqual(actions);
  expect(catalog).toHaveBeenCalledExactlyOnceWith([
    { id: 'gpt-5-6-thinking', label: 'GPT-5.6 Sol', efforts: ['medium', 'high'], aliases: ['gpt-5-6-thinking'], legacyPickerRows: nativeLanes('latest','Aktuell','gpt-5-6-thinking','medium','high') },
    { id: 'future-model', label: 'Neues Modell', efforts: ['low', 'ultra'], aliases: ['future-model'], legacyPickerRows: nativeLanes('future','Neues Modell','future-model','low','ultra') }
  ]);
});
it('never opens the picker solely to collect a catalog for an already confirmed selection', async () => {
  const f = fixture(), catalog = vi.fn(), opened = vi.fn();
  page.window.document.querySelector('button')!.addEventListener('keydown', opened);
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high', () => true, undefined, catalog)).toBe(true);
  expect(opened).not.toHaveBeenCalled(); expect(catalog).not.toHaveBeenCalled();
});
it.each(['effort', 'model'] as const)('does not enumerate solely to collect a catalog for a direct opening-version %s selection', async kind => {
  const f = fixture(), catalog = vi.fn(), reports: unknown[] = [];
  f.unreachable.add('latest');
  if (kind === 'model') f.selections[0]![2]!.availability = { status: 'available' };
  expect(await f.api.selectModelSettings(kind === 'model' ? 'gpt-6-pro' : 'gpt-5-6-thinking', kind === 'model' ? null : 'medium', () => true, (value: unknown) => reports.push(value), catalog)).toBe(true);
  expect(f.actions).not.toHaveBeenCalledWith('version');
  expect(reports).not.toContainEqual(expect.objectContaining({ phase: 'enumerate-version' }));
  expect(catalog).not.toHaveBeenCalled();
});
it('does not collect a catalog when native selection fails after closing', async () => {
  const f = fixture(), catalog = vi.fn();
  page.window.document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { f.state.currentBucket = 10; f.state.currentSelection = f.selections[1]![0]!; }
  });
  expect(await f.api.selectModelSettings('future-model', 'ultra', () => true, undefined, catalog)).toBe(false);
  expect(catalog).not.toHaveBeenCalled();
});
// #1086 (2.1.41, Windows VM): worker tabs open with the model in their address and ChatGPT applies
// it, but the picker was opened anyway to prove it. In a hidden, throttled worker tab its closing
// animation never finished, its focus scope hid the composer, and every worker failed with
// "ChatGPT never re-exposed a usable composer after model selection".
it('confirms an already selected pair from the page\'s own state without opening the picker', async () => {
  const f = fixture('', null); // Escape never closes it, as in a tab that draws no frames.
  const opened = vi.fn();
  page.window.document.querySelector('button')!.addEventListener('keydown', event => { if (event.key === 'Enter') opened(); });
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(true);
  expect(opened).not.toHaveBeenCalled();
  expect(page.window.document.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
  // A different request still goes through the picker.
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'medium')).toBe(false);
  expect(opened).toHaveBeenCalled();
});
it('does not treat an exact but denied current choice as selection proof', async () => {
  const f = fixture();
  f.props.modelSwitcherDenialsBySlug = { 'gpt-5-6-thinking': true };
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(false);
});
it('waits for the model picker to close before allowing composer insertion', async () => {
  const f = fixture('', 30);
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(true);
  expect(page.window.document.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
});
it.each([false, true])('releases native hidden-window Presence and reopens a retained closed menu (retained=%s)', async retained => {
  const f = fixture('', null), win = page.window, doc = win.document;
  const nativeStyle = doc.createElement('style');
  nativeStyle.textContent = '[role="menu"] { animation: picker-exit 320ms; }';
  doc.head.append(nativeStyle);
  const trigger = doc.querySelector('button')!;
  const opens = vi.fn();
  trigger.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    opens();
    const panel = doc.querySelector('[data-testid="composer-intelligence-picker-content"]')!;
    let menu = panel.closest('[role="menu"]');
    if (!menu) { menu = doc.createElement('div'); menu.setAttribute('role', 'menu'); doc.body.append(menu); menu.append(panel); }
    menu.setAttribute('data-state', 'open');
  });
  if (retained) {
    trigger.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter' }));
    doc.querySelector('[role="menu"]')!.setAttribute('data-state', 'closed');
    opens.mockClear();
  }
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const menu = doc.querySelector('[role="menu"]')!;
    menu.setAttribute('data-state', 'closed');
    // Native Presence unmounts immediately without an animation; a hidden page
    // cannot supply the animationend which otherwise releases its focus scope.
    if (win.getComputedStyle(menu).animation === 'none') menu.remove();
  });
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(true);
  // Already selected and no menu left behind: the page's own state proves it, nothing opens (#1086).
  // A retained closed menu still hides the composer, so that one is reopened and released.
  expect(opens).toHaveBeenCalledTimes(retained ? 1 : 0);
  expect(doc.querySelector('[role="menu"]')).toBeNull();
  expect([...doc.querySelectorAll('style')]).toEqual([nativeStyle]);
});
/**
 * An effort the account no longer offers resolves to the nearest one it does.
 *
 * ChatGPT's newer picker replaced its effort ladder: measured on 2026-09-26, the thinking models
 * offer `medium`, `high` and `max`, and `xhigh` is gone. A saved `multiAgent.defaultReasoning = xhigh`
 * therefore matched nothing and every worker spawn failed outright — three in one homelab run.
 *
 * Nearest by position in the vocabulary, ties upward. Here the model offers `low` and `ultra`:
 * `xhigh` sits two steps below `ultra` and three above `low`, so it lands on `ultra`; `medium` sits
 * one step above `low`, so it lands there. A model the account does not offer still refuses —
 * choosing a different model is not a rounding decision.
 */
it.each([['xhigh', 11], ['medium', 10]] as const)('selects the nearest offered effort when %s is not offered', async (effort, bucket) => {
  const f = fixture('', 0);
  expect(await f.api.selectModelSettings('future-model', effort), `${effort} refused instead of rounded`).toBe(true);
  expect(f.state.currentBucket).toBe(bucket);
});
// CodeRabbit on #1972: an effort-only request (a wake keeps the chat's model) never moves to another
// model that happens to offer that effort; it rounds within the current model.
it('keeps an effort-only request on the current model', async () => {
  const f = fixture('', 0);
  expect(await f.api.selectModelSettings(null, 'ultra')).toBe(true);
  expect(f.state.selectedVersionEntry.id).toBe('latest');
  expect(f.state.currentSelection.modelSlug).toBe('gpt-5-6-thinking');
});
it('still refuses a model the account does not offer, whatever the effort', async () => {
  const f = fixture('', 0);
  expect(await f.api.selectModelSettings('no-such-model', 'high')).toBe(false);
});
// #2085: "could not be confirmed" for every worker said nothing about which step failed or what the picker
// offered. The reason names both, and a success clears it.
it('says why a selection was not confirmed, with what the picker offers, and clears it on success', async () => {
  const f = fixture('', 0);
  expect(await f.api.selectModelSettings('no-such-model', 'high')).toBe(false);
  const why = f.api.modelSelectionFailure();
  expect(why).toContain('model no-such-model with high is not offered');
  // CodeRabbit on #2137: models of every version read are listed, not only the open one's.
  expect(why).toMatch(/the picker offers .*future-model:/);
  expect(why).toMatch(/the picker offers .*gpt-5-6-thinking:/);
  expect(why.length).toBeLessThan(260);
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(true);
  expect(f.api.modelSelectionFailure()).toBe('');
});
// atsu6 on #2085: with the picker already open on the requested pair and unable to close, the early return
// gave no reason.
it('reports the close failure when the open picker already has the requested pair', async () => {
  const f = fixture('', null);
  page.window.document.querySelector('button')!.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(false);
  expect(f.api.modelSelectionFailure()).toContain('the picker did not close');
});
it('says the picker retained its focus trap when the selection cannot close it', async () => {
  const f = fixture('', null);
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(false);
  expect(f.api.modelSelectionFailure()).toBe('the picker did not close');
});

// #2085: provider selection can change *during* native Escape. The menu-close
// boolean is not sufficient evidence for either of the two success paths.
it.each(['model', 'effort'] as const)('rejects %s drift while closing an already selected picker', async drift => {
  const f = fixture(), doc = page.window.document;
  doc.querySelector('button')!.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter' }));
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (drift === 'model') f.selections[0]![1]!.modelSlug = 'another-thinking';
    else { f.state.currentBucket = 1; f.state.currentSelection = f.selections[0]![0]!; }
  });
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(false);
  expect(f.api.modelSelectionFailure()).toContain('after closing');
});
it.each(['model', 'effort'] as const)('rejects %s drift while closing after selecting another version', async drift => {
  const f = fixture(), doc = page.window.document;
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (drift === 'model') f.selections[1]![1]!.modelSlug = 'another-thinking';
    else { f.state.currentBucket = 10; f.state.currentSelection = f.selections[1]![0]!; }
  });
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(false);
  expect(f.api.modelSelectionFailure()).toContain('after closing');
});
it('rejects success when the post-close picker state becomes unreadable', async () => {
  const f = fixture(), doc = page.window.document;
  doc.addEventListener('keydown', event => {
    if (event.key === 'Escape') (f.props as any).composerIntelligencePickerState = null;
  });
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(false);
  expect(f.api.modelSelectionFailure()).toContain('after closing');
});
// A route-owned native reasoning trigger provides independent machine evidence:
// Fiber can keep High while the native control changes to Medium.
function nativeReasoningTrigger() {
  const trigger = page.window.document.querySelector<HTMLButtonElement>('form button')!;
  trigger.setAttribute('data-composer-navigation-target', 'reasoning');
  trigger.setAttribute('data-selected-reasoning-effort', 'high');
  return trigger;
}
it.each([['en', 'Medium'], ['ru', 'Средний']] as const)('does not passively confirm Fiber High against an owned native Medium (%s)', async (lang, caption) => {
  const f = fixture(), doc = page.window.document, trigger = nativeReasoningTrigger();
  doc.documentElement.lang = lang;
  trigger.textContent = caption;
  trigger.setAttribute('data-selected-reasoning-effort', 'medium');
  const diagnostics: unknown[] = [];
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high', () => true,
    (record: unknown) => diagnostics.push(record))).toBe(false);
  expect(trigger.getAttribute('data-clf-picker-route')).toBe(page.window.location.pathname);
  expect(f.state.currentSelection.thinkingEffort).toBe('extended');
  expect(modelSelectionDiagnostic.parse(diagnostics.at(-1))).toMatchObject({ outcome: 'failed', failure: 'changed', failedPhase: 'close', closed: true, selected: { model: 'gpt-5-6-thinking', effort: 'high' }, after: { model: 'gpt-5-6-thinking', effort: 'high' } });
  expect(doc.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
});
it('keeps consistent native High on the passive path without opening a picker', async () => {
  const f = fixture('', null), trigger = nativeReasoningTrigger();
  const opened = vi.fn();
  trigger.addEventListener('keydown', opened);
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(true);
  expect(opened).not.toHaveBeenCalled();
  expect(page.window.document.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
});
it('rechecks a contradictory passive selection through the owned picker', async () => {
  const f = fixture(), trigger = nativeReasoningTrigger();
  trigger.setAttribute('data-selected-reasoning-effort', 'medium');
  const opened = vi.fn(() => trigger.setAttribute('data-selected-reasoning-effort', 'high'));
  trigger.addEventListener('keydown', event => { if (event.key === 'Enter') opened(); });
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(true);
  expect(opened).toHaveBeenCalledTimes(1);
  expect(page.window.document.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
});
it('does not forget contradictory passive native evidence when the picker opens', async () => {
  const f = fixture(), trigger = nativeReasoningTrigger();
  trigger.setAttribute('data-selected-reasoning-effort', 'medium');
  trigger.addEventListener('keydown', event => {
    if (event.key === 'Enter') trigger.removeAttribute('data-composer-navigation-target');
  });
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(false);
  expect(f.api.modelSelectionFailure()).toContain('after closing');
});
it.each([false, true])('retains native ownership lost during the first read (open=%s)', async initiallyOpen => {
  const f = fixture(), win = page.window, trigger = nativeReasoningTrigger();
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(true);
  expect(trigger.getAttribute('data-clf-picker-route')).toBe(win.location.pathname);
  trigger.setAttribute('data-selected-reasoning-effort', 'medium');
  if (initiallyOpen) trigger.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter' }));
  const post = win.postMessage;
  let lost = false;
  win.postMessage = (data: any, ...args: any[]) => {
    if (!lost && data?.source === 'clf-picker-ask') {
      lost = true;
      trigger.removeAttribute('data-composer-navigation-target');
    }
    return (post as any).call(win, data, ...args);
  };
  const diagnostics: unknown[] = [];
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high', () => true,
    (record: unknown) => diagnostics.push(record))).toBe(false);
  expect(lost).toBe(true);
  expect(modelSelectionDiagnostic.parse(diagnostics.at(-1))).toMatchObject({ outcome: 'failed', failure: 'changed', failedPhase: 'close', closed: true });
});
it('corroborates native ownership first proved by the final close read', async () => {
  const f = fixture(), win = page.window, doc = win.document;
  const trigger = doc.querySelector('form button')!;
  trigger.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter' }));
  let closed = false, reads = 0;
  doc.addEventListener('keydown', event => { if (event.key === 'Escape') closed = true; });
  const post = win.postMessage;
  win.postMessage = (data: any, ...args: any[]) => {
    if (closed && data?.source === 'clf-picker-ask' && ++reads === 2) {
      trigger.setAttribute('data-composer-navigation-target', 'reasoning');
      trigger.setAttribute('data-selected-reasoning-effort', 'medium');
    }
    return (post as any).call(win, data, ...args);
  };
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(false);
  expect(reads).toBe(2);
  expect(trigger.getAttribute('data-clf-picker-route')).toBe(win.location.pathname);
  expect(f.api.modelSelectionFailure()).toContain('after closing');
});
it('accepts unchanged High when its owned native reasoning trigger survives close', async () => {
  const f = fixture(), doc = page.window.document;
  nativeReasoningTrigger();
  doc.querySelector('form button')!.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter' }));
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(true);
  expect(f.api.modelSelectionFailure()).toBe('');
});
it.each(['medium', 'lost'] as const)('rejects %s native control after close while Fiber stays High', async change => {
  const f = fixture(), doc = page.window.document;
  const trigger = nativeReasoningTrigger();
  trigger.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter' }));
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (change === 'medium') trigger.setAttribute('data-selected-reasoning-effort', 'medium');
    else trigger.removeAttribute('data-composer-navigation-target');
  });
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(false);
  expect(f.api.modelSelectionFailure()).toContain('after closing');
  expect(f.state.currentSelection.thinkingEffort).toBe('extended');
});
it('rejects native reasoning ownership lost during selection before closing the picker', async () => {
  const f = fixture(), doc = page.window.document, trigger = nativeReasoningTrigger();
  const diagnostics: unknown[] = [];
  let lostDuringSelection = false;
  doc.addEventListener('keydown', event => {
    const latest = event.key === 'Enter' && (event.target as HTMLElement).matches?.('[role="menuitemradio"]') &&
      (event.target as HTMLElement).textContent?.includes(f.versions[0]!.displayTextForIntelligence);
    if (event.key !== 'ArrowLeft' && !latest) return;
    trigger.setAttribute('data-selected-reasoning-effort', 'medium');
    trigger.removeAttribute('data-composer-navigation-target');
    lostDuringSelection = true;
  }, true);
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'medium', () => true,
    (record: unknown) => diagnostics.push(record))).toBe(false);
  expect(lostDuringSelection).toBe(true);
  expect(f.state.currentSelection.thinkingEffort).toBe('standard');
  expect(f.api.modelSelectionFailure()).toContain('after closing');
  expect(modelSelectionDiagnostic.parse(diagnostics.at(-1))).toMatchObject({ outcome: 'failed', failure: 'changed' });
});
it('keeps the legacy picker without a previously owned native control usable', async () => {
  const f = fixture();
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'medium')).toBe(true);
  expect(f.state.currentSelection.thinkingEffort).toBe('standard');
});
it('rejects hidden-tab post-close drift after a delayed native menu close', async () => {
  const f = fixture('', 30), doc = page.window.document;
  Object.defineProperty(doc, 'visibilityState', { configurable: true, value: 'hidden' });
  const diagnostics: unknown[] = [];
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    page.window.setTimeout(() => { f.selections[1]![1]!.modelSlug = 'different-thinking'; }, 5);
  });
  expect(await f.api.selectModelSettings('future-model', 'ultra', () => true,
    (record: unknown) => diagnostics.push(record))).toBe(false);
  expect(f.api.modelSelectionFailure()).toContain('after closing');
  expect(modelSelectionDiagnostic.parse(diagnostics.at(-1))).toMatchObject({
    outcome: 'failed', failure: 'changed', visibility: 'hidden'
  });
});
it('accepts a native High-to-Medium transition when both controls agree after close', async () => {
  const f = fixture(), doc = page.window.document, trigger = nativeReasoningTrigger();
  doc.addEventListener('keydown', event => {
    const latest = event.key === 'Enter' && (event.target as HTMLElement).matches?.('[role="menuitemradio"]') &&
      (event.target as HTMLElement).textContent?.includes(f.versions[0]!.displayTextForIntelligence);
    if (event.key === 'ArrowLeft' || latest) trigger.setAttribute('data-selected-reasoning-effort', 'medium');
  }, true);
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'medium')).toBe(true);
  expect(f.state.currentSelection.thinkingEffort).toBe('standard');
  expect(trigger.getAttribute('data-selected-reasoning-effort')).toBe('medium');
});
it('rejects native High drift after choosing Medium even when Fiber remains Medium', async () => {
  const f = fixture(), doc = page.window.document, trigger = nativeReasoningTrigger();
  let beforeClose = '';
  doc.addEventListener('keydown', event => {
    const latest = event.key === 'Enter' && (event.target as HTMLElement).matches?.('[role="menuitemradio"]') &&
      (event.target as HTMLElement).textContent?.includes(f.versions[0]!.displayTextForIntelligence);
    if (event.key === 'ArrowLeft' || latest) trigger.setAttribute('data-selected-reasoning-effort', 'medium');
    if (event.key === 'Escape') {
      beforeClose = trigger.getAttribute('data-selected-reasoning-effort') ?? '';
      trigger.setAttribute('data-selected-reasoning-effort', 'high');
    }
  }, true);
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'medium')).toBe(false);
  expect(beforeClose).toBe('medium');
  expect(f.state.currentSelection.thinkingEffort).toBe('standard');
  expect(f.api.modelSelectionFailure()).toContain('after closing');
});

/*
 * A fixed-tier family exposes only efforts outside the reasoning ladder: a Pro-only
 * family reports `pro` as its sole rung. Asking for a ladder step there has nothing to
 * round to — the family's own tier is the honest resolution, not a refusal.
 */
it('refuses a ladder effort for a Pro-only family instead of substituting its tier', async () => {
  // Saved execution aliases stay exact, effort included (AGENTS.md §13): the app drops an
  // unoffered effort before it asks, so a request that still names one must not run as Pro.
  const f = fixture('', 0);
  const pro = f.selections[0]![2]!;
  pro.availability.status = 'available';
  (pro as Record<string, unknown>).category = { ...pro.category, modelVersion: 'gpt-6-pro', shortLabel: '6' };
  (pro as Record<string, unknown>).modelConfig = { title: '6' };
  expect(await f.api.selectModelSettings('6', 'medium')).toBe(false);
});

it('still refuses a non-ladder effort the family does not offer', async () => {
  const f = fixture('', 0);
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'pro')).toBe(false);
});

it('refuses selection success when the picker retains its focus trap', async () => {
  const f = fixture('', null);
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(false);
  expect(page.window.document.querySelector('[data-testid="composer-intelligence-picker-content"]')).not.toBeNull();
});
it('does not publish a discovered catalog before the picker closes', async () => {
  const f = fixture('', null), failure = vi.fn();
  expect(await f.api.inspectModelSettings(() => true, failure)).toBeNull();
  expect(failure).toHaveBeenCalledWith('picker_close_failed');
});
it('sends Escape inside the picker dialog and waits for its delayed focus-trap removal', async () => {
  const f = fixture('', 10), doc = page.window.document;
  doc.querySelector('button')!.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter' }));
  const panel = doc.querySelector('[data-testid="composer-intelligence-picker-content"]')!;
  const dialog = doc.createElement('div'); dialog.setAttribute('role', 'dialog'); dialog.tabIndex = -1;
  doc.body.append(dialog); dialog.append(panel); dialog.focus();
  const escaped = vi.fn();
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    escaped(); page.window.setTimeout(() => dialog.remove(), 40);
  });
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(true);
  expect(escaped).toHaveBeenCalledTimes(1);
  expect(dialog.isConnected).toBe(false);
});
it('withdraws a confirmed selection if navigation invalidates its picker-close wait', async () => {
  const f = fixture('', 30), doc = page.window.document;
  let current = true;
  doc.addEventListener('keydown', event => { if (event.key === 'Escape') current = false; });
  const diagnostics: unknown[] = [];
  expect(await f.api.selectModelSettings('future-model', 'ultra', () => current,
    (record: unknown) => diagnostics.push(record))).toBe(false);
  expect(modelSelectionDiagnostic.parse(diagnostics.at(-1))).toMatchObject({ outcome: 'failed', failure: 'owner-lost' });
});
it('reads localized nested models and future efforts from account state, excludes locked choices, and restores selection', async () => {
  const f = fixture();
  expect(await f.api.inspectModelSettings()).toEqual([
    { id: 'gpt-5-6-thinking', label: 'GPT-5.6 Sol', efforts: ['medium', 'high'], aliases: ['gpt-5-6-thinking'], legacyPickerRows: nativeLanes('latest','Aktuell','gpt-5-6-thinking','medium','high') },
    { id: 'future-model', label: 'Neues Modell', efforts: ['low', 'ultra'], aliases: ['future-model'], legacyPickerRows: nativeLanes('future','Neues Modell','future-model','low','ultra') }
  ]);
  expect(f.state.selectedVersionEntry.id).toBe('latest'); expect(f.state.currentBucket).toBe(2);
  // Only restore the original High once; discovery never sweeps every power level.
  expect(f.actions.mock.calls.filter(([action]) => action === 'effort')).toHaveLength(1);
});
it.each(['busy', 'busy then idle', 'restore fails', 'ownership lost', 'picker replaced'] as const)('abandons interrupted inspection without publishing and cleans up only its owned picker (%s)', async kind => {
  vi.useFakeTimers();
  const f = fixture(), doc = page.window.document, failure = vi.fn();
  const panel = () => doc.querySelector('[data-testid="composer-intelligence-picker-content"]');
  let inspecting = true, owned = true, interrupted = false;
  const escape = vi.fn();
  doc.addEventListener('keydown', event => { if (event.key === 'Escape') escape(); });
  f.actions.mockImplementation(action => {
    if (action !== 'version') return;
    if (interrupted) { if (kind === 'busy then idle') inspecting = true; return; }
    interrupted = true;
    // Let the native version change finish, then interrupt the inspection.
    queueMicrotask(() => {
      inspecting = false;
      if (kind === 'restore fails') f.freeze();
      if (kind === 'ownership lost') owned = false;
      if (kind === 'picker replaced') {
        const old = panel()!;
        old.replaceWith(old.cloneNode(true));
      }
    });
  });
  const result = f.api.inspectModelSettings(() => inspecting && owned, failure, () => owned);
  await vi.runAllTimersAsync();
  expect(await result).toBeNull();
  expect(interrupted).toBe(true);
  if (kind === 'ownership lost' || kind === 'picker replaced') {
    expect(escape).not.toHaveBeenCalled();
    expect(f.actions.mock.calls).toEqual([['version']]);
    expect(panel()).not.toBeNull();
  } else {
    expect(escape).toHaveBeenCalledTimes(1);
    expect(panel()).toBeNull();
    if (kind === 'busy' || kind === 'busy then idle') {
      expect(f.state.selectedVersionEntry.id).toBe('latest');
      expect(f.state.currentBucket).toBe(2);
    } else expect(failure).toHaveBeenCalledWith('restore_failed');
  }
});
it('rejects an inspection whose restored selection changes when the native picker closes', async () => {
  const f = fixture(), failure = vi.fn();
  page.window.document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { f.state.currentBucket = 1; f.state.currentSelection = f.selections[0]![0]!; }
  });
  expect(await f.api.inspectModelSettings(() => true, failure)).toBeNull();
  expect(failure).toHaveBeenCalledWith('restore_failed');
  expect(page.window.document.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
});
it.each(['medium', 'missing'] as const)('rejects a restored catalog when closed native reasoning is %s despite unchanged Fiber High', async change => {
  const f = fixture(), failure = vi.fn(), trigger = nativeReasoningTrigger();
  page.window.document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (change === 'missing') trigger.removeAttribute('data-selected-reasoning-effort');
    else trigger.setAttribute('data-selected-reasoning-effort', change);
  });
  expect(await f.api.inspectModelSettings(() => true, failure)).toBeNull();
  expect(f.state.currentBucket).toBe(2);
  expect(failure).toHaveBeenCalledWith('restore_failed');
  expect(page.window.document.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
});
it('discovers and selects version rows with the native retirement subtitle, restoring the original power', async () => {
  const f = fixture('Leaving on October 14');
  expect(await f.api.inspectModelSettings()).toHaveLength(2);
  expect(f.state.selectedVersionEntry.id).toBe('latest');
  expect(f.state.currentBucket).toBe(2);
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(true);
  expect(f.state.currentSelection).toMatchObject({ modelSlug: 'future-model', thinkingEffort: 'ultra' });
});
it('keeps catalog identity when an effort-only label replaces the category short name', async () => {
  const f = fixture();
  for (const choice of f.selections[0]!.slice(0, 2)) {
    choice.category.shortLabel = 'High';
    (choice as any).modelConfig = { title: 'GPT-5.6 Sol' };
  }
  expect(await f.api.inspectModelSettings()).toContainEqual({ id: 'gpt-5-6-thinking', label: 'GPT-5.6 Sol', efforts: ['medium', 'high'], aliases: ['gpt-5-6-thinking'], legacyPickerRows: nativeLanes('latest','Aktuell','gpt-5-6-thinking','medium','high') });
});
it.each([['未来模型', '另一个模型'], ['نموذج', 'مختلف']])('does not collapse distinct non-Latin names: %s', async (label, unseen) => {
  const f = fixture();
  for (const choice of f.selections[0]!.slice(0, 2)) choice.category.shortLabel = label;
  expect(await f.api.selectModelSettings(unseen, 'high')).toBe(false);
  expect(f.state.currentSelection.modelSlug).toBe('gpt-5-6-thinking');
  expect(f.state.currentBucket).toBe(2);
});
it('does not treat an effort-only caption as a requested model identity', async () => {
  const f = fixture();
  for (const choice of f.selections[0]!.slice(0, 2)) {
    choice.category.shortLabel = 'High'; (choice as any).modelConfig = { title: 'Actual model' };
  }
  expect(await f.api.selectModelSettings('High', 'high')).toBe(false);
});
it('prefers an exact execution id over another version with the same display name', async () => {
  const f = fixture();
  for (const choice of f.selections[0]!.slice(0, 2)) choice.category.shortLabel = 'future-model';
  f.selections[1]![0]!.thinkingEffort = 'high';
  expect(await f.api.selectModelSettings('future-model', 'high')).toBe(true);
  expect(f.state.currentSelection.modelSlug).toBe('future-model');
});
it('refuses a display name shared by different available model families', async () => {
  const f = fixture();
  for (const choices of f.selections) for (const choice of choices) choice.category.shortLabel = 'Same model';
  f.selections[1]![0]!.thinkingEffort = 'high';
  expect(await f.api.selectModelSettings('Same model', 'high')).toBe(false);
  expect(f.state.currentSelection.modelSlug).toBe('gpt-5-6-thinking');
});
it.each(['Future Lane', '未来版本'])('keeps native group %s separate from bridge execution ids', async group => {
  const f = fixture();
  f.props.modelsData.versions[1]!.id = group;
  for (const choice of f.selections[1]!) (choice.category as any).modelVersion = group;
  expect(await f.api.inspectModelSettings()).toContainEqual({ id: 'future-model', label: 'Neues Modell', efforts: ['low', 'ultra'], aliases: ['future-model'], legacyPickerRows: nativeLanes(group,'Neues Modell','future-model','low','ultra') });
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(true);
});
it('finds the metadata-proven picker beside an unrelated visible composer menu', async () => {
  const f = fixture();
  const menu = page.window.document.createElement('button'); menu.setAttribute('aria-haspopup', 'menu'); menu.textContent = 'Other menu';
  const touched = vi.fn(); menu.addEventListener('keydown', touched); menu.addEventListener('click', touched);
  page.window.document.querySelector('form')!.append(menu);
  expect(await f.api.inspectModelSettings()).toHaveLength(2);
  expect(touched).not.toHaveBeenCalled();
});
it.each(['data-codex-intelligence-trigger', 'data-composer-navigation-target'])('reads the reported %s anchor without requiring the old menu attribute', async attribute => {
  const f = fixture(), doc = page.window.document, trigger = doc.querySelector('button')!;
  trigger.removeAttribute('aria-haspopup'); trigger.setAttribute(attribute, attribute === 'data-composer-navigation-target' ? 'reasoning' : '');
  if (attribute === 'data-composer-navigation-target') trigger.setAttribute('data-selected-reasoning-effort', 'high');
  expect(await f.api.inspectModelSettings()).toHaveLength(2);
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(true);
  expect(f.api.visibleModelSelection()).toEqual({ model: 'future-model', reasoningEffort: 'ultra' });
});
it.each(['Hoch', '高', 'عالٍ'])('uses the reported machine effort rather than translated caption %s without claiming a catalog', async caption => {
  const f = fixture(), doc = page.window.document, trigger = doc.querySelector('button')!;
  doc.querySelector('#prompt-textarea')!.removeAttribute('id');
  trigger.removeAttribute('aria-haspopup'); trigger.setAttribute('data-codex-intelligence-trigger', '');
  trigger.setAttribute('data-selected-reasoning-effort', 'high'); trigger.textContent = caption;
  const owner = { memoizedProps: { currentModelId: 'future-model' }, return: null as any };
  (trigger as any).__reactFiber$test = { memoizedProps: {}, return: owner };
  const read = async () => await new Promise<any>(resolve => {
    const receive = (event: MessageEvent) => { if (event.data?.source === 'clf-picker-reply') { page.window.removeEventListener('message', receive as any); resolve(event.data.picker); } };
    page.window.addEventListener('message', receive as any);
    page.window.postMessage({ source: 'clf-picker-ask', nonce: 'alternate-passive' }, page.window.location.origin);
  });
  expect(await read()).toBeNull(); // A selected lane is never a complete catalog.
  expect(f.api.visibleModelSelection()).toEqual({ model: 'future-model', reasoningEffort: 'high' });
  expect(f.actions).not.toHaveBeenCalled();
  trigger.setAttribute('data-selected-reasoning-effort', 'unrecognized'); trigger.textContent = 'High';
  await read(); expect(f.api.visibleModelSelection()).toBeNull();
  trigger.setAttribute('data-selected-reasoning-effort', 'high');
  owner.return = { memoizedProps: { currentModelId: 'other-model' }, return: null };
  await read(); expect(f.api.visibleModelSelection()).toBeNull();
});
it('never treats a reported reasoning anchor inside quoted messages as the native picker', async () => {
  const f = fixture(), doc = page.window.document;
  const trigger = doc.querySelector('button')!;
  const quoted = doc.createElement('section'); quoted.setAttribute('data-testid', 'conversation-turn-quoted');
  const fake = doc.createElement('button'); fake.setAttribute('data-codex-intelligence-trigger', '');
  (fake as any).__reactFiber$test = (trigger as any).__reactFiber$test;
  quoted.append(fake); doc.body.prepend(quoted);
  const touched = vi.fn(); fake.addEventListener('keydown', touched);
  expect(await f.api.inspectModelSettings()).toHaveLength(2); expect(touched).not.toHaveBeenCalled();
  expect(fake.hasAttribute('data-clf-picker-route')).toBe(false);
});
it.each([false,true])('keeps checked row identity when native list becomes slider, but not bare family rows (%s)', async checked => {
  const f = fixture('',0,false,false,true,checked);
  const rows = await f.api.inspectModelSettings();
  expect(rows.length).toBeGreaterThan(1);
  expect(rows.every((r:any) => r.id.startsWith('cos-row-'))).toBe(checked);
  expect(rows.some((r:any) => r.id === 'future-model')).toBe(!checked);
  expect(f.state.selectedVersionEntry.id).toBe('latest');
});
it('retires an older MAIN helper so its v1 picker reply cannot win after an extension update', async () => {
  const f = fixture(), win = page.window;
  const installed = (win as any).__clfFiberHelper;
  win.removeEventListener('message', installed.listener);
  win.removeEventListener('clf-picker-check', installed.checkPicker);
  const stale = vi.fn((event: MessageEvent) => {
    if (event.data?.source === 'clf-picker-ask') win.postMessage({ source: 'clf-picker-reply', nonce: event.data.nonce, v: 1, picker: null }, win.location.origin);
  });
  win.addEventListener('message', stale as any);
  (win as any).__clfFiberHelper = { version: 13, listener: stale, checkPicker: 'invalid' };
  win.eval(fiberSource);
  expect(await f.api.inspectModelSettings()).toHaveLength(2);
  expect(stale).not.toHaveBeenCalled();
  expect(win.dispatchEvent(new win.Event('clf-picker-check', { cancelable: true }))).toBe(false);
});
it('does not select a different model whose subtitle contains the requested model name', async () => {
  const f = fixture('Neues Modell'), doc = page.window.document;
  doc.addEventListener('click', () => {
    for (const row of doc.querySelectorAll('[role="menuitemradio"]')) {
      const name = row.firstElementChild?.firstElementChild?.firstElementChild;
      if (name?.textContent === 'Neues Modell') name.textContent = 'Different model';
    }
  });
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(false);
  expect(f.state.currentSelection.modelSlug).toBe('gpt-5-6-thinking');
  expect(f.state.currentBucket).toBe(2);
});
it.each([true, false].flatMap(available => [false, true].map(rich => [available, rich] as const)))('discovers 5.6 Pro outside Latest through the content workflow only when available (%s), negotiated row format (%s)', async (available, rich) => {
  const f = fixture();
  f.props.modelsData.versions[1]!.id = '5.6';
  f.props.modelsData.versions[1]!.displayTextForIntelligence = 'GPT-5.6 Sol';
  const latest = f.selections[0]!;
  latest[2]!.availability.status = 'available';
  for (const choice of latest.slice(0, 2)) (choice.category as any).modelVersion = '5.6';
  f.selections[1] = [...latest.slice(0, 2), { ...latest[2]!, modelSlug: 'gpt-5-6-pro',
    availability: { status: available ? 'available' : 'upgrade_required' },
    category: { ...latest[2]!.category, shortLabel: '5.6 Pro', modelVersion: '5.6' } as any }];
  const ask = vi.fn(async () => ({ ok: true }));
  const section = contentSource.slice(contentSource.indexOf('  function catalogPageReady('), contentSource.indexOf('  /** Popup commands target this tab'));
  const run = page.window.Function('ask', `
    const alive = true, epoch = 1, conversationId = null;
    let desktopInputBusy = false, modelCatalogBusy = false, generating = false, pendingTools = 0;
    ${section}
    return inspectAppModelCatalog({ ${rich ? 'catalogVersion: 2,' : ''} nonce: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', expiresAt: Date.now() + 10000 });
  `);
  expect(await run(ask)).toBe(true);
  expect(ask).toHaveBeenCalledTimes(1);
  const models = (ask.mock.calls[0] as any)[0].models;
  expect(models).toContainEqual({ id: '5.6', label: 'GPT-5.6 Sol', efforts: available ? ['medium', 'high', 'pro'] : ['medium', 'high'],
    aliases: available ? ['gpt-5-6-thinking', 'gpt-5-6-pro'] : ['gpt-5-6-thinking'], ...(rich ? {legacyPickerRows: [...nativeLanes('latest','Aktuell','gpt-5-6-thinking','medium','high'), ...nativeLanes('5.6','GPT-5.6 Sol','gpt-5-6-thinking','medium','high'), ...(available ? nativeLanes('5.6','GPT-5.6 Sol','gpt-5-6-pro','pro') : [])]} : {}) });
  expect(models).toContainEqual({ id: 'gpt-6-pro', label: 'GPT-6 Pro', efforts: ['pro'], aliases: ['gpt-6-pro'], ...(rich ? {legacyPickerRows: nativeLanes('latest','Aktuell','gpt-6-pro','pro')} : {}) });
  expect(f.state.selectedVersionEntry.id).toBe('latest');
  expect(f.state.currentBucket).toBe(2);
  expect(page.window.document.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
});
it('rejects a mounted composer hidden by Settings while recognizing the visible High picker', async () => {
  const f = fixture(), doc = page.window.document;
  doc.querySelector('button')!.textContent = 'High';
  expect(f.api.composerVisible()).toBe(true);
  const editor = doc.querySelector('#prompt-textarea')!;
  editor.setAttribute('aria-hidden', 'true');
  expect(f.api.composerVisible()).toBe(false);
  editor.removeAttribute('aria-hidden');
  doc.querySelector('form')!.setAttribute('inert', '');
  expect(f.api.composerVisible()).toBe(false);
  doc.querySelector('form')!.removeAttribute('inert');
  expect(f.api.composerVisible()).toBe(true);
  expect(await f.api.inspectModelSettings()).toHaveLength(2);
  expect(f.state.currentBucket).toBe(2);
});
it('confirms the exact model and effort and refuses visible upgrade-only entries', async () => {
  const f = fixture();
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(true);
  expect(f.state.currentSelection).toMatchObject({ modelSlug: 'future-model', thinkingEffort: 'ultra' });
  expect(await f.api.selectModelSettings('gpt-6-pro', 'pro')).toBe(false);
  expect(f.state.currentSelection).toMatchObject({ modelSlug: 'future-model', thinkingEffort: 'ultra' });
});
function workSurfaceFixture(cold: boolean) {
  const f = fixture(), doc = page.window.document;
  const versions = f.props.modelsData.versions;
  // Work has a different account picker. The Chat reader must not treat it as
  // an unavailable Chat model, including while the home editor hydrates first.
  f.props.modelsData.versions = [];
  doc.body.insertAdjacentHTML('afterbegin', '<button role="radio" data-tpp-toggle-value="chatgpt" aria-checked="false">Chat</button><button role="radio" data-tpp-toggle-value="work" aria-checked="true">Work</button>');
  const chat = doc.querySelector('[data-tpp-toggle-value="chatgpt"]')!;
  const switchChat = vi.fn(() => {
    chat.setAttribute('aria-checked', 'true');
    doc.querySelector('[data-tpp-toggle-value="work"]')!.setAttribute('aria-checked', 'false');
    doc.querySelector('#prompt-textarea')!.replaceWith(doc.querySelector('#prompt-textarea')!.cloneNode(true));
    f.props.modelsData.versions = versions;
  });
  chat.addEventListener('click', switchChat);
  if (cold) {
    const trigger = doc.querySelector('form button')!, parent = trigger.parentElement!;
    trigger.remove();
    queueMicrotask(() => parent.prepend(trigger));
  }
  return { ...f, chat, switchChat };
}
it.each([false, true])('selects a worker model from the native Work surface after picker hydration (cold=%s)', async cold => {
  const f = workSurfaceFixture(cold);
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(true);
  expect(f.switchChat).toHaveBeenCalledTimes(1);
  expect(f.state.currentSelection).toMatchObject({ modelSlug: 'future-model', thinkingEffort: 'ultra' });
  expect(page.window.document.querySelector('#prompt-textarea')!.textContent).toBe('');
  expect(await f.api.selectModelSettings('future-model', 'ultra')).toBe(true);
  expect(f.switchChat).toHaveBeenCalledTimes(1);
});
it('refuses model selection when the owned page changes during the Work to Chat transition', async () => {
  const f = workSurfaceFixture(false);
  let current = true;
  f.chat.addEventListener('click', () => { current = false; });
  expect(await f.api.selectModelSettings('future-model', 'ultra', () => current)).toBe(false);
  expect(f.switchChat).toHaveBeenCalledTimes(1);
  expect(f.actions).not.toHaveBeenCalled();
});
it('groups provider family lanes and selects Pro through the same family instead of a separate execution slug', async () => {
  const f = fixture();
  const version = f.props.modelsData.versions[0]!;
  version.id = '5.6'; version.displayTextForIntelligence = 'GPT-5.6 Sol';
  for (const selection of f.selections[0]!) (selection.category as any).modelVersion = '5.6';
  const pro = f.selections[0]![2]!;
  pro.modelSlug = 'gpt-5-6-pro'; pro.availability.status = 'available'; pro.category.shortLabel = '5.6 Pro';
  expect(await f.api.inspectModelSettings()).toContainEqual({ id: '5.6', label: 'GPT-5.6 Sol', efforts: ['medium', 'high', 'pro'], aliases: ['gpt-5-6-thinking', 'gpt-5-6-pro'], legacyPickerRows: [...nativeLanes('5.6','GPT-5.6 Sol','gpt-5-6-thinking','medium','high'),...nativeLanes('5.6','GPT-5.6 Sol','gpt-5-6-pro','pro')] });
  expect(await f.api.selectModelSettings('5.6', 'pro')).toBe(true);
  expect(f.state.currentSelection.modelSlug).toBe('gpt-5-6-pro');
  // Existing stored family display slugs retain their requested Pro effort too.
  expect(await f.api.selectModelSettings('gpt-5.6-sol', 'pro')).toBe(true);
});
it('reads an already-open version submenu and restores its original exact power', async () => {
  const f = fixture();
  page.window.document.querySelector('button')!.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  (page.window.document.querySelector('[aria-expanded]') as HTMLElement).click();
  expect(page.window.document.querySelectorAll('[role=menuitemradio]')).toHaveLength(2);
  expect(await f.api.inspectModelSettings()).toHaveLength(2);
  expect(f.state.selectedVersionEntry.id).toBe('latest');
  expect(f.state.currentSelection).toMatchObject({ modelSlug: 'gpt-5-6-thinking', thinkingEffort: 'extended' });
});
it('invalidates mounted selection proof when provider state becomes unrecognized', async () => {
  const f = fixture();
  page.window.document.querySelector('button')!.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const read = async () => {
    await new Promise<void>(resolve => {
      const receive = (event: MessageEvent) => { if (event.data?.source === 'clf-picker-reply') { page.window.removeEventListener('message', receive as any); resolve(); } };
      page.window.addEventListener('message', receive as any);
      page.window.postMessage({ source: 'clf-picker-ask', nonce: 'fixture' }, page.window.location.origin);
    });
    return f.api.visibleModelSelection();
  };
  expect(await read()).toEqual({ model: 'gpt-5-6-thinking', reasoningEffort: 'high' });
  f.state.currentSelection.thinkingEffort = 'unknown-provider-value';
  expect(await read()).toBeNull();
});
it('observes direct Chrome selection with the picker closed and invalidates another route', async () => {
  const f = fixture();
  page.window.document.querySelector('[data-testid="composer-trailing-actions"]')!.removeAttribute('data-testid');
  const plus = page.window.document.createElement('button');
  plus.id = 'composer-plus-btn'; plus.setAttribute('aria-haspopup', 'menu');
  page.window.document.querySelector('form')!.append(plus);
  const trigger = page.window.document.querySelector('button')!;
  trigger.textContent = 'Extra High';
  (trigger as any).__reactFiber$test = { memoizedProps: {}, return: { memoizedProps: { currentModelId: 'gpt-5-6-thinking' }, return: null } };
  const scan = () => new Promise<void>(resolve => {
    const receive = (event: MessageEvent) => { if (event.data?.source === 'clf-fiber-reply') { page.window.removeEventListener('message', receive as any); resolve(); } };
    page.window.addEventListener('message', receive as any);
    page.window.postMessage({ source: 'clf-fiber-ask', nonce: 'passive-test' }, page.window.location.origin);
  });
  await scan();
  expect(page.window.document.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
  expect(f.actions).not.toHaveBeenCalled();
  expect(f.api.visibleModelSelection()).toEqual({ model: 'gpt-5-6-thinking', reasoningEffort: 'xhigh' });
  const owner = (trigger as any).__reactFiber$test.return;
  owner.return = { memoizedProps: { currentModelId: 'different-model' }, return: null };
  await scan();
  expect(f.api.visibleModelSelection()).toBeNull();
  owner.return = null;
  await scan();
  page.window.history.pushState({}, '', '/c/other');
  expect(f.api.visibleModelSelection()).toBeNull();
  trigger.textContent = 'Unrecognized effort';
  await scan();
  page.window.history.pushState({}, '', '/');
  expect(f.api.visibleModelSelection()).toBeNull();
});
it('keeps an explicit model denial unavailable even when the preset is visible', async () => {
  const f = fixture(); (f.props.modelSwitcherDenialsBySlug as any)['future-model'] = { reason: 'workspace_policy' };
  expect(await f.api.inspectModelSettings()).toEqual([{ id: 'gpt-5-6-thinking', label: 'GPT-5.6 Sol', efforts: ['medium', 'high'], aliases: ['gpt-5-6-thinking'], legacyPickerRows: nativeLanes('latest','Aktuell','gpt-5-6-thinking','medium','high') }]);
});
it('observes the September closed 6 Pro selection without opening or changing a working composer', async () => {
  const f = fixture(), doc = page.window.document, trigger = doc.querySelector('button')!;
  const pro = f.selections[0]![2]!;
  pro.availability.status = 'available';
  f.state.currentBucket = pro.bucket; f.state.currentSelection = pro;
  trigger.innerHTML = '<span>6</span><span>Pro</span>';
  (trigger as any).__reactFiber$test = { memoizedProps: { dropdownContent: { props: f.props } }, return: null };
  doc.querySelector('#prompt-textarea')!.textContent = 'Unsent user draft';
  doc.querySelector('[data-testid="send-button"]')!.setAttribute('data-testid', 'stop-button');
  const observe = () => new Promise<void>(resolve => {
    const receive = (event: MessageEvent) => { if (event.data?.source === 'clf-picker-reply') { page.window.removeEventListener('message', receive as any); resolve(); } };
    page.window.addEventListener('message', receive as any);
    page.window.postMessage({ source: 'clf-picker-ask', nonce: 'closed-selection' }, page.window.location.origin);
  });
  await observe();
  expect(f.api.visibleModelSelection()).toEqual({ model: 'gpt-6-pro', reasoningEffort: 'pro' });
  expect(doc.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
  expect(f.actions).not.toHaveBeenCalled();
  expect(doc.querySelector('#prompt-textarea')!.textContent).toBe('Unsent user draft');
  (f.props.modelSwitcherDenialsBySlug as any)['gpt-6-pro'] = { reason: 'workspace_policy' };
  await observe();
  expect(f.api.visibleModelSelection()).toBeNull();
});
it('recognizes the provider min effort as Low without invalidating the account catalog', async () => {
  const f = fixture(); f.selections[0]![0]!.thinkingEffort = 'min';
  expect(await f.api.inspectModelSettings()).toContainEqual({ id: 'gpt-5-6-thinking', label: 'GPT-5.6 Sol', efforts: ['low', 'high'], aliases: ['gpt-5-6-thinking'], legacyPickerRows: nativeLanes('latest','Aktuell','gpt-5-6-thinking','low','high') });
});
it('does not mutate the picker after navigation ownership is lost', async () => {
  const f = fixture(); expect(await f.api.selectModelSettings('future-model', 'ultra', () => false)).toBe(false);
  expect(f.actions).not.toHaveBeenCalled();
});
it('projects an allowlist rather than leaking conversation props through the bridge', async () => {
  const f = fixture(); const replies: unknown[] = [];
  page.window.addEventListener('message', event => { if (event.data?.source === 'clf-picker-reply') replies.push(event.data); });
  await f.api.inspectModelSettings();
  expect(replies.length).toBeGreaterThan(0);
  expect(JSON.stringify(replies)).not.toMatch(/privateSecret|must-never-cross|conversation|modelsData/);
});

it('observes Work grouping ids without changing exact execution ids or merging max with xhigh', async () => {
  const f = fixture(), trigger = page.window.document.querySelector('button')!;
  const version = { id: '6 Astra', displayTextForIntelligence: 'GPT-6 Astra', enabled: true };
  f.props.modelsData.versions.splice(0, f.props.modelsData.versions.length, version);
  const choices = ['min', 'standard', 'extended', 'xhigh', 'max', 'ultra'].map((thinkingEffort, bucket) => ({
    bucket, modelSlug: 'gpt-6-astra-wm', thinkingEffort, availability: { status: 'available' },
    category: { modelLane: 'thinking_plus_plus', modelVersion: '6 Astra', shortLabel: '6 Astra' },
    modelConfig: { title: 'GPT-6 Astra', isWorkModeModel: true }
  }));
  Object.assign(f.state, { bucketSelections: choices, currentBucket: 3, currentSelection: choices[3], selectedVersionEntry: version });
  trigger.innerHTML = '<span>GPT-6 Astra</span><span>Extra High</span>';
  (trigger as any).__reactFiber$test = { memoizedProps: { dropdownContent: { props: f.props } }, return: null };
  const read = () => new Promise<any>(resolve => {
    const receive = (event: MessageEvent) => { if (event.data?.source === 'clf-picker-reply') { page.window.removeEventListener('message', receive as any); resolve(event.data.picker); } };
    page.window.addEventListener('message', receive as any);
    page.window.postMessage({ source: 'clf-picker-ask', nonce: 'work-shape' }, page.window.location.origin);
  });
  const state = await read();
  expect(state?.version).toBe('6 Astra');
  expect(await f.api.selectModelSettings('gpt-6-astra-wm', 'xhigh')).toBe(true);
  expect(state?.choices.map((choice: any) => choice.effort)).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  expect(f.api.visibleModelSelection()).toEqual({ model: 'gpt-6-astra-wm', reasoningEffort: 'xhigh' });
  Object.assign(f.state, { currentBucket: 4, currentSelection: choices[4] });
  await read();
  expect(f.api.visibleModelSelection()).toEqual({ model: 'gpt-6-astra-wm', reasoningEffort: 'max' });
  (f.state as any).currentSelection = { ...choices[4], modelSlug: 'foreign-model' };
  expect(await read()).toBeNull();
  expect(f.api.visibleModelSelection()).toBeNull();
  Object.assign(f.state, { currentSelection: choices[4] });
  await read();
  page.window.history.pushState({}, '', '/c/other');
  expect(f.api.visibleModelSelection()).toBeNull();
  choices[4]!.modelSlug = 'invalid execution id';
  expect(await read()).toBeNull();
  page.window.history.pushState({}, '', '/');
  expect(f.api.visibleModelSelection()).toBeNull();
  expect(f.actions).not.toHaveBeenCalled();
});
it('retains the Chat max-to-xhigh mapping without a Work owner flag', async () => {
  const f = fixture();
  f.state.currentSelection.thinkingEffort = 'max';
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'xhigh')).toBe(true);
  expect(f.state.currentSelection.thinkingEffort).toBe('max');
});

// #1905: ChatGPT's unified picker lists every model in an existing chat; one entry the reader did not
// accept (a colon in a version id, a Work lane with an effort it has no word for, more than twelve
// choices) made the whole picker unreadable, and every send into an existing chat failed.
it('confirms the selected pair when the picker also lists models it cannot read (#1905)', async () => {
  const f = fixture();
  f.versions.push({ id: 'gpt-6-pro:', displayTextForIntelligence: 'Pro', enabled: true }, { id: 'work:agent', displayTextForIntelligence: 'Agent', enabled: true });
  const extra = (bucket: number, modelSlug: string, thinkingEffort: string) => ({ bucket, modelSlug, thinkingEffort, availability: { status: 'available' },
    category: { modelLane: 'thinking', shortLabel: `Model ${bucket}` } });
  f.state.bucketSelections = [...f.state.bucketSelections, extra(4, 'gpt-6-work', 'auto'),
    ...Array.from({ length: 10 }, (_, i) => extra(20 + i, `other-model-${i}`, 'standard'))] as never;
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(true);
});

// CodeRabbit on #1907: a lane the reader skips still sits on ChatGPT's slider. Between two lanes it
// can read, one arrow key lands on it, so the steps follow the slider's own order, both ways.
it('steps over a lane it cannot read on the way to the chosen one (#1905)', async () => {
  const f = fixture();
  const lanes = f.selections[0] as any[];
  const skipped = { bucket: 5, modelSlug: 'gpt-5-6-thinking', thinkingEffort: 'auto', availability: { status: 'available' }, category: { modelLane: 'thinking', shortLabel: '5.6 Sol' } };
  lanes.splice(1, 0, skipped);
  Object.assign(f.state, { currentBucket: 1, currentSelection: lanes[0] });
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high')).toBe(true);
  expect(f.state.currentBucket).toBe(2);
  expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'medium')).toBe(true);
  expect(f.state.currentBucket).toBe(1);
});

// CodeRabbit on #1907: the September reader and the content side share the same limit.
it('confirms a picker of exactly 48 versions or lanes and refuses one of 49 (#1905)', async () => {
  for (const [count, readable] of [[48, true], [49, false]] as const) {
    for (const part of ['versions', 'lanes'] as const) {
      const f = fixture();
      const lanes = f.selections[0] as any[];
      while (part === 'versions' && f.versions.length < count) f.versions.push({ id: `extra-${f.versions.length}`, displayTextForIntelligence: `Extra ${f.versions.length}`, enabled: true });
      while (part === 'lanes' && lanes.length < count) lanes.push({ bucket: 100 + lanes.length, modelSlug: `other-${lanes.length}`, thinkingEffort: 'standard',
        availability: { status: 'available' }, category: { modelLane: 'thinking', shortLabel: `Other ${lanes.length}` } });
      expect(await f.api.selectModelSettings('gpt-5-6-thinking', 'high'), `${count} ${part}`).toBe(readable);
    }
  }
});

// #2305 (2026-11-27, Windows 11, Pro): ChatGPT moved its older models into an "Older models" submenu. Their
// versions are still in the page's state but have no row in the version list, so reading one failed, and that one
// unreadable version made every selection and the whole catalog fail ("a model version could not be read"; the
// log named "6.1 Sol"). A version that cannot be read is skipped and named; the others still decide.
const withOlderVersion = () => {
  const f = fixture();
  f.versions.push({ id: 'older', displayTextForIntelligence: '6.1 Sol', enabled: true });
  f.selections.push([]);
  f.unreachable.add('older');
  return f;
};
it('selects on a readable version when another version has no row in the list (#2305)', async () => {
  vi.useFakeTimers();
  const f = withOlderVersion(), reports: unknown[] = [];
  const result = f.api.selectModelSettings('future-model', 'ultra', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync();
  expect(await result).toBe(true);
  expect(f.state.currentSelection).toMatchObject({ modelSlug: 'future-model', thinkingEffort: 'ultra' });
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'confirmed', skippedVersions: ['older'] });
});
it('confirms selection but never publishes a partial opportunistic catalog when versions were skipped', async () => {
  vi.useFakeTimers();
  const baseline = withOlderVersion();
  const ordinary = baseline.api.selectModelSettings('future-model', 'ultra');
  await vi.runAllTimersAsync();
  expect(await ordinary).toBe(true);
  const actions = baseline.actions.mock.calls.slice();
  page.window.close();
  const f = withOlderVersion(), reports: unknown[] = [], catalog = vi.fn();
  const result = f.api.selectModelSettings('future-model', 'ultra', () => true, (value: unknown) => reports.push(value), catalog);
  await vi.runAllTimersAsync();
  expect(await result).toBe(true);
  expect(f.state.currentSelection).toMatchObject({ modelSlug: 'future-model', thinkingEffort: 'ultra' });
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'confirmed', skippedVersions: ['older'] });
  expect(f.actions.mock.calls).toEqual(actions);
  expect(catalog).not.toHaveBeenCalled();
});
it('refuses, rather than substitutes, an effort the readable versions lack while a version could not be read (#2305)', async () => {
  vi.useFakeTimers();
  const f = withOlderVersion(), reports: unknown[] = [];
  const result = f.api.selectModelSettings('future-model', 'high', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync();
  expect(await result).toBe(false);
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'failed', failure: 'unreadable', failedPhase: 'enumerate-version', failedVersion: 'older' });
  expect(f.state.currentSelection).toMatchObject({ modelSlug: 'gpt-5-6-thinking' });
});
it('says a model may be in the version it could not read, not that the account lacks it (#2305)', async () => {
  vi.useFakeTimers();
  const f = withOlderVersion(), reports: unknown[] = [];
  const result = f.api.selectModelSettings('missing-model', 'high', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync();
  expect(await result).toBe(false);
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ failure: 'unreadable', failedVersion: 'older' });
});
it('discovers the models of the readable versions and names the version it skipped (#2305)', async () => {
  vi.useFakeTimers();
  const f = withOlderVersion(), failures: string[] = [];
  const result = f.api.inspectModelSettings(() => true, (reason: string) => failures.push(reason));
  await vi.runAllTimersAsync();
  expect(await result).toEqual([
    { id: 'gpt-5-6-thinking', label: 'GPT-5.6 Sol', efforts: ['medium', 'high'], aliases: ['gpt-5-6-thinking'], legacyPickerRows: nativeLanes('latest','Aktuell','gpt-5-6-thinking','medium','high') },
    { id: 'future-model', label: 'Neues Modell', efforts: ['low', 'ultra'], aliases: ['future-model'], legacyPickerRows: nativeLanes('future','Neues Modell','future-model','low','ultra') }
  ]);
  expect(failures).toEqual(['versions_skipped']);
  expect(f.state.selectedVersionEntry.id).toBe('latest'); expect(f.state.currentBucket).toBe(2);
});
it('keeps the current version\'s models when every other version has no row (#2305)', async () => {
  vi.useFakeTimers();
  const f = fixture(), failures: string[] = [];
  f.unreachable.add('future');
  const result = f.api.inspectModelSettings(() => true, (reason: string) => failures.push(reason));
  await vi.runAllTimersAsync();
  expect(await result).toEqual([{ id: 'gpt-5-6-thinking', label: 'GPT-5.6 Sol', efforts: ['medium', 'high'], aliases: ['gpt-5-6-thinking'], legacyPickerRows: nativeLanes('latest','Aktuell','gpt-5-6-thinking','medium','high') }]);
  expect(failures).toEqual(['versions_skipped']);
});
it('never leaves the picker on another version when the current version has no row to return to (#2305)', async () => {
  vi.useFakeTimers();
  const f = fixture(), failures: string[] = [];
  f.unreachable.add('latest');
  const result = f.api.inspectModelSettings(() => true, (reason: string) => failures.push(reason));
  await vi.runAllTimersAsync();
  expect(await result).toEqual([{ id: 'gpt-5-6-thinking', label: 'GPT-5.6 Sol', efforts: ['medium', 'high'], aliases: ['gpt-5-6-thinking'], legacyPickerRows: nativeLanes('latest','Aktuell','gpt-5-6-thinking','medium','high') }]);
  expect(failures).toEqual(['versions_skipped']);
  expect(f.state.selectedVersionEntry.id).toBe('latest'); expect(f.state.currentBucket).toBe(2);
});
it('does not leave a current version whose only row is disabled, since that row cannot be used to return (#2305)', async () => {
  vi.useFakeTimers();
  const f = fixture(), failures: string[] = [];
  f.disabled.add('latest');
  const result = f.api.inspectModelSettings(() => true, (reason: string) => failures.push(reason));
  await vi.runAllTimersAsync();
  expect(await result).toEqual([{ id: 'gpt-5-6-thinking', label: 'GPT-5.6 Sol', efforts: ['medium', 'high'], aliases: ['gpt-5-6-thinking'], legacyPickerRows: nativeLanes('latest','Aktuell','gpt-5-6-thinking','medium','high') }]);
  expect(failures).toEqual(['versions_skipped']);
  expect(f.state.selectedVersionEntry.id).toBe('latest'); expect(f.state.currentBucket).toBe(2);
});

// Selection must not move the picker off the opening version unless that version's row can bring it back (Haz and
// CodeRabbit on #2307): with no way back, a request that fails after leaving could not restore the chat's model.
it.each(['unreachable', 'disabled'] as const)('does not leave an opening version whose row cannot bring the picker back, and refuses a model that is elsewhere (%s) (#2305)', async kind => {
  vi.useFakeTimers();
  const f = fixture(), reports: unknown[] = [];
  f[kind].add('latest');
  const result = f.api.selectModelSettings('future-model', 'ultra', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync();
  expect(await result).toBe(false);
  expect(f.actions).not.toHaveBeenCalledWith('version');
  expect(f.state.selectedVersionEntry.id).toBe('latest'); expect(f.state.currentBucket).toBe(2);
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'failed', failure: 'unreadable', restore: 'confirmed' });
});
it.each(['unreachable', 'disabled'] as const)('still selects an effort of the opening version when its own row cannot be used (%s) (#2305)', async kind => {
  vi.useFakeTimers();
  const f = fixture();
  f[kind].add('latest');
  const result = f.api.selectModelSettings('gpt-5-6-thinking', 'medium');
  await vi.runAllTimersAsync();
  expect(await result).toBe(true);
  expect(f.actions).not.toHaveBeenCalledWith('version');
  expect(f.state.selectedVersionEntry.id).toBe('latest');
  expect(f.state.currentSelection).toMatchObject({ modelSlug: 'gpt-5-6-thinking', thinkingEffort: 'standard' });
});

// CodeRabbit on #2307: a model-only request reads the opening version too, and an alias never stands in for an
// exact match that an unreadable version may hold.
it('selects an exact model-only request on the opening version without opening the list when its row is missing (#2305)', async () => {
  vi.useFakeTimers();
  const f = fixture();
  (f.selections[0]![2] as any).availability = { status: 'available' };
  f.unreachable.add('latest');
  const result = f.api.selectModelSettings('gpt-6-pro', null);
  await vi.runAllTimersAsync();
  expect(await result).toBe(true);
  expect(f.actions).not.toHaveBeenCalledWith('version');
  expect(f.state.currentSelection).toMatchObject({ modelSlug: 'gpt-6-pro' });
});
it('refuses a display-name match as unreadable while a version that may hold the exact model could not be read (#2305)', async () => {
  vi.useFakeTimers();
  const f = withOlderVersion(), reports: unknown[] = [];
  const result = f.api.selectModelSettings('GPT-5.6 Sol', 'medium', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync();
  expect(await result).toBe(false);
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ failure: 'unreadable', failedVersion: 'older' });
  expect(f.state.currentSelection).toMatchObject({ modelSlug: 'gpt-5-6-thinking', thinkingEffort: 'extended' });
});

// #2085: diagnostic callbacks observe the real selector, including early returns and cleanup.
it('reports the failed selection phase and exact restoration without leaking provider props', async () => {
  const f = fixture(), reports: unknown[] = [];
  expect(await f.api.selectModelSettings('missing-model', 'high', () => true, (value: unknown) => reports.push(value))).toBe(false);
  expect(reports.length).toBeGreaterThan(0);
  const trace = modelSelectionDiagnostic.parse(reports.at(-1));
  expect(trace).toMatchObject({ outcome: 'failed', failedPhase: 'resolve',
    requested: { model: 'missing-model', effort: 'high' },
    before: { model: 'gpt-5-6-thinking', effort: 'high' },
    after: { model: 'gpt-5-6-thinking', effort: 'high' }, restore: 'confirmed', closed: true });
  expect(JSON.stringify(reports)).not.toMatch(/must-never-cross|privateSecret|conversation|modelsData|Denkaufwand/);
  expect(trace.offered.length).toBeLessThanOrEqual(16);
});
it('reports the close failure on the already-selected open-picker early return', async () => {
  vi.useFakeTimers();
  const f = fixture('', null), reports: unknown[] = [];
  page.window.document.querySelector('button')!.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const result = f.api.selectModelSettings('gpt-5-6-thinking', 'high', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync();
  expect(await result).toBe(false);
  expect(f.api.modelSelectionFailure()).toBe('the picker did not close');
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'failed', failedPhase: 'close', closed: false,
    selected: { model: 'gpt-5-6-thinking', effort: 'high' }, restore: 'not-needed' });
});
it('retains the failing version separately from subsequent restore and close phases', async () => {
  vi.useFakeTimers();
  const f = fixture(), reports: unknown[] = []; f.freeze();
  const result = f.api.selectModelSettings('future-model', 'ultra', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync(); expect(await result).toBe(false);
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ failedPhase: 'enumerate-version',
    failedVersion: 'future', phase: 'close', restore: 'confirmed', closed: true });
  // A picker that never left the opening version is already home, so there is nothing to restore (#2305).
});
it('distinguishes a slider failure from failed restoration and preserves the last observed pair', async () => {
  vi.useFakeTimers();
  const f = fixture(), reports: unknown[] = [];
  page.window.document.addEventListener('keydown', event => { if (event.key === 'ArrowRight') event.stopImmediatePropagation(); }, true);
  const result = f.api.selectModelSettings('future-model', 'ultra', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync(); expect(await result).toBe(false);
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ failedPhase: 'select-effort', failedVersion: 'future',
    restore: 'failed', closed: true, after: { model: 'gpt-5-6-thinking', effort: 'medium' } });
});
it('reports effort substitution on success and keeps the ordinary boolean contract', async () => {
  const f = fixture(), reports: unknown[] = [];
  expect(await f.api.selectModelSettings('future-model', 'medium', () => true, (value: unknown) => reports.push(value))).toBe(true);
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'confirmed', failedPhase: null,
    requested: { model: 'future-model', effort: 'medium' }, resolved: { model: 'future-model', effort: 'low' } });
  expect(f.api.modelSelectionFailure()).toBe('');
  expect(await f.api.selectModelSettings('future-model', 'low', () => true, () => { throw new Error('receiver unavailable'); })).toBe(true);
});
it.each([true, false])('retains diagnostic evidence but refuses an unreadable closing read (selected=%s)', async selected => {
  const f = fixture(), reports: unknown[] = [];
  page.window.document.addEventListener('keydown', event => {
    if (event.key === 'Escape') f.props.modelsData.versions = [];
  });
  expect(await f.api.selectModelSettings(selected ? 'future-model' : 'missing-model', 'ultra', () => true,
    (value: unknown) => reports.push(value))).toBe(false);
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({
    before: { model: 'gpt-5-6-thinking', effort: 'high' }, closed: true,
    after: selected ? { model: 'future-model', effort: 'ultra' } : { model: 'gpt-5-6-thinking', effort: 'high' },
    observedVersion: selected ? 'future' : 'latest'
  });
});
it('reports a close-time selection change and rejects false success', async () => {
  const f = fixture(), reports: unknown[] = [];
  page.window.document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { f.state.currentBucket = 10; f.state.currentSelection = f.selections[1]![0]!; }
  });
  expect(await f.api.selectModelSettings('future-model', 'ultra', () => true, (value: unknown) => reports.push(value))).toBe(false);
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'failed', failure: 'changed', failedPhase: 'close',
    selected: { model: 'future-model', effort: 'ultra' }, after: { model: 'future-model', effort: 'low' } });
});

it('accepts a legacy localized display selector in the diagnostic without changing selection', async () => {
  const f = fixture(), reports: unknown[] = [];
  expect(await f.api.selectModelSettings('Neues Modell', 'ultra', () => true, (value: unknown) => reports.push(value))).toBe(true);
  expect(modelSelectionDiagnostic.parse(reports.at(-1)).requested).toEqual({ model: 'Neues Modell', effort: 'ultra' });
});

it.each([false, true])('distinguishes a menu that never opened from unreadable state after opening (%s)', async unreadable => {
  vi.useFakeTimers();
  const f = fixture(), reports: unknown[] = [];
  if (unreadable) page.window.document.querySelector('button')!.addEventListener('keydown', event => {
    if (event.key === 'Enter') f.props.modelsData.versions = [];
  });
  else page.window.document.addEventListener('keydown', event => {
    if (event.key === 'Enter') event.stopImmediatePropagation();
  }, true);
  const result = f.api.selectModelSettings('future-model', 'ultra', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync(); expect(await result).toBe(false);
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'failed', failure: 'unreadable',
    failedPhase: unreadable ? 'read' : 'open', closed: true });
});

function attachMockPickerPanel(doc: Document, f: ReturnType<typeof fixture>, fiberOwner: Element) {
  const render = () => {
    let panel = doc.querySelector('[data-testid="composer-intelligence-picker-content"]') as HTMLElement | null;
    if (!panel) {
      panel = doc.createElement('div');
      panel.dataset.testid = 'composer-intelligence-picker-content';
      doc.body.append(panel);
    }
    (panel as any).__reactFiber$test = (fiberOwner as any).__reactFiber$test;
    panel.innerHTML = '<div role="menuitem" aria-expanded="false">Modell auswählen</div><div role="menuitem" aria-keyshortcuts="ArrowLeft ArrowRight" aria-label="Leistung"></div>';
    panel.querySelector('[aria-expanded]')!.addEventListener('click', () => {
      panel!.innerHTML = '';
      for (const version of f.versions) {
        const row = doc.createElement('div');
        row.setAttribute('role', 'menuitemradio');
        const name = doc.createElement('div');
        name.textContent = version.displayTextForIntelligence;
        row.append(name);
        row.addEventListener('keydown', event => {
          if (event.key !== 'Enter') return;
          f.state.selectedVersionEntry = version;
          f.state.bucketSelections = f.selections[f.versions.indexOf(version)]!;
          f.state.currentBucket = f.state.bucketSelections[0]!.bucket;
          f.state.currentSelection = f.state.bucketSelections[0]!;
          render();
        });
        panel!.append(row);
      }
    });
  };
  return render;
}

it('falls back to clicking the trigger when synthetic Enter does not open the picker', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const doc = page.window.document;
  const trigger = doc.querySelector('button')!;
  const clone = trigger.cloneNode(true) as HTMLButtonElement;
  (clone as any).__reactFiber$test = (trigger as any).__reactFiber$test;
  trigger.replaceWith(clone);
  const renderPanel = attachMockPickerPanel(doc, f, clone);
  clone.addEventListener('click', () => { renderPanel(); });
  // Block Enter on the replacement trigger so only click() can open it.
  clone.addEventListener('keydown', event => { if (event.key === 'Enter') event.stopImmediatePropagation(); }, true);

  const result = f.api.selectModelSettings('future-model', 'low');
  await vi.runAllTimersAsync();
  expect(await result).toBe(true);
  expect(doc.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
});

it('re-acquires a remounted model trigger when the first trigger fails to open the picker', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const doc = page.window.document;
  const trigger = doc.querySelector('button')!;
  const fresh = doc.createElement('button');
  fresh.type = 'button';
  fresh.setAttribute('aria-haspopup', 'menu');
  fresh.textContent = 'Denkaufwand';
  (fresh as any).__reactFiber$test = (trigger as any).__reactFiber$test;
  let remounted = false;
  doc.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target === trigger && !remounted) {
      remounted = true;
      event.stopImmediatePropagation();
      trigger.replaceWith(fresh);
    }
  }, true);
  const renderPanel = attachMockPickerPanel(doc, f, fresh);
  fresh.addEventListener('keydown', event => { if (event.key === 'Enter') renderPanel(); });

  const result = f.api.selectModelSettings('future-model', 'low');
  await vi.runAllTimersAsync();
  expect(await result).toBe(true);
});

it.each([false, true])('reports discovery opening without a mounted menu (selection changed=%s)', async changed => {
  vi.useFakeTimers();
  const f = fixture(), doc = page.window.document, trigger = nativeReasoningTrigger(), failure = vi.fn();
  page.window.history.replaceState({}, '', '/c/example');
  const clicks = vi.fn();
  trigger.addEventListener('click', clicks);
  trigger.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.stopImmediatePropagation();
    if (changed) trigger.setAttribute('data-selected-reasoning-effort', 'medium');
  }, true);
  const inspection = f.api.inspectModelSettings(() => true, failure);
  await vi.runAllTimersAsync();
  expect(await inspection).toBeNull();
  expect(failure.mock.calls).toEqual([[changed ? 'restore_failed' : 'picker_unavailable']]);
  expect(clicks).toHaveBeenCalledTimes(changed ? 0 : 1);
  expect(doc.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
});

it('refuses fallback click when remounted trigger Enter changes native effort without a portal', async () => {
  vi.useFakeTimers();
  const f = fixture(), doc = page.window.document;
  const trigger = doc.querySelector('button')!;
  trigger.setAttribute('data-composer-navigation-target', 'reasoning');
  trigger.setAttribute('data-selected-reasoning-effort', 'medium');
  const fresh = trigger.cloneNode(true) as HTMLButtonElement;
  (fresh as any).__reactFiber$test = (trigger as any).__reactFiber$test;
  const clicks = vi.fn();
  fresh.addEventListener('click', clicks);
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    if (event.target === trigger) {
      event.stopImmediatePropagation();
      trigger.replaceWith(fresh);
    } else if (event.target === fresh) {
      event.stopImmediatePropagation();
      fresh.setAttribute('data-selected-reasoning-effort', 'high');
    }
  }, true);
  const reports: unknown[] = [];
  const result = f.api.selectModelSettings('future-model', 'ultra', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync();
  expect(await result).toBe(false);
  expect(clicks).not.toHaveBeenCalled();
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'failed', failedPhase: 'open', failure: 'changed' });
});

// CodeRabbit on #2173: an unreadable initial Fiber selection does not prove drift.
// Preserve the old bounded click fallback; only a later readable, exact picker
// selection can confirm it (the persistent-unreadable case stays unconfirmed).
it.each([false, true])('uses bounded fallback with unreadable pre-Enter Fiber state (hydrates=%s)', async hydrates => {
  vi.useFakeTimers();
  const f = fixture(), doc = page.window.document;
  const trigger = doc.querySelector('button')!;
  f.props.modelsData.versions = [];
  const renderPanel = attachMockPickerPanel(doc, f, trigger);
  const clicks = vi.fn(renderPanel);
  trigger.addEventListener('keydown', event => { if (event.key === 'Enter') event.stopImmediatePropagation(); }, true);
  trigger.addEventListener('click', clicks);
  if (hydrates) page.window.setTimeout(() => { f.props.modelsData.versions = f.versions; }, 400);
  const reports: unknown[] = [];
  const result = f.api.selectModelSettings('future-model', 'low', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync();
  expect(await result).toBe(hydrates);
  expect(clicks).toHaveBeenCalledTimes(1);
  const diagnostic = modelSelectionDiagnostic.parse(reports.at(-1));
  expect(diagnostic.outcome).toBe(hydrates ? 'confirmed' : 'failed');
  if (!hydrates) expect(diagnostic).toMatchObject({ failure: 'unreadable', failedPhase: 'read' });
});

// #2298: a native Enter that moves the effort without mounting the menu was refused as drift even when it moved
// the effort to exactly the one asked for, so a wake or a worker start reported an unconfirmed picker while the
// page already showed the request.
it('accepts a native Enter that moves the effort to the requested one without opening the menu', async () => {
  vi.useFakeTimers();
  const f = fixture(), doc = page.window.document, trigger = nativeReasoningTrigger();
  trigger.setAttribute('data-selected-reasoning-effort', 'medium');
  f.state.currentBucket = 1; f.state.currentSelection = f.selections[0]![0]!;
  const clicks = vi.fn(); trigger.addEventListener('click', clicks);
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.target !== trigger) return;
    event.stopImmediatePropagation();
    trigger.setAttribute('data-selected-reasoning-effort', 'high');
    f.state.currentBucket = 2; f.state.currentSelection = f.selections[0]![1]!;
  }, true);
  const reports: unknown[] = [];
  const result = f.api.selectModelSettings('gpt-5-6-thinking', 'high', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync();
  expect(await result).toBe(true);
  expect(clicks).not.toHaveBeenCalled();
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'confirmed', selected: { model: 'gpt-5-6-thinking', effort: 'high' } });
  expect(doc.querySelector('[data-testid="composer-intelligence-picker-content"]')).toBeNull();
});

it('still refuses a native Enter that moves the effort while the requested model is another one', async () => {
  vi.useFakeTimers();
  const f = fixture(), doc = page.window.document, trigger = nativeReasoningTrigger();
  const clicks = vi.fn(); trigger.addEventListener('click', clicks);
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.target !== trigger) return;
    event.stopImmediatePropagation();
    trigger.setAttribute('data-selected-reasoning-effort', 'medium');
    f.state.currentBucket = 1; f.state.currentSelection = f.selections[0]![0]!;
  }, true);
  const reports: unknown[] = [];
  const result = f.api.selectModelSettings('future-model', 'low', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync();
  expect(await result).toBe(false);
  expect(clicks).not.toHaveBeenCalled();
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'failed', failedPhase: 'open', failure: 'changed' });
});

it('refuses click when previously absent native effort appears after Enter without a portal', async () => {
  vi.useFakeTimers();
  const f = fixture(), trigger = page.window.document.querySelector('button')!;
  trigger.setAttribute('data-composer-navigation-target', 'reasoning');
  expect(trigger.hasAttribute('data-selected-reasoning-effort')).toBe(false);
  trigger.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.stopImmediatePropagation();
    trigger.setAttribute('data-selected-reasoning-effort', 'high');
  }, true);
  const clicks = vi.fn(); trigger.addEventListener('click', clicks);
  const reports: unknown[] = [];
  const result = f.api.selectModelSettings('future-model', 'ultra', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync();
  expect(await result).toBe(false);
  expect(clicks).not.toHaveBeenCalled();
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'failed', failedPhase: 'open', failure: 'changed' });
});

it('reads picker state once fiber metadata hydrates without an extra DOM mutation', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const savedVersions = f.props.modelsData.versions;
  f.props.modelsData.versions = [];
  page.window.setTimeout(() => { f.props.modelsData.versions = savedVersions; }, 300);

  const result = f.api.selectModelSettings('future-model', 'ultra');
  await vi.runAllTimersAsync();
  expect(await result).toBe(true);
});

it('skips the fallback click when cancelled during the remounted trigger wait', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const doc = page.window.document;
  const trigger = doc.querySelector('button')!;
  const fresh = doc.createElement('button');
  fresh.type = 'button';
  fresh.setAttribute('aria-haspopup', 'menu');
  fresh.textContent = 'Denkaufwand';
  (fresh as any).__reactFiber$test = (trigger as any).__reactFiber$test;
  let active = true;
  let remounted = false;
  doc.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target === trigger && !remounted) {
      remounted = true;
      event.stopImmediatePropagation();
      trigger.replaceWith(fresh);
    }
  }, true);
  const freshEnter = vi.fn(() => { active = false; });
  const freshClick = vi.fn();
  fresh.addEventListener('keydown', event => { if (event.key === 'Enter') freshEnter(); });
  fresh.addEventListener('click', freshClick);

  const result = f.api.selectModelSettings('future-model', 'low', () => active);
  await vi.runAllTimersAsync();
  expect(await result).toBe(false);
  expect(freshEnter).toHaveBeenCalledTimes(1);
  expect(freshClick).not.toHaveBeenCalled();
});

it('skips duplicate Enter and click when the picker opens before retrying a re-acquired trigger', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const doc = page.window.document;
  const trigger = doc.querySelector('button')!;
  const renderPanel = attachMockPickerPanel(doc, f, trigger);
  const retryEnter = vi.fn();
  const retryClick = vi.fn();
  let blockedFirst = false;
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.target !== trigger) return;
    if (!blockedFirst) {
      blockedFirst = true;
      event.stopImmediatePropagation();
      // Hide trigger during initial wait so readyTrigger pauses until the open picker mounts.
      trigger.hidden = true;
      return;
    }
    retryEnter();
  }, true);
  trigger.addEventListener('click', retryClick);

  const result = f.api.selectModelSettings('future-model', 'low');
  await vi.advanceTimersByTimeAsync(1550);
  trigger.hidden = false;
  renderPanel();
  await vi.runAllTimersAsync();
  expect(await result).toBe(true);
  expect(retryEnter).not.toHaveBeenCalled();
  expect(retryClick).not.toHaveBeenCalled();
});

it('never clicks an owned control if Enter changed native effort without a mounted portal', async () => {
  vi.useFakeTimers();
  const f = fixture(), trigger = page.window.document.querySelector('button')!;
  trigger.setAttribute('data-composer-navigation-target', 'reasoning');
  trigger.setAttribute('data-selected-reasoning-effort', 'medium');
  trigger.addEventListener('keydown', event => { if (event.key !== 'Enter') return;
    event.stopImmediatePropagation(); trigger.setAttribute('data-selected-reasoning-effort', 'high'); }, true);
  const clicked = vi.fn(); trigger.addEventListener('click', clicked);
  const reports: unknown[] = [];
  const result = f.api.selectModelSettings('future-model', 'ultra', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync(); expect(await result).toBe(false); expect(clicked).not.toHaveBeenCalled();
  expect(f.api.modelSelectionFailure()).toContain('picker did not open');
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'failed', failedPhase: 'open', failure: 'changed' });
});
it('never clicks an owned control if Enter changed account-selected Fiber state without a portal', async () => {
  vi.useFakeTimers();
  const f = fixture(), trigger = page.window.document.querySelector('button')!;
  trigger.addEventListener('keydown', event => { if (event.key !== 'Enter') return;
    event.stopImmediatePropagation(); f.state.currentBucket = 1; f.state.currentSelection = f.selections[0]![0]!; }, true);
  const clicked = vi.fn(); trigger.addEventListener('click', clicked);
  const reports: unknown[] = [];
  const result = f.api.selectModelSettings('future-model', 'ultra', () => true, (value: unknown) => reports.push(value));
  await vi.runAllTimersAsync(); expect(await result).toBe(false); expect(clicked).not.toHaveBeenCalled();
  expect(modelSelectionDiagnostic.parse(reports.at(-1))).toMatchObject({ outcome: 'failed', failedPhase: 'open', failure: 'changed' });
});

// The drift canary: why an empty read is empty, and when that counts as a changed ChatGPT shape.
const askPicker = (win: any) => new Promise<any>(resolve => {
  const receive = (event: MessageEvent) => {
    if (event.data?.source !== 'clf-picker-reply') return;
    win.removeEventListener('message', receive); resolve(event.data);
  };
  win.addEventListener('message', receive);
  win.postMessage({ source: 'clf-picker-ask', nonce: 'canary' }, win.location.origin);
});
it('answers an empty picker read with one reason word from a closed set, and a good read with none', async () => {
  fixture();
  const ok = await askPicker(page.window);
  expect(ok.picker).not.toBeNull();
  expect(ok).not.toHaveProperty('reason');
  type Fixture = ReturnType<typeof fixture>;
  const cases: Array<[string, (f: Fixture) => void]> = [
    ['no-models-data', f => { (f.props as any).modelsData = {}; }],
    ['over-bounds', f => { (f.props as any).modelsData = { versions: Array.from({ length: 49 }, (_, i) => ({ id: `v${i}`, displayTextForIntelligence: `V${i}`, enabled: true })) }; }],
    ['no-version', f => { for (const version of f.versions) (version as any).enabled = false; }],
    ['no-choice', f => { for (const choice of f.selections[0]!) (choice as any).modelSlug = null; }],
    ['no-current', f => { f.state.currentBucket = 99; }],
    ['selection-mismatch', f => { f.state.currentSelection = f.selections[0]![0]!; }]
  ];
  for (const [reason, change] of cases) {
    const f = fixture();
    change(f);
    const answer = await askPicker(page.window);
    expect({ reason, picker: answer.picker, got: answer.reason }).toEqual({ reason, picker: null, got: reason });
  }
});
it('says no-owner when nothing carries the picker state, and no-trigger when there is no picker button at all', async () => {
  fixture();
  ((page.window.document.querySelector('button') as any).__reactFiber$test).memoizedProps = {};
  expect((await askPicker(page.window)).reason).toBe('no-owner');
  fixture();
  page.window.document.querySelector('button')!.remove();
  expect((await askPicker(page.window)).reason).toBe('no-trigger');
});
function canaryClock(win: any) { let now = 1_000_000; win.Date.now = () => now; return { advance: (ms: number) => { now += ms; } }; }
it('calls the picker drift only after the same structural reason is read twice, five seconds apart', async () => {
  const f = fixture(); const clock = canaryClock(page.window);
  expect(await f.api.pickerShape({ wait: async () => {} })).toBe('ok');
  (f.props as any).modelsData = {};
  // One structural miss is read again after the wait; the wait here is the five seconds.
  expect(await f.api.pickerShape({ wait: async () => clock.advance(5_100) })).toBe('drift:no-models-data');
  // The same miss is not read again unless it persists: a recovery clears it at once.
  (f.props as any).modelsData = { versions: f.versions };
  expect(await f.api.pickerShape({ wait: async () => {} })).toBe('ok');
});
it('does not call a structural miss drift when the two reads are less than five seconds apart', async () => {
  const f = fixture(); const clock = canaryClock(page.window);
  (f.props as any).modelsData = {};
  expect(await f.api.pickerShape({ wait: async () => clock.advance(1_000) })).toBe('hydrating');
});
it('never calls a loading-looking read drift: no-current, a timeout and a recovered read stay hydrating or ok', async () => {
  const f = fixture(); const clock = canaryClock(page.window);
  f.state.currentBucket = 99;
  expect(await f.api.pickerShape({ wait: async () => clock.advance(60_000) })).toBe('hydrating');
  expect(await f.api.pickerShape({ wait: async () => clock.advance(60_000) })).toBe('hydrating');
  // A miss that clears before the second read is a transient one.
  const g = fixture(); const gclock = canaryClock(page.window);
  (g.props as any).modelsData = {};
  expect(await g.api.pickerShape({ wait: async () => { (g.props as any).modelsData = { versions: g.versions }; gclock.advance(5_100); } })).toBe('ok');
});
it('treats a page with no picker, and the Work surface, as not shown rather than drift', async () => {
  const f = fixture(); const clock = canaryClock(page.window);
  page.window.document.querySelector('button')!.remove();
  expect(await f.api.pickerShape({ wait: async () => clock.advance(5_100) })).toBe('not-shown');
  const g = fixture(); const gclock = canaryClock(page.window);
  (g.props as any).modelsData = {};
  page.window.document.body.insertAdjacentHTML('beforeend', '<button role="radio" data-tpp-toggle-value="work" aria-checked="true">Work</button>');
  expect(await g.api.pickerShape({ wait: async () => gclock.advance(5_100) })).toBe('not-shown');
});
it('does not confirm drift when the person selects the Work surface during the five-second wait', async () => {
  const f = fixture(); const clock = canaryClock(page.window);
  (f.props as any).modelsData = {};
  const shape = await f.api.pickerShape({ wait: async () => {
    page.window.document.body.insertAdjacentHTML('beforeend', '<button role="radio" data-tpp-toggle-value="work" aria-checked="true">Work</button>');
    clock.advance(5_100);
  } });
  expect(shape).toBe('not-shown');
});
it('does not confirm drift across a move to another chat, and drops a read that finishes after it', async () => {
  const f = fixture(); const clock = canaryClock(page.window);
  (f.props as any).modelsData = {};
  // The page moves to another chat while the first miss waits for its confirmation read.
  expect(await f.api.pickerShape({ wait: async () => { f.api.resetPickerWatch(); clock.advance(5_100); } })).toBe('unknown');
  // A fresh page lifetime starts a new watch: one miss there is not drift either.
  expect(await f.api.pickerShape({ wait: async () => clock.advance(1_000) })).toBe('hydrating');
  // A read that was in flight when the page moved is not noted at all.
  const g = fixture();
  (g.props as any).modelsData = {};
  const pending = g.api.pickerShape({ wait: async () => {} });
  g.api.resetPickerWatch();
  expect(await pending).toBe('unknown');
});

it('gives each confirmed drift its own episode id: the same while it lasts, a new one after the picker read again', async () => {
  const f = fixture(); const clock = canaryClock(page.window);
  expect(f.api.pickerEpisode()).toBeNull();
  (f.props as any).modelsData = {};
  expect(await f.api.pickerShape({ wait: async () => clock.advance(5_100) })).toBe('drift:no-models-data');
  const first = f.api.pickerEpisode();
  expect(first).toMatch(/^[0-9a-f]{8}\.[1-9][0-9]{0,5}$/);
  // The same drift read again is the same episode.
  expect(await f.api.pickerShape({ wait: async () => clock.advance(5_100) })).toBe('drift:no-models-data');
  expect(f.api.pickerEpisode()).toBe(first);
  // An ordinary read recovers it without anyone asking for the shape (a model discovery, a send)...
  (f.props as any).modelsData = { versions: f.versions };
  expect(await f.api.modelPickerReadable()).toBe(true);
  expect(f.api.pickerEpisode()).toBeNull();
  // ...so the same drift coming back is a new episode.
  (f.props as any).modelsData = {};
  expect(await f.api.pickerShape({ wait: async () => clock.advance(5_100) })).toBe('drift:no-models-data');
  expect(f.api.pickerEpisode()).not.toBe(first);
  expect(f.api.pickerEpisode()!.split('.')[0]).toBe(first!.split('.')[0]);
});
it('tells two pages apart in the episode id', async () => {
  const episode = async () => {
    const f = fixture(); const clock = canaryClock(page.window);
    (f.props as any).modelsData = {};
    await f.api.pickerShape({ wait: async () => clock.advance(5_100) });
    return f.api.pickerEpisode() as string;
  };
  const a = await episode(), b = await episode();
  expect(a.split('.')[0]).not.toBe(b.split('.')[0]);
});

it('keeps Standard and explicit account rows separate when their model slug and effort are identical', async () => {
  const f = fixture('', 0, true);
  f.versions[0]!.displayTextForIntelligence = 'Standard';
  f.versions[1]!.displayTextForIntelligence = 'GPT-6.2 Sol';
  // Same execution lane in two different native rows. Disabled Pro must not leak.
  f.selections[1] = [{...f.selections[0]![0]!}];
  const before = f.state.currentSelection;
  const models = await f.api.inspectModelSettings();
  expect(models.flatMap((m:any)=>m.aliases)).not.toContain('gpt-5-6-thinking');
  expect(models.map((x: any) => x.label)).toEqual(['Standard', 'GPT-6.2 Sol']);
  expect(models[0].id).not.toBe(models[1].id);
  expect(models[1].efforts).toEqual(['medium']);
  expect(f.state.currentSelection).toBe(before);
  const versions = () => f.actions.mock.calls.filter(([action]) => action === 'version').length;
  const count = versions();
  expect(await f.api.selectModelSettings(models[1].id, 'medium')).toBe(true);
  expect(f.state.selectedVersionEntry.id).toBe('future');
  expect(f.api.visibleModelSelection(true)).toMatchObject({model:'gpt-5-6-thinking',pickerRow:models[1].id});
  expect(versions()).toBe(count + 1);
  expect(await f.api.selectModelSettings(models[1].id, 'medium')).toBe(true);
  expect(versions()).toBe(count + 1); // already there: no probing other rows
  expect(await f.api.selectModelSettings(models[1].id, 'ultra')).toBe(false);
  expect(f.state.selectedVersionEntry.id).toBe('future');
  expect(await f.api.selectModelSettings(models[0].id, 'medium')).toBe(true);
  expect(f.state.selectedVersionEntry.id).toBe('latest');
});

it('cleans up the animation override after a retained row fails to open a slider', async () => {
  const f = fixture('', 0, true);
  const doc = page.window.document;
  const styles = () => [...doc.head.querySelectorAll('style')].filter(s => s.textContent?.includes('composer-intelligence-picker-content'));
  const observed: number[] = [];
  doc.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target === doc.querySelector('button')) observed.push(styles().length); });
  const rows = await f.api.inspectModelSettings();
  const older = rows.find((r: any) => r.label === 'Neues Modell');
  expect(older).toBeDefined();
  observed.length = 0;
  expect(await f.api.selectModelSettings(older.id, 'ultra')).toBe(false);
  expect(observed.length).toBeGreaterThanOrEqual(2); // first open, then reopen for missing effort control
  expect(observed.every(n => n === 1)).toBe(true);
  expect(styles()).toHaveLength(0);
});

it('keeps equal effort names on distinct Standard model lanes without enabling denied lanes', async () => {
  const f = fixture('', 0, true);
  const sol = f.selections[0]![0]!;
  f.selections[0]!.push({...sol, bucket: 4, modelSlug: 'other-model', category: {...sol.category, shortLabel: 'Other model'}});
  const rows = await f.api.inspectModelSettings();
  const a = rows.find((r: any) => r.id.endsWith('-gpt-5-6-thinking'));
  const b = rows.find((r: any) => r.id.endsWith('-other-model'));
  expect(a.aliases).toContain('gpt-5-6-thinking'); expect(b.aliases).toContain('other-model');
  expect(a.efforts).toEqual(['medium','high']); expect(b.efforts).toEqual(['medium']);
  expect(rows.some((r: any) => r.id.endsWith('-gpt-6-pro'))).toBe(false);
  expect(await f.api.selectModelSettings(b.id,'medium')).toBe(true);
  expect(f.state.currentSelection.modelSlug).toBe('other-model');
  expect(await f.api.selectModelSettings(a.id,'medium')).toBe(true);
  expect(f.state.currentSelection.modelSlug).toBe('gpt-5-6-thinking');
});

it('reaches and restores an older row in its controlled sibling portal', async () => {
  const f = fixture('',0,false,true);
  expect(await f.api.selectModelSettings('future-model','ultra')).toBe(true);
  expect(f.state.selectedVersionEntry.id).toBe('future');
  expect(await f.api.selectModelSettings('gpt-5-6-thinking','high')).toBe(true);
  expect(f.state.selectedVersionEntry.id).toBe('latest');
});

it('does not adopt a row selected as a side effect of opening an existing conversation picker', async () => {
  const f = fixture();
  page.window.history.replaceState({}, '', '/c/test-existing');
  const before = f.state.currentSelection;
  page.window.document.querySelector('button')!.addEventListener('keydown', () => {
    f.state.currentBucket = f.selections[0]![0]!.bucket; f.state.currentSelection = f.selections[0]![0]!;
  }, {once:true});
  const failure=vi.fn();
  expect(await f.api.inspectModelSettings(()=>true,failure)).toBeNull();
  expect(f.state.currentSelection).toBe(before);
  expect(failure).toHaveBeenCalledWith('model_unconfirmed');
});

it('captures translated lane captions in verified slider order and returns to the original position',async()=>{
  const f=fixture('',0,true,false,true);
  const c=f.selections[0]![0]!;
  f.selections[0]!.splice(2,1,{...c,bucket:3,modelSlug:'other-model'});
  const rows=await f.api.inspectModelSettings();
  const lanes=rows.filter((r:any)=>r.label.startsWith('Aktuell · ')).flatMap((r:any)=>r.pickerLanes??[]).sort((a:any,b:any)=>a.order-b.order);
  expect(rows.find((r:any)=>r.label==='Neues Modell').pickerLanes.map((c:any)=>[c.effort,c.order,c.caption])).toEqual([['low',0,undefined],['ultra',1,undefined]]); // retained model list exposes no slider caption
  expect(lanes.map((c:any)=>c.caption)).toEqual(['Modell 1 · Nivå standard','Modell 2 · Nivå extended','Modell 3 · Nivå standard']);
  expect(f.state.currentBucket).toBe(2);
  expect(f.state.selectedVersionEntry.id).toBe('latest');
});

it('keeps native lane order for a row whose efforts are unique',async()=>{
 const f=fixture('',0,true,false,true);f.selections[0]!.splice(2);
 f.selections[0]!.reverse();
 const rows=await f.api.inspectModelSettings();
 expect(rows[0].pickerLanes.map((c:any)=>[c.effort,c.order,c.caption])).toEqual([['high',0,'Modell 2 · Nivå extended'],['medium',1,'Modell 1 · Nivå standard']]);
});

it('refuses duplicate available buckets even if the scoped row and effort already look selected', async () => {
  const f = fixture('',0,true);
  const current = f.state.currentSelection;
  f.selections[0]!.push({...current,bucket:7});
  const traces: unknown[]=[];
  const row=nativeLanes('latest','Aktuell',current.modelSlug,'high')[0]!.row;
  expect(await f.api.selectModelSettings(row,'high',()=>true,(r:unknown)=>traces.push(r))).toBe(false);
  expect(modelSelectionDiagnostic.parse(traces.at(-1))).toMatchObject({failure:'ambiguous-choice',outcome:'failed'});
  expect(f.state.currentSelection).toBe(current);
});
