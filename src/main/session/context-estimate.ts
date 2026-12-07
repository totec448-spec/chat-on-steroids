import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { constants as bufferConstants } from 'node:buffer';
import { MAX_TOOL_RESULT_TOKENS, type SessionEvent, type StoredText } from '../../shared/session.js';

/** A local, offline text estimate. The provider's retained context, hidden prompts,
 * tool transport truncation, image tokens and reasoning are not observable here. */
export const CONTEXT_ESTIMATE_VERSION = 2;
const EXACT_CHARS = 128 * 1024;
const SAMPLE_CHARS = 8 * 1024;
const options = { disallowedSpecial: new Set<string>() };
const cache = new WeakMap<StoredText, number>();

function count(text: string): number {
  if (!text) return 0;
  // An unexpected tokenizer failure must never interrupt recording or journal recovery.
  try { return countTokens(text, options); }
  catch { return Math.ceil(text.length / 4); }
}

/** Bound CPU use for unusually large generated inputs. Normal text is tokenized
 * in full; oversized text uses evenly spaced samples instead of characters / 4. */
export function estimateContextText(text: string): number {
  if (text.length <= EXACT_CHARS) return count(text);
  let tokens = 0;
  for (let i = 0; i < 5; i++) {
    const start = Math.floor((text.length - SAMPLE_CHARS) * i / 4);
    tokens += count(text.slice(start, start + SAMPLE_CHARS));
  }
  return Math.ceil(tokens * text.length / (5 * SAMPLE_CHARS));
}

/** New truncated records carry the pre-clipping estimate. Legacy ones can only
 * estimate the omitted portion using their available text's measured density. */
export function storedContextTokens(value: StoredText): number {
  const existing = cache.get(value);
  if (existing !== undefined) return existing;
  let text = value.text;
  if (value.truncated) text = text.replace(/\n…\[\d+ more characters [^\n]*\]$/, '');
  // UTF-8 uses at most three bytes per UTF-16 code unit. A text-token count
  // cannot exceed that byte budget; ignore corrupt pre-clipping metadata.
  if (value.truncated && validLength(value.chars) && value.chars >= text.length &&
      validCount(value.contextTokenEstimate) && value.contextTokenEstimate <= value.chars * 3)
    return value.contextTokenEstimate;
  const observed = estimateContextText(text);
  const tokens = value.truncated && validLength(value.chars) && value.chars > text.length
    ? text.length ? Math.ceil(observed * value.chars / text.length) : Math.ceil(value.chars / 4)
    : observed;
  const safe = Number.isSafeInteger(tokens) ? tokens : observed;
  cache.set(value, safe);
  return safe;
}

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 &&
    value <= bufferConstants.MAX_STRING_LENGTH * 3;
}

function validLength(value: unknown): value is number {
  return validCount(value) && value <= bufferConstants.MAX_STRING_LENGTH;
}

/** External MCP recordings retain the whole protocol envelope for audit. Count
 * the model-facing textual view separately: binary media and host-only metadata
 * are not equivalent to their serialized JSON/base64 size. Structured content
 * can be a fallback for the same text, or carry additional distinct data. */
export function estimateProtocolResultTokens(protocolText: string): number {
  try {
    const result = JSON.parse(protocolText) as { content?: unknown; structuredContent?: unknown };
    if (!result || typeof result !== 'object' || !Array.isArray(result.content)) return estimateContextText(protocolText);
    const parts: string[] = [];
    const plain: string[] = [];
    for (const block of result.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        plain.push(block.text);
        parts.push(block.text);
      } else if (block.type === 'resource_link' || block.type === 'resource') {
        const resource = block.type === 'resource' ? block.resource : block;
        if (!resource || typeof resource !== 'object') continue;
        const fields = ['uri', 'name', 'title', 'description', 'mimeType', 'text'];
        parts.push(JSON.stringify(Object.fromEntries(fields.filter(key => typeof resource[key] === 'string')
          .map(key => [key, resource[key]]))));
      }
    }
    const textual = estimateContextText(parts.join('\n'));
    if (result.structuredContent === undefined || result.structuredContent === null) return textual;
    const structured = JSON.stringify(result.structuredContent);
    // Do not guess from substring or similarity. Only exact fallback representations
    // (including a single-field wrapper) qualify; repeated real text blocks still count.
    const matches = (text: string, value: unknown): boolean => {
      if (text === value || text === JSON.stringify(value)) return true;
      try { return JSON.stringify(JSON.parse(text)) === JSON.stringify(value); }
      catch { return false; }
    };
    const values = typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent)
      ? Object.values(result.structuredContent) : [];
    const duplicate = plain.find(text => matches(text, result.structuredContent) ||
      (values.length === 1 && matches(text, values[0])));
    const extra = estimateContextText(structured);
    return textual + (duplicate === undefined ? extra : Math.max(0, extra - estimateContextText(duplicate)));
  } catch {
    return estimateContextText(protocolText);
  }
}

/** Count each model-facing exchange once, not the app's duplicate audit rows.
 * The existing tool envelope bounds are policy, not a measured provider limit. */
export function modelContextEventTokens(event: SessionEvent): number {
  switch (event.kind) {
    case 'user_message': {
      // The outbox's tool-delivery row is an audit copy of the MCP result, not
      // another native user message. Native browser deliveries remain counted.
      if (event.inputId && event.messageId === `input:${event.inputId}`) return 0;
      const text = storedContextTokens(event.message);
      if (validCount(event.wireContextTokens))
        return Math.max(text, event.wireContextTokens);
      // Legacy wire estimates describe extra injected text only when they exceed
      // the original character-based estimate of the visible message.
      const oldVisible = Math.ceil((event.message.truncated && validLength(event.message.chars) ? event.message.chars : event.message.text.length) / 4);
      return Math.max(text, validCount(event.wireTokenEstimate) && event.wireTokenEstimate > oldVisible ? event.wireTokenEstimate : 0);
    }
    case 'assistant_message':
      return event.retracted === true ? 0 : storedContextTokens(event.message);
    case 'tool_call':
      return event.call.nested === true ? 0 :
        Math.min(MAX_TOOL_RESULT_TOKENS, storedContextTokens(event.call.args)) +
        Math.min(MAX_TOOL_RESULT_TOKENS, validCount(event.call.resultContextTokens)
          ? event.call.resultContextTokens : storedContextTokens(event.call.result));
    // Agent send/delivery entries mirror the actual call arguments/results.
    // Local notes, banners, activity titles and progress are not model messages.
    default:
      return 0;
  }
}
