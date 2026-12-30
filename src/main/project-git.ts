import { getProject } from './projects.js';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { statSync, watch as watchFs, type FSWatcher } from 'node:fs';
import type { Stats } from 'node:fs';
import path from 'node:path';
import type { ProjectGitChange, ProjectGitChanged, ProjectGitDiff, ProjectGitSnapshot, ProjectGitStatus } from '../shared/project-git.js';
import os from 'node:os';
import { CHECKPOINT_REF_PREFIX } from '../shared/project-git.js';
import { findCheckpoint, listCheckpoints } from './checkpoints/store.js';
import { getConfig } from './config.js';
import { rawPromises as fs } from './rawfs.js';
import { projectFileTarget } from './project-files.js';
import { isContained } from './sandbox.js';
import { logInfo, logWarn } from './logger.js';

const MAX_GIT_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_CHANGES = 2_000;
const MAX_BRANCHES = 1_000;
const MAX_DIFF_SIDE_BYTES = 512 * 1024;
const UNTRACKED_STAT_BATCH = 16;
const GIT_TIMEOUT_MS = 15_000;
const CHANGE_DEBOUNCE_MS = 180;

export interface GitResult { code: number; stdout: Buffer; stderr: string; }
export interface RepositoryContext { projectId: string; projectReal: string; root: string; gitDir: string; commonDir: string; prefix: string; }

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

async function readWorkingBytes(projectId: string, relative: string, limit: number): Promise<{ bytes: Buffer; tooLarge: boolean }> {
  const target = await projectFileTarget(projectId, relative, { allowRoot: false });
  if (target.kind !== 'file') throw new Error('Choose a regular file');
  const before = await fs.lstat(target.real);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('Choose a regular file');
  const handle = await fs.open(target.real, 'r');
  try {
    const opened = await handle.stat();
    if (!sameFile(before, opened)) throw new Error('The project file changed while Git changes were read');
    const tooLarge = opened.size > limit;
    const bytes = Buffer.alloc(tooLarge ? Math.min(opened.size, 8 * 1024) : opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    const checked = await projectFileTarget(projectId, relative, { allowRoot: false });
    const after = await fs.lstat(target.real);
    if (checked.kind !== 'file' || path.resolve(checked.real) !== path.resolve(target.real) ||
        !sameFile(opened, await handle.stat()) || !sameFile(opened, after)) {
      throw new Error('The project file changed while Git changes were read');
    }
    return { bytes, tooLarge };
  } finally { await handle.close(); }
}

let englishMessagesAnnounced = false;
export function resetEnglishMessagesNoticeForTests(): void { englishMessagesAnnounced = false; }
/** Says once, when the system language is not English, that Git is asked for English messages. */
function announceEnglishMessages(environment: NodeJS.ProcessEnv): void {
  if (englishMessagesAnnounced) return;
  const language = [environment['LC_ALL'], environment['LC_MESSAGES'], environment['LANG']].find(value => value) ?? '';
  if (!language || /^(?:C|POSIX|en)(?:[._@-]|$)/i.test(language)) return;
  englishMessagesAnnounced = true;
  logInfo('git: reading Git messages in English, whatever the system language is');
}

function cleanGitEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  // Git's inherited repository/index/object overrides could redirect this read outside
  // the approved project even when rev-parse reports an otherwise valid worktree.
  for (const key of Object.keys(environment)) if (/^GIT_/i.test(key)) delete environment[key];
  announceEnglishMessages(environment);
  return {
    ...environment,
    // The app reads Git's refusals as English ("not a git repository", "Author identity unknown", a rejected push);
    // a translated Git would be taken for a failure it does not mean.
    LC_ALL: 'C', LANGUAGE: 'C',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_COUNT: '5',
    GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'cat',
    GIT_CONFIG_KEY_1: 'color.ui', GIT_CONFIG_VALUE_1: 'false',
    GIT_CONFIG_KEY_2: 'diff.external', GIT_CONFIG_VALUE_2: '',
    GIT_CONFIG_KEY_3: 'diff.trustExitCode', GIT_CONFIG_VALUE_3: 'false',
    GIT_CONFIG_KEY_4: 'core.fsmonitor', GIT_CONFIG_VALUE_4: 'false'
  };
}

let windowsGit: string | null = null;
let developerDirectoryCache: string | null = null;

/** Not cached while missing, so installing the Command Line Tools works without a restart. */
function activeDeveloperDirectory(): string | null {
  if (developerDirectoryCache) return developerDirectoryCache;
  try {
    developerDirectoryCache = execFileSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch { /* No active developer directory. */ }
  return developerDirectoryCache;
}

/**
 * The Git executable to spawn.
 *
 * On Windows a bare `git` is searched in the child's working directory before PATH, and that
 * directory is the project: a cloned repository carrying its own `git.exe` would run as soon as
 * Changes opened. Only absolute PATH entries are considered there.
 */
export function gitExecutable(
  platform: NodeJS.Platform = process.platform,
  searchPath = process.env['PATH'] ?? process.env['Path'] ?? '',
  isFile: (candidate: string) => boolean = candidate => { try { return statSync(candidate).isFile(); } catch { return false; } },
  developerDirectory: () => string | null = activeDeveloperDirectory
): string {
  if (platform === 'darwin') {
    // /usr/bin/git is only a stub without the Command Line Tools, and running it opens the
    // system "install developer tools" dialog, once per Git read.
    const first = searchPath.split(':').filter(entry => path.posix.isAbsolute(entry))
      .map(entry => path.posix.join(entry, 'git')).find(isFile);
    if (first !== '/usr/bin/git') return 'git';
    const developer = developerDirectory();
    if (developer && (isFile(path.posix.join(developer, 'usr/bin/git')) || isFile(path.posix.join(developer, 'Toolchains/XcodeDefault.xctoolchain/usr/bin/git')))) return 'git';
    throw new Error('Git is not installed. Install the Xcode Command Line Tools to see Git changes.');
  }
  if (platform !== 'win32') return 'git';
  const useCache = searchPath === (process.env['PATH'] ?? process.env['Path'] ?? '');
  if (useCache && windowsGit) return windowsGit;
  for (const entry of searchPath.split(';')) {
    const directory = entry.trim().replace(/^"|"$/g, '');
    if (!directory || !path.win32.isAbsolute(directory) || /^[\\/](?![\\/])/.test(directory)) continue;
    for (const name of ['git.exe', 'git.com']) {
      const candidate = path.win32.join(directory, name);
      if (!isFile(candidate)) continue;
      if (useCache) windowsGit = candidate;
      return candidate;
    }
  }
  throw new Error('Git was not found on PATH');
}

/**
 * What a call needs beyond a plain read: text or bytes on standard input (a commit message, a list for
 * `--batch-check`), more time (a push over the network), extra environment (never prompt for a
 * password or a host key), command-scoped configuration (never persisted), private indexes for
 * checkpoint/commit commands, and no replacement objects.
 */
export interface GitRunOptions { input?: string | Buffer; timeoutMs?: number; env?: NodeJS.ProcessEnv; indexFile?: string; noReplaceObjects?: boolean; config?: Readonly<Record<string, string>> }
/** The checkpoint code's name for the same options. */
export type GitOptions = GitRunOptions;

export async function runGit(cwd: string, args: string[], maxBytes = MAX_GIT_OUTPUT_BYTES, options: GitRunOptions = {}): Promise<GitResult> {
  const executable = gitExecutable();
  const env = { ...cleanGitEnvironment(), ...options.env };
  if (options.indexFile) env['GIT_INDEX_FILE'] = options.indexFile;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['--no-optional-locks', ...(options.noReplaceObjects ? ['--no-replace-objects'] : []),
      ...Object.entries(options.config ?? {}).flatMap(([key, value]) => ['-c', `${key}=${value}`]), ...args], {
      cwd, env, windowsHide: true, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
    });
    if (options.input !== undefined) {
      // Git may exit before it reads all of it (an early refusal); the exit code says what happened,
      // and an unhandled EPIPE here would be an uncaught exception in the main process.
      child.stdin!.on('error', () => undefined);
      child.stdin!.end(options.input, 'utf8');
    }
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let stdoutBytes = 0, stderrBytes = 0, settled = false;
    const finish = (error?: Error, code = -1): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8').trim() });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error('Git took too long to respond'));
    }, options.timeoutMs ?? GIT_TIMEOUT_MS);
    // A failed launch proves no Git child started; a timeout/closed pipe does not.
    child.once('error', error => finish(Object.assign(error, { gitStopped: !child.pid })));
    child.stdout!.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBytes) {
        child.kill(); finish(new Error('Git returned too much data')); return;
      }
      stdout.push(chunk);
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= 64 * 1024) stderr.push(chunk);
    });
    child.once('close', code => finish(undefined, code ?? -1));
  });
}

export function decode(buffer: Buffer): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
}

function safeRelative(value: string): string | null {
  if (value.includes(INVALID_FIELD)) return null;
  // Git writes forward slashes on every system. A backslash is a separator only where a file name cannot contain one
  // (Windows); on macOS and Linux it is part of the name, and turning it into "/" pointed at a folder that is not there.
  const normal = process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
  if (!normal || normal.length > 4096 || normal.startsWith('/') || /^[A-Za-z]:\//.test(normal)) return null;
  if (normal.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return normal;
}

function projectRelative(value: string, prefix: string): string | null {
  const safe = safeRelative(value);
  if (!safe) return null;
  if (!prefix) return safe;
  return safe.startsWith(`${prefix}/`) ? safe.slice(prefix.length + 1) : null;
}

export async function repositoryContext(projectId: string): Promise<RepositoryContext | null> {
  if ((await getProject(projectId))?.remote) throw new Error('Git changes of a project on a server are not shown in the app yet.');
  const project = await projectFileTarget(projectId, '', { allowRoot: true });
  const result = await runGit(project.real, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
  if (result.code !== 0) {
    if (/not a git repository/i.test(result.stderr)) return null;
    throw new Error(result.stderr || 'Git repository could not be inspected');
  }
  const lines = decode(result.stdout).replaceAll('\r', '').trimEnd().split('\n');
  if (lines.length < 3) throw new Error('Git returned an incomplete repository identity');
  const root = path.resolve(lines[0]!);
  const gitDir = path.resolve(project.real, lines[1]!);
  const commonDir = path.resolve(project.real, lines[2]!);
  const approved = getConfig().roots.map(entry => path.resolve(entry.path));
  if (![root, gitDir, commonDir].every(candidate => approved.some(parent => isContained(parent, candidate)))) {
    throw new Error('The Git repository metadata is outside the approved folders');
  }
  const relative = path.relative(root, project.real);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('The selected project is outside its Git worktree');
  }
  return {
    projectId, projectReal: project.real, root, gitDir, commonDir,
    prefix: relative ? relative.split(path.sep).join('/') : ''
  };
}

/** Names keep a leading U+FEFF: the default decoder would strip it, and a name that is only that character would become empty. */
function decodeName(field: Buffer): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(field);
}
/** Counts the names one snapshot left out, so the next snapshot starts from zero and none is counted twice. */
interface Omitted { count: number }
/** Marks a field that was not valid UTF-8. A real field never holds NUL, so no genuine name can look like this. */
const INVALID_FIELD = '\0';
/**
 * Splits Git's NUL-separated output. One name that is not valid UTF-8 (a Latin-1 name from an old archive, which a
 * Linux file system keeps as it is) used to fail the whole decode, so the Git panel showed nothing at all. Each field
 * is decoded alone now; a bad one is marked, and `safeRelative` drops the entry that holds it.
 */
function splitZero(buffer: Buffer, omitted: Omitted): string[] {
  const parts: string[] = [];
  let start = 0;
  for (;;) {
    const end = buffer.indexOf(0, start);
    const field = buffer.subarray(start, end < 0 ? buffer.length : end);
    if (end < 0 && field.length === 0) break;
    try { parts.push(decodeName(field)); }
    catch { omitted.count++; parts.push(`${new TextDecoder().decode(field)}${INVALID_FIELD}`); }
    if (end < 0) break;
    start = end + 1;
  }
  return parts;
}
/** One log line per snapshot that had to leave names out, never the names themselves. */
function noteOmitted(omitted: Omitted): void {
  if (!omitted.count) return;
  logWarn('git status: some file names are not valid UTF-8 and are not shown');
}

/** Git's unmerged pairs: both modified, both added/deleted, and modify/delete in either direction. */
const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function statusFromXY(xy: string): ProjectGitStatus {
  if (UNMERGED.has(xy)) return 'C';
  if (xy === '??') return 'U';
  if (xy.includes('R') || xy.includes('C')) return 'R';
  if (xy.includes('D')) return 'D';
  if (xy.includes('A')) return 'A';
  return 'M';
}

function parseStatus(buffer: Buffer, prefix: string, omitted: Omitted): ProjectGitChange[] {
  const parts = splitZero(buffer, omitted);
  const changes: ProjectGitChange[] = [];
  for (let index = 0; index < parts.length;) {
    const record = parts[index++]!;
    if (record.length < 4) continue;
    const xy = record.slice(0, 2);
    const status = statusFromXY(xy);
    // A rename's source is the next field. Take it before any filtering, or a skipped rename leaves it behind to be read
    // as the next record (a destination outside the project, or one that is not valid UTF-8, does exactly that).
    const source = status === 'R' && xy !== '!!' ? parts[index++] : undefined;
    const pathValue = projectRelative(record.slice(3), prefix);
    if (!pathValue || xy === '!!') continue;
    const previousPath = source ? projectRelative(source, prefix) ?? undefined : undefined;
    // A rename whose source is outside the project or not valid UTF-8 is an addition here, as in parseCommittedChanges.
    changes.push({ status: source && !previousPath ? 'A' : status, path: pathValue, previousPath, additions: null, deletions: null, binary: false });
    if (changes.length >= MAX_CHANGES) break;
  }
  return changes;
}

function parseCommittedChanges(buffer: Buffer, prefix: string, omitted: Omitted): ProjectGitChange[] {
  const parts = splitZero(buffer, omitted);
  const changes: ProjectGitChange[] = [];
  for (let index = 0; index < parts.length && changes.length < MAX_CHANGES;) {
    const status = parts[index++]!;
    if (!/^[ACDMRTUXB][0-9]*$/.test(status)) throw new Error('Git returned an invalid change status');
    const renamed = status[0] === 'R' || status[0] === 'C';
    const oldPath = parts[index++];
    const newPath = renamed ? parts[index++] : oldPath;
    if (!oldPath || !newPath) throw new Error('Git returned an incomplete change');
    const before = projectRelative(oldPath, prefix);
    const after = projectRelative(newPath, prefix);
    if (!before && !after) continue;
    const kind: ProjectGitStatus = renamed
      ? !before ? 'A' : !after ? 'D' : 'R'
      : status[0] === 'A' ? 'A' : status[0] === 'D' ? 'D' : 'M';
    changes.push({
      status: kind, path: kind === 'D' ? before! : after!,
      previousPath: kind === 'R' ? before! : undefined,
      additions: null, deletions: null, binary: false
    });
  }
  return changes;
}

async function branchIdentity(context: RepositoryContext): Promise<{
  currentBranch: string; headOid: string | null; branches: Array<{ ref: string; label: string }>;
  branchesTruncated: boolean;
}> {
  const [symbolic, head, listed] = await Promise.all([
    runGit(context.projectReal, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 512),
    runGit(context.projectReal, ['rev-parse', '--verify', '--quiet', 'HEAD'], 128),
    runGit(context.projectReal, ['for-each-ref', `--count=${MAX_BRANCHES + 1}`,
      '--format=%(refname)%00%(refname:short)%00%(symref)', 'refs/heads', 'refs/remotes'])
  ]);
  if (listed.code !== 0) throw new Error(listed.stderr || 'Git branches could not be inspected');
  const headOid = head.code === 0 ? decode(head.stdout).trim() : null;
  if (headOid && !/^[0-9a-f]{40,64}$/.test(headOid)) throw new Error('Git returned an invalid HEAD');
  const branches: Array<{ ref: string; label: string }> = [];
  let branchesTruncated = false;
  for (const line of decode(listed.stdout).split('\n')) {
    if (!line) continue;
    const [ref, label, symbolicTarget] = line.replace(/\r$/, '').split('\0');
    if (symbolicTarget || !ref || !label || !/^refs\/(heads|remotes)\//.test(ref)) continue;
    if (branches.length >= MAX_BRANCHES) { branchesTruncated = true; break; }
    branches.push({ ref, label });
  }
  return {
    currentBranch: symbolic.code === 0 ? decode(symbolic.stdout).trim() : headOid ? headOid.slice(0, 8) : 'HEAD',
    headOid, branches, branchesTruncated
  };
}

interface Numstat { additions: number | null; deletions: number | null; binary: boolean; }

function parseNumstat(buffer: Buffer, prefix: string, omitted: Omitted): Map<string, Numstat> {
  const result = new Map<string, Numstat>();
  const parts = splitZero(buffer, omitted);
  for (let index = 0; index < parts.length;) {
    const first = parts[index++]!;
    const columns = first.split('\t');
    if (columns.length < 3) continue;
    const binary = columns[0] === '-' || columns[1] === '-';
    const value = { additions: binary ? null : Number(columns[0]), deletions: binary ? null : Number(columns[1]), binary };
    if (columns[2]) {
      const file = projectRelative(columns.slice(2).join('\t'), prefix);
      if (file) result.set(file, value);
      continue;
    }
    // With -z, rename records put the old and new names in the following NUL fields.
    index++; // old path
    const current = parts[index++];
    const file = current ? projectRelative(current, prefix) : null;
    if (file) result.set(file, value);
  }
  return result;
}

async function headExists(context: RepositoryContext): Promise<boolean> {
  const result = await runGit(context.projectReal, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return result.code === 0;
}

async function untrackedStats(context: RepositoryContext, relative: string): Promise<Numstat> {
  try {
    const { bytes, tooLarge } = await readWorkingBytes(context.projectId, relative, MAX_DIFF_SIDE_BYTES);
    const binary = bytes.includes(0);
    if (binary) return { additions: null, deletions: null, binary: true };
    if (tooLarge) return { additions: null, deletions: null, binary: false };
    const text = decode(bytes);
    const additions = text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    return { additions, deletions: 0, binary: false };
  } catch {
    return { additions: null, deletions: null, binary: true };
  }
}

/** A private index file outside the repository, removed afterwards; the user's index is never read or written. */
export async function withTemporaryIndex<T>(work: (indexFile: string) => Promise<T>): Promise<T> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-checkpoint-'));
  try { return await work(path.join(directory, 'index')); }
  finally { await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined); }
}

/** Working-tree changes against a checkpoint tree, untracked files included, without writing objects. */
export async function checkpointChanges(context: RepositoryContext, treeOid: string): Promise<ProjectGitChange[]> {
  const changes = await withTemporaryIndex(async indexFile => {
    const git = (args: string[]) => runGit(context.projectReal, args, MAX_GIT_OUTPUT_BYTES, { indexFile, noReplaceObjects: true });
    if ((await git(['read-tree', treeOid])).code !== 0) throw new Error('This checkpoint is no longer available');
    // A freshly read index has no stat data; refresh it so unchanged files are not reported.
    await git(['update-index', '-q', '--refresh']);
    const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all', '--no-renames', '--', '.']);
    const stats = await git(['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', '--', '.']);
    if (status.code !== 0 || stats.code !== 0) throw new Error(status.stderr || stats.stderr || 'Git comparison failed');
    const omitted: Omitted = { count: 0 };
    const measured = parseNumstat(stats.stdout, context.prefix, omitted);
    const result: ProjectGitChange[] = [];
    for (const record of splitZero(status.stdout, omitted)) {
      const xy = record.slice(0, 2), file = projectRelative(record.slice(3), context.prefix);
      const kind: ProjectGitStatus | null = xy === '??' ? 'A' : xy[1] === 'D' ? 'D' : xy[1] === ' ' || xy === '!!' ? null : 'M';
      if (!file || !kind) continue;
      result.push({ status: kind, path: file, additions: null, deletions: null, binary: false, ...measured.get(file) });
      if (result.length >= MAX_CHANGES) break;
    }
    noteOmitted(omitted);
    return result;
  });
  for (const change of changes.filter(entry => entry.status === 'A')) Object.assign(change, await untrackedStats(context, change.path));
  return changes;
}

/**
 * Git keeps no reference to a checkpoint's tree (one would show in the person's own `git log --all`),
 * so its garbage collection may remove an old one. One batch read says which trees are still there.
 */
export async function presentTrees(context: Pick<RepositoryContext, 'projectReal'>, oids: readonly string[], run: typeof runGit = runGit): Promise<Set<string>> {
  if (!oids.length) return new Set();
  // As the comparison and blob reads: a replacement ref must not make a kept tree look cleaned up.
  const listed = await run(context.projectReal, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], undefined,
    { input: `${oids.join('\n')}\n`, noReplaceObjects: true });
  // A missing tree is a "missing" line with exit 0; a failed read must not pass for "Git cleaned them all up".
  if (listed.code !== 0) throw new Error(`Git could not check the checkpoints: ${listed.stderr.trim().slice(0, 200) || `exit ${listed.code}`}`);
  return new Set(decode(listed.stdout).split('\n').map(line => line.split(' ')).filter(([, type]) => type === 'tree').map(([oid]) => oid!));
}

async function checkpointChoices(context: RepositoryContext, projectId: string): Promise<NonNullable<ProjectGitSnapshot['checkpoints']>> {
  const entries = await listCheckpoints(projectId);
  const present = await presentTrees(context, [...new Set(entries.map(entry => entry.treeOid))]);
  return entries.map(entry => ({ ref: `${CHECKPOINT_REF_PREFIX}${entry.id}`, createdAt: entry.createdAt, reason: entry.reason, available: present.has(entry.treeOid) }));
}

function unavailable(projectId: string, message: string): ProjectGitSnapshot {
  return { projectId, state: 'unavailable', changes: [], truncated: false, revision: '', message };
}

export async function readProjectGitSnapshot(projectId: string, baseRef?: string): Promise<ProjectGitSnapshot> {
  let context: RepositoryContext | null;
  try { context = await repositoryContext(projectId); }
  catch (error) { return unavailable(projectId, error instanceof Error ? error.message : String(error)); }
  if (!context) return { projectId, state: 'not-repository', changes: [], truncated: false, revision: '' };
  try {
    const identity = await branchIdentity(context);
    // A list that can't be read leaves the other views working; only a checkpoint comparison needs it.
    let listError: unknown = null;
    const checkpoints = await checkpointChoices(context, projectId).catch((error: unknown) => {
      listError = error;
      logWarn(`project git: checkpoints for ${projectId} could not be listed: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    });
    if (baseRef?.startsWith(CHECKPOINT_REF_PREFIX)) {
      // Already logged where the list failed.
      if (listError) throw listError;
      // Every other refusal of a checkpoint comparison is logged once, with the checkpoint and why.
      const refuse = (reason: string, message: string): never => {
        logWarn(`project git: checkpoint ${baseRef} of ${projectId} not compared: ${reason}`);
        throw new Error(message);
      };
      const entry = await findCheckpoint(projectId, baseRef.slice(CHECKPOINT_REF_PREFIX.length));
      if (!entry) refuse('not in the checkpoint list', 'This checkpoint is no longer available');
      if (!checkpoints.find(choice => choice.ref === baseRef)?.available) refuse('its tree is gone (Git cleaned it up)', 'This checkpoint is no longer available. Git has cleaned it up.');
      // The tree can also go between the check above and this read.
      const changes = await checkpointChanges(context, entry!.treeOid).catch((error: unknown) =>
        refuse(`its changes could not be read (${error instanceof Error ? error.message : String(error)})`, error instanceof Error ? error.message : String(error)));
      const comparison = { ref: baseRef, label: '', baseOid: entry!.treeOid, headOid: identity.headOid ?? '', checkpoint: true as const };
      // Restore is confirmed against this revision, so a same-size line edit must change it too.
      const files = await Promise.all(changes.map(change => fs.lstat(path.join(context.projectReal, ...change.path.split('/')))
        .then(stat => `${stat.ino}:${stat.size}:${stat.mtimeMs}`, () => null)));
      return {
        projectId, state: 'ready', changes, truncated: changes.length >= MAX_CHANGES,
        revision: createHash('sha256').update(JSON.stringify([comparison, changes, files])).digest('hex'),
        currentBranch: identity.currentBranch, branches: identity.branches,
        branchesTruncated: identity.branchesTruncated, checkpoints, comparison
      };
    }
    if (baseRef) {
      const branch = identity.branches.find(entry => entry.ref === baseRef);
      if (!branch) throw new Error('The selected comparison branch is no longer available');
      if (!identity.headOid) throw new Error('This branch has no commits to compare');
      const base = await runGit(context.projectReal, ['rev-parse', '--verify', '--quiet', baseRef], 128);
      const baseOid = base.code === 0 ? decode(base.stdout).trim() : '';
      if (!/^[0-9a-f]{40,64}$/.test(baseOid)) throw new Error('The selected comparison branch changed');
      const ancestor = await runGit(context.projectReal, ['merge-base', baseOid, identity.headOid], 128);
      const ancestorOid = ancestor.code === 0 ? decode(ancestor.stdout).trim() : '';
      if (!/^[0-9a-f]{40,64}$/.test(ancestorOid)) throw new Error('These branches have no common ancestor');
      const [status, statsResult] = await Promise.all([
        runGit(context.projectReal, ['diff', '--name-status', '-z', '--no-ext-diff', '--no-textconv', '--find-renames=50%', ancestorOid, identity.headOid, '--', '.']),
        runGit(context.projectReal, ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--find-renames=50%', ancestorOid, identity.headOid, '--', '.'])
      ]);
      if (status.code !== 0 || statsResult.code !== 0) throw new Error(status.stderr || statsResult.stderr || 'Git comparison failed');
      const omitted: Omitted = { count: 0 };
      const changes = parseCommittedChanges(status.stdout, context.prefix, omitted);
      const stats = parseNumstat(statsResult.stdout, context.prefix, omitted);
      noteOmitted(omitted);
      for (const change of changes) {
        const measured = stats.get(change.path);
        if (measured) Object.assign(change, measured);
      }
      const comparison = { ref: branch.ref, label: branch.label, baseOid: ancestorOid, headOid: identity.headOid };
      return {
        projectId, state: 'ready', changes, truncated: changes.length >= MAX_CHANGES || omitted.count > 0,
        revision: createHash('sha256').update(JSON.stringify([comparison, changes])).digest('hex'),
        currentBranch: identity.currentBranch, branches: identity.branches,
        branchesTruncated: identity.branchesTruncated, checkpoints, comparison
      };
    }
    const hasHead = await headExists(context);
    const status = await runGit(context.projectReal, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty', '--find-renames=50%', '--', '.']);
    if (status.code !== 0) throw new Error(status.stderr || 'Git status failed');
    const omitted: Omitted = { count: 0 };
    const changes = parseStatus(status.stdout, context.prefix, omitted);
    const statsResult = await runGit(context.projectReal, [
      'diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--find-renames=50%', ...(hasHead ? ['HEAD'] : ['--cached']), '--', '.'
    ]);
    if (statsResult.code !== 0) throw new Error(statsResult.stderr || 'Git diff statistics failed');
    const stats = parseNumstat(statsResult.stdout, context.prefix, omitted);
    noteOmitted(omitted);
    const needsWorkingStats: ProjectGitChange[] = [];
    for (const change of changes) {
      const measured = stats.get(change.path);
      if (change.status === 'U' || (change.status === 'A' && !measured)) needsWorkingStats.push(change);
      else if (measured) Object.assign(change, measured);
    }
    for (let index = 0; index < needsWorkingStats.length; index += UNTRACKED_STAT_BATCH) {
      await Promise.all(needsWorkingStats.slice(index, index + UNTRACKED_STAT_BATCH).map(async change => {
        Object.assign(change, await untrackedStats(context, change.path));
      }));
    }
    const truncated = changes.length >= MAX_CHANGES || omitted.count > 0;
    const revision = createHash('sha256').update(JSON.stringify(changes)).digest('hex');
    return { projectId, state: 'ready', changes, truncated, revision,
      currentBranch: identity.currentBranch, branches: identity.branches,
      branchesTruncated: identity.branchesTruncated, checkpoints };
  } catch (error) {
    return unavailable(projectId, error instanceof Error ? error.message : String(error));
  }
}

function repositoryPath(context: RepositoryContext, relative: string): string {
  return context.prefix ? `${context.prefix}/${relative}` : relative;
}

function textFromBytes(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try { return decode(bytes); } catch { return null; }
}

/** One bounded blob, or null when the object does not exist. */
async function readBlob(context: RepositoryContext, object: string, options: GitOptions = {}): Promise<{ text: string | null; tooLarge: boolean } | null> {
  const size = await runGit(context.projectReal, ['cat-file', '-s', object], 128, options);
  if (size.code !== 0) return null;
  const bytes = Number(decode(size.stdout).trim());
  if (!Number.isFinite(bytes) || bytes > MAX_DIFF_SIDE_BYTES) return { text: null, tooLarge: true };
  const content = await runGit(context.projectReal, ['cat-file', 'blob', object], MAX_DIFF_SIDE_BYTES + 1, options);
  if (content.code !== 0) throw new Error(content.stderr || 'The Git base could not be read');
  return { text: textFromBytes(content.stdout), tooLarge: false };
}

async function readHeadFile(context: RepositoryContext, relative: string, oid = 'HEAD', options: GitOptions = {}): Promise<{ text: string | null; tooLarge: boolean }> {
  return await readBlob(context, `${oid}:${repositoryPath(context, relative)}`, options) ?? { text: '', tooLarge: false };
}

/** Index stages 1-3 of an unmerged path; none when a present side is binary, too large or unreadable. */
async function readConflictStages(context: RepositoryContext, relative: string): Promise<ProjectGitDiff['conflict']> {
  const object = repositoryPath(context, relative);
  const skip = (reason: string): undefined => { logInfo(`review: no three-way view for ${relative}: ${reason}`); };
  // Which stages the index holds, apart from reading them: only an unlisted stage is a side without the file.
  // A listing that fails, times out or is not UTF-8 leaves out only the three-way view, never the diff.
  let listing: string;
  try {
    const listed = await runGit(context.projectReal, ['ls-files', '-u', '-z', '--full-name', '--', `:(top,literal)${object}`]);
    if (listed.code !== 0) return skip('the index could not be read');
    listing = decode(listed.stdout);
  } catch (error) {
    return skip(`the index could not be read (${error instanceof Error ? error.message : String(error)})`);
  }
  const stages = new Map(listing.split('\0').map(entry => /^\d+ ([0-9a-f]+) ([123])\t(.*)$/s.exec(entry))
    .filter(match => match?.[3] === object).map(match => [Number(match![2]), match![1]!] as const));
  if (!stages.size) return skip('it is no longer unmerged');
  const names = ['base', 'ours', 'theirs'];
  // Read by the listed object ids, so an index changed in between cannot mix two states. A read
  // that fails part way counts as unreadable: the diff itself must still load.
  const sides = await Promise.all([1, 2, 3].map(stage => {
    const oid = stages.get(stage);
    return oid ? readBlob(context, oid).catch(() => null) : undefined;
  }));
  for (const [index, side] of sides.entries()) {
    if (side === null) return skip(`${names[index]} could not be read`);
    if (side?.tooLarge) return skip(`${names[index]} is too large`);
    if (side && side.text === null) return skip(`${names[index]} is binary`);
  }
  const [base, ours, theirs] = sides.map(side => side?.text ?? null);
  return { base: base ?? null, ours: ours ?? null, theirs: theirs ?? null };
}

async function readWorkingFile(projectId: string, relative: string): Promise<{ text: string | null; tooLarge: boolean }> {
  const result = await readWorkingBytes(projectId, relative, MAX_DIFF_SIDE_BYTES);
  return { text: result.tooLarge ? null : textFromBytes(result.bytes), tooLarge: result.tooLarge };
}

export async function readProjectGitDiff(projectId: string, relativePath: string, baseRef?: string, expectedRevision?: string): Promise<ProjectGitDiff> {
  const snapshot = await readProjectGitSnapshot(projectId, baseRef);
  if (snapshot.state !== 'ready') throw new Error(snapshot.message || 'This folder is not a Git repository');
  if (expectedRevision && snapshot.revision !== expectedRevision) throw new Error('The Git comparison changed; refresh Review');
  const change = snapshot.changes.find(entry => entry.path === relativePath);
  if (!change) throw new Error('This file is no longer changed');
  const context = await repositoryContext(projectId);
  if (!context) throw new Error('This folder is not a Git repository');
  const checkpoint = snapshot.comparison?.checkpoint === true;
  const base = change.status === 'A' || change.status === 'U'
    ? { text: '', tooLarge: false }
    : await readHeadFile(context, change.previousPath ?? change.path, snapshot.comparison?.baseOid, { noReplaceObjects: checkpoint });
  const current = change.status === 'D'
    ? { text: '', tooLarge: false }
    : snapshot.comparison && !checkpoint
      ? await readHeadFile(context, change.path, snapshot.comparison.headOid)
      // A conflict deleted on both sides has no working file; its diff is the HEAD side removed.
      : change.status === 'C'
        ? await readWorkingFile(projectId, change.path).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' || /not found|no longer|does not exist/i.test(String((error as Error)?.message))) return { text: '', tooLarge: false };
          throw error;
        })
        : await readWorkingFile(projectId, change.path);
  const tooLarge = base.tooLarge || current.tooLarge;
  const binary = change.binary || (!tooLarge && (base.text === null || current.text === null));
  const conflict = change.status === 'C' && !snapshot.comparison ? await readConflictStages(context, change.path) : undefined;
  return {
    projectId, status: change.status, path: change.path, previousPath: change.previousPath,
    additions: change.additions, deletions: change.deletions, binary, tooLarge,
    baseText: binary || tooLarge ? null : base.text,
    currentText: binary || tooLarge ? null : current.text,
    note: tooLarge ? 'This diff is too large to display.' : binary ? 'Binary diff · preview unavailable' : undefined,
    ...(conflict ? { conflict } : {})
  };
}

type WatchFactory = (nativePath: string, listener: () => void, recursive?: boolean) => FSWatcher;

async function collectGitDirectories(root: string, output: Set<string>, limit = 96): Promise<void> {
  if (output.size >= limit) return;
  try {
    const stat = await fs.lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    output.add(root);
    const entries = await fs.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (output.size >= limit) return;
      if (entry.isDirectory() && !entry.isSymbolicLink()) await collectGitDirectories(path.join(root, entry.name), output, limit);
    }
  } catch { /* Optional Git metadata directories may not exist yet. */ }
}

/** Watches Git metadata only as an invalidation signal. Git remains the sole source of truth. */
export class ProjectGitWatchSet {
  private watchers: FSWatcher[] = [];
  private timer: NodeJS.Timeout | null = null;
  private generation = 0;
  private projectId: string | null = null;

  constructor(
    private readonly changed: (event: ProjectGitChanged) => void,
    private readonly watchFactory: WatchFactory = (nativePath, listener, recursive = false) =>
      watchFs(nativePath, { persistent: false, recursive }, listener)
  ) {}

  async sync(projectId: string | null): Promise<void> {
    if (projectId && this.projectId === projectId && this.watchers.length > 0) return;
    const generation = ++this.generation;
    this.closeWatchers();
    this.projectId = projectId;
    if (!projectId) return;
    let context: RepositoryContext | null;
    try { context = await repositoryContext(projectId); } catch { return; }
    if (!context || generation !== this.generation || this.projectId !== projectId) return;
    // One native recursive watch covers working-tree writes even when their folders are not
    // expanded in Files. It is active only while that project panel is open and is debounced
    // into a fresh Git read; it never infers a status from filesystem events.
    try {
      const watcher = this.watchFactory(context.projectReal, () => this.schedule(projectId), true);
      watcher.on('error', () => watcher.close());
      this.watchers.push(watcher);
    } catch { /* Refresh remains available on platforms without recursive native watching. */ }
    const candidates = new Set([context.gitDir, context.commonDir]);
    await collectGitDirectories(path.join(context.commonDir, 'refs'), candidates);
    await collectGitDirectories(path.join(context.commonDir, 'logs', 'refs'), candidates);
    for (const candidate of candidates) {
      try {
        if (!(await fs.stat(candidate)).isDirectory()) continue;
        const watcher = this.watchFactory(candidate, () => this.schedule(projectId));
        watcher.on('error', () => watcher.close());
        if (generation !== this.generation || this.projectId !== projectId) { watcher.close(); return; }
        this.watchers.push(watcher);
      } catch { /* Missing optional refs/log directories do not prevent reconciliation. */ }
    }
  }

  close(): void {
    this.generation++;
    this.projectId = null;
    this.closeWatchers();
  }

  private schedule(projectId: string): void {
    if (this.projectId !== projectId) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.projectId === projectId) this.changed({ projectId });
    }, CHANGE_DEBOUNCE_MS);
  }

  private closeWatchers(): void {
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
