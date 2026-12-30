import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const script = readFileSync(new URL('../extension/usage.js', import.meta.url), 'utf8');
function harness() {
  const posts: Array<Record<string, any>> = [];
  // #1752 diagnostics have their own list: the other tests are about what the page trusts.
  const traces: Array<Record<string, any>> = [];
  let now = Date.parse('2026-09-05T12:00:00Z');
  class Clock extends Date { static override now() { return now; } }
  let response: unknown;
  let nextBodyGate: Promise<void> | null = null;
  const timers = new Map<number, { at: number; run: () => void }>();
  let timerId = 0;
  const listeners = new Map<string, Array<{ handler: (event: unknown) => void; once: boolean }>>();
  const document = { readyState: 'loading' };
  class Socket {
    static OPEN = 1;
    handlers: Array<(event: { data: string }) => void> = [];
    constructor(readonly url: string) {}
    addEventListener(type: string, listener: (event: { data: string }) => void) { if (type === 'message') this.handlers.push(listener); }
    receive(data: unknown) { for (const listener of this.handlers) listener({ data: JSON.stringify(data) }); }
  }
  const window: any = {
    WebSocket: Socket,
    fetch: (..._args: unknown[]) => Promise.resolve(response),
    postMessage: (data: any) => (data?.type === 'cos-request-trace' ? traces : posts).push(JSON.parse(JSON.stringify(data))),
    addEventListener: (type: string, handler: (event: unknown) => void, options?: { once?: boolean }) => {
      const rows = listeners.get(type) ?? [];
      rows.push({ handler, once: options?.once === true });
      listeners.set(type, rows);
    },
    removeEventListener: (type: string, handler: (event: unknown) => void) => listeners.set(type, (listeners.get(type) || []).filter(row => row.handler !== handler))
  };
  const dispatch = (type: string, event: unknown) => {
    const rows = listeners.get(type) ?? [];
    listeners.set(type, rows.filter(row => !row.once));
    for (const row of rows) row.handler(event);
  };
  window.dispatchEvent = (event: { type: string }) => { dispatch(event.type, event); return true; };
  class MessageEvent { constructor(readonly type: string, init: Record<string, unknown>) { Object.assign(this, init); } }
  const evaluate = (source = script) => runInNewContext(source, { window, document, location: { origin: 'https://chatgpt.com' }, URL, crypto, Date: Clock, TextDecoder, MessageEvent,
    setTimeout: (run: () => void, ms: number) => { timers.set(++timerId, { at: now + ms, run }); return timerId; },
    clearTimeout: (id: number) => timers.delete(id) });
  evaluate();
  async function feed(data: unknown, url = 'https://chatgpt.com/backend-api/wham/usage', init: Record<string, unknown> = {},
                      responseInit: { status?: number; headers?: Record<string, string> } = {}, requestUrl = '/endpoint') {
    let done: () => void = () => {};
    const inspected = new Promise<void>(resolve => { done = resolve; });
    let read = false;
    const bodyGate = nextBodyGate; nextBodyGate = null;
    const body = new TextEncoder().encode(JSON.stringify(data));
    const status = responseInit.status ?? 200;
    const headers = new Map(Object.entries({ 'content-type': 'application/json', ...(responseInit.headers ?? {}) })
      .map(([key, value]) => [key.toLowerCase(), value]));
    response = { url, status, ok: status >= 200 && status < 300, headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null }, clone: () => ({ body: { getReader: () => ({
      read: async () => { await bodyGate; return read ? { done: true } : (read = true, { done: false, value: body }); },
      cancel: async () => { done(); }
    }) } }) };
    const expectedResponse = response;
    const returned = await window.fetch(requestUrl, { headers: { Authorization: 'private-test-value' }, ...init });
    expect(returned).toBe(expectedResponse);
    if (new URL(url).origin === 'https://chatgpt.com' && status >= 200 && status < 300 &&
        /^\/backend-api\/(wham\/usage|conversation\/init|conversation\/prepare|models)$/.test(new URL(url).pathname)) await inspected;
    else await new Promise(resolve => setTimeout(resolve, 0));
  }
  async function feedSse(chunks: string[], init: Record<string, unknown> = { method: 'POST' }, url = 'https://chatgpt.com/backend-api/conversation') {
    let done: () => void = () => {};
    const inspected = new Promise<void>(resolve => { done = resolve; });
    let at = 0;
    response = {
      url,
      ok: true,
      headers: { get: () => 'text/event-stream; charset=utf-8' },
      clone: () => ({ body: { getReader: () => ({
        read: async () => at < chunks.length
          ? { done: false, value: new TextEncoder().encode(chunks[at++]!) }
          : { done: true },
        cancel: async () => { done(); }
      }) } })
    };
    const returned = await window.fetch('/backend-api/conversation', init);
    expect(returned).toBe(response);
    if (String(init.method || 'GET').toUpperCase() === 'POST' && new URL(url).origin === 'https://chatgpt.com' && /^\/backend-api\/(?:f\/)?conversation$/.test(new URL(url).pathname)) await inspected;
    else await new Promise(resolve => setTimeout(resolve, 0));
  }
  return {
    posts,
    traces,
    evaluate,
    observer: () => window.__cosUsageObserver,
    markLegacy: () => { window.__cosUsageObserver.dispose(); window.__cosUsageObserver = true; },
    needsReload: () => window.__cosUsageObserverNeedsReload === true,
    nativeSocket: Socket,
    socket: (url = 'wss://ws.chatgpt.com/ws') => new window.WebSocket(url),
    feed,
    feedSse,
    resume: async (status = 404, conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      endpoint = 'https://chatgpt.com/backend-api/f/conversation/resume', method = 'POST', mime = 'application/json') => {
      response = { url: endpoint, status, ok: status === 200, clone: () => { throw new Error('Do not read error bodies'); },
        headers: { get: () => mime } };
      const starts: unknown[] = [];
      const listener = (event: any) => { if (event.data?.type === 'cos-resume-request') starts.push(event.data); };
      window.addEventListener('message', listener);
      const result = window.fetch(endpoint, { method, body: JSON.stringify({ conversation_id: conversationId, private: 'not projected' }) });
      const synchronousStarts = starts.length;
      const returned = await result;
      expect(returned).toBe(response);
      await Promise.resolve();
      window.removeEventListener('message', listener);
      return { starts, synchronousStarts };
    },
    openSse: async (url = 'https://chatgpt.com/backend-api/f/conversation', method = 'POST') => {
      let resolve: (value: unknown) => void = () => {};
      let cancelled = false, clones = 0;
      const reader = {
        read: () => new Promise(done => { resolve = done; }),
        cancel: async () => { cancelled = true; resolve({ done: true }); }
      };
      response = { url, ok: true,
        headers: { get: () => 'text/event-stream' },
        clone: () => { clones++; return { body: { getReader: () => reader } }; } };
      await window.fetch(new URL(url).pathname, { method });
      return { push: (data: unknown) => resolve({ done: false, value: new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`) }),
        get cancelled() { return cancelled; }, get clones() { return clones; } };
    },
    hide: () => dispatch('pagehide', {}),
    replaceFetch: (wrapExisting = false) => {
      const previous = window.fetch;
      const replacement = (...args: unknown[]) => wrapExisting ? previous(...args) : Promise.resolve(response);
      window.fetch = replacement;
      return replacement;
    },
    ready: () => { document.readyState = 'interactive'; dispatch('DOMContentLoaded', {}); },
    currentFetch: () => window.fetch,
    holdNextBody: () => { let release = () => {}; nextBodyGate = new Promise<void>(resolve => { release = resolve; }); return () => release(); },
    advance: (ms: number) => { now += ms; for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.run(); } },
    request: (source: unknown = window, origin = 'https://chatgpt.com') => dispatch('message', { source, origin, data: { type: 'cos-usage-request' } }),
    askReplace: () => { window.__cosUsageReplace = true; }
  };
}

describe('MAIN-world usage projection', () => {
  it('H2 observes an exact resume 404 without reading its body and captures request ownership synchronously', async () => {
    const h = harness();
    const { starts, synchronousStarts } = await h.resume();
    expect(synchronousStarts).toBe(1);
    expect(starts).toEqual([expect.objectContaining({ type: 'cos-resume-request', conversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' })]);
    expect(h.posts.filter(row => row.type === 'cos-resume-response')).toEqual([
      { type: 'cos-resume-response', id: (starts[0] as any).id, conversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', status: 404 }
    ]);
    expect(JSON.stringify(starts)).not.toContain('not projected');
    h.request();
    expect(h.posts.filter(row => row.type === 'cos-resume-response')).toHaveLength(1);
  });

  it.each([
    ['foreign endpoint', 'https://elsewhere.example/backend-api/f/conversation/resume', 'POST', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'],
    ['polling', 'https://chatgpt.com/backend-api/conversation/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'GET', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'],
    ['GET resume', 'https://chatgpt.com/backend-api/f/conversation/resume', 'GET', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'],
    ['invalid identity', 'https://chatgpt.com/backend-api/f/conversation/resume', 'POST', 'unknown']
  ])('H2 ignores %s', async (_name, endpoint, method, conversationId) => {
    const h = harness();
    expect((await h.resume(404, conversationId, endpoint, method)).synchronousStarts).toBe(0);
    expect(h.posts.filter(row => row.type === 'cos-resume-response')).toEqual([]);
  });

  it('H2 deduplicates a resume response when a provider wrapper delegates through the earlier observer', async () => {
    const h = harness();
    h.replaceFetch(true); h.ready();
    await h.resume();
    expect(h.posts.filter(row => row.type === 'cos-resume-response' && row.status === 404)).toHaveLength(1);
  });

  it.each(['application/json', 'text/event-stream; charset=utf-8'])('H2 projects successful SSE headers only for %s', async mime => {
    const h = harness();
    await h.resume(200, undefined, undefined, undefined, mime);
    const [response] = h.posts.filter(row => row.type === 'cos-resume-response');
    expect(response?.status).toBe(200);
    expect(response?.streamOpened === true).toBe(mime.startsWith('text/event-stream'));
  });
  it('keeps one current observer and refreshes a provider-replaced wrapper without extra active readers', async () => {
    const h = harness(), current = h.observer(), fetch = h.currentFetch();
    h.evaluate(); expect(h.observer()).toBe(current); expect(h.currentFetch()).toBe(fetch);
    h.replaceFetch(true); expect(current.current()).toBe(false);
    h.evaluate(); expect(current.current()).toBe(true);
    const stream = await h.openSse(); expect(stream.clones).toBe(1);
    h.observer().dispose(); expect(stream.cancelled).toBe(true);
    h.evaluate(); expect(h.observer()).not.toBe(current); expect(h.observer().current()).toBe(true);
  });
  it('retires a versioned observer across replacement while preserving provider wrappers and native sockets', async () => {
    const h = harness(), old = h.observer(), socket = h.socket();
    h.replaceFetch(true);
    const current = Number(/const OBSERVER_VERSION = (\d+);/.exec(script)![1]);
    h.evaluate(script.replace(`const OBSERVER_VERSION = ${current};`, `const OBSERVER_VERSION = ${current + 1};`));
    expect(old.current()).toBe(false); expect(h.observer().version).toBe(current + 1);
    const stream = await h.openSse(); expect(stream.clones).toBe(1); h.hide();
    expect(socket).toBeInstanceOf(h.nativeSocket);
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await h.feedSse([`data: {"conversation_id":"${id}","metadata":{"request_id":"wfr_replaced"}}\n\n`]);
    expect(h.posts.filter(row => row.requestIds?.includes('wfr_replaced'))).toHaveLength(1);
  });
  /**
   * The join ChatGPT split across two events.
   *
   * The first event of a `/f/conversation` response is the stream handoff and carries
   * `conversation_id`; the `input_message` event after it carries the request id and names no
   * conversation at all. `readOrigin` required both sides on one event and the id in one of two
   * places, so it abstained on every turn — and every MCP call then waited out the full
   * twenty-second identity window and was filed under Unattributed activity.
   *
   * Reported with before/after measurements on the live page in #393: `identity_ms` 15001 -> 2,
   * and no attribution repair reload afterwards. Long agentic turns also stopped being cut off as
   * `stalled`, because their tool calls finally counted as progress on the turn that made them.
   */
  it('reports the model a user message was sent to from the send request, and nothing else', async () => {
    const h = harness(), messageId = '2bd27eea-290d-444c-bc46-1487f143d603';
    // Shape measured on the live page, 2026-09-28: POST /backend-api/f/conversation.
    const body = JSON.stringify({ action: 'next', model: 'gpt-5-6-thinking', thinking_effort: 'high', conversation_id: null,
      messages: [{ id: messageId, author: { role: 'user' }, content: { content_type: 'text', parts: ['private prompt'] } }] });
    await h.feedSse([`data: ${JSON.stringify({ conversation_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' })}\n\n`], { method: 'POST', body });
    const reports = h.posts.filter(row => row.type === 'cos-send-model');
    expect(reports).toEqual([{ type: 'cos-send-model', model: 'gpt-5-6-thinking', messageIds: [messageId], observedAt: expect.any(Number) }]);
    // The same request confirms the Send when ChatGPT redraws a new chat without its question (#942).
    expect(h.posts.filter(row => row.type === 'cos-send-request'))
      .toEqual([{ type: 'cos-send-request', messageIds: [messageId], observedAt: expect.any(Number) }]);
    expect(JSON.stringify(h.posts)).not.toContain('private prompt');
    // A malformed model or a non-user message proves nothing.
    await h.feedSse([], { method: 'POST', body: JSON.stringify({ model: 'gpt 6 <b>', messages: [{ id: messageId, author: { role: 'user' } }] }) });
    await h.feedSse([], { method: 'POST', body: JSON.stringify({ model: 'gpt-6', messages: [{ id: messageId, author: { role: 'assistant' } }] }) });
    expect(h.posts.filter(row => row.type === 'cos-send-model')).toHaveLength(1);
  });

  it('joins a request id in input_message to the conversation the same response named', async () => {
    const h = harness(), conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const request_id = '11111111-2222-4333-8444-555555555555';
    await h.feedSse([
      `data: ${JSON.stringify({ conversation_id, turn_topic_id: 'topic-1' })}\n\n`,
      `data: ${JSON.stringify({ type: 'input_message', input_message: { metadata: { request_id } } })}\n\n`
    ], { method: 'POST' }, 'https://chatgpt.com/backend-api/f/conversation');
    expect(h.posts.map(row => row.requestIds), 'the split join was never read').toEqual([[request_id]]);
    expect(h.posts[0]!.conversationId).toBe(conversation_id);
  });

  /**
   * One response is one conversation, and that is the whole of the authority claimed above.
   * An event naming a different conversation abstains exactly as it always did — response order
   * must never become authority across conversations.
   */
  it('abstains when a later event in the same response names a different conversation', async () => {
    const h = harness(), conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const other = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await h.feedSse([
      `data: ${JSON.stringify({ conversation_id, turn_topic_id: 'topic-1' })}\n\n`,
      `data: ${JSON.stringify({ conversation_id: other, type: 'input_message',
        input_message: { metadata: { request_id: '11111111-2222-4333-8444-555555555555' } } })}\n\n`
    ], { method: 'POST' }, 'https://chatgpt.com/backend-api/f/conversation');
    expect(h.posts, 'a contradictory response published an origin anyway').toHaveLength(0);
  });

  /**
   * #1305: the first turn of a new chat on some accounts never shows its tool rows to the page, so
   * the app could not learn its connector's app id from it. The response stream carries the tool's
   * result message as one complete event, with `invoked_resource` naming the app (measured
   * 2026-10-11 on macOS, a Team account).
   */
  describe('app sightings from the response stream (#1305)', () => {
    const conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const request_id = '11111111-2222-4333-8444-555555555555';
    const result = (overrides: Record<string, unknown> = {}, author: Record<string, unknown> = { role: 'tool', name: 'api_tool.call_tool' }) => ({
      message: { id: 'tool-result-1', author, recipient: 'all',
        content: { content_type: 'text', text: 'ok /asdk_app_notfromtext/link_nope/exec_command' },
        metadata: { request_id, invoked_resource: { resource_uri: '/asdk_app_6ac261da/link_6ac26253/exec_command',
          app_name: 'Chat On Steroids Core', publish_status: 'draft' }, ...overrides } },
      conversation_id
    });
    const frames = (value: unknown) => [
      'event: delta_encoding\ndata: "v1"\n\n',
      `event: delta\ndata: ${JSON.stringify({ p: '', o: 'add', v: value, c: 0 })}\n\n`
    ];
    const sightings = (posts: Array<Record<string, any>>) => posts.filter(row => row.type === 'cos-app-sighting');

    it('reports the app named by a tool result message, with its request id', async () => {
      const h = harness();
      await h.feedSse(frames(result()), { method: 'POST' }, 'https://chatgpt.com/backend-api/f/conversation');
      expect(sightings(h.posts)).toEqual([{ type: 'cos-app-sighting', conversationId: conversation_id, sightings: [
        { requestId: request_id, appId: 'asdk_app_6ac261da', linkId: 'link_6ac26253', appName: 'Chat On Steroids Core' }
      ] }]);
    });

    it.each([
      ['a resource that is not an app path', result({ invoked_resource: { resource_uri: 'https://example.com/x', app_name: 'X' } })],
      ['no request id', result({ request_id: undefined })],
      ['a message that is not a connector result', result({}, { role: 'assistant', name: null })],
      ['another conversation', { ...result(), conversation_id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff' }]
    ])('reports nothing for %s', async (_name, value) => {
      const h = harness();
      await h.feedSse(['data: ' + JSON.stringify({ conversation_id, turn_topic_id: 'topic-1' }) + '\n\n', ...frames(value)],
        { method: 'POST' }, 'https://chatgpt.com/backend-api/f/conversation');
      expect(sightings(h.posts)).toEqual([]);
    });
  });

  it('requires a fresh document for a legacy observer without a disposal handle', () => {
    const h = harness(); h.markLegacy(); const before = h.currentFetch();
    h.evaluate(); expect(h.needsReload()).toBe(true); expect(h.currentFetch()).toBe(before);
  });
  it('reads complete identity in the native f/conversation/resume stream without admitting arbitrary endpoints', async () => {
    const h = harness(), id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const frame = [`data: {"conversation_id":"${id}","metadata":{"request_id":"wfr_resume"}}\n\n`];
    await h.feedSse(frame, { method: 'POST' }, 'https://chatgpt.com/backend-api/f/conversation/resume');
    expect(h.posts.map(row => row.requestIds)).toEqual([['wfr_resume']]);
    await h.feedSse(frame, { method: 'POST' }, 'https://chatgpt.com/backend-api/other/conversation/resume');
    expect(h.posts).toHaveLength(1);
  });
  it('retains self-contained explicit root delta identity when a socket handoff has no encoding prologue', async () => {
    const h = harness(), conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const frame = (request_id: string) => `event: delta\ndata: ${JSON.stringify({ p: '', o: 'add', c: 0,
      v: { conversation_id, message: { metadata: { request_id } } } })}\n\n`;
    await h.feedSse([frame('wfr_explicit_http')]);
    h.socket().receive([{ type: 'message', payload: { type: 'conversation-turn-stream', payload: {
      type: 'stream-item', conversation_id, turn_id: 'handoff', stream_item_id: 'first', parent_stream_item_id: 'http-last',
      encoded_item: frame('wfr_explicit_handoff')
    } } }]);
    expect(h.posts.map(row => row.requestIds)).toEqual([['wfr_explicit_http'], ['wfr_explicit_handoff']]);
  });
  it('reads complete messages with inherited v1 delta headers before any cache or later status event', async () => {
    const h = harness(), conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const delta = (value: unknown) => `event: delta\ndata: ${JSON.stringify(value)}\n\n`;
    await h.feedSse(['event: delta_encoding\ndata: "v1"\n\n',
      delta({ p: '', o: 'add', c: 0, v: { conversation_id, message: { metadata: {} } } }),
      delta({ c: 1, v: { conversation_id, message: { metadata: { request_id: 'wfr_early_shell' }, content: { parts: ['NEVER_PROJECT_CONTENT'] } } } }),
      delta({ v: { conversation_id, message: { metadata: { request_id: 'wfr_next_shell' } } } })]);
    expect(h.posts.map(row => row.requestIds)).toEqual([['wfr_early_shell'], ['wfr_next_shell']]);
    expect(JSON.stringify(h.posts)).not.toContain('NEVER_PROJECT_CONTENT');
  });
  it('never treats an inherited nested delta as a root or stitches partial identity fields', async () => {
    const h = harness(), conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const delta = (value: unknown) => `event: delta\ndata: ${JSON.stringify(value)}\n\n`;
    const value = { conversation_id, message: { metadata: { request_id: 'wfr_not_root' } } };
    await h.feedSse(['event: delta_encoding\ndata: "v1"\n\n',
      delta({ p: '/message/content', o: 'add', v: {} }), delta({ v: value }),
      delta({ p: '', o: 'add', v: { conversation_id } }),
      delta({ p: '/message/metadata/request_id', o: 'add', v: 'wfr_partial' })]);
    expect(h.posts).toEqual([]);
    await h.feedSse(['event: delta_encoding\ndata: "future"\n\n', delta({ p: '', o: 'add', v: value })]);
    expect(h.posts).toEqual([]);
    await h.feedSse([delta({ v: value })]); // A different HTTP response owns no prior headers.
    expect(h.posts).toEqual([]);
  });
  it('decodes linked socket stream items separately for each native turn and rejects missing predecessors', () => {
    const h = harness(), socket = h.socket(), conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const send = (turn_id: string, stream_item_id: string, parent_stream_item_id: string | null, encoded_item: string) => socket.receive([
      { type: 'message', payload: { type: 'conversation-turn-stream', payload: {
        type: 'stream-item', conversation_id, turn_id, stream_item_id, parent_stream_item_id, encoded_item
      } } }
    ]);
    const delta = (value: unknown) => `event: delta\ndata: ${JSON.stringify(value)}\n\n`;
    const value = (request_id: string) => ({ conversation_id, message: { metadata: { request_id } } });
    send('turn-a', 'a0', null, 'event: delta_encoding\ndata: "v1"\n\n');
    send('turn-a', 'a1', 'a0', delta({ v: value('wfr_socket_early') }));
    send('turn-a', 'a1', 'a0', delta({ v: value('wfr_duplicate') }));
    send('turn-b', 'b1', null, delta({ v: value('wfr_foreign_turn') }));
    send('turn-a', 'a3', 'missing', delta({ v: value('wfr_missing_parent') }));
    expect(h.posts.map(row => row.requestIds)).toEqual([['wfr_socket_early']]);
  });
  it('joins a UUID request from a complete root-add event, including socket delivery, without copying content', async () => {
    const h = harness(), conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', request_id = '11111111-2222-4333-8444-555555555555';
    const frame = `data: ${JSON.stringify({ p: '', o: 'add', v: { conversation_id, message: { metadata: { request_id }, content: { parts: ['PRIVATE_TEST_TEXT'] } } } })}\n\n`;
    await h.feedSse([frame.slice(0, 73), frame.slice(73)]);
    expect(h.posts).toEqual([{ type: 'cos-request-origin', conversationId: conversation_id, requestIds: [request_id], observedAt: expect.any(Number) }]);
    h.socket().receive([{ type: 'message', payload: { type: 'conversation-turn-stream', payload: {
      type: 'stream-item', conversation_id, encoded_item: frame.replace(request_id, '66666666-2222-4333-8444-555555555555')
    } } }]);
    expect(h.posts[1]?.requestIds).toEqual(['66666666-2222-4333-8444-555555555555']);
    expect(JSON.stringify(h.posts)).not.toContain('PRIVATE_TEST_TEXT');
  });
  it('does not join partial root patches or quoted UUID request metadata', async () => {
    const h = harness(), conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', request_id = '11111111-2222-4333-8444-555555555555';
    for (const event of [
      { p: '/message', o: 'add', v: { conversation_id, metadata: { request_id } } },
      { p: '', o: 'replace', v: { conversation_id, metadata: { request_id } } },
      { p: '', o: 'add', v: { conversation_id, message: { content: { metadata: { request_id } } } } },
      { p: '', o: 'add', v: { conversation_id } },
      { p: '/metadata', o: 'add', v: { request_id } }
    ]) await h.feedSse([`data: ${JSON.stringify(event)}\n\n`]);
    expect(h.posts).toEqual([]);
  });
  // #1752: the calls of a turn can carry a request id the page never reported as the turn's own.
  // Where the stream did name it is reported for the app's log, by path only, never trusted.
  it('traces request ids in fields it does not trust, by path and without content', async () => {
    const h = harness(), conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', request_id = '11111111-2222-4333-8444-555555555555';
    const trusted = '22222222-2222-4333-8444-555555555555';
    await h.feedSse([`data: ${JSON.stringify({ p: '', o: 'add', v: { conversation_id, message: { metadata: { request_id: trusted } } } })}\n\n` +
      `data: ${JSON.stringify({ p: '/message', o: 'add', v: { conversation_id, metadata: { request_id, note: 'PRIVATE_TEST_TEXT' } } })}\n\n` +
      `data: ${JSON.stringify({ p: '/message', o: 'add', v: { conversation_id, metadata: { request_id } } })}\n\n`]);
    expect(h.posts.map(post => post.requestIds)).toEqual([[trusted]]);
    expect(h.traces).toEqual([{ type: 'cos-request-trace', conversationId: conversation_id,
      traces: [{ requestId: request_id, path: '/message:v.metadata.request_id' }] }]);
    expect(JSON.stringify(h.traces)).not.toContain('PRIVATE_TEST_TEXT');
    // An event naming no chat in a response that named none either is not traced.
    await h.feedSse([`data: ${JSON.stringify({ p: '/metadata', o: 'add', v: { request_id: '33333333-2222-4333-8444-555555555555' } })}\n\n`]);
    expect(JSON.stringify(h.traces)).not.toContain('33333333-2222');
  });
  it('observes the Pro socket handoff with exact inner/outer conversation proof and shares HTTP deduplication', async () => {
    const h = harness(), socket = h.socket();
    expect(socket).toBeInstanceOf(h.nativeSocket);
    const conversation_id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const frame = `data: ${JSON.stringify({ conversation_id, message: { metadata: { request_id: 'wfr_socket' } } })}\n\n`;
    const envelope = [{ type: 'message', payload: { type: 'conversation-turn-stream', payload: {
      type: 'stream-item', conversation_id, encoded_item: frame
    } } }];
    socket.receive(envelope); socket.receive(envelope);
    expect(h.posts).toHaveLength(1);
    await h.feedSse([frame]);
    expect(h.posts).toHaveLength(1);
    h.request(); expect(h.posts).toHaveLength(2);
  });
  it('rejects foreign sockets, contradictory envelopes and request IDs hidden in model text', () => {
    const h = harness(), socket = h.socket();
    const conversation_id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const envelope = (value: unknown, owner = conversation_id) => [{ type: 'message', payload: {
      type: 'conversation-turn-stream', payload: { type: 'stream-item', conversation_id: owner,
        encoded_item: `data: ${JSON.stringify(value)}\n\n` }
    } }];
    const value = { conversation_id, message: { metadata: { request_id: 'wfr_exact' } } };
    h.socket('wss://chatgpt.com.evil.test/ws').receive(envelope(value));
    socket.receive(envelope(value, '11111111-2222-3333-4444-555555555555'));
    socket.receive(envelope({ conversation_id, message: { content: JSON.stringify(value) } }));
    socket.receive(envelope(value).concat(Array(33).fill({})));
    expect(h.posts).toHaveLength(0);
  });
  // #1752 follow-up: a report with the trace in place still found nothing, so the trace looks further.
  it('traces ids inside arrays and longer strings, in other backend streams and in every socket message', async () => {
    const h = harness(), conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const id = (n: number) => `${String(n).padStart(8, '0')}-2222-4333-8444-555555555555`;
    await h.feedSse([`data: ${JSON.stringify({ p: '', o: 'add', v: { conversation_id, message: { metadata: { request_ids: [id(1)], note: `ran under ${id(2)} PRIVATE_TEST_TEXT` } } } })}\n\n`]);
    await h.feedSse([`data: ${JSON.stringify({ conversation_id, step: { run: id(3) } })}\n\n`], { method: 'GET' }, `https://chatgpt.com/backend-api/conversation/${conversation_id}/stream_status`);
    h.socket().receive([{ type: 'message', payload: { type: 'tool-call-update', payload: { conversation_id, request_id: id(4) } } }]);
    await vi.waitFor(() => expect(h.traces.flatMap(post => post.traces.map((entry: any) => entry.requestId))).toEqual(expect.arrayContaining([id(1), id(2), id(3), id(4)])), { timeout: 5_000 });
    const at = (n: number) => h.traces.flatMap(post => post.traces).find((entry: any) => entry.requestId === id(n))!.path;
    expect(at(1)).toBe('/:v.message.metadata.request_ids[0]');
    expect(at(2)).toBe('/:text');
    expect(at(3)).toBe('/backend-api/conversation/*/stream_status>text');
    expect(at(4)).toBe('socket>[0].payload.payload.request_id');
    expect(h.traces.every(post => post.conversationId === conversation_id)).toBe(true);
    expect(JSON.stringify(h.traces)).not.toContain('PRIVATE_TEST_TEXT');
  });

  // CodeRabbit on #1913: the trace's limits, reach and clean-up.
  describe('request-id traces (CodeRabbit on #1913)', () => {
    const conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const id = (n: number) => `${String(n).padStart(8, '0')}-2222-4333-8444-555555555555`;
    const traced = (h: ReturnType<typeof harness>) => h.traces.flatMap(post => post.traces) as Array<{ requestId: string; path: string }>;
    it('names an array by its path only under an id-named key, and any other array string as text', async () => {
      const h = harness();
      await h.feedSse([`data: ${JSON.stringify({ p: '', o: 'add', v: { conversation_id, message: { metadata: { request_ids: [id(1)], Private_Title: [id(2)] } } } })}\n\n`]);
      const at = (n: number) => traced(h).find(entry => entry.requestId === id(n))?.path;
      expect(at(1)).toBe('/:v.message.metadata.request_ids[0]');
      expect(at(2)).toBe('/:text');
    });
    it('takes only whole ids from text, never the start of a longer token', async () => {
      const h = harness();
      const text = `wfr_${'a'.repeat(120)} ${id(3)}abc x${id(4)} ${id(5)}`;
      await h.feedSse([`data: ${JSON.stringify({ p: '', o: 'add', v: { conversation_id, message: { content: text } } })}\n\n`]);
      expect(traced(h).map(entry => entry.requestId)).toEqual([id(5)]);
    });
    it('reports up to sixteen new ids of one message', async () => {
      const h = harness();
      const ids = Array.from({ length: 16 }, (_, n) => id(n + 10));
      await h.feedSse([`data: ${JSON.stringify({ p: '', o: 'add', v: { conversation_id, message: { content: ids.join(' ') } } })}\n\n`]);
      expect(traced(h).map(entry => entry.requestId)).toEqual(ids);
    });
    it.each(['hide', 'dispose'])('stops reading another route\'s stream on %s', async how => {
      const h = harness();
      const stream = await h.openSse(`https://chatgpt.com/backend-api/conversation/${conversation_id}/stream_status`, 'GET');
      expect(stream.clones).toBe(1);
      if (how === 'hide') h.hide(); else h.observer().dispose();
      await vi.waitFor(() => expect(stream.cancelled).toBe(true), { timeout: 5_000 });
    });
    it('names another route only with characters the app accepts', async () => {
      const h = harness();
      await h.feedSse([`data: ${JSON.stringify({ conversation_id, run: id(6) })}\n\n`], { method: 'GET' }, 'https://chatgpt.com/backend-api/foo/a%2Fb~c');
      await vi.waitFor(() => expect(traced(h).map(entry => entry.requestId)).toEqual([id(6)]), { timeout: 5_000 });
      const path = traced(h)[0]!.path;
      expect(path).toBe('/backend-api/foo/a_2Fb_c>text');
      expect(path).toMatch(/^[A-Za-z0-9_./:>*[\]-]{1,200}$/);
    });
    it('keeps tracing a long-lived socket past its first 64 ids', () => {
      const h = harness(), socket = h.socket();
      for (let n = 1; n <= 300; n++) socket.receive([{ type: 'message', payload: { conversation_id, request_id: id(1000 + n) } }]);
      expect(traced(h)).toHaveLength(300);
    });
  });

  // CodeRabbit on #1908: a response that reached its 16 published origins still traces later frames.
  it('keeps tracing after a response published its sixteen origins', async () => {
    const h = harness(), conversation_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const id = (n: number) => `${String(n).padStart(8, '0')}-2222-4333-8444-555555555555`;
    const frames = Array.from({ length: 16 }, (_, n) => `data: ${JSON.stringify({ p: '', o: 'add', v: { conversation_id, message: { metadata: { request_id: id(n + 1) } } } })}\n\n`);
    frames.push(`data: ${JSON.stringify({ p: '/message', o: 'add', v: { conversation_id, metadata: { request_id: id(99) } } })}\n\n`);
    await h.feedSse([frames.join('')]);
    expect(h.posts.flatMap(post => post.requestIds)).toHaveLength(16);
    expect(h.traces.flatMap(trace => trace.traces.map((entry: any) => entry.requestId))).toEqual([id(99)]);
  });
  it('listens beyond five minutes, deduplicates and replays bounded ID evidence, then cancels at fifteen minutes', async () => {
    const h = harness();
    const stream = await h.openSse();
    h.advance(6 * 60_000);
    expect(stream.cancelled).toBe(false);
    const event = { conversation_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', metadata: { request_id: 'wfr_late' } };
    stream.push(event);
    await Promise.resolve(); await Promise.resolve();
    expect(h.posts).toHaveLength(1);
    stream.push(event);
    await Promise.resolve(); await Promise.resolve();
    expect(h.posts).toHaveLength(1);
    h.request();
    expect(h.posts).toHaveLength(2);
    expect(h.posts[1]).toEqual(h.posts[0]);
    h.advance(9 * 60_000);
    expect(stream.cancelled).toBe(true);
    h.hide(); h.request();
    expect(h.posts).toHaveLength(2);
  });
  it('bounds concurrent response clones, reads the newest by letting go of the oldest, and releases them on page exit', async () => {
    // #1752: two earlier responses that stay open (a background page keeps them) must not
    // blind the reader to the current turn's request; the newest response is the live one.
    const h = harness();
    const a = await h.openSse(), b = await h.openSse(), c = await h.openSse();
    expect([a.clones, b.clones, c.clones]).toEqual([1, 1, 1]);
    expect([a.cancelled, b.cancelled, c.cancelled]).toEqual([true, false, false]);
    const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    c.push({ type: 'input_message', conversation_id: conversationId, input_message: { metadata: { request_id: 'wfr_newest_turn' } } });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.posts).toContainEqual({ type: 'cos-request-origin', conversationId, requestIds: ['wfr_newest_turn'], observedAt: expect.any(Number) });
    h.hide();
    expect(b.cancelled && c.cancelled).toBe(true);
  });
  it('retains supported model counts without requiring a reset timestamp', async () => {
    const h = harness();
    await h.feed({ model_limits: [{ model_slug: 'model-a', remaining: 3 }, { model_slug: 'model-b', remaining: 0, resets_after: 'invalid' }, { model_slug: 'unknown' }] });
    expect(h.posts[0]?.rows).toEqual([
      expect.objectContaining({ model: 'model-a', remaining: 3, resetAt: null }),
      expect.objectContaining({ model: 'model-b', remaining: 0, resetAt: null })
    ]);
  });
  it('rejects an older response completing after a newer recognized snapshot, even within one millisecond', async () => {
    const h = harness();
    const release = h.holdNextBody();
    const old = h.feed({ limits_progress: [{ model_slug: 'old-model', remaining: 3 }] });
    await h.feed({ limits_progress: [] });
    release(); await old;
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.rows).toEqual([]);
    h.request();
    expect(h.posts[1]?.rows).toEqual([]);
  });
  it('preserves invocation time and does not let unrelated newer responses suppress quota evidence', async () => {
    const h = harness();
    const release = h.holdNextBody();
    const old = h.feed({ limits_progress: [{ model_slug: 'model-a', remaining: 3 }] });
    h.advance(2000);
    await h.feed({ models: [] }, 'https://chatgpt.com/backend-api/models');
    release(); await old;
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.observedAt).toBe(Date.parse('2026-09-05T12:00:00Z'));
  });
  // wham/usage is the endpoint behind ChatGPT's usage panel and Codex's /status. Its windows keep
  // the `codex` scope as a stored name only; the labels shown to people are neutral (2026-12-16).
  it('projects Codex percentage windows as Codex, without copying credentials or inventing a model balance', async () => {
    const h = harness();
    await h.feed({ access_token: 'secret', email: 'private@example.test', rate_limit: { primary_window: { used_percent: 25, reset_at: 1900000000, limit_window_seconds: 18000 } },
      additional_rate_limits: [{ limit_name: 'GPT-5.3-Codex-Spark', rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 604800 } } }] });
    expect(h.posts).toEqual([{ type: 'cos-usage', observedAt: expect.any(Number), rows: [
      { model: 'Codex', scope: 'codex', remaining: null, remainingPercent: 75, resetAt: 1900000000000, windowSeconds: 18000 },
      { model: 'GPT-5.3-Codex-Spark', scope: 'codex', remaining: null, remainingPercent: 90, resetAt: null, windowSeconds: 604800 }] }]);
    expect(JSON.stringify(h.posts)).not.toMatch(/secret|private|Authorization/);
  });

  it('keeps model and feature evidence separate', async () => {
    const h = harness();
    await h.feed({ conversation_detail_metadata: { limits_progress: [{ feature_name: 'deep-research', remaining: 5 }, { model_slug: 'gpt-example', remaining: 2 }], model_limits: [{ model_slug: 'gpt-exhausted', resets_after: '2030-01-01T00:00:00Z' }] } }, 'https://chatgpt.com/backend-api/conversation/init');
    expect(h.posts[0]?.rows).toEqual([
      expect.objectContaining({ model: 'gpt-exhausted', scope: 'model', remaining: null }),
      expect.objectContaining({ model: 'deep-research', scope: 'feature', remaining: 5 }),
      expect.objectContaining({ model: 'gpt-example', scope: 'model', remaining: 2 })
    ]);
  });

  describe('a chat deleted in ChatGPT', () => {
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const deleted = (conversation?: string) => ({ detail: { message: 'A conversa foi excluída. Inicie um novo chat.', code: 'conversation_deleted',
      can_retry: false, ...(conversation ? { conversation_id: conversation } : {}) } });
    const at = Date.parse('2026-09-05T12:00:00Z');

    it('reports the history answer with only the code and the exact id, and replays it', async () => {
      const h = harness();
      await h.feed(deleted(id), `https://chatgpt.com/backend-api/conversation/${id}`, {}, { status: 404 });
      expect(h.posts).toEqual([{ type: 'cos-conversation-deleted', conversationId: id, observedAt: at }]);
      expect(JSON.stringify(h.posts)).not.toContain('excluída');
      h.request();
      expect(h.posts).toEqual([h.posts[0], h.posts[0]]);
    });

    it('reports a send into it by the conversation its own request names', async () => {
      const h = harness();
      await h.feed(deleted(), 'https://chatgpt.com/backend-api/f/conversation',
        { method: 'POST', body: JSON.stringify({ conversation_id: id, messages: [] }) }, { status: 404 },
        'https://chatgpt.com/backend-api/f/conversation');
      expect(h.posts.filter(post => post.type === 'cos-conversation-deleted'))
        .toEqual([{ type: 'cos-conversation-deleted', conversationId: id, observedAt: at }]);
    });

    it('stays silent for any other 404, code, route, origin or a history answer naming another chat', async () => {
      const h = harness();
      await h.feed({ detail: { code: 'conversation_not_found' } }, `https://chatgpt.com/backend-api/conversation/${id}`, {}, { status: 404 });
      await h.feed(deleted(id), `https://chatgpt.com/backend-api/conversation/${id}`, {}, { status: 403 });
      await h.feed(deleted(id), `https://chatgpt.com/backend-api/conversation/${id}`, { method: 'POST' }, { status: 404 });
      await h.feed(deleted(id), `https://example.test/backend-api/conversation/${id}`, {}, { status: 404 });
      await h.feed(deleted('bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee'), `https://chatgpt.com/backend-api/conversation/${id}`, {}, { status: 404 });
      // A send whose request names no conversation (a new chat) has nothing to report.
      await h.feed(deleted(), 'https://chatgpt.com/backend-api/f/conversation', { method: 'POST', body: JSON.stringify({ messages: [] }) },
        { status: 404 }, 'https://chatgpt.com/backend-api/f/conversation');
      await h.feed({ detail: { code: 'conversation_deleted', padding: 'x'.repeat(17 * 1024) } },
        `https://chatgpt.com/backend-api/conversation/${id}`, {}, { status: 404 });
      expect(h.posts.filter(post => post.type === 'cos-conversation-deleted')).toEqual([]);
    });
  });

  it('projects a conversation-history 429 with Retry-After and replays only the bounded deadline', async () => {
    const h = harness();
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await h.feed({ private: 'NEVER_PROJECT_THIS_BODY' },
      `https://chatgpt.com/backend-api/conversations/${id}?num_turns=10`, {},
      { status: 429, headers: { 'Retry-After': '24' } });
    expect(h.posts).toEqual([{
      type: 'cos-history-rate-limit', conversationId: id,
      observedAt: Date.parse('2026-09-05T12:00:00Z'),
      retryAt: Date.parse('2026-09-05T12:00:24Z')
    }]);
    expect(JSON.stringify(h.posts)).not.toContain('NEVER_PROJECT_THIS_BODY');
    h.request();
    expect(h.posts).toHaveLength(2);
    expect(h.posts[1]).toEqual(h.posts[0]);
    h.advance(24_001);
    h.request();
    expect(h.posts).toHaveLength(2);
  });

  it('covers the observed singular history endpoint even when the 429 has no Retry-After header', async () => {
    const h = harness();
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await h.feed({ detail: 'Too many requests', private: 'NEVER_PROJECT_BODY' },
      `https://chatgpt.com/backend-api/conversation/${id}?num_turns=10`, {}, { status: 429 });
    expect(h.posts).toEqual([{
      type: 'cos-history-rate-limit', conversationId: id,
      observedAt: Date.parse('2026-09-05T12:00:00Z'),
      retryAt: Date.parse('2026-09-05T12:01:00Z')
    }]);
    expect(JSON.stringify(h.posts)).not.toContain('NEVER_PROJECT_BODY');
    h.request();
    expect(h.posts).toHaveLength(2);
    expect(h.posts[1]).toEqual(h.posts[0]);
    h.advance(60_001);
    h.request();
    expect(h.posts).toHaveLength(2);
  });

  it('uses the history-specific Retry-After header fallback and bounds unusable header values', async () => {
    const h = harness();
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await h.feed({}, `https://chatgpt.com/backend-api/conversations/${id}`, {},
      { status: 429, headers: { 'Retry-After': 'invalid', 'X-OAI-History-Initial-Retry-After': '31' } });
    expect(h.posts.at(-1)?.retryAt).toBe(Date.parse('2026-09-05T12:00:31Z'));
    const count = h.posts.length;
    await h.feed({}, 'https://chatgpt.com/backend-api/conversations', {}, { status: 429, headers: { 'Retry-After': '30' } });
    await h.feed({}, `https://chatgpt.com/backend-api/conversations/${id}`, {}, { status: 429, headers: { 'Retry-After': '999999' } });
    expect(h.posts.at(-1)?.retryAt).toBe(Date.parse('2026-09-05T12:01:00Z'));
    await h.feed({}, `https://example.test/backend-api/conversations/${id}`, {}, { status: 429, headers: { 'Retry-After': '30' } });
    expect(h.posts).toHaveLength(count + 1);
  });

  it('accepts HTTP-date Retry-After and ignores non-GET history responses', async () => {
    const h = harness();
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const retryAt = Date.parse('2026-09-05T12:00:45Z');
    await h.feed({}, `https://chatgpt.com/backend-api/conversations/${id}`, {},
      { status: 429, headers: { 'Retry-After': new Date(retryAt).toUTCString() } });
    expect(h.posts.at(-1)).toMatchObject({ type: 'cos-history-rate-limit', conversationId: id, retryAt });
    const count = h.posts.length;
    await h.feed({}, `https://chatgpt.com/backend-api/conversations/${id}`, { method: 'POST' },
      { status: 429, headers: { 'Retry-After': '30' } });
    expect(h.posts).toHaveLength(count);
  });

  it('ignores foreign and unrelated responses, invalid counts and oversized payloads', async () => {
    const h = harness();
    const valid = { rate_limit: { primary_window: { used_percent: 20 } } };
    await h.feed(valid, 'https://example.test/backend-api/wham/usage');
    await h.feed(valid, 'https://chatgpt.com/backend-api/conversations');
    await h.feed({ limits_progress: [{ model_slug: 'gpt-example', remaining: -2 }, { model_slug: 'gpt-other', remaining: '3' }], rate_limit: { primary_window: { used_percent: 101 } } });
    await h.feed({ ...valid, padding: 'x'.repeat(513 * 1024) });
    expect(h.posts).toEqual([{ type: 'cos-usage', observedAt: expect.any(Number), rows: [] }]);
  });

  it('does not emit zero reset timestamps or durations rejected by the app schema', async () => {
    const h = harness();
    await h.feed({ rate_limit: { primary_window: { used_percent: 20, reset_at: 0, limit_window_seconds: 0 } } });
    expect(h.posts[0]?.rows[0]).toMatchObject({ remainingPercent: 80, resetAt: null, windowSeconds: null });
  });

  it('only replays to an exact same-page request', async () => {
    const h = harness();
    await h.feed({ rate_limit: { primary_window: { used_percent: 20 } } });
    h.request({}, 'https://chatgpt.com');
    h.request(undefined, 'https://example.test');
    expect(h.posts).toHaveLength(1);
    h.advance(600000);
    h.request();
    expect(h.posts).toHaveLength(2);
    expect(h.posts[1]?.observedAt).toBe(h.posts[0]?.observedAt);
  });

  it('emits an empty recognized quota snapshot but abstains on unrelated model metadata', async () => {
    const h = harness();
    await h.feed({ models: [{ slug: 'gpt-example', title: 'Example', max_tokens: 100000 }] }, 'https://chatgpt.com/backend-api/models');
    expect(h.posts).toEqual([]);
    await h.feed({ conversation_detail_metadata: { model_limits: [], limits_progress: [] } }, 'https://chatgpt.com/backend-api/conversation/prepare');
    expect(h.posts).toEqual([{ type: 'cos-usage', observedAt: expect.any(Number), rows: [] }]);
  });

  it('bounds the complete projection and rejects labels that could carry private or executable text', async () => {
    const h = harness();
    await h.feed({ limits_progress: [{ model_slug: 'private@example.test', remaining: 3 }, { feature_name: '<script>secret</script>', remaining: 5 }] });
    expect(h.posts[0]?.rows).toEqual([]);
    await h.feed({
      model_limits: Array.from({ length: 45 }, (_, i) => ({ model_slug: `model-${i}`, resets_after: '2030-01-01T00:00:00Z' })),
      limits_progress: Array.from({ length: 45 }, (_, i) => ({ feature_name: `feature-${i}`, remaining: 3 })),
      rate_limit: { primary_window: { used_percent: 20 } }
    });
    expect(h.posts[1]?.rows).toHaveLength(80);
    expect(JSON.stringify(h.posts)).not.toMatch(/private@example|<script>/);
  });

  it('publishes an exact conversation/request pair from a chunked live response before React renders it', async () => {
    const h = harness();
    const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await h.feedSse([
      `data: {"conversation_id":"${conversationId}","message":{"metadata":{"request_`,
      'id":"wfr_early_exact"},"content":{"parts":["private prompt and tool args"]}}}\n\n',
      `data: {"conversation_id":"${conversationId}","message":{"metadata":{"request_id":"wfr_early_exact"}}}\n\n`,
      `data: {"conversation_id":"${conversationId}","message":{"metadata":{"request_id":"wfr_second"}}}\n\n`
    ]);

    expect(h.posts).toEqual([
      { type: 'cos-request-origin', conversationId, requestIds: ['wfr_early_exact'], observedAt: expect.any(Number) },
      { type: 'cos-request-origin', conversationId, requestIds: ['wfr_second'], observedAt: expect.any(Number) }
    ]);
    expect(JSON.stringify(h.posts)).not.toContain('private prompt');
    expect(JSON.stringify(h.posts)).not.toContain('tool args');
  });

  it('reattaches after the page runtime replaces fetch during startup', async () => {
    const h = harness();
    const replacement = h.replaceFetch();
    expect(h.currentFetch()).toBe(replacement);
    h.ready();
    expect(h.currentFetch()).not.toBe(replacement);
    const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

    await h.feedSse([`data: {"conversation_id":"${conversationId}","metadata":{"request_id":"wfr_after_runtime_wrap"}}\n\n`]);

    expect(h.posts).toEqual([
      { type: 'cos-request-origin', conversationId, requestIds: ['wfr_after_runtime_wrap'], observedAt: expect.any(Number) }
    ]);
  });

  it('preserves a page wrapper that delegates to the earlier observer without recursion or duplicate inspection', async () => {
    const h = harness();
    h.replaceFetch(true);
    h.ready();
    const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await h.feedSse([`data: {"conversation_id":"${conversationId}","metadata":{"request_id":"wfr_nested_wrapper"}}\n\n`]);
    expect(h.posts).toEqual([
      { type: 'cos-request-origin', conversationId, requestIds: ['wfr_nested_wrapper'], observedAt: expect.any(Number) }
    ]);
  });

  it('supports the f/conversation endpoint and bounds request ids to sixteen per stream', async () => {
    const h = harness();
    const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await h.feedSse(Array.from({ length: 20 }, (_, i) =>
      'data: ' + JSON.stringify({ conversation_id: conversationId, message: { metadata: { request_id: 'wfr_limit_' + i } } }) + '\r\n\r\n'
    ), { method: 'POST' }, 'https://chatgpt.com/backend-api/f/conversation');
    expect(h.posts).toHaveLength(16);
  });

  it('does not turn quoted text, tool arguments or cross-event identifiers into ownership', async () => {
    const h = harness();
    const a = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    for (const event of [
      { conversation_id: a, tool_arguments: { request_id: 'wfr_argument' } },
      { conversation_id: a, message: { content: { parts: ['{"request_id":"wfr_quoted"}'] } } },
      { conversation_id: a },
      { metadata: { request_id: 'wfr_separate_event' } }
    ]) await h.feedSse(['data: ' + JSON.stringify(event) + '\n\n']);
    await h.feedSse(['data: ' + JSON.stringify({ conversation_id: a, metadata: { request_id: 'wfr_foreign' } }) + '\n\n'],
      { method: 'POST' }, 'https://example.com/backend-api/conversation');
    expect(h.posts).toEqual([]);
  });

  it('ignores non-POST, foreign, malformed and contradictory stream identity', async () => {
    const h = harness();
    const a = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const b = '11111111-2222-4333-8444-555555555555';
    await h.feedSse([`data: {"conversation_id":"${a}","request_id":"wfr_get"}\n\n`], { method: 'GET' });
    await h.feedSse([`data: {"conversation_id":"${a}","request_id":"not-a-workflow"}\n\n`]);
    await h.feedSse([`data: {"conversation_id":"${a}","nested":{"conversation_id":"${b}"},"request_id":"wfr_conflict"}\n\n`]);
    expect(h.posts).toEqual([]);
  });
});

describe('replacing the MAIN-world observer after an extension update', () => {
  // 2026-09-26: open tabs kept running the old request-id reader after an update, because the
  // same protocol version returned early. Only an explicit request from the service worker
  // replaces it, and the retained origins reach the page before the old reader forgets them.
  it('keeps the running observer on an ordinary re-execution', () => {
    const h = harness(), first = h.observer();
    h.evaluate();
    expect(h.observer()).toBe(first);
  });

  it('replaces it when asked, handing over retained request origins first', async () => {
    const h = harness();
    h.ready();
    await h.feedSse([`data: ${JSON.stringify({ conversation_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      message: { metadata: { request_id: 'wfr_handover_1' } } })}\n\n`]);
    const first = h.observer();
    h.posts.length = 0;
    h.askReplace();
    h.evaluate();
    expect(h.observer()).not.toBe(first);
    expect(h.posts).toContainEqual(expect.objectContaining({ type: 'cos-request-origin', requestIds: ['wfr_handover_1'] }));
    // The flag is consumed: the next ordinary re-execution keeps the new observer.
    const second = h.observer();
    h.evaluate();
    expect(h.observer()).toBe(second);
  });
});

describe('Core app identity for mentions (#861)', () => {
  const hint = (system_hint: string, name: string) => ({ system_hint, name, description: 'x', is_plugin: true });
  const url = 'https://chatgpt.com/backend-api/system_hints?mode=composer';
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
  it('exposes exact Core and Plugins identities, not Desktop or a lookalike, in one provider hint list', async () => {
    const h = harness();
    await h.feed({ system_hints: [
      hint('plugin:asdk_app_core1111', 'Chat On Steroids Core'),
      hint('plugin:asdk_app_plugins2222', 'Chat On Steroids Plugins (Windows)'),
      hint('plugin:asdk_app_desktop3333', 'Chat On Steroids Desktop'),
      hint('plugin:asdk_app_lookalike44', 'Chat On Steroids Plugins Backup')
    ] }, url);
    await settle();
    expect(h.posts.filter(row => row.type === 'cos-core-mention').at(-1)?.candidates).toEqual([
      { name: 'Chat On Steroids Core', path: 'app://asdk_app_core1111' },
      { name: 'Chat On Steroids Plugins (Windows)', path: 'app://asdk_app_plugins2222' }
    ]);
  });
  it('never accepts an ambiguous Plugins name and revokes it on a complete plugins list', async () => {
    const h = harness();
    const pluginsUrl = 'https://chatgpt.com/backend-api/system_hints?mode=plugins';
    await h.feed({ system_hints: [
      hint('plugin:asdk_app_plugins1111', 'Chat On Steroids Plugins'),
      hint('connector:asdk_app_plugins2222', 'Chat On Steroids Plugins')
    ] }, pluginsUrl);
    await settle();
    expect(h.posts.filter(row => row.type === 'cos-core-mention').at(-1)?.candidates).toEqual([
      { name: 'Chat On Steroids Plugins', path: null }
    ]);
    await h.feed({ system_hints: [hint('plugin:asdk_app_core1234', 'Chat On Steroids Core')] }, pluginsUrl);
    await settle();
    expect(h.posts.filter(row => row.type === 'cos-core-mention').at(-1)?.candidates).toEqual([
      { name: 'Chat On Steroids Core', path: 'app://asdk_app_core1234' }
    ]);
  });
  it('reports the one Core app from the page\'s own system hints and repeats it on request', async () => {
    const h = harness();
    await h.feed({ system_hints: [hint('plugin:asdk_app_6aa5b6651c3c81919f03cb5dc38bf019', 'Chat On Steroids Core'),
      hint('connector:asdk_app_6aa5b6651c3c81919f03cb5dc38bf019', 'Chat On Steroids Core'),
      hint('plugin:asdk_app_6aa5b67a02148191b8053d85e5731dd3', 'Chat On Steroids Desktop'), hint('agent', 'Agent')] }, url);
    await settle();
    const expected = { type: 'cos-core-mention', path: 'app://asdk_app_6aa5b6651c3c81919f03cb5dc38bf019', name: 'Chat On Steroids Core',
      candidates: [{ name: 'Chat On Steroids Core', path: 'app://asdk_app_6aa5b6651c3c81919f03cb5dc38bf019' }], pluginList: false };
    expect(h.posts.filter(row => row.type === 'cos-core-mention')).toEqual([expected]);
    h.request();
    expect(h.posts.filter(row => row.type === 'cos-core-mention')).toEqual([expected, expected]);
  });
  it('reports no mention for two different Core apps', async () => {
    const h = harness();
    await h.feed({ system_hints: [hint('plugin:asdk_app_aaaa1111', 'Chat On Steroids Core'), hint('plugin:asdk_app_bbbb2222', 'Chat On Steroids Core')] }, url);
    await settle();
    expect(h.posts.filter(row => row.type === 'cos-core-mention')).toEqual([{ type: 'cos-core-mention', path: null, name: null,
      candidates: [{ name: 'Chat On Steroids Core', path: null }], pluginList: false }]);
  });
  it('keeps the Core app when another hint list without it answers later', async () => {
    // Measured live: the page asks for basic, custom_agents and plugins lists in parallel, and only
    // the plugins list names Core. A later basic answer reset the mention, so the first prompt the
    // app sent went out without it.
    const h = harness();
    await h.feed({ system_hints: [hint('plugin:asdk_app_6aa5b6651c3c81919f03cb5dc38bf019', 'Chat On Steroids Core')] }, 'https://chatgpt.com/backend-api/system_hints?exclude_logo=true&mode=plugins');
    await settle();
    await h.feed({ system_hints: [hint('agent', 'Agent'), hint('plugin:asdk_app_6aa5b67a02148191b8053d85e5731dd3', 'Chat On Steroids Desktop')] }, 'https://chatgpt.com/backend-api/system_hints?exclude_logo=true&mode=basic');
    await settle();
    const expected = { type: 'cos-core-mention', path: 'app://asdk_app_6aa5b6651c3c81919f03cb5dc38bf019', name: 'Chat On Steroids Core',
      candidates: [{ name: 'Chat On Steroids Core', path: 'app://asdk_app_6aa5b6651c3c81919f03cb5dc38bf019' }], pluginList: true };
    expect(h.posts.filter(row => row.type === 'cos-core-mention')).toEqual([expected]);
    h.request();
    expect(h.posts.filter(row => row.type === 'cos-core-mention').at(-1)).toEqual(expected);
  });
  it('reports every computer\'s Core by name, so this install can pick its own', async () => {
    // One ChatGPT account on two computers: the page lists both Cores, and this world cannot know
    // which is this install's. The content script picks by the name the app reports.
    const h = harness();
    await h.feed({ system_hints: [hint('plugin:asdk_app_mac1111', 'Chat On Steroids Core'),
      hint('plugin:asdk_app_win2222', 'Chat On Steroids Core (Windows)'),
      hint('plugin:asdk_app_back3333', 'Chat On Steroids Core Backup'),
      hint('plugin:asdk_app_bad4444', 'Chat On Steroids Core (Win/VM)')] }, url);
    await settle();
    expect(h.posts.filter(row => row.type === 'cos-core-mention')).toEqual([{ type: 'cos-core-mention',
      path: 'app://asdk_app_mac1111', name: 'Chat On Steroids Core',
      candidates: [{ name: 'Chat On Steroids Core', path: 'app://asdk_app_mac1111' },
        { name: 'Chat On Steroids Core (Windows)', path: 'app://asdk_app_win2222' }], pluginList: false }]);
  });
  it('reports the plugins list even without any Core, and only that list', async () => {
    // Core deleted in ChatGPT: the plugins list (mode=plugins) answers without it, which takes the
    // proof back. Any other list without Core still says nothing.
    const h = harness();
    await h.feed({ system_hints: [hint('agent', 'Agent')] }, 'https://chatgpt.com/backend-api/system_hints?exclude_logo=true&mode=basic');
    await settle();
    expect(h.posts.filter(row => row.type === 'cos-core-mention')).toEqual([]);
    await h.feed({ system_hints: [hint('plugin:asdk_app_6aa5b67a02148191b8053d85e5731dd3', 'Chat On Steroids Desktop')] },
      'https://chatgpt.com/backend-api/system_hints?exclude_logo=true&mode=plugins');
    await settle();
    expect(h.posts.filter(row => row.type === 'cos-core-mention')).toEqual([
      { type: 'cos-core-mention', path: null, name: null, candidates: [], pluginList: true }]);
  });
  it('ignores a system hint list from another origin', async () => {
    const h = harness();
    await h.feed({ system_hints: [hint('plugin:asdk_app_aaaa1111', 'Chat On Steroids Core')] }, 'https://evil.example/backend-api/system_hints');
    await settle();
    expect(h.posts.filter(row => row.type === 'cos-core-mention')).toEqual([]);
  });
});
