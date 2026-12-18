import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * The built-in browser is opt-in. With another browser selected nothing of it loads or runs; once
 * chosen it loads, starts and is painted with what is already true, ready to use.
 */
const app = vi.hoisted(() => {
  const ipc = new Map<string, (event: { sender: unknown }, ...args: unknown[]) => void>();
  return {
    config: { ui: { chatBrowser: 'chrome' as string, cosBrowserMinimize: undefined as 'taskbar' | 'tray' | undefined, showTrayIcon: undefined as boolean | undefined, cosBrowserTrayHint: undefined as boolean | undefined } },
    configQueue: Promise.resolve() as Promise<void>,
    notificationSupported: true,
    showNotification: vi.fn(),
    ipc,
    bridgeListeners: [] as Array<() => void>,
    sessionListeners: [] as Array<() => void>,
    bridgeStatus: vi.fn(async () => ({ present: true, cosExtension: { present: true } })),
    liveConversations: vi.fn(() => [{ conversationId: 'chat-a', generating: true }, { conversationId: 'chat-b', generating: false }]),
    moduleLoads: 0,
    assets: null as null | { preloadDir: string; rendererDir: string; minimizeTo: () => string; onUserHide: () => void },
    browser: {
      running: false,
      start: vi.fn(async () => { app.browser.running = true; }),
      stop: vi.fn(() => { app.browser.running = false; }),
      setAppConnected: vi.fn(),
      setGeneratingConversations: vi.fn(),
      toolbarAction: vi.fn(),
      signInAction: vi.fn()
    }
  };
});

vi.mock('electron', () => ({
  app: { getAppPath: () => '/fixture/app' },
  ipcMain: { on: (channel: string, listener: any) => app.ipc.set(channel, listener) },
  Notification: class {
    static isSupported() { return app.notificationSupported; }
    show() { app.showNotification(); }
  }
}));
// The updater reads the last published value only when it reaches the front of the queue.
const updateConfig = (
  update: (latest: typeof app.config) => typeof app.config | Promise<typeof app.config>,
  afterPublish?: (next: typeof app.config, previous: typeof app.config) => void | Promise<void>
) => {
  const pending = app.configQueue.then(async () => {
    const previous = app.config;
    const next = await update(previous);
    app.config = next;
    await afterPublish?.(next, previous);
    return next;
  });
  app.configQueue = pending.then(() => undefined, () => undefined);
  return pending;
};
vi.mock('../src/main/config.js', () => ({ getConfig: () => app.config, updateConfig }));
vi.mock('../src/main/logger.js', () => ({ logWarn: vi.fn() }));
vi.mock('../src/main/bridge.js', () => ({
  bridgeStatus: app.bridgeStatus,
  onBridgeChange: (listener: () => void) => { app.bridgeListeners.push(listener); }
}));
vi.mock('../src/main/session/recorder.js', () => ({
  liveConversations: app.liveConversations,
  onSessionChange: (listener: () => void) => { app.sessionListeners.push(listener); }
}));
vi.mock('../src/main/cos-browser/host.js', () => ({
  CosBrowser: class {
    constructor(assets: { preloadDir: string; rendererDir: string; minimizeTo: () => string; onUserHide: () => void }) { app.moduleLoads++; app.assets = assets; }
    running() { return app.browser.running; }
    start() { return app.browser.start(); }
    stop() { app.browser.stop(); }
    setAppConnected(value: boolean) { app.browser.setAppConnected(value); }
    setGeneratingConversations(ids: ReadonlySet<string>) { app.browser.setGeneratingConversations(ids); }
    toolbarAction(...args: unknown[]) { app.browser.toolbarAction(...args); }
    signInAction(...args: unknown[]) { app.browser.signInAction(...args); }
  }
}));

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetModules();
  app.config.ui = { chatBrowser: 'chrome', cosBrowserMinimize: undefined, showTrayIcon: undefined, cosBrowserTrayHint: undefined };
  app.configQueue = Promise.resolve();
  app.notificationSupported = true;
  app.showNotification.mockClear();
  app.ipc.clear();
  app.bridgeListeners.length = 0;
  app.sessionListeners.length = 0;
  app.moduleLoads = 0;
  app.browser.running = false;
  app.bridgeStatus.mockResolvedValue({ present: true, cosExtension: { present: true } });
  for (const mock of [app.bridgeStatus, app.liveConversations, app.browser.start, app.browser.stop, app.browser.setAppConnected,
    app.browser.setGeneratingConversations, app.browser.toolbarAction, app.browser.signInAction]) mock.mockClear();
});
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

describe('with another browser selected', () => {
  it.each(['chrome', 'edge', 'brave'])('never loads, starts or hooks the built-in browser (%s)', async browser => {
    app.config.ui.chatBrowser = browser;
    const selection = await import('../src/main/cos-browser/selection.js');
    const loaded = vi.fn();
    selection.onCosBrowserLoaded(loaded);
    await selection.syncCosBrowser();
    await selection.syncCosBrowser();
    expect(app.moduleLoads).toBe(0);
    expect(selection.loadedCosBrowser()).toBeNull();
    expect(loaded).not.toHaveBeenCalled();
    // No hook, no IPC channel, no work on bridge or session changes.
    expect(app.bridgeListeners).toHaveLength(0);
    expect(app.sessionListeners).toHaveLength(0);
    expect(app.ipc.size).toBe(0);
    expect(app.browser.start).not.toHaveBeenCalled();
  });

  it('is not imported statically by the app shell, its IPC or the browser opener', () => {
    // A static import would load the module, and with it its hooks, on the default path.
    for (const file of ['src/main/index.ts', 'src/main/ipc.ts', 'src/main/browser.ts', 'src/main/bridge.ts']) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/^import [^;]*from '\.\/cos-browser\/(index|host)\.js'/m);
    }
  });
});

describe('with the built-in browser selected', () => {
  it('does not paint the built-in companion connected merely because another browser is connected', async () => {
    app.config.ui.chatBrowser = 'cos';
    app.bridgeStatus.mockResolvedValue({ present: true, cosExtension: { present: false } });
    const selection = await import('../src/main/cos-browser/selection.js');
    await selection.syncCosBrowser();
    await settle();
    expect(app.browser.setAppConnected).toHaveBeenLastCalledWith(false);
    app.bridgeStatus.mockResolvedValue({ present: true, cosExtension: { present: true } });
    for (const listener of app.bridgeListeners) listener();
    await settle();
    expect(app.browser.setAppConnected).toHaveBeenLastCalledWith(true);
    app.bridgeStatus.mockResolvedValue({ present: true, cosExtension: { present: false } });
    for (const listener of app.bridgeListeners) listener();
    await settle();
    expect(app.browser.setAppConnected).toHaveBeenLastCalledWith(false);
  });

  it('loads, starts and paints the current companion and generating state at once', async () => {
    app.config.ui.chatBrowser = 'cos';
    const selection = await import('../src/main/cos-browser/selection.js');
    const loaded = vi.fn();
    selection.onCosBrowserLoaded(loaded);
    await selection.syncCosBrowser();
    await settle();
    expect(app.moduleLoads).toBe(1);
    expect(loaded).toHaveBeenCalledExactlyOnceWith(selection.loadedCosBrowser());
    // Its preloads and pages from the app root: as an on-demand chunk it no longer sits in out/main.
    expect(app.assets!.preloadDir.replace(/\\/g, '/')).toBe('/fixture/app/out/preload');
    expect(app.assets!.rendererDir.replace(/\\/g, '/')).toBe('/fixture/app/out/renderer');
    expect(app.browser.start).toHaveBeenCalledTimes(1);
    // Ready on its first frame, not after the next bridge or session change.
    expect(app.browser.setAppConnected).toHaveBeenCalledWith(true);
    expect(app.browser.setGeneratingConversations).toHaveBeenCalledWith(new Set(['chat-a']));
    // Its hooks work while it runs.
    app.browser.setGeneratingConversations.mockClear();
    for (const listener of app.sessionListeners) listener();
    expect(app.browser.setGeneratingConversations).toHaveBeenCalledTimes(1);
    app.ipc.get('cos-browser:toolbar')!({ sender: 'toolbar' }, 'reload', 7);
    expect(app.browser.toolbarAction).toHaveBeenCalledWith('toolbar', 'reload', 7);
  });

  it('switching away stops it and returns its hooks to doing nothing', async () => {
    app.config.ui.chatBrowser = 'cos';
    const selection = await import('../src/main/cos-browser/selection.js');
    await selection.syncCosBrowser();
    await settle();
    app.config.ui = { chatBrowser: 'chrome', cosBrowserMinimize: undefined, showTrayIcon: undefined, cosBrowserTrayHint: undefined };
    await selection.syncCosBrowser();
    expect(app.browser.stop).toHaveBeenCalledTimes(1);
    for (const mock of [app.bridgeStatus, app.liveConversations, app.browser.setAppConnected, app.browser.setGeneratingConversations]) mock.mockClear();
    for (const listener of [...app.bridgeListeners, ...app.sessionListeners]) listener();
    app.ipc.get('cos-browser:toolbar')!({ sender: 'toolbar' }, 'reload', 7);
    app.ipc.get('cos-browser:sign-in')!({ sender: 'card' }, 'cancel');
    await settle();
    expect(app.bridgeStatus).not.toHaveBeenCalled();
    expect(app.liveConversations).not.toHaveBeenCalled();
    expect(app.browser.toolbarAction).not.toHaveBeenCalled();
    expect(app.browser.signInAction).not.toHaveBeenCalled();
  });
});

it.each(['darwin', 'win32', 'linux'])('resolves the built-in browser minimize destination from live preferences on %s', async platform => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
  const { syncCosBrowser } = await import('../src/main/cos-browser/selection.js');
  app.config.ui.chatBrowser = 'cos';
  await syncCosBrowser();
  const { minimizeTo, onUserHide } = app.assets!;
  expect(minimizeTo()).toBe('taskbar');
  app.config.ui.cosBrowserMinimize = 'tray';
  expect(minimizeTo()).toBe('tray');
  app.config.ui.showTrayIcon = false;
  expect(minimizeTo()).toBe(platform === 'darwin' ? 'taskbar' : 'tray');
  expect(app.config.ui.cosBrowserMinimize).toBe('tray');
  if (platform === 'darwin') onUserHide(); // no tray-only notice or persisted hint while the icon is absent
  app.config.ui.showTrayIcon = true;
  expect(minimizeTo()).toBe('tray');
  app.config.ui.cosBrowserMinimize = 'taskbar';
  expect(minimizeTo()).toBe('taskbar');
});

it('keeps the tray hint available when closing races a pending macOS tray Off save', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
  app.config.ui.chatBrowser = 'cos';
  app.config.ui.showTrayIcon = true;
  const { syncCosBrowser } = await import('../src/main/cos-browser/selection.js');
  await syncCosBrowser();
  const { onUserHide } = app.assets!;
  const writeStarted = deferred();
  const finishOff = deferred();
  const off = updateConfig(async config => {
    writeStarted.resolve();
    await finishOff.promise;
    return { ...config, ui: { ...config.ui, showTrayIcon: false } };
  });
  await writeStarted.promise;
  expect(app.config.ui.showTrayIcon).toBe(true);
  onUserHide();
  finishOff.resolve();
  await off;
  await app.configQueue;
  expect(app.config.ui.showTrayIcon).toBe(false);
  expect(app.showNotification).not.toHaveBeenCalled();
  expect(app.config.ui.cosBrowserTrayHint).toBeUndefined();

  await updateConfig(config => ({ ...config, ui: { ...config.ui, showTrayIcon: true } }));
  onUserHide();
  onUserHide(); // A second close can enqueue before the first hint marker is saved.
  await app.configQueue;
  expect(app.showNotification).toHaveBeenCalledTimes(1);
  expect(app.config.ui.cosBrowserTrayHint).toBe(true);
  onUserHide();
  await app.configQueue;
  expect(app.showNotification).toHaveBeenCalledTimes(1);
});

it('leaves the hint available when system notifications are unsupported', async () => {
  app.config.ui.chatBrowser = 'cos';
  app.config.ui.showTrayIcon = true;
  app.notificationSupported = false;
  const { syncCosBrowser } = await import('../src/main/cos-browser/selection.js');
  await syncCosBrowser();
  app.assets!.onUserHide();
  await app.configQueue;
  expect(app.showNotification).not.toHaveBeenCalled();
  expect(app.config.ui.cosBrowserTrayHint).toBeUndefined();
});
