import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { logWarn } from '../logger.js';
import { rawPromises as fs } from '../rawfs.js';

const execFileAsync = promisify(execFile);
const SNAPSHOT_TIMEOUT_MS = 400;
const MAX_ENTRIES = 20;
const MAX_SCAN_ENTRIES = 256;
const MAX_SNAPSHOT_LINES = 10;

const INHERITED_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR'
] as const;

function sanitizeSnapshotToken(value: string): string {
  return value.replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, ' ').trim() || '(unnamed)';
}

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
  for (const key of INHERITED_GIT_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

async function readGitSummary(realDir: string, timeoutMs = SNAPSHOT_TIMEOUT_MS): Promise<string | null> {
  try {
    await fs.access(path.join(realDir, '.git'));
  } catch {
    return null;
  }
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', 'status', '--porcelain=v1', '-b'],
      {
        cwd: realDir,
        timeout: timeoutMs,
        windowsHide: true,
        env: sanitizedGitEnv()
      }
    );
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    const rawBranch = lines[0]?.startsWith('## ') ? lines[0].slice(3).trim() : 'unknown';
    const branchLine = sanitizeSnapshotToken(rawBranch);
    const dirtyCount = Math.max(0, lines.length - 1);
    return `Git: ${branchLine} (${dirtyCount === 0 ? 'clean' : `${dirtyCount} changed`})`;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logWarn(`workspace-snapshot: git status skipped for ${realDir}: ${msg}`);
    return null;
  }
}

/**
 * Compact, bounded workspace snapshot injected once on turn 1 so Instant models start
 * with directory layout and git branch/dirty state without an extra discovery round-trip.
 */
export async function captureWorkspaceSnapshot(realDir: string, options?: { timeoutMs?: number }): Promise<string> {
  try {
    const collected: Array<{ name: string; isDir: boolean }> = [];
    let scanCapped = false;
    const dir = await fs.opendir(realDir);
    try {
      for await (const entry of dir) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        if (collected.length >= MAX_SCAN_ENTRIES) {
          scanCapped = true;
          break;
        }
        collected.push({
          name: sanitizeSnapshotToken(entry.name),
          isDir: entry.isDirectory()
        });
      }
    } finally {
      await dir.close().catch(() => undefined);
    }

    collected.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
    const shown = collected.slice(0, MAX_ENTRIES).map((entry) => (entry.isDir ? `${entry.name}/` : entry.name));
    const more = scanCapped
      ? ` (+>${MAX_SCAN_ENTRIES - MAX_ENTRIES} more)`
      : collected.length > MAX_ENTRIES
        ? ` (+${collected.length - MAX_ENTRIES} more)`
        : '';
    const gitSummary = await readGitSummary(realDir, options?.timeoutMs);

    const lines = ['[Workspace snapshot]'];
    if (gitSummary) lines.push(gitSummary);
    lines.push(
      shown.length > 0
        ? `Top-level (${scanCapped ? `${MAX_SCAN_ENTRIES}+` : collected.length}): ${shown.join(', ')}${more}`
        : 'Top-level: (empty directory)'
    );
    return lines.slice(0, MAX_SNAPSHOT_LINES).join('\n');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logWarn(`workspace-snapshot: capture skipped for ${realDir}: ${msg}`);
    return '';
  }
}
