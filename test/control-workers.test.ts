import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import type { RequestError } from '../src/main/control-reads.js';

vi.mock('electron', () => ({
  app: { on: vi.fn(), getPath: () => '', getVersion: () => '0.0.0', getAppPath: () => process.cwd(), isPackaged: false },
  safeStorage: { isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString(), shouldReEncrypt: false }) },
  BrowserWindow: class {}, clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openExternal: async () => undefined, openPath: async () => '' }, nativeTheme: { themeSource: 'system' }
}));

const config = await import('../src/main/config.js');
const broker = await import('../src/main/agents.js');
const durable = await import('../src/main/durable.js');
const { serveWorkerAction, serveWorkerRead } = await import('../src/main/control-workers.js');
const { resetWorkspaces } = await import('../src/main/workspace.js');
const { initSessionStore, resetSessionStoreForTests } = await import('../src/main/session/store.js');
const { initSecretsPath } = await import('../src/main/secrets.js');

const owner = '11111111-1111-4111-8111-111111111111';
const route = (action = '') => `/v1/workers/${owner}${action ? '/' + action : ''}`;
const allow = () => undefined;
let directory: string;

beforeAll(async () => {
  directory = await makeTempDir('cos-control-workers-');
  config.initConfigPath(directory);
  initSecretsPath(directory);
  durable.initDurableStore(directory);
  initSessionStore(directory);
});

beforeEach(async () => {
  broker.resetAgentsForTests();
  resetWorkspaces();
  const current = config.getConfig();
  await config.saveConfig({ ...current, controlApi: { enabled: true, allowActions: true },
    multiAgent: { ...current.multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false, maxWorkers: 2 },
    tunnel: { ...current.tunnel, profileId: 'profile-one' } });
  broker.onSwarmPersistNow(snapshot => durable.writeDurableNow('swarm', snapshot));
});

afterAll(async () => {
  broker.resetAgentsForTests();
  await durable.flushDurable();
  durable.resetDurableForTests();
  resetSessionStoreForTests();
  await removeTempDir(directory);
});

async function refusal(promise: Promise<unknown>): Promise<RequestError> {
  const error = await promise.then(() => null, caught => caught as RequestError);
  expect(error, 'expected a refusal').not.toBeNull();
  return error!;
}
const status = async () => (await serveWorkerRead(route(), new URLSearchParams()) as { workers: unknown[] }).workers;

it('answers only the exact routes it owns and leaves every other path to the next handler', async () => {
  const upper = '/v1/workers/ABCDEF12-3456-4789-8ABC-DEF123456789';
  const none = new URLSearchParams();
  // Reads: the owner's status and reports. Writes are not readable, and unknown actions are not routes.
  expect(await serveWorkerRead('/v1/health', none)).toBeUndefined();
  expect(await serveWorkerRead(upper, none)).toBeUndefined();
  expect(await serveWorkerRead(route('spawn'), none)).toBeUndefined();
  expect(await serveWorkerRead(route('bogus'), none)).toBeUndefined();
  expect(await serveWorkerRead(`${route()}/reports/extra`, none)).toBeUndefined();
  expect(await serveWorkerRead(`/v1/workers/not-a-uuid`, none)).toBeUndefined();
  // Actions: POST only, and not the read route.
  expect(await serveWorkerAction('GET', route('spawn'), {}, allow)).toBeUndefined();
  expect(await serveWorkerAction('PUT', route('message'), {}, allow)).toBeUndefined();
  expect(await serveWorkerAction('POST', route('reports'), {}, allow)).toBeUndefined();
  expect(await serveWorkerAction('POST', route(), {}, allow)).toBeUndefined();
  expect(await serveWorkerAction('POST', `${upper}/spawn`, {}, allow)).toBeUndefined();
  // An unmatched path is not refused as disabled: that answer belongs to the routes it owns.
  const current = config.getConfig();
  await config.saveConfig({ ...current, controlApi: { enabled: true, allowActions: false } });
  expect(await serveWorkerRead('/v1/health', none)).toBeUndefined();
  expect(await refusal(serveWorkerRead(route(), none))).toMatchObject({ status: 403, code: 'actions_disabled' });
  expect(await refusal(serveWorkerAction('POST', route('ack'), {}, allow))).toMatchObject({ status: 403, code: 'actions_disabled' });
});

it.each([
  ['a repeated key', '?runId=22222222-2222-4222-8222-222222222222&runId=22222222-2222-4222-8222-222222222222'],
  ['an unknown key', '?verbose=1'],
  ['a run id that is not a UUID', '?runId=worker-run'],
  ['an upper-case run id', '?runId=22222222-2222-4222-8222-22222222222A']
])('refuses a read with %s before it offers any report', async (_name, query) => {
  for (const action of ['', 'reports']) {
    const error = await refusal(serveWorkerRead(route(action), new URLSearchParams(query)));
    expect(error).toMatchObject({ status: 400, code: 'invalid_query' });
  }
});

const text = (length: number) => 'x'.repeat(length);
const worker = (task = 'Inspect and report.') => ({ task });
it.each([
  ['spawn', 'an extra field', { workers: [worker()], extra: true }],
  ['spawn', 'no workers', { workers: [] }],
  ['spawn', 'nine workers', { workers: Array.from({ length: 9 }, () => worker()) }],
  ['spawn', 'a blank task', { workers: [worker('   ')] }],
  ['spawn', 'a task over 4000 characters', { workers: [worker(text(4001))] }],
  ['spawn', 'a label over 60 characters', { workers: [{ task: 'Go.', label: text(61) }] }],
  ['spawn', 'a context over 4000 characters', { workers: [worker()], context: text(4001) }],
  ['spawn', 'a project id that is not a UUID', { workers: [worker()], projectId: 'my-project' }],
  ['spawn', 'a run id that is not a UUID', { workers: [worker()], runId: 'run-1' }],
  ['spawn', 'a worker with an extra field', { workers: [{ task: 'Go.', model: 'gpt' }] }],
  ['message', 'no messages', { messages: [] }],
  ['message', 'seventeen messages', { messages: Array.from({ length: 17 }, () => ({ to: 'worker-1', text: 'Go.' })) }],
  ['message', 'worker-0', { messages: [{ to: 'worker-0', text: 'Go.' }] }],
  ['message', 'a seven-digit worker number', { messages: [{ to: 'worker-1234567', text: 'Go.' }] }],
  ['message', 'an upper-case worker name', { messages: [{ to: 'Worker-1', text: 'Go.' }] }],
  ['message', 'blank text', { messages: [{ to: 'worker-1', text: '  ' }] }],
  ['message', 'text over 4000 characters', { messages: [{ to: 'worker-1', text: text(4001) }] }],
  ['ack', 'no ids', { messageIds: [] }],
  ['ack', '129 ids', { messageIds: Array.from({ length: 129 }, (_, index) => `m${index}`) }],
  ['ack', 'an id with a space', { messageIds: ['not valid'] }],
  ['ack', 'an id over 100 characters', { messageIds: [text(101)] }],
  ['ack', 'an extra field', { messageIds: ['m1'], all: true }],
  ['ack', 'a body that is not an object', 'ack everything']
])('refuses %s with %s as a bad body and starts nothing', async (action, _name, body) => {
  const error = await refusal(serveWorkerAction('POST', route(action), body, allow));
  expect(error).toMatchObject({ status: 400, code: 'invalid_body' });
  expect(await status()).toEqual([]);
});

it('accepts the largest allowed spawn, and a trimmed task is stored trimmed', async () => {
  const current = config.getConfig();
  await config.saveConfig({ ...current, multiAgent: { ...current.multiAgent, maxWorkers: 8 } });
  const reply = await serveWorkerAction('POST', route('spawn'), { context: text(4000),
    workers: Array.from({ length: 8 }, (_, index) => ({ label: `  W${index}  `, task: `  Task ${index}  ` })) }, allow) as
    { status: number; body: { runId: string; workers: Array<{ id: string; label: string }> } };
  expect(reply.status).toBe(202);
  expect(reply.body.workers.map(row => row.id)).toEqual(Array.from({ length: 8 }, (_, index) => `worker-${index + 1}`));
  expect(reply.body.workers[0]!.label).toBe('W0');
  expect(await status()).toHaveLength(8);
});

it('asks the caller to authorize before it reads the body, and stops there when authorization fails', async () => {
  const denied = vi.fn(() => { throw Object.assign(new Error('unauthorized'), { status: 401, code: 'unauthorized' }); });
  // A body that would be refused as invalid is never looked at: the caller learns nothing about it.
  const error = await refusal(serveWorkerAction('POST', route('spawn'), { workers: [] }, denied));
  expect(error).toMatchObject({ status: 401, code: 'unauthorized' });
  expect(denied).toHaveBeenCalledTimes(1);
  expect(await status()).toEqual([]);
});

it('refuses an acknowledgement if the connection profile changed while it was authorized', async () => {
  const swap = vi.fn(() => { config.getConfig().tunnel.profileId = 'profile-two'; });
  const error = await refusal(serveWorkerAction('POST', route('ack'), { messageIds: ['m1'] }, swap));
  expect(error).toMatchObject({ status: 409, code: 'connection_profile_changed' });
});

it('hides a secret in a worker report from the person reading it, and does not reoffer an acknowledged one', async () => {
  const spawn = await serveWorkerAction('POST', route('spawn'), { workers: [worker()] }, allow) as { body: { runId: string } };
  const token = 'ghp_' + 'A1b2C3d4E5'.repeat(4);
  broker.bindConversation('worker-1', 'secret-worker-chat', spawn.body.runId);
  broker.finishAgent({ conversationId: 'secret-worker-chat' }, `RESULT: deployed with ${token} as the key`);
  broker.releaseQuiescentRun({ allowPendingReports: true }, spawn.body.runId);
  const query = new URLSearchParams({ runId: spawn.body.runId });
  const read = await serveWorkerRead(route('reports'), query) as { messages: Array<{ id: string; runId: string; from: string; text: string }> };
  expect(read.messages).toHaveLength(1);
  expect(read.messages[0]).toMatchObject({ from: 'worker-1', runId: spawn.body.runId });
  expect(read.messages[0]!.text).toContain('deployed with');
  expect(read.messages[0]!.text).not.toContain(token);
  // An id that is not an offered report acknowledges nothing and does not disturb the real one.
  const unknown = await serveWorkerAction('POST', route('ack'), { runId: spawn.body.runId, messageIds: ['no-such-report'] }, allow);
  expect(unknown).toEqual({ status: 200, body: { acknowledged: [] } });
  const acked = await serveWorkerAction('POST', route('ack'), { runId: spawn.body.runId, messageIds: [read.messages[0]!.id] }, allow);
  expect(acked).toEqual({ status: 200, body: { acknowledged: [read.messages[0]!.id] } });
  expect(await serveWorkerRead(route('reports'), query)).toEqual({ messages: [] });
});

it('tells the caller when an acknowledgement could not be made durable', async () => {
  const spawn = await serveWorkerAction('POST', route('spawn'), { workers: [worker()] }, allow) as { body: { runId: string } };
  broker.bindConversation('worker-1', 'unsaved-worker-chat', spawn.body.runId);
  broker.finishAgent({ conversationId: 'unsaved-worker-chat' }, 'RESULT: finished');
  broker.releaseQuiescentRun({ allowPendingReports: true }, spawn.body.runId);
  const query = new URLSearchParams({ runId: spawn.body.runId });
  const [report] = (await serveWorkerRead(route('reports'), query) as { messages: Array<{ id: string }> }).messages;
  // No broker store is attached: the acknowledgement must not be reported as saved.
  broker.onSwarmPersistNow(null);
  const error = await refusal(serveWorkerAction('POST', route('ack'), { runId: spawn.body.runId, messageIds: [report!.id] }, allow));
  expect(error).toMatchObject({ status: 503, code: 'broker_persistence_failed' });
});
