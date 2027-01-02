import { expect, it } from 'vitest';
import { stallStep, toollessStreak } from '../src/main/tool-stall.js';
import type { SessionEvent } from '../src/shared/session.js';

/** T = a turn with a tool call, . = one without, S = one the person stopped. */
function turns(pattern: string, named = true): SessionEvent[] {
  return [...pattern].flatMap((mark, index) => {
    const at = (index + 1) * 100_000, turnId = `t${index}`;
    return [
      { kind: 'turn_start', source: 'extension', turnId, time: at },
      ...(mark === 'T' ? [{ kind: 'tool_call', source: 'mcp', time: at + 5_000, ...(named ? { turnId } : {}), call: { tool: 'exec_command' } }] : []),
      { kind: 'turn_end', source: 'extension', turnId, time: at + 10_000, outcome: mark === 'S' ? 'stopped' : 'completed' }
    ];
  }) as unknown as SessionEvent[];
}
it.each([['TT', 0], ['T.', 1], ['T...', 3], ['T..T', 0], ['T..T.', 1], ['T.S.', 2]])('counts the turns without tools at the end of %s', (pattern, streak) => {
  expect(toollessStreak(turns(pattern as string))).toBe(streak);
  expect(toollessStreak(turns(pattern as string, false))).toBe(streak);
});
it.each([['T.', 'nudge'], ['T..', 'move'], ['.', 'none'], ['..', 'none'], ['...', 'nudge'], ['.....', 'move'], ['T', 'none']])(
  'decides what Goal does after %s, with more patience for a chat that never used a tool', (pattern, step) => {
    const events = turns(pattern);
    expect(stallStep(events, toollessStreak(events))).toBe(step);
  });
it('slows down when two fresh chats did not help', () => {
  expect(stallStep(turns('...'), 3, { moves: 1, since: 0 })).toBe('move');
  expect(stallStep(turns('...'), 3, { moves: 2, since: 0 })).toBe('wait');
});
it('starts counting again after the work moved to a fresh chat', () => { expect(toollessStreak(turns('T....'), 300_001)).toBe(2); });
it('does not take waiting calls for work', () => {
  const events = turns('TT');
  (events[4] as unknown as { call: { tool: string } }).call.tool = 'session_finish';
  expect(toollessStreak(events)).toBe(1);
});
