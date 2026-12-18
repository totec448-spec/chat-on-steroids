import type { ModelUsage } from './usage.js';

/** How long a reading ChatGPT's page gave stays a current value; the same rule as the Usage tab. */
export const USAGE_CHIP_FRESH_MS = 10 * 60000;

export interface UsageChipWindow {
  /** The window length in seconds, or null when the page did not say. */
  windowSeconds: number | null;
  remainingPercent: number;
  resetAt: number | null;
}
/**
 * What the composer chip shows. `fresh` has at least one window that is still a current value;
 * `stale` means there was a reading but none of it is current (too old, or its window has reset),
 * so no percentage is shown; `hidden` means nothing is known.
 */
export type UsageChipState =
  | { kind: 'hidden' }
  | { kind: 'fresh'; observedAt: number; windows: UsageChipWindow[] }
  | { kind: 'stale'; observedAt: number };

/**
 * The chip reads only the rows ChatGPT's page already reported (the base `wham/usage` pool, model
 * "Codex"; separate model pools such as Spark stay on the Usage tab). A row with no percentage,
 * and a row of another scope, is not shown. Windows are ordered shortest first, at most two.
 */
export function usageChipState(rows: readonly ModelUsage[], now: number): UsageChipState {
  const windows = rows.filter(row => row.scope === 'codex' && row.model === 'Codex' && row.remainingPercent !== null && Number.isFinite(row.observedAt));
  if (!windows.length) return { kind: 'hidden' };
  const observedAt = Math.max(...windows.map(row => row.observedAt));
  const current = windows
    .filter(row => now - row.observedAt <= USAGE_CHIP_FRESH_MS && (row.resetAt === null || row.resetAt > now))
    .sort((a, b) => (a.windowSeconds ?? Infinity) - (b.windowSeconds ?? Infinity))
    .slice(0, 2)
    .map(row => ({ windowSeconds: row.windowSeconds, remainingPercent: Math.max(0, Math.min(100, Math.round(row.remainingPercent!))), resetAt: row.resetAt }));
  return current.length ? { kind: 'fresh', observedAt, windows: current } : { kind: 'stale', observedAt };
}
