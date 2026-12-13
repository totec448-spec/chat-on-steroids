/**
 * One file that explains a problem: versions, settings, connection, pending work and the log,
 * with personal details removed (see `report-scrub.ts`). People attach it to an issue instead of
 * pasting log excerpts over several rounds (#882), so it has to be complete for us and safe for
 * them. It is plain text, so anyone can read exactly what they share before sharing it.
 *
 * What it never contains: message or task text, chat titles, folder and file names, account or
 * tunnel identity, keys, prompts or private hosts. Settings are reduced to on/off values,
 * numbers and short option names; everything that names something is left out.
 */

import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { app, dialog, screen, shell, webContents, type BrowserWindow } from 'electron';
import { chatLines, crashLines, errorSummaryLines, installKind, installLines, systemLines, toolCallLines, type ChatFactsSession } from './diagnostics-facts.js';
import type { CompanionDiagnostics, CompanionEnvironment, UpdateStatus } from '../shared/types.js';
import { getConfig } from './config.js';
import { goalSwitchFor } from './goal.js';
import { flushLogFile, logFilePath, logInfo } from './logger.js';
import { dialogLabel, mainText } from './main-texts.js';
import { scrubText, type ScrubContext } from './report-scrub.js';
import { startupLines } from './startup-timing.js';

/** Enough log for a long run, small enough to attach anywhere. */
export const REPORT_LOG_BYTES = 3 * 1024 * 1024;

export interface DiagnosticsReportSources {
  app: { version: string; electron: string; chrome: string; platform: string; arch: string; osRelease: string; locale: string };
  home: string;
  extension: unknown;
  bridge: unknown;
  selfTest: { summary: string; checks: Array<{ name: string; status: string; detail: string }> } | null;
  commands: Array<Record<string, unknown>>;
  workers: Array<Record<string, unknown>>;
  sessions: Array<{ title?: string; lastToolActivity?: { title?: string } | null; endedAt: number | null; toolCalls: number }>;
  projects: Array<{ name: string; path: string }>;
  /** Free text the user or ChatGPT wrote that the log may quote: tasks, labels, results. */
  workerTexts: string[];
  log: string;
  /** Every process of the app with what it is for; numbers only. */
  memory?: ProcessMemory[];
  /** What the app window's page holds, as numbers; absent when the page could not be asked (#2303). */
  windowPage?: WindowPageStats;
  /** Lines from `diagnostics-facts.ts`: numbers, states and option names; error samples are scrubbed here. */
  facts?: { install: string[]; system: string[]; crashes: string[]; errors: string[]; tools: string[]; chats: string[]; startup?: string[] };
  now: number;
}

export interface ProcessMemory { kind: 'main' | 'window' | 'chatgpt' | 'page' | 'gpu' | 'other'; megabytes: number; cpuSeconds?: number }
/** The app window page's own numbers: JavaScript heap, page elements and how long the page has been open. */
export interface WindowPageStats { heapUsedMB?: number; heapTotalMB?: number; heapLimitMB?: number; domNodes?: number; openHours?: number }

/** Settings keys that name, address or unlock something. Never reported, whatever their value. */
const PRIVATE_SETTING = /(tunnel|profile|path|root|folder|prompt|url|key|token|secret|name|email|instruction|objective|allowlist|rules|binary|suffix|^id$|Id$)/i;

/** On/off values, numbers and short option names only; lists by length. */
export function reportableSettings(value: unknown, prefix = ''): string[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return [`${prefix}: ${value.length} item(s)`];
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
      // A number or an on/off value names nothing ("autoTokens: 400000"); text and whole groups under
      // a private-sounding key are left out.
      PRIVATE_SETTING.test(key) && typeof child !== 'number' && typeof child !== 'boolean'
        ? [] : reportableSettings(child, prefix ? `${prefix}.${key}` : key));
  }
  if (typeof value === 'boolean' || typeof value === 'number') return [`${prefix}: ${value}`];
  if (typeof value === 'string' && /^[A-Za-z0-9._:-]{1,40}$/.test(value)) return [`${prefix}: ${value}`];
  return [];
}

function section(title: string, lines: string[]): string {
  return `\n## ${title}\n\n${lines.length ? lines.join('\n') : '(none)'}\n`;
}

function json(value: unknown): string[] {
  return value === null || value === undefined ? [] : JSON.stringify(value, null, 2).split('\n');
}

/**
 * Where the app's memory is. A ChatGPT page in the built-in browser is a whole chatgpt.com tab
 * inside the app, so "the app uses 7 GB" is usually those pages (#1312); the sizes are listed
 * largest first so one runaway page stands out.
 */
function memoryLines(processes: ProcessMemory[], page?: WindowPageStats): string[] {
  const of = (kind: ProcessMemory['kind']) => processes.filter(process => process.kind === kind).map(process => process.megabytes).sort((a, b) => b - a);
  const sum = (sizes: number[]) => Math.round(sizes.reduce((total, size) => total + size, 0));
  const line = (label: string, sizes: number[], count = false) => sizes.length ? [`${label}${count ? ` (${sizes.length})` : ''}: ${sum(sizes)} MB`] : [];
  const pages = of('chatgpt');
  return [
    `Total: ${sum(processes.map(process => process.megabytes))} MB in ${processes.length} processes`,
    ...(pages.length ? [`ChatGPT pages in the built-in browser (${pages.length}): ${sum(pages)} MB — ${pages.map(size => Math.round(size)).join(', ')}`] : []),
    ...windowLines(processes, page),
    ...line('Main process', of('main')),
    ...line('Graphics', of('gpu')),
    ...line('Other pages', of('page'), true),
    ...line('Helpers', of('other'), true)
  ];
}

/** The window process with its CPU time, then what its page holds: a leak and a busy loop look different here (#2303). */
function windowLines(processes: ProcessMemory[], page?: WindowPageStats): string[] {
  const windows = processes.filter(process => process.kind === 'window');
  if (!windows.length) return [];
  const cpu = windows.reduce((total, process) => total + (process.cpuSeconds ?? 0), 0);
  const heap = page?.heapUsedMB === undefined ? '' : `JavaScript heap ${Math.round(page.heapUsedMB)} MB used` +
    (page.heapTotalMB === undefined ? '' : ` of ${Math.round(page.heapTotalMB)} MB`) +
    (page.heapLimitMB === undefined ? '' : ` (limit ${Math.round(page.heapLimitMB)} MB)`);
  const parts = [heap, page?.domNodes === undefined ? '' : `${page.domNodes} page elements`,
    page?.openHours === undefined ? '' : `open for ${page.openHours.toFixed(1)} h`].filter(Boolean);
  return [
    `App window: ${Math.round(windows.reduce((total, process) => total + process.megabytes, 0))} MB` + (cpu > 0 ? `, ${(cpu / 3600).toFixed(1)} h of CPU time` : ''),
    ...(parts.length ? [`App window page: ${parts.join(', ')}`] : [])
  ];
}
/** The app's processes as the system reports them, each named by what runs in it. */
export function memoryFacts(window: BrowserWindow | null): ProcessMemory[] {
  try {
    const appWindow = window && !window.isDestroyed() ? window.webContents.getOSProcessId() : null;
    const chatgpt = new Set<number>();
    for (const contents of webContents.getAllWebContents()) {
      let host = '';
      try { host = new URL(contents.getURL()).hostname; } catch { /* a page without an address */ }
      if (host === 'chatgpt.com' || host.endsWith('.chatgpt.com') || host === 'chat.openai.com') chatgpt.add(contents.getOSProcessId());
    }
    return app.getAppMetrics().map(metric => ({
      kind: metric.type === 'Browser' ? 'main' as const : metric.type === 'GPU' ? 'gpu' as const
        : metric.type !== 'Tab' ? 'other' as const : metric.pid === appWindow ? 'window' as const : chatgpt.has(metric.pid) ? 'chatgpt' as const : 'page' as const,
      megabytes: metric.memory.workingSetSize / 1024,
      ...(Number.isFinite(metric.cpu?.cumulativeCPUUsage) ? { cpuSeconds: metric.cpu.cumulativeCPUUsage } : {})
    }));
  } catch { return []; }
}

/**
 * A fixed script that returns numbers only: the page's heap, how many elements it holds and how long
 * it has been open. It reads no text, title, address or storage, so nothing from a chat can be in it.
 */
const WINDOW_PAGE_SCRIPT = `(() => { const m = performance.memory; return { heapUsed: m ? m.usedJSHeapSize : null,
  heapTotal: m ? m.totalJSHeapSize : null, heapLimit: m ? m.jsHeapSizeLimit : null,
  domNodes: document.getElementsByTagName('*').length, openMs: Math.round(performance.now()) }; })()`;
/** What the app window's page holds; undefined when it cannot be asked within a few seconds (#2303). */
export async function windowPageFacts(window: BrowserWindow | null): Promise<WindowPageStats | undefined> {
  // One fixed reason per way the numbers are left out; never the page's answer or an error's text.
  const leftOut = (reason: string): undefined => { logInfo(`diagnostics: app window page numbers left out (${reason})`); return undefined; };
  if (!window || window.isDestroyed()) return leftOut('no window');
  const timedOut = Symbol('timeout');
  let timer: NodeJS.Timeout | undefined;
  try {
    const answer: unknown = await Promise.race([
      window.webContents.executeJavaScript(WINDOW_PAGE_SCRIPT),
      new Promise<typeof timedOut>(resolve => { timer = setTimeout(() => resolve(timedOut), 3_000); timer.unref?.(); })
    ]);
    if (answer === timedOut) return leftOut('the page did not answer in 3 s');
    if (!answer || typeof answer !== 'object') return leftOut('the page gave no numbers');
    const raw = answer as Record<string, unknown>;
    const count = (value: unknown, unit: number, places: number): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round((value / unit) * places) / places : undefined;
    const facts: WindowPageStats = {
      heapUsedMB: count(raw.heapUsed, 1048576, 10), heapTotalMB: count(raw.heapTotal, 1048576, 10), heapLimitMB: count(raw.heapLimit, 1048576, 10),
      domNodes: count(raw.domNodes, 1, 1), openHours: count(raw.openMs, 3_600_000, 100)
    };
    const known = Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined)) as WindowPageStats;
    return Object.keys(known).length ? known : leftOut('the page gave no numbers');
  } catch { return leftOut('the page could not be asked'); } finally { if (timer) clearTimeout(timer); }
}
/** The app's own folder (the .app bundle on macOS): what a silent update has to write. */
function appFolder(): string {
  const exe = process.execPath;
  const bundle = /^(.*?\.app)\/Contents\/MacOS\//.exec(exe)?.[1];
  return bundle ? path.dirname(bundle) : path.dirname(exe);
}

/** Whether macOS still holds the download quarantine on the app; null elsewhere or unknown. */
function quarantined(): Promise<boolean | null> {
  const bundle = /^(.*?\.app)\/Contents\/MacOS\//.exec(process.execPath)?.[1];
  if (process.platform !== 'darwin' || !bundle) return Promise.resolve(null);
  return new Promise(resolve => execFile('/usr/bin/xattr', ['-p', 'com.apple.quarantine', bundle], { timeout: 3000 },
    (error, stdout) => resolve(error ? ((error as { code?: unknown }).code === 1 ? false : null) : stdout.trim().length > 0)));
}

/** Everything `diagnostics-facts.ts` describes, gathered now. */
export async function collectReportFacts(sources: { update: UpdateStatus; sessions: ChatFactsSession[]; inputs: Array<{ sessionId: string | null; state: string }>; now: number }):
  Promise<NonNullable<DiagnosticsReportSources['facts']>> {
  const writable = await fs.access(appFolder(), fsConstants.W_OK).then(() => true, () => false);
  const disk = await fs.statfs(app.getPath('userData')).then(info => info.bavail * info.bsize, () => null);
  let scaleFactors: number[] = [];
  try { scaleFactors = screen.getAllDisplays().map(display => display.scaleFactor); } catch { /* No screen before ready. */ }
  let crashDir: string | null = null;
  try { crashDir = app.getPath('crashDumps'); } catch { /* Not available on this platform. */ }
  return {
    install: installLines({ kind: installKind(process.platform, process.execPath, process.env), packaged: app.isPackaged,
      folderWritable: writable, quarantined: await quarantined(), update: sources.update, now: sources.now }),
    system: systemLines({ totalBytes: os.totalmem(), freeBytes: os.freemem(), cpuModel: os.cpus()[0]?.model ?? '', cpuCount: os.cpus().length,
      diskFreeBytes: disk, uptimeSeconds: process.uptime(), scaleFactors }),
    crashes: await crashLines(crashDir, sources.now),
    errors: errorSummaryLines(),
    tools: toolCallLines(sources.now),
    // Finished inputs say nothing about a stuck chat; only waiting and moving ones are counted.
    chats: chatLines(sources.sessions, sources.inputs.filter(input => !['sent', 'failed', 'cancelled'].includes(input.state)), sources.now, session => {
      const conversationId = session.conversationId;
      if (!conversationId) return null;
      const mode = goalSwitchFor(conversationId);
      return `${mode.enabled ? mode.mode : 'Normal'} (${mode.own ? 'this chat' : 'app setting'})`;
    }),
    startup: startupLines()
  };
}

/** The companion's browser and ChatGPT page facts as sentences; empty for an older extension. */
function environmentLines(extension: unknown): string[] {
  const environment = (extension && typeof extension === 'object' ? (extension as { environment?: CompanionEnvironment | null }).environment : null) ?? null;
  const language = (extension && typeof extension === 'object' ? (extension as { language?: CompanionDiagnostics['language'] }).language : null) ?? null;
  const languageLine = language
    ? [`Extension language: stored ${language.stored ?? 'none (uses the browser\'s)'}, applied by this worker ${language.applied ?? 'not yet'}` +
      `${language.error ? `, last attempt: ${language.error}` : ''}`]
    : [];
  if (!environment) return languageLine;
  const { browser, tabs, page } = environment;
  const found = (value: boolean) => value ? 'found' : 'NOT found';
  return [
    ...languageLine,
    `Browser: ${browser.name}${browser.version ? ` ${browser.version}` : ''}`,
    `ChatGPT tabs: ${tabs.open} open, ${tabs.discarded} discarded, ${tabs.frozen} frozen, ${tabs.loading} loading, ${tabs.grouped} in a tab group, ${tabs.inBackgroundWindow} in the app's background window`,
    page
      ? `Page checks (most recently used ChatGPT tab): composer ${found(page.composer)}, send area ${found(page.sendArea)}, model menu ${found(page.modelMenu)}, + menu ${found(page.plusMenu)}, page language ${page.language ?? 'unknown'}` +
        `\nModel picker: ${modelPickerLine(page.modelPicker)}` +
        `\nNative rename: chat row and options ${typeof page.renameControl === 'boolean' ? found(page.renameControl) : 'not checked'}. Menu item and editor are checked during an opted-in rename.`
      : 'Page checks: no awake ChatGPT tab answered'
  ];
}

/** The picker's shape as the extension read it (closed words only), for the report. */
function modelPickerLine(shape: string | undefined): string {
  if (!shape) return 'not checked';
  if (shape === 'ok') return 'readable';
  if (shape === 'not-shown') return 'not shown (no picker on this page: Free account, Work surface or no composer)';
  if (shape === 'hydrating') return 'not readable yet (the page may still be loading; one read, not confirmed)';
  if (shape.startsWith('drift:')) return `unreadable twice, 5 seconds apart (${shape.slice(6)}): ChatGPT's picker may look different from what this version understands`;
  return 'unknown';
}

export function renderDiagnosticsReport(sources: DiagnosticsReportSources): string {
  const context: ScrubContext = {
    home: sources.home,
    known: [
      ...sources.projects.flatMap(project => [project.path, project.name]),
      ...sources.sessions.flatMap(session => [session.title ?? '', session.lastToolActivity?.title ?? '']),
      ...sources.workerTexts,
      ...configKnownValues()
    ]
  };
  const scrub = (text: string) => scrubText(text, context);
  // Scrub each text value before it is serialized: in JSON a Windows path has doubled backslashes
  // ("C:\\Users\\Jane\\…"), which the path patterns do not see as a path.
  const scrubValue = (value: unknown): unknown => typeof value === 'string' ? scrub(value)
    : Array.isArray(value) ? value.map(scrubValue)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubValue(item)]))
        : value;
  const ended = sources.sessions.filter(session => session.endedAt !== null).length;
  const header = [
    '# Chat On Steroids diagnostics report',
    '',
    `Created ${new Date(sources.now).toISOString()}.`,
    'This file is meant for a bug report. It contains versions, settings (on/off values, numbers and option names),',
    'the connection state, memory use per kind of process and what the app window page holds, pending work (step names and times) and the app log.',
    'Personal details are replaced: your user name, folder and file names, chat titles, tasks, email addresses,',
    'keys and private addresses become tags like <p:1a2b>. Please read it before you share it.'
  ];
  const body = [
    section('App', [
      `Version: ${sources.app.version}`,
      `System: ${sources.app.platform} ${sources.app.osRelease} (${sources.app.arch}), locale ${sources.app.locale}`,
      `Electron ${sources.app.electron}, Chrome ${sources.app.chrome}`
    ]),
    ...(sources.facts ? [
      section('Install and updates', sources.facts.install.map(scrub)),
      section('System', sources.facts.system.map(scrub)),
      section('Crashes and restarts', sources.facts.crashes),
      ...(sources.facts.startup?.length ? [section('Startup', sources.facts.startup)] : [])
    ] : []),
    ...(environmentLines(sources.extension).length ? [section('Browser and ChatGPT page', environmentLines(sources.extension))] : []),
    section('Browser connection', [...json(scrubValue(sources.bridge)), ...json(scrubValue(sources.extension))]),
    section('Connection self-test', sources.selfTest
      ? [sources.selfTest.summary, ...sources.selfTest.checks.map(check => `- ${check.name}: ${check.status} — ${check.detail}`)].map(scrub)
      : ['(not available)']),
    section('Settings', reportableSettings(getConfig())),
    ...(sources.memory?.length ? [section('Memory', memoryLines(sources.memory, sources.windowPage))] : []),
    section('Chats', [`${sources.sessions.length} chat(s), ${ended} ended, ${sources.projects.length} project(s)`]),
    ...(sources.facts ? [
      section('Active chats', sources.facts.chats.map(scrub)),
      section('Tool calls (last 24 hours)', sources.facts.tools),
      section('Most frequent warnings and errors since start', sources.facts.errors.map(scrub))
    ] : []),
    section('Pending work', [...sources.commands, ...sources.workers].map(row => JSON.stringify(scrubValue(row)))),
    section('Log (most recent last)', [scrub(sources.log)])
  ];
  return [...header, ...body].join('\n');
}

/** Values from the settings that the log may quote and that identify the user. */
function configKnownValues(): string[] {
  const config = getConfig() as unknown as Record<string, any>;
  const roots: Array<{ name?: string; path?: string; remote?: { host?: string; path?: string } }> = Array.isArray(config.roots) ? config.roots : [];
  const tunnel = config.tunnel ?? {};
  const profiles: Array<{ name?: string }> = Array.isArray(tunnel.profiles) ? tunnel.profiles : [];
  return [
    // A computer name can be a person's ("Maxims-MacBook"); log lines may quote connector names.
    typeof config.connectorSuffix === 'string' ? config.connectorSuffix : '',
    ...roots.flatMap(root => [root.path ?? '', root.name ?? '']),
    // A folder on a server (#1469): ssh's errors quote the address or the bare host name, and
    // pwd and tool errors the server path, each without the saved `host:path` form.
    ...roots.flatMap(root => root.remote
      ? [root.remote.host ?? '', (root.remote.host ?? '').replace(/^.*@/, ''), root.remote.path ?? '']
      : []),
    tunnel.profileName ?? '', tunnel.tunnelId ?? '', tunnel.desktopTunnelId ?? '', tunnel.pluginsTunnelId ?? '', tunnel.binaryPath ?? '',
    ...profiles.map(profile => profile.name ?? '')
  ].filter((value): value is string => typeof value === 'string');
}

/** The newest `limit` bytes of the log, previous rotation first, starting at a whole line. */
export async function readRecentLog(limit = REPORT_LOG_BYTES): Promise<string> {
  const file = logFilePath();
  if (!file) return '(no log file)';
  await flushLogFile().catch(() => undefined);
  const parts: string[] = [];
  for (const candidate of [`${file}.1`, file]) {
    try { parts.push(await fs.readFile(candidate, 'utf8')); } catch { /* Missing rotation is normal. */ }
  }
  const all = parts.join('');
  if (Buffer.byteLength(all, 'utf8') <= limit) return all;
  const tail = Buffer.from(all, 'utf8').subarray(-limit).toString('utf8');
  return tail.slice(tail.indexOf('\n') + 1);
}

export function systemFacts(app: { getVersion(): string; getLocale(): string }): DiagnosticsReportSources['app'] {
  return {
    version: app.getVersion(), electron: process.versions.electron ?? '?', chrome: process.versions.chrome ?? '?',
    platform: process.platform, arch: process.arch, osRelease: os.release(), locale: app.getLocale()
  };
}

/** Asks where to save, writes the file and shows it, so the user reads what they would share. */
export async function saveDiagnosticsReport(text: string, owner: BrowserWindow | null): Promise<{ saved: false } | { saved: true; name: string }> {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const options = {
    // In the interface language, like the tray (2.1.39: English title in a German app).
    ...dialogLabel('Diagnostics report'),
    defaultPath: path.join(app.getPath('downloads'), `chat-on-steroids-diagnostics-${stamp}.txt`),
    filters: [{ name: mainText('Text files'), extensions: ['txt'] }]
  };
  const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
  if (result.canceled || !result.filePath) return { saved: false };
  await fs.writeFile(result.filePath, text, 'utf8');
  shell.showItemInFolder(result.filePath);
  return { saved: true, name: path.basename(result.filePath) };
}
