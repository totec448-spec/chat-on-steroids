import { describe, expect, it } from 'vitest';
import {
  estimateContextText, estimateProtocolResultTokens, modelContextEventTokens, storedContextTokens
} from '../src/main/session/context-estimate.js';
import { eventTokens, type SessionEvent, type StoredText } from '../src/shared/session.js';

const base = { seq: 1, time: 1, source: 'app' as const };
const text = (value: string): StoredText => ({ text: value, chars: value.length, truncated: false });

describe('offline context text tokenizer', () => {
  it.each([
    ['', 0], ['Hello world', 2], ['مرحبا بالعالم', 4], ['const x = { a: 1 };', 9], ['😀', 1]
  ])('counts %j using the pinned encoding', (value, expected) => {
    expect(estimateContextText(value)).toBe(expected);
  });

  it('treats special-token-looking prose and continuation markers as literal text', () => {
    expect(estimateContextText('<|endoftext|>')).toBeGreaterThan(1);
    expect(estimateContextText('[[CLF-RESUME:context_token_012345]] New task')).toBeGreaterThan(5);
  });

  it('samples unusually large text without reverting to characters divided by four', () => {
    const value = 'x '.repeat(100_000);
    expect(estimateContextText(value)).toBeGreaterThan(99_000);
    expect(estimateContextText(value)).toBeLessThan(101_000);
  });

  it('uses the retained pre-clipping count, or the measured preview density for legacy text', () => {
    const clipped: StoredText = {
      text: 'Hello world\n…[99 more characters removed to free storage]', chars: 110, truncated: true
    };
    expect(storedContextTokens(clipped)).toBe(20);
    expect(storedContextTokens({ ...clipped, contextTokenEstimate: 31 })).toBe(31);
    expect(storedContextTokens({ ...clipped, text: '' })).toBe(28);
    expect(storedContextTokens({ ...clipped, text: 'Hello world\n…[99 more characters stored in full as 0123456789abcdef.txt]' })).toBe(20);
  });

  it.each([-1, NaN, Infinity, 2.5, Number.MAX_SAFE_INTEGER])('ignores malformed count and length metadata: %s', invalid => {
    expect(storedContextTokens({ ...text('Hello world'), truncated: true, chars: invalid })).toBe(2);
    expect(storedContextTokens({ text: 'Hello world', truncated: true, chars: 110, contextTokenEstimate: invalid })).toBe(20);
    expect(modelContextEventTokens({
      ...base, kind: 'user_message', message: text('Hello world'), wireContextTokens: invalid, wireTokenEstimate: invalid
    })).toBe(2);
  });

  it('uses actual available complete text rather than a conflicting cached count', () => {
    expect(storedContextTokens({ ...text('Hello world'), contextTokenEstimate: 100 })).toBe(2);
  });
});

describe('model-facing context accounting', () => {
  it('does not charge local notes, error banners or agent audit copies as additional messages', () => {
    const note: SessionEvent = { ...base, kind: 'note', message: text('Hello world') };
    const agent: SessionEvent = { ...base, kind: 'agent_message', messageId: 'a', from: 'worker-1', to: 'prime',
      delivery: 'delivered', message: text('Hello world') };
    expect(modelContextEventTokens(note)).toBe(0);
    expect(modelContextEventTokens(agent)).toBe(0);
    expect(modelContextEventTokens({ ...agent, delivery: 'sent' })).toBe(0);
    expect(eventTokens(note)).toBe(3);
    expect(eventTokens(agent)).toBe(3);
  });

  it('counts native input and retained wire text, but not exact synthetic tool-input audit identities', () => {
    const input: SessionEvent = { ...base, kind: 'user_message', inputId: 'one', messageId: 'native-one',
      message: text('Hello world'), wireContextTokens: 12, wireTokenEstimate: 30 };
    expect(modelContextEventTokens(input)).toBe(12);
    expect(modelContextEventTokens({ ...input, messageId: 'input:one' })).toBe(0);
    expect(modelContextEventTokens({ ...input, messageId: 'input:other' })).toBe(12);
    expect(modelContextEventTokens({ ...input, messageId: undefined })).toBe(12);
    expect(modelContextEventTokens({ ...input, wireContextTokens: undefined })).toBe(30);
    expect(modelContextEventTokens({ ...input, wireContextTokens: undefined, wireTokenEstimate: 3 })).toBe(2);
  });

  it('counts outer arguments and results once, excluding activity titles, nested calls and retracted answers', () => {
    const outer: SessionEvent = { ...base, kind: 'tool_call', source: 'mcp', call: {
      callId: 'call', tool: 'exec', requestId: null, conversationId: null, attribution: 'unattributed', attributionMethod: 'unattributed',
      args: text('Hello world'), result: text('Hello world'), durationMs: 1, outcome: 'ok',
      summary: { title: 'Hello world', tone: 'neutral', kind: 'read' }
    } };
    expect(modelContextEventTokens(outer)).toBe(4);
    expect(eventTokens(outer)).toBe(9);
    expect(modelContextEventTokens({ ...outer, call: { ...outer.call, nested: true } })).toBe(0);
    expect(modelContextEventTokens({ ...base, kind: 'assistant_message', message: text('Hello world'), final: true, retracted: true })).toBe(0);
    expect(modelContextEventTokens({ ...outer, call: { ...outer.call, resultContextTokens: 1 } })).toBe(3);
  });

  it('counts repeated real tool results each time rather than deduplicating equal bodies', () => {
    const result: SessionEvent = { ...base, kind: 'tool_call', source: 'mcp', call: {
      callId: 'one', tool: 'write_stdin', requestId: null, conversationId: null, attribution: 'unattributed', attributionMethod: 'unattributed',
      args: text('{}'), result: text('Hello world'), durationMs: 1, outcome: 'ok',
      summary: { title: 'Output', tone: 'neutral', kind: 'read' }
    } };
    const again = { ...result, seq: 2, call: { ...result.call, callId: 'two' } };
    expect(modelContextEventTokens(result) + modelContextEventTokens(again)).toBe(6);
  });
});

describe('external protocol result projection', () => {
  it('does not count image base64 and protocol metadata as text or duplicate an exact JSON fallback', () => {
    const value = { name: 'fixture', count: 2 };
    const encoded = JSON.stringify(value);
    const protocol = { content: [
      { type: 'text', text: encoded }, { type: 'image', data: 'aB9/'.repeat(40_000), mimeType: 'image/png' }
    ], structuredContent: value, _meta: { internal: 'x '.repeat(30000) } };
    expect(estimateProtocolResultTokens(JSON.stringify(protocol))).toBe(estimateContextText(encoded));
  });

  it('counts distinct structured data and keeps repeated textual content', () => {
    const content = [{ type: 'text', text: 'Hello world' }, { type: 'text', text: 'Hello world' }];
    const distinct = { count: 2 };
    expect(estimateProtocolResultTokens(JSON.stringify({ content, structuredContent: distinct })))
      .toBe(estimateContextText('Hello world\nHello world') + estimateContextText(JSON.stringify(distinct)));
    expect(estimateProtocolResultTokens(JSON.stringify({ content, structuredContent: { value: 'Hello world' } })))
      .toBe(estimateContextText('Hello world\nHello world') + estimateContextText('{"value":"Hello world"}') - 2);
  });

  it('retains textual resource metadata and falls back for invalid envelopes', () => {
    const resource = { uri: 'https://example.com/item', text: 'Hello world' };
    expect(estimateProtocolResultTokens(JSON.stringify({ content: [{ type: 'resource', resource }] })))
      .toBe(estimateContextText(JSON.stringify(resource)));
    expect(estimateProtocolResultTokens('Hello world')).toBe(2);
  });
});
