/** Opt-in native acceptance of the real CosBrowser keyboard shortcut and toolbar owners.
 * Run once, in a coordinated native-focus/resource window:
 *   node test/cos-browser-shortcuts-electron.cjs
 * Only synthetic sendInputEvent calls on fixture-owned WebContents. No global keyboard
 * injection, companion, provider, installed profile, or changes to production handlers.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const FLOOR_MIB = 13_500;
const START_RESERVE_MIB = 768;
function guard(reserve = 0) {
  const free = os.freemem() / 1024 ** 2;
  if (free < FLOOR_MIB + reserve) {
    const error = new Error(`RESOURCE_BLOCKED: ${free.toFixed(1)} MiB free; require ${FLOOR_MIB + reserve}`);
    error.code = 'RESOURCE_BLOCKED';
    throw error;
  }
  return free;
}
if (!process.versions.electron) {
  let fixture;
  let code = 1;
  try {
    console.log(JSON.stringify({ phase: 'preflight', freeMiB: guard(START_RESERVE_MIB), floorMiB: FLOOR_MIB }));
    fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-shortcut-check-'));
    const env = { ...process.env, COS_SHORTCUT_FIXTURE: fixture };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = require('node:child_process').spawnSync(require('electron'), [
      '--disable-background-networking', __filename
    ], { env, encoding: 'utf8', windowsHide: false, timeout: 40_000 });
    process.stdout.write(result.stdout || '');
    process.stderr.write(result.stderr || '');
    if (result.error) console.error(result.error);
    code = result.status ?? 1;
  } catch (error) {
    console.error(error.message);
    code = error.code === 'RESOURCE_BLOCKED' ? 2 : 1;
  } finally {
    if (fixture) fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  process.exit(code);
}

const { app, session } = require('electron');
const { build } = require('esbuild');
const Module = require('node:module');
const root = path.resolve(__dirname, '..');
const fixture = process.env.COS_SHORTCUT_FIXTURE;
assert.ok(fixture && path.basename(fixture).startsWith('cos-shortcut-check-'));
const profile = path.join(fixture, 'profile');
fs.mkdirSync(profile);
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.on('window-all-closed', () => {});
const origin = 'https://cos-shortcuts.invalid';
const modifier = process.platform === 'darwin' ? 'meta' : 'control';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let host;
let minimumFreeMiB = Infinity;
let finishing = false;
function check() {
  minimumFreeMiB = Math.min(minimumFreeMiB, os.freemem() / 1024 ** 2);
  guard();
}
function finish(error) {
  if (finishing) return;
  finishing = true;
  clearInterval(watchdog);
  clearTimeout(deadline);
  try { host?.stop(); } catch (cleanupError) { console.error(cleanupError); error ??= cleanupError; }
  if (error) console.error(error);
  console.log(JSON.stringify({ phase: error ? 'aborted' : 'complete', minimumFreeMiB }));
  app.exit(error ? (error.code === 'RESOURCE_BLOCKED' ? 2 : 1) : 0);
}
const watchdog = setInterval(() => { try { check(); } catch (error) { finish(error); } }, 100);
const deadline = setTimeout(() => finish(new Error('Native shortcut fixture timed out')), 35_000);

async function waitFor(label, predicate) {
  const until = Date.now() + 5_000;
  while (Date.now() < until) {
    check();
    if (await predicate()) return;
    await sleep(25);
  }
  throw new Error('Timed out: ' + label);
}
async function loadHostAndToolbar() {
  const result = await build({
    stdin: { resolveDir: root, loader: 'ts', contents: "export { CosBrowser } from './src/main/cos-browser/host.ts';" },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false, logLevel: 'silent'
  });
  const loaded = new Module(path.join(fixture, 'host.cjs'));
  loaded.filename = path.join(fixture, 'host.cjs');
  loaded.paths = module.paths;
  loaded._compile(result.outputFiles[0].text, loaded.filename);
  // Use actual toolbar and contextBridge preload, with the same local asset rewrites
  // as cos-browser-toolbar-electron.cjs. No simulated focus-address recipient.
  await build({ entryPoints: [path.join(root, 'src/renderer/cos-browser.ts')], bundle: true,
    format: 'esm', platform: 'browser', outfile: path.join(fixture, 'toolbar.js') });
  await build({ entryPoints: [path.join(root, 'src/preload/cos-browser.ts')], bundle: true,
    format: 'cjs', platform: 'node', external: ['electron'], outfile: path.join(fixture, 'cos-browser.js') });
  const source = file => fs.readFileSync(path.join(root, 'src/renderer', file), 'utf8');
  fs.writeFileSync(path.join(fixture, 'cos-browser.html'), source('cos-browser.html').replace('./cos-browser.ts', './toolbar.js'));
  fs.writeFileSync(path.join(fixture, 'cos-browser.css'), source('cos-browser.css'));
  let icons = source('icons.css');
  for (const asset of ['@phosphor-icons/web/regular/Phosphor.woff2', '@phosphor-icons/web/fill/Phosphor-Fill.woff2']) {
    const name = path.basename(asset);
    fs.copyFileSync(require.resolve(asset), path.join(fixture, name));
    icons = icons.replace(asset, name);
  }
  fs.writeFileSync(path.join(fixture, 'icons.css'), icons);
  fs.writeFileSync(path.join(fixture, 'cos-browser-worker.js'), '');
  return loaded.exports.CosBrowser;
}
async function loaded(id, url) {
  const contents = host.views.get(id).webContents;
  await waitFor('page committed ' + url, () => contents.getURL() === url && !contents.isLoading() &&
    host.model.tab(id)?.url === url && host.model.tab(id)?.pendingUrl === undefined);
  return contents;
}
const addressState = toolbar => toolbar.executeJavaScript(`(() => {
  const address = document.getElementById('address');
  return address && { value: address.value, focused: document.activeElement === address,
    disabled: address.disabled, start: address.selectionStart, end: address.selectionEnd,
    tabCount: document.querySelectorAll('.tab').length };
})()`);
async function focus(frame, contents) {
  // Explicit native focus on our own fixture window/view only; never send OS-level input.
  frame.base.focus();
  contents.focus();
  await waitFor('fixture native window and contents focus', () =>
    frame.base.isVisible() && frame.base.isFocused() && contents.isFocused());
}
function observe(contents) {
  const records = [];
  // Register after production wiring: only observe Electron's actual event and cancellation.
  contents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown') records.push({ key: input.key, control: input.control,
      meta: input.meta, alt: input.alt, shift: input.shift, prevented: event.defaultPrevented });
  });
  return records;
}
function press(contents, key, modifiers = [modifier]) {
  check();
  contents.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers });
  contents.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers });
}
async function accepted(contents, records, key, modifiers = [modifier]) {
  const before = records.length;
  press(contents, key, modifiers);
  await waitFor('native keyDown ' + key, () => records.length > before);
  assert.equal(records.length, before + 1);
  const record = records[before];
  assert.equal(record.key.toLowerCase(), key.toLowerCase());
  assert.equal(record.control, modifier === 'control');
  assert.equal(record.meta, modifier === 'meta');
  assert.equal(record.prevented, true, 'Production host must consume the shortcut');
  return record;
}
async function selectedAddress(frame, toolbar, url, count) {
  await waitFor('real toolbar address focus and selection', async () => {
    const state = await addressState(toolbar);
    return frame.base.isFocused() && toolbar.isFocused() && state?.focused && !state.disabled &&
      state.value === url && state.start === 0 && state.end === url.length && state.tabCount === count;
  });
  return addressState(toolbar);
}

app.whenReady().then(async () => {
  check();
  const ses = session.fromPartition('cos-shortcuts-local');
  ses.protocol.handle('https', request => {
    const url = new URL(request.url);
    if (url.origin !== origin || !['/a', '/b', '/hidden'].includes(url.pathname)) return new Response('', { status: 404 });
    return new Response('<!doctype html><title>Local shortcut fixture</title><input id="editor" value="local draft text">', {
      headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'" }
    });
  });
  ses.protocol.handle('http', () => new Response('', { status: 404 }));
  session.fromPartition('cos-browser-ui').webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] },
    (_details, done) => done({ cancel: true }));
  const CosBrowser = await loadHostAndToolbar();
  check();
  host = new CosBrowser({ preloadDir: fixture, rendererDir: fixture, rendererUrl: () => null });
  host.configure(ses);
  host.ses = ses;
  host.browserEpoch++;
  const windowId = host.control.createWindow({ url: origin + '/a', focused: true, state: 'normal', type: 'normal' });
  const activeId = host.model.activeTab(windowId);
  const page = await loaded(activeId, origin + '/a');
  const frame = host.frames.get(windowId);
  const toolbar = frame.toolbar.webContents;
  const backgroundId = host.control.createTab(windowId, origin + '/b', { active: false });
  const background = await loaded(backgroundId, origin + '/b');
  const hiddenWindowId = host.control.createWindow({ url: origin + '/hidden', focused: false, state: 'minimized', type: 'normal' });
  const hiddenId = host.model.activeTab(hiddenWindowId);
  const hidden = await loaded(hiddenId, origin + '/hidden');
  assert.equal(host.frames.get(hiddenWindowId).base.isVisible(), false);
  assert.equal(host.views.get(backgroundId).getVisible(), false);
  const pageKeys = observe(page);
  const toolbarKeys = observe(toolbar);
  const backgroundKeys = observe(background);
  const hiddenKeys = observe(hidden);
  const originalIds = [activeId, backgroundId];
  await waitFor('actual toolbar ready', async () => {
    if (toolbar.isLoading()) return false;
    const state = await addressState(toolbar);
    return state?.value === origin + '/a' && state.tabCount === 2 && !state.disabled;
  });
  await focus(frame, page);
  await page.executeJavaScript("document.getElementById('editor').focus()");
  assert.equal(page.debugger.isAttached(), false);

  // An ordinary editing accelerator must remain in the page.
  let before = pageKeys.length;
  press(page, 'A');
  await waitFor('native editing accelerator', () => pageKeys.length > before);
  assert.equal(pageKeys[before].prevented, false);
  await waitFor('native editor selection', () => page.executeJavaScript(`(() => {
    const editor = document.getElementById('editor');
    return editor.selectionStart === 0 && editor.selectionEnd === editor.value.length;
  })()`));
  const l = await accepted(page, pageKeys, 'L');
  const selected = await selectedAddress(frame, toolbar, origin + '/a', 2);
  assert.deepEqual(host.model.tabsOf(windowId), originalIds);
  console.log(JSON.stringify({ phase: 'page-address-shortcut', input: l, selected }));

  // DOM-only synthetic events are not native browser accelerators.
  before = pageKeys.length;
  await page.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', {
    key: 't', ctrlKey: ${modifier === 'control'}, metaKey: ${modifier === 'meta'}, bubbles: true
  })); void 0`);
  assert.equal(pageKeys.length, before);
  assert.deepEqual(host.model.tabsOf(windowId), originalIds);

  // Targeted delivery to inactive/hidden WebContents may be refused by Electron itself.
  // Record native delivery separately; either way, it must not create a tab or steal focus.
  for (const [name, contents, records] of [['background', background, backgroundKeys], ['hidden-window', hidden, hiddenKeys]]) {
    const prior = records.length;
    press(contents, 'T');
    await sleep(150);
    assert.deepEqual(host.model.tabsOf(windowId), originalIds);
    assert.deepEqual(host.model.tabsOf(hiddenWindowId), [hiddenId]);
    assert.equal(host.model.activeTab(windowId), activeId);
    assert.equal(host.frames.get(hiddenWindowId).base.isVisible(), false);
    assert.equal(frame.base.isFocused(), true);
    assert.equal(toolbar.isFocused(), true);
    assert.ok(records.slice(prior).every(record => !record.prevented));
    console.log(JSON.stringify({ phase: 'non-owner-input', target: name, delivered: records.slice(prior) }));
  }

  // T from toolbar, then T from the page; both must create exactly one real blank
  // tab through the existing owner. Close only fixture-created blanks between cases.
  for (const [name, contents, records] of [['toolbar', toolbar, toolbarKeys], ['page', page, pageKeys]]) {
    await focus(frame, contents);
    const t = await accepted(contents, records, 'T');
    await waitFor('one new active tab', () => host.model.tabsOf(windowId).length === 3);
    const newId = host.model.activeTab(windowId);
    assert.ok(!originalIds.includes(newId));
    assert.deepEqual(host.model.tabsOf(hiddenWindowId), [hiddenId]);
    await loaded(newId, 'about:blank');
    const blankAddress = await selectedAddress(frame, toolbar, '', 3);
    assert.equal(host.views.get(activeId).webContents, page);
    assert.equal(page.getURL(), origin + '/a');
    assert.equal(await page.executeJavaScript("document.getElementById('editor').value"), 'local draft text');
    assert.equal(background.getURL(), origin + '/b');
    console.log(JSON.stringify({ phase: 'new-tab-shortcut', source: name, input: t, newId, blankAddress }));
    host.control.closeTab(newId);
    host.control.activate(activeId);
    await waitFor('original toolbar state restored', async () => {
      const state = await addressState(toolbar);
      return state?.value === origin + '/a' && state.tabCount === 2;
    });
    assert.deepEqual(host.model.tabsOf(windowId), originalIds);
  }
  console.log(JSON.stringify({ phase: 'environment', electron: process.versions.electron,
    chrome: process.versions.chrome, platform: process.platform, modifier }));
  finish();
}).catch(finish);
