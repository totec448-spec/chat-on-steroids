import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';

// A button that shows only an icon has no name a screen reader can say unless the page gives it one.
// These buttons start empty in the shell and get their words from the code that shows them, every
// time they are painted; each is listed with the function that names it, so a new nameless button
// cannot hide among them.
const NAMED_WHEN_SHOWN: Record<string, string> = {
  scheduleLinePause: 'paintScheduleLine (chat.ts) sets title and aria-label',
  scheduleLineEdit: 'paintScheduleLine (chat.ts) sets title and aria-label',
  commitStepAction: 'commit-dialog.ts writes the step label as its text before showing it',
  chatBranchOrigin: 'chat.ts writes "Branched from ..." as its text before showing it',
  usageChip: 'usage-chip.ts paint() sets aria-label and title before showing it'
};

/** Room for a slow release runner; a condition that already holds returns at once. */
const SLOW_RUNNER_MS = 10_000;

const page = new JSDOM(readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8'));
const doc = page.window.document;
const nameOf = (button: Element): string => {
  const copy = button.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
  return (button.getAttribute('aria-label') ?? '').trim() || (copy.textContent ?? '').trim() || (button.getAttribute('title') ?? '').trim();
};

it('gives every icon-only button in the shell a name, or lists who names it when it is shown', () => {
  const nameless = [...doc.querySelectorAll('button')]
    .filter(button => !nameOf(button) && !(button.id in NAMED_WHEN_SHOWN) && !button.classList.contains('background-exec-stop'))
    .map(button => button.id || button.outerHTML.slice(0, 80));
  expect(nameless).toEqual([]);
});

it('names the Checks panel close button like the other close buttons', () => {
  const close = doc.getElementById('closeChecks')!;
  expect(close.getAttribute('aria-label')).toBe('Close');
  expect(close.getAttribute('title')).toBe('Close');
});

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it('keeps the Checks close button named, in the new words, after a language change and back', async () => {
  // Its own page: the shared one above stays in English for the other tests.
  const own = new JSDOM(readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8'), { url: 'https://local.test/' });
  vi.stubGlobal('window', own.window); vi.stubGlobal('document', own.window.document); vi.stubGlobal('localStorage', own.window.localStorage);
  const { initLanguage, setLanguage } = await import('../src/renderer/i18n.js');
  initLanguage();
  const close = own.window.document.getElementById('closeChecks')!;
  const words = () => [close.getAttribute('aria-label'), close.getAttribute('title')];
  expect(words()).toEqual(['Close', 'Close']);

  setLanguage('de');
  expect(words()).toEqual(['Schließen', 'Schließen']);
  setLanguage('en');
  expect(words()).toEqual(['Close', 'Close']);
  own.window.close();
});

it('names the usage chip, which starts empty and hidden, before it is shown', async () => {
  const own = new JSDOM(readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8'), { url: 'https://local.test/' });
  vi.stubGlobal('window', own.window); vi.stubGlobal('document', own.window.document); vi.stubGlobal('localStorage', own.window.localStorage);
  const reading = { model: 'Codex', scope: 'codex', remaining: null, remainingPercent: 75, resetAt: Date.now() + 3_600_000, windowSeconds: 18000, observedAt: Date.now() };
  Object.assign(own.window, { api: { getUsageLimits: async () => ({ ok: true, data: [reading] }) } });
  const { initUsageChip } = await import('../src/renderer/usage-chip.js');
  const chip = own.window.document.getElementById('usageChip') as HTMLButtonElement;
  expect(chip.hidden).toBe(true);
  const controller = initUsageChip(() => undefined);
  controller.setEnabled(true);
  // The chip shows after one local read; the wait is on that condition, with room for a slow runner.
  await vi.waitFor(() => expect(chip.hidden).toBe(false), { timeout: SLOW_RUNNER_MS });
  expect(chip.getAttribute('aria-label')).toMatch(/^ChatGPT usage limits\. 5 h: 75% left/);
  expect(chip.getAttribute('title')).toContain('Open Usage settings');
  controller.setEnabled(false);
  own.window.close();
});
