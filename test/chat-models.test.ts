import { REASONING_EFFORTS } from '../src/shared/session.js';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { getChatModels, requestChatModels, pendingChatModelRequest, observeChatModels, resetChatModelsForTests, configureChatModelDiscovery, startChatModelDiscovery, restoreChatModels, refreshForUnoffered, wantsSelectionCatalog, observeSelectionCatalog, retryPassiveCatalogOnPageReturn } from '../src/main/chat-models.js';
import { resumeModelSelection, wakeModelSelection } from '../src/main/resume-model.js';
const saved = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../src/main/durable.js', () => ({
  readDurable: async () => saved.value,
  writeDurableSoon: (_name: string, value: unknown) => { saved.value = structuredClone(value); },
  writeDurableNow: async (_name: string, value: unknown) => { saved.value = structuredClone(value); }
}));
const models = [{ id: 'gpt-example', label: 'GPT Example', efforts: ['none', 'medium', 'high', 'xhigh'] }];
beforeEach(() => { resetChatModelsForTests(); saved.value = null; vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());
describe('durable observed ChatGPT model catalog', () => {
  it('does not dispatch a native refresh before the previous catalog is durably fenced', async () => {
    const durable = await import('../src/main/durable.js');
    const oldModels = [{ id: 'gpt-example', label: 'GPT Example', efforts: ['medium'] }];
    saved.value = { observedAt: Date.now() - 1000, models: oldModels };
    await restoreChatModels();
    const wake = vi.fn(async () => {});
    configureChatModelDiscovery({ wake, changed: () => {} });
    let release!: () => void;
    let entered!: () => void;
    const writeEntered = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const write = vi.spyOn(durable, 'writeDurableNow').mockImplementation(async (name, value) => {
      if (name === 'chat-models') { entered(); await held; saved.value = structuredClone(value); }
    });
    try {
      await startChatModelDiscovery(true);
      await Promise.resolve();
      expect(wake, 'native discovery must not begin before the crash-recovery marker is on disk').not.toHaveBeenCalled();
      expect(saved.value).toEqual({ observedAt: Date.now() - 1000, models: oldModels });
      release();
      await writeEntered;
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(saved.value).toMatchObject({ models: oldModels, refreshFailed: true });
      expect(wake).toHaveBeenCalledTimes(1);
    } finally { release(); write.mockRestore(); }
  });
  it.each([-1, 0, 3_599_999, 3_600_000])('reuses a stored catalog at the exact freshness boundary (age %s)', async age => {
    saved.value = { observedAt: Date.now() - age, models };
    await restoreChatModels();
    const eligible = age < 0 || age >= 3_600_000;
    expect(wantsSelectionCatalog()).toBe(eligible);
    const updated = [{ id: 'new-model', label: 'New model', efforts: ['medium'] }];
    expect(observeSelectionCatalog(updated)).toBe(eligible);
    expect(getChatModels().models).toEqual(eligible ? updated : models);
    expect(pendingChatModelRequest()).toBeNull();
  });
  it.each([null, { observedAt: -1, models }, { observedAt: 1, models: [{ id: 'bad model', label: 'Invalid', efforts: ['high'] }] }])('does not replace a missing or damaged saved catalog through selection (%j)', async value => {
    saved.value = value;
    await restoreChatModels();
    expect(wantsSelectionCatalog()).toBe(false);
    expect(observeSelectionCatalog(models)).toBe(false);
    expect(getChatModels()).toMatchObject({ state: 'unknown', models: [] });
    expect(pendingChatModelRequest()).toBeNull();
    expect(saved.value).toEqual(value);
  });
  it('retries a missing-page startup once when an existing chosen page returns, without a browser-open grant', () => {
    requestChatModels(false);
    const first = pendingChatModelRequest()!;
    expect(observeChatModels({ nonce: first.nonce, waiting: 'page_unreachable' })).toBe(true);
    vi.advanceTimersByTime(120000);
    expect(getChatModels()).toMatchObject({ state: 'unavailable', models: [], error: expect.any(String) });
    expect(retryPassiveCatalogOnPageReturn()).toBe(true);
    const second = pendingChatModelRequest()!;
    expect(second).toMatchObject({ allowOpen: false });
    expect(second.nonce).not.toBe(first.nonce);
    expect(retryPassiveCatalogOnPageReturn()).toBe(false);
    expect(observeChatModels({ nonce: second.nonce, waiting: 'page_unreachable' })).toBe(true);
    vi.advanceTimersByTime(120000);
    expect(retryPassiveCatalogOnPageReturn()).toBe(false);
    expect(pendingChatModelRequest()).toBeNull();
  });
  it('never retries a genuinely unreadable picker or a retained failed refresh as if a page were missing', () => {
    requestChatModels(false);
    const unreadable = pendingChatModelRequest()!;
    observeChatModels({ nonce: unreadable.nonce, models: null, error: 'picker_unavailable' });
    expect(retryPassiveCatalogOnPageReturn()).toBe(false);
    requestChatModels(false);
    observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models });
    requestChatModels(false);
    observeChatModels({ nonce: pendingChatModelRequest()!.nonce, waiting: 'page_unreachable' });
    vi.advanceTimersByTime(120000);
    expect(getChatModels()).toMatchObject({ state: 'ready', models, error: expect.any(String) });
    expect(retryPassiveCatalogOnPageReturn()).toBe(false);
  });
  it('gives the first explicit promotion a fresh budget without extending repeated Refresh clicks', () => {
    requestChatModels(false); const passive = pendingChatModelRequest()!;
    vi.advanceTimersByTime(80000);
    requestChatModels(true); const promoted = pendingChatModelRequest()!;
    expect(promoted).toEqual({ ...passive, allowOpen: true, expiresAt: passive.expiresAt + 80000 });
    vi.advanceTimersByTime(80000); requestChatModels(true);
    expect(pendingChatModelRequest()).toEqual(promoted);
    vi.advanceTimersByTime(40000);
    expect(pendingChatModelRequest()).toBeNull(); expect(getChatModels().state).toBe('unavailable');
  });
  it('keeps nonce-bound waiting separate from model evidence and retains the last problem at expiry', () => {
    requestChatModels(); observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models });
    requestChatModels(); const request = pendingChatModelRequest()!;
    expect(observeChatModels({ nonce: request.nonce, waiting: 'generating' })).toBe(true);
    expect(getChatModels()).toMatchObject({ state: 'pending', models, waiting: expect.stringContaining('generating') });
    expect(pendingChatModelRequest()).toEqual(request);
    expect(observeChatModels({ nonce: request.nonce, waiting: 'inspecting' })).toBe(true);
    vi.advanceTimersByTime(120000);
    expect(getChatModels()).toMatchObject({ state: 'ready', models, error: expect.stringMatching(/timed out.*generating/) });
    expect(getChatModels().waiting).toBeUndefined();
    requestChatModels();
    expect(observeChatModels({ nonce: request.nonce, waiting: 'draft' })).toBe(false);
    expect(observeChatModels({ nonce: pendingChatModelRequest()!.nonce, waiting: 'arbitrary-page-text' })).toBe(false);
    observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models });
    expect(getChatModels().error).toBeUndefined(); expect(getChatModels().waiting).toBeUndefined();
  });
  it('settles native picker close failure immediately while retaining observed choices', () => {
    requestChatModels(); observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models });
    requestChatModels();
    expect(observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models: null, error: 'picker_close_failed' })).toBe(true);
    expect(pendingChatModelRequest()).toBeNull();
    expect(getChatModels()).toMatchObject({ state: 'ready', models, error: expect.any(String) });
  });
  it('restores successful choices after restart without restoring browser opening authority', async () => {
    requestChatModels(); observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models });
    resetChatModelsForTests(); await restoreChatModels();
    expect(getChatModels()).toMatchObject({ state: 'ready', models });
    expect(pendingChatModelRequest()).toBeNull();
    const wake = vi.fn(async () => {}); configureChatModelDiscovery({ wake, changed: () => {} });
    await startChatModelDiscovery(false);
    expect(wake).not.toHaveBeenCalled();
  });
  // #2305: the extension skips a version it cannot open and says so next to the models it did read.
  it('accepts the models of the readable versions together with the skipped-versions note, and logs it', async () => {
    const { getLog } = await import('../src/main/logger.js');
    requestChatModels(); const nonce = pendingChatModelRequest()!.nonce;
    expect(observeChatModels({ nonce, models, error: 'versions_skipped' })).toBe(true);
    expect(getChatModels()).toMatchObject({ state: 'ready', models });
    expect(getChatModels().error).toBeUndefined();
    expect(getLog().some(entry => entry.message.includes(`model discovery observed id=${nonce} models=1`) && entry.message.includes('error=versions_skipped'))).toBe(true);
  });
  it('retains requested Resume/Wake model after a failed Refresh and app restart', async () => {
    const oldModels = [{ id: 'gpt-example', label: 'GPT Example', efforts: ['medium'] }];
    const requested = { model: 'gpt-example', reasoningEffort: 'high' as const };
    saved.value = { observedAt: Date.now() - 10_000, models: oldModels };
    await restoreChatModels();
    requestChatModels(false);
    const failed = pendingChatModelRequest()!;
    expect(observeChatModels({ nonce: failed.nonce, models: null, error: 'picker_unavailable' })).toBe(true);
    expect(resumeModelSelection(requested)).toEqual(requested);
    expect(wakeModelSelection(requested)).toEqual(requested);
    expect(saved.value).toMatchObject({ models: oldModels, refreshFailed: true });
    resetChatModelsForTests();
    await restoreChatModels();
    expect(getChatModels()).toMatchObject({ state: 'ready', models: oldModels, error: expect.any(String) });
    expect(pendingChatModelRequest()).toBeNull();
    expect(resumeModelSelection(requested)).toEqual(requested);
    expect(wakeModelSelection(requested)).toEqual(requested);
  });
  it('accepts an authorized fresh native selection immediately after failed Refresh restart even if the retained catalog is younger than one hour', async () => {
    const oldModels = [{ id: 'gpt-example', label: 'GPT Example', efforts: ['medium'] }];
    const freshModels = [{ id: 'gpt-example', label: 'GPT Example', efforts: ['medium', 'high'] }];
    const requested = { model: 'gpt-example', reasoningEffort: 'high' as const };
    saved.value = { observedAt: Date.now() - 60_000, models: oldModels, refreshFailed: true };
    await restoreChatModels();
    expect(resumeModelSelection(requested)).toEqual(requested);
    expect(wakeModelSelection(requested)).toEqual(requested);
    // The old success is only 60 s old, but a *subsequent* unsuccessful native
    // refresh made its availability claims unsafe to rely on. The next native
    // selection under a real authorized Send is fresh evidence and must win.
    expect(wantsSelectionCatalog()).toBe(true);
    expect(observeSelectionCatalog(freshModels)).toBe(true);
    expect(saved.value).toMatchObject({ models: freshModels });
    expect(saved.value).not.toHaveProperty('refreshFailed');
    resetChatModelsForTests();
    await restoreChatModels();
    expect(getChatModels().error).toBeUndefined();
    expect(resumeModelSelection(requested)).toEqual(requested);
    expect(wakeModelSelection(requested)).toEqual(requested);
  });
  it('survives successive unsuccessful Refresh/restart cycles without accepting invalid evidence or losing High', async () => {
    const oldModels = [{ id: 'gpt-example', label: 'GPT Example', efforts: ['medium'] }];
    const newerModels = [{ id: 'gpt-example', label: 'GPT Example', efforts: ['medium', 'high'] }];
    const high = { model: 'gpt-example', reasoningEffort: 'high' as const };
    saved.value = { observedAt: Date.now() - 30_000, models: oldModels };
    await restoreChatModels();
    for (let n = 0; n < 3; n++) {
      requestChatModels(false);
      const current = pendingChatModelRequest();
      expect(current?.allowOpen).toBe(false);
      expect(observeChatModels({ nonce: current!.nonce, models: null,
        error: n % 2 ? 'picker_close_failed' : 'picker_unavailable' })).toBe(true);
      expect(saved.value).toMatchObject({ models: oldModels, refreshFailed: true });
      resetChatModelsForTests();
      await restoreChatModels();
      expect(pendingChatModelRequest()).toBeNull();
      expect(wantsSelectionCatalog()).toBe(true);
      expect(resumeModelSelection(high)).toEqual(high);
      expect(wakeModelSelection(high)).toEqual(high);
      // A corrupted or unselected observation cannot clear the durable fence.
      expect(observeSelectionCatalog([...oldModels, ...oldModels])).toBe(false);
      expect(saved.value).toHaveProperty('refreshFailed', true);
    }
    expect(observeSelectionCatalog(newerModels)).toBe(true);
    expect(saved.value).not.toHaveProperty('refreshFailed');
    resetChatModelsForTests();
    await restoreChatModels();
    expect(getChatModels().error).toBeUndefined();
    expect(wantsSelectionCatalog()).toBe(false);
    expect(resumeModelSelection(high)).toEqual(high);
    expect(wakeModelSelection(high)).toEqual(high);
  });
  it('clears persisted failed-Refresh authority only after a valid new native catalog', async () => {
    const oldModels = [{ id: 'gpt-example', label: 'GPT Example', efforts: ['medium'] }];
    const requested = { model: 'gpt-example', reasoningEffort: 'high' as const };
    saved.value = { observedAt: Date.now() - 3_600_001, models: oldModels, refreshFailed: true };
    await restoreChatModels();
    expect(resumeModelSelection(requested)).toEqual(requested);
    expect(wakeModelSelection(requested)).toEqual(requested);
    expect(observeSelectionCatalog(oldModels)).toBe(true);
    expect(saved.value).not.toHaveProperty('refreshFailed');
    expect(resumeModelSelection(requested)).toEqual({ ...requested, reasoningEffort: null });
    expect(wakeModelSelection(requested)).toEqual({ ...requested, reasoningEffort: null });
    resetChatModelsForTests();
    await restoreChatModels();
    expect(getChatModels().error).toBeUndefined();
  });
  it('does not accept malformed stored failed-refresh flags as native evidence', async () => {
    saved.value = { observedAt: Date.now(), models, refreshFailed: 'yes' };
    await restoreChatModels();
    expect(getChatModels()).toMatchObject({ state: 'unknown', models: [] });
    expect(pendingChatModelRequest()).toBeNull();
  });
  it('retains resume and wake after failed refresh until fresh-chat selection observes a new catalog', async () => {
    const oldModels = [{ id: 'gpt-example', label: 'GPT Example', efforts: ['medium'] }];
    const newModels = [...oldModels, { id: 'new-model', label: 'New Model', efforts: ['high'] }];
    const requested = { model: 'gpt-example', reasoningEffort: 'high' as const };
    const fallback = { model: requested.model, reasoningEffort: null };
    saved.value = { observedAt: Date.now() - 3_600_001, models: oldModels };
    await restoreChatModels();
    expect(wantsSelectionCatalog()).toBe(true);
    for (const select of [resumeModelSelection, wakeModelSelection]) expect(select(requested)).toEqual(fallback);

    requestChatModels(false);
    const pending = pendingChatModelRequest()!;
    expect(pending.allowOpen).toBe(false);
    expect(wantsSelectionCatalog()).toBe(false);
    expect(observeSelectionCatalog(oldModels)).toBe(false); // A pending explicit refresh owns the catalog.
    for (const select of [resumeModelSelection, wakeModelSelection]) expect(select(requested)).toEqual(requested);

    expect(observeChatModels({ nonce: pending.nonce, models: null, error: 'picker_unavailable' })).toBe(true);
    expect(getChatModels()).toMatchObject({ state: 'ready', models: oldModels, error: expect.any(String) });
    expect(wantsSelectionCatalog()).toBe(true);
    for (const select of [resumeModelSelection, wakeModelSelection]) expect(select(requested)).toEqual(requested);

    // The authorized Send boundary is tested in input-delivery-integration; this exercises its accepted evidence.
    expect(observeSelectionCatalog(newModels)).toBe(true);
    expect(getChatModels()).toMatchObject({ state: 'ready', models: newModels, error: undefined });
    expect(saved.value).toEqual({ observedAt: Date.now(), models: newModels });
    expect(pendingChatModelRequest()).toBeNull();
    for (const select of [resumeModelSelection, wakeModelSelection]) expect(select(requested)).toEqual(fallback);
  });
  it('keeps usable choices through refresh and a failed refresh', () => {
    requestChatModels(); observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models });
    requestChatModels();
    expect(getChatModels()).toMatchObject({ state: 'pending', models });
    observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models: null });
    expect(getChatModels()).toMatchObject({ state: 'ready', models, error: expect.any(String) });
  });
  it('does not use retained refresh choices to remove a resume or wake request before native confirmation', () => {
    const oldModels = [{ id: 'gpt-example', label: 'GPT Example', efforts: ['medium'] }];
    const requested = { model: 'gpt-example', reasoningEffort: 'high' as const };
    requestChatModels(); observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models: oldModels });
    for (const select of [resumeModelSelection, wakeModelSelection]) {
      expect(select(requested)).toEqual({ model: requested.model, reasoningEffort: null });
    }
    requestChatModels(false);
    expect(getChatModels()).toMatchObject({ state: 'pending', models: oldModels });
    for (const select of [resumeModelSelection, wakeModelSelection]) expect(select(requested)).toEqual(requested);
    // A completed observation, not the retained list, decides the availability fallback again.
    observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models: oldModels });
    for (const select of [resumeModelSelection, wakeModelSelection]) {
      expect(select(requested)).toEqual({ model: requested.model, reasoningEffort: null });
    }
    requestChatModels();
    observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models: [{ ...oldModels[0], efforts: ['medium', 'high'] }] });
    for (const select of [resumeModelSelection, wakeModelSelection]) expect(select(requested)).toEqual(requested);
  });
  it('explains a missing native picker without claiming sign-in failure or inventing models', () => {
    requestChatModels();
    observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models: null, error: 'picker_unavailable' });
    expect(getChatModels()).toMatchObject({ state: 'unavailable', models: [], error: expect.stringContaining('native model picker') });
    for (const select of [resumeModelSelection, wakeModelSelection]) {
      expect(select({ model: 'gpt-example', reasoningEffort: 'high' })).toEqual({ model: null, reasoningEffort: null });
    }
  });
  it.each([
    ['failed observation', 'effort'],
    ['failed observation', 'model'],
    ['expired refresh', 'effort'],
    ['expired refresh', 'model']
  ] as const)('preserves the request after %s with the old %s missing', (failure, missing) => {
    const requested = { model: 'gpt-example', reasoningEffort: 'high' as const };
    const oldModels = [{ id: missing === 'effort' ? requested.model : 'other-model', label: 'Old', efforts: ['medium'] }];
    const fallback = { model: missing === 'effort' ? requested.model : null, reasoningEffort: null };
    requestChatModels(); observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models: oldModels });
    for (const select of [resumeModelSelection, wakeModelSelection]) expect(select(requested)).toEqual(fallback);
    requestChatModels(false);
    const pending = pendingChatModelRequest()!;
    for (const select of [resumeModelSelection, wakeModelSelection]) expect(select(requested)).toEqual(requested);
    if (failure === 'expired refresh') vi.advanceTimersByTime(120000);
    else observeChatModels({ nonce: pending.nonce, models: null, error: 'picker_close_failed' });
    expect(getChatModels()).toMatchObject({ state: 'ready', models: oldModels, error: expect.any(String) });
    for (const select of [resumeModelSelection, wakeModelSelection]) expect(select(requested)).toEqual(requested);
    expect(pendingChatModelRequest()).toBeNull();
    requestChatModels(); observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models: oldModels });
    for (const select of [resumeModelSelection, wakeModelSelection]) expect(select(requested)).toEqual(fallback);
  });
  it('rechecks browser startup when an unfinished discovery is explicitly opened again', async () => {
    const wake = vi.fn(async () => {}); configureChatModelDiscovery({ wake, changed: () => {} });
    await startChatModelDiscovery();
    const pending = pendingChatModelRequest()!;
    // The browser may have exited since the completed OS handoff. The shared
    // browser startup owner, not the catalog nonce, decides whether it is absent.
    await startChatModelDiscovery();
    expect(pendingChatModelRequest()).toEqual(pending);
    expect(wake.mock.calls).toEqual([[pending.nonce, true], [pending.nonce, true]]);
  });
  it('promotes a pending passive observation once when the user explicitly refreshes', async () => {
    const wake = vi.fn(async () => {}); configureChatModelDiscovery({ wake, changed: () => {} });
    await startChatModelDiscovery(false);
    const passive = pendingChatModelRequest()!;
    await Promise.all([startChatModelDiscovery(), startChatModelDiscovery()]);
    expect(pendingChatModelRequest()).toEqual({ ...passive, allowOpen: true });
    expect(wake.mock.calls).toEqual([[passive.nonce, false], [passive.nonce, true]]);
  });
  it('serializes explicit promotion behind an in-flight passive wake without duplicate opening', async () => {
    let release!: () => void;
    const wake = vi.fn((_nonce: string, _allowOpen: boolean) => new Promise<void>(resolve => { release = resolve; }));
    configureChatModelDiscovery({ wake, changed: () => {} });
    const passive = startChatModelDiscovery(false);
    const nonce = pendingChatModelRequest()!.nonce;
    const first = startChatModelDiscovery(), second = startChatModelDiscovery();
    expect(wake).toHaveBeenCalledTimes(1);
    release(); await passive; await Promise.resolve();
    expect(wake.mock.calls).toEqual([[nonce, false], [nonce, true]]);
    release(); await Promise.all([first, second]);
    expect(pendingChatModelRequest()).toMatchObject({ nonce, allowOpen: true });
  });
  it('observes existing tabs once on window show without opening Chrome or invalidating ready models', async () => {
    const wake = vi.fn(async () => {}); configureChatModelDiscovery({ wake, changed: () => {} });
    await startChatModelDiscovery(false);
    const request = pendingChatModelRequest()!;
    expect(request.allowOpen).toBe(false);
    expect(wake).toHaveBeenCalledWith(request.nonce, false);
    observeChatModels({ nonce: request.nonce, models });
    await startChatModelDiscovery(false); await startChatModelDiscovery(false);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(getChatModels()).toMatchObject({ state: 'ready', models });
  });
  it('shares explicit browser startup and publishes a bounded expiry without polling', async () => {
    let release!: () => void;
    const wake = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const changed = vi.fn(); configureChatModelDiscovery({ wake, changed });
    const first = startChatModelDiscovery(), second = startChatModelDiscovery();
    expect(wake).toHaveBeenCalledTimes(1);
    release(); await Promise.all([first, second]);
    vi.advanceTimersByTime(120000);
    expect(changed).toHaveBeenCalled();
    expect(getChatModels()).toMatchObject({ state: 'unavailable', error: expect.stringMatching(/timed out/) });
  });
  it('turns browser launch failure into visible retry state without inventing choices', async () => {
    configureChatModelDiscovery({ wake: async () => { throw new Error('Chrome not found'); }, changed: () => {} });
    expect(await startChatModelDiscovery()).toMatchObject({ state: 'unavailable', models: [], error: expect.stringMatching(/Chrome not found/) });
    expect(pendingChatModelRequest()).toBeNull();
  });
  it('returns pending while OS wake hangs and lets a new nonce retry after the bounded deadline', async () => {
    const wake = vi.fn(() => new Promise<void>(() => {}));
    configureChatModelDiscovery({ wake, changed: () => {} });
    expect(await startChatModelDiscovery()).toMatchObject({ state: 'pending' });
    const old = pendingChatModelRequest()!.nonce;
    await vi.advanceTimersByTimeAsync(120000);
    expect(getChatModels().state).toBe('unavailable');
    expect(await startChatModelDiscovery()).toMatchObject({ state: 'pending' });
    expect(pendingChatModelRequest()!.nonce).not.toBe(old);
    expect(wake).toHaveBeenCalledTimes(2);
  });
  it('reuses a pending request, accepts only its nonce, and detaches all public views', () => {
    expect(getChatModels().state).toBe('unknown');
    expect(requestChatModels().state).toBe('pending');
    const request = pendingChatModelRequest()!;
    requestChatModels(); expect(pendingChatModelRequest()).toEqual(request);
    expect(observeChatModels({ nonce: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', models })).toBe(false);
    expect(observeChatModels({ nonce: request.nonce, models })).toBe(true);
    const view = getChatModels(); expect(view.state).toBe('ready');
    view.models[0]!.label = 'mutated';
    expect(getChatModels().models[0]!.label).toBe('GPT Example');
    expect(observeChatModels({ nonce: request.nonce, models })).toBe(false);
  });
  it('expires requests but retains observed choices for this startup until explicit refresh', () => {
    requestChatModels(); const stale = pendingChatModelRequest()!;
    vi.advanceTimersByTime(120000);
    expect(observeChatModels({ nonce: stale.nonce, models })).toBe(false);
    expect(getChatModels().state).toBe('unavailable');
    requestChatModels(); observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models });
    vi.advanceTimersByTime(300000);
    expect(getChatModels()).toMatchObject({ state: 'ready', models });
    expect(requestChatModels()).toMatchObject({ state: 'pending', models });
  });
  it('bounds observations, excludes arbitrary metadata and refuses duplicate or invented efforts', () => {
    requestChatModels(); const nonce = pendingChatModelRequest()!.nonce;
    for (const invalid of [
      { nonce, models, accountId: 'private' },
      { nonce, models: Array(21).fill(models[0]) },
      { nonce, models: [models[0], models[0]] },
      { nonce, models: [{ ...models[0], efforts: ['invented'] }] },
      { nonce, models: [{ ...models[0], efforts: ['high', 'high'] }] },
      { nonce, models: [{ ...models[0], label: 'x'.repeat(81) }] }
    ]) expect(observeChatModels(invalid)).toBe(false);
    expect(observeChatModels({ nonce, models: null })).toBe(true);
    expect(getChatModels()).toMatchObject({ state: 'unavailable', models: [] });
    resetChatModelsForTests(); expect(pendingChatModelRequest()).toBeNull();
  });
});


it('publishes exactly all canonical observed efforts without dropping Low or imposing the retired five-level cap', () => {
  requestChatModels();
  const observed = [{ id: 'actual-sol', label: 'GPT-5.6 Sol', efforts: [...REASONING_EFFORTS] }];
  expect(observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models: observed })).toBe(true);
  expect(getChatModels()).toMatchObject({ state: 'ready', models: observed });
});

describe('a saved choice the stored catalog does not offer', () => {
  it('asks the open ChatGPT page once, and not again after a fresh catalog still lacks it', () => {
    requestChatModels(); observeChatModels({ nonce: pendingChatModelRequest()!.nonce, models });
    expect(pendingChatModelRequest()).toBeNull();
    refreshForUnoffered('goal helper 6');
    const request = pendingChatModelRequest()!;
    expect(request).toMatchObject({ allowOpen: false });
    refreshForUnoffered('goal helper 6');
    expect(pendingChatModelRequest()).toEqual(request);
    vi.advanceTimersByTime(1);
    observeChatModels({ nonce: request.nonce, models });
    refreshForUnoffered('goal helper 6');
    expect(pendingChatModelRequest()).toBeNull();
    refreshForUnoffered('default worker 6');
    expect(pendingChatModelRequest()).toMatchObject({ allowOpen: false });
  });
  it('does nothing before any catalog was observed', () => {
    refreshForUnoffered('goal helper 6');
    expect(pendingChatModelRequest()).toBeNull();
  });
});
