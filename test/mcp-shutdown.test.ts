import { promises as fs } from 'node:fs';
import * as filesystem from '../src/main/codex/filesystem.js';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { validateNewRoot } from '../src/main/sandbox.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { initSessionStore, resetSessionStoreForTests, unsetSessionRootForTests } from '../src/main/session/store.js';
import * as correlation from '../src/main/session/correlation.js';
import { faultGate } from './helpers.js';
import { onLog } from '../src/main/logger.js';

let dir = '';
let endpoint: McpEndpoint | null = null;

afterEach(async () => {
  if (endpoint) await endpoint.stop().catch(() => undefined);
  endpoint = null;
  resetSessionStoreForTests();
  unsetSessionRootForTests();
  resetDurableForTests();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
  dir = '';
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Observe only MCP retirement deadlines, not HTTP, Vitest or other timers.
// The real timer handle is still cleared by the socket's close listener.
function observeRetirementDeadlines(hold = false) {
  const schedule = globalThis.setTimeout;
  const callbacks: Array<() => void> = [];
  const handles: Array<ReturnType<typeof setTimeout>> = [];
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (callback.name !== 'closeRetiredSocket') return Reflect.apply(schedule, globalThis, [callback, delay, ...args]);
    expect(delay).toBe(2_000);
    callbacks.push(() => callback(...args));
    const handle = hold ? schedule(() => {}, 60_000) : Reflect.apply(schedule, globalThis, [callback, delay, ...args]);
    handles.push(handle);
    return handle;
  }) as typeof setTimeout);
  return {
    callbacks,
    restore() {
      spy.mockRestore();
      for (const handle of handles) clearTimeout(handle);
    }
  };
}

// MCP legacy responses are chunked one-shot SSE. Parse the bytes, not UTF-16
// offsets, and require the final zero chunk before accepting the RPC result.
function decodeHttpResponses(wire: Buffer): { status: number; text: string }[] {
  const replies: { status: number; text: string }[] = [];
  let pos = 0;
  while (pos < wire.length) {
    const split = wire.indexOf('\r\n\r\n', pos);
    expect(split).toBeGreaterThan(pos);
    const headers = wire.subarray(pos, split).toString('ascii');
    const status = /^HTTP\/1\.1 (\d{3}) /.exec(headers);
    expect(status, `HTTP frame at byte ${pos}: ${JSON.stringify(headers.slice(0, 180))}`).not.toBeNull();
    pos = split + 4;
    const chunks: Buffer[] = [];
    if (/transfer-encoding: chunked/i.test(headers)) {
      for (;;) {
        const end = wire.indexOf('\r\n', pos);
        expect(end).toBeGreaterThanOrEqual(pos);
        const length = wire.subarray(pos, end).toString('ascii');
        expect(length).toMatch(/^[0-9a-f]+$/i);
        const size = Number.parseInt(length, 16);
        pos = end + 2;
        expect(wire.subarray(pos + size, pos + size + 2).toString()).toBe('\r\n');
        chunks.push(wire.subarray(pos, pos + size));
        pos += size + 2;
        if (size === 0) break;
      }
    } else {
      const length = /content-length: (\d+)/i.exec(headers);
      expect(length).not.toBeNull();
      const size = Number(length![1]);
      expect(wire.length - pos).toBeGreaterThanOrEqual(size);
      chunks.push(wire.subarray(pos, pos + size));
      pos += size;
    }
    replies.push({ status: Number(status![1]), text: Buffer.concat(chunks).toString('utf8') });
  }
  expect(pos).toBe(wire.length);
  return replies;
}

function decodeRpc(text: string): unknown {
  const sse = text.split(/\r?\n/).filter(line => line.startsWith('data: '));
  expect(sse).toHaveLength(1);
  return JSON.parse(sse[0]!.slice(6));
}

function decodeFinishedMcpResponse(wire: Buffer): unknown {
  const replies = decodeHttpResponses(wire);
  expect(replies).toHaveLength(1);
  expect(replies[0]!.status).toBe(200);
  return decodeRpc(replies[0]!.text);
}

it.each(['graceful', 'escalation', 'deadline'] as const)('retires a just-finished response without truncating it, close=%s', async (closeMode) => {
  const forceShutdown = closeMode !== 'graceful';
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clf-mcp-finished-'));
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  const rootPath = await validateNewRoot(dir, []);
  const roots = [{ name: 'probe', path: rootPath }];
  await saveConfig({ ...cfg, roots, readOnly: false });
  const lines = Array.from({ length: 400 }, (_, i) => `retire-${i}-${'x'.repeat(100)}`);
  await fs.writeFile(path.join(dir, 'data.txt'), lines.join('\n'));
  let server: http.Server | undefined;
  const listen = http.Server.prototype.listen;
  const capture = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server, ...args: unknown[]) {
    server = this;
    return Reflect.apply(listen, this, args);
  } as typeof listen);
  try {
    endpoint = await startMcpServer(() => ({ roots, caps: cfg.capabilities, readOnly: false, sessionTools: false, agentTools: false }));
  } finally { capture.mockRestore(); }
  expect(server).toBeDefined();
  const draining = endpoint;
  const request = JSON.stringify({ jsonrpc: '2.0', id: 71, method: 'tools/call', params: { name: 'read', arguments: { paths: ['/probe/data.txt'], max_bytes: 60_000 } } });
  const control = await fetch(draining.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', connection: 'close' }, body: request, signal: AbortSignal.timeout(5_000) });
  expect(control.status).toBe(200);
  const controlText = await control.text();
  const controlData = controlText.split(/\r?\n/).filter(line => line.startsWith('data: ')).at(-1);
  const expected = JSON.parse(controlData ? controlData.slice(6) : controlText);
  expect(expected.id).toBe(71);
  expect(expected.error).toBeUndefined();
  expect(expected.result?.isError).not.toBe(true);
  const expectedText = expected.result.content.map((c: { text?: string }) => c.text ?? '').join('\n');
  for (const line of lines) expect(expectedText).toContain(line);

  let stopping: Promise<void> | undefined;
  let destroyedBeforeRead = false;
  let received = false;
  let finished = false;
  let allowFin = false;
  let pendingFin: (() => void) | undefined;
  const releaseFin = (): void => { allowFin = true; const fin = pendingFin; pendingFin = undefined; fin?.(); };
  let serverSocket: net.Socket | undefined;
  let lateObserved!: () => void;
  const lateSeen = new Promise<void>(resolve => { lateObserved = resolve; });
  let drainResolved = false;
  let entered!: () => void;
  const retired = new Promise<void>(resolve => { entered = resolve; });
  const chunks: Buffer[] = [];
  const serverWrites: Buffer[] = [];
  const observe = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    serverSocket = req.socket;
    const write = req.socket.write;
    req.socket.write = function (this: net.Socket, chunk: string | Uint8Array, ...args: unknown[]) {
      serverWrites.push(typeof chunk === 'string' ? Buffer.from(chunk, typeof args[0] === 'string' ? args[0] as BufferEncoding : 'utf8') : Buffer.from(chunk));
      return Reflect.apply(write, this, [chunk, ...args]);
    } as typeof req.socket.write;
    const destroy = req.socket.destroy;
    req.socket.destroy = function (...args: Parameters<typeof destroy>) {
      if (finished && !received) destroyedBeforeRead = true;
      return Reflect.apply(destroy, this, args);
    };
    // Hold only the fixture's FIN until the parser has actually seen the late
    // request. Do not race the platform-specific retirement delay.
    const end = req.socket.end;
    req.socket.end = function (this: net.Socket, ...args: unknown[]) {
      if (finished && !allowFin) {
        pendingFin = () => { Reflect.apply(end, this, args); };
        return this;
      }
      return Reflect.apply(end, this, args);
    } as typeof req.socket.end;
    res.once('finish', () => {
      // The app's finish listeners have released the accepted response. Stop
      // now, while the real TCP client is paused and cannot have read the body.
      setImmediate(() => {
        finished = true;
        stopping = draining.stop();
        void stopping.then(() => { drainResolved = true; });
        entered();
      });
    });
  };
  server!.prependOnceListener('request', observe);
  const client = net.connect({ port: draining.port, host: '127.0.0.1', allowHalfOpen: forceShutdown });
  const errors: Error[] = [];
  client.on('error', error => errors.push(error));
  client.on('data', chunk => { received = true; chunks.push(chunk); });
  const ended = new Promise<'end'>(resolve => { client.once('end', () => resolve('end')); });
  const closed = new Promise<'close'>(resolve => { client.once('close', () => resolve('close')); });
  const wireRequest = (body: string): string => `POST ${new URL(draining.url).pathname} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: keep-alive\r\n\r\n${body}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = <T>(promise: Promise<T>, stage: string): Promise<T> => Promise.race([
    promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`MCP retirement: ${stage}`)), 5_000); })
  ]).finally(() => { if (timer) clearTimeout(timer); });
  const retirement = observeRetirementDeadlines(true);
  const logs: string[] = [];
  const unsubscribe = onLog(entry => logs.push(entry.message));
  try {
    await deadline(once(client, 'connect'), 'connect');
    client.pause();
    client.write(wireRequest(request));
    await deadline(retired, 'finish/stop');
    expect(received).toBe(false);
    expect(destroyedBeforeRead).toBe(false);
    expect(draining.stop()).toBe(stopping);
    expect(retirement.callbacks.length).toBeGreaterThan(0);
    // A later request on the retiring connection must never gain mutation
    // authority, even if the peer can still write before the FIN arrives.
    server!.prependOnceListener('request', req => {
      if (req.socket === serverSocket && req.method === 'POST') lateObserved();
    });
    client.write(wireRequest(JSON.stringify({ jsonrpc: '2.0', id: 72, method: 'tools/call', params: { name: 'apply_patch', arguments: { patch: '*** Begin Patch\n*** Add File: /probe/late.txt\n+late\n*** End Patch' } } })));
    await deadline(lateSeen, 'late request reached parser');
    expect(logs.filter(line => line === 'server refused late request: socket retiring')).toHaveLength(1);
    if (forceShutdown) {
      // Hold the FIN at the fixture boundary, but let the real response reach
      // the client. Escalate only after validating the complete reply, and
      // while the ordinary drain is provably still pending. Whether the OS
      // retains a socket after FIN is platform-dependent.
      client.resume();
      await vi.waitFor(() => expect(Buffer.concat(chunks).subarray(-5).toString()).toBe('0\r\n\r\n'), { timeout: 1_500 });
      expect(errors).toEqual([]);
      expect(decodeFinishedMcpResponse(Buffer.concat(chunks))).toEqual(expected);
      expect(client.writableEnded).toBe(false);
      expect(drainResolved).toBe(false);
      if (closeMode === 'escalation') {
        // The ordinary retirement callback remains held throughout this wait.
        // Only final-shutdown escalation can complete the drain.
        expect(draining.stop({ forceAfterMs: 0 })).toBe(stopping);
      } else {
        for (const expire of retirement.callbacks) expire();
      }
    } else {
      client.resume();
      releaseFin();
      expect(await deadline(Promise.race([ended, closed]), 'complete response/FIN')).toBe('end');
      expect(errors).toEqual([]);
      expect(decodeFinishedMcpResponse(Buffer.concat(chunks))).toEqual(expected);
    }
    await deadline(stopping!, 'drain');
    const timedOut = logs.filter(line => line === 'server retirement deadline elapsed; closing an unclosed peer socket');
    expect(timedOut.length > 0).toBe(closeMode === 'deadline');
    // The validated client snapshot precedes force; verify the final server
    // stream as well, so a late response appended afterward cannot pass.
    expect(decodeFinishedMcpResponse(Buffer.concat(serverWrites))).toEqual(expected);
    await expect(fs.readFile(path.join(dir, 'late.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    releaseFin();
    client.destroy();
    await draining.stop({ forceAfterMs: 0 });
    await stopping;
    await closed;
    retirement.restore();
    unsubscribe();
    endpoint = null;
  }
});

it('drains both admitted pipelined responses at the server boundary and refuses a body completed after stop', async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clf-mcp-pipeline-'));
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  const root = await validateNewRoot(dir, []);
  const roots = [{ name: 'probe', path: root }];
  await saveConfig({ ...cfg, roots, readOnly: false });
  await fs.writeFile(path.join(dir, 'first.txt'), 'first-pipeline-marker');
  await fs.writeFile(path.join(dir, 'second.txt'), 'second-pipeline-marker');
  let server: http.Server | undefined;
  const listen = http.Server.prototype.listen;
  const capture = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server, ...args: unknown[]) {
    server = this;
    return Reflect.apply(listen, this, args);
  } as typeof listen);
  try {
    endpoint = await startMcpServer(() => ({ roots, caps: cfg.capabilities, readOnly: false, sessionTools: false, agentTools: false }));
  } finally { capture.mockRestore(); }
  const draining = endpoint;
  const first = faultGate(), second = faultGate();
  const admission = vi.spyOn(correlation, 'observeProviderSessionRequest').mockImplementation(async requestId => {
    if (requestId === 'pipeline-first') await first.hold();
    if (requestId === 'pipeline-second') await second.hold();
    return 'unbound';
  });
  let firstFinished!: () => void, partialEntered!: () => void;
  const firstDone = new Promise<void>(resolve => { firstFinished = resolve; });
  const partial = new Promise<void>(resolve => { partialEntered = resolve; });
  let acceptedSocket: net.Socket | undefined;
  let finCalled = false;
  const events: string[] = [];
  const serverWrites: Buffer[] = [];
  server!.on('request', (req, res) => {
    events.push(`request ${String(req.headers['x-request-id'])}`);
    res.on('finish', () => events.push(`finish ${String(req.headers['x-request-id'])} ${res.statusCode}`));
    res.on('close', () => events.push(`close ${String(req.headers['x-request-id'])}`));
    if (req.headers['x-request-id'] === 'pipeline-first') {
      acceptedSocket = req.socket;
      const write = req.socket.write;
      req.socket.write = function (this: net.Socket, chunk: string | Uint8Array, ...args: unknown[]) {
        serverWrites.push(typeof chunk === 'string' ? Buffer.from(chunk, typeof args[0] === 'string' ? args[0] as BufferEncoding : 'utf8') : Buffer.from(chunk));
        return Reflect.apply(write, this, [chunk, ...args]);
      } as typeof req.socket.write;
      const end = req.socket.end;
      req.socket.end = function (this: net.Socket, ...args: unknown[]) { finCalled = true; events.push('server FIN'); return Reflect.apply(end, this, args); } as typeof req.socket.end;
      const destroy = req.socket.destroy;
      req.socket.destroy = function (...args: Parameters<typeof destroy>) { events.push('server destroy'); return Reflect.apply(destroy, this, args); };
      res.once('finish', () => setImmediate(firstFinished));
    }
    if (req.headers['x-request-id'] === 'pipeline-late' && req.socket === acceptedSocket) partialEntered();
  });
  const rpc = (id: number, name: string, args: unknown): string => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: { 'openai/session': 'pipeline-session', 'openai/subject': 'pipeline-user' } } });
  const wire = (id: string, body: string): string => `POST ${new URL(draining.url).pathname} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\nX-Request-Id: ${id}\r\nConnection: keep-alive\r\n\r\n${body}`;
  const lateBody = rpc(83, 'apply_patch', { patch: '*** Begin Patch\n*** Add File: /probe/late.txt\n+late\n*** End Patch' });
  const client = net.connect(draining.port, '127.0.0.1');
  const chunks: Buffer[] = [], errors: Error[] = [];
  let closed = false, stopped = false;
  client.on('error', error => errors.push(error));
  client.on('data', chunk => chunks.push(chunk));
  const peerClosed = new Promise<void>(resolve => { client.once('close', () => { closed = true; resolve(); }); });
  let stopping: Promise<void> | undefined;
  const deadline = async <T>(promise: Promise<T>, stage: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`MCP pipeline: ${stage}`)), 5_000); })]); }
    finally { if (timer) clearTimeout(timer); }
  };
  const retirement = observeRetirementDeadlines();
  const logs: string[] = [];
  const unsubscribe = onLog(entry => logs.push(entry.message));
  try {
    await deadline(once(client, 'connect'), 'connect');
    client.write(wire('pipeline-first', rpc(81, 'read', { paths: ['/probe/first.txt'] })) + wire('pipeline-second', rpc(82, 'read', { paths: ['/probe/second.txt'] })) + wire('pipeline-late', lateBody).slice(0, -(lateBody.length - 1)));
    // Both complete requests crossed the actual accepted-response boundary;
    // the third reached the parser, but its body is deliberately incomplete.
    await deadline(Promise.all([first.entered, second.entered, partial]), 'two admissions and partial body');
    stopping = draining.stop();
    void stopping.then(() => { stopped = true; });
    client.write(lateBody.slice(1));
    first.release();
    await deadline(firstDone, 'first response finish');
    // Check the first complete reply over real TCP, before the second is
    // released. The local Windows transport can strip subsequent HTTP
    // headers even from a plain net.Server with no MCP or shutdown at all.
    await vi.waitFor(() => expect(Buffer.concat(chunks).subarray(-5).toString()).toBe('0\r\n\r\n'), { timeout: 1_500 });
    expect(decodeFinishedMcpResponse(Buffer.concat(chunks))).toMatchObject({ id: 81 });
    // Assert the admission invariant directly: there is no retirement timer
    // while the second admitted response still owns this socket.
    expect(retirement.callbacks).toHaveLength(0);
    expect(stopped).toBe(false);
    expect(closed).toBe(false);
    expect(finCalled).toBe(false);
    expect(errors).toEqual([]);
    expect(admission.mock.calls.map(call => call[0])).toEqual(['pipeline-first', 'pipeline-second']);
    second.release();
    await deadline(stopping, 'drain');
    expect(retirement.callbacks).toHaveLength(1);
    expect(logs.filter(line => line === 'server refused late request: stopping')).toHaveLength(1);
    // Assert all framed bytes at the real server socket.write boundary. Do
    // not mistake this for a client receipt: the independent net.Server
    // control reproduced header stripping without MCP or server shutdown.
    // Separate single-response and reuse tests assert end-to-end delivery.
    const replies = decodeHttpResponses(Buffer.concat(serverWrites));
    expect(replies.map(reply => reply.status)).toEqual([200, 200, 503]);
    expect(decodeRpc(replies[0]!.text)).toMatchObject({ id: 81 });
    expect(replies[0]!.text).toContain('first-pipeline-marker');
    expect(decodeRpc(replies[1]!.text)).toMatchObject({ id: 82 });
    expect(replies[1]!.text).toContain('second-pipeline-marker');
    expect(JSON.parse(replies[2]!.text)).toEqual({ error: 'server_stopping' });
    expect(events).toContain('finish pipeline-first 200');
    expect(events).toContain('finish pipeline-second 200');
    expect(events).toContain('finish pipeline-late 503');
    expect(admission.mock.calls.map(call => call[0])).toEqual(['pipeline-first', 'pipeline-second']);
    await expect(fs.readFile(path.join(dir, 'late.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  } catch (error) {
    console.error('MCP pipeline diagnostic', {events, errors: errors.map(e => e.message), stopped, closed, wire: Buffer.concat(chunks).toString('utf8').slice(0,4000), serverWrites: Buffer.concat(serverWrites).toString('utf8').slice(0,4000)});
    throw error;
  } finally {
    first.release(); second.release(); client.destroy();
    await draining.stop({ forceAfterMs: 0 }); await stopping; await peerClosed;
    retirement.restore(); unsubscribe(); admission.mockRestore(); endpoint = null;
  }
});

it.each(['idle TCP', 'partial headers', 'partial body'])('disconnect retires %s without waiting for HTTP timeouts', async (kind) => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clf-mcp-unaccepted-'));
  initConfigPath(dir);
  const cfg = defaultConfig();
  endpoint = await startMcpServer(() => ({ roots: [], caps: cfg.capabilities, readOnly: true }));
  const socket = net.connect(endpoint.port, '127.0.0.1');
  socket.on('error', () => {});
  try {
    await once(socket, 'connect');
    if (kind === 'partial headers') socket.write('POST / HTTP/1.1\r\nHost: localhost\r\n');
    if (kind === 'partial body') {
      socket.write(`POST ${new URL(endpoint.url).pathname} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
    }
    // Let the HTTP parser consume the partial input; no adapter invocation may own it.
    await sleep(20);
    const stopping = endpoint.stop();
    expect(await Promise.race([stopping.then(() => 'stopped'), sleep(250).then(() => 'stuck')])).toBe('stopped');
    endpoint = null;
  } finally {
    socket.destroy();
  }
});

it.each([false, true])('drains an accepted mutation, with final-shutdown escalation=%s', async (forceShutdown) => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clf-mcp-drain-'));
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  const rootPath = await validateNewRoot(dir, []);
  const roots = [{ name: 'probe', path: rootPath }];
  await saveConfig({
    ...cfg,
    roots,
    readOnly: false,
    capabilities: cfg.capabilities
  });
  endpoint = await startMcpServer(() => ({
    roots,
    caps: cfg.capabilities,
    readOnly: false,
    sessionTools: false,
    agentTools: false
  }));
  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'apply_patch',
      arguments: {
        patch: '*** Begin Patch\n*** Add File: /probe/after-stop.txt\n+after\n*** End Patch'
      }
    }
  };
  // Hold the real mutation at its accepted boundary. Shell startup and exec's
  // normal early-yield response are independent of HTTP drain semantics; a cold
  // Windows runner can exceed that yield before its first command runs.
  let entered!: () => void;
  let release!: () => void;
  let written!: () => void;
  const accepted = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const completed = new Promise<void>(resolve => { written = resolve; });
  const writeFile = filesystem.writeFile;
  const mutation = vi.spyOn(filesystem, 'writeFile').mockImplementation(async (file, contents) => {
    if (file === path.join(rootPath, 'after-stop.txt')) {
      entered();
      await gate;
    }
    await writeFile(file, contents);
    written();
  });
  const request = fetch(endpoint.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body)
  }).then(async (response) => ({ status: response.status, text: await response.text() }));
  let stopping: Promise<void> | undefined;
  try {
    await Promise.race([
      accepted,
      request.then(result => { throw new Error(`MCP request finished before mutation: HTTP ${result.status} ${result.text}`); })
    ]);
    const draining = endpoint;
    stopping = draining.stop();
    expect(draining.stop()).toBe(stopping);
    endpoint = null;
    expect(await Promise.race([stopping.then(() => true), sleep(20).then(() => false)])).toBe(false);
    await expect(fs.readFile(path.join(dir, 'after-stop.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    if (forceShutdown) {
      const rejected = request.catch(error => error);
      expect(draining.stop({ forceAfterMs: 0 })).toBe(stopping);
      await stopping;
      expect(await rejected).toBeInstanceOf(TypeError);
      release();
      await completed;
    } else {
      release();
      const result = await request;
      await stopping;
      expect(result.status).toBe(200);
      expect(result.text).toContain('Success. Updated the following files:');
    }
    await expect(fs.readFile(path.join(dir, 'after-stop.txt'), 'utf8')).resolves.toBe('after\n');
  } finally {
    release();
    await request.catch(() => undefined);
    await stopping;
    mutation.mockRestore();
  }
});
it('does not put a force-close deadline on an ordinary endpoint stop', async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clf-mcp-graceful-stop-'));
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  const rootPath = await validateNewRoot(dir, []);
  const roots = [{ name: 'probe', path: rootPath }];
  await saveConfig({ ...cfg, roots });
  endpoint = await startMcpServer(() => ({
    roots,
    caps: cfg.capabilities,
    readOnly: true,
    sessionTools: false,
    agentTools: false
  }));
  const timeout = vi.spyOn(globalThis, 'setTimeout');
  try {
    const stopping = endpoint.stop();
    endpoint = null;
    await stopping;
    expect(timeout.mock.calls.some((call) => call[1] === 30_000)).toBe(false);
  } finally {
    timeout.mockRestore();
  }
});
