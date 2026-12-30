/**
 * The settings handler, exercised through the channel the renderer actually uses.
 *
 * Only the part where two subsystems have to be shut down in the right order. The rest of
 * the IPC surface is thin validation over modules that have their own tests.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { failNextFsCall } from './fs-fault.js';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { clickFinishedChatNotification } from '../src/main/finished-notification-click.js';

type Handler = (event: unknown, payload: unknown) => Promise<unknown>;
const handlers = new Map<string, Handler>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel)
  },
  BrowserWindow: class {},
  clipboard: { readText: () => '', writeText: () => undefined },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })), showSaveDialog: vi.fn(async () => ({ canceled: true })), showMessageBox: vi.fn(async () => ({ response: 0 })) },
  shell: { openExternal: vi.fn(async () => undefined), openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() },
  nativeTheme: { themeSource: 'system' },
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  app: { on: vi.fn(), once: vi.fn(), getPath: (_name: string) => '', getLocale: () => 'en-US', getVersion: vi.fn(() => '0.0.0'), getAppPath: () => process.cwd(), isPackaged: false }
}));

// This suite owns IPC behavior, not Electron's packaged-vs-checkout path discovery.
vi.mock('../src/main/extension-path.js', () => ({ extensionDir: () => process.cwd(), shippedExtensionBuild: () => null, extensionUpdateOffer: () => null, prepareExtensionUpdate: () => null }));
vi.mock('../src/main/browser.js', () => ({ openInPreferredBrowser: vi.fn(async () => 'chrome.exe') }));
const surfacePaths = vi.hoisted(() => ({ forget: vi.fn(async () => undefined) }));
vi.mock('../src/main/mcp/persistent-paths.js', () => ({
  loadSurfaceTokens: vi.fn(async () => ({})), rememberSurfaceTokens: vi.fn(async () => true), forgetSurfaceTokens: surfacePaths.forget
}));

const { defaultConfig, getConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initSecretsPath, resetSecretsCacheForTests } = await import('../src/main/secrets.js');
const { appendEvent, createSession, getSession, initSessionStore, rebindSession, resetSessionStoreForTests, upsertMessageEvent } = await import('../src/main/session/store.js');
const { flushDurable, initDurableStore, readDurable, writeDurableNow, writeDurableSoon } = await import('../src/main/durable.js');
const { pendingCommands, resetBridgeForTests, setBrowserOpener, startBridge, stopBridge } = await import(
  '../src/main/bridge.js'
);
const {
  bindConversation,
  finishAgent,
  onRetiredWorkersPersist,
  onRetiredWorkersPersistNow,
  onSwarmPersist,
  onSwarmPersistNow,
  pauseSwarmForDisable,
  persistAgentAuthorityNow,
  pendingWorkerRevivals,
  releaseQuiescentRun,
  resetSwarm,
  restoreSwarm,
  sendMessage,
  snapshotRetiredWorkers,
  snapshotSwarm,
  spawn,
  swarmStateForCaller
} = await import('../src/main/agents.js');
const { registerIpc, cleanSessionName, personsMessage, openSessionChat } = await import('../src/main/ipc.js');
const { openInPreferredBrowser } = await import('../src/main/browser.js');
const bridgeModule = await import('../src/main/bridge.js');
const { app, nativeTheme, safeStorage, shell, dialog } = await import('electron');
const { extensionDownloadUrl } = await import('../src/main/version.js');
const { resetWorkspaces, setWorkspaceFor, workspaceEntries } = await import('../src/main/workspace.js');
const { faultGate, makeTempDir, removeTempDir } = await import('./helpers.js');

let dir: string;
let currentWindow: {
  setBackgroundColor: ReturnType<typeof vi.fn>;
  setTitleBarOverlay: ReturnType<typeof vi.fn>;
  isDestroyed: () => boolean;
  webContents: { send: ReturnType<typeof vi.fn> };
} | null = null;
/** How many times the IPC layer asked the app to quit so a staged update can be applied. */
let quitToInstallCalls = 0;

const save = (patch: unknown, base: unknown = getConfig()): Promise<any> =>
  handlers.get('settings:save')!(null, { patch, base }) as Promise<any>;
const renameRoot = (payload: unknown): Promise<any> => handlers.get('roots:rename')!(null, payload) as Promise<any>;
const removeRoot = (payload: unknown): Promise<any> => handlers.get('roots:remove')!(null, payload) as Promise<any>;
const sessionEvents = (payload: unknown): Promise<any> => handlers.get('sessions:events')!(null, payload) as Promise<any>;
const sessionList = (): Promise<any> => handlers.get('sessions:list')!(null, undefined) as Promise<any>;

it('saves "Chats working at once" from Settings and refuses a value outside 0–10 (#1694)', async () => {
  const before = getConfig();
  try {
    await save({ ...before, multiAgent: { ...before.multiAgent, chatsAtOnce: 3 } }, before);
    expect(getConfig().multiAgent.chatsAtOnce).toBe(3);
    const reply = await save({ ...getConfig(), multiAgent: { ...getConfig().multiAgent, chatsAtOnce: 11 } }, getConfig()).catch((error: Error) => ({ error }));
    expect(getConfig().multiAgent.chatsAtOnce).toBe(3);
    expect(reply).toBeTruthy();
  } finally {
    await save({ ...getConfig(), multiAgent: { ...getConfig().multiAgent, chatsAtOnce: 0 } }, getConfig());
  }
});

it('keeps the reported interface language and the extension preferences through a Settings save', async () => {
  // Neither is part of the settings form. The save replaces the whole `ui` object, so both must be
  // carried through, or the extension would lose its language and its kept preferences.
  await handlers.get('ui:language')!(null, 'en');
  expect(getConfig().ui.language).toBe('en');
  expect(await handlers.get('ui:language')!(null, 'klingon')).toMatchObject({ ok: false });
  expect(getConfig().ui.language).toBe('en');
  await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, browserPreferences: { overwrite: false, durations: true } } });
  const base = getConfig();
  expect(await save({ ...base, ui: { ...base.ui, theme: base.ui.theme === 'light' ? 'dark' : 'light' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.language).toBe('en');
  expect(getConfig().ui.browserPreferences).toEqual({ overwrite: false, durations: true });
});

it.each(['playfulStatus', 'playfulContinue', 'followOutput', 'announceTurns', 'showMessageTimes'] as const)('saves the %s display switch from Settings', async key => {
  // Both are plain ui booleans saved by the general Settings save. The save schema dropped keys
  // it did not list, so a switch that was not listed reverted on the next state push.
  const base = getConfig();
  const wanted = !(base.ui[key] ?? (key === 'followOutput'));
  expect(await save({ ...base, ui: { ...base.ui, [key]: wanted } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui[key]).toBe(wanted);
  // A stale snapshot that never touched the switch keeps the saved value.
  expect(await save({ ...base, ui: { ...base.ui, theme: base.ui.theme === 'light' ? 'dark' : 'light' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui[key]).toBe(wanted);
});

// CodeRabbit on #1948: a form from before the switch existed sends it off without an edit; that is not
// turning it off.
it('keeps Show message times on through a stale save whose form sends the switch off without an edit', async () => {
  const base = getConfig();
  expect(await save({ ...base, ui: { ...base.ui, showMessageTimes: true } }, base)).toMatchObject({ ok: true });
  const now = getConfig();
  const { showMessageTimes: _, ...older } = now.ui;
  const stale = { ...now, ui: older };
  expect(await save({ ...stale, ui: { ...older, showMessageTimes: false, theme: now.ui.theme === 'light' ? 'dark' : 'light' } }, stale)).toMatchObject({ ok: true });
  expect(getConfig().ui.showMessageTimes).toBe(true);
});

it('saves the ask-before-mouse-and-keyboard choice (#1804), keeps it through a stale save, and refuses an unknown one', async () => {
  const base = getConfig();
  expect(await save({ ...base, ui: { ...base.ui, desktopAsk: 'always' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.desktopAsk).toBe('always');
  expect(await save({ ...base, ui: { ...base.ui, theme: base.ui.theme === 'light' ? 'dark' : 'light' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.desktopAsk).toBe('always');
  const now = getConfig();
  expect(await save({ ...now, ui: { ...now.ui, desktopAsk: 'sometimes' } }, now)).toMatchObject({ ok: false });
  expect(getConfig().ui.desktopAsk).toBe('always');
  // CodeRabbit: a stale snapshot from before the choice existed (none saved) and the form's default
  // (off) are the same choice, not an edit: the live Always ask stays.
  const { desktopAsk: _, ...older } = now.ui;
  const stale = { ...now, ui: older };
  expect(await save({ ...stale, ui: { ...older, desktopAsk: 'off' } }, stale)).toMatchObject({ ok: true });
  expect(getConfig().ui.desktopAsk).toBe('always');
});

it('saves desktop control for calls without a known chat, off by default, and keeps it through a stale save (2026-10-30)', async () => {
  const base = getConfig();
  expect(base.ui.desktopUnattributed).toBeUndefined();
  expect(await save({ ...base, ui: { ...base.ui, desktopUnattributed: true } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.desktopUnattributed).toBe(true);
  // A stale form without the field, or with the form's default (off), is not an edit: it stays on.
  const now = getConfig();
  const { desktopUnattributed: _, ...older } = now.ui;
  const stale = { ...now, ui: older };
  expect(await save({ ...stale, ui: { ...older, desktopUnattributed: false, theme: now.ui.theme === 'light' ? 'dark' : 'light' } }, stale)).toMatchObject({ ok: true });
  expect(getConfig().ui.desktopUnattributed).toBe(true);
  const latest = getConfig();
  expect(await save({ ...latest, ui: { ...latest.ui, desktopUnattributed: false } }, latest)).toMatchObject({ ok: true });
  expect(getConfig().ui.desktopUnattributed).toBe(false);
});

it('remembers that the first-run tour was taken or declined, through any later settings save (#1833)', async () => {
  expect(getConfig().ui.tourDone).toBeUndefined();
  await handlers.get('ui:tourDone')!(null, undefined);
  expect(getConfig().ui.tourDone).toBe(true);
  // The Settings form does not own it; a save that changes something else keeps it.
  const base = getConfig();
  expect(await save({ ...base, ui: { ...base.ui, tourDone: false, theme: base.ui.theme === 'light' ? 'dark' : 'light' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.tourDone).toBe(true);
});

it('saves Play sounds through Settings, off by default, and keeps it across a stale unrelated save (#1802)', async () => {
  const base = getConfig();
  expect(base.ui.sounds).toBe(false);
  expect(await save({ ...base, ui: { ...base.ui, sounds: true } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.sounds).toBe(true);
  expect(await save({ ...base, ui: { ...base.ui, theme: base.ui.theme === 'light' ? 'dark' : 'light' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.sounds).toBe(true);
  expect(await save({ ...getConfig(), ui: { ...getConfig().ui, sounds: false } }, getConfig())).toMatchObject({ ok: true });
  expect(getConfig().ui.sounds).toBe(false);
});

it('saves Auto-select Skills through Settings and preserves it across a stale unrelated save', async () => {
  const base = getConfig();
  const wanted = !(base.ui.autoSelectSkills ?? false);
  expect(await save({ ...base, ui: { ...base.ui, autoSelectSkills: wanted } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.autoSelectSkills).toBe(wanted);
  expect(await save({ ...base, ui: { ...base.ui, theme: base.ui.theme === 'light' ? 'dark' : 'light' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.autoSelectSkills).toBe(wanted);
});

it('saves the Code checkpoints switch through Settings, preserves it across a stale unrelated save and keeps it when omitted', async () => {
  const base = getConfig();
  expect(base.projects.codeCheckpoints).toBe(false);
  expect(await save({ ...base, projects: { codeCheckpoints: true } }, base)).toMatchObject({ ok: true });
  expect(getConfig().projects.codeCheckpoints).toBe(true);
  expect(await save({ ...base, ui: { ...base.ui, theme: base.ui.theme === 'light' ? 'dark' : 'light' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().projects.codeCheckpoints).toBe(true);
  const { projects: _omitted, ...withoutProjects } = getConfig();
  expect(await save(withoutProjects as never, withoutProjects as never)).toMatchObject({ ok: true });
  expect(getConfig().projects.codeCheckpoints).toBe(true);
  const live = getConfig();
  expect(await save({ ...live, projects: { codeCheckpoints: false } }, live)).toMatchObject({ ok: true });
  expect(getConfig().projects.codeCheckpoints).toBe(false);
});

it('saves the Continue prompt from Settings, keeps it through a stale save, and clears it when emptied', async () => {
  const base = getConfig();
  expect(await save({ ...base, ui: { ...base.ui, customContinue: '  Keep going, and run the tests at the end.  ' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.customContinue).toBe('Keep going, and run the tests at the end.');
  expect(await save({ ...base, ui: { ...base.ui, theme: base.ui.theme === 'light' ? 'dark' : 'light' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.customContinue).toBe('Keep going, and run the tests at the end.');
  const saved = getConfig();
  expect(await save({ ...saved, ui: { ...saved.ui, customContinue: 'x'.repeat(501) } }, saved)).toMatchObject({ ok: false });
  expect(await save({ ...saved, ui: { ...saved.ui, customContinue: '   ' } }, saved)).toMatchObject({ ok: true });
  expect(getConfig().ui.customContinue).toBeUndefined();
});

it('saves Personality and Writing style from Settings: own text, emptied, and back to default (#1856)', async () => {
  const base = getConfig();
  expect(await save({ ...base, ui: { ...base.ui, chatPersonality: '  Be brief.  ', chatWritingStyle: '' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui).toMatchObject({ chatPersonality: 'Be brief.', chatWritingStyle: '' });
  expect(await save({ ...base, ui: { ...base.ui, theme: base.ui.theme === 'light' ? 'dark' : 'light' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui).toMatchObject({ chatPersonality: 'Be brief.', chatWritingStyle: '' });
  const saved = getConfig();
  expect(await save({ ...saved, ui: { ...saved.ui, chatPersonality: 'x'.repeat(8001) } }, saved)).toMatchObject({ ok: false });
  expect(await save({ ...saved, ui: { ...saved.ui, chatPersonality: undefined, chatWritingStyle: undefined } }, saved)).toMatchObject({ ok: true });
  expect(getConfig().ui.chatPersonality).toBeUndefined();
  expect(getConfig().ui.chatWritingStyle).toBeUndefined();
});

it('saves the send check address from Settings, keeps it through a stale save, and clears it when emptied (#1794)', async () => {
  const base = getConfig();
  expect(await save({ ...base, ui: { ...base.ui, sendCheckUrl: ' http://127.0.0.1:8091/check ' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.sendCheckUrl).toBe('http://127.0.0.1:8091/check');
  expect(await save({ ...base, ui: { ...base.ui, theme: base.ui.theme === 'light' ? 'dark' : 'light' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.sendCheckUrl).toBe('http://127.0.0.1:8091/check');
  const saved = getConfig();
  expect(await save({ ...saved, ui: { ...saved.ui, sendCheckUrl: 'x'.repeat(301) } }, saved)).toMatchObject({ ok: false });
  expect(await save({ ...saved, ui: { ...saved.ui, sendCheckUrl: undefined } }, saved)).toMatchObject({ ok: true });
  expect(getConfig().ui.sendCheckUrl).toBeUndefined();
});

it('names a chat with one clean line, and clears the name for an empty one (#1107)', async () => {
  expect(cleanSessionName('  Release\nprep\t\u0000now  ')).toBe('Release prep now');
  expect(cleanSessionName('x'.repeat(300))).toHaveLength(120);
  expect(cleanSessionName(' \u2028 ')).toBeNull();
  expect(cleanSessionName(null)).toBeNull();
  const session = await createSession({ conversationId: 'ipc-rename-chat', title: 'From ChatGPT' });
  const rename = (title: unknown) => handlers.get('sessions:rename')!(null, { id: session.id, title }) as Promise<unknown>;
  await rename('  My   name ');
  expect(await getSession(session.id)).toMatchObject({ title: 'My name', titleSource: 'manual' });
  await rename('');
  expect((await getSession(session.id))?.title).toBe('From ChatGPT');
  expect(await rename(42)).toMatchObject({ ok: false });
  expect(await handlers.get('sessions:rename')!(null, { id: 'missing-session-0001', title: 'x' })).toMatchObject({ ok: false, error: expect.stringContaining('Session not found') });
});

it('saves, reads, pauses and removes a chat\'s schedule, and refuses one that cannot run (#1826)', async () => {
  const session = await createSession({ conversationId: 'ipc-schedule-chat', title: 'Scheduled' });
  const call = (name: string, payload: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
  expect(await call('schedules:get', { sessionId: session.id })).toEqual({ ok: true, data: null });
  const saved = await call('schedules:save', { sessionId: session.id, text: '  Check the issues  ', repeat: { kind: 'weekdays', at: '09:00' }, until: null });
  expect(saved).toMatchObject({ ok: true, data: { sessionId: session.id, text: 'Check the issues', repeat: { kind: 'weekdays', at: '09:00' }, paused: false } });
  expect(await call('schedules:get', { sessionId: session.id })).toMatchObject({ ok: true, data: { id: saved.data.id } });
  expect(await call('schedules:pause', { sessionId: session.id, paused: true })).toMatchObject({ ok: true, data: { paused: true } });
  // Catching up missed runs is chosen in the dialog; left out, it is off.
  expect(await call('schedules:save', { sessionId: session.id, text: 'Daily', repeat: { kind: 'daily', at: '09:00' }, until: null, catchUp: true })).toMatchObject({ ok: true, data: { catchUp: true } });
  expect(await call('schedules:save', { sessionId: session.id, text: 'x', repeat: { kind: 'hours', every: 0 }, until: null })).toMatchObject({ ok: false });
  expect(await call('schedules:save', { sessionId: session.id, text: 'x', repeat: { kind: 'daily', at: '25:00' }, until: null })).toMatchObject({ ok: false });
  expect(await call('schedules:save', { sessionId: 'missing-session-0001', text: 'x', repeat: { kind: 'daily', at: '09:00' }, until: null }))
    .toEqual({ ok: false, error: 'This chat no longer exists.' });
  expect(await call('schedules:delete', { sessionId: session.id })).toEqual({ ok: true, data: true });
  expect(await call('schedules:get', { sessionId: session.id })).toEqual({ ok: true, data: null });
});

// CodeRabbit on #2063: a failing schedule handler returned a generic message and left nothing in the log.
it('logs which schedule operation failed and a safe reason, never the message or a path', async () => {
  const logger = await import('../src/main/logger.js');
  const warn = vi.spyOn(logger, 'logWarn');
  try {
    const call = (name: string, payload: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
    // An unexpected (non-listed) failure: the renderer gets the generic text, the log gets the channel and a code.
    const failure = Object.assign(new Error('EACCES: permission denied, open /Users/someone/secret/schedules.json'), { code: 'EACCES' });
    const sessions = await import('../src/main/session/store.js');
    const spy = vi.spyOn(sessions, 'getSessionOrNullIfMissing').mockRejectedValueOnce(failure);
    const reply = await call('schedules:save', { sessionId: 'any-session-0001', text: 'x', repeat: { kind: 'daily', at: '09:00' }, until: null });
    spy.mockRestore();
    expect(reply).toEqual({ ok: false, error: 'The schedule operation failed. Check the local app logs for details.' });
    const lines = warn.mock.calls.map(args => String(args[0]));
    expect(lines.some(line => line.startsWith('schedules:save failed') && line.includes('EACCES'))).toBe(true);
    expect(lines.join('\n')).not.toContain('/Users/someone');
    expect(lines.join('\n')).not.toContain('permission denied');
  } finally { warn.mockRestore(); }
});

it('logs the two storage-read failures the renderer is shown verbatim, and stays silent on refusals the person can fix', async () => {
  const logger = await import('../src/main/logger.js');
  const warn = vi.spyOn(logger, 'logWarn');
  try {
    const call = (name: string, payload: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
    const sessions = await import('../src/main/session/store.js');
    const payload = { sessionId: 'any-session-0001', text: 'x', repeat: { kind: 'daily', at: '09:00' }, until: null };
    for (const message of ['The session exists but its metadata could not be read.', 'Could not read scheduled-runs state']) {
      warn.mockClear();
      const spy = vi.spyOn(sessions, 'getSessionOrNullIfMissing').mockRejectedValueOnce(new Error(message));
      const reply = await call('schedules:save', payload);
      spy.mockRestore();
      // The person still sees the fixed text; the log now says which operation hit it.
      expect(reply).toEqual({ ok: false, error: message });
      const lines = warn.mock.calls.map(args => String(args[0]));
      expect(lines).toContain(`schedules:save failed (${message})`);
    }
    // A refusal the person can fix is not a failure: no log line.
    warn.mockClear();
    const refused = vi.spyOn(sessions, 'getSessionOrNullIfMissing').mockRejectedValueOnce(new Error('This chat no longer exists.'));
    expect(await call('schedules:save', payload)).toEqual({ ok: false, error: 'This chat no longer exists.' });
    refused.mockRestore();
    expect(warn.mock.calls.map(args => String(args[0])).filter(line => line.startsWith('schedules:'))).toEqual([]);
  } finally { warn.mockRestore(); }
});

it('lists schedules with chat titles and Run now uses the ordinary outbox without changing recurrence', async () => {
  const input = await import('../src/main/session/input.js');
  const original = await input.listInputs();
  await writeDurableNow('session-input', []); input.resetInputForTests();
  const session = await createSession({ conversationId: 'ipc-schedule-list-chat', title: 'Nightly review' });
  const call = (name: string, payload?: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
  try {
    const saved = await call('schedules:save', { sessionId: session.id, text: 'Review queue', repeat: { kind: 'hours', every: 6 }, until: null });
    const listed = await call('schedules:list');
    expect(listed).toMatchObject({ ok: true });
    expect(listed.data).toContainEqual(expect.objectContaining({
      id: saved.data.id,
      sessionId: session.id,
      sessionTitle: 'Nightly review',
      text: 'Review queue',
      nextRunAt: expect.any(Number)
    }));

    const before = await call('schedules:get', { sessionId: session.id });
    expect(await call('schedules:runNow', { sessionId: session.id })).toEqual({ ok: true, data: true });
    const rows = (await input.listInputs()).filter(row => row.sessionId === session.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      text: 'Review queue',
      mode: 'auto',
      conversationId: 'ipc-schedule-list-chat',
      scheduled: { scheduleId: saved.data.id, late: false }
    });
    const after = await call('schedules:get', { sessionId: session.id });
    expect(after.data).toMatchObject({ lastDueAt: before.data.lastDueAt, createdAt: before.data.createdAt });
    expect(after.data.lastInputId).toBe(rows[0]!.id);
  } finally {
    await call('schedules:delete', { sessionId: session.id });
    await writeDurableNow('session-input', original); input.resetInputForTests();
  }
});

it('refuses to schedule an unbound local chat instead of silently losing every due occurrence', async () => {
  const session = await createSession({ title: 'No ChatGPT conversation yet', conversationId: null });
  const call = (name: string, payload?: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
  expect(await call('schedules:save', {
    sessionId: session.id, text: 'Do not silently skip',
    repeat: { kind: 'daily', at: '09:00' }, until: null
  })).toEqual({ ok: false, error: 'This chat is not connected to a ChatGPT conversation yet.' });
  expect(await call('schedules:get', { sessionId: session.id })).toEqual({ ok: true, data: null });
  expect(await call('schedules:runNow', { sessionId: session.id }))
    .toEqual({ ok: false, error: 'This chat is not connected to a ChatGPT conversation yet.' });
});

it('does not expose a local filesystem path to the Scheduled page when Run now persistence fails', async () => {
  const input = await import('../src/main/session/input.js');
  const original = await input.listInputs();
  await writeDurableNow('session-input', []); input.resetInputForTests();
  const session = await createSession({ conversationId: 'ipc-schedule-private-path', title: 'Private path check' });
  const call = (name: string, payload?: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
  try {
    await call('schedules:save', { sessionId: session.id, text: 'Check the queue', repeat: { kind: 'hours', every: 1 }, until: null });
    const privatePath = path.join(dir, 'state', 'scheduled-runs.json');
    const failure = Object.assign(new Error(`rename '${privatePath}.tmp' -> '${privatePath}'`), { code: 'EIO' });
    // Only the schedule store's own write fails: any other rename in the process must not take the failure.
    const rename = failNextFsCall(fs, 'rename', args => String(args[1]) === privatePath, failure);
    // An unrelated rename right after the spy is installed: the old `mockRejectedValueOnce` gave it the failure.
    const from = path.join(dir, 'unrelated-from.tmp'), to = path.join(dir, 'unrelated-to.tmp');
    await fs.writeFile(from, 'unrelated');
    await fs.rename(from, to);
    await fs.rm(to, { force: true });
    const result = await call('schedules:runNow', { sessionId: session.id });
    rename.mockRestore();

    expect(result).toEqual({ ok: false, error: 'The schedule operation failed. Check the local app logs for details.' });
    expect(JSON.stringify(result)).not.toContain(dir);
    expect((await input.listInputs()).filter(row => row.sessionId === session.id)).toHaveLength(0);
    expect(await call('schedules:get', { sessionId: session.id })).toMatchObject({ ok: true, data: { text: 'Check the queue' } });
  } finally {
    await call('schedules:delete', { sessionId: session.id });
    await writeDurableNow('session-input', original); input.resetInputForTests();
  }
});

it('keeps the translated scheduled-state read error at the IPC boundary without exposing its path', async () => {
  const call = (name: string, payload?: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
  const privatePath = path.join(dir, 'state', 'scheduled-runs.json');
  const failure = Object.assign(new Error(`read '${privatePath}'`), { code: 'EIO' });
  const read = failNextFsCall(fs, 'readFile', args => String(args[0]) === privatePath, failure);
  // An unrelated read right after the spy is installed: the old `mockRejectedValueOnce` gave it the failure.
  const unrelated = path.join(dir, 'unrelated-read.tmp');
  await fs.writeFile(unrelated, 'unrelated');
  expect(await fs.readFile(unrelated, 'utf8')).toBe('unrelated');
  await fs.rm(unrelated, { force: true });
  const result = await call('schedules:get', { sessionId: 'scheduled-read-error' });
  read.mockRestore();

  expect(result).toEqual({ ok: false, error: 'Could not read scheduled-runs state' });
  expect(JSON.stringify(result)).not.toContain(dir);
});

it('reports a newer schedule store as incompatible instead of claiming there are no schedules', async () => {
  const call = (name: string, payload?: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
  const original = await readDurable('scheduled-runs');
  const future = { version: 2, schedules: [{ id: 'a future schedule' }] };
  try {
    await writeDurableNow('scheduled-runs', future);
    const result = await call('schedules:list');
    expect(result).toEqual({
      ok: false,
      error: 'These schedules were saved by a newer version of Chat On Steroids. Update the app to change them.'
    });
    expect(await call('schedules:get', { sessionId: 'future-session-id' })).toEqual(result);
    expect(await readDurable('scheduled-runs')).toEqual(future);
  } finally {
    await writeDurableNow('scheduled-runs', original);
  }
});

it.each([
  ['malformed JSON', '{"version":1,"schedules":'],
  ['invalid schedule envelope', '{"version":1,"schedules":"not-an-array"}'],
  ['invalid individual schedule', '{"version":1,"schedules":[{}]}']
])('refuses to replace %s when listing and saving schedules', async (_kind, damaged) => {
  const call = (name: string, payload?: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
  const session = await createSession({ conversationId: 'ipc-corrupt-schedule-store', title: 'Keep schedules safe' });
  const original = await readDurable('scheduled-runs');
  const file = path.join(dir, 'state', 'scheduled-runs.json');
  try {
    await fs.writeFile(file, damaged);
    const listing = await call('schedules:list');
    expect(listing).toEqual({ ok: false, error: 'Could not read scheduled-runs state' });
    const saving = await call('schedules:save', {
      sessionId: session.id, text: 'Never replace unreadable schedules',
      repeat: { kind: 'daily', at: '09:00' }, until: null
    });
    expect(saving).toEqual({ ok: false, error: 'Could not read scheduled-runs state' });
    expect(await fs.readFile(file, 'utf8')).toBe(damaged);
  } finally {
    await writeDurableNow('scheduled-runs', original);
  }
});

it('keeps the translated manual-intent mismatch error at the IPC boundary', async () => {
  const input = await import('../src/main/session/input.js');
  const original = await input.listInputs();
  await writeDurableNow('session-input', []); input.resetInputForTests();
  const session = await createSession({ conversationId: 'ipc-schedule-intent-mismatch', title: 'Intent mismatch' });
  const call = (name: string, payload?: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
  try {
    const saved = await call('schedules:save', { sessionId: session.id, text: 'Check the queue', repeat: { kind: 'hours', every: 1 }, until: null });
    const intentId = '99999999-9999-4999-8999-999999999999';
    const otherScheduleId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const dueAt = Date.now();
    await input.enqueueInput({ id: intentId, sessionId: session.id, text: 'Other scheduled message', mode: 'auto',
      dueAt, model: null, reasoningEffort: null,
      scheduled: { scheduleId: otherScheduleId, dueAt, late: false } });
    await writeDurableNow('scheduled-runs', { version: 1, schedules: [{ ...saved.data,
      manualRunIntent: { id: intentId, dueAt, text: saved.data.text } }] });

    const result = await call('schedules:runNow', { sessionId: session.id });
    expect(result).toEqual({ ok: false, error: 'The saved manual run id belongs to a different scheduled message.' });
    expect((await input.listInputs()).filter(row => row.sessionId === session.id)).toHaveLength(1);
  } finally {
    await call('schedules:delete', { sessionId: session.id });
    await writeDurableNow('session-input', original); input.resetInputForTests();
  }
});

it('keeps a schedule when its chat directory exists but its metadata cannot be read', async () => {
  const session = await createSession({ conversationId: 'ipc-schedule-damaged-meta', title: 'Damaged metadata' });
  const call = (name: string, payload?: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
  await call('schedules:save', { sessionId: session.id, text: 'Preserve this schedule', repeat: { kind: 'daily', at: '09:00' }, until: null });
  const folder = path.join(dir, 'sessions', session.id);
  await fs.writeFile(path.join(folder, 'meta.json'), '{"id":"damaged');
  await fs.rm(path.join(folder, 'meta.backup.json'), { force: true });
  resetSessionStoreForTests();

  try {
    const listed = await call('schedules:list');
    expect(listed).toMatchObject({ ok: true, data: [] });
    expect(await call('schedules:runNow', { sessionId: session.id })).toMatchObject({
      ok: false, error: 'The session exists but its metadata could not be read.'
    });
    expect(await call('schedules:get', { sessionId: session.id })).toMatchObject({
      ok: true, data: { sessionId: session.id, text: 'Preserve this schedule' }
    });
  } finally {
    await call('schedules:delete', { sessionId: session.id });
    await fs.rm(folder, { recursive: true, force: true });
    resetSessionStoreForTests();
  }
});

it('answers a turn\'s changed files and refuses a malformed request (#1827)', async () => {
  const session = await createSession({ conversationId: 'ipc-turn-changes', title: 'Changes' });
  const call = (name: string, payload: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
  expect(await call('sessions:turnChanges', { sessionId: session.id, turnId: 'no-edits', from: 0 })).toEqual({ ok: true, data: { changes: [], total: 0 } });
  expect(await call('sessions:turnFileDiff', { sessionId: session.id, turnId: 'no-edits', from: 0, path: 'a.ts' })).toEqual({ ok: true, data: null });
  expect(await call('sessions:turnChanges', { sessionId: '../escape', turnId: 'x', from: 0 })).toMatchObject({ ok: false });
  expect(await call('sessions:turnChanges', { sessionId: session.id, turnId: 'x', from: -1 })).toMatchObject({ ok: false });
});

it('reads a turn\'s edits once for its card and its files, again after the chat changes, and logs a refused request (CodeRabbit)', async () => {
  const session = await createSession({ conversationId: 'ipc-turn-changes-reuse', title: 'Changes' });
  const call = (name: string, payload: unknown) => handlers.get(name)!(null, payload) as Promise<any>;
  const store = await import('../src/main/session/store.js');
  const logger = await import('../src/main/logger.js');
  const reads = vi.spyOn(store, 'readEvents');
  const warn = vi.spyOn(logger, 'logWarn');
  try {
    const request = { sessionId: session.id, turnId: 'reused', from: 0 };
    await call('sessions:turnChanges', request);
    await call('sessions:turnFileDiff', { ...request, path: 'a.ts' });
    await call('sessions:turnFileDiff', { ...request, path: 'b.ts' });
    expect(reads.mock.calls.filter(([id]) => id === session.id)).toHaveLength(1);
    const { notifyChanged } = await import('../src/main/session/recorder.js');
    notifyChanged(session.id);
    // Change notices are batched for 400 ms.
    await new Promise(resolve => setTimeout(resolve, 600));
    await call('sessions:turnChanges', request);
    expect(reads.mock.calls.filter(([id]) => id === session.id)).toHaveLength(2);
    expect(await call('sessions:turnChanges', { sessionId: session.id, turnId: 'x', from: -1 })).toMatchObject({ ok: false });
    expect(warn).toHaveBeenCalledWith('ipc: sessions:turnChanges refused: invalid_payload');
    expect(await call('sessions:turnFileDiff', { sessionId: session.id, turnId: 'x', from: 0 })).toMatchObject({ ok: false });
    expect(warn).toHaveBeenCalledWith('ipc: sessions:turnFileDiff refused: invalid_payload');
  } finally { reads.mockRestore(); warn.mockRestore(); }
});

it('enabling strict chat allowlisting keeps existing chats untrusted', async () => {
  const { isChatTrusted, resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
  resetTrustedChatsForTests();
  const conversationId = 'strict-existing-chat-stays-untrusted';
  await createSession({ title: 'Existing chat before strict mode', conversationId });
  const base = getConfig();
  try {
    expect(await save({ ...base, multiAgent: { ...base.multiAgent, strictChatAllowlist: true } }, base)).toMatchObject({ ok: true });
    expect(getConfig().multiAgent.strictChatAllowlist).toBe(true);
    expect(isChatTrusted(conversationId)).toBe(false);
  } finally {
    resetTrustedChatsForTests();
  }
});

it('trusts a strict CoS opening through the configured session-policy fence only after exact bind', async () => {
  const outbox = await import('../src/main/session/input.js');
  const { isChatTrusted, resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
  resetTrustedChatsForTests();
  const original = await outbox.listInputs();
  await writeDurableNow('session-input', []); outbox.resetInputForTests();
  const base = getConfig();
  const id = 'f0f00015-1111-4111-8111-111111111111';
  const conversationId = 'f0f00016-1111-4111-8111-111111111111';
  try {
    expect(await save({ ...base, multiAgent: { ...base.multiAgent, strictChatAllowlist: true } }, base)).toMatchObject({ ok: true });
    const row = await outbox.enqueueInput({ id, sessionId: null, text: 'Strict composer opening', mode: 'auto',
      dueAt: Date.now(), model: null, reasoningEffort: null });
    expect(await outbox.claimBrowserInput(row.id, 'strict-ipc-opening', null, true)).not.toBeNull();
    expect(await outbox.authorizeBrowserInput(row.id, 'strict-ipc-opening', null)).toBe(true);
    expect(isChatTrusted(conversationId)).toBe(false);
    expect(await outbox.bindBrowserInputProject(row.id, 'strict-ipc-opening', conversationId)).toBe(true);
    expect(isChatTrusted(conversationId)).toBe(true);
  } finally {
    await writeDurableNow('session-input', original); outbox.resetInputForTests();
    resetTrustedChatsForTests();
  }
});

it('saves port choices, merges stale snapshots and serializes concurrent port edits', async () => {
  const ports = await import('../src/main/bridge-ports.js');
  const bridge = await import('../src/main/bridge.js');
  const selection = vi.spyOn(ports, 'bridgePortSelection').mockReturnValue({ candidates: [0], overridden: false });
  try {
    const base = getConfig();
    const results = await Promise.all([8767, 8768].map(browserBridgePort => save({ ...base, ui: { ...base.ui, browserBridgePort } }, base)));
    expect(results.every(result => result.ok)).toBe(true);
    const active = bridge.bridgePort();
    expect(await save({ ...base, ui: { ...base.ui, theme: 'light' } }, base)).toMatchObject({ ok: true });
    expect(getConfig().ui).toMatchObject({ browserBridgePort: 8768, theme: 'light' });
    expect(bridge.bridgePort()).toBe(active);
  } finally { selection.mockRestore(); }
});

it('rejects occupied port edits through Settings IPC and preserves the old bridge and disk', async () => {
  const http = await import('node:http');
  const ports = await import('../src/main/bridge-ports.js');
  const bridge = await import('../src/main/bridge.js');
  await startBridge(); const old = bridge.bridgePort();
  const blocker = http.createServer();
  await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve));
  const selection = vi.spyOn(ports, 'bridgePortSelection').mockReturnValue({ candidates: [(blocker.address() as { port: number }).port], overridden: false });
  try {
    const base = getConfig(); const disk = await fs.readFile(path.join(dir, 'config.json'), 'utf8');
    expect(await save({ ...base, ui: { ...base.ui, browserBridgePort: 8767 } }, base)).toMatchObject({ ok: false });
    expect(getConfig()).toBe(base); expect(bridge.bridgePort()).toBe(old);
    expect(await fs.readFile(path.join(dir, 'config.json'), 'utf8')).toBe(disk);
  } finally { selection.mockRestore(); await new Promise<void>(resolve => blocker.close(() => resolve())); }
});

it('enforces the environment override for explicit edits while accepting unrelated saves', async () => {
  const base = getConfig();
  // vitest.config.ts supplies the real CLF_BRIDGE_PORTS=0 override.
  const result = await save({ ...base, ui: { ...base.ui, browserBridgePort: 8767 } }, base);
  expect(result).toMatchObject({ ok: false, error: expect.stringContaining('CLF_BRIDGE_PORTS') });
  expect(getConfig().ui.browserBridgePort).toBe('auto');
  const unrelated = await save({ ...base, ui: { ...base.ui, theme: 'light' } }, base);
  expect(unrelated).toMatchObject({ ok: true, data: { bridge: { portOverridden: true } } });
});

it('persists arbitrary colors through Settings IPC and preserves concurrent per-field edits', async () => {
  const { defaultAppearance } = await import('../src/shared/appearance.js');
  const base = getConfig();
  const appearance = defaultAppearance(); appearance.dark.sidebar = '#fa89c2'; appearance.font = 'serif';
  expect(await save({ ...base, ui: { ...base.ui, appearance } }, base)).toMatchObject({ ok: true });
  const nextAppearance = defaultAppearance(); nextAppearance.dark.accent = '#4a6be2';
  expect(await save({ ...base, ui: { ...base.ui, appearance: nextAppearance } }, base)).toMatchObject({ ok: true });
  expect(getConfig().ui.appearance).toMatchObject({ font: 'serif', dark: { sidebar: '#fa89c2', accent: '#4a6be2' } });
  const current = getConfig();
  expect(await save({ ...current, ui: { ...current.ui, appearance: { ...current.ui.appearance, fontSize: 100 } } }, current)).toMatchObject({ ok: false });
  expect(getConfig().ui.appearance).toEqual(current.ui.appearance);
});

it('switches setup IDs and encrypted key ownership without changing shared settings', async () => {
  const { getSecret } = await import('../src/main/secrets.js');
  const original = getConfig();
  const tunnelA = 'tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  await saveConfig({ ...original, tunnel: { ...original.tunnel, tunnelId: tunnelA } });
  const secret = (value: string, profileId?: string) => handlers.get('secret:set')!(null, { value, profileId }) as Promise<any>;
  const profile = (payload: unknown) => handlers.get('setup:profile')!(null, payload) as Promise<any>;
  expect(await secret('fixture-setup-a')).toMatchObject({ ok: true });
  const added = await profile({ action: 'add', name: 'Second account' });
  expect(added).toMatchObject({ ok: true, data: { hasApiKey: false } });
  const second = getConfig().tunnel.profileId!;
  expect(getConfig().tunnel.tunnelId).toBe('');
  const shared = getConfig();
  expect(shared.roots).toEqual(original.roots); expect(shared.multiAgent).toEqual(original.multiAgent);
  expect(await secret('fixture-setup-b', second)).toMatchObject({ ok: true });
  const baseB = getConfig();
  expect(await save({ ...baseB, tunnel: { ...baseB.tunnel, tunnelId: 'tunnel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } })).toMatchObject({ ok: true });
  expect(await profile({ action: 'select', id: 'default' })).toMatchObject({ ok: true, data: { hasApiKey: true } });
  expect(getConfig().tunnel.tunnelId).toBe(tunnelA);
  expect(await getSecret('openaiApiKey')).toBe('fixture-setup-a');
  expect(await getSecret(`setup:${second}`)).toBe('fixture-setup-b');
  // A late write still names B even when A is now selected.
  await secret('fixture-setup-b-edited', second);
  expect(await getSecret('openaiApiKey')).toBe('fixture-setup-a');
  const stored = await fs.readFile(path.join(dir, 'config.json'), 'utf8');
  expect(stored).not.toContain('fixture-setup-');
  expect((await profile({ action: 'select', id: second })).data.hasApiKey).toBe(true);
  expect(getConfig().tunnel.tunnelId).toBe('tunnel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  expect(getConfig().setupProfiles).toHaveLength(1);
});

it('removes active and inactive profiles with their exact keys, preserving the final profile', async () => {
  const { getSecret } = await import('../src/main/secrets.js');
  const profile = (payload: unknown) => handlers.get('setup:profile')!(null, payload) as Promise<any>;
  const secret = (value: string, profileId?: string) => handlers.get('secret:set')!(null, { value, profileId }) as Promise<any>;
  await secret('fixture-default-key');
  await profile({ action: 'add', name: 'Second' });
  const second = getConfig().tunnel.profileId!;
  await secret('fixture-second-key', second);
  await profile({ action: 'add', name: 'Third' });
  const third = getConfig().tunnel.profileId!;
  await secret('fixture-third-key', third);
  expect(await profile({ action: 'remove', id: second })).toMatchObject({ ok: true });
  expect(getConfig().tunnel.profileId).toBe(third);
  expect(await getSecret(`setup:${second}`)).toBeNull();
  expect(await getSecret(`setup:${third}`)).toBe('fixture-third-key');
  expect(await profile({ action: 'remove', id: third })).toMatchObject({ ok: true, data: { hasApiKey: true } });
  expect(getConfig().tunnel.profileId).toBe('default');
  expect(await getSecret(`setup:${third}`)).toBeNull();
  expect(await secret('late-key', third)).toMatchObject({ ok: false });
  expect(await profile({ action: 'select', id: third })).toMatchObject({ ok: false });
  expect(await profile({ action: 'remove', id: 'default' })).toMatchObject({ ok: false });
  expect(await getSecret('openaiApiKey')).toBe('fixture-default-key');
});

it('rejects stale profile tunnel edits after A to B to A while accepting unrelated settings', async () => {
  const base = getConfig();
  await handlers.get('setup:profile')!(null, { action: 'add', name: 'Other' });
  await handlers.get('setup:profile')!(null, { action: 'select', id: 'default' });
  expect(await save({ ...base, tunnel: { ...base.tunnel, tunnelId: 'tunnel_cccccccccccccccccccccccccccccccc' } }, base)).toMatchObject({ ok: false });
  expect(await save({ ...base, ui: { ...base.ui, theme: 'light' } }, base)).toMatchObject({ ok: true });
  expect(getConfig().tunnel.profileEpoch).toBe(2);
  expect(getConfig().setupProfiles).toHaveLength(1);
});

it.each([true, false])('forwards canonical input commitment even when a legacy writer proposes recording=%s', async recording => {
  const input = await import('../src/main/session/input.js');
  const store = await import('../src/main/session/store.js');
  const previous = await readDurable('session-input');
  const session = await createSession({ title: 'Input commitment fixture', conversationId: 'input-commitment-fixture' });
  const id = '30000000-0000-4000-8000-000000000001';
  try {
    await saveConfig({ ...getConfig(), sessions: { ...getConfig().sessions, record: recording } });
    await writeDurableNow('session-input', [{ id, sessionId: session.id, text: 'Delivered fixture', mode: 'auto', model: null,
      reasoningEffort: null, dueAt: 100, createdAt: 100, state: 'sent', owner: null, conversationId: 'input-commitment-fixture',
      messageId: `input:${id}`, offeredAt: 200, deliveredAt: 300, historyRecorded: false,
      toolImages: [{ name: 'invalid.webp', dataUrl: 'data:image/webp;base64,YQ==' }] }]);
    input.resetInputForTests();
    const result = await handlers.get('sessions:outbox')!(null, undefined) as any;
    expect(result.ok).toBe(true);
    const row = result.data[0];
    expect(getConfig().sessions).toMatchObject({ record: true, retainDays: 0 });
    expect(row.historyAnchored).toBe(true);
    expect(row.historyRecorded).not.toBe(true);
    expect((await readDurable<any[]>('session-input'))![0].historyAnchored).toBe(true);
    const canonical = (await store.readEvents(session.id)).filter(event => event.kind === 'user_message');
    expect(canonical).toHaveLength(1);
    expect(canonical[0]).toMatchObject({ inputId: id, time: 200 });
  } finally {
    await writeDurableNow('session-input', previous ?? []);
    input.resetInputForTests();
  }
});

it('validates dropped file count and stages arbitrary native file types', async () => {
  const drop = (payload: unknown) => handlers.get('sessions:dropFiles')!(null, payload) as Promise<any>;
  expect(await drop({ files: [] })).toMatchObject({ ok: false });
  expect(await drop({ files: Array(21).fill('image.png') })).toMatchObject({ ok: false });
  expect(await drop({ files: [''] })).toMatchObject({ ok: false });
  expect(await drop({ files: [path.join(process.cwd(), 'package.json')] })).toMatchObject({ ok: true, data: [expect.objectContaining({ name: 'package.json', mimeType: 'application/json' })] });
});

it('publishes Goal draft progress through the session refresh channel without a new transcript event', async () => {
  const { startGoalDraft, resetGoalStateForTests } = await import('../src/main/goal.js');
  const session = await createSession({ title: 'Goal progress', conversationId: 'ipc-goal-progress' });
  currentWindow = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn(), isDestroyed: () => false, webContents: { send: vi.fn() } };
  try {
    startGoalDraft({ conversationId: session.conversationId!, sessionId: session.id, turnId: 'finished-turn', deferStart: true });
    expect(currentWindow.webContents.send).toHaveBeenCalledWith('session:changed');
  } finally {
    resetGoalStateForTests();
  }
});

it('publishes the exact transcript owners of one recorder burst and an explicit global invalidation', async () => {
  const { notifyChanged, recordNote } = await import('../src/main/session/recorder.js');
  const first = await createSession({ title: 'Changed A', conversationId: 'ipc-changed-a' });
  const second = await createSession({ title: 'Changed B', conversationId: 'ipc-changed-b' });
  const send = vi.fn();
  currentWindow = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn(), isDestroyed: () => false, webContents: { send } };
  const changes = () => send.mock.calls.filter(([channel]) => channel === 'session:changed').map(([, change]) => change as { sessionIds: string[] });
  // One burst names each owner once. Driven directly: three awaited disk writes can outlast the
  // 400 ms burst on a busy machine and legitimately publish twice.
  notifyChanged(first.id); notifyChanged(second.id); notifyChanged(first.id);
  await vi.waitFor(() => expect(changes()).toHaveLength(1), { timeout: 5_000 });
  expect(changes()[0]!.sessionIds).toEqual(expect.arrayContaining([first.id, second.id]));
  expect(new Set(changes()[0]!.sessionIds).size).toBe(changes()[0]!.sessionIds.length);
  send.mockClear();
  // Recorder writes publish their owners, each publish naming an owner at most once.
  await recordNote(first.id, 'first owner');
  await recordNote(second.id, 'second owner');
  await recordNote(first.id, 'first owner again');
  await vi.waitFor(() => expect(changes().flatMap(change => change.sessionIds)).toEqual(expect.arrayContaining([first.id, second.id])), { timeout: 5_000 });
  for (const change of changes()) expect(new Set(change.sessionIds).size).toBe(change.sessionIds.length);
  send.mockClear();
  expect(await handlers.get('sessions:clearImageStorage')!(null, { mode: 'all' })).toMatchObject({ ok: true });
  expect(send).toHaveBeenCalledWith('session:changed', { allTranscripts: true });
});

it('validates session-scoped storage inspection and old-chats / per-chat cleanup modes', async () => {
  const store = await import('../src/main/session/store.js');
  const first = await createSession({ title: 'Per-chat cleanup target' });
  const textAsset = await store.writeAsset(first.id, Buffer.from('x'.repeat(2048)), 'text/plain');
  await store.appendEvent(first.id, {
    time: Date.now(), source: 'mcp', kind: 'tool_call', call: {
      callId: '00000000-0000-4000-8000-000000000219', tool: 'exec_command', requestId: 'req-ipc-storage',
      conversationId: first.conversationId!, attribution: 'request_id', attributionMethod: 'request_id',
      args: { text: '{}', chars: 2, truncated: false },
      result: { text: `x\n…[2047 more characters stored in full as ${textAsset.id}]`, truncated: true, chars: 2048, assetId: textAsset.id },
      outcome: 'ok', durationMs: 1, summary: { kind: 'run', title: 'Ran npm test', tone: 'neutral' }
    }
  });
  const send = vi.fn();
  currentWindow = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn(), isDestroyed: () => false, webContents: { send } };

  const scoped = await handlers.get('sessions:imageStorage')!(null, { id: first.id }) as { ok: boolean; data?: { session?: { sessionId: string; textBytes: number; imageBytes: number } } };
  expect(scoped.ok).toBe(true);
  expect(scoped.data?.session).toMatchObject({ sessionId: first.id, textBytes: 2048, imageBytes: 0 });

  expect(await handlers.get('sessions:imageStorage')!(null, { id: '../bad' })).toMatchObject({ ok: false });
  expect(await handlers.get('sessions:clearImageStorage')!(null, { mode: 'session-texts' })).toMatchObject({ ok: false });
  expect(await handlers.get('sessions:clearImageStorage')!(null, { mode: 'session-texts', id: '../bad' })).toMatchObject({ ok: false });
  expect(await handlers.get('sessions:clearImageStorage')!(null, { mode: 'old-chats-gib', id: '../bad' })).toMatchObject({ ok: false });
  expect(await handlers.get('sessions:clearImageStorage')!(null, { mode: 'old-chats-gib' })).toMatchObject({ ok: true });
  send.mockClear();

  const cleared = await handlers.get('sessions:clearImageStorage')!(null, { mode: 'session-texts', id: first.id });
  expect(cleared).toMatchObject({ ok: true, data: { freedBytes: 2048 } });
  expect(send).toHaveBeenCalledWith('session:changed', { sessionIds: [first.id] });

  // When another chat's assets directory denies metadata after deletion, IPC still returns the completed cleanup and emits session:changed.
  send.mockClear();
  const broken = await createSession({ title: 'Broken peer dir' });
  const textAsset2 = await store.writeAsset(first.id, Buffer.from('y'.repeat(1024)), 'text/plain');
  await store.writeAsset(broken.id, Buffer.from('z'.repeat(512)), 'text/plain');
  await store.appendEvent(first.id, {
    time: Date.now(), source: 'mcp', kind: 'tool_call', call: {
      callId: '00000000-0000-4000-8000-000000000220', tool: 'exec_command', requestId: 'req-ipc-storage-2',
      conversationId: first.conversationId!, attribution: 'request_id', attributionMethod: 'request_id',
      args: { text: '{}', chars: 2, truncated: false },
      result: { text: `y\n…[1023 more characters stored in full as ${textAsset2.id}]`, truncated: true, chars: 1024, assetId: textAsset2.id },
      outcome: 'ok', durationMs: 1, summary: { kind: 'run', title: 'Ran npm test', tone: 'neutral' }
    }
  });
  const realOpendir = fs.opendir.bind(fs);
  const opendirSpy = vi.spyOn(fs, 'opendir').mockImplementation(async (target, ...rest) => {
    if (String(target).includes(broken.id)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return (realOpendir as (...args: unknown[]) => Promise<Awaited<ReturnType<typeof fs.opendir>>>)(target, ...rest);
  });
  try {
    const clearedDegraded = await handlers.get('sessions:clearImageStorage')!(null, { mode: 'session-texts', id: first.id });
    expect(clearedDegraded).toMatchObject({ ok: true, data: { freedBytes: 1024, removedFiles: 1, usedBytes: null } });
    expect(send).toHaveBeenCalledWith('session:changed', { sessionIds: [first.id] });
  } finally {
    opendirSpy.mockRestore();
  }
});

it('publishes the owning session when delivered input history is revised in place', async () => {
  const input = await import('../src/main/session/input.js');
  const store = await import('../src/main/session/store.js');
  const previous = await readDurable('session-input');
  const session = await createSession({ title: 'Input revision owner', conversationId: 'input-revision-owner' });
  const id = '30000000-0000-4000-8000-000000000002';
  const send = vi.fn();
  currentWindow = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn(), isDestroyed: () => false, webContents: { send } };
  const owners = () => send.mock.calls.filter(([channel, change]) => channel === 'session:changed' && change?.sessionIds?.includes(session.id));
  const row = { id, sessionId: session.id, text: 'Revised fixture', mode: 'auto', model: null, reasoningEffort: null, dueAt: 100,
    createdAt: 100, owner: 'request', conversationId: 'input-revision-owner', offeredAt: 200, historyRecorded: false };
  try {
    await writeDurableNow('session-input', [{ ...row, state: 'tool' }]);
    input.resetInputForTests();
    expect(await handlers.get('sessions:outbox')!(null, undefined)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(owners()).toHaveLength(1));
    send.mockClear();
    // Same canonical key, same anchor and count: only the delivery state changes in place.
    await writeDurableNow('session-input', [{ ...row, state: 'sent', owner: null, messageId: `input:${id}`, deliveredAt: 300 }]);
    input.resetInputForTests();
    expect(await handlers.get('sessions:outbox')!(null, undefined)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(owners()).toHaveLength(1));
    const users = (await store.readEvents(session.id)).filter(event => event.kind === 'user_message');
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ inputId: id, inputDelivery: 'confirmed' });
  } finally {
    await writeDurableNow('session-input', previous ?? []);
    input.resetInputForTests();
  }
});

// #924: turning stable connector URLs off forgets the stored tokens; turning it on keeps the running ones.
it('forgets the stored connector URL tokens when the option is turned off', async () => {
  surfacePaths.forget.mockClear();
  expect(await save({ ...getConfig(), mcp: { instructions: getConfig().mcp.instructions, persistentUrls: true } })).toMatchObject({ ok: true });
  expect(getConfig().mcp.persistentUrls).toBe(true);
  expect(surfacePaths.forget).not.toHaveBeenCalled();
  expect(await save({ ...getConfig(), mcp: { instructions: getConfig().mcp.instructions, persistentUrls: false } })).toMatchObject({ ok: true });
  expect(getConfig().mcp.persistentUrls).toBe(false);
  expect(surfacePaths.forget).toHaveBeenCalledTimes(1);
});

it('stages clipboard image bytes with a preview through the general attachment owner', async () => {
  const drop = (payload: unknown) => handlers.get('sessions:dropFiles')!(null, payload) as Promise<any>;
  expect(await drop({ files: [] })).toMatchObject({ ok: false });
  expect(await drop({ files: [{ name: 'huge.png', bytes: new Uint8Array(12 * 1024 * 1024 + 1) }] })).toMatchObject({ ok: false });
  const sharp = (await import('sharp')).default;
  const bytes = await sharp({ create: { width: 12, height: 8, channels: 3, background: '#123456' } }).png().toBuffer();
  const pasted = await drop({ files: [{ name: 'screenshot.png', bytes: new Uint8Array(bytes) }] });
  expect(pasted).toMatchObject({ ok: true, data: [{ name: 'screenshot.png', size: bytes.length, mimeType: 'image/png', preview: expect.stringMatching(/^data:image\/webp;base64,/) }] });
  const { readInputAttachmentChunk } = await import('../src/main/session/input-attachments.js');
  expect(await readInputAttachmentChunk(pasted.data[0], 0)).toBe(bytes.toString('base64'));
});

it('does not authorize the composer Generate Goal action from an absent or stale finish wait', async () => {
  const generate = (payload: unknown) => handlers.get('sessions:generateFinishGoal')!(null, payload) as Promise<any>;
  const session = await createSession({ title: 'No finish wait', conversationId: 'finish-action-ipc-chat' });
  expect(await generate({ id: session.id })).toMatchObject({ ok: false });
  expect(await generate({ id: session.id, expectedTurnId: 'old-turn' })).toMatchObject({ ok: false });
});

it('round-trips Goal controls and cannot revive old periodic input when Off cancellation fails then On retries', async () => {
  const outbox = await import('../src/main/session/input.js');
  const durable = await import('../src/main/durable.js');
  const store = await import('../src/main/session/store.js');
  const original = await outbox.listInputs();
  await writeDurableNow('session-input', []); outbox.resetInputForTests();
  const config = (minutes: number) => ({ ...settings({ record: true, multiAgent: false }),
    ui: { ...defaultConfig().ui, finishTool: true },
    goal: { ...defaultConfig().goal, impulseMinutes: minutes, includeToolCalls: true } });
  let write: ReturnType<typeof vi.spyOn> | undefined;
  try {
    expect(await save(config(1))).toMatchObject({ ok: true });
    expect(getConfig().goal).toMatchObject({ impulseMinutes: 1, includeToolCalls: true });
    const session = await createSession({ title: 'Periodic ownership', conversationId: 'periodic-settings-chat' });
    await appendEvent(session.id, { source: 'extension', kind: 'turn_start', turnId: 'periodic-turn', time: Date.now() });
    await store.observeSessionModel(session.id, 'periodic-settings-chat', 'gpt-6-astra', Date.now());
    const row = await outbox.enqueueInput({ id: 'f0f00014-1111-4111-8111-111111111111', sessionId: session.id,
      text: 'Pending automatic instruction', mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null },
      { turnId: 'periodic-turn', periodic: false, mode: 'goal', userRequested: true });
    // Seed an old-version row; current code deliberately refuses new periodic input.
    await writeDurableNow('session-input', [{ ...row, finishOwner: { turnId: 'periodic-turn', periodic: true } }]);
    outbox.resetInputForTests();
    write = vi.spyOn(durable, 'writeDurableNow').mockRejectedValueOnce(new Error('Cancellation disk failure'));
    expect(await save(config(0))).toMatchObject({ ok: false });
    expect(getConfig().goal.impulseMinutes).toBe(0); // Off was published before retirement.
    write.mockRejectedValueOnce(new Error('Still cannot retire'));
    expect(await save(config(1))).toMatchObject({ ok: false });
    expect(getConfig().goal.impulseMinutes).toBe(0); // Failed retirement cannot publish On.
    write.mockRestore(); write = undefined;
    expect(await save(config(1))).toMatchObject({ ok: true });
    outbox.resetInputForTests();
    expect((await outbox.listInputs()).find(entry => entry.id === row.id)?.state).toBe('cancelled');
    expect(await outbox.offerToolInput(session.id, 'periodic-settings-chat', 'later-request', Date.now())).toEqual({ messages: [], reminder: '' });
  } finally {
    write?.mockRestore();
    await writeDurableNow('session-input', original); outbox.resetInputForTests();
  }
});

it('native opening cancellation aborts the exact IPC invocation and prevents a late ready result', async () => {
  const goal = await import('../src/main/goal.js');
  const requestId = 'ad3ecbf4-c3a1-4d0d-9e9f-619787bcf982';
  let signal: AbortSignal | undefined;
  const draft = vi.spyOn(goal, 'draftOpeningMessage').mockImplementation(async (_text, _mode, _progress, current) => {
    signal = current;
    return new Promise((_resolve, reject) => current!.addEventListener('abort', () => reject(new Error('provider aborted')), { once: true }));
  });
  try {
    const opening = handlers.get('sessions:goalOpening')!(null, { text: 'Implement safely', mode: 'goal', requestId });
    const cancelled = await handlers.get('tasks:cancel')!(null, { requestId }) as any;
    expect(cancelled).toEqual({ ok: true, data: true });
    expect(signal?.aborted).toBe(true);
    expect(await opening).toMatchObject({ ok: false, error: 'task_cancelled' });
    expect(draft).toHaveBeenCalledTimes(1);
  } finally { draft.mockRestore(); }
});

it('projects exact retained worker parents without adopting same-name unrelated recordings', async () => {
  const prime = await createSession({ title: 'Parent', conversationId: 'parent-projection' });
  spawn({ workers: [{ task: 'test parent identity' }], caller: { conversationId: 'parent-projection' } });
  expect(bindConversation('worker-1', 'worker-projection')).toBe(true);
  const origin = { kind: 'worker' as const, fromSessionId: null, agentId: 'worker-1', task: 'test parent identity' };
  const child = await createSession({ title: 'Child', conversationId: 'worker-projection', origin });
  const unrelated = await createSession({ title: 'Unrelated', conversationId: 'unrelated-worker', origin });
  const result = await sessionList();
  expect(result.ok).toBe(true);
  expect(result.data.sessions.find((row: any) => row.id === child.id).origin.fromSessionId).toBe(prime.id);
  expect(result.data.sessions.find((row: any) => row.id === unrelated.id).origin.fromSessionId).toBeNull();
  restoreSwarm(null); // End this fixture without user-clear retiring it into later tests.
});

it('adds picker-selected projects, reuses containing approval, and leaves cancellation unchanged', async () => {
  currentWindow = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn(), isDestroyed: () => false, webContents: { send: vi.fn() } };
  const folder = path.join(dir, 'picker-project');
  await fs.mkdir(path.join(folder, 'child'), { recursive: true });
  await saveConfig({ ...defaultConfig(), roots: [] });
  await writeDurableNow('projects', []);
  const add = () => handlers.get('projects:add')!(null, {}) as Promise<any>;
  expect((await add()).data).toBeNull();
  expect(getConfig().roots).toHaveLength(0);
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [folder] });
  const first = await add();
  expect(first.ok, first.error).toBe(true);
  expect(first.data.name).toBe('picker-project');
  expect(getConfig().roots).toHaveLength(1);
  expect((await add()).data.id).toBe(first.data.id);
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [path.join(folder, 'child')] });
  expect((await add()).data.name).toBe('child');
  expect(getConfig().roots).toHaveLength(1);
  const listed = await handlers.get('projects:list')!(null, {}) as any;
  expect(listed.data).toHaveLength(2);
  const colored = await handlers.get('projects:color')!(null, { id: first.data.id, color: 'blue' }) as any;
  expect(colored).toMatchObject({ ok: true, data: { id: first.data.id, color: 'blue' } });
  expect(await handlers.get('projects:color')!(null, { id: first.data.id, color: 'chartreuse' })).toMatchObject({ ok: false });
  const uncolored = await handlers.get('projects:color')!(null, { id: first.data.id, color: null }) as any;
  expect(uncolored).toMatchObject({ ok: true, data: { id: first.data.id } });
  expect(uncolored.data.color).toBeUndefined();
  // #1797: the secrets shield's per-project switch.
  const shieldOff = await handlers.get('projects:secrets-shield')!(null, { id: first.data.id, off: true }) as any;
  expect(shieldOff).toMatchObject({ ok: true, data: { id: first.data.id, secretsShieldOff: true } });
  expect(await handlers.get('projects:secrets-shield')!(null, { id: first.data.id, off: 'yes' })).toMatchObject({ ok: false });
  expect(await handlers.get('projects:secrets-shield')!(null, { id: first.data.id })).toMatchObject({ ok: false });
  const shieldOn = await handlers.get('projects:secrets-shield')!(null, { id: first.data.id, off: false }) as any;
  expect(shieldOn.data.secretsShieldOff).toBeUndefined();
  const removed = await handlers.get('projects:remove')!(null, { id: first.data.id }) as any;
  expect(removed).toMatchObject({ ok: true, data: { id: first.data.id, ungrouped: true } });
  expect(getConfig().roots).toHaveLength(1);
  expect((await fs.stat(folder)).isDirectory()).toBe(true);
  expect(await handlers.get('projects:remove')!(null, { id: folder })).toMatchObject({ ok: false });
  expect(await handlers.get('projectGit:snapshot')!(null, { projectId: folder })).toMatchObject({ ok: false });
  expect(await handlers.get('projectGit:diff')!(null, { projectId: first.data.id, path: '' })).toMatchObject({ ok: false });
  expect(await handlers.get('sessions:toolEditReview')!(null, {
    sessionId: first.data.id, callId: 'not-a-uuid', changeIndex: 0
  })).toMatchObject({ ok: false });
});

it('reads the chat edits channel and checks project ownership for a recorded diff', async () => {
  const { addProject } = await import('../src/main/projects.js');
  const { bindSessionProject, writeAsset } = await import('../src/main/session/store.js');
  const approved = await fs.realpath(dir);
  const folder = path.join(approved, 'review-chat-edits');
  await fs.mkdir(folder);
  await saveConfig({ ...defaultConfig(), roots: [{ name: 'demo', path: approved }] });
  const project = await addProject(folder);
  const session = await createSession({ title: 'Review fixture', conversationId: 'review-fixture-chat' });
  await bindSessionProject(session.id, project.id);
  const asset = await writeAsset(session.id, Buffer.from(JSON.stringify({ before: 'old', after: 'recorded' })), 'text/plain');
  const callId = 'f7c5c5ad-0c0e-4b27-8b85-bd26d9529447';
  const stored = { text: '{}', chars: 2, truncated: false };
  await appendEvent(session.id, { kind: 'tool_call', time: 1, source: 'mcp', call: {
    callId, tool: 'apply_patch', attribution: 'request_id', attributionMethod: 'request_id', outcome: 'ok',
    requestId: 'sample-request', conversationId: 'review-fixture-chat', durationMs: 1, args: stored, result: stored,
    summary: { kind: 'edit', title: 'Edited', tone: 'good' },
    changes: [{ path: '/demo/review-chat-edits/file.txt', added: 1, removed: 1, approximate: false, reviewAssetId: asset.id }]
  } });
  const request = { sessionId: session.id, callId, changeIndex: 0 };
  const review = (projectId?: string) => handlers.get('sessions:toolEditReview')!(null, { ...request, ...(projectId ? { projectId } : {}) });
  expect(await review(project.id)).toMatchObject({ ok: true, data: { path: 'file.txt', currentText: 'recorded' } });
  expect(await review('b8618038-bfcf-4354-a900-bea468d000b8')).toEqual({ ok: true, data: null });
  expect(await review()).toMatchObject({ ok: true, data: { path: '/demo/review-chat-edits/file.txt' } });
  expect(await handlers.get('sessions:chatEdits')!(null, { id: session.id, projectId: project.id })).toMatchObject({
    ok: true, data: { rows: [{ path: 'file.txt', state: 'missing', callId }] }
  });
});

it('adds a folder whose ChatGPT Project the person picks next, and links or creates it (#1756)', async () => {
  currentWindow = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn(), isDestroyed: () => false, webContents: { send: vi.fn() } };
  const folder = path.join(dir, 'link-project');
  await fs.mkdir(path.join(folder, 'other'), { recursive: true });
  await saveConfig({ ...defaultConfig(), roots: [] });
  await writeDurableNow('projects', []);
  const { noteChatgptProjects } = await import('../src/main/chatgpt-project-catalog.js');
  const listed = `g-p-${'e'.repeat(32)}`;
  await noteChatgptProjects([{ id: listed, name: 'Existing' }]);
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [folder] });
  const later = await handlers.get('projects:add')!(null, { chatgpt: 'later' }) as any;
  expect(later.ok, later.error).toBe(true);
  expect(later.data.chatgpt).toBeUndefined();
  expect(await handlers.get('projects:add')!(null, { chatgpt: 'now' })).toMatchObject({ ok: false });
  expect((await handlers.get('projects:chatgpt-choices')!(null, {}) as any).data).toEqual([{ id: listed, name: 'Existing', linkedTo: null }]);
  expect(await handlers.get('projects:chatgpt-link')!(null, { id: later.data.id, chatgptId: 'g-p-x' })).toMatchObject({ ok: false });
  const linked = await handlers.get('projects:chatgpt-link')!(null, { id: later.data.id, chatgptId: listed }) as any;
  expect(linked).toMatchObject({ ok: true, data: { chatgpt: { state: 'linked', id: listed } } });
  expect((await handlers.get('projects:chatgpt-choices')!(null, {}) as any).data[0].linkedTo).toEqual({ id: later.data.id, name: 'link-project' });
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [path.join(folder, 'other')] });
  const second = await handlers.get('projects:add')!(null, { chatgpt: 'later' }) as any;
  const created = await handlers.get('projects:chatgpt-create')!(null, { id: second.data.id }) as any;
  expect(created).toMatchObject({ ok: true, data: { chatgpt: { state: 'requested' } } });
});

it('does not install a stale Git watch after a newer Files project watch', async () => {
  const { ProjectFileWatchSet } = await import('../src/main/project-file-watcher.js');
  const { ProjectGitWatchSet } = await import('../src/main/project-git.js');
  const contents = Object.assign(new EventEmitter(), { send: vi.fn(), isDestroyed: () => false });
  currentWindow = { isDestroyed: () => false, webContents: contents } as any;
  const firstId = '11111111-1111-4111-8111-111111111111';
  const secondId = '22222222-2222-4222-8222-222222222222';
  let finishFirst!: () => void, finishSecond!: () => void;
  const fileSync = vi.spyOn(ProjectFileWatchSet.prototype, 'sync').mockImplementation(projectId =>
    new Promise<void>(resolve => { if (projectId === firstId) finishFirst = resolve; else finishSecond = resolve; }));
  const gitSync = vi.spyOn(ProjectGitWatchSet.prototype, 'sync').mockResolvedValue();
  try {
    const watch = (projectId: string) => handlers.get('projectFiles:watch')!(null, { projectId, directories: [''] });
    const first = watch(firstId);
    const second = watch(secondId);
    finishSecond();
    expect(await second).toMatchObject({ ok: true, data: true });
    finishFirst();
    expect(await first).toMatchObject({ ok: true, data: false });
    expect(gitSync).toHaveBeenCalledOnce();
    expect(gitSync).toHaveBeenCalledWith(secondId);
  } finally {
    fileSync.mockRestore();
    gitSync.mockRestore();
  }
});

/** The whole settings object the renderer sends, with the parts a test cares about set. */
function settings(over: { record: boolean; multiAgent: boolean }) {
  const base = defaultConfig();
  return {
    capabilities: base.capabilities,
    readOnly: base.readOnly,
    commandAllowlist: base.commandAllowlist,
    tunnel: base.tunnel,
    ui: base.ui,
    sessions: { ...base.sessions, record: over.record },
    compaction: base.compaction,
    multiAgent: { ...base.multiAgent, enabled: over.multiAgent },
    goal: base.goal
  };
}

beforeAll(async () => {
  dir = await makeTempDir('clf-ipc-');
  initConfigPath(dir);
  initSecretsPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  onSwarmPersist(() => writeDurableSoon('ipc-swarm', snapshotSwarm()));
  onSwarmPersistNow((snapshot) => writeDurableNow('ipc-swarm', snapshot));
  onRetiredWorkersPersist(() => writeDurableSoon('ipc-retired-workers', snapshotRetiredWorkers()));
  onRetiredWorkersPersistNow((snapshot) => writeDurableNow('ipc-retired-workers', snapshot));
  registerIpc(
    () => currentWindow as any,
    () => {
      quitToInstallCalls += 1;
    }
  );
});

afterAll(async () => {
  await stopBridge();
  await flushDurable();
  onSwarmPersist(null);
  onSwarmPersistNow(null);
  onRetiredWorkersPersist(null);
  onRetiredWorkersPersistNow(null);
  resetSessionStoreForTests();
  await removeTempDir(dir);
});

beforeEach(async () => {
  currentWindow = null;
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: true, filePaths: [] });
  vi.mocked(dialog.showMessageBox).mockReset().mockResolvedValue({ response: 0 } as never);
  nativeTheme.themeSource = 'system';
  vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(true);
  vi.mocked(shell.openPath).mockReset().mockResolvedValue('');
  vi.mocked(shell.openExternal).mockReset().mockResolvedValue(undefined);
  vi.mocked(app.getVersion).mockReset().mockReturnValue('0.0.0');
  resetSwarm();
  resetBridgeForTests();
  resetWorkspaces();
  // The app opens the worker's chat itself; a command only exists while a page it opened
  // still has it to redeem.
  setBrowserOpener(async () => undefined);
  await saveConfig({
    ...defaultConfig(),
    sessions: { ...defaultConfig().sessions, record: true },
    multiAgent: { enabled: true, maxWorkers: 3, allowUnattributedCalls: false, recoverAgentTabs: true }
  });
});

it('keeps origin history navigation separate from live revision cursors over IPC', async () => {
  const session = await createSession({ title: 'History cursors' });
  const message = { kind: 'assistant_message' as const, source: 'extension' as const, time: 10,
    messageId: 'review', message: { text: 'Detailed review', truncated: false, chars: 15 }, final: true };
  const first = await upsertMessageEvent(session.id, message);
  await appendEvent(session.id, { kind: 'note', source: 'app', time: 20, message: { text: 'Later work', truncated: false, chars: 10 } });
  const revision = await upsertMessageEvent(session.id, { ...message, renderedHtml: { text: '<p>Detailed review</p>', truncated: false, chars: 22 } });
  const read = (options: object) => handlers.get('sessions:events')!(null, { id: session.id, ...options }) as Promise<any>;
  const tail = await read({ limit: 1 });
  expect(tail.ok).toBe(true);
  expect(tail.data.events[0].kind).toBe('note');
  const older = await read({ before: tail.data.events[0].seq, limit: 1 });
  expect(older.data.events[0]).toMatchObject({ kind: 'assistant_message', origin: first.event.seq, seq: revision.event.seq });
  const newer = await read({ after: first.event.seq, limit: 1 });
  expect(newer.data.events[0].kind).toBe('note');
  const delta = await read({ from: revision.event.seq, limit: 1 });
  expect(delta.data.events[0].messageId).toBe('review');
  expect(delta.data.nextFrom).toBe(revision.event.seq + 1);
});

describe('explicit settings replace the published tool contract', () => {
  it.each(['finish', 'command'] as const)('withdraws %s from real endpoint publication after its setting is disabled', async kind => {
    const { startMcpServer } = await import('../src/main/mcp/server.js');
    const { effectiveCapabilities } = await import('../src/main/config.js');
    const { publishPluginSurface, pluginRefreshPublications, resetPluginRefreshForTests } = await import('../src/main/plugin-refresh.js');
    const initial = getConfig();
    await saveConfig({ ...initial, ui: { ...initial.ui, finishTool: true }, capabilities: { ...initial.capabilities, read: true } });
    const endpoint = await startMcpServer(() => ({ roots: [], caps: effectiveCapabilities(getConfig()), readOnly: getConfig().readOnly }));
    const snapshot = () => {
      endpoint.publication!('core', (name, version, instructions, tools) => publishPluginSurface('core', name, version, instructions, tools));
      return pluginRefreshPublications().find(row => row.surface === 'core')!;
    };
    try {
      const before = snapshot();
      const beforeState = await handlers.get('state:get')!(null, undefined) as any;
      expect(beforeState.data.connectorSchemas.core).toBe(before.schemaId);
      expect(beforeState.data.connectorRefresh.core).toEqual({ schemaId: before.schemaId, state: 'unknown' });
      const tool = kind === 'finish' ? 'session_finish' : 'exec_command';
      expect(before.tools.map(row => row.name)).toContain(tool);
      expect(before.tools.map(row => row.name)).not.toContain('session');
      const current = getConfig();
      const patch = { ...current, ...(kind === 'finish'
        ? { ui: { ...current.ui, finishTool: false } }
        : { capabilities: { ...current.capabilities, command: false } }) };
      expect((await save(patch)).ok).toBe(true);
      const after = snapshot();
      const afterState = await handlers.get('state:get')!(null, undefined) as any;
      expect(afterState.data.connectorSchemas.core).toBe(after.schemaId);
      expect(after.tools.map(row => row.name)).not.toContain(tool);
      expect(after.tools.map(row => row.name)).not.toContain('session');
      expect(after.schemaId).not.toBe(before.schemaId);
      const saved = getConfig();
      expect((await save({ ...saved, ui: { ...saved.ui, theme: 'dark' } })).ok).toBe(true);
      expect(snapshot().schemaId).toBe(after.schemaId);
    } finally { await endpoint.stop(); resetPluginRefreshForTests(); }
  });
});

describe('startup state without secure storage', () => {
  it('still returns a usable app/bridge state instead of crashing state discovery', async () => {
    resetSecretsCacheForTests();
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(false);

    const reply = (await handlers.get('state:get')!(null, undefined)) as any;
    expect(reply.ok).toBe(true);
    expect(reply.data.secureStorage.available).toBe(false);
    expect(reply.data.hasApiKey).toBe(false);
    expect(reply.data.hasGoalKey).toBe(false);
    expect(reply.data.bridge.paired).toBe(false);
  });
});

describe('turning multi-agent mode off', () => {
  /**
   * Pausing execution must withdraw queued browser work before the bridge goes away. The
   * durable worker history itself survives; only the pending transport is cancelled.
   */
  it('cancels the run’s queued worker chats before the bridge goes away', async () => {
    await startBridge();
    spawn({ workers: [{ task: 'work' }], caller: { conversationId: 'c-prime' } });
    // Opening is asynchronous, as it is in the app.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pendingCommands().length).toBe(1);

    // Recording off as well, so this really is the case where the bridge is shut down.
    await save(settings({ record: false, multiAgent: false }));

    expect(getConfig().multiAgent.enabled).toBe(false);
    expect(pendingCommands(), 'a worker chat was left queued for a run that has ended').toEqual([]);
  });

  it('does not acknowledge the toggle until the parked retained history is durable', async () => {
    const prime = '11111111-2222-4333-8444-555555555555';
    const worker = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    spawn({ workers: [{ task: 'must stay fenced after disable' }], caller: { conversationId: prime } });
    expect(bindConversation('worker-1', worker)).toBe(true);
    expect(await persistAgentAuthorityNow()).toBe(true);
    expect(await readDurable('ipc-swarm')).not.toBeNull();

    const reply = await save(settings({ record: false, multiAgent: false }));
    expect(reply.ok, reply.error).toBe(true);
    expect(await readDurable<any>('ipc-swarm')).toMatchObject({
      version: 8,
      runId: null,
      primeConversationId: null,
      agents: [],
      dormantRuns: [
        expect.objectContaining({
          primeConversationId: prime,
          agents: expect.arrayContaining([
            expect.objectContaining({
              info: expect.objectContaining({
                id: 'worker-1',
                conversationId: worker,
                state: 'sleeping',
                revivable: true
              })
            })
          ])
        })
      ]
    });
    expect(await readDurable<any>('ipc-retired-workers')).toMatchObject({ workers: [] });
  });

  it('survives a disabled restart and re-enable with the exact old worker chat still revivable', async () => {
    const prime = '22222222-3333-4444-8555-666666666666';
    const worker = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    spawn({ workers: [{ task: 'remember this exact worker' }], caller: { conversationId: prime } });
    expect(bindConversation('worker-1', worker)).toBe(true);
    expect(await persistAgentAuthorityNow()).toBe(true);

    const disabled = await save(settings({ record: false, multiAgent: false }));
    expect(disabled.ok, disabled.error).toBe(true);
    const saved = await readDurable<any>('ipc-swarm');
    expect(saved).not.toBeNull();

    // The startup path restores authority even while the feature is off, then canonicalizes
    // any leftover active incarnation into parked history. Reproduce that process boundary here.
    restoreSwarm(saved);
    pauseSwarmForDisable('multi-agent mode is disabled');
    expect(snapshotSwarm()).toMatchObject({
      runId: null,
      dormantRuns: [expect.objectContaining({ primeConversationId: prime })]
    });

    const enabled = await save(settings({ record: false, multiAgent: true }));
    expect(enabled.ok, enabled.error).toBe(true);
    expect(swarmStateForCaller({ conversationId: prime }).agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'worker-1',
          conversationId: worker,
          state: 'sleeping',
          revivable: true
        })
      ])
    );

    sendMessage({ conversationId: prime }, 'worker-1', 'continue in the exact worker chat');
    expect(pendingWorkerRevivals()).toEqual([
      expect.objectContaining({ id: 'worker-1', conversationId: worker })
    ]);
  });

  it('preserves every parked owner when disabling a different prime that is still active', async () => {
    const primeA = '33333333-4444-4555-8666-777777777777';
    const workerA = 'cccccccc-dddd-4eee-8fff-000000000001';
    spawn({ workers: [{ task: 'A retained history' }], caller: { conversationId: primeA } });
    expect(bindConversation('worker-1', workerA)).toBe(true);
    finishAgent({ conversationId: workerA }, 'A is parked already');
    expect(releaseQuiescentRun()).toBe(true);

    const primeB = '44444444-5555-4666-8777-888888888888';
    const workerB = 'dddddddd-eeee-4fff-8000-000000000002';
    spawn({ workers: [{ task: 'B is live when disabled' }], caller: { conversationId: primeB } });
    expect(bindConversation('worker-1', workerB)).toBe(true);

    const disabled = await save(settings({ record: false, multiAgent: false }));
    expect(disabled.ok, disabled.error).toBe(true);
    const saved = await readDurable<any>('ipc-swarm');
    expect(saved?.runId).toBeNull();
    expect(saved?.dormantRuns).toHaveLength(2);
    expect(saved?.dormantRuns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ primeConversationId: primeA }),
        expect.objectContaining({ primeConversationId: primeB })
      ])
    );

    restoreSwarm(saved);
    pauseSwarmForDisable('multi-agent mode is disabled');
    const enabled = await save(settings({ record: false, multiAgent: true }));
    expect(enabled.ok, enabled.error).toBe(true);
    expect(swarmStateForCaller({ conversationId: primeA }).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      conversationId: workerA
    });
    expect(swarmStateForCaller({ conversationId: primeB }).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      conversationId: workerB
    });
  });

  it('keeps disabled history until the explicit Clear swarm IPC destroys it', async () => {
    const prime = '55555555-6666-4777-8888-999999999999';
    const worker = 'eeeeeeee-ffff-4000-8111-000000000003';
    spawn({ workers: [{ task: 'survive disable until explicit clear' }], caller: { conversationId: prime } });
    expect(bindConversation('worker-1', worker)).toBe(true);

    const disabled = await save(settings({ record: false, multiAgent: false }));
    expect(disabled.ok, disabled.error).toBe(true);
    expect((await readDurable<any>('ipc-swarm'))?.dormantRuns).toHaveLength(1);

    const cleared = await handlers.get('swarm:reset')!(null, undefined) as any;
    expect(cleared.ok, cleared.error).toBe(true);
    expect(await readDurable('ipc-swarm')).toBeNull();
    expect(await readDurable<any>('ipc-retired-workers')).toMatchObject({
      workers: expect.arrayContaining([expect.objectContaining({ id: 'worker-1', conversationId: worker })])
    });
  });
});

describe('bounded IPC identities and OS launch results', () => {
  it('toggles only installed managed Skills through the validated IPC interface', async () => {
    const { initSkillsPath, importSkillFile, listSkills } = await import('../src/main/skills.js');
    const skillData = path.join(dir, 'enable-skill-test');
    const source = path.join(skillData, 'review.md');
    await fs.mkdir(skillData, { recursive: true });
    await fs.writeFile(source, '# Review\n\nNever delete files.');
    await initSkillsPath(skillData);
    await importSkillFile(source);
    const toggle = (id: unknown, enabled: unknown) =>
      handlers.get('skills:setEnabled')!(null, { id, enabled }) as Promise<any>;
    expect(await toggle('review', false)).toMatchObject({
      ok: true, data: [expect.objectContaining({ id: 'review', enabled: false })]
    });
    expect(await listSkills()).toEqual([]);
    expect((await toggle('../review', true)).ok).toBe(false);
    expect((await toggle('review', 'yes')).ok).toBe(false);
    expect((await toggle('missing', false)).ok).toBe(false);
    expect(await toggle('review', true)).toMatchObject({
      ok: true, data: [expect.objectContaining({ id: 'review', enabled: true })]
    });
    expect(await listSkills()).toHaveLength(1);
  });

  it('opens only the installed managed Skill folder and propagates Explorer errors', async () => {
    const { initSkillsPath, importSkillFile } = await import('../src/main/skills.js');
    const skillData = path.join(dir, 'open-skill-test');
    const source = path.join(skillData, 'review.md');
    await fs.mkdir(skillData, { recursive: true });
    await fs.writeFile(source, '# Review\n\nInstructions.');
    await initSkillsPath(skillData);
    await importSkillFile(source);
    const folder = path.join(skillData, 'skills', 'review');
    const open = (id: unknown) => handlers.get('skills:openFolder')!(null, { id }) as Promise<any>;
    expect(await open('review')).toEqual({ ok: true, data: true });
    expect(shell.openPath).toHaveBeenCalledWith(folder);
    vi.mocked(shell.openPath).mockClear();
    const missing = await open('does-not-exist');
    expect(missing.ok).toBe(false);
    expect(shell.openPath).not.toHaveBeenCalled();
    const traversal = await open('../review');
    expect(traversal.ok).toBe(false);
    expect(shell.openPath).not.toHaveBeenCalled();
    vi.mocked(shell.openPath).mockResolvedValueOnce('Access is denied');
    const denied = await open('review');
    expect(denied.ok).toBe(false);
    expect(denied.error).toMatch(/could not open.*access is denied/i);
  });

  it('reports shell.openPath failure instead of claiming the extension folder opened', async () => {
    vi.mocked(shell.openPath).mockResolvedValueOnce('Access is denied');
    const reply = (await handlers.get('bridge:openExtensionFolder')!(null, undefined)) as {
      ok: boolean;
      error?: string;
    };
    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/could not open.*access is denied/i);
  });

  it('opens the extension recovery ZIP from the installed app version, never releases/latest', async () => {
    vi.mocked(app.getVersion).mockReturnValueOnce('1.8.8');
    const reply = await handlers.get('bridge:downloadExtension')!(null, undefined);

    expect(reply).toEqual({ ok: true, data: true });
    expect(shell.openExternal).toHaveBeenCalledWith(extensionDownloadUrl('1.8.8'));
    expect(vi.mocked(shell.openExternal).mock.calls[0]?.[0]).not.toContain('/releases/latest/');
  });

  it('bounds and validates an agent id before it reaches the global broker', async () => {
    const clear = handlers.get('swarm:clearAgent')!;
    const oversized = (await clear(null, 'worker-' + 'x'.repeat(200_000))) as { ok: boolean; error?: string };
    expect(oversized.ok).toBe(false);
    expect(oversized.error).toMatch(/64|too big/i);

    const punctuation = (await clear(null, 'worker-1\nspoofed')) as { ok: boolean; error?: string };
    expect(punctuation.ok).toBe(false);
  });
});

describe('ChatGPT browser settings', () => {
  it('persists a Chrome startup profile, preserves stale saves, and clears only an explicit selection', async () => {
    const base = defaultConfig();
    await saveConfig(base);
    expect((await save({ ...base, ui: { ...base.ui, chromeProfile: 'Profile 3' } }, base)).ok).toBe(true);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8')).ui.chromeProfile).toBe('Profile 3');
    const legacy = { ...base, ui: { ...base.ui, chromeProfile: undefined } };
    expect((await save({ ...legacy, ui: { ...legacy.ui, theme: 'light' } }, legacy)).ok).toBe(true);
    expect(getConfig().ui).toMatchObject({ chromeProfile: 'Profile 3', theme: 'light' });
    const current = getConfig();
    expect((await save({ ...current, ui: { ...current.ui, chromeProfile: null } }, current)).ok).toBe(true);
    expect(getConfig().ui.chromeProfile).toBeNull();
  });
  it('persists Edge and keeps it through an unrelated stale renderer save', async () => {
    const base = defaultConfig();
    await saveConfig(base);
    const result = await save({ ...base, ui: { ...base.ui, chatBrowser: 'edge' } }, base);
    expect(result.ok, result.error).toBe(true);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8')).ui.chatBrowser).toBe('edge');
    const stale = await save({ ...base, ui: { ...base.ui, theme: 'light' } }, base);
    expect(stale.ok, stale.error).toBe(true);
    expect(getConfig().ui).toMatchObject({ chatBrowser: 'edge', theme: 'light' });
    const current = getConfig();
    expect((await save({ ...current, ui: { ...current.ui, chatBrowser: 'unsupported' } }, current)).ok).toBe(false);
    expect(getConfig().ui.chatBrowser).toBe('edge');
  });
});

describe('settings writes from more than one UI', () => {
  it("keeps the version whose What's New was seen when a setting changes", async () => {
    // Every settings save rebuilt \`ui\` without it, so What's New came back at the next start after
    // any changed setting (2.1.41 pass, Windows VM).
    const base = defaultConfig(); await saveConfig({ ...base, ui: { ...base.ui, lastSeenVersion: '2.1.40' } });
    const current = getConfig();
    const { lastSeenVersion: _seen, ...formUi } = current.ui;
    expect((await save({ ...current, ui: { ...formUi, theme: 'dark' } }, { ...current, ui: formUi })).ok).toBe(true);
    expect(getConfig().ui.theme).toBe('dark');
    expect(getConfig().ui.lastSeenVersion).toBe('2.1.40');
    expect(JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8')).ui.lastSeenVersion).toBe('2.1.40');
  });

  it('validates and persists the Plugins tunnel id through Settings, including explicit clearing', async () => {
    const base = defaultConfig(); await saveConfig(base);
    const tunnelId = `tunnel_${'a'.repeat(32)}`;
    expect((await save({ ...base, tunnel: { ...base.tunnel, pluginsTunnelId: tunnelId } }, base)).ok).toBe(true);
    expect(getConfig().tunnel.pluginsTunnelId).toBe(tunnelId);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8')).tunnel.pluginsTunnelId).toBe(tunnelId);
    for (const invalid of ['not-a-tunnel', `tunnel_${'g'.repeat(32)}`, `tunnel_${'a'.repeat(31)}`, 'x'.repeat(129)]) {
      const current = getConfig();
      expect((await save({ ...current, tunnel: { ...current.tunnel, pluginsTunnelId: invalid } }, current)).ok).toBe(false);
      expect(getConfig().tunnel.pluginsTunnelId).toBe(tunnelId);
    }
    const current = getConfig();
    expect((await save({ ...current, tunnel: { ...current.tunnel, pluginsTunnelId: '' } }, current)).ok).toBe(true);
    expect(getConfig().tunnel.pluginsTunnelId).toBe('');
  });

  it('preserves a newer Plugins tunnel across stale and legacy renderer saves', async () => {
    const base = defaultConfig(); await saveConfig(base);
    const tunnelId = `tunnel_${'b'.repeat(32)}`;
    expect((await save({ ...base, tunnel: { ...base.tunnel, pluginsTunnelId: tunnelId } }, base)).ok).toBe(true);
    expect((await save({ ...base, ui: { ...base.ui, theme: 'light' } }, base)).ok).toBe(true);
    expect(getConfig().tunnel.pluginsTunnelId).toBe(tunnelId);
    const legacy = { ...base, tunnel: { ...base.tunnel } };
    delete legacy.tunnel.pluginsTunnelId;
    expect((await save({ ...legacy, ui: { ...legacy.ui, minimizeToTray: !legacy.ui.minimizeToTray } }, legacy)).ok).toBe(true);
    expect(getConfig().tunnel.pluginsTunnelId).toBe(tunnelId);
    expect(getConfig().ui.minimizeToTray).toBe(!legacy.ui.minimizeToTray);
  });

  it('changes login registration only on a changed preference and reports failure after other effects', async () => {
    const lifecycle = await import('../src/main/window-lifecycle.js');
    const connection = await import('../src/main/connection.js');
    const applied = vi.spyOn(connection, 'applySettings');
    const login = vi.spyOn(lifecycle, 'applyLoginStartup').mockImplementation(() => { throw new Error('login registration refused'); });
    try {
      const base = defaultConfig();
      await saveConfig(base);
      const cosmetic = await save({ ...base, ui: { ...base.ui, theme: 'light' } }, base);
      expect(cosmetic.ok, cosmetic.error).toBe(true);
      expect(login).not.toHaveBeenCalled();
      applied.mockClear();
      const current = getConfig();
      const changed = await save({ ...current, ui: { ...current.ui, theme: 'dark', startAtLogin: true } }, current);
      expect(changed.ok).toBe(false);
      expect(changed.error).toContain('login registration refused');
      expect(getConfig().ui.startAtLogin).toBe(true);
      expect(nativeTheme.themeSource).toBe('dark');
      expect(applied).toHaveBeenCalledOnce();
      expect(login).toHaveBeenCalledOnce();
      expect(applied.mock.invocationCallOrder[0]).toBeLessThan(login.mock.invocationCallOrder[0]!);
    } finally { login.mockRestore(); applied.mockRestore(); }
  });
  it('rotates only the active Goal provider and exposes key presence without the secret', async () => {
    const base = defaultConfig();
    await saveConfig({ ...base, goal: { ...base.goal, provider: { kind: 'custom', baseUrl: 'http://localhost:11434/v1' } } });
    const goal = await import('../src/main/goal.js');
    const retired = vi.spyOn(goal, 'retireGoalDrafts');
    try {
      await handlers.get('secret:set')!({}, { key: 'openRouterApiKey', value: 'synthetic-inactive-key' });
      expect(retired).not.toHaveBeenCalled();
      const response = await handlers.get('secret:set')!({}, { key: 'customProviderApiKey', value: 'synthetic-active-key' });
      expect(retired).toHaveBeenCalledTimes(1);
      expect(response).toMatchObject({ ok: true, data: { hasCustomProviderKey: true } });
      expect(JSON.stringify(response)).not.toContain('synthetic-active-key');
    } finally { retired.mockRestore(); }
  });
  it('persists browser tool exposure and preserves it through older settings forms', async () => {
    const base = defaultConfig(); await saveConfig(base);
    expect((await save({ ...base, mcp: { ...base.mcp, browserToolsEnabled: false } }, base)).ok).toBe(true);
    expect(getConfig().mcp.browserToolsEnabled).toBe(false);
    const { browserToolsEnabled: _, ...legacyMcp } = base.mcp;
    const legacy = { ...base, mcp: legacyMcp };
    expect((await save({ ...legacy, ui: { ...legacy.ui, minimizeToTray: !legacy.ui.minimizeToTray } }, legacy)).ok).toBe(true);
    expect(getConfig().mcp.browserToolsEnabled).toBe(false);
    const current = getConfig();
    expect((await save({ ...current, mcp: { ...current.mcp, browserToolsEnabled: true } }, current)).ok).toBe(true);
    expect(getConfig().mcp.browserToolsEnabled).toBe(true);
  });
  it('persists unattributed notice suppression and preserves it through older settings forms', async () => {
    const base = defaultConfig(); await saveConfig(base);
    expect((await save({ ...base, mcp: { ...base.mcp, suppressUnattributedNotices: true } }, base)).ok).toBe(true);
    expect(getConfig().mcp.suppressUnattributedNotices).toBe(true);
    const { suppressUnattributedNotices: _, ...legacyMcp } = base.mcp;
    const legacy = { ...base, mcp: legacyMcp };
    expect((await save({ ...legacy, ui: { ...legacy.ui, minimizeToTray: !legacy.ui.minimizeToTray } }, legacy)).ok).toBe(true);
    expect(getConfig().mcp.suppressUnattributedNotices).toBe(true);
    const current = getConfig();
    expect((await save({ ...current, mcp: { ...current.mcp, suppressUnattributedNotices: false } }, current)).ok).toBe(true);
    expect(getConfig().mcp.suppressUnattributedNotices).toBe(false);
  });

  it('persists connector instructions through IPC, preserves concurrent edits, and allows explicit clearing', async () => {
    const base = defaultConfig(); await saveConfig(base);
    const wanted = { ...base, mcp: { instructions: 'Use the approved project only.' }, ui: { ...base.ui, browserOnly: true } };
    expect((await save(wanted, base)).ok).toBe(true);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8')).mcp).toEqual({ ...wanted.mcp, persistentUrls: false, suppressUnattributedNotices: false, browserToolsEnabled: true });
    expect(getConfig().ui.browserOnly).toBe(true);
    expect((await save({ ...base, ui: { ...base.ui, minimizeToTray: !base.ui.minimizeToTray } }, base)).ok).toBe(true);
    expect(getConfig().mcp).toEqual({ ...wanted.mcp, persistentUrls: false, suppressUnattributedNotices: false, browserToolsEnabled: true });
    expect(getConfig().ui.browserOnly).toBe(true);
    const legacy = { ...base } as any; delete legacy.mcp;
    expect((await save(legacy, legacy)).ok).toBe(true);
    expect(getConfig().mcp).toEqual({ ...wanted.mcp, persistentUrls: false, suppressUnattributedNotices: false, browserToolsEnabled: true });
    const current = getConfig();
    expect((await save({ ...current, mcp: { instructions: '' } }, current)).ok).toBe(true);
    expect(getConfig().mcp.instructions).toBe('');
    expect((await save({ ...current, mcp: { instructions: 'x'.repeat(4001) } }, current)).ok).toBe(false);
    expect(getConfig().mcp.instructions).toBe('');
  });
  it('reports a failed master Off write without skipping the remaining settings steps', async () => {
    const base = { ...getConfig(), goal: { ...getConfig().goal, enabled: true } };
    await saveConfig(base);
    const stop = vi.spyOn(await import('../src/main/goal.js'), 'persistMasterGoalStopNow').mockRejectedValue(new Error('Off write failed'));
    const start = vi.spyOn(await import('../src/main/control-api.js'), 'startControlApi').mockResolvedValue(undefined);
    try {
      expect(await save({ ...base, goal: { ...base.goal, enabled: false }, controlApi: { enabled: true } }, base))
        .toMatchObject({ ok: false, error: 'Off write failed' });
      expect(start).toHaveBeenCalledOnce();
      expect(getConfig().goal.enabled).toBe(false);
      expect(await save(getConfig(), getConfig())).toMatchObject({ ok: false, error: 'Off write failed' });
      expect(stop).toHaveBeenCalledTimes(2);
      stop.mockResolvedValue(undefined);
      expect((await save(getConfig(), getConfig())).ok).toBe(true);
    } finally { stop.mockRestore(); start.mockRestore(); }
  });
  it('starts and stops the local control API only when its switch changes, and keeps it through stale saves', async () => {
    const controlApi = await import('../src/main/control-api.js');
    controlApi.initControlApiPath(dir);
    const endpoint = path.join(dir, 'control-api', 'endpoint.json');
    try {
      const base = defaultConfig(); await saveConfig(base);
      expect((await save({ ...base, controlApi: { enabled: true } }, base)).ok).toBe(true);
      expect(JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8')).controlApi).toEqual({ enabled: true, allowActions: false });
      const { port } = JSON.parse(await fs.readFile(endpoint, 'utf8'));
      expect(controlApi.controlApiPort()).toBe(port);
      // A save from a form that still shows the old value, and one from a build that has no
      // such field, both leave the switch and the running listener alone.
      expect((await save({ ...base, ui: { ...base.ui, minimizeToTray: !base.ui.minimizeToTray } }, base)).ok).toBe(true);
      const legacy = { ...base } as Partial<typeof base>; delete legacy.controlApi;
      expect((await save(legacy, legacy)).ok).toBe(true);
      expect(getConfig().controlApi.enabled).toBe(true);
      expect(controlApi.controlApiPort()).toBe(port);
      const current = getConfig();
      expect((await save({ ...current, controlApi: { enabled: false } }, current)).ok).toBe(true);
      expect(controlApi.controlApiPort()).toBeNull();
      await expect(fs.access(endpoint)).rejects.toThrow();
      // Switched off means nothing listens any more, not merely that requests are refused.
      await expect(fetch(`http://127.0.0.1:${port}/v1/health`)).rejects.toThrow();
    } finally {
      await controlApi.stopControlApi();
    }
  });
  it('keeps message actions behind the API switch and merges the two switches independently', async () => {
    const controlApi = await import('../src/main/control-api.js');
    controlApi.initControlApiPath(dir);
    try {
      const base = defaultConfig(); await saveConfig(base);
      // Actions cannot be granted while the API is off.
      expect((await save({ ...base, controlApi: { enabled: false, allowActions: true } }, base)).ok).toBe(true);
      expect(getConfig().controlApi).toEqual({ enabled: false, allowActions: false });
      const off = getConfig();
      expect((await save({ ...off, controlApi: { enabled: true, allowActions: true } }, off)).ok).toBe(true);
      expect(getConfig().controlApi).toEqual({ enabled: true, allowActions: true });
      expect(controlApi.controlApiPort()).not.toBeNull();
      // A form from a build with no allowActions field, and a stale form still showing it off,
      // both leave a grant that was made after they were loaded.
      const granted = getConfig();
      expect((await save({ ...granted, controlApi: { enabled: true } }, granted)).ok).toBe(true);
      expect(getConfig().controlApi.allowActions).toBe(true);
      const stale = { ...granted, controlApi: { enabled: true, allowActions: false } };
      expect((await save(stale, stale)).ok).toBe(true);
      expect(getConfig().controlApi.allowActions).toBe(true);
      // Turning the API off revokes the grant and stops the listener; turning it back on does
      // not bring the grant back.
      const running = getConfig();
      expect((await save({ ...running, controlApi: { enabled: false, allowActions: true } }, running)).ok).toBe(true);
      expect(getConfig().controlApi).toEqual({ enabled: false, allowActions: false });
      expect(controlApi.controlApiPort()).toBeNull();
      const stopped = getConfig();
      expect((await save({ ...stopped, controlApi: { enabled: true } }, stopped)).ok).toBe(true);
      expect(getConfig().controlApi).toEqual({ enabled: true, allowActions: false });
      // The grant can be withdrawn on its own without stopping the listener.
      const again = getConfig();
      expect((await save({ ...again, controlApi: { enabled: true, allowActions: true } }, again)).ok).toBe(true);
      const withdraw = getConfig();
      expect((await save({ ...withdraw, controlApi: { enabled: true, allowActions: false } }, withdraw)).ok).toBe(true);
      expect(getConfig().controlApi).toEqual({ enabled: true, allowActions: false });
      expect(controlApi.controlApiPort()).not.toBeNull();
    } finally {
      await controlApi.stopControlApi();
    }
  });
  it('saves helper settings and tab retention through the renderer schema and merge boundary', async () => {
    const base = defaultConfig();
    await saveConfig(base);
    const wanted = { ...base, ui: { ...base.ui, tabsToKeepOpen: 6 }, goal: {
      ...base.goal, helperModel: 'account-helper', helperReasoning: 'medium' as const
    } };
    const result = await save(wanted, base);
    expect(result.ok, result.error).toBe(true);
    expect(getConfig().ui.tabsToKeepOpen).toBe(6);
    expect(getConfig().goal).toMatchObject({ helperModel: 'account-helper', helperReasoning: 'medium', model: base.goal.model });
  });
  it('saves the Goal step reviewer choice, keeps it through a stale unrelated save, and refuses a bad one (#1832)', async () => {
    const base = defaultConfig();
    await saveConfig(base);
    expect((await save({ ...base, goal: { ...base.goal, reviewerModel: 'same' } }, base)).ok).toBe(true);
    expect(getConfig().goal.reviewerModel).toBe('same');
    // A form painted before that save does not carry the field back to off.
    expect((await save({ ...base, ui: { ...base.ui, tabsToKeepOpen: 5 } }, base)).ok).toBe(true);
    expect(getConfig().goal.reviewerModel).toBe('same');
    const now = getConfig();
    expect((await save({ ...now, goal: { ...now.goal, reviewerModel: 'y'.repeat(200) } }, now)).ok).toBe(false);
    expect(getConfig().goal.reviewerModel).toBe('same');
  });
  it('saves the secrets shield switch, and keeps it when a form without it saves (#1797)', async () => {
    const base = defaultConfig();
    await saveConfig(base);
    expect(getConfig().ui.secretsShield).toBe(true);
    expect((await save({ ...base, ui: { ...base.ui, secretsShield: false } }, base)).ok).toBe(true);
    expect(getConfig().ui.secretsShield).toBe(false);
    // An older window's form has no such field; saving it must not turn the shield back on.
    const off = getConfig();
    const { secretsShield: _, ...olderUi } = off.ui;
    expect((await save({ ...off, ui: { ...olderUi, followOutput: false } }, off)).ok).toBe(true);
    expect(getConfig().ui).toMatchObject({ secretsShield: false, followOutput: false });
    const now = getConfig();
    expect((await save({ ...now, ui: { ...now.ui, secretsShield: true } }, now)).ok).toBe(true);
    expect(getConfig().ui.secretsShield).toBe(true);
  });
  it('persists and clears ordinary new-chat defaults independently through settings merge', async () => {
    const base = defaultConfig();
    await saveConfig(base);
    const configured = { ...base, ui: { ...base.ui, defaultChatModel: 'gpt-5.6-sol', defaultChatReasoning: 'xhigh' as const } };
    expect((await save(configured, base)).ok).toBe(true);
    expect(getConfig().ui).toMatchObject({ defaultChatModel: 'gpt-5.6-sol', defaultChatReasoning: 'xhigh' });

    const withBoth = getConfig();
    expect((await save({ ...withBoth, ui: { ...withBoth.ui, defaultChatModel: undefined } }, withBoth)).ok).toBe(true);
    expect(getConfig().ui.defaultChatModel).toBeUndefined();
    expect(getConfig().ui.defaultChatReasoning).toBe('xhigh');

    const reasoningOnly = getConfig();
    expect((await save({ ...reasoningOnly, ui: { ...reasoningOnly.ui, defaultChatReasoning: undefined } }, reasoningOnly)).ok).toBe(true);
    expect(getConfig().ui.defaultChatReasoning).toBeUndefined();
    const stored = JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8'));
    expect(stored.ui).not.toHaveProperty('defaultChatModel');
    expect(stored.ui).not.toHaveProperty('defaultChatReasoning');
  });
  it('persists the planner backend and preserves it across an unrelated stale settings save', async () => {
    const base = defaultConfig();
    await saveConfig(base);
    const selected = await save({ ...base, ui: { ...base.ui, planBackend: 'api' } }, base);
    expect(selected.ok, selected.error).toBe(true);
    expect(getConfig().ui.planBackend).toBe('api');
    expect(JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8')).ui.planBackend).toBe('api');
    const stale = await save({ ...base, ui: { ...base.ui, minimizeToTray: !base.ui.minimizeToTray } }, base);
    expect(stale.ok, stale.error).toBe(true);
    expect(getConfig().ui).toMatchObject({ planBackend: 'api', minimizeToTray: !base.ui.minimizeToTray });
    const current = getConfig();
    expect((await save({ ...current, ui: { ...current.ui, planBackend: 'chatgpt' } }, current)).ok).toBe(true);
    expect(getConfig().ui.planBackend).toBe('chatgpt');
    expect((await save({ ...current, ui: { ...current.ui, planBackend: 'unsupported' } }, current)).ok).toBe(false);
    expect(getConfig().ui.planBackend).toBe('chatgpt');
  });
  // #1914: System is saved as the choice; the window shows the theme the system has now.
  it('saves System and paints the window in the system\'s theme', async () => {
    currentWindow = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn(), isDestroyed: () => false, webContents: { send: vi.fn() } };
    const base = { ...defaultConfig(), ui: { ...defaultConfig().ui, theme: 'light' as const } };
    await saveConfig(base);
    (nativeTheme as any).shouldUseDarkColors = true;
    try {
      const reply = await save({ ...base, ui: { ...base.ui, theme: 'system' as const } }, base);
      expect(reply.ok, reply.error).toBe(true);
      expect(getConfig().ui.theme).toBe('system');
      expect(nativeTheme.themeSource).toBe('system');
      expect(currentWindow.setBackgroundColor).toHaveBeenLastCalledWith('#181818');
      expect((await save({ ...getConfig(), ui: { ...getConfig().ui, theme: 'sepia' as never } }, getConfig())).ok).toBe(false);
    } finally { delete (nativeTheme as any).shouldUseDarkColors; }
  });
  it('does not let a stale renderer snapshot undo a newer extension setting', async () => {
    currentWindow = {
      setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn(),
      isDestroyed: () => false,
      webContents: { send: vi.fn() }
    };
    const original = defaultConfig();
    const base = {
      ...original,
      ui: { ...original.ui, theme: 'light' as const },
      goal: { ...original.goal, enabled: true }
    };
    await saveConfig(base);

    // The extension writes after the renderer has already captured `base` for an unrelated
    // form edit. This is exactly the race a serialized config queue cannot solve by itself.
    await saveConfig({ ...base, goal: { ...base.goal, enabled: false } });
    const wanted = { ...base, ui: { ...base.ui, theme: 'dark' as const } };
    const reply = await save(wanted, base);

    expect(reply.ok, reply.error).toBe(true);
    expect(getConfig().ui.theme).toBe('dark');
    expect(nativeTheme.themeSource).toBe('dark');
    expect(currentWindow.setBackgroundColor).toHaveBeenCalledWith('#181818');
    if (process.platform === 'win32') expect(currentWindow.setTitleBarOverlay).toHaveBeenCalledWith({
      height: 36, color: '#00000000', symbolColor: '#ffffff'
    });
    expect(getConfig().goal.enabled).toBe(false);
  });

  it('persists command policy fields independently across stale renderer saves', async () => {
    const base = defaultConfig();
    await saveConfig(base);
    const enabled = await save({
      ...base, commandAllowlist: { enabled: true, mode: 'deny', rules: ['git status', 'git diff *'] }
    }, base);
    expect(enabled.ok, enabled.error).toBe(true);

    const stale = await save({ ...base, ui: { ...base.ui, minimizeToTray: !base.ui.minimizeToTray } }, base);
    expect(stale.ok, stale.error).toBe(true);
    expect(getConfig().commandAllowlist).toEqual({ enabled: true, mode: 'deny', rules: ['git status', 'git diff *'] });

    const current = getConfig();
    expect((await save({
      ...current, commandAllowlist: { ...current.commandAllowlist, enabled: false }
    }, current)).ok).toBe(true);
    expect(getConfig().commandAllowlist).toEqual({ enabled: false, mode: 'deny', rules: ['git status', 'git diff *'] });
    expect((await save({
      ...getConfig(), commandAllowlist: { enabled: true, mode: 'allow', rules: ['git status; whoami'] }
    }, getConfig())).ok).toBe(false);
  });

  it('preserves a newer unattributed-call choice across an unrelated stale renderer save', async () => {
    const base = defaultConfig();
    await saveConfig(base);
    await saveConfig({
      ...base,
      multiAgent: { ...base.multiAgent, allowUnattributedCalls: true }
    });

    const wanted = { ...base, ui: { ...base.ui, minimizeToTray: !base.ui.minimizeToTray } };
    const reply = await save(wanted, base);

    expect(reply.ok, reply.error).toBe(true);
    expect(getConfig().ui.minimizeToTray).toBe(!base.ui.minimizeToTray);
    expect(getConfig().multiAgent.allowUnattributedCalls).toBe(true);
  });

  it('preserves a newer agent-tab recovery choice across an unrelated stale renderer save', async () => {
    const base = defaultConfig();
    await saveConfig(base);
    await saveConfig({
      ...base,
      multiAgent: { ...base.multiAgent, recoverAgentTabs: false }
    });

    const wanted = { ...base, ui: { ...base.ui, minimizeToTray: !base.ui.minimizeToTray } };
    const reply = await save(wanted, base);

    expect(reply.ok, reply.error).toBe(true);
    expect(getConfig().ui.minimizeToTray).toBe(!base.ui.minimizeToTray);
    expect(getConfig().multiAgent.recoverAgentTabs).toBe(false);
  });

  it('saves the idle page closer time, and keeps a newer one across an unrelated stale renderer save (#2303)', async () => {
    const base = defaultConfig();
    await saveConfig(base);
    const chosen = await save({ ...base, ui: { ...base.ui, idlePageCloseMinutes: 60 } }, base);
    expect(chosen.ok, chosen.error).toBe(true);
    expect(getConfig().ui.idlePageCloseMinutes).toBe(60);

    const stale = await save({ ...base, ui: { ...base.ui, minimizeToTray: !base.ui.minimizeToTray } }, base);
    expect(stale.ok, stale.error).toBe(true);
    expect(getConfig().ui.idlePageCloseMinutes).toBe(60);

    const { getLog } = await import('../src/main/logger.js');
    const before = getLog().filter(entry => entry.message.includes('idle page closer time')).length;
    const bad = await save({ ...base, ui: { ...base.ui, idlePageCloseMinutes: 5000 } }, base);
    expect(bad.ok).toBe(false);
    expect(getConfig().ui.idlePageCloseMinutes).toBe(60);
    const refusals = getLog().filter(entry => entry.message.includes('idle page closer time'));
    expect(refusals.length - before).toBe(1);
    expect(refusals.at(-1)!.message).toMatch(/refused.*0 to 1440.*unchanged/);
  });

  it('round-trips showTrayIcon through settings save and invokes syncTrayVisibility on change', async () => {
    let synced = 0;
    registerIpc(() => currentWindow as any, () => { quitToInstallCalls += 1; }, () => { synced += 1; });
    const base = defaultConfig();
    await saveConfig(base);
    expect(getConfig().ui.showTrayIcon).toBe(true);

    const changed = await save({ ...base, ui: { ...base.ui, showTrayIcon: false } }, base);
    expect(changed.ok).toBe(true);
    expect(getConfig().ui.showTrayIcon).toBe(false);
    expect(synced).toBe(1);

    const unchanged = await save({ ...base, ui: { ...base.ui, showTrayIcon: false } }, { ...base, ui: { ...base.ui, showTrayIcon: false } });
    expect(unchanged.ok).toBe(true);
    expect(synced).toBe(1);

    const restored = await save({ ...base, ui: { ...base.ui, showTrayIcon: true } }, { ...base, ui: { ...base.ui, showTrayIcon: false } });
    expect(restored.ok).toBe(true);
    expect(getConfig().ui.showTrayIcon).toBe(true);
    expect(synced).toBe(2);
  });
});

describe('root namespace invariants', () => {
  it('approves a dropped folder path exactly like the picker, and refuses a dropped file', async () => {
    const { promises: fs } = await import('node:fs');
    const path = await import('node:path');
    await saveConfig({ ...defaultConfig(), roots: [] });
    const folder = path.join(dir, 'dropped-project');
    await fs.mkdir(folder, { recursive: true });
    const file = path.join(dir, 'dropped-file.txt');
    await fs.writeFile(file, 'not a folder');
    const addPath = (payload: unknown): Promise<any> => handlers.get('roots:addPath')!(null, payload) as Promise<any>;

    const added = await addPath({ path: folder });
    expect(added.ok).toBe(true);
    expect(getConfig().roots.map((root) => root.name)).toEqual(['dropped-project']);

    // The drop zone is not a second, weaker approval path: the same validation applies.
    const refused = await addPath({ path: file });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/not a folder/i);
    expect((await addPath({ path: '' })).ok).toBe(false);
    expect(getConfig().roots).toHaveLength(1);
  });

  it('refuses a live rename into the reserved /skills namespace', async () => {
    const base = defaultConfig();
    await saveConfig({
      ...base,
      roots: [
        { name: 'project', path: 'C:\\Users\\example\\project' },
        { name: 'skills-folder', path: 'C:\\Users\\example\\skills-folder' }
      ]
    });

    const reply = await renameRoot({ name: 'project', newName: 'skills' });
    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/reserved/i);
    expect(getConfig().roots.map((root) => root.name)).toEqual(['project', 'skills-folder']);
  });

  it('moves live workspace bindings with a root rename and drops them with root removal', async () => {
    const base = defaultConfig();
    await saveConfig({
      ...base,
      roots: [{ name: 'project', path: 'C:\\Users\\example\\project' }]
    });
    setWorkspaceFor('chat:conv-root-change', {
      virtual: '/project/src',
      real: 'C:\\Users\\example\\project\\src'
    });

    const renamed = await renameRoot({ name: 'project', newName: 'repo' });
    expect(renamed.ok, renamed.error).toBe(true);
    expect(workspaceEntries()).toEqual([{ key: 'chat:conv-root-change', virtual: '/repo/src' }]);

    const removed = await removeRoot({ name: 'repo' });
    expect(removed.ok, removed.error).toBe(true);
    expect(workspaceEntries()).toEqual([]);
  });

  it('refuses stale root rename/remove requests instead of reporting a no-op as success', async () => {
    await saveConfig({ ...defaultConfig(), roots: [] });
    const renamed = await renameRoot({ name: 'gone', newName: 'other' });
    expect(renamed.ok).toBe(false);
    expect(renamed.error).toMatch(/not an approved folder/i);
    const removed = await removeRoot({ name: 'gone' });
    expect(removed.ok).toBe(false);
    expect(removed.error).toMatch(/not an approved folder/i);
  });
});

/** Exercise the real IPC policy for both Settings buttons and authored chat links. */
describe('Commit & PR', () => {
  it('remembers how far Commit goes, and keeps it through a settings save', async () => {
    expect(await handlers.get('projectCommit:flow')!(null, { flow: 'pr' })).toEqual({ ok: true, data: true });
    expect(getConfig().ui.commitFlow).toBe('pr');
    expect(((await handlers.get('projectCommit:flow')!(null, { flow: 'always' })) as { ok: boolean }).ok).toBe(false);
    expect(getConfig().ui.commitFlow).toBe('pr');
    // The Settings form does not own it; a save that changes something else carries it through.
    const base = getConfig();
    expect(await save({ ...base, ui: { ...base.ui, theme: base.ui.theme === 'light' ? 'dark' : 'light' } }, base)).toMatchObject({ ok: true });
    expect(getConfig().ui.commitFlow).toBe('pr');
  });

  // A well-formed request for a project that does not exist reaches the commit and is refused there;
  // each malformed one must be refused before, for its own field.
  const wellFormed = { projectId: '6f9619ff-8b86-4d01-b42d-00cf4fc964ff', message: 'x', paths: ['a.ts'], expectedToken: 'a'.repeat(64) };
  it.each([
    { expectedToken: 'short' },
    { paths: ['../outside.ts'] },
    { paths: ['src/../../outside.ts'] },
    { paths: ['C:\\Windows\\win.ini'] },
    { message: 'x'.repeat(10_001) },
    { amend: true }
  ])('refuses a commit request before Git runs: %o', async change => {
    const reached = (await handlers.get('projectCommit:commit')!(null, wellFormed)) as { ok: boolean; error: string };
    expect(reached.ok).toBe(false);
    const refused = (await handlers.get('projectCommit:commit')!(null, { ...wellFormed, ...change })) as { ok: boolean; error: string };
    expect(refused.ok).toBe(false);
    expect(refused.error).not.toBe(reached.error);
    if (change.paths) expect(refused.error).toBe('A path must stay inside the project.');
  });

  it('tells the window the remembered choice at once, so the next Commit opens with it', async () => {
    currentWindow = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn(), isDestroyed: () => false, webContents: { send: vi.fn() } };
    try {
      await handlers.get('projectCommit:flow')!(null, { flow: getConfig().ui.commitFlow === 'commit' ? 'pr' : 'commit' });
      const sent = vi.mocked(currentWindow.webContents.send).mock.calls.find(([channel]) => channel === 'state:changed');
      expect((sent?.[1] as { config: { ui: { commitFlow?: string } } } | undefined)?.config.ui.commitFlow).toBe(getConfig().ui.commitFlow);
    } finally {
      currentWindow = null;
    }
  });
});

describe('in-app feedback', () => {
  it("opens GitHub's form filled in, with the app's version, and says nothing was shortened", async () => {
    vi.mocked(app.getVersion).mockReturnValue('2.1.46');
    const reply = await handlers.get('feedback:openIssue')!(null, { kind: 'bug', what: 'The Stop button stays grey.', frequency: 'Sometimes' });
    expect(reply).toEqual({ ok: true, data: { trimmed: false } });
    const url = new URL(vi.mocked(shell.openExternal).mock.calls.at(-1)![0] as string);
    expect(url.origin + url.pathname).toBe('https://github.com/totec448-spec/chat-on-steroids/issues/new');
    expect(url.searchParams.get('template')).toBe('bug_report.yml');
    expect(url.searchParams.get('version')).toBe('2.1.46');
    expect(url.searchParams.get('operating_system')).toBeTruthy();
    expect(url.searchParams.get('frequency')).toBe('Sometimes');
  });

  it.each([
    { kind: 'bug', what: '   ' },
    // New features come as pull requests: the app opens no idea form (2026-11-01).
    { kind: 'idea', problem: 'p', proposal: 'q' },
    { kind: 'bug', what: 'x', template: 'blank.yml' },
    { kind: 'bug', what: 'x', frequency: 'Always' },
    { kind: 'bug', what: 'x'.repeat(4001) },
    { kind: 'other', what: 'x' }
  ])('opens nothing for a report the form cannot take: %o', async report => {
    const before = vi.mocked(shell.openExternal).mock.calls.length;
    expect(((await handlers.get('feedback:openIssue')!(null, report)) as { ok: boolean }).ok).toBe(false);
    expect(vi.mocked(shell.openExternal).mock.calls.length).toBe(before);
  });
});

describe('every link the window offers', () => {
  it('is one link:open will actually open', async () => {
    const { promises: fs } = await import('node:fs');
    const path = await import('node:path');
    const html = await fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'index.html'), 'utf8');

    const offered = [...html.matchAll(/data-link="([^"]+)"/g)].map((match) => match[1]!);
    expect(offered.length, 'the markup offers no links at all — has data-link been renamed?').toBeGreaterThan(0);

    for (const url of offered) expect(await handlers.get('link:open')!(null, { url })).toEqual({ ok: true, data: true });
  });

  it('opens the OpenRouter key page the goal loop sends people to', async () => {
    const open = handlers.get('link:open')!;
    expect(await open(null, { url: 'https://openrouter.ai/settings/keys' })).toEqual({ ok: true, data: true });
    expect(await open(null, { url: 'https://example.com/reference#section' })).toEqual({ ok: true, data: true });
  });

  it.each(['https://example.com/path?q=hello', 'http://localhost:3000/', 'mailto:person@example.com?subject=Hello'])(
    'opens an authored external link: %s', async url => {
      expect(await handlers.get('link:open')!(null, { url })).toEqual({ ok: true, data: true });
      expect(shell.openExternal).toHaveBeenLastCalledWith(url);
    }
  );
  it.each(['javascript:alert(1)', 'data:text/html,hi', 'file:///C:/secret', 'ms-settings:privacy',
    'x-apple.systempreferences:unapproved', 'https://user:password@example.com/', '//example.com/',
    'https:example.com', 'https://example.com/\nfoo', 'mailto:a@example.com?body=%0Ainjected', 'https://example.com/\\path'])(
    'refuses unsafe authored link: %s', async url => {
    const before = vi.mocked(shell.openExternal).mock.calls.length;
    const refused = (await handlers.get('link:open')!(null, { url })) as { ok: boolean; error: string };
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/not allowed/i);
    expect(vi.mocked(shell.openExternal).mock.calls.length).toBe(before);
  });

  it("opens Setup's ChatGPT and OpenAI pages in the CoS browser when it is the chosen browser", async () => {
    const original = getConfig();
    const url = 'https://platform.openai.com/settings/organization/tunnels';
    try {
      await saveConfig({ ...original, ui: { ...original.ui, chatBrowser: 'cos' } });
      vi.mocked(openInPreferredBrowser).mockClear();
      vi.mocked(shell.openExternal).mockClear();
      expect(await handlers.get('link:open')!(null, { url })).toEqual({ ok: true, data: true });
      expect(openInPreferredBrowser).toHaveBeenCalledWith(url, { reveal: true });
      expect(shell.openExternal).not.toHaveBeenCalled();
      // "Open in another browser" beside it: the same page in the system's own browser.
      vi.mocked(openInPreferredBrowser).mockClear();
      expect(await handlers.get('link:open')!(null, { url, external: true })).toEqual({ ok: true, data: true });
      expect(shell.openExternal).toHaveBeenLastCalledWith(url);
      expect(openInPreferredBrowser).not.toHaveBeenCalled();
      // Every other site still leaves for the system browser.
      await handlers.get('link:open')!(null, { url: 'https://openrouter.ai/settings/keys' });
      expect(shell.openExternal).toHaveBeenCalledWith('https://openrouter.ai/settings/keys');

      await saveConfig({ ...original, ui: { ...original.ui, chatBrowser: 'chrome' } });
      vi.mocked(openInPreferredBrowser).mockClear();
      await handlers.get('link:open')!(null, { url });
      expect(shell.openExternal).toHaveBeenLastCalledWith(url);
      expect(openInPreferredBrowser).not.toHaveBeenCalled();
    } finally {
      await saveConfig(original);
    }
  });

  it("hands Setup's extensions address over by clipboard, because browsers ignore their own pages from outside", async () => {
    const { clipboard } = await import('electron');
    const write = vi.spyOn(clipboard, 'writeText');
    try {
      for (const browser of ['chrome', 'edge', 'brave'] as const) {
        write.mockClear();
        vi.mocked(openInPreferredBrowser).mockClear();
        expect(await handlers.get('browser:setupOpen')!(null, { browser, page: 'extensions' })).toEqual({ ok: true, data: true });
        expect(write).toHaveBeenCalledWith(`${browser}://extensions`);
        // Only a blank tab to paste into: the browser would open its internal page as a new tab instead.
        expect(openInPreferredBrowser).toHaveBeenCalledWith('about:blank', { browser, reveal: true });
      }
      // A copy that fails is reported, and no browser comes up for an address that is not there.
      write.mockClear();
      vi.mocked(openInPreferredBrowser).mockClear();
      write.mockRejectedValueOnce(new Error('clipboard unavailable') as never);
      expect(await handlers.get('browser:setupOpen')!(null, { browser: 'chrome', page: 'extensions' })).toMatchObject({ ok: false });
      expect(openInPreferredBrowser).not.toHaveBeenCalled();
      write.mockClear();
      vi.mocked(openInPreferredBrowser).mockClear();
      await handlers.get('browser:setupOpen')!(null, { browser: 'edge', page: 'chatgpt' });
      expect(openInPreferredBrowser).toHaveBeenCalledWith('https://chatgpt.com/', { browser: 'edge', reveal: true });
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it('serializes non-Error throws into a real IPC error string', async () => {
    vi.mocked(shell.openExternal).mockRejectedValueOnce('Windows shell refused the request');
    const reply = (await handlers.get('link:open')!(null, {
      url: 'https://openrouter.ai/settings/keys'
    })) as { ok: boolean; error?: string };
    expect(reply).toEqual({ ok: false, error: 'Windows shell refused the request' });
  });
});

/**
 * The Install button, from the renderer's side of the wire.
 *
 * There is one thing to be sure of here: a press with nothing staged must not quit the app. The
 * button exists because this app is closed to the tray and a quit is rare and deliberate, so a
 * press that closed the window and installed nothing would be worse than no button at all.
 */
describe('installing a downloaded update on request', () => {
  it('reports the failed app check after requesting the running connectors without quitting or changing settings', async () => {
    const updater = await import('../src/main/update.js');
    const connections = await import('../src/main/connection.js');
    const refresh = await import('../src/main/plugin-refresh.js');
    const connected = vi.spyOn(connections, 'connect').mockResolvedValue(undefined);
    const requested = vi.spyOn(refresh, 'requestPluginRefreshes').mockResolvedValue(undefined);
    const checked = vi.spyOn(updater, 'checkForUpdates').mockResolvedValue(undefined);
    const status = vi.spyOn(updater, 'updateStatus').mockReturnValue({ current: '2.1.31', latest: null, stage: 'failed', checkedAt: null, error: 'Network unavailable' });
    const before = structuredClone(getConfig()), quits = quitToInstallCalls;
    try {
      const reply = await handlers.get('update:all')!(null, undefined);
      expect(reply).toEqual({ ok: false, error: 'Network unavailable' });
      expect(checked).toHaveBeenCalledTimes(1);
      expect(connected).toHaveBeenCalledTimes(1);
      expect(requested).toHaveBeenCalledWith('2.1.31', expect.arrayContaining(['core']));
      expect(quitToInstallCalls).toBe(quits); expect(getConfig()).toEqual(before);
    } finally { checked.mockRestore(); status.mockRestore(); connected.mockRestore(); requested.mockRestore(); }
  });
  it.each([
    ['unapproved', undefined], ['other-version', '98.0.0'], ['approve', '99.0.0'], ['changed-installer', '99.0.0']
  ] as const)('restarts only for the version the app approved: %s', async (outcome, approved) => {
    // The question is asked in the app's own dialog; the window calls again with that version.
    const updater = await import('../src/main/update.js');
    const refresh = await import('../src/main/plugin-refresh.js');
    const checked = vi.spyOn(updater, 'checkForUpdates').mockResolvedValue(undefined);
    const status = vi.spyOn(updater, 'updateStatus').mockReturnValue({ current: '2.1.35', latest: '99.0.0', stage: 'ready', checkedAt: 1, error: null });
    const marked = vi.spyOn(updater, 'markInstallOnQuit').mockReturnValue(outcome !== 'changed-installer');
    const requested = vi.spyOn(refresh, 'requestPluginRefreshes').mockResolvedValue(undefined);
    const quits = quitToInstallCalls;
    try {
      const reply = await handlers.get('update:all')!(null, approved);
      expect(dialog.showMessageBox).not.toHaveBeenCalled();
      if (outcome === 'unapproved' || outcome === 'other-version') {
        expect(reply).toEqual({ ok: true, data: 'confirm' });
        expect(requested).not.toHaveBeenCalled(); expect(marked).not.toHaveBeenCalled(); expect(quitToInstallCalls).toBe(quits);
      } else {
        expect(marked).toHaveBeenCalledExactlyOnceWith('99.0.0');
        if (outcome === 'approve') {
          expect(reply).toEqual({ ok: true, data: 'restarting' }); expect(quitToInstallCalls).toBe(quits + 1);
        } else {
          expect(reply).toMatchObject({ ok: false }); expect(quitToInstallCalls).toBe(quits);
        }
      }
    } finally {
      checked.mockRestore(); status.mockRestore(); marked.mockRestore(); requested.mockRestore();
    }
  });
  it('refuses, and does not quit, when nothing has been downloaded', async () => {
    const before = quitToInstallCalls;
    const reply = (await handlers.get('update:install')!(null, undefined)) as { ok: boolean; error: string };
    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/no downloaded update/i);
    expect(quitToInstallCalls).toBe(before);
  });
});

/**
 * OpenRouter publishes twelve ids that begin with `~` — `~deepseek/deepseek-v4-flash-latest`
 * and its siblings — and they are aliases that always resolve to the newest model in a
 * family. The picker lists them because the catalogue does, so a validator that refused the
 * `~` made the one kind of entry most worth choosing the one kind that could not be saved:
 * the click reported an error and the model in use silently stayed where it was.
 */
describe('the goal model id', () => {
  const withModel = (model: string) => ({ ...settings({ record: false, multiAgent: false }), goal: { ...defaultConfig().goal, model } });

  it('accepts the family aliases OpenRouter marks with a tilde', async () => {
    const reply = await save(withModel('~z-ai/glm-latest'));
    expect(reply.ok, reply.error).toBe(true);
    expect(getConfig().goal.model).toBe('~z-ai/glm-latest');
  });

  it('still accepts an ordinary pinned id, with or without a variant suffix', async () => {
    expect((await save(withModel('deepseek/deepseek-v4-flash-0731'))).ok).toBe(true);
    expect((await save(withModel('openai/gpt-5.2-mini:nitro'))).ok).toBe(true);
  });

  it('refuses something that is not a model id at all', async () => {
    const reply = await save(withModel('not a model'));
    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/vendor\/model/);
  });

  /** The shipped default is one of those aliases, so it has to survive its own validator. */
  it('accepts the default this app ships with', async () => {
    const reply = await save(settings({ record: false, multiAgent: false }));
    expect(reply.ok, reply.error).toBe(true);
    expect(getConfig().goal.model).toBe(defaultConfig().goal.model);
  });

  it('accepts a bare endpoint id while custom and stores the base URL verbatim', async () => {
    const patch = {
      ...settings({ record: false, multiAgent: false }),
      goal: {
        ...defaultConfig().goal,
        provider: { kind: 'custom' as const, baseUrl: 'http://localhost:11434/v1/' },
        model: 'llama3.1'
      }
    };
    const reply = await save(patch);
    expect(reply.ok, reply.error).toBe(true);
    expect(getConfig().goal.provider).toEqual({ kind: 'custom', baseUrl: 'http://localhost:11434/v1/' });
    expect(getConfig().goal.model).toBe('llama3.1');
  });

  it('still refuses a bare id while on OpenRouter, and an unknown provider kind', async () => {
    const custom = {
      ...settings({ record: false, multiAgent: false }),
      goal: {
        ...defaultConfig().goal,
        provider: { kind: 'custom' as const, baseUrl: 'http://localhost:11434/v1' },
        model: 'llama3.1'
      }
    };
    // Same model, OpenRouter provider: the vendor/model shape still applies.
    const openrouter = {
      ...custom,
      goal: { ...custom.goal, provider: { kind: 'openrouter' as const, baseUrl: '' } }
    };
    expect((await save(openrouter)).ok).toBe(false);
    const unknown = {
      ...custom,
      goal: { ...custom.goal, provider: { kind: 'own' as never, baseUrl: '' } }
    };
    expect((await save(unknown)).ok).toBe(false);
  });
});

describe('the custom provider key slot', () => {
  const storeSecret = (payload: unknown): Promise<any> =>
    handlers.get('secret:set')!(null, payload) as Promise<any>;

  it('stores a custom key in its own slot and refuses an unnamed one', async () => {
    const prior = await handlers.get('state:get')!(null, undefined) as any;
    const stored = await storeSecret({ value: 'sk-custom-1', key: 'customProviderApiKey' });
    expect(stored.ok, stored.error).toBe(true);
    expect(stored.data.hasCustomProviderKey).toBe(true);
    // The OpenRouter slot is untouched: naming is exact, never a shared bucket.
    expect(stored.data.hasGoalKey).toBe(prior.data.hasGoalKey);
    const cleared = await storeSecret({ value: '', key: 'customProviderApiKey' });
    expect(cleared.ok).toBe(true);
    expect(cleared.data.hasCustomProviderKey).toBe(false);
    const refused = await storeSecret({ value: 'x', key: 'nobodyDefinedThis' });
    expect(refused.ok).toBe(false);
  });
});

describe('the editable goal system prompt', () => {
  it('stores a deliberate custom prompt', async () => {
    const prompt = 'Only continue explicit missing work. Return NO_REPLY when ChatGPT says done.';
    const base = settings({ record: false, multiAgent: false });
    const reply = await save({ ...base, goal: { ...base.goal, prompt } });
    expect(reply.ok, reply.error).toBe(true);
    expect(getConfig().goal.prompt).toBe(prompt);
  });

  it('refuses blank and unbounded prompts at the renderer boundary', async () => {
    const base = settings({ record: false, multiAgent: false });
    expect((await save({ ...base, goal: { ...base.goal, prompt: '   ' } })).ok).toBe(false);
    expect((await save({ ...base, goal: { ...base.goal, prompt: 'x'.repeat(20_001) } })).ok).toBe(false);
  });

  /**
   * The driver prompt crosses the same boundary as the gate, so it needs the same guards.
   * It used to be a source constant no renderer could reach; now that it is editable, a
   * blank or unbounded value has to be refused here rather than reaching the goal loop.
   */
  it('stores the goal driver prompt and holds it to the same bounds', async () => {
    const objectivePrompt = 'Drive to the goal. NO_REPLY once it is reached.';
    const base = settings({ record: false, multiAgent: false });
    const reply = await save({ ...base, goal: { ...base.goal, objectivePrompt } });
    expect(reply.ok, reply.error).toBe(true);
    expect(getConfig().goal.objectivePrompt).toBe(objectivePrompt);

    expect((await save({ ...base, goal: { ...base.goal, objectivePrompt: '   ' } })).ok).toBe(false);
    expect(
      (await save({ ...base, goal: { ...base.goal, objectivePrompt: 'x'.repeat(20_001) } })).ok
    ).toBe(false);
  });
});

describe('session IPC contracts', () => {
  it('projects absent live activity without persisting the runtime deadline', async () => {
    const { observeSessionModel, getSession } = await import('../src/main/session/store.js');
    const pro = await createSession({ title: 'Idle Pro', conversationId: 'idle-pro-projection' });
    const sol = await createSession({ title: 'Idle Sol', conversationId: 'idle-sol-projection' });
    await observeSessionModel(pro.id, pro.conversationId!, 'gpt-6', Date.now(), 'pro');
    await observeSessionModel(sol.id, sol.conversationId!, 'gpt-5.6', Date.now(), 'medium');
    const reply = await sessionList();
    expect(reply.ok, reply.error).toBe(true);
    expect(reply.data.sessions.find((row: any) => row.id === pro.id).activityExpiresAt).toBeNull();
    expect(reply.data.sessions.find((row: any) => row.id === sol.id).activityExpiresAt).toBeNull();
    expect(await getSession(pro.id)).not.toHaveProperty('activityExpiresAt');
  });

  it('keeps total as the whole session size on an explicit event page', async () => {
    const session = await createSession({ title: 'paged IPC total', conversationId: null });
    for (let index = 0; index < 5; index++) {
      await appendEvent(session.id, {
        time: 10_000 + index,
        source: 'app',
        kind: 'note',
        message: { text: `note-${index}`, truncated: false, chars: 6 }
      });
    }

    const reply = await sessionEvents({ id: session.id, from: 3, limit: 2 });
    expect(reply.ok, reply.error).toBe(true);
    expect(reply.data.events).toHaveLength(2);
    expect(reply.data.total).toBe(5);
  });

  it('does not send pressure rows for sessions it already omitted from the capped list', async () => {
    for (let index = 0; index < 61; index++) {
      await createSession({ title: `list cap ${index}`, conversationId: null });
    }
    const reply = await sessionList();
    expect(reply.ok, reply.error).toBe(true);
    expect(reply.data.sessions).toHaveLength(60);
    expect(reply.data.pressure).toHaveLength(60);
    expect(new Set(reply.data.pressure.map((entry: { id: string }) => entry.id))).toEqual(
      new Set(reply.data.sessions.map((entry: { id: string }) => entry.id))
    );
  });

  it('projects compaction pressure from the current chat context, not session lifetime history', async () => {
    const chatA = 'aaaaaaaa-1111-2222-3333-444444444444';
    const chatB = 'bbbbbbbb-1111-2222-3333-444444444444';
    const session = await createSession({ title: 'reset context pressure', conversationId: chatA });
    await appendEvent(session.id, {
      time: Date.now(),
      source: 'app',
      kind: 'note',
      message: { text: 'x'.repeat(8_000), truncated: false, chars: 8_000 }
    });
    expect(await rebindSession(session.id, chatA, chatB)).toBe(true);

    const reply = await sessionList();
    const listed = reply.data.sessions.find((entry: { id: string }) => entry.id === session.id);
    const pressure = reply.data.pressure.find((entry: { id: string }) => entry.id === session.id);
    expect(listed.estimatedTokens).toBeGreaterThan(0);
    expect(listed.contextTokens).toBe(0);
    expect(pressure.estimated).toBe(0);
    expect(pressure.level).toBe('ok');
  });

  it('blocks and releases the stored conversation, and never a renderer-supplied one', async () => {
    const { isChatBlocked, resetBlockedChatsForTests } = await import('../src/main/session/blocked-chats.js');
    resetBlockedChatsForTests();
    const conversationId = 'aaaaaaaa-1111-2222-3333-444444444444';
    const session = await createSession({ title: 'rogue chat', conversationId });

    const blocked = (await handlers.get('sessions:block')!(null, { id: session.id, blocked: true })) as any;
    expect(blocked.ok, blocked.error).toBe(true);
    expect(blocked.data).toEqual([conversationId]);
    expect(isChatBlocked(conversationId)).toBe(true);

    const released = (await handlers.get('sessions:block')!(null, { id: session.id, blocked: false })) as any;
    expect(released.ok, released.error).toBe(true);
    expect(released.data).toEqual([]);
    expect(isChatBlocked(conversationId)).toBe(false);

    // The renderer names a session; it can neither name a conversation nor block a session
    // that has none — the same boundary `sessions:openChat` holds.
    const unattributed = await createSession({ title: 'no conversation', conversationId: null });
    const refused = (await handlers.get('sessions:block')!(null, { id: unattributed.id, blocked: true })) as any;
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/no valid ChatGPT conversation/i);
    resetBlockedChatsForTests();
  });

  it('trusts and untrusts only the stored conversation for strict allowlisting', async () => {
    const { isChatTrusted, resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
    resetTrustedChatsForTests();
    const conversationId = 'dddddddd-1111-2222-3333-444444444444';
    const session = await createSession({ title: 'trusted chat', conversationId });

    const trusted = (await handlers.get('sessions:trust')!(null, {
      id: session.id, expectedConversationId: conversationId, trusted: true
    })) as any;
    expect(trusted.ok, trusted.error).toBe(true);
    expect(trusted.data).toEqual([conversationId]);
    expect(isChatTrusted(conversationId)).toBe(true);

    const untrusted = (await handlers.get('sessions:trust')!(null, {
      id: session.id, expectedConversationId: conversationId, trusted: false
    })) as any;
    expect(untrusted.ok, untrusted.error).toBe(true);
    expect(untrusted.data).toEqual([]);
    expect(isChatTrusted(conversationId)).toBe(false);

    const unattributed = await createSession({ title: 'no conversation to trust', conversationId: null });
    const refused = (await handlers.get('sessions:trust')!(null, {
      id: unattributed.id, expectedConversationId: conversationId, trusted: true
    })) as any;
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/no valid ChatGPT conversation/i);
    resetTrustedChatsForTests();
  });

  it('refuses direct worker Trust while allowing its prime and stale worker Untrust cleanup', async () => {
    const { isChatTrusted, resetTrustedChatsForTests, setChatTrusted } = await import('../src/main/session/trusted-chats.js');
    resetTrustedChatsForTests();
    const primeConversationId = 'strict-prime-ipc-owner';
    const workerConversationId = 'strict-worker-ipc-owned';
    const primeSession = await createSession({ title: 'strict prime owner', conversationId: primeConversationId });
    const run = spawn({ caller: { conversationId: primeConversationId }, workers: [{ task: 'owned work' }] });
    expect(bindConversation('worker-1', workerConversationId, run.runId)).toBe(true);
    const workerSession = await createSession({
      title: 'strict owned worker',
      conversationId: workerConversationId,
      origin: { kind: 'worker', fromSessionId: primeSession.id, agentId: 'worker-1', task: 'owned work' }
    });

    try {
      const workerTrust = (await handlers.get('sessions:trust')!(null, {
        id: workerSession.id, expectedConversationId: workerConversationId, trusted: true
      })) as any;
      expect(workerTrust.ok).toBe(false);
      expect(workerTrust.error).toMatch(/worker chats cannot be trusted directly/i);
      expect(isChatTrusted(workerConversationId)).toBe(false);

      const primeTrust = (await handlers.get('sessions:trust')!(null, {
        id: primeSession.id, expectedConversationId: primeConversationId, trusted: true
      })) as any;
      expect(primeTrust.ok, primeTrust.error).toBe(true);
      expect(isChatTrusted(primeConversationId)).toBe(true);

      // A pre-fix durable worker bit is not authority anymore, but Untrust must remain usable to
      // clean it up rather than trapping stale state behind the new guard.
      await setChatTrusted(workerConversationId, true);
      const cleanup = (await handlers.get('sessions:trust')!(null, {
        id: workerSession.id, expectedConversationId: workerConversationId, trusted: false
      })) as any;
      expect(cleanup.ok, cleanup.error).toBe(true);
      expect(isChatTrusted(workerConversationId)).toBe(false);
    } finally {
      resetTrustedChatsForTests();
    }
  });

  it('refuses direct Trust for durable worker identity after broker ownership is gone', async () => {
    const { isChatTrusted, resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
    resetTrustedChatsForTests();
    const workerConversationId = 'strict-worker-durable-only';
    const workerSession = await createSession({
      title: 'durable worker without retained broker owner',
      conversationId: workerConversationId,
      origin: { kind: 'worker', fromSessionId: null, agentId: 'worker-7', task: 'old retained work' }
    });

    const refused = (await handlers.get('sessions:trust')!(null, {
      id: workerSession.id, expectedConversationId: workerConversationId, trusted: true
    })) as any;
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/worker chats cannot be trusted directly/i);
    expect(isChatTrusted(workerConversationId)).toBe(false);
    resetTrustedChatsForTests();
  });

  it('refuses stale trust intent after Compact & Resume rebinds the same session to a new chat', async () => {
    const { isChatTrusted, resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
    resetTrustedChatsForTests();
    const chatA = '11111111-aaaa-bbbb-cccc-111111111111';
    const chatB = '22222222-aaaa-bbbb-cccc-222222222222';
    const session = await createSession({ title: 'rebound trust', conversationId: chatA });
    expect(await rebindSession(session.id, chatA, chatB)).toBe(true);

    const stale = (await handlers.get('sessions:trust')!(null, {
      id: session.id, expectedConversationId: chatA, trusted: true
    })) as any;
    expect(stale.ok).toBe(false);
    expect(stale.error).toMatch(/moved to another ChatGPT conversation/i);
    expect(isChatTrusted(chatA)).toBe(false);
    expect(isChatTrusted(chatB)).toBe(false);

    const current = (await handlers.get('sessions:trust')!(null, {
      id: session.id, expectedConversationId: chatB, trusted: true
    })) as any;
    expect(current.ok, current.error).toBe(true);
    expect(isChatTrusted(chatB)).toBe(true);
    resetTrustedChatsForTests();
  });

  it('serializes Trust with Compact & Resume so an in-flight stale A action cannot authorize B', async () => {
    const { isChatTrusted, resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
    resetTrustedChatsForTests();
    const chatA = '12121212-aaaa-bbbb-cccc-121212121212';
    const chatB = '34343434-aaaa-bbbb-cccc-343434343434';
    const session = await createSession({ title: 'trust raced with resume', conversationId: chatA });
    const gate = faultGate();
    const originalRename = fs.rename.bind(fs);
    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args: Parameters<typeof fs.rename>) => {
      await gate.hold();
      return originalRename(...args);
    });
    try {
      const moving = rebindSession(session.id, chatA, chatB, 'handoff-trust-race-0001');
      await gate.entered;
      let trustSettled = false;
      const trusting = (handlers.get('sessions:trust')!(null, {
        id: session.id, expectedConversationId: chatA, trusted: true
      }) as Promise<any>).then((result) => { trustSettled = true; return result; });
      await Promise.resolve();
      expect(trustSettled).toBe(false);

      gate.release();
      expect(await moving).toBe(true);
      const stale = await trusting;
      expect(stale.ok).toBe(false);
      expect(stale.error).toMatch(/moved to another ChatGPT conversation/i);
      expect(isChatTrusted(chatA)).toBe(false);
      expect(isChatTrusted(chatB)).toBe(false);
    } finally {
      gate.release();
      rename.mockRestore();
      resetTrustedChatsForTests();
    }
  });

  it('Untrust on the current resumed row revokes the explicit source instead of leaving inherited authority', async () => {
    const { isChatTrusted, resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
    const { conversationAccessRefusal } = await import('../src/main/session/conversation-access.js');
    resetTrustedChatsForTests();
    const chatA = '33333333-aaaa-bbbb-cccc-333333333333';
    const chatB = '44444444-aaaa-bbbb-cccc-444444444444';
    const session = await createSession({ title: 'inherited resumed trust', conversationId: chatA });
    getConfig().multiAgent.strictChatAllowlist = true;
    try {
      const trustA = (await handlers.get('sessions:trust')!(null, {
        id: session.id, expectedConversationId: chatA, trusted: true
      })) as any;
      expect(trustA.ok, trustA.error).toBe(true);
      expect(await rebindSession(session.id, chatA, chatB, 'handoff-resume-trust-0001')).toBe(true);
      expect(await conversationAccessRefusal(chatB)).toBeNull();
      expect(isChatTrusted(chatA)).toBe(true);
      expect(isChatTrusted(chatB)).toBe(false);

      const untrustB = (await handlers.get('sessions:trust')!(null, {
        id: session.id, expectedConversationId: chatB, trusted: false
      })) as any;
      expect(untrustB.ok, untrustB.error).toBe(true);
      expect(untrustB.data).toEqual([]);
      expect(isChatTrusted(chatA)).toBe(false);
      expect(isChatTrusted(chatB)).toBe(false);
      expect(await conversationAccessRefusal(chatB)).toMatch(/^CHAT_NOT_TRUSTED:/);
    } finally {
      getConfig().multiAgent.strictChatAllowlist = false;
      resetTrustedChatsForTests();
    }
  });

  it('Release on the current resumed row clears a blocking source without removing its Trust', async () => {
    const { isChatBlocked, resetBlockedChatsForTests } = await import('../src/main/session/blocked-chats.js');
    const { isChatTrusted, resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
    const { conversationAccessRefusal } = await import('../src/main/session/conversation-access.js');
    resetBlockedChatsForTests();
    resetTrustedChatsForTests();
    const chatA = '77777777-aaaa-bbbb-cccc-777777777777';
    const chatB = '88888888-aaaa-bbbb-cccc-888888888888';
    const session = await createSession({ title: 'blocked resumed source', conversationId: chatA });
    getConfig().multiAgent.strictChatAllowlist = true;
    try {
      expect(((await handlers.get('sessions:trust')!(null, {
        id: session.id, expectedConversationId: chatA, trusted: true
      })) as any).ok).toBe(true);
      expect(((await handlers.get('sessions:block')!(null, { id: session.id, blocked: true })) as any).ok).toBe(true);
      expect(await rebindSession(session.id, chatA, chatB, 'handoff-release-block-0001')).toBe(true);
      expect(await conversationAccessRefusal(chatB)).toMatch(/^CHAT_NOT_TRUSTED:/);

      const released = (await handlers.get('sessions:block')!(null, { id: session.id, blocked: false })) as any;
      expect(released.ok, released.error).toBe(true);
      expect(isChatBlocked(chatA)).toBe(false);
      expect(isChatBlocked(chatB)).toBe(false);
      expect(isChatTrusted(chatA)).toBe(true);
      expect(await conversationAccessRefusal(chatB)).toBeNull();
    } finally {
      getConfig().multiAgent.strictChatAllowlist = false;
      resetBlockedChatsForTests();
      resetTrustedChatsForTests();
    }
  });

  // CodeRabbit on #2079: the app's record of a chat's latest automatic message goes with the chat.
  it("removes a deleted chat's own-sent record and keeps other chats' records", async () => {
    const outbox = await import('../src/main/session/input.js');
    const conversationId = 'cccccccc-1111-2222-3333-444444444444', other = 'dddddddd-1111-2222-3333-444444444444';
    const session = await createSession({ title: 'own-sent then deleted', conversationId });
    await writeDurableNow('own-sent-receipts', [
      { conversationId, text: 'Scheduled: the person\'s own words', messageId: 'deleted-chat-message', at: Date.now() },
      { conversationId: other, text: 'Continue the task', messageId: 'other-chat-message', at: Date.now() }
    ]);
    outbox.resetInputForTests();
    expect(await outbox.ownSentResidue(conversationId)).toHaveLength(1);
    const deleted = (await handlers.get('sessions:delete')!(null, { id: session.id })) as any;
    expect(deleted.ok, deleted.error).toBe(true);
    expect(await outbox.ownSentResidue(conversationId)).toEqual([]);
    expect(await outbox.ownSentResidue(other)).toEqual([{ text: 'Continue the task', messageId: 'other-chat-message' }]);
    // On disk before the delete answered, not on a later timer (CodeRabbit on #2079).
    expect(((await readDurable('own-sent-receipts')) as any).receipts.map((row: any) => row.messageId)).toEqual(['other-chat-message']);
    // Saved that way: a restart does not bring it back.
    await flushDurable();
    outbox.resetInputForTests();
    expect(await outbox.ownSentResidue(conversationId)).toEqual([]);
  });

  it('releases a block when the row that carries its button is deleted', async () => {
    const { isChatBlocked, resetBlockedChatsForTests } = await import('../src/main/session/blocked-chats.js');
    resetBlockedChatsForTests();
    const conversationId = 'bbbbbbbb-1111-2222-3333-444444444444';
    const session = await createSession({ title: 'blocked then deleted', conversationId });
    await handlers.get('sessions:block')!(null, { id: session.id, blocked: true });
    expect(isChatBlocked(conversationId)).toBe(true);

    const deleted = (await handlers.get('sessions:delete')!(null, { id: session.id })) as any;
    expect(deleted.ok, deleted.error).toBe(true);
    // Otherwise the conversation stays refused with nothing left in the app to release it.
    expect(isChatBlocked(conversationId)).toBe(false);
  });

  it('removes trust when the row that carries its button is deleted', async () => {
    const { isChatTrusted, resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
    resetTrustedChatsForTests();
    const conversationId = 'eeeeeeee-1111-2222-3333-444444444444';
    const session = await createSession({ title: 'trusted then deleted', conversationId });
    await handlers.get('sessions:trust')!(null, {
      id: session.id, expectedConversationId: conversationId, trusted: true
    });
    expect(isChatTrusted(conversationId)).toBe(true);

    const deleted = (await handlers.get('sessions:delete')!(null, { id: session.id })) as any;
    expect(deleted.ok, deleted.error).toBe(true);
    expect(isChatTrusted(conversationId)).toBe(false);
    resetTrustedChatsForTests();
  });

  it('deleting a resumed row atomically revokes hidden explicit source trust', async () => {
    const { isChatTrusted, resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
    const { conversationAccessRefusal } = await import('../src/main/session/conversation-access.js');
    resetTrustedChatsForTests();
    const chatA = '55555555-aaaa-bbbb-cccc-555555555555';
    const chatB = '66666666-aaaa-bbbb-cccc-666666666666';
    const session = await createSession({ title: 'resumed trust deleted', conversationId: chatA });
    getConfig().multiAgent.strictChatAllowlist = true;
    try {
      const trusted = (await handlers.get('sessions:trust')!(null, {
        id: session.id, expectedConversationId: chatA, trusted: true
      })) as any;
      expect(trusted.ok, trusted.error).toBe(true);
      expect(await rebindSession(session.id, chatA, chatB, 'handoff-delete-trust-0001')).toBe(true);
      expect(await conversationAccessRefusal(chatB)).toBeNull();

      const deleted = (await handlers.get('sessions:delete')!(null, { id: session.id })) as any;
      expect(deleted.ok, deleted.error).toBe(true);
      expect(isChatTrusted(chatA)).toBe(false);
      expect(isChatTrusted(chatB)).toBe(false);

      await createSession({ title: 'old source returned', conversationId: chatA });
      expect(await conversationAccessRefusal(chatA)).toMatch(/^CHAT_NOT_TRUSTED:/);
    } finally {
      getConfig().multiAgent.strictChatAllowlist = false;
      resetTrustedChatsForTests();
    }
  });

  it('deleting a resumed row releases a hidden committed source Block', async () => {
    const { isChatBlocked, resetBlockedChatsForTests } = await import('../src/main/session/blocked-chats.js');
    resetBlockedChatsForTests();
    const chatA = '99999999-aaaa-bbbb-cccc-999999999999';
    const chatB = 'aaaaaaaa-aaaa-bbbb-cccc-aaaaaaaaaaaa';
    const session = await createSession({ title: 'resumed source block deleted', conversationId: chatA });
    try {
      expect(((await handlers.get('sessions:block')!(null, { id: session.id, blocked: true })) as any).ok).toBe(true);
      expect(isChatBlocked(chatA)).toBe(true);
      expect(await rebindSession(session.id, chatA, chatB, 'handoff-delete-block-0001')).toBe(true);

      const deleted = (await handlers.get('sessions:delete')!(null, { id: session.id })) as any;
      expect(deleted.ok, deleted.error).toBe(true);
      expect(isChatBlocked(chatA)).toBe(false);
      expect(isChatBlocked(chatB)).toBe(false);
    } finally {
      resetBlockedChatsForTests();
    }
  });

  it('preserves the session, Block and Trust when durable trust revocation fails during delete', async () => {
    const { isChatBlocked, resetBlockedChatsForTests } = await import('../src/main/session/blocked-chats.js');
    const { isChatTrusted, resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
    resetBlockedChatsForTests();
    resetTrustedChatsForTests();
    const conversationId = 'abababab-1111-2222-3333-444444444444';
    const session = await createSession({ title: 'policy survives failed delete', conversationId });
    await handlers.get('sessions:trust')!(null, {
      id: session.id, expectedConversationId: conversationId, trusted: true
    });
    await handlers.get('sessions:block')!(null, { id: session.id, blocked: true });
    expect(isChatTrusted(conversationId)).toBe(true);
    expect(isChatBlocked(conversationId)).toBe(true);

    // Block saves on a short delay. Settle it first, and fail only the trust file's save: a
    // one-shot failure on whatever renames next went to a late Block save on slow runners.
    await flushDurable();
    const realRename = fs.rename.bind(fs);
    let failed = false;
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!failed && String(to).includes('trusted-chats')) {
        failed = true;
        throw Object.assign(new Error('simulated trust revoke failure'), { code: 'EIO' });
      }
      return realRename(from, to);
    });
    try {
      const deleted = (await handlers.get('sessions:delete')!(null, { id: session.id })) as any;
      expect(deleted.ok).toBe(false);
      expect(deleted.error).toMatch(/simulated trust revoke failure/i);
      expect(isChatTrusted(conversationId)).toBe(true);
      expect(isChatBlocked(conversationId)).toBe(true);
      expect(await getSession(session.id)).not.toBeNull();
      await flushDurable();
    } finally {
      rename.mockRestore();
      resetBlockedChatsForTests();
      resetTrustedChatsForTests();
    }
  });

  it('fences concurrent Trust while session deletion is waiting on its durable revoke', async () => {
    const { isChatTrusted, resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
    resetTrustedChatsForTests();
    const conversationId = 'cdcdcdcd-1111-2222-3333-444444444444';
    const session = await createSession({ title: 'trust raced with delete', conversationId });
    await handlers.get('sessions:trust')!(null, {
      id: session.id, expectedConversationId: conversationId, trusted: true
    });
    expect(isChatTrusted(conversationId)).toBe(true);

    const gate = faultGate();
    const originalRename = fs.rename.bind(fs);
    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args: Parameters<typeof fs.rename>) => {
      await gate.hold();
      return originalRename(...args);
    });
    try {
      const deleting = handlers.get('sessions:delete')!(null, { id: session.id }) as Promise<any>;
      await gate.entered;

      const racedTrust = (await handlers.get('sessions:trust')!(null, {
        id: session.id, expectedConversationId: conversationId, trusted: true
      })) as any;
      expect(racedTrust.ok).toBe(false);
      expect(racedTrust.error).toMatch(/being deleted/i);

      gate.release();
      const deleted = await deleting;
      expect(deleted.ok, deleted.error).toBe(true);
      expect(await getSession(session.id)).toBeNull();
      expect(isChatTrusted(conversationId)).toBe(false);
    } finally {
      gate.release();
      rename.mockRestore();
      resetTrustedChatsForTests();
    }
  });

  it('fences concurrent Block while session deletion is waiting on filesystem removal', async () => {
    const { isChatBlocked, resetBlockedChatsForTests } = await import('../src/main/session/blocked-chats.js');
    resetBlockedChatsForTests();
    const conversationId = 'efefefef-1111-2222-3333-444444444444';
    const session = await createSession({ title: 'block raced with delete', conversationId });
    await handlers.get('sessions:block')!(null, { id: session.id, blocked: true });
    expect(isChatBlocked(conversationId)).toBe(true);

    const gate = faultGate();
    const originalRm = fs.rm.bind(fs);
    const rm = vi.spyOn(fs, 'rm').mockImplementationOnce(async (...args: Parameters<typeof fs.rm>) => {
      await gate.hold();
      return originalRm(...args);
    });
    try {
      const deleting = handlers.get('sessions:delete')!(null, { id: session.id }) as Promise<any>;
      await gate.entered;
      expect(isChatBlocked(conversationId)).toBe(false);

      const racedBlock = (await handlers.get('sessions:block')!(null, {
        id: session.id, blocked: true
      })) as any;
      expect(racedBlock.ok).toBe(false);
      expect(racedBlock.error).toMatch(/being deleted/i);

      gate.release();
      const deleted = await deleting;
      expect(deleted.ok, deleted.error).toBe(true);
      expect(await getSession(session.id)).toBeNull();
      expect(isChatBlocked(conversationId)).toBe(false);
    } finally {
      gate.release();
      rm.mockRestore();
      resetBlockedChatsForTests();
    }
  });

  it('reports the blocked set with every session list, so one paint marks every row', async () => {
    const { resetBlockedChatsForTests } = await import('../src/main/session/blocked-chats.js');
    resetBlockedChatsForTests();
    const conversationId = 'cccccccc-1111-2222-3333-444444444444';
    const session = await createSession({ title: 'listed while blocked', conversationId });

    expect((await sessionList()).data.blocked).toEqual([]);
    await handlers.get('sessions:block')!(null, { id: session.id, blocked: true });
    expect((await sessionList()).data.blocked).toEqual([conversationId]);
    resetBlockedChatsForTests();
  });

  it('reports the trusted set with every session list as live access policy', async () => {
    const { resetTrustedChatsForTests } = await import('../src/main/session/trusted-chats.js');
    resetTrustedChatsForTests();
    const conversationId = 'ffffffff-1111-2222-3333-444444444444';
    const session = await createSession({ title: 'listed while trusted', conversationId });

    expect((await sessionList()).data.trusted).toEqual([]);
    await handlers.get('sessions:trust')!(null, {
      id: session.id, expectedConversationId: conversationId, trusted: true
    });
    expect((await sessionList()).data.trusted).toEqual([conversationId]);
    resetTrustedChatsForTests();
  });

  it('opens only the stored conversation URL in Chrome', async () => {
    const session = await createSession({
      title: 'open me',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    });
    const reply = await handlers.get('sessions:openChat')!(null, { id: session.id }) as any;
    expect(reply.ok, reply.error).toBe(true);
    // An explicit user action: only the CoS browser uses `reveal`, to bring its window forward.
    expect(openInPreferredBrowser).toHaveBeenCalledWith(
      'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      { reveal: true }
    );

    const unattributed = await createSession({ title: 'no conversation', conversationId: null });
    const refused = await handlers.get('sessions:openChat')!(null, { id: unattributed.id }) as any;
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/no valid ChatGPT conversation/i);
  });

  it.each([
    ['cos', true],
    ['cos', false],
    ['chrome', true],
    ['chrome', false],
    ['edge', true],
    ['edge', false],
    ['brave', true],
    ['brave', false]
  ] as const)(
    'routes history chat with preference %s when extension claim is %s',
    async (browser, extensionClaimsChat) => {
      const original = getConfig();
      const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const session = await createSession({ title: 'route by browser preference', conversationId });
      const reveal = vi.spyOn(bridgeModule, 'revealChatInBrowser').mockResolvedValue(extensionClaimsChat);
      try {
        await saveConfig({ ...original, ui: { ...original.ui, chatBrowser: browser } });
        vi.mocked(openInPreferredBrowser).mockClear();

        const reply = await handlers.get('sessions:openChat')!(null, { id: session.id }) as any;

        expect(reply.ok, reply.error).toBe(true);
        const url = `https://chatgpt.com/c/${conversationId}`;
        if (browser === 'cos') {
          expect(reveal).not.toHaveBeenCalled();
          expect(openInPreferredBrowser).toHaveBeenCalledWith(url, { reveal: true });
        } else if (extensionClaimsChat) {
          expect(reveal).toHaveBeenCalledWith(conversationId);
          expect(openInPreferredBrowser).not.toHaveBeenCalled();
        } else {
          expect(reveal).toHaveBeenCalledWith(conversationId);
          expect(openInPreferredBrowser).toHaveBeenCalledWith(url, { reveal: true });
        }
      } finally {
        reveal.mockRestore();
        await saveConfig(original);
      }
    }
  );

  it('opens the exact recorded tab for each of two Linux notification clicks, reusing or opening as needed', async () => {
    const original = getConfig();
    const firstId = 'aaaaaaaa-1111-4222-8333-444444444444';
    const secondId = 'bbbbbbbb-1111-4222-8333-444444444444';
    const first = await createSession({ title: 'finished first', conversationId: firstId });
    const second = await createSession({ title: 'finished second', conversationId: secondId });
    const reveal = vi.spyOn(bridgeModule, 'revealChatInBrowser').mockImplementation(async id => id === secondId);
    const failures = vi.fn();
    const makeNotice = (sessionId: string): EventEmitter => {
      const notice = new EventEmitter();
      notice.on('click', () => clickFinishedChatNotification('linux', {
        openAppChat: () => { throw new Error('Linux must select the browser tab, not CoS'); },
        openBrowserChat: () => openSessionChat(sessionId),
        onBrowserFailure: failures
      }));
      return notice;
    };
    try {
      await saveConfig({ ...original, ui: { ...original.ui, chatBrowser: 'chrome' } });
      vi.mocked(openInPreferredBrowser).mockClear();
      const firstNotice = makeNotice(first.id);
      const secondNotice = makeNotice(second.id);

      // An existing tab for the second chat must not accidentally select the first one.
      secondNotice.emit('click');
      await vi.waitFor(() => expect(reveal).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect(reveal).toHaveBeenNthCalledWith(1, secondId);
      expect(openInPreferredBrowser).not.toHaveBeenCalled();

      // The first chat has no matching tab: open only that recorded conversation's URL.
      firstNotice.emit('click');
      await vi.waitFor(() => expect(openInPreferredBrowser).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect(reveal.mock.calls).toEqual([[secondId], [firstId]]);
      expect(openInPreferredBrowser).toHaveBeenCalledWith(
        `https://chatgpt.com/c/${firstId}`, { reveal: true }
      );
      expect(failures).not.toHaveBeenCalled();
    } finally {
      reveal.mockRestore();
      await saveConfig(original);
    }
  });

  it.each([
    ['missing', null],
    ['malformed', 'not-a-valid-chat!']
  ] as const)('refuses a Linux notification click with a %s conversation ID without opening any tab', async (_kind, conversationId) => {
    const original = getConfig();
    const session = await createSession({ title: 'unbound notification', conversationId });
    const reveal = vi.spyOn(bridgeModule, 'revealChatInBrowser').mockResolvedValue(true);
    const openAppChat = vi.fn();
    const onBrowserFailure = vi.fn();
    try {
      await saveConfig({ ...original, ui: { ...original.ui, chatBrowser: 'chrome' } });
      vi.mocked(openInPreferredBrowser).mockClear();

      clickFinishedChatNotification('linux', {
        openAppChat,
        openBrowserChat: () => openSessionChat(session.id),
        onBrowserFailure
      });

      await vi.waitFor(() => expect(onBrowserFailure).toHaveBeenCalledOnce(), { timeout: 10_000 });
      expect(onBrowserFailure.mock.calls[0]?.[0]).toMatchObject({
        message: 'This session has no valid ChatGPT conversation'
      });
      expect(reveal).not.toHaveBeenCalled();
      expect(openInPreferredBrowser).not.toHaveBeenCalled();
      expect(openAppChat).not.toHaveBeenCalled();
    } finally {
      reveal.mockRestore();
      await saveConfig(original);
    }
  });
});

it('follows only the newest chat selection when an earlier lookup finishes last (#1249, #1267)', async () => {
  const bridge = await import('../src/main/bridge.js');
  const store = await import('../src/main/session/store.js');
  const first = await createSession({ title: 'first', conversationId: 'aaaaaaaa-1111-4222-8333-444444444444' });
  const second = await createSession({ title: 'second', conversationId: 'bbbbbbbb-1111-4222-8333-444444444444' });
  const followed = vi.spyOn(bridge, 'followChatInBackground').mockImplementation(() => true);
  const lookup = store.getSession;
  let releaseFirst: () => void = () => undefined;
  const firstHeld = new Promise<void>(resolve => { releaseFirst = resolve; });
  const slow = vi.spyOn(store, 'getSession').mockImplementation(async (id, ...rest) => {
    if (id === first.id) await firstHeld;
    return lookup(id, ...rest);
  });
  try {
    const earlier = handlers.get('sessions:followTab')!(null, { id: first.id });
    const later = await handlers.get('sessions:followTab')!(null, { id: second.id }) as any;
    expect(later.ok, later.error).toBe(true);
    releaseFirst();
    expect(((await earlier) as any).ok).toBe(true);
    expect(followed.mock.calls).toEqual([[null], [null], ['bbbbbbbb-1111-4222-8333-444444444444']]);
  } finally { slow.mockRestore(); followed.mockRestore(); }
});

it.each([false, true])('reports browser tab-follow acceptance (%s) instead of acknowledging a rejected follow', async accepted => {
  const bridge = await import('../src/main/bridge.js');
  const session = await createSession({ title: 'selected', conversationId: 'aaaaaaaa-1111-4222-8333-444444444444' });
  const follow = vi.spyOn(bridge, 'followChatInBackground').mockReturnValue(accepted);
  try {
    expect(await handlers.get('sessions:followTab')!(null, { id: session.id })).toEqual({ ok: true, data: accepted });
  } finally { follow.mockRestore(); }
});

it('keeps an unbound desktop selection pending instead of claiming its follow was accepted', async () => {
  const session = await createSession({ title: 'opening', conversationId: null });
  const logger = await import('../src/main/logger.js');
  const info = vi.spyOn(logger, 'logInfo');
  try {
    expect(await handlers.get('sessions:followTab')!(null, { id: session.id })).toEqual({ ok: true, data: false });
    expect(info).toHaveBeenCalledWith('browser follow: selected chat has no conversation binding; follow stays pending for retry');
  } finally { info.mockRestore(); }
});

it('logs the never-bound selection once across repeated renderer catalog observations', async () => {
  const { createSelectedTabFollow } = await import('../src/renderer/selected-tab-follow.js');
  const bridge = await import('../src/main/bridge.js');
  const logger = await import('../src/main/logger.js');
  const session = await createSession({ title: 'never bound', conversationId: null });
  const info = vi.spyOn(logger, 'logInfo');
  const follow = vi.spyOn(bridge, 'followChatInBackground').mockReturnValue(true);
  const send = vi.fn((id: string | null) => handlers.get('sessions:followTab')!(null, { id }) as Promise<{ ok: boolean; data?: boolean }>);
  try {
    const selection = { id: session.id, conversationId: null,
      origin: { kind: 'desktop' as const, fromSessionId: null, agentId: null, task: '' } };
    const pending = createSelectedTabFollow(send);
    pending.select(selection);
    await send.mock.results[0]!.value;
    for (let i = 0; i < 50; i++) pending.observe(selection);
    expect(send).toHaveBeenCalledTimes(1);
    expect(follow.mock.calls).toEqual([[null]]); // Clears an older follow; no chat is handed to the browser.
    expect(info.mock.calls.filter(([line]) => line === 'browser follow: selected chat has no conversation binding; follow stays pending for retry'))
      .toHaveLength(1);
  } finally { info.mockRestore(); follow.mockRestore(); }
});

it('cancels an already queued tab follow when the user selects New Chat', async () => {
  const bridge = await import('../src/main/bridge.js');
  const first = await createSession({ title: 'first', conversationId: 'aaaaaaaa-1111-4222-8333-444444444444' });
  const followed = vi.spyOn(bridge, 'followChatInBackground').mockImplementation(() => true);
  try {
    const initial = await handlers.get('sessions:followTab')!(null, { id: first.id }) as any;
    const clear = await handlers.get('sessions:followTab')!(null, { id: null }) as any;
    expect(initial.ok, initial.error).toBe(true);
    expect(clear.ok, clear.error).toBe(true);
    expect(followed.mock.calls).toEqual([
      [null], ['aaaaaaaa-1111-4222-8333-444444444444'], [null]
    ]);
  } finally { followed.mockRestore(); }
});

it('discards a slow tab lookup if New Chat is selected before the lookup resolves', async () => {
  const bridge = await import('../src/main/bridge.js');
  const store = await import('../src/main/session/store.js');
  const first = await createSession({ title: 'first', conversationId: 'aaaaaaaa-1111-4222-8333-444444444444' });
  const followed = vi.spyOn(bridge, 'followChatInBackground').mockImplementation(() => true);
  const lookup = store.getSession;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const slow = vi.spyOn(store, 'getSession').mockImplementation(async (id, ...rest) => {
    if (id === first.id) await held;
    return lookup(id, ...rest);
  });
  try {
    const earlier = handlers.get('sessions:followTab')!(null, { id: first.id });
    const later = await handlers.get('sessions:followTab')!(null, { id: null }) as any;
    expect(later.ok, later.error).toBe(true);
    release();
    expect(((await earlier) as any).ok).toBe(true);
    expect(followed.mock.calls).toEqual([[null], [null]]);
  } finally { slow.mockRestore(); followed.mockRestore(); release(); }
});

it('saves this computer\'s connector suffix normalized, refuses an invalid one, and keeps a newer one through an older form', async () => {
  // The saves below change the theme, which repaints the window.
  currentWindow = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn(), isDestroyed: () => false, webContents: { send: vi.fn() } };
  const base = getConfig();
  expect(await save({ ...base, connectorSuffix: '  Windows   VM ' }, base)).toMatchObject({ ok: true });
  expect(getConfig().connectorSuffix).toBe('Windows VM');

  // Invalid characters are refused, and nothing in that save is written.
  const before = getConfig();
  expect(await save({ ...before, connectorSuffix: 'Win/VM', ui: { ...before.ui, theme: before.ui.theme === 'light' ? 'dark' : 'light' } }, before))
    .toMatchObject({ ok: false });
  expect(getConfig().connectorSuffix).toBe('Windows VM');
  expect(getConfig().ui.theme).toBe(before.ui.theme);

  // A form opened before another writer changed the suffix, saving something else, keeps the newer suffix.
  const stale = getConfig();
  await saveConfig({ ...getConfig(), connectorSuffix: 'Mac' });
  expect(await save({ ...stale, ui: { ...stale.ui, theme: stale.ui.theme === 'light' ? 'dark' : 'light' } }, stale)).toMatchObject({ ok: true });
  expect(getConfig().connectorSuffix).toBe('Mac');

  // A caller that does not carry the field at all (the Plugins page) leaves it alone.
  const { connectorSuffix: _omitted, ...withoutSuffix } = getConfig();
  expect(await save(withoutSuffix, withoutSuffix)).toMatchObject({ ok: true });
  expect(getConfig().connectorSuffix).toBe('Mac');

  const clear = getConfig();
  expect(await save({ ...clear, connectorSuffix: '' }, clear)).toMatchObject({ ok: true });
  expect(getConfig().connectorSuffix).toBe('');
});

describe('renderer pushes after the window is gone', () => {
  it('does not touch a destroyed BrowserWindow, whose members all throw', async () => {
    // Electron keeps the object after the window is destroyed, so the existing `?.` on
    // `getWindow()` never fires: the reference is truthy and reading `.webContents` throws.
    // The log push is the one that matters, because `onLog` listeners run synchronously on
    // the writer's stack — during a quit that turned every teardown log line into a throw
    // inside the teardown step that wrote it.
    const { logInfo } = await import('../src/main/logger.js');
    let touchedWebContents = false;
    const destroyed = {
      isDestroyed: () => true,
      get webContents() {
        touchedWebContents = true;
        throw new Error('Object has been destroyed');
      }
    } as unknown as import('electron').BrowserWindow;

    registerIpc(
      () => destroyed,
      () => {}
    );
    expect(() => logInfo('teardown progress written after the window went away')).not.toThrow();
    expect(touchedWebContents).toBe(false);
  });
});

describe('Stop IPC exact session and turn authority', () => {
  it('requires an explicit current turn and cannot stop a replacement conversation', async () => {
    const invoke = (payload: unknown) => handlers.get('sessions:stopTurn')!(null, payload) as Promise<any>;
    const conversationId = 'f1111111-aaaa-4bbb-8ccc-111111111111';
    const session = await createSession({ title: 'Stop IPC', conversationId });
    await appendEvent(session.id, { time: Date.now(), source: 'app', kind: 'turn_start', turnId: 'ipc-stop-one' });
    expect((await invoke({ id: session.id })).ok).toBe(false);
    // The person reads what happened, never an error code (Haz on #1883).
    const nothing = 'That answer had already ended; there was nothing to stop.';
    expect(await invoke({ id: session.id, expectedTurnId: 'other-turn' })).toMatchObject({ ok: false, error: nothing });
    // Stop shown for another chat than the session's now (a Compact & Resume moved it): nothing here changes.
    expect(await invoke({ id: session.id, expectedTurnId: 'ipc-stop-one', expectedConversationId: 'f3333333-aaaa-4bbb-8ccc-111111111111' })).toMatchObject({
      ok: false, error: 'That answer had already ended, so ChatGPT was not asked to stop. Compact & Resume was already moving this chat and goes on.' });
    // Main's own read of the controls fails meanwhile: the named chat still binds, nothing else is touched.
    const bridge = await import('../src/main/bridge.js');
    const read = vi.spyOn(bridge, 'sessionControlsFor').mockRejectedValueOnce(new Error('conversation_changed'));
    expect(await invoke({ id: session.id, expectedTurnId: 'ipc-stop-one', expectedConversationId: 'f3333333-aaaa-4bbb-8ccc-111111111111' })).toMatchObject({
      ok: false, error: 'That answer had already ended, so ChatGPT was not asked to stop. Compact & Resume was already moving this chat and goes on.' });
    expect(read).toHaveBeenCalled();
    read.mockRestore();
    await rebindSession(session.id, conversationId, 'f2222222-aaaa-4bbb-8ccc-111111111111');
    expect((await invoke({ id: session.id, expectedTurnId: 'ipc-stop-one' })).ok).toBe(false);
    const missing = await createSession({ title: 'No browser ownership', conversationId: null });
    expect(await invoke({ id: missing.id, expectedTurnId: 'ipc-stop-one' })).toMatchObject({ ok: false, error: 'session_not_recorded' });
  });
  it('asks no browser to stop a stored start, and ends it in the record when no page holds the chat (#2284)', async () => {
    const invoke = (payload: unknown) => handlers.get('sessions:stopTurn')!(null, payload) as Promise<any>;
    const session = await createSession({ title: 'Stop IPC without a page', conversationId: 'f4444444-aaaa-4bbb-8ccc-111111111111' });
    await appendEvent(session.id, { time: Date.now(), source: 'app', kind: 'turn_start', turnId: 'ipc-stop-two' });
    // A stored start alone is no running turn, so no Stop command goes to a browser; but nothing else
    // would ever end the record's open turn, so the person's Stop does.
    expect(await invoke({ id: session.id, expectedTurnId: 'ipc-stop-two' })).toMatchObject({ ok: true });
    expect((await getSession(session.id))?.activeTurnId).toBeNull();
    expect(await invoke({ id: session.id, expectedTurnId: 'ipc-stop-two' })).toMatchObject({
      ok: false, error: 'That answer had already ended; there was nothing to stop.' });
  });
});

it('saves a diagnostics report through the renderer channel without personal details', async () => {
  const { flushLogFile, initLogFile, logInfo } = await import('../src/main/logger.js');
  const home = path.join(dir, 'home-jane');
  const clients = path.join(home, 'Acme Clients');
  await fs.mkdir(clients, { recursive: true });
  initLogFile(path.join(dir, 'app.log'));
  logInfo(`tool read rejected: ENOENT, open '${path.join(clients, 'invoice 7.xlsx')}' for jane@example.com`);
  logInfo('bridge: gave up on worker:run-1:worker-2 — the chat this app opened did not report back in time');
  await flushLogFile();
  await createSession({ title: 'Quarterly tax return draft', conversationId: 'diagnostics-report-session' });
  const getPath = app.getPath;
  const target = path.join(dir, 'report.txt');
  (app as { getPath: (name: string) => string }).getPath = (name: string) => name === 'home' ? home : dir;
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as never);
  try {
    expect(await handlers.get('diagnostics:saveReport')!(null, undefined)).toEqual({ ok: true, data: { saved: true, name: 'report.txt' } });
  } finally {
    (app as { getPath: typeof getPath }).getPath = getPath;
  }
  const report = await fs.readFile(target, 'utf8');
  expect(report).toContain('# Chat On Steroids diagnostics report');
  expect(report).toContain('did not report back in time');
  expect(report).toMatch(/open '~[\\/]<p:[0-9a-f]{4}>[\\/]<p:[0-9a-f]{4}>\.xlsx'/);
  for (const personal of ['home-jane', 'Acme', 'invoice', 'jane@example.com', 'Quarterly tax return']) expect(report).not.toContain(personal);
  expect(shell.showItemInFolder).toHaveBeenCalledWith(target);
});

it('saves a code block where the save dialog says, offering only its bare name in Downloads', async () => {
  const save = (payload: unknown) => handlers.get('code:save')!(null, payload);
  const getPath = app.getPath;
  const target = path.join(dir, 'chosen.ts');
  (app as { getPath: (name: string) => string }).getPath = (name: string) => path.join(dir, name);
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as never);
  try {
    expect(await save({ text: 'const answer = 42;\n', name: 'snippet.ts' })).toEqual({ ok: true, data: { done: 'saved', name: 'chosen.ts' } });
  } finally {
    (app as { getPath: typeof getPath }).getPath = getPath;
  }
  expect(vi.mocked(dialog.showSaveDialog).mock.lastCall!.at(-1)).toMatchObject({
    defaultPath: path.join(dir, 'downloads', 'snippet.ts'),
    filters: [{ name: 'Text files', extensions: ['ts'] }]
  });
  expect(await fs.readFile(target, 'utf8')).toBe('const answer = 42;\n');
  // The renderer suggests a name, never a place: anything but a bare `name.ext` is refused before any dialog.
  vi.mocked(dialog.showSaveDialog).mockClear();
  for (const name of ['../snippet.ts', 'C:\\Users\\you\\snippet.ts', '/home/you/snippet.ts', 'snippet']) {
    expect(await save({ text: 'x', name })).toMatchObject({ ok: false });
  }
  expect(dialog.showSaveDialog).not.toHaveBeenCalled();
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: true } as never);
  expect(await save({ text: 'x', name: 'snippet.txt' })).toEqual({ ok: true, data: { done: 'cancelled' } });
});

it('leaves a code file the person chose to replace whole when writing the new one fails', async () => {
  const folder = path.join(dir, 'code-replace');
  const target = path.join(folder, 'kept.ts');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(target, 'const kept = true;\n', 'utf8');
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as never);
  const writeFile = fs.writeFile.bind(fs);
  // The disk fills up partway: whatever file is being written ends up cut short.
  const write = vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (file) => {
    await writeFile(file, 'const half', 'utf8');
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  });
  try {
    expect(await handlers.get('code:save')!(null, { text: 'const replaced = true;\n', name: 'snippet.ts' })).toMatchObject({ ok: false });
  } finally {
    write.mockRestore();
  }
  expect(await fs.readFile(target, 'utf8')).toBe('const kept = true;\n');
  expect(await fs.readdir(folder)).toEqual(['kept.ts']);
  const { getLog } = await import('../src/main/logger.js');
  expect(getLog().at(-1)).toMatchObject({ level: 'warn', message: 'code save: refused, the file could not be written or replaced (ENOSPC)' });
});

it.runIf(process.platform !== 'win32')('keeps a replaced script runnable when a code block is saved over it', async () => {
  const target = path.join(dir, 'run.sh');
  await fs.writeFile(target, 'echo old\n', 'utf8');
  await fs.chmod(target, 0o750);
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as never);
  expect(await handlers.get('code:save')!(null, { text: 'echo new\n', name: 'snippet.sh' })).toEqual({ ok: true, data: { done: 'saved', name: 'run.sh' } });
  expect(await fs.readFile(target, 'utf8')).toBe('echo new\n');
  expect((await fs.stat(target)).mode & 0o777).toBe(0o750);
});

it.runIf(process.platform !== 'win32')('never leaves the new text of a private file readable to others while a code block is saved over it', async () => {
  const target = path.join(dir, 'private.env');
  await fs.writeFile(target, 'TOKEN=old\n', 'utf8');
  await fs.chmod(target, 0o600);
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as never);
  const writeFile = fs.writeFile.bind(fs);
  let modeWhileWriting: number | undefined;
  const write = vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (file, data, options) => {
    await writeFile(file, data, options);
    modeWhileWriting = (await fs.stat(String(file))).mode & 0o777;
  });
  try {
    expect(await handlers.get('code:save')!(null, { text: 'TOKEN=new\n', name: 'snippet.env' })).toMatchObject({ ok: true });
  } finally {
    write.mockRestore();
  }
  expect(modeWhileWriting).toBe(0o600);
  expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
});

it.runIf(process.platform !== 'win32')('leaves a code file alone when its permissions cannot be read', async () => {
  const folder = path.join(dir, 'code-unreadable-mode');
  const target = path.join(folder, 'run.sh');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(target, 'echo old\n', 'utf8');
  await fs.chmod(target, 0o750);
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as never);
  const stat = vi.spyOn(fs, 'stat').mockRejectedValueOnce(Object.assign(new Error('i/o error'), { code: 'EIO' }));
  try {
    expect(await handlers.get('code:save')!(null, { text: 'echo new\n', name: 'snippet.sh' })).toMatchObject({ ok: false });
  } finally {
    stat.mockRestore();
  }
  expect(await fs.readFile(target, 'utf8')).toBe('echo old\n');
  expect((await fs.stat(target)).mode & 0o777).toBe(0o750);
  expect(await fs.readdir(folder)).toEqual(['run.sh']);
  const { getLog } = await import('../src/main/logger.js');
  expect(getLog().at(-1)).toMatchObject({ level: 'warn', message: "code save: refused, the chosen file's permissions could not be read (EIO)" });
});

it.runIf(process.platform !== 'win32')('writes through a symlink chosen in the save dialog instead of replacing the link', async () => {
  const folder = path.join(dir, 'code-symlink');
  const real = path.join(folder, 'real.ts');
  const link = path.join(folder, 'link.ts');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(real, 'const old = true;\n', 'utf8');
  await fs.symlink('real.ts', link);
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: link } as never);
  expect(await handlers.get('code:save')!(null, { text: 'const fresh = true;\n', name: 'snippet.ts' })).toEqual({ ok: true, data: { done: 'saved', name: 'link.ts' } });
  expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
  expect(await fs.readFile(real, 'utf8')).toBe('const fresh = true;\n');
  expect((await fs.readdir(folder)).sort()).toEqual(['link.ts', 'real.ts']);
  // A link to nothing has no file to keep whole: the save stops and says why.
  const dangling = path.join(folder, 'dangling.ts');
  await fs.symlink('missing.ts', dangling);
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: dangling } as never);
  expect(await handlers.get('code:save')!(null, { text: 'x', name: 'snippet.ts' })).toMatchObject({ ok: false });
  expect((await fs.lstat(dangling)).isSymbolicLink()).toBe(true);
  expect((await fs.readdir(folder)).sort()).toEqual(['dangling.ts', 'link.ts', 'real.ts']);
  const { getLog } = await import('../src/main/logger.js');
  expect(getLog().at(-1)).toMatchObject({ level: 'warn', message: 'code save: refused, the chosen file could not be resolved (ENOENT)' });
});

it('answers the composer chip with the held ChatGPT rows and logs each change of what it may show once', async () => {
  const { getLog } = await import('../src/main/logger.js');
  const { observeUsage } = await import('../src/main/session/usage.js');
  const chipLines = (from: number) => getLog().slice(from).filter(entry => entry.message.startsWith('usage chip:')).map(entry => entry.message);
  const start = getLog().length;
  const read = async () => (await handlers.get('usage:limits')!(null, undefined) as { ok: true; data: unknown[] }).data;
  observeUsage([], Date.now());
  expect(await read()).toEqual([]);
  await read();
  observeUsage([{ model: 'Codex', scope: 'codex', remaining: null, remainingPercent: 60, resetAt: Date.now() + 3_600_000, windowSeconds: 18000 }], Date.now());
  expect(await read()).toEqual([expect.objectContaining({ model: 'Codex', remainingPercent: 60 })]);
  await read();
  expect(chipLines(start)).toEqual([
    "usage chip: hidden, ChatGPT's page has not reported a percentage window",
    "usage chip: showing 1 window(s) from ChatGPT's reading"
  ]);
});

it('refuses a usage export without a positive, finite divisor, and logs why', async () => {
  const { getLog } = await import('../src/main/logger.js');
  const dialogs = vi.mocked(dialog.showSaveDialog).mock.calls.length;
  for (const payload of [null, {}, { divisor: 0 }, { divisor: -2 }, { divisor: Number.POSITIVE_INFINITY }, { divisor: '2' }]) {
    const before = getLog().length;
    expect(await handlers.get('usage:export')!(null, payload)).toMatchObject({ ok: false });
    expect(getLog().slice(before)).toEqual([expect.objectContaining({ level: 'warn', message: 'usage export: refused, the page sent no positive, finite token divisor' })]);
  }
  expect(vi.mocked(dialog.showSaveDialog).mock.calls.length).toBe(dialogs);
});

describe('native worker checkout cleanup confirmation', () => {
  const offer = {
    runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    agentId: 'worker-1',
    createdAt: 1723456789000,
    reason: 'cleared' as const,
    label: 'Review API'
  };
  const preview = {
    ...offer,
    workspace: '/approved/.chat-on-steroids-worktrees/owned/checkout',
    branch: 'cos/worker-1',
    headOid: 'a'.repeat(40),
    dirty: true,
    ignoredFiles: false,
    uniqueCommits: false,
    changes: ['M tracked.txt'],
    blockers: ['tracked-changes'],
    canOfferRemoval: false,
    hasWorkerCommits: false,
    branchIntegratedIntoSource: true,
    trackedChangesCount: 1,
    untrackedFilesCount: 0,
    ignoredFilesCount: 0,
    changesTruncated: false,
    contentFingerprint: 'f'.repeat(64)
  };
  const invoke = (channel: string, payload?: unknown) => handlers.get(channel)!(null, payload) as Promise<any>;

  async function withPreview(run: (spies: {
    list: ReturnType<typeof vi.spyOn>;
    dispose: ReturnType<typeof vi.spyOn>;
  }) => Promise<void>): Promise<void> {
    const agents = await import('../src/main/agents.js');
    const worktrees = await import('../src/main/worktrees/index.js');
    const offers = vi.spyOn(agents, 'managedWorktreeCleanupOffers').mockReturnValue([offer]);
    const acknowledge = vi.spyOn(agents, 'acknowledgeManagedWorktreeCleanupOffer').mockReturnValue(true);
    const list = vi.spyOn(worktrees, 'listOfferedWorkerWorktrees').mockResolvedValue([preview] as never);
    const dispose = vi.spyOn(worktrees, 'disposeOfferedWorkerWorktree').mockResolvedValue({
      removed: true, branchRemoved: false, branch: preview.branch, changes: []
    });
    try { await run({ list, dispose }); }
    finally {
      dispose.mockRestore();
      list.mockRestore();
      acknowledge.mockRestore();
      offers.mockRestore();
    }
  }

  it('sends only UI-safe summary data and defaults to keeping the checkout', async () => {
    await withPreview(async ({ dispose }) => {
      const listing = await invoke('swarm:worktreeCleanupList');
      expect(listing).toMatchObject({ ok: true, data: [expect.objectContaining({ agentId: offer.agentId, dirty: true })] });
      expect(JSON.stringify(listing)).not.toContain(preview.contentFingerprint);
      expect(JSON.stringify(listing)).not.toContain(preview.headOid);
      expect(JSON.stringify(listing)).not.toContain(preview.changes[0]);
      expect(await invoke('swarm:worktreeCleanupRemove', { runId: offer.runId, agentId: offer.agentId }))
        .toEqual({ ok: true, data: { removed: false, branchPreserved: true } });
      expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        defaultId: 0, cancelId: 0, buttons: ['Keep checkout', 'Remove checkout; preserve Git branch']
      }));
      expect(dispose).not.toHaveBeenCalled();
    });
  });

  it('accepts the renderer\'s whole set of main-process texts', async () => {
    // The channel's size bound once stayed at 32 while the set grew past it, and a refused set
    // left the tray, notices and dialogs English in every language.
    const { MAIN_TEXTS } = await import('../src/shared/main-texts.js');
    const { mainText, setMainTextTranslations } = await import('../src/main/main-texts.js');
    try {
      expect(await invoke('ui:mainTexts', Object.fromEntries(MAIN_TEXTS.map(source => [source, `«${source}»`]))))
        .toMatchObject({ ok: true });
      expect(mainText('Quit')).toBe('«Quit»');
      expect(mainText('Attach files')).toBe('«Attach files»');
    } finally { setMainTextTranslations({}); }
  });

  it('asks in the interface language before removing a worker checkout', async () => {
    const { setMainTextTranslations } = await import('../src/main/main-texts.js');
    setMainTextTranslations({
      'Remove worker Git checkout?': 'Worker-Git-Checkout entfernen?',
      'Keep checkout': 'Checkout behalten',
      'Checkout: {0}': 'Checkout: {0}',
      'Uncommitted or ignored paths that would be discarded ({0}):': 'Nicht committete oder ignorierte Pfade, die verworfen würden ({0}):'
    });
    try {
      await withPreview(async ({ dispose }) => {
        await invoke('swarm:worktreeCleanupRemove', { runId: offer.runId, agentId: offer.agentId });
        const options = vi.mocked(dialog.showMessageBox).mock.calls.at(-1)?.at(-1) as Electron.MessageBoxOptions;
        expect(options.title).toBe('Worker-Git-Checkout entfernen?');
        expect(options.buttons).toEqual(['Checkout behalten', 'Remove checkout; preserve Git branch']);
        expect(options.detail).toContain(`Checkout: ${preview.workspace}`);
        expect(options.detail).toContain('Nicht committete oder ignorierte Pfade, die verworfen würden (1):');
        expect(dispose).not.toHaveBeenCalled();
      });
    } finally { setMainTextTranslations({}); }
  });

  it('rejects a same-path, same-status and same-size content edit made while the dialog is open', async () => {
    await withPreview(async ({ list, dispose }) => {
      // A fingerprint is the sole differing field; Git status/path/count and file sizes
      // would all still look the same to the existing IPC comparison.
      list.mockResolvedValueOnce([preview] as never)
        .mockResolvedValueOnce([{ ...preview, contentFingerprint: 'e'.repeat(64) }] as never);
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1 } as never);
      const result = await invoke('swarm:worktreeCleanupRemove', { runId: offer.runId, agentId: offer.agentId });
      expect(result).toEqual({ ok: false, error: 'The checkout changed while you were reviewing it. No files were removed.' });
      expect(list).toHaveBeenCalledTimes(2);
      expect(dispose).not.toHaveBeenCalled();
    });
  });

  it('refuses missing/truncated fingerprints and unreadable post-dialog inspections', async () => {
    await withPreview(async ({ list, dispose }) => {
      list.mockResolvedValueOnce([{ ...preview, contentFingerprint: null }] as never);
      expect((await invoke('swarm:worktreeCleanupRemove', { runId: offer.runId, agentId: offer.agentId })).ok).toBe(false);
      expect(dialog.showMessageBox).not.toHaveBeenCalled();
      list.mockResolvedValueOnce([{ ...preview, changesTruncated: true }] as never);
      expect((await invoke('swarm:worktreeCleanupRemove', { runId: offer.runId, agentId: offer.agentId })).ok).toBe(false);
      expect(dialog.showMessageBox).not.toHaveBeenCalled();
      list.mockResolvedValueOnce([preview] as never).mockResolvedValueOnce([] as never);
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1 } as never);
      expect((await invoke('swarm:worktreeCleanupRemove', { runId: offer.runId, agentId: offer.agentId })).error)
        .toBe('The checkout changed while you were reviewing it. No files were removed.');
      expect(dispose).not.toHaveBeenCalled();
    });
  });

  it('passes the approved fingerprint to the manager, including its last-moment mismatch guard', async () => {
    const { WorkerWorktreeError } = await import('../src/main/worktrees/index.js');
    await withPreview(async ({ dispose }) => {
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1 } as never);
      const accepted = await invoke('swarm:worktreeCleanupRemove', { runId: offer.runId, agentId: offer.agentId });
      expect(accepted).toEqual({ ok: true, data: { removed: true, branchPreserved: true } });
      expect(dispose).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({
        runId: offer.runId, agentId: offer.agentId
      }), expect.any(Array), preview.contentFingerprint);

      dispose.mockRejectedValueOnce(new WorkerWorktreeError('WORKTREE_CONTENT_CHANGED', 'file bytes changed after approval'));
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1 } as never);
      const refused = await invoke('swarm:worktreeCleanupRemove', { runId: offer.runId, agentId: offer.agentId });
      expect(refused).toEqual({ ok: false, error: 'The checkout changed while you were reviewing it. No files were removed.' });
    });
  });
});

it('projects reloaded unreadable ledger health through state:get and recovers only through explicit reset', async () => {
  const file = path.join(dir, 'state', 'plugin-refresh.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{broken');
  initDurableStore(dir);
  const broken: any = await handlers.get('state:get')!(null, undefined);
  expect(broken).toMatchObject({ ok: true, data: { pluginRefreshUnreadable: true } });
  expect(await fs.readFile(file, 'utf8')).toBe('{broken');
  const reset: any = await handlers.get('plugin-refresh:reset')!(null, undefined);
  expect(reset).toMatchObject({ ok: true, data: { pluginRefreshUnreadable: false } });
  expect(await readDurable('plugin-refresh')).toEqual([]);
  const backups = (await fs.readdir(path.dirname(file))).filter(name => name.startsWith('plugin-refresh.recovery-'));
  expect(await fs.readFile(path.join(path.dirname(file), backups.at(-1)!), 'utf8')).toBe('{broken');
});

it('loads the Web title check as opt-in and preserves it when an older settings form saves', async () => {
  const prior = getConfig();
  const action = handlers.get('sessions:checkWebTitle')!;
  try {
    expect(await action(null, { id: 'unknown-session' })).toEqual({ ok: true, data: 'unavailable' });
    const baseline = { ...prior, sessions: { ...prior.sessions } };
    delete baseline.sessions.checkWebChatTitles;
    expect(await save({ ...prior, sessions: { ...prior.sessions, checkWebChatTitles: true } })).toMatchObject({ ok: true });
    expect(getConfig().sessions.checkWebChatTitles).toBe(true);
    expect(await save(baseline, baseline)).toMatchObject({ ok: true });
    expect(getConfig().sessions.checkWebChatTitles).toBe(true);
    expect(await save({ ...getConfig(), sessions: { ...getConfig().sessions, checkWebChatTitles: false } })).toMatchObject({ ok: true });
    expect(getConfig().sessions.checkWebChatTitles).toBe(false);
    expect(await action(null, { id: 'unknown-session' })).toEqual({ ok: true, data: 'unavailable' });
  } finally {
    await saveConfig(prior);
  }
});

it('bases an opted-in native rename on the Web title confirmed when editing began', async () => {
  const prior = getConfig();
  const webTitle = await import('../src/main/web-chat-title.js');
  const store = await import('../src/main/session/store.js');
  const conversationId = '11111111-2222-4333-8444-555555555555';
  const session = await createSession({ conversationId, title: 'Provisional local title' });
  const editId = 'bbbbbbbb-2222-4333-8444-555555555555';
  const prepare = () => handlers.get('sessions:prepareWebRename')!(null, { id: session.id, editId });
  const rename = (title: string | null) => handlers.get('sessions:rename')!(null, { id: session.id, title, editId });
  const offer = () => vi.waitFor(() => {
    const offered = webTitle.offerWebChatTitleCheck('browser');
    expect(offered).toBeDefined();
    return offered!;
  }, { timeout: 5_000 });
  const logger = await import('../src/main/logger.js');
  const info = vi.spyOn(logger, 'logInfo');
  try {
    await saveConfig({ ...prior, sessions: { ...prior.sessions, checkWebChatTitles: true, renameWebChatTitles: false } });
    expect(await prepare()).toMatchObject({ ok: true, data: false });
    expect(info).toHaveBeenCalledWith('web chat title: native rename preparation skipped (setting disabled)');
    expect(await rename('First manual title')).toMatchObject({ ok: true });
    expect(webTitle.offerWebChatTitleCheck('browser')).toBeUndefined();
    await saveConfig({ ...getConfig(), sessions: { ...getConfig().sessions, renameWebChatTitles: true } });
    expect(await prepare()).toMatchObject({ ok: true, data: true });
    const snapshot = await offer();
    expect(snapshot.rename).toBeUndefined();
    const accountKey = 'a'.repeat(64);
    expect(snapshot.accountProof).toBe(true);
    expect(webTitle.acceptWebChatTitle('browser', { id: snapshot.id, conversationId, title: 'Actual Web title', accountKey })).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(await rename('New manual title')).toMatchObject({ ok: true });
    expect(await store.getSession(session.id)).toMatchObject({ title: 'New manual title' });
    const job = await offer();
    expect(job).toMatchObject({ conversationId, rename: { expectedTitle: 'Actual Web title', title: 'New manual title', accountKey } });
    expect(await rename(null)).toMatchObject({ ok: true });
    await expect(webTitle.authorizeWebChatRename('browser', { id: job.id, conversationId, commit: true })).resolves.toBe(false);
    expect(webTitle.acceptWebChatTitle('browser', { id: job.id, conversationId, title: null })).toBe(true);

    expect(await prepare()).toMatchObject({ ok: true, data: true });
    const lateSnapshot = await offer();
    expect(await rename('Saved before Web confirmed')).toMatchObject({ ok: true });
    expect(webTitle.acceptWebChatTitle('browser', { id: lateSnapshot.id, conversationId, title: 'Late Web title', accountKey })).toBe(true);
    await Promise.resolve();
    expect(webTitle.offerWebChatTitleCheck('browser')).toBeUndefined();
    expect(await store.getSession(session.id)).toMatchObject({ title: 'Saved before Web confirmed' });

    expect(await prepare()).toMatchObject({ ok: true, data: true });
    const expiring = await offer();
    expect(webTitle.acceptWebChatTitle('browser', { id: expiring.id, conversationId, title: 'Web title', accountKey })).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 120_000);
      expect(await rename('Saved after baseline expiry')).toMatchObject({ ok: true });
      expect(webTitle.offerWebChatTitleCheck('browser')).toBeUndefined();
      expect(await store.getSession(session.id)).toMatchObject({ title: 'Saved after baseline expiry' });
    } finally { vi.useRealTimers(); }

    expect(await prepare()).toMatchObject({ ok: true, data: true });
    const rebound = await offer();
    expect(webTitle.acceptWebChatTitle('browser', { id: rebound.id, conversationId, title: 'Web title', accountKey })).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(await rename('Saved before rebinding')).toMatchObject({ ok: true });
    const oldJob = await offer();
    expect(oldJob.rename?.title).toBe('Saved before rebinding');
    const successor = 'cccccccc-2222-4333-8444-555555555555';
    expect(await rebindSession(session.id, conversationId, successor)).toBe(true);
    await expect(webTitle.authorizeWebChatRename('browser', { id: oldJob.id, conversationId, commit: true })).resolves.toBe(false);
    expect(await store.getSession(session.id)).toMatchObject({ conversationId: successor, title: 'Saved before rebinding' });
  } finally {
    info.mockRestore();
    webTitle.cancelWebChatTitleCheck();
    await saveConfig(prior);
  }
});

it.each(['setting', 'browser'] as const)('invalidates native rename when the %s changes', async changed => {
  const prior = getConfig();
  const webTitle = await import('../src/main/web-chat-title.js');
  const { getSession } = await import('../src/main/session/store.js');
  const logger = await import('../src/main/logger.js');
  const info = vi.spyOn(logger, 'logInfo');
  const conversationId = '11111111-2222-4333-8444-555555555555';
  const accountKey = 'a'.repeat(64);
  const session = await createSession({ conversationId, title: 'Local' });
  const editId = 'bbbbbbbb-2222-4333-8444-555555555555';
  const enabled = { ...prior, ui: { ...prior.ui, chatBrowser: 'cos' as const },
    sessions: { ...prior.sessions, renameWebChatTitles: true } };
  const prepare = async () => {
    expect(await handlers.get('sessions:prepareWebRename')!(null, { id: session.id, editId }))
      .toMatchObject({ ok: true, data: true });
    const snapshot = await vi.waitFor(() => {
      const offered = webTitle.offerWebChatTitleCheck('browser');
      expect(offered?.accountProof).toBe(true);
      return offered!;
    }, { timeout: 5_000 });
    expect(webTitle.acceptWebChatTitle('browser', { id: snapshot.id, conversationId, title: 'Web', accountKey })).toBe(true);
    await Promise.resolve();
  };
  const rename = (title: string) => handlers.get('sessions:rename')!(null, { id: session.id, title, editId });
  const change = async () => {
    const current = getConfig();
    const next = changed === 'setting'
      ? { ...current, sessions: { ...current.sessions, renameWebChatTitles: false } }
      : { ...current, ui: { ...current.ui, chatBrowser: 'chrome' as const } };
    expect(await save(next, current)).toMatchObject({ ok: true });
  };
  try {
    await saveConfig(enabled);
    await prepare();
    await change();
    expect(await rename('Local after invalidation')).toMatchObject({ ok: true });
    expect(await getSession(session.id)).toMatchObject({ title: 'Local after invalidation' });
    expect(webTitle.offerWebChatTitleCheck('browser')).toBeUndefined();
    expect(info).toHaveBeenCalledWith(changed === 'setting'
      ? 'web chat title: native rename skipped (setting disabled)'
      : 'web chat title: native rename skipped (no current edit baseline)');

    await saveConfig(enabled);
    await prepare();
    expect(await rename('Local while offer is pending')).toMatchObject({ ok: true });
    const job = webTitle.offerWebChatTitleCheck('browser');
    expect(job?.rename).toMatchObject({ title: 'Local while offer is pending' });
    await change();
    await expect(webTitle.authorizeWebChatRename('browser', { id: job!.id, conversationId, commit: true })).resolves.toBe(false);
    expect(webTitle.offerWebChatTitleCheck('browser')).toBeUndefined();
  } finally {
    info.mockRestore();
    webTitle.cancelWebChatTitleCheck();
    await saveConfig(prior);
  }
});

it('rejects a Web title result when the selected browser changes during the final session read', async () => {
  const prior = getConfig();
  const store = await import('../src/main/session/store.js');
  const webTitle = await import('../src/main/web-chat-title.js');
  const { getLog } = await import('../src/main/logger.js');
  const action = handlers.get('sessions:checkWebTitle')!;
  const session = await createSession({ conversationId: '11111111-1111-4111-8111-111111111111' });
  await store.renameSession(session.id, 'Manual title', 'manual');
  const chat = await store.getSession(session.id);
  const readTitle = vi.spyOn(webTitle, 'readWebChatTitle').mockResolvedValue('Web title');
  const readSession = vi.spyOn(store, 'getSession');
  try {
    await saveConfig({ ...prior, ui: { ...prior.ui, chatBrowser: 'chrome' },
      sessions: { ...prior.sessions, checkWebChatTitles: false } });
    expect(await action(null, { id: session.id })).toEqual({ ok: true, data: 'unavailable' });
    await saveConfig({ ...getConfig(), sessions: { ...getConfig().sessions, checkWebChatTitles: true } });
    expect(await action(null, { id: 'unknown-session' })).toEqual({ ok: true, data: 'unavailable' });
    expect(readTitle).not.toHaveBeenCalled();
    expect(await action(null, { id: session.id })).toEqual({ ok: true, data: 'different' });
    readSession.mockResolvedValueOnce(chat).mockResolvedValueOnce(null);
    expect(await action(null, { id: session.id })).toEqual({ ok: true, data: 'unavailable' });
    readSession.mockResolvedValueOnce(chat).mockImplementationOnce(async () => {
      await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, chatBrowser: 'edge' } });
      return chat;
    });
    expect(await action(null, { id: session.id })).toEqual({ ok: true, data: 'unavailable' });
    expect(getLog().map(entry => entry.message)).toEqual(expect.arrayContaining([
      'web chat title: check skipped (disabled)',
      'web chat title: check skipped (ineligible session)',
      'web chat title: comparison discarded (session changed)',
      'web chat title: comparison discarded (browser changed)'
    ]));
  } finally {
    readSession.mockRestore();
    readTitle.mockRestore();
    await saveConfig(prior);
  }
});

// #1406: the recording store held a fixed 2 GB. Settings now offers larger sizes, applied at once.
it('saves the recording storage size and applies it to the store', async () => {
  const store = await import('../src/main/session/store.js');
  await save({ ...getConfig(), sessions: { ...getConfig().sessions, storageLimitGiB: 10 } });
  expect(getConfig().sessions.storageLimitGiB).toBe(10);
  expect(await store.getImageStorage()).toMatchObject({ limitBytes: 10 * 2 ** 30 });
  // Only offered sizes are accepted.
  expect(await save({ ...getConfig(), sessions: { ...getConfig().sessions, storageLimitGiB: 3 } })).toMatchObject({ ok: false, error: 'Invalid input' });
  expect(getConfig().sessions.storageLimitGiB).toBe(10);
  await save({ ...getConfig(), sessions: { ...getConfig().sessions, storageLimitGiB: 2 } });
  expect(await store.getImageStorage()).toMatchObject({ limitBytes: 2 * 2 ** 30 });
});

// Most installs from before Automatic plugin refresh existed have it saved as off without ever
// choosing that. The app asks once; the answer is kept either way, and a settings save keeps it.
it('records the one-time answer to the automatic plugin refresh offer', async () => {
  await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, autoRefreshPlugins: false } });
  expect(getConfig().ui.autoRefreshPluginsAsked).toBe(false);
  const declined: any = await handlers.get('pluginRefresh:offer')!(null, { turnOn: false });
  expect(declined).toMatchObject({ ok: true, data: { config: { ui: { autoRefreshPlugins: false, autoRefreshPluginsAsked: true } } } });
  // A later settings save from the window does not bring the question back.
  await save({ ...getConfig(), ui: { ...getConfig().ui, theme: 'light' } });
  expect(getConfig().ui.autoRefreshPluginsAsked).toBe(true);

  await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, autoRefreshPlugins: false } });
  const accepted: any = await handlers.get('pluginRefresh:offer')!(null, { turnOn: true });
  expect(accepted).toMatchObject({ ok: true, data: { config: { ui: { autoRefreshPlugins: true, autoRefreshPluginsAsked: true } } } });
  expect(await handlers.get('pluginRefresh:offer')!(null, { turnOn: 'yes' })).toMatchObject({ ok: false });
});

describe('settings backup over IPC', () => {
  const tunnelA = 'tunnel_' + 'a'.repeat(32), tunnelB = 'tunnel_' + 'b'.repeat(32);
  // Made up for this test; not a real credential.
  const key = 'sk-fixture-' + 'k'.repeat(40);
  const exportTo = async (file: string, payload: object) => {
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: file } as never);
    return handlers.get('settings:export')!(null, payload) as Promise<any>;
  };
  const pick = async (file: string) => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [file] });
    return handlers.get('settings:importPick')!(null, undefined) as Promise<any>;
  };
  const apply = (payload: object) => handlers.get('settings:importApply')!(null, payload) as Promise<any>;
  beforeAll(() => {
    // An earlier test registers the handlers against a destroyed window; these use the live one.
    registerIpc(() => currentWindow as any, () => { quitToInstallCalls += 1; });
  });
  beforeEach(async () => {
    const { deleteAllSecrets } = await import('../src/main/secrets.js');
    await deleteAllSecrets();
    // A refused export never reaches its dialog; its queued answer must not leak into the next test.
    vi.mocked(dialog.showSaveDialog).mockReset().mockResolvedValue({ canceled: true } as never);
    vi.mocked(dialog.showOpenDialog).mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
  });
  const setUp = async (theme: 'light' | 'dark', tunnelId: string, readOnly: boolean) => {
    const base = getConfig();
    await saveConfig({ ...base, readOnly, tunnel: { ...base.tunnel, tunnelId }, ui: { ...base.ui, theme }, connectorSuffix: theme === 'dark' ? 'Mac' : 'PC' });
  };

  it('carries settings to another computer and keeps that computer\'s folders, tunnel and connector name', async () => {
    const { setSecret } = await import('../src/main/secrets.js');
    await setUp('dark', tunnelA, true);
    await setSecret('openaiApiKey', key);
    const file = path.join(dir, 'backup.json');
    expect(await exportTo(file, { includeKeys: false })).toEqual({ ok: true, data: { file: 'backup.json', keyCount: 0 } });
    const text = await fs.readFile(file, 'utf8');
    expect(text).not.toContain(key);
    expect(text).not.toContain(tunnelA);
    expect(text).not.toContain(dir);
    expect(JSON.parse(text)).toMatchObject({ format: 'chat-on-steroids-settings', version: 1, appVersion: '0.0.0', settings: { readOnly: true, ui: { theme: 'dark' } } });
    // Not even as an unset (null) entry: this computer's own settings are not in the file at all.
    const settings = JSON.parse(text).settings;
    expect(settings.tunnel?.tunnelId).toBeUndefined();
    expect('connectorSuffix' in settings).toBe(false);
    expect('browserBridgePort' in settings.ui).toBe(false);
    expect('startAtLogin' in settings.ui).toBe(false);
    // The other computer: its own tunnel, name and look.
    await setUp('light', tunnelB, false);
    const roots = getConfig().roots;
    const picked = await pick(file);
    expect(picked).toMatchObject({ ok: true, data: { file: 'backup.json', appVersion: '0.0.0', keyCount: 0 } });
    expect(picked.data.changed).toEqual(['readOnly', 'ui.theme']);
    // Read-only switched on narrows access: nothing to warn about.
    expect(picked.data.wider).toEqual([]);
    const applied = await apply({ token: picked.data.token, includeKeys: false });
    expect(applied, JSON.stringify(applied)).toMatchObject({ ok: true, data: { changedCount: 2, keyCount: 0 } });
    expect(getConfig()).toMatchObject({ readOnly: true, ui: { theme: 'dark' }, tunnel: { tunnelId: tunnelB }, connectorSuffix: 'PC', roots });
    // A token is used once.
    expect(await apply({ token: picked.data.token, includeKeys: false })).toEqual({ ok: false, error: 'Choose the backup file again.' });
  });

  it('carries saved keys only with the passphrase; a wrong one changes nothing', async () => {
    const { getSecret, setSecret, clearSecret } = await import('../src/main/secrets.js');
    await setUp('dark', tunnelA, false);
    await setSecret('openaiApiKey', key);
    await setSecret('bridgeToken', 'local-bridge-token');
    const file = path.join(dir, 'with-keys.json');
    expect(await exportTo(file, { includeKeys: true })).toEqual({ ok: false, error: 'Use a passphrase of at least 8 characters.' });
    expect(await exportTo(file, { includeKeys: true, passphrase: 'short' })).toEqual({ ok: false, error: 'Use a passphrase of at least 8 characters.' });
    expect(await exportTo(file, { includeKeys: true, passphrase: 'correct horse battery' })).toEqual({ ok: true, data: { file: 'with-keys.json', keyCount: 1 } });
    const text = await fs.readFile(file, 'utf8');
    expect(text).not.toContain(key);
    expect(text).not.toContain('local-bridge-token');
    if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    await clearSecret('openaiApiKey');
    await setUp('light', tunnelB, false);
    const picked = await pick(file);
    expect(picked.data.keyCount).toBe(1);
    expect(await apply({ token: picked.data.token, includeKeys: true, passphrase: 'wrong horse battery' }))
      .toEqual({ ok: false, error: 'That passphrase does not open the saved keys in this backup.' });
    expect(getConfig().ui.theme).toBe('light');
    expect(await getSecret('openaiApiKey')).toBeNull();
    // The same choice can be tried again with the right passphrase.
    expect(await apply({ token: picked.data.token, includeKeys: true, passphrase: 'correct horse battery' }))
      .toMatchObject({ ok: true, data: { changedCount: 1, keyCount: 1 } });
    expect(getConfig().ui.theme).toBe('dark');
    expect(await getSecret('openaiApiKey')).toBe(key);
    expect(await getSecret('bridgeToken')).toBe('local-bridge-token');
  });

  it('imports only the settings when keys are left out, even from a backup that has them', async () => {
    const { getSecret, setSecret, clearSecret } = await import('../src/main/secrets.js');
    await setUp('dark', tunnelA, false);
    await setSecret('openaiApiKey', key);
    const file = path.join(dir, 'keys-left-out.json');
    await exportTo(file, { includeKeys: true, passphrase: 'correct horse battery' });
    await clearSecret('openaiApiKey');
    await setUp('light', tunnelB, false);
    const picked = await pick(file);
    expect(await apply({ token: picked.data.token, includeKeys: false })).toMatchObject({ ok: true, data: { changedCount: 1, keyCount: 0 } });
    expect(await getSecret('openaiApiKey')).toBeNull();
  });

  it('refuses a file that is not a backup, and does nothing when a dialog is cancelled', async () => {
    const other = path.join(dir, 'package.json');
    await fs.writeFile(other, JSON.stringify({ name: 'something' }));
    expect(await pick(other)).toEqual({ ok: false, error: 'This file is not a Chat On Steroids settings backup.' });
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await handlers.get('settings:importPick')!(null, undefined)).toEqual({ ok: true, data: null });
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: true } as never);
    expect(await handlers.get('settings:export')!(null, { includeKeys: false })).toEqual({ ok: true, data: null });
    expect((await fs.readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it('applies a backup that changes nothing without saving, and says so', async () => {
    await setUp('dark', tunnelA, false);
    const file = path.join(dir, 'same.json');
    await exportTo(file, { includeKeys: false });
    const picked = await pick(file);
    expect(picked.data.changed).toEqual([]);
    expect(await apply({ token: picked.data.token, includeKeys: false })).toMatchObject({ ok: true, data: { changedCount: 0, keyCount: 0 } });
  });

  it('applies the interface language it counts', async () => {
    await setUp('dark', tunnelA, false);
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, language: 'de' } });
    const file = path.join(dir, 'german.json');
    await exportTo(file, { includeKeys: false });
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, language: 'en' } });
    const picked = await pick(file);
    expect(picked.data.changed).toEqual(['ui.language']);
    expect(await apply({ token: picked.data.token, includeKeys: false })).toMatchObject({ ok: true, data: { changedCount: 1 } });
    expect(getConfig().ui.language).toBe('de');
  });

  it('leaves out what only this computer reports, and never counts a change it would not make', async () => {
    await setUp('dark', tunnelA, false);
    const local = { browserPreferences: { overwrite: true, durations: false }, cosBrowserTrayHint: true, autoRefreshPluginsAsked: true };
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, ...local } });
    const file = path.join(dir, 'this-computer.json');
    await exportTo(file, { includeKeys: false });
    const backup = JSON.parse(await fs.readFile(file, 'utf8'));
    for (const field of Object.keys(local)) expect(backup.settings.ui).not.toHaveProperty(field);
    // A backup that has them anyway (edited by hand) changes and counts none of them.
    backup.settings.ui = { ...backup.settings.ui, browserPreferences: { overwrite: false, durations: true }, cosBrowserTrayHint: false, autoRefreshPluginsAsked: false };
    await fs.writeFile(file, JSON.stringify(backup));
    const picked = await pick(file);
    expect(picked.data.changed).toEqual([]);
    await apply({ token: picked.data.token, includeKeys: false });
    expect(getConfig().ui).toMatchObject(local);
  });

  it('refuses a short export passphrase before any saved key is read', async () => {
    const secrets = await import('../src/main/secrets.js');
    const read = vi.spyOn(secrets, 'readSecretsFor');
    try {
      expect(await exportTo(path.join(dir, 'short.json'), { includeKeys: true, passphrase: 'seven77' }))
        .toEqual({ ok: false, error: 'Use a passphrase of at least 8 characters.' });
      expect(read).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });

  it.each([false, true])('finishes an import after a later step fails (master Off=%s)', async masterOff => {
    const { setSecret, clearSecret, getSecret } = await import('../src/main/secrets.js');
    const controlApi = await import('../src/main/control-api.js');
    await setUp('dark', tunnelA, false);
    await saveConfig({ ...getConfig(), controlApi: { enabled: true, allowActions: false }, ui: { ...getConfig().ui, language: 'de' } });
    await setSecret('openaiApiKey', key);
    const file = path.join(dir, 'control-api-fails.json');
    await exportTo(file, { includeKeys: true, passphrase: 'correct horse battery' });
    await clearSecret('openaiApiKey');
    await setUp('light', tunnelA, false);
    await saveConfig({ ...getConfig(), controlApi: { enabled: false, allowActions: false }, ui: { ...getConfig().ui, language: 'en' } });
    if (masterOff) await saveConfig({ ...getConfig(), goal: { ...getConfig().goal, enabled: true } });
    const stop = vi.spyOn(await import('../src/main/goal.js'), 'persistMasterGoalStopNow');
    if (masterOff) stop.mockRejectedValue(new Error('Off write failed'));
    const start = vi.spyOn(controlApi, 'startControlApi').mockRejectedValue(new Error('control API could not start'));
    try {
      const picked = await pick(file);
      const applied = await apply({ token: picked.data.token, includeKeys: true, passphrase: 'correct horse battery' });
      expect(applied).toMatchObject({ ok: true, data: { keyCount: 1, warnings: [masterOff ? 'Off write failed' : 'control API could not start'] } });
      expect(start).toHaveBeenCalledOnce();
      expect(getConfig()).toMatchObject({ controlApi: { enabled: true }, ui: { theme: 'dark', language: 'de' } });
      expect(await getSecret('openaiApiKey')).toBe(key);
    } finally { stop.mockRestore(); start.mockRestore(); await saveConfig({ ...getConfig(), controlApi: { enabled: false, allowActions: false } }); }
  });

  it('puts back a switch that was never changed when the backup was made', async () => {
    await setUp('dark', tunnelA, false);
    const before = getConfig();
    const { developerMode: _, ...ui } = before.ui;
    await saveConfig({ ...before, ui });
    const file = path.join(dir, 'unset-switch.json');
    await exportTo(file, { includeKeys: false });
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, developerMode: true } });
    const picked = await pick(file);
    expect(picked).toMatchObject({ ok: true, data: { changed: ['ui.developerMode'] } });
    expect(await apply({ token: picked.data.token, includeKeys: false })).toMatchObject({ ok: true });
    expect(getConfig().ui.developerMode).not.toBe(true);
  });

  it('finishes an import when publishing the connector fails after the save, and a second import is not refused as changed', async () => {
    const connection = await import('../src/main/connection.js');
    await setUp('dark', tunnelA, false);
    const file = path.join(dir, 'publish-fails.json');
    await exportTo(file, { includeKeys: false });
    await setUp('light', tunnelA, false);
    const publish = vi.spyOn(connection, 'applySettings').mockRejectedValueOnce(new Error('connector could not be published'));
    try {
      const picked = await pick(file);
      const applied = await apply({ token: picked.data.token, includeKeys: false });
      expect(applied).toMatchObject({ ok: true, data: { warnings: ['connector could not be published'] } });
      expect(getConfig().ui.theme).toBe('dark');
      // Nothing is left half done: the same file can be imported again, and changes nothing.
      const again = await pick(file);
      expect(again).toMatchObject({ ok: true, data: { changed: [] } });
    } finally { publish.mockRestore(); }
  });

  it('still reports a failed step to the Settings form, after the rest of the save ran', async () => {
    const connection = await import('../src/main/connection.js');
    const controlApi = await import('../src/main/control-api.js');
    const base = getConfig();
    await saveConfig({ ...base, controlApi: { enabled: false, allowActions: false } });
    const publish = vi.spyOn(connection, 'applySettings').mockRejectedValueOnce(new Error('connector could not be published'));
    const start = vi.spyOn(controlApi, 'startControlApi').mockResolvedValue(undefined as never);
    try {
      const before = getConfig();
      const saved = await save({ ...before, controlApi: { enabled: true, allowActions: false } }, before);
      expect(saved).toMatchObject({ ok: false, error: 'connector could not be published' });
      expect(getConfig().controlApi.enabled).toBe(true);
      // The steps after the failed one still ran.
      expect(start).toHaveBeenCalled();
    } finally { publish.mockRestore(); start.mockRestore(); await saveConfig({ ...getConfig(), controlApi: { enabled: false, allowActions: false } }); }
  });

  it('leaves out this computer\'s login item, and refuses keys an unreadable key store could not take before changing anything', async () => {
    const secrets = await import('../src/main/secrets.js');
    await setUp('dark', tunnelA, false);
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, startAtLogin: true } });
    await secrets.setSecret('openaiApiKey', key);
    const file = path.join(dir, 'login-item.json');
    await exportTo(file, { includeKeys: true, passphrase: 'correct horse battery' });
    expect(JSON.parse(await fs.readFile(file, 'utf8')).settings.ui).not.toHaveProperty('startAtLogin');
    await setUp('light', tunnelA, false);
    const unreadable = vi.spyOn(secrets, 'storedSecretsUnreadable').mockReturnValue(true);
    try {
      const picked = await pick(file);
      expect(await apply({ token: picked.data.token, includeKeys: true, passphrase: 'correct horse battery' }))
        .toEqual({ ok: false, error: "The saved keys on this computer cannot be read, so the backup's keys cannot be added. Import without them." });
      expect(getConfig().ui.theme).toBe('light');
    } finally { unreadable.mockRestore(); await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, startAtLogin: false } }); }
  });

  it('reports keys that could not be stored after the settings were imported, and counts none', async () => {
    const secrets = await import('../src/main/secrets.js');
    await setUp('dark', tunnelA, false);
    await secrets.setSecret('openaiApiKey', key);
    const file = path.join(dir, 'keys-fail.json');
    await exportTo(file, { includeKeys: true, passphrase: 'correct horse battery' });
    await setUp('light', tunnelA, false);
    const write = vi.spyOn(secrets, 'setSecrets').mockRejectedValue(new Error('keychain locked'));
    try {
      const picked = await pick(file);
      expect(await apply({ token: picked.data.token, includeKeys: true, passphrase: 'correct horse battery' })).toMatchObject({ ok: true,
        data: { keyCount: 0, warnings: ['The settings were imported, but the saved keys could not be stored. Add them again in Settings.'] } });
      expect(getConfig().ui.theme).toBe('dark');
    } finally { write.mockRestore(); }
  });

  it('refuses a backup with a setting value this version does not accept, in a sentence of its own', async () => {
    await setUp('dark', tunnelA, false);
    const file = path.join(dir, 'invalid-value.json');
    await exportTo(file, { includeKeys: false });
    const backup = JSON.parse(await fs.readFile(file, 'utf8'));
    backup.settings.ui.theme = 'cyan';
    await fs.writeFile(file, JSON.stringify(backup));
    await setUp('light', tunnelA, false);
    expect(await pick(file)).toEqual({ ok: false, error: 'This backup has a setting this version does not accept, so nothing was imported.' });
    expect(getConfig().ui.theme).toBe('light');
  });

  it('refuses an import whose preview no longer matches the settings, and changes nothing', async () => {
    await setUp('dark', tunnelA, false);
    const file = path.join(dir, 'stale.json');
    await exportTo(file, { includeKeys: false });
    await setUp('light', tunnelA, false);
    const picked = await pick(file);
    expect(picked.data).toMatchObject({ changed: ['ui.theme'], wider: [] });
    // Read-only goes on after the preview: applying now would turn it off without the warning.
    await setUp('light', tunnelA, true);
    expect(await apply({ token: picked.data.token, includeKeys: false }))
      .toEqual({ ok: false, error: 'Your settings changed after the file was chosen. Choose it again.' });
    expect(getConfig()).toMatchObject({ readOnly: true, ui: { theme: 'light' } });
    expect(await apply({ token: picked.data.token, includeKeys: false })).toEqual({ ok: false, error: 'Choose the backup file again.' });
  });

  it('refuses a same-field settings change after the import preview', async () => {
    await saveConfig({ ...getConfig(), commandAllowlist: { enabled: true, mode: 'allow', rules: ['git status'] } });
    const file = path.join(dir, 'stale-rules.json');
    await exportTo(file, { includeKeys: false });
    await saveConfig({ ...getConfig(), commandAllowlist: { enabled: true, mode: 'allow', rules: ['git diff'] } });
    const picked = await pick(file);
    expect(picked.data).toMatchObject({ changed: ['commandAllowlist.rules'], wider: ['commandAllowlist'] });
    await saveConfig({ ...getConfig(), commandAllowlist: { enabled: true, mode: 'allow', rules: ['pwd'] } });
    expect(await apply({ token: picked.data.token, includeKeys: false }))
      .toEqual({ ok: false, error: 'Your settings changed after the file was chosen. Choose it again.' });
    expect(getConfig().commandAllowlist.rules).toEqual(['pwd']);
  });

  it('checks the import preview inside the settings mutation queue', async () => {
    const { updateConfig } = await import('../src/main/config.js');
    await setUp('dark', tunnelA, false);
    const file = path.join(dir, 'queued-save.json');
    await exportTo(file, { includeKeys: false });
    await setUp('light', tunnelA, false);
    const picked = await pick(file);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const saving = updateConfig(async config => { enter(); await gate; return { ...config, readOnly: true }; });
    await entered;
    const importing = apply({ token: picked.data.token, includeKeys: false });
    release(); await saving;
    expect(await importing).toEqual({ ok: false, error: 'Your settings changed after the file was chosen. Choose it again.' });
    expect(getConfig()).toMatchObject({ readOnly: true, ui: { theme: 'light' } });
  });

  it('keeps per-computer changes made after choosing a portable settings backup', async () => {
    await setUp('dark', tunnelA, false);
    const file = path.join(dir, 'portable-preview.json');
    await exportTo(file, { includeKeys: false });
    await setUp('light', tunnelA, false);
    const picked = await pick(file);
    await saveConfig({ ...getConfig(), connectorSuffix: 'Other', tunnel: { ...getConfig().tunnel, tunnelId: tunnelB } });
    expect(await apply({ token: picked.data.token, includeKeys: false })).toMatchObject({ ok: true });
    expect(getConfig()).toMatchObject({ connectorSuffix: 'Other', tunnel: { tunnelId: tunnelB }, ui: { theme: 'dark' } });
  });

  it('does not overwrite a newer language choice after the import settings commit', async () => {
    const { updateConfig } = await import('../src/main/config.js');
    const connection = await import('../src/main/connection.js');
    await setUp('dark', tunnelA, false);
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, language: 'de' } });
    const file = path.join(dir, 'language-commit.json');
    await exportTo(file, { includeKeys: false });
    await setUp('light', tunnelA, false);
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, language: 'en' } });
    const picked = await pick(file);
    const publish = vi.spyOn(connection, 'applySettings').mockImplementationOnce(async () => {
      // A window changes language after the import's settings save, while its runtime effects finish.
      await updateConfig(config => ({ ...config, ui: { ...config.ui, language: 'fr' } }));
    });
    try {
      expect(await apply({ token: picked.data.token, includeKeys: false })).toMatchObject({ ok: true });
      expect(getConfig().ui.language).toBe('fr');
    } finally { publish.mockRestore(); }
  });

});

describe('phone notifications over IPC', () => {
  const phone = (over: Record<string, unknown> = {}) => ({ enabled: true, ntfy: true, server: 'https://ntfy.sh/', topic: 'cos-fixturetopic234567', needsYou: true, failures: true,
    finishedAfterMinutes: 5, onlyWhenAway: true, quietHours: null, includeDetails: false, ...over });
  beforeAll(() => {
    // An earlier test registers the handlers against a destroyed window; these use the live one.
    registerIpc(() => currentWindow as any, () => { quitToInstallCalls += 1; });
  });

  it('saves the settings with the server tidied, and refuses a bad topic or server only while on', async () => {
    const base = getConfig();
    expect((await save({ ...base, ui: { ...base.ui, phonePush: phone() } }, base)).ok).toBe(true);
    expect(getConfig().ui.phonePush).toMatchObject({ enabled: true, server: 'https://ntfy.sh', topic: 'cos-fixturetopic234567' });
    const now = getConfig();
    expect(await save({ ...now, ui: { ...now.ui, phonePush: phone({ topic: 'has space' }) } }, now))
      .toEqual({ ok: false, error: 'Choose a topic of letters, digits, - and _ (up to 64).' });
    expect(await save({ ...now, ui: { ...now.ui, phonePush: phone({ server: 'https://ntfy.sh/mytopic' }) } }, now))
      .toEqual({ ok: false, error: 'Enter the address of an ntfy server, such as https://ntfy.sh.' });
    // Switched off, a half-filled form still saves.
    expect((await save({ ...now, ui: { ...now.ui, phonePush: phone({ enabled: false, topic: '' }) } }, now)).ok).toBe(true);
    expect(getConfig().ui.phonePush).toMatchObject({ enabled: false, topic: '' });
  });

  // #1934: with ntfy off (Telegram only), its topic and server are not asked for, and an older form
  // without the switch leaves it as it is.
  it('needs no ntfy topic with ntfy off, and keeps the switch through a form that has none', async () => {
    const base = getConfig();
    const first = await save({ ...base, ui: { ...base.ui, phonePush: phone({ ntfy: false, topic: '', server: '' }) } }, base);
    expect(first.ok).toBe(true);
    expect(getConfig().ui.phonePush).toMatchObject({ enabled: true, ntfy: false, topic: '' });
    const now = getConfig();
    const { ntfy: _ntfy, ...older } = phone({ ntfy: false, topic: '', server: '', includeDetails: true });
    expect((await save({ ...now, ui: { ...now.ui, phonePush: older as never } }, now)).ok).toBe(true);
    expect(getConfig().ui.phonePush).toMatchObject({ ntfy: false, includeDetails: true });
    const later = getConfig();
    expect(await save({ ...later, ui: { ...later.ui, phonePush: phone({ ntfy: true, topic: '' }) } }, later))
      .toEqual({ ok: false, error: 'Choose a topic of letters, digits, - and _ (up to 64).' });
  });

  // Telegram phase 2 (2026-10-31): replies as messages stay off until switched on, and a form without
  // the switch (an older window or backup) leaves it as it is.
  it('keeps the Telegram reply switch off by default and through a form that has none', async () => {
    const base = getConfig();
    expect((await save({ ...base, ui: { ...base.ui, phonePush: phone() } }, base)).ok).toBe(true);
    expect(getConfig().ui.phonePush?.telegramSteer).toBeUndefined();
    const on = getConfig();
    expect((await save({ ...on, ui: { ...on.ui, phonePush: phone({ telegramSteer: true }) } }, on)).ok).toBe(true);
    expect(getConfig().ui.phonePush).toMatchObject({ telegramSteer: true });
    const now = getConfig();
    expect((await save({ ...now, ui: { ...now.ui, phonePush: phone({ includeDetails: true }) } }, now)).ok).toBe(true);
    expect(getConfig().ui.phonePush).toMatchObject({ telegramSteer: true, includeDetails: true });
    const later = getConfig();
    expect((await save({ ...later, ui: { ...later.ui, phonePush: phone({ telegramSteer: false }) } }, later)).ok).toBe(true);
    expect(getConfig().ui.phonePush).toMatchObject({ telegramSteer: false });
  });

  it('checks the settings as they will be saved, not the stale form, and logs a refusal', async () => {
    const { getLog } = await import('../src/main/logger.js');
    // Off, with a topic: the form the renderer still shows.
    const base = getConfig();
    expect((await save({ ...base, ui: { ...base.ui, phonePush: phone({ enabled: false }) } }, base)).ok).toBe(true);
    const stale = getConfig();
    // Meanwhile another window clears the topic.
    expect((await save({ ...stale, ui: { ...stale.ui, phonePush: phone({ enabled: false, topic: '' }) } }, stale)).ok).toBe(true);
    // The stale form only turns it on: alone it looks complete, merged it has no topic.
    expect(await save({ ...stale, ui: { ...stale.ui, phonePush: phone({ enabled: true }) } }, stale))
      .toEqual({ ok: false, error: 'Choose a topic of letters, digits, - and _ (up to 64).' });
    expect(getConfig().ui.phonePush).toMatchObject({ enabled: false, topic: '' });
    expect(getLog().some(entry => entry.message.includes('settings save refused: Choose a topic of letters'))).toBe(true);
  });

  it('never lets a damaged saved phone setting block other saves, or the save that repairs it', async () => {
    // A hand-edited or older config: on, with no topic and a server with a path.
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, phonePush: phone({ topic: '', server: 'https://ntfy.sh/mytopic' }) } });
    const stored = getConfig();
    // An unrelated change carries the stored phone settings unchanged: it saves.
    expect((await save({ ...stored, ui: { ...stored.ui, theme: 'light' } }, stored)).ok).toBe(true);
    // Editing the phone settings is checked: still bad is refused, repaired or switched off saves.
    const now = getConfig();
    expect(await save({ ...now, ui: { ...now.ui, phonePush: phone({ topic: '' }) } }, now)).toMatchObject({ ok: false });
    expect((await save({ ...now, ui: { ...now.ui, phonePush: phone() } }, now)).ok).toBe(true);
    const fixed = getConfig();
    expect((await save({ ...fixed, ui: { ...fixed.ui, phonePush: phone({ enabled: false, topic: '' }) } }, fixed)).ok).toBe(true);
  });

  it('merges field by field, so a form from before a change does not undo it', async () => {
    const base = getConfig();
    await save({ ...base, ui: { ...base.ui, phonePush: phone() } }, base);
    const before = getConfig();
    // Another window turned on details meanwhile.
    await save({ ...before, ui: { ...before.ui, phonePush: phone({ server: 'https://ntfy.sh', includeDetails: true }) } }, before);
    // This form still shows details off and changes only the quiet hours.
    expect((await save({ ...before, ui: { ...before.ui, phonePush: { ...before.ui.phonePush!, quietHours: { from: '22:00', to: '07:00' } } } }, before)).ok).toBe(true);
    expect(getConfig().ui.phonePush).toMatchObject({ includeDetails: true, quietHours: { from: '22:00', to: '07:00' } });
  });

  it('keeps the access token in secure storage and says only whether one is saved', async () => {
    const { getSecret } = await import('../src/main/secrets.js');
    const saved = await handlers.get('phonePush:token')!(null, { token: '  tk_fixture  ' }) as any;
    expect(saved).toMatchObject({ ok: true, data: { hasPhonePushToken: true } });
    expect(JSON.stringify(saved)).not.toContain('tk_fixture');
    expect(await getSecret('ntfyToken')).toBe('tk_fixture');
    expect(await handlers.get('phonePush:token')!(null, { token: 'tk_fixture with gap' })).toEqual({ ok: false, error: 'An access token is letters, digits and symbols, without spaces.' });
    const { getLog } = await import('../src/main/logger.js');
    const refused = getLog().filter(entry => entry.message.startsWith('phone push: access token'));
    expect(refused.at(-1)?.message).toBe('phone push: access token not saved: it has spaces or other characters a token cannot have');
    expect(refused.some(entry => entry.message.includes('tk_fixture'))).toBe(false);
    expect(await handlers.get('phonePush:token')!(null, { token: '' })).toMatchObject({ ok: true, data: { hasPhonePushToken: false } });
    expect(await getSecret('ntfyToken')).toBeNull();
  });
});

// #1919: only a message the person wrote carries a moved chat's folder line.
it('tells a person\'s message from the app\'s own', () => {
  const base = { id: 'i1', sessionId: 's1', text: 'Next step', mode: 'auto', state: 'queued' } as never as Parameters<typeof personsMessage>[0];
  expect(personsMessage(base)).toBe(true);
  expect(personsMessage({ ...base, scheduled: { scheduleId: 'x', dueAt: 1, late: false } } as never)).toBe(true);
  for (const own of [{ opening: true }, { recovery: { questionId: 'q' } }, { continuedFrom: 'recovery' }, { purpose: 'decision' },
    { purpose: 'rotation' }, { finishOwner: 'f' }, { mode: 'finish', authoredSource: 'none' }, { authoredSource: 'none' }]) expect(personsMessage({ ...base, ...own } as never)).toBe(false);
  // A message the person wrote and queued for the finish is still theirs (CodeRabbit on #1981).
  expect(personsMessage({ ...base, mode: 'finish', authoredSource: 'text' } as never)).toBe(true);
});

describe('removing a new chat before its first Send is confirmed', () => {
  it.each(['queued', 'claimed', 'authorized'] as const)(
    'does not restore the removed opening or offer it to a browser after restart (%s)',
    async state => {
      const outbox = await import('../src/main/session/input.js');
      const { randomUUID } = await import('node:crypto');
      const id = randomUUID();
      const args = { id, sessionId: null, text: 'Synthetic first message', mode: 'auto' as const,
        dueAt: Date.now(), model: null, reasoningEffort: null };
      await writeDurableNow('session-input', []);
      outbox.resetInputForTests();
      try {
        const row = await outbox.enqueueInput(args);
        expect(row).toMatchObject({ id, opening: true, state: 'queued', sessionId: id });
        expect(await getSession(id)).not.toBeNull();
        expect(await outbox.pendingBrowserInputs()).toContainEqual({ id, conversationId: null });
        if (state !== 'queued') expect(await outbox.claimBrowserInput(id, 'test-page', null, true)).not.toBeNull();
        if (state === 'authorized') expect(await outbox.authorizeBrowserInput(id, 'test-page', null)).toBe(true);
        const other = await outbox.enqueueInput({ ...args, id: randomUUID(), text: 'Another queued opening' });

        expect(await handlers.get('sessions:delete')!(null, { id })).toMatchObject({ ok: true });
        expect(await getSession(id)).toBeNull();
        await flushDurable();
        outbox.resetInputForTests();
        resetSessionStoreForTests();

        expect((await outbox.pendingBrowserInputs()).map(row => row.id)).toEqual([other.id]);
        expect(await getSession(id)).toBeNull();
        const repeatedAdmission = await outbox.enqueueInput(args);
        expect(repeatedAdmission.state).toBe('cancelled');
        expect(outbox.deliveryProof(repeatedAdmission)).toBe(state === 'authorized' ? 'unconfirmed' : 'not_sent');
        expect(await outbox.claimBrowserInput(id, 'test-page', null, true)).toBeNull();
        expect(await outbox.authorizeBrowserInput(id, 'test-page', null)).toBe(false);
        expect(await outbox.acknowledgeBrowserInput(id, 'test-page', randomUUID(), randomUUID())).toBe(false);
        expect(await getSession(id)).toBeNull();
      } finally {
        await writeDurableNow('session-input', []);
        outbox.resetInputForTests();
      }
    });

  it('keeps the reservation and queued opening when the outbox cannot save its removal', async () => {
    const outbox = await import('../src/main/session/input.js');
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    await writeDurableNow('session-input', []);
    outbox.resetInputForTests();
    const rename = fs.rename.bind(fs);
    try {
      await outbox.enqueueInput({ id, sessionId: null, text: 'Synthetic first message', mode: 'auto',
        dueAt: Date.now(), model: null, reasoningEffort: null });
      const refuseOutbox = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to === path.join(dir, 'state', 'session-input.json')) throw Object.assign(new Error('Disk is full'), { code: 'ENOSPC' });
        return rename(from, to);
      });
      try {
        expect(await handlers.get('sessions:delete')!(null, { id })).toMatchObject({ ok: false });
        expect(await getSession(id)).not.toBeNull();
        expect((await outbox.pendingBrowserInputs()).map(row => row.id)).toEqual([id]);
      } finally {
        refuseOutbox.mockRestore();
      }
    } finally {
      await writeDurableNow('session-input', []);
      outbox.resetInputForTests();
    }
  });

  it('refuses to delete a queued opening with damaged session metadata', async () => {
    const outbox = await import('../src/main/session/input.js');
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    await writeDurableNow('session-input', []);
    outbox.resetInputForTests();
    try {
      await outbox.enqueueInput({ id, sessionId: null, text: 'Synthetic first message', mode: 'auto',
        dueAt: Date.now(), model: null, reasoningEffort: null });
      const meta = path.join(dir, 'sessions', id, 'meta.json');
      await fs.writeFile(meta, '{damaged');
      await fs.rm(path.join(dir, 'sessions', id, 'meta.backup.json'), { force: true });
      resetSessionStoreForTests();
      expect(await getSession(id)).toBeNull();

      expect(await handlers.get('sessions:delete')!(null, { id })).toMatchObject({
        ok: false, error: 'The session exists but its metadata could not be read.'
      });
      expect(await fs.readFile(meta, 'utf8')).toBe('{damaged');
      expect(await readDurable('session-input')).toMatchObject([{ id, state: 'queued' }]);
    } finally {
      await writeDurableNow('session-input', []);
      outbox.resetInputForTests();
    }
  });

  it('refuses a retry between opening retirement and history removal', async () => {
    const outbox = await import('../src/main/session/input.js');
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID(), retryId = randomUUID();
    const args = { id, sessionId: null, text: 'Synthetic first message', mode: 'auto' as const,
      dueAt: Date.now(), model: null, reasoningEffort: null };
    await writeDurableNow('session-input', []);
    outbox.resetInputForTests();
    try {
      await outbox.enqueueInput(args);
      const gate = faultGate();
      const rm = fs.rm.bind(fs);
      const holdRemoval = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (target === path.join(dir, 'sessions', id)) await gate.hold();
        return rm(target, options);
      });
      const removing = handlers.get('sessions:delete')!(null, { id });
      try {
        await gate.entered;
        expect(await readDurable('session-input')).toMatchObject([{ id, state: 'cancelled' }]);
        await expect(outbox.enqueueInput({ ...args, id: retryId, sessionId: id })).rejects.toThrow('This session is already being deleted');
        const { getLog } = await import('../src/main/logger.js');
        expect(getLog().filter(entry => entry.message === `session ${id}: refused enqueue input because local deletion is in progress`)).toHaveLength(1);
      } finally {
        gate.release();
        await removing;
        holdRemoval.mockRestore();
      }
      expect(await removing).toMatchObject({ ok: true });
      await flushDurable();
      outbox.resetInputForTests();
      resetSessionStoreForTests();
      expect(await outbox.pendingBrowserInputs()).toEqual([]);
      expect(await getSession(id)).toBeNull();
    } finally {
      await writeDurableNow('session-input', []);
      outbox.resetInputForTests();
    }
  });
});

it.each(['text drop', 'file drop', 'picker', 'local project', 'server snapshot'] as const)('keeps an aged draft attachment across %s and prunes it after release', async source => {
  const event = { sender: {} };
  const stage = async (text: string) => {
    const result = await handlers.get('sessions:attachText')!(event, { text }) as any;
    expect(result.ok).toBe(true);
    return result.data;
  };
  const retain = async (ids: string[]) => handlers.get('sessions:retainDraftAttachments')?.(event, { ids });
  const { readInputAttachmentChunk } = await import('../src/main/session/input-attachments.js');
  const logger = await import('../src/main/logger.js');
  const log = vi.spyOn(logger, 'logInfo');
  const kept = await stage('Still in a draft');
  const abandoned = await stage('No longer in a draft');
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const stagedPath = (id: string) => path.join(dir, 'input-attachments', id);
  for (const file of [kept, abandoned]) await fs.utimes(stagedPath(file.id), old, old);
  try {
    const hold = await retain([kept.id]);
    if (source === 'text drop') await stage('Another attachment');
    else if (source === 'file drop') {
      expect(await handlers.get('sessions:dropFiles')!(event, { files: [
        { name: 'drop.txt', bytes: new Uint8Array([1, 2, 3]) }
      ] })).toMatchObject({ ok: true });
    } else if (source === 'server snapshot') {
      const { file, projectId } = await attachmentProjectFixture('attach-server-snapshot');
      const projectFiles = await import('../src/main/project-files.js');
      const cleanup = vi.fn(async () => fs.rm(file));
      const snapshot = vi.spyOn(projectFiles, 'serverFileSnapshot').mockResolvedValueOnce({ file, cleanup });
      try {
        expect(await handlers.get('projectFiles:attach')!(event, { projectId, path: 'report.txt' })).toMatchObject({ ok: true });
        expect(cleanup).toHaveBeenCalledOnce();
      } finally { snapshot.mockRestore(); }
    } else {
      const { file, projectId } = await attachmentProjectFixture('attach-' + source.replace(' ', '-'));
      if (source === 'picker') {
        vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [file] });
        expect(await handlers.get('sessions:files')!(event, undefined)).toMatchObject({ ok: true });
      } else {
        expect(await handlers.get('projectFiles:attach')!(event, { projectId, path: 'report.txt' })).toMatchObject({ ok: true });
      }
    }
    await expect(fs.stat(stagedPath(abandoned.id))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readInputAttachmentChunk(kept, 0)).resolves.toBe(Buffer.from('Still in a draft').toString('base64'));
    expect(hold).toMatchObject({ ok: true });
    expect(log.mock.calls.filter(([message]) => message.startsWith('attachment cleanup:'))).toEqual([
      ['attachment cleanup: kept 1 expired attachment(s) still referenced by a draft or the outbox']
    ]);

    expect(await retain([])).toMatchObject({ ok: true });
    await stage('Cleanup after release');
    await expect(fs.stat(stagedPath(kept.id))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    log.mockRestore();
    await retain([]);
  }
});

async function attachmentProjectFixture(name: string) {
  currentWindow = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn(), isDestroyed: () => false, webContents: { send: vi.fn() } };
  const folder = path.join(dir, name), file = path.join(folder, 'report.txt');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(file, 'Synthetic project file');
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [folder] });
  const project = await handlers.get('projects:add')!(null, { chatgpt: 'later' }) as any;
  expect(project).toMatchObject({ ok: true, data: { name } });
  return { projectId: project.data.id, file };
}

it('keeps an aged attachment when Send takes ownership during project-file staging', async () => {
  const outbox = await import('../src/main/session/input.js');
  const projectFiles = await import('../src/main/project-files.js');
  const { randomUUID } = await import('node:crypto');
  const { readInputAttachmentChunk } = await import('../src/main/session/input-attachments.js');
  await writeDurableNow('session-input', []);
  outbox.resetInputForTests();
  const event = { sender: {} };
  const { projectId } = await attachmentProjectFixture('staged-send-race');
  const staged = await handlers.get('sessions:attachText')!(event, { text: 'Draft becomes queued' }) as any;
  expect(staged.ok).toBe(true);
  const attachment = staged.data;
  const retain = (ids: string[]) => handlers.get('sessions:retainDraftAttachments')!(event, { ids });
  const target = projectFiles.projectFileTarget;
  const gate = faultGate();
  const spy = vi.spyOn(projectFiles, 'projectFileTarget').mockImplementationOnce(target).mockImplementationOnce(async (...args) => {
    await gate.hold();
    return target(...args);
  });
  await retain([attachment.id]);
  const attaching = handlers.get('projectFiles:attach')!(event, { projectId, path: 'report.txt' });
  try {
    await gate.entered;
    const message = await outbox.enqueueInput({ id: randomUUID(), sessionId: null, text: 'Synthetic send',
      mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null, attachments: [attachment] });
    expect(message.state).toBe('queued');
    await retain([]);
    // Admission renews mtime. Model an aged file by the time the delayed attachment request resumes.
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await fs.utimes(path.join(dir, 'input-attachments', attachment.id), old, old);
    gate.release();
    expect(await attaching).toMatchObject({ ok: true });
    await expect(readInputAttachmentChunk(attachment, 0)).resolves.toBe(Buffer.from('Draft becomes queued').toString('base64'));
    expect(await outbox.cancelInput(message.id)).toBe(true);
    expect(await handlers.get('sessions:attachText')!(event, { text: 'Sweep after cancellation' })).toMatchObject({ ok: true });
    await expect(readInputAttachmentChunk(attachment, 0)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    gate.release();
    await attaching;
    spy.mockRestore();
    await retain([]);
    await writeDurableNow('session-input', []);
    outbox.resetInputForTests();
  }
});

it('checks a group assignment against the project after a queued chat move completes', async () => {
  const groups = await import('../src/main/chat-groups.js');
  const projects = await import('../src/main/projects.js');
  const store = await import('../src/main/session/store.js');
  const { validateNewRoot } = await import('../src/main/sandbox.js');
  groups.resetChatGroupsForTests();
  const root = await validateNewRoot(await fs.mkdtemp(path.join(dir, 'group-race-')), []);
  await fs.mkdir(path.join(root, 'first')); await fs.mkdir(path.join(root, 'second'));
  await saveConfig({ ...getConfig(), roots: [{ name: 'work', path: root }] });
  const first = await projects.addProject(path.join(root, 'first'));
  const second = await projects.addProject(path.join(root, 'second'));
  const chat = await store.createSession({ title: 'Group assignment race' });
  await projects.assignSessionProject(chat.id, first.id);
  const { group: oldGroup } = await groups.createChatGroup(first.id, 'Old', () => true);
  const { group: newGroup } = await groups.createChatGroup(second.id, 'New', () => true);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = store.moveSessionProject;
  const pause = vi.spyOn(store, 'moveSessionProject').mockImplementation(async (...args) => { enter(); await gate; return original(...args); });
  const moving = projects.moveChatWithGroup(chat.id, second.id, newGroup.id);
  let assigning: Promise<any> | undefined;
  try {
    await entered;
    assigning = handlers.get('chatGroups:assign')!(null, { sessionId: chat.id, groupId: oldGroup.id });
    release(); await moving;
    expect(await assigning).toEqual({ ok: false, error: "This chat is not in that group's project" });
    expect((await groups.chatGroupsState()).members[chat.id]).toBe(newGroup.id);
  } finally { release(); await moving; await assigning; pause.mockRestore(); }
});

it('admits a pasted ChatGPT chat address longer than a word search may be, and still refuses a long word search (#1989)', async () => {
  const conversation = '88888888-aaaa-4bbb-8ccc-888888888888';
  const session = await createSession({ conversationId: conversation, title: 'Addressed chat' });
  const search = (query: string) => handlers.get('sessions:search')!(null, { query }) as Promise<any>;
  const address = `https://chatgpt.com/c/${conversation}?x=${'a'.repeat(150)}`;
  expect(address.length).toBeGreaterThan(200);
  expect((await search(address)).data.results.map((result: { id: string }) => result.id)).toEqual([session.id]);
  expect(await search('word '.repeat(41))).toMatchObject({ ok: false });
  expect(await search(`${address}${'a'.repeat(300)}`)).toMatchObject({ ok: false });
});
