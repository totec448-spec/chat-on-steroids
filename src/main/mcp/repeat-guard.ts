import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Root } from '../../shared/types.js';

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

interface CallerRepeatState {
  lastFailureSignature: string | null;
  identicalFailures: number;
  patchFailuresByPath: Map<string, number>;
}

const callerStates = new Map<string, CallerRepeatState>();

export function resetRepeatGuard(): void {
  callerStates.clear();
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

export function fsIdOfRoot(root: Root): string {
  return root.remote ? `ssh:${root.remote.host}:${root.remote.port ?? 22}` : 'local';
}

function normalizeTargetPath(fsId: string, raw: string): string {
  const trimmed = raw.trim();
  if (fsId === 'local' && process.platform === 'win32') {
    return path.win32.normalize(trimmed).replace(/\\/g, '/').toLowerCase();
  }
  if (fsId === 'raw') {
    return path.posix.normalize(trimmed.replace(/\\/g, '/'));
  }
  return path.posix.normalize(trimmed);
}

export function canonicalRepeatTargetKey(fsId: string, realPath: string): string {
  return `${fsId}\0${normalizeTargetPath(fsId, realPath)}`;
}

/** Merge/transfer provisional streak into the proven caller bucket when late identity resolves. */
export function promoteRepeatCallerKey(fromKey: string | null, toKey: string | null): void {
  if (!fromKey || !toKey || fromKey === toKey) return;
  const from = callerStates.get(fromKey);
  if (!from) return;
  callerStates.delete(fromKey);
  const target = getOrCreateState(toKey);
  if (from.lastFailureSignature !== null) {
    if (target.lastFailureSignature === from.lastFailureSignature) {
      target.identicalFailures += from.identicalFailures;
    } else if (target.lastFailureSignature === null || from.identicalFailures > target.identicalFailures) {
      target.lastFailureSignature = from.lastFailureSignature;
      target.identicalFailures = from.identicalFailures;
    }
  }
  for (const [targetKey, count] of from.patchFailuresByPath) {
    const next = (target.patchFailuresByPath.get(targetKey) ?? 0) + count;
    target.patchFailuresByPath.delete(targetKey);
    target.patchFailuresByPath.set(targetKey, next);
  }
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

function parsePatchTargetsFallback(args: unknown, tool: string): PatchRepeatTarget[] {
  if (!args || typeof args !== 'object') return [];
  const obj = args as { patch?: unknown; cmd?: unknown };
  const patch =
    typeof obj.patch === 'string' && obj.patch
      ? obj.patch
      : tool === 'exec_command' && typeof obj.cmd === 'string' && obj.cmd.includes('*** Begin Patch')
        ? obj.cmd
        : null;
  if (!patch) return [];
  const byKey = new Map<string, PatchRepeatTarget>();
  for (const line of patch.split(/\r?\n/)) {
    const addMatch = /^\*\*\*\s+Add\s+File:\s*(.+)$/.exec(line);
    if (addMatch?.[1]?.trim()) {
      const display = addMatch[1].trim();
      const key = canonicalRepeatTargetKey('raw', display);
      if (!byKey.has(key)) byKey.set(key, { key, displayPath: display, kind: 'add' });
      continue;
    }
    const modMatch = /^\*\*\*\s+(?:Update|Delete)\s+File:\s*(.+)$/.exec(line) ?? /^\*\*\*\s+Move to:\s*(.+)$/.exec(line);
    if (modMatch?.[1]?.trim()) {
      const display = modMatch[1].trim();
      const key = canonicalRepeatTargetKey('raw', display);
      byKey.set(key, { key, displayPath: display, kind: 'mutate' });
    }
  }
  return [...byKey.values()];
}

function parseRawReadKeys(args: unknown): string[] {
  if (!args || typeof args !== 'object') return [];
  const paths = (args as { paths?: unknown }).paths;
  if (!Array.isArray(paths)) return [];
  return paths
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map(item => canonicalRepeatTargetKey('raw', item.replace(/:\d+(?:-\d+)?$/, '')));
}

function trimPatchPaths(state: CallerRepeatState): void {
  while (state.patchFailuresByPath.size > MAX_PATCH_PATHS_PER_CALLER) {
    const oldest = state.patchFailuresByPath.keys().next().value as string | undefined;
    if (!oldest) break;
    state.patchFailuresByPath.delete(oldest);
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
    lastFailureSignature: null,
    identicalFailures: 0,
    patchFailuresByPath: new Map()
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
    const count = state.patchFailuresByPath.get(target.key) ?? 0;
    if (count >= MAX_CONSECUTIVE_PATCH_PATH_FAILURES) {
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
    if (state.lastFailureSignature === signature && state.identicalFailures >= MAX_CONSECUTIVE_IDENTICAL_FAILURES) {
      return {
        blocked: true,
        kind: 'identical',
        tool,
        count: state.identicalFailures,
        message:
          `REPEAT_BLOCKED: ${tool} already failed ${state.identicalFailures} times in a row with identical arguments. ` +
          'No tool was run. Read the previous error, inspect the target again, or change your arguments/approach instead of repeating the same call.'
      };
    }
  }

  if (tool === 'apply_patch' || tool === 'exec_command') {
    return checkResolvedPatchStreak(callerKey, parsePatchTargetsFallback(args, tool));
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

  const patchTargets =
    ctx?.resolvedPatchTargets && ctx.resolvedPatchTargets.length > 0
      ? ctx.resolvedPatchTargets
      : (tool === 'apply_patch' || tool === 'exec_command' ? parsePatchTargetsFallback(args, tool) : []);

  if (outcome === 'ok') {
    if (!isExemptFromExactRepeat(tool, args)) {
      state.lastFailureSignature = null;
      state.identicalFailures = 0;
    }
    for (const target of patchTargets) {
      state.patchFailuresByPath.delete(target.key);
    }
    if (tool === 'read') {
      const clearKeys = ctx?.resolvedReadTargets
        ? ctx.resolvedReadTargets
        : parseRawReadKeys(args);
      for (const key of clearKeys) {
        state.patchFailuresByPath.delete(key);
      }
    }
    return;
  }

  if (!isExemptFromExactRepeat(tool, args)) {
    const signature = toolCallSignature(surface, tool, args);
    if (state.lastFailureSignature === signature) {
      state.identicalFailures += 1;
    } else {
      state.lastFailureSignature = signature;
      state.identicalFailures = 1;
    }
  }

  for (const target of patchTargets) {
    if (target.kind === 'add') continue;
    const next = (state.patchFailuresByPath.get(target.key) ?? 0) + 1;
    state.patchFailuresByPath.delete(target.key);
    state.patchFailuresByPath.set(target.key, next);
  }
  trimPatchPaths(state);
}
