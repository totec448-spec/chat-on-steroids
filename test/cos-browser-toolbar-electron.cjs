/** Optional local visual acceptance of the actual toolbar, with no installed profile or network.
 * Run with: node test/cos-browser-toolbar-electron.cjs */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = require('node:child_process').spawnSync(require('electron'), [__filename], {
    env, encoding: 'utf8', windowsHide: true, timeout: 30_000
  });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  if (result.error) console.error(result.error);
  process.exit(result.status ?? 1);
}
const { app, BrowserWindow, ipcMain } = require('electron');
const { build } = require('esbuild');
const root = path.resolve(__dirname, '..');
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-toolbar-check-'));
const output = path.join(root, 'out/browser-nav-qa');
const profile = path.join(fixture, 'profile');
fs.mkdirSync(profile);
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Toolbar fixture timed out'); app.exit(1); }, 25_000);

app.whenReady().then(async () => {
  fs.mkdirSync(output, { recursive: true });
  await build({ entryPoints: [path.join(root, 'src/renderer/cos-browser.ts')], bundle: true, format: 'esm',
    outfile: path.join(fixture, 'toolbar.js'), platform: 'browser' });
  await build({ entryPoints: [path.join(root, 'src/preload/cos-browser.ts')], bundle: true, format: 'cjs',
    outfile: path.join(fixture, 'preload.cjs'), platform: 'node', external: ['electron'] });
  const source = file => fs.readFileSync(path.join(root, 'src/renderer', file), 'utf8');
  fs.writeFileSync(path.join(fixture, 'index.html'), source('cos-browser.html').replace('./cos-browser.ts', './toolbar.js'));
  fs.writeFileSync(path.join(fixture, 'cos-browser.css'), source('cos-browser.css'));
  let icons = source('icons.css');
  for (const asset of ['@phosphor-icons/web/regular/Phosphor.woff2', '@phosphor-icons/web/fill/Phosphor-Fill.woff2']) {
    const name = path.basename(asset);
    fs.copyFileSync(require.resolve(asset), path.join(fixture, name));
    icons = icons.replace(asset, name);
  }
  fs.writeFileSync(path.join(fixture, 'icons.css'), icons);
  const win = new BrowserWindow({ show: false, frame: false, width: 1180, height: 76,
    // The native compositor avoids intermittent offscreen Viz loss on Windows.
    // Keep the window hidden, its sandbox and all geometry/IPC assertions intact.
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: path.join(fixture, 'preload.cjs') } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, done) => done({ cancel: true }));
  const actions = [];
  ipcMain.on('cos-browser:toolbar', (event, ...args) => { if (event.sender === win.webContents) actions.push(args); });
  await win.loadFile(path.join(fixture, 'index.html'));
  const tabs = Array.from({ length: 8 }, (_, i) => ({
    id: i + 1, title: 'Example tab ' + (i + 1), url: 'https://example.test/' + (i + 1),
    favicon: null, active: i === 7, loading: false, working: false
  }));
  const paint = () => win.webContents.send('cos-browser:state', {
    tabs, navigation: { back: true, forward: false, loading: false }, connected: true,
    companionIcon: null, tokens: {}, insets: { left: 8, right: 138 }
  });
  for (const width of [480, 1180]) {
    win.setContentSize(width, 76);
    // Select the first, then last, to exercise the narrow strip's scroll on each resize.
    tabs[7].active = false; tabs[0].active = true; paint();
    tabs[0].active = false; tabs[7].active = true; paint();
    const state = await win.webContents.executeJavaScript(`(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rect = selector => {
        const { x, y, width, height, right, bottom } = document.querySelector(selector).getBoundingClientRect();
        return { x, y, width, height, right, bottom };
      };
      return { width: innerWidth, height: innerHeight, newTab: rect('#newTab'), companion: rect('#companion'),
        address: rect('#address'), go: rect('#go'), tabs: rect('#tabs'), selected: rect('.tab[aria-selected=true]'),
        font: document.fonts.check('16px "CoS Phosphor"'), overflow: document.documentElement.scrollWidth > innerWidth };
    })()`);
    // Chromium can round Windows DIP dimensions by a pixel or two.
    assert.ok(Math.abs(state.width - width) <= 2, JSON.stringify(state));
    assert.ok(Math.abs(state.height - 76) <= 2, JSON.stringify(state));
    assert.equal(state.font, true);
    assert.equal(state.overflow, false);
    // The native compositor reports a 30px button as 29.999998 at fractional DPI.
    assert.ok(Math.round(state.newTab.width * 64) / 64 >= 30 && state.newTab.right <= state.width - 138);
    assert.ok(state.companion.right <= state.width - 138);
    assert.ok(state.address.width >= 200 && state.address.y >= 40 && state.go.right <= state.width);
    assert.ok(state.go.bottom <= 76 && state.address.bottom <= 76);
    assert.ok(state.selected.x >= state.tabs.x - 1 && state.selected.right <= state.tabs.right + 1);
    const screenshot = await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    assert.equal(screenshot.isEmpty(), false);
    fs.writeFileSync(path.join(output, `toolbar-${width}px.png`), screenshot.toPNG());
    console.log(JSON.stringify(state));
  }
  await win.webContents.executeJavaScript(`(() => {
    const address = document.getElementById('address');
    address.value = 'local fixture query'; address.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('addressForm').requestSubmit();
    document.getElementById('newTab').click();
  })()`);
  const until = Date.now() + 1500;
  while (actions.length < 2 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(actions, [['navigate', 8, 'local fixture query'], ['new-tab', undefined]]);
  await win.webContents.executeJavaScript(`(() => {
    const close = document.querySelector('.tab[aria-selected=true] .close');
    close.focus();
    close.click();
  })()`);
  const closeUntil = Date.now() + 1500;
  while (actions.length < 3 && Date.now() < closeUntil) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(actions[2], ['close', 8]);
  tabs.pop();
  tabs[6].active = true;
  paint();
  const focusRestored = await win.webContents.executeJavaScript(`(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const selected = document.querySelector('.tab[aria-selected=true]');
    return document.querySelectorAll('.tab').length === 7 &&
      selected?.textContent === 'Example tab 7' && document.activeElement === selected;
  })()`);
  assert.equal(focusRestored, true, 'closing the focused tab restores focus to its successor');
  console.log('Actual sandboxed preload IPC and two-width toolbar layout: PASS');
  console.log('Actual toolbar focused-tab close and successor focus: PASS');
  win.destroy();
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
