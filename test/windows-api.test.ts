import { describe, expect, it, vi } from 'vitest';
import { createWindowsComputerApi, WINDOWS_API_METHODS, WINDOWS_API_SCHEMAS, type WindowsComputerBackend } from '../src/main/computer/windows-api.js';
import { ComputerError, type WindowInfo, type Screenshot } from '../src/main/computer/index.js';
import { toolSchemaJson } from '../src/main/mcp/tool-declarations.js';

const window = { id: 42, app: 'C:\\Apps\\fixture.exe', title: 'Fixture' };
const nativeWindow: WindowInfo = { ...window, process: 'fixture', dpi: 144, x: 100, y: 200, width: 600, height: 450, state: 'open' };
const shot: Screenshot = { frameId: 1, data: 'AA==', width: 300, height: 225, region: { x: 100, y: 200, width: 600, height: 450 }, scale: 0.5, focused: false, captureMode: 'window', windowId: 42 };
function fixture() {
  const result: Awaited<ReturnType<WindowsComputerBackend['getWindowState']>> = {
    window: nativeWindow, screenshot: shot, snapshotId: 1, uiUnavailable: null,
    accessibility: { documentText: 'Document', selectedText: 'Doc', focusedElement: 'ref-1' },
    elements: [{ ref: 'ref-1', name: 'Toggle', role: 'CheckBox', automationId: '', enabled: true, offscreen: false, bounds: shot.region, imageBounds: null, imageCenter: null, actions: ['toggle', 'focus'], focused: true, selected: true }],
    related: [{ window: { ...nativeWindow, id: 43 }, screenshot: { ...shot, frameId: 2, windowId: 43, region: { x: 250, y: 350, width: 150, height: 150 }, width: 75, height: 75 } }]
  };
  const backend: WindowsComputerBackend = {
    getWindowState: vi.fn(async () => result),
    actAndObserve: vi.fn(async (_action, _input, opts, beforeInput, actionsDone) => {
      opts.check?.();
      beforeInput();
      actionsDone?.();
      return { result: { cursor: null, clipboard: [], completedCount: 1, routes: ['sendinput' as const] },
        observation: { ...result, screenshot: null, related: [] } };
    }),
    listWindows: vi.fn(async () => ({ windows: [nativeWindow], screen: shot.region })),
    listDesktopApps: vi.fn(async () => ({ apps: [{ id: window.app, displayName: 'Fixture', windows: [nativeWindow] }], truncated: false })),
    act: vi.fn(async () => ({ cursor: null, clipboard: [], completedCount: 1, routes: ['sendinput' as const] }))
  };
  return { backend, result, api: createWindowsComputerApi(backend) };
}

describe('Windows Window2 interface', () => {
  it('returns fresh text and authorizes its indexes after an observed input', async () => {
    const { api, backend } = fixture();
    const response = await api.type_text({ window, text: 'hello', observe: {} });
    expect(response).toMatchObject({ completed_count: 1, completed_routes: ['sendinput'], observation: { screenshots: [], accessibility: { tree: expect.stringContaining('Toggle') } } });
    expect(backend.actAndObserve).toHaveBeenCalledOnce();
    expect(backend.act).not.toHaveBeenCalled();
    await expect(api.click({ window, element_index: 0 })).resolves.toBeUndefined();
  });
  it('rejects invalid observe before input and preserves completed evidence on rejected publication', async () => {
    const { api, backend } = fixture();
    await expect(api.type_text({ window, text: 'hello', observe: { wait: { until: 'ui_appears' } } })).rejects.toThrow();
    expect(backend.actAndObserve).not.toHaveBeenCalled();
    await expect(api.type_text({ window, text: 'hello', observe: {} }, {
      check: () => undefined, actionsDone: () => undefined,
      validateResult: () => { throw new Error('transport rejected'); }
    })).rejects.toMatchObject({ completedCount: 1, completedRoutes: ['sendinput'], message: expect.stringContaining('CAPTURE_AFTER_FAILED') });
    expect(backend.actAndObserve).toHaveBeenCalledOnce();
    await expect(api.click({ window, element_index: 0 })).rejects.toThrow('STALE_WINDOW_STATE');
  });
  it('publishes the wait vocabulary instead of an opaque object while retaining strict runtime validation', () => {
    const schema = toolSchemaJson(WINDOWS_API_SCHEMAS.get_window_state) as any;
    expect(schema.properties.wait).toMatchObject({
      type: 'object', required: ['until'], additionalProperties: false,
      properties: { until: { enum: ['foreground', 'ui_appears', 'ui_disappears'] },
        query: { type: 'string', minLength: 1, maxLength: 256 },
        timeout_ms: { type: 'integer', minimum: 0, maximum: 10000 } }
    });
    expect(JSON.stringify(schema)).not.toMatch(/"(if|then|anyOf|oneOf)":/);
    expect(WINDOWS_API_SCHEMAS.get_window_state.safeParse({ window, wait: { until: 'ui_appears' } }).success).toBe(false);
    expect(WINDOWS_API_SCHEMAS.get_window_state.safeParse({ window, wait: { until: 'foreground', query: 'unexpected' } }).success).toBe(false);
    expect(WINDOWS_API_SCHEMAS.get_window_state.safeParse({ window, wait: { until: 'foreground', role: 'Button' } }).success).toBe(false);
    expect(WINDOWS_API_SCHEMAS.get_window_state.safeParse({ window, wait: { until: 'foreground', extra: true } }).success).toBe(false);
    expect(WINDOWS_API_SCHEMAS.get_window_state.safeParse({ window, wait: { until: 'ui_disappears', query: ' Saved ' } })).toMatchObject({ success: true, data: { wait: { query: 'Saved' } } });
  });
  it('passes a bounded text-only wait to the backend and returns its fresh state', async () => {
    const { api, backend, result } = fixture();
    result.screenshot = null; result.related = [];
    const state = await api.get_window_state({ window, wait: { until: 'ui_appears', query: 'Toggle', timeout_ms: 500 } });
    expect(backend.getWindowState).toHaveBeenLastCalledWith(expect.objectContaining({
      includeScreenshot: false, includeUi: true, wait: { until: 'ui_appears', query: 'Toggle', timeout_ms: 500 }, expectedApp: window.app
    }));
    expect(state.screenshots).toEqual([]);
    expect(state.accessibility?.tree).toContain('Toggle');
  });

  it('rejects invalid wait bounds and image requests without invoking the backend', async () => {
    const { api, backend } = fixture();
    for (const wait of [
      { until: 'ui_appears', query: ' ' }, { until: 'ui_disappears', query: 'x'.repeat(257) },
      { until: 'foreground', timeout_ms: -1 }, { until: 'foreground', timeout_ms: 10001 },
      { until: 'foreground', timeout_ms: 0.1 }
    ]) await expect(api.get_window_state({ window, wait })).rejects.toThrow();
    await expect(api.get_window_state({ window, include_screenshot: true, wait: { until: 'foreground' } })).rejects.toThrow();
    await expect(api.get_window_state({ window, include_text: false, wait: { until: 'foreground' } })).rejects.toThrow();
    expect(backend.getWindowState).not.toHaveBeenCalled();
  });

  it('fences a wait superseded by a later observation of the same caller', async () => {
    const { api, backend, result } = fixture();
    let finish!: () => void;
    vi.mocked(backend.getWindowState).mockImplementationOnce(async opts => {
      await new Promise<void>(resolve => { finish = resolve; });
      opts.check?.();
      return result;
    });
    const first = api.get_window_state({ window, wait: { until: 'foreground' } });
    const checked = expect(first).rejects.toThrow('STALE_WINDOW_STATE');
    await api.get_window_state({ window, include_text: true });
    finish();
    await checked;
    await expect(api.perform_secondary_action({ window, element_index: 0, action: 'Toggle' })).resolves.toBeUndefined();
  });

  it('does not publish wait indexes if validation or the live grant fails', async () => {
    const { api, backend, result } = fixture();
    result.screenshot = null; result.related = [];
    let allowed = true;
    const guard = {
      check: () => { if (!allowed) throw new ComputerError('TOOL_DISABLED: revoked'); },
      validateResult: () => { allowed = false; }
    };
    await expect(api.get_window_state({ window, wait: { until: 'foreground' } }, guard)).rejects.toThrow('TOOL_DISABLED');
    await expect(api.click({ window, element_index: 0 })).rejects.toThrow('STALE_WINDOW_STATE');
    expect(backend.act).not.toHaveBeenCalled();
  });

  it('defers wait index publication until the transport has checked the live grant', async () => {
    const { api, backend, result } = fixture();
    result.screenshot = null; result.related = [];
    let publish!: () => void;
    let allowed = true;
    result.publishRefs = vi.fn();
    await api.get_window_state({ window, wait: { until: 'foreground' } }, {
      check: () => { if (!allowed) throw new ComputerError('TOOL_DISABLED: revoked'); },
      validateResult: (_value, commit) => { publish = commit; }
    });
    await expect(api.click({ window, element_index: 0 })).rejects.toThrow('STALE_WINDOW_STATE');
    allowed = false;
    expect(publish).toThrow('TOOL_DISABLED');
    expect(result.publishRefs).not.toHaveBeenCalled();
    await expect(api.click({ window, element_index: 0 })).rejects.toThrow('STALE_WINDOW_STATE');
    expect(backend.act).not.toHaveBeenCalled();
  });

  it('invalidates pending and published observations before indexed input', async () => {
    const { api, backend } = fixture();
    await api.get_window_state({ window, include_text: true });
    api.invalidateObservations();
    await expect(api.click({ window, element_index: 0 })).rejects.toThrow('STALE_WINDOW_STATE');
    let publish!: () => void;
    await api.get_window_state({ window, wait: { until: 'foreground' } }, {
      check: () => {}, validateResult: (_value, commit) => { publish = commit; }
    });
    api.invalidateObservations();
    expect(publish).toThrow('STALE_WINDOW_STATE');
    expect(backend.act).not.toHaveBeenCalled();
  });

  it('exposes exactly the thirteen methods and defaults to image-only state', async () => {
    const { api, backend } = fixture();
    expect(WINDOWS_API_METHODS).toHaveLength(13);
    expect(await api.list_windows()).toEqual([{ ...window, state: 'open' }]);
    const state = await api.get_window_state({ window });
    expect(backend.getWindowState).toHaveBeenLastCalledWith(expect.objectContaining({ includeScreenshot: true, includeUi: false }));
    expect(state.accessibility).toBeNull();
    expect(state.window).toMatchObject({ state: 'open' });
    expect(state.screenshots[0]).toEqual({ id: 'frame-1', url: 'data:image/png;base64,AA==', width: 300, height: 225, originX: 100, originY: 200, zIndex: 0 });
    await expect(api.get_window_state({ window, include_screenshot: false, include_text: false })).rejects.toThrow('At least one');
  });
  it('routes popup image coordinates to the exact frame and consumes state', async () => {
    const { api, backend } = fixture();
    await api.get_window_state({ window });
    await api.click({ window, screenshotId: 'frame-2', x: 15, y: 15, mouse_button: 'r', click_count: 2 });
    expect(backend.act).toHaveBeenLastCalledWith([{ type: 'click', x: 15, y: 15, button: 'right', count: 2 }], { frameId: 2, window: 43, app: window.app, ownerWindow: 42, ownerApp: window.app });
    await expect(api.click({ window, x: 5, y: 5 })).rejects.toThrow('STALE_WINDOW_STATE');
  });
  it('reports focus, incomplete accessibility and unavailable text while retaining usable pixels', async () => {
    const { api, result, backend } = fixture();
    Object.assign(result, { uiTruncated: true });
    result.elements[0] = { ...result.elements[0]!, offscreen: true, enabled: false };
    const state = await api.get_window_state({ window, include_text: true });
    expect(state).toMatchObject({ focused: false, accessibility: { truncated: true } });
    expect(state.accessibility?.tree).toContain('[offscreen]');
    expect(state.accessibility?.tree).toContain('[disabled]');
    // Keep frame ids/dimensions before the possibly long accessibility body.
    expect(JSON.stringify(state).indexOf('"screenshots"')).toBeLessThan(JSON.stringify(state).indexOf('"accessibility"'));
    result.uiUnavailable = { code: 'UIA_FAILED', message: 'Fixture provider unavailable' };
    result.elements = [];
    const degraded = await api.get_window_state({ window, include_text: true });
    expect(degraded).toMatchObject({ accessibility: null, accessibility_error: result.uiUnavailable });
    expect(degraded.screenshots).toHaveLength(2);
    await expect(api.set_value({ window, element_index: 0, value: 'unsafe' })).rejects.toThrow('ELEMENT_NOT_FOUND');
    expect(backend.act).not.toHaveBeenCalled();
    result.uiUnavailable = null;
    result.screenshot = null;
    result.related = [];
    result.window = { ...nativeWindow, state: 'foreground' };
    Object.assign(result, { uiTruncated: false });
    expect(await api.get_window_state({ window, include_screenshot: false, include_text: true })).toMatchObject({ focused: true, accessibility: { truncated: false } });
  });
  it('uses latest numeric UI indexes and advertised case-insensitive action labels', async () => {
    const { api, backend } = fixture();
    const state = await api.get_window_state({ window, include_text: true, include_screenshot: false });
    expect(state.accessibility?.tree).toBe('0: CheckBox "Toggle" [Toggle, Raise]');
    expect(state.accessibility?.focused_element).toBe(state.accessibility?.tree);
    await expect(api.perform_secondary_action({ window, element_index: 0, action: 'Invoke' })).rejects.toThrow('ACTION_UNAVAILABLE');
    await api.perform_secondary_action({ window, element_index: 0, action: 'tOgGlE' });
    expect(backend.act).toHaveBeenLastCalledWith([{ type: 'ui_action', ref: 'ref-1', action: 'toggle' }], { window: 42, app: window.app });
  });
  it('retains semantic controls with explicit screenshot failure and no stale pixel authority', async () => {
    const { api, result, backend } = fixture();
    await api.get_window_state({ window });
    result.screenshot = null;
    result.related = [];
    Object.assign(result, { screenshotUnavailable: { code: 'CAPTURE_FAILED', message: 'Window is minimized' } });
    const state = await api.get_window_state({ window, include_text: true });
    expect(state).toMatchObject({ screenshots: [], screenshot_error: { code: 'CAPTURE_FAILED' }, accessibility: { tree: expect.stringContaining('Toggle') } });
    await expect(api.click({ window, screenshotId: 'frame-1', x: 1, y: 1 })).rejects.toThrow('STALE_SCREENSHOT');
    expect(backend.act).not.toHaveBeenCalled();
    await api.perform_secondary_action({ window, element_index: 0, action: 'Toggle' });
    expect(backend.act).toHaveBeenCalledOnce();
  });
  it('preserves element click button/count, raw wheel units and literal multiline text', async () => {
    const { api, backend } = fixture();
    await api.get_window_state({ window, include_text: true });
    await api.click({ window, element_index: 0, mouse_button: 'm', click_count: 3 });
    expect(backend.act).toHaveBeenLastCalledWith([{ type: 'click_ref', ref: 'ref-1', button: 'middle', count: 3 }], { window: 42, app: window.app });
    await api.get_window_state({ window });
    await api.scroll({ window, x: 20, y: 40, scrollX: 120, scrollY: -240 });
    expect(backend.act).toHaveBeenLastCalledWith([{ type: 'scroll', x: 20, y: 40, scroll_x: 120, scroll_y: -240, scrollUnit: 'wheel' }], { frameId: 1, window: 42, app: window.app });
    await api.type_text({ window, text: 'first\nsecond' });
    expect(backend.act).toHaveBeenLastCalledWith([{ type: 'paste', text: 'first\nsecond' }], { window: 42, app: window.app });
  });
  it('rejects wrong app identities and screenshot ids from a replaced observation', async () => {
    const { api, result, backend } = fixture();
    await expect(api.get_window({ id: 42, app: 'wrong' })).rejects.toThrow('WINDOW_NOT_FOUND');
    await api.get_window_state({ window });
    result.screenshot = { ...shot, frameId: 7 };
    await api.get_window_state({ window });
    await expect(api.click({ window, screenshotId: 'frame-1', x: 5, y: 5 })).rejects.toThrow('STALE_SCREENSHOT');
    result.window = { ...nativeWindow, app: 'other.exe' };
    await expect(api.type_text({ window, text: 'unsafe' })).rejects.toThrow('STALE_WINDOW');
    expect(backend.act).not.toHaveBeenCalled();
  });
  it('does not publish an asynchronous observation superseded by another capture', async () => {
    const { api, backend, result } = fixture();
    let complete!: (value: typeof result) => void;
    vi.mocked(backend.getWindowState).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const first = api.get_window_state({ window });
    await api.get_window_state({ window });
    complete(result);
    await expect(first).rejects.toThrow('superseded');
    await api.click({ window, x: 1, y: 1 });
    expect(backend.act).toHaveBeenCalledOnce();
  });
  it('isolates observation authority between caller factories', async () => {
    const { api, backend } = fixture();
    const other = createWindowsComputerApi(backend);
    await api.get_window_state({ window });
    await expect(other.click({ window, x: 1, y: 1 })).rejects.toThrow('STALE_WINDOW_STATE');
    await expect(other.set_value({ window, element_index: 0, value: 'x' })).rejects.toThrow('STALE_WINDOW_STATE');
  });
  it('rejects an old action when a newer observation wins its app-identity await', async () => {
    const { api, backend, result } = fixture();
    await api.get_window_state({ window });
    let complete!: (value: typeof result) => void;
    vi.mocked(backend.getWindowState).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const click = api.click({ window, x: 1, y: 1 });
    await api.get_window_state({ window });
    complete(result);
    await expect(click).rejects.toThrow('observation changed');
    expect(backend.act).not.toHaveBeenCalled();
  });
  it('evicts old observation authority at the bounded thirty-two-window limit', async () => {
    const { api, backend, result } = fixture();
    vi.mocked(backend.getWindowState).mockImplementation(async opts => ({ ...result, window: { ...nativeWindow, id: opts.window! } }));
    for (let id = 1; id <= 33; id++) await api.get_window_state({ window: { ...window, id } });
    await expect(api.set_value({ window: { ...window, id: 1 }, element_index: 0, value: 'stale' })).rejects.toThrow('STALE_WINDOW_STATE');
    expect(backend.act).not.toHaveBeenCalled();
  });
  it('keeps identifiable windows when an inaccessible neighbor has no exact app identity', async () => {
    const { api, backend, result } = fixture();
    const inaccessible: WindowInfo = { ...nativeWindow, id: 99, app: undefined, process: 'protected' };
    vi.mocked(backend.listWindows).mockResolvedValue({ windows: [inaccessible, nativeWindow], screen: shot.region });
    expect(await api.list_windows()).toEqual([{ ...window, state: 'open' }]);
    result.window = inaccessible;
    await expect(api.get_window({ id: 99 })).rejects.toThrow('WINDOW_IDENTITY_UNAVAILABLE');
  });
  it('uses returned PNG pixels at negative monitor origins and non-default DPI', async () => {
    const { api, result, backend } = fixture();
    result.screenshot = { ...shot, region: { ...shot.region, x: -900, y: -300 }, width: 150, height: 112, scale: 0.25 };
    const state = await api.get_window_state({ window });
    expect(state.screenshots[0]).toMatchObject({ width: 150, height: 112, originX: -900, originY: -300 });
    await api.click({ window, x: 75, y: 38 });
    expect(backend.act).toHaveBeenLastCalledWith([{ type: 'click', x: 75, y: 38, button: 'left', count: 1 }], { frameId: 1, window: 42, app: window.app });
  });
  it('exposes minimized state before capture and searches beyond the first accessibility page', async () => {
    const { api, result, backend } = fixture();
    result.window = { ...nativeWindow, state: 'minimized' };
    expect(await api.get_window({ id: 42 })).toMatchObject({ state: 'minimized' });
    const state = await api.get_window_state({ window, include_screenshot: false, query: 'Save', role: 'Button', max_elements: 12 });
    expect(backend.getWindowState).toHaveBeenLastCalledWith(expect.objectContaining({ includeUi: true, includeScreenshot: false, query: 'Save', role: 'Button', maxElements: 12 }));
    expect(state.accessibility?.tree).toBeTruthy();
    await expect(api.get_window_state({ window, query: 'Save', include_text: false })).rejects.toThrow('include_text');
  });
  it.each([['+', ['+']], ['Control_L++', ['Control_L', '+']], ['Control_L+ +', ['Control_L', '+']], ['Control_L+plus', ['Control_L', 'plus']]])('accepts the literal plus in %s', async (key, keys) => {
    const { api, backend } = fixture();
    await api.press_key({ window, key });
    expect(backend.act).toHaveBeenCalledExactlyOnceWith([{ type: 'keypress', keys }], { window: 42, app: window.app });
  });
  it('rejects malformed chords without consuming a usable observation', async () => {
    const { api, backend } = fixture();
    await api.get_window_state({ window });
    for (const key of ['Control_L+', 'Control_L++a', '++', 'Control_L+++']) {
      await expect(api.press_key({ window, key })).rejects.toThrow('INVALID_KEY');
    }
    expect(backend.act).not.toHaveBeenCalled();
    await api.click({ window, x: 1, y: 1 });
    expect(backend.act).toHaveBeenCalledOnce();
  });
  it('keeps popup z-order and rejects overflow/outside coordinates before native input', async () => {
    const { api, result, backend } = fixture();
    result.related!.push({ window: { ...nativeWindow, id: 44 }, screenshot: { ...shot, windowId: 44, frameId: 3 } });
    const state = await api.get_window_state({ window });
    expect(state.screenshots.map(s => [s.id, s.zIndex])).toEqual([['frame-1', 0], ['frame-3', 1], ['frame-2', 2]]);
    await expect(api.click({ window, x: Number.MAX_VALUE, y: 10 })).rejects.toThrow('COORDINATE_OUT_OF_BOUNDS');
    await expect(api.click({ window, x: 400, y: 10 })).rejects.toThrow('COORDINATE_OUT_OF_BOUNDS');
    await expect(api.click({ window, screenshotId: 'frame-2', x: 75, y: 10 })).rejects.toThrow('COORDINATE_OUT_OF_BOUNDS');
    await expect(api.scroll({ window, x: 1, y: 1, scrollX: 1_200_001, scrollY: 0 })).rejects.toThrow();
    expect(backend.act).not.toHaveBeenCalled();
    await api.scroll({ window, x: 1.6, y: 2.4, scrollX: 119.8, scrollY: -240.2 });
    expect(backend.act).toHaveBeenLastCalledWith([{ type: 'scroll', x: 2, y: 2, scroll_x: 120, scroll_y: -240, scrollUnit: 'wheel' }], { frameId: 1, window: 42, app: window.app });
  });
});
