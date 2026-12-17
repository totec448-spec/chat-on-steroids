import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { capabilityTools, DESKTOP_CAPABILITIES, type Capabilities } from '../src/shared/types.js';
import { BROWSER_READ_TOOLS, BROWSER_WRITE_TOOLS } from '../src/shared/browser-control.js';
import { toolSchemaJson } from '../src/main/mcp/tool-declarations.js';

const native = vi.hoisted(() => ({
  log: vi.fn(), act: vi.fn(), getWindowState: vi.fn(), call: null as any, apis: [] as any[],
  epochs: { screen: 0, control: 0, clipboardWrite: 0 }, correlationListener: undefined as ((owner: any) => void) | undefined,
  allowUnattributed: false, browserToolsEnabled: true, liveCaps: { screen: true, control: true, clipboardRead: true, clipboardWrite: true }, correlations: new Map<string, { sessionId: string }>()
}));
vi.mock('../src/main/logger.js', () => ({ logInfo: native.log, logWarn: vi.fn() }));
vi.mock('../src/main/config.js', () => ({ effectiveCapabilities: () => native.liveCaps, getDesktopPermissionEpoch: (cap: keyof typeof native.epochs) => native.epochs[cap], getConfig: () => ({ multiAgent: { allowUnattributedCalls: native.allowUnattributed }, mcp: { browserToolsEnabled: native.browserToolsEnabled } }) }));
vi.mock('../src/main/session/correlation.js', () => ({
  requestCorrelation: (requestId: string) => native.correlations.get(requestId) ?? null,
  onRequestCorrelation: (listener: (owner: any) => void) => { native.correlationListener = listener; return () => undefined; }
}));
vi.mock('../src/main/computer/index.js', async importOriginal => {
  const original = await importOriginal<typeof import('../src/main/computer/index.js')>();
  return { ComputerError: original.ComputerError, afterInputFailure: original.afterInputFailure, act: native.act, getWindowState: native.getWindowState };
});
vi.mock('../src/main/mcp/call-context.js', () => ({ currentCall: () => native.call, noteCount: vi.fn() }));
const ask = vi.hoisted(() => ({ refusal: null as string | null, asked: [] as unknown[], ended: 0, onAsk: undefined as (() => void | Promise<void>) | undefined }));
vi.mock('../src/main/desktop-ask-window.js', () => ({
  askBeforeDesktopStep: async (...step: unknown[]) => { ask.asked.push(step); await ask.onAsk?.(); return ask.refusal; },
  desktopStepEnded: () => { ask.ended++; }
}));
vi.mock('../src/main/computer/windows-api.js', async importOriginal => {
  const original = await importOriginal<typeof import('../src/main/computer/windows-api.js')>();
  return { ...original, createWindowsComputerApi: () => {
    const api = Object.fromEntries(original.WINDOWS_API_METHODS.map(name => [name, vi.fn().mockResolvedValue(undefined)]));
    api.invalidateObservations = vi.fn();
    api.pinObservation = vi.fn(() => () => undefined);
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
  ask.asked.length = 0; ask.ended = 0; ask.refusal = null; ask.onAsk = undefined;
  native.browserToolsEnabled = true;
  native.liveCaps = { screen: true, control: true, clipboardRead: true, clipboardWrite: true };
  native.call = { caller: { sessionId: `test-${++principalSequence}` } };
});

describe('Windows Desktop public registrar', () => {
  it('requires Screen before asking or dispatching an observed input', async () => {
    const api = surface();
    api.caps.screen = false;
    const response = await api.call('type_text', { window, text: 'hello', observe: {} });
    expect(response.structuredContent.error.code).toBe('TOOL_DISABLED');
    expect(response.content[0].text).toContain('No input was sent.');
    expect(response.content[0].text).not.toContain('Do not infer');
    expect(ask.asked).toHaveLength(0);
    expect(native.apis[0].type_text).not.toHaveBeenCalled();
  });
  it('publishes observe only with exposed Screen, even when declaration caching switches surfaces', async () => {
    const full = surface(), controlOnly = surface({ screen: false }), restored = surface();
    const methods = ['click', 'press_key', 'type_text', 'scroll', 'set_value', 'drag', 'perform_secondary_action', 'activate_window'];
    for (const method of methods) {
      for (const [api, expected] of [[full, true], [controlOnly, false], [restored, true]] as const) {
        const config = api.tools.get(method)!.config;
        expect(config.description.includes('Optional observe')).toBe(expected);
        const schema = toolSchemaJson(config.inputSchema) as any;
        expect(Object.hasOwn(schema.properties, 'observe')).toBe(expected);
      }
    }
    const config = controlOnly.tools.get('type_text')!.config;
    expect(config.inputSchema.safeParse({ window, text: 'hello', observe: {} }).success).toBe(false);
    expect(ask.asked).toHaveLength(0);
    await controlOnly.call('type_text', { window, text: 'hello' });
    expect(native.apis[0].type_text).toHaveBeenCalledExactlyOnceWith({ window, text: 'hello' });
  });
  it('asks about reading, ends the input step before polling, and publishes observed text', async () => {
    const api = surface();
    await api.call('list_windows');
    const value = { completed_count: 1, completed_routes: ['sendinput'], observation: { screenshots: [], accessibility: { tree: 'fresh' } } };
    const publish = vi.fn();
    native.apis[0].type_text.mockImplementationOnce(async (_args: unknown, guard: any) => {
      guard.check();
      guard.actionsDone();
      expect(ask.ended).toBe(1);
      guard.validateResult(value, publish);
      expect(publish).not.toHaveBeenCalled();
      return value;
    });
    expect((await api.call('type_text', { window, text: 'hello', observe: {} })).structuredContent.value).toEqual(value);
    expect(publish).toHaveBeenCalledOnce();
    expect(ask.asked).toEqual([['type', window.app, undefined, true, undefined]]);
    expect(ask.ended).toBe(1);
  });
  it('does not use a superseded index after Desktop Ask', async () => {
    const api = surface();
    await api.call('list_windows');
    let superseded = false;
    native.apis[0].pinObservation.mockReturnValueOnce(() => {
      if (superseded) throw new ComputerError('STALE_WINDOW_STATE: changed during Ask');
    });
    ask.onAsk = () => { superseded = true; };
    const response = await api.call('click', { window, element_index: 0, observe: {} });
    expect(response.structuredContent.error.code).toBe('STALE_WINDOW_STATE');
    expect(native.apis[0].click).not.toHaveBeenCalled();
    expect(ask.ended).toBe(1);
  });
  it('preserves completed evidence when live Screen is revoked before publication', async () => {
    const api = surface();
    await api.call('list_windows');
    const publish = vi.fn();
    const value = { completed_count: 1, completed_routes: ['sendinput'], observation: { screenshots: [] } };
    native.apis[0].type_text.mockImplementationOnce(async (_args: unknown, guard: any) => {
      guard.actionsDone();
      guard.validateResult(value, publish);
      native.epochs.screen++;
      return value;
    });
    const response = await api.call('type_text', { window, text: 'once', observe: {} });
    expect(response.structuredContent.error).toMatchObject({ code: 'CAPTURE_AFTER_FAILED', completed_count: 1, completed_routes: ['sendinput'] });
    expect(response.content[0].text).not.toContain('No input was sent');
    expect(publish).not.toHaveBeenCalled();
    expect(native.apis[0].type_text).toHaveBeenCalledOnce();
    expect(ask.ended).toBe(1);
  });
  it.each(['control', 'clipboardWrite'] as const)('does not publish completed input after %s is revoked and restored between polls', async cap => {
    const api = surface();
    await api.call('list_windows');
    const publish = vi.fn();
    const value = { completed_count: 1, completed_routes: ['sendinput'], observation: { screenshots: [] } };
    native.apis[0].type_text.mockImplementationOnce(async (_args: unknown, guard: any) => {
      guard.actionsDone();
      guard.check();
      native.liveCaps[cap] = false;
      native.epochs[cap]++;
      native.liveCaps[cap] = true;
      guard.validateResult(value, publish);
      return value;
    });
    const response = await api.call('type_text', { window, text: 'one\ntwo', observe: { wait: { until: 'foreground' } } });
    expect(response.structuredContent.error).toMatchObject({ code: 'POSTCONDITION_FAILED', completed_count: 1, completed_routes: ['sendinput'] });
    expect(response.content[0].text).not.toContain('No input was sent');
    expect(publish).not.toHaveBeenCalled();
    expect(native.apis[0].type_text).toHaveBeenCalledOnce();
  });
  it.each(['control', 'clipboardWrite'] as const)('rejects observed paste when %s is revoked and restored during Ask', async cap => {
    const api = surface();
    ask.onAsk = () => {
      native.liveCaps[cap] = false;
      native.epochs[cap]++;
      native.liveCaps[cap] = true;
    };
    const result = await api.call('type_text', { window, text: 'one\ntwo', observe: {} });
    expect(result.structuredContent.error.code).toBe('TOOL_DISABLED');
    expect(result.content[0].text).toContain('No input was sent.');
    expect(native.apis[0].type_text).not.toHaveBeenCalled();
    expect(ask.ended).toBe(1);
  });
  it('captures the Control epoch before the browser chord probe', async () => {
    const api = surface();
    native.getWindowState.mockImplementationOnce(async () => {
      native.liveCaps.control = false;
      native.epochs.control++;
      native.liveCaps.control = true;
      return { window: { id: 71, title: 'Editor', process: 'notepad' } };
    });
    const result = await api.call('press_key', { window, key: 'Control_L+t', observe: {} });
    expect(result.structuredContent.error.code).toBe('TOOL_DISABLED');
    expect(result.content[0].text).toContain('No input was sent.');
    expect(ask.asked).toHaveLength(0);
    expect(native.apis[0].press_key).not.toHaveBeenCalled();
  });
  it.each(['TOOL_DISABLED', 'VERIFY_CANCELLED', 'STALE_REF', 'STALE_WINDOW_STATE'])('identifies wrapped first-action %s as pre-input', async code => {
    const api = surface();
    await api.call('list_windows');
    native.apis[0].type_text.mockRejectedValueOnce(new ComputerError(
      'PARTIAL_BATCH: completed_count=0 failed_index=0 routes=unavailable. ' + code + ': fixture guard',
      { completedCount: 0, failedIndex: 0 }
    ));
    const result = await api.call('type_text', { window, text: 'once', observe: {} });
    expect(result.structuredContent.error).toMatchObject({ code, completed_count: 0, failed_index: 0 });
    expect(result.content[0].text).toContain('No input was sent.');
    expect(result.content[0].text).not.toMatch(/Do not infer|Do not repeat completed input/);
  });
  it.each([
    ['TOOL_DISABLED: revoked. Clipboard text was replaced; paste delivery is not confirmed.', 0, 0],
    ['VERIFY_CANCELLED: cancelled', 1, 1],
    ['INPUT_FAILED: uncertain native failure', 0, 0]
  ] as const)('retains conservative recovery for %s with %s completed', async (message, completedCount, failedIndex) => {
    const api = surface();
    await api.call('list_windows');
    native.apis[0].type_text.mockRejectedValueOnce(new ComputerError(
      `PARTIAL_BATCH: completed_count=${completedCount} failed_index=${failedIndex}. ${message}`, { completedCount, failedIndex }
    ));
    const result = await api.call('type_text', { window, text: 'once', observe: {} });
    expect(result.content[0].text).not.toContain('No input was sent.');
    expect(result.content[0].text).toContain('Do not repeat completed input');
  });
  it('does not require ClipboardWrite to remain granted for single-line input', async () => {
    const api = surface();
    await api.call('list_windows');
    const publish = vi.fn();
    const value = { completed_count: 1, completed_routes: ['sendinput'], observation: { screenshots: [] } };
    native.apis[0].type_text.mockImplementationOnce(async (_args: unknown, guard: any) => {
      guard.actionsDone();
      native.liveCaps.clipboardWrite = false;
      native.epochs.clipboardWrite++;
      guard.check();
      guard.validateResult(value, publish);
      return value;
    });
    expect((await api.call('type_text', { window, text: 'one line', observe: {} })).structuredContent.value).toEqual(value);
    expect(publish).toHaveBeenCalledOnce();
  });
  it('leaves wait admission available during four unanswered Ask prompts and after refusal', async () => {
    const api = surface();
    const release: (() => void)[] = [];
    ask.onAsk = () => new Promise<void>(resolve => release.push(resolve));
    const pending: Promise<any>[] = [];
    const caller = native.call;
    try {
      for (let i = 0; i < 4; i++) {
        native.call = { caller: { sessionId: caller.caller.sessionId + '-ask-' + i } };
        pending.push(api.call('type_text', { window, text: 'hello', observe: {} }));
      }
      expect(release).toHaveLength(4);
      const wait = { window, wait: { until: 'foreground' } };
      expect((await api.call('get_window_state', wait)).isError).not.toBe(true);
      native.call = caller;
      expect((await api.call('get_window_state', wait)).isError).not.toBe(true);
      ask.refusal = 'DECLINED_BY_USER: No input ran.';
    } finally {
      release.forEach(resolve => resolve());
      const results = await Promise.all(pending);
      expect(results.every(result => result.isError && result.content[0].text.includes('DECLINED_BY_USER'))).toBe(true);
    }
    expect(native.apis.every(a => a.type_text.mock.calls.length === 0)).toBe(true);
    expect(ask.ended).toBe(0);
    expect((await api.call('get_window_state', { window, wait: { until: 'foreground' } })).isError).not.toBe(true);
  });
  it('refuses observed input when admission is full, without ambiguous recovery advice', async () => {
    const api = surface();
    const wait = { window, wait: { until: 'foreground' } };
    const release: (() => void)[] = [];
    const pending: Promise<any>[] = [];
    const caller = native.call;
    try {
      for (let i = 0; i < 4; i++) {
        native.call = { caller: { sessionId: caller.caller.sessionId + '-wait-' + i } };
        await api.call('list_windows');
        native.apis.at(-1)!.get_window_state.mockImplementationOnce(async () => {
          await new Promise<void>(resolve => release.push(resolve));
          return { window, screenshots: [] };
        });
        pending.push(api.call('get_window_state', wait));
      }
      expect(release).toHaveLength(4);
      native.call = caller;
      const response = await api.call('type_text', { window, text: 'hello', observe: {} });
      expect(response.structuredContent.error.code).toBe('VERIFY_BUSY');
      expect(response.content[0].text).toContain('No input was sent.');
      expect(response.content[0].text).not.toContain('Do not infer');
      expect(ask.asked).toHaveLength(0);
      expect(native.apis.at(-1)!.type_text).not.toHaveBeenCalled();
    } finally { release.forEach(resolve => resolve()); await Promise.all(pending); }
  });
  it('rechecks admission after an approved Ask rather than dispatching over a same-caller wait', async () => {
    const api = surface();
    await api.call('list_windows');
    let approve!: () => void, release!: () => void;
    ask.onAsk = () => new Promise<void>(resolve => { approve = resolve; });
    native.apis[0].get_window_state.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { window, screenshots: [] };
    });
    const input = api.call('type_text', { window, text: 'hello', observe: {} });
    const waiting = api.call('get_window_state', { window, wait: { until: 'foreground' } });
    try {
      expect(release).toBeTypeOf('function');
      approve();
      const response = await input;
      expect(response.structuredContent.error.code).toBe('VERIFY_BUSY');
      expect(response.content[0].text).toContain('No input was sent.');
      expect(native.apis[0].type_text).not.toHaveBeenCalled();
      expect(ask.ended).toBe(1);
    } finally { approve?.(); release?.(); await Promise.all([input, waiting]); }
  });
  it('passes the caller abort signal into Ask and leaves no input or wait slot on cancellation', async () => {
    const api = surface();
    const abort = new AbortController();
    native.call.signal = abort.signal;
    ask.onAsk = () => {
      abort.abort();
      ask.refusal = 'VERIFY_CANCELLED: No input ran.';
    };
    const result = await api.call('type_text', { window, text: 'once', observe: {} });
    expect(ask.asked[0]).toEqual(['type', window.app, undefined, true, abort.signal]);
    expect(result.structuredContent.error.code).toBe('VERIFY_CANCELLED');
    expect(result.content[0].text).toContain('No input was sent.');
    expect(native.apis[0].type_text).not.toHaveBeenCalled();
    expect(ask.ended).toBe(0);
    native.call.signal = undefined;
    expect((await api.call('get_window_state', { window, wait: { until: 'foreground' } })).isError).not.toBe(true);
  });

  it('allows a read wait with Screen but no Control, and rechecks Screen while waiting', async () => {
    const api = surface({ control: false });
    await api.call('list_windows');
    native.apis[0].get_window_state.mockImplementationOnce(async (_args: unknown, guard: any) => {
      guard.check();
      native.liveCaps.screen = false;
      guard.check();
    });
    const result = await api.call('get_window_state', { window, wait: { until: 'foreground' } });
    expect(result.structuredContent.error.code).toBe('TOOL_DISABLED');
    expect(native.act).not.toHaveBeenCalled();
  });

  it('limits waits per caller and globally, releases capacity on completion, and logs pseudonyms only', async () => {
    const api = surface();
    const id = '2026-12-17-01234567', query = 'private wait query';
    const wait = { window, wait: { until: 'ui_appears', query } };
    const pending: Array<Promise<any>> = [];
    const release: Array<() => void> = [];
    const admit = async (principal: string) => {
      native.call = { caller: { sessionId: principal } };
      await api.call('list_windows');
      const backend = native.apis.at(-1)!;
      backend.get_window_state.mockImplementationOnce(async (_args: unknown, guard: any) => {
        await new Promise<void>(resolve => release.push(resolve));
        guard.reportWait({ snapshots: 7, polls: 6, unmatchedRetries: 3, incompleteRetries: 2, lastReason: 'incomplete' });
        guard.check();
      });
      pending.push(api.call('get_window_state', wait));
      expect(release).toHaveLength(pending.length);
    };
    try {
      await admit(id);
      const duplicate = await api.call('get_window_state', wait);
      expect(duplicate.structuredContent.error.code).toBe('VERIFY_BUSY');
      expect(native.apis.at(-1)!.get_window_state).toHaveBeenCalledOnce();
      await admit('second'); await admit('third'); await admit('fourth');
      native.call = { caller: { sessionId: 'fifth' } };
      expect((await api.call('get_window_state', wait)).structuredContent.error.code).toBe('VERIFY_BUSY');
      expect(native.apis.at(-1)!.get_window_state).not.toHaveBeenCalled();
      release[0]!();
      await pending[0];
      native.call = { caller: { sessionId: 'fifth' } };
      expect((await api.call('get_window_state', wait)).isError).not.toBe(true);
    } finally {
      release.forEach(resolve => resolve());
      await Promise.all(pending);
    }
    const logs = native.log.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith('desktop wait '));
    expect(logs).toHaveLength(7);
    expect(logs.join('\n')).not.toContain(id);
    expect(logs.join('\n')).not.toContain(query);
    expect(logs.join('\n')).not.toContain(createHash('sha256').update(id).digest('hex').slice(0, 16));
    const first = logs[0]!.match(/caller=([a-f0-9]{16})/)?.[1];
    expect(first).toBeTruthy();
    expect(logs.some(line => line.includes('caller=' + first) && line.includes('outcome=satisfied') && line.includes('snapshots=7 polls=6 retries_unmatched=3 retries_incomplete=2 last_reason=incomplete'))).toBe(true);
  });

  it('admits distinct allowed unattributed requests but limits repeated requests even after cache eviction', async () => {
    native.allowUnattributed = true;
    const api = surface();
    const wait = { window, wait: { until: 'foreground' } };
    const pending: Array<Promise<any>> = [];
    const release: Array<() => void> = [];
    try {
      for (const requestId of ['cap-anonymous-a', 'cap-anonymous-b']) {
        native.call = { caller: { requestId } };
        await api.call('list_windows');
        native.apis.at(-1)!.get_window_state.mockImplementationOnce(async () =>
          new Promise<void>(resolve => release.push(resolve)));
        pending.push(api.call('get_window_state', wait));
        expect(release).toHaveLength(pending.length);
      }
      for (let i = 0; i < 33; i++) {
        native.call = { caller: { sessionId: 'cap-evict-' + i } };
        await api.call('list_windows');
      }
      native.call = { caller: { requestId: 'cap-anonymous-a' } };
      expect((await api.call('get_window_state', wait)).structuredContent.error.code).toBe('VERIFY_BUSY');
      native.correlations.set('cap-anonymous-b', { sessionId: 'cap-resolved-after-eviction' });
      native.call = { caller: { sessionId: 'cap-resolved-after-eviction', requestId: 'cap-new-turn' } };
      expect((await api.call('get_window_state', wait)).structuredContent.error.code).toBe('VERIFY_BUSY');
    } finally { release.forEach(resolve => resolve()); await Promise.all(pending); }
    expect((await api.call('get_window_state', wait)).isError).not.toBe(true);
  });

  it('keeps the per-caller limit after request identity resolves to a session', async () => {
    native.allowUnattributed = true;
    native.call = { caller: { requestId: 'wait-request' } };
    const api = surface();
    await api.call('list_windows');
    const original = native.apis.at(-1)!;
    let release!: () => void;
    original.get_window_state.mockImplementationOnce(async () => new Promise<void>(resolve => { release = resolve; }));
    const wait = { window, wait: { until: 'foreground' } };
    const pending = api.call('get_window_state', wait);
    try {
      native.correlations.set('wait-request', { sessionId: 'wait-cap-resolved-session' });
      native.call = { caller: { sessionId: 'wait-cap-resolved-session', requestId: 'wait-cap-later-request' } };
      expect((await api.call('get_window_state', wait)).structuredContent.error.code).toBe('VERIFY_BUSY');
      expect(original.get_window_state).toHaveBeenCalledOnce();
    } finally { release(); await pending; }
  });

  it.each([false, true])('invalidates overlapping observations when request identities converge (first already returned: %s)', async firstReturned => {
    native.allowUnattributed = true;
    const api = surface();
    const wait = { window, wait: { until: 'foreground' } };
    const pending: Array<Promise<any>> = [];
    const release: Array<() => void> = [];
    const apis: any[] = [];
    const publish = [vi.fn(), vi.fn()];
    const requestIds = ['converge-save-' + firstReturned, 'converge-cancel-' + firstReturned];
    try {
      for (const [index, requestId] of requestIds.entries()) {
        native.call = { caller: { requestId } };
        await api.call('list_windows');
        const backend = native.apis.at(-1)!;
        apis.push(backend);
        backend.get_window_state.mockImplementationOnce(async (_args: unknown, guard: any) => {
          guard.validateResult({ window, screenshots: [] }, publish[index]);
          await new Promise<void>(resolve => release.push(resolve));
          guard.check();
        });
        pending.push(api.call('get_window_state', wait));
      }
      expect(release).toHaveLength(2);
      const sessionId = 'converged-session-' + firstReturned;
      for (const [index, requestId] of requestIds.entries()) {
        const owner = { sessionId, requestId };
        native.correlations.set(requestId, owner);
        native.correlationListener?.(owner);
        if (index === 0 && firstReturned) {
          release[0]!();
          expect((await pending[0]).isError).not.toBe(true);
          expect(publish[0]).toHaveBeenCalledOnce();
        }
      }
      expect(apis.every(backend => backend.invalidateObservations.mock.calls.length === 1)).toBe(true);
      release.forEach(resolve => resolve());
      const results = await Promise.all(pending);
      for (const result of results.slice(firstReturned ? 1 : 0)) expect(result.structuredContent.error.code).toBe('STALE_WINDOW_STATE');
      if (!firstReturned) expect(publish[0]).not.toHaveBeenCalled();
      expect(publish[1]).not.toHaveBeenCalled();
      native.call = { caller: { sessionId } };
      await api.call('click', { window, element_index: 0 });
      expect(apis.every(backend => backend.click.mock.calls.length === 0)).toBe(true);
      expect(apis).not.toContain(native.apis.at(-1));
    } finally { release.forEach(resolve => resolve()); await Promise.all(pending); }
  });

  it('does not publish an old wait after Screen is disabled and re-enabled', async () => {
    const api = surface();
    await api.call('list_windows');
    let release!: () => void;
    const publish = vi.fn();
    native.apis.at(-1)!.get_window_state.mockImplementationOnce(async (_args: unknown, guard: any) => {
      guard.validateResult({ window, screenshots: [] }, publish);
      await new Promise<void>(resolve => { release = resolve; });
    });
    const wait = { window, wait: { until: 'foreground' } };
    const pending = api.call('get_window_state', wait);
    native.liveCaps.screen = false;
    native.epochs.screen++;
    native.liveCaps.screen = true;
    release();
    expect((await pending).structuredContent.error.code).toBe('TOOL_DISABLED');
    expect(publish).not.toHaveBeenCalled();
    expect((await api.call('get_window_state', wait)).isError).not.toBe(true);
  });

  it('rejects a cancelled wait before reading and leaves ordinary read calls unchanged', async () => {
    const api = surface();
    native.call.signal = AbortSignal.abort();
    const result = await api.call('get_window_state', { window, wait: { until: 'foreground' } });
    expect(result.structuredContent.error.code).toBe('VERIFY_CANCELLED');
    expect(native.apis[0].get_window_state).not.toHaveBeenCalled();
    await api.call('get_window_state', { window });
    expect(native.apis[0].get_window_state).toHaveBeenCalledExactlyOnceWith({ window });
  });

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

  it('uses live permissions and checks multiline clipboard permission before any native work', async () => {
    const api = surface({ clipboardWrite: false });
    expect((await api.call('type_text', { window, text: 'one\r\ntwo' })).isError).toBe(true);
    expect(native.apis).toHaveLength(0);
    api.caps.control = false;
    expect((await api.call('launch_app', { app: 'fixture.exe' })).isError).toBe(true);
    expect(native.apis).toHaveLength(0);
  });

  it('keeps exact caller state across request registrars and never lends indexes to another caller', async () => {
    await surface().call('get_window_state', { window });
    const first = native.apis[0];
    await surface().call('click', { window, element_index: 2 });
    expect(first.click).toHaveBeenCalledExactlyOnceWith({ window, element_index: 2 });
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
    expect(native.apis[0].type_text).toHaveBeenCalledExactlyOnceWith({ window, text: 'one\ntwo\r\nthree' });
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
    expect(anonymous.click).toHaveBeenCalledExactlyOnceWith({ window, element_index: 2 });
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
    expect(observation.click).toHaveBeenCalledExactlyOnceWith({ window, element_index: 4 });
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
    expect(native.getWindowState).toHaveBeenCalledExactlyOnceWith({ window: 71, includeScreenshot: false, includeUi: false });
    expect(native.apis).toHaveLength(0);
    native.getWindowState.mockResolvedValue({ window: { id: 71, title: 'Editor', process: 'notepad' } });
    await api.call('press_key', { window, key });
    expect(native.apis[0].press_key).toHaveBeenCalledExactlyOnceWith({ window, key });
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
