import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const main = readFileSync(new URL('../src/renderer/main.ts', import.meta.url), 'utf8');
const chat = readFileSync(new URL('../src/renderer/chat.ts', import.meta.url), 'utf8');

// axe "label-title-only": a title is a tooltip that some assistive technology skips, so each switch with no
// visible label of its own also carries an aria-label with the same words.
describe('names of the permission switches and the chat title', () => {
  it('gives each permission group switch an aria-label as well as its tooltip', () => {
    expect(main).toMatch(/ui\(box, 'title', \(\) => t\("Turn everything in[^\n]*\n\s*ui\(box, 'aria-label', \(\) => t\("Turn everything in/);
  });

  it('gives the sub-agents switch an aria-label as well as its tooltip', () => {
    expect(main).toMatch(/ui\(enabled, 'title', \(\) => t\("Expose or hide the sub-agent tools in ChatGPT"\)\);\n\s*ui\(enabled, 'aria-label', \(\) => t\("Expose or hide the sub-agent tools in ChatGPT"\)\);/);
  });

  it('shows the whole chat title as a tooltip while the header cuts it with an ellipsis', () => {
    expect(chat).toMatch(/const chatTitle = \(\) => summary \? shownSessionTitle\(summary\) : t\("New chat"\);\n\s*ui\(\$\('chatTitle'\), 'textContent', chatTitle\);\n\s*ui\(\$\('chatTitle'\), 'title', chatTitle\);/);
  });
});
