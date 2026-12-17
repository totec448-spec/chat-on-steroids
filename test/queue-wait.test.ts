import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { QUEUE_WAIT_REASONS, queueWaitLogText, visibleQueueWait, type QueueWaitReason } from '../src/shared/queue-wait.js';

it('keeps the reasons a small closed list', () => {
  expect([...QUEUE_WAIT_REASONS]).toEqual(['not-queued', 'not-offerable', 'not-due', 'send-check', 'earlier-message', 'turn-running',
    'tool-result', 'recovery', 'busy-retry', 'chat-unresolved', 'tab-closed', 'chat-blocked', 'chat-restoring', 'setup-failed', 'slot']);
});

it('shows only the reasons that have no line of their own', () => {
  const shown = QUEUE_WAIT_REASONS.filter(reason => visibleQueueWait(reason) === reason);
  expect(shown).toEqual(['earlier-message', 'turn-running', 'tool-result', 'recovery', 'busy-retry', 'chat-unresolved', 'tab-closed', 'chat-blocked', 'chat-restoring']);
  expect(visibleQueueWait(null)).toBeUndefined();
  expect(visibleQueueWait(undefined)).toBeUndefined();
});

it('words every shown reason in the queue row', () => {
  const source = readFileSync('src/renderer/chat.ts', 'utf8');
  const body = source.slice(source.indexOf('function queueGateText'), source.indexOf('function queuedWaitReason'));
  for (const reason of QUEUE_WAIT_REASONS.filter((r): r is QueueWaitReason => visibleQueueWait(r) !== undefined))
    expect(body, reason).toContain(`case '${reason}':`);
});

it('writes the code in front of the text in a log line', () => {
  expect(queueWaitLogText('turn-running', "its chat's turn is still running")).toBe("[turn-running] its chat's turn is still running");
});
