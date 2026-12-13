import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: {}, dialog: {}, shell: {} }));
vi.mock('../src/main/logger.js', async importOriginal => ({ ...(await importOriginal<typeof import('../src/main/logger.js')>()), logInfo: vi.fn() }));
vi.mock('../src/main/config.js', () => ({
  getConfig: () => ({
    connectorSuffix: 'Janes-MacBook',
    roots: [{ name: 'ClientWork', path: '/Users/jane/Clients/Acme Corp' }],
    tunnel: { kind: 'openai', profileName: 'Jane Personal', tunnelId: 'tun_8f3k2m9q', desktopTunnelId: '', binaryPath: '/Users/jane/bin/cloudflared' },
    ui: { theme: 'dark', language: 'de', browserOnly: false, autoContinue: true, chatBrowser: 'chrome' },
    multiAgent: { enabled: true, maxWorkers: 4, defaultReasoning: 'high' },
    compaction: { autoTokens: 400000, handoffPrompt: 'Summarize my private project notes' },
    goal: { provider: { baseUrl: 'https://llm.jane-home.net/v1' } }
  })
}));

const { renderDiagnosticsReport, reportableSettings, windowPageFacts } = await import('../src/main/diagnostics-report.js');
const { logInfo } = await import('../src/main/logger.js');

const personal = ['jane', 'Clients', 'Acme', 'ClientWork', 'Jane Personal', 'tun_8f3k2m9q', 'cloudflared', 'private project notes',
  'jane-home', 'Rebuild budget model', 'Audit the Q3 invoices', 'jane.doe@example.com', 'invoices.xlsx', 'Steuer', 'Janes-MacBook', 'MacBook'];

const sources = {
  app: { version: '2.1.27', electron: '44.3.0', chrome: '146.0', platform: 'darwin', arch: 'arm64', osRelease: '27.0.0', locale: 'de-DE' },
  home: '/Users/jane',
  bridge: { running: true, port: 8765, paired: true, present: true, lastSeenAt: 1, extensionVersion: '2.1.27' },
  extension: null,
  selfTest: { summary: 'All checks passed', checks: [{ name: 'Local MCP server', status: 'pass', detail: 'answered in 12 ms' }] },
  commands: [{ command: 'c1', what: 'worker:run-1:worker-2', lastError: null }],
  workers: [{ worker: 'worker-2', role: 'worker', state: 'invited', model: 'gpt-5-5', reasoningEffort: 'high', conversationId: null }],
  sessions: [{ title: 'Rebuild budget model', lastToolActivity: { title: 'Steuer 2025' }, endedAt: null, toolCalls: 3 }],
  projects: [{ name: 'ClientWork', path: '/Users/jane/Clients/Acme Corp' }],
  workerTexts: ['Audit the Q3 invoices'],
  log: [
    '2026-10-04T06:48:22.158Z  info   multi-agent: created 1 worker(s) in run 6c578026-18d5-4efe-8c88-c63da86e6b3c',
    "2026-10-04T06:48:23.000Z  warn   tool read rejected in 3 ms: ENOENT, open '/Users/jane/Clients/Acme Corp/invoices.xlsx'",
    '2026-10-04T06:48:24.000Z  info   approved folder /ClientWork',
    '2026-10-04T06:48:24.500Z  info   plugin refresh: Chat On Steroids Core (Janes-MacBook) is current',
    '2026-10-04T06:48:25.000Z  info   worker-2 task: Audit the Q3 invoices for jane.doe@example.com',
    '2026-10-04T06:49:53.818Z  warn   bridge: gave up on worker:6c578026-18d5-4efe-8c88-c63da86e6b3c:worker-2 — the chat this app opened did not report back in time'
  ].join('\n'),
  now: Date.UTC(2026, 9, 4, 7, 0)
};

describe('the diagnostics report', () => {
  it('contains no personal detail from any source', () => {
    const report = renderDiagnosticsReport(sources);
    for (const value of personal) expect(report.toLowerCase(), value).not.toContain(value.toLowerCase());
  });

  it('keeps what explains the failure', () => {
    const report = renderDiagnosticsReport(sources);
    expect(report).toContain('Version: 2.1.27');
    expect(report).toContain('darwin 27.0.0 (arm64)');
    expect(report).toContain('"extensionVersion": "2.1.27"');
    expect(report).toContain('Local MCP server: pass');
    expect(report).toContain('worker:run-1:worker-2');
    expect(report).toContain('gave up on worker:6c578026-18d5-4efe-8c88-c63da86e6b3c:worker-2 — the chat this app opened did not report back in time');
    expect(report).toContain('ui.theme: dark');
    expect(report).toContain('multiAgent.maxWorkers: 4');
    expect(report).toContain('compaction.autoTokens: 400000');
    expect(report).toContain('1 chat(s), 0 ended, 1 project(s)');
  });

  // 2026-10-15, user: more of what a first answer needs, still nothing personal.
  it('adds install, system, crash, error, tool and chat facts, with error samples scrubbed like the log', () => {
    const report = renderDiagnosticsReport({ ...sources, facts: {
      install: ['Installed as: macOS app in /Applications (packaged)'],
      system: ['Memory: 16.0 GB total, 3.5 GB free'],
      crashes: ['Crash reports in the last 30 days: 0'],
      errors: ["3× warn 10:00–10:05 UTC: tool read rejected: ENOENT, open '/Users/jane/Clients/Acme Corp/invoices.xlsx'"],
      tools: ['read: 3 call(s), 1 error(s), 0 timeout(s), median 20 ms'],
      chats: ['#1 main chat: active 5 min ago, 12 tool call(s), 0 failed command(s), 0 refused, inputs: none']
    } });
    for (const heading of ['## Install and updates', '## System', '## Crashes and restarts', '## Most frequent warnings and errors since start',
      '## Tool calls (last 24 hours)', '## Active chats']) expect(report).toContain(heading);
    expect(report).toContain('read: 3 call(s), 1 error(s)');
    expect(report).toContain('3× warn 10:00–10:05 UTC: tool read rejected: ENOENT');
    for (const value of personal) expect(report.toLowerCase(), value).not.toContain(value.toLowerCase());
  });

  it('says how long this start took, beside the earlier starts, after the crashes', () => {
    const report = renderDiagnosticsReport({ ...sources, facts: {
      install: [], system: [], crashes: ['Crash reports in the last 30 days: 0'], errors: [], tools: [], chats: [],
      startup: ['This start: usable after 2.41 s (Electron ready 0.31 s, app window ready 2.41 s)',
        'Earlier starts (9): usable after 1.60 s typically, 1.20 s at the fastest, 2.00 s at the slowest']
    } });
    expect(report).toContain('## Startup\n\nThis start: usable after 2.41 s (Electron ready 0.31 s, app window ready 2.41 s)\nEarlier starts (9)');
    expect(report.indexOf('## Startup')).toBeGreaterThan(report.indexOf('## Crashes and restarts'));
  });

  it('says which browser runs ChatGPT, its tabs by state and which page controls were found', () => {
    const report = renderDiagnosticsReport({ ...sources, extension: { status: {}, environment: {
      browser: { name: 'Google Chrome', version: '154.0.7400.12' },
      tabs: { open: 5, discarded: 1, frozen: 1, loading: 0, grouped: 2, inBackgroundWindow: 0 },
      page: { composer: true, sendArea: true, modelMenu: false, plusMenu: true, renameControl: false, language: 'de-DE' } } } });
    expect(report).toContain('## Browser and ChatGPT page');
    expect(report).toContain('Browser: Google Chrome 154.0.7400.12');
    expect(report).toContain('ChatGPT tabs: 5 open, 1 discarded, 1 frozen, 0 loading, 2 in a tab group, 0 in the app\'s background window');
    expect(report).toContain('Page checks (most recently used ChatGPT tab): composer found, send area found, model menu NOT found, + menu found, page language de-DE');
    expect(report).toContain('Native rename: chat row and options NOT found. Menu item and editor are checked during an opted-in rename.');
    const none = renderDiagnosticsReport({ ...sources, extension: { status: {}, environment: { browser: { name: 'Firefox', version: '144.0' },
      tabs: { open: 0, discarded: 0, frozen: 0, loading: 0, grouped: 0, inBackgroundWindow: 0 }, page: null } } });
    expect(none).toContain('Page checks: no awake ChatGPT tab answered');
  });

  // The model picker's shape (#2241, #2287): one closed word from the extension, said plainly in the report.
  it('says what the extension saw of the model picker, and never more than one closed word', () => {
    const line = (modelPicker?: string) => renderDiagnosticsReport({ ...sources, extension: { status: {}, environment: {
      browser: { name: 'Google Chrome', version: '154.0.7400.12' },
      tabs: { open: 1, discarded: 0, frozen: 0, loading: 0, grouped: 0, inBackgroundWindow: 0 },
      page: { composer: true, sendArea: true, modelMenu: true, plusMenu: true, language: 'en', ...(modelPicker ? { modelPicker } : {}) } } } })
      .split('\n').find(row => row.startsWith('Model picker:'));
    expect(line()).toBe('Model picker: not checked');
    expect(line('ok')).toBe('Model picker: readable');
    expect(line('not-shown')).toMatch(/^Model picker: not shown \(/);
    expect(line('hydrating')).toMatch(/^Model picker: not readable yet .*not confirmed\)$/);
    expect(line('drift:no-owner')).toBe("Model picker: unreadable twice, 5 seconds apart (no-owner): ChatGPT's picker may look different from what this version understands");
    expect(line('anything else')).toBe('Model picker: unknown');
  });

  it('says which language the extension stored and applied, and why not (2026-10-30)', () => {
    const report = renderDiagnosticsReport({ ...sources, extension: { status: {}, language: { applied: null, stored: null, error: 'storage read did not answer within 5 s' } } });
    expect(report).toContain("Extension language: stored none (uses the browser's), applied by this worker not yet, last attempt: storage read did not answer within 5 s");
    const fine = renderDiagnosticsReport({ ...sources, extension: { status: {}, language: { applied: 'en', stored: 'en', error: null } } });
    expect(fine).toContain('Extension language: stored en, applied by this worker en');
  });

  it('scrubs Windows paths inside JSON sections, where backslashes are doubled', () => {
    const report = renderDiagnosticsReport({ ...sources, home: 'C:\\Users\\Jane',
      commands: [{ command: 'c2', what: 'worker:run-1:worker-3', lastError: 'spawn C:\\Users\\Jane\\bin\\codex.exe ENOENT' }],
      extension: { status: { pairError: { error: 'x', message: 'cannot read D:\\Kunden\\Acme GmbH\\vertrag.pdf' } } } });
    for (const leaked of ['Jane', 'codex.exe', 'Kunden', 'Acme', 'vertrag']) expect(report, leaked).not.toContain(leaked);
    expect(report).toContain('worker:run-1:worker-3');
  });

  it('reports settings as on/off values, numbers and option names only', () => {
    const lines = reportableSettings({ ui: { theme: 'dark', followOutput: true }, roots: [{ path: '/x' }], tunnel: { tunnelId: 't' },
      compaction: { handoffPrompt: 'secret words' }, custom: { note: 'two words' }, connectorSuffix: 'Janes-MacBook' });
    expect(lines).toEqual(['ui.theme: dark', 'ui.followOutput: true']);
  });

  // #1312: "7 GB with only 3 workers" could not be answered from the report: it did not say what
  // the memory was in. Numbers only, so nothing personal can be in it.
  it('says where the memory is: ChatGPT pages, the app window, and the rest', () => {
    const report = renderDiagnosticsReport({ ...sources, memory: [
      { kind: 'main', megabytes: 131.5 }, { kind: 'window', megabytes: 1841.8 }, { kind: 'gpu', megabytes: 164.2 },
      { kind: 'chatgpt', megabytes: 443.5 }, { kind: 'chatgpt', megabytes: 979.8 }, { kind: 'chatgpt', megabytes: 627.4 },
      { kind: 'page', megabytes: 94 }, { kind: 'other', megabytes: 26.2 }, { kind: 'other', megabytes: 23.6 }
    ] });
    const memory = report.slice(report.indexOf('## Memory'), report.indexOf('## Chats'));
    expect(memory).toContain('Total: 4332 MB in 9 processes');
    // Largest first, so one runaway page stands out.
    expect(memory).toContain('ChatGPT pages in the built-in browser (3): 2051 MB — 980, 627, 444');
    expect(memory).toContain('App window: 1842 MB');
    expect(memory).toContain('Main process: 132 MB');
    expect(memory).toContain('Graphics: 164 MB');
    expect(memory).toContain('Other pages (1): 94 MB');
    expect(memory).toContain('Helpers (2): 50 MB');
  });

  it('leaves the memory section out when the system reports nothing', () => {
    expect(renderDiagnosticsReport(sources)).not.toContain('## Memory');
    expect(renderDiagnosticsReport({ ...sources, memory: [] })).not.toContain('## Memory');
  });
  // #2303: a window that holds 10 GiB after days could not be told apart from a busy loop or a
  // retained page, because the report named only the size of the process. Numbers only again.
  it('names what the app window page holds and how long it has been busy', () => {
    const report = renderDiagnosticsReport({ ...sources,
      memory: [{ kind: 'window', megabytes: 10436, cpuSeconds: 27.7 * 3600 }, { kind: 'main', megabytes: 519 }],
      windowPage: { heapUsedMB: 312.4, heapTotalMB: 480, heapLimitMB: 4096, domNodes: 8421, openHours: 98.24 } });
    const memory = report.slice(report.indexOf('## Memory'), report.indexOf('## Chats'));
    expect(memory).toContain('App window: 10436 MB, 27.7 h of CPU time');
    expect(memory).toContain('App window page: JavaScript heap 312 MB used of 480 MB (limit 4096 MB), 8421 page elements, open for 98.2 h');
    expect(memory).toContain('Main process: 519 MB');
    expect(memory).not.toContain('Main process: 519 MB,');
  });
  it('still reports the window process alone when the page cannot be asked', () => {
    const memory = renderDiagnosticsReport({ ...sources, memory: [{ kind: 'window', megabytes: 900 }] });
    expect(memory).toContain('App window: 900 MB\n');
    expect(memory).not.toContain('App window page');
    expect(memory).not.toContain('CPU time');
  });
});
describe('windowPageFacts', () => {
  const windowAnswering = (answer: () => Promise<unknown>) => ({ isDestroyed: () => false, webContents: { executeJavaScript: vi.fn(answer) } }) as never;
  it('reads numbers from the window page and nothing else', async () => {
    const window = windowAnswering(async () => ({ heapUsed: 327_680_000, heapTotal: 503_316_480, heapLimit: 4_294_967_296, domNodes: 8421, openMs: 353_664_000,
      title: 'Jane private chat', text: 'secret words' }));
    const facts = await windowPageFacts(window);
    expect(facts).toEqual({ heapUsedMB: 312.5, heapTotalMB: 480, heapLimitMB: 4096, domNodes: 8421, openHours: 98.24 });
    expect(JSON.stringify(facts)).not.toMatch(/Jane|secret/);
    // A fixed script of numbers: no page text, title, address or storage is read.
    const script = (window as { webContents: { executeJavaScript: { mock: { calls: string[][] } } } }).webContents.executeJavaScript.mock.calls[0]![0]!;
    expect(script).not.toMatch(/textContent|innerText|innerHTML|title|location|localStorage|cookie|getSelection/);
  });
  it('gives nothing when the page does not answer, answers oddly, or the window is gone', async () => {
    expect(await windowPageFacts(null)).toBeUndefined();
    expect(await windowPageFacts({ isDestroyed: () => true } as never)).toBeUndefined();
    expect(await windowPageFacts(windowAnswering(async () => { throw new Error('page crashed'); }))).toBeUndefined();
    expect(await windowPageFacts(windowAnswering(async () => 'text'))).toBeUndefined();
    expect(await windowPageFacts(windowAnswering(async () => ({ heapUsed: -1, heapTotal: Number.NaN, heapLimit: '1', domNodes: Infinity, openMs: null })))).toBeUndefined();
    vi.useFakeTimers();
    try {
      const slow = windowPageFacts(windowAnswering(() => new Promise(() => undefined)));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await slow).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
  it('writes one fixed-reason log line for each way the page numbers are left out, and never page data', async () => {
    const reasons = async (window: Parameters<typeof windowPageFacts>[0]) => {
      vi.mocked(logInfo).mockClear();
      await windowPageFacts(window);
      return vi.mocked(logInfo).mock.calls.map(call => String(call[0]));
    };
    expect(await reasons(null)).toEqual(['diagnostics: app window page numbers left out (no window)']);
    expect(await reasons(windowAnswering(async () => { throw new Error('Jane private chat crashed'); })))
      .toEqual(['diagnostics: app window page numbers left out (the page could not be asked)']);
    expect(await reasons(windowAnswering(async () => 'secret words'))).toEqual(['diagnostics: app window page numbers left out (the page gave no numbers)']);
    vi.useFakeTimers();
    try {
      vi.mocked(logInfo).mockClear();
      const slow = windowPageFacts(windowAnswering(() => new Promise(() => undefined)));
      await vi.advanceTimersByTimeAsync(5_000);
      await slow;
      expect(vi.mocked(logInfo).mock.calls.map(call => String(call[0]))).toEqual(['diagnostics: app window page numbers left out (the page did not answer in 3 s)']);
    } finally { vi.useRealTimers(); }
    expect(await reasons(windowAnswering(async () => ({ heapUsed: null, domNodes: 5, openMs: 1 })))).toEqual([]);
  });
  it('leaves out a heap the page does not report, and keeps the elements and age', async () => {
    const facts = await windowPageFacts(windowAnswering(async () => ({ heapUsed: null, heapTotal: null, heapLimit: null, domNodes: 120, openMs: 3_600_000 })));
    expect(facts).toEqual({ domNodes: 120, openHours: 1 });
  });
});
