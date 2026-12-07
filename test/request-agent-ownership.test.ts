import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString(), shouldReEncrypt: false })
  },
  clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openExternal: async () => undefined }
}));

const { defaultConfig, getConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initDurableStore, flushDurable, resetDurableForTests } = await import('../src/main/durable.js');
const { initSessionStore, resetSessionStoreForTests, createSession, flushSessions, rebindSession } = await import('../src/main/session/store.js');
const { observeProviderSessionRequest, observeRequestCorrelation, requestCorrelation, resetCorrelationRegistryForTests } = await import('../src/main/session/correlation.js');
const broker = await import('../src/main/agents.js');
const { resetRequestPlansForTests } = await import('../src/main/session/request-plans.js');
const { openContinuationNow, resetContinuationsForTests } = await import('../src/main/session/continuation.js');
// Keep cold module loading in file setup rather than charging it to the recorder round-trip's
// 30-second assertion budget. The timed case below still uses the real DOM, recorder and broker.
const { JSDOM } = await import('jsdom');
const { readFileSync } = await import('node:fs');
const { recordRequestEvidence, noteChatOrigin, resetRecorderForTests } = await import('../src/main/session/recorder.js');
const { findSessionByConversation, getSession } = await import('../src/main/session/store.js');
const { dispatch, ok } = await import('../src/main/mcp/kernel.js');
const { currentCaller } = await import('../src/main/mcp/call-context.js');

let directory: string;
const request = { requestId: 'wfr_request_prime' };

async function permit(enabled: boolean): Promise<void> {
  const config = defaultConfig();
  await saveConfig({ ...config, multiAgent: { ...config.multiAgent, enabled: true, maxWorkers: 3, allowUnattributedCalls: enabled } });
}

beforeAll(async () => {
  directory = await makeTempDir('clf-request-agents-');
  initConfigPath(directory);
  initDurableStore(directory);
  initSessionStore(directory);
});
beforeEach(async () => {
  broker.resetAgentsForTests();
  resetCorrelationRegistryForTests();
  resetContinuationsForTests();
  resetRequestPlansForTests();
  broker.onSwarmPersistNow(async () => undefined);
  await permit(true);
});
afterAll(async () => {
  await flushSessions();
  await flushDurable();
  broker.resetAgentsForTests();
  resetSessionStoreForTests();
  resetDurableForTests();
  await removeTempDir(directory);
});

it('starts workers owned by one unresolved request without inventing a conversation', async () => {
  const opened = vi.fn();
  broker.onSpawnRequest(opened);
  expect(broker.statusForCaller(request).self).toBeNull();
  const stage = broker.stageSpawn({ caller: request, workers: [{ task: 'Read the parser' }] });
  expect(opened).not.toHaveBeenCalled();
  expect(broker.statusForCaller(request).self).toBeNull();
  expect(() => broker.stageSpawn({ caller: request, workers: [{ task: 'Concurrent duplicate' }] })).toThrow(/SPAWN_IN_PROGRESS/);
  expect(await broker.persistCriticalSwarmNow()).toBe(true);
  stage.commit();
  broker.requestWorkerBootstraps(stage.created.map(worker => worker.id), stage.runId);
  expect(opened).toHaveBeenCalledOnce();
  expect(broker.statusForCaller(request)).toMatchObject({ runId: stage.runId, self: { id: 'prime', conversationId: null } });
  expect(broker.statusForCaller({ requestId: 'wfr_other_request' }).state.agents).toEqual([]);
  expect(broker.statusForCaller({ conversationId: 'unrelated-chat' }).state.agents).toEqual([]);
  expect(broker.bindConversation('worker-1', 'request-worker-chat', stage.runId)).toBe(true);
  broker.sendMessage(request, 'worker-1', 'Inspect only');
  expect(broker.offerMessagesForConversation('request-worker-chat')?.messages[0]?.text).toBe('Inspect only');
  broker.finishAgent({ conversationId: 'request-worker-chat' }, 'Parser reviewed');
  expect(broker.statusForCaller(request).state.agents.find(worker => worker.id === 'worker-1')?.result).toBe('Parser reviewed');
});

it('uses a provider-session principal as a stable prime owner across separate MCP requests', async () => {
  await permit(false);
  const providerSessionKey = 'a'.repeat(64);
  const profile = '11111111-1111-4111-8111-111111111111';
  const caller = { providerSessionKey, setupProfileId: profile, requestId: 'wfr_provider_first' };
  const opened = vi.fn();
  broker.onSpawnRequest(opened);
  const spawned = broker.spawn({ caller, workers: [{ task: 'Read the parser' }] });
  expect(opened).toHaveBeenCalledOnce();
  expect(broker.isRequestOnlyCaller({ ...caller, requestId: 'wfr_provider_second' })).toBe(false);
  expect(broker.primeOwnerSentence(caller, spawned.runId)).toMatch(/provider session/);
  expect(broker.statusForCaller({ ...caller, requestId: 'wfr_provider_second' }).runId).toBe(spawned.runId);

  // Same user but another host conversation, another Setup profile, or request-only callers
  // cannot see or mutate this family.
  expect(broker.statusForCaller({ providerSessionKey: 'b'.repeat(64), setupProfileId: profile }).state.agents).toEqual([]);
  expect(() => broker.statusForCaller({ providerSessionKey, setupProfileId: '22222222-2222-4222-8222-222222222222' }))
    .toThrow(/CONNECTION_PROFILE_MISMATCH/);
  expect(() => broker.statusForCaller({ requestId: 'wfr_provider_stranger' })).toThrow(/Identity|caller/i);
  getConfig().multiAgent.allowUnattributedCalls = true;
  expect(broker.statusForCaller({ requestId: 'wfr_provider_first' }).state.agents).toEqual([]);
  getConfig().multiAgent.allowUnattributedCalls = false;
  expect(() => broker.sendMessage({ providerSessionKey: 'b'.repeat(64), setupProfileId: profile }, 'worker-1', 'Impersonate')).toThrow();

  expect(broker.bindConversation('worker-1', 'provider-worker-chat', spawned.runId)).toBe(true);
  broker.sendMessage({ ...caller, requestId: 'wfr_provider_second' }, 'worker-1', 'Review only');
  expect(broker.offerMessagesForConversation('provider-worker-chat')?.messages.map(message => message.text)).toEqual(['Review only']);
  broker.finishAgent({ conversationId: 'provider-worker-chat', setupProfileId: profile }, 'Parser reviewed');
  expect(broker.statusForCaller({ ...caller, requestId: 'wfr_provider_third' }).state.agents.find(worker => worker.id === 'worker-1')?.result)
    .toBe('Parser reviewed');
  const inbox = broker.offerMessagesForCaller({ ...caller, requestId: 'wfr_provider_report_next' });
  expect(inbox?.agentId).toBe('prime');
  expect(inbox?.messages.map(message => message.text).join('\n')).toContain('Parser reviewed');
  const acknowledged = broker.acknowledgeOffersForCaller({ ...caller, requestId: 'wfr_provider_report_ack' }, false, Date.now() + 1);
  expect(acknowledged?.messages.map(message => message.text).join('\n')).toContain('Parser reviewed');
});

it('refuses a new prime run to a parked worker known only by its page-proven provider key', async () => {
  await permit(false);
  const primeKey = 'f'.repeat(64), workerKey = '5'.repeat(64);
  const profile = '44444444-4444-4444-8444-444444444444';
  const prime = { providerSessionKey: primeKey, setupProfileId: profile, requestId: 'wfr_parked_prime' };
  const spawned = broker.spawn({ caller: prime, workers: [{ task: 'Then park' }] });
  expect(broker.bindConversation('worker-1', 'parked-worker-chat', spawned.runId)).toBe(true);
  const workerSession = await createSession({ conversationId: 'parked-worker-chat' });
  // One page-proven call of the worker tied its host session key to its chat.
  expect(await observeProviderSessionRequest('wfr_parked_worker_proof', workerKey)).toBe('unbound');
  observeRequestCorrelation({ requestId: 'wfr_parked_worker_proof', conversationId: 'parked-worker-chat', sessionId: workerSession.id,
    messageId: 'parked-worker-proof', tool: 'agents', observedAt: Date.now() });
  broker.finishAgent({ conversationId: 'parked-worker-chat', setupProfileId: profile }, 'Done');
  expect(broker.releaseQuiescentRun({ allowPendingReports: true }, spawned.runId)).toBe(true);
  expect(broker.hasActiveWorkers()).toBe(false);

  // With no active family, a key-only call skips page proof. The worker's key must not start a prime.
  expect(() => broker.spawn({ caller: { providerSessionKey: workerKey, setupProfileId: profile, requestId: 'wfr_parked_worker_spawn' },
    workers: [{ task: 'Nested' }] })).toThrow(/WORKTREE_OWNER_UNAVAILABLE/);
  expect(broker.snapshotSwarm()?.activeRuns ?? []).toHaveLength(0);
  // The family's own provider owner still resumes it.
  expect(() => broker.spawn({ caller: { ...prime, requestId: 'wfr_parked_prime_again' }, workers: [{ task: 'Resume' }] })).not.toThrow();
  expect(broker.snapshotSwarm()?.activeRuns).toHaveLength(1);
});

it('persists provider-session ownership through active and dormant snapshot v8 restore', async () => {
  await permit(false);
  const providerSessionKey = 'c'.repeat(64);
  const caller = { providerSessionKey, setupProfileId: '33333333-3333-4333-8333-333333333333', requestId: 'wfr_provider_persist' };
  const spawned = broker.spawn({ caller, workers: [{ task: 'Survive restart' }] });
  expect(broker.snapshotSwarm()).toMatchObject({ version: 8, activeRuns: [{ primeProviderSessionKey: providerSessionKey }] });
  broker.bindConversation('worker-1', 'provider-worker-persisted', spawned.runId);
  broker.restoreSwarm(broker.snapshotSwarm());
  expect(broker.statusForCaller({ ...caller, requestId: 'wfr_provider_after_restart' }).runId).toBe(spawned.runId);

  broker.finishAgent({ conversationId: 'provider-worker-persisted', setupProfileId: caller.setupProfileId }, 'Done');
  broker.releaseQuiescentRun({ allowPendingReports: true }, spawned.runId);
  const dormant = broker.snapshotSwarm();
  expect(dormant?.dormantRuns?.[0]?.primeProviderSessionKey).toBe(providerSessionKey);
  broker.restoreSwarm(dormant);
  expect(broker.statusForCaller({ ...caller, requestId: 'wfr_provider_dormant' })).toMatchObject({
    runId: null, state: { retainedHistory: true }
  });
  broker.sendMessage({ ...caller, requestId: 'wfr_provider_reactivate' }, 'worker-1', 'Follow-up');
  expect(broker.statusForCaller({ ...caller, requestId: 'wfr_provider_reactivated' }).state.agents.find(worker => worker.id === 'worker-1')?.state)
    .toBe('waking');
});

it('promotes a provider-only family by its own key without a request id, and never on another key', async () => {
  await permit(false);
  const { getLog } = await import('../src/main/logger.js');
  const keyA = '7'.repeat(64), keyB = '8'.repeat(64), keyC = '6'.repeat(64);
  const conversationId = 'provider-promoted-by-key';
  const session = await createSession({ conversationId });
  // Spawned with no x-request-id, as a client may do: no request can carry the page proof.
  const familyA = broker.spawn({ caller: { providerSessionKey: keyA }, workers: [{ task: 'Promote by key' }] });
  const familyB = broker.spawn({ caller: { providerSessionKey: keyB }, workers: [{ task: 'Stay provider-owned' }] });
  // A later request of session A is proven by its page; that binds key A to the conversation.
  expect(await observeProviderSessionRequest('wfr_key_anchor', keyA)).toBe('unbound');
  expect(observeRequestCorrelation({ requestId: 'wfr_key_anchor', conversationId, sessionId: session.id,
    messageId: 'provider-key-anchor-message', tool: 'agents', observedAt: Date.now() })).toBe('stored');
  await broker.reconcileAgentRequestOwners();
  expect(broker.primeConversation(familyA.runId)).toBe(conversationId);
  expect(broker.primeConversation(familyB.runId)).toBeNull();
  expect(broker.statusForCaller({ providerSessionKey: keyB }).runId).toBe(familyB.runId);
  // The family's own request proven with another key never attaches it; the skip is logged once.
  const before = getLog().length;
  const requestId = 'wfr_key_mismatch_prime';
  const familyC = broker.spawn({ caller: { requestId, providerSessionKey: keyC }, workers: [{ task: 'Mismatch' }] });
  expect(familyC.runId).not.toBe(familyB.runId);
  observeRequestCorrelation({ requestId, conversationId: 'provider-key-other-chat', sessionId: (await createSession({ conversationId: 'provider-key-other-chat' })).id,
    messageId: 'provider-key-mismatch-message', tool: 'agents', observedAt: Date.now() });
  await broker.reconcileAgentRequestOwners();
  await broker.reconcileAgentRequestOwners();
  expect(broker.primeConversation(familyC.runId)).toBeNull();
  const skipped = getLog().slice(before).filter(row => row.message.includes(`provider-owned family ${familyC.runId} not attached`));
  expect(skipped).toHaveLength(1);
  expect(skipped[0]!.message).not.toContain(keyC);
});

it('promotes a restored provider-only family when a later request of its session is proven', async () => {
  await permit(false);
  const key = '9'.repeat(64);
  const conversationId = 'provider-restored-promotion';
  const session = await createSession({ conversationId });
  // The creating request's pending key binding is process memory; after a restart only the
  // family's key remains. A later proven request of the same session must still promote it.
  const spawned = broker.spawn({ caller: { requestId: 'wfr_restored_prime', providerSessionKey: key }, workers: [{ task: 'Restart' }] });
  const snapshot = broker.snapshotSwarm();
  broker.resetAgentsForTests();
  broker.restoreSwarm(snapshot);
  expect(await observeProviderSessionRequest('wfr_restored_anchor', key)).toBe('unbound');
  observeRequestCorrelation({ requestId: 'wfr_restored_anchor', conversationId, sessionId: session.id,
    messageId: 'provider-restored-anchor-message', tool: 'agents', observedAt: Date.now() });
  await broker.reconcileAgentRequestOwners();
  expect(broker.primeConversation(spawned.runId)).toBe(conversationId);
});

it('keeps the request id of promoted provider families so both restore', async () => {
  await permit(false);
  const keyA = 'a1'.repeat(32), keyB = 'b2'.repeat(32);
  const conversationId = 'provider-two-families-one-chat';
  const session = await createSession({ conversationId });
  const familyA = broker.spawn({ caller: { requestId: 'wfr_two_a', providerSessionKey: keyA }, workers: [{ task: 'A' }] });
  const familyB = broker.spawn({ caller: { requestId: 'wfr_two_b', providerSessionKey: keyB }, workers: [{ task: 'B' }] });
  for (const [requestId, key] of [['wfr_two_anchor_a', keyA], ['wfr_two_anchor_b', keyB]] as const) {
    expect(await observeProviderSessionRequest(requestId, key)).toBe('unbound');
    observeRequestCorrelation({ requestId, conversationId, sessionId: session.id,
      messageId: `${requestId}-message`, tool: 'agents', observedAt: Date.now() });
  }
  await broker.reconcileAgentRequestOwners();
  expect(broker.primeConversation(familyA.runId)).toBe(conversationId);
  expect(broker.primeConversation(familyB.runId)).toBe(conversationId);
  const snapshot = broker.snapshotSwarm()!;
  expect(snapshot.activeRuns!.map(run => run.primeRequestId).sort()).toEqual(['wfr_two_a', 'wfr_two_b']);
  broker.resetAgentsForTests();
  broker.restoreSwarm(snapshot);
  expect(broker.snapshotSwarm()!.activeRuns!.map(run => run.runId).sort()).toEqual([familyA.runId, familyB.runId].sort());
});

it('does not attach a provider family whose key becomes conflicting while reconciliation waits', async () => {
  await permit(false);
  const key = 'c3'.repeat(32);
  const sessionA = await createSession({ conversationId: 'provider-conflict-a' });
  const sessionB = await createSession({ conversationId: 'provider-conflict-b' });
  const family = broker.spawn({ caller: { providerSessionKey: key }, workers: [{ task: 'Conflict' }] });
  expect(await observeProviderSessionRequest('wfr_conflict_a', key)).toBe('unbound');
  expect(await observeProviderSessionRequest('wfr_conflict_b', key)).toBe('unbound');
  observeRequestCorrelation({ requestId: 'wfr_conflict_a', conversationId: 'provider-conflict-a', sessionId: sessionA.id,
    messageId: 'provider-conflict-a-message', tool: 'agents', observedAt: Date.now() });
  // Reconciliation captures proof A, then awaits session reads; meanwhile chat B also proves the key.
  const reconciling = broker.reconcileAgentRequestOwners();
  observeRequestCorrelation({ requestId: 'wfr_conflict_b', conversationId: 'provider-conflict-b', sessionId: sessionB.id,
    messageId: 'provider-conflict-b-message', tool: 'agents', observedAt: Date.now() });
  await reconciling;
  await broker.reconcileAgentRequestOwners();
  expect(broker.primeConversation(family.runId)).toBeNull();
});

it('stops a provider key from owning its family once two native chats claim it', async () => {
  await permit(false);
  const key = 'e5'.repeat(32);
  const family = broker.spawn({ caller: { providerSessionKey: key }, workers: [{ task: 'Ambiguous' }] });
  expect(broker.statusForCaller({ providerSessionKey: key }).runId).toBe(family.runId);
  for (const suffix of ['a', 'b']) {
    const session = await createSession({ conversationId: `provider-ambiguous-${suffix}` });
    expect(await observeProviderSessionRequest(`wfr_ambiguous_${suffix}`, key)).toBe(suffix === 'a' ? 'unbound' : 'known');
    observeRequestCorrelation({ requestId: `wfr_ambiguous_${suffix}`, conversationId: `provider-ambiguous-${suffix}`, sessionId: session.id,
      messageId: `provider-ambiguous-${suffix}-message`, tool: 'agents', observedAt: Date.now() });
  }
  // The same caller a call captured before the conflict is now unidentified, not the family's prime.
  expect(() => broker.statusForCaller({ providerSessionKey: key })).toThrow(/WORKER_IDENTITY_LOST/);
  expect(() => broker.sendMessage({ providerSessionKey: key }, 'worker-1', 'Still prime?')).toThrow();
});

it('rejects duplicate provider-session owners while restoring snapshot v8', async () => {
  await permit(false);
  const keyA = '1'.repeat(64), keyB = '2'.repeat(64);
  const profile = '55555555-5555-4555-8555-555555555555';
  const callerA = { providerSessionKey: keyA, setupProfileId: profile, requestId: 'wfr_provider_duplicate_a' };
  const callerB = { providerSessionKey: keyB, setupProfileId: profile, requestId: 'wfr_provider_duplicate_b' };
  const runA = broker.spawn({ caller: callerA, workers: [{ task: 'Keep owner A' }] });
  broker.spawn({ caller: callerB, workers: [{ task: 'Reject duplicate owner B' }] });
  const snapshot = broker.snapshotSwarm()!;
  expect(snapshot.version).toBe(8);
  expect(snapshot.activeRuns).toHaveLength(2);
  const corrupted = structuredClone(snapshot);
  corrupted.activeRuns![1]!.primeProviderSessionKey = keyA;

  broker.resetAgentsForTests();
  broker.restoreSwarm(corrupted);
  expect(broker.statusForCaller({ ...callerA, requestId: 'wfr_provider_duplicate_a_after_restore' }).runId).toBe(runA.runId);
  expect(broker.statusForCaller({ ...callerB, requestId: 'wfr_provider_duplicate_b_after_restore' }).state.agents).toEqual([]);
});

it('discards a whole restored v8 family whose provider key is invalid', async () => {
  await permit(false);
  const profile = '77777777-7777-4777-8777-777777777777';
  const kept = { providerSessionKey: '3'.repeat(64), setupProfileId: profile, requestId: 'wfr_invalid_key_kept' };
  const damaged = { providerSessionKey: '4'.repeat(64), setupProfileId: profile, requestId: 'wfr_invalid_key_damaged' };
  const keptRun = broker.spawn({ caller: kept, workers: [{ task: 'Keep this family' }] });
  const damagedRun = broker.spawn({ caller: damaged, workers: [{ task: 'Lose this family' }] });
  const active = structuredClone(broker.snapshotSwarm()!);
  active.activeRuns!.find(run => run.runId === damagedRun.runId)!.primeProviderSessionKey = 'not-a-provider-key';

  broker.resetAgentsForTests();
  broker.restoreSwarm(active);
  // The record goes whole: no family falls back to its request id or to an ownerless prime.
  expect(broker.snapshotSwarm()?.activeRuns?.map(run => run.runId)).toEqual([keptRun.runId]);
  expect(broker.statusForCaller({ ...kept, requestId: 'wfr_invalid_key_kept_after' }).runId).toBe(keptRun.runId);
  getConfig().multiAgent.allowUnattributedCalls = true;
  expect(broker.agentFamiliesForCaller({ requestId: damaged.requestId })).toEqual([]);
  getConfig().multiAgent.allowUnattributedCalls = false;

  // The same for a parked family.
  broker.resetAgentsForTests();
  for (const [index, caller] of [kept, damaged].entries()) {
    const run = broker.spawn({ caller: { ...caller, requestId: `${caller.requestId}_parked` }, workers: [{ task: 'Then park' }] });
    expect(broker.bindConversation('worker-1', `invalid-key-worker-${index}`, run.runId)).toBe(true);
    broker.finishAgent({ conversationId: `invalid-key-worker-${index}`, setupProfileId: profile }, 'Done');
    expect(broker.releaseQuiescentRun({ allowPendingReports: true }, run.runId)).toBe(true);
  }
  const dormant = structuredClone(broker.snapshotSwarm()!);
  expect(dormant.dormantRuns).toHaveLength(2);
  dormant.dormantRuns!.find(run => run.primeProviderSessionKey === damaged.providerSessionKey)!.primeProviderSessionKey = 'not-a-provider-key';
  broker.resetAgentsForTests();
  broker.restoreSwarm(dormant);
  expect(broker.snapshotSwarm()?.dormantRuns?.map(run => run.primeProviderSessionKey)).toEqual([kept.providerSessionKey]);
});

it('gives a resumed desktop conversation, which arrives with a new provider key, no reach into the old family', async () => {
  await permit(false);
  const profile = '66666666-6666-4666-8666-666666666666';
  const before = { providerSessionKey: '8'.repeat(64), setupProfileId: profile, requestId: 'wfr_resume_before' };
  const after = { providerSessionKey: '9'.repeat(64), setupProfileId: profile, requestId: 'wfr_resume_after' };
  const old = broker.spawn({ caller: before, workers: [{ task: 'Before Compact & Resume' }] });
  // Compact & Resume moves only chat-owned primes: continuations are keyed by conversation. The
  // resumed desktop conversation sends a new openai/session, so its key names a new principal.
  expect(broker.agentFamiliesForCaller(after)).toEqual([]);
  expect(broker.statusForCaller(after).state.agents).toEqual([]);
  expect(() => broker.sendMessage({ ...after, runId: old.runId }, 'worker-1', 'Continue')).toThrow();
  const fresh = broker.spawn({ caller: after, workers: [{ task: 'After resume' }] });
  expect(fresh.runId).not.toBe(old.runId);
  expect(broker.statusForCaller({ ...before, requestId: 'wfr_resume_before_again' }).runId).toBe(old.runId);
  expect(broker.agentFamiliesForCaller(after)).toEqual([{ run_id: fresh.runId, running: true }]);
});

it('upgrades a provider-only owner only when the same request receives matching native page proof', async () => {
  await permit(false);
  const providerSessionKey = 'd'.repeat(64);
  const requestId = 'wfr_provider_upgrade';
  expect(await observeProviderSessionRequest(requestId, providerSessionKey)).toBe('unbound');
  const session = await createSession({ conversationId: 'provider-prime-page-upgrade' });
  const spawned = broker.spawn({ caller: { requestId, providerSessionKey }, workers: [{ task: 'Attach only to exact proof' }] });
  observeRequestCorrelation({ requestId, conversationId: 'provider-prime-page-upgrade', sessionId: session.id,
    messageId: 'provider-prime-page-upgrade-message', tool: 'agents', observedAt: Date.now() });
  await broker.reconcileAgentRequestOwners();
  const pageCaller = { conversationId: 'provider-prime-page-upgrade', sessionId: session.id, requestId: 'wfr_provider_page_next' };
  expect(broker.statusForCaller(pageCaller).runId).toBe(spawned.runId);
  expect(broker.primeConversation(spawned.runId)).toBe('provider-prime-page-upgrade');
  // Once the exact page proof upgrades the family, a provider-only caller cannot retain ownership.
  expect(broker.statusForCaller({ providerSessionKey, requestId: 'wfr_provider_later_unproven' }).state.agents).toEqual([]);
});

it('upgrades a provider-only owner when a different request in the same session later receives native page proof', async () => {
  await permit(false);
  const providerSessionKey = 'e'.repeat(64);
  const profile = '44444444-4444-4444-8444-444444444444';
  const primeRequestId = 'wfr_provider_prime_before_page';
  const anchorRequestId = 'wfr_provider_later_page_anchor';
  const conversationId = 'provider-session-late-page-proof';
  const session = await createSession({ conversationId });

  expect(await observeProviderSessionRequest(primeRequestId, providerSessionKey)).toBe('unbound');
  const spawned = broker.spawn({ caller: { requestId: primeRequestId, providerSessionKey, setupProfileId: profile },
    workers: [{ task: 'Keep ownership through a later page anchor' }] });
  expect(broker.statusForCaller({ providerSessionKey, requestId: 'wfr_provider_before_anchor', setupProfileId: profile }).runId)
    .toBe(spawned.runId);

  expect(await observeProviderSessionRequest(anchorRequestId, providerSessionKey)).toBe('unbound');
  expect(observeRequestCorrelation({ requestId: anchorRequestId, conversationId, sessionId: session.id,
    messageId: 'provider-later-anchor-message', tool: 'agents', observedAt: Date.now() })).toBe('stored');
  // Native proof for the second request publishes a derived alias for the original prime request.
  // Its correlation shape carries providerSessionAnchor + providerSessionKey (not the anchor's
  // providerSessionKeys array), and must still be recognized as the same validated session.
  expect(await observeProviderSessionRequest(primeRequestId, providerSessionKey)).toBe('known');
  expect(requestCorrelation(primeRequestId)).toMatchObject({
    conversationId, providerSessionAnchor: anchorRequestId, providerSessionKey
  });
  await broker.reconcileAgentRequestOwners();
  expect(broker.primeConversation(spawned.runId)).toBe(conversationId);

  const laterRequestId = 'wfr_provider_after_anchor';
  expect(await observeProviderSessionRequest(laterRequestId, providerSessionKey)).toBe('known');
  expect(requestCorrelation(laterRequestId)).toMatchObject({
    conversationId, providerSessionAnchor: anchorRequestId, providerSessionKey
  });
  expect(broker.statusForCaller({ requestId: laterRequestId, providerSessionKey, setupProfileId: profile }).runId)
    .toBe(spawned.runId);
  // Once the owner has upgraded, a caller with only a guessed provider key and no exact/derived
  // request proof cannot keep acting as the page-proven prime.
  expect(broker.statusForCaller({ providerSessionKey, requestId: 'wfr_provider_unproven_after_upgrade', setupProfileId: profile }).state.agents)
    .toEqual([]);
});

// #1841: Codex sends every tool call as a new request. Its spawn made a run owned by that one
// request, and each later call was refused with "AGENTS_BUSY … Call agents action=spawn to create
// workers", so it started more workers nobody could reach and never got a result.
it('tells a later call without a chat that it cannot reach the run, and not to spawn again', () => {
  const spawned = broker.spawn({ caller: request, workers: [{ task: 'Read the parser' }] });
  const later = { requestId: 'wfr_codex_next_call' };
  for (const call of [() => broker.identify(later), () => broker.sendMessage(later, 'worker-1', 'Status?'),
    () => broker.statusForCaller({ ...later, runId: spawned.runId }),
    () => broker.spawn({ caller: { ...later, runId: spawned.runId }, workers: [{ task: 'Again' }] })]) {
    expect(call).toThrow(/AGENTS_NO_CHAT/);
    expect(call).toThrow(/Do not call agents action=spawn again/);
    // #2172: a chat open on another computer reaches this Core without its page; the refusal says where to go.
    expect(call).toThrow(/open in another computer's browser, call that computer's Core instead/);
  }
  // The spawn already says so, so the model does not wait for results that cannot arrive.
  expect(broker.primeOwnerSentence(request, spawned.runId)).toMatch(/only later tool calls of this same request can reach/);
  expect(broker.primeOwnerSentence({ conversationId: 'a-chat' }, spawned.runId)).toBe(`This conversation is now the prime agent of run ${spawned.runId}. `);
  // Parked, the run is still out of reach, and nothing says to start one.
  broker.resetAgentsForTests();
  expect(() => broker.identify(later)).toThrow(/AGENTS_NO_CHAT/);
  // A chat that owns nothing keeps the ordinary answers.
  broker.spawn({ caller: request, workers: [{ task: 'Read the parser' }] });
  expect(() => broker.identify({ conversationId: 'unrelated-chat' })).toThrow(/AGENTS_BUSY/);
});

it('keeps request ownership across restart, late proof and a subsequent request', async () => {
  const session = await createSession({ conversationId: 'request-prime-resolved' });
  const spawned = broker.spawn({ caller: request, workers: [{ task: 'Keep the family' }] });
  broker.bindConversation('worker-1', 'request-worker-restored', spawned.runId);
  broker.restoreSwarm(broker.snapshotSwarm());
  expect(broker.statusForCaller(request).runId).toBe(spawned.runId);
  observeRequestCorrelation({ ...request, conversationId: 'request-prime-resolved', sessionId: session.id,
    messageId: 'request-prime-message', tool: 'agents', observedAt: Date.now() });
  await broker.reconcileAgentRequestOwners();
  const later = { conversationId: 'request-prime-resolved', sessionId: session.id, requestId: 'wfr_next_turn' };
  expect(broker.statusForCaller(later).runId).toBe(spawned.runId);
  expect(broker.statusForCaller(later).self?.conversationId).toBe('request-prime-resolved');
  broker.sendMessage(later, 'worker-1', 'Continue');
  expect(broker.offerMessagesForConversation('request-worker-restored')?.messages[0]?.text).toBe('Continue');
  expect(() => broker.sendMessage({ requestId: 'wfr_stranger' }, 'worker-1', 'Wrong owner')).toThrow();
});

it.each(['active', 'sleeping'] as const)('links an already recorded %s worker to its late-identified prime without needing another worker event', async state => {
  const { getSession, readEvents } = await import('../src/main/session/store.js');
  const parent = await createSession({ conversationId: `late-origin-prime-${state}` });
  const conversationId = `late-origin-worker-${state}`;
  const child = await createSession({ conversationId, title: 'User-named worker',
    origin: { kind: 'worker', agentId: 'worker-1', fromSessionId: null, task: 'Original task' } });
  const fleet = broker.spawn({ caller: request, workers: [{ task: 'Original task' }] });
  broker.bindConversation('worker-1', conversationId, fleet.runId);
  if (state === 'sleeping') {
    broker.finishAgent({ conversationId }, 'The worker produced its report');
    broker.releaseQuiescentRun({ allowPendingReports: true }, fleet.runId);
  }
  expect((await getSession(child.id))?.origin?.fromSessionId).toBeNull();
  observeRequestCorrelation({ ...request, conversationId: parent.conversationId!, sessionId: parent.id,
    messageId: 'exact-spawn-request', tool: 'agents', observedAt: Date.now() });
  await broker.reconcileAgentRequestOwners();
  const linked = await getSession(child.id);
  expect(linked?.origin).toEqual({ ...child.origin, fromSessionId: parent.id });
  expect(linked?.title).toBe(child.title);
  expect((await readEvents(parent.id)).filter(event => event.kind === 'agent_message')).toEqual([]);
  if (state === 'sleeping') expect(broker.offerMessagesForCaller({ conversationId: parent.conversationId! })?.messages)
    .toEqual([expect.objectContaining({ text: expect.stringContaining('The worker produced its report') })]);
  broker.restoreSwarm(broker.snapshotSwarm());
  await broker.reconcileAgentRequestOwners();
  expect((await getSession(child.id))?.origin).toEqual(linked?.origin);
});

it('does not rewrite a recorded worker parent, title or task when a provisional fleet becomes identifiable', async () => {
  const { getSession } = await import('../src/main/session/store.js');
  const parent = await createSession({ conversationId: 'late-origin-new-prime' });
  const previous = await createSession({ conversationId: 'late-origin-original-prime' });
  const child = await createSession({ conversationId: 'late-origin-preserved-worker', title: 'Keep my title',
    origin: { kind: 'worker', agentId: 'worker-1', fromSessionId: previous.id, task: 'Keep original task' } });
  const fleet = broker.spawn({ caller: request, workers: [{ task: 'Different current task' }] });
  broker.bindConversation('worker-1', child.conversationId!, fleet.runId);
  observeRequestCorrelation({ ...request, conversationId: parent.conversationId!, sessionId: parent.id,
    messageId: 'exact-spawn-parent-proof', tool: 'agents', observedAt: Date.now() });
  await broker.reconcileAgentRequestOwners();
  expect((await getSession(child.id))?.origin).toEqual(child.origin);
  expect((await getSession(child.id))?.title).toBe(child.title);
});

it('does not duplicate an unpublished fleet when its request is identified during the acceptance barrier', async () => {
  const session = await createSession({ conversationId: 'staged-proof-owner' });
  const stage = broker.stageSpawn({ caller: request, workers: [{ task: 'Still being accepted' }] });
  observeRequestCorrelation({ ...request, conversationId: 'staged-proof-owner', sessionId: session.id,
    messageId: 'staged-proof', tool: 'agents', observedAt: Date.now() });
  await broker.reconcileAgentRequestOwners();
  expect(broker.statusForCaller(request).self).toBeNull();
  expect(() => broker.stageSpawn({ caller: request, workers: [{ task: 'Must not duplicate' }] })).toThrow(/SPAWN_IN_PROGRESS/);
  stage.commit();
  await broker.reconcileAgentRequestOwners();
  expect(broker.agentFamiliesForCaller({ conversationId: 'staged-proof-owner' })).toEqual([{ run_id: stage.runId, running: true }]);
});

it('keeps a parked request family and revives its existing worker', () => {
  const spawned = broker.spawn({ caller: request, workers: [{ task: 'Reusable task' }] });
  broker.bindConversation('worker-1', 'request-worker-parked', spawned.runId);
  broker.finishAgent({ conversationId: 'request-worker-parked' }, 'First task complete');
  broker.releaseQuiescentRun({ allowPendingReports: true }, spawned.runId);
  broker.restoreSwarm(broker.snapshotSwarm());
  expect(broker.statusForCaller(request).state.retainedHistory).toBe(true);
  broker.sendMessage(request, 'worker-1', 'Review the follow-up');
  expect(broker.statusForCaller(request).state.agents.find(worker => worker.id === 'worker-1')?.state).toBe('waking');
});

it('does not let the opt-in impersonate an existing worker or grant foreign family access', async () => {
  const spawned = broker.spawn({ caller: { conversationId: 'established-prime' }, workers: [{ task: 'Existing family' }] });
  broker.bindConversation('worker-1', 'established-worker', spawned.runId);
  expect(() => broker.spawn({ caller: { conversationId: 'established-worker', requestId: 'wfr_known_worker' },
    workers: [{ task: 'Forbidden descendant' }] })).toThrow(/Workers must not create|worker in this run/);
  expect(broker.statusForCaller(request).state.agents).toEqual([]);
  await permit(false);
  expect(() => broker.spawn({ caller: request, workers: [{ task: 'Disabled request access' }] })).toThrow();
  await permit(true);
  expect(() => broker.spawn({ caller: {}, workers: [{ task: 'No owner key' }] })).toThrow();
});

it('reattaches several request fleets beside an existing fleet without renaming or losing workers', async () => {
  const session = await createSession({ conversationId: 'fleet-owner' });
  const prime = { conversationId: 'fleet-owner', sessionId: session.id };
  const existing = broker.spawn({ caller: prime, workers: [{ task: 'Original fleet' }] });
  const a = broker.spawn({ caller: { requestId: 'wfr_fleet_a' }, workers: [{ task: 'Unattributed fleet A' }] });
  const b = broker.spawn({ caller: { requestId: 'wfr_fleet_b' }, workers: [{ task: 'Unattributed fleet B' }] });
  for (const [index, fleet] of [existing, a, b].entries()) broker.bindConversation('worker-1', `fleet-worker-${index}`, fleet.runId);
  for (const requestId of ['wfr_fleet_a', 'wfr_fleet_b']) observeRequestCorrelation({ requestId,
    conversationId: 'fleet-owner', sessionId: session.id, messageId: requestId, tool: 'agents', observedAt: Date.now() });
  await broker.reconcileAgentRequestOwners();
  expect(broker.agentFamiliesForCaller(prime)).toHaveLength(3);
  for (const fleet of [existing, a, b]) expect(broker.primeConversation(fleet.runId)).toBe('fleet-owner');
  expect(() => broker.sendMessage(prime, 'worker-1', 'Ambiguous recipient')).toThrow(/run_id/);
  for (const [index, fleet] of [existing, a, b].entries()) {
    broker.sendMessage({ ...prime, runId: fleet.runId }, 'worker-1', `Only fleet ${index}`);
    expect(broker.offerMessagesForConversation(`fleet-worker-${index}`)?.messages.map(message => message.text)).toEqual([`Only fleet ${index}`]);
  }
  broker.restoreSwarm(broker.snapshotSwarm());
  expect(broker.agentFamiliesForCaller(prime)).toHaveLength(3);
  expect(() => broker.sendMessage({ requestId: 'wfr_foreign', runId: a.runId }, 'worker-1', 'Foreign')).toThrow();
  broker.primeConversationGone(prime.conversationId);
  for (const fleet of [existing, a, b]) expect(broker.statusForCaller({ ...prime, runId: fleet.runId }).self?.state).toBe('detached');
  expect(broker.noteAgentAlive(prime.conversationId)?.revived).toBe(true);
  for (const fleet of [existing, a, b]) expect(broker.statusForCaller({ ...prime, runId: fleet.runId }).self?.state).toBe('active');
});

it('moves active and parked fleets through a handoff and attaches later proof to the replacement chat', async () => {
  const session = await createSession({ conversationId: 'fleet-handoff-a' });
  const original = { conversationId: 'fleet-handoff-a', sessionId: session.id };
  const active = broker.spawn({ caller: original, workers: [{ task: 'Active fleet' }] });
  const parked = broker.spawn({ caller: { requestId: 'wfr_handoff_parked' }, workers: [{ task: 'Parked fleet' }] });
  broker.bindConversation('worker-1', 'handoff-worker-active', active.runId);
  broker.bindConversation('worker-1', 'handoff-worker-parked', parked.runId);
  observeRequestCorrelation({ requestId: 'wfr_handoff_parked', conversationId: original.conversationId,
    sessionId: session.id, messageId: 'parked-proof', tool: 'agents', observedAt: Date.now() });
  await broker.reconcileAgentRequestOwners();
  broker.finishAgent({ conversationId: 'handoff-worker-parked' }, 'Parked report');
  broker.releaseQuiescentRun({ allowPendingReports: true }, parked.runId);
  const late = broker.spawn({ caller: { requestId: 'wfr_handoff_late' }, workers: [{ task: 'Late proof fleet' }] });
  broker.bindConversation('worker-1', 'handoff-worker-late', late.runId);
  expect(broker.beginPrimeTransfer(original.conversationId)).toBe(true);
  expect(broker.freezePrimeTransfer(original.conversationId)).toBe('frozen');
  expect(await rebindSession(session.id, original.conversationId, 'fleet-handoff-b')).toBe(true);
  expect(broker.commitPrimeTransfer(original.conversationId, 'fleet-handoff-b')).toBe(true);
  observeRequestCorrelation({ requestId: 'wfr_handoff_late', conversationId: original.conversationId,
    sessionId: session.id, messageId: 'late-proof', tool: 'agents', observedAt: Date.now() });
  await broker.reconcileAgentRequestOwners();
  const replacement = { conversationId: 'fleet-handoff-b', sessionId: session.id };
  expect(broker.agentFamiliesForCaller(replacement)).toHaveLength(3);
  expect(broker.agentFamiliesForCaller(original)).toHaveLength(0);
  expect(broker.primeConversation(late.runId)).toBe('fleet-handoff-b');
  expect(broker.offerMessagesForCaller(replacement)?.messages.some(message => message.text.includes('Parked report'))).toBe(true);
  const wake = broker.stageMessages({ ...replacement, runId: parked.runId }, [{ to: 'worker-1', text: 'Continue in the replacement chat' }]);
  wake.commit();
  expect(wake.runId).not.toBe(parked.runId);
  expect(broker.statusForCaller({ ...replacement, runId: wake.runId }).state.agents.find(agent => agent.id === 'worker-1')?.state).toBe('waking');
  broker.restoreSwarm(broker.snapshotSwarm());
  await broker.reconcileAgentRequestOwners();
  expect(broker.agentFamiliesForCaller(replacement)).toHaveLength(3);
});

it('recovers a pre-existing rogue worker fleet under its actual prime without promoting the worker', async () => {
  const session = await createSession({ conversationId: 'rogue-prime' });
  const prime = { conversationId: 'rogue-prime', sessionId: session.id };
  const root = broker.spawn({ caller: prime, workers: [{ task: 'Original worker' }] });
  broker.bindConversation('worker-1', 'rogue-worker', root.runId);
  const workerSession = await createSession({ conversationId: 'rogue-worker' });
  const rogue = broker.spawn({ caller: { requestId: 'wfr_rogue_worker' }, workers: [{ task: 'Already accepted before attribution' }] });
  broker.bindConversation('worker-1', 'rogue-descendant', rogue.runId);
  observeRequestCorrelation({ requestId: 'wfr_rogue_worker', conversationId: 'rogue-worker', sessionId: workerSession.id,
    messageId: 'worker-proof', tool: 'agents', observedAt: Date.now() });
  await broker.reconcileAgentRequestOwners();
  expect(broker.primeConversation(rogue.runId)).toBe('rogue-prime');
  expect(broker.agentFamiliesForCaller(prime)).toHaveLength(2);
  expect(broker.statusForCaller({ requestId: 'wfr_rogue_worker' }).self?.role).toBe('worker');
  expect(() => broker.spawn({ caller: { requestId: 'wfr_rogue_worker' }, workers: [{ task: 'Another descendant' }] })).toThrow(/worker/i);
  expect(() => broker.sendMessage({ requestId: 'wfr_rogue_worker', runId: rogue.runId }, 'worker-1', 'Impersonating prime')).toThrow();
  broker.sendMessage({ ...prime, runId: rogue.runId }, 'worker-1', 'Root owns the recovered fleet');
  expect(broker.offerMessagesForConversation('rogue-descendant')?.messages[0]?.text).toBe('Root owns the recovered fleet');
});

it('corrects the in-flight caller role when late proof identifies a provisional prime as a worker', async () => {
  const { dispatch, ok } = await import('../src/main/mcp/kernel.js');
  const { currentCall } = await import('../src/main/mcp/call-context.js');
  await createSession({ conversationId: 'role-root' });
  const root = broker.spawn({ caller: { conversationId: 'role-root' }, workers: [{ task: 'Existing worker' }] });
  broker.bindConversation('worker-1', 'role-worker', root.runId);
  const workerSession = await createSession({ conversationId: 'role-worker' });
  broker.sendMessage({ conversationId: 'role-root' }, 'worker-1', 'Keep your worker assignment');
  let context!: NonNullable<ReturnType<typeof currentCall>>;
  const result = await dispatch('agents', { action: 'spawn' }, null, 'wfr_role_worker', 'core', async () => {
    context = currentCall()!;
    const fleet = broker.spawn({ caller: { requestId: 'wfr_role_worker' }, workers: [{ task: 'Accepted before proof' }] });
    context.agent = 'prime';
    context.caller.runId = fleet.runId;
    observeRequestCorrelation({ requestId: 'wfr_role_worker', conversationId: 'role-worker', sessionId: workerSession.id,
      messageId: 'role-proof', tool: 'agents', observedAt: Date.now() });
    return ok('Fleet accepted');
  });
  expect(context.agent).toBe('worker-1');
  expect(context.caller.runId).toBeUndefined();
  expect(JSON.stringify(result)).toContain('Keep your worker assignment');
});

it('automatically joins a handoff already open before the first fleet was attributable', async () => {
  const conversationId = 'auto-fleet-handoff-a';
  const session = await createSession({ conversationId });
  await openContinuationNow(session.id, conversationId);
  const fleet = broker.spawn({ caller: { requestId: 'wfr_auto_handoff' }, workers: [{ task: 'Late first fleet' }] });
  broker.bindConversation('worker-1', 'auto-handoff-worker', fleet.runId);
  observeRequestCorrelation({ requestId: 'wfr_auto_handoff', conversationId, sessionId: session.id,
    messageId: 'auto-handoff-proof', tool: 'agents', observedAt: Date.now() });
  // The production observation hook does the work; no explicit reconcile call is made.
  await vi.waitFor(() => expect(broker.primeConversation(fleet.runId)).toBe(conversationId));
  expect(broker.freezePrimeTransfer(conversationId)).toBe('frozen');
  expect(await rebindSession(session.id, conversationId, 'auto-fleet-handoff-b')).toBe(true);
  expect(broker.commitPrimeTransfer(conversationId, 'auto-fleet-handoff-b')).toBe(true);
  expect(broker.primeConversation(fleet.runId)).toBe('auto-fleet-handoff-b');
  expect(broker.agentFamiliesForCaller({ requestId: 'wfr_auto_handoff' })).toEqual([]);
});

it('preserves both parked fleets and consumes only messages actually offered to their prime', async () => {
  const conversationId = 'two-parked-fleets';
  const session = await createSession({ conversationId });
  const fleets = ['wfr_parked_first', 'wfr_parked_second'].map((requestId, index) => {
    const fleet = broker.spawn({ caller: { requestId }, workers: [{ task: `Work ${index}` }] });
    broker.bindConversation('worker-1', `two-parked-worker-${index}`, fleet.runId);
    broker.finishAgent({ conversationId: `two-parked-worker-${index}` }, `Report ${index}`);
    broker.releaseQuiescentRun({ allowPendingReports: true }, fleet.runId);
    observeRequestCorrelation({ requestId, conversationId, sessionId: session.id,
      messageId: requestId, tool: 'agents', observedAt: Date.now() });
    return fleet;
  });
  await broker.reconcileAgentRequestOwners();
  broker.restoreSwarm(broker.snapshotSwarm());
  expect(broker.agentFamiliesForCaller({ conversationId })).toHaveLength(2);
  const one = broker.offerMessagesForCaller({ conversationId, runId: fleets[0]!.runId })!;
  expect(one.messages.map(message => message.text)).toEqual([expect.stringContaining('Report 0')]);
  broker.acknowledgeOffersForCaller({ conversationId });
  const remaining = broker.offerMessagesForCaller({ conversationId })!;
  expect(remaining.messages.map(message => message.text)).toEqual([expect.stringContaining('Report 1')]);
  expect(remaining.messages[0]?.runId).toBe(fleets[1]!.runId);
  const wake = broker.stageMessages({ conversationId, runId: fleets[0]!.runId }, [{ to: 'worker-1', text: 'Follow up' }]);
  wake.commit();
  expect(broker.agentFamiliesForCaller({ conversationId })).toHaveLength(2);
  expect(broker.statusForCaller({ conversationId, runId: fleets[1]!.runId }).state.retainedHistory).toBe(true);
});

it('returns no inbox while an exact prime spawn is still unpublished', () => {
  const conversationId = 'unpublished-prime-inbox';
  const stage = broker.stageSpawn({ caller: { conversationId }, workers: [{ task: 'Awaiting acceptance' }] });
  try {
    expect(broker.offerMessagesForCaller({ conversationId })).toBeNull();
    expect(broker.acknowledgeOffersForCaller({ conversationId })).toBeNull();
  } finally { stage.rollback(); }
});

it('keeps late proof inside the handoff when the durable session moved before broker publication', async () => {
  const conversationId = 'fleet-commit-gap-a';
  const session = await createSession({ conversationId });
  const existing = broker.spawn({ caller: { conversationId }, workers: [{ task: 'Existing fleet' }] });
  const late = broker.spawn({ caller: { requestId: 'wfr_fleet_commit_gap' }, workers: [{ task: 'Late fleet' }] });
  broker.bindConversation('worker-1', 'commit-gap-worker-0', existing.runId);
  broker.bindConversation('worker-1', 'commit-gap-worker-1', late.runId);
  await openContinuationNow(session.id, conversationId);
  expect(broker.freezePrimeTransfer(conversationId)).toBe('frozen');
  expect(await rebindSession(session.id, conversationId, 'fleet-commit-gap-b')).toBe(true);
  observeRequestCorrelation({ requestId: 'wfr_fleet_commit_gap', conversationId, sessionId: session.id,
    messageId: 'commit-gap-proof', tool: 'agents', observedAt: Date.now() });
  await broker.reconcileAgentRequestOwners();
  expect(broker.commitPrimeTransfer(conversationId, 'fleet-commit-gap-b')).toBe(true);
  expect(broker.primeConversation(existing.runId)).toBe('fleet-commit-gap-b');
  expect(broker.primeConversation(late.runId)).toBe('fleet-commit-gap-b');
  expect(broker.agentFamiliesForCaller({ conversationId: 'fleet-commit-gap-b' })).toHaveLength(2);
});

it('joins dump-shaped paired tool sources through the real recorder into worker membership and the prime inbox', async () => {
  const script = readFileSync(new URL('../extension/fiber.js', import.meta.url), 'utf8');
  const prime = 'a1111111-1111-4111-8111-111111111111';
  const worker = 'b2222222-2222-4222-8222-222222222222';
  const primeRequest = 'wfr_native_shell_prime', workerRequest = 'wfr_native_shell_worker';
  resetRecorderForTests();
  async function publish(conversationId: string, requestId: string) {
    const user = 'native-user', call = 'native-call', result = 'native-result', final = 'native-final', turn = 'native-turn';
    const page = new JSDOM(`<main data-app-shell-main-surface><div data-thread-find-target="conversation">
      <div data-turn-key="${user}"><div data-content-search-turn-key="${turn}">
      <div data-content-search-unit-key="${turn}:0:user"><div data-user-message-bubble>Test</div></div>
      <span data-chatgpt-agent-turn-start></span>
      <div data-content-search-unit-key="${turn}:2:assistant"><div data-markdown-text-style="assistant-message">Done</div></div>
      </div></div></div></main>`, { url: `https://chatgpt.com/c/${conversationId}`, runScripts: 'outside-only' });
    try {
      const path = '/Chat On Steroids Core/link_fixture/agents';
      const entry = { id: turn, conversationId, turn: { status: 'complete', messageIds: [user, result, final], items: [
        { type: 'user-message', messageId: user, message: 'Test' },
        { type: 'chatgpt-reasoning-group', items: [{ type: 'mcp-tool-call', callId: call, completed: true,
          invocation: { server: 'Chat On Steroids Core', tool: 'agents', arguments: { secret: 'PRIVATE_ARGUMENT' } },
          widgetStateSource: { messageId: result } }] },
        { type: 'assistant-message', messageId: final, content: 'Done', phase: 'final_answer', completed: true }
      ] } };
      const mapping = {
        [call]: { id: call, message: { id: call, author: { role: 'assistant' }, recipient: 'api_tool.call_tool',
          content: { content_type: 'code', text: JSON.stringify({ path, args: { secret: 'PRIVATE_ARGUMENT' } }) }, metadata: { request_id: requestId } } },
        [result]: { id: result, message: { id: result, author: { role: 'tool' }, metadata: {
          invoked_resource: { app_name: 'Chat On Steroids Core', resource_uri: path } } } }
      };
      const top = { memoizedProps: { client: { getQueryCache: () => ({ getAll: () => [
        { queryKey: ['chatgpt-conversation', conversationId], state: { data: { mapping } } }
      ] }) } }, return: null };
      (page.window.document.querySelector('[data-turn-key]') as any).__reactFiber$fixture = { memoizedProps: { entry }, return: top };
      let evidence: any;
      page.window.postMessage = (data: any) => { if (data.source === 'clf-fiber-reply') evidence = data; };
      page.window.eval(script);
      page.window.dispatchEvent(new page.window.MessageEvent('message', { source: page.window as any,
        data: { source: 'clf-fiber-ask', nonce: 'native-source-join' } }));
      expect(evidence.turns[0].calls[0]).toMatchObject({ messageId: call, requestId, tool: 'agents', answered: true });
      expect(JSON.stringify(evidence)).not.toContain('PRIVATE_ARGUMENT');
      await recordRequestEvidence(conversationId, [{ kind: 'tool_evidence', time: Date.now(), calls: evidence.turns[0].calls }]);
      await broker.reconcileAgentRequestOwners();
    } finally { page.window.close(); }
  }
  try {
    const fleet = broker.spawn({ caller: { requestId: primeRequest }, workers: [{ task: 'Read-only diagnostic' }] });
    broker.bindConversation('worker-1', worker, fleet.runId);
    await noteChatOrigin(worker, { kind: 'worker', agentId: 'worker-1', fromSessionId: null, task: 'Read-only diagnostic' });
    expect(broker.statusForCaller({ requestId: workerRequest }).self).toBeNull();
    await publish(worker, workerRequest);
    expect(broker.statusForCaller({ requestId: workerRequest }).self).toMatchObject({ id: 'worker-1', conversationId: worker });
    broker.finishAgent({ requestId: workerRequest }, 'EXACT_WORKER_RETURN');
    const child = await findSessionByConversation(worker, { requireUnique: true });
    expect(child?.origin?.fromSessionId).toBeNull();
    await publish(prime, primeRequest);
    const parent = await findSessionByConversation(prime, { requireUnique: true });
    expect((await getSession(child!.id))?.origin?.fromSessionId).toBe(parent!.id);
    const delivered = await dispatch('agents', { action: 'status' }, null, primeRequest, 'core', async () => {
      expect(broker.statusForCaller(currentCaller()).self?.id).toBe('prime');
      return ok('Exact prime status');
    });
    expect(JSON.stringify(delivered)).toContain('EXACT_WORKER_RETURN');
    expect(broker.offerMessagesForCaller({ requestId: 'wfr_foreign_unknown' })).toBeNull();
  } finally { resetRecorderForTests(); }
});
