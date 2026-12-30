import { expect, it, vi } from 'vitest';
import { mountChat, settle, waitFor } from './renderer-state.harness.js';

// The terminal and the desktop pet need browser APIs jsdom lacks and have nothing to do with the chip.
vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), newTab: vi.fn(() => null),
  tabs: vi.fn(() => []), selectTab: vi.fn(), closeTab: vi.fn()
}) }));
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false }) }));

const ok = (data: unknown) => ({ ok: true as const, data });
const withChip = (state: any, on: boolean) => ({ ...state, config: { ...state.config, ui: { ...state.config.ui, composerUsageChip: on } } });
const change = (w: any, box: HTMLInputElement, checked: boolean) => {
  box.checked = checked;
  box.dispatchEvent(new w.Event('change', { bubbles: true }));
};

it('puts the focus on the Usage tab after the chip opens Usage, so the keyboard does not land on a hidden panel', async () => {
  const reading = { model: 'Codex', scope: 'codex', remaining: null, remainingPercent: 75, resetAt: Date.now() + 3_600_000, windowSeconds: 18000, observedAt: Date.now() };
  const mounted = await mountChat({}, [], { getUsageLimits: async () => ok([reading]) });
  const doc = mounted.window.document;
  mounted.push(withChip(mounted.state, true));
  const chip = doc.getElementById('usageChip') as HTMLButtonElement;
  await waitFor(() => expect(chip.hidden).toBe(false));

  chip.focus();
  expect(doc.activeElement).toBe(chip);
  chip.click();
  await settle();
  expect(doc.querySelector('.panel[data-panel="usage"]')!.classList.contains('is-active')).toBe(true);
  expect(doc.activeElement).toBe(doc.querySelector('nav button[data-tab="usage"]'));
});

it('puts the switch back after a refused save, even when the keyboard still has it', async () => {
  const mounted = await mountChat({}, [], { getUsageLimits: async () => ok([]), saveSettings: async () => ({ ok: false as const, error: 'The settings file is locked.' }) });
  const doc = mounted.window.document;
  const box = doc.getElementById('composerUsageChip') as HTMLInputElement;
  expect(box.checked).toBe(false);
  box.focus();
  change(mounted.window, box, true);
  await settle(); await settle();
  // The stored value is off, the chip is off: a switch left on would be sent again by the next unrelated save.
  expect(mounted.state.config.ui.composerUsageChip).not.toBe(true);
  expect(box.checked).toBe(false);
});

it('keeps the newest choice on screen while a slower save for an older one is still answering', async () => {
  const replies: Array<(value: unknown) => void> = [];
  const mounted = await mountChat({}, [], { getUsageLimits: async () => ok([]), saveSettings: () => new Promise(resolve => replies.push(resolve)) });
  const doc = mounted.window.document;
  const box = doc.getElementById('composerUsageChip') as HTMLInputElement;
  box.focus();
  change(mounted.window, box, true);
  await waitFor(() => expect(replies).toHaveLength(1));
  change(mounted.window, box, false);
  // The first save answers: it stored "on", but "off" was chosen after it and is queued.
  replies[0]!(ok(withChip(mounted.state, true)));
  await settle(); await settle();
  expect(box.checked).toBe(false);
  await waitFor(() => expect(replies).toHaveLength(2));
  replies[1]!(ok(withChip(mounted.state, false)));
  await settle(); await settle();
  expect(box.checked).toBe(false);
});
