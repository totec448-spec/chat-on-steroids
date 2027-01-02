/**
 * Tunnel clients left behind by an app that was killed or crashed (2027-01-02).
 *
 * They keep asking the control plane for work on the same tunnel, so after a restart part of ChatGPT's tool calls went to
 * an app that no longer existed: calls timed out, and the chat carried on without its tools. Linux only, where the parent
 * of such a process is plain to read. A client whose own app still runs is never one of these.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { logInfo } from '../logger.js';

const PARENTS_OF_ORPHANS = new Set(['systemd', 'init']);

export async function orphanedTunnelClients(tunnelId: string, procRoot = '/proc', uid = process.getuid?.()): Promise<number[]> {
  if (!tunnelId || uid === undefined) return [];
  const found: number[] = [];
  for (const entry of await fs.readdir(procRoot).catch(() => [] as string[])) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const args = (await fs.readFile(path.join(procRoot, entry, 'cmdline'), 'utf8')).split('\0');
      if (path.basename(args[0] ?? '') !== 'tunnel-client' || !args.includes(tunnelId)) continue;
      const status = await fs.readFile(path.join(procRoot, entry, 'status'), 'utf8');
      if (Number(/^Uid:\s+(\d+)/m.exec(status)?.[1] ?? -1) !== uid) continue;
      const parent = /^PPid:\s+(\d+)/m.exec(status)?.[1];
      const name = (await fs.readFile(path.join(procRoot, parent!, 'comm'), 'utf8')).trim();
      if (PARENTS_OF_ORPHANS.has(name)) found.push(Number(entry));
    } catch { /* gone, or not readable: not ours to stop */ }
  }
  return found;
}

export async function stopOrphanedTunnelClients(tunnelId: string, tag: string): Promise<void> {
  if (process.platform !== 'linux') return;
  for (const pid of await orphanedTunnelClients(tunnelId)) {
    try {
      process.kill(pid, 'SIGTERM');
      logInfo(`${tag}: stopped a tunnel client (process ${pid}) left behind by an app that is no longer running`);
    } catch { /* already gone */ }
  }
}
