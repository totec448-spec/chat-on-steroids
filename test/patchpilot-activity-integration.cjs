'use strict';
// Runs with Playwright outside the extension. The browser gets a disposable profile.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require(process.env.PATCHPILOT_PLAYWRIGHT);
const A = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const B = '11111111-2222-3333-4444-555555555555';
const NO_WORD = {};
const ACTIVE = { historyRetry: { wanted: true } };
const IDLE = { historyRetry: { wanted: false } };
const cases = [];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async callback => {
  for (let i = 0; i < 200; i++) {
    if (await callback()) return;
    await delay(25);
  }
  throw new Error('fixture condition timed out');
};

async function main() {
  const output = path.resolve(process.argv[2]);
  await fs.mkdir(output, { recursive: true });
  const extension = path.join(output, 'extension');
  await fs.cp(path.resolve(__dirname, '../extension'), extension, { recursive: true, errorOnExist: true, force: false });
  const manifestPath = path.join(extension, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  manifest.content_scripts[0].js.unshift('patchpilot-probe.js');
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const clockSource = (await fs.readFile(process.env.PATCHPILOT_CLOCK, 'utf8')).split('module.exports')[0];
  await fs.writeFile(path.join(extension, 'patchpilot-probe.js'), clockSource + `
    const probeClock = createClock(Date.now());
    const probeStart = probeClock.now();
    Date.now = probeClock.now;
    Object.defineProperty(performance, 'now', { value: () => probeClock.now() - probeStart });
    const nativeTimeout = window.setTimeout.bind(window);
    const nativeClear = window.clearTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) =>
      ms === 30000 ? -probeClock.setTimeout(() => fn(...args), ms) : nativeTimeout(fn, ms, ...args);
    window.clearTimeout = id => id < 0 ? probeClock.clearTimeout(-id) : nativeClear(id);
    globalThis.CLF_TEST_HOOK = api => {
      api.recoverConversationLoad(Date.now());
      document.documentElement.dataset.probe = 'ready';
      document.addEventListener('patchpilot-probe', async () => {
        const root = document.documentElement;
        const { action, value, seq } = JSON.parse(root.dataset.command);
        let result;
        try {
          if (action === 'pull') result = await api.pullActivity();
          if (action === 'clock') result = await probeClock.advance(value);
          if (action === 'recover') result = api.recoverConversationLoad(Date.now());
          if (action === 'observe') result = api.observe();
          if (action === 'ipc') result = await chrome.runtime.sendMessage(value);
        } catch (e) { result = { error: String(e) }; }
        root.setAttribute('data-result-' + seq, JSON.stringify({ result }));
      });
    };
  `);
  let activity = NO_WORD, pending = null, activityCount = 0;
  const bridge = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const answer = data => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    if (url.pathname === '/hello') return answer({ app: 'chat-on-steroids', bridge: 15, paired: true });
    if (url.pathname === '/pair') return answer({ token: 'integration-fixture-only' });
    if (url.pathname !== '/activity') return answer({});
    activityCount++;
    if (activity === 'failed') {
      response.writeHead(503, { 'Content-Type': 'application/json' });
      return response.end('{"error":"fixture failure"}');
    }
    if (activity === 'pending') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.flushHeaders();
      pending = response;
      return;
    }
    return answer({ stream: [], entries: [], ...activity });
  });
  await new Promise((resolve, reject) => bridge.once('error', reject).listen(8765, '127.0.0.1', resolve));
  let context;
  try {
    context = await chromium.launchPersistentContext(path.join(output, 'profile'), {
      channel: 'chromium', headless: true, chromiumSandbox: true,
      args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension,
        '--proxy-server=http://127.0.0.1:1', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',
        '--disable-background-networking', '--disable-crashpad-for-testing'],
      ignoreDefaultArgs: ['--disable-back-forward-cache']
    });
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname !== 'chatgpt.com' || !route.request().isNavigationRequest()) return route.abort();
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><main>Unable to load conversation <button type="button">Retry</button></main>' });
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 10000 });
    const browserVersion = context.browser()?.version() || await worker.evaluate(() => navigator.userAgent);
    let serial = 0;
    async function command(page, action, value) {
      const seq = ++serial;
      await page.evaluate(command => {
        document.documentElement.dataset.command = JSON.stringify(command);
        document.dispatchEvent(new Event('patchpilot-probe'));
      }, { action, value, seq });
      await page.waitForFunction(seq => document.documentElement.hasAttribute('data-result-' + seq), seq, { timeout: 12000 });
      const data = JSON.parse(await page.locator('html').getAttribute('data-result-' + seq));
      assert.equal(data.result?.error, undefined);
      return data.result;
    }
    async function tab() {
      activity = NO_WORD;
      const page = await context.newPage();
      const baseline = activityCount;
      await page.goto('https://chatgpt.com/c/' + A);
      await page.waitForFunction(() => document.documentElement.dataset.probe === 'ready');
      await page.locator('button').evaluate(button => button.addEventListener('click', () => {
        button.dataset.clicks = String(Number(button.dataset.clicks || 0) + 1);
      }));
      await until(() => activityCount > baseline);
      await until(async () => !(await worker.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const key = 'activityOperation:' + tab?.id;
        return (await chrome.storage.session.get(key))[key];
      })));
      return page;
    }
    const clicks = async page => Number(await page.locator('button').getAttribute('data-clicks') || 0);
    async function check(name, run) {
      let page;
      try {
        page = await tab();
        cases.push({ name, passed: true, observation: await run(page) });
      } catch (error) {
        cases.push({ name, passed: false, error: String(error) });
      } finally { await page?.close(); }
    }
    const pull = (page, response) => { activity = response; return command(page, 'pull'); };
    const status = () => worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return chrome.tabs.sendMessage(tab.id, { type: 'clf-page-status' });
    });
    async function recover(page, elapsed, expected) {
      await command(page, 'clock', elapsed);
      await command(page, 'recover');
      const actual = await clicks(page);
      assert.equal(actual, expected);
      return { expected, actual };
    }
    await check('fresh idle', async page => { await pull(page, IDLE); return recover(page, 120000, 0); });
    await check('stale idle', async page => { await pull(page, IDLE); return recover(page, 120001, 0); });
    await check('missing permission after timeout', page => recover(page, 60000, 0));
    await check('failed first pull', async page => {
      await pull(page, 'failed'); return recover(page, 5000, 0);
    });
    await check('fresh positive without until', async page => { await pull(page, ACTIVE); return recover(page, 6000, 1); });
    await check('positive during provider cooldown', async page => {
      await pull(page, ACTIVE);
      await page.evaluate(conversationId => {
        const observedAt = Date.now();
        window.postMessage({type: 'cos-history-rate-limit', conversationId, observedAt,
          retryAt: observedAt + 600000}, location.origin);
      }, A);
      return recover(page, 6000, 0);
    });
    await check('positive followed by malformed refresh and manual Retry', async page => {
      await pull(page, ACTIVE);
      await pull(page, {historyRetry: { wanted: 'true' }});
      await recover(page, 6000, 0);
      await page.getByRole('button', {name: 'Retry'}).click();
      assert.equal(await clicks(page), 1);
      return { auto: 0, manual: 1 };
    });
    await check('positive followed by failed or missing refresh', async page => {
      await pull(page, ACTIVE);
      await pull(page, 'failed');
      await recover(page, 6000, 0);
      await pull(page, ACTIVE);
      await pull(page, NO_WORD);
      return recover(page, 6000, 0);
    });
    await check('trusted native Stop while an affirmative response is pending', async page => {
      activity = 'pending';
      pending = null;
      const first = command(page, 'pull');
      await until(() => pending);
      await command(page, 'clock', 1);
      await page.evaluate(() => {
        const stop = document.createElement('button');
        stop.dataset.testid = 'stop-button';
        stop.textContent = 'Stop';
        stop.addEventListener('click', () => setTimeout(() => stop.remove(), 0));
        document.body.append(stop);
      });
      await page.getByRole('button', {name: 'Stop'}).click();
      await page.getByRole('button', {name: 'Stop'}).waitFor({ state: 'detached' });
      pending.end(JSON.stringify({ ...ACTIVE, stream: [], entries: [] }));
      await first;
      return recover(page, 6000, 0);
    });
    await check('slow body, overlapping pull and late permission', async page => {
      activity = 'pending';
      pending = null;
      const first = command(page, 'pull');
      await until(() => pending);
      const count = activityCount;
      await command(page, 'clock', 15001);
      await command(page, 'pull');
      assert.equal(activityCount, count);
      pending.end(JSON.stringify({ entries: [], stream: [], ...ACTIVE, sessionId: 'late-fixture-session' }));
      await first;
      assert.equal((await status()).session, 'late-fixture-session');
      return recover(page, 1, 0);
    });
    await check('A to B to A before next observation', async page => {
      await pull(page, ACTIVE);
      await page.evaluate(([a, b]) => {
        history.pushState({}, '', '/c/' + b);
        history.pushState({}, '', '/c/' + a);
      }, [A, B]);
      return recover(page, 6000, 0);
    });
    await check('old pending reply cannot update activity after A to B to A', async page => {
      activity = 'pending';
      pending = null;
      const first = command(page, 'pull');
      await until(() => pending);
      await page.evaluate(([a, b]) => {
        history.pushState({}, '', '/c/' + b);
        history.pushState({}, '', '/c/' + a);
      }, [A, B]);
      pending.end(JSON.stringify({ ...ACTIVE, sessionId: 'old-navigation', stream: [], entries: [] }));
      await first;
      assert.notEqual((await status()).session, 'old-navigation');
      return recover(page, 6000, 0);
    });
    await check('browser back and forward revoke an affirmative response', async page => {
      await pull(page, ACTIVE);
      await page.evaluate(b => history.pushState({}, '', '/c/' + b), B);
      await page.goBack();
      assert.equal(new URL(page.url()).pathname, '/c/' + A);
      await recover(page, 6000, 0);
      await page.goForward();
      assert.equal(new URL(page.url()).pathname, '/c/' + B);
      return recover(page, 6000, 0);
    });
    await check('authenticated cancellation does not release an ambiguous request', async page => {
      const identity = {conversationId: A, navigationEpoch: 0, activityEpoch: 0};
      const reservation = await command(page, 'ipc', {type: 'activity_reserve', ...identity});
      assert.equal(reservation.ok, true);
      const operationId = reservation.operationId;
      const cancellationId = 'aaaaaaaa-1111-1111-1111-111111111111';
      const wrong = await command(page, 'ipc', { type: 'activity_cancel', ...identity,
        activityEpoch: 1, operationId, cancellationId });
      assert.equal(wrong.error, 'activity_cancellation_mismatch');
      activity = 'pending';
      pending = null;
      const request = command(page, 'ipc', { type: 'activity', ...identity, operationId });
      await until(() => pending);
      const duplicate = await command(page, 'ipc', { type: 'activity', ...identity, operationId });
      assert.equal(duplicate.ok, false);
      const ack = await command(page, 'ipc', { type: 'activity_cancel', ...identity, operationId, cancellationId });
      assert.equal(ack.state, 'UNKNOWN');
      assert.equal(ack.ok, false);
      assert.equal((await request).state, 'UNKNOWN');
      const blocked = await command(page, 'ipc', { type: 'activity_reserve', ...identity });
      assert.equal(blocked.error, 'activity_unknown_blocked');
      return { cancellation: ack.state, duplicateRejected: true, pollingBlocked: true };
    });
    await check('cancellation before dispatch acknowledges settlement once', async page => {
      const identity = {conversationId: A, navigationEpoch: 0, activityEpoch: 0};
      const reservation = await command(page, 'ipc', {type: 'activity_reserve', ...identity});
      assert.equal(reservation.ok, true);
      const message = { type: 'activity_cancel', ...identity, operationId: reservation.operationId,
        cancellationId: 'aaaaaaaa-2222-2222-2222-222222222222' };
      assert.deepEqual(await command(page, 'ipc', message), {
        ok: true, state: 'SETTLED', operationId: message.operationId, cancellationId: message.cancellationId
      });
      assert.equal((await command(page, 'ipc', message)).ok, false);
      assert.equal((await command(page, 'ipc', { ...message, type: 'activity' })).ok, false);
      return { cancellation: 'SETTLED', duplicateRejected: true };
    });
    await check('MV3 restart cannot reopen a tab with unresolved activity', async page => {
      activity = 'pending';
      pending = null;
      const original = command(page, 'pull').catch(() => undefined);
      await until(() => pending);
      const cdp = await context.newCDPSession(page);
      try {
        const { targetInfos } = await cdp.send('Target.getTargets');
        const liveWorker = targetInfos.find(target => target.type === 'service_worker' && target.url === worker.url());
        assert.ok(liveWorker, 'Chrome did not expose the MV3 worker target');
        const stopped = new Promise(resolve => worker.once('close', resolve));
        assert.equal((await cdp.send('Target.closeTarget', { targetId: liveWorker.targetId })).success, true);
        assert.equal(await Promise.race([stopped.then(() => true), delay(5000).then(() => false)]), true);
      } finally { await cdp.detach(); }
      const count = activityCount;
      const reply = await command(page, 'ipc', {
        type: 'activity_reserve', conversationId: A, navigationEpoch: 0, activityEpoch: 0
      });
      assert.equal(reply.error, 'activity_unknown_blocked');
      assert.equal(activityCount, count);
      await command(page, 'clock', 30001);
      // The old content guard may remain pending. Keep the attached catch until page teardown.
      void original;
      return { workerTerminated: true, pollingBlocked: true };
    });
    const report = { browserVersion, base: '7b1bfad61cb6c8a7ca173fc4af1ce9be221530ec', cases };
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
    if (cases.some(row => !row.passed)) process.exitCode = 1;
  } finally {
    await context?.close();
    bridge.closeAllConnections();
    await new Promise(resolve => bridge.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
