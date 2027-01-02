/**
 * Codex "unified exec": the runtime behind `exec_command` and `write_stdin`.
 *
 * Ported from `codex-rs/core/src/unified_exec/` — `mod.rs`, `process.rs`, `process_manager.rs`
 * and `errors.rs` — together with `ExecCommandToolOutput` from `codex-rs/core/src/tools/context.rs`.
 *
 * Nothing here shells out to Codex or depends on a Codex install. The Rust tokio machinery
 * (`Notify`, `CancellationToken`, `watch`, an interaction `Mutex`) is reproduced with the
 * JavaScript equivalents so the observable semantics survive: one shared output buffer that
 * a poll *drains*, a head/tail cap on what is retained, a yield deadline with a short
 * post-exit grace, and a session that outlives the call that created it.
 *
 * Two Windows adaptations, both about launching rather than about behaviour:
 *   - `cmd.exe` gets a verbatim command line. Node (like Rust) would otherwise escape inner
 *     quotes as `\"`, which cmd has never understood, and cmd exits 0 after failing to run
 *     it — a command that silently does nothing.
 *   - `interrupt()` terminates Windows pipe process trees; POSIX uses group SIGINT. A Windows console
 *     control event cannot be delivered to a child that owns no console.
 */

import os from 'node:os';
import { randomInt } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { HeadTailBuffer } from './head-tail-buffer.js';
import { CommandBatchDisplay } from './command-batch.js';
import {
  approxTokenCount,
  approxTokensFromByteCount,
  byteLength,
  formattedTruncateText,
  policyTokenBudget,
  truncateText,
  type TruncationPolicy
} from './truncate.js';
import {
  clampYieldTime,
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  formatOutputOmissionMarker,
  generateChunkId,
  INTERRUPT,
  MAX_UNIFIED_EXEC_PROCESSES,
  MAX_YIELD_TIME_MS,
  MIN_EMPTY_YIELD_TIME_MS,
  MIN_YIELD_TIME_MS,
  resolveMaxTokens,
  UNIFIED_EXEC_ENV
} from './unified-exec-constants.js';
import { terminateProcessTree } from '../exec.js';
import { logInfo } from '../logger.js';
import { prefixPowershellScriptWithUtf8, withPowershellExitStatus, type ShellType } from './shell.js';

// --------------------------------------------------------------------------- errors


/**
 * An exit status as the signed 32-bit number Codex reports (Rust's `ExitStatus::code()` is an
 * i32). Windows hands a process's DWORD over unsigned, so a program exiting with -1 (ssh.exe on a
 * dropped connection) arrived as 4294967295.
 */
/**
 * The exit status of a child ended by `code` or by a signal. A signal has no code, which left the model a finished
 * command with no status at all; a shell shows 128 plus the signal number (137 for SIGKILL, the usual out-of-memory
 * kill), and so do we. Unknown signal names stay unreported.
 */
export function exitStatusOf(code: number | null, signal: NodeJS.Signals | null): number | null {
  if (code !== null) return code;
  const number = signal ? os.constants.signals[signal] : undefined;
  return number ? 128 + number : null;
}

export function signedExitCode(code: number | null): number | null {
  return code !== null && code > 0x7fffffff && code <= 0xffffffff ? code - 0x100000000 : code;
}

export type UnifiedExecErrorKind =
  | 'create_process'
  | 'process_failed'
  | 'unknown_process_id'
  | 'write_to_stdin'
  | 'stdin_closed'
  | 'missing_command_line';

/**
 * `UnifiedExecError`, with both of the Rust renderings it is shown through.
 *
 * `message` is the `Display` form, which is what `write_stdin failed: {err}` prints; `debug()`
 * is the derived `Debug` form, which is what `exec_command failed for ...: {err:?}` prints.
 * They differ, and both reach the model, so both are reproduced.
 */
export class UnifiedExecError extends Error {
  readonly kind: UnifiedExecErrorKind;
  readonly processId: number | null;
  readonly detail: string | null;

  private constructor(kind: UnifiedExecErrorKind, message: string, detail: string | null, processId: number | null) {
    super(message);
    this.name = 'UnifiedExecError';
    this.kind = kind;
    this.detail = detail;
    this.processId = processId;
  }

  static createProcess(message: string): UnifiedExecError {
    return new UnifiedExecError('create_process', `Failed to create unified exec process: ${message}`, message, null);
  }

  static processFailed(message: string): UnifiedExecError {
    return new UnifiedExecError('process_failed', `Unified exec process failed: ${message}`, message, null);
  }

  static unknownProcessId(processId: number): UnifiedExecError {
    return new UnifiedExecError('unknown_process_id', `Unknown process id ${processId}`, null, processId);
  }

  static writeToStdin(): UnifiedExecError {
    return new UnifiedExecError('write_to_stdin', 'failed to write to stdin', null, null);
  }

  static stdinClosed(): UnifiedExecError {
    return new UnifiedExecError(
      'stdin_closed',
      'stdin is closed for this session; rerun exec_command with tty=true to keep stdin open',
      null,
      null
    );
  }

  static missingCommandLine(): UnifiedExecError {
    return new UnifiedExecError('missing_command_line', 'missing command line for unified exec request', null, null);
  }

  /** The `{err:?}` rendering of the Rust enum. */
  debug(): string {
    switch (this.kind) {
      case 'create_process':
        return `CreateProcess { message: ${JSON.stringify(this.detail ?? '')} }`;
      case 'process_failed':
        return `ProcessFailed { message: ${JSON.stringify(this.detail ?? '')} }`;
      case 'unknown_process_id':
        return `UnknownProcessId { process_id: ${this.processId ?? 0} }`;
      case 'write_to_stdin':
        return 'WriteToStdin';
      case 'stdin_closed':
        return 'StdinClosed';
      case 'missing_command_line':
        return 'MissingCommandLine';
    }
  }
}

// --------------------------------------------------------------------------- notify

/** `tokio::sync::Notify`, minus the stored permit: waiters registered before the notify. */
class Notify {
  private waiters = new Set<() => void>();

  /** A one-shot wait that must be disposed, so a lost race does not leak its resolver. */
  notified(): { promise: Promise<void>; dispose: () => void } {
    let resolver: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      resolver = resolve;
      this.waiters.add(resolver);
    });
    return { promise, dispose: () => this.waiters.delete(resolver) };
  }

  notifyWaiters(): void {
    const waiters = [...this.waiters];
    this.waiters.clear();
    for (const resolve of waiters) resolve();
  }
}

/** An async mutex standing in for the per-process `interaction_lock`. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  private locked = false;
  private queued = 0;

  async lock(): Promise<() => void> {
    // Count the request before the first await. A holder releases synchronously, while the next
    // queued lock only resumes in a microtask; without this bit of state tryLock() can barge into
    // that handoff gap even though a waiter is already entitled to the lock.
    this.queued += 1;
    let release: () => void = () => {};
    const next = new Promise<void>((resolve) => {
      release = () => {
        this.locked = false;
        resolve();
      };
    });
    const previous = this.tail;
    this.tail = previous.then(() => next);
    await previous;
    this.queued -= 1;
    this.locked = true;
    return release;
  }

  /** `try_lock_owned`: null when someone else holds it, so pruning can skip busy sessions. */
  tryLock(): (() => void) | null {
    if (this.locked || this.queued > 0) return null;
    let release: () => void = () => {};
    const next = new Promise<void>((resolve) => {
      release = () => {
        this.locked = false;
        resolve();
      };
    });
    this.tail = this.tail.then(() => next);
    this.locked = true;
    return release;
  }
}

// --------------------------------------------------------------------------- pty loading

/** The slice of node-pty this module uses, declared locally so an absent module is not a build edge. */
interface PtyProcess {
  readonly pid: number;
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

interface PtyModule {
  spawn(
    file: string,
    args: readonly string[] | string,
    options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }
  ): PtyProcess;
}

let ptyModule: Promise<PtyModule | null> | null = null;

async function loadPty(): Promise<PtyModule | null> {
  ptyModule ??= import('node-pty')
    .then((module) => ((module as { default?: PtyModule }).default ?? module) as PtyModule)
    .catch(() => null);
  return ptyModule;
}

// --------------------------------------------------------------------------- process

export interface SpawnParams {
  batchMarker?: string;
  /** The derived argv; element 0 is the executable. */
  command: string[];
  shellType: ShellType;
  cwd: string;
  env: NodeJS.ProcessEnv;
  tty: boolean;
}

const EARLY_EXIT_GRACE_PERIOD_MS = 150;
const POST_EXIT_CLOSE_WAIT_CAP_MS = 50;
/**
 * A person's view of a command (#1920) shows its exit line only after its output went quiet this
 * long: a PTY closes its output with its exit, yet its last data can arrive just after it
 * (CodeRabbit on #2052). Bounded, and only the view waits; the agent's own reads are unchanged.
 */
const WATCH_EXIT_QUIET_MS = 150;
const WATCH_EXIT_QUIET_CAP_MS = 1_000;
export const MAX_COMPLETED_EXEC_RESULTS = 64;
export const COMPLETED_EXEC_OUTPUT_BYTES = 256 * 1024;

/** Applies `UNIFIED_EXEC_ENV` over the caller's environment, as `apply_unified_exec_env`. */
export function applyUnifiedExecEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env };
  for (const [key, value] of UNIFIED_EXEC_ENV) result[key] = value;
  return result;
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
  return out;
}

/** MSVCRT-style quoting for one argument, for the verbatim `cmd.exe` command line only. */
function quoteWindowsArgument(argument: string): string {
  if (argument !== '' && !/[\s"]/.test(argument)) return argument;
  return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
}

/**
 * One running unified exec session.
 *
 * The output buffer is *drained* by whoever polls it, which is the property the whole design
 * rests on: a chunk is delivered to exactly one call, so two consecutive `write_stdin` polls
 * see new bytes while work runs. Once completed delivery is acknowledged, the manager's
 * bounded history permits explicitly labeled rereads without executing the command again.
 */
class UnifiedExecProcess {
  readonly identity = {};
  private readonly startedAt = Date.now();
  private resolveCompletion!: (value: ProcessCompletion) => void;
  readonly completion = new Promise<ProcessCompletion>(resolve => { this.resolveCompletion = resolve; });
  private buffer = new HeadTailBuffer();
  private readonly history = new HeadTailBuffer(COMPLETED_EXEC_OUTPUT_BYTES);
  private displayBuffer: HeadTailBuffer | undefined;
  private readonly batchDisplay: CommandBatchDisplay | undefined;
  readonly outputNotify = new Notify();
  readonly outputClosedNotify = new Notify();
  readonly cancelNotify = new Notify();
  readonly interactionLock = new Mutex();
  outputClosed = false;
  cancelled = false;
  private exited = false;
  private exit: number | null = null;
  private failure: string | null = null;
  private openStreams = 0;
  private child: ChildProcess | null = null;
  private pty: PtyProcess | null = null;
  readonly tty: boolean;
  private readonly spawnPid: number;

  private constructor(tty: boolean, pid: number, batchMarker?: string) {
    this.tty = tty;
    this.spawnPid = pid;
    if (batchMarker) {
      this.batchDisplay = new CommandBatchDisplay(batchMarker);
      this.displayBuffer = new HeadTailBuffer();
    }
  }

  /**
   * The session leader's OS pid, read through to the live handle rather than snapshotted.
   *
   * node-pty's Windows ConPTY backend connects asynchronously: `pty.spawn()` hands back a
   * handle whose `pid` is still 0, and it is filled in later, when the conout pipe reports
   * `ready_datapipe` — comfortably after `EARLY_EXIT_GRACE_PERIOD_MS`. Recording it at
   * construction therefore stored 0 for every Windows tty session for the session's whole
   * life. That made `list_processes` advertise a pid nobody can act on, and, worse, made
   * `terminate()` fail its own `pid > 0` test and skip `terminateProcessTree` entirely — so
   * whenever node-pty had deferred its internal `kill()` (it queues the call until the pty is
   * ready), nothing ever killed the shell, and its console host outlived the app. Every
   * consumer reads this well after connect, so reading through is both correct and enough.
   */
  get pid(): number {
    const live = this.pty?.pid ?? 0;
    return live > 0 ? live : this.spawnPid;
  }

  static async spawn(params: SpawnParams): Promise<UnifiedExecProcess> {
    const file = params.command[0];
    if (file === undefined || params.command.length === 0) throw UnifiedExecError.missingCommandLine();
    const args = params.command.slice(1);

    if (params.tty) {
      const pty = await loadPty();
      if (!pty) {
        throw UnifiedExecError.createProcess('a pseudo-console is not available on this machine');
      }
      let handle: PtyProcess;
      try {
        handle = pty.spawn(
          file,
          // cmd.exe needs the command line it will actually parse; everything else is
          // quoted by node-pty from the argument list.
          params.shellType === 'cmd' && process.platform === 'win32'
            ? [quoteWindowsArgument(file), ...args].join(' ')
            : args,
          {
            name: 'dumb',
            cols: DEFAULT_TERMINAL_COLS,
            rows: DEFAULT_TERMINAL_ROWS,
            cwd: params.cwd,
            env: stringEnv(params.env)
          }
        );
      } catch (error) {
        throw UnifiedExecError.createProcess(error instanceof Error ? error.message : String(error));
      }
      const managed = new UnifiedExecProcess(true, handle.pid, params.batchMarker);
      managed.pty = handle;
      handle.onData((data) => managed.pushChunk(Buffer.from(data, 'utf8')));
      handle.onExit((event) => {
        managed.signalExit(event.exitCode);
        managed.closeOutput();
      });
      await managed.waitForEarlyExit();
      return managed;
    }

    let child: ChildProcess;
    try {
      const verbatim = params.shellType === 'cmd' && process.platform === 'win32';
      child = spawn(file, args, {
        cwd: params.cwd,
        env: params.env,
        windowsHide: true,
        shell: false,
        // Codex sessions must own descendants as well as the shell process. On POSIX a
        // detached child is a process-group leader, which lets interrupt/terminate signal
        // the whole session without changing Windows' existing taskkill semantics.
        detached: process.platform !== 'win32',
        // `stdin_open: tty` in Codex: a pipe session has no stdin, which is what makes
        // write_stdin answer StdinClosed rather than pretending the write landed.
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(verbatim ? { windowsVerbatimArguments: true } : {})
      });
    } catch (error) {
      throw UnifiedExecError.createProcess(error instanceof Error ? error.message : String(error));
    }

    const managed = new UnifiedExecProcess(false, child.pid ?? -1, params.batchMarker);
    managed.child = child;
    // stdout and stderr are combined into one stream, exactly as `combine_output_receivers`
    // does on the local Codex path, so interleaving is preserved in arrival order.
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      managed.openStreams += 1;
      stream.on('data', (chunk: Buffer) => managed.pushChunk(chunk));
      stream.on('end', () => managed.streamEnded());
      stream.on('error', () => managed.streamEnded());
    }
    if (managed.openStreams === 0) managed.closeOutput();

    const spawnFailure = new Promise<void>((resolve) => {
      child.once('error', (error: Error) => {
        managed.failure = error.message;
        managed.signalExit(null);
        managed.closeOutput();
        resolve();
      });
    });
    void spawnFailure;
    child.once('exit', (code, signal) => {
      managed.signalExit(exitStatusOf(code, signal));
    });

    await managed.waitForEarlyExit();
    // Node reports an OS-level spawn failure (for example ENOENT for a missing
    // executable) through the ChildProcess `error` event instead of throwing
    // from spawn(). Codex's spawn_process returns that same failure from the
    // creation boundary, so it is a CreateProcess error rather than a later
    // ProcessFailed error. The event necessarily arrives before a successful
    // `spawn` event, well inside Codex's 150 ms early-exit grace window.
    if (managed.failure !== null && child.pid === undefined) {
      throw UnifiedExecError.createProcess(managed.failure);
    }
    return managed;
  }

  /** `EARLY_EXIT_GRACE_PERIOD`: a command that is already over must not be stored as live. */
  private async waitForEarlyExit(): Promise<void> {
    if (this.cancelled) return;
    const wait = this.cancelNotify.notified();
    try {
      await Promise.race([wait.promise, sleep(EARLY_EXIT_GRACE_PERIOD_MS)]);
    } finally {
      wait.dispose();
    }
  }

  /** Read-only viewers of this output (#1920); they see each chunk and take nothing from the agent's reads. */
  // Keep the exit handler removable too. Attaching one Promise reaction on
  // every open retained all closed viewers until a long-running process exited.
  private readonly watchers = new Map<(chunk: Buffer) => void, (result: ProcessCompletion) => Promise<void>>();
  watch(listener: (chunk: Buffer) => void, finish: (result: ProcessCompletion) => Promise<void>): () => void {
    this.watchers.set(listener, finish);
    if (this.exited) void this.completion.then(finish);
    return () => { this.watchers.delete(listener); };
  }
  /** The output so far, as retained for completed results (head and tail, with a marker where bytes were left out). */
  historyBytes(): Buffer { return this.history.toBytesWithOmissionMarker(); }

  private pushChunk(chunk: Buffer): void {
    if (chunk.length === 0) return;
    for (const watcher of this.watchers.keys()) { try { watcher(chunk); } catch { /* a viewer never breaks the command */ } }
    this.history.pushChunk(chunk);
    this.buffer.pushChunk(chunk);
    if (this.batchDisplay) this.displayBuffer!.pushChunk(this.batchDisplay.push(chunk));
    this.outputNotify.notifyWaiters();
  }

  private streamEnded(): void {
    this.openStreams -= 1;
    if (this.openStreams <= 0) this.closeOutput();
  }

  private closeOutput(): void {
    if (this.outputClosed) return;
    if (this.batchDisplay) this.displayBuffer!.pushChunk(this.batchDisplay.push(Buffer.alloc(0), true));
    this.outputClosed = true;
    this.outputClosedNotify.notifyWaiters();
  }

  private signalExit(raw: number | null): void {
    const exitCode = signedExitCode(raw);
    if (!this.exited) {
      this.exited = true;
      this.exit = exitCode;
      const completedAt = Date.now();
      this.resolveCompletion({ exitCode, completedAt, durationMs: Math.max(0, completedAt - this.startedAt) });
      for (const finish of this.watchers.values()) void this.completion.then(finish);
    }
    if (!this.cancelled) {
      this.cancelled = true;
      this.cancelNotify.notifyWaiters();
    }
  }

  /** `std::mem::take` of the shared buffer. */
  takeBuffer(): { raw: HeadTailBuffer; display?: HeadTailBuffer } {
    const drained = { raw: this.buffer, display: this.displayBuffer };
    this.buffer = new HeadTailBuffer();
    if (this.displayBuffer) this.displayBuffer = new HeadTailBuffer();
    return drained;
  }

  /** Completed output is immutable once both exit and stream closure are observed. */
  completedOutput(): Buffer | null {
    return this.hasExited() && this.outputClosed
      ? (this.displayBuffer ?? this.buffer).toBytesWithOmissionMarker() : null;
  }

  /** The leader's exit alone does not settle an inherited pipe or buffered output. */
  outputDrained(): boolean {
    const empty = (buffer: HeadTailBuffer) => buffer.retainedBytes() === 0 && buffer.omittedBytes() === 0;
    return this.hasExited() && this.outputClosed && empty(this.buffer) &&
      (!this.displayBuffer || empty(this.displayBuffer));
  }

  /** Independent of the unread cursor: explicit rereads include earlier delivered chunks. */
  retainedOutput(): Buffer {
    return this.history.toBytesWithOmissionMarker();
  }

  benignExit(classify: ExecCommandRequest['classifyExit']): boolean {
    // An omitted diagnostic or still-open stream cannot prove a non-zero result benign.
    return this.hasExited() && this.outputClosed && this.history.omittedBytes() === 0 &&
      (classify?.(this.exitCode(), this.retainedOutput().toString('utf8')) ?? false);
  }

  hasExited(): boolean {
    return this.exited;
  }

  exitCode(): number | null {
    return this.exit;
  }

  failureMessage(): string | null {
    return this.failure;
  }

  async write(data: string): Promise<void> {
    if (this.pty) {
      try {
        this.pty.write(data);
        return;
      } catch {
        throw UnifiedExecError.writeToStdin();
      }
    }
    // A pipe session was spawned without stdin, so there is nothing to write to. Codex
    // reaches the same answer through `StdinClosed` before ever calling write.
    throw UnifiedExecError.writeToStdin();
  }

  async interrupt(): Promise<void> {
    if (this.pty) {
      try {
        this.pty.write(INTERRUPT);
        return;
      } catch (error) {
        throw UnifiedExecError.processFailed(error instanceof Error ? error.message : String(error));
      }
    }
    const pid = this.child?.pid;
    if (pid === undefined) throw UnifiedExecError.processFailed('the process is no longer running');
    try {
      // Windows pipe children have no console for Ctrl-C. Terminate the tree before
      // its leader disappears, otherwise descendants retain the session's pipes/cwd.
      if (process.platform === 'win32') await terminateProcessTree(pid, true);
      else process.kill(-pid, 'SIGINT');
    } catch (error) {
      // The managed session can outlive the OS process for the tiny window before Node's
      // ChildProcess `exit` event reaches us. Ctrl+C in that window used to turn a successful
      // natural exit into `kill ESRCH`, while the next empty poll immediately returned DONE.
      // "Already gone" is exactly the terminal state the interrupt was trying to reach.
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw UnifiedExecError.processFailed(error instanceof Error ? error.message : String(error));
    }
  }

  async terminate(): Promise<void> {
    if (this.pty) {
      try {
        this.pty.kill();
      } catch {
        /* already gone */
      }
      // node-pty queues `kill()` until the pty reports ready and drops it silently if that
      // never happens, so the process tree is the authority here, not the handle. `pid` is a
      // live read for exactly this reason.
      if (this.pid > 0) await terminateProcessTree(this.pid, true);
    } else if (this.child?.pid !== undefined) {
      await terminateProcessTree(this.child.pid, true);
    }
    this.signalExit(this.exit);
    this.closeOutput();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    if (typeof timer.unref === 'function') timer.unref();
  });
}

// --------------------------------------------------------------------------- tool output

export interface ProcessCompletion {
  benignExit?: boolean;
  exitCode: number | null;
  completedAt: number;
  durationMs: number;
}

export interface ExecCommandToolOutput {
  completedSessionId?: number;
  replayed?: boolean;
  benignExit?: boolean;
  /** Exact process lifetime for recording; never serialized into the MCP response. */
  completion?: Promise<ProcessCompletion>;
  chunkId: string;
  wallTimeMs: number;
  rawOutput: Buffer;
  /** Batches alone retain a separately bounded, delimiter-free presentation stream. */
  displayOutput?: Buffer;
  truncationPolicy: TruncationPolicy;
  maxOutputTokens: number | undefined;
  /** The session id, present only while the process is still running. */
  processId: number | null;
  exitCode: number | null;
  originalTokenCount: number | null;
  /** Bytes the 1 MiB collection cap dropped, before model-facing truncation. */
  outputOmittedBytes: number | null;
}

function modelOutputMaxTokens(output: ExecCommandToolOutput): number {
  return Math.min(resolveMaxTokens(output.maxOutputTokens), policyTokenBudget(output.truncationPolicy));
}

/** `ExecCommandToolOutput::truncated_output`. */
export function truncatedOutput(output: ExecCommandToolOutput, maxTokens: number): string {
  const text = (output.displayOutput ?? output.rawOutput).toString('utf8');
  const policy: TruncationPolicy = { kind: 'tokens', tokens: maxTokens };
  if (output.outputOmittedBytes === null || output.outputOmittedBytes === 0) {
    return formattedTruncateText(text, policy);
  }

  const marker = formatOutputOmissionMarker(output.outputOmittedBytes);
  if (byteLength(text) <= maxTokens * 4) {
    return text.includes(marker) ? text : `${marker}\n${text}`;
  }

  const originalTokenCount = output.originalTokenCount ?? approxTokenCount(text);
  const truncated = truncateText(text, policy);
  const omissionNotice = truncated.includes(marker) ? '' : `${marker}\n`;
  return `Warning: truncated output (original token count: ${originalTokenCount})\n${omissionNotice}\n${truncated}`;
}

/** `ExecCommandToolOutput::response_text` — exactly what the model is handed. */
export function execCommandResponseText(output: ExecCommandToolOutput): string {
  return responseText(output, truncatedOutput(output, modelOutputMaxTokens(output)));
}

function responseText(output: ExecCommandToolOutput, visible: string): string {
  const sections: string[] = [];
  if (output.chunkId !== '') sections.push(`Chunk ID: ${output.chunkId}`);
  sections.push(`Wall time: ${(output.wallTimeMs / 1000).toFixed(4)} seconds`);
  if (output.exitCode !== null) sections.push(`Process exited with code ${output.exitCode}`);
  if (output.processId !== null) sections.push(`Process running with session ID ${output.processId}`);
  if (output.completedSessionId !== undefined) sections.push(`Completed session ID: ${output.completedSessionId}`);
  if (output.replayed) sections.push('Retained output (already completed; command was not run again):');
  if (output.benignExit) sections.push('This non-zero exit is an expected command result, not a failure.');
  if (output.originalTokenCount !== null) sections.push(`Original token count: ${output.originalTokenCount}`);
  sections.push('Output:');
  sections.push(visible);
  return sections.join('\n');
}

/** Both MCP representations use the same decoded, bounded process output. */
export function execCommandResult(output: ExecCommandToolOutput) {
  const structuredContent = execCommandStructuredOutput(output);
  return { text: responseText(output, structuredContent.output), structuredContent };
}

/** `ExecCommandToolOutput::code_mode_result`, which is also the tool's declared output schema. */
export function execCommandStructuredOutput(output: ExecCommandToolOutput) {
  return {
    ...(output.chunkId === '' ? {} : { chunk_id: output.chunkId }),
    wall_time_seconds: output.wallTimeMs / 1000,
    ...(output.exitCode === null ? {} : { exit_code: output.exitCode }),
    ...(output.processId === null ? {} : { session_id: output.processId }),
    ...(output.completedSessionId === undefined ? {} : { completed_session_id: output.completedSessionId }),
    // Named for what it says (#1417): "benign" read to ChatGPT's reviewer as a verdict on risk.
    ...(output.benignExit ? { expected_exit: true } : {}),
    ...(output.replayed ? { output_replayed: true } : {}),
    ...(output.originalTokenCount === null ? {} : { original_token_count: output.originalTokenCount }),
    // This adapter emits structuredContent beside the text result, so both representations
    // must obey the same policy/default budget. Returning the retained raw buffer here made
    // the schema path bypass the model-visible truncation entirely.
    output: truncatedOutput(output, modelOutputMaxTokens(output))
  };
}

// --------------------------------------------------------------------------- manager

export interface ExecCommandRequest {
  classifyExit?: (exitCode: number | null, rawOutput: string) => boolean;
  batchMarker?: string;
  command: string[];
  shellType: ShellType;
  hookCommand: string;
  processId: number;
  yieldTimeMs: number;
  maxOutputTokens: number | undefined;
  truncationPolicy: TruncationPolicy;
  cwd: string;
  /** The virtual path this ran in, kept only so `session status` can name it. */
  displayCwd: string;
  env: NodeJS.ProcessEnv;
  tty: boolean;
}

export interface WriteStdinRequest {
  processId: number;
  input: string;
  yieldTimeMs: number;
  maxOutputTokens: number | undefined;
  truncationPolicy: TruncationPolicy;
  maxWriteStdinYieldTimeMs?: number;
}

export interface BackgroundTerminalInfo {
  processId: number;
  incarnation: number;
  command: string;
  cwd: string;
  pid: number;
  tty: boolean;
  startedAt: number;
}

interface ProcessEntry {
  classifyExit?: ExecCommandRequest['classifyExit'];
  batchMarker?: string;
  process: UnifiedExecProcess;
  processId: number;
  incarnation: number;
  cwd: string;
  hookCommand: string;
  tty: boolean;
  startedAt: number;
  initialExecCommandActive: boolean;
  /** Last reason reported while an exited process still owes output; diagnostics only. */
  outputWaitReason?: 'stream-close' | 'unread-output';
  /** Cursor into this process's own completed buffer; offers never consume bytes. */
  delivery?: { offset: number; offer?: { end: number; publication: OutputPublication } };
}

/** Local response completion, not a claim that a remote model understood the output. */
export interface OutputPublication {
  completedAt: number | null;
  failed: boolean;
}

export interface CompletedOutputPage {
  processId: number;
  command: string;
  exitCode: number | null;
  output: string;
  start: number;
  end: number;
  total: number;
}

export interface BackgroundExecState {
  running: number[];
  exitedUnread: Array<{ processId: number; exitCode: number | null }>;
}

export class UnifiedExecProcessManager {
  private readonly processes = new Map<number, ProcessEntry>();
  private readonly completed = new Map<number, Pick<ExecCommandToolOutput, 'rawOutput' | 'displayOutput' | 'exitCode' | 'benignExit'> & { identity: object }>();
  private releaseListener?: (processId: number) => void;
  private processChangeListener?: () => void;
  private readonly reservedProcessIds = new Set<number>();
  private nextProcessIncarnation = 1;
  private readonly maxWriteStdinYieldTimeMs: number;

  constructor(maxWriteStdinYieldTimeMs: number) {
    this.maxWriteStdinYieldTimeMs = Math.max(maxWriteStdinYieldTimeMs, MIN_EMPTY_YIELD_TIME_MS);
  }

  /** The custody registry drops ownership only when this manager really discards an id. */
  setProcessReleaseListener(listener: (processId: number) => void): void {
    this.releaseListener = listener;
  }

  /** Presentation observers may reread the manager after a process starts, exits or is discarded. */
  setProcessChangeListener(listener: () => void): void {
    this.processChangeListener = listener;
  }

  private notifyProcessChange(): void {
    this.processChangeListener?.();
  }

  /**
   * `rand::rng().random_range(1_000..100_000)`, retried against the reservations. A process id is
   * what later calls name to write to or read a running command, so it is not guessable either.
   */
  allocateProcessId(draw: () => number = () => randomInt(1_000, 100_000)): number {
    for (;;) {
      const processId = draw();
      if (this.reservedProcessIds.has(processId) || this.completed.has(processId)) continue;
      this.reservedProcessIds.add(processId);
      return processId;
    }
  }

  releaseProcessId(processId: number): void {
    this.reservedProcessIds.delete(processId);
    this.processes.delete(processId);
    this.completed.delete(processId);
    this.releaseListener?.(processId);
    this.notifyProcessChange();
  }

  private retainCompleted(entry: ProcessEntry, settledBy: 'drain' | 'receipt' = 'drain'): void {
    const rawOutput = Buffer.from(entry.process.retainedOutput());
    const exitCode = entry.process.exitCode();
    this.processes.delete(entry.processId);
    this.reservedProcessIds.delete(entry.processId);
    this.completed.set(entry.processId, {
      identity: entry.process.identity,
      rawOutput, exitCode,
      ...(entry.batchMarker ? { displayOutput: new CommandBatchDisplay(entry.batchMarker).push(rawOutput, true) } : {}),
      benignExit: entry.process.benignExit(entry.classifyExit)
    });
    if (entry.outputWaitReason) {
      logInfo(`terminal ${entry.processId}: retiring exited session; ${settledBy === 'receipt' ? 'final output acknowledged' : 'output drained'}`);
    }
    this.notifyProcessChange();
    while (this.completed.size > MAX_COMPLETED_EXEC_RESULTS) this.releaseProcessId(this.completed.keys().next().value!);
  }

  async execCommand(request: ExecCommandRequest): Promise<ExecCommandToolOutput> {
    let process: UnifiedExecProcess;
    try {
      this.ensureProcessCapacity(request.processId);
    } catch (error) {
      this.releaseProcessId(request.processId);
      throw error;
    }
    try {
      // `UnifiedExecRuntime::run` prefixes every PowerShell script before it reaches the
      // process launcher so pipe-mode output is UTF-8 just like PTY output.
      // The app also ends it with the exit status of its last statement (see withPowershellExitStatus).
      const command =
        request.shellType === 'powershell' ? withPowershellExitStatus(prefixPowershellScriptWithUtf8(request.command)) : request.command;
      process = await UnifiedExecProcess.spawn({
        batchMarker: request.batchMarker,
        command,
        shellType: request.shellType,
        cwd: request.cwd,
        env: request.env,
        tty: request.tty
      });
    } catch (error) {
      this.releaseProcessId(request.processId);
      throw error instanceof UnifiedExecError
        ? error
        : UnifiedExecError.createProcess(error instanceof Error ? error.message : String(error));
    }

    const start = Date.now();
    const incarnation = this.nextProcessIncarnation++;
    const wallStart = performance.now();
    // Stored before the yield wait, so interrupting the call cannot drop the session.
    const processNeedsTracking = !process.hasExited() || !process.outputClosed;
    if (processNeedsTracking) {
      this.processes.set(request.processId, {
        process,
        processId: request.processId,
        incarnation,
        cwd: request.displayCwd,
        hookCommand: request.hookCommand,
        tty: request.tty,
        startedAt: start,
        initialExecCommandActive: true,
        classifyExit: request.classifyExit, batchMarker: request.batchMarker
      });
      void process.completion.then(
        () => this.notifyProcessChange(),
        () => this.notifyProcessChange()
      );
    }

    const deadline = start + clampYieldTime(request.yieldTimeMs);
    const collected = await collectOutputUntilDeadline(process, deadline);
    const wallTimeMs = Math.max(0, performance.now() - wallStart);

    const visible = collected.display ?? collected.raw;
    const originalTokenCount = approxTokensFromByteCount(visible.totalBytes());
    const outputOmittedBytes = visible.omittedBytes() === 0 ? null : visible.omittedBytes();
    const rawOutput = collected.raw.toBytesWithOmissionMarker();
    const chunkId = generateChunkId();

    const failure = process.failureMessage();
    if (failure !== null) {
      this.releaseProcessId(request.processId);
      throw UnifiedExecError.processFailed(failure);
    }

    let responseProcessId: number | null;
    let exitCode: number | null;
    if (processNeedsTracking) {
      const status = this.refreshProcessState(request.processId);
      if (status.kind === 'alive') {
        responseProcessId = status.processId;
        exitCode = status.exitCode;
      } else if (status.kind === 'exited') {
        responseProcessId = null;
        exitCode = status.exitCode;
      } else {
        throw UnifiedExecError.unknownProcessId(request.processId);
      }
    } else {
      this.retainCompleted({ process, processId: request.processId, cwd: request.displayCwd,
        hookCommand: request.hookCommand, tty: request.tty, startedAt: start, incarnation, initialExecCommandActive: false,
        classifyExit: request.classifyExit, batchMarker: request.batchMarker });
      responseProcessId = null;
      exitCode = process.exitCode();
    }

    const response = {
      ...(responseProcessId === null ? { completedSessionId: request.processId } : {
        completion: process.completion.then(async completion => {
          if (!process.outputClosed) {
            const closed = process.outputClosedNotify.notified();
            try { await raceWithTimeout([closed], POST_EXIT_CLOSE_WAIT_CAP_MS); } finally { closed.dispose(); }
          }
          return { ...completion, benignExit: process.benignExit(request.classifyExit) };
        })
      }),
      benignExit: process.benignExit(request.classifyExit),
      chunkId,
      wallTimeMs,
      rawOutput,
      ...(collected.display ? { displayOutput: collected.display.toBytesWithOmissionMarker() } : {}),
      truncationPolicy: request.truncationPolicy,
      maxOutputTokens: request.maxOutputTokens,
      processId: responseProcessId,
      exitCode,
      originalTokenCount,
      outputOmittedBytes
    };
    if (responseProcessId !== null) {
      const entry = this.processes.get(request.processId);
      if (entry?.process === process) entry.initialExecCommandActive = false;
    }
    return response;
  }

  async writeStdin(request: WriteStdinRequest): Promise<ExecCommandToolOutput> {
    const replay = (identity?: object): ExecCommandToolOutput | null => {
      const saved = this.completed.get(request.processId);
      if (!saved) return null;
      if (identity && saved.identity !== identity) throw UnifiedExecError.unknownProcessId(request.processId);
      if (request.input !== '') throw UnifiedExecError.processFailed('Process already completed; no input was sent. Use empty chars to read its retained output.');
      return { ...saved, chunkId: generateChunkId(), wallTimeMs: 0, processId: null,
        completedSessionId: request.processId, replayed: true, originalTokenCount: approxTokenCount((saved.displayOutput ?? saved.rawOutput).toString('utf8')),
        outputOmittedBytes: null, truncationPolicy: request.truncationPolicy, maxOutputTokens: request.maxOutputTokens };
    };
    const saved = replay();
    if (saved) return saved;
    const entry = this.processes.get(request.processId);
    if (!entry) throw UnifiedExecError.unknownProcessId(request.processId);
    const locked = entry.process;

    // Reads and writes against one session must not overlap: they share a draining buffer.
    const release = await locked.interactionLock.lock();
    try {
      const saved = replay(locked.identity);
      if (saved) return saved;
      const current = this.processes.get(request.processId);
      if (!current || current.process !== locked) throw UnifiedExecError.unknownProcessId(request.processId);
      const { process, tty } = { process: current.process, tty: current.tty };

      if (request.input !== '') {
        if (process.hasExited()) throw UnifiedExecError.processFailed('Process already completed; no input was sent. Use empty chars to read its retained output.');
        if (!tty) {
          if (request.input === INTERRUPT) {
            await process.interrupt();
          } else {
            throw UnifiedExecError.stdinClosed();
          }
        } else {
          try {
            await process.write(request.input);
            // A brief window so the child's reaction is more likely to land in the poll below.
            await sleep(100);
          } catch (error) {
            if (process.hasExited()) {
              // The exit raced the write; keep custody until the collection below
              // has drained available output rather than retiring before reading it.
            } else if (error instanceof UnifiedExecError && error.kind === 'process_failed') {
              await process.terminate();
              this.releaseProcessId(request.processId);
              throw error;
            } else {
              throw error;
            }
          }
        }
      }

      const maxEmptyYield = Math.max(
        request.maxWriteStdinYieldTimeMs ?? this.maxWriteStdinYieldTimeMs,
        MIN_EMPTY_YIELD_TIME_MS
      );
      const base = Math.max(request.yieldTimeMs, MIN_YIELD_TIME_MS);
      const yieldTimeMs =
        request.input === ''
          ? Math.min(Math.max(base, MIN_EMPTY_YIELD_TIME_MS), maxEmptyYield)
          : Math.min(base, MAX_YIELD_TIME_MS);

      const start = Date.now();
      const wallStart = performance.now();
      // Empty calls are polls, not collection windows. Once the process produces anything,
      // returning it immediately saves the caller another multi-second connector round trip;
      // bytes that arrive later remain in the draining buffer for the next poll. Non-empty
      // writes keep Codex's collection-window behavior so one interactive response is gathered.
      const collected = await collectOutputUntilDeadline(process, start + yieldTimeMs, request.input === '');
      const wallTimeMs = Math.max(0, performance.now() - wallStart);

      const visible = collected.display ?? collected.raw;
      const originalTokenCount = approxTokensFromByteCount(visible.totalBytes());
      const outputOmittedBytes = visible.omittedBytes() === 0 ? null : visible.omittedBytes();
      // An explicit poll may replay an offered-but-unacknowledged page, but must not
      // repeat earlier pages that this caller has already acknowledged automatically.
      const deliveredOffset = current.delivery?.offset ?? 0;
      const rawOutput = deliveredOffset > 0
        ? visible.toBytesWithOmissionMarker().subarray(deliveredOffset)
        : collected.raw.toBytesWithOmissionMarker();
      const chunkId = generateChunkId();

      const failure = process.failureMessage();
      if (failure !== null) {
        this.releaseProcessId(request.processId);
        throw UnifiedExecError.processFailed(failure);
      }

      const status = this.refreshProcessState(request.processId);
      let responseProcessId: number | null;
      let exitCode: number | null;
      if (status.kind === 'alive') {
        responseProcessId = status.processId;
        exitCode = status.exitCode;
      } else if (status.kind === 'exited') {
        responseProcessId = null;
        exitCode = status.exitCode;
      } else if (process.hasExited()) {
        responseProcessId = null;
        exitCode = process.exitCode();
      } else {
        throw UnifiedExecError.unknownProcessId(request.processId);
      }

      return {
        ...(responseProcessId === null ? { completedSessionId: request.processId } : {}),
        benignExit: process.benignExit(current.classifyExit),
        chunkId,
        wallTimeMs,
        rawOutput,
        ...(collected.display ? { displayOutput: deliveredOffset > 0 ? rawOutput : collected.display.toBytesWithOmissionMarker() } : {}),
        truncationPolicy: request.truncationPolicy,
        maxOutputTokens: request.maxOutputTokens,
        processId: responseProcessId,
        exitCode,
        originalTokenCount,
        outputOmittedBytes
      };
    } finally {
      release();
    }
  }

  /** Live sessions, oldest id first. */
  /**
   * A live, read-only view of a running command's output for the person (#1920): the output so far,
   * then each new chunk, then its exit. Nothing is consumed, so the agent's own polls read exactly
   * what they would have. Null when that exact process (id and incarnation) is not running.
   */
  watchOutput(processId: number, incarnation: number, onChunk: (chunk: Buffer) => void,
    onExit: (completion: ProcessCompletion) => void): { history: Buffer; startedAt: number; unsubscribe: () => void } | null {
    const entry = this.processes.get(processId);
    if (!entry || entry.incarnation !== incarnation) return null;
    let watching = true;
    let lastChunkAt = 0;
    const process = entry.process;
    const history = process.historyBytes();
    const stop = process.watch(chunk => { lastChunkAt = Date.now(); onChunk(chunk); }, async completion => {
      if (!watching) return;
      // A pipe's streams can still be draining when it exits: the same bounded wait as a completed read.
      if (!process.outputClosed) {
        const closed = process.outputClosedNotify.notified();
        try { await raceWithTimeout([closed], POST_EXIT_CLOSE_WAIT_CAP_MS); } finally { closed.dispose(); }
      }
      if (process.tty) {
        const exitedAt = Date.now();
        while (watching && Date.now() - exitedAt < WATCH_EXIT_QUIET_CAP_MS) {
          const quietFor = Date.now() - Math.max(lastChunkAt, exitedAt);
          if (quietFor >= WATCH_EXIT_QUIET_MS) break;
          await new Promise(resolve => setTimeout(resolve, WATCH_EXIT_QUIET_MS - quietFor));
        }
      }
      if (watching) {
        watching = false;
        stop();
        onExit(completion);
      }
    });
    return { history, startedAt: entry.startedAt, unsubscribe: () => { watching = false; stop(); } };
  }

  listProcesses(): BackgroundTerminalInfo[] {
    return [...this.processes.values()]
      .filter((entry) => !entry.process.hasExited())
      .sort((left, right) => left.processId - right.processId)
      .map((entry) => ({
        processId: entry.processId,
        incarnation: entry.incarnation,
        command: entry.hookCommand,
        cwd: entry.cwd,
        pid: entry.process.pid,
        tty: entry.tty,
        startedAt: entry.startedAt
      }));
  }

  /** Non-destructive obligation view for a caller-owned set of retained sessions. */
  backgroundState(processIds: ReadonlySet<number>): BackgroundExecState {
    const running: number[] = [];
    const exitedUnread: Array<{ processId: number; exitCode: number | null }> = [];
    for (const entry of this.processes.values()) {
      if (entry.initialExecCommandActive) continue;
      if (!processIds.has(entry.processId)) continue;
      if (entry.process.hasExited()) {
        exitedUnread.push({ processId: entry.processId, exitCode: entry.process.exitCode() });
      } else {
        running.push(entry.processId);
      }
    }
    return {
      running: running.sort((left, right) => left - right),
      exitedUnread: exitedUnread.sort((left, right) => left.processId - right.processId)
    };
  }

  /** Exited rows not handled by the starting exec; polling releases these rows. */
  exitedUnread(processIds: ReadonlySet<number>): Array<{ processId: number; exitCode: number | null }> {
    return this.backgroundState(processIds).exitedUnread;
  }

  /** A later owner call acknowledges a successfully published page, even within one request ID. */
  async acknowledgeCompletedOutput(processIds: ReadonlySet<number>, startedAt: number, except?: number): Promise<number[]> {
    const retired: number[] = [];
    for (const id of processIds) {
      if (id === except) continue; // Explicit polling still owns its normal result path.
      const entry = this.processes.get(id);
      if (!entry?.delivery?.offer) continue;
      const release = await entry.process.interactionLock.lock();
      try {
        if (this.processes.get(id) !== entry) continue;
        const offered = entry.delivery?.offer;
        if (!offered || offered.publication.failed || offered.publication.completedAt === null ||
            startedAt <= offered.publication.completedAt) continue;
        const output = entry.process.completedOutput();
        if (output === null) continue;
        entry.delivery = { offset: offered.end };
        if (offered.end >= output.length) {
          this.retainCompleted(entry, 'receipt');
          retired.push(id);
        }
      } finally { release(); }
    }
    return retired;
  }

  /**
   * Offer one bounded page without draining the process. A broken response reoffers the
   * same bytes; an older concurrent response cannot advance a newer delivery cursor.
   */
  async offerCompletedOutput(
    processIds: ReadonlySet<number>, publication: OutputPublication, maxBytes: number
  ): Promise<CompletedOutputPage | null> {
    if (publication.failed || maxBytes < 4) return null;
    for (const { processId } of this.backgroundState(processIds).exitedUnread) {
      const entry = this.processes.get(processId);
      if (!entry) continue;
      const release = await entry.process.interactionLock.lock();
      try {
        if (this.processes.get(processId) !== entry || entry.initialExecCommandActive) continue;
        const output = entry.process.completedOutput();
        if (output === null) continue;
        const delivery = entry.delivery ??= { offset: 0 };
        // An in-flight or published offer owns this page until failure or later receipt.
        if (delivery.offer && !delivery.offer.publication.failed) continue;
        const start = delivery.offset;
        let end = Math.min(output.length, start + Math.floor(maxBytes));
        // Do not split a UTF-8 character across separately rendered MCP responses.
        while (end > start && end < output.length && (output[end]! & 0xc0) === 0x80) end--;
        if (end === start && output.length > start) continue;
        delivery.offer = { end, publication };
        return { processId, command: entry.hookCommand, exitCode: entry.process.exitCode(),
          output: output.subarray(start, end).toString('utf8'), start, end, total: output.length };
      } finally { release(); }
    }
    return null;
  }

  async terminateProcess(processId: number, expectedIncarnation?: number): Promise<boolean> {
    const entry = this.processes.get(processId);
    if (!entry) return false;
    // Renderer actions carry the exact live incarnation they displayed. Refuse a stale row after
    // natural exit, and refuse ABA reuse of the same numeric id without consuming retained output.
    if (expectedIncarnation !== undefined &&
        (entry.incarnation !== expectedIncarnation || entry.process.hasExited())) return false;
    if (!entry.process.hasExited()) await entry.process.terminate();
    const current = this.processes.get(processId);
    if (current && current.process === entry.process) {
      // Match Codex's InitialExecCommandGuard: the initial exec response still
      // owns this entry until it has refreshed the process's terminal state.
      // Removing it here would turn a successful concurrent termination into
      // an UnknownProcessId error in that original exec_command call.
      if (current.initialExecCommandActive) return true;
      this.releaseProcessId(processId);
    }
    return true;
  }

  async terminateAllProcesses(): Promise<void> {
    const entries = [...this.processes.values()];
    for (const id of new Set([...this.reservedProcessIds, ...this.completed.keys()])) this.releaseListener?.(id);
    this.completed.clear();
    this.processes.clear();
    this.reservedProcessIds.clear();
    // App shutdown is the caller that matters, so this has to behave like `terminateProcess`
    // does for one id: skip the sessions that are already gone rather than spending a taskkill
    // on each. Awaiting them one after another also made a quit cost the *sum* of every
    // termination, and let a single rejection abandon every session queued behind it.
    await Promise.allSettled(
      entries.filter((entry) => !entry.process.hasExited()).map((entry) => entry.process.terminate())
    );
  }

  private refreshProcessState(processId: number): ProcessStatus {
    const entry = this.processes.get(processId);
    if (!entry) return { kind: 'unknown' };
    const exitCode = entry.process.exitCode();
    if (entry.process.outputDrained()) {
      this.retainCompleted(entry);
      return { kind: 'exited', exitCode };
    }
    // While the leader is gone but output is still owed, preserve the session
    // id and withhold its final status; a caller can drain it or acknowledge it.
    if (entry.process.hasExited()) {
      const reason = entry.process.outputClosed ? 'unread-output' : 'stream-close';
      if (entry.outputWaitReason !== reason) {
        entry.outputWaitReason = reason;
        logInfo(`terminal ${processId}: retaining exited session; waiting for ${reason === 'stream-close' ? 'output streams to close' : 'unread output to drain'}`);
      }
    }
    return { kind: 'alive', exitCode: null, processId: entry.processId };
  }

  /** Capacity is admission, never garbage collection: every retained row still owes output. */
  private ensureProcessCapacity(requestProcessId: number): void {
    // Reservations participate in the hard cap, so concurrent exec_command calls cannot
    // each observe one free slot and collectively insert a 65th live process.
    if (this.reservedProcessIds.size > MAX_UNIFIED_EXEC_PROCESSES) {
      throw UnifiedExecError.createProcess(
        `too many retained terminal sessions (limit ${MAX_UNIFIED_EXEC_PROCESSES}); drain a returned session with write_stdin before starting another`
      );
    }
    if (!this.reservedProcessIds.has(requestProcessId)) {
      throw UnifiedExecError.createProcess('terminal session reservation was lost before launch');
    }
  }
}

type ProcessStatus =
  | { kind: 'alive'; exitCode: number | null; processId: number }
  | { kind: 'exited'; exitCode: number | null }
  | { kind: 'unknown' };

/**
 * `collect_output_until_deadline`, port for port.
 *
 * The post-exit grace is the subtle part: once the process has signalled exit, the loop stops
 * waiting the full deadline and gives the output stream at most 50 ms more to close, so a
 * command that finished in 20 ms does not spend the whole 10 s yield window proving it.
 */
async function collectOutputUntilDeadline(
  process: UnifiedExecProcess,
  deadline: number,
  returnOnFirstOutput = false
): Promise<{ raw: HeadTailBuffer; display?: HeadTailBuffer }> {
  const collected = new HeadTailBuffer();
  let display: HeadTailBuffer | undefined;
  let exitSignalReceived = process.cancelled;
  let postExitDeadline: number | null = null;

  for (;;) {
    // Drained and re-armed in one synchronous step, so a chunk arriving between the two
    // cannot be missed by the wait that follows.
    const drained = process.takeBuffer();
    if (drained.display) {
      display ??= new HeadTailBuffer();
      display.pushBuffer(drained.display);
    }
    const hasDrainedOutput = drained.raw.retainedBytes() > 0 || drained.raw.omittedBytes() > 0;
    const waitForOutput = hasDrainedOutput ? null : process.outputNotify.notified();

    if (!hasDrainedOutput) {
      exitSignalReceived ||= process.cancelled;
      if (exitSignalReceived && process.outputClosed) {
        waitForOutput?.dispose();
        break;
      }
      const now = Date.now();
      const remaining = Math.max(0, deadline - now);
      if (remaining === 0) {
        waitForOutput?.dispose();
        break;
      }

      if (exitSignalReceived) {
        postExitDeadline ??= now + Math.min(remaining, POST_EXIT_CLOSE_WAIT_CAP_MS);
        const closeWaitRemaining = Math.max(0, postExitDeadline - now);
        if (closeWaitRemaining === 0) {
          waitForOutput?.dispose();
          break;
        }
        const closed = process.outputClosedNotify.notified();
        const timedOut = await raceWithTimeout([waitForOutput, closed], closeWaitRemaining);
        waitForOutput?.dispose();
        closed.dispose();
        if (timedOut) break;
        continue;
      }

      const exitNotified = process.cancelNotify.notified();
      const timedOut = await raceWithTimeout([waitForOutput, exitNotified], remaining);
      waitForOutput?.dispose();
      exitNotified.dispose();
      if (timedOut) break;
      exitSignalReceived ||= process.cancelled;
      continue;
    }

    collected.pushBuffer(drained.raw);
    if (returnOnFirstOutput && !process.hasExited()) break;
    exitSignalReceived ||= process.cancelled;
    if (Date.now() >= deadline) break;
  }

  return { raw: collected, display };
}

/** Resolves true when the timeout won the race. */
async function raceWithTimeout(
  waits: ReadonlyArray<{ promise: Promise<void> } | null>,
  timeoutMs: number
): Promise<boolean> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), Math.max(0, timeoutMs));
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    const races = waits.filter((wait): wait is { promise: Promise<void> } => wait !== null).map((wait) =>
      wait.promise.then(() => false)
    );
    return await Promise.race([...races, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
