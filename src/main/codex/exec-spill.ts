import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import type { AgentPlan } from '../../shared/agent-plan.js';
import { formatBytes } from '../fsops.js';
import type { ExecCommandToolOutput } from './unified-exec.js';

export const EXEC_SPILL_THRESHOLD_BYTES = 16 * 1024;
const MAX_ERROR_TAIL_LINES = 6;
const MAX_LINE_CHARS = 180;
const ERROR_LINE_RE = /(?:\bERROR\b|\bFAIL(?:ED)?\b|AssertionError|SyntaxError|ReferenceError|TypeError|Error:|TS\d{4}:|ENOENT)/i;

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

export async function spillOversizedExecOutput(
  output: ExecCommandToolOutput,
  options: { benign: boolean; thresholdBytes?: number; spillDir?: string }
): Promise<string | null> {
  const rawBuffer = output.displayOutput ?? output.rawOutput;
  const rawBytes = rawBuffer.byteLength;
  const threshold = options.thresholdBytes ?? EXEC_SPILL_THRESHOLD_BYTES;
  const truncated = output.originalTokenCount !== null || output.outputOmittedBytes !== null;
  if (!truncated && rawBytes <= threshold) return null;

  const text = rawBuffer.toString('utf8');
  const lineCount = text === '' ? 0 : text.split(/\r?\n/).length;
  const dir = options.spillDir ?? nodePath.join(os.tmpdir(), 'cos-exec-logs');
  let logPath: string | null = null;
  try {
    await fs.mkdir(dir, { recursive: true });
    const id = output.processId ?? output.completedSessionId ?? randomUUID().slice(0, 8);
    logPath = nodePath.join(dir, `exec-${Date.now()}-${id}.log`);
    await fs.writeFile(logPath, text, 'utf8');
  } catch {
    logPath = null;
  }

  const tail =
    output.exitCode !== null && output.exitCode !== 0 && !options.benign
      ? extractErrorTail(text)
      : [];

  const parts: string[] = [];
  if (logPath) {
    parts.push(`Full output (${lineCount} lines, ${formatBytes(rawBytes)}) saved to ${logPath}.`);
  } else {
    parts.push(`Large output (${lineCount} lines, ${formatBytes(rawBytes)}) was compacted.`);
  }
  if (tail.length > 0) {
    parts.push(`Tail highlights:\n${tail.map((line) => `  ${line}`).join('\n')}`);
  }
  return parts.join('\n');
}

export function formatPlanStateFooter(plan: AgentPlan | null | undefined): string | null {
  if (!plan || !Array.isArray(plan.plan) || plan.plan.length === 0) return null;
  const total = plan.plan.length;
  const completed = plan.plan.filter((step) => step.status === 'completed').length;
  const active =
    plan.plan.find((step) => step.status === 'in_progress') ??
    plan.plan.find((step) => step.status === 'pending');
  const suffix = active ? ` (next: ${active.step})` : ' (all steps completed)';
  return `State: plan ${completed}/${total} done${suffix}`;
}
