/**
 * The CoS browser: app-owned Chromium windows that run the companion extension unchanged.
 *
 * The extension talks to the bridge exactly as it does from Chrome. Its tab and window
 * orchestration lands in `TabModel` through the worker preload and `chrome-api.ts`; this module
 * performs the native side of it with Electron windows and views and feeds every page event back
 * into the model. Windows belong to the app, so a window the extension keeps in the background is
 * simply never shown: nothing appears in a taskbar or dock on any platform.
 */
import { BaseWindow, BrowserWindow, Menu, WebContentsView, app, clipboard, dialog, nativeImage, session, shell, type NativeImage, type Session, type WebContents } from 'electron';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defaultAppearance, paletteTokens } from '../../shared/appearance.js';
import { getConfig } from '../config.js';
import { extensionDir } from '../extension-path.js';
import { logInfo, logWarn } from '../logger.js';
import { callChromeApi, type BrowserControl, type DebuggerTarget } from './chrome-api.js';
import { ExtensionWorkerLink, type WorkerRegistry } from './extension-worker.js';
import { CHATGPT_SESSION_COOKIE, cosBrowserSignedIn, setCosBrowserSignedIn, isGoogleSignIn } from './sign-in.js';
import { cosSignInTransfer, SignInTransferError, type SignInCookie } from './sign-in-transfer.js';
import { EXTERNAL_BROWSER_LABELS, installedSignInBrowsers, openBrowserSignIn, type ExternalChatBrowser } from '../browser.js';
import { opensInCosBrowser } from '../../shared/cos-browser-sites.js';
import { TabModel, WINDOW_ID_NONE, type ModelEvent, type WindowState } from './tab-model.js';
import { shownTheme } from '../theme.js';
import { pageContextMenuTemplate } from './page-context-menu.js';
import { manualNavigationUrl } from '../../shared/cos-browser-navigation.js';
import { mainText } from '../main-texts.js';

const PARTITION = 'persist:cos-browser';
/**
 * The toolbar's and sign-in card's own session. Chromium keeps zoom per origin and session: in the
 * app's default session these pages share an origin with the main window (the dev server), whose
 * zoom then scaled the bar and pushed the companion button under the caption controls.
 */
const UI_PARTITION = 'cos-browser-ui';
const TITLEBAR_HEIGHT = 40;
const TOOLBAR_HEIGHT = TITLEBAR_HEIGHT + 36;
const HOME_URL = 'https://chatgpt.com/';
const LOGIN_URL = 'https://chatgpt.com/auth/login';

/**
 * What the extension may load into a tab: web pages and the empty page. Only our own extension
 * reaches tabs.create/update, but file:, javascript: or chrome-like schemes have no use there.
 */
function loadable(url: string): boolean {
  if (url === 'about:blank') return true;
  try { return ['http:', 'https:'].includes(new URL(url).protocol); } catch { return false; }
}

/** How long the sign-in card's exit animation runs (cos-browser-sign-in.css `.leaving`). */
const SIGN_IN_EXIT_MS = 260;
/** How long the card shows that the sign-in arrived before it leaves. */
const SIGN_IN_DONE_MS = 1100;
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);
const FAVICON_LIMIT = 64 * 1024;
const FAVICON_CONCURRENT = 4;
const FAVICON_QUEUED = 16;
const FAVICON_TIMEOUT_MS = 5_000;

interface FaviconJob {
  source: string;
  session: Session;
  controller: AbortController;
  consumers: Set<WebContents>;
  started: boolean;
}

/** Retain only the bounded icon bytes; stop reading as soon as the budget is exceeded. */
async function boundedFavicon(response: Response, signal: AbortSignal): Promise<Buffer | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  let complete = false;
  let cancellation: Promise<void> | undefined;
  const cancel = () => {
    if (cancellation || complete) return;
    cancellation = reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) return null;
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) > FAVICON_LIMIT) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return null;
      if (done) { complete = true; return Buffer.concat(chunks, size); }
      if (value.byteLength > FAVICON_LIMIT - size) return null;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
    await cancellation;
  }
}
/** COS_BROWSER_TRACE=1 logs every extension call and event: names, ids and errors, never page content. */
const TRACE = process.env.COS_BROWSER_TRACE === '1';

function traceIds(args: unknown[]): string {
  return args.map(arg => typeof arg === 'number' ? String(arg)
    : arg && typeof arg === 'object' && 'tabId' in arg ? `tab ${String((arg as { tabId: unknown }).tabId)}`
      : arg && typeof arg === 'object' && 'id' in arg ? `#${String((arg as { id: unknown }).id)}`
        : typeof arg).join(', ');
}

interface Frame {
  id: number;
  base: BaseWindow;
  toolbar: WebContentsView;
  shown: boolean;
  /** The bar color the title bar overlay was last painted with. */
  overlay: string;
}

interface MicrophoneTarget {
  frame: Frame;
  url: string;
  origin: string;
}

interface MicrophoneConsent extends MicrophoneTarget {
  // Non-null until the native dialog settles. The entry itself fences late answers.
  pending: AbortController | null;
}

/** Accept only a canonical HTTPS security origin (Electron may include a trailing slash). */
function secureOrigin(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && (value === parsed.origin || value === parsed.origin + '/')
      ? parsed.origin : null;
  } catch { return null; }
}

/** What one window's toolbar draws. Built here, painted by src/renderer/cos-browser.ts. */
export interface CosBrowserToolbarState {
  tabs: Array<{ id: number; title: string; url: string; favicon: string | null; active: boolean; loading: boolean; working: boolean }>;
  navigation: { back: boolean; forward: boolean; loading: boolean };
  /** Whether the companion in this browser reaches the app; null before it was ever known. */
  connected: boolean | null;
  companionIcon: string | null;
  tokens: Record<string, string>;
  /** Room left for the system window controls drawn over the toolbar. */
  insets: { left: number; right: number };
}

/** The app's own palette: the sidebar color for the bar, the page color behind pages and panels. */
function themeTokens(surface: 'sidebar' | 'background'): Record<string, string> {
  const ui = getConfig().ui;
  const palette = (ui.appearance ?? defaultAppearance())[shownTheme(ui.theme)];
  return paletteTokens(palette[surface], palette.accent, palette.contrast);
}
const barTokens = () => themeTokens('sidebar');

/** What the Google sign-in panel draws. Built here, painted by src/renderer/cos-browser-sign-in.ts. */
export interface CosBrowserSignInState {
  /** `done`: the session arrived; the card confirms it for a moment, then leaves. */
  phase: 'choose' | 'waiting' | 'done';
  browsers: Array<{ id: ExternalChatBrowser; label: string; icon: string | null }>;
  /** The browser the outstanding request was opened in, while waiting. */
  browser: ExternalChatBrowser | null;
  /** Opening the browser is in flight: its buttons wait. */
  launching: boolean;
  /** Why the panel is back at the choice: the browser did not open, or the request ended. */
  notice: 'launch_failed' | 'ended' | null;
  /** The app's own mark, for the handoff between it and the chosen browser. */
  appIcon: string | null;
  language: string;
  tokens: Record<string, string>;
}
type SignInAction = 'choose' | 'reopen' | 'back' | 'cancel';

/**
 * One Google sign-in, drawn over the tab that went to Google until the session comes back from
 * the person's own browser. It owns no credential: the offer in `sign-in-transfer.ts` does.
 */
interface SignInPanel {
  contents: WebContents;
  view: WebContentsView;
  /** The frame the view is a child of; follows the tab when it moves to another window. */
  windowId: number;
  browsers: Array<{ id: ExternalChatBrowser; label: string; icon: string | null; executable: string }>;
  phase: CosBrowserSignInState['phase'];
  browser: ExternalChatBrowser | null;
  offerId: string | null;
  launching: boolean;
  notice: CosBrowserSignInState['notice'];
  expiry: ReturnType<typeof setTimeout> | null;
}

/** The conversation a ChatGPT tab shows, from its `/c/<id>` path. */
function conversationOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== 'chatgpt.com' && parsed.hostname !== 'chat.openai.com') return null;
    return /^\/(?:g\/[^/]+\/)?c\/([0-9a-z-]+)/i.exec(parsed.pathname)?.[1] ?? null;
  } catch { return null; }
}

/** macOS draws its traffic lights at the left of a hidden title bar; Windows and Linux draw caption buttons at the right. */
const WINDOW_CONTROLS = process.platform === 'darwin' ? { left: 78, right: 8 } : { left: 8, right: 138 };

/** Chromium's own user agent: some sign-in providers refuse one that names an embedder. */
function chromiumUserAgent(agent: string): string {
  return agent.replace(/\s(?:Electron|chat-on-steroids|Chat On Steroids)\/\S+/gi, '');
}

/**
 * An installed browser's icon. On macOS 27, Electron's app.getFileIcon ends the whole app
 * (SIGTRAP on a worker thread, for any path), so macOS asks Quick Look for the app bundle's
 * icon instead; other systems keep the file icon.
 */
export function browserIcon(executable: string, platform: NodeJS.Platform = process.platform): Promise<NativeImage> {
  if (platform !== 'darwin') return app.getFileIcon(executable, { size: 'large' });
  const bundle = executable.match(/^(.*?\.app)(?:\/|$)/)?.[1];
  if (!bundle) return Promise.reject(new Error(`${executable} is not inside an app bundle`));
  return nativeImage.createThumbnailFromPath(bundle, { width: 64, height: 64 });
}

export class CosBrowser {
  private ses: Session | null = null;
  private extensionId = '';
  // Before `control`, which reads it: field initializers run in declaration order.
  private readonly model = new TabModel(event => this.onModelEvent(event));
  private readonly frames = new Map<number, Frame>();
  private readonly views = new Map<number, WebContentsView>();
  private readonly microphoneConsent = new Map<WebContents, MicrophoneConsent>();
  private link: ExtensionWorkerLink | null = null;
  /** The session outlives a stop: its preload and listeners are installed once per process. */
  private configured: Session | null = null;
  private readonly listeners = new Set<() => void>();
  private popup: BrowserWindow | null = null;
  private readonly favicons = new Map<number, string>();
  /** Favicons as data URLs by source URL: the toolbar has no network access of its own. */
  private readonly faviconCache = new Map<string, string | null>();
  /** One shared fetch per source, with exact contents as consumers and a bounded pending queue. */
  private readonly faviconJobs = new Map<string, FaviconJob>();
  private readonly faviconRequests = new Map<WebContents, FaviconJob>();
  private readonly faviconNavigating = new Set<WebContents>();
  private activeFaviconJobs = 0;
  private appConnected: boolean | null = null;
  /** ChatGPT conversations with a turn open right now, from the app's recorder. */
  private generating: ReadonlySet<string> = new Set();
  private companionIcon: string | null = null;
  private stopping = false;
  /** Set once the app quits: a window must close then, never hide and hold the quit back. */
  private quitting = false;
  /** Tabs whose debugger the extension itself detached: Chrome reports no onDetach for those. */
  private readonly detaching = new Set<number>();
  private startPromise: Promise<void> | null = null;
  private signIn: SignInPanel | null = null;
  private browserEpoch = 0;
  private importingSignIn = false;

  constructor(private readonly assets: {
    preloadDir: string; rendererUrl: () => string | null; rendererDir: string;
    /** The user closed or minimized a shown window: it hides to the tray and goes on running. */
    onUserHide?: () => void;
    /** Where a window the user minimizes goes: the taskbar or Dock (default), or the tray. */
    minimizeTo?: () => 'taskbar' | 'tray';
  }) {
    cosSignInTransfer.onChange(change => this.signInEnded(change));
  }

  running(): boolean {
    return this.ses !== null && !this.stopping;
  }

  /**
   * Whether these contents are pages of this browser: they navigate and follow redirects as in any
   * browser (every sign-in is a chain of them), so the app-wide no-navigation guard skips them.
   */
  browses(contents: WebContents): boolean {
    return this.configured !== null && contents.session === this.configured;
  }

  /** Whether any CoS browser window is on screen. */
  visible(): boolean {
    return [...this.frames.values()].some(frame => frame.shown);
  }

  /** The bridge's view of the companion; shown as the dot on the toolbar's companion button. */
  setAppConnected(connected: boolean): void {
    if (this.appConnected === connected) return;
    this.appConnected = connected;
    for (const id of this.frames.keys()) this.paintToolbar(id);
  }

  /** Which conversations are answering; their tabs show the working pulse. */
  setGeneratingConversations(ids: ReadonlySet<string>): void {
    if (ids.size === this.generating.size && [...ids].every(id => this.generating.has(id))) return;
    this.generating = new Set(ids);
    for (const id of this.frames.keys()) this.paintToolbar(id);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Loads the extension into the browser's own session. Idempotent while running. */
  start(): Promise<void> {
    this.startPromise ??= this.boot().catch(error => {
      this.startPromise = null;
      throw error;
    });
    return this.startPromise;
  }

  private async boot(): Promise<void> {
    const dir = extensionDir();
    if (!dir) throw new Error('The CoS browser needs the bundled extension folder, which is missing from this installation.');
    this.stopping = false;
    this.browserEpoch++;
    const ses = session.fromPartition(PARTITION);
    this.configure(ses);
    this.ses = ses;
    const extension = await ses.extensions.loadExtension(dir);
    this.extensionId = extension.id;
    try { this.companionIcon = `data:image/png;base64,${readFileSync(path.join(dir, 'icons', 'icon32.png')).toString('base64')}`; }
    catch { this.companionIcon = null; }
    this.link = new ExtensionWorkerLink(ses.serviceWorkers as unknown as WorkerRegistry, `chrome-extension://${extension.id}/`,
      (name, args) => this.answer(name, args), logWarn);
    // Chrome tells an extension the browser started; Electron loads it without that event, and
    // the companion first looks for the app on it.
    this.toWorker('runtime.onStartup', []);
    logInfo(`cos browser: started with extension ${extension.version} from ${dir}`);
    void this.readSignIn(ses);
    this.notify();
  }

  /** Setup's first step is done once ChatGPT has a session in this browser. */
  private async readSignIn(ses: Session): Promise<void> {
    if (this.importingSignIn) return;
    const epoch = this.browserEpoch;
    try {
      const cookies = await ses.cookies.get({ url: HOME_URL });
      if (this.ses === ses && epoch === this.browserEpoch && !this.importingSignIn) {
        setCosBrowserSignedIn(cookies.some(cookie => CHATGPT_SESSION_COOKIE.test(cookie.name)));
      }
    } catch {
      logWarn('cos browser: could not read the ChatGPT sign-in');
    }
  }

  private configure(ses: Session): void {
    if (this.configured === ses) return;
    this.configured = ses;
    app.once('before-quit', () => { this.quitting = true; });
    ses.setUserAgent(chromiumUserAgent(app.userAgentFallback));
    ses.setPermissionRequestHandler((contents, permission, callback, details) => {
      if (permission !== 'media') { callback(ALLOWED_PERMISSIONS.has(permission)); return; }
      const media = details as Electron.MediaAccessPermissionRequest;
      if (media.mediaTypes?.length !== 1 || media.mediaTypes[0] !== 'audio') { callback(false); return; }
      void this.requestMicrophone(ses, contents, media).then(consent => {
        // The native callback is a separate microtask from the dialog continuation.
        callback(!!consent && this.hasMicrophoneConsent(ses, contents, media, consent));
      }, () => callback(false));
    });
    ses.setPermissionCheckHandler((contents, permission, origin, details) => {
      if (permission !== 'media') return ALLOWED_PERMISSIONS.has(permission);
      // Electron's permission-status query can omit securityOrigin and include the same
      // embeddingOrigin for a main frame; getUserMedia's check includes securityOrigin.
      const requested = secureOrigin(origin);
      if (details.mediaType !== 'audio' || !requested ||
          (details.securityOrigin !== undefined && secureOrigin(details.securityOrigin) !== requested) ||
          (details.embeddingOrigin !== undefined && secureOrigin(details.embeddingOrigin) !== requested)) return false;
      return this.hasMicrophoneConsent(ses, contents, { ...details, securityOrigin: requested });
    });
    ses.registerPreloadScript({ type: 'service-worker', filePath: path.join(this.assets.preloadDir, 'cos-browser-worker.js') });
    // Signing in or out of ChatGPT, read again from the jar rather than from the one event: the
    // session cookie comes in numbered chunks, and replacing one removes it before setting it.
    ses.cookies.on('changed', (_event, cookie) => {
      if (/(^|\.)chatgpt\.com$/.test(cookie.domain ?? '') && CHATGPT_SESSION_COOKIE.test(cookie.name)) void this.readSignIn(ses);
    });
    ses.serviceWorkers.on('running-status-changed', ({ versionId, runningStatus }) => {
      if (TRACE) logInfo(`cos browser trace: worker ${versionId} ${runningStatus}`);
      this.link?.statusChanged(versionId, runningStatus);
    });
    if (TRACE) {
      ses.serviceWorkers.on('console-message', (_event, details) => {
        logInfo(`cos browser trace: worker console ${details.level ?? ''}: ${String(details.message).slice(0, 400)}`);
      });
    }
  }

  /** Only the selected, exposed page of a running browser can request or reuse microphone access. */
  private microphoneTarget(ses: Session, contents: WebContents | null,
    details: { isMainFrame: boolean; requestingUrl?: string; securityOrigin?: string }): MicrophoneTarget | null {
    if (!this.running() || this.ses !== ses || !contents || contents.isDestroyed() || contents.session !== ses ||
        details.isMainFrame !== true || this.signIn?.contents === contents) return null;
    const view = this.views.get(contents.id);
    const tab = this.model.tab(contents.id);
    if (view?.webContents !== contents || !tab?.active || tab.pendingUrl !== undefined) return null;
    const frame = this.frames.get(tab.windowId);
    if (!frame?.shown || frame.base.isDestroyed() || !frame.base.isVisible() || frame.base.isMinimized() || !view.getVisible()) return null;
    const origin = secureOrigin(details.securityOrigin);
    const url = contents.getURL();
    if (!origin || url !== tab.url || details.requestingUrl !== url) return null;
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password && parsed.origin === origin
        ? { frame, url, origin } : null;
    } catch { return null; }
  }

  private hasMicrophoneConsent(ses: Session, contents: WebContents | null,
    details: { isMainFrame: boolean; requestingUrl?: string; securityOrigin?: string }, expected?: MicrophoneConsent): boolean {
    const target = this.microphoneTarget(ses, contents, details);
    const consent = contents && this.microphoneConsent.get(contents);
    return !!target && !!consent && (!expected || consent === expected) && consent.pending === null &&
      consent.frame === target.frame && consent.url === target.url && consent.origin === target.origin;
  }

  private async requestMicrophone(ses: Session, contents: WebContents, details: Electron.MediaAccessPermissionRequest): Promise<MicrophoneConsent | null> {
    const target = this.microphoneTarget(ses, contents, details);
    if (!target) return null;
    const previous = this.microphoneConsent.get(contents);
    if (previous?.frame === target.frame && previous.url === target.url && previous.origin === target.origin) {
      return previous.pending === null ? previous : null;
    }
    this.revokeMicrophone(contents);
    // Do not allow competing pages to stack native permission prompts.
    if ([...this.microphoneConsent.values()].some(consent => consent.pending !== null)) return null;
    const pending = new AbortController();
    const consent: MicrophoneConsent = { ...target, pending };
    this.microphoneConsent.set(contents, consent);
    try {
      const { response } = await dialog.showMessageBox(target.frame.base, {
        type: 'question', title: mainText('Microphone permission'),
        message: mainText('Allow {0} to use your microphone?').replace('{0}', () => target.origin),
        detail: mainText('New requests need consent again after navigation, switching tabs or hiding the window. Use the page to stop an ongoing microphone stream. Camera and screen sharing remain blocked.'),
        buttons: [mainText('Deny'), mainText('Allow microphone')], defaultId: 0, cancelId: 0, signal: pending.signal
      });
      const current = this.microphoneTarget(ses, contents, details);
      if (response !== 1 || pending.signal.aborted || this.microphoneConsent.get(contents) !== consent ||
          current?.frame !== target.frame || current.url !== target.url || current.origin !== target.origin) return null;
      consent.pending = null;
      return consent;
    } finally {
      // A failed or stale prompt must never delete a replacement decision.
      if (consent.pending && this.microphoneConsent.get(contents) === consent) this.microphoneConsent.delete(contents);
    }
  }

  private revokeMicrophone(contents: WebContents): void {
    const consent = this.microphoneConsent.get(contents);
    this.microphoneConsent.delete(contents);
    consent?.pending?.abort();
  }

  private revokeWindowMicrophones(id: number): void {
    for (const [contents, consent] of this.microphoneConsent) {
      if (consent.frame.id === id) this.revokeMicrophone(contents);
    }
  }

  /** One `chrome.*` call from the extension worker. */
  private async answer(name: string, args: unknown): Promise<unknown> {
    const label = TRACE ? `${name}(${Array.isArray(args) ? traceIds(args) : ''})` : '';
    const late = TRACE ? setTimeout(() => logWarn(`cos browser trace: ${label} still pending after 10 s`), 10_000) : null;
    try {
      const reply = await callChromeApi(this.control, name, args);
      if (TRACE) logInfo(`cos browser trace: ${label} ${reply.ok ? 'ok' : `failed: ${reply.message}`}`);
      return reply;
    } finally {
      if (late) clearTimeout(late);
    }
  }

  /** Closes every window and unloads the extension. Chats in it end, as when Chrome quits. */
  stop(): void {
    if (!this.ses) return;
    this.stopping = true;
    this.browserEpoch++;
    for (const job of this.faviconJobs.values()) this.cancelFaviconJob(job);
    this.faviconNavigating.clear();
    this.faviconCache.clear();
    this.favicons.clear();
    for (const contents of this.microphoneConsent.keys()) this.revokeMicrophone(contents);
    this.closeSignIn();
    cosSignInTransfer.cancel();
    for (const id of [...this.frames.keys()]) this.control.closeWindow(id);
    this.popup?.destroy();
    this.popup = null;
    this.link?.close();
    this.link = null;
    try { if (this.extensionId) this.ses.extensions.removeExtension(this.extensionId); } catch { /* already gone */ }
    this.ses = null;
    this.startPromise = null;
    setCosBrowserSignedIn(null);
    logInfo('cos browser: stopped');
    this.notify();
  }

  /**
   * Opens a URL the app chose. `reveal` is for an explicit user action such as "open this chat":
   * the window comes forward. Anything else opens in a background window that stays hidden.
   */
  async open(url: string, options: { reveal: boolean }): Promise<void> {
    await this.start();
    if (options.reveal) {
      const existing = this.model.query({}).find(tab => tab.url === url || tab.pendingUrl === url);
      if (existing) {
        this.model.activate(existing.id);
        this.showWindow(existing.windowId, true);
        return;
      }
      const windowId = this.frames.has(this.model.lastFocusedWindow()) ? this.model.lastFocusedWindow() : null;
      if (windowId === null) this.control.createWindow({ url, focused: true, state: 'normal', type: 'normal' });
      else { this.control.createTab(windowId, url, { active: true }); this.showWindow(windowId, true); }
      return;
    }
    this.control.createWindow({ url, focused: false, state: 'minimized', type: 'normal' });
  }

  /** Tray "Show browser": the last used window, or a new one on ChatGPT for signing in. */
  async show(): Promise<void> {
    await this.start();
    const windowId = this.frames.has(this.model.lastFocusedWindow()) ? this.model.lastFocusedWindow() : [...this.frames.keys()].at(-1);
    if (windowId === undefined) this.control.createWindow({ url: HOME_URL, focused: true, state: 'normal', type: 'normal' });
    else this.showWindow(windowId, true);
  }

  /**
   * Setup's and the chat's "Sign in": straight to ChatGPT's login, not its signed-out home. A
   * ChatGPT tab already open is reused, so repeated clicks do not stack tabs.
   */
  async showSignIn(): Promise<void> {
    await this.start();
    if (cosBrowserSignedIn() === true) return this.show();
    const tab = this.model.query({}).find(candidate => /^https:\/\/(chatgpt\.com|auth\.openai\.com)\//.test(candidate.url || candidate.pendingUrl || ''));
    if (!tab) { this.control.createWindow({ url: LOGIN_URL, focused: true, state: 'normal', type: 'normal' }); return; }
    this.control.navigate(tab.id, LOGIN_URL);
    this.model.activate(tab.id);
    this.showWindow(tab.windowId, true);
  }

  /** Tray "Hide browser": every window leaves the screen; its pages keep running. */
  hide(): void {
    for (const id of this.frames.keys()) this.hideWindow(id);
  }

  // ---- extension worker ----------------------------------------------------------------------

  private toWorker(name: string, args: unknown[]): void {
    if (TRACE && name !== 'debugger.onEvent') {
      const change = name === 'tabs.onUpdated' ? ` ${JSON.stringify(Object.keys(args[1] as object))}` : '';
      logInfo(`cos browser trace: event ${name}(${traceIds(args.slice(0, 1))})${change}`);
    }
    this.link?.send(name, args);
  }

  // ---- model ---------------------------------------------------------------------------------

  private onModelEvent(event: ModelEvent): void {
    if (this.stopping) return;
    this.toWorker(event.name, event.args);
    if (event.name === 'tabs.onActivated') this.layout(event.args[0].windowId);
    if (event.name === 'windows.onRemoved') this.destroyFrame(event.args[0]);
    const windowId = event.name.startsWith('tabs.') ? this.windowOfEvent(event) : null;
    if (windowId !== null) this.paintToolbar(windowId);
  }

  private windowOfEvent(event: ModelEvent): number | null {
    switch (event.name) {
      case 'tabs.onCreated': return event.args[0].windowId;
      case 'tabs.onUpdated': return event.args[2].windowId;
      case 'tabs.onActivated': return event.args[0].windowId;
      case 'tabs.onMoved': return event.args[1].windowId;
      case 'tabs.onAttached': return event.args[1].newWindowId;
      case 'tabs.onDetached': return event.args[1].oldWindowId;
      case 'tabs.onRemoved': return event.args[1].windowId;
      default: return null;
    }
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  // ---- windows -------------------------------------------------------------------------------

  private createFrame(id: number): Frame {
    const tokens = barTokens();
    const base = new BaseWindow({
      width: 1180, height: 820, minWidth: 480, minHeight: 360, show: false, title: 'Chat On Steroids browser',
      backgroundColor: tokens['--page'],
      // The tab strip is the title bar, as in the app's own window: no native title row above it.
      titleBarStyle: 'hidden',
      ...(process.platform === 'darwin'
        ? { trafficLightPosition: { x: 14, y: 13 } }
        : { titleBarOverlay: { color: tokens['--page']!, symbolColor: tokens['--ink']!, height: TITLEBAR_HEIGHT } })
    });
    if (process.platform !== 'darwin') base.removeMenu();
    const toolbar = new WebContentsView({
      webPreferences: {
        partition: UI_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true,
        preload: path.join(this.assets.preloadDir, 'cos-browser.js')
      }
    });
    // The bar's own color before its page paints, never a white strip.
    toolbar.setBackgroundColor(tokens['--page']!);
    toolbar.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    toolbar.webContents.on('will-navigate', event => event.preventDefault());
    toolbar.webContents.on('did-finish-load', () => this.paintToolbar(id));
    base.contentView.addChildView(toolbar);
    const frame: Frame = { id, base, toolbar, shown: false, overlay: tokens['--page']! };
    this.frames.set(id, frame);
    toolbar.webContents.on('before-input-event', (event, input) => this.navigationShortcut(id, toolbar.webContents, event, input));
    this.loadPage(toolbar.webContents, 'cos-browser.html');
    base.on('resize', () => this.layout(id));
    base.on('focus', () => this.model.focusWindow(id));
    base.on('blur', () => {
      if (![...this.frames.values()].some(other => other.base.isFocused())) this.model.focusWindow(WINDOW_ID_NONE);
    });
    // The window belongs to the tray: closing it hides it, and its chats go on.
    base.on('close', event => {
      if (this.stopping || this.quitting) return;
      event.preventDefault();
      this.userHide(id);
    });
    // Minimizing is the ordinary kind by default: the window stays in the taskbar or Dock to be
    // restored from there (#1464). People who prefer the tray choose that in Settings.
    base.on('minimize', () => this.userMinimize(id));
    base.on('restore', () => this.userRestore(id));
    this.layout(id);
    return frame;
  }

  /** One of the app's own pages, from the dev server or beside the bundle. */
  private loadPage(contents: WebContents, file: string): void {
    const rendererUrl = this.assets.rendererUrl();
    void (rendererUrl
      ? contents.loadURL(new URL(file, rendererUrl.endsWith('/') ? rendererUrl : `${rendererUrl}/`).toString())
      : contents.loadFile(path.join(this.assets.rendererDir, file))).catch(() => undefined);
  }

  private destroyFrame(id: number): void {
    const frame = this.frames.get(id);
    if (!frame) return;
    this.revokeWindowMicrophones(id);
    this.frames.delete(id);
    frame.toolbar.webContents.close();
    if (!frame.base.isDestroyed()) frame.base.destroy();
    this.notify();
  }

  private showWindow(id: number, focus: boolean): void {
    const frame = this.frames.get(id);
    if (!frame) return;
    if (frame.base.isMinimized()) frame.base.restore();
    if (focus) frame.base.show(); else frame.base.showInactive();
    if (focus) {
      frame.base.focus();
      // Keys go to the page the user came for, not to the toolbar's first button.
      const active = this.model.activeTab(id);
      if (active !== null) this.views.get(active)?.webContents.focus();
    }
    frame.shown = true;
    this.model.setWindowState(id, frame.base.isMaximized() ? 'maximized' : 'normal');
    this.layout(id);
    this.notify();
  }

  /** The user minimized the window: the extension sees it minimized; it stays shown in the taskbar unless the tray is chosen. */
  private userMinimize(id: number): void {
    if (!this.frames.has(id)) return;
    this.revokeWindowMicrophones(id);
    if (this.assets.minimizeTo?.() === 'tray') return this.userHide(id);
    this.model.setWindowState(id, 'minimized');
    this.notify();
  }

  private userRestore(id: number): void {
    const frame = this.frames.get(id);
    if (!frame) return;
    this.model.setWindowState(id, frame.base.isMaximized() ? 'maximized' : 'normal');
    this.layout(id);
    this.notify();
  }

  private userHide(id: number): void {
    const frame = this.frames.get(id);
    const shown = frame !== undefined && (frame.shown || frame.base.isVisible());
    this.hideWindow(id);
    if (shown) this.assets.onUserHide?.();
  }

  private hideWindow(id: number): void {
    const frame = this.frames.get(id);
    if (!frame || (!frame.shown && !frame.base.isVisible())) return;
    this.revokeWindowMicrophones(id);
    frame.base.hide();
    frame.shown = false;
    this.model.setWindowState(id, 'minimized');
    if (frame.base.isFocused() || this.model.lastFocusedWindow() === id) this.model.focusWindow(WINDOW_ID_NONE);
    this.notify();
  }

  private layout(id: number): void {
    const frame = this.frames.get(id);
    if (!frame || frame.base.isDestroyed()) return;
    const { width, height } = frame.base.getContentBounds();
    frame.toolbar.setBounds({ x: 0, y: 0, width, height: TOOLBAR_HEIGHT });
    const active = this.model.activeTab(id);
    for (const tabId of this.model.tabsOf(id)) {
      const view = this.views.get(tabId);
      if (!view) continue;
      if (tabId !== active || this.signIn?.contents === view.webContents) this.revokeMicrophone(view.webContents);
      view.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width, height: Math.max(0, height - TOOLBAR_HEIGHT) });
      view.setVisible(tabId === active);
    }
    // The sign-in panel covers its own tab only: switching tabs shows the others as they are.
    const panel = this.signIn;
    if (panel && panel.windowId === id) {
      panel.view.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width, height: Math.max(0, height - TOOLBAR_HEIGHT) });
      panel.view.setVisible(panel.contents.id === active);
    }
  }

  private paintToolbar(id: number): void {
    const frame = this.frames.get(id);
    if (!frame || frame.toolbar.webContents.isDestroyed()) return;
    const activeId = this.model.activeTab(id);
    const tabs = this.model.tabsOf(id).map(tabId => {
      const tab = this.model.tab(tabId)!;
      const url = tab.pendingUrl || tab.url || '';
      return {
        id: tab.id, title: tab.title || (url === 'about:blank' ? '' : url) || 'New tab', url,
        favicon: this.favicons.get(tabId) ?? null, active: tab.active, loading: tab.status === 'loading',
        // Answering, or being sent to: the companion holds a tab's debugger while it sends.
        working: this.generating.has(conversationOf(tab.url) ?? '') || this.views.get(tabId)?.webContents.debugger.isAttached() === true
      };
    });
    const history = activeId === null ? null : this.views.get(activeId)?.webContents.navigationHistory;
    const tokens = barTokens();
    const state: CosBrowserToolbarState = {
      tabs,
      navigation: {
        back: history?.canGoBack() === true, forward: history?.canGoForward() === true,
        loading: tabs.find(tab => tab.active)?.loading === true
      },
      connected: this.appConnected, companionIcon: this.companionIcon, tokens, insets: WINDOW_CONTROLS
    };
    frame.toolbar.webContents.send('cos-browser:state', state);
    if (frame.base.isDestroyed()) return;
    const active = tabs.find(tab => tab.active);
    frame.base.setTitle(active ? `${active.title} — Chat On Steroids browser` : 'Chat On Steroids browser');
    if (process.platform !== 'darwin' && frame.overlay !== tokens['--page']) {
      frame.overlay = tokens['--page']!;
      frame.base.setTitleBarOverlay({ color: tokens['--page']!, symbolColor: tokens['--ink']!, height: TITLEBAR_HEIGHT });
    }
  }

  private focusAddress(frame: Frame): void {
    frame.toolbar.webContents.focus();
    frame.toolbar.webContents.send('cos-browser:focus-address');
  }

  /** Native window-local shortcuts only; page scripts cannot invoke a toolbar action. */
  private navigationShortcut(windowId: number | undefined, contents: WebContents, event: Electron.Event, input: Electron.Input): void {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.isComposing || input.alt || input.shift ||
        (process.platform === 'darwin' ? !input.meta || input.control : !input.control || input.meta)) return;
    const key = input.key.toLowerCase();
    if (key !== 'l' && key !== 't') return;
    const frame = windowId === undefined ? undefined : this.frames.get(windowId);
    if (!this.running() || this.quitting || !frame?.shown || frame.base.isDestroyed() || !frame.base.isVisible() ||
        frame.base.isMinimized() || !frame.base.isFocused() || contents.isDestroyed() || !contents.isFocused()) return;
    const toolbar = frame.toolbar.webContents;
    if (toolbar.isDestroyed() || !frame.toolbar.getVisible()) return;
    const activeId = this.model.activeTab(frame.id);
    if (contents !== toolbar) {
      const view = this.views.get(contents.id);
      // A hidden, moved, covered or debugger-driven page must never redirect input to the toolbar.
      if (activeId !== contents.id || view?.webContents !== contents || !view.getVisible() ||
          this.signIn?.contents === contents || contents.debugger.isAttached()) return;
    }
    if (key === 'l' && activeId === null) return;
    event.preventDefault();
    if (key === 't') this.toolbarAction(toolbar, 'new-tab', undefined);
    else this.focusAddress(frame);
  }

  /** Toolbar actions, accepted only from this window's own toolbar and for its own tabs. */
  toolbarAction(sender: WebContents, action: string, tabId: unknown, input?: unknown): void {
    const frame = [...this.frames.values()].find(candidate => candidate.toolbar.webContents === sender);
    if (!frame) return;
    if (action === 'extension') { this.openExtensionPopup(frame); return; }
    if (action === 'new-tab') {
      this.control.createTab(frame.id, 'about:blank', { active: true });
      this.focusAddress(frame);
      return;
    }
    if (typeof tabId !== 'number' || this.model.tab(tabId)?.windowId !== frame.id) return;
    if (action === 'navigate') {
      // A state update may have switched tabs since the user began entering the address.
      if (this.model.activeTab(frame.id) !== tabId) return;
      const url = manualNavigationUrl(input);
      const contents = this.views.get(tabId)?.webContents;
      if (!url || !contents || contents.isDestroyed()) return;
      if (isGoogleSignIn(url)) { this.googleSignIn(contents); return; }
      if (this.signIn?.contents === contents) this.closeSignIn();
      this.control.navigate(tabId, url);
      return;
    }
    if (action === 'activate') this.model.activate(tabId);
    else if (action === 'close') this.control.closeTab(tabId);
    else if (action === 'reload') this.control.reload(tabId, false);
    else if (action === 'stop') {
      const contents = this.views.get(tabId)?.webContents;
      if (contents) { this.retireFavicon(contents, false); contents.stop(); }
    }
    else if (action === 'back') this.views.get(tabId)?.webContents.navigationHistory.goBack();
    else if (action === 'forward') this.views.get(tabId)?.webContents.navigationHistory.goForward();
  }

  /** The extension's action popup, as Chrome shows it under the toolbar button. */
  private openExtensionPopup(frame: Frame): void {
    if (!this.ses || !this.extensionId) return;
    this.popup?.destroy();
    const bounds = frame.base.getContentBounds();
    const popup = new BrowserWindow({
      parent: frame.base, x: bounds.x + bounds.width - 396, y: bounds.y + TITLEBAR_HEIGHT, width: 380, height: 540,
      frame: false, resizable: false, minimizable: false, maximizable: false, skipTaskbar: true, show: false,
      webPreferences: { session: this.ses, contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    this.popup = popup;
    popup.on('blur', () => { if (!popup.isDestroyed()) popup.destroy(); });
    popup.on('closed', () => { if (this.popup === popup) this.popup = null; });
    popup.webContents.setWindowOpenHandler(({ url }) => { void shell.openExternal(url); return { action: 'deny' }; });
    // The companion's own page, not a website: it stays put, as the app-wide guard keeps every other.
    popup.webContents.on('will-navigate', event => event.preventDefault());
    popup.webContents.on('will-redirect', event => event.preventDefault());
    popup.once('ready-to-show', () => popup.show());
    void popup.loadURL(`chrome-extension://${this.extensionId}/popup.html`).catch(() => undefined);
  }

  // ---- tabs ----------------------------------------------------------------------------------

  private wire(contents: WebContents): void {
    const id = contents.id;
    contents.on('before-input-event', (event, input) => this.navigationShortcut(this.model.tab(id)?.windowId, contents, event, input));
    let menuGeneration = 0;
    const externalSignIn = (event: Electron.Event & { isMainFrame?: boolean }, url: string) => {
      if (event.isMainFrame === false || !isGoogleSignIn(url)) return;
      event.preventDefault();
      this.googleSignIn(contents);
    };
    contents.on('will-navigate', externalSignIn);
    contents.on('will-redirect', externalSignIn);
    contents.on('did-start-navigation', details => {
      if (details.isMainFrame) { menuGeneration++; this.revokeMicrophone(contents); }
      if (details.isMainFrame && !details.isSameDocument) {
        this.beginFaviconNavigation(contents);
        this.model.navigationStarted(id, details.url);
      }
    });
    contents.on('did-navigate', (_event, url) => {
      menuGeneration++;
      this.revokeMicrophone(contents);
      this.retireFavicon(contents);
      this.faviconNavigating.delete(contents);
      this.model.navigationCommitted(id, url);
    });
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) {
        menuGeneration++;
        this.revokeMicrophone(contents);
        this.retireFavicon(contents, false);
        this.faviconNavigating.delete(contents);
        this.model.sameDocumentNavigated(id, url);
      }
    });
    contents.on('render-process-gone', () => {
      menuGeneration++;
      this.revokeMicrophone(contents);
      this.retireFavicon(contents);
      this.faviconNavigating.delete(contents);
    });
    contents.on('did-stop-loading', () => {
      this.faviconNavigating.delete(contents);
      this.model.loadingStopped(id);
    });
    contents.on('page-title-updated', (_event, title) => this.model.titleChanged(id, title));
    // Electron draws no context menu for a page view, so right-click did nothing (#2423).
    contents.on('context-menu', (_event, params) => {
      const windowId = this.model.tab(id)?.windowId;
      if (windowId === undefined) return;
      const base = this.frames.get(windowId)?.base;
      if (!base || base.isDestroyed() || contents.isDestroyed()) return;
      const generation = ++menuGeneration;
      const ses = this.ses;
      const link = params.linkURL;
      const ordinaryWebLink = /^https?:/i.test(link) && loadable(link) && !opensInCosBrowser(link) && !isGoogleSignIn(link);
      let consumed = false;
      const template = pageContextMenuTemplate(params, {
        copyLink: url => clipboard.writeText(url),
        copyImage: () => { if (!contents.isDestroyed()) contents.copyImageAt(params.x, params.y); },
        ...(ordinaryWebLink && ses ? { openLinkInTab: (url: string) => {
          if (consumed || generation !== menuGeneration || url !== link || this.stopping || this.ses !== ses ||
              this.views.get(id)?.webContents !== contents || contents.isDestroyed() ||
              this.model.tab(id)?.windowId !== windowId || this.model.activeTab(windowId) !== id ||
              this.frames.get(windowId)?.base !== base || base.isDestroyed() || !base.isVisible()) return;
          consumed = true;
          this.control.createTab(windowId, url, { active: true, openerTabId: id });
        } } : {})
      });
      if (template.length) Menu.buildFromTemplate(template).popup({ window: base, ...(params.frame ? { frame: params.frame } : {}) });
    });
    contents.on('page-favicon-updated', (_event, favicons) => {
      this.requestFavicon(contents, favicons);
    });
    // A page that closes itself (window.close) is a closed tab.
    contents.once('destroyed', () => {
      this.revokeMicrophone(contents);
      this.retireFavicon(contents);
      this.faviconNavigating.delete(contents);
      if (this.signIn?.contents === contents) this.closeSignIn();
      this.views.delete(id);
      this.favicons.delete(id);
      if (!this.stopping) this.model.removeTab(id);
    });
    contents.setWindowOpenHandler(({ url }) => {
      if (isGoogleSignIn(url)) this.googleSignIn(contents);
      else if (opensInCosBrowser(url)) {
        // ChatGPT, OpenAI and sign-in links open as tabs of this browser, beside their opener.
        const windowId = this.model.tab(id)?.windowId;
        if (windowId !== undefined) this.control.createTab(windowId, url, { active: true, openerTabId: id });
      } else if (/^https?:/i.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    contents.debugger.on('message', (_event, method, params, sessionId) => {
      this.toWorker('debugger.onEvent', [{ tabId: id, ...(sessionId ? { sessionId } : {}) }, method, params]);
    });
    contents.debugger.on('detach', (_event, reason) => {
      this.repaintTab(id);
      if (this.detaching.delete(id)) return;
      this.toWorker('debugger.onDetach', [{ tabId: id }, /closed/i.test(reason) ? 'target_closed' : 'canceled_by_user']);
    });
  }

  /**
   * Google refuses embedded browsers, so its sign-in continues in the person's own browser. The
   * tab that went to Google gets a card over it; repeated redirects and popups of the same sign-in find
   * the one already open. Only one sign-in runs at a time: another tab's click shows that one.
   */
  private googleSignIn(contents: WebContents): void {
    const tabId = contents.id;
    const windowId = this.model.tab(tabId)?.windowId;
    const frame = windowId === undefined ? undefined : this.frames.get(windowId);
    if (!this.ses || windowId === undefined || !frame || getConfig().ui.chatBrowser !== 'cos') return;
    const existing = this.signIn;
    if (existing) {
      this.model.activate(existing.contents.id);
      this.showWindow(existing.windowId, true);
      return;
    }
    const view = new WebContentsView({
      webPreferences: {
        partition: UI_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true,
        preload: path.join(this.assets.preloadDir, 'cos-browser-sign-in.js')
      }
    });
    // Transparent: the page the person was on stays visible, dimmed, behind the card.
    view.setBackgroundColor('#00000000');
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    view.webContents.on('will-navigate', event => event.preventDefault());
    view.webContents.on('did-finish-load', () => this.paintSignIn());
    const panel: SignInPanel = {
      contents, view, windowId,
      browsers: installedSignInBrowsers().map(({ browser, executable }) => ({
        id: browser, label: EXTERNAL_BROWSER_LABELS[browser], icon: null, executable
      })),
      phase: 'choose', browser: null, offerId: null, launching: false, notice: null, expiry: null
    };
    this.signIn = panel;
    this.revokeMicrophone(contents);
    frame.base.contentView.addChildView(view);
    // A login that was leaving for Google has already torn its page down. ChatGPT's own login
    // goes back under the card, so it covers that page and cancelling lands on it.
    void contents.loadURL(LOGIN_URL).catch(() => undefined);
    this.loadPage(view.webContents, 'cos-browser-sign-in.html');
    this.model.activate(tabId);
    this.layout(windowId);
    this.showWindow(windowId, true);
    view.webContents.focus();
    // Each browser's own icon, as the person knows it from the taskbar.
    for (const browser of panel.browsers) {
      void browserIcon(browser.executable).then(icon => {
        if (this.signIn !== panel || icon.isEmpty()) return;
        browser.icon = icon.toDataURL();
        this.paintSignIn();
      }).catch(() => undefined);
    }
  }

  private paintSignIn(): void {
    const panel = this.signIn;
    if (!panel || panel.view.webContents.isDestroyed()) return;
    const state: CosBrowserSignInState = {
      phase: panel.phase, browser: panel.browser, launching: panel.launching, notice: panel.notice, appIcon: this.appMark(),
      browsers: panel.browsers.map(({ id, label, icon }) => ({ id, label, icon })),
      language: getConfig().ui.language ?? 'en', tokens: themeTokens('background')
    };
    panel.view.webContents.send('cos-browser-sign-in:state', state);
  }

  private appMarkData: string | null | undefined;
  private appMark(): string | null {
    if (this.appMarkData !== undefined) return this.appMarkData;
    try {
      const dir = extensionDir();
      this.appMarkData = dir ? `data:image/png;base64,${readFileSync(path.join(dir, 'icons', 'icon128.png')).toString('base64')}` : null;
    } catch { this.appMarkData = null; }
    return this.appMarkData;
  }

  /** Panel buttons, accepted only from the open panel's own page. */
  signInAction(sender: WebContents, action: SignInAction, value: unknown): void {
    const panel = this.signIn;
    if (!panel || panel.view.webContents !== sender || panel.launching || panel.phase === 'done') return;
    if (action === 'choose') {
      const browser = panel.browsers.find(candidate => candidate.id === value)?.id;
      if (browser) void this.launchSignIn(panel, browser);
    } else if (action === 'reopen') {
      if (panel.phase === 'waiting' && panel.browser) void this.launchSignIn(panel, panel.browser);
    } else if (action === 'back') {
      this.endWaiting(panel, null);
    } else if (action === 'cancel') this.closeSignIn(true);
  }

  /**
   * Opens the chosen browser on a fresh ChatGPT login. The offer exists before the window does,
   * so a fast extension click finds it; opening again keeps the same offer for the same browser.
   */
  private async launchSignIn(panel: SignInPanel, browser: ExternalChatBrowser): Promise<void> {
    const ses = this.ses;
    const epoch = this.browserEpoch;
    const contents = panel.contents;
    const current = () => this.signIn === panel && !!ses && this.ses === ses && epoch === this.browserEpoch && this.running() &&
      getConfig().ui.chatBrowser === 'cos' && !contents.isDestroyed() && this.views.get(contents.id)?.webContents === contents;
    if (!current()) return;
    panel.launching = true;
    panel.notice = null;
    try {
      const pending = cosSignInTransfer.pending();
      const offer = pending && pending.id === panel.offerId && pending.browser === browser ? pending
        : cosSignInTransfer.begin(browser, current, (cookies, owns) => this.importSignIn(ses!, contents, cookies, owns));
      panel.offerId = offer.id;
      this.waitForSession(panel, browser, offer.expiresAt);
      this.paintSignIn();
      await openBrowserSignIn(browser);
    } catch {
      if (this.signIn !== panel) return;
      logWarn('cos browser: could not open the browser chosen for Google sign-in');
      this.endWaiting(panel, 'launch_failed');
    } finally {
      panel.launching = false;
      this.paintSignIn();
    }
  }

  /** The offer expires lazily, so only this timer redraws that moment. */
  private waitForSession(panel: SignInPanel, browser: ExternalChatBrowser, expiresAt: number): void {
    if (panel.expiry) clearTimeout(panel.expiry);
    panel.phase = 'waiting';
    panel.browser = browser;
    panel.expiry = setTimeout(() => {
      if (this.signIn === panel && panel.phase === 'waiting' && cosSignInTransfer.pending()?.id !== panel.offerId) this.endWaiting(panel, 'ended');
    }, Math.max(0, expiresAt - Date.now()) + 50);
    panel.expiry.unref?.();
  }

  /** Back to the choice of browser, revoking the offer this panel was waiting on. */
  private endWaiting(panel: SignInPanel, notice: SignInPanel['notice']): void {
    if (panel.expiry) clearTimeout(panel.expiry);
    panel.expiry = null;
    panel.phase = 'choose';
    panel.browser = null;
    panel.notice = notice;
    const offerId = panel.offerId;
    panel.offerId = null;
    if (offerId) cosSignInTransfer.cancel(offerId);
    this.paintSignIn();
  }

  /** The panel's offer ended elsewhere: imported (the panel is done) or revoked (start again). */
  private signInEnded(change: { id: string; imported: boolean }): void {
    const panel = this.signIn;
    if (!panel || panel.offerId !== change.id) return;
    if (change.imported) {
      // Keep the receipt: a retried POST of the same transfer is answered from it.
      panel.offerId = null;
      if (panel.expiry) clearTimeout(panel.expiry);
      panel.expiry = null;
      panel.phase = 'done';
      this.paintSignIn();
      // ChatGPT is already loading under the card; it confirms, then gets out of the way.
      setTimeout(() => { if (this.signIn === panel) this.closeSignIn(true); }, SIGN_IN_DONE_MS).unref?.();
      return;
    }
    else this.endWaiting(panel, 'ended');
  }

  /**
   * Ends the sign-in at once; `animate` lets the card play its exit first (the person cancelled,
   * or the session arrived). The operation is over immediately either way: only the view lingers.
   */
  private closeSignIn(animate = false): void {
    const panel = this.signIn;
    if (!panel) return;
    this.signIn = null;
    if (panel.expiry) clearTimeout(panel.expiry);
    if (panel.offerId) cosSignInTransfer.cancel(panel.offerId);
    const remove = () => {
      const frame = this.frames.get(panel.windowId);
      if (frame && !frame.base.isDestroyed()) frame.base.contentView.removeChildView(panel.view);
      if (!panel.view.webContents.isDestroyed()) panel.view.webContents.close();
      if (!panel.contents.isDestroyed() && this.model.tab(panel.contents.id)?.active) panel.contents.focus();
    };
    if (!animate || panel.view.webContents.isDestroyed()) { remove(); return; }
    panel.view.webContents.send('cos-browser-sign-in:leave');
    setTimeout(remove, SIGN_IN_EXIT_MS).unref?.();
  }

  private async importSignIn(ses: Session, contents: WebContents, cookies: SignInCookie[], current: () => boolean): Promise<void> {
    const epoch = this.browserEpoch;
    const check = () => {
      if (!current()) throw new SignInTransferError('transfer_expired');
      if (this.generating.size || [...this.views.values()].some(view => view.webContents.debugger.isAttached())) {
        throw new SignInTransferError('transfer_busy');
      }
    };
    check();
    const previous = (await ses.cookies.get({ url: HOME_URL })).filter(cookie => CHATGPT_SESSION_COOKIE.test(cookie.name));
    check();
    const set = (cookie: Electron.Cookie | SignInCookie) => ses.cookies.set({
      url: HOME_URL, name: cookie.name, value: cookie.value, path: cookie.path,
      ...(!cookie.hostOnly && cookie.domain ? { domain: cookie.domain } : {}),
      secure: cookie.secure, httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite,
      ...(cookie.expirationDate !== undefined ? { expirationDate: cookie.expirationDate } : {})
    });
    this.importingSignIn = true;
    const ownsSession = () => this.ses === ses && this.browserEpoch === epoch;
    try {
      for (const cookie of previous) { check(); await ses.cookies.remove(HOME_URL, cookie.name); }
      for (const cookie of cookies) { check(); await set(cookie); }
      await ses.cookies.flushStore();
      check();
      const saved = await ses.cookies.get({ url: HOME_URL });
      check();
      if (cookies.some(cookie => !saved.some(other => other.name === cookie.name && other.value === cookie.value))) {
        throw new SignInTransferError('transfer_failed');
      }
    } catch (error) {
      // A rejected write must not leave half a chunked token, or overwrite a new browser epoch.
      if (ownsSession()) {
        try {
          const saved = await ses.cookies.get({ url: HOME_URL });
          for (const cookie of saved.filter(cookie => CHATGPT_SESSION_COOKIE.test(cookie.name))) {
            if (!ownsSession()) break;
            await ses.cookies.remove(HOME_URL, cookie.name);
          }
          for (const cookie of previous) { if (!ownsSession()) break; await set(cookie); }
          await ses.cookies.flushStore();
        } catch { logWarn('cos browser: could not restore the previous sign-in after a failed transfer'); }
      }
      throw error;
    } finally {
      this.importingSignIn = false;
      if (ownsSession()) await this.readSignIn(ses);
    }
    if (current()) void contents.loadURL(HOME_URL).catch(() => undefined);
  }

  private beginFaviconNavigation(contents: WebContents, clearIcon = true): void {
    this.faviconNavigating.add(contents);
    this.retireFavicon(contents, clearIcon);
  }

  private retireFavicon(contents: WebContents, clearIcon = true): void {
    const job = this.faviconRequests.get(contents);
    this.faviconRequests.delete(contents);
    if (job) {
      job.consumers.delete(contents);
      if (!job.consumers.size) this.cancelFaviconJob(job);
    }
    if (clearIcon) this.publishFavicon(contents, null);
  }

  private releaseFaviconJob(job: FaviconJob): void {
    if (this.faviconJobs.get(job.source) === job) this.faviconJobs.delete(job.source);
    for (const contents of job.consumers) {
      if (this.faviconRequests.get(contents) === job) this.faviconRequests.delete(contents);
    }
    job.consumers.clear();
  }

  private cancelFaviconJob(job: FaviconJob): void {
    this.releaseFaviconJob(job);
    job.controller.abort();
    // An active job still occupies a slot until its actual fetch/reader settles.
  }

  private publishFavicon(contents: WebContents, icon: string | null): void {
    if (this.stopping || this.views.get(contents.id)?.webContents !== contents || contents.isDestroyed()) return;
    if (icon) {
      if (this.favicons.get(contents.id) === icon) return;
      this.favicons.set(contents.id, icon);
    } else if (!this.favicons.delete(contents.id)) return;
    this.repaintTab(contents.id);
  }

  private requestFavicon(contents: WebContents, sources: string[]): void {
    const ses = this.ses;
    if (!ses || this.stopping || this.faviconNavigating.has(contents) ||
        this.views.get(contents.id)?.webContents !== contents || contents.isDestroyed()) return;
    const source = sources.find(url => (url.startsWith('https:') && url.length <= 8192) ||
      (url.startsWith('data:image/') && url.length <= 96 * 1024));
    const previous = this.faviconRequests.get(contents);
    if (previous && previous.source === source) return;
    this.retireFavicon(contents, false);
    if (!source) { this.publishFavicon(contents, null); return; }
    if (source.startsWith('data:image/')) { this.publishFavicon(contents, source); return; }
    if (this.faviconCache.has(source)) { this.publishFavicon(contents, this.faviconCache.get(source)!); return; }
    let job = this.faviconJobs.get(source);
    if (!job) {
      // Discard excess low-priority requests rather than retaining an unbounded queue.
      const queued = [...this.faviconJobs.values()].filter(candidate => !candidate.started).length;
      if (queued >= FAVICON_QUEUED) { this.publishFavicon(contents, null); return; }
      job = { source, session: ses, controller: new AbortController(), consumers: new Set(), started: false };
      this.faviconJobs.set(source, job);
    }
    job.consumers.add(contents);
    this.faviconRequests.set(contents, job);
    this.pumpFavicons();
  }

  private pumpFavicons(): void {
    if (this.stopping || !this.ses) return;
    for (const job of this.faviconJobs.values()) {
      if (this.activeFaviconJobs >= FAVICON_CONCURRENT) return;
      if (job.started) continue;
      job.started = true;
      this.activeFaviconJobs++;
      void this.runFavicon(job);
    }
  }

  private async runFavicon(job: FaviconJob): Promise<void> {
    const signal = job.controller.signal;
    const timer = setTimeout(() => this.cancelFaviconJob(job), FAVICON_TIMEOUT_MS);
    timer.unref?.();
    try {
      const icon = await this.faviconData(job.source, job.session, signal);
      if (signal.aborted || this.stopping || this.ses !== job.session || this.faviconJobs.get(job.source) !== job) return;
      if (this.faviconCache.size >= 64) this.faviconCache.delete(this.faviconCache.keys().next().value!);
      this.faviconCache.set(job.source, icon);
      for (const contents of job.consumers) {
        if (this.faviconRequests.get(contents) === job && !this.faviconNavigating.has(contents)) this.publishFavicon(contents, icon);
      }
    } finally {
      clearTimeout(timer);
      this.releaseFaviconJob(job);
      this.activeFaviconJobs--;
      this.pumpFavicons();
    }
  }

  /** A page's favicon, fetched with the page's own session and handed to the toolbar inline. */
  private async faviconData(source: string, ses: Session, signal: AbortSignal): Promise<string | null> {
    let icon: string | null = null;
    try {
      const response = await ses.fetch(source, { signal });
      const type = response?.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
      if (!signal.aborted && response?.ok && /^image\/(png|x-icon|vnd\.microsoft\.icon|svg\+xml|webp|gif|jpeg)$/.test(type)) {
        const bytes = await boundedFavicon(response, signal);
        if (bytes) icon = `data:${type};base64,${bytes.toString('base64')}`;
      } else if (response?.body) await response.body.cancel().catch(() => undefined);
    } catch { /* No icon: the tab shows its generic glyph. */ }
    return icon;
  }

  private repaintTab(tabId: number): void {
    const windowId = this.model.tab(tabId)?.windowId;
    if (windowId !== undefined) this.paintToolbar(windowId);
  }

  private contentsOf(tabId: number): WebContents {
    const view = this.views.get(tabId);
    if (!view || view.webContents.isDestroyed()) throw new Error(`No tab with id: ${tabId}.`);
    return view.webContents;
  }

  /** The native side of the extension's tab and window calls. */
  readonly control: BrowserControl = {
    model: this.model,

    createWindow: ({ url, focused, state, type }) => {
      const id = this.model.createWindow({ type, state: focused ? (state === 'minimized' ? 'normal' : state) : 'minimized' });
      this.createFrame(id);
      if (url !== undefined) this.control.createTab(id, url, { active: true });
      if (focused) this.showWindow(id, true);
      this.notify();
      return id;
    },

    createTab: (windowId, requested, options) => {
      if (!loadable(requested)) logWarn(`cos browser: refused to open a ${requested.split(':')[0]!.slice(0, 20)}: URL in a tab`);
      const url = loadable(requested) ? requested : 'about:blank';
      const frame = this.frames.get(windowId);
      if (!frame || !this.ses) throw new Error(`No window with id: ${windowId}.`);
      const view = new WebContentsView({
        webPreferences: { session: this.ses, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
      });
      // The app's page color until the site paints: a loading or emptied tab is never white.
      view.setBackgroundColor(themeTokens('background')['--page']!);
      const id = view.webContents.id;
      this.views.set(id, view);
      this.wire(view.webContents);
      frame.base.contentView.addChildView(view);
      // A view added later draws above the panel; re-adding raises the panel back on top.
      if (this.signIn?.windowId === windowId) frame.base.contentView.addChildView(this.signIn.view);
      this.model.addTab(id, windowId, { url, ...options });
      this.layout(windowId);
      void view.webContents.loadURL(url).catch(() => undefined);
      return id;
    },

    navigate: (tabId, url) => {
      if (!loadable(url)) return logWarn(`cos browser: refused to navigate a tab to a ${url.split(':')[0]!.slice(0, 20)}: URL`);
      const contents = this.contentsOf(tabId);
      this.revokeMicrophone(contents);
      this.beginFaviconNavigation(contents, false);
      void contents.loadURL(url).catch(() => undefined);
    },

    reload: (tabId, bypassCache) => {
      const contents = this.contentsOf(tabId);
      this.revokeMicrophone(contents);
      this.beginFaviconNavigation(contents, false);
      if (bypassCache) contents.reloadIgnoringCache(); else contents.reload();
    },

    activate: tabId => this.model.activate(tabId),

    closeTab: tabId => {
      const view = this.views.get(tabId);
      if (view) {
        this.revokeMicrophone(view.webContents);
        this.retireFavicon(view.webContents);
        this.faviconNavigating.delete(view.webContents);
      }
      const windowId = this.model.tab(tabId)?.windowId;
      if (view && windowId !== undefined) this.frames.get(windowId)?.base.contentView.removeChildView(view);
      this.views.delete(tabId);
      // Report the removal before the page is gone, as Chrome does for an extension's tabs.remove.
      this.model.removeTab(tabId);
      if (view && !view.webContents.isDestroyed()) view.webContents.close();
    },

    moveTab: (tabId, windowId, index) => {
      const view = this.views.get(tabId);
      const from = this.model.tab(tabId)?.windowId;
      const target = this.frames.get(windowId);
      if (!view || from === undefined || !target) throw new Error(`No tab with id: ${tabId}.`);
      if (from !== windowId) {
        this.revokeMicrophone(view.webContents);
        this.frames.get(from)?.base.contentView.removeChildView(view);
        target.base.contentView.addChildView(view);
        const panel = this.signIn;
        if (panel?.contents.id === tabId) {
          this.frames.get(from)?.base.contentView.removeChildView(panel.view);
          target.base.contentView.addChildView(panel.view);
          panel.windowId = windowId;
        } else if (panel?.windowId === windowId) target.base.contentView.addChildView(panel.view);
      }
      this.model.move(tabId, windowId, index);
      this.layout(windowId);
      if (from !== windowId) this.layout(from);
    },

    closeWindow: windowId => {
      const tabs = this.model.tabsOf(windowId);
      this.model.removeWindow(windowId);
      for (const tabId of tabs) {
        const view = this.views.get(tabId);
        if (view) {
          this.revokeMicrophone(view.webContents);
          this.retireFavicon(view.webContents);
          this.faviconNavigating.delete(view.webContents);
        }
        this.views.delete(tabId);
        if (view && !view.webContents.isDestroyed()) view.webContents.close();
      }
      this.destroyFrame(windowId);
    },

    presentWindow: (windowId, change: { state?: WindowState; focused?: boolean }) => {
      const frame = this.frames.get(windowId);
      if (!frame) return;
      if (change.state === 'minimized') { this.hideWindow(windowId); return; }
      if (change.state === 'maximized') frame.base.maximize();
      if (change.state === 'fullscreen') frame.base.setFullScreen(true);
      if (change.state === 'normal' && frame.base.isMaximized()) frame.base.unmaximize();
      if (change.state !== undefined || change.focused === true) this.showWindow(windowId, change.focused === true);
    },

    debuggerAttach: async (tabId, version) => {
      const contents = this.contentsOf(tabId);
      if (contents.debugger.isAttached()) throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
      this.detaching.delete(tabId);
      contents.debugger.attach(version);
      this.repaintTab(tabId);
    },

    debuggerDetach: async tabId => {
      const contents = this.contentsOf(tabId);
      if (!contents.debugger.isAttached()) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
      // Cleared by the detach event this causes, or by the next attach if none arrives.
      this.detaching.add(tabId);
      contents.debugger.detach();
    },

    debuggerSend: async (tabId, method, params, sessionId) => {
      const contents = this.contentsOf(tabId);
      if (!contents.debugger.isAttached()) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
      return contents.debugger.sendCommand(method, params, sessionId);
    },

    debuggerTargets: (): DebuggerTarget[] => this.model.query({}).map(tab => ({
      type: 'page', id: String(tab.id), tabId: tab.id, title: tab.title, url: tab.url,
      attached: this.views.get(tab.id)?.webContents.debugger.isAttached() === true
    }))
  };
}
