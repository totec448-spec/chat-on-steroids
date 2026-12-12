/**
 * The local MCP endpoint.
 *
 * Bound to 127.0.0.1 on an ephemeral port, never 0.0.0.0, so nothing on the LAN can
 * reach it. Four independent checks run before any MCP handling:
 *   1. the request path must carry the per-session secret token
 *   2. the Host header must be loopback (DNS rebinding protection)
 *   3. a present Origin header must be loopback (a browser cannot drive this endpoint)
 *   4. the body must be within a sane size
 *
 * The MCP handler is built per request from live config, so toggling a permission in
 * the UI takes effect on the very next call without restarting anything.
 *
 * Two things here exist purely because of what talks to this server. tunnel-client
 * runs OAuth discovery (RFC 9728) against it on every start and decodes whatever
 * comes back as JSON without looking at the status code, so this server answers the
 * protected-resource metadata request properly and never emits a non-JSON body.
 */

import { noteConnectorUse } from '../connector-proof.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createInboundTiming, formatInboundTiming, requestIdFromHeader, withInboundRequestId } from './inbound.js';
import http from 'node:http';
import type { Socket } from 'node:net';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { getConfig } from '../config.js';
import { logError, logInfo, logWarn } from '../logger.js';
import { buildServer, resetToolClock, type ToolContext } from './tools.js';
import { SURFACE_IDS, configuredConnectorName, type SurfaceId } from './surfaces.js';
import { noteRouteRequestArrived } from '../tunnel/route-settle.js';
import { providerSessionDiagnostic, providerSessionKey } from './provider-session.js';
import { observeProviderSessionRequest } from '../session/correlation.js';

const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface McpEndpoint {
  /** Reuses the endpoint's actual exposure projection; no tool handlers are executed. */
  publication?: (surface: SurfaceId, observe: Parameters<typeof buildServer>[2]) => void;
  port: number;
  /**
   * The Core surface's URL, including its secret path segment.
   *
   * Kept as a named field because Core is the connector the app cannot work without and
   * most callers mean exactly it.
   */
  url: string;
  /**
   * One URL per surface, each with its own token.
   *
   * Separate paths rather than separate ports: one listener is simpler to start, stop and
   * firewall, and a public tunnel that publishes the origin publishes both surfaces with no
   * extra process. What matters for the design is not which socket a request arrived on but
   * which MCP server answers it, and each path is wired to exactly one (see `buildServer`).
   */
  urls: Record<SurfaceId, string>;
  /**
   * Stops accepting new requests and drains accepted ones.
   *
   * Ordinary disconnect/reconnect callers omit `forceAfterMs`: severing an active response
   * after its mutation committed creates an ambiguous retry boundary. Final process shutdown
   * may opt into a bounded force because the process is exiting either way.
   */
  stop: (options?: { forceAfterMs?: number }) => Promise<void>;
}

/** RFC 9728 §3.1: the metadata for a resource at /x lives at /.well-known/…/x. */
const PRM_PREFIX = '/.well-known/oauth-protected-resource';

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Everything that is not the MCP endpoint answers with JSON.
 *
 * The reason is not tidiness. tunnel-client's OAuth discovery decodes the body of
 * these probes as JSON whatever the status code is, so a plain-text "Not found"
 * surfaced as `invalid character 'N' looking for beginning of value` and left the
 * client's OAuth state permanently in a failed state.
 */
function jsonError(res: http.ServerResponse, status: number, error: string): void {
  const body = JSON.stringify({ error });
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

/**
 * Buffers an HTTP body before adapter admission, irrespective of Content-Length.
 *
 * The MCP Node adapter otherwise concatenates a chunked/missing-length request to an
 * unbounded JS string before parsing it. Stop retaining bytes at the same 8 MiB limit the
 * header guard advertises, answer immediately, and drain the remaining socket bytes without
 * keeping them in memory.
 */
function readBoundedJsonBody(
  req: http.IncomingMessage
): Promise<{ body?: unknown; error?: 'payload_too_large' | 'invalid_json' }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;

    const finish = (value: { body?: unknown; error?: 'payload_too_large' | 'invalid_json' }): void => {
      if (done) return;
      done = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.length;
      if (total > MAX_BODY_BYTES) {
        finish({ error: 'payload_too_large' });
        // Do not leave the unread request applying backpressure to this connection. Its
        // remaining bytes are discarded by Node rather than accumulated by us.
        req.resume();
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = (): void => {
      try {
        const text = Buffer.concat(chunks, total).toString('utf8');
        finish({ body: text.length === 0 ? null : JSON.parse(text) });
      } catch {
        finish({ error: 'invalid_json' });
      }
    };
    const onError = (): void => finish({ error: 'invalid_json' });

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

/**
 * RFC 9728 protected resource metadata.
 *
 * This server is not protected by OAuth — the unguessable path token is what
 * authorises a caller — so the document names the resource and lists no
 * authorization server. That is the truthful "no OAuth here" answer, and it is what
 * stops a client from either failing discovery or trying to start an OAuth flow.
 *
 * It is served only at the token-qualified URL. Anyone who can form that URL already
 * knows the token, so the `resource` field gives nothing away; serving it at the bare
 * /.well-known root would hand the token to any local process that asked.
 */
function protectedResourceMetadata(resource: string, resourceName: string): string {
  return JSON.stringify({
    resource,
    resource_name: resourceName,
    authorization_servers: [],
    scopes_supported: []
  });
}

/**
 * When ChatGPT last actually reached this app, epoch ms.
 *
 * This is the only end-to-end proof that exists: the tunnel can be up and OpenAI
 * reachable while ChatGPT still refuses to call the connector, and only a request
 * landing here distinguishes those two.
 */
let requestSeenAt: number | null = null;
/**
 * The same clock per connector.
 *
 * With two connectors, "ChatGPT reached this app" no longer means "both connectors were
 * created and work". A user whose Core connector is healthy and who never added the
 * optional Desktop one would otherwise be shown a finished setup, so the setup screen
 * asks each surface for itself.
 */
const surfaceRequestAt = new Map<SurfaceId, number>();

export function lastRequestAt(surface?: SurfaceId): number | null {
  if (surface === undefined) return requestSeenAt;
  return surfaceRequestAt.get(surface) ?? null;
}

/**
 * Lets the self-test call this server without being mistaken for ChatGPT.
 *
 * The self-test drives the loopback endpoint over real HTTP, so without this it would
 * set the clock above and turn the one honest end-to-end signal into a green light
 * this app switched on itself. The value is random per session and never leaves the
 * process, so nothing outside can claim to be the self-test.
 */
const SELF_TEST_HEADER = 'x-local-self-test';
const TUNNEL_PROBE_HEADER = 'x-local-tunnel-probe';
let selfTestToken = randomBytes(16).toString('hex');
let tunnelProbeToken = randomBytes(16).toString('hex');

export function selfTestHeaders(): Record<string, string> {
  return { [SELF_TEST_HEADER]: selfTestToken };
}

/** Header injected only into tunnel-client's own discovery/startup probes. */
export function tunnelProbeHeaders(): Record<string, string> {
  return { [TUNNEL_PROBE_HEADER]: tunnelProbeToken };
}

/**
 * Starts the local MCP server.
 *
 * `getContext` is called on every request so that roots and capabilities are read
 * fresh; nothing about the permission state is captured at startup.
 */
interface SurfaceExposure {
  finishTool: boolean;
  userRequests: boolean;
  caps: ToolContext['caps'] | null;
  sessionTools: boolean;
  agentTools: boolean;
  find: boolean | null;
  linuxDesktop: boolean;
}

/**
 * What each independently discoverable connector has already exposed.
 *
 * Core and Desktop share one loopback listener, but they are separate MCP servers to the
 * client. Keeping this as one global snapshot let a Desktop request freeze Core's mutually
 * exclusive `find`/exec choice before Core had ever been discovered, and it could similarly
 * preserve Core-only feature exposure solely because the other connector was queried first.
 * Monotonicity therefore has to be per surface, which is the same boundary ChatGPT caches.
 */
const surfaceExposure = new Map<SurfaceId, SurfaceExposure>();

function exposureFor(surface: SurfaceId): SurfaceExposure {
  let state = surfaceExposure.get(surface);
  if (!state) {
    state = { finishTool: false, userRequests: false, caps: null, sessionTools: false, agentTools: false, find: null, linuxDesktop: false };
    surfaceExposure.set(surface, state);
  }
  return state;
}

/**
 * Forgets what this endpoint has ever exposed, so the next snapshot is built from the
 * settings as they stand now.
 *
 * The monotonic rule above is about not deleting a tool from under a *cached* snapshot, and
 * that is the right default — but it made switching multi-agent mode off a decision the app
 * could never carry out: the `agents` tool stayed registered for as long as the app kept
 * running, so a user who tried the feature once was stuck with it.
 *
 * So turning a feature off calls this, and the app tells the user to reconnect the connector
 * in ChatGPT. That reconnect is what makes it clean: ChatGPT re-reads the tool list, and what
 * it reads has no trace of the feature. The cost is the one thing the monotonic rule was
 * buying — a call from the stale snapshot in an already-open chat now fails as an unknown
 * tool rather than as a tidy refusal — which is why this is only ever called for a
 * deliberate settings change and never on its own.
 */
export function forgetExposedSurface(): void {
  surfaceExposure.clear();
}

export async function startMcpServer(
  getContext: () => ToolContext,
  kept: Partial<Record<SurfaceId, string>> = {},
  options: { port?: number } = {}
): Promise<McpEndpoint> {
  const providerProfileId = getContext().setupProfileId ?? null;
  // A per-session token in the path is what authorises callers. It is regenerated on
  // every app start, so a URL that leaks stops working when the app restarts, unless the
  // user opted into keeping it (`mcp.persistentUrls`, see persistent-paths.ts): then the
  // caller passes each surface's stored token, and only a well-formed one is used.
  requestSeenAt = null;
  surfaceRequestAt.clear();
  resetToolClock();
  selfTestToken = randomBytes(16).toString('hex');
  tunnelProbeToken = randomBytes(16).toString('hex');
  // One path per surface, each with its own token. Distinct tokens rather than one shared
  // secret because the two connectors are configured separately in ChatGPT and may be
  // shared, revoked or re-pasted at different times; a single token would make "give me
  // Desktop" and "give me everything" the same act.
  const surfacePaths = SURFACE_IDS.map((id) => ({
    id,
    basePath: `/mcp/${id}/${kept[id] && /^[A-Za-z0-9_-]{43}$/.test(kept[id]!) ? kept[id] : randomBytes(32).toString('base64url')}`
  }));

  // ChatGPT can keep a cached tools/list snapshot for the lifetime of a connector
  // session. If a permission is disabled after that snapshot was loaded, removing the
  // tool immediately makes the old snapshot call an unknown tool and some clients
  // surface that as a transport-level UNKNOWN/TaskGroup failure. Keep the exposed
  // surface monotonic for this local endpoint instead: newly enabled tools appear,
  // previously exposed tools remain registered, and their handlers return the clear
  // TOOL_DISABLED result while the live capability is off. A fresh app/server start
  // resets the surface to the permissions that are enabled at that point.
  forgetExposedSurface();
  const stableContext = (surface: SurfaceId): ToolContext => {
    const live = getContext();
    const exposed = exposureFor(surface);
    if (exposed.find === null) exposed.find = !live.caps.command && live.caps.search;
    if (exposed.caps === null) {
      exposed.caps = { ...live.caps };
    } else {
      for (const key of Object.keys(live.caps) as Array<keyof ToolContext['caps']>) {
        if (live.caps[key]) exposed.caps[key] = true;
      }
    }
    const config = getConfig();
    const sessionTools = live.sessionTools ?? config.sessions.record;
    const agentTools = live.agentTools ?? config.multiAgent.enabled;
    exposed.finishTool = exposed.finishTool || config.ui.finishTool === true;
    exposed.sessionTools = exposed.sessionTools || sessionTools;
    exposed.agentTools = exposed.agentTools || agentTools;
    exposed.userRequests = exposed.userRequests ||
      (sessionTools && (live.caps.command || (live.readOnly && config.capabilities.command)));
    if (surface === 'desktop') exposed.linuxDesktop ||= config.ui.linuxDesktopEnabled === true;
    return {
      ...live,
      sessionTools,
      agentTools,
      exposedCaps: { ...exposed.caps },
      exposedSessionTools: exposed.sessionTools,
      exposedFinishTool: exposed.finishTool,
      exposedUserRequests: exposed.userRequests,
      exposedAgentTools: exposed.agentTools,
      exposedLinuxDesktop: exposed.linuxDesktop,
      exposedFind: exposed.find
    };
  };

  // One handler per surface, and the routing below is the only thing that decides which
  // one sees a request. This is what makes the discovery boundary real rather than
  // advertised: the Core handler has no `computer` registered at all, so a call for it
  // fails as an unknown tool inside the protocol layer, with nothing here to "helpfully"
  // forward it to the other surface.
  const routes = surfacePaths.map((surface) => ({
    ...surface,
    prmPath: `${PRM_PREFIX}${surface.basePath}`,
    url: '',
    handler: toNodeHandler(
      createMcpHandler(() => buildServer(stableContext(surface.id), surface.id, undefined, () => stableContext(surface.id))),
      { onerror: (error) => logError(`MCP handler error (${surface.id}): ${error.message}`) }
    )
  }));
  const checkHost = localhostHostValidation();
  const checkOrigin = localhostOriginValidation();

  // A TCP connection or incomplete body is not an accepted MCP operation. Only
  // requests handed to the adapter own a response that must survive Disconnect.
  const sockets = new Map<Socket, Set<http.ServerResponse>>();
  const finishedSockets = new WeakSet<Socket>();
  const retiringSockets = new WeakSet<Socket>();
  let stopping: Promise<void> | null = null;
  let forceTimer: ReturnType<typeof setTimeout> | null = null;
  let forceDeadline = Infinity;
  let stopped = false;
  const retireSocket = (socket: Socket, responses: Set<http.ServerResponse>): void => {
    if (responses.size !== 0 || socket.destroyed || retiringSockets.has(socket)) return;
    retiringSockets.add(socket);
    if (!finishedSockets.has(socket)) {
      // Never-admitted TCP/partial HTTP input has no completed reply to protect.
      socket.destroy();
      return;
    }
    // HTTP finish is a local write boundary, not a peer receipt. On Windows an
    // immediate idle-socket destroy after finish can reset the entire reply.
    // Match the Control API's bounded receive window and graceful FIN. The
    // retirement deadline starts only AFTER the last accepted response ends;
    // ordinary Disconnect still never force-closes an active MCP operation.
    const halfClose = setTimeout(() => {
      if (!socket.destroyed) socket.end();
    }, process.platform === 'win32' ? 100 : 0);
    const forceClose = setTimeout(function closeRetiredSocket() {
      if (socket.destroyed) return;
      logWarn('server retirement deadline elapsed; closing an unclosed peer socket');
      socket.destroy();
    }, 2_000);
    halfClose.unref();
    forceClose.unref();
    socket.once('close', () => { clearTimeout(halfClose); clearTimeout(forceClose); });
  };
  const server = http.createServer((req, res) => {
    // A retiring connection may still accept TCP bytes until FIN. Those bytes
    // cannot acquire admission or append a response to the retiring transport.
    if (retiringSockets.has(req.socket)) {
      logInfo('server refused late request: socket retiring');
      req.resume();
      return;
    }
    if (stopping) {
      logInfo('server refused late request: stopping');
      res.setHeader('connection', 'close');
      jsonError(res, 503, 'server_stopping');
      return;
    }
    const timing = createInboundTiming();
    const url = req.url ?? '';
    const pathOnly = url.split('?')[0] ?? '';
    const selfTest = req.headers[SELF_TEST_HEADER] === selfTestToken;
    const tunnelProbe = req.headers[TUNNEL_PROBE_HEADER] === tunnelProbeToken;

    // Logged for every request, so the Activity tab shows what actually arrived and
    // what it was answered with. The path is reduced to a shape — it carries the
    // session token — and nothing from the body is logged.
    const route = routes.find((candidate) => safeEqual(pathOnly, candidate.basePath)) ?? null;
    const prmRoute = routes.find((candidate) => safeEqual(pathOnly, candidate.prmPath)) ?? null;

    const startedAt = Date.now();
    // The JSON-RPC method a failed request named, so the log says which call ChatGPT made (#1557).
    let rpcMethod: string | null = null;
    const publication = { completedAt: null as number | null, failed: false };
    res.once('close', () => { if (publication.completedAt === null) publication.failed = true; });
    res.on('finish', () => {
      finishedSockets.add(req.socket);
      if (res.statusCode >= 200 && res.statusCode < 300 && !publication.failed) publication.completedAt = Date.now();
      else publication.failed = true;
      const shape = route
        ? `mcp/${route.id}`
        : prmRoute
          ? `oauth-metadata/${prmRoute.id}`
          : pathOnly.slice(0, 40);
      const method = req.method ?? '?';
      const who = selfTest ? ' (self-test)' : tunnelProbe ? ' (tunnel probe)' : '';
      const line = `${method} ${shape} → ${res.statusCode} in ${Date.now() - startedAt}ms${who}${formatInboundTiming(timing)}`;
      // Streamable HTTP makes the server-opened SSE stream and session deletion
      // optional, and 405 is the prescribed answer for a server that offers
      // neither. ChatGPT probes for both on every connect, so treating those two
      // as failures would put a pair of red lines in the log on a healthy
      // connection and bury the errors that do matter.
      const optional =
        res.statusCode === 405 && route !== null && (method === 'GET' || method === 'DELETE');
      const expectedTunnelProbe = tunnelProbe && res.statusCode === 415 && route !== null && method === 'POST';
      if (optional) logInfo(`request ${line} (stream/session not offered — normal)`);
      else if (expectedTunnelProbe) logInfo(`request ${line} (probe compatibility check — normal)`);
      else if (res.statusCode >= 400) logWarn(`request ${line}${rpcMethod ? ` (method ${rpcMethod})` : ''}`);
      else logInfo(`request ${line}`);
    });

    if (prmRoute) {
      if (!checkHost(req, res)) return;
      if (!checkOrigin(req, res)) return;
      const body = protectedResourceMetadata(prmRoute.url, configuredConnectorName(prmRoute.id));
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body)
      });
      res.end(body);
      return;
    }

    if (!route) {
      jsonError(res, 404, 'not_found');
      return;
    }
    if (!checkHost(req, res)) return;
    if (!checkOrigin(req, res)) return;

    // Count only a validated request to the actual MCP endpoint. OAuth metadata,
    // 404s, our own self-test and tunnel-client's startup initialize probe are not
    // evidence that ChatGPT itself reached the connector.
    if (!selfTest && !tunnelProbe) {
      requestSeenAt = Date.now();
      surfaceRequestAt.set(route.id, requestSeenAt);
      noteConnectorUse(route.id, 'request', requestSeenAt);
    }

    const declaredHeader = req.headers['content-length'];
    const declared = Number(declaredHeader ?? 0);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      jsonError(res, 413, 'payload_too_large');
      return;
    }

    // The tool dispatch reads this back to join the call to the page request that issued
    // it; see inbound.ts for why it cannot be taken from the MCP call context.
    const requestId = requestIdFromHeader(req.headers['x-request-id']);
    if (requestId) noteRouteRequestArrived(requestId);
    const dispatch = async (body?: unknown): Promise<void> => {
      if (retiringSockets.has(req.socket)) {
        logInfo('server refused late request: socket retiring');
        return;
      }
      if (stopping || res.destroyed) {
        if (!res.destroyed) {
          logInfo('server refused late request: stopping');
          res.setHeader('connection', 'close');
          jsonError(res, 503, 'server_stopping');
        }
        return;
      }
      const socket = req.socket;
      const responses = sockets.get(socket)!;
      responses.add(res);
      const release = (): void => {
        if (!responses.delete(res)) return;
        if (stopping) retireSocket(socket, responses);
      };
      res.once('finish', release);
      res.once('close', release);
      let providerKey: string | null = null;
      if ((body as { method?: unknown } | undefined)?.method === 'tools/call' && !selfTest && !tunnelProbe) {
        providerKey = providerSessionKey(route.id, providerProfileId, req.headers, body);
        const diagnostic = providerSessionDiagnostic(route.id, body, requestId, providerKey);
        if (diagnostic) logInfo(diagnostic);
        if (requestId && providerKey) {
          try {
            // A conflicting provider key supplies no identity. The registry logs the
            // conflict once; ordinary dispatch still uses any native request proof.
            const admission = await observeProviderSessionRequest(requestId, providerKey);
            if (admission === 'refused') providerKey = null;
          } catch {
            logWarn(`MCP provider session binding ignored surface=${route.id} request=${requestId}; durable correlation unavailable; dispatch uses existing request identity`);
            providerKey = null;
          }
        }
      }
      if (res.destroyed) return;
      withInboundRequestId(requestId, () => void route.handler(req, res, body), timing, publication, !selfTest && !tunnelProbe, providerKey);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      void readBoundedJsonBody(req).then((parsed) => {
        if (retiringSockets.has(req.socket)) {
          logInfo('server refused late request: body completed after socket retirement');
          return;
        }
        if (res.destroyed) return;
        if (parsed.error === 'payload_too_large') {
          jsonError(res, 413, 'payload_too_large');
          return;
        }
        if (parsed.error === 'invalid_json') {
          jsonError(res, 400, 'invalid_json');
          return;
        }
        const named = (parsed.body as { method?: unknown } | undefined)?.method;
        if (typeof named === 'string' && /^[A-Za-z0-9_/.-]{1,80}$/.test(named)) rpcMethod = named;
        void dispatch(parsed.body);
      });
      return;
    }
    void dispatch();
  });
  server.on('connection', (socket) => {
    const responses = new Set<http.ServerResponse>();
    sockets.set(socket, responses);
    socket.once('close', () => sockets.delete(socket));
    // Node may invoke destroySoon for Connection: close before our finish
    // listener releases the accepted response. During shutdown, use the same
    // retirement fence; outside shutdown retain the normal HTTP lifecycle.
    const destroySoon = socket.destroySoon.bind(socket);
    socket.destroySoon = () => {
      if (stopping) retireSocket(socket, responses);
      else destroySoon();
    };
    if (stopping) socket.destroy();
  });
  const closeIdleConnections = server.closeIdleConnections.bind(server);
  // Node's server.close() calls closeIdleConnections synchronously. Override
  // that destructive idle sweep as well as the explicit stop-time sweep.
  server.closeIdleConnections = () => {
    if (!stopping) { closeIdleConnections(); return; }
    for (const [socket, responses] of sockets) retireSocket(socket, responses);
  };

  // Reject slow or oversized bodies rather than holding sockets open indefinitely.
  server.headersTimeout = 30_000;
  server.requestTimeout = 300_000;
  server.maxRequestsPerSocket = 0;

  const listen = (port: number) => new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  // A kept port (a tunnel of the user's own points at it, #1550) when it is free; else any port.
  // Retried briefly first: on a restart the previous instance may still be letting go of it.
  let listening = false;
  for (let tries = 1; options.port && !listening; tries += 1) {
    try { await listen(options.port); listening = true; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EADDRINUSE' && tries < 5) { await new Promise(resolve => setTimeout(resolve, 200)); continue; }
      logWarn(`Local port ${options.port} is not available (${code ?? (error as Error).message}); using another one, so a tunnel pointing at it needs the new port`);
      break;
    }
  }
  if (!listening) await listen(0);

  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Could not determine the local server port');
  }

  server.on('error', (err) => logError(`Local server error: ${err.message}`));
  logInfo(`server started on 127.0.0.1:${address.port}`);

  // Known only once the OS has handed us a port, and needed by each metadata document as
  // that surface's canonical resource identifier.
  for (const surface of routes) surface.url = `http://127.0.0.1:${address.port}${surface.basePath}`;
  const urls = Object.fromEntries(routes.map((surface) => [surface.id, surface.url])) as Record<SurfaceId, string>;

  return {
    port: address.port,
    url: urls.core,
    urls,
    publication: (surface, observe) => { void buildServer(stableContext(surface), surface, observe).close(); },
    stop: (options = {}) => {
      if (!stopping) {
        // Publish the admission fence before closing any sockets or receiving late bodies.
        let resolveStop!: () => void;
        stopping = new Promise<void>((resolve) => { resolveStop = resolve; });
        const accepted = [...sockets.values()].reduce((count, responses) => count + responses.size, 0);
        logInfo(`server stopping: draining ${accepted} accepted response(s)`);
        server.close(() => {
          stopped = true;
          if (forceTimer) clearTimeout(forceTimer);
          logInfo('server stopped');
          resolveStop();
        });
        server.closeIdleConnections();
      }
      // Final shutdown can escalate an ordinary drain already in progress. Repeated
      // calls share custody and may shorten, but never extend, its force deadline.
      const forceAfterMs = options.forceAfterMs;
      if (!stopped && forceAfterMs !== undefined && Date.now() + forceAfterMs < forceDeadline) {
        if (forceTimer) clearTimeout(forceTimer);
        forceDeadline = Date.now() + Math.max(0, forceAfterMs);
        forceTimer = setTimeout(() => {
          server.closeAllConnections();
          logWarn(`server drain timed out after ${forceAfterMs}ms during final shutdown; forcing remaining connections closed`);
        }, Math.max(0, forceAfterMs));
        forceTimer.unref?.();
      }
      return stopping;
    }
  };
}
