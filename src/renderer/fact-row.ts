import { el } from './dom.js';
import { t, ui } from './i18n.js';

/**
 * One row of the Workspace "facts" card: a label and a value. Both columns are cut to fit
 * (styles.css `.fact`), so each keeps its full text as a tooltip: a long German or Russian label
 * such as "Verbindung zu OpenAI" is otherwise lost in a narrow window.
 */
export function factRow(label: string, value: () => string, bad = false): HTMLElement {
  const row = el('div', 'fact');
  const code = el('code', bad ? 'is-bad' : '', value);
  ui(code, 'title', value);
  const name = el('span', '', () => t(label));
  ui(name, 'title', () => t(label));
  row.append(name, code);
  return row;
}
