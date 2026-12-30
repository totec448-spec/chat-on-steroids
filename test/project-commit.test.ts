import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import {
  commitProjectChanges, createPullRequest, githubRepository, pushProject, readCommitState, setChangesBudgetForTests, setGhRunnerForTests, type GhRunner
} from '../src/main/project-commit.js';
import { addProject } from '../src/main/projects.js';
import { validateNewRoot } from '../src/main/sandbox.js';

// Each case drives real git processes (about 200 calls in this file). On the Windows runners one case took longer than the global
// 30 s limit twice on main (2026-12-11), and the retry then hit EBUSY on the first run's folder, so the file gets a 90 s limit.
vi.setConfig({ testTimeout: 90_000 });

const logged = vi.hoisted(() => [] as string[]);
vi.mock('../src/main/logger.js', async original => {
  const real = await original<typeof import('../src/main/logger.js')>();
  return { ...real, logInfo: (line: string) => { logged.push(line); real.logInfo(line); }, logWarn: (line: string) => { logged.push(line); real.logWarn(line); } };
});

// Lets a test make one Git command reject (a timeout, a spawn failure) instead of exiting non-zero.
const gitFault = vi.hoisted(() => ({ signal: false, stopped: true, reject: null as null | ((args: string[]) => boolean), rejectAfter: null as null | ((args: string[]) => boolean), before: null as null | ((cwd: string, args: string[]) => Promise<void>) }));
vi.mock('../src/main/project-git.js', async original => {
  const real = await original<typeof import('../src/main/project-git.js')>();
  return { ...real, runGit: async (cwd: string, args: string[], ...rest: unknown[]) => {
    await gitFault.before?.(cwd, args);
    if (gitFault.reject?.(args)) throw Object.assign(new Error('Git took too long to respond'), { gitStopped: gitFault.stopped });
    const result = await (real.runGit as (...all: unknown[]) => Promise<unknown>)(cwd, args, ...rest);
    if (gitFault.rejectAfter?.(args)) throw Object.assign(new Error('Git took too long to respond'), { gitStopped: gitFault.stopped });
    return gitFault.signal && args[0] === 'commit' ? { ...(result as object), code: -1 } : result;
  } };
});

const exec = promisify(execFile);
let directory: string;
let approved: string;

/** Git for the test repositories only: an inherited GIT_DIR or GIT_INDEX_FILE must not point it elsewhere. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/.test(key)));
  return (await exec('git', args, { cwd, windowsHide: true, env })).stdout.trim();
}

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-project-commit-'));
  approved = path.join(directory, 'approved');
  await fs.mkdir(approved, { recursive: true });
  approved = await validateNewRoot(approved, []);
  initConfigPath(directory);
  initDurableStore(directory);
  await saveConfig({ ...defaultConfig(), roots: [{ name: 'work', path: approved }] });
  setGhRunnerForTests(null);
  gitFault.reject = null;
  gitFault.rejectAfter = null;
  gitFault.before = null;
  gitFault.stopped = true;
  gitFault.signal = false;
});

afterEach(async () => {
  setGhRunnerForTests(null);
  resetDurableForTests();
  await fs.rm(directory, { recursive: true, force: true });
});

/** A project with one commit on main, pushed to a bare "origin" whose HEAD is main. */
async function project(options: { identity?: boolean; origin?: boolean; initial?: boolean } = {}): Promise<{ root: string; id: string; origin: string }> {
  const root = path.join(approved, 'project');
  const origin = path.join(directory, 'origin.git');
  await fs.mkdir(root, { recursive: true });
  await git(root, 'init', '-b', 'main');
  if (options.identity !== false) {
    await git(root, 'config', 'user.email', 'test@example.com');
    await git(root, 'config', 'user.name', 'CoS Test');
  }
  await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 1;\n');
  await fs.writeFile(path.join(root, 'gone.txt'), 'delete me\n');
  await fs.writeFile(path.join(root, 'other.ts'), 'export const other = 1;\n');
  await git(root, 'add', '.');
  if (options.initial !== false) await git(root, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-m', 'baseline');
  if (options.origin !== false) {
    await git(directory, 'init', '--bare', '-b', 'main', origin);
    await git(root, 'remote', 'add', 'origin', origin);
    await git(root, 'push', '-u', 'origin', 'main');
    await git(root, 'remote', 'set-head', 'origin', 'main');
  }
  const added = await addProject(root);
  return { root, id: added.id, origin };
}

async function change(root: string): Promise<void> {
  await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 2;\n');
  await fs.writeFile(path.join(root, 'new file.ts'), 'export const added = 1;\n');
  await fs.rm(path.join(root, 'gone.txt'));
  await fs.writeFile(path.join(root, 'other.ts'), 'export const other = 2;\n');
}

const revision = async (id: string) => (await readCommitState(id)).token;

/** A separate native plain commit, gated after Git's final pre-commit index re-read. */
async function gatedPlainCommit(root: string): Promise<{ reached: boolean; finish(): Promise<boolean> }> {
  const hooks = await fs.mkdtemp(path.join(directory, 'external-hooks-')), ready = path.join(hooks, 'ready'), release = path.join(hooks, 'release');
  const script = path.join(hooks, 'gate.cjs');
  await fs.writeFile(script, `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
    const deadline = Date.now() + 20000; const check = () => {
      if (fs.existsSync(${JSON.stringify(release)})) process.exit(0);
      if (Date.now() > deadline) process.exit(1); setTimeout(check, 10);
    }; check();`);
  await fs.writeFile(path.join(hooks, 'commit-msg'), `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
  let exited = false;
  const result = git(root, '-c', `core.hooksPath=${hooks}`, 'commit', '-m', 'Prepared plain commit')
    .then(() => true, () => false).finally(() => { exited = true; });
  const deadline = Date.now() + 10000;
  while (!exited && !await fs.access(ready).then(() => true, () => false)) {
    if (Date.now() > deadline) { await fs.writeFile(release, 'release'); await result; throw new Error('external commit did not prepare or exit'); }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return { reached: await fs.access(ready).then(() => true, () => false),
    finish: async () => { await fs.writeFile(release, 'release'); return result; } };
}

describe('commit', () => {
  it('commits exactly the chosen changes with the message as written, and leaves the others', async () => {
    const { root, id } = await project();
    await change(root);
    const result = await commitProjectChanges(id, {
      message: 'Raise kept to 2\n\nAlso adds a file and removes another.', paths: ['kept.ts', 'new file.ts', 'gone.txt'],
      expectedToken: await revision(id)
    });
    expect(result.branch).toBe('main');
    expect(result.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect(await git(root, 'log', '-1', '--format=%B')).toBe('Raise kept to 2\n\nAlso adds a file and removes another.');
    expect((await git(root, 'show', '--name-status', '--format=', 'HEAD')).split('\n').sort())
      .toEqual(['A\tnew file.ts', 'D\tgone.txt', 'M\tkept.ts']);
    expect(await git(root, 'status', '--porcelain')).toBe('M other.ts');
  });

  it('still reads same-tick changed bytes when copying the index for a commit', async () => {
    const { root, id } = await project();
    const file = path.join(root, 'kept.ts'), stamp = new Date(1_700_000_000_000);
    await fs.utimes(file, stamp, stamp);
    await git(root, 'add', 'kept.ts');
    await fs.utimes(path.join(root, '.git', 'index'), stamp, stamp);
    await fs.writeFile(file, 'export const kept = 2;\n');
    await fs.utimes(file, stamp, stamp);
    await commitProjectChanges(id, { message: 'Same tick', paths: ['kept.ts'], expectedToken: await revision(id) });
    expect(await git(root, 'show', 'HEAD:kept.ts')).toBe('export const kept = 2;');
  });

  it('leaves what the person staged by hand for other files alone', async () => {
    const { root, id } = await project();
    await change(root);
    await git(root, 'add', 'other.ts');
    await commitProjectChanges(id, { message: 'Only kept', paths: ['kept.ts'], expectedToken: await revision(id) });
    expect(await git(root, 'show', '--name-only', '--format=', 'HEAD')).toBe('kept.ts');
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('other.ts');
  });

  it.skipIf(process.platform === 'win32')('commits hook-formatted chosen bytes and preserves unrelated partial staging', async () => {
    const { root, id } = await project();
    await change(root);
    await git(root, 'add', 'other.ts');
    await fs.writeFile(path.join(root, 'other.ts'), 'export const other = 3;\n');
    await fs.writeFile(path.join(root, '.git', 'hooks', 'pre-commit'),
      '#!/bin/sh\nprintf "export const kept = 20;\\n" > kept.ts\ngit add -- kept.ts\n', { mode: 0o755 });
    await commitProjectChanges(id, { message: 'Formatted chosen file', paths: ['kept.ts'], expectedToken: await revision(id) });
    expect(await git(root, 'show', 'HEAD:kept.ts')).toBe('export const kept = 20;');
    expect(await git(root, 'show', ':kept.ts')).toBe('export const kept = 20;');
    expect(await fs.readFile(path.join(root, 'kept.ts'), 'utf8')).toBe('export const kept = 20;\n');
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('other.ts');
    expect(await git(root, 'show', ':other.ts')).toBe('export const other = 2;');
    expect(await fs.readFile(path.join(root, 'other.ts'), 'utf8')).toBe('export const other = 3;\n');
    await expect(fs.stat(path.join(root, '.git', 'index.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32')('runs a commit hook with Git messages in English under a non-English system language', async () => {
    const { root, id } = await project();
    await change(root);
    const seen = path.join(directory, 'hook-language');
    await fs.writeFile(path.join(root, '.git', 'hooks', 'pre-commit'),
      `#!/bin/sh\nprintf "%s|%s" "$LC_ALL" "$LANGUAGE" > "${seen}"\n`, { mode: 0o755 });
    const keys = ['LC_ALL', 'LC_MESSAGES', 'LANG', 'LANGUAGE'];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    delete process.env['LC_ALL']; delete process.env['LC_MESSAGES'];
    process.env['LANG'] = 'ru_RU.UTF-8';
    process.env['LANGUAGE'] = 'ru';
    try {
      await commitProjectChanges(id, { message: 'Language of the hook', paths: ['kept.ts'], expectedToken: await revision(id) });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(await fs.readFile(seen, 'utf8')).toBe('C|C');
  });

  it('preserves the sparse index and excluded directory when committing an included path', async () => {
    const { root, id } = await project();
    await fs.mkdir(path.join(root, 'included')); await fs.mkdir(path.join(root, 'excluded'));
    await fs.writeFile(path.join(root, 'included', 'a.txt'), 'one\n');
    await fs.writeFile(path.join(root, 'excluded', 'b.txt'), 'hidden\n');
    await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Sparse fixture');
    await git(root, 'sparse-checkout', 'set', '--cone', '--sparse-index', 'included');
    expect(await git(root, 'config', '--bool', 'index.sparse')).toBe('true');
    expect(await git(root, 'ls-files', '--sparse')).toContain('excluded/');
    await fs.writeFile(path.join(root, 'included', 'a.txt'), 'two\n');
    await fs.writeFile(path.join(root, 'other.ts'), 'export const other = 2;\n');
    await git(root, 'add', 'other.ts');
    await fs.writeFile(path.join(root, 'other.ts'), 'export const other = 3;\n');
    await commitProjectChanges(id, { message: 'Sparse selected path', paths: ['included/a.txt'], expectedToken: await revision(id) });
    expect(await git(root, 'show', 'HEAD:included/a.txt')).toBe('two');
    expect(await git(root, 'config', '--bool', 'index.sparse')).toBe('true');
    expect(await git(root, 'ls-files', '--sparse')).toContain('excluded/');
    await expect(fs.stat(path.join(root, 'excluded'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await git(root, 'show', ':other.ts')).toBe('export const other = 2;');
    expect(await fs.readFile(path.join(root, 'other.ts'), 'utf8')).toBe('export const other = 3;\n');
    await expect(fs.stat(path.join(root, '.git', 'index.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves split-index storage and unrelated partial staging after commit', async () => {
    const { root, id } = await project();
    await git(root, 'config', 'core.splitIndex', 'true');
    await git(root, 'update-index', '--split-index');
    expect(await git(root, 'rev-parse', '--shared-index-path')).not.toBe('');
    await change(root);
    await git(root, 'add', 'other.ts');
    await fs.writeFile(path.join(root, 'other.ts'), 'export const other = 3;\n');
    await commitProjectChanges(id, { message: 'Split selected path', paths: ['kept.ts'], expectedToken: await revision(id) });
    expect(await git(root, 'show', 'HEAD:kept.ts')).toBe('export const kept = 2;');
    expect(await git(root, 'config', '--bool', 'core.splitIndex')).toBe('true');
    const shared = await git(root, 'rev-parse', '--shared-index-path');
    expect(shared).not.toBe('');
    expect((await fs.stat(path.resolve(root, shared))).size).toBeGreaterThan(0);
    expect(await git(root, 'show', ':other.ts')).toBe('export const other = 2;');
    expect(await fs.readFile(path.join(root, 'other.ts'), 'utf8')).toBe('export const other = 3;\n');
    await expect(fs.stat(path.join(root, '.git', 'index.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32')('keeps a refusing split index byte-identical with shared-base expiry enabled', async () => {
    const { root, id } = await project();
    await change(root);
    await git(root, 'add', 'other.ts');
    await git(root, 'config', 'core.splitIndex', 'true');
    await git(root, 'config', 'splitIndex.sharedIndexExpire', 'now');
    await git(root, 'update-index', '--split-index');
    const shared = path.resolve(root, await git(root, 'rev-parse', '--shared-index-path'));
    await fs.utimes(shared, new Date(1000), new Date(1000));
    const original = await fs.readFile(path.join(root, '.git', 'index'));
    await fs.writeFile(path.join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await expect(commitProjectChanges(id, { message: 'Refused split', paths: ['kept.ts'], expectedToken: await revision(id) }))
      .rejects.toThrow('Git did not commit');
    expect(await fs.readFile(path.join(root, '.git', 'index'))).toEqual(original);
    expect((await fs.stat(shared)).size).toBeGreaterThan(0);
    expect(await git(root, 'config', 'splitIndex.sharedIndexExpire')).toBe('now');
    expect(await git(root, 'show', ':other.ts')).toBe('export const other = 2;');
    await expect(fs.stat(path.join(root, '.git', 'index.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses when the changes moved on since they were shown', async () => {
    const { root, id } = await project();
    await change(root);
    const seen = await revision(id);
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 3;\n');
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], expectedToken: seen }))
      .rejects.toThrow('The changes changed. Review them again before committing.');
    expect(await git(root, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it.each([
    [{ message: '  ', paths: ['kept.ts'] }, 'Write a commit message.'],
    [{ message: 'x', paths: [] }, 'Choose at least one file to commit.'],
    [{ message: 'x', paths: ['not-changed.ts'] }, 'Choose at least one file to commit.']
  ])('refuses a commit that has nothing to say or nothing to commit: %o', async (request, error) => {
    const { root, id } = await project();
    await change(root);
    await expect(commitProjectChanges(id, { ...request, expectedToken: await revision(id) })).rejects.toThrow(error);
  });

  it('says plainly when Git does not know who is committing', async () => {
    const home = path.join(directory, 'home');
    await fs.mkdir(home);
    const { root, id } = await project({ identity: false });
    // macOS and some Linux setups guess an identity from the host name; this repository must not.
    await git(root, 'config', 'user.useConfigOnly', 'true');
    await change(root);
    const previous = { HOME: process.env['HOME'], XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'], USERPROFILE: process.env['USERPROFILE'] };
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home, USERPROFILE: home });
    try {
      await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], expectedToken: await revision(id) }))
        .rejects.toThrow('Git does not know your name and email yet.');
    } finally {
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  });

  it('commits a rename staged with git mv, old and new path together', async () => {
    const { root, id } = await project();
    await git(root, 'mv', 'kept.ts', 'renamed.ts');
    const state = await readCommitState(id);
    expect(state.changes).toEqual([expect.objectContaining({ path: 'renamed.ts', previousPath: 'kept.ts' })]);
    await commitProjectChanges(id, { message: 'Rename kept', paths: ['renamed.ts'], expectedToken: state.token });
    expect(await git(root, 'ls-tree', '--name-only', 'HEAD')).toBe('gone.txt\nother.ts\nrenamed.ts');
    expect(await git(root, 'status', '--porcelain')).toBe('');
  });

  it.skipIf(process.platform === 'win32')('gives back exactly what was staged by hand when a hook stops the commit', async () => {
    const { root, id } = await project();
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 2;\n');
    await git(root, 'add', 'kept.ts');
    // Staged: one version; in the folder: a newer one. Only the staged one was the person's choice.
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 3;\n');
    const original = await fs.readFile(path.join(root, '.git', 'index'));
    await fs.writeFile(path.join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], expectedToken: await revision(id) })).rejects.toThrow('Git did not commit');
    expect(await fs.readFile(path.join(root, '.git', 'index'))).toEqual(original);
    await expect(fs.stat(path.join(root, '.git', 'index.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await git(root, 'show', ':kept.ts')).toBe('export const kept = 2;');
    expect(await fs.readFile(path.join(root, 'kept.ts'), 'utf8')).toBe('export const kept = 3;\n');
  });

  it('keeps a busy Git index and the attempt branch until the competing operation releases its lock', async () => {
    const { root, id } = await project();
    await change(root);
    const token = await revision(id);
    // Another Git program holds the index.
    await fs.writeFile(path.join(root, '.git', 'index.lock'), '');
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], newBranch: 'stuck', expectedToken: token })).rejects.toThrow('Another Git operation');
    expect(await fs.readFile(path.join(root, '.git', 'index.lock'), 'utf8')).toBe('');
    await fs.rm(path.join(root, '.git', 'index.lock'));
    expect(await git(root, 'branch', '--show-current')).toBe('stuck');
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('baseline');
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('');
    await commitProjectChanges(id, { message: 'Retry after lock', paths: ['kept.ts'], expectedToken: await revision(id) });
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Retry after lock');
  });

  it.skipIf(process.platform === 'win32')('shows what a pre-commit hook printed when it stops the commit', async () => {
    const { root, id } = await project();
    await change(root);
    const hook = path.join(root, '.git', 'hooks', 'pre-commit');
    await fs.writeFile(hook, '#!/bin/sh\necho "lint: kept.ts has 1 problem" >&2\nexit 1\n', { mode: 0o755 });
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], expectedToken: await revision(id) }))
      .rejects.toThrow(/lint: kept\.ts has 1 problem/);
    expect(await git(root, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('commits on a new branch when asked, and refuses a bad or taken name', async () => {
    const { root, id } = await project();
    await change(root);
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], newBranch: 'bad name..', expectedToken: await revision(id) }))
      .rejects.toThrow('That branch name is not allowed.');
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], newBranch: 'main', expectedToken: await revision(id) }))
      .rejects.toThrow('A branch with that name already exists.');
    const result = await commitProjectChanges(id, { message: 'Raise kept', paths: ['kept.ts'], newBranch: 'raise-kept', expectedToken: await revision(id) });
    expect(result.branch).toBe('raise-kept');
    expect(await git(root, 'branch', '--show-current')).toBe('raise-kept');
    expect(await git(root, 'log', '-1', '--format=%s', 'main')).toBe('baseline');
  });

  it('refuses while a merge is in progress, where Git cannot commit a choice of files', async () => {
    const { root, id } = await project();
    await git(root, 'checkout', '-q', '-b', 'side');
    await fs.writeFile(path.join(root, 'other.ts'), 'side\n');
    await git(root, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qam', 'side');
    await git(root, 'checkout', '-q', 'main');
    await fs.writeFile(path.join(root, 'other.ts'), 'main\n');
    await git(root, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qam', 'main');
    await git(root, 'merge', 'side').catch(() => undefined);
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 9;\n');
    const state = await readCommitState(id);
    await expect(commitProjectChanges(id, { message: 'x', paths: ['other.ts'], expectedToken: state.token })).rejects.toThrow('Resolve the conflicts first, then commit.');
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], expectedToken: state.token }))
      .rejects.toThrow('A merge is in progress. Finish it in a terminal or your Git tool, then commit here.');
  });

  it('writes one log line for each refusal, the sentence only, never a file name', async () => {
    const { root, id } = await project();
    await change(root);
    logged.length = 0;
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], expectedToken: 'b'.repeat(64) })).rejects.toThrow('The changes changed');
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], newBranch: 'bad..name', expectedToken: await revision(id) })).rejects.toThrow('That branch name is not allowed.');
    await expect(createPullRequest(id, { title: 't', body: 'b' })).rejects.toThrow('This repository is not on GitHub.');
    expect(logged).toEqual([
      'git commit: refused (The changes changed. Review them again before committing.)',
      'git commit: refused (That branch name is not allowed.)',
      'pull request: refused (This repository is not on GitHub. Open the pull request on its own site.)'
    ]);
  });

  it.skipIf(process.platform === 'win32')('puts a detached HEAD back where it was when the commit on a new branch is refused', async () => {
    const { root, id } = await project();
    await git(root, 'checkout', '--detach');
    const start = await git(root, 'rev-parse', 'HEAD');
    await change(root);
    await fs.writeFile(path.join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], newBranch: 'try-it', expectedToken: await revision(id) })).rejects.toThrow('Git did not commit');
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(start);
    await expect(git(root, 'symbolic-ref', '-q', 'HEAD')).rejects.toThrow();
    expect(await git(root, 'branch', '--list', 'try-it')).toBe('');
  });

  it.each(['branch', 'detached'] as const)('keeps a committed new branch after a late Git failure (started on %s)', async start => {
    const { root, id } = await project();
    if (start === 'detached') await git(root, 'checkout', '--detach');
    await change(root);
    gitFault.rejectAfter = args => args[0] === 'commit';
    await expect(commitProjectChanges(id, { message: 'Already committed', paths: ['kept.ts'], newBranch: 'keep-commit', expectedToken: await revision(id) }))
      .rejects.toThrow('Git took too long to respond');
    gitFault.rejectAfter = null;
    expect(await git(root, 'branch', '--show-current')).toBe('keep-commit');
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Already committed');
    expect(await git(root, 'show', 'HEAD:kept.ts')).toBe('export const kept = 2;');
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('');
    expect(logged).toContain('git commit: kept the accepted commit and published its private index after a late failure');
  });

  it('retains a same-commit branch selected by another writer when our branch launch fails', async () => {
    const { root, id } = await project();
    await change(root);
    gitFault.before = async (_cwd, args) => {
      if (args[0] !== 'switch' || args[1] !== '-c') return;
      await git(root, 'switch', '-c', 'foreign-creation');
      throw Object.assign(new Error('Git could not launch'), { code: 'ENOENT', gitStopped: true });
    };
    await expect(commitProjectChanges(id, { message: 'Not launched', paths: ['kept.ts'], newBranch: 'foreign-creation', expectedToken: await revision(id) }))
      .rejects.toThrow('Git could not launch');
    gitFault.before = null;
    expect(await git(root, 'branch', '--show-current')).toBe('foreign-creation');
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('baseline');
  });

  it('refuses a changed branch identity observed when admitting the private index', async () => {
    const { root, id } = await project();
    await change(root);
    await git(root, 'branch', 'feature');
    const open = fs.open.bind(fs), lock = path.join(root, '.git', 'index.lock');
    let changed = false;
    const fault = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (!changed && String(args[0]) === lock && args[1] === 'wx') { changed = true; await git(root, 'switch', 'feature'); }
      return open(...args);
    });
    try {
      await expect(commitProjectChanges(id, { message: 'Wrong branch refused', paths: ['kept.ts'], expectedToken: await revision(id) }))
        .rejects.toThrow('The changes changed');
    } finally { fault.mockRestore(); }
    expect(changed).toBe(true);
    expect(await git(root, 'branch', '--show-current')).toBe('feature');
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('baseline');
    await fs.unlink(lock); // No commit was attempted; preserve the original index.
  });

  it.each([true, false])('does not substitute a later tip for its reported commit (reflogs: %s)', async reflogs => {
    const { root, id } = await project();
    if (!reflogs) { await git(root, 'config', 'core.logAllRefUpdates', 'false'); await fs.rm(path.join(root, '.git', 'logs'), { recursive: true }); }
    const tree = await git(root, 'rev-parse', 'HEAD^{tree}');
    await change(root);
    let completed = false;
    gitFault.rejectAfter = args => { if (args[0] === 'commit') completed = true; return false; };
    gitFault.before = async (_cwd, args) => {
      if (!completed || args[0] !== 'symbolic-ref') return;
      gitFault.before = null;
      const own = await git(root, 'rev-parse', 'HEAD');
      const other = await git(root, 'commit-tree', tree, '-p', own, '-m', 'Later tip');
      await git(root, 'update-ref', 'refs/heads/main', other, own);
    };
    await expect(commitProjectChanges(id, { message: 'Own commit', paths: ['kept.ts'], expectedToken: await revision(id) }))
      .rejects.toThrow('Git state needs recovery');
    gitFault.rejectAfter = null;
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Later tip');
    expect(await git(root, 'log', '-1', '--format=%s', 'HEAD^')).toBe('Own commit');
    expect((await fs.stat(path.join(root, '.git', 'index.lock'))).size).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === 'win32')('reports directory-sync failure after publication without claiming index.lock remains', async () => {
    const { root, id } = await project();
    await change(root);
    const open = fs.open.bind(fs);
    let synced = false;
    const fault = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]) === path.join(root, '.git')) {
        handle.sync = async () => { synced = true; throw Object.assign(new Error('directory sync refused'), { code: 'EIO' }); };
      }
      return handle;
    });
    try {
      await expect(commitProjectChanges(id, { message: 'Published before sync', paths: ['kept.ts'], expectedToken: await revision(id) }))
        .rejects.toThrow('Git committed, but a later step failed');
    } finally { fault.mockRestore(); }
    expect(synced).toBe(true);
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Published before sync');
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('');
    await expect(fs.stat(path.join(root, '.git', 'index.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not undo a successful commit when an external soft reset returns HEAD to its starting position', async () => {
    const { root, id } = await project();
    const start = await git(root, 'rev-parse', 'HEAD');
    await change(root);
    let completed = false;
    gitFault.rejectAfter = args => { if (args[0] === 'commit') completed = true; return false; };
    gitFault.before = async (_cwd, args) => {
      if (!completed || args[0] !== 'symbolic-ref') return;
      gitFault.before = null;
      await git(root, 'reset', '--soft', start);
    };
    await expect(commitProjectChanges(id, { message: 'Accepted before reset', paths: ['kept.ts'], newBranch: 'keep-reset', expectedToken: await revision(id) }))
      .rejects.toThrow('Git state needs recovery');
    gitFault.rejectAfter = null;
    expect(await git(root, 'branch', '--show-current')).toBe('keep-reset');
    expect(await git(root, 'reflog', '--format=%gs')).toContain('Accepted before reset');
    expect((await fs.stat(path.join(root, '.git', 'index.lock'))).size).toBeGreaterThan(0);
  });

  it('does not rewind the index after a committed existing-branch operation reports a late failure', async () => {
    const { root, id } = await project();
    await change(root);
    await git(root, 'add', 'other.ts');
    await fs.writeFile(path.join(root, 'other.ts'), 'export const other = 3;\n');
    gitFault.rejectAfter = args => args[0] === 'commit';
    await expect(commitProjectChanges(id, { message: 'Already committed', paths: ['kept.ts'], expectedToken: await revision(id) }))
      .rejects.toThrow('Git took too long to respond');
    gitFault.rejectAfter = null;
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Already committed');
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('other.ts');
    expect(await git(root, 'show', ':other.ts')).toBe('export const other = 2;');
    expect(await fs.readFile(path.join(root, 'other.ts'), 'utf8')).toBe('export const other = 3;\n');
  });

  it('keeps the branch and index when the failed operation outcome cannot be verified', async () => {
    const { root, id } = await project();
    await change(root);
    gitFault.rejectAfter = args => {
      if (args[0] !== 'commit') return false;
      gitFault.reject = read => read[0] === 'rev-parse' || read[0] === 'symbolic-ref';
      return true;
    };
    await expect(commitProjectChanges(id, { message: 'Unverified outcome', paths: ['kept.ts'], newBranch: 'keep-unknown', expectedToken: await revision(id) }))
      .rejects.toThrow('Git state needs recovery');
    gitFault.reject = null; gitFault.rejectAfter = null;
    expect(await git(root, 'branch', '--show-current')).toBe('keep-unknown');
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Unverified outcome');
    expect(await git(root, 'show', ':kept.ts')).toBe('export const kept = 1;');
    // Both native indexes survive for explicit recovery; do not guess and replace one.
    expect(await fs.stat(path.join(root, '.git', 'index.lock'))).toMatchObject({ size: expect.any(Number) });
    await fs.rename(path.join(root, '.git', 'index.lock'), path.join(root, '.git', 'index'));
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('distinguishes an unborn branch from an unreadable HEAD when rolling back or retaining its first commit', async () => {
    const { root, id } = await project({ initial: false, origin: false });
    const before = await git(root, 'diff', '--cached', '--name-only');
    gitFault.reject = args => args[0] === 'commit';
    await expect(commitProjectChanges(id, { message: 'First commit', paths: ['kept.ts'], expectedToken: await revision(id) }))
      .rejects.toThrow('Git took too long to respond');
    gitFault.reject = null;
    expect(await git(root, 'branch', '--show-current')).toBe('main');
    await expect(git(root, 'rev-parse', '--verify', 'HEAD')).rejects.toThrow();
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe(before);
    gitFault.rejectAfter = args => args[0] === 'commit';
    await expect(commitProjectChanges(id, { message: 'First commit', paths: ['kept.ts'], expectedToken: await revision(id) }))
      .rejects.toThrow('Git took too long to respond');
    gitFault.rejectAfter = null;
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('First commit');
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('gone.txt\nother.ts');
  });

  it('does not delete a new branch that advanced after the rollback position check', async () => {
    const { root, id } = await project();
    await change(root);
    const initial = await git(root, 'rev-parse', 'HEAD');
    const tree = await git(root, 'rev-parse', 'HEAD^{tree}');
    gitFault.reject = args => args[0] === 'commit';
    gitFault.before = async (_cwd, args) => {
      if (!args.includes('branch') || !args.includes('-d')) return;
      const advanced = await git(root, 'commit-tree', tree, '-p', initial, '-m', 'Concurrent commit');
      await git(root, 'update-ref', 'refs/heads/keep-race', advanced, initial);
    };
    await expect(commitProjectChanges(id, { message: 'Refused', paths: ['kept.ts'], newBranch: 'keep-race', expectedToken: await revision(id) }))
      .rejects.toThrow('Git took too long to respond');
    gitFault.reject = null; gitFault.before = null;
    expect(await git(root, 'log', '-1', '--format=%s', 'keep-race')).toBe('Concurrent commit');
    expect(await git(root, 'branch', '--show-current')).toBe('main');
  });

  it('removes the refused new branch and inherited tracking config even when its upstream is behind', async () => {
    const { root, id } = await project();
    await git(root, 'config', 'branch.autoSetupMerge', 'inherit');
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 2;\n');
    await git(root, 'commit', '-am', 'Local ahead');
    await change(root);
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 3;\n');
    gitFault.reject = args => args[0] === 'commit';
    await expect(commitProjectChanges(id, { message: 'Refused', paths: ['kept.ts'], newBranch: 'discard-attempt', expectedToken: await revision(id) }))
      .rejects.toThrow('Git took too long to respond');
    gitFault.reject = null;
    expect(await git(root, 'branch', '--list', 'discard-attempt')).toBe('');
    await expect(git(root, 'config', '--get', 'branch.discard-attempt.remote')).rejects.toThrow();
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Local ahead');
  });

  it('keeps a committed branch that appeared while Git was creating the requested branch', async () => {
    const { root, id } = await project();
    await change(root);
    const initial = await git(root, 'rev-parse', 'HEAD');
    const tree = await git(root, 'rev-parse', 'HEAD^{tree}');
    gitFault.before = async (_cwd, args) => {
      if (args[0] !== 'switch') return;
      const advanced = await git(root, 'commit-tree', tree, '-p', initial, '-m', 'Concurrent creation');
      await git(root, 'update-ref', 'refs/heads/keep-created', advanced);
    };
    await expect(commitProjectChanges(id, { message: 'Refused', paths: ['kept.ts'], newBranch: 'keep-created', expectedToken: await revision(id) }))
      .rejects.toThrow('Git could not create the branch');
    gitFault.before = null;
    expect(await git(root, 'log', '-1', '--format=%s', 'keep-created')).toBe('Concurrent creation');
    expect(await git(root, 'branch', '--show-current')).toBe('main');
  });

  it.skipIf(process.platform === 'win32')('does not undo a plain commit started during the failed app attempt', async () => {
    const { root, id } = await project();
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 2;\n');
    await git(root, 'add', 'kept.ts');
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 3;\n');
    let external: Awaited<ReturnType<typeof gatedPlainCommit>> | undefined, externalWon: boolean | undefined;
    gitFault.before = async (_cwd, args) => { if (args[0] === 'commit') external = await gatedPlainCommit(root); };
    gitFault.reject = args => args[0] === 'commit';
    try {
      await expect(commitProjectChanges(id, { message: 'Refused', paths: ['kept.ts'], expectedToken: await revision(id) }))
        .rejects.toThrow('Git took too long to respond');
    } finally {
      gitFault.reject = null; gitFault.before = null;
      externalWon = await external?.finish();
    }
    expect(external).toBeDefined();
    // Old rollback restored v2 while this commit accepted v3. The private-index
    // design instead excludes a new writer here; the next test covers a prior one.
    expect(await git(root, 'show', ':kept.ts')).toBe(externalWon
      ? await git(root, 'show', 'HEAD:kept.ts') : 'export const kept = 2;');
    expect(await fs.readFile(path.join(root, 'kept.ts'), 'utf8')).toBe('export const kept = 3;\n');
    await expect(fs.stat(path.join(root, '.git', 'index.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32')('keeps the index consistent when a plain commit was prepared before the app acquires its lock', async () => {
    const { root, id } = await project();
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 2;\n');
    await git(root, 'add', 'kept.ts');
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 3;\n');
    const token = await revision(id), external = await gatedPlainCommit(root);
    let externalWon = false;
    try {
      expect(external.reached).toBe(true); // A rejected/ungated child cannot pass.
      await expect(fs.stat(path.join(root, '.git', 'index.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
      gitFault.reject = args => args[0] === 'commit';
      await expect(commitProjectChanges(id, { message: 'Refused', paths: ['kept.ts'], expectedToken: token }))
        .rejects.toThrow('Git took too long to respond');
    } finally { gitFault.reject = null; externalWon = await external.finish(); }
    expect(externalWon).toBe(true); // Require the already-prepared commit to advance HEAD.
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Prepared plain commit');
    expect(await git(root, 'show', ':kept.ts')).toBe(await git(root, 'show', 'HEAD:kept.ts'));
    expect(await git(root, 'show', 'HEAD:kept.ts')).toBe('export const kept = 2;');
    expect(await fs.readFile(path.join(root, 'kept.ts'), 'utf8')).toBe('export const kept = 3;\n');
  });

  it('does not dereference a symbolic replacement during branch cleanup', async () => {
    const { root, id } = await project();
    await change(root);
    const initial = await git(root, 'rev-parse', 'main');
    gitFault.reject = args => args[0] === 'commit';
    gitFault.before = async (_cwd, args) => {
      if (!(args[0] === 'update-ref' && args[1] === '-d') && !(args.includes('branch') && args.includes('-d'))) return;
      await git(root, 'symbolic-ref', 'refs/heads/keep-symbolic', 'refs/heads/main');
    };
    await expect(commitProjectChanges(id, { message: 'Refused', paths: ['kept.ts'], newBranch: 'keep-symbolic', expectedToken: await revision(id) }))
      .rejects.toThrow('Git took too long to respond');
    gitFault.reject = null; gitFault.before = null;
    expect(await git(root, 'rev-parse', '--verify', 'refs/heads/main')).toBe(initial);
  });

  it('keeps a same-commit branch owned by a worktree that wins branch creation', async () => {
    const { root, id } = await project();
    await change(root);
    const other = path.join(approved, 'other-worktree');
    gitFault.before = async (_cwd, args) => {
      if (args[0] !== 'switch') return;
      await git(root, 'worktree', 'add', '-b', 'keep-worktree', other, 'HEAD');
    };
    await expect(commitProjectChanges(id, { message: 'Refused', paths: ['kept.ts'], newBranch: 'keep-worktree', expectedToken: await revision(id) }))
      .rejects.toThrow('Git could not create the branch');
    gitFault.before = null;
    expect(await git(root, 'rev-parse', '--verify', 'refs/heads/keep-worktree')).toBe(await git(root, 'rev-parse', 'HEAD'));
    expect(await git(root, 'worktree', 'list', '--porcelain')).toContain('branch refs/heads/keep-worktree');
  });

  it('keeps both indexes after accepted-commit publication fails, then permits explicit recovery and retry', async () => {
    const { root, id } = await project();
    await change(root);
    const rename = fs.rename.bind(fs), lockPath = path.join(root, '.git', 'index.lock');
    const fault = vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
      if (String(args[0]) === lockPath) throw Object.assign(new Error('publication refused'), { code: 'EIO' });
      return rename(...args);
    });
    try {
      await expect(commitProjectChanges(id, { message: 'Accepted', paths: ['kept.ts'], expectedToken: await revision(id) }))
        .rejects.toThrow('Git state needs recovery');
    } finally { fault.mockRestore(); }
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Accepted');
    expect(await git(root, 'show', ':kept.ts')).toBe('export const kept = 1;');
    await fs.rename(lockPath, path.join(root, '.git', 'index'));
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('');
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 3;\n');
    await commitProjectChanges(id, { message: 'Retry', paths: ['kept.ts'], expectedToken: await revision(id) });
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Retry');
  });

  it('keeps both indexes and permits recovery when private-index discard is refused', async () => {
    const { root, id } = await project();
    await change(root);
    const index = path.join(root, '.git', 'index'), lock = `${index}.lock`, original = await fs.readFile(index);
    const unlink = fs.unlink.bind(fs), fault = vi.spyOn(fs, 'unlink').mockImplementation(async file => {
      if (String(file) === lock) throw Object.assign(new Error('discard refused'), { code: 'EACCES' });
      return unlink(file);
    });
    gitFault.reject = args => args[0] === 'commit';
    try {
      await expect(commitProjectChanges(id, { message: 'Refused', paths: ['kept.ts'], expectedToken: await revision(id) }))
        .rejects.toThrow('Git state needs recovery');
    } finally { fault.mockRestore(); gitFault.reject = null; }
    expect(await fs.readFile(index)).toEqual(original);
    expect((await fs.stat(lock)).size).toBeGreaterThan(0);
    await fs.unlink(lock); // This attempt was definitely unaccepted; keep the original staging.
    await commitProjectChanges(id, { message: 'Retry', paths: ['kept.ts'], expectedToken: await revision(id) });
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Retry');
  });

  it('respects disabled reflogs, succeeding normally but retaining both indexes on an unverified late error', async () => {
    const { root, id } = await project();
    await git(root, 'config', 'core.logAllRefUpdates', 'false');
    await fs.rm(path.join(root, '.git', 'logs'), { recursive: true });
    await change(root);
    await commitProjectChanges(id, { message: 'No receipt needed', paths: ['kept.ts'], expectedToken: await revision(id) });
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 3;\n');
    gitFault.rejectAfter = args => args[0] === 'commit';
    await expect(commitProjectChanges(id, { message: 'No receipt available', paths: ['kept.ts'], expectedToken: await revision(id) }))
      .rejects.toThrow('Git state needs recovery');
    gitFault.rejectAfter = null;
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('No receipt available');
    expect(await git(root, 'show', ':kept.ts')).toBe('export const kept = 2;');
    await expect(fs.stat(path.join(root, '.git', 'logs'))).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.rename(path.join(root, '.git', 'index.lock'), path.join(root, '.git', 'index'));
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('keeps recovery state when Git closes with a signal instead of an exit status', async () => {
    const { root, id } = await project();
    await change(root);
    gitFault.signal = true;
    await expect(commitProjectChanges(id, { message: 'Accepted before signal', paths: ['kept.ts'], expectedToken: await revision(id) }))
      .rejects.toThrow('Git state needs recovery');
    gitFault.signal = false;
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Accepted before signal');
    expect(await git(root, 'show', ':kept.ts')).toBe('export const kept = 1;');
    await fs.rename(path.join(root, '.git', 'index.lock'), path.join(root, '.git', 'index'));
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('retains the prepared index and branch when Git has not confirmed it stopped', async () => {
    const { root, id } = await project();
    await change(root);
    gitFault.stopped = false;
    gitFault.reject = args => args[0] === 'commit';
    await expect(commitProjectChanges(id, { message: 'Unknown stop', paths: ['kept.ts'], newBranch: 'keep-active', expectedToken: await revision(id) }))
      .rejects.toThrow('Git state needs recovery');
    gitFault.reject = null; gitFault.stopped = true;
    expect(await git(root, 'branch', '--show-current')).toBe('keep-active');
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('baseline');
    expect(await git(root, 'show', ':kept.ts')).toBe('export const kept = 1;');
    expect((await fs.stat(path.join(root, '.git', 'index.lock'))).size).toBeGreaterThan(0);
    // The synthetic writer never started. Explicitly discard its prepared copy.
    await fs.unlink(path.join(root, '.git', 'index.lock'));
    await commitProjectChanges(id, { message: 'Retry', paths: ['kept.ts'], expectedToken: await revision(id) });
    expect(await git(root, 'log', '-1', '--format=%s')).toBe('Retry');
  });

  it.each([false, true])('initializes a missing real index privately and leaves it absent on refusal (split: %s)', async split => {
    const { root, id } = await project({ initial: false, origin: false });
    if (split) await git(root, 'config', 'core.splitIndex', 'true');
    await fs.rm(path.join(root, '.git', 'index'));
    gitFault.reject = args => args[0] === 'commit';
    await expect(commitProjectChanges(id, { message: 'Refused', paths: ['kept.ts'], expectedToken: await revision(id) }))
      .rejects.toThrow('Git took too long to respond');
    gitFault.reject = null;
    await expect(fs.stat(path.join(root, '.git', 'index'))).rejects.toMatchObject({ code: 'ENOENT' });
    await commitProjectChanges(id, { message: 'First', paths: ['kept.ts'], expectedToken: await revision(id) });
    expect(await git(root, 'show', '--name-only', '--format=', 'HEAD')).toBe('kept.ts');
    if (split) expect(await git(root, 'rev-parse', '--shared-index-path')).not.toBe('');
  });

  it('locks and restores the linked worktree index without changing the main worktree index', async () => {
    const { root } = await project();
    const linked = path.join(approved, 'linked-worktree');
    await git(root, 'worktree', 'add', '-b', 'linked', linked, 'HEAD');
    const id = (await addProject(linked)).id;
    await fs.writeFile(path.join(linked, 'kept.ts'), 'export const kept = 2;\n');
    gitFault.reject = args => args[0] === 'commit';
    await expect(commitProjectChanges(id, { message: 'Refused', paths: ['kept.ts'], expectedToken: await revision(id) }))
      .rejects.toThrow('Git took too long to respond');
    gitFault.reject = null;
    expect(await git(linked, 'diff', '--cached', '--name-only')).toBe('');
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('');
    expect(await fs.readFile(path.join(linked, 'kept.ts'), 'utf8')).toBe('export const kept = 2;\n');
  });

  it('puts everything back when a Git command fails to finish, not only when it says no', async () => {
    const { root, id } = await project();
    await change(root);
    const token = await revision(id);
    gitFault.reject = args => args[0] === 'commit';
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], newBranch: 'slow', expectedToken: token })).rejects.toThrow('Git took too long to respond');
    gitFault.reject = null;
    expect(await git(root, 'branch', '--show-current')).toBe('main');
    expect(await git(root, 'branch', '--list', 'slow')).toBe('');
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('retains an unconfirmed branch creation, permits retry, and never removes a pre-existing branch', async () => {
    const { root, id } = await project();
    await change(root);
    gitFault.rejectAfter = args => args[0] === 'switch' && args[1] === '-c';
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], newBranch: 'half-made', expectedToken: await revision(id) })).rejects.toThrow('Git took too long to respond');
    gitFault.rejectAfter = null;
    expect(await git(root, 'branch', '--show-current')).toBe('half-made');
    expect(await git(root, 'branch', '--list', 'half-made')).toContain('half-made');
    await commitProjectChanges(id, { message: 'Retry unconfirmed branch', paths: ['kept.ts'], expectedToken: await revision(id) });
    // A branch that already existed is refused and left alone.
    await fs.writeFile(path.join(root, 'kept.ts'), 'export const kept = 3;\n');
    await git(root, 'branch', 'mine');
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], newBranch: 'mine', expectedToken: await revision(id) })).rejects.toThrow('A branch with that name already exist');
    expect(await git(root, 'branch', '--list', 'mine')).toContain('mine');
    expect(await git(root, 'branch', '--show-current')).toBe('half-made');
  });

  it('refuses before reading when the changed files are too large to check', async () => {
    const { root, id } = await project();
    setChangesBudgetForTests(1024);
    try {
      await fs.writeFile(path.join(root, 'big.bin'), Buffer.alloc(2048, 7));
      await expect(readCommitState(id)).rejects.toThrow('These changes are too large to commit from here. Commit them in a terminal.');
    } finally { setChangesBudgetForTests(null); }
  });

  it('refuses on a detached HEAD, where a commit would belong to no branch', async () => {
    const { root, id } = await project();
    await git(root, 'checkout', '--detach');
    await change(root);
    await expect(commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], expectedToken: await revision(id) }))
      .rejects.toThrow('This folder is not on a branch. Check out a branch first.');
  });
});

describe('push', () => {
  it('pushes a new branch and tracks it, then pushes plainly', async () => {
    const { root, id, origin } = await project();
    await change(root);
    await commitProjectChanges(id, { message: 'Raise kept', paths: ['kept.ts'], newBranch: 'raise-kept', expectedToken: await revision(id) });
    await expect(pushProject(id)).resolves.toEqual({ branch: 'raise-kept', remote: 'origin', tracking: true });
    expect(await git(origin, 'log', '-1', '--format=%s', 'raise-kept')).toBe('Raise kept');
    expect(await git(root, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/raise-kept');
    await commitProjectChanges(id, { message: 'Other', paths: ['other.ts'], expectedToken: await revision(id) });
    await expect(pushProject(id)).resolves.toEqual({ branch: 'raise-kept', remote: 'origin', tracking: false });
  });

  it('pushes a branch that tracks origin/main to its own name, never into main', async () => {
    // `git switch -c feature origin/main` makes feature track origin/main (branch.autoSetupMerge).
    const { root, id, origin } = await project();
    await git(root, 'fetch', 'origin');
    await git(root, 'switch', '-c', 'feature', 'origin/main');
    const mainBefore = await git(origin, 'rev-parse', 'main');
    await change(root);
    await commitProjectChanges(id, { message: 'Feature work', paths: ['kept.ts'], expectedToken: await revision(id) });
    for (const pushDefault of ['simple', 'upstream']) {
      await git(root, 'config', 'push.default', pushDefault);
      await expect(pushProject(id)).resolves.toMatchObject({ branch: 'feature', remote: 'origin' });
      expect(await git(origin, 'log', '-1', '--format=%s', 'feature')).toBe('Feature work');
      expect(await git(origin, 'rev-parse', 'main')).toBe(mainBefore);
    }
  });

  it('says when the remote has work this branch does not, instead of forcing', async () => {
    const { root, id, origin } = await project();
    const clone = path.join(directory, 'clone');
    await git(directory, 'clone', origin, clone);
    await fs.writeFile(path.join(clone, 'kept.ts'), 'from elsewhere\n');
    await git(clone, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-am', 'elsewhere');
    await git(clone, 'push');
    await change(root);
    await commitProjectChanges(id, { message: 'Mine', paths: ['other.ts'], expectedToken: await revision(id) });
    await expect(pushProject(id)).rejects.toThrow('The remote has commits this branch does not have. Pull them first, then push again.');
  });

  it.skipIf(process.platform === 'win32')('never lets ssh wait for a typed answer, unless the person set their own ssh command', async () => {
    const { root, id } = await project();
    const bin = path.join(directory, 'bin');
    const record = path.join(directory, 'ssh-args.txt');
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'ssh'), `#!/bin/sh\necho "$@" >> '${record}'\nexit 255\n`, { mode: 0o755 });
    await git(root, 'remote', 'set-url', 'origin', 'ssh://git@example.invalid/app.git');
    const previous = process.env['PATH'];
    process.env['PATH'] = `${bin}${path.delimiter}${previous}`;
    try {
      await expect(pushProject(id)).rejects.toThrow();
      expect(await fs.readFile(record, 'utf8')).toContain('BatchMode=yes');
      await fs.rm(record);
      await git(root, 'config', 'core.sshCommand', `${path.join(bin, 'ssh')} -o Mine=yes`);
      await expect(pushProject(id)).rejects.toThrow();
      const used = await fs.readFile(record, 'utf8');
      expect(used).toContain('Mine=yes');
      expect(used).not.toContain('BatchMode=yes');
    } finally { process.env['PATH'] = previous; }
  });

  it('says when there is nowhere to push', async () => {
    const { root, id } = await project({ origin: false });
    await change(root);
    await commitProjectChanges(id, { message: 'x', paths: ['kept.ts'], expectedToken: await revision(id) });
    await expect(pushProject(id)).rejects.toThrow('This repository has no remote to push to.');
  });
});

describe('the repository on GitHub', () => {
  it.each([
    ['https://github.com/octo/app.git', { owner: 'octo', repo: 'app' }],
    ['https://github.com/octo/app', { owner: 'octo', repo: 'app' }],
    ['git@github.com:octo/app.git', { owner: 'octo', repo: 'app' }],
    ['ssh://git@github.com/octo/app', { owner: 'octo', repo: 'app' }],
    ['https://user@github.com/octo/app.git', { owner: 'octo', repo: 'app' }],
    ['https://gitlab.com/octo/app.git', null],
    ['/srv/git/app.git', null],
    ['https://github.com/octo', null]
  ])('reads %s', (url, expected) => expect(githubRepository(url)).toEqual(expected));
});

describe('state and pull requests', () => {
  async function onGitHub(): Promise<{ root: string; id: string }> {
    // Fetches name GitHub; pushes still go to the local bare repository.
    const made = await project();
    await git(made.root, 'remote', 'set-url', 'origin', 'https://github.com/octo/app.git');
    await git(made.root, 'remote', 'set-url', '--push', 'origin', made.origin);
    return made;
  }

  it('tells the dialog the branch, the default branch, the remote and whether gh is ready', async () => {
    const { id } = await onGitHub();
    setGhRunnerForTests(async args => args[0] === 'auth' ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: '' });
    await expect(readCommitState(id)).resolves.toMatchObject({
      branch: 'main', defaultBranch: 'main', remote: 'origin', upstream: 'origin/main', github: { owner: 'octo', repo: 'app' }, gh: 'ready', changes: []
    });
    setGhRunnerForTests(async () => ({ code: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts.' }));
    expect((await readCommitState(id)).gh).toBe('signed-out');
    setGhRunnerForTests(async () => { throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }); });
    expect((await readCommitState(id)).gh).toBe('missing');
  });

  it('creates the pull request with gh, from this branch into the default one', async () => {
    const { root, id } = await onGitHub();
    await git(root, 'checkout', '-b', 'raise-kept');
    const calls: string[][] = [];
    const gh: GhRunner = async args => {
      calls.push(args);
      return args[0] === 'auth' ? { code: 0, stdout: '', stderr: '' } : { code: 0, stdout: 'https://github.com/octo/app/pull/7\n', stderr: '' };
    };
    setGhRunnerForTests(gh);
    await expect(createPullRequest(id, { title: 'Raise kept', body: 'Because.' })).resolves.toEqual({ url: 'https://github.com/octo/app/pull/7', via: 'gh' });
    expect(calls.at(-1)).toEqual(['pr', 'create', '--repo', 'octo/app', '--head', 'raise-kept', '--base', 'main', '--title', 'Raise kept', '--body', 'Because.']);
  });

  it('opens the existing pull request instead of failing when the branch has one', async () => {
    const { root, id } = await onGitHub();
    await git(root, 'checkout', '-b', 'raise-kept');
    setGhRunnerForTests(async args => args[0] === 'auth' ? { code: 0, stdout: '', stderr: '' }
      : { code: 1, stdout: '', stderr: 'a pull request for branch "raise-kept" into branch "main" already exists:\nhttps://github.com/octo/app/pull/5\n' });
    await expect(createPullRequest(id, { title: 't', body: '' })).resolves.toEqual({ url: 'https://github.com/octo/app/pull/5', via: 'existing' });
  });

  it("falls back to GitHub's own page, filled in, without gh", async () => {
    const { root, id } = await onGitHub();
    await git(root, 'checkout', '-b', 'raise-kept');
    setGhRunnerForTests(async () => { throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }); });
    const result = await createPullRequest(id, { title: 'Raise kept', body: 'Because.' });
    expect(result.via).toBe('browser');
    const url = new URL(result.url);
    expect(url.origin + url.pathname).toBe('https://github.com/octo/app/compare/main...raise-kept');
    expect(Object.fromEntries(url.searchParams)).toEqual({ expand: '1', title: 'Raise kept', body: 'Because.' });
  });

  it('leaves the base to GitHub when the default branch is not known here', async () => {
    const { root, id } = await onGitHub();
    await git(root, 'checkout', '-b', 'raise-kept');
    await git(root, 'remote', 'set-head', 'origin', '-d');
    await git(root, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect((await readCommitState(id)).defaultBranch).toBeNull();
    const calls: string[][] = [];
    setGhRunnerForTests(async args => { calls.push(args); return args[0] === 'auth' ? { code: 0, stdout: '', stderr: '' } : { code: 0, stdout: 'https://github.com/octo/app/pull/8\n', stderr: '' }; });
    await createPullRequest(id, { title: 'Raise kept', body: 'Because.' });
    expect(calls.at(-1)).toEqual(['pr', 'create', '--repo', 'octo/app', '--head', 'raise-kept', '--title', 'Raise kept', '--body', 'Because.']);
    setGhRunnerForTests(async () => ({ code: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts.' }));
    const page = await createPullRequest(id, { title: 'Raise kept', body: 'Because.' });
    expect(page.url).toMatch(/^https:\/\/github\.com\/octo\/app\/compare\/raise-kept\?/);
  });

  it.skipIf(process.platform === 'win32')("keeps gh's words whole when a character arrives in two pieces", async () => {
    const { root, id } = await onGitHub();
    await git(root, 'checkout', '-b', 'raise-kept');
    const bin = path.join(directory, 'gh-bin');
    await fs.mkdir(bin);
    // "Größe" with the ö split across two writes, then a failure.
    await fs.writeFile(path.join(bin, 'gh'), `#!/bin/sh\nif [ "$1" = auth ]; then exit 0; fi\nprintf 'Gr\\303' >&2\nsleep 0.3\nprintf '\\266\\303\\237e failed' >&2\nexit 1\n`, { mode: 0o755 });
    const previous = process.env['PATH'];
    process.env['PATH'] = `${bin}${path.delimiter}${previous}`;
    try {
      await expect(createPullRequest(id, { title: 't', body: 'b' })).rejects.toThrow('gh could not create the pull request:\nGröße failed');
    } finally { process.env['PATH'] = previous; }
  });

  it('refuses a pull request from the default branch into itself', async () => {
    const { id } = await onGitHub();
    await expect(createPullRequest(id, { title: 't', body: '' })).rejects.toThrow('This branch is the default branch. Commit on a new branch to open a pull request.');
  });

  it('refuses a pull request for a remote that is not on GitHub', async () => {
    const { root, id } = await project();
    await git(root, 'checkout', '-b', 'raise-kept');
    await expect(createPullRequest(id, { title: 't', body: '' })).rejects.toThrow('This repository is not on GitHub. Open the pull request on its own site.');
  });
});
