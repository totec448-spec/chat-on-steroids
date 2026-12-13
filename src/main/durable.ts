/**
 * Small durable JSON files in the app's user-data folder.
 *
 * Two things outlive a restart but are not session history: the multi-agent run's
 * state, and the queue of commands waiting for the Chrome extension. Both are tiny,
 * both are rewritten whole, and losing either one silently is the failure that matters
 * — a pending worker→prime message or a "resume in a new chat" command that evaporates
 * because the app was reopened is exactly the class of loss this app exists to prevent.
 *
 * So: write to a temp file, rename over the target (atomic on NTFS), and coalesce
 * bursts on a short timer so a chatty broker does not rewrite the file per message.
 * Reads normally return null on corruption so the app can start. Authority ledgers
 * can require strict reads: unreadable state must not become a fresh grant.
 */

import { constants, promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { logWarn } from './logger.js';

const WRITE_DELAY_MS = 300;
const RETRY_MAX_MS = 5_000;

let root = '';
let revision = 0;
const revisions = new Map<string, number>();
/** Process-local invalidation for projections owned by a named ledger. */
export function durableRevision(name: string): number {
  if (!revisions.has(name)) revisions.set(name, revision);
  return revisions.get(name)!;
}
interface PendingWrite {
  generation: number;
  value: unknown;
  snapshot?: () => unknown;
  background?: boolean;
  work?: Promise<void>;
  onPersisted?: () => void;
}

export interface DurableWriteOptions {
  /** Called exactly once when this generation (or its retained retry) reaches disk. */
  onPersisted?: () => void;
}

const pending = new Map<string, PendingWrite>();
const timers = new Map<string, NodeJS.Timeout>();
/** When each timer fires, so a nearer deadline can pull a later one forward. Read only while its timer exists. */
const timerDue = new Map<string, number>();
const retryAttempts = new Map<string, number>();
const inFlight = new Map<string, Promise<void>>();
let nextGeneration = 1;

export function initDurableStore(userDataDir: string): void {
  root = path.join(userDataDir, 'state');
  revisions.clear(); revision++;
}

function fileFor(name: string): string {
  if (!/^[a-z0-9-]{1,40}$/.test(name)) throw new Error(`Invalid durable state name: ${name}`);
  return path.join(root, `${name}.json`);
}

/** The cause last logged for each strict ledger that cannot be read, so a failure repeated every few seconds logs once. */
const strictReadFailures = new Map<string, string>();

export async function readDurable<T>(name: string, options: { strict?: boolean } = {}): Promise<T | null> {
  if (!root) return null;
  try {
    const raw = await fs.readFile(fileFor(name), 'utf8');
    const value = JSON.parse(raw) as T;
    // writeDurableNow(null) removes the file; an on-disk null is not that reset receipt.
    if (options.strict && value === null) throw new Error('Invalid null state');
    // A `null` file still fails strict reads, so a tolerant read of it does not end the failure.
    if (value !== null) strictReadFailures.delete(name);
    return value;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (options.strict && code !== 'ENOENT') {
      // The thrown error stays generic (callers match it). The log says which of the two causes it is:
      // a file that is there but not valid, or one the system would not let the app read.
      const cause = !code ? 'damaged' : SAFE_WRITE_FAILURE_CODES.has(code) ? code : 'read failed';
      if (strictReadFailures.get(name) !== cause) {
        strictReadFailures.set(name, cause);
        logWarn(`could not read ${name} state (${cause === 'damaged' ? 'the file is damaged: not valid JSON, or null' : cause}); it is left as it is`);
      }
      // JSON parser diagnostics can contain stored content. Keep the public error generic.
      const error = new Error(`Could not read ${name} state`) as Error & { damaged?: boolean };
      // Read, but not usable as state, as opposed to not readable right now.
      if (!code) error.damaged = true;
      throw error;
    }
    if (code && code !== 'ENOENT') {
      logWarn(`could not read ${name} state: ${(err as Error).message}`);
    } else if (!code && strictReadFailures.get(name) !== 'damaged') {
      // This read treats a file it cannot parse as no state at all, so a setting or link would vanish
      // without a trace. Say so once (the same memory as the strict read); the file is left as it is.
      strictReadFailures.set(name, 'damaged');
      logWarn(`could not read ${name} state (the file is damaged: not valid JSON); it is left as it is and read as empty`);
    }
    return null;
  }
}

function nextWrite(value: unknown): PendingWrite {
  return { generation: nextGeneration++, value };
}

/** Filesystem error messages include absolute user-data paths; logs retain only the safe code. */
const SAFE_WRITE_FAILURE_CODES = new Set([
  'EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAGAIN', 'EBUSY', 'ECONNREFUSED', 'ECONNRESET', 'EEXIST',
  'EHOSTUNREACH', 'EINTR', 'EINVAL', 'EIO', 'EISDIR', 'EMFILE', 'ENAMETOOLONG', 'ENETUNREACH',
  'ENFILE', 'ENODEV', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'ENOTEMPTY', 'ENOTSOCK', 'EOPNOTSUPP', 'EPIPE',
  'EPERM', 'EROFS', 'ETIMEDOUT', 'EXDEV'
]);
function safeWriteFailure(error: unknown): string {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && SAFE_WRITE_FAILURE_CODES.has(code) ? code : 'write failed';
}

function enqueue(name: string, write: () => Promise<void>): Promise<void> {
  const queued = (inFlight.get(name) ?? Promise.resolve()).then(write);
  // Only generations of the same file share a temp path and require serialization.
  // Cross-file transaction boundaries belong to the caller's explicit await.
  const tracked = queued.catch(() => undefined).then(() => {
    if (inFlight.get(name) === tracked) inFlight.delete(name);
  });
  inFlight.set(name, tracked);
  return queued;
}

/** Explicit recovery only: preserve the original before atomically replacing it.
 * The ledger owner must serialize validation and recovery with its other operations.
 * Unlike an ordinary write, failed recovery never schedules a replacement on retry.
 */
export async function recoverDurable(name: string, value: unknown): Promise<void> {
  if (!root) throw new Error('State storage is unavailable');
  const target = fileFor(name);
  const timer = timers.get(name);
  if (timer) clearTimeout(timer);
  timers.delete(name); pending.delete(name); retryAttempts.delete(name);
  await enqueue(name, async () => {
    // Do not replace a directory or follow a link out of the state store.
    if (!(await fs.lstat(target)).isFile()) throw new Error('State file is unavailable');
    await fs.copyFile(target, path.join(root, `${name}.recovery-${randomUUID()}.json`), constants.COPYFILE_EXCL);
    await fs.writeFile(`${target}.tmp`, JSON.stringify(value), 'utf8');
    await fs.rename(`${target}.tmp`, target);
  });
  revisions.set(name, ++revision);
}

function enqueueSlot(name: string, slot: PendingWrite): Promise<void> {
  if (slot.work) return slot.work;
  const work = enqueue(name, () => flushOne(name, slot));
  slot.work = work;
  const settled = (): void => { delete slot.work; };
  void work.then(settled, settled);
  return work;
}

function schedule(name: string, delay: number): void {
  if (!pending.has(name)) return;
  const existing = timers.get(name);
  if (existing) {
    // A booked later save does not hold back an earlier one: the nearer deadline wins.
    if ((timerDue.get(name) ?? 0) <= Date.now() + delay) return;
    clearTimeout(existing);
    timers.delete(name);
  }
  timerDue.set(name, Date.now() + delay);
  const timer = setTimeout(() => {
    timers.delete(name);
    const slot = pending.get(name);
    if (!slot) return;
    void enqueueSlot(name, slot).catch(() => scheduleRetry(name));
  }, delay);
  timer.unref?.();
  timers.set(name, timer);
}

function scheduleRetry(name: string): void {
  if (!pending.has(name) || timers.has(name)) return;
  const attempt = (retryAttempts.get(name) ?? 0) + 1;
  retryAttempts.set(name, attempt);
  const delay = Math.min(RETRY_MAX_MS, WRITE_DELAY_MS * 2 ** Math.min(attempt, 4));
  schedule(name, delay);
}

async function flushOne(name: string, slot: PendingWrite): Promise<void> {
  if (slot.background && pending.get(name) !== slot) return;
  const target = fileFor(name);
  const tmp = `${target}.tmp`;
  try {
    // Capture once, synchronously at the write boundary. A failed disk write retries this
    // exact value; later live mutations must not silently alter its generation.
    if (slot.snapshot) {
      slot.value = slot.snapshot();
      delete slot.snapshot;
    }
    await fs.mkdir(root, { recursive: true });
    if (slot.value === null) {
      await fs.rm(target, { force: true });
    } else {
      await fs.writeFile(tmp, JSON.stringify(slot.value), 'utf8');
      await fs.rename(tmp, target);
    }
  } catch (err) {
    logWarn(`could not save ${name} state: ${safeWriteFailure(err)}`);
    throw err;
  }

  // A newer generation may have arrived while this one was on disk. Completing the older
  // write is still useful, but it must never erase the newer pending snapshot.
  revisions.set(name, ++revision);
  if (pending.get(name)?.generation === slot.generation) {
    pending.delete(name);
    retryAttempts.delete(name);
  }
  // The caller's generation reached disk even when a newer generation superseded its
  // pending slot in the meantime. Its receipt must not be lost in that race.
  const onPersisted = slot.onPersisted;
  delete slot.onPersisted;
  try { onPersisted?.(); }
  catch { logWarn(`could not notify after ${name} state save`); }
}

/** Queues a write. Repeated calls before the timer fires collapse into one. */
export function writeDurableSoon(name: string, value: unknown): void {
  if (!root) return;
  pending.set(name, { ...nextWrite(value), background: true });
  if (timers.has(name)) return;
  schedule(name, WRITE_DELAY_MS);
}

/** Coalesces background projections before allocating a snapshot. Never use for a commit barrier. */
export function writeDurableSnapshotSoon(name: string, snapshot: () => unknown, delayMs = WRITE_DELAY_MS): void {
  if (!root) return;
  pending.set(name, { ...nextWrite(undefined), snapshot, background: true });
  // A longer delay is for a change that only refreshes a timestamp; a later short one still saves sooner.
  schedule(name, delayMs);
}

/**
 * Atomically writes one named state before returning.
 *
 * Used for transaction intent immediately before another durable commit: a debounced
 * snapshot is correct for ordinary progress, but cannot close a crash window between two
 * files when recovery needs to know which side of the boundary the process reached.
 */
export async function writeDurableNow(name: string, value: unknown, options: DurableWriteOptions = {}): Promise<void> {
  if (!root) return;
  const timer = timers.get(name);
  if (timer) {
    clearTimeout(timer);
    timers.delete(name);
  }
  const slot = { ...nextWrite(value), ...(options.onPersisted ? { onPersisted: options.onPersisted } : {}) };
  pending.set(name, slot);
  try {
    // Flush this exact generation even if a newer debounced value arrives while it waits in
    // the serialization queue. Transactional callers need proof that *their* boundary landed,
    // not merely that some later state happened to be written instead.
    await enqueueSlot(name, slot);
  } catch (err) {
    // Keep the newest pending generation recoverable. Callers which deliberately roll a
    // failed staged transition back can supersede it by queueing their safe snapshot.
    scheduleRetry(name);
    throw err;
  }
}

/** Writes everything queued right now. Called before the app quits, and by tests. */
export async function flushDurable(): Promise<void> {
  for (const [name, timer] of timers) {
    clearTimeout(timer);
    timers.delete(name);
  }
  // A failed background write deliberately survives without a timer until retry scheduling,
  // so shutdown must look at pending state itself rather than treating `timers` as authority.
  for (;;) {
    const entries = [...pending.entries()];
    const active = [...inFlight.values()];
    if (entries.length === 0 && active.length === 0) return;
    // Start pending independent files before waiting for a busy file. Reuse an admitted
    // generation's promise so shutdown cannot write an immediate commit twice.
    const results = await Promise.allSettled([...active, ...entries.map(([name, slot]) => enqueueSlot(name, slot))]);
    // Every independent file gets its shutdown attempt, even when another fails.
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

/** Test seam: drops queued writes without touching disk. */
export function resetDurableForTests(): void {
  strictReadFailures.clear();
  revisions.clear(); revision++;
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  pending.clear();
  retryAttempts.clear();
  root = '';
  nextGeneration = 1;
  inFlight.clear();
}
