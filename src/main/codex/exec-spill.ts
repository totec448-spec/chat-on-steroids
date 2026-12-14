import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentPlan } from '../../shared/agent-plan.js';
import { formatBytes } from '../fsops.js';
import { logInfo, logWarn } from '../logger.js';
import type { ExecCommandToolOutput } from './unified-exec.js';

export const EXEC_SPILL_THRESHOLD_BYTES = 16 * 1024;
export const EXEC_LOG_VIRTUAL_PREFIX = '/.cos/exec-logs/';

const MAX_LOG_ENTRIES = 24;
const MAX_TOTAL_LOG_BYTES = 4 * 1024 * 1024;
const MAX_SINGLE_LOG_BYTES = 1024 * 1024;
const MAX_ERROR_TAIL_LINES = 6;
const MAX_LINE_CHARS = 180;
const ERROR_LINE_RE = /(?:\bERROR\b|\bFAIL(?:ED)?\b|AssertionError|SyntaxError|ReferenceError|TypeError|Error:|TS\d{4}:|ENOENT)/i;

interface StoredExecLog {
  virtualPath: string;
  ownerKey: string;
  lines: string[];
  bytes: number;
  modified: string;
}

const execLogs = new Map<string, StoredExecLog>();
let totalStoredBytes = 0;
let nextLogSeq = 1;
let logEpoch = randomUUID().slice(0, 8);

export function resetExecLogs(): void {
  execLogs.clear();
  totalStoredBytes = 0;
  nextLogSeq = 1;
  logEpoch = randomUUID().slice(0, 8);
}

export function execLogOwnerKey(caller?: {
  conversationId?: string | null;
  sessionId?: string | null;
  requestId?: string | null;
  providerSessionKey?: string | null;
} | null): string | null {
  if (caller?.conversationId) return `chat:${caller.conversationId}`;
  if (caller?.sessionId) return `session:${caller.sessionId}`;
  if (caller?.providerSessionKey) return `psk:${caller.providerSessionKey}`;
  if (caller?.requestId) return `req:${caller.requestId}`;
  return null;
}

export function normalizeVirtualExecLogPath(raw: string): string {
  return path.posix.normalize(raw.trim().replace(/\\/g, '/'));
}

export function isVirtualExecLogPath(raw: string): boolean {
  return typeof raw === 'string' && normalizeVirtualExecLogPath(raw).startsWith(EXEC_LOG_VIRTUAL_PREFIX);
}

function clipLine(line: string): string {
  const trimmed = line.trimEnd();
  return trimmed.length > MAX_LINE_CHARS ? `${trimmed.slice(0, MAX_LINE_CHARS - 1)}…` : trimmed;
}

export function extractErrorTail(text: string): string[] {
  const lines = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return [];

  const matched = lines.filter((line) => ERROR_LINE_RE.test(line));
  const selected = (matched.length > 0 ? matched : lines).slice(-MAX_ERROR_TAIL_LINES);
  return selected.map(clipLine);
}

function splitExecLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function storeVirtualExecLog(ownerKey: string, rawText: string, maxSingleBytes: number): StoredExecLog {
  let retained = rawText;
  let storedBytes = Buffer.byteLength(retained, 'utf8');
  if (storedBytes > maxSingleBytes) {
    const buf = Buffer.from(retained, 'utf8');
    retained = buf.subarray(Math.max(0, buf.byteLength - maxSingleBytes)).toString('utf8');
    const firstNl = retained.indexOf('\n');
    if (firstNl >= 0 && firstNl < 256) retained = retained.slice(firstNl + 1);
    storedBytes = Buffer.byteLength(retained, 'utf8');
  }

  const lines = splitExecLines(retained);

  const virtualPath = `${EXEC_LOG_VIRTUAL_PREFIX}exec-${logEpoch}-${nextLogSeq++}.log`;
  const entry: StoredExecLog = {
    virtualPath,
    ownerKey,
    lines,
    bytes: storedBytes,
    modified: new Date().toISOString()
  };

  execLogs.set(virtualPath, entry);
  totalStoredBytes += storedBytes;
  while (execLogs.size > MAX_LOG_ENTRIES || totalStoredBytes > MAX_TOTAL_LOG_BYTES) {
    const oldestKey = execLogs.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const evicted = execLogs.get(oldestKey);
    execLogs.delete(oldestKey);
    if (evicted) {
      totalStoredBytes = Math.max(0, totalStoredBytes - evicted.bytes);
      logInfo(`exec: evicted virtual log ${oldestKey} for ${evicted.ownerKey} (${formatBytes(evicted.bytes)})`);
    }
  }
  return entry;
}

export async function spillOversizedExecOutput(
  output: ExecCommandToolOutput,
  options: { benign: boolean; ownerKey?: string | null; thresholdBytes?: number; maxSingleBytes?: number }
): Promise<string | null> {
  const rawBuffer = output.displayOutput ?? output.rawOutput;
  const rawBytes = rawBuffer.byteLength;
  const threshold = options.thresholdBytes ?? EXEC_SPILL_THRESHOLD_BYTES;
  const truncated = typeof output.outputOmittedBytes === 'number' && output.outputOmittedBytes > 0;
  if (!truncated && rawBytes <= threshold) return null;

  const ownerKey = options.ownerKey ?? null;
  if (!ownerKey) {
    logWarn('exec: skipped virtual log spill because caller identity could not be established');
    return null;
  }

  const fullText = rawBuffer.toString('utf8');
  const fullLines = splitExecLines(fullText).length;
  const entry = storeVirtualExecLog(ownerKey, fullText, options.maxSingleBytes ?? MAX_SINGLE_LOG_BYTES);

  const tail =
    output.exitCode !== null && output.exitCode !== 0 && !options.benign
      ? extractErrorTail(fullText)
      : [];

  logInfo(`exec: retained ${formatBytes(entry.bytes)} log at ${entry.virtualPath} for ${ownerKey}`);
  const summaryLine =
    entry.bytes < rawBytes
      ? `Retained tail (${entry.lines.length} of ${fullLines} lines, ${formatBytes(entry.bytes)} of ${formatBytes(rawBytes)}) is available via read at ${entry.virtualPath}.`
      : `Full output (${entry.lines.length} lines, ${formatBytes(entry.bytes)}) is available via read at ${entry.virtualPath}.`;
  const parts = [summaryLine];
  if (tail.length > 0) {
    parts.push(`Tail highlights:\n${tail.map((line) => `  ${line}`).join('\n')}`);
  }
  return parts.join('\n');
}

export interface VirtualExecLogSlice {
  virtualPath: string;
  text: string;
  firstLine: number;
  lastLine: number;
  totalLines: number;
  hasMore: boolean;
  bytes: number;
  modified: string;
}

export function readVirtualExecLog(
  requestedPath: string,
  ownerKey: string | null | undefined,
  options: { startLine?: number; endLine?: number } = {}
): VirtualExecLogSlice | null {
  if (!ownerKey) return null;
  const normalized = normalizeVirtualExecLogPath(requestedPath);
  const entry = execLogs.get(normalized);
  if (!entry || entry.ownerKey !== ownerKey) return null;

  const totalLines = entry.lines.length;
  const start = Math.max(1, Math.floor(options.startLine ?? 1));
  const end = options.endLine === undefined ? totalLines : Math.min(totalLines, Math.floor(options.endLine));
  if (totalLines === 0 || start > totalLines || end < start) {
    return {
      virtualPath: entry.virtualPath,
      text: '',
      firstLine: start,
      lastLine: start - 1,
      totalLines,
      hasMore: false,
      bytes: entry.bytes,
      modified: entry.modified
    };
  }
  const sliced = entry.lines.slice(start - 1, end);
  return {
    virtualPath: entry.virtualPath,
    text: sliced.join('\n'),
    firstLine: start,
    lastLine: start + sliced.length - 1,
    totalLines,
    hasMore: start + sliced.length - 1 < totalLines,
    bytes: entry.bytes,
    modified: entry.modified
  };
}

export function formatPlanStateFooter(plan: AgentPlan | null | undefined): string | null {
  if (!plan || !Array.isArray(plan.plan) || plan.plan.length === 0) return null;
  const total = plan.plan.length;
  const completed = plan.plan.filter((step) => step.status === 'completed').length;
  const active =
    plan.plan.find((step) => step.status === 'in_progress') ??
    plan.plan.find((step) => step.status === 'pending');
  const activeText = active ? active.step.replace(/\s+/g, ' ').trim() : '';
  const suffix = activeText ? ` (next: ${activeText})` : ' (all steps completed)';
  return `State: plan ${completed}/${total} done${suffix}`;
}
