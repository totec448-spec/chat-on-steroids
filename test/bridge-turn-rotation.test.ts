/**
 * #1402 through the real bridge: an attributed tool result in a turn that has run past
 * `ui.rotateTurnMinutes` files exactly one automatic continue into that turn; a younger turn,
 * a Pro turn and the result of a Goal/Loop hold tool get none.
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'unknown'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  clipboard: {},
  shell: {}
}));
// Whether a browser is running decides whether a Stop also launches one (browser-startup.ts). The
// real probe answers differently per machine, so the tests say: a browser is running, unless a
// test makes it absent with a launch that fails, as on the Linux arm64 release runner (2.1.44).
const browserProbe = vi.hoisted(() => ({ running: true as boolean | null, launches: 0, launchError: null as Error | null }));
vi.mock('../src/main/browser.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/browser.js')>()),
  isPreferredBrowserRunning: async () => browserProbe.running,
  openInPreferredBrowser: async () => {
    browserProbe.launches += 1;
    if (browserProbe.launchError) throw browserProbe.launchError;
  }
}));

const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { APP_VERSION, BRIDGE_PROTOCOL } = await import('../src/main/version.js');
const { initSecretsPath, setSecret } = await import('../src/main/secrets.js');
const { resetBridgeForTests, setRotationHoldForTests, shutdownBridge, startBridge, sessionInputActivity, stopSessionTurn } = await import('../src/main/bridge.js');
const { resetBrowserStartupForTests } = await import('../src/main/browser-startup.js');
const { getSession } = await import('../src/main/session/store.js');
const durable = await import('../src/main/durable.js');
const { flushDurable, initDurableStore, writeDurableSoon } = durable;
const { getLog } = await import('../src/main/logger.js');
const { findSessionByConversation, initSessionStore, resetSessionStoreForTests } = await import('../src/main/session/store.js');
const { recordToolCall, resetRecorderForTests } = await import('../src/main/session/recorder.js');
const { listInputs, resetInputForTests, authorizeBrowserInput, deliveryProof } = await import('../src/main/session/input.js');
const { resetTurnRotationForTests } = await import('../src/main/turn-rotation.js');
const { clearOwedContinue, owedContinueFor, owedTimerPendingForTests, resetOwedContinuesForTests, setOwedQuietForTests } = await import('../src/main/owed-continue.js');
const { openCallHold, resetCallHoldsForTests } = await import('../src/main/rotation-hold.js');
const logger = await import('../src/main/logger.js');
const { setGoalSwitchNow, resetGoalStateForTests } = await import('../src/main/goal.js');
const { makeTempDir, removeTempDir } = await import('./helpers.js');

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const MINUTE = 60_000;

let dir: string;
let base: string;
let token: string | null = null;
let requestSerial = 0;

function request(
  method: string,
  path: string,
  options: { body?: unknown; auth?: string | null } = {}
): Promise<{ status: number; body: any }> {
  const url = new URL(path, base);
  const payload = options.body === undefined ? null : JSON.stringify(options.body);
  const headers: Record<string, string> = {
    origin: EXTENSION_ORIGIN,
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL)
  };
  if (payload !== null) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(payload));
  }
  const auth = options.auth === undefined ? token : options.auth;
  if (auth) headers.authorization = `Bearer ${auth}`;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function pair(): Promise<void> {
  const reply = await request('POST', '/pair', { auth: null });
  expect(reply.status).toBe(200);
  token = reply.body.token;
}

async function events(chat: string, items: unknown[]): Promise<any> {
  const reply = await request('POST', '/events', { body: { conversationId: chat, events: items } });
  expect(reply.status).toBe(200);
  return reply.body;
}

/**
 * One attributed call as the MCP kernel answers it: recorded while its answer is still held, then
 * answered. Returns the answer's release, which waits for any continue the call was held for.
 */
async function heldCall(chat: string, hold = true, tool = 'read'): Promise<() => Promise<void>> {
  const requestId = `rotation_trace_${++requestSerial}`;
  await events(chat, [{ kind: 'tool_evidence', time: Date.now(),
    calls: [{ messageId: `m-${requestSerial}`, tool, order: 0, answered: false, requestId }] }]);
  const close = hold ? openCallHold(chat) : async () => undefined;
  await recordToolCall({ tool, args: { paths: ['/project/a.ts'] }, content: [{ type: 'text', text: 'ok' }],
    outcome: 'ok', durationMs: 1, startedAt: Date.now(), requestId });
  return close;
}

async function attributedCall(chat: string, tool = 'read'): Promise<void> {
  const answer = (await heldCall(chat, true, tool))();
  // The page takes no continue in these tests: the held answer goes out once the wait gives up.
  await answer;
}

async function turnFor(chat: string, turnId: string, ageMinutes: number, model = 'GPT-6 Sol'): Promise<string> {
  await events(chat, [
    { kind: 'model_selection', model, reasoningEffort: 'high', time: Date.now() - ageMinutes * MINUTE },
    { kind: 'turn_start', time: Date.now() - ageMinutes * MINUTE, turnId }
  ]);
  const session = await findSessionByConversation(chat);
  expect(session?.activeTurnId).toBe(turnId);
  return session!.id;
}

/** The fire-and-forget rotation settles within the serial outbox; give it a few ticks. */
async function rotationsFor(sessionId: string): Promise<Array<{ turnId?: string; text: string }>> {
  await new Promise(resolve => setTimeout(resolve, 150));
  return (await listInputs()).filter(row => row.sessionId === sessionId && row.purpose === 'rotation')
    .map(row => ({ turnId: row.queuedTurn?.turnId, text: row.text }));
}

beforeAll(async () => {
  dir = await makeTempDir('clf-bridge-rotation-');
  initConfigPath(dir);
  initSecretsPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const config = defaultConfig();
  await saveConfig({ ...config, sessions: { ...config.sessions, record: true } });
  const port = await startBridge();
  expect(port).not.toBeNull();
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await shutdownBridge();
  resetSessionStoreForTests();
  await removeTempDir(dir);
});

beforeEach(async () => {
  resetBridgeForTests();
  resetRecorderForTests();
  resetInputForTests();
  resetTurnRotationForTests(); resetOwedContinuesForTests();
  resetCallHoldsForTests();
  setRotationHoldForTests(200);
  resetGoalStateForTests();
  writeDurableSoon('bridge-commands', null);
  await flushDurable();
  await setSecret('bridgeToken', '');
  token = null;
  await pair();
});

describe('turn rotation (#1402)', () => {
  it('files one automatic continue into a turn older than 30 minutes, after its tool result', async () => {
    const chat = 'f0f00003-1111-4111-8111-000000000001';
    const sessionId = await turnFor(chat, 'g-rot-old-1', 31);
    await attributedCall(chat);
    const rows = await rotationsFor(sessionId);
    expect(rows).toEqual([{ turnId: 'g-rot-old-1', text: expect.stringContaining('Continue the task from where you are.') }]);
    await attributedCall(chat);
    expect(await rotationsFor(sessionId)).toHaveLength(1);
  });

  it('leaves a younger turn alone', async () => {
    const chat = 'f0f00003-1111-4111-8111-000000000002';
    const sessionId = await turnFor(chat, 'g-rot-young-1', 10);
    await attributedCall(chat);
    expect(await rotationsFor(sessionId)).toEqual([]);
  });

  it('leaves Pro turns alone, which think long on purpose', async () => {
    const chat = 'f0f00003-1111-4111-8111-000000000003';
    const sessionId = await turnFor(chat, 'g-rot-pro-1', 45, 'GPT-6 Pro');
    await attributedCall(chat);
    expect(await rotationsFor(sessionId)).toEqual([]);
  });

  // 2.1.43 (user, 2026-10-19): a long step of a Goal or Loop run breaks like any other long turn.
  // A rotated turn ends without a final answer, so Goal and Loop decide only at the fresh turn's end.
  it.each(['goal', 'loop'] as const)('continues a long turn of a chat with %s on in a fresh turn too', async (which) => {
    const chat = `f0f00003-1111-4111-8111-00000000000${which === 'goal' ? 4 : 6}`;
    const sessionId = await turnFor(chat, `g-rot-${which}-1`, 31);
    await setGoalSwitchNow(chat, which, true);
    await attributedCall(chat);
    expect(await rotationsFor(sessionId)).toEqual([{ turnId: `g-rot-${which}-1`, text: expect.stringContaining('Continue the task from where you are.') }]);
  });

  // Loop's Session Finish answers with the next instruction: a continue after it would be a second one.
  it.each(['session_finish', 'keep_astra_on_forever'])('never rotates at the result of the hold tool %s', async (tool) => {
    const chat = `f0f00003-1111-4111-8111-0000000000${tool === 'session_finish' ? 21 : 22}`;
    const sessionId = await turnFor(chat, `g-rot-hold-${tool}`, 31);
    await setGoalSwitchNow(chat, 'loop', true);
    await attributedCall(chat, tool);
    expect(await rotationsFor(sessionId)).toEqual([]);
  });

  it('lets the next message go once the fresh turn after a rotation answers', async () => {
    // The page reports a rotation as one batch: the rotated turn's end, the fresh turn's start
    // and the continue. A batch with an end never moved the activity grant to the new turn, and
    // the fresh turn's later work renewed it under the rotated turn's id. The fresh turn's final
    // then spent nothing, so the chat looked busy and a message typed after the answer was held
    // behind the rotated turn for 163 s (2.1.40 release round, Windows).
    const chat = 'f0f00003-1111-4111-8111-000000000007';
    const sessionId = await turnFor(chat, 'g-rot-follow-0-1', 31);
    await attributedCall(chat);
    const at = Date.now();
    await events(chat, [
      { kind: 'turn_end', time: at, turnId: 'g-rot-follow-0-1', outcome: 'interrupted' },
      { kind: 'turn_start', time: at + 1, turnId: 'g-rot-follow-0-2' },
      { kind: 'user_message', time: at + 2, turnId: 'g-rot-follow-0-2', messageId: 'rot-follow-continue', text: 'Continue the task from where you are.' }
    ]);
    await events(chat, [{ kind: 'page_tool', time: at + 3, turnId: 'g-rot-follow-0-2', label: 'Read file', messageId: 'rot-follow-tool' }]);
    await events(chat, [{ kind: 'assistant_message', time: at + 4, turnId: 'g-rot-follow-0-2', messageId: 'rot-follow-final', text: 'All steps are done.', state: 'final', final: true }]);
    await events(chat, [{ kind: 'turn_end', time: at + 5, turnId: 'g-rot-follow-0-2', outcome: 'completed' }]);
    await new Promise(resolve => setTimeout(resolve, 50));
    // Before the fix this still read as exact work on the rotated turn g-rot-follow-0-1.
    expect(sessionInputActivity((await getSession(sessionId))!)).toMatchObject({ exact: false, possible: false });
  });

  // #1662: sent into the gap after a call's result, ChatGPT sometimes queued the continue behind its
  // answer and never answered it. The continue now goes in only while the call it is due at is still
  // being answered: the app holds that call's answer until the page has sent the continue.
  it('holds the due call\'s answer until the page has sent the continue into the turn', async () => {
    setRotationHoldForTests(5_000);
    const chat = 'f0f00003-1111-4111-8111-000000000201';
    const sessionId = await turnFor(chat, 'g-rot-hold-1', 31);
    let answered = false;
    const answer = (await heldCall(chat))().then(() => { answered = true; });
    await new Promise(resolve => setTimeout(resolve, 150));
    const row = (await listInputs()).find(entry => entry.sessionId === sessionId && entry.purpose === 'rotation')!;
    expect(row).toBeDefined();
    expect(answered).toBe(false);
    const page = { id: row.id, owner: 'rotation-page', conversationId: chat };
    expect((await request('POST', '/input/claim', { body: { ...page, requiresAuthorization: true } })).body.input).toMatchObject({ id: row.id });
    expect((await request('POST', '/input/claim', { body: { ...page, authorize: true } })).body).toEqual({ ok: true });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(answered).toBe(false);
    expect((await request('POST', '/input/ack', { body: { ...page, messageId: 'rotation-continue-1' } })).body).toEqual({ ok: true });
    await answer;
    expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('sent');
  });

  it('answers the call and withdraws the continue without a notice when the page does not take it in time', async () => {
    const chat = 'f0f00003-1111-4111-8111-000000000202';
    const sessionId = await turnFor(chat, 'g-rot-hold-2', 31);
    const started = Date.now();
    await (await heldCall(chat))();
    expect(Date.now() - started).toBeLessThan(2_000);
    const row = (await listInputs()).find(entry => entry.sessionId === sessionId && entry.purpose === 'rotation')!;
    expect(row.state).toBe('cancelled');
    expect(row.error).toBeUndefined();
    // A page that claims it now is refused: it would send into the gap after the call's result.
    expect((await request('POST', '/input/claim', { body: { id: row.id, owner: 'late-page', conversationId: chat, requiresAuthorization: true } })).body.input).toBeNull();
  });

  // 2026-10-21, Loop chats on Windows: twice a continue was withdrawn with only "the page did not
  // send it". Whether the page never picked it up (its browser worker had stopped answering) or
  // picked it up and never reached Send are different faults; the log line now says which.
  it('says in the log that the page never picked the continue up, and whether the browser was connected', async () => {
    const logged = vi.spyOn(logger, 'logInfo');
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000205';
      await turnFor(chat, 'g-rot-hold-5', 31);
      await (await heldCall(chat))();
      const lines = logged.mock.calls.map(([line]) => String(line)).filter(line => line.includes(chat) && line.includes('within'));
      expect(lines).toEqual([expect.stringContaining('the page did not pick up the continue within 0 s (the browser is not connected)')]);
    } finally { logged.mockRestore(); }
  });

  it('says in the log that the page picked the continue up but did not reach Send', async () => {
    setRotationHoldForTests(400);
    const logged = vi.spyOn(logger, 'logInfo');
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000206';
      const sessionId = await turnFor(chat, 'g-rot-hold-6', 31);
      const answer = (await heldCall(chat))();
      await new Promise(resolve => setTimeout(resolve, 100));
      const row = (await listInputs()).find(entry => entry.sessionId === sessionId && entry.purpose === 'rotation')!;
      expect((await request('POST', '/input/claim', { body: { id: row.id, owner: 'slow-page', conversationId: chat, requiresAuthorization: true } })).body.input).toMatchObject({ id: row.id });
      await answer;
      const lines = logged.mock.calls.map(([line]) => String(line)).filter(line => line.includes(chat) && line.includes('within'));
      expect(lines).toEqual([expect.stringContaining('the page picked up the continue but did not reach Send within 0 s')]);
    } finally { logged.mockRestore(); }
  });

  // 2026-10-20: when ChatGPT shows Stop it offers no Send for the continue; the page says so at
  // once instead of the call's answer waiting out the hold.
  // #1922: a continue that never reached Send can stay in ChatGPT's composer. The next claim for that chat
  // names it, so the page can tell the app's own leftover from the person's draft and replace it.
  it('names the continue that never reached Send when the next message for that chat is claimed', async () => {
    setRotationHoldForTests(5_000);
    const { enqueueInput } = await import('../src/main/session/input.js');
    const chat = 'f0f00003-1111-4111-8111-000000000207';
    const sessionId = await turnFor(chat, 'g-rot-hold-7', 31);
    const answer = (await heldCall(chat))();
    await new Promise(resolve => setTimeout(resolve, 150));
    const row = (await listInputs()).find(entry => entry.sessionId === sessionId && entry.purpose === 'rotation')!;
    const page = { id: row.id, owner: 'rotation-page', conversationId: chat };
    const continued = (await request('POST', '/input/claim', { body: { ...page, requiresAuthorization: true } })).body;
    // Its own claim lists nothing: a message is never its own leftover.
    expect(continued.ownUnsent).toBeUndefined();
    await request('POST', '/input/fail', { body: { ...page, error: 'Fresh-turn continue declined: no Send while ChatGPT works.', detail: 'no-send' } });
    await answer;
    await events(chat, [{ kind: 'turn_end', time: Date.now(), turnId: 'g-rot-hold-7', outcome: 'completed' }]);
    const next = await enqueueInput({ id: randomUUID(), sessionId, text: 'Please also check the logs.', mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
    const claimed = (await request('POST', '/input/claim', { body: { id: next.id, owner: 'next-page', conversationId: chat, requiresAuthorization: true } })).body;
    expect(claimed.input).toMatchObject({ id: next.id });
    expect(claimed.ownUnsent).toEqual([continued.input.text]);
  });

  it('answers the call at once when the page declines the continue for want of Send', async () => {
    setRotationHoldForTests(5_000);
    const chat = 'f0f00003-1111-4111-8111-000000000204';
    const sessionId = await turnFor(chat, 'g-rot-hold-4', 31);
    let answered = false;
    const answer = (await heldCall(chat))().then(() => { answered = true; });
    await new Promise(resolve => setTimeout(resolve, 150));
    const row = (await listInputs()).find(entry => entry.sessionId === sessionId && entry.purpose === 'rotation')!;
    const page = { id: row.id, owner: 'rotation-page', conversationId: chat };
    expect((await request('POST', '/input/claim', { body: { ...page, requiresAuthorization: true } })).body.input).toMatchObject({ id: row.id });
    const started = Date.now();
    expect((await request('POST', '/input/fail', { body: { ...page, error: 'Fresh-turn continue declined: no Send while ChatGPT works.', detail: 'no-send' } })).body).toEqual({ ok: true });
    await answer;
    expect(answered).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_500);
    // Cancelled like one that timed out, with no error: the chat shows nothing for it.
    const declined = (await listInputs()).find(entry => entry.id === row.id)!;
    expect(declined.state).toBe('cancelled');
    expect(declined.error).toBeUndefined();
  });

  it('files no continue for a call whose answer has already gone out', async () => {
    const chat = 'f0f00003-1111-4111-8111-000000000203';
    const sessionId = await turnFor(chat, 'g-rot-hold-3', 31);
    await (await heldCall(chat, false))();
    expect(await rotationsFor(sessionId)).toEqual([]);
  });

  it('is off at 0 minutes', async () => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateTurnMinutes: 0 } });
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000005';
      const sessionId = await turnFor(chat, 'g-rot-off-1', 90);
      await attributedCall(chat);
      expect(await rotationsFor(sessionId)).toEqual([]);
    } finally {
      await saveConfig({ ...config, sessions: { ...config.sessions, record: true } });
    }
  });
});

/**
 * Opt-in fallback (user, 2026-10-20): where ChatGPT offers no Send for the continue at a tool
 * result (it shows only Stop there), the app stops the turn right after a result instead and sends
 * the continue as an ordinary message once the stop shows. Loop stays on, and a call that arrives
 * while the stop lands is refused rather than run, so no command can run twice.
 */
const { armRotationFence, rotationFenced, resetRotationFencesForTests, FENCE_MS } = await import('../src/main/rotation-fence.js');
const { restoreCommands } = await import('../src/main/bridge.js');
const { goalSwitchFor } = await import('../src/main/goal.js');
const { rotationMessage } = await import('../src/shared/recovery.js');
describe('stop fallback for fresh turns', () => {

  async function declineTwice(chat: string, sessionId: string, clock: { now: number }): Promise<void> {
    for (let round = 0; round < 2; round += 1) {
      const answer = (await heldCall(chat))();
      await new Promise(resolve => setTimeout(resolve, 150));
      const row = (await listInputs()).find(entry => entry.sessionId === sessionId && entry.purpose === 'rotation' && entry.state === 'queued')!;
      const page = { id: row.id, owner: 'rotation-page', conversationId: chat };
      expect((await request('POST', '/input/claim', { body: { ...page, requiresAuthorization: true } })).body.input).toMatchObject({ id: row.id });
      await request('POST', '/input/fail', { body: { ...page, error: 'Fresh-turn continue declined: no Send while ChatGPT works.', detail: 'no-send' } });
      await answer;
      clock.now += 61_000;
    }
  }

  it('stops after a result once ChatGPT offered no Send twice, keeps Loop on, and continues after the stopped end', async () => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(5_000);
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000401', turn = 'g-stopfb-0-1';
      const sessionId = await turnFor(chat, turn, 31);
      await setGoalSwitchNow(chat, 'loop', true);
      await declineTwice(chat, sessionId, clock);
      const before = (await listInputs()).filter(entry => entry.sessionId === sessionId && entry.purpose === 'rotation').length;
      await (await heldCall(chat))();
      // The Stop goes out half a second after the result's answer: wait for it rather than a fixed
      // time, which ran out on a slow runner (2.1.44 publish, Linux arm64).
      await vi.waitFor(async () => {
        expect((await request('GET', '/status')).body.stopTurns).toEqual([expect.objectContaining({ conversationId: chat, turnId: turn })]);
      }, { timeout: 10_000, interval: 50 });
      // No third continue into the turn: a Stop for exactly this turn instead, and Loop still on.
      expect((await listInputs()).filter(entry => entry.sessionId === sessionId && entry.purpose === 'rotation').length).toBe(before);
      expect(rotationFenced(chat)).toBe(true);
      expect(goalSwitchFor(chat)).toMatchObject({ enabled: true, mode: 'loop' });
      // ChatGPT shows the turn stopped: the continue goes as an ordinary message, at once.
      await events(chat, [{ kind: 'turn_end', time: clock.now, turnId: turn, outcome: 'stopped' }]);
      await vi.waitFor(async () => {
        expect(rotationFenced(chat)).toBe(false);
        expect((await listInputs()).some(entry => entry.sessionId === sessionId && entry.purpose === 'rotation' && entry.afterStop === true)).toBe(true);
      }, { timeout: 10_000, interval: 50 });
      const next = (await listInputs()).find(entry => entry.sessionId === sessionId && entry.purpose === 'rotation' && entry.afterStop === true)!;
      expect(next).toMatchObject({ state: 'queued', text: rotationMessage() });
      expect(next).not.toHaveProperty('directTurn');
      expect((await request('GET', '/status')).body.inputs.map((input: { id: string }) => input.id)).toContain(next.id);
    } finally { spy.mockRestore(); setRotationHoldForTests(15_000); await saveConfig({ ...config, sessions: { ...config.sessions, record: true } }); }
  });

  // #2238: the Stop fallback waited a fixed half second after the call was attributed, but the call's
  // answer goes out only after its recording is finished. A slow recording let the Stop reach ChatGPT
  // while the call still ran, and a Stop during a running call makes the model run the call again.
  it('does not stop the turn while the call it follows is still being answered (#2238)', async () => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(5_000);
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000499', turn = 'g-stopfb-0-slow';
      const sessionId = await turnFor(chat, turn, 31);
      await setGoalSwitchNow(chat, 'loop', true);
      await declineTwice(chat, sessionId, clock);
      const close = await heldCall(chat);
      // The answer is still held (a slow recording): well past the old half second, no Stop is queued.
      await new Promise(resolve => setTimeout(resolve, 900));
      expect((await request('GET', '/status')).body.stopTurns).toEqual([]);
      await close();
      await vi.waitFor(async () => {
        expect((await request('GET', '/status')).body.stopTurns).toEqual([expect.objectContaining({ conversationId: chat, turnId: turn })]);
      }, { timeout: 10_000, interval: 50 });
      // End the stopped turn like the sibling test, so this chat's fence does not outlive the test.
      await events(chat, [{ kind: 'turn_end', time: clock.now, turnId: turn, outcome: 'stopped' }]);
      await vi.waitFor(() => expect(rotationFenced(chat)).toBe(false), { timeout: 10_000, interval: 50 });
    } finally { spy.mockRestore(); setRotationHoldForTests(15_000); await saveConfig({ ...config, sessions: { ...config.sessions, record: true } }); }
  });
  // #2131: the page refused the after-Stop continue before Send ("The composer changed; your draft was
  // preserved") and nothing filed it again, so the chat sat idle once the stopped request went quiet.
  it('logs the actual revocation when the initial after-Stop filing loses its obligation', async () => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(5_000);
    setOwedQuietForTests(60_000);
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000494', turn = 'g-owed-revoked';
      const sessionId = await turnFor(chat, turn, 31);
      await declineTwice(chat, sessionId, clock);
      await (await heldCall(chat))();
      await vi.waitFor(async () => {
        expect((await request('GET', '/status')).body.stopTurns).toEqual([expect.objectContaining({ conversationId: chat, turnId: turn })]);
      }, { timeout: 10_000, interval: 50 });
      const write = durable.writeDurableNow;
      let revoked = false;
      const writer = vi.spyOn(durable, 'writeDurableNow').mockImplementation(async (...args) => {
        if (!revoked && args[0] === 'session-input' && Array.isArray(args[1]) &&
            args[1].some(row => row.conversationId === chat && row.afterStop === true)) {
          revoked = true;
          clearOwedContinue(chat);
        }
        return write(...args);
      });
      try {
        await events(chat, [{ kind: 'turn_end', time: clock.now, turnId: turn, outcome: 'stopped' }]);
        await vi.waitFor(() => {
          expect(revoked).toBe(true);
          expect(getLog().some(entry => entry.message.includes('after-Stop Continue withdrawn during outbox save'))).toBe(true);
        }, { timeout: 10_000, interval: 50 });
        await listInputs();
        expect(getLog().some(entry => entry.message.includes(chat) && entry.message.includes('a message was already waiting'))).toBe(false);
        expect((await listInputs()).some(row => row.sessionId === sessionId && row.afterStop === true)).toBe(false);
      } finally { writer.mockRestore(); }
    } finally { spy.mockRestore(); setOwedQuietForTests(); setRotationHoldForTests(15_000); await saveConfig({ ...config, sessions: { ...config.sessions, record: true } }); }
  });

  it.each([false, true])('files the continue again when the page refused it before Send and the chat has gone quiet (history backfill=%s)', async backfill => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(5_000);
    setOwedQuietForTests(250);
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const chat = backfill ? 'f0f00003-1111-4111-8111-000000000495' : 'f0f00003-1111-4111-8111-000000000411', turn = 'g-owed-0-1';
      const sessionId = await turnFor(chat, turn, 31);
      await declineTwice(chat, sessionId, clock);
      await (await heldCall(chat))();
      await vi.waitFor(async () => {
        expect((await request('GET', '/status')).body.stopTurns).toEqual([expect.objectContaining({ conversationId: chat, turnId: turn })]);
      }, { timeout: 10_000, interval: 50 });
      await events(chat, [{ kind: 'turn_end', time: clock.now, turnId: turn, outcome: 'stopped' }]);
      const afterStop = async () => (await listInputs()).filter(entry => entry.sessionId === sessionId && entry.purpose === 'rotation' && entry.afterStop === true);
      await vi.waitFor(async () => { expect(await afterStop()).toHaveLength(1); }, { timeout: 10_000, interval: 50 });
      // The page claims it and refuses before Send, as in the report.
      const first = (await afterStop())[0]!;
      const page = { id: first.id, owner: 'rotation-page', conversationId: chat };
      expect((await request('POST', '/input/claim', { body: { ...page, requiresAuthorization: true } })).body.input).toMatchObject({ id: first.id });
      await request('POST', '/input/fail', { body: { ...page, error: 'The composer changed; your draft was preserved', detail: 'draft-preserved' } });
      if (backfill) {
        clock.now += 1_000;
        // First sight of an old DOM bubble after reload; no provider timestamp yet.
        await events(chat, [{ kind: 'user_message', messageId: 'f0f00003-1111-4111-8111-000000000496',
          time: clock.now, text: 'Older question revealed by history', authoredNow: false }]);
      }
      // Nothing happens in the chat: the continue is owed and is filed again, as a new message.
      await vi.waitFor(async () => {
        const rows = await afterStop();
        expect(rows).toHaveLength(2);
        expect(rows.find(entry => entry.id !== first.id)).toMatchObject({ state: 'queued', text: rotationMessage() });
      }, { timeout: 10_000, interval: 50 });
      expect(getLog().some(entry => entry.message.includes('filing it again (try 2 of 4)'))).toBe(true);
    } finally { spy.mockRestore(); setOwedQuietForTests(); setRotationHoldForTests(15_000); await saveConfig({ ...config, sessions: { ...config.sessions, record: true } }); }
  });

  it.each([{ phase: 'claim', newer: true }, { phase: 'authorize', newer: true }, { phase: 'authorize', newer: false }])('retains the original Stop boundary on retry ($phase, newer=$newer)', async ({ phase, newer }) => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(5_000);
    setOwedQuietForTests(250);
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const chat = randomUUID(), turn = 'g-owed-retry-boundary';
      const sessionId = await turnFor(chat, turn, 31);
      await declineTwice(chat, sessionId, clock);
      await (await heldCall(chat))();
      await vi.waitFor(async () => {
        expect((await request('GET', '/status')).body.stopTurns).toEqual([expect.objectContaining({ conversationId: chat, turnId: turn })]);
      }, { timeout: 10_000, interval: 50 });
      const stoppedAt = clock.now;
      await events(chat, [{ kind: 'turn_end', time: stoppedAt, turnId: turn, outcome: 'stopped' }]);
      const afterStop = async () => (await listInputs()).filter(entry => entry.sessionId === sessionId && entry.purpose === 'rotation' && entry.afterStop === true);
      await vi.waitFor(async () => { expect(await afterStop()).toHaveLength(1); }, { timeout: 10_000, interval: 50 });
      // The page claims it and refuses before Send, as in the report.
      const first = (await afterStop())[0]!;
      const page = { id: first.id, owner: 'rotation-page', conversationId: chat };
      expect((await request('POST', '/input/claim', { body: { ...page, requiresAuthorization: true } })).body.input).toMatchObject({ id: first.id });
      await request('POST', '/input/fail', { body: { ...page, error: 'The composer changed; your draft was preserved', detail: 'draft-preserved' } });

      // A remote question was authored at T+30s but has not been seen by this app.
      // The watchdog retries at T+45s, then the reloaded history reveals the question.
      clock.now = stoppedAt + 45_000;
      await vi.waitFor(async () => { expect(await afterStop()).toHaveLength(2); }, { timeout: 10_000, interval: 50 });
      const retry = (await afterStop()).find(row => row.id !== first.id)!;
      expect(retry.createdAt).toBe(stoppedAt + 45_000);
      expect(owedContinueFor(chat)?.attempts).toBe(2);
      const pickup = { ...page, id: retry.id };
      if (phase === 'authorize') {
        expect((await request('POST', '/input/claim', { body: { ...pickup, requiresAuthorization: true } })).body.input).toMatchObject({ id: retry.id });
      }
      setOwedQuietForTests(60_000);
      clock.now = stoppedAt + 46_000;
      const authoredAt = stoppedAt + (newer ? 30_000 : -30_000);
      await events(chat, [{ kind: 'user_message', messageId: randomUUID(), time: authoredAt, authoredAt,
        authoredTime: true, authoredNow: false, text: 'Question first seen in reloaded history' }]);
      expect(owedContinueFor(chat)?.attempts).toBe(2);
      if (phase === 'claim') {
        const claimed = await request('POST', '/input/claim', { body: { ...pickup, requiresAuthorization: true } });
        expect(claimed.body.input ?? null).toBeNull();
      } else {
        expect(await authorizeBrowserInput(retry.id, pickup.owner, chat)).toBe(!newer);
      }
      expect(owedContinueFor(chat) === null).toBe(newer);
      const final = (await afterStop()).find(row => row.id === retry.id)!;
      if (newer) {
        expect(final.state).toBe('cancelled');
        expect(deliveryProof(final)).toBe('not_sent');
      } else {
        expect(final.sendAuthorizedAt).toBeDefined();
      }
    } finally { spy.mockRestore(); setOwedQuietForTests(); setRotationHoldForTests(15_000); await saveConfig({ ...config, sessions: { ...config.sessions, record: true } }); }
  });

  it.each(['prior-chat', 'prior-turn'])('ignores an ambiguous receipt from %s when retrying the stopped turn', async (foreign) => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(5_000);
    setOwedQuietForTests(250);
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const chat = foreign === 'prior-chat' ? 'f0f00003-1111-4111-8111-000000000491' : 'f0f00003-1111-4111-8111-000000000492', turn = 'g-owed-foreign';
      const sessionId = await turnFor(chat, turn, 31);
      await declineTwice(chat, sessionId, clock);
      await (await heldCall(chat))();
      await vi.waitFor(async () => {
        expect((await request('GET', '/status')).body.stopTurns).toEqual([expect.objectContaining({ conversationId: chat, turnId: turn })]);
      }, { timeout: 10_000, interval: 50 });
      const otherChat = foreign === 'prior-chat' ? 'f0f00003-1111-4111-8111-000000000493' : chat;
      const rows = await listInputs();
      await writeDurableSoon('session-input', [...rows, {
        id: randomUUID(), sessionId, conversationId: otherChat, text: rotationMessage(),
        mode: 'auto', dueAt: clock.now, model: null, reasoningEffort: null,
        authoredSource: 'none', purpose: 'rotation', afterStop: true, transportIntent: 'browser',
        queuedTurn: { conversationId: otherChat, turnId: 'previous-turn' },
        state: 'cancelled', owner: 'old-page', createdAt: clock.now, offeredAt: clock.now,
        requiresAuthorization: true, sendAuthorizedAt: clock.now
      }]);
      await flushDurable();
      resetInputForTests();
      await events(chat, [{ kind: 'turn_end', time: clock.now, turnId: turn, outcome: 'stopped' }]);
      const afterStop = async () => (await listInputs()).filter(entry => entry.sessionId === sessionId && entry.purpose === 'rotation' && entry.afterStop === true && entry.conversationId === chat && entry.queuedTurn?.turnId === turn);
      await vi.waitFor(async () => { expect(await afterStop()).toHaveLength(1); }, { timeout: 10_000, interval: 50 });
      // The page claims it and refuses before Send, as in the report.
      const first = (await afterStop())[0]!;
      const page = { id: first.id, owner: 'rotation-page', conversationId: chat };
      expect((await request('POST', '/input/claim', { body: { ...page, requiresAuthorization: true } })).body.input).toMatchObject({ id: first.id });
      await request('POST', '/input/fail', { body: { ...page, error: 'The composer changed; your draft was preserved', detail: 'draft-preserved' } });
      // Nothing happens in the chat: the continue is owed and is filed again, as a new message.
      await vi.waitFor(async () => {
        const rows = await afterStop();
        expect(rows).toHaveLength(2);
        expect(rows.find(entry => entry.id !== first.id)).toMatchObject({ state: 'queued', text: rotationMessage() });
      }, { timeout: 10_000, interval: 50 });
      expect(getLog().some(entry => entry.message.includes('filing it again (try 2 of 4)'))).toBe(true);
    } finally { spy.mockRestore(); setOwedQuietForTests(); setRotationHoldForTests(15_000); await saveConfig({ ...config, sessions: { ...config.sessions, record: true } }); }
  });

  // CodeRabbit on #2136: the stopped request reopens the turn; the person stops that turn. The Continue the app
  // still owed from its own rotation Stop must not be filed behind their Stop.
  it('ends the owed continue when the person stops the turn the stopped request reopened', async () => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(5_000);
    setOwedQuietForTests(400);
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000412', turn = 'g-owed-1-1';
      const sessionId = await turnFor(chat, turn, 31);
      await declineTwice(chat, sessionId, clock);
      await (await heldCall(chat))();
      await vi.waitFor(async () => {
        expect((await request('GET', '/status')).body.stopTurns).toEqual([expect.objectContaining({ conversationId: chat, turnId: turn })]);
      }, { timeout: 10_000, interval: 50 });
      await events(chat, [{ kind: 'turn_end', time: clock.now, turnId: turn, outcome: 'stopped' }]);
      const afterStop = async () => (await listInputs()).filter(entry => entry.sessionId === sessionId && entry.purpose === 'rotation' && entry.afterStop === true);
      await vi.waitFor(async () => { expect(await afterStop()).toHaveLength(1); }, { timeout: 10_000, interval: 50 });
      const first = (await afterStop())[0]!;
      const page = { id: first.id, owner: 'rotation-page', conversationId: chat };
      expect((await request('POST', '/input/claim', { body: { ...page, requiresAuthorization: true } })).body.input).toMatchObject({ id: first.id });
      await request('POST', '/input/fail', { body: { ...page, error: 'The composer changed; your draft was preserved', detail: 'draft-preserved' } });
      expect(owedContinueFor(chat)).toEqual({ attempts: 1 });
      // The stopped request reopens the turn, and the person stops it.
      await events(chat, [{ kind: 'turn_start', time: clock.now, turnId: 'g-owed-1-2' }]);
      expect((await findSessionByConversation(chat))?.activeTurnId).toBe('g-owed-1-2');
      await stopSessionTurn(sessionId, 'g-owed-1-2', { from: 'the app' });
      // The obligation and its booked check are gone, so nothing can file a Continue behind their Stop; no waiting for a timer that is not there.
      expect(owedContinueFor(chat)).toBeNull();
      expect(owedTimerPendingForTests(chat)).toBe(false);
      expect(await afterStop()).toHaveLength(1);
    } finally { spy.mockRestore(); setOwedQuietForTests(); setRotationHoldForTests(15_000); await saveConfig({ ...config, sessions: { ...config.sessions, record: true } }); }
  });

  // CodeRabbit on #1954: the fence is in memory, the Stop it protects is durable. After a restart with
  // that Stop still pending, the fence comes back for the rest of the Stop's budget.
  it('brings the fence back with a fresh-turn Stop that survived a restart', async () => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(5_000);
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000406', turn = 'g-stopfb-0-6';
      const sessionId = await turnFor(chat, turn, 31);
      await declineTwice(chat, sessionId, clock);
      await (await heldCall(chat))();
      await vi.waitFor(async () => {
        expect((await request('GET', '/status')).body.stopTurns).toEqual([expect.objectContaining({ conversationId: chat, turnId: turn })]);
      }, { timeout: 10_000, interval: 50 });
      expect(rotationFenced(chat)).toBe(true);
      await flushDurable();
      // A restart: the in-memory fence is gone, the durable Stop is not.
      resetRotationFencesForTests();
      expect(rotationFenced(chat)).toBe(false);
      await restoreCommands();
      expect(rotationFenced(chat)).toBe(true);
    } finally { spy.mockRestore(); setRotationHoldForTests(15_000); await saveConfig({ ...config, sessions: { ...config.sessions, record: true } }); }
  });

  // CodeRabbit on #1954: ChatGPT took the Stop (its command is done) and the app restarts before the
  // stopped end arrives. The fence and the continue it owes come back from disk.
  it('keeps the fence and the continue across a restart after ChatGPT took the Stop', async () => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(5_000);
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000417', turn = 'g-stopfb-0-17';
      const sessionId = await turnFor(chat, turn, 31);
      await declineTwice(chat, sessionId, clock);
      await (await heldCall(chat))();
      let stop: { id: string } | undefined;
      await vi.waitFor(async () => {
        stop = (await request('GET', '/status')).body.stopTurns?.find((row: { conversationId: string }) => row.conversationId === chat);
        expect(stop).toBeTruthy();
      }, { timeout: 10_000, interval: 50 });
      expect((await request('POST', '/commands/redeem', { body: { id: stop!.id, client: 'stop-client', conversationId: chat } })).status).toBe(200);
      expect((await request('POST', '/commands/ack', { body: { id: stop!.id, status: 'sent', client: 'stop-client', conversationId: chat, turnId: turn } })).status).toBe(200);
      expect(rotationFenced(chat)).toBe(true);
      await flushDurable();
      // A restart: the Stop command is done, so only the fence's own record brings it back.
      resetRotationFencesForTests();
      await restoreCommands();
      expect(rotationFenced(chat)).toBe(true);
      expect(getLog().some(entry => entry.message.includes('restored 1 fresh-turn fence(s) from the previous run'))).toBe(true);
      await events(chat, [{ kind: 'turn_end', time: clock.now, turnId: turn, outcome: 'stopped' }]);
      await vi.waitFor(async () => {
        expect(rotationFenced(chat)).toBe(false);
        expect((await listInputs()).some(entry => entry.sessionId === sessionId && entry.purpose === 'rotation' && entry.afterStop === true)).toBe(true);
      }, { timeout: 10_000, interval: 50 });
      // A fence whose time ran out while the app was closed does not come back.
      await flushDurable();
      const { armRotationFence, restoreRotationFences } = await import('../src/main/rotation-fence.js');
      armRotationFence(chat, turn, 1_000);
      await flushDurable();
      resetRotationFencesForTests();
      await restoreRotationFences(clock.now + 2_000);
      expect(rotationFenced(chat)).toBe(false);
    } finally { spy.mockRestore(); setRotationHoldForTests(15_000); await saveConfig({ ...config, sessions: { ...config.sessions, record: true } }); }
  });

  // CodeRabbit on #1954: a fresh-turn Stop the page could not send protects nothing: the fence goes at
  // once. And the person's own Stop over a pending fresh-turn Stop files no continue after it.
  it.each(['failed', 'person'] as const)('lifts the fence when the fresh-turn Stop ends without a continue (%s)', async variant => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(5_000);
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const chat = variant === 'failed' ? 'f0f00003-1111-4111-8111-000000000408' : 'f0f00003-1111-4111-8111-000000000409';
      const turn = `g-stopfb-0-${variant}`;
      const sessionId = await turnFor(chat, turn, 31);
      await declineTwice(chat, sessionId, clock);
      await (await heldCall(chat))();
      let stop: { id: string } | undefined;
      await vi.waitFor(async () => {
        stop = (await request('GET', '/status')).body.stopTurns?.find((row: { conversationId: string }) => row.conversationId === chat);
        expect(stop).toBeTruthy();
      }, { timeout: 10_000, interval: 50 });
      expect(rotationFenced(chat)).toBe(true);
      if (variant === 'failed') {
        const redeemed = await request('POST', '/commands/redeem', { body: { id: stop!.id, client: 'stop-client', conversationId: chat } });
        expect(redeemed.status).toBe(200);
        const acked = await request('POST', '/commands/ack', { body: { id: stop!.id, status: 'failed', client: 'stop-client', conversationId: chat, turnId: turn, error: 'native_stop_unavailable_or_turn_changed' } });
        expect(acked.status).toBe(200);
        expect(rotationFenced(chat)).toBe(false);
      } else {
        await stopSessionTurn(sessionId, turn);
        expect(rotationFenced(chat)).toBe(false);
        await events(chat, [{ kind: 'turn_end', time: clock.now, turnId: turn, outcome: 'stopped' }]);
        await new Promise(resolve => setTimeout(resolve, 200));
        expect((await listInputs()).some(entry => entry.sessionId === sessionId && entry.purpose === 'rotation' && entry.afterStop === true)).toBe(false);
      }
    } finally { spy.mockRestore(); setRotationHoldForTests(15_000); await saveConfig({ ...config, sessions: { ...config.sessions, record: true } }); }
  });

  // CodeRabbit on #1954: a restart right after the person's Stop cleared the fence must not bring it
  // back from the saved fresh-turn Stop. That Stop loses its mark on disk before the fence goes.
  it("saves the person's Stop over a fresh-turn Stop before the fence goes, so a restart cannot re-arm it", async () => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(5_000);
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const fence = await import('../src/main/rotation-fence.js');
    const durable = await import('../src/main/durable.js');
    const clear = fence.clearRotationFence;
    let savedAtClear: unknown[] | null = null;
    const clearSpy = vi.spyOn(fence, 'clearRotationFence').mockImplementation(async id => {
      // What a restart at this moment would read: the commands as saved.
      await flushDurable();
      savedAtClear = (await durable.readDurable<{ commands?: unknown[] }>('bridge-commands'))?.commands ?? [];
      return clear(id);
    });
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000419', turn = 'g-stopfb-0-19';
      const sessionId = await turnFor(chat, turn, 31);
      await declineTwice(chat, sessionId, clock);
      await (await heldCall(chat))();
      await vi.waitFor(async () => {
        expect((await request('GET', '/status')).body.stopTurns).toEqual([expect.objectContaining({ conversationId: chat, turnId: turn })]);
      }, { timeout: 10_000, interval: 50 });
      await stopSessionTurn(sessionId, turn);
      expect(savedAtClear).not.toBeNull();
      expect(JSON.stringify(savedAtClear)).toContain(turn);
      expect(JSON.stringify(savedAtClear)).not.toContain('"rotation":true');
      // And the restart itself: no fence comes back, so no continue follows the person's Stop.
      resetRotationFencesForTests();
      await restoreCommands();
      expect(rotationFenced(chat)).toBe(false);
    } finally { clearSpy.mockRestore(); spy.mockRestore(); setRotationHoldForTests(15_000); await saveConfig({ ...config, sessions: { ...config.sessions, record: true } }); }
  });

  // CodeRabbit on #1954: fresh turns switched off after the declines means no fallback Stop.
  it('stops nothing once fresh turns were switched off after the declines', async () => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(1_000);
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => (clock.now += 5));
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000407', turn = 'g-stopfb-0-7';
      const sessionId = await turnFor(chat, turn, 31);
      await declineTwice(chat, sessionId, clock);
      const current = defaultConfig();
      await saveConfig({ ...current, sessions: { ...current.sessions, record: true }, ui: { ...current.ui, rotateStopFallback: true, rotateTurnMinutes: 0 } });
      await (await heldCall(chat))();
      await new Promise(resolve => setTimeout(resolve, 900));
      expect((await request('GET', '/status')).body.stopTurns ?? []).toEqual([]);
      expect(rotationFenced(chat)).toBe(false);
    } finally { spy.mockRestore(); setRotationHoldForTests(15_000); await saveConfig({ ...config, sessions: { ...config.sessions, record: true } }); }
  });

  // 2.1.44 publish, Linux arm64 (twice): no browser was running there and launching one failed.
  // stopSessionTurn had already queued the Stop, then threw on the launch, and the fallback lifted
  // the fence: a call arriving before the Stop landed would have run, the double run the fence is for.
  it('keeps the fence up when the browser cannot be opened for an already queued Stop', async () => {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: true } });
    setRotationHoldForTests(5_000);
    browserProbe.running = false; browserProbe.launches = 0; browserProbe.launchError = new Error('no browser on this computer');
    resetBrowserStartupForTests();
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000404', turn = 'g-stopfb-0-4';
      const sessionId = await turnFor(chat, turn, 31);
      await setGoalSwitchNow(chat, 'loop', true);
      await declineTwice(chat, sessionId, clock);
      await (await heldCall(chat))();
      await vi.waitFor(async () => {
        expect((await request('GET', '/status')).body.stopTurns).toEqual([expect.objectContaining({ conversationId: chat, turnId: turn })]);
        expect(browserProbe.launches).toBeGreaterThan(0);
      }, { timeout: 10_000, interval: 50 });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(rotationFenced(chat)).toBe(true);
    } finally {
      spy.mockRestore(); setRotationHoldForTests(15_000);
      browserProbe.running = true; browserProbe.launchError = null; resetBrowserStartupForTests();
      await saveConfig({ ...config, sessions: { ...config.sessions, record: true } });
    }
  });

  it("answers the person's own Stop once it is queued, even when the browser cannot be opened", async () => {
    browserProbe.running = false; browserProbe.launches = 0; browserProbe.launchError = new Error('no browser on this computer');
    resetBrowserStartupForTests();
    const warned = vi.spyOn(logger, 'logWarn');
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000405', turn = 'g-stopfb-0-5';
      const sessionId = await turnFor(chat, turn, 5);
      // A recorded call is what makes the turn a running one for the Stop button.
      await attributedCall(chat);
      await expect(stopSessionTurn(sessionId, turn)).resolves.toBeDefined();
      expect(browserProbe.launches).toBe(1);
      expect((await request('GET', '/status')).body.stopTurns).toEqual([expect.objectContaining({ conversationId: chat, turnId: turn })]);
      expect(warned.mock.calls.map(([line]) => String(line))).toContainEqual(expect.stringContaining('could not open the browser for the Stop'));
    } finally { warned.mockRestore(); browserProbe.running = true; browserProbe.launchError = null; resetBrowserStartupForTests(); }
  });

  it('does none of it with the setting off', async () => {
    // On by default since 2.1.49: switched off here.
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, rotateStopFallback: false } });
    setRotationHoldForTests(1_000);
    const clock = { now: Date.now() };
    // Ticking, so the ordinary continue's hold can run out.
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => (clock.now += 5));
    try {
      const chat = 'f0f00003-1111-4111-8111-000000000402', turn = 'g-stopfb-0-2';
      const sessionId = await turnFor(chat, turn, 31);
      await declineTwice(chat, sessionId, clock);
      await (await heldCall(chat))();
      await new Promise(resolve => setTimeout(resolve, 900));
      expect((await request('GET', '/status')).body.stopTurns ?? []).toEqual([]);
      expect(rotationFenced(chat)).toBe(false);
    } finally { spy.mockRestore(); setRotationHoldForTests(15_000); }
  });

  it('gives the turn back when ChatGPT never shows the stop', async () => {
    vi.useFakeTimers();
    try {
      armRotationFence('f0f00003-1111-4111-8111-000000000403', 'g-stopfb-0-3');
      expect(rotationFenced('f0f00003-1111-4111-8111-000000000403')).toBe(true);
      // The Stop it protects may still land for 120 s: the fence outlasts that (CodeRabbit on #1954).
      vi.advanceTimersByTime(120_000);
      expect(rotationFenced('f0f00003-1111-4111-8111-000000000403')).toBe(true);
      vi.advanceTimersByTime(FENCE_MS - 120_000 + 1);
      expect(rotationFenced('f0f00003-1111-4111-8111-000000000403')).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});
