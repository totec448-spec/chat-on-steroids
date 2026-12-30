import { DEFAULT_CHAT_PERSONALITY, DEFAULT_CHAT_WRITING_STYLE } from '../shared/chat-style.js';
import { sendCheckUrl } from '../shared/send-check.js';
import { applyPhonePush, initPhonePushSettings, readPhonePush } from './phone-push-settings.js';
import { initBrowserSetup } from './setup-browser.js';
import { currentLanguage, ui, uiText, t, tn, initLanguage, onLanguageChange, setLanguage, type Language } from './i18n.js';
import { initSettingsBackup } from './settings-backup-dialog.js';
import { initLayoutPreviews } from './layout-previews.js';
import { applyAppBrand } from './app-brand.js';
import { APP_DISPLAY_NAME } from '../shared/app-brand-name.js';
import { workerName } from './agent-panel.js';
import { primaryShiftShortcut, primaryShortcut } from './shortcuts.js';
import { desktopAccessProblem, paintDesktopAccessNotice } from './desktop-access-notice.js';
import { chatgptNameLine } from './connector-name.js';
import { CONNECTOR_SUFFIX_MAX, CONNECTOR_SUFFIX_PATTERN } from '../shared/connector-names.js';
import { displayLocalServer } from './local-url.js';
import { paintPluginRefreshReminder } from './plugin-refresh-reminder.js';
import { initRecordingStorageSetting, paintRecordingStorageNotice, paintRecordingStorageUsage } from './image-storage.js';
import { paintAutomaticPause } from './automatic-pause.js';
import { paintCredentialsNotice } from './credentials-notice.js';
import { paintPluginRefreshOffer } from './plugin-refresh-offer.js';
import { initUpdateReadiness, paintUpdateReadiness } from './update-readiness.js';
import { updateErrorText } from './update-error.js';
import { initUsage, refreshOtherApps, refreshUsage } from './usage.js';
import { initSidebarResize } from './sidebar-resize.js';
import { initAppShortcuts } from './app-shortcuts.js';
import { initViewMenu } from './view-menu.js';
import { initShortcutsDialog, shortcutGroups } from './shortcuts-dialog.js';
import { initPlugins, applyPluginsState } from './plugins.js';
import { initBrowserPreferences } from './browser-preferences.js';
import { initSetupGuide } from './setup-guide.js';
import { initAppearance, onAppearanceChanged } from './appearance.js';
import { watchSetupRailLabels } from './setup-rail-fit.js';
import { initKeychainNotice } from './keychain-notice.js';
import { initDesktopAskNotice } from './desktop-ask-notice.js';
import { initPet } from './pet.js';
import { initPets } from './pets.js';
import { initSkillsLibrary } from './skills-library.js';
import { initScheduled } from './scheduled.js';
import { initWhatsNew } from './whats-new.js';
import { initTour } from './tour.js';
import { playSoundCue } from './sound-cues.js';
import { inQuietHours } from '../shared/phone-push.js';
import { collectSettings, initSettingsSearch, searchSettings } from './settings-search.js';
import { resolveSettingsTab } from './settings-tabs.js';
import { matchesWords } from './palette.js';
import type { AppearanceSettings, ThemeChoice } from '../shared/appearance.js';
import type { BrowserBridgePort } from '../shared/browser-bridge.js';
import { parseCommandAllowlistText } from '../shared/command-allowlist.js';
/**
 * Renderer. No Node, no filesystem, no network — everything goes through window.api.
 *
 * The DOM skeleton lives in index.html; this fills it in and never rebuilds a control
 * the user might be typing into. The permission rows are the one exception: they are
 * generated from CAPABILITIES so a new capability appears without touching markup.
 *
 * Two rules the layout depends on. The window is a fixed frame, so nothing here may
 * change the height of anything outside its own scroll pane — that is why only one
 * permission group is expanded at a time. And the two live numbers tick locally every
 * second, so "verified 8s ago" keeps counting between the 15s reports from the main
 * process instead of freezing at a number that is quietly going stale.
 */

import type { AppApi, SettingsPatch } from '../preload/index.js';
import { requiresApprovedFilesystemRoot } from '../shared/capabilities.js';
import type { AppState, Capability, ChatBrowser, Config, LogEntry, SurfaceStatus } from '../shared/types.js';
import { opensInCosBrowser } from '../shared/cos-browser-sites.js';
import {
  browserExtensionRequired,
  isNewer,
  CAPABILITY_DETAILS,
  CAPABILITY_LABELS,
  capabilityTools,
  CAPABILITIES,
  DESKTOP_CAPABILITIES,
  WRITE_CAPABILITIES
} from '../shared/types.js';
import type { SwarmState } from '../shared/session.js';
import { factRow } from './fact-row.js';
import { $, ago, disclosureChevron, el, elapsedDurationText, icon, paintWhenShown, run, shortAgo, toast } from './dom.js';
import { chatApply, chatSettingsPatch, chatVisible, initChat, openChatSearch, openChatView, openFeedback, openScheduledChat } from './chat.js';
import { publishStopNoticeTexts } from './stop-notices.js';
import { publishMainTexts } from './main-texts.js';
import { paintSharedTunnel } from './tunnel-warning.js';

declare global {
  interface Window {
    api: AppApi;
  }
}

const api = window.api;
const scheduled = initScheduled({
  list: () => api.listSchedules(),
  pause: (sessionId, paused) => api.pauseSchedule(sessionId, paused),
  runNow: sessionId => api.runScheduleNow(sessionId),
  delete: sessionId => api.deleteSchedule(sessionId),
  openChat: sessionId => { showTab('chat'); void openScheduledChat(sessionId); }
});
api.onSessionChanged(() => {
  if (document.querySelector('.panel[data-panel="scheduled"]')?.classList.contains('is-active')) void scheduled.refresh();
});
// First: main announces a Keychain read before it starts and may not get through again until it ends.
initKeychainNotice(api);
initDesktopAskNotice(api);
initLanguage();
initLayoutPreviews();
// Composer key hints name this computer's keys only: a Windows user never reads ⌘ first.
ui($('followUpHint'), 'textContent', () => t('What a message you send while ChatGPT works does by default. {0} sends it the other way.', [primaryShiftShortcut(t('Enter'))]));
ui($('enterSendsHint'), 'textContent', () => t('Which key sends what you type. With {0}, Enter starts a new line.', [primaryShortcut(t('Enter'))]));
ui($('enterSendsModifier'), 'textContent', () => primaryShortcut(t('Enter')));
let pluginRefreshResetBusy = false;
let pluginRefreshResetFailed = false;
function paintPluginRefreshRecovery(next: AppState): void {
  if (next.pluginRefreshUnreadable !== true) pluginRefreshResetFailed = false;
  $('pluginRefreshRecovery').hidden = next.pluginRefreshUnreadable !== true;
  $<HTMLButtonElement>('pluginRefreshReset').disabled = pluginRefreshResetBusy;
  ui($('pluginRefreshRecoveryError'), 'textContent', () => t(pluginRefreshResetFailed
    ? 'Could not reset plugin-refresh state' : 'Could not read plugin-refresh state'));
}
$('pluginRefreshReset').addEventListener('click', async () => {
  if (pluginRefreshResetBusy || state?.pluginRefreshUnreadable !== true) return;
  pluginRefreshResetBusy = true;
  paintPluginRefreshRecovery(state);
  try {
    const reply = await api.resetPluginRefresh();
    if (!reply.ok) throw new Error('Could not reset plugin-refresh state');
    pluginRefreshResetFailed = false;
    apply(reply.data);
  } catch { pluginRefreshResetFailed = true; }
  finally {
    pluginRefreshResetBusy = false;
    if (state) paintPluginRefreshRecovery(state);
  }
});
initRecordingStorageSetting();
publishStopNoticeTexts(texts => api.setStopNoticeTexts(texts));
// The tray menu and desktop notices come from the main process, which has no catalogs.
publishMainTexts(texts => api.setMainTexts?.(texts));
// The browser extension shows its texts in the app's language, not Chrome's; the app hands it on.
const publishUiLanguage = (): void => { void Promise.resolve(api.setUiLanguage?.(currentLanguage())).catch(() => undefined); };
publishUiLanguage();
onLanguageChange(publishUiLanguage);
const pet = initPet(api, () => showTab('pets'));
initSettingsBackup(api, {
  imported: next => {
    apply(next);
    // The language lives in this page; a backup in another one switches it here too.
    const language = next.config.ui.language;
    if (language && language !== currentLanguage()) setLanguage(language as Language);
  },
  toast
});
initPhonePushSettings(api, { save: () => save(), applied: next => apply(next), toast });
const settingsSearch = initSettingsSearch({
  open: tab => showTab(tab),
  shown: () => document.querySelector<HTMLElement>('.app')!.dataset.screen === 'settings'
});
initSetupGuide();
const browserSetup = initBrowserSetup({
  choose: chooseChatBrowser,
  repaint: () => { setupOpenStep = 'browser'; if (state) apply(state); },
  open: (browser, page) => run(api.openSetupBrowser(browser, page))
});
// Escape the translucent sidebar's backdrop-filter containing block.
document.body.append($('connectionPopover'));
const appearance = initAppearance(patch => { void save(patch); });

/** Same shape the platform uses; mirrored here only to grey out the tunnel step until it is valid. */
const TUNNEL_ID_PATTERN = /^tunnel_[0-9a-f]{32}$/;

interface Group {
  id: string;
  title: string;
  /** Sprite id from index.html. */
  icon: string;
  blurb: string;
  caps: Capability[];
}

const GROUPS: Group[] = [
  {
    id: 'read',
    title: "Look at files",
    icon: 'i-eye',
    blurb: "Read and search inside the folders you approved.",
    caps: ['browse', 'search', 'read', 'metadata']
  },
  {
    id: 'write',
    title: "Change files",
    icon: 'i-pencil',
    blurb: "Create, edit, move, delete and save ChatGPT files, inside those folders only.",
    caps: ['create', 'edit', 'move', 'deleteFile']
  },
  {
    id: 'desktop',
    title: "Browser and desktop control",
    icon: 'i-monitor',
    blurb: "Background browser tabs, DOM, console and network; native windows and input where supported.",
    caps: ['screen', 'control', 'clipboardRead', 'clipboardWrite']
  },
  {
    id: 'run',
    title: "Run programs",
    icon: 'i-terminal',
    blurb: "Start commands as you. The most powerful setting here.",
    caps: ['command']
  }
];

let state: AppState | null = null;
let updateAllError: string | null = null;
/** Guards against saving while we are writing values into the controls. */
let applying = false;

function appendChromeProfileOption(select: HTMLSelectElement, value: string): void {
  const option = select.ownerDocument.createElement('option');
  option.value = value;
  option.textContent = value;
  select.add(option);
}

async function refreshChromeProfileChoices(): Promise<void> {
  const select = $<HTMLSelectElement>('chromeProfile');
  try {
    const reply = await api.listChromeProfileDirectories();
    if (!reply.ok) return;
    const current = select.value;
    const values = current && !reply.data.includes(current) ? [...reply.data, current] : reply.data;
    const options = ['', ...values];
    if (options.length === select.options.length &&
        options.every((value, index) => select.options[index]?.value === value)) return;
    // Keep the static default option and its live language binding.
    while (select.options.length > 1) select.remove(1);
    for (const value of values) appendChromeProfileOption(select, value);
    select.value = current;
  } catch {
    // The default and any saved choice remain available if discovery is unavailable.
  }
}

/**
 * Applies persisted form state without erasing a value the user is currently editing.
 *
 * `state:changed` is primarily a live status push, but it carries the whole config object. A
 * focused field can therefore differ from the last persisted config for several seconds before
 * its `change` event saves it. Only that exact dirty case is protected; an idle/focused-but-clean
 * field still follows persisted state normally.
 */
function applyValue(control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, next: string, previous?: string): void {
  const dirty = (document.activeElement === control || requestedSettings !== null) && previous !== undefined && control.value !== previous;
  if (!dirty) control.value = next;
}

/**
 * Like applyValue for a switch. A change also stays while a save is pending, focused or not: an
 * older state push must not reset it, or the next save reads the reset value back (#1443 review).
 */
function applyChecked(control: HTMLInputElement, next: boolean, previous?: boolean): void {
  const dirty = (document.activeElement === control || requestedSettings !== null) && previous !== undefined && control.checked !== previous;
  if (!dirty) control.checked = next;
}
/** The one expanded permission group, or null. One at a time keeps the layout still. */
let openGroup: string | null = null;
/** Null follows setup completion; an explicit guide choice survives status pushes. */
/** The Setup step the user opened from the rail or with Back/Next; null follows the first unfinished one. */
let setupOpenStep: string | null = null;
/** The steps this setup shows, in order, and the one open now: what Back and Next move between. */
let setupSteps: string[] = [];
let setupOpen: string | null = null;
let setupProfileBusy = false;
let setupKeySave: Promise<boolean> = Promise.resolve(true);

// ------------------------------------------------------------------- tabs

let openSkillsLibrary: () => void = () => undefined;

/**
 * Beside each Setup button that opens a ChatGPT or OpenAI page in the built-in browser, the same
 * page in the system's own browser, for anyone signed in there instead. Shown only while the
 * built-in browser is the chosen one; otherwise the button itself already opens it there.
 */
const externalSetupLinks = [...document.querySelectorAll<HTMLButtonElement>('#wizard button[data-link]')]
  .filter(button => opensInCosBrowser(button.dataset.link!))
  .map(button => {
    const other = el('button', 'btn', () => t('Open in another browser'));
    other.setAttribute('type', 'button');
    other.dataset.linkExternal = button.dataset.link!;
    other.hidden = true;
    button.after(other);
    return other;
  });

// One set of permission switches. Setup's fine control borrows Workspace's own surface while Setup is
// on screen, so the two pages cannot disagree or save over each other.
const permissionSurface = document.querySelector<HTMLElement>('.workspace-permissions > .settings-surface')!;
const permissionHome = permissionSurface.parentElement!;

function placePermissions(tab: string): void {
  const target = tab === 'setup' ? $('accessFineSlot') : permissionHome;
  if (permissionSurface.parentElement !== target) target.append(permissionSurface);
}

/** Set once the tour exists (below); leaving the chat screen ends a running tour quietly. */
let stopTour: () => void = () => undefined;
function showTab(requested: string): void {
  const { tab: name, agentPage } = resolveSettingsTab(requested);
  if (name !== 'chat') stopTour();
  if (name === 'skills') openSkillsLibrary();
  placePermissions(name);
  const library = name === 'plugins' || name === 'skills' || name === 'pets' || name === 'scheduled';
  const settings = name !== 'chat' && !library;
  // Opening Settings asks whether "Up to date" is still true (the check itself waits ten minutes).
  if (settings && document.querySelector<HTMLElement>('.app')!.dataset.screen !== 'settings') void api.refreshUpdate();
  document.querySelector<HTMLElement>('.app')!.dataset.screen = library ? 'library' : settings ? 'settings' : 'chat';
  document.querySelector<HTMLElement>('.sidebar-brand')!.hidden = settings;
  $('sidebarPrimary').hidden = settings;
  $('workspaceSettings').hidden = false;
  $('workspaceSettings').classList.toggle('is-sel', settings);
  if (name === 'usage') void refreshUsage();
  if (name === 'scheduled') void scheduled.refresh();
  if (agentPage) void paintRecordingStorageUsage();
  $('tabs').hidden = !settings;
  $('settingsFindBox').hidden = !settings;
  // A page opened any way leaves the search; the page list comes back.
  settingsSearch.reset();
  $('backToChat').hidden = !settings;
  document.querySelector<HTMLElement>('.sidebar-sessions')!.hidden = settings;
  $('newChat').hidden = settings;

  for (const tab of document.querySelectorAll<HTMLElement>('nav button')) {
    tab.classList.toggle('is-sel', tab.dataset.tab === name);
  }
  for (const item of document.querySelectorAll<HTMLElement>('[data-sidebar-page]')) item.classList.toggle('is-sel', item.dataset.sidebarPage === name);
  for (const panel of document.querySelectorAll<HTMLElement>('.panel')) {
    panel.classList.toggle('is-active', panel.dataset.panel === (agentPage ? 'chat' : name));
  }
  // After the panel shows: the chat and the Agents pages share its scroll pane, and a hidden
  // pane cannot be scrolled to where each view starts.
  if (agentPage) {
    document.querySelector<HTMLElement>('.automation-content')!.dataset.agentsCurrent = agentPage;
    openChatView('settings');
    // One pane serves every Agents page: each starts at its own top.
    $('chatBody').scrollTop = 0;
  } else if (name === 'chat') openChatView('timeline');
  // The Chat panel is the only one that costs anything to keep fresh, so it only
  // reloads while it is on screen.
  chatVisible(name === 'chat' || agentPage !== undefined);
  // A feed that was appended to while its panel was hidden could not be scrolled then —
  // a hidden element has no scroll height. Pin it now that it has one, so a panel always
  // opens on the newest line rather than on whatever was oldest in the buffer.
  for (const id of FEEDS) stickToNewest(id);
}

/** The last painted connection state; null before the first paint, so startup never "connects". */
let previousConnectionState: AppState['status']['state'] | null = null;
/** The capsule changing words: its width and the cross-fade, and the old words leaving. */
let capsuleMorph: Animation[] = [];
let capsuleMorphGhost: HTMLElement | undefined;

function endCapsuleMorph(): void {
  const running = capsuleMorph;
  capsuleMorph = [];
  running.forEach((animation) => animation.cancel());
  capsuleMorphGhost?.remove();
  capsuleMorphGhost = undefined;
  document.getElementById('sidebarConnection')?.classList.remove('is-morphing');
}

/**
 * The capsule's click. Disconnected, it does what it says: connect (or open Setup while a step is
 * still missing). In every other state it opens the details, where Disconnect and the reasons live.
 */
async function connectionCapsuleAction(): Promise<void> {
  // It says Connect, so it connects, with or without the details open.
  if (state?.status.state === 'disconnected') {
    setConnectionPopover(false);
    if (missingStep(state)) { showTab('setup'); return; }
    const next = await run(api.connect());
    if (next) apply(next);
    return;
  }
  setConnectionPopover(Boolean($('connectionPopover').hidden));
}

function setConnectionPopover(open: boolean): void {
  const popover = $('connectionPopover');
  const trigger = $('sidebarConnection');
  popover.hidden = !open;
  trigger.setAttribute('aria-expanded', String(open));
  if (open) {
    positionConnectionPopover();
    paintClock();
  }
}

/** Keep the connection controls anchored to the status button and inside the viewport. */
function positionConnectionPopover(): void {
  const popover = $('connectionPopover');
  if (popover.hidden) return;
  const trigger = $('sidebarConnection').getBoundingClientRect();
  const margin = 12;
  const width = popover.getBoundingClientRect().width;
  const preferredLeft = trigger.left + trigger.width / 2 - width / 2;
  const maxLeft = Math.max(margin, window.innerWidth - width - margin);
  popover.style.left = `${Math.min(Math.max(margin, preferredLeft), maxLeft)}px`;
  popover.style.bottom = `${Math.max(margin, window.innerHeight - trigger.top + 8)}px`;
}

window.addEventListener('resize', () => positionConnectionPopover());

$('backToChat').addEventListener('click', () => showTab('chat'));
$('workspaceSettings').addEventListener('click', () => showTab('home'));
$('sidebarConnection').addEventListener('click', () => void connectionCapsuleAction());
// The details stay one right click away in every state, the disconnected one included.
$('sidebarConnection').addEventListener('contextmenu', event => {
  event.preventDefault();
  setConnectionPopover(true);
});
$('chatSettingsBtn').addEventListener('click', () => showTab('agents-goal'));
$('sessionList').addEventListener('click', event => {
  if ((event.target as HTMLElement).closest('[data-id], [data-new-project]')) showTab('chat');
}, { capture: true });
$('newChat').addEventListener('click', () => showTab('chat'));
$('sidebarPlugins').addEventListener('click', () => showTab('plugins'));
$('sidebarPets').addEventListener('click', () => showTab('pets'));
$('sidebarSkills').addEventListener('click', () => showTab('skills'));
$('sidebarScheduled').addEventListener('click', () => showTab('scheduled'));
api.onPetOverlayOpenOwner(screen => showTab(screen));
$('addProject').addEventListener('click', () => showTab('chat'));
let zoomFactor = 1;
let zoomEdited = false;
void api.getZoom().then(result => {
  if (zoomEdited || !result.ok || typeof result.data !== 'number' || !Number.isFinite(result.data)) return;
  zoomFactor = result.data;
});
async function zoom(next: number): Promise<void> {
  zoomEdited = true;
  const result = await run(api.setZoom(Math.min(1.5, Math.max(.75, next))));
  if (result !== null) zoomFactor = result;
  viewMenu.refresh();
}
document.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || !['+', '=', '-', '0'].includes(event.key)) return;
  event.preventDefault(); void zoom(event.key === '0' ? 1 : zoomFactor + (event.key === '-' ? -.1 : .1));
});
$('tabs').addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-tab]');
  if (button?.dataset.tab) showTab(button.dataset.tab);
});

// ------------------------------------------------------------ permissions

/**
 * Builds the permission rows once: a name that expands the group, and a switch that
 * turns the whole group on or off. Expanding scrolls the row just into view rather
 * than pushing the cards below it, because the window cannot grow.
 */
/** The head of a permission row: the expander, its title, and its switch. */
function groupShell(id: string, title: string, iconId: string, box: HTMLInputElement): HTMLElement {
  const root = el('div', 'perm');
  root.dataset.group = id;

  const main = document.createElement('button');
  main.className = 'perm-main';
  main.type = 'button';
  const text = el('span');
  text.append(el('b', '', () => t(title)), el('em', 'group-count'));
  main.append(disclosureChevron('ico chev'), icon(iconId), text);
  main.addEventListener('click', () => {
    openGroup = openGroup === id ? null : id;
    paintGroups();
    if (openGroup === id) root.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });

  const sw = el('span', 'sw');
  sw.append(box, el('i'));

  const head = el('div', 'perm-head');
  head.append(main, sw);
  root.append(head);
  return root;
}

/**
 * The tools this group hands ChatGPT, named exactly as the model sees them.
 *
 * The permission copy used to carry the tool names inside its prose, which is where they
 * went stale: the surface was consolidated to `read` / `apply_patch` / `exec_command` and
 * a sentence in a different file kept describing the old one. Here the names come from
 * capabilityTools, including the host's shared Desktop method lists.
 */
function toolNames(names: readonly string[]): HTMLElement {
  const row = el('div', 'tool-names');
  for (const name of names) row.append(el('code', '', name));
  return row;
}

function buildCommandAllowlist(): HTMLElement {
  const section = el('div', 'command-allowlist');
  const enabled = document.createElement('input');
  enabled.type = 'checkbox';
  enabled.id = 'commandAllowlistEnabled';
  const toggle = el('label', 'tool command-allowlist-toggle');
  const body = el('span');
  const description = el('em');
  description.id = 'commandPolicyDescription';
  body.append(
    el('strong', '', () => t('Limit command launches')),
    description
  );
  toggle.append(enabled, body);

  const mode = el('div', 'seg command-policy-mode');
  mode.id = 'commandPolicyMode';
  mode.setAttribute('role', 'radiogroup');
  ui(mode, 'aria-label', () => t('Command policy mode'));
  for (const [value, text] of [['allow', 'Allowlist'], ['deny', 'Denylist']] as const) {
    const button = document.createElement('button');
    button.type = 'button';
    button.id = value === 'allow' ? 'commandPolicyAllow' : 'commandPolicyDeny';
    button.dataset.commandPolicyMode = value;
    button.setAttribute('role', 'radio');
    button.setAttribute('aria-checked', String(value === 'allow'));
    button.classList.toggle('is-sel', value === 'allow');
    ui(button, 'textContent', () => t(text));
    button.addEventListener('click', () => {
      paintCommandPolicyMode(value);
      if (!applying) void save();
    });
    mode.append(button);
  }

  const label = el('label', 'command-allowlist-label');
  label.id = 'commandPolicyRulesLabel';
  label.setAttribute('for', 'commandAllowlistRules');
  const rules = document.createElement('textarea');
  rules.id = 'commandAllowlistRules';
  rules.rows = 5;
  rules.placeholder = 'git status\ngit diff *\ndotnet build *\ndotnet test *';
  const help = el('p', 'hint', () => t('Use an exact command or a trailing standalone * for additional arguments. Compound shell syntax is rejected. Allowed programs and their child processes remain trusted; this is not an OS sandbox.'));
  const error = el('p', 'command-allowlist-error');
  error.id = 'commandAllowlistError';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const changed = (): void => { if (!applying) void save(); };
  enabled.addEventListener('change', changed);
  rules.addEventListener('change', changed);
  rules.addEventListener('input', () => readCommandAllowlist());
  ui(description, 'textContent', () => t(readCommandPolicyMode() === 'deny'
    ? 'Commands matching any of these rules may not start.'
    : 'Only commands matching one of these rules may start.'));
  ui(label, 'textContent', () => t(readCommandPolicyMode() === 'deny'
    ? 'Blocked commands (one rule per line)'
    : 'Allowed commands (one rule per line)'));
  section.append(toggle, mode, label, rules, help, error);
  return section;
}

function readCommandPolicyMode(): 'allow' | 'deny' {
  return document.getElementById('commandPolicyDeny')?.getAttribute('aria-checked') === 'true' ? 'deny' : 'allow';
}

function paintCommandPolicyMode(mode: 'allow' | 'deny'): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-command-policy-mode]')) {
    const selected = button.dataset.commandPolicyMode === mode;
    button.setAttribute('aria-checked', String(selected));
    button.classList.toggle('is-sel', selected);
  }
  $('commandPolicyRulesLabel').textContent = t(mode === 'deny'
    ? 'Blocked commands (one rule per line)'
    : 'Allowed commands (one rule per line)');
  $('commandPolicyDescription').textContent = t(mode === 'deny'
    ? 'Commands matching any of these rules may not start.'
    : 'Only commands matching one of these rules may start.');
}

function readCommandAllowlist(): SettingsPatch['commandAllowlist'] | null {
  const parsed = parseCommandAllowlistText($<HTMLTextAreaElement>('commandAllowlistRules').value);
  const error = $('commandAllowlistError');
  const first = parsed.issues[0];
  error.textContent = first ? t('Line {0}: {1}', [first.line, first.message]) : '';
  error.hidden = !first;
  return first ? null : {
    enabled: $<HTMLInputElement>('commandAllowlistEnabled').checked,
    mode: readCommandPolicyMode(),
    rules: parsed.rules
  };
}

/**
 * #1804 (Haz's review): whether a desktop step asks before it takes the real mouse or keyboard,
 * right under the permission to control them. Off by default; the app's browser steps never ask.
 */
function desktopAskRow(): HTMLElement {
  const row = el('label', 'tool desktop-ask-row');
  const body = el('span');
  body.append(el('strong', '', () => t('Ask before using the mouse and keyboard')),
    el('em', '', () => t("A small question in the screen's corner, with Go ahead and Not now. Go ahead lets that chat continue for up to 2 minutes, until you use the mouse or keyboard again; a step the app can't match to a chat asks again. Browser steps never ask.")));
  const select = document.createElement('select');
  select.id = 'desktopAsk';
  const choices: Array<[string, () => string]> = [['off', () => t('Off')], ['active', () => t("Ask while I'm using the computer")], ['always', () => t('Always ask')]];
  for (const [value, label] of choices) {
    const option = document.createElement('option');
    option.value = value;
    ui(option, 'textContent', label);
    select.append(option);
  }
  select.addEventListener('change', async () => {
    const chosen = select.value;
    if (await save()) return;
    // Refused (an invalid field elsewhere): show what is saved, unless a newer choice is already on its way.
    if (select.value === chosen) select.value = requestedSettings?.ui.desktopAsk ?? state?.config.ui.desktopAsk ?? 'off';
  });
  row.append(body, select);
  return row;
}

/**
 * Desktop control for a call the app can't tie to a chat (2026-10-30): off unless chosen, because
 * with one ChatGPT account on several computers such a call can come from another computer's chat.
 */
function desktopUnattributedRow(): HTMLElement {
  const row = el('label', 'tool desktop-unattributed-row');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = 'desktopUnattributed';
  input.addEventListener('change', () => void save());
  const body = el('span');
  body.append(el('strong', '', () => t('Allow desktop control from calls without a known chat')),
    el('em', '', () => t("Normally the screen, mouse and keyboard are used only for a chat the app can name. With one ChatGPT account on several computers, a call it can't name may come from another computer's chat.")));
  row.append(input, body);
  return row;
}

function browserMcpToolsRow(): HTMLElement {
  const row = el('label', 'tool');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = 'browserMcpTools';
  input.addEventListener('change', async () => {
    const edit = ++browserMcpEditSequence;
    const chosen = input.checked;
    if (await save({ browserMcpEdit: edit })) return;
    if (edit === browserMcpEditSequence && input.checked === chosen) {
      input.checked = requestedSettings?.mcp?.browserToolsEnabled ?? state?.config.mcp?.browserToolsEnabled ?? true;
    }
  });
  const body = el('span');
  body.append(el('strong', '', () => t('Enable browser MCP tools')),
    el('em', '', () => t('Turn off to use another browser MCP integration. Native Desktop access and the browser extension are unchanged.')));
  row.append(input, body);
  return row;
}

function linuxDesktopRow(): HTMLElement {
  const row = el('label', 'tool linux-desktop-row');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = 'linuxDesktopEnabled';
  input.addEventListener('change', () => void save());
  const body = el('span');
  body.append(el('strong', '', () => t('Allow native Linux Desktop access')),
    el('em', '', () => t('Off by default. GNOME display screenshots require Screen permission and OS consent. Semantic accessibility actions require Control permission, a proven chat, and explicit approval when configured. No physical-input fallback.')));
  row.append(input, body);
  return row;
}

let linuxScreenshotConsentBusy = false;
/** Only translate known, fixed main-process errors; never display arbitrary backend text. */
function linuxScreenshotConsentErrorText(error: unknown): string {
  switch (error) {
    case 'Activate the Chat On Steroids window before requesting screenshot permission.':
    case 'The Chat On Steroids window lost focus; no screenshot was requested.':
      return t('Activate the Chat On Steroids window, then try again.');
    case 'Enable native Linux Desktop and Screen access first.':
    case 'Screen access was disabled before the screenshot request.':
    case 'Native Linux Desktop or Screen access was disabled during the screenshot request.':
      return t('Enable native Linux Desktop access and Screen permission, then try again.');
    case 'Screenshot permission can be requested only from the Chat On Steroids main window.':
      return t('Screenshot permission can be requested only from the Chat On Steroids main window.');
    case 'A screenshot permission request is already running.':
      return t('A screenshot permission request is already running.');
    default:
      return t('GNOME screenshot permission could not be confirmed.');
  }
}
function linuxScreenshotConsentRow(): HTMLElement {
  const row = el('div', 'tool is-static linux-consent-row');
  const body = el('span');
  body.append(
    el('strong', '', () => t('Test GNOME screenshot permission')),
    el('em', '', () => t('Click while the Chat On Steroids window is active. If GNOME asks, choose Allow. The screenshot is discarded.'))
  );
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'linuxScreenshotConsent';
  ui(button, 'textContent', () => t('Request screenshot permission'));
  button.disabled = true;
  const status = el('em', 'linux-consent-result');
  status.id = 'linuxScreenshotConsentResult';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  button.addEventListener('click', async () => {
    if (linuxScreenshotConsentBusy || button.disabled) return;
    const hadFocus = document.activeElement === button;
    linuxScreenshotConsentBusy = true;
    button.disabled = true;
    status.textContent = t('Waiting for GNOME screenshot permission…');
    try {
      const reply = await api.linuxScreenshotConsent();
      status.textContent = reply.ok
        ? t('Screenshot permission confirmed. No image was saved.')
        : t('Screenshot permission request failed: {0}', [
          linuxScreenshotConsentErrorText(reply.error)
        ]);
    } catch {
      status.textContent = t('Screenshot permission request failed: {0}', [
        t('GNOME screenshot permission could not be confirmed.')
      ]);
    } finally {
      linuxScreenshotConsentBusy = false;
      const config = state?.config;
      button.disabled = !config || config.ui.linuxDesktopEnabled !== true || config.capabilities.screen !== true;
      // A disabled button can drop keyboard focus. Restore it only when the
      // person originally focused this button and has not moved elsewhere.
      const active = document.activeElement;
      if (hadFocus && !button.disabled && (!active || active === button ||
          active === document.body || active === document.documentElement)) button.focus();
    }
  });
  body.append(button, status);
  row.append(body);
  return row;
}

function buildGroups(): void {
  const permissionGroups = GROUPS.map((group) => {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'group-box';
    ui(box, 'title', () => t("Turn everything in \"{0}\" on or off", [t(group.title)]));
    ui(box, 'aria-label', () => t("Turn everything in \"{0}\" on or off", [t(group.title)]));
    box.addEventListener('change', () => {
      for (const cap of group.caps) {
        const input = capInput(cap);
        if (!input.disabled) input.checked = box.checked;
      }
      void save();
    });
    const root = groupShell(group.id, group.title, group.icon, box);

    const tools = el('div', 'tools');
    for (const cap of group.caps) {
      const label = el('label', 'tool');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.cap = cap;
      input.addEventListener('change', () => void save());
      const body = el('span');
      body.append(el('strong', '', () => t(CAPABILITY_LABELS[cap])), el('em', '', () => t(CAPABILITY_DETAILS[cap])));
      label.append(input, body);
      tools.append(label);
      if (cap === 'control') tools.append(desktopAskRow(), desktopUnattributedRow(), browserMcpToolsRow());
      if (cap === 'screen') tools.append(linuxDesktopRow(), linuxScreenshotConsentRow());
    }
    tools.append(toolNames([]));
    if (group.id === 'run') tools.append(buildCommandAllowlist());

    root.append(tools);
    return root;
  });

  const enabled = document.createElement('input');
  enabled.type = 'checkbox';
  enabled.id = 'homeMaEnabled';
  ui(enabled, 'title', () => t("Expose or hide the sub-agent tools in ChatGPT"));
  ui(enabled, 'aria-label', () => t("Expose or hide the sub-agent tools in ChatGPT"));
  // The only multi-agent exposure control there is. Chat settings used to carry a second
  // checkbox for the same flag, which this one had to mirror by hand.
  enabled.addEventListener('change', () => void save());
  const agents = groupShell('agents', 'Sub-agents', 'i-agents', enabled);

  const tools = el('div', 'tools');
  const agentTools: Array<[string, string]> = [
    ['spawn', 'Open worker ChatGPT conversations for parts of the task, on one shared context.'],
    ['message', 'Steer one worker or several at once, or report back to prime.'],
    ['status', 'See every worker, and collect messages not yet delivered on a tool result.'],
    ['finish', 'Hand the worker result back to prime and close that slot.']
  ];
  for (const [name, detail] of agentTools) {
    const row = el('div', 'tool is-static');
    const body = el('span');
    body.append(el('strong', '', name), el('em', '', () => t(detail)));
    row.append(body);
    tools.append(row);
  }
  tools.append(toolNames(['agents']));
  agents.append(tools);

  $('groups').replaceChildren(...permissionGroups, agents);
}

function capInput(cap: Capability): HTMLInputElement {
  return document.querySelector<HTMLInputElement>(`[data-cap="${cap}"]`)!;
}

/** Refreshes counts, the tri-state switches, and what read-only mode has locked. */
function paintGroups(): void {
  if (!state) return;
  const { readOnly } = state.config;
  const desktopSupported = state.platform?.desktopAutomation ?? true;

  for (const group of GROUPS) {
    const root = document.querySelector<HTMLElement>(`[data-group="${group.id}"]`)!;
    root.hidden = false;
    root.classList.toggle('is-open', openGroup === group.id);

    const names = [...new Set(group.caps.flatMap((cap) => capabilityTools(cap, state!.platform?.family)))].filter(name =>
      group.id !== 'desktop' || state!.config.mcp?.browserToolsEnabled !== false || !name.startsWith('browser_'));
    if (group.id === 'desktop' && state.platform?.family === 'linux' && state.config.ui.linuxDesktopEnabled === true) names.push('linux_observe', 'linux_act');
    if (group.id === 'desktop' && names.length > 0) names.push('exec');
    const namesRow = root.querySelector<HTMLElement>('.tool-names')!;
    if (Array.from(namesRow.children, child => child.textContent).join('\n') !== names.join('\n')) {
      namesRow.replaceChildren(...names.map(name => el('code', '', name)));
    }

    const usable = group.caps.filter((cap) => !(readOnly && WRITE_CAPABILITIES.includes(cap)) &&
      (desktopSupported || cap !== 'clipboardRead' && cap !== 'clipboardWrite'));
    const on = group.caps.filter((cap) => capInput(cap).checked);

    const box = root.querySelector<HTMLInputElement>('.group-box')!;
    box.checked = usable.length > 0 && usable.every((cap) => capInput(cap).checked);
    box.indeterminate = !box.checked && on.length > 0;
    box.disabled = usable.length === 0;

    ui(root.querySelector<HTMLElement>('.group-count')!, 'textContent', () => usable.length === 0
        ? t("off in read-only mode")
        : on.length === 0
          ? t('off')
          : on.length === group.caps.length
            ? tn('{0} permission', '{0} permissions', on.length)
            : tn("{0} of {1} permission", "{0} of {1} permissions", group.caps.length, [on.length, group.caps.length]));

    root.classList.toggle('is-on', on.length > 0);
    root.classList.toggle('is-locked', usable.length === 0);
  }

  for (const cap of WRITE_CAPABILITIES) capInput(cap).disabled = readOnly;
  for (const cap of ['clipboardRead', 'clipboardWrite'] as const) {
    capInput(cap).disabled = !desktopSupported || (readOnly && WRITE_CAPABILITIES.includes(cap));
  }

  // The feature group. apply() already passed its switch through the
  // focused/dirty-field guard. Recopying state here undid that protection and visibly
  // flipped a user's just-clicked toggle back when an unsolicited stale state push
  // arrived before save completed, so this only reads them.
  for (const [id, onText] of [['agents', 'on']] as Array<[string, string]>) {
    const root = document.querySelector<HTMLElement>(`[data-group="${id}"]`);
    if (!root) continue;
    const box = root.querySelector<HTMLInputElement>('.sw input')!;
    root.classList.toggle('is-open', openGroup === id);
    root.classList.toggle('is-on', box.checked);
    ui(root.querySelector<HTMLElement>('.group-count')!, 'textContent', () => t(box.checked ? onText : 'off'));
  }
}

function paintDesktopAccess(next: AppState): void {
  const box = $('desktopAccess');
  const access = next.desktopAccess;
  const needsScreen = next.config.capabilities.screen;
  const needsAccessibility = next.config.capabilities.control && !next.config.readOnly;
  if (next.platform?.family !== 'macos' || (!needsScreen && !needsAccessibility) || !access) {
    box.hidden = true;
    return;
  }

  const missing: string[] = [];
  if (needsScreen && access.screen !== 'granted') missing.push(t("Screen Recording: {0}", [access.screen]));
  if (needsAccessibility && access.accessibility !== 'granted') {
    missing.push(t("Accessibility: {0}", [access.accessibility]));
  }
  box.hidden = missing.length === 0;
  if (box.hidden) return;

  const problem = desktopAccessProblem(next);
  const stale = problem?.stale === true;
  // Repair resets only this app's own entry and asks again, so it is safe whether or not an
  // earlier grant is remembered; the first version that remembers grants knows of none.
  const repairable = problem?.missing === true;
  ui($('desktopAccessTitle'), 'textContent', () => t("Desktop access needs attention"));
  ui($('desktopAccessDetail'), 'textContent', () => t("{0}. These are live verdicts from the native backend executing inside Chat On Steroids. ", [missing.join(' · ')]) +
    (stale
      ? t("macOS still shows Chat On Steroids as allowed, but that permission belongs to an earlier version: without a developer signature, every update is a new app to macOS. Choose Repair permissions, allow it when macOS asks, then fully quit and reopen the app.")
      : repairable
        ? t("Choose Repair permissions and allow it when macOS asks, then fully quit and reopen the app. Repair also fixes a permission that System Settings shows as allowed but that no longer applies after an update.")
        : t("Grant the missing macOS permission, then fully quit and reopen the app.")));
  $<HTMLButtonElement>('repairDesktopAccess').hidden = !repairable;
  $<HTMLButtonElement>('openDesktopScreen').hidden =
    !needsScreen || access.screen === 'granted';
  $<HTMLButtonElement>('openDesktopAccessibility').hidden =
    !needsAccessibility || access.accessibility === 'granted';
  // Repair asks for Accessibility again itself; a second request button would only compete with it.
  $<HTMLButtonElement>('requestDesktopAccessibility').hidden =
    !needsAccessibility || access.accessibility === 'granted' || repairable;
}

/**
 * How many MCP tools this app can expose in total, across both connectors.
 *
 * Taken from the surfaces the main process reports rather than recomputed from the
 * checkboxes, so this number cannot drift away from what the servers actually register.
 */
function toolsOn(next: AppState): number {
  return next.status.surfaces
    .filter((surface) => surface.available)
    .reduce((sum, surface) => sum + surface.tools.length, 0);
}

// ------------------------------------------------------------------ save

// A settings save is a full snapshot, even though the main process applies it as a patch.
// Capture each requested snapshot immediately, but derive it from the latest *requested* state
// rather than only the latest acknowledged state. Then serialize IPC delivery. This handles both
// halves of the race: a later save cannot inherit stale readOnly/theme, and the first save's reply
// cannot repaint a control before the later save has captured what the user changed there.
let settingsSaveQueue: Promise<void> = Promise.resolve();
let requestedSettings: SettingsPatch | null = null;
// Repeated choices are distinct edits: an older refusal must not undo the newest toggle.
let browserMcpEditSequence = 0;
// A locally refused edit never supersedes a pending save for rollback purposes.
let browserMcpQueuedEditSequence = 0;

/** Resolves true once main saved the form, false when nothing was saved (an invalid field, a refusal). */
function save(over: { readOnly?: boolean; theme?: ThemeChoice; appearance?: AppearanceSettings; browserMcpEdit?: number } = {}): Promise<boolean> {
  if (applying || !state) return Promise.resolve(false);

  const previous: AppState['config'] = requestedSettings
    ? { ...state.config, ...requestedSettings }
    : state.config;
  const commandAllowlist = readCommandAllowlist();
  if (!commandAllowlist) return Promise.resolve(false);
  const capabilities = { ...previous.capabilities };
  for (const input of document.querySelectorAll<HTMLInputElement>('[data-cap]')) {
    const capability = input.dataset.cap as Capability;
    // Unsupported hosts hide Desktop automation while preserving any choices stored in this
    // config. A hidden disabled checkbox is presentation,
    // not a user edit: copying its forced-false value into every unrelated settings save
    // would erase those choices merely because the config was opened on another OS.
    if (!(state.platform?.desktopAutomation ?? true) && DESKTOP_CAPABILITIES.includes(capability) && capability !== 'screen' && capability !== 'control') continue;
    capabilities[capability] = input.checked;
  }
  const readOnly = over.readOnly ?? previous.readOnly;
  const chatPatch = chatSettingsPatch(previous);
  const selectedBridgePort = $<HTMLSelectElement>('browserBridgePort').value;
  const patch: SettingsPatch = {
    connectorSuffix: connectorSuffixDraft(previous),
    capabilities,
    readOnly,
    commandAllowlist,
    tunnel: {
      profileId: previous.tunnel.profileId,
      profileEpoch: previous.tunnel.profileEpoch,
      kind: $<HTMLSelectElement>('tunnelKind').value as 'openai' | 'cloudflared' | 'manual',
      tunnelId: $<HTMLInputElement>('tunnelId').value.trim(),
      desktopTunnelId: $<HTMLInputElement>('desktopTunnelId').value.trim(),
      pluginsTunnelId: previous.tunnel.pluginsTunnelId ?? '',
      binaryPath: $<HTMLInputElement>('binaryPath').value.trim()
    },
    ui: {
      ...previous.ui,
      defaultChatModel: $<HTMLSelectElement>('defaultChatModel').value || undefined,
      defaultChatReasoning: ($<HTMLSelectElement>('defaultChatReasoning').value || undefined) as Config['ui']['defaultChatReasoning'],
      chatBrowser: $<HTMLSelectElement>('chatBrowser').value as ChatBrowser,
      chromeProfile: $<HTMLSelectElement>('chromeProfile').value || null,
      cosBrowserMinimize: $<HTMLSelectElement>('cosBrowserMinimize').value === 'tray' ? 'tray' : 'taskbar',
      desktopAsk: ($<HTMLSelectElement>('desktopAsk').value || 'off') as NonNullable<Config['ui']['desktopAsk']>,
      desktopUnattributed: $<HTMLInputElement>('desktopUnattributed').checked,
      linuxDesktopEnabled: $<HTMLInputElement>('linuxDesktopEnabled').checked,
      finishTool: $<HTMLInputElement>('finishTool').checked,
      finishHoldOnStop: $<HTMLInputElement>('finishHoldOnStop').checked,
      planBackend: $<HTMLSelectElement>('planBackend').value as 'chatgpt' | 'api',
      finishLeadMinutes: Number($<HTMLSelectElement>('finishLeadMinutes').value),
      rotateTurnMinutes: Number($<HTMLSelectElement>('rotateTurnMinutes').value),
      idlePageCloseMinutes: Number($<HTMLSelectElement>('idlePageCloseMinutes').value) || 0,
      rotateStopFallback: $<HTMLInputElement>('rotateStopFallback').checked,
      backgroundChats: $<HTMLInputElement>('backgroundChats').checked,
      backgroundPlacement: $<HTMLSelectElement>('backgroundPlacement').value === 'group' ? 'group' : 'window',
      followUp: $<HTMLSelectElement>('followUp').value === 'queue' ? 'queue' : 'steer',
      enterSends: $<HTMLSelectElement>('enterSends').value !== 'modifier',
      browserBridgePort: (selectedBridgePort === 'auto' ? 'auto' : Number(selectedBridgePort)) as BrowserBridgePort,
      autoContinue: $<HTMLInputElement>('autoContinue').checked,
      browserOnly: $<HTMLInputElement>('browserOnly').checked,
      autoRefreshPlugins: $<HTMLInputElement>('autoRefreshPlugins').checked,
      autoSelectSkills: $<HTMLInputElement>('autoSelectSkills').checked,
      autoConnect: $<HTMLInputElement>('autoConnect').checked,
      startAtLogin: $<HTMLInputElement>('startAtLogin').checked,
      turnNotifications: $<HTMLInputElement>('turnNotifications').checked,
      sounds: $<HTMLInputElement>('soundCues').checked,
      localAppUsage: $<HTMLInputElement>('localAppUsage').checked,
      composerUsageChip: $<HTMLInputElement>('composerUsageChip').checked,
      keepAwake: $<HTMLSelectElement>('keepAwake').value !== 'off',
      keepScreenAwake: $<HTMLSelectElement>('keepAwake').value === 'screen',
      minimizeToTray: $<HTMLInputElement>('minimizeToTray').checked,
      showTrayIcon: $<HTMLInputElement>('showTrayIcon').checked,
      developerMode: $<HTMLInputElement>('developerMode').checked,
      playfulStatus: $<HTMLInputElement>('playfulStatus').checked,
      playfulContinue: $<HTMLInputElement>('playfulContinue').checked,
      announceTurns: $<HTMLInputElement>('announceTurns').checked,
      customContinue: $<HTMLTextAreaElement>('customContinue').value.trim() || undefined,
      chatPersonality: chatStyleDraft('chatPersonality', DEFAULT_CHAT_PERSONALITY),
      chatWritingStyle: chatStyleDraft('chatWritingStyle', DEFAULT_CHAT_WRITING_STYLE),
      sendCheckUrl: sendCheckDraft(previous),
      followOutput: $<HTMLInputElement>('followOutput').checked,
      showMessageTimes: $<HTMLInputElement>('showMessageTimes').checked,
      mentionCore: $<HTMLInputElement>('mentionCore').checked,
      mentionPlugins: $<HTMLInputElement>('mentionPlugins').checked,
      privacyScreenshots: $<HTMLInputElement>('privacyScreenshots').checked,
      phonePush: readPhonePush(previous.ui.phonePush),
      secretsShield: $<HTMLInputElement>('secretsShield').checked,
      theme: over.theme ?? previous.ui.theme,
      appearance: over.appearance ?? previous.ui.appearance
    },
    controlApi: { enabled: $<HTMLInputElement>('controlApiEnabled').checked, allowActions: $<HTMLInputElement>('controlApiAllowActions').checked },
    projects: { codeCheckpoints: $<HTMLInputElement>('codeCheckpoints').checked },
    ...chatPatch,
    // After the chat patch, which still carries the stored mcp settings it no longer edits.
    mcp: {
      instructions: previous.mcp?.instructions ?? '',
      persistentUrls: $<HTMLInputElement>('mcpPersistentUrls').checked,
      suppressUnattributedNotices: $<HTMLInputElement>('mcpSuppressUnattributedNotices').checked,
      browserToolsEnabled: $<HTMLInputElement>('browserMcpTools').checked
    }
  };
  requestedSettings = patch;
  if (over.browserMcpEdit !== undefined) browserMcpQueuedEditSequence = over.browserMcpEdit;
  const browserMcpEdit = browserMcpQueuedEditSequence;

  const work = settingsSaveQueue.then(
    () => saveSnapshot(patch, previous, browserMcpEdit),
    () => saveSnapshot(patch, previous, browserMcpEdit)
  );
  settingsSaveQueue = work.then(
    () => undefined,
    () => undefined
  );
  return work;
}

async function saveSnapshot(patch: SettingsPatch, previous: AppState['config'], browserMcpEdit: number): Promise<boolean> {
  const toolSurfaceChanged =
    previous.multiAgent.enabled !== patch.multiAgent.enabled ||
    (previous.mcp?.browserToolsEnabled !== false) !== (patch.mcp?.browserToolsEnabled !== false) ||
    (Object.keys(patch.capabilities) as Capability[]).some((cap) => {
      const before = previous.capabilities[cap] && !(previous.readOnly && WRITE_CAPABILITIES.includes(cap));
      const after = patch.capabilities[cap] && !(patch.readOnly && WRITE_CAPABILITIES.includes(cap));
      return before !== after;
    });
  const base: SettingsPatch = {
    connectorSuffix: previous.connectorSuffix ?? '',
    capabilities: previous.capabilities,
    readOnly: previous.readOnly,
    commandAllowlist: previous.commandAllowlist,
    tunnel: previous.tunnel,
    ui: previous.ui,
    sessions: previous.sessions,
    compaction: previous.compaction,
    mcp: previous.mcp ?? { instructions: '', persistentUrls: false },
    controlApi: previous.controlApi ?? { enabled: false, allowActions: false },
    projects: previous.projects ?? { codeCheckpoints: false },
    multiAgent: previous.multiAgent,
    goal: previous.goal
  };
  const next = await run(api.saveSettings(patch, base));
  // Retire this request before repaint, while a newer queued preference still wins.
  if (requestedSettings === patch) requestedSettings = null;
  if (next) {
    apply(next);
    if (previous.multiAgent.enabled && !patch.multiAgent.enabled) {
      // A cached snapshot keeps offering the `agents` tool until the connector is
      // reloaded. Say so plainly rather than letting it look sticky.
      toast(t("Multi-agent off. Refresh the Core plugin in ChatGPT (then start a new chat) to drop the agents tool."));
    } else if (toolSurfaceChanged) {
      toast(t("Tools changed. Start a new ChatGPT conversation to guarantee the new tool list is loaded."));
    }
    return true;
  } else {
    await refresh();
    // A rejected select remains focused. Restore it even though ordinary pushes protect dirty
    // controls, unless a later save explicitly requested a different port. Unchanged queued
    // snapshots keep their original base so main's three-way merge cannot retry this rejection.
    if (state && (!requestedSettings || requestedSettings.ui.browserBridgePort === patch.ui.browserBridgePort)) {
      $<HTMLSelectElement>('browserBridgePort').value = String(state.config.ui.browserBridgePort ?? 'auto');
    }
    // The same for the control API switches: a box that stayed ticked after a failed save would
    // send its value again with the next unrelated save, and grant what was never saved.
    if (state && (!requestedSettings || requestedSettings.controlApi?.allowActions === patch.controlApi?.allowActions)) {
      $<HTMLInputElement>('controlApiAllowActions').checked = state.config.controlApi?.allowActions === true;
    }
    if (state && (!requestedSettings || requestedSettings.controlApi?.enabled === patch.controlApi?.enabled)) {
      $<HTMLInputElement>('controlApiEnabled').checked = state.config.controlApi?.enabled === true;
    }
    // And for replies from Telegram, which let the phone message a chat: a box shown off while the saved
    // value is still on would misstate it (CodeRabbit on #1990).
    if (state && (!requestedSettings || requestedSettings.ui.phonePush?.telegramSteer === patch.ui.phonePush?.telegramSteer)) {
      $<HTMLInputElement>('telegramSteer').checked = state.config.ui.phonePush?.telegramSteer === true;
    }
    // And for desktop control without a known chat (CodeRabbit on #1938): a box shown off while the
    // saved value is still on would misstate what the desktop tools allow.
    if (state && (!requestedSettings || requestedSettings.ui.desktopUnattributed === patch.ui.desktopUnattributed)) {
      $<HTMLInputElement>('desktopUnattributed').checked = state.config.ui.desktopUnattributed === true;
    }
    if (state && (!requestedSettings || requestedSettings.ui.linuxDesktopEnabled === patch.ui.linuxDesktopEnabled)) {
      $<HTMLInputElement>('linuxDesktopEnabled').checked = state.config.ui.linuxDesktopEnabled === true;
    }
    // A focused checkbox must roll back too, unless a newer save still owns the choice.
    if (state && !requestedSettings) {
      $<HTMLInputElement>('showTrayIcon').checked = state.config.ui.showTrayIcon !== false;
    }
    // And the usage chip: a keyboard user's ticked box stays focused through the refresh, and left on it would show a
    // chip that is off and be sent again by the next unrelated save.
    if (state && (!requestedSettings || requestedSettings.ui.composerUsageChip === patch.ui.composerUsageChip)) {
      $<HTMLInputElement>('composerUsageChip').checked = state.config.ui.composerUsageChip === true;
    }
    // And message times: a switch left on after a failed save would show what the setting hides.
    if (state && (!requestedSettings || requestedSettings.ui.showMessageTimes === patch.ui.showMessageTimes)) {
      $<HTMLInputElement>('showMessageTimes').checked = state.config.ui.showMessageTimes === true;
    }
    if (state && (!requestedSettings || requestedSettings.projects?.codeCheckpoints === patch.projects?.codeCheckpoints)) {
      $<HTMLInputElement>('codeCheckpoints').checked = state.config.projects?.codeCheckpoints === true;
    }
    if (state && (!requestedSettings || requestedSettings.mcp?.suppressUnattributedNotices === patch.mcp?.suppressUnattributedNotices)) {
      $<HTMLInputElement>('mcpSuppressUnattributedNotices').checked = state.config.mcp?.suppressUnattributedNotices === true;
    }
    if (state && browserMcpEdit === browserMcpQueuedEditSequence) {
      $<HTMLInputElement>('browserMcpTools').checked = state.config.mcp?.browserToolsEnabled !== false;
    }
    // And the idle page closer: a select left on Off after a failed save would show Off while pages still close.
    if (state && (!requestedSettings || requestedSettings.ui.idlePageCloseMinutes === patch.ui.idlePageCloseMinutes)) {
      $<HTMLSelectElement>('idlePageCloseMinutes').value = String(state.config.ui.idlePageCloseMinutes ?? 0);
    }
    // And the secrets shield: an unticked switch left by a refused save must not turn it off later.
    if (state && (!requestedSettings || requestedSettings.ui.secretsShield === patch.ui.secretsShield)) {
      $<HTMLInputElement>('secretsShield').checked = state.config.ui.secretsShield !== false;
    }
    return false;
  }
}

// ---------------------------------------------------------------- helpers

const STATUS_TEXT: Record<AppState['status']['state'], string> = {
  disconnected: "Not connected",
  disconnecting: "Disconnecting",
  'starting-server': "Starting",
  'connecting-tunnel': "Connecting",
  connected: "Connected",
  offline: "No internet",
  'auth-failed': "Sign-in failed",
  'tunnel-unavailable': "Tunnel unavailable"
};

/** The connection's one-line name; an outage of OpenAI's tunnel service is not "No internet". */
function statusText(status: AppState['status']): string {
  return status.state === 'offline' && status.offlineCause === 'service' ? "OpenAI outage" : STATUS_TEXT[status.state];
}

const METHOD_HINT: Record<string, string> = {
  openai:
    "ChatGPT reaches this computer through an OpenAI tunnel. Nothing is exposed to the open internet.",
  cloudflared:
    "Creates a temporary public https address with Cloudflare. The address changes on every restart.",
  manual: "This app only listens on localhost. You are responsible for exposing it."
};

/** Tunnel uptime: "45s", "4m 5s", "6h 12m", "3d 4h", never hundreds of hours. */
function duration(seconds: number | null): string {
  return seconds === null ? '—' : elapsedDurationText(seconds, 2);
}

/**
 * True while the bridge is up and Disconnect is the meaningful action. Offline
 * counts: the tunnel is still alive and retrying, it just cannot reach OpenAI.
 */
function isRunning(value: AppState['status']['state']): boolean {
  return (
    value === 'connected' ||
    value === 'offline' ||
    value === 'starting-server' ||
    value === 'connecting-tunnel'
  );
}

interface SetupConnectionValues { tunnelId: string; hasApiKey: boolean }

/** What still has to happen before connecting can work, in the order of the wizard. */
/** A step's number as the rail shows it, so hints stay right when a step is added. */
function setupStepNumber(step: string): number {
  return [...document.querySelectorAll<HTMLElement>('.setup-rail [data-rail-step]')].findIndex(button => button.dataset.railStep === step) + 1;
}

function missingStep(
  next: AppState,
  values: SetupConnectionValues = { tunnelId: next.config.tunnel.tunnelId, hasApiKey: next.hasApiKey }
): { step: string; text: string } | null {
  const { config } = next;
  // This is the same capability rule as the main-process admission gate. Desktop and
  // clipboard may legitimately be rootless; enabling one must not hide a root still needed
  // by an effective file/patch/command capability on Core.
  if (config.roots.length === 0 && requiresApprovedFilesystemRoot(config)) {
    return { step: 'folder', text: t("Choose a folder to share — step {0}.", [setupStepNumber('folder')]) };
  }
  if (config.tunnel.kind === 'openai') {
    if (!TUNNEL_ID_PATTERN.test(values.tunnelId)) {
      return { step: 'tunnel', text: t("Create a tunnel and paste its ID — step {0}.", [setupStepNumber('tunnel')]) };
    }
    if (!(next.secureStorage?.available ?? true) && !values.hasApiKey) {
      return { step: 'key', text: next.secureStorage?.detail ?? t("Secure credential storage is unavailable.") };
    }
    if (!values.hasApiKey) {
      return { step: 'key', text: t("Add a restricted API key — step {0}.", [setupStepNumber('key')]) };
    }
  } else if (!next.resolvedBinary && config.tunnel.kind === 'cloudflared') {
    return { step: 'connect', text: t("cloudflared was not found on this computer.") };
  }
  return null;
}

/** Setup's three access choices, and `custom` for any other mix saved in Workspace. */
type AccessLevel = 'full' | 'files' | 'read' | 'custom';
const FILES_AND_TERMINAL = CAPABILITIES.filter(cap => !DESKTOP_CAPABILITIES.includes(cap));

/** The Desktop permissions this host can grant: browser control everywhere, the rest only with a native backend. */
function hostDesktopCapabilities(next: AppState): Capability[] {
  const native = next.platform?.desktopAutomation ?? true;
  return DESKTOP_CAPABILITIES.filter(cap => native || cap === 'screen' || cap === 'control');
}

/** What the saved permissions amount to, in Setup's terms. */
function accessLevel(next: AppState): AccessLevel {
  const { config } = next;
  if (config.readOnly) return 'read';
  if (!FILES_AND_TERMINAL.every(cap => config.capabilities[cap])) return 'custom';
  const desktop = hostDesktopCapabilities(next);
  if (desktop.every(cap => config.capabilities[cap])) return 'full';
  return desktop.some(cap => config.capabilities[cap]) ? 'custom' : 'files';
}

/**
 * Whether ChatGPT can do the work the app is for: edit files and run commands. Read-only, or a mix
 * without them, connects and lists tools all the same, so nothing else would say why every edit fails.
 */
function accessWorks(next: AppState): boolean {
  const { config } = next;
  return !config.readOnly && config.capabilities.create && config.capabilities.edit && config.capabilities.command;
}

/** Sets the permission switches to one of Setup's choices and saves them with read-only. */
function chooseAccess(level: Exclude<AccessLevel, 'custom'>): void {
  if (!state) return;
  // Read-only keeps the switches as they are, so choosing again restores the same mix.
  if (level !== 'read') {
    const desktop = hostDesktopCapabilities(state);
    for (const cap of FILES_AND_TERMINAL) capInput(cap).checked = true;
    for (const cap of DESKTOP_CAPABILITIES) capInput(cap).checked = level === 'full' && desktop.includes(cap);
  }
  void save({ readOnly: level === 'read' });
}

/** The access step: which choice is on, and the one line that matters for it. */
function paintAccess(next: AppState): void {
  const level = accessLevel(next);
  for (const option of document.querySelectorAll<HTMLButtonElement>('[data-access]')) {
    const on = option.dataset.access === level;
    option.setAttribute('aria-checked', String(on));
    // One stop in the radio group: the chosen card, else the first.
    option.tabIndex = on || (level === 'custom' && option.dataset.access === 'full') ? 0 : -1;
  }
  $('accessRecovered').hidden = !next.settingsRecovered;
  const access = next.desktopAccess;
  const macConsent = next.platform?.family === 'macos' && level === 'full' && !!access &&
    (access.screen !== 'granted' || access.accessibility !== 'granted');
  const note = $('accessNote');
  const text = () => level === 'read'
    ? t("ChatGPT can only read files. Choose another option so it can edit files and run commands.")
    : level === 'custom'
      ? accessWorks(next)
        ? t("Custom permissions, set in Workspace.")
        : t("These permissions keep ChatGPT from editing files or running commands. Choose an option above, or change them in Workspace.")
      : macConsent
        ? t("On macOS, desktop control also needs Screen Recording and Accessibility in System Settings.")
        : '';
  // Full access and Files and terminal need no words: the chosen card says it.
  note.hidden = text() === '';
  note.classList.toggle('is-warn', !accessWorks(next) || macConsent);
  ui(note, 'textContent', text);
}

/**
 * Readiness for a click the user can make now, including a Tunnel ID or API key still typed into
 * Setup. Persisted state stays authoritative everywhere else; this only keeps Connect enabled so
 * the click itself can store those drafts (see `persistSetupDraftsForConnection`). Adapted from
 * @Haz4rdovisk's #345: before, typing both and clicking Connect did nothing, because the values
 * were only stored on blur and the button was still disabled when the click landed.
 */
function currentSetupMissingStep(next: AppState): { step: string; text: string } | null {
  const key = $<HTMLInputElement>('apiKey');
  return missingStep(next, {
    tunnelId: $<HTMLInputElement>('tunnelId').value.trim(),
    hasApiKey: next.hasApiKey || (next.secureStorage?.available !== false && key.value !== '')
  });
}

/**
 * This computer's connector name suffix as typed, checked here so one invalid character cannot
 * reject the whole settings save it rides in. Invalid keeps the saved value and says why.
 */
function connectorSuffixValid(): string | null {
  const input = $<HTMLInputElement>('connectorSuffix');
  const value = input.value.trim().replace(/\s+/g, ' ');
  const valid = value.length <= CONNECTOR_SUFFIX_MAX && CONNECTOR_SUFFIX_PATTERN.test(value);
  input.setAttribute('aria-invalid', String(!valid));
  $('connectorSuffixError').hidden = valid;
  return valid ? value : null;
}
/** #1856: the built-in text is saved as absent, so a later release's wording reaches it; empty leaves the part out. */
function chatStyleDraft(id: 'chatPersonality' | 'chatWritingStyle', fallback: string): string | undefined {
  const value = $<HTMLTextAreaElement>(id).value.trim();
  return value === fallback.trim() ? undefined : value;
}
/** #1794: the send check's address as typed, '' when empty (off), or null when not on this computer. */
function sendCheckValid(): string | null {
  const input = $<HTMLInputElement>('sendCheckUrl');
  const value = input.value.trim();
  const valid = value === '' ? '' : sendCheckUrl(value);
  input.setAttribute('aria-invalid', String(valid === null));
  $('sendCheckUrlError').hidden = valid !== null;
  return valid;
}
/** An address that is not on this computer is never saved; the saved one stays until it is fixed. */
function sendCheckDraft(previous: Config): string | undefined {
  const valid = sendCheckValid();
  return valid === null ? previous.ui.sendCheckUrl : valid || undefined;
}
function connectorSuffixDraft(previous: Config): string {
  return connectorSuffixValid() ?? previous.connectorSuffix ?? '';
}

interface RootRenameState {
  targetName: string;
  targetPath: string;
  draft: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectionDirection: 'forward' | 'backward' | 'none' | null;
  focused: boolean;
  committing: boolean;
}

let rootRename: RootRenameState | null = null;
let repaintingRoots = false;

/**
 * The rename editor is transient DOM, but the draft is user state. Whole-state pushes repaint
 * the folder list, so capture that state before the old input is detached and recreate the
 * editor only while the exact authoritative root still exists unchanged.
 */
function captureRootRenameInput(input: HTMLInputElement, rename: RootRenameState): void {
  if (rootRename !== rename) return;
  rename.draft = input.value;
  rename.focused = document.activeElement === input;
  if (rename.focused) {
    rename.selectionStart = input.selectionStart;
    rename.selectionEnd = input.selectionEnd;
    rename.selectionDirection = input.selectionDirection;
  }
}

function cancelRootRename(): void {
  rootRename = null;
  if (state) paintRoots(state.config.roots);
}

async function commitRootRename(input: HTMLInputElement, rename: RootRenameState): Promise<void> {
  if (rootRename !== rename || rename.committing) return;
  captureRootRenameInput(input, rename);
  const nextName = rename.draft.trim().toLowerCase();
  if (!nextName || nextName === rename.targetName) {
    cancelRootRename();
    return;
  }

  rename.committing = true;
  input.disabled = true;
  const result = await run(api.renameRoot(rename.targetName, nextName));
  // An authoritative state push can remove or rename the target while IPC is in flight. Never
  // resurrect that cancelled editor when this older request finishes.
  if (rootRename !== rename) return;
  if (result) {
    rootRename = null;
    apply(result);
    return;
  }

  // Failure is retryable user input, not a reason to throw the draft away.
  rename.committing = false;
  paintRoots(state?.config.roots ?? []);
}

function rootRow(root: AppState['config']['roots'][number]): HTMLElement {
  const row = el('div', 'root');
  const renameState =
    rootRename?.targetName === root.name && rootRename.targetPath === root.path ? rootRename : null;
  const name = el('b', '', `/${root.name}`);
  let label: HTMLElement = name;

  if (renameState) {
    const input = document.createElement('input');
    input.className = 'root-rename';
    input.value = renameState.draft;
    input.maxLength = 32;
    input.disabled = renameState.committing;
    ui(input, 'aria-label', () => t("Rename /{0}", [root.name]));
    input.addEventListener('input', () => captureRootRenameInput(input, renameState));
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void commitRootRename(input, renameState);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        cancelRootRename();
      }
    });
    input.addEventListener('blur', () => {
      // replaceChildren() may itself blur the old node in a real browser. paintRoots already
      // captured its draft/focus/caret immediately before detaching it, so treating that blur
      // as user intent would both lose focus restoration and accidentally commit on a status push.
      if (repaintingRoots) return;
      captureRootRenameInput(input, renameState);
      void commitRootRename(input, renameState);
    });
    label = input;
  }

  const rename = document.createElement('button');
  rename.className = 'btn';
  rename.type = 'button';
  ui(rename, 'title', () => t("Rename /{0}", [root.name]));
  rename.append(icon('i-pencil'));
  rename.addEventListener('click', () => {
    rootRename = {
      targetName: root.name,
      targetPath: root.path,
      draft: root.name,
      selectionStart: 0,
      selectionEnd: root.name.length,
      selectionDirection: 'none',
      focused: true,
      committing: false
    };
    paintRoots(state?.config.roots ?? []);
  });

  const remove = document.createElement('button');
  remove.className = 'btn';
  remove.type = 'button';
  ui(remove, 'title', () => t("Stop sharing /{0}", [root.name]));
  remove.append(icon('i-trash'));
  remove.addEventListener('click', async () => {
    const result = await run(api.removeRoot(root.name));
    if (result) apply(result);
  });
  const path = el('span', '', root.path);
  path.title = root.path;
  row.append(icon('i-folder'), label, path, rename, remove);
  return row;
}

function paintRoots(roots: AppState['config']['roots']): void {
  const active = document.querySelector<HTMLInputElement>('.root-rename');
  if (active && rootRename) captureRootRenameInput(active, rootRename);

  if (
    rootRename &&
    !roots.some((root) => root.name === rootRename!.targetName && root.path === rootRename!.targetPath)
  ) {
    rootRename = null;
  }

  repaintingRoots = true;
  try {
    $('rootList').replaceChildren(...roots.map(rootRow));
  } finally {
    repaintingRoots = false;
  }

  if (!rootRename?.focused) return;
  const input = document.querySelector<HTMLInputElement>('.root-rename');
  if (!input) return;
  input.focus();
  if (rootRename.selectionStart !== null && rootRename.selectionEnd !== null) {
    input.setSelectionRange(
      rootRename.selectionStart,
      rootRename.selectionEnd,
      rootRename.selectionDirection ?? undefined
    );
  }
}

// ----------------------------------------------------------------- render

/** How the one update sentence reads: nothing to do, something in progress, something wrong. */
type UpdateTone = 'ok' | 'work' | 'bad';

/** The update notification is news, and news is told once per window. */
let announced = false;

/**
 * Everything this window knows about being current, as one sentence and one tone.
 *
 * Two facts feed it and this owns neither: what the update service found (state.update, which
 * reports a `latest` only when it is genuinely newer, so nothing here compares versions), and
 * the last extension version observed by the bridge. A protocol mismatch can prevent presence,
 * so an observed older version remains actionable until a current companion reports in.
 *
 * Null is the one silence that is not an answer: GitHub has not replied yet in this run, so
 * "up to date" would be a claim nobody has checked. That is what `checkedAt` is for.
 *
 * `notice` is the narrower question of whether the header bar carries the sentence at all. That
 * bar is for what the user can act on - a version to fetch by hand, an extension to reload -
 * while the Activity line reports every state, including the good one.
 */
function updateSummary({ bridge, update, config, status }: AppState): { text: string; tone: UpdateTone; notice: boolean; extensionAction: string | null } | null {
  // Only an extension older than this app is the user's to fix. The other direction is an app
  // that has not caught up yet - normal while an update downloads - and telling that user to
  // load the bundled folder again would talk them into downgrading a working extension. The
  // app sentence already owns being behind.
  const stale =
    bridge.extensionVersion && isNewer(update.current, bridge.extensionVersion)
      ? bridge.extensionVersion
      : null;
  // A mismatched companion can fail the protocol gate before it becomes present.
  // Retain its last observed version until a matching companion actually reports in.
  const missing = !stale && bridge.running && !bridge.present && isRunning(status.state) && browserExtensionRequired(config);
  if (!stale && !missing && !update.latest && update.stage === 'idle' && !update.checkedAt && !update.notInstalled) return null;

  const lines: string[] = [];
  let tone: UpdateTone = 'work';
  // #1490: an installer that stopped silently left this start on the old version.
  if (update.notInstalled) {
    lines.push(t("Chat On Steroids {0} did not install; this is still {1}. Choose Install to try again; Windows may ask for permission.", [update.notInstalled, update.current]));
    tone = 'bad';
  }
  if (update.latest && !(update.notInstalled === update.latest && update.stage === 'ready')) {
    // `latest` set with a stage of `idle` is the deliberate case: a new version exists and this
    // installation - a Linux .deb, macOS, a development tree, an architecture with no artifact -
    // is not one the app can update by itself. That is when the button matters.
    lines.push(
      update.stage === 'checking'
        ? t("Checking for the latest update…")
        : update.stage === 'ready'
        ? t("Chat On Steroids {0} is downloaded and ready. Install it now, or it installs the next time you quit.", [update.latest])
        : update.stage === 'downloading'
          ? t("Chat On Steroids {0} is downloading. Keep working; you can install it when it lands.", [update.latest])
          : update.stage === 'failed'
            ? t("Chat On Steroids {0} could not be downloaded: {1}.", [update.latest, update.error ? updateErrorText(update.error) : t("the download stopped")])
            : t("Chat On Steroids {0} is out. This installation has to be updated by hand.", [update.latest])
    );
    if (update.stage === 'failed' || update.notInstalled) tone = 'bad';
  } else if (update.stage === 'failed') {
    lines.push(t("Could not check for a newer version: {0}.", [update.error ? updateErrorText(update.error) : t("the check stopped")]));
    tone = 'bad';
  } else if (update.stage === 'checking') {
    lines.push(t("Checking for a newer version…"));
  } else if (!stale && !missing && !update.notInstalled) {
    const extension = bridge.present && bridge.extensionVersion ? t(" · extension {0}", [bridge.extensionVersion]) : '';
    lines.push(t("Up to date! Chat On Steroids {0}{1}", [update.current, extension]));
    tone = 'ok';
  }
  if (stale) {
    // Firefox runs the add-on Mozilla signed and updates it itself; the app's folder is not what it loads.
    const firefox = bridge.extensionEngine === 'gecko' || (bridge.externalExtension?.engine === 'gecko' && bridge.externalExtension.version === stale);
    lines.push(
      t("Update your browser extension: {0} → {1}. ", [stale, update.current]) +
        (firefox
          ? t("Firefox updates the add-on by itself. To do it now, open about:addons in Firefox and choose Check for Updates, then refresh ChatGPT.")
          : t("Reload the extension from this app’s folder, then refresh ChatGPT."))
    );
    tone = 'bad';
  }
  if (missing) { lines.push(t("Browser extension not connected. Open ChatGPT and check the extension in Setup to load models and send messages.")); tone = 'bad'; }
  return { text: lines.join(' '), tone, notice: Boolean(update.latest || stale || missing), extensionAction: stale ? t("Update extension") : missing ? t("Check extension") : null };
}

/** The header bar, the Activity line and the one notification, from that single sentence. */
function paintUpdate(next: AppState): void {
  const summary = updateSummary(next);
  const notice = $('updateNotice');
  const line = $('updateLine');
  if (!summary) {
    notice.hidden = true;
    line.hidden = true;
    $('updateExtension').hidden = true;
    return;
  }
  const { update } = next;
  ui($('updateText'), 'textContent', () => updateSummary(next)?.text ?? '');
  $('updateExtension').hidden = !summary.extensionAction;
  ui($('updateExtension'), 'textContent', () => updateSummary(next)?.extensionAction ?? t("Update extension"));
  $<HTMLButtonElement>('updateGet').hidden = !update.latest || update.stage === 'checking' || update.stage === 'downloading' || update.stage === 'ready';
  // `ready` is the only state with a verified artifact on disk, and therefore the only one in
  // which pressing Install can do anything. Both buttons ask the same question of the same fact.
  const installable = update.stage === 'ready';
  $<HTMLButtonElement>('updateInstall').hidden = !installable;
  $<HTMLButtonElement>('installUpdate').hidden = !installable;
  notice.hidden = !summary.notice;
  ui(line, 'textContent', () => updateSummary(next)?.text ?? '');
  line.className = `upline${summary.tone === 'ok' ? ' is-ok' : summary.tone === 'bad' ? ' is-bad' : ''}`;
  line.hidden = false;
  // One notification per window, on the first answer that is an outcome rather than progress.
  // The Activity line keeps the sentence afterwards, so repeating it as a toast on every state
  // push would be the same news arriving over and over.
  if (!announced && update.stage !== 'checking' && update.stage !== 'downloading') {
    announced = true;
    toast(summary.text);
  }
}

function paintSetupProfiles(next: AppState): void {
  const tunnel = next.config.tunnel;
  const select = $<HTMLButtonElement>('setupProfile');
  const menu = $('setupProfileMenu');
  const profiles = [{ id: tunnel.profileId ?? 'default', name: tunnel.profileName ?? t('Default') }, ...(next.config.setupProfiles ?? [])];
  const signature = JSON.stringify(profiles);
  if (select.dataset.profiles !== signature) {
    menu.replaceChildren(...profiles.map(profile => {
      const row = el('div', 'setup-profile-option');
      const choose = document.createElement('button');
      choose.type = 'button'; choose.className = 'btn'; choose.textContent = profile.name;
      choose.translate = false;
      choose.dataset.profileId = profile.id;
      choose.setAttribute('aria-pressed', String(profile.id === (tunnel.profileId ?? 'default')));
      choose.addEventListener('click', () => void changeSetupProfile('select', profile.id));
      const remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'btn'; remove.dataset.removeProfileId = profile.id;
      ui(remove, 'title', () => t('Delete profile: {0}', [profile.name]));
      ui(remove, 'aria-label', () => t('Delete profile: {0}', [profile.name]));
      remove.append(icon('i-trash'));
      remove.addEventListener('click', () => void changeSetupProfile('remove', profile.id));
      row.append(choose, remove); return row;
    }));
    select.dataset.profiles = signature;
  }
  $('setupProfileCurrent').textContent = profiles[0]!.name;
  select.disabled = setupProfileBusy;
  for (const button of menu.querySelectorAll<HTMLButtonElement>('button')) {
    button.disabled = setupProfileBusy || (button.dataset.removeProfileId !== undefined && profiles.length === 1);
  }
  $<HTMLButtonElement>('setupProfileAdd').disabled = setupProfileBusy || profiles.length >= 12;
  $<HTMLInputElement>('setupProfileName').disabled = setupProfileBusy;
  for (const id of ['tunnelId', 'desktopTunnelId']) $<HTMLInputElement>(id).disabled = setupProfileBusy;
  $<HTMLInputElement>('apiKey').disabled = setupProfileBusy || next.secureStorage?.available === false;
  $<HTMLButtonElement>('removeApiKey').disabled = setupProfileBusy || next.secureStorage?.available === false;
}

async function changeSetupProfile(action: 'add' | 'select' | 'remove', id?: string): Promise<void> {
  if (!state || setupProfileBusy) return;
  const nameInput = $<HTMLInputElement>('setupProfileName');
  const name = nameInput.value.trim();
  if (action === 'add' && !name) { nameInput.focus(); return; }
  setupProfileBusy = true; paintSetupProfiles(state);
  try {
    await settingsSaveQueue;
    if (!(await setupKeySave)) return;
    const next = await run(action === 'add' ? api.addSetupProfile(name)
      : action === 'remove' ? api.removeSetupProfile(id!) : api.selectSetupProfile(id!));
    if (!next) return;
    requestedSettings = null;
    $<HTMLInputElement>('apiKey').value = '';
    if (action === 'add') {
      if (nameInput.value.trim() === name) nameInput.value = '';
      $<HTMLDialogElement>('setupProfileDialog').close();
    }
    $('setupProfileMenu').hidePopover();
    setupOpenStep = null;
    apply(next);
  } finally {
    setupProfileBusy = false;
    if (state) paintSetupProfiles(state);
  }
}
$('setupProfileAdd').addEventListener('click', () => {
  $<HTMLDialogElement>('setupProfileDialog').showModal();
  $('setupProfileName').focus();
});
$('setupProfileCancel').addEventListener('click', () => $<HTMLDialogElement>('setupProfileDialog').close());
$('setupProfileForm').addEventListener('submit', event => { event.preventDefault(); void changeSetupProfile('add'); });

function paintSetupFields(): void {
  for (const id of ['tunnelId', 'apiKey']) {
    const input = $<HTMLInputElement>(id);
    const stored = id === 'apiKey' && state?.hasApiKey === true;
    input.classList.toggle('is-empty', !stored && input.value.trim() === '');
    input.setAttribute('aria-required', String(!stored));
  }
  // The drafts in the fields, against the saved Plugins ID, so a shared ID shows while typing.
  const tunnel = {
    tunnelId: $<HTMLInputElement>('tunnelId').value,
    desktopTunnelId: $<HTMLInputElement>('desktopTunnelId').value,
    pluginsTunnelId: state?.config.tunnel.pluginsTunnelId ?? ''
  };
  paintSharedTunnel($('tunnelIdShared'), tunnel, 'core');
  paintSharedTunnel($('desktopTunnelIdShared'), tunnel, 'desktop');
  if (state) paintConnectButtons(state);
}

/** Connect is enabled from the persisted state or from valid drafts still in the fields. */
function paintConnectButtons(next: AppState): void {
  const running = isRunning(next.status.state), disconnecting = next.status.state === 'disconnecting';
  const missing = currentSetupMissingStep(next);
  for (const id of ['connectionPopoverToggle', 'wizConnect']) {
    const button = $<HTMLButtonElement>(id);
    button.disabled = disconnecting || (!running && missing !== null);
    button.title = !running && missing ? missing.text : '';
  }
}

/** How long Disconnecting stays on screen at least: often it is over before it could be read. */
const DISCONNECTING_MIN_MS = 1100;
let disconnectingSince = 0;
let disconnectingHold = 0;

/**
 * The status the window paints. A Disconnecting that ends sooner than DISCONNECTING_MIN_MS keeps
 * showing until then, and the real state is painted when the time is up. `state` always keeps the
 * real status: nothing but the painting waits.
 */
function shownStatus(status: AppState['status']): AppState['status'] {
  return disconnectingSince && status.state === 'disconnected' && Date.now() < disconnectingSince + DISCONNECTING_MIN_MS
    ? { ...status, state: 'disconnecting' } : status;
}

function presentedStatus(status: AppState['status']): AppState['status'] {
  if (status.state === 'disconnecting') {
    if (!disconnectingSince) disconnectingSince = Date.now();
    return status;
  }
  if (disconnectingSince) {
    const left = disconnectingSince + DISCONNECTING_MIN_MS - Date.now();
    if (left > 0 && status.state === 'disconnected') {
      window.clearTimeout(disconnectingHold);
      disconnectingHold = window.setTimeout(() => { if (state) apply(state); }, left);
      return { ...status, state: 'disconnecting' };
    }
    disconnectingSince = 0;
  }
  return status;
}

function apply(next: AppState): void {
  applyAppBrand(next.displayName ?? APP_DISPLAY_NAME);
  // An older key/status response must not restore a profile retired by a newer switch.
  if ((next.config.tunnel.profileEpoch ?? 0) < (state?.config.tunnel.profileEpoch ?? 0)) return;
  applyPluginsState(next);
  const previousState = state;
  state = next;
  applying = true;
  const { config } = next;
  const status = presentedStatus(next.status);

  const connected = status.state === 'connected';
  const offline = status.state === 'offline';
  const disconnecting = status.state === 'disconnecting';
  const busy = disconnecting || status.state === 'starting-server' || status.state === 'connecting-tunnel';
  const failed = status.state === 'auth-failed' || status.state === 'tunnel-unavailable';
  const running = isRunning(status.state);
  // The tunnel field is filled before Setup is judged: what is missing reads the fields, so that
  // drafts count, and on the first paint an unfilled field made a finished setup look unfinished.
  applyValue($<HTMLInputElement>('tunnelId'), config.tunnel.tunnelId, previousState?.config.tunnel.tunnelId);
  const missing = currentSetupMissingStep(next);

  // ---- theme
  const appearanceUi = requestedSettings?.ui ?? config.ui;
  appearance.apply(appearanceUi);

  // ---- the connection capsule: the one place connection lives (sidebar footer)
  // Connected, it is a quiet dot. Otherwise it opens to say what to do or what is happening: Connect,
  // Connecting…, or what went wrong. Its label keeps the last words while it closes, so the text
  // fades with the width instead of vanishing first.
  const connectionTone = connected ? 'is-connected' : offline ? 'is-offline' : busy ? 'is-busy' : failed ? 'is-error' : '';
  const sidebarConnection = $('sidebarConnection');
  const wasConnected = sidebarConnection.classList.contains('is-connected');
  // Disconnecting is work in progress like connecting: the capsule says so with the same light and sheen,
  // held on screen long enough to read (presentedStatus). The details stay calm (is-closing, no blink).
  const labelled = !connected;
  const capsuleTone = disconnecting ? 'is-closing' : connectionTone;
  // Open to open (Connect → Connecting…, → Failed), only the words change, and a width that comes from
  // text does not transition: measure it before and after and animate between the two. The capsule is
  // anchored right, so it grows to the left, and the new words fade in as it does.
  const wasLabelled = sidebarConnection.classList.contains('has-label');
  const label = $('sidebarConnectionLabel');
  const capsuleWords = (): string => disconnecting ? t('Disconnecting…') : busy ? t('Connecting…')
    // A failure says so in one short word; its reason is in the title and the details.
    : offline ? t(statusText(status)) : failed ? t('Failed') : t('Connect');
  // Connecting sends several updates with the same words: those change nothing, and a morph under way
  // keeps going. New words morph from what is on screen now, the width mid-way included.
  // Opening from the dot (Disconnecting…) morphs the same way, with no old words to fade.
  const wordsBefore = label.textContent;
  const opening = !wasLabelled && labelled && previousConnectionState !== null;
  let morph = labelled && (opening || (wasLabelled && capsuleWords() !== wordsBefore)) && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const capsuleBefore = sidebarConnection.getBoundingClientRect();
  const widthBefore = capsuleBefore.width;
  // The old words leave from exactly where they were: measured from the right edge, which stays put.
  const wordsRightBefore = capsuleBefore.right - label.getBoundingClientRect().right;
  const wasBusy = sidebarConnection.classList.contains('is-busy');
  // Closing to the dot is CSS's (the words leave first, then the width): a morph under way ends first.
  if (morph || !labelled) endCapsuleMorph();
  sidebarConnection.className = `sidebar-connection${disconnecting ? ' is-busy' : ''}${capsuleTone ? ` ${capsuleTone}` : ''}${labelled ? ' has-label' : ''}${capsuleMorph.length ? ' is-morphing' : ''}`;
  if (labelled) ui(label, 'textContent', capsuleWords);
  if (morph) {
    sidebarConnection.classList.add('is-morphing');
    // A narrow sidebar shows no words (container query): nothing to morph, the dot says it all.
    if (window.getComputedStyle(label.parentElement!).opacity === '0') { endCapsuleMorph(); morph = false; }
  }
  if (morph) {
    // One gesture: the capsule takes its new width while the words cross-fade at its centre. Centred,
    // longer words overflow the narrower start by half the difference on each side, which the padding
    // holds, so they are never cut and never wait; the old words leave from where they were.
    // The dot's column comes or goes with failures; it settles at once, so the width measured is the
    // final one and the morph alone moves it.
    const widthAfter = sidebarConnection.getBoundingClientRect().width;
    const easing = 'cubic-bezier(.22, 1, .36, 1)';
    // Inside a frame that clips at the capsule's edge: a shrinking capsule never shows words outside it.
    let ghost: HTMLElement | undefined;
    if (!opening) {
      ghost = sidebarConnection.appendChild(document.createElement('span'));
      ghost.className = 'sidebar-connection-ghost';
      ghost.setAttribute('aria-hidden', 'true');
      const ghostWords = ghost.appendChild(document.createElement('span'));
      if (wasBusy) ghostWords.className = 'is-busy';
      ghostWords.style.right = `${wordsRightBefore - sidebarConnection.clientLeft}px`;
      ghostWords.textContent = wordsBefore;
    }
    capsuleMorph = [
      // Shrinking, the width waits a beat so the old words are mostly gone before the edge reaches them.
      sidebarConnection.animate?.([{ width: `${widthBefore}px` }, { width: `${widthAfter}px` }],
        { duration: 320, delay: widthAfter < widthBefore ? 60 : 0, easing, fill: 'backwards' }),
      ghost?.animate?.([{ opacity: 1, filter: 'blur(0)' }, { opacity: 0, filter: 'blur(2px)' }], { duration: widthAfter < widthBefore ? 110 : 160, easing: 'ease-out', fill: 'forwards' }),
      // From the dot, the words emerge from the centre as the room opens (clipped just inside the border).
      label.animate?.([{ opacity: 0, filter: 'blur(2px)' }, { opacity: 1, filter: 'blur(0)' }], { duration: opening ? 300 : 260, delay: opening ? 20 : 60, easing, fill: 'backwards' })
    ].filter((animation): animation is Animation => !!animation);
    capsuleMorphGhost = ghost;
    const done = capsuleMorph;
    if (!done.length) endCapsuleMorph();
    else void Promise.all(done.map((animation) => animation.finished)).then(() => { if (capsuleMorph === done) endCapsuleMorph(); }, () => undefined);
  }
  // Connecting succeeded: one soft ring from the dot, the moment the capsule closes.
  if (connected && !wasConnected && previousConnectionState !== null && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    // It lands as the capsule draws in: a small overshoot, a green bloom, and the border answering once.
    sidebarConnection.querySelector('.sidebar-connection-dot')?.animate?.([
      { transform: 'scale(.4)', boxShadow: '0 0 0 0 color-mix(in srgb, var(--green) 60%, transparent)' },
      { transform: 'scale(1.25)', offset: .45 },
      { transform: 'scale(1)', boxShadow: '0 0 0 10px transparent' }
    ], { duration: 620, delay: 180, easing: 'cubic-bezier(.22, 1, .36, 1)', fill: 'backwards' });
    sidebarConnection.animate?.([
      { borderColor: 'color-mix(in srgb, var(--green) 70%, transparent)' }, { borderColor: 'var(--line)' }
    ], { duration: 900, easing: 'ease-out' });
  }
  if (previousConnectionState !== null && previousConnectionState !== status.state) {
    ui($('connectionAnnounce'), 'textContent', () => t(statusText(status)));
  }
  previousConnectionState = status.state;
  const connectionPopover = $('connectionPopover');
  connectionPopover.className = `connection-popover scroll${capsuleTone ? ` ${capsuleTone}` : ''}`;
  ui($('connectionPopoverTitle'), 'textContent', () => t(statusText(status)));

  const id = config.tunnel.tunnelId;
  ui($('headerSub'), 'textContent', () => config.tunnel.kind === 'openai'
      ? TUNNEL_ID_PATTERN.test(id)
        ? `${id.slice(0, 11)}…${id.slice(-4)}`
        : t("No tunnel yet")
      : (status.publicUrl ?? status.localUrl ?? config.tunnel.kind));

  const connectBtn = $<HTMLButtonElement>('connectionPopoverToggle');
  ui(connectBtn, 'textContent', () => disconnecting ? t('Disconnecting…') : running ? t("Disconnect") : t("Connect"));
  connectBtn.disabled = disconnecting || (!running && missing !== null);
  connectBtn.title = !running && missing ? missing.text : '';
  // One place per action: while the capsule itself says Connect or Disconnecting…, the details only
  // describe. The panel is anchored at its bottom, so it shrinks or grows from the top; a returning
  // action fades in.
  const connectActions = connectBtn.closest<HTMLElement>('.connection-popover-actions')!;
  const hideConnectActions = status.state === 'disconnected' || disconnecting;
  if (connectActions.hidden !== hideConnectActions) {
    const panel = $('connectionPopover');
    const animate = !panel.hidden && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const heightBefore = animate ? panel.getBoundingClientRect().height : 0;
    connectActions.hidden = hideConnectActions;
    if (animate) {
      const heightAfter = panel.getBoundingClientRect().height;
      if (Math.abs(heightAfter - heightBefore) > 1) {
        panel.animate?.([{ height: `${heightBefore}px`, overflow: 'hidden' }, { height: `${heightAfter}px`, overflow: 'hidden' }],
          { duration: 340, easing: 'cubic-bezier(.22, 1, .36, 1)' });
      }
      if (!hideConnectActions) connectActions.animate?.([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
        { duration: 260, delay: 120, easing: 'cubic-bezier(.22, 1, .36, 1)', fill: 'backwards' });
    }
  }

  // ---- out of date, app or extension
  paintUpdate(next);
  paintUpdateReadiness(next, updateAllError);
  paintPluginRefreshRecovery(next);
  paintPluginRefreshReminder(next.connectorSchemas ?? {}, next.confirmedConnectorSchemas ?? {});
  paintRecordingStorageNotice(next.recordingStorageFull === true);
  paintAutomaticPause(next.bridge.automaticPauseUntil ?? null);
  // A new size changes the "used of" line at once, not only when Settings opens again.
  if (previousState && previousState.config.sessions.storageLimitGiB !== next.config.sessions.storageLimitGiB) void paintRecordingStorageUsage();
  paintCredentialsNotice(next, api, apply);
  paintPluginRefreshOffer(next, api, apply);

  // ---- health numbers and facts
  paintClock();
  paintWhenShown($('facts'), () => $('facts').replaceChildren(...facts(next)));

  // ---- permissions
  $('readOnlyBtn').classList.toggle('is-on', config.readOnly);
  $('readOnlyBtn').setAttribute('aria-pressed', String(config.readOnly));
  // The lock reads like a state; the title says which way a click goes and what it changes.
  ui($('readOnlyBtn'), 'title', () => config.readOnly
    ? t('Read-only is on: ChatGPT can only look. Click to allow changes again.')
    : t('Switch to read-only: ChatGPT can still look at files and the screen, but can’t create, edit, move or delete files, run programs or control this computer.'));
  for (const input of document.querySelectorAll<HTMLInputElement>('[data-cap]')) {
    const cap = input.dataset.cap as Capability;
    const supported = (next.platform?.desktopAutomation ?? true) || !DESKTOP_CAPABILITIES.includes(cap) || cap === 'screen' || cap === 'control';
    applyChecked(input, supported && config.capabilities[cap], previousState?.config.capabilities[cap]);
  }
  applyChecked(
    $<HTMLInputElement>('homeMaEnabled'),
    config.multiAgent.enabled,
    previousState?.config.multiAgent.enabled
  );
  applyChecked(
    $<HTMLInputElement>('commandAllowlistEnabled'),
    config.commandAllowlist.enabled,
    previousState?.config.commandAllowlist.enabled
  );
  const previousCommandPolicyMode = previousState?.config.commandAllowlist.mode;
  const focusedCommandPolicyMode = (document.activeElement as HTMLElement | null)?.dataset.commandPolicyMode;
  if (!focusedCommandPolicyMode || previousCommandPolicyMode === undefined || focusedCommandPolicyMode === previousCommandPolicyMode) {
    paintCommandPolicyMode(config.commandAllowlist.mode);
  }
  applyValue(
    $<HTMLTextAreaElement>('commandAllowlistRules'),
    config.commandAllowlist.rules.join('\n'),
    previousState?.config.commandAllowlist.rules.join('\n')
  );
  readCommandAllowlist();
  paintGroups();
  paintDesktopAccess(next);
  paintDesktopAccessNotice(next, { repair: () => void repairDesktopAccess(), open: () => showTab('home') });

  // ---- folders
  paintRoots(config.roots);
  $('rootsEmpty').hidden = config.roots.length > 0;

  // ---- nav badge
  $('setupBadge').hidden = missing === null;

  // ---- wizard
  applyValue(
    $<HTMLSelectElement>('tunnelKind'),
    config.tunnel.kind,
    previousState?.config.tunnel.kind
  );
  ui($('methodHint'), 'textContent', () => t(METHOD_HINT[config.tunnel.kind] ?? ''));
  applyValue($<HTMLInputElement>('connectorSuffix'), config.connectorSuffix ?? '', previousState?.config.connectorSuffix ?? '');
  // A computer that has a name shows it, so the cards' suffixed names never come unexplained.
  if (config.connectorSuffix && !previousState?.config.connectorSuffix) $<HTMLDetailsElement>('connectorSuffixField').open = true;
  applyValue(
    $<HTMLInputElement>('desktopTunnelId'),
    config.tunnel.desktopTunnelId,
    previousState?.config.tunnel.desktopTunnelId
  );
  applyValue($<HTMLInputElement>('binaryPath'), config.tunnel.binaryPath, previousState?.config.tunnel.binaryPath);
  applyValue($<HTMLSelectElement>('chatBrowser'), config.ui.chatBrowser ?? 'chrome', previousState?.config.ui.chatBrowser ?? 'chrome');
  const chromeProfile = $<HTMLSelectElement>('chromeProfile');
  const savedChromeProfile = config.ui.chromeProfile ?? '';
  if (savedChromeProfile && !Array.from(chromeProfile.options).some(option => option.value === savedChromeProfile)) {
    appendChromeProfileOption(chromeProfile, savedChromeProfile);
  }
  applyValue(chromeProfile, savedChromeProfile, previousState?.config.ui.chromeProfile ?? '');
  const showChromeProfile = next.platform?.family === 'windows' && (config.ui.chatBrowser ?? 'chrome') === 'chrome';
  $('chromeProfileRow').hidden = !showChromeProfile;
  if (showChromeProfile && (previousState?.config.ui.chatBrowser ?? null) !== 'chrome') void refreshChromeProfileChoices();
  applyValue($<HTMLSelectElement>('cosBrowserMinimize'), config.ui.cosBrowserMinimize ?? 'taskbar', previousState?.config.ui.cosBrowserMinimize ?? 'taskbar');
  applyValue($<HTMLSelectElement>('desktopAsk'), config.ui.desktopAsk ?? 'off', previousState?.config.ui.desktopAsk ?? 'off');
  applyChecked($<HTMLInputElement>('desktopUnattributed'), config.ui.desktopUnattributed === true, previousState?.config.ui.desktopUnattributed === true);
  applyChecked($<HTMLInputElement>('linuxDesktopEnabled'), config.ui.linuxDesktopEnabled === true, previousState?.config.ui.linuxDesktopEnabled === true);
  // The optional native approval row is available on Linux too; the gate
  // stays disabled by default and conservatively asks when idle proof is absent.
  ($('desktopAsk').closest('.desktop-ask-row') as HTMLElement).hidden = !['macos', 'windows', 'linux'].includes(next.platform?.family ?? 'macos');
  ($('desktopUnattributed').closest('.desktop-unattributed-row') as HTMLElement).hidden = !['macos', 'windows', 'linux'].includes(next.platform?.family ?? 'macos');
  ($('linuxDesktopEnabled').closest('.linux-desktop-row') as HTMLElement).hidden = next.platform?.family !== 'linux';
  ($('linuxScreenshotConsent').closest('.linux-consent-row') as HTMLElement).hidden = next.platform?.family !== 'linux';
  $<HTMLButtonElement>('linuxScreenshotConsent').disabled = linuxScreenshotConsentBusy ||
    next.platform?.family !== 'linux' || config.ui.linuxDesktopEnabled !== true || config.capabilities.screen !== true;
  // Only the built-in browser has a window of the app's own to minimize.
  $('cosBrowserMinimizeRow').hidden = (config.ui.chatBrowser ?? 'chrome') !== 'cos';
  $<HTMLSelectElement>('planBackend').value = config.ui.planBackend ?? 'chatgpt';
  applyChecked($<HTMLInputElement>('finishTool'), config.ui.finishTool === true, previousState?.config.ui.finishTool);
  applyChecked($<HTMLInputElement>('finishHoldOnStop'), config.ui.finishHoldOnStop === true, previousState?.config.ui.finishHoldOnStop);
  applyValue($<HTMLSelectElement>('finishLeadMinutes'), String(config.ui.finishLeadMinutes ?? 5), String(previousState?.config.ui.finishLeadMinutes ?? 5));
  $<HTMLSelectElement>('finishLeadMinutes').disabled = config.ui.finishTool !== true;
  // A value the list does not offer (set in the config) gets its own option; without one the select
  // reads empty and the next save of any setting turned fresh turns Off (2.1.39 release round).
  const rotate = $<HTMLSelectElement>('rotateTurnMinutes');
  const rotateMinutes = String(config.ui.rotateTurnMinutes ?? 30);
  if (![...rotate.options].some(option => option.value === rotateMinutes)) {
    rotate.querySelector('option[data-configured]')?.remove();
    const option = document.createElement('option');
    option.value = rotateMinutes; option.textContent = t("{0} min", [rotateMinutes]); option.dataset.configured = '';
    rotate.add(option);
  }
  applyValue(rotate, rotateMinutes, previousState ? String(previousState.config.ui.rotateTurnMinutes ?? 30) : undefined);
  // Same rule as above: a configured value the list does not offer keeps its own option, so a save of any other setting never turns the closer Off.
  const idleClose = $<HTMLSelectElement>('idlePageCloseMinutes');
  const idleCloseMinutes = String(config.ui.idlePageCloseMinutes ?? 0);
  if (![...idleClose.options].some(option => option.value === idleCloseMinutes)) {
    idleClose.querySelector('option[data-configured]')?.remove();
    const option = document.createElement('option');
    option.value = idleCloseMinutes; option.textContent = t("{0} min", [idleCloseMinutes]); option.dataset.configured = '';
    idleClose.add(option);
  }
  // While a save is pending, the person's newest choice owns the select: an older save coming back must not repaint over it.
  if (requestedSettings) idleClose.value = String(requestedSettings.ui.idlePageCloseMinutes ?? 0);
  else applyValue(idleClose, idleCloseMinutes, previousState ? String(previousState.config.ui.idlePageCloseMinutes ?? 0) : undefined);
  applyChecked($<HTMLInputElement>('rotateStopFallback'), config.ui.rotateStopFallback !== false, previousState?.config.ui.rotateStopFallback);
  $<HTMLInputElement>('rotateStopFallback').disabled = (config.ui.rotateTurnMinutes ?? 30) === 0;
  applyChecked($<HTMLInputElement>('backgroundChats'), config.ui.backgroundChats === true, previousState?.config.ui.backgroundChats);
  applyValue($<HTMLSelectElement>('backgroundPlacement'), config.ui.backgroundPlacement ?? 'window', previousState?.config.ui.backgroundPlacement ?? 'window');
  applyValue($<HTMLSelectElement>('followUp'), config.ui.followUp ?? 'steer', previousState?.config.ui.followUp ?? 'steer');
  applyValue($<HTMLSelectElement>('enterSends'), config.ui.enterSends === false ? 'modifier' : 'enter', previousState ? (previousState.config.ui.enterSends === false ? 'modifier' : 'enter') : undefined);
  const bridgePortControl = $<HTMLSelectElement>('browserBridgePort');
  applyValue(bridgePortControl, String(config.ui.browserBridgePort ?? 'auto'), String(previousState?.config.ui.browserBridgePort ?? 'auto'));
  bridgePortControl.disabled = next.bridge.portOverridden === true;
  ui($('browserBridgePortHint'), 'textContent', () => next.bridge.portOverridden
    ? t('Controlled by CLF_BRIDGE_PORTS. Change the environment override to choose a port here.')
    : t('Auto uses the first available port. A fixed port must be available.'));
  applyChecked($<HTMLInputElement>('autoContinue'), config.ui.autoContinue !== false, previousState?.config.ui.autoContinue);
  applyChecked($<HTMLInputElement>('browserOnly'), config.ui.browserOnly === true, previousState?.config.ui.browserOnly);
  applyChecked($<HTMLInputElement>('autoRefreshPlugins'), config.ui.autoRefreshPlugins === true, previousState?.config.ui.autoRefreshPlugins);
  applyChecked($<HTMLInputElement>('autoSelectSkills'), config.ui.autoSelectSkills === true, previousState?.config.ui.autoSelectSkills);
  $('startAtLoginRow').hidden = next.loginStartupAvailable !== true;
  $<HTMLInputElement>('startAtLogin').disabled = next.loginStartupAvailable !== true;
  applyChecked($<HTMLInputElement>('startAtLogin'), config.ui.startAtLogin === true, previousState?.config.ui.startAtLogin);
  applyChecked($<HTMLInputElement>('turnNotifications'), config.ui.turnNotifications !== false, previousState ? previousState.config.ui.turnNotifications !== false : undefined);
  applyChecked($<HTMLInputElement>('soundCues'), config.ui.sounds === true, previousState?.config.ui.sounds);
  // While a save is queued the box shows the newest choice, not the older save's answer: a box turned on and
  // off again before the first reply must not flip back on when that reply lands.
  if (requestedSettings) $<HTMLInputElement>('composerUsageChip').checked = requestedSettings.ui.composerUsageChip === true;
  else applyChecked($<HTMLInputElement>('composerUsageChip'), config.ui.composerUsageChip === true, previousState ? previousState.config.ui.composerUsageChip === true : undefined);
  applyChecked($<HTMLInputElement>('localAppUsage'), config.ui.localAppUsage !== false, previousState ? previousState.config.ui.localAppUsage !== false : undefined);
  // The saved switch, not the click, decides what the main process reads.
  if (previousState && (previousState.config.ui.localAppUsage !== false) !== (config.ui.localAppUsage !== false)) void refreshOtherApps(true);
  const awakeChoice = (ui: typeof config.ui) => ui.keepAwake === false ? 'off' : ui.keepScreenAwake === true ? 'screen' : 'computer';
  applyValue($<HTMLSelectElement>('keepAwake'), awakeChoice(config.ui), previousState ? awakeChoice(previousState.config.ui) : undefined);
  applyChecked($<HTMLInputElement>('autoConnect'), config.ui.autoConnect, previousState?.config.ui.autoConnect);
  applyChecked($<HTMLInputElement>('developerMode'), config.ui.developerMode === true, previousState?.config.ui.developerMode);
  applyChecked($<HTMLInputElement>('playfulStatus'), config.ui.playfulStatus === true, previousState?.config.ui.playfulStatus);
  applyChecked($<HTMLInputElement>('playfulContinue'), config.ui.playfulContinue === true, previousState?.config.ui.playfulContinue);
  applyChecked($<HTMLInputElement>('announceTurns'), config.ui.announceTurns === true, previousState?.config.ui.announceTurns);
  applyValue($<HTMLTextAreaElement>('customContinue'), config.ui.customContinue ?? '', previousState ? previousState.config.ui.customContinue ?? '' : undefined);
  applyValue($<HTMLTextAreaElement>('chatPersonality'), config.ui.chatPersonality ?? DEFAULT_CHAT_PERSONALITY, previousState ? previousState.config.ui.chatPersonality ?? DEFAULT_CHAT_PERSONALITY : undefined);
  applyValue($<HTMLTextAreaElement>('chatWritingStyle'), config.ui.chatWritingStyle ?? DEFAULT_CHAT_WRITING_STYLE, previousState ? previousState.config.ui.chatWritingStyle ?? DEFAULT_CHAT_WRITING_STYLE : undefined);
  // What new chats get, as saved: the built-in text, the person's own, or nothing (Haz on #1859).
  for (const [id, saved] of [['chatPersonality', config.ui.chatPersonality], ['chatWritingStyle', config.ui.chatWritingStyle]] as const) {
    ui($(`${id}State`), 'textContent', () => saved === undefined ? t('New chats use the built-in text.')
      : saved === '' ? t('Saved. New chats leave this part out.') : t('Saved. New chats use your text.'));
  }
  // An address that is not on this computer is never saved, so it stays in the field with its
  // error until the person fixes it; the error always matches what the field holds.
  const sendCheckField = $<HTMLInputElement>('sendCheckUrl');
  const typed = sendCheckField.value.trim();
  if (typed === '' || sendCheckUrl(typed) !== null)
    applyValue(sendCheckField, config.ui.sendCheckUrl ?? '', previousState ? previousState.config.ui.sendCheckUrl ?? '' : undefined);
  sendCheckValid();
  applyChecked($<HTMLInputElement>('followOutput'), config.ui.followOutput !== false, previousState?.config.ui.followOutput);
  applyChecked($<HTMLInputElement>('showMessageTimes'), config.ui.showMessageTimes === true, previousState?.config.ui.showMessageTimes === true);
  // Every chat row carries its time; the stylesheet shows it above each message only while this is on.
  document.documentElement.classList.toggle('show-message-times', config.ui.showMessageTimes === true);
  applyChecked($<HTMLInputElement>('mentionCore'), config.ui.mentionCore !== false, previousState?.config.ui.mentionCore);
  applyChecked($<HTMLInputElement>('mentionPlugins'), config.ui.mentionPlugins === true, previousState?.config.ui.mentionPlugins);
  applyChecked($<HTMLInputElement>('controlApiEnabled'), config.controlApi?.enabled === true, previousState?.config.controlApi?.enabled);
  applyChecked($<HTMLInputElement>('codeCheckpoints'), config.projects?.codeCheckpoints === true, previousState?.config.projects?.codeCheckpoints);
  applyChecked($<HTMLInputElement>('mcpPersistentUrls'), config.mcp?.persistentUrls === true, previousState?.config.mcp?.persistentUrls);
  // The form owns this choice while snapshots are queued, even when a second click returns it
  // to the previous saved value. A stale acknowledgement must not repaint it in that case.
  // saveSnapshot restores the persisted value explicitly if a save is refused.
  if (!requestedSettings) {
    applyChecked($<HTMLInputElement>('mcpSuppressUnattributedNotices'), config.mcp?.suppressUnattributedNotices === true, previousState?.config.mcp?.suppressUnattributedNotices);
    applyChecked($<HTMLInputElement>('browserMcpTools'), config.mcp?.browserToolsEnabled !== false, previousState ? previousState.config.mcp?.browserToolsEnabled !== false : undefined);
  }
  // Stable URLs live only in the OS-backed secret store; without it they keep rotating.
  $<HTMLInputElement>('mcpPersistentUrls').disabled = next.secureStorage?.available === false && config.mcp?.persistentUrls !== true;
  // Another program held the kept port at this start: the tunnel must follow the new one.
  const moved = config.mcp?.persistentUrls === true ? next.status.keptPortMoved ?? null : null;
  $('mcpPortMoved').hidden = moved === null;
  ui($('mcpPortMoved'), 'textContent', () => moved
    ? t('Port {0} was in use when the app started, so it now listens on port {1}. Point your tunnel at port {1}.', [moved.from, moved.to])
    : '');
  applyChecked($<HTMLInputElement>('controlApiAllowActions'), config.controlApi?.allowActions === true, previousState?.config.controlApi?.allowActions);
  // Actions need the API itself, so the switch stays off and disabled until it is on.
  $<HTMLInputElement>('controlApiAllowActions').disabled = config.controlApi?.enabled !== true;
  applyChecked(
    $<HTMLInputElement>('minimizeToTray'),
    config.ui.minimizeToTray,
    previousState?.config.ui.minimizeToTray
  );
  // A second click can return to the last saved value; an older reply must not repaint it.
  if (!requestedSettings) {
    applyChecked($<HTMLInputElement>('showTrayIcon'), config.ui.showTrayIcon !== false,
      previousState ? previousState.config.ui.showTrayIcon !== false : undefined);
  }
  applyChecked(
    $<HTMLInputElement>('privacyScreenshots'),
    config.ui.privacyScreenshots,
    previousState?.config.ui.privacyScreenshots
  );
  applyPhonePush(next);
  // Missing means on (#1797).
  applyChecked(
    $<HTMLInputElement>('secretsShield'),
    config.ui.secretsShield !== false,
    previousState ? previousState.config.ui.secretsShield !== false : undefined
  );
  // Only macOS screenshots can show the whole screen; on Windows every capture is one window
  // already, so the switch would change nothing there.
  $('privacyScreenshotsSetting').hidden = !(next.platform?.desktopAutomation ?? true) || next.platform?.family !== 'macos';
  $('showTrayIconRow').hidden = next.platform?.family !== 'macos';
  if (next.platform?.family === 'macos') {
    ui($('backgroundRunningCopy'), 'textContent', () => t("Leave it running while you use its plugins in ChatGPT. It stays available from the menu bar and Dock when you close the window."));
    ui($('minimizeToTrayCopy'), 'textContent', () => t("Hide the window to the menu bar when closed"));
    ui($('showTrayIconCopy'), 'textContent', () => t("Show icon in the menu bar"));
    ui($('cosBrowserMinimizeTaskbar'), 'textContent', () => t("Dock"));
    ui($('cosBrowserMinimizeTray'), 'textContent', () => t("Menu bar"));
  } else {
    ui($('backgroundRunningCopy'), 'textContent', () => t("Leave it running while you use its plugins in ChatGPT. It stays in the tray when you close the window."));
    ui($('minimizeToTrayCopy'), 'textContent', () => t("Keep running in the tray when closed"));
    ui($('cosBrowserMinimizeTaskbar'), 'textContent', () => t("Taskbar"));
    ui($('cosBrowserMinimizeTray'), 'textContent', () => t("Tray"));
  }

  const openai = config.tunnel.kind === 'openai';
  const browserRequired = browserExtensionRequired(config);
  step('tunnel').hidden = !openai;
  step('key').hidden = !openai;
  step('browser').hidden = !browserRequired;
  const cosBrowser = (config.ui.chatBrowser ?? 'chrome') === 'cos';
  const browserProgress = browserSetup.render(next);
  for (const other of externalSetupLinks) other.hidden = !cosBrowser;
  // Only this method needs a tunnel per connector. Cloudflare and manual publish the
  // whole address, so both connectors already ride the one tunnel on their own paths.
  const desktopSurface = status.surfaces.find((surface) => surface.id === 'desktop');
  $('desktopTunnelField').hidden = !openai || !desktopSurface?.available;

  // The add button is the call to action until a folder is shared, then it quiets to done.
  $('wizAddFolder').dataset.tone = config.roots.length > 0 ? 'ok' : 'off';
  // One folder per line: they are paths, and a row of them wraps mid-name.
  paintWhenShown($('wizFolders'), () => $('wizFolders').replaceChildren(...(config.roots.length === 0
    ? [(() => {
      // Empty is an invitation, not a hole: the whole area chooses a folder, like the button.
      const row = el('li', 'is-empty');
      const pick = el('button', 'folder-empty');
      pick.setAttribute('type', 'button');
      pick.append(icon('i-folder'), el('span', '', () => t("No folder shared yet. Choose one to start.")));
      pick.addEventListener('click', () => void addFolder());
      row.append(pick);
      return row;
    })()]
    : config.roots.map((root) => { const row = el('li'); row.append(icon('i-folder'), el('span', '', `/${root.name}`)); return row; }))));
  const secureStorageAvailable = next.secureStorage?.available ?? true;
  const apiKey = $<HTMLInputElement>('apiKey');
  ui(apiKey, 'placeholder', () => next.hasApiKey ? t("•••••••• stored") : 'sk-…');
  apiKey.disabled = !secureStorageAvailable;
  paintSetupFields();
  paintSetupProfiles(next);
  ui($('apiKeyState'), 'textContent', () => !secureStorageAvailable
    ? (next.secureStorage?.detail ?? t("Secure credential storage is unavailable."))
    : next.hasApiKey
      ? t("A key is stored with secure OS credential storage. Type a new one to replace it, or use Remove stored API key.")
      : t("Stored with secure OS credential storage. It is never shown again and never leaves this app."));
  $('apiKeyState').classList.toggle('is-warn', !secureStorageAvailable);
  $<HTMLButtonElement>('removeApiKey').disabled = !next.hasApiKey || !secureStorageAvailable;

  // The tunnel's state in one glance: a coloured badge, and the button that changes it. Only a
  // failure says more, since only then is there something to do about it.
  const wizConnect = $<HTMLButtonElement>('wizConnect');
  const tone = failed ? 'bad' : status.state === 'connected' ? 'ok' : running || disconnecting ? 'wait' : 'off';
  ui($('wizConnectLabel'), 'textContent', () => disconnecting ? t('Disconnecting…') : running ? t("Disconnect") : t("Connect"));
  wizConnect.disabled = connectBtn.disabled;
  wizConnect.dataset.tone = tone;
  const pill = $('wizStatusPill');
  pill.dataset.tone = tone;
  ui(pill, 'textContent', () => t(statusText(status)));
  const detail = $('wizStatus');
  detail.hidden = !failed || !status.detail;
  ui(detail, 'textContent', () => failed ? status.detail : '');

  // The pictures show the tunnel path; only a published URL needs saying in words.
  $('chatgptConn').hidden = openai;
  // The tunnel path needs no words: the pictures show it.
  $('chatgptConn').replaceChildren(...(openai ? [] : [frag("For the connection, paste the URL below into ", "MCP server URL", '.')]));

  // Says plainly whether the connector has ever reached this app, because a
  // FORBIDDEN inside one ChatGPT conversation is not the same as a broken setup.
  // The middle case is the one that costs hours: ChatGPT connects and reads the tool
  // list, but the model is never allowed to call anything — Developer mode is off.
  // Every connector this app is publishing that ChatGPT has never reached. Computed here
  // because it decides three things at once: the summary line, whether the ChatGPT step counts as
  // done, and whether the cards stay on screen after the wizard tidies itself away.
  // This run's evidence, else the lasting proof kept for the tunnel each connector uses now:
  // a plugin that worked yesterday is still created in ChatGPT after a restart.
  const surfaces = status.surfaces.map(withEvidence);
  const newest = (times: Array<number | null>) => times.reduce<number | null>((best, at) => at !== null && (best === null || at > best) ? at : best, null);
  const reachedAt = status.lastRequestAt ?? newest(surfaces.map(surface => surface.lastRequestAt));
  const ranAt = status.lastToolCallAt ?? newest(surfaces.map(surface => surface.lastToolCallAt));
  // Created is the plugin existing in ChatGPT: ChatGPT reached it, or listed it as installed.
  const unverified = surfaces.filter((surface) => surface.available && !pluginCreated(surface));
  const chatgptNote = $('wizChatgpt');
  chatgptNote.hidden = reachedAt === null && unverified.length === surfaces.filter(surface => surface.available).length;
  chatgptNote.classList.toggle(
    'is-warn',
    reachedAt !== null && (ranAt === null || unverified.length > 0)
  );
  ui(chatgptNote, 'textContent', () => reachedAt === null
      ? unverified.length < surfaces.filter(surface => surface.available).length
        ? t("The plugin is in your ChatGPT. It runs the first time a chat asks for it.")
        : ''
      : ranAt === null
        ? t("ChatGPT connected {0} but has never run a tool. Check that the CoS app is enabled in ChatGPT → Plugins.", [ago(reachedAt)])
        : unverified.length > 0
          ? // One connector working is not the whole setup. Naming the missing one is the
            // difference between "something is off" and knowing what to go and create.
            t(unverified.length === 1
              ? "ChatGPT ran a tool {0}, but {1} has never been called — create it in ChatGPT to use it."
              : "ChatGPT ran a tool {0}, but {1} have never been called — create them in ChatGPT to use them.",
            [ago(ranAt), new Intl.ListFormat(currentLanguage(), { type: 'conjunction' })
              .format(unverified.map((surface) => `“${surface.chatgptName || surface.connectorName}”`))])
          : t("ChatGPT ran a tool {0} — the whole chain works.", [ago(ranAt)]));

  const cards = $('connectorCards');
  paintWhenShown(cards, () => cards.replaceChildren(...connectorCards(next)));

  // Step marks: everything before the first unfinished step counts as done.
  const order = ['browser', 'folder', 'access', 'tunnel', 'key', 'connect', 'chatgpt'];
  const done = new Set<string>();
  if (config.roots.length > 0 || missingStep(next)?.step !== 'folder') done.add('folder');
  paintAccess(next);
  // Any choice finishes the step, read-only too: Ready then says what is limited and how to undo it.
  done.add('access');
  if (!openai || TUNNEL_ID_PATTERN.test(config.tunnel.tunnelId)) done.add('tunnel');
  if (!openai || next.hasApiKey) done.add('key');
  if (connected) done.add('connect');
  // The only honest proof the ChatGPT step is finished: ChatGPT has actually called the connectors
  // this app cannot work without. Judged per surface, because a Core request says nothing
  // about whether the Desktop connector was ever created. An optional connector never
  // blocks completion — a user may enable clipboard access and still not want a second
  // connector — but it is reported separately below rather than quietly counted as done.
  const requiredUnverified = surfaces.some(
    (surface) => surface.available && !surface.optional && !pluginCreated(surface)
  );
  if (!requiredUnverified && (reachedAt !== null || surfaces.some(surface => surface.available && pluginCreated(surface)))) done.add('chatgpt');
  // External installation and the selected execution path must both be ready.
  if (!browserRequired || browserProgress.ready) done.add('browser');
  const current = order.find((name) => !done.has(name)) ?? null;
  for (const name of order) {
    const node = step(name);
    node.classList.toggle('is-done', done.has(name));
    node.classList.toggle('is-current', name === current);
  }
  // Progress over the steps this setup actually shows (the browser step is hidden when unused).
  const shown = order.filter(name => !step(name).hidden);
  const finished = shown.filter(name => done.has(name)).length;
  const progress = $('setupProgress');
  progress.setAttribute('aria-valuemax', String(shown.length));
  progress.setAttribute('aria-valuenow', String(finished));
  progress.classList.toggle('is-complete', finished === shown.length);
  ui($('setupProgressText'), 'textContent', () => finished === shown.length
    ? tn('{0} step done', 'All {0} steps done', shown.length)
    : tn('{0} of {1} step done', '{0} of {1} steps done', shown.length, [finished, shown.length]));

  // One step open at a time: the one the user picked, else the first unfinished. Past the last
  // task comes Ready, which reads every check back, so a finished setup opens on its proof.
  // Following the first unfinished step is what moves the page on as each step completes.
  const path = [...shown, 'ready'];
  const open = setupOpenStep !== null && path.includes(setupOpenStep) ? setupOpenStep : current ?? 'ready';
  setupSteps = path;
  setupOpen = open;
  const allSet = current === null;
  for (const name of path) {
    step(name).classList.toggle('is-open', name === open);
    // Its place among the steps shown: only the open one is on screen, so no CSS counter can count it.
    const mark = step(name).querySelector<HTMLElement>('.step-mark');
    if (mark) mark.dataset.number = String(path.indexOf(name) + 1);
  }
  step('ready').classList.toggle('is-done', allSet);
  for (const button of document.querySelectorAll<HTMLButtonElement>('.setup-rail [data-rail-step]')) {
    const name = button.dataset.railStep!;
    const item = button.closest('li')!;
    item.hidden = !path.includes(name);
    item.classList.toggle('is-done', name === 'ready' ? allSet : done.has(name));
    item.classList.toggle('is-current', name === current);
    if (name === open) button.setAttribute('aria-current', 'step');
    else button.removeAttribute('aria-current');
  }
  for (const nav of document.querySelectorAll<HTMLElement>('#wizard .step-nav')) {
    const name = nav.closest<HTMLElement>('.step')!.dataset.step!;
    const at = path.indexOf(name);
    nav.querySelector<HTMLButtonElement>('[data-step-nav="back"]')!.hidden = at <= 0;
    nav.querySelector<HTMLButtonElement>('[data-step-nav="next"]')!.hidden = at < 0 || at === path.length - 1;
    nav.classList.toggle('is-ready', done.has(name));
    if (name === 'browser') {
      nav.hidden = !browserProgress.choosingLocation;
      nav.querySelector<HTMLButtonElement>('[data-step-nav="next"]')!.disabled = !browserProgress.ready;
    }
  }
  paintReady(shown, done, cosBrowser, allSet, accessLevel(next), !accessWorks(next));

  const needsBinary = config.tunnel.kind !== 'manual';
  ui($('binaryState'), 'textContent', () => !needsBinary
    ? t("Not needed for this method.")
    : next.resolvedBinary
      ? t("Using {0}", [next.resolvedBinary])
      : t("Not found. Install it, or choose the file with Browse."));
  ui($('versionLine'), 'textContent', () => next.bundledTunnelVersion
    ? t("Recent activity only — no file contents, no credentials. Bundled tunnel-client {0}.", [next.bundledTunnelVersion])
    : t("Recent activity only. File contents and credentials are never recorded."));

  chatApply(next, previousState?.config);

  applying = false;
}

const SURFACE_STATE_TEXT: Record<SurfaceStatus['state'], string> = {
  off: "Not published",
  starting: "Connecting…",
  live: "Published",
  error: "Problem"
};

/** One copyable value with its own button, so nothing has to be retyped by hand. */
function copyRow(label: string | (() => string), value: string, what: string): HTMLElement {
  const field = el('div', 'field');
  const input = document.createElement('input');
  input.type = 'text';
  input.readOnly = true;
  input.spellcheck = false;
  input.value = value;
  const button = el('button', 'btn btn-solid');
  (button as HTMLButtonElement).type = 'button';
  button.append(icon('i-copy'), uiText(() => t("Copy")));
  button.addEventListener('click', async () => {
    const copied = await run(api.writeClipboard(value));
    if (copied) toast(t('{0} copied', [t(what)]));
  });
  const row = el('div', 'row-inline');
  row.append(input, button);
  field.append(el('label', '', label), row);
  return field;
}

/**
 * One card per connector, with the exact strings to paste into ChatGPT.
 *
 * The name and the description are offered as copyable text rather than described in
 * prose, because both are load-bearing: ChatGPT matches on the name to address the
 * connector and reads the description to decide whether to load its tools at all. A
 * connector called "my pc" with a description the user invented is one the model may
 * never reach for, and that failure looks exactly like the app being broken.
 */
function connectorCards(next: AppState): HTMLElement[] {
  const { status, config } = next;
  return status.surfaces
    .filter((surface) => surface.id !== 'plugins')
    .map((surface) => {
    // Every connector shows what to copy, Desktop beside Core: folded away, it read as optional
    // reading rather than a plugin to create.
    const card = el('div');
    card.className = `connector is-${surface.state}`;

    const head = el('div');
    head.className = 'connector-head';
    // The tag and the state wrap together, so every card's badges sit the same way under a long name.
    const badges = el('span', 'connector-badges');
    badges.append(
      el('span', `tag${surface.optional ? ' is-optional' : ''}`, () => t(surface.optional ? 'optional' : 'required')),
      el('span', `pill is-${surface.state}`, () => t(SURFACE_STATE_TEXT[surface.state]))
    );
    head.append(el('h4', '', surface.connectorName), badges);
    card.append(head, el('p', 'hint', () => t(surface.cardSummary)));
    // A connector renamed in ChatGPT keeps working; say what ChatGPT calls it now.
    if (chatgptNameLine(surface)) card.append(el('p', 'hint', () => chatgptNameLine(surface) ?? ''));

    if (!surface.available) {
      card.append(el('p', 'hint', () => t(surface.detail)));
      // The permission that publishes Desktop is one click away, in the same switches as Workspace.
      if (surface.id === 'desktop') {
        const change = el('button', 'btn', () => t("Change access"));
        change.setAttribute('type', 'button');
        change.addEventListener('click', () => openSetupStep('access'));
        card.append(change);
      }
      return card;
    }

    card.append(copyRow(() => t("Name"), surface.connectorName, 'Name'));
    card.append(copyRow(() => t("Description"), surface.description, 'Description'));

    // On the OpenAI method the connector is picked from a list of tunnels instead of
    // pasted as a URL, so showing a loopback address there would only mislead.
    const url =
      surface.publicUrl ?? (config.tunnel.kind === 'manual' ? surface.localUrl : null);
    if (url) {
      card.append(copyRow(() => t("MCP server URL"), url, 'URL'));
      card.append(
        el('p', 'hint', () => t("Anyone with this URL can use your enabled tools. Do not share it."))
      );
    } else if (config.tunnel.kind === 'openai') {
      card.append(
        el(
          'p',
          'hint',
          () => t("Select the tunnel for this plugin.")
        )
      );
    }

    if (surface.detail && surface.state === 'error') card.append(el('p', 'hint is-warn', () => t(surface.detail)));

    // Published is only half the story. "Live" says this app is serving the connector;
    // it says nothing about whether the user ever created it in ChatGPT, and with two
    // connectors a single app-wide "ChatGPT called us" line cannot tell them apart.
    if (surface.state === 'live') {
      const { lastRequestAt, lastToolCallAt } = withEvidence(surface);
      card.append(
        lastRequestAt === null
          ? pluginCreated(surface)
            ? el('p', 'hint', () => t("Added in ChatGPT. Its tools have not run yet."))
            : el('p', 'hint is-warn', () => t("Not created in ChatGPT yet — ChatGPT has never called this plugin."))
          : el(
              'p',
              'hint',
              () => lastToolCallAt === null
                ? t("ChatGPT connected {0} but has not run one of its tools yet.", [ago(lastRequestAt)])
                : t("ChatGPT ran one of its tools {0}.", [ago(lastToolCallAt)])
            )
      );
    }

    // The tool list is reference, not a step: it stays on hand as the card title's tooltip.
    if (surface.tools.length > 0) ui(head, 'title', () => t("Tools: {0}", [surface.tools.join(', ')]));
    return card;
    });
}

/**
 * The Health card's plain-fact list: what is actually happening in the background,
 * in the order you would ask about it. A field the tunnel could not report shows a
 * dash rather than a plausible-looking number.
 */
function facts(next: AppState): HTMLElement[] {
  const { status, config } = next;
  const rows: [string, () => string, boolean?][] = [];
  const health = status.health;

  if (isRunning(status.state)) {
    rows.push(['Route to OpenAI', () => health?.route ?? t('Starting…')]);
    rows.push([
      'Poll errors',
      () => health?.pollErrors === null || health?.pollErrors === undefined
        ? '—'
        : String(health.pollErrors),
      (health?.pollErrors ?? 0) > 0
    ]);
    const probe = health?.probe ?? null;
    rows.push([
      'Tunnel → this app',
      () => probe ?? t('Checking…'),
      probe !== null && probe !== 'ok' && probe !== 'success' && probe !== 'healthy'
    ]);
    rows.push(['Tunnel uptime', () => duration(health?.uptimeSeconds ?? null)]);
    // Requests but no tool call is what an account with Developer mode switched off
    // looks like from here, and it is invisible in every other number on this card.
    if (status.lastRequestAt !== null) {
      rows.push([
        'ChatGPT ran a tool',
        () => status.lastToolCallAt === null ? t("never — check the app in ChatGPT → Plugins") : ago(status.lastToolCallAt),
        status.lastToolCallAt === null
      ]);
    }
    if (health?.clientVersion) rows.push(['Tunnel client', () => health.clientVersion!]);
    if (status.localUrl) rows.push(['Local server', () => displayLocalServer(status.localUrl!)]);
  } else {
    rows.push(['Route to OpenAI', () => t('not running')]);
  }

  rows.push([
    'Tools across Core + Desktop',
    () => t(config.roots.length === 1 ? '{0} total · {1} folder' : '{0} total · {1} folders', [toolsOn(next), config.roots.length])
  ]);

  return rows.map(([label, value, bad]) => factRow(label, value, bad));
}

/**
 * Repaints only what ages: the two numbers and status tooltips. Runs every second so
 * "verified 8s ago" keeps counting between reports instead of freezing.
 */
function paintClock(): void {
  if (!state) return;
  const { bridge } = state;
  const status = shownStatus(state.status);
  const running = isRunning(status.state);
  const connected = status.state === 'connected';
  const disconnecting = status.state === 'disconnecting';

  const handshake = $('bigHandshake');
  handshake.textContent = shortAgo(status.handshakeAt);
  handshake.className = connected ? '' : status.state === 'offline' ? 'is-bad' : 'is-cold';

  const request = $('bigRequest');
  request.textContent = shortAgo(status.lastRequestAt);
  request.className = status.lastRequestAt === null ? 'is-cold' : '';

  const core = status.surfaces.find((surface) => surface.id === 'core');
  ui($('connectionPopoverConnector'), 'textContent', () => disconnecting ? t('Disconnecting…') : !running
    ? t("Not connected")
    : core?.lastRequestAt
      ? t("Reached")
      : connected
        ? t("waiting")
        : t(statusText(status)));
  ui($('connectionPopoverBrowser'), 'textContent', () => bridge.present
    ? t("Connected")
    : bridge.paired ? t("Paired · not active") : t("Not connected"));

  const connectorRow = $('connectionPopoverConnector').parentElement!;
  const browserRow = $('connectionPopoverBrowser').parentElement!;
  connectorRow.dataset.tone = connected ? 'ok' : disconnecting ? 'closing' : status.state === 'starting-server' || status.state === 'connecting-tunnel' ? 'wait' : 'bad';
  browserRow.dataset.tone = bridge.present ? 'ok' : bridge.paired ? 'wait' : 'bad';
  ui(connectorRow, 'title', () => core?.lastRequestAt ? t("Reached {0}", [ago(core.lastRequestAt)]) : $('connectionPopoverConnector').textContent ?? '');
  ui(browserRow, 'title', () => bridge.lastSeenAt ? t("Seen {0}", [ago(bridge.lastSeenAt)]) : $('connectionPopoverBrowser').textContent ?? '');
  ui($('connectionPopoverTitle'), 'title', () => disconnecting ? t('Closing connection…') : status.handshakeAt !== null ? t("verified {0}", [ago(status.handshakeAt)]) : t("no handshake yet"));

  const triggerText = status.handshakeAt !== null && running
    ? `${t(statusText(status))} · ${t("verified {0}", [ago(status.handshakeAt)])}`
    : t(statusText(status));
  ui($('sidebarConnection'), 'aria-label', () => triggerText);
  ui($('sidebarConnection'), 'title', () => triggerText);
}

window.setInterval(paintClock, 1000);

function step(name: string): HTMLElement {
  return document.querySelector<HTMLElement>(`[data-step="${name}"]`)!;
}

/** What each finished step proves, in the words Ready reads them back with. */
const READY_CHECKS: Record<string, { done: string; cos?: string }> = {
  browser: { done: 'Browser connected', cos: 'Signed in to ChatGPT' },
  folder: { done: 'Folder shared' },
  access: { done: 'ChatGPT can edit files and run commands' },
  tunnel: { done: 'Tunnel created' },
  key: { done: 'API key stored' },
  connect: { done: 'Tunnel running' },
  chatgpt: { done: 'Plugin added in ChatGPT' }
};

/**
 * Ready: every check of the steps above, passed or not. All passing says so plainly and offers the
 * chat; anything still open is listed as a way back to its step, never as a failure.
 */
function paintReady(shown: string[], done: Set<string>, cosBrowser: boolean, allSet: boolean, access: AccessLevel, limited: boolean): void {
  ui($('readyTitle'), 'textContent', () => allSet ? t('You’re all set!') : t('Almost there'));
  ui($('readyLead'), 'textContent', () => !allSet
    ? t('Finish the steps still open below.')
    : limited
      ? t("ChatGPT can now read your folders. Ask it anything in a new chat.")
      : t('ChatGPT can now work in your folders. Ask it anything in a new chat.'));
  // Limited access still ends setup, but never quietly: what is missing, and the way back to change it.
  $('readyLimited').hidden = !limited;
  $('readyStart').hidden = !allSet;
  step('ready').classList.toggle('is-all-set', allSet);
  const list = $('readyChecks');
  paintWhenShown(list, () => list.replaceChildren(...shown.map(name => {
    const check = READY_CHECKS[name]!;
    const passed = done.has(name);
    const narrowed = name === 'access' && limited;
    const row = el('li', `ready-check${passed ? ' is-passed' : ''}${narrowed ? ' is-limited' : ''}`);
    // Limited access is done but says what it leaves out.
    const label = () => narrowed
      ? t(access === 'read' ? 'ChatGPT can only read files' : "ChatGPT can't edit files or run commands")
      : t(cosBrowser && check.cos ? check.cos : check.done);
    if (passed) {
      row.append(icon(narrowed ? 'i-warning' : 'i-check-circle'), el('span', '', label));
    } else {
      const go = el('button', 'ready-go');
      go.setAttribute('type', 'button');
      go.append(el('span', 'ready-pending', () => t('Step {0}', [shown.indexOf(name) + 1])), el('span', '', label), icon('i-arrow-right'));
      go.addEventListener('click', () => openSetupStep(name));
      row.append(go);
    }
    return row;
  })));
}

/** A connector's newest evidence that ChatGPT uses it: this run's, else what earlier runs proved. */
function withEvidence(surface: SurfaceStatus): SurfaceStatus {
  return {
    ...surface,
    lastRequestAt: surface.lastRequestAt ?? surface.proof?.requestAt ?? null,
    lastToolCallAt: surface.lastToolCallAt ?? surface.proof?.toolCallAt ?? null
  };
}

/** Whether this connector's plugin exists in ChatGPT: ChatGPT reached it, or ChatGPT listed it. */
function pluginCreated(surface: SurfaceStatus): boolean {
  return surface.lastRequestAt !== null || (surface.proof?.installedAt ?? null) !== null;
}

/** Shows Setup on one step, out of the finished summary if need be, and brings it into view. */
function openSetupStep(name: string): void {
  // Picking the first unfinished step is following progress, so the page moves on when it is done.
  setupOpenStep = step(name).classList.contains('is-current') ? null : name;
  if (state) apply(state);
  showTab('setup');
  document.querySelector('.setup-track')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

for (const option of document.querySelectorAll<HTMLButtonElement>('[data-access]')) {
  option.addEventListener('click', () => chooseAccess(option.dataset.access as Exclude<AccessLevel, 'custom'>));
}
$('readyChangeAccess').addEventListener('click', () => openSetupStep('access'));
// Arrow keys move the choice, as in any radio group.
document.querySelector('.access-choice')?.addEventListener('keydown', (event) => {
  const key = (event as KeyboardEvent).key;
  const move = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 0;
  if (!move) return;
  event.preventDefault();
  const options = [...document.querySelectorAll<HTMLButtonElement>('[data-access]')];
  const at = options.indexOf(document.activeElement as HTMLButtonElement);
  const target = options[(Math.max(at, 0) + move + options.length) % options.length]!;
  target.focus();
  target.click();
});

// Back and Next under each step, built once: every step moves the same way.
for (const body of document.querySelectorAll<HTMLElement>('#wizard > .step > .step-body')) {
  const nav = el('div', 'step-nav');
  // The label is its own span: a language switch rewrites only the words, never the arrow.
  const back = el('button', 'btn step-back');
  back.setAttribute('type', 'button');
  back.dataset.stepNav = 'back';
  back.append(icon('i-arrow-left'), el('span', '', () => t('Back')));
  const forward = el('button', 'btn step-next');
  forward.setAttribute('type', 'button');
  forward.dataset.stepNav = 'next';
  forward.append(el('span', '', () => t('Next')), icon('i-arrow-right'));
  nav.append(back, forward);
  if (body.closest<HTMLElement>('.step')?.dataset.step === 'browser') {
    nav.insertBefore($('browserBack'), forward);
  }
  body.append(nav);
}
document.querySelector('.setup-rail')!.addEventListener('click', event => {
  const button = (event.target as HTMLElement).closest<HTMLElement>('[data-rail-step]');
  if (button) openSetupStep(button.dataset.railStep!);
});
$('wizard').addEventListener('click', event => {
  const nav = (event.target as HTMLElement).closest<HTMLElement>('[data-step-nav]');
  if (!nav || setupOpen === null) return;
  const next = setupSteps[setupSteps.indexOf(setupOpen) + (nav.dataset.stepNav === 'next' ? 1 : -1)];
  if (next) openSetupStep(next);
});

/** Builds "text <strong>bold</strong> text" without touching innerHTML. */
function frag(before: string, bold: string, after: string): DocumentFragment {
  const f = document.createDocumentFragment();
  f.append(uiText(() => t(before)), el('strong', '', () => t(bold)), uiText(() => t(after)));
  return f;
}

// ------------------------------------------------------------------- log

/**
 * Anything the user might have to act on, counted so problems are never buried.
 *
 * Counted from the rows the feed still holds, not from everything that ever arrived.
 * The feed keeps 500 lines and drops the rest, so a running total drifted away from
 * what the Problems filter could actually show: "4 problems" above an empty list,
 * which reads as the filter being broken rather than as the rows having aged out.
 */
function paintProblems(): void {
  const problems = $('fullFeed').querySelectorAll('p.bad').length;
  for (const id of ['homeProblems', 'logProblems']) {
    const badge = $(id);
    badge.hidden = problems === 0;
    ui(badge, 'textContent', () => tn('{0} problem', '{0} problems', problems));
  }
}

/**
 * Splits a log line into a short subject and the rest, so the eye can scan the left
 * column. "tunnel: no such host" and "request POST /mcp → 200" both work.
 */
function splitMessage(message: string): [string, string] {
  const colon = message.indexOf(': ');
  if (colon > 0 && colon <= 24) return [message.slice(0, colon), message.slice(colon + 2)];
  const space = message.indexOf(' ');
  if (space > 0 && space <= 24) return [message.slice(0, space), message.slice(space + 1)];
  return [message, ''];
}

function logRow(entry: LogEntry): HTMLElement {
  const [what, rest] = splitMessage(entry.message);
  const line = el('p', entry.level === 'info' ? '' : 'bad');
  if (entry.agent) line.dataset.agent = entry.agent;
  const time = document.createElement('time');
  // Bound like other copy, so lines already shown follow a language change instead of keeping
  // the old clock format next to new lines in the new one.
  ui(time, 'textContent', () => new Date(entry.time).toLocaleTimeString(currentLanguage()));
  line.append(time, el('span', 'what', what), el('span', 'rest', rest));
  return line;
}

const FEEDS = ['homeFeed', 'fullFeed'];

/**
 * Whether each feed is following the newest line.
 *
 * Remembered rather than measured on every append, because a feed inside a panel that is
 * not on screen has no geometry to measure: `clientHeight` and `scrollHeight` are both 0,
 * every arriving line looks like it was appended at the bottom, and the pin is written as
 * `scrollTop = 0`. That is exactly what the Activity panel did — every line of a session
 * arrived while Home was showing, so opening Activity landed on the oldest line in the
 * buffer and stayed there. A feed is pinned until the user scrolls it up themselves, and
 * scrolling back to the bottom re-pins it.
 */
const pinned = new Map<string, boolean>(FEEDS.map((id) => [id, true]));

function atBottom(view: HTMLElement): boolean {
  return view.scrollTop + view.clientHeight >= view.scrollHeight - 24;
}

/**
 * Puts a feed back on its newest line. Only on screen: reading the scroll height lays the page out,
 * and the app logs every few seconds, so a closed page waits until showTab re-applies it on show.
 */
function stickToNewest(id: string): void {
  if (pinned.get(id) === false) return;
  const view = $(id);
  if (!view.closest('.panel')?.classList.contains('is-active')) return;
  view.scrollTop = view.scrollHeight;
}

for (const id of FEEDS) {
  // Only a real user scroll may unpin. `scroll` also fires for the programmatic pin
  // above, which is harmless: that one always lands at the bottom and re-pins.
  $(id).addEventListener('scroll', () => {
    const view = $(id);
    // A hidden panel reports zeroes; never let that be read as "scrolled away".
    if (view.clientHeight === 0) return;
    pinned.set(id, atBottom(view));
  });
}

/** A feed with no row to show says why, instead of an empty box. */
function paintFeedEmpty(): void {
  for (const id of FEEDS) {
    const view = $(id);
    const rows = [...view.querySelectorAll<HTMLElement>('p')];
    const onlyBad = view.classList.contains('only-bad');
    const visible = rows.some(row => !row.hidden && (!onlyBad || row.classList.contains('bad')));
    view.classList.toggle('is-empty', !visible);
    ui(view, 'data-empty', () => rows.length ? t('Nothing matches this filter.') : t('Nothing has happened yet.'));
  }
}

function addLogLine(entry: LogEntry): void {
  let evicted = false;
  for (const id of FEEDS) {
    const view = $(id);
    const row = logRow(entry);
    // Home always shows everything; only the Activity panel has the agent filter.
    if (id === 'fullFeed' && agentFilter !== null) row.hidden = entry.agent !== agentFilter;
    view.append(row);
    while (view.childElementCount > 500) {
      if (id === 'fullFeed' && view.firstElementChild?.classList.contains('bad')) evicted = true;
      view.firstElementChild?.remove();
    }
    stickToNewest(id);
  }
  // After the eviction above, so the badge counts what is there rather than what arrived.
  // A quiet run of 500 info lines retires old problems just as surely as a new one adds
  // to them, so both directions have to repaint.
  if (entry.level !== 'info' || evicted) paintProblems();
  paintFeedEmpty();
}

$('logFilter').addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-filter]');
  if (!button) return;
  for (const other of $('logFilter').querySelectorAll('button')) {
    other.classList.toggle('is-sel', other === button);
  }
  $('fullFeed').classList.toggle('only-bad', button.dataset.filter === 'bad');
  paintFeedEmpty();
  // Hiding most of the rows changes what "the bottom" is, so re-pin rather than leaving
  // the view parked at an offset that now belongs to a line the filter removed.
  stickToNewest('fullFeed');
});

/**
 * Agent filter for the Activity panel.
 *
 * Only exists while a swarm is running: with no workers there is nothing to separate,
 * and the plain single view is the one people already know. null means "All".
 */
let agentFilter: string | null = null;

function applyAgentFilter(): void {
  for (const row of $('fullFeed').querySelectorAll<HTMLElement>('p')) {
    row.hidden = agentFilter !== null && (row.dataset.agent ?? null) !== agentFilter;
  }
  paintFeedEmpty();
}

function paintAgentFilter(swarm: SwarmState): void {
  const box = $('logAgentFilter');
  if (!swarm.running) {
    box.hidden = true;
    box.replaceChildren();
    if (agentFilter !== null) {
      agentFilter = null;
      applyAgentFilter();
    }
    return;
  }
  // Prime first, then workers in creation order — the order the broker reports them.
  const choices: Array<{ id: string | null; label: () => string }> = [{ id: null, label: () => t("All") }];
  for (const agent of swarm.agents) {
    choices.push({ id: agent.id, label: () => agent.role === 'prime' ? t('Main chat') : workerName(agent.id, agent.label) });
  }
  if (agentFilter !== null && !swarm.agents.some((agent) => agent.id === agentFilter)) {
    agentFilter = null;
  }
  box.replaceChildren(
    ...choices.map((choice) => {
      const button = document.createElement('button');
      button.type = 'button';
      ui(button, 'textContent', choice.label);
      button.classList.toggle('is-sel', choice.id === agentFilter);
      button.addEventListener('click', () => {
        agentFilter = choice.id;
        paintAgentFilter(swarm);
        applyAgentFilter();
      });
      return button;
    })
  );
  box.hidden = false;
  applyAgentFilter();
}

// --------------------------------------------------------------- wiring

async function addFolder(): Promise<void> {
  const next = await run(api.addRoot());
  if (next) apply(next);
}

/** Whether a drag carries files at all, which is the only kind the Folders card accepts. */
function dragHasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

/** Every dropped entry is offered as a folder; the main process says no to anything else. */
async function dropFolders(event: DragEvent): Promise<void> {
  const files = Array.from(event.dataTransfer?.files ?? []);
  for (const file of files) {
    const next = await run(api.addRootPath(file));
    if (next) apply(next);
  }
}

async function toggleConnection(): Promise<void> {
  if (!state || state.status.state === 'disconnecting') return;
  if (!isRunning(state.status.state) && !(await persistSetupDraftsForConnection())) {
    const missing = state ? missingStep(state) : null;
    // The wizard shows one step at a time: open the one that still needs the person.
    if (missing) openSetupStep(missing.step);
    return;
  }
  if (!state) return;
  // Mirrors the button label exactly, so a click always does what it says.
  const next = await run(isRunning(state.status.state) ? api.disconnect() : api.connect());
  if (next) apply(next);
}

/** Runs the main-process self-test and lists a line per link in the chain. */
async function runChecks(): Promise<void> {
  const button = $<HTMLButtonElement>('runChecks');
  button.disabled = true;
  ui($('runChecksLabel'), 'textContent', () => t("Checking…"));
  try {
    const result = await run(api.runDiagnostics());
    if (!result) return;
    ui($('checksSummary'), 'textContent', () => t(result.summary));
    $('checkList').replaceChildren(
      ...result.checks.map((check) => {
        const li = el(
          'li',
          check.status === 'pass'
            ? 'check is-ok'
            : check.status === 'fail'
              ? 'check is-bad'
              : `check is-${check.status}`
        );
        const mark = el(
          'span',
          'check-mark',
          check.status === 'pass' ? '✓' : check.status === 'fail' ? '!' : check.status === 'skipped' ? '–' : '…'
        );
        const body = el('div');
        body.append(el('strong', '', () => t(check.name)), el('p', '', () => t(check.detail)));
        li.append(mark, body);
        return li;
      })
    );
    $('checksBox').hidden = false;
    $('checksBox').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } finally {
    button.disabled = false;
    ui($('runChecksLabel'), 'textContent', () => t("Run checks"));
  }
}

$('runChecks').addEventListener('click', () => void runChecks());
async function repairDesktopAccess(): Promise<void> {
  for (const id of ['repairDesktopAccess', 'desktopAccessNoticeRepair']) $<HTMLButtonElement>(id).disabled = true;
  try {
    const next = await run(api.repairDesktopAccess());
    if (next) apply(next);
  } finally {
    for (const id of ['repairDesktopAccess', 'desktopAccessNoticeRepair']) $<HTMLButtonElement>(id).disabled = false;
  }
}
$('repairDesktopAccess').addEventListener('click', () => void repairDesktopAccess());
$('requestDesktopAccessibility').addEventListener('click', async () => {
  const button = $<HTMLButtonElement>('requestDesktopAccessibility');
  button.disabled = true;
  try {
    const next = await run(api.requestDesktopAccessibility());
    if (next) apply(next);
  } finally {
    button.disabled = false;
  }
});
$('closeChecks').addEventListener('click', () => {
  $('checksBox').hidden = true;
});

$('readOnlyBtn').addEventListener('click', () => {
  if (!state) return;
  const current = requestedSettings?.readOnly ?? state.config.readOnly;
  void save({ readOnly: !current });
});

$('addFolder').addEventListener('click', () => void addFolder());
$('wizAddFolder').addEventListener('click', () => void addFolder());
$('wizManageFolders').addEventListener('click', () => {
  showTab('home');
  $('foldersCard').scrollIntoView({ block: 'nearest' });
  $('addFolder').focus({ preventScroll: true });
});

// Dropping a file anywhere on an Electron window otherwise navigates the whole window to
// it. The Folders card and chat attachment owner handle their own file drops; this fence
// prevents navigation for every remaining target.
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('drop', (event) => event.preventDefault());
{
  const card = $('foldersCard');
  card.addEventListener('dragover', (event) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'link';
    card.classList.add('drop-target');
  });
  card.addEventListener('dragleave', (event) => {
    if (!card.contains(event.relatedTarget as Node | null)) card.classList.remove('drop-target');
  });
  card.addEventListener('drop', (event) => {
    event.preventDefault();
    card.classList.remove('drop-target');
    if (dragHasFiles(event)) void dropFolders(event);
  });
}

$('updateGet').addEventListener('click', () => void run(api.downloadUpdate()));
initUpdateReadiness();
$('updateReviewSetup').addEventListener('click', () => showTab('setup'));
/**
 * The question before Update all restarts, in the app's own dialog (a system message box looked
 * foreign, 2026-10-15). Drawn like What's New: the app's tile, the version, one calm question.
 * Keep working stays first and focused; only the named version is approved.
 */
function confirmUpdateRestart(version: string): Promise<boolean> {
  document.getElementById('updateRestartDialog')?.remove();
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.id = 'updateRestartDialog'; dialog.className = 'whats-new-dialog update-restart-dialog';
    const head = document.createElement('header'); head.className = 'whats-new-head';
    const hero = document.createElement('div'); hero.className = 'whats-new-hero'; hero.setAttribute('aria-hidden', 'true');
    hero.innerHTML = '<span class="whats-new-tile"><svg class="ico" viewBox="0 0 24 24"><use href="#i-mark" /></svg></span>' +
      '<span class="whats-new-seal"><i class="ico ph ph-arrow-clockwise"></i></span>';
    const named = document.createElement('span'); named.className = 'whats-new-version';
    ui(named, 'textContent', () => t('Version {0}', [version]));
    const title = document.createElement('h2'); title.id = 'updateRestartTitle';
    ui(title, 'textContent', () => t('Restart to install the update?'));
    const lead = document.createElement('p'); lead.className = 'whats-new-lead'; lead.id = 'updateRestartLead';
    ui(lead, 'textContent', () => t('Chat On Steroids will close and restart. Running chats, agents and commands may be interrupted.'));
    dialog.setAttribute('aria-labelledby', title.id); dialog.setAttribute('aria-describedby', lead.id);
    head.append(hero, named, title, lead);
    const actions = document.createElement('footer'); actions.className = 'whats-new-actions';
    const keep = document.createElement('button'); keep.type = 'button'; keep.className = 'whats-new-link update-restart-keep';
    ui(keep, 'textContent', () => t('Keep working'));
    keep.addEventListener('click', () => dialog.close());
    const restart = document.createElement('button'); restart.type = 'button'; restart.className = 'whats-new-done update-restart-go';
    ui(restart, 'textContent', () => t('Restart and install'));
    let approved = false;
    restart.addEventListener('click', () => { approved = true; dialog.close(); });
    actions.append(keep, restart); dialog.append(head, actions);
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => { dialog.remove(); resolve(approved); });
    document.body.append(dialog); dialog.showModal(); keep.focus();
  });
}

const updateAllButton = $<HTMLButtonElement>('updateAll');
updateAllButton.addEventListener('click', async () => {
  if (updateAllButton.disabled) return;
  updateAllButton.disabled = true;
  updateAllButton.setAttribute('aria-busy', 'true');
  ui(updateAllButton, 'textContent', () => t('Updating…'));
  updateAllError = null;
  if (state) paintUpdateReadiness(state, updateAllError);
  try {
    let reply = await api.updateAll();
    if (reply.ok && reply.data === 'confirm') {
      const version = state?.update.latest;
      if (!version || !await confirmUpdateRestart(version)) { toast(t('Update postponed. You can keep working.')); return; }
      reply = await api.updateAll(version);
    }
    if (!reply.ok) { updateAllError = reply.error; toast(updateErrorText(reply.error)); return; }
    const result = reply.data;
    if (result === 'manual') toast(t('Download link opened. Install the app to continue; your settings are kept.'));
    else if (result === 'restarting') toast(t('Installing the update. Chat On Steroids closes and starts again as the new version.'));
    else if (result === 'checking-connectors') toast(document.getElementById('updateReadinessCard') ? t('Plugin checks requested. Any remaining steps are shown in Update status.') : t('Checking…'));
    else if (result === 'confirm') toast(t('Update postponed. You can keep working.'));
  } catch (error) {
    updateAllError = error instanceof Error ? error.message : String(error);
  } finally {
    updateAllButton.disabled = false;
    updateAllButton.removeAttribute('aria-busy');
    ui(updateAllButton, 'textContent', () => t('Update all'));
    if (state) paintUpdateReadiness(state, updateAllError);
  }
});

/**
 * Install the update that is already downloaded.
 *
 * The app quits to do it — that is the only moment an installer can replace files nothing is
 * holding open — so say so before it happens rather than leaving a window that vanishes on a
 * click looking like a crash. Both buttons are the same action; either can be the one pressed.
 */
function installUpdate(): void {
  toast(t("Installing the update. Chat On Steroids closes and starts again as the new version."));
  void run(api.installUpdate());
}

$('updateInstall').addEventListener('click', installUpdate);
$('installUpdate').addEventListener('click', installUpdate);
$('connectionPopoverToggle').addEventListener('click', () => void toggleConnection());
$('wizConnect').addEventListener('click', () => void toggleConnection());
// #1833: Setup's last step offers the first-run tour once; Settings replays it.
// The answer counts in this window at once, before the saved setting comes back in a state push.
let tourAnswered = false;
const tour = initTour({ markDone: async () => {
  tourAnswered = true;
  const reply = await api.markTourDone().catch(() => null);
  if (reply?.ok) return true;
  toast(t("The tour choice couldn't be saved, so it may be offered again."));
  return false;
} });
// A replay from Settings starts on the next frame; leaving chat before it cancels it too (CodeRabbit).
let tourFrame = 0;
stopTour = () => { if (tourFrame) cancelAnimationFrame(tourFrame); tourFrame = 0; tour.stop(); };
$('readyStart').addEventListener('click', () => {
  showTab('chat');
  if (state && state.config.ui.tourDone !== true && !tourAnswered) tour.offer();
});
$('takeTour').addEventListener('click', () => {
  showTab('chat');
  // After the chat view has laid out, so each step finds its control on screen.
  if (tourFrame) cancelAnimationFrame(tourFrame);
  tourFrame = requestAnimationFrame(() => { tourFrame = 0; tour.start(); });
});
$('showCosBrowser').addEventListener('click', event => void run(
  (event.currentTarget as HTMLElement).dataset.signedIn === 'true' ? api.signOutChatGpt() : api.showCosBrowser()));
$('chromeProfile').addEventListener('focus', () => void refreshChromeProfileChoices());
$('chromeProfile').addEventListener('change', () => void save());
/** Setup's browser choice is the same save as choosing it in Settings, so both share one rule. */
function chooseChatBrowser(browser: ChatBrowser): void {
  const choice = $<HTMLSelectElement>('chatBrowser');
  if (choice.value === browser) return;
  choice.value = browser;
  choice.dispatchEvent(new Event('change', { bubbles: true }));
}
$('pickBinary').addEventListener('click', async () => {
  const next = await run(api.pickBinary());
  if (next) apply(next);
});


for (const id of ['copyLog', 'copyLogText']) {
  $(id).addEventListener('click', async () => {
    const text = await run(api.getLogText());
    if (text === null) return;
    const copied = await run(api.writeClipboard(text));
    if (copied) toast(t('Activity copied'));
  });
}

// One file for a bug report; the main process removes personal details and shows the saved file.
const diagnosticsButtons = [$<HTMLButtonElement>('saveDiagnosticsReport'), $<HTMLButtonElement>('updateDiagnosticsReport')];
async function saveDiagnosticsReport(): Promise<void> {
  if (diagnosticsButtons.some(button => button.disabled)) return;
  for (const button of diagnosticsButtons) button.disabled = true;
  try {
    const result = await run(api.saveDiagnosticsReport());
    if (result?.saved) toast(t('Diagnostics report saved as {0}. Read it before you share it.', [result.name]));
  } catch (error) {
    toast(t(error instanceof Error ? error.message : String(error)));
  } finally {
    for (const button of diagnosticsButtons) button.disabled = false;
  }
}
for (const button of diagnosticsButtons) button.addEventListener('click', () => void saveDiagnosticsReport());
$('sendFeedback').addEventListener('click', () => openFeedback());

$('copyLogJson').addEventListener('click', async () => {
  const text = await run(api.getLogJson());
  if (text === null) return;
  const copied = await run(api.writeClipboard(text));
  if (copied) toast(t('Activity JSON copied'));
});

// The API key is written on blur so it is not saved keystroke by keystroke.
for (const id of ['tunnelId', 'desktopTunnelId', 'apiKey']) $(id).addEventListener('input', paintSetupFields);
function storeSetupApiKeyDraft(): Promise<boolean> {
  const input = $<HTMLInputElement>('apiKey');
  const submitted = input.value;
  if (submitted === '') return Promise.resolve(true);
  const owner = state?.config.tunnel.profileId;
  setupKeySave = (async () => {
    const next = await run(api.setApiKey(submitted, owner));
    if (next) {
    // Do not erase a newer value typed while safeStorage/IPC was still resolving the previous
    // blur. On failure keep the submitted value too, so the user can retry instead of losing it.
      if (state?.config.tunnel.profileId === owner) {
        if (input.value === submitted) input.value = '';
        apply(next);
      }
      toast(t('API key stored'));
    }
    return next !== null;
  })();
  return setupKeySave;
}
$('apiKey').addEventListener('blur', () => { void storeSetupApiKeyDraft(); });

/**
 * Store the Tunnel ID and API key still typed into Setup before connecting. Blur and change are
 * conveniences; a Connect click must work without them.
 */
async function persistSetupDraftsForConnection(): Promise<boolean> {
  if (!state) return false;
  await settingsSaveQueue;
  if (!state) return false;
  if ($<HTMLInputElement>('tunnelId').value.trim() !== state.config.tunnel.tunnelId) await save();
  await settingsSaveQueue;
  if (!state || $<HTMLInputElement>('tunnelId').value.trim() !== state.config.tunnel.tunnelId) return false;
  // A blur right before the click may already own this write; drain it, then store a newer draft.
  await setupKeySave;
  if ($<HTMLInputElement>('apiKey').value !== '' && !(await storeSetupApiKeyDraft())) return false;
  await setupKeySave;
  return state !== null && missingStep(state) === null;
}

$('removeApiKey').addEventListener('click', async () => {
  const next = await run(api.setApiKey('', state?.config.tunnel.profileId));
  if (next) {
    apply(next);
    toast(t('API key removed'));
  }
});

for (const id of [
  'autoConnect',
  'startAtLogin',
  'keepAwake',
  'minimizeToTray',
  'showTrayIcon',
  'developerMode',
  'playfulStatus',
  'playfulContinue',
  'announceTurns',
  'followOutput',
  'showMessageTimes',
  'followUp',
  'enterSends',
  'turnNotifications',
  'soundCues',
  'mentionCore',
  'mentionPlugins',
  'controlApiEnabled',
  'controlApiAllowActions',
  'codeCheckpoints',
  'mcpPersistentUrls',
  'mcpSuppressUnattributedNotices',
  'privacyScreenshots',
  'phonePushEnabled',
  'phonePushTopic',
  'phonePushServer',
  'phonePushNeedsYou',
  'phonePushFailures',
  'phonePushFinished',
  'phonePushAway',
  'phonePushQuiet',
  'phonePushDetails',
  'telegramSteer',
  'secretsShield',
  'tunnelKind',
  'tunnelId',
  'desktopTunnelId',
  'connectorSuffix',
  'sendCheckUrl'
]) {
  $(id).addEventListener('change', () => void save());
}
$('sendCheckUrl').addEventListener('input', () => { sendCheckValid(); });
$('connectorSuffix').addEventListener('input', () => { connectorSuffixValid(); });
// #1802: turning sounds on plays one, so the person hears what they chose.
// Switching sounds on plays a sample, unless it is the quiet hours the switch promises to follow.
$('soundCues').addEventListener('change', event => {
  if ((event.target as HTMLInputElement).checked && !inQuietHours(state?.config.ui.phonePush?.quietHours ?? null, new Date())) playSoundCue('finished');
});
api.onSoundCue?.(playSoundCue);

/**
 * A plain web link outside the chat (the Usage price links, Send feedback's guide link): the window
 * denies new windows, so without this it did nothing (design audit 2026-11-01). Chat links route
 * themselves and mark the click handled; the main process validates the address again.
 */
function openPlainWebLink(event: MouseEvent): void {
  const anchor = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href]');
  if (!anchor || event.defaultPrevented || !/^https?:\/\//i.test(anchor.href)) return;
  event.preventDefault();
  void run(api.openLink(anchor.href, { external: true }));
}
document.addEventListener('click', (event) => {
  const target = event.target as HTMLElement;
  if (!target.closest('.connection-anchor') && !$('connectionPopover').contains(target) && !$('connectionPopover').hidden) setConnectionPopover(false);
  const external = target.closest<HTMLElement>('[data-link-external]');
  if (external?.dataset.linkExternal) void run(api.openLink(external.dataset.linkExternal, { external: true }));
  const link = target.closest<HTMLElement>('[data-link]');
  if (link?.dataset.link) void run(api.openLink(link.dataset.link));
  openPlainWebLink(event);
});
// A middle-click on the same links (auxclick), so it opens in the browser instead of being denied
// (CodeRabbit on #2011). Chat links handle their own middle-click and mark it handled.
document.addEventListener('auxclick', event => { if (event.button === 1) openPlainWebLink(event); });
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || $('connectionPopover').hidden) return;
  setConnectionPopover(false);
  $('sidebarConnection').focus();
});

$('bridgeDownload').addEventListener('click', () => void run(api.downloadExtension()));
$('updateExtension').addEventListener('click', () => {
  step('browser').hidden = false;
  openSetupStep('browser');
});

api.onStateChanged(apply);
// Lines logged while the startup snapshot loads arrive live and are in the snapshot too. Hold
// them until it lands, so each shows once and after the lines that came before it.
let heldLogLines: LogEntry[] | null = [];
api.onLogEntry(entry => { if (heldLogLines) heldLogLines.push(entry); else addLogLine(entry); });
api.onSwarmChanged(paintAgentFilter);

async function refresh(): Promise<void> {
  const next = await run(api.getState());
  if (next) apply(next);
}

buildGroups();
initSidebarResize();
const shortcutsDialog = initShortcutsDialog({ enterSends: () => state?.config.ui.enterSends !== false });
initAppShortcuts({
  newChat: $('newChat'),
  settings: $('workspaceSettings'),
  settingsShown: () => document.querySelector<HTMLElement>('.app')?.dataset.screen === 'settings'
});
const viewMenu = initViewMenu({
  search: openChatSearch,
  shortcuts: shortcutsDialog.open,
  cosBrowser: () => state?.config.ui.chatBrowser === 'cos',
  showCosBrowser: () => void run(api.showCosBrowser()),
  pets: { toggle: () => pet.toggle(), visible: () => pet.isVisible() },
  zoom: { step: delta => zoom(zoomFactor + delta), reset: () => zoom(1), percent: () => zoomFactor * 100 }
});
initUsage();
const refitSetupRail = watchSetupRailLabels(document.querySelector<HTMLElement>('.setup-rail'));
if (refitSetupRail) onAppearanceChanged(refitSetupRail);
initPlugins(apply);
initPets(api, pet);
openSkillsLibrary = initSkillsLibrary(api);
initBrowserPreferences();
initChat({ save: () => save(), state: () => state, palette: {
  showChat: () => showTab('chat'),
  actions: () => [
    { label: () => t('Keyboard shortcuts'), keys: () => paletteKeys('Keyboard shortcuts'), run: () => shortcutsDialog.open() },
    { label: () => t('Settings'), keys: () => paletteKeys('Settings'), run: () => $('workspaceSettings').click() }
  ],
  // By the setting's own name only, word by word: a match in a description or a page name, or an
  // explanatory sentence the page shows in a setting's place, reads as noise next to chats.
  settings: query => searchSettings(collectSettings(document), query)
    .filter(entry => !/[.!?…]$/.test(entry.title) && matchesWords(entry.title, query))
    .map(entry => ({ title: entry.title, place: [entry.page, entry.section].filter(Boolean).join(' › '), open: () => settingsSearch.reveal(entry) }))
} });
/** The keys the shortcuts dialog prints for one of its rows, by its English name. */
function paletteKeys(name: string): string[] {
  return shortcutGroups(() => state?.config.ui.enterSends !== false).flatMap(group => group.rows).find(row => row.label() === t(name))?.keys() ?? [];
}

void (async () => {
  await refresh();
  // A first run has nothing set up, so open on the wizard rather than an empty Home.
  showTab(state && missingStep(state)?.step === 'folder' ? 'setup' : 'chat');
  // What's New after a real update (#1172); a first run on the Setup wizard has nothing new to show.
  const started = state as AppState | null;
  if (started && missingStep(started)?.step !== 'folder') initWhatsNew(started.update.current, started.config.ui.lastSeenVersion);
  const entries = await run(api.getLog());
  const key = (entry: LogEntry): string => `${entry.time}\0${entry.level}\0${entry.agent ?? ''}\0${entry.message}`;
  const shown = new Map<string, number>();
  for (const entry of entries ?? []) { addLogLine(entry); shown.set(key(entry), (shown.get(key(entry)) ?? 0) + 1); }
  const held = heldLogLines ?? [];
  heldLogLines = null;
  for (const entry of held) {
    const left = shown.get(key(entry)) ?? 0;
    if (left > 0) shown.set(key(entry), left - 1); else addLogLine(entry);
  }
  paintFeedEmpty();
  const swarm = await run(api.getSwarm());
  if (swarm) paintAgentFilter(swarm);
})();
