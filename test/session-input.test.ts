import { REASONING_EFFORTS } from '../src/shared/session.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { faultGate } from './helpers.js';
import { flushDurable, initDurableStore, readDurable, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import {
  fileSilenceInput, deferSilenceInput, revokeSilenceInputs, pendingQueuedPickups, inputBeforeGoal, inputArgs, acknowledgeBrowserInput, cancelInput, claimBrowserInput, completeBrowserDecision, deliveryProof, enqueueInput, queuedInputOfferBlocker, queuedInputOfferWait,
  failBrowserInput, listInputs, offerToolInput as offerToolInputBatch, acknowledgeToolInput, pendingBrowserInputs, requestBrowserDecision, resetInputForTests, configureInputDelivery,
  authorizeBrowserHelperRetry, pausedBrowserHelpers, hasEligibleToolInput, editQueuedInput, reorderQueuedInputs, setInputAutomation, authorizeBrowserInput, sessionInputPolicy, retryUnclaimedInput,
  noteInputStartupError, fileRotationInput, failBranchInput, BRANCH_ERRORS, holdInputForSendCheck, ownUnsentTexts, noteInputHeld, withdrawOwnContinuesAfterStop, fileRotationContinueAfterStop
} from '../src/main/session/input.js';
import type { InputArgs, InputEntry } from '../src/main/session/input.js';
import { editReplacement } from '../src/main/session/edits.js';
import * as chatModels from '../src/main/chat-models.js';
import * as logger from '../src/main/logger.js';
import * as slots from '../src/main/chats-at-once.js';
import * as archive from '../src/main/worker-archive.js';
import { noteChatOrigin } from '../src/main/session/recorder.js';
import { resetAutomaticRepliesForTests, takeAutomaticReply } from '../src/main/session/automatic-replies.js';
import { stageInputAttachment } from '../src/main/session/input-attachments.js';
import { listUsageSessions, turnHasMcpCall } from '../src/main/session/store.js';
import { trackInFlight, emptyEvidence, type CallContext } from '../src/main/mcp/call-context.js';
import { listSchedules, runDueSchedules, runScheduleNow, saveSchedule } from '../src/main/scheduled-runs.js';
// Ownership tests inspect messages; batch-specific assertions use the complete delivery below.
const offerToolInput = async (...args: Parameters<typeof offerToolInputBatch>) => (await offerToolInputBatch(...args)).messages;
vi.mock('../src/main/session/recorder.js', () => ({ noteChatOrigin: vi.fn(async () => undefined) }));

const openings = vi.hoisted(() => new Map<string, { id: string; conversationId: string | null; origin: { kind: string } }>());
const binding = vi.hoisted(() => ({ origin: 'desktop', conversationId: 'conversation-a', blocked: false, recorded: true, activeTurnId: null as string | null, lastToolCallAt: null as number | null, finishEnabled: true, goalEnabled: false, finishReleased: false, recoveryAllowed: true, dismissedAt: undefined as number | undefined, chatsAtOnce: 0, wakeHeld: false, model: 'gpt-6-astra', leadMinutes: 5, impulseMinutes: 0, end: null as null | { kind: string; outcome: string; reason?: string; turnId: string; time: number; seq?: number }, questions: [] as unknown[] }));
vi.mock('../src/main/session/store.js', () => ({
  sessionsRoot: () => path.join(directory, 'sessions'),
  listUsageSessions: vi.fn(async () => []),
  sessionDirectoryMissing: vi.fn(async () => false),
  deleteSession: vi.fn(async (id: string) => { openings.delete(id); }),
  readCompletedFinal: vi.fn(async () => null),
  conversationWasSuperseded: vi.fn(async () => false),
  readRecentEvents: vi.fn(async () => binding.end ? [binding.end] : []),
  readEvents: vi.fn(async () => binding.questions),
  turnHasMcpCall: vi.fn(async () => true),
  createSession: vi.fn(async (options: { reservedId: string; origin: { kind: string } }) => { const row = openings.get(options.reservedId) ?? { id: options.reservedId, conversationId: null, origin: options.origin, chatIds: [], events: 0 }; openings.set(row.id, row); return row; }),
  rebindSession: vi.fn(async (id: string, from: string | null, to: string) => { const row = openings.get(id); if (!row || row.conversationId !== from) return false; row.conversationId = to; return true; }),
  withSessionMutationFence: vi.fn(async (id: string, operation: (summary: unknown) => Promise<unknown>) => operation(openings.get(id) ?? ({ id, conversationId: id === 'session-two' ? 'conversation-b' : binding.conversationId, activeTurnId: binding.activeTurnId }))),
  getSession: vi.fn(async (id: string) => openings.get(id) ?? ({ id, conversationId: id === 'session-two' ? 'conversation-b' : binding.conversationId, activeTurnId: binding.activeTurnId,
    origin: { kind: binding.origin }, lastToolCallAt: binding.lastToolCallAt, browserRecoveryDismissedAt: binding.dismissedAt,
    finishTurn: { turnId: binding.activeTurnId, released: binding.finishReleased },
    selectedModel: { conversationId: id === 'session-two' ? 'conversation-b' : binding.conversationId, model: binding.model } })),
  findSessionByConversation: vi.fn(async (id: string) => [...openings.values()].find(row => row.conversationId === id) ?? (binding.recorded && id === binding.conversationId ? { id: 'session-one', conversationId: id } : null))
}));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({
  ui: { finishTool: binding.finishEnabled, finishAction: 'goal', finishLeadMinutes: binding.leadMinutes },
  goal: { enabled: binding.goalEnabled, mode: 'goal', impulseMinutes: binding.impulseMinutes },
  multiAgent: { strictChatAllowlist: false, chatsAtOnce: binding.chatsAtOnce }
}) }));
vi.mock('../src/main/worker-archive.js', async importActual => ({ ...await importActual<typeof import('../src/main/worker-archive.js')>(),
  readyForWake: vi.fn(() => !binding.wakeHeld), wakeIsHeld: vi.fn(() => binding.wakeHeld) }));
vi.mock('../src/main/session/blocked-chats.js', () => ({ isChatBlocked: () => binding.blocked }));
let directory: string;
let now: number;
const automate = vi.fn(async (_conversationId: string, _automation: string, _phase: string) => undefined);
const changed = vi.fn();
const sessionId = 'session-one';
function input(overrides: Partial<InputArgs> = {}): InputArgs {
  return { id: randomUUID(), sessionId, text: 'Please inspect this', mode: 'auto', dueAt: 0, model: null, reasoningEffort: null, ...overrides };
}
/** Previously persisted queues remain readable even though new direct admission is one at a time. */
async function seedLegacyInput(args: InputArgs): Promise<InputEntry> {
  const row: InputEntry = { ...args, state: 'queued', owner: null, createdAt: now, conversationId: args.sessionId ? binding.conversationId : null };
  await writeDurableNow('session-input', [...await listInputs(), row]);
  resetInputForTests();
  return row;
}
beforeEach(async () => {
  openings.clear();
  vi.mocked(noteChatOrigin).mockClear();
  resetInputForTests();
  automate.mockReset();
  changed.mockReset();
  configureInputDelivery({ applyAutomation: automate, changed, recoveryAllowed: () => binding.recoveryAllowed });
  resetDurableForTests();
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clf-input-'));
  initDurableStore(directory);
  binding.conversationId = 'conversation-a';
  binding.blocked = false;
  binding.origin = 'desktop';
  binding.recorded = true;
  binding.activeTurnId = null;
  binding.lastToolCallAt = null;
  binding.finishEnabled = true; binding.goalEnabled = false; binding.finishReleased = false; binding.model = 'gpt-6-astra'; binding.leadMinutes = 5; binding.impulseMinutes = 0;
  binding.recoveryAllowed = true; binding.chatsAtOnce = 0; binding.wakeHeld = false; binding.dismissedAt = undefined;
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'previous-turn', time: 0 };
  now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(async () => {
  vi.restoreAllMocks();
  resetInputForTests();
  resetDurableForTests();
  await fs.rm(directory, { recursive: true, force: true });
});

describe('durable user input ownership', () => {
  it('treats a missing durable outbox as an empty first-run queue', async () => {
    expect(await listInputs()).toEqual([]);
    expect(await enqueueInput(input())).toMatchObject({ state: 'queued' });
  });

  it('fails closed on durable outbox read errors and does not overwrite the unreadable file on enqueue', async () => {
    const stateDir = path.join(directory, 'state');
    await fs.mkdir(stateDir, { recursive: true });
    const outbox = path.join(stateDir, 'session-input.json');
    const original = '{"preserve":"unreadable outbox"}';
    await fs.writeFile(outbox, original, 'utf8');
    const failure = Object.assign(new Error(`read '${outbox}'`), { code: 'EIO' });
    const read = vi.spyOn(fs, 'readFile').mockRejectedValue(failure);
    try {
      await expect(listInputs()).rejects.toThrow('Could not read session-input state');
      await expect(enqueueInput(input())).rejects.toThrow('Could not read session-input state');
    } finally {
      read.mockRestore();
    }
    expect(await fs.readFile(outbox, 'utf8')).toBe(original);
    expect(changed).not.toHaveBeenCalled();
  });

  it('fails closed on malformed durable outbox JSON and does not replace it on enqueue', async () => {
    const stateDir = path.join(directory, 'state');
    await fs.mkdir(stateDir, { recursive: true });
    const outbox = path.join(stateDir, 'session-input.json');
    const original = '{"unfinished":';
    await fs.writeFile(outbox, original, 'utf8');

    await expect(listInputs()).rejects.toThrow('Could not read session-input state');
    await expect(enqueueInput(input())).rejects.toThrow('Could not read session-input state');

    expect(await fs.readFile(outbox, 'utf8')).toBe(original);
    expect(changed).not.toHaveBeenCalled();
  });

  it('fails closed on schema-invalid durable outbox data and does not replace it on enqueue', async () => {
    const stateDir = path.join(directory, 'state');
    await fs.mkdir(stateDir, { recursive: true });
    const outbox = path.join(stateDir, 'session-input.json');
    const original = '[{}]';
    await fs.writeFile(outbox, original, 'utf8');

    await expect(listInputs()).rejects.toThrow('The message outbox could not be read safely');
    await expect(enqueueInput(input())).rejects.toThrow('The message outbox could not be read safely');

    expect(await fs.readFile(outbox, 'utf8')).toBe(original);
    expect(changed).not.toHaveBeenCalled();
  });

  it('can defer the renderer change event until an outer durable transaction completes', async () => {
    const quiet = await enqueueInput(input(), undefined, { notify: false });
    expect(quiet.state).toBe('queued');
    expect(changed).not.toHaveBeenCalled();

    await expect(cancelInput(quiet.id)).resolves.toBe(true);
    changed.mockClear();
    await enqueueInput(input());
    expect(changed).toHaveBeenCalledOnce();
  });

  it.each([
    ['held for Setup', 'Message queued. Finish Setup to send: Enter a tunnel ID that looks like tunnel_ followed by 32 hex characters.', 'queued'],
    ['held after a failed browser start', 'Message queued. Browser startup failed: Chrome refused startup', 'queued'],
    ['simply never picked up', null, 'failed']
  ] as const)('applies the 60-second browser pickup deadline only to a message the app is not holding (%s)', async (_case, held, state) => {
    // Seen on Windows without Setup: the follow-up said "Message queued. Finish Setup to send" and
    // a minute later failed as "the browser did not pick up this message", losing the queue entry
    // and naming the wrong cause.
    binding.finishEnabled = false;
    const row = await enqueueInput(input());
    expect(row.transportIntent).toBe('browser');
    if (held) await noteInputStartupError(row.id, held);
    now += 60_001;
    resetInputForTests();
    const after = (await listInputs()).find(entry => entry.id === row.id);
    expect(after?.state).toBe(state);
    if (held) expect(after?.error).toBe(held);
    else expect(after?.error).toContain('did not pick up this message');
  });
  // 2026-11-03 (Mac): the person's Continue reached the page, which held it back because ChatGPT was
  // still answering; a minute later it failed as "the browser did not pick up this message".
  it('keeps a message a page holds back while ChatGPT is still answering, and says so, instead of failing it', async () => {
    binding.finishEnabled = false;
    const row = await enqueueInput(input());
    // Five minutes of a page reporting the hold every 45 seconds: far past the one-minute deadline.
    for (let step = 0; step < 7; step++) {
      now += 45_000;
      // Every 45 s the window is told again, so its wording never lapses while the page holds it.
      expect(await noteInputHeld(row.id, 'still-answering', 'conversation-a')).toBe('new');
      expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'queued',
        pageHold: { reason: 'still-answering', at: now } });
    }
    // Once no page has held it for a minute, the browser really did not take it.
    now += 60_001;
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'failed',
      error: 'Not sent: the browser did not pick up this message within 60 seconds.' });
    // A finished row is never marked held again.
    expect(await noteInputHeld(row.id, 'still-answering', 'conversation-a')).toBeNull();
  });
  it('tells the window again only every 45 seconds, and takes a hold only from the message\'s own chat (CodeRabbit on #2054)', async () => {
    binding.finishEnabled = false;
    const row = await enqueueInput(input());
    expect(await noteInputHeld(row.id, 'still-answering', 'conversation-b')).toBeNull();
    expect(await noteInputHeld(row.id, 'still-answering', null)).toBeNull();
    const told: string[] = [];
    for (let step = 0; step < 5; step++) {
      told.push(String(await noteInputHeld(row.id, 'still-answering', 'conversation-a')));
      now += 15_000;
    }
    expect(told).toEqual(['new', 'held', 'held', 'new', 'held']);
    // Another reason is news at once.
    expect(await noteInputHeld(row.id, 'tool-running', 'conversation-a')).toBe('new');
  });
  it('takes a hold only from the chat the message goes to now, after the session moved on (CodeRabbit on #2054)', async () => {
    binding.finishEnabled = false;
    const info = vi.spyOn(logger, 'logInfo');
    const row = await enqueueInput(input());
    expect(await noteInputHeld(row.id, 'still-answering', 'conversation-a')).toBe('new');
    // A Compact & Resume moved the session to a new chat: the old chat's page no longer keeps it.
    binding.conversationId = 'conversation-moved';
    expect(await noteInputHeld(row.id, 'still-answering', 'conversation-a')).toBeNull();
    // The new chat's first hold is news, not a repeat of the old chat's.
    expect(await noteInputHeld(row.id, 'still-answering', 'conversation-moved')).toBe('new');
    expect(await noteInputHeld(row.id, 'still-answering', 'conversation-moved')).toBe('held');
    expect(info).toHaveBeenCalledWith(`input ${row.id}: a hold from conversation-a does not keep it: it goes to conversation-moved`);
    info.mockRestore();
  });

  it('counts an old chat\'s hold for nothing once the message goes to another chat (CodeRabbit on #2054)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      binding.finishEnabled = false;
      const row = await enqueueInput(input());
      vi.setSystemTime(Date.now() + 50_000);
      expect(await noteInputHeld(row.id, 'still-answering', 'conversation-a')).toBe('new');
      binding.conversationId = 'conversation-moved';
      // 61 s after it was queued, 11 s after A's hold: A's hold no longer keeps it.
      vi.setSystemTime(Date.now() + 11_000);
      expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('failed');
    } finally { vi.useRealTimers(); }
  });
  it.each([
    ['turn-held', 'new', 'queued'], ['tool-running', 'new', 'queued'],
    // A page with no usable message box, or one that moved on, will not send it by waiting: the minute still applies.
    ['no-composer', null, 'failed'], ['page-moved', null, 'failed']
  ] as const)('keeps it only for a page waiting on its own turn (%s)', async (reason, kept, state) => {
    binding.finishEnabled = false;
    const row = await enqueueInput(input());
    now += 50_000;
    expect(await noteInputHeld(row.id, reason, 'conversation-a')).toBe(kept);
    // 80 seconds after it was queued, 30 after the hold.
    now += 30_000;
    expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe(state);
  });
  it('requeues one proven pre-Send browser pickup timeout on the same row, then stops retrying', async () => {
    binding.model = 'gpt-5.6-sol'; binding.finishEnabled = false;
    const row = await enqueueInput(input());
    expect(row.transportIntent).toBe('browser');
    now += 60_001;
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'failed', pickupFailedAt: now,
      error: 'Not sent: the browser did not pick up this message within 60 seconds.' });
    now += 120_000;
    const retried = await retryUnclaimedInput(row.id);
    expect(retried).toMatchObject({ id: row.id, state: 'queued', pickupRetryCount: 1 });
    expect(retried).not.toHaveProperty('sendAuthorizedAt');
    expect(retried).not.toHaveProperty('deliveredAt');
    now += 60_001;
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ id: row.id, state: 'failed', pickupRetryCount: 1 });
    now += 120_000;
    expect(await retryUnclaimedInput(row.id)).toBeNull();
  });
  // #1878: a message no browser picked up became "Not sent" without a log line, so the report showed
  // only the automatic requeue and nothing about the browser at that moment.
  it('logs a pickup timeout once, with what the browser side looked like', async () => {
    binding.model = 'gpt-5.6-sol'; binding.finishEnabled = false;
    configureInputDelivery({ applyAutomation: automate, changed, recoveryAllowed: () => binding.recoveryAllowed,
      pickupContext: () => 'wake channel connected; ChatGPT tabs 14 open, 3 discarded, 2 loading' });
    const warn = vi.spyOn(logger, 'logWarn');
    try {
      const row = await enqueueInput(input());
      now += 60_001;
      await listInputs(); await listInputs();
      const lines = warn.mock.calls.map(call => String(call[0])).filter(line => line.includes(row.id));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(new RegExp(`^input ${row.id}: not sent, no browser picked it up within 60 s \\(wake channel connected; ChatGPT tabs 14 open, 3 discarded, 2 loading; [0-9.]+ GB of [0-9.]+ GB memory free\\)$`));
    } finally {
      warn.mockRestore();
    }
  });
  it('does not retry a pickup timeout after the user dismissed its browser chat', async () => {
    binding.model = 'gpt-5.6-sol'; binding.finishEnabled = false;
    const row = await enqueueInput(input());
    now += 60_001;
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'failed',
      error: 'Not sent: the browser did not pick up this message within 60 seconds.' });

    // retryUnclaimedBrowserInputs only opens the chat after retryUnclaimedInput returns a row.
    // A manual browser dismissal must therefore leave this same row failed and produce no wake.
    openings.set(sessionId, Object.assign({ id: sessionId, conversationId: binding.conversationId,
      origin: { kind: binding.origin } }, { browserRecoveryDismissedAt: now }));
    now += 120_000;
    expect(await retryUnclaimedInput(row.id)).toBeNull();
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'failed' });
    expect((await listInputs()).find(entry => entry.id === row.id)).not.toHaveProperty('pickupRetryCount');
  });
  // 2.1.47 round: a message sent as the person closed the chat's tab expired unclaimed. The page
  // reports the close a moment late, so the message counted as accepted before the departure.
  it.each([[1_500, true], [9_000, false]] as const)('a typed message %i ms before the reported close is offered: %s', async (gap, offered) => {
    binding.model = 'gpt-5.6-sol'; binding.finishEnabled = false;
    const typed = await enqueueInput(input());
    openings.set(sessionId, Object.assign({ id: sessionId, conversationId: binding.conversationId, origin: { kind: binding.origin } },
      { browserRecoveryDismissedAt: now + gap }));
    now += gap + 500;
    expect((await pendingBrowserInputs()).some(row => row.id === typed.id)).toBe(offered);
  });
  // CodeRabbit on #1910: the grace is for what the person typed, and it carries through the claim.
  it('gives no close grace to a scheduled run', async () => {
    binding.model = 'gpt-5.6-sol'; binding.finishEnabled = false;
    const run = await enqueueInput(input({ scheduled: { scheduleId: randomUUID(), dueAt: now, late: false } } as Partial<InputArgs>));
    openings.set(sessionId, Object.assign({ id: sessionId, conversationId: binding.conversationId, origin: { kind: binding.origin } }, { browserRecoveryDismissedAt: now + 1_500 }));
    now += 2_000;
    expect((await pendingBrowserInputs()).some(row => row.id === run.id)).toBe(false);
  });
  it('starts the scheduled pickup timeout only after its after-turn boundary becomes eligible', async () => {
    binding.activeTurnId = 'scheduled-busy-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'scheduled-busy-turn', time: now };
    const scheduled = { scheduleId: randomUUID(), dueAt: now, late: false };
    const row = await enqueueInput(input({ scheduled }));
    expect(row).toMatchObject({ mode: 'after-turn', queuedTurn: { conversationId: binding.conversationId, turnId: 'scheduled-busy-turn' } });
    expect(await pendingBrowserInputs()).toEqual([]);
    now += 120_000;
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'queued' });
    expect((await listInputs()).find(entry => entry.id === row.id)).not.toHaveProperty('scheduledPickupSince');
    expect((await listInputs()).find(entry => entry.id === row.id)).not.toHaveProperty('scheduledPickupMs');

    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'scheduled-busy-turn', time: now };
    expect((await pendingBrowserInputs()).some(entry => entry.id === row.id)).toBe(true);
    now += 60_001;
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'failed',
      error: 'Not sent: the browser did not pick up this message within 60 seconds.' });
  });
  it('does not count send-check holds or app downtime in the scheduled pickup timeout and keeps clock writes quiet', async () => {
    const row = await enqueueInput(input({ scheduled: { scheduleId: randomUUID(), dueAt: now, late: false } }));
    changed.mockClear();
    expect(await holdInputForSendCheck(row.id, 1, 'not yet', true)).toBe(true);
    now += 20_000;
    expect(await holdInputForSendCheck(row.id, 2, 'not yet', true)).toBe(true);
    now += 20_000;
    expect(await holdInputForSendCheck(row.id, 3, 'not yet', true)).toBe(true);
    now += 20_000;
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'queued' });
    expect((await listInputs()).find(entry => entry.id === row.id)).not.toHaveProperty('scheduledPickupSince');
    changed.mockClear();
    now += 10_001;
    expect((await pendingBrowserInputs()).some(entry => entry.id === row.id)).toBe(true);
    expect(changed).not.toHaveBeenCalled();

    now += 45_000;
    const checkpointed = (await listInputs()).find(entry => entry.id === row.id)!;
    expect(checkpointed.scheduledPickupMs).toBe(45_000);
    expect(changed).not.toHaveBeenCalled();
    resetInputForTests();
    now += 60 * 60_000;
    const afterRestart = (await listInputs()).find(entry => entry.id === row.id)!;
    expect(afterRestart).toMatchObject({ state: 'queued', scheduledPickupMs: 45_000 });
    expect(afterRestart.scheduledPickupSince).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();

    expect((await pendingBrowserInputs()).some(entry => entry.id === row.id)).toBe(true);
    now += 14_999;
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'queued', scheduledPickupMs: 59_999 });
    now += 1;
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'failed',
      error: 'Not sent: the browser did not pick up this message within 60 seconds.' });
    expect(changed).toHaveBeenCalledOnce();
  });
  it('lets a message typed just before the reported close through its claim and its final send check', async () => {
    binding.model = 'gpt-5.6-sol'; binding.finishEnabled = false;
    const typed = await enqueueInput(input());
    openings.set(sessionId, Object.assign({ id: sessionId, conversationId: binding.conversationId, origin: { kind: binding.origin } }, { browserRecoveryDismissedAt: now + 1_500 }));
    now += 2_000;
    expect(await claimBrowserInput(typed.id, 'reopened-page', binding.conversationId, true)).not.toBeNull();
    now += 1_000;
    expect(await authorizeBrowserInput(typed.id, 'reopened-page', binding.conversationId)).toBe(true);
  });
  it('does not requeue a never-claimed input after Automatic Continue is turned off', async () => {
    binding.model = 'gpt-5.6-sol'; binding.finishEnabled = false;
    const row = await enqueueInput(input());
    now += 60_001;
    await listInputs();
    now += 120_000;
    binding.recoveryAllowed = false;
    expect(await retryUnclaimedInput(row.id)).toBeNull();
    const retained = (await listInputs()).find(entry => entry.id === row.id);
    expect(retained?.state).toBe('failed');
    expect(retained?.pickupRetryCount).toBeUndefined();
  });
  it('never auto-retries an authorized or legacy unmarked pickup failure', async () => {
    binding.model = 'gpt-5.6-sol'; binding.finishEnabled = false;
    const authorized = await enqueueInput(input());
    now += 60_001;
    await listInputs();
    const rows = await listInputs();
    await writeDurableNow('session-input', rows.map(row => row.id === authorized.id
      ? { ...row, state: 'failed' as const, pickupFailedAt: now - 120_000, sendAuthorizedAt: now - 30_000 }
      : row));
    resetInputForTests();
    now += 120_000;
    expect(await retryUnclaimedInput(authorized.id)).toBeNull();
    const legacy = await enqueueInput(input());
    now += 60_001;
    await listInputs();
    const legacyRows = await listInputs();
    await writeDurableNow('session-input', legacyRows.map(row => row.id === legacy.id
      ? { ...row, state: 'failed' as const, pickupFailedAt: undefined, error: 'Not sent: the browser did not pick up this message within 60 seconds.' }
      : row));
    resetInputForTests();
    now += 120_000;
    expect(await retryUnclaimedInput(legacy.id)).toBeNull();
  });
  it('gives a released hold its full 60 seconds for the browser to pick it up', async () => {
    binding.finishEnabled = false;
    const row = await enqueueInput(input());
    await noteInputStartupError(row.id, 'Message queued. Finish Setup to send: Add a folder before connecting.');
    now += 10 * 60_000; // Setup takes a while.
    await noteInputStartupError(row.id, null); // Setup done: the browser may take it now.
    now += 59_000;
    resetInputForTests();
    expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('queued');
    now += 2_000;
    resetInputForTests();
    expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('failed');
  });
  it('marks the person\'s own request for a picture to go out without the Core mention, and nothing else', async () => {
    binding.finishEnabled = false;
    const claim = async (args: Partial<InputArgs>) => {
      const row = await enqueueInput(input(args));
      const claimed = await claimBrowserInput(row.id, 'page', binding.conversationId);
      await acknowledgeBrowserInput(row.id, 'page', binding.conversationId, `m-${row.id}`).catch(() => undefined);
      return claimed as (InputEntry & { coreMention?: false }) | null;
    };
    expect(await claim({ text: 'Create an image of a fox in a misty forest' })).toMatchObject({ coreMention: false });
    expect(await claim({ text: 'Fix the failing test in src/app.ts' })).not.toHaveProperty('coreMention');
    // /image (#1701): the person asked for a picture outright, whatever the words ("you have the concept, design it").
    expect(await claim({ text: 'You have the concept now, go ahead and design it', imageRequest: true })).toMatchObject({ coreMention: false });
    // Generated openings and workers keep the mention.
    expect(await claim({ text: 'Create an image of a fox', authoredSource: 'objective' })).not.toHaveProperty('coreMention');
    binding.origin = 'worker';
    try { expect(await claim({ text: 'Create an image of a fox' })).not.toHaveProperty('coreMention'); }
    finally { binding.origin = 'desktop'; }
    // "make it brighter" changes a picture only right after ChatGPT made one.
    expect(await claim({ text: 'make it brighter' })).not.toHaveProperty('coreMention');
    const store = await import('../src/main/session/store.js');
    const original = vi.mocked(store.readRecentEvents).getMockImplementation()!;
    vi.mocked(store.readRecentEvents).mockImplementation(async (id, count, options) => options?.kinds?.includes('native_image') ? [
      { kind: 'user_message', seq: 1, time: now, source: 'extension', messageId: 'q', message: { text: 'draw a fox', chars: 10, truncated: false } },
      { kind: 'native_image', seq: 2, time: now, source: 'extension', messageId: 'a', providerStatus: 'finished_successfully' }
    ] as never : original(id, count, options));
    try { expect(await claim({ text: 'make it brighter' })).toMatchObject({ coreMention: false }); }
    finally { vi.mocked(store.readRecentEvents).mockImplementation(original); }
    // One failed edit in between ("image generation is unavailable") still leaves the picture current.
    const turns = (...kinds: string[]) => vi.mocked(store.readRecentEvents).mockImplementation(async (id, count, options) => options?.kinds?.includes('native_image')
      ? kinds.map((kind, seq) => kind === 'q' ? { kind: 'user_message', seq, time: now, source: 'extension', messageId: `q${seq}`, message: { text: 'q', chars: 1, truncated: false } }
        : { kind: 'native_image', seq, time: now, source: 'extension', messageId: `a${seq}`, providerStatus: 'finished_successfully' }) as never
      : original(id, count, options));
    try {
      turns('q', 'image', 'q');
      expect(await claim({ text: 'make the boat red' })).toMatchObject({ coreMention: false });
      turns('q', 'image', 'q', 'q');
      expect(await claim({ text: 'make the boat red' })).not.toHaveProperty('coreMention');
    } finally { vi.mocked(store.readRecentEvents).mockImplementation(original); }
  });
  it('preserves messages beyond the former composer limit through admission, restart and browser claim', async () => {
    binding.finishEnabled = false;
    const text = 'Long user request. '.repeat(2000);
    const row = await enqueueInput(input({ text }));
    resetInputForTests();
    expect((await listInputs())[0]?.text).toBe(text.trim());
    expect(await claimBrowserInput(row.id, 'page', binding.conversationId)).toMatchObject({ text: text.trim(), deliveryText: text.trim() });
  });
  it('edits queued text beyond 16000 characters while retaining the message transport ceiling', async () => {
    const row = await enqueueInput(input({ mode: 'after-turn' }));
    const text = 'x'.repeat(32_000);
    expect(await editQueuedInput(row.id, text)).toBe(true);
    expect((await listInputs())[0]?.text).toBe(text);
    await expect(editQueuedInput(row.id, 'x'.repeat(96_001))).rejects.toThrow();
    expect((await listInputs())[0]?.text).toBe(text);
    expect(inputArgs.safeParse(input({ text: 'x'.repeat(96_001) })).success).toBe(false);
  });
  it('sends a direct message once more when the page proves ChatGPT did not take the clicked Send', async () => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    const direct = await enqueueInput(input());
    expect(await claimBrowserInput(direct.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(direct.id, 'native-page', binding.conversationId)).toBe(true);
    // Clicked in the second the turn ended: ChatGPT kept the text in its composer (VM 141, 2026-10-09).
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'plain-turn', time: 1001 };
    expect(await failBrowserInput(direct.id, 'native-page', 'Native Send did not take the message.')).toBe(true);
    expect((await listInputs()).find(row => row.id === direct.id)).toMatchObject({ state: 'queued', owner: null, notTakenRetries: 1 });
    expect((await listInputs()).find(row => row.id === direct.id)?.sendAuthorizedAt).toBeUndefined();
    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: direct.id })]);
    // A second refusal is reported, never retried forever.
    expect(await claimBrowserInput(direct.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(direct.id, 'native-page', binding.conversationId)).toBe(true);
    expect(await failBrowserInput(direct.id, 'native-page', 'Native Send did not take the message.')).toBe(true);
    expect((await listInputs()).find(row => row.id === direct.id)).toMatchObject({ state: 'failed', error: 'Not sent: ChatGPT did not accept the message.' });
    expect(await pendingBrowserInputs()).toEqual([]);
  });
  // 2.1.45 release round: a fresh tab drew its editor again while the app authorized the Send, and
  // the page never clicked. Held as "may already have been sent", the message was never sent.
  it('sends a message once more when the page withdrew its authorized Send before clicking', async () => {
    const direct = await enqueueInput(input());
    expect(await claimBrowserInput(direct.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(direct.id, 'native-page', binding.conversationId)).toBe(true);
    expect(await failBrowserInput(direct.id, 'native-page', 'Native Send was withdrawn before its click.')).toBe(true);
    expect((await listInputs()).find(row => row.id === direct.id)).toMatchObject({ state: 'queued', owner: null, notTakenRetries: 1 });
    expect((await listInputs()).find(row => row.id === direct.id)?.sendAuthorizedAt).toBeUndefined();
    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: direct.id })]);
    // A second withdrawal is reported, never retried forever.
    expect(await claimBrowserInput(direct.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(direct.id, 'native-page', binding.conversationId)).toBe(true);
    expect(await failBrowserInput(direct.id, 'native-page', 'Native Send was withdrawn before its click.')).toBe(true);
    expect((await listInputs()).find(row => row.id === direct.id)).toMatchObject({ state: 'failed', error: 'Not sent: ChatGPT did not accept the message.' });
    expect(await pendingBrowserInputs()).toEqual([]);
  });
  it('never advertises an idle scheduled browser message as eligible tool input', async () => {
    const scheduled = { scheduleId: randomUUID(), dueAt: now, late: false };
    const row = await enqueueInput(input({ scheduled }));
    expect(row).toMatchObject({ state: 'queued', mode: 'auto', transportIntent: 'browser', scheduled });
    expect(await hasEligibleToolInput(sessionId)).toBe(false);
    expect(await hasEligibleToolInput(sessionId, true)).toBe(false);
    expect(await offerToolInput(sessionId, binding.conversationId, 'active-tool', now)).toEqual([]);
    expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('queued');
  });
  it('keeps a cancelled authorized manual schedule intent until a late ACK proves delivery', async () => {
    await saveSchedule({ sessionId, text: 'Run the scheduled check', repeat: { kind: 'daily', at: '09:00' }, until: null }, now);
    let enqueueCalls = 0;
    const deps = {
      session: async (id: string) => ({ id, conversationId: binding.conversationId, activeTurnId: binding.activeTurnId }),
      enqueue: async (queued: InputArgs, options?: { notify?: boolean }) => {
        enqueueCalls++;
        await enqueueInput(queued, undefined, options);
        throw new Error('response lost after durable outbox commit');
      },
      inputs: async () => (await listInputs()).map(row => ({ id: row.id, state: row.state, deliveredAt: row.deliveredAt,
        scheduled: row.scheduled, sendAuthorizedAt: row.sendAuthorizedAt, deliveryProof: deliveryProof(row) })),
      log: vi.fn(), changed: vi.fn()
    };
    await expect(runScheduleNow(sessionId, now, deps)).rejects.toThrow('response lost after durable outbox commit');
    const [row] = await listInputs();
    expect(row?.scheduled).toBeDefined();
    expect(await claimBrowserInput(row!.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(row!.id, 'native-page', binding.conversationId)).toBe(true);
    expect(await cancelInput(row!.id)).toBe(true);
    expect((await listInputs())[0]).toMatchObject({ state: 'cancelled', sendAuthorizedAt: expect.any(Number) });
    expect(deliveryProof((await listInputs())[0]!)).toBe('unconfirmed');

    // A fresh main-process cache must keep the exact manual intent while the authorized send is ambiguous.
    resetInputForTests();
    await runDueSchedules(now + 30_000, deps);
    expect((await listSchedules())[0]?.manualRunIntent?.id).toBe(row!.id);
    expect(await runScheduleNow(sessionId, now + 31_000, deps)).toBe(false);
    expect(enqueueCalls).toBe(1);

    // A late receipt settles that same id; recovery must not mint a replacement.
    expect(await acknowledgeBrowserInput(row!.id, 'native-page', binding.conversationId, 'late-native-message')).toBe(true);
    expect(deliveryProof((await listInputs())[0]!)).toBe('sent');
    await runDueSchedules(now + 32_000, deps);
    const [settled] = await listSchedules();
    expect(settled?.manualRunIntent).toBeUndefined();
    expect(settled?.lastInputId).toBe(row!.id);
    expect(await listInputs()).toHaveLength(1);
    expect(enqueueCalls).toBe(1);
  });
  it('allows a manual schedule retry only after the exact no-send proof is durable', async () => {
    const schedule = await saveSchedule({ sessionId, text: 'Run the scheduled check', repeat: { kind: 'daily', at: '09:00' }, until: null }, now);
    let enqueueCalls = 0;
    const inputs = async () => (await listInputs()).map(row => ({ id: row.id, state: row.state, deliveredAt: row.deliveredAt,
      scheduled: row.scheduled, sendAuthorizedAt: row.sendAuthorizedAt, deliveryProof: deliveryProof(row) }));
    const deps = {
      session: async (id: string) => ({ id, conversationId: binding.conversationId, activeTurnId: binding.activeTurnId }),
      enqueue: async (queued: InputArgs, options?: { notify?: boolean }) => {
        enqueueCalls++;
        await enqueueInput(queued, undefined, options);
        if (enqueueCalls === 1) throw new Error('response lost after durable outbox commit');
      },
      inputs, log: vi.fn(), changed: vi.fn()
    };
    await expect(runScheduleNow(sessionId, now, deps)).rejects.toThrow('response lost after durable outbox commit');
    const [first] = await listInputs();
    expect(first?.scheduled?.scheduleId).toBe(schedule.id);
    expect(await claimBrowserInput(first!.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(first!.id, 'native-page', binding.conversationId)).toBe(true);
    expect(await failBrowserInput(first!.id, 'native-page', 'Native Send was withdrawn before its click.')).toBe(true);
    expect((await listInputs()).find(row => row.id === first!.id)).toMatchObject({ state: 'queued', notTakenRetries: 1 });
    expect(await claimBrowserInput(first!.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(first!.id, 'native-page', binding.conversationId)).toBe(true);
    expect(await failBrowserInput(first!.id, 'native-page', 'Native Send was withdrawn before its click.')).toBe(true);
    const provenNoSend = (await listInputs()).find(row => row.id === first!.id)!;
    expect(provenNoSend).toMatchObject({ state: 'failed', error: 'Not sent: ChatGPT did not accept the message.' });
    expect(deliveryProof(provenNoSend)).toBe('not_sent');

    expect(await runScheduleNow(sessionId, now + 1_000, deps)).toBe(true);
    const rows = (await listInputs()).filter(row => row.scheduled?.scheduleId === schedule.id);
    expect(rows).toHaveLength(2);
    const retry = rows.find(row => row.id !== first!.id)!;
    expect(retry).toMatchObject({ state: 'queued', scheduled: { scheduleId: schedule.id } });
    expect(retry.id).not.toBe(first!.id);
    expect((await listSchedules())[0]?.lastInputId).toBe(retry.id);
    expect((await listSchedules())[0]?.manualRunIntent).toBeUndefined();
    expect(enqueueCalls).toBe(2);
  });
  it('migrates a queued legacy Astra scheduled finish row to browser-only after-turn custody', async () => {
    const scheduled = { scheduleId: randomUUID(), dueAt: now, late: false };
    const id = randomUUID();
    const legacy: InputEntry = { ...input({ id, mode: 'finish', scheduled }), requestedMode: 'after-turn',
      delivery: 'tool', transportIntent: 'tool', toolTurnId: 'previous-turn',
      queuedTurn: { conversationId: binding.conversationId, turnId: 'previous-turn' },
      state: 'queued', owner: null, createdAt: now, conversationId: binding.conversationId };
    await writeDurableNow('session-input', [legacy]);
    resetInputForTests();
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'previous-turn', time: now - 1 };
    const info = vi.spyOn(logger, 'logInfo');

    const migrated = (await listInputs()).find(row => row.id === id)!;
    // One decision, one line, without the message text (CodeRabbit on #2063).
    expect(info.mock.calls.map(args => String(args[0]))).toContain('input: 1 scheduled message(s) moved to browser-only custody on load (legacy routing repaired)');
    expect(migrated).toMatchObject({ id, state: 'queued', mode: 'after-turn', transportIntent: 'browser', scheduled,
      queuedTurn: { conversationId: binding.conversationId, turnId: 'previous-turn' } });
    expect(migrated.requestedMode).toBeUndefined();
    expect(migrated.delivery).toBeUndefined();
    expect(migrated.toolTurnId).toBeUndefined();
    expect((await pendingBrowserInputs()).some(row => row.id === id)).toBe(true);
    expect(await claimBrowserInput(id, 'native-page', binding.conversationId, true)).toMatchObject({ id, state: 'browser' });
  });
  it('keeps a scheduled row behind pending user input and releases it after that input is acknowledged', async () => {
    const user = await enqueueInput(input({ text: 'User instruction first', dueAt: 0 }));
    const scheduled = { scheduleId: randomUUID(), dueAt: now, late: false };
    const run = await enqueueInput(input({ scheduled }));
    expect((await listInputs()).filter(row => row.scheduled)).toHaveLength(1);
    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: user.id })]);
    expect(await claimBrowserInput(run.id, 'native-page', binding.conversationId, true)).toBeNull();
    expect(await claimBrowserInput(user.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(user.id, 'native-page', binding.conversationId)).toBe(true);
    expect(await acknowledgeBrowserInput(user.id, 'native-page', binding.conversationId, 'user-message-receipt')).toBe(true);
    expect((await pendingBrowserInputs()).some(row => row.id === run.id)).toBe(true);
    expect(await claimBrowserInput(run.id, 'native-page', binding.conversationId, true)).toMatchObject({ id: run.id, state: 'browser' });
  });
  it('lets authored input take priority over an already queued scheduled row', async () => {
    const scheduled = { scheduleId: randomUUID(), dueAt: 0, late: false };
    const run = await enqueueInput(input({ dueAt: 0, scheduled }));
    const user = await enqueueInput(input({ text: 'A later authored instruction', dueAt: now }));
    expect(user.state).toBe('queued');
    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: user.id })]);
    expect(await claimBrowserInput(run.id, 'native-page', binding.conversationId, true)).toBeNull();
    expect(await claimBrowserInput(user.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(user.id, 'native-page', binding.conversationId)).toBe(true);
    expect(await acknowledgeBrowserInput(user.id, 'native-page', binding.conversationId, 'later-user-receipt')).toBe(true);
    expect((await pendingBrowserInputs()).some(entry => entry.id === run.id)).toBe(true);
    expect(await claimBrowserInput(run.id, 'native-page', binding.conversationId, true)).toMatchObject({ id: run.id, state: 'browser' });
  });
  it('releases a scheduled browser claim when an already queued user message becomes due before Send authorization', async () => {
    const user = await enqueueInput(input({ text: 'User work becomes due during scheduled claim', dueAt: now + 1_000 }));
    const scheduled = await enqueueInput(input({ dueAt: 0, scheduled: { scheduleId: randomUUID(), dueAt: 0, late: false } }));
    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: scheduled.id })]);
    expect(await claimBrowserInput(scheduled.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    await expect(enqueueInput(input({ text: 'New work after native claim', dueAt: now })))
      .rejects.toThrow('One message is already awaiting delivery');
    now += 1_001;
    const info = vi.spyOn(logger, 'logInfo');
    expect(await authorizeBrowserInput(scheduled.id, 'native-page', binding.conversationId)).toBe(false);
    expect(info.mock.calls.map(args => String(args[0]))).toContain(`input ${scheduled.id}: scheduled claim released before Send: authored work arrived first`);
    expect((await listInputs()).find(row => row.id === scheduled.id)).toMatchObject({ state: 'queued', owner: null });
    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: user.id })]);
    expect(await claimBrowserInput(user.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(user.id, 'native-page', binding.conversationId)).toBe(true);
    expect(await acknowledgeBrowserInput(user.id, 'native-page', binding.conversationId, 'late-user-work-receipt')).toBe(true);
    expect((await pendingBrowserInputs()).some(row => row.id === scheduled.id)).toBe(true);
    expect(await claimBrowserInput(scheduled.id, 'native-page', binding.conversationId, true)).toMatchObject({ id: scheduled.id, state: 'browser' });
  });
  it('releases a scheduled browser claim and says why when the chat moved on before Send authorization', async () => {
    const scheduled = await enqueueInput(input({ dueAt: 0, scheduled: { scheduleId: randomUUID(), dueAt: 0, late: false } }));
    expect(await claimBrowserInput(scheduled.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    const info = vi.spyOn(logger, 'logInfo');
    // The session moved to another chat (a Compact & Resume) after the page claimed the row.
    const previous = binding.conversationId;
    binding.conversationId = 'conversation-moved-on';
    expect(await authorizeBrowserInput(scheduled.id, 'native-page', previous)).toBe(false);
    expect(info.mock.calls.map(args => String(args[0]))).toContain(`input ${scheduled.id}: scheduled claim released before Send: the chat moved on or the browser may no longer take it`);
    expect((await listInputs()).find(row => row.id === scheduled.id)).toMatchObject({ state: 'queued', owner: null });
  });
  async function rebindDuringAuthorization(scheduled: boolean, writeDuration = 0, fallbackDuration = 0) {
    const row = await enqueueInput(input(scheduled ? {
      scheduled: { scheduleId: randomUUID(), dueAt: 0, late: false }
    } : {}));
    const oldChat = binding.conversationId;
    const newChat = 'conversation-moved-on';
    if (scheduled && writeDuration > 0) {
      expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: row.id })]);
      now += 45_000;
      expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ scheduledPickupMs: 45_000 });
    }
    expect(await claimBrowserInput(row.id, 'old-page', oldChat, true)).not.toBeNull();
    await listInputs(); // Persist any scheduled clock cleanup before intercepting authorization.
    const rename = fs.rename;
    const swap = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      await rename(...args);
      now += writeDuration;
      binding.conversationId = newChat;
    }).mockImplementationOnce(async (...args) => {
      now += fallbackDuration;
      await rename(...args);
    });
    try {
      expect(await authorizeBrowserInput(row.id, 'old-page', oldChat)).toBe(false);
      expect(swap).toHaveBeenCalled();
    } finally {
      swap.mockRestore();
    }
    return { row, oldChat, newChat };
  }

  it.each([false, true])('moves one Send to the new chat after a rebind during authorization (scheduled=%s)', async scheduled => {
    const { row, oldChat, newChat } = await rebindDuringAuthorization(scheduled);
    resetInputForTests();

    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: row.id, conversationId: newChat })]);
    expect(await claimBrowserInput(row.id, 'old-page', oldChat, true)).toBeNull();
    const claimed = await claimBrowserInput(row.id, 'new-page', newChat, true);
    expect(claimed).toMatchObject({ id: row.id, text: expect.stringContaining(row.text) });
    expect(await authorizeBrowserInput(row.id, 'new-page', newChat)).toBe(true);
    expect(await authorizeBrowserInput(row.id, 'new-page', newChat)).toBe(false);
    expect(await acknowledgeBrowserInput(row.id, 'new-page', newChat, 'native-message')).toBe(true);
    expect(await acknowledgeBrowserInput(row.id, 'new-page', newChat, 'native-message')).toBe(true);
    expect((await listInputs()).filter(input => input.id === row.id)).toEqual([
      expect.objectContaining({ state: 'sent', conversationId: newChat, messageId: 'native-message' })
    ]);
    expect(await pendingBrowserInputs()).toEqual([]);
  });

  it.each([59_999, 60_000])('gives the new chat its own pickup window after a slow authorization write (%d ms)', async elapsed => {
    binding.finishEnabled = false;
    const { row, oldChat, newChat } = await rebindDuringAuthorization(false, 65_000);
    const later = await seedLegacyInput(input({ text: 'A later message' }));
    now += elapsed;
    resetInputForTests();

    if (elapsed < 60_000) {
      expect((await pendingBrowserInputs()).map(entry => entry.id)).toEqual([row.id, later.id]);
      expect(await claimBrowserInput(row.id, 'old-page', oldChat, true)).toBeNull();
      expect(await claimBrowserInput(row.id, 'new-page', newChat, true)).toMatchObject({ id: row.id });
    } else {
      expect(await claimBrowserInput(row.id, 'new-page', newChat, true)).toBeNull();
    }
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({
      id: row.id, createdAt: row.createdAt, dueAt: row.dueAt, state: elapsed < 60_000 ? 'browser' : 'failed'
    });
  });

  it('gives the replacement a full pickup minute after a slow fallback write', async () => {
    binding.finishEnabled = false;
    const { row, newChat } = await rebindDuringAuthorization(false, 0, 65_000);
    resetInputForTests();
    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: row.id, conversationId: newChat })]);
    await flushDurable();
    now += 59_999;
    resetInputForTests();
    expect(await claimBrowserInput(row.id, 'new-page', newChat, true)).toMatchObject({ id: row.id });
  });

  it('offers the replacement before writing its pickup timestamp', async () => {
    binding.finishEnabled = false;
    const { row, newChat } = await rebindDuringAuthorization(false);
    resetInputForTests();
    const pickupStartedAt = now;
    const rename = fs.rename;
    const gate = faultGate();
    const checkpoint = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      await gate.hold();
      await rename(...args);
    });
    const offered = pendingBrowserInputs();
    let flushing: Promise<void> | undefined;
    try {
      expect(await Promise.race([offered, gate.entered.then(() => 'offer blocked by checkpoint')]))
        .toEqual([expect.objectContaining({ id: row.id, conversationId: newChat })]);
      flushing = flushDurable();
      await gate.entered;
      expect((await readDurable<InputEntry[]>('session-input'))?.[0]?.rebindPickupAt).toBeNull();
      now += 65_000;
      gate.release();
      await flushing;
      expect(checkpoint).toHaveBeenCalledOnce();
      expect((await readDurable<InputEntry[]>('session-input'))?.[0]?.rebindPickupAt).toBe(pickupStartedAt);

      // The page was offered the row before the checkpoint. Time since that
      // offer counts even while the separately queued checkpoint is stalled.
      resetInputForTests();
      expect(await claimBrowserInput(row.id, 'new-page', newChat, true)).toBeNull();
      expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'failed', pickupFailedAt: now });
    } finally {
      gate.release();
      await Promise.allSettled([offered, flushing]);
      checkpoint.mockRestore();
    }
  });

  it('keeps an ambiguous durable Send authorization from replaying on restart', async () => {
    binding.finishEnabled = false;
    const row = await enqueueInput(input());
    const oldChat = binding.conversationId;
    const newChat = 'conversation-moved-on';
    expect(await claimBrowserInput(row.id, 'old-page', oldChat, true)).not.toBeNull();
    const rename = fs.rename;
    let beforeFallback: InputEntry[] | null = null;
    const save = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      await rename(...args);
      beforeFallback = await readDurable<InputEntry[]>('session-input');
      binding.conversationId = newChat;
    });
    try {
      expect(await authorizeBrowserInput(row.id, 'old-page', oldChat)).toBe(false);
    } finally {
      save.mockRestore();
    }

    expect(beforeFallback).toEqual([expect.objectContaining({ id: row.id, owner: 'old-page',
      conversationId: oldChat, state: 'browser', sendAuthorizedAt: expect.any(Number) })]);
    await writeDurableNow('session-input', beforeFallback);
    resetInputForTests();
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await claimBrowserInput(row.id, 'new-page', newChat, true)).toBeNull();
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({
      id: row.id, owner: 'old-page', conversationId: oldChat, sendAuthorizedAt: expect.any(Number)
    });
  });

  it('starts a fresh scheduled pickup minute upon offering the requeued row', async () => {
    const { row, newChat } = await rebindDuringAuthorization(true, 65_000);
    resetInputForTests();
    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: row.id, conversationId: newChat })]);
    expect((await listInputs()).find(entry => entry.id === row.id)?.scheduledPickupMs).toBeUndefined();
    now += 59_999;
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'queued', scheduledPickupMs: 59_999 });
    expect(await claimBrowserInput(row.id, 'new-page', newChat, true)).toMatchObject({ id: row.id });
  });

  it('refuses to rewrite a durable outbox with a damaged rebind pickup timestamp', async () => {
    const row = await enqueueInput(input());
    const damaged = [{ ...row, rebindPickupAt: 'unknown' }];
    await writeDurableNow('session-input', damaged);
    resetInputForTests();
    await expect(enqueueInput(input())).rejects.toThrow('The message outbox could not be read safely');
    expect(await readDurable('session-input')).toEqual(damaged);
  });

  it.each([false, true])('ignores a late acknowledgment from the old chat after a rebind (scheduled=%s)', async scheduled => {
    const { row, oldChat, newChat } = await rebindDuringAuthorization(scheduled);
    expect(await acknowledgeBrowserInput(row.id, 'old-page', oldChat, 'stale-receipt')).toBe(false);
    resetInputForTests();
    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: row.id, conversationId: newChat })]);
    expect(await claimBrowserInput(row.id, 'new-page', newChat, true)).not.toBeNull();
    expect(await authorizeBrowserInput(row.id, 'new-page', newChat)).toBe(true);
    expect(await acknowledgeBrowserInput(row.id, 'old-page', oldChat, 'stale-receipt')).toBe(false);
    expect(await acknowledgeBrowserInput(row.id, 'new-page', newChat, 'native-message')).toBe(true);
    expect(await acknowledgeBrowserInput(row.id, 'old-page', oldChat, 'stale-receipt')).toBe(false);
    expect((await listInputs()).filter(input => input.id === row.id)).toEqual([
      expect.objectContaining({ state: 'sent', conversationId: newChat, messageId: 'native-message' })
    ]);
  });

  it('says a scheduled claim was released only once the release is saved (a failed write leaves the claim and no line)', async () => {
    const releaseLines = (info: { mock: { calls: unknown[][] } }) => info.mock.calls.map(args => String(args[0])).filter(line => line.includes('scheduled claim released'));
    // Authored work arrived first.
    const user = await enqueueInput(input({ text: 'User work becomes due during scheduled claim', dueAt: now + 1_000 }));
    const scheduled = await enqueueInput(input({ dueAt: 0, scheduled: { scheduleId: randomUUID(), dueAt: 0, late: false } }));
    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: scheduled.id })]);
    expect(await claimBrowserInput(scheduled.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    now += 1_001;
    const info = vi.spyOn(logger, 'logInfo');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk busy'));
    await expect(authorizeBrowserInput(scheduled.id, 'native-page', binding.conversationId)).rejects.toThrow('disk busy');
    await flushDurable();
    expect(releaseLines(info)).toEqual([]);
    expect(user.id).not.toBe(scheduled.id);
    // The chat moved on.
    resetInputForTests();
    await writeDurableNow('session-input', []); resetInputForTests();
    const other = await enqueueInput(input({ dueAt: 0, scheduled: { scheduleId: randomUUID(), dueAt: 0, late: false } }));
    expect(await claimBrowserInput(other.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    const previous = binding.conversationId;
    binding.conversationId = 'conversation-moved-on';
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk busy'));
    await expect(authorizeBrowserInput(other.id, 'native-page', previous)).rejects.toThrow('disk busy');
    await flushDurable();
    expect(releaseLines(info)).toEqual([]);
  });
  it('says a timed-out scheduled claim was released only once the release is saved', async () => {
    const scheduled = { scheduleId: randomUUID(), dueAt: now, late: false };
    const id = randomUUID();
    const claim: InputEntry = { ...input({ id, scheduled }), state: 'browser', owner: 'legacy-page', createdAt: now, offeredAt: now,
      requiresAuthorization: true, conversationId: binding.conversationId };
    await writeDurableNow('session-input', [claim]);
    resetInputForTests();
    now += 60_001;
    const info = vi.spyOn(logger, 'logInfo');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk busy'));
    await expect(listInputs()).rejects.toThrow('disk busy');
    await flushDurable();
    expect(info.mock.calls.map(args => String(args[0])).filter(line => line.includes('scheduled claim released'))).toEqual([]);
  });
  it('does not let a scheduled after-turn row block an ordinary finish tool head', async () => {
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'previous-turn', time: now - 1 };
    const scheduled = await seedLegacyInput(input({ mode: 'after-turn', scheduled: { scheduleId: randomUUID(), dueAt: now, late: false } }));
    const ordinary = await enqueueInput(input({ mode: 'finish', text: 'Ordinary finish checkpoint' }));
    const offered = await offerToolInput(sessionId, binding.conversationId, 'active-tool', now, true);
    expect(offered.some(row => row.text.includes('Ordinary finish checkpoint'))).toBe(true);
    expect((await listInputs()).find(row => row.id === ordinary.id)?.state).toBe('tool');
    expect((await listInputs()).find(row => row.id === scheduled.id)?.state).toBe('queued');
  });
  it('repairs only a never-authorized legacy Astra scheduled browser claim after timeout', async () => {
    const scheduled = { scheduleId: randomUUID(), dueAt: now, late: false };
    const authorizedSchedule = { scheduleId: randomUUID(), dueAt: now, late: false };
    const id = randomUUID();
    const authorizedId = randomUUID();
    const legacyClaim: InputEntry = { ...input({ id, mode: 'finish', scheduled }), requestedMode: 'after-turn',
      delivery: 'tool', transportIntent: 'tool', toolTurnId: 'legacy-turn', completedTurnId: 'legacy-turn',
      queuedTurn: { conversationId: binding.conversationId, turnId: 'legacy-turn' },
      state: 'browser', owner: 'legacy-page', createdAt: now, offeredAt: now, requiresAuthorization: true,
      conversationId: binding.conversationId };
    const authorized: InputEntry = { ...input({ id: authorizedId, sessionId: 'session-two', mode: 'finish', scheduled: authorizedSchedule }),
      requestedMode: 'after-turn', delivery: 'tool', transportIntent: 'tool', toolTurnId: 'authorized-turn',
      queuedTurn: { conversationId: 'conversation-b', turnId: 'authorized-turn' },
      state: 'browser', owner: 'authorized-page', createdAt: now, offeredAt: now, requiresAuthorization: true,
      sendAuthorizedAt: now, conversationId: 'conversation-b' };
    await writeDurableNow('session-input', [legacyClaim, authorized]);
    resetInputForTests();
    now += 60_001;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'legacy-turn', time: now - 1 };
    const info = vi.spyOn(logger, 'logInfo');

    const rows = await listInputs();
    expect(info.mock.calls.map(args => String(args[0]))).toContain(`input ${id}: scheduled claim released: its browser never authorized Send before the timeout; it queues again`);
    const repaired = rows.find(row => row.id === id)!;
    expect(repaired).toMatchObject({ id, state: 'queued', mode: 'after-turn', transportIntent: 'browser', scheduled,
      queuedTurn: { conversationId: binding.conversationId, turnId: 'legacy-turn' } });
    expect(repaired.delivery).toBeUndefined();
    expect(repaired.toolTurnId).toBeUndefined();
    const stillAmbiguous = rows.find(row => row.id === authorizedId)!;
    expect(stillAmbiguous).toMatchObject({ state: 'browser', sendAuthorizedAt: now - 60_001, scheduled: authorizedSchedule });
    expect(deliveryProof(stillAmbiguous)).toBe('unconfirmed');
    expect(await pendingBrowserInputs()).toContainEqual(expect.objectContaining({ id }));
    expect(await claimBrowserInput(id, 'native-page', binding.conversationId, true)).toMatchObject({ id, state: 'browser' });
    expect(await claimBrowserInput(authorizedId, 'authorized-page', 'conversation-b', true)).toBeNull();
  });
  it('keeps scheduled delivery browser-only during exact bridge activity without requiring a missing turn boundary', async () => {
    let activity: { possible: boolean; exact: boolean; turnId?: string } = { possible: true, exact: true, turnId: 'bridge-only-turn' };
    configureInputDelivery({ applyAutomation: automate, changed, recoveryAllowed: () => binding.recoveryAllowed, activity: () => activity });
    const scheduled = { scheduleId: randomUUID(), dueAt: now, late: false };
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'previous-turn', time: now - 1 };
    const row = await enqueueInput(input({ scheduled }));
    expect(row).toMatchObject({ state: 'queued', mode: 'auto', transportIntent: 'browser' });
    expect(row.queuedTurn).toBeUndefined();
    expect(await pendingBrowserInputs()).toEqual([]);
    now += 120_000;
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'queued' });

    // Restart and retry the same scheduled UUID while the exact bridge activity is still live.
    resetInputForTests();
    expect((await enqueueInput(input({ id: row.id, scheduled }))).id).toBe(row.id);
    activity = { possible: false, exact: false };
    expect((await pendingBrowserInputs()).some(entry => entry.id === row.id)).toBe(true);
    expect(await claimBrowserInput(row.id, 'native-page', binding.conversationId, true)).toMatchObject({ id: row.id, state: 'browser' });
  });
  it('retries an authorized scheduled browser Send once after the page proves it was withdrawn before clicking', async () => {
    const scheduled = { scheduleId: randomUUID(), dueAt: now, late: false };
    const row = await seedLegacyInput(input({ mode: 'after-turn', scheduled }));
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'previous-turn', time: now };
    expect(await claimBrowserInput(row.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(row.id, 'native-page', binding.conversationId)).toBe(true);
    binding.activeTurnId = 'new-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'new-turn', time: now };
    expect(await failBrowserInput(row.id, 'native-page', 'Native Send was withdrawn before its click.')).toBe(true);
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({
      id: row.id, state: 'queued', owner: null, mode: 'after-turn', notTakenRetries: 1
    });
    expect((await listInputs()).find(entry => entry.id === row.id)?.completedTurnId).toBeUndefined();
    expect(await pendingBrowserInputs()).toEqual([]);
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'new-turn', time: now + 1 };
    expect((await pendingBrowserInputs()).some(entry => entry.id === row.id)).toBe(true);
    expect(await claimBrowserInput(row.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(row.id, 'native-page', binding.conversationId)).toBe(true);
    expect(await failBrowserInput(row.id, 'native-page', 'Native Send was withdrawn before its click.')).toBe(true);
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({
      state: 'failed', error: 'Not sent: ChatGPT did not accept the message.'
    });
    expect(deliveryProof((await listInputs()).find(entry => entry.id === row.id)!)).toBe('not_sent');
  });
  it('keeps an unauthorized claim as it is when the page reports a withdrawn Send', async () => {
    const direct = await enqueueInput(input());
    expect(await claimBrowserInput(direct.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    const before = (await listInputs()).find(row => row.id === direct.id);
    expect(await failBrowserInput(direct.id, 'native-page', 'Native Send was withdrawn before its click.')).toBe(false);
    expect((await listInputs()).find(row => row.id === direct.id)).toEqual(before);
  });
  // #1402: turns past ~35 minutes break; a native send into the running turn ends it as interrupted
  // and continues in a fresh one, a command in flight keeping its result (measured 2026-10-09).
  it('does not count time held by the send check against the 60-second browser pickup deadline (CodeRabbit)', async () => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    const row = await fileRotationInput(sessionId, 'plain-turn');
    expect(row).toMatchObject({ purpose: 'rotation', transportIntent: 'browser', state: 'queued' });
    // Held at 50 s and again at 80 s, as the program keeps saying no.
    now += 50_000;
    expect(await holdInputForSendCheck(row!.id, 1, 'not now', true)).toBe(true);
    now += 30_000;
    expect(await holdInputForSendCheck(row!.id, 2, 'not now', true)).toBe(true);
    now += 25_000;
    expect((await listInputs()).find(entry => entry.id === row!.id)).toMatchObject({ state: 'queued' });
    // Released at 110 s: the browser gets its full minute from there, and no more.
    now += 5_000 + 59_000;
    expect((await listInputs()).find(entry => entry.id === row!.id)).toMatchObject({ state: 'queued' });
    now += 2_000;
    expect((await listInputs()).find(entry => entry.id === row!.id)).toMatchObject({ state: 'failed',
      error: 'Not sent: the browser did not pick up this message within 60 seconds.' });
  });

  it('files one rotation into the running turn as an automatic message, only when nothing else waits', async () => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    expect(await fileRotationInput(sessionId, 'other-turn')).toBeNull();
    const row = await fileRotationInput(sessionId, 'plain-turn');
    expect(row).toMatchObject({ purpose: 'rotation', authoredSource: 'none', mode: 'auto', transportIntent: 'browser',
      directTurn: { id: 'plain-turn' }, conversationId: binding.conversationId, state: 'queued' });
    expect(row!.text).toMatch(/continue/i);
    // One at a time: a second rotation, or one beside another pending message, is not filed.
    expect(await fileRotationInput(sessionId, 'plain-turn')).toBeNull();
    // A message of the user's own replaces a rotation that was never handed out.
    const own = await enqueueInput(input({ text: 'Also check the tests' }));
    expect((await listInputs()).find(entry => entry.id === row!.id)).toMatchObject({ state: 'cancelled' });
    expect(own.state).toBe('queued');
  });
  // #2187 (Neinndall, 2026-11-14): a rotation prompt came back recorded as the person's own message, so the timeline
  // labelled it "Steered active turn". The app's own send is marked automatic when it returns, like a Goal follow-up.
  it.each([
    ['into the running turn', async () => { binding.activeTurnId = 'plain-turn'; return fileRotationInput(sessionId, 'plain-turn'); }],
    ['after a Stop', async () => { binding.activeTurnId = null; return fileRotationContinueAfterStop(sessionId, 'stopped-turn', binding.conversationId); }]
  ] as const)('notes a rotation continue filed %s, so the recorder marks the returning message automatic', async (_name, file) => {
    resetAutomaticRepliesForTests();
    binding.model = 'gpt-5.6-sol';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    const row = await file();
    expect(row).toMatchObject({ purpose: 'rotation' });
    // ChatGPT stores inserted text Markdown-escaped; the same text in another chat, or a different text, is not it.
    expect(takeAutomaticReply('another-chat', row!.text)).toBe(false);
    expect(takeAutomaticReply(binding.conversationId, 'Continue with something else')).toBe(false);
    expect(takeAutomaticReply(binding.conversationId, row!.text.split('(').join('\\(').split(')').join('\\)'))).toBe(true);
    // Used up: the same text typed later is the person's.
    expect(takeAutomaticReply(binding.conversationId, row!.text)).toBe(false);
  });
  it('files no rotation for a Pro turn or a blocked chat', async () => {
    binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    binding.model = 'gpt-5.6-pro';
    expect(await fileRotationInput(sessionId, 'plain-turn')).toBeNull();
    binding.model = 'gpt-5.6-sol'; binding.blocked = true;
    expect(await fileRotationInput(sessionId, 'plain-turn')).toBeNull();
  });
  it('drops a rotation the page could not take, instead of keeping it for after the turn', async () => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    const row = await fileRotationInput(sessionId, 'plain-turn');
    expect(await claimBrowserInput(row!.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    now += 60_001;
    const after = (await listInputs()).find(entry => entry.id === row!.id);
    expect(after?.state).not.toBe('queued');
    expect(after?.mode).toBe('auto');
  });

  it('still never replays a clicked Send whose result the page could not prove', async () => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    const direct = await enqueueInput(input());
    expect(await claimBrowserInput(direct.id, 'native-page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(direct.id, 'native-page', binding.conversationId)).toBe(true);
    expect(await failBrowserInput(direct.id, 'native-page', 'Native Send receipt was not confirmed.')).toBe(true);
    expect((await listInputs()).find(row => row.id === direct.id)).toMatchObject({ state: 'cancelled' });
    expect(await pendingBrowserInputs()).toEqual([]);
  });
  it('sends a tool-free non-Pro correction through one durable browser claim and native receipt', async () => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    binding.lastToolCallAt = 800; // Earlier turns do not change this turn's menu.
    expect(await sessionInputPolicy(sessionId)).toMatchObject({ canInject: false, directTurn: { id: 'plain-turn', startedAt: 900 } });
    const direct = await enqueueInput(input());
    expect(direct).toMatchObject({ transportIntent: 'browser', directTurn: { id: 'plain-turn' } });
    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: direct.id, directTurn: direct.directTurn })]);
    const claim = await claimBrowserInput(direct.id, 'native-page', binding.conversationId, true);
    expect(claim?.directTurn).toEqual(direct.directTurn);
    expect(await offerToolInput(sessionId, binding.conversationId, 'racing-tool', now)).toEqual([]);
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'stopped', turnId: 'plain-turn', time: 1001 };
    expect(await authorizeBrowserInput(direct.id, 'native-page', binding.conversationId)).toBe(true);
    expect(await authorizeBrowserInput(direct.id, 'native-page', binding.conversationId)).toBe(false);
    expect(await acknowledgeBrowserInput(direct.id, 'native-page', binding.conversationId, 'native-message')).toBe(true);
    expect((await listInputs())[0]).toMatchObject({ state: 'sent', messageId: 'native-message' });
  });

  // A message inside a tool result never reached the model on GPT-5.6/6 (#1231): Inject now goes
  // through ChatGPT's composer whenever the running turn takes a message, tool calls or not.
  it('sends an explicit Inject now into the running turn through the composer, tool calls or not', async () => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    binding.lastToolCallAt = 950;
    const row = await enqueueInput(input({ delivery: 'tool' }));
    expect(row).toMatchObject({ state: 'queued', transportIntent: 'browser', directTurn: { id: 'plain-turn' } });
    expect(row.delivery).toBeUndefined();
    expect(row.toolTurnId).toBeUndefined();
    expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: row.id, directTurn: row.directTurn })]);
    expect(await offerToolInput(sessionId, binding.conversationId, 'later-call', now)).toEqual([]);
  });

  // 2026-10-12, GPT-6 Thinking: the page kept closing a turn whose request kept calling tools, and four
  // messages in a row were folded into tool results the user never saw and the model did not act on.
  it.each([false, true])('never folds your text into a tool result on a model that is not Pro, even without a direct turn (explicit Inject now: %s)', async explicit => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    // The newest boundary is an end the page reported early: there is no direct turn to join.
    binding.end = { kind: 'turn_end', outcome: 'stopped', turnId: 'plain-turn', time: 900 };
    const row = await enqueueInput(input({ text: 'Use the reference code', ...(explicit ? { delivery: 'tool' as const } : {}) }));
    expect(row).toMatchObject({ state: 'queued' });
    expect(row.directTurn).toBeUndefined();
    expect(row.delivery).toBeUndefined();
    expect(row.toolTurnId).toBeUndefined();
    expect(row.transportIntent).not.toBe('tool');
    expect(await offerToolInput(sessionId, binding.conversationId, 'busy-call', now)).toEqual([]);
    expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('queued');
    // Once the turn is over, the browser sends it through ChatGPT's composer.
    binding.activeTurnId = null;
    expect((await pendingBrowserInputs()).map(entry => entry.id)).toContain(row.id);
  });

  it('keeps an explicit injection on a Pro turn in its tool result without browser fallback', async () => {
    binding.model = 'gpt-5.6-pro'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    binding.lastToolCallAt = 800;
    const row = await enqueueInput(input({ delivery: 'tool' }));
    expect(row).toMatchObject({ state: 'queued', delivery: 'tool', transportIntent: 'tool', toolTurnId: 'plain-turn' });
    expect(row.directTurn).toBeUndefined();
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await claimBrowserInput(row.id, 'native-page', binding.conversationId, true)).toBeNull();
    expect(await offerToolInput(sessionId, 'foreign-conversation', 'foreign-call', now)).toEqual([]);
    expect(await offerToolInput(sessionId, binding.conversationId, 'first-exact-call', now)).toEqual([
      { text: row.text, images: [] }
    ]);
  });

  it('fails an explicit injection visibly when its exact turn ends without a tool', async () => {
    binding.model = 'gpt-5.6-pro'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    const row = await enqueueInput(input({ delivery: 'tool' }));
    resetInputForTests();
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'plain-turn', time: 1001 };
    expect(await pendingBrowserInputs()).toEqual([]);
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({
      state: 'failed',
      error: 'Not injected: the selected turn ended before an eligible tool call.'
    });
    binding.activeTurnId = 'next-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'next-turn', time: 1002 };
    expect(await offerToolInput(sessionId, binding.conversationId, 'next-turn-call', now + 2)).toEqual([]);
  });

  it('does not leak a restarted explicit injection into a newer inactive turn', async () => {
    binding.model = 'gpt-5.6-pro'; binding.activeTurnId = 'original-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'original-turn', time: 900 };
    const row = await enqueueInput(input({ delivery: 'tool' }));
    resetInputForTests();
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'newer-turn', time: 1001 };
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'failed' });
    expect(await offerToolInput(sessionId, binding.conversationId, 'newer-call', now + 1)).toEqual([]);
  });

  it.each(['gpt-5-pro', 'gpt-5.6-pro', 'gpt-6-astra', 'gpt-6-pro'])('keeps %s on MCP injection before its first call', async model => {
    binding.model = model; binding.activeTurnId = 'pro-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'pro-turn', time: 900 };
    expect(await sessionInputPolicy(sessionId)).toMatchObject({ canInject: true, directTurn: null });
    expect(await enqueueInput(input())).toMatchObject({ transportIntent: 'tool' });
    expect(await pendingBrowserInputs()).toEqual([]);
  });

  it.each(['pro', 'unknown'] as const)('does not interrupt %s turn ownership after the picker changes to Sol', async model => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'original-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'original-turn', time: 900 };
    expect(await sessionInputPolicy(sessionId, { exact: true, possible: true, model })).toMatchObject({ canInject: true, directTurn: null });
  });

  it('keeps an unsubmitted direct correction when its turn calls a tool', async () => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    const direct = await enqueueInput(input());
    await claimBrowserInput(direct.id, 'native-page', binding.conversationId, true);
    binding.lastToolCallAt = 950;
    expect(await authorizeBrowserInput(direct.id, 'native-page', 'conversation-a')).toBe(true);
  });

  it.each(['turn', 'rebind', 'blocked'])('revokes an unsubmitted direct correction after %s changes', async change => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    const direct = await enqueueInput(input());
    await claimBrowserInput(direct.id, 'native-page', binding.conversationId, true);
    if (change === 'turn') { binding.activeTurnId = 'new-turn'; binding.end = { ...binding.end, turnId: 'new-turn', time: 1001 }; }
    if (change === 'rebind') binding.conversationId = 'conversation-b';
    if (change === 'blocked') binding.blocked = true;
    expect(await authorizeBrowserInput(direct.id, 'native-page', 'conversation-a')).toBe(false);
  });

  it('keeps direct delivery through the turn\'s running and finished MCP calls, and moves to the next turn', async () => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    const context: CallContext = { startedAt: 950, transportKey: null, agent: null, outcome: null,
      caller: { conversationId: binding.conversationId, requestId: 'first-call', transportKey: null }, evidence: emptyEvidence() };
    await trackInFlight(context, async () => {
      expect(await sessionInputPolicy(sessionId)).toMatchObject({ canInject: false, directTurn: { id: 'plain-turn' } });
      binding.lastToolCallAt = 950;
    });
    expect(await sessionInputPolicy(sessionId)).toMatchObject({ canInject: false, directTurn: { id: 'plain-turn' } });
    binding.activeTurnId = 'next-turn'; binding.end = { ...binding.end, turnId: 'next-turn', time: 1001 };
    expect(await sessionInputPolicy(sessionId)).toMatchObject({ canInject: false, directTurn: { id: 'next-turn' } });
    const after = await enqueueInput(input({ mode: 'after-turn' }));
    expect(after.directTurn).toBeUndefined();
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await offerToolInput(sessionId, binding.conversationId, 'later-tool', now)).toEqual([]);
  });

  it('acknowledges prior tool delivery at call ingress without consuming the next queued stage', async () => {
    const previous = await enqueueInput(input({ text: 'Already delivered' }));
    await offerToolInput(sessionId, binding.conversationId, 'same-server-request', now);
    const nextStage = await enqueueInput(input({ text: 'Still queued', mode: 'finish' }));
    await acknowledgeToolInput(sessionId, binding.conversationId, 'same-server-request', now);
    expect((await listInputs()).find(row => row.id === previous.id)?.state).toBe('tool');
    now += 1;
    await acknowledgeToolInput(sessionId, 'different-conversation', 'same-server-request', now);
    expect((await listInputs()).find(row => row.id === previous.id)?.state).toBe('tool');
    await acknowledgeToolInput(sessionId, binding.conversationId, 'same-server-request', now);
    const rows = await listInputs();
    expect(rows.find(row => row.id === previous.id)).toMatchObject({ state: 'sent', messageId: `input:${previous.id}` });
    expect(rows.find(row => row.id === nextStage.id)?.state).toBe('queued');
    expect(await hasEligibleToolInput(sessionId)).toBe(false);
    expect(await hasEligibleToolInput(sessionId, true)).toBe(true);
  });

  it.each([3, 5])('adds the configured %s-minute reminder once per delivery, preserving each authored message and staged boundary', async lead => {
    binding.leadMinutes = lead;
    const direct = await enqueueInput(input({ text: 'Check the new requirement' }));
    const stage = await enqueueInput(input({ text: 'Verify the next stage', mode: 'finish' }));
    const first = await offerToolInputBatch(sessionId, binding.conversationId, 'ordinary-tool', now, true);
    expect(first.messages).toEqual([{ text: direct.text, images: [] }]);
    expect(first.reminder).toContain(`about ${lead} minutes of final verification remain`);
    expect(first.reminder).toContain('only when the requested implementation is complete');
    expect(first.reminder).toContain('New instructions extend the work; they do not require another finish call');
    now += 1;
    const second = await offerToolInputBatch(sessionId, binding.conversationId, 'finish-tool', now, true);
    expect(second.messages).toEqual([{ text: stage.text, images: [] }]);
    expect(second.reminder).toContain(`about ${lead} minutes of final verification remain`);
    expect(second.reminder.match(/Use session_finish/g)).toHaveLength(1);
    const rows = await listInputs();
    expect(rows.find(row => row.id === direct.id)?.text).toBe('Check the new requirement');
    expect(rows.find(row => row.id === stage.id)?.text).toBe('Verify the next stage');
    expect(rows.find(row => row.id === stage.id)?.deliveryText).toBe('Verify the next stage');
  });
  it.each(['other-model', 'disabled', 'released', 'helper', 'worker'])('does not add an Astra finish reminder when %s', async condition => {
    if (condition === 'other-model') binding.model = 'gpt-5.6-sol';
    if (condition === 'disabled') binding.finishEnabled = false;
    if (condition === 'released') binding.finishReleased = true;
    if (condition === 'helper' || condition === 'worker') binding.origin = condition;
    await enqueueInput(input());
    const result = await offerToolInputBatch(sessionId, binding.conversationId, 'ordinary-tool', now, true);
    // On a model that is not Pro your text waits for the composer instead of a tool result (#1231).
    expect(result.messages).toHaveLength(condition === 'other-model' ? 0 : 1);
    expect(result.reminder).toBe('');
  });

  it('supersedes only the receiving session Goal and preserves another session queued Goal across restart', async () => {
    binding.goalEnabled = true;
    binding.activeTurnId = 'turn-one';
    const otherGoal = await enqueueInput(input({ text: 'Goal A' }), { turnId: 'turn-one', periodic: false, mode: 'goal' });
    const ownGoal = await enqueueInput(input({ sessionId: 'session-two', text: 'Goal B' }), { turnId: 'turn-one', periodic: false, mode: 'goal' });
    const ownInput = await enqueueInput(input({ sessionId: 'session-two', text: 'Correction for B' }));
    resetInputForTests();
    const rows = await listInputs();
    expect(rows.find(row => row.id === otherGoal.id)).toMatchObject({ state: 'queued', sessionId, conversationId: 'conversation-a' });
    expect(rows.find(row => row.id === ownGoal.id)?.state).toBe('cancelled');
    expect(rows.find(row => row.id === ownInput.id)).toMatchObject({ state: 'queued', sessionId: 'session-two', conversationId: 'conversation-b' });
    expect(await enqueueInput(input({ sessionId: 'session-two', text: 'Another direct instruction' }))).toMatchObject({ state: 'queued' });
  });
  it.each([[sessionId, 60000], ['session-two', 60000], ['session-two', 0]] as const)('does not let unrelated or future input in %s at +%s ms block a completed plan stage', async (scheduledSession, delay) => {
    const stage = await enqueueInput(input({ mode: 'finish', text: 'Next stage A', afterTurn: true }));
    await enqueueInput(input({ sessionId: scheduledSession, dueAt: now + delay, text: 'Later input' }));
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'completed-a', time: now + 1 };
    expect(await pendingBrowserInputs()).toContainEqual({ id: stage.id, conversationId: 'conversation-a' });
  });
  it('keeps due direct input ahead of the same session completed plan stage', async () => {
    const stage = await enqueueInput(input({ mode: 'finish' }));
    const direct = await enqueueInput(input({ text: 'Do this first' }));
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'completed-a', time: now + 1 };
    const pending = await pendingBrowserInputs();
    expect(pending.some(row => row.id === stage.id)).toBe(false);
    expect(pending.some(row => row.id === direct.id)).toBe(true);
  });

  it('delivers one manual input before staged work and preserves the next stage for a later poll', async () => {
    const stage = await enqueueInput(input({ text: 'Stage one', mode: 'finish' }));
    await enqueueInput(input({ text: 'Stage two', mode: 'finish' }));
    await enqueueInput(input({ text: 'Manual correction' }));
    expect((await offerToolInput(sessionId, binding.conversationId, 'poll', now, true))[0]?.text).toContain('Manual correction');
    now += 1;
    const next = await offerToolInput(sessionId, binding.conversationId, 'poll', now, true);
    expect(next).toHaveLength(1);
    expect(next[0]?.text).toBe(stage.text);
    now += 1;
    const last = await offerToolInput(sessionId, binding.conversationId, 'poll', now, true);
    expect(last).toHaveLength(1);
    expect(last[0]?.text).toContain('Stage two');
  });
  it('keeps an automatic Goal for a call started after its enqueue', async () => {
    binding.goalEnabled = true;
    binding.activeTurnId = 'turn-one';
    await enqueueInput(input(), { turnId: 'turn-one', periodic: false, mode: 'goal' });
    expect(await offerToolInput(sessionId, binding.conversationId, 'running-call', now, true)).toEqual([]);
    now += 1;
    expect(await offerToolInput(sessionId, binding.conversationId, 'next-call', now, true)).toHaveLength(1);
  });

  it.each([false, true])('prioritizes new user input while preserving generated post-wire receipts: offered=%s', async offered => {
    binding.goalEnabled = true;
    binding.activeTurnId = 'turn-one'; binding.impulseMinutes = 3;
    const generated = await enqueueInput(input({ text: 'Generated instruction' }), { turnId: 'turn-one', periodic: false, mode: 'goal' });
    if (offered) now += 1;
    if (offered) await offerToolInput(sessionId, binding.conversationId, 'first-request', now);
    const user = await enqueueInput(input({ text: 'My newer instruction' }));
    const rows = await listInputs();
    expect(rows.find(row => row.id === generated.id)?.state).toBe(offered ? 'tool' : 'cancelled');
    expect(rows.find(row => row.id === user.id)?.state).toBe('queued');
    now += 100;
    const result = await offerToolInput(sessionId, binding.conversationId, 'next-request', now);
    expect(result).toHaveLength(1);
    expect(result[0]!.text).toContain('My newer instruction');
    expect(result[0]!.text).not.toContain('Generated instruction');
  });
  it.each(['queued', 'tool'] as const)('cancels persisted obsolete periodic %s rows even with the old setting enabled', async state => {
    binding.goalEnabled = true;
    binding.activeTurnId = 'turn-one'; binding.impulseMinutes = 3;
    const row: InputEntry = { ...input(), state, owner: state === 'tool' ? 'old-request' : null,
      createdAt: now, conversationId: binding.conversationId,
      ...(state === 'tool' ? { offeredAt: now } : {}), finishOwner: { turnId: 'turn-one', periodic: true } };
    await writeDurableNow('session-input', [row]); resetInputForTests();
    expect(await offerToolInput(sessionId, binding.conversationId, 'later-request', now + 1, true)).toEqual([]);
    expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('cancelled');
    resetInputForTests();
    expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('cancelled');
    expect(await pendingBrowserInputs()).toEqual([]);
    await expect(enqueueInput(input(), { turnId: 'turn-one', periodic: true })).rejects.toThrow('no longer belongs');
  });
  it.each(['end', 'next-turn', 'hold-off'] as const)('does not deliver a queued finish instruction after %s, including restart', async change => {
    binding.goalEnabled = true;
    binding.activeTurnId = 'turn-one';
    const row = await enqueueInput(input({ text: 'Check the remaining issue' }), { turnId: 'turn-one', periodic: false, mode: 'goal' });
    if (change === 'end') binding.finishReleased = true;
    if (change === 'next-turn') binding.activeTurnId = 'turn-two';
    if (change === 'hold-off') binding.finishEnabled = false;
    resetInputForTests();
    expect(await offerToolInput(sessionId, binding.conversationId, 'new-request', now + 1)).toEqual([]);
    expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('cancelled');
    expect(await pendingBrowserInputs()).toEqual([]);
  });  it('delivers a generated finish instruction through the existing exact tool receipt once', async () => {
    binding.goalEnabled = true;
    binding.activeTurnId = 'turn-one';
    const row = await enqueueInput(input({ text: 'Finish the validation' }), { turnId: 'turn-one', periodic: false, mode: 'goal' });
    expect(await offerToolInput(sessionId, binding.conversationId, 'first-request', now + 1, true)).toHaveLength(1);
    now += 100;
    expect(await offerToolInput(sessionId, binding.conversationId, 'next-request', now, true)).toEqual([]);
    expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('sent');
  });
  it('offers and claims an ordinary follow-up after the recorded turn already completed', async () => {
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'completed-greeting', time: now };
    now += 69000;
    const row = await enqueueInput(input({ text: 'Read one file', dueAt: now }));
    // offeredAt is claim metadata, not proof that /status has published the offer.
    expect(row.offeredAt).toBeUndefined();
    expect(await pendingBrowserInputs()).toEqual([{ id: row.id, conversationId: binding.conversationId }]);
    const claim = await claimBrowserInput(row.id, 'exact-browser-document', binding.conversationId, true);
    expect(claim).toMatchObject({ state: 'browser', owner: 'exact-browser-document', offeredAt: now });
  });

  it('persists reordered finish tasks and uses that order at the tool boundary', async () => {
    const a = await enqueueInput(input({ mode: 'finish', text: 'A' }));
    const b = await enqueueInput(input({ mode: 'finish', text: 'B' }));
    expect(await reorderQueuedInputs(sessionId, [b.id, a.id])).toBe(true);
    resetInputForTests();
    expect((await listInputs()).map(row => row.text)).toEqual(['B', 'A']);
    await enqueueInput(input({ mode: 'finish', text: 'C' }));
    expect((await listInputs()).map(row => row.text)).toEqual(['B', 'A', 'C']);
    const delivered = await offerToolInput(sessionId, binding.conversationId, 'request', now, true);
    expect(delivered.map(row => row.text).join(' ')).toContain('B');
    expect(delivered.map(row => row.text).join(' ')).not.toContain('A');
    expect(await reorderQueuedInputs(sessionId, [a.id, b.id])).toBe(false);
  });
  it('rejects stale, duplicate and cross-session reorder snapshots without altering the queue', async () => {
    const a = await enqueueInput(input({ mode: 'finish', text: 'A' }));
    const b = await enqueueInput(input({ mode: 'finish', text: 'B' }));
    expect(await reorderQueuedInputs(sessionId, [a.id])).toBe(false);
    expect(await reorderQueuedInputs(sessionId, [a.id, a.id])).toBe(false);
    expect(await reorderQueuedInputs('other-session', [b.id, a.id])).toBe(false);
    expect((await listInputs()).map(row => row.id)).toEqual([a.id, b.id]);
  });
  it('stamps only proven desktop-created chats and restores that origin from the retained receipt', async () => {
    const row = await enqueueInput(input({ sessionId: null }));
    await claimBrowserInput(row.id, 'page', null);
    expect(noteChatOrigin).not.toHaveBeenCalled();
    await acknowledgeBrowserInput(row.id, 'page', binding.conversationId, 'native-user');
    expect(openings.get(row.sessionId!)?.origin.kind).toBe('desktop');
    vi.mocked(noteChatOrigin).mockClear();
    resetInputForTests(); await listInputs();
    expect(openings.get(row.sessionId!)?.origin.kind).toBe('desktop');
    expect(noteChatOrigin).not.toHaveBeenCalled();
    vi.mocked(noteChatOrigin).mockClear();
    const existing = await enqueueInput(input());
    await claimBrowserInput(existing.id, 'existing', binding.conversationId);
    await acknowledgeBrowserInput(existing.id, 'existing', binding.conversationId, 'followup');
    expect(noteChatOrigin).not.toHaveBeenCalled();
  });
  it('retries preparation through existing offers but grants native Send only once to the current owner', async () => {
    const row = await enqueueInput(input({ sessionId: null }));
    await claimBrowserInput(row.id, 'lost-response-page', null, true);
    expect(await pendingBrowserInputs()).toEqual([{ id: row.id, conversationId: null }]);
    expect(await claimBrowserInput(row.id, 'replacement-page', null, true)).toMatchObject({ id: row.id, owner: 'replacement-page' });
    expect(await authorizeBrowserInput(row.id, 'lost-response-page', null)).toBe(false);
    expect(await authorizeBrowserInput(row.id, 'replacement-page', null)).toBe(true);
    expect(await authorizeBrowserInput(row.id, 'replacement-page', null)).toBe(false);
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await claimBrowserInput(row.id, 'late-page', null, true)).toBeNull();
    now += 45000;
    // An authorized Send retains exact custody while native identity is still pending.
    expect((await listInputs())[0]).toMatchObject({ state: 'browser', owner: 'replacement-page' });
    expect(await claimBrowserInput(row.id, 'late-page', null, true)).toBeNull();
    await expect(enqueueInput(input())).resolves.toMatchObject({ state: 'queued' });
    expect(await acknowledgeBrowserInput(row.id, 'replacement-page', binding.conversationId, 'late-native')).toBe(true);
    expect((await listInputs())[0]).toMatchObject({ state: 'sent', messageId: 'late-native' });
  });
  it('does not replay a retained transcript after a migrated opening owns its exact session', async () => {
    const row = await seedLegacyInput(input({ sessionId: null }));
    await claimBrowserInput(row.id, 'page', null);
    await acknowledgeBrowserInput(row.id, 'page', binding.conversationId, 'native-user');
    vi.mocked(noteChatOrigin).mockClear();
    vi.mocked(listUsageSessions).mockResolvedValueOnce([{ id: sessionId, conversationId: binding.conversationId, origin: { kind: 'desktop' } }] as never);
    resetInputForTests(); await listInputs();
    expect(noteChatOrigin).not.toHaveBeenCalled();
    // A later catalog conflict cannot detach or replay the outbox's exact migrated owner.
    vi.mocked(listUsageSessions).mockResolvedValueOnce([{ id: sessionId, conversationId: binding.conversationId, origin: { kind: 'desktop' } }, { id: 'session-two', conversationId: binding.conversationId, origin: null }] as never);
    resetInputForTests(); await listInputs();
    expect(noteChatOrigin).not.toHaveBeenCalled();
  });
  it('expires pre-send preparation without images within one minute and revokes a late document', async () => {
    const row = await enqueueInput(input({ sessionId: null }));
    await claimBrowserInput(row.id, 'page', null, true);
    now += 60000;
    expect((await listInputs())[0]).toMatchObject({ state: 'cancelled', error: expect.stringContaining('Not sent') });
    expect(await authorizeBrowserInput(row.id, 'page', null)).toBe(false);
    expect(await pendingBrowserInputs()).toEqual([]);
    await expect(enqueueInput(input())).resolves.toMatchObject({ state: 'queued' });
  });
  it('keeps temporary planner text and answer out of durable storage and accepts an exact id-less receipt', async () => {
    const controller = new AbortController();
    const wake = vi.fn(async () => undefined);
    configureInputDelivery({ applyAutomation: automate, changed, wakeDecision: wake });
    const answer = requestBrowserDecision('PRIVATE PLANNER TASK', controller.signal, { lifetime: 'temporary-planner' });
    await vi.waitFor(async () => expect(await pendingBrowserInputs()).toHaveLength(1));
    const row = (await listInputs())[0]!;
    await vi.waitFor(() => expect(wake).toHaveBeenCalledWith(expect.objectContaining({ id: row.id, lifetime: 'temporary-planner', conversationId: null }), controller.signal));
    expect(await claimBrowserInput(row.id, 'temporary-page', null)).toMatchObject({ text: 'PRIVATE PLANNER TASK', lifetime: 'temporary-planner' });
    expect(await acknowledgeBrowserInput(row.id, 'temporary-page', null)).toBe(true);
    expect(await completeBrowserDecision(row.id, 'wrong-page', 'PRIVATE RESPONSE', null)).toBe(false);
    expect(await completeBrowserDecision(row.id, 'temporary-page', 'PRIVATE RESPONSE', null)).toBe(true);
    expect(await answer).toBe('PRIVATE RESPONSE');
    const durable = JSON.stringify(await readDurable('session-input'));
    expect(durable).not.toContain('PRIVATE');
    expect(durable).toContain('temporary-planner');
  });
  // #1471: on a Free plan ChatGPT took the helper prompt and showed "message too long" instead of
  // answering. Goal can only learn the size from a prompt that was sent and never answered.
  it('tells the caller when a helper prompt ChatGPT took is abandoned unanswered, and only then', async () => {
    configureInputDelivery({ applyAutomation: automate, changed, wakeDecision: vi.fn(async () => undefined) });
    const sent = new AbortController(), sentUnanswered = vi.fn();
    const answer = requestBrowserDecision('TAKEN BUT UNANSWERED', sent.signal, { lifetime: 'temporary-planner', onSentUnanswered: sentUnanswered });
    await vi.waitFor(async () => expect(await pendingBrowserInputs()).toHaveLength(1));
    const row = (await listInputs()).find(entry => entry.text === 'TAKEN BUT UNANSWERED')!;
    await claimBrowserInput(row.id, 'temporary-page', null);
    expect(await acknowledgeBrowserInput(row.id, 'temporary-page', null)).toBe(true);
    sent.abort();
    await expect(answer).rejects.toThrow();
    expect(sentUnanswered).toHaveBeenCalledTimes(1);

    const unsent = new AbortController(), unsentUnanswered = vi.fn();
    const never = requestBrowserDecision('NEVER SENT', unsent.signal, { lifetime: 'temporary-planner', onSentUnanswered: unsentUnanswered });
    await vi.waitFor(async () => expect((await listInputs()).some(entry => entry.text === 'NEVER SENT')).toBe(true));
    unsent.abort();
    await expect(never).rejects.toThrow();
    expect(unsentUnanswered).not.toHaveBeenCalled();
  });
  it('retains the opening Loop delivery preference across restart, Off and the exact send receipt', async () => {
    const entry = await enqueueInput(input({ sessionId: null, automation: 'loop', loopAfterTurn: true }));
    resetInputForTests();
    expect((await listInputs()).find(row => row.id === entry.id)?.loopAfterTurn).toBe(true);
    await claimBrowserInput(entry.id, 'browser-owner', null);
    await setInputAutomation(entry.id, 'off');
    await acknowledgeBrowserInput(entry.id, 'browser-owner', binding.conversationId);
    expect(automate).toHaveBeenLastCalledWith(binding.conversationId, 'off', 'after-send', undefined, true);
    await setInputAutomation(entry.id, 'loop', false);
    expect(automate).toHaveBeenLastCalledWith(binding.conversationId, 'loop', 'after-send', undefined, false);
    resetInputForTests();
    expect((await listInputs()).find(row => row.id === entry.id)).toMatchObject({ automation: 'loop', loopAfterTurn: false });
    automate.mockClear();
    await acknowledgeBrowserInput(entry.id, 'browser-owner', binding.conversationId);
    expect(automate).not.toHaveBeenCalled();
  });
  it('persists fresh-chat Off before ACK and applies Off after ACK without resending', async () => {
    const entry = await enqueueInput(input({ sessionId: null, automation: 'goal', objective: 'Keep objective' }));
    await claimBrowserInput(entry.id, 'browser-owner', null);
    expect(await setInputAutomation(entry.id, 'off')).toBe(true);
    expect(await acknowledgeBrowserInput(entry.id, 'browser-owner', binding.conversationId)).toBe(true);
    expect(automate.mock.calls.map(call => call[1])).toEqual(['off']);
    expect((await listInputs()).find(row => row.id === entry.id)).toMatchObject({ state: 'sent', automation: 'off', objective: 'Keep objective' });
    await acknowledgeBrowserInput(entry.id, 'browser-owner', binding.conversationId);
    expect(automate).toHaveBeenCalledTimes(1);
    const second = await enqueueInput(input({ sessionId: null, automation: 'goal' }));
    await claimBrowserInput(second.id, 'second-owner', null);
    await acknowledgeBrowserInput(second.id, 'second-owner', binding.conversationId);
    expect(await setInputAutomation(second.id, 'off')).toBe(true);
    expect(automate.mock.calls.at(-1)?.[1]).toBe('off');
    await acknowledgeBrowserInput(second.id, 'second-owner', binding.conversationId);
    expect(automate.mock.calls.at(-1)?.[1]).toBe('off');
  });
  it('migrates a legacy initial browser attempt while retaining an intentional after-turn wait', async () => {
    const stale = await seedLegacyInput(input({ sessionId: null }));
    const after = await seedLegacyInput(input({ mode: 'after-turn' }));
    now += 600001;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'fresh-end', time: now };
    expect(await pendingBrowserInputs()).toContainEqual({ id: after.id, conversationId: binding.conversationId });
    expect((await listInputs()).find(row => row.id === stale.id)).toMatchObject({ state: 'queued', opening: true, sessionId: stale.id });
    resetInputForTests();
    expect(await claimBrowserInput(stale.id, 'after-restart', null)).toMatchObject({ id: stale.id, state: 'browser' });
  });
  it('waits indefinitely for tool injection after restart', async () => {
    binding.activeTurnId = 'active';
    const row = await enqueueInput(input());
    binding.activeTurnId = null;
    now += 365 * 24 * 60 * 60 * 1000;
    resetInputForTests();
    expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'queued' });
    expect((await offerToolInput(sessionId, binding.conversationId, 'late-tool', now))[0]?.text).toContain(row.text);
  });
  it('lets the user cancel indefinitely queued input after restart', async () => {
    binding.activeTurnId = 'active';
    const row = await enqueueInput(input());
    now += 365 * 24 * 60 * 60 * 1000;
    resetInputForTests();
    expect(await cancelInput(row.id)).toBe(true);
    resetInputForTests();
    expect(await offerToolInput(sessionId, binding.conversationId, 'next-tool', now + 1)).toEqual([]);
  });
  it('admits independent chats while preserving same-session admission and exact UUID retry', async () => {
    const first = input({ sessionId: null });
    await enqueueInput(first);
    expect(await enqueueInput(first)).toMatchObject({ id: first.id });
    const second = await enqueueInput(input());
    await expect(enqueueInput(input())).rejects.toThrow('One message');
    expect(await cancelInput(first.id)).toBe(true);
    expect(await cancelInput(second.id)).toBe(true);
    await expect(enqueueInput(input())).resolves.toMatchObject({ state: 'queued' });
  });
  it.each(['tool', 'browser'] as const)('retains the %s delivery receipt when recording fails and never resends it', async (transport) => {
    const record = vi.fn(async () => { throw new Error('recorder unavailable'); return true; });
    configureInputDelivery({ applyAutomation: automate, changed, recordDelivered: record });
    const row = await enqueueInput(input());
    if (transport === 'tool') {
      expect(await offerToolInput(sessionId, binding.conversationId, 'same-request', 0)).toHaveLength(1);
      now++;
      expect(await offerToolInput(sessionId, binding.conversationId, 'same-request', now)).toEqual([]);
    } else {
      expect(await claimBrowserInput(row.id, 'page', binding.conversationId)).not.toBeNull();
      expect(await acknowledgeBrowserInput(row.id, 'page', binding.conversationId, 'native-message')).toBe(true);
    }
    expect((await listInputs())[0]).toMatchObject({ state: 'sent', messageId: transport === 'tool' ? `input:${row.id}` : 'native-message' });
    expect((await listInputs())[0]?.historyRecorded).not.toBe(true);
    resetInputForTests(); // receipt persists across restart, unlike in-flight timing proof
    expect(await offerToolInput(sessionId, binding.conversationId, 'next', ++now)).toEqual([]);
    expect(await claimBrowserInput(row.id, 'another-page', binding.conversationId)).toBeNull();
    record.mockResolvedValue(true);
    expect((await listInputs())[0]).toMatchObject({ state: 'sent', historyRecorded: true });
    const calls = record.mock.calls.length;
    await listInputs();
    expect(record).toHaveBeenCalledTimes(calls);
  });
  it.each([false, true])('retains canonical commitment independently of optional image failure (committed=%s)', async committed => {
    const record = vi.fn(async (_entry: Readonly<InputEntry>, anchor: (seq: number) => void) => {
      if (committed) anchor(1);
      throw new Error(committed ? 'asset quota' : 'message write failed');
      return true;
    });
    configureInputDelivery({ applyAutomation: automate, changed, recordDelivered: record });
    const row = await enqueueInput(input());
    await claimBrowserInput(row.id, 'page', binding.conversationId);
    await acknowledgeBrowserInput(row.id, 'page', binding.conversationId, 'native-message');
    const persisted = (await readDurable<InputEntry[]>('session-input'))![0]!;
    expect(persisted.historyAnchored === true).toBe(committed);
    expect(persisted.historyRecorded).not.toBe(true);
    resetInputForTests();
    const retained = (await listInputs())[0]!;
    expect(retained.historyAnchored === true).toBe(committed);
    expect(await claimBrowserInput(row.id, 'other-page', binding.conversationId)).toBeNull();
    expect(await offerToolInput(sessionId, binding.conversationId, 'later', ++now)).toEqual([]);
    record.mockImplementation(async (_entry, anchor) => { anchor(1); return true; });
    expect((await listInputs())[0]).toMatchObject({ historyAnchored: true, historyRecorded: true, historySeq: 1 });
  });
  it('anchors both companion receipts through their one combined canonical message', async () => {
    const root: InputEntry = { ...input(), state: 'sent', owner: 'page', createdAt: now, deliveredAt: now,
      conversationId: binding.conversationId, messageId: 'shared-native' };
    const companion: InputEntry = { ...root, id: '20000000-0000-4000-8000-000000000002', text: 'Companion' };
    root.companionInputId = companion.id;
    await writeDurableNow('session-input', [root, companion]);
    resetInputForTests();
    const record = vi.fn(async (entry: Readonly<InputEntry>, anchor: (seq: number) => void) => {
      expect(entry.id).toBe(root.id);
      expect(entry.text).toContain('Companion');
      anchor(1);
      throw new Error('optional asset failed');
      return true;
    });
    configureInputDelivery({ applyAutomation: automate, changed, recordDelivered: record });
    const rows = await listInputs();
    expect(record).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ historyAnchored: true, historySeq: 1 });
    for (const row of (await readDurable<InputEntry[]>('session-input'))!) expect(row.historyRecorded).not.toBe(true);
  });
  it('reprojects a wrapped recorded receipt after restart without reopening delivery', async () => {
    const record = vi.fn(async (_entry: InputEntry) => true);
    configureInputDelivery({ applyAutomation: automate, changed, recordDelivered: record });
    const args = input({ text: 'hello' });
    const receipt: InputEntry = { ...args, state: 'sent', owner: null, createdAt: now,
      conversationId: binding.conversationId, deliveryText: 'hello\n\nInternal instructions',
      deliveredAt: now, messageId: 'native-message', historyRecorded: true };
    await writeDurableNow('session-input', [receipt]);
    resetInputForTests();
    expect((await listInputs())[0]).toMatchObject({ state: 'sent', historyRecorded: true });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]?.[0]).toMatchObject({ text: 'hello', deliveryText: receipt.deliveryText, messageId: 'native-message' });
    expect(await claimBrowserInput(receipt.id, 'another-page', binding.conversationId)).toBeNull();
    expect(await offerToolInput(sessionId, binding.conversationId, 'next', ++now)).toEqual([]);
    await listInputs();
    expect(record).toHaveBeenCalledTimes(1);
  });
  it('legacy queue: offers images in the held turn, bounds each offer to ten, and preserves the receipt boundary', async () => {
    binding.activeTurnId = 'held-turn';
    const images = Array.from({ length: 10 }, (_, index) => ({ name: `${index}.webp`, dataUrl: 'data:image/webp;base64,YQ==' }));
    expect(inputArgs.safeParse(input({ images: [...images, images[0]!] })).success).toBe(false);
    const first = await seedLegacyInput(input({ images }));
    await seedLegacyInput(input({ images: images.slice(0, 1) }));
    expect(await hasEligibleToolInput(sessionId)).toBe(true);
    expect(await claimBrowserInput(first.id, 'page', binding.conversationId)).toBeNull();
    const offered = await offerToolInput(sessionId, binding.conversationId, 'turn-id', 0);
    expect(offered).toHaveLength(1);
    expect(offered[0]?.images).toEqual(images);
    expect(await offerToolInput(sessionId, binding.conversationId, 'turn-id', 0)).toEqual(offered);
    now += 1;
    const next = await offerToolInput(sessionId, binding.conversationId, 'turn-id', now);
    expect(next).toHaveLength(1);
    expect(next[0]?.images).toHaveLength(1);
    expect((await listInputs()).find(row => row.id === first.id)?.state).toBe('sent');
  });
  it('retains the image byte budget when ten individually bounded images exceed it', async () => {
    binding.activeTurnId = 'held-turn';
    const images = Array.from({ length: 10 }, (_, index) => ({ name: `${index}.webp`, dataUrl: 'data:image/webp;base64,' + 'A'.repeat(512000) }));
    expect(inputArgs.safeParse(input({ images })).success).toBe(true);
    await expect(enqueueInput(input({ images, delivery: 'tool' }))).rejects.toThrow('The image queue is full');
    expect(await listInputs()).toEqual([]);
  });
  it('keeps input in tool delivery during a proven active turn even when the browser looks idle', async () => {
    binding.activeTurnId = 'real-turn';
    const row = await enqueueInput(input());
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await claimBrowserInput(row.id, 'idle-looking-document', binding.conversationId)).toBeNull();
    expect(await offerToolInput(sessionId, binding.conversationId, 'next-tool', 0)).toHaveLength(1);
    await offerToolInput(sessionId, binding.conversationId, 'ack-tool', now + 1);
    const after = await enqueueInput(input({ mode: 'after-turn', afterTurn: true }));
    expect(await claimBrowserInput(after.id, 'idle-looking-document', binding.conversationId)).toBeNull();
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'real-turn', time: now + 1 };
    await offerToolInput(sessionId, binding.conversationId, 'ack', now + 1);
    expect((await pendingBrowserInputs()).some(entry => entry.id === after.id)).toBe(true);
  });
  it('applies scheduled automation only at handout and never replays it on ACK', async () => {
    const row = await enqueueInput(input({ automation: 'loop', dueAt: 2000 }));
    expect(automate).not.toHaveBeenCalled();
    expect(await claimBrowserInput(row.id, 'owner', binding.conversationId)).toBeNull();
    expect(await offerToolInput(sessionId, binding.conversationId, 'early', 0)).toEqual([]);
    expect(automate).not.toHaveBeenCalled();
    now = 2000;
    await claimBrowserInput(row.id, 'owner', binding.conversationId);
    expect(automate).toHaveBeenCalledExactlyOnceWith(binding.conversationId, 'loop', 'before-send', undefined, undefined);
    await acknowledgeBrowserInput(row.id, 'owner', binding.conversationId);
    await acknowledgeBrowserInput(row.id, 'owner', binding.conversationId);
    expect(automate).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalled();
  });
  it('applies tool input automation before disclosure and never repeats on overlapping offers', async () => {
    await enqueueInput(input({ automation: 'off' }));
    expect(await offerToolInput(sessionId, binding.conversationId, 'first', 0)).toHaveLength(1);
    expect(automate).toHaveBeenCalledExactlyOnceWith(binding.conversationId, 'off', 'before-send', undefined, undefined);
    expect(await offerToolInput(sessionId, binding.conversationId, 'overlapping', 0)).toHaveLength(1);
    expect(automate).toHaveBeenCalledTimes(1);
  });
  it('does not retry an interrupted automation attempt after restart or late ACK', async () => {
    const row = await enqueueInput(input({ automation: 'goal' }));
    automate.mockRejectedValueOnce(new Error('settings persistence failed'));
    await expect(claimBrowserInput(row.id, 'owner', binding.conversationId)).rejects.toThrow('settings persistence failed');
    resetInputForTests();
    expect((await listInputs())[0]).toMatchObject({ state: 'failed', error: expect.stringContaining('not sent') });
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await claimBrowserInput(row.id, 'owner', binding.conversationId)).toBeNull();
    expect(await acknowledgeBrowserInput(row.id, 'owner', binding.conversationId)).toBe(false);
    expect(await offerToolInput(sessionId, binding.conversationId, 'later', 2001)).toEqual([]);
    expect(automate).toHaveBeenCalledTimes(1);
  });
  it('keeps a spent automation attempt inert if the final delivery commit fails', async () => {
    const row = await enqueueInput(input({ automation: 'goal' }));
    automate.mockImplementationOnce(async () => {
      vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('final commit failed'));
    });
    await expect(claimBrowserInput(row.id, 'owner', binding.conversationId)).rejects.toThrow('final commit failed');
    await flushDurable();
    resetInputForTests();
    expect((await listInputs())[0]?.state).toBe('failed');
    expect(await claimBrowserInput(row.id, 'owner', binding.conversationId)).toBeNull();
    expect(automate).toHaveBeenCalledTimes(1);
  });
  it('binds a fresh send to its exact conversation and recording without changing authored identity', async () => {
    const args = input({ sessionId: null, automation: 'goal', objective: 'Build the requested project and test it' });
    const row = await enqueueInput(args);
    expect(await claimBrowserInput(row.id, 'owner', null)).toMatchObject({ automation: 'goal' });
    expect(await acknowledgeBrowserInput(row.id, 'owner')).toBe(false);
    expect(await acknowledgeBrowserInput(row.id, 'other', binding.conversationId)).toBe(false);
    expect(await acknowledgeBrowserInput(row.id, 'owner', binding.conversationId)).toBe(true);
    expect(automate).toHaveBeenCalledExactlyOnceWith(binding.conversationId, 'goal', 'after-send', 'Build the requested project and test it', undefined);
    expect((await listInputs())[0]).toMatchObject({ sessionId: row.sessionId, deliveredSessionId: row.sessionId, conversationId: binding.conversationId, state: 'sent' });
    expect(await enqueueInput(args)).toMatchObject({ state: 'sent', automation: 'goal' });
    expect(await acknowledgeBrowserInput(row.id, 'owner', 'conversation-other')).toBe(false);
    expect(automate).toHaveBeenCalledTimes(1);
    resetInputForTests();
    expect((await listInputs())[0]).toMatchObject({ deliveredSessionId: row.sessionId, objective: 'Build the requested project and test it' });
  });
  it('retains its reserved session when a new send ACK precedes recorder creation', async () => {
    binding.recorded = false;
    const row = await enqueueInput(input({ sessionId: null, automation: 'loop' }));
    await claimBrowserInput(row.id, 'owner', null);
    expect(await acknowledgeBrowserInput(row.id, 'owner', binding.conversationId)).toBe(true);
    expect((await listInputs())[0]?.deliveredSessionId).toBe(row.sessionId);
    binding.recorded = true;
  binding.activeTurnId = null;
    expect((await listInputs())[0]?.deliveredSessionId).toBe(row.sessionId);
    binding.conversationId = 'conversation-resumed';
    expect((await listInputs())[0]?.deliveredSessionId).toBe(row.sessionId);
  });
  it('deduplicates exact ids, rejects changed input, and returns detached rows', async () => {
    const args = input();
    const row = await enqueueInput(args);
    row.text = 'mutated';
    expect((await enqueueInput(args)).text).toBe(args.text);
    await expect(enqueueInput({ ...args, text: 'changed' })).rejects.toThrow('different input');
    expect(await listInputs()).toHaveLength(1);
  });
  it('uses the durable session current binding after resume and refuses retired callers', async () => {
    const row = await enqueueInput(input());
    binding.conversationId = 'conversation-b';
    expect(await offerToolInput(sessionId, 'conversation-a', 'old', 0)).toEqual([]);
    expect(await claimBrowserInput(row.id, 'page-a', 'conversation-a')).toBeNull();
    expect(await pendingBrowserInputs()).toEqual([{ id: row.id, conversationId: 'conversation-b', supersededConversationId: 'conversation-a' }]);
    expect(await claimBrowserInput(row.id, 'page-b', 'conversation-b')).toMatchObject({ state: 'browser' });
  });
  it('legacy queue: elects one browser owner and excludes tools for that session', async () => {
    const row = await seedLegacyInput(input());
    const claims = await Promise.all(['one', 'two'].map(owner => claimBrowserInput(row.id, owner, binding.conversationId)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    await seedLegacyInput(input());
    expect(await offerToolInput(sessionId, binding.conversationId, 'request', 0)).toEqual([]);
    expect(await acknowledgeBrowserInput(row.id, 'two')).toBe(false);
    expect(await acknowledgeBrowserInput(row.id, 'one')).toBe(true);
    expect(await acknowledgeBrowserInput(row.id, 'one')).toBe(true);
  });
  it('legacy queue: allows independent new-chat inputs to claim separately', async () => {
    const a = await seedLegacyInput(input({ sessionId: null }));
    const b = await seedLegacyInput(input({ sessionId: null }));
    expect(await claimBrowserInput(a.id, 'a', null)).not.toBeNull();
    expect(await claimBrowserInput(b.id, 'b', null)).not.toBeNull();
  });
  it('legacy queue: preserves insertion order for messages sharing the same scheduled millisecond', async () => {
    const a = await seedLegacyInput(input());
    const b = await seedLegacyInput(input());
    expect(await claimBrowserInput(b.id, 'page', binding.conversationId)).toBeNull();
    expect(await claimBrowserInput(a.id, 'page', binding.conversationId)).not.toBeNull();
    await acknowledgeBrowserInput(a.id, 'page');
    expect(await claimBrowserInput(b.id, 'page', binding.conversationId)).not.toBeNull();
  });
  it('does not acknowledge a message from an overlapping request, including slow commit', async () => {
    const row = await enqueueInput(input());
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      now = 2000;
      await realRename(from, to);
    });
    expect(await offerToolInput(sessionId, binding.conversationId, 'first', 500)).toHaveLength(1);
    expect(await offerToolInput(sessionId, binding.conversationId, 'parallel', 1500)).toHaveLength(1);
    expect((await listInputs())[0]?.state).toBe('tool');
    expect(await claimBrowserInput(row.id, 'browser', binding.conversationId)).toBeNull();
    expect(await offerToolInput(sessionId, binding.conversationId, 'later', 2001)).toEqual([]);
    expect((await listInputs())[0]?.state).toBe('sent');
  });
  it('legacy queue: acknowledges a later invocation with the same server-turn request id and unblocks after-turn input', async () => {
    const row = await seedLegacyInput(input());
    const after = await seedLegacyInput(input({ mode: 'after-turn' }));
    const first = await offerToolInput(sessionId, binding.conversationId, 'same-server-turn', 500);
    expect(first[0]?.text).toBe(row.text);
    expect(await offerToolInput(sessionId, binding.conversationId, 'same-server-turn', 500)).toEqual(first);
    expect(await offerToolInput(sessionId, binding.conversationId, 'same-server-turn', now)).toEqual(first);
    now += 1;
    expect(await offerToolInput(sessionId, binding.conversationId, 'same-server-turn', now)).toEqual([]);
    expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('sent');
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'fresh-end', time: now };
    expect(await claimBrowserInput(after.id, 'after-turn-page', binding.conversationId)).toMatchObject({ id: after.id });
  });
  it('reoffers the same input after restart, retaining its internal id rather than treating old timestamps as receipt', async () => {
    const row = await enqueueInput(input());
    await offerToolInput(sessionId, binding.conversationId, 'first', 0);
    resetInputForTests();
    now = 5000;
    expect((await offerToolInput(sessionId, binding.conversationId, 'after-restart', 4000))[0]?.text).toBe(row.text);
    expect((await listInputs())[0]).toMatchObject({ id: row.id, state: 'tool' });
  });
  it('honors due times without letting an after-turn wait block immediate tool input', async () => {
    const later = await seedLegacyInput(input({ dueAt: 2000 }));
    const after = await seedLegacyInput(input({ mode: 'after-turn', dueAt: 500 }));
    const auto = await seedLegacyInput(input({ dueAt: 600 }));
    expect((await pendingBrowserInputs()).map(row => row.id)).toEqual([auto.id]);
    expect(await hasEligibleToolInput(sessionId)).toBe(true);
    expect((await offerToolInput(sessionId, binding.conversationId, 'request', 0)).map(row => row.text)).toEqual([auto.text]);
    expect(await pendingBrowserInputs()).not.toContainEqual({ id: after.id, conversationId: binding.conversationId });
    expect(await claimBrowserInput(later.id, 'page', binding.conversationId)).toBeNull();
    expect((await listInputs()).find(row => row.id === after.id)?.state).toBe('queued');
    expect((await listInputs()).find(row => row.id === later.id)?.state).toBe('queued');
  });
  it('injects explicit tool messages behind an after-turn task and retains that task across restart', async () => {
    binding.model = 'gpt-5-6-pro'; binding.activeTurnId = 'active-pro-turn';
    const after = await enqueueInput(input({ mode: 'after-turn', text: 'After the answer' }));
    const first = await enqueueInput(input({ mode: 'auto', text: 'Immediate first' }));
    const second = await enqueueInput(input({ mode: 'auto', text: 'Immediate second' }));
    expect(first.transportIntent).toBe('tool'); expect(second.transportIntent).toBe('tool');
    resetInputForTests();
    expect(await hasEligibleToolInput(sessionId)).toBe(true);
    expect(await offerToolInput(sessionId, 'wrong-conversation', 'request', now)).toEqual([]);
    expect(await offerToolInput(sessionId, binding.conversationId, 'request', now)).toEqual([
      { text: first.text, images: [] }, { text: second.text, images: [] }
    ]);
    now += 1;
    await acknowledgeToolInput(sessionId, binding.conversationId, 'request', now);
    expect(await hasEligibleToolInput(sessionId)).toBe(false);
    expect((await listInputs()).map(row => ({ id: row.id, state: row.state }))).toEqual([
      { id: after.id, state: 'queued' }, { id: first.id, state: 'sent' }, { id: second.id, state: 'sent' }
    ]);
  });
  it('keeps claimed browser input inert across restart and bounds failure text', async () => {
    const row = await enqueueInput(input());
    await claimBrowserInput(row.id, 'owner', binding.conversationId);
    resetInputForTests();
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await failBrowserInput(row.id, 'other', 'failure')).toBe(false);
    expect(await failBrowserInput(row.id, 'owner', 'x'.repeat(500))).toBe(true);
    expect((await listInputs())[0]?.error).toHaveLength(200);
  });
  it('legacy queue: releases all three orphan browser claims on explicit cancellation without replay after restart', async () => {
    const rows = [];
    for (let index = 0; index < 3; index++) {
      const row = await seedLegacyInput(input({ sessionId: null }));
      await claimBrowserInput(row.id, `old-page-${index}`, null);
      rows.push(row);
    }
    resetInputForTests();
    const independent = await enqueueInput(input({ sessionId: null }));
    await cancelInput(independent.id);
    for (const row of rows) expect(await cancelInput(row.id)).toBe(true);
    resetInputForTests();
    expect(await pendingBrowserInputs()).toEqual([]);
    await expect(enqueueInput(input({ sessionId: null }))).resolves.toMatchObject({ state: 'queued' });
  });
  it('reports confirmed non-delivery when cancelled before the browser receives Send authority', async () => {
    const row = await enqueueInput(input({ sessionId: null }));
    await claimBrowserInput(row.id, 'owner', null, true);
    expect(await cancelInput(row.id)).toBe(true);
    resetInputForTests();
    expect((await listInputs())[0]).toMatchObject({ state: 'cancelled', error: expect.stringContaining('Not sent:') });
    expect(await authorizeBrowserInput(row.id, 'owner', null)).toBe(false);
    expect(await pendingBrowserInputs()).toEqual([]);
    await expect(enqueueInput(input({ sessionId: null }))).resolves.toMatchObject({ state: 'queued' });
  });
  it('cancels an ambiguous browser claim across restart and retains a late receipt without automation or stages', async () => {
    const row = await enqueueInput(input({ sessionId: null, automation: 'goal', stages: ['Later task'] }));
    await claimBrowserInput(row.id, 'owner', null);
    expect(await authorizeBrowserInput(row.id, 'other', null)).toBe(false);
    expect(await authorizeBrowserInput(row.id, 'owner', 'wrong-conversation')).toBe(false);
    expect(await authorizeBrowserInput(row.id, 'owner', null)).toBe(true);
    resetInputForTests();
    expect(await cancelInput(row.id)).toBe(true);
    expect(await authorizeBrowserInput(row.id, 'owner', null)).toBe(false);
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await claimBrowserInput(row.id, 'owner', null)).toBeNull();
    expect(await acknowledgeBrowserInput(row.id, 'other', binding.conversationId, 'native-id')).toBe(false);
    expect((await listInputs())[0]).toMatchObject({ state: 'cancelled', error: expect.stringContaining('may already') });
    expect(await acknowledgeBrowserInput(row.id, 'owner', binding.conversationId, 'native-id')).toBe(true);
    expect(automate).not.toHaveBeenCalled();
    resetInputForTests();
    const rows = await listInputs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: 'cancelled', messageId: 'native-id', error: expect.stringContaining('later confirmed') });
    expect(await enqueueInput(input({ ...row, sessionId: null }))).toMatchObject({ state: 'cancelled' });
    // Explicit notice dismissal is idempotent and cannot erase a late receipt.
    expect(await cancelInput(row.id)).toBe(true);
    expect((await listInputs())[0]).toMatchObject({ state: 'cancelled', messageId: 'native-id', error: expect.stringContaining('later confirmed') });
  });
  it('does not publish a rejected enqueue through a background durable retry', async () => {
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk busy'));
    await expect(enqueueInput(input())).rejects.toThrow('disk busy');
    await flushDurable();
    expect(await readDurable('session-input')).toEqual([]);
    expect(await listInputs()).toEqual([]);
  });
  it('does not disclose input when durable claim fails and leaves it claimable', async () => {
    const row = await enqueueInput(input());
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk busy'));
    await expect(claimBrowserInput(row.id, 'first', binding.conversationId)).rejects.toThrow('disk busy');
    await flushDurable();
    resetInputForTests();
    expect(await claimBrowserInput(row.id, 'second', binding.conversationId)).toMatchObject({ owner: 'second' });
  });
  it('legacy queue: refuses blocked or unidentified callers and caps aggregate tool output', async () => {
    configureInputDelivery({ applyAutomation: automate, changed, prepareText: entry => entry.text.repeat(2) });
    for (let i = 0; i < 3; i++) await seedLegacyInput(input({ text: 'é'.repeat(16000) }));
    await expect(enqueueInput(input())).rejects.toThrow('One message');
    expect(await offerToolInput(null, binding.conversationId, 'request', 0)).toEqual([]);
    binding.blocked = true;
    expect(await offerToolInput(sessionId, binding.conversationId, 'request', 0)).toEqual([]);
    binding.blocked = false;
    const result = await offerToolInput(sessionId, binding.conversationId, 'request', 0);
    expect(result.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(result.map(row => row.text).join(''))).toBeLessThanOrEqual(128000);
    expect((await listInputs()).some(row => row.state === 'queued')).toBe(true);
  });
});

describe('browser decision lifetime', () => {
  it('does not redeem a fresh scheduled marker before its due time', async () => {
    const entry = await enqueueInput(input({ sessionId: null, dueAt: now + 60000 }));
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await claimBrowserInput(entry.id, 'fresh-marker-document', null)).toBeNull();
    now += 60000;
    expect(await pendingBrowserInputs()).toEqual([{ id: entry.id, conversationId: null }]);
    expect(await claimBrowserInput(entry.id, 'fresh-marker-document', null)).toMatchObject({ id: entry.id, state: 'browser' });
  });
  it('requires a deliberate exact-source retry and never revives the previous owner', async () => {
    const first = requestBrowserDecision('Choose', new AbortController().signal, { sourceSessionId: sessionId });
    const rejected = expect(first).rejects.toThrow('cancelled');
    const row = (await listInputs())[0]!;
    await claimBrowserInput(row.id, 'old-document', null);
    // Only a person's cancellation of a claimed helper pauses it for a deliberate retry.
    expect(await cancelInput(row.id)).toBe(true); await rejected;
    expect(await pausedBrowserHelpers()).toEqual([{ id: row.id, sourceSessionId: sessionId }]);
    expect(await authorizeBrowserHelperRetry(row.id, 'wrong-source')).toBe(false);
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk busy'));
    await expect(authorizeBrowserHelperRetry(row.id, sessionId)).rejects.toThrow('disk busy');
    await flushDurable();
    expect(await pausedBrowserHelpers()).toHaveLength(1);
    expect(await authorizeBrowserHelperRetry(row.id, sessionId)).toBe(true);
    expect(await authorizeBrowserHelperRetry(row.id, sessionId)).toBe(false);
    expect(await completeBrowserDecision(row.id, 'old-document', 'late')).toBe(false);
    expect(await pausedBrowserHelpers()).toEqual([]);
    const second = requestBrowserDecision('Choose again', new AbortController().signal, { sourceSessionId: sessionId });
    const next = (await listInputs()).find(entry => entry.state === 'queued')!;
    expect(next.id).not.toBe(row.id);
    await claimBrowserInput(next.id, 'new-document', null);
    expect(await completeBrowserDecision(next.id, 'new-document', 'accepted', 'helper-new-chat')).toBe(true);
    await expect(second).resolves.toBe('accepted');
  });
  it('reuses the exact helper target and keeps source input out of its queue', async () => {
    binding.activeTurnId = 'source-still-running';
    const controller = new AbortController();
    const answer = requestBrowserDecision('New source response', controller.signal, {
      sourceSessionId: sessionId, conversationId: 'helper-conversation', model: 'gpt-5.6-sol', reasoningEffort: 'high'
    });
    const row = (await listInputs())[0]!;
    expect(row).toMatchObject({ sessionId: null, decisionSourceSessionId: sessionId, model: 'gpt-5.6-sol', reasoningEffort: 'high' });
    expect(await pendingBrowserInputs()).toEqual([{ id: row.id, conversationId: 'helper-conversation' }]);
    expect(await claimBrowserInput(row.id, 'wrong', binding.conversationId)).toBeNull();
    expect(await claimBrowserInput(row.id, 'helper', 'helper-conversation')).not.toBeNull();
    expect(await completeBrowserDecision(row.id, 'helper', 'reply', binding.conversationId)).toBe(false);
    expect(await completeBrowserDecision(row.id, 'helper', 'reply', 'helper-conversation')).toBe(true);
    await expect(answer).resolves.toBe('reply');
  });
  it('blocks a duplicate helper while one runs, and after a person cancelled a claimed one', async () => {
    const answer = requestBrowserDecision('Choose', new AbortController().signal, { sourceSessionId: sessionId });
    const rejected = expect(answer).rejects.toThrow('goal_browser_cancelled');
    const row = (await listInputs())[0]!;
    await expect(requestBrowserDecision('Again', new AbortController().signal, { sourceSessionId: sessionId })).rejects.toThrow('goal_browser_busy');
    await claimBrowserInput(row.id, 'document', null);
    expect(await cancelInput(row.id)).toBe(true);
    await rejected;
    await expect(requestBrowserDecision('Retry', new AbortController().signal, { sourceSessionId: sessionId })).rejects.toThrow('goal_browser_send_unconfirmed');
    expect(await listInputs()).toHaveLength(1);
  });
  it('starts the next helper on its own after the app cancelled a claimed one (user decision 2026-10-09)', async () => {
    // VM 2026-10-09: a new turn superseded a claimed Loop helper, and every later decision failed
    // with "Helper delivery was not confirmed" until someone pressed "Start a new helper".
    const controller = new AbortController();
    const answer = requestBrowserDecision('Choose', controller.signal, { sourceSessionId: sessionId });
    const rejected = expect(answer).rejects.toThrow('goal_browser_cancelled');
    const row = (await listInputs())[0]!;
    await claimBrowserInput(row.id, 'document', null);
    controller.abort();
    await rejected;
    expect(await pausedBrowserHelpers()).toEqual([]);
    const next = requestBrowserDecision('Retry', new AbortController().signal, { sourceSessionId: sessionId });
    const fresh = (await listInputs()).find(entry => entry.state === 'queued')!;
    expect(fresh.id).not.toBe(row.id);
    await claimBrowserInput(fresh.id, 'new-document', null);
    expect(await completeBrowserDecision(fresh.id, 'new-document', 'accepted', 'helper-new-chat')).toBe(true);
    await expect(next).resolves.toBe('accepted');
  });
  it('lets a source retry after a confirmed temporary helper send timed out', async () => {
    // 2026-10-02, live: a Temporary Chat helper confirmed its prompt, its answer was never taken,
    // and the draft timed out. The retry was then refused as "could not confirm whether ChatGPT
    // received the helper prompt" although it had been confirmed, and Goal stopped for good.
    // Only a cancellation before any receipt is ambiguous enough to block a second helper.
    const controller = new AbortController();
    const answer = requestBrowserDecision('Choose', controller.signal, { sourceSessionId: sessionId, lifetime: 'temporary-planner' });
    const rejected = expect(answer).rejects.toThrow('goal_browser_cancelled');
    const row = (await listInputs())[0]!;
    expect(await claimBrowserInput(row.id, 'document', null)).not.toBeNull();
    expect(await acknowledgeBrowserInput(row.id, 'document', null, 'helper-user-message')).toBe(true);
    controller.abort();
    await rejected;
    const retry = requestBrowserDecision('Retry', new AbortController().signal, { sourceSessionId: sessionId, lifetime: 'temporary-planner' });
    void retry.catch(() => undefined);
    await vi.waitFor(async () => expect((await listInputs()).filter(entry => entry.state === 'queued')).toHaveLength(1));
  });

  it('accepts only its exact claimant answer, with idempotent send ACK', async () => {
    const controller = new AbortController();
    const answer = requestBrowserDecision('Choose one', controller.signal);
    const row = (await listInputs())[0]!;
    await claimBrowserInput(row.id, 'document', null);
    expect(await acknowledgeBrowserInput(row.id, 'document')).toBe(true);
    expect(await acknowledgeBrowserInput(row.id, 'document')).toBe(true);
    expect(await completeBrowserDecision(row.id, 'other', 'wrong')).toBe(false);
    expect(await completeBrowserDecision(row.id, 'document', 'accepted')).toBe(true);
    await expect(answer).resolves.toBe('accepted');
    expect(await completeBrowserDecision(row.id, 'document', 'accepted')).toBe(true);
    expect(await completeBrowserDecision(row.id, 'document', 'late')).toBe(false);
  });
  it('rejects a late answer immediately after cancellation', async () => {
    const controller = new AbortController();
    const answer = requestBrowserDecision('Choose one', controller.signal);
    const rejection = expect(answer).rejects.toThrow('goal_browser_cancelled');
    const row = (await listInputs())[0]!;
    await claimBrowserInput(row.id, 'document', null);
    controller.abort();
    expect(await completeBrowserDecision(row.id, 'document', 'late')).toBe(false);
    await rejection;
    expect((await listInputs())[0]?.state).toBe('cancelled');
  });
  it('rejects a pre-send failure without waiting for timeout', async () => {
    const controller = new AbortController();
    const answer = requestBrowserDecision('Choose one', controller.signal);
    const rejection = expect(answer).rejects.toThrow('goal_browser_send_failed: composer missing');
    const row = (await listInputs())[0]!;
    await claimBrowserInput(row.id, 'document', null);
    await failBrowserInput(row.id, 'document', 'composer missing');
    await rejection;
    expect((await listInputs())[0]?.state).toBe('failed');
  });
  // 2026-11-01: only the picker failed; nothing was typed, so Goal may ask again.
  it('rejects a helper whose model the page could not confirm with its own retryable code', async () => {
    const controller = new AbortController();
    const answer = requestBrowserDecision('Choose one', controller.signal);
    const rejection = expect(answer).rejects.toThrow('goal_helper_model_unconfirmed: Requested model or reasoning could not be confirmed');
    const row = (await listInputs())[0]!;
    await claimBrowserInput(row.id, 'document', null);
    await failBrowserInput(row.id, 'document', 'Requested model or reasoning could not be confirmed', 'model-unconfirmed');
    await rejection;
    expect((await listInputs())[0]?.state).toBe('failed');
  });
  it('rejects cancellation that races a persisted answer', async () => {
    const controller = new AbortController();
    const answer = requestBrowserDecision('Choose one', controller.signal);
    const rejection = expect(answer).rejects.toThrow('goal_browser_cancelled');
    const row = (await listInputs())[0]!;
    await claimBrowserInput(row.id, 'document', null);
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      controller.abort();
      await realRename(from, to);
    });
    expect(await completeBrowserDecision(row.id, 'document', 'late')).toBe(false);
    await rejection;
    expect((await listInputs())[0]).toMatchObject({ state: 'cancelled', response: undefined });
  });
  it('handles cancellation during slow enqueue without leaking an unhandled rejection', async () => {
    const controller = new AbortController();
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      controller.abort();
      await realRename(from, to);
    });
    await expect(requestBrowserDecision('Choose one', controller.signal)).rejects.toThrow();
    expect((await listInputs())[0]?.state).toBe('cancelled');
    expect(await pendingBrowserInputs()).toEqual([]);
  });
  it('cancels orphan decisions on restart before advertising them', async () => {
    const row: InputEntry = { ...input({ sessionId: null }), purpose: 'decision', state: 'queued', owner: null, createdAt: 1, conversationId: null };
    await writeDurableNow('session-input', [row]);
    expect(await pendingBrowserInputs()).toEqual([]);
    expect((await listInputs())[0]?.state).toBe('cancelled');
    expect(await completeBrowserDecision(row.id, 'document', 'late')).toBe(false);
  });
});

it('delivers one finish task per boundary, keeps normal inputs unblocked, and permits edits only before handout', async () => {
  const first = await enqueueInput(input({ mode: 'finish', text: 'Stage one' }));
  const second = await enqueueInput(input({ mode: 'finish', text: 'Stage two' }));
  expect(await editQueuedInput(second.id, 'Stage two revised')).toBe(true);
  expect(await pendingBrowserInputs()).toEqual([]);
  expect(await claimBrowserInput(first.id, 'browser', binding.conversationId)).toBeNull();
  expect(await offerToolInput(sessionId, binding.conversationId, 'ordinary', 0)).toEqual([]);
  expect(await hasEligibleToolInput(sessionId)).toBe(false);
  expect(await hasEligibleToolInput(sessionId, true)).toBe(true);
  const one = await offerToolInput(sessionId, binding.conversationId, 'finish', 0, true);
  expect(one).toHaveLength(1); expect(one[0]?.text).toContain('Stage one');
  expect(await editQueuedInput(first.id, 'Too late')).toBe(false);
  expect(await offerToolInput(sessionId, binding.conversationId, 'overlap', 0, true)).toEqual(one);
  expect((await listInputs()).find(row => row.id === second.id)?.state).toBe('queued');
  const two = await offerToolInput(sessionId, binding.conversationId, 'next-finish', now + 1, true);
  expect(two).toHaveLength(1); expect(two[0]?.text).toContain('Stage two revised');
  expect((await listInputs()).find(row => row.id === first.id)?.state).toBe('sent');
});

it('a queued finish task does not prevent a normal browser message from being claimed', async () => {
  await enqueueInput(input({ mode: 'finish' }));
  const ordinary = await enqueueInput(input());
  expect(await claimBrowserInput(ordinary.id, 'browser', binding.conversationId)).toMatchObject({ id: ordinary.id });
});

it.each(['other-turn', 'other-conversation', 'cancelled', 'legacy', 'new-turn'] as const)('does not borrow delayed completion for a queued input after %s', async change => {
  binding.model = 'gpt-5.6-sol';
  binding.activeTurnId = 'queued-source';
  binding.end = { kind: 'turn_start', outcome: '', turnId: 'queued-source', time: now - 10 };
  const row = await enqueueInput(input({ mode: 'after-turn' }));
  binding.activeTurnId = null;
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'queued-source', time: now - 1 };
  if (change === 'other-turn') binding.end.turnId = 'older-turn';
  if (change === 'other-conversation') binding.conversationId = 'conversation-b';
  if (change === 'cancelled') await cancelInput(row.id);
  if (change === 'new-turn') binding.activeTurnId = 'newer-turn';
  if (change === 'legacy') {
    const legacy = { ...row }; delete legacy.queuedTurn;
    await writeDurableNow('session-input', [legacy]);
  }
  resetInputForTests();
  expect(await pendingBrowserInputs()).toEqual([]);
  expect(await claimBrowserInput(row.id, 'page', binding.conversationId, true)).toBeNull();
});

it.each(['finish', 'after-turn'] as const)('sends only one queued %s after each exact completed turn, including across restart', async mode => {
  binding.model = 'gpt-5.6-sol';
  binding.finishEnabled = false;
  const first = await enqueueInput(input({ mode, text: 'Second stage' }));
  const second = await enqueueInput(input({ mode, text: 'Third stage' }));
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'turn-one', time: now + 1 };
  expect(await pendingBrowserInputs()).toEqual([{ id: first.id, conversationId: binding.conversationId }]);
  await claimBrowserInput(first.id, 'page', binding.conversationId, true);
  await expect(enqueueInput(input())).rejects.toThrow('One message');
  await authorizeBrowserInput(first.id, 'page', binding.conversationId);
  expect(await pendingBrowserInputs()).toEqual([]);
  await acknowledgeBrowserInput(first.id, 'page', binding.conversationId, 'stage-user-one');
  resetInputForTests();
  expect(await pendingBrowserInputs()).toEqual([]);
  expect(await claimBrowserInput(second.id, 'page', binding.conversationId, true)).toBeNull();
  binding.activeTurnId = 'turn-two';
  expect(await pendingBrowserInputs()).toEqual([]);
  binding.activeTurnId = null;
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'turn-two', time: now + 2 };
  expect(await pendingBrowserInputs()).toEqual([{ id: second.id, conversationId: binding.conversationId }]);
});

it('offers and claims scheduled after-turn rows in queue order despite distinct metadata objects', async () => {
  binding.model = 'gpt-5.6-sol';
  binding.finishEnabled = false;
  const scheduleId = randomUUID();
  binding.activeTurnId = 'scheduled-source-turn';
  binding.end = { kind: 'turn_start', outcome: '', turnId: 'scheduled-source-turn', time: now };
  const first = await enqueueInput(input({ mode: 'after-turn', dueAt: now,
    scheduled: { scheduleId, dueAt: now, late: false }, text: 'Older scheduled run' }));
  const second = await enqueueInput(input({ mode: 'after-turn', dueAt: now + 1,
    scheduled: { scheduleId, dueAt: now + 1, late: false }, text: 'Later scheduled run' }));
  expect(first.mode).toBe('after-turn');
  expect(second.mode).toBe('after-turn');

  binding.activeTurnId = null;
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'scheduled-source-turn', time: now + 1 };
  now += 2;
  expect(await pendingBrowserInputs()).toEqual([{ id: first.id, conversationId: binding.conversationId }]);
  expect(await queuedInputOfferBlocker(second.id)).toContain(first.id);
  expect(await claimBrowserInput(second.id, 'later-page', binding.conversationId, true)).toBeNull();
  expect(await claimBrowserInput(first.id, 'first-page', binding.conversationId, true)).toMatchObject({ id: first.id, state: 'browser' });
});

it('keeps direct scheduled browser claims FIFO across distinct metadata objects', async () => {
  binding.model = 'gpt-5.6-sol';
  binding.finishEnabled = false;
  const scheduleId = randomUUID();
  const first = await enqueueInput(input({ dueAt: now,
    scheduled: { scheduleId, dueAt: now, late: false }, text: 'Older direct scheduled run' }));
  const second = await enqueueInput(input({ dueAt: now + 1,
    scheduled: { scheduleId, dueAt: now + 1, late: false }, text: 'Later direct scheduled run' }));
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'after-admission-turn', time: now + 1 };
  now += 2;

  expect(await claimBrowserInput(second.id, 'later-page', binding.conversationId, true)).toBeNull();
  expect(await claimBrowserInput(first.id, 'first-page', binding.conversationId, true)).toMatchObject({ id: first.id, state: 'browser' });
});

it.each(['finish', 'after-turn'] as const)('does not advance %s on interruption, unknown outcome, error, or stale completion', async mode => {
  binding.model = 'gpt-5.6-sol';
  const row = await enqueueInput(input({ mode }));
  for (const outcome of ['interrupted', 'unknown', 'error', 'failed', 'stopped', 'stalled']) {
    binding.end = { kind: 'turn_end', outcome, turnId: 'turn-one', time: now + 1 };
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await claimBrowserInput(row.id, 'page', binding.conversationId, true)).toBeNull();
  }
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'old-turn', time: now - 1 };
  expect(await pendingBrowserInputs()).toEqual([]);
});

it.each(['finish', 'after-turn'] as const)('spends a settled Thinking failed once for ten queued %s messages across restart', async mode => {
  const rows = [];
  for (let n = 0; n < 10; n++) rows.push(await enqueueInput(input({ mode, afterTurn: true, text: `Checkpoint ${n}` })));
  binding.end = { kind: 'turn_end', outcome: 'failed', reason: 'thinking_failed', turnId: 'failed-pro-turn', time: now + 1, seq: 12 };
  expect(await pendingBrowserInputs()).toEqual([]);
  await fileSilenceInput(sessionId, binding.conversationId, binding.end.turnId, () => true);
  expect(await pendingBrowserInputs()).toEqual([{ id: rows[0]!.id, conversationId: binding.conversationId, silenceTurnId: binding.end.turnId }]);
  expect(await claimBrowserInput(rows[1]!.id, 'page', binding.conversationId, true)).toBeNull();
  expect(await claimBrowserInput(rows[0]!.id, 'page', binding.conversationId, true)).not.toBeNull();
  expect(await authorizeBrowserInput(rows[0]!.id, 'page', binding.conversationId)).toBe(true);
  expect(await acknowledgeBrowserInput(rows[0]!.id, 'page', binding.conversationId, 'next-native-user')).toBe(true);
  resetInputForTests();
  expect(await pendingBrowserInputs()).toEqual([]);
  expect((await listInputs()).filter(row => row.state === 'queued')).toHaveLength(9);
  binding.end = { ...binding.end, turnId: 'next-failed-pro-turn', time: now + 2 };
  await fileSilenceInput(sessionId, binding.conversationId, binding.end.turnId, () => true);
  expect(await pendingBrowserInputs()).toEqual([{ id: rows[1]!.id, conversationId: binding.conversationId, silenceTurnId: binding.end.turnId }]);
});

it.each(['late-tool', 'running-tool', 'new-turn', 'different-end', 'blocked'])('revokes a Thinking failed claim before Send after %s', async change => {
  const row = await enqueueInput(input({ mode: 'after-turn', afterTurn: true }));
  binding.end = { kind: 'turn_end', outcome: 'failed', reason: 'thinking_failed', turnId: 'failed-pro-turn', time: now + 1, seq: 12 };
  await fileSilenceInput(sessionId, binding.conversationId, binding.end.turnId, () => true);
  expect(await claimBrowserInput(row.id, 'page', binding.conversationId, true)).not.toBeNull();
  if (change === 'late-tool') binding.lastToolCallAt = now + 2;
  if (change === 'new-turn') binding.activeTurnId = 'resumed-turn';
  if (change === 'different-end') binding.end = { ...binding.end, turnId: 'other-turn' };
  if (change === 'blocked') binding.blocked = true;
  if (change === 'running-tool') {
    await trackInFlight({ startedAt: now + 2, transportKey: null, agent: null, outcome: null, evidence: emptyEvidence(),
      caller: { requestId: 'resumed-work', conversationId: binding.conversationId, transportKey: null } }, async () => {
      expect(await authorizeBrowserInput(row.id, 'page', binding.conversationId)).toBe(false);
    });
  } else expect(await authorizeBrowserInput(row.id, 'page', binding.conversationId)).toBe(false);
});

it('keeps Astra finish-only tasks queued after Thinking failed without explicit after-turn opt-in', async () => {
  await enqueueInput(input({ mode: 'finish' }));
  binding.end = { kind: 'turn_end', outcome: 'failed', reason: 'thinking_failed', turnId: 'failed-pro-turn', time: now + 1, seq: 12 };
  expect(await pendingBrowserInputs()).toEqual([]);
});

it('does not drain another stage while a finish-tool receipt is outstanding', async () => {
  await enqueueInput(input({ mode: 'finish' }));
  await enqueueInput(input({ mode: 'finish' }));
  await offerToolInput(sessionId, binding.conversationId, 'finish', 0, true);
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'turn-one', time: now + 1 };
  expect(await pendingBrowserInputs()).toEqual([]);
});
it('preserves more than 100 finish tasks through restart without consuming the one direct slot', async () => {
  const ids = [];
  for (let index = 0; index < 110; index++) ids.push((await enqueueInput(input({ mode: 'finish', text: `Stage ${index}` }))).id);
  resetInputForTests();
  expect((await listInputs()).filter(row => row.mode === 'finish').map(row => row.id)).toEqual(ids);
  const direct = await enqueueInput(input());
  await expect(enqueueInput(input())).rejects.toThrow('One message');
  await cancelInput(direct.id);
  resetInputForTests();
  expect((await listInputs()).filter(row => row.mode === 'finish')).toHaveLength(110);
});

it('replays an unacknowledged finish task after restart without draining the next stage', async () => {
  const first = await enqueueInput(input({ mode: 'finish', text: 'First stage' }));
  const second = await enqueueInput(input({ mode: 'finish', text: 'Second stage' }));
  const original = await offerToolInput(sessionId, binding.conversationId, 'finish', 0, true);
  resetInputForTests();
  const replay = await offerToolInput(sessionId, binding.conversationId, 'restart', now + 10, true);
  expect(replay).toEqual(original);
  expect((await listInputs()).find(row => row.id === second.id)?.state).toBe('queued');
  expect(await editQueuedInput(first.id, 'Cannot change claimed text')).toBe(false);
});

it('keeps future finish tasks after the normal send expiry', async () => {
  const row = await enqueueInput(input({ mode: 'finish' }));
  now += 60 * 60000;
  expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('queued');
});

it('rejects an oversized full plan before admission instead of silently starving tool delivery', async () => {
  const args = input({ text: '界'.repeat(16000), objective: 'Complete task', stages: Array.from({ length: 11 }, () => '界'.repeat(16000)) });
  await expect(enqueueInput(args)).rejects.toThrow('12,000');
  expect(await listInputs()).toEqual([]);
});
it('reports oversized legacy prepared tool input as failed without blocking later instructions', async () => {
  await seedLegacyInput(input({ text: '界'.repeat(16000), objective: 'Complete task', stages: Array.from({ length: 11 }, () => '界'.repeat(16000)) }));
  const next = await seedLegacyInput(input({ text: 'A deliverable instruction' }));
  const offered = await offerToolInput(sessionId, binding.conversationId, 'request', now);
  expect(offered).toHaveLength(1);
  expect(offered[0]?.text).toContain(next.text);
  expect((await listInputs())[0]).toMatchObject({ state: 'failed', error: expect.stringContaining('delivery limit') });
});
it('accepts a full 16k original request and a workflow within the UI 12k limit', async () => {
  const row = await enqueueInput(input({ sessionId: null, objective: '界'.repeat(16000), text: '界'.repeat(5000), stages: ['界'.repeat(6900)] }));
  const claimed = await claimBrowserInput(row.id, 'page', null, true);
  expect(claimed?.deliveryText).toContain(row.objective);
  expect(Buffer.byteLength(claimed!.deliveryText!)).toBeLessThan(128000);
});
it('rejects an oversized restored plan before browser handout and leaves a visible failure', async () => {
  const row = await seedLegacyInput(input({ sessionId: null, text: '界'.repeat(16000), stages: Array.from({ length: 11 }, () => '界'.repeat(16000)) }));
  await expect(claimBrowserInput(row.id, 'page', null, true)).rejects.toThrow('delivery limit');
  expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'failed', owner: null, error: expect.stringContaining('delivery limit') });
  expect(await pendingBrowserInputs()).toEqual([]);
});
it.each(['goal', 'loop'] as const)('delivers the complete saved %s objective even when its generated opening omits constraints', async automation => {
  configureInputDelivery({ applyAutomation: automate, changed, prepareText: entry => entry.text + '\nHarness reminder' });
  const first = await enqueueInput(input({ sessionId: null, automation, objective: 'Report numbered arithmetic replies. Use no tools, files or workers.', text: 'LOOP_CEDAR_1' }));
  const claimed = await claimBrowserInput(first.id, 'page', null, true);
  expect(claimed?.deliveryText).toContain(first.objective);
  expect(claimed?.deliveryText).toContain(first.text);
  expect(claimed?.deliveryText).toContain('Harness reminder');
  expect((await listInputs()).find(row => row.id === first.id)?.text).toBe(first.text);
  resetInputForTests();
  expect((await listInputs()).find(row => row.id === first.id)?.deliveryText).toBe(claimed?.deliveryText);
});
it('delivers the original objective and complete workflow in the first plan message', async () => {
  configureInputDelivery({ applyAutomation: automate, changed, prepareText: entry => entry.text + '\nHarness reminder' });
  const first = await enqueueInput(input({ sessionId: null, objective: 'Build the whole requested application with two subagents.', text: 'Implement all requirements; delegate immediately.', stages: ['Exercise the app with computer use and fix failures.', 'Independent code review and final acceptance.'] }));
  const claimed = await claimBrowserInput(first.id, 'page', null, true);
  expect(claimed?.deliveryText).toContain(first.objective);
  for (const stage of [first.text, ...first.stages!]) expect(claimed?.deliveryText).toContain(stage);
  expect(claimed?.deliveryText).toContain('Harness reminder');
  expect((await listInputs()).find(row => row.id === first.id)?.text).toBe(first.text);
  resetInputForTests();
  expect((await listInputs()).find(row => row.id === first.id)?.deliveryText).toBe(claimed?.deliveryText);
});
it('durably queues all finish-plan stages immediately and keeps manual deletion and edits independent', async () => {
  const args = input({ mode: 'finish', text: 'First checkpoint', stages: ['Delete this checkpoint', 'Last checkpoint'] });
  const first = await enqueueInput(args);
  expect(first.stagesApplied).toBe(true);
  const initial = await listInputs();
  expect(initial.map(row => row.text)).toEqual([args.text, ...args.stages!]);
  expect(initial.every(row => row.state === 'queued' && row.mode === 'finish')).toBe(true);
  expect(await pendingBrowserInputs()).toEqual([]);
  resetInputForTests();
  await enqueueInput(args); // An admission retry must not duplicate the children.
  expect((await listInputs()).map(row => row.id)).toEqual(initial.map(row => row.id));
  await cancelInput(initial[1]!.id);
  await editQueuedInput(initial[2]!.id, 'Edited last checkpoint');
  const offered = await offerToolInput(sessionId, binding.conversationId, 'finish-first', now, true);
  expect(offered).toHaveLength(1);
  expect(offered[0]!.text).toBe('First checkpoint');
  now++;
  await acknowledgeToolInput(sessionId, binding.conversationId, 'next-request', now);
  resetInputForTests();
  const remaining = (await listInputs()).filter(row => row.state === 'queued');
  expect(remaining.map(row => row.text)).toEqual(['Edited last checkpoint']);
  expect((await listInputs()).filter(row => row.text === 'Delete this checkpoint')).toHaveLength(1);
});

it('materializes remaining plan stages once after exact delivery, across restart', async () => {
  const first = input({ sessionId: null, model: 'gpt-5.6-sol', reasoningEffort: 'high', stages: ['Implement remaining work', 'Verify acceptance'] });
  await enqueueInput(first);
  expect((await listInputs()).filter(row => row.mode === 'finish')).toHaveLength(0);
  await claimBrowserInput(first.id, 'plan-tab', null);
  await acknowledgeBrowserInput(first.id, 'plan-tab', binding.conversationId);
  resetInputForTests();
  const initial = (await listInputs()).filter(row => row.mode === 'finish');
  expect(initial.map(row => row.text)).toEqual(first.stages);
  expect(initial.every(row => row.sessionId === first.id)).toBe(true);
  expect(initial.every(row => row.model === null && row.reasoningEffort === null)).toBe(true);
  resetInputForTests();
  expect((await listInputs()).filter(row => row.mode === 'finish').map(row => row.id)).toEqual(initial.map(row => row.id));
  expect(await pendingBrowserInputs()).toEqual([]);
});

it('publishes browser decision partials only to the current exact waiter without completing it', async () => {
  const { publishBrowserDecision } = await import('../src/main/session/input.js');
  const abort = new AbortController(), publish = vi.fn();
  const answer = requestBrowserDecision('Exact helper question', abort.signal, { publish });
  await vi.waitFor(async () => expect(await listInputs()).toHaveLength(1));
  const entry = (await listInputs())[0]!;
  const claimed = await claimBrowserInput(entry.id, 'helper-owner', null);
  expect(claimed).not.toBeNull();
  await acknowledgeBrowserInput(entry.id, 'helper-owner', 'helper-conversation');
  expect(await publishBrowserDecision(entry.id, 'wrong-owner', 'helper-conversation', 'partial')).toBe(false);
  expect(await publishBrowserDecision(entry.id, 'helper-owner', 'other-conversation', 'partial')).toBe(false);
  expect(await publishBrowserDecision(entry.id, 'helper-owner', 'helper-conversation', 'x'.repeat(8001))).toBe(false);
  expect(await publishBrowserDecision(entry.id, 'helper-owner', 'helper-conversation', 'Actual partial')).toBe(true);
  expect(publish).toHaveBeenCalledExactlyOnceWith('Actual partial');
  abort.abort(); await expect(answer).rejects.toThrow('goal_browser_cancelled');
  expect(await publishBrowserDecision(entry.id, 'helper-owner', 'helper-conversation', 'late')).toBe(false);
});


it.each(REASONING_EFFORTS)('preserves canonical effort %s through validation and durable browser pickup', async reasoningEffort => {
  const args = inputArgs.parse(input({ model: 'observed-model', reasoningEffort }));
  const entry = await enqueueInput(args);
  await flushDurable();
  resetInputForTests();
  expect(await claimBrowserInput(entry.id, 'page', binding.conversationId)).toMatchObject({ model: 'observed-model', reasoningEffort });
});

it.each(['default', 'instant', 'High', 'invented', 1, {}])('rejects noncanonical wire effort %j', reasoningEffort => {
  expect(inputArgs.safeParse({ ...input(), reasoningEffort }).success).toBe(false);
});


it('binds decision helper provenance from exact ACK and restores it from the durable receipt', async () => {
  const bindHelper = vi.fn(async () => undefined);
  configureInputDelivery({ applyAutomation: automate, changed, bindHelper });
  const controller = new AbortController();
  const answer = requestBrowserDecision('Plan this', controller.signal, { sourceSessionId: sessionId });
  await vi.waitFor(async () => expect(await listInputs()).toHaveLength(1));
  const [row] = await listInputs();
  await claimBrowserInput(row!.id, 'helper-page', null);
  expect(await acknowledgeBrowserInput(row!.id, 'helper-page', 'exact-helper-chat')).toBe(true);
  expect(bindHelper).toHaveBeenCalledWith('exact-helper-chat', sessionId);
  controller.abort(); await expect(answer).rejects.toThrow('goal_browser_cancelled');
  await flushDurable(); resetInputForTests();
  bindHelper.mockClear(); configureInputDelivery({ applyAutomation: automate, changed, bindHelper });
  await listInputs();
  expect(bindHelper).toHaveBeenCalledWith('exact-helper-chat', sessionId);
});

describe('Astra delivery boundaries and stacked direct input', () => {
  it('maps active Astra after-turn to finish durably and preserves original retry identity', async () => {
    binding.activeTurnId = 'active-astra';
    const args = input({ mode: 'after-turn' });
    expect(await sessionInputPolicy(sessionId)).toMatchObject({ queueAtFinish: true, canInject: true, browserAllowed: false });
    expect(await enqueueInput(args)).toMatchObject({ mode: 'finish', requestedMode: 'after-turn' });
    binding.activeTurnId = null;
    resetInputForTests();
    expect(await enqueueInput(args)).toMatchObject({ mode: 'finish', requestedMode: 'after-turn' });
    expect(await offerToolInput(sessionId, binding.conversationId, 'ordinary', now)).toEqual([]);
    expect(await offerToolInput(sessionId, binding.conversationId, 'finish', now, true)).toHaveLength(1);
  });
  it.each(['disabled', 'worker', 'helper', 'non-astra'])('does not map after-turn for %s', async condition => {
    binding.activeTurnId = 'active';
    if (condition === 'disabled') binding.finishEnabled = false;
    if (condition === 'worker' || condition === 'helper') binding.origin = condition;
    if (condition === 'non-astra') binding.model = 'gpt-5.6-pro';
    expect((await sessionInputPolicy(sessionId)).queueAtFinish).toBe(false);
    expect((await enqueueInput(input({ mode: 'after-turn' }))).mode).toBe('after-turn');
  });
  it('rechecks newer bridge activity at the final browser authorization boundary', async () => {
    let active = false;
    configureInputDelivery({ applyAutomation: automate, changed, activity: () => ({ possible: active, exact: active }) });
    const row = await enqueueInput(input());
    expect(await claimBrowserInput(row.id, 'page', binding.conversationId, true)).not.toBeNull();
    active = true;
    expect(await sessionInputPolicy(sessionId)).toMatchObject({ queueAtFinish: true, canInject: true, browserAllowed: false });
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await authorizeBrowserInput(row.id, 'page', binding.conversationId)).toBe(false);
    active = false;
    expect(await authorizeBrowserInput(row.id, 'page', binding.conversationId)).toBe(true);
  });
  it.each([null, { kind: 'turn_end', outcome: 'unknown', turnId: 'unknown', time: 1000 }])('delivers explicit input in an idle adopted Astra chat without manufacturing completion (%j)', async end => {
    binding.end = end;
    const checkpoint = await enqueueInput(input({ mode: 'after-turn', text: 'Automatic checkpoint' }));
    const row = await enqueueInput(input());
    expect(await sessionInputPolicy(sessionId)).toMatchObject({ browserAllowed: true, settled: false });
    expect((await pendingBrowserInputs()).map(entry => entry.id)).toEqual([row.id]);
    resetInputForTests();
    expect(await claimBrowserInput(row.id, 'page', binding.conversationId, true)).not.toBeNull();
    expect(await authorizeBrowserInput(row.id, 'page', binding.conversationId)).toBe(true);
    expect(await claimBrowserInput(checkpoint.id, 'page', binding.conversationId)).toBeNull();
    expect((await listInputs()).find(entry => entry.id === checkpoint.id)?.state).toBe('queued');
  });
  it('retains non-Astra browser behavior with unknown terminal evidence', async () => {
    binding.model = 'gpt-5.6-sol'; binding.end = null;
    const row = await enqueueInput(input());
    expect(await claimBrowserInput(row.id, 'page', binding.conversationId)).not.toBeNull();
  });
  it('batches all direct instructions in order while leaving finish stages for a separate boundary', async () => {
    binding.activeTurnId = 'active';
    const stage = await enqueueInput(input({ mode: 'finish', text: 'Stage' }));
    const rows: InputEntry[] = [];
    for (let n = 0; n < 66; n++) rows.push(await enqueueInput(input({ text: `Instruction ${n}` })));
    const offered = await offerToolInputBatch(sessionId, binding.conversationId, 'poll', now, true);
    expect(offered.messages).toHaveLength(66);
    expect(offered.messages.map(row => row.text)).toEqual(rows.map(row => row.text));
    expect(JSON.stringify(offered).match(/Use session_finish/g)).toHaveLength(1);
    for (const row of rows) expect(JSON.stringify(offered)).not.toContain(row.id);
    expect((await listInputs()).find(row => row.id === stage.id)?.state).toBe('queued');
    expect(await offerToolInputBatch(sessionId, binding.conversationId, 'same', now, true)).toEqual(offered);
    now++;
    await acknowledgeToolInput(sessionId, binding.conversationId, 'same', now);
    expect((await listInputs()).filter(row => row.state === 'sent')).toHaveLength(66);
    expect(await offerToolInput(sessionId, binding.conversationId, 'same', now, true)).toHaveLength(1);
  });
  it('keeps the one pending normal browser send limit when no turn is active', async () => {
    await enqueueInput(input());
    await expect(enqueueInput(input())).rejects.toThrow('One message');
  });
  it('bounds a multibyte batch with one reminder and delivers the remaining input on the next invocation', async () => {
    binding.activeTurnId = 'active';
    const rows: InputEntry[] = [];
    for (let index = 0; index < 3; index++) rows.push(await enqueueInput(input({ text: `${index}:` + '界'.repeat(15998) })));
    const first = await offerToolInputBatch(sessionId, binding.conversationId, 'request', now);
    expect(first.messages.map(row => row.text)).toEqual(rows.slice(0, 2).map(row => row.text));
    const envelope = '\n--- New instructions from the user ---\n' + first.messages.map(row => row.text).join('\n\n') + '\n\n' + first.reminder;
    expect(Buffer.byteLength(envelope)).toBeLessThanOrEqual(128000);
    expect((await listInputs()).find(row => row.id === rows[2]!.id)?.state).toBe('queued');
    const second = await offerToolInputBatch(sessionId, binding.conversationId, 'request', ++now);
    expect(second.messages.map(row => row.text)).toEqual([rows[2]!.text]);
    expect(second.reminder).toBe(first.reminder);
    expect((await listInputs()).filter(row => row.state === 'sent')).toHaveLength(2);
  });
});

it('admits active direct injections independently across chats and preserves all of them', async () => {
  binding.activeTurnId = 'active';
  const a = await enqueueInput(input({ sessionId, text: 'A' }));
  const b = await enqueueInput(input({ sessionId: 'session-two', text: 'B' }));
  const again = await enqueueInput(input({ sessionId, text: 'A2' }));
  expect([a, b, again].every(row => row.transportIntent === 'tool')).toBe(true);
  now += 60001;
  binding.activeTurnId = null;
  resetInputForTests();
  expect((await listInputs()).filter(row => row.state === 'queued')).toHaveLength(3);
  expect(await offerToolInput(sessionId, 'conversation-a', 'tool-a', now)).toHaveLength(2);
  expect(await offerToolInput('session-two', 'conversation-b', 'tool-b', now)).toHaveLength(1);
});
it('keeps a migrated legacy initial browser attempt queued past its old startup deadline', async () => {
  const row = await seedLegacyInput(input({ sessionId: null, dueAt: now + 120000 }));
  now += 179999;
  resetInputForTests();
  expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe('queued');
  now++;
  expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'queued', opening: true, sessionId: row.id });
  expect(await claimBrowserInput(row.id, 'late', null)).toMatchObject({ id: row.id, state: 'browser' });
});
it('never times out an intentional after-turn wait or a finish stage', async () => {
  binding.activeTurnId = 'active';
  binding.finishEnabled = false;
  const after = await enqueueInput(input({ mode: 'after-turn', afterTurn: true }));
  const stage = await enqueueInput(input({ mode: 'finish' }));
  now += 86400000;
  resetInputForTests();
  expect((await listInputs()).filter(row => [after.id, stage.id].includes(row.id)).every(row => row.state === 'queued')).toBe(true);
});
it('allows one browser send alongside other-chat tool input but prevents same-chat competing browser sends', async () => {
  binding.activeTurnId = 'active';
  const tool = await enqueueInput(input());
  binding.activeTurnId = null;
  // No terminal proof for the previously active turn: the tool route is still held.
  binding.end = null;
  const browser = await enqueueInput(input({ sessionId: null }));
  expect(browser.transportIntent).toBe('browser');
  expect(await pendingBrowserInputs()).toEqual([{ id: browser.id, conversationId: null }]);
  const independent = await enqueueInput(input({ sessionId: null }));
  await cancelInput(independent.id);
  await cancelInput(browser.id);
  await expect(enqueueInput(input())).rejects.toThrow('One message');
  expect((await listInputs()).find(row => row.id === tool.id)?.state).toBe('queued');
});

it('recovers only an unoffered tool intent after the target is positively settled', async () => {
  binding.activeTurnId = 'old-active';
  const row = await enqueueInput(input());
  expect(row.transportIntent).toBe('tool');
  binding.activeTurnId = null;
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'old-active', time: now + 1 };
  const claimed = await claimBrowserInput(row.id, 'recovery-page', binding.conversationId, true);
  expect(claimed).toMatchObject({ state: 'browser', transportIntent: 'browser' });
  expect(await offerToolInput(sessionId, binding.conversationId, 'competing-tool', now + 2)).toEqual([]);
  expect(await authorizeBrowserInput(row.id, 'recovery-page', binding.conversationId)).toBe(true);
});

it('never redirects a tool input whose offer may already have reached the model', async () => {
  binding.activeTurnId = 'active-tool-turn';
  const row = await enqueueInput(input());
  expect(await offerToolInput(sessionId, binding.conversationId, 'offered-request', now)).toHaveLength(1);
  binding.activeTurnId = null;
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'active-tool-turn', time: now + 1 };
  expect(await claimBrowserInput(row.id, 'other-page', binding.conversationId, true)).toBeNull();
  expect((await listInputs()).find(entry => entry.id === row.id)).toMatchObject({ state: 'tool', offeredAt: now });
});

it('keeps Astra finish-only tasks off browser transport across restart and permits explicit per-task opt-in', async () => {
  const row = await enqueueInput(input({ mode: 'finish' }));
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'astra-ended', time: now + 1 };
  expect(await pendingBrowserInputs()).toEqual([]);
  expect(await claimBrowserInput(row.id, 'page', binding.conversationId, true)).toBeNull();
  resetInputForTests();
  expect(await pendingBrowserInputs()).toEqual([]);
  expect(await editQueuedInput(row.id, row.text, true)).toBe(true);
  resetInputForTests();
  expect(await pendingBrowserInputs()).toEqual([{ id: row.id, conversationId: binding.conversationId }]);
  expect(await editQueuedInput(row.id, row.text, false)).toBe(true);
  expect(await pendingBrowserInputs()).toEqual([]);
  expect(await offerToolInput(sessionId, binding.conversationId, 'finish-only-test', now, true)).toHaveLength(1);
});
it('keeps a finish-only head ahead of opted-in browser tasks until explicitly reordered', async () => {
  const blocked = await enqueueInput(input({ mode: 'finish', text: 'Finish-only implementation' }));
  const after = await enqueueInput(input({ mode: 'finish', text: 'Inspect the current result', afterTurn: true }));
  const later = await enqueueInput(input({ mode: 'finish', text: 'Inspect again', afterTurn: true }));
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'astra-ended', time: now + 1 };
  resetInputForTests();
  expect(await pendingBrowserInputs()).toEqual([]);
  expect(await claimBrowserInput(blocked.id, 'page', binding.conversationId, true)).toBeNull();
  expect(await claimBrowserInput(later.id, 'page', binding.conversationId, true)).toBeNull();
  expect(await claimBrowserInput(after.id, 'page', binding.conversationId, true)).toBeNull();
  expect(await reorderQueuedInputs(sessionId, [after.id, blocked.id, later.id])).toBe(true);
  expect(await pendingBrowserInputs()).toEqual([{ id: after.id, conversationId: binding.conversationId }]);
  expect(await claimBrowserInput(after.id, 'page', binding.conversationId, true)).not.toBeNull();
  expect(await authorizeBrowserInput(after.id, 'page', binding.conversationId)).toBe(true);
  expect(await acknowledgeBrowserInput(after.id, 'page', binding.conversationId, 'message-after')).toBe(true);
  resetInputForTests();
  expect(await pendingBrowserInputs()).toEqual([]);
  expect((await listInputs()).find(row => row.id === blocked.id)?.state).toBe('queued');
});

describe('visible input priority before Goal', () => {
  it('keeps an ineligible future finish-only head ahead of Goal without affecting another session', async () => {
    const row = await enqueueInput(input({ mode: 'finish', dueAt: now + 60_000 }));
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await inputBeforeGoal(sessionId, 'previous-turn')).toBe('queued');
    expect(await inputBeforeGoal('session-two', 'previous-turn')).toBeNull();
    expect(await cancelInput(row.id)).toBe(true);
    expect(await inputBeforeGoal(sessionId, 'previous-turn')).toBeNull();
  });

  it.each(['browser', 'tool'] as const)('keeps unresolved %s custody ahead of Goal across input restore', async transport => {
    const row = await enqueueInput(input());
    if (transport === 'browser') expect(await claimBrowserInput(row.id, 'page', binding.conversationId, true)).not.toBeNull();
    else expect(await offerToolInput(sessionId, binding.conversationId, 'offer', now)).toHaveLength(1);
    resetInputForTests();
    expect(await inputBeforeGoal(sessionId, 'previous-turn')).toBe('queued');
    expect((await listInputs()).find(entry => entry.id === row.id)?.state).toBe(transport);
  });

  it('keeps a consumed completion ahead of Goal after its last user card is sent and restored', async () => {
    const row = await enqueueInput(input({ mode: 'after-turn' }));
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'source-final', time: now + 1 };
    expect(await claimBrowserInput(row.id, 'page', binding.conversationId, true)).not.toBeNull();
    expect(await inputBeforeGoal(sessionId, 'source-final')).toBe('queued');
    expect(await authorizeBrowserInput(row.id, 'page', binding.conversationId)).toBe(true);
    expect(await acknowledgeBrowserInput(row.id, 'page', binding.conversationId, 'accepted-question')).toBe(true);
    resetInputForTests();
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await inputBeforeGoal(sessionId, 'source-final')).toBe('consumed');
    expect(await inputBeforeGoal(sessionId, 'different-final')).toBeNull();
    expect(await inputBeforeGoal('session-two', 'source-final')).toBeNull();
  });

  it('does not let a tool-only finish checkpoint overtake an after-turn head', async () => {
    const head = await enqueueInput(input({ mode: 'after-turn', text: 'First via browser' }));
    await enqueueInput(input({ mode: 'finish', text: 'Later checkpoint' }));
    expect(await hasEligibleToolInput(sessionId, true)).toBe(false);
    expect(await offerToolInput(sessionId, binding.conversationId, 'finish', now, true)).toEqual([]);
    expect((await listInputs()).every(row => row.state === 'queued')).toBe(true);
    expect(await cancelInput(head.id)).toBe(true);
    expect(await hasEligibleToolInput(sessionId, true)).toBe(true);
    expect((await offerToolInput(sessionId, binding.conversationId, 'next-finish', now + 1, true))[0]?.text).toContain('Later checkpoint');
  });

  it('moves an unclaimed silence boundary to the newly elected visible head without resetting its wait', async () => {
    const a = await enqueueInput(input({ mode: 'after-turn', text: 'A' }));
    const b = await enqueueInput(input({ mode: 'after-turn', text: 'B' }));
    binding.end = { kind: 'turn_end', outcome: 'failed', reason: 'thinking_failed', turnId: 'failed-source', time: now, seq: 12 };
    const listenUntil = now + 300_000;
    expect(await fileSilenceInput(sessionId, binding.conversationId, binding.end.turnId, () => true, listenUntil)).toBe(true);
    expect(await reorderQueuedInputs(sessionId, [b.id, a.id])).toBe(true);
    resetInputForTests();
    const reordered = await listInputs();
    expect(reordered.find(row => row.id === a.id)?.silenceBoundary).toBeUndefined();
    expect(reordered.find(row => row.id === b.id)?.silenceBoundary).toMatchObject({ turnId: 'failed-source', listenUntil });
    expect(await pendingBrowserInputs()).toEqual([]);
    now = listenUntil;
    expect(await pendingBrowserInputs()).toEqual([{ id: b.id, conversationId: binding.conversationId, silenceTurnId: 'failed-source' }]);
    expect(await claimBrowserInput(a.id, 'page', binding.conversationId, true)).toBeNull();
    expect(await claimBrowserInput(b.id, 'page', binding.conversationId, true)).not.toBeNull();
  });
});
it('rechecks Astra finish-only policy at final browser authorization after a model change', async () => {
  binding.model = 'gpt-5.6-pro';
  const row = await enqueueInput(input({ mode: 'finish' }));
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'ordinary-ended', time: now + 1 };
  expect(await claimBrowserInput(row.id, 'page', binding.conversationId, true)).not.toBeNull();
  binding.model = 'gpt-6-astra';
  expect(await authorizeBrowserInput(row.id, 'page', binding.conversationId)).toBe(false);
});

it('delivers a legacy finish checkpoint after an ordinary turn without restoring its old Pro selection', async () => {
  const args = input({ mode: 'finish', model: '6', reasoningEffort: 'pro', text: 'Final checkpoint' });
  const row = await enqueueInput(args);
  resetInputForTests();
  binding.model = 'gpt-5.6-sol';
  binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'ordinary-completed', time: now + 1 };
  expect(await pendingBrowserInputs()).toEqual([{ id: row.id, conversationId: binding.conversationId }]);
  const claimed = await claimBrowserInput(row.id, 'page', binding.conversationId, true);
  expect(claimed).toMatchObject({ model: null, reasoningEffort: null, text: 'Final checkpoint' });
  expect(claimed?.deliveryText).not.toContain('session_finish');
  expect(await authorizeBrowserInput(row.id, 'page', binding.conversationId)).toBe(true);
  // Authored identity remains valid even though browser delivery inherits selection.
  expect(await enqueueInput(args)).toMatchObject({ id: row.id, model: '6', reasoningEffort: 'pro' });
  await acknowledgeBrowserInput(row.id, 'page', binding.conversationId, 'native-checkpoint');
  resetInputForTests();
  expect(await pendingBrowserInputs()).toEqual([]);
});

describe('one silence delivery for a correction and its next checkpoint', () => {
  async function stagedImage() {
    const sharp = (await import('sharp')).default;
    const bytes = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#888888' } }).png().toBuffer();
    return stageInputAttachment({ name: 'shape.png', bytes }, new Set());
  }
  it.each(['text', 'image'] as const)('keeps %s injection on the exact MCP grant after a native completed event', async kind => {
    binding.model = 'gpt-6-pro'; binding.finishEnabled = false;
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'retained-mcp-turn', time: now, seq: 12 };
    configureInputDelivery({ applyAutomation: automate, changed,
      activity: () => ({ possible: true, exact: true, turnId: 'retained-mcp-turn', model: 'pro' }) });
    expect(await sessionInputPolicy(sessionId)).toMatchObject({ canInject: true, injectionTurnId: 'retained-mcp-turn', settled: false, browserAllowed: false });
    const image = kind === 'image' ? await stagedImage() : null;
    const correction = await enqueueInput(input({ delivery: 'tool', ...(image ? { attachments: [image] } : {}) }));
    expect(correction.transportIntent).toBe('tool');
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await offerToolInput(sessionId, binding.conversationId, 'continued-exact-call', now)).toEqual([
      expect.objectContaining({ text: correction.text, images: image ? [expect.objectContaining({ dataUrl: expect.stringMatching(/^data:image\/webp;base64,/) })] : [] })
    ]);
  });

  it('rejects an image preparation whose retained exact turn changed during normalization', async () => {
    binding.model = 'gpt-6-pro'; binding.finishEnabled = false;
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'retained-mcp-turn', time: now, seq: 12 };
    let observations = 0;
    configureInputDelivery({ applyAutomation: automate, changed,
      activity: () => ({ possible: true, exact: true, turnId: ++observations === 1 ? 'retained-mcp-turn' : 'replacement-turn', model: 'pro' }) });
    const image = await stagedImage();
    await expect(enqueueInput(input({ attachments: [image], attachmentDelivery: 'tool' })))
      .rejects.toThrow('active chat changed while preparing images');
    expect(await listInputs()).toEqual([]);
  });

  async function bundle(manual: Partial<InputArgs> = {}, checkpoint: Partial<InputArgs> = {}) {
    binding.model = 'gpt-6-pro'; binding.finishEnabled = false;
    binding.activeTurnId = 'silent-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'silent-turn', time: now, seq: 12 };
    const head = await seedLegacyInput(input({ mode: 'after-turn', text: 'Check geometry', ...checkpoint }));
    const later = await enqueueInput(input({ mode: 'after-turn', text: 'Later checkpoint' }));
    const correction = await enqueueInput(input({ text: 'Use real 3D shapes', ...manual }));
    const listenUntil = now + 600_000;
    expect(await fileSilenceInput(sessionId, binding.conversationId, 'silent-turn', () => true, listenUntil)).toBe(true);
    expect(await pendingBrowserInputs()).toEqual([]);
    // Recovery follows the correction's ticket even though the checkpoint came first.
    expect(await pendingQueuedPickups()).toEqual([expect.objectContaining({ sourceTurnId: 'silent-turn', listenUntil })]);
    now = listenUntil;
    return { head, later, correction };
  }

  it('keeps scheduled rows out of silence selection so an ordinary after-turn row owns the pickup', async () => {
    binding.model = 'gpt-6-astra'; binding.finishEnabled = false; binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'silent-turn', time: now + 1, seq: 13 };
    const previousQuestions = binding.questions;
    binding.questions = [{ kind: 'assistant_message', message: { text: 'Answer', truncated: false, chars: 6 },
      final: true, seq: 12, time: now, source: 'extension', turnId: 'silent-turn' }];
    try {
      const scheduled = await seedLegacyInput(input({ mode: 'after-turn', scheduled: { scheduleId: randomUUID(), dueAt: now, late: false } }));
      const ordinary = await seedLegacyInput(input({ mode: 'after-turn', text: 'Ordinary checkpoint' }));
      const listenUntil = now + 300_000;
      expect(await fileSilenceInput(sessionId, binding.conversationId, 'silent-turn', () => true, listenUntil)).toBe(true);
      expect((await listInputs()).find(row => row.id === scheduled.id)?.silenceBoundary).toBeUndefined();
      expect((await listInputs()).find(row => row.id === ordinary.id)?.silenceBoundary).toMatchObject({ turnId: 'silent-turn', listenUntil });
      expect(await pendingQueuedPickups()).toEqual([expect.objectContaining({ inputId: ordinary.id, sourceTurnId: 'silent-turn' })]);
    } finally {
      binding.questions = previousQuestions;
    }
  });

  it('keeps the Core mention on a picture request that goes out together with a queued checkpoint', async () => {
    // The combined message also carries the next instruction, which may need the app.
    const { correction } = await bundle({ text: 'Create an image of a red cube' });
    const claim = await claimBrowserInput(correction.id, 'first-page', binding.conversationId, true);
    expect(claim?.text).toBe('Create an image of a red cube\n\nNext queued instruction:\nCheck geometry');
    expect(claim).not.toHaveProperty('coreMention');
  });

  it('claims only the next checkpoint, restores exact bytes, and records one combined native receipt', async () => {
    const { head, later, correction } = await bundle();
    const history = vi.fn(async (_row: Readonly<InputEntry>) => true);
    configureInputDelivery({ applyAutomation: automate, changed, recordDelivered: history });
    const claim = await claimBrowserInput(correction.id, 'first-page', binding.conversationId, true);
    expect(claim?.text).toBe('Use real 3D shapes\n\nNext queued instruction:\nCheck geometry');
    expect(await claimBrowserInput(head.id, 'other-page', binding.conversationId, true)).toBeNull();
    expect(await editQueuedInput(head.id, 'Racing edit')).toBe(false);
    resetInputForTests();
    const reclaimed = await claimBrowserInput(correction.id, 'replacement-page', binding.conversationId, true);
    expect(reclaimed?.text).toBe(claim?.text);
    expect(await authorizeBrowserInput(correction.id, 'first-page', binding.conversationId)).toBe(false);
    expect(await authorizeBrowserInput(correction.id, 'replacement-page', binding.conversationId)).toBe(true);
    expect(await acknowledgeBrowserInput(head.id, 'replacement-page', binding.conversationId, 'native-id')).toBe(false);
    expect(await acknowledgeBrowserInput(correction.id, 'replacement-page', binding.conversationId, 'native-id')).toBe(true);
    expect(history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: correction.id, text: claim?.text, messageId: 'native-id' }), expect.any(Function));
    const rows = await listInputs();
    for (const id of [head.id, correction.id]) expect(rows.find(row => row.id === id)).toMatchObject({ state: 'sent', messageId: 'native-id', historyRecorded: true });
    expect(rows.find(row => row.id === later.id)).toMatchObject({ state: 'queued' });
    expect(await enqueueInput(input({ ...correction }))).toMatchObject({ text: 'Use real 3D shapes' });
  });

  it('releases both unsubmitted claims when real work resumes and injects only the correction', async () => {
    const { head, correction } = await bundle();
    await claimBrowserInput(correction.id, 'page', binding.conversationId, true);
    await revokeSilenceInputs(sessionId);
    now += 61_000;
    const rows = await listInputs();
    for (const id of [head.id, correction.id]) expect(rows.find(row => row.id === id)).toMatchObject({ state: 'queued', owner: null });
    expect(rows.find(row => row.id === correction.id)?.companionInputId).toBeUndefined();
    expect(await authorizeBrowserInput(correction.id, 'page', binding.conversationId)).toBe(false);
    expect(await offerToolInput(sessionId, binding.conversationId, 'resumed-call', now)).toEqual([expect.objectContaining({ text: 'Use real 3D shapes' })]);
  });

  it.each(['cancel', 'failure', 'delay'] as const)('keeps both originals under one late receipt after %s', async outcome => {
    const { head, correction } = await bundle();
    await claimBrowserInput(correction.id, 'page', binding.conversationId, true);
    await authorizeBrowserInput(correction.id, 'page', binding.conversationId);
    if (outcome === 'cancel') expect(await cancelInput(head.id)).toBe(true);
    if (outcome === 'failure') expect(await failBrowserInput(correction.id, 'page', 'Lost response after Send')).toBe(true);
    if (outcome === 'delay') now += 45_001;
    resetInputForTests();
    for (const id of [head.id, correction.id]) expect((await listInputs()).find(row => row.id === id)).toMatchObject({ state: outcome === 'delay' ? 'browser' : 'cancelled' });
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await claimBrowserInput(correction.id, 'replacement-page', binding.conversationId, true)).toBeNull();
    expect(await acknowledgeBrowserInput(correction.id, 'page', binding.conversationId, 'late-native-id')).toBe(true);
    for (const id of [head.id, correction.id]) expect((await listInputs()).find(row => row.id === id)).toMatchObject({ state: outcome === 'delay' ? 'sent' : 'cancelled', messageId: 'late-native-id' });
  });

  it('preserves authorized bundle custody against a fresh-work revocation and false safe-withdrawal report', async () => {
    const { head, correction } = await bundle();
    await claimBrowserInput(correction.id, 'page', binding.conversationId, true);
    await authorizeBrowserInput(correction.id, 'page', binding.conversationId);
    await revokeSilenceInputs(sessionId);
    expect((await listInputs()).filter(row => row.state === 'browser')).toHaveLength(2);
    await failBrowserInput(correction.id, 'page', 'After-turn pickup was withdrawn before Send.');
    expect((await listInputs()).find(row => row.id === head.id)?.state).toBe('cancelled');
    expect(await offerToolInput(sessionId, binding.conversationId, 'resumed', now)).toEqual([]);
  });

  it('reserves both rows before a failing automation transition can publish either claim', async () => {
    const { head, correction } = await bundle({ automation: 'off' });
    automate.mockRejectedValueOnce(new Error('Control persistence failed'));
    await expect(claimBrowserInput(correction.id, 'page', binding.conversationId, true)).rejects.toThrow('Control persistence failed');
    resetInputForTests();
    for (const id of [head.id, correction.id]) expect((await listInputs()).find(row => row.id === id)?.state).toBe('failed');
    expect(await pendingBrowserInputs()).toEqual([]);
  });

  it('preserves the file preparation timeout when only the checkpoint has a native attachment', async () => {
    const file = { id: randomUUID(), name: 'shape.stl', mimeType: 'application/octet-stream', size: 42 };
    const { head, correction } = await bundle({}, { attachments: [file] });
    const claim = await claimBrowserInput(correction.id, 'page', binding.conversationId, true);
    expect(claim?.attachments).toEqual([file]);
    now += 120_001;
    resetInputForTests();
    for (const id of [head.id, correction.id]) expect((await listInputs()).find(row => row.id === id)?.state).toBe('browser');
    now += 600_000;
    for (const id of [head.id, correction.id]) expect((await listInputs()).find(row => row.id === id)?.state).toBe('cancelled');
  });

  it.each(['text', 'images'] as const)('sends the correction alone if the optional checkpoint would exceed the %s bound', async kind => {
    const image = { name: 'shape.webp', dataUrl: 'data:image/webp;base64,AAAA' };
    const { head, correction } = kind === 'text'
      ? await bundle({ text: 'x'.repeat(90_000) }, { text: 'y'.repeat(10_000) })
      : await bundle({ images: Array(10).fill(image) }, { images: [image] });
    const claim = await claimBrowserInput(correction.id, 'page', binding.conversationId, true);
    expect(claim?.text).toBe(correction.text);
    expect(claim?.companionInputId).toBeUndefined();
    expect((await listInputs()).find(row => row.id === head.id)?.state).toBe('queued');
  });

  it('lets failed-turn correction bypass the initial five-minute wait while retaining a native-busy five-minute deferral', async () => {
    binding.model = 'gpt-6-pro'; binding.finishEnabled = false;
    binding.activeTurnId = 'failed-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'failed-turn', time: now, seq: 12 };
    const checkpoint = await enqueueInput(input({ mode: 'after-turn', text: 'Wait for automatic pickup' }));
    const correction = await enqueueInput(input());
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'failed', reason: 'thinking_failed', turnId: 'failed-turn', time: now, seq: 13 };
    await fileSilenceInput(sessionId, binding.conversationId, 'failed-turn', () => true, now + 300_000);
    expect(await pendingBrowserInputs()).toHaveLength(1);
    const immediate = await claimBrowserInput(correction.id, 'page', binding.conversationId, true);
    expect(immediate?.text).toBe(correction.text);
    expect(immediate?.companionInputId).toBeUndefined();
    expect((await listInputs()).find(row => row.id === checkpoint.id)?.state).toBe('queued');
    await failBrowserInput(correction.id, 'page', 'After-turn pickup was withdrawn before Send.');
    expect(await deferSilenceInput(correction.id, binding.conversationId, 'failed-turn')).toBe(true);
    expect(await pendingBrowserInputs()).toEqual([]);
    now += 299_999;
    expect(await pendingBrowserInputs()).toEqual([]);
    now += 1;
    expect(await pendingBrowserInputs()).toHaveLength(1);
  });

  it('retains immediate user intent for native files converted from Auto without injecting or advancing a checkpoint', async () => {
    binding.model = 'gpt-6-pro'; binding.finishEnabled = false;
    binding.activeTurnId = 'failed-files';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'failed-files', time: now, seq: 12 };
    const file = await stageInputAttachment({ text: 'Native file correction' }, new Set());
    const checkpoint = await enqueueInput(input({ mode: 'after-turn', text: 'Automatic checkpoint' }));
    const correction = await enqueueInput(input({ text: 'Read this correction', attachments: [file] }));
    expect(correction).toMatchObject({ mode: 'after-turn', requestedMode: 'auto', transportIntent: 'browser' });
    expect(await offerToolInput(sessionId, binding.conversationId, 'running-call', now)).toEqual([]);
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'failed', reason: 'thinking_failed', turnId: 'failed-files', time: now, seq: 13 };
    await fileSilenceInput(sessionId, binding.conversationId, 'failed-files', () => true, now + 300_000);
    const claim = await claimBrowserInput(correction.id, 'page', binding.conversationId, true);
    expect(claim).toMatchObject({ text: 'Read this correction', attachments: [file] });
    expect(claim?.companionInputId).toBeUndefined();
    expect(await authorizeBrowserInput(correction.id, 'page', binding.conversationId)).toBe(true);
    expect((await listInputs()).find(row => row.id === checkpoint.id)?.state).toBe('queued');
  });

  it('retains native-busy waiting and its companion when a completed event arrives during the delay', async () => {
    const { correction, head } = await bundle();
    expect(await deferSilenceInput(correction.id, binding.conversationId, 'silent-turn')).toBe(true);
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'silent-turn', time: now, seq: 13 };
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await pendingQueuedPickups()).toEqual([expect.objectContaining({ listenUntil: now + 300_000 })]);
    now += 299_999;
    expect(await claimBrowserInput(correction.id, 'page', binding.conversationId, true)).toBeNull();
    now += 1;
    const claim = await claimBrowserInput(correction.id, 'page', binding.conversationId, true);
    expect(claim?.companionInputId).toBe(head.id);
    expect(claim?.text).toContain(head.text);
  });

  it('defers the first failed-view manual send before refresh without MCP proof or an automatic checkpoint', async () => {
    binding.model = 'gpt-6-pro'; binding.finishEnabled = false;
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'failed', reason: 'thinking_failed', turnId: 'failed-before-refresh', time: now, seq: 12 };
    vi.mocked(turnHasMcpCall).mockResolvedValue(false);
    try {
      const checkpoint = await enqueueInput(input({ mode: 'after-turn', text: 'Automatic checkpoint' }));
      const correction = await enqueueInput(input({ text: 'Immediate correction' }));
      expect(correction.transportIntent).toBe('browser');
      expect(correction.silenceBoundary).toBeUndefined();
      expect(await pendingBrowserInputs()).toEqual([expect.objectContaining({ id: correction.id, silenceTurnId: 'failed-before-refresh' })]);
      expect(await deferSilenceInput(correction.id, binding.conversationId, 'wrong-turn')).toBe(false);
      expect(await deferSilenceInput(correction.id, 'wrong-conversation', 'failed-before-refresh')).toBe(false);
      expect(await deferSilenceInput(correction.id, binding.conversationId, 'failed-before-refresh')).toBe(true);
      now += 60_001;
      resetInputForTests();
      expect((await listInputs()).find(row => row.id === correction.id)?.state).toBe('queued');
      expect(await pendingBrowserInputs()).toEqual([]);
      now += 239_999;
      const claim = await claimBrowserInput(correction.id, 'page', binding.conversationId, true);
      expect(claim?.text).toBe(correction.text);
      expect(claim?.companionInputId).toBeUndefined();
      expect((await listInputs()).find(row => row.id === checkpoint.id)?.state).toBe('queued');
    } finally { vi.mocked(turnHasMcpCall).mockResolvedValue(true); }
  });
});

describe('branch in new chat (#482)', () => {
  const source = '6ad337fe-47a4-83ed-a21f-c2e24d5829a4';
  const reply = '2b06482d-0dc6-4847-bf7a-2e1a0f671e89';
  const branch = (overrides: Record<string, unknown> = {}) => ({ sessionId, conversationId: source, messageId: reply, ...overrides });
  beforeEach(() => { binding.conversationId = source; });

  it('opens a new chat whose session remembers the exact reply it branched from', async () => {
    const entry = await enqueueInput(input({ sessionId: null, branch: branch() }));
    expect(entry).toMatchObject({ opening: true, sessionId: entry.id, conversationId: null, branch: branch() });
    // The reserved session exists before Send and names its source; nothing else carries over.
    const created = vi.mocked((await import('../src/main/session/store.js')).createSession).mock.calls.at(-1)![0] as { origin: unknown; reservedId: string };
    expect(created.reservedId).toBe(entry.id);
    expect(created.origin).toEqual({ kind: 'desktop', fromSessionId: sessionId, agentId: null, task: '', branchOf: { conversationId: source, messageId: reply } });
    // Replaying the same message id is idempotent; another branch point is a different message.
    expect(await enqueueInput(input({ id: entry.id, sessionId: null, branch: branch() }))).toMatchObject({ id: entry.id, branch: branch() });
    await expect(enqueueInput(input({ id: entry.id, sessionId: null, branch: branch({ messageId: randomUUID() }) }))).rejects.toThrow(/different input/);
  });

  it.each([
    ['into an existing chat', { sessionId }, {}, /only start at the reply/],
    ['from a chat that moved on to another ChatGPT conversation', { sessionId: null }, { conversationId: randomUUID() }, /changed/],
    ['from a reply without a native id', { sessionId: null }, { messageId: 'assistant:interim:1' }, /./],
    ['from a malformed chat id', { sessionId: null }, { conversationId: 'conversation-a' }, /./]
  ])('refuses a branch %s', async (_name, args, override, refusal) => {
    await expect(enqueueInput(input({ ...args, branch: branch(override) }))).rejects.toThrow(refusal);
    expect(await listInputs()).toEqual([]);
  });

  it.each([['worker'], ['helper']])('refuses to branch from a %s chat', async kind => {
    binding.origin = kind;
    await expect(enqueueInput(input({ sessionId: null, branch: branch() }))).rejects.toThrow(/branch/i);
  });

  it('waits until the source chat finishes its turn before branching it', async () => {
    // Its page would be opened a second time and then left, beside the turn still working there.
    binding.activeTurnId = 'running-turn';
    await expect(enqueueInput(input({ sessionId: null, branch: branch() }))).rejects.toThrow(/finishes/);
    binding.activeTurnId = null;
    expect(await enqueueInput(input({ sessionId: null, branch: branch() }))).toMatchObject({ opening: true });
  });

  it('refuses to branch from a blocked chat or a chat without a ChatGPT conversation', async () => {
    binding.blocked = true;
    await expect(enqueueInput(input({ sessionId: null, branch: branch() }))).rejects.toThrow(/Unblock/);
    binding.blocked = false; binding.conversationId = null as unknown as string;
    await expect(enqueueInput(input({ sessionId: null, branch: branch() }))).rejects.toThrow(/changed/);
  });

  it('hands the browser the branch point instead of a fresh home page', async () => {
    const entry = await enqueueInput(input({ sessionId: null, branch: branch() }));
    expect((await pendingBrowserInputs()).find(row => row.id === entry.id)).toEqual({ id: entry.id, conversationId: null,
      branch: { conversationId: source, messageId: reply } });
  });

  it('ends a branch the page could not make with a reason the person can act on', async () => {
    const entry = await enqueueInput(input({ sessionId: null, branch: branch() }));
    // Only the page showing that exact source chat may say so, and only before any claim.
    expect(await failBranchInput(entry.id, randomUUID(), 'branch_unavailable')).toBe(false);
    expect(await failBranchInput(randomUUID(), source, 'branch_unavailable')).toBe(false);
    expect(await failBranchInput(entry.id, source, 'branch_message_missing')).toBe(true);
    expect((await listInputs()).find(row => row.id === entry.id)).toMatchObject({ state: 'failed', error: BRANCH_ERRORS.branch_message_missing });
    expect(await failBranchInput(entry.id, source, 'branch_unavailable')).toBe(false);
    const plain = await enqueueInput(input({ sessionId: null }));
    expect(await failBranchInput(plain.id, source, 'branch_unavailable')).toBe(false);
  });

  it('retries a failed branch in its own reserved chat, at the same reply only', async () => {
    const first = await enqueueInput(input({ sessionId: null, branch: branch() }));
    await failBranchInput(first.id, source, 'branch_unavailable');
    // A plain message or another reply would quietly turn this branch into an unrelated new chat.
    await expect(enqueueInput(input({ sessionId: first.id }))).rejects.toThrow(/branch/i);
    await expect(enqueueInput(input({ sessionId: first.id, branch: branch({ messageId: randomUUID() }) }))).rejects.toThrow(/branch/i);
    const retry = await enqueueInput(input({ sessionId: first.id, branch: branch() }));
    expect(retry).toMatchObject({ opening: true, sessionId: first.id, branch: branch() });
    expect((await pendingBrowserInputs()).find(row => row.id === retry.id)?.branch).toEqual({ conversationId: source, messageId: reply });
  });

  it('keeps a branch to one plain first message', async () => {
    await expect(enqueueInput(input({ sessionId: null, branch: branch(), mode: 'finish' }))).rejects.toThrow(/./);
    await expect(enqueueInput(input({ sessionId: null, branch: branch(), stages: ['Then this.'] }))).rejects.toThrow(/./);
    await expect(enqueueInput(input({ sessionId: null, branch: branch(), delivery: 'tool' }))).rejects.toThrow(/./);
  });
});

describe('edit and resubmit (#365)', () => {
  const first = '6ad3a59b-0000-83eb-8bc4-8c84e68dd911';
  const later = '6ad3a59b-1111-83eb-8bc4-8c84e68dd911';
  const question = (seq: number, messageId: string, text: string, extra: object = {}) =>
    ({ kind: 'user_message', seq, time: seq, source: 'extension', messageId, message: { text, truncated: false, chars: text.length }, ...extra });
  beforeEach(() => {
    binding.conversationId = 'conversation-a';
    binding.questions = [question(1, first, '[[COS_CONTEXT:5]]\nrules\n[[/COS_CONTEXT]]\n\nFirst question'), question(5, later, 'Fix the logn bug')];
  });
  afterEach(() => { binding.questions = []; });

  it('admits an edit of a recorded question in the chat and hands the browser that question', async () => {
    const entry = await enqueueInput(input({ sessionId, text: 'Fix the login bug', edit: { messageId: later } }));
    expect(entry).toMatchObject({ sessionId, conversationId: 'conversation-a', edit: { messageId: later } });
    expect(entry.editFramed).toBeUndefined();
    expect((await pendingBrowserInputs()).find(row => row.id === entry.id)).toEqual({ id: entry.id, conversationId: 'conversation-a', edit: { messageId: later } });
  });

  it('marks an edit of the chat\'s first question, so the new version carries the chat\'s setup again', async () => {
    const entry = await enqueueInput(input({ sessionId, text: 'First question, edited', edit: { messageId: first } }));
    expect(entry.editFramed).toBe(true);
  });

  it.each([
    ['of a question this chat never recorded', { edit: { messageId: randomUUID() } }, /no longer/],
    ['without a native id', { edit: { messageId: 'user:local:1' } }, /./],
    ['in a new chat', { sessionId: null, edit: { messageId: later } }, /edit/i],
    ['with stages', { stages: ['one', 'two'], edit: { messageId: later } }, /one plain message/],
    ['as a tool response', { delivery: 'tool' as const, edit: { messageId: later } }, /./],
    ['after the turn instead of now', { mode: 'after-turn' as const, edit: { messageId: later } }, /one plain message/]
  ])('refuses an edit %s', async (_name, overrides, refusal) => {
    await expect(enqueueInput(input({ sessionId, ...overrides }))).rejects.toThrow(refusal);
    expect(await listInputs()).toEqual([]);
  });

  it('edits only the newest version of a question', async () => {
    binding.questions = [...binding.questions, question(9, randomUUID(), 'Fix the login bug', { replaces: later })];
    await expect(enqueueInput(input({ sessionId, edit: { messageId: later } }))).rejects.toThrow(/newest version/);
  });

  it('waits for a running turn, and refuses a blocked or a worker chat', async () => {
    binding.activeTurnId = 'running-turn';
    await expect(enqueueInput(input({ sessionId, edit: { messageId: later } }))).rejects.toThrow(/finishes/);
    binding.activeTurnId = null; binding.blocked = true;
    await expect(enqueueInput(input({ sessionId, edit: { messageId: later } }))).rejects.toThrow(/Unblock/);
    binding.blocked = false; binding.origin = 'worker';
    await expect(enqueueInput(input({ sessionId, edit: { messageId: later } }))).rejects.toThrow(/cannot be edited/);
  });

  it('records which question the delivered edit replaced as soon as the page acknowledges it', async () => {
    const entry = await enqueueInput(input({ sessionId, text: 'Fix the login bug', edit: { messageId: later } }));
    const claim = await claimBrowserInput(entry.id, 'page', 'conversation-a');
    const edited = randomUUID();
    expect(await acknowledgeBrowserInput(entry.id, claim!.owner!, 'conversation-a', edited)).toBe(true);
    expect(editReplacement(edited)).toBe(later);
  });
});

// #1922: which of the app's own messages a page may replace when it finds one left in the composer.
describe('own messages that never reached Send', () => {
  it('lists only claimed, never-authorized, attachment-free messages of that chat from the last day, newest first', async () => {
    const base = { sessionId, mode: 'auto' as const, dueAt: 0, model: null, reasoningEffort: null, owner: null, conversationId: 'conversation-a', offeredAt: now, requiresAuthorization: true };
    const row = (text: string, extra: Partial<InputEntry> = {}): InputEntry =>
      ({ ...base, id: randomUUID(), text, state: 'cancelled', createdAt: now - 1_000, ...extra } as InputEntry);
    const rows = [
      row('withdrawn continue'),
      row('failed with frozen text', { state: 'failed', deliveryText: 'frozen delivery text', createdAt: now - 500 }),
      row('authorized, then lost', { sendAuthorizedAt: now }),
      row('delivered', { state: 'sent', deliveredAt: now }),
      row('never claimed', { offeredAt: undefined }),
      row('other chat', { conversationId: 'conversation-b' }),
      row('with an image', { images: [{ name: 'a.webp', dataUrl: 'data:image/webp;base64,AAAA' }] }),
      row('yesterday', { createdAt: now - 25 * 60 * 60_000 }),
      // An older saved claim that never needed Send authorization may have been sent.
      row('old claim without authorization', { requiresAuthorization: undefined }),
      // A message and its companion went out as one text: neither alone is listed.
      row('combined root', { companionInputId: '00000000-0000-4000-8000-000000000001' }),
      row('its companion', { id: '00000000-0000-4000-8000-000000000001' })
    ];
    await writeDurableNow('session-input', rows);
    resetInputForTests();
    expect(await ownUnsentTexts('conversation-a', 'someone-else', now)).toEqual(['frozen delivery text', 'withdrawn continue']);
    // A message is never its own leftover.
    expect(await ownUnsentTexts('conversation-a', rows[0]!.id, now)).toEqual(['frozen delivery text']);
  });

  // #2391: a Send the page clicked and could not prove left the app's own text in the composer, and every
  // later message for that chat was refused as if it were the person's draft.
  it('also lists a message whose Send was clicked but whose receipt never came', async () => {
    const unconfirmed = 'Stopped waiting for delivery confirmation. The message may already have been sent; it will not be resent.';
    const base = { sessionId, mode: 'auto' as const, dueAt: 0, model: null, reasoningEffort: null, owner: null, conversationId: 'conversation-a', offeredAt: now, requiresAuthorization: true, sendAuthorizedAt: now - 10, state: 'cancelled' as const, createdAt: now - 1_000 };
    const row = (text: string, extra: Partial<InputEntry> = {}): InputEntry => ({ ...base, id: randomUUID(), text, ...extra } as InputEntry);
    await writeDurableNow('session-input', [
      row('clicked, receipt never came', { error: unconfirmed }),
      // Authorized, but nothing says the page lost its receipt: it may have been sent and answered.
      row('clicked, then lost without that report'),
      row('clicked, then confirmed late', { error: unconfirmed, deliveredAt: now }),
      row('clicked, with an image', { error: unconfirmed, images: [{ name: 'a.webp', dataUrl: 'data:image/webp;base64,AAAA' }] }),
      row('clicked, in another chat', { error: unconfirmed, conversationId: 'conversation-b' }),
      row('clicked, yesterday', { error: unconfirmed, createdAt: now - 25 * 60 * 60_000 }),
      row('clicked, but never authorized to need it', { error: unconfirmed, requiresAuthorization: undefined })
    ]);
    resetInputForTests();
    expect(await ownUnsentTexts('conversation-a', 'someone-else', now)).toEqual(['clicked, receipt never came']);
  });
});

// CodeRabbit on #2066: Stop for an answer that already ended withdraws the app's own unsent Continues,
// counted in the step that withdraws them; the person's own messages and authorized sends stay.
describe('withdrawing the app\'s own Continues after a Stop', () => {
  it('cancels a converted Continue and the named turn\'s fresh-turn Continue, and counts only those', async () => {
    const mine = await seedLegacyInput(input({ text: 'My own next step' }));
    const converted = await seedLegacyInput(input({ text: 'Continue until you are fully finished.' }));
    const rotation = await seedLegacyInput(input({ text: 'Continue the task from where you are.' }));
    const otherTurn = await seedLegacyInput(input({ text: 'Continue the task from where you are.' }));
    const authorized = await seedLegacyInput(input({ text: 'Continue until you are fully finished.' }));
    const rows = await listInputs();
    await writeDurableNow('session-input', rows.map(row =>
      row.id === converted.id ? { ...row, continuedFrom: 'recovery' as const }
      : row.id === rotation.id ? { ...row, purpose: 'rotation' as const, queuedTurn: { conversationId: binding.conversationId, turnId: 'ended-turn' } }
      : row.id === otherTurn.id ? { ...row, purpose: 'rotation' as const, queuedTurn: { conversationId: binding.conversationId, turnId: 'next-turn' } }
      : row.id === authorized.id ? { ...row, continuedFrom: 'recovery' as const, state: 'browser' as const, owner: 'page', sendAuthorizedAt: now }
      : row));
    resetInputForTests();
    expect(await withdrawOwnContinuesAfterStop(sessionId, 'ended-turn')).toBe(2);
    const after = new Map((await listInputs()).map(row => [row.id, row]));
    expect(after.get(converted.id)).toMatchObject({ state: 'cancelled', error: 'Automatic Continue cancelled: you pressed Stop.' });
    expect(after.get(rotation.id)?.state).toBe('cancelled');
    expect(after.get(otherTurn.id)?.state).toBe('queued');
    expect(after.get(mine.id)?.state).toBe('queued');
    expect(after.get(authorized.id)?.state).toBe('browser');
    expect(await withdrawOwnContinuesAfterStop(sessionId, 'ended-turn')).toBe(0);
  });
});

describe('why a queued message waits', () => {
  const running = () => {
    binding.model = 'gpt-5.6-sol';
    binding.finishEnabled = false;
    binding.activeTurnId = 'busy-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'busy-turn', time: now };
  };
  const finished = () => {
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'completed', turnId: 'busy-turn', time: now + 1 };
    now += 2;
  };

  it('names the closed reason of every gate that holds a queued message, and none once it is offered', async () => {
    running();
    const first = await enqueueInput(input({ mode: 'after-turn', text: 'First' }));
    const second = await enqueueInput(input({ mode: 'after-turn', text: 'Second' }));
    const later = await enqueueInput(input({ mode: 'after-turn', text: 'Later', dueAt: now + 3_600_000 }));
    expect((await queuedInputOfferWait(first.id))?.reason).toBe('turn-running');
    expect((await queuedInputOfferWait(later.id))?.reason).toBe('not-due');
    finished();
    expect(await queuedInputOfferWait(first.id)).toBeNull();
    expect(await queuedInputOfferWait(second.id)).toMatchObject({ reason: 'earlier-message', text: expect.stringContaining(first.id) });
    expect(await claimBrowserInput(first.id, 'page', binding.conversationId, true)).toBeTruthy();
    expect((await queuedInputOfferWait(second.id))?.reason).toBe('earlier-message');
    expect((await queuedInputOfferWait(first.id))?.reason).toBe('not-queued');
    // The text stays what it was, for the callers that only print it.
    expect(await queuedInputOfferBlocker(second.id)).toBe(`another message of this chat (${first.id}) is still being sent`);
  });

  it('names a blocked chat and a chat with no ChatGPT conversation', async () => {
    running();
    const row = await enqueueInput(input({ mode: 'after-turn' }));
    finished();
    binding.blocked = true;
    expect((await queuedInputOfferWait(row.id))?.reason).toBe('chat-blocked');
    binding.blocked = false;
    binding.conversationId = null as unknown as string;
    expect((await queuedInputOfferWait(row.id))?.reason).toBe('chat-unresolved');
  });

  it('puts a visible reason on a waiting row in the list, and says it once in the log with its code', async () => {
    running();
    const row = await enqueueInput(input({ mode: 'after-turn' }));
    const info = vi.spyOn(logger, 'logInfo');
    // Read-only until the pass that offers messages to pages has looked at it.
    expect((await listInputs()).find(item => item.id === row.id)?.waitReason).toBeUndefined();
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(changed).toHaveBeenCalled();
    expect((await listInputs()).find(item => item.id === row.id)?.waitReason).toBe('turn-running');
    await pendingBrowserInputs();
    await listInputs();
    const said = info.mock.calls.map(call => String(call[0])).filter(line => line.includes(`input ${row.id}`) && line.includes('waits'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('[turn-running]');
    finished();
    expect(await pendingBrowserInputs()).toEqual([{ id: row.id, conversationId: binding.conversationId }]);
    expect((await listInputs()).find(item => item.id === row.id)?.waitReason).toBeUndefined();
  });

  it('keeps reasons that already have their own line out of the list', async () => {
    running();
    const later = await enqueueInput(input({ mode: 'after-turn', dueAt: now + 3_600_000 }));
    await pendingBrowserInputs();
    expect((await listInputs()).find(item => item.id === later.id)?.waitReason).toBeUndefined();
  });

  const said = (info: { mock: { calls: unknown[][] } }, id: string) =>
    info.mock.calls.map(call => String(call[0])).filter(line => line.includes(`input ${id} waits`));

  it('says a turn wait again after a slot wait in between, and stays silent on repeated polls of one reason', async () => {
    running();
    const row = await enqueueInput(input({ mode: 'after-turn', scheduled: { scheduleId: randomUUID(), dueAt: now, late: false } } as Partial<InputArgs>));
    const info = vi.spyOn(logger, 'logInfo');
    await pendingBrowserInputs(); await pendingBrowserInputs();
    expect(said(info, row.id).filter(line => line.includes('[turn-running]'))).toHaveLength(1);
    finished();
    binding.chatsAtOnce = 1;
    slots.resetChatsAtOnceForTests(); slots.setWorkingChatsSource(() => new Set(['another-chat']));
    expect(await pendingBrowserInputs()).toEqual([]);
    expect((await queuedInputOfferWait(row.id))?.reason).toBe('slot');
    running();
    await pendingBrowserInputs(); await pendingBrowserInputs();
    expect(said(info, row.id).filter(line => line.includes('[turn-running]'))).toHaveLength(2);
    slots.resetChatsAtOnceForTests();
  });

  it('keeps one record per queued message instead of evicting live rows, so a pass says nothing twice', async () => {
    running();
    const rows: InputEntry[] = [];
    for (let i = 0; i < 201; i++) rows.push(await enqueueInput(input({ mode: 'after-turn', text: `Short ${i}` })));
    const info = vi.spyOn(logger, 'logInfo');
    await pendingBrowserInputs(); await pendingBrowserInputs(); await pendingBrowserInputs();
    expect(info.mock.calls.map(call => String(call[0])).filter(line => / waits: /.test(line)).length).toBe(201);
    // Rows that leave the queue leave their record too: the same id waiting again is said again.
    await cancelInput(rows[0]!.id);
    await pendingBrowserInputs();
    expect((await listInputs()).some(item => item.id === rows[0]!.id && item.state === 'queued')).toBe(false);
  });

  it('gives a person\'s message that listens after a busy rejection its own reason, not an automatic Continue', async () => {
    binding.model = 'gpt-6-pro'; binding.finishEnabled = false;
    binding.activeTurnId = 'failed-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'failed-turn', time: now, seq: 12 };
    const correction = await enqueueInput(input());
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'failed', reason: 'thinking_failed', turnId: 'failed-turn', time: now, seq: 13 };
    expect(await claimBrowserInput(correction.id, 'page', binding.conversationId, true)).toBeTruthy();
    await failBrowserInput(correction.id, 'page', 'After-turn pickup was withdrawn before Send.');
    expect(await deferSilenceInput(correction.id, binding.conversationId, 'failed-turn')).toBe(true);
    const info = vi.spyOn(logger, 'logInfo');
    expect(await pendingBrowserInputs()).toEqual([]);
    expect(await queuedInputOfferWait(correction.id)).toMatchObject({ reason: 'busy-retry' });
    expect((await listInputs()).find(item => item.id === correction.id)?.waitReason).toBe('busy-retry');
    expect(said(info, correction.id)).toEqual([expect.stringContaining('[busy-retry]')]);
  });

  it('words a tool-intent message waiting for a running turn as a tool result wait', async () => {
    binding.activeTurnId = 'busy-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'busy-turn', time: now };
    const row = await enqueueInput(input());
    expect(await queuedInputOfferWait(row.id)).toMatchObject({ reason: 'tool-result', text: "its chat's turn is still running" });
    expect(row.transportIntent).toBe('tool');
  });

  it('leaves a row with an error out of the list reasons and the log', async () => {
    running();
    const row = await enqueueInput(input({ mode: 'after-turn' }));
    await noteInputStartupError(row.id, 'Message queued. Browser startup failed: no browser');
    const info = vi.spyOn(logger, 'logInfo');
    await pendingBrowserInputs();
    const listed = (await listInputs()).find(item => item.id === row.id);
    expect(listed?.error).toContain('Browser startup failed');
    expect(listed?.waitReason).toBeUndefined();
    expect(said(info, row.id)).toEqual([]);
  });

  it('names the stopped wait, once, for a direct-turn message whose turn ended while a tool still runs', async () => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    const row = await enqueueInput(input());
    expect(row.directTurn).toMatchObject({ id: 'plain-turn' });
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'stopped', turnId: 'plain-turn', time: 1001 };
    const info = vi.spyOn(logger, 'logInfo');
    await trackInFlight({ startedAt: now + 2, transportKey: null, agent: null, outcome: null, evidence: emptyEvidence(),
      caller: { requestId: 'still-running', conversationId: binding.conversationId, transportKey: null } }, async () => {
      await pendingBrowserInputs(); await pendingBrowserInputs();
      expect(await queuedInputOfferWait(row.id)).toMatchObject({ reason: 'turn-running', text: expect.stringContaining('a tool call still runs') });
    });
    expect(said(info, row.id)).toHaveLength(1);
    expect(said(info, row.id)[0]).toContain('[turn-running]');
  });

  it('tells a stopped wait for a manual message with a startup error at most once', async () => {
    binding.model = 'gpt-5.6-sol'; binding.activeTurnId = 'plain-turn';
    binding.end = { kind: 'turn_start', outcome: '', turnId: 'plain-turn', time: 900 };
    const row = await enqueueInput(input());
    await noteInputStartupError(row.id, 'Message queued. Browser startup failed: no browser');
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'stopped', turnId: 'plain-turn', time: 1001 };
    const info = vi.spyOn(logger, 'logInfo');
    const running = { startedAt: now + 2, transportKey: null, agent: null, outcome: null, evidence: emptyEvidence(),
      caller: { requestId: 'still-running', conversationId: binding.conversationId, transportKey: null } };
    await trackInFlight(running, async () => { await pendingBrowserInputs(); await pendingBrowserInputs(); await pendingBrowserInputs(); });
    expect(said(info, row.id).length).toBeLessThanOrEqual(1);
  });

  it('keeps tab-closed for messages the dismissal guard rejects, not for one made after the tab closed', async () => {
    binding.model = 'gpt-5.6-sol'; binding.dismissedAt = now - 10;
    binding.activeTurnId = null;
    binding.end = { kind: 'turn_end', outcome: 'stopped', turnId: 'plain-turn', time: now - 5 };
    now += 100_000;
    const fresh = await enqueueInput(input());
    const info = vi.spyOn(logger, 'logInfo');
    await trackInFlight({ startedAt: now + 2, transportKey: null, agent: null, outcome: null, evidence: emptyEvidence(),
      caller: { requestId: 'still-running', conversationId: binding.conversationId, transportKey: null } }, async () => {
      await pendingBrowserInputs(); await pendingBrowserInputs();
      expect((await queuedInputOfferWait(fresh.id))?.reason).toBe('turn-running');
    });
    expect(said(info, fresh.id).filter(line => line.includes('[tab-closed]'))).toEqual([]);
    expect(said(info, fresh.id)).toHaveLength(1);
    await cancelInput(fresh.id);
    // A scheduled run made before the tab closed is really rejected by the guard.
    binding.dismissedAt = now + 1;
    const scheduled = await enqueueInput(input({ mode: 'after-turn', scheduled: { scheduleId: randomUUID(), dueAt: now, late: false } } as Partial<InputArgs>));
    binding.dismissedAt = now + 10;
    expect((await queuedInputOfferWait(scheduled.id))?.reason).toBe('tab-closed');
  });

  it('only looks at the archive gate when it shows a reason, never asking for a restore', async () => {
    binding.wakeHeld = true;
    const row = await enqueueInput(input());
    await pendingBrowserInputs();
    vi.mocked(archive.readyForWake).mockClear();
    expect((await listInputs()).find(item => item.id === row.id)?.waitReason).toBe('chat-restoring');
    expect(archive.readyForWake).not.toHaveBeenCalled();
    expect(archive.wakeIsHeld).toHaveBeenCalled();
    binding.wakeHeld = false;
    await pendingBrowserInputs();
    expect((await listInputs()).find(item => item.id === row.id)?.waitReason).toBeUndefined();
  });

  it('never saves a reason, and a restart says the wait once more', async () => {
    running();
    const row = await enqueueInput(input({ mode: 'after-turn' }));
    const info = vi.spyOn(logger, 'logInfo');
    await pendingBrowserInputs();
    expect(said(info, row.id)).toHaveLength(1);
    await flushDurable();
    expect(JSON.stringify(await readDurable('session-input'))).not.toContain('waitReason');
    resetInputForTests();
    configureInputDelivery({ applyAutomation: automate, changed, recoveryAllowed: () => binding.recoveryAllowed });
    await pendingBrowserInputs();
    expect(said(info, row.id)).toHaveLength(2);
    expect((await listInputs()).find(item => item.id === row.id)?.waitReason).toBe('turn-running');
  });
});

it('enriches only the original terminal browser receipt after a legacy ACK without replaying delivery', async () => {
  const proof={row:'cos-row-01234567',model:'gpt-6-pro',effort:'low'};
  const row=await enqueueInput(input({model:proof.row,reasoningEffort:'low'}));
  await claimBrowserInput(row.id,'page',binding.conversationId);
  expect(await acknowledgeBrowserInput(row.id,'page',binding.conversationId,'native-a')).toBe(true);
  const witness=vi.fn();
  const replay=(id:string, p=proof)=>acknowledgeBrowserInput(row.id,'page',binding.conversationId,id,p,witness);
  await replay('native-b'); expect(witness).not.toHaveBeenCalled();
  await replay('native-a'); await replay('native-a');
  await replay('native-a',{...proof, model:'wrong'});
  expect(witness).toHaveBeenCalledTimes(2);
  expect((await listInputs()).find(r=>r.id===row.id)).toMatchObject({state:'sent',messageId:'native-a',pickerProof:proof});
});
it.each([['modern',0],['modern',1],['modern',2],['legacy',0],['legacy',1],['legacy',2]] as const)('uses an exact row hint for pre-send reminders only when exactly one lane matches (%s %i)', async (layout,count) => {
  const id='cos-row-01234567', effort='low' as const;
  const lane={effort, name:'Astra', providerModel:'gpt-6-pro', order:0};
  vi.spyOn(chatModels,'getChatModels').mockReturnValue({state:'ready',requestedAt:1,observedAt:2,models:[
    layout === 'modern' ? {id,label:'Astra',efforts:[effort],pickerLanes:Array.from({length:count},()=>({...lane}))}
      : {id:'family',label:'Family',efforts:[effort],legacyPickerRows:Array.from({length:count},()=>({row:id,label:'Astra',providerModel:lane.providerModel,effort}))}
  ]});
  const row=await enqueueInput(input({model:id,reasoningEffort:effort}));
  const claimed=await claimBrowserInput(row.id,'page',binding.conversationId);
  expect(claimed).not.toBeNull();
  expect(claimed!.deliveryText?.includes('session_finish')).toBe(count===1);
  expect(claimed!.pickerProof).toBeUndefined();
});
