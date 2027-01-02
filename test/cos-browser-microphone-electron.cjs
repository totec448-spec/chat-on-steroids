/** Local Electron acceptance: real browser permission callbacks, synthetic devices only.
 * Run with: node test/cos-browser-microphone-electron.cjs
 * No TLS overrides: the isolated session's protocol handler serves the reserved test origin
 * directly, with no network request or TLS handshake. This tests secure-context permission behavior.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
if (!process.versions.electron) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-microphone-check-'));
  let code = 1;
  try {
    const env = { ...process.env, COS_MIC_FIXTURE_DIR: fixture };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = require('node:child_process').spawnSync(require('electron'), [
      '--use-fake-device-for-media-stream', '--disable-background-networking', __filename
    ], { env, encoding: 'utf8', windowsHide: false, timeout: 35_000 });
    process.stdout.write(result.stdout || '');
    process.stderr.write(result.stderr || '');
    if (result.error) console.error(result.error);
    code = result.status ?? 1;
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  process.exit(code);
}

const { app, dialog, session } = require('electron');
const { build } = require('esbuild');
const Module = require('node:module');
const fixture = process.env.COS_MIC_FIXTURE_DIR;
assert.ok(fixture && path.basename(fixture).startsWith('cos-microphone-check-'));
assert.ok(app.commandLine.hasSwitch('use-fake-device-for-media-stream'), 'Fake media devices are mandatory');
assert.equal(app.commandLine.hasSwitch('use-fake-ui-for-media-stream'), false, 'No Chromium automatic consent');
assert.equal(app.commandLine.hasSwitch('ignore-certificate-errors'), false);
assert.equal(app.commandLine.hasSwitch('allow-insecure-localhost'), false);
const profile = path.join(fixture, 'profile');
fs.mkdirSync(profile);
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.on('window-all-closed', () => {});
const origin = 'https://cos-microphone.invalid';
const pageA = origin + '/a';
const pageB = origin + '/b';
const root = path.resolve(__dirname, '..');
const deadline = setTimeout(() => { console.error('Microphone fixture timed out'); app.exit(1); }, 30_000);

async function waitFor(label, predicate) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out: ' + label);
}

async function loadHost() {
  const result = await build({
    stdin: { resolveDir: root, loader: 'ts', contents: "export { CosBrowser } from './src/main/cos-browser/host.ts';" },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false, logLevel: 'silent'
  });
  const loaded = new Module(path.join(fixture, 'host.cjs'));
  loaded.filename = path.join(fixture, 'host.cjs');
  loaded.paths = module.paths;
  loaded._compile(result.outputFiles[0].text, loaded.filename);
  return loaded.exports.CosBrowser;
}

// Observe real native handler inputs and decisions; never substitute a permission decision.
function observePermissions(ses, events) {
  const installCheck = ses.setPermissionCheckHandler.bind(ses);
  const installRequest = ses.setPermissionRequestHandler.bind(ses);
  ses.setPermissionCheckHandler = handler => installCheck((contents, permission, requestingOrigin, details) => {
    const allowed = handler(contents, permission, requestingOrigin, details);
    if (permission === 'media') events.push({ kind: 'check', permission, requestingOrigin, details, allowed });
    return allowed;
  });
  ses.setPermissionRequestHandler = handler => installRequest((contents, permission, callback, details) =>
    handler(contents, permission, allowed => {
      if (permission === 'media' || permission === 'display-capture') events.push({ kind: 'request', permission, details, allowed });
      callback(allowed);
    }, details));
}

async function capture(contents, constraints) {
  return contents.executeJavaScript(`(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia(${JSON.stringify(constraints)});
      try {
        return { ok: true, audio: stream.getAudioTracks().length, video: stream.getVideoTracks().length,
          labels: stream.getAudioTracks().map(track => track.label) };
      } finally { stream.getTracks().forEach(track => track.stop()); }
    } catch (error) { return { ok: false, name: error.name, message: error.message }; }
  })()`);
}

app.whenReady().then(async () => {
  let host;
  const originalPrompt = dialog.showMessageBox;
  try {
    // The toolbar and worker preload are not part of the media owner. No companion is loaded.
    fs.writeFileSync(path.join(fixture, 'cos-browser.html'), '<!doctype html><title>Local microphone fixture toolbar</title>');
    fs.writeFileSync(path.join(fixture, 'cos-browser.js'), '');
    fs.writeFileSync(path.join(fixture, 'cos-browser-worker.js'), '');
    const ses = session.fromPartition('cos-microphone-fixture');
    const events = [];
    observePermissions(ses, events);
    // Reserved HTTPS origin is backed entirely by a local response, never by a remote site.
    ses.protocol.handle('https', request => {
      const url = new URL(request.url);
      if (url.origin !== origin || !['/a', '/b'].includes(url.pathname)) return new Response('', { status: 404 });
      return new Response('<!doctype html><title>Local synthetic microphone fixture</title>', {
        headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'" }
      });
    });
    ses.protocol.handle('http', () => new Response('', { status: 404 }));
    session.fromPartition('cos-browser-ui').webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, done) => done({ cancel: true }));
    const CosBrowser = await loadHost();
    host = new CosBrowser({ preloadDir: fixture, rendererDir: fixture, rendererUrl: () => null });
    host.configure(ses);
    host.ses = ses;
    host.browserEpoch++;

    // Explicit fixture decisions replace only the native dialog, never Chromium's handlers.
    const decisions = [];
    const prompts = [];
    dialog.showMessageBox = async (parent, options) => {
      const response = decisions.shift();
      prompts.push(response ?? 'unexpected');
      assert.ok([...host.frames.values()].some(frame => frame.base === parent));
      assert.equal(options.defaultId, 0);
      assert.equal(options.cancelId, 0);
      assert.deepEqual(options.buttons, ['Deny', 'Allow microphone']);
      assert.ok(options.message.includes(origin));
      assert.ok(response === 0 || response === 1, 'Unexpected consent dialog');
      return { response, checkboxChecked: false };
    };

    const windowId = host.control.createWindow({ url: pageA, focused: true, state: 'normal', type: 'normal' });
    const tabId = host.model.activeTab(windowId);
    const contents = host.views.get(tabId).webContents;
    const loaded = url => waitFor('committed visible page ' + url, () =>
      contents.getURL() === url && !contents.isLoading() && host.model.tab(tabId)?.url === url &&
      host.model.tab(tabId)?.pendingUrl === undefined);
    await loaded(pageA);
    assert.equal(await contents.executeJavaScript('isSecureContext'), true);
    assert.equal(await contents.executeJavaScript('location.origin'), origin);
    await waitFor('native window visibility', () => host.frames.get(windowId).base.isVisible());
    assert.equal(host.views.get(tabId).getVisible(), true);

    const audio = { audio: true, video: false };
    const query = () => contents.executeJavaScript("navigator.permissions.query({name:'microphone'}).then(p => p.state)");
    const before = await query();
    assert.equal(before, 'denied');
    decisions.push(0);
    const denied = await capture(contents, audio);
    console.log(JSON.stringify({ step: 'deny', before, denied, events, prompts }));
    assert.equal(denied.ok, false);
    assert.equal(denied.name, 'NotAllowedError');
    assert.deepEqual(prompts, [0]);
    assert.ok(events.some(event => event.kind === 'request' && !event.allowed));

    decisions.push(1);
    const allowed = await capture(contents, audio);
    console.log(JSON.stringify({ step: 'allow', allowed, events, prompts }));
    assert.equal(allowed.ok, true);
    assert.equal(allowed.audio, 1);
    assert.equal(allowed.video, 0);
    assert.ok(allowed.labels.every(label => /fake/i.test(label)), 'Only a Chromium fake audio track is acceptable');
    assert.deepEqual(prompts, [0, 1]);
    assert.ok(events.some(event => event.kind === 'request' && event.allowed));
    const after = await query();
    assert.equal(after, 'granted', 'Native permission status must reflect explicit audio consent');
    const repeat = await capture(contents, audio);
    assert.equal(repeat.ok, true);
    assert.deepEqual(prompts, [0, 1]);
    assert.ok(events.some(event => event.kind === 'check' && event.allowed), 'Native permission check must observe the grant');

    const video = await capture(contents, { audio: false, video: true });
    assert.equal(video.ok, false);
    assert.deepEqual(prompts, [0, 1]);
    host.control.navigate(tabId, pageB);
    await loaded(pageB);
    const revoked = await query();
    assert.equal(revoked, 'denied');
    decisions.push(0);
    const afterNavigation = await capture(contents, audio);
    assert.equal(afterNavigation.ok, false);
    assert.deepEqual(prompts, [0, 1, 0]);
    assert.equal(decisions.length, 0);
    console.log(JSON.stringify({ step: 'revoke', before, after, revoked, video, afterNavigation, events, prompts }));
    console.log('Native Electron secure-context synthetic microphone consent, check and navigation revocation: PASS');
  } finally {
    dialog.showMessageBox = originalPrompt;
    host?.stop();
  }
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
