import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { gitExecutable, ProjectGitWatchSet, resetEnglishMessagesNoticeForTests, readProjectGitDiff, readProjectGitSnapshot } from '../src/main/project-git.js';
import { getLog } from '../src/main/logger.js';
import { addProject } from '../src/main/projects.js';
import { validateNewRoot } from '../src/main/sandbox.js';

// Records the environment of every child the app spawns, so the language Git is given can be checked on every system.
const spawned = vi.hoisted(() => [] as Array<{ command: string; env: NodeJS.ProcessEnv | undefined }>);
vi.mock('node:child_process', async original => {
  const real = await original<typeof import('node:child_process')>();
  return { ...real, spawn: ((command: string, ...rest: unknown[]) => {
    const options = rest.find(value => value && typeof value === 'object' && !Array.isArray(value)) as { env?: NodeJS.ProcessEnv } | undefined;
    spawned.push({ command, env: options?.env });
    return (real.spawn as (...all: unknown[]) => unknown)(command, ...rest);
  }) as typeof real.spawn };
});

const exec = promisify(execFile);
let directory: string;
let approved: string;

async function git(cwd: string, ...args: string[]): Promise<void> {
  await exec('git', args, { cwd, windowsHide: true });
}

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-project-git-'));
  approved = path.join(directory, 'approved');
  await fs.mkdir(approved, { recursive: true });
  approved = await validateNewRoot(approved, []);
  initConfigPath(directory);
  initDurableStore(directory);
  await saveConfig({ ...defaultConfig(), roots: [{ name: 'work', path: approved }] });
});

afterEach(async () => {
  resetDurableForTests();
  await fs.rm(directory, { recursive: true, force: true });
});

async function committedProject(): Promise<{ root: string; id: string }> {
  const root = path.join(approved, 'project');
  await fs.mkdir(root, { recursive: true });
  await git(root, 'init');
  await git(root, 'config', 'user.email', 'test@example.com');
  await git(root, 'config', 'user.name', 'CoS Test');
  await fs.writeFile(path.join(root, 'modified.ts'), 'export const value = 1;\n');
  await fs.writeFile(path.join(root, 'deleted.txt'), 'delete me\n');
  await fs.writeFile(path.join(root, 'old-name.ts'), 'export const renamed = 1;\n');
  await fs.writeFile(path.join(root, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
  await fs.writeFile(path.join(root, 'large.txt'), 'a\n'.repeat(300_000));
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'baseline');
  const project = await addProject(root);
  return { root, id: project.id };
}

it('reconciles modified, untracked, deleted, renamed, binary and large changes from real Git', async () => {
  const { root, id } = await committedProject();
  await fs.writeFile(path.join(root, 'modified.ts'), 'export const value = 2;\nexport const next = true;\n');
  await fs.writeFile(path.join(root, 'added.ts'), 'export const added = true;\n');
  await fs.writeFile(path.join(root, 'staged.ts'), 'export const staged = true;\n');
  await git(root, 'add', 'staged.ts');
  await fs.rm(path.join(root, 'deleted.txt'));
  await git(root, 'mv', 'old-name.ts', 'new-name.ts');
  await fs.writeFile(path.join(root, 'binary.bin'), Buffer.from([0, 9, 8, 7]));
  await fs.appendFile(path.join(root, 'large.txt'), 'changed\n');

  const snapshot = await readProjectGitSnapshot(id);
  expect(snapshot.state).toBe('ready');
  const byPath = new Map(snapshot.changes.map(change => [change.path, change]));
  expect(byPath.get('modified.ts')).toMatchObject({ status: 'M', additions: 2, deletions: 1, binary: false });
  expect(byPath.get('added.ts')).toMatchObject({ status: 'U', additions: 1, deletions: 0, binary: false });
  expect(byPath.get('staged.ts')).toMatchObject({ status: 'A', additions: 1, deletions: 0, binary: false });
  expect(byPath.get('deleted.txt')).toMatchObject({ status: 'D', additions: 0, deletions: 1 });
  expect(byPath.get('new-name.ts')).toMatchObject({ status: 'R', previousPath: 'old-name.ts' });
  expect(byPath.get('binary.bin')).toMatchObject({ status: 'M', additions: null, deletions: null, binary: true });

  const modified = await readProjectGitDiff(id, 'modified.ts');
  expect(modified.baseText).toContain('value = 1');
  expect(modified.currentText).toContain('value = 2');
  const renamed = await readProjectGitDiff(id, 'new-name.ts');
  expect(renamed.previousPath).toBe('old-name.ts');
  expect(renamed.baseText).toBe(renamed.currentText);
  const deleted = await readProjectGitDiff(id, 'deleted.txt');
  expect(deleted.currentText).toBe('');
  const added = await readProjectGitDiff(id, 'added.ts');
  expect(added).toMatchObject({ status: 'U', baseText: '', currentText: 'export const added = true;\n' });
  const staged = await readProjectGitDiff(id, 'staged.ts');
  expect(staged).toMatchObject({ status: 'A', baseText: '', currentText: 'export const staged = true;\n' });
  const binary = await readProjectGitDiff(id, 'binary.bin');
  expect(binary).toMatchObject({ binary: true, baseText: null, currentText: null });
  const large = await readProjectGitDiff(id, 'large.txt');
  expect(large).toMatchObject({ tooLarge: true, baseText: null, currentText: null });

  await git(root, 'add', 'added.ts');
  const afterAdd = await readProjectGitSnapshot(id);
  expect(afterAdd.changes.find(change => change.path === 'added.ts')).toMatchObject({ status: 'A', additions: 1 });
});

// Found by driving the Linux app: one file whose name is not valid UTF-8 (a Latin-1 name from an old archive) made the
// whole Git panel "unavailable" with the decoder's own message. Only a Linux file system stores such a name.
it.runIf(process.platform === 'linux')('lists the other changes when one file name is not valid UTF-8, and says it left one out', async () => {
  const { root, id } = await committedProject();
  await fs.writeFile(path.join(root, 'modified.ts'), 'export const value = 2;\n');
  await fs.writeFile(Buffer.concat([Buffer.from(root + '/bad-'), Buffer.from([0xe9]), Buffer.from('-latin1.txt')]), 'x\n');
  const snapshot = await readProjectGitSnapshot(id);
  expect(snapshot.state).toBe('ready');
  expect(snapshot.changes.map(change => change.path)).toEqual(['modified.ts']);
  expect(getLog().some(entry => /not valid UTF-8/.test(entry.message))).toBe(true);
});
// Found by driving the Linux app: a backslash is an ordinary character in a macOS/Linux file name, and the Git panel
// turned `back\slash.txt` into `back/slash.txt`, a path in a folder that does not exist, so its diff failed with ENOENT.
it.skipIf(process.platform === 'win32')('keeps a backslash in a file name as part of the name, where it is allowed', async () => {
  const { root, id } = await committedProject();
  await fs.writeFile(path.join(root, 'back\\slash.txt'), 'one\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'backslash');
  await fs.appendFile(path.join(root, 'back\\slash.txt'), 'two\n');
  await fs.writeFile(path.join(root, 'un\\tracked.txt'), 'new\n');
  const snapshot = await readProjectGitSnapshot(id);
  expect(snapshot.changes.map(change => [change.status, change.path]).sort()).toEqual([['M', 'back\\slash.txt'], ['U', 'un\\tracked.txt']]);
  expect(await readProjectGitDiff(id, 'back\\slash.txt')).toMatchObject({ baseText: 'one\n', currentText: 'one\ntwo\n' });
  expect(await readProjectGitDiff(id, 'un\\tracked.txt')).toMatchObject({ status: 'U', currentText: 'new\n' });
});
it('reports a clean repository and a non-repository without inventing changes', async () => {
  const clean = await committedProject();
  expect(await readProjectGitSnapshot(clean.id)).toMatchObject({ state: 'ready', changes: [], truncated: false });

  const plainRoot = path.join(approved, 'plain');
  await fs.mkdir(plainRoot);
  const plain = await addProject(plainRoot);
  expect(await readProjectGitSnapshot(plain.id)).toMatchObject({ state: 'not-repository', changes: [] });
});

// A Git whose messages follow the system language, as a real one does when its translation catalogue is installed:
// the same refusal reads in Russian unless the child is told to speak the C locale. The host's own Git may have no catalogue.
const LOCALE_NOTICE = /git: reading Git messages in English/;
async function plainFolderUnder(locale: Record<string, string | undefined>): Promise<{ snapshot: unknown; notices: number }> {
  const bin = path.join(directory, 'fake-bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, 'git'), [
    '#!/bin/sh',
    'if [ "$LC_ALL" = "C" ]; then echo "fatal: not a git repository (or any of the parent directories): .git" >&2',
    'else echo "fatal: не найден git репозиторий (или один из его каталогов вплоть до точки монтирования /)" >&2; fi',
    'exit 128',
    ''
  ].join('\n'), { mode: 0o755 });
  const plainRoot = path.join(approved, 'plain-locale');
  await fs.mkdir(plainRoot);
  const plain = await addProject(plainRoot);
  const keys = ['PATH', 'LC_ALL', 'LC_MESSAGES', 'LANG', 'LANGUAGE'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env['PATH'] = `${bin}${path.delimiter}${saved['PATH'] ?? ''}`;
  for (const key of keys.slice(1)) {
    if (locale[key] === undefined) delete process.env[key];
    else process.env[key] = locale[key];
  }
  resetEnglishMessagesNoticeForTests();
  const noticesBefore = getLog().filter(entry => LOCALE_NOTICE.test(entry.message)).length;
  try {
    const snapshot = await readProjectGitSnapshot(plain.id);
    await readProjectGitSnapshot(plain.id);
    return { snapshot, notices: getLog().filter(entry => LOCALE_NOTICE.test(entry.message)).length - noticesBefore };
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEnglishMessagesNoticeForTests();
  }
}

it.skipIf(process.platform === 'win32')('tells a folder that is not a repository apart under a non-English system language, and says so once', async () => {
  const { snapshot, notices } = await plainFolderUnder({ LC_ALL: 'ru_RU.UTF-8', LANGUAGE: 'ru' });
  expect(snapshot).toMatchObject({ state: 'not-repository', changes: [] });
  expect(notices).toBe(1);
});

it.skipIf(process.platform === 'win32').each([
  ['English', { LANG: 'en_US.UTF-8' }],
  ['English set by LC_ALL', { LC_ALL: 'en_GB.UTF-8' }],
  ['C', { LC_ALL: 'C' }],
  ['C with UTF-8', { LANG: 'C.UTF-8' }],
  ['POSIX', { LANG: 'POSIX' }],
  ['no language set', {}]
])('writes no locale notice when the system language is %s', async (_name, locale) => {
  const { snapshot, notices } = await plainFolderUnder(locale);
  expect(snapshot).toMatchObject({ state: 'not-repository', changes: [] });
  expect(notices).toBe(0);
});

it('starts every Git child with LC_ALL=C and LANGUAGE=C under a non-English system language, on every system', async () => {
  const keys = ['LC_ALL', 'LC_MESSAGES', 'LANG', 'LANGUAGE'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  delete process.env['LC_ALL']; delete process.env['LC_MESSAGES'];
  process.env['LANG'] = 'ru_RU.UTF-8';
  process.env['LANGUAGE'] = 'ru';
  const plainRoot = path.join(approved, 'plain-env');
  await fs.mkdir(plainRoot);
  const plain = await addProject(plainRoot);
  spawned.length = 0;
  try {
    await readProjectGitSnapshot(plain.id);
    expect(spawned.length).toBeGreaterThan(0);
    for (const call of spawned) expect(call.env).toMatchObject({ LC_ALL: 'C', LANGUAGE: 'C', LANG: 'ru_RU.UTF-8' });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

it('compares committed branch history without changing the checkout or including local edits', async () => {
  const { root, id } = await committedProject();
  const original = (await exec('git', ['branch', '--show-current'], { cwd: root })).stdout.trim();
  await git(root, 'branch', 'comparison-base');
  await git(root, 'switch', '-c', 'feature');
  await fs.writeFile(path.join(root, 'modified.ts'), 'export const value = 2;\n');
  await fs.writeFile(path.join(root, 'committed.ts'), 'export const committed = true;\n');
  await git(root, 'mv', 'old-name.ts', 'renamed.ts');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'feature work');
  await fs.writeFile(path.join(root, 'modified.ts'), 'export const value = 3;\n');
  await fs.writeFile(path.join(root, 'untracked.ts'), 'local only\n');

  const baseRef = 'refs/heads/comparison-base';
  const snapshot = await readProjectGitSnapshot(id, baseRef);
  expect(snapshot).toMatchObject({ state: 'ready', currentBranch: 'feature', comparison: { ref: baseRef, label: 'comparison-base' } });
  expect(snapshot.branches).toEqual(expect.arrayContaining([{ ref: baseRef, label: 'comparison-base' }]));
  expect(snapshot.changes.map(change => change.path).sort()).toEqual(['committed.ts', 'modified.ts', 'renamed.ts']);
  expect(snapshot.changes.find(change => change.path === 'modified.ts')).toMatchObject({ additions: 1, deletions: 1 });
  expect(snapshot.changes.find(change => change.path === 'renamed.ts')).toMatchObject({ status: 'R', previousPath: 'old-name.ts' });
  expect(await readProjectGitDiff(id, 'modified.ts', baseRef)).toMatchObject({
    baseText: 'export const value = 1;\n', currentText: 'export const value = 2;\n'
  });
  expect(await readProjectGitDiff(id, 'renamed.ts', baseRef)).toMatchObject({
    baseText: 'export const renamed = 1;\n', currentText: 'export const renamed = 1;\n'
  });
  expect(await readProjectGitSnapshot(id)).toMatchObject({ state: 'ready', currentBranch: 'feature' });
  expect((await exec('git', ['branch', '--show-current'], { cwd: root })).stdout.trim()).toBe('feature');
  expect(original).not.toBe('feature');
  expect(await readProjectGitSnapshot(id, 'refs/heads/missing')).toMatchObject({ state: 'unavailable' });
});

it('uses the common ancestor for diverged branches and limits a nested project to its subtree', async () => {
  const root = path.join(approved, 'diverged');
  const nested = path.join(root, 'packages', 'app');
  await fs.mkdir(nested, { recursive: true });
  await git(root, 'init');
  await git(root, 'config', 'user.email', 'test@example.com');
  await git(root, 'config', 'user.name', 'CoS Test');
  await fs.writeFile(path.join(nested, 'inside.txt'), 'baseline\n');
  await fs.writeFile(path.join(root, 'outside.txt'), 'baseline\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'baseline');
  const project = await addProject(nested);
  await git(root, 'switch', '-c', 'feature');
  await fs.writeFile(path.join(nested, 'inside.txt'), 'feature\n');
  await fs.writeFile(path.join(root, 'outside.txt'), 'feature\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'feature');
  await git(root, 'switch', '-c', 'base', 'HEAD~1');
  await fs.writeFile(path.join(nested, 'base-only.txt'), 'base\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'base only');
  await git(root, 'switch', 'feature');

  const snapshot = await readProjectGitSnapshot(project.id, 'refs/heads/base');
  expect(snapshot.state).toBe('ready');
  expect(snapshot.changes.map(change => change.path)).toEqual(['inside.txt']);
  expect(await readProjectGitDiff(project.id, 'inside.txt', 'refs/heads/base', snapshot.revision)).toMatchObject({
    baseText: 'baseline\n', currentText: 'feature\n'
  });
  await expect(readProjectGitDiff(project.id, 'inside.txt', 'refs/heads/base', '0'.repeat(64)))
    .rejects.toThrow('comparison changed');
});

it('ignores inherited Git repository and index redirects when inspecting an approved project', async () => {
  const { id } = await committedProject();
  const previousDir = process.env.GIT_DIR;
  const previousIndex = process.env.GIT_INDEX_FILE;
  process.env.GIT_DIR = path.join(directory, 'unapproved-git-dir');
  process.env.GIT_INDEX_FILE = path.join(directory, 'unapproved-index');
  try {
    expect(await readProjectGitSnapshot(id)).toMatchObject({ state: 'ready', changes: [] });
  } finally {
    if (previousDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previousDir;
    if (previousIndex === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previousIndex;
  }
});

it('keeps a nested Local Project scoped to its own subtree', async () => {
  const root = path.join(approved, 'monorepo');
  const nested = path.join(root, 'packages', 'app');
  await fs.mkdir(nested, { recursive: true });
  await git(root, 'init');
  await git(root, 'config', 'user.email', 'test@example.com');
  await git(root, 'config', 'user.name', 'CoS Test');
  await fs.writeFile(path.join(root, 'outside.txt'), 'outside\n');
  await fs.writeFile(path.join(nested, 'inside.txt'), 'inside\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'baseline');
  const project = await addProject(nested);
  await fs.writeFile(path.join(root, 'outside.txt'), 'changed outside\n');
  await fs.writeFile(path.join(nested, 'inside.txt'), 'changed inside\n');

  const snapshot = await readProjectGitSnapshot(project.id);
  expect(snapshot.changes.map(change => change.path)).toEqual(['inside.txt']);
  const diff = await readProjectGitDiff(project.id, 'inside.txt');
  expect(diff.baseText).toBe('inside\n');
  expect(diff.currentText).toBe('changed inside\n');
});

it('treats Git metadata watches as debounced invalidation, including commit and push refs', async () => {
  vi.useFakeTimers();
  try {
    const { id } = await committedProject();
    const records: Array<{ nativePath: string; recursive: boolean; fire: () => void; close: ReturnType<typeof vi.fn> }> = [];
    const changed: string[] = [];
    const watches = new ProjectGitWatchSet(event => changed.push(event.projectId), (nativePath, listener, recursive = false) => {
      const emitter = new EventEmitter() as EventEmitter & { close: ReturnType<typeof vi.fn> };
      emitter.close = vi.fn();
      records.push({ nativePath, recursive, fire: listener, close: emitter.close });
      return emitter as never;
    });
    await watches.sync(id);
    expect(records.some(record => path.basename(record.nativePath) === 'project' && record.recursive)).toBe(true);
    expect(records.some(record => path.basename(record.nativePath) === '.git')).toBe(true);
    const installed = records.length;
    await watches.sync(id);
    expect(records).toHaveLength(installed);
    expect(records.every(record => record.close.mock.calls.length === 0)).toBe(true);
    records[0]!.fire(); records[0]!.fire();
    vi.advanceTimersByTime(179);
    expect(changed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(changed).toEqual([id]);
    watches.close();
    expect(records.every(record => record.close.mock.calls.length === 1)).toBe(true);
  } finally { vi.useRealTimers(); }
});

it.runIf(process.platform === 'win32')('invalidates a collapsed nested file through the real recursive Windows watcher', async () => {
  const { root, id } = await committedProject();
  const nested = path.join(root, 'docs');
  const file = path.join(nested, 'HANDOFF.md');
  await fs.mkdir(nested);
  await fs.writeFile(file, 'first\n');
  let resolveChanged!: () => void;
  const changed = new Promise<void>(resolve => { resolveChanged = resolve; });
  const watches = new ProjectGitWatchSet(event => {
    if (event.projectId === id) resolveChanged();
  });
  try {
    await watches.sync(id);
    await fs.writeFile(file, 'first\nsecond\n');
    await Promise.race([
      changed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Git watcher did not invalidate the nested file')), 3_000))
    ]);
  } finally {
    watches.close();
  }
});

it('resolves Git on Windows only from absolute PATH entries, never from the project folder', () => {
  const present = new Set(['C:\\Program Files\\Git\\cmd\\git.exe', 'git.exe', '.\\git.exe', 'tools\\git.exe']);
  const isFile = (candidate: string): boolean => present.has(candidate);
  // Relative and drive-relative entries resolve against the working directory, which is the project.
  expect(gitExecutable('win32', '.;tools;\\tools;"C:\\Program Files\\Git\\cmd"', isFile)).toBe('C:\\Program Files\\Git\\cmd\\git.exe');
  expect(() => gitExecutable('win32', '.;tools', isFile)).toThrow('Git was not found on PATH');
  expect(gitExecutable('darwin', '', () => false)).toBe('git');
});

it('does not run the macOS git stub when the Command Line Tools are missing', () => {
  const finderPath = '/usr/bin:/bin:/usr/sbin:/sbin';
  const stubOnly = (candidate: string): boolean => candidate === '/usr/bin/git';
  expect(() => gitExecutable('darwin', finderPath, stubOnly, () => null)).toThrow('Command Line Tools');
  const withTools = (candidate: string): boolean => stubOnly(candidate) || candidate === '/Library/Developer/CommandLineTools/usr/bin/git';
  expect(gitExecutable('darwin', finderPath, withTools, () => '/Library/Developer/CommandLineTools')).toBe('git');
  // A Git ahead of the stub on PATH (Homebrew) needs no developer directory.
  const brew = (candidate: string): boolean => stubOnly(candidate) || candidate === '/opt/homebrew/bin/git';
  expect(gitExecutable('darwin', `/opt/homebrew/bin:${finderPath}`, brew, () => null)).toBe('git');
});

it('shows merge conflicts as conflicts, with a readable diff for every kind of conflict', async () => {
  // Conflicted files appeared as plain "Modified" (2.1.41 pass); both-added, modify/delete and
  // both-deleted conflicts have no HEAD or no working file, which a diff must survive.
  const root = path.join(approved, 'conflicts');
  await fs.mkdir(root, { recursive: true });
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.email', 'test@example.com');
  await git(root, 'config', 'user.name', 'CoS Test');
  // Files Git writes during the merge keep their committed endings on Windows runners too.
  await git(root, 'config', 'core.autocrlf', 'false');
  await fs.writeFile(path.join(root, 'both.txt'), 'base\n');
  await fs.writeFile(path.join(root, 'ours-deletes.txt'), 'base\n');
  await fs.writeFile(path.join(root, 'theirs-deletes.txt'), 'base\n');
  await fs.writeFile(path.join(root, 'clean.txt'), 'base\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'base');
  await git(root, 'checkout', '-b', 'side');
  await fs.writeFile(path.join(root, 'both.txt'), 'side\n');
  await fs.writeFile(path.join(root, 'added.txt'), 'side added\n');
  await fs.writeFile(path.join(root, 'ours-deletes.txt'), 'side change\n');
  await fs.rm(path.join(root, 'theirs-deletes.txt'));
  await git(root, 'add', '-A'); await git(root, 'commit', '-m', 'side');
  await git(root, 'checkout', 'main');
  await fs.writeFile(path.join(root, 'both.txt'), 'main\n');
  await fs.writeFile(path.join(root, 'added.txt'), 'main added\n');
  await fs.rm(path.join(root, 'ours-deletes.txt'));
  await fs.writeFile(path.join(root, 'theirs-deletes.txt'), 'main change\n');
  await fs.writeFile(path.join(root, 'clean.txt'), 'main only\n');
  await git(root, 'add', '-A'); await git(root, 'commit', '-m', 'main');
  await expect(git(root, 'merge', 'side')).rejects.toThrow();
  const { id } = await addProject(root);

  const snapshot = await readProjectGitSnapshot(id);
  const byPath = Object.fromEntries(snapshot.changes.map(change => [change.path, change.status]));
  expect(byPath).toMatchObject({ 'both.txt': 'C', 'added.txt': 'C', 'ours-deletes.txt': 'C', 'theirs-deletes.txt': 'C' });
  const both = await readProjectGitDiff(id, 'both.txt', undefined, snapshot.revision);
  expect(both).toMatchObject({ status: 'C', baseText: 'main\n' });
  expect(both.currentText).toContain('<<<<<<<');
  // Both added: no HEAD version before the merge's own commit on main? main has it, side has it.
  expect((await readProjectGitDiff(id, 'added.txt', undefined, snapshot.revision)).currentText).toContain('>>>>>>>');
  // Deleted on main, changed on side: HEAD has no file, the working tree has theirs.
  expect(await readProjectGitDiff(id, 'ours-deletes.txt', undefined, snapshot.revision)).toMatchObject({ baseText: '', currentText: 'side change\n' });
  // Changed on main, deleted on side: HEAD has it, the working tree keeps ours.
  expect(await readProjectGitDiff(id, 'theirs-deletes.txt', undefined, snapshot.revision)).toMatchObject({ baseText: 'main change\n', currentText: 'main change\n' });
});

it('reads the base, ours and theirs versions of a conflicted file, also from a project inside the repository', async () => {
  // Review showed only HEAD against the marker-filled file; the three versions Git keeps were not readable.
  const root = path.join(approved, 'stages');
  const app = path.join(root, 'app');
  await fs.mkdir(app, { recursive: true });
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.email', 'test@example.com');
  await git(root, 'config', 'user.name', 'CoS Test');
  await git(root, 'config', 'core.autocrlf', 'false');
  await fs.writeFile(path.join(app, 'both.txt'), 'base\n');
  await fs.writeFile(path.join(app, 'ours-deletes.txt'), 'base\n');
  await fs.writeFile(path.join(app, 'binary.bin'), Buffer.from([0, 1]));
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'base');
  await git(root, 'checkout', '-b', 'side');
  await fs.writeFile(path.join(app, 'both.txt'), 'side\n');
  await fs.writeFile(path.join(app, 'added.txt'), 'side added\n');
  await fs.writeFile(path.join(app, 'ours-deletes.txt'), 'side change\n');
  await fs.writeFile(path.join(app, 'binary.bin'), Buffer.from([0, 2]));
  await git(root, 'add', '-A'); await git(root, 'commit', '-m', 'side');
  await git(root, 'checkout', 'main');
  await fs.writeFile(path.join(app, 'both.txt'), 'main\n');
  await fs.writeFile(path.join(app, 'added.txt'), 'main added\n');
  await fs.rm(path.join(app, 'ours-deletes.txt'));
  await fs.writeFile(path.join(app, 'binary.bin'), Buffer.from([0, 3]));
  await git(root, 'add', '-A'); await git(root, 'commit', '-m', 'main');
  await expect(git(root, 'merge', 'side')).rejects.toThrow();
  const { id } = await addProject(app);
  const snapshot = await readProjectGitSnapshot(id);

  expect((await readProjectGitDiff(id, 'both.txt', undefined, snapshot.revision)).conflict)
    .toEqual({ base: 'base\n', ours: 'main\n', theirs: 'side\n' });
  // Added on both sides: there is no common base.
  expect((await readProjectGitDiff(id, 'added.txt', undefined, snapshot.revision)).conflict)
    .toEqual({ base: null, ours: 'main added\n', theirs: 'side added\n' });
  // Deleted on ours: no stage 2.
  expect((await readProjectGitDiff(id, 'ours-deletes.txt', undefined, snapshot.revision)).conflict)
    .toEqual({ base: 'base\n', ours: null, theirs: 'side change\n' });
  // A binary conflict keeps only the existing note, never invented text.
  expect((await readProjectGitDiff(id, 'binary.bin', undefined, snapshot.revision)).conflict).toBeUndefined();
  expect(getLog().map(entry => entry.message)).toContain('review: no three-way view for binary.bin: base is binary');
  // A side the index lists but whose object is gone is not "not in this version": the marker diff stays.
  const { stdout: theirsOid } = await exec('git', ['rev-parse', ':3:app/both.txt'], { cwd: root });
  await fs.rm(path.join(root, '.git', 'objects', theirsOid.trim().slice(0, 2), theirsOid.trim().slice(2)), { force: true });
  const damaged = await readProjectGitDiff(id, 'both.txt', undefined, (await readProjectGitSnapshot(id)).revision);
  expect(damaged.conflict).toBeUndefined();
  expect(damaged).toMatchObject({ baseText: 'main\n', currentText: expect.stringContaining('<<<<<<<') });
  expect(getLog().map(entry => entry.message)).toContain('review: no three-way view for both.txt: theirs could not be read');
});

it('shows a file renamed differently on both sides as conflicts, even with no working file left', async () => {
  const root = path.join(approved, 'renames');
  await fs.mkdir(root, { recursive: true });
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.email', 'test@example.com');
  await git(root, 'config', 'user.name', 'CoS Test');
  // Files Git writes during the merge keep their committed endings on Windows runners too.
  await git(root, 'config', 'core.autocrlf', 'false');
  await fs.writeFile(path.join(root, 'moved.txt'), 'shared body\n'.repeat(20));
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'base');
  await git(root, 'checkout', '-b', 'side'); await git(root, 'mv', 'moved.txt', 'side-name.txt'); await git(root, 'commit', '-m', 'side');
  await git(root, 'checkout', 'main'); await git(root, 'mv', 'moved.txt', 'main-name.txt'); await git(root, 'commit', '-m', 'main');
  await expect(git(root, 'merge', 'side')).rejects.toThrow();
  const { id } = await addProject(root);
  const snapshot = await readProjectGitSnapshot(id);
  const byPath = Object.fromEntries(snapshot.changes.map(change => [change.path, change.status]));
  expect(byPath['moved.txt']).toBe('C');
  // Deleted on both sides: no working file and no HEAD version, still a readable (empty) diff.
  expect(await readProjectGitDiff(id, 'moved.txt', undefined, snapshot.revision)).toMatchObject({ status: 'C', currentText: '' });
});

// CodeRabbit on #2323.
it.runIf(process.platform === 'linux')('keeps the next change when a renamed file\'s new name is not valid UTF-8', async () => {
  const { root, id } = await committedProject();
  await git(root, 'mv', 'old-name.ts', 'tmp-name.ts');
  await fs.rename(path.join(root, 'tmp-name.ts'), Buffer.concat([Buffer.from(root + '/bad-'), Buffer.from([0xe9]), Buffer.from('.ts')]));
  await git(root, 'add', '-A');
  await fs.writeFile(path.join(root, 'modified.ts'), 'export const value = 2;\n');
  const snapshot = await readProjectGitSnapshot(id);
  expect(snapshot.state).toBe('ready');
  expect(snapshot.changes.map(change => `${change.status}:${change.path}`)).toEqual(['M:modified.ts']);
});
it.runIf(process.platform === 'linux')('reports omitted names once per snapshot, and not again for a clean one', async () => {
  const { root, id } = await committedProject();
  const bad = Buffer.concat([Buffer.from(root + '/bad-'), Buffer.from([0xe9]), Buffer.from('.txt')]);
  await fs.writeFile(bad, 'x\n'); await git(root, 'add', '-A'); await git(root, 'commit', '-m', 'bad');
  await fs.appendFile(bad, 'more\n');
  const count = () => getLog().filter(entry => /not valid UTF-8/.test(entry.message)).length;
  const before = count();
  await readProjectGitSnapshot(id);
  expect(count() - before).toBe(1);
  await fs.writeFile(bad, 'x\n'); await readProjectGitSnapshot(id);
  expect(count() - before, 'a snapshot with no changes in the bad file says nothing').toBe(1);
});
it('keeps a leading byte-order mark in a file name of a branch comparison', async () => {
  const { root, id } = await committedProject();
  await git(root, 'branch', '-M', 'main');
  await git(root, 'checkout', '-qb', 'topic');
  await fs.writeFile(path.join(root, '\uFEFFnotes.txt'), 'x\n');
  await git(root, 'add', '-A'); await git(root, 'commit', '-m', 'bom');
  const snapshot = await readProjectGitSnapshot(id, 'refs/heads/main');
  expect(snapshot.state).toBe('ready');
  expect(snapshot.changes.map(change => change.path)).toEqual(['\uFEFFnotes.txt']);
});

it.runIf(process.platform === 'linux')('lists a rename from a name that is not valid UTF-8 as an addition, and marks the snapshot as incomplete', async () => {
  const { root, id } = await committedProject();
  const bad = Buffer.concat([Buffer.from(root + '/bad-'), Buffer.from([0xe9]), Buffer.from('.ts')]);
  await fs.writeFile(bad, 'export const renamed = 2;\n'); await git(root, 'add', '-A'); await git(root, 'commit', '-m', 'bad');
  await fs.rename(bad, path.join(root, 'renamed-ok.ts')); await git(root, 'add', '-A');
  await fs.writeFile(path.join(root, 'modified.ts'), 'export const value = 2;\n');
  const snapshot = await readProjectGitSnapshot(id);
  expect(snapshot.changes.map(change => `${change.status}:${change.path}:${change.previousPath ?? ''}`).sort()).toEqual(['A:renamed-ok.ts:', 'M:modified.ts:']);
  expect(snapshot.truncated, 'a name was left out, so the list is not complete').toBe(true);
});
