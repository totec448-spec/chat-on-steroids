import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createQuickChat, writeQuickChatWorkspaceSession } from '../src/main/quick-chat-window.js';
import { logInfo, logWarn } from '../src/main/logger.js';
import { QUICK_CHAT_DIAGNOSTICS } from '../src/shared/quick-chat.js';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const native = vi.hoisted(() => ({
  config: { ui: { minimizeToTray: true, theme: 'dark' } },
  handlers: new Map<string, Handler>(),
  window: null as any,
  workspace: { mainFrame: {}, isDestroyed: () => false }, getSession: vi.fn(), openWorkspace: vi.fn()
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class Window extends EventEmitter {
    visible = false;
    destroyed = false;
    webContents = Object.assign(new EventEmitter(), { mainFrame: {}, send: vi.fn(), setWindowOpenHandler: vi.fn(), isDestroyed: () => false });
    constructor() { super(); native.window = this; }
    isVisible() { return this.visible; }
    isFocused() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    show() { this.visible = true; this.emit('show'); }
    focus() {}
    hide() { this.visible = false; this.emit('hide'); }
    destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
    getBounds() { return { x: 0, y: 0, width: 440, height: 580 }; }
    setBounds() {}
    async loadFile() { this.emit('ready-to-show'); }
    async loadURL() { this.emit('ready-to-show'); }
  }
  return { BrowserWindow: Window, ipcMain: { handle: (name: string, handler: Handler) => native.handlers.set(name, handler), removeHandler: (name: string) => native.handlers.delete(name) }, globalShortcut: {}, screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1024, height: 768 } }) } };
});
vi.mock('../src/main/config.js', () => ({ getConfig: () => native.config }));
vi.mock('../src/main/quick-chat-shortcut.js', () => ({ initializeQuickChatShortcut: vi.fn(), disposeQuickChatShortcut: vi.fn() }));
vi.mock('../src/main/theme.js', () => ({ shownTheme: () => 'dark' }));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }));
vi.mock('../src/main/session/store.js', () => ({ getSession: native.getSession }));

describe('Quick Chat window lifecycle', () => {
  let controller: ReturnType<typeof createQuickChat>;
  beforeEach(() => {
    vi.clearAllMocks(); native.window = null; native.handlers.clear();
    native.getSession.mockImplementation(async id => ({ id, conversationId: id, title: 'Test chat' }));
    native.openWorkspace.mockReturnValue(false);
    controller = createQuickChat({ hasWorkspace: () => true, workspaceContents: () => native.workspace as never, openWorkspace: native.openWorkspace }); controller.register();
  });
  afterEach(() => controller.dispose());
  async function open() {
    controller.toggle();
    expect(native.window).not.toBeNull();
    expect(native.window.isVisible()).toBe(false);
    const initial = native.window.webContents;
    await native.handlers.get('quick-chat:ready')!({ sender: initial, senderFrame: initial.mainFrame });
    expect(native.window?.isVisible()).toBe(true);
    const sender = native.window.webContents;
    return { event: { sender, senderFrame: sender.mainFrame }, shown: sender.send.mock.calls.find((call: unknown[]) => call[0] === 'quick-chat:shown') };
  }
  it('waits for the renderer before showing and toggles the same panel', async () => {
    const { event } = await open();
    expect(native.window.isVisible()).toBe(true);
    expect(native.handlers.has('quick-chat:capture')).toBe(false);
    expect(native.handlers.has('quick-chat:replace')).toBe(false);
    expect(logInfo).toHaveBeenCalledExactlyOnceWith('quick chat: waiting for compact renderer readiness before showing the panel');
    controller.toggle();
    expect(native.window.isVisible()).toBe(false);
    await expect(Promise.resolve().then(() => native.handlers.get('quick-chat:ready')!({ ...event, senderFrame: {} }))).rejects.toThrow();
  });
  it('keeps the compact conversation visible if Workspace cannot open', async () => {
    const { event } = await open();
    expect(await native.handlers.get('quick-chat:expand')!(event, 'session-one')).toBe(false);
    expect(native.window.isVisible()).toBe(true);
    expect(logWarn).toHaveBeenCalledExactlyOnceWith('quick chat: expand refused because Workspace could not be opened');
  });
  it('refuses to expand an unattributed activity bucket', async () => {
    const { event } = await open();
    native.getSession.mockResolvedValueOnce({ conversationId: null, title: 'Unattributed activity' });
    expect(await native.handlers.get('quick-chat:expand')!(event, 'session-one')).toBe(false);
    expect(native.window.isVisible()).toBe(true);
    expect(logWarn).toHaveBeenCalledExactlyOnceWith('quick chat: expand refused because the chat is unavailable');
  });
  it('keeps the panel visible until cold Workspace navigation succeeds', async () => {
    const { event } = await open();
    let complete!: (ok: boolean) => void;
    native.openWorkspace.mockReturnValueOnce(new Promise<boolean>(resolve => { complete = resolve; }));
    const expand = native.handlers.get('quick-chat:expand')!;
    const pending = expand(event, 'session-one');
    await vi.waitFor(() => expect(native.openWorkspace).toHaveBeenCalledWith('session-one'), { timeout: 10000 });
    expect(native.window.isVisible()).toBe(true);
    expect(await expand(event, 'session-one')).toBe(false);
    complete(true);
    expect(await pending).toBe(true);
    expect(native.window.isVisible()).toBe(false);
  });
  it('does not navigate an old expansion after a newer explicit presentation', async () => {
    const { event } = await open();
    let resolveOld!: (value: unknown) => void;
    native.getSession.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    const pending = native.handlers.get('quick-chat:expand')!(event, 'session-one');
    const workspace = { sender: native.workspace, senderFrame: native.workspace.mainFrame };
    expect(await native.handlers.get('quick-chat:open-session')!(workspace, 'session-two')).toEqual({ ok: true, data: true });
    resolveOld({ id: 'session-one', conversationId: 'session-one' });
    expect(await pending).toBe(false);
    expect(native.openWorkspace).not.toHaveBeenCalled();
    expect(native.window.isVisible()).toBe(true);
    expect(event.sender.send).toHaveBeenCalledWith('session:write', 'session-two');
  });
  it.each(['explicit chat', 'hide and reopen'])('does not hide a newer presentation after dispatched navigation (%s)', async kind => {
    const { event } = await open();
    let complete!: (ok: boolean) => void;
    native.openWorkspace.mockReturnValueOnce(new Promise<boolean>(resolve => { complete = resolve; }));
    const pending = native.handlers.get('quick-chat:expand')!(event, 'session-one');
    await vi.waitFor(() => expect(native.openWorkspace).toHaveBeenCalledWith('session-one'), { timeout: 10000 });
    if (kind === 'explicit chat') {
      const workspace = { sender: native.workspace, senderFrame: native.workspace.mainFrame };
      expect(await native.handlers.get('quick-chat:open-session')!(workspace, 'session-two')).toEqual({ ok: true, data: true });
    } else {
      controller.toggle();
      expect(native.window.isVisible()).toBe(false);
      controller.toggle();
    }
    complete(true);
    expect(await pending).toBe(false);
    expect(native.window.isVisible()).toBe(true);
  });
  it('records only fixed warnings from the compact main frame', async () => {
    const { event } = await open();
    const emit = (message: string, frame = event.senderFrame, level = 'warning') =>
      event.sender.emit('console-message', { message, frame, level });
    emit('private test content');
    emit(QUICK_CHAT_DIAGNOSTICS.refresh, {});
    emit(QUICK_CHAT_DIAGNOSTICS.fonts, event.senderFrame, 'info');
    expect(logWarn).not.toHaveBeenCalled();
    emit(QUICK_CHAT_DIAGNOSTICS.refresh);
    emit(QUICK_CHAT_DIAGNOSTICS.fonts);
    expect(vi.mocked(logWarn).mock.calls).toEqual([[QUICK_CHAT_DIAGNOSTICS.refresh], [QUICK_CHAT_DIAGNOSTICS.fonts]]);
  });
  it('reports a failed session write instead of showing a different chat', async () => {
    await open();
    const sender = native.window.webContents;
    sender.send.mockImplementationOnce(() => { throw Error('private test content'); });
    const workspace = { sender: native.workspace, senderFrame: native.workspace.mainFrame };
    expect(await native.handlers.get('quick-chat:open-session')!(workspace, 'session-two')).toMatchObject({ ok: false });
    expect(logWarn).toHaveBeenCalledExactlyOnceWith('quick chat: renderer update could not be delivered');
  });
  it('opens the exact workspace chat on cold start and reuses the panel', async () => {
    const openSession = native.handlers.get('quick-chat:open-session')!;
    const workspace = { sender: native.workspace, senderFrame: native.workspace.mainFrame };
    expect(await openSession({ ...workspace, senderFrame: {} }, 'session-one')).toMatchObject({ ok: false });
    expect(await openSession(workspace, 'session-one')).toEqual({ ok: true, data: true });
    const owner = native.window;
    expect(owner.isVisible()).toBe(false);
    const sender = owner.webContents;
    await native.handlers.get('quick-chat:ready')!({ sender, senderFrame: sender.mainFrame });
    expect(sender.send.mock.calls[0]).toEqual(['session:write', 'session-one']);
    expect(sender.send).toHaveBeenCalledWith('quick-chat:shown');
    expect(owner.isVisible()).toBe(true);
    expect(await openSession(workspace, 'session-two')).toEqual({ ok: true, data: true });
    expect(native.window).toBe(owner);
    expect(sender.send).toHaveBeenCalledWith('session:write', 'session-two');
  });
});

describe('cold Workspace navigation', () => {
  function target() {
    const events = Object.assign(new EventEmitter(), {
      isDestroyed: vi.fn(() => false), isLoadingMainFrame: vi.fn(() => true), send: vi.fn()
    });
    return { events, contents: events as unknown as Electron.WebContents };
  }
  it('sends only after the main frame loads and removes its listeners', async () => {
    const { events, contents } = target();
    const pending = writeQuickChatWorkspaceSession(contents, 'session-one');
    expect(events.send).not.toHaveBeenCalled();
    events.emit('did-fail-load', {}, -2, 'subframe', '', false);
    expect(events.send).not.toHaveBeenCalled();
    events.emit('did-finish-load');
    expect(await pending).toBe(true);
    expect(events.send).toHaveBeenCalledExactlyOnceWith('session:write', 'session-one');
    expect(events.eventNames()).toEqual([]);
  });
  it('does not send after load failure, destruction or timeout', async () => {
    vi.useFakeTimers();
    try {
      for (const [failure, reason] of [['did-fail-load', 'load-failed'], ['destroyed', 'renderer-destroyed'], ['timeout', 'load-timeout']] as const) {
        const { events, contents } = target();
        const pending = writeQuickChatWorkspaceSession(contents, 'session-one');
        if (failure === 'timeout') await vi.advanceTimersByTimeAsync(10000);
        else events.emit(failure, {}, -2, 'main frame', '', true);
        expect(await pending).toBe(reason);
        expect(events.send).not.toHaveBeenCalled();
        expect(events.eventNames()).toEqual([]);
      }
    } finally { vi.useRealTimers(); }
  });
});
