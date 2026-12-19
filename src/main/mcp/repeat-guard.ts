import { providerSessionOwner } from '../session/correlation.js';
import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * Consecutive identical failing calls allowed before repeat-blocking intervenes.
 * On the (LIMIT + 1)-th identical consecutive attempt, the dispatcher returns
 * `REPEAT_BLOCKED` before executing the handler.
 */
export const MAX_CONSECUTIVE_IDENTICAL_FAILURES = 2;

/**
 * Consecutive failed mutating `apply_patch` (`Update`/`Delete`) attempts on the same
 * target allowed before requiring inspection (`MUTATION_RECOVERY_REQUIRED`).
 */
export const MAX_CONSECUTIVE_PATCH_PATH_FAILURES = 3;

const MAX_TRACKED_CALLERS = 512;
const MAX_PATCH_PATHS_PER_CALLER = 64;

const EXEMPT_TOOLS = new Set([
  'write_stdin',
  'user_request_status',
  'session_finish',
  'usage',
  'exec'
]);

export interface PatchRepeatTarget {
  key: string;
  displayPath: string;
  kind: 'add' | 'mutate';
}

// A decision only needs the last threshold outcomes. Keep successes too: a
// reset in one history can separate failures in another when ownership resolves.
interface Observation {
  order: number;
  failure: string | null;
}

interface CallerRepeatState {
  calls: Observation[];
  paths: Map<string, Observation[]>;
}

let completionOrder = 0;

function latest(a: Observation[], b: Observation[], limit: number): Observation[] {
  return [...a, ...b].sort((x, y) => y.order - x.order).slice(0, limit);
}

function rememberPath(state: CallerRepeatState, key: string, observations: Observation[]): void {
  const history = latest(state.paths.get(key) ?? [], observations, MAX_CONSECUTIVE_PATCH_PATH_FAILURES);
  state.paths.delete(key);
  state.paths.set(key, history);
}

const callerStates = new Map<string, CallerRepeatState>();

// A handler can outlive its HTTP connection and the endpoint that accepted it.
export let repeatGeneration = Symbol();

export function resetRepeatGuard(): void {
  repeatGeneration = Symbol();
  callerStates.clear();
  completionOrder = 0;
}

export function repeatCallerKey(caller: {
  conversationId?: string | null;
  sessionId?: string | null;
  requestId?: string | null;
  providerSessionKey?: string | null;
}): string | null {
  if (caller.conversationId) return `chat:${caller.conversationId}`;
  if (caller.sessionId) return `session:${caller.sessionId}`;
  if (caller.providerSessionKey) return `psk:${caller.providerSessionKey}`;
  if (caller.requestId) return `req:${caller.requestId}`;
  return null;
}

export function canonicalRepeatTargetKey(fsId: string, realPath: string): string {
  // The sandbox already resolved the spelling. Whitespace and backslashes are
  // significant in POSIX filenames, including SFTP paths on Windows hosts.
  const normalized = fsId === 'local' && process.platform === 'win32'
    ? path.win32.normalize(realPath).replace(/\\/g, '/').toLowerCase()
    : path.posix.normalize(realPath);
  return `${fsId}\0${normalized}`;
}

/** Merge/transfer provisional streak into the proven caller bucket when late identity resolves. */
export function promoteRepeatCallerKey(fromKey: string | null, toKey: string | null): void {
  if (!fromKey || !toKey || fromKey === toKey) return;
  const from = callerStates.get(fromKey);
  if (!from) return;
  // The same proof is required before admission and after a running call gains
  // an owner. An unbound or contested provider session cannot transfer history.
  if (fromKey.startsWith('psk:')) {
    const owner = providerSessionOwner(fromKey.slice(4));
    if (!owner || repeatCallerKey(owner) !== toKey) return;
  }
  callerStates.delete(fromKey);
  const target = getOrCreateState(toKey);
  target.calls = latest(target.calls, from.calls, MAX_CONSECUTIVE_IDENTICAL_FAILURES);
  for (const [key, history] of from.paths) rememberPath(target, key, history);
  // Promotion is not a fresh access. Evict by original completion order.
  target.paths = new Map([...target.paths].sort((a, b) => (a[1][0]?.order ?? 0) - (b[1][0]?.order ?? 0)));
  trimPatchPaths(target);
}

function isExemptFromExactRepeat(tool: string, args: unknown): boolean {
  if (EXEMPT_TOOLS.has(tool)) return true;
  if (tool === 'agents' && args && typeof args === 'object') {
    const action = (args as { action?: unknown }).action;
    if (action === 'status' || action === 'finish') return true;
  }
  return false;
}

function stableJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  if (Array.isArray(value)) return `[${value.map(item => stableJson(item, seen)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry, seen)}`).join(',')}}`;
}

export function toolCallSignature(surface: string, tool: string, args: unknown): string {
  return createHash('sha256')
    .update(surface)
    .update('\0')
    .update(tool)
    .update('\0')
    .update(stableJson(args))
    .digest('hex');
}

function trimPatchPaths(state: CallerRepeatState): void {
  while (state.paths.size > MAX_PATCH_PATHS_PER_CALLER) {
    const oldest = state.paths.keys().next().value as string | undefined;
    if (!oldest) break;
    state.paths.delete(oldest);
  }
}

function getOrCreateState(key: string): CallerRepeatState {
  const existing = callerStates.get(key);
  if (existing) {
    callerStates.delete(key);
    callerStates.set(key, existing);
    return existing;
  }
  const created: CallerRepeatState = {
    calls: [],
    paths: new Map()
  };
  callerStates.set(key, created);
  while (callerStates.size > MAX_TRACKED_CALLERS) {
    const oldest = callerStates.keys().next().value as string | undefined;
    if (!oldest) break;
    callerStates.delete(oldest);
  }
  return created;
}

export type RepeatBlockVerdict =
  | { blocked: true; kind: 'identical'; tool: string; count: number; message: string }
  | { blocked: true; kind: 'patch_streak'; tool: 'apply_patch'; path: string; count: number; message: string }
  | { blocked: false };

export function checkResolvedPatchStreak(
  callerKey: string | null,
  targets: readonly PatchRepeatTarget[]
): RepeatBlockVerdict {
  if (!callerKey || targets.length === 0) return { blocked: false };
  const state = callerStates.get(callerKey);
  if (!state) return { blocked: false };
  callerStates.delete(callerKey);
  callerStates.set(callerKey, state);

  for (const target of targets) {
    if (target.kind === 'add') continue;
    const history = state.paths.get(target.key);
    if (history?.length === MAX_CONSECUTIVE_PATCH_PATH_FAILURES && history.every(event => event.failure !== null)) {
      const count = history.length;
      return {
        blocked: true,
        kind: 'patch_streak',
        tool: 'apply_patch',
        path: target.displayPath,
        count,
        message:
          `MUTATION_RECOVERY_REQUIRED: apply_patch failed ${count} times in a row on ${target.displayPath}. ` +
          'No patch was applied. Read the file with read to inspect its current lines (or use Add File if creating a missing file) before attempting another patch.'
      };
    }
  }
  return { blocked: false };
}

export function checkRepeatBlock(
  callerKey: string | null,
  surface: string,
  tool: string,
  args: unknown
): RepeatBlockVerdict {
  if (!callerKey) return { blocked: false };
  const state = callerStates.get(callerKey);
  if (!state) return { blocked: false };
  callerStates.delete(callerKey);
  callerStates.set(callerKey, state);

  if (!isExemptFromExactRepeat(tool, args)) {
    const signature = toolCallSignature(surface, tool, args);
    if (state.calls.length === MAX_CONSECUTIVE_IDENTICAL_FAILURES && state.calls.every(event => event.failure === signature)) {
      return {
        blocked: true,
        kind: 'identical',
        tool,
        count: state.calls.length,
        message:
          `REPEAT_BLOCKED: ${tool} already failed ${state.calls.length} times in a row with identical arguments. ` +
          'No tool was run. Read the previous error, inspect the target again, or change your arguments/approach instead of repeating the same call.'
      };
    }
  }

  return { blocked: false };
}

export interface RepeatOutcomeContext {
  resolvedReadTargets?: readonly string[];
  resolvedPatchTargets?: readonly PatchRepeatTarget[];
}

export function recordRepeatOutcome(
  callerKey: string | null,
  surface: string,
  tool: string,
  args: unknown,
  outcome: 'ok' | 'failed' | 'ignored',
  ctx?: RepeatOutcomeContext
): void {
  if (!callerKey || outcome === 'ignored') return;
  const state = getOrCreateState(callerKey);

  const order = ++completionOrder;
  if (!isExemptFromExactRepeat(tool, args)) {
    const failure = outcome === 'failed' ? toolCallSignature(surface, tool, args) : null;
    state.calls.unshift({ order, failure });
    state.calls.length = Math.min(state.calls.length, MAX_CONSECUTIVE_IDENTICAL_FAILURES);
  }

  // Intercepted shell patches report the same resolved targets as direct patches.
  const touched = new Set(outcome === 'ok' && tool === 'read' ? ctx?.resolvedReadTargets : []);
  for (const target of ctx?.resolvedPatchTargets ?? []) {
    if (outcome === 'ok' || target.kind === 'mutate') touched.add(target.key);
  }
  for (const key of touched) {
    rememberPath(state, key, [{ order, failure: outcome === 'failed' ? tool : null }]);
  }
  trimPatchPaths(state);
}
