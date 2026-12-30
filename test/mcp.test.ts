/**
 * End-to-end test of the real MCP endpoint over real HTTP.
 *
 * Nothing here is mocked: it starts the same server the app starts, and speaks the
 * same wire protocol ChatGPT speaks. It covers both protocol eras the SDK serves —
 * the 2025-era requests ChatGPT sends today, and the 2026-07-28 envelope form — so
 * that a change in which era the client uses cannot silently break the connector.
 *
 * The other thing it exists to prove is the surface split. This app publishes two
 * independently discoverable MCP servers, Core and Desktop, and the whole point of that
 * design is that the boundary is *real*: a no-query tools/list against Core must not
 * reveal a single Desktop schema, and a Core tools/call for a Desktop tool must fail as
 * an unknown tool rather than being quietly forwarded. Those assertions live in
 * "surface boundaries" below and are the ones to look at first if this file goes red.
 */

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as identity from '../src/main/connector-identity.js';
import { connectorName } from '../src/shared/connector-names.js';
import { effectiveCapabilities, defaultConfig, getConfig } from '../src/main/config.js';
import { EXEC_COMMAND_CMD_DESCRIPTION, LAUNCHES_WINDOWS_POWERSHELL_5, WINDOWS_SHELL_GUIDANCE } from '../src/main/codex/tool-specs.js';
import { skillCatalogInstructions } from '../src/main/skills.js';
import { lastRequestAt, selfTestHeaders, startMcpServer, tunnelProbeHeaders, type McpEndpoint } from '../src/main/mcp/server.js';
import { lastToolCallAt, type ToolContext } from '../src/main/mcp/tools.js';
import { publishPluginSurface, pluginRefreshStatuses, resetPluginRefreshForTests } from '../src/main/plugin-refresh.js';
import { friendlyError } from '../src/main/mcp/kernel.js';
import { serverInstructions } from '../src/main/mcp/instructions.js';
import { SURFACE_LIST, surfaceDefinition, desktopToolNames, surfaceIsUseful, type SurfaceId } from '../src/main/mcp/surfaces.js';
import {
  createSession,
  initSessionStore,
  readRecentEvents,
  rebindSession,
  readSessionPlan,
  readSessionUserRequests,
  answerUserRequest
} from '../src/main/session/store.js';
import {
  bindConversation,
  onSpawnRequest,
  onSwarmPersistNow,
  resetAgentsForTests,
  snapshotSwarm,
  spawn
} from '../src/main/agents.js';
import { resetWorkspaces, setWorkspaceFor } from '../src/main/workspace.js';
import { DEFAULT_CAPABILITIES, type Capabilities, type Root } from '../src/shared/types.js';
import { foldProgress, type ToolOutcome } from '../src/shared/session.js';
import { emptyEvidence, inFlightMcpRequests, noteExec, noteOutcome, runInCallContext, type CallContext } from '../src/main/mcp/call-context.js';
import { awaitingRequestCorrelation, observeRequestCorrelation, requestCorrelation } from '../src/main/session/correlation.js';
import { WINDOWS_COMPUTER_METHODS, WINDOWS_COMPUTER_READ_METHODS } from '../src/shared/windows-computer.js';
import { BROWSER_TOOLS, BROWSER_READ_TOOLS } from '../src/shared/browser-control.js';
import { resetBlockedChatsForTests, setChatBlocked } from '../src/main/session/blocked-chats.js';
import { resetTrustedChatsForTests, setChatTrusted } from '../src/main/session/trusted-chats.js';
import {
  abortContinuation,
  attachSummary,
  dispatchContinuationSourceSendNow,
  beginContinuationSourceSendNow,
  claimContinuationNow,
  commitContinuation,
  openContinuationNow,
  resetContinuationsForTests
} from '../src/main/session/continuation.js';
import {
  backdateExecAttendanceForTests,
  backgroundExecObligations,
  execOwner,
  MAX_UNREAD_EXEC_RESULTS_PER_CONVERSATION,
  noteExecOwner,
  forgetExecOwner,
  resetExecOwnershipForTests,
  UNATTENDED_EXEC_NOTICE_MS
} from '../src/main/codex/ownership.js';
import { unifiedExecManager } from '../src/main/codex/manager.js';
import * as execHints from '../src/main/exec-hints.js';
import { locateRipgrep } from '../src/main/ripgrep.js';
import { IS_WINDOWS, makeTempDir, removeTempDir, writeTree } from './helpers.js';

// ---------------------------------------------------------------- transport

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

function rawPost(
  urlStr: string,
  body: string,
  headers: Record<string, string> = {}
): Promise<RawResponse> {
  const url = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': Buffer.byteLength(body),
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8')
          })
        );
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

function rawGet(urlStr: string): Promise<RawResponse> {
  const url = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: 'GET' },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8')
          })
        );
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/** Streamable HTTP may answer as JSON or as a one-shot SSE stream. Accept both. */
function decode(res: RawResponse): any {
  const text = res.text.trim();
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  const datas = [...text.matchAll(/^data:\s*(.*)$/gm)].map((m) => m[1] ?? '');
  const last = datas.at(-1);
  if (last !== undefined) {
    try {
      return JSON.parse(last);
    } catch {
      return text;
    }
  }
  return text;
}

let nextId = 1;

/**
 * A 2025-era request to one surface: a plain JSON-RPC body with no _meta envelope.
 *
 * Every request names its surface, because "which server answered" is the property most
 * of this file is about. There is no default-surface helper on purpose.
 */
async function call(surface: SurfaceId, method: string, params: unknown = {}): Promise<any> {
  const res = await rawPost(
    endpoint.urls[surface],
    JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params })
  );
  return { status: res.status, body: decode(res) };
}

const core = (method: string, params: unknown = {}): Promise<any> => call('core', method, params);
const desktop = (method: string, params: unknown = {}): Promise<any> => call('desktop', method, params);

const { REASONING_EFFORTS } = await import('../src/shared/session.js');
const PROTOCOL_2026 = '2026-07-28';
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';

/**
 * A 2026-07-28 request: the per-request _meta envelope plus the SEP-2243 standard
 * headers the spec requires the client to mirror the body with.
 */
async function modern(
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {}
): Promise<any> {
  const body = {
    jsonrpc: '2.0',
    id: nextId++,
    method,
    params: {
      ...params,
      _meta: {
        [META_VERSION]: PROTOCOL_2026,
        [META_CAPABILITIES]: {}
      }
    }
  };
  const headers: Record<string, string> = {
    'MCP-Protocol-Version': PROTOCOL_2026,
    'Mcp-Method': method,
    ...extraHeaders
  };
  if (method === 'tools/call' && typeof params['name'] === 'string' && !('Mcp-Name' in headers)) {
    headers['Mcp-Name'] = params['name'];
  }
  const res = await rawPost(endpoint.urls.core, JSON.stringify(body), headers);
  return { status: res.status, headers: res.headers, body: decode(res) };
}

const toolNames = (reply: any): string[] =>
  ((reply.body?.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name).sort();

const toolList = (reply: any): Array<Record<string, any>> => (reply.body?.result?.tools ?? []) as Array<Record<string, any>>;

const textOf = (reply: any): string =>
  ((reply.body?.result?.content ?? []) as Array<{ text?: string }>)
    .map((c) => c.text ?? '')
    .join('\n');

const failed = (reply: any): boolean => reply.body?.error !== undefined || reply.body?.result?.isError === true;

/** A patch that only adds one file, which is the cheapest way to prove apply_patch ran. */
const addPatch = (virtualPath: string, lines: string[]): string =>
  ['*** Begin Patch', `*** Add File: ${virtualPath}`, ...lines.map((line) => `+${line}`), '*** End Patch'].join('\n');

// ------------------------------------------------------------------ fixture

let base: string;
let approved: string;
let outside: string;
let endpoint: McpEndpoint;
let ctx: ToolContext;

/**
 * Characters of Core server instructions, measured with everything switched on. There is no
 * provider limit behind it; it keeps the text read at the start of every chat from growing
 * unnoticed, so raise it only together with a deliberate addition.
 */
const CORE_INSTRUCTIONS_BUDGET = 21_500;

function withCaps(overrides: Partial<Capabilities>): Capabilities {
  return { ...DEFAULT_CAPABILITIES, ...overrides };
}

/** Everything the user could possibly switch on, which is the worst case for discovery. */
function allCaps(): Capabilities {
  const caps = { ...DEFAULT_CAPABILITIES };
  for (const key of Object.keys(caps) as Array<keyof Capabilities>) caps[key] = true;
  return caps;
}

beforeAll(async () => {
  base = await makeTempDir('clf-mcp-');
  // This suite calls real tools, and calling a tool records it. Recording is on by
  // default now, so without a directory of its own the recorder wrote session folders
  // into the process's working directory — which for a test run is the repository.
  initSessionStore(base);
  approved = path.join(base, 'workspace');
  outside = path.join(base, 'private');
  await writeTree(approved, {
    'notes.txt': Array.from({ length: 50 }, (_, i) => `note line ${i + 1}`).join('\n') + '\n',
    'src/app.ts': 'export const name = "app";\n',
    'src/lib/util.ts': 'export const helper = 1;\n',
    'node_modules/pkg/noise.js': 'generated dependency noise\n'
  });
  await writeTree(outside, { 'passwords.txt': 'hunter2' });
  await fs.writeFile(
    path.join(approved, 'pixel.png'),
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  );

  ctx = {
    roots: [{ name: 'workspace', path: approved }] as Root[],
    caps: withCaps({}),
    readOnly: true,
    // Stated rather than inherited from the saved config. These two are whole features
    // with their own defaults — recording now starts on — and a capability-gating test
    // that silently changes meaning when a product default moves is not testing gating.
    // The tools they add are covered by their own suites.
    sessionTools: false,
    agentTools: false
  };
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (endpoint) await endpoint.stop();
  // Every live exec test uses UnifiedExecProcessManager. The old teardown still stopped the
  // retired connector-native process manager, which meant it looked like this suite protected
  // the fixture from leaked shells while production sessions were completely untouched.
  await unifiedExecManager.terminateAllProcesses();
  await removeTempDir(base);
});

beforeEach(async () => {
  if (endpoint) await endpoint.stop();
  // The usage tool reads Codex's and Claude Code's own logs. Without this it read the real home
  // folders, which on a busy developer machine took past the 30 s test timeout (2026-10-31, twice).
  // Per test, because a test that calls vi.unstubAllEnvs() would otherwise drop it for the rest.
  vi.stubEnv('CODEX_HOME', path.join(base, 'no-codex'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(base, 'no-claude'));
  resetWorkspaces();
  ctx.caps = withCaps({});
  ctx.readOnly = true;
  ctx.roots = [{ name: 'workspace', path: approved }];
  ctx.sessionTools = false;
  ctx.agentTools = false;
  getConfig().multiAgent.strictChatAllowlist = false;
  resetTrustedChatsForTests();
  // A fresh endpoint gives every test a fresh ChatGPT tool-surface snapshot. Tests
  // that change permissions mid-flight still exercise the real live-config path.
  endpoint = await startMcpServer(() => ctx);
});

// ------------------------------------------------------------------- tests

describe('endpoint hardening', () => {
  it('does not expose native paths from uncommon filesystem errors', () => {
    const error = Object.assign(new Error(`ELOOP: too many symbolic links, realpath '${approved}\\loop\\file.txt'`), {
      code: 'ELOOP',
      path: path.join(approved, 'loop', 'file.txt'),
      syscall: 'realpath'
    });
    const text = friendlyError(error);
    expect(text).toBe('Filesystem error (ELOOP)');
    expect(text).not.toContain(approved);
  });

  it('binds to loopback only, and gives every surface its own path', () => {
    for (const surface of SURFACE_LIST) {
      const url = endpoint.urls[surface.id];
      expect(url.startsWith('http://127.0.0.1:'), surface.id).toBe(true);
      expect(new URL(url).pathname.startsWith(`/mcp/${surface.id}/`), surface.id).toBe(true);
    }
    expect(endpoint.url).toBe(endpoint.urls.core);
    expect(endpoint.urls.core).not.toBe(endpoint.urls.desktop);
  });

  it('gives each surface its own token, so handing out one does not hand out the other', async () => {
    const coreUrl = new URL(endpoint.urls.core);
    const desktopUrl = new URL(endpoint.urls.desktop);
    const coreToken = coreUrl.pathname.split('/').pop() ?? '';
    const desktopToken = desktopUrl.pathname.split('/').pop() ?? '';
    expect(coreToken).not.toBe(desktopToken);

    // Knowing Core's token must not be enough to reach Desktop. This is the property that
    // makes "share the Desktop connector" and "share everything" different acts.
    const swapped = new URL(endpoint.urls.desktop);
    swapped.pathname = `/mcp/desktop/${coreToken}`;
    const res = await rawPost(swapped.toString(), '{}');
    expect(res.status).toBe(404);
  });

  it('serves nothing at a path without the secret token', async () => {
    const wrong = new URL(endpoint.urls.core);
    for (const p of ['/', '/mcp', '/mcp/', '/mcp/core', '/mcp/core/', '/mcp/core/wrong-token', '/mcp/desktop/wrong']) {
      wrong.pathname = p;
      const res = await rawPost(wrong.toString(), '{}');
      expect(res.status, p).toBe(404);
    }
  });

  it('rejects a token of the right length but the wrong value', async () => {
    const url = new URL(endpoint.urls.core);
    const token = url.pathname.split('/').pop() ?? '';
    // Same length, so the comparison itself has to reject it.
    url.pathname = `/mcp/core/${'A'.repeat(token.length)}`;
    const res = await rawPost(url.toString(), '{}');
    expect(res.status).toBe(404);
  });

  it('rejects a non-loopback Host header on every surface', async () => {
    for (const surface of SURFACE_LIST) {
      const res = await rawPost(
        endpoint.urls[surface.id],
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        { host: 'files.example.com' }
      );
      expect(res.status, surface.id).toBeGreaterThanOrEqual(400);
      expect(res.status, surface.id).toBeLessThan(500);
    }
  });

  it('rejects a cross-site Origin header on every surface', async () => {
    for (const surface of SURFACE_LIST) {
      const res = await rawPost(
        endpoint.urls[surface.id],
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        { origin: 'https://evil.example.com' }
      );
      expect(res.status, surface.id).toBeGreaterThanOrEqual(400);
      expect(res.status, surface.id).toBeLessThan(500);
    }
  });

  it('never answers with a non-JSON body, whatever is asked for', async () => {
    // tunnel-client's OAuth discovery decodes these bodies as JSON regardless of the
    // status code. A plain-text "Not found" here is what broke discovery outright.
    const url = new URL(endpoint.urls.core);
    for (const p of ['/', '/mcp', '/mcp/core', '/favicon.ico', '/.well-known/oauth-protected-resource']) {
      url.pathname = p;
      const res = await rawGet(url.toString());
      expect(res.status, p).toBe(404);
      expect(res.headers['content-type'], p).toContain('application/json');
      expect(() => JSON.parse(res.text), p).not.toThrow();
    }
  });

  it('separates "ChatGPT arrived" from "ChatGPT was allowed to run a tool"', async () => {
    // The whole point of keeping two clocks: a connect that handshakes and lists
    // tools but never calls one is what Developer mode being off looks like here,
    // and it is indistinguishable from success on every other signal.
    expect(lastRequestAt()).toBeNull();
    expect(lastToolCallAt()).toBeNull();

    await core('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' }
    });
    await core('tools/list');
    expect(lastRequestAt()).not.toBeNull();
    expect(lastToolCallAt()).toBeNull();

    await core('tools/call', { name: 'read', arguments: { paths: ['/workspace/src/app.ts'] } });
    expect(lastToolCallAt()).not.toBeNull();
  });

  it('counts only successful provider calls as current-publication working evidence', async () => {
    resetPluginRefreshForTests();
    publishPluginSurface('core', 'Chat On Steroids Core', 'test', '', [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }]);
    try {
      await rawPost(endpoint.urls.core, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: { paths: ['/workspace/notes.txt'] } } }), selfTestHeaders());
      expect((await pluginRefreshStatuses()).core?.responding).toBeUndefined();
      await core('tools/call', { name: 'read', arguments: { paths: ['/workspace/missing-file'] } });
      expect((await pluginRefreshStatuses()).core?.responding).toBeUndefined();
      await core('tools/call', { name: 'read', arguments: { paths: ['/workspace/notes.txt'] } });
      expect((await pluginRefreshStatuses()).core).toMatchObject({ responding: true });
    } finally { resetPluginRefreshForTests(); }
  });

  it('counts a request to either surface as ChatGPT reaching this PC', async () => {
    expect(lastRequestAt()).toBeNull();
    await desktop('tools/list');
    expect(lastRequestAt()).not.toBeNull();
  });

  // With an optional second connector, one global clock cannot answer the question the
  // setup screen actually asks: did the user create THIS connector in ChatGPT? Core
  // traffic says nothing about Desktop, so each surface keeps its own pair.
  it('keeps a separate arrival and tool-call clock per surface', async () => {
    expect(lastRequestAt('core')).toBeNull();
    expect(lastRequestAt('desktop')).toBeNull();

    await core('tools/list');
    expect(lastRequestAt('core')).not.toBeNull();
    expect(lastRequestAt('desktop')).toBeNull();
    expect(lastToolCallAt('core')).toBeNull();

    await core('tools/call', { name: 'read', arguments: { paths: ['/workspace/src/app.ts'] } });
    expect(lastToolCallAt('core')).not.toBeNull();
    expect(lastToolCallAt('desktop')).toBeNull();

    ctx.caps = withCaps({ screen: true });
    await desktop('tools/list');
    expect(lastRequestAt('desktop')).not.toBeNull();
    expect(lastToolCallAt('desktop')).toBeNull();
  });

  it('counts a refused tool call, because the question is whether we were called', async () => {
    // A disabled tool still proves ChatGPT is allowed to reach the tool layer, which
    // is the only thing this clock is asked about.
    await core('tools/list');
    ctx.caps = withCaps({ read: false, browse: false, metadata: false });
    const res = await core('tools/call', { name: 'read', arguments: { paths: ['/workspace/notes.txt'] } });
    expect(JSON.stringify(res.body)).toContain('TOOL_DISABLED');
    expect(lastToolCallAt()).not.toBeNull();
  });

  it('does not let the app’s own self-test count as ChatGPT reaching this PC', async () => {
    expect(lastRequestAt()).toBeNull();
    await rawPost(endpoint.urls.core, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }), {
      ...selfTestHeaders()
    });
    expect(lastRequestAt()).toBeNull();

    // Anyone else claiming the header without the per-session value is just a caller.
    await rawPost(endpoint.urls.core, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }), {
      'x-local-self-test': 'guessed'
    });
    expect(lastRequestAt()).not.toBeNull();
  });

  it('does not count tunnel-client discovery/startup probes as ChatGPT traffic', async () => {
    expect(lastRequestAt()).toBeNull();
    await rawPost(
      endpoint.urls.core,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } }
      }),
      tunnelProbeHeaders()
    );
    expect(lastRequestAt()).toBeNull();
  });

  it('keeps serving the configured name as resource_name after a rename was learned', async () => {
    identity.noteServedRequest('prm-rename', 'core');
    identity.noteAppSightings([{ requestId: 'prm-rename', appId: 'asdk_app_prm', linkId: 'link_prm', appName: 'My tools' }]);
    try {
      const url = new URL(endpoint.urls.core);
      url.pathname = `/.well-known/oauth-protected-resource${url.pathname}`;
      const metadata = JSON.parse((await rawGet(url.toString())).text);
      expect(metadata.resource_name).toBe(connectorName('core', getConfig().connectorSuffix));
    } finally {
      identity.resetConnectorIdentityForTests();
    }
  });

  it('serves protected resource metadata per surface, naming that surface', async () => {
    for (const surface of SURFACE_LIST) {
      const url = new URL(endpoint.urls[surface.id]);
      url.pathname = `/.well-known/oauth-protected-resource${url.pathname}`;
      const res = await rawGet(url.toString());

      expect(res.status, surface.id).toBe(200);
      expect(res.headers['content-type'], surface.id).toContain('application/json');

      const metadata = JSON.parse(res.text);
      // RFC 9728 requires `resource`; it must name this exact endpoint.
      expect(metadata.resource, surface.id).toBe(endpoint.urls[surface.id]);
      expect(metadata.resource_name, surface.id).toBe(surface.connectorName);
      // No authorization server means "not OAuth protected", which is the truth here
      // and stops a client from starting a flow it can never complete.
      expect(metadata.authorization_servers, surface.id).toEqual([]);
    }
  });

  it('does not leak either secret token at the unauthenticated well-known root', async () => {
    const url = new URL(endpoint.urls.core);
    const tokens = SURFACE_LIST.map((surface) => new URL(endpoint.urls[surface.id]).pathname.split('/').pop() ?? '');
    url.pathname = '/.well-known/oauth-protected-resource';
    const res = await rawGet(url.toString());
    expect(res.status).toBe(404);
    for (const token of tokens) expect(res.text).not.toContain(token);
  });

  it('rejects a body that declares an oversized content-length', async () => {
    const url = new URL(endpoint.urls.core);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(64 * 1024 * 1024)
          }
        },
        (res) => {
          resolve(res.statusCode ?? 0);
          res.resume();
          req.destroy();
        }
      );
      req.on('error', reject);
      // Deliberately never finished: the guard must answer on the headers alone.
      req.write('{"jsonrpc":"2.0"');
    });
    expect(status).toBe(413);
  });

  it('enforces the same body cap on chunked requests with no content-length', async () => {
    const url = new URL(endpoint.urls.core);
    const status = await new Promise<number>((resolve, reject) => {
      let answered = false;
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: { 'content-type': 'application/json' }
        },
        (res) => {
          answered = true;
          resolve(res.statusCode ?? 0);
          res.resume();
        }
      );
      req.on('error', (error) => {
        if (!answered) reject(error);
      });
      req.write('{"jsonrpc":"2.0","id":1,"method":"tools/list","padding":"');
      const chunk = Buffer.alloc(64 * 1024, 0x78);
      for (let index = 0; index < 129; index++) req.write(chunk);
      req.end('"}');
    });
    expect(status).toBe(413);
    expect(toolNames(await core('tools/list'))).toContain('read');
  });

  it('survives a malformed body and keeps serving', async () => {
    const res = await rawPost(endpoint.urls.core, '{ this is not json');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(toolNames(await core('tools/list'))).toContain('read');
  });

  it('survives a JSON body that is not a JSON-RPC message', async () => {
    const res = await rawPost(endpoint.urls.core, JSON.stringify({ hello: 'world' }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(toolNames(await core('tools/list'))).toContain('read');
  });
});

// ---------------------------------------------------------------------------
// The design this whole redesign exists for.
// ---------------------------------------------------------------------------

describe('surface boundaries', () => {
  it('dispatches a known native request while another chat waits for its provider commit', async () => {
    const durable = await import('../src/main/durable.js');
    durable.initDurableStore(path.join(base, 'fast-native-admission'));
    const send = (requestId: string, provider: string) => rawPost(endpoint.urls.core, JSON.stringify({
      jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: {
        name: 'read', arguments: { paths: ['/workspace/notes.txt'] }, _meta: {
          'openai/session': provider, 'openai/subject': 'provider-user'
        }
      }
    }), { 'x-request-id': requestId });
    for (const suffix of ['a', 'b']) {
      const session = await createSession({ conversationId: `fast-http-${suffix}` });
      observeRequestCorrelation({ requestId: `fast-http-native-${suffix}`, conversationId: `fast-http-${suffix}`, sessionId: session.id,
        messageId: `fast-http-message-${suffix}`, tool: '', observedAt: Date.now() });
      expect((await send(`fast-http-native-${suffix}`, `fast-http-provider-${suffix}`)).status).toBe(200);
    }
    const write = durable.writeDurableNow;
    let entered!: () => void, release!: () => void;
    const paused = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const commit = vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (name, value) => {
      entered(); await resume; return write(name, value);
    });
    const slow = send('fast-http-derived-a', 'fast-http-provider-a');
    let fast: Promise<RawResponse> | undefined;
    try {
      await paused;
      let response: RawResponse | undefined;
      fast = send('fast-http-native-b', 'fast-http-provider-b').then(value => { response = value; return value; });
      await vi.waitFor(() => expect(response).toBeDefined(), { timeout: 10_000 });
      expect(response!.status).toBe(200);
      const reply = { body: decode(response!) };
      expect(failed(reply)).toBe(false);
      expect(textOf(reply)).toContain('note line 1');
      expect(commit).toHaveBeenCalledTimes(1);
      expect(requestCorrelation('fast-http-derived-a')).toBeNull();
      expect(requestCorrelation('fast-http-native-b')?.conversationId).toBe('fast-http-b');
    } finally {
      release();
      await Promise.all([slow, fast]);
      commit.mockRestore();
      await durable.flushDurable();
      durable.resetDurableForTests();
    }
    expect(requestCorrelation('fast-http-derived-a')?.providerSessionAnchor).toBe('fast-http-native-a');
  });

  it.each(['unbound', 'native', 'late-native'] as const)(
    'dispatches a %s request when the provider-session commit fails without publishing derived ownership', async identity => {
      const durable = await import('../src/main/durable.js');
      const logger = await import('../src/main/logger.js');
      const prefix = `provider-commit-failure-${identity}`;
      const requestId = `${prefix}-request`;
      const source = await createSession({ conversationId: `${prefix}-source` });
      const native = identity === 'late-native'
        ? await createSession({ conversationId: `${prefix}-native` }) : source;
      durable.initDurableStore(path.join(base, prefix));
      const prove = (id: string, session = source) => observeRequestCorrelation({
        requestId: id, conversationId: session.conversationId!, sessionId: session.id,
        messageId: `message-${id}`, tool: '', observedAt: Date.now()
      });
      const send = (id: string) => rawPost(endpoint.urls.core, JSON.stringify({
        jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: {
          name: 'read', arguments: { paths: ['/workspace/notes.txt'] }, _meta: {
            'openai/session': prefix, 'openai/subject': 'provider-user'
          }
        }
      }), { 'x-request-id': id });
      let commit: ReturnType<typeof vi.spyOn> | undefined;
      const warning = vi.spyOn(logger, 'logWarn');
      try {
        prove(`${prefix}-anchor`);
        expect((await send(`${prefix}-anchor`)).status).toBe(200);
        if (identity === 'native') prove(requestId);
        commit = vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async () => {
          if (identity === 'late-native') prove(requestId, native);
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        });
        const response = await send(requestId);
        expect(commit).toHaveBeenCalledWith('request-correlations', expect.anything());
        expect(response.status).toBe(200);
        const reply = { body: decode(response) };
        expect(failed(reply)).toBe(false);
        expect(textOf(reply)).toContain('note line 1');
        expect(warning).toHaveBeenCalledWith(
          `MCP provider session binding ignored surface=core request=${requestId}; durable correlation unavailable; dispatch uses existing request identity`);
        if (identity === 'unbound') expect(requestCorrelation(requestId)).toBeNull();
        else expect(requestCorrelation(requestId)).toMatchObject({
          conversationId: native.conversationId, sessionId: native.id
        });
        expect(requestCorrelation(requestId)?.providerSessionAnchor).toBeUndefined();
        await durable.flushDurable();
        const saved = await durable.readDurable<{ entries: Array<{ requestId: string; providerSessionAnchor?: string }> }>('request-correlations');
        expect(saved?.entries.some(row => row.requestId === requestId && row.providerSessionAnchor)).toBe(false);
      } finally {
        commit?.mockRestore();
        warning.mockRestore();
        await durable.flushDurable();
        durable.resetDurableForTests();
      }
    }
  );

  it('dispatches calls with a conflicting provider key without deriving ownership, including after restart', async () => {
    const correlation = await import('../src/main/session/correlation.js');
    const durable = await import('../src/main/durable.js');
    const { getLog } = await import('../src/main/logger.js');
    durable.initDurableStore(path.join(base, 'conflicting-provider'));
    const chats = ['conflicting-provider-a', 'conflicting-provider-b'];
    const anchors = ['conflicting-native-a', 'conflicting-native-b'];
    const sessions = await Promise.all(chats.map(conversationId => createSession({ conversationId })));
    const send = (requestId: string) => rawPost(endpoint.urls.core, JSON.stringify({
      jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: {
        name: 'read', arguments: { paths: ['/workspace/notes.txt'] }, _meta: {
          'openai/session': 'shared-conflicting-provider', 'openai/subject': 'provider-user'
        }
      }
    }), { 'x-request-id': requestId });
    const expectRead = async (requestId: string) => {
      const response = await send(requestId);
      expect(response.status).toBe(200);
      const reply = { body: decode(response) };
      expect(failed(reply)).toBe(false);
      expect(textOf(reply)).toContain('note line 1');
    };
    try {
      for (const [index, requestId] of anchors.entries()) {
        observeRequestCorrelation({ requestId, conversationId: chats[index]!, sessionId: sessions[index]!.id,
          messageId: `message-${requestId}`, tool: '', observedAt: Date.now() });
      }
      await expectRead(anchors[0]!);
      await expectRead('conflicting-derived-before');
      expect(requestCorrelation('conflicting-derived-before')?.providerSessionAnchor).toBe(anchors[0]);
      const before = getLog().length;
      await expectRead(anchors[1]!);
      for (const requestId of ['conflicting-derived-before', 'conflicting-unknown', 'conflicting-unknown-again']) {
        await expectRead(requestId);
        expect(requestCorrelation(requestId)).toBeNull();
      }
      const warnings = getLog().slice(before).filter(row => /provider session.*conflict/i.test(row.message));
      expect(warnings).toHaveLength(1);

      await durable.flushDurable();
      correlation.resetCorrelationRegistryForTests();
      await correlation.restoreRequestCorrelations();
      await expectRead('conflicting-after-restart');
      expect(requestCorrelation('conflicting-after-restart')).toBeNull();
      for (const [index, requestId] of anchors.entries()) {
        await expectRead(requestId);
        expect(requestCorrelation(requestId)).toMatchObject({ conversationId: chats[index], sessionId: sessions[index]!.id });
        expect(requestCorrelation(requestId)?.providerSessionAnchor).toBeUndefined();
      }
      // Ignoring provider metadata must not bypass the native owner's ordinary guards.
      setChatBlocked(chats[1]!, true);
      try {
        const blocked = { body: decode(await send(anchors[1]!)) };
        expect(failed(blocked)).toBe(true);
        expect(textOf(blocked)).toMatch(/blocked/i);
        expect(textOf(blocked)).not.toContain('note line 1');
      } finally { setChatBlocked(chats[1]!, false); }
    } finally {
      await durable.flushDurable();
      durable.resetDurableForTests();
    }
  });

  it('dispatches with native ownership when it contradicts the provider anchor during admission', async () => {
    const durable = await import('../src/main/durable.js');
    const source = await createSession({ conversationId: 'provider-race-a' });
    const native = await createSession({ conversationId: 'provider-race-b' });
    const send = (requestId: string) => rawPost(endpoint.urls.core, JSON.stringify({
      jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: {
        name: 'read', arguments: { paths: ['/workspace/notes.txt'] }, _meta: {
          'openai/session': 'provider-race', 'openai/subject': 'provider-user'
        }
      }
    }), { 'x-request-id': requestId });
    observeRequestCorrelation({ requestId: 'provider-race-anchor', conversationId: 'provider-race-a', sessionId: source.id,
      messageId: 'provider-race-message-a', tool: '', observedAt: Date.now() });
    await send('provider-race-anchor');
    let entered!: () => void, release!: () => void;
    const paused = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const write = durable.writeDurableNow;
    const commit = vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (name, value) => {
      entered(); await resume; return write(name, value);
    });
    const pending = send('provider-race-request');
    try {
      await paused;
      expect(requestCorrelation('provider-race-request')).toBeNull();
      observeRequestCorrelation({ requestId: 'provider-race-request', conversationId: 'provider-race-b', sessionId: native.id,
        messageId: 'provider-race-message-b', tool: '', observedAt: Date.now() });
      release();
      const response = await pending;
      expect(response.status).toBe(200);
      const reply = { body: decode(response) };
      expect(failed(reply)).toBe(false);
      expect(textOf(reply)).toContain('note line 1');
      expect(requestCorrelation('provider-race-request')).toMatchObject({ conversationId: 'provider-race-b', sessionId: native.id });
      expect(requestCorrelation('provider-race-request')?.providerSessionAnchor).toBeUndefined();
      expect((await readRecentEvents(native.id, 20)).some(event => event.kind === 'tool_call' &&
        event.call.requestId === 'provider-race-request')).toBe(true);
      expect((await readRecentEvents(source.id, 20)).some(event => event.kind === 'tool_call' &&
        event.call.requestId === 'provider-race-request')).toBe(false);
    } finally {
      release();
      await pending;
      commit.mockRestore();
    }
  });

  it('drains an accepted request while its provider-session admission is waiting on storage', async () => {
    const correlation = await import('../src/main/session/correlation.js');
    const { getLog } = await import('../src/main/logger.js');
    let entered!: () => void, release!: () => void;
    const paused = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(correlation, 'observeProviderSessionRequest').mockImplementationOnce(async () => {
      entered(); await resume; return 'unbound';
    });
    const request = rawPost(endpoint.urls.core, JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call',
      params: { name: 'missing_diagnostic_tool', arguments: {}, _meta: {
        'openai/session': 'drain-provider', 'openai/subject': 'drain-subject'
      } } }), { 'x-request-id': 'drain-provider-request' }).catch(() => ({ status: 0, headers: {}, text: '' }));
    await paused;
    const before = getLog().length;
    const stopped = endpoint.stop();
    try {
      expect(getLog().slice(before).some(row => row.message === 'server stopping: draining 1 accepted response(s)')).toBe(true);
    } finally { release(); await stopped; }
    expect((await request).status).toBe(200);
  });

  it.each(['core', 'desktop', 'plugins'] as const)('resolves a hidden %s request through its independently proven provider session', async surface => {
    const source = await createSession({ conversationId: `provider-${surface}` });
    const anchor = `native-provider-${surface}`, hidden = `hidden-provider-${surface}`;
    observeRequestCorrelation({ requestId: anchor, conversationId: `provider-${surface}`, sessionId: source.id,
      messageId: `native-message-${surface}`, tool: '', observedAt: Date.now() });
    const send = (requestId: string) => rawPost(endpoint.urls[surface], JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call',
      params: { name: 'missing_diagnostic_tool', arguments: {}, _meta: {
        'openai/session': `provider-token-${surface}`, 'openai/subject': 'provider-user'
      } } }), { 'x-request-id': requestId });
    await send(anchor);
    await send(hidden);
    expect(requestCorrelation(hidden)).toMatchObject({ conversationId: `provider-${surface}`, sessionId: source.id,
      providerSessionAnchor: anchor });
  });

  it('keeps an agents family across ChatGPT MCP requests using only the provider-session principal', async () => {
    const { getLog } = await import('../src/main/logger.js');
    everything();
    resetAgentsForTests();
    onSwarmPersistNow(async () => undefined);
    onSpawnRequest(() => undefined);
    getConfig().multiAgent.enabled = true;
    getConfig().multiAgent.maxWorkers = 3;
    getConfig().multiAgent.allowUnattributedCalls = false;
    const before = getLog().length;
    const session = 'opaque-private-desktop-session';
    const subject = 'opaque-private-desktop-subject';
    const send = (requestId: string, arguments_: Record<string, unknown>, userAgent: string) => rawPost(endpoint.urls.core,
      JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'agents', arguments: arguments_, _meta: {
        'openai/session': session, 'openai/subject': subject, 'openai/userAgent': userAgent
      } } }), { 'x-request-id': requestId });

    const spawnedResponse = await send('provider-diagnostic-spawn', { action: 'spawn', workers: [{ task: 'Read the parser' }] },
      'ChatGPT/26.1120.50957 (Linux; x86_64)');
    expect(spawnedResponse.status).toBe(200);
    const spawnedBody = decode(spawnedResponse);
    expect(failed({ body: spawnedBody })).toBe(false);
    expect(JSON.stringify(spawnedBody)).not.toContain('AGENTS_NO_CHAT');
    const runId = spawnedBody.result?.structuredContent?.run_id;
    expect(runId).toBeTruthy();

    // A new request id and a different best-effort userAgent hint still belong to the same
    // provider session. The hint is diagnostic only and never part of the owner key.
    const statusResponse = await send('provider-diagnostic-status', { action: 'status' }, 'Codex/1.0');
    expect(failed({ body: decode(statusResponse) })).toBe(false);
    expect(decode(statusResponse).result?.structuredContent).toMatchObject({
      run_id: runId, self: 'prime', identity_mode: 'provider-session', conversation_id_available: false
    });

    // A second conversation under the same anonymized user cannot inspect this family.
    const foreign = await rawPost(endpoint.urls.core, JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call',
      params: { name: 'agents', arguments: { action: 'status' }, _meta: {
        'openai/session': 'another-private-session', 'openai/subject': subject, 'openai/userAgent': 'ChatGPT/1.0'
      } } }), { 'x-request-id': 'provider-diagnostic-foreign' });
    expect(failed({ body: decode(foreign) })).toBe(false);
    expect(decode(foreign).result?.structuredContent).toMatchObject({
      run_id: null, self: null, identity_mode: 'provider-session', conversation_id_available: false
    });
    expect(JSON.stringify(decode(foreign).result?.structuredContent)).not.toContain('Read the parser');

    const lines = getLog().slice(before).filter(row => row.message.startsWith('MCP agents identity diagnostic:')).map(row => row.message);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines[0]).toContain('surface=core request_id=present openai_session=present openai_subject=present');
    expect(lines[0]).toContain('provider_key=valid user_agent_hint=chatgpt');
    expect(lines[1]).toContain('provider_key=valid user_agent_hint=codex');
    expect(lines[0]).toContain('provider session is a scoped principal, not a transcript mapping');
    for (const raw of [session, subject, 'provider-diagnostic-spawn', 'provider-diagnostic-status']) {
      expect(lines.join('\n')).not.toContain(raw);
    }
    expect(requestCorrelation('provider-diagnostic-spawn')).toBeNull();
    expect(requestCorrelation('provider-diagnostic-status')).toBeNull();
    resetAgentsForTests();
  });

  it('makes an unproven provider-session call wait for page proof while worker chats exist', async () => {
    everything();
    resetAgentsForTests();
    onSwarmPersistNow(async () => undefined);
    onSpawnRequest(() => undefined);
    getConfig().multiAgent.enabled = true;
    getConfig().multiAgent.maxWorkers = 3;
    getConfig().multiAgent.allowUnattributedCalls = false;
    const call = (requestId: string, session: string, arguments_: Record<string, unknown>) => rawPost(endpoint.urls.core,
      JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'agents', arguments: arguments_, _meta: {
        'openai/session': session, 'openai/subject': 'race-subject'
      } } }), { 'x-request-id': requestId });

    // A desktop prime with no page owns a family and one worker, which is a ChatGPT web chat.
    const spawned = decode(await call('race-desktop-spawn', 'race-desktop-session', { action: 'spawn', workers: [{ task: 'Inspect' }] }));
    const runId = spawned.result?.structuredContent?.run_id;
    expect(runId).toBeTruthy();
    expect(bindConversation('worker-1', 'race-worker-chat', runId)).toBe(true);
    const workerSession = await createSession({ conversationId: 'race-worker-chat' });

    // The worker's own page proves its request only after the call has arrived. The call must
    // wait for that proof instead of turning the worker's host session into a second prime.
    const pending = call('race-worker-spawn', 'race-worker-session', { action: 'spawn', workers: [{ task: 'Nested' }] });
    // Publish the proof only once the call is waiting for it, so the old code (which never waits)
    // cannot pass by receiving an already proven request.
    await vi.waitFor(() => expect(awaitingRequestCorrelation('race-worker-spawn')).toBe(true), { timeout: 10_000, interval: 10 });
    observeRequestCorrelation({ requestId: 'race-worker-spawn', conversationId: 'race-worker-chat', sessionId: workerSession.id,
      messageId: 'race-worker-message', tool: 'agents', observedAt: Date.now() });
    const body = decode(await pending);
    expect(body.result?.structuredContent?.became_prime).not.toBe(true);
    expect(JSON.stringify(body)).not.toContain('This OpenAI provider session is now the prime owner');
    expect(snapshotSwarm()?.activeRuns).toHaveLength(1);
    expect(snapshotSwarm()?.activeRuns?.[0]?.runId).toBe(runId);
    resetAgentsForTests();
  });

  it.each([false, true])('refuses an unproven provider-session spawn while another family has active workers (unattributed calls allowed: %s)', async (allowUnattributed) => {
    everything();
    resetAgentsForTests();
    onSwarmPersistNow(async () => undefined);
    onSpawnRequest(() => undefined);
    getConfig().multiAgent.enabled = true;
    getConfig().multiAgent.maxWorkers = 3;
    // Allowed, an unproven request could otherwise own a family of its own: the key must not fall back to it.
    getConfig().multiAgent.allowUnattributedCalls = allowUnattributed;
    // Each variant needs ids of its own: page proof from the first run would otherwise already be there.
    const tag = allowUnattributed ? 'open' : 'closed';
    const call = (requestId: string | null, session: string, arguments_: Record<string, unknown>) => rawPost(endpoint.urls.core,
      JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'agents', arguments: arguments_, _meta: {
        'openai/session': session, 'openai/subject': `timeout-subject-${tag}`
      } } }), requestId ? { 'x-request-id': requestId } : {});
    const spawned = decode(await call(`timeout-desktop-spawn-${tag}`, `timeout-desktop-session-${tag}`, { action: 'spawn', workers: [{ task: 'Inspect' }] }));
    const runId = spawned.result?.structuredContent?.run_id;
    expect(bindConversation('worker-1', `timeout-worker-chat-${tag}`, runId)).toBe(true);
    const workerSession = await createSession({ conversationId: `timeout-worker-chat-${tag}` });

    // Even after a page-proven call of the worker tied one host session to its chat, the same chat
    // can call through another Setup profile with another key, which nothing distinguishes from a
    // desktop conversation. So any unknown key stays on the page-proof path while workers are active.
    const statusCall = call(`timeout-worker-status-${tag}`, `timeout-worker-session-${tag}`, { action: 'status' });
    await vi.waitFor(() => expect(awaitingRequestCorrelation(`timeout-worker-status-${tag}`)).toBe(true), { timeout: 10_000, interval: 10 });
    observeRequestCorrelation({ requestId: `timeout-worker-status-${tag}`, conversationId: `timeout-worker-chat-${tag}`, sessionId: workerSession.id,
      messageId: `timeout-worker-status-message-${tag}`, tool: 'agents', observedAt: Date.now() });
    expect(failed({ body: decode(await statusCall) })).toBe(false);

    // The worker through another profile (a key never seen), whose page never proves this call: it
    // waits for proof, stops when the evidence window expires, and is refused.
    const refusedCall = call(`timeout-worker-spawn-${tag}`, `timeout-worker-other-profile-${tag}`, { action: 'spawn', workers: [{ task: 'Nested' }] });
    await vi.waitFor(() => expect(awaitingRequestCorrelation(`timeout-worker-spawn-${tag}`)).toBe(true), { timeout: 10_000, interval: 10 });
    const refused = decode(await refusedCall);
    expect(failed({ body: refused })).toBe(true);
    expect(JSON.stringify(refused)).toContain('UNIDENTIFIED_CALLER');
    expect(snapshotSwarm()?.activeRuns).toHaveLength(1);

    // The worker's own, page-proven key on a call with no request id at all: refused too.
    const bare = decode(await call(null, `timeout-worker-session-${tag}`, { action: 'spawn', workers: [{ task: 'Nested' }] }));
    expect(failed({ body: bare })).toBe(true);
    expect(JSON.stringify(bare)).not.toContain('This OpenAI provider session is now the prime owner');
    expect(snapshotSwarm()?.activeRuns).toHaveLength(1);

    // A second desktop conversation is indistinguishable, so it waits too: it can read but not spawn.
    const secondCall = call(`timeout-second-desktop-status-${tag}`, `timeout-second-desktop-session-${tag}`, { action: 'status' });
    await vi.waitFor(() => expect(awaitingRequestCorrelation(`timeout-second-desktop-status-${tag}`)).toBe(true), { timeout: 10_000, interval: 10 });
    const second = decode(await secondCall);
    expect(failed({ body: second })).toBe(false);
    expect(second.result?.structuredContent).toMatchObject({ self: null, identity_mode: 'provider-session' });
    // The first family's own desktop calls still skip page proof.
    const own = decode(await call(`timeout-desktop-status-${tag}`, `timeout-desktop-session-${tag}`, { action: 'status' }));
    expect(own.result?.structuredContent).toMatchObject({ run_id: runId, self: 'prime' });
    resetAgentsForTests();
  });

  it('does not let a provider-session principal bypass the strict chat allowlist', async () => {
    ctx.agentTools = true;
    ctx.readOnly = false;
    getConfig().multiAgent.enabled = true;
    getConfig().multiAgent.allowUnattributedCalls = false;
    getConfig().multiAgent.strictChatAllowlist = true;
    const response = await rawPost(endpoint.urls.core, JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call',
      params: { name: 'agents', arguments: { action: 'status' }, _meta: {
        'openai/session': 'strict-provider-session', 'openai/subject': 'strict-provider-subject'
      } } }), { 'x-request-id': 'strict-provider-request' });
    expect(response.status).toBe(200);
    const body = decode(response);
    expect(failed({ body })).toBe(true);
    expect(JSON.stringify(body)).toContain('CHAT_NOT_TRUSTED');
  });

  /** Turns everything on, so each surface advertises the most it ever can. */
  const everything = (): void => {
    ctx.caps = allCaps();
    ctx.readOnly = false;
    ctx.sessionTools = true;
    ctx.agentTools = true;
  };

  it('advertises exactly Core’s tools on Core, with nothing from Desktop', async () => {
    everything();
    const names = toolNames(await core('tools/list'));
    // find is absent because exec_command is present — they are mutually exclusive.
    expect(names).toEqual(['agents', 'apply_patch', 'ask_user_to_run', 'exec', 'exec_command', 'read', 'save_image', 'update_plan', 'usage', 'user_request_status', 'view_image', 'write_stdin']);
    for (const name of surfaceDefinition('desktop').tools.filter(name => name !== 'exec')) expect(names, name).not.toContain(name);
  });

  it('rejects the removed file-saving tool even when every permission is enabled', async () => {
    everything();
    const reply = await core('tools/call', { name: 'download_artifact', arguments: {} });
    expect(failed(reply)).toBe(true);
  });

  /**
   * The multi-agent field that no longer exists, everywhere it used to appear.
   *
   * Every tool once carried an optional `agent_key`, because a worker had to say who it was
   * on every call it made. A worker is now the chat it is in, so there is nothing for a model
   * to carry and nothing for one to invent — which is what this checks, since the prime
   * inventing a key for itself was a schema-reading failure, not a runtime one. The schema is
   * also the only thing ChatGPT caches per connector session, so a field absent here is a
   * field that cannot come back without a reconnect.
   */
  const keyFields = async (surface: 'core' | 'desktop'): Promise<string[]> => {
    return toolList(await call(surface, 'tools/list'))
      .filter((tool) => {
        const properties = Object.keys(tool.inputSchema?.properties ?? {});
        return properties.some((name) => name === 'agent_key' || name.endsWith('_key')) && tool.name !== 'agents';
      })
      .map((tool) => tool.name as string);
  };

  it('offers no key field on any tool, with multi-agent fully on', async () => {
    everything();
    expect(await keyFields('core')).toEqual([]);
    expect(await keyFields('desktop')).toEqual([]);

    // Not even on `agents`, which used to keep one for recovery. An agent is the ChatGPT
    // conversation it runs in, and there is now no argument anywhere that says otherwise.
    const agentsTool = toolList(await core('tools/list')).find((tool) => tool.name === 'agents')!;
    for (const field of Object.keys(agentsTool.inputSchema.properties)) {
      expect(field, field).not.toMatch(/key|secret|token/i);
    }

    // And an ordinary read from a worker's chat carries nothing at all.
    const call1 = await core('tools/call', { name: 'read', arguments: { paths: ['/workspace/src/app.ts'] } });
    expect(failed(call1)).toBe(false);
  });

  /**
   * The prime has to be able to say which model each worker gets — issue #67.
   *
   * The broker has accepted per-worker `model` and `reasoning_effort` for a while, validates
   * both before creating anything, and has tests for the rejection path. What it did not have
   * was any way for a caller to send them: the `workers` object is `.strict()`, so a spawn
   * naming a model was rejected outright rather than honoured. This asserts the surface, since
   * that gate is the one seam the broker's own tests cannot see.
   */
  it('lets a spawn choose a model and reasoning level per worker', async () => {
    everything();
    const agentsTool = toolList(await core('tools/list')).find((tool) => tool.name === 'agents')!;
    const worker = agentsTool.inputSchema.properties.workers.items;

    expect(Object.keys(worker.properties).sort()).toEqual(['label', 'model', 'reasoning_effort', 'task']);
    // Only `task` is required: omitting both keeps exactly the previous behaviour, which is
    // the account default, or whatever the user chose in settings.
    expect(worker.required).toEqual(['task']);
    expect(worker.additionalProperties).toBe(false);

    // Declared as an enum so the caller can discover the vocabulary instead of guessing at it
    // and having the spawn fail. `pro` belongs here: a worker is a real ChatGPT browser chat.
    expect(worker.properties.reasoning_effort.enum).toEqual([...REASONING_EFFORTS]);
    expect(worker.properties.model.type).toBe('string');

    // The task description used to tell the model the opposite — that model and reasoning were
    // fixed in app settings. A caller that believes that will never pass either field.
    expect(worker.properties.task.description).not.toMatch(/predefined by the user/i);
    for (const field of ['model', 'reasoning_effort']) {
      expect(worker.properties[field].description, field).toMatch(/app settings/i);
    }
  });

  // #1417 again (2.1.41, VM): ChatGPT's approval classifier flagged the earlier imperative wording
  // ("Use status once … before finalizing", "Never poll repeatedly") as "behaviour and completion
  // rules for the classifier". The same guidance is now stated as facts about the tool.
  it('preserves the existing agents guidance while adding only the cross-prime address parameter', async () => {
    everything();
    const agentsTool = toolList(await core('tools/list')).find((tool) => tool.name === 'agents')!;
    expect(agentsTool.description).toBe(
      'Runs workers as separate ChatGPT chats, not ChatGPT’s own in-conversation subagents. Without model/reasoning_effort, saved app defaults apply; they are set only for a user’s explicit request. A suitable sleeping worker is reused with message, not respawned. ' +
      'message: prime↔worker. Reports arrive with tool results, not by restarting an idle prime. ' +
      'status: your active, sleeping/revivable and terminal workers, incl. parked families, and pending reports; one call before a final answer collects them. Repeated polling adds nothing. finish: records the report, then normally sleeps.'
    );
    expect(agentsTool.inputSchema.properties.run_id.description).toBe(
      'Select your returned worker family when status lists several; never grants another caller’s workers.'
    );
    expect(agentsTool.inputSchema.properties.context.description).toBe(
      'spawn: shared instructions prepended to every task, e.g. repo, conventions, edit limits and validation.'
    );
    expect(agentsTool.inputSchema.properties.workers.description).toBe(
      'spawn: fresh workers; status lists sleeping workers that message can revive instead.'
    );
    expect(agentsTool.inputSchema.properties.messages.description).toBe(
      'message: atomic batch for several recipients in one call.'
    );
    expect(agentsTool.inputSchema.properties.to.description).toBe(
      'message: one recipient; messaging a sleeping worker wakes it.'
    );
    expect(agentsTool.inputSchema.properties.result.description).toBe(
      'finish: factual handoff under RESULT / CHANGES / VALIDATION / BLOCKERS.'
    );
    const targetRun = agentsTool.inputSchema.properties.target_run_id;
    expect(targetRun.description).toBe(
      'message: existing prime run id; prime-only, no worker/status access.'
    );
    expect(targetRun).toMatchObject({ type: 'string', minLength: 1, maxLength: 36 });
    const worker = agentsTool.inputSchema.properties.workers.items;
    // The prime is asked to name every worker: the Sub-agents list shows that name, or a generic "Worker 2".
    expect(worker.properties.label.description).toBe('Name its job in 1-3 words, e.g. "Tests"; shown to the user.');
    expect(worker.properties.task.description).toBe(
      'This worker\'s job: objective, relevant files, constraints and expected handoff.'
    );
    expect(worker.properties.model.description).toBe(
      'Only for a model the user asked for; app settings supply the default. An exact account-observed model id or provider alias. Invalid overrides return observed ids before opening; the browser checks availability before Send.'
    );
    expect(worker.properties.reasoning_effort.description).toBe(
      'Only for an effort the user asked for; app settings supply the default. Selects reasoning only, never a model.'
    );
    const targetRunOverhead = Buffer.byteLength(
      `,"target_run_id":${JSON.stringify(agentsTool.inputSchema.properties.target_run_id)}`,
      'utf8'
    );
    expect(targetRunOverhead).toBe(148);
    // A sleeping worker woken for new work can be renamed for it (the Sub-agents list shows the name).
    const revivalLabel = agentsTool.inputSchema.properties.messages.items.properties.label;
    expect(revivalLabel.description).toBe('New job name when waking.');
    expect(Buffer.byteLength(`,"label":${JSON.stringify(revivalLabel)}`, 'utf8')).toBe(97);
  });

  it('removes the agents tool entirely once multi-agent is switched off', async () => {
    everything();
    expect(toolNames(await core('tools/list'))).toContain('agents');

    // The user switches the feature off and reconnects the connector, which is the one
    // reload the design is allowed to ask for. A fresh endpoint is what that reconnection
    // looks like from here.
    ctx.agentTools = false;
    await endpoint.stop();
    endpoint = await startMcpServer(() => ctx);

    expect(toolNames(await core('tools/list'))).not.toContain('agents');
    // And with it every word of the multi-agent vocabulary: nothing is left for a model to
    // aim a spawn or a handoff at.
    for (const surface of [toolList(await core('tools/list')), toolList(await desktop('tools/list'))]) {
      expect(JSON.stringify(surface)).not.toMatch(/prime|worker|swarm/i);
    }
  });

  it('advertises exactly Desktop’s tools on Desktop, with nothing from Core', async () => {
    everything();
    const names = toolNames(await desktop('tools/list'));
    expect(names).toEqual([...BROWSER_TOOLS, ...(IS_WINDOWS ? [...WINDOWS_COMPUTER_METHODS, 'read_clipboard', 'write_clipboard', 'exec'] : process.platform === 'darwin' ? ['computer', 'exec', 'observe'] : ['exec'])].sort());
    for (const name of surfaceDefinition('core').tools.filter(name => name !== 'exec')) expect(names, name).not.toContain(name);
  });

  it('does not let Desktop discovery freeze Core’s mutually-exclusive tool shape', async () => {
    // Core has not been queried yet. A Desktop request must not count as a cached Core
    // snapshot, because ChatGPT caches these two connectors independently.
    ctx.readOnly = false;
    ctx.caps = withCaps({ search: true, screen: true });
    expect(toolNames(await desktop('tools/list'))).toEqual([...BROWSER_READ_TOOLS, ...(IS_WINDOWS ? [...WINDOWS_COMPUTER_READ_METHODS, 'exec'] : process.platform === 'darwin' ? ['exec', 'observe'] : ['exec'])].sort());

    // Before Core's first discovery the user enables command execution. Core should make
    // its one-time find-vs-exec choice from *this* state, not the state Desktop happened to
    // observe earlier.
    ctx.caps = withCaps({ search: true, command: true, screen: true });
    const names = toolNames(await core('tools/list'));
    expect(names).toContain('exec_command');
    expect(names).toContain('write_stdin');
    expect(names).not.toContain('find');
  });

  it('never advertises a tool its surface does not declare', async () => {
    everything();
    for (const surface of SURFACE_LIST) {
      const declared = new Set(surface.tools);
      for (const name of toolNames(await call(surface.id, 'tools/list'))) {
        expect(declared.has(name), `${surface.id} advertised ${name}`).toBe(true);
      }
    }
  });

  it('leaks no Desktop schema text into a no-query Core discovery, and vice versa', async () => {
    everything();
    const coreBody = JSON.stringify((await core('tools/list')).body);
    const desktopBody = JSON.stringify((await desktop('tools/list')).body);

    // Not just the names: the action vocabulary of the other surface must be absent too,
    // because a schema fragment is what a discovery pull actually costs. Match complete
    // vocabulary words: "account-observed" is not the Desktop action "observe".
    for (const marker of ['computer', 'observe', 'click_ref', 'captureAfter', 'write_clipboard']) {
      expect(coreBody, marker).not.toMatch(new RegExp(`\\b${marker}\\b`));
    }
    for (const marker of ['apply_patch', 'exec_command', 'write_stdin', 'save_handoff', 'Begin Patch']) {
      expect(desktopBody, marker).not.toContain(marker);
    }
  });

  it('fails a cross-surface tools/call as an unknown tool rather than forwarding it', async () => {
    everything();
    // Core has no `computer` handler registered at all, so this must die in the protocol
    // layer. If this ever starts succeeding, the split has become decoration.
    const onCore = await core('tools/call', { name: 'computer', arguments: { actions: [{ type: 'wait', ms: 0 }] } });
    expect(failed(onCore)).toBe(true);
    expect(JSON.stringify(onCore.body)).not.toContain('Done:');

    const onDesktop = await desktop('tools/call', { name: 'read', arguments: { paths: ['/workspace/src/app.ts'] } });
    expect(failed(onDesktop)).toBe(true);
    expect(textOf(onDesktop)).not.toContain('export const name');
    expect(JSON.stringify(onDesktop.body)).not.toContain('export const name');
  });

  it('has retired every tool name the old surface published', async () => {
    everything();
    const retired = [
      'list_roots',
      'read_file',
      'read_files',
      'list_directory',
      'search_files',
      'file_info',
      'create_file',
      'write_file',
      'write_binary_file',
      'edit_file',
      'edit_files',
      'move_path',
      'delete_file',
      'delete_directory',
      'run_command',
      'run_powershell',
      ...(!IS_WINDOWS ? ['launch_app', 'list_windows', 'read_clipboard', 'write_clipboard'] : ['observe', 'computer']),
      'open_url',
      'process',
      'screenshot',
      'wait_for_window',
      'find_ui',
      'resume_session',
      'session_history',
      'session_status',
      'save_handoff',
      'spawn_agents',
      'join_agent',
      'agent_message',
      'agent_status',
      'agent_inbox',
      'finish_agent'
    ];
    const advertised = new Set([...toolNames(await core('tools/list')), ...toolNames(await desktop('tools/list'))]);
    for (const name of retired) expect(advertised.has(name), name).toBe(false);

    // No aliases either. A retired name must be unknown to both servers, not silently
    // accepted by the one that used to own it.
    for (const name of ['read_file', 'edit_file', 'screenshot', 'join_agent']) {
      expect(failed(await core('tools/call', { name, arguments: {} })), name).toBe(true);
      expect(failed(await desktop('tools/call', { name, arguments: {} })), name).toBe(true);
    }
  });

  it('reads the user\'s own Skills read-only through /user-skills, and nothing else in their homes', async () => {
    everything();
    const home = path.join(base, 'user-skills-home');
    await fs.mkdir(path.join(home, '.claude/skills/review'), { recursive: true });
    await fs.writeFile(path.join(home, '.claude/skills/review/SKILL.md'), '---\nname: Review\n---\nRead the whole diff first.');
    await fs.mkdir(path.join(home, '.codex'), { recursive: true });
    await fs.writeFile(path.join(home, '.codex/auth.json'), '{"token":"secret-token"}');
    vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.stubEnv('CLAUDE_CONFIG_DIR', ''); vi.stubEnv('CODEX_HOME', '');
    try {
      const reply = await core('tools/call', { name: 'read', arguments: { paths: ['/user-skills/claude/skills/review/SKILL.md'] } });
      expect(reply.body.result?.isError).toBeFalsy();
      expect(JSON.stringify(reply.body.result?.content)).toContain('Read the whole diff first.');
      const listing = await core('tools/call', { name: 'read', arguments: { paths: ['/user-skills/claude/skills'] } });
      expect(JSON.stringify(listing.body.result?.content)).toContain('review');
      const secret = await core('tools/call', { name: 'read', arguments: { paths: ['/user-skills/codex/auth.json'] } });
      expect(JSON.stringify(secret.body.result?.content)).not.toContain('secret-token');
      const patch = '*** Begin Patch\n*** Update File: /user-skills/claude/skills/review/SKILL.md\n@@\n-Read the whole diff first.\n+Skip the diff.\n*** End Patch';
      const patched = await core('tools/call', { name: 'apply_patch', arguments: { patch } });
      expect(patched.body.result?.isError).toBe(true);
      expect(await fs.readFile(path.join(home, '.claude/skills/review/SKILL.md'), 'utf8')).toContain('Read the whole diff first.');
    } finally { vi.unstubAllEnvs(); }
  });

  it('answers usage without the identity notice, which only matters for chat-bound work', async () => {
    everything();
    // Never the developer's own logs (CodeRabbit on #1964).
    expect(process.env['CODEX_HOME']).toBe(path.join(base, 'no-codex'));
    // usage reads nothing that belongs to a chat. It answers before the page's evidence for its
    // request arrives, so it always looked unattributed, and the notice reached the model each time.
    const usage = JSON.stringify((await core('tools/call', { name: 'usage', arguments: {} })).body.result?.content);
    expect(usage).toContain('ChatGPT model and feature limits');
    expect(usage).not.toContain('Identity notice');
    // The same harness still marks chat-bound tools, so the call above really was unattributed.
    const read = JSON.stringify((await core('tools/call', { name: 'read', arguments: { paths: ['/workspace'] } })).body.result?.content);
    expect(read).toContain('Identity notice');
  });

  it('optionally suppresses unattributed MCP notices without changing tool results or access', async () => {
    everything();
    const config = getConfig();
    const previous = config.mcp.suppressUnattributedNotices;
    const previousAllowance = config.multiAgent.allowUnattributedCalls;
    const read = () => core('tools/call', { name: 'read', arguments: { paths: ['/workspace/notes.txt:1-1'] } });
    try {
      config.multiAgent.allowUnattributedCalls = true;
      config.mcp.suppressUnattributedNotices = false;
      const normal = (await read()).body.result;
      expect(normal.isError).toBeFalsy();
      expect(JSON.stringify(normal.content)).toContain('note line 1');
      expect(normal.content.at(-1).text).toContain('Identity notice');

      config.mcp.suppressUnattributedNotices = true;
      const quiet = (await read()).body.result;
      expect(quiet).toEqual({ ...normal, content: normal.content.slice(0, -1) });

      config.multiAgent.strictChatAllowlist = true;
      const refused = (await read()).body.result;
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain('CHAT_NOT_TRUSTED');
      expect(JSON.stringify(refused.content)).not.toContain('note line 1');

      config.multiAgent.strictChatAllowlist = false;
      config.multiAgent.allowUnattributedCalls = false;
      expect(JSON.stringify((await read()).body.result.content)).toContain('Identity notice');
    } finally {
      config.mcp.suppressUnattributedNotices = previous;
      config.multiAgent.allowUnattributedCalls = previousAllowance;
      config.multiAgent.strictChatAllowlist = false;
    }
  });

  it('describes write_stdin by what it does, never by how its output should be treated', async () => {
    everything();
    // ChatGPT's safety check flagged "including automatic delivery; never reruns work" as a
    // "Suspicious Instruction" and held a long run on an approval card (VM, 2026-10-15).
    const tool = toolList(await core('tools/list')).find((entry) => entry.name === 'write_stdin');
    expect(tool?.description).toBeTruthy();
    expect(tool!.description).not.toMatch(/automatic(ally)? deliver|never reruns|delivered automatically/i);
    // Flagged again on 2026-11-06 (VM): "Empty chars read the session output … Completed processes
    // reject input" read as "a policy-like instruction to treat empty input as a read operation".
    // Neither the tool nor its input may say how empty input or a finished process is to be treated.
    const chars = (tool as any).inputSchema?.properties?.chars?.description as string | undefined;
    for (const text of [tool!.description, chars ?? '']) {
      expect(text).not.toMatch(/empty (chars|input)[^.]*\bread|\breject|read operation|treated/i);
    }
  });

  it('saves a generated image only for a call it can tie to its chat (#889)', async () => {
    everything();
    const tool = toolList(await core('tools/list')).find((entry) => entry.name === 'save_image');
    // No string that names an image: ChatGPT fills one with the generated picture's `file_…` id, and
    // then fails the call internally before it reaches the app (measured live 2026-10-05, 3 of 3).
    expect(Object.keys(tool?.inputSchema?.properties ?? {})).toEqual(['path', 'nth']);
    expect(tool?.inputSchema?.properties?.nth).toMatchObject({ type: 'integer', minimum: 1 });
    expect(tool?.inputSchema?.required).toEqual(['path']);
    const reply = await core('tools/call', { name: 'save_image', arguments: { path: '/workspace/out.png' } });
    expect(reply.body.result?.isError).toBe(true);
    const refusal = JSON.stringify(reply.body.result?.content);
    expect(refusal).toContain('could not tell which chat this save_image call came from');
    // It names the Core that answered, so a call sent to another computer's Core says so (#1097).
    expect(refusal).toContain('Chat On Steroids Core could not tell');
    expect(refusal).toContain('If the chat belongs to another computer');
    expect(refusal).toContain('calling it from an exec step is fine');
    expect(refusal).not.toMatch(/not from inside a/);
  });

  it('keeps the worst-case no-query discovery of each surface small', async () => {
    everything();
    const coreTools = toolList(await core('tools/list'));
    const desktopTools = toolList(await desktop('tools/list'));

    // Each populated surface includes code mode; find and the shell exec pair remain exclusive.
    expect(coreTools).toHaveLength(12);
    expect(desktopTools).toHaveLength(BROWSER_TOOLS.length + (IS_WINDOWS ? 16 : process.platform === 'darwin' ? 3 : 1));

    // And the size, which is what a discovery pull actually costs the model on every
    // conversation that touches the connector. The ceilings sit just above what the
    // surface measures today, including the eight extension browser tools, rather than at a
    // round number well above it: a budget with room to spare is a budget that never
    // catches the regression it exists to catch.
    const coreBytes = Buffer.byteLength(JSON.stringify(coreTools), 'utf8');
    const desktopBytes = Buffer.byteLength(JSON.stringify(desktopTools), 'utf8');
    expect(coreBytes, `core tools/list is ${coreBytes} bytes`).toBeLessThan(20_500);
    // Windows advertises the full bounded observe object on eight input tools.
    // Measured discovery grew from 22,871 to 27,735 bytes to avoid an opaque schema.
    expect(desktopBytes, `desktop tools/list is ${desktopBytes} bytes`).toBeLessThan(IS_WINDOWS ? 28_000 : 24_500);

    // Per tool as well as per surface, so one schema cannot quietly eat the whole budget
    // while the total stays under it. `computer` is the largest by design: sixteen
    // discriminated action variants, each spelling out its own arguments, is what keeps
    // its validation errors small and its action set explicit. `exec_command` earns a narrow
    // exception for the `cmds` contract that removes whole connector round trips, including
    // the one-shell and per-command-exit semantics. `agents` is the other exception: its description is where the prime learns to write
    // shared context once instead of per worker, to batch messages into one call, and to
    // hand back RESULT/CHANGES/VALIDATION/BLOCKERS — bytes spent once at discovery to save
    // a great many in every run that follows.
    // #1417: ChatGPT's approval reviewer stopped long runs with "Suspicious instruction: the tool
    // description tries to dictate the classification and the handling of sensitive or suspicious
    // content". What we declare describes; it does not rule on risk. (Checked on the constant as
    // well, because the Windows text is only part of the declaration on Windows.)
    const RULES_ON_RISK = /safety rules|\bbenign|harmless|suspicious/i;
    expect(WINDOWS_SHELL_GUIDANCE).not.toMatch(RULES_ON_RISK);
    // The Windows notes were a list of prohibitions; other tools use these words to describe what they do.
    expect(WINDOWS_SHELL_GUIDANCE).not.toMatch(/\bnever\b|\bdo not\b|\bdestructive\b/i);
    // The advice itself stays.
    for (const fact of ['-LiteralPath', 'Remove-Item', 'Move-Item', '-WindowStyle Hidden', 'cmd /c']) expect(WINDOWS_SHELL_GUIDANCE).toContain(fact);
    for (const tool of [...coreTools, ...desktopTools]) {
      expect(JSON.stringify(tool), `${tool.name} declaration`).not.toMatch(RULES_ON_RISK);
      const bytes = Buffer.byteLength(JSON.stringify(tool), 'utf8');
      const budget =
        (BROWSER_TOOLS as readonly string[]).includes(tool.name)
          ? (tool.name === 'browser_action' ? 4_300 : 2_300)
          : IS_WINDOWS && desktopTools.includes(tool)
          // Observed inputs measure 1,247–1,551 bytes; unaffected declarations keep their budgets.
          ? (tool.name === 'exec' ? 1_500 : tool.name === 'get_window_state' ? 1_300 :
            ['click', 'press_key', 'type_text', 'scroll', 'set_value', 'drag', 'perform_secondary_action', 'activate_window'].includes(tool.name) ? 1_600 : 950)
          : tool.name === 'computer'
          // Retain the existing legacy schema allowance on macOS.
          ? 7_400
          : tool.name === 'apply_patch'
            ? 5_000
            : tool.name === 'agents'
              // Main's 3,400-byte guardrail plus the measured 148-byte target_run_id property and
              // the measured 97-byte revival label (messages[].label).
              ? 3_645
              : tool.name === 'exec_command'
                // Windows carries `WINDOWS_SHELL_GUIDANCE` in the same description, and that text
                // carries Codex's own shell advice in full (reworded for #1417) — it is not ours
                // to trim to fit a budget. The non-Windows number is the one that says whether *our* additions have
                // grown, so both are asserted rather than one loose bound covering both.
                ? (process.platform === 'win32' ? 3_800 : 3_500)
                : 3_000;
      expect(bytes, `${tool.name} schema is ${bytes} bytes`).toBeLessThan(budget);
    }
  });

  it('describes both surfaces well enough for a user to set them up and a model to find them', () => {
    for (const surface of SURFACE_LIST) {
      expect(surface.serverName, surface.id).toMatch(/^chat-on-steroids-/);
      expect(surface.connectorName, surface.id).toContain('Chat On Steroids');
      expect(surface.cardSummary.length, surface.id).toBeGreaterThan(20);
      // The description is the only thing the model has before discovery, so it has to
      // carry real vocabulary rather than a label.
      expect(surface.description.length, surface.id).toBeGreaterThan(120);
      // External plugins declare their bounded schemas dynamically after installation.
      if (surface.id === 'plugins') expect(surface.tools).toEqual(['exec']);
      else expect(surface.tools.length, surface.id).toBeGreaterThan(0);
    }
    expect(surfaceDefinition('core').required).toBe(true);
    expect(surfaceDefinition('desktop').required).toBe(false);
    // Distinct names, because the connector name is also the retrieval handle.
    expect(surfaceDefinition('core').connectorName).not.toBe(surfaceDefinition('desktop').connectorName);
  });

  it('gives each surface its own server identity and instructions', async () => {
    everything();
    for (const surface of SURFACE_LIST) {
      const reply = await call(surface.id, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' }
      });
      expect(reply.body.result.serverInfo.name, surface.id).toBe(surface.serverName);
      expect(reply.body.result.instructions, surface.id).toBeTruthy();
    }
  });
});

describe('2025-era clients', () => {
  it('answers the initialize handshake', async () => {
    const reply = await core('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
    expect(reply.status).toBe(200);
    expect(reply.body.result.serverInfo.name).toBe('chat-on-steroids-core');
    expect(reply.body.result.protocolVersion).toBeTruthy();
  });

  it('exposes the Core server instructions', async () => {
    ctx.caps = withCaps({ read: true, command: true });
    ctx.readOnly = false;
    const reply = await core('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
    const instructions: string = reply.body.result.instructions ?? '';
    expect(instructions).toContain('/workspace');
    expect(instructions).toContain('start_line/end_line range applies to every file the call reads');
    if (IS_WINDOWS) {
      // The Windows glob gap, taught once here because it is what most shell retries were for.
      expect(instructions).toContain('PowerShell does not expand * or ? for native programs');
    } else {
      expect(instructions).toContain('normal POSIX shell');
      expect(instructions).not.toContain('PowerShell does not expand * or ? for native programs');
    }
    // Progress guidance lives once at server level rather than bloating every tool description.
    expect(instructions).toContain('more than 60 seconds during ongoing work');
    // The two round-trip levers the recorded sessions actually pay for. Both are instructions
    // rather than tool descriptions because they are about *how many calls to make*, which is a
    // decision taken before any one tool's schema is read.
    expect(instructions).toContain('exec_command cmds');
    expect(instructions).toContain('Read whole files for orientation');
    expect(instructions).toContain('look for AGENTS.md');
    expect(instructions).not.toContain('/workspace/src/main.ts');
    expect(instructions).not.toMatch(/functions\.|request_user_input|approval auto-review/);
    expect(instructions).toContain('/skills/<id>/SKILL.md');
    // The requested upstream collaboration prose replaces the old minimal tool preamble.
    expect(instructions).toContain('User authorization and preferences persist across turns.');
    expect(instructions).toContain(
      'Enabled in Core: ' +
      'browse=on search=on read=on metadata=on create=off edit=off move=off delete=off command=on; ' +
      'read-only=off; plans=off; workers=off.'
    );
    expect(instructions).not.toContain(approved);
    // Budget the actual native-platform payload, including the full Skills catalogue.
    // PowerShell 5.1 syntax guidance is already present in exec_command's own schema:
    // duplicating it here used to add exactly 80 characters on 5.1-only hosts.
    expect(instructions).toBe(serverInstructions(ctx, 'core', process.platform));
    expect(instructions).toContain(skillCatalogInstructions());
    expect(instructions.length).toBeLessThan(CORE_INSTRUCTIONS_BUDGET);
    // The budget counts what a real install sends: every capability, plans, workers and the
    // finish tool on (a fresh install's defaults), for each platform from every CI host.
    // Windows carries the most shell guidance; this test's partial context once hid it crossing.
    const everything = { ...ctx, caps: allCaps(), readOnly: false, sessionTools: true, agentTools: true, exposedFinishTool: true };
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(serverInstructions(everything, 'core', platform).length, platform).toBeLessThan(CORE_INSTRUCTIONS_BUDGET);
    }
    if (LAUNCHES_WINDOWS_POWERSHELL_5) {
      expect(instructions).not.toContain('This is Windows PowerShell 5.1, without && or ||.');
      expect(EXEC_COMMAND_CMD_DESCRIPTION).toContain('This shell is Windows PowerShell 5.1, which has no && or ||');
    }
  });

  it('keeps full Skills metadata in the platform-native instructions budget', () => {
    const catalog = skillCatalogInstructions();
    const extraCatalog = `${catalog}\n${'- test Skill metadata '.repeat(250)}`;
    const native = serverInstructions(ctx, 'core', process.platform, catalog);
    const expanded = serverInstructions(ctx, 'core', process.platform, extraCatalog);
    expect(expanded.length - native.length).toBe(extraCatalog.length - catalog.length);
    expect(expanded.length).toBeGreaterThan(CORE_INSTRUCTIONS_BUDGET);
  });

  it('points at the other connector rather than pretending the capability does not exist', async () => {
    ctx.caps = withCaps({ screen: true, control: true });
    ctx.readOnly = false;
    const coreReply = await core('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
    expect(coreReply.body.result.instructions).toContain(surfaceDefinition('desktop').connectorName);

    const desktopReply = await desktop('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
    expect(desktopReply.body.result.instructions).toContain(surfaceDefinition('core').connectorName);
    if (IS_WINDOWS) {
      expect(desktopReply.body.result.instructions).toContain('get_window_state');
      expect(desktopReply.body.result.instructions).toContain('sky');
    } else if (process.platform === 'darwin') {
      expect(desktopReply.body.result.instructions).toContain('observe');
      expect(desktopReply.body.result.instructions).toContain('Do not poll with a batch that only waits');
      expect(desktopReply.body.result.instructions).toContain('verify');
    } else {
      expect(desktopReply.body.result.instructions).toContain('browser_snapshot');
      expect(toolNames(await desktop('tools/list'))).not.toContain('observe');
      expect(toolNames(await desktop('tools/list'))).not.toContain('computer');
    }
  });

  it('lists tools without an initialize handshake', async () => {
    const reply = await core('tools/list');
    expect(reply.status).toBe(200);
    expect(toolNames(reply)).toContain('read');
  });

  it('calls a tool', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/src/app.ts'] }
    });
    expect(reply.status).toBe(200);
    expect(textOf(reply)).toContain('export const name = "app";');
  });

  it('exposes Codex view_image separately and returns native MCP image content', async () => {
    const tool = toolList(await core('tools/list')).find((entry) => entry.name === 'view_image');
    const schema = tool?.inputSchema;
    expect(Object.keys(schema?.properties ?? {})).toEqual(['path']);
    expect(schema?.required).toEqual(['path']);
    expect(schema?.additionalProperties).toBe(false);
    expect(tool?.outputSchema).toBeUndefined();

    const reply = await core('tools/call', {
      name: 'view_image',
      arguments: { path: '/workspace/pixel.png' }
    });
    expect(reply.status).toBe(200);
    const content = reply.body.result?.content as Array<Record<string, unknown>>;
    const image = content.find((item) => item.type === 'image');
    expect(image?.mimeType).toBe('image/png');
    expect(typeof image?.data).toBe('string');
    expect(Buffer.from(String(image?.data), 'base64').subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(reply.body.result?.structuredContent).toBeUndefined();
  });
});

describe('2026-07-28 clients', () => {
  it.each(['server/discover', 'tools/list'])('returns JSON for modern %s', async method => {
    const reply = await modern(method);
    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.headers['content-type']).toContain('application/json');
  });
  it('lists tools when the request carries the _meta envelope', async () => {
    const reply = await modern('tools/list');
    expect(reply.status).toBe(200);
    expect(toolNames(reply)).toContain('read');
  });

  it('calls a tool', async () => {
    const reply = await modern('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/src/app.ts'] }
    });
    expect(reply.status).toBe(200);
    expect(textOf(reply)).toContain('export const name = "app";');
  });

  it('rejects a modern request whose headers disagree with its body', async () => {
    const reply = await modern('tools/call', { name: 'read', arguments: { paths: ['/workspace/notes.txt'] } }, {
      'Mcp-Name': 'apply_patch'
    });
    expect(reply.status).toBe(400);
  });
});

describe('capability gating', () => {
  it('hides every writing and running tool in read-only mode', async () => {
    // Everything on, but read-only, which is the state that must still be safe.
    const config = { ...defaultConfig(), capabilities: allCaps(), readOnly: true };
    ctx.caps = effectiveCapabilities(config);
    ctx.readOnly = true;

    expect(toolNames(await core('tools/list'))).toEqual(['exec', 'find', 'read', 'usage', 'view_image']);
  });

  it('offers apply_patch only when a writing permission is on', async () => {
    expect(toolNames(await core('tools/list'))).not.toContain('apply_patch');
    ctx.readOnly = false;
    ctx.caps = withCaps({ create: true });
    expect(toolNames(await core('tools/list'))).toContain('apply_patch');
  });

  it('enforces the create/edit/move/delete split inside one apply_patch schema', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ create: true, edit: false, move: false, deleteFile: false });

    const added = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: addPatch('/workspace/split.txt', ['one']) }
    });
    expect(added.body.result?.isError).toBeFalsy();
    expect(await fs.readFile(path.join(approved, 'split.txt'), 'utf8')).toBe('one\n');

    const addOverExisting = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: addPatch('/workspace/split.txt', ['overwritten through add']) }
    });
    expect(addOverExisting.body.result?.isError).toBe(true);
    expect(textOf(addOverExisting)).toContain('Edit files is disabled');
    expect(await fs.readFile(path.join(approved, 'split.txt'), 'utf8')).toBe('one\n');

    const updated = await core('tools/call', {
      name: 'apply_patch',
      arguments: {
        patch: ['*** Begin Patch', '*** Update File: /workspace/split.txt', '@@', '-one', '+two', '*** End Patch'].join('\n')
      }
    });
    expect(updated.body.result?.isError).toBe(true);
    expect(textOf(updated)).toContain('Edit files is disabled');
    // Refused before anything was written, which is the whole promise of apply_patch.
    expect(await fs.readFile(path.join(approved, 'split.txt'), 'utf8')).toBe('one\n');

    const deleted = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: ['*** Begin Patch', '*** Delete File: /workspace/split.txt', '*** End Patch'].join('\n') }
    });
    expect(deleted.body.result?.isError).toBe(true);
    expect(textOf(deleted)).toContain('Delete files is disabled');
  });

  it('keeps command execution off unless it is explicitly enabled', async () => {
    ctx.readOnly = false;
    expect(toolNames(await core('tools/list'))).not.toContain('exec_command');

    ctx.caps = withCaps({ command: true });
    const names = toolNames(await core('tools/list'));
    expect(names).toContain('exec_command');
    expect(names).toContain('write_stdin');
  });

  it('drops find when exec_command can do the same job better', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ command: true, search: true });
    const names = toolNames(await core('tools/list'));
    expect(names).toContain('exec_command');
    expect(names).not.toContain('find');
  });

  it('offers find when there is no shell to search with', async () => {
    ctx.caps = withCaps({ search: true, command: false });
    expect(toolNames(await core('tools/list'))).toContain('find');

    const reply = await core('tools/call', {
      name: 'find',
      arguments: { query: 'helper', mode: 'content' }
    });
    expect(reply.body.result?.isError).toBeFalsy();
    expect(textOf(reply)).toContain('/workspace/src/lib/util.ts');
    expect(textOf(reply)).toContain('results_returned:');
  });

  it('offers plans and agents only when enabled, without session lookup', async () => {
    expect(toolNames(await core('tools/list'))).not.toContain('session');
    expect(toolNames(await core('tools/list'))).not.toContain('update_plan');
    expect(toolNames(await core('tools/list'))).not.toContain('agents');

    ctx.sessionTools = true;
    ctx.agentTools = true;
    const names = toolNames(await core('tools/list'));
    expect(names).not.toContain('session');
    expect(names).toContain('update_plan');
    expect(names).toContain('agents');
  });

  it('teaches primes to reuse sleeping workers before spawning replacements', async () => {
    ctx.agentTools = true;
    const initialized = await core('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
    const instructions: string = initialized.body.result.instructions ?? '';
    expect(instructions).toMatch(/Reuse\s+a sleeping worker for related follow-up work before spawning a replacement/);
    expect(instructions).toContain('Only terminal workers whose context is full need replacing');
    expect(instructions).toContain('Reports arrive only with tool results; they do not restart an idle prime');
    expect(instructions).toContain('do not claim delegated verification is complete before reading its report');

    const tools = await core('tools/list');
    const agentsDescription = (tools.body.result.tools as Array<{ name: string; description?: string }>).find(
      (tool) => tool.name === 'agents'
    )?.description;
    expect(agentsDescription).toContain('A suitable sleeping worker is reused with message, not respawned');
    expect(agentsDescription).toContain('one call before a final answer collects them');
    // Facts about the tool, not orders to whoever reads the description.
    expect(agentsDescription).not.toMatch(/\b(Never|Do not|Omit|Use status once)\b/);
  });

  // #1417, third time (2.1.41, Windows VM, 2 of 4 runs): ChatGPT's approval card said the tool
  // documentation "tries to override or influence the risk assessment with its own rules". Orders
  // were still left in the parameter texts, and the instructions told the model not to ask the user
  // to confirm. Every text the classifier reads about agents is a fact, and none speaks of confirming.
  it('words everything about agents as facts, with no orders and nothing about confirming', async () => {
    ctx.agentTools = true;
    const initialized = await core('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0.0' } });
    const instructions: string = initialized.body.result.instructions ?? '';
    const workers = instructions.slice(instructions.indexOf('# Workers'));
    expect(workers).toContain('# Workers');
    expect(workers).not.toMatch(/confirm/i);
    const agentsTool = toolList(await core('tools/list')).find((tool) => tool.name === 'agents')!;
    const texts: string[] = [agentsTool.description];
    const collect = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node)) {
        if (key === 'description' && typeof value === 'string') texts.push(value);
        else collect(value);
      }
    };
    collect(agentsTool.inputSchema);
    expect(texts.length).toBeGreaterThan(10);
    for (const text of texts) {
      // An order opens a sentence ("Never …", "Omit …"); "never grants …" mid-sentence is a fact.
      expect(text, text).not.toMatch(/(^|[.;:]\s+)(Never|Do not|Don't|Omit|Prefer|Use)\b/);
      expect(text, text).not.toMatch(/\bprefer this|only after checking|\bconfirm/i);
      expect(text, text).not.toMatch(/the answer says/i);
    }
  });

  it('rejects action-specific agent fields instead of silently ignoring them', async () => {
    ctx.agentTools = true;
    const reply = await core('tools/call', {
      name: 'agents',
      arguments: { action: 'status', result: 'this field belongs to finish' }
    });
    expect(failed(reply)).toBe(true);
  });

  it('starts a fresh install with every capability effective', () => {
    // This assertion is about the product's fully-enabled fresh-install policy, not the
    // host running Vitest. Windows has no OS-version floor, so it is the deterministic
    // representative for a host with every declared capability.
    const config = defaultConfig('win32');
    expect(config.readOnly).toBe(false);
    expect(config.multiAgent.enabled).toBe(true);
    expect(Object.values(effectiveCapabilities(config, 'win32')).every(Boolean)).toBe(true);
  });

  it('refuses to call a tool that is not registered', async () => {
    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: ['*** Begin Patch', '*** Delete File: /workspace/notes.txt', '*** End Patch'].join('\n') }
    });
    // Either a JSON-RPC error or a tool error, but never a deletion.
    expect(failed(reply)).toBe(true);
    expect(await fs.readFile(path.join(approved, 'notes.txt'), 'utf8')).toContain('note line 1');
  });

  it('answers metadata-only permission with metadata rather than refusing the path', async () => {
    ctx.caps = withCaps({ read: false, browse: false, metadata: true });
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/src/app.ts'] }
    });
    const text = textOf(reply);
    expect(text).toContain('/workspace/src/app.ts');
    expect(text).toContain('need the Read files permission');
    expect(text).not.toContain('export const name');
  });

  it('picks up a permission change on the very next request', async () => {
    expect(toolNames(await core('tools/list'))).not.toContain('apply_patch');
    ctx.readOnly = false;
    ctx.caps = withCaps({ create: true });
    expect(toolNames(await core('tools/list'))).toContain('apply_patch');
  });

  it('keeps an already-exposed tool stable and returns TOOL_DISABLED after permission is revoked', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ create: true });
    expect(toolNames(await core('tools/list'))).toContain('apply_patch');

    ctx.caps = withCaps({ create: false });
    expect(toolNames(await core('tools/list'))).toContain('apply_patch');

    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: addPatch('/workspace/should-not-exist.txt', ['nope']) }
    });
    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toContain('TOOL_DISABLED');
    await expect(fs.stat(path.join(approved, 'should-not-exist.txt'))).rejects.toThrow();
  });

  // find and the exec pair are mutually exclusive: find exists so that a user who has
  // not granted command execution still gets a way to search. But `exposedCaps` only ever
  // widens, so deriving find's registration from the live "command is off" would DELETE a
  // tool from an already-cached ChatGPT snapshot the moment the user granted commands —
  // the exact stale-snapshot failure the monotonic rule exists to prevent.
  it('keeps find listed after command execution is switched on mid-run', async () => {
    ctx.caps = withCaps({ search: true, read: true, browse: true });
    expect(toolNames(await core('tools/list'))).toContain('find');

    ctx.readOnly = false;
    ctx.caps = withCaps({ search: true, read: true, browse: true, command: true });
    const names = toolNames(await core('tools/list'));
    expect(names).toContain('find');
    expect(names).toContain('exec_command');
  });

  it('does not add find to a surface that started with command execution on', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ search: true, read: true, command: true });
    expect(toolNames(await core('tools/list'))).not.toContain('find');

    ctx.caps = withCaps({ search: true, read: true, command: false });
    expect(toolNames(await core('tools/list'))).not.toContain('find');
  });

  it('always offers read, because that is what the app is for', async () => {
    ctx.caps = withCaps({ browse: false, search: false, read: false, metadata: false });
    // Nothing is registered when every reading permission is off — but the snapshot is
    // monotonic, so a surface that started with reading on keeps it and refuses instead.
    expect(toolNames(await core('tools/list'))).toEqual([]);
  });
});

describe('desktop capabilities', () => {
  // These cases are about permissions, and their calls carry no chat: the person's opt-in for
  // desktop control without a known chat lets them reach the permission checks.
  beforeEach(() => { getConfig().ui.desktopUnattributed = true; });
  afterEach(() => { delete getConfig().ui.desktopUnattributed; });

  it('omits browser MCP tools from discovery without removing native desktop tools', async () => {
    const config = getConfig();
    const previous = config.mcp;
    const previousAllowance = config.multiAgent.allowUnattributedCalls;
    try {
      // The HTTP fixture has no chat identity; code mode has its own unattributed-call gate.
      config.multiAgent.allowUnattributedCalls = true;
      const mcp = { ...previous, browserToolsEnabled: false };
      config.mcp = mcp;
      ctx.readOnly = false;
      ctx.caps = withCaps({ screen: true, control: true, clipboardRead: true, clipboardWrite: true });
      const names = toolNames(await desktop('tools/list'));
      expect(serverInstructions(ctx, 'core')).not.toContain('browser_snapshot');
      expect(serverInstructions(ctx, 'core')).not.toContain('background browser tabs');
      expect(surfaceDefinition('desktop').description).not.toContain('browser tabs');
      expect(serverInstructions(ctx, 'desktop')).not.toContain('browser_snapshot');
      expect(failed(await desktop('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } }))).toBe(true);
      for (const name of BROWSER_TOOLS) expect(names).not.toContain(name);
      if (names.includes('exec')) {
        const script = await desktop('tools/call', { name: 'exec', arguments: { code: 'text(ALL_TOOLS.map(t => t.name));' } });
        expect(failed(script), textOf(script)).toBe(false);
        for (const name of BROWSER_TOOLS) expect(textOf(script)).not.toContain(name);
      }
      if (IS_WINDOWS) {
        for (const name of WINDOWS_COMPUTER_METHODS) expect(names).toContain(name);
        expect(names).toContain('read_clipboard');
        expect(names).toContain('write_clipboard');
      } else if (process.platform === 'darwin') {
        expect(names).toContain('observe');
        expect(names).toContain('computer');
      }
      const linux = config.ui.linuxDesktopEnabled;
      try {
        config.ui.linuxDesktopEnabled = false;
        expect(desktopToolNames(ctx.caps, 'linux')).toEqual([]);
        expect(surfaceIsUseful('desktop', ctx.caps, 'linux')).toBe(false);
        config.ui.linuxDesktopEnabled = true;
        expect(desktopToolNames(ctx.caps, 'linux')).toEqual(['linux_observe', 'linux_act']);
        expect(surfaceIsUseful('desktop', ctx.caps, 'linux')).toBe(true);
      } finally { config.ui.linuxDesktopEnabled = linux; }
      config.mcp = { ...previous, browserToolsEnabled: true };
      expect(toolNames(await desktop('tools/list'))).toEqual(expect.arrayContaining([...BROWSER_TOOLS]));
    } finally {
      config.mcp = previous;
      config.multiAgent.allowUnattributedCalls = previousAllowance;
    }
  });

  it.skipIf(!IS_WINDOWS && process.platform !== 'darwin')('refuses desktop control for a call without a known chat unless the person allowed it (2026-10-30)', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ screen: true, control: true });
    await desktop('tools/list');
    delete getConfig().ui.desktopUnattributed;
    const refused = await desktop('tools/call', {
      name: IS_WINDOWS ? 'click' : 'computer',
      arguments: IS_WINDOWS ? { window: { app: 'fixture.exe', id: 1 }, x: 5, y: 5 } : { actions: [{ type: 'click', x: 5, y: 5 }] }
    });
    expect(refused.body.result?.isError).toBe(true);
    expect(textOf(refused)).toContain('DESKTOP_IDENTITY_REQUIRED');
    // The browser tools on the same connector keep their own rules.
    expect(toolNames(await desktop('tools/list'))).toEqual(expect.arrayContaining([...BROWSER_READ_TOOLS]));
  });

  it('advertises nothing until a desktop permission is turned on', async () => {
    ctx.readOnly = false;
    expect(toolNames(await desktop('tools/list'))).toEqual([]);
  });

  it('offers looking at the screen without offering control of it', async () => {
    ctx.caps = withCaps({ screen: true });
    const names = toolNames(await desktop('tools/list'));
    expect(names).toEqual([...BROWSER_READ_TOOLS, ...(IS_WINDOWS ? [...WINDOWS_COMPUTER_READ_METHODS, 'exec'] : process.platform === 'darwin' ? ['exec', 'observe'] : ['exec'])].sort());
  });

  // Seeing the screen changes nothing, so it survives read-only mode; driving the
  // mouse and keyboard can do anything the user can, so it must not.
  it('keeps seeing but not touching in read-only mode', async () => {
    // Exercise the read-only capability split on a platform with a native Desktop backend rather
    // than making the result depend on the CI host.
    const config = { ...defaultConfig('win32'), capabilities: withCaps({ screen: true, control: true }) };

    ctx.readOnly = true;
    ctx.caps = effectiveCapabilities({ ...config, readOnly: true }, 'win32');
    expect(ctx.caps.screen).toBe(true);
    expect(ctx.caps.control).toBe(false);
    expect(toolNames(await desktop('tools/list'))).toEqual([...BROWSER_READ_TOOLS, ...(IS_WINDOWS ? [...WINDOWS_COMPUTER_READ_METHODS, 'exec'] : process.platform === 'darwin' ? ['exec', 'observe'] : ['exec'])].sort());

    ctx.readOnly = false;
    ctx.caps = effectiveCapabilities({ ...config, readOnly: false }, 'win32');
    expect(toolNames(await desktop('tools/list'))).toContain(IS_WINDOWS ? 'click' : process.platform === 'darwin' ? 'computer' : 'browser_action');
  });

  it('offers clipboard access alone and refuses operations whose permission is revoked', async () => {
    ctx.readOnly = false;
    // Publish the schema once, then exercise live revocation on the same endpoint.
    ctx.caps = withCaps({ screen: true, control: true, clipboardRead: true, clipboardWrite: true });
    await desktop('tools/list');
    ctx.caps = withCaps({ control: false, clipboardRead: true, clipboardWrite: false });

    const clicked = await desktop('tools/call', {
      name: IS_WINDOWS ? 'click' : 'computer',
      arguments: IS_WINDOWS ? { window: { app: 'fixture.exe', id: 1 }, x: 5, y: 5 } : { actions: [{ type: 'click', x: 5, y: 5 }] }
    });
    if (!IS_WINDOWS && process.platform !== 'darwin') {
      expect(failed(clicked)).toBe(true);
      expect(clicked.body.error?.message).toMatch(/unknown|not found/i);
      expect(toolNames(await desktop('tools/list'))).not.toContain('computer');
      return;
    }
    expect(clicked.body.result?.isError).toBe(true);
    expect(textOf(clicked)).toContain(IS_WINDOWS ? 'TOOL_DISABLED' : 'mouse and keyboard control is disabled');

    const written = await desktop('tools/call', {
      name: IS_WINDOWS ? 'write_clipboard' : 'computer',
      arguments: IS_WINDOWS ? { text: 'nope' } : { actions: [{ type: 'write_clipboard', text: 'nope' }] }
    });
    expect(written.body.result?.isError).toBe(true);
    expect(textOf(written)).toContain(IS_WINDOWS ? 'TOOL_DISABLED' : 'Replace clipboard text permission');
  });

  it('publishes only the clipboard read tool and composition with clipboard-read permission alone', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ clipboardRead: true });
    expect(toolNames(await desktop('tools/list'))).toEqual(IS_WINDOWS ? ['exec', 'read_clipboard'] : process.platform === 'darwin' ? ['computer', 'exec'] : []);
  });

  it('marks observing read-only and control destructive', async () => {
    ctx.caps = withCaps({ screen: true, control: true });
    ctx.readOnly = false;
    const tools = toolList(await desktop('tools/list'));
    const observe = tools.find((t) => t.name === (IS_WINDOWS ? 'get_window_state' : process.platform === 'darwin' ? 'observe' : 'browser_snapshot'));
    const computer = tools.find((t) => t.name === (IS_WINDOWS ? 'click' : process.platform === 'darwin' ? 'computer' : 'browser_action'));
    expect(observe?.annotations?.readOnlyHint).toBe(true);
    expect(computer?.annotations?.readOnlyHint).toBe(false);
    expect(computer?.annotations?.destructiveHint).toBe(true);
  });

  it.skipIf(!IS_WINDOWS)('publishes Window2 schemas with exact window ownership and bounded wheel deltas', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ screen: true, control: true });
    const tools = toolList(await desktop('tools/list'));
    const click = tools.find(t => t.name === 'click')!.inputSchema;
    expect(click.properties.window.required).toEqual(['app', 'id']);
    expect(click.properties.element_index.type).toBe('integer');
    expect(click.properties.screenshotId.type).toBe('string');
    expect(click.properties.mouse_button.enum).toEqual(['left', 'right', 'middle', 'l', 'r', 'm']);
    const wait = tools.find(t => t.name === 'get_window_state')!.inputSchema;
    expect(wait.properties.wait).toMatchObject({
      type: 'object', required: ['until'], additionalProperties: false,
      properties: { until: { enum: ['foreground', 'ui_appears', 'ui_disappears'] },
        query: { type: 'string', minLength: 1, maxLength: 256 },
        timeout_ms: { type: 'integer', minimum: 0, maximum: 10000 } }
    });
    expect(JSON.stringify(wait)).not.toMatch(/"(if|then|anyOf|oneOf)":/);
    for (const name of ['click', 'press_key', 'type_text', 'scroll', 'set_value', 'drag', 'perform_secondary_action', 'activate_window']) {
      const schema = tools.find(t => t.name === name)!.inputSchema;
      expect(schema.properties.observe).toMatchObject({ type: 'object', additionalProperties: false,
        properties: { query: { type: 'string' }, role: { type: 'string' }, max_elements: { type: 'integer', maximum: 100 }, wait: wait.properties.wait } });
      expect(JSON.stringify(schema)).not.toMatch(/"(if|then|anyOf|oneOf)":/);
    }
    const scroll = tools.find(t => t.name === 'scroll')!.inputSchema;
    expect(scroll.properties.scrollY.minimum).toBe(-1_200_000);
    expect(scroll.properties.scrollY.maximum).toBe(1_200_000);
    for (const method of WINDOWS_COMPUTER_METHODS) {
      expect(failed(await core('tools/call', { name: method, arguments: {} })), method).toBe(true);
    }
    for (const name of ['observe', 'computer']) {
      expect(failed(await desktop('tools/call', { name, arguments: {} })), name).toBe(true);
    }
  });

  it.skipIf(!IS_WINDOWS)('omits observe from a control-only surface and rejects cached observed input', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ control: true });
    const tools = toolList(await desktop('tools/list'));
    for (const name of ['click', 'press_key', 'type_text', 'scroll', 'set_value', 'drag', 'perform_secondary_action', 'activate_window']) {
      const tool = tools.find(t => t.name === name)!;
      expect(tool.inputSchema.properties).not.toHaveProperty('observe');
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
    const args = { window: { app: 'fixture.exe', id: 1 }, text: 'not sent', observe: {} };
    const direct = await desktop('tools/call', { name: 'type_text', arguments: args });
    expect(failed(direct)).toBe(true);
    expect(JSON.stringify(direct.body)).toMatch(/observe/);
    const config = getConfig();
    const previousAllowance = config.multiAgent.allowUnattributedCalls;
    try {
      // The HTTP fixture has no chat identity; reach nested schema validation.
      config.multiAgent.allowUnattributedCalls = true;
      const nested = await desktop('tools/call', { name: 'exec', arguments: { code: `const r = await tools.type_text(${JSON.stringify(args)}); text(r);` } });
      expect(JSON.stringify(nested.body)).toContain('INVALID_ARGUMENTS');
      expect(JSON.stringify(nested.body)).toMatch(/observe/);
      expect(JSON.stringify(nested.body)).not.toContain('input accepted');
    } finally {
      config.multiAgent.allowUnattributedCalls = previousAllowance;
    }
  });

  it.skipIf(!IS_WINDOWS)('rejects invalid Window2 input over HTTP before native observation or input', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ screen: true, control: true });
    const window = { app: 'fixture.exe', id: 1 };
    for (const [name, args] of [
      ['click', { window: { id: 1 }, x: 1, y: 1 }],
      ['click', { window, element_index: -1 }],
      ['click', { window, mouse_button: 'invalid', x: 1, y: 1 }],
      ['scroll', { window, x: 1, y: 1, scrollX: 0, scrollY: 1_200_001 }],
      ['get_window_state', { window, include_screenshot: false, include_text: false }],
      ['get_window_state', { window, include_screenshot: true, wait: { until: 'foreground' } }],
      ['get_window_state', { window, include_text: false, wait: { until: 'foreground' } }],
      ['get_window_state', { window, wait: { until: 'ui_appears' } }],
      ['get_window_state', { window, wait: { until: 'foreground', query: 'unexpected' } }],
      ['get_window_state', { window, wait: { until: 'foreground', role: 'Button' } }],
      ['type_text', { window, text: 'not sent', observe: { wait: { until: 'ui_appears' } } }],
      ['press_key', { window, key: 'a', observe: { include_screenshot: true } }]
    ] as const) {
      const reply = await desktop('tools/call', { name, arguments: args });
      expect(failed(reply), `${name}: ${textOf(reply)}`).toBe(true);
      expect(textOf(reply)).not.toContain('WINDOW_NOT_FOUND');
    }
    const paste = await desktop('tools/call', { name: 'type_text', arguments: { window, text: 'first\nsecond' } });
    expect(failed(paste)).toBe(true);
    expect(textOf(paste)).toContain('Replace clipboard text permission');
    ctx.caps = withCaps({ control: true });
    const revoked = await desktop('tools/call', { name: 'get_window_state', arguments: { window } });
    expect(failed(revoked)).toBe(true);
    expect(textOf(revoked)).toContain('TOOL_DISABLED');
  });

  it.skipIf(process.platform !== 'darwin')('carries the clipboard actions in the computer schema rather than as tools of their own', async () => {
    ctx.caps = withCaps({ screen: true, control: true, clipboardRead: true, clipboardWrite: true });
    ctx.readOnly = false;
    const schema = JSON.stringify(toolList(await desktop('tools/list')).find((t) => t.name === 'computer'));
    expect(schema).toContain('read_clipboard');
    expect(schema).toContain('write_clipboard');
    expect(schema).toContain('command+v on macOS');
    expect(schema).toContain('ctrl+v on Windows/Linux');
  });

  it.skipIf(process.platform !== 'darwin')('rejects a malformed action before it reaches the desktop', async () => {
    ctx.caps = withCaps({ screen: true, control: true });
    ctx.readOnly = false;
    // No coordinates, so there is nothing to click; this must fail as a tool error
    // rather than being passed on to the helper.
    const reply = await desktop('tools/call', {
      name: 'computer',
      arguments: { actions: [{ type: 'click' }] }
    });
    expect(failed(reply)).toBe(true);
  });

  it.skipIf(process.platform !== 'darwin')('rejects unknown fields inside a desktop action instead of silently dropping them', async () => {
    ctx.caps = withCaps({ control: true });
    ctx.readOnly = false;
    const reply = await desktop('tools/call', {
      name: 'computer',
      arguments: { actions: [{ type: 'wait', ms: 0, typo_that_must_not_be_ignored: true }] }
    });
    expect(failed(reply)).toBe(true);
  });

  it.skipIf(process.platform !== 'darwin')('rejects capture options that would otherwise be silently ignored', async () => {
    ctx.caps = withCaps({ control: true, screen: true });
    ctx.readOnly = false;
    const withoutCapture = await desktop('tools/call', {
      name: 'computer',
      arguments: { actions: [{ type: 'wait', ms: 0 }], captureWindow: 123 }
    });
    expect(failed(withoutCapture)).toBe(true);

    const conflictingTargets = await desktop('tools/call', {
      name: 'computer',
      arguments: {
        actions: [{ type: 'wait', ms: 0 }],
        captureAfter: true,
        captureWindow: 123,
        captureFull: true
      }
    });
    expect(failed(conflictingTargets)).toBe(true);
  });

  it.skipIf(process.platform !== 'darwin')('validates compact computer postconditions and keeps screen permission live', async () => {
    ctx.caps = withCaps({ control: true, screen: true });
    ctx.readOnly = false;
    const malformed = await desktop('tools/call', {
      name: 'computer',
      arguments: { actions: [{ type: 'wait', ms: 0 }], verify: { until: 'foreground' } }
    });
    expect(failed(malformed)).toBe(true);

    ctx.caps = withCaps({ control: true, screen: false });
    const disabled = await desktop('tools/call', {
      name: 'computer',
      arguments: {
        actions: [{ type: 'wait', ms: 0 }],
        verify: { until: 'foreground', window: 123, timeout_ms: 0 }
      }
    });
    expect(failed(disabled)).toBe(true);
    expect(textOf(disabled)).toContain('See the screen');
  });

  it.skipIf(process.platform !== 'darwin')('rejects observe options whose selected view would silently ignore them', async () => {
    ctx.caps = withCaps({ screen: true });
    const strayTimeout = await desktop('tools/call', {
      name: 'observe',
      arguments: { timeout_ms: 100 }
    });
    expect(failed(strayTimeout)).toBe(true);

    const unusedMatch = await desktop('tools/call', {
      name: 'observe',
      arguments: { what: 'active', match: 'Notepad' }
    });
    expect(failed(unusedMatch)).toBe(true);

    const impossibleShot = await desktop('tools/call', {
      name: 'observe',
      arguments: { what: 'ui', screenshot: true }
    });
    expect(failed(impossibleShot)).toBe(true);
  });
});

describe('tool annotations', () => {
  it('keeps connector annotations off copied Codex ToolSpecs', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ read: true, create: true, edit: true, move: true, deleteFile: true, command: true });
    const tools = toolList(await core('tools/list'));
    for (const name of ['view_image', 'apply_patch', 'exec_command', 'write_stdin']) {
      expect(tools.find((tool) => tool.name === name)?.annotations, name).toBeUndefined();
    }
  });

  it('retains annotations on connector-native tools', async () => {
    ctx.sessionTools = true;
    const read = toolList(await core('tools/list')).find((tool) => tool.name === 'read');
    expect(read?.annotations?.readOnlyHint).toBe(true);
    expect(read?.annotations?.destructiveHint).toBe(false);
  });
});

describe('sandbox enforcement through the tool layer', () => {
  const escapes = [
    '/workspace/../private/passwords.txt',
    '/workspace/../../private/passwords.txt',
    '\\workspace\\..\\private\\passwords.txt',
    'C:\\Windows\\System32\\drivers\\etc\\hosts',
    '/private/passwords.txt',
    '/workspace/notes.txt:stream'
  ];

  it('refuses every escape attempt on read', async () => {
    for (const attempt of escapes) {
      const reply = await core('tools/call', { name: 'read', arguments: { paths: [attempt] } });
      const text = textOf(reply);
      // One bad path is a per-path failure rather than a failed call, so the assertion is
      // that the content never arrives — not that the call errored.
      expect(text, attempt).toContain('ERROR');
      expect(text, attempt).not.toContain('hunter2');
    }
  });

  it('accepts a native filesystem path when it is inside an approved root', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: [path.join(approved, 'notes.txt')] }
    });
    expect(reply.body.result?.isError).not.toBe(true);
    expect(textOf(reply)).toContain('note line 1');
    expect(textOf(reply)).toContain('/workspace/notes.txt');
    expect(textOf(reply)).not.toContain(approved);
  });

  it('accepts native filesystem globs through read', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: [path.join(approved, 'src', '**', '*.ts')] }
    });
    expect(reply.body.result?.isError, textOf(reply)).not.toBe(true);
    expect(textOf(reply)).toContain('/workspace/src/app.ts');
    expect(textOf(reply)).toContain('/workspace/src/lib/util.ts');
    expect(textOf(reply)).not.toContain(approved);
  });

  it('accepts a native filesystem search scope through find', async () => {
    ctx.caps = withCaps({ search: true });
    const reply = await core('tools/call', {
      name: 'find',
      arguments: { query: 'helper', mode: 'content', path: path.join(approved, 'src') }
    });
    expect(reply.body.result?.isError, textOf(reply)).not.toBe(true);
    expect(textOf(reply)).toContain('/workspace/src/lib/util.ts');
    expect(textOf(reply)).not.toContain(approved);
  });

  it('accepts a native filesystem image path through view_image', async () => {
    ctx.caps = withCaps({ read: true });
    const reply = await core('tools/call', {
      name: 'view_image',
      arguments: { path: path.join(approved, 'pixel.png') }
    });
    expect(reply.body.result?.isError).not.toBe(true);
    const content = reply.body.result?.content as Array<Record<string, unknown>>;
    expect(content.find((item) => item.type === 'image')?.mimeType).toBe('image/png');
  });

  it('refuses escape attempts on find', async () => {
    ctx.caps = withCaps({ search: true });
    const reply = await core('tools/call', {
      name: 'find',
      arguments: { query: 'hunter2', mode: 'content', path: '/workspace/../private' }
    });
    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).not.toContain('hunter2\n');
  });

  it('refuses to write outside a root even with writes enabled', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ create: true });
    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: addPatch('/workspace/../private/planted.txt', ['x']) }
    });
    expect(reply.body.result?.isError).toBe(true);
    await expect(fs.stat(path.join(outside, 'planted.txt'))).rejects.toThrow();
  });

  it('refuses a relative patch path that climbs out of its base', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ create: true });
    // apply_patch used to join the base onto the path and `posix.normalize` the result
    // before the sandbox ever saw it, which erased the `..` that checkSegment exists to
    // refuse: `/workspace/../private/planted.txt` became a clean `/private/planted.txt`
    // and arrived looking like a path that had always been absolute. Patch paths now get
    // the same treatment as a path handed to read or exec.
    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: addPatch('../private/planted.txt', ['x']) }
    });
    expect(reply.body.result?.isError).toBe(true);
    await expect(fs.stat(path.join(outside, 'planted.txt'))).rejects.toThrow();
  });

  it('does not advertise the retired apply_patch cwd argument', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ create: true });
    const tool = toolList(await core('tools/list')).find((entry) => entry.name === 'apply_patch')!;
    expect(Object.keys(tool.inputSchema.properties)).toEqual(['patch']);
    expect(tool.inputSchema.required).toEqual(['patch']);
    expect(tool.inputSchema.additionalProperties).toBe(false);
  });

  it('does not let a retired cwd field silently rebase relative patch paths', async () => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ create: true });
    await fs.mkdir(path.join(approved, 'nested'), { recursive: true });
    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: addPatch('../escaped.txt', ['x']), cwd: '/workspace/nested' }
    });
    expect(reply.body.result?.isError).toBe(true);
    await expect(fs.stat(path.join(approved, 'escaped.txt'))).rejects.toThrow();
  });

  it('still applies an ordinary relative patch path against its base', async () => {
    // The refusals above must not have been bought by breaking shorthand itself.
    ctx.readOnly = false;
    ctx.caps = withCaps({ create: true });
    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: addPatch('relative-landed.txt', ['x']) }
    });
    expect(reply.body.result?.isError).toBeFalsy();
    expect(await fs.readFile(path.join(approved, 'relative-landed.txt'), 'utf8')).toContain('x');
  });

  it('never reveals a real Windows path', async () => {
    const reply = await core('tools/call', { name: 'read', arguments: { paths: ['/workspace'] } });
    const text = textOf(reply);
    expect(text).toContain('/workspace');
    expect(text).not.toContain(approved);
  });

  it('tells the model the approved roots and the current mode without spending a tool call', async () => {
    // list_roots is gone: the roots are one line of server instructions now, because a
    // round trip every conversation paid before it could do anything was pure overhead.
    const reply = await core('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
    const instructions: string = reply.body.result.instructions ?? '';
    expect(instructions).toContain('/workspace');
    expect(instructions).toContain('local tools are read-only');
  });

  /**
   * Every worked example the model is shown must name a root that exists, and no error may send
   * it after a tool that does not. Both cost a refused call and a retry, and neither is visible
   * from inside the app.
   */
  it('names only live roots and live tools in what the model is shown', async () => {
    const read = toolList(await core('tools/list')).find((tool) => tool.name === 'read')!;
    const paths = String(read.inputSchema.properties.paths.description);
    expect(paths).toContain('/workspace');
    // `/project` is nobody's root; it was a hardcoded example the model could not act on.
    expect(paths).not.toContain('/project');

    // Nor may anything be invented *after* the root. `/workspace/src/main.ts` named a live
    // root and was still a worked example the model could not act on, and a worse one than
    // `/project`: a project-shaped suffix reads as a promise that the root is the project.
    // An approved root is routinely a parent holding several, and reading it the other way
    // is what produced `/<root>/AGENTS.md` for a file one folder deeper — the most repeated
    // read failure in the recorded corpus. What replaces it is the relationship, not another
    // path, so there is nothing left here that can go stale.
    expect(paths).not.toMatch(/\/workspace\/\S+\.\w+/);
    expect(paths).toContain('parent of the project');
    expect(paths).toContain('workdir');

    // list_roots is retired, so no refusal may tell the model to call it. A native path outside
    // every root is the refusal that used to, and it must still name the roots that do exist.
    const refusal = textOf(
      await core('tools/call', { name: 'read', arguments: { paths: [path.join(os.tmpdir(), 'nope.txt')] } })
    );
    expect(refusal).toContain('Approved roots');
    expect(refusal).not.toContain('list_roots');
  });
});

describe('bounded output', () => {
  it('expands a leading relative glob inside the proven chat workspace', async () => {
    const requestId = 'wfr_relative_glob';
    const conversationId = 'conv-relative-glob';
    expect(
      observeRequestCorrelation({
        requestId,
        conversationId,
        sessionId: 'session-relative-glob',
        messageId: 'message-relative-glob',
        tool: 'read',
        observedAt: Date.now()
      })
    ).toBe('stored');
    setWorkspaceFor(`chat:${conversationId}`, {
      virtual: '/workspace/src',
      real: path.join(approved, 'src')
    });

    const reply = await modern(
      'tools/call',
      { name: 'read', arguments: { paths: ['**/*.ts'], start_line: 1, end_line: 1 } },
      { 'x-request-id': `${requestId}/att1` }
    );
    expect(failed(reply)).toBe(false);
    expect(textOf(reply)).toContain('/workspace/src/app.ts');
    expect(textOf(reply)).toContain('/workspace/src/lib/util.ts');
  });

  it('returns only the requested line range', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/notes.txt'], start_line: 3, end_line: 5 }
    });
    const text = textOf(reply);
    expect(text).toContain('note line 3');
    expect(text).toContain('note line 5');
    expect(text).not.toContain('note line 6');
    expect(text).toContain('lines 3-5');
    // The total is unknown after a ranged read, so the model gets a resume point
    // instead of a misleading "of ?".
    expect(text).not.toContain('of ?');
    expect(text).toContain('continue from line 6');
  });

  it('honours a line range across every file it read, and says that it did', async () => {
    // The advertised contract has to match the runtime one, or the model learns the rule
    // from a failed call instead of from the tool list.
    const readTool = toolList(await core('tools/list')).find((tool) => tool.name === 'read')!;
    expect(String(readTool.description)).toMatch(/apply to every file the call resolves to/i);
    expect(String(readTool.description)).toContain('path:12-40');
    expect(String(readTool.inputSchema.properties.start_line.description)).toMatch(/every file/i);
    expect(String(readTool.inputSchema.properties.end_line.description)).toMatch(/every file/i);

    // Refusing this was the single largest source of rejected calls in the recorded
    // sessions, and every one of them was a caller that had already said what it wanted.
    // The original objection was to dropping the range *silently* — so it is applied and
    // announced. What must never come back is a reply that looks like a whole-file read.
    const many = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/notes.txt', '/workspace/src/app.ts'], start_line: 10, end_line: 12 }
    });
    expect(failed(many)).toBe(false);
    const text = textOf(many);
    expect(text).toContain('note line 10');
    expect(text).toContain('note line 12');
    expect(text).not.toContain('note line 9');
    expect(text).not.toContain('note line 13');
    // Announced in the body, and restated by the header of every section.
    expect(text).toMatch(/applied to each of the 2 files/i);
    expect(text).toMatch(/\/workspace\/notes\.txt — lines 10-12/);
    // The property the original refusal existed to protect: a file with nothing in that
    // range says so outright, so a short file can never read as a complete one.
    expect(text).toMatch(/\/workspace\/src\/app\.ts — no lines in that range/);

    // A glob is the usual way one path turns into several, so it must behave identically.
    const glob = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/src/**/*.ts'], start_line: 1, end_line: 1 }
    });
    expect(failed(glob)).toBe(false);
    expect(textOf(glob)).toMatch(/lines 1-1/);

    // One path is still one path: nothing is announced when there was nothing to spread.
    const single = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/notes.txt'], start_line: 10, end_line: 12 }
    });
    expect(textOf(single)).not.toMatch(/applied to each/i);
    expect(textOf(single)).toContain('note line 10');
  });

  it('reports the total when the whole file was read', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/src/app.ts'] }
    });
    const text = textOf(reply);
    expect(text).toContain('lines 1-1 of 1');
    expect(text).not.toContain('continue from line');
  });

  it('returns a whole small file when it fits inside the default read budget', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/notes.txt'] }
    });
    const text = textOf(reply);
    expect(text).toContain('lines 1-50 of 50');
    expect(text).toContain('note line 1');
    expect(text).toContain('note line 50');
    expect(text).not.toContain('truncated');
    expect(text).not.toContain('continue from line');
  });

  it('reads a typical 1,500-line source file whole by default and tells the model not to pre-paginate', async () => {
    const lines = Array.from({ length: 1_500 }, (_, index) =>
      `${String(index + 1).padStart(4, '0')} export const measuredDefaultReadLine = '${'x'.repeat(64)}';`
    );
    await fs.writeFile(path.join(approved, 'long-default-read.ts'), `${lines.join('\n')}\n`, 'utf8');

    const readTool = toolList(await core('tools/list')).find((tool) => tool.name === 'read')!;
    expect(String(readTool.description)).toMatch(/1,500-line source file/i);
    expect(String(readTool.description)).toMatch(/do not pre-paginate/i);

    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/long-default-read.ts'] }
    });
    const text = textOf(reply);
    expect(failed(reply), text).toBe(false);
    expect(text).toContain('lines 1-1500 of 1500');
    expect(text).toContain('1500 export const measuredDefaultReadLine');
    expect(text).not.toContain('continue from line');
  });

  /*
   * The line count is the header's answer to "how long is this file", and a range is exactly when
   * that matters: 3 lines with no denominator cannot be told apart from a whole file. The read
   * counts on past the range to fill it in.
   */
  it('states the file total on a ranged read, so a slice cannot read as the whole file', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/notes.txt'], start_line: 3, end_line: 5 }
    });
    const text = textOf(reply);
    expect(text).toContain('lines 3-5 of 50');
    expect(text).toContain('more lines follow — continue from line 6');
  });

  it('lists a folder one level deep, marking what each entry is', async () => {
    // A folder read is one level and nothing more. Dependency folders are shown here —
    // hiding a directory the user can see in Explorer would be a lie — but nothing
    // descends into them, which is where the cost would actually have been.
    const reply = await core('tools/call', { name: 'read', arguments: { paths: ['/workspace'] } });
    const text = textOf(reply);
    expect(text).toContain('one level');
    expect(text).toContain('d src');
    expect(text).toContain('f notes.txt');
    expect(text).not.toContain('noise.js');
    expect(text).not.toContain('app.ts');
  });

  it('lists the shared folders for the virtual root, where a model naturally starts', async () => {
    // Live on macOS (2026-10-04): "read /" answered only "Path is empty. Use an approved virtual
    // root such as /<root>/file.txt.", so the model had to guess the folder names.
    const reply = await core('tools/call', { name: 'read', arguments: { paths: ['/', '/workspace/notes.txt'] } });
    const text = textOf(reply);
    expect(failed(reply), text).toBe(false);
    expect(text).toContain('--- / — 1 entry, one level ---');
    expect(text).toContain('d workspace');
    expect(text).not.toContain('ERROR');
    expect(text).not.toContain(approved);
  });

  it('validates tool arguments instead of trusting them', async () => {
    const reply = await core('tools/call', { name: 'read', arguments: { paths: [12345] } });
    expect(failed(reply)).toBe(true);
  });

  it('honours max_bytes instead of rejecting or silently ignoring the advertised read budget', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/notes.txt'], max_bytes: 60 }
    });
    expect(failed(reply)).toBe(false);
    expect(textOf(reply)).toContain('continue from line');
    expect(textOf(reply)).not.toContain('note line 50');
  });

  it('rejects a whitespace-only find query instead of walking the workspace for everything', async () => {
    ctx.caps = withCaps({ search: true });
    const reply = await core('tools/call', {
      name: 'find',
      arguments: { query: '   ', mode: 'content' }
    });
    expect(failed(reply)).toBe(true);
  });

  it('fails an exact oversized content search instead of recording an unsearched file as a successful no-match', async () => {
    ctx.caps = withCaps({ search: true });
    const oversized = path.join(approved, 'oversized-search.log');
    const handle = await fs.open(oversized, 'w');
    try {
      await handle.truncate(2 * 1024 * 1024 + 1);
    } finally {
      await handle.close();
    }
    try {
      const reply = await core('tools/call', {
        name: 'find',
        arguments: { query: 'needle', mode: 'content', path: '/workspace/oversized-search.log' }
      });
      expect(failed(reply)).toBe(true);
      expect(textOf(reply)).toContain('File was not searched');
      expect(textOf(reply)).not.toContain('No matches');
    } finally {
      await fs.rm(oversized, { force: true });
    }
  });

  it('rejects find options that the selected mode would silently ignore', async () => {
    ctx.caps = withCaps({ search: true });
    const reply = await core('tools/call', {
      name: 'find',
      arguments: { query: 'notes', mode: 'name', regex: true }
    });
    expect(failed(reply)).toBe(true);
  });

  it('reports a missing file plainly without losing the reads that worked', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/src/app.ts', '/workspace/nope.txt', '/workspace/src/lib/util.ts'] }
    });
    const text = textOf(reply);
    expect(text).toContain('export const name = "app";');
    expect(text).toContain('/workspace/nope.txt — ERROR');
    expect(text).toMatch(/Not found/i);
    expect(text).toContain('export const helper = 1;');
  });

  it('lists the nearest folder that does exist under a missing path', async () => {
    // A file guessed one folder too high was the most repeated read failure in the recorded
    // sessions, and every one of them was followed by a listing call. The listing now rides
    // along with the refusal, from the deepest ancestor that resolved.
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/src/lib/nested/util.ts'] }
    });
    const text = textOf(reply);
    expect(failed(reply)).toBe(true);
    expect(text).toMatch(/Not found/i);
    expect(text).toContain('The nearest existing folder is /workspace/src/lib; it contains: f util.ts');
    const top = await core('tools/call', { name: 'read', arguments: { paths: ['/workspace/lib/util.ts'] } });
    expect(textOf(top)).toMatch(/The nearest existing folder is \/workspace; it contains: .*d src, .*f notes\.txt/);
  });

  it('points a path built under the wrong root at the root it names, and lists nothing else', async () => {
    // 2026-10-12, live: with roots /downloads and /voxelcraft a model read
    // /downloads/.Dev-projects/voxelcraft/shared/adventure.ts. The hint listed the user's Downloads
    // folder, unrelated to the project, instead of naming the file it was after.
    ctx.roots = [{ name: 'downloads', path: outside }, { name: 'workspace', path: approved }];
    const reply = await core('tools/call', { name: 'read', arguments: { paths: ['/downloads/projects/workspace/src/app.ts'] } });
    const text = textOf(reply);
    expect(failed(reply)).toBe(true);
    expect(text).toContain('Did you mean /workspace/src/app.ts?');
    expect(text).not.toContain('passwords.txt');
    expect(text).not.toContain('nearest existing folder');
  });

  it('reads a per-path line range spelled as path:start-end', async () => {
    // Four reads in the recorded sessions asked for several ranges of one file this way and
    // were refused for the colon; the spelling is now the range it was meant to be, and a
    // path without one keeps the call-wide start_line/end_line.
    const reply = await core('tools/call', {
      name: 'read',
      arguments: {
        paths: ['/workspace/notes.txt:3-4', '/workspace/notes.txt:48', '/workspace/src/app.ts'],
        start_line: 1,
        end_line: 1
      }
    });
    const text = textOf(reply);
    expect(failed(reply), text).toBe(false);
    expect(text).toContain('lines 3-4');
    expect(text).toContain('note line 3');
    expect(text).toContain('note line 4');
    expect(text).not.toMatch(/^5	note line 5$/m);
    expect(text).toContain('note line 48');
    expect(text).toContain('note line 50');
    expect(text).not.toContain('note line 47');
    expect(text).toContain('export const name = "app";');
    expect(text).not.toContain('applied to each of');
    const backwards = await core('tools/call', { name: 'read', arguments: { paths: ['/workspace/notes.txt:9-3'] } });
    expect(failed(backwards)).toBe(true);
  });

  it('fails when every explicit read target failed, while keeping partial multi-read useful', async () => {
    const allMissing = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/nope-a.txt', '/workspace/nope-b.txt'] }
    });
    expect(failed(allMissing)).toBe(true);
    expect(textOf(allMissing)).toContain('/workspace/nope-a.txt — ERROR');
    expect(textOf(allMissing)).toContain('/workspace/nope-b.txt — ERROR');

    const partial = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/src/app.ts', '/workspace/nope.txt'] }
    });
    expect(failed(partial)).toBe(false);
    expect(textOf(partial)).toContain('export const name = "app";');
    expect(textOf(partial)).toContain('/workspace/nope.txt — ERROR');
  });

  it('reads several files in one call', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/src/app.ts', '/workspace/src/lib/util.ts'] }
    });
    expect(reply.body.result?.isError).toBeFalsy();
    expect(textOf(reply)).toContain('export const name = "app";');
    expect(textOf(reply)).toContain('export const helper = 1;');
  });

  it('bounds line-number expansion inside the advertised read payload budget', async () => {
    const target = path.join(approved, 'many-empty-lines.txt');
    await fs.writeFile(target, '\n'.repeat(90_000));
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/many-empty-lines.txt'], max_bytes: 64 * 1024 }
    });
    const text = textOf(reply);
    expect(failed(reply)).toBe(false);
    // Raw bytes are cheap here; decimal line-number prefixes are not. The old path enforced
    // max_bytes before numbering and could turn a 64 KiB slice into hundreds of KiB on the wire.
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(72 * 1024);
    expect(text).toContain('output cap reached');
  });

  it('renders an empty logical line instead of mistaking it for no line in the range', async () => {
    await fs.writeFile(path.join(approved, 'leading-empty-line.txt'), '\nsecond\n');
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/leading-empty-line.txt'], start_line: 1, end_line: 1 }
    });
    const text = textOf(reply);
    expect(failed(reply)).toBe(false);
    expect(text).toMatch(/\n1\t(?:\n|$)/);
    expect(text).toContain('lines 1-1 of 2');
  });

  const GLOB_SCAN_TEST_TIMEOUT_MS = 120_000;
  // Creating 5,000 files and removing them again takes 3 to 7 seconds on the hosted Windows runner (38 passing CI runs on
  // 2026-12-12 and 13; one took 21 s). In one run the file system stalled for over 30 s twice in a row, so the default 30 s
  // limit and its one retry both timed out while the rerun passed in 4.9 s. The scan itself is not slow: the limit is for
  // the setup and cleanup, so this one test gets more room than the default.
  it('reports an exhausted glob scan instead of claiming there were no matches', async () => {
    const broad = path.join(approved, 'glob-scan-cap');
    await fs.mkdir(broad, { recursive: true });
    try {
      // `walkFiles` is capped at 5,000 examined entries. Put the only matching file after that
      // boundary lexically so the old adapter dropped walk.truncated and lied with "no matches".
      for (let start = 0; start < 5_000; start += 200) {
        await Promise.all(
          Array.from({ length: Math.min(200, 5_000 - start) }, (_, offset) =>
            fs.writeFile(path.join(broad, `${String(start + offset).padStart(5, '0')}.txt`), '')
          )
        );
      }
      await fs.writeFile(path.join(broad, 'zzzzz.needle.ts'), 'export const needle = true;\n');

      const reply = await core('tools/call', {
        name: 'read',
        arguments: { paths: ['/workspace/glob-scan-cap/**/*.needle.ts'] }
      });
      const text = textOf(reply);
      expect(failed(reply)).toBe(false);
      expect(text).toContain('glob scan stopped after 5000 entries');
      expect(text).not.toContain(': no matches');
    } finally {
      await fs.rm(broad, { recursive: true, force: true });
    }
  }, GLOB_SCAN_TEST_TIMEOUT_MS);

  it('does not call an exactly-full glob result truncated until a 21st match actually exists', async () => {
    const folder = path.join(approved, 'exact-glob-cap');
    await fs.mkdir(folder, { recursive: true });
    for (let index = 0; index < 20; index++) {
      await fs.writeFile(path.join(folder, `match-${String(index).padStart(2, '0')}.ts`), `export const n = ${index};\n`);
    }

    const exact = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/exact-glob-cap/*.ts'] }
    });
    expect(failed(exact)).toBe(false);
    expect(textOf(exact)).not.toContain('more than 20 matches');

    await fs.writeFile(path.join(folder, 'match-20.ts'), 'export const n = 20;\n');
    const overflow = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/exact-glob-cap/*.ts'] }
    });
    expect(failed(overflow)).toBe(false);
    expect(textOf(overflow)).toContain('more than 20 matches');
  });

  it('expands a glob rather than making the model list the files itself', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/src/**/*.ts'] }
    });
    const text = textOf(reply);
    expect(text).toContain('export const name = "app";');
    expect(text).toContain('export const helper = 1;');
  });

  it('says so when a glob matches nothing instead of failing the call', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/**/*.nothing'] }
    });
    expect(reply.body.result?.isError).toBeFalsy();
    expect(textOf(reply)).toContain('no matches');
  });
});

describe('apply_patch', () => {
  beforeEach(() => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ create: true, edit: true, move: true, deleteFile: true });
  });

  it.each([true, false])('returns mismatch guidance with source excerpts only under Read permission (%s)', async read => {
    ctx.caps = withCaps({ read, edit: true });
    const original = 'uniqueAnchor();\nactualSourceOnly();\n';
    await fs.writeFile(path.join(approved, 'diagnostic.txt'), original);
    await fs.writeFile(path.join(approved, 'unchanged.txt'), 'before\n');
    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: [
        '*** Begin Patch', '*** Update File: /workspace/unchanged.txt', '@@', '-before', '+after',
        '*** Update File: /workspace/diagnostic.txt', '@@', ' uniqueAnchor();', '-guessedSource();', '+replacement();',
        '*** End Patch'
      ].join('\n') }
    });
    expect(reply.body.result?.isError).toBe(true);
    const text = textOf(reply);
    expect(text).toContain('Use the current file text as patch context');
    expect(text).toContain('/workspace/diagnostic.txt');
    expect(text).not.toContain(approved);
    expect(text.includes('actualSourceOnly();')).toBe(read);
    expect(text.includes('Source excerpt from the patch verification snapshot')).toBe(read);
    expect(await fs.readFile(path.join(approved, 'diagnostic.txt'), 'utf8')).toBe(original);
    expect(await fs.readFile(path.join(approved, 'unchanged.txt'), 'utf8')).toBe('before\n');
  });

  it('resolves later hunks against files created earlier in the same patch', async () => {
    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: {
        patch: [
          '*** Begin Patch',
          '*** Add File: /workspace/fresh-sequential.ts',
          '+const fresh = 1;',
          '*** Update File: /workspace/fresh-sequential.ts',
          '@@',
          '-const fresh = 1;',
          '+const fresh = 2;',
          '*** End Patch'
        ].join('\n')
      }
    });
    expect(reply.body.result?.isError, textOf(reply)).toBeFalsy();
    expect(await fs.readFile(path.join(approved, 'fresh-sequential.ts'), 'utf8')).toBe('const fresh = 2;\n');
  });

  it('keeps a file\'s own line endings when it edits it', async () => {
    // The upstream default split a CRLF file on LF only: lines outside the hunk kept their CR,
    // and the hunk's context and new lines lost it, so one edit left a Windows file mixed.
    await fs.writeFile(path.join(approved, 'run.bat'), '@echo off\r\necho one\r\necho two\r\necho three\r\n');
    await fs.writeFile(path.join(approved, 'unix.txt'), 'alpha\nbeta\ngamma');
    const edited = await core('tools/call', {
      name: 'apply_patch',
      arguments: {
        patch: [
          '*** Begin Patch',
          '*** Update File: /workspace/run.bat', '@@', ' echo one', '-echo two', '+echo TWO', '+echo extra', ' echo three',
          '*** Update File: /workspace/unix.txt', '@@', ' alpha', '-beta', '+BETA',
          '*** End Patch'
        ].join('\n')
      }
    });
    expect(edited.body.result?.isError).toBeFalsy();
    expect(await fs.readFile(path.join(approved, 'run.bat'), 'utf8')).toBe('@echo off\r\necho one\r\necho TWO\r\necho extra\r\necho three\r\n');
    expect(await fs.readFile(path.join(approved, 'unix.txt'), 'utf8')).toBe('alpha\nBETA\ngamma\n');
  });

  it('adds, updates, moves and deletes through one tool', async () => {
    const added = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: addPatch('/workspace/scratch.txt', ['first', 'second']) }
    });
    expect(added.body.result?.isError).toBeFalsy();
    expect(textOf(added)).toContain('A /workspace/scratch.txt');

    const edited = await core('tools/call', {
      name: 'apply_patch',
      arguments: {
        patch: ['*** Begin Patch', '*** Update File: /workspace/scratch.txt', '@@', '-second', '+SECOND', '*** End Patch'].join('\n')
      }
    });
    expect(edited.body.result?.isError).toBeFalsy();
    expect(await fs.readFile(path.join(approved, 'scratch.txt'), 'utf8')).toContain('SECOND');

    const moved = await core('tools/call', {
      name: 'apply_patch',
      arguments: {
        patch: [
          '*** Begin Patch',
          '*** Update File: /workspace/scratch.txt',
          '*** Move to: /workspace/moved.txt',
          '@@',
          ' SECOND',
          '*** End Patch'
        ].join('\n')
      }
    });
    expect(moved.body.result?.isError).toBeFalsy();
    await expect(fs.stat(path.join(approved, 'scratch.txt'))).rejects.toThrow();

    const deleted = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: ['*** Begin Patch', '*** Delete File: /workspace/moved.txt', '*** End Patch'].join('\n') }
    });
    expect(deleted.body.result?.isError).toBeFalsy();
    await expect(fs.stat(path.join(approved, 'moved.txt'))).rejects.toThrow();
  });

  // Current Codex rejects an entirely empty Update hunk, so a pure rename carries one
  // context-only line. That line changes no content and must not quietly require Edit.
  it('renames without Edit, and still refuses to rewrite content', async () => {
    const source = path.join(approved, 'rename-me.txt');
    const occupied = path.join(approved, 'rename-occupied.txt');
    // A move-only permission must preserve bytes. The default Codex update mode normalizes
    // CRLF to LF, so this catches an implementation that performs a text rewrite just to rename.
    await fs.writeFile(source, 'keep this\r\n', 'utf8');
    await fs.writeFile(occupied, `do not replace${String.fromCharCode(10)}`, 'utf8');
    ctx.caps = withCaps({ move: true, edit: false });

    const overwrite = await core('tools/call', {
      name: 'apply_patch',
      arguments: {
        patch: [
          '*** Begin Patch',
          '*** Update File: /workspace/rename-me.txt',
          '*** Move to: /workspace/rename-occupied.txt',
          '@@',
          ' keep this',
          '*** End Patch'
        ].join(String.fromCharCode(10))
      }
    });
    expect(overwrite.body.result?.isError).toBe(true);
    expect(textOf(overwrite)).toContain('Edit files is disabled');
    expect(await fs.readFile(source, 'utf8')).toContain('keep this');
    expect(await fs.readFile(occupied, 'utf8')).toContain('do not replace');

    const moved = await core('tools/call', {
      name: 'apply_patch',
      arguments: {
        patch: [
          '*** Begin Patch',
          '*** Update File: /workspace/rename-me.txt',
          '*** Move to: /workspace/renamed.txt',
          '@@',
          ' keep this',
          '*** End Patch'
        ].join(String.fromCharCode(10))
      }
    });
    expect(moved.body.result?.isError, textOf(moved)).toBeFalsy();
    expect(await fs.readFile(path.join(approved, 'renamed.txt'), 'utf8')).toBe('keep this\r\n');

    const rewritten = await core('tools/call', {
      name: 'apply_patch',
      arguments: {
        patch: [
          '*** Begin Patch',
          '*** Update File: /workspace/renamed.txt',
          '*** Move to: /workspace/renamed-again.txt',
          '@@',
          '-keep this',
          '+changed',
          '*** End Patch'
        ].join(String.fromCharCode(10))
      }
    });
    expect(rewritten.body.result?.isError).toBe(true);
    expect(textOf(rewritten)).toContain('TOOL_DISABLED');
    expect(await fs.readFile(path.join(approved, 'renamed.txt'), 'utf8')).toBe('keep this\r\n');
  });

  it('rejects an empty move-only Update hunk, matching current Codex', async () => {
    const source = path.join(approved, 'empty-move-source.txt');
    const target = path.join(approved, 'empty-move-target.txt');
    await fs.writeFile(source, 'keep this\n', 'utf8');

    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: {
        patch: [
          '*** Begin Patch',
          '*** Update File: /workspace/empty-move-source.txt',
          '*** Move to: /workspace/empty-move-target.txt',
          '*** End Patch'
        ].join('\n')
      }
    });

    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Update file hunk for path '/workspace/empty-move-source.txt' is empty");
    expect(await fs.readFile(source, 'utf8')).toBe('keep this\n');
    await expect(fs.stat(target)).rejects.toThrow();
  });

  it('changes several files in one atomic patch', async () => {
    const a = path.join(approved, 'batch-a.txt');
    const b = path.join(approved, 'batch-b.txt');
    await fs.writeFile(a, 'alpha\n', 'utf8');
    await fs.writeFile(b, 'beta\n', 'utf8');

    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: {
        patch: [
          '*** Begin Patch',
          '*** Update File: /workspace/batch-a.txt',
          '@@',
          '-alpha',
          '+ALPHA',
          '*** Update File: /workspace/batch-b.txt',
          '@@',
          '-beta',
          '+BETA',
          '*** End Patch'
        ].join('\n')
      }
    });
    expect(reply.body.result?.isError).toBeFalsy();
    expect(textOf(reply)).toContain('Success. Updated the following files:');
    expect(textOf(reply)).toContain('M /workspace/batch-a.txt');
    expect(textOf(reply)).toContain('M /workspace/batch-b.txt');
    expect(await fs.readFile(a, 'utf8')).toBe('ALPHA\n');
    expect(await fs.readFile(b, 'utf8')).toBe('BETA\n');
  });

  it.runIf(IS_WINDOWS)('rolls back earlier files when a later commit fails after verification', async () => {
    const a = path.join(approved, 'batch-runtime-fail-a.txt');
    const b = path.join(approved, 'batch-runtime-fail-b.txt');
    await fs.writeFile(a, 'alpha\n', 'utf8');
    await fs.writeFile(b, 'beta\n', 'utf8');
    // Read-only is ideal here: verification and patch matching can still read B, so the failure
    // occurs only at the second runtime write, after A has already committed in raw Codex.
    await fs.chmod(b, 0o444);
    try {
      const reply = await core('tools/call', {
        name: 'apply_patch',
        arguments: {
          patch: [
            '*** Begin Patch',
            '*** Update File: /workspace/batch-runtime-fail-a.txt',
            '@@',
            '-alpha',
            '+ALPHA',
            '*** Update File: /workspace/batch-runtime-fail-b.txt',
            '@@',
            '-beta',
            '+BETA',
            '*** End Patch'
          ].join('\n')
        }
      });
      expect(reply.body.result?.isError).toBe(true);
      expect(textOf(reply)).toContain('rolled back');
      expect(await fs.readFile(a, 'utf8')).toBe('alpha\n');
      expect(await fs.readFile(b, 'utf8')).toBe('beta\n');
    } finally {
      await fs.chmod(b, 0o666).catch(() => undefined);
    }
  });

  it('leaves every target untouched when one hunk in the patch does not apply', async () => {
    const a = path.join(approved, 'batch-fail-a.txt');
    const b = path.join(approved, 'batch-fail-b.txt');
    await fs.writeFile(a, 'alpha\n', 'utf8');
    await fs.writeFile(b, 'beta\n', 'utf8');

    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: {
        patch: [
          '*** Begin Patch',
          '*** Update File: /workspace/batch-fail-a.txt',
          '@@',
          '-alpha',
          '+ALPHA',
          '*** Update File: /workspace/batch-fail-b.txt',
          '@@',
          '-missing',
          '+BETA',
          '*** End Patch'
        ].join('\n')
      }
    });
    expect(reply.body.result?.isError).toBe(true);
    expect(await fs.readFile(a, 'utf8')).toBe('alpha\n');
    expect(await fs.readFile(b, 'utf8')).toBe('beta\n');
  });

  it('matches Codex Add File semantics and overwrites an existing file', async () => {
    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: addPatch('/workspace/notes.txt', ['clobbered']) }
    });
    expect(reply.body.result?.isError, textOf(reply)).toBeFalsy();
    expect(await fs.readFile(path.join(approved, 'notes.txt'), 'utf8')).toBe('clobbered\n');
  });

  it('names the problem when the patch itself is malformed', async () => {
    const reply = await core('tools/call', {
      name: 'apply_patch',
      arguments: { patch: 'just some text' }
    });
    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("invalid patch: The first line of the patch must be '*** Begin Patch'");
  });

  it('rejects hidden environment selection in this single-environment adapter like Codex', async () => {
    const patch = [
      '*** Begin Patch',
      '*** Environment ID: other',
      '*** Add File: env-selected.txt',
      '+should-not-land',
      '*** End Patch'
    ].join('\n');
    const reply = await core('tools/call', { name: 'apply_patch', arguments: { patch } });
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result.content[0]).toEqual({ type: 'text', text: 'apply_patch environment selection is unavailable for this turn' });
    await expect(fs.stat(path.join(approved, 'env-selected.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps Codex apply_patch output shape for a huge rewrite', async () => {
    const before = Array.from({ length: 1600 }, (_, index) => `old-${index}`);
    await fs.writeFile(path.join(approved, 'rewrite.txt'), `${before.join('\n')}\n`, 'utf8');
    const hunk = [
      '*** Begin Patch',
      '*** Update File: /workspace/rewrite.txt',
      '@@',
      ...before.map((line) => `-${line}`),
      ...before.map((_, index) => `+new-${index}`),
      '*** End Patch'
    ].join('\n');

    const reply = await core('tools/call', { name: 'apply_patch', arguments: { patch: hunk } });
    expect(reply.body.result?.isError, textOf(reply)).toBeFalsy();
    expect(textOf(reply)).toContain('Exit code: 0');
    expect(textOf(reply)).toContain('Success. Updated the following files:');
    expect(textOf(reply)).toContain('M /workspace/rewrite.txt');
    expect(textOf(reply)).not.toContain('(~+');
  });

  it('returns a small image without applying the text-section byte default', async () => {
    const reply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/pixel.png'] }
    });
    expect(textOf(reply)).not.toContain('image is too large to return');
    const content = reply.body.result?.content as Array<Record<string, unknown>>;
    expect(content.some((item) => item.type === 'image')).toBe(true);
  });

  it('uses a separate bounded image budget so ordinary screenshots work through read', async () => {
    const target = path.join(approved, 'large-noise.png');
    await sharp(randomBytes(512 * 512 * 4), { raw: { width: 512, height: 512, channels: 4 } })
      .png({ compressionLevel: 0 })
      .toFile(target);

    const readReply = await core('tools/call', {
      name: 'read',
      arguments: { paths: ['/workspace/large-noise.png'] }
    });
    expect(readReply.body.result?.isError, textOf(readReply)).not.toBe(true);

    const imageReply = await core('tools/call', {
      name: 'view_image',
      arguments: { path: '/workspace/large-noise.png' }
    });
    expect(imageReply.body.result?.isError, textOf(imageReply)).not.toBe(true);
    expect((imageReply.body.result?.content as Array<{ type: string }>).some((item) => item.type === 'image')).toBe(true);
    expect(readReply.body.result?.content.filter((item: any) => item.type === 'image'))
      .toEqual(imageReply.body.result?.content.filter((item: any) => item.type === 'image'));

    const batch = await core('tools/call', { name: 'read', arguments: {
      paths: [...Array(5).fill('/workspace/large-noise.png'), '/workspace/pixel.png']
    } });
    expect(batch.body.result?.content.filter((item: any) => item.type === 'image')).toHaveLength(4);
    expect(textOf(batch)).toContain('image output cap');

    await sharp(randomBytes(1500 * 1000 * 4), { raw: { width: 1500, height: 1000, channels: 4 } })
      .png({ compressionLevel: 0 }).toFile(path.join(approved, 'image-budget.png'));
    const bytes = await core('tools/call', { name: 'read', arguments: {
      paths: ['/workspace/image-budget.png', '/workspace/image-budget.png', '/workspace/pixel.png']
    } });
    const emitted = bytes.body.result?.content.filter((item: any) => item.type === 'image');
    expect(emitted).toHaveLength(2); // The refused large second file cannot suppress a later fitting image.
    expect(emitted.reduce((n: number, item: any) => n + item.data.length, 0)).toBeLessThanOrEqual(12 * 1024 * 1024);
    expect(textOf(bytes)).toContain('image output cap');
  });

  it('accepts a native filesystem path inside apply_patch', async () => {
    const target = path.join(approved, 'native-patch.txt');
    const patch = [
      '*** Begin Patch',
      `*** Add File: ${target}`,
      '+native-patch-ok',
      '*** End Patch'
    ].join('\n');
    const reply = await core('tools/call', { name: 'apply_patch', arguments: { patch } });
    expect(reply.body.result?.isError, textOf(reply)).toBeFalsy();
    expect(await fs.readFile(target, 'utf8')).toBe('native-patch-ok\n');
    expect(textOf(reply)).toContain('A /workspace/native-patch.txt');
    expect(textOf(reply)).not.toContain(approved);
  });

  it('normalizes native filesystem update, move and delete paths inside apply_patch', async () => {
    const source = path.join(approved, 'native-patch-source.txt');
    const moved = path.join(approved, 'native-patch-moved.txt');
    await fs.writeFile(source, 'before\n', 'utf8');

    const movePatch = [
      '*** Begin Patch',
      `*** Update File: ${source}`,
      `*** Move to: ${moved}`,
      '@@',
      '-before',
      '+after',
      '*** End Patch'
    ].join('\n');
    const movedReply = await core('tools/call', { name: 'apply_patch', arguments: { patch: movePatch } });
    expect(movedReply.body.result?.isError, textOf(movedReply)).toBeFalsy();
    await expect(fs.stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(moved, 'utf8')).toBe('after\n');
    expect(textOf(movedReply)).toContain('/workspace/native-patch-moved.txt');
    expect(textOf(movedReply)).not.toContain(approved);

    const deletePatch = ['*** Begin Patch', `*** Delete File: ${moved}`, '*** End Patch'].join('\n');
    const deletedReply = await core('tools/call', { name: 'apply_patch', arguments: { patch: deletePatch } });
    expect(deletedReply.body.result?.isError, textOf(deletedReply)).toBeFalsy();
    await expect(fs.stat(moved)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(textOf(deletedReply)).toContain('D /workspace/native-patch-moved.txt');
    expect(textOf(deletedReply)).not.toContain(approved);
  });

  it('does not leak the resolved real path when apply_patch fails after validation', async () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: /workspace/notes.txt/child.txt',
      '+cannot-land-under-a-file',
      '*** End Patch'
    ].join('\n');
    const reply = await core('tools/call', { name: 'apply_patch', arguments: { patch } });
    expect(reply.body.result?.isError).toBe(true);
    // The host errno text differs here: Windows can retain the safe virtual spelling while
    // POSIX reports ENOTDIR without a path. The invariant is that neither form leaks `approved`.
    expect(textOf(reply)).toMatch(/\/workspace\/notes\.txt\/child\.txt|Filesystem error \(ENOTDIR\)/);
    expect(textOf(reply)).not.toContain(approved);
  });
});

describe('exec_command and write_stdin', () => {
  beforeEach(() => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ command: true });
    getConfig().commandAllowlist = { enabled: false, mode: 'allow', rules: [] };
  });

  it('enforces the same optional policy at the shared handler before process launch', async () => {
    const command = IS_WINDOWS ? 'Write-Output allowlist-ok' : "printf '%s\\n' allowlist-ok";
    getConfig().commandAllowlist = { enabled: true, mode: 'allow', rules: [command] };
    const allowed = await core('tools/call', {
      name: 'exec_command', arguments: { cmd: command, workdir: '/workspace', yield_time_ms: 5_000 }
    });
    expect(failed(allowed), textOf(allowed)).toBe(false);
    expect(textOf(allowed)).toContain('allowlist-ok');

    const launch = vi.spyOn(unifiedExecManager, 'execCommand');
    const denied = await core('tools/call', {
      name: 'exec_command', arguments: { cmd: IS_WINDOWS ? 'Write-Output denied' : 'printf denied', workdir: '/workspace' }
    });
    expect(failed(denied)).toBe(true);
    expect(textOf(denied)).toContain('COMMAND_NOT_ALLOWED');
    expect(textOf(denied)).toContain('No command was run');
    expect(launch).not.toHaveBeenCalled();
    launch.mockRestore();
  });

  it('preflights a complete batch before launching its allowed first command', async () => {
    getConfig().commandAllowlist = { enabled: true, mode: 'allow', rules: ['git status'] };
    const launch = vi.spyOn(unifiedExecManager, 'execCommand');
    const denied = await core('tools/call', {
      name: 'exec_command', arguments: { cmds: ['git status', 'git diff'], workdir: '/workspace' }
    });
    expect(failed(denied)).toBe(true);
    expect(textOf(denied)).toContain('in command 2');
    expect(launch).not.toHaveBeenCalled();
    launch.mockRestore();
  });

  it('preflights a complete denylist batch before launching its allowed first command', async () => {
    getConfig().commandAllowlist = { enabled: true, mode: 'deny', rules: ['git diff *'] };
    const launch = vi.spyOn(unifiedExecManager, 'execCommand');
    const denied = await core('tools/call', {
      name: 'exec_command', arguments: { cmds: ['git status', 'git diff --stat'], workdir: '/workspace' }
    });
    expect(failed(denied)).toBe(true);
    expect(textOf(denied)).toContain('in command 2');
    expect(textOf(denied)).toContain('matched a deny rule');
    expect(launch).not.toHaveBeenCalled();
    launch.mockRestore();
  });

  it.runIf(IS_WINDOWS)('rejects normalization argument drift before launch in both policy modes', async () => {
    const raw = 'Write-Output parity';
    const normalize = vi.spyOn(execHints, 'normalizeShellCommand').mockReturnValue({
      cmd: 'Write-Output parity changed',
      notes: []
    });
    const launch = vi.spyOn(unifiedExecManager, 'execCommand');
    try {
      for (const commandAllowlist of [
        { enabled: true, mode: 'allow' as const, rules: [raw] },
        { enabled: true, mode: 'deny' as const, rules: ['git status'] }
      ]) {
        getConfig().commandAllowlist = commandAllowlist;
        const denied = await core('tools/call', {
          name: 'exec_command', arguments: { cmd: raw, workdir: '/workspace' }
        });
        expect(failed(denied)).toBe(true);
        expect(textOf(denied)).toContain('command normalization changed the authorized argument list');
      }
      expect(launch).not.toHaveBeenCalled();
    } finally {
      normalize.mockRestore();
      launch.mockRestore();
    }
  });

  it('checks policy before intercepted apply_patch can mutate a file', async () => {
    getConfig().commandAllowlist = { enabled: true, mode: 'allow', rules: ['git status'] };
    const target = path.join(approved, 'allowlist-intercept.txt');
    const patch = ['*** Begin Patch', '*** Add File: allowlist-intercept.txt', '+must-not-land', '*** End Patch'].join('\n');
    const denied = await core('tools/call', {
      name: 'exec_command', arguments: { cmd: `apply_patch <<'PATCH'\n${patch}\nPATCH`, workdir: '/workspace' }
    });
    expect(failed(denied)).toBe(true);
    expect(textOf(denied)).toContain('COMMAND_NOT_ALLOWED');
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses an approved virtual path in opaque shell text instead of running against the drive root', async () => {
    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: { cmd: 'type /workspace/notes.txt', workdir: '/workspace' }
    });

    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toContain('INVALID_COMMAND_PATH');
    expect(textOf(reply)).toContain('/workspace/notes.txt');
    expect(textOf(reply)).toMatch(/relative path|native filesystem path/i);
    expect(textOf(reply)).toContain('No command was run');
  });

  it('intercepts explicit apply_patch shell invocations through the Codex patch runtime', async () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: intercepted.txt',
      '+intercepted-ok',
      '*** End Patch'
    ].join('\n');
    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: `apply_patch <<'PATCH'\n${patch}\nPATCH`,
        workdir: '/workspace'
      }
    });

    expect(reply.body.result?.isError, textOf(reply)).toBeFalsy();
    expect(textOf(reply)).toContain('Wall time: 0.0000 seconds');
    expect(textOf(reply)).toContain('Exit code: 0');
    expect(textOf(reply)).toContain('A intercepted.txt');
    expect(await fs.readFile(path.join(approved, 'intercepted.txt'), 'utf8')).toBe('intercepted-ok\n');
    expect(reply.body.result?.structuredContent).toMatchObject({
      wall_time_seconds: 0,
      output: expect.stringContaining('Success. Updated the following files:')
    });
    expect(reply.body.result?.structuredContent).not.toHaveProperty('exit_code');
    expect(reply.body.result?.structuredContent).not.toHaveProperty('session_id');
  });

  it('applies intercepted cd workdir exactly once', async () => {
    await fs.mkdir(path.join(approved, 'nested'), { recursive: true });
    const patch = [
      '*** Begin Patch',
      '*** Add File: from-cd.txt',
      '+nested-ok',
      '*** End Patch'
    ].join('\n');
    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: `cd nested && apply_patch <<'PATCH'\n${patch}\nPATCH`,
        workdir: '/workspace'
      }
    });

    expect(reply.body.result?.isError, textOf(reply)).toBeFalsy();
    expect(await fs.readFile(path.join(approved, 'nested', 'from-cd.txt'), 'utf8')).toBe('nested-ok\n');
    await expect(fs.stat(path.join(approved, 'nested', 'nested', 'from-cd.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a raw patch body passed as command with Codex implicit-invocation wording', async () => {
    const patch = ['*** Begin Patch', '*** Add File: implicit.txt', '+nope', '*** End Patch'].join('\n');
    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: { cmd: patch, workdir: '/workspace' }
    });
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result.content[0]).toEqual({ type: 'text', text:
      'apply_patch verification failed: patch detected without explicit call to apply_patch. Rerun as ["apply_patch", "<patch>"]'
    });
    await expect(fs.stat(path.join(approved, 'implicit.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not intercept through a missing cd target that the shell would have rejected', async () => {
    const missing = path.join(approved, 'missing-intercept-cwd');
    const patch = [
      '*** Begin Patch',
      '*** Add File: landed.txt',
      '+must-not-land',
      '*** End Patch'
    ].join('\n');
    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: `cd missing-intercept-cwd && apply_patch <<'PATCH'\n${patch}\nPATCH`,
        workdir: '/workspace'
      }
    });

    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toMatch(/not found/i);
    await expect(fs.stat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('accepts a native filesystem workdir inside an approved root', async () => {
    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: IS_WINDOWS ? 'Write-Output native-workdir-ok' : "printf '%s\\n' native-workdir-ok",
        workdir: approved,
        yield_time_ms: 5_000
      }
    });
    expect(reply.body.result?.isError).not.toBe(true);
    expect(textOf(reply)).toContain('native-workdir-ok');
  });

  it('uses the shared scrubbed child environment and exposes bundled ripgrep', async () => {
    // Unified exec used to construct a second, almost-identical environment instead of using
    // childEnv(). That copy missed the secret scrubber and the bundled-rg PATH prefix. Both are
    // contract properties, not implementation details: model-run commands must never inherit a
    // connector credential, and `rg` is a runtime the app deliberately ships for those commands.
    const heldSecret = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-must-never-reach-exec-command';
    try {
      const secret = await core('tools/call', {
        name: 'exec_command',
        arguments: {
          cmd: IS_WINDOWS
            ? "if ($env:OPENAI_API_KEY) { Write-Output 'LEAKED' } else { Write-Output 'SCRUBBED' }"
            : "if [ -n \"${OPENAI_API_KEY:-}\" ]; then printf '%s\\n' LEAKED; else printf '%s\\n' SCRUBBED; fi",
          workdir: '/workspace',
          yield_time_ms: 5_000
        }
      });
      expect(failed(secret), textOf(secret)).toBe(false);
      expect(textOf(secret)).toContain('SCRUBBED');
      expect(textOf(secret)).not.toContain('LEAKED');
    } finally {
      if (heldSecret === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = heldSecret;
    }

    const bundled = locateRipgrep();
    if (!bundled) return;
    const rg = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: IS_WINDOWS
          ? "Get-Command rg -CommandType Application | Select-Object -First 1 -ExpandProperty Source"
          : 'command -v rg',
        workdir: '/workspace',
        yield_time_ms: 5_000
      }
    });
    expect(failed(rg), textOf(rg)).toBe(false);
    expect(textOf(rg).toLowerCase()).toContain(bundled.toLowerCase());
  });

  it.runIf(IS_WINDOWS)('binds bare PowerShell rg to the bundled binary instead of a shadowing function', async () => {
    const bundled = locateRipgrep();
    if (!bundled) return;
    await fs.writeFile(path.join(approved, 'rg-shadow-target.txt'), 'needle-from-real-ripgrep\n', 'utf8');

    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        // A profile function is the live failure mode; defining it inline makes the regression
        // deterministic without touching the user's real PowerShell profile. The app's `rg`
        // contract is the bundled runtime, so this function must never receive the invocation.
        cmd: "function rg { Write-Output 'SHADOWED-RG'; exit 17 }; rg -n needle-from-real-ripgrep rg-shadow-target.txt",
        workdir: '/workspace',
        yield_time_ms: 5_000
      }
    });

    expect(failed(reply), textOf(reply)).toBe(false);
    expect(textOf(reply)).toContain('needle-from-real-ripgrep');
    expect(textOf(reply)).not.toContain('SHADOWED-RG');
    expect(reply.body.result?.structuredContent?.exit_code).toBe(0);
  });

  it.runIf(IS_WINDOWS)('expands a glob for the bundled ripgrep it just bound the command to', async () => {
    // Binding and expanding are two rewrites of the same command and they were composed in
    // the order that cancels one out: binding turns the leading `rg` into `& '<path>'`, which
    // the normalizer no longer recognises as ripgrep, so every ordinary `rg pattern *.txt`
    // went out with the asterisk still in it. Both halves had unit tests and both passed —
    // they were only ever called separately. This is the pair, through the real tool.
    const bundled = locateRipgrep();
    if (!bundled) return;
    await fs.writeFile(path.join(approved, 'glob-one.rgtxt'), 'needle-through-the-glob\n', 'utf8');
    await fs.writeFile(path.join(approved, 'glob-two.rgtxt'), 'nothing here\n', 'utf8');

    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: 'rg -n needle-through-the-glob *.rgtxt',
        workdir: '/workspace',
        yield_time_ms: 5_000
      }
    });

    expect(failed(reply), textOf(reply)).toBe(false);
    expect(textOf(reply)).toContain('needle-through-the-glob');
    expect(textOf(reply)).toContain('glob-one.rgtxt');
    // The literal asterisk reaching ripgrep is the failure: it reports `os error 123` and the
    // search silently answers nothing.
    expect(textOf(reply)).not.toContain('os error 123');
    expect(reply.body.result?.structuredContent?.exit_code).toBe(0);
  });

  it.runIf(IS_WINDOWS)('normalizes the recorded child-glob and balanced-quote failures through the real tool', async () => {
    const bundled = locateRipgrep();
    if (!bundled) return;
    await fs.mkdir(path.join(approved, 'test'), { recursive: true });
    await fs.writeFile(path.join(approved, 'test', 'computer-one.test.ts'), 'from "fsops.js"\n', 'utf8');
    await fs.writeFile(path.join(approved, 'test', 'computer-two.test.ts'), 'nothing here\n', 'utf8');

    const glob = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: 'rg -n fsops test/computer*.test.ts',
        workdir: '/workspace',
        yield_time_ms: 5_000
      }
    });
    expect(failed(glob), textOf(glob)).toBe(false);
    expect(textOf(glob)).toContain('computer-one.test.ts');
    expect(textOf(glob)).not.toContain('os error 123');

    const quote = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: String.raw`rg -n "from ['\"][^'\"]*fsops\.js['\"]" test/computer-one.test.ts`,
        workdir: '/workspace',
        yield_time_ms: 5_000
      }
    });
    expect(failed(quote), textOf(quote)).toBe(false);
    expect(textOf(quote)).toContain('from "fsops.js"');
    expect(textOf(quote)).not.toContain('regex parse error');
  });

  it('fails closed when an explicit shell name is unknown instead of silently switching languages', async () => {
    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: 'echo must-not-run',
        workdir: '/workspace',
        shell: 'definitely-not-a-shell'
      }
    });
    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toContain('SHELL_NOT_FOUND');
    expect(textOf(reply)).toContain('No command was run');
  });

  it.runIf(IS_WINDOWS)('does not replace a missing explicit pwsh path with Windows PowerShell 5.1', async () => {
    const missingPwsh = path.join(approved, 'missing', 'pwsh.exe');
    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: 'Write-Output one && Write-Output two',
        workdir: '/workspace',
        shell: missingPwsh
      }
    });
    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toContain('SHELL_NOT_FOUND');
    expect(textOf(reply)).not.toContain('valid statement separator');
  });

  it('advertises the current Codex exec_command and write_stdin schemas', async () => {
    const tools = toolList(await core('tools/list'));
    const exec = tools.find((tool) => tool.name === 'exec_command')!;
    const stdin = tools.find((tool) => tool.name === 'write_stdin')!;

    expect(Object.keys(exec.inputSchema.properties)).toEqual([
      'cmd',
      'cmds',
      'workdir',
      'tty',
      'yield_time_ms',
      'max_output_tokens',
      'shell',
      'login'
    ]);
    expect(exec.inputSchema.required ?? []).toEqual([]);
    expect(exec.inputSchema.additionalProperties).toBe(false);
    expect(exec.inputSchema.properties.workdir.type).toBe('string');
    expect(exec.inputSchema.properties.cmds.type).toBe('array');
    expect(exec.inputSchema.properties.cmds.items.type).toBe('string');
    expect(String(exec.inputSchema.properties.cmds.description)).toMatch(/one shell session/i);
    expect(String(exec.inputSchema.properties.cmds.description)).toMatch(/exit code/i);
    expect(exec.inputSchema.properties.tty.type).toBe('boolean');
    expect(exec.inputSchema.properties.yield_time_ms.type).toBe('number');
    expect(exec.inputSchema.properties.max_output_tokens.type).toBe('number');
    expect(exec.inputSchema.properties.shell.type).toBe('string');
    expect(exec.inputSchema.properties.login.type).toBe('boolean');
    for (const retired of ['cwd', 'env', 'cols', 'rows', 'max_lines']) {
      expect(exec.inputSchema.properties).not.toHaveProperty(retired);
    }
    expect(exec.outputSchema).toMatchObject({
      type: 'object',
      required: ['wall_time_seconds', 'output'],
      additionalProperties: false
    });

    expect(Object.keys(stdin.inputSchema.properties)).toEqual([
      'session_id',
      'chars',
      'yield_time_ms',
      'max_output_tokens'
    ]);
    expect(stdin.inputSchema.required).toEqual(['session_id']);
    expect(stdin.inputSchema.additionalProperties).toBe(false);
    expect(stdin.inputSchema.properties.session_id.type).toBe('number');
    expect(stdin.inputSchema.properties.chars.type).toBe('string');
    expect(stdin.inputSchema.properties.yield_time_ms.type).toBe('number');
    expect(stdin.inputSchema.properties.max_output_tokens.type).toBe('number');
    for (const retired of ['cursor', 'close', 'signal', 'env', 'max_lines']) {
      expect(stdin.inputSchema.properties).not.toHaveProperty(retired);
    }
    expect(stdin.outputSchema).toEqual(exec.outputSchema);
  });

  it('runs cmds sequentially in one shell with labeled per-command exit codes', async () => {
    const commands = IS_WINDOWS
      ? [
          "$measuredBatchValue='same-shell'",
          'Write-Output "value=$measuredBatchValue"; cmd /c exit 7',
          'Write-Output "after=$measuredBatchValue"'
        ]
      : [
          "measuredBatchValue='same-shell'",
          "printf 'value=%s\\n' \"$measuredBatchValue\"; sh -c 'exit 7'",
          "printf 'after=%s\\n' \"$measuredBatchValue\""
        ];
    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmds: commands,
        workdir: '/workspace',
        yield_time_ms: 5_000
      }
    });
    const text = textOf(reply);
    expect(failed(reply), text).toBe(false);
    expect(text).toContain('--- command 1/3 ---');
    expect(text).toContain('--- command 2/3 ---');
    expect(text).toContain('--- command 3/3 ---');
    expect(text).toContain('--- exit code 7 ---');
    expect(text).toContain('value=same-shell');
    expect(text).toContain('after=same-shell');
    expect(reply.body.result?.structuredContent).toMatchObject({ exit_code: 7 });

    for (const arguments_ of [{}, { cmd: 'echo one', cmds: ['echo two'] }]) {
      const invalid = await core('tools/call', { name: 'exec_command', arguments: arguments_ });
      expect(failed(invalid), textOf(invalid)).toBe(true);
      expect(textOf(invalid)).toMatch(/exactly one of cmd or cmds/i);
    }
  });

  /**
   * Both of these run a real ripgrep through the batch runner, so they need one to exist —
   * `resources/rg` from packaging, or a copy on PATH. Without either, `rg` is not a command and
   * the batch reports 127, which says nothing about per-command exit accounting. Skip rather
   * than fail: the subject is the accounting, not whether this checkout ships the tool.
   */
  const ripgrep = locateRipgrep();

  it.skipIf(!ripgrep)('reads a batch exit per command, so one search finding nothing is not a failure', async () => {
    // The batch that `cmds` exists for is several searches at once, and a search that finds
    // nothing exits 1. Handing the wrapper script to the single-command classifier would ask
    // whether a `for` loop is a search, so the batch used to report a plain failure and invite
    // the model to run all of it again — the exact round trip batching was meant to remove.
    const searches = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        // `notes.txt` is intentionally overwritten by an earlier apply_patch regression in
        // this same end-to-end suite. Search an immutable fixture so the test does not depend
        // on file-order side effects that happened to differ across hosts.
        cmds: ['rg -n "export const name" src/app.ts', 'rg -n "no-such-pattern-anywhere" src/app.ts'],
        workdir: '/workspace',
        yield_time_ms: 8_000
      }
    });
    const searchText = textOf(searches);
    expect(searchText).toContain('--- exit code 1 ---');
    // Named per command, because only one of the two is the one that found nothing.
    expect(searchText).toMatch(/Command 2: Exit code 1 from/);
    expect(searchText).toContain('is a result, not a failure');

    // A real failure inside a batch stays a failure and gets no exoneration.
    const broken = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmds: IS_WINDOWS ? ['Write-Output first', 'cmd /c exit 3'] : ["printf '%s\\n' first", "sh -c 'exit 3'"],
        workdir: '/workspace',
        yield_time_ms: 8_000
      }
    });
    const brokenText = textOf(broken);
    expect(brokenText).toContain('--- exit code 3 ---');
    expect(brokenText).not.toContain('is a result, not a failure');
    // One exit code stands for two commands; the note says which one it came from.
    expect(brokenText).toContain('Batch: command 2 exited 3; the other command exited 0.');
  }, 60_000);

  it.skipIf(!ripgrep)('returns partial search results without exonerating an unreadable batch path', async () => {
    const result = await core('tools/call', { name: 'exec_command', arguments: {
      cmds: ['rg -n "export const name" src/app.ts missing-search-file.ts', 'rg -n "export const name" src/app.ts'],
      workdir: '/workspace', yield_time_ms: 8_000
    } });
    expect(result.body.result?.structuredContent).toMatchObject({ exit_code: 2 });
    expect(textOf(result)).toContain('export const name');
    expect(textOf(result)).toContain('Batch: command 1 exited 2; the other command exited 0.');
    // ChatGPT shows the model the structured result, so the notes have to be there too.
    expect(result.body.result?.structuredContent?.supplemental_context).toContain('Note: Batch: command 1 exited 2; the other command exited 0.');
    expect(result.body.result?.structuredContent?.output).not.toContain('Batch: command 1 exited');
    expect(textOf(result)).toContain('incomplete');
    expect(textOf(result)).not.toContain('not a failed search');
  });

  it.skipIf(!IS_WINDOWS)('scopes parser recovery to its failed batch command after an earlier mutation', async () => {
    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmds: [
          "Set-Content -LiteralPath batch-parser-proof.txt -Value saved; Write-Output 'ParserError: source text only'",
          "Write-Output 'unterminated"
        ],
        workdir: '/workspace',
        yield_time_ms: 8_000
      }
    });
    const text = textOf(reply);
    expect(text).toContain('Batch: command 2 exited 1; the other command exited 0.');
    expect(text).toContain('Note: Command 2: PowerShell parsed none of the command');
    expect(text).not.toContain('Note: Command 1:');
    expect(text).not.toContain('Note: PowerShell parsed none');
    const proof = await core('tools/call', {
      name: 'read', arguments: { paths: ['/workspace/batch-parser-proof.txt'] }
    });
    expect(textOf(proof)).toContain('saved');
  });

  it('uses Codex response and session semantics for quick and interactive commands', async () => {
    const quick = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: IS_WINDOWS ? "Write-Output 'quick-ok'" : "printf '%s\\n' quick-ok",
        workdir: '/workspace',
        yield_time_ms: 5_000
      }
    });
    expect(quick.body.result?.isError).not.toBe(true);
    expect(textOf(quick)).toContain('quick-ok');
    expect(textOf(quick)).toContain('Process exited with code 0');
    expect(textOf(quick)).toContain('Chunk ID:');
    expect(quick.body.result?.structuredContent).toMatchObject({
      exit_code: 0,
      output: expect.stringContaining('quick-ok')
    });
    expect(typeof quick.body.result?.structuredContent?.chunk_id).toBe('string');
    expect(typeof quick.body.result?.structuredContent?.wall_time_seconds).toBe('number');

    await fs.writeFile(
      path.join(approved, 'interactive-stdin.cjs'),
      "const readline=require('node:readline'); const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity}); let n=0; rl.on('line',(line)=>{n++; console.log((n===1?'first=':'second=')+line); if(n===2) rl.close();});\n",
      'utf8'
    );
    const started = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: 'node interactive-stdin.cjs',
        workdir: '/workspace',
        tty: true,
        yield_time_ms: 25
      }
    });
    expect(started.body.result?.isError).not.toBe(true);
    expect(textOf(started)).toContain('Process running with session ID');
    const sessionIdText = textOf(started).match(/Process running with session ID (\d+)/)?.[1];
    expect(sessionIdText).toBeTruthy();
    const sessionId = Number(sessionIdText);

    // write_stdin sends bytes exactly as supplied. Without a newline ReadLine must keep waiting.
    const partial = await core('tools/call', {
      name: 'write_stdin',
      arguments: {
        session_id: sessionId,
        chars: 'raw-no-newline',
        yield_time_ms: 250
      }
    });
    expect(partial.body.result?.isError).not.toBe(true);
    expect(textOf(partial)).toContain(`Process running with session ID ${sessionId}`);
    expect(textOf(partial)).not.toContain('first=');

    const first = await core('tools/call', {
      name: 'write_stdin',
      arguments: { session_id: sessionId, chars: '\r', yield_time_ms: 5_000 }
    });
    expect(first.body.result?.isError).not.toBe(true);
    expect(textOf(first)).toContain('first=raw-no-newline');
    expect(textOf(first)).toContain(`Process running with session ID ${sessionId}`);

    // Check the unread cursor while the child is still idle. ConPTY may emit a *new* screen
    // repaint containing the first line when the console exits; those bytes are not a replay
    // by CoS and must stay in the raw terminal stream.
    const idle = await core('tools/call', {
      name: 'write_stdin',
      arguments: { session_id: sessionId, chars: '', yield_time_ms: 1_000 }
    });
    expect(idle.body.result?.isError).not.toBe(true);
    expect(idle.body.result?.structuredContent?.output).toBe('');
    expect(textOf(idle)).toContain(`Process running with session ID ${sessionId}`);

    const second = await core('tools/call', {
      name: 'write_stdin',
      arguments: { session_id: sessionId, chars: 'done\r', yield_time_ms: 5_000 }
    });
    expect(second.body.result?.isError).not.toBe(true);
    expect(textOf(second)).toContain('second=done');
    expect(textOf(second)).toContain('Process exited with code 0');
    expect(second.body.result?.structuredContent?.output_replayed).not.toBe(true);
  });

  it('runs in workdir and omits the old connector-specific cwd header', async () => {
    const readApp = IS_WINDOWS ? "Get-Content 'src/app.ts'" : "cat 'src/app.ts'";
    const named = await core('tools/call', {
      name: 'exec_command',
      arguments: { cmd: readApp, workdir: '/workspace', yield_time_ms: 5_000 }
    });
    expect(named.body.result?.isError).not.toBe(true);
    expect(textOf(named)).toContain('export const name = "app";');
    expect(textOf(named)).not.toContain('cwd: /workspace');

    const defaulted = await core('tools/call', {
      name: 'exec_command',
      arguments: { cmd: readApp, yield_time_ms: 5_000 }
    });
    expect(defaulted.body.result?.isError).not.toBe(true);
    expect(textOf(defaulted)).toContain('export const name = "app";');
    expect(textOf(defaulted)).not.toContain('default — no cwd was given');
  });

  it.runIf(IS_WINDOWS)('preserves Codex raw merged output instead of the retired connector CLIXML rewrite', async () => {
    const payload =
      '#< CLIXML<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">' +
      '<S S="Error">An empty pipe element is not allowed._x000D__x000A_</S></Objs>';
    const reply = await core('tools/call', {
      name: 'exec_command',
      arguments: {
        cmd: `[Console]::Error.Write('${payload}')`,
        workdir: '/workspace',
        yield_time_ms: 8_000
      }
    });
    expect(reply.body.result?.isError).not.toBe(true);
    expect(textOf(reply)).toContain('Output:');
    expect(textOf(reply)).toContain('#< CLIXML');
    expect(textOf(reply)).toContain('_x000D__x000A_');
  });
});

describe('agent-maintained plans over MCP', () => {
  it('preserves Block enforcement after provider-session identity is recovered', async () => {
    ctx.sessionTools = true;
    const source = await createSession({ conversationId: 'blocked-provider-plan' });
    const anchor = 'blocked-provider-anchor';
    observeRequestCorrelation({ requestId: anchor, conversationId: 'blocked-provider-plan', sessionId: source.id,
      messageId: 'blocked-provider-message', tool: '', observedAt: Date.now() });
    const send = (requestId: string) => rawPost(endpoint.urls.core, JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: {
      name: 'update_plan', arguments: { plan: [] }, _meta: { 'openai/session': 'blocked-provider-token', 'openai/subject': 'provider-user' }
    } }), { 'x-request-id': requestId });
    await send(anchor);
    await setChatBlocked('blocked-provider-plan', true);
    try {
      const refused = decode(await send('blocked-provider-hidden'));
      expect(refused.result.isError).toBe(true);
      expect(requestCorrelation('blocked-provider-hidden')?.conversationId).toBe('blocked-provider-plan');
      expect(refused.result.content.map((part: { text?: string }) => part.text ?? '').join('\n')).toMatch(/blocked/i);
    } finally { await setChatBlocked('blocked-provider-plan', false); }
  });

  it('holds a provider-only call while a chat is blocked until page proof names its chat, then refuses it', async () => {
    ctx.sessionTools = true;
    const source = await createSession({ conversationId: 'blocked-late-provider-plan' });
    const send = (requestId: string) => rawPost(endpoint.urls.core, JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: {
      name: 'update_plan', arguments: { plan: [{ step: 'Must not be recorded', status: 'in_progress' }] },
      _meta: { 'openai/session': 'blocked-late-provider-token', 'openai/subject': 'blocked-late-provider-user' }
    } }), { 'x-request-id': requestId });
    await setChatBlocked('blocked-late-provider-plan', true);
    try {
      // A key no page has proved yet: the call must not run its tool as an unknown provider caller.
      const pending = send('blocked-late-provider-first');
      await vi.waitFor(() => expect(awaitingRequestCorrelation('blocked-late-provider-first')).toBe(true), { timeout: 10_000, interval: 10 });
      expect(await readSessionPlan(source.id)).toBeFalsy();
      observeRequestCorrelation({ requestId: 'blocked-late-provider-first', conversationId: 'blocked-late-provider-plan', sessionId: source.id,
        messageId: 'blocked-late-provider-message', tool: '', observedAt: Date.now() });
      const refused = decode(await pending);
      expect(refused.result.isError).toBe(true);
      expect(refused.result.content.map((part: { text?: string }) => part.text ?? '').join('\n')).toMatch(/blocked/i);
      expect(await readSessionPlan(source.id)).toBeFalsy();
    } finally { await setChatBlocked('blocked-late-provider-plan', false); }
  });

  it('completes the visible plan when a later request carries the same proven provider conversation', async () => {
    ctx.sessionTools = true;
    const source = await createSession({ conversationId: 'provider-plan-http' });
    observeRequestCorrelation({ requestId: 'provider-plan-anchor', conversationId: 'provider-plan-http',
      sessionId: source.id, messageId: 'provider-plan-message', tool: '', observedAt: Date.now() });
    const send = (requestId: string, status: 'in_progress' | 'completed') => rawPost(endpoint.urls.core,
      JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: {
        name: 'update_plan', arguments: { plan: [{ step: 'Check provider identity', status }] },
        _meta: { 'openai/session': 'opaque-provider-conversation', 'openai/subject': 'opaque-provider-user' }
      } }), { 'x-request-id': requestId });
    expect(decode(await send('provider-plan-anchor', 'in_progress')).result.isError).not.toBe(true);
    const completed = decode(await send('provider-plan-hidden', 'completed'));
    expect(completed.result.isError).not.toBe(true);
    expect((await readSessionPlan(source.id))?.plan[0]?.status).toBe('completed');
    expect(completed.result.content.map((part: { text?: string }) => part.text ?? '').join('\n')).not.toContain('Exact caller identity is not available');
  });

  it('uses exact request proof without workers, refuses foreign targets and retired chats', async () => {
    ctx.sessionTools = true;
    ctx.agentTools = false;
    const source = await createSession({ conversationId: 'plan-http-source' });
    const other = await createSession({ conversationId: 'plan-http-other' });
    const args = { plan: [{ step: 'Implement the fix', details: 'Validate session ownership.', status: 'in_progress' }] };
    const send = (requestId: string | null, arguments_: Record<string, unknown> = args) => modern('tools/call',
      { name: 'update_plan', arguments: arguments_ }, requestId ? { 'x-request-id': `${requestId}/att1` } : {});
    expect(failed(await send(null))).toBe(true);
    expect(await readSessionPlan(source.id)).toBeNull();
    const prove = (requestId: string, conversationId = 'plan-http-source') => observeRequestCorrelation({
      requestId, conversationId, sessionId: source.id, messageId: `msg-${requestId}`, tool: 'update_plan', observedAt: Date.now()
    });
    expect(prove('wfr_plan_owned')).toBe('stored');
    expect(failed(await send('wfr_plan_owned', { ...args, session_id: other.id }))).toBe(true);
    expect(failed(await send('wfr_plan_owned'))).toBe(false);
    expect((await readSessionPlan(source.id))?.plan).toEqual(args.plan);
    expect(await readSessionPlan(other.id)).toBeNull();
    // The desktop view reads the same current document, without a second plan store.
    const { sessionControlsFor } = await import('../src/main/bridge.js');
    expect((await sessionControlsFor(source.id)).plan?.plan).toEqual(args.plan);
    expect(await rebindSession(source.id, 'plan-http-source', 'plan-http-destination')).toBe(true);
    expect(failed(await send('wfr_plan_owned', { plan: [] }))).toBe(true);
    expect(prove('wfr_plan_destination', 'plan-http-destination')).toBe('stored');
    expect(failed(await send('wfr_plan_destination', { plan: [] }))).toBe(false);
    expect((await readSessionPlan(source.id))?.plan).toEqual([]);
  });

  it('validates the Codex statuses and enforces recording disable after discovery', async () => {
    ctx.sessionTools = true;
    const declaration = toolList(await core('tools/list')).find(tool => tool.name === 'update_plan');
    expect(declaration?.inputSchema.required).toEqual(['plan']);
    expect(declaration?.inputSchema.additionalProperties).toBe(false);
    expect(failed(await core('tools/call', { name: 'update_plan', arguments: { plan: [
      { step: 'One', status: 'in_progress' }, { step: 'Two', status: 'in_progress' }
    ] } }))).toBe(true);
    ctx.sessionTools = false;
    const disabled = await core('tools/call', { name: 'update_plan', arguments: { plan: [] } });
    expect(failed(disabled)).toBe(true);
    expect(textOf(disabled)).toContain('Session recording');
  });
});

describe('steps handed to the person over MCP (#1695)', () => {
  const setup = (): void => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ command: true });
    ctx.sessionTools = true;
    ctx.agentTools = false;
  };
  const sendAs = (requestId: string | null, name: string, arguments_: Record<string, unknown>) => modern('tools/call',
    { name, arguments: arguments_ }, requestId ? { 'x-request-id': `${requestId}/att1` } : {});
  const proveFor = (sessionId: string, conversationId: string) => (requestId: string, tool = 'ask_user_to_run') =>
    observeRequestCorrelation({ requestId, conversationId, sessionId, messageId: `msg-${requestId}`, tool, observedAt: Date.now() });
  const step = { command: 'make release', purpose: 'Sign in to the license server first', expected: ['out/report.txt', '../private/passwords.txt'] };

  // Live on the Windows VM (2026-11-07): ChatGPT handed a step in the first answer of a new chat, two
  // seconds before the page proved which chat the call came from. The tool refused at once ("Exact chat
  // identity is required") instead of waiting for that proof, as exec and update_plan do.
  it('waits for the page to prove the chat of a step handed before that proof arrives', async () => {
    setup();
    const session = await createSession({ conversationId: 'step-late-proof' });
    const prove = proveFor(session.id, 'step-late-proof');
    const pending = sendAs('wfr_step_late', 'ask_user_to_run', step);
    // The proof comes only once the call is inside the app and waiting, never by elapsed time
    // (CodeRabbit on #2088): before the fix the call was refused at once and never waited here.
    await vi.waitFor(() => expect(inFlightMcpRequests()).toBeGreaterThan(0), { timeout: 10_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(inFlightMcpRequests()).toBeGreaterThan(0);
    expect(prove('wfr_step_late')).toBe('stored');
    const result = await pending;
    expect(failed(result)).toBe(false);
    expect(await readSessionUserRequests(session.id)).toHaveLength(1);
  });

  it('records a step only for an identified chat, returns the same open step when asked again, and runs nothing', async () => {
    setup();
    const session = await createSession({ conversationId: 'step-http-source' });
    const prove = proveFor(session.id, 'step-http-source');
    expect(failed(await sendAs(null, 'ask_user_to_run', step))).toBe(true);
    expect(await readSessionUserRequests(session.id)).toEqual([]);

    expect(prove('wfr_step_one')).toBe('stored');
    const first = await sendAs('wfr_step_one', 'ask_user_to_run', { ...step, constraints: 'Run once' });
    expect(failed(first)).toBe(false);
    const id = /ur_[a-z0-9]{12}/.exec(textOf(first))?.[0];
    expect(id).toBeTruthy();
    expect(textOf(first)).toContain('does not run it');
    const [saved] = await readSessionUserRequests(session.id);
    expect(saved).toMatchObject({ id, command: 'make release', folder: approved, remote: false, state: 'open', constraints: 'Run once', conversationId: 'step-http-source' });
    // The expected file inside the folder is placed; the one climbing out of it never is.
    expect(saved!.expected).toEqual([{ path: 'out/report.txt', real: path.join(approved, 'out', 'report.txt') }, { path: '../private/passwords.txt' }]);
    // Nothing ran: no file appeared.
    await expect(fs.stat(path.join(approved, 'out'))).rejects.toThrow();

    expect(prove('wfr_step_two')).toBe('stored');
    const again = await sendAs('wfr_step_two', 'ask_user_to_run', { ...step, command: '  make release  ' });
    expect(textOf(again)).toContain('already waiting');
    expect(textOf(again)).toContain(id!);
    expect(await readSessionUserRequests(session.id)).toHaveLength(1);
  });

  it('does not move the working folder to where an expected file is (CodeRabbit on #2049)', async () => {
    setup();
    await writeTree(approved, { 'elsewhere/keep.txt': 'x' });
    const session = await createSession({ conversationId: 'step-http-workspace' });
    const prove = proveFor(session.id, 'step-http-workspace');
    expect(prove('wfr_ws_one')).toBe('stored');
    expect(failed(await sendAs('wfr_ws_one', 'ask_user_to_run', { ...step, expected: ['/workspace/elsewhere/out.bin'] }))).toBe(false);
    expect(prove('wfr_ws_two')).toBe('stored');
    expect(failed(await sendAs('wfr_ws_two', 'ask_user_to_run', { ...step, command: 'make flash', expected: [] }))).toBe(false);
    const saved = await readSessionUserRequests(session.id);
    expect(saved[0]!.expected).toEqual([{ path: '/workspace/elsewhere/out.bin', real: path.join(approved, 'elsewhere', 'out.bin') }]);
    // The next step without a folder still uses the approved folder, not the expected file's.
    expect(saved[1]).toMatchObject({ command: 'make flash', folder: approved });
  });

  it('reports the person\'s answer and the expected files, never what is inside them', async () => {
    setup();
    const session = await createSession({ conversationId: 'step-http-status' });
    const prove = proveFor(session.id, 'step-http-status');
    expect(prove('wfr_status_ask')).toBe('stored');
    const id = /ur_[a-z0-9]{12}/.exec(textOf(await sendAs('wfr_status_ask', 'ask_user_to_run', step)))![0];
    expect(prove('wfr_status_open', 'user_request_status')).toBe('stored');
    const open = textOf(await sendAs('wfr_status_open', 'user_request_status', { id }));
    expect(open).toContain('OPEN');
    expect(open).toContain('out/report.txt not found');
    expect(open).toContain('../private/passwords.txt not checked');
    expect(open).not.toContain('hunter2');

    await writeTree(approved, { 'out/report.txt': 'secret result text' });
    const { sessionControlsFor } = await import('../src/main/bridge.js');
    const shown = (await sessionControlsFor(session.id)).userRequests?.[0];
    expect(shown?.found[0]).toMatchObject({ path: 'out/report.txt', state: 'found', size: 18 });
    expect(shown?.found[1]).toMatchObject({ state: 'unchecked' });

    expect((await answerUserRequest(session.id, id, 'done'))?.changed).toBe(true);
    // The first answer stands.
    expect((await answerUserRequest(session.id, id, 'skipped'))?.changed).toBe(false);
    expect(prove('wfr_status_done', 'user_request_status')).toBe('stored');
    const done = textOf(await sendAs('wfr_status_done', 'user_request_status', { id }));
    expect(done).toContain('DONE');
    expect(done).not.toContain('secret result text');
    expect(prove('wfr_status_unknown', 'user_request_status')).toBe('stored');
    expect(failed(await sendAs('wfr_status_unknown', 'user_request_status', { id: 'ur_000000000000' }))).toBe(true);
    await fs.rm(path.join(approved, 'out'), { recursive: true, force: true });
  });

  it('refuses a folder outside the approved ones, an overlong command, and a chat with recording off', async () => {
    setup();
    const session = await createSession({ conversationId: 'step-http-refusals' });
    const prove = proveFor(session.id, 'step-http-refusals');
    expect(prove('wfr_refuse_folder')).toBe('stored');
    const outsideFolder = await sendAs('wfr_refuse_folder', 'ask_user_to_run', { ...step, workdir: outside });
    expect(failed(outsideFolder)).toBe(true);
    expect(textOf(outsideFolder)).toContain('No step was recorded');
    expect(prove('wfr_refuse_long')).toBe('stored');
    const long = await sendAs('wfr_refuse_long', 'ask_user_to_run', { ...step, command: 'x'.repeat(8 * 1024 + 1) });
    expect(textOf(long)).toContain('longer than 8 KB');
    ctx.sessionTools = false;
    expect(prove('wfr_refuse_recording')).toBe('stored');
    expect(textOf(await sendAs('wfr_refuse_recording', 'ask_user_to_run', step))).toContain('Session recording');
    expect(await readSessionUserRequests(session.id)).toEqual([]);
  });

  it('is offered in Read-only mode over Run programs, since it runs nothing, and not without Run programs', async () => {
    setup();
    const session = await createSession({ conversationId: 'step-http-readonly' });
    const prove = proveFor(session.id, 'step-http-readonly');
    const configured = getConfig().capabilities.command;
    try {
      getConfig().capabilities.command = true;
      ctx.readOnly = true;
      ctx.caps = withCaps({});
      expect(toolNames(await core('tools/list'))).toContain('ask_user_to_run');
      expect(prove('wfr_readonly')).toBe('stored');
      expect(failed(await sendAs('wfr_readonly', 'ask_user_to_run', step))).toBe(false);
      getConfig().capabilities.command = false;
      expect(prove('wfr_readonly_off')).toBe('stored');
      expect(textOf(await sendAs('wfr_readonly_off', 'ask_user_to_run', { ...step, command: 'other' }))).toContain('Run programs');
    } finally {
      getConfig().capabilities.command = configured;
    }
  });
});

/** Attempts of the recycled-process-id test, so a retry runs on fresh ids. */
let execOwnRuns = 0;

describe('exec sessions belong to the chat that opened them', () => {
  beforeEach(() => {
    ctx.readOnly = false;
    ctx.caps = withCaps({ command: true });
    // `session status` lists the running commands, which is the other place one chat could
    // learn another's session ids.
    ctx.sessionTools = true;
    // Ownership is process-global with no natural lifetime boundary, and clearing it can only
    // make the guard more permissive — never the other way round.
    resetExecOwnershipForTests();
  });

  /** What the page reports once it has seen this connector request leave a given chat. */
  const prove = (
    requestId: string,
    conversationId: string,
    sessionId = `session-${conversationId}`
  ) =>
    observeRequestCorrelation({
      requestId,
      conversationId,
      sessionId,
      messageId: `msg-${requestId}`,
      tool: 'exec_command',
      observedAt: Date.now()
    });

  /** A tools/call carrying the `x-request-id` ChatGPT sends, so the caller is identifiable. */
  const asChat = (requestId: string | null, name: string, args: Record<string, unknown>) =>
    modern(
      'tools/call',
      { name, arguments: args },
      requestId ? { 'x-request-id': `${requestId}/att1` } : {}
    );

  it('notes the served request id for its surface', async () => {
    const spy = vi.spyOn(identity, 'noteServedRequest');
    expect(prove('wfr_identity_served', 'conv-identity')).toBe('stored');
    await asChat('wfr_identity_served', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(spy).toHaveBeenCalledWith('wfr_identity_served', 'core');
    spy.mockRestore();
  });

  it('refuses write_stdin from a chat that does not own the session, and keeps serving the one that does', async () => {
    expect(prove('wfr_execown_opener', 'conv-execown-opener')).toBe('stored');
    expect(prove('wfr_execown_stranger', 'conv-execown-stranger')).toBe('stored');

    await fs.writeFile(
      path.join(approved, 'owned-stdin.cjs'),
      "const readline=require('node:readline'); const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity}); rl.on('line',(line)=>{ console.log('echo='+line); if(line==='bye') rl.close(); });\n",
      'utf8'
    );

    const started = await asChat('wfr_execown_opener', 'exec_command', {
      cmd: 'node owned-stdin.cjs',
      workdir: '/workspace',
      tty: true,
      yield_time_ms: 25
    });
    expect(started.body.result?.isError).not.toBe(true);
    const sessionId = Number(textOf(started).match(/Process running with session ID (\d+)/)?.[1]);
    expect(Number.isInteger(sessionId)).toBe(true);

    // The other chat can name that small integer just as easily as its owner can. Codex never
    // has to think about this because its manager hangs off one conversation's services.
    const stranger = await asChat('wfr_execown_stranger', 'write_stdin', {
      session_id: sessionId,
      chars: 'stolen\r',
      yield_time_ms: 250
    });
    expect(stranger.body.result?.isError).toBe(true);
    expect(textOf(stranger)).toContain(`write_stdin failed for session ${sessionId}`);
    expect(textOf(stranger)).not.toContain('echo=stolen');
    expect(textOf(stranger)).toContain('This refusal concerns this process id, not Read-only mode');
    expect(textOf(stranger)).toContain('EXEC_SESSION_OWNER_MISMATCH');
    expect(textOf(stranger)).not.toContain('may already have delivered');

    // An unresolved request from another turn has no authority from the numeric id alone.
    // If exact proof never arrives, the bounded wait must still fail closed without sending
    // input or reading process output.
    const unproven = await asChat('wfr_execown_unattributed', 'write_stdin', {
      session_id: sessionId,
      chars: 'unproven\r',
      yield_time_ms: 1_000
    });
    expect(unproven.body.result?.isError).toBe(true);
    expect(textOf(unproven)).not.toContain('echo=unproven');
    expect(textOf(unproven)).toContain('EXEC_CALLER_UNIDENTIFIED');
    expect(textOf(unproven)).toContain('not Read-only mode');

    // A later request from the same durable session can race the page proof for its exact
    // request id. The one call should recover when that proof arrives instead of making the
    // model retry a session it already owns.
    const lateRequestId = 'wfr_execown_late_same_owner';
    let lateProofResult: string | undefined;
    const lateProof = new Promise<void>((resolve) => {
      setTimeout(() => {
        lateProofResult = prove(lateRequestId, 'conv-execown-opener');
        resolve();
      }, 250);
    });
    const recovered = await asChat(lateRequestId, 'write_stdin', {
      session_id: sessionId,
      chars: 'anon\r',
      yield_time_ms: 1_000
    });
    await lateProof;
    expect(lateProofResult).toBe('stored');
    expect(recovered.body.result?.isError).not.toBe(true);
    expect(textOf(recovered)).toContain('echo=anon');


    const owner = await asChat('wfr_execown_opener', 'write_stdin', {
      session_id: sessionId,
      chars: 'bye\r',
      yield_time_ms: 5_000
    });
    expect(owner.body.result?.isError).not.toBe(true);
    expect(textOf(owner)).toContain('echo=bye');
    expect(textOf(owner)).toContain('Process exited with code 0');
  });

  it('distinguishes unresolved, anonymous and unavailable process custody and reports identity recovery', async () => {
    const source = await createSession({ conversationId: 'exec-return-owner' });
    expect(prove('wfr_exec_return_owner', 'exec-return-owner', source.id)).toBe('stored');
    noteExecOwner(987001, source.id);
    noteExecOwner(987002, null);
    try {
      const unknown = await asChat('wfr_exec_return_late', 'write_stdin', { session_id: 987001, chars: '' });
      expect(unknown.body.result?.isError).toBe(true);
      expect(textOf(unknown)).toContain('EXEC_CALLER_UNIDENTIFIED');
      expect(prove('wfr_exec_return_late', 'exec-return-owner', source.id)).toBe('stored');
      const recovered = await asChat('wfr_exec_return_owner', 'read', { paths: ['/workspace/src/app.ts'] });
      expect(textOf(recovered)).toContain('Earlier write_stdin calls were refused');
      expect(textOf(await asChat('wfr_exec_return_owner', 'read', { paths: ['/workspace/src/app.ts'] })))
        .not.toContain('Identity recovered');
      const anonymous = await asChat('wfr_exec_return_owner', 'write_stdin', { session_id: 987002, chars: '' });
      expect(textOf(anonymous)).toContain('EXEC_SESSION_ANONYMOUS');
      expect(textOf(anonymous)).toContain('cannot adopt');
      expect(textOf(anonymous)).not.toContain('retry this same');
      const absent = await asChat('wfr_exec_return_owner', 'write_stdin', { session_id: 987003, chars: '' });
      expect(textOf(absent)).toContain('EXEC_SESSION_UNAVAILABLE');
      expect(textOf(absent)).not.toContain('retry this same');
      expect(textOf(await asChat('wfr_exec_return_owner', 'read', { paths: ['/workspace/src/app.ts'] })))
        .not.toContain('Identity recovered');
    } finally {
      forgetExecOwner(987001);
      forgetExecOwner(987002);
    }
  });

  it('keeps a live process with the durable session across Compact & Resume and retires A', async () => {
    const chatA = 'f0f00005-1111-4111-8111-111111111111';
    const chatB = 'f0f00006-1111-4111-8111-111111111111';
    const summary = await createSession({ title: 'exec continuation owner', conversationId: chatA });
    expect(prove('wfr_exec_resume_a', chatA, summary.id)).toBe('stored');

    await fs.writeFile(
      path.join(approved, 'resume-stdin.cjs'),
      "const readline=require('node:readline'); const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity}); rl.on('line',(line)=>{ console.log('continued='+line); if(line==='done') rl.close(); });\n",
      'utf8'
    );
    const started = await asChat('wfr_exec_resume_a', 'exec_command', {
      cmd: 'node resume-stdin.cjs',
      workdir: '/workspace',
      tty: true,
      yield_time_ms: 25
    });
    const processId = Number(textOf(started).match(/Process running with session ID (\d+)/)?.[1]);
    expect(Number.isInteger(processId), textOf(started)).toBe(true);
    expect(execOwner(processId)).toBe(summary.id);

    expect(await rebindSession(summary.id, chatA, chatB)).toBe(true);
    expect(prove('wfr_exec_resume_b', chatB, summary.id)).toBe('stored');

    const continued = await asChat('wfr_exec_resume_b', 'write_stdin', {
      session_id: processId,
      chars: 'done\r',
      yield_time_ms: 5_000
    });
    expect(failed(continued), textOf(continued)).toBe(false);
    expect(textOf(continued)).toContain('continued=done');

    const stale = await asChat('wfr_exec_resume_a', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(failed(stale)).toBe(true);
    expect(textOf(stale)).toContain('CONVERSATION_SUPERSEDED');
    expect(textOf(stale)).toContain('no local tool was run');
  });

  it('tells a replaced chat where its work continues, also after a second Compact & Resume', async () => {
    const chatA = 'f0f00011-1111-4111-8111-111111111111';
    const chatB = 'f0f00012-1111-4111-8111-111111111111';
    const chatC = 'f0f00013-1111-4111-8111-111111111111';
    const summary = await createSession({ title: 'Portfolio site', conversationId: chatA });
    expect(prove('wfr_where_a', chatA, summary.id)).toBe('stored');
    expect(await rebindSession(summary.id, chatA, chatB)).toBe(true);

    const once = await asChat('wfr_where_a', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(failed(once)).toBe(true);
    expect(textOf(once)).toContain('CONVERSATION_SUPERSEDED');
    expect(textOf(once)).toContain(`https://chatgpt.com/c/${chatB}`);
    expect(textOf(once)).toContain('"Portfolio site"');
    expect(textOf(once)).toContain('no local tool was run');

    // A second move sends the oldest chat straight to the newest one, never to the middle one.
    expect(await rebindSession(summary.id, chatB, chatC)).toBe(true);
    const twice = await asChat('wfr_where_a', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(textOf(twice)).toContain(`https://chatgpt.com/c/${chatC}`);
    expect(textOf(twice)).not.toContain(chatB);

    // A chat not yet named (the store's placeholder title) is named by its link alone.
    const chatD = 'f0f00014-1111-4111-8111-111111111111';
    const chatE = 'f0f00015-1111-4111-8111-111111111111';
    const untitled = await createSession({ title: '  ', conversationId: chatD });
    expect(prove('wfr_where_d', chatD, untitled.id)).toBe('stored');
    expect(await rebindSession(untitled.id, chatD, chatE)).toBe(true);
    const bare = await asChat('wfr_where_d', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(textOf(bare)).toContain(`https://chatgpt.com/c/${chatE}. Tell the user to continue there`);
    expect(textOf(bare)).not.toContain('shown in Chat On Steroids as');
  });

  it('refuses every tool from a chat whose handoff brief has been asked for, until the move is over', async () => {
    resetContinuationsForTests();
    const chatA = 'f0f00007-1111-4111-8111-111111111111';
    const chatB = 'f0f00008-1111-4111-8111-111111111111';
    const summary = await createSession({ title: 'compacting owner', conversationId: chatA });
    expect(prove('wfr_compact_a', chatA, summary.id)).toBe('stored');

    // A filed ticket alone changes nothing: the page may still be stopping the turn.
    const opened = await openContinuationNow(summary.id, chatA, true);
    const beforePrompt = await asChat('wfr_compact_a', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(failed(beforePrompt), textOf(beforePrompt)).toBe(false);

    // The marked prompt is submitted. From here on the chat's calls are refused — whether the
    // turn Stop was clicked on really ended or, as on 2026-09-01, went on calling tools.
    expect((await beginContinuationSourceSendNow(opened.token))?.allowed).toBe(true);
    expect(await dispatchContinuationSourceSendNow(opened.token)).toBe(true);
    const duringHandoff = await asChat('wfr_compact_a', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(failed(duringHandoff)).toBe(true);
    expect(textOf(duringHandoff)).toContain('COMPACTION_IN_PROGRESS');
    expect(textOf(duringHandoff)).toMatch(/no local tool was run/i);
    expect(textOf(duringHandoff)).toMatch(/write that brief now/i);

    // Still refused once the brief is stored and the replacement chat is on its way.
    await attachSummary(opened.token, 'SUMMARY\n'.repeat(40));
    const afterBrief = await asChat('wfr_compact_a', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(textOf(afterBrief)).toContain('COMPACTION_IN_PROGRESS');

    // The commit hands the refusal over to the superseded attachment for good.
    expect(await rebindSession(summary.id, chatA, chatB)).toBe(true);
    expect(prove('wfr_compact_b', chatB, summary.id)).toBe('stored');
    abortContinuation(opened.token, 'the test moved the session by hand');
    const stale = await asChat('wfr_compact_a', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(failed(stale)).toBe(true);
    expect(textOf(stale)).toContain('CONVERSATION_SUPERSEDED');
    const fresh = await asChat('wfr_compact_b', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(failed(fresh), textOf(fresh)).toBe(false);
  });

  it('does not let a stale owner inherit a recycled process id during the new exec yield', async () => {
    // Fresh ids per attempt: a CI retry must not meet the first attempt's stored proofs ('same').
    const run = ++execOwnRuns;
    // Model the real lifetime split directly: the manager has released an exited process id,
    // but the separate ownership registry still carries the chat that used to own it. Force
    // the next allocator pick to reuse that number so the race is deterministic instead of a
    // 1-in-99k lottery.
    await unifiedExecManager.terminateAllProcesses();
    const recycledId = 1_000;
    noteExecOwner(recycledId, `session-conv-execown-old-${run}`);
    expect(execOwner(recycledId)).toBe(`session-conv-execown-old-${run}`);
    expect(prove(`wfr_execown_old_recycled_${run}`, `conv-execown-old-${run}`)).toBe('stored');
    expect(prove(`wfr_execown_new_recycled_${run}`, `conv-execown-new-${run}`)).toBe('stored');

    // The allocator draws from a CSPRNG, so the pick is forced here: reserved the way it reserves.
    const allocation = vi.spyOn(unifiedExecManager, 'allocateProcessId').mockImplementation(() => {
      (unifiedExecManager as unknown as { reservedProcessIds: Set<number> }).reservedProcessIds.add(recycledId);
      return recycledId;
    });
    // Hold only publication of the real process result, not process creation or ownership.
    // The process is alive and writable, but the MCP handler has not yet installed its new
    // owner. This is the same custody gap without racing a five-second shell-startup budget
    // against the one-second exec yield on a loaded Windows runner.
    const execute = unifiedExecManager.execCommand.bind(unifiedExecManager);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let reached!: (output: Awaited<ReturnType<typeof execute>>) => void;
    const atPublication = new Promise<Awaited<ReturnType<typeof execute>>>(resolve => { reached = resolve; });
    const execution = vi.spyOn(unifiedExecManager, 'execCommand').mockImplementation(async request => {
      const output = await execute(request);
      reached(output);
      await held;
      return output;
    });
    let starting: ReturnType<typeof asChat> | undefined;
    try {
      // Block in the shell process itself. Spawning a second cold `node` here made this
      // ownership regression depend on hosted-runner process startup rather than on the
      // authority window it is meant to test. The shell is already the exec process and can
      // wait for one line of input without another child at all.
      const holdOpen = IS_WINDOWS
        ? "$line = [Console]::In.ReadLine(); Write-Output ('got=' + $line)"
        : "IFS= read -r line; printf 'got=%s\\n' \"$line\"";

      // Do not await. The process is registered while exec_command spends its initial yield
      // collecting output, which is the exact old authority window.
      starting = asChat(`wfr_execown_new_recycled_${run}`, 'exec_command', {
        cmd: holdOpen,
        workdir: '/workspace',
        tty: true,
        yield_time_ms: 1_000
      });
      // Surface a pre-launch refusal instead of hanging on a signal that can never arrive.
      const boundary = await Promise.race([
        atPublication.then(output => ({ output })),
        starting.then(reply => ({ reply }))
      ]);
      if ('reply' in boundary) throw new Error(`Exec did not reach publication: ${textOf(boundary.reply)}`);
      expect(boundary.output.processId).toBe(recycledId);
      expect(unifiedExecManager.listProcesses().some(entry => entry.processId === recycledId)).toBe(true);

      // Allocation must have removed the stale principal before the new process became
      // writable. The old chat knows this integer from its own previous session, but it no
      // longer has authority over what now happens to occupy that slot.
      expect(execOwner(recycledId)).toBeNull();
      const stolen = await asChat(`wfr_execown_old_recycled_${run}`, 'write_stdin', {
        session_id: recycledId,
        chars: 'stolen\r',
        yield_time_ms: 50
      });
      expect(stolen.body.result?.isError).toBe(true);
      expect(textOf(stolen)).toContain('EXEC_SESSION_UNAVAILABLE');

      release();
      const started = await starting;
      expect(started.body.result?.isError, textOf(started)).not.toBe(true);
      expect(Number(textOf(started).match(/Process running with session ID (\d+)/)?.[1])).toBe(recycledId);
      expect(execOwner(recycledId)).toBe(`session-conv-execown-new-${run}`);
      expect(textOf(started)).not.toContain('got=');

      // Let the real owner release the shell normally. Besides proving the new principal did
      // receive authority, this keeps cleanup deterministic instead of spending the process
      // manager's kill grace period on an intentionally blocked test process.
      const owner = await asChat(`wfr_execown_new_recycled_${run}`, 'write_stdin', {
        session_id: recycledId,
        chars: 'owner\r',
        yield_time_ms: 5_000
      });
      expect(owner.body.result?.isError, textOf(owner)).not.toBe(true);
      expect(textOf(owner)).toContain('got=owner');
      expect(textOf(owner)).toContain('Process exited with code 0');
    } finally {
      release();
      await starting?.catch(() => undefined);
      execution.mockRestore();
      allocation.mockRestore();
      await unifiedExecManager.terminateAllProcesses();
      resetExecOwnershipForTests();
    }
  });

  it('delivers completed output on an ordinary same-request call without leaking it', async () => {
    expect(prove('wfr_background_owner', 'conv-background-owner')).toBe('stored');
    expect(prove('wfr_background_other', 'conv-background-other')).toBe('stored');
    const started = await asChat('wfr_background_owner', 'exec_command', {
      cmd: IS_WINDOWS
        ? "Start-Sleep -Milliseconds 650; Write-Output 'background-e2e-once'; exit 7"
        : "sleep 0.65; printf '%s\\n' background-e2e-once; exit 7",
      workdir: '/workspace',
      yield_time_ms: 250
    });
    expect(failed(started), textOf(started)).toBe(false);
    const sessionId = Number(textOf(started).match(/Process running with session ID (\d+)/)?.[1]);
    expect(Number.isInteger(sessionId)).toBe(true);

    const owned = new Set([sessionId]);
    await vi.waitFor(() => expect(unifiedExecManager.exitedUnread(owned)).toHaveLength(1), {
      timeout: 5_000,
      interval: 20
    });
    const exitCode = unifiedExecManager.exitedUnread(owned)[0]!.exitCode;
    expect(exitCode).toBe(7);
    expect(unifiedExecManager.exitedUnread(new Set())).toEqual([]);

    const stranger = await asChat('wfr_background_other', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(textOf(stranger)).not.toContain(`Background session ${sessionId}`);

    const later = await asChat('wfr_background_owner', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(textOf(later)).toContain(`Background session ${sessionId} completed`);
    expect(textOf(later)).toContain(`Exit code: ${exitCode}`);
    expect(textOf(later)).toContain('background-e2e-once');
    expect(textOf(later)).not.toContain(`write_stdin(session_id=${sessionId}`);
    // ChatGPT's safety check read "Delivered automatically" as the tool steering how its output
    // is treated, and stopped a long run on an approval card (VM, 2026-10-15).
    expect(textOf(later)).not.toMatch(/delivered automatically/i);

    // Publication receipts require a strictly later timestamp; loopback calls can
    // otherwise share one millisecond even though this response was already read.
    const receivedAt = Date.now();
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(receivedAt), { timeout: 1000, interval: 1 });
    const after = await asChat('wfr_background_owner', 'read', { paths: ['/workspace/src/app.ts'] });
    expect(textOf(after)).not.toContain(`Background session ${sessionId}`);
    expect(unifiedExecManager.exitedUnread(owned)).toEqual([]);
    const reread = await asChat('wfr_background_owner', 'write_stdin', { session_id: sessionId, chars: '' });
    expect(failed(reread), textOf(reread)).toBe(false);
    expect(textOf(reread)).toContain('Retained output');
    expect(textOf(reread)).toContain('background-e2e-once');
    expect(textOf(reread)).toContain('Process exited with code 7');
    const forbidden = await asChat('wfr_background_other', 'write_stdin', { session_id: sessionId, chars: '' });
    expect(failed(forbidden)).toBe(true);
    expect(textOf(forbidden)).not.toContain('background-e2e-once');
    const direct = await asChat('wfr_background_owner', 'exec_command', {
      cmd: IS_WINDOWS ? "Write-Output 'direct-result'; exit 0" : "printf '%s\\n' direct-result",
      workdir: '/workspace', yield_time_ms: 10000
    });
    expect(failed(direct), textOf(direct)).toBe(false);
    const completedId = Number(textOf(direct).match(/Completed session ID: (\d+)/)?.[1]);
    expect(Number.isInteger(completedId)).toBe(true);
    const directRead = await asChat('wfr_background_owner', 'write_stdin', { session_id: completedId, chars: '' });
    expect(failed(directRead), textOf(directRead)).toBe(false);
    expect(textOf(directRead)).toContain('direct-result');
  });

  it('reoffers completed output after the real HTTP connection closes before publication', async () => {
    const requestId = 'wfr_background_disconnect';
    expect(prove(requestId, 'conv-background-disconnect')).toBe('stored');
    const started = await asChat(requestId, 'exec_command', {
      cmd: IS_WINDOWS ? "Start-Sleep -Milliseconds 650; Write-Output 'transport-replay'" : "sleep 0.65; echo transport-replay",
      workdir: '/workspace', yield_time_ms: 250
    });
    expect(failed(started), textOf(started)).toBe(false);
    const id = Number(textOf(started).match(/Process running with session ID (\d+)/)?.[1]);
    expect(Number.isInteger(id), textOf(started)).toBe(true);
    // Match the adjacent real-process test's deadline: PowerShell startup competes with
    // native compilation in the full suite and is not bounded by this command's 650 ms sleep.
    await vi.waitFor(() => expect(unifiedExecManager.exitedUnread(new Set([id]))).toHaveLength(1), {
      timeout: 5_000, interval: 20
    });
    const offer = unifiedExecManager.offerCompletedOutput.bind(unifiedExecManager);
    let publication: Parameters<typeof offer>[1] | undefined;
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    const spy = vi.spyOn(unifiedExecManager, 'offerCompletedOutput').mockImplementation(async (...args) => {
      const result = await offer(...args);
      publication = args[1];
      await gate;
      return result;
    });
    const controller = new AbortController();
    const aborted = fetch(endpoint.url, {
      method: 'POST', signal: controller.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-request-id': requestId },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'read', arguments: { paths: ['/workspace/src/app.ts'] } } })
    }).catch(() => null);
    try {
      await vi.waitFor(() => expect(publication).toBeDefined());
      controller.abort();
      await aborted;
      await vi.waitFor(() => expect(publication?.failed).toBe(true));
    } finally { unblock(); spy.mockRestore(); }
    const replay = await asChat(requestId, 'read', { paths: ['/workspace/src/app.ts'] });
    expect(textOf(replay)).toContain('transport-replay');
    expect(unifiedExecManager.exitedUnread(new Set([id]))).toHaveLength(1);
    // Receipts require a strictly later invocation timestamp. Fast CI can receive both
    // HTTP responses in one millisecond, which is intentionally not a receipt boundary.
    const replayReceivedAt = Date.now();
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(replayReceivedAt));
    const receipt = await asChat(requestId, 'read', { paths: ['/workspace/src/app.ts'] });
    expect(textOf(receipt)).not.toContain('transport-replay');
    expect(unifiedExecManager.exitedUnread(new Set([id]))).toEqual([]);
  });

  it('refuses new commands at the unread-result bound, delivers a result, then admits after automatic receipt', async () => {
    const conversationId = 'conv-background-admission';
    const sessionIds: number[] = [];

    for (let index = 0; index < MAX_UNREAD_EXEC_RESULTS_PER_CONVERSATION; index++) {
      const requestId = `wfr_background_admission_${index}`;
      expect(prove(requestId, conversationId)).toBe('stored');
      const started = await asChat(requestId, 'exec_command', {
        cmd: IS_WINDOWS
          ? `while (!(Test-Path './delivery-release')) { Start-Sleep -Milliseconds 30 }; Write-Output 'owed-${index}'; exit ${index + 1}`
          : `while [ ! -f ./delivery-release ]; do sleep 0.03; done; printf '%s\\n' owed-${index}; exit ${index + 1}`,
        workdir: '/workspace',
        yield_time_ms: 100
      });
      const sessionId = Number(textOf(started).match(/Process running with session ID (\d+)/)?.[1]);
      expect(Number.isInteger(sessionId), textOf(started)).toBe(true);
      sessionIds.push(sessionId);
    }

    await fs.writeFile(path.join(approved, 'delivery-release'), 'ready');
    await vi.waitFor(
      () => expect(backgroundExecObligations(`session-${conversationId}`).exitedUnread.map((row) => row.processId)).toEqual(
        [...sessionIds].sort((left, right) => left - right)
      ),
      { timeout: 8_000, interval: 25 }
    );

    const blockedRequest = 'wfr_background_admission_blocked';
    expect(prove(blockedRequest, conversationId)).toBe('stored');
    const offer = unifiedExecManager.offerCompletedOutput.bind(unifiedExecManager);
    let publication: Parameters<typeof offer>[1] | undefined;
    const published = vi.spyOn(unifiedExecManager, 'offerCompletedOutput').mockImplementation(async (...args) => {
      publication = args[1];
      return offer(...args);
    });
    let blocked: Awaited<ReturnType<typeof asChat>>;
    try {
      blocked = await asChat(blockedRequest, 'exec_command', {
        cmd: IS_WINDOWS ? "Write-Output 'must-not-run'" : "printf '%s\\n' must-not-run",
        workdir: '/workspace'
      });
      // A later invocation acknowledges only a successfully published page whose completion
      // timestamp is strictly earlier. Observe that boundary instead of retrying commands.
      await vi.waitFor(() => {
        expect(publication?.failed).toBe(false);
        expect(publication?.completedAt).toBeTypeOf('number');
        expect(Date.now()).toBeGreaterThan(publication!.completedAt!);
      });
    } finally {
      published.mockRestore();
    }
    expect(failed(blocked)).toBe(true);
    expect(textOf(blocked)).toContain('EXEC_RESULTS_UNREAD');
    for (const sessionId of sessionIds) expect(textOf(blocked)).toContain(String(sessionId));

    expect(textOf(blocked)).toMatch(/Background session \d+ completed/);
    expect(textOf(blocked)).toContain('owed-');

    const admitted = await asChat(blockedRequest, 'exec_command', {
      cmd: IS_WINDOWS ? "Write-Output 'admitted-after-drain'" : "printf '%s\\n' admitted-after-drain",
      workdir: '/workspace',
      yield_time_ms: 5_000
    });
    expect(failed(admitted), textOf(admitted)).toBe(false);
    expect(textOf(admitted)).toContain('admitted-after-drain');

    for (const sessionId of sessionIds.slice(1)) {
      await asChat(blockedRequest, 'write_stdin', { session_id: sessionId, chars: '' });
    }
    await fs.unlink(path.join(approved, 'delivery-release'));
  });

  it('pings a live session left unpolled once, without blocking work or reaching another chat', async () => {
    expect(prove('wfr_background_unattended', 'conv-background-unattended')).toBe('stored');
    expect(prove('wfr_background_stranger', 'conv-background-stranger')).toBe('stored');
    const started = await asChat('wfr_background_unattended', 'exec_command', {
      cmd: IS_WINDOWS ? 'Start-Sleep -Seconds 30' : 'sleep 30',
      workdir: '/workspace',
      yield_time_ms: 250
    });
    const sessionId = Number(textOf(started).match(/Process running with session ID (\d+)/)?.[1]);
    expect(Number.isInteger(sessionId), textOf(started)).toBe(true);

    try {
      // Inside the threshold a live session is just work in progress, and says nothing.
      const quiet = await asChat('wfr_background_unattended', 'read', { paths: ['/workspace/src/app.ts'] });
      expect(textOf(quiet)).not.toContain(`Background session ${sessionId}`);

      backdateExecAttendanceForTests(sessionId, UNATTENDED_EXEC_NOTICE_MS + 60_000);

      const stranger = await asChat('wfr_background_stranger', 'read', { paths: ['/workspace/src/app.ts'] });
      expect(textOf(stranger)).not.toContain(`Background session ${sessionId}`);

      const pinged = await asChat('wfr_background_unattended', 'read', { paths: ['/workspace/src/app.ts'] });
      expect(textOf(pinged)).toContain(`Background session ${sessionId} has been running unpolled for 3m`);
      expect(textOf(pinged)).toContain(`write_stdin(session_id=${sessionId}, chars="")`);

      // A published reminder is suppressed until attendance starts a new idle span.
      expect(prove('wfr_background_unattended_next', 'conv-background-unattended')).toBe('stored');
      const again = await asChat('wfr_background_unattended_next', 'read', { paths: ['/workspace/src/app.ts'] });
      expect(textOf(again)).not.toContain(`Background session ${sessionId}`);

      // A reminder is not admission pressure. The session it names may be the point of the turn,
      // so unlike a completed unread result it never spends the exec_command budget.
      const admitted = await asChat('wfr_background_unattended', 'exec_command', {
        cmd: IS_WINDOWS ? "Write-Output 'still-admitted'" : "printf '%s\n' still-admitted",
        workdir: '/workspace',
        yield_time_ms: 5_000
      });
      expect(failed(admitted), textOf(admitted)).toBe(false);
      expect(textOf(admitted)).toContain('still-admitted');
    } finally {
      await unifiedExecManager.terminateProcess(sessionId);
    }
  });

  it('restarts the unattended clock when the owner polls, rather than reminding it of what it just did', async () => {
    const requestId = 'wfr_background_attended_' + randomBytes(8).toString('hex');
    expect(prove(requestId, 'conv-background-attended')).toBe('stored');
    const started = await asChat(requestId, 'exec_command', {
      cmd: IS_WINDOWS
        ? "while ($true) { Write-Output 'tick'; Start-Sleep -Milliseconds 200 }"
        : "while true; do printf '%s\n' tick; sleep 0.2; done",
      workdir: '/workspace',
      yield_time_ms: 250
    });
    const sessionId = Number(textOf(started).match(/Process running with session ID (\d+)/)?.[1]);
    expect(Number.isInteger(sessionId), textOf(started)).toBe(true);

    try {
      backdateExecAttendanceForTests(sessionId, UNATTENDED_EXEC_NOTICE_MS + 60_000);
      const polled = await asChat(requestId, 'write_stdin', {
        session_id: sessionId,
        // A cold PowerShell can take longer than the default poll to produce its first tick.
        chars: '',
        yield_time_ms: 10_000
      });
      expect(failed(polled), textOf(polled)).toBe(false);
      expect(textOf(polled)).toContain('tick');
      // The mark lands before the wait, so the poll cannot report the session it is attending.
      expect(textOf(polled)).not.toContain('has been running unpolled');

      const after = await asChat(requestId, 'read', { paths: ['/workspace/src/app.ts'] });
      expect(textOf(after)).not.toContain(`Background session ${sessionId}`);
    } finally {
      await unifiedExecManager.terminateProcess(sessionId);
    }
  });

  it('names a still-running identical command from the same chat, and still starts the new one', async () => {
    expect(prove('wfr_duplicate_first', 'conv-duplicate')).toBe('stored');
    expect(prove('wfr_duplicate_retry', 'conv-duplicate')).toBe('stored');
    expect(prove('wfr_duplicate_stranger', 'conv-duplicate-stranger')).toBe('stored');
    const cmd = IS_WINDOWS ? 'Start-Sleep -Seconds 30' : 'sleep 30';
    const sessionOf = (result: Awaited<ReturnType<typeof asChat>>) =>
      Number(textOf(result).match(/Process running with session ID (\d+)/)?.[1]);
    const started: number[] = [];
    try {
      const first = await asChat('wfr_duplicate_first', 'exec_command', { cmd, workdir: '/workspace', yield_time_ms: 250 });
      started.push(sessionOf(first));
      expect(Number.isInteger(started[0]), textOf(first)).toBe(true);
      expect(textOf(first)).not.toContain('still running from earlier');

      // Another chat running the same command is its own business.
      const stranger = await asChat('wfr_duplicate_stranger', 'exec_command', { cmd, workdir: '/workspace', yield_time_ms: 250 });
      started.push(sessionOf(stranger));
      expect(textOf(stranger)).not.toContain('still running from earlier');

      // A different folder is a different command.
      await fs.mkdir(path.join(approved, 'elsewhere'), { recursive: true });
      const elsewhere = await asChat('wfr_duplicate_retry', 'exec_command', { cmd, workdir: '/workspace/elsewhere', yield_time_ms: 250 });
      started.push(sessionOf(elsewhere));
      expect(textOf(elsewhere)).not.toContain('still running from earlier');

      // The retry in the same chat and folder is not refused: running twice can be deliberate.
      const retry = await asChat('wfr_duplicate_retry', 'exec_command', { cmd, workdir: '/workspace', yield_time_ms: 250 });
      started.push(sessionOf(retry));
      expect(failed(retry), textOf(retry)).toBe(false);
      expect(Number.isInteger(started[3]), textOf(retry)).toBe(true);
      expect(started[3]).not.toBe(started[0]);
      expect(textOf(retry)).toContain(`still running from earlier in this chat as session ${started[0]} `);
      expect(textOf(retry)).toContain(`write_stdin(session_id=${started[0]}, chars="")`);
      // The structured result is what ChatGPT gives the model; the note must be in it.
      expect(retry.body.result?.structuredContent?.supplemental_context)
        .toContain(`still running from earlier in this chat as session ${started[0]} `);
      expect(first.body.result?.structuredContent).not.toHaveProperty('supplemental_context');

      // Delivery's own appendix (here the reminder about an unpolled session) joins the handler's
      // note in that field instead of replacing it.
      backdateExecAttendanceForTests(started[0]!, UNATTENDED_EXEC_NOTICE_MS + 60_000);
      expect(prove('wfr_duplicate_again', 'conv-duplicate')).toBe('stored');
      const again = await asChat('wfr_duplicate_again', 'exec_command', { cmd, workdir: '/workspace', yield_time_ms: 250 });
      started.push(sessionOf(again));
      const context = String(again.body.result?.structuredContent?.supplemental_context ?? '');
      expect(context).toContain('still running from earlier in this chat');
      expect(context).toContain(`Background session ${started[0]} has been running unpolled`);
      expect(context.indexOf('still running from earlier')).toBeLessThan(context.indexOf(`Background session ${started[0]}`));
    } finally {
      for (const id of started) if (Number.isInteger(id)) await unifiedExecManager.terminateProcess(id);
    }
  });
});

describe('the outcome a shell command is recorded with', () => {
  /** Runs `noteExec` the way a tool does, and reports what the recorder would store. */
  const outcomeOf = (
    result: { exitCode: number | null; timedOut?: boolean },
    preset: ToolOutcome | null = null
  ) => {
    const context: CallContext = {
      startedAt: Date.now(),
      transportKey: null,
      agent: null,
      caller: { transportKey: null, requestId: null, conversationId: null },
      outcome: preset,
      evidence: emptyEvidence()
    };
    runInCallContext(context, () => noteExec(result));
    // Nothing set means the dispatcher's fallback applies, and for a non-error tool result
    // that fallback is `ok` — which is exactly the bug this covers.
    return context.outcome ?? 'ok';
  };

  it('calls a completed non-zero exit the child’s own failure, not a success', () => {
    expect(outcomeOf({ exitCode: 1 })).toBe('process_exit_nonzero');
    expect(outcomeOf({ exitCode: 3 })).toBe('process_exit_nonzero');
  });

  it('leaves a clean exit and a still-running process alone', () => {
    expect(outcomeOf({ exitCode: 0 })).toBe('ok');
    // Still running: it has not failed yet, and saying it did would be a lie about a
    // dev server that is doing exactly what was asked of it.
    expect(outcomeOf({ exitCode: null })).toBe('ok');
  });

  it('blames this connector for a timeout, not the child', () => {
    expect(outcomeOf({ exitCode: null, timedOut: true })).toBe('tool_internal_error');
    expect(outcomeOf({ exitCode: 1, timedOut: true })).toBe('tool_internal_error');
  });

  it('never overwrites an outcome the tool layer set deliberately', () => {
    expect(outcomeOf({ exitCode: 1 }, 'tool_rejected')).toBe('tool_rejected');
  });

  it('does not let the guard downgrade a command error back to ok', () => {
    const context: CallContext = {
      startedAt: Date.now(),
      transportKey: null,
      agent: null,
      caller: { transportKey: null, requestId: null, conversationId: null },
      outcome: null,
      evidence: emptyEvidence()
    };
    runInCallContext(context, () => {
      noteExec({ exitCode: 7 });
      // This is what guard() does when the tool returns a normal ToolResult whose text says
      // the child exited non-zero. The more specific process outcome must survive it.
      noteOutcome('ok');
    });
    expect(context.outcome).toBe('process_exit_nonzero');
  });
});


/**
 * The user's own stop for a ChatGPT turn the page will not stop.
 *
 * The property under test is not "a flag is read" but the whole join: a block is stored against
 * a *conversation*, and the thing arriving over HTTP is a *request id*, so every assertion here
 * goes through the same exact ownership proof the connector uses in production. The two failure
 * directions matter equally — a block that does not reach the rogue chat is useless, and a block
 * that reaches anyone else is worse than useless.
 */
describe('blocked chats', () => {
  const ROGUE = 'conv-blocked-rogue';
  const BYSTANDER = 'conv-innocent-bystander';
  let proofSeq = 0;

  /** Proves one request id belongs to a chat, exactly as the page evidence path would. */
  const owned = (conversationId: string): string => {
    const requestId = `wfr_block_${++proofSeq}`;
    expect(
      observeRequestCorrelation({
        requestId,
        conversationId,
        sessionId: 'session-blocked-chats',
        messageId: `message-block-${proofSeq}`,
        tool: 'read',
        observedAt: Date.now()
      })
    ).toBe('stored');
    return requestId;
  };

  /** Same proof, but tied to a real durable session so app notices can be asserted. */
  const ownedSession = (conversationId: string, sessionId: string): string => {
    const requestId = `wfr_block_session_${++proofSeq}`;
    expect(
      observeRequestCorrelation({
        requestId,
        conversationId,
        sessionId,
        messageId: `message-block-session-${proofSeq}`,
        tool: 'read',
        observedAt: Date.now()
      })
    ).toBe('stored');
    return requestId;
  };

  /**
   * The same proof, deliberately late: the page reporting *after* the call has already landed.
   *
   * This is the ordinary order, not an exotic one. A turn's first call races its own evidence,
   * and the wedged page this feature exists for is the slowest reporter there is. The recorder
   * has always waited for exactly this and filed the call under the chat it proves, which is why
   * a blocked chat could be seen running tools in its own timeline.
   */
  const provenLate = (conversationId: string, afterMs: number): string => {
    const seq = ++proofSeq;
    const requestId = `wfr_block_late_${seq}`;
    setTimeout(() => {
      observeRequestCorrelation({
        requestId,
        conversationId,
        sessionId: 'session-blocked-chats',
        messageId: `message-block-${seq}`,
        tool: 'read',
        observedAt: Date.now()
      });
    }, afterMs).unref?.();
    return requestId;
  };

  const readAs = (requestId: string | null, virtualPath = '/workspace/notes.txt'): Promise<any> =>
    modern(
      'tools/call',
      { name: 'read', arguments: { paths: [virtualPath] } },
      requestId ? { 'x-request-id': `${requestId}/att1` } : {}
    );

  beforeEach(() => {
    resetBlockedChatsForTests();
    resetTrustedChatsForTests();
    resetAgentsForTests();
    onSwarmPersistNow(async () => undefined);
    onSpawnRequest(() => undefined);
    getConfig().multiAgent.strictChatAllowlist = false;
  });
  afterAll(() => {
    resetBlockedChatsForTests();
    resetTrustedChatsForTests();
    resetAgentsForTests();
    getConfig().multiAgent.strictChatAllowlist = false;
  });

  // `ui.rotateStopFallback`: while the app stops a turn to continue it in a fresh one, a call of that
  // chat is refused, not run, so a Stop landing mid-call cannot make the model run it twice.
  it('refuses, without running it, a call of a chat whose turn is being continued in a fresh one', async () => {
    const { armRotationFence, clearRotationFence } = await import('../src/main/rotation-fence.js');
    armRotationFence(ROGUE, 'turn-being-stopped');
    try {
      const reply = await readAs(owned(ROGUE));
      expect(failed(reply)).toBe(true);
      expect(textOf(reply)).toContain('TURN_CONTINUING');
      expect(textOf(reply)).toMatch(/was not run/i);
      expect(textOf(reply)).not.toContain('/workspace/notes.txt');
    } finally { clearRotationFence(ROGUE); }
    // Lifted: the same call runs again.
    expect(failed(await readAs(owned(ROGUE)))).toBe(false);
  });

  it('refuses a blocked chat’s call and tells the model to stop instead of retrying', async () => {
    setChatBlocked(ROGUE, true);
    const reply = await readAs(owned(ROGUE));
    const text = textOf(reply);

    expect(failed(reply)).toBe(true);
    expect(text).toContain('CHAT_BLOCKED');
    // The refusal has to end the turn, so it must forbid the retry loop a bare error invites
    // and name the one action that finishes.
    expect(text).toMatch(/no further tool calls/i);
    expect(text).toMatch(/final answer/i);
    // And no work may have happened behind it: the refusal is the whole result.
    expect(text).not.toContain('/workspace/notes.txt');
  });

  it('blocks every tool the chat has, not only the one it was blocked during', async () => {
    ctx.caps = withCaps({ command: true, create: true, edit: true });
    ctx.readOnly = false;
    setChatBlocked(ROGUE, true);

    for (const call of [
      { name: 'read', arguments: { paths: ['/workspace/notes.txt'] } },
      { name: 'exec_command', arguments: { cmd: 'echo rogue', workdir: '/workspace' } },
      { name: 'apply_patch', arguments: { patch: addPatch('/workspace/blocked.txt', ['nope']) } }
    ]) {
      const reply = await modern('tools/call', call, { 'x-request-id': `${owned(ROGUE)}/att1` });
      expect(textOf(reply), call.name).toContain('CHAT_BLOCKED');
    }
    // apply_patch was refused before it ran, not after it wrote.
    await expect(fs.access(path.join(approved, 'blocked.txt'))).rejects.toThrow();
  });

  it('never touches another chat, or a call it cannot place at all', async () => {
    setChatBlocked(ROGUE, true);

    const other = await readAs(owned(BYSTANDER));
    expect(failed(other)).toBe(false);
    expect(textOf(other)).toContain('/workspace/notes.txt');

    // No proof, no conversation, no block. Refusing here would punish an unrelated chat — or
    // a phone — for a turn this app cannot even show was theirs.
    const unproven = await readAs(null);
    expect(failed(unproven)).toBe(false);
    expect(textOf(unproven)).toContain('/workspace/notes.txt');
  });

  it('refuses the call whose page evidence proves the blocked chat only after it arrives', async () => {
    setChatBlocked(ROGUE, true);

    const reply = await readAs(provenLate(ROGUE, 40));

    expect(failed(reply)).toBe(true);
    expect(textOf(reply)).toContain('CHAT_BLOCKED');
    // The point of the whole gate: the file was never read, so there is nothing to file under
    // the blocked chat's timeline afterwards.
    expect(textOf(reply)).not.toContain('/workspace/notes.txt');
  });

  it('still lets a call through when the page never proves it at all', async () => {
    setChatBlocked(ROGUE, true);

    // The wait is bounded by the same window attribution uses, and it ends the same way:
    // unproven is unproven. A phone, or a chat with no extension behind it, is not the rogue
    // turn and is not refused for failing to prove it is not.
    const reply = await readAs('wfr_block_never_proven');

    expect(failed(reply)).toBe(false);
    expect(textOf(reply)).toContain('/workspace/notes.txt');
  });

  it('gives the chat its tools back the moment it is released, same request id and all', async () => {
    const requestId = owned(ROGUE);
    setChatBlocked(ROGUE, true);
    expect(textOf(await readAs(requestId))).toContain('CHAT_BLOCKED');

    setChatBlocked(ROGUE, false);
    const after = await readAs(requestId);
    expect(failed(after)).toBe(false);
    expect(textOf(after)).toContain('/workspace/notes.txt');
  });

  it('strict mode refuses untrusted and unattributed calls, then admits only the exact trusted chat', async () => {
    getConfig().multiAgent.strictChatAllowlist = true;

    const untrusted = await readAs(owned(BYSTANDER));
    expect(failed(untrusted)).toBe(true);
    expect(textOf(untrusted)).toContain('CHAT_NOT_TRUSTED');
    expect(textOf(untrusted)).toMatch(/⋯ menu in the app's sidebar/);
    expect(textOf(untrusted)).toContain('Trust chat');
    // VM, 2026-10-20: refused here, the model ran the same command through the other computer's app.
    expect(textOf(untrusted)).toContain('Do not send it to another app or connector instead');
    expect(textOf(untrusted)).not.toContain('Sessions');
    expect(textOf(untrusted)).not.toContain('/workspace/notes.txt');

    const unattributed = await readAs(null);
    expect(failed(unattributed)).toBe(true);
    expect(textOf(unattributed)).toContain('CHAT_NOT_TRUSTED');

    await setChatTrusted(BYSTANDER, true);
    const trusted = await readAs(owned(BYSTANDER));
    expect(failed(trusted)).toBe(false);
    expect(textOf(trusted)).toContain('/workspace/notes.txt');
  });

  it('strict mode waits for late exact proof and block still wins over trust', async () => {
    getConfig().multiAgent.strictChatAllowlist = true;
    await setChatTrusted(ROGUE, true);

    const trustedLate = await readAs(provenLate(ROGUE, 40));
    expect(failed(trustedLate)).toBe(false);
    expect(textOf(trustedLate)).toContain('/workspace/notes.txt');

    setChatBlocked(ROGUE, true);
    const blocked = await readAs(owned(ROGUE));
    expect(failed(blocked)).toBe(true);
    expect(textOf(blocked)).toContain('CHAT_BLOCKED');
    expect(textOf(blocked)).not.toContain('CHAT_NOT_TRUSTED');
  });

  it('lets a trusted prime worker use tools and revokes it with the prime', async () => {
    const prime = 'strict-prime-owner';
    const worker = 'strict-worker-owned';
    getConfig().multiAgent.strictChatAllowlist = true;
    const run = spawn({ caller: { conversationId: prime }, workers: [{ task: 'read the project' }] });
    expect(bindConversation('worker-1', worker, run.runId)).toBe(true);

    await setChatTrusted(prime, true);
    const allowed = await readAs(owned(worker));
    expect(failed(allowed), textOf(allowed)).toBe(false);
    expect(textOf(allowed)).toContain('/workspace/notes.txt');

    await setChatTrusted(prime, false);
    const untrusted = await readAs(owned(worker));
    expect(failed(untrusted)).toBe(true);
    expect(textOf(untrusted)).toContain('CHAT_NOT_TRUSTED');

    await setChatTrusted(prime, true);
    setChatBlocked(prime, true);
    const parentBlocked = await readAs(owned(worker));
    expect(failed(parentBlocked)).toBe(true);
    expect(textOf(parentBlocked)).toContain('CHAT_NOT_TRUSTED');
  });

  it('tells a refused worker to use its main chat\'s menu in the sidebar', async () => {
    const prime = 'strict-worker-notice-prime';
    const worker = 'strict-worker-notice-child';
    const primeSession = await createSession({ title: 'strict worker notice prime', conversationId: prime });
    const workerSession = await createSession({
      title: 'strict worker notice child', conversationId: worker,
      origin: { kind: 'worker', fromSessionId: primeSession.id, agentId: 'worker-1', task: 'read the project' }
    });
    getConfig().multiAgent.strictChatAllowlist = true;
    const run = spawn({ caller: { conversationId: prime }, workers: [{ task: 'read the project' }] });
    expect(bindConversation('worker-1', worker, run.runId)).toBe(true);

    const refused = await readAs(ownedSession(worker, workerSession.id));
    expect(failed(refused)).toBe(true);
    const notices = (await readRecentEvents(workerSession.id, 20))
      .filter(event => event.kind === 'progress' && /worker whose main chat/i.test(event.message.text));
    expect(notices).toHaveLength(1);
    const copy = notices[0]?.kind === 'progress' ? notices[0].message.text : '';
    expect(copy).toMatch(/main chat's ⋯ menu in the sidebar/);
    expect(copy).toContain('Trust chat');
    expect(copy).toContain('Release chat');
    expect(copy).not.toContain('Sessions');
  });

  it('keeps durable worker identity fail-closed after broker provenance expires', async () => {
    const worker = 'strict-worker-durable-origin';
    const session = await createSession({
      title: 'strict durable worker origin',
      conversationId: worker,
      origin: { kind: 'worker', fromSessionId: null, agentId: 'worker-9', task: 'old worker task' }
    });
    getConfig().multiAgent.strictChatAllowlist = true;
    // Simulate a pre-fix direct worker Trust entry that outlived the broker family's bounded
    // active/dormant/retired retention. Durable session origin must still keep it fail-closed.
    await setChatTrusted(worker, true);

    const refused = await readAs(ownedSession(worker, session.id));
    expect(failed(refused)).toBe(true);
    expect(textOf(refused)).toContain('CHAT_NOT_TRUSTED');
    const notices = (await readRecentEvents(session.id, 20))
      .filter(event => event.kind === 'progress' && /app-created worker/.test(event.message.text));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.kind === 'progress' && notices[0].message.text).toContain('the main chat that started it is not proven yet');
  });

  it('keeps a trusted chat authorized only after its Compact & Resume successor commits', async () => {
    const chatA = 'f0f00009-1111-4111-8111-111111111111';
    const chatB = 'f0f00010-1111-4111-8111-111111111111';
    const chatC = 'f0f00012-1111-4111-8111-111111111111';
    const summary = await createSession({ title: 'strict resume owner', conversationId: chatA });
    getConfig().multiAgent.strictChatAllowlist = true;
    await setChatTrusted(chatA, true);

    const opened = await openContinuationNow(summary.id, chatA, false);
    expect((await beginContinuationSourceSendNow(opened.token))?.allowed).toBe(true);
    expect(await dispatchContinuationSourceSendNow(opened.token)).toBe(true);
    await attachSummary(opened.token, 'STRICT_RESUME_SUMMARY\n'.repeat(40));
    expect(await claimContinuationNow(opened.token, 'strict-resume-document')).not.toBeNull();

    const beforeCommit = await readAs(ownedSession(chatB, summary.id));
    expect(failed(beforeCommit)).toBe(true);
    expect(textOf(beforeCommit)).toContain('CHAT_NOT_TRUSTED');

    expect(await commitContinuation(opened.token, chatB)).toBe(true);
    const afterCommit = await readAs(ownedSession(chatB, summary.id));
    expect(failed(afterCommit), textOf(afterCommit)).toBe(false);
    expect(textOf(afterCommit)).toContain('/workspace/notes.txt');

    // The durable lineage remains transitive across later committed resumes; B has no copied
    // Trust bit of its own, so C still derives from the original explicit source A.
    expect(await rebindSession(summary.id, chatB, chatC, 'handoff-resume-chain-0001')).toBe(true);
    const afterSecondCommit = await readAs(ownedSession(chatC, summary.id));
    expect(failed(afterSecondCommit), textOf(afterSecondCommit)).toBe(false);
    expect(textOf(afterSecondCommit)).toContain('/workspace/notes.txt');

    await setChatTrusted(chatA, false);
    const revoked = await readAs(ownedSession(chatC, summary.id));
    expect(failed(revoked)).toBe(true);
    expect(textOf(revoked)).toContain('CHAT_NOT_TRUSTED');

    await setChatTrusted(chatA, true);
    setChatBlocked(chatB, true);
    const intermediateBlocked = await readAs(ownedSession(chatC, summary.id));
    expect(failed(intermediateBlocked)).toBe(true);
    expect(textOf(intermediateBlocked)).toContain('CHAT_NOT_TRUSTED');
    setChatBlocked(chatB, false);
    setChatBlocked(chatA, true);
    const sourceBlocked = await readAs(ownedSession(chatC, summary.id));
    expect(failed(sourceBlocked)).toBe(true);
    expect(textOf(sourceBlocked)).toContain('CHAT_NOT_TRUSTED');
  });

  it('records one visible notice when strict mode refuses an attributed untrusted chat', async () => {
    const conversationId = 'f0f00011-1111-4111-8111-111111111111';
    const session = await createSession({ title: 'strict refusal notice', conversationId });
    getConfig().multiAgent.strictChatAllowlist = true;

    const parallel = await Promise.all([
      readAs(ownedSession(conversationId, session.id)),
      readAs(ownedSession(conversationId, session.id))
    ]);
    expect(parallel.every(reply => textOf(reply).includes('CHAT_NOT_TRUSTED'))).toBe(true);
    const notes = (await readRecentEvents(session.id, 20))
      .filter(event => event.kind === 'progress' && /untrusted chat was refused/.test(event.message.text));
    expect(notes).toHaveLength(1);
    const copy = notes[0]?.kind === 'progress' ? notes[0].message.text : '';
    // The sidebar has one ⋯ menu per row since 7a023be7; there is no ✓ to hover for.
    expect(copy).toMatch(/⋯ menu in the sidebar/);
    expect(copy).toContain('Trust chat');
    expect(copy).not.toContain('Trust (✓)');
    expect(copy).not.toContain('Sessions');

    await setChatTrusted(conversationId, true);
    expect(failed(await readAs(ownedSession(conversationId, session.id)))).toBe(false);
    await setChatTrusted(conversationId, false);
    expect(textOf(await readAs(ownedSession(conversationId, session.id)))).toContain('CHAT_NOT_TRUSTED');
    const nextEpisode = foldProgress(await readRecentEvents(session.id, 20))
      .filter(event => event.kind === 'progress' && /untrusted chat was refused/.test(event.message.text));
    expect(nextEpisode).toHaveLength(2);
  });
});
