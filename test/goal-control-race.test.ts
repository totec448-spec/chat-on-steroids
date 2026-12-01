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

it.each(['restart', 'restart after stage', 'repeated master Off', 'another browser Off', 'another browser Save', 'resume source', 'resume destination'])('keeps a named save Off after %s and requires a current token', async scenario => {
  const id = scenario === 'resume destination' ? TARGET : SOURCE;
  const replacement = scenario.startsWith('resume') ? TARGET : SOURCE;
  await goal.setGoalSwitchNow(SOURCE, 'goal', true);
  const token = await goal.beginNamedGoalSave(id, 'loop');
  if (scenario !== 'restart after stage') await goal.setGoalObjectiveNow(id, 'new objective', token);
  let retry: string | undefined;
  if (scenario === 'repeated master Off') {
    goal.clearAllGoalSwitches();
    await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true } });
    expect(goal.goalArmedFor(SOURCE)).toBe(false);
    await saveConfig(defaultConfig());
    goal.clearAllGoalSwitches();
  } else if (scenario.startsWith('resume')) {
    goal.moveGoalObjective(SOURCE, TARGET); goal.moveGoalSwitch(SOURCE, TARGET);
  } else if (scenario === 'another browser Off') await goal.setGoalSwitchNow(SOURCE, 'loop', false);
  else if (scenario === 'another browser Save') retry = await goal.beginNamedGoalSave(SOURCE, 'loop');
  if (scenario.startsWith('restart')) goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: (await storedControls()).switches });
  expect(goal.goalArmedFor(replacement)).toBe(false);
  await expect(goal.commitNamedGoalSave(id, token, true)).rejects.toThrow('conversation_changed');
  if (!retry) {
    goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: (await storedControls()).switches });
    await goal.setGoalSwitchNow(replacement, 'goal', true);
    expect(goal.goalArmedFor(replacement)).toBe(false);
    retry = await goal.beginNamedGoalSave(replacement, 'loop');
  }
  await goal.setGoalObjectiveNow(replacement, 'new objective', retry);
  await goal.commitNamedGoalSave(replacement, retry, true);
  expect(goal.goalSwitchFor(replacement)).toMatchObject({ enabled: true, mode: 'loop' });
  expect(goal.goalObjectiveFor(replacement)).toBe('new objective');
  expect((await storedControls()).switches.find(row => row.conversationId === replacement)?.pendingObjective).toBeUndefined();
});
it('master Off persistence waits behind a stale in-flight named-save On write', async () => {
  const token = await goal.beginNamedGoalSave(SOURCE, 'goal');
  await goal.setGoalObjectiveNow(SOURCE, 'Do not resume', token);
  const gate = delayedWrite(goal.GOAL_SWITCHES_STATE);
  const committing = observe(goal.commitNamedGoalSave(SOURCE, token, true));
  await gate.entered;
  goal.clearAllGoalSwitches();
  let acknowledged = false;
  const stopped = goal.persistMasterGoalStopNow().then(() => { acknowledged = true; });
  await Promise.resolve();
  expect(acknowledged).toBe(false);
  gate.release();
  expect((await committing).error).toBeInstanceOf(Error);
  await stopped;
  const persisted = await readDurable<GoalSwitchesSnapshot>(goal.GOAL_SWITCHES_STATE);
  expect(persisted?.switches).toContainEqual(expect.objectContaining({ conversationId: SOURCE, enabled: false, pendingObjective: null }));
  goal.restoreGoalSwitches(persisted);
  expect(goal.goalArmedFor(SOURCE)).toBe(false);
});
it.each([false, true])('protects Off objectives and fences at capacity (stage failure=%s)', async reject => {
  goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: Array.from({ length: 400 }, (_, index) => ({
    conversationId: `ordinary-${index}`, enabled: false, mode: 'goal', at: index + 1,
    ...(index >= 2 ? { pendingObjective: null } : {})
  })) });
  await goal.setGoalObjectiveNow('ordinary-0', 'Keep this chat stopped');
  if (reject) {
    const before = goal.snapshotGoalSwitches();
    await writeDurableNow(goal.GOAL_SWITCHES_STATE, before);
    const gate = delayedWrite(goal.GOAL_SWITCHES_STATE, true);
    const save = observe(goal.beginNamedGoalSave(SOURCE, 'goal'));
    await gate.entered;
    expect(goal.goalArmedFor(SOURCE)).toBe(false);
    expect(goal.snapshotGoalSwitches().switches.filter(row => row.conversationId !== SOURCE)).toEqual(before.switches);
    gate.release();
    expect((await save).error).toBeInstanceOf(Error);
    const stored = await storedControls();
    expect(stored.switches.filter(row => row.conversationId !== SOURCE)).toEqual(before.switches);
    goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: stored.switches });
    expect(goal.goalArmedFor(SOURCE)).toBe(false);
  }
  await goal.beginNamedGoalSave(SOURCE, 'goal');
  expect(goal.goalArmedFor('ordinary-0')).toBe(false);
  expect(goal.goalSwitchFor('ordinary-1').own).toBe(false);
  await goal.setGoalObjectiveNow(TARGET, 'Previously saved task');
  expect(goal.goalArmedFor(TARGET)).toBe(true);
  const full = goal.snapshotGoalSwitches().switches;
  await expect(goal.beginNamedGoalSave(TARGET, 'loop')).rejects.toThrow('goal_switch_capacity');
  expect(goal.goalArmedFor(TARGET)).toBe(false);
  expect(goal.goalSwitchFor(TARGET)).toMatchObject({ own: true, enabled: false });
  const persisted = await readDurable<GoalSwitchesSnapshot>(goal.GOAL_SWITCHES_STATE);
  expect(persisted?.switches.filter(row => row.conversationId !== TARGET)).toEqual(full);
  expect(persisted?.switches).toContainEqual(expect.objectContaining({ conversationId: TARGET, enabled: false, pendingObjective: null }));
  goal.restoreGoalSwitches(persisted);
  expect(goal.goalArmedFor(TARGET)).toBe(false);
  expect(goal.goalSwitchFor(TARGET)).toMatchObject({ own: true, enabled: false });
  await expect(goal.registerGoalDecisionChat('overflow-helper')).rejects.toThrow('goal_helper_capacity');
  await expect(goal.setGoalSwitchNow('overflow-switch', 'goal', true)).rejects.toThrow('goal_switch_capacity');
  const retry = await goal.beginNamedGoalSave(SOURCE, 'goal');
  await goal.setGoalObjectiveNow(SOURCE, 'Finish the report', retry);
  await goal.commitNamedGoalSave(SOURCE, retry, true);
  expect(goal.goalArmedFor(SOURCE)).toBe(true);
});
it('retains distinct capacity-refused Off fences across restore without changing existing decisions', async () => {
  goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: Array.from({ length: 400 }, (_, index) => ({
    conversationId: `protected-${String(index).padStart(3, '0')}`, enabled: false, mode: 'goal', at: index + 1,
    pendingObjective: null
  })) });
  const existing = goal.snapshotGoalSwitches().switches;
  const rejected = ['capacity-reject-0001', 'capacity-reject-0002'];
  await goal.setGoalObjectiveNow(rejected[0]!, 'Preserve the first existing objective');
  await goal.setGoalObjectiveNow(rejected[1]!, 'Preserve the second existing objective');
  for (const conversationId of rejected) {
    expect(goal.goalArmedFor(conversationId)).toBe(true);
    await expect(goal.beginNamedGoalSave(conversationId, 'goal')).rejects.toThrow('goal_switch_capacity');
    expect(goal.goalSwitchFor(conversationId)).toMatchObject({ own: true, enabled: false });
    expect(goal.goalArmedFor(conversationId)).toBe(false);
  }

  await flushDurable();
  const switches = await readDurable<GoalSwitchesSnapshot>(goal.GOAL_SWITCHES_STATE);
  const objectives = await readDurable<GoalObjectivesSnapshot>(goal.GOAL_OBJECTIVES_STATE);
  expect(switches?.switches).toHaveLength(402);
  expect(switches?.switches.filter(row => !rejected.includes(row.conversationId))).toEqual(existing);
  for (const conversationId of rejected) {
    expect(switches?.switches).toContainEqual(expect.objectContaining({ conversationId, enabled: false, pendingObjective: null }));
  }

  // Simulate a restart, then re-enable the app-wide switch: each rejected chat remains Off.
  goal.restoreGoalSwitches(switches);
  goal.restoreGoalObjectives(objectives);
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'templates' } });
  for (const conversationId of rejected) {
    expect(goal.goalSwitchFor(conversationId)).toMatchObject({ own: true, enabled: false });
    expect(goal.goalArmedFor(conversationId)).toBe(false);
  }
  expect(goal.goalSwitchFor('capacity-unlisted')).toMatchObject({ own: false, enabled: true });
});

it('bounds an oversized restore around interrupted fences and saved-objective Off rows', () => {
  goal.restoreGoalObjectives({ version: 1, savedAt: 1, objectives: [
    { conversationId: 'saved-off', objective: 'Keep this accepted task stopped' }
  ] });
  goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: [
    { conversationId: 'interrupted-fence', enabled: false, mode: 'goal', at: 1, pendingObjective: null },
    { conversationId: 'saved-off', enabled: false, mode: 'goal', at: 2 },
    ...Array.from({ length: 399 }, (_, index) => ({
      conversationId: `ordinary-${String(index).padStart(4, '0')}`, enabled: false, mode: 'goal' as const, at: index + 3
    }))
  ] });

  const restored = goal.snapshotGoalSwitches().switches;
  expect(restored).toHaveLength(400);
  expect(restored).toContainEqual(expect.objectContaining({ conversationId: 'interrupted-fence', enabled: false, pendingObjective: null }));
  expect(restored).toContainEqual(expect.objectContaining({ conversationId: 'saved-off', enabled: false }));
  expect(restored.some(row => row.conversationId === 'ordinary-0000')).toBe(false);
  expect(restored.some(row => row.conversationId === 'ordinary-0001')).toBe(true);
  expect(goal.goalArmedFor('interrupted-fence')).toBe(false);
  expect(goal.goalArmedFor('saved-off')).toBe(false);
});

it.each([{ enabled: 'true', mode: 'loop' }, { enabled: true, mode: 'broken' }, { enabled: true, mode: 'goal' }])('restores legacy rows and fails closed on a damaged fence (%j)', async corrupted => {
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'templates' } });
  goal.restoreGoalSwitches({ version: 1, savedAt: 1, switches: [
    { conversationId: SOURCE, enabled: true, mode: 'loop', at: 1 },
    { conversationId: TARGET, ...corrupted, at: 2, pendingObjective: 'damaged' }
  ] } as Parameters<typeof goal.restoreGoalSwitches>[0]);
  expect(goal.goalSwitchFor(SOURCE)).toMatchObject({ enabled: true, own: true, mode: 'loop' });
  expect(goal.goalSwitchFor(TARGET)).toMatchObject({ enabled: false, own: true });
  expect(goal.namedGoalSaveCurrent(TARGET, 'damaged')).toBe(false);
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: false, backend: 'templates' } });
  goal.clearAllGoalSwitches();
  expect(goal.snapshotGoalSwitches().switches).toContainEqual(expect.objectContaining({ conversationId: TARGET, enabled: false, pendingObjective: null }));
  await flushDurable();
  const persisted = await readDurable<GoalSwitchesSnapshot>(goal.GOAL_SWITCHES_STATE);
  expect(persisted?.switches).toContainEqual(expect.objectContaining({ conversationId: TARGET, enabled: false, pendingObjective: null }));
  goal.restoreGoalSwitches(persisted);
  await saveConfig({ ...defaultConfig(), goal: { ...defaultConfig().goal, enabled: true, backend: 'templates' } });
  expect(goal.goalSwitchFor(TARGET)).toMatchObject({ enabled: false, own: true });
  expect(goal.goalArmedFor(TARGET)).toBe(false);
  expect(goal.goalSwitchFor(SOURCE)).toMatchObject({ enabled: true, own: false });
});
