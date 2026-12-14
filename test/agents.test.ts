/**
 * The broker: what a run is, who may act in it, and what happens to messages.
 *
 * Identity itself — which conversation is which agent, and what a code may and may not do —
 * lives in swarm.test.ts. This file is about everything downstream of that answer: creating
 * a run atomically, the star topology, at-least-once delivery, terminal states, restart, and
 * the shape of all of it over the actual MCP endpoint.
 */

import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../src/main/agents.js';
import type { ToolContext } from '../src/main/mcp/kernel.js';
import * as chatModels from '../src/main/chat-models.js';

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value, 'utf8'),
    decryptStringAsync: async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false })
  },
  clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openExternal: async () => undefined }
}));

const { defaultConfig, getConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const {
  AgentError,
  archiveWorkerAssignments,
  PRIME_ID,
  acknowledgeOffers,
  acknowledgeOffersForConversation,
  bindConversation,
  closableWorkerConversations,
  clearAgent,
  claimWorkerRevival,
  currentRunId,
  dormantWorkerNotice,
  reactivateDormantRunForConversation,
  recoverSilentCeilingWorker,
  silentCeilingRecoveryAuthority,
  silentCeilingRecoveryTurn,
  failAgent,
  finishAgent,
  finishWorkerConversation,
  identify,
  offerMessages,
  offerMessagesForConversation,
  onSpawnRequest,
  onSwarmEnd,
  onWorkerChatsRetired,
  onWorkerFinished,
  onSwarmPersist,
  onSwarmPersistNow,
  pendingCount,
  pendingWorkerSpawns,
  pauseSwarmForDisable,
  WORKER_SILENCE_MS,
  PAGE_GENERATING_FRESH_MS,
  WORKER_THINKING_MAX_MS,
  notePageGenerating,
  endedWorkerNotice,
  sleepSilentWorkers,
  sleepWorker,
  noteAgentAlive,
  noteAgentContextTokens,
  failWorkerRevival,
  isWorkerConversation,
  WAKE_FAILURES_BEFORE_GIVING_UP,
  TRANSIENT_WAKE_RETRIES,
  TRANSIENT_WAKE_RETRY_MS,
  noteWorkerRevived,
  onReviveRequest,
  pendingWorkerRevivals,
  primeConversationGone,
  primeForOwnedConversation,
  WORKER_CONTEXT_CEILING_TOKENS,
  freeWorkerSlots,
  releaseQuiescentRun,
  repairPrimeConversationAfterRecovery,
  retiredWorkerForConversation,
  restoreRetiredWorkers,
  rollbackWorkerRevivalClaim,
  persistCriticalSwarmNow,
  resetAgentsForTests,
  resetSwarm,
  restoreSwarm,
  sendMessage,
  stageQueuedWorkerRevivals,
  stageFinishAgent,
  stageWorkerConversationFinish,
  stageMessages,
  stagePrimeMessage,
  stageSpawn,
  markStagedWorkerWorktree,
  managedWorkerAllocationIdentity,
  managedWorkerIsolationRequired,
  managedWorkerRecoveryIdentities,
  managedWorktreeCleanupOffers,
  resolveManagedWorktreeCleanupOffer,
  acknowledgeManagedWorktreeCleanupOffer,
  managedWorkerWorktreeRequired,
  snapshotSwarm,
  spawn,
  swarmRunning,
  swarmState,
  swarmStateForCaller,
  statusForCaller,
  waitingForSubAgents,
  REVIEW_MAX_MS,
  REVIEW_TEXT_CHARS,
  isReviewerConversation,
  reviewerFor,
  workerPrimeOwner,
  workerConversationGone,
  workerRevivalClaimed
} = await import('../src/main/agents.js');
const { startMcpServer } = await import('../src/main/mcp/server.js');
const { runningToolCalls } = await import('../src/main/mcp/call-context.js');
const { flushDurable, initDurableStore, readDurable, writeDurableNow, writeDurableSoon } = await import('../src/main/durable.js');
const { createSession, getSession, findSessionByConversation, initSessionStore, readRecentEvents, requestTurnOwnershipCutoff, resetSessionStoreForTests } = await import(
  '../src/main/session/store.js'
);
const { recordChatObservations, resetRecorderForTests } = await import('../src/main/session/recorder.js');
const { resetWorkspaces, setWorkspaceFor, workspaceForChat } = await import('../src/main/workspace.js');
const { DEFAULT_CAPABILITIES } = await import('../src/shared/types.js');
const { makeTempDir, removeTempDir } = await import('./helpers.js');

let dir: string;

async function setEnabled(
  enabled: boolean,
  maxWorkers = 3,
  allowUnattributedCalls = false,
  globalMaxWorkers = 0
): Promise<void> {
  const base = defaultConfig();
  await saveConfig({
    ...base,
    multiAgent: { ...base.multiAgent, enabled, maxWorkers, allowUnattributedCalls, globalMaxWorkers }
  });
}

beforeAll(async () => {
  dir = await makeTempDir('clf-agents-');
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  await setEnabled(true);
});

afterAll(async () => {
  resetAgentsForTests();
  resetSessionStoreForTests();
  await removeTempDir(dir);
});

beforeEach(() => {
  resetAgentsForTests();
  resetRecorderForTests();
  resetWorkspaces();
  // The real app wires the broker's immediate persistence sink during startup. MCP endpoint
  // tests exercise that production contract rather than an intentionally half-wired broker;
  // durability-specific cases below replace this no-op sink with controlled writers.
  onSwarmPersistNow(async () => undefined);
});

const PRIME_CHAT = 'c-prime';
const prime: Caller = { conversationId: PRIME_CHAT };

it('returns an empty exact-caller status without creating a family or exposing another prime', () => {
  const empty = { self: null, runId: null, state: { running: false, retainedHistory: false, agents: [] } };
  expect(statusForCaller(prime)).toMatchObject(empty);
  expect(swarmRunning()).toBe(false);
  startSwarm(1);
  const unrelated = { conversationId: 'c-unrelated-status' };
  expect(statusForCaller(unrelated)).toMatchObject(empty);
  expect(swarmStateForCaller(unrelated).agents).toEqual([]);
  expect(swarmStateForCaller(prime).agents).toHaveLength(2);
  expect(() => statusForCaller({ conversationId: null })).toThrow(/identity|conversation/i);
});

/**
 * A read of `/anything` that actually reached the sandbox and was refused on roots.
 *
 * The wording is platform-shaped and both spellings have to be here. On Windows `/anything`
 * is a virtual path whose first segment names no approved root, so `sandbox.ts` answers
 * `Unknown root "/anything"`. On macOS and Linux the same string is a native absolute path,
 * which takes the containment branch instead and answers that it is not inside an approved
 * folder. Matching only the Windows half asserts the host, not the behaviour — the point of
 * these assertions is that the call ran and failed honestly about roots rather than being
 * stopped at the identity fence.
 */
const REFUSED_ON_ROOTS = /unknown root|not found|not inside an approved folder/i;

interface StartedSwarm {
  prime: Caller;
  spawned: Array<{ id: string; task: string }>;
}

/** Prime + n workers, without opening any browser tabs. */
function startSwarm(count = 2, caller: Caller = prime): StartedSwarm {
  const spawned: Array<{ id: string; task: string }> = [];
  onSpawnRequest((workers) => spawned.push(...workers));
  const result = spawn({
    workers: Array.from({ length: count }, (_, i) => ({ label: `Worker ${i + 1}`, task: `task ${i + 1}` })),
    caller
  });
  expect(result.becamePrime).toBe(true);
  return { prime: caller, spawned };
}

/**
 * A worker started the way the app makes it happen: the extension reports the chat it
 * opened, and that binding is the whole of it. No join, no key, nothing typed by a model.
 */
function startWorker(id: string, conversationId = `c-${id}`): { caller: Caller } {
  expect(bindConversation(id, conversationId)).toBe(true);
  return { caller: { conversationId } };
}

/**
 * Fills a worker's chat past the context ceiling.
 *
 * The one thing that makes a worker's next stop permanent, and the only way a test reaches a
 * genuinely terminal worker now that reporting means sleeping. Measured from the app's own
 * session record in production; here the same broker entry point is called directly.
 */
function fillContext(conversationId: string): void {
  noteAgentContextTokens(conversationId, WORKER_CONTEXT_CEILING_TOKENS);
}

describe('exact worker prime provenance', () => {
  it('keeps the same exact prime through active, sleeping and dormant worker states', () => {
    startSwarm(1);
    const worker = startWorker('worker-1', 'c-worker-provenance');
    expect(workerPrimeOwner('c-worker-provenance')).toMatchObject({
      owned: true, primeConversationId: PRIME_CHAT
    });

    finishAgent(worker.caller, 'done for now');
    expect(swarmState().agents.find(agent => agent.id === 'worker-1')?.state).toBe('sleeping');
    expect(workerPrimeOwner('c-worker-provenance')).toMatchObject({
      owned: true, primeConversationId: PRIME_CHAT
    });

    expect(releaseQuiescentRun()).toBe(true);
    expect(workerPrimeOwner('c-worker-provenance')).toMatchObject({
      owned: true, primeConversationId: PRIME_CHAT
    });
  });

  it('keeps terminal worker ownership after its slot is over and the family parks', () => {
    startSwarm(1);
    const worker = startWorker('worker-1', 'c-worker-terminal-provenance');
    fillContext('c-worker-terminal-provenance');
    expect(finishAgent(worker.caller, 'finished at the ceiling').info.state).toBe('finished');
    expect(workerPrimeOwner('c-worker-terminal-provenance')).toMatchObject({
      owned: true, primeConversationId: PRIME_CHAT
    });
    expect(releaseQuiescentRun()).toBe(true);
    expect(workerPrimeOwner('c-worker-terminal-provenance')).toMatchObject({
      owned: true, primeConversationId: PRIME_CHAT
    });
  });

  it('distinguishes same-named workers in independent prime families by exact conversation', async () => {
    await setEnabled(true, 3);
    const primeB = { conversationId: 'c-prime-provenance-b' };
    const a = spawn({ caller: prime, workers: [{ task: 'A work' }] });
    const b = spawn({ caller: primeB, workers: [{ task: 'B work' }] });
    expect(bindConversation('worker-1', 'c-worker-provenance-a', a.runId)).toBe(true);
    expect(bindConversation('worker-1', 'c-worker-provenance-b', b.runId)).toBe(true);

    expect(workerPrimeOwner('c-worker-provenance-a')).toMatchObject({
      owned: true, primeConversationId: PRIME_CHAT, runId: a.runId
    });
    expect(workerPrimeOwner('c-worker-provenance-b')).toMatchObject({
      owned: true, primeConversationId: primeB.conversationId, runId: b.runId
    });
  });

  it('moves worker authority with the broker prime transfer instead of retaining the source chat', async () => {
    const { beginPrimeTransfer, freezePrimeTransfer, commitPrimeTransfer } = await import('../src/main/agents.js');
    startSwarm(1);
    startWorker('worker-1', 'c-worker-transfer-provenance');
    expect(workerPrimeOwner('c-worker-transfer-provenance').primeConversationId).toBe(PRIME_CHAT);

    expect(beginPrimeTransfer(PRIME_CHAT)).toBe(true);
    expect(freezePrimeTransfer(PRIME_CHAT)).toBe('frozen');
    expect(commitPrimeTransfer(PRIME_CHAT, 'c-prime-resumed-provenance')).toBe(true);
    expect(workerPrimeOwner('c-worker-transfer-provenance')).toMatchObject({
      owned: true, primeConversationId: 'c-prime-resumed-provenance'
    });
  });

  it('fails closed for a published worker whose prime is still provisional and reports no owner for strangers', async () => {
    await setEnabled(true, 3, true);
    try {
      const run = spawn({ caller: { requestId: 'provisional-prime-request' }, workers: [{ task: 'provisional work' }] });
      expect(bindConversation('worker-1', 'c-worker-provisional', run.runId)).toBe(true);
      expect(workerPrimeOwner('c-worker-provisional')).toMatchObject({
        owned: true, primeConversationId: null, runId: run.runId
      });
      expect(workerPrimeOwner('c-never-owned')).toEqual({ owned: false, primeConversationId: null, runId: null });
    } finally {
      await setEnabled(true);
    }
  });
});

describe('worker family Setup-profile provenance', () => {
  it('pins a fresh family to its creating profile across park/restart and refuses another profile', () => {
    const profileA: Caller = { ...prime, setupProfileId: 'profile-a' };
    const profileB: Caller = { ...prime, setupProfileId: 'profile-b' };
    const run = spawn({ caller: profileA, workers: [{ task: 'A-owned work' }] });
    expect(snapshotSwarm()?.activeRuns?.[0]?.setupProfileId).toBe('profile-a');

    expect(() => spawn({ caller: profileB, workers: [{ task: 'must not cross profiles' }] }))
      .toThrow(/CONNECTION_PROFILE_MISMATCH/);
    expect(swarmState(run.runId).agents.filter(agent => agent.role === 'worker')).toHaveLength(1);

    expect(bindConversation('worker-1', 'c-profile-a-worker', run.runId)).toBe(true);
    finishAgent({ conversationId: 'c-profile-a-worker' }, 'A work done');
    expect(releaseQuiescentRun({}, run.runId)).toBe(true);
    const parked = snapshotSwarm()!;
    expect(parked.dormantRuns?.[0]?.setupProfileId).toBe('profile-a');

    resetAgentsForTests();
    restoreSwarm(JSON.parse(JSON.stringify(parked)));
    expect(() => spawn({ caller: profileB, workers: [{ task: 'still must not cross profiles' }] }))
      .toThrow(/CONNECTION_PROFILE_MISMATCH/);
    const resumed = spawn({ caller: profileA, workers: [{ task: 'same connection may extend its family' }] });
    expect(snapshotSwarm()?.activeRuns?.find(owner => owner.runId === resumed.runId)?.setupProfileId).toBe('profile-a');
  });

  it('does not retroactively guess a profile for legacy family history', () => {
    const run = spawn({ caller: prime, workers: [{ task: 'legacy-style work' }] });
    const legacy = JSON.parse(JSON.stringify(snapshotSwarm()));
    delete legacy.setupProfileId;
    delete legacy.activeRuns[0].setupProfileId;
    resetAgentsForTests();
    restoreSwarm(legacy);

    const extended = spawn({ caller: { ...prime, setupProfileId: 'profile-b' }, workers: [{ task: 'later work' }] });
    expect(extended.runId).toBe(run.runId);
    expect(snapshotSwarm()?.activeRuns?.[0]?.setupProfileId).toBeUndefined();
  });
});

describe('worker chats the browser may close', () => {
  it('names the stopped worker chats beyond the ones most recently used, and no working one', async () => {
    vi.useFakeTimers();
    try {
      await setEnabled(true, 3);
      startSwarm(3);
      const first = startWorker('worker-1');
      const second = startWorker('worker-2');
      startWorker('worker-3');
      expect(closableWorkerConversations(1)).toEqual([]);

      // Two stop, in order; the third keeps working and is never on the list.
      finishAgent(first.caller, 'first done');
      vi.setSystemTime(Date.now() + 1_000);
      finishAgent(second.caller, 'second done');
      expect(closableWorkerConversations(2)).toEqual([]);
      expect(closableWorkerConversations(1)).toEqual(['c-worker-1']);
      expect(closableWorkerConversations(0)).toEqual(['c-worker-1', 'c-worker-2']);

      // The first worker is used again: it is the most recent stopped chat now, so the other
      // one is the surplus.
      vi.setSystemTime(Date.now() + 1_000);
      expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(true);
      finishAgent(first.caller, 'first done again');
      expect(closableWorkerConversations(1)).toEqual(['c-worker-2']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('spawning a run', () => {
  it('refuses the feature while it is switched off', async () => {
    await setEnabled(false);
    expect(() => spawn({ workers: [{ task: 'x' }], caller: prime })).toThrow(/not enabled|switched off|disabled/i);
    await setEnabled(true);
  });

  it('binds the calling conversation as prime and creates its workers', () => {
    const { spawned } = startSwarm(2);
    const state = swarmState();
    expect(state.agents.map((agent) => agent.id)).toEqual([PRIME_ID, 'worker-1', 'worker-2']);
    expect(state.agents[0]?.conversationId).toBe(PRIME_CHAT);
    expect(spawned.map((worker) => worker.id)).toEqual(['worker-1', 'worker-2']);
    // Nothing about a run is a credential the state can leak: the prime has none at all,
    // and a worker's code exists only as a hash until it joins.
    expect(JSON.stringify(state)).not.toMatch(/secret|joinKey|codeHash/i);
  });

  it('uses a full UUID as the run incarnation key that fences stale worker commands', () => {
    startSwarm(1);
    expect(currentRunId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it('creates nothing at all when any worker in the request is invalid', () => {
    expect(() =>
      spawn({ workers: [{ task: 'fine' }, { task: '   ' }], caller: prime })
    ).toThrow(/Worker 2 has no task/);
    expect(swarmRunning()).toBe(false);
    expect(pendingWorkerSpawns()).toEqual([]);
  });

  it('rejects an over-long label before creating anything, not only an over-long task', () => {
    expect(() => spawn({ workers: [{ label: 'x'.repeat(200), task: 'fine' }], caller: prime })).toThrow(
      /label is too long/
    );
    expect(swarmRunning()).toBe(false);
  });

  it('refuses a caller whose conversation this app could not prove, and creates nothing', () => {
    expect(() => spawn({ workers: [{ task: 'fine' }], caller: {} })).toThrow(AgentError);
    expect(swarmRunning()).toBe(false);
    expect(pendingWorkerSpawns()).toEqual([]);
  });

  it('enforces the configured live-worker limit', () => {
    startSwarm(3);
    expect(() => spawn({ workers: [{ task: 'one too many' }], caller: prime })).toThrow(/limit|maximum|too many/i);
  });

  it('lets independent primes recruit only into their own worker families', () => {
    startSwarm(1);
    spawn({ workers: [{ task: 'more' }], caller: { conversationId: 'c-stranger' } });
    expect(swarmState().agents).toHaveLength(4);
    expect(swarmStateForCaller(prime).agents).toHaveLength(2);
    spawn({ workers: [{ task: 'more' }], caller: prime });
    expect(swarmState().agents.map((agent) => agent.id)).toContain('worker-2');
  });

  it('creates a fresh worker on spawn even when an identical old worker is sleeping', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'the first task finished');
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('sleeping');

    const fresh = spawn({ workers: [{ label: 'Worker 1', task: 'task 1' }], caller: prime });

    expect(fresh.created.map((agent) => agent.id)).toEqual(['worker-2']);
    expect(fresh.created[0]?.state).toBe('invited');
    expect(swarmRunning()).toBe(true);
    expect(swarmStateForCaller(prime).agents.filter((agent) => agent.role === 'worker').map((agent) => agent.id)).toEqual([
      'worker-1',
      'worker-2'
    ]);
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: true
    });
    expect(pendingWorkerSpawns().map((entry) => entry.id)).toEqual(['worker-2']);
  });

  it('keeps the sleeping worker separately revivable after a fresh same-brief spawn', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'old identical task finished');
    spawn({ workers: [{ label: 'Worker 1', task: 'task 1' }], caller: prime });
    expect(bindConversation('worker-2', 'c-worker-2')).toBe(true);
    finishAgent({ conversationId: 'c-worker-2' }, 'fresh worker done too');
    expect(releaseQuiescentRun()).toBe(true);

    const staged = stageMessages(prime, [{ to: 'worker-1', text: 'come back to the older chat' }]);
    expect(staged.waking).toEqual(['worker-1']);
    staged.commit();
    expect(pendingWorkerRevivals()[0]).toMatchObject({ id: 'worker-1', conversationId: 'c-worker-1' });
  });
});

describe('a worker wake ChatGPT restored as the chat draft (#882)', () => {
  // The extension recognizes leftover wakes by the closing sentence this module writes. Feed it
  // the real text, so the two cannot drift apart.
  const domWithDraft = (text: string) => {
    const dom = new JSDOM('<form><div id="prompt-textarea" contenteditable="true"></div><div data-testid="composer-trailing-actions"><button type="button" data-testid="send-button">Send</button></div></form>',
      { url: 'https://chatgpt.com/c/abc', runScripts: 'outside-only', pretendToBeVisual: true });
    const box = dom.window.document.getElementById('prompt-textarea')!;
    for (const paragraph of text.split(/\n\n/)) { const p = dom.window.document.createElement('p'); p.textContent = paragraph; box.append(p); }
    Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', { value() { return [{ width: 10, height: 10 }]; } });
    dom.window.document.execCommand = (command: string) => {
      const range = dom.window.document.getSelection()?.rangeCount ? dom.window.document.getSelection()!.getRangeAt(0) : null;
      if (command !== 'delete' || !range) return false;
      range.deleteContents(); return true;
    };
    dom.window.eval(readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8'));
    return { dom, box, api: (dom.window as unknown as { CLF_DOM: { clearRevivalResidue(): boolean; composerSubmitReady(): boolean } }).CLF_DOM };
  };

  it('lets the page reclaim an unsent wake, and only that', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first round done');
    stageMessages(prime, [{ to: 'worker-1', text: 'Regenerate PAGE-EVID_MASTER_v0.2.csv; keep raw source_status.' }]).commit();
    const wake = pendingWorkerRevivals()[0]!.text;

    const left = domWithDraft(wake);
    expect(left.api.composerSubmitReady()).toBe(false);
    expect(left.api.clearRevivalResidue()).toBe(true);
    expect(left.box.textContent).toBe('');
    left.dom.window.close();

    // Something a person added after the wake keeps the whole draft.
    const edited = domWithDraft(`${wake} Also check the totals.`);
    expect(edited.api.clearRevivalResidue()).toBe(false);
    expect(edited.box.textContent).toContain('Also check the totals.');
    edited.dom.window.close();

    const own = domWithDraft('My own unsent note');
    expect(own.api.clearRevivalResidue()).toBe(false);
    own.dom.window.close();
  });

  it('reclaims the wake on a computer whose Core carries a name suffix', async () => {
    // With a connector suffix the closing sentence names this computer's Core ("Report with the
    // agents tool of Chat On Steroids Core (Windows): …"); a leftover of that wake has to be
    // reclaimed exactly like the plain one, or every later wake into the chat fails.
    const previous = getConfig();
    await saveConfig({ ...previous, connectorSuffix: 'Windows' });
    try {
      startSwarm(1);
      const worker = startWorker('worker-1');
      finishAgent(worker.caller, 'first round done');
      stageMessages(prime, [{ to: 'worker-1', text: 'Check the R11 inputs read-only and report.' }]).commit();
      const wake = pendingWorkerRevivals()[0]!.text;
      expect(wake).toContain('the agents tool of Chat On Steroids Core (Windows):');

      const left = domWithDraft(wake);
      expect(left.api.clearRevivalResidue()).toBe(true);
      expect(left.box.textContent).toBe('');
      left.dom.window.close();

      const edited = domWithDraft(`${wake} Also check the totals.`);
      expect(edited.api.clearRevivalResidue()).toBe(false);
      edited.dom.window.close();
    } finally { await saveConfig(previous); }
  });
});

describe('account-observed worker admission', () => {
  const choices = [{ id: '5.6', label: 'GPT-5.6 Sol', efforts: ['high', 'pro'] as const, aliases: ['gpt-5-6-thinking', 'gpt-5-6-pro'] }];
  let catalog: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    catalog = vi.spyOn(chatModels, 'getChatModels').mockReturnValue({
      state: 'ready', requestedAt: null, observedAt: 1,
      models: choices.map(choice => ({ ...choice, efforts: [...choice.efforts] }))
    });
  });
  afterEach(() => catalog.mockRestore());

  it('rejects the whole batch before topology or browser work for a guessed alias', () => {
    const opened = vi.fn();
    onSpawnRequest(opened);
    expect(() => spawn({ caller: prime, workers: [
      { task: 'valid first', model: '5.6', reasoning_effort: 'high' },
      { task: 'invalid second', model: 'gpt-5.6', reasoning_effort: 'high' }
    ] })).toThrow(/not observed.*5\.6 \(high, pro\)/);
    expect(swarmState().agents).toEqual([]);
    expect(currentRunId()).toBeNull();
    expect(pendingWorkerSpawns()).toEqual([]);
    expect(opened).not.toHaveBeenCalled();
  });

  it('accepts observed ids and preserves an explicit provider lane alias', () => {
    const result = spawn({ caller: prime, workers: [
      { task: 'canonical', model: ' 5.6 ', reasoning_effort: 'high' },
      { task: 'specific lane', model: 'gpt-5-6-pro', reasoning_effort: null }
    ] });
    expect(result.created.map(worker => [worker.model, worker.reasoningEffort])).toEqual([
      ['5.6', 'high'], ['gpt-5-6-pro', null]
    ]);
  });

  it('rejects unsupported effort for the observed family', () => {
    expect(() => spawn({ caller: prime, workers: [{ task: 'wrong pair', model: '5.6', reasoning_effort: 'ultra' }] }))
      .toThrow(/reasoning_effort "ultra" is not observed for model "5.6"/);
    expect(swarmRunning()).toBe(false);
  });

  it('uses ChatGPT\'s current reasoning, and says so, when the saved default effort is not offered', async () => {
    const base = defaultConfig();
    await saveConfig({ ...base, multiAgent: { ...base.multiAgent, enabled: true, defaultModel: '5.6', defaultReasoning: 'ultra' } });
    try {
      const result = spawn({ caller: prime, workers: [{ task: 'defaults' }] });
      expect(result.created[0]).toMatchObject({ model: '5.6', reasoningEffort: null });
      expect(result.defaultNotes).toEqual([expect.stringMatching(/default worker reasoning "ultra" saved in Settings is not offered for model "5.6"/)]);
    } finally { await setEnabled(true); }
  });

  // #499: a default saved before 2.1.15 read picker lanes stopped matching, and every spawn failed.
  // The same stale value is the picker label's hyphenated form of one unique family —
  // it resolves to that family; explicit requests keep their strict id/alias check.
  it('resolves a stale default display slug to its unique observed family, but keeps explicit requests strict', async () => {
    const base = defaultConfig();
    await saveConfig({ ...base, multiAgent: { ...base.multiAgent, enabled: true, defaultModel: 'gpt-5.6-sol', defaultReasoning: 'high' } });
    try {
      const result = spawn({ caller: prime, workers: [{ task: 'stale default' }, { task: 'second' }] });
      expect(result.created.map(worker => [worker.model, worker.reasoningEffort])).toEqual([['5.6', 'high'], ['5.6', 'high']]);
      expect(result.defaultNotes ?? []).toEqual([]);
      expect(() => spawn({ caller: prime, workers: [{ task: 'explicit', model: 'gpt-5.6-sol' }] })).toThrow(/not observed/);
    } finally { await setEnabled(true); }
  });

  it('uses ChatGPT\'s current model when the saved default is ambiguous, but keeps explicit requests strict', async () => {
    const base = defaultConfig();
    await saveConfig({ ...base, multiAgent: { ...base.multiAgent, enabled: true, defaultModel: '5.5', defaultReasoning: 'high' } });
    vi.mocked(chatModels.getChatModels).mockReturnValue({ state: 'ready', requestedAt: null, observedAt: 1, models: [
      { id: 'gpt-5-5-thinking', label: '5.5', efforts: ['medium', 'high'] },
      { id: 'gpt-5-5-pro', label: '5.5', efforts: ['pro'] }
    ] });
    try {
      const result = spawn({ caller: prime, workers: [{ task: 'ambiguous default' }] });
      expect(result.created.map(worker => [worker.model, worker.reasoningEffort])).toEqual([[null, 'high']]);
      expect(result.defaultNotes).toEqual([expect.stringMatching(/default worker model "5.5" saved in Settings is not offered/)]);
    } finally { await setEnabled(true); }
  });

  it('rejects ambiguous aliases even when one matching family supports the effort', () => {
    vi.mocked(chatModels.getChatModels).mockReturnValue({ state: 'ready', requestedAt: null, observedAt: 1, models: [
      { id: 'a', label: 'A', efforts: ['high'], aliases: ['shared'] },
      { id: 'b', label: 'B', efforts: ['pro'], aliases: ['shared'] }
    ] });
    expect(() => spawn({ caller: prime, workers: [{ task: 'ambiguous', model: 'shared', reasoning_effort: 'high' }] }))
      .toThrow(/ambiguous/);
    expect(swarmRunning()).toBe(false);
  });

  it('uses retained observations during refresh but preserves exact settings when no catalog exists', () => {
    vi.mocked(chatModels.getChatModels).mockReturnValue({ state: 'pending', requestedAt: 2, observedAt: 1,
      models: choices.map(choice => ({ ...choice, efforts: [...choice.efforts] })) });
    expect(() => spawn({ caller: prime, workers: [{ task: 'unknown', model: 'gpt-5.6' }] })).toThrow(/not observed/);
    vi.mocked(chatModels.getChatModels).mockReturnValue({ state: 'unavailable', requestedAt: null, observedAt: null, models: [] });
    const result = spawn({ caller: prime, workers: [{ task: 'native confirmation', model: 'future-model', reasoning_effort: 'high' }] });
    expect(result.created[0]).toMatchObject({ model: 'future-model', reasoningEffort: 'high' });
  });
});

describe('worker models', () => {
  it('stores the requested model on the worker and hands it to the browser request', () => {
    const handed: Array<{ id: string; model: string | null }> = [];
    onSpawnRequest((workers) => handed.push(...workers));
    const result = spawn({
      workers: [
        { label: 'Cheap', task: 'bulk work', model: 'cheap-high-reasoning' },
        { label: 'Default', task: 'other work' }
      ],
      caller: prime
    });
    expect(result.created.map((agent) => [agent.id, agent.model])).toEqual([
      ['worker-1', 'cheap-high-reasoning'],
      ['worker-2', null]
    ]);
    expect(handed).toEqual([
      expect.objectContaining({ id: 'worker-1', model: 'cheap-high-reasoning' }),
      expect.objectContaining({ id: 'worker-2', model: null })
    ]);
    expect(pendingWorkerSpawns()).toEqual([
      expect.objectContaining({ id: 'worker-1', model: 'cheap-high-reasoning' }),
      expect.objectContaining({ id: 'worker-2', model: null })
    ]);
  });

  it('treats a blank model as the account default', () => {
    const result = spawn({ workers: [{ task: 'plain work', model: '   ' }], caller: prime });
    expect(result.created[0]?.model).toBeNull();
  });

  it('rejects a malformed model with zero workers created', () => {
    expect(() =>
      spawn({ workers: [{ task: 'fine' }, { task: 'bad', model: 'not a slug!' }], caller: prime })
    ).toThrow(/model.*slug/i);
    expect(swarmRunning()).toBe(false);
    expect(swarmState().agents).toEqual([]);
  });

  it('folds an exact repeat but treats a different model as new work', () => {
    spawn({ workers: [{ label: 'W', task: 'same task', model: 'model-a' }], caller: prime });
    const repeat = spawn({ workers: [{ label: 'W', task: 'same task', model: 'model-a' }], caller: prime });
    expect(repeat.created.map((agent) => agent.id)).toEqual(['worker-1']);
    const changed = spawn({ workers: [{ label: 'W', task: 'same task', model: 'model-b' }], caller: prime });
    expect(changed.created.map((agent) => agent.id)).toEqual(['worker-2']);
    expect(changed.created[0]?.model).toBe('model-b');
  });

  it('round-trips the model through a snapshot restore and repairs a malformed one', () => {
    spawn({ workers: [{ label: 'W', task: 'task', model: 'model-a' }], caller: prime });
    const saved = snapshotSwarm()!;
    resetAgentsForTests();
    restoreSwarm(saved);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.model).toBe('model-a');

    const tampered = snapshotSwarm()!;
    tampered.activeRuns![0]!.agents.find((entry) => entry.info.id === 'worker-1')!.info.model = 'not a slug!';
    resetAgentsForTests();
    restoreSwarm(tampered);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.model).toBeNull();
  });

  it('stores reasoning_effort without touching the model', () => {
    const result = spawn({
      workers: [{ label: 'High Reasoning', task: 'deep work', reasoning_effort: 'high' }],
      caller: prime
    });
    expect(result.created[0]).toMatchObject({ id: 'worker-1', model: null, reasoningEffort: 'high' });
    expect(pendingWorkerSpawns()).toEqual([
      expect.objectContaining({ id: 'worker-1', model: null, reasoningEffort: 'high' })
    ]);
  });

  it('rejects an unknown reasoning_effort with zero workers created', () => {
    expect(() => spawn({ workers: [{ task: 'work', reasoning_effort: 'banana' }], caller: prime })).toThrow(
      /reasoning_effort must be one of/i
    );
    expect(swarmRunning()).toBe(false);
    expect(swarmState().agents).toEqual([]);
  });

  it('canonicalizes the level spelling but stores the canonical form', () => {
    const result = spawn({ workers: [{ task: 'work', reasoning_effort: ' High ' }], caller: prime });
    expect(result.created[0]?.reasoningEffort).toBe('high');
  });

  it('folds repeats only when model and reasoning both match', () => {
    spawn({ workers: [{ label: 'W', task: 'same', reasoning_effort: 'high' }], caller: prime });
    const repeat = spawn({ workers: [{ label: 'W', task: 'same', reasoning_effort: 'high' }], caller: prime });
    expect(repeat.created.map((agent) => agent.id)).toEqual(['worker-1']);
    const changed = spawn({ workers: [{ label: 'W', task: 'same', reasoning_effort: 'low' }], caller: prime });
    expect(changed.created.map((agent) => agent.id)).toEqual(['worker-2']);
    expect(changed.created[0]?.reasoningEffort).toBe('low');
  });

  it('round-trips reasoning_effort through a snapshot restore and repairs a malformed one', () => {
    spawn({ workers: [{ label: 'W', task: 'task', reasoning_effort: 'high' }], caller: prime });
    const saved = snapshotSwarm()!;
    resetAgentsForTests();
    restoreSwarm(saved);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.reasoningEffort).toBe('high');

    const tampered = snapshotSwarm()!;
    // @ts-expect-error a malformed level smuggled past the type system, as disk can hold
    tampered.activeRuns![0]!.agents.find((entry) => entry.info.id === 'worker-1')!.info.reasoningEffort = 'banana';
    resetAgentsForTests();
    restoreSwarm(tampered);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.reasoningEffort).toBeNull();
  });
});

describe('star topology', () => {
  it('allows worker → prime and prime → worker', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    expect(sendMessage(worker.caller, PRIME_ID, 'found something').to).toBe(PRIME_ID);
    expect(sendMessage(prime, 'worker-1', 'noted, carry on').to).toBe('worker-1');
  });

  it('forbids worker → worker in both directions', () => {
    startSwarm(2);
    const one = startWorker('worker-1');
    const two = startWorker('worker-2');
    expect(() => sendMessage(one.caller, 'worker-2', 'psst')).toThrow(AgentError);
    expect(() => sendMessage(two.caller, 'worker-1', 'psst')).toThrow(AgentError);
    expect(pendingCount('worker-1')).toBe(0);
    expect(pendingCount('worker-2')).toBe(0);
  });

  it('refuses empty text and unknown recipients, and takes a sleeping one', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    expect(() => sendMessage(worker.caller, PRIME_ID, '   ')).toThrow(/empty/i);
    expect(() => sendMessage(prime, 'worker-9', 'hello')).toThrow(/Unknown agent/);

    // Reporting is not ending. The worker sleeps, its slot goes back, and the prime messaging
    // it is how it gets woken — in the chat it already has, not in a new one.
    finishAgent(worker.caller, 'done');
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('sleeping');
    expect(freeWorkerSlots()).toBe(3);
    expect(() => sendMessage(prime, 'worker-1', 'one more thing')).not.toThrow();
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('waking');
    // Waking is holding a slot, not asking for one later: the reservation happens here, so two
    // sends racing for the last slot cannot both win it.
    expect(freeWorkerSlots()).toBe(2);
  });

  it('refuses a worker that ended for good, because its chat has no room left', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    fillContext('c-worker-1');
    expect(finishAgent(worker.caller, 'done').info.state).toBe('finished');
    expect(() => sendMessage(prime, 'worker-1', 'one more thing')).toThrow(/finished/);
  });
});

describe('at-least-once delivery', () => {
  it('re-offers an unacknowledged message and retires it only on the next call', () => {
    startSwarm(1);
    startWorker('worker-1');
    sendMessage(prime, 'worker-1', 'a correction');

    const first = offerMessages('worker-1');
    expect(first).toHaveLength(1);
    expect(first[0]?.offers).toBe(1);

    // The result never came back, so the same message is offered again rather than lost.
    const second = offerMessages('worker-1');
    expect(second).toHaveLength(1);
    expect(second[0]?.offers).toBe(2);

    // The worker's next authenticated call is the evidence the previous result arrived.
    expect(acknowledgeOffers('worker-1')).toHaveLength(1);
    expect(pendingCount('worker-1')).toBe(0);
    expect(offerMessages('worker-1')).toEqual([]);
  });

  it('offers a bounded inbox batch so a deep queue cannot make every tool result enormous', () => {
    startSwarm(1);
    startWorker('worker-1');
    for (let index = 0; index < 20; index++) {
      sendMessage(prime, 'worker-1', `message-${index} ${'x'.repeat(3_980)}`);
    }

    const first = offerMessages('worker-1');
    // The old broker appended every waiting row in one go. Even this 20-message fixture was
    // ~80k characters; the real queue limit permits ~800k before MCP framing/tool output is
    // counted. A result too large to reach ChatGPT is then re-offered unchanged forever.
    expect(first.length).toBeLessThan(20);
    expect(first.reduce((sum, message) => sum + message.text.length, 0)).toBeLessThanOrEqual(32_000);

    const delivered = acknowledgeOffers('worker-1');
    expect(delivered.map((message) => message.id)).toEqual(first.map((message) => message.id));
    const second = offerMessages('worker-1');
    expect(second.length).toBeGreaterThan(0);
    expect(second.some((message) => first.some((prior) => prior.id === message.id))).toBe(false);
  });

  it('refuses queue overflow instead of silently dropping an older message', () => {
    startSwarm(1);
    startWorker('worker-1');
    for (let i = 0; i < 200; i++) sendMessage(prime, 'worker-1', `message ${i}`);
    expect(() => sendMessage(prime, 'worker-1', 'one too many')).toThrow(AgentError);
    expect(pendingCount('worker-1')).toBe(200);
  });

  // A run does not end because its workers did. The prime is the run, and it is still
  // sitting there able to spawn more; only the prime chat going away ends it.
  it('queues each final report for the prime and leaves the run standing', () => {
    const ended: string[] = [];
    onSwarmEnd((reason) => ended.push(reason));
    startSwarm(2);
    const one = startWorker('worker-1');
    const two = startWorker('worker-2');

    const first = finishAgent(one.caller, 'part one done');
    expect(first.report?.to).toBe(PRIME_ID);
    expect(first.report?.text).toContain('part one done');

    finishAgent(two.caller, 'part two done');
    expect(ended).toEqual([]);
    expect(swarmRunning()).toBe(true);
    expect(pendingCount(PRIME_ID)).toBe(2);
  });

  it('releases the global run as soon as the last worker stops while preserving the prime report', () => {
    const ended: string[] = [];
    onSwarmEnd((reason) => ended.push(reason));
    startSwarm(1);
    const worker = startWorker('worker-1');
    // Only a worker whose own chat has no room left is terminal. Anything else sleeps, and a
    // run that still owns a wakeable worker is not a run anybody has finished with.
    fillContext('c-worker-1');
    finishAgent(worker.caller, 'finished safely');

    // The report belongs to the prime history, not to the scarce global execution claim.
    expect(pendingCount(PRIME_ID)).toBe(1);
    expect(releaseQuiescentRun()).toBe(true);
    expect(swarmRunning()).toBe(false);
    // Parking is not destructive teardown and therefore must not fire the end listener that
    // cancels browser work / installs retired-worker leases.
    expect(ended).toEqual([]);

    const dormant = statusForCaller(prime);
    expect(dormant.state.running).toBe(false);
    expect(dormant.state.agents.find((agent) => agent.id === PRIME_ID)?.pending).toBe(1);
    expect(offerMessagesForConversation(PRIME_CHAT)?.messages).toHaveLength(1);
    expect(acknowledgeOffersForConversation(PRIME_CHAT)?.messages).toHaveLength(1);
    expect(statusForCaller(prime).state.agents.find((agent) => agent.id === PRIME_ID)?.pending).toBe(0);
  });

  it('keeps the prime on the project it moved to during the swarm after the run ends', () => {
    setWorkspaceFor(`chat:${PRIME_CHAT}`, { virtual: '/root/project-a', real: 'C:\\root\\project-a' });
    startSwarm(1);
    const worker = startWorker('worker-1');

    // Spawn mirrored project A into `agent:prime`. During the live run the prime is resolved
    // under that agent identity, so an explicit absolute-path call now moves only that key to B.
    setWorkspaceFor(`chat:${PRIME_CHAT}`, { virtual: '/root/project-b', real: 'C:\\root\\project-b' });
    expect(workspaceForChat(PRIME_CHAT)?.virtual).toBe('/root/project-b');

    fillContext('c-worker-1');
    finishAgent(worker.caller, 'done');
    expect(offerMessages(PRIME_ID)).toHaveLength(1);
    expect(acknowledgeOffers(PRIME_ID)).toHaveLength(1);
    expect(releaseQuiescentRun()).toBe(true);

    // After endRun the kernel stops assigning `agent:prime`; the conversation key therefore
    // has to carry forward the newest workspace rather than reviving the pre-swarm project.
    expect(workspaceForChat(PRIME_CHAT)?.virtual).toBe('/root/project-b');
  });

  it('keeps a finished worker as a durable dormant identity rather than retiring its history', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    fillContext('c-worker-1');
    finishAgent(worker.caller, 'finished safely');

    // Normal parking is ownership preservation, not destructive retirement.
    expect(releaseQuiescentRun()).toBe(true);
    expect(swarmRunning()).toBe(false);
    expect(retiredWorkerForConversation('c-worker-1')).toBeNull();
    expect(dormantWorkerNotice('c-worker-1')).toMatch(/WORKER_ENDED.*worker-1/i);
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'finished',
      revivable: false,
      conversationId: 'c-worker-1'
    });
  });

  it('does not release the run while a durability-gated message is still unpublished', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');

    // A production agents::message call stages first, then waits for its immediate durable
    // barrier before commit publishes it to inbox readers. Keep that exact window open.
    const staged = stageMessages(worker.caller, [{ to: PRIME_ID, text: 'one last finding' }]);
    expect(pendingCount(PRIME_ID)).toBe(0);
    expect(offerMessages(PRIME_ID)).toEqual([]);

    // A parallel finish can make the last worker terminal while its staged message is still in
    // that acceptance window. Retire the visible finish report exactly as two later prime calls
    // would, leaving pending=0 even though the unpublished message still exists in the queue.
    fillContext('c-worker-1');
    finishAgent(worker.caller, 'finished');
    expect(offerMessages(PRIME_ID)).toHaveLength(1);
    expect(acknowledgeOffers(PRIME_ID)).toHaveLength(1);
    expect(pendingCount(PRIME_ID)).toBe(0);

    // Ending the run here detaches the staged message object from broker state. Its original
    // tool call can later commit and report success, but no prime inbox exists to receive it.
    expect(releaseQuiescentRun()).toBe(false);
    expect(swarmRunning()).toBe(true);

    staged.commit();
    expect(pendingCount(PRIME_ID)).toBe(1);
    expect(releaseQuiescentRun()).toBe(true);
    expect(offerMessagesForConversation(PRIME_CHAT)?.messages).toHaveLength(1);
    expect(acknowledgeOffersForConversation(PRIME_CHAT)?.messages).toHaveLength(1);
  });
});

describe('an agent that has ended', () => {
  it('treats a repeated finish as the same finish and reports to the prime only once', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    const first = finishAgent(worker.caller, 'the work, described');
    expect(first.repeat).toBe(false);
    const again = finishAgent(worker.caller, 'the work, described slightly differently');
    expect(again.repeat).toBe(true);
    expect(again.report).toBeNull();
    expect(pendingCount(PRIME_ID)).toBe(1);
  });

  it('stops a worker that ended for good sending anything more from its own chat', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    fillContext('c-worker-1');
    finishAgent(worker.caller, 'done');
    expect(() => sendMessage(worker.caller, PRIME_ID, 'actually, one more thing')).toThrow(AgentError);
  });

  it('lets a worker that only fell asleep carry on talking, because it evidently had not stopped', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');

    // A tool call from that chat is first-hand proof the model is still running there, which
    // is worth more than the app's guess a moment ago. It takes its slot back and the prime is
    // told, because it was told the opposite.
    expect(() => sendMessage(worker.caller, PRIME_ID, 'actually, one more thing')).not.toThrow();
    expect(noteAgentAlive('c-worker-1')?.revived).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('active');
    expect(offerMessages(PRIME_ID).some((message) => /awake again/.test(message.text))).toBe(true);
  });

  it('is told so on its own next tool call, instead of quietly working on', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    fillContext('c-worker-1');
    finishAgent(worker.caller, 'done');
    // The chat itself does not stop when the slot does — the turn is ChatGPT's — so the
    // next call from it has to be the sentence that says the work is over.
    const notice = endedWorkerNotice(worker.caller.conversationId);
    expect(notice).toMatch(/WORKER_ENDED/);
    expect(notice).toMatch(/worker-1/);
    expect(endedWorkerNotice('c-stranger')).toBeNull();
  });

  it('refuses to finish the prime, because a run with no prime is a reset', () => {
    startSwarm(1);
    expect(() => finishAgent(prime, 'I am done')).toThrow(/prime agent does not finish/);
  });
});

describe('a worker whose chat never opened', () => {
  it('ends as failed, frees its slot, and reports to the prime', () => {
    startSwarm(1);
    const report = failAgent('worker-1', 'no ChatGPT tab could be opened')?.report;
    expect(report?.to).toBe(PRIME_ID);
    expect(report?.text).toContain('Resolve the reported startup problem before spawning a replacement');
    const info = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(info?.state).toBe('failed');
    expect(info?.result).toContain('no ChatGPT tab');
    expect(pendingCount(PRIME_ID)).toBe(1);
    // The slot is free again: a replacement may be created inside the same limit.
    expect(() => spawn({ workers: [{ task: 'replacement' }], caller: prime })).not.toThrow();
  });

  it('stays failed when its chat was never the reason, so no stray tab can revive the slot', () => {
    startSwarm(1);
    startWorker('worker-1');
    failAgent('worker-1', 'tab never opened');
    // A verdict about the work is final. Only a worker given up on because its *view* went
    // away may be taken back, and this one was not.
    expect(noteAgentAlive('c-worker-1')?.revived).toBe(false);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('failed');
  });

  it('refuses to fail the prime', () => {
    startSwarm(1);
    expect(failAgent(PRIME_ID, 'whatever')).toBeNull();
    expect(swarmRunning()).toBe(true);
  });
});

describe('a worker whose chat closed', () => {
  it.each([false, true])('sleeps after three minutes of real inactivity even with repeated page reports (detached=%s)', detached => {
    startSwarm(1);
    startWorker('worker-1');
    const clock = vi.spyOn(Date, 'now');
    const started = Date.now();
    try {
      clock.mockReturnValue(started);
      noteAgentAlive('c-worker-1', 'call');
      clock.mockReturnValue(started + 179_999);
      if (detached) workerConversationGone('c-worker-1');
      noteAgentAlive('c-worker-1', 'page');
      expect(sleepSilentWorkers()).toEqual([]);
      clock.mockReturnValue(started + 180_000);
      noteAgentAlive('c-worker-1', 'page');
      expect(sleepSilentWorkers()).toHaveLength(1);
      const slept = swarmState().agents.find(agent => agent.id === 'worker-1')!;
      expect(slept).toMatchObject({ state: 'sleeping', lastSeenAt: started });
      clock.mockReturnValue(started + 360_000);
      noteAgentAlive('c-worker-1', 'page');
      noteAgentAlive('c-worker-1', 'turn', started);
      expect(swarmState().agents.find(agent => agent.id === 'worker-1')).toMatchObject({ state: 'sleeping', lastSeenAt: started });
      expect(sleepSilentWorkers()).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it('keeps a worker awake while its own page says the turn is still thinking (#882)', () => {
    startSwarm(1);
    startWorker('worker-1');
    const started = Date.now(), clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(started);
      noteAgentAlive('c-worker-1', 'call');
      // A long think: no call and no new output for half an hour, but the page polls on.
      for (let at = 60_000; at <= 30 * 60_000; at += 60_000) {
        clock.mockReturnValue(started + at);
        notePageGenerating('c-worker-1', true);
        expect(sleepSilentWorkers()).toEqual([]);
      }
      // The page saying so is not work: it never renews the work clock.
      expect(swarmState().agents.find(agent => agent.id === 'worker-1')).toMatchObject({ state: 'active', lastSeenAt: started });
      // The turn ended; silence counts again at once.
      notePageGenerating('c-worker-1', false);
      expect(sleepSilentWorkers()).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it('does not let a page that went quiet or a turn open for hours hold a worker awake', () => {
    startSwarm(2);
    startWorker('worker-1');
    startWorker('worker-2');
    const started = Date.now(), clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(started);
      noteAgentAlive('c-worker-1', 'call');
      noteAgentAlive('c-worker-2', 'call');
      notePageGenerating('c-worker-1', true);
      // worker-1's page stopped polling (tab gone, browser closed): its last word goes stale.
      expect(PAGE_GENERATING_FRESH_MS).toBeLessThan(WORKER_SILENCE_MS);
      clock.mockReturnValue(started + WORKER_SILENCE_MS);
      notePageGenerating('c-worker-2', true);
      expect(sleepSilentWorkers().map(slept => slept.info.id)).toEqual(['worker-1']);
      // worker-2 keeps saying it is generating, but past the cap that alone no longer counts.
      clock.mockReturnValue(started + WORKER_THINKING_MAX_MS - 1);
      notePageGenerating('c-worker-2', true);
      expect(sleepSilentWorkers()).toEqual([]);
      clock.mockReturnValue(started + WORKER_THINKING_MAX_MS);
      notePageGenerating('c-worker-2', true);
      expect(sleepSilentWorkers().map(slept => slept.info.id)).toEqual(['worker-2']);
    } finally { clock.mockRestore(); }
  });

  it('renews the three-minute deadline only for new accepted work, not replayed turn evidence', () => {
    startSwarm(1);
    startWorker('worker-1');
    const started = Date.now(), clock = vi.spyOn(Date, 'now');
    try {
      noteAgentAlive('c-worker-1', 'call');
      clock.mockReturnValue(started + 120_000);
      noteAgentAlive('c-worker-1', 'turn', started + 120_000);
      clock.mockReturnValue(started + 180_000);
      expect(sleepSilentWorkers()).toEqual([]);
      clock.mockReturnValue(started + 299_999);
      noteAgentAlive('c-worker-1', 'turn', started + 120_000);
      expect(sleepSilentWorkers()).toEqual([]);
      clock.mockReturnValue(started + 300_000);
      expect(sleepSilentWorkers()).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it('detaches the exact bound worker rather than ending it: the turn is not the tab', () => {
    startSwarm(1);
    startWorker('worker-1');
    expect(workerConversationGone('c-worker-1')).toBe(true);
    const info = swarmState().agents.find((agent) => agent.id === 'worker-1');
    // Still live, still holding its slot, still owed a result. A ChatGPT turn runs on
    // OpenAI's servers, so a closed tab says nothing about whether the work stopped.
    expect(info?.state).toBe('detached');
    // And the prime is told nothing yet, because there is nothing it could act on.
    expect(pendingCount(PRIME_ID)).toBe(0);
  });

  it('keeps a closed-tab worker detached while its server-side turn keeps calling, until a page returns', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    workerConversationGone('c-worker-1');

    // A connector call can continue after the tab was closed because the model turn is
    // server-side. It proves liveness, but not that a browser document exists again. Keep the
    // detached state/slot and restart its silence clock from this call rather than losing the
    // only path that can eventually release a worker whose page never returns.
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(false);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('detached');
    expect(sleepSilentWorkers(Date.now() + WORKER_SILENCE_MS - 1_000)).toEqual([]);

    // A page observation is the first-hand evidence that the browser view really came back.
    expect(noteAgentAlive('c-worker-1', 'page')?.revived).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('active');
    // It was never out of the run, so its own finish still lands the ordinary way.
    expect(finishAgent(worker.caller, 'done')?.info.state).toBe('sleeping');
  });

  it('sleeps a detached worker on durable completion, and its open tab never wakes it', () => {
    startSwarm(1);
    startWorker('worker-1');
    workerConversationGone('c-worker-1');

    // The stale-run recovery path can observe the durable turn completion after the browser
    // view is already gone. The work stopped; the worker did not end.
    expect(finishWorkerConversation('c-worker-1', 'durably completed')?.info.state).toBe('sleeping');
    const slept = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(slept?.revivable).toBe(true);
    expect(freeWorkerSlots()).toBe(3);

    // Its tab is still open and still reporting the same settled transcript. Waking on that
    // would hand the slot straight back every time the page said hello.
    expect(noteAgentAlive('c-worker-1', 'page')?.revived).toBe(false);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('sleeping');
  });

  it('ends a durably completed worker for good once its chat is full', () => {
    startSwarm(1);
    startWorker('worker-1');
    fillContext('c-worker-1');
    expect(finishWorkerConversation('c-worker-1', 'durably completed')?.info.state).toBe('finished');
    const finished = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(finished?.revivable).toBe(false);
    expect(noteAgentAlive('c-worker-1', 'page')?.revived).toBe(false);
  });

  it('parks a ceiling worker on an unresolved turn without granting a new-task wake', () => {
    startSwarm(1);
    startWorker('worker-1');
    fillContext('c-worker-1');
    const now = Date.now();

    const [parked] = sleepSilentWorkers(
      now + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => 'turn-old'
    );
    expect(parked?.info).toMatchObject({
      state: 'sleeping',
      revivable: false,
      silenceRecoveryTurnId: 'turn-old'
    });
    expect(freeWorkerSlots()).toBe(3);
    expect(silentCeilingRecoveryTurn('c-worker-1')).toBe('turn-old');
    expect(closableWorkerConversations(0)).not.toContain('c-worker-1');
    expect(() => stageMessages(prime, [{ to: 'worker-1', text: 'new task' }])).toThrow(/context-limited|unresolved/i);
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(false);
    expect(recoverSilentCeilingWorker('c-worker-1', 'turn-new')).toBeNull();

    const recovered = recoverSilentCeilingWorker('c-worker-1', 'turn-old');
    expect(recovered).toMatchObject({ agentId: 'worker-1', revived: true });
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'active',
      revivable: false,
      silenceRecoveryTurnId: null
    });
  });

  it('parks rather than terminalizes missing turn identity at the ceiling', () => {
    startSwarm(1);
    startWorker('worker-1');
    fillContext('c-worker-1');

    expect(sleepSilentWorkers(
      Date.now() + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => null
    )).toHaveLength(1);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: false,
      silenceParked: true,
      silenceRecoveryTurnId: null
    });
    expect(closableWorkerConversations(0)).not.toContain('c-worker-1');
  });

  it('clears a dormant ceiling-silence marker as explicit terminal user authority', () => {
    startSwarm(1);
    startWorker('worker-1', 'c-worker-clear-ceiling-park');
    fillContext('c-worker-clear-ceiling-park');
    sleepSilentWorkers(
      Date.now() + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => 'turn-clear-ceiling-park',
      () => 11
    );
    expect(releaseQuiescentRun()).toBe(true);

    resetSwarm();

    expect(retiredWorkerForConversation('c-worker-clear-ceiling-park')).toMatchObject({
      id: 'worker-1',
      conversationId: 'c-worker-clear-ceiling-park'
    });
    expect(silentCeilingRecoveryTurn('c-worker-clear-ceiling-park')).toBeNull();
  });

  it('preserves an ambiguous below-ceiling sleep when delayed accounting later crosses 400k', () => {
    startSwarm(1);
    startWorker('worker-1');
    noteAgentContextTokens('c-worker-1', WORKER_CONTEXT_CEILING_TOKENS - 1);

    const [slept] = sleepSilentWorkers(
      Date.now() + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => 'turn-delayed-meter'
    );
    expect(slept?.info).toMatchObject({
      state: 'sleeping',
      revivable: true,
      silenceRecoveryTurnId: 'turn-delayed-meter'
    });

    noteAgentContextTokens('c-worker-1', WORKER_CONTEXT_CEILING_TOKENS);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: false,
      silenceRecoveryTurnId: 'turn-delayed-meter'
    });
    expect(() => stageMessages(prime, [{ to: 'worker-1', text: 'new task' }])).toThrow(/context-limited|unresolved/i);
  });

  it('preserves exact ceiling-silence recovery authority across parked restore', () => {
    startSwarm(1);
    startWorker('worker-1');
    fillContext('c-worker-1');
    sleepSilentWorkers(
      Date.now() + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => 'turn-old',
      () => 17
    );
    releaseQuiescentRun();
    const saved = snapshotSwarm()!;
    resetAgentsForTests();
    restoreSwarm(saved);

    expect(silentCeilingRecoveryTurn('c-worker-1')).toBe('turn-old');
    expect(silentCeilingRecoveryAuthority('c-worker-1')).toEqual({ turnId: 'turn-old', requestOriginMax: 17 });
    expect(reactivateDormantRunForConversation('c-worker-1')).toBe(false);
    expect(recoverSilentCeilingWorker('c-worker-1', 'turn-old')).toMatchObject({
      agentId: 'worker-1',
      revived: true
    });
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('active');
  });

  it('keeps a ceiling-silenced worker fenced until its staged terminal snapshot commits', async () => {
    startSwarm(1);
    startWorker('worker-1');
    fillContext('c-worker-1');
    sleepSilentWorkers(
      Date.now() + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => 'turn-terminal-stage',
      () => 7
    );
    const staged = stageWorkerConversationFinish('c-worker-1', 'durably done')!;
    const writes: Array<ReturnType<typeof snapshotSwarm>> = [];
    onSwarmPersistNow(async snapshot => { writes.push(structuredClone(snapshot)); });

    expect(await persistCriticalSwarmNow()).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      silenceParked: true,
      silenceRecoveryTurnId: 'turn-terminal-stage'
    });
    const durableWorker = writes.at(-1)?.activeRuns?.[0]?.agents.find((entry) => entry.info.id === 'worker-1')?.info;
    expect(durableWorker).toMatchObject({
      state: 'finished',
      revivable: false,
      silenceParked: false,
      silenceRecoveryTurnId: null,
      silenceRecoveryRequestOriginMax: null
    });

    staged.rollback();
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: false,
      silenceParked: true,
      silenceRecoveryTurnId: 'turn-terminal-stage'
    });
    onSwarmPersistNow(async () => undefined);
  });

  it('treats feature disable as terminal evidence for a ceiling-silenced worker', async () => {
    startSwarm(1);
    startWorker('worker-1');
    fillContext('c-worker-1');
    sleepSilentWorkers(
      Date.now() + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => 'turn-old'
    );
    expect(releaseQuiescentRun()).toBe(true);

    await setEnabled(false);
    expect(pauseSwarmForDisable()).toBe(true);
    const worker = snapshotSwarm()!.dormantRuns?.[0]?.agents.find((entry) => entry.info.id === 'worker-1');
    expect(worker?.info).toMatchObject({
      state: 'finished',
      revivable: false,
      silenceRecoveryTurnId: null
    });
    await setEnabled(true);
  });

  it('sleeps a detached worker only once it has also gone quiet, and reports that to prime', () => {
    startSwarm(1);
    startWorker('worker-1');
    workerConversationGone('c-worker-1');

    // Nothing has been heard from it since the tab went. Its slot goes back, but nothing here
    // is evidence that it is done — the chat is intact and the prime can wake it in place.
    expect(sleepSilentWorkers(Date.now() + WORKER_SILENCE_MS + 1_000).length).toBe(1);
    const slept = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(slept?.state).toBe('sleeping');
    expect(slept?.revivable).toBe(true);
    expect(pendingCount(PRIME_ID)).toBe(1);
    expect(() => spawn({ workers: [{ task: 'replacement after close' }], caller: prime })).not.toThrow();

    // A worker that was quiet for six minutes and then calls again was, evidently, still going.
    const back = noteAgentAlive('c-worker-1');
    expect(back?.revived).toBe(true);
    expect(back?.report?.to).toBe(PRIME_ID);
    expect(back?.report?.text).toMatch(/awake again/);
  });

  it('does nothing for the prime, a stranger, or an already finished worker', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    expect(workerConversationGone(PRIME_CHAT)).toBe(false);
    expect(workerConversationGone('c-stranger')).toBe(false);
    finishAgent(worker.caller, 'done');
    expect(workerConversationGone('c-worker-1')).toBe(false);
  });
});

describe('clearing one agent from the app', () => {
  it('frees a worker slot without touching its siblings, and tells the prime a person did it', () => {
    startSwarm(2);
    startWorker('worker-1');
    startWorker('worker-2');
    const result = clearAgent('worker-1');
    expect(result.cleared).toBe('worker');
    expect(swarmRunning()).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-2')?.state).not.toBe('failed');
    const report = offerMessages(PRIME_ID).map((message) => message.text).join('\n');
    expect(report).toMatch(/user/i);
  });

  it('ends the whole run when the prime is cleared', () => {
    startSwarm(1);
    expect(clearAgent(PRIME_ID).cleared).toBe('run');
    expect(swarmRunning()).toBe(false);
  });

  it('clears only the active prime row and preserves another prime dormant history', () => {
    startSwarm(1);
    const workerA = startWorker('worker-1', 'c-worker-a-row-clear');
    finishAgent(workerA.caller, 'A parked first');
    expect(releaseQuiescentRun()).toBe(true);

    const primeB: Caller = { conversationId: 'c-prime-b-row-clear' };
    spawn({ workers: [{ task: 'B active work' }], caller: primeB });
    startWorker('worker-1', 'c-worker-b-row-clear');
    // Slot names repeat, but sidebar parentage follows exact conversation ownership.
    expect(primeForOwnedConversation('c-worker-a-row-clear')).toBe(PRIME_CHAT);
    expect(primeForOwnedConversation('c-worker-b-row-clear')).toBe(primeB.conversationId);
    expect(primeForOwnedConversation('unrelated')).toBeNull();

    expect(clearAgent(PRIME_ID).cleared).toBe('run');
    expect(swarmRunning()).toBe(false);
    expect(retiredWorkerForConversation('c-worker-b-row-clear')).toMatchObject({
      id: 'worker-1',
      conversationId: 'c-worker-b-row-clear'
    });
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      conversationId: 'c-worker-a-row-clear'
    });
  });

  it('does nothing, and says so, for an agent that has already ended or never existed', () => {
    startSwarm(2);
    const worker = startWorker('worker-1');
    const other = startWorker('worker-2');
    // A sleeping worker is still one the person can throw away — that is what clearing is
    // for. Only a worker that has already ended has nothing left to clear.
    finishAgent(worker.caller, 'done');
    expect(clearAgent('worker-1').cleared).toBe('worker');
    fillContext('c-worker-2');
    finishAgent(other.caller, 'done');
    expect(clearAgent('worker-2').cleared).toBe('none');
    expect(clearAgent('worker-9').cleared).toBe('none');
    resetAgentsForTests();
    expect(clearAgent('worker-1').cleared).toBe('none');
  });
});


/**
 * Workers sleep instead of ending, and the prime wakes them in the chat they already have.
 *
 * The expensive part of a run is the conversation a worker built up, and throwing that away
 * after one task is what fills somebody's ChatGPT with abandoned chats. Everything here is
 * about that one chat surviving — the tab closing, the prime pausing, the app restarting —
 * and about the worker slot, which is the only genuinely scarce thing in the run.
 */
describe('a worker that is sleeping', () => {
  it.each(['browser', 'call'] as const)('replaces old assignment metadata before %s revival and retains the old report', (delivery) => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'task A completed');
    const staged = stageMessages(prime, [{ to: 'worker-1', text: 'inspect task B' }]);
    staged.commit();
    const current = () => statusForCaller(prime).state.agents.find((agent) => agent.id === 'worker-1');
    expect(current()).toMatchObject({ state: 'waking', label: 'Worker 1', task: 'inspect task B', result: null });
    expect(offerMessages(PRIME_ID).some((message) => message.text.includes('task A completed'))).toBe(true);
    const saved = snapshotSwarm();
    resetAgentsForTests();
    restoreSwarm(saved);
    expect(current()).toMatchObject({ state: 'waking', label: 'Worker 1', task: 'inspect task B', result: null });
    if (delivery === 'browser') {
      const revival = pendingWorkerRevivals()[0]!;
      expect(noteWorkerRevived('worker-1', 'c-worker-1', revival.messageIds)).toBe(true);
    }
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(true);
    expect(current()).toMatchObject({ state: 'active', label: 'Worker 1', task: 'inspect task B', result: null });
    finishAgent(worker.caller, 'task B completed');
    expect(current()).toMatchObject({ state: 'sleeping', result: 'task B completed' });
    expect(releaseQuiescentRun()).toBe(true);
    expect(swarmState().retainedWorkers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'worker-1', conversationId: 'c-worker-1', label: 'Worker 1', task: 'inspect task B' })
    ]));
  });

  it('durably renames a sleeping worker only when the prime supplies a new name', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    expect(() => stageMessages(prime, [{ to: 'worker-1', text: 'new task', label: 'Review' }])).toThrow(/sleeping worker/);
    finishAgent(worker.caller, 'done');
    expect(() => stageMessages(prime, [{ to: 'worker-1', text: 'new task', label: ' ' }])).toThrow(/label/);
    stageMessages(prime, [{ to: 'worker-1', text: 'new task', label: ' Review ' }]).commit();
    const saved = snapshotSwarm();
    resetAgentsForTests();
    restoreSwarm(saved);
    expect(statusForCaller(prime).state.agents.find(agent => agent.id === 'worker-1')).toMatchObject({
      state: 'waking', label: 'Review', task: 'new task', result: null
    });
  });

  it('restores prior assignment metadata when a new assignment is rejected before acceptance', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'task A completed');
    const staged = stageMessages(prime, [{ to: 'worker-1', text: 'inspect task B', label: 'Review' }]);
    staged.rollback();
    expect(statusForCaller(prime).state.agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping', label: 'Worker 1', task: 'task 1', result: 'task A completed', pending: 0
    });
  });

  it('clears a completion result when the same assignment proves it is still running', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'premature report');
    expect(noteAgentAlive('c-worker-1', 'page')?.revived).toBe(false);
    expect(statusForCaller(prime).state.agents.find((agent) => agent.id === 'worker-1')?.result).toBe('premature report');
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(true);
    expect(statusForCaller(prime).state.agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'active', label: 'Worker 1', task: 'task 1', result: null
    });
  });

  it('refreshes queued-work assignment metadata and restores it if reservation rolls back', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    sendMessage(prime, 'worker-1', 'queued task B');
    finishAgent(worker.caller, 'task A completed');
    const staged = stageQueuedWorkerRevivals(['worker-1']);
    expect(staged.waking).toEqual(['worker-1']);
    expect(statusForCaller(prime).state.agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'waking', label: 'Worker 1', task: 'queued task B', result: null
    });
    staged.rollback();
    expect(statusForCaller(prime).state.agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping', label: 'Worker 1', task: 'task 1', result: 'task A completed', pending: 1
    });
    stageQueuedWorkerRevivals(['worker-1']).commit();
    failWorkerRevival('worker-1', 'fixture pre-send failure');
    expect(statusForCaller(prime).state.agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping', label: 'Worker 1', task: 'queued task B', result: null, pending: 1
    });
  });

  it('lets a proven call from a parked sleeping worker take the slot back, as inside a live run', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done for now');
    expect(releaseQuiescentRun()).toBe(true);
    expect(swarmRunning()).toBe(false);

    // Identity lookup alone never reactivates, and neither does the prime's own activity.
    expect(dormantWorkerNotice('c-worker-1')).toContain('WORKER_SLEEPING');
    expect(reactivateDormantRunForConversation(PRIME_CHAT)).toBe(false);
    expect(swarmRunning()).toBe(false);

    // The worker's call does: its family holds the slot again and the call revives it, which
    // is exactly what the same call would have done a moment earlier, before the parking.
    expect(reactivateDormantRunForConversation('c-worker-1')).toBe(true);
    expect(swarmRunning()).toBe(true);
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('active');
    expect(dormantWorkerNotice('c-worker-1')).toBeNull();
  });

  it('keeps terminal workers parked while allowing sleeping workers their own independent incarnation', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    fillContext('c-worker-1');
    finishAgent(worker.caller, 'over the ceiling');
    expect(releaseQuiescentRun()).toBe(true);
    expect(reactivateDormantRunForConversation('c-worker-1')).toBe(false);
    expect(swarmRunning()).toBe(false);

    spawn({ workers: [{ task: 'other work' }], caller: { conversationId: 'c-prime-b' } });
    const other = startWorker('worker-1', 'c-worker-b-1');
    finishAgent(other.caller, 'B done');
    expect(releaseQuiescentRun()).toBe(true);
    startSwarm(1, { conversationId: 'c-prime-c' });
    expect(reactivateDormantRunForConversation('c-worker-b-1')).toBe(true);
    expect(dormantWorkerNotice('c-worker-b-1')).toBeNull();
  });

  it('lets MCP win only before the browser claims a waking worker', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first piece done');
    stageMessages(prime, [{ to: 'worker-1', text: 'second piece' }]).commit();

    expect(workerRevivalClaimed('c-worker-1')).toBe(false);
    expect(claimWorkerRevival('worker-1', 'c-worker-1')).toBe(true);
    expect(workerRevivalClaimed('c-worker-1')).toBe(true);
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(false);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'waking',
      revivable: false
    });

    // A failed durable browser claim restores the pre-cut arbitration window. Only then may a
    // proven old-turn MCP call take the worker back to active and receive the queued inbox.
    expect(rollbackWorkerRevivalClaim('worker-1', 'c-worker-1')).toBe(true);
    expect(workerRevivalClaimed('c-worker-1')).toBe(false);
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('active');
    expect(offerMessages('worker-1').map((message) => message.text)).toEqual(['second piece']);
  });

  it('finishes a delivered wake on the turn that starts after the sleep, not only on the first call', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first piece done');
    const sleptAt = swarmState().agents.find((agent) => agent.id === 'worker-1')!.sleptAt!;
    stageMessages(prime, [{ to: 'worker-1', text: 'second piece' }]).commit();
    const revival = pendingWorkerRevivals()[0]!;
    expect(claimWorkerRevival('worker-1', 'c-worker-1')).toBe(true);

    // Claimed but not typed: the browser owns the payload, so nothing may end the wake yet —
    // not a turn the page reports, and not the old turn being replayed either.
    expect(noteAgentAlive('c-worker-1', 'turn', sleptAt + 1)?.revived).toBe(false);
    expect(noteWorkerRevived('worker-1', 'c-worker-1', revival.messageIds)).toBe(true);
    expect(noteAgentAlive('c-worker-1', 'turn', sleptAt)?.revived).toBe(false);
    expect(noteAgentAlive('c-worker-1', 'page')?.revived).toBe(false);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('waking');

    // The typed message started a turn. That is the model running, and the wake is over.
    expect(noteAgentAlive('c-worker-1', 'turn', sleptAt + 1)).toMatchObject({ revived: true, report: null });
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'active',
      sleptAt: null
    });
    expect(pendingWorkerRevivals()).toEqual([]);
  });

  it('lets a turn end a pre-claim wake the way a call does, and refuses the page alone', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first piece done');
    const sleptAt = swarmState().agents.find((agent) => agent.id === 'worker-1')!.sleptAt!;
    stageMessages(prime, [{ to: 'worker-1', text: 'second piece' }]).commit();
    expect(noteAgentAlive('c-worker-1', 'page')?.revived).toBe(false);
    expect(noteAgentAlive('c-worker-1', 'turn', sleptAt + 1)?.revived).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('active');
    // The queued words were never typed, so they ride on the worker's next result as usual.
    expect(offerMessages('worker-1').map((message) => message.text)).toEqual(['second piece']);
  });

  it('lets fresh output revive a silence-based sleep without reviving an explicit finish', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    const at = Date.now();
    expect(sleepSilentWorkers(at + WORKER_SILENCE_MS + 1000)).toHaveLength(1);
    expect(noteAgentAlive('c-worker-1', 'output', at + WORKER_SILENCE_MS + 2000)?.revived).toBe(true);
    finishAgent(worker.caller, 'Audit finished');
    expect(noteAgentAlive('c-worker-1', 'output', Date.now() + 1)?.revived).toBe(false);
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(true);
  });

  it('does not let a stop observed while waking end the wake', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first piece done');
    stageMessages(prime, [{ to: 'worker-1', text: 'second piece' }]).commit();
    const revival = pendingWorkerRevivals()[0]!;
    expect(claimWorkerRevival('worker-1', 'c-worker-1')).toBe(true);
    expect(noteWorkerRevived('worker-1', 'c-worker-1', revival.messageIds)).toBe(true);
    const before = pendingCount(PRIME_ID);

    // The page replaying the settled answer that put the worker to sleep, the sweep proving
    // that same quiet, and the old turn's late finish call: none of them is a fresh stop.
    expect(stageWorkerConversationFinish('c-worker-1', 'first piece done')).toBeNull();
    expect(finishWorkerConversation('c-worker-1', 'first piece done')).toBeNull();
    expect(sleepWorker('worker-1', 'It went quiet.')).toBeNull();
    expect(finishAgent(worker.caller, 'first piece done').repeat).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('waking');
    expect(pendingWorkerRevivals().map((entry) => entry.id)).toEqual(['worker-1']);
    expect(pendingCount(PRIME_ID), 'the prime is not told the same report twice').toBe(before);

    // The wake still ends the ordinary way.
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('active');
  });

  it('never re-offers a browser-delivered revival row and only lets a later call acknowledge it', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first piece done');
    stageMessages(prime, [{ to: 'worker-1', text: 'browser-owned wake text' }]).commit();
    const revival = pendingWorkerRevivals()[0]!;
    expect(claimWorkerRevival('worker-1', 'c-worker-1')).toBe(true);

    // While the browser owns the wake, even a worker MCP result has no inbox delivery authority.
    expect(offerMessages('worker-1')).toEqual([]);
    expect(noteWorkerRevived('worker-1', 'c-worker-1', revival.messageIds)).toBe(true);
    const offeredAt = snapshotSwarm()!.agents.find((entry) => entry.info.id === 'worker-1')!.queue[0]!.offeredAt!;

    // A call that began before (or in the same millisecond as) the browser ACK cannot use its
    // later completion as evidence that it saw the injected user message.
    expect(acknowledgeOffers('worker-1', false, offeredAt)).toEqual([]);
    expect(offerMessages('worker-1')).toEqual([]);
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(true);
    expect(acknowledgeOffers('worker-1', false, offeredAt + 1)).toHaveLength(1);
    expect(pendingCount('worker-1')).toBe(0);
  });

  it('preserves a revival-proven offer across restart instead of duplicating it through MCP', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first piece done');
    stageMessages(prime, [{ to: 'worker-1', text: 'already typed into the worker chat' }]).commit();
    const revival = pendingWorkerRevivals()[0]!;
    expect(claimWorkerRevival('worker-1', 'c-worker-1')).toBe(true);
    expect(noteWorkerRevived('worker-1', 'c-worker-1', revival.messageIds)).toBe(true);
    const saved = snapshotSwarm()!;
    const offeredAt = saved.agents.find((entry) => entry.info.id === 'worker-1')!.queue[0]!.offeredAt!;

    resetAgentsForTests();
    restoreSwarm(saved);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('waking');
    expect(offerMessages('worker-1')).toEqual([]);
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(true);
    expect(acknowledgeOffers('worker-1', false, offeredAt + 1)).toHaveLength(1);
    expect(pendingCount('worker-1')).toBe(0);
  });

  it('does not type a browser-delivered revival row again after disable, re-enable and a later wake', async () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first piece done');
    stageMessages(prime, [{ to: 'worker-1', text: 'already delivered before disable' }]).commit();
    const firstRevival = pendingWorkerRevivals()[0]!;
    expect(claimWorkerRevival('worker-1', 'c-worker-1')).toBe(true);
    expect(noteWorkerRevived('worker-1', 'c-worker-1', firstRevival.messageIds)).toBe(true);

    // Turning the feature off is an authoritative pause, not an acknowledgement from the
    // worker. Keep the delivered row for at-least-once receipt accounting, but park the exact
    // worker conversation without ever making that row eligible for browser injection again.
    await setEnabled(false);
    expect(pauseSwarmForDisable()).toBe(true);
    expect(swarmRunning()).toBe(false);

    await setEnabled(true);
    const staged = stageMessages(prime, [{ to: 'worker-1', text: 'new work after re-enable' }]);
    expect(staged.waking).toEqual(['worker-1']);
    staged.commit();
    const secondRevival = pendingWorkerRevivals()[0]!;
    expect(secondRevival.conversationId).toBe('c-worker-1');
    expect(secondRevival.text).toContain('new work after re-enable');
    expect(secondRevival.text).not.toContain('already delivered before disable');
    expect(secondRevival.messageIds).toHaveLength(1);
  });

  it('keeps a staged finish result and prime report when disable parks the owner before commit', async () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    const staged = stageFinishAgent(worker.caller, 'finish result racing the feature toggle');

    await setEnabled(false);
    expect(pauseSwarmForDisable()).toBe(true);
    expect(swarmRunning()).toBe(false);

    // Ordinary/debounced state must not publish the finish before its acceptance barrier. The
    // disable placeholder is sleeping, but the worker's actual result/report are still staged.
    const ordinary = snapshotSwarm()!;
    const ordinaryWorker = ordinary.dormantRuns?.[0]?.agents.find((entry) => entry.info.id === 'worker-1');
    expect(ordinaryWorker?.info.result).not.toBe('finish result racing the feature toggle');

    const durable: Array<ReturnType<typeof snapshotSwarm>> = [];
    onSwarmPersistNow(async (snapshot) => {
      durable.push(snapshot);
    });
    expect(await persistCriticalSwarmNow()).toBe(true);
    const durableHistory = durable.at(-1)?.dormantRuns?.[0]?.agents ?? [];
    expect(durableHistory.find((entry) => entry.info.id === 'worker-1')?.info).toMatchObject({
      state: 'sleeping',
      result: 'finish result racing the feature toggle',
      revivable: true
    });
    expect(durableHistory.find((entry) => entry.info.id === PRIME_ID)?.queue).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('finish result racing the feature toggle') })])
    );

    staged.commit();
    await setEnabled(true);
    const liveHistory = swarmStateForCaller(prime).agents;
    expect(liveHistory.find((entry) => entry.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      result: 'finish result racing the feature toggle',
      revivable: true
    });
    expect(liveHistory.find((entry) => entry.id === PRIME_ID)?.pending).toBe(1);
  });

  it('keeps an in-flight staged message unpublished normally but durable through a disable acceptance barrier', async () => {
    startSwarm(1);
    startWorker('worker-1');
    const staged = stageMessages(prime, [{ to: 'worker-1', text: 'message accepted while disable races' }]);

    await setEnabled(false);
    expect(pauseSwarmForDisable()).toBe(true);
    expect(snapshotSwarm()!.dormantRuns?.[0]?.agents.find((entry) => entry.info.id === 'worker-1')?.queue).toEqual([]);

    const durable: Array<ReturnType<typeof snapshotSwarm>> = [];
    onSwarmPersistNow(async (snapshot) => {
      durable.push(snapshot);
    });
    expect(await persistCriticalSwarmNow()).toBe(true);
    expect(durable.at(-1)?.dormantRuns?.[0]?.agents.find((entry) => entry.info.id === 'worker-1')?.queue).toEqual([
      expect.objectContaining({ text: 'message accepted while disable races' })
    ]);

    staged.commit();
    await setEnabled(true);
    expect(swarmStateForCaller(prime).agents.find((entry) => entry.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      pending: 1,
      conversationId: 'c-worker-1'
    });
  });

  it('retires already-offered inbox rows transactionally when the browser observes the worker final', async () => {
    const persisted: Array<ReturnType<typeof snapshotSwarm>> = [];
    onSwarmPersistNow(async (snapshot) => {
      persisted.push(snapshot);
    });
    startSwarm(1);
    startWorker('worker-1');
    sendMessage(prime, 'worker-1', 'also inspect the parser edge case');
    const offered = offerMessages('worker-1');
    expect(offered).toHaveLength(1);
    expect(pendingCount('worker-1')).toBe(1);

    const staged = stageWorkerConversationFinish('c-worker-1', 'final browser answer');
    expect(staged?.repeat).toBe(false);
    expect(await persistCriticalSwarmNow()).toBe(true);
    const projected = persisted.at(-1)!;
    // The one disk generation that says the worker slept also says the already-delivered row
    // is gone and the prime report exists. Live readers stay pre-finish until commit.
    expect(projected.agents.find((entry) => entry.info.id === 'worker-1')?.queue).toEqual([]);
    expect(projected.agents.find((entry) => entry.info.id === PRIME_ID)?.queue.at(-1)?.text).toContain('final browser answer');
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')).toMatchObject({ state: 'active', pending: 1 });

    // A rejected acceptance write must restore the exact offer; it is still retryable work.
    staged!.rollback();
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')).toMatchObject({ state: 'active', pending: 1 });

    const retry = stageWorkerConversationFinish('c-worker-1', 'final browser answer');
    expect(await persistCriticalSwarmNow()).toBe(true);
    retry!.commit();
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')).toMatchObject({ state: 'sleeping', pending: 0 });

    stageMessages(prime, [{ to: 'worker-1', text: 'now inspect only the lexer' }]).commit();
    const revival = pendingWorkerRevivals()[0]!;
    expect(revival.text).toContain('now inspect only the lexer');
    expect(revival.text).not.toContain('parser edge case');
  });

  it('frees its slot without leaving the run, and is woken by being messaged', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first piece done');

    const asleep = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(asleep?.state).toBe('sleeping');
    expect(asleep?.revivable).toBe(true);
    // Still bound to its own chat: that binding is the worker, and waking it is reopening it.
    expect(asleep?.conversationId).toBe('c-worker-1');

    const staged = stageMessages(prime, [{ to: 'worker-1', text: 'now do the second half' }]);
    expect(staged.waking).toEqual(['worker-1']);
    staged.commit();

    // The browser is asked for exactly one thing: this chat, with the prime's own words in it.
    const owed = pendingWorkerRevivals();
    expect(owed).toHaveLength(1);
    expect(owed[0]?.conversationId).toBe('c-worker-1');
    expect(owed[0]?.text).toContain('now do the second half');
    expect(owed[0]?.messageIds).toHaveLength(1);
  });

  it('keeps same-named workers isolated across prime histories and revives the original exact chat later', async () => {
    await setEnabled(true, 1);
    startSwarm(1);
    const first = startWorker('worker-1', 'c-worker-a-1');
    finishAgent(first.caller, 'prime A first piece done');
    expect(releaseQuiescentRun()).toBe(true);
    expect(swarmRunning()).toBe(false);

    const primeB: Caller = { conversationId: 'c-prime-b' };
    spawn({ workers: [{ task: 'prime B work' }], caller: primeB });
    const second = startWorker('worker-1', 'c-worker-b-1');
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.conversationId).toBe('c-worker-b-1');

    // A can inspect its history while B owns execution, but cannot wake into B's capacity or
    // enqueue work that would be stranded behind somebody else's active incarnation.
    const parallelWake = stageMessages(prime, [{ to: 'worker-1', text: 'A can wake alongside B' }]);
    parallelWake.rollback();
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      pending: 0,
      conversationId: 'c-worker-a-1'
    });

    finishAgent(second.caller, 'prime B done');
    expect(releaseQuiescentRun()).toBe(true);

    // Both histories keep their own worker-1 without collision after the active claim is gone.
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')?.conversationId).toBe('c-worker-a-1');
    expect(swarmStateForCaller(primeB).agents.find((agent) => agent.id === 'worker-1')?.conversationId).toBe('c-worker-b-1');

    // Explicit owner work reclaims A's history and reserves the one configured slot for A's
    // exact old chat, never B's same-named worker conversation.
    const staged = stageMessages(prime, [{ to: 'worker-1', text: 'resume A in the original chat' }]);
    expect(staged.waking).toEqual(['worker-1']);
    staged.commit();
    expect(freeWorkerSlots()).toBe(0);
    expect(pendingWorkerRevivals()).toHaveLength(1);
    expect(pendingWorkerRevivals()[0]).toMatchObject({ id: 'worker-1', conversationId: 'c-worker-a-1' });
    expect(pendingWorkerRevivals()[0]?.text).toContain('resume A in the original chat');
    expect(swarmStateForCaller(primeB).agents.find((agent) => agent.id === 'worker-1')?.conversationId).toBe('c-worker-b-1');

    await setEnabled(true);
  });

  it('restores multiple parked prime histories from one durable snapshot without merging same-named workers', async () => {
    await setEnabled(true, 1);
    const primeB: Caller = { conversationId: 'c-prime-b' };

    startSwarm(1);
    const workerA = startWorker('worker-1', 'c-worker-a-restore');
    finishAgent(workerA.caller, 'A parked');
    expect(releaseQuiescentRun()).toBe(true);

    spawn({ workers: [{ label: 'B worker', task: 'B history' }], caller: primeB });
    const workerB = startWorker('worker-1', 'c-worker-b-restore');
    finishAgent(workerB.caller, 'B parked');
    expect(releaseQuiescentRun()).toBe(true);

    const saved = snapshotSwarm()!;
    expect(saved.version).toBe(8);
    expect(saved.runId).toBeNull();
    expect(saved.dormantRuns).toHaveLength(2);

    resetAgentsForTests();
    restoreSwarm(saved);

    expect(swarmRunning()).toBe(false);
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      conversationId: 'c-worker-a-restore'
    });
    expect(swarmStateForCaller(primeB).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      conversationId: 'c-worker-b-restore'
    });

    await setEnabled(true);
  });

  it('explicit Clear swarm destroys parked histories and leaves their worker conversations fenced', () => {
    startSwarm(1);
    const worker = startWorker('worker-1', 'c-worker-clear-dormant');
    finishAgent(worker.caller, 'park before explicit clear');
    expect(releaseQuiescentRun()).toBe(true);
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')).toBeTruthy();
    expect(swarmState()).toMatchObject({ running: false, retainedHistory: true, agents: [] });

    resetSwarm();

    expect(swarmState()).toMatchObject({ running: false, retainedHistory: false, agents: [] });
    expect(swarmStateForCaller(prime)).toMatchObject({ running: false, retainedHistory: false, agents: [] });
    expect(retiredWorkerForConversation('c-worker-clear-dormant')).toMatchObject({
      id: 'worker-1',
      conversationId: 'c-worker-clear-dormant'
    });
  });

  it('counts only working workers against the limit, so a third runs and the first is woken after', () => {
    startSwarm(3);
    const one = startWorker('worker-1');
    const two = startWorker('worker-2');
    const three = startWorker('worker-3');
    expect(freeWorkerSlots()).toBe(0);

    finishAgent(one.caller, 'done');
    expect(freeWorkerSlots()).toBe(1);
    finishAgent(two.caller, 'done');
    finishAgent(three.caller, 'done');
    expect(freeWorkerSlots()).toBe(3);

    // The first one is still there to be woken after the other two have been and gone.
    const staged = stageMessages(prime, [{ to: 'worker-1', text: 'back to you' }]);
    expect(staged.waking).toEqual(['worker-1']);
    staged.commit();
    expect(freeWorkerSlots()).toBe(2);
  });

  it('refuses to wake one when no slot is free, and queues nothing', () => {
    startSwarm(3);
    const one = startWorker('worker-1');
    const two = startWorker('worker-2');
    startWorker('worker-3');
    finishAgent(one.caller, 'done');
    finishAgent(two.caller, 'done');

    // Two sleeping workers, one free slot. The first send takes it; the second is refused
    // outright rather than half-waking anybody.
    stageMessages(prime, [{ to: 'worker-1', text: 'wake up' }]).commit();
    expect(freeWorkerSlots()).toBe(1);
    stageMessages(prime, [{ to: 'worker-2', text: 'you too' }]).commit();
    expect(freeWorkerSlots()).toBe(0);

    const three = startWorker('worker-3');
    finishAgent(three.caller, 'done');
    stageMessages(prime, [{ to: 'worker-3', text: 'and you' }]).commit();
    expect(freeWorkerSlots()).toBe(0);
  });

  it('refuses a second message to a worker whose revival is still in flight', () => {
    startSwarm(2);
    const one = startWorker('worker-1');
    finishAgent(one.caller, 'done');
    stageMessages(prime, [{ to: 'worker-1', text: 'first' }]).commit();
    // Otherwise the second call's durable message could be stranded with no revival to carry
    // it, if the first one later rolled back.
    expect(() => stageMessages(prime, [{ to: 'worker-1', text: 'second' }])).toThrow(/REVIVE_IN_PROGRESS/);
  });

  it('gives the slot back and keeps the message queued when the browser cannot wake it', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');
    stageMessages(prime, [{ to: 'worker-1', text: 'more work' }]).commit();
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('waking');

    const report = failWorkerRevival('worker-1', 'the browser could not open its chat');
    const back = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(back?.state).toBe('sleeping');
    expect(back?.revivable).toBe(true);
    expect(freeWorkerSlots()).toBe(3);
    // Nothing was typed, so nothing was delivered: the message is still queued and unoffered.
    expect(pendingCount('worker-1')).toBe(1);
    expect(report?.to).toBe(PRIME_ID);
    expect(report?.text).toContain('could not be woken');

    // And it can simply be tried again.
    const again = stageMessages(prime, [{ to: 'worker-1', text: 'still there?' }]);
    expect(again.waking).toEqual(['worker-1']);
    again.commit();
  });

  it('treats the browser typing the message as an offer, retired by the worker itself', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');
    stageMessages(prime, [{ to: 'worker-1', text: 'the next piece' }]).commit();
    const owed = pendingWorkerRevivals()[0];

    // Another chat is not this worker's revival, whatever the extension reports.
    expect(noteWorkerRevived('worker-1', 'c-somebody-else', owed?.messageIds ?? [])).toBe(false);
    expect(noteWorkerRevived('worker-1', 'c-worker-1', owed?.messageIds ?? [])).toBe(true);
    let awake = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(awake?.state).toBe('waking');
    expect(awake?.result).toBeNull();
    // Offered, not acknowledged: the worker's own next call is what retires it.
    expect(pendingCount('worker-1')).toBe(1);
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(true);
    awake = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(awake?.state).toBe('active');
    expect(acknowledgeOffers('worker-1')).toHaveLength(1);
    expect(pendingCount('worker-1')).toBe(0);
  });

  it('survives its tab closing, and is still there to be woken', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');

    // Closing the tab of a chat nobody is using is not an ending.
    expect(workerConversationGone('c-worker-1')).toBe(false);
    const after = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(after?.state).toBe('sleeping');
    expect(after?.conversationId).toBe('c-worker-1');
    expect(stageMessages(prime, [{ to: 'worker-1', text: 'reopen and carry on' }]).waking).toEqual(['worker-1']);
  });

  it('does not let a tab close steal a waking transaction before its exact send acknowledgement', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');
    const staged = stageMessages(prime, [{ to: 'worker-1', text: 'reopen and carry on' }]);
    staged.commit();
    expect(staged.waking).toEqual(['worker-1']);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('waking');

    // Reload/close can race the command ACK. The leased wake transaction owns the state until
    // that ACK or its timeout settles; rewriting it to detached makes a truthful sent ACK fail.
    expect(workerConversationGone('c-worker-1')).toBe(false);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('waking');
    expect(noteWorkerRevived('worker-1', 'c-worker-1', staged.messages.map((message) => message.id))).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('waking');
    expect(noteAgentAlive('c-worker-1', 'call')?.revived).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('active');
  });

  it('does not strand work queued while a closed-tab worker was still considered active', async () => {
    startSwarm(1);
    startWorker('worker-1');
    expect(workerConversationGone('c-worker-1')).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('detached');

    // The prime cannot safely inject a second user turn while the server-side turn may still
    // be running, so this is initially an inbox message rather than an immediate revival.
    const queued = stageMessages(prime, [{ to: 'worker-1', text: 'when you are done, inspect the parser too' }]);
    expect(queued.waking).toEqual([]);
    queued.commit();
    expect(pendingCount('worker-1')).toBe(1);

    // Once silence proves the detached turn has stopped, that already-accepted work must be
    // what wakes the worker. Leaving it merely sleeping strands the instruction until the
    // prime happens to send a second message, even though the first call already said queued.
    sleepSilentWorkers(Date.now() + WORKER_SILENCE_MS + 1_000);
    const deferred = stageQueuedWorkerRevivals(['worker-1']);
    expect(deferred.waking).toEqual(['worker-1']);
    expect(await persistCriticalSwarmNow()).toBe(true);
    deferred.commit();
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('waking');
    expect(pendingWorkerRevivals()[0]?.text).toContain('inspect the parser too');
  });

  it('outlives the prime chat closing, because the user comes back and carries on', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');
    acknowledgeOffers(PRIME_ID);

    // The case this whole feature is for: the prime stops, the user reads the result, and the
    // prime is asked for more an hour later. Ending the run here threw the workers away with it.
    expect(primeConversationGone(PRIME_CHAT)).toBe(false);
    expect(swarmRunning()).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('sleeping');

    expect(noteAgentAlive(PRIME_CHAT)?.revived).toBe(true);
    expect(identify({ conversationId: PRIME_CHAT }).id).toBe(PRIME_ID);
    expect(stageMessages(prime, [{ to: 'worker-1', text: 'one more thing' }]).waking).toEqual(['worker-1']);
  });

  it('keeps a terminal worker report until the closed prime returns and acknowledges it', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    fillContext('c-worker-1');
    finishAgent(worker.caller, 'done');
    expect(swarmState().agents.find((agent) => agent.role === 'prime')?.pending).toBe(1);

    // No reusable worker remains, but the result that made it terminal is still owed to the
    // prime. Closing its tab must not destroy that report.
    expect(primeConversationGone(PRIME_CHAT)).toBe(false);
    expect(swarmRunning()).toBe(true);
    expect(swarmState().agents.find((agent) => agent.role === 'prime')?.state).toBe('detached');

    expect(noteAgentAlive(PRIME_CHAT)?.revived).toBe(true);
    expect(offerMessages(PRIME_ID).at(-1)?.text).toContain('[worker-1 finished] done');
    expect(acknowledgeOffers(PRIME_ID)).toHaveLength(1);
    expect(releaseQuiescentRun()).toBe(true);
    expect(swarmRunning()).toBe(false);
  });

  it('keeps a worker revivable when it stops one token below the 400k ceiling', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    noteAgentContextTokens('c-worker-1', WORKER_CONTEXT_CEILING_TOKENS - 1);

    const done = finishAgent(worker.caller, 'still reusable');
    expect(done.info).toMatchObject({
      state: 'sleeping',
      revivable: true,
      contextTokens: WORKER_CONTEXT_CEILING_TOKENS - 1
    });
    expect(() => sendMessage(prime, 'worker-1', 'wake below the ceiling')).not.toThrow();
  });

  it('keeps working after it crosses the context ceiling, and only then ends for good', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');

    // Crossing is not an interruption. The worker is mid-task and stays exactly where it is;
    // what changes is that this task is now its last one.
    fillContext('c-worker-1');
    const during = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(during?.state).toBe('active');
    expect(during?.revivable).toBe(false);
    // The ceiling revokes the *next wake*, not live messaging. Prime redirects sent while this
    // exact worker is still active must remain deliverable through its normal inbox.
    expect(() => sendMessage(prime, 'worker-1', 'include the last parser edge case')).not.toThrow();
    expect(offerMessages('worker-1').at(-1)?.text).toBe('include the last parser edge case');
    expect(() => sendMessage(worker.caller, PRIME_ID, 'still going')).not.toThrow();

    const done = finishAgent(worker.caller, 'the last thing it will ever do');
    expect(done.info.state).toBe('finished');
    expect(done.info.revivable).toBe(false);
    expect(() => sendMessage(prime, 'worker-1', 'once more')).toThrow(/finished/);
  });

  it('promotes a sleeping worker to finished the moment its chat crosses the ceiling', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('sleeping');

    // A late measurement of the same chat — the session store finishing its accounting after
    // the worker stopped — is what makes that stop permanent.
    fillContext('c-worker-1');
    const after = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(after?.state).toBe('finished');
    expect(after?.revivable).toBe(false);
  });

  it('upgrades a staged sleeping finish if the 400k crossing lands before its durable barrier', async () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    const staged = stageFinishAgent(worker.caller, 'last piece done');
    expect(staged.info.state).toBe('sleeping');

    // Session accounting can finish while the broker fsync for the final observation is still
    // pending. The one durable snapshot must not combine the new >=400k authority fact with the
    // stale pre-crossing "sleeping/revivable" finish projection.
    fillContext('c-worker-1');
    let written: ReturnType<typeof snapshotSwarm> | undefined;
    onSwarmPersistNow(async (snapshot) => {
      written = snapshot;
    });
    expect(await persistCriticalSwarmNow()).toBe(true);

    expect(staged.info.state).toBe('finished');
    expect(staged.info.revivable).toBe(false);
    expect(staged.report?.text).toMatch(/finished for good|cannot be woken/i);
    const saved = written?.agents.find((entry) => entry.info.id === 'worker-1')?.info;
    expect(saved?.contextTokens).toBeGreaterThanOrEqual(WORKER_CONTEXT_CEILING_TOKENS);
    expect(saved?.state).toBe('finished');
    expect(saved?.revivable).toBe(false);

    staged.commit();
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('finished');
  });

  it('never rolls a waking worker back to revivable sleep after it crosses 400k', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first piece done');
    const staged = stageMessages(prime, [{ to: 'worker-1', text: 'one more task' }]);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('waking');

    fillContext('c-worker-1');
    staged.rollback();

    const after = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(after?.state).toBe('finished');
    expect(after?.revivable).toBe(false);
  });

  /**
   * On 2026-09-03 worker-7's conversation answered every load with "This content is
   * unavailable". Four wakes each waited out their deadline and each told the prime to try once
   * more — thirty minutes before it spawned the replacement it could have spawned after the
   * first repeat. The second failed wake with nothing heard from the chat in between is the
   * verdict on the chat.
   */
  it('ends a worker whose chat fails two wakes in a row, and lets that chat bring it back', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');
    expect(WAKE_FAILURES_BEFORE_GIVING_UP).toBe(2);

    stageMessages(prime, [{ to: 'worker-1', text: 'more work' }]).commit();
    failWorkerRevival('worker-1', 'the chat this app opened did not report back in time');
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('sleeping');

    stageMessages(prime, [{ to: 'worker-1', text: 'still there?' }]).commit();
    const report = failWorkerRevival('worker-1', 'the chat this app opened did not report back in time');
    const gone = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(gone?.state).toBe('failed');
    expect(freeWorkerSlots()).toBe(3);
    expect(report?.to).toBe(PRIME_ID);
    expect(report?.text).toMatch(/2 revivals in a row/);
    expect(report?.text).toMatch(/spawn a replacement/);
    expect(report?.text).not.toMatch(/try agents action=message/i);
    // Its inbox is kept: a revivable failure is a verdict on reachability, not on the work.
    expect(pendingCount('worker-1')).toBe(2);
    expect(() => stageMessages(prime, [{ to: 'worker-1', text: 'third try' }])).toThrow();

    // The chat calling in again is first-hand proof it can be reached after all.
    const back = noteAgentAlive('c-worker-1', 'call');
    expect(back?.revived).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('active');
  });

  /**
   * #1086, 2026-10-14 (Windows, 2.1.36): a prime woke three sleeping workers in one batch. One page
   * never showed a message box again after choosing the model, another refused its own send as
   * "draft-changed"; both had loaded the chat and sent nothing, yet each spent one of the two
   * strikes a dead chat gets. A page that redeemed the wake and failed before Send is woken again
   * by the app itself, twice, without troubling the prime; only then does it count as a strike.
   */
  it('wakes a worker again by itself after a page that was merely not ready, and only then counts a strike', () => {
    vi.useFakeTimers();
    try {
      startSwarm(1);
      const worker = startWorker('worker-1');
      finishAgent(worker.caller, 'done');
      const revivals: string[][] = [];
      onReviveRequest(owed => { revivals.push(owed.map(entry => entry.id)); });
      stageMessages(prime, [{ to: 'worker-1', text: 'more work' }]).commit();
      expect(TRANSIENT_WAKE_RETRIES).toBe(2);
      const before = pendingCount(PRIME_ID);
      for (let attempt = 1; attempt <= TRANSIENT_WAKE_RETRIES; attempt++) {
        expect(failWorkerRevival('worker-1', 'ChatGPT never re-exposed a usable composer after model selection', undefined, { transient: true })).toBeNull();
        // Still waking: its slot stays reserved and the prime hears nothing.
        expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('waking');
        expect(pendingCount(PRIME_ID)).toBe(before);
        const asked = revivals.length;
        vi.advanceTimersByTime(TRANSIENT_WAKE_RETRY_MS);
        expect(revivals.length).toBe(asked + 1);
        expect(revivals.at(-1)).toEqual(['worker-1']);
      }
      // A third transient failure is a strike like any other: back to sleep, the prime is told.
      const report = failWorkerRevival('worker-1', 'ChatGPT did not accept the bootstrap send (draft-changed)', undefined, { transient: true });
      expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('sleeping');
      expect(report?.text).toMatch(/could not be woken/);
      // A failure that is not transient (the chat never loaded) still counts at once: second strike.
      stageMessages(prime, [{ to: 'worker-1', text: 'still there?' }]).commit();
      expect(failWorkerRevival('worker-1', 'its page never showed a usable message box')?.text).toMatch(/2 revivals in a row/);
    } finally { vi.useRealTimers(); }
  });

  it('does not wake a worker again once its wake was withdrawn while it waited', () => {
    vi.useFakeTimers();
    try {
      startSwarm(1);
      const worker = startWorker('worker-1');
      finishAgent(worker.caller, 'done');
      const revivals: string[][] = [];
      onReviveRequest(owed => { revivals.push(owed.map(entry => entry.id)); });
      stageMessages(prime, [{ to: 'worker-1', text: 'more work' }]).commit();
      failWorkerRevival('worker-1', 'ChatGPT never exposed a usable composer for bootstrap', undefined, { transient: true });
      resetSwarm();
      vi.advanceTimersByTime(TRANSIENT_WAKE_RETRY_MS);
      expect(revivals).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('forgives a single failed wake once the chat has been heard from since', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');

    stageMessages(prime, [{ to: 'worker-1', text: 'more work' }]).commit();
    failWorkerRevival('worker-1', 'browser could not reopen the chat');
    // The worker's page reports in between: the count starts over.
    noteAgentAlive('c-worker-1', 'page');

    stageMessages(prime, [{ to: 'worker-1', text: 'again' }]).commit();
    failWorkerRevival('worker-1', 'browser could not reopen the chat');
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('sleeping');
  });

  /**
   * A worker chat never becomes an ordinary chat by finishing. The owner lookup deliberately
   * forgets a worker that is over; the Goal and compaction fences must not, or a chat that
   * crossed the ceiling is compacted like a plain chat over the line (2026-09-03, twice).
   */
  it('still counts a finished worker chat as a worker chat', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    expect(isWorkerConversation('c-worker-1')).toBe(true);
    expect(isWorkerConversation('c-prime')).toBe(false);
    expect(isWorkerConversation('c-nobody')).toBe(false);

    fillContext('c-worker-1');
    finishAgent(worker.caller, 'done at the ceiling');
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('finished');
    expect(isWorkerConversation('c-worker-1')).toBe(true);
  });

  it('terminalises a failed in-flight revival if that chat crossed 400k while waking', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first piece done');
    stageMessages(prime, [{ to: 'worker-1', text: 'one more task' }]).commit();
    fillContext('c-worker-1');

    const report = failWorkerRevival('worker-1', 'browser could not reopen the chat');
    const after = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(after?.state).toBe('finished');
    expect(after?.revivable).toBe(false);
    expect(report?.text).toMatch(/context limit|cannot be woken|finished for good/i);
    expect(report?.text).not.toMatch(/try agents action=message/i);
  });

  it('does not leave accepted prime work stranded when a sleeping worker crosses the ceiling', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first piece done');

    // The prime got an accepted send, but the browser failed before typing it. The worker is
    // asleep again with real unread work in its durable inbox.
    stageMessages(prime, [{ to: 'worker-1', text: 'finish the parser audit' }]).commit();
    failWorkerRevival('worker-1', 'browser could not reopen the chat');
    expect(pendingCount('worker-1')).toBe(1);

    // A late session measurement proves this chat cannot be reused after all. Terminalising it
    // must retire work that can no longer be delivered and tell the prime, rather than leaving
    // a terminal row with a permanently nonzero inbox and a previously-successful send.
    fillContext('c-worker-1');
    const after = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(after?.state).toBe('finished');
    expect(pendingCount('worker-1')).toBe(0);
    expect(
      offerMessages(PRIME_ID).some(
        (message) => message.text.includes('finish the parser audit') && /could not be delivered|not delivered/i.test(message.text)
      )
    ).toBe(true);
  });

  it('never un-crosses the ceiling on a smaller reading', () => {
    startSwarm(1);
    startWorker('worker-1');
    fillContext('c-worker-1');
    noteAgentContextTokens('c-worker-1', 1_000);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.revivable).toBe(false);
  });

  it('keeps an accepted wake across a restart, and asks the browser for it again', () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');
    stageMessages(prime, [{ to: 'worker-1', text: 'do the second half' }]).commit();
    const snapshot = snapshotSwarm();

    resetAgentsForTests();
    restoreSwarm(snapshot);

    // The accepted send is durable and so is the reservation carrying it. Demoting this worker
    // back to sleeping on restore would leave the prime's message queued with nothing left to
    // deliver it.
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('waking');
    const asked: string[] = [];
    onReviveRequest((revivals) => asked.push(...revivals.map((revival) => revival.id)));
    expect(asked).toEqual(['worker-1']);
    expect(pendingWorkerRevivals()[0]?.text).toContain('do the second half');
  });

  it('restores a sleeping worker as itself, still wakeable in the chat it kept', () => {
    startSwarm(2);
    const one = startWorker('worker-1');
    finishAgent(one.caller, 'done');
    const snapshot = snapshotSwarm();
    resetAgentsForTests();
    restoreSwarm(snapshot);

    const restored = swarmState().agents.find((agent) => agent.id === 'worker-1');
    expect(restored?.state).toBe('sleeping');
    expect(restored?.revivable).toBe(true);
    expect(stageMessages(prime, [{ to: 'worker-1', text: 'again' }]).waking).toEqual(['worker-1']);
  });
});

describe('restart', () => {
  it('drops parked histories beyond the newest sixteen or older than a week, retiring their worker chats', async () => {
    vi.useFakeTimers();
    try {
      await setEnabled(true, 1);
      const park = (n: number): void => {
        spawn({ workers: [{ task: `work ${n}` }], caller: { conversationId: `c-prime-${n}` } });
        const worker = startWorker('worker-1', `c-worker-${n}`);
        finishAgent(worker.caller, `done ${n}`);
        expect(releaseQuiescentRun()).toBe(true);
        vi.setSystemTime(Date.now() + 1_000);
      };
      for (let n = 1; n <= 17; n++) park(n);
      expect(snapshotSwarm()!.dormantRuns).toHaveLength(16);
      expect(dormantWorkerNotice('c-worker-1')).toBeNull();
      expect(retiredWorkerForConversation('c-worker-1')?.id).toBe('worker-1');
      expect(dormantWorkerNotice('c-worker-2')).toContain('WORKER_SLEEPING');

      // A week later the rest are history too, on the next parking and on a restart alike.
      const saved = snapshotSwarm()!;
      vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60_000);
      park(18);
      expect(snapshotSwarm()!.dormantRuns?.map((entry) => entry.primeConversationId)).toEqual(['c-prime-18']);

      resetAgentsForTests();
      restoreSwarm(saved);
      expect(snapshotSwarm()?.dormantRuns ?? []).toHaveLength(0);
      expect(retiredWorkerForConversation('c-worker-17')?.id).toBe('worker-1');
    } finally {
      vi.useRealTimers();
      await setEnabled(true);
    }
  });

  it('restores every still-live retired worker fence after histories grow beyond the old 64-worker ceiling', () => {
    const now = Date.now();
    restoreRetiredWorkers({
      version: 1,
      savedAt: now,
      workers: Array.from({ length: 65 }, (_, index) => ({
        id: `worker-${index + 1}`,
        conversationId: `c-retired-${index + 1}`,
        reason: 'explicit clear of a long-lived worker history',
        retiredAt: now
      }))
    });

    expect(retiredWorkerForConversation('c-retired-1')).toMatchObject({ id: 'worker-1' });
    expect(retiredWorkerForConversation('c-retired-65')).toMatchObject({ id: 'worker-65' });
  });

  it('restores an active prime beside another prime full sleeping and terminal dormant history', () => {
    const primeB: Caller = { conversationId: 'c-prime-b-active-restore' };
    startSwarm(2);
    const sleeper = startWorker('worker-1', 'c-worker-a-sleeper-restore');
    const terminal = startWorker('worker-2', 'c-worker-a-terminal-restore');
    finishAgent(sleeper.caller, 'keep this exact chat reusable');
    fillContext('c-worker-a-terminal-restore');
    finishAgent(terminal.caller, 'this exact chat is full');
    expect(releaseQuiescentRun()).toBe(true);

    spawn({ workers: [{ task: 'B stays active across restart' }], caller: primeB });
    startWorker('worker-1', 'c-worker-b-active-restore');
    const saved = snapshotSwarm()!;
    expect(saved.runId).not.toBeNull();
    expect(saved.dormantRuns).toHaveLength(1);

    resetAgentsForTests();
    restoreSwarm(saved);

    expect(swarmRunning()).toBe(true);
    expect(swarmStateForCaller(primeB).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'active',
      conversationId: 'c-worker-b-active-restore'
    });
    const aHistory = swarmStateForCaller(prime).agents;
    expect(aHistory.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: true,
      conversationId: 'c-worker-a-sleeper-restore'
    });
    expect(aHistory.find((agent) => agent.id === 'worker-2')).toMatchObject({
      state: 'finished',
      revivable: false,
      conversationId: 'c-worker-a-terminal-restore'
    });
    expect(statusForCaller(prime)).toMatchObject({ runId: null, freeWorkerSlots: 3 });
  });

  it('persists worker binding and activation as one state transition', () => {
    startSwarm(1);
    const persisted: Array<ReturnType<typeof snapshotSwarm>> = [];
    onSwarmPersist(() => persisted.push(snapshotSwarm()));

    expect(bindConversation('worker-1', 'c-worker-1')).toBe(true);
    expect(persisted).toHaveLength(1);
    const worker = persisted[0]?.agents.find((entry) => entry.info.id === 'worker-1')?.info;
    expect(worker?.conversationId).toBe('c-worker-1');
    expect(worker?.state).toBe('active');
  });

  it('repairs the legacy bound-but-invited crash snapshot instead of opening a duplicate worker chat', () => {
    startSwarm(1);
    const snapshot = snapshotSwarm()!;
    const worker = snapshot.activeRuns![0]!.agents.find((entry) => entry.info.id === 'worker-1')!.info;
    // This is the exact intermediate generation the old two-step activation could put on
    // disk if the process died between its two changed() calls.
    worker.conversationId = 'c-worker-1';
    worker.state = 'invited';
    worker.activatedAt = null;

    resetAgentsForTests();
    restoreSwarm(snapshot);

    expect(pendingWorkerSpawns()).toEqual([]);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('active');
    expect(identify({ conversationId: 'c-worker-1' }).id).toBe('worker-1');
  });

  it('repairs a legacy finished snapshot that still says the worker is revivable', () => {
    startSwarm(1);
    startWorker('worker-1');
    const snapshot = snapshotSwarm()!;
    const worker = snapshot.activeRuns![0]!.agents.find((entry) => entry.info.id === 'worker-1')!.info;
    worker.state = 'finished';
    worker.finishedAt = Date.now();
    worker.result = 'already done';
    worker.revivable = true;

    resetAgentsForTests();
    restoreSwarm(snapshot);

    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')?.revivable).toBe(false);
    expect(noteAgentAlive('c-worker-1')).toBeNull();
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')?.state).toBe('finished');
  });

  it('re-keys a pre-UUID version-4 snapshot instead of restoring its 32-bit run incarnation', () => {
    startSwarm(1);
    const snapshot = snapshotSwarm()!;
    // Version 4 predates the full-UUID run fence. Those builds wrote only the first eight hex
    // characters but the snapshot version itself did not change, so an upgrade can genuinely
    // encounter this durable shape.
    snapshot.runId = 'deadbeef';

    resetAgentsForTests();
    restoreSwarm(snapshot);

    expect(currentRunId()).not.toBe('deadbeef');
    expect(currentRunId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    // Re-keying the recovered incarnation must not throw away the durable run itself. An
    // invited worker will simply be re-bootstrapped under the new fence.
    expect(swarmState().agents.map((agent) => agent.id)).toEqual([PRIME_ID, 'worker-1']);
    expect(pendingWorkerSpawns().map((worker) => worker.id)).toEqual(['worker-1']);
  });

  it('separates critical broker durability from delivery telemetry and drains exact snapshots on demand', async () => {
    const persisted: Array<ReturnType<typeof snapshotSwarm>> = [];
    onSwarmPersistNow(async (snapshot) => {
      persisted.push(snapshot);
    });

    startSwarm(1);
    expect(await persistCriticalSwarmNow()).toBe(true);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.primeConversationId).toBe(PRIME_CHAT);

    sendMessage(prime, 'worker-1', 'critical queue mutation');
    expect(await persistCriticalSwarmNow()).toBe(true);
    expect(persisted).toHaveLength(2);
    expect(persisted[1]?.agents.find((entry) => entry.info.id === 'worker-1')?.queue).toHaveLength(1);

    // Offer/ACK timestamps are delivery telemetry. They still use the debounced persistence
    // callback, but they do not manufacture another critical disk barrier revision.
    offerMessages('worker-1');
    expect(await persistCriticalSwarmNow()).toBe(true);
    expect(persisted).toHaveLength(2);
    acknowledgeOffers('worker-1');
    expect(await persistCriticalSwarmNow()).toBe(true);
    expect(persisted).toHaveLength(2);
  });

  it('does not mark a newer critical generation durable when it appears during an older immediate write', async () => {
    const persisted: Array<ReturnType<typeof snapshotSwarm>> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const firstWriteStarted = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    onSwarmPersistNow(async (snapshot) => {
      persisted.push(snapshot);
      if (persisted.length === 1) {
        firstStarted();
        await firstGate;
      }
    });

    startSwarm(1);
    const draining = persistCriticalSwarmNow();
    await firstWriteStarted;
    sendMessage(prime, 'worker-1', 'created while generation one is on disk');
    releaseFirst();

    expect(await draining).toBe(true);
    expect(persisted).toHaveLength(2);
    expect(persisted[0]?.agents.find((entry) => entry.info.id === 'worker-1')?.queue).toHaveLength(0);
    expect(persisted[1]?.agents.find((entry) => entry.info.id === 'worker-1')?.queue).toHaveLength(1);
  });

  it('keeps an unpublished message out of a debounced disk write while its immediate acceptance write is held and failing', async () => {
    const stateName = 'message-atomicity-race';
    startSwarm(1);
    // Drain the run-creation revision through the normal test sink so the controlled
    // immediate writer below belongs only to the message being exercised.
    expect(await persistCriticalSwarmNow()).toBe(true);

    // Production wiring snapshots synchronously into the debounced lane whenever the broker
    // says it changed. The timer may reach disk while an independent immediate acceptance
    // barrier is still waiting, so this must be a *committed-only* snapshot.
    onSwarmPersist(() => writeDurableSoon(stateName, snapshotSwarm()));

    let immediateEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      immediateEntered = resolve;
    });
    let releaseImmediate!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseImmediate = resolve;
    });
    let targetRenames = 0;
    const realRename = fs.rename.bind(fs);
    const renameFailure = Object.assign(new Error('injected immediate swarm rename failure'), { code: 'EBUSY' });
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith(`${stateName}.json`)) {
        targetRenames += 1;
        // Rename #1 is the debounced writer fired while the barrier is held. Rename #2 is
        // the immediate acceptance generation, which fails and therefore remains pending.
        if (targetRenames === 2) throw renameFailure;
      }
      return realRename(from, to);
    });

    onSwarmPersistNow(async (snapshot) => {
      // The immediate lane is the *only* snapshot allowed to contain unpublished messages:
      // it is exactly the generation whose fsync decides whether this send was accepted.
      expect(snapshot?.agents.find((entry) => entry.info.id === 'worker-1')?.queue).toHaveLength(1);
      immediateEntered();
      await held;
      await writeDurableNow(stateName, snapshot);
    });

    const staged = stageMessages(prime, [{ to: 'worker-1', text: 'do not publish before fsync' }]);
    const barrier = persistCriticalSwarmNow();
    await entered;

    // Force the ordinary debounce to disk *before* the acceptance barrier is released. A
    // crash here must recover the pre-send queue, because the sender has not been told the
    // message was accepted yet.
    await flushDurable();
    const whileHeld = await readDurable<ReturnType<typeof snapshotSwarm>>(stateName);
    expect(whileHeld?.agents.find((entry) => entry.info.id === 'worker-1')?.queue).toHaveLength(0);

    releaseImmediate();
    await expect(barrier).rejects.toMatchObject({ code: 'EBUSY' });
    staged.rollback();

    // writeDurableNow keeps its failed generation pending for retry. Rollback must enqueue a
    // *newer* committed-only snapshot, so that failed staged generation can never win later.
    rename.mockRestore();
    await flushDurable();
    const afterRollback = await readDurable<ReturnType<typeof snapshotSwarm>>(stateName);
    expect(afterRollback?.agents.find((entry) => entry.info.id === 'worker-1')?.queue).toHaveLength(0);
  });

  it('publishes a staged worker topology only after its exact critical snapshot is durable', async () => {
    const ordinary: Array<ReturnType<typeof snapshotSwarm>> = [];
    const critical: Array<ReturnType<typeof snapshotSwarm>> = [];
    onSwarmPersist(() => ordinary.push(snapshotSwarm()));
    onSwarmPersistNow(async (snapshot) => {
      critical.push(snapshot);
    });

    const staged = stageSpawn({ workers: [{ task: 'inspect topology' }], caller: prime });

    // The broker reserves the one global run while acceptance is in flight, but nothing that
    // can publish/open workers is allowed to see the planned topology yet.
    expect(swarmRunning()).toBe(true);
    expect(swarmState()).toMatchObject({ running: false, agents: [] });
    expect(snapshotSwarm()).toBeNull();
    expect(pendingWorkerSpawns()).toEqual([]);
    expect(ordinary.at(-1)).toBeNull();

    expect(await persistCriticalSwarmNow()).toBe(true);
    expect(critical.at(-1)?.agents.map((entry) => entry.info.id)).toEqual(['prime', 'worker-1']);
    staged.commit();

    expect(swarmState().running).toBe(true);
    expect(snapshotSwarm()?.agents.map((entry) => entry.info.id)).toEqual(['prime', 'worker-1']);
    expect(pendingWorkerSpawns()).toEqual([{ runId: staged.runId, primeConversationId: PRIME_CHAT, id: 'worker-1', model: null, reasoningEffort: null, task: 'inspect topology' }]);
    expect(ordinary.at(-1)?.agents.map((entry) => entry.info.id)).toEqual(['prime', 'worker-1']);
  });

  it('allocates identity only to newly staged workers, never a replay or a sleeping slot', async () => {
    const request = { caller: prime, workers: [{ label: 'Audit', task: 'check files' }] };
    const first = stageSpawn(request);
    expect(first.newlyStaged).toBe(true);
    expect(first.newlyStagedWorkerIds).toEqual(['worker-1']);
    markStagedWorkerWorktree(first.runId, 'worker-1');
    expect(() => markStagedWorkerWorktree(first.runId, 'worker-2')).toThrow(/NOT_STAGED/);
    expect(await persistCriticalSwarmNow()).toBe(true);
    first.commit();
    expect(bindConversation('worker-1', 'worktree-worker-original', first.runId)).toBe(true);
    expect(managedWorkerWorktreeRequired({ conversationId: 'worktree-worker-original' })).toBe(true);
    expect(managedWorkerAllocationIdentity({ conversationId: 'worktree-worker-original' })).toEqual({
      runId: first.runId, agentId: 'worker-1'
    });

    const retry = stageSpawn(request);
    expect(retry.newlyStaged).toBe(false);
    expect(retry.newlyStagedWorkerIds).toEqual([]);
    retry.commit();
    expect(snapshotSwarm()?.agents.find(row => row.info.id === 'worker-1')?.info.managedWorktree).toBe(true);

    sleepWorker('worker-1', 'job done', first.runId);
    const fresh = stageSpawn(request);
    expect(fresh.newlyStagedWorkerIds).toEqual(['worker-2']);
    expect(fresh.created[0]?.workerAllocationRunId).toBe(first.runId);
    fresh.rollback();
    expect(managedWorkerAllocationIdentity({ conversationId: 'forged-worker' })).toBeNull();
    expect(managedWorkerWorktreeRequired({ conversationId: 'forged-worker' })).toBe(false);
  });

  it('treats a mixed duplicate/new spawn as all newly admitted workers, without touching earlier leases', async () => {
    const first = stageSpawn({ caller: prime, workers: [{ label: 'A', task: 'existing' }] });
    markStagedWorkerWorktree(first.runId, 'worker-1');
    first.commit();
    const mixed = stageSpawn({ caller: prime, workers: [
      { label: 'A', task: 'existing' }, { label: 'B', task: 'new work' }
    ] });
    expect(mixed.newlyStagedWorkerIds).toEqual(['worker-2', 'worker-3']);
    expect(mixed.created.map(worker => worker.id)).toEqual(['worker-2', 'worker-3']);
    mixed.rollback();
    expect(snapshotSwarm()?.agents.find(row => row.info.id === 'worker-1')?.info.managedWorktree).toBe(true);
  });

  it('retains the exact worktree allocation through snapshot, dormancy, and a fresh run incarnation', () => {
    const created = stageSpawn({ caller: prime, workers: [{ task: 'preserve isolation' }] });
    markStagedWorkerWorktree(created.runId, 'worker-1');
    created.commit();
    const workerChat = 'managed-persisted-worker';
    expect(bindConversation('worker-1', workerChat, created.runId)).toBe(true);
    sleepWorker('worker-1', 'completed', created.runId);
    expect(releaseQuiescentRun()).toBe(true);
    const snapshot = structuredClone(snapshotSwarm());
    resetAgentsForTests();
    restoreSwarm(snapshot);
    expect(managedWorkerWorktreeRequired({ conversationId: workerChat })).toBe(true);
    expect(reactivateDormantRunForConversation(workerChat)).toBe(true);
    expect(currentRunId(PRIME_CHAT)).not.toBe(created.runId);
    expect(managedWorkerAllocationIdentity({ conversationId: workerChat })).toEqual({
      runId: created.runId, agentId: 'worker-1'
    });
    const after = snapshotSwarm()!;
    expect(after.agents.find(row => row.info.id === 'worker-1')?.info.workerAllocationRunId).toBe(created.runId);
    expect(after.agents.find(row => row.info.id === 'worker-1')?.info.managedWorktree).toBe(true);
  });

  it('recovers only published broker-owned worktree allocations, including parked workers', async () => {
    const staged = stageSpawn({ caller: prime, workers: [{ task: 'isolated work' }] });
    markStagedWorkerWorktree(staged.runId, 'worker-1');
    expect(managedWorkerRecoveryIdentities()).toEqual([]);
    staged.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    staged.commit();
    const expected = [{ runId: staged.runId, agentId: 'worker-1' }];
    expect(managedWorkerRecoveryIdentities()).toEqual(expected);
    expect(bindConversation('worker-1', 'recovery-worker', staged.runId)).toBe(true);
    sleepWorker('worker-1', 'done', staged.runId);
    expect(releaseQuiescentRun()).toBe(true);
    expect(managedWorkerRecoveryIdentities()).toEqual(expected);
    const saved = structuredClone(snapshotSwarm());
    resetAgentsForTests();
    restoreSwarm(saved);
    expect(managedWorkerRecoveryIdentities()).toEqual(expected);
  });

  it('restores live managed checkouts but never recovers a completed terminal worker checkout', async () => {
    const staged = stageSpawn({ caller: prime, workers: [
      { task: 'still invited' }, { task: 'sleep and revive later' }, { task: 'full context terminal' }
    ] });
    for (const id of staged.newlyStagedWorkerIds) markStagedWorkerWorktree(staged.runId, id);
    staged.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    staged.commit();
    const identities = (ids: string[]) => ids.map(agentId => ({ runId: staged.runId, agentId }));
    expect(managedWorkerRecoveryIdentities()).toEqual(identities(['worker-1', 'worker-2', 'worker-3']));

    expect(bindConversation('worker-2', 'managed-revivable-sleeper', staged.runId)).toBe(true);
    expect(bindConversation('worker-3', 'managed-terminal-worker', staged.runId)).toBe(true);
    sleepWorker('worker-2', 'ready for a later task', staged.runId);
    fillContext('managed-terminal-worker');
    finishAgent({ conversationId: 'managed-terminal-worker' }, 'chat context exhausted');
    expect(managedWorkerRecoveryIdentities()).toEqual(identities(['worker-1', 'worker-2']));
    expect(managedWorktreeCleanupOffers()).toEqual([
      expect.objectContaining({ runId: staged.runId, agentId: 'worker-3', reason: 'completed' })
    ]);

    const saved = structuredClone(snapshotSwarm());
    resetAgentsForTests();
    restoreSwarm(saved);
    expect(managedWorkerRecoveryIdentities()).toEqual(identities(['worker-1', 'worker-2']));
    expect(swarmStateForCaller(prime).agents.find(agent => agent.id === 'worker-2')).toMatchObject({
      state: 'sleeping', revivable: true
    });
    expect(managedWorkerWorktreeRequired({ conversationId: 'managed-terminal-worker' })).toBe(true);
    expect(managedWorktreeCleanupOffers()).toEqual([
      expect.objectContaining({ runId: staged.runId, agentId: 'worker-3', reason: 'completed' })
    ]);
  });

  it('names a finished checkout after the spawn task, not after the message that later woke the worker', async () => {
    const staged = stageSpawn({ caller: prime, workers: [{ task: 'Refactor the parser' }] });
    for (const id of staged.newlyStagedWorkerIds) markStagedWorkerWorktree(staged.runId, id);
    staged.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    staged.commit();
    expect(bindConversation('worker-1', 'managed-reused-worker', staged.runId)).toBe(true);
    sleepWorker('worker-1', 'parser refactored', staged.runId);

    // A follow-up wakes the sleeping worker; its current task becomes that message.
    sendMessage(prime, 'worker-1', 'please also add tests');
    expect(swarmStateForCaller(prime).agents.find(agent => agent.id === 'worker-1')?.task).toContain('please also add tests');
    const revival = pendingWorkerRevivals()[0]!;
    expect(claimWorkerRevival('worker-1', 'managed-reused-worker')).toBe(true);
    expect(noteWorkerRevived('worker-1', 'managed-reused-worker', revival.messageIds)).toBe(true);
    // The woken worker's turn starts: it is working on the follow-up now.
    expect(noteAgentAlive('managed-reused-worker', 'turn', Date.now() + 1)?.revived).toBe(true);
    fillContext('managed-reused-worker');
    finishAgent({ conversationId: 'managed-reused-worker' }, 'tests added');

    expect(managedWorktreeCleanupOffers()).toEqual([
      expect.objectContaining({ agentId: 'worker-1', reason: 'completed', label: 'Refactor the parser' })
    ]);
    const saved = structuredClone(snapshotSwarm());
    resetAgentsForTests();
    restoreSwarm(saved);
    expect(managedWorktreeCleanupOffers()).toEqual([
      expect.objectContaining({ agentId: 'worker-1', label: 'Refactor the parser' })
    ]);
  });

  it('does not recover failed or unresolved non-revivable managed workers after restart', async () => {
    const staged = stageSpawn({ caller: prime, workers: [
      { task: 'failed browser bootstrap' }, { task: 'ceiling worker awaiting terminal proof' }
    ] });
    for (const id of staged.newlyStagedWorkerIds) markStagedWorkerWorktree(staged.runId, id);
    staged.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    staged.commit();
    failAgent('worker-1', 'browser did not start', undefined, {}, staged.runId);
    expect(bindConversation('worker-2', 'managed-unresolved-ceiling', staged.runId)).toBe(true);
    const saved = structuredClone(snapshotSwarm())!;
    const pending = saved.activeRuns![0]!.agents.find(row => row.info.id === 'worker-2')!.info;
    pending.state = 'sleeping';
    pending.revivable = false;
    pending.silenceParked = true;
    pending.contextTokens = WORKER_CONTEXT_CEILING_TOKENS;
    resetAgentsForTests();
    restoreSwarm(saved);

    expect(swarmStateForCaller(prime).agents.find(agent => agent.id === 'worker-2')).toMatchObject({
      state: 'sleeping', revivable: false, silenceParked: true
    });
    expect(managedWorkerRecoveryIdentities()).toEqual([]);
    expect(managedWorkerWorktreeRequired({ conversationId: 'managed-unresolved-ceiling' })).toBe(true);
    expect(managedWorktreeCleanupOffers()).toEqual([
      expect.objectContaining({ runId: staged.runId, agentId: 'worker-1', reason: 'failed' })
    ]);

    // This worker has no new-task revival, but a specific pre-park turn can still own a
    // late tool call. The checkout must be restored for that exact continuation alone.
    pending.silenceRecoveryTurnId = 'durably-open-turn';
    pending.silenceRecoveryRequestOriginMax = 12;
    resetAgentsForTests();
    restoreSwarm(saved);
    expect(silentCeilingRecoveryAuthority('managed-unresolved-ceiling')).toEqual({
      turnId: 'durably-open-turn', requestOriginMax: 12
    });
    expect(managedWorkerRecoveryIdentities()).toEqual([{ runId: staged.runId, agentId: 'worker-2' }]);
    expect(managedWorktreeCleanupOffers()).toEqual([
      expect.objectContaining({ runId: staged.runId, agentId: 'worker-1', reason: 'failed' })
    ]);
  });

  it('rejects duplicate or invalid restored managed allocation identities without dropping isolation fences', async () => {
    const otherPrime: Caller = { conversationId: 'managed-duplicate-other-prime' };
    const first = stageSpawn({ caller: prime, workers: [{ task: 'first owned checkout' }] });
    markStagedWorkerWorktree(first.runId, 'worker-1');
    first.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    first.commit();
    expect(bindConversation('worker-1', 'managed-duplicate-a', first.runId)).toBe(true);

    const second = stageSpawn({ caller: otherPrime, workers: [{ task: 'another family checkout' }] });
    markStagedWorkerWorktree(second.runId, 'worker-1');
    second.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    second.commit();
    expect(bindConversation('worker-1', 'managed-duplicate-b', second.runId)).toBe(true);
    const saved = structuredClone(snapshotSwarm())!;
    expect(managedWorkerRecoveryIdentities()).toEqual([
      { runId: first.runId, agentId: 'worker-1' },
      { runId: second.runId, agentId: 'worker-1' }
    ]);

    const conflicting = structuredClone(saved);
    conflicting.activeRuns!.find(run => run.runId === second.runId)!
      .agents.find(row => row.info.id === 'worker-1')!.info.workerAllocationRunId = first.runId;
    resetAgentsForTests();
    restoreSwarm(conflicting);
    expect(managedWorkerRecoveryIdentities()).toEqual([]);
    expect(managedWorkerIsolationRequired({ conversationId: 'managed-duplicate-a' })).toBe(true);
    expect(managedWorkerIsolationRequired({ conversationId: 'managed-duplicate-b' })).toBe(true);

    const malformed = structuredClone(saved);
    malformed.activeRuns!.find(run => run.runId === second.runId)!
      .agents.find(row => row.info.id === 'worker-1')!.info.workerAllocationRunId = 'invalid-allocation';
    resetAgentsForTests();
    restoreSwarm(malformed);
    expect(managedWorkerRecoveryIdentities()).toEqual([{ runId: first.runId, agentId: 'worker-1' }]);
    expect(managedWorkerIsolationRequired({ conversationId: 'managed-duplicate-b' })).toBe(true);

    const invalidAgent = structuredClone(saved);
    invalidAgent.activeRuns!.find(run => run.runId === second.runId)!
      .agents.find(row => row.info.id === 'worker-1')!.info.id = 'worker-invalid';
    resetAgentsForTests();
    restoreSwarm(invalidAgent);
    expect(managedWorkerRecoveryIdentities()).toEqual([{ runId: first.runId, agentId: 'worker-1' }]);
    expect(managedWorkerIsolationRequired({ conversationId: 'managed-duplicate-b' })).toBe(true);
  });

  it('offers cleanup only for an accepted terminal worktree, preserving sleepers and failed finishes', async () => {
    const staged = stageSpawn({ caller: prime, workers: [{ task: 'retain checkout until terminal' }] });
    markStagedWorkerWorktree(staged.runId, 'worker-1');
    staged.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    staged.commit();
    const conversationId = 'managed-terminal-cleanup';
    expect(bindConversation('worker-1', conversationId, staged.runId)).toBe(true);
    expect(managedWorktreeCleanupOffers()).toEqual([]);

    const ordinary = stageFinishAgent({ conversationId }, 'done with this task');
    expect(ordinary.info.state).toBe('sleeping');
    expect(managedWorktreeCleanupOffers()).toEqual([]);
    ordinary.rollback();
    expect(managedWorktreeCleanupOffers()).toEqual([]);
    finishAgent({ conversationId }, 'sleep until revived');
    expect(managedWorktreeCleanupOffers()).toEqual([]);

    fillContext(conversationId);
    expect(swarmStateForCaller(prime).agents.find(agent => agent.id === 'worker-1')?.state).toBe('finished');
    const offer = resolveManagedWorktreeCleanupOffer(staged.runId, 'worker-1');
    expect(offer).toMatchObject({ runId: staged.runId, agentId: 'worker-1', reason: 'completed', label: 'retain checkout until terminal' });
    expect(offer?.createdAt).toEqual(expect.any(Number));
  });

  it('projects a staged terminal finish into the critical snapshot but not an unaccepted ordinary snapshot', async () => {
    const staged = stageSpawn({ caller: prime, workers: [{ task: 'finish with durability' }] });
    markStagedWorkerWorktree(staged.runId, 'worker-1');
    staged.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    staged.commit();
    const conversationId = 'managed-staged-cleanup';
    expect(bindConversation('worker-1', conversationId, staged.runId)).toBe(true);
    fillContext(conversationId);

    const candidate = stageFinishAgent({ conversationId }, 'terminal result');
    expect(candidate.info.state).toBe('finished');
    expect(snapshotSwarm()?.managedWorktreeCleanupOffers).toBeUndefined();
    const writes: Array<ReturnType<typeof snapshotSwarm>> = [];
    onSwarmPersistNow(async snapshot => { writes.push(structuredClone(snapshot)); });
    expect(await persistCriticalSwarmNow()).toBe(true);
    expect(writes.at(-1)?.managedWorktreeCleanupOffers).toEqual([
      expect.objectContaining({ runId: staged.runId, agentId: 'worker-1', reason: 'completed' })
    ]);
    candidate.commit();
    expect(managedWorktreeCleanupOffers()).toHaveLength(1);
  });

  it('retains cleanup offers for cleared worktree workers and unbound accepted allocations across restart', async () => {
    const staged = stageSpawn({ caller: prime, context: 'Shared safety instructions for everyone', workers: [{ task: 'never starts browser chat' }] });
    markStagedWorkerWorktree(staged.runId, 'worker-1');
    staged.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    staged.commit();
    expect(managedWorktreeCleanupOffers()).toEqual([]);
    expect(clearAgent('worker-1', staged.runId).cleared).toBe('worker');
    const offer = resolveManagedWorktreeCleanupOffer(staged.runId, 'worker-1');
    expect(offer).toMatchObject({ reason: 'cleared', runId: staged.runId, agentId: 'worker-1', label: 'never starts browser chat' });

    resetSwarm();
    expect(managedWorkerRecoveryIdentities()).toEqual([]);
    expect(managedWorktreeCleanupOffers()).toEqual([offer]);
    const saved = structuredClone(snapshotSwarm());
    expect(saved?.activeRuns).toEqual([]);
    resetAgentsForTests();
    restoreSwarm(saved);
    expect(managedWorktreeCleanupOffers()).toEqual([offer]);
    expect(managedWorkerRecoveryIdentities()).toEqual([]);
    expect(acknowledgeManagedWorktreeCleanupOffer(staged.runId, 'worker-1')).toBe(true);
    expect(managedWorktreeCleanupOffers()).toEqual([]);
    const afterCleanup = structuredClone(snapshotSwarm());
    resetAgentsForTests();
    restoreSwarm(afterCleanup);
    expect(managedWorktreeCleanupOffers()).toEqual([]);
  });

  it('acknowledges a confirmed terminal checkout removal while preserving its broker isolation fence', async () => {
    const staged = stageSpawn({ caller: prime, workers: [{ task: 'cleanup with retained worker row' }] });
    markStagedWorkerWorktree(staged.runId, 'worker-1');
    staged.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    staged.commit();
    const chat = 'ack-terminal-worktree';
    expect(bindConversation('worker-1', chat, staged.runId)).toBe(true);
    expect(acknowledgeManagedWorktreeCleanupOffer(staged.runId, 'worker-1')).toBe(false);
    fillContext(chat);
    expect(finishAgent({ conversationId: chat }, 'finished').info.state).toBe('finished');
    expect(managedWorktreeCleanupOffers()).toHaveLength(1);

    expect(acknowledgeManagedWorktreeCleanupOffer(staged.runId, 'worker-1')).toBe(true);
    expect(acknowledgeManagedWorktreeCleanupOffer(staged.runId, 'worker-1')).toBe(false);
    expect(managedWorktreeCleanupOffers()).toEqual([]);
    expect(managedWorkerRecoveryIdentities()).toEqual([]);
    const saved = structuredClone(snapshotSwarm());
    expect(saved?.activeRuns?.[0]?.agents.find(row => row.info.id === 'worker-1')?.info.managedWorktree).toBe(true);
    expect(saved?.activeRuns?.[0]?.agents.find(row => row.info.id === 'worker-1')?.info.managedWorktreeCleaned).toBe(true);
    resetAgentsForTests();
    restoreSwarm(saved);
    expect(managedWorktreeCleanupOffers()).toEqual([]);
    expect(managedWorkerWorktreeRequired({ conversationId: chat })).toBe(true);
    resetSwarm();
    expect(managedWorktreeCleanupOffers()).toEqual([]);
  });

  it('offers abandoned managed worktrees when dormant broker history is evicted', async () => {
    const staged = stageSpawn({ caller: prime, workers: [{ task: 'parked checkout' }] });
    markStagedWorkerWorktree(staged.runId, 'worker-1');
    staged.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    staged.commit();
    expect(bindConversation('worker-1', 'cleanup-parked-chat', staged.runId)).toBe(true);
    finishAgent({ conversationId: 'cleanup-parked-chat' }, 'work is reusable');
    expect(releaseQuiescentRun()).toBe(true);
    expect(managedWorktreeCleanupOffers()).toEqual([]);
    const saved = structuredClone(snapshotSwarm());
    resetAgentsForTests();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(saved!.savedAt + 8 * 24 * 60 * 60_000);
      restoreSwarm(saved);
      expect(managedWorktreeCleanupOffers()).toEqual([
        expect.objectContaining({ runId: staged.runId, agentId: 'worker-1', reason: 'evicted' })
      ]);
      const afterEviction = structuredClone(snapshotSwarm());
      resetAgentsForTests();
      restoreSwarm(afterEviction);
      expect(managedWorktreeCleanupOffers()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains every durable cleanup offer across restart, including older valid Git allocation UUID versions', () => {
    const offers = Array.from({ length: 2050 }, (_, index) => ({
      runId: `${(index + 1).toString(16).padStart(8, '0')}-1234-1234-8123-123456789abc`,
      agentId: 'worker-1', reason: 'evicted' as const, createdAt: 1_000 + index
    }));
    restoreSwarm({
      version: 7, savedAt: Date.now(), runId: null, primeConversationId: null, startedAt: null,
      agents: [], activeRuns: [], dormantRuns: [], managedWorktreeCleanupOffers: offers
    });
    expect(managedWorktreeCleanupOffers()).toHaveLength(offers.length);
    expect(resolveManagedWorktreeCleanupOffer(offers[0]!.runId, 'worker-1')).toEqual(offers[0]);
    const saved = structuredClone(snapshotSwarm());
    resetAgentsForTests();
    restoreSwarm(saved);
    expect(managedWorktreeCleanupOffers()).toEqual(offers);
  });

  it('does not authorize a rolled back unpublished worker allocation for cleanup', () => {
    const staged = stageSpawn({ caller: prime, workers: [{ task: 'never durably accepted' }] });
    markStagedWorkerWorktree(staged.runId, 'worker-1');
    staged.rollback();
    expect(managedWorktreeCleanupOffers()).toEqual([]);
    expect(snapshotSwarm()).toBeNull();
  });

  it('keeps a recorded managed worker isolated after its broker family and ordinary retired fence expire', async () => {
    const staged = stageSpawn({ caller: prime, workers: [{ task: 'never use the prime checkout' }] });
    markStagedWorkerWorktree(staged.runId, 'worker-1');
    staged.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    staged.commit();
    const conversationId = 'evicted-managed-worker';
    expect(bindConversation('worker-1', conversationId, staged.runId)).toBe(true);
    const session = await createSession({ conversationId, origin: {
      kind: 'worker', fromSessionId: null, agentId: 'worker-1', task: 'never use the prime checkout'
    } });
    sleepWorker('worker-1', 'finished', staged.runId);
    expect(releaseQuiescentRun()).toBe(true);
    const saved = structuredClone(snapshotSwarm());
    expect(saved).not.toBeNull();
    resetAgentsForTests();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(saved!.savedAt + 8 * 24 * 60 * 60_000);
      restoreSwarm(saved);
      expect(managedWorkerRecoveryIdentities()).toEqual([]);
      expect(managedWorkerAllocationIdentity({ conversationId })).toBeNull();
      expect(retiredWorkerForConversation(conversationId)).not.toBeNull();
      vi.setSystemTime(Date.now() + 31 * 60_000);
      expect(retiredWorkerForConversation(conversationId)).toBeNull();
      expect(managedWorkerWorktreeRequired({ conversationId })).toBe(false);
      expect(managedWorkerIsolationRequired({ conversationId, sessionId: session.id })).toBe(true);
      expect(managedWorkerIsolationRequired({ conversationId })).toBe(true);
      expect(() => stageSpawn({ caller: { conversationId }, workers: [{ task: 'stale worker cannot become prime' }] }))
        .toThrow('WORKTREE_OWNER_UNAVAILABLE');
      // A different exact chat cannot borrow a worker's session id as an identity fence.
      expect(managedWorkerIsolationRequired({ conversationId: PRIME_CHAT, sessionId: session.id })).toBe(false);
      expect(managedWorkerIsolationRequired({ conversationId: 'ordinary-unmanaged-chat' })).toBe(false);
      const evicted = structuredClone(snapshotSwarm());
      expect(evicted?.managedRetiredConversations).toContain(conversationId);
      resetAgentsForTests();
      restoreSwarm(evicted);
      expect(managedWorkerIsolationRequired({ conversationId, sessionId: session.id })).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets pre-feature orphaned worker sessions keep their original workspace with autoWorktrees Off', async () => {
    const priorConfig = getConfig();
    await saveConfig({ ...priorConfig, multiAgent: { ...priorConfig.multiAgent, autoWorktrees: false } });
    try {
      const staged = stageSpawn({ caller: prime, workers: [{ task: 'legacy worker without managed checkout' }] });
      staged.commit();
      const conversationId = 'old-unmanaged-worker-origin';
      expect(bindConversation('worker-1', conversationId, staged.runId)).toBe(true);
      const session = await createSession({ conversationId, origin: {
        kind: 'worker', fromSessionId: null, agentId: 'worker-1', task: 'legacy worker without managed checkout'
      } });
      sleepWorker('worker-1', 'done', staged.runId);
      expect(releaseQuiescentRun()).toBe(true);
      const parked = structuredClone(snapshotSwarm());
      resetAgentsForTests();
      vi.useFakeTimers();
      try {
        vi.setSystemTime(parked!.savedAt + 8 * 24 * 60 * 60_000);
        restoreSwarm(parked);
        vi.setSystemTime(Date.now() + 31 * 60_000);
        expect(retiredWorkerForConversation(conversationId)).toBeNull();
        expect((await getSession(session.id))?.origin?.kind).toBe('worker');
        expect(snapshotSwarm()?.managedRetiredConversations).toBeUndefined();
        expect(managedWorkerIsolationRequired({ conversationId, sessionId: session.id })).toBe(false);
        expect(managedWorkerIsolationRequired({ conversationId })).toBe(false);
        const afterEviction = structuredClone(snapshotSwarm());
        resetAgentsForTests();
        restoreSwarm(afterEviction);
        expect(managedWorkerIsolationRequired({ conversationId })).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      await saveConfig(priorConfig);
    }
  });

  it('checks unmanaged and managed identities without touching an uninitialized session store', () => {
    resetSessionStoreForTests();
    try {
      expect(managedWorkerIsolationRequired({ conversationId: 'plain-prime', sessionId: 'not/a/session-id' })).toBe(false);
      expect(managedWorkerIsolationRequired({ conversationId: 'old-worker-without-allocation', sessionId: 'not/a/session-id' })).toBe(false);
      const staged = stageSpawn({ caller: prime, workers: [{ task: 'isolated even before session storage starts' }] });
      markStagedWorkerWorktree(staged.runId, 'worker-1');
      staged.commit();
      const conversationId = 'managed-without-session-store';
      expect(bindConversation('worker-1', conversationId, staged.runId)).toBe(true);
      expect(managedWorkerIsolationRequired({ conversationId, sessionId: 'not/a/session-id' })).toBe(true);
    } finally {
      initSessionStore(dir);
    }
  });

  it('persists a denial-only worktree worker fence with recording Off after dormant eviction and another restart', async () => {
    const staged = stageSpawn({ caller: prime, workers: [{ task: 'private checkout with recording disabled' }] });
    markStagedWorkerWorktree(staged.runId, 'worker-1');
    staged.prepareDurability();
    expect(await persistCriticalSwarmNow()).toBe(true);
    staged.commit();
    const conversationId = 'evicted-unrecorded-worker';
    expect(bindConversation('worker-1', conversationId, staged.runId)).toBe(true);
    expect(await findSessionByConversation(conversationId, { requireUnique: true })).toBeNull();
    sleepWorker('worker-1', 'completed', staged.runId);
    expect(releaseQuiescentRun()).toBe(true);
    const dormant = structuredClone(snapshotSwarm());
    resetAgentsForTests();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(dormant!.savedAt + 8 * 24 * 60 * 60_000);
      restoreSwarm(dormant);
      expect(managedWorkerRecoveryIdentities()).toEqual([]);
      const evicted = structuredClone(snapshotSwarm());
      expect(evicted?.managedRetiredConversations).toContain(conversationId);
      expect(evicted?.dormantRuns).toEqual([]);
      vi.setSystemTime(Date.now() + 31 * 60_000);
      expect(retiredWorkerForConversation(conversationId)).toBeNull();
      expect(managedWorkerWorktreeRequired({ conversationId })).toBe(false);
      expect(managedWorkerIsolationRequired({ conversationId })).toBe(true);
      resetAgentsForTests();
      restoreSwarm(evicted);
      expect(snapshotSwarm()?.managedRetiredConversations).toContain(conversationId);
      expect(managedWorkerAllocationIdentity({ conversationId })).toBeNull();
      expect(managedWorkerIsolationRequired({ conversationId })).toBe(true);
      expect(() => stageSpawn({ caller: { conversationId }, workers: [{ task: 'stale worker cannot become prime after restart' }] }))
        .toThrow('WORKTREE_OWNER_UNAVAILABLE');
      expect(managedWorkerIsolationRequired({ conversationId: 'plain-chat-without-history' })).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes a second critical revision if isolation is marked during another acceptance writer', async () => {
    const snapshots: Array<ReturnType<typeof snapshotSwarm>> = [];
    const ordinary: Array<ReturnType<typeof snapshotSwarm>> = [];
    onSwarmPersist(() => ordinary.push(snapshotSwarm()));
    let releaseFirst!: () => void;
    let firstCaptured!: () => void;
    const holdFirst = new Promise<void>(resolve => { releaseFirst = resolve; });
    const firstSeen = new Promise<void>(resolve => { firstCaptured = resolve; });
    onSwarmPersistNow(async snapshot => {
      snapshots.push(structuredClone(snapshot));
      if (snapshots.length === 1) {
        firstCaptured();
        await holdFirst;
      }
    });

    const staged = stageSpawn({ caller: prime, workers: [{ task: 'keep marker policy after restart' }] });
    const writer = persistCriticalSwarmNow();
    await firstSeen;
    markStagedWorkerWorktree(staged.runId, 'worker-1');
    expect(snapshotSwarm()).toBeNull();
    expect(ordinary.at(-1)).toBeNull();
    releaseFirst();
    expect(await writer).toBe(true);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]?.agents.find(row => row.info.id === 'worker-1')?.info.managedWorktree).not.toBe(true);
    expect(snapshots[1]?.agents.find(row => row.info.id === 'worker-1')?.info.managedWorktree).toBe(true);
    staged.commit();
    expect(snapshotSwarm()?.agents.find(row => row.info.id === 'worker-1')?.info.managedWorktree).toBe(true);
  });

  it('does not durably admit another family while its worktree allocation is unfinished', async () => {
    const beforeConfig = getConfig();
    await saveConfig({ ...beforeConfig, multiAgent: { ...beforeConfig.multiAgent, autoWorktrees: true } });
    try {
      const stagedA = stageSpawn({ caller: prime, workers: [{ task: 'requires an isolated checkout' }] });
      expect(stagedA.newlyStagedWorkerIds).toEqual(['worker-1']);
      const saved: Array<ReturnType<typeof snapshotSwarm>> = [];
      onSwarmPersistNow(async snapshot => { saved.push(structuredClone(snapshot)); });
      const primeB = { conversationId: 'other-family-durable-writer' };
      const b = spawn({ caller: primeB, workers: [{ task: 'independent already ready' }] });
      expect(await persistCriticalSwarmNow()).toBe(true);
      const crashSnapshot = saved.at(-1)!;
      expect(crashSnapshot?.activeRuns?.map(run => run.runId)).toEqual([b.runId]);
      // Crash before A even receives its marker: it must not become a runnable ghost worker
      // whose inherited prime workspace would otherwise be writable on restart.
      resetAgentsForTests();
      restoreSwarm(crashSnapshot);
      expect(swarmStateForCaller(prime).agents).toEqual([]);
      expect(swarmStateForCaller(primeB).agents.map(agent => agent.id)).toEqual(['prime', 'worker-1']);
    } finally {
      await saveConfig(beforeConfig);
    }
  });

  it('makes a fully allocated staged family durable after a foreign family already persisted', async () => {
    const beforeConfig = getConfig();
    await saveConfig({ ...beforeConfig, multiAgent: { ...beforeConfig.multiAgent, autoWorktrees: true } });
    try {
      const stagedA = stageSpawn({ caller: prime, workers: [{ task: 'isolated worker after B writes' }] });
      const primeB = { conversationId: 'prepared-cross-family-other' };
      const b = spawn({ caller: primeB, workers: [{ task: 'B accepted first' }] });
      const writes: Array<ReturnType<typeof snapshotSwarm>> = [];
      onSwarmPersistNow(async snapshot => { writes.push(structuredClone(snapshot)); });
      expect(await persistCriticalSwarmNow()).toBe(true);
      expect(writes.at(-1)?.activeRuns?.map(run => run.runId)).toEqual([b.runId]);

      // Worker Git creation and marker persistence completed, then A advertises its exact
      // required worktree before the acceptance barrier. B cannot make that revision vanish.
      markStagedWorkerWorktree(stagedA.runId, 'worker-1');
      stagedA.prepareDurability();
      expect(await persistCriticalSwarmNow()).toBe(true);
      const accepted = writes.at(-1)!;
      expect(accepted?.activeRuns?.map(run => run.runId)).toEqual([stagedA.runId, b.runId]);
      expect(accepted?.activeRuns?.[0]?.agents.find(row => row.info.id === 'worker-1')?.info.managedWorktree).toBe(true);
      stagedA.commit();

      resetAgentsForTests();
      restoreSwarm(accepted);
      expect(swarmStateForCaller(prime).agents.map(agent => agent.id)).toEqual(['prime', 'worker-1']);
      expect(swarmStateForCaller(primeB).agents.map(agent => agent.id)).toEqual(['prime', 'worker-1']);
      expect(snapshotSwarm()?.activeRuns?.[0]?.agents.find(row => row.info.id === 'worker-1')?.info.managedWorktree).toBe(true);
    } finally {
      await saveConfig(beforeConfig);
    }
  });

  it('rolls a staged addition back to the previously accepted run without leaking it to ordinary snapshots', () => {
    spawn({ workers: [{ task: 'accepted worker' }], caller: prime });
    const before = snapshotSwarm();

    const staged = stageSpawn({ workers: [{ task: 'second worker' }], caller: prime });
    expect(staged.created.map((entry) => entry.id)).toEqual(['worker-2']);
    expect(snapshotSwarm()?.agents.some((entry) => entry.info.id === 'worker-2')).toBe(false);
    expect(pendingWorkerSpawns().map((entry) => entry.id)).toEqual(['worker-1']);

    staged.rollback();
    expect(swarmState().agents.some((entry) => entry.id === 'worker-2')).toBe(false);
    expect(snapshotSwarm()?.agents.map((entry) => entry.info.id)).toEqual(before?.agents.map((entry) => entry.info.id));
    expect(pendingWorkerSpawns().map((entry) => entry.id)).toEqual(['worker-1']);
  });

  it('carries the run, its bindings and its in-flight messages through a snapshot', () => {
    let persists = 0;
    onSwarmPersist(() => {
      persists += 1;
    });
    startSwarm(1);
    startWorker('worker-1');
    sendMessage(prime, 'worker-1', 'keep going, but check the parser');
    offerMessages('worker-1');

    const snapshot = snapshotSwarm()!;
    expect(persists).toBeGreaterThan(0);
    // Nothing in a snapshot can authorise a call, because nothing in this app can: an agent
    // is the conversation it runs in, and that id is recorded on purpose.
    expect(JSON.stringify(snapshot)).not.toMatch(/key|secret|hash/i);

    resetAgentsForTests();
    expect(swarmRunning()).toBe(false);
    restoreSwarm(snapshot);

    expect(swarmRunning()).toBe(true);
    // The prime is still the same chat, and the worker is still in its own.
    expect(identify(prime).id).toBe(PRIME_ID);
    expect(identify({ conversationId: 'c-worker-1' }).id).toBe('worker-1');
    // An offer that was in flight when the app stopped is offered again, not lost.
    expect(offerMessages('worker-1').map((message) => message.text)).toEqual([
      'keep going, but check the parser'
    ]);
  });

  it('replays a queued worker spawn when the bridge registers after the restore', () => {
    startSwarm(2);
    const snapshot = snapshotSwarm()!;
    resetAgentsForTests();
    restoreSwarm(snapshot);
    const spawned: string[] = [];
    onSpawnRequest((workers) => spawned.push(...workers.map((worker) => worker.id)));
    expect(spawned).toEqual(['worker-1', 'worker-2']);
  });

  it('repairs only the exact durable prime A→B recovery transition after transfer state was lost', () => {
    startSwarm(2);
    const snapshot = snapshotSwarm()!;
    resetAgentsForTests();
    restoreSwarm(snapshot);

    expect(repairPrimeConversationAfterRecovery(PRIME_CHAT, 'c-resumed')).toBe(true);
    expect(snapshotSwarm()?.primeConversationId).toBe('c-resumed');
    expect(identify({ conversationId: 'c-resumed' }).id).toBe(PRIME_ID);
    // Recovery replay is idempotent, but neither a different source nor an unrelated target
    // can use this hook as a takeover mechanism.
    expect(repairPrimeConversationAfterRecovery(PRIME_CHAT, 'c-resumed')).toBe(true);
    expect(repairPrimeConversationAfterRecovery('c-other', 'c-hijack')).toBe(false);
    expect(snapshotSwarm()?.primeConversationId).toBe('c-resumed');
  });

  it('refuses recovery repair when the durable target chat is already a worker identity', () => {
    startSwarm(1);
    bindConversation('worker-1', 'c-resumed');
    expect(repairPrimeConversationAfterRecovery(PRIME_CHAT, 'c-resumed')).toBe(false);
    expect(snapshotSwarm()?.primeConversationId).toBe(PRIME_CHAT);
  });
});

describe('through the MCP endpoint', () => {
  let endpoint: Awaited<ReturnType<typeof startMcpServer>>;
  let toolContext: ToolContext;
  let nextId = 1;

  const post = (body: unknown, extraHeaders: Record<string, string> = {}): Promise<any> =>
    new Promise((resolve, reject) => {
      const url = new URL(endpoint.url);
      const payload = JSON.stringify(body);
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'content-length': Buffer.byteLength(payload),
            ...extraHeaders
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8').trim();
            const frame = text.startsWith('{') ? text : ([...text.matchAll(/^data:\s*(.*)$/gm)].at(-1)?.[1] ?? '{}');
            try {
              resolve(JSON.parse(frame));
            } catch {
              resolve({ raw: text });
            }
          });
        }
      );
      req.on('error', reject);
      req.end(payload);
    });

  let evidenceSeq = 0;

  const waitForRunningToolCall = async (timeoutMs = 5_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (runningToolCalls() === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(runningToolCalls()).toBeGreaterThan(0);
  };

  const callTool = async (name: string, args: unknown): Promise<string> => {
    const reply = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });
    return ((reply.result?.content ?? []) as Array<{ text?: string }>).map((part) => part.text ?? '').join('\n');
  };

  const agents = (action: string, args: Record<string, unknown> = {}): Promise<string> =>
    callTool('agents', { action, ...args });

  const agentsWithRequestId = async (
    requestId: string,
    action: string,
    args: Record<string, unknown> = {}
  ): Promise<string> => {
    const reply = await replyWithRequestId(requestId, action, args);
    return ((reply.result?.content ?? []) as Array<{ text?: string }>).map((part) => part.text ?? '').join('\n');
  };

  const replyWithRequestId = (requestId: string, action: string, args: Record<string, unknown>): Promise<any> =>
    post(
      { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'agents', arguments: { action, ...args } } },
      { 'x-request-id': `${requestId}/relay` }
    );

  const ordinaryWithRequestId = (requestId: string, name: string, args: Record<string, unknown>): Promise<any> =>
    post(
      { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } },
      { 'x-request-id': `${requestId}/relay` }
    );

  const textOfReply = (reply: any): string =>
    ((reply.result?.content ?? []) as Array<{ text?: string }>).map((part) => part.text ?? '').join('\n');

  /** The evidence dance of asChat, kept, but reading the machine half of the result. */
  const structuredAsChat = async (
    conversationId: string,
    action: string,
    args: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> => {
    const seq = ++evidenceSeq;
    const requestId = `wfr_agents_${seq}`;
    const pending = replyWithRequestId(requestId, action, args);
    await recordChatObservations(conversationId, [
      { kind: 'turn_start', time: Date.now(), turnId: `t-${seq}` },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId: `t-${seq}`,
        calls: [{ messageId: `m-${seq}`, tool: 'agents', order: 0, answered: false, requestId }]
      }
    ]);
    return (await pending).result?.structuredContent ?? {};
  };

  /**
   * Makes a call that ChatGPT's own message model names, from one conversation.
   *
   * This is the only identity anything has now, so it is the only way to make a control
   * call as somebody. The evidence is fed *while the request is in flight*, which is one of
   * the two ways it really arrives. The other is ahead of the call — ChatGPT paints the
   * connector row while it is still composing the request — and that one is covered
   * separately below, because assuming it could not happen is exactly what made every live
   * spawn impossible.
   */
  const asChat = async (conversationId: string, action: string, args: Record<string, unknown> = {}): Promise<string> => {
    const seq = ++evidenceSeq;
    const requestId = `wfr_agents_${seq}`;
    const pending = agentsWithRequestId(requestId, action, args);
    await recordChatObservations(conversationId, [
      { kind: 'turn_start', time: Date.now(), turnId: `t-${seq}` },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId: `t-${seq}`,
        calls: [{ messageId: `m-${seq}`, tool: 'agents', order: 0, answered: false, requestId }]
      }
    ]);
    return pending;

  };

  beforeEach(async () => {
    toolContext = {
      roots: [],
      caps: { ...DEFAULT_CAPABILITIES },
      readOnly: true,
      sessionTools: false,
      agentTools: true
    };
    endpoint = await startMcpServer(() => toolContext);
  });

  afterEach(async () => {
    await endpoint.stop();
  });

  // One flat tool with five actions. The names it replaced are gone outright, not aliased,
  // so a chat still holding the old instructions gets an honest unknown-tool error.
  it('publishes one agents tool with exactly four actions', async () => {
    const reply = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: {} });
    const names = (reply.result.tools as Array<{ name: string }>).map((tool) => tool.name);
    expect(names).toContain('agents');
    for (const gone of [
      'agent_inbox',
      'agent_status',
      'create_agents',
      'finish_agent',
      'join_agent',
      'revive_agent',
      'send_agent_message'
    ]) {
      expect(names).not.toContain(gone);
    }

    const schema = (reply.result.tools as Array<{ name: string; inputSchema: any }>).find(
      (tool) => tool.name === 'agents'
    )!.inputSchema;
    expect(schema.properties.action.enum.slice().sort()).toEqual(['finish', 'message', 'spawn', 'status']);
    expect(schema.properties.target_run_id).toBeDefined();
    // Revive is gone from the wire as well as from the broker: no field survives for it.
    expect(Object.keys(schema.properties)).not.toContain('agent');
  });

  it('is identified by exact request-id evidence that arrived before the call it names', async () => {
    // Evidence may arrive before HTTP. The timestamp is irrelevant; the normalized request
    // id is the join, so a pre-existing exact mate remains authoritative.
    await recordChatObservations('c-ahead', [
      { kind: 'turn_start', time: Date.now() - 5_500, turnId: 't-ahead' },
      {
        kind: 'tool_evidence',
        time: Date.now() - 5_500,
        turnId: 't-ahead',
        calls: [{ messageId: 'm-ahead', tool: 'agents', order: 0, answered: false, requestId: 'wfr_agents_ahead' }]
      }
    ]);

    const text = await agentsWithRequestId('wfr_agents_ahead', 'spawn', { workers: [{ task: 'read the file' }] });

    expect(text).not.toContain('UNIDENTIFIED_CALLER');
    expect(swarmRunning()).toBe(true);
    expect(identify({ conversationId: 'c-ahead' }).id).toBe(PRIME_ID);
  });

  it('refuses a spawn whose conversation this app cannot prove, and creates nothing', async () => {
    const text = await agents('spawn', { workers: [{ task: 'anything' }] });
    expect(text).toMatch(/UNIDENTIFIED_CALLER|could not/i);
    expect(swarmRunning()).toBe(false);
    expect(pendingWorkerSpawns()).toEqual([]);
  });

  it('keeps ordinary request-scoped patch and command access while a swarm is active', async () => {
    const workspace = path.join(dir, 'unattributed-ordinary-tools');
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, 'state.txt'), 'before\n', 'utf8');
    toolContext = {
      roots: [{ name: 'workspace', path: workspace }],
      caps: { ...DEFAULT_CAPABILITIES, create: true, edit: true, command: true },
      readOnly: false,
      sessionTools: true,
      agentTools: true
    };
    await setEnabled(true, 3, true);
    startSwarm(1);
    const requestId = 'wfr_unattributed_ordinary_tools';
    try {
      const absolutePatch = [
        '*** Begin Patch',
        '*** Update File: /workspace/state.txt',
        '@@',
        '-before',
        '+after absolute',
        '*** End Patch'
      ].join('\n');
      const absolute = await ordinaryWithRequestId(requestId, 'apply_patch', { patch: absolutePatch });
      expect(absolute.result?.isError, textOfReply(absolute)).not.toBe(true);

      // The absolute patch taught this unresolved request its project. A later relative patch
      // in the same model turn must retain that workspace even though no chat id exists yet.
      const relativePatch = [
        '*** Begin Patch',
        '*** Update File: state.txt',
        '@@',
        '-after absolute',
        '+after relative',
        '*** End Patch'
      ].join('\n');
      const relative = await ordinaryWithRequestId(requestId, 'apply_patch', { patch: relativePatch });
      expect(relative.result?.isError, textOfReply(relative)).not.toBe(true);
      expect(await fs.readFile(path.join(workspace, 'state.txt'), 'utf8')).toBe('after relative\n');

      const command = await ordinaryWithRequestId(requestId, 'exec_command', {
        cmd: `node -e "process.stdout.write(require('node:fs').readFileSync('state.txt','utf8'))"`,
        workdir: '/workspace',
        yield_time_ms: 5_000
      });
      expect(command.result?.isError, textOfReply(command)).not.toBe(true);
      expect(textOfReply(command)).toContain('after relative');

      const agent = await ordinaryWithRequestId(requestId, 'agents', {
        action: 'spawn', workers: [{ task: 'Review this request workspace before chat proof' }]
      });
      expect(agent.result?.isError, textOfReply(agent)).not.toBe(true);
      const runId = agent.result.structuredContent.run_id;
      expect(typeof runId).toBe('string');
      expect(textOfReply(agent)).toContain('This request is now the prime');
      expect(bindConversation('worker-1', 'request-owned-wire-worker', runId)).toBe(true);
      expect(workspaceForChat('request-owned-wire-worker')?.real).toBe(workspace);
      finishAgent({ conversationId: 'request-owned-wire-worker' }, 'Request-owned report delivered');
      const outsider = await ordinaryWithRequestId('wfr_ordinary_outsider', 'read', { paths: ['/workspace/state.txt'] });
      expect(textOfReply(outsider)).not.toContain('Request-owned report delivered');
      const inbox = await ordinaryWithRequestId(requestId, 'read', { paths: ['/workspace/state.txt'] });
      expect(inbox.result?.isError, textOfReply(inbox)).not.toBe(true);
      expect(textOfReply(inbox)).toContain('Request-owned report delivered');
      // Recovery notices depend on an eligible browser incident, not on whether
      // this exact request can read its workspace and receive its worker report.
      expect(textOfReply(inbox)).not.toContain('Agent/subagent operations and chat lifecycle finish signals still need exact identity');
      const ack = await ordinaryWithRequestId(requestId, 'read', { paths: ['/workspace/state.txt'] });
      expect(textOfReply(ack)).not.toContain('Request-owned report delivered');
    } finally {
      await setEnabled(true, 3, false);
    }
  });

  it('reattaches a request fleet over MCP, selects its workers and returns the new incarnation when waking it', async () => {
    await setEnabled(true, 3, true);
    const conversationId = 'mcp-recovered-fleets';
    const prove = (requestId: string) => recordChatObservations(conversationId, [
      { kind: 'turn_start', time: Date.now(), turnId: requestId },
      { kind: 'tool_evidence', time: Date.now(), turnId: requestId,
        calls: [{ messageId: `m-${requestId}`, tool: 'agents', order: 0, answered: false, requestId }] }
    ]);
    try {
      await prove('wfr_mcp_original_fleet');
      const original = await replyWithRequestId('wfr_mcp_original_fleet', 'spawn', { workers: [{ task: 'Existing work' }] });
      const recovered = await replyWithRequestId('wfr_mcp_recovered_fleet', 'spawn', { workers: [{ task: 'Recovered work' }] });
      expect(recovered.result?.isError, textOfReply(recovered)).not.toBe(true);
      const firstRun = original.result.structuredContent.run_id;
      const recoveredRun = recovered.result.structuredContent.run_id;
      expect(bindConversation('worker-1', 'mcp-original-worker', firstRun)).toBe(true);
      expect(bindConversation('worker-1', 'mcp-recovered-worker', recoveredRun)).toBe(true);
      await prove('wfr_mcp_recovered_fleet');
      const status = await replyWithRequestId('wfr_mcp_recovered_fleet', 'status', {});
      expect(status.result.structuredContent.available_runs).toHaveLength(2);
      const ambiguous = await replyWithRequestId('wfr_mcp_recovered_fleet', 'message', { to: 'worker-1', text: 'Ambiguous' });
      expect(ambiguous.result.isError).toBe(true);
      expect(textOfReply(ambiguous)).toContain('RUN_SELECTION_REQUIRED');
      const message = await replyWithRequestId('wfr_mcp_recovered_fleet', 'message', { run_id: recoveredRun, to: 'worker-1', text: 'Only recovered worker' });
      expect(message.result?.isError, textOfReply(message)).not.toBe(true);
      expect(offerMessagesForConversation('mcp-original-worker')?.messages).toEqual([]);
      expect(offerMessagesForConversation('mcp-recovered-worker')?.messages[0]?.text).toBe('Only recovered worker');
      await asChat('mcp-recovered-worker', 'finish', { result: 'Done with first task' });
      // As a prime does: it hears the finish (its status call delivers the report), and the family is parked
      // before it is woken. Under CI load the wake used to race the parking and found the run still active,
      // so it came back with the same incarnation (Windows, 2026-11-02, both attempts).
      await vi.waitFor(async () => {
        const families = (await replyWithRequestId('wfr_mcp_recovered_fleet', 'status', {})).result.structuredContent.available_runs as Array<{ run_id: string; running: boolean }>;
        expect(families.find(family => family.run_id === recoveredRun)?.running).toBe(false);
      }, { timeout: 15_000 });
      const wake = await replyWithRequestId('wfr_mcp_recovered_fleet', 'message', { run_id: recoveredRun, to: 'worker-1', text: 'Follow-up task' });
      expect(wake.result?.isError, textOfReply(wake)).not.toBe(true);
      const newRun = wake.result.structuredContent.run_id;
      expect(newRun).not.toBe(recoveredRun);
      expect(pendingWorkerRevivals().some(worker => worker.runId === newRun && worker.conversationId === 'mcp-recovered-worker')).toBe(true);
      expect((await replyWithRequestId('wfr_mcp_recovered_fleet', 'status', { run_id: newRun })).result.structuredContent.run_id).toBe(newRun);
    } finally { await setEnabled(true, 3, false); }
  });

  it('publishes each accepted MCP spawn to its own run when another prime is active', async () => {
    const opened = vi.fn();
    const dispose = onSpawnRequest(opened);
    try {
      await asChat('prime-existing', 'spawn', { workers: [{ task: 'existing work' }] });
      await asChat('prime-new', 'spawn', { workers: [{ task: 'new work' }] });
      expect(opened).toHaveBeenCalledTimes(2);
      expect(opened.mock.calls.map(([workers]) => workers)).toEqual([
        [expect.objectContaining({ id: 'worker-1', runId: currentRunId('prime-existing'), primeConversationId: 'prime-existing', task: 'existing work' })],
        [expect.objectContaining({ id: 'worker-1', runId: currentRunId('prime-new'), primeConversationId: 'prime-new', task: 'new work' })]
      ]);
    } finally {
      dispose();
    }
  });

  it('rolls back a spawn whose durable acceptance barrier fails instead of resurrecting it from the debounce', async () => {
    const stateName = 'spawn-atomicity-failure';
    onSwarmPersist(() => writeDurableSoon(stateName, snapshotSwarm()));
    onSwarmPersistNow(async () => {
      throw new Error('injected spawn durability failure');
    });

    const failed = await asChat(PRIME_CHAT, 'spawn', { workers: [{ task: 'audit the parser' }] });
    expect(failed).toMatch(/durable acceptance barrier|durab|injected spawn durability failure/i);

    // A failed public operation must not keep an invisible run claim in memory. More
    // importantly, spawn() already fired the ordinary debounced persistence callback before
    // the immediate barrier ran; if that callback was allowed to see the staged topology, a
    // later restart would restore it and replay pendingWorkerSpawns(), opening a worker tab for
    // a spawn ChatGPT was explicitly told had failed.
    expect(swarmRunning()).toBe(false);
    expect(pendingWorkerSpawns()).toEqual([]);
    await flushDurable();
    expect(await readDurable(stateName)).toBeNull();
  });

  it('exposes no key field anywhere in the agents schema', async () => {
    const reply = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: {} });
    const tools = reply.result.tools as Array<{ name: string; inputSchema: any }>;
    // Not on agents, and — the part that used to be false — not on any other tool either.
    for (const tool of tools) {
      expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain('agent_key');
    }
    const agentsSchema = tools.find((tool) => tool.name === 'agents')!.inputSchema;
    // Not a key by any spelling: the recovery action that needed one is gone entirely.
    for (const field of Object.keys(agentsSchema.properties)) {
      expect(field).not.toMatch(/key|secret|token/i);
    }
    expect(JSON.stringify(agentsSchema)).not.toMatch(/join/i);
  });

  // #1841: Codex sends every tool call as a new request. Its spawn promised results "at the end of
  // later tool results", and a later status call answered "use agents action=spawn", so it
  // waited for results that never came and started runs no later call could reach.
  it('tells a caller without a chat, at spawn and at status, that later requests cannot reach the run', async () => {
    await setEnabled(true, 3, true);
    try {
      const spawned = await agentsWithRequestId('wfr_codex_spawn', 'spawn', { workers: [{ task: 'read the file' }] });
      expect(spawned).toMatch(/only later tool calls of this same request can reach the run/);
      expect(spawned).not.toMatch(/arrive at the end of later tool results/);
      const status = await agentsWithRequestId('wfr_codex_status', 'status');
      expect(status).toMatch(/AGENTS_NO_CHAT/);
      expect(status).not.toMatch(/Use agents action=spawn/);
    } finally {
      await setEnabled(true);
    }
  });

  it('returns empty status to an unrelated chat without exposing the other run', async () => {
    startSwarm(1);
    const text = await asChat('c-stranger', 'status');
    expect(text).toContain('No workers or retained worker history');
    const status = await structuredAsChat('c-stranger', 'status');
    expect(status).toMatchObject({ self: null, run_id: null, agents: [] });
    expect(text).not.toContain('worker-1');
    expect(text).not.toContain('task 1');
    expect(text).not.toContain(PRIME_CHAT);
  });

  it('threads endpoint Setup-profile provenance into the family and fails closed on another profile', async () => {
    toolContext.setupProfileId = 'profile-a';
    const created = await structuredAsChat(PRIME_CHAT, 'spawn', { workers: [{ task: 'profile A work' }] });
    const runId = String(created.run_id);
    expect(runId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(snapshotSwarm()?.activeRuns?.find(owner => owner.runId === runId)?.setupProfileId).toBe('profile-a');
    expect(bindConversation('worker-1', 'c-profile-wire-worker', runId)).toBe(true);

    toolContext.setupProfileId = 'profile-b';
    const primeRefused = await asChat(PRIME_CHAT, 'status');
    expect(primeRefused).toContain('CONNECTION_PROFILE_MISMATCH');

    const requestId = 'wfr_profile_b_worker_read';
    await recordChatObservations('c-profile-wire-worker', [
      { kind: 'turn_start', time: Date.now(), turnId: 't-profile-b-worker' },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId: 't-profile-b-worker',
        calls: [{ messageId: 'm-profile-b-worker', tool: 'read', order: 0, answered: false, requestId }]
      }
    ]);
    const workerRefused = textOfReply(await ordinaryWithRequestId(requestId, 'read', { paths: ['/anything'] }));
    expect(workerRefused).toContain('WORKER_CONNECTION_PROFILE_MISMATCH');
    expect(workerRefused).not.toMatch(REFUSED_ON_ROOTS);

    toolContext.setupProfileId = 'profile-a';
    expect(await asChat(PRIME_CHAT, 'status')).not.toContain('CONNECTION_PROFILE_MISMATCH');
  });

  it('shows a parked prime only its own history while another prime owns the active run', async () => {
    spawn({ workers: [{ label: 'A history worker', task: 'A private task' }], caller: prime });
    expect(bindConversation('worker-1', 'c-worker-a')).toBe(true);
    finishAgent({ conversationId: 'c-worker-a' }, 'A done for now');
    expect(releaseQuiescentRun()).toBe(true);

    spawn({
      workers: [{ label: 'B live worker', task: 'B private task' }],
      caller: { conversationId: 'c-prime-b' }
    });
    const structured = await structuredAsChat(PRIME_CHAT, 'status');
    expect(structured.self).toBe(PRIME_ID);
    expect(structured.run_id).toBeNull();
    // A owns history but cannot consume the one global execution claim while B is active.
    expect(structured.free_worker_slots).toBe(3);
    expect(structured.agents).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'worker-1', label: 'A history worker', state: 'sleeping' })])
    );
    expect(JSON.stringify(structured)).not.toContain('B live worker');
    expect(JSON.stringify(structured)).not.toContain('B private task');
  });

  it('recognizes an exact sleeping worker still calling while another prime also executes', async () => {
    await setEnabled(true, 3, true);
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'first prime work done');
    expect(releaseQuiescentRun()).toBe(true);
    expect(swarmRunning()).toBe(false);

    // Another prime is now entitled to the one active execution claim and may reuse the same
    // friendly worker ids. The old exact worker conversation remains worker-owned history, not
    // an ordinary chat that can keep using local tools.
    spawn({ workers: [{ task: 'second prime work' }], caller: { conversationId: 'c-prime-b' } });

    const requestId = 'wfr_dormant_worker_exact';
    await recordChatObservations('c-worker-1', [
      { kind: 'turn_start', time: Date.now(), turnId: 't-dormant-exact' },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId: 't-dormant-exact',
        calls: [{ messageId: 'm-dormant-exact', tool: 'read', order: 0, answered: false, requestId }]
      }
    ]);
    const reply = await ordinaryWithRequestId(requestId, 'read', { paths: ['/anything'] });
    const text = textOfReply(reply);
    await setEnabled(true);
    expect(text).not.toContain('WORKER_SLEEPING');
    expect(text).toMatch(REFUSED_ON_ROOTS);
    expect(identify({ conversationId: 'c-prime-b' }).id).toBe(PRIME_ID);
  });

  it('allows only ambiguous unattributed execution while preserving an exact retired-worker fence', async () => {
    startSwarm(1);
    startWorker('worker-1', 'c-retired-worker-policy');
    expect(clearAgent(PRIME_ID).cleared).toBe('run');

    const blocked = await callTool('read', { paths: ['/anything'] });
    expect(blocked).toContain('CALLER_IDENTITY_REQUIRED');

    await setEnabled(true, 3, true);
    const anonymous = await callTool('read', { paths: ['/anything'] });
    expect(anonymous).not.toContain('CALLER_IDENTITY_REQUIRED');
    expect(anonymous).toMatch(REFUSED_ON_ROOTS);

    const requestId = 'wfr_retired_worker_allow_unattributed';
    await recordChatObservations('c-retired-worker-policy', [
      { kind: 'turn_start', time: Date.now(), turnId: 't-retired-policy' },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId: 't-retired-policy',
        calls: [{ messageId: 'm-retired-policy', tool: 'read', order: 0, answered: false, requestId }]
      }
    ]);
    const exact = textOfReply(await ordinaryWithRequestId(requestId, 'read', { paths: ['/anything'] }));
    await setEnabled(true);
    expect(exact).toContain('WORKER_RETIRED');
  });

  it('tells an unproven call to retry while a newly started worker has not reported in, instead of blaming the connection', async () => {
    // VM, 2026-10-20: a new worker's page reported 138 s after its first command. Both commands were
    // refused "restore the companion connection and retry"; the model tried once more and gave up,
    // and both calls were proven to be that worker's a minute later.
    // Another main chat's sleeping workers: the dormant history that fences unproven calls.
    startSwarm(1, { conversationId: 'c-earlier-prime' });
    const worker = startWorker('worker-1', 'c-earlier-worker');
    finishAgent(worker.caller, 'parked history');
    expect(releaseQuiescentRun()).toBe(true);
    // This main chat starts a worker; its chat has not reported in yet.
    spawn({ workers: [{ task: 'new task' }], caller: prime });
    const refused = await callTool('read', { paths: ['/anything'] });
    expect(refused).toContain('CALLER_IDENTITY_REQUIRED');
    expect(refused).toMatch(/sub-agent.*just started/i);
    expect(refused).toMatch(/call .* again in about 30 seconds/i);
    expect(refused).toContain('with this same app');
    expect(refused).not.toContain('restore the companion connection');
    expect(refused).toContain('No local tool was run');
  });

  it('explains scheduled-run permission with dormant history and never adopts that history', async () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'parked history');
    expect(releaseQuiescentRun()).toBe(true);

    const blocked = await callTool('read', { paths: ['/anything'] });
    expect(blocked).toContain('CALLER_IDENTITY_REQUIRED');
    expect(blocked).toContain('Scheduled or headless runs');
    expect(blocked).toContain('"Allow unattributed calls"');
    expect(swarmRunning()).toBe(false);

    await setEnabled(true, 3, true);
    const allowed = await callTool('read', { paths: ['/anything'] });
    expect(allowed).not.toContain('CALLER_IDENTITY_REQUIRED');
    // The ordinary sandbox now decides the call; no approved root was granted by this setting.
    expect(allowed).toMatch(REFUSED_ON_ROOTS);
    expect(swarmRunning()).toBe(false);

    await setEnabled(true);
    expect(await callTool('read', { paths: ['/anything'] })).toContain('CALLER_IDENTITY_REQUIRED');
  });

  it('permits an unattributed workspace-dependent call to fail honestly instead of guessing a chat', async () => {
    await setEnabled(true, 3, true);
    startSwarm(1);
    const text = await callTool('read', { paths: ['relative.txt'] });
    await setEnabled(true);

    expect(text).not.toContain('CALLER_IDENTITY_REQUIRED');
    expect(text).toMatch(/relative.*no active folder/i);
    expect(text).toContain('(none approved)');
  });

  it.each([true, false])('unattributed shutdown reaches only the permitted command runtime (allowed=%s)', async allowed => {
    await setEnabled(true, 3, allowed);
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'Sleeping');
    expect(releaseQuiescentRun()).toBe(true);
    await endpoint.stop();
    let commandEnabled = true;
    endpoint = await startMcpServer(() => ({ roots: [{ name: 'probe', path: dir }],
      caps: { ...DEFAULT_CAPABILITIES, command: commandEnabled }, readOnly: false, sessionTools: false, agentTools: true }));
    const { unifiedExecManager } = await import('../src/main/codex/manager.js');
    const allocation = vi.spyOn(unifiedExecManager, 'allocateProcessId').mockReturnValue(77777);
    // Never invoke the OS shutdown: intercept the process boundary and inspect its arguments.
    const execution = vi.spyOn(unifiedExecManager, 'execCommand').mockResolvedValue({ chunkId: 'shutdown-test', wallTimeMs: 0,
      rawOutput: Buffer.from('shutdown intercepted'), truncationPolicy: { kind: 'tokens', tokens: 1000 },
      maxOutputTokens: 1000, processId: null, exitCode: 0, originalTokenCount: null, outputOmittedBytes: null });
    try {
      const args = { cmd: 'shutdown.exe /s /t 0', workdir: '/probe' };
      const reply = await callTool('exec_command', args);
      if (allowed) {
        expect(reply).toContain('shutdown intercepted');
        expect(execution).toHaveBeenCalledWith(expect.objectContaining({ cwd: dir, hookCommand: args.cmd }));
        execution.mockClear();
        commandEnabled = false;
        await callTool('exec_command', args);
        expect(execution).not.toHaveBeenCalled();
      } else {
        expect(reply).toContain('CALLER_IDENTITY_REQUIRED');
        expect(execution).not.toHaveBeenCalled();
      }
    } finally { execution.mockRestore(); allocation.mockRestore(); await setEnabled(true); }
  });

  it.each([
    { minutes: 60, allowed: true },
    { minutes: 1, allowed: true },
    { minutes: 60, allowed: false }
  ])('keeps the full dormant identity wait at $minutes minutes with unattributed=$allowed', async ({ minutes, allowed }) => {
    await setEnabled(true, 3, allowed);
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'parked history');
    expect(releaseQuiescentRun()).toBe(true);
    const saved = JSON.parse(JSON.stringify(snapshotSwarm()));
    saved.dormantRuns[0].parkedAt = Date.now() - minutes * 60_000;
    restoreSwarm(saved);
    const recorder = await import('../src/main/session/recorder.js');
    const wait = vi.spyOn(recorder, 'awaitFreshCallOrigin');
    try {
      const reply = await ordinaryWithRequestId('wfr_parked_probe_' + minutes + allowed, 'read', { paths: ['/anything'] });
      expect(wait.mock.calls.map(call => call[2])).toEqual([recorder.evidenceWindow(15_000)]);
      expect(textOfReply(reply)).toMatch(allowed ? REFUSED_ON_ROOTS : /CALLER_IDENTITY_REQUIRED/);
      expect(swarmRunning()).toBe(false);
    } finally {
      wait.mockRestore();
      await setEnabled(true);
    }
  });

  it.each([true, false])('keeps the worker window with another swarm starting=%s', async starting => {
    await setEnabled(true, 3, true);
    startSwarm(1);
    finishAgent(startWorker('worker-1').caller, 'finished');
    expect(releaseQuiescentRun()).toBe(true);
    startSwarm(1, { conversationId: 'other-prime' });
    if (!starting) startWorker('worker-1', 'other-worker');
    const recorder = await import('../src/main/session/recorder.js');
    const wait = vi.spyOn(recorder, 'awaitFreshCallOrigin');
    try {
      await ordinaryWithRequestId('wfr_parked_swarm_' + starting, 'read', { paths: ['/anything'] });
      expect(wait.mock.calls.map(call => call[2])).toEqual([recorder.evidenceWindow(starting ? 30_000 : 15_000)]);
    } finally { wait.mockRestore(); await setEnabled(true); }
  });

  it('keeps the full identity window while a parked family is transferring', async () => {
    await setEnabled(true, 3, true);
    startSwarm(1);
    finishAgent(startWorker('worker-1').caller, 'finished');
    expect(releaseQuiescentRun()).toBe(true);
    const { beginPrimeTransfer } = await import('../src/main/agents.js');
    expect(beginPrimeTransfer(PRIME_CHAT)).toBe(true);
    const recorder = await import('../src/main/session/recorder.js');
    const wait = vi.spyOn(recorder, 'awaitFreshCallOrigin');
    try {
      await ordinaryWithRequestId('wfr_parked_transfer', 'read', { paths: ['/anything'] });
      expect(wait.mock.calls.map(call => call[2])).toEqual([recorder.evidenceWindow(15_000)]);
    } finally { wait.mockRestore(); await setEnabled(true); }
  });

  it.each([false, true])('shares the exact identity deadline with a parked worker (early wake: %s)', async earlyWake => {
    await setEnabled(true, 3, false);
    startSwarm(1);
    finishAgent(startWorker('worker-1').caller, 'done');
    expect(releaseQuiescentRun()).toBe(true);
    const recorder = await import('../src/main/session/recorder.js');
    const wait = vi.spyOn(recorder, 'awaitFreshCallOrigin');
    try {
      toolContext = { ...toolContext, sessionTools: true };
      if (earlyWake) wait.mockResolvedValueOnce(null);
      await ordinaryWithRequestId('wfr_parked_plan_' + earlyWake, 'update_plan', { plan: [{ step: 'check', status: 'pending' }] });
      const full = recorder.evidenceWindow(15_000);
      expect(wait.mock.calls.map(call => call[2])).toEqual(earlyWake ? [full, full] : [full]);
    } finally { wait.mockRestore(); await setEnabled(true); }
  });

  it.each(['exec_command', 'apply_patch'])('waits for delayed proof from a terminal worker before %s', async tool => {
    await setEnabled(true, 3, true);
    startSwarm(1);
    startWorker('worker-1');
    fillContext('c-worker-1');
    sleepSilentWorkers(Date.now() + WORKER_SILENCE_MS + 1, undefined, () => false, () => null);
    expect(releaseQuiescentRun()).toBe(true);
    const saved = JSON.parse(JSON.stringify(snapshotSwarm()));
    saved.dormantRuns[0].parkedAt = Date.now() - 3_600_000;
    restoreSwarm(saved);
    const recorder = await import('../src/main/session/recorder.js');
    toolContext = { ...toolContext, readOnly: false, caps: { ...DEFAULT_CAPABILITIES, create: true, edit: true, command: true } };
    const wait = vi.spyOn(recorder, 'awaitFreshCallOrigin');
    try {
      const requestId = 'wfr_parked_late_' + tool;
      const pending = ordinaryWithRequestId(requestId, tool, tool === 'exec_command'
        ? { cmd: 'echo probe', workdir: '/anything' } : { patch: '*** Begin Patch\n*** End Patch' });
      await vi.waitFor(() => expect(wait).toHaveBeenCalled(), { interval: 5, timeout: 5_000 });
      expect(wait.mock.calls[0]![2]).toBe(recorder.evidenceWindow(15_000));
      await new Promise(resolve => setTimeout(resolve, 300));
      await recordChatObservations('c-worker-1', [{
        kind: 'tool_evidence', time: Date.now(), turnId: 't-late-terminal',
        calls: [{ messageId: 'm-late-terminal', tool, order: 0, answered: false, requestId }]
      }]);
      expect(textOfReply(await pending)).toContain('WORKER_CONTEXT_LIMITED');
    } finally { wait.mockRestore(); await setEnabled(true); }
  });

  it('waits for late exact identity while dormant worker histories exist, then revives that worker', async () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'sleep before late evidence');
    expect(releaseQuiescentRun()).toBe(true);

    const requestId = 'wfr_dormant_worker_late';
    const pending = ordinaryWithRequestId(requestId, 'read', { paths: ['/anything'] });
    // Initial cheap correlation has already had a chance to miss. Deliver the exact page mate
    // while the kernel is in its dormant-worker evidence window.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await recordChatObservations('c-worker-1', [
      { kind: 'turn_start', time: Date.now(), turnId: 't-dormant-late' },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId: 't-dormant-late',
        calls: [{ messageId: 'm-dormant-late', tool: 'read', order: 0, answered: false, requestId }]
      }
    ]);
    // The exact worker is still calling, so it never stopped: no other prime owns the slot,
    // and the call takes its family out of parking and the worker out of sleep. On 2026-09-01
    // six workers were refused WORKER_SLEEPING mid-turn here for being the last to "finish".
    const text = textOfReply(await pending);
    expect(text).not.toContain('WORKER_SLEEPING');
    expect(swarmRunning()).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('active');
  });

  it('recovers a dormant ceiling-silenced worker only from the exact retained request turn', async () => {
    startSwarm(1);
    startWorker('worker-1');
    const requestId = 'wfr_ceiling_same_turn';
    const turnId = 't-ceiling-same-turn';
    await recordChatObservations('c-worker-1', [
      { kind: 'turn_start', time: Date.now(), turnId },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId,
        calls: [{ messageId: 'm-ceiling-same-turn', tool: 'read', order: 0, answered: false, requestId }]
      }
    ]);
    expect(textOfReply(await ordinaryWithRequestId(requestId, 'read', { paths: ['/anything'] }))).toMatch(REFUSED_ON_ROOTS);
    const session = await findSessionByConversation('c-worker-1', { requireUnique: true });
    const cutoff = await requestTurnOwnershipCutoff(session!.id, 'c-worker-1');

    fillContext('c-worker-1');
    sleepSilentWorkers(
      Date.now() + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => turnId,
      () => cutoff
    );
    expect(releaseQuiescentRun()).toBe(true);
    expect(silentCeilingRecoveryTurn('c-worker-1')).toBe(turnId);

    const late = textOfReply(await ordinaryWithRequestId(requestId, 'read', { paths: ['/anything'] }));
    expect(late).not.toContain('WORKER_CONTEXT_LIMITED');
    expect(late).toMatch(REFUSED_ON_ROOTS);
    expect(swarmRunning()).toBe(true);
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'active',
      silenceRecoveryTurnId: null
    });
  });

  it('refuses a new post-sleep turn in the same ceiling worker conversation', async () => {
    startSwarm(1);
    startWorker('worker-1');
    const oldRequestId = 'wfr_ceiling_old_turn';
    const oldTurnId = 't-ceiling-old-turn';
    await recordChatObservations('c-worker-1', [
      { kind: 'turn_start', time: Date.now(), turnId: oldTurnId },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId: oldTurnId,
        calls: [{ messageId: 'm-ceiling-old-turn', tool: 'read', order: 0, answered: false, requestId: oldRequestId }]
      }
    ]);
    await ordinaryWithRequestId(oldRequestId, 'read', { paths: ['/anything'] });
    const session = await findSessionByConversation('c-worker-1', { requireUnique: true });
    const cutoff = await requestTurnOwnershipCutoff(session!.id, 'c-worker-1');
    fillContext('c-worker-1');
    sleepSilentWorkers(
      Date.now() + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => oldTurnId,
      () => cutoff
    );
    expect(releaseQuiescentRun()).toBe(true);

    const newRequestId = 'wfr_ceiling_new_turn';
    await recordChatObservations('c-worker-1', [
      { kind: 'turn_start', time: Date.now() + 1, turnId: 't-ceiling-new-turn' },
      {
        kind: 'tool_evidence',
        time: Date.now() + 1,
        turnId: 't-ceiling-new-turn',
        calls: [{ messageId: 'm-ceiling-new-turn', tool: 'read', order: 0, answered: false, requestId: newRequestId }]
      }
    ]);
    const refused = textOfReply(await ordinaryWithRequestId(newRequestId, 'read', { paths: ['/anything'] }));
    expect(refused).toContain('WORKER_CONTEXT_LIMITED');
    expect(refused).toContain('Nothing was run');
    expect(swarmRunning()).toBe(false);
    expect(silentCeilingRecoveryTurn('c-worker-1')).toBe(oldTurnId);
  });

  it('refuses ordinary tools from a null-marker ceiling park', async () => {
    startSwarm(1);
    startWorker('worker-1');
    fillContext('c-worker-1');
    sleepSilentWorkers(
      Date.now() + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => null
    );
    expect(releaseQuiescentRun()).toBe(true);

    const requestId = 'wfr_ceiling_null_marker_new';
    await recordChatObservations('c-worker-1', [{
      kind: 'tool_evidence',
      time: Date.now() + 1,
      turnId: 't-ceiling-null-marker-new',
      calls: [{ messageId: 'm-ceiling-null-marker-new', tool: 'read', order: 0, answered: false, requestId }]
    }]);
    const refused = textOfReply(await ordinaryWithRequestId(requestId, 'read', { paths: ['/anything'] }));
    expect(refused).toContain('WORKER_CONTEXT_LIMITED');
    expect(refused).toContain('Nothing was run');
    expect(refused).toContain('No complete pre-park request/turn recovery proof was retained');
    expect(swarmRunning()).toBe(false);
  });

  it('does not let post-park request attribution manufacture same-old-turn authority', async () => {
    startSwarm(1);
    startWorker('worker-1');
    const oldRequestId = 'wfr_ceiling_cutoff_old';
    const oldTurnId = 't-ceiling-cutoff-old';
    await recordChatObservations('c-worker-1', [
      { kind: 'turn_start', time: Date.now(), turnId: oldTurnId },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId: oldTurnId,
        calls: [{ messageId: 'm-ceiling-cutoff-old', tool: 'read', order: 0, answered: false, requestId: oldRequestId }]
      }
    ]);
    await ordinaryWithRequestId(oldRequestId, 'read', { paths: ['/anything'] });
    const session = await findSessionByConversation('c-worker-1', { requireUnique: true });
    const cutoff = await requestTurnOwnershipCutoff(session!.id, 'c-worker-1');
    fillContext('c-worker-1');
    sleepSilentWorkers(
      Date.now() + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => oldTurnId,
      () => cutoff
    );
    expect(releaseQuiescentRun()).toBe(true);

    const newRequestId = 'wfr_ceiling_cutoff_new';
    await recordChatObservations('c-worker-1', [
      { kind: 'user_message', time: Date.now() + 1, messageId: 'new-question-without-turn-start', text: 'new task' },
      {
        kind: 'tool_evidence',
        time: Date.now() + 2,
        turnId: oldTurnId,
        calls: [{ messageId: 'm-ceiling-cutoff-new', tool: 'read', order: 0, answered: false, requestId: newRequestId }]
      }
    ]);

    const first = textOfReply(await ordinaryWithRequestId(newRequestId, 'read', { paths: ['/anything'] }));
    const second = textOfReply(await ordinaryWithRequestId(newRequestId, 'read', { paths: ['/anything'] }));
    expect(first).toContain('WORKER_CONTEXT_LIMITED');
    expect(second).toContain('WORKER_CONTEXT_LIMITED');
    expect(first).toContain('Nothing was run');
    expect(second).toContain('Nothing was run');
    expect(swarmRunning()).toBe(false);
    expect(silentCeilingRecoveryTurn('c-worker-1')).toBe(oldTurnId);
  });

  it('refuses agents finish from a new post-sleep turn instead of treating it as a lost finish retry', async () => {
    startSwarm(1);
    startWorker('worker-1');
    const oldRequestId = 'wfr_ceiling_finish_old';
    const oldTurnId = 't-ceiling-finish-old';
    await recordChatObservations('c-worker-1', [
      { kind: 'turn_start', time: Date.now(), turnId: oldTurnId },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId: oldTurnId,
        calls: [{ messageId: 'm-ceiling-finish-old', tool: 'read', order: 0, answered: false, requestId: oldRequestId }]
      }
    ]);
    await ordinaryWithRequestId(oldRequestId, 'read', { paths: ['/anything'] });
    const session = await findSessionByConversation('c-worker-1', { requireUnique: true });
    const cutoff = await requestTurnOwnershipCutoff(session!.id, 'c-worker-1');
    fillContext('c-worker-1');
    sleepSilentWorkers(
      Date.now() + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => oldTurnId,
      () => cutoff
    );
    expect(releaseQuiescentRun()).toBe(true);

    const newRequestId = 'wfr_ceiling_finish_new';
    await recordChatObservations('c-worker-1', [
      { kind: 'turn_start', time: Date.now() + 1, turnId: 't-ceiling-finish-new' },
      {
        kind: 'tool_evidence',
        time: Date.now() + 1,
        turnId: 't-ceiling-finish-new',
        calls: [{ messageId: 'm-ceiling-finish-new', tool: 'agents', order: 0, answered: false, requestId: newRequestId }]
      }
    ]);
    const refused = await agentsWithRequestId(newRequestId, 'finish', { result: 'wrong turn must not finish' });
    expect(refused).toContain('WORKER_CONTEXT_LIMITED');
    expect(refused).toContain('Nothing was run');
    expect(silentCeilingRecoveryTurn('c-worker-1')).toBe(oldTurnId);
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'sleeping',
      revivable: false,
      silenceRecoveryTurnId: oldTurnId
    });
  });

  it('accepts agents finish from the exact pre-park ceiling turn', async () => {
    startSwarm(1);
    startWorker('worker-1');
    const requestId = 'wfr_ceiling_finish_same';
    const turnId = 't-ceiling-finish-same';
    await recordChatObservations('c-worker-1', [
      { kind: 'turn_start', time: Date.now(), turnId },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId,
        calls: [{ messageId: 'm-ceiling-finish-same', tool: 'read', order: 0, answered: false, requestId }]
      }
    ]);
    await ordinaryWithRequestId(requestId, 'read', { paths: ['/anything'] });
    const session = await findSessionByConversation('c-worker-1', { requireUnique: true });
    const cutoff = await requestTurnOwnershipCutoff(session!.id, 'c-worker-1');
    fillContext('c-worker-1');
    sleepSilentWorkers(
      Date.now() + WORKER_SILENCE_MS + 1,
      undefined,
      () => false,
      () => turnId,
      () => cutoff
    );
    expect(releaseQuiescentRun()).toBe(true);

    const finished = await agentsWithRequestId(requestId, 'finish', { result: 'same old turn done' });
    expect(finished).toMatch(/finished/i);
    expect(finished).not.toContain('WORKER_CONTEXT_LIMITED');
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')).toMatchObject({
      state: 'finished',
      revivable: false,
      silenceParked: false,
      silenceRecoveryTurnId: null
    });
  });

  it('delivers and acknowledges a parked prime inbox by exact conversation without adopting another history', async () => {
    startSwarm(1);
    startWorker('worker-1');

    const finished = await asChat('c-worker-1', 'finish', { result: 'parked-prime-report' });
    expect(finished).toMatch(/reported and is now asleep/i);
    expect(finished).toContain('This acknowledgment does not confirm delivery to the prime');
    expect(finished).not.toContain('The prime agent has your result');
    expect(swarmRunning()).toBe(false);

    const pending = () => snapshotSwarm()!.dormantRuns
      ?.find(family => family.primeConversationId === PRIME_CHAT)
      ?.agents.find(agent => agent.info.id === PRIME_ID)?.queue ?? [];
    expect(pending()).toHaveLength(1);
    expect(pending()[0]).toMatchObject({ offeredAt: null, offers: 0, ackedAt: null });
    const retry = await asChat('c-worker-1', 'finish', { result: 'retry must not replace the original report' });
    expect(retry).toContain('This acknowledgment does not confirm delivery to the prime');
    expect(retry).not.toContain('already has that result');
    expect(pending()).toHaveLength(1);
    expect(pending()[0]).toMatchObject({ offeredAt: null, offers: 0, ackedAt: null });
    expect(pending()[0]!.text).toContain('parked-prime-report');
    expect(pending()[0]!.text).not.toContain('retry must not replace');

    // The final worker report lives in A's dormant prime queue. There is no live agent:prime
    // identity to address here, so delivery must resolve from the exact prime conversation.
    const first = await asChat(PRIME_CHAT, 'status');
    expect(first).toContain('--- 1 message(s) for prime ---');
    expect(first).toContain('parked-prime-report');
    expect(swarmRunning()).toBe(false);

    // Make another prime active with the same friendly `prime`/`worker-1` ids before A proves
    // receipt. Friendly-id recording would now resolve `prime` to B, which is exactly the leak
    // this regression guards against.
    spawn({ workers: [{ task: 'B is the active owner now' }], caller: { conversationId: 'c-prime-b' } });
    await recordChatObservations('c-prime-b', [{ kind: 'turn_start', time: Date.now(), turnId: 'b-active-turn' }]);

    // This authenticated follow-up proves the preceding result arrived and retires that offer.
    // The historical worker/result can still appear in the status table, but the inbox row must
    // not be pushed a second time.
    const second = await asChat(PRIME_CHAT, 'status');
    expect(second).not.toContain('--- 1 message(s) for prime ---');
    expect(swarmRunning()).toBe(true);

    const aSession = await findSessionByConversation(PRIME_CHAT, { requireUnique: true });
    const bSession = await findSessionByConversation('c-prime-b', { requireUnique: true });
    expect(aSession).toBeTruthy();
    expect(bSession).toBeTruthy();
    const aDelivered = (await readRecentEvents(aSession!.id, 50, { kinds: ['agent_message'] })).filter(
      (event) => event.kind === 'agent_message' && event.delivery === 'delivered' && event.message.text.includes('parked-prime-report')
    );
    const bDelivered = (await readRecentEvents(bSession!.id, 50, { kinds: ['agent_message'] })).filter(
      (event) => event.kind === 'agent_message' && event.delivery === 'delivered' && event.message.text.includes('parked-prime-report')
    );
    expect(aDelivered).toHaveLength(1);
    expect(bDelivered).toHaveLength(0);
  });

  it('makes a pending context-ceiling authority change durable before status publishes it', async () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'sleep before the late context measurement');
    expect(releaseQuiescentRun()).toBe(true);

    // Simulate the exact authority edge measureSleepingWorkers can discover from the durable
    // worker session: the parked chat is now over 400k and therefore no longer revivable. Leave
    // that critical revision pending, then prove the read-only status path itself drains it.
    noteAgentContextTokens('c-worker-1', WORKER_CONTEXT_CEILING_TOKENS);
    let written: ReturnType<typeof snapshotSwarm> | undefined;
    onSwarmPersistNow(async (snapshot) => {
      written = snapshot;
    });

    const text = await asChat(PRIME_CHAT, 'status');
    expect(text).toMatch(/worker-1.*finished \(not reusable\)/s);
    expect(text).not.toContain('REUSE FIRST: worker-1');
    const persistedWorker = written?.dormantRuns
      ?.flatMap((history) => history.agents)
      .find((entry) => entry.info.id === 'worker-1' && entry.info.conversationId === 'c-worker-1');
    expect(persistedWorker?.info).toMatchObject({
      state: 'finished',
      revivable: false,
      contextTokens: WORKER_CONTEXT_CEILING_TOKENS
    });
  });

  it('refuses a control call it cannot place at all, and says where to look', async () => {
    startSwarm(1);
    // No page evidence: this call could have come from anywhere, so it is not treated as a
    // stranger and it is certainly not given a credential to carry instead.
    const text = await agents('status');
    expect(text).toContain('WORKER_IDENTITY_LOST');
    expect(text).toMatch(/No agent operation was performed/);
    expect(text).not.toContain('worker-1');
  });

  it('uses the inbound HTTP request id instead of stealing a worker’s earlier agents evidence', async () => {
    startSwarm(1);
    expect(bindConversation('worker-1', 'c-worker-1')).toBe(true);
    const now = Date.now();

    // The worker has an unclaimed agents request visible first. Before the HTTP-id hardening,
    // callerNow() saw this while the prime page was one poll late and authenticated the prime
    // call as worker-1, producing the live "An agent cannot message itself" failure.
    await recordChatObservations('c-worker-1', [
      { kind: 'turn_start', time: now, turnId: 'worker-stale' },
      {
        kind: 'tool_evidence',
        time: now,
        turnId: 'worker-stale',
        calls: [
          {
            messageId: 'worker-stale-agents',
            tool: 'agents',
            order: 0,
            answered: false,
            requestId: 'wfr_worker_stale',
            createTime: now / 1000
          }
        ]
      }
    ]);

    const pending = agentsWithRequestId('wfr_prime_current', 'message', {
      to: 'worker-1',
      text: 'prime correction'
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    await recordChatObservations(PRIME_CHAT, [
      { kind: 'turn_start', time: now + 80, turnId: 'prime-current' },
      {
        kind: 'tool_evidence',
        time: now + 80,
        turnId: 'prime-current',
        calls: [
          {
            messageId: 'prime-current-agents',
            tool: 'agents',
            order: 0,
            answered: false,
            requestId: 'wfr_prime_current',
            createTime: (now + 80) / 1000
          }
        ]
      }
    ]);

    const text = await pending;
    expect(text).toContain('Queued for worker-1');
    expect(text).not.toContain('cannot message itself');
    expect(pendingCount('worker-1')).toBe(1);
  });

  it('publishes no message when its durable acceptance barrier fails, and a retry queues exactly one', async () => {
    startSwarm(1);
    const snapshots: Array<ReturnType<typeof snapshotSwarm>> = [];
    onSwarmPersist(() => snapshots.push(snapshotSwarm()));
    let fail = true;
    onSwarmPersistNow(async () => {
      if (fail) {
        fail = false;
        throw new Error('injected disk barrier failure');
      }
    });

    const failed = await asChat(PRIME_CHAT, 'message', { to: 'worker-1', text: 'check the parser' });
    expect(failed).toMatch(/durable (?:acceptance )?barrier|nothing was queued/i);
    // The staged queue entry was never visible to the worker while the write was in flight,
    // and rollback removed it before the failed call returned.
    expect(pendingCount('worker-1')).toBe(0);
    expect(offerMessages('worker-1')).toEqual([]);
    expect(swarmRunning()).toBe(true);
    expect(swarmState().agents.find((entry) => entry.id === 'worker-1')).toMatchObject({ pending: 0 });
    const afterFailure = snapshotSwarm();
    expect(afterFailure).not.toBeNull();
    expect(afterFailure?.agents.find((entry) => entry.info.id === 'worker-1')?.queue ?? []).toEqual([]);
    // rollback is itself a critical mutation and therefore emits a newer safe snapshot. This
    // supersedes durable.ts's retained failed generation instead of letting it resurrect the
    // rejected message later.
    // The injected failure can now be consumed by the earlier context/revival measurement
    // barrier, before message staging exists at all. In that case no rollback snapshot is
    // necessary. If any debounced snapshots were published, none may contain the rejected row.
    expect(
      snapshots.every(
        (snapshot) => snapshot?.agents.find((entry) => entry.info.id === 'worker-1')?.queue.length !== 1
      )
    ).toBe(true);

    const retried = await asChat(PRIME_CHAT, 'message', { to: 'worker-1', text: 'check the parser' });
    expect(retried).toContain('Queued for worker-1');
    expect(pendingCount('worker-1')).toBe(1);
    expect(offerMessages('worker-1').map((message) => message.text)).toEqual(['check the parser']);
  });

  it('publishes no worker finish or prime report when its durable acceptance barrier fails', async () => {
    startSwarm(1);
    expect(bindConversation('worker-1', 'c-worker-1')).toBe(true);
    let fail = true;
    onSwarmPersistNow(async () => {
      if (fail) {
        fail = false;
        throw new Error('injected finish durability failure');
      }
    });

    const failed = await asChat('c-worker-1', 'finish', { result: 'finished the audit' });
    expect(failed).toMatch(/durable acceptance barrier|nothing was published|finish durability failure/i);
    // Old finish mutated the worker and queued its report before awaiting the disk barrier, so
    // the worker became terminal and a concurrent prime call could consume a result whose own
    // caller was being told to retry. A failed acceptance must leave no live trace instead.
    expect(swarmState().agents.find((agent) => agent.id === 'worker-1')?.state).toBe('active');
    expect(pendingCount(PRIME_ID)).toBe(0);
    expect(offerMessages(PRIME_ID)).toEqual([]);

    const retried = await asChat('c-worker-1', 'finish', { result: 'finished the audit' });
    expect(retried).toMatch(/reported and is now asleep/i);
    expect(swarmRunning()).toBe(false);
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')?.state).toBe('sleeping');
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === PRIME_ID)?.pending).toBe(1);
    expect(offerMessagesForConversation(PRIME_CHAT)?.messages).toHaveLength(1);
  });

  it('carries a worker through message and finish on its conversation alone', async () => {
    startSwarm(1);
    // The extension reports the chat it opened, exactly as it does in production. That is
    // the whole of the worker's startup: no join, no key, nothing typed by the model.
    expect(bindConversation('worker-1', 'c-worker-1')).toBe(true);

    const sent = await asChat('c-worker-1', 'message', { to: PRIME_ID, text: 'the parser is the problem' });
    expect(sent).toContain('Queued for prime');
    expect(pendingCount(PRIME_ID)).toBe(1);

    const finished = await asChat('c-worker-1', 'finish', { result: 'fixed the parser' });
    expect(finished).toMatch(/reported and is now asleep/i);
    expect(swarmRunning()).toBe(false);
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')?.state).toBe('sleeping');
  });

  it('does not tell the prime a worker missed a message that the finish call itself confirms', async () => {
    startSwarm(1);
    bindConversation('worker-1', 'c-worker-1');
    sendMessage(prime, 'worker-1', 'include the parser edge case in your final result');

    // This result offers the instruction. It stays pending until the worker's *next* exact
    // call, because that next call is the broker's evidence that this result reached ChatGPT.
    const offered = await asChat('c-worker-1', 'status');
    expect(offered).toContain('include the parser edge case');
    expect(pendingCount('worker-1')).toBe(1);

    // The next call happens to be finish. Kernel acknowledgement runs after the handler so the
    // old finish planner still saw the offered row as unacked and wrote a false warning into the
    // final report, even though this exact call immediately marks that same row delivered.
    await asChat('c-worker-1', 'finish', { result: 'parser edge case included' });
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')?.pending).toBe(0);
    const report = offerMessagesForConversation(PRIME_CHAT)?.messages.find((message) =>
      message.text.includes('[worker-1 reported]')
    );
    expect(report?.text).toContain('parser edge case included');
    expect(report?.text).not.toContain('ended without ever confirming');
  });

  it('does not call a message unread when it arrived after the worker\'s last step and is still queued for it (#551)', async () => {
    startSwarm(1);
    bindConversation('worker-1', 'c-worker-1');
    // Live 2.1.17 trace: the prime queued the next assignment while the worker was finishing the
    // previous one. The report said the worker "ended without ever confirming" it, and a
    // millisecond later the app woke the worker to deliver exactly that message.
    sendMessage(prime, 'worker-1', 'second assignment: run the canary again');
    await asChat('c-worker-1', 'finish', { result: 'first assignment done' });
    const report = offerMessagesForConversation(PRIME_CHAT)?.messages.find((message) =>
      message.text.includes('[worker-1 reported]')
    );
    expect(report?.text).toContain('first assignment done');
    expect(report?.text).not.toContain('ended without ever confirming');
    expect(report?.text).not.toContain('may not have read');
    expect(report?.text).toContain('still queued for it');
    // And it really is: the unread assignment waits for the worker instead of being dropped.
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')?.pending).toBe(1);
  });

  it('tells the prime how much worker capacity the report just freed, and that the worker is reusable', async () => {
    // A worker that reports is capacity coming back, and the prime is the only party that can
    // spend it. The final report used to end at the result, so "finished" read as an ending
    // and remaining work sat unspawned. The count is what makes it actionable: it has to be
    // the slots free *after* this worker stops, not the whole limit. And the slot is not the
    // only thing coming back — the worker itself is, in the chat it already has.
    startSwarm(2);
    bindConversation('worker-1', 'c-worker-1');
    bindConversation('worker-2', 'c-worker-2');

    const workerResult = await asChat('c-worker-1', 'finish', { result: 'first half done' });
    expect(workerResult).toContain('remains reusable');
    expect(workerResult).toContain('wake this same chat with agents action=message before spawning a replacement');
    const report = offerMessagesForConversation(PRIME_CHAT)?.messages.find((message) =>
      message.text.includes('[worker-1 reported]')
    );
    // worker-2 is still live against a limit of 3, so two slots are free — not three.
    expect(report?.text).toContain('2 of 3 worker slots are free');
    expect(report?.text).toContain('worker-1 sleeping');
    expect(report?.text).toContain('Reuse first: agents action=message to="worker-1"');
    expect(report?.text).toContain('Spawn only when no sleeping worker is suitable');
    expect(report?.text).not.toContain('cannot be reused');

    const status = await asChat(PRIME_CHAT, 'status');
    expect(status).toContain('worker-1  worker  sleeping (reusable; wake with action=message)');
    expect(status).toContain('REUSE FIRST: worker-1');
    expect(status).toContain('For related follow-up work, do this before action=spawn');

    // With the last worker asleep the whole limit is free, and the singular reads correctly.
    await asChat('c-worker-2', 'finish', { result: 'second half done' });
    const last = offerMessagesForConversation(PRIME_CHAT)?.messages.find((message) =>
      message.text.includes('[worker-2 reported]')
    );
    expect(last?.text).toContain('3 of 3 worker slots are free');
  });

  it('tells the prime which workers wait for the user to answer a tool approval', async () => {
    // VM, 2026-10-17: both workers stopped at ChatGPT's own "allow this app?" card for their
    // report. The status table still said "active", so the prime decided the runtime was the
    // bottleneck instead of telling the person a click was needed.
    const { noteApprovalCard, resetApprovalWaits } = await import('../src/main/approval-wait.js');
    resetApprovalWaits();
    startSwarm(2);
    bindConversation('worker-1', 'c-worker-1');
    bindConversation('worker-2', 'c-worker-2');
    const deps = { log: () => undefined, record: async () => null, notify: () => undefined } as never;
    await noteApprovalCard('c-worker-1', true, null, deps);
    const status = await asChat(PRIME_CHAT, 'status');
    expect(status).toMatch(/worker-1 {2}worker {2}\S+.*needs the user to answer a tool approval in its chat/);
    expect(status).not.toMatch(/worker-2 .*tool approval/);
    expect(status).toContain('worker-1 waits for the user to allow or deny a tool call in its own chat');
    await noteApprovalCard('c-worker-1', false, null, deps);
    expect(await asChat(PRIME_CHAT, 'status')).not.toContain('tool approval');
    resetApprovalWaits();
  });

  it('tells the prime a worker is gone for good only once its own chat is full', async () => {
    startSwarm(1);
    bindConversation('worker-1', 'c-worker-1');
    fillContext('c-worker-1');

    const workerResult = await asChat('c-worker-1', 'finish', { result: 'all of it done' });
    expect(workerResult).toContain('reached its context limit');
    expect(workerResult).toContain('This acknowledgment does not confirm delivery to the prime');
    expect(workerResult).not.toContain('The prime agent has your result');
    expect(workerResult).not.toContain('remains reusable');
    const report = offerMessagesForConversation(PRIME_CHAT)?.messages.find((message) =>
      message.text.includes('[worker-1 finished]')
    );
    expect(report?.text).toContain('context limit');
    expect(report?.text).toContain('Spawn a new worker');
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')?.revivable).toBe(false);
  });

  it('carries a wake label through the MCP schema, in a message batch only', async () => {
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');
    const message = { to: 'worker-1', text: 'review the new task', label: 'Review' };
    // The single to+text form has no label (it keeps the agents schema within its budget).
    expect(await asChat(PRIME_CHAT, 'message', message)).toMatch(/input validation|unrecognized key/i);
    const result = await asChat(PRIME_CHAT, 'message', { messages: [message] });
    expect(result).toContain('Waking worker-1');
    expect(statusForCaller(prime).state.agents.find(agent => agent.id === 'worker-1')?.label).toBe('Review');
  });

  it('cannot be spoofed by naming an agent in the arguments', async () => {
    startSwarm(1);
    bindConversation('worker-1', 'c-worker-1');
    const spoofed = await asChat('c-outsider', 'message', { agent: 'worker-1', to: PRIME_ID, text: 'spoof' });
    // The live schema now rejects the retired `agent` field before broker identity runs. That
    // is stronger than the old AGENTS_BUSY path: caller-controlled identity is not even a
    // syntactically valid request anymore. Keep the broker invariant below as the real outcome.
    expect(spoofed).toMatch(/input validation|unrecognized key|AGENTS_BUSY|unknown/i);
    expect(pendingCount(PRIME_ID)).toBe(0);
  });

  it('pushes waiting messages onto a worker result and acknowledges them on the next call', async () => {
    startSwarm(1);
    bindConversation('worker-1', 'c-worker-1');

    sendMessage(prime, 'worker-1', 'stop and check the parser first');
    const withMessage = await asChat('c-worker-1', 'status');
    expect(withMessage).toContain('stop and check the parser first');

    // The next placed call is what retires it, so a lost result is re-offered.
    const after = await asChat('c-worker-1', 'status');
    expect(after).not.toContain('stop and check the parser first');
    expect(pendingCount('worker-1')).toBe(0);
  });

  it('does not let an MCP call already in flight across a browser revival ACK consume or repeat the wake text', async () => {
    startSwarm(1);
    bindConversation('worker-1', 'c-worker-1');
    finishAgent({ conversationId: 'c-worker-1' }, 'first piece done');
    stageMessages(prime, [{ to: 'worker-1', text: 'wake text belongs to the browser user turn' }]).commit();
    const revival = pendingWorkerRevivals()[0]!;
    expect(claimWorkerRevival('worker-1', 'c-worker-1')).toBe(true);

    // Re-open this test's MCP endpoint with one real command tool so the handler can remain in
    // flight while the browser ACK lands. The exact request-id evidence is recorded *before*
    // the request, which is also a real ordering supported by ChatGPT's connector renderer.
    await endpoint.stop();
    endpoint = await startMcpServer(() => ({
      roots: [{ name: 'probe', path: dir }],
      caps: { ...DEFAULT_CAPABILITIES, command: true },
      readOnly: false,
      sessionTools: false,
      agentTools: true
    }));
    const requestId = `wfr_exec_held_${++evidenceSeq}`;
    await recordChatObservations('c-worker-1', [
      { kind: 'turn_start', time: Date.now(), turnId: `t-held-${evidenceSeq}` },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId: `t-held-${evidenceSeq}`,
        calls: [{ messageId: `m-held-${evidenceSeq}`, tool: 'exec_command', order: 0, answered: false, requestId }]
      }
    ]);

    const started = Date.now();
    // The default shell and Node, not a named Windows PowerShell 5.1: on Windows CI that shell, with
    // the runner's profile, sometimes printed nothing for the whole 30 s yield (3.3 s when it did not).
    const heldCommand = `node -e "setTimeout(() => console.log('held-call-done'), 1000)"`;
    const pending = post(
      {
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/call',
        params: {
          name: 'exec_command',
          arguments: {
            cmd: heldCommand,
            workdir: dir,
            yield_time_ms: 30_000
          }
        }
      },
      { 'x-request-id': `${requestId}/relay` }
    );
    await waitForRunningToolCall();
    expect(runningToolCalls('c-worker-1')).toBeGreaterThan(0);

    expect(noteWorkerRevived('worker-1', 'c-worker-1', revival.messageIds)).toBe(true);
    const offeredAt = snapshotSwarm()!.agents.find((entry) => entry.info.id === 'worker-1')!.queue[0]!.offeredAt!;
    expect(offeredAt).toBeGreaterThanOrEqual(started);

    const reply = await pending;
    const text = ((reply.result?.content ?? []) as Array<{ text?: string }>).map((part) => part.text ?? '').join('\n');
    expect(text).toContain('held-call-done');
    expect(text).not.toContain('wake text belongs to the browser user turn');
    // This call began before the browser offered the real user message, so completing later is
    // not evidence that it saw that message. The row remains pending but is non-reofferable.
    expect(pendingCount('worker-1')).toBe(1);
    expect(offerMessages('worker-1')).toEqual([]);

    // The next authenticated call really did begin after the user-message delivery and may
    // retire it. It still must not repeat those words through its own result.
    const later = await asChat('c-worker-1', 'status');
    expect(later).not.toContain('wake text belongs to the browser user turn');
    expect(pendingCount('worker-1')).toBe(0);
  }, 45_000);

  it('keeps a terminal worker tombstone only for finish retry and re-offers the lost finish inbox', async () => {
    startSwarm(1);
    bindConversation('worker-1', 'c-worker-1');
    sendMessage(prime, 'worker-1', 'check the parser before you stop');
    // A tombstone is only ever a worker that ended for good; anything else sleeps and is
    // welcome back on its own next call.
    fillContext('c-worker-1');

    // The message is first offered on the finish result. If that result is lost, another
    // finish call is not evidence that the worker saw it and must not ACK it.
    const first = await asChat('c-worker-1', 'finish', { result: 'done' });
    expect(first).toContain('check the parser before you stop');
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')?.pending).toBe(1);

    const retry = await asChat('c-worker-1', 'finish', { result: 'done, retry after lost result' });
    expect(retry).toMatch(/already finished|already.*done/i);
    expect(retry).toContain('check the parser before you stop');
    expect(swarmStateForCaller(prime).agents.find((agent) => agent.id === 'worker-1')?.pending).toBe(1);

    // The tombstone is not general membership. The same terminal chat still cannot use the
    // ordinary agents surface after it has finished.
    const status = await asChat('c-worker-1', 'status');
    expect(status).toMatch(/WORKER_ENDED|AGENTS_BUSY/);
  });

  it('enforces worker-to-worker refusal over the wire', async () => {
    startSwarm(2);
    bindConversation('worker-1', 'c-worker-1');
    bindConversation('worker-2', 'c-worker-2');
    // This regression is about the worker-to-worker policy, not the separate late page-evidence
    // window exercised by asChat(). Give the request its exact browser mate before HTTP so a slow
    // hosted runner cannot turn an unrelated correlation race into WORKER_IDENTITY_LOST.
    const seq = ++evidenceSeq;
    const requestId = `wfr_agents_worker_policy_${seq}`;
    await recordChatObservations('c-worker-1', [
      { kind: 'turn_start', time: Date.now(), turnId: `t-${seq}` },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        turnId: `t-${seq}`,
        calls: [{ messageId: `m-${seq}`, tool: 'agents', order: 0, answered: false, requestId }]
      }
    ]);
    const refused = await agentsWithRequestId(requestId, 'message', { to: 'worker-2', text: 'psst' });
    expect(refused).toMatch(/prime/i);
    expect(pendingCount('worker-2')).toBe(0);
  });

  it('messages several workers in one call, on one identity resolution', async () => {
    startSwarm(2);
    bindConversation('worker-1', 'c-worker-1');
    bindConversation('worker-2', 'c-worker-2');

    const text = await asChat(PRIME_CHAT, 'message', {
      messages: [
        { to: 'worker-1', text: 'ignore the UI' },
        { to: 'worker-2', text: 'check the README too' }
      ]
    });

    expect(text).toContain('worker-1');
    expect(text).toContain('worker-2');
    expect(pendingCount('worker-1')).toBe(1);
    expect(pendingCount('worker-2')).toBe(1);
  });

  it('refuses a message call that spells the same operation both ways at once', async () => {
    startSwarm(1);
    bindConversation('worker-1', 'c-worker-1');

    const text = await asChat(PRIME_CHAT, 'message', {
      to: 'worker-1',
      text: 'one way',
      messages: [{ to: 'worker-1', text: 'the other way' }]
    });

    expect(text).toMatch(/either to\+text or messages/i);
    expect(pendingCount('worker-1')).toBe(0);
  });

  it('asks the send check before a message reaches a worker, and queues nothing when it is held (#1794)', async () => {
    const previous = getConfig();
    await saveConfig({ ...previous, ui: { ...previous.ui, sendCheckUrl: 'http://127.0.0.1:8123/check' } });
    const asked: Array<Record<string, unknown>> = [];
    let allow = false;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(String(init.body)));
      return Response.json(allow ? { allow: true } : { allow: false, reason: 'review first' });
    }));
    try {
      spawn({ caller: prime, workers: [{ task: 'Checked worker' }] });
      const held = await asChat(PRIME_CHAT, 'message', { to: 'worker-1', text: 'Also update the docs' });
      expect(held).toContain("The person's send check held this message to worker-1: review first. Nothing was queued.");
      expect(pendingCount('worker-1')).toBe(0);
      expect(asked).toEqual([expect.objectContaining({ kind: 'worker-message', text: 'Also update the docs', attempt: 1,
        chat: expect.objectContaining({ worker: 'worker-1' }) })]);
      allow = true;
      expect(await asChat(PRIME_CHAT, 'message', { to: 'worker-1', text: 'Also update the docs' })).toContain('Queued for worker-1');
      expect(pendingCount('worker-1')).toBe(1);
      // A worker's report to its prime is not a send the app makes to a worker.
      const before = asked.length;
      await asChat(PRIME_CHAT, 'status');
      expect(asked).toHaveLength(before);
    } finally {
      vi.unstubAllGlobals();
      await saveConfig(previous);
    }
  });

  it('names no session to the send check when the prime chat is current on two sessions (CodeRabbit)', async () => {
    const previous = getConfig();
    await saveConfig({ ...previous, ui: { ...previous.ui, sendCheckUrl: 'http://127.0.0.1:8123/check' } });
    const asked: Array<Record<string, any>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(String(init.body)));
      return Response.json({ allow: false, reason: 'review first' });
    }));
    try {
      await createSession({ conversationId: PRIME_CHAT });
      await createSession({ conversationId: PRIME_CHAT });
      spawn({ caller: prime, workers: [{ task: 'Checked worker' }] });
      await asChat(PRIME_CHAT, 'message', { to: 'worker-1', text: 'Also update the docs' });
      expect(asked).toEqual([expect.objectContaining({ kind: 'worker-message', chat: expect.objectContaining({ session: null, project: null }) })]);
    } finally {
      vi.unstubAllGlobals();
      await saveConfig(previous);
    }
  });

  it('lets existing primes exchange messages by explicit run address without exposing foreign workers', async () => {
    const primeB: Caller = { conversationId: 'mcp-peer-prime-b' };
    const a = spawn({ caller: prime, workers: [{ task: 'A worker' }] });
    const b = spawn({ caller: primeB, workers: [{ task: 'B worker' }] });
    expect(bindConversation('worker-1', 'mcp-peer-worker-a', a.runId)).toBe(true);

    const sent = await structuredAsChat(PRIME_CHAT, 'message', {
      target_run_id: b.runId,
      text: 'B, audit the parser lane'
    });
    expect(sent).toMatchObject({
      action: 'message',
      run_id: a.runId,
      target_run_id: b.runId,
      queued: [{ to: PRIME_ID }]
    });

    const received = await asChat(primeB.conversationId!, 'status');
    expect(received).toContain('B, audit the parser lane');
    expect(received).toContain(`source_run_id=${a.runId}`);
    expect(received).not.toContain('mcp-peer-worker-a');

    const reply = await asChat(primeB.conversationId!, 'message', {
      target_run_id: a.runId,
      text: 'A, parser lane is covered'
    });
    expect(reply).toContain(b.runId);
    const bSession = await findSessionByConversation(primeB.conversationId!);
    const delivered = bSession
      ? (await readRecentEvents(bSession.id, 50, { kinds: ['agent_message'] })).filter(
          event => event.kind === 'agent_message' && event.delivery === 'delivered' && event.message.text === 'B, audit the parser lane'
        )
      : [];
    expect(delivered).toEqual([expect.objectContaining({ fromRunId: a.runId })]);
    const returned = await asChat(PRIME_CHAT, 'status');
    expect(returned).toContain('A, parser lane is covered');
    expect(returned).toContain(`source_run_id=${b.runId}`);

    const refused = await asChat('mcp-peer-worker-a', 'message', {
      target_run_id: b.runId,
      text: 'worker bypass'
    });
    expect(refused).toMatch(/only a prime/i);

    const foreignWorker = await asChat(PRIME_CHAT, 'message', {
      target_run_id: b.runId,
      to: 'worker-1',
      text: 'reach through to B worker'
    });
    expect(foreignWorker).toMatch(/destination prime/i);
  });

  it('rolls back a cross-prime message on a failed durable write and accepts exactly one retry', async () => {
    const peer = { conversationId: 'mcp-peer-durability' };
    spawn({ caller: prime, workers: [{ task: 'A worker' }] });
    const b = spawn({ caller: peer, workers: [{ task: 'B worker' }] });
    onSwarmPersistNow(async () => { throw new Error('injected peer write failure'); });

    const failed = await asChat(PRIME_CHAT, 'message', { target_run_id: b.runId, text: 'audit parser' });
    expect(failed).toContain('Nothing was queued; retry the same message request. (injected peer write failure)');
    expect(offerMessagesForConversation(peer.conversationId)?.messages).toEqual([]);
    expect(snapshotSwarm()?.activeRuns?.find(run => run.runId === b.runId)
      ?.agents.find(agent => agent.info.id === PRIME_ID)?.queue).toEqual([]);

    onSwarmPersistNow(async () => undefined);
    const retried = await asChat(PRIME_CHAT, 'message', { target_run_id: b.runId, text: 'audit parser' });
    expect(retried).toContain(`Queued for prime family ${b.runId}`);
    expect(offerMessagesForConversation(peer.conversationId)?.messages.map(message => message.text)).toEqual(['audit parser']);
  });

  it('refuses a cross-prime message if its destination disappears during the durable write', async () => {
    spawn({ caller: prime, workers: [{ task: 'A worker' }] });
    const b = spawn({ caller: { conversationId: 'mcp-peer-retired' }, workers: [{ task: 'B worker' }] });
    onSwarmPersistNow(async () => { clearAgent(PRIME_ID, b.runId); });

    const failed = await asChat(PRIME_CHAT, 'message', { target_run_id: b.runId, text: 'late handoff' });
    expect(failed).toContain('TARGET_RUN_UNAVAILABLE: the destination prime family changed before acceptance. Nothing was queued.');
    expect(currentRunId('mcp-peer-retired')).toBeNull();
    expect(swarmStateForCaller(prime).agents.find(agent => agent.id === PRIME_ID)?.pending).toBe(0);
  });

  it('keeps an unacknowledged cross-prime reply address valid across more than eight source incarnations', async () => {
    const primeB: Caller = { conversationId: 'mcp-peer-reply-prime-b' };
    const a = spawn({ caller: prime, workers: [{ task: 'A worker' }] });
    const b = spawn({ caller: primeB, workers: [{ task: 'B worker' }] });
    expect(bindConversation('worker-1', 'mcp-peer-reply-worker-a', a.runId)).toBe(true);

    const sent = await asChat(PRIME_CHAT, 'message', {
      target_run_id: b.runId,
      text: 'B, hold this reply route while A sleeps'
    });
    expect(sent).toContain(`target_run_id=${a.runId}`);

    // B has seen A's source_run_id, but has not made the next authenticated call that ACKs
    // this result yet. A can legitimately sleep and wake repeatedly in the meantime.
    const received = await asChat(primeB.conversationId!, 'status');
    expect(received).toContain(`source_run_id=${a.runId}`);
    finishAgent({ conversationId: 'mcp-peer-reply-worker-a' }, 'A sleeps');
    expect(releaseQuiescentRun({}, a.runId)).toBe(true);

    let currentA = a.runId;
    for (let incarnation = 0; incarnation < 12; incarnation += 1) {
      expect(reactivateDormantRunForConversation('mcp-peer-reply-worker-a')).toBe(true);
      const nextA = currentRunId(PRIME_CHAT)!;
      expect(nextA).not.toBe(currentA);
      expect(releaseQuiescentRun({}, nextA)).toBe(true);
      currentA = nextA;
    }
    const parkedA = snapshotSwarm()!.dormantRuns!.find(run => run.primeConversationId === PRIME_CHAT)!;
    expect(parkedA.formerRunIds).toHaveLength(9);
    expect(parkedA.formerRunIds?.[0]).toBe(a.runId);

    // This is B's next authenticated call, so the kernel ACKs the previously offered row before
    // dispatching the reply. The source_run_id printed in that row must still be a valid address.
    const reply = await asChat(primeB.conversationId!, 'message', {
      target_run_id: a.runId,
      text: 'A, the delayed peer reply still routes'
    });
    expect(reply).toContain('Queued for prime family');

    const returned = await asChat(PRIME_CHAT, 'status');
    expect(returned).toContain('A, the delayed peer reply still routes');
  });

  it('carries the run and every agent in machine-readable form beside the prose', async () => {
    startSwarm(1);
    bindConversation('worker-1', 'c-worker-1');

    const structured = await structuredAsChat(PRIME_CHAT, 'status');
    expect(structured.action).toBe('status');
    expect(structured.self).toBe(PRIME_ID);
    expect(structured.run_id).toBeTypeOf('string');
    const worker = (structured.agents as Array<Record<string, unknown>>).find((agent) => agent.id === 'worker-1');
    expect(worker).toMatchObject({ id: 'worker-1', role: 'worker', state: 'active' });
  });
});

/**
 * The worker wait a Goal/Loop chat opts into, as the one module that owns worker state.
 *
 * A prime that delegated half its task is not finished with it: its workers report back into
 * the same conversation, so deciding the next step while they run reads a context that is about
 * to change. The predicate is the whole rule — the bridge's pickup tree and the finish tool both
 * ask this same function — so what is asserted here is the boundary itself: opt-in, per family,
 * and fail-open on every state that is not "this chat's workers are working".
 */
describe('waiting for a chat own sub-agents', () => {
  /** The production shape: the setting saved beside the rest of the multi-agent config. */
  async function setWaitForSubAgents(on: boolean, maxWorkers = 3): Promise<void> {
    const base = defaultConfig();
    await saveConfig({
      ...base,
      multiAgent: { ...base.multiAgent, enabled: true, maxWorkers, waitForSubAgents: on }
    });
  }

  afterEach(async () => { await setEnabled(true); });

  it('holds only while a worker of this chat is occupying a slot, and releases on its report', async () => {
    await setWaitForSubAgents(true);
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(false);
    startSwarm(1);
    // Invited and bound alike: a spawn in progress is work this chat started.
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(true);
    const worker = startWorker('worker-1');
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(true);
    finishAgent(worker.caller, 'the piece I was given is done');
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(false);
    // A sleeping worker is revivable, which is not the same as working.
    expect(freeWorkerSlots()).toBe(3);
  });

  it('is opt-in: a busy worker holds nothing while the setting is off', async () => {
    await setWaitForSubAgents(false);
    startSwarm(1);
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(false);
    await setWaitForSubAgents(true);
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(true);
  });

  it.each([
    ['an unknown conversation', 'c-never-seen'],
    ['no conversation at all', null],
    ['an empty conversation id', '']
  ] as const)('fails open for %s', async (_label, conversationId) => {
    await setWaitForSubAgents(true);
    startSwarm(1);
    expect(waitingForSubAgents(conversationId)).toBe(false);
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(true);
  });

  it('fails open for a chat with a run but no workers left', async () => {
    await setWaitForSubAgents(true);
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(false);
    // A chat that owns nothing and merely shares this app's single run: the run's workers are
    // the prime's, and this chat is not the prime.
    expect(waitingForSubAgents('c-a-bystander')).toBe(false);
  });

  it('holds each prime for its own workers and never for another family', async () => {
    await setWaitForSubAgents(true);
    const primeB: Caller = { conversationId: 'wait-prime-b' };
    const a = spawn({ caller: prime, workers: [{ task: 'A work' }] });
    const b = spawn({ caller: primeB, workers: [{ task: 'B work' }] });
    expect(a.runId).not.toBe(b.runId);
    expect(bindConversation('worker-1', 'wait-worker-a', a.runId)).toBe(true);
    expect(bindConversation('worker-1', 'wait-worker-b', b.runId)).toBe(true);
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(true);
    expect(waitingForSubAgents(primeB.conversationId!)).toBe(true);
    finishAgent({ conversationId: 'wait-worker-a' }, 'A done');
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(false);
    expect(waitingForSubAgents(primeB.conversationId!)).toBe(true);
  });

  it('does not hold a chat the workers belong to an ended run', async () => {
    await setWaitForSubAgents(true);
    startSwarm(1);
    const worker = startWorker('worker-1');
    finishAgent(worker.caller, 'done');
    expect(releaseQuiescentRun()).toBe(true);
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(false);
    expect(waitingForSubAgents('c-worker-1')).toBe(false);
  });
});

describe('simultaneous independent prime families', () => {
  const primeB: Caller = { conversationId: 'parallel-prime-b' };
  const recruit = (caller: Caller, count = 2) => spawn({ caller,
    workers: Array.from({ length: count }, (_, i) => ({ task: `parallel task ${i}` })) });

  it('enforces one optional admission cap across independent prime families', async () => {
    await setEnabled(true, 2, false, 3);
    try {
      const a = recruit(prime, 2);
      const b = recruit(primeB, 1);
      expect(a.runId).not.toBe(b.runId);
      // B still has room under its own per-family limit. The refusal comes only from the
      // separately configured global admission cap shared by all prime families.
      expect(freeWorkerSlots(b.runId)).toBe(1);
      const nextB = () => spawn({ caller: primeB, workers: [{ task: 'B second global task' }] });
      expect(nextB).toThrow(/GLOBAL_WORKER_LIMIT|global worker/i);

      expect(bindConversation('worker-1', 'parallel-global-worker-a', a.runId)).toBe(true);
      finishAgent({ conversationId: 'parallel-global-worker-a' }, 'A freed one global slot');
      expect(nextB().runId).toBe(b.runId);
    } finally {
      await setEnabled(true);
    }
  });

  it('refuses workers past "Chats working at once", passing the calling prime\'s own slot to them (#1694)', async () => {
    const slots = await import('../src/main/chats-at-once.js');
    const before = slots.workingChatsSourceForTests();
    slots.resetChatsAtOnceForTests();
    slots.setWorkingChatsSource(() => new Set([PRIME_CHAT, 'someone-elses-chat']));
    await setEnabled(true, 4);
    getConfig().multiAgent.chatsAtOnce = 2;
    try {
      // The prime delegates and ends its turn: its slot is the worker's. Two workers would make three.
      expect(() => recruit(prime, 2)).toThrow(/CHATS_AT_ONCE: 1 other chats are working and the limit is 2/);
      const a = recruit(prime, 1);
      // That worker holds its slot until its own chat shows as working: a second one does not fit.
      expect(() => spawn({ caller: prime, workers: [{ task: 'one too many' }] })).toThrow(/CHATS_AT_ONCE/);
      expect(a.created).toHaveLength(1);
      // Off again: no limit.
      getConfig().multiAgent.chatsAtOnce = 0;
      expect(spawn({ caller: prime, workers: [{ task: 'no limit' }] }).created).toHaveLength(1);
    } finally {
      getConfig().multiAgent.chatsAtOnce = 0;
      slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(before);
      await setEnabled(true);
    }
  });

  it('counts a running worker\'s chat once, and frees a failed or refused worker\'s slot at once (Haz on #2051)', async () => {
    const slots = await import('../src/main/chats-at-once.js');
    const before = slots.workingChatsSourceForTests();
    slots.resetChatsAtOnceForTests();
    const working = new Set([PRIME_CHAT]);
    slots.setWorkingChatsSource(() => working);
    await setEnabled(true, 4);
    getConfig().multiAgent.chatsAtOnce = 3;
    try {
      const a = recruit(prime, 2);
      // worker-1's chat opens and works: the prime, worker-1 and worker-2's reservation are three, not four.
      expect(bindConversation('worker-1', 'slot-worker-1', a.runId)).toBe(true);
      working.add('slot-worker-1');
      expect(slots.automaticSendRefusal('input:other', 'other-chat')).toMatch(/3 chats are working/);
      // worker-2 never started: its slot is free at once, not after two minutes.
      failAgent('worker-2', 'tab never opened', undefined, {}, a.runId);
      expect(slots.automaticSendRefusal('input:other', 'other-chat')).toBeNull();
    } finally {
      getConfig().multiAgent.chatsAtOnce = 0;
      slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(before);
      await setEnabled(true);
    }
  });

  it('counts an unpublished staged spawn as a global admission reservation', async () => {
    await setEnabled(true, 2, false, 1);
    try {
      const a = stageSpawn({ caller: prime, workers: [{ task: 'A staged reservation' }] });
      expect(() => stageSpawn({ caller: primeB, workers: [{ task: 'B cannot overbook it' }] }))
        .toThrow(/GLOBAL_WORKER_LIMIT|global worker/i);
      a.rollback();
      const b = stageSpawn({ caller: primeB, workers: [{ task: 'B after rollback' }] });
      b.rollback();
    } finally {
      await setEnabled(true);
    }
  });

  it('uses the same global admission cap when another family wakes a sleeping worker', async () => {
    await setEnabled(true, 2, false, 1);
    try {
      const a = recruit(prime, 1);
      expect(bindConversation('worker-1', 'parallel-global-sleeper-a', a.runId)).toBe(true);
      finishAgent({ conversationId: 'parallel-global-sleeper-a' }, 'A sleeps');
      expect(releaseQuiescentRun({}, a.runId)).toBe(true);

      const b = recruit(primeB, 1);
      expect(() => stageMessages(prime, [{ to: 'worker-1', text: 'wake A while B owns the global slot' }]))
        .toThrow(/GLOBAL_WORKER_LIMIT|global worker/i);
      expect(currentRunId(PRIME_CHAT)).toBeNull();

      expect(bindConversation('worker-1', 'parallel-global-worker-b', b.runId)).toBe(true);
      finishAgent({ conversationId: 'parallel-global-worker-b' }, 'B frees the global slot');
      const wake = stageMessages(prime, [{ to: 'worker-1', text: 'wake A after B stops' }]);
      expect(wake.waking).toEqual(['worker-1']);
      wake.rollback();
    } finally {
      await setEnabled(true);
    }
  });

  it('does not auto-revive queued worker work past the global admission cap', async () => {
    await setEnabled(true, 2, false, 1);
    try {
      const a = recruit(prime, 1);
      expect(bindConversation('worker-1', 'parallel-global-queued-a', a.runId)).toBe(true);
      sendMessage(prime, 'worker-1', 'queued work for A');
      finishAgent({ conversationId: 'parallel-global-queued-a' }, 'A pauses before queued work');

      const b = recruit(primeB, 1);
      expect(stageQueuedWorkerRevivals(['worker-1'], a.runId).waking).toEqual([]);
      expect(statusForCaller(prime).state.agents.find(agent => agent.id === 'worker-1')?.state).toBe('sleeping');

      expect(bindConversation('worker-1', 'parallel-global-queued-b', b.runId)).toBe(true);
      finishAgent({ conversationId: 'parallel-global-queued-b' }, 'B frees the global slot');
      const wake = stageQueuedWorkerRevivals(['worker-1'], a.runId);
      expect(wake.waking).toEqual(['worker-1']);
      wake.rollback();
    } finally {
      await setEnabled(true);
    }
  });

  it('admits two workers for each of two primes and refuses only the full owner', async () => {
    await setEnabled(true, 2);
    try {
      const a = recruit(prime);
      const b = recruit(primeB);
      expect(a.runId).not.toBe(b.runId);
      expect(swarmState().agents.filter(row => row.role === 'worker')).toHaveLength(4);
      expect(swarmState().agents.filter(row => row.id === 'worker-1').map(row => row.runId)).toEqual([a.runId, b.runId]);
      for (const caller of [prime, primeB]) {
        expect(statusForCaller(caller).freeWorkerSlots).toBe(0);
        expect(() => spawn({ caller, workers: [{ task: 'third task' }] })).toThrow(/limit/);
      }
      expect(bindConversation('worker-1', 'parallel-worker-a', a.runId)).toBe(true);
      expect(bindConversation('worker-1', 'parallel-worker-b', b.runId)).toBe(true);
      finishAgent({ conversationId: 'parallel-worker-a' }, 'A finished its piece');
      expect(freeWorkerSlots(a.runId)).toBe(1);
      expect(freeWorkerSlots(b.runId)).toBe(0);
      expect(recruit(prime, 1).runId).toBe(a.runId);
      expect(freeWorkerSlots(a.runId)).toBe(0);
      expect(freeWorkerSlots('stale-run')).toBe(0);
    } finally { await setEnabled(true); }
  });

  it('routes same-named workers and their finish reports only to their exact owners', () => {
    const a = recruit(prime, 1), b = recruit(primeB, 1);
    expect(bindConversation('worker-1', 'parallel-worker-a', a.runId)).toBe(true);
    expect(bindConversation('worker-1', 'parallel-worker-a', b.runId)).toBe(false);
    expect(bindConversation('worker-1', 'parallel-worker-b', b.runId)).toBe(true);
    expect(bindConversation('worker-1', 'ambiguous-worker')).toBe(false);
    sendMessage(prime, 'worker-1', 'A-only instruction');
    sendMessage(primeB, 'worker-1', 'B-only instruction');
    expect(offerMessages('worker-1')).toEqual([]);
    expect(offerMessagesForConversation('parallel-worker-a')?.messages.map(m => m.text)).toEqual(['A-only instruction']);
    expect(offerMessagesForConversation('parallel-worker-b')?.messages.map(m => m.text)).toEqual(['B-only instruction']);
    finishAgent({ conversationId: 'parallel-worker-a' }, 'A-only result');
    expect(offerMessagesForConversation(PRIME_CHAT)?.messages.map(m => m.text).join('')).toContain('A-only result');
    expect(offerMessagesForConversation(primeB.conversationId)?.messages).toEqual([]);
    expect(() => recruit({ conversationId: 'parallel-worker-b' }, 1)).toThrow(/worker/i);
  });

  it('routes an explicit prime-to-prime message durably and preserves its reply address across restart', () => {
    const a = recruit(prime, 1), b = recruit(primeB, 1);
    const staged = stagePrimeMessage({ ...prime, runId: a.runId }, b.runId, 'coordinate with B');
    expect(staged).toMatchObject({ sourceRunId: a.runId, targetRunId: b.runId });
    expect(staged.message).toMatchObject({
      from: PRIME_ID,
      to: PRIME_ID,
      fromRunId: a.runId,
      text: 'coordinate with B'
    });
    // Staged rows are invisible until the same durable barrier used by ordinary agent messages
    // accepts them.
    expect(offerMessagesForConversation(primeB.conversationId)?.messages).toEqual([]);
    expect(staged.commit()).toBe(true);

    const snapshot = JSON.parse(JSON.stringify(snapshotSwarm()));
    resetAgentsForTests();
    restoreSwarm(snapshot);
    const received = offerMessagesForConversation(primeB.conversationId)?.messages;
    expect(received).toEqual([
      expect.objectContaining({
        from: PRIME_ID,
        to: PRIME_ID,
        fromRunId: a.runId,
        text: 'coordinate with B'
      })
    ]);
    expect(statusForCaller(prime).state.agents.map(agent => agent.runId)).toEqual([a.runId, a.runId]);
    expect(statusForCaller(primeB).state.agents.map(agent => agent.runId)).toEqual([b.runId, b.runId]);
  });

  it('keeps the peer reply alias bounded and restorable after more than eight source incarnations', () => {
    const a = recruit(prime, 1), b = recruit(primeB, 1);
    expect(bindConversation('worker-1', 'parallel-peer-reply-worker-a', a.runId)).toBe(true);
    const staged = stagePrimeMessage({ ...prime, runId: a.runId }, b.runId, 'B keeps A reply address');
    expect(staged.commit()).toBe(true);
    expect(offerMessagesForConversation(primeB.conversationId)?.messages).toEqual([
      expect.objectContaining({ fromRunId: a.runId, text: 'B keeps A reply address' })
    ]);

    finishAgent({ conversationId: 'parallel-peer-reply-worker-a' }, 'A sleeps');
    expect(releaseQuiescentRun({}, a.runId)).toBe(true);
    for (let incarnation = 0; incarnation < 12; incarnation += 1) {
      expect(reactivateDormantRunForConversation('parallel-peer-reply-worker-a')).toBe(true);
      const nextA = currentRunId(PRIME_CHAT)!;
      expect(releaseQuiescentRun({}, nextA)).toBe(true);
    }

    const laterMessage = stagePrimeMessage(
      { ...prime, runId: a.runId },
      b.runId,
      'A still publishes the same peer reply address'
    );
    expect(laterMessage.sourceRunId).toBe(a.runId);
    laterMessage.rollback();

    const beforeRestart = snapshotSwarm()!;
    const parkedBefore = beforeRestart.dormantRuns!.find(run => run.primeConversationId === PRIME_CHAT)!;
    expect(parkedBefore.formerRunIds).toHaveLength(9);
    expect(parkedBefore.formerRunIds?.[0]).toBe(a.runId);

    resetAgentsForTests();
    restoreSwarm(JSON.parse(JSON.stringify(beforeRestart)));
    const parkedAfter = snapshotSwarm()!.dormantRuns!.find(run => run.primeConversationId === PRIME_CHAT)!;
    expect(parkedAfter.formerRunIds).toHaveLength(9);
    expect(parkedAfter.formerRunIds?.[0]).toBe(a.runId);

    const reply = stagePrimeMessage({ ...primeB, runId: b.runId }, a.runId, 'A receives reply after restore');
    expect(reply.targetRunId).toBe(parkedAfter.agents.find(agent => agent.info.id === PRIME_ID)!.info.runId);
    expect(reply.commit()).toBe(true);
    expect(offerMessagesForConversation(PRIME_CHAT)?.messages.map(message => message.text)).toContain(
      'A receives reply after restore'
    );
  });

  it('keeps a cross-prime row unpublished until its critical snapshot is durable', async () => {
    const a = recruit(prime, 1), b = recruit(primeB, 1);
    const staged = stagePrimeMessage({ ...prime, runId: a.runId }, b.runId, 'durable peer handoff');
    const publicBefore = snapshotSwarm()?.activeRuns
      ?.find(run => run.runId === b.runId)?.agents
      .find(agent => agent.info.id === PRIME_ID)?.queue ?? [];
    expect(publicBefore).toEqual([]);

    const writes: Array<ReturnType<typeof snapshotSwarm>> = [];
    onSwarmPersistNow(async snapshot => {
      writes.push(structuredClone(snapshot));
    });
    expect(await persistCriticalSwarmNow()).toBe(true);
    const durableQueue = writes.at(-1)?.activeRuns
      ?.find(run => run.runId === b.runId)?.agents
      .find(agent => agent.info.id === PRIME_ID)?.queue ?? [];
    expect(durableQueue).toEqual([
      expect.objectContaining({ text: 'durable peer handoff', fromRunId: a.runId })
    ]);

    expect(staged.commit()).toBe(true);
    const publicAfter = snapshotSwarm()?.activeRuns
      ?.find(run => run.runId === b.runId)?.agents
      .find(agent => agent.info.id === PRIME_ID)?.queue ?? [];
    expect(publicAfter).toEqual([
      expect.objectContaining({ text: 'durable peer handoff', fromRunId: a.runId })
    ]);
  });

  it('keeps the foreign-family boundary closed around the prime-to-prime address', () => {
    const a = recruit(prime, 1), b = recruit(primeB, 1);
    expect(bindConversation('worker-1', 'parallel-peer-worker-a', a.runId)).toBe(true);

    expect(() =>
      stagePrimeMessage({ conversationId: 'parallel-peer-worker-a', runId: a.runId }, b.runId, 'bypass')
    ).toThrow(/only a prime/i);
    expect(() =>
      stagePrimeMessage({ ...prime, runId: a.runId }, a.runId, 'talk to myself')
    ).toThrow(/own families/i);
    expect(() =>
      stagePrimeMessage({ ...prime, runId: a.runId }, '00000000-0000-4000-8000-000000000000', 'guess')
    ).toThrow(/TARGET_RUN_UNAVAILABLE/);

    // Existing family-local commands keep their ownership rule even though the caller knows B's
    // run id. The new address is a message endpoint for B's prime, not a capability for B's rows.
    expect(() =>
      stageMessages({ ...prime, runId: b.runId }, [{ to: 'worker-1', text: 'foreign worker' }])
    ).toThrow(/AGENTS_BUSY/);
  });

  it('allows independent staged spawns while rollback cannot erase another accepted owner', async () => {
    const a = stageSpawn({ caller: prime, workers: [{ task: 'A staged' }] });
    const b = stageSpawn({ caller: primeB, workers: [{ task: 'B staged' }] });
    expect(pendingWorkerSpawns()).toEqual([]);
    expect(snapshotSwarm()).toBeNull();
    expect(bindConversation('worker-1', 'unaccepted', a.runId)).toBe(false);
    const writes: Array<ReturnType<typeof snapshotSwarm>> = [];
    onSwarmPersistNow(async snapshot => { writes.push(structuredClone(snapshot)); });
    expect(await persistCriticalSwarmNow()).toBe(true);
    expect(writes.at(-1)?.activeRuns?.map(r => r.runId)).toEqual([a.runId, b.runId]);
    b.commit(); a.rollback();
    expect(pendingWorkerSpawns()).toEqual([expect.objectContaining({ runId: b.runId, primeConversationId: primeB.conversationId })]);
    expect(currentRunId(PRIME_CHAT)).toBeNull();
    expect(currentRunId(primeB.conversationId!)).toBe(b.runId);
    expect(snapshotSwarm()?.activeRuns?.map(r => r.runId)).toEqual([b.runId]);
    restoreSwarm(snapshotSwarm());
    expect(currentRunId(PRIME_CHAT)).toBeNull();
    expect(currentRunId(primeB.conversationId!)).toBe(b.runId);
  });

  it('restores both live owners and preserves each inbox and explicit command fence', () => {
    const a = recruit(prime, 1), b = recruit(primeB, 1);
    bindConversation('worker-1', 'parallel-worker-a', a.runId);
    bindConversation('worker-1', 'parallel-worker-b', b.runId);
    sendMessage(prime, 'worker-1', 'durable A');
    sendMessage(primeB, 'worker-1', 'durable B');
    const snapshot = JSON.parse(JSON.stringify(snapshotSwarm()));
    resetAgentsForTests(); restoreSwarm(snapshot);
    expect(currentRunId(PRIME_CHAT)).toBe(a.runId);
    expect(currentRunId(primeB.conversationId!)).toBe(b.runId);
    expect(offerMessagesForConversation('parallel-worker-a')?.messages.map(m => m.text)).toEqual(['durable A']);
    expect(offerMessagesForConversation('parallel-worker-b')?.messages.map(m => m.text)).toEqual(['durable B']);
    expect(acknowledgeOffers('worker-1', false, Infinity, 'old-incarnation')).toEqual([]);
    expect(pendingCount('worker-1', b.runId)).toBe(1);
  });

  it('parks and reuses A beside executing B while rejecting A old incarnation commands', () => {
    const a = recruit(prime, 1), b = recruit(primeB, 1);
    bindConversation('worker-1', 'parallel-worker-a', a.runId);
    bindConversation('worker-1', 'parallel-worker-b', b.runId);
    finishAgent({ conversationId: 'parallel-worker-a' }, 'A sleeps');
    expect(releaseQuiescentRun({}, a.runId)).toBe(true);
    const wake = stageMessages(prime, [{ to: 'worker-1', text: 'reuse A' }]);
    wake.commit();
    const nextA = currentRunId(PRIME_CHAT)!;
    expect(nextA).not.toBe(a.runId);
    expect(currentRunId(primeB.conversationId!)).toBe(b.runId);
    expect(claimWorkerRevival('worker-1', 'parallel-worker-a', a.runId)).toBe(false);
    expect(claimWorkerRevival('worker-1', 'parallel-worker-a', nextA)).toBe(true);
    expect(pendingWorkerRevivals()).toEqual([expect.objectContaining({ runId: nextA, conversationId: 'parallel-worker-a' })]);
    clearAgent('prime', nextA);
    expect(currentRunId(PRIME_CHAT)).toBeNull();
    expect(statusForCaller(primeB).state.agents.find(a => a.id === 'worker-1')?.state).toBe('active');
  });

  it('keeps a woken family selectable by the run_id its prime was given before it parked (#881, #882)', () => {
    // Every report a worker sends the prime is labelled with the run_id of that moment. Once all
    // workers slept, the family parked; the prime's next message woke it under a new id, and its
    // reply with the id it had just been given was refused as "no agent family belongs to this
    // conversation" (2.1.24 log in #882: three refusals right after each reactivation).
    const a = recruit(prime, 1), b = recruit(primeB, 1);
    bindConversation('worker-1', 'parallel-worker-a', a.runId);
    bindConversation('worker-1', 'parallel-worker-b', b.runId);
    finishAgent({ conversationId: 'parallel-worker-a' }, 'A sleeps');
    expect(releaseQuiescentRun({}, a.runId)).toBe(true);
    stageMessages({ ...prime, runId: a.runId }, [{ to: 'worker-1', text: 'reuse A' }]).commit();
    const nextA = currentRunId(PRIME_CHAT)!;
    expect(nextA).not.toBe(a.runId);

    // The browser fence stays exact: only the new incarnation may claim the wake.
    expect(claimWorkerRevival('worker-1', 'parallel-worker-a', a.runId)).toBe(false);
    expect(claimWorkerRevival('worker-1', 'parallel-worker-a', nextA)).toBe(true);
    expect(noteWorkerRevived('worker-1', 'parallel-worker-a', pendingWorkerRevivals()[0]!.messageIds, null, nextA)).toBe(true);
    expect(noteAgentAlive('parallel-worker-a', 'call')?.revived).toBe(true);

    // The prime's earlier id still selects its own, now woken family.
    expect(statusForCaller({ ...prime, runId: a.runId })).toMatchObject({ runId: nextA });
    const before = pendingCount('worker-1', nextA);
    stageMessages({ ...prime, runId: a.runId }, [{ to: 'worker-1', text: 'follow-up with the id from the report' }]).commit();
    expect(pendingCount('worker-1', nextA)).toBe(before + 1);

    // It never selects another prime's family, and never moves the browser fence back.
    expect(() => statusForCaller({ ...primeB, runId: a.runId })).toThrow(/AGENTS_BUSY/);
    expect(() => stageMessages({ ...primeB, runId: a.runId }, [{ to: 'worker-1', text: 'not yours' }])).toThrow(/AGENTS_BUSY/);
    expect(pendingCount('worker-1', b.runId)).toBe(0);

    // And it survives a restart, like the family it names.
    const snapshot = JSON.parse(JSON.stringify(snapshotSwarm()));
    resetAgentsForTests(); restoreSwarm(snapshot);
    expect(statusForCaller({ ...prime, runId: a.runId })).toMatchObject({ runId: nextA });
  });

  it('fences overlapping prime transfers and preserves B when A resumes', async () => {
    const { beginPrimeTransfer, freezePrimeTransfer, commitPrimeTransfer, cancelPrimeTransfer } = await import('../src/main/agents.js');
    const a = recruit(prime, 1), b = recruit(primeB, 1);
    expect(beginPrimeTransfer(PRIME_CHAT)).toBe(true);
    expect(beginPrimeTransfer(primeB.conversationId!)).toBe(true);
    expect(freezePrimeTransfer(PRIME_CHAT)).toBe('frozen');
    expect(commitPrimeTransfer(PRIME_CHAT, primeB.conversationId!)).toBe(false);
    expect(commitPrimeTransfer(PRIME_CHAT, 'parallel-prime-a-resumed')).toBe(true);
    expect(currentRunId(PRIME_CHAT)).toBeNull();
    expect(currentRunId('parallel-prime-a-resumed')).toBe(a.runId);
    expect(currentRunId(primeB.conversationId!)).toBe(b.runId);
    expect(swarmState(a.runId).agents.every(row => row.primeConversationId === 'parallel-prime-a-resumed')).toBe(true);
    cancelPrimeTransfer(primeB.conversationId!);
    expect(() => spawn({ caller: primeB, workers: [{ task: 'B next' }] })).not.toThrow();
  });

  it('publishes a staged finish only into A even when B is cleared and replaced during persistence', async () => {
    const a = recruit(prime, 1), b = recruit(primeB, 1);
    bindConversation('worker-1', 'parallel-worker-a', a.runId);
    const staged = stageFinishAgent({ conversationId: 'parallel-worker-a' }, 'A durable report');
    let unblock!: () => void;
    onSwarmPersistNow(async () => { await new Promise<void>(resolve => { unblock = resolve; }); });
    const barrier = persistCriticalSwarmNow();
    await Promise.resolve();
    clearAgent('prime', b.runId);
    recruit(primeB, 1);
    onSwarmPersistNow(async () => undefined);
    unblock();
    expect(await barrier).toBe(true);
    staged.commit();
    expect(offerMessagesForConversation(PRIME_CHAT)?.messages.map(m => m.text).join('')).toContain('A durable report');
    expect(offerMessagesForConversation(primeB.conversationId)?.messages).toEqual([]);
  });
});

describe('one ChatGPT account on several computers', () => {
  it('names this computer\'s Core when it refuses a call for a run it does not have', async () => {
    // Seen live (2026-10-04): a Windows worker reported through the Mac's Core, which answered only
    // "No sub-agent run is active". Naming the connector lets the model see it called the wrong one.
    const stranger: Caller = { conversationId: 'a-chat-of-another-computer' };
    expect(() => sendMessage(stranger, PRIME_ID, 'done')).toThrow('No sub-agent run is active in Chat On Steroids Core. ');
    const previous = getConfig();
    await saveConfig({ ...previous, connectorSuffix: 'Windows' });
    try {
      expect(() => sendMessage(stranger, PRIME_ID, 'done')).toThrow('No sub-agent run is active in Chat On Steroids Core (Windows). ');
    } finally { await saveConfig(previous); }
  });
});

it('archives accepted renamed assignments before broker expiry and restores saved legacy presentation before pruning', async () => {
  startSwarm(1);
  const worker = startWorker('worker-1', 'c-worker-archive');
  const session = await createSession({ conversationId: 'c-worker-archive', origin: {
    kind: 'worker', fromSessionId: null, agentId: 'worker-1', task: 'task 1'
  } });
  finishAgent(worker.caller, 'done');
  const rejected = stageMessages(prime, [{ to: 'worker-1', text: 'Rejected task', label: 'Rejected' }]);
  rejected.rollback();
  // The archive follows the durable write in the background; it never holds up acceptance.
  await persistCriticalSwarmNow();
  // A slow Windows runner took over a second for that background write (2026-11-05, CI on #2072),
  // past vi.waitFor's default; the same condition is awaited longer.
  await vi.waitFor(async () => expect((await getSession(session.id))?.workerAssignment?.label).toBe('Worker 1'), { timeout: 10_000 });
  const staged = stageMessages(prime, [{ to: 'worker-1', text: 'New task', label: 'Review' }]);
  await persistCriticalSwarmNow(); staged.commit();
  await vi.waitFor(async () => expect((await getSession(session.id))?.workerAssignment).toMatchObject({ label: 'Review', task: 'New task' }), { timeout: 10_000 });
  noteAgentAlive('c-worker-archive', 'call'); finishAgent(worker.caller, 'done'); releaseQuiescentRun();
  const saved = snapshotSwarm()!;
  resetAgentsForTests();
  vi.useFakeTimers();
  try {
    vi.setSystemTime(saved.savedAt + 8 * 24 * 60 * 60_000);
    // Startup projects the last accepted disk snapshot before restoring/pruning authority.
    await archiveWorkerAssignments(saved);
    restoreSwarm(saved);
    expect(swarmState().retainedWorkers).toEqual([]);
    resetSessionStoreForTests();
    expect((await getSession(session.id))?.workerAssignment).toMatchObject({ label: 'Review', task: 'New task' });
  } finally { vi.useRealTimers(); }
});

/** A worker that reported its task done, for archiving its chat right away (#1701). */
describe('finished worker chats', () => {
  it('names a worker chat once when its worker finishes, and not for a repeated finish or the prime', () => {
    const finished: string[] = [];
    onWorkerFinished((id) => finished.push(id));
    startSwarm(2);
    const one = startWorker('worker-1');
    startWorker('worker-2');
    finishAgent(one.caller, 'done');
    finishAgent(one.caller, 'done again');
    expect(finished).toEqual(['c-worker-1']);
  });

  it('names a worker chat when the browser finishes it from its settled answer', () => {
    const finished: string[] = [];
    onWorkerFinished((id) => finished.push(id));
    startSwarm(1);
    startWorker('worker-1');
    finishWorkerConversation('c-worker-1', 'answered');
    expect(finished).toEqual(['c-worker-1']);
  });

  it('names a worker chat only once a staged finish commits', () => {
    const finished: string[] = [];
    onWorkerFinished((id) => finished.push(id));
    startSwarm(1);
    const worker = startWorker('worker-1');
    const rolledBack = stageFinishAgent(worker.caller, 'done');
    rolledBack.rollback();
    expect(finished).toEqual([]);
    const staged = stageFinishAgent(worker.caller, 'done');
    staged.commit();
    expect(finished).toEqual(['c-worker-1']);
  });
});

/** Worker chats the broker will never use again, for archiving them in ChatGPT (#1460). */
describe('retired worker chats', () => {
  it('names every worker chat of a cleared run, and none while a run is only parked', () => {
    const retired: string[][] = [];
    onWorkerChatsRetired((ids) => retired.push([...ids]));
    startSwarm(2);
    startWorker('worker-1');
    startWorker('worker-2');
    resetSwarm();
    expect(retired).toEqual([['c-worker-1', 'c-worker-2']]);
  });

  it('names the workers of a parked run once that run is cleared', () => {
    const retired: string[][] = [];
    onWorkerChatsRetired((ids) => retired.push([...ids]));
    startSwarm(1);
    const worker = startWorker('worker-1');
    fillContext('c-worker-1');
    finishAgent(worker.caller, 'done');
    expect(releaseQuiescentRun()).toBe(true);
    // Parked: the prime can still come back to its workers.
    expect(retired).toEqual([]);
    resetSwarm();
    expect(retired).toEqual([['c-worker-1']]);
  });

  it('names the workers of a parked run when its history expires after a week (polish 2.1.37)', () => {
    const retired: string[][] = [];
    startSwarm(1);
    const worker = startWorker('worker-1');
    fillContext('c-worker-1');
    finishAgent(worker.caller, 'done');
    expect(releaseQuiescentRun()).toBe(true);
    const saved = structuredClone(snapshotSwarm());
    resetAgentsForTests();
    // Registered before the app restores its saved runs, as index.ts does.
    onWorkerChatsRetired((ids) => retired.push([...ids]));
    vi.useFakeTimers();
    try {
      vi.setSystemTime(saved!.savedAt + 8 * 24 * 60 * 60_000);
      restoreSwarm(saved);
      expect(retired).toEqual([['c-worker-1']]);
    } finally { vi.useRealTimers(); }
  });

  it('names the workers when clearing the prime row ends its run', () => {
    const retired: string[][] = [];
    onWorkerChatsRetired((ids) => retired.push([...ids]));
    startSwarm(1);
    startWorker('worker-1');
    clearAgent(PRIME_ID);
    expect(retired).toEqual([['c-worker-1']]);
  });
});

/**
 * #1832: the Goal step reviewer is a worker the app puts into the Goal chat's own family. It takes a
 * brief with diffs, longer than a model-written task may be; it holds that chat's next Goal step
 * while it works, whether or not the person asked automatic steps to wait for workers, but never
 * longer than REVIEW_MAX_MS; the next step's brief wakes the same reviewer.
 */
describe('the Goal step reviewer', () => {
  const brief = (length: number) => 'Review this Goal step. '.padEnd(length, 'x');
  afterEach(async () => { vi.useRealTimers(); await setEnabled(true); });

  it('takes a brief longer than a task the model may write, and only as the reviewer', () => {
    expect(() => spawn({ caller: prime, workers: [{ label: 'Worker', task: brief(6000) }] })).toThrow(/too long/);
    expect(() => spawn({ caller: prime, workers: [{ task: brief(REVIEW_TEXT_CHARS + 1), reviewer: true }] })).toThrow(/too long/);
    const made = spawn({ caller: prime, workers: [{ task: brief(20_000), reviewer: true }] });
    expect(made.created).toHaveLength(1);
    expect(made.created[0]).toMatchObject({ label: 'Reviewer', reviewer: true });
    expect(reviewerFor(PRIME_CHAT)?.id).toBe(made.created[0]!.id);
    expect(reviewerFor('c-other-chat')).toBeNull();
  });

  it('holds the Goal chat while it works, with or without the workers wait, for at most REVIEW_MAX_MS', async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
    const base = defaultConfig();
    await saveConfig({ ...base, multiAgent: { ...base.multiAgent, enabled: true, maxWorkers: 3, waitForSubAgents: false } });
    spawn({ caller: prime, workers: [{ task: brief(500), reviewer: true }] });
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(true);
    vi.setSystemTime(1_000_000 + REVIEW_MAX_MS - 1);
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(true);
    vi.setSystemTime(1_000_000 + REVIEW_MAX_MS);
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(false);
    // With the workers wait on, an overdue reviewer still holds nothing: its limit is its own.
    await saveConfig({ ...base, multiAgent: { ...base.multiAgent, enabled: true, maxWorkers: 3, waitForSubAgents: true } });
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(false);
  });

  it('releases the hold when it reports, and the next brief wakes the same reviewer with a fresh limit', () => {
    vi.useFakeTimers({ now: 2_000_000, toFake: ['Date'] });
    const made = spawn({ caller: prime, workers: [{ task: brief(500), reviewer: true }] });
    const id = made.created[0]!.id;
    const reviewer = startWorker(id, 'c-reviewer');
    expect(isReviewerConversation('c-reviewer')).toBe(true);
    finishAgent(reviewer.caller, 'No problems found.');
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(false);
    expect(reviewerFor(PRIME_CHAT)).toMatchObject({ id, state: 'sleeping', result: 'No problems found.' });
    vi.setSystemTime(2_000_000 + REVIEW_MAX_MS * 3);
    // A model's own message to it keeps the ordinary limit; the app's next brief may be long.
    expect(() => stageMessages(prime, [{ to: id, text: brief(6000) }])).toThrow(/too long/);
    const staged = stageMessages(prime, [{ to: id, text: brief(15_000) }], { review: true });
    staged.commit();
    expect(reviewerFor(PRIME_CHAT)?.reviewAskedAt).toBe(2_000_000 + REVIEW_MAX_MS * 3);
    expect(waitingForSubAgents(PRIME_CHAT)).toBe(true);
  });

  it('is an ordinary worker in every other respect, and its mark survives a restart', () => {
    const made = spawn({ caller: prime, workers: [{ task: brief(500), reviewer: true }, { label: 'Helper', task: 'help' }] });
    expect(made.created.map(worker => worker.reviewer === true)).toEqual([true, false]);
    startWorker(made.created[0]!.id, 'c-reviewer-restart');
    expect(isReviewerConversation('c-worker-x')).toBe(false);
    const saved = JSON.parse(JSON.stringify(snapshotSwarm()));
    resetAgentsForTests();
    restoreSwarm(saved);
    expect(isReviewerConversation('c-reviewer-restart')).toBe(true);
    expect(reviewerFor(PRIME_CHAT)).toMatchObject({ label: 'Reviewer', reviewer: true });
  });
});
