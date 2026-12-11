import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { load as loadYaml } from 'js-yaml';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { APP_DISPLAY_NAME } from '../src/shared/app-brand-name.js';
import { reconcileTrayState, shouldShowTrayIcon } from '../src/main/window-lifecycle.js';
import { MAIN_TEXTS } from '../src/shared/main-texts.js';
import { trayPresentationChanges } from '../src/main/tray-state.js';

const name = `${APP_DISPLAY_NAME} (dev)` as const;
const about = `About ${APP_DISPLAY_NAME} (dev)` as const;
const read = (file: string) => readFileSync(file, 'utf8');
const native = vi.hoisted(() => ({
  app: { isPackaged: false, setAboutPanelOptions: vi.fn(), setName: vi.fn(), getVersion: () => '2.1.55' },
  Menu: { getApplicationMenu: vi.fn(), buildFromTemplate: vi.fn((items: unknown[]) => ({ items })), setApplicationMenu: vi.fn() }
}));
vi.mock('electron', () => native);
let dom: JSDOM;
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); native.app.isPackaged = false;
  vi.stubEnv('COS_DEV_BRAND', '');
  dom = new JSDOM(read('src/renderer/index.html'), { url: 'https://local.test/' });
  for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement'] as const) {
    vi.stubGlobal(key, key === 'window' ? dom.window : dom.window[key]);
  }
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); dom.window.close(); });

it('renders production branding in all three HTML surfaces before any AppState arrives', () => {
  expect([...document.querySelectorAll('[data-app-display-name]')].map(node => [node.tagName, node.textContent])).toEqual([
    ['TITLE', APP_DISPLAY_NAME], ['STRONG', APP_DISPLAY_NAME], ['SPAN', APP_DISPLAY_NAME]
  ]);
  expect(document.title).toBe(APP_DISPLAY_NAME);
});

it.each(['en', 'ja', 'de', 'es', 'fr', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'] as const)('binds main-selected names through %s localization', async language => {
  const i18n = await import('../src/renderer/i18n.js');
  const { applyAppBrand } = await import('../src/renderer/app-brand.js');
  i18n.initLanguage();
  expect(document.title).toBe(APP_DISPLAY_NAME);
  for (const displayName of [name, APP_DISPLAY_NAME] as const) {
    applyAppBrand(displayName); i18n.setLanguage(language);
    expect(document.title).toBe(displayName);
    // The window title (and the native menus) keep the text; the page shows the plain name with a DEV badge.
    const shown = APP_DISPLAY_NAME;
    expect(document.querySelector('.sidebar-brand strong')?.textContent).toBe(shown);
    expect(document.querySelector('.chat-head .title')?.textContent).toContain(shown);
    const badges = [...document.querySelectorAll('[data-app-badge]')];
    expect(badges.map(node => node.textContent), displayName).toEqual(displayName === name ? ['DEV', 'DEV'] : []);
    expect(badges.map(node => node.previousElementSibling?.hasAttribute('data-app-display-name'))).toEqual(badges.map(() => true));
    const { mainTexts } = await import('../src/renderer/main-texts.js');
    expect(mainTexts()[displayName]).toBe(displayName);
    const catalog = language === 'en' ? null : JSON.parse(read(`src/renderer/locales/${language}.json`));
    expect(mainTexts()[about]).toBe(catalog ? catalog[about] : about);
  }
});

it('registers display keys in every translated catalog and keeps English as source text', () => {
  for (const key of [name, APP_DISPLAY_NAME, about]) {
    expect(MAIN_TEXTS).toContain(key);
    for (const language of ['ja', 'de', 'es', 'fr', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW']) {
      const catalog = JSON.parse(read(`src/renderer/locales/${language}.json`));
      expect(Object.hasOwn(catalog, key)).toBe(true);
      expect(catalog[key]?.trim()).toBeTruthy();
      if (key !== about) expect(catalog[key]).toBe(key);
      if (key === about && language === 'ja') expect(catalog[key]).toBe(`${name}について`);
    }
  }
});

it.each([
  { packaged: false, override: '', development: true },
  { packaged: true, override: '', development: false },
  { packaged: true, override: '1', development: true },
  { packaged: true, override: '0', development: false }
])('selects native labels for packaged=$packaged override=$override', async ({ packaged, override, development }) => {
  native.app.isPackaged = packaged; vi.stubEnv('COS_DEV_BRAND', override);
  const otherMenu = { label: 'File' }, quit = { role: 'quit' };
  native.Menu.getApplicationMenu.mockReturnValue({ items: [{ label: 'Electron', submenu: { items: [{ role: 'about' }, quit] } }, otherMenu] });
  const { appBrand, refreshNativeBrand } = await import('../src/main/app-brand.js');
  const displayName = development ? name : APP_DISPLAY_NAME;
  expect(appBrand).toEqual({ development, displayName });
  // Exercise the actual tooltip path with both branding modes and localized status labels.
  const { mainText, setMainTextTranslations } = await import('../src/main/main-texts.js');
  const source = read('src/main/index.ts');
  const refresh = source.slice(source.indexOf('function refreshTray('), source.indexOf("app.on('second-instance'"))
    .replace('function refreshTray(target?: unknown): void', 'function refreshTray(target)')
    .replace('function syncTray(): void', 'function syncTray()');
  class Tray {
    setImage = vi.fn();
    setToolTip = vi.fn();
    setContextMenu = vi.fn();
    destroy = vi.fn();
    on = vi.fn();
  }
  const tray = new Tray();
  const status = { state: 'disconnected', offlineCause: '' };
  const config = { ui: { showTrayIcon: true, chatBrowser: 'chrome' } };
  const windowActivation = { request: vi.fn() };
  const logInfo = vi.fn();
  const context = vm.createContext({ appBrand, mainText, Tray, tray, getStatus: () => status,
    trayIcon: vi.fn(), loadedCosBrowser: () => null, Menu: native.Menu, windowActivation,
    getConfig: () => config, process: { platform: 'darwin' }, quitting: false, logInfo,
    reconcileTrayState, shouldShowTrayIcon, trayGuidArgsForPlatform: () => [],
    trayPresentationChanges, lastTrayPresentation: null, trayUnchangedNoted: false, connect: vi.fn(), disconnect: vi.fn(),
    app: { quit: vi.fn() }, logWarn: vi.fn() });
  vm.runInContext(refresh, context);
  // Populate the cache before destroying the tray so recreation must invalidate it.
  vm.runInContext('refreshTray()', context);
  config.ui.showTrayIcon = false;
  vm.runInContext('syncTray()', context);
  expect(tray.destroy).toHaveBeenCalledOnce();
  expect(context.tray).toBeNull();
  config.ui.showTrayIcon = true;
  const created = vm.runInContext('syncTray(); tray', context) as Tray;
  expect(created).not.toBe(tray);
  expect(created.setImage).toHaveBeenCalledOnce();
  expect(created.setToolTip).toHaveBeenCalledOnce();
  expect(created.setContextMenu).toHaveBeenCalledExactlyOnceWith({ items: expect.arrayContaining([
    expect.objectContaining({ label: 'Open', click: windowActivation.request })
  ]) });
  const languages: Record<string, string>[] = [{}, { Connected: '接続済み', 'Not connected': '未接続', 'No internet': 'インターネット接続なし', 'OpenAI outage': 'OpenAIの障害' }];
  for (const translations of languages) {
    setMainTextTranslations(translations);
    for (const [state, offlineCause, label] of [
      ['connected', '', 'Connected'], ['disconnected', '', 'Not connected'],
      ['offline', 'internet', 'No internet'], ['offline', 'service', 'OpenAI outage']
    ] as const) {
      Object.assign(status, { state, offlineCause });
      vm.runInContext('refreshTray()', context);
      expect(created.setToolTip).toHaveBeenLastCalledWith(`${displayName} — ${translations[label] ?? label}`);
    }
  }
  config.ui.showTrayIcon = false;
  vm.runInContext('syncTray()', context);
  config.ui.showTrayIcon = true;
  vm.runInContext('quitting = true; syncTray()', context);
  expect(context.tray).toBeNull();
  expect(logInfo).toHaveBeenLastCalledWith('tray icon: skipping visibility sync during shutdown');
  const window = { isDestroyed: () => false, setTitle: vi.fn() };
  refreshNativeBrand(window as never);
  expect(native.app.setAboutPanelOptions).toHaveBeenCalledWith({ applicationName: displayName, applicationVersion: '2.1.55' });
  expect(window.setTitle).toHaveBeenCalledWith(displayName);
  expect(native.app.setName).not.toHaveBeenCalled();
  if (development && process.platform === 'darwin') {
    expect(native.Menu.setApplicationMenu).toHaveBeenCalledWith({ items: [
      { label: 'Electron', submenu: { items: [{ role: 'about', label: about }, quit] } }, otherMenu
    ] });
  } else expect(native.Menu.setApplicationMenu).not.toHaveBeenCalled();
});

it('does not republish unchanged tray state during repeated tunnel health reports', () => {
  const source = read('src/main/index.ts');
  const start = source.indexOf('function refreshTray(target?: unknown): void');
  const end = source.indexOf('\n}\n', start) + 2;
  const refresh = source.slice(start, end).replace('function refreshTray(target?: unknown): void', 'function refreshTray(target)');
  const tray = { setImage: vi.fn(), setToolTip: vi.fn(), setContextMenu: vi.fn() };
  const status = { state: 'connected', offlineCause: '' };
  const context = vm.createContext({
    appBrand: { displayName: APP_DISPLAY_NAME }, mainText: (value: string) => value,
    Tray: class Tray {}, getConfig: () => ({ ui: { chatBrowser: 'chrome' } }),
    tray, getStatus: () => status, trayIcon: vi.fn(), trayPresentationChanges,
    lastTrayPresentation: null, trayUnchangedNoted: false, loadedCosBrowser: () => null,
    Menu: { buildFromTemplate: vi.fn(items => items) },
    windowActivation: { request: vi.fn() },
    connect: vi.fn(), disconnect: vi.fn(), app: { quit: vi.fn() },
    logInfo: vi.fn(), logWarn: vi.fn(), quitting: false
  });
  vm.runInContext(refresh, context);
  vm.runInContext('refreshTray()', context);
  vm.runInContext('refreshTray()', context);
  vm.runInContext('refreshTray()', context);
  expect(tray.setImage).toHaveBeenCalledTimes(1);
  expect(tray.setToolTip).toHaveBeenCalledTimes(1);
  expect(tray.setContextMenu).toHaveBeenCalledTimes(1);
  expect(context.logInfo).toHaveBeenCalledTimes(1);
  expect(context.logInfo).toHaveBeenCalledWith('tray: skipped unchanged native presentation; health refresh reported no visible changes');

  Object.assign(status, { state: 'disconnected' });
  vm.runInContext('refreshTray()', context);
  expect(context.logInfo).toHaveBeenCalledTimes(1);
  vm.runInContext('refreshTray()', context);
  vm.runInContext('refreshTray()', context);
  expect(context.logInfo).toHaveBeenCalledTimes(2);
  expect(tray.setImage).toHaveBeenCalledTimes(2);
  expect(tray.setToolTip).toHaveBeenCalledTimes(2);
  expect(tray.setContextMenu).toHaveBeenCalledTimes(2);
});

it('updates the localized CoS browser menu label when its visibility changes', () => {
  const source = read('src/main/index.ts');
  const start = source.indexOf('function refreshTray(target?: unknown): void');
  const end = source.indexOf('\n}\n', start) + 2;
  const refresh = source.slice(start, end).replace('function refreshTray(target?: unknown): void', 'function refreshTray(target)');
  const tray = { setImage: vi.fn(), setToolTip: vi.fn(), setContextMenu: vi.fn() };
  const browser = { visible: vi.fn(() => false), hide: vi.fn(), show: vi.fn(async () => undefined) };
  const translations: Record<string, string> = {
    'Show browser': 'Browser anzeigen',
    'Hide browser': 'Browser ausblenden'
  };
  const context = vm.createContext({
    appBrand: { displayName: APP_DISPLAY_NAME },
    mainText: (value: string) => translations[value] ?? value,
    Tray: class Tray {},
    getConfig: () => ({ ui: { chatBrowser: 'cos' } }),
    tray,
    getStatus: () => ({ state: 'connected', offlineCause: '' }),
    trayIcon: vi.fn(),
    trayPresentationChanges,
    lastTrayPresentation: null,
    trayUnchangedNoted: false,
    loadedCosBrowser: () => browser,
    Menu: { buildFromTemplate: vi.fn(items => items) },
    windowActivation: { request: vi.fn() },
    connect: vi.fn(), disconnect: vi.fn(), app: { quit: vi.fn() },
    logInfo: vi.fn(), logWarn: vi.fn(), quitting: false
  });

  vm.runInContext(refresh, context);
  vm.runInContext('refreshTray()', context);
  expect(context.lastTrayPresentation.menuKey).toContain('Browser anzeigen');
  expect(tray.setContextMenu).toHaveBeenCalledOnce();
  expect(tray.setContextMenu.mock.lastCall?.[0]).toEqual(expect.arrayContaining([
    expect.objectContaining({ label: 'Browser anzeigen' })
  ]));

  browser.visible.mockReturnValue(true);
  vm.runInContext('refreshTray()', context);
  expect(context.lastTrayPresentation.menuKey).toContain('Browser ausblenden');
  expect(tray.setContextMenu).toHaveBeenCalledTimes(2);
  expect(tray.setContextMenu.mock.lastCall?.[0]).toEqual(expect.arrayContaining([
    expect.objectContaining({ label: 'Browser ausblenden' })
  ]));
});

it('preserves literal package identity and the display-only state projection', () => {
  expect(APP_DISPLAY_NAME).toBe('Chat On Steroids');
  const pkg = JSON.parse(read('package.json'));
  const builder = loadYaml(read('electron-builder.yml')) as Record<string, unknown>;
  expect(pkg.name).toBe('chat-on-steroids'); expect(pkg.productName).toBeUndefined();
  expect(builder.productName).toBe('Chat On Steroids'); expect(builder.appId).toBe('com.chatonsteroids.app');
  const main = read('src/main/index.ts');
  expect(read('src/main/ipc.ts')).toContain('displayName: appBrand.displayName');
  expect(read('src/renderer/main.ts')).toContain('applyAppBrand(next.displayName ?? APP_DISPLAY_NAME)');
  expect(read('src/renderer/index.html')).not.toContain('(dev)');
  expect((main + read('src/main/app-brand.ts')).replace(/\/\/[^\n]*/g, '')).not.toMatch(/app\.setName\s*\(|app\.setPath\s*\(|app\.name\s*=/);
  expect(builder.files).toEqual(expect.arrayContaining(['!node_modules/@janhapke/sharp-electron/**/*']));
  expect((builder.linux as { files: Array<Record<string, unknown>> }).files).toEqual(expect.arrayContaining([
    expect.objectContaining({ from: 'resources/packaging/native/linux/${arch}/node_modules', to: 'node_modules' })
  ]));
});

// The user's idea: a development build reads as a badge beside the name, not as "(dev)" glued to it.
it('shows one DEV badge beside each visible name, removes it again, and never doubles it', async () => {
  const i18n = await import('../src/renderer/i18n.js');
  const { applyAppBrand } = await import('../src/renderer/app-brand.js');
  i18n.initLanguage();
  applyAppBrand(name); applyAppBrand(name);
  expect(document.querySelectorAll('[data-app-badge]')).toHaveLength(2);
  expect(document.querySelector('title')?.textContent).toBe(name);
  applyAppBrand(APP_DISPLAY_NAME);
  expect(document.querySelectorAll('[data-app-badge]')).toHaveLength(0);
  expect(document.querySelector('.sidebar-brand strong')?.textContent).toBe(APP_DISPLAY_NAME);
});
it('keeps the badge after a language change, which rewrites the name', async () => {
  const i18n = await import('../src/renderer/i18n.js');
  const { applyAppBrand } = await import('../src/renderer/app-brand.js');
  i18n.initLanguage(); applyAppBrand(name);
  i18n.setLanguage('ja'); i18n.setLanguage('en');
  expect([...document.querySelectorAll('[data-app-badge]')].map(node => node.textContent)).toEqual(['DEV', 'DEV']);
  expect(document.querySelector('.sidebar-brand strong')?.textContent).toBe(APP_DISPLAY_NAME);
});
