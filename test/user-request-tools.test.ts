import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers.js';
import type { ToolResult } from '../src/main/mcp/kernel.js';

vi.mock('electron', () => ({
  app: { on: vi.fn(), getPath: () => '', getVersion: () => '0.0.0', getAppPath: () => process.cwd(), isPackaged: false },
  safeStorage: { isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString(), shouldReEncrypt: false }) },
  BrowserWindow: class {}, clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openExternal: async () => undefined, openPath: async () => '' }, nativeTheme: { themeSource: 'system' }
}));

const config = await import('../src/main/config.js');
const { createRegistrar } = await import('../src/main/mcp/kernel.js');
const { registerUserRequestTools } = await import('../src/main/mcp/user-request-tools.js');
const { emptyEvidence, runInCallContext } = await import('../src/main/mcp/call-context.js');
const { getLog, resetLoggerForTests } = await import('../src/main/logger.js');
const store = await import('../src/main/session/store.js');
const { USER_REQUEST_LIMITS } = await import('../src/shared/user-requests.js');

type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;
let directory: string;
let approved: string;
const handlers = new Map<string, Handler>();

beforeAll(async () => {
  directory = await makeTempDir('cos-user-request-tools-');
  approved = path.join(directory, 'approved');
  await fs.mkdir(approved, { recursive: true });
  config.initConfigPath(directory);
  store.initSessionStore(directory);
});
beforeEach(() => { resetLoggerForTests(); });
afterAll(async () => {
  store.resetSessionStoreForTests();
  resetLoggerForTests();
  await removeTempDir(directory);
});

function register(options: { command?: boolean; sessionTools?: boolean } = {}) {
  const current = config.getConfig();
  const caps = { ...config.effectiveCapabilities(current), command: options.command ?? true };
  const registrar = createRegistrar(null, { roots: [{ name: 'approved', path: approved }], caps, readOnly: false, agentTools: false,
    sessionTools: options.sessionTools ?? true, exposedFinishTool: false }, 'core');
  registrar.register = ((name: string, _declaration: unknown, callback: Handler) => { handlers.set(name, callback); }) as typeof registrar.register;
  registerUserRequestTools(registrar);
}

function call(tool: string, args: Record<string, unknown>, caller: { sessionId: string | null; conversationId: string | null }) {
  const handler = handlers.get(tool);
  if (!handler) throw new Error(`${tool} was not registered`);
  return runInCallContext({ startedAt: Date.now(), transportKey: null, agent: null, outcome: null, evidence: emptyEvidence(),
    caller: { transportKey: null, requestId: null, ...caller } }, () => handler(args));
}
const textOf = (result: ToolResult) => result.content.map(part => ('text' in part ? part.text : '')).join('\n');
const step = (command: string) => ({ command, purpose: 'Needs the person to sign in first.' });
const chat = async (conversationId: string) => {
  const session = await store.createSession({ conversationId });
  return { session, caller: { sessionId: session.id, conversationId } };
};

it('registers both tools, and refuses each when recording is off or Run programs is not on', async () => {
  register();
  expect([...handlers.keys()].sort()).toEqual(['ask_user_to_run', 'user_request_status']);
  const { session, caller } = await chat('urt-refusals');
  const request = await call('ask_user_to_run', step('make release'), caller);
  const id = /ur_[a-z0-9]{12}/.exec(textOf(request))![0];

  register({ command: false });
  for (const [tool, args] of [['ask_user_to_run', step('other')], ['user_request_status', { id }]] as const) {
    const refused = await call(tool, { ...args }, caller);
    expect(refused.isError, tool).toBe(true);
    expect(textOf(refused), tool).toContain('Run programs');
  }
  register({ sessionTools: false });
  for (const [tool, args] of [['ask_user_to_run', step('other')], ['user_request_status', { id }]] as const) {
    const refused = await call(tool, { ...args }, caller);
    expect(refused.isError, tool).toBe(true);
    expect(textOf(refused), tool).toContain('Session recording');
  }
  // Only the first step was recorded.
  expect(await store.readSessionUserRequests(session.id)).toHaveLength(1);
});

it('does not let one chat read the step of another chat, even by its exact id', async () => {
  register();
  const mine = await chat('urt-mine'), other = await chat('urt-other');
  const filed = await call('ask_user_to_run', step('make flash'), other.caller);
  const id = /ur_[a-z0-9]{12}/.exec(textOf(filed))![0];
  expect(textOf(await call('user_request_status', { id }, other.caller))).toContain('OPEN');
  const foreign = await call('user_request_status', { id }, mine.caller);
  expect(foreign.isError).toBe(true);
  expect(textOf(foreign)).toContain(`UNKNOWN_STEP: ${id} is not a step of this chat`);
  expect(textOf(foreign)).not.toContain('make flash');
});

it('needs the exact chat to hand over or check a step, and records nothing without it', async () => {
  register();
  const { session, caller } = await chat('urt-identity');
  const id = /ur_[a-z0-9]{12}/.exec(textOf(await call('ask_user_to_run', step('make one'), caller)))![0];
  for (const unknown of [{ sessionId: null, conversationId: null }, { sessionId: session.id, conversationId: null }, { sessionId: null, conversationId: 'urt-identity' }]) {
    const ask = await call('ask_user_to_run', step('make two'), unknown);
    expect(ask.isError).toBe(true);
    expect(textOf(ask)).toContain('No step was recorded');
  }
  const check = await call('user_request_status', { id }, { sessionId: null, conversationId: 'urt-identity' });
  expect(check.isError).toBe(true);
  expect(textOf(check)).toContain('Nothing was read');
  expect(await store.readSessionUserRequests(session.id)).toHaveLength(1);
});

it('says plainly that a skipped step did not happen', async () => {
  register();
  const { session, caller } = await chat('urt-skipped');
  const id = /ur_[a-z0-9]{12}/.exec(textOf(await call('ask_user_to_run', step('make big'), caller)))![0];
  expect(textOf(await call('user_request_status', { id }, caller))).toMatch(/^Step ur_[a-z0-9]{12}: OPEN/);
  await store.answerUserRequest(session.id, id, 'skipped');
  const skipped = textOf(await call('user_request_status', { id }, caller));
  expect(skipped).toContain('SKIPPED');
  expect(skipped).toContain('did not happen');
});

it('refuses the step after the open limit with one log line, and takes it again once the person answers one', async () => {
  register();
  const { session, caller } = await chat('urt-limit');
  for (let index = 0; index < USER_REQUEST_LIMITS.open; index++) {
    expect((await call('ask_user_to_run', step(`make target-${index}`), caller)).isError, `step ${index}`).not.toBe(true);
  }
  const before = getLog().length;
  const refused = await call('ask_user_to_run', step('make one-too-many'), caller);
  expect(refused.isError).toBe(true);
  expect(textOf(refused)).toContain(`TOO_MANY_OPEN_STEPS: ${USER_REQUEST_LIMITS.open} steps already wait`);
  expect(textOf(refused)).toContain('No step was recorded');
  const lines = getLog().slice(before).map(entry => entry.message).filter(message => message.includes('user request'));
  expect(lines).toEqual([`user request refused for session ${session.id}: ${USER_REQUEST_LIMITS.open} steps already open`]);
  expect((await store.readSessionUserRequests(session.id)).some(row => row.command === 'make one-too-many')).toBe(false);

  // The same open step asked again is still answered with its id, even when the chat is at the limit.
  const again = await call('ask_user_to_run', step('make target-3'), caller);
  expect(again.isError).not.toBe(true);
  expect(textOf(again)).toContain('already waiting');

  const [first] = await store.readSessionUserRequests(session.id);
  await store.answerUserRequest(session.id, first!.id, 'done');
  expect((await call('ask_user_to_run', step('make one-too-many'), caller)).isError).not.toBe(true);
});

it('puts a step it could not place in an approved folder out of the record, and keeps the first folder it was given', async () => {
  register();
  const { session, caller } = await chat('urt-folder');
  await fs.mkdir(path.join(approved, 'sub'), { recursive: true });
  const inside = await call('ask_user_to_run', { ...step('make sub'), workdir: path.join(approved, 'sub') }, caller);
  expect(inside.isError).not.toBe(true);
  const outside = await call('ask_user_to_run', { ...step('make out'), workdir: directory }, caller);
  expect(outside.isError).toBe(true);
  expect(textOf(outside)).toContain('The folder must be an approved folder');
  const saved = await store.readSessionUserRequests(session.id);
  expect(saved.map(row => row.command)).toEqual(['make sub']);
  expect(saved[0]!.folder).toBe(path.join(approved, 'sub'));
});
