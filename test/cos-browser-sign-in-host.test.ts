import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => {
  let nextId = 100;
  const fakeContents = () => Object.assign(new EventEmitter(), {
    id: nextId++, debugger: Object.assign(new EventEmitter(), { isAttached: () => false }),
    setWindowOpenHandler: vi.fn(), loadURL: vi.fn(async () => {}), loadFile: vi.fn(async () => {}), send: vi.fn(),
    focus: vi.fn(), close: vi.fn(), isDestroyed: () => false, isFocused: vi.fn(() => true)
  });
  const panels: Array<{ webContents: ReturnType<typeof fakeContents> }> = [];
  class WebContentsView {
    webContents = fakeContents();
    setBackgroundColor = vi.fn();
    setBounds = vi.fn();
    setVisible = vi.fn();
    getVisible = vi.fn(() => true);
    constructor() { panels.push(this); }
  }
  class BaseWindow {
    on = vi.fn();
    contentView = { addChildView: vi.fn(), removeChildView: vi.fn() };
    getContentBounds = () => ({ x: 0, y: 0, width: 900, height: 700 });
    isDestroyed = () => false;
    isMinimized = vi.fn(() => false);
    isMaximized = () => false;
    isFocused = vi.fn(() => true);
    isVisible = vi.fn(() => true);
    removeMenu = vi.fn(); show = vi.fn(); focus = vi.fn(); setTitle = vi.fn();
  }
  const menu = vi.fn((_template: Array<{label?: string; click?: () => void}>) => ({ popup: vi.fn() }));
  return { panels, WebContentsView, BaseWindow, menu, open: vi.fn(async () => 'edge'),
    icon: vi.fn(async () => ({ isEmpty: () => false, toDataURL: () => 'data:image/png;base64,AA==' })),
    thumbnail: vi.fn(async () => ({ isEmpty: () => false, toDataURL: () => 'data:image/png;base64,AA==' })) };
});
vi.mock('electron', () => ({ BaseWindow: native.BaseWindow, BrowserWindow: class {}, WebContentsView: native.WebContentsView, nativeTheme: { shouldUseDarkColors: false },
  app: { getFileIcon: native.icon }, nativeImage: { createThumbnailFromPath: native.thumbnail }, session: {}, shell: {},
  Menu: { buildFromTemplate: native.menu }, clipboard: { writeText: vi.fn() } }));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ ui: { chatBrowser: 'cos', language: 'pt-BR' } }) }));
vi.mock('../src/main/browser.js', () => ({
  installedSignInBrowsers: () => process.platform === 'darwin'
    ? [{ browser: 'chrome', executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { browser: 'edge', executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' }]
    : [{ browser: 'chrome', executable: 'chrome.exe' }, { browser: 'edge', executable: 'msedge.exe' }],
  openBrowserSignIn: native.open, EXTERNAL_BROWSER_LABELS: { chrome: 'Chrome', edge: 'Edge', brave: 'Brave' }
}));
const { CosBrowser, browserIcon } = await import('../src/main/cos-browser/host.js');
const { cosSignInTransfer } = await import('../src/main/cos-browser/sign-in-transfer.js');
const { cosBrowserSignedIn, setCosBrowserSignedIn, onCosBrowserSignInChange } = await import('../src/main/cos-browser/sign-in.js');

afterEach(() => {
  cosSignInTransfer.cancel();
  native.open.mockReset();
  native.open.mockImplementation(async () => 'edge');
  native.panels.length = 0;
  native.icon.mockClear();
  native.thumbnail.mockClear();
  native.menu.mockClear();
  setCosBrowserSignedIn(null);
});

it('takes a browser\'s icon from its app bundle on macOS, where the file icon call ends the app', async () => {
  // macOS 27: app.getFileIcon traps on a worker thread and the whole app quits (any path).
  await browserIcon('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'darwin');
  expect(native.thumbnail).toHaveBeenCalledWith('/Applications/Google Chrome.app', { width: 64, height: 64 });
  await browserIcon('/Users/someone/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', 'darwin');
  expect(native.thumbnail).toHaveBeenLastCalledWith('/Users/someone/Applications/Brave Browser.app', { width: 64, height: 64 });
  await expect(browserIcon('/usr/local/bin/chromium', 'darwin')).rejects.toThrow('not inside an app bundle');
  expect(native.icon).not.toHaveBeenCalled();
  // Elsewhere the file icon stays: it is what the taskbar shows.
  await browserIcon('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'win32');
  expect(native.icon).toHaveBeenCalledWith('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', { size: 'large' });
  expect(native.thumbnail).toHaveBeenCalledTimes(2);
});

function browserFixture(url = 'https://auth.openai.com/log-in') {
  const host = new CosBrowser({ preloadDir: 'unused', rendererUrl: () => null, rendererDir: 'unused' }) as any;
  const windowId = host.model.createWindow({ type: 'normal', state: 'normal' });
  const base = {
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    getContentBounds: () => ({ x: 0, y: 0, width: 900, height: 700 }),
    isDestroyed: () => false, isMinimized: () => false, isMaximized: () => false, isFocused: () => false, isVisible: () => true,
    show: vi.fn(), showInactive: vi.fn(), focus: vi.fn(), restore: vi.fn(), setTitle: vi.fn(), destroy: vi.fn()
  };
  host.frames.set(windowId, { id: windowId, base, toolbar: { setBounds: vi.fn(), webContents: { isDestroyed: () => true, close: vi.fn() } }, shown: false, overlay: '' });
  const contents = Object.assign(new EventEmitter(), { id: 41, isDestroyed: (): boolean => false,
    debugger: Object.assign(new EventEmitter(), { isAttached: () => false }),
    loadURL: vi.fn(async () => {}), setWindowOpenHandler: vi.fn(), focus: vi.fn(), close: vi.fn(), getURL: () => url });
  host.ses = { cookies: {} };
  host.views.set(contents.id, { webContents: contents, setBounds: vi.fn(), setVisible: vi.fn() });
  host.model.addTab(contents.id, windowId, { url, active: true });
  return { host, contents, base };
}

/** The last state the panel page was sent. */
const panelState = (panel = native.panels.at(-1)!) => panel.webContents.send.mock.calls.at(-1)?.[1];
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

it('bounds streamed favicon custody before buffering a whole response', async () => {
  const { host, contents, request } = faviconFixture();
  let chunks = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunks++;
      controller.enqueue(new Uint8Array(16 * 1024));
      if (chunks === 16) controller.close();
    },
    cancel() { cancelled = true; }
  });
  host.ses.fetch = vi.fn(async () => new Response(body, { headers: {'content-type':'image/png'} }));
  request(contents, 'https://example.test/icon.png');
  await settle();
  expect(host.favicons.has(contents.id)).toBe(false);
  expect(cancelled).toBe(true);
  expect(chunks).toBeLessThanOrEqual(6);
  // A normal small response is still retained and its repeated lookup is cached.
  host.ses.fetch = vi.fn(async () => new Response(new Uint8Array([1,2,3]), {headers:{'content-type':'image/png'}}));
  request(contents, 'https://example.test/small.png');
  await settle();
  expect(host.favicons.get(contents.id)).toBe('data:image/png;base64,AQID');
  request(contents, 'https://example.test/small.png');
  expect(host.favicons.get(contents.id)).toBe('data:image/png;base64,AQID');
  expect(host.ses.fetch).toHaveBeenCalledTimes(1);
});

// Actual WHATWG stream, held at the read boundary until the test settles or cancels it.
function delayedIcon() {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { stream = controller; },
    cancel
  }), { headers: { 'content-type': 'image/png' } });
  return { response, cancel, finish(byte: number) { stream.enqueue(Uint8Array.of(byte)); stream.close(); } };
}

function faviconFixture() {
  const { host, contents } = browserFixture('https://example.test/');
  const windowId = host.model.tab(contents.id).windowId;
  const tab = (id: number) => {
    const next = Object.assign(new EventEmitter(), {
      id, isDestroyed: () => false, close: vi.fn(), setWindowOpenHandler: vi.fn(),
      debugger: Object.assign(new EventEmitter(), { isAttached: () => false })
    });
    host.views.set(id, { webContents: next, setBounds: vi.fn(), setVisible: vi.fn() });
    host.model.addTab(id, windowId, { url: 'https://example.test/', active: false });
    host.wire(next);
    next.emit('did-navigate', {}, 'https://example.test/');
    return next;
  };
  host.wire(contents);
  contents.emit('did-navigate', {}, 'https://example.test/');
  const request = (page: EventEmitter, source: string) => page.emit('page-favicon-updated', {}, [source]);
  const navigate = (page: EventEmitter, url: string) => {
    page.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url });
    page.emit('did-navigate', {}, url);
  };
  return { host, contents, windowId, tab, request, navigate };
}

it('deduplicates favicon streams across tabs and cancels only when the last consumer leaves', async () => {
  const { host, contents, tab, request, navigate } = faviconFixture();
  const second = tab(42);
  const icon = delayedIcon();
  host.ses.fetch = vi.fn(async () => icon.response);
  const source = 'https://example.test/shared.png';
  request(contents, source);
  request(contents, source);
  request(second, source);
  await settle();
  expect(host.ses.fetch).toHaveBeenCalledTimes(1);
  navigate(contents, 'https://example.test/next');
  expect(icon.cancel).not.toHaveBeenCalled();
  icon.finish(1);
  await settle();
  expect(host.favicons.has(contents.id)).toBe(false);
  expect(host.favicons.get(second.id)).toBe('data:image/png;base64,AQ==');
});

it('bounds aggregate favicon streams and cancels navigation, close, and browser stop', async () => {
  const { host, contents, tab, request, navigate } = faviconFixture();
  const icons = Array.from({ length: 24 }, delayedIcon);
  const signals: AbortSignal[] = [];
  host.ses.fetch = vi.fn(async (_url: string, init: RequestInit) => {
    signals.push(init?.signal as AbortSignal);
    return icons[signals.length - 1]!.response;
  });
  const pages = [contents, ...Array.from({ length: 23 }, (_, i) => tab(42 + i))];
  pages.forEach((page, i) => request(page, `https://example.test/${i}.png`));
  await settle();
  expect(host.ses.fetch).toHaveBeenCalledTimes(4);
  expect(host.faviconJobs.size).toBe(20);
  expect(host.faviconRequests.size).toBe(20);
  navigate(contents, 'https://example.test/next');
  expect(signals[0]?.aborted).toBe(true);
  await settle();
  expect(icons[0]!.cancel).toHaveBeenCalledTimes(1);
  expect(host.ses.fetch).toHaveBeenCalledTimes(5);
  host.control.closeTab(pages[1]!.id);
  expect(signals[1]?.aborted).toBe(true);
  await settle();
  expect(icons[1]!.cancel).toHaveBeenCalledTimes(1);
  expect(host.ses.fetch).toHaveBeenCalledTimes(6);
  host.stop();
  await settle();
  expect(signals.every(signal => signal.aborted)).toBe(true);
  expect(icons.slice(0, 6).every(icon => icon.cancel.mock.calls.length === 1)).toBe(true);
  expect(host.ses).toBeNull();
  expect(host.favicons.size).toBe(0);
  expect(host.faviconJobs.size).toBe(0);
  expect(host.faviconRequests.size).toBe(0);
  expect(host.activeFaviconJobs).toBe(0);
});

it('times out a delayed favicon body, frees its slot, and never publishes the retired result', async () => {
  vi.useFakeTimers();
  try {
    const { host, contents, request } = faviconFixture();
    const slow = delayedIcon();
    let signal: AbortSignal | undefined;
    host.ses.fetch = vi.fn(async (_url: string, init: RequestInit) => {
      signal = init?.signal as AbortSignal;
      return slow.response;
    });
    request(contents, 'https://example.test/slow.png');
    await vi.advanceTimersByTimeAsync(5_001);
    expect(signal?.aborted).toBe(true);
    expect(slow.cancel).toHaveBeenCalledTimes(1);
    expect(host.favicons.has(contents.id)).toBe(false);
    host.ses.fetch = vi.fn(async () => new Response(Uint8Array.of(2), { headers: { 'content-type': 'image/png' } }));
    request(contents, 'https://example.test/new.png');
    await vi.advanceTimersByTimeAsync(0);
    expect(host.favicons.get(contents.id)).toBe('data:image/png;base64,Ag==');
  } finally { vi.useRealTimers(); }
});

it('fences a favicon whose fetch resolves after navigation and a newer icon', async () => {
  const { host, contents, request, navigate } = faviconFixture();
  let resolveOld!: (response: Response) => void;
  const old = delayedIcon();
  host.ses.fetch = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOld = resolve; }))
    .mockImplementationOnce(async () => new Response(Uint8Array.of(2), { headers: { 'content-type': 'image/png' } }));
  request(contents, 'https://example.test/old.png');
  navigate(contents, 'https://example.test/next');
  request(contents, 'https://example.test/new.png');
  await settle();
  expect(host.favicons.get(contents.id)).toBe('data:image/png;base64,Ag==');
  resolveOld(old.response);
  await settle();
  expect(old.cancel).toHaveBeenCalledTimes(1);
  expect(host.favicons.get(contents.id)).toBe('data:image/png;base64,Ag==');
});

it('fences a cancelled favicon even when the same source is requested again', async () => {
  const { host, contents, request, navigate } = faviconFixture();
  let resolveOld!: (response: Response) => void;
  const old = delayedIcon();
  const fresh = delayedIcon();
  const source = 'https://example.test/same.png';
  host.ses.fetch = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOld = resolve; }))
    .mockImplementationOnce(async () => fresh.response);
  request(contents, source);
  navigate(contents, 'https://example.test/next');
  request(contents, source);
  await settle();
  expect(host.ses.fetch).toHaveBeenCalledTimes(2);
  resolveOld(old.response);
  await settle();
  expect(old.cancel).toHaveBeenCalledTimes(1);
  expect(host.favicons.has(contents.id)).toBe(false);
  expect(host.faviconJobs.size).toBe(1);
  fresh.finish(3);
  await settle();
  expect(host.favicons.get(contents.id)).toBe('data:image/png;base64,Aw==');
  request(contents, source);
  expect(host.ses.fetch).toHaveBeenCalledTimes(2);
});

it('expires a favicon waiting for headers and accepts a later retry', async () => {
  vi.useFakeTimers();
  try {
    const { host, contents, request } = faviconFixture();
    const source = 'https://example.test/retry.png';
    host.ses.fetch = vi.fn()
      .mockImplementationOnce((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }))
      .mockImplementationOnce(async () => new Response(Uint8Array.of(4), { headers: { 'content-type': 'image/png' } }));
    request(contents, source);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(host.activeFaviconJobs).toBe(0);
    expect(host.faviconJobs.size).toBe(0);
    request(contents, source);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.ses.fetch).toHaveBeenCalledTimes(2);
    expect(host.favicons.get(contents.id)).toBe('data:image/png;base64,BA==');
  } finally { vi.useRealTimers(); }
});

it('covers the Google tab with one CoS panel and opens only the browser the person chose', async () => {
  const { host, contents, base } = browserFixture();
  host.wire(contents);
  const event = { preventDefault: vi.fn(), isMainFrame: true };
  contents.emit('will-redirect', event, 'https://accounts.google.com/v3/signin/identifier');
  contents.emit('will-navigate', event, 'https://accounts.google.com/v3/signin/identifier');
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  expect(native.panels).toHaveLength(1);
  const [panel] = native.panels;
  expect(base.contentView.addChildView).toHaveBeenCalledWith(panel);
  expect(panel!.webContents.loadFile).toHaveBeenCalledWith(expect.stringContaining('cos-browser-sign-in.html'));
  // Nothing opens, and no offer exists, until the person picks a browser.
  expect(native.open).not.toHaveBeenCalled();
  expect(cosSignInTransfer.pending()).toBeNull();
  await settle();
  expect(panelState()).toMatchObject({ phase: 'choose', language: 'pt-BR',
    browsers: [{ id: 'chrome', label: 'Chrome', icon: 'data:image/png;base64,AA==' }, { id: 'edge', label: 'Edge' }] });

  host.signInAction(contents, 'choose', 'edge');
  host.signInAction(panel!.webContents, 'choose', 'brave');
  expect(native.open).not.toHaveBeenCalled();
  host.signInAction(panel!.webContents, 'choose', 'edge');
  await settle();
  expect(native.open).toHaveBeenCalledExactlyOnceWith('edge');
  expect(cosSignInTransfer.pending()?.browser).toBe('edge');
  expect(panelState()).toMatchObject({ phase: 'waiting', browser: 'edge', launching: false, notice: null });

  // Opening again keeps the same offer; a later redirect finds the panel already open.
  const offer = cosSignInTransfer.pending()!.id;
  host.signInAction(panel!.webContents, 'reopen');
  await settle();
  expect(native.open).toHaveBeenCalledTimes(2);
  expect(cosSignInTransfer.pending()?.id).toBe(offer);
  contents.emit('will-redirect', event, 'https://accounts.google.com/');
  expect(native.panels).toHaveLength(1);
});

it('leaves lookalikes and iframe redirects alone and revokes the offer with its tab', async () => {
  const { host, contents } = browserFixture();
  host.wire(contents);
  const event = { preventDefault: vi.fn(), isMainFrame: false };
  contents.emit('will-redirect', event, 'https://accounts.google.com/');
  contents.emit('will-navigate', { ...event, isMainFrame: true }, 'https://accounts.google.com.evil.test/');
  expect(event.preventDefault).not.toHaveBeenCalled();
  expect(native.panels).toHaveLength(0);
  host.googleSignIn(contents);
  host.signInAction(native.panels[0]!.webContents, 'choose', 'chrome');
  await settle();
  expect(cosSignInTransfer.pending()).not.toBeNull();
  contents.emit('destroyed');
  expect(cosSignInTransfer.pending()).toBeNull();
  expect(native.panels[0]!.webContents.close).toHaveBeenCalled();
  expect(host.signIn).toBeNull();
});

it('returns to the choice when the browser cannot open or the offer is revoked, and closes once imported', async () => {
  const { host, contents } = browserFixture();
  host.googleSignIn(contents);
  const panel = native.panels[0]!;
  native.open.mockRejectedValueOnce(new Error('missing'));
  host.signInAction(panel.webContents, 'choose', 'chrome');
  await settle();
  expect(panelState()).toMatchObject({ phase: 'choose', notice: 'launch_failed' });
  expect(cosSignInTransfer.pending()).toBeNull();

  host.signInAction(panel.webContents, 'choose', 'chrome');
  await settle();
  cosSignInTransfer.cancel();
  expect(panelState()).toMatchObject({ phase: 'choose', notice: 'ended' });

  host.signInAction(panel.webContents, 'choose', 'edge');
  await settle();
  host.importSignIn = vi.fn(async () => {});
  const offer = cosSignInTransfer.pending()!;
  await cosSignInTransfer.accept(offer.id, 'browser-a', [{ name: '__Secure-next-auth.session-token', value: 'synthetic',
    domain: '.chatgpt.com', path: '/', secure: true, httpOnly: true, hostOnly: false, sameSite: 'lax' }]);
  // The card confirms the sign-in, then plays its exit before its view goes.
  expect(panelState()).toMatchObject({ phase: 'done' });
  expect(cosSignInTransfer.pending()).toBeNull();
  await new Promise(resolve => setTimeout(resolve, 1200));
  expect(host.signIn).toBeNull();
  expect(panel.webContents.send).toHaveBeenCalledWith('cos-browser-sign-in:leave');
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(panel.webContents.close).toHaveBeenCalled();
  // The receipt survives the panel: a retried POST of the same transfer still succeeds.
  await expect(cosSignInTransfer.accept(offer.id, 'browser-a', [])).resolves.toBeUndefined();
});

it('puts ChatGPT login back under the card, and cancelling leaves it there', async () => {
  const { host, contents } = browserFixture('');
  host.googleSignIn(contents);
  expect(contents.loadURL).toHaveBeenCalledExactlyOnceWith('https://chatgpt.com/auth/login');
  host.signInAction(native.panels[0]!.webContents, 'choose', 'edge');
  await settle();
  host.signInAction(native.panels[0]!.webContents, 'cancel');
  expect(cosSignInTransfer.pending()).toBeNull();
  expect(host.signIn).toBeNull();
  expect(contents.loadURL).toHaveBeenCalledTimes(1);
});

const cookie = (index: number, value: string) => ({ name: `__Secure-next-auth.session-token.${index}`, value,
  domain: '.chatgpt.com', path: '/', secure: true, httpOnly: true, hostOnly: false, sameSite: 'lax' });

function cookieFixture() {
  const { host, contents } = browserFixture();
  const old = [cookie(0, 'synthetic-old-0'), cookie(1, 'synthetic-old-1')];
  const jar = new Map(old.map(cookie => [cookie.name, cookie]));
  const api = {
    get: vi.fn(async () => [...jar.values()]),
    remove: vi.fn(async (_url: string, name: string) => { jar.delete(name); }),
    set: vi.fn(async (input: any) => { jar.set(input.name, input); void host.readSignIn(host.ses); }),
    flushStore: vi.fn(async () => {})
  };
  host.ses.cookies = api;
  return { host, contents, api, jar, old };
}

it('replaces old chunks, flushes and reads them back before loading ChatGPT, with no partial sign-in publication', async () => {
  const { host, contents, api, jar } = cookieFixture();
  setCosBrowserSignedIn(false);
  const observed: Array<boolean | null> = [];
  const off = onCosBrowserSignInChange(() => observed.push(cosBrowserSignedIn()));
  try {
    await host.importSignIn(host.ses, contents, [cookie(0, 'synthetic-new-0')], () => true);
    expect([...jar.values()].map(cookie => cookie.value)).toEqual(['synthetic-new-0']);
    expect(api.flushStore).toHaveBeenCalledTimes(1);
    expect(observed).toEqual([true]);
    expect(contents.loadURL).toHaveBeenCalledWith('https://chatgpt.com/');
  } finally { off(); }
});

it('restores the previous token if writing a chunk fails, and refuses transfers during live work', async () => {
  const { host, contents, api, jar, old } = cookieFixture();
  api.set.mockImplementation(async input => {
    if (input.value === 'synthetic-new-1') throw new Error('Synthetic cookie write failure');
    jar.set(input.name, input);
  });
  await expect(host.importSignIn(host.ses, contents,
    [cookie(0, 'synthetic-new-0'), cookie(1, 'synthetic-new-1')], () => true)).rejects.toThrow('Synthetic cookie write failure');
  expect([...jar.values()].map(cookie => cookie.value)).toEqual(old.map(cookie => cookie.value));
  expect(contents.loadURL).not.toHaveBeenCalled();
  api.get.mockClear();
  host.generating = new Set(['synthetic-running-chat']);
  await expect(host.importSignIn(host.ses, contents, [cookie(0, 'synthetic-new-0')], () => true)).rejects.toThrow('transfer_busy');
  expect(api.get).not.toHaveBeenCalled();
});

it('sends a signed-out sign-in click to ChatGPT login in the open ChatGPT tab, and only shows a signed-in browser', async () => {
  const { host, contents } = browserFixture('https://chatgpt.com/');
  host.startPromise = Promise.resolve();
  const navigate = vi.spyOn(host.control, 'navigate').mockImplementation(() => {});
  const show = vi.spyOn(host, 'show').mockResolvedValue(undefined);
  setCosBrowserSignedIn(false);
  await host.showSignIn();
  expect(navigate).toHaveBeenCalledExactlyOnceWith(contents.id, 'https://chatgpt.com/auth/login');
  setCosBrowserSignedIn(true);
  await host.showSignIn();
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(show).toHaveBeenCalledTimes(1);
});

it('tells its owner when the user puts a shown window away, never when the app hides it', () => {
  const onUserHide = vi.fn();
  const host = new CosBrowser({ preloadDir: 'unused', rendererUrl: () => null, rendererDir: 'unused', onUserHide }) as any;
  const windowId = host.model.createWindow({ type: 'normal', state: 'normal' });
  let visible = true;
  const base = { hide: vi.fn(() => { visible = false; }), isVisible: () => visible, isFocused: () => false };
  host.frames.set(windowId, { id: windowId, base, shown: true });
  // The extension or the app minimizing it is not the user closing it: no notice.
  host.hideWindow(windowId);
  expect(onUserHide).not.toHaveBeenCalled();
  // Closing a window already put away says nothing either.
  host.userHide(windowId);
  expect(onUserHide).not.toHaveBeenCalled();
  visible = true;
  host.frames.get(windowId).shown = true;
  host.userHide(windowId);
  expect(base.hide).toHaveBeenCalledTimes(2);
  expect(onUserHide).toHaveBeenCalledTimes(1);
});

it('keeps a window the user minimizes in the taskbar, and reports it minimized until restored (#1464)', () => {
  const onUserHide = vi.fn();
  const host = new CosBrowser({ preloadDir: 'unused', rendererUrl: () => null, rendererDir: 'unused', onUserHide }) as any;
  const windowId = host.model.createWindow({ type: 'normal', state: 'normal' });
  let maximized = false;
  const base = { hide: vi.fn(), isVisible: () => true, isFocused: () => false, isMaximized: () => maximized,
    isDestroyed: () => false, getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }) };
  host.frames.set(windowId, { id: windowId, base, toolbar: { setBounds: vi.fn() }, shown: true });
  host.userMinimize(windowId);
  // A minimized window stays where the user can restore it: not hidden, no "brought back from the tray" notice.
  expect(base.hide).not.toHaveBeenCalled();
  expect(onUserHide).not.toHaveBeenCalled();
  expect(host.frames.get(windowId).shown).toBe(true);
  expect(host.model.window(windowId)?.state).toBe('minimized');
  host.userRestore(windowId);
  expect(host.model.window(windowId)?.state).toBe('normal');
  maximized = true;
  host.userMinimize(windowId);
  host.userRestore(windowId);
  expect(host.model.window(windowId)?.state).toBe('maximized');
});

// The maintainer's idea (2026-10-14): let people choose where a minimized built-in browser goes.
it('hides a window the user minimizes to the tray when that is the chosen place, and keeps it in the taskbar otherwise', () => {
  let place: 'taskbar' | 'tray' = 'tray';
  const onUserHide = vi.fn();
  const host = new CosBrowser({ preloadDir: 'unused', rendererUrl: () => null, rendererDir: 'unused', onUserHide,
    minimizeTo: () => place }) as any;
  const windowId = host.model.createWindow({ type: 'normal', state: 'normal' });
  const base = { hide: vi.fn(), isVisible: () => true, isFocused: () => false, isMaximized: () => false,
    isDestroyed: () => false, getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }) };
  host.frames.set(windowId, { id: windowId, base, toolbar: { setBounds: vi.fn() }, shown: true });
  host.userMinimize(windowId);
  expect(base.hide).toHaveBeenCalledTimes(1);
  expect(onUserHide).toHaveBeenCalledTimes(1);
  expect(host.frames.get(windowId).shown).toBe(false);
  expect(host.model.window(windowId)?.state).toBe('minimized');

  place = 'taskbar';
  host.frames.get(windowId).shown = true;
  host.userMinimize(windowId);
  expect(base.hide).toHaveBeenCalledTimes(1);
  expect(host.frames.get(windowId).shown).toBe(true);
});

it('loads only web pages and the empty page into a tab, whatever the extension asks', () => {
  const { host, contents } = browserFixture('https://chatgpt.com/');
  for (const url of ['javascript:alert(1)', 'file:///C:/Windows/win.ini', 'chrome://settings', 'not a url']) host.control.navigate(contents.id, url);
  expect(contents.loadURL).not.toHaveBeenCalled();
  host.control.navigate(contents.id, 'https://chatgpt.com/c/abc');
  host.control.navigate(contents.id, 'about:blank');
  expect((contents.loadURL.mock.calls as unknown as string[][]).map(call => call[0])).toEqual(['https://chatgpt.com/c/abc', 'about:blank']);
});

it('opens a blank manual tab in its own window through the real tab owner', () => {
  const { host, contents } = browserFixture('https://chatgpt.com/');
  const windowId = host.model.tab(contents.id).windowId;
  const toolbar = Object.assign(host.frames.get(windowId).toolbar.webContents, { send: vi.fn(), focus: vi.fn() });
  host.toolbarAction(contents, 'new-tab', undefined);
  expect(native.panels).toHaveLength(0);
  host.toolbarAction(toolbar, 'new-tab', undefined);
  expect(native.panels).toHaveLength(1);
  const created = native.panels[0]!.webContents;
  expect(host.model.activeTab(windowId)).toBe(created.id);
  expect(host.model.tab(created.id)).toMatchObject({ pendingUrl: 'about:blank', active: true });
  expect(created.loadURL).toHaveBeenCalledExactlyOnceWith('about:blank');
  created.emit('did-navigate', {}, 'about:blank');
  expect(host.model.tab(created.id)).toMatchObject({ url: 'about:blank', active: true });
  expect(contents.loadURL).not.toHaveBeenCalled();
  expect(toolbar.send).toHaveBeenCalledWith('cos-browser:focus-address');
});

function keyboardFixture() {
  const host = new CosBrowser({ preloadDir: 'unused', rendererUrl: () => null, rendererDir: 'unused' }) as any;
  host.ses = { cookies: {} };
  const windowId = host.control.createWindow({ url: 'https://example.test/', focused: true, state: 'normal', type: 'normal' });
  const id = host.model.activeTab(windowId);
  const view = host.views.get(id);
  const frame = host.frames.get(windowId);
  const toolbar = frame.toolbar.webContents;
  const primary = { control: process.platform !== 'darwin', meta: process.platform === 'darwin' };
  function key(contents: EventEmitter, value: string, extra: object = {}) {
    const event = { preventDefault: vi.fn() };
    contents.emit('before-input-event', event, { type: 'keyDown', key: value, ...primary,
      alt: false, shift: false, isAutoRepeat: false, isComposing: false, ...extra });
    return event.preventDefault;
  }
  return { host, windowId, id, view, frame, toolbar, key };
}

it('routes primary L and T from the focused page and toolbar through their native window owner', () => {
  const { host, windowId, id, view, toolbar, key } = keyboardFixture();
  expect(key(view.webContents, 'l')).toHaveBeenCalledTimes(1);
  expect(toolbar.focus).toHaveBeenCalledTimes(1);
  expect(toolbar.send).toHaveBeenLastCalledWith('cos-browser:focus-address');
  expect(host.model.tabsOf(windowId)).toEqual([id]);
  expect(key(toolbar, 't')).toHaveBeenCalledTimes(1);
  const next = host.model.activeTab(windowId);
  expect(next).not.toBe(id);
  expect(host.model.tabsOf(windowId)).toEqual([id, next]);
  expect(host.views.get(next).webContents.loadURL).toHaveBeenCalledExactlyOnceWith('about:blank');
  expect(view.webContents.loadURL).toHaveBeenCalledExactlyOnceWith('https://example.test/');
  expect(toolbar.send).toHaveBeenLastCalledWith('cos-browser:focus-address');
  expect(key(host.views.get(next).webContents, 't', { isAutoRepeat: true })).not.toHaveBeenCalled();
  expect(host.model.tabsOf(windowId)).toHaveLength(2);
});

it('does not redirect unrelated input, background, hidden, detached or debugger-owned pages', () => {
  const { host, windowId, id, view, frame, toolbar, key } = keyboardFixture();
  const contents = view.webContents;
  for (const [value, extra] of [
    ['w', {}], ['ArrowLeft', { alt: true }], ['l', { shift: true }], ['t', { alt: true }],
    ['l', { control: true, meta: true }], ['l', { isComposing: true }], ['t', { type: 'keyUp' }]
  ] as const) expect(key(contents, value, extra)).not.toHaveBeenCalled();
  contents.isFocused.mockReturnValue(false);
  expect(key(contents, 't')).not.toHaveBeenCalled();
  contents.isFocused.mockReturnValue(true);
  frame.base.isFocused.mockReturnValue(false);
  expect(key(toolbar, 't')).not.toHaveBeenCalled();
  frame.base.isFocused.mockReturnValue(true);
  frame.base.isMinimized.mockReturnValue(true);
  expect(key(contents, 't')).not.toHaveBeenCalled();
  frame.base.isMinimized.mockReturnValue(false);
  view.getVisible.mockReturnValue(false);
  expect(key(contents, 't')).not.toHaveBeenCalled();
  view.getVisible.mockReturnValue(true);
  contents.debugger.isAttached = () => true;
  expect(key(contents, 't')).not.toHaveBeenCalled();
  contents.debugger.isAttached = () => false;
  const other = host.control.createTab(windowId, 'about:blank', { active: true });
  expect(key(contents, 't')).not.toHaveBeenCalled();
  expect(host.model.tabsOf(windowId)).toEqual([id, other]);
  host.control.closeTab(id);
  expect(key(contents, 't')).not.toHaveBeenCalled();
  expect(host.model.tabsOf(windowId)).toEqual([other]);
  expect(toolbar.focus).not.toHaveBeenCalled();
});

it('opens ordinary links only after the native menu action in the current owning tab', () => {
  const { host, contents } = browserFixture('https://example.test/');
  host.wire(contents);
  contents.emit('did-navigate', {}, 'https://example.test/');
  const windowId = host.model.tab(contents.id).windowId;
  const menu = (linkURL: string) => {
    contents.emit('context-menu', {}, { isEditable: false, selectionText: '', linkURL, mediaType: 'none', hasImageContents: false });
    return native.menu.mock.calls.at(-1)![0].find(item => item.label === 'Open link in new tab')?.click;
  };
  expect(menu('https://accounts.google.com/signin')).toBeUndefined();
  expect(menu('https://chatgpt.com/')).toBeUndefined();
  const stale = menu('https://example.test/stale');
  expect(stale).toBeTypeOf('function');
  contents.emit('did-start-navigation', {isMainFrame:true,isSameDocument:false,url:'https://example.test/'});
  contents.emit('did-navigate', {}, 'https://example.test/');
  stale?.();
  expect(native.panels).toHaveLength(0);
  const click = menu('https://example.test/new');
  expect(click).toBeTypeOf('function');
  expect(native.panels).toHaveLength(0);
  click?.();
  click?.();
  expect(native.panels).toHaveLength(1);
  const created = native.panels[0]!.webContents;
  expect(host.model.activeTab(windowId)).toBe(created.id);
  expect(created.loadURL).toHaveBeenCalledExactlyOnceWith('https://example.test/new');
});

it('routes manual address input only from the owning toolbar to its current active tab', () => {
  const { host, contents } = browserFixture('https://chatgpt.com/');
  const windowId = host.model.tab(contents.id).windowId;
  const toolbar = host.frames.get(windowId).toolbar.webContents;
  host.toolbarAction(contents, 'navigate', contents.id, 'https://example.test/');
  host.toolbarAction(toolbar, 'navigate', 999, 'https://example.test/');
  for (const input of ['javascript:alert(1)', 'file:///tmp/a', 'chrome://settings', 'data:text/html,x', 'about:config', 'https://', '', null, {}]) {
    host.toolbarAction(toolbar, 'navigate', contents.id, input);
  }
  expect(contents.loadURL).not.toHaveBeenCalled();
  host.toolbarAction(toolbar, 'navigate', contents.id, 'example.test/path');
  host.toolbarAction(toolbar, 'navigate', contents.id, 'two words');
  host.toolbarAction(toolbar, 'navigate', contents.id, 'about:blank');
  expect((contents.loadURL.mock.calls as unknown as string[][]).map(call => call[0])).toEqual([
    'https://example.test/path', 'https://www.google.com/search?q=two+words', 'about:blank'
  ]);
  host.model.addTab(42, windowId, { url: 'about:blank', active: true });
  host.toolbarAction(toolbar, 'navigate', contents.id, 'https://stale.test/');
  expect(contents.loadURL).toHaveBeenCalledTimes(3);
});

it('uses the existing sign-in handoff for a manually entered Google login and retires it when leaving', () => {
  const { host, contents } = browserFixture('https://chatgpt.com/');
  const toolbar = host.frames.get(host.model.tab(contents.id).windowId).toolbar.webContents;
  host.toolbarAction(toolbar, 'navigate', contents.id, 'https://accounts.google.com/v3/signin/identifier');
  expect(native.panels).toHaveLength(1);
  expect(contents.loadURL).toHaveBeenCalledExactlyOnceWith('https://chatgpt.com/auth/login');
  expect(host.signIn).not.toBeNull();
  host.toolbarAction(toolbar, 'navigate', contents.id, 'https://example.test/');
  expect(host.signIn).toBeNull();
  expect(native.panels[0]!.webContents.close).toHaveBeenCalled();
  expect(contents.loadURL).toHaveBeenLastCalledWith('https://example.test/');
});
