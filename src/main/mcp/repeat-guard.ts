import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * Consecutive identical failing calls allowed before repeat-blocking intervenes.
 * On the (LIMIT + 1)-th identical consecutive attempt, the dispatcher returns
 * `REPEAT_BLOCKED` before executing the handler.
 */
export const MAX_CONSECUTIVE_IDENTICAL_FAILURES = 2;

/**
 * Consecutive failed `apply_patch` attempts on the same file path allowed before
 * requiring a `read` of that target (`MUTATION_RECOVERY_REQUIRED`).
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
  if (caller.requestId) return `req:${caller.requestId}`;
  if (caller.providerSessionKey) return `psk:${caller.providerSessionKey}`;
  return null;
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

function normalizePatchPath(raw: string): string {
  const normalized = path.posix.normalize(raw.trim().replace(/\\/g, '/'));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Extract target file paths from an `apply_patch` or intercepted shell-patch payload. */
export function extractPatchTargetPaths(args: unknown, tool = 'apply_patch'): string[] {
  if (!args || typeof args !== 'object') return [];
  const obj = args as { patch?: unknown; cmd?: unknown };
  const patch =
    typeof obj.patch === 'string' && obj.patch
      ? obj.patch
      : tool === 'exec_command' && typeof obj.cmd === 'string' && obj.cmd.includes('*** Begin Patch')
        ? obj.cmd
        : null;
  if (!patch) return [];
  const targets = new Set<string>();
  for (const line of patch.split(/\r?\n/)) {
    const match = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/.exec(line);
    if (match?.[1]?.trim()) targets.add(normalizePatchPath(match[1]));
    const moveMatch = /^\*\*\*\s+Move to:\s*(.+)$/.exec(line);
    if (moveMatch?.[1]?.trim()) targets.add(normalizePatchPath(moveMatch[1]));
  }
  return [...targets];
}

function extractReadPaths(args: unknown): string[] {
  if (!args || typeof args !== 'object') return [];
  const paths = (args as { paths?: unknown }).paths;
  if (!Array.isArray(paths)) return [];
  return paths
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map(item => normalizePatchPath(item.replace(/:\d+(?:-\d+)?$/, '')));
}

function sameOrSuffixPath(readPath: string, patchPath: string): boolean {
  if (readPath === patchPath) return true;
  return readPath.endsWith(`/${patchPath}`) || patchPath.endsWith(`/${readPath}`);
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
    for (const target of extractPatchTargetPaths(args, tool)) {
      const count = state.patchFailuresByPath.get(target) ?? 0;
      if (count >= MAX_CONSECUTIVE_PATCH_PATH_FAILURES) {
        return {
          blocked: true,
          kind: 'patch_streak',
          tool: 'apply_patch',
          path: target,
          count,
          message:
            `MUTATION_RECOVERY_REQUIRED: apply_patch failed ${count} times in a row on ${target}. ` +
            'No patch was applied. Read the file with read to inspect its current lines before attempting another patch.'
        };
      }
    }
  }

  return { blocked: false };
}

export function recordRepeatOutcome(
  callerKey: string | null,
  surface: string,
  tool: string,
  args: unknown,
  outcome: 'ok' | 'failed' | 'ignored'
): void {
  if (!callerKey || outcome === 'ignored') return;
  const state = getOrCreateState(callerKey);

  if (outcome === 'ok') {
    if (!isExemptFromExactRepeat(tool, args)) {
      state.lastFailureSignature = null;
      state.identicalFailures = 0;
    }
    if (tool === 'apply_patch' || tool === 'exec_command') {
      for (const target of extractPatchTargetPaths(args, tool)) {
        state.patchFailuresByPath.delete(target);
      }
    } else if (tool === 'read') {
      const readPaths = extractReadPaths(args);
      for (const tracked of [...state.patchFailuresByPath.keys()]) {
        if (readPaths.some(readPath => sameOrSuffixPath(readPath, tracked))) {
          state.patchFailuresByPath.delete(tracked);
        }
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

  if (tool === 'apply_patch' || tool === 'exec_command') {
    for (const target of extractPatchTargetPaths(args, tool)) {
      const next = (state.patchFailuresByPath.get(target) ?? 0) + 1;
      state.patchFailuresByPath.delete(target);
      state.patchFailuresByPath.set(target, next);
      while (state.patchFailuresByPath.size > MAX_PATCH_PATHS_PER_CALLER) {
        const oldest = state.patchFailuresByPath.keys().next().value as string | undefined;
        if (!oldest) break;
        state.patchFailuresByPath.delete(oldest);
      }
    }
  }
}
