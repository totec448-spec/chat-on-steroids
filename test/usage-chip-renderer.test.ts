import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ModelUsage } from '../src/shared/usage.js';

const NOW = new Date(2026, 11, 16, 12, 0, 0).getTime();
const row = (extra: Partial<ModelUsage> = {}): ModelUsage => ({ model: 'Codex', scope: 'codex', remaining: null, remainingPercent: 75, resetAt: NOW + 2 * 3_600_000, windowSeconds: 18000, observedAt: NOW - 60_000, ...extra });
const weekly = (extra: Partial<ModelUsage> = {}) => row({ windowSeconds: 604800, remainingPercent: 40, resetAt: NOW + 2 * 86_400_000, ...extra });
let dom: JSDOM;

async function setup(rows: ModelUsage[] | (() => ModelUsage[]) = [], open = vi.fn()) {
  dom = new JSDOM(readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8'), { url: 'https://local.test/' });
  vi.stubGlobal('window', dom.window); vi.stubGlobal('document', dom.window.document); vi.stubGlobal('localStorage', dom.window.localStorage);
  const getUsageLimits = vi.fn(async () => ({ ok: true, data: typeof rows === 'function' ? rows() : rows }));
  Object.assign(dom.window, { api: { getUsageLimits } });
  const { initLanguage } = await import('../src/renderer/i18n.js'); initLanguage();
  const { initUsageChip } = await import('../src/renderer/usage-chip.js');
  const chip = initUsageChip(open);
  const el = dom.window.document.getElementById('usageChip') as HTMLButtonElement;
  return { chip, el, getUsageLimits, open, brief: () => dom.window.document.getElementById('usageChipText')!.textContent };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] }); vi.setSystemTime(NOW); });
afterEach(() => { dom?.window.close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); });

it('ships the chip beside the context meter, hidden, and its switch in Settings > Usage', async () => {
  const { el } = await setup();
  expect(el.hidden).toBe(true);
  expect(el.closest('#contextMeter')).not.toBeNull();
  const box = dom.window.document.getElementById('composerUsageChip') as HTMLInputElement;
  expect(box.type).toBe('checkbox');
  expect(box.checked).toBe(false);
  expect(box.closest('[data-panel="usage"]')).not.toBeNull();
});

it('stays hidden, and asks for nothing, while the setting is off', async () => {
  const { chip, el, getUsageLimits } = await setup([row()]);
  await chip.refresh();
  chip.setEnabled(false);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(getUsageLimits).not.toHaveBeenCalled();
  expect(el.hidden).toBe(true);
});

it('is hidden when nothing has been reported', async () => {
  const { chip, el, getUsageLimits } = await setup([]);
  chip.setEnabled(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(getUsageLimits).toHaveBeenCalledTimes(1);
  expect(el.hidden).toBe(true);
});

it('shows a fresh window with its percent and when it resets, and says so to a screen reader', async () => {
  const { chip, el, brief } = await setup([row()]);
  chip.setEnabled(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(el.hidden).toBe(false);
  expect(el.hasAttribute('data-stale')).toBe(false);
  expect(brief()).toBe('5 h: 75% left');
  // The reset time is in the accessible name and the title; the toolbar shows the percent only.
  expect(el.getAttribute('aria-label')).toMatch(/^ChatGPT usage limits\. 5 h: 75% left, resets .*2:00/);
  expect(el.title).toMatch(/resets .*2:00.*Open Usage settings/);
  expect(el.tagName).toBe('BUTTON');
});

it('shows two windows shortest first, and one when only one was reported', async () => {
  const both = await setup([weekly(), row()]);
  both.chip.setEnabled(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(both.brief()).toBe('5 h: 75% left · Weekly: 40% left');
  dom.window.close(); vi.resetModules();
  const one = await setup([weekly()]);
  one.chip.setEnabled(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(one.brief()).toBe('Weekly: 40% left');
});

it('shows only when it was last seen, with no percent, once the reading is older than ten minutes', async () => {
  const { chip, el, brief } = await setup([row({ observedAt: NOW - 14 * 60_000 })]);
  chip.setEnabled(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(el.hidden).toBe(false);
  expect(el.hasAttribute('data-stale')).toBe(true);
  expect(brief()).toBe('Last seen 14m ago');
  expect(el.getAttribute('aria-label')).not.toContain('%');
});

it('treats a window whose reset has passed as old, not as 100% or as its old percent', async () => {
  const { chip, el, brief } = await setup([row({ resetAt: NOW - 1000 })]);
  chip.setEnabled(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(el.hasAttribute('data-stale')).toBe(true);
  expect(brief()).toMatch(/^Last seen /);
  expect(brief()).not.toContain('%');
});

it('ages without a new reading: fresh turns into last seen as time passes', async () => {
  const { chip, el, brief, getUsageLimits } = await setup([row({ observedAt: NOW - 5 * 60_000 })]);
  chip.setEnabled(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(brief()).toBe('5 h: 75% left');
  await vi.advanceTimersByTimeAsync(6 * 60_000);
  expect(getUsageLimits.mock.calls.length).toBeGreaterThan(5);
  expect(brief()).toBe('Last seen 11m ago');
  expect(el.hasAttribute('data-stale')).toBe(true);
});

it('picks up a new reading on the next tick and keeps the last one when the read fails', async () => {
  let rows = [row({ remainingPercent: 75 })];
  const { chip, brief, getUsageLimits } = await setup(() => rows);
  chip.setEnabled(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(brief()).toBe('5 h: 75% left');
  rows = [row({ remainingPercent: 50, observedAt: Date.now() })];
  await vi.advanceTimersByTimeAsync(30_000);
  expect(brief()).toBe('5 h: 50% left');
  getUsageLimits.mockRejectedValueOnce(new Error('gone'));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(brief()).toBe('5 h: 50% left');
});

it('hides again and stops polling when the setting is switched off', async () => {
  const { chip, el, getUsageLimits } = await setup([row()]);
  chip.setEnabled(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(el.hidden).toBe(false);
  chip.setEnabled(false);
  const calls = getUsageLimits.mock.calls.length;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(el.hidden).toBe(true);
  expect(getUsageLimits).toHaveBeenCalledTimes(calls);
});

it('opens Settings > Usage when pressed', async () => {
  const open = vi.fn();
  const { chip, el } = await setup([row()], open);
  chip.setEnabled(true);
  await vi.advanceTimersByTimeAsync(0);
  el.click();
  expect(open).toHaveBeenCalledTimes(1);
});

it('follows a language change in the chip text, its accessible name and its title, not only in the title', async () => {
  const { chip, el, brief } = await setup([row()]);
  chip.setEnabled(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(brief()).toBe('5 h: 75% left');
  const { setLanguage } = await import('../src/renderer/i18n.js');
  setLanguage('de');
  expect(brief()).toBe('5 Std.: 75% übrig');
  expect(el.getAttribute('aria-label')).toMatch(/^ChatGPT-Nutzungslimits\. 5 Std\.: 75% übrig, Zurücksetzung /);
  expect(el.title).toMatch(/^ChatGPT-Nutzungslimits\. .*Nutzungseinstellungen öffnen$/);
  setLanguage('en');
  expect(brief()).toBe('5 h: 75% left');
  expect(el.getAttribute('aria-label')).toMatch(/^ChatGPT usage limits\. 5 h: 75% left, resets /);
});

it('follows a language change while the chip only says when it was last seen', async () => {
  const { chip, el, brief } = await setup([row({ observedAt: NOW - 14 * 60_000 })]);
  chip.setEnabled(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(brief()).toBe('Last seen 14m ago');
  const { setLanguage } = await import('../src/renderer/i18n.js');
  setLanguage('de');
  expect(brief()).not.toMatch(/Last seen/);
  expect(el.getAttribute('aria-label')).toMatch(/^ChatGPT-Nutzungslimits\. /);
});
