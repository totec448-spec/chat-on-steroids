// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { disclosureChevron, icon } from '../src/renderer/dom.js';

/**
 * The head of a permission row as `groupShell` (main.ts) builds it: chevron first, then the
 * category icon, then the text. The nodes come from the same helpers, so a change to either
 * one's tag or class shows up here.
 */
function head(locked: boolean): { root: HTMLElement; main: HTMLElement; chevron: Element; category: Element; title: HTMLElement; count: HTMLElement; sw: HTMLElement } {
  const root = document.createElement('div');
  root.className = locked ? 'perm is-locked' : 'perm';
  const main = document.createElement('button');
  main.className = 'perm-main';
  const title = document.createElement('b');
  const count = document.createElement('em');
  count.className = 'group-count';
  const text = document.createElement('span');
  text.append(title, count);
  const chevron = disclosureChevron('ico chev');
  const category = icon('i-agents');
  main.append(chevron, category, text);
  const sw = document.createElement('span');
  sw.className = 'sw';
  const bar = document.createElement('div');
  bar.className = 'perm-head';
  bar.append(main, sw);
  root.append(bar);
  document.body.replaceChildren(root);
  return { root, main, chevron, category, title, count, sw };
}

function useLockedRules(): void {
  const css = readFileSync(path.join(process.cwd(), 'src', 'renderer', 'styles.css'), 'utf8');
  // Only the rules that mention a locked group: the full sheet holds syntax the DOM parser skips.
  const rules = css.match(/\n[^\n{}]*\.perm\.is-locked[^{}]*\{[^}]*\}/g) ?? [];
  expect(rules.length).toBeGreaterThan(0);
  document.head.replaceChildren(Object.assign(document.createElement('style'), { textContent: rules.join('\n') }));
}

const opacity = (node: Element): string => getComputedStyle(node).opacity;
/** An unset computed value is 1. */
const opacityNumber = (node: Element): number => opacity(node) === '' ? 1 : Number(opacity(node));
/**
 * What the eye gets: opacity multiplies down the tree, so a dimmed ancestor dims the status line
 * while the line's own computed opacity still reads 1.
 */
const shownOpacity = (node: Element, stop: Element): number => {
  let shown = 1;
  for (let at: Element | null = node; at; at = at === stop ? null : at.parentElement) shown *= opacityNumber(at);
  return shown;
};

it('dims the category icon, the title, the chevron and the switch of a locked group, and leaves its count line alone', () => {
  useLockedRules();
  const { root, chevron, category, title, count, sw } = head(true);
  expect(opacity(category)).toBe('0.55');
  expect(opacity(title)).toBe('0.55');
  expect(opacity(chevron)).toBe('0.55');
  expect(opacity(sw)).toBe('0.55');
  // The status line and every ancestor up to the group stay fully opaque, so nothing dims it from above.
  expect(opacityNumber(count)).toBe(1);
  for (let at: Element | null = count.parentElement; at; at = at === root ? null : at.parentElement) expect(opacityNumber(at), at.className).toBe(1);
  expect(shownOpacity(count, root)).toBe(1);
});

it('dims nothing in a group that is not locked', () => {
  useLockedRules();
  const { chevron, category, title, sw } = head(false);
  for (const node of [chevron, category, title, sw]) expect(opacity(node)).not.toBe('0.55');
});
