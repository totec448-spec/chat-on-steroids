// Real production renderer in an isolated Electron window. All settings and profile names are fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { fixtureServer, root } = require('./fixtures/readme-fixture.cjs');
const output = path.join(root, 'outputs/chrome-profile-picker');
app.setPath('userData', path.join(output, 'runtime'));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) { if (await check()) return; await wait(50); }
  throw new Error('Timed out: ' + label);
}
app.whenReady().then(async () => {
  fs.mkdirSync(output, { recursive: true });
  const server = await fixtureServer({ sidebar: true });
  const win = new BrowserWindow({ show: false, width: 1100, height: 900,
    webPreferences: { sandbox: true, backgroundThrottling: false } });
  const js = code => win.webContents.executeJavaScript(code);
  try {
    await win.loadURL(server.resolvedUrls.local[0] + 'fixture.html?lang=en');
    await until(() => js('!!window.ready'), 'production renderer ready');
    await js(`for (const d of document.querySelectorAll('dialog[open]')) d.close();
      document.getElementById('workspaceSettings')?.click();
      document.querySelector('#tabs [data-tab="agents-browser"]')?.click();`);
    await until(() => js('document.querySelector(".automation-content").dataset.agentsCurrent === "browser"'), 'Browser & history settings');
    await js('document.getElementById("chatBrowser").scrollIntoView({block:"center"})');
    const capture = async name => {
      await js('document.fonts.ready');
      await js('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
      fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG());
    };
    await capture('other-platform-before');
    assert.equal(await js('document.getElementById("chromeProfileRow").hidden'), true);
    await js(`(async () => {
      window.profileFixture = structuredClone((await api.getState()).data);
      window.profileFixture.platform = { family: 'windows', name: 'Windows', desktopAutomation: true };
      window.profileFixture.config.ui = { ...window.profileFixture.config.ui, chatBrowser: 'chrome', chromeProfile: null };
      window.fixtureProfiles = ['Default', 'Profile 3'];
      api.listChromeProfileDirectories = async () => ({ ok: true, data: window.fixtureProfiles });
      api.saveSettings = async patch => { window.profileFixture.config = { ...window.profileFixture.config, ...patch }; return { ok: true, data: window.profileFixture }; };
      window.pushState(window.profileFixture);
      document.getElementById('chromeProfile').dispatchEvent(new Event('focus'));
    })()`);
    await until(() => js('document.getElementById("chromeProfile").options.length === 3'), 'enumerated fixture profiles');
    assert.equal(await js('document.getElementById("chromeProfileRow").hidden'), false);
    await js(`const p = document.getElementById('chromeProfile'); p.value = 'Profile 3'; p.dispatchEvent(new Event('change', { bubbles: true })); p.blur();`);
    await until(() => js('window.profileFixture.config.ui.chromeProfile === "Profile 3"'), 'save selected profile');
    assert.equal(await js('document.getElementById("chromeProfile").value'), 'Profile 3');
    win.setSize(1101, 900);
    await js('document.getElementById("chromeProfile").scrollIntoView({block:"center"})');
    await capture('windows-chrome-after');
    await js(`document.querySelector('[data-language="de"]').click()`);
    await until(() => js('document.documentElement.lang === "de"'), 'German language');
    assert.equal(await js('document.getElementById("chromeProfile").options[0].textContent'), 'Chrome-Standard');
    win.setSize(720, 900);
    await js('document.getElementById("chromeProfile").scrollIntoView({block:"center"})');
    await capture('windows-chrome-narrow-german');
    const layout = await js(`(() => { const row = document.getElementById('chromeProfileRow'); const select = document.getElementById('chromeProfile');
      const a = row.getBoundingClientRect(), b = select.getBoundingClientRect(); return { visible: b.width > 0 && b.height > 0, fits: b.left >= a.left && b.right <= a.right + 1, overflow: row.scrollWidth > row.clientWidth + 1 }; })()`);
    assert.deepEqual(layout, { visible: true, fits: true, overflow: false });
    await js(`window.profileFixture = { ...window.profileFixture, config: { ...window.profileFixture.config, ui: { ...window.profileFixture.config.ui, chatBrowser: 'edge' } } }; window.pushState(window.profileFixture)`);
    assert.equal(await js('document.getElementById("chromeProfileRow").hidden'), true);
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ ok: true, checkedAt: new Date().toISOString(), layout }));
    console.log('PASS: isolated Electron Chrome startup profile settings, saved value, German default, narrow layout and other-browser hiding.');
  } finally { win.destroy(); await server.close(); }
}).then(() => app.exit(0)).catch(error => { fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ ok: false, checkedAt: new Date().toISOString(), error: String(error.stack || error) })); console.error(error); app.exit(1); });
