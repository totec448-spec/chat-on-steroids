import { describe, expect, it, vi } from 'vitest';
import { isAnnotationOnly, noteAnnotationOnly, resetAnnotationNotes } from '../src/main/session/annotation-marker.js';

describe('a final answer that is only ChatGPT\'s annotation marker (#2461)', () => {
  it('recognises the bare marker and the marker with its attributes, and nothing else', () => {
    for (const text of [':codex-annotation', '  :codex-annotation\n', ':codex-annotation{index="1" id="db764bf6-3387-47b5-b316-11b4f16087c6"}', ':codex-annotation :codex-annotation{index="2" id="x"}'])
      expect(isAnnotationOnly(text), text).toBe(true);
    for (const text of ['', 'Answer :codex-annotation', ':codex-annotation is the marker ChatGPT uses', 'text\n:codex-annotation{index="1" id="x"}', ':codex-annotations'])
      expect(isAnnotationOnly(text), text).toBe(false);
  });
  it('logs one line per message, names the chat and never the text', () => {
    resetAnnotationNotes();
    const log = vi.fn();
    noteAnnotationOnly('chat-1', 'message-1', log);
    noteAnnotationOnly('chat-1', 'message-1', log);
    noteAnnotationOnly('chat-1', 'message-2', log);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0]![0]).toContain('chat-1');
    expect(log.mock.calls[0]![0]).toContain('annotation marker');
    expect(log.mock.calls[0]![0]).not.toContain(':codex-annotation');
  });
  it('still recognises a replay of a recent message when the window is full', () => {
    resetAnnotationNotes();
    const log = vi.fn();
    for (let index = 0; index < 500; index++) noteAnnotationOnly('chat', `message-${index}`, log);
    noteAnnotationOnly('chat', 'message-500', log);
    // message-499 is the newest before the boundary: replaying it must not log again.
    noteAnnotationOnly('chat', 'message-499', log);
    expect(log).toHaveBeenCalledTimes(501);
    // The oldest key was the one evicted.
    noteAnnotationOnly('chat', 'message-0', log);
    expect(log).toHaveBeenCalledTimes(502);
  });
  it('keeps its memory bounded', () => {
    resetAnnotationNotes();
    const log = vi.fn();
    for (let index = 0; index < 600; index++) noteAnnotationOnly('chat', `message-${index}`, log);
    expect(log).toHaveBeenCalledTimes(600);
    noteAnnotationOnly('chat', 'message-599', log);
    expect(log).toHaveBeenCalledTimes(600);
  });
});
