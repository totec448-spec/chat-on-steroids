import type { ReasoningEffort } from './session.js';
export function isPickerRow(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 80 && /^cos-row-[0-9a-f]{8}(?:-[a-zA-Z0-9._-]+)?$/.test(v);
}
export function isProviderSlug(v: unknown): v is string {
  return typeof v === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(v) && !v.startsWith('cos-row-');
}
/** GPT-6 Pro is Astra. Compare exact picker names/slugs, never arbitrary substring matches. */
export function isAstraModel(model: string | null | undefined, effort?: ReasoningEffort): boolean {
  const normalized = (model ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  return /^(?:astra|(?:gpt-?)?6(?:\.0)?-(?:pro|astra))$/.test(normalized) ||
    (/^(?:gpt-?)?6(?:\.0)?$/.test(normalized) && effort === 'pro');
}
export type ChatModelOption = { id: string; label: string; efforts: ReasoningEffort[]; aliases?: string[]; pickerSubmenu?: string; legacyPickerRows?: Array<{ row: string; label: string; providerModel: string; effort: ReasoningEffort }>; pickerLanes?: Array<{ effort: ReasoningEffort; name: string; providerModel?: string; caption?: string; order: number }> };
/**
 * The ChatGPT model Goal and Loop decisions run on unless Settings chose another: the GPT-6 family.
 * With the default High effort that is its thinking lane (`gpt-6-thinking`), the lane a decision
 * wants; the family id lets Settings show it as the one "GPT-6" the picker lists (#1217). An account
 * without it falls back to ChatGPT's current selection (goal.ts).
 */
export const DEFAULT_HELPER_CHAT_MODEL = 'gpt-6';
/** Shipped defaults before this one; a config still holding exactly one adopts the current one (config.ts). */
export const SUPERSEDED_HELPER_CHAT_MODELS: readonly string[] = ['gpt-5.6-sol', 'gpt-6-thinking'];
/** Pro silence policy follows the selected provider identity, including the older generation. */
export function isProModel(model: string | null | undefined, effort?: ReasoningEffort): boolean {
  const normalized = (model ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  return effort === 'pro' || isAstraModel(model, effort) || /^(?:pro|(?:gpt-?)?\d+(?:[.-]\d+)?-pro)$/.test(normalized);
}
/**
 * Whether this chat's own selected model is Pro. Automatic compaction skips such a chat
 * (`automaticCompactionAllowed`), so a text that points at that setting must not be shown for it.
 * The selection counts only while it belongs to the chat's current conversation.
 */
export function chatUsesProModel(summary?: {
  conversationId?: string | null;
  selectedModel?: { conversationId: string; model: string; reasoningEffort?: ReasoningEffort } | null;
} | null): boolean {
  const selected = summary?.selectedModel;
  return !!selected && selected.conversationId === summary?.conversationId && isProModel(selected.model, selected.reasoningEffort);
}
/**
 * Whether this reasoning effort makes long silences normal.
 *
 * A model above `high` routinely goes minutes without touching the page between tool calls, and
 * the silence watchdog's two-minute window reads that as a dead tab. Pro is excluded here only
 * because it already has its own, wider window; `isProModel` covers it.
 *
 * `high` is deliberately **not** in this list. It is the ordinary effort for the current models —
 * the whole bridge suite uses it as the plain non-Pro case — and widening it would make a
 * genuinely dead page wait ten minutes instead of two. The harm this exists for was measured at
 * Extra high (#393): "An Extra-high turn that thinks longer than that between tool calls".
 *
 * Deliberately not "anything above medium as a number" either: the list is the vocabulary in
 * REASONING_EFFORTS, so a level added there has to be classified here on purpose rather than
 * inheriting a threshold nobody revisited.
 */
export function isDeliberateEffort(effort?: ReasoningEffort | null): boolean {
  return effort === 'xhigh' || effort === 'max' || effort === 'ultra';
}
const normalizeChatModelName = (value: string): string =>
  value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}.]/gu, '');
/**
 * Resolve a saved model value to one observed catalog entry.
 *
 * An exact execution id or lane alias wins. Otherwise a unique display-label match
 * resolves — settings saved before lanes had catalog ids, and labels the picker itself
 * shows (family "6" for gpt-6-pro), must round-trip or every saved default silently
 * falls back. An ambiguous label resolves to nothing: guessing a lane is not a
 * rounding decision.
 */
export function resolveChatModel(models: ChatModelOption[], value: string): ChatModelOption | undefined {
  const exact = models.filter(choice => choice.id === value || choice.aliases?.includes(value));
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  // Labels became full names in 2.1.31 ("6" → "GPT-6", "5.6" → "GPT-5.6"); a value saved under the
  // older label still means the same family, so a leading "GPT" never decides the match.
  const bare = (text: string): string => normalizeChatModelName(text).replace(/^gpt(?=\d)/, '');
  const name = bare(value);
  const matches = name ? models.filter(choice => bare(choice.label) === name) : [];
  return matches.length === 1 ? matches[0] : undefined;
}
/** Keep the selected generation intact; Pro is already a complete model label. */
export function chatModelDisplayLabel(label: string, effort: ReasoningEffort, effortLabel: string): string {
  if (effort === 'pro') return /\bpro$/i.test(label) ? label : `${label.replace(/\s+Sol$/i, '')} Pro`;
  return `${label} · ${effortLabel}`;
}
export type ChatModelCatalog = {
  state: 'unknown' | 'pending' | 'ready' | 'unavailable';
  requestedAt: number | null;
  observedAt: number | null;
  models: ChatModelOption[];
  /** Request progress is not an account observation and never grants Send permission. */
  waiting?: string;
  error?: string;
};
