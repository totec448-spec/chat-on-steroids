import { beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';

const fixture = vi.hoisted(() => {
  type Listener = (...args: any[]) => void;
  const children: any[] = [];
  const removedDirectories: string[] = [];

  const emitter = () => {
    const listeners = new Map<string, Listener[]>();
    return {
      on(name: string, listener: Listener) {
        listeners.set(name, [...(listeners.get(name) ?? []), listener]);
        return this;
      },
      once(name: string, listener: Listener) {
        const wrapped: Listener = (...args) => {
          listeners.set(name, (listeners.get(name) ?? []).filter((entry) => entry !== wrapped));
          listener(...args);
        };
        listeners.set(name, [...(listeners.get(name) ?? []), wrapped]);
        return this;
      },
      emit(name: string, ...args: any[]) {
        for (const listener of [...(listeners.get(name) ?? [])]) listener(...args);
      }
    };
  };

  const spawn = vi.fn(() => {
    const events = emitter();
    const child: any = {
      ...events,
      pid: 10_000 + children.length,
      exitCode: null,
      signalCode: null,
      stdout: emitter(),
      stderr: emitter(),
      kill: vi.fn()
    };
    children.push(child);
    return child;
  });

  const health: { url: string | null } = { url: null };
  const termination: { held: boolean; ignored: boolean; release: (() => void) | null } = { held: false, ignored: false, release: null };
  const terminate = vi.fn(async (pid: number) => {
    // A process that survives the kill: nothing exits and no close event ever arrives.
    if (termination.ignored) return;
    if (termination.held) {
      await new Promise<void>((resolve) => {
        termination.release = resolve;
      });
    }
    const child = children.find((entry) => entry.pid === pid);
    if (!child || child.exitCode !== null) return;
    child.exitCode = 0;
    child.emit('exit', 0);
    child.emit('close', 0);
  });

  return { children, spawn, health, termination, terminate, removedDirectories };
});

vi.mock('node:child_process', () => ({ spawn: fixture.spawn }));
vi.mock('../src/main/exec.js', () => ({
  childEnv: (overrides?: Record<string, string>) => ({ ...overrides }),
  terminateProcessTree: fixture.terminate
}));
vi.mock('../src/main/tunnel/locate.js', () => ({ locateBinary: () => 'tunnel-client-test' }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: actual,
    promises: {
      ...actual.promises,
      mkdtemp: async (prefix: string) => `${prefix}fixture`,
      rm: async (_path: string, options?: { recursive?: boolean }) => {
        if (options?.recursive) fixture.removedDirectories.push(_path);
        if (!options?.recursive) fixture.health.url = null;
      },
      readFile: async () => {
        if (fixture.health.url) return fixture.health.url;
        throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      }
    }
  };
});

const { startTunnel, setSystemProxyResolver } = await import('../src/main/tunnel/index.js');
const { ROUTE_SETTLE_MS, resetRouteSettleForTests, tunnelRouteSettling } = await import('../src/main/tunnel/route-settle.js');

const settings = {
  kind: 'openai' as const,
  tunnelId: `tunnel_${'a'.repeat(32)}`,
  desktopTunnelId: '',
  binaryPath: ''
};

beforeEach(() => {
  fixture.children.length = 0;
  fixture.removedDirectories.length = 0;
  fixture.spawn.mockClear();
  fixture.terminate.mockClear();
  fixture.health.url = null;
  fixture.termination.held = false;
  fixture.termination.ignored = false;
  fixture.termination.release = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setSystemProxyResolver(null);
});

describe('OpenAI tunnel process ownership', () => {
  it('gives the macOS client its live private temporary directory, and stops it before cleanup', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('missing', { status: 404 })));
    try {
      const handle = await startTunnel({ localUrl: 'http://127.0.0.1:1234/mcp/core/token', settings, apiKey: 'test', report: () => {} });
      await vi.waitFor(() => expect(fixture.spawn).toHaveBeenCalledOnce(), { timeout: 5_000 });
      const call = fixture.spawn.mock.calls[0] as unknown as [string, string[], { env: Record<string, string> }];
      const healthFile = call[1][call[1].indexOf('--health.url-file') + 1]!;
      expect(call[2].env.TMPDIR).toBeTypeOf('string');
      expect(healthFile).toBe(path.join(call[2].env.TMPDIR!, 'health.url'));
      fixture.termination.held = true;
      const stopping = handle.stop();
      await vi.waitFor(() => expect(fixture.termination.release).toBeTypeOf('function'), { timeout: 5_000 });
      expect(fixture.removedDirectories).toEqual([]);
      fixture.termination.release!();
      await stopping;
      expect(fixture.terminate).toHaveBeenCalledOnce();
      expect(fixture.removedDirectories).toEqual([call[2].env.TMPDIR]);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  });
  // #1255: without this, a computer that reaches the internet through a system proxy could not
  // connect the tunnel unless the person set HTTPS_PROXY before starting the app.
  it('starts the tunnel program with the system proxy, and without one when there is none or the lookup fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('missing', { status: 404 })));
    const envOf = async (): Promise<Record<string, string>> => {
      const before = fixture.spawn.mock.calls.length;
      const handle = await startTunnel({ localUrl: 'http://127.0.0.1:1234/mcp/core/token', settings, apiKey: 'test', report: () => {} });
      await vi.waitFor(() => expect(fixture.spawn).toHaveBeenCalledTimes(before + 1));
      const call = fixture.spawn.mock.calls.at(-1) as unknown as [string, string[], { env: Record<string, string> }];
      await handle.stop();
      return call[2].env;
    };
    expect(await envOf()).not.toHaveProperty('HTTPS_PROXY');

    const asked: string[] = [];
    setSystemProxyResolver(async url => { asked.push(url); return 'PROXY 127.0.0.1:7890'; });
    expect(await envOf()).toMatchObject({ HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost,127.0.0.1,::1' });
    expect(asked).toEqual(['https://api.openai.com/']);

    setSystemProxyResolver(async () => 'DIRECT');
    expect(await envOf()).not.toHaveProperty('HTTPS_PROXY');
    setSystemProxyResolver(async () => { throw new Error('proxy service unavailable'); });
    expect(await envOf()).not.toHaveProperty('HTTPS_PROXY');
    // A lookup that never answers (an unreachable PAC script) must not keep the tunnel from starting.
    vi.useFakeTimers();
    setSystemProxyResolver(() => new Promise<string>(() => {}));
    const pending = envOf();
    await vi.advanceTimersByTimeAsync(3_100);
    expect(await pending).not.toHaveProperty('HTTPS_PROXY');
    vi.useRealTimers();
  });

  it('serves each run\'s fresh MCP path through the same tunnel id', async () => {
    // ChatGPT's plugin names the tunnel, not a URL: tunnel-client is told this run's local URL,
    // token path included, so the per-start token never reaches ChatGPT and a plugin created in an
    // earlier run still reaches this one (which is why connector proof keeps across restarts).
    vi.stubGlobal('fetch', vi.fn(async () => new Response('missing', { status: 404 })));
    const runs: Array<{ args: string[]; url: string }> = [];
    for (const localUrl of ['http://127.0.0.1:1234/mcp/core/first-run-token', 'http://127.0.0.1:1234/mcp/core/second-run-token']) {
      const handle = await startTunnel({ localUrl, settings, apiKey: 'test', report: () => {} });
      await vi.waitFor(() => expect(fixture.spawn).toHaveBeenCalledTimes(runs.length + 1));
      const call = fixture.spawn.mock.calls.at(-1) as unknown as [string, string[], { env: Record<string, string> }];
      runs.push({ args: call[1], url: call[2].env.MCP_SERVER_URL ?? '' });
      await handle.stop();
    }
    expect(runs.map(run => run.url)).toEqual(['url=http://127.0.0.1:1234/mcp/core/first-run-token,channel=main',
      'url=http://127.0.0.1:1234/mcp/core/second-run-token,channel=main']);
    expect(runs[0]!.args).toEqual(runs[1]!.args);
    expect(runs[0]!.args).toContain(settings.tunnelId);
    expect(runs.flatMap(run => run.args).join(' ')).not.toMatch(/run-token/);
  });

  it.each([
    { level: 'WARN', msg: 'poll failed; backing off', error: 'dial tcp: i/o timeout', retry_in_ms: 401 },
    { level: 'WARN', msg: 'poll failed; backing off', error: 'unexpected EOF', retry_in_ms: 403 },
    { level: 'INFO', msg: 'poller recovered; polling operational', commands_processed: 401 },
    { level: 'WARN', msg: 'harpoon host auto-registration failed', inclusion_reason: 'loopback', error: '401 Unauthorized' },
    { level: 'WARN', msg: 'MCP probe failed', status_code: 401, error: '401 Unauthorized' },
    { level: 'WARN', msg: 'poll failed; backing off', status_code: 400, error: 'invalid_request_error: unsupported parameter' },
    { level: 'WARN', msg: 'poll failed; backing off', status_code: 503, error: 'upstream could not check whether access is forbidden' }
  ])('keeps the tunnel alive for a non-authentication event: %j', async event => {
    vi.useFakeTimers();
    const reports: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/readyz') return new Response('ok');
      if (url.pathname === '/metrics') return new Response('commands_poll_last_successful_timestamp_seconds 0\ncommands_poll_errors_total 0\n');
      if (url.pathname === '/api/status') return Response.json({ uptime_seconds: 5, channels: [] });
      return new Response('missing', { status: 404 });
    }));
    const handle = await startTunnel({ localUrl: 'http://127.0.0.1:1234/secret', settings, apiKey: 'test', report: r => reports.push(r) });
    try {
      await vi.advanceTimersByTimeAsync(10);
      fixture.health.url = 'http://127.0.0.1:34567';
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reports.at(-1).state).toBe('connected');
      fixture.children[0].stderr.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(reports.some(r => r.state === 'auth-failed')).toBe(false);
      expect(fixture.terminate).not.toHaveBeenCalled();
      expect(fixture.children).toHaveLength(1);
      expect(handle.healthBase?.()).toBe('http://127.0.0.1:34567');
    } finally {
      await handle.stop();
    }
  });

  it.each([
    JSON.stringify({ level: 'WARN', msg: 'poll failed; backing off', status_code: 401, error: 'tunnel_use_forbidden' }),
    JSON.stringify({ level: 'WARN', msg: 'tunnel metadata fetch failed', status_code: 403, error: 'access denied' }),
    JSON.stringify({ level: 'WARN', msg: 'poll failed; backing off', error: '401 Unauthorized' }),
    JSON.stringify({ level: 'ERROR', msg: 'failed to post response', error: 'controlplane responder: unexpected status 403: access denied' }),
    'WARN poll failed; backing off: controlplane client: unexpected status 401: invalid_api_key'
  ])('stops once for a genuine control-plane authorization rejection: %s', async line => {
    vi.useFakeTimers();
    const reports: any[] = [];
    const handle = await startTunnel({ localUrl: 'http://127.0.0.1:1234/secret', settings, apiKey: 'test', report: r => reports.push(r) });
    try {
      await vi.advanceTimersByTimeAsync(10);
      const child = fixture.children[0];
      child.stderr.emit('data', Buffer.from(line + '\n'));
      child.stdout.emit('data', Buffer.from(line + '\n'));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(reports.filter(r => r.state === 'auth-failed')).toHaveLength(1);
      expect(reports.at(-1).state).toBe('auth-failed');
      expect(fixture.terminate).toHaveBeenCalledTimes(1);
      expect(fixture.children).toHaveLength(1);
      expect(handle.healthBase?.()).toBeNull();
    } finally {
      await handle.stop();
    }
  });

  // #1872: the tunnel ID was gone on OpenAI's side ("404: Tunnel not found"), and the refusal that
  // followed said only "refused access", and was never logged.
  it('says the tunnel ID is not known when OpenAI refuses a tunnel it reported as not found, and logs the refusal', async () => {
    vi.useFakeTimers();
    const logger = await import('../src/main/logger.js');
    const warn = vi.spyOn(logger, 'logWarn');
    const reports: any[] = [];
    const handle = await startTunnel({ localUrl: 'http://127.0.0.1:1234/secret', settings, apiKey: 'test', report: r => reports.push(r) });
    try {
      await vi.advanceTimersByTimeAsync(10);
      const child = fixture.children[0];
      child.stdout.emit('data', Buffer.from(JSON.stringify({ level: 'WARN', msg: 'tunnel metadata fetch failed', error: 'controlplane client: unexpected metadata status 404: Tunnel not found' }) + '\n'));
      child.stdout.emit('data', Buffer.from(JSON.stringify({ level: 'WARN', msg: 'poll failed; backing off', status_code: 403, error: 'tunnel_use_forbidden' }) + '\n'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reports.at(-1)).toMatchObject({ state: 'auth-failed' });
      expect(reports.at(-1).detail).toContain("OpenAI doesn't know this tunnel ID");
      expect(warn.mock.calls.map(call => String(call[0]))).toContainEqual(expect.stringMatching(/OpenAI refused the tunnel \(HTTP 403\)/));
    } finally {
      warn.mockRestore();
      await handle.stop();
    }
  });

  // 2026-10-15 from 17:17 UTC on two machines: OpenAI's tunnel service answered every poll with
  // 503/504 and the app said "No internet" while this computer's internet worked.
  it('says OpenAI\'s tunnel service is down, not the internet, when the control plane answers with 5xx', async () => {
    vi.useFakeTimers();
    const reports: any[] = [];
    const startedAt = Date.now();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/readyz') return new Response('ok');
      if (url.pathname === '/metrics') return new Response(`commands_poll_last_successful_timestamp_seconds ${Math.floor(startedAt / 1000)}\ncommands_poll_errors_total 4\n`);
      if (url.pathname === '/api/status') return Response.json({ uptime_seconds: 50, channels: [] });
      return new Response('missing', { status: 404 });
    }));
    const handle = await startTunnel({ localUrl: 'http://127.0.0.1:1234/secret', settings, apiKey: 'test', report: r => reports.push(r) });
    try {
      await vi.advanceTimersByTimeAsync(10);
      fixture.health.url = 'http://127.0.0.1:34567';
      await vi.advanceTimersByTimeAsync(1_000);
      const child = fixture.children[0];
      for (let minute = 0; minute < 4; minute += 1) {
        child.stderr.emit('data', Buffer.from('WARN poll failed; backing off: controlplane client: unexpected status 503: tunnel_transport_unavailable: Tunnel transport temporarily unavailable\n'));
        await vi.advanceTimersByTimeAsync(60_000);
      }
      const offline = reports.filter(r => r.state === 'offline').at(-1);
      expect(offline).toBeDefined();
      expect(offline.offlineCause).toBe('service');
      expect(offline.detail).toContain('internet works');
      expect(offline.detail).not.toContain('cannot reach OpenAI');
    } finally {
      await handle.stop();
    }
  });

  it('classifies structured control-plane context together with its network error', async () => {
    vi.useFakeTimers();
    const reports: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/readyz') return new Response('ok');
      if (url.pathname === '/metrics') return new Response('commands_poll_last_successful_timestamp_seconds 0\ncommands_poll_errors_total 1\n');
      if (url.pathname === '/api/status') return Response.json({ uptime_seconds: 50, channels: [] });
      return new Response('missing', { status: 404 });
    }));
    const handle = await startTunnel({ localUrl: 'http://127.0.0.1:1234/secret', settings, apiKey: 'test', report: r => reports.push(r) });
    await vi.advanceTimersByTimeAsync(10);
    fixture.health.url = 'http://127.0.0.1:34567';
    await vi.advanceTimersByTimeAsync(1_000);
    const child = fixture.children[0];
    child.stderr.emit('data', Buffer.from(JSON.stringify({ level: 'WARN', msg: 'MCP probe failed', error: 'dial tcp: i/o timeout' }) + '\n'));
    await vi.advanceTimersByTimeAsync(45_000);
    expect(reports.some(r => r.state === 'offline')).toBe(false);
    child.stderr.emit('data', Buffer.from(JSON.stringify({ level: 'WARN', msg: 'poll failed; backing off', error: 'dial tcp: i/o timeout' }) + '\n'));
    await vi.advanceTimersByTimeAsync(45_000);
    expect(reports.at(-1).state).toBe('offline');
    const { updateReadiness } = await import('../src/renderer/update-readiness-state.js');
    const core = updateReadiness({
      update: { current: '2.1.36', latest: null, stage: 'idle', checkedAt: 1 },
      bridge: { running: true, paired: true, present: true, extensionVersion: '2.1.36' },
      status: { ...reports.at(-1), surfaces: [] }
    } as any).find(row => row.id === 'core')!;
    expect(core.reason).toContain('ChatGPT cannot use the plugin');
    expect(core.reason).not.toMatch(/\bconnector\b/i);
    expect(fixture.children).toHaveLength(1);
    await handle.stop();
  });

  it('claims one restart and waits for the old process tree before launching its replacement', async () => {
    vi.useFakeTimers();
    const reports: any[] = [];
    const handle = await startTunnel({
      localUrl: 'http://127.0.0.1:1234/secret',
      settings,
      apiKey: 'sk-tunnel-test',
      report: (report) => reports.push(report)
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(fixture.children).toHaveLength(1);
    fixture.termination.held = true;

    // No health URL is published, so the startup deadline retires this exact run. Killing it
    // emits exit too; that callback must lose the already-claimed compare-and-retire.
    await vi.advanceTimersByTimeAsync(61_000);
    const reconnects = reports.filter((report) => String(report.detail).includes('Reconnecting in'));
    expect(reconnects).toHaveLength(1);
    expect(reconnects[0].detail).toContain('did not become ready');

    // The two-second delay is shorter than this artificial stop. It must begin after the stop
    // barrier, not beside it.
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fixture.children).toHaveLength(1);

    fixture.termination.held = false;
    fixture.termination.release?.();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fixture.children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.children).toHaveLength(2);

    await handle.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fixture.children).toHaveLength(2);
  });

  /**
   * Terminating the client kills every request travelling through it.
   *
   * /readyz is asked once per pass, with a three-second timeout and no retry, and a single
   * `false` used to replace the process outright. A probe can miss without the client being
   * broken — mid-transfer, a briefly loaded machine, a slow downstream readiness check — and
   * every tool call in flight died with it. The model then waited for an answer that could no
   * longer arrive, which ChatGPT ends with "Message delivery timed out. Please try again."
   *
   * The same rule the offline caption already follows (see UNREACHABLE_CONFIRM_MS): one failed
   * poll is not a verdict. A genuinely dead client still gets replaced one pass later.
   */
  it('holds existing chats for each new client process, not for every connected report (#1220)', async () => {
    vi.useFakeTimers();
    resetRouteSettleForTests();
    let ready = true;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/readyz') return ready ? new Response('ok') : new Response('mcp probe failed', { status: 503 });
      if (url.pathname === '/metrics') return new Response('commands_poll_last_successful_timestamp_seconds 0\ncommands_poll_errors_total 0\n');
      if (url.pathname === '/api/status') return Response.json({ uptime_seconds: 50, channels: [] });
      return new Response('missing', { status: 404 });
    }));
    const handle = await startTunnel({ localUrl: 'http://127.0.0.1:1234/secret', settings, apiKey: 'test', report: () => undefined });
    try {
      expect(tunnelRouteSettling()).toBe(false);
      await vi.advanceTimersByTimeAsync(10);
      fixture.health.url = 'http://127.0.0.1:34567';
      await vi.advanceTimersByTimeAsync(1_000);
      expect(tunnelRouteSettling(), 'the first connect starts the takeover').toBe(true);
      await vi.advanceTimersByTimeAsync(ROUTE_SETTLE_MS);
      expect(tunnelRouteSettling(), 'later connected reports of the same process do not extend it').toBe(false);

      ready = false;
      await vi.advanceTimersByTimeAsync(36_000);
      expect(fixture.children).toHaveLength(2);
      ready = true;
      fixture.health.url = 'http://127.0.0.1:34568';
      await vi.advanceTimersByTimeAsync(5_000);
      expect(tunnelRouteSettling(), 'a replacement process is a new takeover').toBe(true);
    } finally {
      await handle.stop();
      resetRouteSettleForTests();
    }
  });

  it('replaces the client only after a readiness failure survives a second pass', async () => {
    vi.useFakeTimers();
    let ready = true;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/readyz') return ready ? new Response('ok') : new Response('mcp probe failed', { status: 503 });
      if (url.pathname === '/metrics') return new Response('commands_poll_last_successful_timestamp_seconds 1\ncommands_poll_errors_total 0\n');
      if (url.pathname === '/api/status') return Response.json({ uptime_seconds: 50, channels: [] });
      return new Response('missing', { status: 404 });
    }));
    const handle = await startTunnel({
      localUrl: 'http://127.0.0.1:1234/secret',
      settings,
      apiKey: 'sk-tunnel-test',
      report: () => undefined
    });
    await vi.advanceTimersByTimeAsync(10);
    fixture.health.url = 'http://127.0.0.1:34567';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fixture.children).toHaveLength(1);

    // One missed probe, then the client answers again: the run it was carrying is untouched.
    ready = false;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(fixture.children, 'a single missed probe must not replace the client').toHaveLength(1);
    expect(fixture.terminate).not.toHaveBeenCalled();
    ready = true;
    await vi.advanceTimersByTimeAsync(32_000);
    expect(fixture.children, 'a recovered client must not be replaced later either').toHaveLength(1);

    // Genuinely unready: it keeps failing, and the next pass replaces it.
    ready = false;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(fixture.children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fixture.children, 'a client that stays unready is still replaced').toHaveLength(2);

    await handle.stop();
  });

  // #2572: two of the three tunnels went unready after a network drop and then never wrote another
  // line. Every step of the replacement is a decision the supervisor makes, so each one is logged.
  describe('logs each decision of the supervisor (#2572)', () => {
    const unreadyFetch = (ready: () => boolean) => vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/readyz') return ready() ? new Response('ok') : new Response('mcp probe failed', { status: 503 });
      if (url.pathname === '/metrics') return new Response('commands_poll_last_successful_timestamp_seconds 1\ncommands_poll_errors_total 0\n');
      if (url.pathname === '/api/status') return Response.json({ uptime_seconds: 50, channels: [] });
      return new Response('missing', { status: 404 });
    }));

    const connectThenGoUnready = async (label: string, report: (r: any) => void = () => undefined) => {
      let ready = true;
      unreadyFetch(() => ready);
      const handle = await startTunnel({ localUrl: 'http://127.0.0.1:1234/secret', settings, apiKey: 'test', label, report });
      await vi.advanceTimersByTimeAsync(10);
      fixture.health.url = 'http://127.0.0.1:34567';
      await vi.advanceTimersByTimeAsync(1_000);
      ready = false;
      return handle;
    };

    it('says why a client is replaced, and when the replacement has started', async () => {
      vi.useFakeTimers();
      const logger = await import('../src/main/logger.js');
      const info = vi.spyOn(logger, 'logInfo');
      const handle = await connectThenGoUnready('plugins');
      try {
        await vi.advanceTimersByTimeAsync(36_000);
        expect(fixture.children).toHaveLength(2);
        const lines = info.mock.calls.map(call => String(call[0]));
        expect(lines).toContainEqual(expect.stringMatching(/^plugins tunnel: replacing the client \(mcp probe failed\); attempt 1, next start in 2s$/));
        expect(lines).toContainEqual(expect.stringMatching(/^plugins tunnel: replacement client started \(pid \d+\)$/));
      } finally {
        info.mockRestore();
        await handle.stop();
      }
    });

    it('says when the old client could not be stopped and no replacement is started', async () => {
      vi.useFakeTimers();
      const logger = await import('../src/main/logger.js');
      const warn = vi.spyOn(logger, 'logWarn');
      const handle = await connectThenGoUnready('core');
      try {
        fixture.termination.ignored = true;
        await vi.advanceTimersByTimeAsync(36_000 + 5_000);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(fixture.children, 'the unstopped client is never replaced by a second one').toHaveLength(1);
        expect(warn.mock.calls.map(call => String(call[0]))).toContainEqual(
          expect.stringMatching(/^core tunnel: the old client could not be confirmed stopped, so no replacement is started; Disconnect and reconnect to try again$/)
        );
      } finally {
        warn.mockRestore();
        await handle.stop();
      }
    });

    it('logs an error thrown while starting the replacement instead of dropping it', async () => {
      vi.useFakeTimers();
      const logger = await import('../src/main/logger.js');
      const error = vi.spyOn(logger, 'logError');
      const handle = await connectThenGoUnready('desktop');
      try {
        fixture.spawn.mockImplementationOnce(() => { throw new Error('spawn EPERM'); });
        await vi.advanceTimersByTimeAsync(36_000 + 5_000);
        expect(error.mock.calls.map(call => String(call[0]))).toContainEqual(
          expect.stringMatching(/^desktop tunnel: starting the replacement client threw \(spawn EPERM\); no further retries are scheduled for it$/)
        );
      } finally {
        error.mockRestore();
        await handle.stop();
      }
    });

    it('logs an error thrown by a readiness pass instead of dropping it', async () => {
      vi.useFakeTimers();
      const logger = await import('../src/main/logger.js');
      const error = vi.spyOn(logger, 'logError');
      const handle = await connectThenGoUnready('core', report => {
        if (String(report.detail).includes('Reconnecting in')) throw new Error('listener failed');
      });
      try {
        await vi.advanceTimersByTimeAsync(36_000 + 5_000);
        expect(error.mock.calls.map(call => String(call[0]))).toContainEqual(
          expect.stringMatching(/^core tunnel: the readiness check threw \(listener failed\); no further retries are scheduled for it$/)
        );
      } finally {
        error.mockRestore();
        await handle.stop();
      }
    });

    it('cuts a long failure detail at 200 characters in the replacement line', async () => {
      vi.useFakeTimers();
      const logger = await import('../src/main/logger.js');
      const info = vi.spyOn(logger, 'logInfo');
      const handle = await startTunnel({ localUrl: 'http://127.0.0.1:1234/secret', settings, apiKey: 'test', label: 'plugins', report: () => undefined });
      try {
        await vi.advanceTimersByTimeAsync(10);
        // No health URL is ever published, so the startup deadline replaces the client with the
        // client's own last error, which is kept up to 400 characters.
        fixture.children[0].stderr.emit('data', Buffer.from(`${JSON.stringify({ level: 'ERROR', msg: 'x'.repeat(380) })}\n`));
        await vi.advanceTimersByTimeAsync(61_000);
        const line = info.mock.calls.map(call => String(call[0])).find(text => text.startsWith('plugins tunnel: replacing the client'));
        expect(line, 'the replacement line is logged').toBeDefined();
        expect(line).toContain(`(ERROR ${'x'.repeat(200 - 'ERROR '.length)});`);
        expect(line).not.toContain('x'.repeat(200 - 'ERROR '.length + 1));
      } finally {
        info.mockRestore();
        await handle.stop();
      }
    });

    it('logs unknown when the replacement client has no pid', async () => {
      vi.useFakeTimers();
      const logger = await import('../src/main/logger.js');
      const info = vi.spyOn(logger, 'logInfo');
      const handle = await connectThenGoUnready('core');
      try {
        const real = fixture.spawn.getMockImplementation()!;
        fixture.spawn.mockImplementationOnce((...args: any[]) => {
          const child = (real as (...a: any[]) => any)(...args);
          child.pid = undefined;
          return child;
        });
        await vi.advanceTimersByTimeAsync(36_000 + 5_000);
        expect(fixture.children).toHaveLength(2);
        expect(info.mock.calls.map(call => String(call[0]))).toContain('core tunnel: replacement client started (pid unknown)');
      } finally {
        info.mockRestore();
        await handle.stop();
      }
    });

    it('does not log a replacement for the first launch', async () => {
      vi.useFakeTimers();
      const logger = await import('../src/main/logger.js');
      const info = vi.spyOn(logger, 'logInfo');
      const handle = await startTunnel({ localUrl: 'http://127.0.0.1:1234/secret', settings, apiKey: 'test', label: 'desktop', report: () => undefined });
      try {
        await vi.advanceTimersByTimeAsync(100);
        expect(fixture.children).toHaveLength(1);
        expect(info.mock.calls.map(call => String(call[0])).filter(text => /replac/.test(text))).toEqual([]);
      } finally {
        info.mockRestore();
        await handle.stop();
      }
    });
  });

  it('does not wait on a client that already died by signal before starting its replacement', async () => {
    vi.useFakeTimers();
    const reports: any[] = [];
    const handle = await startTunnel({
      localUrl: 'http://127.0.0.1:1234/secret',
      settings,
      apiKey: 'sk-tunnel-test',
      report: (report) => reports.push(report)
    });
    await vi.advanceTimersByTimeAsync(100);
    const first = fixture.children[0];

    // Killed by a signal: exitCode stays null and signalCode says why. There is nothing left
    // to stop, so the stop barrier must not be entered — with the old exitCode-only check it
    // was, and a held termination kept the replacement from ever being launched.
    first.signalCode = 'SIGKILL';
    fixture.termination.held = true;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(reports.some((report) => String(report.detail).includes('Reconnecting in'))).toBe(true);
    expect(fixture.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fixture.children).toHaveLength(2);

    fixture.termination.held = false;
    await handle.stop();
  });

  it.each(['unavailable', 'missing timestamp'])('starts a replacement with no inherited health and %s metrics', async missing => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const reports: any[] = [];
    let metricsAvailable = true;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/readyz') return new Response('ok');
      if (url.pathname === '/metrics') {
        if (!metricsAvailable) {
          if (missing === 'missing timestamp') return new Response('commands_poll_errors_total 0\n');
          throw new Error('metrics unavailable');
        }
        return new Response(
          `commands_poll_last_successful_timestamp_seconds ${Date.now() / 1000}\ncommands_poll_errors_total 0\n`
        );
      }
      if (url.pathname === '/api/status') {
        return Response.json({ uptime_seconds: 5, version: 'test', channels: [] });
      }
      return new Response('missing', { status: 404 });
    }));

    const handle = await startTunnel({
      localUrl: 'http://127.0.0.1:1234/secret',
      settings,
      apiKey: 'sk-tunnel-test',
      report: (report) => reports.push(report)
    });

    await vi.advanceTimersByTimeAsync(10);
    const first = fixture.children[0];
    fixture.health.url = 'http://127.0.0.1:34567';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reports.at(-1)).toMatchObject({ state: 'connected', handshakeAt: expect.any(Number) });
    expect(handle.healthBase?.()).toBe('http://127.0.0.1:34567');

    first.exitCode = 1;
    first.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fixture.children).toHaveLength(2);
    expect(handle.healthBase?.()).toBeNull();

    metricsAvailable = false;
    fixture.health.url = 'http://127.0.0.1:45678';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(handle.healthBase?.()).toBe('http://127.0.0.1:45678');
    expect(reports.at(-1)).toMatchObject({ state: 'connecting-tunnel', handshakeAt: null });
    expect(reports.at(-1).detail).toContain('metrics are temporarily unavailable');

    // Output arriving late from the exited process has no authority over the replacement.
    first.stderr.emit('data', Buffer.from(`${JSON.stringify({ level: 'WARN', msg: 'poll timed out' })}\n`));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(reports.some((report) => report.state === 'offline')).toBe(false);

    await handle.stop();
  });
});
