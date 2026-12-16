import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, flushDurable, resetDurableForTests } from '../src/main/durable.js';
import { initSessionStore, createSession, resetSessionStoreForTests } from '../src/main/session/store.js';
import { observeRequestCorrelation } from '../src/main/session/correlation.js';
import { flushRecorder } from '../src/main/session/recorder.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { stopComputerHelper } from '../src/main/computer/index.js';
import { onLog } from '../src/main/logger.js';
import { makeTempDir, removeTempDir } from './helpers.js';

// Opt-in: real Windows UIA, an owned WPF window, real MCP on loopback.
// No installed CoS profile, tunnel, or physical mouse/keyboard input.
describe.runIf(process.platform === 'win32' && process.env.COS_WINDOWS_OBSERVE_LIVE === '1')('Windows observe live', () => {
  let root: string, endpoint: McpEndpoint, form: ChildProcess;
  let window: { app: string; id: number; title: string };
  let requestId: string;
  let outer = 0, bytes = 0, snapshots = 0, acts = 0, count = 0;
  const stopLog = onLog(entry => {
    if (entry.message.startsWith('desktop timing op=snapshot ')) snapshots++;
    if (entry.message.startsWith('desktop timing op=act ')) acts++;
  });
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  async function rpc(name: string, args: object = {}, allowError = false): Promise<any> {
    outer++;
    const response = await fetch(endpoint.urls.desktop, { method: 'POST', headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-request-id': requestId + '/attempt'
    }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }) });
    const raw = await response.text();
    const json = JSON.parse(raw.startsWith('{') ? raw : [...raw.matchAll(/^data: (.+)$/gm)].at(-1)![1]!);
    const result = json.result;
    expect(result, raw).toBeDefined();
    const body = result.content.filter((item: any) => item.type === 'text').map((item: any) => item.text).join('\n');
    bytes += Buffer.byteLength(body);
    if (!allowError) expect(result.isError, body).not.toBe(true);
    return result;
  }
  const readArgs = (query: string, role: string) => ({ window, include_screenshot: false, include_text: true, query, role, max_elements: 1 });
  const field = (i: number) => 'Field ' + i;
  const textOf = (result: any) => result.content.filter((item: any) => item.type === 'text').map((item: any) => item.text).join('\n');
  const tree = (state: any) => state.accessibility?.tree ?? '';
  beforeAll(async () => {
    root = await makeTempDir('cos-observe-live-');
    initConfigPath(root); initDurableStore(root); initSessionStore(root);
    const config = defaultConfig();
    const caps = { ...config.capabilities, screen: true, control: true };
    await saveConfig({ ...config, capabilities: caps, multiAgent: { ...config.multiAgent, enabled: false }, ui: { ...config.ui, desktopAsk: 'off' } });
    endpoint = await startMcpServer(() => ({ roots: [{ name: 'fixture', path: root }], caps, readOnly: false }), undefined, { port: 0 });
    const conversationId = randomUUID();
    requestId = 'wfr_' + randomUUID().replaceAll('-', '');
    const session = await createSession({ conversationId, title: 'Windows observe owned fixture' });
    expect(observeRequestCorrelation({ requestId, conversationId, sessionId: session.id, messageId: randomUUID(), tool: 'exec', observedAt: Date.now() })).toBe('stored');
    const title = 'CoS Desktop Benchmark Fixture ' + randomUUID();
    form = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./fixtures/windows-observe-form.ps1', import.meta.url)), root, title], { windowsHide: false });
    let fixtureError = '';
    form.stderr?.on('data', chunk => { fixtureError += String(chunk); });
    form.on('error', error => { fixtureError += error.message; });
    await vi.waitFor(async () => {
      const windows = (await rpc('list_windows')).structuredContent.value;
      window = windows.find((w: any) => w.title === title);
      expect(window, 'fixture PID=' + form.pid + ' exit=' + form.exitCode + ' stderr=' + fixtureError).toBeDefined();
    }, { timeout: 20_000, interval: 200 });
    await vi.waitFor(async () => { const state = (await rpc('get_window_state', readArgs(field(1), 'Edit'))).structuredContent.value; if (!tree(state).includes('Field 1')) { const all=(await rpc('get_window_state',{window,include_screenshot:false,include_text:true,max_elements:30})).structuredContent.value; throw new Error(JSON.stringify(all)); } }, { timeout: 10000, interval: 200 });
  }, 45_000);
  afterAll(async () => {
    stopLog();
    form?.kill();
    await endpoint?.stop();
    await stopComputerHelper();
    await flushRecorder(); await flushDurable();
    resetSessionStoreForTests(); resetDurableForTests();
    if (root) await removeTempDir(root);
  });
  async function verifyEvents(n: number) {
    const log = (await fs.readFile(path.join(root, 'events.txt'), 'utf8')).replace(/^\uFEFF/, '');
    expect(log, JSON.stringify([...log].map(c=>c.codePointAt(0)))).toContain('submit ' + n + ' A' + n + '|B' + n + '|C' + n);
    expect(log).toContain('complete ' + n);
    expect(log.split(/\r?\n/).filter(line => line.startsWith('submit ' + n + ' '))).toHaveLength(1);
  }
  function script(n: number, observed: boolean, singleLegacy = false) {
    const lines = ['const window=' + JSON.stringify(window) + ';'];
    const read = (query: string, role: string) => 'await sky.get_window_state(' + JSON.stringify(readArgs(query, role)) + ')';
    const values = ['A', 'B', 'C'];
    if (observed) lines.push('let state=' + read(field(1), 'Edit') + ';');
    for (let i = 1; i <= 3; i++) {
      if (!observed) lines.push('if (!(' + read(field(i), 'Edit') + ').accessibility.tree.includes(' + JSON.stringify(field(i)) + ')) throw Error("missing field");');
      const next = i < 3 ? { query: field(i + 1), role: 'Edit', max_elements: 1 } : { query: 'Submit benchmark', role: 'Button', max_elements: 1 };
      lines.push((observed ? 'state=(await ' : 'await ') + 'sky.set_value(' + JSON.stringify({ window, element_index: 0, value: values[i - 1]! + n, ...(observed ? { observe: next } : {}) }) + ')' + (observed ? ').observation' : '') + ';');
      if (observed) lines.push('if (!state.accessibility.tree.includes(' + JSON.stringify(next.query) + ')) throw Error("missing next control");');
    }
    if (!observed) lines.push('if (!(' + read('Submit benchmark', 'Button') + ').accessibility.tree.includes("Submit benchmark")) throw Error("missing submit");');
    lines.push((observed ? 'const result=await ' : 'await ') + 'sky.perform_secondary_action(' + JSON.stringify({ window, element_index: 0, action: 'Invoke',
      ...(observed ? { observe: { max_elements: 1, wait: { until: 'ui_appears', query: 'Completed ' + n, role: 'Text', timeout_ms: 8000 } } } : {})
    }) + ');');
    if (singleLegacy) {
      // QuickJS has no timers. Spend at most the remaining 24 of 32 child calls on
      // polling, then report whether the one-call strategy actually succeeded.
      lines.push('let found="", polls=0; for(;polls<24;){polls++; found=(' + read('Completed ' + n, 'Text') + ').accessibility.tree; if(found.includes("Completed ' + n + '")) break;} text({found,polls});');
    } else lines.push(observed ? 'text({tree:result.observation.accessibility.tree,completed:result.completed_count,verification:result.verification});' : 'text("submitted");');
    return lines.join('\n');
  }
  it('compares direct, split and single legacy exec, and new exec on the same form', async () => {
    const results: any[] = [];
    const repeats = Number(process.env.COS_WINDOWS_OBSERVE_REPEATS ?? 1);
    const modes = ['direct', 'legacy_exec', 'legacy_single_exec', 'new_exec'];
    for (let iteration = 0; iteration < repeats; iteration++) {
      for (const mode of [...modes.slice(iteration % modes.length), ...modes.slice(0, iteration % modes.length)]) {
        const n = ++count;
        outer = bytes = snapshots = acts = 0;
        const started = performance.now();
        let last = '';
        let singleCompleted: boolean | undefined, singlePolls: number | undefined, singleMs: number | undefined;
        if (mode === 'direct') {
          for (let i = 1; i <= 3; i++) {
            expect(tree((await rpc('get_window_state', readArgs(field(i), 'Edit'))).structuredContent.value)).toContain(field(i));
            await rpc('set_value', { window, element_index: 0, value: ['A', 'B', 'C'][i - 1]! + n });
          }
          await rpc('get_window_state', readArgs('Submit benchmark', 'Button'));
          await rpc('perform_secondary_action', { window, element_index: 0, action: 'Invoke' });
          const submitted = performance.now();
          for (const at of [0, 1000, 2000, 3100]) {
            await pause(Math.max(0, at - (performance.now() - submitted)));
            last = tree((await rpc('get_window_state', readArgs('Completed ' + n, 'Text'))).structuredContent.value);
          }
        } else {
          const first = await rpc('exec', { code: script(n, mode === 'new_exec', mode === 'legacy_single_exec') });
          if (mode === 'new_exec') last = textOf(first);
          else if (mode === 'legacy_single_exec') {
            singleMs = Math.round(performance.now() - started);
            const attempt = JSON.parse(textOf(first));
            singlePolls = attempt.polls;
            singleCompleted = String(attempt.found).includes('Completed ' + n);
            last = attempt.found;
            if (!singleCompleted) {
              // Independently wait for the fixture before one fallback observation; never resubmit.
              await vi.waitFor(() => verifyEvents(n), { timeout: 8000, interval: 100 });
              last = textOf(await rpc('exec', { code: 'text((await sky.get_window_state(' + JSON.stringify(readArgs('Completed ' + n, 'Text')) + ')).accessibility.tree);' }));
            }
          }
          else {
            const submitted = performance.now();
            for (const at of [1500, 3100]) {
              await pause(Math.max(0, at - (performance.now() - submitted)));
              last = textOf(await rpc('exec', { code: 'text((await sky.get_window_state(' + JSON.stringify(readArgs('Completed ' + n, 'Text')) + ')).accessibility.tree);' }));
            }
          }
        }
        const row = { mode, ms: Math.round(performance.now() - started), outer, bytes, snapshots, acts, singleCompleted, singlePolls, singleMs };
        expect(last).toContain('Completed ' + n);
        await verifyEvents(n);
        results.push(row);
        console.log('OBSERVE_BENCH ' + JSON.stringify(row));
      }
    }
    console.log('OBSERVE_BENCH_RESULTS ' + JSON.stringify(results));
  }, 180_000);
  it('confirms disappearance, timeout with completed input evidence, and no retry', async () => {
    const n = ++count;
    const read = (await rpc('get_window_state', readArgs('Submit benchmark', 'Button'))).structuredContent.value;
    expect(tree(read)).toContain('Submit benchmark');
    const result = await rpc('perform_secondary_action', { window, element_index: 0, action: 'Invoke',
      observe: { max_elements: 1, wait: { until: 'ui_appears', query: 'Never appears', timeout_ms: 500 } } }, true);
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({ code: 'POSTCONDITION_FAILED', cause_code: 'VERIFY_TIMEOUT', completed_count: 1, input_status: 'completed' });
    const gone = await rpc('get_window_state', { window, wait: { until: 'ui_disappears', query: 'Pending ' + n, role: 'Text', timeout_ms: 8000 } });
    expect(gone.structuredContent.value.verification).toMatchObject({ satisfied: true, until: 'ui_disappears' });
    const events = (await fs.readFile(path.join(root, 'events.txt'), 'utf8')).replace(/^\uFEFF/, '');
    expect(events.split(/\r?\n/).filter(line => line.startsWith('submit ' + n + ' '))).toHaveLength(1);
    expect(events).toContain('complete ' + n);
  }, 20_000);
  it('stops polling when a real code-mode worker exits with a pending Windows wait', async () => {
    const before = snapshots;
    const wait = { window, wait: { until: 'ui_appears', query: 'Never appears cancellation fixture', timeout_ms: 10_000 } };
    // Keep the worker alive long enough to observe a real native poll, then exit
    // without awaiting the child. No host timers are available inside QuickJS.
    const running = rpc('exec', { code: 'sky.get_window_state(' + JSON.stringify(wait) +
      '); const deadline=Date.now()+1000; while(Date.now()<deadline){} exit();' }, true);
    await vi.waitFor(() => expect(snapshots).toBeGreaterThan(before), { timeout: 3000, interval: 25 });
    const result = await running;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('CODE_MODE_UNAWAITED_CALLS');
    const stoppedAt = snapshots;
    const started = performance.now();
    const next = await rpc('get_window_state', readArgs('Submit benchmark', 'Button'));
    expect(tree(next.structuredContent.value)).toContain('Submit benchmark');
    expect(performance.now() - started).toBeLessThan(4000);
    expect(snapshots - stoppedAt).toBeLessThanOrEqual(2);
  }, 15_000);
});
