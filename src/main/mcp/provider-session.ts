import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { SurfaceId } from './surfaces.js';

/** Host-supplied conversation metadata, never model arguments or the generic sessionId.
 * OpenAI documents openai/session as conversation-scoped. Scope it to the local Setup,
 * connector surface and anonymized subject; only its hash enters the ownership ledger. */
export function providerSessionKey(surface: SurfaceId, profile: string | null,
  headers: IncomingHttpHeaders, body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const meta = (body as { params?: { _meta?: Record<string, unknown> } }).params?._meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const session = meta['openai/session'], subject = meta['openai/subject'];
  const valid = (value: unknown): value is string => typeof value === 'string' &&
    value.length > 0 && value.length <= 512 && !/[\u0000-\u0020\u007f]/.test(value);
  if (!valid(session) || !valid(subject)) return null;
  for (const [name, expected] of [['x-openai-session', session], ['x-openai-subject', subject]] as const) {
    const raw = headers[name];
    if (raw !== undefined && (Array.isArray(raw) ? raw.length !== 1 || raw[0] !== expected : raw !== expected)) return null;
  }
  return createHash('sha256').update(JSON.stringify([profile ?? 'default', surface, subject, session])).digest('hex');
}

/**
 * Presence-only diagnostic for the identity-sensitive agents MCP tool. The session key can be
 * used as an opaque provider principal, but never as a ChatGPT conversation id or transcript proof.
 * Never log the opaque session, subject, request id, arguments or raw user-agent value.
 */
export function providerSessionDiagnostic(surface: SurfaceId, body: unknown, requestId: string | null,
  providerKey: string | null): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const params = (body as { params?: { name?: unknown; _meta?: Record<string, unknown> } }).params;
  if ((body as { method?: unknown }).method !== 'tools/call' || (params?.name !== 'agents' && params?.name !== 'update_plan')) return null;
  const meta = params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta) ? params._meta : {};
  const state = (value: unknown): 'present' | 'missing' | 'invalid' => {
    if (value === undefined || value === null) return 'missing';
    return typeof value === 'string' && value.length > 0 && value.length <= 512 &&
      !/[\u0000-\u0020\u007f]/.test(value) ? 'present' : 'invalid';
  };
  const session = state(meta['openai/session']);
  const subject = state(meta['openai/subject']);
  const rawAgent = meta['openai/userAgent'];
  const userAgentHint = typeof rawAgent !== 'string' || !rawAgent.trim() ? 'absent'
    : /chatgpt/i.test(rawAgent) ? 'chatgpt'
      : /codex/i.test(rawAgent) ? 'codex'
        : /(chrome|chromium|firefox|safari|edge|brave)/i.test(rawAgent) ? 'browser' : 'other';
  return `MCP ${params.name} identity diagnostic: surface=${surface} request_id=${requestId ? 'present' : 'missing'} ` +
    `openai_session=${session} openai_subject=${subject} provider_key=${providerKey ? 'valid' : 'unavailable'} ` +
    `user_agent_hint=${userAgentHint}; provider session is a scoped principal, not a transcript mapping`;
}
