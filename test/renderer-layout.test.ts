/**
 * The desktop window's layout contract.
 *
 * The window has a preferred size and a fixed set of controls, so a control going missing
 * at that size or after a supported resize is a layout failure rather than a styling opinion. On the installed build
 * the session card's header held the title, a three-way view switcher and three buttons in
 * one flex row, and at the window's own default width "Compact & resume" — the primary
 * action of the whole app — was pushed entirely off the right edge. Not clipped: absent.
 *
 * jsdom does no layout, so this cannot measure pixels. What it can do is hold the
 * structural rules that made the overflow possible in the first place: the actions cluster
 * must not be allowed to shrink, the title must be the thing that yields, navigation must
 * not compete with actions for the same row, and nothing anywhere may scroll sideways.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { beforeAll, describe, expect, it } from 'vitest';
import { collectSettings, searchSettings } from '../src/renderer/settings-search.js';
import { sessionWorkingAt } from '../src/shared/session-activity.js';
import { CHAT_ACTIVE_MS, type SessionSummary } from '../src/shared/session.js';
import { contrastRatio, paletteTokens } from '../src/shared/appearance.js';

let document: Document;
let css = '';
let chatSource = '';
let menuSource = '';
let browserPreferencesSource = '';

beforeAll(async () => {
  browserPreferencesSource = await fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'browser-preferences.ts'), 'utf8');
  const [html, styles, chat] = await Promise.all([
    fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'index.html'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'styles.css'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'chat.ts'), 'utf8')
  ]);
  document = new JSDOM(html).window.document;
  css = styles + '\n' + await fs.readFile(path.join(process.cwd(), 'src/renderer/settings.css'), 'utf8');
  chatSource = chat;
  menuSource = await fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'row-menu.ts'), 'utf8');
});

it('keeps recorded DIL surfaces on CoS tokens across themes and high-contrast palettes', () => {
  const rule = (selector: string): string => {
    const start = css.indexOf(selector + ' {');
    expect(start, selector).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf('}', start));
  };
  const bar = rule('.msg.rich .markdown-dil-chart-bar');
  expect(bar).toContain('background: var(--accent-fill, var(--accent))');
  expect(bar).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  const card = rule('.msg.rich .markdown-dil-card');
  expect(card).toContain('background: var(--card)');
  expect(card).toContain('border: 1px solid var(--line)');
  expect(card).toContain('var(--line-spacing, 1)');
  const badge = rule('.msg.rich .markdown-dil-badge.markdown-dil-success');
  expect(badge).toContain('var(--green-wash)');
  expect(badge).toContain('var(--green-line)');
  expect(rule('.msg.rich .markdown-dil-panel')).toContain('background: var(--card)');
  // Nested workflow tables must collapse with the same narrow-container rule as cards.
  expect(rule('.msg.rich .markdown-dil-panel .markdown-dil-grid')).not.toContain('grid-template-columns');
  expect(rule('.msg.rich .markdown-dil-chart')).toContain('var(--text-scale, 1)');
  expect(rule('.msg.rich .markdown-dil-chart-x')).toContain('var(--markdown-dil-label-height)');
  expect(rule('.msg.rich .markdown-dil-chart-guide')).toContain('var(--markdown-dil-label-height)');
  const guideLabel = rule('.msg.rich .markdown-dil-chart-guide > span');
  expect(guideLabel).toContain('overflow: visible');
  expect(guideLabel).not.toContain('text-overflow: ellipsis');
  // Guide text and gridlines must share the same top/middle/baseline geometry.
  // The old quarter-spaced gradient had four lines for only three guide values.
  const guide = rule('.msg.rich .markdown-dil-chart-guide');
  const bars = rule('.msg.rich .markdown-dil-chart-bars');
  expect(guide).toContain('justify-content: space-between');
  expect(guide).toContain('box-sizing: border-box');
  expect(bars).toContain('position: relative');
  expect(guide).toContain('padding-bottom: var(--markdown-dil-label-height)');
  expect(bars).toContain('padding-bottom: var(--markdown-dil-label-height)');
  expect(bars).not.toContain('repeating-linear-gradient');
  expect(rule('.msg.rich .markdown-dil-chart-guide > span:first-child')).toContain('translateY(-50%)');
  expect(rule('.msg.rich .markdown-dil-chart-guide > span:last-child')).toContain('translateY(50%)');
  const gridline = rule('.msg.rich .markdown-dil-chart-gridline');
  expect(gridline).toContain('position: absolute');
  expect(gridline).toContain('background: var(--line)');
  expect(gridline).toContain('pointer-events: none');
  expect(rule('.msg.rich .markdown-dil-chart-gridline-top')).toContain('top: 0');
  expect(rule('.msg.rich .markdown-dil-chart-gridline-middle'))
    .toContain('top: calc((100% - var(--markdown-dil-label-height)) / 2)');
  expect(rule('.msg.rich .markdown-dil-chart-gridline-baseline'))
    .toContain('top: calc(100% - var(--markdown-dil-label-height))');
  // Image/text rows respond to the real message width, not the wider session card.
  // Keep the unnamed card/panel query for nested two-column grids.
  expect(rule('.msg.rich:has(.markdown-dil-photo-row)')).toContain('container: message-content / inline-size');
  expect(rule('.msg.rich')).not.toContain('container:');
  expect(css).toContain('@container (max-width: 330px) {\n  .msg.rich .markdown-dil-grid');
  expect(css).toContain('@container message-content (max-width: 330px) {\n  .msg.rich .markdown-dil-photo-row');
  for (const page of ['#ffffff', '#000000']) {
    const tokens = paletteTokens(page, '#ffcc00', 100, true);
    expect(contrastRatio(tokens['--accent-fill']!, tokens['--page']!)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(tokens['--soft']!, tokens['--card']!)).toBeGreaterThanOrEqual(7);
  }
});

// The ring on a focused code block must be seen (WCAG 1.4.11, 3:1) on the block itself and on the surface around it.
it('draws the focus ring of a code block in a colour with 3:1 on the block and its surround, in both themes', () => {
  const block = css.match(/\.msg\.rich \.markdown-code pre:focus-visible \{([^}]*)\}/)?.[1] ?? '';
  expect(block).toMatch(/outline:\s*1px solid var\(--accent\)/);
  const tokens = (opening: string): Record<string, string> => {
    const start = css.indexOf(opening + ' {');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = css.slice(start, css.indexOf('\n}', start));
    const long = (hex: string): string => hex.length === 4 ? '#' + [...hex.slice(1)].map(digit => digit + digit).join('') : hex;
    return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*(#(?:[0-9a-f]{3}|[0-9a-f]{6}))\s*;/gi)].map(match => [match[1]!, long(match[2]!)]));
  };
  for (const [theme, set] of [['light', tokens(':root')], ['dark', tokens(":root[data-theme='dark']")]] as const) {
    // The block paints --wash (`.msg.rich pre`); it sits on the card or, in a dark chat, on the page.
    expect(css, theme).toMatch(/\.msg\.rich pre \{[^}]*background: var\(--wash\)/);
    for (const surface of ['--wash', '--card', '--page']) {
      expect(contrastRatio(set['--accent']!, set[surface]!), `${theme} ${surface}`).toBeGreaterThanOrEqual(3);
    }
    // The old ring colour was under 3:1, which is why it was replaced.
    expect(contrastRatio(set['--accent-edge']!, set['--wash']!), `${theme} old ring`).toBeLessThan(3);
  }
});

it('finds settings on every settings page by name, description and section, never a row its page hides', () => {
  const entries = collectSettings(document);
  expect(new Set(entries.map(entry => entry.tab))).toEqual(new Set(['home', 'setup', 'general', 'appearance', 'agents-goal', 'agents-models', 'agents-workers', 'agents-tools', 'agents-browser', 'usage']));
  const [finish] = searchSettings(entries, '  SESSION FINISH  ', 'en');
  expect([finish!.title, finish!.page, finish!.section, finish!.tab]).toEqual(['Session finish', 'Goal & Loop', 'Keep the turn open', 'agents-goal']);
  expect(finish!.target.contains(document.getElementById('finishTool'))).toBe(true);
  // Names come before descriptions; words match in any order, across a name and its section.
  const privacy = searchSettings(entries, 'privacy', 'en').map(entry => entry.title);
  expect(privacy[0]).toBe('Privacy');
  // Its one setting is found by its description ("For privacy, …"), after every name.
  expect(privacy).toContain('Screenshot only the active window');
  expect(searchSettings(entries, 'typography font', 'en').map(entry => entry.title)).toEqual(['Font']);
  // A Setup step is found by its name, although only the open step shows.
  expect(searchSettings(entries, 'api key', 'en')[0]!.target.dataset.railStep).toBe('key');
  // Conditional rows hidden on their page are not offered.
  const conditional = document.getElementById('goalModels')!;
  expect(conditional.hidden).toBe(true);
  expect(entries.some(entry => conditional.contains(entry.target))).toBe(false);
  expect(searchSettings(entries, 'no-such-setting-123', 'en')).toEqual([]);
  expect(searchSettings(entries, '   ', 'en')).toEqual([]);
  // Titles are the setting's name alone, never its description or the choices of its menu.
  const language = searchSettings(entries, 'language', 'en')[0]!;
  expect([language.title, language.section]).toEqual(['Language', 'Preferences']);
});

it('splits Agents into five pages, each block on exactly one, each page with one title and no setting lost', async () => {
  const view = document.querySelector<HTMLElement>('[data-view="settings"]')!;
  const pages = ['goal', 'models', 'workers', 'tools', 'browser'];
  const blocks = [...view.children] as HTMLElement[];
  // Every direct child belongs to a page, so no setting can be left visible on all of them.
  expect(blocks.filter(node => !pages.includes(node.dataset.agentsPage ?? '')).map(node => node.className)).toEqual([]);
  for (const page of pages) {
    const heads = blocks.filter(node => node.dataset.agentsPage === page && node.classList.contains('settings-page-head'));
    expect(heads.map(node => node.querySelector('h1')?.textContent?.trim()), page).toHaveLength(1);
    expect(heads[0]!.querySelector('p')?.textContent?.trim(), page).toBeTruthy();
    expect(blocks.find(node => node.dataset.agentsPage === page), page).toBe(heads[0]);
  }
  // Each tab names a page, and the nav groups them under one quiet label.
  const tabs = [...document.querySelectorAll<HTMLElement>('#tabs [data-tab^="agents-"]')].map(node => node.dataset.tab);
  expect(tabs).toEqual(pages.map(page => `agents-${page}`));
  expect(document.getElementById('tabsAgentsLabel')!.closest('[role="group"]')!.getAttribute('aria-labelledby')).toBe('tabsAgentsLabel');
  // Every page's icon is in the shipped subset (a missing glyph leaves a bare, indented label).
  const glyphs = await fs.readFile(path.join(process.cwd(), 'src/renderer/icons.css'), 'utf8');
  for (const icon of document.querySelectorAll('#tabs button[data-tab] > .ph')) {
    const name = [...icon.classList].find(item => item.startsWith('ph-'))!;
    expect(glyphs, name).toContain(`.${name}::before`);
  }
  // Search lists each page's settings under that page, and nothing under two pages.
  const entries = collectSettings(document).filter(entry => entry.tab.startsWith('agents-'));
  for (const entry of entries) expect(entry.target.closest<HTMLElement>('[data-agents-page]')!.dataset.agentsPage, entry.title).toBe(entry.tab.slice('agents-'.length));
  const targets = entries.map(entry => entry.target);
  expect(new Set(targets).size).toBe(targets.length);
  // The 65-odd settings are all still there.
  for (const id of ['autoContinue', 'goalReviewer', 'helperModel', 'planBackend', 'finishHoldOnStop', 'handoffLength', 'customContinueEdit',
    'workerModelTitle', 'chatsAtOnceTitle', 'swarmReset', 'autoRefreshPlugins', 'autoSelectSkills', 'strictChatAllowlist', 'chatPersonalityEdit']) {
    expect(document.getElementById(id), id).not.toBeNull();
  }
});

// CodeRabbit on #2169: eleven buttons and two group labels are taller than a short window leaves them, so the Settings
// navigation must scroll inside the sidebar instead of being clipped (Usage, Activity and the bottom control unreachable).
it('lets the Settings navigation scroll in the sidebar when the window is short', () => {
  const nav = document.querySelector('#tabs')!;
  expect(nav.querySelectorAll('button[data-tab]').length).toBeGreaterThanOrEqual(10);
  expect(css).toMatch(/\.sidebar\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*min-height:\s*0/);
  const rule = [...css.matchAll(/([^{}]*#tabs[^{}]*)\{([^}]*)\}/g)].find(match => /overflow-y:\s*auto/.test(match[2]!) && /min-height:\s*0/.test(match[2]!));
  expect(rule, 'a #tabs rule with min-height: 0 and overflow-y: auto').toBeTruthy();
  expect(rule![1]).toContain("data-screen='settings'");
});

it('titles every settings page the same way, Activity included', () => {
  for (const panel of ['home', 'general', 'usage', 'appearance', 'activity']) {
    const head = document.querySelector(`[data-panel="${panel}"] .settings-page-head`);
    expect(head?.querySelector('h1')?.textContent?.trim(), panel).toBeTruthy();
    expect(head?.querySelector('p')?.textContent?.trim(), panel).toBeTruthy();
  }
  const activity = document.querySelector('[data-panel="activity"]')!;
  expect(activity.querySelector('.settings-page-head h1')!.textContent!.trim()).toBe('Activity');
  // The log card's own label is for screen readers only, so the title is not shown twice.
  expect(activity.querySelector('.card > h2 > .sr-only')?.textContent).toBe('Activity');
  expect(activity.querySelector('#fullFeed')?.closest('.activity-content')).not.toBeNull();
});

it('limits the existing tool-detail preference to handoff briefs', () => {
  const toggle = document.getElementById('goalIncludeToolCalls') as HTMLInputElement;
  expect(toggle.type).toBe('checkbox');
  expect(toggle.checked).toBe(false);
  expect(toggle.closest('label')?.textContent).toContain('Include tool details in handoffs');
  expect(toggle.closest('label')?.textContent).toContain('Compact & Resume briefs keep tool calls and their results');
  expect(toggle.closest('label')?.textContent).toContain("Goal and Loop always read only your messages and the assistant's updates and answers");
  expect(chatSource).toContain("includeToolCalls: $<HTMLInputElement>('goalIncludeToolCalls').checked");
  expect(chatSource).toContain("applyChatChecked($<HTMLInputElement>('goalIncludeToolCalls')");
});

it('places context before the model picker and keeps native compaction actions in its dialog', () => {
  const group = document.getElementById('composerSettings')!.parentElement!;
  expect(group.classList.contains('composer-primary-controls')).toBe(true);
  expect(document.getElementById('contextMeter')!.nextElementSibling?.id).toBe('modelMenu');
  expect(document.getElementById('compactSession')!.closest('[role=dialog]')?.id).toBe('contextMeterInfo');
  expect(document.getElementById('cancelCompaction')!.closest('[role=dialog]')?.id).toBe('contextMeterInfo');
  expect(document.getElementById('contextMeterInfo')!.parentElement?.id).toBe('contextMeter');
});

it('keeps composer actions on one row by compacting labels instead of stacking at narrow widths', () => {
  expect(css).not.toContain('@media (max-width: 1000px)');
  expect(css).toContain('container: chat-session / inline-size');
  expect(css).toMatch(/@container chat-session \(max-width: 520px\)[\s\S]*?\.composer \{[^}]*grid-template-columns: minmax\(min-content, 1fr\) auto minmax\(0, auto\) 36px;/);
  // The model button takes the room its label needs instead of a fixed 84 px (2026-11-27 audit: "GPT-6 · …" beside 300 px free).
  expect(css).toMatch(/@container chat-session \(max-width: 520px\)[\s\S]*?#composerModeLabel,[\s\S]*?#contextMeterCompact \{ display: none; \}/);
  expect(css).toMatch(/@container chat-session \(max-width: 520px\)[\s\S]*?\.composer #modelMenu \{ width: auto; max-width: 100%; \}/);
});

it('centers the accessible Chats refresh icon without an extra grid text row', () => {
  const refresh = document.getElementById('chatRefresh')!;
  expect(refresh.getAttribute('aria-label')).toBe('Refresh chats');
  expect(refresh.children).toHaveLength(1);
  expect(refresh.firstElementChild?.matches('i.ico.ph.ph-arrow-clockwise[aria-hidden="true"]')).toBe(true);
  expect(refresh.textContent?.trim()).toBe('');
});

it('uses the fork back-to-chat control and separates the Usage cost sections', async () => {
  const back = document.getElementById('backToChat')!;
  expect(back.querySelector('.ph-arrow-left')).not.toBeNull();
  expect(back.querySelector('span')?.textContent).toBe('Back to chat');
  const costCaption = document.getElementById('usageCost')!;
  expect(costCaption.closest('.settings-section-head')?.querySelector('h2')?.textContent).toBe('Cost estimate per day');
  expect(document.querySelectorAll('#usageCost')).toHaveLength(1);
  expect(css).toContain('.usage-sections { display: grid; gap: 24px; }');
  expect(css).toContain('.usage-section > .settings-section-head { min-height: 0; }');
  const usage = await fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'usage.ts'), 'utf8');
  expect(usage).toContain("el('section', 'usage-days-model')");
  expect(usage).toContain("el('section', 'usage-days-daily')");
  expect(css).toMatch(/\.usage-days-model\s*\{[^}]*padding: 0 18px 18px;/);
  expect(css).toMatch(/\.usage-days-daily\s*\{[^}]*border-top: 1px solid var\(--line\);/);
});

it('uses the robot for Sub-agents in Workspace as well as settings navigation', async () => {
  const main = await fs.readFile(path.join(process.cwd(), 'src/renderer/main.ts'), 'utf8');
  expect(main).toContain("groupShell('agents', 'Sub-agents', 'i-agents', enabled)");
  expect(document.querySelector('#tabs [data-tab="agents-workers"] .ph-robot')).not.toBeNull();
});

it('keeps the fork settings spacing for empty folders and flat Setup connectors', () => {
  expect(css).toMatch(/#rootsEmpty\s*\{[^}]*padding: 10px 14px;[^}]*line-height: 1\.5;/);
  expect(css).toMatch(/\.connectors\s*\{[^}]*gap: 0;[^}]*margin-top: 16px;/);
  expect(css).toMatch(/\.connector\s*\{\s*border-top: 1px solid var\(--line\);\s*padding: 16px 0;/);
  expect(css).toContain('.connector:first-child { border-top: 0; }');
});

it('does not let the old Workspace scroll override disable rounded surface clipping', () => {
  expect(css).not.toMatch(/\[data-panel='home'\] \.scroll\s*\{[^}]*overflow:\s*visible/);
  expect(css).toMatch(/\.setup-profile-option\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\) 30px;/);
});

it('keeps dock tabs and Files actions on one horizontally scrollable row without visible scrollbars', () => {
  expect(css).toMatch(/\.work-dock-tabs\s*\{[^}]*overflow-x:\s*auto;[^}]*scrollbar-width:\s*none;/);
  expect(css).toMatch(/\.work-dock-tabs::-webkit-scrollbar\s*\{\s*display:\s*none;/);
  expect(css).toMatch(/\.file-panel-toolbar-actions\s*\{[^}]*flex-wrap:\s*nowrap;[^}]*overflow-x:\s*auto;[^}]*scrollbar-width:\s*none;/);
  expect(css).toMatch(/\.file-panel-toolbar-actions::-webkit-scrollbar\s*\{\s*display:\s*none;/);
  expect(css).toMatch(/\.file-panel-toolbar > \.file-panel-refresh\s*\{\s*flex:\s*0 0 28px;/);
  expect(css).toMatch(/\.review-panel \.file-changes-header-content\s*\{[^}]*overflow-x:\s*auto;[^}]*scrollbar-width:\s*none;/);
  expect(css).toMatch(/\.review-panel \.file-changes-header-content::-webkit-scrollbar\s*\{\s*display:\s*none;/);
  expect(css).toMatch(/\.work-dock-tab:is\(\.is-selected, :hover, :focus-within\)\s*\{\s*background:\s*var\(--hover\);/);
  expect(css).toMatch(/\.work-dock-bar \.work-dock-tab > \.btn:hover:not\(:disabled\)\s*\{\s*background:\s*transparent;/);
  expect(css).toMatch(/\.work-dock-tab > \.btn:focus-visible\s*\{\s*outline:/);
});

it('keeps unified docks out of Settings without clearing their chat state', () => {
  expect(css).toContain(".app[data-screen='settings'] .work-dock { display: none; }");
  expect(css).toContain(".app[data-screen='settings'] [data-panel='chat'].has-work-dock { grid-template-columns: minmax(0, 1fr); }");
  expect(css).toContain(".app[data-screen='settings'] .work-panel-resize { display: none; }");
  expect(css).toContain(".app[data-screen='chat'] .work-dock[hidden].is-closing { display: flex !important; }");
});

it('does not expose a periodic Astra continuation outside session_finish', () => {
  expect(document.getElementById('goalImpulseMinutes')).toBeNull();
  expect(chatSource).not.toContain("number('goalImpulseMinutes'");
});

it('fades a block an answer gains by opacity alone, and not under reduced motion', () => {
  expect(rule('.msg.rich > .is-entering')).toBe('animation: round-title 350ms ease-out both;');
  expect(css).toContain('@keyframes round-title { from { opacity: 0; } to { opacity: 1; } }');
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*[^{}]*\.msg\.rich > \.is-entering[^{}]*\{ animation: none; \}/);
});

/** The declarations of one selector, whitespace-normalised. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  return match ? match[1]!.replace(/\s+/g, ' ').trim() : '';
}

describe('the session card header', () => {
  it('indents rendered project tasks once and gives worker children their additional depth', () => {
    expect(rule('.project-group > .sess, .project-group > .worker-group, .project-group > .chat-date-section')).toContain('margin-inline-start: 24px');
    expect(rule('.worker-group')).toContain('padding-left: 16px');
    expect(css).not.toContain('.project-group .session-row');
  });
  /**
   * A gear, and nothing that starts work. Compact & resume is pressed in the ChatGPT tab,
   * because the chat is what writes the brief — a button here would be a second way to
   * start the one thing that must happen exactly once.
   */
  it('keeps global connection status out of the chat header and in the sidebar footer', () => {
    const header = document.querySelector('#chatTitle')!.closest('header')!;
    const connection = document.getElementById('sidebarConnection')!;
    const footer = connection.closest('.sidebar-bottom')!;
    expect(header.contains(connection)).toBe(false);
    expect(footer).not.toBeNull();
    expect([...footer.children].map((node) => (node as HTMLElement).id || (node as HTMLElement).className)).toEqual([
      'workspaceSettings',
      'connection-anchor'
    ]);
    expect(document.getElementById('connectionPopover')!.closest('.connection-anchor')).not.toBeNull();
    expect(rule('.connection-popover')).toContain('position: fixed');
    expect(rule('.connection-popover')).toContain('max-height: min(580px, calc(100vh - 70px))');
    expect(rule('.connection-popover::-webkit-scrollbar-track')).toContain('margin-block: 10px');
    expect(rule('#workspaceSettings')).toContain('height: 36px');
    // A 36px square while connected; it widens only to say Connect, Connecting… or Failed.
    expect(rule('.sidebar-connection')).toContain('height: 36px; min-width: 36px');
    expect(document.getElementById('headerConnect')).toBeNull();
    expect(document.getElementById('connectionPopover')!.querySelector('details')).toBeNull();
    expect(document.getElementById('connectionAdvanced')).toBeNull();
    expect(document.getElementById('connectionPopoverVerified')).toBeNull();
    expect(document.getElementById('sessionControls')!.closest('#composerSettings')).not.toBeNull();
    expect(header.querySelector('.session-controls')).toBeNull();
  });

  /**
   * Settings is not a view of the session the way the timeline and the compaction are;
   * it is app configuration reached from the session. It belongs on the gear.
   */
  it('reaches settings from the gear rather than from the view switcher', () => {
    const views = [...document.getElementById('chatView')!.querySelectorAll('[data-view]')].map(
      (button) => (button as HTMLElement).dataset.view
    );
    expect(views).toEqual(['timeline', 'compact']);
    // The view itself still exists — only its entry point moved.
    expect(document.querySelector('#chatBody > .view[data-view="settings"]')).not.toBeNull();
  });

  /**
   * The switcher is navigation, not an action. Sharing the row with three buttons is what
   * made the row wider than the window; giving it its own is what makes the fit provable
   * rather than a matter of how long the session title happens to be.
   */
  it('keeps legacy view navigation hidden outside the header', () => {
    const header = document.querySelector('#chatTitle')!.closest('header')!;
    const view = document.getElementById('chatView')!;
    expect(header.contains(view)).toBe(false);
    expect(view.hidden).toBe(true);
  });

  it('lets the title shrink and never the actions', () => {
    expect(rule('.acts')).toContain('flex: none');
    const title = rule('#chatTitle');
    expect(title).toContain('min-width: 0');
    expect(title).toContain('text-overflow: ellipsis');
    // The title is the first child of the header, which is what that selector relies on.
    expect(document.querySelector('#chatTitle')!.closest('header')!.firstElementChild!.id).toBe('chatTitle');
  });

  it('lets the language name of a code block shrink and never its Copy, Wrap and Save buttons', () => {
    // The panel clips what overflows its header, so a long name beside three buttons would cut Save off.
    const name = rule('.msg.rich .markdown-code .tool-output-header strong');
    for (const declaration of ['min-width: 0', 'overflow: hidden', 'text-overflow: ellipsis', 'white-space: nowrap']) expect(name).toContain(declaration);
    expect(rule('.msg.rich .markdown-code .tool-output-header .ico, .msg.rich .markdown-code .tool-copy')).toContain('flex: none');
  });

  it('has a place to say what is happening without opening the Activity log', () => {
    const note = document.getElementById('chatState')!;
    expect(note.closest('.subhead')).not.toBeNull();
    expect(rule('.subhead-note')).toContain('text-overflow: ellipsis');
  });
});

/**
 * The session list is the one surface where rows are near-identical by construction: a
 * resume and its workers are all opened within a minute of each other. Which run a row
 * belongs to, and whether its tab ever opened, are carried by chips — so the chips are
 * the part that must survive a narrow row, and the counts are the part that yields.
 */
// 2.1.41 bug hunt: the header's connection `.state` rule (margin-left: auto) also matched the Compact &
// Resume card's status, so "Compact & Resume:" stood alone and its sentence sat at the far right.
describe('the Compact & Resume card', () => {
  it('keeps its status sentence right after its name', () => {
    const own = rule('.compaction > summary .state');
    expect(own).toContain('margin-left: 0');
    expect(own).toContain('display: inline');
  });
});

// 2.1.41 UI audit: with Update status's details open, the activity log below it shrank to a 23 px sliver,
// and the page sat 5 px right of every other settings page because only it reserved no scrollbar gutter.
describe('the Activity page', () => {
  it('keeps room for the activity log under an expanded update status', () => {
    // Every block for the selector, in cascade order: settings.css owns the page layout.
    const rows = [...css.matchAll(/(?:^|\n)\.activity-content\s*\{([^}]*)\}/g)].map(match => match[1]!.replace(/\s+/g, ' ').trim()).join(' ');
    // A short window keeps Update status whole so its actions stay reachable; the log yields.
    expect(rows.match(/grid-template-rows: [^;]+/g)?.at(-1)).toBe('grid-template-rows: auto auto minmax(0, 1fr)');
    // With room to spare, Update status yields first and the log keeps a readable floor.
    expect(css).toContain('@media (min-height: 760px) { .activity-content { grid-template-rows: auto minmax(0, max-content) minmax(min(260px, 40vh), 1fr); } }');
  });
  it('lines up with the other settings pages by reserving the same scrollbar gutter', () => {
    const panel = rule("[data-panel='activity']");
    expect(panel).toContain('overflow-y: auto');
    expect(panel).toContain('scrollbar-gutter: stable');
  });
});

describe('a session row', () => {
  it('draws a still working mark, not a frozen spinner, when the system asks for reduced motion', () => {
    // Windows "Animation effects: Off" turns reduced motion on, and the sheet then stops every animation.
    // A quarter arc that no longer turns reads as a stuck app; a whole accent ring still says "working".
    const still = /@media \(prefers-reduced-motion: reduce\) \{\s*\.session-status\.is-active, \.session-status\.is-working \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(still).toContain('border-color: var(--accent)');
  });

  it('keeps status visible and lets the title truncate', () => {
    expect(rule('.sess-top')).toContain('display: flex');
    expect(rule('.session-status')).toContain('flex: none');
    const bits = rule('.sess-top b');
    expect(bits).toContain('min-width: 0');
    expect(bits).toContain('text-overflow: ellipsis');
  });

  it("writes an inbox card's model line in the UI font, as the composer's model picker does, with steady digits", () => {
    const detail = rule('.sess-detail');
    expect(detail).not.toContain('font-family');
    expect(detail).toContain('font-variant-numeric: tabular-nums');
    expect(detail).toContain('font-size: calc(11px * var(--text-scale, 1))');
    expect(detail).toContain('color: var(--faint)');
  });

  it('never borrows live worker status from a different run that reused worker-1/worker-2', () => {
    // Worker ids are slot names and repeat every run. The conversation is the durable chat
    // identity, so both have to match before an old recorded session can show the current
    // swarm's `active` / `finished` badge. This pins the screenshot regression where several
    // old worker-2 rows all suddenly said `active` when one new worker-2 was active.
    expect(chatSource).toMatch(/entry\.id === origin\.agentId[\s\S]{0,220}entry\.conversationId === summary\.conversationId/);
  });

  it('does not call an idle prime active merely because it still owns the run', () => {
    expect(chatSource).toMatch(/else if \(agent && agent\.role !== 'prime'\)/);
    // Idle means idle: generic recording traffic cannot renew the exact tool clock.
    const summary = { startedAt: 100, lastToolCallAt: 200, lastAssistantFinalAt: 300,
      lastTurnEndAt: 300, updatedAt: 400, activeTurnId: 'old-open-turn', agents: ['prime'],
      endedAt: null, origin: null } as SessionSummary;
    expect(sessionWorkingAt(summary, 400)).toBe(false);
    expect(sessionWorkingAt({ ...summary, lastToolCallAt: 350 }, 400)).toBe(true);
  });

  /**
   * A page that lost its answer stream has no open turn while the model behind it goes on
   * calling tools for minutes. Keying the badge on the open turn alone showed that chat - the
   * one a user most wants to see is still going - as idle.
   */
  it('uses session start and exact calls rather than reload-generated turn boundaries for visible activity', () => {
    const summary = { startedAt: 100, lastToolCallAt: null, endedAt: null, origin: null,
      activeTurnId: 'reload-turn', updatedAt: 100 + CHAT_ACTIVE_MS } as SessionSummary;
    expect(sessionWorkingAt(summary, 101)).toBe(true);
    expect(sessionWorkingAt(summary, 101 + CHAT_ACTIVE_MS)).toBe(false);
    expect(sessionWorkingAt({ ...summary, activityExpiresAt: 100 + 10 * 60_000 }, 101 + CHAT_ACTIVE_MS)).toBe(true);
    expect(sessionWorkingAt({ ...summary, activityExpiresAt: null }, 101)).toBe(false);
    expect(chatSource).toMatch(/else if \(!agent && workerReportedFinish\(summary\)\) badges\.push\(AGENT_BADGE\.sleeping\)/);
    expect(chatSource).toMatch(/if \(sessionWorking\(summary\)\) badges\.push\(AGENT_BADGE\.active\)/);
    expect(chatSource).toMatch(/scheduleToolActivityExpiry/);
  });

  it('lets a worker finish report override its still-recent finish tool call', () => {
    expect(chatSource).toMatch(/\['sleeping', 'finished', 'failed'\]\.includes\(agent\.state\)/);
    expect(chatSource).toMatch(/if \(workerStopped\) badges\.push\(AGENT_BADGE\[agent\.state\]\)/);
  });
});

describe('the session-row chat actions', () => {
  it('keeps current-chat pressure in the conversation detail', () => {
    expect(chatSource).toContain('compactNumber(summary.contextTokens)');
    expect(chatSource).toContain('rough current-chat context tokens');
  });

  it('reserves the row menu button\'s hit target instead of laying the timestamp underneath it', () => {
    expect(rule('.row-menu-button')).not.toContain('position: absolute');
    expect(rule('.sess-actions')).toContain('flex: none');
  });

  it('opens and blocks only recorded conversations, and never selects or deletes the adjacent row', () => {
    // Open and Block are offered only on the branch of a row that has a conversation.
    expect(chatSource).toMatch(/if \(summary\.conversationId === null\) \{[\s\S]*?\} else \{[\s\S]*?openSessionChat\(summary\.id\)/);
    expect(chatSource).toMatch(/if \(summary\.conversationId === null\) \{[\s\S]*?\} else \{[\s\S]*?toggleSessionBlock\(summary\.id/);
    // The row's button does not select it, and the menu's items live outside the row, in the
    // document body, so choosing one can neither select nor delete the row under the pointer.
    expect(chatSource).toMatch(/more\.addEventListener\('click', \(event\) => \{ event\.stopPropagation\(\)/);
    expect(menuSource).toContain('document.body.append(menu)');
  });

  it('keeps a block visible without hovering, because it is state and not just an action', () => {
    expect(rule('.session-status.is-failed')).toContain('background: var(--red)');
    expect(chatSource).toContain("ui(indicator, 'aria-label', () => t(status.text))");
  });

  it('uses the configured accent for working and unseen response state', () => {
    expect(rule('.session-status.is-active, .session-status.is-working')).toContain('border-top-color: var(--accent)');
    expect(rule('.session-status.is-unseen')).toContain('background: var(--accent)');
  });

  /**
   * The Unattributed row is the one row with no chat to block, and it was the one row with no
   * way to stop what it was showing. The switch that governs it is app-wide by necessity — the
   * whole point of the row is that the app cannot say which chat these calls came from — so the
   * button presses the settings checkbox rather than writing a second copy of that state.
   */
  it('blocks the Unattributed row through the one switch that can answer for it', () => {
    expect(chatSource).toMatch(
      /if \(isUnattributedSession\(summary\)\)[\s\S]{0,2200}toggleUnattributedBlock\(!blocked\)/
    );
    // In strict mode the row offers no Allow the kernel would ignore: only Remove.
    expect(chatSource).toMatch(
      /strictChatAllowlist !== true\) \{[\s\S]{0,1200}toggleUnattributedBlock\(!blocked\)[\s\S]{0,120}\n  \} else if \(summary\.conversationId === null\) \{/
    );
    expect(chatSource).toMatch(
      /toggleUnattributedBlock[\s\S]{0,400}\$<HTMLInputElement>\('allowUnattributedCalls'\)\.checked = !blocked/
    );
    expect(chatSource).toMatch(/unattributedBlocked\(\)[\s\S]{0,200}allowUnattributedCalls === false/);
    // Same word and same tone as a blocked chat: one state, read the same way down the list.
    expect(chatSource).toMatch(/unattributedBlocked\(\)[\s\S]{0,120}text: 'blocked', tone: 'is-failed'/);
    // And the row says what it is, on its own line, because no other row needs explaining.
    expect(rule('.session-diagnostics > summary')).toContain('cursor: pointer');
  });
});

describe('the live worker list', () => {
  it('shows the exact broker id instead of a generic worker role chip', () => {
    expect(chatSource).toMatch(/!== agent\.id\)[^\n]*'chip', agent\.id/);
    expect(chatSource).not.toContain("el('span', 'chip', agent.role)");
  });
});

/**
 * Every card in this app is a grid with an explicit row for each of its children. The
 * Sessions card has three children; the session card has four, because it also carries a
 * navigation row. They shared one three-track template, so on the session card the tracks
 * landed on the wrong children: `.subhead` took the flexible `1fr` track and floated the
 * view switcher into the vertical middle of an empty card, while `.scroll` fell into an
 * implicit `auto` row sized to its whole content and painted the timeline over the header.
 *
 * jsdom does no layout, so this counts tracks against children instead of pixels. That is
 * the invariant that was actually violated, and it is checkable.
 */
describe('the chat panel cards', () => {
  /** The track list a card's own rule declares, as an array. */
  function tracks(selector: string): string[] {
    const declarations = rule(selector);
    const match = /grid-template-rows:([^;]*)/.exec(declarations);
    expect(match, `${selector} declares no grid-template-rows`).not.toBeNull();
    // minmax(0, 1fr) is one track despite its comma.
    return match![1]!.trim().replace(/minmax\([^)]*\)/g, 'minmax').split(/\s+/);
  }

  it('keeps conversations in the persistent sidebar outside the chat canvas', () => {
    const list = document.getElementById('sessionList')!;
    expect(list.closest('.sidebar')).not.toBeNull();
    expect(list.closest('[data-panel]')).toBeNull();
  });

  it('gives the session card one row per child, including its navigation row', () => {
    const card = document.getElementById('chatBody')!.closest('.card')!;
    // The chat's header, subhead, scrolling conversation, shared process/plan/queue dock, composer and footer.
    const layoutChildren = [...card.children].filter(child => child.id !== 'chatSettingsBtn');
    expect(layoutChildren.length).toBe(6);
    expect(layoutChildren[0]!.classList.contains('chat-head')).toBe(true);
    const dockBody = document.getElementById('composerDock')!.firstElementChild!;
    expect(dockBody.classList.contains('composer-dock-body')).toBe(true);
    expect(dockBody.firstElementChild?.id).toBe('backgroundExecStatus');
    expect(document.getElementById('backgroundExecStatus')!.nextElementSibling?.id).toBe('backgroundExecLiveStatus');
    expect((document.getElementById('backgroundExecLiveStatus') as HTMLElement).hidden).toBe(true);
    expect(document.getElementById('backgroundExecLiveStatus')!.nextElementSibling?.id).toBe('backgroundExecList');
    expect(document.getElementById('backgroundExecList')!.nextElementSibling?.id).toBe('userRequests');
    // Steps waiting for the person (#1695) come first: they wait on someone, the plan only reports.
    expect(document.getElementById('userRequests')!.nextElementSibling?.id).toBe('agentPlan');
    expect(document.getElementById('inputQueue')!.closest('#chatBody')).not.toBeNull();
    expect(card.classList.contains('is-session')).toBe(true);
    expect(tracks("[data-panel='chat'] .card.is-session")).toHaveLength(layoutChildren.length);
  });

  it('keeps long queued task plans inside their own scroll area beneath persistent dock rows', () => {
    expect(rule('#finishQueue')).toContain('max-height: min(240px, 30vh)');
    expect(rule('#finishQueue')).toContain('overflow-y: auto');
    expect(rule('#finishQueue')).toContain('overscroll-behavior: contain');
    expect(rule('.background-exec-list')).toContain('max-height: min(220px, 30vh)');
    expect(rule('.background-exec-list')).toContain('overflow-y: auto');
    expect(document.getElementById('backgroundExecStatus')!.nextElementSibling?.id).toBe('backgroundExecLiveStatus');
    expect(document.getElementById('backgroundExecLiveStatus')!.nextElementSibling?.id).toBe('backgroundExecList');
    expect(document.getElementById('backgroundExecList')!.nextElementSibling?.id).toBe('userRequests');
    // Steps waiting for the person (#1695) come first: they wait on someone, the plan only reports.
    expect(document.getElementById('userRequests')!.nextElementSibling?.id).toBe('agentPlan');
    expect(document.getElementById('finishQueue')!.previousElementSibling?.id).toBe('taskPlanPreview');
    // A chat's schedule (#1826) is one quiet line right under its queue.
    expect(document.getElementById('finishQueue')!.nextElementSibling?.id).toBe('scheduleLine');
  });

  /**
   * The flexible track must be the scrolling body and nothing else. When it landed on
   * `.subhead`, an empty Compaction view pushed the switcher into the middle of the card.
   */
  it('gives the flexible track to the body, not to the navigation row', () => {
    const card = document.getElementById('chatBody')!.closest('.card')!;
    const bodyIndex = [...card.children].filter(child => child.id !== 'chatSettingsBtn').indexOf(document.getElementById('chatBody')!);
    expect(bodyIndex).toBeGreaterThan(-1);
    const list = tracks("[data-panel='chat'] .card.is-session");
    expect(list[bodyIndex]).toBe('minmax');
    expect(list.filter((track) => track === 'minmax')).toHaveLength(1);
  });
});

/**
 * A recorded tool call is a `<details>`. A `<details>` whose `display` is changed stops
 * stacking its summary above its body and lays the two out as siblings — which is how the
 * arguments/result panel came to sit beside the row, pinned to the right edge of the card
 * and clipped. A bare `.tool` rule for the permission checkboxes was matching it.
 */
describe('an expanded tool call', () => {
  it('opens underneath its row rather than beside it', () => {
    expect(rule('.tool')).toContain('display: block');
  });

  it('does not share a selector with the permission checkboxes', () => {
    // The permission row is a `<label class="tool">` laid out in two columns, a checkbox
    // and its text. Scoping that to its container is what keeps the row's own `display`
    // off the timeline's `<details class="tool">`, whichever layout the row uses.
    expect(css).toMatch(/\n\.tools \.tool \{[^}]*display: grid/);
    expect(rule('.tool')).toContain('display: block');
  });
});

/**
 * Every recorded event kind has a row.
 *
 * `eventBody` ends in a `default` arm that renders the words "Unknown event", so a kind
 * added to the recorder and not to the renderer does not fail a build or a type check —
 * it ships, and shows the user grey placeholder rows in their own timeline. That is how
 * `agent_message` came to be unrendered: it was added to the union, written by the
 * recorder, and read by nothing in the renderer.
 *
 * Checked against the union in the shared types rather than a hand-kept list here, so the
 * next kind is covered the moment it is declared.
 */
describe('the settings sheet', () => {
  /**
   * Three rows, and each one is a label, a number, a unit and — where it has one — a
   * switch, side by side. The sheet shipped broken once: `.num` sets the field's width,
   * but the shared `input[type='number']` rule sets `width: 100%`, and a bare class loses
   * that specificity tie. The field stretched across the whole row, squeezed the label to
   * a couple of characters, and pushed the unit and the switch out of the window.
   */
  it('gives the number field a width the shared input rule cannot beat', () => {
    expect(rule('input.num')).toContain('width: 92px');
    expect(rule('.num')).toBe('');
    expect(css.indexOf('input.num {')).toBeGreaterThan(css.indexOf("input[type='number'],"));
  });

  /**
   * The pane's column is capped, not content-sized. A grid with no explicit column gets an
   * implicit `auto` track, and an `auto` track is floored by the widest child's min-content
   * width — which for these rows is the whole of a `white-space: nowrap` hint. Measured in
   * Electron at the window's own 1080px: the track came out 724px inside a 674px content
   * box, so every row overhung by 50px and the card, which clips rather than scrolls
   * sideways, simply ate the switches, the units and the end of "Select model".
   */
  it('caps the settings column instead of letting the widest row size it', () => {
    const pane = rule('.pane');
    expect(pane).toContain('display: grid');
    expect(pane).toContain('grid-template-columns: minmax(0, 1fr)');
  });

  /**
   * A dropdown in a settings row is as wide as its longest option, not as wide as the row.
   * `select` shares the `width: 100%` rule written for the stacked fields in `.field`, and
   * inherited into a flex row that made a five-word menu a 708px control with "Reasoning"
   * squeezed to nothing beside it.
   */
  it('keeps a settings row dropdown at its own width', () => {
    const select = rule('.setting select');
    expect(select).toContain('width: auto');
    expect(select).toContain('flex: 0 0 auto');
    // Same specificity trap as input.num: the shared rule has to come first to lose.
    expect(css.indexOf('\n.setting select {')).toBeGreaterThan(css.indexOf("input[type='number'],"));
  });

  /** The row's action never shrinks; its explanation is the thing that ellipsizes. */
  it('never shrinks the button in a settings row', () => {
    expect(rule('.setting .btn')).toContain('flex: 0 0 auto');
    expect(rule('.setting-text em')).toContain('white-space: normal');
  });

  it('is settings rows and nothing else to read', () => {
    const pane = document.querySelector('.view[data-view="settings"]')!;
    expect(pane.querySelectorAll('h3')).toHaveLength(0);
    // One explanation per row, one clause long.
    for (const row of pane.querySelectorAll('.setting')) {
      expect(row.querySelectorAll('.setting-text em')).toHaveLength(1);
    }
    // Prose is allowed only where a credential or a list needs to report its own state,
    // and only inside that field. A hint loose among the switches is the wall of text this
    // sheet was rebuilt to get rid of.
    for (const hint of pane.querySelectorAll('p.hint')) {
      expect(hint.closest('.field'), 'a hint is loose among the settings rows').not.toBeNull();
    }
  });

  /**
   * The goal loop controls belong together: the switch, key, model, reasoning and editable
   * continuation instruction. The key comes
   * before the picker, because a picker that cannot reach OpenRouter without one is not the
   * first thing to meet.
   */
  it('puts the goal key above the model picker', () => {
    const pane = document.querySelector('.view[data-view="settings"]')!;
    const order = [...pane.querySelectorAll('[id^="goal"]')].map((node) => node.id);
    expect(document.getElementById('goalEnabled')).toBeNull();
    expect(document.getElementById('chatAutomation')!.closest('#composerSettings')).not.toBeNull();
    expect(order.indexOf('goalKey')).toBeLessThan(order.indexOf('goalPick'));
    expect(order.indexOf('goalPick')).toBeLessThan(order.indexOf('goalReasoning'));
    // The key, picker and reasoning are the API provider's, on Models; the editable prompt is
    // beside the Goal and Loop settings it belongs to.
    const page = (id: string) => document.getElementById(id)!.closest<HTMLElement>('[data-agents-page]')!.dataset.agentsPage;
    expect([page('goalKey'), page('goalPick'), page('goalReasoning'), page('goalPromptEdit')]).toEqual(['models', 'models', 'models', 'goal']);
    // Closed until asked for: the catalogue is several hundred long and costs a round trip.
    expect(document.getElementById('goalModels')!.hasAttribute('hidden')).toBe(true);
    expect(document.getElementById('handoffPromptPanel')!.hasAttribute('hidden')).toBe(true);
    expect(document.getElementById('handoffPrompt')?.tagName).toBe('TEXTAREA');
    expect(document.getElementById('goalPromptPanel')!.hasAttribute('hidden')).toBe(true);
    expect(document.getElementById('goalPrompt')?.tagName).toBe('TEXTAREA');
  });

  /** One threshold. Three inputs for the same number is three ways to disagree. */
  it('asks for a single compaction threshold', () => {
    const pane = document.querySelector('.view[data-view="settings"]')!;
    const numbers = [...pane.querySelectorAll('input[type="number"]')].map((input) => input.id);
    expect(numbers).toEqual(['maWorkers', 'globalMaWorkers', 'autoCompactTokens']);
    const globalWorkers = document.getElementById('globalMaWorkers') as HTMLInputElement;
    expect([globalWorkers.min, globalWorkers.max, globalWorkers.step]).toEqual(['0', '64', '1']);
    const globalSetting = globalWorkers.closest('.setting')!;
    expect(globalSetting.querySelector('b')?.textContent).toBe('Workers across all chats');
    expect(globalSetting.querySelector('em')?.textContent).toBe(
      'The most workers that may run at once over all your chats together. 0 means no extra limit; each chat still keeps the limit above.'
    );
    for (const id of ['sessRecord', 'sessRetain', 'sessAdvisory', 'sessLimit']) {
      expect(document.getElementById(id), `#${id} is back`).toBeNull();
    }
    expect(document.querySelector('[data-group="recording"]')).toBeNull();
    expect(pane.textContent).not.toContain('Keep recordings');
  });

  /**
   * Every input on the sheet has to be in the change-listener list or it silently does not
   * save. `autoCompactTokens` was missing from it, so the one number the automatic trigger
   * fires on kept whatever was typed until the pane was repainted, and then dropped it.
   */
  it('saves every field it shows', () => {
    const pane = document.querySelector('.view[data-view="settings"]')!;
    const listened = /const CHAT_INPUTS[^=]*=\s*\[([^\]]*)\]/.exec(chatSource);
    expect(listened, 'CHAT_INPUTS is gone or renamed').not.toBeNull();
    for (const input of pane.querySelectorAll<HTMLInputElement>('.pane input')) {
      if (input.id === 'browserOverwrite' || input.id === 'browserDurations') {
        const variable = input.id === 'browserOverwrite' ? 'overwrite' : 'durations';
        expect(browserPreferencesSource).toContain(`('${input.id}')`);
        expect(browserPreferencesSource).toContain(`${variable}.addEventListener('change'`);
        continue;
      }
      // Search narrows a transient provider listing; it is not an app setting and must never
      // enter config. Keep the exception explicit and prove the local input listener exists.
      if (input.id === 'goalModelSearch') {
        expect(chatSource).toMatch(/const modelSearch = \$<HTMLInputElement>\('goalModelSearch'\);[\s\S]{0,260}modelSearch\.addEventListener\('input'/);
        continue;
      }
      // A credential is the one exception, and it is an exception on purpose: it is written
      // on blur through its own channel rather than saved with the settings snapshot, so
      // that a half-typed key never travels. It still has to be wired to something.
      if (input.type === 'password') {
        expect(chatSource, `#${input.id} is never read`).toContain(`$('${input.id}').addEventListener('blur'`);
        continue;
      }
      expect(listened![1], `#${input.id} never saves`).toContain(`'${input.id}'`);
    }
    // Selects and textareas save through the same change listener.
    for (const field of pane.querySelectorAll('select, textarea')) {
      // Interface language persists in the renderer; the event/storage behavior is
      // covered by renderer-i18n, independently of the app configuration channel.
      if (field.id === 'uiLanguage') continue;
      expect(listened![1], `#${field.id} never saves`).toContain(`'${field.id}'`);
    }
  });
});

describe('the session timeline', () => {
  it('renders every event kind the recorder can write', async () => {
    const [shared, chat] = await Promise.all([
      fs.readFile(path.join(process.cwd(), 'src', 'shared', 'session.ts'), 'utf8'),
      fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'chat.ts'), 'utf8')
    ]);
    const union = shared.slice(shared.indexOf('export type SessionEvent ='), shared.indexOf('export type SessionEventKind'));
    const declared = [...new Set([...union.matchAll(/\bkind: '([a-z_]+)'/g)].map((match) => match[1]!))];
    expect(declared.length).toBeGreaterThan(5);

    const body = chat.slice(chat.indexOf('function eventBody'));
    const handled = new Set([...body.slice(0, body.indexOf('\n}')).matchAll(/case '([a-z_]+)':/g)].map((m) => m[1]!));
    expect(declared.filter((kind) => !handled.has(kind))).toEqual([]);
  });
});

describe('the window as a whole', () => {
  it('keeps workspace settings in a scrollable column', () => {
    expect(rule("[data-panel='home']")).toContain('overflow-y: auto');
  });

  /**
   * Two panels each had a `#agentFilter`. `getElementById` only ever returns the first, so
   * the Activity panel's filter was unreachable and two modules bound handlers to the same
   * node. Ids are the app's only wiring between markup and script; duplicates are a bug.
   */
  it('has no duplicate element ids', () => {
    const seen = new Map<string, number>();
    for (const node of document.querySelectorAll('[id]')) {
      seen.set(node.id, (seen.get(node.id) ?? 0) + 1);
    }
    const duplicates = [...seen].filter(([, count]) => count > 1).map(([id]) => id);
    expect(duplicates).toEqual([]);
  });

  it('never scrolls sideways', () => {
    // Wide authored content and compact dock controls may scroll locally; the app must not.
    const horizontal = [...css.matchAll(/([^{}]+)\{[^{}]*overflow-x:\s*(?:auto|scroll)[^{}]*\}/g)];
    expect(horizontal.map(match => match[1]!.trim())).toEqual([
      '.msg.rich .markdown-table',
      '.msg .math-display',
      '.file-panel-toolbar-actions',
      '.review-panel .file-changes-header-content',
      '.file-preview-markdown pre',
      '.file-preview-markdown-table',
      '.file-pdf-viewport',
      '.terminal-tabs',
      '.work-dock-tabs',
      '.usage-heatmap-surface',
      '.usage-table-stack'
    ]);
    expect(css).not.toMatch(/overflow:\s*(auto|scroll)\s+/);
    // The one scrolling surface in the app is vertical only.
    expect(rule('.scroll')).toContain('overflow: hidden auto');
  });

  it('lets a long Compact & Resume status wrap inside its row (#2334)', () => {
    // The header's connection `.state` is `flex: none; white-space: nowrap`. Without these two overrides a long reason
    // (a note's sentence in a longer language) ran on one line past the timeline's edge.
    const declarations = rule('.compaction > summary .state');
    expect(declarations).toContain('white-space: normal');
    expect(declarations).toContain('flex: 0 1 auto');
  });

  it('keeps setup and settings vertically reachable when the window is short', () => {
    // The page itself stays fixed so header/nav remain put; long forms own the vertical scroll.
    expect(rule("[data-panel='setup'].is-active")).toContain('overflow: hidden auto');

    const settings = document.querySelector('.view[data-view="settings"]')!;
    const settingsScroller = settings.closest('#chatBody.scroll');
    expect(settingsScroller, 'settings is not inside the bounded scrolling body').not.toBeNull();
    expect(rule('.scroll')).toContain('overflow: hidden auto');
  });
});
