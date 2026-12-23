import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeHandoffPrompt } from '../src/main/session/handoff-prompt.js';
import { DEFAULT_HANDOFF_PROMPT } from '../src/shared/handoff.js';
import { makeTempDir, removeTempDir } from './helpers.js';

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value, 'utf8'),
    decryptStringAsync: async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false })
  },
  clipboard: {},
  shell: {}
}));

const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initSecretsPath, setSecret } = await import('../src/main/secrets.js');
const { compactSession, resetBridgeForTests, setBrowserOpener, startBridge, stopBridge } = await import('../src/main/bridge.js');
const { flushDurable, initDurableStore, readDurable, writeDurableNow } = await import('../src/main/durable.js');
const { initSessionStore, rebindSession, resetSessionStoreForTests } = await import('../src/main/session/store.js');
const { resetRecorderForTests } = await import('../src/main/session/recorder.js');
const {
  CONTINUATIONS_STATE,
  continuationForSession,
  resetContinuationsForTests,
  restoreContinuations
} = await import('../src/main/session/continuation.js');
const { BRIDGE_PROTOCOL } = await import('../src/main/version.js');

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const CHAT_A = 'f0f00091-1111-4111-8111-111111111111';
const CHAT_B = 'f0f00092-1111-4111-8111-111111111111';
const CHAT_C = 'f0f00093-1111-4111-8111-111111111111';
const CHAT_D = 'f0f00094-1111-4111-8111-111111111111';
const CHAT_E = 'f0f00095-1111-4111-8111-111111111111';
const CHAT_F = 'f0f00096-1111-4111-8111-111111111111';

let dir: string;
let base: string;
let token: string | null = null;

function request(method: string, path: string, options: { body?: unknown; auth?: string | null } = {}): Promise<{ status: number; body: any }> {
  const url = new URL(path, base);
  const payload = options.body === undefined ? null : JSON.stringify(options.body);
  const headers: Record<string, string> = {
    origin: EXTENSION_ORIGIN,
    'x-extension-protocol': String(BRIDGE_PROTOCOL)
  };
  if (payload !== null) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(payload));
  }
  const auth = options.auth === undefined ? token : options.auth;
  if (auth) headers['authorization'] = `Bearer ${auth}`;

  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: any = text;
        try { body = text ? JSON.parse(text) : null; } catch { /* raw text */ }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

beforeAll(async () => {
  dir = await makeTempDir('clf-compact-focus-');
  initConfigPath(dir);
  initSecretsPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const baseConfig = defaultConfig();
  await saveConfig({ ...baseConfig, sessions: { ...baseConfig.sessions, record: true } });
  const port = await startBridge();
  expect(port).not.toBeNull();
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await stopBridge();
  resetSessionStoreForTests();
  await removeTempDir(dir);
});

beforeEach(async () => {
  resetBridgeForTests();
  resetRecorderForTests();
  resetSessionStoreForTests();
  resetContinuationsForTests();
  await flushDurable();
  await setSecret('bridgeToken', '');
  token = null;
  setBrowserOpener(async () => {});
  const pair = await request('POST', '/pair', { auth: null });
  token = pair.body.token as string;
});

describe('per-compaction /compact focus', () => {
  it('injects per-compaction focus instructions into the compaction prompt without altering ordinary prompts', async () => {
    const rec = await request('POST', '/events', {
      body: {
        conversationId: CHAT_A,
        events: [{ kind: 'user_message', time: Date.now(), text: 'work on oauth migration', messageId: 'm-1' }]
      }
    });
    const sessionId = rec.body.sessionId as string;
    expect(await rebindSession(sessionId, CHAT_A, CHAT_B)).toBe(true);

    await (compactSession as (id: string, focus?: string) => Promise<unknown>)(
      sessionId,
      'Preserve the OAuth refresh race stacktrace and SQL migration order'
    );

    const compactRes = await request('POST', '/compact', { body: { conversationId: CHAT_B } });
    expect(compactRes.status).toBe(202);
    const prompt = compactRes.body.prompt as string;

    expect(prompt).toContain('Preserve the OAuth refresh race stacktrace and SQL migration order');
    expect(prompt).not.toMatch(/Chained handoff/i);
  });

  it('refuses focus instructions longer than 2,000 characters instead of silently truncating them', async () => {
    const rec = await request('POST', '/events', {
      body: {
        conversationId: CHAT_C,
        events: [{ kind: 'user_message', time: Date.now(), text: 'work on oversized focus', messageId: 'm-over' }]
      }
    });
    const sessionId = rec.body.sessionId as string;
    const tooLong = 'f'.repeat(2_001);

    await expect(
      (compactSession as (id: string, focus?: string) => Promise<unknown>)(sessionId, tooLong)
    ).rejects.toThrow(/2000/);

    const bridgeRes = await request('POST', '/compact', { body: { conversationId: CHAT_C, focus: tooLong } });
    expect(bridgeRes.status).toBe(400);
    expect(bridgeRes.body.error).toBe('focus_too_long');

    const ticketRes = await request('POST', '/compact', { body: { conversationId: CHAT_C, ticket: true, focus: tooLong } });
    expect(ticketRes.status).toBe(400);
    expect(ticketRes.body.error).toBe('focus_too_long');
  });

  it('retains focus across ticket filing and durable restart recovery', async () => {
    const rec = await request('POST', '/events', {
      body: {
        conversationId: CHAT_D,
        events: [{ kind: 'user_message', time: Date.now(), text: 'restart with focus', messageId: 'm-restart' }]
      }
    });
    const sessionId = rec.body.sessionId as string;

    const filed = await request('POST', '/compact', {
      body: { conversationId: CHAT_D, ticket: true, focus: 'Keep the migration rollback steps' }
    });
    expect(filed.status).toBe(202);
    expect(filed.body.filed).toBe(true);

    const saved = await readDurable(CONTINUATIONS_STATE);
    resetContinuationsForTests();
    await restoreContinuations(saved as Parameters<typeof restoreContinuations>[0]);

    const pickup = await request('POST', '/compact', { body: { conversationId: CHAT_D } });
    expect(pickup.status).toBe(202);
    expect(pickup.body.prompt).toContain('Keep the migration rollback steps');
    expect(continuationForSession(sessionId)?.focus).toBe('Keep the migration rollback steps');

    // Same-focus retry and focus-free recovery remain idempotent, while a conflicting focus is refused.
    const sameFocus = await request('POST', '/compact', {
      body: { conversationId: CHAT_D, ticket: true, focus: 'Keep the migration rollback steps' }
    });
    expect(sameFocus.status).toBe(202);
    const conflictTicket = await request('POST', '/compact', {
      body: { conversationId: CHAT_D, ticket: true, focus: 'Different focus instruction' }
    });
    expect(conflictTicket.status).toBe(409);
    expect(conflictTicket.body.error).toBe('compaction_focus_conflict');
    const conflictPrompt = await request('POST', '/compact', {
      body: { conversationId: CHAT_D, focus: 'Different focus instruction' }
    });
    expect(conflictPrompt.status).toBe(409);
    expect(conflictPrompt.body.error).toBe('compaction_focus_conflict');
  });

  it('rejects a conflicting focus when two concurrent opens race on the same session', async () => {
    const rec = await request('POST', '/events', {
      body: {
        conversationId: CHAT_F,
        events: [{ kind: 'user_message', time: Date.now(), text: 'concurrent focus open', messageId: 'm-conc' }]
      }
    });
    const sessionId = rec.body.sessionId as string;

    const [first, second] = await Promise.all([
      request('POST', '/compact', { body: { conversationId: CHAT_F, focus: 'Keep auth migration details' } }),
      request('POST', '/compact', { body: { conversationId: CHAT_F, focus: 'Keep billing retry errors' } })
    ]);
    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses).toEqual([202, 409]);
    const winner = first.status === 202 ? first : second;
    const loser = first.status === 409 ? first : second;
    expect(loser.body.error).toBe('compaction_focus_conflict');
    const kept = continuationForSession(sessionId)?.focus;
    expect(kept).toBeTruthy();
    expect(winner.body.prompt).toContain(kept!);
  });

  it('omits focus when none was supplied', () => {
    const plain = nativeHandoffPrompt('tok-1234567890123456', true, DEFAULT_HANDOFF_PROMPT, 'thorough');
    expect(plain).not.toMatch(/Compaction focus/i);
  });

  it('loads legacy continuation snapshots without focus and ignores damaged focus values', async () => {
    const rec = await request('POST', '/events', {
      body: {
        conversationId: CHAT_A,
        events: [{ kind: 'user_message', time: Date.now(), text: 'legacy snapshot', messageId: 'm-2' }]
      }
    });
    const sessionId = rec.body.sessionId as string;
    const rec2 = await request('POST', '/events', {
      body: {
        conversationId: CHAT_E,
        events: [{ kind: 'user_message', time: Date.now(), text: 'absent focus snapshot', messageId: 'm-3' }]
      }
    });
    const sessionId2 = rec2.body.sessionId as string;
    const now = Date.now();
    const snapshot = {
      version: 1 as const,
      savedAt: now,
      entries: [
        {
          token: 'legacytok1234567890ab',
          sessionId,
          from: CHAT_A,
          to: null,
          openedAt: now,
          touchedAt: now,
          sourceProgress: 0,
          automatic: false,
          askedAt: null,
          project: null,
          focus: 12345 as unknown as string,
          state: 'awaiting-summary' as const,
          summary: '',
          handoffId: null,
          claimedBy: null,
          sourceSend: { state: 'not-attempted' as const, messageId: null },
          destinationSend: { state: 'not-attempted' as const, conversationId: null, messageId: null },
          error: null
        },
        {
          token: 'absenttok1234567890ab',
          sessionId: sessionId2,
          from: CHAT_E,
          to: null,
          openedAt: now,
          touchedAt: now,
          sourceProgress: 0,
          automatic: false,
          askedAt: null,
          project: null,
          state: 'awaiting-summary' as const,
          summary: '',
          handoffId: null,
          claimedBy: null,
          sourceSend: { state: 'not-attempted' as const, messageId: null },
          destinationSend: { state: 'not-attempted' as const, conversationId: null, messageId: null },
          error: null
        }
      ]
    };
    await writeDurableNow(CONTINUATIONS_STATE, snapshot);

    resetContinuationsForTests();
    await restoreContinuations(snapshot);
    expect(continuationForSession(sessionId)?.focus).toBeNull();
    expect(continuationForSession(sessionId2)?.focus).toBeNull();
  });
});
