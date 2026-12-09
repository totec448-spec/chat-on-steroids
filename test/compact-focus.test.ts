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
const { flushDurable, initDurableStore, writeDurableNow } = await import('../src/main/durable.js');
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

describe('per-compaction focus and chained-handoff anti-drift', () => {
  it('injects per-compaction focus instructions and chained-handoff anti-drift into the compaction prompt', async () => {
    const rec = await request('POST', '/events', {
      body: {
        conversationId: CHAT_A,
        events: [{ kind: 'user_message', time: Date.now(), text: 'work on oauth migration', messageId: 'm-1' }]
      }
    });
    const sessionId = rec.body.sessionId as string;

    // Simulate a session already on its 2nd chat (chained handoff generation 2).
    expect(await rebindSession(sessionId, CHAT_A, CHAT_B)).toBe(true);

    // Trigger compaction with a one-off focus instruction (as /compact <focus> does).
    await (compactSession as (id: string, focus?: string) => Promise<unknown>)(
      sessionId,
      'Preserve the OAuth refresh race stacktrace and SQL migration order'
    );

    const compactRes = await request('POST', '/compact', { body: { conversationId: CHAT_B } });
    expect(compactRes.status).toBe(202);
    const prompt = compactRes.body.prompt as string;

    expect(prompt).toContain('Preserve the OAuth refresh race stacktrace and SQL migration order');
    expect(prompt).toMatch(/generation 2/i);
    expect(prompt).toMatch(/USER SPECIFICATION/);
  });

  it('omits chained-handoff guidance on generation 1 and omits focus when none was supplied', () => {
    const plain = nativeHandoffPrompt('tok-1234567890123456', true, DEFAULT_HANDOFF_PROMPT, 'thorough');
    expect(plain).not.toMatch(/Compaction focus/i);
    expect(plain).not.toMatch(/Chained handoff/i);
  });

  it('loads legacy continuation snapshots without focus and ignores damaged focus values', async () => {
    const rec = await request('POST', '/events', {
      body: {
        conversationId: CHAT_A,
        events: [{ kind: 'user_message', time: Date.now(), text: 'legacy snapshot', messageId: 'm-2' }]
      }
    });
    const sessionId = rec.body.sessionId as string;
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
        }
      ]
    };
    await writeDurableNow(CONTINUATIONS_STATE, snapshot);

    resetContinuationsForTests();
    await restoreContinuations(snapshot);
    const restored = continuationForSession(sessionId);
    expect(restored).not.toBeNull();
    expect(restored?.focus).toBeNull();
  });
});
