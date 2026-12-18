import { registerEndpointReset } from '../mcp/endpoint-state.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentPlan } from '../../shared/agent-plan.js';
import { formatBytes } from '../fsops.js';
import { logInfo, logWarn } from '../logger.js';
import { providerSessionConflicting, requestCorrelation, requestCorrelationMatchesProviderSession } from '../session/correlation.js';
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
  requestId: string | null;
  data: Buffer;
  totalLines: number;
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
registerEndpointReset(resetExecLogs);

export function execLogOwnerKey(caller?: {
  conversationId?: string | null;
  sessionId?: string | null;
  requestId?: string | null;
  providerSessionKey?: string | null;
} | null): string | null {
  if (caller?.conversationId) return `chat:${caller.conversationId}`;
  if (caller?.sessionId) return `session:${caller.sessionId}`;
  if (caller?.providerSessionKey && !providerSessionConflicting(caller.providerSessionKey)) {
    return `psk:${caller.providerSessionKey}`;
  }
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

// Keep one owned buffer, not a string array with a slot per newline. A small
// retained tail must not keep the command's entire backing allocation alive.
function retainedBytes(raw: Buffer, limit: number): Buffer {
  let start = Math.max(0, raw.length - limit);
  if (start > 0 && raw[start - 1] !== 10) {
    const newline = raw.indexOf(10, start);
    if (newline >= start && newline < raw.length - 1 && newline - start < 256) start = newline + 1;
    else while (start < raw.length && (raw[start]! & 0xc0) === 0x80) start++;
  }
  return Buffer.from(raw.subarray(start));
}

function countLines(data: Buffer): number {
  let count = 0;
  for (const byte of data) if (byte === 10) count++;
  return data.length > 0 && data.at(-1) !== 10 ? count + 1 : count;
}

function storeVirtualExecLog(ownerKey: string, raw: Buffer, maxSingleBytes: number, requestId: string | null): StoredExecLog {
  const data = retainedBytes(raw, maxSingleBytes);
  const virtualPath = `${EXEC_LOG_VIRTUAL_PREFIX}exec-${logEpoch}-${nextLogSeq++}.log`;
  const entry: StoredExecLog = {
    virtualPath,
    ownerKey,
    requestId,
    data,
    totalLines: countLines(data),
    modified: new Date().toISOString()
  };

  execLogs.set(virtualPath, entry);
  totalStoredBytes += data.length;
  while (execLogs.size > MAX_LOG_ENTRIES || totalStoredBytes > MAX_TOTAL_LOG_BYTES) {
    const oldestKey = execLogs.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const evicted = execLogs.get(oldestKey);
    execLogs.delete(oldestKey);
    if (evicted) {
      totalStoredBytes = Math.max(0, totalStoredBytes - evicted.data.length);
      logInfo(`exec: evicted virtual log ${oldestKey} (${formatBytes(evicted.data.length)})`);
    }
  }
  return entry;
}

export async function spillOversizedExecOutput(
  output: ExecCommandToolOutput,
  options: { benign: boolean; ownerKey?: string | null; requestId?: string | null; thresholdBytes?: number; maxSingleBytes?: number }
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

  const entry = storeVirtualExecLog(ownerKey, rawBuffer, options.maxSingleBytes ?? MAX_SINGLE_LOG_BYTES, options.requestId ?? null);
  const tail = output.exitCode !== null && output.exitCode !== 0 && !options.benign
    ? extractErrorTail(rawBuffer.toString('utf8')) : [];

  const size = formatBytes(entry.data.length);
  logInfo(`exec: retained ${size} log at ${entry.virtualPath}`);
  const summary = entry.data.length < rawBytes
    ? `Retained tail (${entry.totalLines} of ${countLines(rawBuffer)} lines, ${size} of ${formatBytes(rawBytes)})`
    : `${truncated ? 'Captured output' : 'Full output'} (${entry.totalLines} lines, ${size})`;
  const omission = truncated ? ` ${output.outputOmittedBytes} bytes omitted before retention.` : '';
  const parts = [`${summary} is available via read at ${entry.virtualPath}.${omission}`];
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

// Only exact native proof of the originating request can attach a provisional log to a chat.
// A log path, a recent chat, or a matching project is not an ownership credential.
function ownsRecoveredLog(entry: StoredExecLog, ownerKey: string, sessionId?: string | null): boolean {
  if (!entry.requestId || !sessionId || !ownerKey.startsWith('chat:')) return false;
  const proof = requestCorrelation(entry.requestId);
  if (proof?.sessionId !== sessionId || `chat:${proof.conversationId}` !== ownerKey) return false;
  if (entry.ownerKey === `req:${entry.requestId}`) return true;
  if (!entry.ownerKey.startsWith('psk:')) return false;
  const providerKey = entry.ownerKey.slice(4);
  return !providerSessionConflicting(providerKey) && requestCorrelationMatchesProviderSession(proof, providerKey);
}

export function readVirtualExecLog(
  requestedPath: string,
  ownerKey: string | null | undefined,
  options: { startLine?: number; endLine?: number; sessionId?: string | null } = {}
): VirtualExecLogSlice | null {
  if (!ownerKey) return null;
  const normalized = normalizeVirtualExecLogPath(requestedPath);
  const entry = execLogs.get(normalized);
  if (!entry || (entry.ownerKey !== ownerKey && !ownsRecoveredLog(entry, ownerKey, options.sessionId))) return null;

  const { data, totalLines, virtualPath, modified } = entry;
  const firstLine = Math.max(1, Math.floor(options.startLine ?? 1));
  const end = Math.min(totalLines, Math.floor(options.endLine ?? totalLines));
  const lastLine = Math.max(firstLine - 1, end);
  let text = '';
  if (firstLine <= end) {
    let from = 0;
    for (let line = 1; line < firstLine; line++) from = data.indexOf(10, from) + 1;
    let to = data.length;
    if (end < totalLines) {
      to = from;
      for (let line = firstLine; line <= end; line++) to = data.indexOf(10, to) + 1;
    }
    text = data.toString('utf8', from, to).replace(/\r\n/g, '\n').replace(/\n$/, '');
  }
  return { virtualPath, text, firstLine, lastLine, totalLines, hasMore: lastLine < totalLines, bytes: data.length, modified };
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
