import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';

// A dialog title is the only thing that says which dialog this is. With `text-overflow: ellipsis` on one
// line, a long title (German "Ordner auf einem Server hinzufügen", a long plugin name) ended in "…" at
// narrow widths with nothing to read it in full. The title now wraps instead, so nothing is hidden.
it('lets a dialog title wrap instead of cutting it with an ellipsis', () => {
  const css = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');
  const rule = /^\.plugin-dialog-head h2 \{([^}]*)\}/m.exec(css)?.[1] ?? '';
  expect(rule).not.toBe('');
  expect(rule).not.toMatch(/text-overflow:\s*ellipsis/);
  expect(rule).not.toMatch(/white-space:\s*nowrap/);
  expect(rule).toMatch(/overflow-wrap:\s*anywhere/);
});

// The listed edge case: a one-word title is unchanged. jsdom does no layout, so a pixel check that "Settings" fits beside
// Close on one line is not possible here. What it can do is cascade the real rules onto real dialog markup and read the
// computed values: nothing may force a short title to break or to be cut, so the browser keeps it on one line whenever
// it fits, which is `overflow-wrap: anywhere` breaking a word only when that word is wider than the space it has.
it('leaves a one-word dialog title as one unbroken, uncut line beside Close', () => {
  const css = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');
  const rules = ['.plugin-dialog-head', '.plugin-dialog-head h2'].map(selector => {
    const rule = new RegExp(`^${selector.replaceAll('.', '\\.')} \\{[^}]*\\}`, 'm').exec(css)?.[0];
    expect(rule, selector).toBeDefined();
    return rule!;
  });
  const { window } = new JSDOM(`<!doctype html><style>${rules.join('\n')}</style>
    <div class="plugin-dialog-head"><h2 id="title">Settings</h2><button class="btn" type="button">Close</button></div>`);
  const head = window.getComputedStyle(window.document.querySelector('.plugin-dialog-head')!);
  const title = window.getComputedStyle(window.document.getElementById('title')!);
  // The title shares one row with Close, and may shrink (min-width 0) rather than push Close out.
  expect(head.display).toBe('flex');
  expect(title.minWidth).toBe('0px');
  // Nothing cuts it, clamps it or breaks it where it fits.
  expect(title.textOverflow).not.toBe('ellipsis');
  expect(title.whiteSpace).not.toMatch(/nowrap|pre/);
  expect(title.overflowWrap).toBe('anywhere');
  for (const property of ['wordBreak', 'hyphens', 'width', 'maxWidth', 'lineClamp', 'webkitLineClamp']) {
    expect(['', 'normal', 'manual', 'none', 'auto']).toContain((title as unknown as Record<string, string>)[property] ?? '');
  }
});
