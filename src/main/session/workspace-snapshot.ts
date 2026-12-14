import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { rawPromises as fs } from '../rawfs.js';

const execFileAsync = promisify(execFile);
const SNAPSHOT_TIMEOUT_MS = 400;
const MAX_ENTRIES = 20;
const MAX_SNAPSHOT_LINES = 10;

async function readGitSummary(realDir: string): Promise<string | null> {
  try {
    await fs.access(path.join(realDir, '.git'));
  } catch {
    return null;
  }
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-b'], {
      cwd: realDir,
      timeout: SNAPSHOT_TIMEOUT_MS,
      windowsHide: true,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' }
    });
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    const branchLine = lines[0]?.startsWith('## ') ? lines[0].slice(3).trim() : 'unknown';
    const dirtyCount = Math.max(0, lines.length - 1);
    return `Git: ${branchLine} (${dirtyCount === 0 ? 'clean' : `${dirtyCount} changed`})`;
  } catch {
    return null;
  }
}

/**
 * Compact, bounded workspace snapshot injected once on turn 1 so Instant models start
 * with directory layout and git branch/dirty state without an extra discovery round-trip.
 */
export async function captureWorkspaceSnapshot(realDir: string): Promise<string> {
  try {
    const dirents = await fs.readdir(realDir, { withFileTypes: true });
    const sorted = [...dirents]
      .filter((entry) => entry.name !== '.git' && entry.name !== 'node_modules')
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const shown = sorted.slice(0, MAX_ENTRIES).map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
    const more = sorted.length > MAX_ENTRIES ? ` (+${sorted.length - MAX_ENTRIES} more)` : '';
    const gitSummary = await readGitSummary(realDir);

    const lines = ['[Workspace snapshot]'];
    if (gitSummary) lines.push(gitSummary);
    lines.push(
      shown.length > 0
        ? `Top-level (${sorted.length}): ${shown.join(', ')}${more}`
        : 'Top-level: (empty directory)'
    );
    return lines.slice(0, MAX_SNAPSHOT_LINES).join('\n');
  } catch {
    return '';
  }
}
