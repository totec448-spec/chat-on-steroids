import { GOAL_MARKER_INSTRUCTION } from '../src/shared/goal-templates.js';
import { currentCoreInstructions } from '../src/main/mcp/instructions.js';
import { prependUserPrompt, userPromptText } from '../src/shared/user-prompt.js';
import { finishInstruction } from '../src/shared/finish.js';
import { initSkillsPath } from '../src/main/skills.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { positionOf } from '../src/shared/chronology.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { addProject, assignSessionProject } from '../src/main/projects.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import * as browserWake from '../src/main/browser-wake.js';
import * as browserStartup from '../src/main/browser-startup.js';
type Handler = (event: unknown, payload: unknown) => Promise<any>;
const handlers = new Map<string, Handler>();
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: Handler) => handlers.set(name, handler), removeHandler: (name: string) => handlers.delete(name) },
  BrowserWindow: class {}, clipboard: {}, dialog: {}, shell: {}, nativeTheme: { themeSource: 'system' },
  app: { on: vi.fn(), once: vi.fn(), getPath: () => '', getVersion: () => '0.0.0', getAppPath: () => process.cwd(), isPackaged: false },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (text: string) => Buffer.from(text),
    decryptStringAsync: async (data: Buffer) => ({ result: data.toString(), shouldReEncrypt: false })
  }
}));
const extensionPath = vi.hoisted(() => ({ prepare: (() => null) as (running: string | null) => { build: string; ready: boolean } | null }));
vi.mock('../src/main/extension-path.js', () => ({ extensionDir: () => process.cwd(), shippedExtensionBuild: () => null, extensionUpdateOffer: () => null,
  prepareExtensionUpdate: (running: string | null) => extensionPath.prepare(running) }));
vi.mock('../src/main/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/connection.js')>();
  return { ...actual, connect: async () => {}, getStatus: () => ({ ...actual.getStatus(), state: 'connected' }) };
});
vi.mock('../src/main/browser.js', () => ({ openInPreferredBrowser: async () => 'chrome.exe', isPreferredBrowserRunning: async () => null }));
const { defaultConfig, getConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initSecretsPath } = await import('../src/main/secrets.js');
const { initDurableStore, flushDurable, resetDurableForTests, writeDurableNow } = await import('../src/main/durable.js');
const { createSession, getSession, rebindSession, initSessionStore, resetSessionStoreForTests } = await import('../src/main/session/store.js');
const { registerIpc } = await import('../src/main/ipc.js');
const { bridgePort, startBridge, stopBridge, stopRecoverySweepTimerForTests } = await import('../src/main/bridge.js');
const input = await import('../src/main/session/input.js');
const logger = await import('../src/main/logger.js');
const goal = await import('../src/main/goal.js');
const { makeTempDir, removeTempDir } = await import('./helpers.js');
let directory: string;
let bearer: string;
const pushed = vi.fn();
// Explicit native companion fixture: stays valid after the independent reporter PR merges.
const chosenCatalogBrowser = { 'x-extension-host': 'browser', 'x-extension-browser': 'c'.repeat(32),
  'x-extension-browser-kind': 'chrome' };
async function post(route: string, body: unknown, extensionHeaders: Record<string, string> = {}) {
  const response = await fetch(`http://127.0.0.1:${bridgePort()}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...extensionHeaders }, body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() as any };
}
beforeAll(async () => {
  directory = await makeTempDir('clf-input-integration-');
  initConfigPath(directory); initSecretsPath(directory); initDurableStore(directory); initSessionStore(directory);
  await saveConfig(defaultConfig());
  registerIpc(() => ({ isDestroyed: () => false, webContents: { send: pushed } }) as never, () => undefined);
  await startBridge();
  // These tests move a mocked Date.now by minutes and call the sweep themselves. The bridge's own
  // 30-second timer would read such a jump as the computer waking and push every deadline 90 s
  // (a flake under load: a silence repair was missing at the step that expects it).
  stopRecoverySweepTimerForTests();
  const paired = await post('/pair', {});
  expect(paired.status).toBe(200);
  bearer = paired.body.token;
});
beforeEach(async () => {
  await writeDurableNow('session-input', []);
  await writeDurableNow('plugin-refresh', []);
  goal.resetGoalStateForTests(); input.resetInputForTests(); pushed.mockClear();
  await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, autoContinue: false }, goal: { ...defaultConfig().goal, enabled: false } });
});

it.each([false, true])('pauses completed queued input at manual close through the final Send fence (claimed: %s)', async claimed => {
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID(), turnId = randomUUID();
    const session = await createSession({ title: 'Closed queued delivery', conversationId });
    const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-5.6-sol', time: ++now },
      { kind: 'turn_start', turnId, time: now },
      { kind: 'assistant_message', messageId: randomUUID(), turnId, text: 'Done.', state: 'final', final: true, time: ++now },
      { kind: 'turn_end', turnId, outcome: 'completed', time: ++now }
    ] });
    expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(true);
    if (claimed) expect(await input.claimBrowserInput(row.id, 'closing-document', conversationId, true)).not.toBeNull();
    now++;
    await post('/closed', { conversationId, manual: true });
    expect((await post('/status', { openConversations: [] })).body.inputs.some((item: any) => item.id === row.id)).toBe(false);
    expect(await input.claimBrowserInput(row.id, 'late-document', conversationId, true)).toBeNull();
    expect(await input.authorizeBrowserInput(row.id, 'closing-document', conversationId)).toBe(false);
    expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'queued', text: row.text });
    now++;
    const returned = await fetch(`http://127.0.0.1:${bridgePort()}/activity?conversationId=${conversationId}`, {
      headers: { authorization: `Bearer ${bearer}`, 'x-extension-version': APP_VERSION, 'x-extension-protocol': String(BRIDGE_PROTOCOL) }
    });
    expect(returned.status).toBe(200);
    expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(true);
  } finally { clock.mockRestore(); }
});

it('keeps automatic Continue attached to the native question after injected corrections', async () => {
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const bridge = await import('../src/main/bridge.js');
    const store = await import('../src/main/session/store.js');
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
    const conversationId = randomUUID(), turnId = randomUUID(), questionId = randomUUID();
    const session = await createSession({ title: 'Native recovery question', conversationId });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-5.6-sol', time: now },
      { kind: 'user_message', messageId: questionId, text: 'Finish the task', time: now },
      { kind: 'turn_start', turnId, time: now }
    ] });
    await attributedMcp(conversationId);
    now += 10_000;
    for (let index = 0; index < 3; index++) await store.appendEvent(session.id, {
      kind: 'user_message', source: 'app', time: now, turnId,
      inputId: `inline-correction-${index}`, messageId: `input:inline-correction-${index}`,
      message: { text: 'Keep this detail.', truncated: false, chars: 17 }
    });
    await attributedMcp(conversationId);
    now += 120_000;
    await bridge.sweepStaleSwarm(now);
    const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs.find((item: any) => item.conversationId === conversationId);
    expect(repair?.reason).toBe('silence');
    expect((await post('/repairs/claim', { token: repair.token })).body.allowed).toBe(true);
    await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
    const row = (await input.listInputs()).find(item => item.sessionId === session.id && item.recovery)!;
    expect(row.recovery?.questionId).toBe(questionId);
    expect((await input.pendingBrowserInputs()).find(item => item.id === row.id)?.recovery?.questionId).toBe(questionId);
    expect(await input.claimBrowserInput(row.id, 'replacement-document', conversationId, true)).not.toBeNull();
  } finally { clock.mockRestore(); }
});

/**
 * The reason a recovery message could not be sent, kept instead of dropped.
 *
 * A Continue that was never authorized is still owed, so `releaseRecoveryClaim` hands the ticket back
 * to the queue on purpose and keeps its pickup budget. What went with it was the explanation: the page
 * tells the app exactly why it could not send, `failBrowserInput` receives that string, and this one
 * branch was the only one that discarded it — every other branch there stores it as `error`.
 *
 * Measured on 2026-09-26: one recovery row claimed twelve times in three minutes, back to `queued`
 * every time, with no `error` on the receipt and not a single line in the log. The loop was visible
 * only because the *claims* are logged; the reason for the release was nowhere.
 */
it('keeps the reason a recovery claim was released, and says it once', async () => {
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const bridge = await import('../src/main/bridge.js');
    const { getLog } = await import('../src/main/logger.js');
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
    const conversationId = randomUUID(), turnId = randomUUID(), questionId = randomUUID();
    const session = await createSession({ title: 'Released recovery claim', conversationId });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-5.6-sol', time: now },
      { kind: 'user_message', messageId: questionId, text: 'Finish the task', time: now },
      { kind: 'turn_start', turnId, time: now }
    ] });
    await attributedMcp(conversationId);
    now += 120_000;
    await bridge.sweepStaleSwarm(now);
    const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs
      .find((item: any) => item.conversationId === conversationId);
    expect(repair?.reason, 'no silence repair, so no recovery row to release').toBe('silence');
    expect((await post('/repairs/claim', { token: repair.token })).body.allowed).toBe(true);
    await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
    const row = (await input.listInputs()).find(item => item.sessionId === session.id && item.recovery)!;
    expect(row, 'no recovery row was filed').toBeTruthy();

    expect(await input.claimBrowserInput(row.id, 'a-document', conversationId, true)).not.toBeNull();
    const reason = 'The composer refused the prepared text.';
    expect(await input.failBrowserInput(row.id, 'a-document', reason)).toBe(true);

    // The ticket survives — that is the point of releasing rather than failing it — and now it
    // carries why it came back.
    const released = (await input.listInputs()).find(item => item.id === row.id)!;
    expect(released.state, 'the ticket was not handed back to the queue').toBe('queued');
    expect(released.owner).toBeNull();
    expect(released.error, 'the reason the browser gave was discarded').toBe(reason);

    const said = getLog().filter(entry => entry.message.includes('could not send this recovery message'));
    expect(said, 'the release was not reported at all').toHaveLength(1);
    expect(said[0]!.message).toContain(reason);

    // Said once per reason, not once per attempt: the schedule re-offers the same ticket in seconds.
    expect(await input.claimBrowserInput(row.id, 'a-document', conversationId, true)).not.toBeNull();
    expect(await input.failBrowserInput(row.id, 'a-document', reason)).toBe(true);
    expect(getLog().filter(entry => entry.message.includes('could not send this recovery message')),
      'it repeated itself once per attempt').toHaveLength(1);

    // A different reason is new information and is said.
    expect(await input.claimBrowserInput(row.id, 'a-document', conversationId, true)).not.toBeNull();
    expect(await input.failBrowserInput(row.id, 'a-document', 'The tab moved to another chat.')).toBe(true);
    expect(getLog().filter(entry => entry.message.includes('could not send this recovery message'))).toHaveLength(2);
    // The page's draft code (#2391, #2409) makes the same words a different reason: said again, with the code.
    expect(await input.claimBrowserInput(row.id, 'a-document', conversationId, true)).not.toBeNull();
    expect(await input.failBrowserInput(row.id, 'a-document', 'The tab moved to another chat.', 'draft-text')).toBe(true);
    const told = getLog().filter(entry => entry.message.includes('could not send this recovery message'));
    expect(told).toHaveLength(3);
    expect(told[2]!.message).toContain('(draft-text)');
  } finally { clock.mockRestore(); }
});

// 2.1.47 round (VM, tab offline while sending): a typed message failed with "the requested model or
// reasoning could not be confirmed" — shown in the chat, but not one line in the log. And the page
// words that reason in its own language, so matching the English text never refreshed the models.
it('logs why the browser could not send a message, and refreshes the models on a rejected choice in any language', async () => {
  const { getLog } = await import('../src/main/logger.js');
  const { pendingChatModelRequest } = await import('../src/main/chat-models.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Model not confirmed', conversationId });
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Check the issues' });
  expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input).toMatchObject({ id: row.id });
  const said = 'Das gewünschte Modell oder die Denkstufe ließ sich nicht bestätigen';
  expect((await post('/input/fail', { id: row.id, owner: 'a-document', error: said, detail: 'model-unconfirmed' })).body.ok).toBe(true);
  expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'failed', error: said });
  const lines = getLog().filter(entry => entry.message.includes(row.id) && entry.message.includes('could not send'));
  expect(lines, 'the failure was not logged').toHaveLength(1);
  expect(lines[0]!.message).toContain(said);
  expect(lines[0]!.message).toContain('model-unconfirmed');
  expect(pendingChatModelRequest(), 'a rejected model choice did not ask for the model list again').not.toBeNull();
});

it('keeps a bounded attachment refusal code in the delivery log without changing the visible error', async () => {
  const { getLog } = await import('../src/main/logger.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Attachment refusal', conversationId });
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Synthetic prompt' });
  expect((await post('/input/claim', { id: row.id, owner: 'attachment-document', conversationId, requiresAuthorization: true })).body.input).toMatchObject({ id: row.id });
  const error = 'Attachment upload was not confirmed. Check the unsent draft and any file error in ChatGPT before trying again.';
  expect((await post('/input/fail', { id: row.id, owner: 'attachment-document', error, detail: 'attachment-tile-unconfirmed' })).body.ok).toBe(true);
  expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'failed', error });
  const lines = getLog().filter(entry => entry.message.includes(row.id) && entry.message.includes('could not send'));
  expect(lines).toHaveLength(1);
  expect(lines[0]!.message).toContain('attachment-tile-unconfirmed');
  expect(lines[0]!.message).not.toContain('Synthetic prompt');
});

// #2391, #2409: "ChatGPT already contains an unsent draft" is one sentence for several situations. The page's
// closed code says which one, in the log only; the visible error and the draft text stay as they were.
it.each(['draft-text', 'draft-text-no-leftovers', 'draft-attachments'])('logs the unsent-draft refusal with its page code (%s) and never the draft', async detail => {
  const { getLog } = await import('../src/main/logger.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Unsent draft refusal', conversationId });
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Synthetic prompt' });
  expect((await post('/input/claim', { id: row.id, owner: 'draft-document', conversationId, requiresAuthorization: true })).body.input).toMatchObject({ id: row.id });
  const error = 'ChatGPT already contains an unsent draft. Send or clear that draft in this browser before trying again.';
  expect((await post('/input/fail', { id: row.id, owner: 'draft-document', error, detail })).body.ok).toBe(true);
  expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'failed', error });
  const lines = getLog().filter(entry => entry.message.includes(row.id) && entry.message.includes('could not send'));
  expect(lines).toHaveLength(1);
  expect(lines[0]!.message).toContain(`(${detail})`);
  expect(lines[0]!.message).not.toContain('Synthetic prompt');
});

// 2.1.47 round: the extension held its self-update for hours behind a message that only waited in the queue.
it('lists a queued message as open but not as being sent until a browser claims it', async () => {
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Queued, not sending', conversationId });
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Waits its turn' });
  const status = async () => (await post('/status', { openConversations: [] })).body;
  expect((await status()).inputOpeningIds).toContain(row.id);
  expect((await status()).inputSendingIds).not.toContain(row.id);
  expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input).toMatchObject({ id: row.id });
  expect((await status()).inputSendingIds).toContain(row.id);
  await input.cancelInput(row.id);
  expect((await status()).inputSendingIds).not.toContain(row.id);
  expect((await status()).inputOpeningIds).not.toContain(row.id);
});

// CodeRabbit on #1901: the extension's update decision and its delivery ran side by side, so a claim
// could start while the folder was being replaced. The app, which holds every claim, closes that gap.
it('says when the extension updates past answering pages after its long wait (2026-10-31)', async () => {
  const prepare = vi.fn(() => ({ build: 'bbbbbbbbbbbb', ready: true }));
  extensionPath.prepare = prepare;
  const logged = vi.spyOn(logger, 'logInfo');
  // An hour back, so the 20 s pause a ready update starts has ended for the tests after this one.
  const back = Date.now() - 60 * 60_000; const clock = vi.spyOn(Date, 'now').mockImplementation(() => back);
  try {
    expect((await post('/extension/update', { pastBusyChatsMs: 31 * 60_000 })).body).toMatchObject({ ready: true, build: 'bbbbbbbbbbbb' });
    expect(logged.mock.calls.map(([line]) => String(line)).filter(line => line.includes('updates although a ChatGPT tab is still answering'))).toEqual([
      'bridge: the extension updates although a ChatGPT tab is still answering: it waited 31 minutes for every page to be idle, and no tool call runs and nothing is being sent now'
    ]);
    // An ordinary update says nothing of the kind; a malformed value is ignored.
    logged.mockClear();
    await post('/extension/update', {});
    await post('/extension/update', { pastBusyChatsMs: 'long' });
    expect(logged.mock.calls.some(([line]) => String(line).includes('still answering'))).toBe(false);
    // Said only when the update really goes ahead (CodeRabbit on #1961).
    extensionPath.prepare = () => ({ build: 'bbbbbbbbbbbb', ready: false });
    await post('/extension/update', { pastBusyChatsMs: 31 * 60_000 });
    expect(logged.mock.calls.some(([line]) => String(line).includes('still answering'))).toBe(false);
    // A tool call that started after the extension's last status holds it at the last moment.
    extensionPath.prepare = prepare;
    const callContext = await import('../src/main/mcp/call-context.js');
    let finish!: () => void;
    const call = callContext.trackInFlight({ tool: 'exec_command', caller: { transportKey: null, requestId: null, conversationId: null },
      evidence: callContext.emptyEvidence() } as never, () => new Promise<void>(resolve => { finish = resolve; }));
    expect((await post('/extension/update', { pastBusyChatsMs: 31 * 60_000 })).body).toEqual({ ready: false, hold: 'app-busy' });
    // Said once, not on every pass the extension asks again (CodeRabbit on #1961).
    await post('/extension/update', { pastBusyChatsMs: 31 * 60_000 });
    expect(logged.mock.calls.filter(([line]) => String(line).includes('the extension update waits: a tool call is running in this app'))).toHaveLength(1);
    finish(); await call;
  } finally { clock.mockRestore(); logged.mockRestore(); extensionPath.prepare = () => null; }
});

it('refuses the extension update while a message is being sent, and new claims while the extension reloads', async () => {
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const prepare = vi.fn(() => ({ build: 'bbbbbbbbbbbb', ready: true }));
  extensionPath.prepare = prepare;
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Update during a send', conversationId });
    const first = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Being sent' });
    expect((await post('/input/claim', { id: first.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input).toMatchObject({ id: first.id });
    // Claimed since the extension's last /status: the folder is not replaced under it.
    expect((await post('/extension/update', {})).body).toMatchObject({ ready: false, hold: 'sending' });
    expect(prepare).not.toHaveBeenCalled();
    await input.cancelInput(first.id);
    expect((await post('/extension/update', {})).body).toMatchObject({ ready: true, build: 'bbbbbbbbbbbb' });
    // The extension reloads now: it takes no new message until it is back.
    const second = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'After the update' });
    const logged = vi.spyOn(logger, 'logInfo');
    expect((await post('/input/claim', { id: second.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input).toBeNull();
    expect((await post('/input/claim', { id: second.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input).toBeNull();
    // Says once why the message waits, not on every poll.
    expect(logged.mock.calls.filter(([line]) => String(line).includes('extension is reloading'))).toHaveLength(1);
    logged.mockRestore();
    now += 30_000;
    expect((await post('/input/claim', { id: second.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input).toMatchObject({ id: second.id });
    await input.cancelInput(second.id);
  } finally { clock.mockRestore(); extensionPath.prepare = () => null; }
});

// CodeRabbit on #1901: a claim could pass the reload check, wait for the send check, and take the
// message after the update was allowed. Claims in progress hold the update; the claim checks again.
it('holds the extension update while a claim waits for the send check, and lets that claim finish', async () => {
  const http = await import('node:http');
  let release: () => void = () => undefined;
  const answered = new Promise<void>(resolve => { release = resolve; });
  let asked: () => void = () => undefined;
  const reached = new Promise<void>(resolve => { asked = resolve; });
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { asked(); void answered.then(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ allow: true })); }); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const prepare = vi.fn(() => ({ build: 'bbbbbbbbbbbb', ready: true }));
  extensionPath.prepare = prepare;
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false },
      ui: { ...defaultConfig().ui, sendCheckUrl: `http://127.0.0.1:${port}/check` } });
    const { conversationId, row } = await silentTurnContinue('Claim waits for the send check', ms => now += ms);
    const claiming = post('/input/claim', { id: row.id, owner: 'a-document', conversationId, requiresAuthorization: true });
    // The send check has the claim waiting: the row still reads queued, but the update must not go ahead.
    await reached;
    expect((await post('/extension/update', {})).body).toMatchObject({ ready: false, hold: 'sending' });
    expect(prepare).not.toHaveBeenCalled();
    release();
    expect((await claiming).body.input).toMatchObject({ id: row.id });
  } finally {
    release();
    clock.mockRestore(); extensionPath.prepare = () => null;
    await new Promise(resolve => server.close(resolve));
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
  }
});

it('counts only messages a browser is sending, not one handed to a tool caller (CodeRabbit on #1901)', async () => {
  const { inBrowserDelivery } = await import('../src/main/session/input.js');
  expect((['queued', 'browser', 'decision', 'tool', 'sent', 'failed', 'cancelled'] as const)
    .filter(state => inBrowserDelivery({ state } as never))).toEqual(['browser', 'decision']);
});

it('says why a page withdrew a Continue and ends it after three minutes of withdrawals (#820)', async () => {
  // Measured in #820: a page released the same automatic Continue about once a second for many
  // minutes, its text left in the composer, and the log never said why after the first time.
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const bridge = await import('../src/main/bridge.js');
    const { getLog } = await import('../src/main/logger.js');
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
    const conversationId = randomUUID(), turnId = randomUUID(), questionId = randomUUID();
    const session = await createSession({ title: 'Withdrawn recovery claim', conversationId });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-5.6-sol', time: now },
      { kind: 'user_message', messageId: questionId, text: 'Finish the task', time: now },
      { kind: 'turn_start', turnId, time: now }
    ] });
    await attributedMcp(conversationId);
    now += 120_000;
    await bridge.sweepStaleSwarm(now);
    const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs
      .find((item: any) => item.conversationId === conversationId);
    expect((await post('/repairs/claim', { token: repair.token })).body.allowed).toBe(true);
    await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
    const row = (await input.listInputs()).find(item => item.sessionId === session.id && item.recovery)!;
    const withdrawn = 'After-turn pickup was withdrawn before Send.';

    // Through the bridge route, as the extension reports it: the reason travels with the release.
    expect(await input.claimBrowserInput(row.id, 'a-document', conversationId, true)).not.toBeNull();
    expect((await post('/input/fail', { id: row.id, owner: 'a-document', conversationId, error: withdrawn, detail: 'send-not-ready' })).body.ok).toBe(true);
    expect(getLog().filter(entry => entry.message.includes('could not send this recovery message')).at(-1)?.message)
      .toContain('(send-not-ready)');
    // The page's most telling reasons name what moved the turn; they keep their words (#1787).
    expect(await input.claimBrowserInput(row.id, 'a-document', conversationId, true)).not.toBeNull();
    expect((await post('/input/fail', { id: row.id, owner: 'a-document', conversationId, error: withdrawn, detail: 'turn-progressed by app-tool_call' })).body.ok).toBe(true);
    expect(getLog().filter(entry => entry.message.includes('could not send this recovery message')).at(-1)?.message)
      .toContain('(turn-progressed by app-tool_call)');
    const firstRelease = now;
    expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'queued',
      recovery: { withdrawnSince: firstRelease } });

    // Repeated withdrawals inside the window keep handing the ticket back, from the same start.
    for (let attempt = 0; attempt < 5; attempt++) {
      now += 30_000;
      expect(await input.claimBrowserInput(row.id, 'a-document', conversationId, true)).not.toBeNull();
      expect(await input.failBrowserInput(row.id, 'a-document', withdrawn, 'page-unreadable')).toBe(true);
      expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'queued',
        recovery: { withdrawnSince: firstRelease } });
    }
    // Past three minutes of nothing but withdrawals the Continue ends, and the log says why.
    now = firstRelease + input.RECOVERY_WITHDRAW_LIMIT_MS;
    expect(await input.claimBrowserInput(row.id, 'a-document', conversationId, true)).not.toBeNull();
    expect(await input.failBrowserInput(row.id, 'a-document', withdrawn, 'page-unreadable')).toBe(true);
    // The chat shows one translated sentence that says what to do; the code stays in the log (#1586).
    expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'failed',
      error: input.RECOVERY_WITHDRAWN_ERROR });
    expect(getLog().some(entry => entry.message.includes('automatic Continue ended') && entry.message.includes('page-unreadable'))).toBe(true);
    input.resetInputForTests();
    expect((await input.pendingBrowserInputs()).filter(item => item.id === row.id)).toEqual([]);
  } finally { clock.mockRestore(); }
});

/** Files the automatic Continue for a silent turn exactly as the app does, and returns its row. */
async function silentTurnContinue(title: string, advance: (ms: number) => number) {
  const bridge = await import('../src/main/bridge.js');
  const conversationId = randomUUID(), turnId = randomUUID(), questionId = randomUUID();
  const session = await createSession({ title, conversationId });
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model: 'gpt-5.6-sol', time: Date.now() },
    { kind: 'user_message', messageId: questionId, text: 'Finish the task', time: Date.now() },
    { kind: 'turn_start', turnId, time: Date.now() }
  ] });
  await attributedMcp(conversationId);
  await bridge.sweepStaleSwarm(advance(120_000));
  const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs
    .find((item: any) => item.conversationId === conversationId);
  expect((await post('/repairs/claim', { token: repair.token })).body.allowed).toBe(true);
  await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
  const row = (await input.listInputs()).find(item => item.sessionId === session.id && item.recovery)!;
  expect(row).toMatchObject({ state: 'queued' });
  return { conversationId, turnId, session, row };
}

it("files an automatic Continue in the person's own words when they set a Continue prompt", async () => {
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false },
      ui: { ...defaultConfig().ui, customContinue: 'Bitte weitermachen: finish the open steps.' } });
    const { row } = await silentTurnContinue('Own Continue words', ms => now += ms);
    expect(row.text.startsWith('Bitte weitermachen: finish the open steps. ')).toBe(true);
    // The notice to check existing work stays after the person's words.
    expect(row.text.slice('Bitte weitermachen: finish the open steps. '.length)).toMatch(/check|inspect|verify|look for/i);
  } finally { clock.mockRestore(); }
});

it('asks the send check before handing out an automatic Continue, holds it on a refusal and asks again 30 s later', async () => {
  // #1794: the local program is asked before every send the app makes by itself, never for a typed one.
  const http = await import('node:http');
  const asked: Array<Record<string, any>> = [];
  let allow = false;
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      asked.push(JSON.parse(raw));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(allow ? { allow: true } : { allow: false, reason: 'quiet hours' }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false },
      ui: { ...defaultConfig().ui, sendCheckUrl: `http://127.0.0.1:${port}/check` } });
    const { conversationId, session, row } = await silentTurnContinue('Send check holds a Continue', ms => now += ms);
    expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input).toBeNull();
    expect(asked).toEqual([{ version: 1, kind: 'continue', id: row.id, chat: { session: session.id, project: null, worker: null }, text: row.text, attempt: 1 }]);
    expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'queued',
      sendCheck: { attempt: 1, reason: 'quiet hours', answered: true, nextAt: now + 30_000 } });
    // Held: not offered to a page, and not taken for a page that failed to pick it up (no reload).
    expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(false);
    expect((await input.pendingQueuedPickups()).some(item => item.inputId === row.id)).toBe(false);
    // A page that still knows its id and claims it again inside the 30 s is not a second ask (CodeRabbit).
    now += 5_000;
    expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input).toBeNull();
    expect(asked).toHaveLength(1);
    now -= 5_000;
    // 30 s later it is offered again, and the program is asked again with the next attempt.
    now += 30_001; allow = true;
    expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(true);
    const claimed = (await post('/input/claim', { id: row.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input;
    expect(claimed).toMatchObject({ id: row.id });
    expect(asked.at(-1)).toMatchObject({ kind: 'continue', attempt: 2 });
    // A message the person typed is never asked about.
    const before = asked.length;
    const typed = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'typed by the person' });
    await post('/input/claim', { id: typed.id, owner: 'a-document', conversationId, requiresAuthorization: true });
    expect(asked).toHaveLength(before);
  } finally {
    clock.mockRestore();
    await new Promise(resolve => server.close(resolve));
  }
});

it('lets a message the person types go while an automatic send before it is held by the send check (CodeRabbit)', async () => {
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    // Nothing listens there: no answer holds the automatic Continue.
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false },
      ui: { ...defaultConfig().ui, sendCheckUrl: 'http://127.0.0.1:9/check' } });
    const { conversationId, session, row } = await silentTurnContinue('Held Continue, typed message', ms => now += ms);
    expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input).toBeNull();
    const typed = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'typed by the person' });
    now += 1;
    expect((await post('/input/claim', { id: typed.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input)
      .toMatchObject({ id: typed.id });
  } finally { clock.mockRestore(); }
});

it('asks the send check before a scheduled run goes, and holds it on a refusal (#1826 with #1794)', async () => {
  // A scheduled run is sent by the app at a set time, not by the person at that moment.
  const http = await import('node:http');
  const asked: Array<Record<string, any>> = [];
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      asked.push(JSON.parse(raw));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ allow: false, reason: 'quiet hours' }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false },
      ui: { ...defaultConfig().ui, sendCheckUrl: `http://127.0.0.1:${port}/check` } });
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Scheduled run held', conversationId });
    const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Check the issues',
      scheduled: { scheduleId: randomUUID(), dueAt: Date.now(), late: false } });
    expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input).toBeNull();
    expect(asked).toEqual([{ version: 1, kind: 'scheduled', id: row.id, chat: { session: session.id, project: null, worker: null }, text: 'Check the issues', attempt: 1 }]);
    expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'queued', sendCheck: { attempt: 1, reason: 'quiet hours' } });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

it('releases a held automatic send at once when the send check address is cleared', async () => {
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    // Nothing listens there: no answer holds the send.
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false },
      ui: { ...defaultConfig().ui, sendCheckUrl: 'http://127.0.0.1:9/check' } });
    const { conversationId, row } = await silentTurnContinue('Send check cleared', ms => now += ms);
    expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input).toBeNull();
    expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ sendCheck: { attempt: 1, answered: false, reason: '' } });
    expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(false);
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
    expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(true);
    expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId, requiresAuthorization: true })).body.input).toMatchObject({ id: row.id });
  } finally { clock.mockRestore(); }
});

// 2026-11-02, the maintainer's Mac: an automatic Continue for a chat whose page shows another last question
// stayed queued for eleven hours, refused on every offer (and each offer re-read a 16 MB history). After half
// an hour of uninterrupted refusals for that reason it is retired with the reason on the message; a break in
// the refusals starts the count over, and no other reason retires it.
it('retires an automatic Continue that pages refuse for half an hour because the question changed', async () => {
  // The same rule on a scale of seconds (5 s gap, 30 s run), so this test's clock stays close to the others'.
  const { setQuestionChangedTimingForTests } = await import('../src/main/bridge.js');
  setQuestionChangedTimingForTests(5_000, 30_000);
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
    const { conversationId, row } = await silentTurnContinue('Question changed under the Continue', ms => now += ms);
    const state = async () => (await input.listInputs()).find(item => item.id === row.id);
    const hold = (reason = 'recovery-question-changed') => post('/page-note', { note: 'input-held', reason, inputId: row.id, conversationId });
    // Another reason never retires it.
    for (let step = 0; step < 40; step++) { await hold('still-answering'); now += 1_000; }
    expect((await state())?.state).toBe('queued');
    // Twenty seconds of refusals, a seven-second break, then twenty-nine more: still queued.
    for (let step = 0; step < 20; step++) { await hold(); now += 1_000; }
    now += 7_000;
    for (let step = 0; step < 29; step++) { await hold(); now += 1_000; }
    expect((await state())?.state).toBe('queued');
    // Another reason in between starts the run over: thirty more seconds with one other hold in them is not a run.
    now += 7_000;
    for (let step = 0; step < 15; step++) { await hold(); now += 1_000; }
    await hold('still-answering'); now += 1_000;
    for (let step = 0; step < 16; step++) { await hold(); now += 1_000; }
    expect((await state())?.state).toBe('queued');
    // A full run without a break: retired, with the reason on the message.
    for (let step = 0; step < 15; step++) { await hold(); now += 1_000; }
    expect(await state()).toMatchObject({ state: 'cancelled', error: expect.stringContaining('no longer the one it answers') });
  } finally { clock.mockRestore(); setQuestionChangedTimingForTests(); }
});

// #2593: right after a reload a page cannot read any user message yet and holds with 'recovery-question-unreadable'.
// That is no sign the chat shows the same question again, but it also is not a different question: it must not
// wipe a run of 'question changed' refusals, and it must not count as one either.
it('keeps a question-changed run through an unreadable-question hold, and does not count that hold as a refusal (#2593)', async () => {
  const { setQuestionChangedTimingForTests } = await import('../src/main/bridge.js');
  setQuestionChangedTimingForTests(5_000, 30_000);
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
    const { conversationId, row } = await silentTurnContinue('Unreadable question under the Continue', ms => now += ms);
    const state = async () => (await input.listInputs()).find(item => item.id === row.id);
    const hold = (reason = 'recovery-question-changed') => post('/page-note', { note: 'input-held', reason, inputId: row.id, conversationId });
    // Twenty seconds of refusals, one unreadable hold (a reload), then eleven more seconds: thirty-one seconds in all.
    for (let step = 0; step < 20; step++) { await hold(); now += 1_000; }
    await hold('recovery-question-unreadable'); now += 1_000;
    expect((await state())?.state).toBe('queued');
    for (let step = 0; step < 11; step++) { await hold(); now += 1_000; }
    expect(await state()).toMatchObject({ state: 'cancelled', error: expect.stringContaining('no longer the one it answers') });
  } finally { clock.mockRestore(); setQuestionChangedTimingForTests(); }
});
it('still starts a new question-changed run after a gap that unreadable-question holds filled (#2593)', async () => {
  const { setQuestionChangedTimingForTests } = await import('../src/main/bridge.js');
  setQuestionChangedTimingForTests(5_000, 30_000);
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
    const { conversationId, row } = await silentTurnContinue('Unreadable gap under the Continue', ms => now += ms);
    const state = async () => (await input.listInputs()).find(item => item.id === row.id);
    const hold = (reason = 'recovery-question-changed') => post('/page-note', { note: 'input-held', reason, inputId: row.id, conversationId });
    for (let step = 0; step < 20; step++) { await hold(); now += 1_000; }
    // Seven seconds in which the page only said "unreadable": the refusals are not uninterrupted, the run is over.
    for (let step = 0; step < 7; step++) { await hold('recovery-question-unreadable'); now += 1_000; }
    for (let step = 0; step < 29; step++) { await hold(); now += 1_000; }
    expect((await state())?.state).toBe('queued');
  } finally { clock.mockRestore(); setQuestionChangedTimingForTests(); }
});

it('ends a Continue the page refuses before claiming because its answer is finished', async () => {
  // Measured 2026-10-02: a Continue filed for a turn whose final the app had missed was refused by
  // every page before claiming, because ChatGPT showed that final. Nothing was reported, so the
  // app reloaded the chat every fifteen minutes for six hours.
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
    const { conversationId, turnId, session, row } = await silentTurnContinue('Finished before Continue', ms => now += ms);

    // Only for its own chat.
    expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId: randomUUID(), recoveryVeto: 'page-final' })).body.ok).toBe(false);
    expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId, recoveryVeto: 'page-final' })).body.ok).toBe(true);
    expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'cancelled',
      error: 'Automatic Continue was not needed: the page shows a finished answer.', recovery: { ended: 'page-final' } });

    // Nothing changed since: the same turn does not get the same Continue back.
    expect(await input.fileRecoveryInput(session.id, conversationId, turnId, false, () => true)).toBe(false);
    // New work is a new situation, and may earn a restart again.
    await attributedMcp(conversationId);
    expect(await input.fileRecoveryInput(session.id, conversationId, turnId, false, () => true)).toBe(true);

    // And only for an automatic Continue: a typed message is never ended by a page's verdict.
    const typed = await input.enqueueInput({ ...message(session.id, 'off'), text: 'typed while waiting', mode: 'after-turn' });
    expect((await post('/input/claim', { id: typed.id, owner: 'a-document', conversationId, recoveryVeto: 'page-final' })).body.ok).toBe(false);
    expect((await input.listInputs()).find(item => item.id === typed.id)?.state).toBe('queued');
  } finally { clock.mockRestore(); }
});

// The replacement document may initially be unable to read the question or prove
// that its answer is unfinished. Only a real final can file a Goal decision.
// The native veto and the final journal may reach the bridge in either order.
it.each(['veto-first', 'final-first', 'new-work'] as const)(
  'hands an unreadable silence recovery back to its exact owner (%s)', async order => {
    const bridge = await import('../src/main/bridge.js');
    // This file shares one bridge listener and global recovery maps across hundreds of cases.
    // Isolate this long-clock scenario so its 32-minute sweeps cannot age earlier cases' grants.
    // Reset also clears browser presence, so pair again before making authenticated requests.
    bridge.resetBridgeForTests();
    const paired = await post('/pair', {});
    expect(paired.status).toBe(200);
    bearer = paired.body.token;
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, autoContinue: true },
        goal: { ...defaultConfig().goal, enabled: false, backend: 'templates' } });
      const { conversationId, turnId, session, row } = await silentTurnContinue(
        'Unreadable recovery handoff', ms => now += ms);
      await goal.setGoalObjectiveNow(conversationId, 'Finish the task');
      await goal.setGoalSwitchNow(conversationId, 'goal', true);
      const state = async () => (await input.listInputs()).find(entry => entry.id === row.id);
      const pending = () => goal.goalPendingReplyFor(conversationId);
      const activity = async () => {
        const response = await fetch(`http://127.0.0.1:${bridgePort()}/activity?conversationId=${conversationId}`, {
          headers: { authorization: `Bearer ${bearer}`, 'x-extension-version': APP_VERSION, 'x-extension-protocol': String(BRIDGE_PROTOCOL) }
        });
        expect(response.status).toBe(200);
        return await response.json() as any;
      };
      const hold = (reason: string) => post('/page-note', { note: 'input-held', reason, inputId: row.id, conversationId });
      const veto = () => post('/input/claim', { id: row.id, owner: 'replacement-page', conversationId, recoveryVeto: 'page-final' });
      const final = () => post('/events', { conversationId, events: [
        { kind: 'assistant_message', time: ++now, messageId: 'combined-final', turnId,
          text: 'One part done.\n[[COS_GOAL:CONTINUE]]', state: 'final', final: true, goalEligible: true, activeNow: true },
        { kind: 'turn_end', time: ++now, turnId, outcome: 'completed' }
      ] });
      expect(pending()).toBeNull();
      expect(await state()).toMatchObject({ state: 'queued', owner: null, silenceBoundary: { turnId } });
      expect(await input.inputBeforeGoal(session.id, turnId)).toBe('queued');
      now += 4_000;
      expect((await hold('recovery-question-unreadable')).body.ok).toBe(true);
      now += 5_000;
      expect((await hold('recovery-not-ready')).body.ok).toBe(true);
      expect(await state()).toMatchObject({ state: 'queued', owner: null });
      expect((await state())?.sendAuthorizedAt).toBeUndefined();
      expect(pending()).toBeNull();

      if (order === 'new-work') {
        // The release trace ended here, not with a native final or a Goal decision.
        now += 3_000;
        await attributedMcp(conversationId);
        await vi.waitFor(async () => expect(await state()).toMatchObject({ state: 'cancelled' }), { timeout: 10_000 });
        expect((await state())?.sendAuthorizedAt).toBeUndefined();
        expect(pending()).toBeNull();
        expect(await input.inputBeforeGoal(session.id, turnId)).toBeNull();
        await bridge.sweepStaleSwarm(now);
        expect((await input.listInputs()).filter(entry => entry.sessionId === session.id && entry.recovery)).toHaveLength(1);
        return;
      }

      if (order === 'veto-first') {
        expect((await veto()).body.ok).toBe(true);
        expect(await state()).toMatchObject({ state: 'cancelled', recovery: { ended: 'page-final' } });
        expect(pending()).toBeNull();
        expect((await final()).status).toBe(200);
      } else {
        expect((await final()).status).toBe(200);
        // The recorder's complete final retires the same unsent ticket on load.
        expect((await veto()).body.ok).toBe(false);
        expect(await state()).toMatchObject({ state: 'cancelled' });
      }
      expect((await state())?.sendAuthorizedAt).toBeUndefined();
      expect(await input.inputBeforeGoal(session.id, turnId)).toBeNull();
      const accepted = pending();
      expect(accepted).toMatchObject({ replyId: 'combined-final' });
      expect((await activity()).goal).toMatchObject({ pending: { replyId: accepted!.replyId }, queuePending: false });
      expect((await bridge.sessionControlsFor(session.id)).recovery ?? []).not.toContainEqual(expect.objectContaining({ kind: 'silence' }));

      // The final has its own durable Goal pickup, not another silence Continue.
      for (const [index, gap] of [2, 5, 10, 15].entries()) {
        now += gap * 60_000 + 1;
        await bridge.sweepStaleSwarm(now);
        const repairs = (await post('/status', { openConversations: [conversationId] })).body.repairs
          .filter((repair: any) => repair.conversationId === conversationId);
        expect(repairs).toHaveLength(1);
        const repair = repairs[0];
        expect(repair.reason).toBe('goal');
        if (repair.requiresClaim) expect((await post('/repairs/claim', { conversationId, token: repair.token })).body.allowed).toBe(true);
        await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
        expect(pending()).toMatchObject({ replyId: accepted!.replyId, acceptedAt: accepted!.acceptedAt, pickupAttempts: index + 1 });
        expect((await input.listInputs()).filter(entry => entry.sessionId === session.id && entry.recovery)).toHaveLength(1);
      }
      expect(pending()?.pickupStoppedAt).toBeDefined();
      expect((await post('/goal/draft', { conversationId, turnId: accepted!.turnId, clientId: 'replacement-page', terminalRequired: true })).status).toBe(200);
      await vi.waitFor(() => expect(goal.goalViewFor(conversationId, 'replacement-page')?.stage).toBe('ready'), { timeout: 10_000 });
      await bridge.setSessionAutomation(session.id, 'off');
    } finally {
      clock.mockRestore();
      bridge.resetBridgeForTests();
    }
  });

it.each([
  { model: 'gpt-5.6-sol', alias: false }, { model: 'gpt-5.6-sol', alias: true },
  { model: 'gpt-6-pro', alias: false }, { model: 'gpt-6-pro', alias: true }
])('retires Goal only when queued input commits its exact source ($model, restored alias: $alias)', async ({ model, alias }) => {
  const store = await import('../src/main/session/store.js');
  const durable = await import('../src/main/durable.js');
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Queue before Goal commitment', conversationId });
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, backend: 'templates' } });
    await goal.setGoalObjectiveNow(conversationId, 'Complete the current requested work');
    await goal.setGoalSwitchNow(conversationId, 'goal', true);
    const row = await input.enqueueInput({ ...message(session.id, 'off'), automation: undefined, mode: 'after-turn' });
    now += 10;
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model, time: now },
      { kind: 'turn_start', turnId: 'queue-source', time: now },
      { kind: 'assistant_message', turnId: 'queue-source', messageId: 'queue-source-answer', text: 'Current result', state: 'final', final: true, time: now + 1 },
      { kind: 'turn_end', turnId: 'queue-source', outcome: 'completed', time: now + 2 }
    ] });
    now += 3;
    const [answer] = await store.readRecentEvents(session.id, 1, { kinds: ['assistant_message'] });
    expect(answer?.kind).toBe('assistant_message');
    const source = alias && answer?.kind === 'assistant_message' ? `reply:${answer.messageId}` : 'queue-source';
    const obligation = { conversationId, sessionId: session.id, replyId: 'queue-source-obligation', turnId: source, eventSeq: answer!.seq, blocked: false };
    await goal.acceptGoalReplyNow(obligation);
    expect(goal.goalPendingReplyFor(conversationId)?.replyId).toBe(obligation.replyId);
    const activity = async () => {
      const response = await fetch(`http://127.0.0.1:${bridgePort()}/activity?conversationId=${conversationId}`, {
        headers: { authorization: `Bearer ${bearer}`, 'x-extension-version': APP_VERSION, 'x-extension-protocol': String(BRIDGE_PROTOCOL) }
      });
      expect(response.status).toBe(200);
      return await response.json() as any;
    };
    expect(await input.claimBrowserInput(row.id, 'queue-page', conversationId, true)).not.toBeNull();
    expect((await activity()).goal.queuePending).toBe(true);
    expect(goal.goalPendingReplyFor(conversationId)?.replyId).toBe(obligation.replyId);
    expect(await input.failBrowserInput(row.id, 'queue-page', 'After-turn pickup was withdrawn before Send.')).toBe(true);
    expect(goal.goalPendingReplyFor(conversationId)?.replyId).toBe(obligation.replyId);
    expect((await input.listInputs()).find(entry => entry.id === row.id)?.state).toBe('queued');

    expect(await input.claimBrowserInput(row.id, 'queue-page-retry', conversationId, true)).not.toBeNull();
    expect(await input.authorizeBrowserInput(row.id, 'queue-page-retry', conversationId)).toBe(true);
    expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    expect(await input.acknowledgeBrowserInput(row.id, 'queue-page-retry', conversationId, 'queued-user-message')).toBe(true);
    await flushDurable();
    const saved = await durable.readDurable<Parameters<typeof goal.restoreGoalReplies>[0]>(goal.GOAL_REPLIES_STATE);
    const switches = goal.snapshotGoalSwitches(), objectives = goal.snapshotGoalObjectives();
    await writeDurableNow('session-input', []); // Simulate receipt retention pruning after other sessions advance.
    input.resetInputForTests(); goal.resetGoalStateForTests(); goal.restoreGoalSwitches(switches); goal.restoreGoalObjectives(objectives); goal.restoreGoalReplies(saved);
    await goal.acceptGoalReplyNow(obligation); // Replayed old final cannot recreate the handled obligation.
    expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    expect(await input.inputBeforeGoal(session.id, 'queue-source')).toBeNull();
    await goal.acceptGoalReplyNow({ ...obligation, replyId: 'new-source-obligation', turnId: 'new-source', eventSeq: answer!.seq + 100 });
    expect(goal.goalPendingReplyFor(conversationId)?.turnId).toBe('new-source');
  } finally { clock.mockRestore(); }
});

it.each(['valid', 'invalid', 'explicit pending', 'fresh', 'existing', 'no evidence', 'skipped versions'])('reuses only eligible fresh-chat selection evidence (%s)', async kind => {
  const catalog = await import('../src/main/chat-models.js');
    const models = [{ id: 'gpt-example', label: 'GPT Example', efforts: ['high'] }];
  const updated = [...models, { id: 'new-model', label: 'New model', efforts: ['medium'] }];
  const observedAt = Date.now() - (kind === 'fresh' ? 1000 : 3600_001);
  catalog.resetChatModelsForTests();
  try {
    await writeDurableNow('chat-models', { observedAt, models });
    await catalog.restoreChatModels();
    // Even an available signed-in page must not start a separate discovery.
    expect((await post('/status', { openConversations: [], chatGptSignedIn: true, modelCatalogPageAvailable: true })).body.modelCatalogRequest).toBeNull();
    const conversationId = kind === 'existing' ? randomUUID() : null;
    const session = conversationId ? await createSession({ title: 'Existing chat', conversationId }) : null;
    const row = await input.enqueueInput({ ...message(session?.id ?? null, 'off'), mode: 'auto', model: 'gpt-example', reasoningEffort: 'high' });
    const claim = { id: row.id, owner: 'selection-page', conversationId, requiresAuthorization: true };
    const claimed = (await post('/input/claim', claim)).body;
    expect(claimed.input).toBeTruthy();
    expect(claimed.collectSelectionCatalog).toBe(kind === 'fresh' || kind === 'existing' ? undefined : true);
    if (kind === 'explicit pending') catalog.requestChatModels(true);
    const evidence = kind === 'invalid' ? [...models, ...models] : updated;
    const authorize = { ...claim, authorize: true, ...(kind === 'skipped versions' ? { selectionCatalogStatus: 'incomplete' } : kind === 'no evidence' ? {} : { selectionCatalog: evidence }) };
    expect((await post('/input/claim', { ...authorize, owner: 'wrong-page' })).body.ok).toBe(false);
    expect(catalog.getChatModels().models).toEqual(models);
    expect((await post('/input/claim', authorize)).body.ok).toBe(true);
    expect(catalog.getChatModels().models).toEqual(kind === 'valid' ? updated : models);
    if (kind === 'skipped versions') {
      expect(catalog.getChatModels().observedAt).toBe(observedAt);
      expect(catalog.pendingChatModelRequest()).toBeNull();
      await flushDurable(); catalog.resetChatModelsForTests(); await catalog.restoreChatModels();
      expect(catalog.getChatModels()).toMatchObject({ state: 'ready', models, observedAt });
    }
    expect((await post('/input/claim', authorize)).body.ok).toBe(false);
    if (kind === 'valid') {
      expect(catalog.pendingChatModelRequest()).toBeNull();
      expect(pushed).toHaveBeenCalledWith('chatModels:changed', expect.objectContaining({ state: 'ready', models: updated }));
      await flushDurable(); catalog.resetChatModelsForTests(); await catalog.restoreChatModels();
      expect(catalog.getChatModels().models).toEqual(updated);
    }
  } finally {
    catalog.resetChatModelsForTests(); await writeDurableNow('chat-models', null);
  }
});

it('keeps a failed explicit Refresh across restart without changing the legacy catalog record', async () => {
  const catalog = await import('../src/main/chat-models.js');
  const durable = await import('../src/main/durable.js');
  const models = [{ id: 'gpt-example', label: 'Example', efforts: ['medium'] }];
  const observedAt = Date.now() - 10_000;
  catalog.resetChatModelsForTests();
  try {
    await writeDurableNow('chat-model-refresh', null);
    await writeDurableNow('chat-models', { observedAt, models });
    await catalog.restoreChatModels();
    expect(catalog.wantsSelectionCatalog()).toBe(false);
    catalog.requestChatModels(true);
    const nonce = catalog.pendingChatModelRequest()!.nonce;
    expect((await post('/models', { nonce, models: null, error: 'picker_unavailable' }, chosenCatalogBrowser)).status).toBe(200);
    expect(await durable.readDurable('chat-models')).toEqual({ observedAt, models });
    // An accepted failure must reach a separate durable receipt before HTTP ACK.
    expect(await durable.readDurable('chat-model-refresh')).toMatchObject({ observedAt, failed: true });
    catalog.resetChatModelsForTests();
    await catalog.restoreChatModels();
    expect(catalog.getChatModels()).toMatchObject({ state: 'ready', observedAt, models, error: expect.any(String) });
    expect(catalog.wantsSelectionCatalog()).toBe(true);
    catalog.requestChatModels(true);
    expect((await post('/models', { nonce: catalog.pendingChatModelRequest()!.nonce, models }, chosenCatalogBrowser)).status).toBe(200);
    await flushDurable();
    catalog.resetChatModelsForTests();
    await catalog.restoreChatModels();
    expect(catalog.getChatModels()).toMatchObject({ state: 'ready', models });
    expect(catalog.getChatModels().error).toBeUndefined();
  } finally {
    catalog.resetChatModelsForTests();
    await writeDurableNow('chat-model-refresh', null);
    await writeDurableNow('chat-models', null);
  }
});

it('offers native catalog collection on only the first eligible Send after failed Refresh', async () => {
  const catalog = await import('../src/main/chat-models.js');
  catalog.resetChatModelsForTests();
  try {
    await writeDurableNow('chat-models', { observedAt: Date.now() - 1_000,
      models: [{ id: 'gpt-example', label: 'Example', efforts: ['medium'] }] });
    await catalog.restoreChatModels();
    catalog.requestChatModels(false);
    const failed = await post('/models', { nonce: catalog.pendingChatModelRequest()!.nonce,
      models: null, error: 'picker_unavailable' }, chosenCatalogBrowser);
    expect(failed.status).toBe(200);
    for (let i = 0; i < 3; i++) {
      const row = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto',
        model: 'gpt-example', reasoningEffort: 'high' });
      const claim = { id: row.id, owner: `catalog-retry-${i}`, conversationId: null, requiresAuthorization: true };
      const response = (await post('/input/claim', claim, chosenCatalogBrowser)).body;
      expect(response.input?.id).toBe(row.id);
      expect(response.collectSelectionCatalog).toBe(i === 0 ? true : undefined);
      expect((await post('/input/claim', { ...claim, authorize: true }, chosenCatalogBrowser)).body.ok).toBe(true);
    }
    expect(catalog.pendingChatModelRequest()).toBeNull();
  } finally {
    catalog.resetChatModelsForTests();
    await writeDurableNow('chat-model-refresh', null);
    await writeDurableNow('chat-models', null);
  }
});

it('refreshes account models after an owned picker failure without authorizing another tab', async () => {
  const catalog = await import('../src/main/chat-models.js');
  catalog.resetChatModelsForTests();
  const row = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto' });
  await post('/input/claim', { id: row.id, owner: 'picker-page', conversationId: null });
  const failure = { id: row.id, owner: 'foreign-page', error: 'Requested model or reasoning could not be confirmed' };
  expect((await post('/input/fail', failure)).body.ok).toBe(false);
  expect(catalog.pendingChatModelRequest()).toBeNull();
  expect((await post('/input/fail', { ...failure, owner: 'picker-page' })).body.ok).toBe(true);
  expect(catalog.pendingChatModelRequest()).toMatchObject({ allowOpen: false });
  expect(pushed).toHaveBeenCalledWith('chatModels:changed', expect.objectContaining({ state: 'pending' }));
  expect(pushed.mock.calls.some(([channel]) => channel === 'setup:toolApprovalNotice')).toBe(false);
  expect((await input.listInputs()).find(input => input.id === row.id)?.state).toBe('failed');
  catalog.resetChatModelsForTests();
});

it('exposes bounded image-storage accounting and rejects an unknown cleanup mode', async () => {
  const storage = await handlers.get('sessions:imageStorage')!(null, undefined);
  expect(storage).toMatchObject({ ok: true, data: { usedBytes: expect.any(Number), limitBytes: 2 * 1024 * 1024 * 1024 } });
  expect(await handlers.get('sessions:clearImageStorage')!(null, { mode: 'automatic' })).toMatchObject({ ok: false });
});

it('shows the approval reminder only after an authorized discovery handoff succeeds', async () => {
  const catalog = await import('../src/main/chat-models.js');
  const wake = vi.spyOn(browserStartup, 'wakeBrowserUrl').mockResolvedValue(undefined);
  const notices = () => pushed.mock.calls.filter(([channel]) => channel === 'setup:toolApprovalNotice');
  try {
    catalog.resetChatModelsForTests();
    await catalog.startChatModelDiscovery(false);
    await new Promise(resolve => setImmediate(resolve));
    expect(wake).not.toHaveBeenCalled();
    expect(notices()).toHaveLength(0);

    catalog.resetChatModelsForTests();
    wake.mockRejectedValueOnce(new Error('test handoff failed'));
    await catalog.startChatModelDiscovery(true);
    await vi.waitFor(() => expect(catalog.getChatModels().state).toBe('unavailable'));
    expect(notices()).toHaveLength(0);

    // A fresh install has no Core tunnel yet, so ChatGPT cannot call a tool and has nothing to approve.
    const config = getConfig();
    await saveConfig({ ...config, tunnel: { ...config.tunnel, tunnelId: '' } });
    catalog.resetChatModelsForTests();
    await catalog.startChatModelDiscovery(true);
    await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(2));
    await new Promise(resolve => setImmediate(resolve));
    expect(notices()).toHaveLength(0);

    await saveConfig({ ...config, tunnel: { ...config.tunnel, tunnelId: 'tunnel_test_core' } });
    catalog.resetChatModelsForTests();
    await catalog.startChatModelDiscovery(true);
    await vi.waitFor(() => expect(notices()).toHaveLength(1));
    expect(wake).toHaveBeenLastCalledWith(expect.stringContaining('https://chatgpt.com/?cos-model-catalog='), true, true);
    await saveConfig(config);
  } finally { wake.mockRestore(); catalog.resetChatModelsForTests(); }
});

it.each([false, true])('collects an exact recorded helper final across document loss (final before ACK: %s)', async finalBeforeAck => {
  const controller = new AbortController();
  const helper = randomUUID();
  await createSession({ title: 'Decision helper', conversationId: helper });
  const answer = input.requestBrowserDecision('Choose the next action', controller.signal, { conversationId: helper });
  void answer.catch(() => undefined);
  try {
    const [row] = await input.listInputs();
    expect((await post('/input/claim', { id: row!.id, owner: 'lost-document', conversationId: helper })).body.input.text).toBe('Choose the next action');
    const final = () => post('/events', { conversationId: helper, events: [
      { kind: 'user_message', messageId: 'decision-user', text: 'Choose the next action', time: Date.now() },
      { kind: 'assistant_message', messageId: 'decision-final', turnId: 'decision-turn', text: '{"next":"continue"}',
        state: 'final', final: true, goalEligible: true, time: Date.now() }
    ] });
    if (finalBeforeAck) expect((await final()).status).toBe(200);
    expect((await post('/input/ack', { id: row!.id, owner: 'lost-document', conversationId: helper, messageId: 'decision-user' })).body.ok).toBe(true);
    if (!finalBeforeAck) expect((await final()).status).toBe(200);
    expect((await input.listInputs()).find(entry => entry.id === row!.id)).toMatchObject({ state: 'sent', response: '{"next":"continue"}' });
    await expect(answer).resolves.toBe('{"next":"continue"}');
    expect(await input.pendingBrowserInputs()).toEqual([]);
  } finally { controller.abort(); await answer.catch(() => undefined); }
});

it('sends an immediate message into a running GPT-5.6 turn through the composer after its calls (#1231)', async () => {
  const conversationId = randomUUID(), turnId = randomUUID();
  const session = await createSession({ title: 'Message for the running turn', conversationId });
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model: 'gpt-5.6-sol', time: Date.now() },
    { kind: 'user_message', messageId: randomUUID(), text: 'Inspect the current task', time: Date.now() },
    { kind: 'turn_start', turnId, time: Date.now() }
  ] });
  await attributedMcp(conversationId);
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto' });
  expect(row).toMatchObject({ transportIntent: 'browser', directTurn: { id: turnId } });
  expect((await input.pendingBrowserInputs()).find(item => item.id === row.id)).toMatchObject({ directTurn: { id: turnId } });
  expect((await post('/input/claim', { id: row.id, owner: 'turn-page', conversationId, requiresAuthorization: true })).body.input)
    .toMatchObject({ id: row.id, directTurn: { id: turnId } });
});

it('hands a message for the running turn to the browser while one of its calls is still running (#1231)', async () => {
  const { trackInFlight, emptyEvidence } = await import('../src/main/mcp/call-context.js');
  const conversationId = randomUUID(), turnId = randomUUID();
  const session = await createSession({ title: 'Message during a running call', conversationId });
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model: 'gpt-5.6-sol', time: Date.now() },
    { kind: 'user_message', messageId: randomUUID(), text: 'Run the long command', time: Date.now() },
    { kind: 'turn_start', turnId, time: Date.now() }
  ] });
  await trackInFlight({ startedAt: Date.now(), transportKey: null, agent: null, outcome: null, evidence: emptyEvidence(),
    caller: { requestId: randomUUID(), transportKey: null, conversationId } }, async () => {
    const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', delivery: 'tool' });
    expect(row).toMatchObject({ transportIntent: 'browser', directTurn: { id: turnId } });
    const status = await post('/status', { openConversations: [conversationId] });
    expect(status.body.inputs).toEqual(expect.arrayContaining([expect.objectContaining({ id: row.id, directTurn: { id: turnId, startedAt: expect.any(Number) } })]));
    // The page's claim must succeed during the call too: VM 141, 2026-10-09, the claim was refused
    // until the call returned, so the message waited ~35 s and reached the turn only between calls.
    expect((await post('/input/claim', { id: row.id, owner: 'turn-page', conversationId, requiresAuthorization: true })).body.input)
      .toMatchObject({ id: row.id, directTurn: { id: turnId } });
  });
});

// Like Codex's Steer: a message queued for after the turn can be sent into the running turn instead.
it('sends a queued follow-up into the running turn when asked, as Send directly would', async () => {
  const conversationId = randomUUID(), turnId = randomUUID();
  const session = await createSession({ title: 'Queued follow-up sent now', conversationId });
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model: 'gpt-5.6-sol', time: Date.now() },
    { kind: 'user_message', messageId: randomUUID(), text: 'Inspect the current task', time: Date.now() },
    { kind: 'turn_start', turnId, time: Date.now() }
  ] });
  await attributedMcp(conversationId);
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' });
  expect(row.directTurn).toBeUndefined();
  expect((await post('/input/claim', { id: row.id, owner: 'turn-page', conversationId, requiresAuthorization: true })).body.input).toBeNull();

  expect(await input.sendQueuedInputNow(row.id)).toBe(true);
  expect((await input.listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'queued', mode: 'auto', transportIntent: 'browser', directTurn: { id: turnId } });
  expect((await post('/input/claim', { id: row.id, owner: 'turn-page', conversationId, requiresAuthorization: true })).body.input)
    .toMatchObject({ id: row.id, directTurn: { id: turnId } });
  // Already on its way: a second press changes nothing.
  expect(await input.sendQueuedInputNow(row.id)).toBe(false);
});

it('leaves a queued follow-up waiting when there is no running turn to send it into', async () => {
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Nothing running', conversationId });
  await post('/events', { conversationId, events: [{ kind: 'model_selection', model: 'gpt-5.6-sol', time: Date.now() }] });
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' });
  expect(await input.sendQueuedInputNow(row.id)).toBe(false);
  expect((await input.listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'queued', mode: 'after-turn' });
  expect((await input.listInputs()).find(entry => entry.id === row.id)?.directTurn).toBeUndefined();
});

it('still holds an ordinary queued message for a chat while one of its calls is running', async () => {
  const { trackInFlight, emptyEvidence } = await import('../src/main/mcp/call-context.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Queued message during a call', conversationId });
  await trackInFlight({ startedAt: Date.now(), transportKey: null, agent: null, outcome: null, evidence: emptyEvidence(),
    caller: { requestId: randomUUID(), transportKey: null, conversationId } }, async () => {
    const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto' });
    expect(row.directTurn).toBeUndefined();
    expect((await post('/input/claim', { id: row.id, owner: 'idle-page', conversationId, requiresAuthorization: true })).body.input).toBeNull();
  });
});

it('holds a message for an existing chat until a new tunnel-client has taken over its route (#1220)', async () => {
  const { noteTunnelClientConnected, resetRouteSettleForTests, ROUTE_SETTLE_MS } = await import('../src/main/tunnel/route-settle.js');
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Message right after a tunnel restart', conversationId });
    const existing = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto' });
    const fresh = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto' });
    noteTunnelClientConnected();
    const held = await post('/status', { openConversations: [conversationId] });
    expect(held.body.inputs.map((row: { id: string }) => row.id)).toEqual([fresh.id]);
    expect((await post('/input/claim', { id: existing.id, owner: 'chat-page', conversationId, requiresAuthorization: true })).body.input).toBeNull();
    now += ROUTE_SETTLE_MS;
    const released = await post('/status', { openConversations: [conversationId] });
    expect(released.body.inputs.map((row: { id: string }) => row.id)).toContain(existing.id);
    expect((await post('/input/claim', { id: existing.id, owner: 'chat-page', conversationId, requiresAuthorization: true })).body.input)
      .toMatchObject({ id: existing.id });
  } finally { clock.mockRestore(); resetRouteSettleForTests(); }
});

it('learns a longer hold when the first message for an existing chat after a restart still took the old route (#1788)', async () => {
  const { noteTunnelClientConnected, resetRouteSettleForTests, routeHoldMs, noteRouteRequestSighted, noteRouteRequestArrived } =
    await import('../src/main/tunnel/route-settle.js');
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'First message after a tunnel restart', conversationId });
    const existing = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto' });
    noteTunnelClientConnected();
    now += routeHoldMs();
    expect((await post('/input/claim', { id: existing.id, owner: 'chat-page', conversationId, requiresAuthorization: true })).body.input)
      .toMatchObject({ id: existing.id });
    now += 2_000;
    noteRouteRequestSighted('request-after-restart', conversationId);
    now += 124_000;
    noteRouteRequestArrived('request-after-restart');
    expect(routeHoldMs(), 'the claim of an existing chat started the measurement').toBeGreaterThan(35_000);
  } finally { clock.mockRestore(); resetRouteSettleForTests(); }
});

// A running GPT-5.6 turn takes an immediate message directly (above); these cover the boundary.
it.each([
  { mode: 'after-turn', earlyEnd: false }, { mode: 'finish', earlyEnd: false },
  { mode: 'auto', earlyEnd: true }, { mode: 'after-turn', earlyEnd: true }, { mode: 'finish', earlyEnd: true }
] as const)('delivers $mode queued during a delayed report of the current final (early end: $earlyEnd)', async ({ mode, earlyEnd }) => {
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID(), turnId = randomUUID();
    const session = await createSession({ title: 'Delayed final and follow-up', conversationId });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-5.6-sol', time: now },
      { kind: 'user_message', messageId: randomUUID(), text: 'Inspect the current task', time: now },
      { kind: 'turn_start', turnId, time: now }
    ] });
    await attributedMcp(conversationId);
    const completedAt = now + 1000;
    now += 2000;
    if (earlyEnd) {
      await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId, outcome: 'completed', time: completedAt }] });
      // A UI end without its final retains the same exact MCP-backed work grant.
      expect(await input.sessionInputPolicy(session.id)).toMatchObject({ canInject: true, injectionTurnId: turnId, settled: false });
    }
    // The browser has finished, but its journal has not reached the app yet.
    expect((await getSession(session.id))?.activeTurnId).toBe(earlyEnd ? null : turnId);
    const row = await input.enqueueInput({ ...message(session.id, 'off'), mode });
    const next = mode === 'auto' ? null : await input.enqueueInput({ ...message(session.id, 'off'), mode, text: 'A later checkpoint' });
    expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(false);
    const finalEvents = [
      { kind: 'assistant_message', turnId, messageId: randomUUID(), text: 'The task is complete.',
        state: 'final', final: true, activeNow: true, time: completedAt },
      { kind: 'turn_end', turnId, outcome: 'completed', time: completedAt }
    ];
    await post('/events', { conversationId, events: finalEvents });
    expect(await input.sessionInputPolicy(session.id)).toMatchObject({ browserAllowed: true, settled: true });
    input.resetInputForTests();
    expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(true);
    expect((await input.listInputs()).find(item => item.id === row.id)?.queuedTurn).toEqual({ conversationId, turnId });
    const { trackInFlight, emptyEvidence } = await import('../src/main/mcp/call-context.js');
    await trackInFlight({ startedAt: now, transportKey: null, agent: null, outcome: null, evidence: emptyEvidence(),
      caller: { requestId: randomUUID(), transportKey: null, conversationId } }, async () => {
      expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(false);
      expect(await input.claimBrowserInput(row.id, 'running-tool-document', conversationId, true)).toBeNull();
    });
    const claim = await input.claimBrowserInput(row.id, 'followup-document', conversationId, true);
    expect(claim?.id).toBe(row.id);
    expect(claim?.completedTurnId).toBe(turnId);
    expect(await input.authorizeBrowserInput(row.id, 'followup-document', conversationId)).toBe(true);
    expect(await input.authorizeBrowserInput(row.id, 'followup-document', conversationId)).toBe(false);
    expect(await input.acknowledgeBrowserInput(row.id, 'followup-document', conversationId, randomUUID())).toBe(true);
    await post('/events', { conversationId, events: finalEvents });
    input.resetInputForTests();
    expect((await input.pendingBrowserInputs()).some(item => item.id === row.id || item.id === next?.id)).toBe(false);
    if (next) expect((await input.listInputs()).find(item => item.id === next.id)?.state).toBe('queued');
  } finally { clock.mockRestore(); }
});

it.each(['after-turn', 'finish'] as const)('does not release %s queued after the answer was already recorded, including replay', async mode => {
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID(), turnId = randomUUID();
    const session = await createSession({ title: 'Already completed queue boundary', conversationId });
    const events = [
      { kind: 'model_selection', model: 'gpt-5.6-sol', time: now },
      { kind: 'user_message', messageId: randomUUID(), text: 'Original question', time: now },
      { kind: 'turn_start', turnId, time: now },
      { kind: 'assistant_message', turnId, messageId: randomUUID(), text: 'Already complete.', state: 'final', final: true, time: now },
      { kind: 'turn_end', turnId, outcome: 'completed', time: now }
    ];
    await post('/events', { conversationId, events });
    now += 2000;
    const row = await input.enqueueInput({ ...message(session.id, 'off'), mode });
    expect(row.queuedTurn).toBeUndefined();
    await post('/events', { conversationId, events });
    input.resetInputForTests();
    expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(false);
    expect(await input.claimBrowserInput(row.id, 'old-answer-document', conversationId, true)).toBeNull();
  } finally { clock.mockRestore(); }
});

it('does not pin an idle chat to tool transport because another call is unattributed', async () => {
  const { trackInFlight, emptyEvidence } = await import('../src/main/mcp/call-context.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Completed target', conversationId });
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model: 'gpt-5.6-sol', time: Date.now() },
    { kind: 'turn_start', turnId: 'completed-before-input', time: Date.now() },
    { kind: 'turn_end', turnId: 'completed-before-input', outcome: 'completed', time: Date.now() }
  ] });
  let row!: import('../src/main/session/input.js').InputEntry;
  await trackInFlight({ startedAt: Date.now(), transportKey: null, agent: null, outcome: null, evidence: emptyEvidence(),
    caller: { requestId: null, transportKey: null, conversationId: null } }, async () => {
    row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto' });
    expect(row.transportIntent).toBeUndefined();
    expect((await input.sessionInputPolicy(session.id)).canInject).toBe(false);
    expect(await input.claimBrowserInput(row.id, 'fresh-document', conversationId)).toBeNull();
  });
  expect(await input.claimBrowserInput(row.id, 'fresh-document', conversationId)).not.toBeNull();
});

it('projects and delivers a direct correction through the real recorder, bridge claim and native receipt', async () => {
  const { sessionControlsFor } = await import('../src/main/bridge.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Tool-free correction', conversationId });
  const time = Date.now();
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model: 'gpt-5.6-sol', reasoningEffort: 'high', time },
    { kind: 'user_message', messageId: 'plain-user', text: 'Explain the idea without tools', time },
    { kind: 'turn_start', turnId: 'plain-turn', time: time + 1 }
  ] });
  expect(await sessionControlsFor(session.id)).toMatchObject({ canInject: false, canSendDirectly: true });
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto' });
  expect(row.directTurn?.id).toBe('plain-turn');
  const claim = await post('/input/claim', { id: row.id, owner: 'direct-page', conversationId, requiresAuthorization: true });
  expect(claim.body.input).toMatchObject({ id: row.id, directTurn: { id: 'plain-turn' } });
  await post('/events', { conversationId, events: [
    { kind: 'turn_end', turnId: 'plain-turn', outcome: 'stopped', time: time + 2 }
  ] });
  expect((await post('/input/claim', { id: row.id, owner: 'direct-page', conversationId, authorize: true })).body.ok).toBe(true);
  expect((await post('/input/ack', { id: row.id, owner: 'direct-page', conversationId, messageId: 'direct-user' })).body.ok).toBe(true);
  expect((await input.listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'sent', messageId: 'direct-user' });
});

async function attributedMcp(conversationId: string): Promise<void> {
  const requestId = randomUUID();
  await post('/events', { conversationId, events: [{ kind: 'tool_evidence', time: Date.now(),
    calls: [{ messageId: randomUUID(), tool: 'read', order: 0, answered: false, requestId }] }] });
  const { recordToolCall } = await import('../src/main/session/recorder.js');
  await recordToolCall({ tool: 'read', args: {}, content: [{ type: 'text', text: 'Fixture result' }],
    outcome: 'ok', durationMs: 1, startedAt: Date.now(), requestId });
}

it.each(['interim', 'native-tool', 'mcp', 'final', 'replay'] as const)('releases failed input immediately and reconciles later %s', async activity => {
  const bridge = await import('../src/main/bridge.js');
  const store = await import('../src/main/session/store.js');
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Failed view lifecycle', conversationId });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-6-pro', time: now },
      { kind: 'user_message', messageId: 'question', text: 'Work', authoredNow: true, time: now },
      { kind: 'turn_start', turnId: 'failed-view', time: now }
    ] });
    await attributedMcp(conversationId);
    now++;
    const failure = { kind: 'turn_end', turnId: 'failed-view', reason: 'thinking_failed', outcome: 'failed', time: now };
    await post('/events', { conversationId, events: [failure] });
    expect(await input.sessionInputPolicy(session.id)).toMatchObject({canInject: false, browserAllowed: true});
    const manual = await input.enqueueInput({...message(session.id, 'off'), mode: 'auto'});
    expect((await input.pendingBrowserInputs()).some(row => row.id === manual.id)).toBe(true);
    await input.cancelInput(manual.id);
    const queued = await input.enqueueInput({...message(session.id, 'off'), mode: 'after-turn'});
    now += 1000;
    if (activity === 'mcp') await attributedMcp(conversationId);
    else await post('/events', { conversationId, events: [activity === 'replay' ? failure : activity === 'native-tool'
      ? {kind: 'page_tool', turnId: 'failed-view', messageId: 'new-tool', text: 'Searching files', time: now}
      : {kind: 'assistant_message', turnId: 'failed-view', messageId: 'new-answer', providerMessageId: 'abababab-1111-2222-3333-444444444444',
          text: 'Fresh answer', state: activity === 'final' ? 'final' : 'streaming', final: activity === 'final', activeNow: true, time: now}] });
    const resumed = activity !== 'final' && activity !== 'replay';
    expect((await store.getSession(session.id))?.activeTurnId).toBe(resumed ? 'failed-view' : null);
    if (resumed) {
      await post('/events', {conversationId, events: [failure]});
      expect((await store.getSession(session.id))?.activeTurnId).toBe('failed-view');
    }
    expect(await input.sessionInputPolicy(session.id)).toMatchObject({canInject: resumed, browserAllowed: !resumed});
    now += 29_000;
    await bridge.sweepStaleSwarm(now);
    const repairs = (await post('/status', {openConversations: [conversationId]})).body.repairs;
    expect(repairs.some((row: any) => row.conversationId === conversationId)).toBe(false);
    expect((await input.pendingBrowserInputs()).some(row => row.id === queued.id)).toBe(activity === 'final');
    now += 270_000;
    await bridge.sweepStaleSwarm(now);
    expect((await post('/status', {openConversations: [conversationId]})).body.repairs
      .some((row: any) => row.conversationId === conversationId && row.reason === 'silence')).toBe(activity === 'replay');
  } finally { clock.mockRestore(); }
});

it.each(['html', 'timestamp', 'provider-alias'] as const)('keeps failed manual delivery available after a %s-only interim revision', async revision => {
  const store = await import('../src/main/session/store.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Failed metadata replay', conversationId });
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const interim = { kind: 'assistant_message', turnId: 'metadata-turn', messageId: 'original-interim',
      providerMessageId: 'abababab-1111-2222-3333-444444444444', text: 'Geometry still needs work',
      state: 'streaming', activeNow: true, time: now };
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-6-pro', time: now },
      { kind: 'turn_start', turnId: interim.turnId, time: now }, interim
    ] });
    now++;
    await post('/events', { conversationId, events: [
      { kind: 'turn_end', turnId: interim.turnId, outcome: 'failed', reason: 'thinking_failed', time: now }
    ] });
    now += 62;
    await post('/events', { conversationId, events: [{ ...interim, time: now,
      ...(revision === 'html' ? { renderedHtml: '<p>Geometry still needs work</p>' }
        : revision === 'timestamp' ? { authoredTime: true }
        : { messageId: 'replacement-fiber-alias' }) }] });
    expect((await store.getSession(session.id))?.activeTurnId).toBeNull();
    expect(await input.sessionInputPolicy(session.id)).toMatchObject({ canInject: false, browserAllowed: true });
    const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto' });
    const claim = await input.claimBrowserInput(row.id, 'native-page', conversationId, true);
    expect(claim?.id).toBe(row.id);
    expect(await input.authorizeBrowserInput(row.id, 'native-page', conversationId)).toBe(true);
    expect(await input.acknowledgeBrowserInput(row.id, 'native-page', conversationId, 'next-question')).toBe(true);
    expect((await input.listInputs()).find(entry => entry.id === row.id)?.state).toBe('sent');
  } finally { clock.mockRestore(); }
});

it('defers an immediate failed-view manual send for native busy without requiring MCP or adding a checkpoint', async () => {
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Failed manual native busy', conversationId });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-6-pro', time: now },
      { kind: 'turn_start', turnId: 'failed-without-mcp', time: now },
      { kind: 'turn_end', turnId: 'failed-without-mcp', outcome: 'failed', reason: 'thinking_failed', time: now }
    ] });
    const checkpoint = await input.enqueueInput({ ...message(session.id, 'off'), automation: undefined, text: 'Later checkpoint', mode: 'after-turn' });
    const manual = await input.enqueueInput({ ...message(session.id, 'off'), automation: undefined, text: 'Immediate correction', mode: 'auto' });
    const offer = (await post('/status', { openConversations: [conversationId] })).body.inputs.find((row: any) => row.id === manual.id);
    expect(offer).toMatchObject({ id: manual.id, silenceTurnId: 'failed-without-mcp' });
    expect((await input.listInputs()).find(row => row.id === manual.id)?.silenceBoundary).toBeUndefined();
    const claim = { id: manual.id, owner: 'busy-page', conversationId, requiresAuthorization: true };
    expect((await post('/input/claim', { ...claim, silenceBusyTurnId: offer.silenceTurnId })).body.ok).toBe(true);
    input.resetInputForTests();
    now += 5 * 60_000 - 1;
    expect((await post('/input/claim', claim)).body.input).toBeNull();
    expect((await input.listInputs()).find(row => row.id === manual.id)?.state).toBe('queued');
    now++;
    const delivered = (await post('/input/claim', claim)).body.input;
    expect(delivered?.text).toContain(manual.text);
    expect(delivered?.text).not.toContain(checkpoint.text);
    expect((await post('/input/claim', { ...claim, authorize: true })).body.ok).toBe(true);
    expect((await post('/input/ack', { ...claim, messageId: 'manual-after-busy' })).body.ok).toBe(true);
    expect((await input.listInputs()).find(row => row.id === checkpoint.id)?.state).toBe('queued');
    expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
  } finally { clock.mockRestore(); }
});

it.each(['app', 'browser'] as const)('files a missing failed-turn Loop ticket on explicit %s off/on and retains interim context', async surface => {
  const bridge = await import('../src/main/bridge.js');
  const store = await import('../src/main/session/store.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Explicit failed Loop activation', conversationId });
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-6-pro', time: now },
      { kind: 'user_message', messageId: 'request', text: 'Build all stage layers', time: now },
      { kind: 'turn_start', turnId: 'activation-source', time: now },
      { kind: 'assistant_message', messageId: 'interim', turnId: 'activation-source', text: 'Portal repaired; rear geometry remains', state: 'streaming', time: now },
      { kind: 'turn_end', turnId: 'activation-source', outcome: 'failed', reason: 'thinking_failed', time: now + 1 }
    ] });
    expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    expect(await goal.conversationMessages(session.id)).toEqual([
      { role: 'user', content: 'Build all stage layers' },
      { role: 'assistant', content: 'Portal repaired; rear geometry remains' }
    ]);
    await goal.setGoalSwitchNow(conversationId, 'loop', false, true);
    const toggle = async (on: boolean) => surface === 'app'
      ? bridge.setSessionAutomation(session.id, on ? 'loop' : 'off')
      : post('/settings', { conversationId, loop: on });
    await toggle(true);
    expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    await toggle(false);
    expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    now += 300001;
    await toggle(true);
    const first = goal.goalPendingReplyFor(conversationId)!;
    expect(first).toMatchObject({ turnId: 'activation-source', replyId: 'activation:activation-source' });
    const draft = { conversationId, turnId: first.turnId, clientId: 'activation-page', terminalRequired: true };
    await toggle(false);
    await toggle(true);
    expect(goal.goalPendingReplyFor(conversationId)!.acceptedAt).toBeGreaterThan(first.acceptedAt);
    goal.restoreGoalReplies(goal.snapshotGoalReplies());
    const queued = await input.enqueueInput({ ...message(session.id, 'off'), automation: undefined, mode: 'auto' });
    expect((await post('/goal/draft', draft)).body.error).toBe('user_input_pending');
    await input.cancelInput(queued.id);
    expect((await post('/goal/draft', draft)).status).toBe(200);
    await toggle(false);
    expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    now++;
    await post('/events', { conversationId, events: [{ kind: 'turn_start', turnId: 'new-work', time: now }] });
    await toggle(true);
    expect((await post('/goal/draft', draft)).status).toBe(409);
    expect((await store.getSession(session.id))?.activeTurnId).toBe('new-work');
    await toggle(false);
  } finally { clock.mockRestore(); }
});

async function refreshFailedView(conversationId: string, advance: (ms: number) => void) {
  const bridge = await import('../src/main/bridge.js');
  const { findSessionByConversation } = await import('../src/main/session/store.js');
  const session = (await findSessionByConversation(conversationId))!;
  const deadline = (await bridge.sessionControlsFor(session.id)).recovery?.find(row => row.kind === 'silence')?.deadline;
  expect(deadline).toBeDefined();
  advance(Math.max(0, deadline! - Date.now()));
  await bridge.sweepStaleSwarm(Date.now());
  const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs.find((r: any) => r.conversationId === conversationId);
  expect(repair).toMatchObject({ reason: 'silence' });
  await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
  const listenMs = session.selectedModel?.model === 'gpt-6-pro' ? 300_000 : 60_000;
  advance(listenMs - 1);
  const pending = await input.pendingBrowserInputs();
  expect(pending.some(row => row.conversationId === conversationId && !row.recovery)).toBe(false);
  advance(1);
}

it.each(['auto', 'after-turn'] as const)('reserves the failed-view five-minute window for automatic work, not manual %s input', async mode => {
  const bridge = await import('../src/main/bridge.js');
  const { trackInFlight, emptyEvidence } = await import('../src/main/mcp/call-context.js');
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Failure manual priority', conversationId });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-6-pro', time: now },
      { kind: 'turn_start', turnId: 'failure-priority', time: now }
    ] });
    await attributedMcp(conversationId);
    const row = await input.enqueueInput({ ...message(session.id, 'off'), automation: undefined, mode });
    now++;
    await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId: 'failure-priority', outcome: 'failed', reason: 'thinking_failed', time: now }] });
    expect((await input.pendingBrowserInputs()).some(r => r.id === row.id)).toBe(mode === 'auto');
    now += 300_000;
    await bridge.sweepStaleSwarm(now);
    const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs.find((r: any) => r.conversationId === conversationId);
    await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
    expect((await input.pendingBrowserInputs()).some(r => r.id === row.id)).toBe(mode === 'auto');
    if (mode === 'auto') {
      const claim = { id: row.id, owner: 'failed-page', conversationId, requiresAuthorization: true };
      expect((await post('/input/claim', claim)).body.input?.id).toBe(row.id);
      await trackInFlight({ startedAt: now, transportKey: null, agent: null, outcome: null, evidence: emptyEvidence(),
        caller: { requestId: randomUUID(), transportKey: null, conversationId } }, async () => {
        expect((await post('/input/claim', { ...claim, authorize: true })).body.ok).not.toBe(true);
      });
      expect((await post('/input/claim', { ...claim, authorize: true })).body.ok).toBe(true);
      expect((await post('/input/ack', { ...claim, messageId: 'manual-after-failure' })).body.ok).toBe(true);
      now += 300001;
      await bridge.sweepStaleSwarm(now);
      expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    } else {
      now += 300000;
      expect((await input.pendingBrowserInputs()).some(r => r.id === row.id)).toBe(true);
    }
  } finally { clock.mockRestore(); }
});

// #2284: a message typed into a Pro turn takes the tool route. That turn then ended as "stalled" (ten minutes with no
// progress) and the message stayed queued for 8 h 38 min, because only a completed end (or a stop) released a tool-route
// message to the browser. Once the stalled turn's activity window is over and no call runs, nothing is left to wait for.
it('releases a message typed into a Pro turn that ended stalled once nothing is working (#2284)', async () => {
  const bridge = await import('../src/main/bridge.js');
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Stalled Pro turn', conversationId });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-6-pro', time: now },
      { kind: 'turn_start', turnId: 'stalled-source', time: now }
    ] });
    await attributedMcp(conversationId);
    const typed = await input.enqueueInput({ ...message(session.id, 'off'), automation: undefined, text: 'Try again with the smaller file', mode: 'auto' });
    expect(typed.transportIntent).toBe('tool');
    now += 10 * 60_000;
    await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId: 'stalled-source', outcome: 'stalled', time: now }] });
    await bridge.sweepStaleSwarm(now);
    input.resetInputForTests();
    // Eight hours later nothing has changed in the chat and the message is still waiting.
    now += 8 * 60 * 60_000;
    await bridge.sweepStaleSwarm(now);
    const waiting = (await input.pendingBrowserInputs()).filter(row => row.conversationId === conversationId);
    expect(waiting.map(row => row.id)).toEqual([typed.id]);
    expect((await post('/input/claim', { id: typed.id, owner: 'free-page', conversationId, requiresAuthorization: true })).body.input?.text).toBe(typed.text);
  } finally { clock.mockRestore(); }
});

// Pro keeps tool injection; a GPT-5.6 turn takes the same message directly (test above).
it.each([
  ['gpt-6-pro', false], ['gpt-6-pro', true]
] as const)('delivers after the full final or recovers after %s silence (full final: %s)', async (model, nativeCompleted) => {
  const bridge = await import('../src/main/bridge.js');
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Silence correction and checkpoint', conversationId });
    await goal.setGoalSwitchNow(conversationId, 'loop', true, true);
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model, time: now },
      { kind: 'turn_start', turnId: 'silent-source', time: now }
    ] });
    await attributedMcp(conversationId);
    const { stageInputAttachment } = await import('../src/main/session/input-attachments.js');
    const attachment = await stageInputAttachment({ text: 'Checkpoint reference' }, new Set());
    const checkpoint = await input.enqueueInput({ ...message(session.id, 'off'), automation: undefined, text: 'Verify the geometry', mode: 'after-turn', attachments: [attachment] });
    const later = await input.enqueueInput({ ...message(session.id, 'off'), automation: undefined, text: 'Prepare the export', mode: 'after-turn' });
    const manual = await input.enqueueInput({ ...message(session.id, 'off'), automation: undefined, text: 'Use no color or textures', mode: 'auto' });
    expect(manual.transportIntent).toBe('tool');
    if (nativeCompleted) {
      await post('/events', { conversationId, events: [
        { kind: 'assistant_message', turnId: 'silent-source', messageId: 'full-final', text: 'Provider reports a result', state: 'final', final: true, time: now },
        { kind: 'turn_end', turnId: 'silent-source', outcome: 'completed', time: now }
      ] });
      const ready = await post('/input/claim', { id: manual.id, owner: 'finished-page', conversationId, requiresAuthorization: true });
      expect(ready.body.input?.text).toBe(manual.text);
      expect((await post('/goal/draft', { conversationId, turnId: 'silent-source', terminalRequired: true })).status).toBe(409);
      now += model === 'gpt-6-pro' ? 600001 : 120001;
      await bridge.sweepStaleSwarm(now);
      const repairs = (await post('/status', { openConversations: [conversationId] })).body.repairs;
      expect(repairs.some((repair: any) => repair.conversationId === conversationId && repair.reason === 'silence')).toBe(false);
      expect((await input.listInputs()).find(row => row.id === later.id)?.state).toBe('queued');
      return;
    }
    const window = model === 'gpt-6-pro' ? 600000 : 120000;
    now += window - 1;
    await bridge.sweepStaleSwarm(now);
    expect((await input.pendingBrowserInputs()).some(r => r.conversationId === conversationId)).toBe(false);
    now += 2;
    await bridge.sweepStaleSwarm(now);
    const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs.find((r: any) => r.conversationId === conversationId);
    expect(repair?.reason).toBe('silence');
    await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
    input.resetInputForTests();
    expect((await input.pendingBrowserInputs()).filter(r => r.conversationId === conversationId)).toEqual([expect.objectContaining({ id: manual.id })]);
    expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    const claim = { id: manual.id, owner: 'recovered-page', conversationId, requiresAuthorization: true };
    const response = await post('/input/claim', claim);
    expect(response.body.input?.text).toContain(manual.text);
    expect(response.body.input?.text).toContain(checkpoint.text);
    expect(response.body.input?.text).not.toContain(later.text);
    expect(response.body.input?.attachments).toEqual([attachment]);
    const fileRequest = { ...claim, attachmentId: attachment.id, offset: 0 };
    expect((await post('/input/attachment', { ...fileRequest, owner: 'wrong-page' })).status).toBe(409);
    expect(Buffer.from((await post('/input/attachment', fileRequest)).body.chunk, 'base64').toString()).toBe('Checkpoint reference');
    input.resetInputForTests();
    expect((await post('/input/claim', { ...claim, authorize: true })).body.ok).toBe(true);
    expect((await post('/input/attachment', fileRequest)).status).toBe(409);
    expect((await post('/input/ack', { ...claim, messageId: 'combined-user' })).body.ok).toBe(true);
    const rows = await input.listInputs();
    expect(rows.find(r => r.id === manual.id)?.state).toBe('sent');
    expect(rows.find(r => r.id === checkpoint.id)?.state).toBe('sent');
    expect(rows.find(r => r.id === later.id)?.state).toBe('queued');
    const { readEvents } = await import('../src/main/session/store.js');
    const messages = await readEvents(session.id, { kinds: ['user_message'] });
    expect(messages.filter(event => event.kind === 'user_message' && event.messageId === 'combined-user')).toHaveLength(1);
    expect(messages.find(event => event.kind === 'user_message' && event.messageId === 'combined-user')).toMatchObject({
      authoredText: expect.stringContaining(checkpoint.text), attachments: [attachment], message: { text: expect.stringContaining(manual.text) }
    });
    expect((await post('/goal/draft', { conversationId, turnId: 'silent-source', terminalRequired: true })).status).toBe(409);
  } finally { clock.mockRestore(); }
});

describe.each(['input', 'loop'] as const)('MCP admission for %s recovery', destination => {
  describe.each(['silence', 'thinking_failed'] as const)('%s boundary', boundary => {
    it.each(['none', 'previous-turn', 'native-tool', 'request-only', 'current-turn'] as const)(
      'requires an actual attributed call in this turn (%s)', async evidence => {
      const bridge = await import('../src/main/bridge.js');
      let now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const conversationId = randomUUID();
        const session = await createSession({ title: 'Recovery MCP admission', conversationId });
        await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, mode: 'loop', loopBackend: 'chatgpt' } });
        if (destination === 'loop') await goal.setGoalSwitchNow(conversationId, 'loop', true, true);
        if (evidence === 'previous-turn') {
          await post('/events', { conversationId, events: [{ kind: 'turn_start', turnId: 'previous-mcp-turn', time: now }] });
          await attributedMcp(conversationId);
          await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId: 'previous-mcp-turn', outcome: 'stopped', time: now }] });
          now++;
        }
        await post('/events', { conversationId, events: [
          { kind: 'model_selection', model: 'gpt-6-pro', reasoningEffort: 'pro', time: now },
          { kind: 'user_message', messageId: 'new-user', text: 'Fixture task', time: now },
          { kind: 'turn_start', turnId: 'current-turn', time: now }
        ] });
        const row = destination === 'input' ? await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' }) : null;
        if (evidence === 'current-turn') await attributedMcp(conversationId);
        if (evidence === 'native-tool') await post('/events', { conversationId, events: [
          { kind: 'page_tool', turnId: 'current-turn', messageId: 'native-tool', label: 'Used container tool', time: now }
        ] });
        if (evidence === 'request-only') await post('/events', { conversationId, events: [
          { kind: 'tool_evidence', time: now, calls: [{ messageId: 'request-sighting', tool: 'read', order: 0, answered: false, requestId: randomUUID() }] }
        ] });
        if (boundary === 'silence') {
          now += bridge.PRO_SILENCE_MS + 1;
          await bridge.sweepStaleSwarm(now);
          const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs.find((item: any) => item.conversationId === conversationId);
          expect(!!repair).toBe(evidence === 'current-turn');
          if (repair) await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
        } else {
          now += 330_000;
          await post('/events', { conversationId, events: [
            { kind: 'turn_end', turnId: 'current-turn', outcome: 'failed', reason: 'thinking_failed', time: now }
          ] });
          if (evidence === 'current-turn') await refreshFailedView(conversationId, ms => { now += ms; });
          else expect((await post('/status', { openConversations: [conversationId] })).body.repairs
            .some((repair: any) => repair.conversationId === conversationId)).toBe(false);
        }
        const eligible = evidence === 'current-turn';
        if (row) {
          input.resetInputForTests();
          expect((await input.listInputs()).find(item => item.id === row.id)?.silenceBoundary !== undefined).toBe(eligible);
          expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(eligible);
          expect(!!(await post('/input/claim', { id: row.id, owner: 'page', conversationId, requiresAuthorization: true })).body.input).toBe(eligible);
        } else {
          goal.restoreGoalReplies(goal.snapshotGoalReplies());
          expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
          expect((await input.listInputs()).some(item => item.sessionId === session.id && item.recovery && item.state === 'queued')).toBe(eligible);
        }
      } finally { clock.mockRestore(); }
    });
  });
});

it.each(['gpt-6-pro', 'gpt-5.6-sol'])('carries settled Thinking failed through HTTP, recording and one queued send (%s)', async model => {
  const { readEvents } = await import('../src/main/session/store.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Native failure queue', conversationId });
  const time = Date.now();
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model, time },
    { kind: 'turn_start', turnId: 'native-failed-turn', time }
  ] });
  const first = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn', afterTurn: true });
  const second = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn', afterTurn: true });
  await attributedMcp(conversationId);
  await post('/events', { conversationId, events: [
    { kind: 'chat_error', turnId: 'native-failed-turn', text: 'Thinking failed', reason: 'thinking_failed', recoverable: false, time: Date.now() }
  ] });
  expect((await readEvents(session.id, { kinds: ['chat_error'] })).at(-1)).toMatchObject({ reason: 'thinking_failed', recoverable: false });
  expect(await input.pendingBrowserInputs()).toEqual([]);
  // Content closes the failed view immediately; the refresh/listening owner gates automatic delivery.
  const end = { kind: 'turn_end', turnId: 'native-failed-turn', outcome: 'failed', reason: 'thinking_failed', detail: 'Thinking failed', time: Date.now() + 1 };
  expect((await post('/events', { conversationId, events: [end] })).status).toBe(200);
  expect((await readEvents(session.id, { kinds: ['turn_end'] })).at(-1)).toMatchObject({ reason: 'thinking_failed', outcome: 'failed' });
  expect(await input.pendingBrowserInputs()).toEqual([]);
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await refreshFailedView(conversationId, ms => { now += ms; });
    expect(await input.pendingBrowserInputs()).toEqual([{ id: first.id, conversationId, silenceTurnId: 'native-failed-turn' }]);
    {
      const busyAt = Date.now();
      clock.mockReturnValue(busyAt);
      expect((await post('/input/claim', { id: first.id, owner: 'failed-turn-page', conversationId, silenceBusyTurnId: 'native-failed-turn' })).body.ok).toBe(true);
      input.resetInputForTests();
      const extraWait = model === 'gpt-6-pro' ? 300_000 : 60_000;
      clock.mockReturnValue(busyAt + extraWait - 1);
      expect(await input.pendingBrowserInputs()).toEqual([]);
      expect((await post('/input/claim', { id: first.id, owner: 'failed-turn-page', conversationId, requiresAuthorization: true })).body.input).toBeNull();
      clock.mockReturnValue(busyAt + extraWait);
      expect(await input.pendingBrowserInputs()).toHaveLength(1);
    }
    const claim = await post('/input/claim', { id: first.id, owner: 'failed-turn-page', conversationId, requiresAuthorization: true });
    expect(claim.body.input).toMatchObject({ id: first.id, completedTurnId: 'native-failed-turn' });
    expect((await post('/input/claim', { id: first.id, owner: 'failed-turn-page', conversationId, authorize: true })).body.ok).toBe(true);
    expect((await post('/input/ack', { id: first.id, owner: 'failed-turn-page', conversationId, messageId: 'queued-next-user' })).body.ok).toBe(true);
    input.resetInputForTests();
    await post('/events', { conversationId, events: [end] });
    expect(await input.pendingBrowserInputs()).toEqual([]);
    expect((await input.listInputs()).find(row => row.id === second.id)?.state).toBe('queued');
  } finally { clock.mockRestore(); }
});

it.each(['gpt-6-pro', 'gpt-5.6-sol'])('preserves failed prime recovery while another worker tool outlives five minutes (%s)', async model => {
  const bridge = await import('../src/main/bridge.js');
  const calls = await import('../src/main/mcp/call-context.js');
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const conversationId = randomUUID(), worker = randomUUID();
  await createSession({ title: 'Prime recovery with a busy worker', conversationId });
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, mode: 'loop', loopBackend: 'chatgpt' } });
  await goal.setGoalSwitchNow(conversationId, 'loop', true, true);
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model, reasoningEffort: 'high', time: now },
    { kind: 'user_message', messageId: 'prime-question', text: 'Finish the original task with its worker', time: now },
    { kind: 'turn_start', turnId: 'prime-failed-view', time: now }
  ] });
  await attributedMcp(conversationId);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const running = calls.trackMcpRequest(() => calls.trackInFlight({ startedAt: now, transportKey: null,
    agent: 'worker-1', outcome: null, evidence: calls.emptyEvidence(),
    caller: { conversationId: worker, requestId: randomUUID(), transportKey: null } }, () => held));
  try {
    now++;
    await post('/events', { conversationId, events: [
      { kind: 'turn_end', turnId: 'prime-failed-view', outcome: 'failed', reason: 'thinking_failed', time: now }
    ] });
    await refreshFailedView(conversationId, ms => { now += ms; });
    const pending = (await input.listInputs()).find(row => row.conversationId === conversationId && row.recovery)!;
    expect(pending).toMatchObject({ state: 'queued', silenceBoundary: { turnId: 'prime-failed-view' } });
    expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    expect(calls.runningToolCalls(worker)).toBe(1);
    expect(calls.runningToolCalls(conversationId)).toBe(0);
    now += 2 * 60_000;
    await bridge.sweepStaleSwarm(now);
    expect((await input.claimBrowserInput(pending.id, 'prime-page', conversationId, true))?.id).toBe(pending.id);
    expect(await input.authorizeBrowserInput(pending.id, 'prime-page', conversationId)).toBe(true);
    release(); await running;
    expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
  } finally { release(); await running; clock.mockRestore(); }
});

it('refuses restored recovery tickets without MCP proof but still delivers a real final', async () => {
  const { readRecentEvents } = await import('../src/main/session/store.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Restored recovery admission', conversationId });
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, mode: 'loop', loopBackend: 'chatgpt' } });
  await goal.setGoalSwitchNow(conversationId, 'loop', true, true);
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' });
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model: 'gpt-6-pro', time: Date.now() },
    { kind: 'turn_start', turnId: 'restored-turn', time: Date.now() }
  ] });
  const [start] = await readRecentEvents(session.id, 1);
  await writeDurableNow('session-input', [{ ...row, silenceBoundary: { turnId: 'restored-turn', conversationId, workSeq: start!.seq } }]);
  input.resetInputForTests();
  goal.restoreGoalReplies({ version: 1, savedAt: Date.now(), replies: [{ conversationId, sessionId: session.id,
    replyId: 'silence:restored', turnId: 'g-silence-restored', silenceSourceTurnId: 'restored-turn', silencePro: true,
    eventSeq: start!.seq, acceptedAt: Date.now(), state: 'pending' }] });
  expect(await input.pendingBrowserInputs()).toEqual([]);
  expect((await post('/input/claim', { id: row.id, owner: 'page', conversationId, requiresAuthorization: true })).body.input).toBeNull();
  expect((await post('/goal/draft', { conversationId, turnId: 'g-silence-restored', terminalRequired: true })).status).toBe(409);
  await post('/events', { conversationId, events: [
    { kind: 'assistant_message', turnId: 'restored-turn', messageId: 'restored-final', text: 'Finished', state: 'final', final: true, time: Date.now() },
    { kind: 'turn_end', turnId: 'restored-turn', outcome: 'completed', time: Date.now() + 1 }
  ] });
  expect((await post('/input/claim', { id: row.id, owner: 'page', conversationId, requiresAuthorization: true })).body.input?.id).toBe(row.id);
});

it('delivers a message queued after the silent turn it waits for had already completed', async () => {
  // Live 2026-10-19 (VM): the page could not read ChatGPT's answer for a while, so the app still
  // took the chat for busy when a message was queued, and silence recovery tied it to that turn.
  // The turn had completed two minutes earlier; the message waited for a newer end forever.
  const { readRecentEvents } = await import('../src/main/session/store.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Completed before queueing', conversationId });
  const started = Date.now() - 120_000;
  await post('/events', { conversationId, events: [
    { kind: 'turn_start', turnId: 'silent-done', time: started },
    { kind: 'assistant_message', turnId: 'silent-done', messageId: 'silent-final', text: 'done', state: 'final', final: true, time: started + 1 },
    { kind: 'turn_end', turnId: 'silent-done', outcome: 'completed', time: started + 2 }
  ] });
  const [end] = await readRecentEvents(session.id, 1);
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto' as const });
  await writeDurableNow('session-input', [{ ...row, state: 'queued',
    silenceBoundary: { turnId: 'silent-done', conversationId, workSeq: end!.seq, acceptedAt: Date.now() - 1_000, listenUntil: Date.now() - 500 } }]);
  input.resetInputForTests();
  expect((await post('/input/claim', { id: row.id, owner: 'page', conversationId, requiresAuthorization: true })).body.input?.id).toBe(row.id);
});

it('does not turn generic failed/error prose or an unknown wire reason into queue authority', async () => {
  const { readEvents } = await import('../src/main/session/store.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Unclassified failure', conversationId });
  await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn', afterTurn: true });
  await post('/events', { conversationId, events: [
    { kind: 'turn_start', turnId: 'unclassified', time: Date.now() },
    { kind: 'turn_end', turnId: 'unclassified', outcome: 'failed', reason: 'unrecognized', detail: 'Thinking failed', time: Date.now() + 1 }
  ] });
  expect((await readEvents(session.id, { kinds: ['turn_end'] })).at(-1)).not.toHaveProperty('reason');
  expect(await input.pendingBrowserInputs()).toEqual([]);
});

it.each([
  [false, 'same-batch'], [true, 'same-batch'], [true, 'before-start'], [true, 'after-start'], [true, 'after-refresh'], [false, 'unknown'], [true, 'unknown']
] as const)('normal/unknown queued recovery uses two minutes plus one minute after ACK (Goal enabled: %s, selection: %s)', async (enabled, selection) => {
  const bridge = await import('../src/main/bridge.js');
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Normal queued recovery', conversationId });
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled } });
    if (enabled) await goal.setGoalSwitchNow(conversationId, 'goal', true);
    const observed = { kind: 'model_selection', model: 'gpt-5-6-thinking', reasoningEffort: 'high', time: now };
    if (selection === 'before-start') await post('/events', { conversationId, events: [observed] });
    await post('/events', { conversationId, events: [
      ...(selection === 'same-batch' ? [observed] : []),
      { kind: 'turn_start', turnId: 'normal-silence', time: now }
    ] });
    if (selection === 'after-start') await post('/events', { conversationId, events: [observed] });
    expect(bridge.sessionInputActivity((await getSession(session.id))!).model).toBe(['unknown', 'after-refresh'].includes(selection) ? 'unknown' : 'other');
    const first = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' });
    const second = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' });
    await attributedMcp(conversationId);
    now += 119_999;
    await bridge.sweepStaleSwarm(now);
    expect((await post('/status', { openConversations: [conversationId] })).body.repairs.some((r: any) => r.conversationId === conversationId)).toBe(false);
    now += 2;
    await bridge.sweepStaleSwarm(now);
    const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs.find((r: any) => r.conversationId === conversationId);
    expect(repair).toMatchObject({ reason: 'silence' });
    await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
    const boundary = (await input.listInputs()).find(row => row.id === first.id)!.silenceBoundary!;
    expect(boundary.listenUntil).toBe(now + 60_000);
    expect((await bridge.sessionControlsFor(session.id)).recovery).toEqual([{ kind: 'post-reload', next: 'queue', deadline: boundary.listenUntil, generating: true }]);
    if (selection === 'after-refresh') {
      now += 10_000;
      await post('/events', { conversationId, events: [{ ...observed, time: now }] });
      expect(bridge.sessionInputActivity((await getSession(session.id))!).model).toBe('other');
      expect((await bridge.sessionControlsFor(session.id)).recovery).toEqual([{ kind: 'post-reload', next: 'queue', deadline: boundary.listenUntil, generating: true }]);
      await bridge.sweepStaleSwarm(now);
      expect((await post('/status', { openConversations: [conversationId] })).body.repairs.some((row: any) => row.conversationId === conversationId)).toBe(false);
    }
    input.resetInputForTests();
    expect(await input.pendingBrowserInputs()).toEqual([]);
    now = boundary.listenUntil! - 1;
    expect((await post('/input/claim', { id: first.id, owner: 'normal-page', conversationId, requiresAuthorization: true })).body.input).toBeNull();
    now++;
    await bridge.sweepStaleSwarm(now);
    expect(await input.pendingBrowserInputs()).toEqual([expect.objectContaining({ id: first.id })]);
    const activity = await fetch(`http://127.0.0.1:${bridgePort()}/activity?conversationId=${conversationId}`, { headers: {
      authorization: `Bearer ${bearer}`, 'x-extension-version': APP_VERSION, 'x-extension-protocol': String(BRIDGE_PROTOCOL)
    } }).then(r => r.json());
    expect(activity.goal).toMatchObject({ queuePending: true, draft: null, pending: null });
    if (enabled) expect((await post('/goal/draft', { conversationId, turnId: 'normal-silence' })).body.error).toBe('user_input_pending');
    const claim = { id: first.id, owner: 'normal-page', conversationId, requiresAuthorization: true };
    expect((await post('/input/claim', claim)).body.input?.id).toBe(first.id);
    expect((await post('/input/claim', { ...claim, authorize: true })).body.ok).toBe(true);
    expect((await post('/input/ack', { ...claim, messageId: 'normal-next' })).body.ok).toBe(true);
    expect(await input.pendingBrowserInputs()).toEqual([]);
    expect((await input.listInputs()).find(row => row.id === second.id)?.state).toBe('queued');
  } finally { clock.mockRestore(); }
});

it.each(['open', 'stalled', 'final-during-listen', 'failure-during-listen', 'failure-before-claim', 'failure-after-claim'])('files one durable after-turn ticket only after the silence refresh ACK (%s)', async boundary => {
  const bridge = await import('../src/main/bridge.js');
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Silent Pro', conversationId });
    const first = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' });
    await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-6-pro', reasoningEffort: 'pro', time: now },
      { kind: 'user_message', messageId: 'silence-user', text: 'Continue the task', time: now },
      { kind: 'turn_start', turnId: 'silence-turn', time: now }
    ] });
    await attributedMcp(conversationId);
    now += bridge.PRO_SILENCE_MS - 1;
    await bridge.sweepStaleSwarm(now);
    expect(await input.pendingBrowserInputs()).toEqual([]);
    now += 2;
    if (boundary === 'stalled') await post('/events', { conversationId, events: [
      { kind: 'turn_end', turnId: 'silence-turn', outcome: 'stalled', time: now }
    ] });
    await bridge.sweepStaleSwarm(now);
    const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs.find((row: any) => row.conversationId === conversationId);
    expect(repair).toBeDefined();
    expect(await input.pendingBrowserInputs()).toEqual([]);
    const confirmedAt = now;
    await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
    expect((await input.listInputs()).find(row => row.id === first.id)?.silenceBoundary?.turnId).toBe('silence-turn');
    input.resetInputForTests();
    expect(await input.pendingBrowserInputs()).toEqual([expect.objectContaining({ id: first.id, silenceTurnId: 'silence-turn' })]);
    const claim = { id: first.id, owner: 'refreshed-page', conversationId };
    if (boundary === 'failure-after-claim') {
      expect((await post('/input/claim', { ...claim, requiresAuthorization: true })).body.input?.id).toBe(first.id);
    } else if (boundary !== 'failure-before-claim') {
      if (boundary === 'failure-during-listen') now += 10_000;
      expect((await post('/input/claim', { ...claim, silenceBusyTurnId: 'silence-turn' })).body.ok).toBe(true);
      expect(await input.pendingBrowserInputs()).toEqual([]);
    }
    if (boundary === 'final-during-listen' || boundary === 'failure-during-listen' || boundary === 'failure-before-claim' || boundary === 'failure-after-claim') {
      now++;
      await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId: 'silence-turn', time: now,
        ...(boundary === 'final-during-listen' ? { outcome: 'completed' } : { outcome: 'failed', reason: 'thinking_failed' }) }] });
    }
    // The exact source already has a confirmed refresh. Learning its failure must
    // keep that receipt and native-busy deadline, not ask for a second reload.
    if (boundary === 'failure-during-listen' || boundary === 'failure-before-claim') {
      const status = await post('/status', { openConversations: [conversationId] });
      expect(status.body.repairs.some((row: any) => row.conversationId === conversationId)).toBe(false);
      const row = (await input.listInputs()).find(row => row.id === first.id)!;
      expect(row.silenceBoundary?.listenUntil).toBe(confirmedAt + 5 * 60_000 + (boundary === 'failure-during-listen' ? 10_000 : 0));
      input.resetInputForTests();
      expect(await input.pendingBrowserInputs()).toEqual([]);
    }
    if (boundary === 'failure-after-claim') {
      // An already offered automatic row is immutable. The new failure changes
      // the source work sequence, so its old claim cannot cross final Send.
      expect((await input.listInputs()).find(row => row.id === first.id)?.state).toBe('browser');
      expect((await post('/input/claim', { ...claim, authorize: true })).body.ok).toBe(false);
      expect((await post('/input/fail', { ...claim, error: 'After-turn pickup was withdrawn before Send.' })).body.ok).toBe(true);
      now = confirmedAt + 5 * 60_000 - 1;
      await bridge.sweepStaleSwarm(now);
      expect((await post('/input/claim', { ...claim, requiresAuthorization: true })).body.input).toBeNull();
      now++;
      await bridge.sweepStaleSwarm(now);
    }
    const until = (await input.listInputs()).find(row => row.id === first.id)!.silenceBoundary!.listenUntil!;
    if (until > now) {
      now = until - 1;
      expect((await post('/input/claim', { ...claim, requiresAuthorization: true })).body.input).toBeNull();
      now++;
    }
    expect(await input.pendingBrowserInputs()).toHaveLength(1);
    expect((await post('/input/claim', { ...claim, requiresAuthorization: true })).body.input?.id).toBe(first.id);
    expect((await post('/input/fail', { ...claim, error: 'After-turn pickup was withdrawn before Send.' })).body.ok).toBe(true);
    input.resetInputForTests();
    expect(await input.pendingBrowserInputs()).toHaveLength(1);
    expect((await post('/input/claim', { ...claim, requiresAuthorization: true })).body.input?.id).toBe(first.id);
    expect((await post('/input/claim', { ...claim, authorize: true })).body.ok).toBe(true);
    expect((await input.listInputs()).find(row => row.id === first.id)?.state).toBe('browser');
    expect((await post('/input/ack', { ...claim, messageId: 'accepted-next' })).body.ok).toBe(true);
    input.resetInputForTests();
    expect(await input.pendingBrowserInputs()).toEqual([]);
  } finally { clock.mockRestore(); }
});

it('continues an Extra High chat whose turn ended as failed after two minutes, not twenty', async () => {
  // Measured 2026-10-01: an Extra High prime lost its stream twice; each turn ended as failed and
  // the chat then sat toward its twenty-minute thinking window until its owner typed "continue".
  const bridge = await import('../src/main/bridge.js');
  await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, autoContinue: true } });
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Failed Extra High', conversationId });
    const questionId = randomUUID(), turnId = randomUUID();
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-5.6-sol', reasoningEffort: 'xhigh', time: now },
      { kind: 'user_message', messageId: questionId, text: 'Finish the long task', time: now },
      { kind: 'turn_start', turnId, time: now }
    ] });
    await attributedMcp(conversationId);
    now += 5 * 60_000;
    await bridge.sweepStaleSwarm(now);
    expect((await post('/status', { openConversations: [conversationId] })).body.repairs
      .some((row: any) => row.conversationId === conversationId)).toBe(false);

    await post('/events', { conversationId, events: [
      { kind: 'chat_error', text: 'Resume stream unavailable', recoverable: true, time: now },
      { kind: 'turn_end', turnId, outcome: 'failed', time: now }
    ] });
    now += 2 * 60_000 + 1;
    await bridge.sweepStaleSwarm(now);
    const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs
      .find((row: any) => row.conversationId === conversationId && row.reason === 'silence');
    expect(repair, 'the failed turn waited for the long thinking window').toBeDefined();
    if (repair.requiresClaim) expect((await post('/repairs/claim', { token: repair.token })).body.allowed).toBe(true);
    await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
    expect((await input.listInputs()).find(row => row.sessionId === session.id && row.recovery))
      .toMatchObject({ state: 'queued', recovery: { questionId, phase: 'ready' } });
  } finally { clock.mockRestore(); }
});

it('commits a failed-source listening deadline while another chat observation is still recording', async () => {
  const bridge = await import('../src/main/bridge.js');
  const recorder = await import('../src/main/session/recorder.js');
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  let release = () => {};
  let otherPost: Promise<unknown> | undefined;
  let held: ReturnType<typeof vi.spyOn> | undefined;
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Failed receipt concurrency', conversationId });
    const first = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-6-pro', reasoningEffort: 'pro', time: now },
      { kind: 'turn_start', turnId: 'concurrent-failed-source', time: now }
    ] });
    await attributedMcp(conversationId);
    now += bridge.PRO_SILENCE_MS;
    await bridge.sweepStaleSwarm(now);
    const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs.find((row: any) => row.conversationId === conversationId);
    expect(repair).toBeDefined();
    const confirmedAt = now;
    await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
    expect(await input.pendingBrowserInputs()).toHaveLength(1);
    const otherId = randomUUID();
    let entered = () => {};
    const recording = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const record = recorder.recordChatObservations;
    held = vi.spyOn(recorder, 'recordChatObservations').mockImplementation(async (...args) => {
      if (args[0] === otherId) { entered(); await gate; }
      return record(...args);
    });
    otherPost = post('/events', { conversationId: otherId, events: [{ kind: 'turn_start', turnId: 'unrelated-turn', time: now }] });
    await recording;
    now += 6_000;
    expect((await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId: 'concurrent-failed-source',
      outcome: 'failed', reason: 'thinking_failed', time: now }] })).status).toBe(200);
    input.resetInputForTests();
    expect((await input.listInputs()).find(row => row.id === first.id)?.silenceBoundary?.listenUntil).toBe(confirmedAt + 5 * 60_000);
    const claim = { id: first.id, owner: 'replacement', conversationId, requiresAuthorization: true };
    now = confirmedAt + 5 * 60_000 - 1;
    expect((await post('/input/claim', claim)).body.input).toBeNull();
    release(); await otherPost;
    now++;
    expect((await post('/input/claim', claim)).body.input?.id).toBe(first.id);
  } finally { release(); await otherPost; held?.mockRestore(); clock.mockRestore(); }
});

it.each(['queued', 'claimed', 'tool', 'settled-failure'])('withdraws a silence ticket on new work and rearms refresh (%s)', async change => {
  const bridge = await import('../src/main/bridge.js');
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Resumed Pro', conversationId });
    const first = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-6-pro', time: now },
      { kind: 'user_message', messageId: 'resume-user', text: 'Continue', time: now },
      { kind: 'turn_start', turnId: 'resume-turn', time: now }
    ] });
    await attributedMcp(conversationId);
    now += bridge.PRO_SILENCE_MS + 1;
    await bridge.sweepStaleSwarm(now);
    const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs.find((row: any) => row.conversationId === conversationId);
    expect(repair).toBeDefined();
    await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
    const claim = { id: first.id, owner: 'resume-page', conversationId };
    if (change === 'claimed' || change === 'tool') expect((await post('/input/claim', { ...claim, requiresAuthorization: true })).body.input?.id).toBe(first.id);
    if (change === 'settled-failure') await post('/events', { conversationId, events: [
      { kind: 'turn_end', turnId: 'resume-turn', outcome: 'failed', reason: 'thinking_failed', time: now }
    ] });
    now += 1_000;
    if (change === 'tool') {
      const { recordToolCall } = await import('../src/main/session/recorder.js');
      await recordToolCall({ tool: 'read', args: {}, content: [{ type: 'text', text: 'Read complete' }],
        outcome: 'ok', durationMs: 1, startedAt: now, requestId: 'silence-resumed-call', conversationId });
    } else await post('/events', { conversationId, events: [
      { kind: 'assistant_message', turnId: 'resume-turn', messageId: 'new-interim', text: 'Still working', state: 'streaming', activeNow: true, time: now }
    ] });
    expect((await input.listInputs()).find(row => row.id === first.id)).toMatchObject({ state: 'queued', owner: null });
    expect((await input.listInputs()).find(row => row.id === first.id)?.silenceBoundary).toBeUndefined();
    expect((await post('/input/claim', { ...claim, authorize: true })).body.ok).toBe(false);
    expect(await input.pendingBrowserInputs()).toEqual([]);
    now += bridge.PRO_SILENCE_MS - 1;
    await bridge.sweepStaleSwarm(now);
    expect((await post('/status', { openConversations: [conversationId] })).body.repairs.filter((row: any) => row.conversationId === conversationId)).toEqual([]);
    now += 2;
    await bridge.sweepStaleSwarm(now);
    expect((await post('/status', { openConversations: [conversationId] })).body.repairs.some((row: any) => row.conversationId === conversationId)).toBe(true);
  } finally { clock.mockRestore(); }
});

it.each(['different-user', 'streaming', 'cancelled', 'different-chat'])(
  'refuses a recorded helper result with %s evidence', async condition => {
    const controller = new AbortController();
    const helper = randomUUID();
    await createSession({ title: 'Exact helper', conversationId: helper });
    const answer = input.requestBrowserDecision('Choose the next action', controller.signal, { conversationId: helper });
    void answer.catch(() => undefined);
    try {
      const [row] = await input.listInputs();
      await post('/input/claim', { id: row!.id, owner: 'original-document', conversationId: helper });
      await post('/input/ack', { id: row!.id, owner: 'original-document', conversationId: helper, messageId: 'accepted-user' });
      if (condition === 'cancelled') { controller.abort(); await answer.catch(() => undefined); }
      const conversationId = condition === 'different-chat' ? randomUUID() : helper;
      await post('/events', { conversationId, events: [
        { kind: 'user_message', messageId: condition === 'different-user' ? 'foreign-user' : 'accepted-user', text: 'Choose the next action', time: Date.now() },
        { kind: 'assistant_message', messageId: 'candidate-final', turnId: 'candidate-turn', text: 'candidate',
          state: condition === 'streaming' ? 'streaming' : 'final', final: condition !== 'streaming', time: Date.now() }
      ] });
      expect((await input.listInputs()).find(entry => entry.id === row!.id)?.state).toBe(condition === 'cancelled' ? 'cancelled' : 'decision');
    } finally { controller.abort(); await answer.catch(() => undefined); }
  });
it('freezes image injection from staged originals with replay, receipt, and browser isolation', async () => {
  const { default: sharp } = await import('sharp');
  const { stageInputAttachment } = await import('../src/main/session/input-attachments.js');
  const { readEvents } = await import('../src/main/session/store.js');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Staged image injection', conversationId });
  const bytes = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#123456' } }).png().toBuffer();
  const attachment = await stageInputAttachment({ name: 'full-resolution.png', bytes }, new Set());
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model: 'gpt-6-astra', time: Date.now() },
    { kind: 'turn_start', turnId: 'image-turn', time: Date.now() }
  ] });
  const authored = { ...message(session.id, 'off'), mode: 'auto' as const, attachments: [attachment], delivery: 'tool' as const };
  const result = await handlers.get('sessions:send')!(null, authored);
  expect(result.ok).toBe(true);
  expect(result.data).toMatchObject({ attachments: [attachment], delivery: 'tool', transportIntent: 'tool', toolTurnId: 'image-turn' });
  const dataUrl = result.data.toolImages[0].dataUrl;
  expect(await sharp(Buffer.from(dataUrl.split(',')[1], 'base64')).metadata()).toMatchObject({ width: 1600, height: 800 });
  input.resetInputForTests();
  expect((await handlers.get('sessions:send')!(null, authored)).data.toolImages[0].dataUrl).toBe(dataUrl);
  expect(await input.pendingBrowserInputs()).toEqual([]);
  expect(await input.claimBrowserInput(authored.id, 'page', conversationId)).toBeNull();
  expect((await input.offerToolInput(session.id, randomUUID(), 'wrong', 0)).messages).toEqual([]);
  expect(await input.hasEligibleToolInput(session.id)).toBe(true);
  const offered = await input.offerToolInput(session.id, conversationId, 'request', 0);
  expect(offered.messages[0]!.images[0]!.dataUrl).toBe(dataUrl);
  expect(await input.offerToolInput(session.id, conversationId, 'same-concurrent-request', 0)).toEqual(offered);
  await input.acknowledgeToolInput(session.id, conversationId, 'later-request', Date.now() + 1);
  expect((await input.listInputs())[0]!.state).toBe('sent');
  const history = (await readEvents(session.id)).filter(event => event.kind === 'user_message');
  expect(history).toHaveLength(1);
  expect(history[0]!.attachments).toBeUndefined();
  expect(history[0]!.assets).toHaveLength(1);
  // Explicit Inject never silently converts into a separate native message on final.
  const second = await input.enqueueInput({ ...authored, id: randomUUID() });
  await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId: 'image-turn', outcome: 'completed', time: Date.now() + 2 }] });
  expect(await input.pendingBrowserInputs()).toEqual([]);
  expect(await input.claimBrowserInput(second.id, 'page', conversationId)).toBeNull();
  await expect(input.enqueueInput({ ...authored, id: randomUUID() })).rejects.toThrow('active chat');
});

it('rejects image admission when the session changes during normalization', async () => {
  const attachments = await import('../src/main/session/input-attachments.js');
  const { default: sharp } = await import('sharp');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Image preparation race', conversationId });
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model: 'gpt-6-astra', time: Date.now() },
    { kind: 'turn_start', turnId: 'image-race-turn', time: Date.now() }
  ] });
  const bytes = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#123456' } }).png().toBuffer();
  const file = await attachments.stageInputAttachment({ name: 'race.png', bytes }, new Set());
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const normalize = attachments.normalizeInputAttachments;
  const held = vi.spyOn(attachments, 'normalizeInputAttachments').mockImplementation(async files => { await gate; return normalize(files); });
  try {
    const pending = input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', attachments: [file], delivery: 'tool' });
    const rejected = expect(pending).rejects.toThrow('active chat changed');
    await vi.waitFor(() => expect(held).toHaveBeenCalled());
    await rebindSession(session.id, conversationId, randomUUID());
    release(); await rejected;
    expect(await input.listInputs()).toEqual([]);
  } finally { release(); held.mockRestore(); }
});

it('serves staged attachment bytes only to the exact unsent browser input owner', async () => {
  const { stageInputAttachment } = await import('../src/main/session/input-attachments.js');
  const file = await stageInputAttachment({ text: 'Attachment payload' }, new Set());
  const other = await stageInputAttachment({ text: 'Different input' }, new Set([file.id]));
  const row = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', attachments: [file] });
  const request = { id: row.id, owner: 'document-one', conversationId: null, attachmentId: file.id, offset: 0 };
  expect((await post('/input/attachment', request)).status).toBe(409);
  await post('/input/claim', { id: row.id, owner: request.owner, conversationId: null, requiresAuthorization: true });
  expect((await post('/input/attachment', { ...request, owner: 'document-two' })).status).toBe(409);
  expect((await post('/input/attachment', { ...request, attachmentId: other.id })).status).toBe(409);
  expect(Buffer.from((await post('/input/attachment', request)).body.chunk, 'base64').toString()).toBe('Attachment payload');
  expect((await post('/input/claim', { ...request, authorize: true })).body.ok).toBe(true);
  expect((await post('/input/attachment', request)).status).toBe(409);
});
it('revokes a claimed send via IPC, fences pre-send authorization and records a late exact receipt', async () => {
  const row = message(null, 'goal');
  await input.enqueueInput(row as import('../src/main/session/input.js').InputArgs);
  expect((await post('/input/claim', { id: row.id, owner: 'page', conversationId: null })).body.input).toBeTruthy();
  expect((await post('/input/claim', { id: row.id, owner: 'page', conversationId: null, authorize: true })).body.ok).toBe(true);
  expect((await handlers.get('sessions:cancelInput')!(null, { id: row.id })).ok).toBe(true);
  expect((await post('/input/claim', { id: row.id, owner: 'page', conversationId: null, authorize: true })).body.ok).toBe(false);
  const conversationId = randomUUID();
  expect((await post('/input/ack', { id: row.id, owner: 'page', conversationId, messageId: 'native-late' })).body.ok).toBe(true);
  expect((await input.listInputs())[0]).toMatchObject({ state: 'cancelled', historyRecorded: true, messageId: 'native-late' });
});
it('completes only an explicitly temporary planner over HTTP without inventing a conversation id', async () => {
  const controller = new AbortController();
  const answer = input.requestBrowserDecision('Transient plan context', controller.signal, { lifetime: 'temporary-planner' });
  await vi.waitFor(async () => expect(await input.pendingBrowserInputs()).toHaveLength(1));
  const row = (await input.listInputs())[0]!;
  expect((await post('/input/claim', { id: row.id, owner: 'temp-page', conversationId: null, requiresAuthorization: true })).body.input.lifetime).toBe('temporary-planner');
  expect((await post('/input/claim', { id: row.id, owner: 'temp-page', conversationId: null, requiresAuthorization: true })).body.input.text).toBe('Transient plan context');
  expect((await post('/input/ack', { id: row.id, owner: 'temp-page', conversationId: null })).body.ok).toBe(true);
  expect((await post('/input/answer', { id: row.id, owner: 'other-page', conversationId: null, response: 'wrong' })).status).toBe(409);
  expect((await post('/input/answer', { id: row.id, owner: 'temp-page', conversationId: null, response: 'Transient plan answer' })).body.ok).toBe(true);
  expect(await answer).toBe('Transient plan answer');
  expect((await input.listInputs())[0]).toMatchObject({ conversationId: null, deliveredSessionId: null, state: 'sent' });
});
it('hands a sent temporary planner back for closing with the chat ChatGPT moved it to', async () => {
  // VM 2026-10-09: after Send, ChatGPT moves a helper to /c/<id>?temporary-chat=true without the
  // cos-input marker. A close retry that names only the input id can never find that tab again.
  const controller = new AbortController();
  const answer = input.requestBrowserDecision('Routed plan context', controller.signal, { lifetime: 'temporary-planner' });
  await vi.waitFor(async () => expect(await input.pendingBrowserInputs()).toHaveLength(1));
  const row = (await input.listInputs()).find(item => item.text === 'Routed plan context')!;
  const conversationId = randomUUID();
  expect((await post('/input/claim', { id: row.id, owner: 'routed-page', conversationId: null, requiresAuthorization: true })).body.input).toBeTruthy();
  expect((await post('/input/ack', { id: row.id, owner: 'routed-page', conversationId })).body.ok).toBe(true);
  expect((await post('/input/answer', { id: row.id, owner: 'routed-page', conversationId, response: 'Routed plan answer' })).body.ok).toBe(true);
  expect(await answer).toBe('Routed plan answer');
  expect((await post('/status', { openConversations: [] })).body.inputs).toContainEqual(
    expect.objectContaining({ id: row.id, close: true, conversationId }));
});
it.each([false, true])('hands back the tab of a first message cancelled before Send for closing (authorized: %s)', async authorized => {
  // 2.1.40 release round: the tab opened for a cancelled first message stayed on ChatGPT's empty
  // start page. One cancelled before Send is handed back to close; one that Send was authorized for
  // may already be in ChatGPT and keeps its tab.
  const row = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto' });
  expect((await post('/input/claim', { id: row.id, owner: 'opening-page', conversationId: null })).body.input).toBeTruthy();
  if (authorized) expect((await post('/input/claim', { id: row.id, owner: 'opening-page', conversationId: null, authorize: true })).body.ok).toBe(true);
  expect((await handlers.get('sessions:cancelInput')!(null, { id: row.id })).ok).toBe(true);
  const inputs = (await post('/status', { openConversations: [] })).body.inputs as Array<Record<string, unknown>>;
  const closing = inputs.filter(entry => entry.id === row.id && entry.close === true);
  if (authorized) expect(closing).toEqual([]);
  else expect(closing).toEqual([expect.objectContaining({ id: row.id, opening: true, close: true, conversationId: null })]);
});
afterAll(async () => {
  await stopBridge(); await flushDurable(); resetSessionStoreForTests(); resetDurableForTests();
  await removeTempDir(directory);
});
const message = (sessionId: string | null, automation: 'off' | 'goal' | 'loop') => ({
  id: randomUUID(), sessionId, automation, text: 'Complete this request', mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null
});

it('bounds an explicit next-tool delivery to four recorded images', async () => {
  const { default: sharp } = await import('sharp');
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Four-image injection', conversationId });
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model: 'gpt-5.6-sol', time: Date.now() },
    { kind: 'turn_start', turnId: 'tool-free-turn', time: Date.now() }
  ] });
  const dataUrl = `data:image/webp;base64,${(await sharp({ create: { width: 2, height: 2, channels: 3, background: '#abcdef' } }).webp().toBuffer()).toString('base64')}`;
  const images = Array.from({ length: 4 }, (_, index) => ({ name: `image-${index}.webp`, dataUrl }));
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', delivery: 'tool', images });
  expect(row).toMatchObject({ state: 'queued', transportIntent: 'tool', toolTurnId: 'tool-free-turn' });
  expect(await input.pendingBrowserInputs()).toEqual([]);
  expect((await input.offerToolInput(session.id, conversationId, 'first-tool', Date.now())).messages[0]?.images).toHaveLength(4);
  await expect(input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', delivery: 'tool', images: [...images, images[0]!] }))
    .rejects.toThrow();
});
it('freezes selected skills before workflow wrapping and reuses exact delivery after the file is removed', async () => {
  const userData = path.join(directory, 'skill-delivery');
  await initSkillsPath(userData);
  const skillFolder = path.join(userData, 'skills', 'audit');
  await fs.mkdir(skillFolder);
  const skillFile = path.join(skillFolder, 'SKILL.md');
  await fs.writeFile(skillFile, '# Audit\n\nCOMPLETE_SELECTED_SKILL');
  const objective = '/prompt audit\nImplement every original requirement';
  const row = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', objective, authoredSource: 'objective',
    text: 'Start implementation', stages: ['Verify every requirement'] });
  const first = await input.claimBrowserInput(row.id, 'skill-owner', null, true);
  expect(first?.text).toContain('COMPLETE_SELECTED_SKILL');
  expect(first?.text).toContain(objective);
  expect(first?.text).toContain('Verify every requirement');
  expect(first!.text.indexOf('# Selected skill')).toBeLessThan(first!.text.indexOf('Original user request:'));
  await fs.unlink(skillFile);
  input.resetInputForTests();
  expect((await input.claimBrowserInput(row.id, 'skill-owner', null, true))?.text).toBe(first?.text);
  expect((await input.listInputs()).find(item => item.id === row.id)?.text).toBe('Start implementation');
  await input.cancelInput(row.id);
  // A new selection must fail explicitly; the old frozen claim alone owns the old bytes.
  const next = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', text: '/audit New request' });
  await expect(input.claimBrowserInput(next.id, 'new-skill-owner', null, true)).rejects.toThrow('Skill "audit" is unavailable');
});
it.each([false, true])('selects skills from the current composer, never an unrelated saved objective (existing=%s)', async existing => {
  const userData = path.join(directory, 'skill-provenance');
  await initSkillsPath(userData);
  await fs.mkdir(path.join(userData, 'skills/review'), { recursive: true });
  await fs.writeFile(path.join(userData, 'skills/review/SKILL.md'), '# Review\n\nCURRENT_SELECTION');
  const session = existing ? await createSession({ title: 'Skill source', conversationId: randomUUID() }) : null;
  const selected = await input.enqueueInput({ ...message(session?.id ?? null, 'off'), mode: 'auto', text: '/review Current correction', objective: 'Unrelated saved objective' });
  const first = await input.claimBrowserInput(selected.id, 'selection-owner', session?.conversationId ?? null, true);
  expect(first?.text).toContain('CURRENT_SELECTION');
  await input.cancelInput(selected.id);
  const plain = await input.enqueueInput({ ...message(session?.id ?? null, 'off'), mode: 'auto', text: 'Plain correction', objective: '/missing Old objective' });
  const next = await input.claimBrowserInput(plain.id, 'plain-owner', session?.conversationId ?? null, true);
  expect(next?.text).not.toContain('# Selected skill');
  expect(next?.text).toContain('Plain correction');
  await input.cancelInput(plain.id);
});
it('keeps generated slash-leading checkpoints literal until the user explicitly edits one', async () => {
  const config = defaultConfig();
  await saveConfig({ ...config, ui: { ...config.ui, finishTool: true } });
  const session = await createSession({ title: 'Generated checkpoint', conversationId: randomUUID() });
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'finish', text: 'First check', stages: ['/missing Generated check'] });
  const checkpoint = (await input.listInputs()).find(item => item.id !== row.id && item.sessionId === session.id)!;
  expect(checkpoint.authoredSource).toBe('none');
  await input.cancelInput(row.id);
  const offered = await input.offerToolInput(session.id, session.conversationId, 'checkpoint-tool', Date.now(), true);
  expect(offered.messages.map(item => item.text).join('\n')).toContain('/missing Generated check');
  const editable = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'finish', text: '/missing Generated check', authoredSource: 'none' });
  expect(await input.editQueuedInput(editable.id, '/missing Human-selected correction')).toBe(true);
  expect((await input.listInputs()).find(item => item.id === editable.id)?.authoredSource).toBe('text');
});
it('freezes the complete current prompt for each new chat and leaves the authored input intact', async () => {
  const config = defaultConfig();
  const standing = 'ä 🐱 Complete standing guidance\n'.repeat(100) + 'FINAL_STANDING_MARKER';
  await saveConfig({ ...config, mcp: { ...config.mcp, instructions: standing } });
  const first = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', text: 'First request' });
  const canonical = await currentCoreInstructions();
  const claim = await input.claimBrowserInput(first.id, 'exact-document', null, true);
  expect(claim?.text).toBe(prependUserPrompt('First request', canonical));
  expect(claim?.text).toContain(standing);
  expect((await input.listInputs()).find(row => row.id === first.id)?.text).toBe('First request');
  await saveConfig({ ...config, mcp: { ...config.mcp, instructions: 'Updated standing guidance' } });
  expect((await input.claimBrowserInput(first.id, 'exact-document', null, true))?.text).toBe(claim?.text);
  await input.cancelInput(first.id);
  const second = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', text: 'Second request' });
  const next = await input.claimBrowserInput(second.id, 'next-document', null, true);
  expect(next?.text).toBe(prependUserPrompt('Second request', await currentCoreInstructions()));
  expect(userPromptText(next!.text)).toBe('Second request');
});

it.each(['off', 'goal', 'loop'] as const)('does not repeat setup in an existing chat with %s enabled', async automation => {
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Existing executor', conversationId });
  const row = await input.enqueueInput({ ...message(session.id, automation), mode: 'auto', text: 'Continue the original work' });
  const claim = await input.claimBrowserInput(row.id, 'followup-page', conversationId, true);
  expect(claim?.text).toBe('Continue the original work');
  input.resetInputForTests();
  expect((await input.claimBrowserInput(row.id, 'followup-page', conversationId, true))?.text).toBe(claim?.text);
});

it('delivers only the selected project AGENTS.md, freezes claims across restart, and budgets the Astra appendix before cutting', async () => {
  const folder = path.join(directory, 'project-' + randomUUID());
  await fs.mkdir(folder);
  const file = path.join(folder, 'AGENTS.md');
  await fs.writeFile(file, 'PROJECT_HEAD\n' + 'project instructions\n'.repeat(30000) + '\nPROJECT_TAIL');
  const config = defaultConfig();
  await saveConfig({ ...config, roots: [{ name: 'project', path: folder }], ui: { ...config.ui, finishTool: true } });
  const project = await addProject(folder);
  const request = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', projectId: project.id,
    model: 'gpt-6-pro', reasoningEffort: 'pro' });
  const claim = await input.claimBrowserInput(request.id, 'project-document', null, true);
  expect(claim!.text.length).toBeLessThanOrEqual(96000);
  expect(claim!.text).toContain(await currentCoreInstructions());
  expect(claim!.text).toContain('PROJECT_HEAD');
  expect(claim!.text).not.toContain('PROJECT_TAIL');
  expect(claim!.text).toContain('Read AGENTS.md yourself');
  expect(userPromptText(claim!.text)).toBe(request.text + '\n\n' + finishInstruction());
  expect((await input.listInputs()).find(row => row.id === request.id)!.text).toBe(request.text);
  await fs.writeFile(file, 'PROJECT_CHANGED');
  input.resetInputForTests();
  expect((await input.claimBrowserInput(request.id, 'project-document', null, true))!.text).toBe(claim!.text);
  await input.cancelInput(request.id);
  const normal = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto' });
  const ordinary = await input.claimBrowserInput(normal.id, 'ordinary-document', null);
  expect(ordinary!.text).not.toMatch(/PROJECT_HEAD|PROJECT_CHANGED|# AGENTS.md instructions for/);
  await input.cancelInput(normal.id);
  const session = await createSession({ title: 'Project follow-up', conversationId: 'project-followup-chat' });
  await assignSessionProject(session.id, project.id);
  const followup = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto' });
  const tool = await input.offerToolInput(session.id, session.conversationId, 'project-tool-call', Date.now());
  expect(tool.messages).toHaveLength(1);
  expect(tool.messages[0]!.text).not.toMatch(/PROJECT_CHANGED|COS_CONTEXT/);
  expect((await input.listInputs()).find(row => row.id === followup.id)!.deliveryText).toBe(followup.text);
});
it.each(['finish', 'after-turn'] as const)('wakes browser delivery after a committed final makes %s input eligible', async mode => {
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Final-boundary wake', conversationId });
  await post('/events', { conversationId, events: [{ kind: 'turn_start', turnId: 'wake-turn', time: Date.now() }] });
  const queued = await input.enqueueInput({ ...message(session.id, 'off'), mode });
  expect(await input.pendingBrowserInputs()).toEqual([]);
  const snapshots: ReturnType<typeof input.pendingBrowserInputs>[] = [];
  const wake = vi.spyOn(browserWake, 'wakeBrowserWork').mockImplementation(() => { snapshots.push(input.pendingBrowserInputs()); });
  try {
    const complete = await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId: 'wake-turn', outcome: 'completed', time: Date.now() + 1 }] });
    expect(complete.status).toBe(200);
    expect(wake).toHaveBeenCalled();
    expect((await Promise.all(snapshots)).some(rows => rows.some(row => row.id === queued.id))).toBe(true);
    // The notification only prompts a read: it must not consume or claim input.
    expect((await input.listInputs()).find(row => row.id === queued.id)?.state).toBe('queued');
    const claim = await input.claimBrowserInput(queued.id, 'checkpoint-page', conversationId, true);
    expect(claim?.text).toBe(queued.text);
  } finally { wake.mockRestore(); }
});
describe('IPC input delivery and Goal control integration', () => {
  it.each([3, 5])('adds the shared %s-minute finish instruction to Astra opening input and excludes other models', async lead => {
    const config = defaultConfig();
    await saveConfig({ ...config, ui: { ...config.ui, finishTool: true, finishLeadMinutes: lead } });
    const request = { ...message(null, 'off'), model: 'gpt-6-pro', reasoningEffort: 'pro' };
    await input.enqueueInput(request as Parameters<typeof input.enqueueInput>[0]);
    const claimed = await input.claimBrowserInput(request.id, 'opening', null);
    expect(userPromptText(claimed!.text)).toBe(request.text + '\n\n' + finishInstruction(lead));
    expect((await input.listInputs()).find(row => row.id === request.id)?.text).toBe(request.text);
    await saveConfig(config);
    input.resetInputForTests();
    expect((await input.listInputs()).find(row => row.id === request.id)?.deliveryText).toBe(claimed?.text);
    await input.cancelInput(request.id);

    const ordinary = message(null, 'off');
    await input.enqueueInput(ordinary as Parameters<typeof input.enqueueInput>[0]);
    expect(userPromptText((await input.claimBrowserInput(ordinary.id, 'disabled', null))!.text)).toBe(ordinary.text);
    await input.cancelInput(ordinary.id);
    await saveConfig({ ...config, ui: { ...config.ui, finishTool: true, finishLeadMinutes: lead } });
    const sol = { ...message(null, 'off'), model: 'gpt-5.6-sol', reasoningEffort: 'high' };
    await input.enqueueInput(sol as Parameters<typeof input.enqueueInput>[0]);
    expect(userPromptText((await input.claimBrowserInput(sol.id, 'sol', null))!.text)).toBe(sol.text);
    await input.cancelInput(sol.id);
    const chat = await createSession({ title: 'Existing native chat', conversationId: randomUUID() });
    const later = message(chat.id, 'off');
    await input.enqueueInput(later as Parameters<typeof input.enqueueInput>[0]);
    expect((await input.claimBrowserInput(later.id, 'later', chat.conversationId))!.text).toBe(later.text);
    await input.cancelInput(later.id);
  });
  it('requires an exact plugin claim and matching schema before a refresh completion', async () => {
    await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, autoRefreshPlugins: true } });
    const { publishPluginSurface, resetPluginRefreshForTests, setPluginRefreshTunnelGraceForTests } = await import('../src/main/plugin-refresh.js');
    resetPluginRefreshForTests(); setPluginRefreshTunnelGraceForTests(0);
    const tools = [{ name: 'read', description: 'Read a file', inputSchema: { type: 'object', properties: {} } }];
    publishPluginSurface('core', 'Chat On Steroids Core', 'test', 'Synthetic instructions', tools);
    const requests = (await post('/plugin-refresh', { action: 'pending' })).body.requests;
    expect(requests).toHaveLength(1);
    const identity = { id: requests[0].id, appId: 'asdk_app_synthetic' };
    expect((await post('/plugin-refresh', { ...identity, action: 'claim', connectorName: 'Wrong', tools })).body.ok).toBe(false);
    expect((await post('/plugin-refresh', { ...identity, action: 'claim', connectorName: 'Chat On Steroids Core', tools })).body.ok).toBe(false);
    expect((await post('/plugin-refresh', { ...identity, action: 'claim', connectorName: 'Chat On Steroids Core', tools: [{ ...tools[0], description: 'Old declaration' }] })).body.ok).toBe(true);
    expect((await post('/plugin-refresh', { ...identity, action: 'complete', tools: [] })).body.ok).toBe(false);
    expect((await post('/plugin-refresh', { ...identity, action: 'complete', tools, versionId: 'asdk_app_v_synthetic' })).body.ok).toBe(true);
    resetPluginRefreshForTests();
  });
  it.each([false, true])('migrates a legacy consumed refresh only through an exact read-only tunnel receipt (automatic=%s)', async automatic => {
    const base = defaultConfig();
    await saveConfig({ ...base, ui: { ...base.ui, autoRefreshPlugins: automatic }, tunnel: { ...base.tunnel, tunnelId: 'tunnel_core00001' } });
    const plugin = await import('../src/main/plugin-refresh.js');
    const { readDurable } = await import('../src/main/durable.js');
    plugin.resetPluginRefreshForTests(); plugin.setPluginRefreshTunnelGraceForTests(0);
    try {
      const tools = [{ name: 'read', description: 'Current', inputSchema: { type: 'object', properties: {} } }];
      plugin.publishPluginSurface('core', 'Chat On Steroids Core', 'test', '', tools);
      const schemaId = plugin.pluginRefreshPublications()[0]!.schemaId;
      await writeDurableNow('plugin-refresh', [{ surface: 'core', id: randomUUID(), schemaId,
        appId: 'asdk_app_legacy_consumed', completedSchemaId: null, attempted: true, manual: false }]);
      if (!automatic) await plugin.requestPluginRefreshes(APP_VERSION, ['core']);
      const [request] = (await post('/plugin-refresh', { action: 'pending' })).body.requests;
      expect(request).toMatchObject({ observeOnly: true, appId: 'asdk_app_legacy_consumed' });
      expect((await plugin.pluginRefreshStatuses()).core?.state).toBe('unknown');
      const receipt = { id: request.id, appId: request.appId, connectorName: request.connectorName, tools };
      expect((await post('/plugin-refresh', { ...receipt, action: 'claim', tools: [{ ...tools[0], description: 'Old' }], tunnelId: 'tunnel_core00001' })).body.ok).toBe(false);
      for (const override of [{}, { tunnelId: 'tunnel_foreign01' },
        { tunnelId: 'tunnel_core00001', appId: 'asdk_app_foreign' },
        { tunnelId: 'tunnel_core00001', tools: [{ ...tools[0], description: 'Different schema' }] }]) {
        expect((await post('/plugin-refresh', { ...receipt, action: 'current', ...override })).body.ok).toBe(false);
      }
      expect((await readDurable('plugin-refresh') as any[])[0]).toMatchObject({ attempted: true, appId: receipt.appId });
      expect((await post('/plugin-refresh', { ...receipt, action: 'current', tunnelId: 'tunnel_core00001' })).body.ok).toBe(true);
      expect((await plugin.pluginRefreshStatuses()).core?.state).toBe('current');
      expect((await post('/plugin-refresh', { action: 'pending' })).body.requests).toEqual([]);
    } finally { plugin.resetPluginRefreshForTests(); }
  });

  it('accepts a stale connector only by the tunnel id configured for its surface', async () => {
    const base = defaultConfig();
    await saveConfig({ ...base, ui: { ...base.ui, autoRefreshPlugins: true }, tunnel: { ...base.tunnel, tunnelId: 'tunnel_core00001', desktopTunnelId: 'tunnel_desk00001' } });
    const { publishPluginSurface, resetPluginRefreshForTests, setPluginRefreshTunnelGraceForTests } = await import('../src/main/plugin-refresh.js');
    resetPluginRefreshForTests(); setPluginRefreshTunnelGraceForTests(0);
    await writeDurableNow('plugin-refresh', []);
    const tools = [{ name: 'computer', description: 'Current', inputSchema: { type: 'object', properties: {} } }];
    publishPluginSurface('desktop', 'Chat On Steroids Desktop', 'test', '', tools);
    const [request] = (await post('/plugin-refresh', { action: 'pending' })).body.requests;
    const claim = (tunnelId?: string) => post('/plugin-refresh', { id: request.id, appId: 'asdk_app_desktop', action: 'claim', connectorName: 'Chat On Steroids Desktop', tools: [{ name: 'observe', description: 'Old', inputSchema: { type: 'object' } }], tunnelId });
    expect((await claim()).body.ok).toBe(false);
    expect((await claim('tunnel_core00001')).body.ok).toBe(false); // Core's tunnel is not Desktop's
    expect((await claim('tunnel_desk00001')).body.ok).toBe(true);
    resetPluginRefreshForTests();
  });
  it('offers nothing while automatic plugin refresh is off and revokes an already offered claim without removing the backend', async () => {
    const plugin = await import('../src/main/plugin-refresh.js');
    // Fresh installs start with it on (config.test.ts); this is the switch turned off.
    const configure = (enabled: boolean) => saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, autoRefreshPlugins: enabled } });
    await configure(false);
    plugin.resetPluginRefreshForTests(); plugin.setPluginRefreshTunnelGraceForTests(0);
    await writeDurableNow('plugin-refresh', []);
    const tools = [{ name: 'read', description: 'Current declaration', inputSchema: { type: 'object', properties: {} } }];
    plugin.publishPluginSurface('core', 'Chat On Steroids Core', 'test', '', tools);
    const saved = (await plugin.pendingPluginRefreshes())[0]!;
    expect(saved).toBeDefined();
    expect((await post('/plugin-refresh', { action: 'pending' })).body.requests).toEqual([]);
    expect((await post('/status', { openConversations: [] })).body.pluginRefreshRequests).toEqual([]);
    await configure(true);
    expect((await post('/plugin-refresh', { action: 'pending' })).body.requests[0].id).toBe(saved.id);
    expect((await post('/status', { openConversations: [] })).body.pluginRefreshRequests).toHaveLength(1);
    const claim = { action: 'claim', id: saved.id, appId: 'asdk_app_off_on_test', connectorName: 'Chat On Steroids Core', tools: [{ ...tools[0], description: 'Older declaration' }] };
    await configure(false);
    expect((await post('/plugin-refresh', claim)).body).toMatchObject({ ok: false, error: 'automatic_refresh_disabled' });
    await configure(true);
    expect((await post('/plugin-refresh', claim)).body.ok).toBe(true);
    await configure(false);
    // A click already accepted while enabled may still report its real result.
    expect((await post('/plugin-refresh', { ...claim, action: 'complete', tools })).body.ok).toBe(true);
    plugin.resetPluginRefreshForTests(); plugin.setPluginRefreshTunnelGraceForTests(0);
  });
  it('delivers an explicit Update all refresh over the bridge while the automatic preference remains off', async () => {
    const config = { ...defaultConfig(), ui: { ...defaultConfig().ui, autoRefreshPlugins: false } };
    await saveConfig(config);
    const plugin = await import('../src/main/plugin-refresh.js');
    plugin.resetPluginRefreshForTests(); plugin.setPluginRefreshTunnelGraceForTests(0);
    await writeDurableNow('plugin-refresh', []);
    const tools = [{ name: 'read', description: 'Current', inputSchema: { type: 'object', properties: {} } }];
    plugin.publishPluginSurface('core', 'Chat On Steroids Core', 'test', '', tools);
    await plugin.requestPluginRefreshes(APP_VERSION);
    const pending = (await post('/plugin-refresh', { action: 'pending' })).body.requests;
    expect(pending).toHaveLength(1);
    expect((await post('/status', { openConversations: [] })).body.pluginRefreshRequests).toHaveLength(1);
    const claim = { action: 'claim', id: pending[0].id, appId: 'asdk_app_explicit_update', connectorName: 'Chat On Steroids Core', tools: [{ ...tools[0], description: 'Old' }] };
    expect((await post('/plugin-refresh', claim)).body.ok).toBe(true);
    expect((await post('/plugin-refresh', { ...claim, action: 'complete', tools })).body.ok).toBe(true);
    expect(getConfig().ui.autoRefreshPlugins).toBe(false);
    expect((await post('/plugin-refresh', { action: 'pending' })).body.requests).toEqual([]);
    plugin.publishPluginSurface('desktop', 'Desktop', 'test', '', tools);
    expect((await post('/status', { openConversations: [] })).body.pluginRefreshRequests.map((row: any) => row.surface)).toEqual(['core']);
    plugin.resetPluginRefreshForTests(); plugin.setPluginRefreshTunnelGraceForTests(0);
  });
  it('accepts a manual plugin-refresh terminal state and removes it from browser pickup', async () => {
    await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, autoRefreshPlugins: true } });
    const { publishPluginSurface, resetPluginRefreshForTests, setPluginRefreshTunnelGraceForTests } = await import('../src/main/plugin-refresh.js');
    resetPluginRefreshForTests(); setPluginRefreshTunnelGraceForTests(0);
    const tools = [{ name: 'read', description: 'Read current', inputSchema: { type: 'object', properties: {} } }];
    const installed = [{ ...tools[0], description: 'Read old' }];
    publishPluginSurface('core', 'Chat On Steroids Core', 'test', 'Synthetic instructions', tools);
    const request = (await post('/plugin-refresh', { action: 'pending' })).body.requests[0];
    const manual = await post('/plugin-refresh', { ...request, appId: 'asdk_app_synthetic', action: 'manual', connectorName: 'Chat On Steroids Core', tools: installed, error: 'Recreate or republish this custom app.' });
    expect(manual.body.ok).toBe(true);
    expect((await post('/plugin-refresh', { action: 'pending' })).body.requests).toEqual([]);
    resetPluginRefreshForTests();
  });
  it.each(['browser', 'tool'] as const)('records %s receipt text and pixels through the real IPC hook', async (transport) => {
    const { default: sharp } = await import('sharp');
    const { readEvents } = await import('../src/main/session/store.js');
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Receipt integration', conversationId });
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#123456' } }).webp({ lossless: true }).toBuffer();
    const dataUrl = `data:image/webp;base64,${bytes.toString('base64')}`;
    const authored = { ...message(session.id, 'off'), images: [{ name: 'example.webp', dataUrl }] };
    expect((await handlers.get('sessions:send')!(null, authored)).ok).toBe(true);
    expect((await readEvents(session.id)).filter(event => event.kind === 'user_message')).toHaveLength(0);
    if (transport === 'browser') {
      expect((await post('/input/claim', { id: authored.id, owner: 'exact-page', conversationId })).body.input).toBeDefined();
      expect((await post('/input/ack', { id: authored.id, owner: 'exact-page', conversationId, messageId: 'native-message' })).body.ok).toBe(true);
    } else {
      expect((await input.offerToolInput(session.id, conversationId, 'same-request', 0)).messages).toHaveLength(1);
      await input.offerToolInput(session.id, conversationId, 'same-request', Date.now() + 1);
    }
    const rows = (await readEvents(session.id)).filter(event => event.kind === 'user_message');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ inputId: authored.id, authoredText: authored.text, message: { text: authored.text } });
    const assetId = rows[0]!.kind === 'user_message' ? rows[0]!.assets![0]!.id : '';
    expect((await handlers.get('sessions:image')!(null, { id: session.id, assetId })).data).toBe(dataUrl);
    expect((await input.listInputs()).find(row => row.id === authored.id)?.historyRecorded).toBe(true);
  });
  it('publishes only nonce-bound catalog observations through HTTP and pushes completion', async () => {
    const { pendingChatModelRequest, resetChatModelsForTests } = await import('../src/main/chat-models.js');
    resetChatModelsForTests();
    expect((await handlers.get('chatModels:request')!(null, {})).data.state).toBe('pending');
    const nonce = pendingChatModelRequest()!.nonce;
    const models = [{ id: 'gpt-observed', label: 'GPT Observed', efforts: ['none', 'medium', 'high', 'xhigh'] }];
    expect((await post('/models', { nonce: randomUUID(), models })).status).toBe(409);
    pushed.mockClear();
    expect((await post('/models', { nonce, models })).body.ok).toBe(true);
    expect((await handlers.get('chatModels:get')!(null, {})).data.models).toEqual(models);
    await vi.waitFor(() => expect(pushed).toHaveBeenCalledWith('state:changed', expect.anything()));
    expect((await post('/models', { nonce, models })).status).toBe(409);
  });
  it('releases only the expected actual turn through IPC', async () => {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'End turn control', conversationId });
    await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, finishTool: true } });
    // The extension's accepted observation route owns live activity, not a durable
    // recorder row alone. Exercise that authority before asking IPC for live controls.
    const first = await post('/events', { conversationId,
      events: [{ kind: 'turn_start', turnId: 'first-held-turn', time: Date.now() }] });
    expect(first.status).toBe(200);
    expect(first.body.sessionId).toBe(session.id);
    const current = await handlers.get('sessions:controls')!(null, { id: session.id });
    expect(current.data).toMatchObject({ activeTurnId: 'first-held-turn', finishHeld: true });
    expect((await handlers.get('sessions:releaseFinish')!(null, { id: session.id, expectedTurnId: 'stale-turn' })).ok).toBe(false);
    const released = await handlers.get('sessions:releaseFinish')!(null, { id: session.id, expectedTurnId: 'first-held-turn' });
    expect(released.data.finishHeld).toBe(false);
    const second = await post('/events', { conversationId,
      events: [{ kind: 'turn_start', turnId: 'second-held-turn', time: Date.now() + 1 }] });
    expect(second.status).toBe(200);
    expect(second.body.sessionId).toBe(session.id);
    expect((await handlers.get('sessions:releaseFinish')!(null, { id: session.id, expectedTurnId: 'first-held-turn' })).ok).toBe(false);
    expect((await handlers.get('sessions:controls')!(null, { id: session.id })).data.finishHeld).toBe(true);
  });
  it('shares selected-chat objectives with the extension and projects objective-only Goal', async () => {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Objective control', conversationId });
    const call = (name: string, extra = {}) => handlers.get(name)!(null, { id: session.id, ...extra });
    await goal.setGoalObjectiveNow(conversationId, 'Legacy objective');
    expect(goal.goalSwitchFor(conversationId)).toMatchObject({ enabled: false, own: false });
    expect((await call('sessions:controls')).data).toMatchObject({ objective: 'Legacy objective', automation: 'goal' });
    const saved = await call('sessions:objective', { text: '  Follow this objective  ', mode: 'loop' });
    expect(saved.ok).toBe(true);
    expect(saved.data).toMatchObject({ objective: 'Follow this objective', automation: 'loop' });
    expect(goal.goalObjectiveFor(conversationId)).toBe('Follow this objective');
    expect(goal.goalSwitchFor(conversationId)).toMatchObject({ enabled: true, mode: 'loop', own: true });
    const extension = await post('/goal/objective', { conversationId, text: 'Updated in browser', mode: 'goal' });
    expect(extension.status).toBe(200);
    expect((await call('sessions:controls')).data).toMatchObject({ objective: 'Updated in browser', automation: 'goal' });
    const destination = randomUUID();
    expect(await rebindSession(session.id, conversationId, destination)).toBe(true);
    expect((await call('sessions:objective', { text: 'Current destination', mode: 'loop' })).data.conversationId).toBe(destination);
    expect(goal.goalObjectiveFor(conversationId)).toBe('Updated in browser');
    const { setChatBlocked } = await import('../src/main/session/blocked-chats.js');
    setChatBlocked(destination, true);
    expect((await call('sessions:objective', { text: 'Forbidden replacement', mode: 'goal' })).error).toBe('chat_blocked');
    expect(goal.goalObjectiveFor(destination)).toBe('Current destination');
    expect((await call('sessions:objective', { text: '', mode: 'goal' })).data).toMatchObject({ objective: '', automation: 'off' });
    expect(goal.goalSwitchFor(destination)).toMatchObject({ enabled: false, mode: 'loop' });
    setChatBlocked(destination, false);
    await goal.registerGoalDecisionChat(destination);
    expect((await call('sessions:objective', { text: 'Not a source', mode: 'goal' })).error).toBe('goal_worker_chat');
  });
  it('controls exact durable sessions and withdraws Goal without sending new input', async () => {
    const id = randomUUID();
    const session = await createSession({ title: 'Controls', conversationId: id });
    const call = (name: string, extra = {}) => handlers.get(name)!(null, { id: session.id, ...extra });
    const before = (await input.listInputs()).length;
    expect((await call('sessions:automation', { automation: 'goal' })).data.automation).toBe('goal');
    expect((await call('sessions:automation', { automation: 'loop' })).data.automation).toBe('loop');
    expect((await call('sessions:automation', { automation: 'off' })).data.automation).toBe('off');
    expect((await input.listInputs()).length).toBe(before);
    const destination = randomUUID();
    expect(await rebindSession(session.id, id, destination)).toBe(true);
    expect((await call('sessions:automation', { automation: 'goal' })).data.conversationId).toBe(destination);
    expect(goal.goalSwitchFor(id).enabled).toBe(false);
    for (const channel of ['sessions:controls', 'sessions:automation', 'sessions:compact', 'sessions:cancelCompaction']) {
      expect((await handlers.get(channel)!(null, { id: randomUUID(), automation: 'goal' })).ok).toBe(false);
    }
  });
  it('rejects a superseded current attachment before changing either control ledger', async () => {
    const store = await import('../src/main/session/store.js');
    const session = await createSession({ title: 'Superseded control fence', conversationId: randomUUID() });
    const proof = vi.spyOn(store, 'conversationWasSuperseded').mockResolvedValue(true);
    try {
      for (const channel of ['sessions:controls', 'sessions:automation', 'sessions:compact', 'sessions:cancelCompaction']) {
        expect((await handlers.get(channel)!(null, { id: session.id, automation: 'goal' })).error).toBe('conversation_superseded');
      }
      expect(goal.goalSwitchFor(session.conversationId!).own).toBe(false);
    } finally { proof.mockRestore(); }
  });
  it('uses one idempotent continuation ticket and permits cancellation while blocked', async () => {
    const { setChatBlocked } = await import('../src/main/session/blocked-chats.js');
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Compact controls', conversationId });
    const first = await handlers.get('sessions:compact')!(null, { id: session.id });
    expect(first.ok).toBe(true);
    expect(first.data.job.token).toBeTruthy();
    const repeated = await handlers.get('sessions:compact')!(null, { id: session.id });
    expect(repeated.data.job.token).toBe(first.data.job.token);
    setChatBlocked(conversationId, true);
    expect((await handlers.get('sessions:compact')!(null, { id: session.id })).error).toBe('chat_blocked');
    expect((await handlers.get('sessions:automation')!(null, { id: session.id, automation: 'goal' })).error).toBe('chat_blocked');
    expect((await handlers.get('sessions:automation')!(null, { id: session.id, automation: 'off' })).ok).toBe(true);
    expect((await handlers.get('sessions:cancelCompaction')!(null, { id: session.id })).ok).toBe(true);
    setChatBlocked(conversationId, false);
  });
  it('fences durable decision helpers from Goal and compaction after reload', async () => {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Decision controls', conversationId });
    await goal.registerGoalDecisionChat(conversationId);
    expect((await handlers.get('sessions:controls')!(null, { id: session.id })).data.blocked).toBe('worker');
    expect((await handlers.get('sessions:automation')!(null, { id: session.id, automation: 'loop' })).error).toBe('worker_goal_disabled');
    expect((await handlers.get('sessions:compact')!(null, { id: session.id })).error).toBe('worker_compaction_disabled');
    expect((await handlers.get('sessions:automation')!(null, { id: session.id, automation: 'off' })).ok).toBe(true);
  });
  it('prepares fresh offline Goal before global activation and preserves authored enqueue identity', async () => {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false, backend: 'templates' } });
    const request = message(null, 'goal');
    await input.enqueueInput(request as Parameters<typeof input.enqueueInput>[0]);
    const claimed = await input.claimBrowserInput(request.id, 'offline-document', null);
    expect(userPromptText(claimed!.text)).toBe(request.text + GOAL_MARKER_INSTRUCTION);
    expect((await input.enqueueInput(request as Parameters<typeof input.enqueueInput>[0])).text).toBe(request.text);
    expect((await input.listInputs()).find(row => row.id === request.id)?.deliveryText).toBe(claimed?.text);
    await input.cancelInput(request.id);
    for (const automation of ['off', 'loop'] as const) {
      const manual = message(null, automation);
      await input.enqueueInput(manual as Parameters<typeof input.enqueueInput>[0]);
      expect(userPromptText((await input.claimBrowserInput(manual.id, automation, null))!.text)).toBe(manual.text);
      await input.cancelInput(manual.id);
    }
  });
  it('prepares scheduled tool input with the delivery backend and freezes retries across backend changes', async () => {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Scheduled offline', conversationId });
    const request = { ...message(session.id, 'goal'), dueAt: Date.now() + 60000 };
    await input.enqueueInput(request as Parameters<typeof input.enqueueInput>[0]);
    expect(await input.offerToolInput(session.id, conversationId, 'early', 0)).toEqual({ messages: [], reminder: '' });
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false, backend: 'templates' } });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(request.dueAt + 1);
    try {
      const offered = await input.offerToolInput(session.id, conversationId, 'first', 0);
      expect(offered.messages[0]?.text).toContain(request.text + GOAL_MARKER_INSTRUCTION);
      await saveConfig(defaultConfig());
      input.resetInputForTests();
      expect(await input.offerToolInput(session.id, conversationId, 'repeat', 0)).toEqual(offered);
    } finally { clock.mockRestore(); }
  });
  it('enables automation only when an existing chat receives input, retiring its old final', async () => {
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Input integration', conversationId });
    await goal.setGoalSwitchNow(conversationId, 'goal', true);
    await goal.acceptGoalReplyNow({ conversationId, sessionId: session.id, replyId: 'old-final', turnId: 'old-turn', eventSeq: 1, blocked: false });
    const request = message(session.id, 'loop');
    const enqueued = await handlers.get('sessions:send')!(null, request);
    expect(enqueued.ok).toBe(true);
    expect(goal.goalSwitchFor(conversationId).mode).toBe('goal');
    expect((await input.offerToolInput(session.id, conversationId, 'tool-request', 0)).messages).toHaveLength(1);
    expect(goal.goalSwitchFor(conversationId)).toMatchObject({ mode: 'loop', enabled: true });
    expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    await goal.setGoalSwitchNow(conversationId, 'loop', false);
    await input.offerToolInput(session.id, conversationId, 'overlapping-request', 0);
    expect(goal.goalSwitchFor(conversationId).enabled).toBe(false);
  });
  it.each([2700, 24000])('keeps one reserved session per intentional send even when opening text is identical (%s chars)', async size => {
    const store = await import('../src/main/session/store.js');
    const before = new Set((await store.listAllSessions()).map(session => session.id));
    const requests = [message(null, 'off'), message(null, 'off')].map(request => ({ ...request,
      text: 'Keep the literal `code`, $variables and multilingual text: Grüße 世界.\n'.repeat(400).slice(0, size) }));
    for (const request of requests) {
      expect((await handlers.get('sessions:send')!(null, request)).ok).toBe(true);
      const owner = `document-${request.id}`, conversationId = randomUUID(), messageId = randomUUID();
      const claim = await post('/input/claim', { id: request.id, owner, conversationId: null, requiresAuthorization: true });
      expect(claim.body.input).toMatchObject({ id: request.id, sessionId: request.id, opening: true });
      expect((await post('/input/claim', { id: request.id, owner, conversationId: null, authorize: true })).body.ok).toBe(true);
      const receipt = { id: request.id, owner, conversationId, messageId };
      expect((await post('/input/bind', receipt)).body.ok).toBe(true);
      const evidence = await post('/events', { conversationId, events: [
        { kind: 'model_selection', model: 'gpt-5.6-sol', time: Date.now() },
        { kind: 'user_message', messageId, text: claim.body.input.text, time: Date.now() }
      ] });
      expect(evidence.status).toBe(200);
      expect((await post('/input/ack', receipt)).body.ok).toBe(true);
      // An acknowledgement or route-binding replay must never mint a second owner.
      expect((await post('/input/bind', receipt)).body.ok).toBe(true);
      expect((await post('/input/ack', receipt)).body.ok).toBe(true);
      expect((await store.findSessionByConversation(conversationId, { requireUnique: true }))?.id).toBe(request.id);
      expect((await input.listInputs()).find(row => row.id === request.id)).toMatchObject({
        state: 'sent', sessionId: request.id, deliveredSessionId: request.id, conversationId, messageId
      });
      const users = await store.readRecentEvents(request.id, 10, { kinds: ['user_message'] });
      expect(users).toHaveLength(1);
    }
    expect((await store.listAllSessions()).filter(session => !before.has(session.id)).map(session => session.id).sort())
      .toEqual(requests.map(request => request.id).sort());
  });
  it('binds a new chat through HTTP ACK, applies its choice once, and pushes session change', async () => {
    const request = message(null, 'goal');
    await handlers.get('sessions:send')!(null, request);
    const claim = await post('/input/claim', { id: request.id, owner: 'document-owner', conversationId: null });
    expect(claim.body.input.automation).toBe('goal');
    const conversationId = randomUUID();
    const session = { id: request.id }; // admission reserved this exact local owner
    pushed.mockClear();
    const payload = { id: request.id, owner: 'document-owner', conversationId };
    expect((await post('/input/ack', payload)).body.ok).toBe(true);
    expect(goal.goalSwitchFor(conversationId)).toMatchObject({ enabled: true, mode: 'goal' });
    expect((await input.listInputs()).find(row => row.id === request.id)?.deliveredSessionId).toBe(session.id);
    expect(pushed).toHaveBeenCalledWith('session:changed');
    await goal.setGoalSwitchNow(conversationId, 'goal', false);
    expect((await post('/input/ack', payload)).body.ok).toBe(true);
    expect(goal.goalSwitchFor(conversationId).enabled).toBe(false);
    const wrong = randomUUID();
    expect((await post('/input/ack', { ...payload, conversationId: wrong })).status).toBe(409);
    expect(goal.goalSwitchFor(wrong).own).toBe(false);
  });
  it('retains the opening objective when Off wins before ACK and never overwrites later edits on a mode change', async () => {
    const objective = 'Keep this opening objective while switched off';
    const request = { ...message(null, 'goal'), objective };
    await handlers.get('sessions:send')!(null, request);
    await post('/input/claim', { id: request.id, owner: 'off-before-ack', conversationId: null });
    expect(await input.setInputAutomation(request.id, 'off')).toBe(true);
    const conversationId = randomUUID();
    const ack = { id: request.id, owner: 'off-before-ack', conversationId };
    expect((await post('/input/ack', ack)).body.ok).toBe(true);
    expect(goal.goalObjectiveFor(conversationId)).toBe(objective);
    expect(goal.goalSwitchFor(conversationId)).toMatchObject({ own: true, enabled: false });
    expect(goal.goalArmedFor(conversationId)).toBe(false);
    const saved = await import('../src/main/durable.js');
    expect(JSON.stringify(await saved.readDurable('goal-objectives'))).toContain(objective);
    await goal.setGoalObjectiveNow(conversationId, 'Later edited objective');
    await input.setInputAutomation(request.id, 'off');
    await post('/input/ack', ack);
    expect(goal.goalObjectiveFor(conversationId)).toBe('Later edited objective');
    expect(goal.goalArmedFor(conversationId)).toBe(false);
  });
});

it.each(['auto', 'finish'] as const)('adds one short reminder to every later Astra %s browser send without changing authored text', async mode => {
  const config = defaultConfig();
  await saveConfig({ ...config, ui: { ...config.ui, finishTool: true, finishLeadMinutes: 3 } });
  const conversationId = randomUUID();
  const chat = await createSession({ title: 'Later Astra delivery', conversationId });
  const t = Date.now();
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model: 'gpt-6-pro', reasoningEffort: 'pro', time: t },
    { kind: 'turn_start', turnId: 'previous-astra', time: t },
    { kind: 'assistant_message', turnId: 'previous-astra', messageId: 'previous-astra-final', text: 'The previous request is complete.', state: 'final', final: true, time: t + 999 },
    { kind: 'turn_end', turnId: 'previous-astra', outcome: 'completed', time: t + 1000 }
  ] });
  const request = { ...message(chat.id, 'off'), mode, afterTurn: true } as Parameters<typeof input.enqueueInput>[0];
  await input.enqueueInput(request);
  const claimed = await input.claimBrowserInput(request.id, 'later-page', conversationId, true);
  expect(claimed!.text).toBe(request.text + '\n\n' + finishInstruction(3));
  expect(claimed?.text).not.toContain('The user just sent');
  input.resetInputForTests();
  const restored = (await input.listInputs()).find(row => row.id === request.id)!;
  expect(restored.text).toBe(request.text);
  expect(restored.deliveryText).toBe(claimed?.text);
  expect(restored.deliveryText?.split(finishInstruction(3))).toHaveLength(2);
  await input.cancelInput(request.id);
  await saveConfig(config);
});

it('retires a late-confirmed cancelled desktop send after two minutes even as the only managed chat', async () => {
  const conversationId = randomUUID();
  const row = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto' });
  expect((await post('/input/claim', { id: row.id, owner: 'cancelled-send-document', conversationId: null })).status).toBe(200);
  await input.cancelInput(row.id);
  expect((await post('/input/ack', { id: row.id, owner: 'cancelled-send-document', conversationId })).status).toBe(200);
  expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'cancelled', conversationId, deliveredAt: expect.any(Number) });
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 119_000);
  try {
    const before = (await post('/status', { openConversations: [conversationId] })).body;
    expect(before.managedConversations).toContain(conversationId);
    expect(before.retiredConversations).not.toContain(conversationId);
    clock.mockReturnValue(now + 120_001);
    const after = (await post('/status', { openConversations: [conversationId] })).body;
    expect(after.retiredConversations).toContain(conversationId);
    expect(after.closableConversations).toContain(conversationId);
    const session = { id: row.sessionId! };
    const previous = (await input.listInputs()).find(item => item.id === row.id)!;
    await writeDurableNow('session-input', [previous, { ...previous, id: randomUUID(), sessionId: session.id,
      opening: undefined, state: 'sent', createdAt: now + 121_000, deliveredAt: now + 121_000, historyRecorded: true }]);
    input.resetInputForTests(); clock.mockReturnValue(now + 242_001);
    const resumed = (await post('/status', { openConversations: [conversationId] })).body;
    expect(resumed.retiredConversations).not.toContain(conversationId);
    expect(resumed.closableConversations).not.toContain(conversationId);
  } finally { clock.mockRestore(); }
});

describe('native progress silence authority', () => {
  const bridge = async () => import('../src/main/bridge.js');
  async function open(model: string, proof: 'none' | 'previous' | 'request' | 'current' = 'current') {
    await saveConfig(defaultConfig());
    const conversationId = randomUUID(), turnId = randomUUID(), questionId = randomUUID();
    const session = await createSession({ title: 'Native progress regression', conversationId });
    if (proof === 'previous') {
      await post('/events', { conversationId, events: [{ kind: 'turn_start', turnId: 'previous', time: Date.now() - 2 }] });
      await attributedMcp(conversationId);
      await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId: 'previous', outcome: 'completed', time: Date.now() - 1 }] });
    }
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model, time: Date.now() },
      { kind: 'user_message', messageId: questionId, text: 'Prepare the PDF', time: Date.now(), authoredNow: true },
      { kind: 'turn_start', turnId, time: Date.now() }
    ] });
    if (proof === 'current') await attributedMcp(conversationId);
    if (proof === 'request') await post('/events', { conversationId, events: [{ kind: 'tool_evidence', turnId, time: Date.now(),
      calls: [{ messageId: randomUUID(), tool: 'read', order: 0, answered: false, requestId: randomUUID() }] }] });
    return { conversationId, turnId, questionId, session, window: model === 'gpt-5.6-pro' ? 600_000 : 120_000 };
  }
  async function repairFor(conversationId: string) {
    await (await bridge()).sweepStaleSwarm(Date.now());
    return (await post('/status', { openConversations: [conversationId] })).body.repairs.find((row: any) => row.conversationId === conversationId);
  }
  async function confirm(conversationId: string, repair: any) {
    expect(repair?.reason).toBe('silence');
    if (repair.requiresClaim) expect((await post('/repairs/claim', { conversationId, token: repair.token })).body.allowed).toBe(true);
    await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
  }

  /**
   * A rescue that was withdrawn must not stand in for the one the chat still needs.
   *
   * The ticket is cancelled for a good reason — the chat resumed on its own, so typing into it
   * would be noise — but the check that keeps one ticket per turn counted the cancelled row all
   * the same. Watched live on 2026-09-23: a rescue filed at 20:32:35, cancelled fifteen seconds
   * later as "the source received new work", and the same turn broke again two minutes after
   * that. The second rescue was refused on the strength of the first, and the chat sat until its
   * owner typed into it.
   */
  it('files a second rescue for a turn whose first was cancelled without ever sending', async () => {
    const source = await open('gpt-5.6-sol');
    expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, false, () => true)).toBe(true);
    const first = (await input.listInputs()).find(row => row.recovery)!;
    expect(first.silenceBoundary?.turnId).toBe(source.turnId);

    // Withdrawn because the chat carried on by itself — nothing was ever sent.
    expect(await input.cancelInput(first.id)).toBe(true);
    expect((await input.listInputs()).find(row => row.id === first.id)?.state).toBe('cancelled');

    // The same turn breaks again. This is the rescue that used to be refused.
    expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, false, () => true),
      'a cancelled ticket still blocked the turn it never answered').toBe(true);
    const live = (await input.listInputs()).filter(row => row.recovery && row.state === 'queued');
    expect(live).toHaveLength(1);
    expect(live[0]!.id).not.toBe(first.id);
  });

  // 2026-10-31: an automatic Continue no page took after a stalled turn; a plain Continue in the same
  // chat was taken at once. The fallback turns it into that ordinary message, once, and only while
  // nothing newer happened in the chat.
  it('turns an automatic Continue no page took into an ordinary message, only while nothing newer happened', async () => {
    const source = await open('gpt-5.6-sol');
    expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, false, () => true)).toBe(true);
    const ticket = (await input.listInputs()).find(row => row.recovery && row.state === 'queued')!;
    // The turn is still open in the record: an ordinary message could not go out, so nothing changes.
    expect(await input.continueAsOrdinaryMessage(ticket.id, 'test')).toEqual({ refused: 'its turn is still open in the record' });
    await post('/events', { conversationId: source.conversationId, events: [
      { kind: 'turn_end', turnId: source.turnId, outcome: 'stalled', time: Date.now() }
    ] });
    // Not before it has waited long enough itself.
    expect(await input.continueAsOrdinaryMessage(ticket.id, 'test', 60 * 60_000)).toEqual({ refused: 'it is not old enough yet' });
    const outcome = await input.continueAsOrdinaryMessage(ticket.id, 'not claimed after its reloads');
    const ordinary = 'row' in outcome ? outcome.row : null;
    expect(ordinary).toMatchObject({ id: ticket.id, text: ticket.text, mode: 'auto', state: 'queued', continuedFrom: 'recovery' });
    // Still the app's own send: the send check asks before it goes (CodeRabbit on #1960).
    expect(input.automaticSendKind(ordinary!)).toBe('continue');
    expect(ordinary).not.toHaveProperty('recovery');
    expect(ordinary).not.toHaveProperty('silenceBoundary');
    expect(logger.getLog().some(entry => entry.message.includes(`input ${ticket.id}: no page took the automatic Continue (not claimed after its reloads); sending it as an ordinary message`))).toBe(true);
    // Offered like a typed message, and only once converted.
    expect((await input.pendingBrowserInputs()).find(row => row.id === ticket.id)).toEqual(expect.not.objectContaining({ recovery: expect.anything() }));
    expect(await input.continueAsOrdinaryMessage(ticket.id, 'again')).toEqual({ refused: 'it is no longer a queued automatic Continue' });
    expect(ordinary).toMatchObject({ continuesQuestionId: ticket.recovery!.questionId });
  });

  // CodeRabbit on #1960: the converted Continue keeps its question and is still checked until Send.
  it('withdraws a Continue sent on as an ordinary message once the person asks something newer', async () => {
    const source = await open('gpt-5.6-sol');
    expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, false, () => true)).toBe(true);
    const ticket = (await input.listInputs()).find(row => row.recovery && row.state === 'queued')!;
    await post('/events', { conversationId: source.conversationId, events: [
      { kind: 'turn_end', turnId: source.turnId, outcome: 'stalled', time: Date.now() }
    ] });
    expect(await input.continueAsOrdinaryMessage(ticket.id, 'test')).toHaveProperty('row');
    await post('/events', { conversationId: source.conversationId, events: [
      { kind: 'user_message', messageId: randomUUID(), text: 'Do this instead', time: Date.now(), authoredNow: true }
    ] });
    expect(await input.claimBrowserInput(ticket.id, 'page-owner', source.conversationId, true)).toBeNull();
    expect((await input.listInputs()).find(row => row.id === ticket.id)).toMatchObject({
      state: 'cancelled', error: 'Automatic Continue cancelled: another user message arrived.'
    });
  });

  it('sends an automatic Continue no page claims as an ordinary message after a reload and ten minutes, instead of stopping', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const source = await open('gpt-5.6-sol');
      expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, false, () => true)).toBe(true);
      const ticket = (await input.listInputs()).find(row => row.recovery && row.state === 'queued')!;
      await post('/events', { conversationId: source.conversationId, events: [
        { kind: 'turn_end', turnId: source.turnId, outcome: 'stalled', time: now }
      ] });
      // The page reloads on the pickup schedule and never claims the ticket.
      let reloads = 0;
      for (let minute = 1; minute <= 16; minute++) {
        now += 60_000;
        await (await bridge()).sweepStaleSwarm(now);
        const repairs = (await post('/status', { openConversations: [source.conversationId] })).body.repairs ?? [];
        for (const repair of repairs.filter((row: any) => row.conversationId === source.conversationId)) {
          if (repair.requiresClaim) await post('/repairs/claim', { conversationId: source.conversationId, token: repair.token });
          await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [source.conversationId] });
          reloads += 1;
        }
        if (!(await input.listInputs()).find(row => row.id === ticket.id)?.recovery) break;
      }
      const row = (await input.listInputs()).find(entry => entry.id === ticket.id)!;
      expect(row).toMatchObject({ state: 'queued', mode: 'auto', text: ticket.text });
      expect(row.recovery).toBeUndefined();
      expect(row.pickupRecovery?.stoppedAt).toBeUndefined();
      // The silence reload and at most two pickup reloads: no third reload and no stop.
      expect(reloads).toBeGreaterThanOrEqual(2);
      expect(reloads).toBeLessThanOrEqual(3);
      expect(logger.getLog().some(entry => entry.message.includes(`input ${ticket.id}: no page took the automatic Continue (not claimed after`))).toBe(true);
      expect((await input.pendingBrowserInputs()).some(entry => entry.id === ticket.id)).toBe(true);
    } finally { clock.mockRestore(); }
  });

  // CodeRabbit on #2030: while its pages refuse it because the chat shows another last question, the
  // Continue is not turned into an ordinary message, which would lose that check.
  it('does not send a Continue on as an ordinary message while its pages say the question changed', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const source = await open('gpt-5.6-sol');
      expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, false, () => true)).toBe(true);
      const ticket = (await input.listInputs()).find(row => row.recovery && row.state === 'queued')!;
      await post('/events', { conversationId: source.conversationId, events: [
        { kind: 'turn_end', turnId: source.turnId, outcome: 'stalled', time: now }
      ] });
      for (let minute = 1; minute <= 16; minute++) {
        now += 60_000;
        await post('/page-note', { note: 'input-held', reason: 'recovery-question-changed', inputId: ticket.id, conversationId: source.conversationId });
        await (await bridge()).sweepStaleSwarm(now);
        const repairs = (await post('/status', { openConversations: [source.conversationId] })).body.repairs ?? [];
        for (const repair of repairs.filter((row: any) => row.conversationId === source.conversationId)) {
          if (repair.requiresClaim) await post('/repairs/claim', { conversationId: source.conversationId, token: repair.token });
          await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [source.conversationId] });
        }
      }
      const row = (await input.listInputs()).find(entry => entry.id === ticket.id)!;
      expect(row.recovery, 'it was sent on as an ordinary message while the question no longer matched').toBeDefined();
      expect(row.continuedFrom).toBeUndefined();
    } finally { clock.mockRestore(); }
  });

  // 2026-10-31: the person's one click sends a waiting automatic Continue now, as an ordinary message.
  it('sends a waiting automatic Continue now when the person asks, without waiting ten minutes', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const source = await open('gpt-5.6-sol');
      expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, false, () => true)).toBe(true);
      const ticket = (await input.listInputs()).find(row => row.recovery && row.state === 'queued')!;
      await post('/events', { conversationId: source.conversationId, events: [
        { kind: 'turn_end', turnId: source.turnId, outcome: 'stalled', time: now }
      ] });
      now += 3 * 60_000;
      // Its quick tries ran out: the chat shows the stopped Continue, with its button.
      const stoppedAt = now;
      await writeDurableNow('session-input', (await input.listInputs()).map(entry => entry.id === ticket.id
        ? { ...entry, pickupRecovery: { attempts: 3, stoppedAt } } : entry));
      input.resetInputForTests();
      const bridgeModule = await bridge();
      expect((await bridgeModule.sessionControlsFor(source.session.id)).recovery).toContainEqual(expect.objectContaining({ kind: 'pickup-stopped', next: 'continue', deadline: stoppedAt }));
      // The caller's last gate runs inside the conversion: refusing it leaves the automatic Continue as it was.
      expect(await input.continueAsOrdinaryMessage(ticket.id, 'gate test', 0, () => 'ChatGPT limits its chat\'s history'))
        .toEqual({ refused: 'ChatGPT limits its chat\'s history' });
      expect((await input.listInputs()).find(entry => entry.id === ticket.id)).toMatchObject({ state: 'queued', recovery: expect.anything() });
      // Queued as an ordinary message: that is no delivery yet, and the answer says so (CodeRabbit on #1979).
      expect(await bridgeModule.pickupNow(source.session.id, { next: 'continue', stoppedAt }, now)).toEqual({ ok: true, did: 'queued' });
      const row = (await input.listInputs()).find(entry => entry.id === ticket.id)!;
      expect(row).toMatchObject({ state: 'queued', mode: 'auto', text: ticket.text, continuedFrom: 'recovery' });
      expect(row.recovery).toBeUndefined();
      expect(logger.getLog().some(entry => entry.message.includes(`the person queued the automatic Continue in ${source.conversationId} now`))).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it('says once why an automatic Continue is not sent as an ordinary message yet (CodeRabbit on #1960)', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const source = await open('gpt-5.6-sol');
      expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, false, () => true)).toBe(true);
      const ticket = (await input.listInputs()).find(row => row.recovery && row.state === 'queued')!;
      // The turn stays open in the record: the page reloads on schedule and never claims it.
      for (let minute = 1; minute <= 16; minute++) {
        now += 60_000;
        await (await bridge()).sweepStaleSwarm(now);
        const repairs = (await post('/status', { openConversations: [source.conversationId] })).body.repairs ?? [];
        for (const repair of repairs.filter((row: any) => row.conversationId === source.conversationId)) {
          if (repair.requiresClaim) await post('/repairs/claim', { conversationId: source.conversationId, token: repair.token });
          await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [source.conversationId] });
        }
      }
      expect((await input.listInputs()).find(row => row.id === ticket.id)?.recovery).toBeDefined();
      expect(logger.getLog().map(entry => entry.message).filter(line => line.includes(`automatic Continue in ${source.conversationId} is not sent as an ordinary message yet`))).toEqual([
        `bridge: the automatic Continue in ${source.conversationId} is not sent as an ordinary message yet — its turn is still open in the record`
      ]);
    } finally { clock.mockRestore(); }
  });

  it('leaves an automatic Continue alone once the person asked something newer', async () => {
    const source = await open('gpt-5.6-sol');
    expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, false, () => true)).toBe(true);
    const ticket = (await input.listInputs()).find(row => row.recovery && row.state === 'queued')!;
    await post('/events', { conversationId: source.conversationId, events: [
      { kind: 'turn_end', turnId: source.turnId, outcome: 'stalled', time: Date.now() },
      { kind: 'user_message', messageId: randomUUID(), text: 'Actually, do this instead', time: Date.now(), authoredNow: true }
    ] });
    // The newer question already withdrew the Continue; either way it is never sent as an ordinary message.
    expect(await input.continueAsOrdinaryMessage(ticket.id, 'test')).toHaveProperty('refused');
    const left = (await input.listInputs()).find(row => row.id === ticket.id)!;
    expect(left).toMatchObject({ recovery: expect.anything() });
    expect(left.continuedFrom).toBeUndefined();
  });

  it('keeps authored queued work ahead of automatic Continue after a committed handoff', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const source = await open('gpt-5.6-sol');
      expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, false, () => true)).toBe(true);
      const recovery = (await input.listInputs()).find(row => row.recovery)!;
      expect(await input.claimBrowserInput(recovery.id, 'old-document', source.conversationId, true)).not.toBeNull();
      expect(await input.authorizeBrowserInput(recovery.id, 'old-document', source.conversationId)).toBe(true);
      const queued = await input.enqueueInput({ ...message(source.session.id, 'off'), mode: 'after-turn', text: 'Check the original requirement next.' });
      const destination = randomUUID(), nextTurn = randomUUID();
      expect(await rebindSession(source.session.id, source.conversationId, destination)).toBe(true);
      input.resetInputForTests();
      await post('/events', { conversationId: destination, events: [
        { kind: 'model_selection', model: 'gpt-5.6-sol', time: ++now },
        { kind: 'user_message', messageId: randomUUID(), text: 'Continue the original task', time: now, authoredNow: true },
        { kind: 'turn_start', turnId: nextTurn, time: now }
      ] });
      await attributedMcp(destination);
      expect(await input.fileRecoveryInput(source.session.id, destination, nextTurn, false, () => true)).toBe(false);
      expect((await input.listInputs()).find(row => row.id === queued.id)).toEqual(queued);
      expect((await input.listInputs()).find(row => row.id === recovery.id)?.state).toBe('cancelled');
      await post('/events', { conversationId: destination, events: [
        { kind: 'assistant_message', turnId: nextTurn, messageId: randomUUID(), text: 'The current task is done.', state: 'final', final: true, time: ++now },
        { kind: 'turn_end', turnId: nextTurn, outcome: 'completed', time: ++now }
      ] });
      expect((await input.pendingBrowserInputs()).find(row => row.id === queued.id)).toMatchObject({ conversationId: destination, supersededConversationId: source.conversationId });
      expect(await input.claimBrowserInput(queued.id, 'next-document', destination, true)).toMatchObject({ text: queued.text });
      expect(await input.authorizeBrowserInput(queued.id, 'next-document', destination)).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it.each(['authored', 'foreign', 'unnamed', 'missing-session', 'companion'] as const)(
    'keeps an uncertain %s browser claim through a handoff and restart', async kind => {
      const source = await open('gpt-5.6-sol');
      expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, false, () => true)).toBe(true);
      const pending = (await input.listInputs()).find(row => row.recovery)!;
      expect(await input.claimBrowserInput(pending.id, 'retained-owner', source.conversationId, true)).not.toBeNull();
      expect(await input.authorizeBrowserInput(pending.id, 'retained-owner', source.conversationId)).toBe(true);
      const claimed = (await input.listInputs()).find(row => row.id === pending.id)!;
      if (kind === 'authored') { delete claimed.recovery; delete claimed.silenceBoundary; claimed.text = 'An authored browser message'; }
      if (kind === 'foreign') { claimed.conversationId = randomUUID(); claimed.silenceBoundary!.conversationId = claimed.conversationId; }
      if (kind === 'unnamed') claimed.conversationId = null;
      if (kind === 'missing-session') claimed.sessionId = randomUUID();
      if (kind === 'companion') claimed.companionInputId = randomUUID();
      const rows = claimed.companionInputId ? [claimed, { ...claimed, id: claimed.companionInputId,
        companionInputId: undefined, recovery: undefined, silenceBoundary: undefined, text: 'An authored companion' }] : [claimed];
      await writeDurableNow('session-input', rows);
      expect(await rebindSession(source.session.id, source.conversationId, randomUUID())).toBe(true);
      input.resetInputForTests();
      const restored = await input.listInputs();
      expect(restored).toEqual(rows);
      expect(await input.claimBrowserInput(claimed.id, 'replacement-owner', source.conversationId, true)).toBeNull();
    });

  for (const model of ['gpt-5.6-sol', 'gpt-5.6-pro']) {
    it.each([false, true])(`releases only a departed automatic Continue and preserves its exact late receipt (${model}, restored: %s)`, async restored => {
      let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const source = await open(model);
        expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, model.endsWith('pro'), () => true)).toBe(true);
        const pending = (await input.listInputs()).find(row => row.sessionId === source.session.id && row.recovery)!;
        expect(await input.claimBrowserInput(pending.id, 'departed-document', source.conversationId, true)).not.toBeNull();
        expect(await input.authorizeBrowserInput(pending.id, 'departed-document', source.conversationId)).toBe(true);
        const authorized = (await input.listInputs()).find(row => row.id === pending.id)!;

        now += 16 * 60_000;
        expect((await input.listInputs()).find(row => row.id === pending.id)).toEqual(authorized);
        expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, model.endsWith('pro'), () => true)).toBe(false);
        const destination = randomUUID(), nextTurn = randomUUID();
        expect(await rebindSession(source.session.id, source.conversationId, destination)).toBe(true);
        if (restored) input.resetInputForTests();
        await post('/events', { conversationId: destination, events: [
          { kind: 'model_selection', model, time: ++now },
          { kind: 'user_message', messageId: randomUUID(), text: 'Finish the original task in this chat', time: now, authoredNow: true },
          { kind: 'turn_start', turnId: nextTurn, time: now }
        ] });
        await attributedMcp(destination);
        expect(await input.fileRecoveryInput(source.session.id, destination, nextTurn, model.endsWith('pro'), () => true)).toBe(true);
        const rows = await input.listInputs();
        expect(rows.find(row => row.id === pending.id)).toEqual({ ...authorized, state: 'cancelled' });
        const successor = rows.find(row => row.sessionId === source.session.id && row.state === 'queued')!;
        expect(successor.conversationId).toBe(destination);
        expect(await input.claimBrowserInput(successor.id, 'successor-document', destination, true)).not.toBeNull();
        expect(await input.claimBrowserInput(pending.id, 'new-document', destination, true)).toBeNull();
        expect(await input.acknowledgeBrowserInput(pending.id, 'wrong-document', source.conversationId, 'late-confirmation')).toBe(false);
        expect(await input.acknowledgeBrowserInput(pending.id, 'departed-document', destination, 'late-confirmation')).toBe(false);
        expect(await input.acknowledgeBrowserInput(pending.id, 'departed-document', source.conversationId, 'late-confirmation')).toBe(true);
        expect((await input.listInputs()).find(row => row.id === pending.id)).toMatchObject({
          state: 'cancelled', conversationId: source.conversationId, owner: authorized.owner,
          sendAuthorizedAt: authorized.sendAuthorizedAt, messageId: 'late-confirmation', deliveredSessionId: source.session.id
        });
        expect((await getSession(source.session.id))?.conversationId).toBe(destination);
      } finally { clock.mockRestore(); }
    });

    it.each(['none', 'previous', 'request'] as const)(`never intervenes in ${model} without current-turn MCP (%s)`, async proof => {
      let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const source = await open(model, proof);
        await post('/events', { conversationId: source.conversationId, events: [
          { kind: 'page_tool', turnId: source.turnId, messageId: 'native-search', text: 'Searched 10 websites', time: ++now }
        ] });
        now += source.window + 60_000;
        expect(await repairFor(source.conversationId)).toBeUndefined();
        expect((await input.listInputs()).filter(row => row.sessionId === source.session.id && row.recovery)).toEqual([]);
        expect(await input.fileRecoveryInput(source.session.id, source.conversationId, source.turnId, model.endsWith('pro'), () => true)).toBe(false);
      } finally { clock.mockRestore(); }
    });

    it.each(['page_tool', 'assistant_message'] as const)(`renews ${model} silence from fresh %s but not its replay`, async kind => {
      let now = Date.now(); const began = now, clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const source = await open(model);
        now += source.window - 20_000;
        const activity = { kind, turnId: source.turnId, messageId: 'native-progress', text: 'Prepared PDF',
          state: 'streaming', activeNow: true, time: now };
        await post('/events', { conversationId: source.conversationId, events: [activity] });
        const due = now + source.window;
        const controls = await (await bridge()).sessionControlsFor(source.session.id);
        expect(controls.recovery).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'silence', deadline: due })]));
        now = began + source.window + 1;
        expect(await repairFor(source.conversationId)).toBeUndefined();
        // Reload/DOM remount can change labels and markup but preserves native row identity.
        await post('/events', { conversationId: source.conversationId, events: [{ ...activity, time: now,
          ...(kind === 'page_tool' ? { text: 'Inspected PDF' } : { renderedHtml: '<p>Prepared PDF</p>' }) }] });
        now = due - 1;
        expect(await repairFor(source.conversationId)).toBeUndefined();
        now++;
        expect((await repairFor(source.conversationId))?.reason).toBe('silence');
      } finally { clock.mockRestore(); }
    });
  }

  it('keeps a single ticket through canonical user/prose and native-label revisions', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const source = await open('gpt-5.6-sol');
      const progress = { kind: 'page_tool', turnId: source.turnId, messageId: 'stable-native', text: 'Preparing PDF', time: ++now };
      const prose = { kind: 'assistant_message', turnId: source.turnId, messageId: 'interim', text: 'Working on the PDF', state: 'streaming', activeNow: true, time: now };
      await post('/events', { conversationId: source.conversationId, events: [progress, prose] });
      now += source.window + 1;
      await confirm(source.conversationId, await repairFor(source.conversationId));
      const ticket = (await input.listInputs()).find(row => row.sessionId === source.session.id && row.recovery)!;
      expect(ticket).toBeDefined();
      await post('/events', { conversationId: source.conversationId, events: [
        { kind: 'user_message', messageId: source.questionId, turnId: source.questionId, text: 'Prepare the PDF', authoredTime: true, time: now - source.window },
        { ...progress, text: 'Prepared PDF', time: now },
        { ...prose, providerMessageId: randomUUID(), renderedHtml: '<p>Working on the PDF</p>', time: now }
      ] });
      input.resetInputForTests();
      expect((await input.listInputs()).find(row => row.id === ticket.id)?.state).toBe('queued');
      now += 60_001;
      await repairFor(source.conversationId);
      expect((await input.listInputs()).filter(row => row.sessionId === source.session.id && row.recovery)).toHaveLength(1);
      expect((await input.claimBrowserInput(ticket.id, 'same-episode', source.conversationId, true))?.id).toBe(ticket.id);
    } finally { clock.mockRestore(); }
  });

  it.each(['page_tool', 'assistant_message'] as const)('keeps the ticket when a previously unseen historical %s is backfilled', async kind => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const source = await open('gpt-5.6-sol');
      now += source.window + 1;
      await confirm(source.conversationId, await repairFor(source.conversationId));
      const ticket = (await input.listInputs()).find(row => row.sessionId === source.session.id && row.recovery)!;
      await post('/events', { conversationId: source.conversationId, events: [{ kind, turnId: source.turnId,
        messageId: 'late-history', text: 'Historical PDF step', state: 'streaming', activeNow: false, time: ++now }] });
      input.resetInputForTests();
      expect((await input.listInputs()).find(row => row.id === ticket.id)?.state).toBe('queued');
      expect((await input.claimBrowserInput(ticket.id, 'unchanged-page', source.conversationId, true))?.id).toBe(ticket.id);
    } finally { clock.mockRestore(); }
  });

  it.each(['queued', 'claimed', 'stop-claimed'] as const)('new native work revokes %s recovery and requires a fresh full window', async phase => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const source = await open('gpt-5.6-sol');
      now += source.window + 1;
      await confirm(source.conversationId, await repairFor(source.conversationId));
      const ticket = (await input.listInputs()).find(row => row.sessionId === source.session.id && row.recovery)!;
      await input.deferSilenceInput(ticket.id, source.conversationId, source.turnId);
      now = ticket.recovery!.busyUntil;
      if (phase !== 'queued') expect(await input.claimBrowserInput(ticket.id, 'resuming-page', source.conversationId, true)).not.toBeNull();
      if (phase === 'stop-claimed') expect(await input.advanceRecoveryInput(ticket.id, 'resuming-page', source.conversationId, 'stop')).toBe(true);
      await post('/events', { conversationId: source.conversationId, events: [{ kind: 'page_tool', turnId: source.turnId,
        messageId: 'new-native-work', text: 'Searched three more websites', activeNow: true, time: ++now }] });
      expect(await input.advanceRecoveryInput(ticket.id, 'resuming-page', source.conversationId, phase === 'stop-claimed' ? 'stopped' : 'stop')).toBe(false);
      expect(await input.authorizeBrowserInput(ticket.id, 'resuming-page', source.conversationId)).toBe(false);
      expect((await input.listInputs()).find(row => row.id === ticket.id)?.state).toBe('cancelled');
      now += source.window - 1;
      expect(await repairFor(source.conversationId)).toBeUndefined();
      now++;
      await confirm(source.conversationId, await repairFor(source.conversationId));
      const episodes = (await input.listInputs()).filter(row => row.sessionId === source.session.id && row.recovery);
      expect(episodes).toHaveLength(2);
      expect(episodes[0]!.recovery!.episode).not.toBe(episodes[1]!.recovery!.episode);
    } finally { clock.mockRestore(); }
  });

  it.each(['stop', 'send'] as const)('withholds %s permission when native work commits during its durable claim write', async action => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let rename: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const source = await open('gpt-5.6-sol');
      now += source.window + 1;
      await confirm(source.conversationId, await repairFor(source.conversationId));
      const ticket = (await input.listInputs()).find(row => row.sessionId === source.session.id && row.recovery)!;
      if (action === 'stop') { await input.deferSilenceInput(ticket.id, source.conversationId, source.turnId); now = ticket.recovery!.busyUntil; }
      expect(await input.claimBrowserInput(ticket.id, 'writing-page', source.conversationId, true)).not.toBeNull();
      const original = fs.rename;
      const { recordChatObservations } = await import('../src/main/session/recorder.js');
      let injected = false;
      rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (!injected && String(to).endsWith('session-input.json')) {
          injected = true;
          // Simulate the recorder committing while its bridge callback waits on
          // this outbox operation. The final claim check must read durable work.
          await recordChatObservations(source.conversationId, [{ kind: 'page_tool', turnId: source.turnId,
            messageId: 'work-during-write', text: 'Native PDF preparation resumed', activeNow: true, time: ++now }]);
        }
        return original(from, to);
      });
      const attempt = () => action === 'stop'
        ? input.advanceRecoveryInput(ticket.id, 'writing-page', source.conversationId, 'stop')
        : input.authorizeBrowserInput(ticket.id, 'writing-page', source.conversationId);
      expect(await attempt()).toBe(false);
      expect(injected).toBe(true);
      expect(await attempt()).toBe(false);
      const saved = (await input.listInputs()).find(row => row.id === ticket.id)!;
      expect(saved.deliveredAt).toBeUndefined();
      expect(saved.messageId).toBeUndefined();
      if (action === 'send') expect(saved.sendAuthorizedAt).toBeDefined(); // Spent, never reissued.
      else expect(saved.recovery?.phase).toBe('stopping');
    } finally { rename?.mockRestore(); clock.mockRestore(); }
  });

  it('manual Stop supersedes automation interruption and vetoes continuation and reopening after restore', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const source = await open('gpt-5.6-sol');
      await saveConfig({ ...defaultConfig(), multiAgent: { ...defaultConfig().multiAgent, recoverAgentTabs: true } });
      now += source.window + 1;
      await confirm(source.conversationId, await repairFor(source.conversationId));
      const ticket = (await input.listInputs()).find(row => row.sessionId === source.session.id && row.recovery)!;
      await input.deferSilenceInput(ticket.id, source.conversationId, source.turnId); now = ticket.recovery!.busyUntil;
      await input.claimBrowserInput(ticket.id, 'stop-race', source.conversationId, true);
      const claims = await Promise.all([1, 2].map(() => input.advanceRecoveryInput(ticket.id, 'stop-race', source.conversationId, 'stop')));
      expect(claims).toEqual([true, false]);
      await post('/events', { conversationId: source.conversationId, events: [
        { kind: 'turn_end', turnId: source.turnId, outcome: 'interrupted', time: ++now },
        { kind: 'turn_end', turnId: source.turnId, outcome: 'stopped', detail: 'The user pressed native Stop.', time: ++now }
      ] });
      input.resetInputForTests();
      expect((await getSession(source.session.id))?.lastTurnOutcome).toBe('stopped');
      expect(await input.advanceRecoveryInput(ticket.id, 'stop-race', source.conversationId, 'stopped')).toBe(false);
      expect(await input.authorizeBrowserInput(ticket.id, 'stop-race', source.conversationId)).toBe(false);
      await post('/closed', { conversationId: source.conversationId });
      now += 20 * 60_000;
      expect(await repairFor(source.conversationId)).toBeUndefined();
      expect((await input.listInputs()).filter(row => row.sessionId === source.session.id && row.recovery)).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it('does not renew a silence deadline from an error notification', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const source = await open('gpt-5.6-sol');
      now += source.window - 1000;
      await post('/events', { conversationId: source.conversationId, events: [{ kind: 'chat_error', turnId: source.turnId,
        text: 'An informational notification', recoverable: false, time: now }] });
      now += 1000;
      expect((await repairFor(source.conversationId))?.reason).toBe('silence');
    } finally { clock.mockRestore(); }
  });

  it('revokes a handed reload before browser execution when native work resumes', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const source = await open('gpt-5.6-sol');
      now += source.window + 1;
      const repair = await repairFor(source.conversationId);
      expect(repair).toMatchObject({ reason: 'silence', requiresClaim: true });
      await post('/events', { conversationId: source.conversationId, events: [
        { kind: 'page_tool', turnId: source.turnId, messageId: 'late-native', text: 'Inspected PDF rendering', time: ++now }
      ] });
      expect((await post('/repairs/claim', { conversationId: source.conversationId, token: repair.token })).body.allowed).toBe(false);
      await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [source.conversationId] });
      expect((await input.listInputs()).filter(row => row.sessionId === source.session.id && row.recovery)).toEqual([]);
    } finally { clock.mockRestore(); }
  });
});

describe.each(['off', 'goal', 'loop'] as const)('shared automatic Continue (%s)', mode => {
  beforeEach(async () => { await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } }); });
  async function silent(model: string, advance: (ms: number) => void, reloadDelay = 0, sourceEnd?: 'completed' | 'interrupted' | 'unknown', mcp = true, manualClose = false) {
    const bridge = await import('../src/main/bridge.js');
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Automatic Continue fixture', conversationId });
    if (mode !== 'off') await goal.setGoalSwitchNow(conversationId, mode, true);
    const questionId = randomUUID(), turnId = randomUUID();
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model, reasoningEffort: 'high', time: Date.now() },
      { kind: 'user_message', messageId: questionId, text: 'Finish the requested task', time: Date.now() },
      { kind: 'turn_start', turnId, time: Date.now() }
    ] });
    if (mcp) await attributedMcp(conversationId);
    if (sourceEnd) await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId, outcome: sourceEnd, time: Date.now() }] });
    const openConversations = manualClose ? [] : [conversationId];
    if (manualClose) {
      await post('/closed', { conversationId, manual: true });
      expect((await getSession(session.id))?.browserRecoveryDismissedAt).toBe(Date.now());
      expect((await post('/status', { openConversations })).body.repairs.some((row: any) => row.conversationId === conversationId)).toBe(false);
    }
    const window = model === 'gpt-5.6-pro' ? 600_000 : 120_000;
    advance(window - 1);
    await bridge.sweepStaleSwarm(Date.now());
    expect((await input.pendingBrowserInputs()).filter(row => row.conversationId === conversationId)).toEqual([]);
    advance(2);
    await bridge.sweepStaleSwarm(Date.now());
    if (manualClose) {
      expect((await post('/status', { openConversations })).body.repairs.some((row: any) => row.conversationId === conversationId)).toBe(false);
      expect((await input.listInputs()).filter(row => row.sessionId === session.id && row.recovery)).toEqual([]);
      // Explicitly returning to this page releases the dismissal. Existing work
      // is still overdue, so recovery resumes without another start/tool call.
      const returned = await fetch(`http://127.0.0.1:${bridgePort()}/activity?conversationId=${conversationId}`, {
        headers: { authorization: `Bearer ${bearer}`, 'x-extension-version': APP_VERSION, 'x-extension-protocol': String(BRIDGE_PROTOCOL) }
      });
      expect(returned.status).toBe(200);
      expect((await getSession(session.id))?.browserRecoveryDismissedAt).toBeUndefined();
      openConversations.push(conversationId);
      await bridge.sweepStaleSwarm(Date.now());
    }
    const repair = (await post('/status', { openConversations })).body.repairs.find((row: any) => row.conversationId === conversationId);
    expect(repair?.reason).toBe('silence');
    if (repair.requiresClaim) expect((await post('/repairs/claim', { token: repair.token })).body.allowed).toBe(true);
    advance(reloadDelay);
    await post(`/status?repaired=${repair.token}&repairAction=${manualClose ? 'reopened' : 'reloaded'}`, { openConversations });
    const row = (await input.listInputs()).find(row => row.sessionId === session.id && row.recovery)!;
    expect(row).toMatchObject({ state: 'queued', recovery: { questionId, phase: 'ready' } });
    return { row, conversationId, session, turnId };
  }

  it.each(['gpt-5.6-sol', 'gpt-5.6-pro'])('continues an idle unfinished %s immediately after its initial reload', async model => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { row, conversationId } = await silent(model, ms => { now += ms; });
      expect((await input.pendingBrowserInputs()).find(entry => entry.id === row.id)?.recovery?.stop).toBe(false);
      const claim = await input.claimBrowserInput(row.id, 'idle-doc', conversationId, true);
      expect(claim?.text).toBe(row.text);
      expect(await input.advanceRecoveryInput(row.id, 'idle-doc', conversationId, 'stop')).toBe(false);
      expect(await input.authorizeBrowserInput(row.id, 'idle-doc', conversationId)).toBe(true);
      expect(await input.authorizeBrowserInput(row.id, 'idle-doc', conversationId)).toBe(false);
      expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    } finally { clock.mockRestore(); }
  });

  it.each(['queued', 'claimed', 'authorized'] as const)('hands a late final from %s Continue back to the active driver', async phase => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { row, conversationId, session, turnId } = await silent('gpt-5.6-sol', ms => { now += ms; });
      if (mode !== 'off') await goal.setGoalObjectiveNow(conversationId, 'Finish the remaining implementation');
      const claim = { id: row.id, owner: 'late-final-document', conversationId };
      if (phase !== 'queued') expect((await post('/input/claim', { ...claim, requiresAuthorization: true })).body.input).toBeDefined();
      if (phase === 'authorized') expect((await post('/input/claim', { ...claim, authorize: true })).body.ok).toBe(true);
      // The native pre-click check discovers and journals the actual final after
      // the app has granted permission, but before any native Send was attempted.
      const final = { kind: 'assistant_message', messageId: randomUUID(), providerMessageId: randomUUID(), turnId,
        text: 'The first part is ready. The remaining implementation still needs work.',
        state: 'final', final: true, activeNow: true, goalEligible: true, time: ++now };
      expect((await post('/events', { conversationId, events: [final] })).status).toBe(200);
      if (phase === 'authorized') {
        const failure = { ...claim, error: 'After-turn pickup was withdrawn before Send.' };
        expect((await post('/input/fail', { ...failure, owner: 'different-document' })).body.ok).toBe(false);
        expect(await input.inputBeforeGoal(session.id, turnId)).toBe('queued');
        expect((await post('/input/fail', failure)).body.ok).toBe(true);
        expect((await post('/input/fail', failure)).body.ok).toBe(false);
        expect(await input.acknowledgeBrowserInput(row.id, claim.owner, conversationId, 'impossible-receipt')).toBe(false);
        expect((await input.listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'failed', sendAuthorizedAt: expect.any(Number) });
      }
      input.resetInputForTests();
      expect(await input.inputBeforeGoal(session.id, turnId)).toBeNull();
      expect((await input.pendingBrowserInputs()).some(entry => entry.id === row.id)).toBe(false);
      expect(await input.authorizeBrowserInput(row.id, claim.owner, conversationId)).toBe(false);
      if (mode === 'off') expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
      else {
        expect(goal.goalPendingReplyFor(conversationId)?.replyId).toBe(final.messageId);
        now += 60_000;
        const result = await post('/goal/draft', { conversationId, turnId, clientId: claim.owner, terminalRequired: true });
        expect(result.status).toBe(200);
        let helper: Awaited<ReturnType<typeof input.listInputs>>[number] | undefined;
        await vi.waitFor(async () => {
          helper = (await input.listInputs()).find(entry => entry.purpose === 'decision' && entry.decisionSourceSessionId === session.id);
          expect(helper).toBeDefined();
        });
        const helperClaim = { id: helper!.id, owner: 'decision-document', conversationId: null };
        const prepared = (await post('/input/claim', { ...helperClaim, requiresAuthorization: true })).body.input;
        expect(prepared.text).toContain(final.text);
        expect((await post('/input/claim', { ...helperClaim, authorize: true })).body.ok).toBe(true);
        expect((await post('/input/ack', { ...helperClaim, messageId: 'decision-question' })).body.ok).toBe(true);
        expect((await post('/input/answer', { ...helperClaim,
          response: JSON.stringify({ action: 'continue', reply: 'Finish the remaining implementation and verify it.' }) })).body.ok).toBe(true);
        await vi.waitFor(() => expect(goal.goalViewFor(conversationId)?.stage).toBe('ready'));
        expect(goal.goalViewFor(conversationId)?.reply).toBeTruthy();
        expect(goal.goalViewFor(conversationId)?.reply).not.toBe(row.text);
      }
    } finally { clock.mockRestore(); }
  });

  it('keeps an ambiguous Continue exclusive until its exact native receipt arrives', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { row, conversationId, session, turnId } = await silent('gpt-5.6-sol', ms => { now += ms; });
      if (mode !== 'off') await goal.setGoalObjectiveNow(conversationId, 'Finish the remaining implementation');
      expect(await input.claimBrowserInput(row.id, 'uncertain-document', conversationId, true)).not.toBeNull();
      expect(await input.authorizeBrowserInput(row.id, 'uncertain-document', conversationId)).toBe(true);
      await post('/events', { conversationId, events: [{ kind: 'assistant_message',
        messageId: randomUUID(), providerMessageId: randomUUID(), turnId, text: 'The first part is ready.',
        state: 'final', final: true, activeNow: true, goalEligible: true, time: ++now }] });
      input.resetInputForTests();
      expect(await input.inputBeforeGoal(session.id, turnId)).toBe('queued');
      expect(await input.failBrowserInput(row.id, 'uncertain-document', 'The response timed out')).toBe(false);
      expect(await input.inputBeforeGoal(session.id, turnId)).toBe('queued');
      expect(await input.claimBrowserInput(row.id, 'replacement-document', conversationId, true)).toBeNull();
      expect(await input.authorizeBrowserInput(row.id, 'uncertain-document', conversationId)).toBe(false);
      if (mode !== 'off') {
        expect(goal.goalPendingReplyFor(conversationId)).not.toBeNull();
        const result = await post('/goal/draft', { conversationId, turnId, clientId: 'replacement-document', terminalRequired: true });
        expect(result.body.error).toBe('user_input_pending');
      }
      expect(await input.acknowledgeBrowserInput(row.id, 'uncertain-document', conversationId, 'actual-continue-message')).toBe(true);
      expect(await input.inputBeforeGoal(session.id, turnId)).toBe('consumed');
      expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    } finally { clock.mockRestore(); }
  });

  it('gives Pro five full minutes after a delayed reload acknowledgement', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { row, conversationId, turnId } = await silent('gpt-5.6-pro', ms => { now += ms; }, 60_000);
      const deadline = now + 5 * 60_000;
      expect(row.recovery?.busyUntil).toBe(deadline);
      expect(await input.deferSilenceInput(row.id, conversationId, turnId)).toBe(true);
      expect((await input.listInputs()).find(entry => entry.id === row.id)?.silenceBoundary?.listenUntil).toBe(deadline);
    } finally { clock.mockRestore(); }
  });

  it.each(['completed', 'interrupted', 'unknown'] as const)('does not mistake a native %s boundary for a canonical final answer', async outcome => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { row, conversationId } = await silent('gpt-5.6-sol', ms => { now += ms; }, 0, outcome);
      expect(await input.claimBrowserInput(row.id, 'unfinished-doc', conversationId, true)).not.toBeNull();
      expect(await input.authorizeBrowserInput(row.id, 'unfinished-doc', conversationId)).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it('holds Continue during a local tool and cancels it when that source records new work', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const calls = await import('../src/main/mcp/call-context.js');
    let release: (() => void) | undefined;
    let running: Promise<void> | undefined;
    try {
      const { row, conversationId } = await silent('gpt-5.6-sol', ms => { now += ms; });
      running = calls.trackInFlight({ startedAt: now, transportKey: null, agent: null, outcome: null,
        evidence: calls.emptyEvidence(), caller: { conversationId, requestId: randomUUID(), transportKey: null } },
        () => new Promise<void>(resolve => { release = resolve; }));
      expect(await input.claimBrowserInput(row.id, 'busy-tool-doc', conversationId, true)).toBeNull();
      expect((await input.listInputs()).find(entry => entry.id === row.id)?.state).toBe('queued');
      await attributedMcp(conversationId);
      expect((await input.listInputs()).find(entry => entry.id === row.id)?.state).toBe('cancelled');
    } finally { release?.(); await running; clock.mockRestore(); }
  });

  it.each(['gpt-5.6-sol', 'gpt-5.6-pro'])('gives busy %s one half-window and fences Stop/reload/Send custody', async model => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { row, conversationId, turnId } = await silent(model, ms => { now += ms; });
      expect(await input.deferSilenceInput(row.id, conversationId, turnId)).toBe(true);
      now = row.recovery!.busyUntil - 1;
      expect((await input.pendingBrowserInputs()).some(entry => entry.id === row.id)).toBe(false);
      now++;
      expect(await input.deferSilenceInput(row.id, conversationId, turnId)).toBe(false);
      expect((await input.pendingBrowserInputs()).find(entry => entry.id === row.id)?.recovery?.stop).toBe(true);
      expect(await input.claimBrowserInput(row.id, 'old-doc', conversationId, true)).not.toBeNull();
      expect(await input.advanceRecoveryInput(row.id, 'other-doc', conversationId, 'stop')).toBe(false);
      expect((await post('/input/claim', { id: row.id, owner: 'old-doc', conversationId, recoveryAction: 'stop' })).body.ok).toBe(true);
      expect(await input.advanceRecoveryInput(row.id, 'old-doc', conversationId, 'stop')).toBe(false);
      await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId, outcome: 'interrupted', time: now }] });
      expect(await input.authorizeBrowserInput(row.id, 'old-doc', conversationId)).toBe(false);
      expect(await input.advanceRecoveryInput(row.id, 'old-doc', conversationId, 'stopped')).toBe(true);
      expect(await input.advanceRecoveryInput(row.id, 'old-doc', conversationId, 'stopped')).toBe(false);
      expect(await input.advanceRecoveryInput(row.id, 'old-doc', conversationId, 'reloaded')).toBe(false);
      expect(await input.claimBrowserInput(row.id, 'other-doc', conversationId, true)).toBeNull();
      expect((await input.claimBrowserInput(row.id, 'old-doc', conversationId, true))?.text).toBe(row.text);
      expect(await input.authorizeBrowserInput(row.id, 'old-doc', conversationId)).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it.each([
    { kind: 'text', manualClose: false }, { kind: 'image', manualClose: false },
    { kind: 'text', manualClose: true }, { kind: 'image', manualClose: true }
  ])('hands a recovered $kind final to Goal/Loop and cancels Continue before Stop (manual close and return: $manualClose)', async ({ kind, manualClose }) => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { row, conversationId, turnId } = await silent('gpt-5.6-sol', ms => { now += ms; }, 0, undefined, true, manualClose);
      expect(await input.deferSilenceInput(row.id, conversationId, turnId)).toBe(true);
      const messageId = randomUUID();
      await post('/events', { conversationId, events: [{ kind: 'assistant_message', messageId,
        providerMessageId: messageId, turnId, text: kind === 'image' ? '' : 'Finished.',
        state: 'final', final: true, goalEligible: true, activeNow: true, time: ++now }] });
      expect(await input.claimBrowserInput(row.id, 'late-doc', conversationId, true)).toBeNull();
      expect((await input.listInputs()).find(entry => entry.id === row.id)?.state).toBe('cancelled');
      expect(goal.goalPendingReplyFor(conversationId)?.replyId ?? null).toBe(mode === 'off' ? null : messageId);
    } finally { clock.mockRestore(); }
  });

  it.each(['running', 'settling'] as const)('keeps the same Continue ticket while an unrelated tool is still unassigned (%s)', async phase => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const calls = await import('../src/main/mcp/call-context.js');
    let release!: () => void;
    let work: Promise<void> | undefined;
    try {
      const { row, conversationId } = await silent('gpt-5.6-pro', ms => { now += ms; });
      const context = { startedAt: now, transportKey: null, agent: null, outcome: null,
        evidence: calls.emptyEvidence(), caller: { conversationId: null as string | null, requestId: randomUUID(), transportKey: null } };
      const pending = new Promise<void>(resolve => { release = resolve; });
      if (phase === 'running') work = calls.trackInFlight(context, () => pending);
      else { calls.holdWhileSettling(context, pending); work = pending; }
      expect((await input.pendingBrowserInputs()).some(entry => entry.id === row.id)).toBe(false);
      expect(await input.claimBrowserInput(row.id, 'held-doc', conversationId, true)).toBeNull();
      input.resetInputForTests();
      expect((await input.listInputs()).find(entry => entry.id === row.id)).toMatchObject({
        state: 'queued', owner: null, recovery: row.recovery, silenceBoundary: row.silenceBoundary
      });
      // Exact evidence assigns the tool to a different chat while the call is still live.
      context.caller.conversationId = randomUUID();
      expect((await input.pendingBrowserInputs()).find(entry => entry.id === row.id)).toBeDefined();
      expect(await input.claimBrowserInput(row.id, 'held-doc', conversationId, true)).not.toBeNull();
      expect(await input.authorizeBrowserInput(row.id, 'held-doc', conversationId)).toBe(true);
      expect(await input.authorizeBrowserInput(row.id, 'held-doc', conversationId)).toBe(false);
    } finally { release?.(); await work; clock.mockRestore(); }
  });

  it('retains a claimed Continue across unrelated activity without granting Stop or Send', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const calls = await import('../src/main/mcp/call-context.js');
    let release!: () => void;
    let work: Promise<void> | undefined;
    try {
      const { row, conversationId, turnId } = await silent('gpt-5.6-pro', ms => { now += ms; });
      expect(await input.deferSilenceInput(row.id, conversationId, turnId)).toBe(true);
      now = row.recovery!.busyUntil;
      expect(await input.claimBrowserInput(row.id, 'claimed-doc', conversationId, true)).not.toBeNull();
      work = calls.trackInFlight({ startedAt: now, transportKey: null, agent: null, outcome: null,
        evidence: calls.emptyEvidence(), caller: { conversationId: null, requestId: randomUUID(), transportKey: null } },
        () => new Promise<void>(resolve => { release = resolve; }));
      expect(await input.advanceRecoveryInput(row.id, 'claimed-doc', conversationId, 'stop')).toBe(false);
      expect(await input.authorizeBrowserInput(row.id, 'claimed-doc', conversationId)).toBe(false);
      expect((await input.listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'browser', owner: 'claimed-doc' });
      release(); await work;
      expect(await input.advanceRecoveryInput(row.id, 'claimed-doc', conversationId, 'stop')).toBe(true);
      expect(await input.advanceRecoveryInput(row.id, 'claimed-doc', conversationId, 'stop')).toBe(false);
      expect(await input.advanceRecoveryInput(row.id, 'claimed-doc', conversationId, 'stopped')).toBe(true);
      expect(await input.authorizeBrowserInput(row.id, 'claimed-doc', conversationId)).toBe(true);
      expect(await input.authorizeBrowserInput(row.id, 'claimed-doc', conversationId)).toBe(false);
    } finally { release?.(); await work; clock.mockRestore(); }
  });

  it.each(['gpt-5.6-sol', 'gpt-5.6-pro'])('keeps Continue and its Stop deadline when reload re-observes the same question with different text (%s)', async model => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { row, conversationId, turnId, session } = await silent(model, ms => { now += ms; });
      const store = await import('../src/main/session/store.js');
      for (const [index, text] of ['Finish the requested task…', 'Finish the requested task\nwith the existing results.'].entries()) {
        await post('/events', { conversationId, events: [{ kind: 'user_message',
          messageId: row.recovery!.questionId, text, ...(index === 0 ? { authoredNow: false } : {}), time: ++now }] });
        expect((await input.listInputs()).find(entry => entry.id === row.id)).toMatchObject({
          state: 'queued', silenceBoundary: { workSeq: row.silenceBoundary!.workSeq },
          recovery: { busyUntil: row.recovery!.busyUntil }
        });
        expect((await store.readLatestUserMessage(session.id))?.message.text).toBe(text);
      }
      expect(await input.deferSilenceInput(row.id, conversationId, turnId)).toBe(true);
      now = row.recovery!.busyUntil - 1;
      expect((await input.pendingBrowserInputs()).some(entry => entry.id === row.id)).toBe(false);
      now++;
      expect((await input.pendingBrowserInputs()).find(entry => entry.id === row.id)?.recovery?.stop).toBe(true);
      expect(await input.claimBrowserInput(row.id, 'reloaded-question-doc', conversationId, true)).not.toBeNull();
      expect(await input.advanceRecoveryInput(row.id, 'reloaded-question-doc', conversationId, 'stop')).toBe(true);
      expect(await input.advanceRecoveryInput(row.id, 'reloaded-question-doc', conversationId, 'stop')).toBe(false);
      expect(await input.authorizeBrowserInput(row.id, 'reloaded-question-doc', conversationId)).toBe(false);
      expect(await input.advanceRecoveryInput(row.id, 'reloaded-question-doc', conversationId, 'stopped')).toBe(true);
      expect(await input.authorizeBrowserInput(row.id, 'reloaded-question-doc', conversationId)).toBe(true);
      expect(await input.authorizeBrowserInput(row.id, 'reloaded-question-doc', conversationId)).toBe(false);
      const nextQuestion = randomUUID(), nextTurn = randomUUID();
      expect(await input.acknowledgeBrowserInput(row.id, 'reloaded-question-doc', conversationId, nextQuestion)).toBe(true);
      expect(await input.acknowledgeBrowserInput(row.id, 'reloaded-question-doc', conversationId, nextQuestion)).toBe(true);
      expect((await input.listInputs()).filter(entry => entry.id === row.id && entry.state === 'sent')).toHaveLength(1);
      await post('/events', { conversationId, events: [
        { kind: 'turn_end', turnId, outcome: 'interrupted', reason: 'automation_silence', time: ++now },
        { kind: 'user_message', messageId: nextQuestion, text: row.text, authoredNow: true, time: ++now },
        { kind: 'turn_start', turnId: nextTurn, time: now }
      ] });
      await attributedMcp(conversationId);
      const bridge = await import('../src/main/bridge.js');
      now += (model === 'gpt-5.6-pro' ? 600_000 : 120_000) - 1;
      await bridge.sweepStaleSwarm(now);
      const pending = () => post('/status', { openConversations: [conversationId] });
      expect((await pending()).body.repairs.some((repair: any) => repair.conversationId === conversationId)).toBe(false);
      now += 2;
      await bridge.sweepStaleSwarm(now);
      const repair = (await pending()).body.repairs.find((repair: any) => repair.conversationId === conversationId);
      expect(repair?.reason).toBe('silence');
      expect((await post('/repairs/claim', { token: repair.token })).body.allowed).toBe(true);
      await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
      const next = (await input.listInputs()).find(entry => entry.sessionId === session.id && entry.state === 'queued' && entry.recovery)!;
      expect(next.id).not.toBe(row.id);
      expect(next.recovery?.questionId).toBe(nextQuestion);
      expect(next.silenceBoundary?.turnId).toBe(nextTurn);
      expect(await input.deferSilenceInput(next.id, conversationId, nextTurn)).toBe(true);
      now = next.recovery!.busyUntil;
      expect((await input.pendingBrowserInputs()).find(entry => entry.id === next.id)?.recovery?.stop).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it('keeps the recovery message and source immutable under user queue operations', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { row, conversationId, session } = await silent('gpt-5.6-sol', ms => { now += ms; });
      expect(await input.editQueuedInput(row.id, 'Replace the automatic recovery with a different task')).toBe(false);
      expect(await input.reorderQueuedInputs(session.id, [row.id])).toBe(false);
      const stored = (await input.listInputs()).find(entry => entry.id === row.id)!;
      expect(stored.text).toBe(row.text);
      expect(stored.silenceBoundary).toEqual(row.silenceBoundary);
      expect(stored.recovery).toEqual(row.recovery);
      expect((await input.claimBrowserInput(row.id, 'unchanged-recovery-doc', conversationId, true))?.text).toBe(row.text);
    } finally { clock.mockRestore(); }
  });

  it.each(['gpt-5.6-sol', 'gpt-5.6-pro', null])('keeps the activity-based Thinking failed deadline and conditional busy wait for %s', async model => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const bridge = await import('../src/main/bridge.js');
      const conversationId = randomUUID(), turnId = randomUUID();
      const session = await createSession({ title: 'Failed response recovery', conversationId });
      if (mode !== 'off') {
        await goal.setGoalSwitchNow(conversationId, mode, true);
        await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, autoContinue: false } });
      }
      await post('/events', { conversationId, events: [
        ...(model ? [{ kind: 'model_selection', model, reasoningEffort: 'high', time: now }] : []),
        { kind: 'user_message', messageId: randomUUID(), text: 'Complete the task', time: now },
        { kind: 'turn_start', turnId, time: now }
      ] });
      await attributedMcp(conversationId);
      const lastWork = now, pro = model === 'gpt-5.6-pro';
      const deadline = lastWork + (pro ? 300_000 : 120_000);
      now += 30_000;
      const failure = { kind: 'turn_end', turnId, outcome: 'failed', reason: 'thinking_failed', time: now };
      await post('/events', { conversationId, events: [failure] });
      const repairFor = async () => (await post('/status', { openConversations: [conversationId] })).body.repairs.find((item: any) => item.conversationId === conversationId);
      expect(await repairFor()).toBeUndefined();
      expect((await bridge.sessionControlsFor(session.id)).recovery).toContainEqual({
        kind: 'silence', deadline, visibleAt: deadline - (pro ? 300_000 : 30_000)
      });
      now = deadline - 1;
      await post('/events', { conversationId, events: [failure] }); // Replayed failure cannot renew or spend silence.
      await bridge.sweepStaleSwarm(now);
      expect(await repairFor()).toBeUndefined();
      now++;
      await bridge.sweepStaleSwarm(now);
      const repair = (await post('/status', { openConversations: [conversationId] })).body.repairs.find((item: any) => item.conversationId === conversationId);
      expect(repair?.reason).toBe('silence');
      expect((await post('/repairs/claim', { token: repair.token })).body.allowed).toBe(true);
      await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
      const row = (await input.listInputs()).find(item => item.sessionId === session.id && item.recovery)!;
      expect(row.recovery!.busyUntil).toBe(now + (pro ? 300_000 : 60_000));
      expect(await input.deferSilenceInput(row.id, conversationId, turnId)).toBe(true);
      expect((await bridge.sessionControlsFor(session.id)).recovery).toContainEqual({
        kind: 'native-busy', deadline: row.recovery!.busyUntil, next: 'continue'
      });
      now = row.recovery!.busyUntil - 1;
      expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(false);
      now = row.recovery!.busyUntil;
      expect((await input.pendingBrowserInputs()).find(item => item.id === row.id)?.recovery?.stop).toBe(true);
      expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
    } finally { clock.mockRestore(); }
  });

  it('retains the same frozen ticket across restore and stops after the shared 2/5/10 pickup schedule', async () => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const bridge = await import('../src/main/bridge.js');
    try {
      const { row, conversationId } = await silent('gpt-5.6-sol', ms => { now += ms; });
      for (const minutes of [2, 5, 10]) {
        input.resetInputForTests();
        now += minutes * 60_000;
        expect(await input.pendingQueuedPickups()).toEqual(expect.arrayContaining([expect.objectContaining({ conversationId })]));
        await bridge.sweepStaleSwarm(now);
        const status = (await post('/status', { openConversations: [conversationId] })).body;
        const repair = status.repairs.find((item: any) => item.conversationId === conversationId);
        // Failed once on Linux CI (2026-10-12) and not since in 192 local runs under load, so a
        // failure names what the sweep saw instead of only "undefined".
        const seen = async () => JSON.stringify({
          minutes, repairs: status.repairs,
          pickup: (await input.listInputs()).find(item => item.id === row.id)?.pickupRecovery ?? null,
          state: (await input.listInputs()).find(item => item.id === row.id)?.state,
          log: (await import('../src/main/logger.js')).getLog().slice(-12).map(entry => entry.message.slice(0, 160))
        });
        expect(repair?.reason, repair ? undefined : await seen()).toBe('goal'); // Existing shared pickup wire reason.
        await post(`/status?repaired=${repair.token}&repairAction=reloaded`, { openConversations: [conversationId] });
        expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'queued', text: row.text });
        expect(goal.goalPendingReplyFor(conversationId)).toBeNull();
      }
      expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ pickupRecovery: { attempts: 3, stoppedAt: now } });
      input.resetInputForTests();
      expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ pickupRecovery: { attempts: 3, stoppedAt: now } });
      // Shown as stopped, and retried slowly: 15 minutes later the same ticket is reloaded for again.
      now += 15 * 60_000;
      await bridge.sweepStaleSwarm(now);
      expect((await post('/status', { openConversations: [conversationId] })).body.repairs.some((item: any) => item.conversationId === conversationId)).toBe(true);
      expect((await input.listInputs()).find(item => item.id === row.id)?.text).toBe(row.text);
      expect((await input.claimBrowserInput(row.id, 'restored-doc', conversationId, true))?.text).toBe(row.text);
      expect(await input.authorizeBrowserInput(row.id, 'restored-doc', conversationId)).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it.each(['timeout', 'failure'])('releases a pre-send browser %s to the same ticket without replaying Stop', async failure => {
    let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { row, conversationId, turnId } = await silent('gpt-5.6-sol', ms => { now += ms; });
      await input.deferSilenceInput(row.id, conversationId, turnId);
      now = row.recovery!.busyUntil;
      await input.claimBrowserInput(row.id, 'lost-doc', conversationId, true);
      expect(await input.advanceRecoveryInput(row.id, 'lost-doc', conversationId, 'stop')).toBe(true);
      if (failure === 'failure') expect(await input.failBrowserInput(row.id, 'lost-doc', 'Page preparation was interrupted')).toBe(true);
      else now += 60_001;
      input.resetInputForTests();
      expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'queued', recovery: { phase: 'resumed' } });
      expect(await input.authorizeBrowserInput(row.id, 'lost-doc', conversationId)).toBe(false);
      expect((await input.pendingBrowserInputs()).find(item => item.id === row.id)?.recovery?.stop).toBe(false);
      expect((await input.claimBrowserInput(row.id, 'replacement-doc', conversationId, true))?.text).toBe(row.text);
    } finally { clock.mockRestore(); }
  });

  it.each(['final', 'stop', 'question', 'edited-question', 'activity', 'setting', 'block', 'rebind', 'input'] as const)(
    'cancels a pending recovery on %s before any send or stop', async change => {
      let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const { row, conversationId, session, turnId } = await silent('gpt-5.6-sol', ms => { now += ms; });
        now++;
        if (change === 'final') await post('/events', { conversationId, events: [
          { kind: 'assistant_message', messageId: randomUUID(), turnId, text: 'Finished.', state: 'final', final: true, time: now }
        ] });
        if (change === 'stop') await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId, outcome: 'stopped', time: now }] });
        if (change === 'question') await post('/events', { conversationId, events: [{ kind: 'user_message', messageId: randomUUID(), text: 'A newer instruction', time: now }] });
        if (change === 'edited-question') await post('/events', { conversationId, events: [{ kind: 'user_message',
          messageId: row.recovery!.questionId, text: 'An explicitly authored change', authoredNow: true, time: now }] });
        if (change === 'activity') await attributedMcp(conversationId);
        if (change === 'setting') {
          await goal.setGoalSwitchNow(conversationId, mode === 'off' ? 'goal' : mode, false);
          await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, autoContinue: false } });
        }
        if (change === 'block') (await import('../src/main/session/blocked-chats.js')).setChatBlocked(conversationId, true);
        if (change === 'rebind') await rebindSession(session.id, conversationId, randomUUID());
        if (change === 'input') await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' });
        expect(await input.claimBrowserInput(row.id, 'late-doc', conversationId, true)).toBeNull();
        const cancelled = (await input.listInputs()).find(entry => entry.id === row.id)!;
        expect(cancelled.state).toBe('cancelled');
        if (change === 'block') expect(cancelled.error).toBe('Automatic Continue cancelled: this chat is blocked.');
        if (change === 'question') expect(cancelled.error).toBe('Automatic Continue cancelled: another user message arrived.');
      } finally { clock.mockRestore(); }
    });
});

it('retires a lost authorized browser receipt so the session accepts and delivers the next user message', async () => {
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const conversationId = randomUUID(), turnId = randomUUID();
    const session = await createSession({ title: 'Lost send receipt', conversationId });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-5.6-sol', time: now },
      { kind: 'turn_start', turnId, time: now },
      { kind: 'assistant_message', messageId: randomUUID(), turnId, text: 'Done.', state: 'final', final: true, time: ++now },
      { kind: 'turn_end', turnId, outcome: 'completed', time: ++now }
    ] });
    const lost = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'First request' });
    expect(await input.claimBrowserInput(lost.id, 'lost-document', conversationId, true)).not.toBeNull();
    expect(await input.authorizeBrowserInput(lost.id, 'lost-document', conversationId)).toBe(true);
    // The receipt never arrives, so the uncertain claim still owns the whole session.
    await expect(input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Second request' }))
      .rejects.toThrow('One message is already awaiting delivery');
    now += 899_999;
    input.resetInputForTests();
    expect((await input.listInputs()).find(item => item.id === lost.id)?.state).toBe('browser');
    await expect(input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Second request' }))
      .rejects.toThrow('One message is already awaiting delivery');
    // The bounded wait elapses across a restart, and the lost outcome is now visible.
    now += 1;
    input.resetInputForTests();
    expect((await input.listInputs()).find(item => item.id === lost.id)).toMatchObject({
      state: 'cancelled',
      error: 'Stopped waiting for delivery confirmation. The message may already have been sent; it will not be resent.'
    });
    // A terminal row is never offered or replayed, so at-most-once delivery is unchanged.
    expect((await input.pendingBrowserInputs()).map(item => item.id)).not.toContain(lost.id);
    expect(await input.claimBrowserInput(lost.id, 'replacement-document', conversationId, true)).toBeNull();
    const next = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Second request' });
    expect(await input.claimBrowserInput(next.id, 'replacement-document', conversationId, true)).not.toBeNull();
  } finally { clock.mockRestore(); }
});

// Measured 2026-09-27: first messages of app-started chats stayed in `browser` for days, so they got a
// six-hour bound. The 2.1.41 release round showed that was still too long: an opening whose page died
// right after Send sat invisible for hours and held every automatic extension update ("a message is
// being sent"). A first message now gives up waiting like any other send; a late receipt still binds it.
it('retires an opening send whose receipt never arrives after fifteen minutes, like any other send', async () => {
  let now = Date.now(); const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const request = message(null, 'off');
    expect((await handlers.get('sessions:send')!(null, request)).ok).toBe(true);
    const owner = `document-${request.id}`;
    expect((await post('/input/claim', { id: request.id, owner, conversationId: null, requiresAuthorization: true })).body.input).toMatchObject({ opening: true });
    expect((await post('/input/claim', { id: request.id, owner, conversationId: null, authorize: true })).body.ok).toBe(true);
    now += 15 * 60_000 - 1_000;
    input.resetInputForTests();
    expect((await input.listInputs()).find(row => row.id === request.id)?.state).toBe('browser');
    expect((await post('/status', { openConversations: [] })).body.inputOpeningIds).toContain(request.id);
    now += 2_000;
    input.resetInputForTests();
    expect((await input.listInputs()).find(row => row.id === request.id)).toMatchObject({
      state: 'cancelled',
      error: 'Stopped waiting for delivery confirmation. The message may already have been sent; it will not be resent.'
    });
    expect((await input.pendingBrowserInputs()).map(row => row.id)).not.toContain(request.id);
    // The extension no longer counts it as a message being sent, so its update can go ahead.
    expect((await post('/status', { openConversations: [] })).body.inputOpeningIds).not.toContain(request.id);
  } finally { clock.mockRestore(); }
});

describe('this install\'s connector names', () => {
  it('reach the extension with every status reply, and follow a changed suffix at once', async () => {
    await saveConfig(defaultConfig());
    expect((await post('/status', { openConversations: [] })).body.connectorNames).toEqual({
      core: 'Chat On Steroids Core', desktop: 'Chat On Steroids Desktop', plugins: 'Chat On Steroids Plugins'
    });
    await saveConfig({ ...defaultConfig(), connectorSuffix: 'Windows' });
    expect((await post('/status', { openConversations: [] })).body.connectorNames).toEqual({
      core: 'Chat On Steroids Core (Windows)', desktop: 'Chat On Steroids Desktop (Windows)', plugins: 'Chat On Steroids Plugins (Windows)'
    });
    await saveConfig(defaultConfig());
  });
});

// 2026-10-14: a prime's answer broke ("Connection interrupted") and was reloaded; the user's
// "weiter" for the running turn could not be taken by the page and was cancelled after 60 s.
// Nothing was sent, so it is kept and delivered after the turn instead.
it('keeps a message for the running turn that the page could not take, for after the turn', async () => {
  const conversationId = randomUUID(), turnId = randomUUID();
  const session = await createSession({ title: 'Message for a broken turn', conversationId });
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model: 'gpt-5.6-sol', time: Date.now() },
    { kind: 'user_message', messageId: randomUUID(), text: 'Inspect the current task', time: Date.now() },
    { kind: 'turn_start', turnId, time: Date.now() }
  ] });
  await attributedMcp(conversationId);
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto' });
  expect(row).toMatchObject({ directTurn: { id: turnId } });
  expect((await post('/input/claim', { id: row.id, owner: 'turn-page', conversationId, requiresAuthorization: true })).body.input)
    .toMatchObject({ id: row.id });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 61_000);
    const kept = (await input.listInputs()).find(entry => entry.id === row.id);
    expect(kept).toMatchObject({ state: 'queued', mode: 'after-turn', owner: null });
    expect(kept?.directTurn).toBeUndefined();
    expect(kept?.error).toMatch(/after the running answer/);
  } finally { vi.useRealTimers(); }
});

it('fails a branch the source page could not make, and gives its reserved chat the branch point', async () => {
  // Branch in new chat (#482): the page showing the source chat reports why it made no branch.
  const conversationId = randomUUID(), messageId = randomUUID();
  const source = await createSession({ title: 'Branch source', conversationId });
  const row = await input.enqueueInput({ id: randomUUID(), sessionId: null, text: 'Try the other approach.', mode: 'auto', dueAt: 0,
    model: null, reasoningEffort: null, branch: { sessionId: source.id, conversationId, messageId } });
  const branched = await getSession(row.sessionId!);
  expect(branched?.origin).toMatchObject({ kind: 'desktop', fromSessionId: source.id, branchOf: { conversationId, messageId } });
  expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId: randomUUID(), branchFailed: 'branch_unavailable' })).body.ok).toBe(false);
  expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId, branchFailed: 'not-a-reason' })).body.ok).toBe(false);
  expect((await post('/input/claim', { id: row.id, owner: 'a-document', conversationId, branchFailed: 'branch_message_missing' })).body.ok).toBe(true);
  expect((await input.listInputs()).find(item => item.id === row.id)).toMatchObject({ state: 'failed', error: input.BRANCH_ERRORS.branch_message_missing });
});

it('lets a branch from a chat of a linked project be claimed on its draft, not on the Project page (#482)', async () => {
  // Live 2.1.41 (VM): ChatGPT makes the branch where its source chat lives; the rule that a new chat
  // of a linked project is claimed only on that Project's page left the branch queued for good.
  const folder = path.join(directory, 'branch-project-' + randomUUID());
  await fs.mkdir(folder);
  const config = defaultConfig();
  await saveConfig({ ...config, roots: [{ name: 'project', path: folder }] });
  const projects = await import('../src/main/projects.js');
  const project = await addProject(folder);
  const request = (project.chatgpt as { requestId: string }).requestId;
  expect(await projects.claimProjectCreate(request, 'page-a')).toBe(true);
  expect(await projects.armProjectCreate(request, 'page-a')).toBe(true);
  expect(await projects.completeProjectCreate(request, 'page-a', `g-p-${'a'.repeat(32)}`)).toBe(true);
  const conversationId = randomUUID(), messageId = randomUUID();
  const source = await createSession({ title: 'Linked source', conversationId });
  await assignSessionProject(source.id, project.id);
  const branch = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', projectId: project.id,
    branch: { sessionId: source.id, conversationId, messageId } });
  const plain = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', projectId: project.id });
  const claim = async (id: string) => (await post('/input/claim', { id, owner: 'a-document', conversationId: null, requiresAuthorization: true })).body.input;
  expect(await claim(plain.id)).toBeNull();
  expect(await claim(branch.id)).toMatchObject({ id: branch.id, branch: { conversationId, messageId } });
});

it('gives a branch the history it was branched from before its first question, without duplicates (#482)', async () => {
  // Live 2.1.41 (VM): the first question was recorded at Send, the copied history only after the
  // page knew its new id, so the question sat above the history it continues.
  const source = randomUUID(), branched = randomUUID(), reply = randomUUID(), time = Date.now() - 60_000;
  const sourceSession = await createSession({ title: 'Branch source', conversationId: source });
  const earlier = [
    { kind: 'user_message', messageId: 'source-ask', text: 'Plan the release', time },
    { kind: 'assistant_message', messageId: reply, text: 'Tag first, then build.', state: 'final', final: true, time: time + 2 }
  ];
  await post('/events', { conversationId: source, events: earlier });
  // Recorded after the reply's final revision, as measured live: the step row and a revision of the
  // question (a later page scan). They are still part of the history up to that reply.
  await post('/events', { conversationId: source, events: [
    { kind: 'page_tool', messageId: 'source-step', text: 'Read the changelog', time: time + 1 },
    { kind: 'user_message', messageId: 'source-ask', text: 'Plan the release', reaction: 'liked', time }] });
  await post('/events', { conversationId: source, events: [
    { kind: 'user_message', messageId: 'source-later', text: 'Not part of the branch', time: time + 3 },
    { kind: 'assistant_message', messageId: 'source-later-reply', text: 'Neither.', state: 'final', final: true, time: time + 4 }] });
  const row = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', text: 'Try the other approach.',
    branch: { sessionId: sourceSession.id, conversationId: source, messageId: reply } });
  expect((await post('/input/claim', { id: row.id, owner: 'branch-page', conversationId: null, requiresAuthorization: true })).body.input).toMatchObject({ id: row.id });
  expect((await post('/input/claim', { id: row.id, owner: 'branch-page', conversationId: null, authorize: true })).body.ok).toBe(true);
  expect((await post('/input/bind', { id: row.id, owner: 'branch-page', conversationId: branched })).body.ok).toBe(true);
  expect((await post('/input/ack', { id: row.id, owner: 'branch-page', conversationId: branched, messageId: 'branch-ask' })).body.ok).toBe(true);
  // The page then reports everything it shows: the copied history, the question and the answer.
  await post('/events', { conversationId: branched, events: [...earlier, { kind: 'page_tool', messageId: 'source-step', text: 'Read the changelog', time: time + 1 },
    { kind: 'user_message', messageId: 'branch-ask', text: 'Try the other approach.', time: Date.now() },
    { kind: 'turn_start', turnId: 'branch-turn', time: Date.now() },
    { kind: 'assistant_message', messageId: 'branch-answer', turnId: 'branch-turn', text: 'Build first.', state: 'final', final: true, time: Date.now() },
    { kind: 'turn_end', turnId: 'branch-turn', outcome: 'completed', time: Date.now() }] });
  await (await import('../src/main/session/recorder.js')).flushRecorder();
  const store = await import('../src/main/session/store.js');
  const said = (await store.readEvents(row.sessionId!, { kinds: ['user_message', 'assistant_message', 'page_tool'] }))
    .sort((a, b) => positionOf(a) - positionOf(b)).map(event => 'messageId' in event ? event.messageId : '');
  // As ChatGPT draws the exchange: its step above its answer, whatever order they were recorded in.
  expect(said).toEqual(['source-ask', 'source-step', reply, 'branch-ask', 'branch-answer']);
  // Named by its own first message, not by the question it copied.
  expect((await getSession(row.sessionId!))?.title).toBe('Try the other approach.');
});

// 2.1.41 (user decision): a plan's new chat was named after stage 1's generated wording, and its first
// bubble showed that wording too, instead of the request the person typed.
it('names a plan\'s new chat and its first message by the person\'s own request', async () => {
  const conversationId = randomUUID();
  const objective = 'Write a two-line poem about a lighthouse, then a title.';
  const row = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', objective, authoredSource: 'objective',
    text: 'Complete the original creative-writing request in one implementation pass.', stages: ['Verify the poem against the request.'] });
  expect((await post('/input/claim', { id: row.id, owner: 'plan-page', conversationId: null, requiresAuthorization: true })).body.input).toMatchObject({ id: row.id });
  expect((await post('/input/claim', { id: row.id, owner: 'plan-page', conversationId: null, authorize: true })).body.ok).toBe(true);
  expect((await post('/input/bind', { id: row.id, owner: 'plan-page', conversationId })).body.ok).toBe(true);
  expect((await post('/input/ack', { id: row.id, owner: 'plan-page', conversationId, messageId: 'plan-ask' })).body.ok).toBe(true);
  await (await import('../src/main/session/recorder.js')).flushRecorder();
  const store = await import('../src/main/session/store.js');
  const [first] = await store.readEvents(row.sessionId!, { kinds: ['user_message'] });
  expect(first).toMatchObject({ kind: 'user_message', messageId: 'plan-ask', authoredText: objective });
  expect((await getSession(row.sessionId!))?.title).toBe(objective);
  // The delivered message itself still carries the complete workflow.
  expect(first?.kind === 'user_message' && first.message.text).toContain('Complete workflow:');
});

it('copies a branched turn in the order the source draws it, its answer after the steps (#482)', async () => {
  // Live 2.1.41 (VM): ChatGPT opened the answer early, the step came next, the answer was filled last.
  const source = randomUUID(), branched = randomUUID(), reply = randomUUID(), time = Date.now() - 60_000;
  const sourceSession = await createSession({ title: 'Turn source', conversationId: source });
  await post('/events', { conversationId: source, events: [
    { kind: 'turn_start', turnId: 'source-turn', time },
    { kind: 'user_message', messageId: 'turn-ask', turnId: 'source-turn', text: 'Check the sites', time },
    { kind: 'assistant_message', messageId: reply, turnId: 'source-turn', text: 'Checking', state: 'streaming', time: time + 1 },
    { kind: 'page_tool', messageId: 'turn-step', turnId: 'source-turn', text: 'Opened the sites', time: time + 2 },
    { kind: 'assistant_message', messageId: reply, turnId: 'source-turn', text: 'Both load.', state: 'final', final: true, time: time + 3 },
    { kind: 'turn_end', turnId: 'source-turn', outcome: 'completed', time: time + 4 }] });
  // A later page scan recorded the turn's interim text only after its final (measured live).
  await post('/events', { conversationId: source, events: [
    { kind: 'assistant_message', messageId: 'turn-interim', turnId: 'source-turn', text: 'I will check both.', state: 'streaming', time: time + 1 }] });
  const row = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', branch: { sessionId: sourceSession.id, conversationId: source, messageId: reply } });
  await post('/input/claim', { id: row.id, owner: 'branch-page', conversationId: null, requiresAuthorization: true });
  await post('/input/claim', { id: row.id, owner: 'branch-page', conversationId: null, authorize: true });
  expect((await post('/input/bind', { id: row.id, owner: 'branch-page', conversationId: branched })).body.ok).toBe(true);
  const store = await import('../src/main/session/store.js');
  const said = (await store.readEvents(row.sessionId!, { kinds: ['user_message', 'assistant_message', 'page_tool'] }))
    .sort((a, b) => positionOf(a) - positionOf(b)).map(event => 'messageId' in event ? event.messageId : '');
  expect(said).toEqual(['turn-ask', 'turn-step', 'turn-interim', reply]);
});

it('copies a long branched message in full, from its own copy of the overflow (#482)', async () => {
  // Older recordings kept long messages inline up to a cap and the rest in the chat's own asset.
  const source = randomUUID(), branched = randomUUID(), reply = randomUUID(), time = Date.now() - 60_000;
  const long = 'x'.repeat(20_000) + 'THE-END';
  const store = await import('../src/main/session/store.js');
  const sourceSession = await createSession({ title: 'Long source', conversationId: source });
  const assetId = (await store.writeOverflowText(sourceSession.id, long))!;
  await store.upsertMessageEvent(sourceSession.id, { kind: 'user_message', source: 'extension', time, messageId: 'long-ask',
    message: { text: `${long.slice(0, 12_000)}\n…[stored in full as ${assetId}]`, truncated: true, chars: long.length, assetId } });
  await store.upsertMessageEvent(sourceSession.id, { kind: 'assistant_message', source: 'extension', time: time + 1, messageId: reply,
    message: { text: 'Read it.', truncated: false, chars: 8 }, state: 'final', final: true });
  const row = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', branch: { sessionId: sourceSession.id, conversationId: source, messageId: reply } });
  await post('/input/claim', { id: row.id, owner: 'branch-page', conversationId: null, requiresAuthorization: true });
  await post('/input/claim', { id: row.id, owner: 'branch-page', conversationId: null, authorize: true });
  expect((await post('/input/bind', { id: row.id, owner: 'branch-page', conversationId: branched })).body.ok).toBe(true);
  const [copied] = await store.readEvents(row.sessionId!, { kinds: ['user_message'] });
  const stored = (copied as { message: { text: string; truncated: boolean; assetId?: string } }).message;
  expect(stored).toMatchObject({ truncated: true, chars: long.length });
  // Assets are named by content; the branch chat holds its own copy of it.
  expect(stored.text).toContain(stored.assetId);
  expect(await store.readOverflowText(row.sessionId!, stored.assetId!)).toBe(long);
});

it('copies only the chat a branch was made from, not the chat a Compact & Resume left (#482)', async () => {
  const old = randomUUID(), source = randomUUID(), branched = randomUUID(), reply = randomUUID();
  let now = Date.now() - 120_000; const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const sourceSession = await createSession({ title: 'Resumed source', conversationId: old });
    await post('/events', { conversationId: old, events: [
      { kind: 'user_message', messageId: 'old-ask', text: 'Before the compaction', time: now },
      { kind: 'assistant_message', messageId: 'old-reply', text: 'Old answer.', state: 'final', final: true, time: now + 1 }] });
    now += 10_000;
    expect(await rebindSession(sourceSession.id, old, source)).toBe(true);
    now += 10_000;
    await post('/events', { conversationId: source, events: [
      { kind: 'user_message', messageId: 'new-ask', text: 'After the compaction', time: now },
      { kind: 'assistant_message', messageId: reply, text: 'New answer.', state: 'final', final: true, time: now + 1 }] });
    now += 10_000;
    const row = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', branch: { sessionId: sourceSession.id, conversationId: source, messageId: reply } });
    await post('/input/claim', { id: row.id, owner: 'branch-page', conversationId: null, requiresAuthorization: true });
    await post('/input/claim', { id: row.id, owner: 'branch-page', conversationId: null, authorize: true });
    expect((await post('/input/bind', { id: row.id, owner: 'branch-page', conversationId: branched })).body.ok).toBe(true);
    const store = await import('../src/main/session/store.js');
    const said = (await store.readEvents(row.sessionId!, { kinds: ['user_message', 'assistant_message'] })).map(event => 'messageId' in event ? event.messageId : '');
    expect(said).toEqual(['new-ask', reply]);
  } finally { clock.mockRestore(); }
});

it('holds a message to a worker chat the app archived until that chat is restored (#1701)', async () => {
  const archive = await import('../src/main/worker-archive.js');
  archive.resetWorkerArchiveForTests();
  await saveConfig({ ...getConfig(), multiAgent: { ...getConfig().multiAgent, archiveWorkerChats: true } });
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Archived worker', conversationId });
  archive.queueWorkerArchives([conversationId]);
  expect(archive.nextWorkerArchive()).toEqual({ conversationId, archive: true });
  archive.settleWorkerArchive(conversationId, 'archived');
  const row = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto' as const });
  expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(false);
  expect(archive.nextWorkerArchive()).toEqual({ conversationId, archive: false });
  archive.settleWorkerArchive(conversationId, 'unarchived');
  expect((await input.pendingBrowserInputs()).some(item => item.id === row.id)).toBe(true);
});

it.each(['GPT-5.6 Sol', 'gpt-6-pro'])('sends a message typed after Stop once ChatGPT shows the turn stopped (%s)', async model => {
  // Measured 2026-10-20 on Windows: Stop a second after a command's result, ChatGPT confirmed the
  // stop, and the message typed next waited 3 minutes (10 for Pro) behind the stopped turn's
  // activity window. That window stays for the app's own automatic sends.
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Stopped then typed', conversationId });
  const time = Date.now();
  await post('/events', { conversationId, events: [
    { kind: 'model_selection', model, time },
    { kind: 'user_message', messageId: 'stop-question', text: 'Work', authoredNow: true, time },
    { kind: 'turn_start', turnId: 'stopped-turn', time }
  ] });
  await attributedMcp(conversationId);
  await post('/events', { conversationId, events: [{ kind: 'turn_end', turnId: 'stopped-turn', outcome: 'stopped', time: Date.now() }] });
  expect(await input.sessionInputPolicy(session.id)).toMatchObject({ browserAllowed: false, stoppedIdle: true });
  const typed = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto' as const });
  expect((await input.pendingBrowserInputs()).some(item => item.id === typed.id)).toBe(true);
  await input.cancelInput(typed.id);
  // An automatic after-turn message still waits for the window.
  const queued = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'after-turn' as const });
  expect((await input.pendingBrowserInputs()).some(item => item.id === queued.id)).toBe(false);
});


// Haz on #1990: where a message came from is main's to say; the window cannot mark one as from Telegram.
it('never lets the window mark a message as from Telegram', async () => {
  const session = await createSession({ title: 'Typed here', conversationId: randomUUID() });
  const result = await handlers.get('sessions:send')!(null, { ...message(session.id, 'off'), mode: 'auto' as const, via: 'telegram' });
  expect(result.ok).toBe(true);
  expect(result.data.via).toBeUndefined();
  expect((await input.listInputs()).find(row => row.id === result.data.id)?.via).toBeUndefined();
});

// "Chats working at once" (#1694): the app's own sends wait for a slot; the person's never do.
it("holds a scheduled run while other chats fill every slot, never the person's own message, and goes when one frees", async () => {
  const slots = await import('../src/main/chats-at-once.js');
  const bridgeSource = slots.workingChatsSourceForTests();
  let working = new Set<string>(['another-chat']);
  slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(() => working);
  try {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false },
      multiAgent: { ...defaultConfig().multiAgent, chatsAtOnce: 1 } });
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Scheduled run waits for a slot', conversationId });
    const scheduled = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Check the issues',
      scheduled: { scheduleId: randomUUID(), dueAt: Date.now(), late: false } });
    expect((await input.pendingBrowserInputs()).some(item => item.id === scheduled.id)).toBe(false);
    expect((await input.listInputs()).find(item => item.id === scheduled.id)?.slotWait).toBe('slots');
    expect(await input.queuedInputOfferBlocker(scheduled.id)).toMatch(/free slot: 1 chats are working \(limit 1\)/);
    // The person's own message goes out with every slot taken, also in a chat that is not working.
    const mine = await createSession({ title: 'My own chat', conversationId: randomUUID() });
    const typed = await input.enqueueInput({ ...message(mine.id, 'off'), mode: 'auto', text: 'My own question' });
    expect((await input.pendingBrowserInputs()).some(item => item.id === typed.id)).toBe(true);
    await input.cancelInput(typed.id);
    // The other chat finishes: the scheduled run is offered, and its row no longer says it waits.
    working = new Set();
    expect((await input.pendingBrowserInputs()).some(item => item.id === scheduled.id)).toBe(true);
    expect((await input.listInputs()).find(item => item.id === scheduled.id)?.slotWait).toBeUndefined();
    // Offered again on the next poll before its chat shows as working: its slot is its own.
    working = new Set(['a-third-chat']);
    expect((await input.pendingBrowserInputs()).some(item => item.id === scheduled.id)).toBe(true);
    await input.cancelInput(scheduled.id);
  } finally {
    slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(bridgeSource);
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
  }
});

// CodeRabbit on #2051: time the app itself held a message is not the browser's minute.
it('keeps a slot-held scheduled run queued past the pickup minute, also across a restart, and counts the minute from the release', async () => {
  const slots = await import('../src/main/chats-at-once.js');
  const bridgeSource = slots.workingChatsSourceForTests();
  let working = new Set<string>(['another-chat']);
  slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(() => working);
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false },
      multiAgent: { ...defaultConfig().multiAgent, chatsAtOnce: 1 } });
    const session = await createSession({ title: 'Scheduled run held past a minute', conversationId: randomUUID() });
    const scheduled = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Check the issues',
      scheduled: { scheduleId: randomUUID(), dueAt: now, late: false } });
    const state = async () => (await input.listInputs()).find(item => item.id === scheduled.id)?.state;
    for (let step = 0; step < 6; step++) {
      expect((await input.pendingBrowserInputs()).some(item => item.id === scheduled.id)).toBe(false);
      now += 20_000;
    }
    expect(await state()).toBe('queued');
    // A restart while it is held: the saved hold still counts.
    await flushDurable(); input.resetInputForTests();
    now += 30_000;
    expect(await state()).toBe('queued');
    // The slot frees: offered, and the browser's minute starts now.
    working = new Set();
    expect((await input.pendingBrowserInputs()).some(item => item.id === scheduled.id)).toBe(true);
    now += 50_000;
    expect(await state()).toBe('queued');
    now += 15_000;
    expect(await state()).toBe('failed');
  } finally {
    clock.mockRestore();
    slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(bridgeSource);
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
  }
});

it("refuses the claim and Send of an automatic message once ChatGPT's pause starts after its offer", async () => {
  const slots = await import('../src/main/chats-at-once.js');
  const bridgeSource = slots.workingChatsSourceForTests();
  slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(() => new Set());
  try {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false },
      multiAgent: { ...defaultConfig().multiAgent, chatsAtOnce: 2 } });
    const conversationId = randomUUID();
    const session = await createSession({ title: 'Pause after the offer', conversationId });
    const scheduled = () => input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Check the issues',
      scheduled: { scheduleId: randomUUID(), dueAt: Date.now(), late: false } });
    const first = await scheduled();
    expect((await input.pendingBrowserInputs()).some(item => item.id === first.id)).toBe(true);
    // Claimed with Send still to be authorized, then the pause starts.
    expect(await input.claimBrowserInput(first.id, 'pause-page', conversationId, true)).not.toBeNull();
    const now = Date.now();
    slots.noteChatLimit('limited-a', null, now, now);
    slots.noteChatLimit('limited-b', null, now, now);
    expect(await input.authorizeBrowserInput(first.id, 'pause-page', conversationId)).toBe(false);
    await input.cancelInput(first.id);
    // Offered before the pause, claimed after it: not handed out, still queued.
    slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(() => new Set());
    const second = await scheduled();
    expect((await input.pendingBrowserInputs()).some(item => item.id === second.id)).toBe(true);
    slots.noteChatLimit('limited-a', null, Date.now(), Date.now());
    slots.noteChatLimit('limited-b', null, Date.now(), Date.now());
    expect(await input.claimBrowserInput(second.id, 'pause-page', conversationId, true)).toBeNull();
    expect((await input.listInputs()).find(item => item.id === second.id)?.state).toBe('queued');
    await input.cancelInput(second.id);
  } finally {
    slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(bridgeSource);
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
  }
});

it("pauses on ChatGPT's blocking limit notice in two chats even without a retry time, and not on a replayed old one", async () => {
  const slots = await import('../src/main/chats-at-once.js');
  const bridgeSource = slots.workingChatsSourceForTests();
  slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(() => new Set());
  try {
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false },
      multiAgent: { ...defaultConfig().multiAgent, chatsAtOnce: 2 } });
    const limited = async (at: number) => {
      const conversationId = randomUUID();
      await createSession({ title: 'Limited chat', conversationId });
      await post('/events', { conversationId, events: [
        { kind: 'chat_error', text: 'You have hit your limit. Please try again later.', recoverable: false, blocking: true, time: at }
      ] });
    };
    // Two notices replayed from twenty minutes ago: no new evidence.
    await limited(Date.now() - 20 * 60_000);
    await limited(Date.now() - 20 * 60_000);
    expect(slots.chatsAtOnceStatus().pauseUntil).toBeNull();
    // Two fresh ones without a retry time: the 15-minute pause (CodeRabbit on #2051).
    await limited(Date.now());
    expect(slots.chatsAtOnceStatus().pauseUntil).toBeNull();
    await limited(Date.now());
    expect(slots.chatsAtOnceStatus().pauseUntil).toBeGreaterThan(Date.now() + 14 * 60_000);
  } finally {
    slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(bridgeSource);
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
  }
});

it('takes no slot for a message that waits for its ChatGPT Project anyway', async () => {
  const slots = await import('../src/main/chats-at-once.js');
  const bridgeSource = slots.workingChatsSourceForTests();
  slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(() => new Set());
  const folder = path.join(directory, 'slot-project-' + randomUUID());
  await fs.mkdir(folder);
  try {
    const config = defaultConfig();
    await saveConfig({ ...config, roots: [{ name: 'slot-project', path: folder }], goal: { ...config.goal, enabled: false },
      multiAgent: { ...config.multiAgent, chatsAtOnce: 1 } });
    // The project's ChatGPT Project is still being asked for: its new chat cannot open yet.
    const project = await addProject(folder);
    const waiting = await input.enqueueInput({ ...message(null, 'off'), mode: 'auto', projectId: project.id, text: 'Start the report',
      scheduled: { scheduleId: randomUUID(), dueAt: Date.now(), late: false } });
    expect((await input.pendingBrowserInputs()).some(item => item.id === waiting.id)).toBe(false);
    // The only slot stays free for another chat's automatic message.
    const session = await createSession({ title: 'Gets the free slot', conversationId: randomUUID() });
    const other = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Check the issues',
      scheduled: { scheduleId: randomUUID(), dueAt: Date.now(), late: false } });
    expect((await input.pendingBrowserInputs()).some(item => item.id === other.id)).toBe(true);
    await input.cancelInput(other.id); await input.cancelInput(waiting.id);
  } finally {
    slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(bridgeSource);
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
  }
});

it("holds a Loop step at /goal/draft while other chats fill every slot, says so in the chat, and lets it ask once one frees", async () => {
  const bridge = await import('../src/main/bridge.js');
  const slots = await import('../src/main/chats-at-once.js');
  const bridgeSource = slots.workingChatsSourceForTests();
  let working = new Set<string>(['another-chat']);
  slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(() => working);
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Loop step waits for a slot', conversationId });
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await saveConfig({ ...defaultConfig(), multiAgent: { ...defaultConfig().multiAgent, chatsAtOnce: 1 } });
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-6-pro', time: now },
      { kind: 'user_message', messageId: 'request', text: 'Build all stage layers', time: now },
      { kind: 'turn_start', turnId: 'slot-source', time: now },
      { kind: 'turn_end', turnId: 'slot-source', outcome: 'failed', reason: 'thinking_failed', time: now + 1 }
    ] });
    await goal.setGoalSwitchNow(conversationId, 'loop', false, true);
    now += 300001;
    await bridge.setSessionAutomation(session.id, 'loop');
    const pending = goal.goalPendingReplyFor(conversationId)!;
    expect(pending).toBeTruthy();
    const draft = { conversationId, turnId: pending.turnId, clientId: 'slot-page', terminalRequired: true };
    const held = await post('/goal/draft', draft);
    expect(held.status).toBe(409);
    expect(held.body).toMatchObject({ error: 'chats_at_once', retryable: true });
    expect((await bridge.sessionControlsFor(session.id)).goalWait).toEqual({ reason: 'slots' });
    working = new Set();
    expect((await post('/goal/draft', draft)).status).toBe(200);
    // A request refused for another reason holds no slot (CodeRabbit on #2051): the gate is asked last.
    slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(() => working);
    expect((await post('/goal/draft', { ...draft, clientId: 'another-page' })).body.error).toBe('goal_owned_elsewhere');
    expect(slots.automaticSendRefusal('input:someone-else', 'someone-else')).toBeNull();
    await bridge.setSessionAutomation(session.id, 'off');
  } finally {
    clock.mockRestore();
    slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(bridgeSource);
    await saveConfig(defaultConfig());
  }
});

it("asks again at Send for a ready Goal message whose slot hold ran out while it was drafted (CodeRabbit on #2051)", async () => {
  const bridge = await import('../src/main/bridge.js');
  const slots = await import('../src/main/chats-at-once.js');
  const bridgeSource = slots.workingChatsSourceForTests();
  let working = new Set<string>();
  slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(() => working);
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Goal message waits at Send', conversationId });
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    // Offline templates: the draft is ready without a helper chat or an API key.
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, backend: 'templates' },
      multiAgent: { ...defaultConfig().multiAgent, chatsAtOnce: 1 } });
    await goal.setGoalObjectiveNow(conversationId, 'Complete the current requested work');
    await goal.setGoalSwitchNow(conversationId, 'goal', true);
    await post('/events', { conversationId, events: [
      { kind: 'model_selection', model: 'gpt-6-pro', time: now },
      { kind: 'user_message', messageId: 'request', text: 'Build all stage layers', time: now },
      { kind: 'turn_start', turnId: 'send-source', time: now },
      { kind: 'assistant_message', turnId: 'send-source', messageId: 'send-source-answer', text: 'More remains\n[[COS_GOAL:CONTINUE]]', state: 'final', final: true, time: now + 1 },
      { kind: 'turn_end', turnId: 'send-source', outcome: 'completed', time: now + 2 }
    ] });
    const store = await import('../src/main/session/store.js');
    const [answer] = await store.readRecentEvents(session.id, 1, { kinds: ['assistant_message'] });
    await goal.acceptGoalReplyNow({ conversationId, sessionId: session.id, replyId: 'send-source-obligation', turnId: 'send-source', eventSeq: answer!.seq, blocked: false });
    const pending = goal.goalPendingReplyFor(conversationId)!;
    expect(pending).toBeTruthy();
    expect((await post('/goal/draft', { conversationId, turnId: pending.turnId, clientId: 'slot-page', terminalRequired: true })).status).toBe(200);
    // Drafting outlasts the slot's hold and another chat takes the only slot meanwhile: the ready
    // message is asked about again at Send and waits, untyped (CodeRabbit on #2051).
    await vi.waitFor(() => expect(goal.goalViewFor(conversationId, 'slot-page')?.stage).toBe('ready'), { timeout: 10_000, interval: 25 });
    const activity = () => fetch(`http://127.0.0.1:${bridgePort()}/activity?conversationId=${conversationId}&goalClient=slot-page`, { headers: {
      authorization: `Bearer ${bearer}`, 'x-extension-version': APP_VERSION, 'x-extension-protocol': String(BRIDGE_PROTOCOL)
    } }).then(r => r.json());
    expect((await activity()).goal.slotWait).toBeUndefined();
    now += 3 * 60_000;
    working = new Set(['another-chat']);
    expect((await activity()).goal).toMatchObject({ draft: { stage: 'ready' }, slotWait: expect.stringMatching(/1 chats are working/) });
    // The desktop chat says why too, instead of "Message ready" (CodeRabbit on #2051).
    expect((await bridge.sessionControlsFor(session.id)).goalWait).toEqual({ reason: 'slots' });
    working = new Set();
    expect((await activity()).goal.slotWait).toBeUndefined();
    expect((await bridge.sessionControlsFor(session.id)).goalWait).toBeNull();
    await bridge.setSessionAutomation(session.id, 'off');
  } finally {
    clock.mockRestore();
    slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(bridgeSource);
    await saveConfig(defaultConfig());
  }
});

// #2074: the texts a page may treat as this app's own leftover in the message box.
it("lists only the app's own automatic messages ChatGPT received, never the person's, as message-box leftovers", async () => {
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Own leftovers', conversationId });
  const deliver = async (row: { id: string }, messageId: string) => {
    expect(await input.claimBrowserInput(row.id, 'leftover-page', conversationId, true)).not.toBeNull();
    expect(await input.authorizeBrowserInput(row.id, 'leftover-page', conversationId)).toBe(true);
    expect(await input.acknowledgeBrowserInput(row.id, 'leftover-page', conversationId, messageId)).toBe(true);
  };
  const scheduled = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Check the open issues and report',
    scheduled: { scheduleId: randomUUID(), dueAt: Date.now(), late: false } });
  await deliver(scheduled, 'scheduled-message');
  const mine = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'My own question about the issues' });
  await deliver(mine, 'my-message');
  const waiting = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Not sent yet',
    scheduled: { scheduleId: randomUUID(), dueAt: Date.now() + 60 * 60_000, late: false } });
  const sent = await input.ownSentResidue(conversationId);
  // Each with its ChatGPT message id, which the page matches to the chat's latest message (CodeRabbit on #2079).
  expect(sent).toEqual([expect.objectContaining({ messageId: 'scheduled-message', text: expect.stringContaining('Check the open issues and report') })]);
  expect(sent.some(row => row.text.includes('My own question'))).toBe(false);
  expect(sent.some(row => row.text.includes('Not sent yet'))).toBe(false);
  expect(await input.ownSentResidue(randomUUID())).toEqual([]);
  await input.cancelInput(waiting.id);
  // The outbox keeps only its newest finished rows across all chats; the chat's latest automatic
  // send is still known after they are gone, and after a restart (CodeRabbit on #2079).
  await flushDurable();
  await writeDurableNow('session-input', []);
  input.resetInputForTests();
  expect(await input.ownSentResidue(conversationId)).toEqual([expect.objectContaining({ messageId: 'scheduled-message' })]);
});

// #2074 saved data: the own-sent store starts empty for data saved by the previous version, and a
// damaged file or entry is dropped while the good entries stay.
it('reads the own-sent store from an older version as empty and drops damaged entries', async () => {
  const conversationId = randomUUID();
  await flushDurable();
  await writeDurableNow('own-sent-receipts', null);
  input.resetInputForTests();
  expect(await input.ownSentResidue(conversationId)).toEqual([]);
  await writeDurableNow('own-sent-receipts', 'not a list');
  input.resetInputForTests();
  expect(await input.ownSentResidue(conversationId)).toEqual([]);
  await writeDurableNow('own-sent-receipts', [
    { conversationId, text: 'Continue the task', messageId: 'kept-message', at: Date.now() },
    { conversationId, text: '', messageId: 'empty-text', at: Date.now() },
    { conversationId: 42, text: 'Broken owner', messageId: 'bad-owner', at: Date.now() },
    { conversationId, text: 'Private words with a broken time', messageId: 'bad-time', at: 'yesterday' },
    'garbage'
  ]);
  input.resetInputForTests();
  expect(await input.ownSentResidue(conversationId)).toEqual([{ text: 'Continue the task', messageId: 'kept-message' }]);
  // The rejected rows leave the disk too, not only memory (CodeRabbit on #2079).
  await flushDurable();
  const { readDurable } = await import('../src/main/durable.js');
  expect(JSON.stringify(await readDurable('own-sent-receipts'))).not.toContain('Private words');
  // A file whose JSON is broken still holds text on disk: it is replaced by a clean store.
  const file = path.join(directory, 'state', 'own-sent-receipts.json');
  await fs.writeFile(file, '[{"conversationId":"x","text":"Private words in a broken file"', 'utf8');
  input.resetInputForTests();
  expect(await input.ownSentResidue(conversationId)).toEqual([]);
  await flushDurable();
  const raw = await fs.readFile(file, 'utf8');
  expect(raw).not.toContain('Private words');
  expect(JSON.parse(raw)).toEqual({ version: 1, receipts: [], forgotten: [] });
});

// CodeRabbit on #2079: a chat ChatGPT deleted loses its own-sent record, and a save keeps nothing
// older than the window a page may use it in.
it('forgets the own-sent record of a chat ChatGPT deleted, and drops old records when it saves', async () => {
  const { readDurable } = await import('../src/main/durable.js');
  const gone = randomUUID(), old = randomUUID();
  await flushDurable();
  await writeDurableNow('own-sent-receipts', [
    { conversationId: gone, text: 'Continue the task', messageId: 'gone-message', at: Date.now() },
    { conversationId: old, text: 'An old continue', messageId: 'old-message', at: Date.now() - 25 * 60 * 60_000 }
  ]);
  input.resetInputForTests();
  expect(await input.ownSentResidue(gone)).toEqual([{ text: 'Continue the task', messageId: 'gone-message' }]);
  expect(await input.ownSentResidue(old)).toEqual([]);
  await input.failInputsForDeletedConversation(gone);
  expect(await input.ownSentResidue(gone)).toEqual([]);
  // Saved at once, without the deleted chat's text and without the old record.
  expect(await readDurable('own-sent-receipts')).toEqual({ version: 1, receipts: [], forgotten: [expect.objectContaining({ conversationId: gone })] });
});

// CodeRabbit on #2079: a send acknowledged after its chat was deleted does not record it again.
it("does not record a deleted chat's automatic send that is acknowledged afterwards", async () => {
  const { readDurable } = await import('../src/main/durable.js');
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Deleted while sending', conversationId });
  const scheduled = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'The person\'s scheduled words',
    scheduled: { scheduleId: randomUUID(), dueAt: Date.now(), late: false } });
  expect(await input.claimBrowserInput(scheduled.id, 'late-page', conversationId, true)).not.toBeNull();
  expect(await input.authorizeBrowserInput(scheduled.id, 'late-page', conversationId)).toBe(true);
  await input.forgetOwnSent([conversationId]);
  expect(await input.acknowledgeBrowserInput(scheduled.id, 'late-page', conversationId, 'late-message')).toBe(true);
  await flushDurable();
  const saved = await readDurable<{ receipts: Array<{ conversationId: string }> }>('own-sent-receipts');
  expect(saved?.receipts.some(row => row.conversationId === conversationId)).toBe(false);
  // After a restart too.
  input.resetInputForTests();
  await input.forgetOwnSent([]);
  expect((await readDurable<{ receipts: Array<{ conversationId: string }> }>('own-sent-receipts'))?.receipts
    .some(row => row.conversationId === conversationId)).toBe(false);
});

// CodeRabbit on #2079: expired text leaves the disk when the store is read, and a deletion racing
// another chat's send keeps both changes.
it('drops expired own-sent text from disk on read, and keeps both changes when a deletion races a send', async () => {
  const { readDurable } = await import('../src/main/durable.js');
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
  const expired = randomUUID(), deleted = randomUUID();
  await flushDurable();
  await writeDurableNow('own-sent-receipts', { version: 1, receipts: [
    { conversationId: expired, text: 'An expired continue', messageId: 'expired-message', at: Date.now() - 25 * 60 * 60_000 },
    { conversationId: deleted, text: 'Soon deleted', messageId: 'deleted-message', at: Date.now() }
  ], forgotten: [] });
  input.resetInputForTests();
  expect(await input.ownSentResidue(expired)).toEqual([]);
  await flushDurable();
  expect(((await readDurable<any>('own-sent-receipts'))!.receipts as Array<{ messageId: string }>).map(row => row.messageId)).toEqual(['deleted-message']);
  // A send for another chat is acknowledged while the deletion is being saved.
  const kept = randomUUID();
  const session = await createSession({ title: 'Kept while another is deleted', conversationId: kept });
  const scheduled = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Kept continue',
    scheduled: { scheduleId: randomUUID(), dueAt: Date.now(), late: false } });
  expect(await input.claimBrowserInput(scheduled.id, 'race-page', kept, true)).not.toBeNull();
  expect(await input.authorizeBrowserInput(scheduled.id, 'race-page', kept)).toBe(true);
  await Promise.all([input.forgetOwnSent([deleted]), input.acknowledgeBrowserInput(scheduled.id, 'race-page', kept, 'kept-message')]);
  await flushDurable();
  const saved = (await readDurable<any>('own-sent-receipts'))!;
  expect((saved.receipts as Array<{ messageId: string }>).map(row => row.messageId)).toEqual(['kept-message']);
  expect((saved.forgotten as Array<{ conversationId: string }>).map(row => row.conversationId)).toEqual([deleted]);
});

// CodeRabbit on #2079: a store that cannot be read for the moment is not cached as empty.
it('reads the own-sent store again after it could not be read for a moment', async () => {
  const conversationId = randomUUID();
  const dir = path.join(directory, 'state', 'own-sent-receipts.json');
  await flushDurable();
  await fs.rm(dir, { force: true });
  // A directory where the file belongs: unreadable, but not damaged data.
  await fs.mkdir(dir, { recursive: true });
  input.resetInputForTests();
  await expect(input.ownSentResidue(conversationId)).rejects.toThrow();
  await fs.rm(dir, { recursive: true, force: true });
  await writeDurableNow('own-sent-receipts', { version: 1, receipts: [
    { conversationId, text: 'Continue the task', messageId: 'readable-again', at: Date.now() }], forgotten: [] });
  // Not the empty snapshot of the failed read.
  expect(await input.ownSentResidue(conversationId)).toEqual([{ text: 'Continue the task', messageId: 'readable-again' }]);
});

// CodeRabbit on #2079: a send acknowledged while the store could not be read is recorded once it can.
it('records an automatic send acknowledged while the own-sent store was unreadable, once it reads again', async () => {
  const { readDurable } = await import('../src/main/durable.js');
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false } });
  const conversationId = randomUUID();
  const session = await createSession({ title: 'Acknowledged while unreadable', conversationId });
  const file = path.join(directory, 'state', 'own-sent-receipts.json');
  await flushDurable();
  await fs.rm(file, { recursive: true, force: true });
  await fs.mkdir(file, { recursive: true });
  input.resetInputForTests();
  const scheduled = await input.enqueueInput({ ...message(session.id, 'off'), mode: 'auto', text: 'Continue while unreadable',
    scheduled: { scheduleId: randomUUID(), dueAt: Date.now(), late: false } });
  expect(await input.claimBrowserInput(scheduled.id, 'unreadable-page', conversationId, true)).not.toBeNull();
  expect(await input.authorizeBrowserInput(scheduled.id, 'unreadable-page', conversationId)).toBe(true);
  // The acknowledgement itself never fails on the store.
  expect(await input.acknowledgeBrowserInput(scheduled.id, 'unreadable-page', conversationId, 'unreadable-message')).toBe(true);
  await fs.rm(file, { recursive: true, force: true });
  await writeDurableNow('session-input', []);
  // Readable again, and the outbox history no longer has the row: the receipt is still recorded.
  expect(await input.ownSentResidue(conversationId)).toEqual([expect.objectContaining({ messageId: 'unreadable-message' })]);
  await flushDurable();
  expect(JSON.stringify(await readDurable('own-sent-receipts'))).toContain('unreadable-message');
});
