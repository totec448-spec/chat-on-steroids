import { describe, expect, it } from 'vitest';
import { usageChipState } from '../src/shared/usage-chip.js';
import type { ModelUsage } from '../src/shared/usage.js';

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const row = (extra: Partial<ModelUsage>): ModelUsage => ({ model: 'Codex', scope: 'codex', remaining: null, remainingPercent: 75, resetAt: NOW + 3_600_000, windowSeconds: 18000, observedAt: NOW - 60_000, ...extra });

describe('the composer usage chip state', () => {
  it('is hidden when nothing is known or only other pools were reported', () => {
    expect(usageChipState([], NOW)).toEqual({ kind: 'hidden' });
    expect(usageChipState([row({ scope: 'model', model: 'gpt-6-pro', remaining: 5, remainingPercent: null }), row({ model: 'GPT-5.3-Codex-Spark' })], NOW)).toEqual({ kind: 'hidden' });
  });

  it('shows a fresh reading with its percent and reset', () => {
    expect(usageChipState([row({})], NOW)).toEqual({ kind: 'fresh', observedAt: NOW - 60_000, windows: [{ windowSeconds: 18000, remainingPercent: 75, resetAt: NOW + 3_600_000 }] });
  });

  it('orders two windows shortest first and shows one when only one is reported', () => {
    const state = usageChipState([row({ windowSeconds: 604800, remainingPercent: 40 }), row({})], NOW);
    expect(state.kind === 'fresh' && state.windows.map(window => window.windowSeconds)).toEqual([18000, 604800]);
    const one = usageChipState([row({ windowSeconds: 604800, remainingPercent: 40 })], NOW);
    expect(one.kind === 'fresh' && one.windows).toHaveLength(1);
  });

  it('keeps the last seen time but no percent once the reading is older than ten minutes', () => {
    expect(usageChipState([row({ observedAt: NOW - 10 * 60000 })], NOW).kind).toBe('fresh');
    expect(usageChipState([row({ observedAt: NOW - 10 * 60000 - 1 })], NOW)).toEqual({ kind: 'stale', observedAt: NOW - 10 * 60000 - 1 });
  });

  it('treats a window whose reset has passed as not current, and keeps the others', () => {
    expect(usageChipState([row({ resetAt: NOW - 1 })], NOW)).toEqual({ kind: 'stale', observedAt: NOW - 60_000 });
    const mixed = usageChipState([row({ resetAt: NOW - 1 }), row({ windowSeconds: 604800, remainingPercent: 40, resetAt: NOW + 86_400_000 })], NOW);
    expect(mixed.kind === 'fresh' && mixed.windows).toEqual([{ windowSeconds: 604800, remainingPercent: 40, resetAt: NOW + 86_400_000 }]);
  });

  it('accepts a window with no reset time and rounds into 0-100', () => {
    const state = usageChipState([row({ resetAt: null, remainingPercent: 33.6 })], NOW);
    expect(state.kind === 'fresh' && state.windows[0]).toMatchObject({ remainingPercent: 34, resetAt: null });
  });
});
