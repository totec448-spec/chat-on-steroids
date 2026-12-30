import { promises as fs } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  type Listener = { fn: (...args: any[]) => void; once: boolean };
  class Emitter {
    private listeners = new Map<string, Listener[]>();
    on(event: string, fn: (...args: any[]) => void) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), { fn, once: false }]);
      return this;
    }
    once(event: string, fn: (...args: any[]) => void) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), { fn, once: true }]);
      return this;
    }
    emit(event: string, ...args: any[]) {
      const listeners = this.listeners.get(event) ?? [];
      this.listeners.set(event, listeners.filter((entry) => !entry.once));
      for (const listener of listeners) listener.fn(...args);
    }
  }
  const requests: Array<Record<string, any>> = [];
  const children: Array<Transport> = [];
  const clipboard = { writeText: vi.fn(async (_text: string) => {}), readText: vi.fn(async () => '') };
  const overrides = { focusFailure: false, geometry: false, semanticOnly: false,
    samples: [] as Array<{ matched: boolean; scanComplete: boolean; processId?: number; empty?: boolean; many?: boolean; uiUnavailable?: boolean; name?: string }>,
    foregroundStates: [] as Array<'foreground' | 'open'> };
  class Transport extends Emitter {
    readonly pid = 9000 + children.length;
    exitCode: number | null = null;
    readonly stdout = new Emitter();
    readonly stderr = new Emitter();
    readonly stdin = {
      write: (line: string, _encoding: string, callback: (error: null) => void) => {
        callback(null);
        this.answer(JSON.parse(line), false);
        return true;
      },
      end: () => this.close()
    };
    constructor(readonly addon = true) {
      super();
      children.push(this);
      queueMicrotask(() => addon ? this.emit('message', { type: 'ready' }) : this.emit('spawn'));
    }
    postMessage({ request }: { request: Record<string, any> }) {
      this.answer(request, true);
    }
    close() {
      this.exitCode = 0;
      this.emit(this.addon ? 'exit' : 'close', 0);
    }
    async terminate() { this.close(); return 0; }
    private answer(request: Record<string, any>, addon: boolean) {
      requests.push(request);
      const rect = { x: 0, y: 0, width: 100, height: 100 };
      const window = { id: 77, title: 'Example ä😀', process: 'Example', ...rect, state: 'foreground' };
      if (request.file) {
        process.getBuiltinModule('node:fs').writeFileSync(request.file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      }
      const reply = {
        ok: true, window: request.op === 'find_ui' ? 77 : window, windows: [window], screen: rect,
        region: rect, image: { width: 100, height: 100 }, windowGeometry: rect,
        displays: [rect], captureMode: 'window', focused: true,
        snapshotId: 40 + requests.length, truncated: request.maxResults === 1,
        elements: [{ runtimeKey: 'button', name: 'Example', role: 'Button', enabled: true,
          offscreen: false, bounds: { x: 10, y: 10, width: 20, height: 20 } }],
        cursor: { x: 20, y: 20 },
        routes: (request.actions ?? []).map(() => 'uia')
      };
      if (overrides.focusFailure && request.actions?.some((action: any) => action.type === 'focus')) {
        Object.assign(reply, { ok: false, error_code: 'FOCUS_FAILED', message: 'requested target is not foreground', completed_count: 0, failed_index: 0, routes: [] });
      }
      if (overrides.geometry) Object.assign(reply, {
        region: { x: 0, y: 0, width: 1280, height: 720 }, image: { width: 640, height: 360 },
        elements: [{ runtimeKey: 'edge', name: 'Edge', role: 'Button', enabled: true, offscreen: false,
          bounds: { x: 1, y: 1, width: 1279, height: 719 } }]
      });
      if (overrides.semanticOnly) Object.assign(reply, {
        elements: [{ runtimeKey: 'semantic', name: 'Invoke fixture', role: 'Button', enabled: true, offscreen: true,
          actions: ['invoke'], bounds: { x: 0, y: 0, width: 0, height: 0 } }]
      });
      if (request.waitEvidence) {
        const sample = request.includeUi ? overrides.samples.shift() : undefined;
        Object.assign(window, { app: 'fixture.exe', processId: sample?.processId ?? 123 });
        if (overrides.foregroundStates.length) window.state = overrides.foregroundStates.shift()!;
        Object.assign(reply, { matched: sample?.matched ?? true, scanComplete: sample?.scanComplete ?? true });
        if (sample?.name) reply.elements[0]!.name = sample.name;
        if (sample?.many) reply.elements = Array.from({ length: request.maxResults ?? 100 }, (_, index) => ({ ...reply.elements[0]!, runtimeKey: 'control-' + index }));
        if (sample?.matched === false || sample?.empty || request.probeOnly) reply.elements = [];
        if (sample?.uiUnavailable) Object.assign(reply, { uiUnavailable: { code: 'UIA_FAILED', message: 'fixture provider unavailable' }, elements: [], snapshotId: null });
        if (request.probeOnly) Object.assign(reply, { snapshotId: null });
      }
      queueMicrotask(() => {
        if (addon) this.emit('message', { type: 'reply', reply });
        else {
          const bytes = Buffer.from(`${JSON.stringify(reply)}\n`);
          const split = bytes.indexOf(Buffer.from('ä')) + 1;
          this.stdout.emit('data', bytes.subarray(0, split));
          this.stdout.emit('data', bytes.subarray(split));
        }
      });
    }
  }
  return { requests, children, clipboard, overrides, Transport, spawn: () => new Transport(false) };
});

vi.mock('electron', () => ({ clipboard: fake.clipboard }));

vi.mock('node:child_process', () => ({ spawn: fake.spawn }));
vi.mock('node:worker_threads', () => ({ Worker: fake.Transport }));
vi.mock('node:fs', async (original) => ({
  ...await original<typeof import('node:fs')>(), existsSync: () => true
}));
vi.mock('../src/main/env.js', () => ({
  ensureUsablePath: vi.fn(), normalizeEnvironment: (env: NodeJS.ProcessEnv) => ({ ...env }),
  setEnvValue: (env: NodeJS.ProcessEnv, key: string, value: string) => { env[key] = value; }
}));
vi.mock('../src/main/exec.js', () => ({
  findWindowsPowerShell: () => 'powershell.exe',
  terminateProcessTree: async (pid: number) => { fake.children.find((child) => child.pid === pid)?.close(); },
  terminateProcess: async (pid: number) => { fake.children.find((child) => child.pid === pid)?.close(); }
}));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }));

// Both production transports exercise the same lifecycle contract without native input,
// OS permissions or a display server. Only native replies and process/worker exits are mocked.
describe.each(['stdio', 'addon'] as const)('Desktop reply provenance (%s)', (transport) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let computer: typeof import('../src/main/computer/index.js');
  beforeEach(async () => {
    vi.resetModules();
    fake.children.length = 0;
    fake.requests.length = 0;
    fake.clipboard.writeText.mockClear();
    fake.overrides.focusFailure = false;
    fake.overrides.geometry = false;
    fake.overrides.semanticOnly = false;
    fake.overrides.samples.length = 0;
    fake.overrides.foregroundStates.length = 0;
    Object.defineProperty(process, 'platform', { ...platform, value: transport === 'addon' ? 'darwin' : 'linux' });
    vi.stubEnv('COS_MACOS_DESKTOP_HELPER', '');
    computer = await import('../src/main/computer/index.js');
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (computer) await computer.stopComputerHelper();
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', platform);
  });
  const replace = async () => {
    fake.children.at(-1)!.close();
    await computer.listWindows();
  };

  it('requires complete UIA evidence for disappearance, even when the old truncated flag is false', async () => {
    const opts = { window: 77, expectedApp: 'fixture.exe', includeScreenshot: false, maxElements: 100,
      wait: { until: 'ui_disappears' as const, query: 'Example', timeout_ms: 0 } };
    fake.overrides.samples.push({ matched: false, scanComplete: false });
    await expect(computer.getWindowState(opts)).rejects.toThrow('VERIFY_INDETERMINATE');
    fake.overrides.samples.push({ matched: false, scanComplete: true }, { matched: false, scanComplete: true });
    await expect(computer.getWindowState(opts)).resolves.toMatchObject({ verification: { satisfied: true } });
  });

  it('checks a zero timeout once and stops on cancellation', async () => {
    const opts = { window: 77, expectedApp: 'fixture.exe', includeScreenshot: false,
      wait: { until: 'ui_appears' as const, query: 'Example', timeout_ms: 0 } };
    fake.overrides.samples.push({ matched: false, scanComplete: true });
    await expect(computer.getWindowState(opts)).rejects.toThrow('VERIFY_TIMEOUT');
    expect(fake.requests.filter(r => r.waitEvidence)).toHaveLength(1);
    let checks = 0;
    await expect(computer.getWindowState({ ...opts, check: () => {
      if (++checks > 2) throw new computer.ComputerError('VERIFY_CANCELLED: cancelled');
    }})).rejects.toThrow('VERIFY_CANCELLED');
  });

  it.each(['probe', 'helper queue'])('refuses a final snapshot when the deadline expires in the %s', async phase => {
    vi.useFakeTimers();
    let listing: ReturnType<typeof computer.listWindows> | undefined;
    const waiting = computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', includeScreenshot: false,
      wait: { until: 'ui_appears', query: 'Example', timeout_ms: 100 },
      check: () => {
        const last = fake.requests.at(-1);
        if (phase === 'helper queue' && last?.probeOnly) listing ??= computer.listWindows();
        if ((phase === 'probe' ? last?.probeOnly : last?.op === 'windows') && performance.now() < 100) vi.advanceTimersByTime(125);
      }
    });
    await expect(waiting).rejects.toThrow('VERIFY_TIMEOUT');
    await listing;
    expect(fake.requests.filter(r => r.waitEvidence)).toHaveLength(1);
  });

  it('does not confirm foreground from a snapshot preceding a loss of focus', async () => {
    fake.overrides.foregroundStates.push('foreground', 'open');
    await expect(computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', includeScreenshot: false,
      wait: { until: 'foreground', timeout_ms: 0 } })).rejects.toThrow('VERIFY_TIMEOUT');
    expect(fake.requests.filter(r => r.waitEvidence)).toHaveLength(2);
  });
  it('confirms foreground even when the final UIA provider is unavailable', async () => {
    fake.overrides.samples.push({ matched: false, scanComplete: false, uiUnavailable: true });
    const result = await computer.getWindowState({ window: 77, expectedApp: 'fixture.exe',
      wait: { until: 'foreground', timeout_ms: 0 } });
    expect(result).toMatchObject({ window: { state: 'foreground' }, verification: { satisfied: true },
      uiUnavailable: { code: 'UIA_FAILED' }, elements: [] });
  });

  it.each(['ui_appears', 'ui_disappears'] as const)('does not confirm %s when final UIA evidence is unavailable', async until => {
    fake.overrides.samples.push({ matched: until === 'ui_appears', scanComplete: true },
      { matched: false, scanComplete: false, uiUnavailable: true });
    await expect(computer.getWindowState({ window: 77, expectedApp: 'fixture.exe',
      wait: { until, query: 'Example', timeout_ms: 0 } })).rejects.toThrow('VERIFY_INDETERMINATE');
  });

  it('reports retry reasons together at wait completion', async () => {
    await computer.listWindows();
    vi.useFakeTimers();
    fake.overrides.samples.push({ matched: false, scanComplete: false },
      { matched: false, scanComplete: true }, { matched: true, scanComplete: true }, { matched: true, scanComplete: true });
    const reportWait = vi.fn();
    const waiting = computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', reportWait,
      wait: { until: 'ui_appears', query: 'Example', timeout_ms: 1000 } });
    const checked = expect(waiting).resolves.toMatchObject({ verification: { satisfied: true } });
    void checked.catch(() => {});
    await vi.advanceTimersByTimeAsync(500);
    await checked;
    expect(reportWait).toHaveBeenCalledExactlyOnceWith({ snapshots: 4, polls: 3, unmatchedRetries: 1, incompleteRetries: 1, lastReason: 'unmatched' });
  });

  it('reports the last unsatisfied reason even when zero timeout allows no retry', async () => {
    const reportWait = vi.fn();
    fake.overrides.samples.push({ matched: false, scanComplete: false });
    await expect(computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', reportWait,
      wait: { until: 'ui_appears', query: 'Example', timeout_ms: 0 } })).rejects.toThrow('VERIFY_INDETERMINATE');
    expect(reportWait).toHaveBeenCalledExactlyOnceWith({ snapshots: 1, polls: 1, unmatchedRetries: 0, incompleteRetries: 0, lastReason: 'incomplete' });
  });

  it('returns a different requested view after a successful wait probe', async () => {
    fake.overrides.samples.push({ matched: true, scanComplete: true },
      { matched: true, scanComplete: true, name: 'Other' });
    const result = await computer.getWindowState({ window: 77, expectedApp: 'fixture.exe',
      query: 'Other', wait: { until: 'ui_appears', query: 'Example', timeout_ms: 0 } });
    expect(result.verification).toMatchObject({ until: 'ui_appears', satisfied: true });
    expect(result.elements.map(element => element.name)).toEqual(['Other']);
    const requests = fake.requests.filter(r => r.waitEvidence);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ query: 'Example', probeOnly: true });
    expect(requests[1]).toMatchObject({ query: 'Other' });
    expect(requests[1]?.confirmUntil).toBeUndefined();
  });

  it('does not confirm a matching appearance when its final observation has no usable element', async () => {
    fake.overrides.samples.push({ matched: true, scanComplete: false }, { matched: true, scanComplete: true, empty: true });
    await expect(computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', includeScreenshot: false,
      wait: { until: 'ui_appears', query: 'Example', timeout_ms: 0 } })).rejects.toThrow('VERIFY_INDETERMINATE');
  });
  it('keeps actionable refs across long internal UI polls that are not returned', async () => {
    const original = await computer.getWindowState({ window: 77, includeScreenshot: false });
    fake.overrides.samples.push(...Array.from({ length: 12 }, () => ({ matched: true, scanComplete: false, many: true })),
      { matched: false, scanComplete: true }, { matched: false, scanComplete: true });
    vi.useFakeTimers();
    const pending = computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', includeScreenshot: false, maxElements: 100,
      wait: { until: 'ui_disappears', query: 'Example', timeout_ms: 5000 } });
    const checked = expect(pending).resolves.toMatchObject({ verification: { satisfied: true } });
    void checked.catch(() => {});
    await vi.advanceTimersByTimeAsync(5000);
    await checked;
    expect(fake.requests.filter(r => r.probeOnly)).toHaveLength(13);
    expect(fake.requests.filter(r => r.probeOnly).every(r => r.maxResults === 1)).toBe(true);
    vi.useRealTimers();
    await expect(computer.act([{ type: 'click_ref', ref: original.elements[0]!.ref }])).resolves.toBeTruthy();
  });
  it('distinguishes an incomplete confirmation from a known match', async () => {
    const wait = (until: 'ui_appears' | 'ui_disappears') => computer.getWindowState({
      window: 77, expectedApp: 'fixture.exe', includeScreenshot: false, wait: { until, query: 'Example', timeout_ms: 0 }
    });
    fake.overrides.samples.push({ matched: true, scanComplete: false }, { matched: false, scanComplete: false });
    await expect(wait('ui_appears')).rejects.toThrow('VERIFY_INDETERMINATE');
    fake.overrides.samples.push({ matched: false, scanComplete: true }, { matched: true, scanComplete: false });
    await expect(wait('ui_disappears')).rejects.toThrow('VERIFY_TIMEOUT');
  });
  it.each([0, 100])('accepts a final snapshot dispatched in time even if it finishes late (timeout %i)', async timeout_ms => {
    vi.useFakeTimers();
    let advanced = false;
    const state = await computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', includeScreenshot: false,
      wait: { until: 'ui_appears', query: 'Example', timeout_ms },
      check: () => {
        if (!advanced && fake.requests.some(r => r.waitEvidence && !r.probeOnly)) {
          advanced = true;
          vi.advanceTimersByTime(250);
        }
      } });
    expect(state.verification?.elapsed_ms).toBe(250);
  });
  it('does not evict refs when focus is repeatedly lost during confirmation', async () => {
    const original = await computer.getWindowState({ window: 77, includeScreenshot: false });
    for (let n = 0; n < 11; n++) {
      fake.overrides.foregroundStates.push('foreground', 'open');
      fake.overrides.samples.push({ matched: true, scanComplete: false, many: true });
      await expect(computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', includeScreenshot: false,
        maxElements: 100, wait: { until: 'foreground', timeout_ms: 0 } })).rejects.toThrow('VERIFY_TIMEOUT');
    }
    await expect(computer.act([{ type: 'click_ref', ref: original.elements[0]!.ref }])).resolves.toBeTruthy();
  });
  it('does not evict prior refs for acquired waits whose publication is abandoned', async () => {
    const original = await computer.getWindowState({ window: 77, includeScreenshot: false });
    for (let n = 0; n < 11; n++) {
      fake.overrides.samples.push({ matched: true, scanComplete: true }, { matched: true, scanComplete: false, many: true });
      const state = await computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', maxElements: 100,
        deferRefs: true, wait: { until: 'ui_appears', query: 'Example', timeout_ms: 0 } });
      expect(state.elements).toHaveLength(100);
      expect(state.publishRefs).toBeTypeOf('function');
      await expect(computer.act([{ type: 'click_ref', ref: state.elements[0]!.ref }])).rejects.toThrow('UNKNOWN_UI_REF');
    }
    await expect(computer.act([{ type: 'click_ref', ref: original.elements[0]!.ref }])).resolves.toBeTruthy();
    fake.overrides.samples.push({ matched: true, scanComplete: true }, { matched: true, scanComplete: true });
    const final = await computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', deferRefs: true,
      wait: { until: 'ui_appears', query: 'Example', timeout_ms: 0 } });
    final.publishRefs!();
    await expect(computer.act([{ type: 'click_ref', ref: final.elements[0]!.ref }])).resolves.toBeTruthy();
  });

  it('reconfirms identical filters in the final snapshot', async () => {
    fake.overrides.samples.push({ matched: true, scanComplete: true }, { matched: false, scanComplete: true });
    await expect(computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', query: 'Example', role: 'Button',
      wait: { until: 'ui_appears', query: 'Example', role: 'Button', timeout_ms: 0 } })).rejects.toThrow('VERIFY_TIMEOUT');
    expect(fake.requests.filter(r => r.waitEvidence).at(-1)?.confirmUntil).toBe('ui_appears');
  });

  it.each([
    ['ΟΣ', 'ος'], ['ΟΣ', 'οσ'], ['\u0130', 'i\u0307'],
    ['Example', 'example'], ['Example', ' Example '], ['Example', '\uFEFFExample']
  ])('does not reuse confirmation for distinct native filters %s / %s', async (outputQuery, query) => {
    fake.overrides.samples.push({ matched: true, scanComplete: true }, { matched: false, scanComplete: true });
    const result = await computer.getWindowState({ window: 77, expectedApp: 'fixture.exe',
      query: outputQuery, wait: { until: 'ui_appears', query, timeout_ms: 0 } });
    expect(result.verification?.satisfied).toBe(true);
    expect(fake.requests.filter(r => r.waitEvidence).at(-1)?.confirmUntil).toBeUndefined();
  });

  it('refuses a wait sample from a different PID', async () => {
    fake.overrides.samples.push({ matched: false, scanComplete: true, processId: 123 },
      { matched: true, scanComplete: true, processId: 456 });
    await expect(computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', includeScreenshot: false,
      wait: { until: 'ui_appears', query: 'Example' } })).rejects.toThrow('STALE_WINDOW');
    expect(fake.requests.filter(r => r.waitEvidence).at(-1)?.expectedPid).toBe(123);
  });
  it('rejects a sample whose helper retired before publication', async () => {
    await expect(computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', includeScreenshot: false,
      wait: { until: 'ui_appears', query: 'Example', timeout_ms: 0 },
      check: () => { if (fake.requests.some(r => r.waitEvidence)) fake.children.at(-1)!.close(); }
    })).rejects.toThrow('STALE_REF');
  });

  it('releases the exclusive desktop lock during polling delays so input can proceed', async () => {
    await computer.listWindows();
    vi.useFakeTimers();
    fake.overrides.samples.push({ matched: false, scanComplete: true },
      { matched: true, scanComplete: true }, { matched: true, scanComplete: true });
    const waiting = computer.getWindowState({ window: 77, expectedApp: 'fixture.exe', includeScreenshot: false,
      wait: { until: 'ui_appears', query: 'Example', timeout_ms: 1000 } });
    const checked = expect(waiting).resolves.toMatchObject({ verification: { satisfied: true } });
    void checked.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.requests.filter(r => r.probeOnly)).toHaveLength(1);
    let completed = false;
    const input = computer.act([{ type: 'keypress', keys: ['a'] }]).then(() => { completed = true; });
    void input.catch(() => {});
    await vi.advanceTimersByTimeAsync(50);
    // This would be false if the first wait still held the global lock.
    expect(completed).toBe(true);
    expect(fake.requests.filter(r => r.probeOnly)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(50);
    await input;
    await checked;
    const operations = fake.requests.filter(r => r.waitEvidence || r.op === 'act');
    expect(operations.map(r => r.op)).toEqual(['snapshot', 'act', 'snapshot', 'snapshot']);
  });

  it('does not dispatch another probe after cancellation between polls', async () => {
    await computer.listWindows();
    vi.useFakeTimers();
    fake.overrides.samples.push({ matched: false, scanComplete: true });
    const abort = new AbortController();
    const waiting = computer.getWindowState({ window: 77, expectedApp: 'fixture.exe',
      wait: { until: 'ui_appears', query: 'Example', timeout_ms: 1000 },
      check: () => { if (abort.signal.aborted) throw new computer.ComputerError('VERIFY_CANCELLED: cancelled'); } });
    const checked = expect(waiting).rejects.toThrow('VERIFY_CANCELLED');
    void checked.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.requests.filter(r => r.probeOnly)).toHaveLength(1);
    abort.abort();
    await vi.advanceTimersByTimeAsync(100);
    await checked;
    expect(fake.requests.filter(r => r.probeOnly)).toHaveLength(1);
  });

  it.runIf(transport === 'stdio')('executes observed input once and returns deferred text refs', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const done = vi.fn(), before = vi.fn(), reportWait = vi.fn();
    const response = await computer.actAndObserve({ type: 'type', text: 'hello' }, { window: 77, app: 'fixture.exe' },
      { window: 77, expectedApp: 'fixture.exe', reportWait }, before, done);
    expect(response.result).toMatchObject({ completedCount: 1, routes: ['uia'] });
    expect(response.observation).toMatchObject({ screenshot: null, elements: [{ name: 'Example' }] });
    expect(fake.requests.filter(r => r.waitEvidence || r.op === 'act').map(r => r.op)).toEqual(['snapshot', 'act', 'snapshot']);
    expect(before).toHaveBeenCalledOnce();
    expect(done).toHaveBeenCalledOnce();
    expect(reportWait).toHaveBeenCalledWith(expect.objectContaining({ snapshots: 2, polls: 0 }));
    const ref = response.observation.elements[0]!.ref;
    await expect(computer.act([{ type: 'click_ref', ref }], { window: 77, app: 'fixture.exe' })).rejects.toThrow('UNKNOWN_UI_REF');
    response.observation.publishRefs?.();
    await expect(computer.act([{ type: 'click_ref', ref }], { window: 77, app: 'fixture.exe' })).resolves.toBeTruthy();
  });

  it.runIf(transport === 'stdio')('preserves completed input on post-action timeout or cancellation without repeating it', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const target = { window: 77, app: 'fixture.exe' };
    const opts = { window: 77, expectedApp: 'fixture.exe', wait: { until: 'ui_appears' as const, query: 'Completed', timeout_ms: 0 } };
    fake.overrides.samples.push({ matched: false, scanComplete: true });
    const done = vi.fn();
    await expect(computer.actAndObserve({ type: 'type', text: 'once' }, target, opts, () => {}, done))
      .rejects.toMatchObject({ message: expect.stringContaining('POSTCONDITION_FAILED'), completedCount: 1, completedRoutes: ['uia'] });
    expect(done).toHaveBeenCalledOnce();
    expect(fake.requests.filter(r => r.op === 'act')).toHaveLength(1);
    let cancelled = false;
    await expect(computer.actAndObserve({ type: 'type', text: 'once again' }, target, { ...opts,
      check: () => { if (cancelled) throw new computer.ComputerError('VERIFY_CANCELLED: cancelled'); } },
      () => {}, () => { cancelled = true; }))
      .rejects.toMatchObject({ message: expect.stringContaining('VERIFY_CANCELLED'), completedCount: 1, completedRoutes: ['uia'] });
    expect(fake.requests.filter(r => r.op === 'act')).toHaveLength(2);
  });

  it.runIf(transport === 'stdio')('wraps a pre-dispatch guard failure with zero completion without sending native input', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const done = vi.fn();
    await expect(computer.actAndObserve({ type: 'type', text: 'once' },
      { window: 77, app: 'fixture.exe' },
      { window: 77, expectedApp: 'fixture.exe' },
      () => { throw new computer.ComputerError('TOOL_DISABLED: revoked before dispatch'); }, done))
      .rejects.toMatchObject({ message: expect.stringMatching(/^PARTIAL_BATCH:.*TOOL_DISABLED:/), completedCount: 0, failedIndex: 0 });
    expect(fake.requests.filter(r => r.waitEvidence || r.op === 'act').map(r => r.op)).toEqual(['snapshot']);
    expect(done).not.toHaveBeenCalled();
  });

  it.runIf(transport === 'stdio')('releases the desktop lock between post-action probes without repeating input', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    await computer.listWindows();
    vi.useFakeTimers();
    fake.overrides.samples.push({ matched: false, scanComplete: true }, { matched: true, scanComplete: true }, { matched: true, scanComplete: true });
    const done = vi.fn();
    const observed = computer.actAndObserve({ type: 'type', text: 'once' }, { window: 77, app: 'fixture.exe' },
      { window: 77, expectedApp: 'fixture.exe', wait: { until: 'ui_appears', query: 'Example', timeout_ms: 1000 } }, () => {}, done);
    const checked = expect(observed).resolves.toMatchObject({ observation: { verification: { satisfied: true } } });
    void checked.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledOnce();
    expect(fake.requests.filter(r => r.probeOnly)).toHaveLength(1);
    let completed = false;
    const input = computer.act([{ type: 'keypress', keys: ['a'] }]).then(() => { completed = true; });
    void input.catch(() => {});
    await vi.advanceTimersByTimeAsync(50);
    expect(completed).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    await input;
    await checked;
    expect(fake.requests.filter(r => r.waitEvidence || r.op === 'act').map(r => r.op)).toEqual(['snapshot', 'act', 'snapshot', 'act', 'snapshot', 'snapshot']);
  });

  it.runIf(transport === 'stdio')('rejects a superseded observed input without losing its completion or publishing over the newer observation', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const { createWindowsComputerApi } = await import('../src/main/computer/windows-api.js');
    const api = createWindowsComputerApi();
    const window = { id: 77, app: 'fixture.exe' };
    await computer.listWindows();
    vi.useFakeTimers();
    fake.overrides.samples.push({ matched: false, scanComplete: true });
    const first = api.type_text({ window, text: 'first', observe: { wait: { until: 'ui_appears', query: 'Example', timeout_ms: 1000 } } });
    const checked = expect(first).rejects.toMatchObject({
      message: expect.stringContaining('STALE_WINDOW_STATE'), completedCount: 1, completedRoutes: ['uia']
    });
    void checked.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.requests.filter(r => r.probeOnly)).toHaveLength(1);
    const second = api.type_text({ window, text: 'second', observe: {} });
    await vi.advanceTimersByTimeAsync(0);
    await expect(second).resolves.toMatchObject({ completed_count: 1, observation: { accessibility: { tree: expect.stringContaining('Example') } } });
    await vi.advanceTimersByTimeAsync(100);
    await checked;
    expect(fake.requests.filter(r => r.op === 'act')).toHaveLength(2);
    expect(fake.requests.filter(r => r.probeOnly)).toHaveLength(1);
    await expect(api.click({ window, element_index: 0, observe: {} })).resolves.toMatchObject({ completed_count: 1 });
  });

  it.runIf(transport === 'stdio')('aborts between observed input wait probes without repeating input or publishing indexes', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const { createWindowsComputerApi } = await import('../src/main/computer/windows-api.js');
    const api = createWindowsComputerApi();
    const window = { id: 77, app: 'fixture.exe' };
    await computer.listWindows();
    vi.useFakeTimers();
    fake.overrides.samples.push({ matched: false, scanComplete: true });
    const abort = new AbortController();
    const publish = vi.fn();
    const waiting = api.type_text({ window, text: 'once', observe: { wait: { until: 'ui_appears', query: 'Example', timeout_ms: 1000 } } }, {
      check: () => { if (abort.signal.aborted) throw new computer.ComputerError('VERIFY_CANCELLED: cancelled'); },
      actionsDone: () => {}, validateResult: publish
    });
    const checked = expect(waiting).rejects.toMatchObject({
      message: expect.stringContaining('VERIFY_CANCELLED'), completedCount: 1, completedRoutes: ['uia']
    });
    void checked.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.requests.filter(r => r.probeOnly)).toHaveLength(1);
    abort.abort();
    await vi.advanceTimersByTimeAsync(100);
    await checked;
    expect(fake.requests.filter(r => r.op === 'act')).toHaveLength(1);
    expect(fake.requests.filter(r => r.probeOnly)).toHaveLength(1);
    expect(publish).not.toHaveBeenCalled();
    await expect(api.click({ window, element_index: 0 })).rejects.toThrow('STALE_WINDOW_STATE');
  });

  it.runIf(transport === 'stdio')('preserves completed input on accessibility provider failure and invalidates old indexes', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const { createWindowsComputerApi } = await import('../src/main/computer/windows-api.js');
    const api = createWindowsComputerApi();
    const window = { id: 77, app: 'fixture.exe' };
    await api.get_window_state({ window, wait: { until: 'foreground' } });
    fake.overrides.samples.push({ matched: false, scanComplete: false, uiUnavailable: true });
    await expect(api.type_text({ window, text: 'once', observe: {} })).rejects.toMatchObject({
      message: expect.stringContaining('CAPTURE_AFTER_FAILED'), completedCount: 1, completedRoutes: ['uia']
    });
    expect(fake.requests.filter(r => r.op === 'act')).toHaveLength(1);
    await expect(api.click({ window, element_index: 0 })).rejects.toThrow('STALE_WINDOW_STATE');
    expect(fake.requests.filter(r => r.op === 'act')).toHaveLength(1);
  });

  it.runIf(transport === 'stdio')('returns foreground verification with a provider error and only one input', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const { createWindowsComputerApi } = await import('../src/main/computer/windows-api.js');
    const api = createWindowsComputerApi();
    const window = { id: 77, app: 'fixture.exe' };
    fake.overrides.samples.push({ matched: true, scanComplete: true, uiUnavailable: true });
    await expect(api.type_text({ window, text: 'once', observe: { wait: { until: 'foreground' } } })).resolves.toMatchObject({
      completed_count: 1, completed_routes: ['uia'],
      observation: { accessibility: null, accessibility_error: { code: 'UIA_FAILED' }, verification: { satisfied: true } }
    });
    expect(fake.requests.filter(r => r.op === 'act')).toHaveLength(1);
  });

  it('fails a queued probe if its deadline expires before the desktop lock is acquired', async () => {
    vi.useFakeTimers();
    const busy = computer.act([{ type: 'wait', ms: 200 }]);
    const waiting = computer.getWindowState({ window: 77, expectedApp: 'fixture.exe',
      wait: { until: 'foreground', timeout_ms: 100 } });
    const checked = expect(waiting).rejects.toThrow('VERIFY_TIMEOUT');
    void checked.catch(() => {});
    await vi.advanceTimersByTimeAsync(200);
    await busy;
    await checked;
    expect(fake.requests.filter(r => r.waitEvidence)).toHaveLength(0);
  });

  it('refuses to continue after the helper restarts between polls', async () => {
    await computer.listWindows();
    vi.useFakeTimers();
    fake.overrides.samples.push({ matched: false, scanComplete: true });
    const waiting = computer.getWindowState({ window: 77, expectedApp: 'fixture.exe',
      wait: { until: 'ui_appears', query: 'Example', timeout_ms: 1000 } });
    const checked = expect(waiting).rejects.toThrow('STALE_REF');
    void checked.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.requests.filter(r => r.probeOnly)).toHaveLength(1);
    await replace();
    await vi.advanceTimersByTimeAsync(100);
    await checked;
    expect(fake.requests.filter(r => r.probeOnly)).toHaveLength(1);
  });

  it('keeps older frames and refs usable while the same helper remains active', async () => {
    expect((await computer.listWindows()).windows[0]!.title).toBe('Example ä😀');
    const first = await computer.screenshot({ window: 77 });
    await computer.screenshot({ window: 77 });
    const ui = await computer.findUi({ window: 77 });
    expect(ui.elements[0]?.imageCenter).toEqual({ x: 20, y: 20 });
    await expect(computer.act([{ type: 'move', x: 10, y: 10 }], { frameId: first.frameId })).resolves.toBeTruthy();
    await expect(computer.act([{ type: 'click_ref', ref: ui.elements[0]!.ref }])).resolves.toBeTruthy();
    expect(fake.children).toHaveLength(1);
  });

  it('keeps fractional scaled control edges inside the actual returned image', async () => {
    fake.overrides.geometry = true;
    const state = await computer.getWindowState({ window: 77 });
    // Independent rounding used to produce x=1,width=640: one pixel past this image.
    expect(state.elements[0]?.imageBounds).toEqual({ x: 1, y: 1, width: 639, height: 359 });
    expect(state.elements[0]?.imageCenter).toEqual({ x: 321, y: 181 });
  });
  it('preserves native accessibility truncation without claiming a text result when text was not requested', async () => {
    expect((await computer.getWindowState({ window: 77, maxElements: 1, includeScreenshot: false })).uiTruncated).toBe(true);
    expect((await computer.getWindowState({ window: 77, maxElements: 2, includeScreenshot: false })).uiTruncated).toBe(false);
    expect((await computer.getWindowState({ window: 77, includeUi: false, includeScreenshot: false })).uiTruncated).toBeUndefined();
  });
  it('retains semantic refs without inventing image coordinates for a zero-bounds control', async () => {
    fake.overrides.semanticOnly = true;
    const state = await computer.getWindowState({ window: 77 });
    expect(state.elements[0]).toMatchObject({ actions: ['invoke'], imageBounds: null, imageCenter: null });
    expect(state.elements[0]?.ref).toBeTruthy();
  });
  it('forwards targeted accessibility search to the same native snapshot transaction', async () => {
    await computer.getWindowState({ window: 77, query: 'Save', role: 'Button', maxElements: 12, includeScreenshot: false });
    expect(fake.requests).toEqual([expect.objectContaining({ op: 'snapshot', id: 77, query: 'Save', role: 'Button', maxResults: 12 })]);
  });

  it('retires a frame immediately on helper exit without starting a replacement', async () => {
    const shot = await computer.screenshot({ window: 77 });
    fake.children[0]!.close();
    const sent = fake.requests.length;
    await expect(computer.act([{ type: 'move', x: 10, y: 10 }], { frameId: shot.frameId })).rejects.toThrow(/STALE_FRAME/);
    expect(fake.requests).toHaveLength(sent);
    expect(fake.children).toHaveLength(1);
  });

  it('does not bind new UI bounds or pointer reports to an earlier helper frame', async () => {
    await computer.screenshot({ window: 77 });
    await replace();
    expect((await computer.findUi({ window: 77 })).elements[0]).toMatchObject({ imageBounds: null, imageCenter: null });
    expect((await computer.act([{ type: 'type', text: 'example' }])).cursor).toMatchObject({ image: null, frameId: null });
  });

  it('refuses crops expressed in an earlier helper frame', async () => {
    const shot = await computer.screenshot({ window: 77 });
    await replace();
    const sent = fake.requests.length;
    await expect(computer.screenshot({ crop: { x: 0, y: 0, width: 10, height: 10 } })).rejects.toThrow(/STALE_FRAME/);
    await expect(computer.actAndCapture([], {
      frameId: shot.frameId, capture: { crop: { x: 0, y: 0, width: 10, height: 10 } }
    })).rejects.toThrow(/STALE_FRAME/);
    expect(fake.requests).toHaveLength(sent);
  });

  it.runIf(transport === 'stdio')('binds Windows input and its result capture to the explicitly selected window', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const state = await computer.getWindowState({ window: 77 });
    await computer.actAndCapture([
      { type: 'click', x: 20, y: 20 }, { type: 'wait', ms: 0 }, { type: 'type', text: 'hello' }
    ], { window: 77, frameId: state.screenshot!.frameId, capture: { maxWidth: 320 } });
    const native = fake.requests.filter(request => request.op === 'act');
    expect(native).toHaveLength(2);
    expect(native.every(request => request.targetWindow === 77)).toBe(true);
    expect(fake.requests.at(-1)).toMatchObject({ op: 'capture', id: 77 });
  });

  it.runIf(transport === 'stdio')('rejects mismatched Windows coordinates, refs and focus before any batch effect', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const state = await computer.getWindowState({ window: 77 });
    const sent = fake.requests.length;
    for (const actions of [
      [{ type: 'click' as const, x: 20, y: 20 }],
      [{ type: 'click_ref' as const, ref: state.elements[0]!.ref }],
      [{ type: 'focus' as const, window: 77 }]
    ]) {
      await expect(computer.act([{ type: 'write_clipboard', text: 'must not be written' }, ...actions], {
        window: 88, frameId: state.screenshot!.frameId
      })).rejects.toThrow(/WINDOW_MISMATCH/);
    }
    expect(fake.requests).toHaveLength(sent);
  });

  it.runIf(transport === 'stdio')('retains app and popup ownership with raw wheel units and indexed click options at native dispatch', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const state = await computer.getWindowState({ window: 77 });
    await computer.act([{ type: 'scroll', x: 20, y: 20, scroll_y: 120, scrollUnit: 'wheel' }], {
      window: 77, app: 'fixture.exe', ownerWindow: 99, ownerApp: 'owner.exe', frameId: state.screenshot!.frameId
    });
    expect(fake.requests.filter(request => request.op === 'act').at(-1)).toMatchObject({
      targetWindow: 77, targetApp: 'fixture.exe', ownerWindow: 99, ownerApp: 'owner.exe',
      frame: { window: 77, targetApp: 'fixture.exe', ownerWindow: 99, ownerApp: 'owner.exe' },
      actions: [{ type: 'scroll', scroll_y: 120, rawWheel: true }]
    });
    await computer.act([{ type: 'click_ref', ref: state.elements[0]!.ref, button: 'right', count: 2 }], { window: 77, app: 'fixture.exe' });
    expect(fake.requests.filter(request => request.op === 'act').at(-1)).toMatchObject({
      targetWindow: 77, targetApp: 'fixture.exe', actions: [{ type: 'click_ui', window: 77, button: 'right', count: 2 }]
    });
  });

  it.runIf(transport === 'stdio')('pastes exact multiline text once and refuses later clipboard replacement in that batch', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const text = 'first\nsecond\r\nthird';
    const result = await computer.act([{ type: 'paste', text }], { window: 77 });
    expect(fake.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(text);
    expect(result.completedCount).toBe(1);
    expect(fake.requests.filter(request => request.op === 'act')).toMatchObject([
      { targetWindow: 77, actions: [{ type: 'focus', window: 77 }] },
      { targetWindow: 77, actions: [{ type: 'keypress', keys: ['ctrl', 'v'] }] }
    ]);
    fake.clipboard.writeText.mockClear();
    await expect(computer.act([{ type: 'paste', text }, { type: 'write_clipboard', text: 'later' }], { window: 77 })).rejects.toThrow(/PASTE_SEQUENCE/);
    expect(fake.clipboard.writeText).not.toHaveBeenCalled();
  });

  it.runIf(transport === 'stdio')('waits for asynchronous clipboard publication before injecting paste', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    let finishWrite!: () => void;
    fake.clipboard.writeText.mockImplementationOnce(() => new Promise<void>(resolve => { finishWrite = resolve; }));
    const work = computer.act([{ type: 'paste', text: 'pending clipboard' }], { window: 77 });
    await vi.waitFor(() => expect(fake.clipboard.writeText).toHaveBeenCalled());
    expect(fake.requests.filter(request => request.op === 'act')).toHaveLength(1);
    finishWrite();
    expect((await work).completedCount).toBe(1);
    expect(fake.requests.filter(request => request.op === 'act').at(-1)?.actions).toEqual([{ type: 'keypress', keys: ['ctrl', 'v'] }]);
  });

  it.runIf(transport === 'stdio')('refuses paste when asynchronous clipboard publication fails', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    fake.clipboard.writeText.mockRejectedValueOnce(new Error('clipboard unavailable'));
    await expect(computer.act([{ type: 'paste', text: 'pending clipboard' }], { window: 77 }))
      .rejects.toMatchObject({ completedCount: 0, failedIndex: 0 });
    expect(fake.requests.filter(request => request.op === 'act')).toHaveLength(1);
  });

  it.runIf(transport === 'stdio')('does not replace the clipboard when target activation fails before paste', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    fake.overrides.focusFailure = true;
    await expect(computer.act([{ type: 'paste', text: 'must not replace clipboard' }], { window: 77, app: 'fixture.exe' }))
      .rejects.toMatchObject({ completedCount: 0, failedIndex: 0, message: expect.stringMatching(/FOCUS_FAILED/) });
    expect(fake.clipboard.writeText).not.toHaveBeenCalled();
    expect(fake.requests.filter(request => request.op === 'act')).toEqual([
      { op: 'act', targetWindow: 77, targetApp: 'fixture.exe', actions: [{ type: 'focus', window: 77 }] }
    ]);
  });

  it('does not mutate clipboard after a pending ref owner retires during a local wait', async () => {
    const state = await computer.getWindowState({ window: 77 });
    vi.useFakeTimers();
    const work = computer.act([{ type: 'wait', ms: 100 }, { type: 'write_clipboard', text: 'must not replace' }, { type: 'click_ref', ref: state.elements[0]!.ref }]);
    const rejected = expect(work).rejects.toMatchObject({ completedCount: 1, failedIndex: 1, message: expect.stringMatching(/STALE_REF/) });
    void rejected.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    await replace();
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(fake.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('retains completed input evidence if the subsequent screenshot fails', async () => {
    vi.spyOn(fs, 'stat').mockRejectedValueOnce(new Error('fixture image unavailable'));
    await expect(computer.actAndCapture([{ type: 'type', text: 'already sent' }], { capture: { window: 77 } }))
      .rejects.toMatchObject({ completedCount: 1, failedIndex: 1, completedRoutes: ['uia'], message: expect.stringMatching(/CAPTURE_AFTER_FAILED.*do not repeat/) });
    expect(fake.requests.filter(request => request.op === 'act')).toHaveLength(1);
  });

  it('keeps an original reply identity across asynchronous image materialization', async () => {
    const stat = fs.stat.bind(fs) as (...args: any[]) => Promise<any>;
    const boundary = vi.spyOn(fs, 'stat').mockImplementationOnce(async (...args: any[]) => {
      await replace();
      return stat(...args);
    });
    const state = await computer.getWindowState({ window: 77 });
    boundary.mockRestore();
    expect(fake.children).toHaveLength(2);
    expect(state.screenshot).not.toBeNull();
    const sent = fake.requests.length;
    await expect(computer.act([{ type: 'click_ref', ref: state.elements[0]!.ref }])).rejects.toThrow(/STALE_REF/);
    await expect(computer.act([{ type: 'move', x: 10, y: 10 }], { frameId: state.screenshot!.frameId })).rejects.toThrow(/STALE_FRAME/);
    expect(fake.requests).toHaveLength(sent);
    const fresh = await computer.getWindowState({ window: 77 });
    expect(fresh.elements[0]!.ref).not.toBe(state.elements[0]!.ref);
    await expect(computer.act([{ type: 'click_ref', ref: fresh.elements[0]!.ref }])).resolves.toBeTruthy();
  });

  it.each(['frame', 'ref'] as const)('rechecks %s provenance at dispatch after local work', async (kind) => {
    const state = await computer.getWindowState({ window: 77 });
    vi.useFakeTimers();
    const work = computer.act([
      { type: 'wait', ms: 100 },
      ...(kind === 'frame'
        ? [{ type: 'move' as const, x: 10, y: 10 }]
        : [{ type: 'click_ref' as const, ref: state.elements[0]!.ref }])
    ], { frameId: state.screenshot!.frameId });
    const rejected = expect(work).rejects.toMatchObject({
      completedCount: 1, failedIndex: 1, completedRoutes: ['local'],
      message: expect.stringMatching(kind === 'frame' ? /STALE_FRAME/ : /STALE_REF/)
    });
    void rejected.catch(() => {}); // A red baseline may settle before the clock is advanced.
    // Advance the controlled scheduler up to (but not through) the local wait.
    await vi.advanceTimersByTimeAsync(0);
    await replace();
    const sent = fake.requests.length;
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(fake.requests).toHaveLength(sent);
  });
});
