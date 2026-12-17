// Real Desktop Ask window, isolated Electron profile and placeholder prompt.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildSync } = require('esbuild');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'outputs/desktop-ask-observe');
fs.mkdirSync(output, { recursive: true });
const profile = fs.mkdtempSync(path.join(output, 'profile-'));
const bundle = path.join(profile, 'ask-proof.cjs');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setPath('crashDumps', profile);
app.setAppLogsPath(path.join(profile, 'logs'));
delete process.env.ELECTRON_RENDERER_URL;
// Closing one prompt must not end the fixture before the next prompt is opened.
app.on('window-all-closed', () => {});
const waitFor = async (probe) => {
  const until = Date.now() + 10000;
  while (Date.now() < until) {
    const value = await probe();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('Desktop Ask did not become ready');
};

app.whenReady().then(async () => {
  buildSync({ stdin: { contents: "export {showDesktopAskPrompt, currentDesktopAsk, answerDesktopAsk} from './src/main/desktop-ask-window.ts'; export {getConfig} from './src/main/config.ts'; export {setMainTextTranslations} from './src/main/main-texts.ts';",
    resolveDir: root, loader: 'ts' }, outfile: bundle, bundle: true, platform: 'node', format: 'cjs',
    // Keep the production renderer/preload paths without writing to the build tree.
    define: { __dirname: JSON.stringify(path.join(root, 'out/main')) },
    packages: 'external', logLevel: 'error' });
  const { showDesktopAskPrompt, currentDesktopAsk, answerDesktopAsk, getConfig, setMainTextTranslations } = require(bundle);
  getConfig().ui.theme = 'light';
  const capture = async (name, prompt, expected) => {
    const answer = showDesktopAskPrompt(prompt);
    const win = await waitFor(() => BrowserWindow.getAllWindows().find(w => w.isVisible()));
    const pending = currentDesktopAsk();
    assert.equal(pending.step, expected);
    try {
      const state = await win.webContents.executeJavaScript(`(() => {
        const step=document.getElementById('step'), actions=document.querySelector('.desktop-ask-actions');
        return {step:step.textContent, clipped:step.scrollHeight>step.clientHeight+1,
          buttonsVisible:actions.getBoundingClientRect().bottom<=innerHeight+1};
      })()`);
      assert.equal(state.step, expected);
      assert.equal(state.clipped, false, 'Desktop Ask step clipped: ' + expected);
      assert.equal(state.buttonsVisible, true);
      if (name) fs.writeFileSync(path.join(output, name + '.png'),
        (await win.webContents.capturePage(undefined, { stayAwake: true })).toPNG());
    } finally {
      assert.equal(answerDesktopAsk(pending.id, 'not-now'), true);
      assert.equal(await answer, 'not-now');
    }
  };
  const prompt = { words: 'click', app: 'Fixture.exe', chat: 'Demo chat' };
  getConfig().ui.language = 'en';
  await capture('before', prompt, 'Click in Fixture.exe');
  await capture('after', { ...prompt, observe: true }, 'Click in Fixture.exe, then read the window');
  const ja = JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/ja.json'), 'utf8'));
  setMainTextTranslations(ja);
  getConfig().ui.language = 'ja';
  const long = '界'.repeat(80);
  const expected = ja['{0}, then read the window'].replace('{0}', ja['{0} in {1}'].replace('{0}', ja.Click).replace('{1}', long));
  await capture(null, { ...prompt, app: long, observe: true }, expected);
  const abort = new AbortController();
  const cancelled = showDesktopAskPrompt({ ...prompt, observe: true }, abort.signal);
  const panel = await waitFor(() => BrowserWindow.getAllWindows().find(w => w.isVisible()));
  const pending = currentDesktopAsk();
  abort.abort();
  assert.equal(await cancelled, 'cancelled');
  assert.equal(currentDesktopAsk(), null);
  assert.equal(panel.isDestroyed(), true);
  assert.equal(answerDesktopAsk(pending.id, 'go'), false);
  console.log('PASS: real Desktop Ask renders ordinary and observed input, long localized names, and closes on cancellation.');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
process.on('exit', () => {
  fs.rmSync(bundle, { force: true });
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Chromium can still hold a file on Windows. */ }
});
