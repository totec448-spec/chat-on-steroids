// A 150% zoom in the smallest window (640 px, UI base zoom 1.17) leaves the renderer about 365 CSS px wide,
// with the sidebar taking half. German and Russian words are long: a heading, a hint or a button label
// that cannot break ran out of its box and was clipped or pushed the page into a sideways scroll.
// This renders the Settings pages from the production page and styles (the README fixture, synthetic data)
// at 360 px and fails when any text of a page reaches past the edge of the box that clips it.
// No build is needed: the fixture serves src/renderer. It never touches the installed app or its data.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { fixtureServer } = require('./fixtures/readme-fixture.cjs');
const { app, BrowserWindow } = require('electron');
const output = path.join(path.resolve(__dirname, '..'), 'outputs/narrow-locale-text');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'runtime')); app.disableHardwareAcceleration();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const TABS = ['home', 'setup', 'general', 'agents-goal', 'agents-models', 'agents-workers', 'agents-tools', 'agents-browser', 'usage', 'activity'];
const PROBE = `(() => {
  const out = [];
  const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
  const name = el => (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(' ').slice(0, 2).join('.') : '') || el.tagName.toLowerCase();
  const page = document.querySelector('.panel.is-active');
  if (!page) return ['no active page'];
  for (const el of page.querySelectorAll('*')) {
    if (el.closest('.sr-only, select, option, svg, .appearance-preview, [hidden]') || !visible(el)) continue;
    if (![...el.childNodes].some(node => node.nodeType === 3 && node.data.trim())) continue;
    let clip = null;
    for (let a = el.parentElement; a; a = a.parentElement) { if (getComputedStyle(a).overflowX !== 'visible') { clip = a; break; } }
    if (!clip || getComputedStyle(el).textOverflow === 'ellipsis') continue;
    const range = document.createRange(); range.selectNodeContents(el);
    const box = range.getBoundingClientRect(), limit = clip.getBoundingClientRect().right;
    if (box.width > 0 && box.right > limit + 1) out.push(name(el) + ' "' + el.textContent.trim().slice(0, 40) + '" ends at ' + Math.round(box.right) + ', its box at ' + Math.round(limit));
  }
  return out;
})()`;
app.whenReady().then(async () => {
  const server = await fixtureServer({ sidebar: true });
  const failures = [];
  try {
    // One window for both languages: a second window of the same fixture fails to load now and then, and the
    // language buttons of Setup switch the live page the way a person does.
    const win = new BrowserWindow({ show: false, width: 360, height: 900, useContentSize: true,
      webPreferences: { sandbox: true, backgroundThrottling: false, zoomFactor: 1 } });
    const js = script => win.webContents.executeJavaScript(script);
    for (let attempt = 0; ; attempt++) {
      try { await win.loadURL(server.resolvedUrls.local[0] + 'fixture.html?lang=en'); break; }
      catch (error) { if (attempt >= 5) throw error; await wait(1000); }
    }
    for (let i = 0; i < 300 && !(await js('window.ready')); i++) await wait(50);
    await wait(600);
    await js(`for (const d of document.querySelectorAll('dialog[open]')) d.close(); document.getElementById('workspaceSettings')?.click()`);
    for (const language of ['de', 'ru']) {
      await js(`document.querySelector('[data-language="${language}"]').click()`); await wait(400);
      assert.equal(await js('document.documentElement.lang'), language, 'the page switched to ' + language);
      for (const tab of TABS) {
        await js(`document.querySelector('#tabs [data-tab="${tab}"]')?.click()`); await wait(250);
        for (const line of await js(PROBE)) failures.push(`${language} ${tab}: ${line}`);
      }
    }
    win.destroy();
  } finally { server.close?.(); }
  fs.writeFileSync(path.join(output, 'result.txt'), failures.join('\n'));
  assert.deepEqual(failures, [], 'Text reaches past the box that clips it at 360 px:\n' + failures.join('\n'));
  console.log('Narrow locale text passed: ' + TABS.length + ' Settings pages in German and Russian at 360 px.');
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
