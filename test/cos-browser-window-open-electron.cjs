// Observe the native window-open contract on local synthetic documents only.
// This check deliberately denies every popup; it never opens a provider or external browser.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
if (!process.versions.electron) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-window-open-'));
  let code = 1;
  try {
    const env = { ...process.env, COS_WINDOW_OPEN_TEST_PROFILE: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = require('node:child_process').spawnSync(require('electron'), [__filename], {
      env, encoding: 'utf8', timeout: 30000, windowsHide: false
    });
    process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
    if (result.error) console.error(result.error);
    code = result.status ?? 1;
  } finally { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  process.exit(code);
}
const { app, BrowserWindow, session } = require('electron');
const profile = process.env.COS_WINDOW_OPEN_TEST_PROFILE;
assert.ok(profile && path.basename(profile).startsWith('cos-window-open-'));
app.setPath('userData', profile);
app.on('window-all-closed', () => {});
const origin = 'https://cos-window-open.invalid';
app.whenReady().then(async () => {
  const ses = session.fromPartition('cos-window-open-local');
  ses.protocol.handle('https', request => {
    const url = new URL(request.url);
    if (url.origin !== origin || url.pathname !== '/') return new Response('', { status: 404 });
    return new Response('<!doctype html><a id="link" style="display:block;width:250px;height:50px" href="/destination" target="_blank">Open link</a>', {
      headers: { 'content-type': 'text/html' }
    });
  });
  ses.protocol.handle('http', () => new Response('', { status: 404 }));
  const win = new BrowserWindow({ show: false, width: 500, height: 300, webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  try {
    const events = [];
    let phase = '';
    win.webContents.setWindowOpenHandler(details => { events.push({ phase, details }); return { action: 'deny' }; });
    await win.loadURL(origin + '/');
    win.show(); win.focus(); win.webContents.focus();
    await win.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    win.webContents.debugger.attach('1.3');
    const point = await win.webContents.executeJavaScript("(() => { const r=document.querySelector('a').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)} })()");
    const wait = async n => {
      const deadline = Date.now() + 5000;
      while (events.length < n && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(events.length, n, phase);
    };
    phase = 'native-click';
    await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
    await wait(1);
    await win.loadURL(origin + '/');
    phase = 'script-anchor';
    await win.webContents.executeJavaScript("document.querySelector('a').click()", false);
    await wait(2);
    await win.loadURL(origin + '/');
    phase = 'script-window-open';
    await win.webContents.executeJavaScript("window.open('/destination','_blank');void 0", false);
    await wait(3);
    assert.ok(events.every(event => event.details.url === origin + '/destination'));
    // A new Electron version exposing different information requires a policy review.
    assert.deepEqual(events[0].details, events[1].details);
    assert.deepEqual(events[0].details, events[2].details);
    assert.equal(win.webContents.getURL(), origin + '/');
    console.log(JSON.stringify(events));
    console.log('Native window-open disposition observation: PASS');
  } finally { win.destroy(); }
}).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
