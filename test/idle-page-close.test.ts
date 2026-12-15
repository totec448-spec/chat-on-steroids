import { beforeEach, describe, expect, it } from 'vitest';
import {
  decideIdlePageClose,
  idlePageCloseAfterMs,
  resetIdlePageCloseForTests,
  selectIdlePages,
  type IdlePageFacts
} from '../src/main/idle-page-close.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const AFTER = 30 * MIN;
const CHAT = 'aaaaaaaa-1111-4222-8333-444444444444';

/** A chat that is quiet in every way and last worked two hours ago. */
function quiet(overrides: Partial<IdlePageFacts> = {}): IdlePageFacts {
  return {
    conversationId: CHAT, lastWorkAt: NOW - 120 * MIN, turnOpen: false, runningToolCalls: 0,
    queuedInput: false, approvalWaiting: false, goalActive: false, appHold: false,
    continuationDestination: false, ...overrides
  };
}

beforeEach(() => resetIdlePageCloseForTests());

describe('idle page closer: the setting', () => {
  it('is off for a missing, zero, negative, fractional or non-numeric value', () => {
    for (const value of [undefined, null, 0, -5, 12.5, '30', NaN, Infinity]) expect(idlePageCloseAfterMs(value), String(value)).toBeNull();
  });
  it('turns minutes into milliseconds, never below five minutes or above a day', () => {
    expect(idlePageCloseAfterMs(30)).toBe(30 * MIN);
    expect(idlePageCloseAfterMs(1)).toBe(5 * MIN);
    expect(idlePageCloseAfterMs(100_000)).toBe(1440 * MIN);
  });
});

describe('idle page closer: the rules', () => {
  it('closes a chat that is quiet in every way once the idle time has passed', () => {
    expect(decideIdlePageClose(quiet(), AFTER, NOW)).toEqual({ close: true, reason: 'idle' });
  });
  it('does nothing while the setting is off', () => {
    expect(decideIdlePageClose(quiet(), null, NOW)).toEqual({ close: false, reason: 'off' });
  });
  it('keeps the page during the grace period, and closes exactly when it ends', () => {
    expect(decideIdlePageClose(quiet({ lastWorkAt: NOW - AFTER + 1 }), AFTER, NOW)).toEqual({ close: false, reason: 'within-grace' });
    expect(decideIdlePageClose(quiet({ lastWorkAt: NOW - AFTER }), AFTER, NOW)).toEqual({ close: true, reason: 'idle' });
  });
  it('treats work stamped in the future (a clock that moved back) as recent', () => {
    expect(decideIdlePageClose(quiet({ lastWorkAt: NOW + 5 * MIN }), AFTER, NOW)).toEqual({ close: false, reason: 'within-grace' });
  });
  it('keeps a page that has no recorded work to time the idle period from', () => {
    expect(decideIdlePageClose(quiet({ lastWorkAt: null }), AFTER, NOW)).toEqual({ close: false, reason: 'no-record' });
  });
  it('keeps the page of a chat whose turn is still open, however long ago it last worked', () => {
    expect(decideIdlePageClose(quiet({ turnOpen: true }), AFTER, NOW)).toEqual({ close: false, reason: 'turn-open' });
  });
  it('keeps the page while a local tool call of that chat runs', () => {
    expect(decideIdlePageClose(quiet({ runningToolCalls: 1 }), AFTER, NOW)).toEqual({ close: false, reason: 'tool-running' });
  });
  it('keeps the page of a chat that has queued or in-flight input', () => {
    expect(decideIdlePageClose(quiet({ queuedInput: true }), AFTER, NOW)).toEqual({ close: false, reason: 'queued-input' });
  });
  it('keeps the page that shows ChatGPT\'s approval card', () => {
    expect(decideIdlePageClose(quiet({ approvalWaiting: true }), AFTER, NOW)).toEqual({ close: false, reason: 'approval-waiting' });
  });
  it('keeps the page of a chat Goal or Loop drives', () => {
    expect(decideIdlePageClose(quiet({ goalActive: true }), AFTER, NOW)).toEqual({ close: false, reason: 'goal-active' });
  });
  it('keeps a page the app holds for live work, a continuation or a waking worker', () => {
    expect(decideIdlePageClose(quiet({ appHold: true }), AFTER, NOW)).toEqual({ close: false, reason: 'app-hold' });
  });
  it('keeps the page of a chat that an unfinished Compact & Resume is moving into (#1012)', () => {
    expect(decideIdlePageClose(quiet({ continuationDestination: true }), AFTER, NOW))
      .toEqual({ close: false, reason: 'continuation-destination' });
  });
});

describe('idle page closer: one log line per decision', () => {
  const run = (facts: IdlePageFacts[], now: number, lines: string[]) => selectIdlePages(facts, AFTER, now, line => lines.push(line));

  it('returns the chats to close and says so once, not on every poll', () => {
    const lines: string[] = [];
    expect(run([quiet()], NOW, lines)).toEqual([CHAT]);
    expect(run([quiet()], NOW + 30_000, lines)).toEqual([CHAT]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(CHAT.slice(0, 8));
    expect(lines[0]).toMatch(/idle/);
  });
  it('says which safety rule keeps an idle page open, once, and again when the reason changes', () => {
    const lines: string[] = [];
    expect(run([quiet({ queuedInput: true })], NOW, lines)).toEqual([]);
    expect(run([quiet({ queuedInput: true })], NOW + 1000, lines)).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/queued/);
    expect(run([quiet({ approvalWaiting: true })], NOW + 2000, lines)).toEqual([]);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/approval/);
  });
  it('stays quiet while the grace period runs, then says the page was kept or released only when that is a real decision', () => {
    const lines: string[] = [];
    expect(run([quiet({ lastWorkAt: NOW - 1 * MIN })], NOW, lines)).toEqual([]);
    expect(lines).toEqual([]);
    expect(run([quiet({ lastWorkAt: NOW - 1 * MIN })], NOW + AFTER, lines)).toEqual([CHAT]);
    expect(lines).toHaveLength(1);
  });
  it('logs again after the chat did new work and went idle again', () => {
    const lines: string[] = [];
    run([quiet()], NOW, lines);
    run([quiet({ lastWorkAt: NOW })], NOW + MIN, lines);
    run([quiet({ lastWorkAt: NOW })], NOW + AFTER + MIN, lines);
    expect(lines).toHaveLength(2);
  });
  it('forgets a chat whose page is gone, so a reopened page is decided and logged afresh', () => {
    const lines: string[] = [];
    run([quiet()], NOW, lines);
    run([], NOW + MIN, lines);
    run([quiet()], NOW + 2 * MIN, lines);
    expect(lines).toHaveLength(2);
  });
  it('keeps a decision while another browser still shows the chat, so alternating polls do not repeat it', () => {
    const lines: string[] = [];
    const other = new Set([CHAT]);
    selectIdlePages([quiet()], AFTER, NOW, line => lines.push(line), other);
    selectIdlePages([], AFTER, NOW + 1000, line => lines.push(line), other);
    selectIdlePages([quiet()], AFTER, NOW + 2000, line => lines.push(line), other);
    expect(lines).toHaveLength(1);
  });
  it('names the Compact & Resume destination rule in the log, once', () => {
    const lines: string[] = [];
    const facts = [quiet({ continuationDestination: true })];
    expect(run(facts, NOW, lines)).toEqual([]);
    expect(run(facts, NOW + 1000, lines)).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/Compact & Resume/);
  });
  it('says nothing and closes nothing while the setting is off', () => {
    const lines: string[] = [];
    expect(selectIdlePages([quiet()], null, NOW, line => lines.push(line))).toEqual([]);
    expect(lines).toEqual([]);
  });
});
