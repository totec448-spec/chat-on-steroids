import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { faultGate, makeTempDir, removeTempDir } from './helpers.js';
import type { GoalObjectivesSnapshot, GoalSwitchesSnapshot } from '../src/main/goal.js';

vi.mock('electron', () => ({
  app: { getPath: () => '', getVersion: () => '0.0.0' },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString(), shouldReEncrypt: false })
  }
}));

const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initDurableStore, resetDurableForTests, flushDurable, readDurable, writeDurableNow } = await import('../src/main/durable.js');
const { initSessionStore, resetSessionStoreForTests } = await import('../src/main/session/store.js');
const goal = await import('../src/main/goal.js');
const SOURCE = 'control-source';
const TARGET = 'control-target';
let directory: string;
let releaseWrites: Array<() => void>;
let operations: Promise<unknown>[];

beforeEach(async () => {
  directory = await makeTempDir('cos-goal-control-');
  releaseWrites = []; operations = [];
  initConfigPath(directory); initDurableStore(directory); initSessionStore(directory);
  goal.resetGoalStateForTests();
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false, backend: 'templates' } });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected provider call'); }));
});
afterEach(async () => {
  for (const release of releaseWrites) release();
  await Promise.all(operations);
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  await flushDurable();
  goal.resetGoalStateForTests(); resetSessionStoreForTests(); resetDurableForTests();
  await removeTempDir(directory);
});

/** Pause the real durable writer immediately before its rename, without replacing its queue. */
function delayedWrite(name: string, reject = false) {
  const gate = faultGate(), rename = fs.rename.bind(fs);
  let first = true;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (first && path.basename(String(to)) === `${name}.json`) {
      first = false;
      await gate.hold();
      if (reject) throw new Error(`Rejected ${name} rename`);
    }
    return rename(from, to);
  });
  releaseWrites.push(gate.release);
  return gate;
}
function observe<T>(operation: Promise<T>) {
  const result = operation.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
  operations.push(result);
  return result;
}
async function storedControls() {
  await flushDurable();
  const switches = await readDurable<GoalSwitchesSnapshot>(goal.GOAL_SWITCHES_STATE);
  const objectives = await readDurable<GoalObjectivesSnapshot>(goal.GOAL_OBJECTIVES_STATE);
  return { switches: switches?.switches ?? [], objectives: objectives?.objectives ?? [] };
}

it('withholds switch send authority and published snapshots until the actual rename succeeds', async () => {
  const gate = delayedWrite(goal.GOAL_SWITCHES_STATE);
  const save = observe(goal.setGoalSwitchNow(SOURCE, 'loop', true, true));
  await gate.entered;
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  expect(goal.automaticFinishEnabled(SOURCE)).toBe(false);
  expect(goal.snapshotGoalSwitches().switches).toEqual([]);
  expect(await readDurable(goal.GOAL_SWITCHES_STATE)).toBeNull();
  gate.release();
  expect((await save).value).toEqual({ enabled: true, mode: 'loop' });
  expect(goal.goalSwitchFor(SOURCE)).toMatchObject({ own: true, enabled: true, mode: 'loop', afterTurn: true });
  expect((await storedControls()).switches).toContainEqual(expect.objectContaining({ conversationId: SOURCE, enabled: true }));
});

it('withholds objective-based activation until its actual rename succeeds', async () => {
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE);
  const save = observe(goal.setGoalObjectiveNow(SOURCE, 'Finish the accepted task'));
  await gate.entered;
  expect(goal.goalObjectiveFor(SOURCE)).toBe('');
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  expect(goal.snapshotGoalObjectives().objectives).toEqual([]);
  gate.release();
  expect((await save).value).toBe('Finish the accepted task');
  expect(goal.goalArmedFor(SOURCE)).toBe(true);
  expect((await storedControls()).objectives).toEqual([{ conversationId: SOURCE, objective: 'Finish the accepted task' }]);
});

it.each([false, true])('never restores a cleared switch after a delayed save (rename rejected=%s)', async reject => {
  await goal.setGoalSwitchNow(SOURCE, 'goal', true);
  const gate = delayedWrite(goal.GOAL_SWITCHES_STATE, reject);
  const save = observe(goal.setGoalSwitchNow(SOURCE, 'loop', true));
  await gate.entered;
  goal.clearGoalSwitch(SOURCE);
  gate.release();
  expect((await save).error).toBeInstanceOf(Error);
  expect(goal.goalSwitchFor(SOURCE)).toMatchObject({ own: false, enabled: false });
  const stored = await storedControls();
  expect(stored.switches).toEqual([]);
  goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: stored.switches });
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
});

it.each([false, true])('moves only the accepted switch and never resurrects its source (rename rejected=%s)', async reject => {
  await goal.setGoalSwitchNow(SOURCE, 'goal', true, false);
  const gate = delayedWrite(goal.GOAL_SWITCHES_STATE, reject);
  const save = observe(goal.setGoalSwitchNow(SOURCE, 'loop', true, true));
  await gate.entered;
  expect(goal.moveGoalSwitch(SOURCE, TARGET)).toBe(true);
  expect(goal.goalSwitchFor(TARGET)).toMatchObject({ enabled: true, mode: 'goal', afterTurn: false });
  expect(goal.goalSwitchFor(SOURCE).own).toBe(false);
  gate.release();
  expect((await save).error).toBeInstanceOf(Error);
  const stored = await storedControls();
  expect(stored.switches).toEqual([expect.objectContaining({ conversationId: TARGET, enabled: true, mode: 'goal', afterTurn: false })]);
  goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: stored.switches });
  expect(goal.goalSwitchFor(SOURCE).own).toBe(false);
  expect(goal.goalSwitchFor(TARGET).mode).toBe('goal');
});

it('retires even a not-yet-started source save when synchronous resume movement has no accepted row', async () => {
  const gate = delayedWrite(goal.GOAL_SWITCHES_STATE);
  const blocker = observe(goal.setGoalSwitchNow('unrelated-control', 'goal', true));
  await gate.entered;
  const source = observe(goal.setGoalSwitchNow(SOURCE, 'loop', true));
  expect(goal.moveGoalSwitch(SOURCE, TARGET)).toBe(false);
  gate.release();
  expect((await blocker).error).toBeUndefined();
  expect((await source).error).toBeInstanceOf(Error);
  expect(goal.goalSwitchFor(SOURCE).own).toBe(false);
  expect((await storedControls()).switches).toEqual([expect.objectContaining({ conversationId: 'unrelated-control' })]);
});

it('master clear retires queued enables even when their overrides have never been published', async () => {
  const gate = delayedWrite(goal.GOAL_SWITCHES_STATE);
  const first = observe(goal.setGoalSwitchNow(SOURCE, 'goal', true));
  await gate.entered;
  const second = observe(goal.setGoalSwitchNow(TARGET, 'loop', true));
  goal.clearAllGoalSwitches();
  gate.release();
  expect((await first).error).toBeInstanceOf(Error);
  expect((await second).error).toBeInstanceOf(Error);
  expect((await storedControls()).switches).toEqual([]);
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  expect(goal.goalArmedFor(TARGET)).toBe(false);
});

it('preserves a newer explicit Off after an earlier write rejects', async () => {
  await goal.setGoalSwitchNow(SOURCE, 'loop', true, true);
  const gate = delayedWrite(goal.GOAL_SWITCHES_STATE, true);
  const older = observe(goal.setGoalSwitchNow(SOURCE, 'loop', true, false));
  await gate.entered;
  const off = observe(goal.setGoalSwitchNow(SOURCE, 'loop', false));
  gate.release();
  expect((await older).error).toBeInstanceOf(Error);
  expect((await off).value).toEqual({ enabled: false, mode: 'loop' });
  expect(goal.goalSwitchFor(SOURCE)).toMatchObject({ own: true, enabled: false, mode: 'loop', afterTurn: true });
  expect((await storedControls()).switches).toContainEqual(expect.objectContaining({ conversationId: SOURCE, enabled: false, afterTurn: true }));
});

it('an Off captured from the published mode cannot be defeated by an unaccepted mode switch', async () => {
  await goal.setGoalSwitchNow(SOURCE, 'goal', false);
  const gate = delayedWrite(goal.GOAL_SWITCHES_STATE);
  const enable = observe(goal.setGoalSwitchNow(SOURCE, 'loop', true));
  await gate.entered;
  expect(goal.goalSwitchFor(SOURCE)).toMatchObject({ enabled: false, mode: 'goal' });
  const off = observe(goal.setGoalSwitchNow(SOURCE, 'goal', false));
  gate.release();
  expect((await enable).error).toBeInstanceOf(Error);
  expect((await off).value).toEqual({ enabled: false, mode: 'goal' });
  expect((await storedControls()).switches).toEqual([expect.objectContaining({ conversationId: SOURCE, enabled: false, mode: 'goal' })]);
  await goal.setGoalSwitchNow(SOURCE, 'loop', true);
  // An already accepted different mode retains the existing two-switch semantics.
  await goal.setGoalSwitchNow(SOURCE, 'goal', false);
  expect(goal.goalSwitchFor(SOURCE)).toMatchObject({ enabled: true, mode: 'loop' });
});

it('bounds rebasing and repair under unrelated concurrent changes without accepting the proposal', async () => {
  const rename = fs.rename.bind(fs); let count = 0;
  const watched = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (path.basename(String(to)) === `${goal.GOAL_OBJECTIVES_STATE}.json`) {
      count++;
      goal.setGoalObjective(TARGET, `Concurrent accepted edit ${count}`);
    }
    return rename(from, to);
  });
  const save = observe(goal.setGoalObjectiveNow(SOURCE, 'Unaccepted proposal'));
  expect((await save).error).toMatchObject({ message: expect.stringContaining('kept changing') });
  expect(count).toBeLessThanOrEqual(12);
  expect(goal.goalObjectiveFor(SOURCE)).toBe('');
  watched.mockRestore();
  expect((await storedControls()).objectives).toEqual([{ conversationId: TARGET, objective: `Concurrent accepted edit ${count}` }]);
});

it.each([false, true])('retargets an in-flight objective save on move when its write succeeds (rename rejected=%s)', async reject => {
  await goal.setGoalObjectiveNow(SOURCE, 'Accepted original objective');
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE, reject);
  const save = observe(goal.setGoalObjectiveNow(SOURCE, 'Replacement objective'));
  await gate.entered;
  expect(goal.moveGoalObjective(SOURCE, TARGET)).toBe(true);
  expect(goal.goalObjectiveFor(TARGET)).toBe('Accepted original objective');
  gate.release();
  const result = await save;
  if (reject) expect(result.error).toBeInstanceOf(Error);
  else expect(result.value).toBe('Replacement objective');
  expect(goal.goalObjectiveFor(SOURCE)).toBe('');
  const stored = await storedControls();
  expect(stored.objectives).toEqual([{
    conversationId: TARGET,
    objective: reject ? 'Accepted original objective' : 'Replacement objective'
  }]);
  goal.restoreGoalObjectives({ version: 1, savedAt: 1, objectives: stored.objectives });
  expect(goal.goalObjectiveFor(SOURCE)).toBe('');
  expect(goal.goalObjectiveFor(TARGET)).toBe(reject ? 'Accepted original objective' : 'Replacement objective');
});

it('moves a pending objective save even when the source has no accepted row yet', async () => {
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE);
  const save = observe(goal.setGoalObjectiveNow(SOURCE, 'First accepted objective'));
  await gate.entered;
  expect(goal.goalObjectiveFor(SOURCE)).toBe('');
  expect(goal.moveGoalObjective(SOURCE, TARGET)).toBe(true);
  expect(goal.goalObjectiveFor(TARGET)).toBe('');
  gate.release();
  expect((await save).value).toBe('First accepted objective');
  expect(goal.goalObjectiveFor(SOURCE)).toBe('');
  expect(goal.goalObjectiveFor(TARGET)).toBe('First accepted objective');
  expect((await storedControls()).objectives).toEqual([
    { conversationId: TARGET, objective: 'First accepted objective' }
  ]);
});

it('retargets a queued objective save before its first durable write starts', async () => {
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE);
  const blocker = observe(goal.setGoalObjectiveNow('unrelated-control', 'Unrelated objective'));
  await gate.entered;
  const source = observe(goal.setGoalObjectiveNow(SOURCE, 'Queued source objective'));
  expect(goal.moveGoalObjective(SOURCE, TARGET)).toBe(true);
  gate.release();
  expect((await blocker).value).toBe('Unrelated objective');
  expect((await source).value).toBe('Queued source objective');
  expect(goal.goalObjectiveFor(SOURCE)).toBe('');
  expect(goal.goalObjectiveFor(TARGET)).toBe('Queued source objective');
  expect((await storedControls()).objectives).toEqual(expect.arrayContaining([
    { conversationId: 'unrelated-control', objective: 'Unrelated objective' },
    { conversationId: TARGET, objective: 'Queued source objective' }
  ]));
});

it.each(['set', 'clear'] as const)('a newer synchronous %s supersedes an in-flight objective save', async mutation => {
  await goal.setGoalObjectiveNow(SOURCE, 'Accepted baseline');
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE);
  const save = observe(goal.setGoalObjectiveNow(SOURCE, 'Obsolete replacement'));
  await gate.entered;
  if (mutation === 'set') goal.setGoalObjective(SOURCE, 'Newer synchronous objective');
  else goal.clearGoalObjective(SOURCE);
  gate.release();
  expect((await save).error).toBeInstanceOf(Error);
  expect(goal.goalObjectiveFor(SOURCE)).toBe(mutation === 'set' ? 'Newer synchronous objective' : '');
  const stored = await storedControls();
  expect(stored.objectives).toEqual(mutation === 'set'
    ? [{ conversationId: SOURCE, objective: 'Newer synchronous objective' }]
    : []);
});

it.each(['set', 'clear', 'move'] as const)('rebases a durable objective save around another chat\'s synchronous %s', async mutation => {
  const neighbor = 'neighbor-control';
  const moved = 'neighbor-control-moved';
  await goal.setGoalObjectiveNow(neighbor, 'Neighbor before');
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE);
  const save = observe(goal.setGoalObjectiveNow(SOURCE, 'Source accepted objective'));
  await gate.entered;
  if (mutation === 'set') goal.setGoalObjective(neighbor, 'Neighbor after');
  if (mutation === 'clear') goal.clearGoalObjective(neighbor);
  if (mutation === 'move') expect(goal.moveGoalObjective(neighbor, moved)).toBe(true);
  gate.release();
  expect((await save).value).toBe('Source accepted objective');
  const rows = (await storedControls()).objectives;
  expect(rows).toContainEqual({ conversationId: SOURCE, objective: 'Source accepted objective' });
  if (mutation === 'set') expect(rows).toContainEqual({ conversationId: neighbor, objective: 'Neighbor after' });
  if (mutation === 'clear') expect(rows.some(row => row.conversationId === neighbor)).toBe(false);
  if (mutation === 'move') {
    expect(rows.some(row => row.conversationId === neighbor)).toBe(false);
    expect(rows).toContainEqual({ conversationId: moved, objective: 'Neighbor before' });
  }
});

it('restore fences an in-flight objective completion and repairs disk to the restored projection', async () => {
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE);
  const save = observe(goal.setGoalObjectiveNow(SOURCE, 'Stale pending objective'));
  await gate.entered;
  goal.restoreGoalObjectives({
    version: 1,
    savedAt: 1,
    objectives: [{ conversationId: TARGET, objective: 'Restored objective' }]
  });
  gate.release();
  expect((await save).error).toBeInstanceOf(Error);
  expect(goal.goalObjectiveFor(SOURCE)).toBe('');
  expect(goal.goalObjectiveFor(TARGET)).toBe('Restored objective');
  expect((await storedControls()).objectives).toEqual([
    { conversationId: TARGET, objective: 'Restored objective' }
  ]);
});

it('reset fences an in-flight objective completion from repopulating fresh state', async () => {
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE);
  const save = observe(goal.setGoalObjectiveNow(SOURCE, 'Stale pending objective'));
  await gate.entered;
  goal.resetGoalStateForTests();
  gate.release();
  expect((await save).error).toBeInstanceOf(Error);
  expect(goal.goalObjectiveFor(SOURCE)).toBe('');
  expect((await storedControls()).objectives).toEqual([]);
});

it.each([false, true])('never restores a cleared objective after its delayed save (rename rejected=%s)', async reject => {
  await goal.setGoalObjectiveNow(SOURCE, 'Accepted objective');
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE, reject);
  const save = observe(goal.setGoalObjectiveNow(SOURCE, 'Unaccepted objective'));
  await gate.entered;
  goal.clearGoalObjective(SOURCE);
  gate.release();
  expect((await save).error).toBeInstanceOf(Error);
  expect(goal.goalObjectiveFor(SOURCE)).toBe('');
  expect((await storedControls()).objectives).toEqual([]);
});

it('does not mistake an objective clear-and-restore for unchanged ownership', async () => {
  await goal.setGoalObjectiveNow(SOURCE, 'Original objective');
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE);
  const save = observe(goal.setGoalObjectiveNow(SOURCE, 'Obsolete replacement'));
  await gate.entered;
  goal.clearGoalObjective(SOURCE);
  goal.setGoalObjective(SOURCE, 'Original objective');
  gate.release();
  expect((await save).error).toBeInstanceOf(Error);
  expect(goal.goalObjectiveFor(SOURCE)).toBe('Original objective');
  expect((await storedControls()).objectives).toEqual([{ conversationId: SOURCE, objective: 'Original objective' }]);
});

it('serializes a newer objective save without exposing either unfinished write', async () => {
  await goal.setGoalObjectiveNow(SOURCE, 'Accepted baseline');
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE, true);
  const older = observe(goal.setGoalObjectiveNow(SOURCE, 'Rejected first save'));
  await gate.entered;
  const newer = observe(goal.setGoalObjectiveNow(SOURCE, 'Accepted newer save'));
  expect(goal.goalObjectiveFor(SOURCE)).toBe('Accepted baseline');
  gate.release();
  expect((await older).error).toBeInstanceOf(Error);
  expect((await newer).value).toBe('Accepted newer save');
  expect(goal.goalObjectiveFor(SOURCE)).toBe('Accepted newer save');
  expect((await storedControls()).objectives).toEqual([{ conversationId: SOURCE, objective: 'Accepted newer save' }]);
});

it('rebases a valid switch save around an unrelated synchronous clear without losing either change', async () => {
  await goal.setGoalSwitchNow(TARGET, 'goal', true);
  const gate = delayedWrite(goal.GOAL_SWITCHES_STATE);
  const save = observe(goal.setGoalSwitchNow(SOURCE, 'loop', true, true));
  await gate.entered;
  goal.clearGoalSwitch(TARGET);
  gate.release();
  expect((await save).value).toEqual({ enabled: true, mode: 'loop' });
  expect((await storedControls()).switches).toEqual([expect.objectContaining({ conversationId: SOURCE, enabled: true, mode: 'loop', afterTurn: true })]);
  expect(goal.goalSwitchFor(TARGET).own).toBe(false);
});

it('does not evict an accepted Off during an uncommitted helper registration at capacity', async () => {
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true } });
  goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: Array.from({ length: 400 }, (_, index) => ({
    conversationId: `accepted-off-${index}`, enabled: false, mode: 'goal', at: index + 1
  })) });
  await writeDurableNow(goal.GOAL_SWITCHES_STATE, goal.snapshotGoalSwitches());
  const gate = delayedWrite(goal.GOAL_SWITCHES_STATE, true);
  const registration = observe(goal.registerGoalDecisionChat('unaccepted-helper'));
  await gate.entered;
  expect(goal.goalSwitchFor('accepted-off-0')).toMatchObject({ own: true, enabled: false });
  expect(goal.goalArmedFor('accepted-off-0')).toBe(false);
  expect(goal.isGoalDecisionChat('unaccepted-helper')).toBe(false);
  gate.release();
  expect((await registration).error).toBeInstanceOf(Error);
  expect((await storedControls()).switches).toHaveLength(400);
  expect(goal.goalSwitchFor('accepted-off-0').enabled).toBe(false);
});

it('rechecks movement during the corrective write before returning the original failure', async () => {
  await goal.setGoalSwitchNow(SOURCE, 'goal', true, true);
  const failed = faultGate(), repair = faultGate(), rename = fs.rename.bind(fs);
  releaseWrites.push(failed.release, repair.release);
  let writes = 0;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (path.basename(String(to)) === `${goal.GOAL_SWITCHES_STATE}.json`) {
      writes++;
      if (writes === 1) { await failed.hold(); throw new Error('Original switch save failed'); }
      if (writes === 2) await repair.hold();
    }
    return rename(from, to);
  });
  const save = observe(goal.setGoalSwitchNow(SOURCE, 'loop', true, false));
  await failed.entered;
  failed.release();
  await repair.entered;
  expect(goal.moveGoalSwitch(SOURCE, TARGET)).toBe(true);
  repair.release();
  expect((await save).error).toMatchObject({ message: 'Original switch save failed' });
  // Do not flush: returning the error already joins the successful corrective write.
  const stored = await readDurable<GoalSwitchesSnapshot>(goal.GOAL_SWITCHES_STATE);
  expect(stored?.switches).toEqual([expect.objectContaining({ conversationId: TARGET, enabled: true, mode: 'goal', afterTurn: true })]);
  expect(goal.goalSwitchFor(SOURCE).own).toBe(false);
  expect(writes).toBe(3);
});

it('leaves only accepted objective state retryable when the corrective write also fails', async () => {
  await goal.setGoalObjectiveNow(SOURCE, 'Accepted objective');
  const rename = fs.rename.bind(fs);
  const proposed: string[] = [];
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (path.basename(String(to)) === `${goal.GOAL_OBJECTIVES_STATE}.json`) {
      const snapshot = JSON.parse(await fs.readFile(from, 'utf8')) as GoalObjectivesSnapshot;
      proposed.push(snapshot.objectives[0]!.objective);
      if (proposed.length <= 2) throw new Error('Disk temporarily unavailable');
    }
    return rename(from, to);
  });
  const save = observe(goal.setGoalObjectiveNow(SOURCE, 'Rejected replacement'));
  expect((await save).error).toMatchObject({ message: 'Disk temporarily unavailable' });
  expect(goal.goalObjectiveFor(SOURCE)).toBe('Accepted objective');
  expect((await storedControls()).objectives).toEqual([{ conversationId: SOURCE, objective: 'Accepted objective' }]);
  expect(proposed).toEqual(['Rejected replacement', 'Accepted objective', 'Accepted objective']);
});

it('keeps "the goal is met" when the switch or objective change it would replace is not saved (CodeRabbit)', async () => {
  const kept = { version: 1 as const, savedAt: 1, outcomes: [{ conversationId: SOURCE, turnId: 'g-1', model: 'm', backend: 'templates' as const, at: 1 }] };
  goal.restoreGoalOutcomes(kept);
  const switchGate = delayedWrite(goal.GOAL_SWITCHES_STATE, true);
  const toggled = observe(goal.setGoalSwitchNow(SOURCE, 'goal', true));
  await switchGate.entered;
  switchGate.release();
  expect((await toggled).error).toBeInstanceOf(Error);
  expect(goal.goalOutcomeFor(SOURCE)).toMatchObject({ stage: 'no-reply', turnId: 'g-1' });
  vi.restoreAllMocks();
  const objectiveGate = delayedWrite(goal.GOAL_OBJECTIVES_STATE, true);
  const retitled = observe(goal.setGoalObjectiveNow(SOURCE, 'A different objective'));
  await objectiveGate.entered;
  objectiveGate.release();
  expect((await retitled).error).toBeInstanceOf(Error);
  expect(goal.goalOutcomeFor(SOURCE)).toMatchObject({ stage: 'no-reply', turnId: 'g-1' });
  // Saved, it is replaced.
  vi.restoreAllMocks();
  await goal.setGoalObjectiveNow(SOURCE, 'A different objective');
  expect(goal.goalOutcomeFor(SOURCE)).toBeNull();
});

// #1882: a Goal armed only by its objective has the same switch values before and after it is
// turned off, and that change is logged all the same.
it('logs turning off a Goal that only its objective armed', async () => {
  await goal.setGoalObjectiveNow(SOURCE, 'Finish the report');
  expect(goal.goalSwitchFor(SOURCE)).toMatchObject({ enabled: false, own: false });
  expect(goal.goalArmedFor(SOURCE)).toBe(true);
  const logger = await import('../src/main/logger.js');
  const info = vi.spyOn(logger, 'logInfo');
  await goal.setGoalSwitchNow(SOURCE, 'goal', false, undefined, 'a Stop sent by the app');
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  expect(info.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith(`goal: ${SOURCE} `)))
    .toEqual([`goal: ${SOURCE} switched to Normal by a Stop sent by the app`]);
});

it('keeps a named save Off across restart and requires a new explicit token', async () => {
  await goal.setGoalSwitchNow(SOURCE, 'goal', true);
  await goal.setGoalObjectiveNow(SOURCE, 'old objective');
  const token = await goal.beginNamedGoalSave(SOURCE, 'loop');
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  await goal.setGoalObjectiveNow(SOURCE, 'new objective', token);
  const disk = await readDurable<GoalSwitchesSnapshot>(goal.GOAL_SWITCHES_STATE);
  goal.restoreGoalSwitches(disk);
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  await expect(goal.commitNamedGoalSave(SOURCE, token, true)).rejects.toThrow('conversation_changed');
  const retry = await goal.beginNamedGoalSave(SOURCE, 'loop');
  await goal.setGoalObjectiveNow(SOURCE, 'new objective', retry);
  await goal.commitNamedGoalSave(SOURCE, retry, true);
  expect(goal.goalSwitchFor(SOURCE)).toMatchObject({ enabled: true, mode: 'loop' });
  expect(goal.goalObjectiveFor(SOURCE)).toBe('new objective');
});

it('does not re-enable a named save whose control moved during resume', async () => {
  const token = await goal.beginNamedGoalSave(SOURCE, 'goal');
  await goal.setGoalObjectiveNow(SOURCE, 'new objective', token);
  await goal.moveInterruptedGoalForResumeNow(SOURCE, TARGET);
  await expect(goal.commitNamedGoalSave(SOURCE, token, true)).rejects.toThrow('conversation_changed');
  expect(goal.goalArmedFor(TARGET)).toBe(false);
  const retry = await goal.beginNamedGoalSave(TARGET, 'goal');
  await goal.setGoalObjectiveNow(TARGET, 'new objective', retry);
  await goal.commitNamedGoalSave(TARGET, retry, true);
  expect(goal.goalArmedFor(TARGET)).toBe(true);
});

it('keeps automation Off when objective persistence fails after staging', async () => {
  await goal.setGoalSwitchNow(SOURCE, 'goal', true);
  const token = await goal.beginNamedGoalSave(SOURCE, 'loop');
  const rename = fs.rename.bind(fs);
  const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (path.basename(String(to)) === 'goal-objectives.json') throw new Error('disk failure');
    return rename(from, to);
  });
  try {
    await expect(goal.setGoalObjectiveNow(SOURCE, 'new objective', token)).rejects.toThrow('disk failure');
    expect(goal.goalArmedFor(SOURCE)).toBe(false);
    const disk = await readDurable<GoalSwitchesSnapshot>(goal.GOAL_SWITCHES_STATE);
    expect(disk?.switches.find(row => row.conversationId === SOURCE)).toMatchObject({ enabled: false, pendingObjective: token });
  } finally { fault.mockRestore(); }
});

it('master Stop revokes the pending token without arming the partially saved objective by inheritance', async () => {
  const token = await goal.beginNamedGoalSave(SOURCE, 'goal');
  await goal.setGoalObjectiveNow(SOURCE, 'new objective', token);
  goal.clearAllGoalSwitches();
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  await expect(goal.commitNamedGoalSave(SOURCE, token, true)).rejects.toThrow('conversation_changed');
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  expect((await storedControls()).switches).toContainEqual(expect.objectContaining({ conversationId: SOURCE, enabled: false }));
});

it('keeps an interrupted named save Off through master Off, On, Off, restart and explicit retry', async () => {
  const token = await goal.beginNamedGoalSave(SOURCE, 'goal');
  await goal.setGoalObjectiveNow(SOURCE, 'Partially accepted objective', token);
  goal.clearAllGoalSwitches();
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, mode: 'goal' } });
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false, mode: 'goal' } });
  goal.clearAllGoalSwitches();
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  const disk = await storedControls();
  expect(disk.switches).toContainEqual(expect.objectContaining({ conversationId: SOURCE, enabled: false, pendingObjective: null }));
  goal.restoreGoalSwitches({ version: 1, savedAt: Date.now(), switches: disk.switches });
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  expect(goal.namedGoalSaveCurrent(SOURCE, token)).toBe(false);
  await expect(goal.commitNamedGoalSave(SOURCE, token, true)).rejects.toThrow('conversation_changed');
  await goal.setGoalSwitchNow(SOURCE, 'goal', true);
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  const retry = await goal.beginNamedGoalSave(SOURCE, 'goal');
  await goal.setGoalObjectiveNow(SOURCE, 'Explicitly retried objective', retry);
  await goal.commitNamedGoalSave(SOURCE, retry, true);
  expect(goal.goalArmedFor(SOURCE)).toBe(true);
  expect((await storedControls()).switches.find(row => row.conversationId === SOURCE)?.pendingObjective).toBeUndefined();
});

it.each([false, true])('keeps a stale resume source Off when its switch is cleared (revoked=%s)', async revoked => {
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true } });
  const token = await goal.beginNamedGoalSave(SOURCE, 'goal');
  await goal.setGoalObjectiveNow(SOURCE, 'Partially accepted objective', token);
  if (revoked) goal.clearAllGoalSwitches();
  // A destination-owned switch cannot authorize a partially accepted source objective.
  await goal.setGoalSwitchNow(TARGET, 'loop', true);
  await goal.moveInterruptedGoalForResumeNow(SOURCE, TARGET);
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  expect(goal.goalSwitchFor(TARGET)).toMatchObject({ enabled: false, mode: 'goal' });
  const disk = await storedControls();
  expect(disk.switches).toContainEqual(expect.objectContaining({ conversationId: SOURCE, enabled: false, pendingObjective: null }));
  goal.restoreGoalSwitches({ version: 1, savedAt: Date.now(), switches: disk.switches });
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  expect(goal.goalArmedFor(TARGET)).toBe(false);
  await expect(goal.commitNamedGoalSave(SOURCE, token, true)).rejects.toThrow('conversation_changed');
  const retry = await goal.beginNamedGoalSave(SOURCE, 'goal');
  await goal.setGoalObjectiveNow(SOURCE, 'Explicitly retried objective', retry);
  await goal.commitNamedGoalSave(SOURCE, retry, true);
  expect(goal.goalArmedFor(SOURCE)).toBe(true);
});

it('durably fences the destination before publishing interrupted resume text', async () => {
  const token = await goal.beginNamedGoalSave(SOURCE, 'goal');
  await goal.setGoalObjectiveNow(SOURCE, 'Partial source task', token);
  await goal.setGoalSwitchNow(TARGET, 'loop', true);
  await flushDurable();
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE, true);
  const moving = observe(goal.moveInterruptedGoalForResumeNow(SOURCE, TARGET));
  await gate.entered;
  expect(goal.goalArmedFor(TARGET)).toBe(false);
  expect(goal.goalObjectiveFor(TARGET)).toBe('');
  expect(goal.goalObjectiveFor(SOURCE)).toBe('Partial source task');
  const disk = await readDurable<GoalSwitchesSnapshot>(goal.GOAL_SWITCHES_STATE);
  expect(disk?.switches).toContainEqual(expect.objectContaining({ conversationId: TARGET, enabled: false, pendingObjective: null }));
  gate.release();
  expect((await moving).error).toBeInstanceOf(Error);
  expect((await storedControls()).objectives).toEqual([{ conversationId: SOURCE, objective: 'Partial source task' }]);
  expect(await goal.moveInterruptedGoalForResumeNow(SOURCE, TARGET)).toBe(true);
  expect(goal.goalArmedFor(TARGET)).toBe(false);
  expect(goal.goalObjectiveFor(TARGET)).toBe('Partial source task');
});

it('does not overwrite a new destination named save racing an interrupted resume', async () => {
  const token = await goal.beginNamedGoalSave(SOURCE, 'goal');
  await goal.setGoalObjectiveNow(SOURCE, 'Partial source task', token);
  await goal.setGoalSwitchNow(TARGET, 'loop', true);
  await flushDurable();
  const gate = delayedWrite(goal.GOAL_OBJECTIVES_STATE);
  const moving = observe(goal.moveInterruptedGoalForResumeNow(SOURCE, TARGET));
  await gate.entered;
  const starting = observe(goal.beginNamedGoalSave(TARGET, 'loop'));
  gate.release();
  expect((await moving).error).toBeInstanceOf(Error);
  const retry = (await starting).value!;
  await goal.setGoalObjectiveNow(TARGET, 'New destination task', retry);
  await goal.commitNamedGoalSave(TARGET, retry, true);
  expect(goal.goalObjectiveFor(SOURCE)).toBe('Partial source task');
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  expect(goal.goalObjectiveFor(TARGET)).toBe('New destination task');
  expect(goal.goalArmedFor(TARGET)).toBe(true);
  expect(await goal.moveInterruptedGoalForResumeNow(SOURCE, TARGET)).toBe(false);
  expect((await storedControls()).objectives).toEqual(expect.arrayContaining([
    { conversationId: SOURCE, objective: 'Partial source task' },
    { conversationId: TARGET, objective: 'New destination task' }
  ]));
});

it('evicts ordinary preferences at capacity but never an interrupted named-save fence', async () => {
  goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: Array.from({ length: 400 }, (_, index) => ({
    conversationId: `ordinary-${index}`, enabled: false, mode: 'goal', at: index + 1
  })) });
  const token = await goal.beginNamedGoalSave(SOURCE, 'goal');
  expect(goal.goalSwitchFor('ordinary-0').own).toBe(false);
  expect(goal.snapshotGoalSwitches().switches).toHaveLength(400);
  await goal.setGoalObjectiveNow(SOURCE, 'Finish the report', token);
  goal.clearAllGoalSwitches();
  const retained = goal.snapshotGoalSwitches().switches.find(row => row.conversationId === SOURCE)!;
  goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: [
    retained,
    ...Array.from({ length: 398 }, (_, index) => ({
      conversationId: `protected-${index}`, enabled: false, mode: 'goal' as const, at: index + 2, pendingObjective: null
    })),
    { conversationId: 'ordinary-last', enabled: false, mode: 'goal', at: 999 }
  ] });
  await goal.beginNamedGoalSave(TARGET, 'loop');
  expect(goal.goalSwitchFor('ordinary-last').own).toBe(false);
  await expect(goal.beginNamedGoalSave('overflow-chat', 'goal')).rejects.toThrow('goal_switch_capacity');
  await expect(goal.registerGoalDecisionChat('overflow-helper')).rejects.toThrow('goal_helper_capacity');
  await expect(goal.moveInterruptedGoalForResumeNow(SOURCE, 'overflow-chat')).rejects.toThrow('goal_switch_capacity');
  expect(goal.goalObjectiveFor(SOURCE)).toBe('Finish the report');
  expect(goal.goalObjectiveFor('overflow-chat')).toBe('');
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
  expect(goal.snapshotGoalSwitches().switches).toHaveLength(400);
  const retry = await goal.beginNamedGoalSave(SOURCE, 'goal');
  await goal.setGoalObjectiveNow(SOURCE, 'Finish the report', retry);
  await goal.commitNamedGoalSave(SOURCE, retry, true);
  expect(goal.goalArmedFor(SOURCE)).toBe(true);
});

it('restores legacy switch rows and fails closed on a damaged pending objective marker', () => {
  goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: [
    { conversationId: SOURCE, enabled: true, mode: 'loop', at: 1 },
    { conversationId: TARGET, enabled: true, mode: 'goal', at: 2, pendingObjective: 'damaged' }
  ] });
  expect(goal.goalSwitchFor(SOURCE)).toMatchObject({ enabled: true, own: true, mode: 'loop' });
  expect(goal.goalSwitchFor(TARGET)).toMatchObject({ enabled: false, own: true, mode: 'goal' });
  expect(goal.namedGoalSaveCurrent(TARGET, 'damaged')).toBe(false);
  goal.clearAllGoalSwitches();
  expect(goal.snapshotGoalSwitches().switches).toContainEqual(expect.objectContaining({ conversationId: TARGET, enabled: false, pendingObjective: null }));
});
