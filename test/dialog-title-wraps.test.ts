import { readFileSync } from 'node:fs';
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
