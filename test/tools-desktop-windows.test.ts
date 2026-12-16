import { beforeEach, describe, expect, it, vi } from 'vitest';
import { capabilityTools, DESKTOP_CAPABILITIES, type Capabilities } from '../src/shared/types.js';
import { BROWSER_READ_TOOLS, BROWSER_WRITE_TOOLS } from '../src/shared/browser-control.js';

const native = vi.hoisted(() => ({
  act: vi.fn(), getWindowState: vi.fn(), call: null as any, apis: [] as any[],
  allowUnattributed: false, browserToolsEnabled: true, liveCaps: { screen: true, control: true, clipboardRead: true, clipboardWrite: true }, correlations: new Map<string, { sessionId: string }>()
}));
vi.mock('../src/main/config.js', () => ({ effectiveCapabilities: () => native.liveCaps, getConfig: () => ({ multiAgent: { allowUnattributedCalls: native.allowUnattributed }, mcp: { browserToolsEnabled: native.browserToolsEnabled } }) }));
vi.mock('../src/main/session/correlation.js', () => ({
  requestCorrelation: (requestId: string) => native.correlations.get(requestId) ?? null,
  onRequestCorrelation: () => () => undefined
}));
vi.mock('../src/main/computer/index.js', () => ({
  ComputerError: class extends Error {
    constructor(message: string, details?: object) { super(message); Object.assign(this, details); }
  }, act: native.act, getWindowState: native.getWindowState
}));
vi.mock('../src/main/mcp/call-context.js', () => ({ currentCall: () => native.call, noteCount: vi.fn() }));
const ask = vi.hoisted(() => ({ refusal: null as string | null, asked: [] as unknown[], ended: 0, onAsk: undefined as (() => void) | undefined }));
vi.mock('../src/main/desktop-ask-window.js', () => ({
  askBeforeDesktopStep: async (...step: unknown[]) => { ask.asked.push(step); ask.onAsk?.(); return ask.refusal; },
  desktopStepEnded: () => { ask.ended++; }
}));
vi.mock('../src/main/computer/windows-api.js', async importOriginal => {
  const original = await importOriginal<typeof import('../src/main/computer/windows-api.js')>();
  return { ...original, createWindowsComputerApi: () => {
    const api = Object.fromEntries(original.WINDOWS_API_METHODS.map(name => [name, vi.fn().mockResolvedValue(undefined)]));
    api.pinObservation = vi.fn().mockReturnValue(() => {});
    native.apis.push(api);
    return api;
  } };
});
import { registerWindowsDesktopTools } from '../src/main/mcp/tools-desktop-windows.js';
import { ComputerError } from '../src/main/computer/index.js';

function surface(over: Partial<Capabilities> = {}) {
  const caps = { screen: true, control: true, clipboardRead: true, clipboardWrite: true, ...over } as Capabilities;
  const tools = new Map<string, { config: any; handler: (input: any) => Promise<any> }>();
  registerWindowsDesktopTools({ caps, exposedCaps: { ...caps },
    register: (name: string, config: any, handler: any) => tools.set(name, { config, handler }),
    guarded: async (cap: keyof Capabilities, _name: string, run: () => Promise<any>) => caps[cap] ? run() : { isError: true, content: [{ type: 'text', text: 'TOOL_DISABLED' }] }
  } as never);
  return { caps, tools, call: (name: string, args: any = {}) => tools.get(name)!.handler(tools.get(name)!.config.inputSchema.parse(args)) };
}
const window = { app: 'fixture.exe', id: 71 };
let principalSequence = 0;
beforeEach(() => {
  vi.clearAllMocks(); native.apis.length = 0; native.correlations.clear(); native.allowUnattributed = false;
  native.browserToolsEnabled = true;
  ask.onAsk = undefined;
  ask.refusal = null;
  native.liveCaps = { screen: true, control: true, clipboardRead: true, clipboardWrite: true };
  native.call = { caller: { sessionId: `test-${++principalSequence}` } };
});

describe('Windows Desktop public registrar', () => {
  it('asks before a step that takes the mouse or keyboard (#1804), runs nothing when refused, and never asks to look', async () => {
    ask.refusal = null; ask.asked.length = 0; ask.ended = 0;
    const { call } = surface();
    await call('click', { window, click_count: 2 });
    expect(ask.asked).toEqual([['double-click', 'fixture.exe']]);
    expect(native.apis.at(-1)!.click).toHaveBeenCalledTimes(1);
    expect(ask.ended).toBe(1);
    await call('get_window_state', { window });
    expect(ask.asked).toHaveLength(1);
    ask.refusal = 'DECLINED_BY_USER: The person is using the computer and declined this step. No input ran.';
    const refused = await call('type_text', { window, text: 'hello' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('DECLINED_BY_USER');
    expect(native.apis.at(-1)!.type_text).not.toHaveBeenCalled();
    expect(ask.ended).toBe(1);
    ask.refusal = null;
  });

  it('matches the settings tool names to registration for each Desktop permission', () => {
    for (const capability of DESKTOP_CAPABILITIES) {
      const caps = { screen: false, control: false, clipboardRead: false, clipboardWrite: false, [capability]: true };
      const browser = capability === 'screen' ? BROWSER_READ_TOOLS : capability === 'control' ? BROWSER_WRITE_TOOLS : [];
      expect(capabilityTools(capability, 'windows')).toEqual([...browser, ...surface(caps).tools.keys()]);
      expect(capabilityTools(capability, 'linux')).toEqual(browser);
      expect(capabilityTools(capability)).toEqual(browser);
    }
  });

  it('publishes the 13 Window2 operations and separately permissioned clipboard access', () => {
    expect([...surface().tools.keys()].sort()).toEqual(['activate_window', 'click', 'drag', 'get_window', 'get_window_state', 'launch_app', 'list_apps', 'list_windows', 'perform_secondary_action', 'press_key', 'read_clipboard', 'scroll', 'set_value', 'type_text', 'write_clipboard']);
    expect([...surface({ control: false, clipboardRead: false, clipboardWrite: false }).tools.keys()].sort()).toEqual(['get_window', 'get_window_state', 'list_apps', 'list_windows']);
  });

  it.each([['read_clipboard', 'clipboardRead'], ['write_clipboard', 'clipboardWrite']] as const)(
    'rechecks live permissions for queued %s', async (method, cap) => {
      native.act.mockImplementationOnce(async (_actions, opts) => {
        native.liveCaps[cap] = false;
        opts.checkInput();
      });
      await expect(surface().call(method, method === 'read_clipboard' ? {} : { text: 'blocked' })).rejects.toThrow('TOOL_DISABLED');
    });
  it('withholds clipboard text when permission changes before publication', async () => {
    native.act.mockImplementationOnce(async () => {
      native.liveCaps.clipboardRead = false;
      return { clipboard: ['private'] };
    });
    await expect(surface().call('read_clipboard')).rejects.toThrow('TOOL_DISABLED');
  });
  it('uses live permissions and checks multiline clipboard permission before any native work', async () => {
    const api = surface({ clipboardWrite: false });
    expect((await api.call('type_text', { window, text: 'one\r\ntwo' })).isError).toBe(true);
    expect(native.apis).toHaveLength(0);
    api.caps.control = false;
    expect((await api.call('launch_app', { app: 'fixture.exe' })).isError).toBe(true);
    expect(native.apis).toHaveLength(0);
  });

  it('requires both grants for observe, but only screen for a read wait', async () => {
    const input = { window, element_index: 0, observe: {} };
    expect((await surface({ screen: false }).call('click', input)).isError).toBe(true);
    expect(native.apis).toHaveLength(0);
    native.liveCaps.screen = false;
    expect((await surface().call('click', input)).isError).toBe(true);
    expect(native.apis).toHaveLength(0);
    native.liveCaps.screen = true;
    native.liveCaps.control = false;
    await surface({ control: false }).call('get_window_state', { window, wait: { until: 'foreground' } });
    expect(native.apis[0].get_window_state).toHaveBeenCalledOnce();
  });

  it('refuses a cancelled observed action before dispatch', async () => {
    native.call.signal = AbortSignal.abort();
    const result = await surface().call('click', { window, element_index: 0, observe: {} });
    expect(result.structuredContent.error.code).toBe('VERIFY_CANCELLED');
    expect(native.apis).toHaveLength(0);
  });
  it('rechecks live screen permission during a wait', async () => {
    const api = surface();
    await api.call('list_windows');
    native.apis[0].get_window_state.mockImplementationOnce(async (_args: unknown, guard: any) => {
      guard.checkObservation();
      native.liveCaps.screen = false;
      guard.checkObservation();
    });
    const result = await api.call('get_window_state', { window, wait: { until: 'foreground' } });
    expect(result.structuredContent.error.code).toBe('TOOL_DISABLED');
  });
  it('does not disclose browser title when Screen is revoked during an observed chord policy lookup', async () => {
    native.getWindowState.mockImplementationOnce(async () => {
      native.liveCaps.screen = false;
      return { window: { id: 71, title: 'private-new-title', process: 'chrome' } };
    });
    const result = await surface().call('press_key', { window, key: 'Control_L+w', observe: {} });
    expect(result.structuredContent.error.code).toBe('TOOL_DISABLED');
    expect(JSON.stringify(result)).not.toContain('private-new-title');
    expect(native.apis).toHaveLength(0);
  });
  it('does not disclose a browser title to Control-only callers', async () => {
    native.getWindowState.mockResolvedValueOnce({ window: { id: 71, title: 'private-new-title', process: 'chrome' } });
    const result = await surface({ screen: false }).call('press_key', { window, key: 'Control_L+w' });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('private-new-title');
    expect(JSON.stringify(result)).toContain('BROWSER_TAB_CHORD');
  });
  it('pins the indexed observation before asking for approval and refuses a superseded target', async () => {
    const api = surface();
    await api.call('get_window_state', { window });
    let replaced = false;
    native.apis[0].pinObservation.mockImplementationOnce(() => {
      expect(replaced).toBe(false);
      return () => { if (replaced) throw new ComputerError('STALE_WINDOW_STATE: observation changed before input.'); };
    });
    ask.onAsk = () => { replaced = true; };
    const result = await api.call('click', { window, element_index: 0, observe: {} });
    expect(result.structuredContent.error.code).toBe('STALE_WINDOW_STATE');
    expect(native.apis[0].click).not.toHaveBeenCalled();
  });
  it('passes a live Control-only input guard to the ordinary queued input path', async () => {
    const api = surface({ screen: false });
    await api.call('type_text', { window, text: 'first' });
    native.apis[0].type_text.mockImplementationOnce(async (_args: unknown, guard: any) => {
      guard.checkInput();
      native.liveCaps.control = false;
      guard.checkInput();
    });
    const result = await api.call('type_text', { window, text: 'second' });
    expect(result.structuredContent.error.code).toBe('TOOL_DISABLED');
  });
  it('keeps completed input evidence in text for sky and in structured errors', async () => {
    const api = surface();
    await api.call('list_windows');
    native.apis[0].click.mockRejectedValueOnce(Object.assign(new ComputerError('POSTCONDITION_FAILED: VERIFY_TIMEOUT'), {
      inputStatus: 'completed', completedCount: 1, completedRoutes: ['uia']
    }));
    const result = await api.call('click', { window, element_index: 0, observe: {} });
    expect(result.structuredContent.error).toMatchObject({ input_status: 'completed', completed_count: 1, completed_routes: ['uia'] });
    expect(result.content[0].text).toContain('input_status=completed; completed_count=1; completed_routes=["uia"]');
    expect(native.apis[0].click).toHaveBeenCalledOnce();
  });
  it('keeps completion evidence when an observed result exceeds the transport limit', async () => {
    const api = surface();
    await api.call('list_windows');
    native.apis[0].click.mockResolvedValueOnce({ completed_count: 1, completed_routes: ['uia'], observation: { accessibility: { tree: 'x'.repeat(4_300_000) } } });
    const result = await api.call('click', { window, element_index: 0, observe: {} });
    expect(result.structuredContent.error).toMatchObject({ code: 'CAPTURE_AFTER_FAILED', input_status: 'completed', completed_count: 1, completed_routes: ['uia'] });
    expect(native.apis[0].click).toHaveBeenCalledOnce();
  });
  it('does not publish indexes if Screen is revoked after serialization but before the MCP response', async () => {
    const api = surface();
    await api.call('list_windows');
    const publish = vi.fn();
    native.apis[0].get_window_state.mockImplementationOnce(async (_args: unknown, guard: any) => {
      const state = { window, screenshots: [], accessibility: { tree: 'new private state' } };
      guard.validateResult(state, publish);
      native.liveCaps.screen = false;
      return state;
    });
    const result = await api.call('get_window_state', { window });
    expect(result.structuredContent.error.code).toBe('TOOL_DISABLED');
    expect(JSON.stringify(result)).not.toContain('new private state');
    expect(publish).not.toHaveBeenCalled();
  });
  it('keeps completion evidence and discards a prepared observation if Screen is revoked before publication', async () => {
    const api = surface();
    await api.call('list_windows');
    const publish = vi.fn();
    native.apis[0].click.mockImplementationOnce(async (_args: unknown, guard: any) => {
      const value = { completed_count: 1, completed_routes: ['uia'], observation: { accessibility: { tree: 'new private state' } } };
      guard.validateResult(value, publish);
      native.liveCaps.screen = false;
      return value;
    });
    const result = await api.call('click', { window, element_index: 0, observe: {} });
    expect(result.structuredContent.error).toMatchObject({ code: 'CAPTURE_AFTER_FAILED', cause_code: 'TOOL_DISABLED', input_status: 'completed', completed_count: 1 });
    expect(JSON.stringify(result)).not.toContain('new private state');
    expect(publish).not.toHaveBeenCalled();
  });
  it('keeps exact caller state across request registrars and never lends indexes to another caller', async () => {
    await surface().call('get_window_state', { window });
    const first = native.apis[0];
    await surface().call('click', { window, element_index: 2 });
    expect(first.click).toHaveBeenCalledExactlyOnceWith({ window, element_index: 2 }, expect.any(Object));
    native.call = { caller: { sessionId: 'other-principal' } };
    await surface().call('click', { window, element_index: 2 });
    expect(native.apis).toHaveLength(2);
    expect(native.apis[1].click).toHaveBeenCalledOnce();
    native.call = null;
    await expect(surface().call('click', { window, x: 2, y: 3 })).rejects.toThrow(/CALLER_IDENTITY_REQUIRED/);
    expect(native.apis).toHaveLength(2);
    await surface().call('list_windows');
    await surface().call('list_windows');
    expect(native.apis).toHaveLength(4);
  });

  it('preserves native values and literal multiline text without returning user input as success prose', async () => {
    const api = surface();
    await api.call('list_windows');
    native.apis[0].list_apps.mockResolvedValue([{ id: 'fixture.exe', displayName: 'Fixture', isRunning: true, windows: [window] }]);
    const apps = await api.call('list_apps');
    expect(apps.structuredContent.value[0]).toMatchObject({ isRunning: true, windows: [window] });
    const result = await api.call('type_text', { window, text: 'one\ntwo\r\nthree' });
    expect(native.apis[0].type_text).toHaveBeenCalledExactlyOnceWith({ window, text: 'one\ntwo\r\nthree' }, expect.any(Object));
    expect(result.structuredContent.value).toBeNull();
    expect(result.content[0].text).toContain('observe to verify');
    expect(JSON.stringify(result)).not.toContain('three');
  });

  it('keeps unattributed observations request-scoped, upgrades them to the session and rechecks opt-out', async () => {
    await surface().call('get_window_state', { window });
    const identified = native.apis[0];
    native.call = { caller: { requestId: 'unresolved-workflow' } };
    native.allowUnattributed = true;
    await surface().call('get_window_state', { window });
    const anonymous = native.apis[1];
    native.call = { caller: { requestId: 'unresolved-workflow' } };
    await surface().call('click', { window, element_index: 2 });
    expect(anonymous.click).toHaveBeenCalledExactlyOnceWith({ window, element_index: 2 }, expect.any(Object));
    expect(identified.click).not.toHaveBeenCalled();
    native.call = { caller: { requestId: 'different-workflow' } };
    await surface().call('click', { window, element_index: 2 });
    expect(native.apis).toHaveLength(3);
    expect(native.apis[2].click).toHaveBeenCalledOnce();
    native.call = { caller: { requestId: 'unresolved-workflow', sessionId: 'resolved-session' } };
    await surface().call('drag', { window, from_x: 1, from_y: 1, to_x: 2, to_y: 2 });
    expect(anonymous.drag).toHaveBeenCalledOnce();
    native.call = { caller: { requestId: 'next-turn', sessionId: 'resolved-session' } };
    await surface().call('click', { window, element_index: 3 });
    expect(anonymous.click).toHaveBeenCalledTimes(2);
    native.allowUnattributed = false;
    native.call = null;
    await expect(surface().call('click', { window, x: 2, y: 3 })).rejects.toThrow(/CALLER_IDENTITY_REQUIRED/);
    expect(anonymous.click).toHaveBeenCalledTimes(2);
    native.allowUnattributed = true;
    await surface().call('get_window_state', { window });
    expect(native.apis).toHaveLength(4);
    native.allowUnattributed = false;
    await surface().call('list_windows');
  });

  it('adopts a request observation when exact correlation arrives after that call returned', async () => {
    native.allowUnattributed = true;
    native.call = { caller: { requestId: 'late-observation' } };
    await surface().call('get_window_state', { window });
    const observation = native.apis[0];

    native.correlations.set('late-observation', { sessionId: 'late-session' });
    native.allowUnattributed = false;
    native.call = { caller: { requestId: 'next-turn', conversationId: 'late-chat', sessionId: 'late-session' } };
    await surface().call('click', { window, element_index: 4 });

    expect(native.apis).toHaveLength(1);
    expect(observation.click).toHaveBeenCalledExactlyOnceWith({ window, element_index: 4 }, expect.any(Object));
  });

  it('returns image blocks and structured screenshot values under one combined response bound', async () => {
    const api = surface();
    await api.call('list_windows');
    native.apis[0].get_window_state.mockResolvedValue({ window, accessibility: null, screenshots: [{ id: 'frame-1', url: 'data:image/png;base64,YQ==', width: 1, height: 1, originX: 0, originY: 0, zIndex: 0 }] });
    const result = await api.call('get_window_state', { window });
    expect(result.content[1]).toEqual({ type: 'image', mimeType: 'image/png', data: 'YQ==' });
    expect(result.content[0].text).not.toContain('base64');
    expect(result.structuredContent.value).toEqual(JSON.parse(result.content[0].text));
    expect(result.structuredContent.value.screenshots[0]).not.toHaveProperty('url');
    native.apis[0].get_window_state.mockResolvedValue({ window, screenshots: [{ url: `data:image/png;base64,${'A'.repeat(4_200_000)}` }] });
    expect((await api.call('get_window_state', { window })).content.filter((part: any) => part.type === 'image')).toHaveLength(1);
    native.apis[0].get_window_state.mockResolvedValue({ window, screenshots: [{ url: `data:image/png;base64,${'A'.repeat(8_400_000)}` }] });
    await expect(api.call('get_window_state', { window })).rejects.toThrow(/DESKTOP_RESULT_TOO_LARGE/);
  });

  it.each(['Control_L+w', 'Control_L+t'])('checks %s against the exact browser target and directs testing to background tab tools', async key => {
    const api = surface();
    native.getWindowState.mockResolvedValue({ window: { id: 71, title: 'Owned browser popup', process: 'chrome' } });
    const result = await api.call('press_key', { window, key });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('browser_tabs new');
    expect(result.content[0].text).toContain('browser_snapshot');
    expect(result.content[0].text).toContain('No keys were sent');
    expect(native.getWindowState).toHaveBeenCalledExactlyOnceWith({ window: 71, includeScreenshot: false, includeUi: false, check: expect.any(Function) });
    expect(native.apis).toHaveLength(0);
    native.getWindowState.mockResolvedValue({ window: { id: 71, title: 'Editor', process: 'notepad' } });
    await api.call('press_key', { window, key });
    expect(native.apis[0].press_key).toHaveBeenCalledExactlyOnceWith({ window, key }, expect.any(Object));
  });
  it('refuses browser tab shortcuts without recommending disabled browser MCP tools', async () => {
    native.browserToolsEnabled = false;
    const api = surface();
    native.getWindowState.mockResolvedValue({ window: { id: 71, title: 'Owned browser popup', process: 'chrome' } });
    const result = await api.call('press_key', { window, key: 'Control_L+t' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('No keys were sent');
    expect(result.content[0].text).not.toContain('browser_tabs');
    expect(result.content[0].text).not.toContain('browser_snapshot');
    expect(native.apis).toHaveLength(0);
  });
  it('returns actionable native failure details without repeating input or inventing completion', async () => {
    const api = surface();
    await api.call('list_windows');
    const error = Object.assign(new ComputerError('PARTIAL_BATCH: completed_count=1 failed_index=1 routes=uia. STALE_FRAME: window resized'), {
      completedCount: 1, failedIndex: 1, completedRoutes: ['uia']
    });
    native.apis[0].click.mockRejectedValueOnce(error);
    const failure = await api.call('click', { window, x: 10, y: 10 });
    expect(failure.isError).toBe(true);
    expect(failure.structuredContent.error).toMatchObject({ code: 'STALE_FRAME', completed_count: 1, failed_index: 1, completed_routes: ['uia'] });
    expect(failure.content[0].text).toContain('get_window_state');
    expect(failure.content[0].text).toContain('Do not repeat');
    expect(native.apis[0].click).toHaveBeenCalledOnce();
    expect(native.apis[0].get_window_state).not.toHaveBeenCalled();
  });
  it.each([
    ['CAPTURE_FAILED', 'include_screenshot:false'],
    ['WINDOW_NOT_FOUND', 'list_windows'],
    ['FOCUS_FAILED', 'list_windows'],
    ['UIA_FAILED', 'include_text:false']
  ])('makes %s recoverable without treating it as disabled tools', async (code, recovery) => {
    const api = surface();
    await api.call('list_windows');
    native.apis[0].get_window_state.mockRejectedValueOnce(new ComputerError(`${code}: fixture failure`));
    const failure = await api.call('get_window_state', { window });
    expect(failure.isError).toBe(true);
    expect(failure.structuredContent.error).toMatchObject({ code, completed_count: null });
    expect(failure.content[0].text).toContain(recovery);
    expect(native.apis[0].get_window_state).toHaveBeenCalledOnce();
    expect(native.apis[0].activate_window).not.toHaveBeenCalled();
  });
});
