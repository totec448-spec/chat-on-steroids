import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { beforeAll, afterAll, afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, flushDurable, resetDurableForTests } from '../src/main/durable.js';
import { initSessionStore, createSession, getSession, readSessionPlan, readEvents, rebindSession, appendEvent, observeSessionModel, resetSessionStoreForTests } from '../src/main/session/store.js';
import { observeRequestCorrelation } from '../src/main/session/correlation.js';
import { flushRecorder, recordChatObservations } from '../src/main/session/recorder.js';
import { cancelInput, enqueueInput, listInputs, resetInputForTests } from '../src/main/session/input.js';
import { setChatBlocked, resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import type { ToolContext } from '../src/main/mcp/kernel.js';
import { currentCall } from '../src/main/mcp/call-context.js';
import { eventTokens } from '../src/shared/session.js';
import * as backend from '../src/main/codex/read-backend.js';
import * as desktopBackend from '../src/main/computer/index.js';
import sharp from 'sharp';
import { randomBytes } from 'node:crypto';
import { unifiedExecManager } from '../src/main/codex/manager.js';
import { onLog } from '../src/main/logger.js';
import { noteExecOwner, forgetExecOwner } from '../src/main/codex/ownership.js';
import * as ownership from '../src/main/codex/ownership.js';
import type { ExecCommandToolOutput } from '../src/main/codex/unified-exec.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let directory: string, endpoint: McpEndpoint, ctx: ToolContext;
/**
 * Finished MCP requests, counted from the server's own `request POST …` line. That line is written
 * in the response's `finish` handler right after it stamps the publication's `completedAt`.
 */
let finishedRequests = 0;
onLog(entry => { if (/^request POST mcp\//.test(entry.message)) finishedRequests++; });

async function rpc(method: string, params: object, requestId?: string, surface: 'core' | 'desktop' = 'core'): Promise<any> {
  const before = finishedRequests;
  const response = await fetch(endpoint.urls[surface], { method: 'POST', headers: {
    'content-type': 'application/json', accept: 'application/json, text/event-stream',
    ...(requestId ? { 'x-request-id': `${requestId}/attempt` } : {})
  }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }) });
  const raw = await response.text();
  // On loopback the body can arrive before the server's `finish` handler has run, and a next call in
  // the same millisecond reads as concurrent: it does not acknowledge background output that the
  // previous answer delivered (`startedAt <= completedAt`). ChatGPT's next call comes seconds later;
  // act like it by letting the server record this answer and the clock move past it.
  await vi.waitFor(() => expect(finishedRequests).toBeGreaterThan(before));
  const finishedAt = Date.now();
  while (Date.now() <= finishedAt) await new Promise(resolve => setTimeout(resolve, 1));
  return JSON.parse(raw.startsWith('{') ? raw : [...raw.matchAll(/^data: (.+)$/gm)].at(-1)![1]!);
}
async function identity() {
  const conversationId = randomUUID(), requestId = `wfr_${randomUUID().replaceAll('-', '')}`;
  const session = await createSession({ conversationId, title: 'Code mode integration' });
  expect(observeRequestCorrelation({ requestId, conversationId, sessionId: session.id, messageId: randomUUID(), tool: 'exec', observedAt: Date.now() })).toBe('stored');
  return { conversationId, requestId, session };
}
const call = (requestId: string | undefined, code: string) => rpc('tools/call', { name: 'exec', arguments: { code } }, requestId);
const text = (response: any) => response.result.content.filter((item: any) => item.type === 'text').map((item: any) => item.text).join('\n');
const emittedText = (response: any): string => response.result.content.find((item: any) => item.type === 'text')?.text ?? '';

it.each(['current', 'superseded'] as const)('resolves late session_finish identity before enforcing its %s owner', async state => {
  const conversationId = randomUUID(), requestId = `wfr_${randomUUID().replaceAll('-', '')}`;
  const session = await createSession({ conversationId, title: 'Late finish identity' });
  await appendEvent(session.id, { kind: 'turn_start', source: 'extension', turnId: randomUUID(), time: Date.now() });
  const input = await enqueueInput({ id: randomUUID(), sessionId: session.id, text: 'CONTINUE_AFTER_FINISH', mode: 'auto', dueAt: 0, model: null, reasoningEffort: null });
  if (state === 'superseded') expect(await rebindSession(session.id, conversationId, randomUUID())).toBe(true);
  const proof = setTimeout(() => {
    observeRequestCorrelation({ requestId, conversationId, sessionId: session.id, messageId: randomUUID(), tool: 'session_finish', observedAt: Date.now() });
  }, 40);
  try {
    const finish = await rpc('tools/call', { name: 'session_finish', arguments: { summary: 'checkpoint complete' } }, requestId);
    if (state === 'current') {
      expect(finish.result.isError, text(finish)).not.toBe(true);
      expect(text(finish)).toContain('HELD:');
      expect(text(finish)).toContain('CONTINUE_AFTER_FINISH');
    } else {
      expect(finish.result.isError).toBe(true);
      expect(text(finish)).toMatch(/superseded/i);
      expect(text(finish)).not.toContain('CONTINUE_AFTER_FINISH');
      expect((await listInputs()).find(row => row.id === input.id)?.state).toBe('queued');
    }
  } finally {
    clearTimeout(proof);
    await cancelInput(input.id);
  }
});

it('delivers one recovered-identity notice on the real structured MCP wire after a refused plan update', async () => {
  const config = getConfig();
  await saveConfig({ ...config, multiAgent: { ...config.multiAgent, allowUnattributedCalls: false } });
  const requestId = `wfr_${randomUUID().replaceAll('-', '')}`;
  const rejected = await rpc('tools/call', { name: 'update_plan', arguments: { plan: [{ step: 'Verify recovery', status: 'in_progress' }] } }, requestId);
  expect(rejected.result.isError).toBe(true);
  expect(text(rejected)).toContain('Exact chat identity');
  const conversationId = randomUUID();
  const session = await createSession({ conversationId, title: 'Identity recovery wire' });
  observeRequestCorrelation({ requestId, conversationId, sessionId: session.id, messageId: randomUUID(), tool: 'update_plan', observedAt: Date.now() });
  vi.spyOn(unifiedExecManager, 'execCommand').mockResolvedValue({ chunkId: 'fixture', wallTimeMs: 1,
    rawOutput: Buffer.from('command output'), truncationPolicy: { kind: 'tokens', tokens: 1000 },
    maxOutputTokens: undefined, processId: null, exitCode: 0, originalTokenCount: 2, outputOmittedBytes: null });
  const send = () => rpc('tools/call', { name: 'exec_command', arguments: { cmd: 'echo fixture', workdir: '/workspace' } }, requestId);
  const recovered = await send();
  expect(recovered.result.isError, text(recovered)).not.toBe(true);
  expect(recovered.result.structuredContent.output).toBe('command output');
  expect(recovered.result.structuredContent.supplemental_context).toContain('Earlier update_plan calls were refused');
  expect(text(recovered).match(/--- Identity recovered ---/g)).toHaveLength(1);
  expect(text(await send())).not.toContain('Identity recovered');
  const recorded = (await readEvents(session.id)).filter(event => event.kind === 'tool_call' && event.call.tool === 'exec_command');
  expect(JSON.stringify(recorded)).toContain('Identity recovered');
});

it.each(['exec_command', 'write_stdin'] as const)('delivers terminal corrections through the actual %s structured wire without changing process output', async name => {
  const who = await identity();
  const processId = 739100;
  noteExecOwner(processId, who.session.id);
  const output: ExecCommandToolOutput = { chunkId: '623c3d', wallTimeMs: 30011.45, rawOutput: Buffer.from(''),
    truncationPolicy: { kind: 'tokens', tokens: 1000 }, maxOutputTokens: undefined, processId, exitCode: null,
    originalTokenCount: 0, outputOmittedBytes: null };
  const handler = name === 'exec_command' ? vi.spyOn(unifiedExecManager, 'execCommand') : vi.spyOn(unifiedExecManager, 'writeStdin');
  handler.mockResolvedValue(output);
  const args = name === 'exec_command' ? { cmd: 'echo fixture', workdir: '/workspace' } : { session_id: processId };
  const send = () => rpc('tools/call', { name, arguments: args }, who.requestId);
  try {
    const plain = await send();
    expect(plain.result.isError).not.toBe(true);
    expect(plain.result.structuredContent).not.toHaveProperty('supplemental_context');
    const input = await enqueueInput({ id: randomUUID(), sessionId: who.session.id, text: 'ACK_G7391_CORRECTION', mode: 'auto', dueAt: 0, model: null, reasoningEffort: null });
    const notices = vi.spyOn(ownership, 'backgroundExecRecoveryNotices').mockReturnValue(['CONTROLLED_BACKGROUND_NOTICE']);
    const response = await send();
    notices.mockRestore();
    expect(response.result.isError).not.toBe(true);
    expect(response.result.structuredContent).toEqual({ ...plain.result.structuredContent,
      supplemental_context: expect.stringContaining('ACK_G7391_CORRECTION') });
    expect(response.result.structuredContent.output).toBe('');
    expect(response.result.structuredContent.supplemental_context).toContain('CONTROLLED_BACKGROUND_NOTICE');
    expect(response.result.structuredContent.session_id).toBe(processId);
    expect(response.result.structuredContent).not.toHaveProperty('exit_code');
    expect(text(response).match(/ACK_G7391_CORRECTION/g)).toHaveLength(1);
    expect((await listInputs()).find(row => row.id === input.id)?.state).toBe('tool');
    const receipt = await send();
    expect(receipt.result.structuredContent).toEqual(plain.result.structuredContent);
    expect(text(receipt)).not.toContain('ACK_G7391_CORRECTION');
    expect((await listInputs()).find(row => row.id === input.id)?.state).toBe('sent');
    const invalid = await rpc('tools/call', { name, arguments: { ...args, unexpected: true } }, who.requestId);
    expect(invalid.result.isError).toBe(true);
    expect(invalid.result.structuredContent).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(3);
  } finally {
    await send(); // Settle any offered correction even when a regression assertion fails.
    for (const entry of await listInputs()) if (entry.sessionId === who.session.id) await cancelInput(entry.id);
    forgetExecOwner(processId);
  }
});

it('preserves a nonzero terminal exit and leaves nested correction delivery with the outer result', async () => {
  const who = await identity();
  vi.spyOn(unifiedExecManager, 'execCommand').mockResolvedValue({ chunkId: 'exit-seven', wallTimeMs: 2,
    rawOutput: Buffer.from('process failure'), truncationPolicy: { kind: 'tokens', tokens: 1000 },
    maxOutputTokens: undefined, processId: null, exitCode: 7, originalTokenCount: 2, outputOmittedBytes: null });
  await enqueueInput({ id: randomUUID(), sessionId: who.session.id, text: 'NONZERO_CORRECTION', mode: 'auto', dueAt: 0, model: null, reasoningEffort: null });
  const direct = await rpc('tools/call', { name: 'exec_command', arguments: { cmd: 'echo fixture', workdir: '/workspace' } }, who.requestId);
  expect(direct.result.structuredContent).toMatchObject({ exit_code: 7, output: 'process failure', supplemental_context: expect.stringContaining('NONZERO_CORRECTION') });
  expect(direct.result.structuredContent).not.toHaveProperty('session_id');
  await call(who.requestId, 'text("receipt")');
  await enqueueInput({ id: randomUUID(), sessionId: who.session.id, text: 'OUTER_ONLY_CORRECTION', mode: 'auto', dueAt: 0, model: null, reasoningEffort: null });
  const nested = await call(who.requestId, 'const child=await tools.exec_command({cmd:"echo fixture",workdir:"/workspace"});text(child.structuredContent);');
  const child = JSON.parse(nested.result.content[0].text);
  expect(child).toMatchObject({ exit_code: 7, output: 'process failure' });
  expect(child).not.toHaveProperty('supplemental_context');
  expect(text(nested).match(/OUTER_ONLY_CORRECTION/g)).toHaveLength(1);
  await call(who.requestId, 'text("receipt")');
});

it('enforces command allowlist rejection identically for direct and code-mode calls', async () => {
  const original = getConfig();
  await saveConfig({ ...original, commandAllowlist: { enabled: true, mode: 'allow', rules: ['git status'] } });
  const who = await identity();
  const launch = vi.spyOn(unifiedExecManager, 'execCommand');
  try {
    const direct = await rpc('tools/call', {
      name: 'exec_command', arguments: { cmd: 'git diff', workdir: '/workspace' }
    }, who.requestId);
    expect(direct.result.isError).toBe(true);
    expect(text(direct)).toContain('COMMAND_NOT_ALLOWED');

    const nested = await call(who.requestId, 'text(await tools.exec_command({cmd:"git diff",workdir:"/workspace"}));');
    expect(text(nested)).toContain('COMMAND_NOT_ALLOWED');
    expect(launch).not.toHaveBeenCalled();
  } finally {
    launch.mockRestore();
    await saveConfig(original);
  }
});

it('projects corrections for other Core structured results without changing the empty worker family', async () => {
  const config = getConfig();
  await saveConfig({ ...config, multiAgent: { ...config.multiAgent, enabled: true } });
  const who = await identity();
  const status = () => rpc('tools/call', { name: 'agents', arguments: { action: 'status' } }, who.requestId);
  try {
    const before = await status();
    expect(before.result.isError).not.toBe(true);
    expect(before.result.structuredContent).toMatchObject({ action: 'status', run_id: null, self: null, agents: [] });
    await enqueueInput({ id: randomUUID(), sessionId: who.session.id, text: 'CORE_STATUS_CORRECTION', mode: 'auto', dueAt: 0, model: null, reasoningEffort: null });
    const delivered = await status();
    expect(delivered.result.structuredContent).toEqual({ ...before.result.structuredContent, supplemental_context: expect.stringContaining('CORE_STATUS_CORRECTION') });
    expect(text(delivered).match(/CORE_STATUS_CORRECTION/g)).toHaveLength(1);
    expect((await status()).result.structuredContent).toEqual(before.result.structuredContent);
  } finally {
    await status();
    await saveConfig(config);
  }
});

beforeAll(async () => {
  directory = await makeTempDir('clf-code-mode-mcp-');
  initConfigPath(directory); initDurableStore(directory); initSessionStore(directory); resetInputForTests();
  const config = defaultConfig();
  await saveConfig({ ...config, multiAgent: { ...config.multiAgent, enabled: false }, ui: { ...config.ui, finishTool: true } });
  await fs.writeFile(path.join(directory, 'alpha.txt'), 'alpha PRIVATE_ALPHA');
  await fs.writeFile(path.join(directory, 'beta.txt'), 'beta PRIVATE_BETA');
  ctx = { roots: [{ name: 'workspace', path: directory }], caps: config.capabilities, readOnly: false, sessionTools: true, agentTools: true };
  endpoint = await startMcpServer(() => ctx);
});
afterEach(async () => {
  vi.restoreAllMocks(); ctx.caps = defaultConfig().capabilities; ctx.roots = [{ name: 'workspace', path: directory }]; resetBlockedChatsForTests();
  const config = getConfig();
  await saveConfig({ ...config, multiAgent: { ...config.multiAgent, allowUnattributedCalls: true } });
});
afterAll(async () => {
  await endpoint.stop(); await unifiedExecManager.terminateAllProcesses(); await flushRecorder(); await flushDurable(); resetInputForTests(); resetSessionStoreForTests(); resetDurableForTests(); await removeTempDir(directory);
});

it('retires session lookup while recording messages, tools and the exact caller plan', async () => {
  const who = await identity();
  const names = (await rpc('tools/list', {})).result.tools.map((tool: any) => tool.name);
  expect(names).not.toContain('session');
  expect(names).toContain('update_plan');
  const observed = await recordChatObservations(who.conversationId, [
    { kind: 'user_message', time: Date.now(), messageId: randomUUID(), text: 'LOCAL_REQUEST' },
    { kind: 'assistant_message', time: Date.now(), messageId: randomUUID(), text: 'LOCAL_ANSWER' }
  ]);
  expect(observed.sessionId).toBe(who.session.id);
  expect(text(await call(who.requestId, 'text(ALL_TOOLS.map(tool => tool.name));'))).not.toContain('"session"');
  const stale = await rpc('tools/call', { name: 'session', arguments: { action: 'search' } }, who.requestId);
  expect(Boolean(stale.error || stale.result?.isError)).toBe(true);
  const nested = await call(who.requestId, 'text(await tools.session({action:"search"}));');
  expect(nested.result.isError).toBe(true);
  expect(text(nested)).not.toContain('LOCAL_REQUEST');
  const read = await rpc('tools/call', { name: 'read', arguments: { paths: ['/workspace/alpha.txt'] } }, who.requestId);
  expect(read.result.isError, text(read)).not.toBe(true);
  const plan = [{ step: 'Keep recording', status: 'completed' }];
  const updated = await rpc('tools/call', { name: 'update_plan', arguments: { plan } }, who.requestId);
  expect(updated.result.isError, text(updated)).not.toBe(true);
  expect((await readSessionPlan(who.session.id))?.plan).toEqual(plan);
  await flushRecorder();
  const events = await readEvents(who.session.id);
  expect(events.filter(event => event.kind === 'user_message').map(event => event.message.text)).toContain('LOCAL_REQUEST');
  expect(events.filter(event => event.kind === 'assistant_message').map(event => event.message.text)).toContain('LOCAL_ANSWER');
  const reads = events.filter(event => event.kind === 'tool_call' && event.call.tool === 'read');
  expect(reads).toHaveLength(1);
  expect(JSON.stringify(reads)).toContain('PRIVATE_ALPHA');
});

it('initializes, discovers and executes the actual model-facing MCP contract with parallel filtering and separate recorded children', async () => {
  const initialize = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'code-mode-contract-test', version: '1' } });
  expect(initialize.result.instructions).toContain('Code mode:');
  const declarations = (await rpc('tools/list', {})).result.tools;
  const exec = declarations.find((tool: any) => tool.name === 'exec');
  expect(exec.inputSchema.required).toEqual(['code']);
  expect(exec.inputSchema.additionalProperties).toBe(false);
  expect(declarations.some((tool: any) => tool.name === 'read')).toBe(true);
  const who = await identity();
  const original = backend.readTextFile;
  const contexts: Array<ReturnType<typeof currentCall>> = [];
  let entered = 0, release!: () => void;
  const both = new Promise<void>(done => { release = done; });
  vi.spyOn(backend, 'readTextFile').mockImplementation(async (...args) => {
    contexts.push(currentCall());
    if (++entered === 2) release();
    await both;
    return original(...args);
  });
  const response = await call(who.requestId, 'const r = await Promise.all(["alpha","beta"].map(n => tools.read({paths:["/workspace/"+n+".txt"]}))); text(r.map(x=>({ok:!x.isError, found:x.content.some(c=>c.text?.includes("PRIVATE"))})));');
  expect(response.result.isError).not.toBe(true);
  expect(JSON.parse(text(response))).toEqual([{ ok: true, found: true }, { ok: true, found: true }]);
  expect(JSON.stringify(response)).not.toContain('PRIVATE');
  expect(contexts).toHaveLength(2);
  expect(contexts[0]).not.toBe(contexts[1]);
  expect(contexts[0]!.evidence).not.toBe(contexts[1]!.evidence);
  for (const context of contexts) expect(context!.caller).toMatchObject({ requestId: who.requestId, conversationId: who.conversationId, sessionId: who.session.id });
  const events = (await readEvents(who.session.id)).filter(event => event.kind === 'tool_call');
  expect(events.map(event => event.call.tool).sort()).toEqual(['exec', 'read', 'read']);
  expect(new Set(events.map(event => event.call.callId)).size).toBe(3);
  const children = events.filter(event => event.call.tool === 'read');
  expect(children.every(event => event.call.nested === true)).toBe(true);
  expect(children.map(eventTokens)).toEqual([0, 0]);
  const outer = events.find(event => event.call.tool === 'exec')!;
  expect(outer.call.nested).toBeUndefined();
  expect(eventTokens(outer)).toBeGreaterThan(0);
  expect(await getSession(who.session.id)).toMatchObject({
    estimatedTokens: eventTokens(outer), contextTokens: eventTokens(outer), toolCalls: 3
  });
  expect(JSON.stringify(events.filter(event => event.call.tool === 'read'))).toContain('PRIVATE_ALPHA');
  expect(JSON.stringify(events.filter(event => event.call.tool === 'exec'))).not.toContain('PRIVATE_ALPHA');
});

it.runIf(process.platform === 'win32').each([true, false])('routes sky through Desktop MCP with attributed=%s, retaining observation and live permissions', async attributed => {
  const who = attributed ? await identity() : { requestId: undefined, session: { id: null } };
  const window = { id: 77, app: 'fixture.exe', title: 'Owned fixture', process: 'fixture', x: 0, y: 0, width: 2, height: 2, dpi: 96 };
  const data = (await sharp({ create: { width: 2, height: 2, channels: 3, background: 'green' } }).png().toBuffer()).toString('base64');
  const callers: Array<string | null | undefined> = [];
  vi.spyOn(desktopBackend, 'listWindows').mockImplementation(async () => {
    callers.push(currentCall()!.caller.sessionId!);
    return { windows: [window], screen: { x: 0, y: 0, width: 2, height: 2 } } as never;
  });
  vi.spyOn(desktopBackend, 'getWindowState').mockResolvedValue({ window, elements: [{ ref: 'fixture-ref', role: 'Button', name: 'Owned button', actions: ['invoke'], bounds: { x: 0, y: 0, width: 2, height: 2 } }],
    screenshot: { frameId: 1, data, width: 2, height: 2, windowId: 77, region: { x: 0, y: 0, width: 2, height: 2 }, scale: 1 }, related: []
  } as never);
  const action = vi.spyOn(desktopBackend, 'act').mockImplementation(async () => {
    callers.push(currentCall()!.caller.sessionId!);
    return { completedCount: 1, routes: ['uia'], cursor: null, clipboard: [] };
  });
  if (!attributed) {
    // Desktop control needs a known chat unless the person allowed it (2026-10-30), also from code mode.
    const refused = await rpc('tools/call', { name: 'exec', arguments: { code: 'await sky.list_windows(); text("listed");' } }, who.requestId, 'desktop');
    expect(text(refused)).toContain('DESKTOP_IDENTITY_REQUIRED');
    expect(callers).toEqual([]);
    getConfig().ui.desktopUnattributed = true;
    onTestFinished(() => { delete getConfig().ui.desktopUnattributed; });
  }
  const observed = await rpc('tools/call', { name: 'exec', arguments: { code: 'const window = (await sky.list_windows())[0]; const state = await sky.get_window_state({window,include_text:true}); nodeRepl.write({window:state.window,tree:state.accessibility.tree});' } }, who.requestId, 'desktop');
  expect(observed.result.isError, text(observed)).not.toBe(true);
  expect(observed.result.content.filter((item: any) => item.type === 'image')).toHaveLength(1);
  expect(text(observed)).toContain('0: Button');
  const publicWindow = { app: window.app, id: window.id, title: window.title };
  const clicked = await rpc('tools/call', { name: 'exec', arguments: { code: `await sky.click({window:${JSON.stringify(publicWindow)},element_index:0}); text("accepted");` } }, who.requestId, 'desktop');
  expect(emittedText(clicked)).toBe('accepted');
  if (!attributed) expect(text(clicked)).toContain('does not switch on Read-only mode or disable tools');
  expect(action).toHaveBeenCalledExactlyOnceWith([{ type: 'click_ref', ref: 'fixture-ref', button: 'left', count: 1 }], { window: 77, app: 'fixture.exe' });
  expect(callers).toEqual([who.session.id, who.session.id]);
  ctx.caps = { ...ctx.caps, control: false };
  const revoked = await rpc('tools/call', { name: 'exec', arguments: { code: `await sky.activate_window({window:${JSON.stringify(publicWindow)}}); text("should not run");` } }, who.requestId, 'desktop');
  expect(revoked.result.isError).toBe(true);
  expect(text(revoked)).toContain('TOOL_DISABLED');
  expect(text(revoked)).not.toContain('should not run');
  expect(action).toHaveBeenCalledTimes(1);
  if (who.session.id) {
    const names = (await readEvents(who.session.id)).filter(event => event.kind === 'tool_call').map(event => event.call.tool);
    expect(names).toEqual(expect.arrayContaining(['list_windows', 'get_window_state', 'click', 'activate_window', 'exec']));
  }
});

it.runIf(process.platform === 'win32')('returns observed input as native text state through sky and direct MCP', async () => {
  const who = await identity();
  const window = { id: 77, app: 'fixture.exe', title: 'Fixture', process: 'fixture', x: 0, y: 0, width: 2, height: 2 };
  const observed = vi.spyOn(desktopBackend, 'actAndObserve').mockImplementation(async (_action, _input, opts, beforeInput, done) => {
    opts.check?.();
    beforeInput();
    done?.();
    return { result: { completedCount: 1, routes: ['uia'], cursor: null, clipboard: [] },
      observation: { window, screenshot: null, snapshotId: 1, uiUnavailable: null,
        elements: [{ ref: 'new-ref', name: 'Completed', role: 'Text', bounds: { x: 0, y: 0, width: 2, height: 2 } }] } as never };
  });
  const args = { window: { app: window.app, id: window.id }, text: 'hello', observe: {} };
  const direct = await rpc('tools/call', { name: 'type_text', arguments: args }, who.requestId, 'desktop');
  expect(direct.result.isError, text(direct)).not.toBe(true);
  expect(direct.result.structuredContent.value).toMatchObject({ completed_count: 1, observation: { screenshots: [], accessibility: { tree: expect.stringContaining('Completed') } } });
  const sky = await rpc('tools/call', { name: 'exec', arguments: { code: `const r = await sky.type_text(${JSON.stringify(args)}); text(r);` } }, who.requestId, 'desktop');
  expect(sky.result.isError, text(sky)).not.toBe(true);
  expect(text(sky)).toContain('Completed');
  expect(text(sky)).toContain('completed_count');
  expect(sky.result.content.filter((part: any) => part.type === 'image')).toHaveLength(0);
  expect(observed).toHaveBeenCalledTimes(2);
});

it.runIf(process.platform === 'win32')('cancels a pending Windows wait when the code-mode worker exits', async () => {
  const who = await identity();
  let started!: () => void;
  const admitted = new Promise<void>(resolve => { started = resolve; });
  let cancelled = false;
  const nativeWait = vi.spyOn(desktopBackend, 'getWindowState').mockImplementation(async opts => {
    const signal = currentCall()?.signal;
    expect(opts.wait).toMatchObject({ until: 'foreground' });
    expect(signal).toBeDefined();
    started();
    if (!signal!.aborted) await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
    cancelled = true;
    opts.check?.();
    throw new Error('cancelled wait unexpectedly continued');
  });
  vi.spyOn(desktopBackend, 'listWindows').mockImplementation(async () => {
    await admitted;
    return { windows: [], screen: { x: 0, y: 0, width: 10, height: 10 } };
  });
  const result = await rpc('tools/call', { name: 'exec', arguments: {
    code: 'sky.get_window_state({window:{id:77,app:"fixture.exe"},wait:{until:"foreground",timeout_ms:10000}}); await sky.list_windows(); exit();'
  } }, who.requestId, 'desktop');
  expect(result.result.isError).toBe(true);
  expect(text(result)).toContain('CODE_MODE_UNAWAITED_CALLS');
  await vi.waitFor(() => expect(cancelled).toBe(true), { timeout: 2000 });
  expect(nativeWait).toHaveBeenCalledOnce();
});

it.runIf(process.platform === 'win32')('prints a complete Desktop state without serializing screenshot bytes as text or losing its images', async () => {
  const who = await identity();
  const window = { id: 78, app: 'fixture.exe', title: 'Observation fixture', process: 'fixture', state: 'open', x: 0, y: 0, width: 320, height: 200, dpi: 96 };
  const data = (await sharp(randomBytes(320 * 200 * 3), { raw: { width: 320, height: 200, channels: 3 } }).png().toBuffer()).toString('base64');
  expect(data.length).toBeGreaterThan(40_000);
  vi.spyOn(desktopBackend, 'getWindowState').mockResolvedValue({ window, elements: [], uiUnavailable: null,
    screenshot: { frameId: 1, data, width: 320, height: 200, focused: false, windowId: 78, region: { x: 0, y: 0, width: 320, height: 200 }, scale: 1 }, related: []
  } as never);
  const args = { window: { app: window.app, id: window.id }, include_text: true };
  const direct = await rpc('tools/call', { name: 'get_window_state', arguments: args }, who.requestId, 'desktop');
  expect(direct.result.isError, text(direct)).not.toBe(true);
  for (const expression of ['text(state)', 'text(JSON.stringify(state))']) {
    const observed = await rpc('tools/call', { name: 'exec', arguments: { code: `const state = await sky.get_window_state(${JSON.stringify(args)}); ${expression};` } }, who.requestId, 'desktop');
    expect(observed.result.isError, text(observed)).not.toBe(true);
    expect(observed.result.content.filter((item: any) => item.type === 'image')).toEqual([{ type: 'image', mimeType: 'image/png', data }]);
    expect(JSON.parse(text(observed))).toEqual(direct.result.structuredContent.value);
    expect(text(observed)).not.toContain('base64');
  }
  expect('url' in direct.result.structuredContent.value.screenshots[0]).toBe(false);
  expect(JSON.stringify(direct.result).split(data)).toHaveLength(2);
});

it('delivers completed terminal output on the outer result even when code filters every child response', async () => {
  const who = await identity();
  await fs.writeFile(path.join(directory, 'auto-result.cjs'), 'setTimeout(()=>{console.log("OUTER_AUTO_RESULT");process.exitCode=7},1000);');
  const command = process.platform === 'win32' ? 'node auto-result.cjs; exit $LASTEXITCODE' : 'node auto-result.cjs';
  const started = await call(who.requestId, `text(await tools.exec_command({cmd:${JSON.stringify(command)},workdir:"/workspace",yield_time_ms:25}));`);
  const id = Number(text(started).match(/Process running with session ID (\d+)/)?.[1]);
  expect(Number.isInteger(id), text(started)).toBe(true);
  // A busy Windows runner can take more than 5 s to report the PowerShell child's exit (3 of 15
  // runs on a freshly installed test VM; about 1 s once idle), so wait for the exit itself.
  await vi.waitFor(() => expect(unifiedExecManager.exitedUnread(new Set([id]))).toHaveLength(1), { timeout: 20_000, interval: 50 });
  const full = await call(who.requestId, 'text("x".repeat(39_900));');
  expect(Buffer.byteLength(text(full)), text(full).slice(0, 400)).toBe(39_900);
  expect(text(full)).not.toContain('OUTER_AUTO_RESULT');
  // Seen once on Windows CI (2026-10-22): the exited session was no longer unread here. Say where it went.
  expect(unifiedExecManager.exitedUnread(new Set([id])), JSON.stringify({
    listed: unifiedExecManager.listProcesses().map(entry => entry.processId === id ? entry : null).filter(Boolean),
    state: unifiedExecManager.backgroundState(new Set([id]))
  })).toHaveLength(1);
  const response = await call(who.requestId, 'await Promise.all([tools.read({paths:["/workspace/alpha.txt"]}),tools.read({paths:["/workspace/beta.txt"]})]); text("filtered children");');
  expect(text(response)).toContain('OUTER_AUTO_RESULT');
  expect(text(response)).toContain('Exit code: 7');
  expect(text(response)).not.toContain('PRIVATE_ALPHA');
  expect(text(response).match(/Background session/g)).toHaveLength(1);
  const receipt = await call(who.requestId, 'text("receipt");');
  expect(text(receipt)).not.toContain('OUTER_AUTO_RESULT');
  expect(unifiedExecManager.exitedUnread(new Set([id]))).toEqual([]);
}, 60_000);

it('rejects missing proof, foreign tools, invalid child arguments and nested lifecycle calls', async () => {
  const config = getConfig();
  await saveConfig({ ...config, multiAgent: { ...config.multiAgent, allowUnattributedCalls: false } });
  expect(text(await call(undefined, 'text("SHOULD_NOT_RUN")'))).toContain('CALLER_IDENTITY_REQUIRED');
  const who = await identity();
  expect(text(await call(who.requestId, 'text([typeof tools.computer,typeof tools.exec])'))).toBe('["undefined","undefined"]');
  expect(text(await call(who.requestId, 'text(await tools.read({paths:1}))'))).toContain('INVALID_ARGUMENTS');
  for (const code of ['text(await tools.session_finish({summary:"done"}))', 'text(await tools.agents({action:"finish",summary:"done"}))']) {
    expect(text(await call(who.requestId, code))).toContain('DIRECT_CALL_REQUIRED');
  }
});

it('allows unattributed file edits through code mode while preserving permissions and chat-owned operations', async () => {
  const patch = '*** Begin Patch\n*** Add File: /workspace/unattributed.txt\n+created anonymously\n*** End Patch';
  const response = await call(undefined, `text(await tools.apply_patch({patch:${JSON.stringify(patch)}}));`);
  expect(response.result.isError, text(response)).not.toBe(true);
  expect(JSON.parse(emittedText(response)).isError).not.toBe(true);
  expect(await fs.readFile(path.join(directory, 'unattributed.txt'), 'utf8')).toBe('created anonymously\n');
  const read = await call(`wfr_${randomUUID().replaceAll('-', '')}`, 'text(await tools.read({paths:["/workspace/unattributed.txt"]}));');
  expect(text(read)).toContain('created anonymously');
  const edit = '*** Begin Patch\n*** Update File: /workspace/unattributed.txt\n@@\n-created anonymously\n+edited anonymously\n*** End Patch';
  const edited = await call(undefined, `text(await tools.apply_patch({patch:${JSON.stringify(edit)}}));`);
  expect(JSON.parse(emittedText(edited)).isError).not.toBe(true);
  expect(await fs.readFile(path.join(directory, 'unattributed.txt'), 'utf8')).toBe('edited anonymously\n');
  ctx.caps = { ...ctx.caps, edit: false };
  const deniedPatch = edit.replace('-created anonymously', '-edited anonymously').replace('+edited anonymously', '+must not change');
  const denied = await call(undefined, `text(await tools.apply_patch({patch:${JSON.stringify(deniedPatch)}}));`);
  expect(JSON.parse(emittedText(denied)).isError).toBe(true);
  expect(await fs.readFile(path.join(directory, 'unattributed.txt'), 'utf8')).toBe('edited anonymously\n');
  const planRequest = `wfr_${randomUUID().replaceAll('-', '')}`;
  const plan = await call(planRequest, 'text(await tools.update_plan({plan:[{step:"Anonymous plan",status:"in_progress"}]}));');
  expect(JSON.parse(emittedText(plan)).isError).not.toBe(true);
  expect(text(plan)).toContain('will attach when its chat identity arrives');
  const planConversation = randomUUID();
  const planSession = await createSession({ conversationId: planConversation, title: 'Request plan owner' });
  expect(observeRequestCorrelation({ requestId: planRequest, conversationId: planConversation, sessionId: planSession.id,
    messageId: randomUUID(), tool: 'update_plan', observedAt: Date.now() })).toBe('stored');
  await vi.waitFor(async () => expect((await readSessionPlan(planSession.id))?.plan)
    .toEqual([{ step: 'Anonymous plan', status: 'in_progress' }]), { timeout: 2_000 });
  const finish = await rpc('tools/call', { name: 'session_finish', arguments: { summary: 'done' } });
  expect(finish.result.isError).toBe(true);
  expect(text(finish)).toContain('Exact session identity');
  const config = getConfig();
  try {
    await saveConfig({ ...config, multiAgent: { ...config.multiAgent, enabled: true } });
    const spawn = await call(undefined, 'text(await tools.agents({action:"spawn",workers:[{task:"Must never start"}]}));');
    expect(JSON.parse(emittedText(spawn)).isError).toBe(true);
    expect(text(spawn)).toContain('UNIDENTIFIED_CALLER');
  } finally {
    await saveConfig(config);
  }
});

it('rechecks live permissions and approved roots between awaited children', async () => {
  const original = backend.readTextFile;
  for (const revoke of [() => { ctx.caps = { ...ctx.caps, read: false }; }, () => { ctx.roots = []; }]) {
    const who = await identity();
    ctx.caps = defaultConfig().capabilities; ctx.roots = [{ name: 'workspace', path: directory }];
    vi.spyOn(backend, 'readTextFile').mockImplementationOnce(async (...args) => { const result = await original(...args); revoke(); return result; });
    const response = await call(who.requestId, 'await tools.read({paths:["/workspace/alpha.txt"]}); text(await tools.read({paths:["/workspace/beta.txt"]}));');
    const direct = await rpc('tools/call', { name: 'read', arguments: { paths: ['/workspace/beta.txt'] } }, who.requestId);
    expect(JSON.parse(text(response))).toEqual(direct.result);
    expect(text(response)).not.toContain('PRIVATE_BETA');
    vi.restoreAllMocks();
  }
});

it('rechecks a block or superseded chat before the next nested action', async () => {
  const original = backend.readTextFile;
  for (const superseded of [false, true]) {
    const who = await identity();
    vi.spyOn(backend, 'readTextFile').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      if (superseded) expect(await rebindSession(who.session.id, who.conversationId, randomUUID())).toBe(true);
      else setChatBlocked(who.conversationId, true);
      return result;
    });
    const response = await call(who.requestId, 'await tools.read({paths:["/workspace/alpha.txt"]}); text(await tools.read({paths:["/workspace/beta.txt"]}));');
    expect(text(response)).toContain(superseded ? 'CONVERSATION_SUPERSEDED' : 'CHAT_BLOCKED');
    expect(text(response)).not.toContain('PRIVATE_BETA');
    vi.restoreAllMocks(); resetBlockedChatsForTests();
  }
});

it('keeps simultaneous chats separate and delivers queued input once outside script filtering', async () => {
  const a = await identity(), b = await identity();
  await observeSessionModel(a.session.id, a.conversationId, 'gpt-6-astra', Date.now());
  await appendEvent(a.session.id, { kind: 'turn_start', source: 'extension', turnId: randomUUID(), time: Date.now() });
  const input = await enqueueInput({ id: randomUUID(), sessionId: a.session.id, text: 'PRIVATE_USER_INSTRUCTION', mode: 'auto', dueAt: 0, model: null, reasoningEffort: null });
  const original = backend.readTextFile;
  const observed: string[] = [];
  vi.spyOn(backend, 'readTextFile').mockImplementation(async (...args) => {
    observed.push(currentCall()!.caller.sessionId!);
    expect((await listInputs()).find(row => row.id === input.id)?.state).toBe('queued');
    return original(...args);
  });
  const [ra, rb] = await Promise.all([a, b].map(who => call(who.requestId, 'await tools.read({paths:["/workspace/alpha.txt"]}); await tools.read({paths:["/workspace/beta.txt"]}); text("filtered");')));
  expect(observed.filter(id => id === a.session.id)).toHaveLength(2);
  expect(observed.filter(id => id === b.session.id)).toHaveLength(2);
  expect(text(ra).match(/PRIVATE_USER_INSTRUCTION/g)).toHaveLength(1);
  expect(text(rb)).toBe('filtered');
  expect((await listInputs()).find(row => row.id === input.id)?.state).toBe('tool');
  vi.restoreAllMocks();
  const receipt = await call(a.requestId, 'text("received")');
  expect(text(receipt)).not.toContain('PRIVATE_USER_INSTRUCTION');
  expect((await listInputs()).find(row => row.id === input.id)?.state).toBe('sent');
});

it('uses existing process custody for nested exec and write_stdin across a conversation rebind', async () => {
  const a = await identity(), stranger = await identity();
  await fs.writeFile(path.join(directory, 'owned.cjs'), 'process.stdin.once("data",()=>{console.log("OWNED_RESULT");process.exit(0)});');
  const started = await call(a.requestId, 'text(await tools.exec_command({cmd:"node owned.cjs",workdir:"/workspace",tty:true,yield_time_ms:25}));');
  const processId = Number(text(started).match(/Process running with session ID (\d+)/)?.[1]);
  expect(Number.isInteger(processId), text(started)).toBe(true);
  const denied = await call(stranger.requestId, `text(await tools.write_stdin({session_id:${processId},chars:"stolen\\r",yield_time_ms:50}));`);
  expect(text(denied)).toContain('EXEC_SESSION_OWNER_MISMATCH');
  const replacement = randomUUID(), requestId = `wfr_${randomUUID().replaceAll('-', '')}`;
  expect(await rebindSession(a.session.id, a.conversationId, replacement)).toBe(true);
  observeRequestCorrelation({ requestId, conversationId: replacement, sessionId: a.session.id, messageId: randomUUID(), tool: 'exec', observedAt: Date.now() });
  const continued = await call(requestId, `text(await tools.write_stdin({session_id:${processId},chars:"owner\\r",yield_time_ms:1000}));`);
  expect(text(continued)).toContain('OWNED_RESULT');
});

it('explains a "not a function" from another connector\'s tool in a Core script (#1287)', async () => {
  const who = await identity();
  const response = await call(who.requestId, 'try { await tools.read_clipboard({}); } catch (error) { text(String(error)); }');
  const all = text(response);
  expect(all).toContain('not a function');
  expect(all).toContain('UNKNOWN_TOOL_NAMES: this script used tools.read_clipboard (a Chat On Steroids Desktop tool), which Chat On Steroids Core does not offer');
});
