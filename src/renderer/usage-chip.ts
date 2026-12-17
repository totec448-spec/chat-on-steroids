import { currentLanguage, ui, t } from './i18n.js';
import { ago } from './dom.js';
import { usageChipState, type UsageChipState, type UsageChipWindow } from '../shared/usage-chip.js';
import type { ModelUsage } from '../shared/usage.js';

/** Re-reads the held reading and repaints; the age of a reading advances without any new reading. */
const REPAINT_MS = 30_000;

const windowName = (window: UsageChipWindow): string => window.windowSeconds === 604800 ? t("Weekly")
  : window.windowSeconds ? t("{0} h", [Math.round(window.windowSeconds / 3600)]) : t("Limit");

/** Today shows the time; the next days the weekday and time; later the date and time. */
function resetText(at: number, now: number): string {
  const language = currentLanguage();
  const time = { hour: '2-digit', minute: '2-digit' } as const;
  const day = (value: number) => new Date(value).toDateString();
  if (day(at) === day(now)) return new Intl.DateTimeFormat(language, time).format(at);
  if (at - now < 6 * 86_400_000) return new Intl.DateTimeFormat(language, { weekday: 'short', ...time }).format(at);
  return new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric', ...time }).format(at);
}

function windowText(window: UsageChipWindow, now: number, withReset: boolean): string {
  return withReset && window.resetAt !== null
    ? t("{0}: {1}% left, resets {2}", [windowName(window), window.remainingPercent, resetText(window.resetAt, now)])
    : t("{0}: {1}% left", [windowName(window), window.remainingPercent]);
}

/** What the chip says for a state, in the app's language; null means it is not shown. */
export function usageChipText(state: UsageChipState, now: number): { text: string; label: string; stale: boolean } | null {
  if (state.kind === 'hidden') return null;
  if (state.kind === 'stale') {
    const seen = t("Last seen {0}", [ago(state.observedAt)]);
    return { text: seen, label: `${t("ChatGPT usage limits")}. ${seen}`, stale: true };
  }
  return {
    // The toolbar has room for the percentages only; the reset times are in the name and the title.
    text: state.windows.map(window => windowText(window, now, false)).join(' · '),
    label: `${t("ChatGPT usage limits")}. ${state.windows.map(window => windowText(window, now, true)).join('. ')}`,
    stale: false
  };
}

/**
 * The opt-in composer chip (off by default). It shows only what ChatGPT's page already reported
 * and the app already holds: it never asks ChatGPT for anything. Reads the held rows over a local
 * call when switched on, after a minute-scale tick, and when the window is shown again.
 */
export function initUsageChip(open: () => void): { setEnabled(on: boolean): void; refresh(): Promise<void> } {
  const chip = document.getElementById('usageChip') as HTMLButtonElement | null;
  const label = document.getElementById('usageChipText');
  let rows: ModelUsage[] = [];
  let enabled = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let generation = 0;
  const paint = (): void => {
    if (!chip || !label) return;
    const now = Date.now();
    const text = enabled ? usageChipText(usageChipState(rows, now), now) : null;
    chip.hidden = !text;
    chip.toggleAttribute('data-stale', !!text?.stale);
    if (!text) return;
    // The readers run again on a language change: they rebuild the words from the held reading rather than
    // return the ones captured now, so the text and the accessible name follow the language, not only the title.
    const words = () => (enabled ? usageChipText(usageChipState(rows, Date.now()), Date.now()) : null) ?? text;
    ui(label, 'textContent', () => words().text);
    ui(chip, 'aria-label', () => words().label);
    ui(chip, 'title', () => `${words().label}. ${t("Open Usage settings")}`);
  };
  const refresh = async (): Promise<void> => {
    if (!enabled) return;
    const mine = ++generation;
    try {
      const reply = await window.api.getUsageLimits();
      if (mine !== generation || !enabled) return;
      if (reply.ok) rows = reply.data;
    } catch { /* The last reading stays; the chip ages instead of vanishing. */ }
    paint();
  };
  chip?.addEventListener('click', open);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void refresh(); });
  return {
    refresh,
    setEnabled(on: boolean): void {
      if (on === enabled) return;
      enabled = on;
      clearInterval(timer); timer = undefined;
      if (on) { timer = setInterval(() => void refresh(), REPAINT_MS); void refresh(); } else { generation++; paint(); }
    }
  };
}
