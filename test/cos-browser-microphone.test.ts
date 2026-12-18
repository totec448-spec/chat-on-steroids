import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ prompt: vi.fn() }));
vi.mock('electron', () => ({
  BaseWindow: class {}, BrowserWindow: class {}, WebContentsView: class {},
  app: { once: vi.fn(), userAgentFallback: 'Chromium' },
  dialog: { showMessageBox: native.prompt },
  nativeTheme: { shouldUseDarkColors: false },
  nativeImage: {}, session: {}, shell: {}
}));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ ui: { chatBrowser: 'cos' } }) }));
vi.mock('../src/main/browser.js', () => ({
  installedSignInBrowsers: () => [], openBrowserSignIn: vi.fn(), EXTERNAL_BROWSER_LABELS: {}
}));
const { CosBrowser } = await import('../src/main/cos-browser/host.js');
const url = 'https://chatgpt.com/c/test';
const origin = 'https://chatgpt.com';
const requestDetails = { isMainFrame: true, requestingUrl: url, securityOrigin: origin, mediaTypes: ['audio'] };
const checkDetails = { isMainFrame: true, requestingUrl: url, securityOrigin: origin, mediaType: 'audio' };

function fixture() {
  const host = new CosBrowser({ preloadDir: 'unused', rendererUrl: () => null, rendererDir: 'unused' }) as any;
  let request!: (contents: any, permission: string, callback: (answer: boolean) => void, details: any) => void;
  let check!: (contents: any, permission: string, origin: string, details: any) => boolean;
  const ses = {
    setPermissionRequestHandler: (handler: typeof request) => { request = handler; },
    setPermissionCheckHandler: (handler: typeof check) => { check = handler; },
    setUserAgent: vi.fn(), registerPreloadScript: vi.fn(),
    cookies: new EventEmitter(), serviceWorkers: new EventEmitter()
  };
  host.configure(ses);
  host.ses = ses;
  const windowId = host.model.createWindow({ type: 'normal', state: 'normal' });
  let visible = true;
  let minimized = false;
  const base = {
    isDestroyed: () => false, isVisible: () => visible, isMinimized: () => minimized,
    isFocused: () => true, isMaximized: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 900, height: 700 }),
    hide: () => { visible = false; }, destroy: vi.fn(), contentView: { removeChildView: vi.fn() }
  };
  const frame = { id: windowId, base, toolbar: { setBounds: vi.fn(), webContents: { isDestroyed: () => true, close: vi.fn() } }, shown: true };
  host.frames.set(windowId, frame);
  function addPage(id: number, active: boolean) {
    let pageUrl = url;
    let viewVisible = active;
    const contents = Object.assign(new EventEmitter(), {
      id, session: ses, getURL: () => pageUrl, isDestroyed: () => false,
      debugger: new EventEmitter(), setWindowOpenHandler: vi.fn(), close: vi.fn()
    });
    const view = {
      webContents: contents, setBounds: vi.fn(), getVisible: () => viewVisible,
      setVisible: (value: boolean) => { viewVisible = value; }
    };
    host.views.set(id, view);
    host.wire(contents);
    host.model.addTab(id, windowId, { url, active });
    host.model.navigationCommitted(id, url);
    host.model.loadingStopped(id);
    return { contents, setUrl: (value: string) => { pageUrl = value; } };
  }
  const { contents, setUrl } = addPage(41, true);
  return { host, contents, setUrl, addPage, base, frame, windowId,
    setVisible: (value: boolean) => { visible = value; },
    setMinimized: (value: boolean) => { minimized = value; },
    request: (details: any = requestDetails, sender = contents, permission = 'media') =>
      new Promise<boolean>(resolve => request(sender, permission, resolve, details)),
    check: (details: any = checkDetails, sender: any = contents, requestingOrigin = origin, permission = 'media') =>
      check(sender, permission, requestingOrigin, details) };
}

beforeEach(() => { native.prompt.mockReset(); });

it('requires explicit native consent, remembers only audio for the exact visible document and leaves nonmedia policy intact', async () => {
  const f = fixture();
  expect(f.check()).toBe(false);
  expect(native.prompt).not.toHaveBeenCalled();
  native.prompt.mockResolvedValueOnce({ response: 1 });
  expect(await f.request()).toBe(true);
  expect(native.prompt).toHaveBeenCalledExactlyOnceWith(f.base, expect.objectContaining({
    message: expect.stringContaining(origin), buttons: ['Deny', 'Allow microphone'], defaultId: 0, cancelId: 0
  }));
  expect(f.check()).toBe(true);
  expect(await f.request()).toBe(true);
  expect(native.prompt).toHaveBeenCalledTimes(1);
  expect(f.check({ ...checkDetails, mediaType: 'video' })).toBe(false);
  expect(f.check({}, null, origin, 'fullscreen')).toBe(true);
  expect(await f.request({}, f.contents, 'clipboard-sanitized-write')).toBe(true);
  expect(await f.request({}, f.contents, 'geolocation')).toBe(false);
});

it('shows the permission dialog in the interface language and preserves the exact origin and default denial', async () => {
  const { setMainTextTranslations } = await import('../src/main/main-texts.js');
  setMainTextTranslations({
    'Microphone permission': 'Mikrofon izni',
    'Allow {0} to use your microphone?': '{0} mikrofonunuzu kullanabilsin mi?',
    'New requests need consent again after navigation, switching tabs or hiding the window. Use the page to stop an ongoing microphone stream. Camera and screen sharing remain blocked.':
      'Yeni istekler için sayfa değiştiğinde, sekme değiştirildiğinde veya pencere gizlendiğinde yeniden izin gerekir. Etkin mikrofon akışını sayfadan durdurun. Kamera ve ekran paylaşımı engelli kalır.',
    'Deny': 'Reddet',
    'Allow microphone': 'Mikrofona izin ver'
  });
  try {
    const f = fixture();
    native.prompt.mockResolvedValueOnce({ response: 0 });
    expect(await f.request()).toBe(false);
    expect(native.prompt).toHaveBeenCalledExactlyOnceWith(f.base, expect.objectContaining({
      title: 'Mikrofon izni',
      message: origin + ' mikrofonunuzu kullanabilsin mi?',
      detail: expect.stringContaining('Kamera ve ekran paylaşımı engelli kalır.'),
      buttons: ['Reddet', 'Mikrofona izin ver'], defaultId: 0, cancelId: 0
    }));
    expect(f.check()).toBe(false);
  } finally {
    setMainTextTranslations({});
  }
});

it('denies cancellation, native errors and mismatched, unknown or unmanaged requests without prompting', async () => {
  const f = fixture();
  native.prompt.mockResolvedValueOnce({ response: 0 });
  expect(await f.request()).toBe(false);
  expect(f.check()).toBe(false);
  native.prompt.mockRejectedValueOnce(new Error('dialog unavailable'));
  expect(await f.request()).toBe(false);
  expect(f.check()).toBe(false);
  for (const details of [
    { ...requestDetails, isMainFrame: false },
    { ...requestDetails, mediaTypes: ['video'] },
    { ...requestDetails, mediaTypes: ['audio', 'video'] },
    { ...requestDetails, mediaTypes: [] },
    { ...requestDetails, mediaTypes: undefined },
    { ...requestDetails, securityOrigin: 'https://other.test' },
    { ...requestDetails, securityOrigin: undefined },
    { ...requestDetails, requestingUrl: origin + '/other' },
    { ...requestDetails, requestingUrl: 'http://chatgpt.com/c/test' }
  ]) expect(await f.request(details)).toBe(false);
  expect(await f.request(requestDetails, { ...f.contents })).toBe(false);
  expect(await f.request(requestDetails, f.contents, 'display-capture')).toBe(false);
  expect(native.prompt).toHaveBeenCalledTimes(2);
  f.setVisible(false);
  expect(await f.request()).toBe(false);
  f.setVisible(true);
  f.setMinimized(true);
  expect(await f.request()).toBe(false);
  expect(native.prompt).toHaveBeenCalledTimes(2);
});

it('rejects stale consent across same-origin navigation ABA, tab activation ABA, and browser retirement', async () => {
  for (const retire of [
    (f: ReturnType<typeof fixture>) => {
      f.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: origin + '/other' });
      f.setUrl(origin + '/other');
      f.contents.emit('did-navigate', {}, origin + '/other');
      f.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url });
      f.setUrl(url);
      f.contents.emit('did-navigate', {}, url);
      f.contents.emit('did-stop-loading');
    },
    (f: ReturnType<typeof fixture>) => {
      f.addPage(42, true);
      f.host.model.activate(f.contents.id);
    },
    (f: ReturnType<typeof fixture>) => { f.host.hideWindow(f.windowId); f.setVisible(true); f.frame.shown = true; },
    (f: ReturnType<typeof fixture>) => { f.host.control.closeTab(f.contents.id); },
    (f: ReturnType<typeof fixture>) => { f.host.stop(); }
  ]) {
    const f = fixture();
    let accept!: (answer: { response: number }) => void;
    native.prompt.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    const pending = f.request();
    expect(native.prompt).toHaveBeenCalled();
    const signal = native.prompt.mock.lastCall?.[1].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    expect(f.check()).toBe(false);
    // A pending permission is neither a grant nor permission to stack another prompt.
    expect(await f.request()).toBe(false);
    retire(f);
    expect(signal.aborted).toBe(true);
    accept({ response: 1 });
    expect(await pending).toBe(false);
    expect(f.check()).toBe(false);
  }
});

it('revokes a granted document when switching away and back or closing its renderer', async () => {
  const f = fixture();
  native.prompt.mockResolvedValueOnce({ response: 1 });
  expect(await f.request()).toBe(true);
  f.addPage(42, true);
  f.host.model.activate(f.contents.id);
  expect(f.check()).toBe(false);
  native.prompt.mockResolvedValueOnce({ response: 1 });
  expect(await f.request()).toBe(true);
  f.contents.emit('render-process-gone');
  expect(f.check()).toBe(false);
});

it('fences retirement between native acceptance and permission callback delivery', async () => {
  const f = fixture();
  let accept!: (answer: { response: number }) => void;
  native.prompt.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
  const pending = f.request();
  accept({ response: 1 });
  queueMicrotask(() => f.host.hideWindow(f.windowId));
  expect(await pending).toBe(false);
  expect(f.check()).toBe(false);
});

it('expires granted audio on same-document navigation and rejects check mismatches and hidden tabs', async () => {
  const f = fixture();
  native.prompt.mockResolvedValueOnce({ response: 1 });
  expect(await f.request()).toBe(true);
  for (const details of [
    { ...checkDetails, isMainFrame: false },
    { ...checkDetails, mediaType: 'unknown' },
    { ...checkDetails, mediaType: undefined },
    { ...checkDetails, securityOrigin: 'https://other.test' },
    { ...checkDetails, embeddingOrigin: 'https://other.test' },
    { ...checkDetails, requestingUrl: origin + '/other' }
  ]) expect(f.check(details)).toBe(false);
  // Native Electron permission-status queries carry the origin argument and may omit
  // securityOrigin while reporting the top-level origin as embeddingOrigin.
  expect(f.check({ ...checkDetails, securityOrigin: undefined, embeddingOrigin: origin + '/' }, f.contents, origin + '/')).toBe(true);
  expect(f.check({ ...checkDetails, securityOrigin: undefined, embeddingOrigin: origin, isMainFrame: false })).toBe(false);
  expect(f.check({ ...checkDetails, securityOrigin: undefined, embeddingOrigin: origin, requestingUrl: undefined })).toBe(false);
  expect(f.check({ ...checkDetails, securityOrigin: undefined, embeddingOrigin: origin }, f.contents, 'http://chatgpt.com')).toBe(false);
  expect(f.check(checkDetails, f.contents, 'https://other.test')).toBe(false);
  expect(f.check(checkDetails, null)).toBe(false);
  f.setVisible(false);
  expect(f.check()).toBe(false);
  f.setVisible(true);
  f.setUrl(url + '#new');
  f.contents.emit('did-navigate-in-page', {}, url + '#new', true);
  expect(f.check({ ...checkDetails, requestingUrl: url + '#new' })).toBe(false);
});
