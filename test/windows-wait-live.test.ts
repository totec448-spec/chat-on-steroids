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
describe.runIf(process.platform === 'win32' && process.env.COS_WINDOWS_WAIT_LIVE === '1')('Windows wait live', () => {
  let root: string, endpoint: McpEndpoint, form: ChildProcess;
  let window: { app: string; id: number; title: string };
  let requestId: string;
  let outer = 0, bytes = 0, snapshots = 0, acts = 0, count = 0;
  const waitLogs: string[] = [];
  const stopLog = onLog(entry => {
    if (entry.message.startsWith('desktop timing op=snapshot ')) snapshots++;
    if (entry.message.startsWith('desktop timing op=act ')) acts++;
    if (entry.message.startsWith('desktop wait ') || entry.message.startsWith('desktop observe ')) {
      waitLogs.push(entry.message);
      snapshots += Number(/snapshots=(\d+)/.exec(entry.message)?.[1] ?? 0);
    }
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
    root = await makeTempDir('cos-wait-live-');
    initConfigPath(root); initDurableStore(root); initSessionStore(root);
    const config = defaultConfig();
    const caps = { ...config.capabilities, screen: true, control: true };
    await saveConfig({ ...config, capabilities: caps, multiAgent: { ...config.multiAgent, enabled: false }, ui: { ...config.ui, desktopAsk: 'off' } });
    endpoint = await startMcpServer(() => ({ roots: [{ name: 'fixture', path: root }], caps, readOnly: false }), undefined, { port: 0 });
    const conversationId = randomUUID();
    requestId = 'wfr_' + randomUUID().replaceAll('-', '');
    const session = await createSession({ conversationId, title: 'Windows wait owned fixture' });
    expect(observeRequestCorrelation({ requestId, conversationId, sessionId: session.id, messageId: randomUUID(), tool: 'exec', observedAt: Date.now() })).toBe('stored');
    const title = 'CoS Desktop Benchmark Fixture ' + randomUUID();
    form = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./fixtures/windows-wait-form.ps1', import.meta.url)), root, title], { windowsHide: false });
    let fixtureError = '';
    form.stderr?.on('data', chunk => { fixtureError += String(chunk); });
    form.on('error', error => { fixtureError += error.message; });
    await vi.waitFor(async () => {
      const windows = (await rpc('list_windows')).structuredContent.value;
      window = windows.find((w: any) => w.title === title);
      expect(window, 'fixture PID=' + form.pid + ' exit=' + form.exitCode + ' stderr=' + fixtureError).toBeDefined();
    }, { timeout: 20_000, interval: 200 });
    await vi.waitFor(async () => {
      const state = (await rpc('get_window_state', readArgs(field(1), 'Edit'))).structuredContent.value;
      expect(tree(state)).toContain('Field 1');
    }, { timeout: 10000, interval: 200 });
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
    expect(log).toContain('submit ' + n + ' A' + n + '|B' + n + '|C' + n);
    expect(log).toContain('complete ' + n);
    expect(log.split(/\r?\n/).filter(line => line.startsWith('submit ' + n + ' '))).toHaveLength(1);
  }
  function submitScript(n: number, useWait: boolean) {
    const lines: string[] = [];
    for (let i = 1; i <= 3; i++) {
      lines.push('await sky.get_window_state(' + JSON.stringify(readArgs(field(i), 'Edit')) + ');');
      lines.push('await sky.set_value(' + JSON.stringify({ window, element_index: 0, value: ['A', 'B', 'C'][i - 1]! + n }) + ');');
    }
    lines.push('await sky.get_window_state(' + JSON.stringify(readArgs('Submit benchmark', 'Button')) + ');');
    lines.push('await sky.perform_secondary_action(' + JSON.stringify({ window, element_index: 0, action: 'Invoke' }) + ');');
    if (useWait) lines.push('text(await sky.get_window_state(' + JSON.stringify({
      window, max_elements: 1, wait: { until: 'ui_appears', query: 'Completed ' + n, role: 'Text', timeout_ms: 8000 }
    }) + '));');
    else lines.push('text("submitted");');
    return lines.join('\n');
  }

  it('compares split exec with the wait-only contract on the same real UIA fixture', async () => {
    const repeats = Number(process.env.COS_WINDOWS_WAIT_REPEATS ?? 1);
    for (let iteration = 0; iteration < repeats; iteration++) {
      for (const useWait of iteration % 2 ? [true, false] : [false, true]) {
        const n = ++count;
        outer = bytes = snapshots = acts = 0;
        const started = performance.now();
        const previousWaitLogs = waitLogs.length;
        const first = await rpc('exec', { code: submitScript(n, useWait) });
        let last = textOf(first);
        if (!useWait) {
          const submitted = performance.now();
          const read = async () => textOf(await rpc('exec', { code: 'text((await sky.get_window_state(' + JSON.stringify(readArgs('Completed ' + n, 'Text')) + ')).accessibility.tree);' }));
          // Long wait: intentionally replay the legacy two-read cadence on the 3s fixture.
          // This is a separate baseline benchmark; correctness is checked against completion.
          for (const at of [1500, 3100]) {
            await pause(Math.max(0, at - (performance.now() - submitted)));
            last = await read();
          }
          if (!last.includes('Completed ' + n)) {
            await vi.waitFor(() => verifyEvents(n), { timeout: 8000, interval: 100 });
            last = await read();
          }
        }
        expect(last).toContain('Completed ' + n);
        await vi.waitFor(() => verifyEvents(n), { timeout: 8000, interval: 50 });
        expect(acts).toBe(4);
        const measurement = { mode: useWait ? 'wait' : 'legacy_exec', ms: Math.round(performance.now() - started), outer, snapshots, acts, bytes };
        if (useWait) {
          expect(outer, JSON.stringify(measurement)).toBe(1);
          expect(last).toContain('verification');
          expect(waitLogs.length - previousWaitLogs).toBe(1);
          const line = waitLogs.at(-1)!;
          expect(line).toMatch(/caller=[a-f0-9]{16}.*outcome=satisfied/);
          expect(line).not.toContain('Completed ' + n);
          expect(line).not.toContain(requestId);
        } else {
          expect([3, 4], JSON.stringify(measurement)).toContain(outer);
        }
      }
    }
  }, 180_000);

  it('compares separate reads with post-action Observe on the same real UIA fixture', async () => {
    const repeats = Number(process.env.COS_WINDOWS_WAIT_REPEATS ?? 3);
    for (let iteration = 0; iteration < repeats; iteration++) {
      for (const observed of iteration % 2 ? [true, false] : [false, true]) {
        const n = ++count;
        outer = bytes = snapshots = acts = 0;
        const started = performance.now();
        let state = (await rpc('get_window_state', readArgs(field(1), 'Edit'))).structuredContent.value;
        for (let i = 1; i <= 3; i++) {
          expect(tree(state)).toContain(field(i));
          const next = i < 3 ? { query: field(i + 1), role: 'Edit', max_elements: 1 } :
            { query: 'Submit benchmark', role: 'Button', max_elements: 1 };
          const response = await rpc('set_value', { window, element_index: 0, value: ['A', 'B', 'C'][i - 1]! + n,
            ...(observed ? { observe: next } : {}) });
          if (observed) {
            expect(response.structuredContent.value.completed_count).toBe(1);
            state = response.structuredContent.value.observation;
          } else state = (await rpc('get_window_state', { window, include_screenshot: false, include_text: true, ...next })).structuredContent.value;
        }
        expect(tree(state)).toContain('Submit benchmark');
        const condition = { max_elements: 1, wait: { until: 'ui_appears', query: 'Completed ' + n, role: 'Text', timeout_ms: 8000 } };
        const submitted = await rpc('perform_secondary_action', { window, element_index: 0, action: 'Invoke',
          ...(observed ? { observe: condition } : {}) });
        if (observed) {
          expect(submitted.structuredContent.value.completed_count).toBe(1);
          state = submitted.structuredContent.value.observation;
        } else state = (await rpc('get_window_state', { window, ...condition })).structuredContent.value;
        expect(tree(state)).toContain('Completed ' + n);
        expect(state.verification.satisfied).toBe(true);
        await vi.waitFor(() => verifyEvents(n), { timeout: 8000, interval: 50 });
        expect(acts).toBe(4);
        expect(outer).toBe(observed ? 5 : 9);
        console.log('OBSERVE_BENCHMARK ' + JSON.stringify({ mode: observed ? 'observe' : 'wait_only', ms: Math.round(performance.now() - started), outer, snapshots, acts, bytes }));
      }
    }
  }, 180_000);

  it('compares Wait-only and Observe inside one real code-mode call', async () => {
    const repeats = Number(process.env.COS_WINDOWS_WAIT_REPEATS ?? 3);
    for (let iteration = 0; iteration < repeats; iteration++) {
      for (const observed of iteration % 2 ? [true, false] : [false, true]) {
        const n = ++count;
        outer = bytes = snapshots = acts = 0;
        const started = performance.now();
        const lines = ['let state=await sky.get_window_state(' + JSON.stringify(readArgs(field(1), 'Edit')) + ');'];
        for (let i = 1; i <= 3; i++) {
          lines.push('if(!state.accessibility.tree.includes(' + JSON.stringify(field(i)) + ')) throw Error("missing field");');
          const next = i < 3 ? { query: field(i + 1), role: 'Edit', max_elements: 1 } :
            { query: 'Submit benchmark', role: 'Button', max_elements: 1 };
          const action = 'await sky.set_value(' + JSON.stringify({ window, element_index: 0, value: ['A', 'B', 'C'][i - 1]! + n,
            ...(observed ? { observe: next } : {}) }) + ')';
          lines.push(observed ? 'state=(' + action + ').observation;' : action + ';state=await sky.get_window_state(' +
            JSON.stringify({ window, include_screenshot: false, include_text: true, ...next }) + ');');
        }
        lines.push('if(!state.accessibility.tree.includes("Submit benchmark")) throw Error("missing submit");');
        const condition = { max_elements: 1, wait: { until: 'ui_appears', query: 'Completed ' + n, role: 'Text', timeout_ms: 8000 } };
        const submit = 'await sky.perform_secondary_action(' + JSON.stringify({ window, element_index: 0, action: 'Invoke',
          ...(observed ? { observe: condition } : {}) }) + ')';
        lines.push(observed ? 'state=(' + submit + ').observation;' : submit + ';state=await sky.get_window_state(' + JSON.stringify({ window, ...condition }) + ');');
        lines.push('text(state);');
        const result = await rpc('exec', { code: lines.join('\n') });
        expect(textOf(result)).toContain('Completed ' + n);
        expect(textOf(result)).toContain('"satisfied":true');
        await vi.waitFor(() => verifyEvents(n), { timeout: 8000, interval: 50 });
        expect(outer).toBe(1);
        expect(acts).toBe(4);
        console.log('OBSERVE_CODE_MODE ' + JSON.stringify({ mode: observed ? 'observe' : 'wait_only', ms: Math.round(performance.now() - started), outer, snapshots, acts, bytes }));
      }
    }
  }, 180_000);

  it('returns a bounded error for an unsatisfied wait and no input', async () => {
    const before = acts;
    const result = await rpc('get_window_state', {
      window, wait: { until: 'ui_appears', query: 'Never appears fixture', timeout_ms: 250 }
    }, true);
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.code).toBe('VERIFY_TIMEOUT');
    expect(acts).toBe(before);
  });
});
