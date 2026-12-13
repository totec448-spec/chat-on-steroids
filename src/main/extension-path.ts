/**
 * Where the Chrome extension lives on this machine.
 *
 * Chrome loads an unpacked extension from a real folder, so the extension cannot live
 * inside the asar — it ships as an extraResource and is copied out verbatim by the
 * package. Development can point Chrome at the repo's own `extension/`, but a packaged
 * build first mirrors `resources/extension` into the app's stable per-user data directory.
 * That extra hop matters on Linux AppImage: `process.resourcesPath` lives in a temporary
 * mount which disappears when the app exits, while Chrome remembers the exact folder used
 * for Load unpacked. The per-user copy keeps that path stable on every desktop OS and is
 * refreshed from the package on every launch/update.
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { logWarn } from './logger.js';

const MATERIALIZED_FINGERPRINT = '.chat-on-steroids-source';
const PUBLISH_LAST = new Set(['manifest.json', MATERIALIZED_FINGERPRINT]);

function extensionFingerprint(root: string, ignorePublishedMarker = false): string {
  const hash = createHash('sha256');
  const visit = (dir: string, relativeDir = ''): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = relativeDir ? path.posix.join(relativeDir, entry.name) : entry.name;
      if (ignorePublishedMarker && relative === MATERIALIZED_FINGERPRINT) {
        if (!entry.isFile()) throw new Error('Invalid published extension marker');
        continue;
      }
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        hash.update(`d\0${relative}\0`);
        visit(absolute, relative);
      } else if (entry.isFile()) {
        hash.update(`f\0${relative}\0`);
        hash.update(readFileSync(absolute));
        hash.update('\0');
      } else {
        // The shipped extension is plain files/directories. Refuse an unexpected special entry
        // instead of materializing host-dependent links/devices into Chrome's trusted folder.
        throw new Error(`Unsupported extension entry: ${relative}`);
      }
    }
  };
  visit(root);
  return hash.digest('hex');
}

function validExtension(dir: string): boolean {
  try {
    return statSync(path.join(dir, 'manifest.json')).isFile();
  } catch {
    return false;
  }
}

function materializedFingerprint(dir: string): string | null {
  const marker = path.join(dir, MATERIALIZED_FINGERPRINT);
  if (entryKind(marker) !== 'file') return null;
  let descriptor: number | null = null;
  try {
    descriptor = openSync(marker, 'r');
    const stat = fstatSync(descriptor);
    // A corrupted marker must never make the main process read unbounded bytes.
    if (!stat.isFile() || stat.size > 128) return null;
    const bytes = Buffer.alloc(129);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(descriptor, bytes, length, bytes.length - length, length);
      if (!read) break;
      length += read;
    }
    if (length > 128) return null;
    return bytes.toString('utf8', 0, length).trim() || null;
  } catch {
    return null;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

/** A manifest and the marker can both survive a partial recursive copy. Verify that every
 * published byte matches the marker before treating a recovery tree as complete. */
function completeMaterializedExtension(dir: string): boolean {
  const expected = materializedFingerprint(dir);
  if (!expected || !/^[a-f0-9]{64}$/.test(expected)) return false;
  try {
    return entryKind(dir) === 'directory' &&
      entryKind(path.join(dir, 'manifest.json')) === 'file' &&
      entryKind(path.join(dir, MATERIALIZED_FINGERPRINT)) === 'file' &&
      extensionFingerprint(dir, true) === expected;
  } catch {
    return false;
  }
}

type EntryKind = 'directory' | 'file' | 'other' | 'missing';

function entryKind(target: string): EntryKind {
  try {
    const stat = lstatSync(target);
    if (stat.isDirectory()) return 'directory';
    if (stat.isFile()) return 'file';
    return 'other';
  } catch {
    return 'missing';
  }
}

/** Old installations have no fingerprint marker. An unreadable or malformed marker is not
 * legacy data: only a genuinely absent marker permits the historical best-effort fallback. */
function legacyExtension(dir: string): boolean {
  if (entryKind(dir) !== 'directory' || entryKind(path.join(dir, 'manifest.json')) !== 'file') return false;
  try {
    lstatSync(path.join(dir, MATERIALIZED_FINGERPRINT));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function usablePublishedExtension(dir: string): boolean {
  // An interrupted in-place recovery may leave a legacy folder with its manifest but
  // mixed scripts. The sibling refusal survives repeated lookups and app restarts.
  return completeMaterializedExtension(dir) ||
    (entryKind(`${dir}.recovery-incomplete`) === 'missing' && legacyExtension(dir));
}

function ensureDirectory(target: string): void {
  const kind = entryKind(target);
  if (kind === 'directory') return;
  if (kind !== 'missing') rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
}

/**
 * Replaces one extension file without ever replacing the published extension root itself.
 *
 * A temporary sibling means readers see either the previous complete file or the next complete
 * file. Windows rename cannot replace an existing destination, so remove the old leaf only after
 * the temporary copy is complete. `manifest.json` is published last by syncTreeInPlace(), which
 * keeps Chrome from observing a new manifest before the matching scripts/resources exist.
 */
function replaceFile(source: string, target: string): void {
  ensureDirectory(path.dirname(target));
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.cos-next-${process.pid}`);
  rmSync(temporary, { recursive: true, force: true });
  copyFileSync(source, temporary);
  chmodSync(temporary, statSync(source).mode);
  const kind = entryKind(target);
  if (kind !== 'missing') rmSync(target, { recursive: true, force: true });
  renameSync(temporary, target);
}

/**
 * Synchronizes a fully staged tree while preserving `target`'s directory inode.
 *
 * Snap Chromium exposes a user-picked unpacked extension through xdg-document-portal. That
 * portal grant is attached to the directory the user selected, not merely its pathname. Renaming
 * `userData/extension` out of the way during an app update therefore leaves Chrome remembering a
 * `/run/user/.../doc/.../extension` alias whose backing directory has been deleted. Keep the root
 * directory in place and replace only its children. A complete backup remains beside it until the
 * synchronization succeeds, so an interrupted update is restored on the next launch.
 */
function syncTreeInPlace(source: string, target: string, root = true): void {
  ensureDirectory(target);
  const sourceEntries = readdirSync(source, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const sourceNames = new Set(sourceEntries.map((entry) => entry.name));
  const ordinary = sourceEntries.filter((entry) => !root || !PUBLISH_LAST.has(entry.name));
  const final = root ? sourceEntries.filter((entry) => PUBLISH_LAST.has(entry.name)) : [];

  const publish = (entry: (typeof sourceEntries)[number]): void => {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      syncTreeInPlace(from, to, false);
      return;
    }
    if (!entry.isFile()) throw new Error(`Unsupported staged extension entry: ${entry.name}`);
    replaceFile(from, to);
  };

  for (const entry of ordinary) publish(entry);
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (sourceNames.has(entry.name)) continue;
    rmSync(path.join(target, entry.name), { recursive: true, force: true });
  }
  for (const entry of final) publish(entry);
}

/** Recover a whole candidate, then compare actual bytes before discarding the only backup.
 * Keep the published root inode when it exists (Chrome's Linux portal grant owns that inode). */
function restoreExtensionTree(source: string, stable: string, verified: boolean): void {
  const expected = extensionFingerprint(source);
  const refusal = `${stable}.recovery-incomplete`;
  const hadRefusal = entryKind(refusal) !== 'missing';
  const publishedDirectory = entryKind(stable) === 'directory';
  const needsRefusal = publishedDirectory && (legacyExtension(stable) || !verified);
  // Write the guard before touching any published child. An unchanged legacy tree may
  // recover its old fallback if the first copy fails without changing its bytes.
  let before: string | null = null;
  if (needsRefusal && !hadRefusal) {
    try { before = extensionFingerprint(stable); }
    catch { logWarn('extension recovery: unreadable legacy baseline; verifying recovery source under refusal guard'); }
  }
  if (needsRefusal && !hadRefusal) {
    writeFileSync(refusal, 'incomplete', { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true });
  }
  try {
    if (publishedDirectory) syncTreeInPlace(source, stable);
    else {
      rmSync(stable, { recursive: true, force: true });
      cpSync(source, stable, { recursive: true, force: true });
    }
    if (!validExtension(stable) || extensionFingerprint(stable) !== expected ||
        (verified && !completeMaterializedExtension(stable))) {
      throw new Error('Extension recovery copy did not match its verified source');
    }
    // Both verified recovery and a byte-for-byte legacy rollback clear the refusal;
    // an unverified legacy folder is never re-exposed while a refusal survives.
    if (entryKind(refusal) !== 'missing') rmSync(refusal, { force: true });
  } catch (error) {
    if (!hadRefusal && before !== null) {
      try {
        if (extensionFingerprint(stable) === before) rmSync(refusal, { force: true });
      } catch { /* uncertain restoration must remain refused */ }
    }
    throw error;
  }
}

function recoverInterruptedMaterialization(stable: string, stage: string, backup: string): void {
  // An interrupted backup copy only writes to .old.tmp, which is never recovery authority.
  try {
    rmSync(`${backup}.tmp`, { recursive: true, force: true });
  } catch {
    logWarn('extension recovery: incomplete .old.tmp cleanup failed; checking verified copies');
  }
  const oldVerified = completeMaterializedExtension(backup);
  const stableVerified = completeMaterializedExtension(stable);
  const stageVerified = completeMaterializedExtension(stage);

  // The committed publication is authoritative. A leftover backup can be older when
  // cleanup failed after successful publication; never replace verified stable with it.
  if (stableVerified) {
    if (validExtension(backup)) logWarn('extension recovery: ignored incomplete .old copy; verified published tree retained');
    if (validExtension(stage) && !stageVerified) logWarn('extension recovery: ignored incomplete .new copy; verified published tree retained');
  } else if (oldVerified) {
    restoreExtensionTree(backup, stable, true);
    logWarn('extension recovery: restored verified .old after interrupted publication');
  } else if (stageVerified) {
    if (entryKind(stable) === 'directory') restoreExtensionTree(stage, stable, true);
    else {
      rmSync(stable, { recursive: true, force: true });
      renameSync(stage, stable);
      if (!completeMaterializedExtension(stable)) throw new Error('Promoted extension did not match its verified stage');
    }
    logWarn('extension recovery: completed verified .new after interrupted publication');
  } else if (legacyExtension(backup)) {
    // An unmarked .old may originate from the old rename-based updater. Preserve that recovery
    // path, but never classify a present-invalid marker as an old-format backup.
    restoreExtensionTree(backup, stable, false);
    logWarn('extension recovery: restored legacy .old after interrupted publication');
  } else if (!usablePublishedExtension(stable)) {
    // All candidates are unproved. Keep them intact for a retry with a valid shipped package.
    if (validExtension(backup) || validExtension(stage)) {
      logWarn('extension recovery: no verified published, staged or backup copy; waiting for package');
    }
    return;
  }

  // A crash between a verified publication and guard cleanup is safe to recover:
  // its source marker proves the tree independently of the abandoned refusal.
  if (completeMaterializedExtension(stable) && entryKind(`${stable}.recovery-incomplete`) !== 'missing') {
    try { rmSync(`${stable}.recovery-incomplete`, { force: true }); }
    catch { logWarn('extension recovery: verified published tree retained despite refusal cleanup failure'); }
  }

  // Successful recovery/retention. Neither candidate is now needed and both may have been
  // incomplete. Cleanup is last, after publication was proved or a legacy copy was restored.
  for (const candidate of [backup, stage]) {
    try { rmSync(candidate, { recursive: true, force: true }); }
    catch { logWarn('extension recovery: verified publication retained despite cleanup failure'); }
  }
}

/**
 * Refreshes the Chrome-visible copy transactionally while keeping its pathname stable.
 *
 * Copying package files directly into a folder Chrome already remembers makes an update
 * destructive before it is known-good: a stale destination shape, disk error, or interrupted
 * copy can leave a mixture of two extension versions. Stage and fingerprint the complete source
 * first, and keep a complete rollback copy while synchronizing the published folder in place.
 * Preserving that directory inode is load-bearing for sandboxed Chromium: its document-portal
 * grant can otherwise keep pointing at the renamed/deleted old directory even though the visible
 * pathname is unchanged.
 */
function materializePackagedExtension(bundled: string, stable: string): string | null {
  const stage = `${stable}.new`;
  const backup = `${stable}.old`;
  const backupTemporary = `${backup}.tmp`;
  mkdirSync(path.dirname(stable), { recursive: true });
  try {
    recoverInterruptedMaterialization(stable, stage, backup);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logWarn(`extension recovery: failed; ${entryKind(`${stable}.recovery-incomplete`) !== 'missing'
      ? 'refused incomplete legacy publication' : 'retained unchanged published tree'}; ${reason.slice(0, 240)}`);
    throw error;
  }

  // The package is the update source, not the only usable copy. If an installed resource is
  // damaged after a successful earlier materialization, keep exposing the last-known-good stable
  // folder so Chrome and Finder do not lose a working extension merely because refresh is broken.
  if (!validExtension(bundled)) return usablePublishedExtension(stable) ? stable : null;
  const fingerprint = extensionFingerprint(bundled);
  if (materializedFingerprint(stable) === fingerprint && completeMaterializedExtension(stable)) return stable;
  rmSync(stage, { recursive: true, force: true });

  let publishing = false;
  try {
    cpSync(bundled, stage, { recursive: true, force: true });
    if (!validExtension(stage) || extensionFingerprint(stage) !== fingerprint)
      throw new Error('Staged extension did not match its shipped source');
    writeFileSync(path.join(stage, MATERIALIZED_FINGERPRINT), fingerprint, { encoding: 'utf8', mode: 0o600 });
    if (!completeMaterializedExtension(stage)) throw new Error('Staged extension failed integrity check');

    // Only now is the replacement complete. A valid published copy becomes the rollback
    // authority before any of its children change. Copying rather than renaming is deliberate:
    // Chrome's document-portal grant must keep referring to the published root inode.
    const hadPublishedDirectory = entryKind(stable) === 'directory';
    rmSync(backupTemporary, { recursive: true, force: true });
    rmSync(backup, { recursive: true, force: true });
    if (usablePublishedExtension(stable)) {
      const before = extensionFingerprint(stable);
      const verifiedBefore = completeMaterializedExtension(stable);
      cpSync(stable, backupTemporary, { recursive: true, force: true });
      if (extensionFingerprint(backupTemporary) !== before) throw new Error('Incomplete extension backup copy');
      // Copy equality is not a completeness proof: a legacy installation may be
      // missing scripts already. Never manufacture a trusted marker for its backup.
      if (verifiedBefore ? !completeMaterializedExtension(backupTemporary) : !legacyExtension(backupTemporary))
        throw new Error('Extension backup lost its source integrity classification');
      renameSync(backupTemporary, backup);
      if (verifiedBefore ? !completeMaterializedExtension(backup) : !legacyExtension(backup))
        throw new Error('Published extension backup lost its source integrity classification');
    }

    publishing = true;
    if (hadPublishedDirectory) {
      syncTreeInPlace(stage, stable);
      if (materializedFingerprint(stable) !== fingerprint || !completeMaterializedExtension(stable))
        throw new Error('Published extension did not match staged source');
    } else {
      rmSync(stable, { recursive: true, force: true });
      renameSync(stage, stable);
      if (materializedFingerprint(stable) !== fingerprint || !completeMaterializedExtension(stable))
        throw new Error('New extension root did not match staged source');
    }
  } catch {
    // Before publication no child of stable was changed. A partial backup is never authority.
    if (!publishing) {
      logWarn('extension materialization: staging or backup failed before publication; retained previous copy');
      return usablePublishedExtension(stable) ? stable : null;
    }
    // A verified backup is trusted. A legacy backup is still a byte-identical
    // rollback of the old installation, but remains unmarked and cannot confer
    // update readiness on an incomplete legacy tree.
    const verifiedBackup = completeMaterializedExtension(backup);
    if (verifiedBackup || legacyExtension(backup)) {
      try {
        restoreExtensionTree(backup, stable, verifiedBackup);
      } catch {
        logWarn('extension materialization: rollback incomplete; verified recovery copy retained');
        return null;
      }
      for (const candidate of [stage, backup]) {
        try { rmSync(candidate, { recursive: true, force: true }); }
        catch { logWarn('extension materialization: restored verified previous copy despite cleanup failure'); }
      }
      logWarn('extension materialization: failed publication restored verified previous copy');
      return stable;
    }
    if (completeMaterializedExtension(stable)) return stable;
    logWarn('extension materialization: no verified rollback; staged recovery copy retained');
    return null;
  }
  // The new published tree has been verified. Cleanup errors must not enter the rollback
  // branch and undo an otherwise successful installation.
  try {
    rmSync(backup, { recursive: true, force: true });
    rmSync(stage, { recursive: true, force: true });
  } catch {
    logWarn('extension materialization: verified publication retained despite cleanup failure');
  }
  if (entryKind(`${stable}.recovery-incomplete`) !== 'missing') {
    try { rmSync(`${stable}.recovery-incomplete`, { force: true }); }
    catch { logWarn('extension materialization: verified published tree retained despite refusal cleanup failure'); }
  }
  return stable;
}

/**
 * The folder to open for chrome://extensions → Load unpacked, or null if it is missing.
 *
 * Packaged first: in an installed build the source tree is not present at all, and in a
 * dev run process.resourcesPath points into Electron's own resources, where there is no
 * extension folder — so the checkout path is what answers there.
 */
export function extensionDir(): string | null {
  if (app.isPackaged) {
    const bundled = path.join(process.resourcesPath, 'extension');
    const stable = path.join(app.getPath('userData'), 'extension');
    try {
      return materializePackagedExtension(bundled, stable);
    } catch {
      // Fingerprinting itself can fail if the packaged resource is damaged. A previously
      // materialized extension remains useful and must not be hidden merely because the update
      // source is unreadable.
      return usablePublishedExtension(stable) ? stable : null;
    }
  }

  const candidates = [
    path.join(app.getAppPath(), 'extension'),
    path.join(process.cwd(), 'extension'),
    path.join(process.resourcesPath, 'extension')
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'manifest.json'))) return candidate;
  }
  return null;
}

/**
 * The folder this app shipped the extension in, without materializing anything.
 *
 * `extensionDir()` cannot answer this: in a packaged app it materializes the folder as a side
 * effect, which is right for "where should Chrome load it from" and wrong for "what did I ship".
 * Each root is read where it is used, because `process.resourcesPath` is undefined outside
 * Electron and must not stop the other candidates from answering.
 */
function shippedExtensionDir(): string | null {
  const candidates = app.isPackaged
    ? [() => path.join(process.resourcesPath, 'extension'), () => path.join(app.getPath('userData'), 'extension')]
    : [() => path.join(app.getAppPath(), 'extension'), () => path.join(process.cwd(), 'extension')];
  for (const candidate of candidates) {
    try {
      const dir = candidate();
      if (validExtension(dir)) return dir;
    } catch {
      // A root this host does not have is not an error; the next one may still answer.
    }
  }
  return null;
}

/**
 * The build stamp this app ships, as written by scripts/write-extension-stamp.mjs at packaging
 * time — the same file the extension's worker reports in `x-extension-build`, so the two are
 * comparable without either end hashing anything at runtime.
 *
 * Null in a development checkout that was never packaged: there is no stamp to compare, and the
 * comparisons that use this stay silent, exactly as they were before there was one. Read once
 * and remembered, because the file cannot change under a running app and this sits on the path
 * that greets every extension request.
 */
let shippedStamp: string | null | undefined;
export function shippedExtensionBuild(): string | null {
  if (shippedStamp !== undefined) return shippedStamp;
  shippedStamp = null;
  try {
    const dir = shippedExtensionDir();
    if (dir) shippedStamp = readFileSync(path.join(dir, 'build-stamp.txt'), 'utf8').trim().slice(0, 12) || null;
  } catch {
    // No stamp, a damaged resource, or no Electron at all: the comparison simply says nothing.
  }
  return shippedStamp;
}

/** Test seam: pretend this app shipped `stamp`, or forget the remembered one with no argument. */
export function setShippedExtensionBuildForTest(stamp?: string | null): void {
  shippedStamp = stamp;
}

/** The build stamp of the folder Chrome loads the packaged extension from, or null. */
export function materializedExtensionBuild(): string | null {
  try {
    if (app?.isPackaged !== true) return null;
    return readFileSync(path.join(app.getPath('userData'), 'extension', 'build-stamp.txt'), 'utf8').trim().slice(0, 12) || null;
  } catch {
    return null;
  }
}

/**
 * The newer build a running extension could reload into, or null when there is none.
 *
 * Only a packaged app with a stamped extension of its own offers one, and only to an extension
 * that reported a different stamp. Offering does not touch the folder Chrome loads from: a
 * folder replaced under a live service worker hands newly opened tabs the new content scripts
 * while the old worker still runs, so the copy waits for `prepareExtensionUpdate`, which the
 * extension asks for only when it is idle and about to reload.
 */
export function extensionUpdateOffer(running: string | null): { build: string } | null {
  // Part of every `/status` answer, so it must never throw: a missing stamp or a partly
  // available Electron simply means there is nothing to offer.
  try {
    if (!running) return null;
    const shipped = shippedExtensionBuild();
    if (!shipped || running === shipped || app?.isPackaged !== true) return null;
    return { build: shipped };
  } catch {
    return null;
  }
}

/** Brings the loaded folder up to the shipped build for an idle extension that will reload now. */
export function prepareExtensionUpdate(running: string | null): { build: string; ready: boolean } | null {
  const offer = extensionUpdateOffer(running);
  if (!offer) return null;
  let ready = false;
  try {
    const stable = path.join(app.getPath('userData'), 'extension');
    ready = extensionDir() === stable && materializedExtensionBuild() === offer.build &&
      completeMaterializedExtension(stable);
  } catch { /* reported as not ready below */ }
  return { build: offer.build, ready };
}
