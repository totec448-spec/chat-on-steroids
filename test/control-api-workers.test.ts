import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { faultGate } from './helpers.js';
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
const api = await import('../src/main/control-api.js');
const workerControl = await import('../src/main/control-workers.js');
const broker = await import('../src/main/agents.js');
const worktrees = await import('../src/main/worktrees/index.js');
const { getLog, onLog } = await import('../src/main/logger.js');
const durable = await import('../src/main/durable.js');
const { addProject, addRemoteProject, removeProject } = await import('../src/main/projects.js');
const { resetWorkspaces, setWorkspaceFor } = await import('../src/main/workspace.js');
const { createRegistrar } = await import('../src/main/mcp/kernel.js');
const { registerCoreTools } = await import('../src/main/mcp/tools-core.js');
const { emptyEvidence, runInCallContext } = await import('../src/main/mcp/call-context.js');
const { appendEvent, createSession, initSessionStore, resetSessionStoreForTests, upsertMessageEvent } = await import('../src/main/session/store.js');
const { initSecretsPath } = await import('../src/main/secrets.js');
const ownerId = '11111111-1111-4111-8111-111111111111';
let directory: string;

beforeAll(async () => {
  directory = await makeTempDir('cos-local-workers-');
  config.initConfigPath(directory);
  initSecretsPath(directory);
  durable.initDurableStore(directory);
  initSessionStore(directory);
  api.initControlApiPath(directory);
});

beforeEach(async () => {
  await api.stopControlApi();
  broker.resetAgentsForTests();
  resetWorkspaces();
  const current = config.getConfig();
  await config.saveConfig({ ...current, controlApi: { enabled: true, allowActions: true },
    multiAgent: { ...current.multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false } });
  broker.onSwarmPersistNow(snapshot => durable.writeDurableNow('swarm', snapshot));
  await api.startControlApi();
});

afterAll(async () => {
  await api.shutdownControlApi();
  broker.resetAgentsForTests();
  await durable.flushDurable();
  durable.resetDurableForTests();
  resetSessionStoreForTests();
  await removeTempDir(directory);
});

async function request(route: string, body?: unknown) {
  const endpoint = JSON.parse(await fs.readFile(path.join(directory, 'control-api', 'endpoint.json'), 'utf8'));
  const token = (await fs.readFile(path.join(directory, 'control-api', 'token'), 'utf8')).trim();
  const response = await fetch('http://127.0.0.1:' + endpoint.port + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() as any };
}

function worker(action: 'spawn' | 'status' | 'reports' | 'message' | 'ack', data: any) {
  const { ownerId, ...body } = data;
  const route = '/v1/workers/' + ownerId + (action === 'status' ? '' : '/' + action);
  return action === 'status' || action === 'reports'
    ? request(route + (body.runId ? '?runId=' + body.runId : ''))
    : request(route, body);
}

async function streamEvents(sessionId: string, from: number, count: number) {
  const endpoint = JSON.parse(await fs.readFile(path.join(directory, 'control-api', 'endpoint.json'), 'utf8'));
  const token = (await fs.readFile(path.join(directory, 'control-api', 'token'), 'utf8')).trim();
  return new Promise<any[]>((resolve, reject) => {
    const events: any[] = [];
    let buffer = '';
    const req = http.get({ hostname: '127.0.0.1', port: endpoint.port,
      path: '/v1/sessions/' + sessionId + '/events/stream?from=' + from,
      headers: { authorization: 'Bearer ' + token } }, res => {
      if (res.statusCode !== 200) { req.destroy(); reject(new Error('Unexpected HTTP ' + res.statusCode)); return; }
      res.setEncoding('utf8');
      res.on('data', chunk => {
        buffer += chunk;
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = frame.split('\n').find(line => line.startsWith('data: '));
          if (!data || frame.includes('event: end')) continue;
          events.push(JSON.parse(data.slice(6)));
          if (events.length === count) { req.destroy(); resolve(events); return; }
        }
      });
    });
    req.setTimeout(5000, () => { req.destroy(); reject(new Error('Event stream did not advance')); });
    req.on('error', reject);
  });
}

async function workerRead(runId: string, conversationId: string, agent = 'worker-1') {
  const registrar = createRegistrar(null, { roots: config.getConfig().roots, caps: config.effectiveCapabilities(config.getConfig()),
    readOnly: false, agentTools: false, sessionTools: false, exposedFinishTool: false }, 'core');
  let read: ((args: { paths: string[] }) => Promise<ToolResult>) | undefined;
  registrar.register = ((name, _config, callback) => { if (name === 'read') read = callback as typeof read; }) as typeof registrar.register;
  registerCoreTools(registrar);
  if (!read) throw new Error('Read tool is missing');
  return runInCallContext({ startedAt: Date.now(), transportKey: null, agent, outcome: null, evidence: emptyEvidence(),
    caller: { transportKey: null, requestId: null, conversationId, sessionId: null, runId } }, () => read!({ paths: ['result.txt'] }));
}

it.each([false, true])('keeps the selected project and a repeated worker assignment when Git isolation is %s', async autoWorktrees => {
  const projectFolder = await fs.mkdtemp(path.join(directory, 'project-'));
  const otherFolder = await fs.mkdtemp(path.join(directory, 'other-'));
  const current = config.getConfig();
  await config.saveConfig({ ...current, roots: [{ name: 'approved', path: directory }],
    multiAgent: { ...current.multiAgent, autoWorktrees } });
  await fs.writeFile(path.join(projectFolder, 'result.txt'), 'Selected project content');
  await fs.writeFile(path.join(otherFolder, 'result.txt'), 'Other project content');
  if (autoWorktrees) {
    for (const args of [['init'], ['add', 'result.txt'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture']]) {
      const result = spawnSync('git', ['-C', projectFolder, ...args], { encoding: 'utf8' });
      if (result.status !== 0) throw new Error('Git fixture failed: ' + result.stderr);
    }
  }
  const project = await addProject(projectFolder);
  const other = await addProject(otherFolder);
  const assignment = { ownerId, projectId: project.id, workers: [{ task: 'Read the selected project.' }] };
  const spawn = await worker('spawn', assignment);
  expect(spawn.status, JSON.stringify(spawn.body)).toBe(202);
  const replay = await worker('spawn', { ...assignment, runId: spawn.body.runId, projectId: other.id });
  expect(replay.status, JSON.stringify(replay.body)).toBe(202);
  expect(replay.body.workers.map((row: any) => row.id)).toEqual(['worker-1']);
  if (autoWorktrees) await fs.writeFile(path.join(projectFolder, 'result.txt'), 'Changed source content');
  broker.bindConversation('worker-1', 'project-worker', spawn.body.runId);
  const result = await workerRead(spawn.body.runId, 'project-worker');
  expect(result.isError).not.toBe(true);
  expect(result.content).toContainEqual({ type: 'text', text: expect.stringContaining('Selected project content') });
});

it('binds a fresh external owner to the exact expected local project workspace', async () => {
  const selectedFolder = await fs.realpath(await fs.mkdtemp(path.join(directory, 'bound-project-')));
  const otherFolder = await fs.realpath(await fs.mkdtemp(path.join(directory, 'bound-other-')));
  const current = config.getConfig();
  await config.saveConfig({ ...current, roots: [{ name: 'approved', path: directory }],
    multiAgent: { ...current.multiAgent, autoWorktrees: false } });
  const project = await addProject(selectedFolder);
  const assignment = { ownerId, workers: [{ task: 'Inspect this bound project.' }] };
  const wrong = await worker('spawn', { ...assignment, projectId: project.id, expectedWorkspace: otherFolder });
  expect(wrong.status).toBe(409);
  expect(wrong.body).toEqual({ error: 'project_workspace_mismatch' });
  expect(JSON.stringify(wrong.body)).not.toContain(otherFolder);
  const nonCanonical = selectedFolder + path.sep + '..' + path.sep + path.basename(selectedFolder);
  const alias = await worker('spawn', { ...assignment, expectedWorkspace: nonCanonical });
  expect(alias.status).toBe(409);
  expect(alias.body).toEqual({ error: 'project_workspace_mismatch' });
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
  expect((await worker('spawn', { ...assignment, expectedWorkspace: '' })).status).toBe(400);
  const accepted = await worker('spawn', { ...assignment, projectId: project.id, expectedWorkspace: selectedFolder });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
  expect(accepted.body.projectBinding).toEqual({
    projectId: project.id,
    workspaceSha256: createHash('sha256').update(selectedFolder, 'utf8').digest('hex')
  });
  expect(JSON.stringify(accepted.body)).not.toContain(selectedFolder);
  expect(JSON.stringify(accepted.body)).not.toContain(project.name);
  expect((await worker('spawn', { ...assignment, projectId: project.id, expectedWorkspace: selectedFolder })).status).toBe(409);
  // An explicit exact run may replay its original assignment without minting
  // a new worker. A new assignment is covered separately below.
  const replay = await worker('spawn', { ...assignment, projectId: project.id, expectedWorkspace: selectedFolder, runId: accepted.body.runId });
  expect(replay.status).toBe(202);
  expect(replay.body.workers.map((row: any) => row.id)).toEqual(['worker-1']);
  expect((await worker('status', { ownerId, runId: accepted.body.runId })).body.workers).toHaveLength(1);
});

it('extends only the exact active bound project family, including after restore', async () => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'extend-project-')));
  const other = await fs.realpath(await fs.mkdtemp(path.join(directory, 'extend-other-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  const project = await addProject(selected);
  const foreign = await addProject(other);
  const first = await worker('spawn', { ownerId, expectedWorkspace: selected, workers: [{ task: 'First worker.' }] });
  expect(first.status).toBe(202);
  const runId = first.body.runId;
  broker.bindConversation('worker-1', 'extend-bound-one', runId);
  await broker.persistCriticalSwarmNow();
  const snapshot = await durable.readDurable<NonNullable<ReturnType<typeof broker.snapshotSwarm>>>('swarm');
  broker.resetAgentsForTests();
  resetWorkspaces();
  broker.restoreSwarm(snapshot);
  broker.onSwarmPersistNow(state => durable.writeDurableNow('swarm', state));
  const next = { ownerId, runId, workers: [{ task: 'Second worker.' }] };
  expect((await worker('spawn', { ...next, projectId: foreign.id })).status).toBeGreaterThanOrEqual(400);
  expect((await worker('spawn', { ...next, expectedWorkspace: other })).status).toBeGreaterThanOrEqual(400);
  expect((await worker('status', { ownerId, runId })).body.workers).toHaveLength(1);
  const second = await worker('spawn', { ...next, expectedWorkspace: selected, projectId: project.id });
  expect(second.status, JSON.stringify(second.body)).toBe(202);
  expect(second.body.runId).toBe(runId);
  expect(second.body.projectBinding).toEqual(first.body.projectBinding);
  expect(second.body.workers.map((row: any) => row.id)).toEqual(['worker-2']);
  expect(broker.externalProjectForBootstrap(runId, 'worker-2')).toEqual(first.body.projectBinding);
  const replay = await worker('spawn', { ...next, expectedWorkspace: selected });
  expect(replay.status).toBe(202);
  expect(replay.body.workers.map((row: any) => row.id)).toEqual(['worker-2']);
  expect((await worker('status', { ownerId, runId })).body.workers).toHaveLength(2);
});

it('refuses stale and foreign run ids without crossing local or provider-session owners', async () => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'owner-boundary-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  await addProject(selected);

  const providerSessionKey = 'a'.repeat(64);
  const provider = broker.spawn({ caller: { providerSessionKey, setupProfileId: 'default' },
    workers: [{ task: 'Provider-owned worker.' }] });
  const providerRunAttempt = await worker('spawn', { ownerId, runId: provider.runId, expectedWorkspace: selected,
    workers: [{ task: 'Must remain local-owner isolated.' }] });
  expect(providerRunAttempt.status).toBe(409);
  expect(providerRunAttempt.body).toEqual({ error: 'worker_run_unavailable' });
  expect(JSON.stringify(providerRunAttempt.body)).not.toContain(selected);

  const local = await worker('spawn', { ownerId, expectedWorkspace: selected, workers: [{ task: 'Local owner worker.' }] });
  expect(local.status).toBe(202);
  expect(local.body.runId).not.toBe(provider.runId);
  expect(broker.statusForCaller({ providerSessionKey, setupProfileId: 'default' }).runId).toBe(provider.runId);

  const otherOwner = '22222222-2222-4222-8222-222222222222';
  const otherOwnerRunAttempt = await worker('spawn', { ownerId: otherOwner, runId: local.body.runId,
    expectedWorkspace: selected, workers: [{ task: 'Must remain a different local owner.' }] });
  expect(otherOwnerRunAttempt.status).toBe(409);
  expect(otherOwnerRunAttempt.body).toEqual({ error: 'worker_run_unavailable' });
  expect((await worker('status', { ownerId })).body.workers).toHaveLength(1);
});

it('requires the exact current run incarnation when extending a revived strict family', async () => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'incarnation-bound-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  await addProject(selected);
  const first = await worker('spawn', { ownerId, expectedWorkspace: selected, workers: [{ task: 'First incarnation.' }] });
  expect(first.status).toBe(202);
  const formerRunId = first.body.runId;
  broker.bindConversation('worker-1', 'incarnation-bound-worker', formerRunId);
  broker.finishAgent({ conversationId: 'incarnation-bound-worker' }, 'RESULT: parked');
  broker.releaseQuiescentRun({ allowPendingReports: true }, formerRunId);
  const wake = await worker('message', { ownerId, runId: formerRunId, messages: [{ to: 'worker-1', text: 'Continue.' }] });
  expect(wake.status).toBe(202);
  expect(wake.body.runId).not.toBe(formerRunId);

  const stale = await worker('spawn', { ownerId, runId: formerRunId, expectedWorkspace: selected,
    workers: [{ task: 'Stale incarnation must not extend.' }] });
  expect(stale.status).toBe(409);
  expect(stale.body).toEqual({ error: 'project_binding_requires_new_owner' });
  const current = await worker('spawn', { ownerId, runId: wake.body.runId, expectedWorkspace: selected,
    workers: [{ task: 'Current incarnation extension.' }] });
  expect(current.status).toBe(202);
  expect(current.body.workers.map((row: any) => row.id)).toEqual(['worker-2']);
});

it.each([
  ['active strict family', true],
  ['existing unbound family', false]
])('requires a new owner when expectedWorkspace implicitly selects an %s', async (_label, bindExisting) => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'implicit-binding-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  await addProject(selected);

  const existing = await worker('spawn', {
    ownerId,
    ...(bindExisting ? { expectedWorkspace: selected } : {}),
    workers: [{ task: 'Existing family must not be implicitly extended.' }]
  });
  expect(existing.status).toBe(202);
  const refused = await worker('spawn', {
    ownerId,
    expectedWorkspace: selected,
    workers: [{ task: 'Implicit retained-family selection must be refused.' }]
  });

  expect(refused.status).toBe(409);
  expect(refused.body).toEqual({ error: 'project_binding_requires_new_owner' });
  expect(JSON.stringify(refused.body)).not.toContain(selected);
  expect((await worker('status', { ownerId })).body.workers.map((row: any) => row.id)).toEqual(['worker-1']);
});

it('does not retrofit a strict project onto an existing legacy family', async () => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'legacy-project-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  await addProject(selected);
  const first = await worker('spawn', { ownerId, workers: [{ task: 'Legacy worker.' }] });
  expect(first.status).toBe(202);
  const runId = first.body.runId;
  const refused = await worker('spawn', { ownerId, runId, expectedWorkspace: selected, workers: [{ task: 'Must not retrofit.' }] });
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect((await worker('status', { ownerId, runId })).body.workers).toHaveLength(1);
});

it('resolves one approved local project by its exact path without exposing the catalog', async () => {
  const selectedFolder = await fs.realpath(await fs.mkdtemp(path.join(directory, 'path-project-')));
  const unregisteredFolder = await fs.realpath(await fs.mkdtemp(path.join(directory, 'path-unregistered-')));
  const current = config.getConfig();
  await config.saveConfig({ ...current, roots: [{ name: 'approved', path: directory }],
    multiAgent: { ...current.multiAgent, autoWorktrees: false } });
  await addProject(selectedFolder);
  await fs.writeFile(path.join(selectedFolder, 'result.txt'), 'Exact local project content');
  const assignment = { ownerId, workers: [{ task: 'Inspect this bound project.' }] };
  expect((await worker('spawn', { ...assignment, expectedWorkspace: unregisteredFolder })).status).toBe(409);
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
  const accepted = await worker('spawn', { ...assignment, expectedWorkspace: selectedFolder });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
  broker.bindConversation('worker-1', 'path-bound-worker', accepted.body.runId);
  const result = await workerRead(accepted.body.runId, 'path-bound-worker');
  expect(result.isError).not.toBe(true);
  expect(result.content).toContainEqual({ type: 'text', text: expect.stringContaining('Exact local project content') });
});

it('maps a disappeared bound project to a path-free workspace refusal', async () => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'missing-bound-project-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  const project = await addProject(selected);
  await fs.rm(selected, { recursive: true, force: true });
  const result = await worker('spawn', { ownerId, expectedWorkspace: selected, workers: [{ task: 'Cannot use a missing project.' }] });
  expect(result.status).toBe(409);
  expect(result.body).toEqual({ error: 'project_workspace_unavailable' });
  expect(JSON.stringify(result.body)).not.toContain(selected);
  expect(JSON.stringify(result.body)).not.toContain(project.name);
});

it('restores the strict local project workspace from durable worker admission, not the cwd cache', async () => {
  const selectedFolder = await fs.realpath(await fs.mkdtemp(path.join(directory, 'restart-project-')));
  const current = config.getConfig();
  await config.saveConfig({ ...current, roots: [{ name: 'approved', path: directory }],
    multiAgent: { ...current.multiAgent, autoWorktrees: false } });
  const project = await addProject(selectedFolder);
  await fs.writeFile(path.join(selectedFolder, 'result.txt'), 'Retained bound project');
  const accepted = await worker('spawn', { ownerId, expectedWorkspace: selectedFolder, workers: [{ task: 'Inspect the bound project.' }] });
  expect(accepted.status).toBe(202);
  broker.bindConversation('worker-1', 'restart-bound-worker', accepted.body.runId);
  await broker.persistCriticalSwarmNow();
  const snapshot = await durable.readDurable<NonNullable<ReturnType<typeof broker.snapshotSwarm>>>('swarm');
  broker.resetAgentsForTests();
  resetWorkspaces();
  broker.restoreSwarm(snapshot);
  broker.onSwarmPersistNow(state => durable.writeDurableNow('swarm', state));
  const result = await workerRead(accepted.body.runId, 'restart-bound-worker');
  expect(result.isError).not.toBe(true);
  expect(result.content).toContainEqual({ type: 'text', text: expect.stringContaining('Retained bound project') });
  // A learned cwd still exists; revoking the project must not fall back to it.
  await removeProject(project.id);
  const revoked = await workerRead(accepted.body.runId, 'restart-bound-worker');
  expect(revoked.isError).toBe(true);
  expect(JSON.stringify(revoked.content)).not.toContain('Retained bound project');
});

it.each(['active', 'parked'] as const)('preserves a coherent legacy strict binding after %s restore', async state => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'legacy-strict-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  await addProject(selected);
  await fs.writeFile(path.join(selected, 'result.txt'), 'Legacy strict sentinel');
  const accepted = await worker('spawn', { ownerId, expectedWorkspace: selected, workers: [{ task: 'Inspect.' }] });
  expect(accepted.status).toBe(202);
  let runId = accepted.body.runId;
  const chat = 'legacy-strict-worker';
  broker.bindConversation('worker-1', chat, runId);
  if (state === 'parked') {
    broker.finishAgent({ conversationId: chat }, 'RESULT: parked');
    broker.releaseQuiescentRun({ allowPendingReports: true }, runId);
  }
  const snapshot = broker.snapshotSwarm()!;
  const saved = state === 'parked' ? snapshot.dormantRuns![0]! : snapshot.activeRuns![0]!;
  delete saved.externalProjectRequired; // Pre-marker strict snapshot.
  delete snapshot.externalProjectRequired;
  broker.resetAgentsForTests();
  resetWorkspaces();
  broker.restoreSwarm(snapshot);
  broker.onSwarmPersistNow(value => durable.writeDurableNow('swarm', value));
  if (state === 'parked') {
    const wake = await worker('message', { ownerId, runId, messages: [{ to: 'worker-1', text: 'Continue.' }] });
    expect(wake.status).toBe(202);
    runId = wake.body.runId;
  }
  expect(broker.externalProjectForCaller({ conversationId: chat })).toEqual(accepted.body.projectBinding);
  expect(broker.externalProjectForBootstrap(runId, 'worker-1')).toEqual(accepted.body.projectBinding);
  const result = await workerRead(runId, chat);
  expect(result.isError).not.toBe(true);
  expect(JSON.stringify(result.content)).toContain('Legacy strict sentinel');
  expect(broker.snapshotSwarm()!.activeRuns![0]!.externalProjectRequired).toBe(true);
});

it.each((['active', 'parked'] as const).flatMap(state =>
  (['missing', 'null', 'malformed', 'conflicting', 'all-missing', 'legacy-mixed', 'duplicate-conflicting', 'duplicate-role-conflicting', 'duplicate-signature-collision'] as const)
    .map(damage => ({ state, damage }))))(
  'refuses $damage recovered project bindings in a $state family instead of falling back to a learned cwd', async ({ state, damage }) => {
    const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'strict-recovery-')));
    const other = await fs.realpath(await fs.mkdtemp(path.join(directory, 'other-recovery-')));
    await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
    await addProject(selected);
    const foreign = await addProject(other);
    await fs.writeFile(path.join(other, 'result.txt'), 'Wrong project sentinel');
    const accepted = await worker('spawn', { ownerId, expectedWorkspace: selected,
      workers: [{ task: 'First worker.' }, { task: 'Second worker.' }] });
    expect(accepted.status).toBe(202);
    let runId = accepted.body.runId;
    broker.bindConversation('worker-1', 'corrupt-bound-one', runId);
    broker.bindConversation('worker-2', 'corrupt-bound-two', runId);
    if (state === 'parked') {
      broker.finishAgent({ conversationId: 'corrupt-bound-one' }, 'RESULT: first parked');
      broker.finishAgent({ conversationId: 'corrupt-bound-two' }, 'RESULT: second parked');
      broker.releaseQuiescentRun({ allowPendingReports: true }, runId);
    }
    const snapshot = broker.snapshotSwarm()!;
    const saved = state === 'parked' ? snapshot.dormantRuns![0]! : snapshot.activeRuns![0]!;
    const rows = saved.agents.filter(row => row.info.role === 'worker');
    const second = rows[1]!;
    if (damage === 'missing' || damage === 'legacy-mixed') delete second.externalProject;
    if (damage === 'legacy-mixed') {
      delete saved.externalProjectRequired;
      delete snapshot.externalProjectRequired;
    }
    if (damage === 'null') second.externalProject = null;
    if (damage === 'malformed') second.externalProject = { projectId: foreign.id, workspaceSha256: 'invalid' };
    if (damage === 'conflicting') second.externalProject = {
      projectId: foreign.id, workspaceSha256: createHash('sha256').update(other).digest('hex')
    };
    if (damage === 'duplicate-conflicting') saved.agents.push({
      ...rows[0]!,
      externalProject: { projectId: foreign.id, workspaceSha256: createHash('sha256').update(other).digest('hex') }
    });
    if (damage === 'duplicate-role-conflicting') saved.agents.push({
      ...rows[0]!,
      info: { ...rows[0]!.info, role: 'prime' as any },
      externalProject: undefined
    } as any);
    if (damage === 'duplicate-signature-collision') {
      const binding = rows[0]!.externalProject!;
      saved.agents.push({
        ...rows[0]!,
        externalProject: {
          projectId: `${binding.projectId}:${binding.workspaceSha256[0]}`,
          workspaceSha256: binding.workspaceSha256.slice(1)
        }
      });
    }
    if (damage === 'all-missing') for (const row of rows) delete row.externalProject;
    broker.resetAgentsForTests();
    resetWorkspaces();
    broker.restoreSwarm(snapshot);
    broker.onSwarmPersistNow(value => durable.writeDurableNow('swarm', value));
    if (state === 'parked') {
      const wake = await worker('message', { ownerId, runId, messages: [
        { to: 'worker-1', text: 'Continue.' }, { to: 'worker-2', text: 'Continue.' }] });
      expect(wake.status).toBe(202);
      runId = wake.body.runId;
    }
    for (const [id, chat] of [['worker-2', 'corrupt-bound-two'], ['worker-1', 'corrupt-bound-one']] as const) {
      setWorkspaceFor('chat:' + chat, { real: other, virtual: '/approved/' + path.basename(other) });
      const result = await workerRead(runId, chat, id);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).not.toContain('Wrong project sentinel');
      expect(() => broker.externalProjectForCaller({ conversationId: chat })).toThrow('PROJECT_BINDING_INVALID');
      expect(() => broker.externalProjectForBootstrap(runId, id)).toThrow('PROJECT_BINDING_INVALID');
    }
    const repaired = broker.snapshotSwarm()!;
    broker.resetAgentsForTests();
    broker.restoreSwarm(repaired);
    expect(() => broker.externalProjectForCaller({ conversationId: 'corrupt-bound-two' })).toThrow('PROJECT_BINDING_INVALID');
  });

it.each(['active', 'parked'] as const)('does not downgrade a strict %s family after every worker row is lost', async state => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'zero-worker-rows-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  await addProject(selected);
  const accepted = await worker('spawn', { ownerId, expectedWorkspace: selected, workers: [{ task: 'Strict worker.' }] });
  expect(accepted.status).toBe(202);
  const runId = accepted.body.runId;
  broker.bindConversation('worker-1', 'zero-worker-row-chat', runId);
  if (state === 'parked') {
    broker.finishAgent({ conversationId: 'zero-worker-row-chat' }, 'RESULT: parked');
    broker.releaseQuiescentRun({ allowPendingReports: true }, runId);
  }

  const snapshot = broker.snapshotSwarm()!;
  const family = state === 'parked' ? snapshot.dormantRuns![0]! : snapshot.activeRuns![0]!;
  expect(family.externalProjectRequired).toBe(true);
  family.agents = family.agents.filter(row => row.info.role !== 'worker');
  broker.resetAgentsForTests();
  resetWorkspaces();
  broker.restoreSwarm(snapshot);
  broker.onSwarmPersistNow(value => durable.writeDurableNow('swarm', value));

  const recovered = broker.snapshotSwarm()!;
  const recoveredFamily = recovered.activeRuns?.[0] ?? recovered.dormantRuns?.[0];
  expect(recoveredFamily?.externalProjectRequired).toBe(true);
  const refused = await worker('spawn', { ownerId, workers: [{ task: 'Must not fall back to an unbound workspace.' }] });
  expect(refused.status).toBe(409);
  expect(refused.body).toEqual({ error: 'project_binding_required' });
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
});

it('logs a path-free reason when a strict project family refuses an unbound extension', async () => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'logged-project-refusal-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  await addProject(selected);
  const accepted = await worker('spawn', { ownerId, expectedWorkspace: selected, workers: [{ task: 'Bind the family.' }] });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);

  const observed: ReturnType<typeof getLog> = [];
  const unsubscribe = onLog(entry => observed.push(entry));
  try {
    const refused = await worker('spawn', {
      ownerId, runId: accepted.body.runId, workers: [{ task: 'An unbound extension must be refused.' }]
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: 'project_binding_required' });
    expect(observed.filter(entry => entry.level === 'warn')).toEqual([
      expect.objectContaining({ level: 'warn', message: 'control API: worker request refused (project_binding_required)' })
    ]);
    expect(JSON.stringify(observed)).not.toContain(selected);
  } finally {
    unsubscribe();
  }
});

it('returns a path-free 500 and logs the redacted failure when strict worker admission persistence rejects', async () => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'rejected-persistence-project-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  await addProject(selected);
  const privateFailure = '/private/durable/state/swarm.json: injected write failure sk-1234567890abcdefghijklmnop';
  let rejected = false;
  broker.onSwarmPersistNow(async snapshot => {
    if (!rejected) {
      rejected = true;
      throw new Error(privateFailure);
    }
    // The compensating rollback must still be allowed to reach disk.
    await durable.writeDurableNow('swarm', snapshot);
  });
  const observed: ReturnType<typeof getLog> = [];
  const unsubscribe = onLog(entry => observed.push(entry));
  try {
    const result = await worker('spawn', {
      ownerId, expectedWorkspace: selected, workers: [{ task: 'Refuse when persistence rejects.' }]
    });
    expect(rejected).toBe(true);
    expect(result.status).toBe(500);
    expect(result.body).toEqual({ error: 'internal_error' });
    expect(JSON.stringify(result.body)).not.toContain(selected);
    expect(JSON.stringify(result.body)).not.toContain(privateFailure);
    expect(JSON.stringify(observed)).not.toContain(selected);
    expect(JSON.stringify(observed)).toContain('/private/durable/state/swarm.json: injected write failure sk-***');
    expect(JSON.stringify(observed)).not.toContain('sk-1234567890abcdefghijklmnop');
    expect((await worker('status', { ownerId })).body.workers).toEqual([]);
  } finally {
    unsubscribe();
    broker.onSwarmPersistNow(snapshot => durable.writeDurableNow('swarm', snapshot));
  }
});

it('does not accept two concurrent strict project bindings for one fresh owner', async () => {
  const selectedFolder = await fs.realpath(await fs.mkdtemp(path.join(directory, 'concurrent-project-')));
  const otherFolder = await fs.realpath(await fs.mkdtemp(path.join(directory, 'concurrent-other-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  await addProject(selectedFolder);
  await addProject(otherFolder);
  const barrier = faultGate();
  let first = true;
  broker.onSwarmPersistNow(async snapshot => {
    if (first) { first = false; await barrier.hold(); }
    await durable.writeDurableNow('swarm', snapshot);
  });
  const pending = worker('spawn', { ownerId, expectedWorkspace: selectedFolder, workers: [{ task: 'First project.' }] });
  await barrier.entered;
  // The second HTTP mutation can serialize behind the first one's durable
  // barrier. Never await its response while holding that barrier.
  const conflicting = worker('spawn', { ownerId, expectedWorkspace: otherFolder, workers: [{ task: 'Second project.' }] });
  barrier.release();
  const [accepted, refused] = await Promise.all([pending, conflicting]);
  expect(accepted.status).toBe(202);
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect((await worker('status', { ownerId })).body.workers).toHaveLength(1);
});

it.each(['remote', 'ungrouped'] as const)('refuses a strict binding to a %s project without exposing its path', async kind => {
  let expectedWorkspace: string;
  let privateName: string;
  if (kind === 'remote') {
    const project = await addRemoteProject('worker@example.test', '/srv/private-project', {
      connect: async () => ({
        realpath: async () => '/srv/private-project',
        stat: async () => ({ isDirectory: true })
      } as any)
    }, { chatgpt: 'later' });
    expectedWorkspace = project.path;
    privateName = project.name;
  } else {
    const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'ungrouped-project-')));
    const project = await addProject(selected);
    await removeProject(project.id);
    expectedWorkspace = selected;
    privateName = project.name;
  }
  const before = getLog().length;
  const refused = await worker('spawn', { ownerId, expectedWorkspace, workers: [{ task: 'Reject this non-local project.' }] });
  expect(refused.status).toBe(409);
  expect(refused.body).toEqual({ error: 'project_workspace_mismatch' });
  expect(JSON.stringify(refused.body)).not.toContain(expectedWorkspace);
  expect(JSON.stringify(getLog().slice(before))).not.toContain(expectedWorkspace);
  expect(JSON.stringify(getLog().slice(before))).not.toContain(privateName);
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
});

it('refuses an ambiguous catalog containing two registered projects at the same exact path', async () => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'ambiguous-project-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  const project = await addProject(selected);
  const saved = await durable.readDurable<any[]>('projects') ?? [];
  const matching = saved.filter(row => row.path === selected);
  expect(matching).toHaveLength(1);
  await durable.writeDurableNow('projects', [...saved, { ...matching[0], id: randomUUID(), name: 'ambiguous-private-name' }]);
  const before = getLog().length;
  const refused = await worker('spawn', { ownerId, expectedWorkspace: selected, workers: [{ task: 'Reject an ambiguous project.' }] });
  expect(refused.status).toBe(409);
  expect(refused.body).toEqual({ error: 'project_workspace_mismatch' });
  expect(JSON.stringify(refused.body)).not.toContain(selected);
  expect(JSON.stringify(getLog().slice(before))).not.toContain(selected);
  expect(JSON.stringify(getLog().slice(before))).not.toContain(project.name);
  expect(JSON.stringify(getLog().slice(before))).not.toContain('ambiguous-private-name');
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
});

it('refuses an explicit projectId that does not identify the exact expectedWorkspace', async () => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'project-id-selected-')));
  const other = await fs.realpath(await fs.mkdtemp(path.join(directory, 'project-id-other-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  const selectedProject = await addProject(selected);
  await addProject(other);
  const refused = await worker('spawn', { ownerId, projectId: selectedProject.id, expectedWorkspace: other,
    workers: [{ task: 'Reject mismatched project identity.' }] });
  expect(refused.status).toBe(409);
  expect(refused.body).toEqual({ error: 'project_workspace_mismatch' });
  expect(JSON.stringify(refused.body)).not.toContain(other);
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
});

it('rejects an expectedWorkspace longer than the API bound without admitting workers', async () => {
  const oversized = await worker('spawn', { ownerId, expectedWorkspace: '/approved/' + 'x'.repeat(4097),
    workers: [{ task: 'This request is too large.' }] });
  expect(oversized.status).toBe(400);
  expect(oversized.body).toEqual({ error: 'invalid_body' });
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
});

it.each(['profile', 'authorizer'] as const)('withdraws a strict spawn when %s changes during its durable barrier', async changed => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, `barrier-${changed}-`)));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  await addProject(selected);
  const barrier = faultGate();
  let first = true;
  broker.onSwarmPersistNow(async snapshot => {
    if (first) { first = false; await barrier.hold(); }
    await durable.writeDurableNow('swarm', snapshot);
  });
  let authorised = true;
  const pending = workerControl.serveWorkerAction('POST', `/v1/workers/${ownerId}/spawn`, {
    expectedWorkspace: selected, workers: [{ task: 'Do not admit after authority changes.' }]
  }, () => {
    if (changed === 'authorizer' && !authorised) throw { status: 401, code: 'unauthorized' };
  });
  await barrier.entered;
  if (changed === 'profile') {
    await config.saveConfig({ ...config.getConfig(), tunnel: { ...config.getConfig().tunnel, profileId: 'profile-changed-at-barrier' } });
  } else authorised = false;
  barrier.release();
  if (changed === 'profile') await expect(pending).rejects.toMatchObject({ status: 409, code: 'connection_profile_changed' });
  else await expect(pending).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
  expect(JSON.stringify(getLog())).not.toContain(selected);
});

it('withdraws an expectedWorkspace spawn when its approved root is removed at the durable barrier', async () => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'expected-root-revoked-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  await addProject(selected);
  const barrier = faultGate();
  let first = true;
  broker.onSwarmPersistNow(async snapshot => {
    if (first) { first = false; await barrier.hold(); }
    await durable.writeDurableNow('swarm', snapshot);
  });
  const pending = worker('spawn', { ownerId, expectedWorkspace: selected, workers: [{ task: 'Do not use a revoked root.' }] });
  await barrier.entered;
  await config.saveConfig({ ...config.getConfig(), roots: [] });
  barrier.release();
  const refused = await pending;
  expect(refused.status).toBe(409);
  expect(['project_workspace_unavailable', 'project_roots_changed']).toContain(refused.body.error);
  expect(JSON.stringify(refused.body)).not.toContain(selected);
  expect(JSON.stringify(getLog())).not.toContain(selected);
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
});

it('withdraws an expectedWorkspace spawn when its approved root is renamed at the durable barrier', async () => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'expected-root-renamed-')));
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }] });
  const project = await addProject(selected);
  const barrier = faultGate();
  let first = true;
  broker.onSwarmPersistNow(async snapshot => {
    if (first) { first = false; await barrier.hold(); }
    await durable.writeDurableNow('swarm', snapshot);
  });
  const pending = worker('spawn', { ownerId, expectedWorkspace: selected, workers: [{ task: 'Do not use a renamed root.' }] });
  await barrier.entered;
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'renamed', path: directory }] });
  barrier.release();
  const refused = await pending;
  expect(refused.status).toBe(409);
  expect(refused.body).toEqual({ error: 'project_workspace_mismatch' });
  expect(JSON.stringify(refused.body)).not.toContain(selected);
  expect(JSON.stringify(refused.body)).not.toContain(project.name);
  expect(JSON.stringify(getLog())).not.toContain(selected);
  expect(JSON.stringify(getLog())).not.toContain(project.name);
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
});

it('preserves a path-free project refusal after a managed checkout was allocated', async () => {
  const selected = await fs.realpath(await fs.mkdtemp(path.join(directory, 'allocated-project-refusal-')));
  await fs.writeFile(path.join(selected, 'tracked.txt'), 'committed\n');
  for (const args of [['init'], ['add', 'tracked.txt'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture']]) {
    const result = spawnSync('git', ['-C', selected, ...args], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error('Git fixture failed: ' + result.stderr);
  }
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'approved', path: directory }],
    multiAgent: { ...config.getConfig().multiAgent, autoWorktrees: true } });
  const project = await addProject(selected);
  const allocation = vi.spyOn(worktrees, 'allocWorkerWorkspace');
  const bootstraps = vi.spyOn(broker, 'requestWorkerBootstraps');
  const persistedSnapshots: Array<ReturnType<typeof broker.snapshotSwarm>> = [];
  const barrier = faultGate();
  let first = true;
  broker.onSwarmPersistNow(async snapshot => {
    persistedSnapshots.push(snapshot);
    if (first) { first = false; await barrier.hold(); }
    await durable.writeDurableNow('swarm', snapshot);
  });

  const pending = worker('spawn', { ownerId, projectId: project.id, expectedWorkspace: selected,
    workers: [{ task: 'Do not admit after the owning root is renamed.' }] });
  await barrier.entered;
  await config.saveConfig({ ...config.getConfig(), roots: [{ name: 'renamed', path: directory }] });
  barrier.release();
  const refused = await pending;
  const lease = await allocation.mock.results[0]?.value;

  expect(allocation).toHaveBeenCalledTimes(1);
  expect(lease?.newlyCreated).toBe(true);
  expect(refused.status).toBe(409);
  expect(refused.body).toEqual({ error: 'project_workspace_mismatch' });
  expect(JSON.stringify(refused.body)).not.toContain(selected);
  expect(persistedSnapshots.length).toBeGreaterThanOrEqual(2);
  expect(persistedSnapshots.at(-1)).toBeNull();
  expect(broker.snapshotSwarm()).toBeNull();
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
  expect(bootstraps).not.toHaveBeenCalled();
  expect((await fs.readFile(path.join(lease!.worktreePath, 'tracked.txt'), 'utf8')).replace(/\r\n/g, '\n')).toBe('committed\n');
  expect(JSON.stringify(getLog())).toContain('unaccepted managed worktree(s) retained for safe inspection');
});

it('withdraws a project worker if its approved root disappears before admission commits', async () => {
  const projectFolder = await fs.mkdtemp(path.join(directory, 'revoked-project-'));
  const current = config.getConfig();
  await config.saveConfig({ ...current, roots: [{ name: 'approved', path: directory }] });
  const project = await addProject(projectFolder);
  const barrier = faultGate();
  let first = true;
  broker.onSwarmPersistNow(async snapshot => {
    if (first) { first = false; await barrier.hold(); }
    await durable.writeDurableNow('swarm', snapshot);
  });
  const pending = worker('spawn', { ownerId, projectId: project.id, workers: [{ task: 'Do not use a revoked folder.' }] });
  await barrier.entered;
  await config.saveConfig({ ...config.getConfig(), roots: [] });
  barrier.release();
  expect((await pending).status).toBeGreaterThanOrEqual(400);
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
});

it('lets a local orchestrator spawn real broker workers without a ChatGPT prime or unattributed opt-in', async () => {
  const result = await worker('spawn', { ownerId, context: 'Read-only assignment.', workers: [{ label: 'Audit', task: 'Inspect and report.' }] });
  expect(result.status, JSON.stringify(result.body)).toBe(202);
  expect(result.body.workers).toMatchObject([{ id: 'worker-1', state: 'invited' }]);
  const status = await worker('status', { ownerId, runId: result.body.runId });
  expect(status.body.workers).toMatchObject([{ id: 'worker-1', state: 'invited' }]);
  expect(status.body.freeWorkerSlots).toBe(config.getConfig().multiAgent.maxWorkers - 1);
  expect(broker.primeConversation(result.body.runId)).toBeNull();
});

it('preserves the exact unauthorized refusal supplied by the action authorizer', async () => {
  await expect(workerControl.serveWorkerAction('POST', `/v1/workers/${ownerId}/spawn`,
    { workers: [{ task: 'Must not be admitted.' }] }, () => { throw { status: 401, code: 'unauthorized' }; }))
    .rejects.toMatchObject({ status: 401, code: 'unauthorized' });
});

it('collects exact worker reports across parking, explicitly acknowledges them, and reuses the sleeper', async () => {
  const spawn = (await worker('spawn', { ownerId, workers: [{ task: 'First assignment.' }] })).body;
  broker.bindConversation('worker-1', 'local-worker-chat', spawn.runId);
  broker.finishAgent({ conversationId: 'local-worker-chat' }, 'RESULT: first assignment complete');
  broker.releaseQuiescentRun({ allowPendingReports: true }, spawn.runId);
  const reports = (await worker('reports', { ownerId, runId: spawn.runId })).body;
  expect(reports.messages).toMatchObject([{ from: 'worker-1', text: expect.stringContaining('first assignment complete') }]);
  expect((await worker('reports', { ownerId, runId: spawn.runId })).body.messages.map((row: any) => row.id)).toEqual(reports.messages.map((row: any) => row.id));
  expect((await worker('ack', { ownerId, runId: spawn.runId, messageIds: reports.messages.map((row: any) => row.id) })).body.acknowledged).toEqual(reports.messages.map((row: any) => row.id));
  expect((await worker('reports', { ownerId, runId: spawn.runId })).body.messages).toEqual([]);
  const wake = await worker('message', { ownerId, runId: spawn.runId, messages: [{ to: 'worker-1', text: 'Second assignment.', label: 'Follow-up' }] });
  expect(wake.status, JSON.stringify(wake.body)).toBe(202);
  expect(wake.body.waking).toEqual(['worker-1']);
  expect(wake.body.runId).not.toBe(spawn.runId);
  expect((await worker('status', { ownerId, runId: wake.body.runId })).body.workers).toMatchObject([{ id: 'worker-1', state: 'waking', label: 'Follow-up' }]);
});

it('maps an unknown worker destination to a bounded conflict code', async () => {
  const spawn = (await worker('spawn', { ownerId, workers: [{ task: 'Known worker.' }] })).body;
  const result = await worker('message', { ownerId, runId: spawn.runId,
    messages: [{ to: 'worker-999', text: 'This destination does not exist.' }] });
  expect(result.status).toBe(409);
  expect(result.body).toEqual({ error: 'worker_not_found' });
});

it('retains local ownership and unread reports through a broker restart', async () => {
  const spawn = (await worker('spawn', { ownerId, workers: [{ task: 'Complete a task.' }] })).body;
  broker.bindConversation('worker-1', 'restart-worker', spawn.runId);
  broker.finishAgent({ conversationId: 'restart-worker' }, 'RESULT: retained report');
  broker.releaseQuiescentRun({ allowPendingReports: true }, spawn.runId);
  const snapshot = broker.snapshotSwarm();
  broker.resetAgentsForTests();
  broker.restoreSwarm(snapshot);
  broker.onSwarmPersistNow(state => durable.writeDurableNow('swarm', state));
  const status = await worker('status', { ownerId, runId: spawn.runId });
  expect(status.body.workers).toMatchObject([{ id: 'worker-1', state: 'sleeping', revivable: true }]);
  expect((await worker('reports', { ownerId, runId: spawn.runId })).body.messages).toMatchObject([{ from: 'worker-1', text: expect.stringContaining('retained report') }]);
});

it('does not reoffer successfully acknowledged reports after loading the durable broker snapshot', async () => {
  const spawn = (await worker('spawn', { ownerId, workers: [{ task: 'Complete a task.' }] })).body;
  broker.bindConversation('worker-1', 'acked-worker', spawn.runId);
  broker.finishAgent({ conversationId: 'acked-worker' }, 'RESULT: consumed report');
  broker.releaseQuiescentRun({ allowPendingReports: true }, spawn.runId);
  await broker.persistCriticalSwarmNow();
  const reports = (await worker('reports', { ownerId, runId: spawn.runId })).body;
  expect((await worker('ack', { ownerId, runId: spawn.runId, messageIds: reports.messages.map((row: any) => row.id) })).status).toBe(200);
  const snapshot = await durable.readDurable<NonNullable<ReturnType<typeof broker.snapshotSwarm>>>('swarm');
  broker.resetAgentsForTests();
  broker.restoreSwarm(snapshot);
  broker.onSwarmPersistNow(state => durable.writeDurableNow('swarm', state));
  expect((await worker('reports', { ownerId, runId: spawn.runId })).body.messages).toEqual([]);
});

it('cannot use another local owner or a ChatGPT prime family through its run id', async () => {
  const otherOwner = '22222222-2222-4222-8222-222222222222';
  const own = (await worker('spawn', { ownerId, workers: [{ task: 'Owner one.' }] })).body;
  const foreign = (await worker('spawn', { ownerId: otherOwner, workers: [{ task: 'Owner two.' }] })).body;
  const foreignStatus = await worker('status', { ownerId, runId: foreign.runId });
  expect(foreignStatus.status).toBe(409);
  expect(foreignStatus.body).toEqual({ error: 'worker_run_unavailable' });
  const foreignMessage = await worker('message', { ownerId, runId: foreign.runId, messages: [{ to: 'worker-1', text: 'Wrong owner.' }] });
  expect(foreignMessage.status).toBe(409);
  expect(foreignMessage.body).toEqual({ error: 'worker_run_unavailable' });
  const chat = broker.spawn({ caller: { conversationId: 'chatgpt-prime' }, workers: [{ task: 'Existing ChatGPT family.' }] });
  const providerStatus = await worker('status', { ownerId, runId: chat.runId });
  expect(providerStatus.status).toBe(409);
  expect(providerStatus.body).toEqual({ error: 'worker_run_unavailable' });
  expect((await worker('status', { ownerId, runId: own.runId })).body.workers).toMatchObject([{ id: 'worker-1', state: 'invited' }]);
  expect((await worker('status', { ownerId: otherOwner, runId: foreign.runId })).body.workers).toMatchObject([{ id: 'worker-1', state: 'invited' }]);
});

it.each(['actions', 'workers'])('publishes no worker when %s are revoked during its durability barrier', async setting => {
  const barrier = faultGate();
  let first = true;
  broker.onSwarmPersistNow(async snapshot => {
    if (first) { first = false; await barrier.hold(); }
    await durable.writeDurableNow('swarm', snapshot);
  });
  const pending = worker('spawn', { ownerId, workers: [{ task: 'Should be withdrawn.' }] });
  await barrier.entered;
  const current = config.getConfig();
  await config.saveConfig({ ...current,
    controlApi: { enabled: true, allowActions: setting !== 'actions' },
    multiAgent: { ...current.multiAgent, enabled: setting !== 'workers' }
  });
  barrier.release();
  const result = await pending;
  expect(result.status).toBe(403);
  await config.saveConfig({ ...config.getConfig(), controlApi: { enabled: true, allowActions: true },
    multiAgent: { ...current.multiAgent, enabled: true }
  });
  expect((await worker('status', { ownerId })).body.workers).toEqual([]);
});

it('can resume a limited real event stream without skipping a row placed after a revised message', async () => {
  const spawn = (await worker('spawn', { ownerId, workers: [{ task: 'Report progress.' }] })).body;
  broker.bindConversation('worker-1', 'progress-worker', spawn.runId);
  const recorded = await createSession({ title: 'Worker progress', conversationId: 'progress-worker',
    origin: { kind: 'worker', fromSessionId: null, agentId: 'worker-1', task: 'Report progress.' }
  });
  const status = (await worker('status', { ownerId, runId: spawn.runId })).body;
  expect(status.workers[0].sessionId).toBe(recorded.id);
  const turnId = 'cursor-turn';
  const text = (value: string) => ({ text: value, chars: value.length, truncated: false });
  const start = await appendEvent(recorded.id, { kind: 'turn_start', source: 'extension', time: 10, turnId });
  await upsertMessageEvent(recorded.id, { kind: 'assistant_message', source: 'extension', time: 20, turnId, messageId: 'cursor-message', message: text('Working'), final: false, state: 'streaming' });
  const end = await appendEvent(recorded.id, { kind: 'turn_end', source: 'extension', time: 30, turnId, outcome: 'completed' });
  const revision = (await upsertMessageEvent(recorded.id, { kind: 'assistant_message', source: 'extension', time: 40, turnId, messageId: 'cursor-message', message: text('Finished'), final: true, state: 'final' })).event;
  const first = await streamEvents(status.workers[0].sessionId, start.seq, 2);
  expect(first.map(event => event.seq)).toEqual([start.seq, end.seq]);
  const resumed = await streamEvents(recorded.id, first.at(-1).seq + 1, 1);
  expect(resumed.map(event => event.seq)).toEqual([revision.seq]);
});

it.each(['actions', 'workers'])('refuses every worker route when %s are disabled while ordinary reads remain available', async setting => {
  const spawn = (await worker('spawn', { ownerId, workers: [{ task: 'Keep ownership.' }] })).body;
  const current = config.getConfig();
  await config.saveConfig({ ...current,
    controlApi: { enabled: true, allowActions: setting !== 'actions' },
    multiAgent: { ...current.multiAgent, enabled: setting !== 'workers' }
  });
  for (const action of ['status', 'reports', 'spawn', 'message', 'ack'] as const) {
    const response = await worker(action, { ownerId, runId: spawn.runId });
    expect(response.status, action).toBe(403);
    expect(response.body).toEqual({ error: setting === 'actions' ? 'actions_disabled' : 'workers_disabled' });
  }
  expect((await request('/v1/health')).status).toBe(200);
  expect((await request('/v1/sessions')).status).toBe(200);
});

it.each(['actions', 'workers'])('withholds worker status if %s are revoked while the read waits on durable state', async setting => {
  const spawn = (await worker('spawn', { ownerId, workers: [{ task: 'Finish and retain a report.' }] })).body;
  broker.bindConversation('worker-1', 'read-worker', spawn.runId);
  broker.finishAgent({ conversationId: 'read-worker' }, 'RESULT: retained after revocation');
  broker.releaseQuiescentRun({ allowPendingReports: true }, spawn.runId);
  const barrier = faultGate();
  broker.onSwarmPersistNow(async snapshot => {
    await barrier.hold();
    await durable.writeDurableNow('swarm', snapshot);
  });
  const pending = worker('status', { ownerId, runId: spawn.runId });
  await barrier.entered;
  const current = config.getConfig();
  await config.saveConfig({ ...current,
    controlApi: { enabled: true, allowActions: setting !== 'actions' },
    multiAgent: { ...current.multiAgent, enabled: setting !== 'workers' }
  });
  barrier.release();
  expect((await pending).status).toBe(403);
  await config.saveConfig({ ...config.getConfig(), controlApi: { enabled: true, allowActions: true },
    multiAgent: { ...current.multiAgent, enabled: true }
  });
  expect((await worker('reports', { ownerId, runId: spawn.runId })).body.messages)
    .toMatchObject([{ text: expect.stringContaining('retained after revocation') }]);
});
