/**
 * Port of `codex-rs/apply-patch/src/lib.rs` plus the thin runtime wrapper in
 * `codex-rs/core/src/tools/runtimes/apply_patch.rs`.
 *
 * Codex writes to real stdout/stderr because `apply_patch` is also a standalone executable; the
 * runtime hands it two in-memory buffers and reports `exit_code = failed ? 1 : 0` with
 * `aggregated_output = stdout + stderr`. This port keeps the buffers and drops the executable.
 *
 * Codex's `anyhow` contexts are reproduced as the message of a single thrown error, because
 * `anyhow::Error`'s `Display` prints only the outermost context — and that string is exactly what
 * Codex writes to stderr, and therefore what the model reads.
 */

import nodePath from 'node:path';

import { invalidInput } from '../filesystem.js';
import { localFs, type ProjectFs } from '../../remote/project-fs.js';
import { logInfo, logWarn } from '../../logger.js';
import { ApplyPatchError, PatchParseError } from './errors.js';
import { deriveNewContentsFromChunks } from './file-update.js';
import { hunkPath, type Hunk } from './hunk.js';
import { DEFAULT_APPLY_PATCH_FILE_UPDATE_MODE, type ApplyPatchFileUpdateMode } from './mode.js';
import { parsePatch } from './parser.js';

export { ApplyPatchError, PatchParseError } from './errors.js';
export { parsePatch, parsePatchText, type ApplyPatchArgs } from './parser.js';
export { StreamingPatchParser } from './streaming-parser.js';
export type { Hunk, UpdateFileChunk } from './hunk.js';
export {
  DEFAULT_APPLY_PATCH_FILE_UPDATE_MODE,
  type ApplyPatchFileUpdateMode
} from './mode.js';

/**
 * `AffectedPaths`: file paths affected by applying a patch, preserving the path spelling from the
 * patch for user-facing summaries.
 */
export interface AffectedPaths {
  added: string[];
  modified: string[];
  deleted: string[];
}

/** Resolves a path as spelled in the patch. Throwing here rejects the whole patch. */
export type PatchPathResolver = (spelledPath: string, cwd: string) => string;

/** Patch matching holds old and reconstructed text together, so it needs its own budget. */
export const MAX_PATCH_SOURCE_BYTES = 16 * 1024 * 1024;

async function ensurePatchSourceWithinBudget(fs: ProjectFs, path: string, allowMissing = false): Promise<void> {
  try {
    const metadata = await fs.getMetadata(path);
    if (metadata.isFile && metadata.size > MAX_PATCH_SOURCE_BYTES) {
      throw invalidInput(`file is too large to patch safely: limit is ${MAX_PATCH_SOURCE_BYTES} bytes`);
    }
  } catch (error) {
    if (allowMissing && errorCode(error) === 'ENOENT') return;
    throw error;
  }
}

/**
 * Verification-time file target check.
 *
 * The runtime is intentionally sequential and can therefore leave earlier hunks committed when a
 * later filesystem operation fails. The model-facing adapter avoids that ordinary class of partial
 * patch by running `verifyApplyPatchArgs` first, so destinations have to be validated here too,
 * before anything is written. Merely checking the source file missed two cases: an Add target that
 * is already a directory, and a Move destination that is a directory or an oversized file. Both
 * used to pass verification and fail only after earlier hunks had already landed.
 */
async function verifyPatchFileTarget(fs: ProjectFs, path: string, allowMissing: boolean): Promise<void> {
  try {
    const metadata = await fs.getMetadata(path);
    if (!metadata.isFile) throw invalidInput('patch target is not a regular file');
    if (metadata.size > MAX_PATCH_SOURCE_BYTES) {
      throw invalidInput(`file is too large to patch safely: limit is ${MAX_PATCH_SOURCE_BYTES} bytes`);
    }
  } catch (error) {
    if (allowMissing && errorCode(error) === 'ENOENT') return;
    throw error;
  }
}

const defaultPathResolver: PatchPathResolver = (spelledPath, cwd) => nodePath.resolve(cwd, spelledPath);

/** A move needs two distinct filesystem identities; otherwise write-then-remove deletes it. */
function sameResolvedPath(fs: ProjectFs, left: string, right: string): boolean {
  const a = fs.path.resolve(left);
  const b = fs.path.resolve(right);
  return fs === localFs && process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** `AppliedPatchFileChange`. */
export type AppliedPatchFileChange =
  | { kind: 'add'; content: string; overwrittenContent: string | null }
  | { kind: 'delete'; content: string }
  | {
      kind: 'update';
      movePath: string | null;
      oldContent: string;
      overwrittenMoveContent: string | null;
      newContent: string;
    };

/** `AppliedPatchChange`: a committed file change, preserved in the order it was applied. */
export interface AppliedPatchChange {
  path: string;
  change: AppliedPatchFileChange;
}

/** `AppliedPatchDelta`: the textual file changes actually committed while applying a patch. */
export interface AppliedPatchDelta {
  changes: AppliedPatchChange[];
  /** Primary failed operation, independent of any changes subsequently rolled back. */
  failedPath?: string;
  /** False once a partial write means the recorded changes may not describe what is on disk. */
  exact: boolean;
}

function emptyDelta(): AppliedPatchDelta {
  return { changes: [], exact: true };
}

/** `ApplyPatchFailure`: a failure together with the mutations committed before it was observed. */
export class ApplyPatchFailure extends Error {
  readonly error: ApplyPatchError;
  readonly delta: AppliedPatchDelta;

  constructor(error: ApplyPatchError, delta: AppliedPatchDelta) {
    super(error.message, { cause: error });
    this.name = 'ApplyPatchFailure';
    this.error = error;
    this.delta = delta;
  }
}

/** Stands in for Codex's `impl std::io::Write`; the runtime always passes in-memory buffers. */
export interface Writer {
  text: string;
}

function writeLine(out: Writer, line: string): void {
  out.text += `${line}\n`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Rust's `.with_context(|| ...)`: replaces the message the caller will see while keeping the
 * original error reachable as the cause.
 */
async function withContext<T>(work: Promise<T>, context: () => string): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw new Error(context(), { cause: error });
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as NodeJS.ErrnoException).code : undefined;
}

/** `apply_patch`: applies the patch and writes the result to the given buffers. */
export async function applyPatch(
  patch: string,
  cwd: string,
  stdout: Writer,
  stderr: Writer,
  resolvePath: PatchPathResolver = defaultPathResolver,
  fs: ProjectFs = localFs
): Promise<AppliedPatchDelta> {
  return await applyPatchWithMode(
    patch,
    DEFAULT_APPLY_PATCH_FILE_UPDATE_MODE,
    cwd,
    stdout,
    stderr,
    resolvePath,
    fs
  );
}

/** `apply_patch_with_mode`. */
export async function applyPatchWithMode(
  patch: string,
  updateFileMode: ApplyPatchFileUpdateMode,
  cwd: string,
  stdout: Writer,
  stderr: Writer,
  resolvePath: PatchPathResolver = defaultPathResolver,
  fs: ProjectFs = localFs
): Promise<AppliedPatchDelta> {
  let hunks: Hunk[];
  try {
    hunks = parsePatch(patch).hunks;
  } catch (error) {
    if (!(error instanceof PatchParseError)) throw error;
    if (error.kind === 'invalid_patch') {
      writeLine(stderr, `Invalid patch: ${error.detail}`);
    } else {
      writeLine(stderr, `Invalid patch hunk on line ${error.lineNumber}: ${error.detail}`);
    }
    throw new ApplyPatchFailure(ApplyPatchError.fromParseError(error), emptyDelta());
  }

  return await applyHunksWithMode(hunks, updateFileMode, cwd, stdout, stderr, resolvePath, fs);
}

/** `apply_hunks_with_mode`. */
export async function applyHunksWithMode(
  hunks: readonly Hunk[],
  updateFileMode: ApplyPatchFileUpdateMode,
  cwd: string,
  stdout: Writer,
  stderr: Writer,
  resolvePath: PatchPathResolver = defaultPathResolver,
  fs: ProjectFs = localFs
): Promise<AppliedPatchDelta> {
  const delta = emptyDelta();
  let activePath: string | undefined;
  try {
    const affectedPaths = await applyHunksToFiles(hunks, updateFileMode, cwd, resolvePath, delta, fs, path => {
      activePath = path;
    });
    activePath = undefined;
    printSummary(affectedPaths, stdout);
    return delta;
  } catch (error) {
    const message = messageOf(error);
    writeLine(stderr, message);
    const applyPatchError =
      error instanceof ApplyPatchError ? error : ApplyPatchError.io('I/O error', error);
    if (activePath !== undefined) delta.failedPath = activePath;
    throw new ApplyPatchFailure(applyPatchError, delta);
  }
}

/**
 * `apply_hunks_to_files`: applies each parsed patch hunk to the filesystem, reporting which files
 * were added, modified, or deleted.
 */
async function applyHunksToFiles(
  hunks: readonly Hunk[],
  updateFileMode: ApplyPatchFileUpdateMode,
  cwd: string,
  resolvePath: PatchPathResolver,
  delta: AppliedPatchDelta,
  fs: ProjectFs,
  setActivePath: (path: string | undefined) => void
): Promise<AffectedPaths> {
  if (hunks.length === 0) throw new Error('No files were modified.');

  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];

  // A failed write can still have modified the target before surfacing an error (for example by
  // truncating before ENOSPC), so the accumulated delta is no longer exact when a write fails.
  const tryWrite = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (error) {
      delta.exact = false;
      throw error;
    }
  };

  for (const hunk of hunks) {
    setActivePath(undefined);
    const affectedPath = hunkPath(hunk);
    const resolved = resolveHunkPath(hunk, cwd, resolvePath);
    setActivePath(resolved);

    if (hunk.kind === 'add_file') {
      await ensurePatchSourceWithinBudget(fs, resolved, true);
      const overwrittenContent = await readOptionalFileTextForDelta(fs, resolved, delta);
      await tryWrite(writeFileWithMissingParentRetry(fs, resolved, hunk.contents));
      delta.changes.push({
        path: resolved,
        change: { kind: 'add', content: hunk.contents, overwrittenContent }
      });
      added.push(affectedPath);
      continue;
    }

    if (hunk.kind === 'delete_file') {
      await ensurePatchSourceWithinBudget(fs, resolved);
      await noteExistingPathDeltaSupport(fs, resolved, delta);
      let deletedContent: string | null = null;
      try {
        deletedContent = await fs.readFileText(resolved);
      } catch {
        delta.exact = false;
      }
      await withContext(ensureNotDirectory(fs, resolved), () => `Failed to delete file ${resolved}`);
      try {
        await withContext(
          fs.remove(resolved, { recursive: false, force: false }),
          () => `Failed to delete file ${resolved}`
        );
      } catch (error) {
        const sideEffectFree = await removeFailureWasSideEffectFree(fs, resolved, deletedContent);
        delta.exact = delta.exact && sideEffectFree;
        throw error;
      }
      if (deletedContent !== null) {
        delta.changes.push({ path: resolved, change: { kind: 'delete', content: deletedContent } });
      }
      deleted.push(affectedPath);
      continue;
    }

    await ensurePatchSourceWithinBudget(fs, resolved);
    await noteExistingPathDeltaSupport(fs, resolved, delta);
    const { originalContents, newContents } = await deriveNewContentsFromChunks(
      resolved,
      hunk.chunks,
      updateFileMode,
      undefined,
      fs
    );

    if (hunk.movePath !== null) {
      setActivePath(undefined);
      const destination = resolvePath(hunk.movePath, cwd);
      setActivePath(destination);
      const overwrittenMoveContent = await readOptionalFileTextForDelta(fs, destination, delta);
      const destinationPreimage = await captureMoveDestinationPreimage(fs, destination, overwrittenMoveContent);
      await tryWrite(writeFileWithMissingParentRetry(fs, destination, newContents));
      setActivePath(resolved);
      const destinationChangeIndex = delta.changes.length;
      delta.changes.push({
        path: destination,
        change: { kind: 'add', content: newContents, overwrittenContent: overwrittenMoveContent }
      });
      try {
        await withContext(ensureNotDirectory(fs, resolved), () => `Failed to remove original ${resolved}`);
        await withContext(
          fs.remove(resolved, { recursive: false, force: false }),
          () => `Failed to remove original ${resolved}`
        );
      } catch (error) {
        const sideEffectFree = await removeFailureWasSideEffectFree(fs, resolved, originalContents);
        delta.exact = delta.exact && sideEffectFree;
        // The destination was already committed before source removal. If the source is proven
        // unchanged, restore the destination to its exact pre-move state so an EPERM/sharing
        // violation cannot destroy an existing destination while returning an error. When the
        // source state is uncertain, keep the destination: removing the only surviving copy
        // would turn an ambiguous delete into certain data loss.
        if (sideEffectFree) {
          let destinationStillOurs = false;
          try {
            destinationStillOurs = (await fs.readFileText(destination)) === newContents;
          } catch {
            destinationStillOurs = false;
          }
          // Never restore a stale preimage over somebody else's newer destination edit. The
          // rollback snapshot is safe to use only while the destination still contains exactly
          // what this move wrote.
          if (!destinationStillOurs) {
            delta.exact = false;
            throw error;
          }
          try {
            if (destinationPreimage === null) {
              logInfo(`apply_patch: move rollback removes ${destination}; it did not exist before the move`);
              await fs.remove(destination, { recursive: false, force: true });
            } else {
              logInfo(`apply_patch: move rollback restores ${destination} to its ${destinationPreimage.length} original bytes`);
              await fs.writeFile(destination, destinationPreimage);
            }
            delta.changes.splice(destinationChangeIndex, 1);
          } catch {
            delta.exact = false;
          }
        }
        throw error;
      }
      delta.changes[destinationChangeIndex] = {
        path: resolved,
        change: {
          kind: 'update',
          movePath: destination,
          oldContent: originalContents,
          overwrittenMoveContent,
          newContent: newContents
        }
      };
      modified.push(affectedPath);
      continue;
    }

    await tryWrite(
      withContext(fs.writeFile(resolved, newContents), () => `Failed to write file ${resolved}`)
    );
    delta.changes.push({
      path: resolved,
      change: {
        kind: 'update',
        movePath: null,
        oldContent: originalContents,
        overwrittenMoveContent: null,
        newContent: newContents
      }
    });
    modified.push(affectedPath);
  }

  return { added, modified, deleted };
}

/** `Hunk::resolve_path`, routed through the caller's resolver so it can reject a path. */
function resolveHunkPath(hunk: Hunk, cwd: string, resolvePath: PatchPathResolver): string {
  const spelled = hunk.kind === 'update_file' ? hunk.path : hunkPath(hunk);
  return resolvePath(spelled, cwd);
}

async function ensureNotDirectory(fs: ProjectFs, path: string): Promise<void> {
  const metadata = await fs.getMetadata(path);
  if (metadata.isDirectory) throw invalidInput('path is a directory');
}

async function removeFailureWasSideEffectFree(
  fs: ProjectFs,
  path: string,
  expectedContent: string | null
): Promise<boolean> {
  if (expectedContent === null) return false;
  try {
    return (await fs.readFileText(path)) === expectedContent;
  } catch {
    return false;
  }
}

async function readOptionalFileTextForDelta(fs: ProjectFs, path: string, delta: AppliedPatchDelta): Promise<string | null> {
  await noteExistingPathDeltaSupport(fs, path, delta);
  try {
    return await fs.readFileText(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    delta.exact = false;
    return null;
  }
}

/** The most a move will hold in memory to be able to restore a destination it overwrites. */
const MOVE_DESTINATION_BACKUP_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The destination's exact bytes before a move overwrites it, or null when it did not exist.
 *
 * `overwrittenText` is what the text read already found. A destination that exists but is not
 * UTF-8 text (an image, a binary) reads as null there, the same as a missing one, so the rollback
 * used to delete it. Here such a file is read as bytes, and when it cannot be read at all the move
 * is refused before anything is written: restoring it would be impossible.
 */
async function captureMoveDestinationPreimage(
  fs: ProjectFs,
  destination: string,
  overwrittenText: string | null
): Promise<Buffer | null> {
  if (overwrittenText !== null) {
    // The text read allows far larger files than a backup should hold in memory.
    const bytes = Buffer.byteLength(overwrittenText, 'utf8');
    if (bytes > MOVE_DESTINATION_BACKUP_MAX_BYTES) {
      throw refuseMoveWithoutBackup(destination, `it is larger than ${MOVE_DESTINATION_BACKUP_MAX_BYTES} bytes (${bytes})`);
    }
    return Buffer.from(overwrittenText, 'utf8');
  }
  try {
    return await fs.readFile(destination, MOVE_DESTINATION_BACKUP_MAX_BYTES);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw refuseMoveWithoutBackup(destination, `it could not be read (${errorCode(error) ?? 'unknown error'})`, error);
  }
}

function refuseMoveWithoutBackup(destination: string, reason: string, cause?: unknown): Error {
  logWarn(`apply_patch: move refused because ${destination} exists and ${reason}, so it could not be restored on a rollback`);
  return new Error(
    `Failed to move onto ${destination}: it exists but ${reason}, so it could not be restored if the move failed. This move changed neither its source nor its destination.`,
    { cause }
  );
}

async function noteExistingPathDeltaSupport(fs: ProjectFs, path: string, delta: AppliedPatchDelta): Promise<void> {
  try {
    const metadata = await fs.getMetadata(path);
    if (!(metadata.isFile && !metadata.isSymlink)) delta.exact = false;
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') delta.exact = false;
  }
}

async function writeFileWithMissingParentRetry(fs: ProjectFs, path: string, contents: string): Promise<void> {
  try {
    await fs.writeFile(path, contents);
    return;
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      throw new Error(`Failed to write file ${path}`, { cause: error });
    }
  }
  const parent = fs.path.dirname(path);
  await withContext(
    fs.createDirectory(parent, { recursive: true }),
    () => `Failed to create parent directories for ${path}`
  );
  await withContext(fs.writeFile(path, contents), () => `Failed to write file ${path}`);
}

/** `print_summary`: the summary of changes, in git-style format. */
export function printSummary(affected: AffectedPaths, out: Writer): void {
  writeLine(out, 'Success. Updated the following files:');
  for (const path of affected.added) writeLine(out, `A ${path}`);
  for (const path of affected.modified) writeLine(out, `M ${path}`);
  for (const path of affected.deleted) writeLine(out, `D ${path}`);
}

/** What `ApplyPatchRuntime::run` produces for the tool layer. */
export interface ApplyPatchExecution {
  exitCode: number;
  stdout: string;
  stderr: string;
  aggregatedOutput: string;
  durationMs: number;
  delta: AppliedPatchDelta;
}

/** `ApplyPatchRuntime::run`: applies a patch and reports it as if it were an exec call. */
export async function executeApplyPatch(options: {
  patch: string;
  cwd: string;
  updateFileMode?: ApplyPatchFileUpdateMode;
  resolvePath?: PatchPathResolver;
  /** Where the files are: this computer by default, or a server folder's SFTP (#1469). */
  fs?: ProjectFs;
}): Promise<ApplyPatchExecution> {
  const startedAt = performance.now();
  const stdout: Writer = { text: '' };
  const stderr: Writer = { text: '' };
  let delta: AppliedPatchDelta;
  let failed = false;
  try {
    delta = await applyPatchWithMode(
      options.patch,
      options.updateFileMode ?? DEFAULT_APPLY_PATCH_FILE_UPDATE_MODE,
      options.cwd,
      stdout,
      stderr,
      options.resolvePath ?? defaultPathResolver,
      options.fs ?? localFs
    );
  } catch (error) {
    failed = true;
    if (error instanceof ApplyPatchFailure) {
      delta = error.delta;
    } else {
      // A resolver rejection, or any other error raised outside the ported control flow.
      delta = emptyDelta();
      writeLine(stderr, messageOf(error));
    }
  }
  return {
    exitCode: failed ? 1 : 0,
    stdout: stdout.text,
    stderr: stderr.text,
    aggregatedOutput: `${stdout.text}${stderr.text}`,
    durationMs: performance.now() - startedAt,
    delta
  };
}

/** `ApplyPatchFileChange`: what verification says a hunk would do, before anything is written. */
export type ApplyPatchFileChange =
  | { kind: 'add'; content: string }
  | { kind: 'delete'; content: string }
  | { kind: 'update'; movePath: string | null; newContent: string };

/**
 * `ApplyPatchAction`: the result of verifying a parsed patch.
 *
 * Codex also carries a unified diff per update for its approval UI; see `file-update.ts` for why
 * this port does not compute one.
 */
export interface ApplyPatchAction {
  changes: Map<string, ApplyPatchFileChange>;
  updateFileMode: ApplyPatchFileUpdateMode;
  patch: string;
  cwd: string;
}

/**
 * What an earlier hunk in the same patch would have left at a path.
 *
 * Only paths the patch has already touched appear here. An untouched path is not `absent`; it is
 * unknown, and is read from disk the way it always was.
 */
type PendingFile = { readonly present: true; readonly content: string } | { readonly present: false };

/**
 * The error the applier would raise on reading a file this patch has already removed.
 *
 * The applier gets it from the filesystem, which is out of reach here — the file is still on disk
 * at verification time and reading it would answer with content the applier would never have
 * seen. Saying which hunk removed it is more use to the model than the ENOENT text it replaces.
 */
function readingWhatThePatchAlreadyRemoved(context: string): ApplyPatchError {
  return ApplyPatchError.io(context, new Error('an earlier hunk in this patch removed it'));
}

/**
 * `try_verify_apply_patch_args`: resolves every hunk and works out what it would do.
 *
 * This is a dry run against the real filesystem, so a delete of a missing file or an update whose
 * context cannot be located fails here, before any file is touched. Codex reports those failures
 * to the model as `apply_patch verification failed: {error}` rather than as a patch that ran and
 * exited non-zero.
 *
 * One deviation from upstream, and it is the whole of `pending`. Upstream refuses a patch whose
 * hunks name one path twice — `multiple operations target …` — while upstream's own applier does
 * no such thing: `apply_hunks_to_files` walks the hunks in order and writes each one before it
 * reads the next, so a file updated twice, or deleted and re-added, applies exactly as written.
 * The refusal exists because this verifier was built for an approval UI, where `changes` is keyed
 * by path and a repeat would silently drop an entry from the list shown to the user. Nothing in
 * this port shows that list: it runs the verifier as a pre-flight gate in front of that same
 * applier, so the stricter half decides and a patch the applier would have taken never reaches
 * it. Three recorded sessions lost a patch that way — one file updated under two `*** Update
 * File:` headers, and two documents rewritten as a delete followed by an add.
 *
 * The gate is worth keeping. It is what makes a patch whose last hunk has stale context fail
 * before the earlier hunks have been written, which is the difference between a refusal and a
 * half-patched tree. So it stays, and instead stops disagreeing with what it is gating: `pending`
 * carries what each earlier hunk would have left at a path, and every later hunk on that path
 * reads from there rather than from disk — the dry-run equivalent of the write the applier does
 * in between. A repeat is now refused only when the applier would also have failed, and for the
 * same reason it would have failed.
 *
 * Note this is sequential and not a merge of the hunks. A second update may edit a line the first
 * one inserted, and may sit earlier in the file than the first, both of which the single forward
 * cursor shared by chunks under one header would refuse.
 */
export async function verifyApplyPatchArgs(
  args: { patch: string; hunks: readonly Hunk[]; workdir: string | null },
  cwd: string,
  updateFileMode: ApplyPatchFileUpdateMode,
  resolvePath: PatchPathResolver = defaultPathResolver,
  fs: ProjectFs = localFs,
  /** Reports the resolved target before each sequential check, including move destinations. */
  onVerifyTarget?: (path: string) => void
): Promise<ApplyPatchAction> {
  const effectiveCwd = args.workdir === null ? cwd : resolvePath(args.workdir, cwd);
  const changes = new Map<string, ApplyPatchFileChange>();
  const pending = new Map<string, PendingFile>();

  for (const hunk of args.hunks) {
    const path = resolveHunkPath(hunk, effectiveCwd, resolvePath);
    onVerifyTarget?.(path);
    const before = pending.get(path);
    // The budget guards a file this call is about to read off disk. A path an earlier hunk in
    // this patch already wrote has no such read: its content is the patch's own text, which the
    // tool layer bounded before it ever reached the parser.
    if (before === undefined) await verifyPatchFileTarget(fs, path, hunk.kind === 'add_file');

    if (hunk.kind === 'add_file') {
      changes.set(path, { kind: 'add', content: hunk.contents });
      pending.set(path, { present: true, content: hunk.contents });
      continue;
    }
    if (hunk.kind === 'delete_file') {
      let content: string;
      if (before === undefined) {
        try {
          content = await fs.readFileText(path);
        } catch (error) {
          throw ApplyPatchError.io(`Failed to read ${path}`, error);
        }
      } else if (before.present) {
        content = before.content;
      } else {
        throw readingWhatThePatchAlreadyRemoved(`Failed to read ${path}`);
      }
      changes.set(path, { kind: 'delete', content });
      pending.set(path, { present: false });
      continue;
    }
    if (before !== undefined && !before.present) {
      throw readingWhatThePatchAlreadyRemoved(`Failed to read file to update ${path}`);
    }
    const { newContents } = await deriveNewContentsFromChunks(
      path,
      hunk.chunks,
      updateFileMode,
      before?.present === true ? before.content : undefined,
      fs
    );
    const movePath = hunk.movePath === null ? null : resolvePath(hunk.movePath, effectiveCwd);
    if (movePath !== null && sameResolvedPath(fs, path, movePath)) {
      throw invalidInput('move source and destination resolve to the same file');
    }
    // A move writes its destination before removing the source. Validate a disk-backed
    // destination now, while the dry run can still refuse the *whole* patch. A destination an
    // earlier hunk already created/removed is represented by `pending` and must use that
    // simulated state instead of re-reading stale disk state.
    if (movePath !== null && !pending.has(movePath)) {
      onVerifyTarget?.(movePath);
      await verifyPatchFileTarget(fs, movePath, true);
    }
    changes.set(path, { kind: 'update', movePath, newContent: newContents });
    if (movePath === null) {
      pending.set(path, { present: true, content: newContents });
    } else {
      // The applier writes the destination and removes the source, so a later hunk finds the new
      // text under the new name and nothing under the old one.
      pending.set(path, { present: false });
      pending.set(movePath, { present: true, content: newContents });
    }
  }

  return { changes, updateFileMode, patch: args.patch, cwd: effectiveCwd };
}
