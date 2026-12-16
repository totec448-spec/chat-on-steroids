import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setLanguage } from '../src/renderer/i18n.js';
import { factRow } from '../src/renderer/fact-row.js';

let dom: JSDOM;
beforeEach(() => {
  dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost' });
  vi.stubGlobal('window', dom.window); vi.stubGlobal('document', dom.window.document);
});
afterEach(() => { setLanguage('en'); dom.window.close(); vi.unstubAllGlobals(); });

// `.fact` cuts both columns with an ellipsis. The value always had its full text as a tooltip; the label
// did not, so "Verbindung zu OpenAI" ended as "Verbindung zu …" with nothing to read it in full.
it('keeps the full label and value of a fact row as tooltips', () => {
  const row = factRow('Route to OpenAI', () => 'a-very-long-route.example.invalid');
  const [label, value] = [row.querySelector('span')!, row.querySelector('code')!];
  expect(label.textContent).toBe('Route to OpenAI');
  expect(label.title).toBe('Route to OpenAI');
  expect(value.title).toBe('a-very-long-route.example.invalid');
});

it('translates the label tooltip with the label', () => {
  setLanguage('de');
  const row = factRow('Route to OpenAI', () => 'x');
  const label = row.querySelector('span')!;
  expect(label.textContent).toBe('Verbindung zu OpenAI');
  expect(label.title).toBe('Verbindung zu OpenAI');
});
