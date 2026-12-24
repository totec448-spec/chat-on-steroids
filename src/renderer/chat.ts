import { ageOf, countdownClock } from '../shared/age.js';
import { DEFAULT_CHAT_PERSONALITY, DEFAULT_CHAT_WRITING_STYLE, MAX_CHAT_STYLE_CHARS } from '../shared/chat-style.js';
import { hasProviderDirective, resolvedCapture, withoutProviderDirectives } from '../shared/content-reference.js';
import { completedDilText } from '../shared/dil-tables.js';
import { markdownCodeRanges } from '../shared/markdown-code.js';
import { markdownVisibleText } from '../shared/markdown-text.js';
import { providerEntitiesAsMarkdown } from '../shared/content-reference.js';
import { initChatSearch, type PaletteSetting, type ChatSearch } from './chat-search.js';
import { type PaletteAction } from './palette.js';
import { shortcutGroups } from './shortcuts-dialog.js';
import { initChatFind } from './chat-find.js';
import { initQuoteSelection, type QuoteSelection } from './quote-selection.js';
import { initChatCycle } from './chat-cycle.js';
import { createWorkspaceTerminal } from './workspace-terminal.js';
import { sendTerminalSelection } from './terminal-selection.js';
import { createWorkspaceDocks } from './workspace-docks.js';
import { currentLanguage, neutralMarkup, ui, t, tn } from './i18n.js';
import { isAppNoteKey } from '../shared/app-notes.js';
import { APP_COMMANDS, initSkills } from './skills.js';
import { imageStorageButton } from './image-storage.js';
import { applyChatModels, applyComposerSessionModel, initChatModels, confirmedComposerModel, composerSendModel, ensureComposerModel, chatModelName } from './chat-models.js';
import { marked, Marked, type TokenizerAndRendererExtension } from 'marked';
import { safeExternalLink } from '../shared/external-link.js';
import { AGENT_STATE_WORDS, createAgentPanel, workerName, workerSlotLimit } from './agent-panel.js';
import type { ChatGroup, ChatGroupsState } from '../shared/chat-groups.js';
import { chatGroupName, chatGroupOf } from '../shared/chat-groups.js';
import { requestName } from './name-dialog.js';
import { KIND_ICON } from './agent-activity.js';
import { createFilePanel } from './file-panel.js';
import { initCommitDialog } from './commit-dialog.js';
import { renderAgentPlan } from './agent-plan.js';
import { keepStepFocus, renderUserRequestsDock, userRequestCard, type UserRequestActions } from './user-requests.js';
import { USER_REQUEST_ID, type UserRequestView } from '../shared/user-requests.js';
import { userPromptText } from '../shared/user-prompt.js';
import { messageReaction, withoutMessageReaction } from '../shared/message-reaction.js';
import { goalErrorMessage } from '../shared/goal-errors.js';
import type { GoalModel } from '../shared/goal-reasoning.js';
import { renderGoalReasoning } from './goal-reasoning.js';
import { MAX_TASK_REQUEST_CHARS, taskRequestProblem } from '../shared/task-progress.js';
import { shownSessionTitle } from './session-title.js';
import { preserveTimelineViewport, ROUNDING_PX } from './timeline-scroll.js';
import { createSidebarOrder, SIDEBAR_PROJECT_SCOPE } from './sidebar-order.js';
import { dateSections, type DateSection } from './date-sections.js';
import { createSidebarPins, pinnedSortScope } from './sidebar-pins.js';
import { createComposerDrafts } from './composer-drafts.js';
import { createSelectedTabFollow } from './selected-tab-follow.js';
import { createSidebarCompletionState } from './sidebar-completion.js';
import { toolResultText } from './tool-result.js';
import { renderEditCards } from './tool-artifacts.js';
import { chatErrorPresentation, duplicateChatErrors } from './chat-error.js';
import { renderRecoveryCountdowns } from './recovery.js';
import { recoveryEpisode, type EpisodeItem, type RecoveryEpisode } from './recovery-episode.js';
import { CUSTOM_CONTINUE_MAX_CHARS, type RecoveryCountdown } from '../shared/recovery.js';
import { communicationTitle, foldAgentCommunication, participatingWorkers, workerAvatar } from './agent-communication.js';
import { structureTimeline, type RoundPart } from './timeline-rounds.js';
import type { TurnTrace } from '../shared/turn-trace.js';
import { initContextMeter, paintContextMeter } from './context-meter.js';
import { initUsageChip } from './usage-chip.js';
import { installComposerDockMotion, installComposerHeightMotion } from './composer-motion.js';
import { sanitizeHtmlTree } from './sanitize-html.js';
import { drawMath, mathExtensions, separateDisplayMath, type MathSlots } from './math.js';
import { installFormulaMenu } from './formula-menu.js';
import { chatUsesProModel, DEFAULT_HELPER_CHAT_MODEL, isAstraModel } from '../shared/chat-models.js';
import { supportsFinishAutomation } from '../shared/finish.js';
import { answerActionAnchors } from '../shared/markdown-export.js';
import type { InputImage, InputAttachment, InputAutomation } from '../shared/input.js';
import { authoredTextOf, injectableAttachments, queuedFollowup, MAX_INPUT_IMAGES } from '../shared/input.js';
import type { InputArgs, InputEntry } from '../main/session/input.js';
import type { DictationEvent } from '../shared/dictation.js';
import { PROJECT_COLORS, type LocalProject, type ProjectColor } from '../shared/projects.js';
import type { TaskProgress } from '../shared/task-progress.js';
import type { RunningExecProcess } from '../shared/background-exec.js';
/**
 * Desktop chat workspace: recorded prose/tool truth, exact-session controls and a composer.
 * The extension remains the ChatGPT transport; main owns permissions, delivery, Goal and
 * compaction. The renderer crosses only the fixed preload API and scopes async views to
 * the selected session generation. Token and cost values remain explicitly estimates.
 */

import type {
  AgentState,
  Handoff,
  MessageReference,
  RunningToolActivity,
  SessionBookmark,
  SessionChange,
  SessionEvent,
  SessionSearchLocation,
  SessionSummary,
  StoredText,
  SwarmState,
  WorkerWorktreeCleanupOffer,
  TokenPressure,
  RecordingStorageLimitGiB
} from '../shared/session.js';
import {
  ATTRIBUTION_LABELS,
  BOOKMARK_EXCERPT_MAX,
  CHAT_ACTIVE_MS,
  committedResumeAncestorsFromSummary,
  continuationMarkerOf,
  DEFAULT_RECORDING_STORAGE_GIB,
  isUnattributedSession,
  RECORDING_STORAGE_LIMITS_GIB,
  STUCK_SUMMARY_MS,
  TURN_OUTCOME_LABELS,
  foldProgress,
  toolCallSummary
} from '../shared/session.js';
import { authoredTimeOf, chronological, positionOf, residenceOf } from '../shared/chronology.js';
import { recentChatActivity, sessionWorkingAt, workerReportedFinish } from '../shared/session-activity.js';
import {
  DEFAULT_GOAL_MODEL,
  DEFAULT_GOAL_LOOP_SYSTEM_PROMPT,
  DEFAULT_GOAL_OBJECTIVE_SYSTEM_PROMPT,
  DEFAULT_GOAL_SYSTEM_PROMPT,
  MAX_GOAL_SYSTEM_PROMPT_CHARS
} from '../shared/goal.js';
import { DEFAULT_HANDOFF_LENGTH, DEFAULT_HANDOFF_PROMPT, HANDOFF_LENGTHS, MAX_COMPACT_FOCUS_CHARS, MAX_HANDOFF_PROMPT_CHARS, type HandoffLength } from '../shared/handoff.js';
import { browserExtensionRequired, type AppState, type Config } from '../shared/types.js';
import { $, ago, clockTime, compactAgeText, compactNumber, disclosureChevron, el, elapsedDurationText, icon, rowTime, run, setIcon, toast } from './dom.js';
import { APPROVAL_ANSWERED_TEXT, APPROVAL_PROGRESS_PREFIX, APPROVAL_REPAIR_DEFERRED_TEXT, APPROVAL_SCOPE_IDLE_MS, APPROVAL_SCOPE_MAX_USES, APPROVAL_WAITING_TEXT, type ApprovalCardView } from '../shared/approval-wait.js';
import { STRICT_REFUSAL_PROGRESS_PREFIX, UNPROVEN_WORKER_NOTICE, UNTRUSTED_NOTICE, UNTRUSTED_WORKER_NOTICE } from '../shared/trust-notices.js';
import { closeRowMenu, onRowMenuChange, openRowMenu, rowMenuOpenFor, refreshRowMenu, toggleRowMenu, type RowMenuItem, type RowMenuOptions } from './row-menu.js';
import { createSearchPopup } from './search-popup.js';
import { holdToTalkShortcut, holdToTalkSupported, primaryShortcut } from './shortcuts.js';
import { initSshProjectDialog } from './ssh-project-dialog.js';
import { keyBelongsElsewhere, nextOwnMessage } from './message-jumps.js';
import { loadedTurnChanges, renderTurnChanges } from './turn-changes.js';
import { initSharePage } from './share-page.js';
import { initFeedbackDialog } from './feedback-dialog.js';
import { createChatgptProjectPicker } from './chatgpt-project-picker.js';
import { openRelatedFolders } from './related-folders-dialog.js';
import { initScheduleDialog } from './schedule-dialog.js';
import { nextRunAfter, sameLocalDay, type ScheduleRepeat } from '../shared/schedule.js';
import { localToolDetail, localToolMetric, localToolTitle } from './tool-titles.js';

const api = window.api;
let chatSearch: ChatSearch | null = null;
let chatFind: ReturnType<typeof initChatFind> | null = null;
let quoteSelection: QuoteSelection | null = null;


/**
 * How close to the end of the model list counts as asking for the next page, in pixels.
 * A little over one row, so the fetch starts while there is still something to read.
 */
const GOAL_SCROLL_MARGIN = 72;
/** Page size and bounded staging capacity. A page is not a viewport: hundreds of
 * collapsed tool records can occupy less space than one authored message. */
const MAX_TIMELINE_ROWS = 160;
const TIMELINE_BATCH_SIZE = 30;
const MAX_RENDERED_HTML_CHARS = 256 * 1024;
const SESSION_PAGE_SIZE = 60;
const SESSION_SCROLL_MARGIN = 72;

/**
 * Which agent's events the timeline is showing.
 *
 * `null` is everything. `UNATTRIBUTED` is its own bucket rather than being folded into
 * "all", because a call this app could not tie to any agent is a real category — with
 * ChatGPT's stateless connector it is the *default* category — and hiding it inside the
 * total would let a filtered view look complete when it is not.
 */
const UNATTRIBUTED = '\u0000unattributed';
let agentFilter: string | null = null;
/** The session the current filter was chosen in; selecting a different one resets it. */
let filterFor: string | null = null;

interface Deps {
  /** The renderer's single save path — reads every control, including ours. */
  save: () => Promise<boolean>;
  state: () => AppState | null;
  /** #1884: what ⌘K offers besides chats that main.ts owns (Settings, Keyboard shortcuts, settings search). */
  palette?: { actions(): PaletteAction[]; settings(query: string): PaletteSetting[]; showChat?(): void };
}

let deps: Deps;
let visible = false;

let sessions: SessionSummary[] = [];
let webTitleSettingsRevision = 0;
let pressure = new Map<string, TokenPressure>();
let sessionTotal = 0;
let sessionPageCursor: { updatedAt: number; id: string } | null = null;
let sessionPageLoading = false;
/** True after the user has explicitly paged beyond the newest page. */
let loadedOlderSessions = false;
/**
 * Where each project's own history continues (#1190): absent until the project was first
 * expanded, a cursor while it has older chats that are not loaded, null once all of them are.
 */
const projectHistory = new Map<string, { cursor: { updatedAt: number; id: string } | null; asked: boolean; loading: boolean; failed?: boolean }>();
let activeId: string | null = null;
let selectedId: string | null = null;
/** #1826: the chat's schedule dialog, opened from its ⋯ menu and its schedule line. */
let scheduleDialog: { open(sessionId: string, draft: string): Promise<void> } | null = null;
let newChatSelected = true;
let selectedProjectId: string | null = null;
/** Branch in new chat (#482): the reply the new chat being written will branch from, if any. */
let newChatBranch: { sessionId: string; conversationId: string; messageId: string; title: string } | null = null;
/**
 * Edit & resubmit (#365): the question the composer is editing, how many messages after it ChatGPT's
 * edit replaces, and the draft the composer held before, given back when the edit ends.
 */
let editingQuestion: { sessionId: string; messageId: string; later: number; previousDraft: string } | null = null;
/** ChatGPT's own conversation and message ids; a synthetic interim id is never a branch point. */
const NATIVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let projects: LocalProject[] = [];
/** Window-local disclosure intent. Project groups start closed until the user or selection opens one. */
const expandedProjects = new Set<string>();
/** Chat groups inside projects (#1038): loaded once, replaced by every change's reply. */
let chatGroups: ChatGroupsState = { version: 1, groups: [], members: {} };
/** Groups the person closed; a new group, or one holding the open chat, shows open. */
const collapsedGroups = new Set<string>();
const groupVisibleCounts = new Map<string, number>();
/** A chat group's drag scope among its project's groups, and the scope of its own chats. */
const chatGroupsScope = (projectId: string): string => `groups:${projectId}`;
const chatGroupScope = (groupId: string): string => `group:${groupId}`;

/** A project's groups, in the order the person gave them. */
function projectChatGroups(projectId: string): ChatGroup[] {
  const groups = chatGroups.groups.filter(group => group.projectId === projectId);
  return sidebarOrder ? sidebarOrder.ordered(chatGroupsScope(projectId), groups) : groups;
}

/** The sidebar list a chat sorts in: its group, its project, or the main list (''). */
function chatSortList(entry: SessionSummary): string {
  const group = chatGroupOf(chatGroups, entry);
  return group && projectGroup(entry.projectId) === group.projectId ? chatGroupScope(group.id) : projectGroup(entry.projectId) ?? '';
}

async function applyChatGroups(reply: Promise<{ ok: true; data: ChatGroupsState } | { ok: false; error: string }>): Promise<boolean> {
  const next = await run(reply);
  if (!next) return false;
  chatGroups = next;
  paintSessions();
  return true;
}

function askChatGroupName(title: string, confirm: string, initial = ''): Promise<string | null> {
  return requestName({
    title, confirm, initial, maxLength: 240,
    validate: value => chatGroupName(value) ? null : t('A group name needs 1 to 60 characters')
  });
}

/** Asks for a name, creates the group in its project, opens it, and moves `sessionId` into it when given. */
async function newChatGroup(projectId: string, sessionId: string | null = null): Promise<void> {
  const name = await askChatGroupName(t('New group'), t('Create'));
  if (!name) return;
  const created = await run(api.createChatGroup(projectId, name));
  if (!created) return;
  chatGroups = created.state;
  expandedProjects.add(projectId);
  collapsedGroups.delete(created.group.id);
  if (sessionId) await applyChatGroups(api.assignChatGroup(sessionId, created.group.id));
  else paintSessions();
}

async function renameChatGroup(group: ChatGroup): Promise<void> {
  const name = await askChatGroupName(t('Rename group'), t('Rename'), group.name);
  if (name && chatGroupName(name) !== group.name) await applyChatGroups(api.renameChatGroup(group.id, name));
}

/** Removes a group; its chats stay in the project, ungrouped, and nothing about them changes. */
async function deleteChatGroup(group: ChatGroup): Promise<void> {
  if (await applyChatGroups(api.deleteChatGroup(group.id))) toast(t('Group deleted. Its chats stay in the project.'));
}

/**
 * Moves a main chat, with its sub-agents, to a project or out of one (#1919), and offers Undo. Only
 * in this app: a linked ChatGPT Project keeps the conversation where it was, and the toast says so.
 */
async function moveChatToProject(sessionId: string, projectId: string | null, groupId?: string | null, undo = false): Promise<void> {
  const moved = await run(api.moveChatProject(sessionId, projectId, groupId));
  if (!moved) return;
  chatGroups = moved.groups;
  if (projectId) expandedProjects.add(projectId);
  if (groupId) collapsedGroups.delete(groupId);
  await loadSessions();
  // Rows the sidebar already shows take the moved chats' new summaries, also from older history.
  const shown = (moved.summaries ?? []).filter(summary => sessions.some(row => row.id === summary.id));
  if (shown.length) { mergeSessionRows(shown); paintSessions(); }
  if (selectedId !== null && (selectedId === sessionId || shown.some(summary => summary.id === selectedId) ||
      sessions.find(row => row.id === selectedId)?.origin?.fromSessionId === sessionId)) paintDetail(false);
  if (undo) { toast(t('Move undone')); return; }
  const project = projectId ? projects.find(row => row.id === projectId) : undefined;
  const linked = [moved.from, projectId].some(id => id && projects.find(row => row.id === id)?.chatgpt?.state === 'linked');
  const message = project ? t('Moved to {0}', [project.name]) : t('Moved out of its project');
  toast(linked ? `${message}. ${t('ChatGPT keeps it where it was.')}` : message,
    { label: t('Undo'), run: () => void moveChatToProject(sessionId, moved.from, moved.fromGroup, true) });
}

/** The chat menu's Move to project (#1919): any main chat, into a listed project or out of one. */
function moveToProjectMenuItems(summary: SessionSummary): RowMenuItem[] {
  if (summary.origin?.kind === 'worker' || summary.origin?.kind === 'helper' || isUnattributedSession(summary)) return [];
  // Rows build their menus on every paint: the project lookups wait until the submenu opens.
  if (!summary.projectId && !projects.some(project => !project.ungrouped)) return [];
  return [{
    action: 'move-to-project', icon: 'i-folder', label: () => t('Move to project'),
    title: () => t("Move this chat to a project; its commands then run in that project's folder"),
    submenu: () => {
      const current = projectGroup(summary.projectId);
      const listed = projects.filter(project => !project.ungrouped);
      return [
      ...listed.map(project => ({
        action: `project-${project.id}`, checked: current === project.id, label: () => project.name,
        run: () => { if (current !== project.id) void moveChatToProject(summary.id, project.id); }
      } satisfies RowMenuItem)),
      { action: 'project-none', separated: listed.length > 0, checked: !current, label: () => t('No project'),
        run: () => { if (summary.projectId) void moveChatToProject(summary.id, null); } }
      ];
    }
  }];
}

/** The chat menu's group items, for a main chat of a project. */
function chatGroupMenuItems(summary: SessionSummary): RowMenuItem[] {
  const projectId = projectGroup(summary.projectId);
  // Kept by session id: a new chat still waiting for its conversation can be grouped too (#1759).
  if (!projectId || summary.origin?.kind === 'worker' || isUnattributedSession(summary)) return [];
  const current = chatGroupOf(chatGroups, summary);
  const groups = projectChatGroups(projectId);
  return [{
    action: 'move-to-group', icon: 'i-group', label: () => t('Move to group'), title: () => t('Sort this chat into a group of its project'),
    submenu: () => [
      ...groups.map(group => ({
        action: `group-${group.id}`, checked: current?.id === group.id, label: () => group.name,
        run: () => { if (current?.id !== group.id) void applyChatGroups(api.assignChatGroup(summary.id, group.id)); }
      } satisfies RowMenuItem)),
      { action: 'group-new', icon: 'i-plus', separated: groups.length > 0, label: () => t('New group…'), run: () => void newChatGroup(projectId, summary.id) }
    ]
  }, ...(current ? [{
    action: 'remove-from-group', icon: 'i-x', label: () => t('Remove from group'), title: () => t('Keep this chat in its project without a group'),
    run: () => void applyChatGroups(api.assignChatGroup(summary.id, null))
  } satisfies RowMenuItem] : [])];
}
const projectVisibleCounts = new Map<string, number>();
function projectGroup(id: string | null | undefined): string | null {
  return id && !projects.find(project => project.id === id)?.ungrouped ? id : null;
}
/** The row's "⋯" button as the sidebar holds it now; repaints replace it. */
function rowMenuButton(owner: string): HTMLElement | null {
  return [...document.querySelectorAll<HTMLElement>('[data-row-menu]')].find(button => button.dataset.rowMenu === owner) ?? null;
}

/** Projects whose color or removal is being saved: their choices wait for the answer. */
const savingProjectColor = new Set<string>();
const removingProject = new Set<string>();

/** A project's menu: its color (a submenu) and taking it off the sidebar. A new chat has its own button on the row. */
function projectMenuItems(id: string): RowMenuItem[] {
  const color = projects.find(row => row.id === id)?.color ?? null;
  const link = projects.find(row => row.id === id)?.chatgpt;
  const shieldOff = projects.find(row => row.id === id)?.secretsShieldOff === true;
  const shieldEverywhere = deps.state()?.config.ui.secretsShield !== false;
  return [
    // The row's + button, here too, as a context menu holds every action (#1919).
    { action: 'chat-new', icon: 'i-plus', label: () => t('New chat'), title: () => t('New chat in this project'), run: () => selectNewChat(id) },
    { action: 'group-new', icon: 'i-group', label: () => t('New group'), title: () => t('Add a group to sort this project\'s chats'),
      run: () => void newChatGroup(id) },
    // A project without a ChatGPT Project, or whose creation failed, can take a new or an existing one (#1756).
    ...(!link || link.state === 'failed' || link.state === 'uncertain' ? [{
      action: 'chatgpt-link', icon: 'i-folder',
      label: () => t('Choose a ChatGPT Project…'),
      title: () => t('Use a new or an existing ChatGPT Project for this project\'s chats'),
      run: () => { const project = projects.find(row => row.id === id); if (project) void chatgptProjectPicker.offer(project, 'menu'); }
    } satisfies RowMenuItem] : []),
    // A linked one can be changed or let go (Haz on #1757); unlinking deletes nothing in ChatGPT.
    ...(link?.state === 'linked' ? [{
      action: 'chatgpt-change', icon: 'i-swap',
      label: () => t('Change ChatGPT Project…'),
      title: () => t('Use another or a new ChatGPT Project for this project\'s new chats'),
      run: () => { const project = projects.find(row => row.id === id); if (project) void chatgptProjectPicker.offer(project, 'menu'); }
    } satisfies RowMenuItem, {
      action: 'chatgpt-unlink', icon: 'i-unlink',
      label: () => t('Unlink ChatGPT Project'),
      title: () => t('New chats start outside any ChatGPT Project. The Project and its chats stay in ChatGPT.'),
      run: () => void unlinkChatgptProjectOf(id)
    } satisfies RowMenuItem] : []),
    // Only when its native ChatGPT Project could not be created; otherwise nothing about it shows.
    ...(link?.state === 'failed' || link?.state === 'uncertain' ? [{
      action: 'chatgpt-retry', icon: 'i-retry', disabled: retryingChatgptProject.has(id),
      label: () => t('Retry ChatGPT Project'),
      title: () => link.state === 'uncertain'
        ? t('ChatGPT may already have created it; retrying can leave a second Project')
        : t('Create this project in ChatGPT again'),
      run: () => void retryChatgptProject(id)
    } satisfies RowMenuItem] : []),
    // Only while one of its chats shows New response, so the menu does not offer what does nothing.
    ...(sessions.some(entry => newResponse(entry) && projectGroup(entry.projectId) === id) ? [{
      action: 'mark-seen', icon: 'i-checks', label: () => t('Mark all as seen'),
      title: () => t("Clear New response from this project's finished chats"), run: () => markAllSeen(id)
    } satisfies RowMenuItem] : []),
    {
      action: 'color', icon: 'i-palette', label: () => t('Color'), title: () => t('Change project color'),
      submenu: () => ([null, ...PROJECT_COLORS] as const).map(choice => ({
        action: `color-${choice ?? 'none'}`, swatch: choice ?? '', checked: color === choice, disabled: savingProjectColor.has(id),
        label: () => choice ? projectColorName(choice) : t('None'), run: () => void saveProjectColor(id, choice)
      }))
    },
    // #1689: context for this project's chats only; a link, not the groups' folder, so the two never look alike.
    {
      action: 'related-folders', icon: 'i-related', label: () => t('Related folders…'),
      title: () => t('Other approved folders this work also uses'),
      run: () => {
        const project = projects.find(row => row.id === id);
        if (project) void openRelatedFolders(api, project, message => toast(t(message)),
          // The project's own ⋯ button in the tree or the Inbox layout (CodeRabbit on #2092).
          () => rowMenuButton(`project:${id}`));
      }
    },
    // #1797: on unless this project or Settings turned it off; Settings wins, so the switch waits there.
    {
      action: 'secrets-shield', icon: 'i-shield', toggle: true, checked: shieldEverywhere && !shieldOff,
      disabled: !shieldEverywhere || savingProjectShield.has(id), label: () => t('Hide secrets from ChatGPT'),
      title: () => !shieldEverywhere ? t('Off for every project in Settings') : shieldOff
        ? t("This project's tools send keys and tokens to ChatGPT as they are")
        : t("Keys and tokens in this project's tool results are hidden from ChatGPT"),
      run: () => void saveProjectShield(id, !shieldOff)
    },
    {
      action: 'remove', icon: 'i-trash', danger: true, separated: true, disabled: removingProject.has(id),
      label: () => t('Remove'), title: () => t('Remove project from sidebar; keep conversations and files'),
      run: () => void removeProjectFromSidebar(id)
    }
  ];
}

const chatgptProjectPicker = createChatgptProjectPicker({
  api,
  anchor: id => rowMenuButton(`project:${id}`),
  onUpdated: updated => {
    ++sessionsLoadGeneration;
    projects = projects.map(row => row.id === updated.id ? updated : row);
    paintSessions();
    void refreshInputQueue();
  },
  onError: message => toast(t(message)),
  onNotice: message => toast(message)
});

async function unlinkChatgptProjectOf(id: string): Promise<void> {
  const updated = await run(api.unlinkChatgptProject(id));
  if (!updated) return;
  ++sessionsLoadGeneration;
  projects = projects.map(row => row.id === updated.id ? updated : row);
  paintSessions();
  toast(t('Unlinked. The ChatGPT Project stays in ChatGPT.'));
}

const retryingChatgptProject = new Set<string>();
async function retryChatgptProject(id: string): Promise<void> {
  if (retryingChatgptProject.has(id)) return;
  retryingChatgptProject.add(id);
  try {
    const updated = await run(api.retryChatgptProject(id));
    if (!updated) return;
    ++sessionsLoadGeneration;
    projects = projects.map(row => row.id === id ? updated : row);
    paintSessions();
    void refreshInputQueue();
  } finally { retryingChatgptProject.delete(id); }
}

/**
 * Why a new chat of this project is still waiting, while its native ChatGPT Project is being
 * created or could not be; null once it exists or for a project without one.
 */
function chatgptProjectWait(entry: InputEntry): 'chatgpt-project' | 'chatgpt-project-failed' | 'project-removed' | null {
  if (!entry.projectId) return null;
  if (entry.sessionId && sessions.find(session => session.id === entry.sessionId)?.conversationId) return null;
  const project = projects.find(row => row.id === entry.projectId);
  const link = project?.chatgpt;
  if (!link || link.state === 'linked') return null;
  // Removed from the sidebar: nothing creates its ChatGPT Project any more and it has no menu to
  // retry from. Adding the folder again restores both, and the message goes out.
  if (project.ungrouped) return 'project-removed';
  return link.state === 'failed' || link.state === 'uncertain' ? 'chatgpt-project-failed' : 'chatgpt-project';
}

async function saveProjectColor(id: string, choice: ProjectColor | null): Promise<void> {
  const project = projects.find(row => row.id === id);
  if (!project || savingProjectColor.has(id) || (project.color ?? null) === choice) return;
  savingProjectColor.add(id);
  try {
    const updated = await run(api.setProjectColor(id, choice));
    if (!updated) return;
    // Reject list snapshots captured before this newer catalog commit.
    ++sessionsLoadGeneration;
    projects = projects.map(row => row.id === id ? updated : row);
    paintSessions();
  } finally { savingProjectColor.delete(id); }
}

const savingProjectShield = new Set<string>();
async function saveProjectShield(id: string, off: boolean): Promise<void> {
  if (savingProjectShield.has(id)) return;
  savingProjectShield.add(id);
  try {
    const updated = await run(api.setProjectSecretsShieldOff(id, off));
    if (!updated) return;
    ++sessionsLoadGeneration;
    projects = projects.map(row => row.id === id ? updated : row);
    paintSessions();
  } finally { savingProjectShield.delete(id); }
}

async function removeProjectFromSidebar(id: string): Promise<void> {
  if (removingProject.has(id)) return;
  removingProject.add(id);
  try {
    const removed = await run(api.removeProject(id));
    if (!removed) return;
    // Reject list snapshots captured before this newer catalog commit.
    ++sessionsLoadGeneration;
    projects = projects.map(row => row.id === id ? removed : row);
    expandedProjects.delete(id); projectVisibleCounts.delete(id); projectHistory.delete(id);
    if (inboxProject === id) inboxProject = null;
    if (selectedProjectId === id) {
      if (!selectedId) {
        const oldKey = draftKey();
        const authoredDraft = authoredComposerText();
        selectedProjectId = null; selectionGeneration++; chatFind?.selectionChanged(); replaceComposerDraft();
        // Keep the visible draft and its attachments while moving to unfiled.
        inputDrafts.set(draftKey(), authoredDraft); inputDrafts.delete(oldKey); newChatTasks.delete(oldKey);
        skillPicker?.restore();
        const images = imageDrafts.get(oldKey);
        if (images) setDraftAttachments(draftKey(), images);
        else deleteDraftAttachments(draftKey());
        deleteDraftAttachments(oldKey);
        setComposerPlaceholder(() => t('Ask anything…'));
      } else selectedProjectId = null;
    }
    paintSessions(); void refreshInputQueue();
    toast(t('Project removed; conversations kept'));
  } finally { removingProject.delete(id); }
}

/** A project color as people say it, in the interface language. */
function projectColorName(color: ProjectColor): string {
  return { blue: t('Blue'), green: t('Green'), amber: t('Amber'), purple: t('Purple'), rose: t('Rose'), teal: t('Teal') }[color];
}
let workspaceTerminal: ReturnType<typeof createWorkspaceTerminal> | null = null;
/** Opens the bottom Terminal dock without starting a shell; set once the docks exist. */
let openBottomTerminalWithoutNewShell = (): void => undefined;
let rightWorkspaceTerminal: ReturnType<typeof createWorkspaceTerminal> | null = null;
let workspaceDocks: ReturnType<typeof createWorkspaceDocks> | null = null;

function selectedLocalProject(): LocalProject | null {
  if (selectedId) {
    const selected = sessions.find(row => row.id === selectedId);
    const inherited = selected?.origin?.kind === 'worker' && selected.origin.fromSessionId
      ? sessions.find(row => row.id === selected.origin?.fromSessionId)?.projectId : undefined;
    const id = selected?.projectId ?? inherited;
    return id ? projects.find(project => project.id === id) ?? null : null;
  }
  return newChatSelected && selectedProjectId
    ? projects.find(project => project.id === selectedProjectId && !project.ungrouped) ?? null : null;
}
const PROJECT_TASK_PAGE_SIZE = 5;
const PROJECT_TASK_PAGE_INCREMENT = 8;
let sidebarOrder: ReturnType<typeof createSidebarOrder> | undefined;
let sidebarPins: ReturnType<typeof createSidebarPins> | undefined;
/** Only a person's own recorded chats can be pinned; workers live inside their task's row. */
const pinnable = (entry: SessionSummary): boolean => !!entry.conversationId && entry.origin?.kind !== 'worker';
const pinnedChat = (entry: SessionSummary): boolean => pinnable(entry) && sidebarPins?.has(entry.id) === true;
let sidebarCompletion: ReturnType<typeof createSidebarCompletionState> | undefined;
function draftKey(): string { return selectedId ?? (selectedProjectId ? `project:${selectedProjectId}` : 'new'); }
/**
 * The composer's placeholder has several owners (a project's new chat, Plan mode, a chat). Each sets
 * it here; while files are dragged over the window the drop hint stands in for it, and the drag's
 * end shows the current owner's text again, never one saved before the drag (#1884, CodeRabbit).
 */
let fileDragOver = false;
let composerPlaceholder: () => string = () => t('Ask anything…');
function setComposerPlaceholder(read: () => string): void {
  composerPlaceholder = read;
  ui($<HTMLTextAreaElement>('chatInput'), 'placeholder', () => fileDragOver ? t('Drop to attach, up to 20 files') : read());
}
let selectionGeneration = 0;
// Async file import belongs to one visible composer draft, not just to a session key.
// Replacing that draft retires in-flight imports even when navigation returns to the
// same key or a send failure later restores the submitted text.
let composerDraftGeneration = 0;
type ComposerDraftOwner = { key: string; generation: number };
function composerDraftOwner(): ComposerDraftOwner { return { key: draftKey(), generation: composerDraftGeneration }; }
function ownsComposerDraft(owner: ComposerDraftOwner): boolean {
  return owner.key === draftKey() && owner.generation === composerDraftGeneration;
}
function replaceComposerDraft(): void {
  retireDictation(); composerDraftGeneration++; skillPicker?.close(); disarmEscapeStop();
  // A recall ends here too; the same message recalled next must change the live region to be read.
  $('recallAnnounce').textContent = '';
  // So does a finished reply: every chat switch passes here.
  $('turnAnnounce').textContent = ''; turnAnnounceWrite++;
}
let pendingNewInput: { id: string; generation: number } | null = null;
let agentPanel: ReturnType<typeof createAgentPanel> | null = null;
let filePanel: ReturnType<typeof createFilePanel> | null = null;
let reviewPanel: ReturnType<typeof createFilePanel> | null = null;
let commitDialog: ReturnType<typeof initCommitDialog> | null = null;
const expandedWorkers = new Set<string>();
const inputDrafts = createComposerDrafts({
  // A chat's row shows whether it holds a draft, so a draft that comes or goes in a chat other
  // than the open one repaints the list. The open chat's row shows no mark.
  onDraftedChange: key => { if (key !== draftKey() && sessions.some(row => row.id === key)) paintSessions(); },
  // A restart ends an edit the way leaving its chat does: the draft from before it comes back.
  savedText: (key, text) => editingQuestion?.sessionId === key ? editingQuestion.previousDraft : text
});
const newChatTasks = new Map<string, { objective: string; automation: string; loopDelivery: string }>();
const imageDrafts = new Map<string, Array<InputImage | InputAttachment>>();
const startingInputs = new Map<string, InputEntry>();
let publishedDraftAttachments: string | undefined;
function publishDraftAttachments(): void {
  const retained = new Set<string>();
  for (const images of imageDrafts.values()) for (const file of images) if ('id' in file) retained.add(file.id);
  // A send clears its composer before admission. Keep its files until the outbox owns them
  // or a rejected send has restored the draft, even if the person changes chats meanwhile.
  for (const row of startingInputs.values()) for (const file of row.attachments ?? []) retained.add(file.id);
  const ids = [...retained].sort();
  const signature = ids.join(',');
  if (signature === publishedDraftAttachments) return;
  publishedDraftAttachments = signature;
  const retryOnNextChange = () => { if (publishedDraftAttachments === signature) publishedDraftAttachments = undefined; };
  void api.retainDraftAttachments?.(ids).then(result => { if (!result.ok) retryOnNextChange(); }, retryOnNextChange);
}
function setDraftAttachments(key: string, attachments: Array<InputImage | InputAttachment>): void {
  if (attachments.length) imageDrafts.set(key, attachments);
  else imageDrafts.delete(key);
  publishDraftAttachments();
}
function deleteDraftAttachments(key: string): void {
  imageDrafts.delete(key);
  publishDraftAttachments();
}
function setStartingInput(id: string, row: InputEntry): void {
  startingInputs.set(id, row);
  publishDraftAttachments();
}
function forgetStartingInput(id: string): void {
  startingInputs.delete(id);
  publishDraftAttachments();
}
const visibleInputIds = new Set<string>();
// Window-local presentation only: a new incident or changed status is visible again.
const dismissedRecoveryNotices = new Map<string, string>();
// Dismisses presentation only; durable cancellation and late receipts remain in the outbox.
const INPUT_NOTICE_KEY = 'dismissed-input-notices';
const dismissedInputNotices = new Set<string>((() => {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(INPUT_NOTICE_KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string' && id.length <= 64).slice(-100) : [];
  } catch { return []; }
})());
function dismissInputNotice(id: string): void {
  dismissedInputNotices.add(id);
  try { window.localStorage.setItem(INPUT_NOTICE_KEY, JSON.stringify([...dismissedInputNotices].slice(-100))); }
  catch { /* A storage failure still allows dismissal for this window lifetime. */ }
  void refreshInputQueue();
}
function authoredComposerText(): string { return skillPicker?.authoredText() ?? $<HTMLTextAreaElement>('chatInput').value; }
function rememberDraft(): void {
  inputDrafts.set(draftKey(), authoredComposerText());
  if (selectedId === null) newChatTasks.set(draftKey(), {
    objective: $<HTMLTextAreaElement>('sessionObjective').value,
    automation: $<HTMLSelectElement>('chatAutomation').value,
    loopDelivery: $<HTMLSelectElement>('loopDelivery').value
  });
}
let skillPicker: ReturnType<typeof initSkills> | undefined;

// The native microphone/permission/recognizer belongs to main. Renderer only projects
// transcription events into the currently owned composer draft, never into a submit action.
type DictationBridge = {
  dictationSupported?: boolean;
  startDictation?: () => Promise<unknown> | unknown;
  stopDictation?: () => Promise<unknown> | unknown;
  onDictationEvent?: (listener: (event: DictationEvent) => void) => (() => void) | void;
};
type DictationSession = {
  owner: ComposerDraftOwner;
  start: number;
  end: number;
  rendered: string;
  committed: string;
  stopping: boolean;
};
const dictationBridge: DictationBridge = api;
let dictation: DictationSession | null = null;
// The native process stops asynchronously. Block a new start until it actually exits,
// including when navigation retires the text owner before the stop event arrives.
let dictationRetiring = false;
let dictationPhase: 'idle' | 'starting' | 'listening' | 'stopping' | 'error' = 'idle';
let dictationNotice = '';
let writingDictation = false;
let dictationStopGuard: number | null = null;
// Hold-to-talk: Ctrl+Shift+Space held in the composer records; letting go stops it the way the
// microphone button does, so the phrase in progress is kept and nothing is sent.
let heldDictation: DictationSession | null = null;

function clearDictationStopGuard(): void {
  if (dictationStopGuard === null) return;
  window.clearTimeout(dictationStopGuard);
  dictationStopGuard = null;
}

function guardDictationStop(): void {
  clearDictationStopGuard();
  // Main normally sends status:stopped, but a native launch failure can exit
  // before that event. Never leave the microphone button disabled forever.
  dictationStopGuard = window.setTimeout(() => {
    dictationStopGuard = null;
    if (dictation?.stopping) {
      dictation = null;
      dictationPhase = 'error';
      dictationNotice = 'Dictation did not stop normally. Please try again.';
    } else if (dictationRetiring) {
      dictationRetiring = false;
      if (dictationPhase !== 'error') { dictationPhase = 'idle'; dictationNotice = ''; }
    } else return;
    paintDictation();
  }, 5_500);
}

function dictationAvailable(): boolean {
  return dictationBridge.dictationSupported === true &&
    typeof dictationBridge.startDictation === 'function' &&
    typeof dictationBridge.stopDictation === 'function' && typeof dictationBridge.onDictationEvent === 'function';
}

function paintDictation(): void {
  const button = $<HTMLButtonElement>('dictationButton');
  const status = $('dictationStatus');
  const available = dictationAvailable();
  button.hidden = !available;
  const active = dictationPhase === 'starting' || dictationPhase === 'listening' || dictationPhase === 'stopping';
  const label = !available ? 'Dictation unavailable' : dictationPhase === 'starting' ? 'Cancel dictation' :
    dictationPhase === 'listening' ? 'Stop dictation' : dictationPhase === 'stopping' ? 'Stopping dictation' :
      dictationPhase === 'error' ? 'Retry dictation' : 'Start dictation';
  button.disabled = !available || dictationRetiring || dictationPhase === 'stopping';
  button.dataset.state = dictationPhase;
  button.setAttribute('aria-pressed', String(active));
  button.setAttribute('aria-label', t(label));
  button.title = available && holdToTalkSupported() && (dictationPhase === 'idle' || dictationPhase === 'error')
    ? `${t(label)} (${t('hold {0}', [holdToTalkShortcut()])})` : t(label);
  // Native Windows errors remain verbatim; known UI labels/statuses use the
  // existing locale catalog with English fallback until translations are merged.
  status.textContent = dictationNotice ? t(dictationNotice) : '';
  status.hidden = !dictationNotice;
}

function dictationMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 240);
  if (typeof error === 'string') return error.slice(0, 240);
  return 'Dictation could not start. Check microphone access and try again.';
}

function dictationReplyError(reply: unknown): string | null {
  if (reply === false) return 'Microphone dictation is unavailable.';
  if (reply && typeof reply === 'object' && 'ok' in reply && reply.ok === false)
    return 'error' in reply && typeof reply.error === 'string' ? reply.error : 'Microphone dictation is unavailable.';
  return null;
}

function completedDictation(session: DictationSession, message = ''): void {
  if (dictation !== session) return;
  clearDictationStopGuard();
  dictation = null;
  dictationPhase = 'idle';
  dictationNotice = message;
  paintDictation();
}

function stopDictationBestEffort(): void {
  try { void Promise.resolve(dictationBridge.stopDictation?.()).catch(() => undefined); }
  catch { /* The renderer is unloading or its native bridge is no longer available. */ }
}

function retireDictation(): void {
  const session = dictation;
  if (!session) return;
  // Invalidating first is important: late IPC results must never write in a new chat.
  dictation = null;
  dictationRetiring = true;
  dictationPhase = 'stopping';
  dictationNotice = 'Stopping dictation…';
  guardDictationStop();
  paintDictation();
  if (!session.stopping) stopDictationBestEffort();
}

function dictatedText(session: DictationSession, text: string): void {
  if (dictation !== session || !ownsComposerDraft(session.owner)) { retireDictation(); return; }
  const input = $<HTMLTextAreaElement>('chatInput');
  if (input.value.slice(session.start, session.end) !== session.rendered) {
    // Someone edited the draft during recording. Their text takes precedence.
    retireDictation();
    return;
  }
  const next = text.slice(0, 32_000);
  writingDictation = true;
  try {
    input.setRangeText(next, session.start, session.end, 'end');
    session.end = session.start + next.length;
    session.rendered = next;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  } finally { writingDictation = false; }
}

function joinedDictation(previous: string, next: string): string {
  if (!previous || !next) return previous + next;
  if (/^[,.!?;:\u3002\uff0c]/u.test(next) || /\s$/u.test(previous) || /^\s/u.test(next)) return previous + next;
  return `${previous} ${next}`;
}

function onDictationEvent(event: DictationEvent): void {
  const session = dictation;
  if (!session && dictationRetiring && event?.type === 'status' && event.status === 'stopped') {
    clearDictationStopGuard();
    dictationRetiring = false;
    if (dictationPhase !== 'error') { dictationPhase = 'idle'; dictationNotice = ''; }
    paintDictation();
    return;
  }
  if (!session || !ownsComposerDraft(session.owner) || !event || typeof event !== 'object') return;
  if (event.type === 'partial' && typeof event.text === 'string') {
    dictatedText(session, joinedDictation(session.committed, event.text));
  } else if (event.type === 'final' && typeof event.text === 'string') {
    // Accept both cumulative final transcripts and segment-by-segment final chunks.
    const chunk = event.text;
    const previous = session.committed;
    session.committed = chunk === previous || previous && chunk.startsWith(previous) ? chunk :
      previous.endsWith(chunk) ? previous : joinedDictation(previous, chunk);
    dictatedText(session, session.committed);
  } else if (event.type === 'error') {
    dictation = null;
    dictationRetiring = true;
    dictationPhase = 'error';
    dictationNotice = (event.message || 'Microphone dictation stopped.').slice(0, 240);
    guardDictationStop();
    paintDictation();
    stopDictationBestEffort();
  } else if (event.type === 'status') {
    const status = event.status?.toLowerCase() ?? '';
    if (['stopped', 'idle', 'ended', 'complete'].includes(status)) { completedDictation(session, 'Dictation stopped.'); return; }
    if (!session.stopping) {
      dictationPhase = ['starting', 'initializing', 'requesting'].includes(status) ? 'starting' : 'listening';
      dictationNotice = dictationPhase === 'starting' ? 'Preparing microphone…'
        : event.engine === 'legacy' ? 'Listening with basic accuracy. For punctuation and better results, turn on online speech recognition in Windows settings.'
          : 'Listening…';
      paintDictation();
    }
  }
}

async function toggleDictation(): Promise<void> {
  if (dictation) {
    const session = dictation;
    if (session.stopping) return;
    session.stopping = true;
    dictationPhase = 'stopping';
    dictationNotice = 'Finishing dictation…';
    guardDictationStop();
    paintDictation();
    try {
      const reply = await dictationBridge.stopDictation?.();
      const error = dictationReplyError(reply);
      if (error) throw new Error(error);
      // The IPC stop acknowledgement only signals the stop REQUEST. The backend
      // may still deliver its last final chunk before the `status: stopped` event.
      // Keep this session alive until that terminal event, without allowing a restart.
    }
    catch (error) {
      if (dictation === session) {
        clearDictationStopGuard();
        dictation = null;
        dictationPhase = 'error';
        dictationNotice = dictationMessage(error);
        paintDictation();
      }
    }
    return;
  }
  if (dictationRetiring || dictationBridge.dictationSupported !== true ||
    !dictationBridge.startDictation || !dictationBridge.stopDictation || !dictationBridge.onDictationEvent) return;
  const input = $<HTMLTextAreaElement>('chatInput');
  const session: DictationSession = {
    owner: composerDraftOwner(), start: input.selectionStart, end: input.selectionEnd,
    rendered: input.value.slice(input.selectionStart, input.selectionEnd), committed: '', stopping: false
  };
  dictation = session;
  dictationPhase = 'starting';
  dictationNotice = 'Preparing microphone…';
  paintDictation();
  try {
    const result = await dictationBridge.startDictation();
    const error = dictationReplyError(result);
    if (error) throw new Error(error);
    if (dictation !== session && dictationRetiring) {
      // Cancelling during native startup may race process creation; reinforce stop.
      stopDictationBestEffort();
      return;
    }
    if (dictation === session && !session.stopping) {
      // `start` returns before Windows SpeechRecognitionEngine is listening.
      // Only its asynchronous `status: listening` event sets the live state.
      dictationPhase = 'starting';
      dictationNotice = 'Preparing microphone…';
      paintDictation();
    }
  } catch (error) {
    if (dictation === session) {
      dictation = null;
      dictationPhase = 'error';
      dictationNotice = dictationMessage(error);
      paintDictation();
    }
  }
}

export function initComposerDictation(): void {
  paintDictation();
  $<HTMLButtonElement>('dictationButton').addEventListener('click', () => { void toggleDictation(); });
  $('chatInput').addEventListener('input', () => { if (!writingDictation && dictation) retireDictation(); });
  // Letting go of Ctrl or Shift first leaves Space auto-repeating without them. Those presses would
  // type spaces, and as an edit drop the phrase the recognizer is still finishing.
  let spaceStillHeld = false;
  $('chatInput').addEventListener('keydown', event => {
    if (event.key === 'Escape' && dictation) { event.preventDefault(); retireDictation(); }
    if (spaceStillHeld && event.code === 'Space') { event.preventDefault(); return; }
    if (event.code !== 'Space' || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey ||
      event.isComposing || !holdToTalkSupported() || !dictationAvailable()) return;
    event.preventDefault();
    spaceStillHeld = true;
    // Auto-repeat while held is the same press. A press during a clicked-on session stops it.
    if (event.repeat || dictation && dictation === heldDictation) return;
    const running = dictation;
    void toggleDictation();
    heldDictation = running ? null : dictation;
  });
  const releaseHeld = (): void => {
    const session = heldDictation;
    heldDictation = null;
    if (session && dictation === session && !session.stopping) void toggleDictation();
  };
  window.addEventListener('keyup', event => {
    if (event.code === 'Space') spaceStillHeld = false;
    if (heldDictation && (event.code === 'Space' || event.key === 'Control' || event.key === 'Shift')) releaseHeld();
  }, true);
  window.addEventListener('blur', () => { spaceStillHeld = false; releaseHeld(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) retireDictation(); });
  let unsubscribe: (() => void) | void;
  try { unsubscribe = dictationBridge.onDictationEvent?.(onDictationEvent); }
  catch (error) {
    dictationPhase = 'error';
    dictationNotice = dictationMessage(error);
    paintDictation();
  }
  window.addEventListener('beforeunload', () => {
    retireDictation();
    if (typeof unsubscribe === 'function') unsubscribe();
  }, { once: true });
}
function restoreDraft(): void {
  skillPicker?.close();
  cancelGoalRequest();
  $('activeGoalRow').hidden = true; $('recoveryStatus').hidden = true;
  $<HTMLTextAreaElement>('chatInput').value = inputDrafts.get(draftKey()) ?? '';
  skillPicker?.restore();
  const task = selectedId === null ? newChatTasks.get(draftKey()) : undefined;
  const automation = $<HTMLSelectElement>('chatAutomation'); automation.value = task?.automation ?? 'off'; delete automation.dataset.edited;
  $<HTMLSelectElement>('loopDelivery').value = task?.loopDelivery ?? 'finish';
  paintLoopDeliveryTitle();
  $<HTMLTextAreaElement>('sessionObjective').value = task?.objective ?? '';
  delete $('sessionObjective').dataset.edited; delete $('sessionObjective').dataset.sessionId; delete $('sessionObjective').dataset.saved;
  paintTaskPlan(); paintComposerImages();
}
function paintComposerImages(): void {
  const key = draftKey();
  const images = imageDrafts.get(key) ?? [];
  const box = $('composerImages'); box.hidden = !images.length; box.replaceChildren();
  images.forEach((image, index) => {
    const tile = 'dataUrl' in image ? el('div', 'composer-image') : attachmentCard(image, true);
    if ('dataUrl' in image) { const preview = document.createElement('img'); preview.src = image.dataUrl; preview.alt = image.name; tile.append(preview); }
    const remove = el('button', 'image-remove', '×'); remove.setAttribute('type', 'button'); ui(remove, 'aria-label', () => t("Remove {0}", [image.name]));
    remove.addEventListener('click', () => { setDraftAttachments(key, images.filter((_entry, at) => at !== index)); paintComposerImages(); });
    tile.append(remove); box.append(tile);
  });
  paintDeliveryControls();
}
function attachmentCard(file: InputAttachment, inComposer = false): HTMLElement {
  if (file.preview) {
    const image = document.createElement('img'); image.src = file.preview; image.alt = file.name; image.title = file.name;
    if (!inComposer) return image;
    const tile = el('div', 'composer-image'); tile.append(image); return tile;
  }
  const tile = el('div', 'attachment-card'); tile.title = file.name;
  const glyph = el('span', 'attachment-icon'); glyph.append(icon('i-file-text'));
  const details = el('div', 'attachment-details');
  details.append(el('div', 'attachment-name', file.name), el('div', 'attachment-kind', () => file.mimeType.startsWith('image/') ? t("Image") : t("File")));
  tile.append(glyph, details); return tile;
}

let events: SessionEvent[] = [];
/** The round outlines (shared/turn-trace.ts) of the turns `events` holds, for `tracesFor`. */
let traces: Record<string, TurnTrace> = {};
let tracesFor: string | null = null;
let totalEvents = 0;
/** The session whose `events`/cursor pair belongs together. */
let detailFor: string | null = null;
let detailCursor: number | null = null;
let historyBefore: number | null = null;
let historyLoading = false;
let historyRefreshPending = false;
let historyDemand: { sessionId: string; selection: number; direction: number; opening: boolean } | null = null;
let historyStart: number | null = null;
/** The last swarm the app reported, so the header can summarise it without the log. */
let swarm: SwarmState | null = null;
/**
 * ChatGPT conversations the user has blocked from using local tools.
 *
 * Live policy the main process owns, keyed by conversation rather than by session, and pushed
 * with every session list. The renderer only ever mirrors it — pressing the button asks the
 * main process and repaints from the answer it gets back.
 */
let blockedChats = new Set<string>();
/**
 * Conversations whose page shows ChatGPT's tool approval card, and conversations whose recovery
 * stopped after its last pickup reload with the step still owed. Mirrored from every session list
 * like `blockedChats`; only the main process can tell either.
 */
let approvalChats = new Set<string>();
let stoppedChats = new Set<string>();
/** Exact conversations explicitly allowed while strict chat allowlisting is enabled. */
let trustedChats = new Set<string>();
/** Badges the list is currently drawn with. See repaintBadges. */
let badgeKey = '';

/** Handoff currently shown, and the id it was loaded for. */
let handoff: Handoff | null = null;
let handoffFor: string | null = null;

const LIST_RELOAD_MS = 400;
const ACTIVE_DETAIL_COOLDOWN_MS = 100;

let listTimer: number | undefined;
let listTimerSeq = 0;
let listRefreshDirty = false;
let activeDetailTimer: number | undefined;
let activeDetailDrainTimer: number | undefined;
let activeDetailLastAt = 0;
let activeDetailInFlight: { sessionId: string; promise: Promise<boolean> } | null = null;
let activeDetailDirty = false;
/** Monotonic count of pushes targeting the selected transcript; consumed pushes already satisfied
 *  by a faster incremental detail read need not re-run `loadDetail()` after `listSessions`. */
let activeDetailPushSeq = 0;
let detailSatisfiedPushSeq = -1;
let controlsRefreshNeeded = false;
/** One selection's controls read plus a linked chain of coalesced trailing reads. A later
 *  selection gets its own root immediately; a stalled IPC from an older selection must not
 *  hold the newly selected chat hostage. Each queued pass has an explicit successor so a
 *  waiter never has to infer ownership from a mutable global pointer. */
type ControlsRefreshTask = { selection: number; promise: Promise<void>; successor: ControlsRefreshTask | null; started: boolean; settled: boolean }
let controlsRefreshTask: ControlsRefreshTask | null = null;
/** Transcript owners named by `session:changed` pushes that no catalog refresh has consumed yet. */
let changedTranscripts: { all: boolean; ids: Set<string> } = { all: false, ids: new Set() };
/** Summary values the selected transcript's latest live-tail read was requested against. */
let detailStamp: { updatedAt: number; events: number } | null = null;
let toolActivityTimer: number | undefined;
let inboxAgeTimer: number | undefined;
let sessionsLoadGeneration = 0;
/** The newest whole-catalog read still running. Scheduled-list navigation waits for it before
 * deciding that a target is outside the newest page, so opening a chat never races showTab's load. */
let sessionsLoadPromise: Promise<void> | null = null;
/** One exact summary fetched to open a chat outside the newest catalog page. It stays alongside
 * that page while selected; this is not pagination and therefore must not set loadedOlderSessions. */
let selectedCatalogFallback: SessionSummary | null = null;
let scheduledOpenGeneration = 0;
let detailLoadGeneration = 0;
let handoffLoadGeneration = 0;

// ------------------------------------------------------------------ sessions

function pressureOf(id: string): TokenPressure | null {
  return pressure.get(id) ?? null;
}

/** A short word about a session, drawn as a chip on its row. */
interface Badge {
  text: string;
  tone: '' | 'is-active' | 'is-finished' | 'is-failed' | 'is-unseen';
}

/** Live word per worker state, in the user's vocabulary rather than the protocol's. */
const AGENT_BADGE: Record<AgentState, Badge> = {
  invited: { text: 'opening', tone: 'is-active' },
  active: { text: 'active', tone: 'is-active' },
  // Still working, as far as this app knows — only its browser tab is gone. Said as
  // "no tab" rather than "detached" because that is the part a user can act on.
  detached: { text: 'no tab', tone: 'is-active' },
  // Between jobs, not over. Its chat is intact and the prime can put it back to work in it,
  // so the word has to read as a pause rather than as an ending — a user who reads "finished"
  // here closes the tab, which is the one thing that costs nothing and helps nothing.
  sleeping: { text: 'sleeping', tone: '' },
  waking: { text: 'waking', tone: 'is-active' },
  finished: { text: 'finished', tone: 'is-finished' },
  failed: { text: 'failed', tone: 'is-failed' }
};

/**
 * What a row is, and what it is doing right now.
 *
 * Once resume and multi-agent mode are in use, most rows in the list are chats this app
 * opened, and they are all recorded within a minute of each other. A name alone cannot
 * separate them — which run a chat belonged to, whether its tab ever opened, whether the
 * worker in it ever joined — and that is how a user loses track of a delayed tab. The
 * first badge is durable and comes from the session itself; the second is live and comes
 * from the swarm or the compaction currently reported by the app.
 */
/** Keep callback arguments separate from the shared predicate's explicit clock. */
function sessionWorking(summary: SessionSummary): boolean {
  return sessionWorkingAt(summary, Date.now());
}

/**
 * Sidebar rows are intentionally rebuilt when fresh activity arrives. Anchor the spinner to a
 * wall-clock phase so a new tool repaint does not visually restart an already-running turn.
 * Keep this period aligned with `.session-status.is-active` in styles.css.
 */
const SESSION_SPIN_MS = 900;
function syncSessionSpinner(indicator: HTMLElement): void {
  indicator.style.animationDelay = `-${Date.now() % SESSION_SPIN_MS}ms`;
}

/**
 * Is the Unattributed stream blocked?
 *
 * There is no per-chat block to read: the whole point of this row is that the app cannot say
 * which chat these calls came from, so the only switch that can answer for them is the
 * app-wide one. Off is a block — a call the app cannot attribute is refused — which is why
 * the row draws it with the same button and the same word as a blocked chat.
 */
function unattributedBlocked(): boolean {
  const multiAgent = deps.state()?.config.multiAgent;
  return multiAgent?.strictChatAllowlist === true || multiAgent?.allowUnattributedCalls === false;
}

/**
 * A sub-agent in the words of its parent's summary, read from the badges its own row draws:
 * needing the person (blocked or failed), running, or sleeping; null once it has finished.
 */
type WorkerState = 'running' | 'sleeping' | 'attention';
function workerState(summary: SessionSummary): WorkerState | null {
  const badges = sessionBadges(summary);
  if (badges.some(badge => badge.tone === 'is-failed')) return 'attention';
  if (badges.some(badge => badge.tone === 'is-active')) return 'running';
  return badges.includes(AGENT_BADGE.sleeping) ? 'sleeping' : null;
}

function sessionBadges(summary: SessionSummary): Badge[] {
  const badges: Badge[] = [];
  const origin = summary.origin;
  // The one session that is not a chat. Saying so on the row is what stops it reading
  // as a chat that mysteriously lost its name.
  if (isUnattributedSession(summary)) {
    return unattributedBlocked()
      ? [{ text: 'blocked', tone: 'is-failed' }, { text: 'not a chat', tone: '' }]
      : [{ text: 'not a chat', tone: '' }];
  }
  // A new chat whose first message has not gone out yet (#1759): nothing to say about it until it has a conversation.
  if (summary.conversationId === null) return badges;
  // First, and in the failure tone: the states that need the person, most pressing first. A chat
  // waiting on an approval card or a recovery that gave up cannot go on without them, and a blocked
  // chat is the app actively refusing its work; the user came to the list to find them at a glance.
  if (approvalChats.has(summary.conversationId)) badges.push({ text: 'Needs approval', tone: 'is-failed' });
  // Its quick reloads did not collect the step; slow retries go on (2026-10-31).
  if (stoppedChats.has(summary.conversationId)) badges.push({ text: 'Recovery slowed', tone: 'is-failed' });
  if (blockedChats.has(summary.conversationId)) badges.push({ text: 'blocked', tone: 'is-failed' });
  if (origin?.kind === 'worker') badges.push({ text: origin.agentId ?? 'worker', tone: '' });
  else if (origin?.kind === 'resume') badges.push({ text: 'resumed', tone: '' });
  else if (summary.agents.includes('prime')) badges.push({ text: 'prime', tone: '' });

  // Agent ids are reused across runs (`worker-1`, `worker-2`, ...). Matching only by that
  // short id made old worker sessions inherit the *current* run's live badge, so a worker
  // chat from 20 minutes ago suddenly said "active" again when a new worker-2 started.
  // Conversation id is the durable identity of the actual ChatGPT tab, so only that exact
  // worker session may borrow the live swarm state.
  const agent = origin?.agentId
    ? swarm?.agents.find(
        (entry) =>
          entry.id === origin.agentId &&
          Boolean(entry.conversationId) &&
          entry.conversationId === summary.conversationId
      )
    : swarm?.agents.find(
        (entry) => entry.role === 'prime' && entry.conversationId === summary.conversationId
      );
  // Owning a run is not the same as running a turn. Exact chat activity wins; only an idle
  // worker falls back to its broker lifecycle label.
  // Exact recorded tool activity belongs to the session, not to the renderer's current swarm
  // projection. A parked/restarted run can lose its AgentView while the chat still makes calls.
  const workerStopped = agent?.role === 'worker' && ['sleeping', 'finished', 'failed'].includes(agent.state);
  if (workerStopped) badges.push(AGENT_BADGE[agent.state]);
  // The swarm no longer shows this worker — its run parked when it and its siblings stopped —
  // but its own session records that its last call was the finish report. That is a worker
  // between jobs, and "sleeping" is the word that says its chat can be woken.
  else if (!agent && workerReportedFinish(summary)) badges.push(AGENT_BADGE.sleeping);
  else if (sessionWorking(summary)) badges.push(AGENT_BADGE.active);
  else if (agent && agent.role !== 'prime') badges.push(AGENT_BADGE[agent.state]);
  if (newResponse(summary)) badges.push({ text: 'New response', tone: 'is-unseen' });
  return badges;
}

/** The row's New response badge: a finished reply not yet seen on this device. A chat working again shows its spinner instead. */
function newResponse(summary: SessionSummary): boolean {
  return !sessionWorking(summary) && sidebarCompletion?.isUnseen(summary) === true;
}

/**
 * Mark all as seen: clears New response from every chat that shows it, or from one project's chats,
 * as opening each would. A working chat keeps its spinner and its next reply still arrives as new.
 */
function markAllSeen(projectId?: string): void {
  const shown = sessions.filter(entry => newResponse(entry) && (projectId === undefined || projectGroup(entry.projectId) === projectId));
  if (sidebarCompletion?.markAllSeen(shown)) paintSessions();
}

/** The chat whose tooltip a click put away, until the pointer leaves its row. */
let sessionTooltipDismissed: string | null = null;

function placeSessionTooltip(tip: HTMLElement, row: HTMLElement): void {
  // While the app's tooltip shows, the row hands it its title (#1862): the browser shows no second one.
  if (row.hasAttribute('title')) { row.dataset.tooltip = row.title; row.removeAttribute('title'); }
  tip.textContent = row.dataset.tooltip ?? '';
  const bounds = row.getBoundingClientRect();
  tip.style.left = `${Math.min(bounds.right + 10, window.innerWidth - 290)}px`;
  tip.style.top = `${Math.min(bounds.top, window.innerHeight - 110)}px`;
}

/** The row's title again, once the app's tooltip is gone. */
function giveBackTitle(row: HTMLElement): void {
  if (row.dataset.tooltip === undefined) return;
  if (!row.hasAttribute('title')) row.title = row.dataset.tooltip;
  delete row.dataset.tooltip;
}

/** Puts the app's tooltip away, and every row that handed it its title gets it back. */
function removeSessionTooltip(): void {
  document.getElementById('sessionTooltip')?.remove();
  for (const row of document.querySelectorAll<HTMLElement>('.sess[data-tooltip]')) giveBackTitle(row);
}

/** Unsent text waits in this chat's composer. The open chat shows its draft itself, so it never counts. */
function draftedChat(summary: SessionSummary): boolean { return summary.id !== selectedId && inputDrafts.has(summary.id); }

/**
 * Chats a browser that is still polling has open (#1975), as the app's main process last reported them. A row marks
 * its chat with it, and the row's Open in browser item then says it shows that tab: the item already focuses an
 * open tab and opens the chat otherwise. Display only; an older main process sends none and nothing is marked.
 */
let chatsOpenInBrowser: ReadonlySet<string> = new Set();
function openInTab(summary: SessionSummary): boolean {
  return !!summary.conversationId && chatsOpenInBrowser.has(summary.conversationId);
}
/**
 * Whether the row's Open in browser item can promise to show the tab. The report merges every browser, but the
 * action follows the selected one: with the CoS browser it opens the chat there, so a tab only another browser
 * holds would not be shown. The mark still says the chat is open somewhere; the item keeps its generic text.
 * An unset choice is Chrome, as in the main process.
 */
function showsOpenTab(summary: SessionSummary): boolean {
  return openInTab(summary) && (deps.state()?.config.ui.chatBrowser ?? 'chrome') !== 'cos';
}

/** A row's tooltip: its name, then `state` when a card says more than its badges, then the badges and its age. */
function sessionRowTitle(summary: SessionSummary, pinned: boolean, badges: Badge[], state: string[] = []): string {
  return [shownSessionTitle(summary), ...state, ...(pinned ? [t("Pinned")] : []), ...(draftedChat(summary) ? [t('Draft')] : []),
    ...(openInTab(summary) ? [t('Open in a browser tab')] : []),
    ...badges.map((badge) => t(badge.text)), ago(summary.updatedAt)].join(' · ');
}

function sessionRow(summary: SessionSummary): HTMLElement {
  const row = el('div', 'sess');
  row.dataset.id = summary.id;
  if (summary.id === selectedId) row.classList.add('is-sel');
  if (summary.id === activeId && summary.endedAt === null) row.classList.add('is-live');

  const top = el('div', 'sess-top');
  top.setAttribute('role', 'button');
  if (summary.id === selectedId) top.setAttribute('aria-current', 'true');
  top.tabIndex = 0;
  top.dataset.sessionSelect = '';
  top.dataset.sortHandle = '';
  if (renaming?.id === summary.id) top.append(renameField(summary));
  else {
    const title = el('b', '', () => shownSessionTitle(summary)); title.dir = 'auto';
    // Double-click names the chat, like the pencil does (#1107).
    if (summary.conversationId) title.addEventListener('dblclick', (event) => { event.stopPropagation(); startRename(summary); });
    top.append(title);
  }
  const badges = sessionBadges(summary);
  const pinned = pinnedChat(summary);
  if (pinned) {
    row.classList.add('is-pinned');
    const mark = icon('i-pinned', 'ico sess-pin-mark');
    top.append(mark);
  }
  if (draftedChat(summary)) {
    // The row's tooltip says "Draft" to a pointer; the mark says it to a screen reader on the focused chat.
    const mark = icon('i-pencil', 'ico sess-draft-mark');
    mark.removeAttribute('aria-hidden'); mark.setAttribute('role', 'img');
    ui(mark, 'aria-label', () => t('Draft'));
    top.append(mark);
  }
  if (openInTab(summary)) {
    // Like the draft mark: the row's tooltip says it to a pointer; the mark says it to a screen reader.
    const mark = icon('i-globe', 'ico sess-tab-mark');
    mark.removeAttribute('aria-hidden'); mark.setAttribute('role', 'img');
    ui(mark, 'aria-label', () => t('Open in a browser tab'));
    top.append(mark);
  }
  ui(row, 'title', () => sessionRowTitle(summary, pinned, badges));
  const showTip = () => {
    if (sessionTooltipDismissed === summary.id) return;
    // The same chat's tooltip, from before a repaint, stays as it is: recreating it would blink.
    const current = document.getElementById('sessionTooltip');
    if (current?.dataset.for === summary.id) { placeSessionTooltip(current, row); return; }
    current?.remove();
    // An open row menu is what the pointer is reading; the tooltip would cover it.
    if (document.querySelector('.row-menu')) return;
    const tip = el('div', 'session-tooltip');
    tip.id = 'sessionTooltip'; tip.setAttribute('role', 'tooltip'); tip.dataset.for = summary.id;
    placeSessionTooltip(tip, row);
    document.body.append(tip);
  };
  row.addEventListener('pointerenter', showTip);
  // Repainted under the pointer while this chat's tooltip shows: the new row hands it its title too.
  if (document.getElementById('sessionTooltip')?.dataset.for === summary.id) requestAnimationFrame(() => {
    const current = document.getElementById('sessionTooltip');
    if (current?.dataset.for === summary.id && row.isConnected) placeSessionTooltip(current, row);
  });
  row.addEventListener('pointerleave', () => {
    if (sessionTooltipDismissed === summary.id) sessionTooltipDismissed = null;
    removeSessionTooltip();
    giveBackTitle(row);
  });
  // A pointer's click puts the tooltip away until the pointer leaves the row, through the repaint that
  // follows. A keyboard's click puts nothing away: no pointer would leave to bring the tooltip back.
  row.addEventListener('click', () => {
    if (row.matches(':hover')) sessionTooltipDismissed = summary.id;
    removeSessionTooltip();
    giveBackTitle(row);
  });
  // Unseen is presentation only and is appended last, so every existing lifecycle tone keeps
  // its previous priority (blocked/active/worker finished/failed).
  const status = badges.find((badge) => badge.tone);
  if (status) {
    const indicator = el('span', `session-status ${status.tone}`);
    if (status.tone === 'is-active') syncSessionSpinner(indicator);
    ui(indicator, 'title', () => t(status.text));
    ui(indicator, 'aria-label', () => t(status.text));
    top.append(indicator);
  }
  if (sidebarLayout() === 'inbox') {
    row.classList.toggle('is-unseen', status?.tone === 'is-unseen');
    // A spinner already says "now"; every other row says how long it has been quiet.
    if (status?.tone !== 'is-active') top.append(el('span', 'sess-age', () => compactAge(summary.updatedAt)));
  }
  // One button for the chat's actions, as in ChatGPT; a right click on the row opens the same menu.
  const owner = `chat:${summary.id}`;
  const items: RowMenuItem[] = [];
  const remove: RowMenuItem = {
    action: 'remove', icon: 'i-trash', danger: true, separated: true, label: () => t('Remove'),
    title: () => t("Remove this chat and its saved history from the app. The chat stays in ChatGPT."),
    run: () => void deleteSession(summary.id)
  };
  if (isUnattributedSession(summary)) {
    // Strict mode cannot trust an unattributed stream by definition. Do not offer an "Allow"
    // that the kernel will intentionally ignore; the Settings checkbox explains that
    // unattributed calls stay blocked until strict mode is turned off.
    if (deps.state()?.config.multiAgent?.strictChatAllowlist !== true) {
      // The same decision as a chat's Block: may this activity use local tools? It has no
      // conversation to be stored against, so it moves the app-wide switch and nothing else.
      const blocked = unattributedBlocked();
      items.push({
        action: 'block', icon: blocked ? 'i-play' : 'i-ban',
        label: () => blocked ? t('Allow unattributed calls') : t('Block unattributed calls'),
        title: () => blocked
          ? t("Allow unattributed calls: self-contained calls run again even when the app cannot prove which chat sent them")
          : t("Block unattributed calls: every call the app cannot attribute to a chat is refused and the chat is told to stop"),
        run: () => void toggleUnattributedBlock(!blocked)
      });
    }
  } else if (summary.conversationId === null) {
    // A new chat whose first message has not gone out yet (#1759): no ChatGPT link to open, copy or block.
    items.push({ action: 'rename', icon: 'i-pencil', label: () => t('Rename'), title: () => t("Rename this chat in the app. Its title in ChatGPT stays the same."), run: () => startRename(summary) });
    items.push(...moveToProjectMenuItems(summary), ...chatGroupMenuItems(summary));
  } else {
    const policyLineage = [
      summary.conversationId,
      ...committedResumeAncestorsFromSummary(summary, summary.conversationId)
    ];
    const strictAllowlist = deps.state()?.config.multiAgent?.strictChatAllowlist === true;
    // Mirror main's exact decision order for presentation: exact Block wins; in strict mode an
    // exact Trust wins before inherited lineage, then each committed predecessor is considered
    // nearest-first with Block ahead of Trust. An older policy hidden behind a nearer decision is
    // not the current effective state and must not paint this row inconsistently with the kernel.
    let effectivePolicy: 'blocked' | 'trusted' | null = blockedChats.has(summary.conversationId)
      ? 'blocked'
      : strictAllowlist && trustedChats.has(summary.conversationId)
        ? 'trusted'
        : null;
    if (strictAllowlist && effectivePolicy === null) {
      for (const conversationId of policyLineage.slice(1)) {
        if (blockedChats.has(conversationId)) { effectivePolicy = 'blocked'; break; }
        if (trustedChats.has(conversationId)) { effectivePolicy = 'trusted'; break; }
      }
    }
    items.push(
      { action: 'rename', icon: 'i-pencil', label: () => t('Rename'), title: () => deps.state()?.config.sessions.renameWebChatTitles
        ? t('When you rename a personal chat here, also rename it in its open ChatGPT tab if the previous title still matches.')
        : t("Rename this chat in the app. Its title in ChatGPT stays the same."), run: () => startRename(summary) },
      { action: 'open', icon: 'i-out', label: () => showsOpenTab(summary) ? t('Show browser tab') : t('Open in browser'),
        title: () => showsOpenTab(summary) ? t("Show this chat's browser tab") : t("Open this chat in your browser"), run: () => void run(api.openSessionChat(summary.id)) },
      // ChatGPT opens /c/<id> wherever the chat lives, a project included (#1107).
      { action: 'copy-link', icon: 'i-copy', label: () => t('Copy link'), title: () => t("Copy this chat's ChatGPT link"),
        run: async () => { if (await run(api.writeClipboard(`https://chatgpt.com/c/${summary.conversationId}`))) toast(t('Link copied')); } },
      { action: 'share', icon: 'i-globe', label: () => t('Share as web page'),
        title: () => t('Save this chat as one web page file to send to anyone. You see the page before it is saved.'), run: () => openSharePage(summary.id) }
    );
    // #1826: a chat sends its own message at set times; workers are started by their prime, never on a clock.
    if (summary.origin?.kind !== 'worker' && !!summary.conversationId) {
      items.push({ action: 'schedule', icon: 'i-clock', label: () => t('Schedule…'), title: () => t('Send a message into this chat at set times'),
        run: () => void scheduleDialog?.open(summary.id, summary.id === selectedId ? $<HTMLTextAreaElement>('chatInput').value : '') });
    }
    items.push(...moveToProjectMenuItems(summary), ...chatGroupMenuItems(summary));
    // The stop this app can actually make. It does not touch the running ChatGPT turn — nothing
    // here can — it takes this chat's tools away, and a model whose every call is refused with
    // an instruction to stop finishes its turn on its own.
    // A resumed row is the only control left for its committed predecessors. Project a source
    // Block onto that row so Release can clear the exact lineage that currently fences tools.
    const blocked = effectivePolicy === 'blocked';
    items.push({
      action: 'block', icon: blocked ? 'i-play' : 'i-ban', separated: true,
      label: () => blocked ? t('Release chat') : t('Block chat'),
      title: () => blocked
        ? t("Release this chat: its tool calls run again")
        : t("Block this chat: every tool call it makes is refused and it is told to stop"),
      run: () => void toggleSessionBlock(summary.id, !blocked)
    });
    if (strictAllowlist && summary.origin?.kind !== 'worker') {
      // `trustedChats` is the explicit durable registry. A committed resumed chat can be
      // effectively trusted by one of those historical ids, so project the same durable lineage
      // that main enforces. This only chooses the item; IPC remains authoritative.
      const trusted = effectivePolicy === 'trusted';
      items.push({
        action: 'trust', icon: trusted ? 'i-lock' : 'i-check',
        label: () => trusted ? t('Untrust chat') : t('Trust chat'),
        title: () => trusted
          ? t("Untrust this chat: strict mode refuses its tool calls")
          : t("Trust this chat: strict mode lets its tool calls run"),
        run: () => void toggleSessionTrust(summary.id, summary.conversationId!, !trusted)
      });
    }
    if (pinnable(summary)) {
      // First, as in ChatGPT: a pinned chat stays above the unpinned ones of its own list (#1133).
      items.unshift({
        action: 'pin', icon: pinned ? 'i-pinned' : 'i-pin',
        label: () => pinned ? t('Unpin chat') : t('Pin chat'),
        title: () => pinned ? t("Unpin this chat") : t("Pin this chat to the top of its list"),
        run: () => {
          sidebarPins?.toggle(summary.id);
          paintSessions();
          // The row moved: keep the keyboard on the same chat's menu button. Its button shows only
          // while the row has focus, so the row takes focus first.
          const rebuilt = $('sessionList').querySelector<HTMLElement>(`.sess[data-id="${CSS.escape(summary.id)}"]`);
          rebuilt?.querySelector<HTMLElement>('.sess-top')?.focus({ preventScroll: true });
          rowMenuButton(owner)?.focus({ preventScroll: true });
        }
      });
    }
  }
  items.push(remove);
  const more = el('button', 'btn row-menu-button sess-menu') as HTMLButtonElement;
  more.type = 'button'; more.dataset.rowMenu = owner; more.append(icon('i-more-vertical'));
  more.setAttribute('aria-haspopup', 'menu'); more.setAttribute('aria-expanded', String(rowMenuOpenFor(owner)));
  ui(more, 'title', () => t('More options'));
  ui(more, 'aria-label', () => t('More options'));
  const menu = (at?: { x: number; y: number }) => ({
    owner, at, label: () => shownSessionTitle(summary), anchor: () => rowMenuButton(owner),
    items: () => {
      const config = deps.state()?.config;
      if (summary.titleSource !== 'manual' || !summary.conversationId || !config?.sessions.checkWebChatTitles) return items;
      const browser = config.ui.chatBrowser;
      const revision = webTitleSettingsRevision;
      let differs = false;
      const matchesMenu = () => {
        const settings = deps.state()?.config;
        const current = sessions.find(chat => chat.id === summary.id);
        return revision === webTitleSettingsRevision && settings?.sessions.checkWebChatTitles === true &&
          settings.ui.chatBrowser === browser && current?.titleSource === 'manual' &&
          current.title === summary.title && current.conversationId === summary.conversationId;
      };
      void api.checkWebChatTitle(summary.id).then(reply => {
        if (reply?.ok && reply.data === 'different' && rowMenuOpenFor(owner) && matchesMenu()) {
          differs = true;
          refreshRowMenu();
        }
      }).catch(() => undefined);
      return items.map(item => item.action === 'rename'
        ? { ...item, description: () => differs && matchesMenu() ? t('ChatGPT title differs') : '' }
        : item);
    }
  });
  more.addEventListener('click', (event) => { event.stopPropagation(); removeSessionTooltip(); toggleRowMenu(menu()); });
  row.addEventListener('contextmenu', (event) => { event.preventDefault(); removeSessionTooltip(); openRowMenu(menu({ x: event.clientX, y: event.clientY })); });
  const actionBar = el('div', 'sess-actions');
  actionBar.append(more);
  row.append(top, actionBar);
  return row;
}

/**
 * The chat being named in the sidebar (#1107). Kept outside the row because activity repaints the
 * sidebar many times a second: the field, its text and its caret survive every repaint.
 */
let renaming: { id: string; original: string; value: string; start: number; end: number; editId?: string } | null = null;

/** Slash commands that act on the open chat; New Chat does not offer them. */
const CHAT_COMMANDS = new Set(['rename', 'pin', 'status', 'compact', 'copy', 'export', 'share', 'find']);
/** The commands that switch how the next message is sent; their rest is that message. */
const MODE_COMMANDS = new Set(['plan', 'goal', 'loop']);
/** The draft a typed /image is being sent from (#1701): that one message asks for a picture. */
let pictureRequestFor: string | null = null;

async function triggerCompaction(focus?: string): Promise<boolean> {
  const id = selectedId; if (!id) return false;
  const button = $<HTMLButtonElement>('compactSession');
  if (button.disabled) return false;
  button.disabled = true;
  try {
    const result = await run(api.compactSession(id, focus));
    return result !== null;
  } finally {
    if (selectedId === id) { button.disabled = false; void refreshSessionControls(); }
  }
}

/** What a slash command does, picked from the composer menu or typed at the start of a message. */
function runComposerCommand(name: string): void {
  if (name === 'plan') { $('createPlan').click(); return; }
  if (name === 'compact') { $('compactSession').click(); return; }
  if (name === 'goal' || name === 'loop') {
    const automation = $<HTMLSelectElement>('chatAutomation'); automation.value = name;
    automation.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  runSlashCommand(name);
}

/**
 * A message typed or pasted as `/goal …` and sent without the menu (2.1.41 release round) went out as a
 * Skill named "goal" and failed. A leading app command now means that command, as if picked from the
 * menu, unless a Skill has the name. Plan, Goal and Loop then send the rest the way their mode does;
 * any other command runs and leaves the rest in the composer.
 */
async function sendTypedCommand(controlAction: boolean, delivery?: 'auto' | 'after-turn'): Promise<void> {
  const input = $<HTMLTextAreaElement>('chatInput');
  const typed = /^\s*\/([a-z][a-z-]*)(?=\s|$)/i.exec(input.value);
  const name = typed?.[1]!.toLowerCase();
  const known = name && APP_COMMANDS.some(row => row.command === name) && (!CHAT_COMMANDS.has(name) || openChatSummary() !== null);
  const selection = selectionGeneration, draft = input.value;
  const library = known ? await run(api.skillLibrary({ sessionId: selectedId, projectId: selectedLocalProject()?.id ?? selectedProjectId })) : null;
  // Another chat opened or the draft changed while the Skills loaded: this command was typed for neither.
  if (known && (selection !== selectionGeneration || input.value !== draft)) return;
  if (!typed || !known || !library || library.skills.some(skill => skill.id === name)) {
    if (taskPlans.has(draftKey())) { if (!$('createPlan').dataset.busy) void createTaskPlan(deps.state()?.config.ui.planBackend ?? 'chatgpt'); }
    else void sendComposer(delivery, undefined, undefined, controlAction);
    return;
  }
  const rest = input.value.slice(typed[0].length).replace(/^\s+/, '');
  input.value = rest;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  // The menu's Plan is a toggle; a typed /plan only arms, so an armed Plan stays armed.
  if (name === 'image') {
    // The rest is the picture request; a bare /image waits for one.
    if (!rest.trim()) { input.value = '/image '; input.dispatchEvent(new Event('input', { bubbles: true })); return; }
    pictureRequestFor = draftKey();
    void sendComposer(delivery, undefined, undefined, controlAction);
    return;
  }
  if (name === 'compact') {
    const focus = rest.trim();
    if (focus.length > MAX_COMPACT_FOCUS_CHARS) {
      input.value = draft;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      toast(t('Compaction focus can be at most {0} characters.', [String(MAX_COMPACT_FOCUS_CHARS)]));
      return;
    }
    if (focus) {
      const button = $<HTMLButtonElement>('compactSession');
      if (!selectedId || button.disabled) {
        input.value = draft;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return;
      }
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const accepted = await triggerCompaction(focus);
      if (!accepted && selection === selectionGeneration && input.value === '') {
        input.value = draft;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return;
    }
    runComposerCommand(name);
    return;
  }
  if (name !== 'plan' || !taskPlans.has(draftKey())) runComposerCommand(name);
  if (!MODE_COMMANDS.has(name) || !rest.trim()) return;
  // Cmd/Ctrl+Shift+Enter's other way reaches the rest too; a typed /plan drafts the plan as Enter does.
  if (delivery && name !== 'plan') void sendComposer(delivery);
  else $<HTMLFormElement>('composer').requestSubmit();
}
function openChatSummary(): SessionSummary | null {
  return selectedId === null ? null : sessions.find(row => row.id === selectedId) ?? null;
}
/** Puts a request in front of what is already typed, for the user to read and send. */
function prefillComposer(text: string): void {
  const input = $<HTMLTextAreaElement>('chatInput');
  const rest = input.value.trim();
  input.value = rest ? `${text}\n\n${rest}` : text;
  input.setSelectionRange(input.value.length, input.value.length);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}
let feedbackDialog: ReturnType<typeof initFeedbackDialog> | null = null;
/** Send feedback: from /feedback and from Activity's button. */
export function openFeedback(): void {
  (feedbackDialog ??= initFeedbackDialog(api, { update: () => deps.state()?.update ?? null, openActivity: () => openSettingsTab('activity') })).open();
}
let usageChip: ReturnType<typeof initUsageChip> | null = null;
function openSettingsTab(tab: string): void {
  $('workspaceSettings').click();
  const button = document.querySelector<HTMLElement>(`[data-tab="${tab}"]`);
  button?.click();
  // The control that opened this sat in the Chat panel, which is hidden now: without this the focus
  // is lost to the page, and a keyboard user starts again from the top.
  button?.focus();
}
/** Codex's slash commands: each opens what the app already has, or prepares a request to send. */
function runSlashCommand(name: string): void {
  const chat = openChatSummary();
  // The command's own click is still on its way to the outside-click handlers that close menus:
  // open popups after it has passed.
  const afterClick = (open: () => void): void => { window.setTimeout(open, 0); };
  if (name === 'model' || name === 'reasoning') afterClick(() => {
    const menu = $<HTMLDetailsElement>('modelMenu');
    menu.open = true;
    menu.querySelector<HTMLElement>('summary')?.focus();
  });
  else if (name === 'new') $('newChat').click();
  else if (name === 'image') {
    // In front of the draft, for the person to finish: sent, it asks ChatGPT for a picture.
    const input = $<HTMLTextAreaElement>('chatInput');
    input.value = `/image ${input.value.replace(/^\s+/, '')}`;
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  }
  else if (name === 'rename' && chat) startRename(chat);
  else if (name === 'pin' && chat && pinnable(chat)) {
    sidebarPins?.toggle(chat.id);
    paintSessions();
    toast(sidebarPins?.has(chat.id) ? t('Chat pinned') : t('Chat unpinned'));
  } else if (name === 'pin') toast(t('This chat cannot be pinned yet.'));
  else if (name === 'status') afterClick(() => { const meter = $('contextMeterButton'); if (meter.getAttribute('aria-expanded') !== 'true') meter.click(); });
  else if (name === 'review') prefillComposer(t('Review the uncommitted changes in this project. Look for bugs, regressions and missing tests, and list what you find by severity with the file and line. Do not change any files.'));
  else if (name === 'init') prefillComposer(t('Create an AGENTS.md for this project. Read the project first, then describe how it is built, tested and run, how it is laid out, and the conventions a coding agent should follow. Keep it short and accurate.'));
  else if (name === 'usage') openSettingsTab('usage');
  else if (name === 'feedback') openFeedback();
  else if (name === 'plugins') $('sidebarPlugins').click();
  else if (name === 'pet') $('sidebarPets').click();
  else if (name === 'copy' && chat) void run(api.exportMarkdown({ id: chat.id, scope: 'latest', target: 'clipboard' }))
    .then(result => { if (result?.done === 'copied') toast(t('Answer copied')); });
  else if (name === 'export' && chat) void run(api.exportMarkdown({ id: chat.id, scope: 'session', target: 'file' }))
    .then(result => { if (result?.done === 'saved') toast(t('Saved {0}', [result.name])); });
  else if (name === 'share' && chat) openSharePage(chat.id);
  else if (name === 'find' && chat) afterClick(() => chatFind?.open());
}

let sharePage: ReturnType<typeof initSharePage> | null = null;
function openSharePage(sessionId: string): void {
  (sharePage ??= initSharePage(api, name => toast(t('Saved {0}', [name])))).open(sessionId);
}

function startRename(summary: SessionSummary): void {
  const current = summary.title || '';
  renaming = { id: summary.id, original: current, value: current, start: 0, end: current.length };
  if (summary.conversationId && deps.state()?.config.sessions.renameWebChatTitles) {
    const editId = crypto.randomUUID();
    renaming.editId = editId;
    void api.prepareWebRename(summary.id, editId).catch(() => undefined);
  }
  removeSessionTooltip();
  paintSessions();
}

function renameField(summary: SessionSummary): HTMLInputElement {
  const field = document.createElement('input');
  field.className = 'sess-rename';
  field.type = 'text';
  field.maxLength = 120;
  field.dir = 'auto';
  field.value = renaming!.value;
  ui(field, 'aria-label', () => t("Name for this chat"));
  ui(field, 'placeholder', () => t("Leave empty to use ChatGPT's title"));
  const own = (): boolean => renaming?.id === summary.id;
  // The row selects on click and starts a drag on pointer down; typing in its name does neither.
  for (const type of ['click', 'dblclick', 'pointerdown', 'mousedown']) field.addEventListener(type, (event) => event.stopPropagation());
  field.addEventListener('input', () => {
    if (own()) Object.assign(renaming!, { value: field.value, start: field.selectionStart ?? field.value.length, end: field.selectionEnd ?? field.value.length });
  });
  field.addEventListener('select', () => {
    if (own()) Object.assign(renaming!, { start: field.selectionStart ?? 0, end: field.selectionEnd ?? 0 });
  });
  field.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void finishRename(true); }
    else if (event.key === 'Escape') { event.preventDefault(); void finishRename(false); }
  });
  field.addEventListener('blur', () => {
    // A repaint replaces the field; only leaving it for something else ends the edit.
    setTimeout(() => {
      if (!own() || (document.activeElement as HTMLElement | null)?.classList.contains('sess-rename')) return;
      void finishRename(true);
    }, 0);
  });
  queueMicrotask(() => {
    if (!own() || !field.isConnected) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(renaming!.start, renaming!.end);
  });
  return field;
}

async function finishRename(save: boolean): Promise<void> {
  const edit = renaming;
  if (!edit) return;
  renaming = null;
  const value = edit.value.trim();
  paintSessions();
  if (!save || value === edit.original.trim()) return;
  // Empty asks for the title the app would show without a name: ChatGPT's own.
  await run(edit.editId ? api.renameSession(edit.id, value || null, edit.editId) : api.renameSession(edit.id, value || null));
  await loadSessions('changed');
}

/**
 * Blocks or releases the Unattributed stream by moving the one switch that governs it.
 *
 * The settings sheet's checkbox is the stored state, and the renderer's save path reads every
 * control from the DOM — so this presses that checkbox rather than inventing a second way to
 * write the same setting. One switch, two places to reach it.
 */
async function toggleUnattributedBlock(blocked: boolean): Promise<void> {
  $<HTMLInputElement>('allowUnattributedCalls').checked = !blocked;
  await deps.save();
  paintSessions();
}

async function toggleSessionBlock(id: string, blocked: boolean): Promise<void> {
  const next = await run(api.setSessionBlocked(id, blocked));
  if (next === null) return;
  blockedChats = new Set(next);
  paintSessions();
}

async function toggleSessionTrust(id: string, expectedConversationId: string, trusted: boolean): Promise<void> {
  const next = await run(api.setSessionTrusted(id, expectedConversationId, trusted));
  if (next === null) return;
  trustedChats = new Set(next);
  paintSessions();
}

async function deleteSession(id: string): Promise<void> {
  const done = await run(api.deleteSession(id));
  if (done === null) return;
  sessions = sessions.filter((entry) => entry.id !== id);
  // Its saved draft goes with the chat; text still on screen stays in the composer.
  inputDrafts.delete(id);
  deleteDraftAttachments(id);
  pressure.delete(id);
  sessionTotal = Math.max(0, sessionTotal - 1);
  if (selectedId === id) {
    resetActiveDetailRefresh();
    selectedId = null;
    requestSelectedTabFollow(null);
    events = [];
    totalEvents = 0;
    detailFor = null;
    detailCursor = null;
    handoff = null;
    handoffFor = null;
    detailLoadGeneration++;
    handoffLoadGeneration++;
  }
  toast(t("Chat removed from the app"));
  await loadSessions();
}

function sortSessionRows(rows: SessionSummary[]): SessionSummary[] {
  return rows.sort((left, right) => {
    if (right.updatedAt !== left.updatedAt) return right.updatedAt - left.updatedAt;
    if (left.id === right.id) return 0;
    return left.id < right.id ? 1 : -1;
  });
}

function mergeSessionRows(rows: SessionSummary[]): void {
  const merged = new Map(sessions.map((entry) => [entry.id, entry]));
  for (const entry of rows) merged.set(entry.id, entry);
  sessions = sortSessionRows([...merged.values()]);
  selectedTabFollow?.observe(selectedId === null ? undefined : merged.get(selectedId));
}

let selectedTabFollow: ReturnType<typeof createSelectedTabFollow> | null = null;
function requestSelectedTabFollow(id: string | null): void {
  selectedTabFollow?.select(id === null ? null : sessions.find(row => row.id === id) ?? { id, conversationId: null, origin: null });
}

/**
 * Refreshes the catalog and controls. `detail: 'changed'` rereads the selected transcript only
 * when a consumed push named it (or all transcripts) or its refreshed summary proves it stale;
 * explicit refreshes keep `'reread'`. Pushes are consumed after the list arrives, so the
 * detail read that follows always starts after every write they announced.
 */
async function readSessions(detail: 'reread' | 'changed' = 'reread'): Promise<void> {
  const generation = ++sessionsLoadGeneration;
  const [list, catalog] = await Promise.all([run(api.listSessions({ limit: SESSION_PAGE_SIZE })), run(api.listProjects())]);
  if (!list || generation !== sessionsLoadGeneration) return;
  if (catalog) projects = catalog;
  let fallbackId = selectedCatalogFallback?.id === selectedId ? selectedId : null;
  let fallbackToKeep = fallbackId ? selectedCatalogFallback : null;
  const present = new Set(list.sessions.map(row => row.id));
  if (fallbackId && !present.has(fallbackId)) {
    // A bounded page is not authoritative for a selected chat fetched from another
    // surface. Verify that exact id before dropping it; only a confirmed missing-session
    // response is deletion, while an IPC error or unreadable summary keeps the last known row.
    const fallbackSelectionGeneration = selectionGeneration;
    let verification: Awaited<ReturnType<typeof api.getSession>> | null = null;
    try { verification = await api.getSession(fallbackId, { limit: 1 }); } catch { /* Keep the last known summary. */ }
    if (generation !== sessionsLoadGeneration) return;
    if (selectionGeneration !== fallbackSelectionGeneration) {
      // The user may have selected another chat while the exact-id read was in flight.
      // Rebase the fallback on the current selection; never apply the old result to it.
      fallbackId = selectedCatalogFallback?.id === selectedId ? selectedId : null;
      fallbackToKeep = fallbackId ? selectedCatalogFallback : null;
    } else if (selectedId === fallbackId && selectedCatalogFallback?.id === fallbackId) {
      if (verification?.ok && verification.data?.summary) {
        fallbackToKeep = verification.data.summary;
        selectedCatalogFallback = fallbackToKeep;
      } else if (verification && !verification.ok && verification.error === 'Session not found') {
        fallbackToKeep = null;
        selectedCatalogFallback = null;
      }
    } else fallbackToKeep = null;
  }
  // Take the pushed invalidations only now, after the last await that can hand this read over to a newer one:
  // a read that is superseded must leave them for its successor (CodeRabbit on #2063).
  if (detail === 'changed' && !visible) return;
  const changed = changedTranscripts;
  changedTranscripts = { all: false, ids: new Set() };
  const consumedPushSeq = activeDetailPushSeq;
  if (fallbackId && present.has(fallbackId)) {
    fallbackToKeep = list.sessions.find(row => row.id === fallbackId) ?? fallbackToKeep;
    if (fallbackToKeep) selectedCatalogFallback = fallbackToKeep;
  }
  const fallbackWasDropped = fallbackId !== null && !present.has(fallbackId) && fallbackToKeep === null;
  // Once older pages have been requested, a hot refresh only replaces/updates the newest page.
  // Throwing the older rows away here would make scrolling history vanish every 400 ms while a
  // live chat is recording. Before pagination begins, replacing the first page is cheaper and
  // also removes a session that was deleted elsewhere.
  if (loadedOlderSessions) {
    // This page is authoritative for its covered range, including withdrawn openings.
    // Keep older pages, but do not merge a deleted newest row back into the sidebar.
    const oldest = list.sessions.at(-1);
    sessions = sessions.filter(row => {
      if (row.id === fallbackId && fallbackWasDropped) return false;
      if (row.id === fallbackToKeep?.id) return true;
      return present.has(row.id) || (!!list.nextCursor && !!oldest &&
        (row.updatedAt < oldest.updatedAt || (row.updatedAt === oldest.updatedAt && row.id < oldest.id)));
    });
    mergeSessionRows(list.sessions);
    if (fallbackToKeep && !present.has(fallbackToKeep.id)) mergeSessionRows([fallbackToKeep]);
  }
  else {
    sessions = list.sessions;
    sessionPageCursor = list.nextCursor ?? null;
    // A selected chat opened from a global surface can sit outside this newest page. Keep that
    // exact fetched summary mounted without pretending the user paged older history.
    if (fallbackToKeep && !present.has(fallbackToKeep.id)) mergeSessionRows([fallbackToKeep]);
  }
  sessionTotal = typeof list.total === 'number' ? list.total : list.sessions.length;
  activeId = list.activeId;
  // Whole-set replacement on every page, older pages included: a block belongs to a
  // conversation, not to whichever page happened to carry its row.
  blockedChats = new Set(list.blocked);
  approvalChats = new Set(list.approval);
  stoppedChats = new Set(list.recoveryStopped);
  trustedChats = new Set(list.trusted ?? []);
  if (loadedOlderSessions) {
    for (const entry of list.pressure) pressure.set(entry.id, entry);
  } else {
    pressure = new Map(list.pressure.map((entry) => [entry.id, entry]));
  }
  if (selectedId !== null && !sessions.some((s) => s.id === selectedId)) {
    resetActiveDetailRefresh();
    selectedId = null;
    detailFor = null;
    detailCursor = null;
    requestSelectedTabFollow(null);
  }
  paintSessions();
  chatSearch?.refresh();
  const row = selectedId === null ? undefined : sessions.find(entry => entry.id === selectedId);
  if (selectedId && (changed.all || changed.ids.has(selectedId))) void reviewPanel?.refreshChatEdits();
  selectedTabFollow?.observe(row);
  if (detail === 'changed' && selectedId !== null && activeDetailInFlight?.sessionId === selectedId) {
    await activeDetailInFlight.promise;
    if (generation !== sessionsLoadGeneration || (detail === 'changed' && !visible)) return;
  }
  const latestRow = selectedId === null ? undefined : sessions.find(entry => entry.id === selectedId);
  const targetChanged = changed.all || (selectedId !== null && changed.ids.has(selectedId));
  const satisfiedByFastPath = targetChanged && detailSatisfiedPushSeq >= consumedPushSeq;
  const activeUnseenPush = targetChanged && !satisfiedByFastPath;
  if (detail === 'reread' || selectedId === null || detailFor !== selectedId || activeUnseenPush ||
      latestRow?.updatedAt !== detailStamp?.updatedAt || latestRow?.events !== detailStamp?.events) await loadDetail();
  else if (controlsRefreshNeeded) void refreshSessionControls();
  void refreshInputQueue();
}

function loadSessions(detail: 'reread' | 'changed' = 'reread'): Promise<void> {
  const read = readSessions(detail);
  let tracked: Promise<void>;
  tracked = read.finally(() => { if (sessionsLoadPromise === tracked) sessionsLoadPromise = null; });
  sessionsLoadPromise = tracked;
  return tracked;
}

/** Wait for the catalog read that was current when navigation began. A later session-change read
 * must not starve navigation; selectedCatalogFallback keeps the fetched target through it. */
async function awaitCurrentSessionsLoad(): Promise<void> {
  await (sessionsLoadPromise ?? loadSessions());
}

async function loadMoreSessions(): Promise<void> {
  if (sessionPageLoading || !sessionPageCursor || sessions.length >= sessionTotal) return;
  sessionPageLoading = true;
  const cursor = sessionPageCursor;
  try {
    const page = await run(api.listSessions({ cursor, limit: SESSION_PAGE_SIZE }));
    if (!page) return;
    mergeSessionRows(page.sessions);
    loadedOlderSessions = true;
    sessionTotal = page.total;
    sessionPageCursor = page.nextCursor;
    blockedChats = new Set(page.blocked);
    approvalChats = new Set(page.approval);
    stoppedChats = new Set(page.recoveryStopped);
    trustedChats = new Set(page.trusted ?? []);
    for (const entry of page.pressure) pressure.set(entry.id, entry);
    paintSessions();
  } finally {
    sessionPageLoading = false;
  }
}

/** A chat the project's section can show: workers alone leave it looking empty. */
function projectShowsChat(id: string): boolean {
  return sessions.some(entry => projectGroup(entry.projectId) === id && entry.origin?.kind !== 'worker' && !isUnattributedSession(entry));
}

/**
 * Reads the next page of one project's own chats (#1190). Project headings come from the whole
 * project list, but chats from the newest page of all history: a project whose chats are all
 * older looked empty, and expanding it did nothing. Only that project's pages are read, so the
 * cost is what the project holds, and the rest of the sidebar does not fill up with old chats.
 * It never selects a chat. A failed read leaves the place as it was, for the next expand.
 */
async function loadProjectHistory(id: string): Promise<void> {
  const state = projectHistory.get(id) ?? { cursor: null, asked: false, loading: false };
  projectHistory.set(id, state);
  if (state.loading || (state.asked && !state.cursor)) return;
  state.loading = true;
  state.failed = false;
  try {
    do {
      const page = await run(api.listSessions({ projectId: id, limit: SESSION_PAGE_SIZE, ...(state.cursor ? { cursor: state.cursor } : {}) }));
      if (!page) {
        // The inbox's empty state says so and offers the read again, rather than "No chats yet.".
        state.failed = true;
        state.loading = false;
        paintSessions();
        return;
      }
      state.asked = true;
      state.cursor = page.nextCursor ?? null;
      mergeSessionRows(page.sessions);
      // Rows older than the newest page are now held: refreshes must keep them, as after scrolling.
      loadedOlderSessions = true;
      for (const entry of page.pressure) pressure.set(entry.id, entry);
      paintSessions();
      // A page of workers shows nothing; read on while the project is open and still looks empty.
    } while (state.cursor && projectViewed(id) && !projectShowsChat(id));
  } finally {
    state.loading = false;
  }
}

/** A project whose chats are on screen: expanded in the project tree, or the inbox's filter. */
function projectViewed(id: string): boolean {
  return sidebarLayout() === 'inbox' ? inboxProject === id : expandedProjects.has(id);
}

function maybePageSessions(): void {
  if (!visible || !sessionPageCursor || sessions.length >= sessionTotal) return;
  const pane = $('sessionList').closest<HTMLElement>('.scroll');
  if (!pane) return;
  if (pane.scrollHeight - pane.scrollTop - pane.clientHeight <= SESSION_SCROLL_MARGIN) {
    void loadMoreSessions();
  }
}

let diagnosticsExpanded = false;

type SidebarPolicySnapshot = { strictChatAllowlist: boolean; allowUnattributedCalls: boolean };
/** Policy represented by the last sidebar paint that actually completed. A suppressed paint
 *  (pointer interaction or active rename) must leave this old value in place so the next state
 *  push retries the pending repaint even though its previous/current configs now match. */
let paintedSidebarPolicy: SidebarPolicySnapshot | null = null;

function sidebarPolicySnapshot(config: Config): SidebarPolicySnapshot {
  // Older/partial AppState snapshots may predate multiAgent; keep the same defaults as
  // the config migration path rather than making an ordinary sidebar paint fail.
  const multiAgent = config.multiAgent;
  return {
    strictChatAllowlist: multiAgent?.strictChatAllowlist === true,
    allowUnattributedCalls: multiAgent?.allowUnattributedCalls !== false
  };
}

function sidebarPolicyMatches(left: SidebarPolicySnapshot | null, right: SidebarPolicySnapshot): boolean {
  return left !== null && left.strictChatAllowlist === right.strictChatAllowlist &&
    left.allowUnattributedCalls === right.allowUnattributedCalls;
}

function rememberPaintedSidebarPolicy(): void {
  const config = deps.state()?.config;
  if (config) paintedSidebarPolicy = sidebarPolicySnapshot(config);
}

/**
 * Which sidebar is drawn, chosen in Appearance. 'projects' is the project tree; 'inbox' is one flat
 * list filtered by project, with active chats first as cards and quiet ones settled below. A changed
 * choice arrives with the state push, whose chatApply repaints.
 */
function sidebarLayout(): 'projects' | 'inbox' {
  return deps.state()?.config.ui.appearance?.sidebarLayout === 'inbox' ? 'inbox' : 'projects';
}
/** The layout the sidebar was last drawn in; the page's own markup is the project tree's. */
let paintedLayout: 'projects' | 'inbox' = 'projects';

/** "now", "4m", "5h", "2d", "3w", "4mo", "2y" in English: one short token that fits beside a title. */
function compactAge(at: number): string {
  // A time that is not a number has no age to show; "now" would claim recent activity (CodeRabbit on #1904).
  if (!Number.isFinite(at)) return '';
  const age = ageOf(at, Date.now());
  if (!age || (age.unit === 'second' && age.value < 30)) return t('now');
  // Under a minute rounds up to one; past weeks it goes on to months and years, never "104w", and
  // from the catalogs, where four months never reads like four minutes (2.1.47 round).
  return age.unit === 'second' ? compactAgeText(1, 'minute') : compactAgeText(age.value, age.unit);
}

/** Update the live age labels without replacing Inbox rows or interrupting focus. */
const INBOX_AGE_REFRESH_MS = 30_000;

function syncInboxAgeTimer(layout: 'projects' | 'inbox' = sidebarLayout()): void {
  const shouldRun = visible && layout === 'inbox';
  if (!shouldRun) {
    if (inboxAgeTimer !== undefined) {
      window.clearInterval(inboxAgeTimer);
      inboxAgeTimer = undefined;
    }
    return;
  }
  if (inboxAgeTimer === undefined) inboxAgeTimer = window.setInterval(refreshInboxAgeLabels, INBOX_AGE_REFRESH_MS);
}

function refreshInboxAgeLabels(): void {
  if (!visible || sidebarLayout() !== 'inbox') {
    syncInboxAgeTimer();
    return;
  }
  const byId = new Map(sessions.map(summary => [summary.id, summary]));
  for (const age of $('chatList').querySelectorAll<HTMLElement>('.sess-age')) {
    const id = age.closest<HTMLElement>('.sess[data-id]')?.dataset.id;
    const summary = id ? byId.get(id) : undefined;
    if (summary) age.textContent = compactAge(summary.updatedAt);
  }
}

/** A chat quiet this long, not needing the person, running, unread or pinned, settles into the compact list below. */
const INBOX_SETTLE_MS = 24 * 60 * 60_000;
/** The project the inbox shows, or null for all of them. Window-local, like disclosure state. */
let inboxProject: string | null = null;
let inboxSettledOpen = true;

/** A chat's sub-agents that keep it in view: running, or needing the person. */
function busyWorkers(workers: SessionSummary[]): SessionSummary[] {
  return workers.filter(worker => { const state = workerState(worker); return state === 'running' || state === 'attention'; });
}

/** When a chat last did something, counting its busy sub-agents' activity as its own. */
function inboxActiveAt(summary: SessionSummary, busy: SessionSummary[] = []): number {
  return Math.max(summary.updatedAt, ...busy.map(worker => worker.updatedAt));
}

/**
 * A chat waiting on an approval, a stopped recovery or a block never settles: nothing moves until the
 * person acts. A failed turn ranks with them while it is recent, then settles like any quiet chat.
 */
function inboxSettled(summary: SessionSummary, busy: SessionSummary[] = []): boolean {
  const attention = chatAttention(summary);
  if ((attention && attention !== 'failed') || pinnedChat(summary) || sessionWorking(summary) || sidebarCompletion?.isUnseen(summary) || busy.length) return false;
  return Date.now() - summary.updatedAt > INBOX_SETTLE_MS;
}

/**
 * What a chat needs from the person, most pressing first, read only from state the app owns, never
 * from ChatGPT's own words: an approval card waiting (its turn holds until then), a recovery that
 * gave up with its step still owed, a block (the app refusing its work), or a last turn that failed
 * or stalled with nothing after it.
 */
type ChatAttention = 'approval' | 'recovery' | 'blocked' | 'failed';
const ATTENTION_ORDER: readonly ChatAttention[] = ['approval', 'recovery', 'blocked', 'failed'];
const ATTENTION: Record<ChatAttention, { icon: string; label: () => string }> = {
  approval: { icon: 'i-lock', label: () => t('Needs approval') },
  recovery: { icon: 'i-retry', label: () => t('Recovery slowed') },
  blocked: { icon: 'i-ban', label: () => t('Blocked') },
  failed: { icon: 'i-warning', label: () => t('Failed') }
};
function chatAttention(summary: SessionSummary): ChatAttention | null {
  const id = summary.conversationId;
  if (id && approvalChats.has(id)) return 'approval';
  if (id && stoppedChats.has(id)) return 'recovery';
  if (id && blockedChats.has(id)) return 'blocked';
  return !summary.activeTurnId && (summary.lastTurnOutcome === 'failed' || summary.lastTurnOutcome === 'stalled') ? 'failed' : null;
}

/**
 * A card's place in the inbox: what needs the person (in `ATTENTION_ORDER`), then Working, then a new
 * reply, then the rest. A chat takes the most pressing place of itself and its busy sub-agents, so a
 * worker waiting on an approval brings its parent up with it.
 */
const INBOX_WORKING = ATTENTION_ORDER.length, INBOX_UNSEEN = INBOX_WORKING + 1, INBOX_REST = INBOX_UNSEEN + 1;
function inboxRank(summary: SessionSummary, busy: SessionSummary[] = []): number {
  const attention = chatAttention(summary);
  let rank = attention ? ATTENTION_ORDER.indexOf(attention)
    : sessionWorking(summary) ? INBOX_WORKING : sidebarCompletion?.isUnseen(summary) ? INBOX_UNSEEN : INBOX_REST;
  // A busy worker is running or needs attention; one that failed in its broker has no state of its own here.
  for (const worker of busy) rank = Math.min(rank, workerState(worker) === 'attention'
    ? ATTENTION_ORDER.indexOf(chatAttention(worker) ?? 'failed') : INBOX_WORKING);
  return rank;
}

/** The project's folder in its sidebar color, as the project tree draws it. */
function projectMark(project: LocalProject | undefined): HTMLElement {
  const mark = icon('i-folder', 'ico project-mark');
  if (project?.color) mark.dataset.projectColor = project.color;
  if (!project) mark.classList.add('is-blank');
  return mark;
}

/** Where a project's native ChatGPT Project stands while it is not linked: a short hint and the full line. */
function chatgptLinkNote(project: LocalProject): { hint: string; line: string; failed: boolean } | null {
  const link = project.chatgpt;
  if (!link || link.state === 'linked') return null;
  return link.state === 'failed' || link.state === 'uncertain'
    ? { hint: t('ChatGPT Project unavailable'), line: t("This project's ChatGPT Project isn't available. Retry it from the project's menu."), failed: true }
    : { hint: t('Creating in ChatGPT…'), line: t('Creating this project in ChatGPT…'), failed: false };
}

/** A chat's sub-agents as one line of counts, however many there are; nothing once all have finished. */
function workerSummary(workers: SessionSummary[]): HTMLElement | null {
  const states = workers.map(workerState);
  const count = (state: WorkerState) => states.filter(entry => entry === state).length;
  const attention = count('attention'), running = count('running'), sleeping = count('sleeping');
  const parts: HTMLElement[] = [];
  if (attention) parts.push(el('span', 'is-failed', () => tn('{0} needs attention', '{0} need attention', attention)));
  if (running) parts.push(el('span', 'is-working', () => tn('{0} working', '{0} working', running)));
  if (sleeping) parts.push(el('span', '', () => tn('{0} sleeping', '{0} sleeping', sleeping)));
  if (!parts.length) return null;
  const line = el('span', 'sess-workers');
  parts.forEach((part, index) => line.append(...(index ? [document.createTextNode(' · ')] : []), part));
  return line;
}

/** An active chat as a card: project and state, the title, then the model it runs on and its sub-agents. */
function inboxCard(summary: SessionSummary, workers?: SessionSummary[]): HTMLElement {
  const row = sessionRow(summary);
  row.classList.add('sess-card');
  const top = row.querySelector<HTMLElement>('.sess-top')!;
  const meta = el('div', 'sess-meta');
  const project = projects.find(entry => entry.id === projectGroup(summary.projectId));
  // With one project chosen, its name on every card would only repeat the filter.
  if (!inboxProject) {
    // A chat outside every project says so, where a project's name would be.
    const name = el('span', 'sess-project');
    name.append(project ? projectMark(project) : icon('i-chat', 'ico project-mark'), el('span', '', () => project?.name ?? t('No project')));
    meta.append(name);
  }
  const state = el('span', 'sess-state');
  const indicator = top.querySelector<HTMLElement>(':scope > .session-status');
  const age = top.querySelector<HTMLElement>(':scope > .sess-age');
  const attention = chatAttention(summary);
  if (attention) {
    // What it needs from the person says more than how long it has been quiet, and wins over Working.
    const { icon: glyph, label } = ATTENTION[attention];
    indicator?.remove(); age?.remove();
    state.classList.add('is-attention');
    state.append(icon(glyph), el('span', '', label));
    // The other three are already among the row's badges, and so in its title.
    if (attention === 'failed') {
      const pinned = pinnedChat(summary), badges = sessionBadges(summary);
      ui(row, 'title', () => sessionRowTitle(summary, pinned, badges, [label()]));
    }
  } else if (indicator?.classList.contains('is-active')) {
    state.classList.add('is-working');
    state.append(indicator, el('span', '', () => t('Working')));
  } else if (indicator?.classList.contains('is-unseen')) {
    // Finished, and its answer not read yet: the same words as the row's own badge.
    indicator.remove(); age?.remove();
    state.classList.add('is-unseen');
    state.append(icon('i-check-circle'), el('span', '', () => t('New response')));
  } else {
    if (indicator) state.append(indicator);
    if (age) state.append(age);
  }
  meta.append(state);
  top.prepend(meta);
  const model = summary.selectedModel;
  const detail = model ? el('span', 'sess-detail', () => chatModelName(model.model, model.reasoningEffort)) : null;
  // Its sub-agents, counted, even while the chat itself is quiet: on the model's line, which has the
  // room the project and state above it do not.
  const crew = workers ? workerSummary(workers) : null;
  if (crew) {
    const foot = el('div', 'sess-foot');
    if (detail) foot.append(detail);
    foot.append(crew);
    top.append(foot);
  } else if (detail) top.append(detail);
  return row;
}

/** A settled chat: one dim line with its project's folder and its age. */
function inboxSettledRow(summary: SessionSummary): HTMLElement {
  const row = sessionRow(summary);
  row.classList.add('sess-settled');
  const top = row.querySelector<HTMLElement>('.sess-top')!;
  if (!inboxProject) {
    // A chat outside every project gets the chat mark its card uses, not a blank.
    const project = projects.find(entry => entry.id === projectGroup(summary.projectId));
    top.prepend(project ? projectMark(project) : icon('i-chat', 'ico project-mark'));
  }
  // A turn that failed and was left there still says so once settled, in the card's own words.
  if (chatAttention(summary) === 'failed') {
    const { icon: glyph, label } = ATTENTION.failed;
    const state = el('span', 'sess-state is-attention');
    state.append(icon(glyph), el('span', '', label));
    const age = top.querySelector<HTMLElement>(':scope > .sess-age');
    if (age) state.append(age);
    top.append(state);
    const pinned = pinnedChat(summary), badges = sessionBadges(summary);
    ui(row, 'title', () => sessionRowTitle(summary, pinned, badges, [label()]));
  }
  return row;
}

const inboxPickerTrigger = (): HTMLElement | null => $('chatList').querySelector<HTMLElement>('[data-inbox-control="picker"]');
/** The inbox's project filter: All and every project, in the project tree's order, searchable by name. */
const inboxPicker = createSearchPopup({
  trigger: inboxPickerTrigger, className: 'file-branch', extraClass: 'inbox-project-picker',
  label: () => t('Projects'), placeholder: () => t('Search projects…'), empty: () => t('No projects found'),
  choices: () => [
    { label: t('All'), lead: projectMark(undefined), selected: inboxProject === null, pick: () => selectInboxProject(null) },
    ...(sidebarOrder?.ordered(SIDEBAR_PROJECT_SCOPE, projectSortEntries()) ?? projectSortEntries()).flatMap(({ id }) => {
      const project = projects.find(row => row.id === id && !row.ungrouped);
      if (!project) return [];
      const note = chatgptLinkNote(project);
      return [{
        label: project.name, lead: projectMark(project), selected: inboxProject === id,
        title: [project.path, ...(note ? [note.line] : [])].join('\n'), ...(note ? { hint: note.hint } : {}),
        pick: () => selectInboxProject(id)
      }];
    })
  ]
});

/** Shows one project's chats, or all of them, and reads that project's own history as opening it in the tree does. */
function selectInboxProject(id: string | null): void {
  inboxProject = id;
  // The read starts first, so a project whose last read failed is drawn loading, not failed.
  if (id) void loadProjectHistory(id);
  paintSessions();
  inboxPickerTrigger()?.focus({ preventScroll: true });
}

function paintInbox(): void {
  if (inboxProject && !projects.some(project => project.id === inboxProject && !project.ungrouped)) inboxProject = null;
  const list = $('chatList');
  // A live update rebuilds the list: focus stays on the same chat's control, or on the same header control.
  const restoreRowFocus = sidebarFocus(list, 'data-id', ['.sess-top', '.worker-toggle', '.sess-menu']);
  const restoreControlFocus = sidebarFocus(list, 'data-inbox-control', ['[data-inbox-control]']);
  const hadControlFocus = document.activeElement instanceof HTMLElement && list.contains(document.activeElement) &&
    document.activeElement.matches('[data-inbox-control]');
  const children = workerChildren();
  const busy = new Map([...children].map(([key, workers]) => [key, busyWorkers(workers)]));
  const inProject = (entry: SessionSummary) => !inboxProject || projectGroup(entry.projectId) === inboxProject;
  // Everything but the unattributed bucket is a chat, a new one still waiting for its conversation too (#1759).
  const attributed = (entry: SessionSummary) => !isUnattributedSession(entry);
  const shown = sessions.filter(entry => entry.origin?.kind !== 'worker' && attributed(entry) && inProject(entry));
  // What the tree puts under "Unattributed activity", under the same disclosure here.
  const diagnostics = sessions.filter(entry => entry.origin?.kind !== 'worker' && !attributed(entry) && inProject(entry));
  const settles = new Set(shown.filter(entry => inboxSettled(entry, busy.get(entry.id))));
  // A settled chat ranks with the rest: one that failed long ago orders by recency and pages like any quiet chat.
  const rank = new Map(shown.map(entry => [entry.id, settles.has(entry) ? INBOX_REST : inboxRank(entry, busy.get(entry.id))]));
  // A pinned chat still leads the list, as it does its tree section; both groups rank by what each chat needs, then by recency.
  const chats = shown.sort((a, b) => Number(pinnedChat(b)) - Number(pinnedChat(a)) || rank.get(a.id)! - rank.get(b.id)! ||
    inboxActiveAt(b, busy.get(b.id)) - inboxActiveAt(a, busy.get(a.id)));
  const active = chats.filter(entry => !settles.has(entry));
  const settledChats = chats.filter(entry => settles.has(entry));
  // One project's list holds as many chats as its tree section would, cards and settled lines in the
  // order drawn, and "Show more" reads on. The selected chat and every chat that needs the person (or
  // whose worker does) stay in view beyond it: what needs acting on is never behind "Show more".
  const count = inboxProject ? projectVisibleCounts.get(inboxProject) ?? PROJECT_TASK_PAGE_SIZE : Infinity;
  const ordered = [...active, ...settledChats];
  const visible = new Set(ordered.filter((entry, index) => index < count || rank.get(entry.id)! < INBOX_WORKING ||
    entry.id === selectedId || children.get(entry.id)?.some(worker => worker.id === selectedId) === true));
  const cardsShown = active.filter(entry => visible.has(entry));
  const settled = settledChats.filter(entry => visible.has(entry));

  // Search and a new chat, the two things a list like this is opened for.
  const head = el('div', 'inbox-head');
  const search = el('button', 'inbox-search') as HTMLButtonElement;
  search.type = 'button'; search.dataset.inboxControl = 'search';
  search.setAttribute('aria-haspopup', 'dialog');
  search.append(icon('i-search'), el('span', 'inbox-search-label', () => t('Search')), el('kbd', '', () => primaryShortcut('K')));
  search.addEventListener('click', () => $('searchChatsButton').click());
  const compose = el('button', 'btn inbox-icon-button') as HTMLButtonElement;
  compose.type = 'button'; compose.dataset.inboxControl = 'compose'; compose.append(icon('i-pencil'));
  ui(compose, 'title', () => t('New chat'));
  ui(compose, 'aria-label', () => t('New chat'));
  compose.addEventListener('click', () => selectNewChat(inboxProject));
  head.append(search, compose);

  // The project filter: one button that opens a searchable list, then the chosen project's own menu.
  const filters = el('div', 'inbox-filters');
  const selected = projects.find(project => project.id === inboxProject);
  const note = selected ? chatgptLinkNote(selected) : null;
  const name = () => selected?.name ?? t('All');
  const trigger = el('button', 'inbox-project-trigger') as HTMLButtonElement;
  trigger.type = 'button'; trigger.dataset.inboxControl = 'picker';
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', String(inboxPicker.open));
  trigger.append(projectMark(selected), el('span', 'inbox-project-label', name));
  if (note) {
    const status = el('span', `session-status ${note.failed ? 'is-failed' : 'is-active'}`);
    if (!note.failed) syncSessionSpinner(status);
    trigger.append(status);
  }
  trigger.append(disclosureChevron('ico'));
  ui(trigger, 'title', () => [selected?.path ?? t('All'), ...(note ? [note.line] : [])].join('\n'));
  ui(trigger, 'aria-label', () => [t('Projects: {0}', [name()]), ...(note ? [note.line] : [])].join(' · '));
  trigger.addEventListener('click', () => { if (inboxPicker.open) inboxPicker.close(); else inboxPicker.show(); });
  filters.append(trigger);
  if (selected) {
    const { button } = projectMenu(selected.id, 'btn row-menu-button inbox-icon-button inbox-project-menu');
    button.dataset.inboxControl = 'project-menu';
    filters.append(button);
  }
  const add = el('button', 'btn inbox-icon-button inbox-add') as HTMLButtonElement;
  add.type = 'button'; add.dataset.inboxControl = 'add'; add.append(icon('i-plus'));
  ui(add, 'title', () => t('Add a project folder'));
  ui(add, 'aria-label', () => t('Add a project folder'));
  add.addEventListener('click', () => $('addProject').click());
  filters.append(add);

  const top = el('div', 'inbox-top');
  top.append(head, filters);
  const rows: HTMLElement[] = [top];
  // Each chat's sub-agents sit under it, behind the same arrow the project tree draws.
  const withWorkers = (entries: SessionSummary[], draw: (entry: SessionSummary) => HTMLElement): HTMLElement[] => {
    const items: HTMLElement[] = [];
    for (const entry of entries) {
      const row = draw(entry); items.push(row);
      const workers = children.get(entry.id); if (workers) workerGroup(entry.id, workers, row, items);
    }
    return items;
  };
  if (cardsShown.length) {
    const cards = el('div', 'inbox-cards');
    cards.append(...withWorkers(cardsShown, entry => inboxCard(entry, children.get(entry.id))));
    rows.push(cards);
  }
  const id = inboxProject;
  const older = !!id && !!projectHistory.get(id)?.cursor;
  let showMore: HTMLElement | null = null;
  if (id && (visible.size < ordered.length || older)) {
    const more = el('button', 'btn project-show-more', () => t("Show more")) as HTMLButtonElement;
    more.type = 'button'; more.dataset.inboxControl = 'show-more';
    ui(more, 'aria-label', () => t("Show more tasks in {0}", [selected?.name ?? t("this project")]));
    more.addEventListener('click', () => {
      projectVisibleCounts.set(id, count + PROJECT_TASK_PAGE_INCREMENT);
      // Older pages are read once the next page would reach past every chat already loaded.
      if (older && count + PROJECT_TASK_PAGE_INCREMENT > ordered.length) void loadProjectHistory(id);
      paintSessions();
    });
    showMore = more;
  }
  if (settled.length) {
    const box = document.createElement('details');
    box.className = 'inbox-settled';
    box.open = inboxSettledOpen;
    const heading = el('summary', 'inbox-settled-heading');
    heading.dataset.inboxControl = 'settled';
    // The lines drawn under it, not every settled chat: the rest wait behind "Show more".
    heading.append(el('span', '', () => t('Settled')), el('span', 'inbox-count', () => String(settled.length)));
    box.append(heading, ...withWorkers(settled, inboxSettledRow));
    box.addEventListener('toggle', () => { inboxSettledOpen = box.open; });
    rows.push(box);
  }
  // After both groups, outside Settled: it reads on in the whole list, and Settled may be closed.
  if (showMore) rows.push(showMore);
  const orphans = (children.get('other-workers') ?? []).filter(worker => !id || projectGroup(worker.projectId) === id);
  const history = workerHistory(orphans);
  if (history) rows.push(history);
  const unattributed = unattributedActivity(diagnostics);
  if (unattributed) rows.push(unattributed);
  if (!chats.length && !diagnostics.length) rows.push(inboxEmpty(id));
  $('projectList').replaceChildren();
  list.replaceChildren(...rows);
  restoreRowFocus(); restoreControlFocus();
  // A header control that went with the repaint (the menu of a project just removed) hands focus to the filter.
  if (hadControlFocus && !list.contains(document.activeElement)) inboxPickerTrigger()?.focus({ preventScroll: true });
  $('projectsEmpty').hidden = true;
  $('sessionsEmpty').hidden = true;
}

/**
 * The inbox's empty state. A chosen project whose own history is still being read, or not asked for
 * yet, is not known to be empty; one whose read failed offers to read it again.
 */
function inboxEmpty(id: string | null): HTMLElement {
  const history = id ? projectHistory.get(id) : undefined;
  if (id && history?.failed) {
    const box = el('div', 'empty inbox-retry');
    const retry = el('button', 'btn', () => t('Retry')) as HTMLButtonElement;
    retry.type = 'button'; retry.dataset.inboxControl = 'retry';
    // The read starts at once, so the repaint shows it loading.
    retry.addEventListener('click', () => { void loadProjectHistory(id); paintSessions(); });
    box.append(el('span', '', () => t("Could not load this project's chats.")), retry);
    return box;
  }
  // Not known to be empty: never read yet, or still reading on past pages that held only workers.
  if (id && (!history?.asked || (history.loading && !!history.cursor))) {
    const line = el('p', 'empty', () => t('Loading chats…'));
    line.setAttribute('role', 'status');
    return line;
  }
  return el('p', 'empty', () => t('No chats yet.'));
}

function projectSortEntries(groupOf: typeof projectGroup = projectGroup): Array<{ id: string; scope: string }> {
  const ids = new Set(projects.filter(project => !project.ungrouped).map(project => project.id));
  for (const entry of sessions) {
    if (entry.origin?.kind === 'worker' || isUnattributedSession(entry)) continue;
    const id = groupOf(entry.projectId);
    if (id) ids.add(id);
  }
  return [...ids].map(id => ({ id, scope: SIDEBAR_PROJECT_SCOPE }));
}

/** The project row's hover text: its folder and, when it has some, its related folders (#1689). */
function projectTooltip(project: LocalProject): string {
  const related = (project.relatedFolders ?? []).map(folder => folder.split(/[\\/]/).filter(Boolean).pop() ?? folder);
  return related.length ? `${project.path}\n${t('Related folders: {0}', [related.join(', ')])}` : project.path;
}

/**
 * The project's "⋯" button and the menu it opens (also at a right click): Color, Remove and, for a
 * native ChatGPT Project that could not be created, Retry. The project tree and the inbox share it.
 */
function projectMenu(id: string, className: string): { button: HTMLButtonElement; menu: (at?: { x: number; y: number }) => RowMenuOptions } {
  const owner = `project:${id}`;
  const button = el('button', className) as HTMLButtonElement;
  button.type = 'button'; button.dataset.rowMenu = owner; button.append(icon('i-more-vertical'));
  button.setAttribute('aria-haspopup', 'menu'); button.setAttribute('aria-expanded', String(rowMenuOpenFor(owner)));
  ui(button, 'title', () => t('More options'));
  ui(button, 'aria-label', () => t('More options'));
  const menu = (at?: { x: number; y: number }) => ({
    owner, at, label: () => projects.find(row => row.id === id)?.name ?? t('Unavailable project'),
    anchor: () => rowMenuButton(owner), items: () => projectMenuItems(id)
  });
  button.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); toggleRowMenu(menu()); });
  return { button, menu };
}

/**
 * Activity replaces sidebar nodes. Remembers the focused control, when it is one of `controls`, by its
 * owner (the nearest element carrying `owner`, the control itself included), and returns what puts
 * focus back on the same control of the same owner after the rebuild. Focus elsewhere, in the
 * composer or settings, is left alone.
 */
function sidebarFocus(list: HTMLElement, owner: string, controls: string[]): () => void {
  const focused = document.activeElement;
  const control = focused instanceof HTMLElement && list.contains(focused) ? controls.find(selector => focused.matches(selector)) : undefined;
  const id = control ? (focused as HTMLElement).closest<HTMLElement>(`[${owner}]`)?.getAttribute(owner) : null;
  return () => {
    if (!control || id == null) return;
    const host = [...list.querySelectorAll<HTMLElement>(`[${owner}]`)].find(node => node.getAttribute(owner) === id);
    (host?.matches(control) ? host : host?.querySelector<HTMLElement>(control))?.focus({ preventScroll: true });
  };
}

/** Each worker under the chat that started it; one whose chat is not loaded goes under 'other-workers'. */
function workerChildren(): Map<string, SessionSummary[]> {
  const children = new Map<string, SessionSummary[]>();
  const ids = new Set(sessions.map((entry) => entry.id));
  for (const entry of sessions) {
    if (entry.origin?.kind !== 'worker') continue;
    const parent = entry.origin.fromSessionId;
    const key = parent && ids.has(parent) && parent !== entry.id ? parent : 'other-workers';
    children.set(key, [...(children.get(key) ?? []), entry]);
  }
  return children;
}

/**
 * A chat's sub-agents: the arrow that shows or hides them, on the chat's row (or alone in `target`),
 * and while they are expanded their rows after it. Both sidebar layouts draw them this way.
 */
/** A main chat of a project as the sidebar lists it: the chat, its sub-agents, and whether it is the open one. */
type ProjectTask = { entry: SessionSummary; workers?: SessionSummary[]; selected: boolean };

/**
 * One chat group in its project (#1038): a disclosure with its chats, paged like the project's own
 * list. A group holding the open chat shows open whatever the person last chose for it.
 */
function chatGroupSection(group: ChatGroup, tasks: ProjectTask[]): HTMLElement {
  const section = document.createElement('details'); section.className = 'chat-group'; section.dataset.groupId = group.id;
  section.dataset.sortId = group.id; section.dataset.sortScope = chatGroupsScope(group.projectId);
  const holdsSelected = tasks.some(task => task.selected);
  section.open = holdsSelected || !collapsedGroups.has(group.id);
  const heading = el('summary', 'chat-group-heading');
  heading.dataset.sortHandle = '';
  heading.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
  const name = el('span', 'chat-group-name', group.name); name.dir = 'auto';
  heading.append(icon('i-group'), name, el('span', 'chat-group-count', String(tasks.length)));
  heading.title = group.name;
  // Like a project's disclosure: committed synchronously, so an activity repaint cannot lose the click.
  heading.addEventListener('click', event => {
    event.preventDefault();
    const open = collapsedGroups.has(group.id);
    if (open) collapsedGroups.delete(group.id); else collapsedGroups.add(group.id);
    section.open = open || holdsSelected;
  });
  const owner = `group:${group.id}`;
  const more = el('button', 'btn row-menu-button chat-group-menu') as HTMLButtonElement;
  more.type = 'button'; more.dataset.rowMenu = owner; more.append(icon('i-more-vertical'));
  more.setAttribute('aria-haspopup', 'menu'); more.setAttribute('aria-expanded', String(rowMenuOpenFor(owner)));
  ui(more, 'title', () => t('More options'));
  ui(more, 'aria-label', () => t('More options'));
  const menu = (at?: { x: number; y: number }): RowMenuOptions => ({
    owner, at, label: () => group.name, anchor: () => rowMenuButton(owner), items: () => [
      { action: 'rename', icon: 'i-pencil', label: () => t('Rename'), title: () => t('Rename this group'), run: () => void renameChatGroup(group) },
      { action: 'delete', icon: 'i-trash', danger: true, separated: true, label: () => t('Delete group'),
        title: () => t('Delete this group; its chats stay in the project'), run: () => void deleteChatGroup(group) }
    ]
  });
  more.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); toggleRowMenu(menu()); });
  heading.addEventListener('contextmenu', event => { event.preventDefault(); openRowMenu(menu({ x: event.clientX, y: event.clientY })); });
  heading.append(more);
  section.append(heading);
  // Pinned chats lead the group, then the person's own order within it.
  const order = (pinned: boolean): ProjectTask[] => {
    const members = tasks.filter(task => pinnedChat(task.entry) === pinned).map(task => ({ ...task, id: task.entry.id }));
    return sidebarOrder ? sidebarOrder.ordered(pinnedSortScope(chatGroupScope(group.id), pinned), members) : members;
  };
  const ordered = [...order(true), ...order(false)];
  const limit = groupVisibleCounts.get(group.id) ?? PROJECT_TASK_PAGE_SIZE;
  const shown = ordered.filter((task, index) => index < limit || task.selected);
  const rows: HTMLElement[] = [];
  for (const task of shown) {
    const row = sessionRow(task.entry);
    row.dataset.sortScope = pinnedSortScope(chatGroupScope(group.id), pinnedChat(task.entry));
    rows.push(row);
    if (task.workers) workerGroup(task.entry.id, task.workers, row, rows);
  }
  section.append(...rows);
  if (!tasks.length) section.append(el('p', 'chat-group-empty', () => t("Drag a chat here, or move it from its menu.")));
  if (shown.length < ordered.length) {
    const showMore = el('button', 'btn project-show-more chat-group-show-more', () => t("Show more")) as HTMLButtonElement;
    showMore.type = 'button'; ui(showMore, 'aria-label', () => t("Show more chats in {0}", [group.name]));
    showMore.addEventListener('click', () => { groupVisibleCounts.set(group.id, limit + PROJECT_TASK_PAGE_INCREMENT); paintSessions(); });
    section.append(showMore);
  }
  return section;
}

function workerGroup(key: string, workers: SessionSummary[], parentRow: HTMLElement | undefined, target: HTMLElement[]): void {
  const button = el('button', 'worker-toggle');
  button.append(disclosureChevron());
  ui(button, 'title', () => `${tn("{0} sub-agent", "{0} sub-agents", workers.length)} · ${tn("{0} active", "{0} active", workers.filter(sessionWorking).length)}`);
  ui(button, 'aria-label', () => tn("{0} {1} sub-agent", "{0} {1} sub-agents", workers.length, [expandedWorkers.has(key) ? t("Collapse") : t("Expand"), workers.length]));
  button.setAttribute('type', 'button'); button.setAttribute('aria-expanded', String(expandedWorkers.has(key)));
  button.addEventListener('click', (event) => { event.stopPropagation(); expandedWorkers.has(key) ? expandedWorkers.delete(key) : expandedWorkers.add(key); paintSessions(); });
  if (parentRow) { parentRow.append(button); parentRow.title += ` · ${button.title}`; } else target.push(button);
  // Folded away, a sub-agent that needs the person (an approval card, a block, a failure) marks the
  // chat itself, over its own spinner: needing someone outranks working, as in the Inbox's order.
  const needing = workers.filter(worker => workerState(worker) === 'attention').length;
  const top = parentRow?.querySelector<HTMLElement>('.sess-top');
  if (needing && top && !expandedWorkers.has(key)) {
    const label = () => tn('{0} sub-agent needs attention', '{0} sub-agents need attention', needing);
    const mark = el('span', 'session-status is-failed');
    ui(mark, 'title', label); ui(mark, 'aria-label', label);
    const own = top.querySelector('.session-status');
    if (own) own.replaceWith(mark); else top.append(mark);
    parentRow!.title += ` · ${label()}`;
  }
  if (expandedWorkers.has(key)) { const box = el('div', 'worker-group'); box.append(...workers.map(sessionRow)); target.push(box); }
}

/** Workers whose chat is not loaded, behind one quiet disclosure at the end of the list. */
function workerHistory(workers: SessionSummary[]): HTMLElement | null {
  if (!workers.length) return null;
  const history = document.createElement('details'); history.className = 'session-diagnostics';
  history.open = expandedWorkers.has('other-workers');
  // Named like the Inbox header's controls, so a live repaint keeps the keyboard on it.
  const summary = el('summary', '', () => t("Sub-agent history · {0}", [workers.length]));
  summary.dataset.inboxControl = 'sub-agent-history';
  history.append(summary);
  history.append(...workers.map(sessionRow));
  history.addEventListener('toggle', () => { if (history.isConnected) history.open ? expandedWorkers.add('other-workers') : expandedWorkers.delete('other-workers'); });
  return history;
}

/**
 * Activity no chat can be named for (no conversation id, not a desktop chat), behind one quiet
 * disclosure at the end of the list. Its rows' menus hold the Allow/Block unattributed calls switch.
 */
function unattributedActivity(entries: SessionSummary[]): HTMLElement | null {
  if (!entries.length) return null;
  const disclosure = document.createElement('details');
  disclosure.className = 'session-diagnostics';
  disclosure.open = diagnosticsExpanded;
  const summary = el('summary', '', () => t("Unattributed activity · {0}", [entries.length]));
  summary.dataset.inboxControl = 'unattributed';
  disclosure.append(summary);
  disclosure.append(...entries.map(sessionRow));
  disclosure.addEventListener('toggle', () => { diagnosticsExpanded = disclosure.open; });
  return disclosure;
}

/** A date heading in a chat list (#1919): quiet text, no count or icon. */
function dateHeading(section: DateSection): HTMLElement {
  const heading = el('div', 'chat-date-section', section.label);
  heading.setAttribute('role', 'heading'); heading.setAttribute('aria-level', '3');
  return heading;
}

function paintSessions(): void {
  // Keep the pointer's elected rows alive while asynchronous activity snapshots arrive.
  if (sidebarOrder?.interacting) return;
  // Nor replace the name field mid-word: an input method's composition (Chinese, Japanese,
  // Korean) lives in that exact node. The edit's end repaints with everything that changed.
  if (renaming && (document.activeElement as HTMLElement | null)?.classList.contains('sess-rename')) return;
  const layout = sidebarLayout();
  // The header's Mark all as seen shows only while a chat shows New response.
  const markAllSeenButton = $('markAllSeen'), markAllSeenFocused = document.activeElement === markAllSeenButton;
  markAllSeenButton.hidden = !sessions.some(newResponse);
  // It also hides when another path acknowledges the last one (an open chat's detail read), not only on its own click.
  const keepFocus = () => {
    // The keyboard goes on to search, beside it in either layout; the inbox draws its search control with the list.
    if (markAllSeenFocused && markAllSeenButton.hidden) (layout === 'inbox' ? $('chatList').querySelector<HTMLElement>('[data-inbox-control="search"]') : $('searchChatsButton'))?.focus({ preventScroll: true });
  };
  $('sessionList').classList.toggle('is-inbox', layout === 'inbox');
  if (layout !== 'inbox') inboxPicker.close();
  if (layout === 'inbox') {
    paintInbox();
    keepFocus();
    syncSelectedWorkspace();
    scheduleToolActivityExpiry();
    paintedLayout = layout;
    rememberPaintedSidebarPolicy();
    return;
  }
  const projectList = $('projectList'), chatList = $('chatList');
  // Activity replaces sidebar nodes. Keep an actively focused project control (its disclosure
  // or one of its buttons) attached to its exact project, without moving focus from the
  // composer or settings. A keyboard user tabbing to a project's buttons lost focus to the
  // page on the next repaint, and so did the color button after a pick.
  const restoreFocus = sidebarFocus(projectList, 'data-project-id', ['.project-heading', '.project-new', '.project-menu', '.project-show-more']);
  const restoreGroupFocus = sidebarFocus(projectList, 'data-group-id', ['.chat-group-heading', '.chat-group-menu', '.chat-group-show-more']);
  const children = workerChildren();
  const rows: HTMLElement[] = [];
  // A task and its expanded workers are one sidebar item for project pagination.
  // Store lightweight owners until the visible page is known. Creating DOM for
  // hundreds of older, off-page project tasks on every activity push stalls the renderer
  // even though those nodes are immediately discarded by the project page limit.
  const projectRows = new Map<string, ProjectTask[]>();
  const diagnostics: SessionSummary[] = [];
  // Date headings (#1919) for the chats list; each project's list has its own.
  const chatSection = dateSections();
  // Pinned chats lead their own list (#1133). Resolve project membership once for
  // this paint: scanning all sessions for each project and then searching the project
  // catalog for every comparison used to multiply work on frequent activity pushes.
  // A missing project remains grouped, just as projectGroup() does; only an explicitly
  // ungrouped project returns its chats to the ordinary list.
  const ungrouped = new Set(projects.filter(project => project.ungrouped).map(project => project.id));
  const groupOf = (id: string | null | undefined): string | null => id && !ungrouped.has(id) ? id : null;
  const scoped = new Map<string, SessionSummary[]>();
  for (const entry of sessions) {
    const scope = groupOf(entry.projectId) ?? '';
    const group = scoped.get(scope);
    if (group) group.push(entry);
    else scoped.set(scope, [entry]);
  }
  const orderedSessions = [...scoped].flatMap(([scope, members]) => {
    const ordered = (pinned: boolean) => {
      const rows = members.filter(entry => pinnedChat(entry) === pinned);
      return sidebarOrder ? sidebarOrder.ordered(pinnedSortScope(scope, pinned), rows) : rows;
    };
    return [...ordered(true), ...ordered(false)];
  });
  for (const entry of orderedSessions) {
    if (entry.origin?.kind === 'worker') continue;
    if (isUnattributedSession(entry)) { diagnostics.push(entry); continue; }
    const projectId = groupOf(entry.projectId);
    const workers = children.get(entry.id);
    if (projectId) {
      const tasks = projectRows.get(projectId) ?? [];
      tasks.push({ entry, workers, selected: entry.id === selectedId || workers?.some(worker => worker.id === selectedId) === true });
      projectRows.set(projectId, tasks);
    } else {
      const heading = pinnedChat(entry) ? null : chatSection(entry.updatedAt);
      if (heading) rows.push(dateHeading(heading));
      const row = sessionRow(entry); rows.push(row);
      row.dataset.sortScope = pinnedSortScope('', pinnedChat(entry));
      if (workers) workerGroup(entry.id, workers, row, rows);
    }
  }
  const history = workerHistory(children.get('other-workers') ?? []);
  if (history) rows.push(history);
  const projectEntries = projectSortEntries(groupOf);
  const orderedProjects = sidebarOrder?.ordered(SIDEBAR_PROJECT_SCOPE, projectEntries) ?? projectEntries;
  const projectSections: HTMLElement[] = [];
  for (const { id } of orderedProjects) {
    const project = projects.find(row => row.id === id);
    const section = document.createElement('details'); section.className = 'project-group'; section.dataset.projectId = id;
    if (project?.color) section.dataset.projectColor = project.color;
    section.dataset.sortId = id; section.dataset.sortScope = SIDEBAR_PROJECT_SCOPE;
    section.open = expandedProjects.has(id);
    const heading = el('summary', 'project-heading');
    heading.dataset.sortHandle = '';
    heading.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
    const label = el('span', 'project-name', () => project?.name ?? t("Unavailable project"));
    ui(heading, 'title', () => project ? projectTooltip(project) : t("Unavailable project"));
    heading.append(icon('i-folder'), label);
    if (project?.remote) {
      // A folder on a server (#1469): the address is the hover text, the badge says how it is reached.
      const badge = el('span', 'project-badge', () => 'SSH');
      ui(badge, 'title', () => project.remote ? `${project.remote.host}${project.remote.port ? `:${project.remote.port}` : ''}` : '');
      heading.append(badge);
    }
    section.append(heading);
    // Native `toggle` is queued after activation. A concurrent activity repaint can replace
    // this node first and lose the click. Commit the summary's pointer/keyboard click to the
    // one disclosure owner synchronously, then project it onto this details element.
    heading.addEventListener('click', event => {
      event.preventDefault();
      const open = !expandedProjects.has(id);
      if (open) expandedProjects.add(id); else expandedProjects.delete(id);
      section.open = open;
      if (open) void loadProjectHistory(id);
    });
    if (project) {
      // One button for the project's actions, as in ChatGPT; a right click on the row opens the same menu.
      const { button: more, menu } = projectMenu(id, 'btn row-menu-button project-menu');
      heading.addEventListener('contextmenu', event => { event.preventDefault(); openRowMenu(menu({ x: event.clientX, y: event.clientY })); });
      // The project's primary action, beside its menu rather than inside it: one click, as in ChatGPT.
      const create = el('button', 'btn row-menu-button project-new') as HTMLButtonElement;
      create.type = 'button'; create.dataset.newProject = id; create.append(icon('i-plus'));
      ui(create, 'title', () => t('New chat in this project'));
      ui(create, 'aria-label', () => t('New chat in this project'));
      create.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); selectNewChat(id); });
      heading.append(create, more);
    }
    // The project's chat groups lead its list (#1038); each holds its own chats, in its own order.
    const tasks: ProjectTask[] = [];
    const groupedTasks = new Map<string, ProjectTask[]>();
    for (const task of projectRows.get(id) ?? []) {
      const group = chatGroupOf(chatGroups, task.entry);
      if (!group || group.projectId !== id) { tasks.push(task); continue; }
      const members = groupedTasks.get(group.id);
      if (members) members.push(task); else groupedTasks.set(group.id, [task]);
    }
    for (const group of projectChatGroups(id)) section.append(chatGroupSection(group, groupedTasks.get(group.id) ?? []));
    const count = projectVisibleCounts.get(id) ?? PROJECT_TASK_PAGE_SIZE;
    const shown = tasks.filter((task, index) => index < count || task.selected);
    const shownRows: HTMLElement[] = [];
    const projectSection = dateSections();
    for (const task of shown) {
      const heading = pinnedChat(task.entry) ? null : projectSection(task.entry.updatedAt);
      if (heading) shownRows.push(dateHeading(heading));
      const row = sessionRow(task.entry);
      row.dataset.sortScope = pinnedSortScope(id, pinnedChat(task.entry));
      shownRows.push(row);
      if (task.workers) workerGroup(task.entry.id, task.workers, row, shownRows);
    }
    section.append(...shownRows);
    // The project's own older chats count as "more" too, once it is known to have some (#1190).
    const older = !!projectHistory.get(id)?.cursor;
    if (shown.length < tasks.length || older) {
      const more = el('button', 'btn project-show-more', () => t("Show more")) as HTMLButtonElement;
      more.type = 'button'; ui(more, 'aria-label', () => t("Show more tasks in {0}", [project?.name ?? t("this project")]));
      more.addEventListener('click', () => {
        projectVisibleCounts.set(id, count + PROJECT_TASK_PAGE_INCREMENT);
        if (older && count + PROJECT_TASK_PAGE_INCREMENT > tasks.length) void loadProjectHistory(id);
        paintSessions();
      });
      section.append(more);
    }
    projectSections.push(section);
  }
  const unattributed = unattributedActivity(diagnostics);
  if (unattributed) rows.push(unattributed);
  // A new node is not :hover until the pointer moves again: the row under it would lose its hover
  // look for a moment, and a sub-agent arrow would jump back to the menu's column and slide out again.
  // The row under the pointer is born pointed (until the pointer leaves), keeps its tooltip, and an
  // arrow that changed turns from where it was.
  const pointedId = [projectList, chatList].map(list => list.querySelector<HTMLElement>('.sess:hover')?.dataset.id).find(Boolean);
  const arrowsBefore = new Map([...projectList.querySelectorAll<HTMLElement>('.sess > .worker-toggle'), ...chatList.querySelectorAll<HTMLElement>('.sess > .worker-toggle')]
    .map(toggle => [toggle.parentElement!.dataset.id, toggle.getAttribute('aria-expanded')]));
  // Both scopes keep the existing sessionList drag/order owner and durable project binding.
  projectList.replaceChildren(...projectSections);
  chatList.replaceChildren(...rows);
  const pointed = pointedId
    ? [...projectList.querySelectorAll<HTMLElement>('.sess'), ...chatList.querySelectorAll<HTMLElement>('.sess')].find(row => row.dataset.id === pointedId)
    : undefined;
  if (pointed) {
    pointed.classList.add('is-pointed');
    pointed.addEventListener('pointerleave', () => pointed.classList.remove('is-pointed'), { once: true });
  }
  // The tooltip of the row still under the pointer follows the new row (its text may have changed);
  // any other tooltip goes with its row.
  const tooltip = document.getElementById('sessionTooltip');
  if (tooltip && pointed && tooltip.dataset.for === pointedId) placeSessionTooltip(tooltip, pointed);
  else if (tooltip) removeSessionTooltip();
  for (const list of [projectList, chatList]) {
    for (const toggle of list.querySelectorAll<HTMLElement>('.sess > .worker-toggle')) {
      const before = arrowsBefore.get(toggle.parentElement!.dataset.id);
      const now = toggle.getAttribute('aria-expanded');
      if (before === undefined || before === now) continue;
      toggle.querySelector<SVGElement>('.disclosure-chevron')?.animate?.([{ transform: `rotate(${before === 'true' ? 90 : 0}deg)` }, { transform: `rotate(${now === 'true' ? 90 : 0}deg)` }],
        { duration: 150, easing: 'cubic-bezier(.2, .8, .2, 1)' });
    }
  }
  restoreFocus();
  restoreGroupFocus();
  keepFocus();
  syncSelectedWorkspace();
  $('projectsEmpty').hidden = projectSections.length > 0;
  $('sessionsEmpty').hidden = rows.length > 0;

  scheduleToolActivityExpiry();
  paintedLayout = layout;
  rememberPaintedSidebarPolicy();
}

/** The panels beside the chat follow the selected chat whichever sidebar drew it. */
function syncSelectedWorkspace(): void {
  const workers = sessions.filter(entry => entry.origin?.kind === 'worker' && entry.origin.fromSessionId === selectedId && selectedId !== null);
  agentPanel?.update(selectedId, workers);
  filePanel?.update(selectedLocalProject());
  const project = selectedLocalProject();
  reviewPanel?.update(project, project && !project.remote && openChatSummary()?.projectId === project.id ? selectedId : null);
  workspaceDocks?.sync();
  workspaceTerminal?.update(selectedLocalProject());
  rightWorkspaceTerminal?.update(selectedLocalProject());
  badgeKey = badgeSignature();
  // Branch in new chat and Edit: the composer notices and the link back follow the selection in either layout.
  paintBranchNotices();
  paintEditNotice();
  syncBookmarks();
}

/**
 * Branch in new chat (#482). While a branch is being written, the composer says which chat and
 * reply it starts from; a branched chat links back to that reply. Nothing else carries over.
 */
function paintBranchNotices(): void {
  const draft = $('branchDraft');
  // A source chat deleted while its branch is a draft: the draft becomes a plain new chat.
  if (newChatBranch && !sessions.some(row => row.id === newChatBranch!.sessionId)) newChatBranch = null;
  const pending = newChatSelected && selectedId === null ? newChatBranch : null;
  draft.hidden = !pending;
  if (pending && draft.dataset.branchFor !== `${pending.sessionId}:${pending.messageId}`) {
    draft.dataset.branchFor = `${pending.sessionId}:${pending.messageId}`;
    // A row of the composer dock, drawn like its neighbours: icon, label, then the dock's own action.
    // Cancel undoes the Branch click: back to the reply it was made from. A source chat deleted
    // meanwhile leaves a plain new chat, with whatever was typed still in it.
    const cancel = dockAction(() => t('Cancel branch'), 'i-x', () => {
      const back = newChatBranch;
      newChatBranch = null;
      if (back && sessions.some(row => row.id === back.sessionId)) { void openBranchSource(back.sessionId, back.messageId); return; }
      paintBranchNotices(); $<HTMLTextAreaElement>('chatInput').focus();
    });
    cancel.classList.add('branch-draft-cancel');
    draft.replaceChildren(icon('i-git-branch'), el('span', 'queue-label', () => t('New chat from a reply in “{0}”', [pending.title])), cancel);
  } else if (!pending) delete draft.dataset.branchFor;
  const link = $<HTMLButtonElement>('chatBranchOrigin');
  const selected = !newChatSelected && selectedId ? sessions.find(row => row.id === selectedId) : undefined;
  const branchOf = selected?.origin?.branchOf;
  const source = branchOf && selected?.origin?.fromSessionId ? sessions.find(row => row.id === selected.origin!.fromSessionId) : undefined;
  link.hidden = !branchOf;
  link.disabled = !source;
  if (!branchOf) { delete link.dataset.branchSource; return; }
  const key = `${selected!.id}:${source?.id ?? ''}:${source ? shownSessionTitle(source) : ''}`;
  if (link.dataset.branchSource === key) return;
  link.dataset.branchSource = key;
  link.replaceChildren(icon('i-git-branch'), el('span', '', () => source
    ? t('Branched from “{0}”', [shownSessionTitle(source)]) : t('Branched from another chat')));
  link.onclick = source ? () => void openBranchSource(source.id, branchOf.messageId) : null;
}

/** The composer's notice while one of your questions is being edited, drawn as a dock row. */
function paintEditNotice(): void {
  const notice = $('editDraft');
  const editing = editingQuestion && !newChatSelected && selectedId === editingQuestion.sessionId ? editingQuestion : null;
  // The question being edited is marked in the chat, so an earlier one is easy to find.
  for (const row of $('timeline').querySelectorAll<HTMLElement>('.ev-user_message[data-question-id]'))
    row.classList.toggle('is-being-edited', row.dataset.questionId === editing?.messageId);
  notice.hidden = !editing;
  if (!editing) { delete notice.dataset.editFor; return; }
  if (notice.dataset.editFor === `${editing.messageId}:${editing.later}`) return;
  notice.dataset.editFor = `${editing.messageId}:${editing.later}`;
  const cancel = dockAction(() => t('Cancel edit'), 'i-x', () => endEditing(true));
  cancel.classList.add('edit-draft-cancel');
  notice.replaceChildren(icon('i-pencil'), el('span', 'queue-label', () => editing.later
    ? tn('Editing your message · replaces {0} later message', 'Editing your message · replaces {0} later messages', editing.later)
    : t('Editing your message')), cancel);
}

/** Puts one of your questions into the composer to edit it, keeping the draft that was there. */
function startEditing(event: Extract<SessionEvent, { kind: 'user_message' }>, later: number): void {
  if (!selectedId || !event.messageId) return;
  const input = $<HTMLTextAreaElement>('chatInput');
  const previousDraft = editingQuestion?.sessionId === selectedId ? editingQuestion.previousDraft : input.value;
  editingQuestion = { sessionId: selectedId, messageId: event.messageId, later, previousDraft };
  input.value = event.authoredText ?? userPromptText(event.message.text.trimStart()) ?? event.message.text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  paintEditNotice();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

/** Ends edit mode; `restore` gives the composer back the draft it held before. */
function endEditing(restore: boolean): void {
  const ended = editingQuestion;
  editingQuestion = null;
  if (ended && restore && selectedId === ended.sessionId) {
    const input = $<HTMLTextAreaElement>('chatInput');
    input.value = ended.previousDraft;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  }
  paintEditNotice();
}

/** Your question in this chat, as ChatGPT can edit it: its newest version, in a chat ChatGPT knows. */
function editableQuestion(event: SessionEvent, history: readonly SessionEvent[]): event is Extract<SessionEvent, { kind: 'user_message' }> {
  if (event.kind !== 'user_message' || !event.messageId || !NATIVE_ID.test(event.messageId)) return false;
  const chat = sessions.find(row => row.id === selectedId);
  if (!chat?.conversationId || !NATIVE_ID.test(chat.conversationId) || chat.origin?.kind === 'worker' || chat.origin?.kind === 'helper') return false;
  if (continuationMarkerOf(event.message.text)) return false;
  // A chat Compact & Resume left has its own messages; only the current one can be edited.
  if (event.time < Math.max(0, ...Object.values(chat.retiredChatAt ?? {}))) return false;
  return !history.some(other => other.kind === 'user_message' && other.replaces === event.messageId);
}

/**
 * Prompt recall: your messages as they were at its first press, how many back the composer's
 * recalled one is, and its text. A message recorded while you page through them doesn't shift the
 * list. Any other change to the composer ends it: an `input` event, or a draft replaced by send or
 * selection.
 */
let recall: { generation: number; draft: number; prompts: readonly string[]; back: number; text: string } | null = null;

/**
 * Whether you typed this message. The outbox row that sent it says when the app wrote it: a Goal or
 * Loop continue, a fresh-turn or recovery continue, or a plan stage. The outbox keeps only its newest
 * finished rows, and the recorded message keeps the same fields whoever wrote it, so a recorded input
 * id whose row is gone is left out. With no row and no input id it was sent in ChatGPT itself, so it
 * is yours, unless it is a worker's: its tasks come from the app.
 */
function typedPrompt(event: Extract<SessionEvent, { kind: 'user_message' }>): boolean {
  // A Goal or Loop follow-up its page typed has no outbox row; the recorder marked it.
  if (event.automatic) return false;
  // The recorded row id is exact; the message id also finds a row this window read before its receipt.
  const rows = pendingComposerInputs.filter(row => row.id === event.inputId ||
    (!!event.messageId && (row.messageId ? row.messageId === event.messageId : event.messageId === `input:${row.id}`)));
  // A correction sent together with the next queued checkpoint is recorded as the correction.
  const row = rows.find(entry => !rows.some(other => other.companionInputId === entry.id));
  if (!row) {
    if (event.inputId) return false;
    const origin = sessions.find(entry => entry.id === selectedId)?.origin?.kind;
    return origin !== 'worker' && origin !== 'helper' && (!event.agent || event.agent === 'prime');
  }
  return (row.authoredSource ?? 'text') !== 'none' && !row.finishOwner && !row.recovery && row.purpose !== 'rotation' && row.purpose !== 'decision';
}

/** The messages you typed in this chat as its timeline shows them (agent filter included), oldest first; no Compact & Resume prompts or folded versions. */
function sentPrompts(): string[] {
  const prompts: string[] = [];
  for (const item of timelineItems(visibleEvents())) {
    if (item.kind !== 'event' || item.event.kind !== 'user_message') continue;
    const event = item.event;
    // A stored message cut short would come back incomplete.
    if (event.authoredText === undefined && event.message.truncated) continue;
    if (!typedPrompt(event)) continue;
    const text = event.authoredText ?? userPromptText(event.message.text.trimStart()) ?? event.message.text;
    if (text.trim() && text !== prompts.at(-1)) prompts.push(text);
  }
  return prompts;
}

/**
 * ArrowUp and ArrowDown in an empty composer, or one still holding an unedited recalled message,
 * step through your earlier messages in this chat like a shell's history. Past the newest one the
 * composer is empty again. Recall only fills the composer; it never sends.
 */
function recallPrompt(event: KeyboardEvent): boolean {
  const up = event.key === 'ArrowUp';
  if ((!up && event.key !== 'ArrowDown') || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  if (selectedId === null || detailFor !== selectedId || editingQuestion?.sessionId === selectedId) return false;
  // Before the outbox is read, every message would count as typed; the arrows stay the caret's.
  if (!composerInputsLoaded) return false;
  const input = $<HTMLTextAreaElement>('chatInput');
  const current = recall?.generation === selectionGeneration && recall.draft === composerDraftGeneration && input.value === recall.text ? recall : null;
  const back = current?.back ?? 0;
  // Attached files and a plan are part of the draft; a recalled message would be sent with them.
  if (imageDrafts.get(draftKey())?.length || taskPlans.has(draftKey()) || (!back && authoredComposerText())) return false;
  // Up recalls with the caret at the start and Down with it at the end. Anywhere else the arrows are
  // the textarea's own, so they move the caret through every row, wrapped or typed, up to that edge.
  if (input.selectionStart !== input.selectionEnd || input.selectionStart !== (up ? 0 : input.value.length)) return false;
  const prompts = current?.prompts ?? sentPrompts();
  const next = back + (up ? 1 : -1);
  if (next < 0 || next > prompts.length) return false;
  const text = next ? prompts[prompts.length - next]! : '';
  event.preventDefault();
  input.value = text;
  // At the edge the next press in the same direction recalls again. The caret goes first: the
  // slash/file menu reads it on the input event.
  const caret = up ? 0 : text.length;
  input.setSelectionRange(caret, caret);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  // After the input event, which ends any earlier recall.
  recall = next ? { generation: selectionGeneration, draft: composerDraftGeneration, prompts, back: next, text } : null;
  // A screen reader doesn't read a value set by script, so the recalled message is announced.
  $('recallAnnounce').textContent = text;
  return true;
}

/** How long after a first Esc a second one stops the turn. */
const ESCAPE_STOP_MS = 1500;
let escapeStop: { generation: number; turnId: string; at: number; timer: number } | null = null;
function disarmEscapeStop(): void {
  if (!escapeStop) return;
  window.clearTimeout(escapeStop.timer);
  escapeStop = null;
  const status = $('composerStatus');
  if (status.textContent === t('Press Esc again to stop the turn')) status.textContent = '';
}
/**
 * Esc twice in an empty composer stops the running turn, as the Stop button does. The first press
 * only says so under the composer: one stray Esc must not end a long Goal run. A held key, modifiers,
 * IME composition and an Esc another control took (dictation, the slash menu) don't count.
 */
function escapeStopsTurn(event: KeyboardEvent): boolean {
  if (event.key !== 'Escape') return false;
  const send = $<HTMLButtonElement>('chatSend');
  const running = selectedId !== null && controlledSessionId === selectedId && controlledSelection === selectionGeneration && controlledTurnId !== null;
  // A held key repeats: it neither counts as the second press nor disarms the first.
  if (event.repeat) return false;
  if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
    !running || !controlledTurnId || controlledStopPending || send.dataset.action !== 'stop') { disarmEscapeStop(); return false; }
  event.preventDefault();
  const now = performance.now();
  // Only the turn the first press was for: a new turn started meanwhile needs its own two presses.
  const second = escapeStop?.generation === selectionGeneration && escapeStop.turnId === controlledTurnId && now - escapeStop.at <= ESCAPE_STOP_MS;
  disarmEscapeStop();
  // Stop exactly the turn both presses were for, as the button's Stop does; not through the form,
  // where an armed Plan would take the submission, and with no refresh that could swap the turn.
  if (second) { void stopCurrentTurn(); return true; }
  escapeStop = { generation: selectionGeneration, turnId: controlledTurnId, at: now, timer: window.setTimeout(disarmEscapeStop, ESCAPE_STOP_MS) };
  $('composerStatus').textContent = t('Press Esc again to stop the turn');
  return true;
}

/** How many messages each question (by seq) is followed by in the chat as shown: what editing it replaces. */
function laterMessageCounts(items: readonly TimelineItem[]): Map<number, number> {
  const later = new Map<number, number>();
  const counted = new Set<string>();
  for (const item of [...items].reverse()) {
    if (item.kind !== 'event') continue;
    const event = item.event;
    if (event.kind === 'user_message') later.set(event.seq, counted.size);
    if (event.kind === 'user_message' || (event.kind === 'assistant_message' && (event.final || event.state === 'final')))
      counted.add(`${event.kind}:${event.messageId ?? event.seq}`);
  }
  return later;
}

/** Whether the chat has messages older than the loaded ones, as the reader pages them in. */
function olderHistoryPending(): boolean {
  const oldest = events.reduce((least, event) => Math.min(least, residenceOf(event)), Infinity);
  return Number.isFinite(oldest) && oldest > 1 && oldest !== historyStart;
}

/**
 * Bookmarked answers of the open chat: marked with the bookmark under an answer, listed by the
 * header's bookmark button to jump back to them. Kept by main in the chat's own folder.
 */
let bookmarks: { sessionId: string; marks: SessionBookmark[] } | null = null;
let bookmarksLoading: string | null = null;

function bookmarked(sessionId: string, messageId: string): boolean {
  return bookmarks?.sessionId === sessionId && bookmarks.marks.some(mark => mark.messageId === messageId.toLowerCase());
}

/** The answer's start as one plain line, as its bookmark is listed; cut here so a long one is still accepted. */
function bookmarkExcerpt(text: string): string {
  const line = markdownVisibleText(providerEntitiesAsMarkdown(withoutMessageReaction(text)), { codeBlocks: false })
    .split(/\n\s*\n/).map(part => part.replace(/\s+/g, ' ').trim()).find(Boolean) ?? '';
  // A cut never leaves half of an emoji (a lone high surrogate) before the ellipsis.
  return line.length <= BOOKMARK_EXCERPT_MAX ? line : `${line.slice(0, BOOKMARK_EXCERPT_MAX - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`;
}

function bookmarkButton(sessionId: string, messageId: string, answer: { text: string; time: number }): HTMLButtonElement {
  const button = el('button', 'answer-action answer-bookmark') as HTMLButtonElement;
  button.type = 'button';
  button.dataset.bookmarkFor = messageId.toLowerCase();
  button.append(icon('i-bookmark'));
  paintBookmarkButton(button, bookmarked(sessionId, messageId));
  button.addEventListener('click', async () => {
    if (selectedId !== sessionId || button.dataset.busy) return;
    const on = !bookmarked(sessionId, messageId);
    button.dataset.busy = 'true';
    try {
      const marks = await run(api.setBookmark(sessionId, messageId, bookmarkExcerpt(answer.text) || t('Answer'), answer.time, on));
      if (Array.isArray(marks) && selectedId === sessionId) { bookmarks = { sessionId, marks }; paintBookmarks(); }
    } finally { delete button.dataset.busy; }
  });
  return button;
}

function paintBookmarkButton(button: HTMLElement, on: boolean): void {
  if (button.classList.contains('is-on') === on && button.dataset.painted) return;
  button.dataset.painted = 'true';
  button.classList.toggle('is-on', on);
  button.setAttribute('aria-pressed', String(on));
  setIcon(button.querySelector<HTMLElement>('i')!, on ? 'i-bookmark-fill' : 'i-bookmark');
  const label = () => on ? t('Remove bookmark') : t('Bookmark answer');
  ui(button, 'title', label); ui(button, 'aria-label', label);
}

/** Loads the open chat's bookmarks each time it is opened, then paints them. */
function syncBookmarks(): void {
  const id = !newChatSelected ? selectedId : null;
  if (bookmarks && bookmarks.sessionId !== id) bookmarks = null;
  if (!id) { paintBookmarks(); return; }
  if (bookmarks?.sessionId === id || bookmarksLoading === id) { paintBookmarks(); return; }
  bookmarksLoading = id;
  paintBookmarks();
  void Promise.resolve(api.listBookmarks(id)).catch(() => null).then(result => {
    if (bookmarksLoading === id) bookmarksLoading = null;
    if (selectedId !== id) return;
    // An unreadable list shows no marks; the answers still offer theirs.
    bookmarks = { sessionId: id, marks: result?.ok && Array.isArray(result.data) ? result.data : [] };
    paintBookmarks();
  });
}

/** The header's bookmark button and every answer's bookmark, for the open chat. */
function paintBookmarks(): void {
  const id = !newChatSelected ? selectedId : null;
  const marks = id && bookmarks?.sessionId === id ? bookmarks.marks : [];
  const button = $<HTMLButtonElement>('chatBookmarks');
  // A button about to hide hands its focus to the message box, never to nothing.
  if (!marks.length && !button.hidden && document.activeElement === button) $<HTMLTextAreaElement>('chatInput').focus();
  button.hidden = marks.length === 0;
  button.querySelector('.chat-bookmarks-count')!.textContent = String(marks.length);
  const label = () => tn('{0} bookmark in this chat', '{0} bookmarks in this chat', marks.length);
  ui(button, 'title', label); ui(button, 'aria-label', label);
  if (!marks.length && rowMenuOpenFor('bookmarks')) closeRowMenu();
  for (const answer of $('timeline').querySelectorAll<HTMLElement>('.answer-bookmark[data-bookmark-for]'))
    paintBookmarkButton(answer, marks.some(mark => mark.messageId === answer.dataset.bookmarkFor));
}

function bookmarkMenuItems(): RowMenuItem[] {
  const id = selectedId;
  if (!id || bookmarks?.sessionId !== id) return [];
  return bookmarks.marks.map(mark => ({
    action: 'bookmark',
    icon: 'i-bookmark-fill',
    label: () => mark.excerpt || t('Answer'),
    title: () => mark.excerpt,
    hint: () => clockTime(mark.messageTime),
    data: { bookmark: mark.messageId },
    run: () => void openBookmark(id, mark)
  }));
}

/**
 * Scrolls the open chat to a bookmarked answer, loading the history around it when needed. An
 * answer the recorded chat no longer holds takes its bookmark with it: its own button is gone, so
 * nothing else could remove it. A history that could not be read keeps the bookmark.
 */
async function openBookmark(sessionId: string, mark: SessionBookmark): Promise<void> {
  const selection = selectionGeneration;
  const reply = await Promise.resolve(api.locateMessage(sessionId, mark.messageId)).catch((error: unknown) => ({ ok: false as const, error: String(error) }));
  if (selection !== selectionGeneration || selectedId !== sessionId) return;
  if (!reply.ok) { toast(t(reply.error)); return; }
  if (reply.data) { await revealChatLocation(sessionId, reply.data); return; }
  const removed = await Promise.resolve(api.setBookmark(sessionId, mark.messageId, mark.excerpt, mark.messageTime, false))
    .catch((error: unknown) => ({ ok: false as const, error: String(error) }));
  // Another chat opened meanwhile: its view stays as it is, and it gets no message about this one.
  if (selection !== selectionGeneration || selectedId !== sessionId) return;
  if (removed.ok && bookmarks?.sessionId === sessionId) { bookmarks = { sessionId, marks: removed.data }; paintBookmarks(); }
  toast(t(removed.ok ? 'This answer is no longer in the chat, so its bookmark was removed.' : 'This answer is no longer in the chat.'));
}

/** The Edit action under one of your questions. */
function questionActions(event: Extract<SessionEvent, { kind: 'user_message' }>, later: number): HTMLElement {
  const bar = el('div', 'question-actions');
  const edit = el('button', 'answer-action question-edit') as HTMLButtonElement;
  edit.type = 'button';
  edit.append(icon('i-pencil'));
  ui(edit, 'title', () => t('Edit message')); ui(edit, 'aria-label', () => t('Edit message'));
  edit.addEventListener('click', () => startEditing(event, later));
  bar.append(edit);
  return bar;
}

/** Opens the chat a branch came from, at the exact reply it was branched from. */
async function openBranchSource(sessionId: string, messageId: string): Promise<void> {
  selectSession(sessionId);
  const selection = selectionGeneration;
  const location = await run(api.locateMessage(sessionId, messageId));
  if (!location || selection !== selectionGeneration || selectedId !== sessionId) return;
  await revealChatLocation(sessionId, location);
}

/** The reply a new chat may branch from: a native reply in a chat ChatGPT knows, never a worker's. */
function branchPoint(messageId: string | undefined): typeof newChatBranch {
  const source = sessions.find(row => row.id === selectedId);
  if (!source || !messageId || !NATIVE_ID.test(messageId) || !source.conversationId || !NATIVE_ID.test(source.conversationId)) return null;
  if (source.origin?.kind === 'worker' || source.origin?.kind === 'helper') return null;
  return { sessionId: source.id, conversationId: source.conversationId, messageId, title: shownSessionTitle(source) };
}

/** Repaint once at the nearest activity-window boundary; no polling clock is needed. */
function scheduleToolActivityExpiry(): void {
  window.clearTimeout(toolActivityTimer);
  toolActivityTimer = undefined;
  if (!visible) return;
  const now = Date.now();
  let nearest = Number.POSITIVE_INFINITY;
  for (const summary of sessions) {
    const lastToolCallAt = summary.lastToolCallAt;
    const lastActivityAt = Math.max(summary.startedAt, lastToolCallAt ?? 0);
    if (!recentChatActivity(summary, now)) continue;
    const expiry = summary.activityExpiresAt ?? lastActivityAt + CHAT_ACTIVE_MS;
    if (expiry > now) nearest = Math.min(nearest, expiry);
  }
  if (!Number.isFinite(nearest)) return;
  toolActivityTimer = window.setTimeout(() => paintSessions(), Math.max(1, nearest - now + 1));
}

function canonicalMessageKey(event: SessionEvent): string | null {
  if (event.kind === 'tool_call') return `tool_call\u0000${event.call.callId}`;
  if (event.kind === 'native_image') return `native_image\u0000${event.messageId}\u0000${event.providerAssetId}`;
  if ((event.kind === 'user_message' || event.kind === 'assistant_message') && event.messageId) {
    return `${event.kind}\u0000${event.messageId}`;
  }
  return null;
}

/** Bumped by every clear and delayed write of #turnAnnounce, so a stale delayed write is dropped. */
let turnAnnounceWrite = 0;
/** Long enough for a screen reader to finish "Reply finished" before the next one is queued. */
const TURN_ANNOUNCE_GAP_MS = 1000;
/**
 * Opt-in (Appearance → Accessibility): a reply that completes in the open chat is read out once.
 * Only live deltas arrive here, so a chat opened after its reply finished stays quiet. The next turn
 * empties the region, so the same words are read again when that one ends. Several completions in
 * one read are each read out, one after another.
 */
function announceFinishedTurns(delta: readonly SessionEvent[]): void {
  const region = $('turnAnnounce'), before = region.textContent, text = t("Reply finished");
  let finished = 0;
  for (const event of delta) {
    if (event.kind === 'user_message' || event.kind === 'turn_start') { region.textContent = ''; turnAnnounceWrite++; }
    else if (event.kind === 'turn_end' && event.outcome === 'completed') finished++;
  }
  // A Goal or Loop continue can start the next turn in the same read: the end still counts.
  if (finished === 0 || deps.state()?.config.ui.announceTurns !== true) return;
  // A later read or a chat switch in between wins: it bumps the write, and what is still waiting drops.
  const selection = selectionGeneration, write = ++turnAnnounceWrite;
  const current = (): boolean => selection === selectionGeneration && write === turnAnnounceWrite && deps.state()?.config.ui.announceTurns === true;
  // The region is emptied and filled in a later task, so a screen reader hears each as a change.
  const say = (remaining: number): void => {
    region.textContent = '';
    window.setTimeout(() => { if (current()) { region.textContent = text; next(remaining - 1); } }, 100);
  };
  const next = (remaining: number): void => {
    if (remaining > 0) window.setTimeout(() => { if (current()) say(remaining); }, TURN_ANNOUNCE_GAP_MS);
  };
  // The region held these words when the read began, so it is emptied first.
  if (before !== text) { region.textContent = text; next(finished - 1); } else say(finished);
}

const retractedResidentKeys = new Set<string>();

/** Merge one sequence-cursor delta without letting canonical message revisions duplicate rows. */
function mergeDetailDelta(delta: SessionEvent[]): boolean {
  if (delta.length === 0) return false;
  let changed = false;
  const merged = [...events];
  const floor = events.length ? Math.min(...events.map(residenceOf)) : 0;
  const messageRows = new Map<string, number>();
  for (let index = 0; index < merged.length; index++) {
    const key = canonicalMessageKey(merged[index]!);
    if (key) messageRows.set(key, index);
  }
  for (const event of delta) {
    const retracted = event.kind === 'assistant_message' && event.retracted === true;
    const key = canonicalMessageKey(event);
    const index = key ? messageRows.get(key) : undefined;
    if (index !== undefined) {
      if (retracted && key) retractedResidentKeys.add(key);
      else if (!retracted && key) retractedResidentKeys.delete(key);
      merged[index] = event;
      changed = true;
    } else {
      if (retracted) continue;
      // An old canonical revision is not newly authored history. Its original
      // page still owns it; admitting it here would evict an unrelated live row.
      if (residenceOf(event) < floor && !(key && retractedResidentKeys.has(key))) continue;
      if (key) {
        retractedResidentKeys.delete(key);
        messageRows.set(key, merged.length);
      }
      merged.push(event);
      changed = true;
    }
  }
  if (!changed) return false;
  const active = merged.filter(event => !(event.kind === 'assistant_message' && event.retracted === true));
  const folded = chronological(foldProgress(active));
  events = retainTimelinePage(folded, 'newer');
  return true;
}

let controlsGeneration = 0;
let lastSummaryTimer: ReturnType<typeof setTimeout> | null = null;
/** The stuck compaction already asked again once after its deadline passed during a controls read. */
let lastSummaryLateRefresh = '';
/** Chats whose "Continue from the last summary" request is still running, with the selection it was pressed in. */
const summaryActions = new Map<string, number>();

/** Retires the saved-summary offer: the dot, the screen-reader notice and its binding, the action, the timer. */
function clearSummaryOffer(): void {
  if (lastSummaryTimer) { clearTimeout(lastSummaryTimer); lastSummaryTimer = null; }
  ui($('contextMeterNotice'), 'textContent', () => '');
  $('contextMeter').removeAttribute('data-attention');
  const resume = $('resumeLastSummary');
  resume.hidden = true;
  delete resume.dataset.handoffId;
}
let controlledSessionId: string | null = null;
let controlledTurnId: string | null = null;
/** A turn the page still holds after the app stopped counting it as work: Stop only, no Working (2.1.47 round). */
let controlledHeldTurnId: string | null = null;
/** The ChatGPT chat the controls were read for: Stop names it, so it never acts on a chat the session moved to. */
let controlledConversationId: string | null = null;
let controlledSelection = -1;
let controlledStopPending = false;
let controlledFinishWaiting = false;
/** No page picked up this chat's repairs, so recovery gave up on it (#1787). */
let controlledPageless = false;
let controlledQueueAtFinish = false;
let controlledCanInject = false;
let controlledCanSendDirectly = false;
let controlledRecovery: RecoveryCountdown[] = [];
let pendingComposerInputs: InputEntry[] = [];
/** Whether this window has read the outbox yet; prompt recall needs it to tell the app's sends from yours. */
let composerInputsLoaded = false;
let inputQueueGeneration = 0;
let goalIntentGeneration = 0;
let goalProgress: (Omit<TaskProgress, 'phase'> & { phase: string; selection: number; inputId?: string }) | null = null;
function cancelGoalRequest(): void {
  const requestId = goalProgress?.requestId;
  goalProgress = null;
  if (requestId) void api.cancelTaskRequest?.(requestId);
  paintGoalProgress();
}
type GoalDraftPresentation = { stage: string; model: string; text: string; error: string | null; userAction?: string };
let goalDraftView: GoalDraftPresentation | null = null;
let goalWaitView: import('../shared/goal.js').GoalWait | null = null;
let finishGoalDraftView: GoalDraftPresentation | null = null;
function localizedGoalError(error: string): string {
  const message = goalErrorMessage(error);
  const delivery = /^The helper prompt could not be delivered\. (.+)$/.exec(message);
  if (delivery) return t('The helper prompt could not be delivered. {0}', [delivery[1]!]);
  const http = /^The continuation provider rejected the request \(HTTP (\d{3})\)\. Check its status and the configured model or endpoint\.$/.exec(message);
  if (http) return t('The continuation provider rejected the request (HTTP {0}). Check its status and the configured model or endpoint.', [http[1]!]);
  const code = /^The continuation could not proceed\. Check the app diagnostics for details \(([^)]+)\)\.$/.exec(message);
  if (code) return t('The continuation could not proceed. Check the app diagnostics for details ({0}).', [code[1]!]);
  return t(message);
}
function paintGoalProgress(): void {
  let row = document.getElementById('goalLifecycle');
  if (!row) { row = el('div', 'queued-input'); row.id = 'goalLifecycle'; row.setAttribute('role', 'status'); $('activeGoalRow').before(row); }
  const progress = goalProgress?.selection === selectionGeneration ? goalProgress : null;
  const entry = progress?.inputId ? pendingComposerInputs.find(item => item.id === progress.inputId) : undefined;
  const finishDraft = controlledSessionId === selectedId && controlledSelection === selectionGeneration ? finishGoalDraftView : null;
  const draft = finishDraft ?? (controlledSessionId === selectedId && controlledSelection === selectionGeneration ? goalDraftView : null);
  const wait = controlledSessionId === selectedId && controlledSelection === selectionGeneration ? goalWaitView : null;
  const off = $<HTMLSelectElement>('chatAutomation').value === 'off';
  if (off && !finishDraft) { row.hidden = true; row.replaceChildren(); row.setAttribute('aria-busy', 'false'); return; }
  let phase = progress?.phase ?? '';
  let text = progress?.text ?? '', error = progress?.error;
  if (entry) { phase = entry.state; error = entry.error ?? undefined; }
  if (draft && (!off || finishDraft) && (finishDraft || !['saving', 'failed'].includes(phase))) { phase = draft.stage; text = draft.text; error = draft.error ?? undefined; }
  else if (wait && !['saving', 'failed'].includes(phase)) { phase = 'settling'; text = ''; error = undefined; }
  // The next step's draft waits for the Goal step reviewer before it asks the helper (#1832).
  if (phase === 'sending' && wait?.reason === 'reviewer') { phase = 'settling'; text = ''; error = undefined; }
  // A ready message held before Send by Chats working at once says why, not "Message ready" (CodeRabbit on #2051).
  if (phase === 'ready' && (wait?.reason === 'slots' || wait?.reason === 'paused')) { phase = 'settling'; text = ''; error = undefined; }
  const labels: Record<string, string> = { saving: t("Saving task…"), saved: t("Task saved · waiting for the next completed answer"),
    preparing: t("Preparing the opening message…"), generating: t("Generating the opening message…"), ready: t("Message ready · awaiting ChatGPT delivery"),
    sending: t("Preparing a continuation…"), answering: t("Generating a continuation…"), queued: t("Opening message queued"),
    browser: t("Sending opening message to ChatGPT…"), sent: t("Opening message sent"), tool: t('Opening message delivered to the active turn'),
    failed: t("Task could not continue"), cancelled: t("Opening message cancelled"), paused: t("Automation paused · task text preserved"), 'no-reply': goalNeedsUserAction() !== null ? t("Goal needs your action") : t("Goal reached") };
  if (phase === 'retrying') { text = ''; error = undefined; }
  labels.retrying = t("Provider busy · retry {0}{1}", [progress?.attempt ?? '', progress?.retryAt ? t(' at {0}', [new Date(progress.retryAt).toLocaleTimeString(currentLanguage())]) : '']);
  const mode = $<HTMLSelectElement>('chatAutomation').value === 'loop' ? t('Loop') : t('Goal');
  labels.settling = `${mode} · ${wait?.reason === 'native-busy' ? t('ChatGPT resumed work · waiting before retry') : wait?.reason === 'silence' ? t('Waiting before recovery reload') : wait?.reason === 'quiet' ? t('Waiting for tool inactivity') :
    wait?.reason === 'reviewer' ? t('Waiting for the reviewer') : wait?.reason === 'workers' ? t('Waiting for this chat’s sub-agents') : wait?.reason === 'tools' ? t('Waiting for running tools') : wait?.reason === 'listening' ? t('Waiting for activity after recovery') : wait?.reason === 'closed' ? t('Paused until this chat is open in the browser') : wait?.reason === 'slots' ? t('Waiting for a free slot (Chats working at once)') : wait?.reason === 'paused' ? t('ChatGPT asked to slow down') : t('Answer settling')}`;
  // The dock already describes this same silence/listening deadline. Keep the
  // Loop/Goal task controls, but do not present its shared wait as another action.
  const sharedRecoveryWait = phase === 'settling' && wait?.until !== undefined &&
    ['silence', 'listening', 'native-busy', 'quiet'].includes(wait.reason) && controlledRecovery.some(countdown =>
      ['silence', 'post-reload', 'native-busy', 'thinking-failed'].includes(countdown.kind) &&
      countdown.deadline === wait.until && (countdown.visibleAt ?? 0) <= Date.now());
  // "Goal reached" is said by the Goal row itself; a second row would only repeat it.
  row.hidden = !phase || sharedRecoveryWait || (phase === 'no-reply' && !error && goalReachedShown());
  if (row.hidden) { row.replaceChildren(); row.setAttribute('aria-busy', 'false'); return; }
  const busy = ['settling', 'saving', 'preparing', 'generating', 'retrying', 'sending', 'answering', 'browser', 'queued', 'ready'].includes(phase) && !error &&
    !(phase === 'settling' && wait?.reason === 'closed');
  row.setAttribute('aria-busy', String(busy));
  const marker = el('span', busy ? 'session-status is-working' : 'session-status');
  const body = el('div', 'queue-label'); body.append(el('span', '', error ? `${labels.failed}: ${localizedGoalError(error)}` : labels[phase] ?? phase));
  if (text && ['generating', 'answering', 'preparing'].includes(phase)) { const preview = el('pre', 'goal-live-preview', text.slice(-8000)); body.append(preview); }
  row.replaceChildren(marker, body);
  // Nothing settles while the chat is closed; opening it is the way on, as from its sidebar row.
  if (phase === 'settling' && wait?.reason === 'closed' && selectedId) {
    const id = selectedId;
    row.append(dockAction(() => t("Open this chat in your browser"), 'i-out', () => void run(api.openSessionChat(id))));
  }
  if (phase === 'settling' && wait?.until) {
    const seconds = Math.max(0, Math.ceil((wait.until - Date.now()) / 1000));
    const left = countdownClock(seconds);
    // The reviewer's deadline is when Goal goes on without the review (#1832), not another check.
    const timer = el('span', 'recovery-countdown', wait.reason === 'reviewer'
      ? (seconds ? t('Continues without the review in {0}', [left]) : t('Continuing without the review…'))
      : wait.reason === 'paused' ? t('Resumes in {0}', [left])
      : seconds ? t('Check in {0}', [left]) : t('Checking for activity…'));
    timer.setAttribute('role', 'timer'); timer.setAttribute('aria-live', 'off'); row.append(timer);
  }
}
const cancelledStarts = new Set<string>();
function inputBelongsToCurrentSelection(entry: Pick<InputEntry, 'id' | 'sessionId' | 'deliveredSessionId'>): boolean {
  return selectedId === null
    ? pendingNewInput?.generation === selectionGeneration && entry.id === pendingNewInput.id
    : (entry.sessionId ?? entry.deliveredSessionId) === selectedId;
}

function cancellablePendingInput(entry: InputEntry): boolean {
  return inputBelongsToCurrentSelection(entry) &&
    (!queuedFollowup(entry) || entry.state === 'browser') && ['queued', 'browser'].includes(entry.state) &&
    !anchoredPendingInput(entry);
}

function pendingComposerInput(): InputEntry | undefined {
  return [...startingInputs.values(), ...pendingComposerInputs].find(cancellablePendingInput);
}
let durationTimer: number | undefined;
/** Whether the selected chat's running turn takes a message now (Send directly). */
function canSendQueuedNow(): boolean {
  return selectedId !== null && controlledSessionId === selectedId && controlledSelection === selectionGeneration && controlledCanSendDirectly;
}
/** The running turn whose delivery choice was last set to the Follow-up default. */
let followUpTurn: string | null = null;
/** Codex's "Follow-up behavior": messages typed during a turn wait for its end instead of joining it. */
function followUpQueues(): boolean {
  return deps.state()?.config.ui.followUp === 'queue';
}
let paintedPendingCancel: { id: string; target: string | null; selection: number } | null = null;
function paintDeliveryControls(): void {
  paintGoalProgress();
  for (const button of document.querySelectorAll<HTMLButtonElement>('#finishQueue .queue-send-now')) button.hidden = !canSendQueuedNow();
  const working = selectedId !== null && controlledSessionId === selectedId && controlledSelection === selectionGeneration && controlledTurnId !== null;
  const queueAtFinish = selectedId !== null && controlledSessionId === selectedId && controlledSelection === selectionGeneration && controlledQueueAtFinish;
  const canInject = selectedId !== null && controlledSessionId === selectedId && controlledSelection === selectionGeneration && controlledCanInject;
  const canSendDirectly = selectedId !== null && controlledSessionId === selectedId && controlledSelection === selectionGeneration && controlledCanSendDirectly;
  const files = imageDrafts.get(draftKey()) ?? [];
  const nativeFiles = files.some(file => 'id' in file) && !(canInject && injectableAttachments(files));
  $('queueAtFinish').hidden = !queueAtFinish || nativeFiles;
  ui($('afterTurnLabel'), 'textContent', () => queueAtFinish && !nativeFiles ? t("Queue at Session finish") : t("After this turn"));
  const generate = $<HTMLButtonElement>('generateFinishGoal');
  const queued = [...startingInputs.values(), ...pendingComposerInputs].some(entry =>
    (entry.sessionId ?? entry.deliveredSessionId) === selectedId && ['queued', 'browser', 'tool'].includes(entry.state));
  generate.hidden = !working || !controlledFinishWaiting || queued || controlledStopPending || !!finishGoalDraftView;
  generate.disabled = generate.dataset.busy === `${selectedId}:${controlledTurnId}`;
  const sendOption = $<HTMLSelectElement>('sendMode').querySelector('option[value="auto"]');
  const immediateLabel = () => nativeFiles && working ? t("After this turn") : canSendDirectly ? t("Send directly") : canInject ? t("Inject now") : t("Send");
  if (sendOption) ui(sendOption, 'textContent', immediateLabel);
  ui($('immediateDeliveryLabel'), 'textContent', immediateLabel);
  const immediateAction = $('sendOptions').querySelector<HTMLElement>('[data-delivery="auto"]');
  if (immediateAction) immediateAction.hidden = (nativeFiles && working) || canInject;
  const injectionAction = $('sendOptions').querySelector<HTMLElement>('[data-delivery="tool"]');
  // A text for the running turn goes through ChatGPT's composer either way (Send directly); Inject now
  // stays a separate choice only where it differs: a Pro turn, or images into the tool result.
  const explicitInjection = (canInject && (!files.length || injectableAttachments(files))) ||
    (canSendDirectly && files.length > 0 && injectableAttachments(files));
  if (injectionAction) injectionAction.hidden = !explicitInjection;
  // Each running turn starts from the Follow-up default; a choice made in the menu lasts for that turn.
  const turnKey = working && (canInject || canSendDirectly || queueAtFinish) ? `${selectedId}:${controlledTurnId}` : null;
  if (turnKey !== followUpTurn) {
    followUpTurn = turnKey;
    if (turnKey) $<HTMLSelectElement>('sendMode').value = followUpQueues() ? 'after-turn' : 'auto';
  }
  if ($<HTMLSelectElement>('sendMode').value === 'tool' && !explicitInjection) $<HTMLSelectElement>('sendMode').value = 'auto';
  if (canInject && explicitInjection && $<HTMLSelectElement>('sendMode').value === 'auto') $<HTMLSelectElement>('sendMode').value = 'tool';
  if (!canInject && !canSendDirectly && !queueAtFinish) $<HTMLSelectElement>('sendMode').value = 'auto';
  const pending = pendingComposerInput();
  const held = selectedId !== null && controlledSessionId === selectedId && controlledSelection === selectionGeneration && controlledHeldTurnId !== null;
  const stop = (working || held || !!pending) && !currentPreparedPlan() && !authoredComposerText().trim() && !(imageDrafts.get(draftKey())?.length);
  // Hover selects delivery for the next message. Clicking the empty-composer
  // Stop still acts immediately; there is no second Stop action in the menu.
  $('sendOptions').hidden = !canInject && !canSendDirectly && !queueAtFinish;
  const send = $<HTMLButtonElement>('chatSend');
  const planMode = taskPlans.has(draftKey()), preparedPlan = currentPreparedPlan();
  send.disabled = !!preparedPlan && (preparedPlan.sending || preparedPlan.stages.some(stage => !stage.trim()));
  send.dataset.action = stop ? 'stop' : 'send';
  ui(send, 'aria-label', () => stop ? (controlledStopPending ? t("Stop requested") : t("Stop turn")) : t("Send message"));
  paintedPendingCancel = stop && !working && !held && pending ? { id: pending.id, target: selectedId, selection: selectionGeneration } : null;
  if (stop && !working && !held && pending) ui(send, 'aria-label', () => t("Cancel delivery"));
  const planAction = selectedId && !chatKnownIdle(selectedId) ? t("Queue plan at Session finish") : t("Start full plan");
  if (preparedPlan && !stop) send.setAttribute('aria-label', planAction);
  else if (planMode && !stop) ui(send, 'aria-label', () => t("Generate plan"));
  send.classList.toggle('is-plan-ready', !!preparedPlan && !stop);
  ui(send, 'title', () => stop && !working && !held && pending ? t("Cancel delivery") : preparedPlan && !stop ? planAction : planMode && !stop ? t("Click to generate plan") : '');
  send.classList.toggle('is-stop', stop);
  for (const button of $('sendOptions').querySelectorAll<HTMLElement>('[data-delivery]')) {
    button.setAttribute('aria-checked', String(button.dataset.delivery === (nativeFiles && working && $<HTMLSelectElement>('sendMode').value !== 'tool' ? 'after-turn' : $<HTMLSelectElement>('sendMode').value)));
  }
}
function dockAction(label: string | (() => string), symbol: string, click: (event: MouseEvent) => void): HTMLButtonElement {
  const button = el('button', 'dock-action') as HTMLButtonElement;
  const description = typeof label === 'function' ? label : () => label;
  button.type = 'button'; ui(button, 'title', description); ui(button, 'aria-label', description);
  button.append(icon(symbol)); button.onclick = click; return button;
}
/** Whether the selected chat's last Goal decision, still current, was "the goal is met". */
function goalReachedShown(): boolean {
  return controlledSessionId === selectedId && controlledSelection === selectionGeneration && goalDraftView?.stage === 'no-reply' &&
    !finishGoalDraftView;
}
/** The action a Goal stopped on because only the user can take it (possibly an empty line), or null for any other state (#2387). */
function goalNeedsUserAction(): string | null {
  return goalReachedShown() ? goalDraftView?.userAction ?? null : null;
}
/** What the stable live region last announced, so a repaint of the same decision is not read out again. */
let goalActionAnnounced = '';
function announceGoalAction(needsUser: string | null): void {
  const live = document.getElementById('goalActionLive');
  if (!live) return;
  const key = needsUser === null ? '' : `${selectedId}\n${needsUser}`;
  if (key === goalActionAnnounced) return;
  goalActionAnnounced = key;
  live.textContent = needsUser === null ? '' : `${t("Goal needs your action")}${needsUser ? ': ' + needsUser : ''}`;
}
function paintActiveGoal(): void {
  const row = $('activeGoalRow');
  const mode = $<HTMLSelectElement>('chatAutomation').value;
  row.hidden = mode === 'off';
  if (row.hidden) { row.replaceChildren(); announceGoalAction(null); return; }
  const objective = $<HTMLTextAreaElement>('sessionObjective').value.trim();
  // A run whose helper decided the goal is met has ended; the objective stays for a later message.
  const reached = mode === 'goal' && goalReachedShown();
  const needsUser = mode === 'goal' ? goalNeedsUserAction() : null;
  // The row itself is not a live region (it is rebuilt on every paint); this stable one carries the news.
  announceGoalAction(needsUser);
  const label = el('span', 'queue-label', () => `${mode === 'loop' ? t("Loop") : needsUser !== null ? t("Goal needs your action") : reached ? t("Goal reached") : t("Pursuing goal")}${needsUser !== null ? (needsUser ? ' · ' + needsUser : '') : objective ? ' · ' + objective : ''}`);
  // The action is the point of this row: it wraps in a narrow dock instead of being clipped to one line.
  label.classList.toggle('goal-action-label', needsUser !== null);
  label.title = needsUser ? `${needsUser}\n\n${objective}`.trim() : objective;
  row.replaceChildren(icon(needsUser !== null ? 'i-warning' : reached ? 'i-check' : 'i-pulse'), label,
    dockAction(() => t("Pause automation"), 'i-power', () => { const select = $<HTMLSelectElement>('chatAutomation'); select.value = 'off'; select.dispatchEvent(new Event('change')); }),
    dockAction(() => t("Edit task"), 'i-pencil', event => {
      // This opener is outside the menu; its click must not immediately dismiss it.
      event.stopPropagation();
      openObjectiveEditor();
    }));
}
// A mode-menu pencil edits that mode's objective without switching automation;
// Save applies the objective and turns the mode on through the existing path.
let objectiveEditMode: 'goal' | 'loop' | null = null;
// Saving hands progress and failures to the dock's lifecycle row; the editor closes.
function closeObjectiveEditor(): void {
  $<HTMLDetailsElement>('composerSettings').open = false;
  $('composerSettings').querySelector<HTMLElement>('summary')!.focus();
}
function openObjectiveEditor(mode: 'goal' | 'loop' | null = null): void {
  const current = $<HTMLSelectElement>('chatAutomation').value;
  const next = mode && mode !== current ? mode : null;
  if (next && next !== $<HTMLSelectElement>('sessionObjectiveMode').value) {
    cancelGoalRequest(); goalIntentGeneration++;
    $('sessionObjective').dataset.edited = 'true'; delete $('sessionObjective').dataset.saved;
  }
  objectiveEditMode = next; paintAutomationSwitch();
  $('composerSettings').classList.remove('mode-picker');
  $<HTMLDetailsElement>('composerSettings').open = true;
  $<HTMLTextAreaElement>('sessionObjective').focus();
}
type TaskPlanDraft = { text: string; requestId: string | null; stages: string[] | null; sending: boolean; progress: TaskProgress | null; error: string | null };
// Planning belongs to its draft key. Completed stages own their captured objective
// independently of composer edits; existing sessions hand them to the durable queue.
const taskPlans = new Map<string, TaskPlanDraft>();
/**
 * Whether this chat is known to have no turn running (#1428). A plan in a running chat waits for
 * its Session finish; in an idle one that finish never comes, so the plan is shown and Enter
 * starts it, as in a new chat. A chat whose state is not known here keeps waiting for its turn.
 */
function chatKnownIdle(sessionId: string): boolean {
  return controlledSessionId === sessionId && controlledSelection === selectionGeneration && controlledTurnId === null;
}
function currentPreparedPlan(): (TaskPlanDraft & { stages: string[] }) | null {
  const plan = taskPlans.get(draftKey());
  return plan?.stages ? plan as TaskPlanDraft & { stages: string[] } : null;
}
/**
 * The person's own Cancel plan, or deleting a ready plan's last stage. A ready plan already took
 * its request out of the composer, so the request goes back there; anything typed since stays.
 */
function dismissTaskPlan(): void {
  const plan = taskPlans.get(draftKey());
  cancelTaskPlan();
  if (!plan?.stages || plan.sending || !plan.text.trim() || authoredComposerText().trim()) return;
  const input = $<HTMLTextAreaElement>('chatInput');
  input.value = plan.text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}
function cancelTaskPlan(key = draftKey()): void {
  const plan = taskPlans.get(key);
  taskPlans.delete(key);
  if (plan?.requestId) void api.cancelTaskRequest?.(plan.requestId);
  if (draftKey() === key) paintTaskPlan();
}
function paintTaskPlan(): void {
  const plan = taskPlans.get(draftKey());
  const preview = $('taskPlanPreview'); preview.replaceChildren();
  preview.hidden = !plan || (!plan.requestId && !plan.stages && !plan.error);
  setComposerPlaceholder(() => plan && !plan.text ? t("Describe the task to turn into a plan…") : t("Ask anything…"));
  if (plan?.stages) paintPreparedPlan();
  else if (plan?.error) {
    const failure = plan.error;
    if (failure === 'request_too_long') {
      preview.append(el('div', 'muted', () => t("This request is longer than {0} characters, the most a plan can be made from. Shorten it, or turn off Plan to send it as a message.",
        [MAX_TASK_REQUEST_CHARS.toLocaleString(currentLanguage())])));
    } else {
      const error = el('div', 'muted', () => failure === 'invalid_goal_decision_json' ? t("The planner response could not be read.") : localizedGoalError(failure));
      error.title = plan.error;
      preview.append(error, el('div', 'muted', () => t("Send again to retry, or cancel the plan.")));
    }
  } else if (plan?.requestId) {
    const progress = plan.progress;
    const label = () => !progress ? t("Creating plan…") : progress.phase === 'retrying' ? t("Provider busy · retry {0}{1}", [progress.attempt ?? '', progress.retryAt ? t(' at {0}', [new Date(progress.retryAt).toLocaleTimeString(currentLanguage())]) : '']) : progress.phase === 'cancelled' ? t("Plan cancelled") : progress.phase === 'preparing' ? t("Preparing plan…") : progress.phase === 'ready' ? t("Plan ready") : progress.phase === 'failed' ? t("Plan failed") : t("Writing plan…");
    preview.append(el('span', 'muted', label));
    if (progress?.text || progress?.error) preview.append(el('pre', 'task-progress-text', progress.error ? () => localizedGoalError(progress.error!) : progress.text));
  }
  paintTaskActions(); paintDeliveryControls();
}
async function createTaskPlan(backend: 'api' | 'chatgpt'): Promise<void> {
  const input = $<HTMLTextAreaElement>('chatInput'), text = authoredComposerText().trim();
  const key = draftKey();
  cancelTaskPlan(key);
  const sessionId = selectedId, projectId = selectedId ? sessions.find(row => row.id === selectedId)?.projectId ?? null : selectedProjectId;
  const requestId = text ? crypto.randomUUID() : null;
  // A request longer than the planner takes is said so here, in words, before anything is sent;
  // sending it anyway came back as the validator's English text with a pointless "send again".
  const tooLong = taskRequestProblem(text) === 'too_long';
  const plan: TaskPlanDraft = { text, requestId: tooLong ? null : requestId, stages: null, sending: false, progress: null, error: tooLong ? 'request_too_long' : null };
  taskPlans.set(key, plan); paintTaskPlan();
  if (!requestId || tooLong) { input.focus(); return; }
  const current = () => taskPlans.get(key) === plan;
  const unsubscribe = api.onTaskProgress?.(progress => {
    if (progress.requestId !== requestId || !current()) return;
    plan.progress = progress;
    if (draftKey() === key) paintTaskPlan();
  });
  try {
    const result = await api.draftTaskPlan(text, backend, requestId);
    if (!current()) return;
    const draft = draftKey() === key ? authoredComposerText() : inputDrafts.get(key) ?? '';
    if (draft.trim() !== text) { cancelTaskPlan(key); return; }
    if (result.ok) {
      plan.stages = result.data;
      plan.requestId = null;
      // The accepted result now owns the captured request. Retire only its
      // unchanged source draft, before queue admission can yield to new typing.
      inputDrafts.delete(key);
      if (draftKey() === key) { replaceComposerDraft(); input.value = ''; skillPicker?.restore(); }
      if (sessionId && !chatKnownIdle(sessionId)) await queuePreparedPlan(key, plan as TaskPlanDraft & { stages: string[] }, sessionId, projectId);
    }
    else plan.error = result.error;
  } catch (error) {
    if (current()) plan.error = error instanceof Error ? error.message : String(error);
  } finally {
    unsubscribe?.(); plan.requestId = null;
    if (current() && draftKey() === key) paintTaskPlan();
  }
}
function paintPreparedPlan(): void {
  const plan = currentPreparedPlan();
  if (!plan) return;
  const preview = $('taskPlanPreview'); preview.hidden = plan.sending;
  // Sending hands presentation to the outbox/queued-stage rows. Keeping the editable
  // draft visible until the async receipt arrives paints the same plan twice. Retain
  // its data so a rejected send can restore the editable preview in the existing finally.
  if (plan.sending) { preview.replaceChildren(); return; }
  preview.replaceChildren(...plan.stages.map((stage, index) => {
    const row = el('div', 'plan-stage');
    const heading = el('div', 'plan-stage-heading');
    const label = el('span', 'stage-number', String(index + 1)); ui(label, 'aria-label', () => t("Stage {0}", [index + 1]));
    const text = el('span', 'queue-label', stage); text.title = stage; text.dir = 'auto';
    const field = document.createElement('textarea'); field.dir = 'auto'; field.value = stage; field.maxLength = 16000; field.hidden = true;
    ui(field, 'aria-label', () => t("Edit stage {0}", [index + 1]));
    const error = el('span', 'stage-error', () => t("Enter text or delete this stage.")); error.id = `planStageError-${index}`; error.hidden = !!stage.trim();
    const validate = () => { error.hidden = !!field.value.trim(); field.setAttribute('aria-invalid', String(!error.hidden)); paintDeliveryControls(); };
    field.setAttribute('aria-describedby', error.id); field.setAttribute('aria-invalid', String(!error.hidden));
    field.oninput = () => { plan.stages[index] = field.value; text.textContent = field.value; text.title = field.value; validate(); };
    const edit = dockAction(() => t("Edit stage {0}", [index + 1]), 'i-pencil', () => {
      field.hidden = !field.hidden; edit.setAttribute('aria-expanded', String(!field.hidden)); if (!field.hidden) field.focus();
    });
    edit.setAttribute('aria-expanded', 'false');
    const remove = dockAction(() => t("Delete stage {0}", [index + 1]), 'i-trash', () => {
      if (plan.sending) return;
      plan.stages.splice(index, 1);
      if (plan.stages.length) { paintPreparedPlan(); paintDeliveryControls(); } else dismissTaskPlan();
    });
    edit.disabled = remove.disabled = field.disabled = plan.sending;
    ui(heading, 'title', () => selectedId && !chatKnownIdle(selectedId) ? t("Queued at Session finish; edit or delete this checkpoint independently.") : index === 0 ? t("Send includes your complete request and the full plan. Later stages are queued as verification checkpoints.") : t("Included in the first message, then queued as a checkpoint at Session finish or after a completed answer when enabled."));
    heading.append(label, text, edit, remove); row.append(heading, field, error); return row;
  }));
}
async function sendPreparedPlan(): Promise<void> {
  const key = draftKey(), plan = currentPreparedPlan();
  if (!plan || plan.sending) return;
  if (selectedId) {
    // Decided when it is sent: the chat may have started or finished a turn since the plan was written.
    const target = selectedId, selection = selectionGeneration;
    await refreshSessionControls();
    if (selectedId !== target || selectionGeneration !== selection || taskPlans.get(key) !== plan || plan.sending) return;
    if (!chatKnownIdle(target)) {
      await queuePreparedPlan(key, plan, target, sessions.find(row => row.id === target)?.projectId ?? null);
      return;
    }
  }
  const tasks = plan.stages.map(stage => stage.trim());
  if (!tasks.length || tasks.some(task => !task) || JSON.stringify(tasks).length > 12000) { toast(t("Keep every stage nonempty and the plan below 12,000 characters.")); return; }
  plan.sending = true; paintPreparedPlan();
  try {
    const sent = await sendComposer(undefined, tasks, plan.text);
    if (taskPlans.get(key) === plan && sent) { await refreshInputQueue(); if (taskPlans.get(key) === plan) cancelTaskPlan(key); }
  } finally {
    if (taskPlans.get(key) === plan) { plan.sending = false; if (draftKey() === key) paintTaskPlan(); }
  }
}
async function queuePreparedPlan(key: string, plan: TaskPlanDraft & { stages: string[] }, sessionId: string, projectId: string | null): Promise<void> {
  if (plan.sending) return;
  const stages = plan.stages.map(stage => stage.trim());
  if (!stages.length || stages.some(stage => !stage) || JSON.stringify(stages).length > 12000) {
    toast(t("Keep every stage nonempty and the plan below 12,000 characters.")); return;
  }
  plan.sending = true;
  if (draftKey() === key) paintTaskPlan();
  try {
    const result = await run(api.sendInput({ id: crypto.randomUUID(), sessionId, projectId,
      text: stages[0]!, objective: plan.text, authoredSource: 'objective', stages: stages.slice(1), mode: 'finish', dueAt: Date.now(), model: null, reasoningEffort: null }));
    if (result) {
      // The result already retired its source prompt. Admission leaves any newer
      // composer draft and attachments alone; the durable queue owns the stages.
      if (taskPlans.get(key) === plan) cancelTaskPlan(key);
      await refreshInputQueue();
    }
  } finally {
    plan.sending = false;
    if (taskPlans.get(key) === plan && draftKey() === key) paintTaskPlan();
  }
}
/** The option names stay short; the title says what the chosen timing does. */
function paintLoopDeliveryTitle(): void {
  const select = $<HTMLSelectElement>('loopDelivery');
  ui(select, 'title', () => select.value === 'after-turn'
    ? t("At Session Finish, or as a new message after verified turn completion")
    : t("Only inside the Session Finish tool result; never start a new turn"));
}
function paintTaskActions(): void {
  const objective = $<HTMLTextAreaElement>('sessionObjective');
  const save = $<HTMLButtonElement>('saveSessionObjective');
  const off = $<HTMLSelectElement>('chatAutomation').value === 'off' && !objectiveEditMode;
  objective.hidden = off;
  document.querySelector<HTMLLabelElement>('label[for="sessionObjective"]')!.hidden = off;
  save.hidden = off;
  const saved = objective.dataset.saved === objective.value && !!objective.value.trim();
  save.disabled = objective.disabled || !objective.value.trim() || save.dataset.busy === 'true' || saved;
  ui(save.querySelector('span')!, 'textContent', () => save.dataset.busy === 'true' ? t("Saving…") : saved ? t("Saved") : t("Save task"));
  for (const id of ['createPlan']) {
    const button = $<HTMLButtonElement>(id);
    const plan = taskPlans.get(draftKey()), planMode = !!plan;
    if (plan?.requestId) { button.dataset.busy = 'true'; button.setAttribute('aria-busy', 'true'); }
    else { delete button.dataset.busy; button.removeAttribute('aria-busy'); }
    button.disabled = plan?.sending === true;
    button.setAttribute('aria-pressed', String(planMode));
    ui(button.querySelector('span')!, 'textContent', () => t("Plan"));
    ui(button, 'aria-label', () => planMode ? t("Cancel plan") : t("Create plan"));
    ui(button, 'title', () => planMode ? t("Return to a normal message; keep your draft") : t("Split your message into editable stages"));
  }
}
function paintLoopDelivery(): void {
  const model = confirmedComposerModel();
  $('loopDeliveryRow').hidden = deps.state()?.config.ui.finishTool !== true || !model ||
    !supportsFinishAutomation($<HTMLSelectElement>('chatAutomation').value as InputAutomation, model.model, model.reasoningEffort);
}
function openingLoopDelivery(): boolean | undefined {
  return selectedId === null ? $<HTMLSelectElement>('loopDelivery').value === 'after-turn' : undefined;
}
function paintAutomationSwitch(): void {
  paintLoopDelivery();
  paintGoalProgress();
  paintActiveGoal();
  const select = $<HTMLSelectElement>('chatAutomation');
  const mode = select.value;
  $('composerModeIcon').className = `ico ph ph-${mode === 'loop' ? 'arrows-clockwise' : mode === 'goal' ? 'target' : 'chat-circle'}`;
  $('composerSettings').dataset.mode = mode;
  ui($('composerModeLabel'), 'textContent', () => mode === 'off' ? t('Normal') : mode === 'goal' ? t('Goal') : t('Loop'));
  for (const button of $('automationSwitch').querySelectorAll<HTMLButtonElement>('[data-mode]')) {
    button.setAttribute('aria-checked', String(button.dataset.mode === select.value));
    button.disabled = select.disabled;
  }
  for (const button of $('automationSwitch').querySelectorAll<HTMLButtonElement>('[data-edit-mode]')) button.disabled = select.disabled;
  if (objectiveEditMode === select.value) objectiveEditMode = null;
  const editMode = objectiveEditMode ?? (select.value === 'loop' ? 'loop' : 'goal');
  $<HTMLSelectElement>('sessionObjectiveMode').value = editMode;
  const loop = editMode === 'loop';
  ui(document.querySelector('label[for="sessionObjective"]')!, 'textContent', () => loop ? t("Loop instructions") : t("Goal"));
  ui($<HTMLTextAreaElement>('sessionObjective'), 'placeholder', () => loop ? t("What should each continuation focus on?") : t("Optional. Leave empty to work toward what you asked in this chat."));
  paintTaskActions();
}
/** The selected chat's steps for the person (#1695), from its controls; cards and the dock line read them. */
let userRequestsFor: { sessionId: string; requests: UserRequestView[]; readAt: number } | null = null;
let userRequestsRefresh: number | undefined;
const userRequestActions: UserRequestActions = {
  async answer(request, answer) {
    const id = selectedId;
    if (!id) return;
    // A sub-agent's step is answered in its own chat; this chat's list then reads it again.
    const owner = request.from?.sessionId ?? id;
    const answered = await run(api.answerUserRequest(owner, request.id, answer));
    if (answered && id === selectedId) await refreshSessionControls();
  },
  readOnly: () => deps.state()?.config.readOnly === true,
  focusFallback: () => $<HTMLTextAreaElement>('chatInput').focus()
};

function paintUserRequestSlot(slot: HTMLElement): void {
  slot.dataset.seenAt ??= String(Date.now());
  const known = userRequestsFor && userRequestsFor.sessionId === selectedId ? userRequestsFor : null;
  const request = known?.requests.find(row => row.id === slot.dataset.requestId && !row.from);
  // A step's row can arrive before the steps were read again: read them once more before saying
  // it is gone. Older answered steps do make room for new ones (60 kept per chat).
  const gone = !request && !!known && known.readAt > Number(slot.dataset.seenAt);
  if (!request && known && !gone && userRequestsRefresh === undefined) {
    userRequestsRefresh = window.setTimeout(() => { userRequestsRefresh = undefined; void refreshSessionControls(); }, 300);
  }
  const signature = request ? JSON.stringify([request, userRequestActions.readOnly()]) : gone ? 'gone' : 'waiting';
  if (slot.dataset.signature === signature) return;
  slot.dataset.signature = signature;
  // An answered card replaces the focused one: keep the keyboard user's place (CodeRabbit on #2049).
  keepStepFocus(slot, () => {
    if (request) slot.replaceChildren(userRequestCard(request, userRequestActions));
    else slot.replaceChildren(...(gone ? [el('p', 'user-request-note', () => t('This step is no longer kept.'))] : []));
  }, userRequestActions.focusFallback);
}

/** Null requests: not read yet for this chat (cards wait instead of saying a step is gone). */
function applyUserRequests(sessionId: string | null, requests: UserRequestView[] | null, readAt = Date.now()): void {
  userRequestsFor = sessionId && requests ? { sessionId, requests, readAt } : null;
  renderUserRequestsDock($('userRequests'), sessionId, requests ?? [], userRequestActions);
  for (const slot of document.querySelectorAll<HTMLElement>('#timelineContent .user-request-slot')) paintUserRequestSlot(slot);
}

/**
 * When the selected chat's controls were last asked for (#1787). A running turn's clock is the app's
 * word that work goes on, and that word can lapse with nothing new written to the chat: a page that
 * stopped reporting, an activity window that ran out. Read once, the caption counted on for six
 * hours. While it counts, it asks again now and then; any other refresh resets the interval.
 */
let controlsAskedAt = 0;
const RUNNING_CONTROLS_RECHECK_MS = 20_000;
/** @internal Exported so the renderer's promise/retry contract can be tested directly. */
export function refreshSessionControls(): Promise<void> {
  const selection = selectionGeneration;
  // Retire selection-owned UI before joining any same-selection queue. A different selection
  // gets an independent root below, but keeping this outside the task also means a saved-summary
  // offer/status can never remain actionable while a queued read is waiting to start.
  if (controlledSessionId !== selectedId || controlledSelection !== selection) {
    ui($('sessionControlStatus'), 'textContent', () => '');
    for (const action of ['compactSession', 'cancelCompaction', 'resumeLastSummary']) $(action).hidden = true;
    clearSummaryOffer();
  }
  let root = controlsRefreshTask;
  // Do not serialize a new selection behind a request that may never settle. The old root
  // remains reachable by its existing callers; its generation fence prevents publication.
  if (root && root.selection !== selection) root = null;
  if (root) {
    let tail = root;
    while (tail.successor) tail = tail.successor;
    if (tail.settled) { controlsRefreshTask = null; root = null; }
  }
  if (!root) {
    root = createControlsRefreshTask(undefined, selection);
    controlsRefreshTask = root;
  } else {
    let tail = root;
    while (tail.successor) tail = tail.successor;
    // Calls made before the queued pass starts share it; calls during that pass create its
    // one trailing successor. This preserves one in-flight read and one pending read at a time.
    if (tail.started) tail.successor = createControlsRefreshTask(tail.promise, selection);
  }
  // Keep the root reachable until every successor has settled. Observe the exact promise returned
  // to callers so a fire-and-forget caller does not leave a second, unhandled rejection path.
  const pending = awaitControlsRefreshTask(root);
  const clearRoot = () => { if (controlsRefreshTask === root) controlsRefreshTask = null; };
  void pending.then(clearRoot, clearRoot);
  return pending;
}

function createControlsRefreshTask(after?: Promise<void>, selection = selectionGeneration): ControlsRefreshTask {
  const task: ControlsRefreshTask = { selection, promise: Promise.resolve(), successor: null, started: false, settled: false };
  const run = () => {
    task.started = true;
    // A queued pass whose owner was left before it started is obsolete. Do not spend another IPC
    // read on it; existing waiters still settle through the explicit successor chain.
    return task.selection === selectionGeneration ? refreshSessionControlsNow() : undefined;
  };
  // Start the first read before returning, preserving the old async function's synchronous
  // prefix: callers can replace an IPC stub or change selection immediately after this call.
  const work = after ? after.then(run, run) : Promise.resolve(run());
  task.promise = work.then(
    () => { task.settled = true; },
    error => { task.settled = true; throw error; }
  );
  return task;
}

/** A queued successor supersedes its predecessor's failure, recursively through the whole chain. */
async function awaitControlsRefreshTask(task: ControlsRefreshTask): Promise<void> {
  try {
    await task.promise;
  } catch (error) {
    if (!task.successor) throw error;
    await awaitControlsRefreshTask(task.successor);
    return;
  }
  if (task.successor) await awaitControlsRefreshTask(task.successor);
}

async function refreshSessionControlsNow(): Promise<void> {
  controlsRefreshNeeded = false;
  const id = selectedId, selection = selectionGeneration, generation = ++controlsGeneration;
  const askedAt = controlsAskedAt = Date.now();
  const planHost = $('agentPlan');
  if (planHost.dataset.sessionId !== (id ?? '')) renderAgentPlan(planHost, id, null);
  if ((userRequestsFor?.sessionId ?? null) !== id) applyUserRequests(id, null);
  const menu = $('sessionControls');
  paintAutomationSwitch();
  if (!id) { controlledSessionId = null; controlledTurnId = null; controlledHeldTurnId = null; controlledPageless = false; paintDeliveryControls(); menu.hidden = false;
    $<HTMLTextAreaElement>('sessionObjective').disabled = false;
    paintTaskActions();
    for (const action of ['compactSession', 'cancelCompaction', 'resumeLastSummary']) $(action).hidden = true;
    return; }
  const opening = pendingComposerInputs.find(row => row.opening && row.sessionId === id && ['queued', 'browser'].includes(row.state));
  if (!sessions.find(row => row.id === id)?.conversationId) {
    controlledSessionId = id; controlledSelection = selectionGeneration; controlledTurnId = null; controlledHeldTurnId = null;
    controlledCanInject = false; controlledCanSendDirectly = false; controlledQueueAtFinish = false;
    controlledStopPending = false; controlledFinishWaiting = false; controlledPageless = false;
    menu.hidden = false;
    goalDraftView = null; goalWaitView = null; finishGoalDraftView = null; controlledRecovery = [];
    $<HTMLSelectElement>('chatAutomation').value = opening?.automation ?? 'off';
    $<HTMLSelectElement>('loopDelivery').value = opening?.loopAfterTurn ? 'after-turn' : 'finish';
    paintLoopDeliveryTitle();
    const objective = $<HTMLTextAreaElement>('sessionObjective');
    objective.value = opening?.objective ?? ''; objective.disabled = true;
    objective.dataset.sessionId = id;
    for (const action of ['compactSession', 'cancelCompaction', 'resumeLastSummary']) $(action).hidden = true;
    paintAutomationSwitch(); paintDeliveryControls(); repaintHeld();
    return;
  }
  const controls = await run(api.getSessionControls(id));
  if (generation !== controlsGeneration || selection !== selectionGeneration || id !== selectedId) return;
  if (!controls) controlsRefreshNeeded = true;
  renderAgentPlan(planHost, id, controls?.plan ?? null);
  // A failed read is not an empty list: keep the last view instead of calling steps gone (CodeRabbit on #2049).
  if (controls) applyUserRequests(id, controls.userRequests ?? [], askedAt);
  controlledSessionId = id;
  controlledSelection = selectionGeneration;
  controlledTurnId = controls?.activeTurnId ?? null;
  controlledHeldTurnId = controls?.heldTurnId ?? null;
  controlledConversationId = controls?.conversationId ?? null;
  goalDraftView = controls?.goalDraft ?? null;
  goalWaitView = controls?.goalWait ?? null;
  finishGoalDraftView = controls?.finishGoalDraft ?? null;
  controlledStopPending = controls?.stopPending === true;
  controlledFinishWaiting = controls?.finishWaiting === true;
  controlledPageless = controls?.pageless === true;
  controlledQueueAtFinish = controls?.queueAtFinish === true;
  controlledCanInject = controls?.canInject ?? controlledTurnId !== null;
  controlledCanSendDirectly = controls?.canSendDirectly === true;
  controlledRecovery = controls?.recovery ?? [];
  paintDeliveryControls();
  paintStateLine();
  repaintHeld();
  menu.hidden = !controls;
  $('compactSession').hidden = !controls;
  if (!controls) { $('cancelCompaction').hidden = true; clearSummaryOffer(); return; }
  const objective = $<HTMLTextAreaElement>('sessionObjective');
  if (objective.dataset.sessionId !== id || !objective.dataset.edited) {
    objective.value = controls.objective;
    if (controls.objectiveSavePending) delete objective.dataset.saved;
    else objective.dataset.saved = controls.objective;
    objective.dataset.sessionId = id;
    delete objective.dataset.edited;
    $<HTMLSelectElement>('sessionObjectiveMode').value = controls.automation === 'loop' ? 'loop' : 'goal';
  }
  objective.disabled = !!controls.blocked;
  paintTaskActions();
  const draftMode = $<HTMLSelectElement>('chatAutomation');
  if (!draftMode.dataset.edited) draftMode.value = controls.automation;
  if (!$<HTMLSelectElement>('loopDelivery').disabled)
    $<HTMLSelectElement>('loopDelivery').value = controls.loopAfterTurn ? 'after-turn' : 'finish';
  paintLoopDeliveryTitle();
  paintAutomationSwitch();
  $<HTMLButtonElement>('compactSession').disabled = !!controls.blocked || !!controls.job?.busy;
  $('cancelCompaction').hidden = !controls.job?.busy;
  // A Compact & Resume that ChatGPT never wrote a summary for (it may no longer serve the chat at all)
  // can go on from the last saved one; the context meter carries a dot until then (2026-11-01).
  const lastSummary = controls.blocked ? null : controls.lastSummary ?? null;
  // The offer appears on its own once the 15 minutes pass, also in a quiet chat nothing else repaints
  // (CodeRabbit on #2019), and is said to screen readers, since the dot and the popover are not.
  if (lastSummaryTimer) { clearTimeout(lastSummaryTimer); lastSummaryTimer = null; }
  const waitingJob = controls.job;
  if (!lastSummary && !controls.blocked && waitingJob?.stage === 'handoff-pending' && !waitingJob.handoffId) {
    const due = waitingJob.startedAt + STUCK_SUMMARY_MS - Date.now();
    // A deadline that passed while this read was on its way is asked about once more, not again and again.
    const late = `${id}:${waitingJob.startedAt}`;
    const wait = due > 0 ? due + 1_000 : lastSummaryLateRefresh !== late ? 1_000 : null;
    if (due <= 0) lastSummaryLateRefresh = late;
    if (wait !== null) lastSummaryTimer = setTimeout(() => { lastSummaryTimer = null; if (selectedId === id) void refreshSessionControls(); }, wait);
  }
  ui($('contextMeterNotice'), 'textContent', () => lastSummary
    ? t("ChatGPT has not written the summary for 15 minutes. The last saved summary can continue the work in a new chat.") : '');
  $('resumeLastSummary').hidden = !lastSummary;
  $('resumeLastSummary').dataset.handoffId = lastSummary?.handoffId ?? '';
  $<HTMLButtonElement>('resumeLastSummary').disabled = summaryActions.has(id);
  $('contextMeter').toggleAttribute('data-attention', !!lastSummary);
  // The saved-summary offer is announced once, by the notice: the popover's status line shows the same words
  // without announcing them again (CodeRabbit on #2019).
  $('sessionControlStatus').setAttribute('aria-live', lastSummary ? 'off' : 'polite');
  ui($('sessionControlStatus'), 'textContent', () => controls.blocked === 'worker' ? t("This sub-agent is managed by its prime.") : controls.blocked === 'blocked' ? t("This chat is blocked.")
    : lastSummary ? t("ChatGPT has not written the summary for 15 minutes. The last saved summary can continue the work in a new chat.")
    : controls.job?.busy ? t("Compaction is running in ChatGPT.") : '');
}

async function loadDetail(navigate = false, olderBefore?: number, newerFrom?: number): Promise<boolean> {
  const prepend = olderBefore !== undefined;
  const wanted = selectedId;
  const selection = selectionGeneration;
  const capturedPushSeq = activeDetailPushSeq;
  if (!prepend && newerFrom === undefined) clearActiveDetailTimers();
  const observed = wanted === null ? undefined : sessions.find(row => row.id === wanted);
  const observedCompletion = observed ? { ...observed } : undefined;
  if (wanted !== null && (historyBefore !== null || historyLoading) && detailFor === wanted && !navigate) {
    if (historyLoading) historyRefreshPending = true;
    void refreshSessionControls(); paintDetail(); return false;
  }
  const generation = ++detailLoadGeneration;
  void refreshSessionControls();
  if (wanted === null) {
    handoffLoadGeneration++;
    historyBefore = null;
    events = [];
    retractedResidentKeys.clear();
    traces = {};
    tracesFor = null;
    totalEvents = 0;
    detailFor = null;
    detailCursor = null;
    $('timelineContent').style.removeProperty('--timeline-scroll-reserve');
    paintDetail();
    return false;
  }
  const trackLive = !prepend && newerFrom === undefined && historyBefore === null;
  const runDetail = async (): Promise<boolean> => {
    const opening = detailFor !== wanted;
    if (opening) { historyBefore = null; historyStart = null; roundsEnter = false; retractedResidentKeys.clear(); }
    // Live deltas must not evict a historical page while the user is reading it.
    const incremental = !prepend && newerFrom === undefined && historyBefore === null && detailFor === wanted && detailCursor !== null;
    const detail = await run(
      api.getSession(wanted, newerFrom !== undefined ? { after: newerFrom, limit: TIMELINE_BATCH_SIZE } : incremental ? { from: detailCursor!, limit: TIMELINE_BATCH_SIZE } : { ...(olderBefore !== undefined ? { before: olderBefore } : historyBefore !== null ? { before: historyBefore } : {}), limit: TIMELINE_BATCH_SIZE })
    );
    if (generation !== detailLoadGeneration || selection !== selectionGeneration || selectedId !== wanted) return false;
    if (!detail) {
      // A failed destination read must not leave another chat displayed indefinitely.
      // run() already presents the read error; keep the destination empty and retryable.
      if (opening) {
        $('timeline').replaceChildren();
        $('timeline').removeAttribute('inert');
        $('timeline').removeAttribute('aria-busy');
      }
      return false;
    }
    // An empty older page is not navigation. Keep the live cursor and viewport intact.
    if (prepend && !detail.events.length) return true;
    // User/assistant prose is canonical in messages.json, while structured page activity stays
    // append-only by design: ChatGPT can grow one commentary caption or rewrite one activity
    // label several times. `foldProgress` turns those snapshots back into the one logical row
    // their stable progressId/messageId names, then chronology places that row at its first
    // appearance. This helper existed already but was never wired into the desktop reader,
    // which is why "Inspecting…" and "Inspected…" still appeared as siblings.
    let deltaChanged = false;
    if (incremental) { deltaChanged = mergeDetailDelta(detail.events); announceFinishedTurns(detail.events); }
    else {
      const visible = detail.events.filter(event => !(event.kind === 'assistant_message' && event.retracted === true));
      const folded = chronological(foldProgress(visible));
      if (newerFrom !== undefined) {
        events = retainTimelinePage(chronological(foldProgress([...events, ...folded])), 'newer');
        // Reaching the live tail restores ordinary delta reads. Paging itself preserves
        // the reader's row even when they were at the bottom of the previous window.
        if (detail.events.length < TIMELINE_BATCH_SIZE) historyBefore = null;
      } else if (prepend) {
        const boundary = olderBefore!;
        historyBefore = boundary;
        const retained = events.filter(event => residenceOf(event) >= boundary);
        events = retainTimelinePage(chronological(foldProgress([...folded, ...retained])), 'older');
      } else events = chronological([...folded].sort((a, b) => residenceOf(a) - residenceOf(b)).slice(-MAX_TIMELINE_ROWS));
      detailFor = wanted;
    }
    detailCursor = Math.max(opening ? 0 : detailCursor ?? 0,
      typeof detail.nextFrom === 'number'
        ? detail.nextFrom
        : detail.events.reduce((cursor, event) => Math.max(cursor, event.seq + 1), incremental ? detailCursor! : 0));
    totalEvents = detail.total;
    // Stamp from the read-time summary when present so a faster incremental delta already
    // carries the matching updatedAt/events count without waiting on `listSessions()`.
    const stampSummary = detail.summary ?? observedCompletion;
    if (!prepend && newerFrom === undefined)
      detailStamp = stampSummary ? { updatedAt: stampSummary.updatedAt, events: stampSummary.events } : null;
    // The outlines arrive with the rows they structure. A failed read keeps the last ones of this
    // chat: rounds fall back to recorded order, nothing is lost.
    const outlined = await api.turnTraces(wanted, traceTurnIds(events)).catch(() => null);
    if (generation !== detailLoadGeneration || selection !== selectionGeneration || selectedId !== wanted) return false;
    if (outlined?.ok) traces = outlined.data ?? {};
    else if (tracesFor !== wanted) traces = {};
    tracesFor = wanted;
    if (opening) $('timelineContent').style.removeProperty('--timeline-scroll-reserve');
    // History paged in is not new work: only rounds that arrive live enter with a fade.
    if (prepend || newerFrom !== undefined) roundsEnter = false;
    // Only live growth follows to the bottom; an empty or off-window incremental check must not pull a scrolled pane down.
    paintDetail(!prepend && newerFrom === undefined && historyBefore === null && (!incremental || deltaChanged));
    if (incremental && deltaChanged && detail.events.some(event => event.kind === 'user_message')) void refreshInputQueue();
    if (!prepend && newerFrom === undefined && !(incremental && detail.events.length === TIMELINE_BATCH_SIZE)) {
      detailSatisfiedPushSeq = Math.max(detailSatisfiedPushSeq, capturedPushSeq);
    }
    // A sidebar completion becomes read only after this exact selection/load has successfully
    // painted its conversation at the live tail. Keep the snapshot from read time:
    // a newer completion observed while this load was in flight must remain unseen.
    if (visible && historyBefore === null && generation === detailLoadGeneration && selection === selectionGeneration && selectedId === wanted &&
        !(incremental && detail.events.length === TIMELINE_BATCH_SIZE)) {
      const wasUnseen = stampSummary ? sidebarCompletion?.isUnseen(stampSummary) === true : false;
      sidebarCompletion?.markSeen(stampSummary);
      if (!incremental || wasUnseen) paintSessions();
    }
    // A selection opens at the latest message; the previous chat's viewport is not
    // a reading position in this one. Apply only after the current load has rendered.
    if (opening) $('chatBody').scrollTop = $('chatBody').scrollHeight;
    if (opening) requestHistory(-1, true);
    void loadHandoff();
    // A burst can contain more than one renderer-sized page between coalesced notifications.
    // Drain it page by page rather than silently jumping the cursor or lifting the payload cap.
    if (incremental && detail.events.length === TIMELINE_BATCH_SIZE && visible && selectedId === wanted &&
        selection === selectionGeneration && generation === detailLoadGeneration) {
      if (activeDetailDrainTimer !== undefined) window.clearTimeout(activeDetailDrainTimer);
      activeDetailDrainTimer = window.setTimeout(() => {
        activeDetailDrainTimer = undefined;
        if (visible && selectedId === wanted && selection === selectionGeneration &&
            historyBefore === null && !historyLoading && detailFor === wanted) {
          void loadDetail();
        }
      }, 0);
    }
    return true;
  };
  if (!trackLive) return runDetail();
  let tracked: Promise<boolean>;
  tracked = runDetail().finally(() => {
    if (activeDetailInFlight?.promise === tracked) activeDetailInFlight = null;
    if (activeDetailDirty && visible && selectedId === wanted) {
      activeDetailDirty = false;
      scheduleActiveDetailRefresh(wanted);
    }
  });
  activeDetailInFlight = { sessionId: wanted, promise: tracked };
  return tracked;
}

/** The newest turns these events name, at most the 64 one outline read takes. */
function traceTurnIds(list: readonly SessionEvent[]): string[] {
  const ids: string[] = [];
  for (const event of list) {
    if (!event.turnId || !['turn_start', 'tool_call', 'assistant_message', 'page_tool'].includes(event.kind)) continue;
    const at = ids.indexOf(event.turnId);
    if (at >= 0) ids.splice(at, 1);
    ids.push(event.turnId);
  }
  return ids.slice(-64);
}

/** The turn still open at the end of these events: its last start with no end after it. */
function openTurnId(list: readonly SessionEvent[]): string | null {
  for (let at = list.length - 1; at >= 0; at--) {
    const event = list[at]!;
    if (event.kind === 'turn_end') return null;
    if (event.kind === 'turn_start') return event.turnId ?? null;
  }
  return null;
}

async function loadHandoff(): Promise<void> {
  const sessionId = selectedId;
  const generation = ++handoffLoadGeneration;
  const summary = sessions.find((s) => s.id === sessionId) ?? null;
  const wanted = summary?.lastHandoffId ?? null;
  if (wanted === null) {
    if (generation !== handoffLoadGeneration || selectedId !== sessionId) return;
    handoff = null;
    handoffFor = null;
    paintHandoff();
    return;
  }
  if (handoffFor === wanted) return;
  const loaded = await run(api.getHandoff(summary!.id, wanted));
  if (generation !== handoffLoadGeneration || selectedId !== sessionId) return;
  handoff = loaded ?? null;
  handoffFor = wanted;
  paintHandoff();
}

// ------------------------------------------------------------------ timeline

function textBlock(className: string, value: string, truncated: boolean, chars: number): HTMLElement {
  const node = el('p', className, value);
  // Recorded text is whatever language the user and ChatGPT were speaking. The stylesheet is
  // written left-to-right throughout, so an Arabic or Hebrew message rendered without this
  // reads with its punctuation and numbers on the wrong side. `auto` resolves from the first
  // strong character, so Latin text is unaffected.
  node.setAttribute('dir', 'auto');
  if (truncated) {
    node.append(el('span', 'cut', () => t(" … cut, {0} characters in the original", [compactNumber(chars)])));
  }
  return node;
}

const RENDERED_TAGS = new Set([
  'A', 'BLOCKQUOTE', 'BR', 'CODE', 'DEL', 'DIV', 'EM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HR', 'KBD', 'LI', 'MARK', 'OL', 'P', 'PRE', 'S', 'SPAN', 'STRONG', 'SUB', 'SUP', 'TABLE',
  'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL'
]);
const DROP_RENDERED_TAGS = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH', 'FORM', 'INPUT', 'BUTTON',
  'TEXTAREA', 'SELECT', 'OPTION', 'META', 'LINK'
]);

function safeRenderedHref(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.startsWith('#')) return trimmed;
  return safeExternalLink(trimmed) ? trimmed : null;
}

const PROVIDER_CITATION = /^\uE200(?:cite|filecite)\uE202[^\uE200\uE201]*\uE201/;
const PROVIDER_URL = /^\uE200url\uE202([^\uE200-\uE202]*)\uE202([^\uE200-\uE202]*)\uE201/;
/** A named entity ChatGPT links itself: `entity` with a JSON list whose second item is its name. */
const PROVIDER_ENTITY = /^entity\[\s*"(?:[^"\\]|\\.)*"\s*,\s*"((?:[^"\\]|\\.)*)"[^]*\]/;
/** Any other inline widget ChatGPT draws itself (`image_group`, seen 2026-10-08): nothing this app can show. */
const PROVIDER_WIDGET = /^\uE200[a-z][a-z0-9_]{0,40}\uE202[^\uE200\uE201]*\uE201/;
const PROSE_BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TABLE', 'TR', 'TD', 'TH']);

/** Normalized rendered prose immediately before each owned marker, in one DOM walk. */
function prosePrefixes(root: ParentNode, marker: (element: Element) => string | null): Map<string, string> {
  const prefixes = new Map<string, string>();
  let text = '';
  let spacing = false;
  const feed = (value: string): void => {
    for (const chunk of value.match(/\s+|[^\s]+/g) ?? []) {
      if (/^\s+$/.test(chunk)) { spacing = true; continue; }
      if (spacing && text) text += ' ';
      text += chunk;
      spacing = false;
    }
  };
  const visit = (parent: ParentNode): void => {
    for (const node of parent.childNodes) {
      if (node.nodeType === 3) { feed(node.textContent ?? ''); continue; }
      if (node.nodeType !== 1) continue;
      const element = node as Element;
      const key = marker(element);
      if (key !== null) { prefixes.set(key, text); continue; }
      const tag = element.tagName.toUpperCase();
      if (tag === 'BR') { feed('\n'); continue; }
      if (PROSE_BLOCK_TAGS.has(tag)) feed('\n');
      visit(element);
      if (PROSE_BLOCK_TAGS.has(tag)) feed('\n');
    }
  };
  visit(root);
  return prefixes;
}

/** Native citation labels and URLs may arrive before the DOM paints the rest of a canonical
 * revision. Use only exact source ranges with matching preceding prose, never substitute
 * the whole captured HTML or guess a destination from an opaque provider reference id. */
function citationLabels(source: string, capture?: StoredText): Map<string, string> {
  const links = new Map<string, string>();
  if (!capture?.text || capture.truncated || capture.text.length > MAX_RENDERED_HTML_CHARS) return links;
  const template = document.createElement('template');
  template.innerHTML = capture.text;
  // Provider reference ranges count Unicode code points; JS slice counts UTF-16
  // units. Emoji before a citation otherwise move every subsequent range.
  const offsets = new Uint32Array(source.length + 1);
  let points = 0, units = 0;
  for (const char of source) { offsets[points++] = units; units += char.length; }
  offsets[points] = units;
  const normalized = (text: string) => text.replace(/\s+/g, ' ').trim();
  const capturedPrefixes = prosePrefixes(template.content, element =>
    element.hasAttribute('data-content-reference-start') ? `capture:${element.getAttribute('data-content-reference-start')}:${element.getAttribute('data-content-reference-end')}` : null);

  // Parsing every source prefix once per citation made heavily sourced answers approach
  // quadratic work. Parse canonical Markdown once and collect exact probe prefixes in one walk.
  const probeAttribute = `data-cos-probe-${Math.random().toString(36).slice(2)}`;
  const probeMarkers: string[] = [];
  const probeParser = new Marked({ gfm: true, extensions: [{
    name: 'providerCitationProbe', level: 'inline',
    start: value => value.indexOf('\uE200'),
    tokenizer(value) {
      const match = value.match(PROVIDER_CITATION);
      if (!match) return undefined;
      const probe = probeMarkers.length;
      probeMarkers.push(match[0]);
      return { type: 'providerCitationProbe', raw: match[0], probe };
    },
    renderer(token) { return `<span ${probeAttribute}="${Number((token as unknown as { probe: number }).probe)}"></span>`; }
  }] });
  const canonical = document.createElement('template');
  canonical.innerHTML = probeParser.parse(source, { async: false, gfm: true });
  const probePrefixes = prosePrefixes(canonical.content, element => {
    const value = element.getAttribute(probeAttribute);
    return value !== null && /^\d+$/.test(value) ? `probe:${value}` : null;
  });
  const canonicalPrefixes = new Map<string, string>();
  const markerCounts = new Map<string, number>();
  for (const [probe, marker] of probeMarkers.entries()) {
    markerCounts.set(marker, (markerCounts.get(marker) ?? 0) + 1);
    const prefix = probePrefixes.get(`probe:${probe}`);
    if (prefix !== undefined && !canonicalPrefixes.has(marker)) canonicalPrefixes.set(marker, prefix);
  }
  for (const reference of template.content.querySelectorAll('[data-content-reference-start][data-content-reference-end]')) {
    const from = Number(reference.getAttribute('data-content-reference-start'));
    const to = Number(reference.getAttribute('data-content-reference-end'));
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from || to > points) continue;
    const start = offsets[from]!, end = offsets[to]!;
    const marker = source.slice(start, end);
    if (marker.match(PROVIDER_CITATION)?.[0] !== marker) continue;
    const capturedPrefix = capturedPrefixes.get(`capture:${reference.getAttribute('data-content-reference-start')}:${reference.getAttribute('data-content-reference-end')}`);
    let canonicalPrefix = canonicalPrefixes.get(marker);
    if ((markerCounts.get(marker) ?? 0) > 1) {
      // Repeated markers are rare but legal. Prove this exact source range against its own prefix.
      const exact = document.createElement('template');
      exact.innerHTML = marked.parse(source.slice(0, start).replace(/\uE200(?:cite|filecite)\uE202[^\uE200\uE201]*\uE201/g, ''), { async: false, gfm: true });
      const endProbe = document.createElement('span');
      endProbe.dataset.cosPrefixEnd = '';
      exact.content.append(endProbe);
      canonicalPrefix = prosePrefixes(exact.content, element => element.hasAttribute('data-cos-prefix-end') ? 'end' : null).get('end');
    }
    if (capturedPrefix === undefined || capturedPrefix !== canonicalPrefix) continue;
    if (marker.startsWith('\uE200filecite\uE202')) {
      const names = [...reference.querySelectorAll('[data-file-citation-primary-file-id] button')]
        .map(node => normalized(node.textContent ?? '')).filter(name => name.length > 0 && name.length <= 500);
      if (names.length) {
        const label = document.createElement('span');
        label.textContent = ` (${[...new Set(names)].join(', ')})`;
        links.set(marker, label.outerHTML);
      }
      continue;
    }
    const anchors: string[] = [], seen = new Set<string>();
    for (const candidate of reference.querySelectorAll('a[href]')) {
      const href = safeRenderedHref(candidate.getAttribute('href') ?? '');
      if (!href || !/^https?:/.test(href) || seen.has(href)) continue;
      seen.add(href);
      const anchor = document.createElement('a'); anchor.href = href;
      anchor.textContent = new URL(href).hostname;
      ui(anchor, 'title', () => candidate.textContent?.trim().slice(0, 500) || t("Source"));
      anchors.push(anchor.outerHTML);
    }
    if (anchors.length) links.set(marker, ` (${anchors.join(', ')})`);
  }
  return links;
}

/**
 * ChatGPT's inline citation directive, `:chatgpt-content-reference{index="0"}` at the end of a
 * sentence, which its page draws as a source pill ("arXiv +2") and plain Markdown shows raw. The
 * directive names an index into the reply's references. When the reply was recorded with them,
 * the pill and every source behind it come from that exact index. Otherwise a pill is taken from
 * the page's own rendering only when the prose before it matches the prose before the directive,
 * as `citationLabels` proves native citation ranges. An unproven directive is dropped: never raw,
 * and never a guessed destination.
 */
const INLINE_REFERENCE = /^:{1,2}chatgpt-content-reference\{[^}\n]*\}/;
/** The sources behind one pill, and how many more its page counted than the recording holds. */
interface CitationPill { sources: MessageReference['sources']; unrecorded: number }

function citationPills(source: string, capture?: StoredText): Map<number, CitationPill> {
  const pills = new Map<number, CitationPill>();
  if (!capture?.text || capture.truncated || capture.text.length > MAX_RENDERED_HTML_CHARS) return pills;
  const template = document.createElement('template');
  template.innerHTML = capture.text;
  const captured = [...template.content.querySelectorAll('a[data-testid="chatgpt-citation"]')];
  if (!captured.length) return pills;
  // Other native citations are pills on the page too; their words are not prose.
  const pillOf = (element: Element): number => captured.indexOf(element);
  const capturedPrefixes = prosePrefixes(template.content, element => {
    const at = pillOf(element);
    return at >= 0 ? `pill:${at}` : element.hasAttribute('data-content-reference-start') ? 'native' : null;
  });
  const probeAttribute = `data-cos-probe-${Math.random().toString(36).slice(2)}`;
  let probes = 0;
  const probeParser = new Marked({ gfm: true, extensions: [{
    name: 'inlineReferenceProbe', level: 'inline',
    start: value => { const at = value.search(/:{1,2}chatgpt-content-reference\{|\uE200/); return at < 0 ? undefined : at; },
    tokenizer(value) {
      const reference = value.match(INLINE_REFERENCE);
      if (reference) return { type: 'inlineReferenceProbe', raw: reference[0], probe: probes++ };
      const native = value.match(PROVIDER_URL) ?? value.match(PROVIDER_CITATION);
      return native ? { type: 'inlineReferenceProbe', raw: native[0], probe: -1 } : undefined;
    },
    renderer(token) {
      const probe = Number((token as unknown as { probe: number }).probe);
      return probe >= 0 ? `<span ${probeAttribute}="${probe}"></span>` : '';
    }
  }] });
  const canonical = document.createElement('template');
  canonical.innerHTML = probeParser.parse(source, { async: false, gfm: true });
  const canonicalPrefixes = prosePrefixes(canonical.content, element => {
    const value = element.getAttribute(probeAttribute);
    return value !== null && /^\d+$/.test(value) ? `probe:${value}` : null;
  });
  const used = new Set<number>();
  for (let probe = 0; probe < probes; probe++) {
    const prefix = canonicalPrefixes.get(`probe:${probe}`);
    if (prefix === undefined) continue;
    // In page order, the first unused pill whose preceding prose is this directive's.
    const at = captured.findIndex((_, index) => !used.has(index) && capturedPrefixes.get(`pill:${index}`) === prefix);
    if (at < 0) continue;
    used.add(at);
    const anchor = captured[at]!;
    const href = safeRenderedHref(anchor.getAttribute('href') ?? '');
    if (!href || !/^https?:/.test(href)) continue;
    const moreNode = [...anchor.querySelectorAll('[aria-hidden="true"]')].find(node => /^\+\d{1,3}$/.test(node.textContent?.trim() ?? ''));
    const more = moreNode ? Number(moreNode.textContent!.trim().slice(1)) : 0;
    const label = (anchor.textContent ?? '').replace(moreNode?.textContent ?? '', '').replace(/\s+/g, ' ').trim().slice(0, 80);
    // The page's label reads "Source: Title, URL, N additional sources".
    const described = anchor.getAttribute('aria-label') ?? '';
    const title = label && described.startsWith(`${label}: `) ? described.slice(label.length + 2).split(`, ${href}`)[0]!.trim() : '';
    pills.set(probe, { sources: [{ title: title.slice(0, 300) || href, url: href, ...(label ? { source: label } : {}) }], unrecorded: more });
  }
  return pills;
}

const siteOf = (url: string): string => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };

/**
 * The app's own pill for a proven inline citation, added after sanitising like the code panels.
 * Clicking it opens its source through the message's link handler. Hovering or focusing it shows
 * the card ChatGPT shows: the source's site, title, date and snippet, paging through every source
 * behind the count. A reply recorded without them says how many more its page counted.
 */
function citationPill(pill: CitationPill): HTMLElement {
  const first = pill.sources[0]!;
  const total = pill.sources.length + pill.unrecorded;
  const wrap = el('span', 'citation');
  // Only compared, never read: the sources are not in the markup, so a pill citing others must draw differently.
  wrap.dataset.sources = JSON.stringify([pill.unrecorded, pill.sources]);
  const link = document.createElement('a');
  link.className = 'citation-pill';
  link.href = first.url;
  link.append(el('span', 'citation-pill-label', first.source || siteOf(first.url)));
  if (total > 1) link.append(el('span', 'citation-pill-more', `+${total - 1}`));
  const card = el('span', 'citation-card');
  card.hidden = true;
  // Built once: paging rewrites only the words, so the arrow just clicked keeps focus and stays
  // under the pointer. Rebuilding the card removed the focused button and closed the card.
  const site = el('span', 'citation-card-site');
  const title = document.createElement('a');
  title.className = 'citation-card-title';
  const detail = el('span', 'citation-card-detail');
  const count = el('span', 'citation-card-count');
  let at = 0;
  const paint = (): void => {
    const source = pill.sources[at]!;
    site.textContent = source.source || siteOf(source.url);
    title.href = source.url; title.textContent = source.title || siteOf(source.url);
    const date = source.date ? new Date(source.date).toLocaleDateString(currentLanguage(), { year: 'numeric', month: 'long', day: 'numeric' }) : '';
    detail.textContent = [date, source.snippet].filter(Boolean).join(' — ');
    detail.hidden = !detail.textContent;
    count.textContent = `${at + 1}/${pill.sources.length}`;
  };
  if (pill.sources.length > 1) {
    const step = (delta: number, name: string, label: string): HTMLButtonElement => {
      const button = el('button', 'citation-card-step') as HTMLButtonElement;
      button.type = 'button'; button.append(icon(name));
      ui(button, 'aria-label', () => t(label));
      button.addEventListener('click', event => {
        event.preventDefault();
        at = (at + delta + pill.sources.length) % pill.sources.length;
        paint();
      });
      return button;
    };
    const nav = el('span', 'citation-card-nav');
    nav.append(step(-1, 'i-arrow-left', 'Previous source'), step(1, 'i-arrow-right', 'Next source'), count);
    card.append(nav);
  }
  card.append(site, title, detail);
  if (pill.unrecorded) card.append(el('span', 'citation-card-note', () => tn('{0} more source was not recorded with this reply.', '{0} more sources were not recorded with this reply.', pill.unrecorded)));
  let timer: number | undefined;
  let pointerInside = false;
  const show = (): void => {
    window.clearTimeout(timer);
    if (!card.hidden) return;
    at = 0; paint(); card.hidden = false;
    // Near the end of a line the card grows back from the pill instead of past the column.
    card.classList.remove('is-end');
    const column = wrap.closest('.msg')?.getBoundingClientRect();
    if (column && card.getBoundingClientRect().right > column.right) card.classList.add('is-end');
  };
  const hide = (delay: number): void => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => { card.hidden = true; }, delay);
  };
  wrap.addEventListener('pointerenter', () => { pointerInside = true; window.clearTimeout(timer); timer = window.setTimeout(show, 150); });
  wrap.addEventListener('pointerleave', () => { pointerInside = false; hide(200); });
  wrap.addEventListener('focusin', show);
  // Focus leaving for the page while the pointer is still on the card (a click on its words) keeps it.
  wrap.addEventListener('focusout', event => { if (!pointerInside && !wrap.contains(event.relatedTarget as Node | null)) hide(0); });
  wrap.addEventListener('keydown', event => { if (event.key === 'Escape') hide(0); });
  wrap.append(link, card);
  return wrap;
}
const PILL_PLACEHOLDER = /^\uE000(\d{1,4})\uE001$/;

/**
 * Sanitizes ChatGPT's captured rendered HTML without reparsing Markdown.
 *
 * The page is untrusted input even though the extension produced the observation. Preserve
 * semantic Markdown tags, discard executable/form/embed content, strip every attribute by
 * default, and allow only the tiny attribute set that affects normal Markdown semantics.
 */
/**
 * One assistant message, as ChatGPT rendered it when that is available and whole, and as its
 * own markdown source when it is not.
 *
 * The two are laid out differently on purpose. Rendered markup carries its own block
 * structure, so it is flowed (`rich`). Markdown source is plain text whose every line break,
 * heading and list item is a newline, so it keeps `msg`'s pre-wrap — flowing it would run a
 * whole brief together into one paragraph.
 */
/**
 * ChatGPT's writing block: `:::writing{variant="…" id="…" title="…"}`, the text, then `:::`.
 * ChatGPT draws it as a card; as plain Markdown it showed its raw directive. It renders as a
 * quote, a shape the sanitised message view already styles, inside a panel whose header names it
 * and carries a Copy button, as ChatGPT's card does (#1477). The quote opens with a marker
 * paragraph naming its slot; `writingPanels` swaps that for the panel after sanitising.
 */
const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
interface WritingSlot { label: string; source: string }
// Each placeholder that holds a place in the HTML until it is sanitised has its own private-use
// pair: U+E000/E001 a source pill, U+E010/E011 a formula (math.ts), U+E020/E021 a writing panel.
// ChatGPT's own text marks its references with U+E200 to U+E202.
const WRITING_OPEN = '\uE020', WRITING_CLOSE = '\uE021';
const WRITING_MARKER = new RegExp(`^${WRITING_OPEN}(\\d{1,4})${WRITING_CLOSE}$`);
function writingBlock(slots: WritingSlot[]): TokenizerAndRendererExtension {
  return {
    name: 'writingBlock', level: 'block',
    start: value => value.match(/^:::writing\b/m)?.index,
    tokenizer(value) {
      // Without its closing `:::` the block runs to the end of the message, as ChatGPT draws it:
      // the block is still streaming, or the answer was stopped inside it.
      const match = value.match(/^:::writing(\{[^}\n]*\})?[ \t]*\n([\s\S]*?)(?:\n:::[ \t]*(?:\n|$)|$)/);
      if (!match) return undefined;
      const attribute = (name: string): string => match[1]?.match(new RegExp(`\\b${name}="([^"\\n]*)"`))?.[1] ?? '';
      const slot = slots.push({ label: attribute('title') || attribute('subject'), source: (match[2] ?? '').trim() }) - 1;
      return { type: 'writingBlock', raw: match[0], slot, tokens: this.lexer.blockTokens(match[2] ?? '', []) };
    },
    renderer(token) {
      return `<blockquote><p>${WRITING_OPEN}${Number(token['slot'])}${WRITING_CLOSE}</p>${this.parser.parse(token.tokens ?? [])}</blockquote>`;
    }
  };
}

/** Turns each marked writing-block quote into its panel: a header with its name and Copy. */
function writingPanels(box: HTMLElement, slots: readonly WritingSlot[]): void {
  for (const quote of box.querySelectorAll('blockquote')) {
    const marker = quote.firstElementChild;
    const slot = marker?.tagName === 'P' ? slots[Number(marker.textContent?.match(WRITING_MARKER)?.[1] ?? -1)] : undefined;
    if (!slot) continue;
    marker!.remove();
    const panel = el('div', 'markdown-writing');
    // Copy gives the source, which the markup does not show; a revision that changed only its Markdown draws a different panel.
    panel.dataset.source = slot.source;
    const header = el('div', 'tool-output-header');
    header.append(icon('i-file-text', 'ico'), slot.label ? el('strong', '', slot.label) : el('strong', '', () => t('Text')));
    const copy = el('button', 'tool-copy', () => t('Copy')) as HTMLButtonElement;
    copy.type = 'button';
    copy.addEventListener('click', () => void (async () => {
      if (await run(api.writeClipboard(slot.source))) ui(copy, 'textContent', () => t('Copied'));
      else toast(t('Could not copy text.'));
    })());
    header.append(copy);
    quote.replaceWith(panel);
    panel.append(header, quote);
  }
}

/**
 * A native ChatGPT form is not safe to replay in Electron. The recorded markup can, however,
 * contain the only visible copy of its question and choices. Keep those words as inert text,
 * never the provider's buttons, editable values, handlers or submission state.
 *
 * Ordinary canonical Markdown may be ahead of the recorded DOM. Only borrow a prompt from that
 * DOM when its question also appears in the current canonical answer; a stale capture must not
 * append a question from an earlier revision.
 */
const NATIVE_PROMPT_GROUPS = 'form, [role="radiogroup"], [role="listbox"], [role="group"]';
const NATIVE_PROMPT_CONTROL = 'input, textarea, select, button, [role="radio"], [role="checkbox"], [role="option"]';
const promptWords = (value: string): string => value.replace(/\s+/g, ' ').trim().slice(0, 250);
const promptMatchText = (value: string): string => value.replace(/\s+/g, ' ').trim().toLocaleLowerCase();

function nativePromptCards(root: ParentNode): Array<{ group: Element; anchor: string; card: HTMLElement; options: string[] }> {
  const cards: Array<{ group: Element; anchor: string; card: HTMLElement; options: string[] }> = [];
  for (const group of root.querySelectorAll(NATIVE_PROMPT_GROUPS)) {
    if (cards.length >= 8) break;
    if (group.closest('[hidden], [aria-hidden="true"], svg, math, script, style, template, pre, code')) continue;
    if (group.parentElement?.closest(NATIVE_PROMPT_GROUPS)) continue;
    const role = group.getAttribute('role');
    const controls = [...group.querySelectorAll(NATIVE_PROMPT_CONTROL)].filter(control =>
      !control.closest('[hidden], [aria-hidden="true"]'));
    if (!controls.length || (role === 'group' && !controls.some(control =>
      control.matches('input, textarea, select, [role="radio"], [role="checkbox"]')))) continue;
    const heading = group.querySelector('legend, h1, h2, h3, h4, [role="heading"], p');
    const preceding = group.previousElementSibling;
    const anchor = promptWords(group.getAttribute('aria-label') || heading?.textContent ||
      (preceding?.matches('p, h1, h2, h3, h4') ? preceding.textContent : '') || '');
    const options: string[] = [];
    const actions: string[] = [];
    const add = (value: string): void => { const label = promptWords(value); if (label && !options.includes(label) && options.length < 16) options.push(label); };
    for (const control of controls) {
      if (control.matches('input')) {
        const type = (control.getAttribute('type') || 'text').toLowerCase();
        if (type === 'hidden' || type === 'password' || type === 'submit' || type === 'button') continue;
        const id = control.getAttribute('id');
        const label = control.closest('label') ?? (id ? [...group.querySelectorAll('label')].find(node => node.getAttribute('for') === id) : null);
        add(label?.textContent || control.getAttribute('aria-label') || control.getAttribute('placeholder') || '');
      } else if (control.matches('select')) {
        for (const option of control.querySelectorAll('option')) add(option.textContent || '');
      } else if (control.matches('[role="radio"], [role="checkbox"], [role="option"]')) {
        add(control.getAttribute('aria-label') || control.textContent || '');
      } else if (control.matches('textarea')) {
        add(control.getAttribute('aria-label') || control.getAttribute('placeholder') || '');
      } else if (control.matches('button') && group.matches('form')) {
        const label = promptWords(control.textContent || control.getAttribute('aria-label') || '');
        if (label && !actions.includes(label)) actions.push(label);
      }
    }
    // An action such as Continue is not a third radio choice. In a button-only prompt,
    // retaining its label is still more useful than dropping the prompt altogether.
    if (!options.length) for (const action of actions) add(action);
    if (!options.length) continue;
    const card = document.createElement('blockquote');
    card.className = 'native-prompt-readonly';
    if (anchor) {
      const headingLine = document.createElement('p');
      const strong = document.createElement('strong');
      strong.textContent = anchor;
      headingLine.append(strong);
      card.append(headingLine);
    }
    const list = document.createElement('ul');
    for (const option of options) {
      const row = document.createElement('li');
      row.textContent = option;
      list.append(row);
    }
    card.append(list);
    const instruction = document.createElement('p');
    const explanation = document.createElement('em');
    explanation.textContent = t('Answer this prompt in ChatGPT');
    instruction.append(explanation);
    card.append(instruction);
    cards.push({ group, anchor, card, options });
  }
  return cards;
}

/** A list's first item: indented four spaces or more, it is code. */
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d+[.)])\s/;
/** A list item, or a line indented into one. */
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s|^(?: {2,}|\t)/;
/** A line of an indented code block. */
const CODE_LINE = /^(?: {4,}| {0,3}\t)/;
/**
 * The finished blocks of an answer ChatGPT is still writing: up to its last blank line outside an
 * open code fence, writing block or display formula, or the end of a fence or writing block that
 * closed. The block after it waits until it is finished too, so each one appears whole. A list or
 * an indented code block appears once a line ends it: a blank line between its items makes the
 * whole list loose when the next item arrives, and one inside the code would split its block, so
 * a cut there would redraw it.
 */
export function finishedBlocks(text: string): string {
  const lines = text.split('\n');
  let fence: RegExp | null = null, writing = false, math: string | null = null;
  // In a list or indented code, the end of its last blank line: a cut once a line does not continue it.
  let hold: 'list' | 'code' | null = null, gap: number | null = null;
  let end = 0, at = 0, afterBlank = true;
  // The last line has no newline yet: it is still being written.
  for (const raw of lines.slice(0, -1)) {
    at += raw.length + 1;
    const line = raw.replace(/\r$/, '');
    if (hold && line.trim()) {
      // A list goes on with its lines (any line, before a blank one); code with indented lines only.
      if (hold === 'list' ? gap !== null && !LIST_LINE.test(line) : !CODE_LINE.test(line)) {
        if (gap !== null) end = gap;
        hold = null;
      }
      gap = null;
    }
    // A backtick fence's info string has no backtick: "```code``` is odd." is inline code.
    const opens = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (fence.test(line)) { fence = null; if (!writing && !hold) end = at; }
    } else if (hold === 'code') {
      if (!line.trim()) gap = at;
    } else if (opens) {
      fence = new RegExp(`^ {0,3}${opens[0]}{${opens.length},}[ \\t]*$`);
    } else if (writing) {
      if (/^:::[ \t]*$/.test(line)) { writing = false; end = at; }
    } else if (math) {
      // A closed formula is a finished block, as a closed fence is: prose may follow without a blank line.
      if (line.includes(math)) { math = null; if (!hold) end = at; }
    } else if (/^:::writing(?:\{[^}\n]*\})?[ \t]*$/.test(line)) {
      // The opener `writingBlock` reads; ":::writing example" is a paragraph.
      writing = true;
    } else if ((hold === 'list' ? /^\s*(?:\\\[|\$\$)/ : /^(?:\\\[|\$\$)/).test(line)) {
      // The math tokenizer opens a formula at the start of a line; a list item's indent is not part of it.
      const closer = line.trimStart().startsWith('$$') ? '$$' : '\\]';
      if (!line.trimStart().slice(2).includes(closer)) math = closer;
    } else if (!hold && afterBlank && CODE_LINE.test(line)) {
      hold = 'code';
    } else if (!hold && LIST_ITEM.test(line)) {
      hold = 'list';
    } else if (!line.trim()) {
      if (hold) gap = at; else end = at;
    }
    afterBlank = !line.trim();
  }
  // A paragraph's line is complete only once it is done: the line being written ends the block as soon
  // as it starts with what cannot continue it (a letter, `#`, `|`). A digit, marker or space may still
  // continue a list, and a space indented code.
  if (gap !== null && (hold === 'list' ? /^[^\s\d*+-]/ : /^\S/).test(lines.at(-1)!)) end = gap;
  return text.slice(0, end);
}

export function renderedMarkdown(source: string, capture?: StoredText, references?: readonly MessageReference[]): HTMLElement {
  // Fiber's canonical text can be complete while a background provider tab still
  // paints its first words. Render this revision directly; captured DOM HTML is
  // never evidence that it contains the current message revision.
  // A table ChatGPT drew in full but wrote with only its header (#1477) gets its recorded rows.
  let text = completedDilText(withoutMessageReaction(source), capture).slice(0, MAX_RENDERED_HTML_CHARS);
  const charts: HTMLElement[] = [];
  const codeExamples = text.includes('\uE200genui\uE202') ? markdownCodeRanges(text) : [];
  // This provider chart carries its own data in the canonical answer. Unlike a captured
  // drawing, that data is tied to the current revision and needs no recovery guesswork.
  text = text.replace(/\uE200genui\uE202([^\uE200\uE201]{1,16000})\uE201/g, (match, raw: string, at: number) => {
    // Fenced and inline code examples must remain literal, never a chart placeholder.
    if (codeExamples.some(range => at < range.end && at + match.length > range.start)) return match;
    const chart = staticBarChart(raw);
    if (!chart) return match;
    return `\n\n\uE030${charts.push(chart) - 1}\uE031\n\n`;
  });
  // A ChatGPT directive this app cannot draw (#574 and whatever ChatGPT adds next): the page's own
  // recorded rendering is the faithful presentation; without one, the directive lines are dropped.
  if (hasProviderDirective(text)) {
    const plain = withoutProviderDirectives(text);
    if (resolvedCapture(capture) && charts.length === 0 && !plain) return renderedMessage(capture, plain);
    text = plain || t('This reply points to content from another message that was not recorded.');
  }
  const citations = text.includes('\uE200') ? citationLabels(text, capture) : new Map<string, string>();
  const pills = text.includes('chatgpt-content-reference{') ? citationPills(text, capture) : new Map<number, CitationPill>();
  const byIndex = new Map((references ?? []).map(reference => [reference.index, reference]));
  let directives = 0;
  const math: MathSlots = { formulas: [] };
  const writing: WritingSlot[] = [];
  // An inline tokenizer leaves literal citation examples inside code spans/fences intact.
  // ChatGPT draws answer paragraphs with white-space: pre-line: a single line break stays a line
  // (a poem, an address). `breaks` draws it the same way; the probes above keep plain soft breaks,
  // since they compare text with the page's own, which has them as newlines.
  const parser = new Marked({ gfm: true, breaks: true, extensions: [writingBlock(writing), ...mathExtensions(math), {
    name: 'inlineReference', level: 'inline',
    start: value => { const at = value.search(/:{1,2}chatgpt-content-reference\{/); return at < 0 ? undefined : at; },
    tokenizer(value) { const match = value.match(INLINE_REFERENCE); return match ? { type: 'inlineReference', raw: match[0], probe: directives++ } : undefined; },
    renderer(token) {
      // A proven pill travels the sanitiser as a plain link; the pill itself is drawn afterwards.
      const probe = Number((token as unknown as { probe: number }).probe);
      const index = token.raw.match(/\bindex="(\d{1,4})"/)?.[1];
      const recorded = index === undefined ? undefined : byIndex.get(Number(index));
      if (recorded) pills.set(probe, { sources: recorded.sources, unrecorded: 0 });
      const pill = pills.get(probe);
      return pill ? `<a href="${escapeHtml(pill.sources[0]!.url)}">\uE000${probe}\uE001</a>` : '';
    }
  }, {
    name: 'providerReference', level: 'inline',
    start: value => value.indexOf('\uE200'),
    tokenizer(value) { const match = value.match(PROVIDER_URL) ?? value.match(PROVIDER_CITATION) ?? value.match(PROVIDER_WIDGET); return match ? { type: 'providerReference', raw: match[0] } : undefined; },
    renderer(token) {
      // A named thing ChatGPT links in its own page (`entity["people","Euclides"]`): its name, in the sentence.
      if (PROVIDER_ENTITY.test(token.raw)) {
        let name: unknown;
        try { name = (JSON.parse(token.raw.slice('entity'.length, -1)) as unknown[])[1]; } catch { name = undefined; }
        return typeof name === 'string' && name.trim() ? `<strong>${escapeHtml(name)}</strong>` : '';
      }
      if (!PROVIDER_URL.test(token.raw) && !PROVIDER_CITATION.test(token.raw)) return '';
      const url = token.raw.match(PROVIDER_URL);
      if (url) {
        // Unlike opaque citation IDs, a native url token already carries its exact
        // authored label and destination. Captured React anchors may have no href.
        const link = document.createElement('a'); ui(link, 'textContent', () => url[1] || url[2] || t("Link"));
        if (safeExternalLink(url[2] ?? '')) link.setAttribute('href', url[2]!);
        return link.outerHTML;
      }
      if (citations.has(token.raw)) return citations.get(token.raw)!;
      if (token.raw.startsWith('\uE200filecite\uE202')) return '';
      const missing = document.createElement('span');
      missing.title = t('The recording does not include this source URL');
      missing.textContent = t('[source link unavailable]');
      return missing.outerHTML;
    }
  }] });
  const html = parser.parse(separateDisplayMath(text), { async: false });
  const box = renderedMessage({ text: html, chars: html.length, truncated: html.length > MAX_RENDERED_HTML_CHARS }, text);
  drawMath(box, math);
  writingPanels(box, writing);
  if (charts.length) for (const paragraph of box.querySelectorAll('p')) {
    const index = paragraph.textContent?.match(/^\uE030(\d+)\uE031$/)?.[1];
    if (index !== undefined && charts[Number(index)]) paragraph.replaceWith(charts[Number(index)]!);
  }
  if (capture?.text && !capture.truncated && capture.text.length <= MAX_RENDERED_HTML_CHARS) {
    const template = document.createElement('template');
    template.innerHTML = capture.text;
    const current = promptMatchText(box.textContent ?? '');
    for (const prompt of nativePromptCards(template.content)) {
      // An independently recorded question anchors the captured choices to this revision.
      // Never replace the canonical answer or repeat choices it already includes.
      if (prompt.anchor.length < 8 || !current.includes(promptMatchText(prompt.anchor)) ||
          prompt.options.every(option => current.includes(promptMatchText(option)))) continue;
      // The canonical Markdown already displays this exact question above the choices.
      // Repeating it inside the native prompt card made it read as two questions.
      prompt.card.querySelector(':scope > p:first-child')?.remove();
      box.append(prompt.card);
    }
  }
  if (pills.size) {
    for (const anchor of box.querySelectorAll('a[href]')) {
      const probe = anchor.textContent?.match(PILL_PLACEHOLDER)?.[1];
      const pill = probe === undefined ? undefined : pills.get(Number(probe));
      if (pill) anchor.replaceWith(citationPill(pill));
    }
  }
  restoreRecordedDilLayouts(box, capture);
  return box;
}

/** A fence's language (`language-ts`, written by marked and by ChatGPT's page alike), read before the sanitizer drops classes. */
const CODE_LANGUAGE = /(?:^|\s)language-([\w+#.-]{1,32})(?=\s|$)/;
/** The extension a block's Save offers; any other language saves as text. */
// A Map, so a fence named `constructor` or `__proto__` finds nothing instead of Object's own members.
const CODE_EXTENSIONS: ReadonlyMap<string, string> = new Map(Object.entries({
  ts: 'ts', typescript: 'ts', tsx: 'tsx', js: 'js', javascript: 'js', jsx: 'jsx', mjs: 'mjs', json: 'json',
  py: 'py', python: 'py', sh: 'sh', bash: 'sh', shell: 'sh', zsh: 'sh', ps1: 'ps1', powershell: 'ps1',
  html: 'html', css: 'css', scss: 'scss', sql: 'sql', yaml: 'yml', yml: 'yml', toml: 'toml', xml: 'xml',
  md: 'md', markdown: 'md', rs: 'rs', rust: 'rs', go: 'go', java: 'java', kt: 'kt', kotlin: 'kt',
  swift: 'swift', c: 'c', cpp: 'cpp', 'c++': 'cpp', cs: 'cs', csharp: 'cs', rb: 'rb', ruby: 'rb', php: 'php', diff: 'diff'
}));

/** Render only the constrained bar-chart schema carried by the *current* Markdown. */
function staticBarChart(raw: string): HTMLElement | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  const top = (parsed as { charts_widget_v2?: { content?: unknown } })?.charts_widget_v2?.content;
  if (!top || typeof top !== 'object') return null;
  const chart = top as { chartType?: unknown; xKey?: unknown; data?: unknown; series?: unknown; yAxisMin?: unknown; yAxisMax?: unknown; meta?: { footer?: unknown } };
  if (chart.chartType !== 'bar' || typeof chart.xKey !== 'string' || !Array.isArray(chart.data) ||
      !Array.isArray(chart.series) || chart.data.length < 1 || chart.data.length > 12 || chart.series.length !== 1) return null;
  if (!chart.series[0] || typeof chart.series[0] !== 'object') return null;
  const series = chart.series[0] as { dataKey?: unknown; label?: unknown; valueSuffix?: unknown };
  if (typeof series.dataKey !== 'string' || !/^[\w-]{1,48}$/.test(series.dataKey) ||
      !/^[\w-]{1,48}$/.test(chart.xKey) ||
      (chart.yAxisMin !== undefined && chart.yAxisMin !== 0)) return null;
  const items: Array<{ label: string; value: number }> = [];
  for (const row of chart.data) {
    if (!row || typeof row !== 'object') return null;
    const value = (row as Record<string, unknown>)[series.dataKey];
    const label = (row as Record<string, unknown>)[chart.xKey];
    if (typeof label !== 'string' || label.length > 36 || !Number.isFinite(value) ||
        typeof value !== 'number' || value < 0 || value > 1e12) return null;
    items.push({ label, value });
  }
  const maximum = chart.yAxisMax === undefined ? Math.max(1, ...items.map(item => item.value)) : chart.yAxisMax;
  if (typeof maximum !== 'number' || !Number.isFinite(maximum) || maximum <= 0 || maximum < Math.max(...items.map(item => item.value))) return null;
  const unit = typeof series.valueSuffix === 'string' && series.valueSuffix.length <= 8 ? series.valueSuffix : '';
  const title = typeof series.label === 'string' && series.label.length <= 120 ? series.label : '';
  const numbers = new Intl.NumberFormat(currentLanguage());
  const compactNumbers = new Intl.NumberFormat(currentLanguage(), { notation: 'compact', maximumFractionDigits: 1 });
  const valueText = (value: number): string => `${numbers.format(value)}${unit}`;
  // Never visually shorten an axis number mid-digit: a cut "500,000,00…" can
  // look like a different magnitude. Keep its exact value as tooltip/ARIA.
  const guideText = (value: number): string =>
    numbers.format(value).length > 7 ? `${compactNumbers.format(value)}${unit}` : valueText(value);
  const figure = el('figure', 'markdown-dil-chart');
  figure.setAttribute('role', 'img');
  // Reuse source labels instead of introducing a hard-coded English fallback.
  const valuesLabel = items.map(item => `${item.label} ${valueText(item.value)}`).join(', ');
  figure.setAttribute('aria-label', title ? `${title}: ${valuesLabel}` : valuesLabel);
  if (title) figure.append(el('figcaption', 'markdown-dil-chart-heading', title));
  const plot = el('div', 'markdown-dil-chart-plot');
  const guide = el('div', 'markdown-dil-chart-guide');
  for (const value of [maximum, maximum / 2, 0]) {
    const fullValue = valueText(value);
    const label = el('span', '', guideText(value));
    label.title = fullValue;
    label.setAttribute('aria-label', fullValue);
    guide.append(label);
  }
  const columns = el('div', 'markdown-dil-chart-bars');
  // Draw exactly the guide's three ticks: maximum, half-maximum, baseline.
  // The lines share the bars' plot coordinates, rather than an unrelated
  // repeating 25% background grid that never matched the guide labels.
  for (const position of ['top', 'middle', 'baseline']) {
    const line = el('div', `markdown-dil-chart-gridline markdown-dil-chart-gridline-${position}`);
    line.setAttribute('aria-hidden', 'true');
    columns.append(line);
  }
  for (const item of items) {
    const column = el('div', 'markdown-dil-chart-column');
    const bar = el('div', 'markdown-dil-chart-bar');
    bar.style.height = `${item.value / maximum * 100}%`;
    bar.title = `${item.label}: ${valueText(item.value)}`;
    const axisLabel = el('span', 'markdown-dil-chart-x', item.label);
    axisLabel.title = item.label;
    column.append(bar, axisLabel);
    columns.append(column);
  }
  plot.append(guide, columns);
  figure.append(plot);
  if (typeof chart.meta?.footer === 'string' && chart.meta.footer.length <= 500)
    figure.append(el('p', 'markdown-dil-chart-note', chart.meta.footer));
  return figure;
}

/**
 * DIL card, workflow, steps and illustration layouts flatten into prose in Markdown.
 * A recorded drawing may restore one static layout, but must not replace a newer canonical
 * revision: only a unique, consecutive run of the current reply's complete visible words
 * permits restoring a bounded, sanitized fragment. Everything else remains canonical.
 */
function visibleWords(node: Node): string[] {
  const words: string[] = [];
  const walk = (current: Node): void => {
    if (current.nodeType === 3) {
      // A changed sign, decimal separator, percent, currency, status emoji or
      // comparison symbol must invalidate a recorded layout, even when its words match.
      words.push(...(current.textContent ?? '').normalize('NFKC').toLocaleLowerCase()
        .match(/[+\-−]?\p{N}+(?:[.,]\p{N}+)*[%‰]?|\p{Sc}|[\p{L}\p{N}]+|[\p{So}\p{Sm}]/gu) ?? []);
      return;
    }
    // These inert spans replace captured SVG icons only after sanitizing. They
    // have no equivalent text in the canonical reply, so exclude their glyphs.
    if (current.nodeType === 1 && (current as Element).matches('svg, script, style, template, [hidden], [aria-hidden="true"], .markdown-dil-success-icon, .markdown-dil-down-icon')) return;
    for (const child of current.childNodes) walk(child);
  };
  walk(node);
  return words;
}

/** Restrict static SVG images to simple vector primitives, with no links or fetchable assets. */
function safeRecordedSvg(source: string): string | null {
  if (source.length > 70000 || !source.startsWith('data:image/svg+xml;charset=utf-8,')) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(source.slice('data:image/svg+xml;charset=utf-8,'.length)); }
  catch { return null; }
  if (decoded.length > 30000 || /<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(decoded)) return null;
  const view = document.defaultView;
  if (!view) return null;
  const parsed = new view.DOMParser().parseFromString(decoded, 'image/svg+xml');
  const root = parsed.documentElement;
  if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') return null;
  // Text in a data-URL drawing cannot be checked against the canonical reply.
  // Refuse labelled SVGs rather than risk showing stale values from a capture.
  const tags = new Set(['svg', 'g', 'path', 'line', 'rect', 'circle', 'ellipse', 'polyline', 'polygon']);
  const attributes = new Set(['viewBox', 'width', 'height', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd',
    'points', 'fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-opacity', 'fill-opacity', 'text-anchor',
    'font-size', 'font-weight', 'opacity', 'transform', 'fill-rule', 'stroke-linecap', 'stroke-linejoin']);
  let count = 0;
  const validate = (node: Element): boolean => {
    if (++count > 700 || !tags.has(node.localName) || node.namespaceURI !== 'http://www.w3.org/2000/svg') return false;
    for (const attr of [...node.attributes]) {
      if (attr.name === 'xmlns' || attr.name.startsWith('xmlns:')) { node.removeAttributeNode(attr); continue; }
      if (attr.name.startsWith('on') || attr.name === 'href' || attr.name === 'xlink:href' ||
          /url\s*\(|https?:|data:|javascript:|[<>]/i.test(attr.value) || attr.value.length > 3000) return false;
      if (!attributes.has(attr.name)) { node.removeAttributeNode(attr); continue; }
      if (attr.value === 'currentColor') node.setAttribute(attr.name, '#a6afb9');
    }
    return [...node.children].every(child => validate(child));
  };
  if (!validate(root)) return null;
  // Serialize only the allowlisted SVG tree, not the provider's original data URL.
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new view.XMLSerializer().serializeToString(root))}`;
}

function safeRecordedImage(url: string): string | null {
  if (url.length > 2048) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'images.openai.com' &&
      /^\/static-rsc-[a-z0-9-]+\/[\w-]+$/.test(parsed.pathname) &&
      (!parsed.search || parsed.search === '?purpose=inline') && !parsed.hash ? parsed.href : null;
  } catch { return null; }
}

const DIL_GRID = '[data-d-component="grid"]';
const DIL_GRID_ITEM = '[data-d-component="grid-item"]';
const DIL_BORDERED_BOX = '[data-d-component="box"][data-d-has-border]';
const DIL_TITLE = '[data-d-component="title"]';
const DIL_GRID_HEADING = 'h1, h2, h3, h4, h5, h6';
const DIL_GRID_TEXT_BLOCK = `p, ${DIL_GRID_HEADING}`;
const DIL_GRID_FIELD = `${DIL_GRID_TEXT_BLOCK}, div, .markdown-dil-title, .markdown-dil-text`;
const DIL_INLINE_MARKUP = new Set(['BR', 'DEL', 'S', 'EM', 'STRONG', 'MARK', 'KBD', 'SUB', 'SUP']);
const DIL_METRIC_ICON = '[data-d-component="row"] > :is(svg, span[data-cos-icon]:empty)';

/** A complete row of typed, bordered metric cards with a recorded equal-width layout. */
function recordedMetricGridColumns(node: Element): number | null {
  const cells = [...node.children];
  if (cells.length < 2 || cells.length > 4) return null;
  const hasLooseText = (element: Element): boolean =>
    [...element.childNodes].some(child => child.nodeType === 3 && child.textContent?.trim());
  if (hasLooseText(node)) return null;
  if (node.querySelector(`${DIL_GRID}, table, pre, code, [data-d-component="image"]`)) return null;
  for (const cell of cells) {
    const panel = cell.firstElementChild;
    if (!cell.matches(DIL_GRID_ITEM) || cell.childElementCount !== 1 || !panel?.matches(DIL_BORDERED_BOX) ||
        hasLooseText(cell) || panel.querySelector(DIL_BORDERED_BOX) || panel.querySelectorAll(DIL_TITLE).length !== 1 ||
        !panel.querySelector('[data-d-component="text"]')) return null;
  }
  // Compact recordings store the same declaration as data. Only its equal-track count is used.
  const style = node.getAttribute('style') ?? node.getAttribute('data-cos-style') ?? '';
  const columns = [...style.matchAll(/(?:^|;)\s*grid-template-columns\s*:\s*([^;]*)/gi)];
  if (columns.length !== 1) return null;
  const match = /^repeat\(\s*([2-4])\s*,\s*(?:minmax\(\s*0(?:px)?\s*,\s*1fr\s*\)|1fr)\s*\)$/i.exec(columns[0]![1]!.trim());
  return Number(match?.[1]) === cells.length ? cells.length : null;
}

/** Keep case, punctuation and field boundaries when comparing sanitized grid and Markdown. */
function metricGridText(nodes: Element[]): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) { parts.push(node.textContent ?? ''); return; }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (element.matches('.markdown-dil-success-icon, .markdown-dil-down-icon')) return;
    const block = element.matches(`${DIL_GRID_FIELD}, br`);
    if (block) parts.push('\n');
    for (const child of element.childNodes) walk(child);
    if (block) parts.push('\n');
  };
  for (const node of nodes) walk(node);
  return parts.join('').split('\n').map(line => line.replace(/[\t\f\r ]+/g, ' ').trim()).filter(Boolean).join('\n');
}

function metricInlineMarkup(node: Node): string {
  if (node.nodeType === 3) return (node.textContent ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  if (node.nodeType !== 1) return '';
  const element = node as Element;
  const inner = [...element.childNodes].map(metricInlineMarkup).join('');
  return DIL_INLINE_MARKUP.has(element.tagName) ? `<${element.localName}>${inner}</${element.localName}>` : inner;
}

/** One field's words and inline markup, without the field element itself. */
function metricFieldMarkup(field: Element): string {
  return [...field.childNodes].map(metricInlineMarkup).join('').replace(/\s+/g, ' ').trim();
}

function metricFieldMatches(canonical: Element, recorded: Element): boolean {
  const heading = canonical.matches(DIL_GRID_HEADING);
  if (canonical.tagName !== recorded.tagName && (heading || recorded.matches(DIL_GRID_HEADING))) return false;
  const wanted = metricFieldMarkup(canonical);
  if (wanted === metricFieldMarkup(recorded)) return true;
  if (!heading) return false;
  // Compact recordings can wrap the entire heading in a decorative strong element.
  let core = recorded;
  while (core.childElementCount === 1 && core.firstElementChild!.matches('span, strong') &&
    ![...core.childNodes].some(child => child.nodeType === 3 && child.textContent?.trim())) {
    core = core.firstElementChild!;
    if (core.tagName === 'STRONG' && wanted === metricFieldMarkup(core)) return true;
  }
  return false;
}

/** The reply's field boundaries and its emphasis inside each field must survive the replacement. */
function metricFieldsMatch(canonical: Element[], panel: Element): boolean {
  const fields = canonical.filter(field => field.textContent?.trim());
  const recorded = [...panel.querySelectorAll(DIL_GRID_FIELD)]
    .filter(field => field.textContent?.trim() && !field.querySelector(DIL_GRID_FIELD));
  // Markup around a whole field (a struck-through heading) is formatting the reply's field lacks.
  const wrapped = (field: Element): boolean => {
    for (let at = field.parentElement; at && at !== panel; at = at.parentElement)
      if (DIL_INLINE_MARKUP.has(at.tagName)) return true;
    return false;
  };
  return recorded.length === fields.length && !recorded.some(wrapped) &&
    fields.every((field, index) => metricFieldMatches(field, recorded[index]!));
}

function restoreRecordedDilLayouts(box: HTMLElement, capture?: StoredText): void {
  if (!capture?.text || capture.truncated || capture.text.length > MAX_RENDERED_HTML_CHARS ||
      !capture.text.includes('data-d-component=')) return;
  const template = document.createElement('template');
  template.innerHTML = capture.text;
  const candidate = (node: Element): 'card' | 'panel' | 'steps' | 'photo' | null => {
    const component = node.getAttribute('data-d-component');
    if (component === 'card') return node.querySelector('[data-d-component="grid"]') ? 'card' : null;
    if (component === 'box' && node.hasAttribute('data-d-has-border') &&
        !node.closest('[data-d-component="card"]')) return 'panel';
    if (component === 'box' && node.children.length === 2 &&
        [...node.children].every(child => child.getAttribute('data-d-component') === 'row') &&
        [...node.children].every(child => /^\d+$/.test(child.querySelector('[data-d-component="title"]')?.textContent?.trim() ?? '')))
      return 'steps';
    if (component === 'row' && node.querySelector('[data-d-component="image"]') &&
        node.querySelector('p')) return 'photo';
    return null;
  };
  const candidates: Array<{ node: Element; kind: NonNullable<ReturnType<typeof candidate>>; columns?: never } |
    { node: Element; kind: 'grid'; columns: number }> = [];
  let metricGrid: Element | undefined;
  for (const node of template.content.querySelectorAll('[data-d-component]')) {
    if (metricGrid?.contains(node) || node.parentElement?.closest('[data-d-component="card"]')) continue;
    if (node.matches(DIL_GRID) && !node.parentElement?.closest(`${DIL_GRID}, ${DIL_BORDERED_BOX}`) &&
        node.querySelector(`:scope > ${DIL_GRID_ITEM} > ${DIL_BORDERED_BOX} ${DIL_TITLE}`)) {
      // A recognizable metric grid owns its cells even if the complete layout fails validation.
      // Unrelated DIL grids keep the existing panel, card and workflow behavior.
      metricGrid = node;
      const columns = recordedMetricGridColumns(node);
      if (columns !== null) candidates.push({ node, kind: 'grid', columns });
    } else if (node.matches(DIL_GRID) && !node.parentElement?.closest(`${DIL_GRID}, ${DIL_BORDERED_BOX}`) &&
        node.querySelector(`${DIL_GRID} > ${DIL_GRID_ITEM} > ${DIL_BORDERED_BOX} ${DIL_TITLE}`)) {
      // An outer grid that wraps a metric grid is a nested capture: its cards stay in Markdown
      // instead of becoming separate panels that leave a short card bare.
      metricGrid = node;
    } else {
      const kind = candidate(node);
      if (kind) candidates.push({ node, kind });
    }
    if (candidates.length === 16) break;
  }
  for (const { node, kind, columns } of candidates) {
    const copy = node.cloneNode(true) as Element;
    if (kind === 'grid') {
      // A decorative recorded drawing can carry aria-hidden; the typed layout keeps no glyph.
      for (const symbol of copy.querySelectorAll(`:scope > ${DIL_GRID_ITEM} > ${DIL_BORDERED_BOX} > ${DIL_METRIC_ICON}`)) symbol.remove();
    }
    if (kind === 'photo') {
      // Search-image overlays include functional controls; inline entity "pressables"
      // also wrap visible words. Keep their inert text, but never their behavior.
      for (const button of copy.querySelectorAll('[role="button"]')) button.replaceWith(...button.childNodes);
      for (const button of copy.querySelectorAll('button')) button.remove();
      for (const hidden of copy.querySelectorAll('[hidden], [aria-hidden="true"]')) hidden.remove();
    }
    if (copy.querySelector('a, button, input, select, textarea, form, iframe, video, canvas, [contenteditable]') ||
        copy.querySelector('[hidden], [aria-hidden="true"]')) continue;
    const images = [...copy.querySelectorAll('img')];
    // A metric grid draws values as text; any recorded image is not this supported layout.
    if (kind === 'grid' && images.length) continue;
    if (images.length > 1 || images.some(img =>
      img.getAttribute('data-d-component') !== 'svg' && !img.closest('[data-d-component="image"]'))) continue;
    if (images.some(img => !(img.getAttribute('data-d-component') === 'svg'
      ? safeRecordedSvg(img.getAttribute('src') ?? '') : safeRecordedImage(img.getAttribute('src') ?? '')))) continue;
    const expected = visibleWords(copy);
    const minimumWords = kind === 'photo' || (kind === 'panel' && images.length > 0) ? 3 : 5;
    if (expected.length < minimumWords || expected.length > 500) continue;
    const nodes = [...box.children];
    const wordsByNode: Array<string[] | undefined> = [];
    const matches: Array<{ start: number; end: number }> = [];
    for (let start = 0; start < nodes.length; start++) {
      let matched = 0;
      for (let end = start; end < Math.min(nodes.length, start + 40); end++) {
        const words = wordsByNode[end] ?? (wordsByNode[end] = visibleWords(nodes[end]!));
        // A preceding empty/removed widget is not another valid start for the same
        // visible span. Otherwise one photo after a provider image marker may look
        // ambiguous even though its prose occurs only once.
        if (!words.length && matched === 0) break;
        if (words.some((word, index) => expected[matched + index] !== word)) break;
        matched += words.length;
        if (matched === expected.length) { matches.push({ start, end }); break; }
      }
    }
    if (matches.length !== 1) continue;
    const { start, end } = matches[0]!;
    // Matching words alone cannot authorize replacing canonical links, code, tables, or math.
    const span = kind === 'grid' ? nodes.slice(start, end + 1) : [];
    if (kind === 'grid' && span.some(node => !node.matches(DIL_GRID_TEXT_BLOCK) ||
        node.querySelector('a, button, code, img, math, svg'))) continue;
    // The same sanitizer removes every untrusted style, class and event attribute.
    // Only an exact, unique canonical text span authorizes reconstructing a static layout.
    const markup = copy.outerHTML;
    const safe = renderedMessage({ text: markup, chars: markup.length, truncated: false }, '', true);
    const panel = safe.firstElementChild;
    if (!panel || visibleWords(panel).join('\u0000') !== expected.join('\u0000')) continue;
    if (kind === 'grid') {
      // Every recorded cell, title and bordered box must survive sanitization before one shared
      // grid may stand in for the canonical span.
      const cards = [...panel.querySelectorAll(':scope > .markdown-dil-grid-item > .markdown-dil-bordered')];
      if (!panel.classList.contains('markdown-dil-grid') ||
          cards.length !== columns ||
          panel.querySelectorAll('.markdown-dil-title').length !== columns ||
          metricGridText([panel]) !== metricGridText(span) ||
          !metricFieldsMatch(span, panel)) continue;
      panel.classList.add('markdown-dil-grid-standalone', `markdown-dil-grid-columns-${columns}`);
    } else {
      panel.classList.add(kind === 'panel' ? 'markdown-dil-panel' : kind === 'steps' ? 'markdown-dil-steps' :
        kind === 'photo' ? 'markdown-dil-photo-row' : 'markdown-dil-card');
    }
    nodes[start]!.replaceWith(panel);
    for (let at = start + 1; at <= end; at++) nodes[at]!.remove();
  }
}

export function renderedMessage(html: StoredText | null | undefined, fallback: string, dilCard = false): HTMLElement {
  const box = el('div', 'msg');
  // Same reason as textBlock, for the markdown path — and it is the fallback rather than the
  // authority: an element below that carried its own direction keeps it.
  box.setAttribute('dir', 'auto');
  const safeFallback = fallback.slice(0, MAX_RENDERED_HTML_CHARS);
  // A capture the store had to cut is markup that stops mid-element — very often inside a
  // code block, whose wrapper chrome is far larger than the code in it — so it presents part
  // of the message and ends as an unclosed box. It is not a presentation of this message and
  // is not shown as one.
  if (!html || html.truncated || !html.text) {
    box.textContent = safeFallback;
    return box;
  }
  box.classList.add('rich');
  const template = document.createElement('template');
  // Parsing untrusted captured HTML constructs a second tree before sanitisation. Bound it
  // before innerHTML so a valid but huge recorded turn cannot freeze/OOM the renderer.
  template.innerHTML = html.text.slice(0, MAX_RENDERED_HTML_CHARS);
  const dilLayout = new Map<Element, string[]>();
  const staticImages = new Map<Element, string>();
  if (dilCard) {
    const components = new Set(['card', 'box', 'grid', 'grid-item', 'row', 'col', 'badge', 'divider', 'title', 'text', 'caption']);
    for (const img of template.content.querySelectorAll('img')) {
      const src = img.getAttribute('data-d-component') === 'svg'
        ? safeRecordedSvg(img.getAttribute('src') ?? '') : safeRecordedImage(img.getAttribute('src') ?? '');
      if (!src) continue;
      const placeholder = document.createElement('span');
      img.replaceWith(placeholder);
      staticImages.set(placeholder, src);
    }
    for (const node of template.content.querySelectorAll('[data-d-component]')) {
      const component = node.getAttribute('data-d-component') ?? '';
      if (component === 'icon' && node.tagName.toLowerCase() === 'svg') {
        // Only the recorded success icon has an app-owned, inert checkmark replacement.
        if (node.getAttribute('style')?.includes('--color-text-success')) {
          const check = document.createElement('span');
          check.textContent = '✓';
          node.replaceWith(check);
          dilLayout.set(check, ['markdown-dil-success-icon']);
        }
        else if (node.querySelector('path[d^="M12.707 18.707"]')) {
          const arrow = document.createElement('span');
          arrow.textContent = '↓';
          node.replaceWith(arrow);
          dilLayout.set(arrow, ['markdown-dil-down-icon']);
        }
        continue;
      }
      if (!components.has(component)) continue;
      const classes = [`markdown-dil-${component}`];
      if (node.hasAttribute('data-d-default-strong')) classes.push('markdown-dil-strong');
      if (component === 'row' && node.getAttribute('data-d-justify') === 'between') classes.push('markdown-dil-row-between');
      if (component === 'badge' && node.getAttribute('data-color') === 'success') classes.push('markdown-dil-success');
      if (component === 'box' && node.hasAttribute('data-d-has-border')) classes.push('markdown-dil-bordered');
      if (component === 'box' && node.getAttribute('data-d-align') === 'center') classes.push('markdown-dil-centered');
      if (component === 'text' && node.hasAttribute('data-d-text-align')) classes.push('markdown-dil-centered');
      dilLayout.set(node, classes);
    }
  }
  // Preserve user-facing native forms before the sanitizer intentionally removes active form
  // elements. These replacement nodes contain text only and undergo that same sanitizer.
  const prompts = nativePromptCards(template.content);
  for (const prompt of prompts) prompt.group.replaceWith(prompt.card);
  // The sanitizer keeps each allowed `pre` as the same node, so its language can wait beside it.
  const languages = new WeakMap<Element, string>();
  for (const pre of template.content.querySelectorAll('pre')) {
    const language = pre.querySelector('code')?.getAttribute('class')?.match(CODE_LANGUAGE)?.[1];
    if (language) languages.set(pre, language);
  }
  sanitizeHtmlTree(template.content, {
    allowedTags: RENDERED_TAGS,
    dropTags: DROP_RENDERED_TAGS,
    safeHref: safeRenderedHref,
    preserveDirection: true
  });
  for (const [node, classes] of dilLayout) {
    if (template.content.contains(node)) node.classList.add(...classes);
  }
  if (dilCard) for (const img of staticImages) {
    const [slot, src] = img;
    if (!template.content.contains(slot)) continue;
    const image = document.createElement('img');
    image.className = src.startsWith('data:') ? 'markdown-dil-svg' : 'markdown-dil-photo';
    image.src = src;
    image.alt = '';
    image.loading = 'lazy';
    image.referrerPolicy = 'no-referrer';
    // A missing/offline illustration is decorative: leave the canonical reply
    // readable rather than keeping an empty media column or a broken icon.
    image.addEventListener('error', () => {
      const photoColumn = image.closest('.markdown-dil-photo-row > .markdown-dil-box:first-child');
      if (photoColumn) photoColumn.remove();
      else image.remove();
    });
    slot.replaceWith(image);
  }
  // Only reapply our own presentation class, after the capture's untrusted classes are gone.
  for (const prompt of prompts) prompt.card.classList.add('native-prompt-readonly');
  box.append(template.content);
  const openLink = (event: MouseEvent): void => {
    if (event.type === 'auxclick' && event.button !== 1) return;
    const anchor = (event.target as Element | null)?.closest?.('a[href]');
    if (!anchor || !box.contains(anchor)) return;
    const href = safeRenderedHref(anchor.getAttribute('href') ?? '');
    event.preventDefault();
    if (!href) return;
    if (href.startsWith('#')) { document.getElementById(href.slice(1))?.scrollIntoView(); return; }
    // Electron deliberately denies arbitrary renderer navigation/window.open. A user
    // activation crosses the existing, independently validated main-process link API.
    void run(api.openLink(href));
  };
  box.addEventListener('click', openLink);
  box.addEventListener('auxclick', openLink);
  // Tables wrap to the transcript column. Extremely wide structural tables retain
  // their own horizontal scroll instead of widening/clipping the whole conversation.
  for (const table of box.querySelectorAll('table')) {
    const viewport = el('div', 'markdown-table');
    viewport.tabIndex = 0;
    viewport.setAttribute('role', 'region');
    ui(viewport, 'aria-label', () => t("Table"));
    table.replaceWith(viewport);
    viewport.append(table);
  }
  if (!box.textContent?.trim() && safeFallback) {
    box.classList.remove('rich');
    box.textContent = safeFallback;
  } else {
    // Captured provider toolbars are stripped above. Add app-owned controls only after
    // sanitizing and after the empty-capture fallback has been decided.
    for (const pre of box.querySelectorAll('pre')) {
      const value = pre.textContent ?? '';
      const language = languages.get(pre);
      const panel = el('div', 'markdown-code');
      // A long line scrolls sideways; a focusable region lets the keyboard reach the rest, as for tables.
      pre.tabIndex = 0;
      pre.setAttribute('role', 'region');
      ui(pre, 'aria-label', () => language ?? t('Code'));
      const header = el('div', 'tool-output-header');
      header.append(icon('i-terminal', 'ico'), el('strong', '', language ?? (() => t('Code'))));
      const copy = el('button', 'tool-copy', () => t('Copy')) as HTMLButtonElement;
      copy.type = 'button';
      copy.addEventListener('click', () => void (async () => {
        if (await run(api.writeClipboard(value))) ui(copy, 'textContent', () => t('Copied'));
        else toast(t('Could not copy text.'));
      })());
      // Long lines scroll by default, as ChatGPT draws them; Wrap folds this block's lines to the column.
      const wrap = el('button', 'tool-copy code-wrap', () => t('Wrap')) as HTMLButtonElement;
      wrap.type = 'button';
      wrap.setAttribute('aria-pressed', 'false');
      wrap.addEventListener('click', () => {
        wrap.setAttribute('aria-pressed', String(panel.classList.toggle('is-wrapped')));
      });
      const save = el('button', 'tool-copy code-save', () => t('Save')) as HTMLButtonElement;
      save.type = 'button';
      save.addEventListener('click', () => void (async () => {
        const name = `snippet.${CODE_EXTENSIONS.get(language?.toLowerCase() ?? '') ?? 'txt'}`;
        const result = await run(api.saveCode({ text: value, name }));
        if (result?.done === 'saved') toast(t('Saved {0}', [result.name]));
      })());
      header.append(copy, wrap, save);
      pre.replaceWith(panel);
      panel.append(header, pre);
    }
  }
  return box;
}

async function refreshApprovalScopeStrips(): Promise<void> {
  await Promise.all([...approvalScopeStrips].map(refresh => refresh()));
}

/**
 * ChatGPT's tool approval card, answered in the app (2.1.38, the maintainer's request).
 *
 * Shows the card's own words as the page reported them (plain text, never markup) and offers Deny
 * and Allow once for exactly that card; "always" is never offered. Where ChatGPT itself disabled
 * Allow once ("External app access is unavailable in this conversation"), only Deny is offered.
 * The click files one answer; the page presses the button only while it still shows that card, so
 * the panel then follows the outcome until the row turns into "answered".
 */
function approvalCardPanel(sessionId: string): HTMLElement {
  const panel = el('div', 'approval-card');
  panel.hidden = true;
  const words = el('div', 'approval-card-words');
  const actions = el('div', 'approval-card-actions');
  const status = el('p', 'approval-card-status');
  status.hidden = true;
  const deny = el('button', 'btn btn-solid', () => t('Deny')) as HTMLButtonElement;
  const allow = el('button', 'btn btn-solid is-primary', () => t('Allow once')) as HTMLButtonElement;
  // #2393: one more explicit choice. It answers Allow once for this card and for an identical card
  // in this chat later; the hint says exactly what that covers, and the strip below revokes it.
  const scope = el('button', 'btn btn-solid', () => t('Allow in this chat')) as HTMLButtonElement;
  const scopeHint = el('p', 'approval-card-status', () => t('Also answers Allow once for a later card with exactly these words in this chat, up to {0} times. It ends when you revoke it, after {1} idle minutes, or when the app closes.', [String(APPROVAL_SCOPE_MAX_USES), String(APPROVAL_SCOPE_IDLE_MS / 60_000)]));
  const scopeNo = el('p', 'approval-card-status', () => t('Allow in this chat is not offered here: this card hides part of its request or is too long to be read in full.'));
  deny.type = allow.type = scope.type = 'button';
  scopeHint.hidden = scopeNo.hidden = true;
  actions.append(deny, allow);
  panel.append(words, actions, scopeHint, scopeNo, status);
  let card: ApprovalCardView | null = null;
  const say = (text: () => string): void => { status.hidden = false; ui(status, 'textContent', text); };
  const show = (next: ApprovalCardView | null): void => {
    card = next;
    if (!next) { panel.hidden = true; return; }
    panel.hidden = false;
    words.replaceChildren(...next.lines.map((text, index) => el(index === 1 ? 'strong' : 'span', '', text)));
    const pending = next.answer !== null && next.answer.outcome === null;
    deny.disabled = pending;
    allow.disabled = pending || !next.allow;
    // Offered only for a card whose whole request the app shows; otherwise the button is not there at all.
    if (next.scopeOffer) actions.append(scope); else scope.remove();
    scopeHint.hidden = !next.scopeOffer;
    scope.disabled = pending;
    scopeNo.hidden = next.scopeOffer || !next.allow;
    const outcome = next.answer?.outcome;
    if (pending) say(() => t('Sending your answer to ChatGPT…'));
    else if (outcome === 'card_changed') say(() => t('ChatGPT showed a different card by then. Nothing was pressed; answer the new one.'));
    else if (outcome === 'unavailable') say(() => t('ChatGPT no longer offered that choice. Nothing was pressed.'));
    else if (outcome === 'expired') say(() => t('The chat’s page did not take your answer in time. Nothing was pressed; open it in the browser to answer there.'));
    else if (!next.allow) say(() => t('ChatGPT does not allow it in this chat. You can only deny it.'));
    else status.hidden = true;
  };
  const refresh = async (): Promise<ApprovalCardView | null> => {
    const reply = await api.approvalCard(sessionId);
    const next = reply.ok ? reply.data : null;
    if (panel.isConnected || next) show(next);
    return next;
  };
  const answer = async (choice: 'allow' | 'deny', wide = false): Promise<void> => {
    if (!card) return;
    deny.disabled = allow.disabled = scope.disabled = true;
    const reply = await api.answerApproval(sessionId, card.id, choice, wide ? 'chat' : undefined);
    if (!reply.ok || !reply.data.ok) {
      await refresh();
      if (!card || (reply.ok && !reply.data.ok && reply.data.error === 'card_changed'))
        say(() => t('ChatGPT showed a different card by then. Nothing was pressed; answer the new one.'));
      return;
    }
    say(() => t('Sending your answer to ChatGPT…'));
    if (wide) void refreshApprovalScopeStrips();
    // The page takes the answer on its next poll (every 2 s while the card stands).
    for (let attempt = 0; attempt < 40 && panel.isConnected; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const next = await refresh();
      if (!next || (next.answer && next.answer.outcome !== null)) return;
    }
  };
  deny.addEventListener('click', () => void answer('deny'));
  allow.addEventListener('click', () => void answer('allow'));
  scope.addEventListener('click', () => void answer('allow', true));
  void refresh();
  return panel;
}

/** Where focus goes when a strip that held it hides: an approval action still on screen, else the composer. */
function approvalFocusTarget(strip: HTMLElement): HTMLElement | null {
  const action = [...(strip.closest('.approval-wait-box') ?? document).querySelectorAll<HTMLButtonElement>('.approval-card button')]
    .find(button => !button.disabled && !button.hidden && !button.closest('[hidden]'));
  if (action) return action;
  const composer = document.getElementById('chatInput');
  return composer && !composer.closest('[hidden]') ? composer : null;
}

/** Strips on screen, so a grant or a revoke refreshes every one without waiting for the timer. */
const approvalScopeStrips = new Set<() => Promise<void>>();
/** How often a strip on screen asks again, so uses and an idle end show without a redraw. */
const APPROVAL_SCOPE_REFRESH_MS = 5_000;

/**
 * The chat's standing "Allow in this chat" choice with the one click that ends it (#2393). Hidden
 * while the chat has none. Asked when its row is drawn, after a grant or a revoke, and every few
 * seconds while it is on screen (uses count up and an idle scope ends without any row changing).
 */
function approvalScopeStrip(sessionId: string): HTMLElement {
  const strip = el('p', 'approval-card-status approval-scope');
  strip.hidden = true;
  const text = el('span', '');
  const revoke = el('button', 'btn', () => t('Revoke')) as HTMLButtonElement;
  revoke.type = 'button';
  strip.append(text, revoke);
  // A keyboard user who pressed Revoke (or whose strip ends by idle time while focused) must not lose
  // their place when the strip hides: focus goes to a remaining approval action or the composer.
  let revoking = false;
  const refresh = async (): Promise<void> => {
    const generation = selectionGeneration;
    const reply = await api.approvalScope(sessionId);
    const scope = reply.ok ? reply.data : null;
    // Read at the moment the strip hides: focus the user has since moved elsewhere stays there. After
    // Revoke the disabled button may have dropped focus to the page, which still counts as theirs.
    const active = document.activeElement;
    const held = !strip.hidden && (strip.contains(active) || (revoking && (!active || active === document.body)));
    // The marker outlives reads that still show the scope (the revoke may be in flight); it ends when
    // the strip hides, or when focus has gone to some other control.
    if (!scope || (active && active !== document.body && !strip.contains(active))) revoking = false;
    strip.hidden = !scope;
    if (scope) ui(text, 'textContent', () => t('Allow in this chat is on: cards with exactly the words you allowed are answered for you ({0} of {1} used).', [String(scope.uses), String(scope.max)]));
    else if (held) {
      // Only for the chat still on screen; another chat's strip must not pull focus away.
      if (sessionId === selectedId && generation === selectionGeneration) approvalFocusTarget(strip)?.focus();
    }
  };
  revoke.addEventListener('click', () => void (async () => {
    revoking = strip.contains(document.activeElement);
    revoke.disabled = true;
    await api.revokeApprovalScope(sessionId);
    revoke.disabled = false;
    await refreshApprovalScopeStrips();
    revoking = false;
  })());
  const current = (): Promise<void> => strip.isConnected ? refresh() : Promise.resolve();
  approvalScopeStrips.add(current);
  const tick = (): void => {
    // A strip the timeline redrew away stops asking.
    if (!strip.isConnected) { approvalScopeStrips.delete(current); return; }
    void refresh().finally(() => setTimeout(tick, APPROVAL_SCOPE_REFRESH_MS));
  };
  setTimeout(tick, APPROVAL_SCOPE_REFRESH_MS);
  void refresh();
  return strip;
}

/**
 * Tool calls the user has opened, by their durable call id.
 *
 * The timeline is redrawn from scratch whenever anything is recorded, and a fresh
 * `<details>` is closed. So opening a call to read its arguments and then having ChatGPT
 * make one more MCP call — which is to say, the normal case — silently collapsed what you
 * were reading, several times a minute. Remembering the open set outside the DOM is what
 * makes a redraw invisible; the ids are the recorder's own, so they survive the rebuild.
 *
 * Cleared when a different session is selected, not on every repaint: the whole point is
 * that a repaint must not be able to change what is open.
 */
const openTools = new Set<string>();

/**
 * The rows currently on screen, by timeline key, with the signature they were drawn from.
 *
 * A repaint rebuilds only the rows whose signature changed and reuses every other element
 * as it is. That is what keeps the scroll position honest: a row the user has opened keeps
 * its height and its place, so the pane does not lurch when ChatGPT records one more call —
 * and the rebuilt-from-scratch list, which made the whole pane re-lay out on every event,
 * is what made reading an open call impossible while a chat was working.
 */
const rowCache = new Map<string, { sig: string; row: HTMLElement }>();

/*
 * Sending and following, as ChatGPT, Claude and Codex do. A sent message rides to the top of the
 * view and its answer grows in the reserved space beneath it, so nothing moves while it streams;
 * an answer taller than the view is read from the top rather than chased. Scrolling by the reader
 * releases the hold, and a button brings them back to the end whenever content lies below.
 */
const SEND_TOP_GAP = 16, JUMP_DISTANCE = 150, SEND_GLIDE_MS = 700;
const USER_MESSAGE_KEY = 'message:user_message\u0000';
let sendAnchor: { key: string; inputId: string; messageId?: string; before: Set<string>; session: string | null; seen: boolean; smoothUntil: number } | null = null;
/** The reader scrolled away from a held message: they are reading, not following the end. */
let readingAfterSend = false;
/**
 * "Follow new output" (ui.followOutput, on unless switched off): the reader is at the end and has not
 * scrolled away from it. Only the reader's own scrolling changes this, never growth, so a busy turn
 * whose rows grow between repaints keeps following (2026-10-02: the view stopped short of the end
 * whenever much moved at once). Off keeps the send hold and the per-repaint end check.
 */
let readerAtEnd = true;
const followOutput = (): boolean => deps.state()?.config.ui.followOutput !== false;

function userMessageKeys(): Set<string> {
  const keys = new Set<string>();
  for (const row of $('timelineContent').querySelectorAll<HTMLElement>('[data-timeline-key]')) {
    if (row.dataset.timelineKey!.startsWith(USER_MESSAGE_KEY)) keys.add(row.dataset.timelineKey!);
  }
  return keys;
}

function scrollPane(pane: HTMLElement, top: number, smooth: boolean): void {
  if (typeof pane.scrollTo === 'function') pane.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
  else pane.scrollTop = top;
}

/** Keeps the sent message at the top of the view, reserving room below it for the answer. */
function holdSentMessage(): boolean {
  const anchor = sendAnchor;
  if (!anchor) return false;
  if (anchor.session !== selectedId) { sendAnchor = null; return false; }
  const pane = $('chatBody'), content = $('timelineContent');
  const rows = [...content.querySelectorAll<HTMLElement>('[data-timeline-key]')];
  let row = rows.find(node => node.dataset.timelineKey === anchor.key);
  // ChatGPT records the sent message under its own id, without the input id, and the pending row
  // leaves. Follow the recorded row: by the id the input learned, else as the user message that
  // was not in the chat when this one was sent.
  anchor.messageId ??= pendingComposerInputs.find(entry => entry.id === anchor.inputId)?.messageId;
  if (!row) {
    const key = anchor.messageId && `${USER_MESSAGE_KEY}${anchor.messageId}`;
    row = (key && rows.find(node => node.dataset.timelineKey === key)) ||
      rows.findLast(node => node.dataset.timelineKey!.startsWith(USER_MESSAGE_KEY) && !anchor.before.has(node.dataset.timelineKey!));
    if (row) anchor.key = row.dataset.timelineKey!;
  }
  if (!row || !row.getClientRects().length) return false;
  // The glide starts when the message appears, which for one queued behind a running turn is
  // well after it was sent.
  if (!anchor.seen) { anchor.seen = true; anchor.smoothUntil = Date.now() + SEND_GLIDE_MS; }
  // Measure where the row rests, not where its entrance animation has shifted it for now.
  const transform = getComputedStyle(row).transform;
  const shift = transform && transform !== 'none' && typeof DOMMatrixReadOnly === 'function' ? new DOMMatrixReadOnly(transform).m42 : 0;
  const top = Math.max(0, pane.scrollTop + row.getBoundingClientRect().top - shift - pane.getBoundingClientRect().top - SEND_TOP_GAP);
  // Size the reserve from the content alone, and never drop it first: removing it even for a
  // measurement shrinks the scroll range and the browser clamps the view mid-animation.
  const current = Number.parseFloat(content.style.getPropertyValue('--timeline-scroll-reserve')) || 0;
  const reserve = Math.max(0, Math.ceil(top + pane.clientHeight - (pane.scrollHeight - current)));
  if (reserve !== current) {
    if (reserve > 0) content.style.setProperty('--timeline-scroll-reserve', `${reserve}px`);
    else content.style.removeProperty('--timeline-scroll-reserve');
  }
  if (Math.abs(pane.scrollTop - top) > 0.5) scrollPane(pane, top, Date.now() < anchor.smoothUntil);
  paintJumpLatest();
  return true;
}

/** Distance from the view's bottom to the last real content, ignoring the reserved space. */
function distanceFromTail(): number {
  const pane = $('chatBody');
  const reserve = Number.parseFloat($('timelineContent').style.getPropertyValue('--timeline-scroll-reserve')) || 0;
  return pane.scrollHeight - reserve - pane.clientHeight - pane.scrollTop;
}

/**
 * The chat and Agents & automation share one scroll pane (#chatBody). Reading position, following,
 * the jump control and history paging belong to the chat alone, so they act only while it shows.
 */
function timelineShown(): boolean {
  return !$('timelineContent').hidden;
}

/** The chat's own scroll position while another view of the pane is shown. */
let timelineScrollTop: number | null = null;

function paintJumpLatest(): void {
  const jump = document.getElementById('jumpLatest');
  // A page of history ends before the chat does: even at its bottom, the end is not on screen.
  if (jump) jump.classList.toggle('is-shown', !!selectedId && timelineShown() && (distanceFromTail() > JUMP_DISTANCE || onHistoryPage()));
}

/** Whether the chat shows a page of history whose newer rows, and so its live end, are not loaded. */
function onHistoryPage(): boolean {
  const newest = events.reduce((latest, event) => Math.max(latest, event.seq), 0);
  return historyBefore !== null && selectedId !== null && detailCursor !== null && newest + 1 < detailCursor;
}

function jumpToLatest(): void {
  sendAnchor = null; readingAfterSend = false; readerAtEnd = true;
  // On a page of history (a search result opened there, or reading went far up), the end is not
  // loaded yet: open the chat at its end again instead of paging down to it one page at a time.
  if (onHistoryPage()) {
    historyBefore = null;
    detailFor = null;
    void loadDetail();
    return;
  }
  const pane = $('chatBody');
  $('timelineContent').style.removeProperty('--timeline-scroll-reserve');
  scrollPane(pane, pane.scrollHeight, true);
}

/**
 * Opens a chat at the message a search matched (#1117): when it is older than the loaded page, the
 * page around it, as scrolling up would load it. Centered and briefly marked; reading there is
 * history reading, so the chat no longer follows its end until the reader goes back down.
 */
async function revealSearchMatch(id: string, query: string): Promise<void> {
  const selection = selectionGeneration;
  const location = await run(api.locateSearchMatch(id, query));
  if (!location || selection !== selectionGeneration || selectedId !== id) return;
  await revealChatLocation(id, location);
}

/** The loaded timeline row of one recorded message, by the key the timeline gives that message. */
type ChatLocation = SessionSearchLocation | { callId: string; position: number };
function rowForLocation(location: ChatLocation): HTMLElement | null {
  const event = 'callId' in location
    ? events.find(candidate => candidate.kind === 'tool_call' && candidate.call.callId === location.callId)
    : events.find(candidate => candidate.seq === location.seq) ?? (location.messageId === null ? undefined
      : events.find(candidate => candidate.kind === location.kind && 'messageId' in candidate && candidate.messageId === location.messageId));
  if (!event) return null;
  const key = itemKey({ kind: 'event', event });
  return [...$('timeline').querySelectorAll<HTMLElement>('[data-timeline-key]')].find(row => row.dataset.timelineKey === key) ?? null;
}

/** Scrolls the open chat to one recorded message, loading the history page around it when needed. */
async function revealChatLocation(id: string, location: ChatLocation): Promise<void> {
  const selection = selectionGeneration;
  const current = (): boolean => selection === selectionGeneration && selectedId === id;
  if (!current()) return;
  // The chat's own first page, and the fill that follows it, settle first.
  for (const deadline = Date.now() + 5000; detailFor !== id || historyLoading || historyDemand !== null;) {
    if (Date.now() > deadline || !current()) return;
    await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
  }
  if ('callId' in location && agentFilter !== null) {
    agentFilter = null;
    recall = null;
    paintDetail(false);
  }
  const rowFor = (): HTMLElement | null => rowForLocation(location);
  let row = rowFor();
  if (!row) {
    // Marked as history before the read, so a live update meanwhile cannot land in this page.
    const boundary = location.position + Math.ceil(TIMELINE_BATCH_SIZE / 2);
    events = [];
    historyStart = null;
    historyBefore = boundary;
    const loaded = await loadDetail(true, boundary);
    if (!current()) return;
    // A failed read leaves nothing to show: open the chat at its end instead.
    if (!loaded || !events.length) { historyBefore = null; detailFor = null; void loadDetail(); return; }
    row = rowFor();
  }
  if (!row) {
    if ('callId' in location) toast(t('Recorded edit is unavailable.'));
    return;
  }
  if ('callId' in location) {
    for (let parent = row.parentElement; parent && parent.id !== 'timeline'; parent = parent.parentElement)
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    row.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true });
  }
  readTimeline();
  row.scrollIntoView({ block: 'center' });
  row.classList.remove('is-search-hit');
  void row.offsetWidth;
  row.classList.add('is-search-hit');
  window.setTimeout(() => row.classList.remove('is-search-hit'), 2600);
}

/** Explicit history inspection releases the same follow/send hold as reading upwards. */
function readTimeline(): void {
  readerAtEnd = false; sendAnchor = null; readingAfterSend = true;
}

/** The message the last Alt+↑/↓ went to, in the chat it was in; the next jump goes on from it while it is in view. */
let lastOwnJump: { key: string; selection: number } | null = null;

/** #1884: Alt+↑ / Alt+↓ goes to your previous / next message, marked as a search result is (message-jumps.ts). */
function jumpOwnMessage(direction: -1 | 1): void {
  const rows = [...$('timeline').querySelectorAll<HTMLElement>('[data-timeline-key]')].filter(row => row.querySelector('.said.is-user'));
  const pane = $('chatBody');
  const view = pane.getBoundingClientRect();
  const last = lastOwnJump?.selection === selectionGeneration ? rows.findIndex(row => row.dataset.timelineKey === lastOwnJump!.key) : -1;
  const at = nextOwnMessage(rows.map(row => row.getBoundingClientRect().top), view.top, view.bottom, direction, last);
  if (at < 0) {
    // None earlier on the loaded page: its top, and the page before it, as reading up loads it. A pane
    // already at its top fires no scroll event, so the older page is asked for here.
    if (direction < 0) { readTimeline(); pane.scrollTop = 0; requestHistory(-1); }
    // None later on a page of history: its end, and the page after it, as reading down loads it.
    else if (historyBefore !== null) { readTimeline(); pane.scrollTop = pane.scrollHeight; requestHistory(1); }
    return;
  }
  readTimeline();
  const row = rows[at]!;
  lastOwnJump = { key: row.dataset.timelineKey ?? '', selection: selectionGeneration };
  // A screen reader hears the message gone to; the focus stays where it is (CodeRabbit on #1889).
  const announce = $('recallAnnounce');
  announce.textContent = '';
  // The message's own text, without its label or attachment names; a message of attachments only says so.
  const said = (row.querySelector('.said.is-user .user-message-text')?.textContent ?? '').replace(/\s+/g, ' ').trim();
  announce.textContent = said ? said.slice(0, 300) : t('User attachment');
  row.scrollIntoView({ block: 'start' });
  row.classList.remove('is-search-hit');
  void row.offsetWidth;
  row.classList.add('is-search-hit');
  window.setTimeout(() => row.classList.remove('is-search-hit'), 2600);
}

function roundWorkers(ids: string[], button = el('button', 'activity-workers') as HTMLButtonElement): HTMLButtonElement {
  button.type = 'button';
  button.hidden = ids.length === 0;
  const label = () => tn('{0} sub-agent in this round', '{0} sub-agents in this round', ids.length);
  ui(button, 'title', label);
  ui(button, 'aria-label', label);
  // One pill whatever the count, in the same family as the round's action count beside it.
  if (!button.childElementCount) button.append(icon('i-agents'), el('span'));
  button.lastElementChild!.textContent = String(ids.length);
  const owner = selectedId, epoch = selectionGeneration;
  button.onclick = event => {
    event.preventDefault(); event.stopPropagation();
    if (selectedId !== owner || selectionGeneration !== epoch || !button.isConnected) return;
    const current = ids.filter(id => sessions.some(worker => worker.id === id &&
      worker.origin?.kind === 'worker' && worker.origin.fromSessionId === owner));
    if (!current.length) return;
    readTimeline();
    // From the keyboard (a click with no pointer detail), focus follows to the round's first worker;
    // a mouse click leaves it, so the row settles plain after its glow instead of keeping a ring.
    agentPanel?.showWorkers(current, event.detail === 0);
    paintJumpLatest();
  };
  return button;
}

function forgetTimelineRows(): void {
  openTools.clear();
  rowCache.clear();
}

/** Line deltas split so removed lines read in red; any other metric stays one text node. */
function toolMetric(value: string, className = 'metric'): HTMLElement {
  const metric = el('span', className);
  const delta = /^(~?)(\+\d+)?(?:\s+)?([−-]\d+)?$/.exec(value);
  if (!delta || (!delta[2] && !delta[3])) {
    // Recorded in English ("✓ 2.1s", "✕ exit 1"); shown in the person's language (tool-titles.ts).
    ui(metric, 'textContent', () => localToolMetric(value));
    return metric;
  }
  if (delta[1]) metric.append(delta[1]);
  if (delta[2]) metric.append(el('span', 'metric-added', delta[2]));
  if (delta[3]) {
    if (delta[2]) metric.append(' ');
    metric.append(el('span', 'metric-removed', delta[3]));
  }
  return metric;
}

function toolBody(event: Extract<SessionEvent, { kind: 'tool_call' }>, context?: { id: string; current: () => boolean }): HTMLElement {
  const { call } = event;
  const summary = toolCallSummary(call);
  const box = document.createElement('details');
  box.className = `tool tone-${call.summary.tone}`;
  box.dataset.outcome = call.outcome;
  if (call.changes?.length || ['exec_command', 'write_stdin', 'apply_patch'].includes(call.tool)) box.classList.add('is-artifact');
  box.open = openTools.has(call.callId);
  box.addEventListener('toggle', () => {
    if (box.open) openTools.add(call.callId);
    else openTools.delete(call.callId);
  });

  const head = document.createElement('summary');
  head.append(icon(KIND_ICON[call.summary.kind] ?? 'i-bolt', 'ico tool-ico'));
  if (call.tool === 'exec_command' || call.tool === 'write_stdin') head.append(el('span', 'tool-tag is-shell', 'shell'));
  else if (call.changes?.length || call.tool === 'apply_patch') head.append(el('span', 'tool-tag is-diff', 'diff'));
  head.append(el('b', '', () => localToolTitle(call.summary.title)));
  // The recorded title, for logic that compares it (routine folding); the shown one is translated.
  head.dataset.recordedTitle = call.summary.title;
  const detail = call.summary.detail;
  if (detail) head.append(el('em', '', () => localToolDetail(detail)));
  if (call.changes?.length) {
    const added = call.changes.reduce((total, change) => total + change.added, 0);
    const removed = call.changes.reduce((total, change) => total + change.removed, 0);
    const approximate = call.changes.some(change => change.approximate);
    const count = toolMetric(`+${added} −${removed}`, 'tool-change-count');
    if (approximate) count.append(el('span', '', () => t(' (approx.)')));
    // When the outcome metric on the right is already a line delta ("+39", "+2 −13", "~−7"),
    // a second count beside the title only repeats it, whatever its exact formatting.
    const deltaMetric = /^~?(?:\+\d+)?\s*(?:[−-]\d+)?$/.test(summary.metric ?? '') && /\d/.test(summary.metric ?? '');
    if (!deltaMetric) head.append(count);
  }
  if (summary.metric) head.append(toolMetric(summary.metric));
  const project = context ? null : selectedLocalProject();
  const sessionId = context ? null : selectedId;
  const reviewIndices = call.outcome === 'ok' ? (call.changes ?? []).flatMap((change, index) =>
    change.reviewAssetId ? [index] : []).slice(0, 32) : [];
  const unavailable = call.outcome === 'ok' ? (call.changes ?? []).filter(change => change.reviewUnavailable) : [];
  if (project && sessionId && !reviewIndices.length && unavailable.length) {
    // Say why there is nothing to review instead of leaving the row without an action.
    const missing = el('button', 'tool-open-diff is-unavailable') as HTMLButtonElement;
    missing.type = 'button'; missing.setAttribute('aria-disabled', 'true');
    missing.addEventListener('click', click => { click.preventDefault(); click.stopPropagation(); });
    missing.append(icon('i-git-diff'));
    const reason = () => unavailable.some(change => change.reviewUnavailable === 'too-large')
      ? t('Diff unavailable: this edit was too large to keep') : t('Diff unavailable: this edit was not kept');
    ui(missing, 'title', reason);
    ui(missing, 'aria-label', reason);
    head.append(missing);
  }
  if (project && sessionId && reviewIndices.length) {
    const review = el('button', 'tool-open-diff') as HTMLButtonElement;
    review.type = 'button';
    review.append(icon('i-git-diff'));
    const total = reviewIndices.length + unavailable.length;
    const label = () => unavailable.length ? tn('Review this edit ({0} of {1} file)', 'Review this edit ({0} of {1} files)', total, [reviewIndices.length, total]) : t('Review this edit');
    ui(review, 'title', label);
    ui(review, 'aria-label', label);
    review.addEventListener('click', click => {
      click.preventDefault();
      click.stopPropagation();
      if (selectedId !== sessionId || selectedLocalProject()?.id !== project.id) return;
      void reviewPanel?.openReview(project.id, sessionId, call.callId, reviewIndices).then(opened => {
        if (!opened) toast(t('Recorded edit is unavailable.'));
      });
    });
    head.append(review);
  }
  box.append(head);

  // A step handed to the person (#1695): the card is the row's content, always shown. Its state
  // comes from the chat's steps (controls), so it updates in place when the person answers.
  // Only in the selected chat's own timeline: the worker inspector (`context`) has no step list for
  // that worker, so there the call keeps its normal, readable tool output (CodeRabbit on #2049).
  const requestId = !context && call.tool === 'ask_user_to_run' && call.outcome === 'ok' ? USER_REQUEST_ID.exec(call.result.text)?.[0] : undefined;
  if (requestId) {
    box.classList.add('is-user-request');
    box.open = true;
    const slot = el('div', 'user-request-slot');
    slot.dataset.requestId = requestId;
    box.append(slot);
    paintUserRequestSlot(slot);
    return box;
  }

  // Collapsed calls only need their headline. Large recorded results must not
  // consume layout/DOM work, or evict surrounding prose, before they are opened.
  let populated = false;
  const populate = () => {
    if (populated || !box.open) return;
    populated = true;
    appendToolOutput(box, event, context);
  };
  box.addEventListener('toggle', populate);
  populate();
  return box;
}

/** A batch is storage work, not a wheel detent. Fill the requested visible edge
 * through hidden events/collapsed activity, yielding between bounded IPC reads. */
function requestHistory(direction: number, opening = false): void {
  if (!selectedId || detailFor !== selectedId || !direction || !timelineShown()) return;
  historyDemand = { sessionId: selectedId, selection: selectionGeneration, direction, opening };
  void fillTimelineHistory();
}

async function fillTimelineHistory(): Promise<void> {
  if (historyLoading) return;
  historyLoading = true;
  let filledOpening = false;
  try {
    while (historyDemand) {
      const demand = historyDemand;
      if (demand.sessionId !== selectedId || demand.selection !== selectionGeneration || detailFor !== selectedId) {
        historyDemand = null;
        break;
      }
      const pane = $('chatBody'), timeline = $('timelineContent');
      const buffer = Math.min(480, Math.max(160, pane.clientHeight / 2));
      const reserve = Number.parseFloat(timeline.style.getPropertyValue('--timeline-scroll-reserve')) || 0;
      const nearEdge = demand.opening
        ? timeline.getBoundingClientRect().height - reserve < pane.clientHeight + buffer
        : demand.direction < 0 ? pane.scrollTop <= buffer
          : pane.scrollHeight - reserve - pane.clientHeight - pane.scrollTop <= buffer;
      if (pane.clientHeight <= 0 || !nearEdge || (demand.direction > 0 && historyBefore === null)) {
        historyDemand = null;
        break;
      }
      const cursor = demand.direction < 0
        ? events.reduce((oldest, event) => Math.min(oldest, residenceOf(event)), Infinity)
        : events.reduce((newest, event) => Math.max(newest, residenceOf(event)), 0);
      if (!Number.isFinite(cursor) || (demand.direction < 0 && (cursor <= 1 || cursor === historyStart))) {
        historyDemand = null;
        break;
      }
      const loaded = await loadDetail(true, demand.direction < 0 ? cursor : undefined, demand.direction > 0 ? cursor : undefined);
      if (demand.sessionId !== selectedId || demand.selection !== selectionGeneration || detailFor !== selectedId) continue;
      if (!loaded) { if (demand === historyDemand) historyDemand = null; continue; }
      const next = demand.direction < 0
        ? events.reduce((oldest, event) => Math.min(oldest, residenceOf(event)), Infinity)
        : events.reduce((newest, event) => Math.max(newest, residenceOf(event)), 0);
      if (demand === historyDemand && demand.opening) {
        // Filling a newly selected tail has not navigated away from live work.
        // User input replaces the demand and owns its position from then on.
        historyBefore = null;
        timeline.style.removeProperty('--timeline-scroll-reserve');
        pane.scrollTop = pane.scrollHeight;
        filledOpening = true;
      }
      if (next === cursor) {
        if (demand.direction < 0) historyStart = cursor;
        if (demand === historyDemand) historyDemand = null;
      }
      await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
    }
  } finally {
    historyLoading = false;
    const refresh = filledOpening || historyRefreshPending;
    historyRefreshPending = false;
    if (historyDemand) void fillTimelineHistory();
    else if (refresh && historyBefore === null) void loadDetail();
  }
}

function appendToolOutput(box: HTMLDetailsElement, { call }: Extract<SessionEvent, { kind: 'tool_call' }>,
  context?: { id: string; current: () => boolean }): void {
  const raw = el('div', 'raw');
  const appendText = (label: () => string, value: string, truncated: boolean, chars: number) => {
    const panel = el('div', 'tool-output');
    const header = el('div', 'tool-output-header');
    header.append(icon(KIND_ICON[call.summary.kind] ?? 'i-terminal', 'ico'), el('strong', '', label));
    const copy = el('button', 'tool-copy', () => t('Copy')) as HTMLButtonElement;
    copy.type = 'button';
    copy.addEventListener('click', () => void (async () => {
      if (await run(api.writeClipboard(value))) ui(copy, 'textContent', () => t('Copied'));
      else toast(t('Could not copy text.'));
    })());
    header.append(copy);
    panel.append(header, textBlock('pre', value, truncated, chars));
    raw.append(panel);
  };
  const facts = el('p', 'raw-facts');
  ui(facts, 'textContent', () => `${call.tool} · ${call.outcome} · ${Math.round(call.durationMs)} ms · ` +
    t("placed by {0}", [ATTRIBUTION_LABELS[call.attribution] ?? call.attribution]));
  raw.append(facts);

  const ownerId = context?.id ?? selectedId, generation = selectionGeneration;
  const current = () => context ? context.current() : ownerId === selectedId && generation === selectionGeneration;
  if (call.outcome === 'ok' && call.changes?.length && ownerId) {
    raw.append(renderEditCards(call, ownerId, current));
  } else if (call.changes && call.changes.length > 0) {
    const changes = el('ul', 'changes');
    for (const change of call.changes) {
      const li = el('li');
      li.append(el('code', '', change.path));
      const counts = toolMetric(`+${change.added} −${change.removed}`);
      if (change.approximate) counts.append(t(" (approx.)"));
      li.append(counts);
      changes.append(li);
    }
    raw.append(changes);
  }

  appendText(() => `${t('Arguments')} · ${call.tool}`, call.args.text, call.args.truncated, call.args.chars);
  const images = call.assets?.filter(asset => ['image/png', 'image/jpeg', 'image/webp'].includes(asset.mimeType)) ?? [];
  const readable = toolResultText(call.result.text, call.result.truncated, images.length > 0);
  if (readable) appendText(() => `${t('Result')} · ${call.tool} · ${Math.round(call.durationMs)} ms`, readable, call.result.truncated && images.length === 0, call.result.chars);
  // Older recordings did not retain the reason an image asset was omitted. Explain
  // the missing local preview without inferring a historical provider receipt.
  if (call.tool === 'view_image' && call.outcome === 'ok' && images.length === 0) {
    raw.append(el('p', 'meta', () => t("No image preview was retained in this recording.")));
  }
  if (images.length && (context?.id || selectedId)) {
    const id = context?.id ?? selectedId!, generation = selectionGeneration;
    const attachments = el('div', 'tool-images');
    let loaded = false;
    const load = async () => {
      if (!box.open || loaded) return;
      loaded = true;
      for (const asset of images) {
        const data = await run(api.getSessionImage(id, asset.id));
        if (context ? !context.current() : id !== selectedId || generation !== selectionGeneration) return;
        if (!data) { attachments.append(el('p', 'meta', () => t("Image unavailable"))); continue; }
        const image = document.createElement('img');
        image.src = data; image.alt = t("{0} result", [call.tool]); image.loading = 'lazy';
        image.style.cssText = 'display:block;max-width:100%;max-height:600px;object-fit:contain;margin:8px 0';
        attachments.append(image);
      }
    };
    box.addEventListener('toggle', () => void load());
    raw.append(attachments);
    void load();
  }
  if (call.result.assetId) raw.append(el('p', 'raw-facts', () => t("Full recorded response: {0}", [call.result.assetId])));

  for (const asset of call.assets ?? []) {
    raw.append(el('p', 'raw-facts', () => t("asset {0} · {1} · {2} bytes", [asset.id, asset.mimeType, compactNumber(asset.bytes)])));
  }

  box.append(raw);
}

function hasLaterModelActivity(time: number): boolean {
  return events.some(event => event.time > time && ['assistant_message', 'native_image', 'tool_call', 'page_tool', 'agent_message'].includes(event.kind));
}

function paintInputReceipt(row: HTMLElement, item: ReturnType<typeof timelineItems>[number]): void {
  if (item.kind !== 'event' || item.event.kind !== 'user_message') return;
  const receipt = row.querySelector<HTMLElement>('.input-receipt');
  if (!receipt) return;
  receipt.hidden = hasLaterModelActivity(item.event.time);
  receipt.parentElement?.classList.toggle('has-input-receipt', !receipt.hidden);
}

/** Shows when one of your questions steered a running turn so its branch stays legible in history. */
function paintSteerOrigin(row: HTMLElement, steered: boolean): void {
  row.classList.toggle('is-steered', steered);
  const box = row.querySelector<HTMLElement>('.said.is-user');
  if (!box) return;
  const existing = box.querySelector<HTMLElement>('.said-origin.is-steer');
  if (!steered) {
    existing?.remove();
    return;
  }
  if (existing) return;
  const origin = el('span', 'said-origin is-steer');
  origin.append(icon('i-bolt'), el('span', '', () => t("Steered active turn")));
  const anchor = box.querySelector('.message-attachments, .user-message-text, .message-edited, .message-reaction, .input-receipt');
  if (anchor) box.insertBefore(origin, anchor);
  else box.append(origin);
}

/** The exact outbox input retains preview bytes until optional history storage succeeds. */
function retainedInputImages(event: Extract<SessionEvent, { kind: 'user_message' }>, sessionId: string | null): InputImage[] {
  if (!sessionId || !event.inputId) return [];
  const root = pendingComposerInputs.find(entry => entry.id === event.inputId &&
    (entry.sessionId ?? entry.deliveredSessionId) === sessionId &&
    (entry.messageId ? entry.messageId === event.messageId : event.messageId === `input:${entry.id}`));
  if (!root) return [];
  const companion = root.companionInputId ? pendingComposerInputs.find(entry => entry.id === root.companionInputId &&
    (entry.sessionId ?? entry.deliveredSessionId) === sessionId && entry.messageId === root.messageId) : undefined;
  // Match combinedInput's canonical image order for asset-index fallback.
  return [...root.images ?? [], ...companion?.images ?? [], ...root.toolImages ?? []].slice(0, MAX_INPUT_IMAGES);
}

function paintMessageReaction(box: HTMLElement, value: unknown): void {
  const reaction = messageReaction(value);
  const existing = box.querySelector<HTMLElement>('.message-reaction');
  if (!reaction) { existing?.remove(); return; }
  if (existing?.textContent === reaction) return;
  const badge = existing ?? el('span', 'message-reaction');
  badge.textContent = reaction;
  badge.setAttribute('role', 'img');
  ui(badge, 'aria-label', () => t("ChatGPT reacted with {0}", [reaction]));
  if (!existing) box.append(badge);
}

/** The approval row in the interface language. Literal `t()` calls keep the catalog audit able to see each key. */
function approvalRowText(text: string): string {
  // The recorded English stays as it was written; since 2.1.38 the row offers the answer itself.
  if (text === APPROVAL_WAITING_TEXT) return t('ChatGPT is waiting for you to allow or deny a tool call in this chat. Nothing continues until you answer it, here or in the browser.');
  if (text === APPROVAL_ANSWERED_TEXT) return t('The tool approval ChatGPT asked for in this chat was answered.');
  return text;
}

function repairRowText(text: string): string {
  return text === APPROVAL_REPAIR_DEFERRED_TEXT
    ? t('Reload was deferred because ChatGPT showed a tool approval card.') : text;
}

/** A strict-trust notice in the interface language; older wordings stay as recorded. Literal keys for the catalog audit. */
function trustNoticeText(text: string): string {
  if (text === UNTRUSTED_NOTICE) return t("A tool call from an untrusted chat was refused. To allow it, open this chat's ⋯ menu in the sidebar (or right-click its row) and choose Trust chat.");
  if (text === UNTRUSTED_WORKER_NOTICE) return t("A tool call from a worker whose main chat is not currently allowed was refused. Open that main chat's ⋯ menu in the sidebar and choose Trust chat if it is untrusted, or Release chat if it is blocked.");
  if (text === UNPROVEN_WORKER_NOTICE) return t("A tool call from an app-created worker was refused because the main chat that started it is not proven yet. Return to that main chat in the sidebar; once its row is there, open its ⋯ menu and choose Trust chat, or Release chat if it is blocked, then retry after the worker is attached or recovered there.");
  return text;
}

type ErrorIndex = Parameters<typeof chatErrorPresentation>[3];
function eventBody(event: SessionEvent, context?: { id: string; current: () => boolean; history: readonly SessionEvent[] },
  errors?: ErrorIndex): HTMLElement {
  switch (event.kind) {
    case 'session_start':
      return el('p', 'meta', () => t("Session started — {0}", [event.title]));
    case 'user_message': {
      const box = el('div', 'said is-user');
      box.classList.add('has-reaction-slot');
      box.append(el('b', '', () => t("You")));
      const attachments = el('div', 'message-attachments');
      if (event.attachments?.length) attachments.append(...event.attachments.map(file => attachmentCard(file)));
      const assets = event.assets?.filter(asset => asset.mimeType === 'image/webp').slice(0, MAX_INPUT_IMAGES) ?? [];
      const retained = retainedInputImages(event, context?.id ?? selectedId);
      const preview = (data: string, retainedOnly = false, slot?: HTMLElement) => {
        const image = document.createElement('img');
        image.src = data; image.alt = t("User attachment"); image.loading = 'lazy';
        const frame = slot ?? el('div', 'user-image-slot');
        frame.replaceChildren(image);
        if (!slot) attachments.append(frame);
        if (retainedOnly) {
          const notice = el('span', 'retained-image-notice', () => t("Not saved to history"));
          ui(notice, 'title', () => t("Image preview retained with this delivery; not yet saved to history."));
          frame.append(notice);
        }
      };
      // History selection measures the viewport before IPC completes. Reserve each saved
      // image's final footprint now; loading, pixels and failure all occupy the same slot.
      const slots = assets.map(() => {
        const slot = el('div', 'user-image-slot');
        slot.append(el('span', 'meta', () => t("Image preview is loading")));
        attachments.append(slot);
        return slot;
      });
      // #1826: a scheduled run keeps saying so once sent, as its queue row did.
      if (event.scheduled) box.append(el('span', 'said-origin', () => scheduledLabel(event)));
      else if (event.via === 'telegram') box.append(el('span', 'said-origin', () => t('From Telegram')));
      if (event.attachments?.length || assets.length || retained.length) box.append(attachments);
      if (!assets.length) for (const image of retained) preview(image.dataUrl, true);
      // Native ChatGPT can prepend a blank paragraph. Ignore it only when a
      // complete instruction frame validates; keep the authored suffix exact.
      const userText = event.authoredText ?? userPromptText(event.message.text.trimStart()) ?? event.message.text;
      if (userText) box.append(textBlock('msg user-message-text', userText, event.authoredText === undefined && event.message.truncated, event.authoredText?.length ?? event.message.chars));
      // Edit & resubmit (#365): a later version of one of your questions; the earlier one folds below.
      if (event.replaces) box.append(el('span', 'message-edited', () => t('Edited version')));
      paintMessageReaction(box, event.reaction);
      if (event.inputDelivery) {
        box.classList.add('has-input-receipt');
        const receipt = el('span', 'input-receipt');
        const label = event.inputDelivery === 'offered' ? t("Sent to the active turn · awaiting receipt") : t("Delivery confirmed");
        receipt.title = label; receipt.setAttribute('aria-label', label);
        receipt.append(icon(event.inputDelivery === 'offered' ? 'i-clock' : 'i-check'));
        box.append(receipt);
      }
      if (assets.length && (context?.id || selectedId)) {
        const id = context?.id ?? selectedId!, generation = selectionGeneration;
        void (async () => {
          for (const [index, asset] of assets.entries()) {
            const data = await run(api.getSessionImage(id, asset.id));
            if (context ? !context.current() : id !== selectedId || generation !== selectionGeneration) return;
            const slot = slots[index]!;
            if (data) preview(data, false, slot);
            else if (retained[index]) preview(retained[index]!.dataUrl, true, slot);
            else slot.replaceChildren(el('span', 'meta', () => t("Image unavailable")));
          }
        })();
      }
      return box;
    }
    case 'assistant_message': {
      const box = el('div', 'said');
      box.append(el('b', '', () => event.final ? 'ChatGPT' : t("ChatGPT (partial)")));
      box.append(renderedMarkdown(event.message.text, event.renderedHtml, event.references));
      return box;
    }
    case 'native_image': {
      const box = el('div', 'said native-image');
      box.append(el('b', '', () => t("ChatGPT generated image")));
      const frame = el('div', 'generated-image-frame');
      const width = event.width ?? event.previewWidth ?? 1;
      const height = event.height ?? event.previewHeight ?? 1;
      frame.style.aspectRatio = `${Math.max(1, width)} / ${Math.max(1, height)}`;
      const id = context?.id ?? selectedId;
      const unavailable = () => {
        frame.classList.toggle('is-unavailable', event.previewStatus !== 'pending');
        frame.replaceChildren(el('p', 'meta', () => {
        if (event.previewStatus === 'pending') return t("Image preview is loading");
        if (event.previewError === 'removed') return t("Image removed from local storage");
        if (event.previewError === 'session_quota') return t("Image preview unavailable — this chat reached its 192 MB storage limit");
        if (event.previewError === 'quota') return t("Image preview unavailable — recording storage is full");
        if (event.previewError === 'oversized') return t("Image preview unavailable — image exceeds the recording limit");
        return t("Image preview unavailable");
        }));
        // Freeing storage helps when global storage is full, a session hit its 192 MB cap, or an image was removed.
        if (event.previewStatus !== 'pending' && (event.previewError === 'quota' || event.previewError === 'session_quota' || event.previewError === 'removed')) frame.append(imageStorageButton(id ?? undefined));
      };
      if (event.asset) frame.append(el('p', 'meta', () => t("Image preview is loading")));
      else unavailable();
      box.append(frame);
      if (event.asset && id) {
        const generation = selectionGeneration;
        void (async () => {
          const data = await run(api.getSessionImage(id, event.asset!.id));
          if (context ? !context.current() : id !== selectedId || generation !== selectionGeneration) return;
          if (!data) {
            const pane = context ? box.closest<HTMLElement>('.agent-panel-body') : $('chatBody');
            const timeline = context ? pane : $('timelineContent');
            const restore = pane && timeline && box.isConnected ? preserveTimelineViewport(pane, timeline) : () => {};
            unavailable(); restore();
            return;
          }
          const image = document.createElement('img');
          image.src = data;
          image.alt = t("ChatGPT generated image");
          frame.replaceChildren(image);
        })();
      }
      return box;
    }
    case 'progress': {
      if (event.source === 'app' && event.progressId?.startsWith('goal-helper-stop:') &&
          event.message.text === goalErrorMessage('goal_helper_stop_unverified')) {
        return el('p', 'meta is-progress', () => t(goalErrorMessage('goal_helper_stop_unverified')));
      }
      if (event.progressId?.startsWith(STRICT_REFUSAL_PROGRESS_PREFIX)) return el('p', 'meta is-progress', () => trustNoticeText(event.message.text));
      if (event.source === 'app' && event.progressId?.startsWith('browser-repair:')) return el('p', 'meta is-progress', () => repairRowText(event.message.text));
      if (!event.progressId?.startsWith(APPROVAL_PROGRESS_PREFIX)) return el('p', 'meta is-progress', event.message.text);
      // ChatGPT's own tool approval card stands in this chat's page (approval-wait.ts). The app
      // writes the English source; only the user can answer the card, so the row opens the page.
      // A later episode's row takes over: an app restart or a lost page starts a new one while the
      // earlier row still says waiting (VM, 2026-10-20: three live cards for one). That row was never
      // answered here, so it reads as past, without buttons.
      const newer = (context?.history ?? events).some(other =>
        other.kind === 'progress' && other.seq > event.seq && other.progressId !== event.progressId && !!other.progressId?.startsWith(APPROVAL_PROGRESS_PREFIX));
      const later = event.message.text === APPROVAL_WAITING_TEXT && newer;
      const waiting = event.message.text === APPROVAL_WAITING_TEXT && !later;
      const line = el('p', `meta is-progress thinking-line approval-wait${waiting ? ' is-waiting' : ''}`);
      line.append(icon(waiting || later ? 'i-lock' : 'i-check-circle', 'ico thinking-ico'),
        el('span', '', () => later ? t('ChatGPT asked for a tool approval in this chat.') : approvalRowText(event.message.text)));
      const owner = context?.id ?? selectedId;
      if (waiting && owner) {
        const open = el('button', 'btn') as HTMLButtonElement;
        open.type = 'button';
        open.append(icon('i-out'), el('span', '', () => t('Open in browser')));
        open.addEventListener('click', () => void run(api.openSessionChat(owner)));
        line.append(open);
        const box = el('div', 'approval-wait-box');
        box.append(line, approvalCardPanel(owner), approvalScopeStrip(owner));
        return box;
      }
      // The standing choice belongs to the chat, so only the latest approval row, answered or not, shows it.
      if (owner && !newer) {
        const box = el('div', 'approval-wait-box');
        box.append(line, approvalScopeStrip(owner));
        return box;
      }
      return line;
    }
    case 'page_tool': {
      const line = el('p', 'meta is-progress thinking-line');
      line.append(icon('i-globe', 'ico thinking-ico'), el('span', '', event.label));
      return line;
    }
    case 'turn_start':
      return el('p', 'meta', () => event.detail ? t("Turn reopened — {0}", [event.detail]) : t("Turn started"));
    case 'turn_end': {
      if (stoppedTurnEnd(event, context?.history ?? events)) {
        const line = el('p', 'meta is-progress thinking-line turn-stopped');
        // A stop, not a success: the turn ended without finishing its work.
        line.append(icon('i-stop', 'ico thinking-ico'), el('span', '', () => t("Stopped. ChatGPT no longer shows this turn running.")));
        return line;
      }
      const line = el(
        'p',
        event.outcome === 'completed' ? 'meta' : 'meta is-warn',
        () => t("Turn {0}{1}", [t(TURN_OUTCOME_LABELS[event.outcome]), event.detail ? ` — ${event.detail}` : ''])
      );
      return line;
    }
    case 'chat_error': {
      const notice = el('div', 'chat-error-notice');
      notice.setAttribute('role', 'status');
      const presentation = () => chatErrorPresentation(event, context?.history ?? events, { proModel: chatIsPro(context?.id ?? selectedId) }, errors);
      // The timeline signature includes this projection, so later completion/work repaints it.
      notice.classList.toggle('is-resolved', presentation().resolved);
      notice.classList.toggle('is-reloaded', presentation().reloaded);
      const title = el('strong', '', () => presentation().title);
      notice.append(title, textBlock('msg', presentation().message, event.message.truncated, event.message.chars),
        el('p', 'chat-error-next', () => presentation().next));
      // Localized callbacks outlive this paint and must use the current history.
      errors = undefined;
      return notice;
    }
    case 'tool_call':
      return toolBody(event, context);
    case 'note':
      // The recorded sentence is English; a note that names one the app can translate is shown in the person's language.
      return el('p', 'meta', () => noteText(event));
    /**
     * Rendered rather than left to fall through to "Unknown event".
     *
     * The timeline is how the user checks what the agents actually said to each other, and
     * a run of grey "Unknown event" rows in the middle of a multi-agent session reads as a
     * broken log — the one impression a session recorder cannot afford to give.
     */
    case 'agent_message': {
      const box = document.createElement('details');
      box.className = 'agent-communication';
      // Which end of the message this record is. The same message is written once here and
      // once in the other agent's session, so without this a pair reads as two messages.
      ui(box, 'title', () => event.delivery === 'sent'
          ? t("Sent by {0}; recorded when the app accepted it", [event.from])
          : t("Received by {0}; recorded when it acknowledged delivery", [event.to]));
      const summary = el('summary');
      const worker = event.from === 'prime' ? event.to : event.from;
      const avatar = workerAvatar(worker);
      summary.append(avatar, el('span', '', () => communicationTitle(event)));
      const communicationKey = `agent:${context?.id ?? selectedId}:${event.seq}`;
      box.open = openTools.has(communicationKey);
      box.addEventListener('toggle', () => { if (box.open) openTools.add(communicationKey); else openTools.delete(communicationKey); });
      box.append(summary);
      box.append(textBlock('msg', event.message.text, event.message.truncated, event.message.chars));
      if (!context) {
        const matches = sessions.filter(entry => entry.origin?.kind === 'worker' && entry.origin.fromSessionId === selectedId && entry.origin.agentId === worker);
        if (matches.length === 1) {
          const open = el('button', 'btn agent-chat-open'); open.setAttribute('type', 'button');
          ui(open, 'aria-label', () => t("Open {0} chat", [worker]));
          const arrow = icon('i-out'); arrow.setAttribute('aria-hidden', 'true');
          open.append(el('span', '', () => t("Open worker chat")), arrow);
          open.onclick = () => void agentPanel?.open(matches[0]!.id); box.append(open);
        }
      }
      return box;
    }
    case 'handoff':
      return el(
        'p',
        'meta is-good',
        () => t("Handoff saved — {0} characters ({1})", [compactNumber(event.chars), event.reason])
      );
    default:
      return el('p', 'meta', () => t("Unknown event"));
  }
}

/**
 * Copy and export (Markdown, or the whole session as an HTML page) under the answer of a turn the
 * page reported as completed. Main builds the text from the log, reading back answers that were
 * cut there, so a long answer copies and exports whole; the timeline only decides where the
 * actions appear.
 */
function answerActions(turnId: string | null, messageId?: string, answer?: { text: string; time: number }): HTMLElement {
  const bar = el('div', 'answer-actions');
  const sessionId = selectedId;
  // A turn's answer is named by its turn; one recorded outside any turn by its message.
  const exportTo = async (scope: 'answer' | 'session', target: 'clipboard' | 'file') => {
    if (!sessionId || selectedId !== sessionId) return null;
    return run(api.exportMarkdown({ id: sessionId, scope, turnId: scope === 'answer' && turnId ? turnId : undefined,
      messageId: scope === 'answer' && !turnId ? messageId : undefined, target }));
  };
  const copy = el('button', 'answer-action') as HTMLButtonElement;
  copy.type = 'button';
  const copyGlyph = icon('i-copy');
  copy.append(copyGlyph);
  ui(copy, 'title', () => t('Copy answer')); ui(copy, 'aria-label', () => t('Copy answer'));
  let copiedTimer: number | undefined;
  copy.addEventListener('click', async () => {
    const result = await exportTo('answer', 'clipboard');
    if (result?.done !== 'copied') return;
    setIcon(copyGlyph, 'i-check'); copy.classList.add('is-done');
    window.clearTimeout(copiedTimer);
    copiedTimer = window.setTimeout(() => { setIcon(copyGlyph, 'i-copy'); copy.classList.remove('is-done'); }, 1500);
  });
  const menu = document.createElement('details');
  menu.className = 'answer-export';
  const trigger = el('summary', 'answer-action');
  trigger.append(icon('i-export'));
  ui(trigger, 'title', () => t('Export')); ui(trigger, 'aria-label', () => t('Export'));
  const choices = el('div', 'answer-export-menu');
  for (const [scope, format, label] of [['answer', 'markdown', () => t('This answer')], ['session', 'markdown', () => t('Whole session')],
    ['session', 'html', () => t('Whole session as HTML')]] as const) {
    const choice = el('button', 'answer-export-choice', label) as HTMLButtonElement;
    choice.type = 'button';
    choice.addEventListener('click', async () => {
      menu.open = false;
      // The clicked choice leaves the screen with the menu; focus goes back to the menu's own button.
      trigger.focus();
      // A web page is made to be passed on, so it is always previewed first (Share's dialog).
      if (format === 'html') { if (sessionId && selectedId === sessionId) openSharePage(sessionId); return; }
      const result = await exportTo(scope, 'file');
      if (result?.done === 'saved') toast(t('Saved {0}', [result.name]));
    });
    choices.append(choice);
  }
  menu.append(trigger, choices);
  const close = (event: Event) => { if (menu.open && !menu.contains(event.target as Node)) menu.open = false; };
  menu.addEventListener('toggle', () => {
    if (menu.open) document.addEventListener('pointerdown', close, true);
    else document.removeEventListener('pointerdown', close, true);
  });
  menu.addEventListener('keydown', event => { if (event.key === 'Escape') { menu.open = false; trigger.focus(); } });
  bar.append(copy, menu);
  if (sessionId && messageId && NATIVE_ID.test(messageId) && answer) bar.append(bookmarkButton(sessionId, messageId, answer));
  const branch = branchPoint(messageId);
  if (branch) {
    // Branch in new chat (#482): ChatGPT's own branch at this reply, made with the first message.
    const button = el('button', 'answer-action answer-branch') as HTMLButtonElement;
    button.type = 'button';
    button.append(icon('i-git-branch'));
    ui(button, 'title', () => t('Branch in new chat')); ui(button, 'aria-label', () => t('Branch in new chat'));
    button.addEventListener('click', () => {
      const current = branchPoint(messageId);
      if (!current) return;
      selectNewChat(projectGroup(sessions.find(row => row.id === current.sessionId)?.projectId) ?? null, current);
    });
    bar.append(button);
  }
  return bar;
}

/**
 * A turn's stopped end, while it is still that turn's last word: the line that says it stopped.
 *
 * The app's Stop note stays where Stop was asked (finish.ts) and says what was known then. The
 * end of the turn is where it stopped: the page's stopped end, after every call the turn made.
 * Late work can reopen the turn (recorder.ts); that end then stops being the last word, and the
 * next stopped end, after the late work, says it again.
 */
function stoppedTurnEnd(event: SessionEvent, history: readonly SessionEvent[]): boolean {
  if (event.kind !== 'turn_end' || event.outcome !== 'stopped' || !event.turnId) return false;
  return !history.some(later => later.seq > event.seq && later.turnId === event.turnId &&
    (later.kind === 'turn_start' || later.kind === 'turn_end'));
}

/** How far apart seen and written must be before a row shows when its message was written. */
const AUTHORED_TIME_GAP_MS = 5 * 60_000;

function eventRow(event: SessionEvent, errors?: ErrorIndex): HTMLElement {
  const row = el('div', `ev ev-${event.kind}`);
  // A note the app filed about its own work (a recovery reload), not ChatGPT's phase caption.
  if (event.kind === 'progress' && event.source === 'app') row.dataset.appNote = '';
  if (event.kind === 'assistant_message' && (event.retracted === true || !withoutMessageReaction(event.message.text).trim())) row.hidden = true;
  tagImageRow(row, event);
  // When the app saw it, the same clock as the question above it. Only a message the app saw long
  // after it was written (an earlier answer read after a reload) shows when it was written: ChatGPT's
  // clock and this computer's differ by seconds, so mixed, an answer read a minute before its question.
  const authored = authoredTimeOf(event);
  const time = rowTime(authored !== undefined && event.time - authored > AUTHORED_TIME_GAP_MS ? authored : event.time);
  const body = el('div', 'ev-body');
  const currentWorker = sessions.find(session => session.id === selectedId)?.origin;
  if (event.agent && event.agent !== 'prime' && !(currentWorker?.kind === 'worker' && currentWorker.agentId === event.agent)) {
    body.append(el('span', 'chip', event.agent));
  }
  body.append(eventBody(event, undefined, event.kind === 'chat_error' ? errors : undefined));
  // A refused call from a chat Compact & Resume already replaced is not a placement failure:
  // its request id proved exactly which chat it came from, and that chat's stopped turn simply
  // kept calling from OpenAI's side. Say so beside the row, or a full Unattributed bucket of
  // these reads as the attribution chain having broken.
  if (event.kind === 'tool_call' && event.call.attributionMethod === 'superseded') {
    body.append(
      el(
        'p',
        'meta',
        () => t("From a chat that Compact & Resume had already replaced — ChatGPT kept running its stopped turn there. Refused by design; nothing to repair.")
      )
    );
  }
  row.append(time, body);
  return row;
}

/**
 * The agent chips above the timeline.
 *
 * Drawn only when this session actually has more than one attribution in it, so a
 * single-agent session — which is every session unless multi-agent mode is running —
 * keeps exactly the view it had before.
 */
function paintAgentFilter(): void {
  const box = $('chatAgentFilter');
  if (!deps.state()?.config.ui.developerMode) { box.hidden = true; agentFilter = null; return; }
  const named = [...new Set(events.flatMap((event) => (event.agent ? [event.agent] : [])))].sort();
  const anyUnattributed = events.some((event) => !event.agent);
  // A filter belongs to the session it was chosen in. Carrying it across a selection
  // change showed the next session's timeline as empty with no chip lit to explain why —
  // and agent ids repeat between runs, so it could also silently hide half of one. The
  // same guard catches an agent that simply is not in this session's events.
  if (filterFor !== selectedId) {
    agentFilter = null;
    filterFor = selectedId;
  } else if (agentFilter !== null && agentFilter !== UNATTRIBUTED && !named.includes(agentFilter)) {
    agentFilter = null;
  }
  if (named.length === 0 || (named.length === 1 && !anyUnattributed)) {
    box.hidden = true;
    box.replaceChildren();
    agentFilter = null;
    return;
  }
  const buttons: HTMLElement[] = [];
  const chip = (value: string | null, label: string): HTMLElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.dataset.agent = value ?? '';
    if (agentFilter === value) button.classList.add('is-sel');
    return button;
  };
  buttons.push(chip(null, t("All")));
  for (const agent of named) buttons.push(chip(agent, agent));
  if (anyUnattributed) buttons.push(chip(UNATTRIBUTED, t("Unattributed")));
  box.replaceChildren(...buttons);
  box.hidden = false;
}

function visibleEvents(): SessionEvent[] {
  if (agentFilter === null) return events;
  if (agentFilter === UNATTRIBUTED) return events.filter((event) => !event.agent);
  return events.filter((event) => event.agent === agentFilter);
}

/** Eviction follows the measured reader viewport, not an arbitrary half-page.
 * Keep the current visible rows plus the incoming stage; ordinary tall histories
 * still settle at 160 records. Dense collapsed activity has bounded extra room. */
function retainTimelinePage(source: SessionEvent[], direction: 'older' | 'newer'): SessionEvent[] {
  // Residency and navigation share one domain, the one the store pages by (`residenceOf`):
  // immutable origins, except that a turn's final answer lives beside its turn's end.
  source = [...source].sort((a, b) => residenceOf(a) - residenceOf(b));
  const pane = $('chatBody');
  const edge = pane.getBoundingClientRect().top;
  const protectedKeys = new Set<string>();
  for (const row of $('timeline').querySelectorAll<HTMLElement>('[data-timeline-key]')) {
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0 || rect.bottom <= edge - pane.clientHeight) continue;
    if (rect.top >= edge + 2 * pane.clientHeight) break;
    protectedKeys.add(row.dataset.timelineKey!);
    if (row.matches('.tool-group:not([open])')) {
      for (const child of row.querySelectorAll<HTMLElement>('[data-timeline-key]')) protectedKeys.add(child.dataset.timelineKey!);
    }
  }
  const protectedSeqs = new Set<number>();
  for (const item of timelineItems(source)) {
    if (item.kind !== 'compaction' || !protectedKeys.has(itemKey(item))) continue;
    const block = item.block;
    protectedSeqs.add(block.seq);
    for (const event of [block.prompt, block.brief, block.end, block.handoff, block.resume, ...block.notes]) {
      if (event) protectedSeqs.add(event.seq);
    }
  }
  const protectedIndexes = source.flatMap((event, index) => protectedSeqs.has(event.seq) || protectedKeys.has(itemKey({ kind: 'event', event })) ? [index] : []);
  const first = protectedIndexes[0] ?? source.length;
  const last = protectedIndexes.at(-1) ?? -1;
  if (direction === 'older') {
    const end = Math.min(source.length, Math.max(MAX_TIMELINE_ROWS, last + 1));
    return chronological(source.slice(0, end));
  }
  const start = Math.max(0, Math.min(source.length - MAX_TIMELINE_ROWS, first));
  return chronological(source.slice(start));
}

// ------------------------------------------------------------ compaction rows

/**
 * One Compact & Resume, folded out of the rows the recorder wrote for it.
 *
 * The recorder stores a compaction as it happened: the brief request typed into chat A, the
 * brief ChatGPT answered with, the app's own "handoff saved" line, and the bootstrap typed
 * into chat B — four rows, three of them long, in an order that reflects when each was
 * observed rather than what they were. Read as a timeline they look like three separate
 * things going on; they are one thing with three steps, and this is that thing.
 */
interface CompactionBlock {
  token: string;
  /** The row this card takes the place of. */
  seq: number;
  time: number;
  prompt: Extract<SessionEvent, { kind: 'user_message' }> | null;
  /**
   * The turn ChatGPT answered the brief request in. The request is typed by the app, so its
   * row carries no local turn id of its own; the turn is the one that opens right after it.
   */
  turnId: string | null;
  brief: Extract<SessionEvent, { kind: 'assistant_message' }> | null;
  end: Extract<SessionEvent, { kind: 'turn_end' }> | null;
  handoff: Extract<SessionEvent, { kind: 'handoff' }> | null;
  resume: Extract<SessionEvent, { kind: 'user_message' }> | null;
  /** What the app said about this compaction, newest last — an abandonment and why. */
  notes: Array<Extract<SessionEvent, { kind: 'note' }>>;
}

/** Edit & resubmit (#365): the versions an edit replaced, and what followed them, as one row. */
interface EarlierVersions { replacing: string; versions: number; time: number; events: SessionEvent[] }

type TimelineItem = { kind: 'event'; event: SessionEvent } | { kind: 'compaction'; block: CompactionBlock } | { kind: 'earlier'; fold: EarlierVersions };

/**
 * Where edits fold the conversation they replaced (#365). ChatGPT keeps an edited question as a new
 * version beside the old one; the old question, its answer and everything after it up to the edit
 * belong to the version it replaced. They are hidden from the flow and drawn as one row right under
 * the newest version, chains of edits included. Late re-observations of the folded messages (a page
 * re-scan) belong to them too. A replaced question outside the loaded history folds nothing.
 */
function earlierVersions(source: readonly SessionEvent[]): { hidden: Set<number>; after: Map<number, EarlierVersions> } {
  const firstAt = new Map<string, number>(), replaces = new Map<string, string>();
  source.forEach((event, index) => {
    if (event.kind !== 'user_message' || !event.messageId) return;
    if (!firstAt.has(event.messageId)) firstAt.set(event.messageId, index);
    if (event.replaces && event.replaces !== event.messageId) replaces.set(event.messageId, event.replaces);
  });
  const replaced = new Set(replaces.values());
  const hidden = new Set<number>(), after = new Map<number, EarlierVersions>();
  for (const [current, previous] of replaces) {
    // Only the newest version anchors a fold; the versions before it are inside it.
    if (replaced.has(current)) continue;
    let start = firstAt.get(previous), version = previous, versions = 1;
    const seen = new Set([current, previous]);
    while (replaces.has(version) && firstAt.has(replaces.get(version)!) && !seen.has(replaces.get(version)!)) {
      version = replaces.get(version)!; seen.add(version); versions++;
      start = Math.min(start ?? Infinity, firstAt.get(version)!);
    }
    const end = firstAt.get(current)!;
    if (start === undefined || start >= end) continue;
    const anchor = source[end]!;
    const ownTurn = anchor.turnId;
    // Chronology puts the edit's own turn start just before it; that turn is the edit's, not the fold's.
    const folded = source.slice(start, end).filter(event => !(ownTurn && event.turnId === ownTurn));
    const ids = new Set(folded.flatMap(event => 'messageId' in event && event.messageId ? [event.messageId] : []));
    const turns = new Set(folded.flatMap(event => event.turnId ? [event.turnId] : []));
    const late = source.slice(end + 1).filter(event => !(ownTurn && event.turnId === ownTurn) &&
      ((('messageId' in event) && event.messageId && ids.has(event.messageId)) || (event.turnId && turns.has(event.turnId))));
    const events = [...folded, ...late];
    for (const event of events) hidden.add(event.seq);
    after.set(anchor.seq, { replacing: current, versions, time: anchor.time, events });
  }
  return { hidden, after };
}

function continuationMarker(event: SessionEvent): { kind: 'HANDOFF' | 'RESUME'; token: string } | null {
  if (event.kind !== 'user_message') return null;
  const match = continuationMarkerOf(event.message.text);
  return match ? { kind: match.kind, token: match.token } : null;
}

/**
 * The timeline with each compaction folded into one item.
 *
 * A card opens at the marked brief request and absorbs what belongs to it: the turn
 * that answers it, the answer (the brief), the app's
 * handoff line. The marked bootstrap in the replacement chat closes the same card by token,
 * wherever it lands, and so does an app note naming the token. A bootstrap whose request has
 * scrolled out of the window still gets a card, with the steps it implies already done.
 *
 * Which turn answers the request is read from the log, not from the request row. The
 * request is typed by the app into the chat, so the extension records it with no local turn
 * id (or, on a reload, with the previous turn's); the generation ChatGPT opens for it is the
 * first `turn_start` after it. Keying on the request's own `turnId` left that start, the
 * brief, the end and the handoff as four loose rows under an empty card — the live shape.
 */
function timelineItems(source: SessionEvent[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  const folds = earlierVersions(source);
  const blocks = new Map<string, CompactionBlock>();
  let open: CompactionBlock | null = null;
  const blockFor = (token: string, event: SessionEvent): CompactionBlock => {
    let block = blocks.get(token);
    if (!block) {
      block = {
        token,
        seq: event.seq,
        time: event.time,
        prompt: null,
        turnId: null,
        brief: null,
        end: null,
        handoff: null,
        resume: null,
        notes: []
      };
      blocks.set(token, block);
      items.push({ kind: 'compaction', block });
    }
    return block;
  };
  for (const event of source) {
    if (folds.hidden.has(event.seq)) continue;
    const marker = continuationMarker(event);
    if (marker && event.kind === 'user_message') {
      const block = blockFor(marker.token, event);
      if (marker.kind === 'HANDOFF') {
        block.prompt = event;
        block.turnId = event.turnId ?? null;
        open = block;
        // Chronology puts a turn's start before the message that opened it, so the request
        // turn's own start row is already on the list; it belongs to the card like the rest.
        const previous = items[items.length - 2];
        if (
          previous?.kind === 'event' &&
          previous.event.kind === 'turn_start' &&
          event.turnId !== undefined &&
          previous.event.turnId === event.turnId
        ) {
          items.splice(items.length - 2, 1);
        }
      } else {
        block.resume = event;
        if (open === block) open = null;
      }
      continue;
    }
    if (event.kind === 'note' && event.continuation) {
      const block = blockFor(event.continuation, event);
      block.notes.push(event);
      if (open === block) open = null;
      continue;
    }
    // A run reopened from a saved summary has no brief request of its own; its handoff
    // names the run, so it belongs to that row rather than standing alone (#1215).
    if (event.kind === 'handoff' && event.continuation) {
      blockFor(event.continuation, event).handoff = event;
      continue;
    }
    if (open) {
      if (event.kind === 'handoff') {
        open.handoff = event;
        continue;
      }
      if (event.kind === 'assistant_message') {
        if (open.turnId && event.turnId && event.turnId !== open.turnId) {
          items.push({ kind: 'event', event });
          continue;
        }
        open.brief = event;
        if (event.turnId !== undefined) open.turnId = event.turnId;
        continue;
      }
      if (event.kind === 'turn_start' && !open.brief && !open.handoff && !open.end) {
        open.turnId = event.turnId ?? null;
        continue;
      }
      const sameTurn = open.turnId !== null && event.turnId === open.turnId;
      if (sameTurn && (event.kind === 'turn_end' || event.kind === 'progress' || event.kind === 'page_tool')) {
        if (event.kind === 'turn_end') open.end = event;
        continue;
      }
      // Local calls can finish or be refused after the source request. They remain
      // ordinary visible rows and cannot close the summary's grouping or decide its fate.
      // Only another authored user message starts an unrelated conversation step.
      if (event.kind === 'user_message') open = null;
    }
    items.push({ kind: 'event', event });
    const fold = folds.after.get(event.seq);
    if (fold) items.push({ kind: 'earlier', fold });
  }
  return items;
}

type CompactionTone = 'good' | 'wait' | 'bad';

const ABANDONED_NOTE = /^Compact & Resume abandoned\s*[\u2014-]\s*/i;

/**
 * One sentence for where the compaction is, or where it died.
 *
 * Success and failure come from the recorded continuation, never from later activity
 * in this timeline. Refused source calls are compatible with a still-running handoff.
 */
/**
 * The app writes an abandonment note's reason in English and keeps it as written. The reasons it writes as one
 * fixed sentence are translated here by that exact sentence; any other text is shown as recorded.
 */
function abandonedReason(reason: string): string {
  return reason === 'the new chat opened but never reported back; this chat is released and keeps its saved summary'
    ? t("the new chat opened but never reported back; this chat is released and keeps its saved summary") : reason;
}

function compactionState(block: CompactionBlock): { text: string; tone: CompactionTone } {
  const chars = block.handoff ? t(" ({0} characters)", [compactNumber(block.handoff.chars)]) : '';
  if (block.resume) return { text: t("New chat opened at {0}{1}", [clockTime(block.resume.time), chars]), tone: 'good' };
  const abandoned = [...block.notes].reverse().find((note) => ABANDONED_NOTE.test(note.message.text));
  if (abandoned) return { text: t("Failed — {0}", [abandonedReason(abandoned.message.text.replace(ABANDONED_NOTE, ''))]), tone: 'bad' };
  if (block.handoff) {
    return { text: t("Summary saved{0} — opening the new chat…", [chars]), tone: 'wait' };
  }
  if (block.end && block.end.outcome !== 'completed') {
    const status = block.end.outcome === 'stopped' ? t("Summary generation stopped")
      : block.end.outcome === 'failed' ? t("Summary generation failed")
      : t("Summary generation ended without a completed handoff");
    return { text: block.end.detail ? t("{0} — {1}", [status, block.end.detail]) : status, tone: 'bad' };
  }
  if (block.brief?.final) {
    return { text: t("Summary written — saving the handoff…"), tone: 'wait' };
  }
  if (block.brief) return { text: t("ChatGPT is writing the summary…"), tone: 'wait' };
  return { text: t("Summary requested — waiting for ChatGPT…"), tone: 'wait' };
}

function compactionRow(block: CompactionBlock, previous?: HTMLElement, latest = true): HTMLElement {
  const key = `compaction:${block.token}`;
  const state = compactionState(block);

  const row = previous ?? el('div', 'ev ev-compaction');
  const box = previous?.querySelector<HTMLDetailsElement>('details.compaction') ?? document.createElement('details');
  box.className = `tool compaction tone-${state.tone}`;
  if (!previous) {
    box.open = openTools.has(key);
    box.addEventListener('toggle', () => {
      if (box.open) openTools.add(key);
      else openTools.delete(key);
    });
  }

  if (!previous) {
    const head = document.createElement('summary');
    head.append(icon('i-steps', 'ico tool-ico'));
    head.append(el('b', '', () => t("Compact & Resume:")));
    head.append(el('span', 'state'));
    box.append(head);
  }
  ui(box.querySelector<HTMLElement>('summary .state')!, 'textContent', () => compactionState(block).text);

  const raw = el('div', 'raw');
  if (block.prompt) {
    raw.append(el('h4', '', () => t("Brief request")));
    // The routing marker is the app's, not the user's; the card already says what this is.
    const prompt = userPromptText(block.prompt.message.text) ?? block.prompt.message.text;
    // The marker is stripped in whichever form the page recorded it; `marker` is the exact
    // text that matched, so an escaped one is removed as completely as a clean one.
    const request = prompt.replace(continuationMarkerOf(prompt)?.marker ?? '', '');
    raw.append(textBlock('pre', request, block.prompt.message.truncated, block.prompt.message.chars));
  }
  if (block.brief) {
    const brief = block.brief;
    raw.append(el('h4', '', () => brief.final ? t("Summary") : t("Summary (still writing)")));
    raw.append(renderedMarkdown(block.brief.message.text));
  }
  if (block.handoff) {
    const saved = block.handoff;
    raw.append(
      el('p', 'raw-facts', () => t("Handoff saved — {0} characters ({1})", [compactNumber(saved.chars), saved.reason]))
    );
  }
  if (block.resume) {
    const resumed = block.resume;
    raw.append(
      el(
        'p',
        'raw-facts',
        () => t("Bootstrap sent into the new chat — {0} characters at {1}", [compactNumber(resumed.message.chars), clockTime(resumed.time)])
      )
    );
  }
  for (const note of block.notes) raw.append(el('p', 'raw-facts', `${clockTime(note.time)} — ${note.message.text}`));
  // An abandoned run that already saved ChatGPT's summary can open the new chat with it,
  // without asking ChatGPT to write it again (#1215). The app refuses a summary that is no
  // longer the chat's latest, so only the newest Compact & Resume row offers it.
  const abandoned = block.notes.some((note) => ABANDONED_NOTE.test(note.message.text));
  if (latest && abandoned && block.handoff && !block.resume && selectedId) {
    const sessionId = selectedId, handoffId = block.handoff.handoffId;
    const reuse = el('button', 'btn compaction-reuse', () => t("Open a new chat with this summary")) as HTMLButtonElement;
    reuse.type = 'button';
    reuse.addEventListener('click', () => void (async () => {
      reuse.disabled = true;
      try { if (await run(api.resumeFromHandoff(sessionId, handoffId))) toast(t("Opening a new chat with the saved summary")); }
      finally { if (reuse.isConnected) reuse.disabled = false; }
    })());
    raw.append(reuse);
  }
  const oldRaw = box.querySelector<HTMLElement>('.raw');
  if (oldRaw) {
    // Streaming changes only the affected section. Keep the disclosure, focus and
    // unchanged request mounted instead of replacing the whole reading surface.
    const oldParts = [...oldRaw.children];
    reconcileChildren(oldRaw, [...raw.children].map((part, index) =>
      (oldParts[index]?.isEqualNode(part) ? oldParts[index] : part) as HTMLElement));
  } else box.append(raw);

  if (previous) return row;
  const time = rowTime(block.time);
  const body = el('div', 'ev-body');
  body.append(box);
  row.append(time, body);
  return row;
}

/** Folds opened by the reader, by the edit they belong to; kept across repaints. */
const openEarlierVersions = new Set<string>();

/**
 * The row an edit's earlier versions fold into, drawn like an activity disclosure. Its messages,
 * each at its latest revision, are drawn only once it is opened.
 */
function earlierVersionsRow(fold: EarlierVersions, key: string): HTMLElement {
  const latest = new Map<string, SessionEvent>();
  for (const event of fold.events) {
    if (event.kind === 'user_message' || (event.kind === 'assistant_message' && (event.final || event.state === 'final'))) {
      const id = `${event.kind}:${event.messageId ?? event.seq}`;
      if ((latest.get(id)?.seq ?? -1) < event.seq) latest.set(id, event);
    }
  }
  const messages = [...latest.values()].sort((a, b) => fold.events.indexOf(a) - fold.events.indexOf(b));
  const group = document.createElement('details');
  group.className = 'tool-group earlier-version';
  const summary = document.createElement('summary');
  const symbol = el('span', 'activity-symbol');
  symbol.append(icon('i-clock'));
  summary.append(symbol, el('span', 'activity-title', () => fold.versions > 1
    ? tn('Earlier versions · {0} message', 'Earlier versions · {0} messages', messages.length)
    : tn('Earlier version · {0} message', 'Earlier version · {0} messages', messages.length)), disclosureChevron('ico activity-chevron'));
  const body = el('div', 'tool-group-body');
  group.append(summary, body);
  const fill = () => { if (group.open && !body.childElementCount) body.append(...messages.map(event => eventRow(event))); };
  group.open = openEarlierVersions.has(key);
  fill();
  group.addEventListener('toggle', () => { if (group.open) openEarlierVersions.add(key); else openEarlierVersions.delete(key); fill(); });
  return group;
}

/** What a row was drawn from; a different signature is a different row. */
function itemSignature(item: TimelineItem): string {
  if (item.kind === 'earlier') return `earlier|${item.fold.versions}|${item.fold.events.map(event => `${event.seq}:${'message' in event ? event.message.chars : ''}`).join(',')}`;
  if (item.kind === 'compaction') {
    const { block } = item;
    return [
      block.token,
      block.prompt?.seq ?? '',
      block.brief ? `${block.brief.seq}:${block.brief.message.chars}:${block.brief.renderedHtml?.chars ?? 0}:${block.brief.state}` : '',
      block.end ? `${block.end.seq}:${block.end.outcome}:${block.end.detail ?? ''}` : '',
      block.handoff?.seq ?? '',
      block.resume?.seq ?? '',
      block.notes.map((note) => note.seq).join(',')
    ].join('|');
  }
  const { event } = item;
  const parts: Array<string | number> = [event.kind === 'user_message' ? '' : event.seq, event.time, event.kind, event.agent ?? ''];
  switch (event.kind) {
    case 'user_message': {
      // A badge-only revision patches the existing bubble, preserving loaded images
      // and selection. Every other recorded field still invalidates its body.
      const { seq: _seq, reaction: _reaction, ...body } = event;
      parts.push(JSON.stringify(body));
      // Bytes are immutable for an accepted input. Queue arrival must repaint a
      // canonical row even if its recorded revision did not change.
      parts.push(...retainedInputImages(event, selectedId).map(image => `${image.name}:${image.dataUrl.length}`));
      break;
    }
    case 'progress':
    case 'chat_error':
    case 'note':
    case 'agent_message':
      parts.push(event.message.chars);
      break;
    case 'assistant_message':
      parts.push(event.message.chars, event.renderedHtml?.chars ?? 0, event.state ?? '', event.final ? 'final' : '');
      break;
    case 'native_image':
      parts.push(event.messageId, event.providerAssetId, event.providerStatus ?? '', event.previewStatus, event.asset?.id ?? '',
        event.previewWidth ?? '', event.previewHeight ?? '', event.previewError ?? '');
      break;
    case 'tool_call':
      parts.push(
        event.call.outcome,
        event.call.attribution,
        event.call.durationMs,
        event.call.args.chars,
        event.call.result.chars,
        event.call.summary.title,
        event.call.summary.detail ?? ''
      );
      break;
    case 'page_tool':
      parts.push(event.label);
      break;
    case 'turn_end':
      parts.push(event.outcome, event.detail ?? '');
      break;
    case 'handoff':
      parts.push(event.chars);
      break;
    default:
      break;
  }
  return parts.join('|');
}

function itemKey(item: TimelineItem): string {
  if (item.kind === 'earlier') return `earlier:${item.fold.replacing}`;
  if (item.kind === 'compaction') return `compaction:${item.block.token}`;
  if (item.event.kind === 'user_message' && item.event.inputId) return `input:${item.event.inputId}`;
  // A canonical revision advances the update cursor, not the identity of the row
  // anchoring the viewport and the following activity disclosure.
  const message = canonicalMessageKey(item.event);
  return message ? `message:${message}` : `event:${item.event.seq}`;
}

/** One activity disclosure between authored messages; communication keeps its own identity inside. */
const toolGroups = new Map<string, HTMLElement>();
/** Keep retained scroll containers mounted: rebuilding a feed must not restart
 * disclosure animations or detach a result while the user is scrolling it. */
function reconcileChildren(parent: Element, children: HTMLElement[]): void {
  const keep = new Set<Node>(children);
  for (const old of [...parent.childNodes]) if (!keep.has(old)) old.remove();
  let cursor = parent.firstChild;
  for (const child of children) {
    if (child !== cursor) parent.insertBefore(child, cursor);
    cursor = child.nextSibling;
  }
}
/** Fold presentation noise without merging or dropping any recorded call. */
function foldRoutineActivity(rows: HTMLElement[]): HTMLElement[] {
  const result: HTMLElement[] = [];
  const retained = new Set<HTMLDetailsElement>();
  const routineTitle = (row: HTMLElement) => row.querySelector<HTMLElement>('.tool[data-outcome="ok"] > summary')?.dataset.recordedTitle ?? '';
  for (let i = 0; i < rows.length;) {
    const title = routineTitle(rows[i]!);
    if (title !== 'Checked agent status' && !title.startsWith('Waited on session ')) {
      result.push(rows[i++]!); continue;
    }
    let end = i + 1;
    while (end < rows.length && routineTitle(rows[end]!) === title) end++;
    if (end - i < 5) { result.push(...rows.slice(i, end)); i = end; continue; }
    const members = rows.slice(i, end);
    const previous = members.map(row => row.closest<HTMLDetailsElement>('.routine-activity'))
      .find((fold): fold is HTMLDetailsElement => !!fold && !retained.has(fold));
    const fold = previous ?? document.createElement('details');
    retained.add(fold);
    if (!previous) {
      fold.className = 'routine-activity';
      fold.open = openTools.has(`routine:${members[0]!.dataset.timelineKey}`);
      fold.addEventListener('toggle', () => {
        const key = `routine:${fold.dataset.firstKey}`;
        if (fold.open) openTools.add(key); else openTools.delete(key);
      });
      fold.append(el('summary'), el('div', 'routine-activity-body'));
    }
    fold.dataset.firstKey = members[0]!.dataset.timelineKey;
    fold.querySelector('summary')!.replaceChildren(
      el('span', 'routine-symbol', '↺'),
      el('span', 'activity-title', () => localToolTitle(title)),
      el('span', 'routine-count', `×${members.length}`)
    );
    reconcileChildren(fold.lastElementChild!, members);
    result.push(fold); i = end;
  }
  return result;
}
/** The event each painted row was drawn from, so rounds can be read from the rows on screen. */
const rowEvents = new WeakMap<HTMLElement, SessionEvent>();
/** Sentences a turn's outline holds and no recorded message does, by their round key. */
const sayRows = new Map<string, { text: string; row: HTMLElement }>();
/** Rounds drawn after a chat's first paint enter with a short fade; opening a chat does not animate. */
let roundsEnter = false;

function enter(node: HTMLElement): void {
  if (!roundsEnter || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  node.classList.add('is-entering');
  node.addEventListener('animationend', () => node.classList.remove('is-entering'), { once: true });
}

/**
 * Each answer block's markup as it was drawn. Blocks are compared by it, not by what is on screen
 * now: an opened source card, a Copied label or a fade would make a kept block differ forever.
 * The markup leaves out the labels a language change rewrites in place, so a block drawn before
 * the change still equals the same block drawn after it, and a focused one is not replaced.
 */
const drawnBlocks = new WeakMap<Node, string>();
function drawBlocks(row: Element): void {
  for (const node of row.querySelector('.said > .msg.rich')?.childNodes ?? []) {
    drawnBlocks.set(node, neutralMarkup(node));
  }
}

/** Keeps the leading blocks a revision drew as they were and replaces the rest; those it adds fade in. */
function reviseChildren(parent: Element, next: Node[]): void {
  const old = [...parent.childNodes];
  let same = 0;
  while (same < old.length && same < next.length && drawnBlocks.has(old[same]!) && drawnBlocks.get(old[same]!) === drawnBlocks.get(next[same]!)) same++;
  for (const node of old.slice(same)) node.remove();
  for (let index = same; index < next.length; index++) {
    const node = next[index]!;
    parent.append(node);
    if (index >= old.length && node instanceof HTMLElement) enter(node);
  }
}

/**
 * A revision of the answer on screen, patched into its row: the row and every leading block the
 * revision left unchanged stay the same nodes, so the row's search hit and a selection or find
 * highlight in a finished block survive while ChatGPT writes and when the answer completes; the
 * block still being written is replaced. False when the two rows are not laid out alike (plain
 * text, an empty row); the caller then swaps the whole row.
 */
function reviseAnswerRow(row: HTMLElement, next: HTMLElement): boolean {
  const box = row.querySelector<HTMLElement>('.said > .msg'), fresh = next.querySelector<HTMLElement>('.said > .msg');
  if (row.hidden || next.hidden || !box?.classList.contains('rich') || !fresh?.classList.contains('rich')) return false;
  const place = (node: Element, top: Element): number[] =>
    node === top ? [] : [...place(node.parentElement!, top), [...node.parentElement!.childNodes].indexOf(node)];
  if (place(box, row).join() !== place(fresh, next).join()) return false;
  // Beside the box and its ancestors, a part that changed (the label, the actions) is swapped where it stands.
  for (let kept: Element = box, part: Element = fresh; kept !== row; kept = kept.parentElement!, part = part.parentElement!) {
    const parent = kept.parentElement!, olds = [...parent.childNodes], parts = [...part.parentElement!.childNodes];
    parts.forEach((node, index) => {
      if (node === part || olds[index]?.isEqualNode(node)) return;
      if (olds[index]) olds[index].replaceWith(node); else parent.append(node);
    });
    for (const node of olds.slice(parts.length)) node.remove();
  }
  reviseChildren(box, [...fresh.childNodes]);
  return true;
}

/** What the model said between steps, as the outline holds it: its own words, never a "partial" answer. */
function sayRow(part: Extract<RoundPart, { kind: 'say' }>, cache: Map<string, { text: string; row: HTMLElement }>): HTMLElement {
  const text = part.text ?? '';
  const held = cache.get(part.key);
  if (held?.text === text) return held.row;
  const row = held?.row ?? el('div', 'ev ev-assistant_message is-interim');
  const said = el('div', 'said is-interim');
  said.append(renderedMarkdown(text));
  if (held) row.querySelector('.ev-body')!.replaceChildren(said);
  else {
    const body = el('div', 'ev-body');
    body.append(said);
    row.append(body);
    row.dataset.timelineKey = part.key;
    enter(row);
  }
  cache.set(part.key, { text, row });
  return row;
}

/** A round ChatGPT summed up without any activity of its own (a thinking step): its recap, done. */
function recapLine(part: Extract<RoundPart, { kind: 'work' }>, scope: string | null, groups: Map<string, HTMLElement>): HTMLElement {
  const key = `recap:${scope}:${part.key}`;
  let line = groups.get(key);
  if (!line) {
    line = el('div', 'ev round-recap');
    const body = el('p', 'meta is-progress thinking-line');
    body.append(icon('i-check-circle', 'ico thinking-ico'), el('span', 'round-recap-text'));
    line.append(body);
    line.dataset.timelineKey = key;
    groups.set(key, line);
    enter(line);
  }
  line.querySelector('.round-recap-text')!.textContent = part.recap;
  return line;
}

/**
 * One round's activity as a disclosure: titled with ChatGPT's recap once the round is done, else
 * with its latest action. Keyed by the round, so arriving rows, a late recap and paging never
 * replace it; its open state is the reader's.
 */
function roundGroup(part: Extract<RoundPart, { kind: 'work' }>, members: HTMLElement[], key: string,
  groups: Map<string, HTMLElement>, workerBadges: boolean): HTMLElement {
  let group = groups.get(key) as HTMLDetailsElement | undefined;
  if (!group) {
    group = document.createElement('details'); group.className = 'tool-group';
    group.dataset.timelineKey = key;
    const summary = document.createElement('summary');
    summary.append(el('span', 'activity-symbol'), el('span', 'activity-title'), el('span', 'activity-count'), disclosureChevron('ico activity-chevron'));
    group.append(summary, el('div', 'tool-group-body'));
    const opened = group;
    group.addEventListener('toggle', () => { if (opened.open) openTools.add(key); else openTools.delete(key); });
    group.open = openTools.has(key) || members.some(row => row.querySelector('details[open]'));
    groups.set(key, group);
    enter(group);
  }
  // A native step after this app's calls in its round is about that work and is done, unless the
  // round is still running; one before any call (a web search between paragraphs) keeps the globe.
  let afterCall = false;
  for (const member of members) {
    if (member.matches('.ev-page_tool')) markNativeStep(member, afterCall && (!part.live || member !== members.at(-1)));
    else afterCall = true;
  }
  const latest = [...members].reverse().find(row => row.matches('.ev-tool_call, .ev-agent_message')) ?? members.at(-1);
  const latestHead = latest?.querySelector('.tool > summary, .agent-communication > summary, .thinking-line');
  const action = latestHead?.querySelector('b')?.textContent || latestHead?.querySelector('span:not(.agent-avatar)')?.textContent || t("Activity");
  const label = part.recap ?? action;
  const title = group.querySelector<HTMLElement>('.activity-title')!;
  if (title.textContent !== label) {
    // A recap taking over from the running action is the round closing: the new title fades in.
    if (part.recap && group.classList.contains('is-live')) enter(title);
    title.textContent = label;
  }
  group.classList.toggle('is-live', part.live);
  group.classList.toggle('has-recap', !!part.recap);
  const count = members.length;
  group.querySelector('.activity-count')!.textContent = count > 1 ? String(count) : '';
  ui(group.querySelector('summary')!, 'title', () => tn("{0} action · {1}", "{0} actions · {1}", count, [count, label]));
  // A closed round wears the check; a running one, the icon of what it is doing.
  const symbol = part.recap && !part.live ? null : latestHead?.querySelector('.ico, .agent-avatar');
  const glyph = group.querySelector('.activity-symbol')!;
  const wanted = symbol ? symbol.cloneNode(true) as Element : icon('i-check-circle', 'ico');
  if (!glyph.firstElementChild || !glyph.firstElementChild.isEqualNode(wanted)) glyph.replaceChildren(wanted);
  if (workerBadges) {
    const ids = [...new Set(members.flatMap(row => JSON.parse(row.dataset.workerSessions ?? '[]') as string[]))];
    group.dataset.workerSessions = JSON.stringify(ids);
    const links = group.querySelector<HTMLButtonElement>(':scope > summary > .activity-workers');
    if (ids.length) {
      const workers = roundWorkers(ids, links ?? undefined);
      if (!links) group.querySelector('summary')!.insertBefore(workers, group.querySelector('.activity-chevron'));
    } else links?.remove();
  }
  reconcileChildren(group.lastElementChild!, foldRoutineActivity(members));
  return group;
}

/**
 * The painted rows arranged in rounds (timeline-rounds.ts). Rows outside a turn's work keep their
 * place; a round's sentences stand as prose and its activity folds under one title.
 */
function renderRounds(rows: HTMLElement[], outlines: Readonly<Record<string, TurnTrace>>, working: boolean, liveTurn: string | null,
  scope: string | null, groups: Map<string, HTMLElement>, says: Map<string, { text: string; row: HTMLElement }>, workerBadges: boolean): HTMLElement[] {
  const keyOf = (row: HTMLElement, index: number) => row.dataset.timelineKey ?? `line:${index}`;
  const byKey = new Map(rows.map((row, index) => [keyOf(row, index), row]));
  const parts = structureTimeline(rows.map((row, index) => ({ key: keyOf(row, index), event: rowEvents.get(row), tail: row === turnNow })), outlines, working, liveTurn);
  const out: HTMLElement[] = [], kept = new Set<string>();
  for (const part of parts) {
    // A message read as a sentence before it was known to be the answer reads as the answer now.
    if (part.kind === 'row') { const row = byKey.get(part.key)!; row.classList.remove('is-interim'); out.push(row); continue; }
    if (part.kind === 'say') {
      const row = part.rowKey ? byKey.get(part.rowKey)! : sayRow(part, says);
      row.classList.add('is-interim');
      kept.add(part.key);
      out.push(row);
      continue;
    }
    const members = part.rows.map(key => byKey.get(key)).filter((row): row is HTMLElement => !!row);
    if (!members.length && part.recap && !part.live) { kept.add(`recap:${scope}:${part.key}`); out.push(recapLine(part, scope, groups)); continue; }
    if (!members.length) continue;
    // One action without a recap is that action: a title over it would only repeat it.
    if (members.length === 1 && !part.recap) { markNativeStep(members[0]!, false); out.push(members[0]!); continue; }
    // Paging can extend or trim the start of a round, which moves its key; the disclosure its rows
    // already sit in stays the same node, so neither its open state nor the reader's place moves.
    const previous = members.map(row => row.closest<HTMLElement>('.tool-group'))
      .find(group => !!group?.dataset.timelineKey && groups.get(group.dataset.timelineKey) === group && !kept.has(group.dataset.timelineKey));
    const key = previous?.dataset.timelineKey ?? `group:${scope}:${part.key}`;
    kept.add(key);
    out.push(roundGroup(part, members, key, groups, workerBadges));
  }
  for (const key of groups.keys()) if (!kept.has(key)) groups.delete(key);
  for (const key of says.keys()) if (!kept.has(key)) says.delete(key);
  return out;
}

/** The icon of a native ChatGPT step: a check once it follows this app's calls in its round, else the globe. */
function markNativeStep(row: HTMLElement, done: boolean): void {
  const line = row.querySelector<HTMLElement>('.thinking-line');
  const name = done ? 'i-check-circle' : 'i-globe';
  if (!line || (line.dataset.icon ?? 'i-globe') === name) return;
  line.dataset.icon = name;
  line.querySelector('.ico')?.replaceWith(icon(name, 'ico thinking-ico'));
}

/** Adjacent images from one response share a compact gallery, retaining canonical rows. */
function tagImageRow(row: HTMLElement, event: SessionEvent): void {
  if (event.kind !== 'native_image') return;
  row.dataset.imageAgent = event.agent ?? '';
  row.dataset.imageMessage = event.messageId;
  row.dataset.imageTurn = event.turnId ?? '';
}
function groupImageRows(rows: HTMLElement[]): HTMLElement[] {
  const result: HTMLElement[] = [];
  for (let i = 0; i < rows.length;) {
    const first = rows[i]!;
    if (!first.dataset.imageMessage) { result.push(first); i++; continue; }
    const messages = new Set([first.dataset.imageMessage]);
    const turns = new Set(first.dataset.imageTurn ? [first.dataset.imageTurn] : []);
    let end = i + 1;
    while (end < rows.length) {
      const next = rows[end]!.dataset;
      if (!next.imageMessage || next.imageAgent !== first.dataset.imageAgent) break;
      if (!messages.has(next.imageMessage) && !(next.imageTurn && turns.has(next.imageTurn))) break;
      messages.add(next.imageMessage);
      if (next.imageTurn) turns.add(next.imageTurn);
      end++;
    }
    const gallery = rows.slice(i, end).map(row => row.closest<HTMLElement>('.generated-image-gallery'))
      .find((node): node is HTMLElement => !!node) ?? el('div', 'generated-image-gallery');
    reconcileChildren(gallery, rows.slice(i, end));
    result.push(gallery); i = end;
  }
  return result;
}

/** Whether this chat's selected model is Pro: automatic compaction never starts for it (store.ts). */
function chatIsPro(sessionId: string | null): boolean {
  return chatUsesProModel(sessions.find(entry => entry.id === sessionId));
}

function composerSessionSelection(summary: SessionSummary | null | undefined) {
  if (summary?.conversationId) return summary.selectedModel;
  const opening = pendingComposerInputs.find(row => row.opening && row.sessionId === summary?.id && ['queued', 'browser'].includes(row.state));
  return opening?.model ? { model: opening.model, reasoningEffort: opening.reasoningEffort ?? undefined, observedAt: opening.createdAt } : null;
}
/**
 * The message ChatGPT is writing in the working turn, by seq, and what of it shows: its finished
 * blocks. Only the turn's newest event can be one, while not final: interim and stopped messages
 * stay "streaming" for good, so once anything follows it or the turn ends it shows whole. A
 * directive's captured page is not this text's blocks and shows whole too. Until this chat's
 * controls arrive, its recorded open turn counts as working: the rows can paint first, and showing
 * the tail then would take it back once they say the turn works. Once they arrive they decide, so
 * a turn left open without an end (a crash, a lost tab) shows its message whole.
 */
/** The message the last paint held back, by seq. */
let heldAtPaint: number | null = null;
/** Controls that change whether the turn works repaint the message they hold back, or release. */
function repaintHeld(): void {
  if (detailFor === selectedId && (messageBeingWritten()?.seq ?? null) !== heldAtPaint) paintDetail();
}

function messageBeingWritten(): { seq: number; shown: string } | null {
  const known = !!deps.state()?.config.ui.developerMode || (controlledSessionId === selectedId && controlledSelection === selectionGeneration);
  const working = known ? stateLine().working : detailFor === selectedId;
  const turn = working && timelineReachesEnd() ? openTurnId(events) : null;
  // A message the page has not tied to its turn yet has no turnId, and neither has much that can follow
  // it (a chat error, an unplaced call, your next message). This app's own status rows are skipped,
  // with or without a turn: a progress line (a finish notice, a page repair) or a note does not end
  // ChatGPT's answer. Every other row after the message does.
  const tail = turn ? events.findLast(event => (!event.turnId || event.turnId === turn) && !(event.kind === 'progress' && event.source === 'app') && event.kind !== 'note') : undefined;
  if (tail?.kind !== 'assistant_message' || tail.final || tail.state === 'final' || hasProviderDirective(tail.message.text)) return null;
  return { seq: tail.seq, shown: finishedBlocks(tail.message.text) };
}

function paintDetail(followBottom = historyBefore === null): void {
  paintStateLine();
  paintBackgroundProcesses();
  const summary = sessions.find((s) => s.id === selectedId) ?? null;
  applyComposerSessionModel(selectedId ? `${selectedId}:${selectionGeneration}` : null, composerSessionSelection(summary) ?? null);
  const config = deps.state()?.config;
  if (config) paintContextMeter(summary, config, confirmedComposerModel());
  const project = selectedLocalProject();
  $('chatProjectContext').hidden = !project;
  $('chatProjectName').textContent = project?.name ?? '';
  const chatTitle = () => summary ? shownSessionTitle(summary) : t("New chat");
  ui($('chatTitle'), 'textContent', chatTitle);
  ui($('chatTitle'), 'title', chatTitle);

  paintDeliveryControls();
  paintAgentFilter();
  // Selection retires data/control ownership immediately, but the last painted rows
  // remain inert until the destination arrives. Queue/status repaints must not turn
  // this short loading interval into the New Chat welcome screen.
  if (selectedId !== null && detailFor !== selectedId) {
    $('inputQueue').setAttribute('inert', '');
    $('timelineEmpty').hidden = true;
    $('chatFoot').hidden = true;
    return;
  }
  $('timeline').removeAttribute('inert');
  $('timeline').removeAttribute('aria-busy');
  $('inputQueue').removeAttribute('inert');
  const filtered = visibleEvents();
  // Residency has already preserved the reader. Do not truncate that retained
  // page again by hidden tool-output bytes or a second count-only limit.
  const shown = foldAgentCommunication(filtered);

  // Preserve the visible logical row when late transcript revisions change the
  // height above it; retaining absolute scrollTop would move the reader's content.
  const pane = $('chatBody');
  // Released by the reader, the reserve still fills the view to its bottom; that is a reading
  // position, not the end to follow.
  const restoreViewport = preserveTimelineViewport(pane, $('timelineContent'), followBottom && !readingAfterSend,
    followOutput() ? readerAtEnd : undefined);
  const timelineRows: HTMLElement[] = [];
  const keep = new Set<string>();
  paintRecoveryStatus();
  const oldest = shown.length ? Math.min(...shown.map(event => event.time)) : 0;
  const newest = shown.length ? Math.max(...shown.map(event => event.time)) : 0;
  const retiredInputs = pendingComposerInputs.filter(entry => historicalAutomaticInput(entry) &&
    (entry.sessionId ?? entry.deliveredSessionId) === selectedId && !dismissedInputNotices.has(entry.id) &&
    agentFilter === null && entry.createdAt >= oldest && (historyBefore === null || entry.createdAt <= newest))
    .sort((a, b) => a.createdAt - b.createdAt);
  const appendRetiredInputs = (until: number) => {
    while (retiredInputs.length && retiredInputs[0]!.createdAt <= until) {
      const entry = retiredInputs.shift()!;
      const key = `retired-input:${entry.id}`;
      const sig = JSON.stringify([entry.text, entry.error, entry.createdAt]);
      keep.add(key);
      const cached = rowCache.get(key);
      const row = cached?.sig === sig ? cached.row : inputMessageRow(entry, true);
      if (row !== cached?.row) {
        const time = document.createElement('time');
        time.textContent = new Date(entry.createdAt).toLocaleString(currentLanguage());
        row.prepend(time);
      }
      row.dataset.timelineKey = key;
      rowCache.set(key, { sig, row });
      timelineRows.push(row);
    }
  };
  const errors = shown.some(event => event.kind === 'chat_error') ? duplicateChatErrors(events, 'includeOrder') : undefined;
  // Completed turns and the answer message that carries their copy/export actions.
  const { turns: anchors, messages: looseAnchors } = answerActionAnchors(events);
  const changes = anchors.size ? loadedTurnChanges(events) : null;
  const steeredAsks = steeredUserMessages(events);
  const workedSegments = exchangeSegments(events, steeredAsks);
  const workers = sessions.filter(entry => entry.origin?.kind === 'worker' && entry.origin.fromSessionId === selectedId && selectedId !== null);
  const items = timelineItems(shown);
  const latestCompaction = items.filter(item => item.kind === 'compaction').at(-1);
  const writing = messageBeingWritten();
  heldAtPaint = writing?.seq ?? null;
  const laterMessages = laterMessageCounts(items);
  for (const item of items) {
    if (item.kind === 'event' && errors?.duplicates.has(item.event.seq)) continue;
    appendRetiredInputs(item.kind === 'event' ? item.event.time : item.kind === 'earlier' ? item.fold.time : item.block.time);
    if (!deps.state()?.config.ui.developerMode && item.kind === 'event' && item.event.source === 'app' && item.event.kind === 'progress' && item.event.progressId?.startsWith('browser-repair:')) continue;
    if (!deps.state()?.config.ui.developerMode && item.kind === 'event' && ['session_start', 'session_end', 'turn_start', 'turn_end', 'note'].includes(item.event.kind) &&
        !stoppedTurnEnd(item.event, events)) continue;
    const key = itemKey(item);
    const answerTurn = item.kind === 'event' && item.event.kind === 'assistant_message' && item.event.turnId &&
      anchors.get(item.event.turnId) === item.event.seq ? item.event.turnId : null;
    // A final answer recorded outside any turn (copied branch history, an adopted chat) has the same actions.
    const looseAnswer = !answerTurn && item.kind === 'event' && item.event.kind === 'assistant_message' && !item.event.turnId &&
      !!item.event.messageId && looseAnchors.get(item.event.messageId) === item.event.seq;
    // #1827: what a finished answer changed, once its turn is over, so the card never changes under the reader.
    // A long turn's early edits can be outside the loaded page: an answer whose turn start is not
    // loaded asks too, and its card stays hidden when the turn edited nothing. A new edit refreshes it.
    const change = answerTurn ? changes?.get(answerTurn) : undefined;
    const loadedEdits = change?.edits ?? 0;
    const changedFiles = !!answerTurn && (loadedEdits > 0 || change?.from === undefined);
    const held = item.kind === 'event' && item.event.kind === 'assistant_message' && writing && item.event.seq === writing.seq
      ? { ...item.event, message: { ...item.event.message, text: writing.shown, chars: writing.shown.length } } : null;
    // A held message is drawn again only when a block finishes or its sources change: each chunk
    // advances its seq and grows the page's capture, and the store can move its time to when the
    // page authored it; none of these changes what it shows (its clock waits for the next block).
    // Its final text is not held. The shown text itself is compared: a revision can rewrite it to the same length.
    const sig = (held ? `${itemSignature({ kind: 'event', event: { ...held, seq: 0, time: 0, renderedHtml: undefined } })}\u0000held${JSON.stringify(held.references ?? [])}\u0000${held.message.text}`
      : itemSignature(item)) + (item.kind === 'event' && item.event.kind === 'chat_error'
      ? JSON.stringify(chatErrorPresentation(item.event, events, { proModel: chatIsPro(selectedId) }, errors)) : '') + (answerTurn || looseAnswer ? '\u0000answer' : '') + (changedFiles ? `\u0000changes:${loadedEdits}:${change?.from ?? 0}:${project?.id ?? ''}` : '') +
      (item.kind === 'event' && stoppedTurnEnd(item.event, events) ? '\u0000stopped' : '') +
      (item.kind === 'compaction' && item !== latestCompaction ? '\u0000superseded' : '') +
      (item.kind === 'event' && editableQuestion(item.event, events) ? `\u0000edit:${laterMessages.get(item.event.seq) ?? 0}` : '');
    keep.add(key);
    const cached = rowCache.get(key);
    const workerIds = JSON.stringify(item.kind === 'event' ? participatingWorkers(item.event, workers).map(worker => worker.id) : []);
    if (cached && cached.sig === sig) {
      cached.row.dataset.workerSessions = workerIds;
      if (item.kind === 'event' && item.event.kind === 'user_message') cached.row.dataset.askedAt = String(item.event.time);
      if (item.kind === 'event' && item.event.kind === 'user_message') {
        paintMessageReaction(cached.row.querySelector<HTMLElement>('.said.is-user')!, item.event.reaction);
      }
      paintInputReceipt(cached.row, item);
      paintSteerOrigin(cached.row, item.kind === 'event' && item.event.kind === 'user_message' && steeredAsks.has(item.event.seq));
      if (item.kind === 'event') rowEvents.set(cached.row, item.event);
      timelineRows.push(cached.row);
      continue;
    }
    const built = item.kind === 'compaction' ? compactionRow(item.block, cached?.row, item === latestCompaction)
      : item.kind === 'earlier' ? earlierVersionsRow(item.fold, key) : eventRow(held ?? item.event, errors);
    if (answerTurn || looseAnswer) built.querySelector('.said')?.append(answerActions(answerTurn,
      item.kind === 'event' && item.event.kind === 'assistant_message' ? item.event.messageId : undefined,
      item.kind === 'event' && item.event.kind === 'assistant_message' ? { text: item.event.message.text, time: item.event.time } : undefined));
    if (changedFiles && answerTurn && selectedId) {
      const sessionId = selectedId;
      const from = change?.from ?? 0;
      built.querySelector('.said')?.append(renderTurnChanges({ sessionId, turnId: answerTurn, from,
        current: () => selectedId === sessionId,
        openReview: project ? () => void reviewPanel?.show() : null,
        openCheckpoint: project ? (ownerId, ref) => {
          if (selectedLocalProject()?.id !== ownerId) {
            toast(t('This checkpoint is no longer available'));
            return;
          }
          void reviewPanel?.openCheckpoint(ownerId, ref);
        } : null,
        restoreTurn: project ? () => run(api.restoreTurnCheckpoint(sessionId, answerTurn, from)) : null }));
    }
    if (item.kind === 'event' && editableQuestion(item.event, events)) {
      built.querySelector('.ev-body')?.append(questionActions(item.event, laterMessages.get(item.event.seq) ?? 0));
      built.dataset.questionId = item.event.messageId;
      built.classList.toggle('is-being-edited', editingQuestion?.sessionId === selectedId && editingQuestion?.messageId === item.event.messageId);
    }
    // A later revision of the same answer keeps its row and the blocks it already showed.
    const answer = item.kind === 'event' && item.event.kind === 'assistant_message';
    // Only a row that can be revised is compared later: a revision, or a message not yet final. One
    // drawn final without this compares unequal to any revision, which then replaces it whole.
    if (item.kind === 'event' && item.event.kind === 'assistant_message' && (cached || !(item.event.final || item.event.state === 'final'))) drawBlocks(built);
    const row = answer && cached && reviseAnswerRow(cached.row, built) ? cached.row : built;
    // An answer that showed nothing yet fades its first blocks in as they appear.
    if (answer && row === built && (!cached || cached.row.hidden)) built.querySelectorAll<HTMLElement>('.said > .msg.rich > *').forEach(block => enter(block));
    row.dataset.timelineKey = key;
    row.dataset.workerSessions = workerIds;
    if (item.kind === 'event' && item.event.kind === 'user_message') row.dataset.askedAt = String(item.event.time);
    paintInputReceipt(row, item);
    paintSteerOrigin(row, item.kind === 'event' && item.event.kind === 'user_message' && steeredAsks.has(item.event.seq));
    if (item.kind === 'event') rowEvents.set(row, item.event);
    rowCache.set(key, { sig, row });
    timelineRows.push(row);
  }
  appendRetiredInputs(Infinity);
  for (const key of rowCache.keys()) if (!keep.has(key)) rowCache.delete(key);
  placeTurnLines(timelineRows, workedSegments);
  reconcileChildren($('timeline'), groupImageRows(renderRounds(timelineRows, tracesFor === selectedId ? traces : {}, turnWorking,
    turnWorking ? openTurnId(events) : null, selectedId, toolGroups, sayRows, true)));
  paintedTimelineFor = detailFor;
  paintedTimelineEvents = shown;
  paintedDetailEvents = events;
  // Rounds that arrive after this paint enter with a fade; the chat as it opened does not.
  roundsEnter = timelineRows.length > 0;
  paintPendingInputs();
  paintDeliveryControls();
  $('timelineEmpty').hidden = selectedId !== null || timelineRows.length > 0 || $('inputQueue').childElementCount > 0;
  if (timelineShown() && !holdSentMessage()) restoreViewport();
  paintJumpLatest();

  const facts: string[] = [];
  if (summary) {
    facts.push(tn('{0} event', '{0} events', totalEvents));
    if (events.length < totalEvents) facts.push(t("showing a bounded page of {0}", [events.length]));
    if (agentFilter !== null) {
      facts.push(tn("filtered to {0} — {1} matched", "filtered to {0} — {1} matched", filtered.length, [agentFilter === UNATTRIBUTED ? 'unattributed' : agentFilter, filtered.length]));
    }
    facts.push(t("~{0} rough current-chat context tokens", [compactNumber(summary.contextTokens)]));
    const level = pressureOf(summary.id);
    if (level && level.level !== 'ok') {
      facts.push(
        level.level === 'huge'
          ? t("past the compaction threshold — compact before continuing")
          : t("large — compaction is worth doing soon")
      );
    }
    if (summary.lastTurnOutcome && summary.lastTurnOutcome !== 'completed') {
      facts.push(t("last turn {0}", [t(TURN_OUTCOME_LABELS[summary.lastTurnOutcome])]));
    }
  }
  $('chatFoot').textContent = facts.join(' · ');
  $('chatFoot').hidden = !deps.state()?.config.ui.developerMode;
  $('chatFoot').classList.toggle('is-warn', pressureOf(selectedId ?? '')?.level === 'huge');
}

// -------------------------------------------------------------------- handoff

/**
 * The brief the last compaction of this session left behind.
 *
 * A record, not a control. The compaction itself happens in the ChatGPT conversation — the
 * chat writes its own brief as its final answer — so what is worth showing here is the
 * document that came out of it, and any warning attached to it.
 */
function paintHandoff(): void {
  const hand = $('handoffBox');
  if (handoff) {
    const saved = handoff;
    const parts: HTMLElement[] = [];
    const head = el('p', 'hint');
    ui(head, 'textContent', () => t("{0} · {1} {2} · {3}", [tn("{0} character", "{0} characters", saved.text.length, [compactNumber(saved.text.length)]), tn("from {0} event", "from {0} events", saved.sourceEvents), tn("(~{0} token)", "(~{0} tokens)", saved.sourceTokens, [compactNumber(saved.sourceTokens)]), ago(saved.createdAt)]));
    parts.push(head);
    for (const note of handoff.notes) parts.push(el('p', 'hint is-warn', note));
    parts.push(el('pre', 'pre', handoff.text));
    hand.replaceChildren(...parts);
    $('handoffHead').hidden = false;
    $('copyHandoff').hidden = false;
  } else {
    hand.replaceChildren();
    $('handoffHead').hidden = true;
    $('copyHandoff').hidden = true;
  }
  paintStateLine();
}

/** What the person's Continue now / Try now did, in their language: fixed texts per outcome. */
type PickupNowOutcome = { ok: true; did: 'queued' | 'retrying' } | { ok: false; code: 'no-chat' | 'history-limit' | 'nothing-waiting' | 'changed' | 'not-sent' | 'not-started' };
function pickupNowWords(done: PickupNowOutcome): string {
  if (done.ok) return done.did === 'queued' ? t('Continue queued. It goes out as soon as ChatGPT takes it.') : t('Trying again now.');
  switch (done.code) {
    case 'no-chat': return t('This chat has no ChatGPT conversation yet.');
    case 'history-limit': return t('ChatGPT is limiting this chat right now. The app tries again when the wait is over.');
    case 'nothing-waiting': return t('Nothing is waiting to be picked up in this chat any more.');
    case 'changed': return t('This step changed meanwhile. Check the chat and try again.');
    case 'not-sent': return t('Not sent now: something in this chat is still running. The app keeps trying.');
    case 'not-started': return t('No new try could start now. The app keeps trying on its own.');
  }
  return '';
}

/** Chats whose recovery episode list is open; per chat, until the episode ends. */
const expandedRecoveryEpisodes = new Set<string>();

function episodeItemText(item: EpisodeItem): string {
  if (item.kind === 'continue') return item.text === 'fresh-turn' ? t('Fresh turn started') : t('Automatic Continue sent');
  if (item.kind === 'turn') return t('The turn failed');
  // A note is translated by its key; one recorded without a key (an older build) stays as recorded, as in the banner.
  if (item.kind === 'note') return isAppNoteKey(item.noteKey) ? t(item.noteKey, item.noteArgs ?? []) : item.text;
  return item.kind === 'reload' ? repairRowText(t(item.text)) : t(item.text);
}

/**
 * #1883: the recovery row shown says since when the chat has been in trouble and how often the app
 * tried, and opens to every step; amber when the app stopped trying. Repaints only on a change, so
 * the countdown's tick never rebuilds the control under the pointer or the keyboard focus.
 */
function decorateRecoveryEpisode(host: HTMLElement, episode: RecoveryEpisode | null, sessionId: string | null, stopped: boolean): void {
  const row = host.querySelector<HTMLElement>('.recovery-notice');
  for (const notice of host.querySelectorAll<HTMLElement>('.recovery-notice')) notice.classList.toggle('is-stopped', notice === row && stopped);
  const old = host.querySelector<HTMLElement>('.recovery-episode-meta');
  const list = host.querySelector<HTMLElement>('.recovery-episode-list');
  if (!row || !episode || !sessionId) { old?.remove(); list?.remove(); return; }
  const expanded = expandedRecoveryEpisodes.has(sessionId);
  // Every shown step, so a reload that ended after a later step still updates an open list (CodeRabbit on #2062).
  const signature = JSON.stringify([sessionId, episode.since, episode.items.map(item => [item.kind, item.time, item.text]), episode.tries, expanded, currentLanguage()]);
  if (old?.dataset.episode === signature && old.parentElement === row) return;
  old?.remove(); list?.remove();
  const since = new Date(episode.since).toLocaleTimeString(currentLanguage(), { hour: 'numeric', minute: '2-digit' });
  const summary = episode.tries ? t('Since {0} · {1}', [since, tn('{0} try', '{0} tries', episode.tries)]) : t('Since {0}', [since]);
  const meta = el('button', 'recovery-episode-meta') as HTMLButtonElement;
  meta.type = 'button';
  meta.dataset.episode = signature;
  meta.setAttribute('aria-expanded', String(expanded));
  meta.setAttribute('aria-controls', 'recoveryEpisodeList');
  meta.title = expanded ? t('Hide what was tried') : t('Show what was tried');
  meta.setAttribute('aria-label', `${summary}. ${meta.title}`);
  meta.append(el('span', '', summary), disclosureChevron());
  meta.onclick = () => {
    if (expandedRecoveryEpisodes.has(sessionId)) expandedRecoveryEpisodes.delete(sessionId);
    else expandedRecoveryEpisodes.add(sessionId);
    paintRecoveryStatus();
    host.querySelector<HTMLElement>('.recovery-episode-meta')?.focus();
  };
  // Before the countdown and the row's own actions, after what is happening now, which shows on one
  // line here: its full words are the label's tooltip and the first line of the list.
  const label = row.querySelector<HTMLElement>('.queue-label');
  if (label) label.title = label.textContent ?? '';
  label?.after(meta);
  if (!expanded) return;
  const items = el('div', 'recovery-episode-list background-exec-list');
  items.id = 'recoveryEpisodeList';
  items.setAttribute('role', 'list');
  for (const item of [...episode.items].reverse()) {
    const line = el('div', 'recovery-episode-item');
    line.setAttribute('role', 'listitem');
    const time = document.createElement('time');
    time.dateTime = new Date(item.time).toISOString();
    time.textContent = new Date(item.time).toLocaleTimeString(currentLanguage(), { hour: 'numeric', minute: '2-digit' });
    line.append(time, el('span', '', episodeItemText(item)));
    items.append(line);
  }
  row.after(items);
}

/** The live deadline takes precedence over the existing dismissible repair receipt. */
function paintRecoveryStatus(): boolean {
  // The rows below are redrawn while a turn ticks; keyboard focus on the episode control stays put.
  const focusedMeta = document.activeElement instanceof HTMLElement && document.activeElement.matches('#recoveryStatus .recovery-episode-meta');
  const shown = paintRecoveryRows();
  const host = $('recoveryStatus');
  const sessionId = selectedId;
  const episode = detailFor === selectedId ? recoveryEpisode(events) : null;
  const countdowns = selectedId && controlledSessionId === selectedId && controlledSelection === selectionGeneration ? controlledRecovery : [];
  const live = episode && (episode.current || countdowns.length) ? episode : null;
  if (sessionId && !live) expandedRecoveryEpisodes.delete(sessionId);
  // Nothing scheduled and no receipt or note shown, but the chat is still where ChatGPT's error or a
  // failed turn left it: that stays in view until the chat works again or the person dismisses it. A
  // reload keeps its own short receipt, and the app's notes their own row.
  const lastItem = live?.items.at(-1);
  if (host.hidden && live && sessionId && lastItem && (lastItem.kind === 'error' || lastItem.kind === 'turn')) {
    const last = lastItem;
    const revision = JSON.stringify(['episode', live.since, last.time, last.text]);
    if (dismissedRecoveryNotices.get(sessionId) !== revision) {
      const row = el('div', 'recovery-notice');
      row.append(icon(live.stopped ? 'i-warning' : 'i-pulse'), el('span', 'queue-label', episodeItemText(last)),
        dockAction(() => t('Dismiss recovery notice'), 'i-x', () => {
          dismissedRecoveryNotices.set(sessionId, revision);
          host.hidden = true; host.replaceChildren();
        }));
      host.replaceChildren(row);
      host.hidden = false;
    }
  }
  if (!host.hidden) {
    const stopped = !!live && (live.stopped || countdowns.some(countdown => countdown.kind === 'pickup-stopped' && countdown.exhausted === true));
    decorateRecoveryEpisode(host, live, sessionId, stopped);
    const row = host.querySelector<HTMLElement>('.recovery-notice');
    const glyph = row?.querySelector(':scope > .ico');
    if (glyph) setIcon(glyph, stopped ? 'i-warning' : 'i-pulse');
    const meta = host.querySelector<HTMLElement>('.recovery-episode-meta');
    if (focusedMeta && meta && document.activeElement !== meta) meta.focus({ preventScroll: true });
  }
  return shown;
}

function paintRecoveryRows(): boolean {
  const host = $('recoveryStatus');
  const countdowns = selectedId && controlledSessionId === selectedId && controlledSelection === selectionGeneration ? controlledRecovery : [];
  const sessionForCountdown = controlledSessionId;
  // #1032: the user may keep a visibly working answer from being reloaded. Main refuses once the
  // browser has claimed the reload, and a later question gets its own again.
  const cancelReload = (countdown: RecoveryCountdown) => countdown.kind === 'assistant-error' && sessionForCountdown
    ? dockAction(() => t("Don't reload this answer"), 'i-x', async () => {
      const cancelled = await run(api.cancelRecovery(sessionForCountdown));
      if (cancelled === false) toast(t('The reload has already started.'));
      await refreshSessionControls();
    })
    : null;
  // 2026-10-31: a chat whose next step was not picked up gets one click to go on: the waiting
  // Continue as an ordinary message, or a queued message or Goal/Loop step tried again at once.
  const pickupNowAction = (countdown: RecoveryCountdown) => {
    if (countdown.kind !== 'pickup-stopped' || !sessionForCountdown || !countdown.next) return null;
    const continuing = countdown.next === 'continue';
    // Tries used up: only a waiting Continue can still go, as an ordinary message (CodeRabbit on #1979).
    if (countdown.exhausted && !continuing) return null;
    const shown = { next: countdown.next, stoppedAt: countdown.deadline };
    const generation = selectionGeneration;
    const button = el('button', 'dock-action is-labelled') as HTMLButtonElement;
    button.type = 'button';
    ui(button, 'title', () => continuing ? t('Send the waiting Continue now, as an ordinary message') : t('Try to send the waiting step now'));
    button.append(icon(continuing ? 'i-play' : 'i-retry'), el('span', '', () => continuing ? t('Continue now') : t('Try now')));
    button.onclick = async () => {
      button.disabled = true;
      try {
        const done = await run(api.pickupNow(sessionForCountdown, shown));
        // Another chat selected meanwhile: its view gets no word about this one (CodeRabbit on #1979).
        if (done && generation === selectionGeneration) toast(pickupNowWords(done));
        await refreshSessionControls();
      } finally { button.disabled = false; }
    };
    return button;
  };
  if (renderRecoveryCountdowns(host, countdowns, Date.now(), countdown => cancelReload(countdown) ?? pickupNowAction(countdown))) return true;
  const recovery = detailFor === selectedId ? [...events].reverse().find(event => event.source === 'app' && event.kind === 'progress' && event.progressId?.startsWith('browser-repair:')) : undefined;
  const sessionId = selectedId;
  const revision = recovery?.kind === 'progress' ? JSON.stringify([recovery.progressId, recovery.time, recovery.message.text]) : '';
  // Once the next question/turn is recorded, the old reload remains history.
  // Removing the live Continue countdown must not revive its earlier receipt.
  const advanced = recovery && events.some(event => positionOf(event) > positionOf(recovery) &&
    ((event.kind === 'turn_start' && event.turnId !== recovery.turnId) ||
      (event.kind === 'user_message' && event.source === 'extension')));
  // A later step of the same episode (ChatGPT's error, a stop note) is what is happening now: the
  // reload's receipt gives way to it (CodeRabbit on #2062).
  const newest = recovery?.kind === 'progress' ? recoveryEpisode(events)?.items.at(-1) : undefined;
  const superseded = !!newest && recovery?.kind === 'progress' && newest.time > (recovery.updatedAt ?? recovery.time);
  host.hidden = !recovery || !!advanced || superseded || Date.now() - recovery.time > 120000 || (!!sessionId && dismissedRecoveryNotices.get(sessionId) === revision);
  host.replaceChildren();
  if (host.hidden) return paintRecoveryVerdict(host, sessionId);
  if (!host.hidden && recovery?.kind === 'progress') {
    const row = el('div', 'recovery-notice');
    row.append(icon('i-pulse'), el('span', 'queue-label', () => repairRowText(recovery.message.text)),
      dockAction(() => t('Dismiss recovery notice'), 'i-x', () => {
        if (sessionId) dismissedRecoveryNotices.set(sessionId, revision);
        host.hidden = true; host.replaceChildren();
      }));
    host.append(row);
  }
  return false;
}

/**
 * The app's latest verdict about this chat, kept in view until the chat works again.
 *
 * A stopped chat used to be explained only by a note in its timeline — "this chat stopped",
 * "stopped reloading", "could not restart it automatically: …" — which scrolls away, while the
 * repair line above disappears after two minutes. On 2026-09-26 a prime sat stopped for hours
 * with every reason written somewhere nobody was looking. The newest app note (never a handoff
 * note) stays here until a newer question or turn supersedes it, or it is dismissed.
 */
/** Per shown stop note: how long the chat's newest answer was when the note first showed. */
/** A note's sentence: in the person's language when it names one the app can translate, as recorded otherwise (#2343). */
function noteText(event: Extract<SessionEvent, { kind: 'note' }>): string {
  return isAppNoteKey(event.key) ? t(event.key, event.args ?? []) : event.message.text;
}
const verdictAnswerChars = new Map<string, number>();
function paintRecoveryVerdict(host: HTMLElement, sessionId: string | null): boolean {
  const verdict = detailFor === selectedId ? [...events].reverse().find(event => event.source === 'app' && event.kind === 'note' && !event.continuation) : undefined;
  if (verdict?.kind !== 'note') return false;
  const revision = JSON.stringify(['note', verdict.time, verdict.message.text]);
  // An answer begun before the note that keeps growing is the chat working (CodeRabbit on #2062): its
  // length when the note was first shown is the baseline; only more text counts, not a markup revision.
  const answer = [...events].reverse().find(event => event.kind === 'assistant_message' && event.source === 'extension');
  const answerChars = answer?.kind === 'assistant_message' ? answer.message.chars ?? answer.message.text.length : 0;
  const key = `${sessionId ?? ''}\u0000${revision}`;
  if (!verdictAnswerChars.has(key)) verdictAnswerChars.set(key, answerChars);
  const grew = answerChars > verdictAnswerChars.get(key)!;
  // The chat moved on after the note the way the episode counts it (#1883): a new turn or message, an
  // answer from the page, or a tool call (CodeRabbit on #2062).
  const superseded = events.some(event => positionOf(event) > positionOf(verdict) &&
    (event.kind === 'turn_start' || event.kind === 'tool_call' || (event.kind === 'user_message' && event.source === 'extension') ||
      (event.kind === 'assistant_message' && event.source === 'extension')));
  if (superseded || grew || (!!sessionId && dismissedRecoveryNotices.get(sessionId) === revision)) return false;
  const row = el('div', 'recovery-notice');
  row.append(icon('i-pulse'), el('span', 'queue-label', () => noteText(verdict)),
    dockAction(() => t('Dismiss recovery notice'), 'i-x', () => {
      if (sessionId) dismissedRecoveryNotices.set(sessionId, revision);
      host.hidden = true; host.replaceChildren();
    }));
  host.append(row);
  host.hidden = false;
  return false;
}

/**
 * Each turn opens with how long it has worked, as in Codex: "Working for 12s" live on the turn in
 * progress, "Worked for 17s" once the page reports its end. The live line mirrors the status caption
 * (same text, same clock) and the header no longer repeats it; earlier completed turns keep a still
 * line. Nothing folds. A running turn with no row on screen yet (just sent, or a page that reports no
 * turn) shows its line right after your pending message, where the turn will begin, so the line is
 * born in place instead of appearing in the header and moving. A finished turn with no row on screen
 * (an empty chat, a folded Compact & Resume) keeps the caption in the header.
 */
const turnStatusLine = turnLine('turn-worked turn-status');
/** The latest question's line when the app gave up on its unfinished turn (#1787): red, no clock. */
const turnStoppedLine = turnLine('turn-worked turn-stopped');
/** Whether the rows were last drawn with the stopped line, so a change of that state redraws them. */
let turnStoppedShown = false;
/** The stopped state a redraw was last asked for; null once the rows match. */
let turnStoppedAsked: boolean | null = null;

/*
 * What the turn is doing right now, as the last row of its work, where the next thing will appear,
 * as ChatGPT and Claude show it: the tool call running in this app ("Running npm test", with its own
 * clock once it lasts), else the step ChatGPT's own page names ("Searching the web"), else
 * "Thinking". Streaming prose needs no row; it is the feedback. A call only reaches the list once it
 * has finished, so without this a long command read as an idle chat.
 */
/**
 * The hours and minutes in front of a running clock's seconds ("6h 12m ", "4m ", or nothing). A
 * six-hour turn read "Working for 372m 3s" until 2.1.46.
 */
function clockPrefix(seconds: number): string {
  const hours = Math.floor(seconds / 3600), minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${t('{0}h', [hours])} ${t('{0}m', [minutes])} `;
  return seconds >= 60 ? `${t('{0}m', [minutes])} ` : '';
}
/** Whether the latest turn was working at the last paint; the status line's class is never cleared. */
let turnWorking = false;
/** A redraw is scheduled to retire the running turn's lines after it ended. */
let staleTurnRedraw = false;
const turnNow = el('p', 'meta is-progress thinking-line turn-now');
const turnNowIcon = el('span', 'turn-now-icon');
const turnNowText = el('span', 'turn-now-text');
const turnNowTime = el('span', 'turn-now-time');
const turnNowBody = el('span', 'turn-now-body');
turnNowBody.append(turnNowText, turnNowTime);
turnNow.append(turnNowIcon, turnNowBody);
turnNow.hidden = true;
let runningTools: RunningToolActivity[] = [];
let runningToolsFor: string | null = null;
let runningToolsAt = 0;
let runningToolsEvents = -1;
let runningToolsRequest = 0;
let backgroundProcesses: RunningExecProcess[] = [];
let backgroundProcessesFor: string | null = null;
let backgroundProcessesRequest = 0;
let backgroundProcessClock: number | null = null;
let backgroundProcessStopping: string | null = null;
let backgroundProcessFocusAfterRefresh: { session: string; selection: number } | null = null;
const expandedBackgroundProcessSessions = new Set<string>();

function backgroundProcessKey(row: RunningExecProcess): string {
  return row.processId + ':' + row.incarnation;
}

function backgroundCommand(command: string): string {
  const compact = command.replace(/\s+/g, ' ').trim();
  return compact.length > 120 ? compact.slice(0, 117) + '…' : compact;
}

/** "45s", "4m 5s", "6h 12m", then "3d 4h": a process left running for days never reads "72h 4m". */
function backgroundElapsed(startedAt: number): string {
  return elapsedDurationText((Date.now() - startedAt) / 1000, 2);
}

function syncBackgroundProcessClock(visible: boolean): void {
  if (visible && backgroundProcessClock === null) {
    backgroundProcessClock = window.setInterval(() => paintBackgroundProcessTimes(), 1_000);
  } else if (!visible && backgroundProcessClock !== null) {
    window.clearInterval(backgroundProcessClock);
    backgroundProcessClock = null;
  }
}

function sortedBackgroundProcesses(): RunningExecProcess[] {
  return backgroundProcessesFor === selectedId
    ? [...backgroundProcesses].sort((a, b) => a.startedAt - b.startedAt)
    : [];
}

function paintBackgroundProcessTimes(): void {
  const rows = sortedBackgroundProcesses();
  if (!selectedId || !rows.length) return;
  const first = rows[0]!;
  const host = $('backgroundExecStatus');
  ui(host.querySelector<HTMLElement>('.background-exec-time')!, 'textContent', () => t('Running for {0}', [backgroundElapsed(first.startedAt)]));
  $('backgroundExecList').querySelectorAll<HTMLElement>('.background-exec-process-time').forEach(time => {
    const startedAt = Number(time.dataset.startedAt);
    if (Number.isFinite(startedAt)) ui(time, 'textContent', () => t('Running for {0}', [backgroundElapsed(startedAt)]));
  });
}

async function stopBackgroundProcess(row: RunningExecProcess, restoreFocus: boolean): Promise<void> {
  if (!selectedId || backgroundProcessStopping !== null) return;
  const session = selectedId;
  if (restoreFocus) backgroundProcessFocusAfterRefresh = { session, selection: selectionGeneration };
  backgroundProcessStopping = backgroundProcessKey(row);
  paintBackgroundProcessStops();
  const reply = await api.stopProcess(session, row.processId, row.incarnation);
  if (session !== selectedId) {
    if (backgroundProcessFocusAfterRefresh?.session === session) backgroundProcessFocusAfterRefresh = null;
    return;
  }
  backgroundProcessStopping = null;
  paintBackgroundProcessStops();
  if (!reply.ok || !reply.data) {
    toast(reply.ok ? t('Background process is no longer running') : t(reply.error));
    refreshBackgroundProcesses();
    return;
  }
  refreshBackgroundProcesses();
}

function backgroundProcessStopLabel(row: RunningExecProcess): string {
  const command = backgroundCommand(row.command);
  return t('Stop background process') + ': #' + row.processId + (command ? ' ' + command : '');
}

function configureBackgroundProcessStop(stop: HTMLButtonElement, row: RunningExecProcess): void {
  ui(stop, 'title', () => t('Stop background process'));
  ui(stop, 'aria-label', () => backgroundProcessStopLabel(row));
  const label = stop.querySelector<HTMLElement>('span');
  if (label) ui(label, 'textContent', () => t('Stop'));
  stop.disabled = backgroundProcessStopping !== null;
  stop.onclick = event => {
    event.stopPropagation();
    void stopBackgroundProcess(row, event.detail === 0);
  };
}

/** Output: the command's output, read-only, in a Terminal dock tab (#1920). */
/** Only when this app offers agent output: an older preload or a fixture shows no Output (CodeRabbit on #2052). */
function agentOutputAvailable(): boolean {
  return typeof (window.api as { agentOutputOpen?: unknown }).agentOutputOpen === 'function';
}
function backgroundProcessOutputButton(row: RunningExecProcess): HTMLButtonElement {
  const button = el('button', 'background-exec-output') as HTMLButtonElement;
  button.type = 'button';
  // Which process and incarnation it opens, so a repaint can give a keyboard user the same button back.
  button.dataset.process = `${row.processId}:${row.incarnation}`;
  button.append(icon('i-terminal'), el('span', '', () => t('Output')));
  ui(button, 'title', () => t('Show this command\'s output, read-only'));
  ui(button, 'aria-label', () => t('Show the output of {0}, read-only', [backgroundCommand(row.command) || '#' + row.processId]));
  button.onclick = event => {
    event.stopPropagation();
    const sessionId = selectedId;
    if (!sessionId || !workspaceTerminal) return;
    if (workspaceTerminal.openAgentOutput({ sessionId, processId: row.processId, incarnation: row.incarnation, command: row.command })) {
      openBottomTerminalWithoutNewShell();
    }
  };
  return button;
}

function paintBackgroundProcessStops(): void {
  const disabled = backgroundProcessStopping !== null;
  $('backgroundExecStatus').querySelectorAll<HTMLButtonElement>('.background-exec-stop').forEach(stop => { stop.disabled = disabled; });
  $('backgroundExecList').querySelectorAll<HTMLButtonElement>('.background-exec-stop').forEach(stop => { stop.disabled = disabled; });
}

function paintBackgroundProcesses(): void {
  const host = $('backgroundExecStatus');
  const liveStatus = $('backgroundExecLiveStatus');
  const list = $('backgroundExecList');
  const rows = sortedBackgroundProcesses();
  // A repaint replaces the Output buttons: the focused one is found again afterwards (CodeRabbit on #2052).
  const focusedOutput = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>('.background-exec-output')?.dataset.process;
  if (!selectedId || !rows.length) {
    if (selectedId) expandedBackgroundProcessSessions.delete(selectedId);
    host.hidden = true;
    host.removeAttribute('title');
    host.removeAttribute('aria-expanded');
    host.removeAttribute('aria-controls');
    host.removeAttribute('tabindex');
    host.setAttribute('role', 'status');
    host.classList.remove('is-expandable', 'is-expanded');
    host.onclick = null;
    host.onkeydown = null;
    list.hidden = true;
    list.replaceChildren();
    liveStatus.textContent = '';
    liveStatus.hidden = true;
    syncBackgroundProcessClock(false);
    return;
  }
  const first = rows[0]!;
  const multiple = rows.length > 1;
  if (!multiple) expandedBackgroundProcessSessions.delete(selectedId);
  const expanded = multiple && expandedBackgroundProcessSessions.has(selectedId);
  const command = backgroundCommand(first.command) || '#' + first.processId;
  ui(host.querySelector<HTMLElement>('.queue-label')!, 'textContent', () => rows.length === 1
    ? t('Background process running · {0}', [command])
    : tn('{0} background process running', '{0} background processes running', rows.length));
  // Native title tooltips reset while hovered when their text changes. Keep this attribute
  // lifecycle-stable; the visible elapsed labels still tick once per second.
  host.title = rows.map(row => '#' + row.processId + ' ' + backgroundCommand(row.command)).join('\n');
  liveStatus.hidden = !multiple;
  liveStatus.textContent = multiple ? tn('{0} background process running', '{0} background processes running', rows.length) : '';
  const stop = host.querySelector<HTMLButtonElement>('.background-exec-stop')!;
  stop.hidden = multiple;
  configureBackgroundProcessStop(stop, first);
  // The same process keeps its button: a press that spans a repaint (every 400 ms while a chat works)
  // still lands on it (CodeRabbit on #2052).
  const outputKey = `${first.processId}:${first.incarnation}`;
  const shownOutput = host.querySelector<HTMLElement>('.background-exec-output');
  const keepOutput = !multiple && agentOutputAvailable();
  if (shownOutput && (!keepOutput || shownOutput.dataset.process !== outputKey)) shownOutput.remove();
  if (keepOutput && (!shownOutput || shownOutput.dataset.process !== outputKey)) stop.before(backgroundProcessOutputButton(first));
  const chevron = host.querySelector<HTMLElement>('.background-exec-chevron')!;
  chevron.hidden = !multiple;
  host.classList.toggle('is-expandable', multiple);
  host.classList.toggle('is-expanded', expanded);
  if (multiple) {
    host.setAttribute('role', 'button');
    host.setAttribute('aria-expanded', String(expanded));
    host.setAttribute('aria-controls', 'backgroundExecList');
    host.tabIndex = 0;
    const toggle = () => {
      if (!selectedId) return;
      if (expandedBackgroundProcessSessions.has(selectedId)) expandedBackgroundProcessSessions.delete(selectedId);
      else expandedBackgroundProcessSessions.add(selectedId);
      paintBackgroundProcesses();
    };
    host.onclick = event => {
      if ((event.target as HTMLElement).closest('button')) return;
      toggle();
    };
    host.onkeydown = event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      toggle();
    };
  } else {
    host.setAttribute('role', 'status');
    host.removeAttribute('aria-expanded');
    host.removeAttribute('aria-controls');
    host.removeAttribute('tabindex');
    host.onclick = null;
    host.onkeydown = null;
  }
  list.hidden = !expanded;
  // Each row keeps its Output button while its process and incarnation are the same, so a press that
  // spans a repaint still lands (CodeRabbit on #2052).
  const keptOutputs = new Map([...list.querySelectorAll<HTMLButtonElement>('.background-exec-output')]
    .map(button => [button.dataset.process ?? '', button] as const));
  list.replaceChildren();
  if (expanded) {
    for (const row of rows) {
      const item = el('div', 'background-exec-process');
      item.setAttribute('role', 'listitem');
      item.dataset.processId = String(row.processId);
      item.dataset.incarnation = String(row.incarnation);
      item.title = row.command;
      const compactCommand = backgroundCommand(row.command);
      const itemCommand = el('span', 'background-exec-process-command', '#' + row.processId + (compactCommand ? ' ' + compactCommand : ''));
      const itemTime = el('span', 'background-exec-time background-exec-process-time');
      itemTime.dataset.startedAt = String(row.startedAt);
      const itemStop = el('button', 'background-exec-stop') as HTMLButtonElement;
      itemStop.type = 'button';
      const stopIcon = el('i', 'ico ph ph-power');
      stopIcon.setAttribute('aria-hidden', 'true');
      itemStop.append(stopIcon, el('span'));
      configureBackgroundProcessStop(itemStop, row);
      const output = agentOutputAvailable()
        ? keptOutputs.get(`${row.processId}:${row.incarnation}`) ?? backgroundProcessOutputButton(row) : null;
      item.append(itemCommand, itemTime, ...(output ? [output] : []), itemStop);
      list.append(item);
    }
  }
  host.hidden = false;
  if (focusedOutput && !host.contains(document.activeElement) && !list.contains(document.activeElement)) {
    [...host.querySelectorAll<HTMLElement>('.background-exec-output'), ...list.querySelectorAll<HTMLElement>('.background-exec-output')]
      .find(button => button.dataset.process === focusedOutput)?.focus();
  }
  paintBackgroundProcessTimes();
  syncBackgroundProcessClock(true);
}

function refreshBackgroundProcesses(): void {
  const session = selectedId;
  const request = ++backgroundProcessesRequest;
  if (!session) {
    backgroundProcesses = [];
    backgroundProcessesFor = null;
    backgroundProcessStopping = null;
    paintBackgroundProcesses();
    return;
  }
  void api.runningProcesses(session).then(reply => {
    if (request !== backgroundProcessesRequest || session !== selectedId) return;
    // Older preloads and isolated UI fixtures may not implement this new read yet. Treat a
    // successful-but-non-array payload as no projection instead of throwing from presentation.
    backgroundProcesses = reply.ok && Array.isArray(reply.data) ? reply.data : [];
    backgroundProcessesFor = session;
    if (!backgroundProcesses.some(row => backgroundProcessKey(row) === backgroundProcessStopping)) backgroundProcessStopping = null;
    paintBackgroundProcesses();
    const focus = backgroundProcessFocusAfterRefresh;
    if (focus?.session === session) {
      backgroundProcessFocusAfterRefresh = null;
      if (focus.selection === selectionGeneration && !$('composerDock').hidden) {
        const rows = sortedBackgroundProcesses();
        if (rows.length > 1) $('backgroundExecStatus').focus();
        else if (rows.length === 1) $('backgroundExecStatus').querySelector<HTMLButtonElement>('.background-exec-stop')?.focus();
      }
    }
  });
}
/**
 * Prose speaks for itself only while it is being written. Interim paragraphs stay "streaming" once
 * finished, so what counts is whether its text changed in the last moments, not its state.
 */
let proseSeen: { key: string; chars: number; changedAt: number } | null = null;
const PROSE_QUIET_MS = 2500;
function proseMoving(event: Extract<SessionEvent, { kind: 'assistant_message' }>): boolean {
  const key = event.messageId ?? `seq:${event.seq}`;
  const chars = event.message.chars ?? event.message.text.length;
  if (proseSeen?.key !== key || proseSeen.chars !== chars) proseSeen = { key, chars, changedAt: Date.now() };
  return Date.now() - proseSeen.changedAt < PROSE_QUIET_MS;
}
/**
 * ChatGPT names its own steps in the progressive ("Searching…", "Reading…"); a finished one does not
 * describe now. This reads English wording only: on a ChatGPT page in another language no label
 * matches and the row says "Thinking", which is always true. The page reports no
 * language-independent "in progress" for a step, and taking the newest step by position would
 * show a finished one ("Searched 3 websites") as if it were running. Calls this app runs do not
 * depend on it.
 */
const NATIVE_STEP_NOW = /^\S+ing\b/i;

/**
 * What the turn is doing now. ChatGPT's own words for it come first, as its page shows them ("Reading
 * the notes to finish the comparison…", in the page's language): the open thought the turn's outline
 * carries. A call of this app that runs meanwhile lends them its icon and clock; without ChatGPT's
 * words it names itself. A ChatGPT step wears the globe its rows use. Thinking is not a step and does
 * not look like one: it shows ChatGPT's own sign for it, a white dot that breathes.
 */
function liveActivity(): { text: string; icon: string; working: boolean; since?: number } | null {
  const call = runningToolsFor === selectedId ? runningTools.at(-1) : undefined;
  const open = tracesFor === selectedId ? openTurnId(events) : null;
  const said = open ? traces[open]?.findLast(item => item.kind === 'now') : undefined;
  if (said?.kind === 'now') {
    return call ? { text: said.text, icon: KIND_ICON[call.kind] ?? KIND_ICON.other, working: true, since: call.since }
      : { text: said.text, icon: '', working: false };
  }
  if (call) return { text: localToolTitle(call.title), icon: KIND_ICON[call.kind] ?? KIND_ICON.other, working: true, since: call.since };
  const thinking = { text: t('Thinking'), icon: '', working: false };
  // A message not yet recorded opens a turn that has done nothing visible so far.
  if (messageOnItsWay()) return thinking;
  let asked = Number.NEGATIVE_INFINITY;
  for (const event of events) if (event.kind === 'user_message') asked = Math.max(asked, event.time);
  let newest: SessionEvent | undefined;
  for (const event of events) {
    if (event.time < asked || !['assistant_message', 'tool_call', 'page_tool', 'progress'].includes(event.kind)) continue;
    if (!newest || event.time >= newest.time) newest = event;
  }
  if (newest?.kind === 'assistant_message' && proseMoving(newest)) {
    // Prose being written speaks for itself once all of it shows. While a block is held back (a long
    // code block, a table, a list), nothing on screen moves: Thinking says the turn still works.
    const writing = messageBeingWritten();
    if (writing?.seq !== newest.seq || (writing.shown.trim() && !newest.message.text.slice(writing.shown.length).trim())) return null;
  }
  if (newest?.kind === 'page_tool' && NATIVE_STEP_NOW.test(newest.label)) return { text: newest.label, icon: 'i-globe', working: true, since: newest.time };
  return thinking;
}

function paintTurnNow(): void {
  const now = turnStatusLine.classList.contains('is-working') ? liveActivity() : null;
  const text = now?.text ?? '';
  if (now && turnNowIcon.dataset.icon !== now.icon) {
    turnNowIcon.dataset.icon = now.icon;
    turnNowIcon.replaceChildren(...(now.icon ? [icon(now.icon)] : []));
  }
  turnNow.classList.toggle('is-thinking', now !== null && !now.working);
  if (turnNow.dataset.text !== text) {
    turnNow.dataset.text = text;
    turnNowText.textContent = text;
    turnNowText.title = text;
    // A new step fades in; restarting the animation needs the class off for one style pass.
    turnNow.classList.remove('is-new');
    void turnNow.offsetWidth;
    if (text) turnNow.classList.add('is-new');
  }
  const seconds = now?.since === undefined ? 0 : Math.max(0, Math.floor((Date.now() - now.since) / 1000));
  // Short steps keep no clock; the one worth watching is the one that lasts.
  turnNowTime.textContent = seconds >= 3
    ? `${clockPrefix(seconds)}${seconds % 60}s` : '';
  turnNow.hidden = !text;
}

/**
 * Asks, at most once a second while the chat works, what its tool calls are doing, and again as
 * soon as new rows arrive, so a call that just finished never reads as running beside its own row.
 */
function pollRunningTools(): void {
  const summary = sessions.find(entry => entry.id === selectedId);
  if (!summary || !turnStatusLine.classList.contains('is-working')) {
    const had = runningTools.length > 0;
    runningTools = [];
    if (had) paintPendingInputs();
    return;
  }
  if (Date.now() - runningToolsAt < 900 && events.length === runningToolsEvents) return;
  runningToolsAt = Date.now();
  runningToolsEvents = events.length;
  const conversationIds = [...new Set([summary.conversationId, ...summary.chatIds].filter((id): id is string => !!id))].slice(0, 16);
  if (!conversationIds.length) return;
  const request = ++runningToolsRequest, session = selectedId;
  void api.runningTools(conversationIds).then(reply => {
    if (request !== runningToolsRequest || session !== selectedId) return;
    const had = runningTools.length > 0;
    runningTools = reply.ok ? reply.data : [];
    runningToolsFor = session;
    paintTurnNow();
    if (had !== runningTools.length > 0) paintPendingInputs();
  });
}

/** A turn line: the text sits in its own span so the working shimmer spans the words, not the rule. */
function turnLine(className: string): HTMLElement {
  const line = el('div', className);
  line.append(el('span', 'turn-worked-label'));
  return line;
}
const workedLines = new Map<string, HTMLElement>();

interface ExchangeSegment {
  seconds: number;
  steered: boolean;
}

/**
 * Sequences of `user_message` events that steered a running turn — either backed by a `turn_end`
 * with `continued: true`, or observed arriving into the currently open turn before its end is logged.
 */
function steeredUserMessages(list: readonly SessionEvent[]): Set<number> {
  const steered = new Set<number>();
  const turnStartTimes = new Map<string, number>();
  const turnOriginTimes = new Map<string, number>();
  const endedTurns = new Set<string>();
  const nextTurnStarts: number[] = [];
  let latestClosedEnd = Number.NEGATIVE_INFINITY;
  for (const event of list) {
    if (event.turnId && event.kind !== 'turn_end') {
      const seen = turnOriginTimes.get(event.turnId);
      if (seen === undefined || event.time < seen) turnOriginTimes.set(event.turnId, event.time);
    }
    if (event.kind === 'turn_start') {
      nextTurnStarts.push(event.time);
      if (event.turnId) {
        const prev = turnStartTimes.get(event.turnId);
        if (prev === undefined || event.time < prev) turnStartTimes.set(event.turnId, event.time);
      }
    } else if (event.kind === 'turn_end') {
      if (event.turnId) endedTurns.add(event.turnId);
      if (event.continued !== true) latestClosedEnd = Math.max(latestClosedEnd, event.time);
    }
  }
  nextTurnStarts.sort((a, b) => a - b);
  const asks = list
    .filter((event): event is Extract<SessionEvent, { kind: 'user_message' }> => event.kind === 'user_message')
    .sort((a, b) => a.time - b.time || a.seq - b.seq);

  for (const event of list) {
    if (event.kind !== 'turn_end' || event.continued !== true) continue;
    const tStart = event.turnId ? (turnStartTimes.get(event.turnId) ?? turnOriginTimes.get(event.turnId)) : undefined;
    let prevClosed = Number.NEGATIVE_INFINITY;
    for (const candidate of list) {
      if (candidate.kind === 'turn_end' && candidate.continued !== true && candidate.time < event.time) {
        prevClosed = Math.max(prevClosed, candidate.time);
      }
    }
    const nextStart = nextTurnStarts.find(at => at > (tStart ?? event.time) && at >= event.time) ?? event.time;
    const windowEnd = Math.max(event.time, nextStart);
    const windowStart = Math.max(tStart ?? Number.NEGATIVE_INFINITY, prevClosed);
    const candidates = asks.filter((ask, idx) => {
      if (ask.automatic || ask.time > windowEnd || ask.time < windowStart) return false;
      if (ask.time === windowStart && idx === 0) return false;
      if (event.turnId && ask.turnId === event.turnId && idx === 0) return false;
      if (idx > 0) return true;
      return tStart !== undefined && list.some(prior =>
        prior.turnId === event.turnId && prior.time < ask.time &&
        (prior.kind === 'assistant_message' || prior.kind === 'tool_call' || prior.kind === 'page_tool' || prior.kind === 'progress')
      );
    });
    const match = candidates.at(-1);
    if (match) steered.add(match.seq);
  }

  const open = openTurnId(list);
  if (open && !endedTurns.has(open)) {
    const openStart = turnStartTimes.get(open);
    if (openStart !== undefined) {
      const asksAfterClosed = asks.filter(ask => ask.time > latestClosedEnd);
      const lastAsk = asksAfterClosed.at(-1);
      if (lastAsk && asksAfterClosed.length >= 2 && !lastAsk.automatic && lastAsk.turnId !== open && lastAsk.time > openStart) {
        steered.add(lastAsk.seq);
      }
    }
  }
  return steered;
}

/**
 * How long each of your messages was worked on, keyed by the message's time: from it to the last
 * end the page reported before your next message (a completed turn end, a continued steer boundary,
 * or ChatGPT's final answer, whichever came later). Anchored to your messages rather than ChatGPT's
 * turn ids, which a page can report empty or leave off the rows that did the work.
 */
function exchangeSegments(list: readonly SessionEvent[], steeredAsks: ReadonlySet<number>): Map<number, ExchangeSegment> {
  const asks = list
    .filter((event): event is Extract<SessionEvent, { kind: 'user_message' }> => event.kind === 'user_message')
    .sort((a, b) => a.time - b.time || a.seq - b.seq);
  const turnStartTimes = new Map<string, number>();
  for (const event of list) {
    if (!event.turnId || event.kind === 'turn_end') continue;
    const prev = turnStartTimes.get(event.turnId);
    if (prev === undefined || (event.kind === 'turn_start' ? event.time <= prev : event.time < prev)) {
      turnStartTimes.set(event.turnId, event.time);
    }
  }
  const segments = new Map<number, ExchangeSegment>();
  asks.forEach((ask, index) => {
    const asked = ask.time;
    const nextAsk = asks[index + 1];
    const next = nextAsk?.time ?? Number.POSITIVE_INFINITY;
    let endedCompletedOrFinal = -1;
    let endedContinued = -1;
    for (const event of list) {
      if (event.kind === 'assistant_message' && event.final) {
        const at = event.finalObservedAt ?? event.time;
        if (at >= asked && at < next) endedCompletedOrFinal = Math.max(endedCompletedOrFinal, at);
        continue;
      }
      if (event.kind !== 'turn_end') continue;
      if (event.continued === true) {
        const startAt = event.turnId ? turnStartTimes.get(event.turnId) : undefined;
        const inWindow = event.time >= asked && event.time < next;
        const rotatedRightAfterNext = !inWindow && event.time >= next && next < Number.POSITIVE_INFINITY &&
          startAt !== undefined && startAt >= asked && startAt < next;
        if (inWindow || rotatedRightAfterNext) {
          endedContinued = Math.max(endedContinued, inWindow ? event.time : next);
        }
        continue;
      }
      if (event.outcome === 'completed' && event.time >= asked && event.time < next) {
        endedCompletedOrFinal = Math.max(endedCompletedOrFinal, event.time);
      }
    }
    const ended = Math.max(endedCompletedOrFinal, endedContinued);
    if (ended >= asked) {
      segments.set(asked, {
        seconds: Math.floor((ended - asked) / 1000),
        steered: endedContinued >= endedCompletedOrFinal && nextAsk !== undefined && !nextAsk.automatic && steeredAsks.has(nextAsk.seq)
      });
    }
  });
  return segments;
}

function workedLine(asked: number, seconds: number, steered = false): HTMLElement {
  const line = workedLines.get(String(asked)) ?? turnLine('turn-worked');
  line.classList.toggle('is-steered', steered);
  ui(line.firstElementChild as HTMLElement, 'textContent', () => steered
    ? t("Worked for {0}{1}s · steered", [clockPrefix(seconds), seconds % 60])
    : t("{0} for {1}{2}s", [t("Worked"), clockPrefix(seconds), seconds % 60]));
  workedLines.set(String(asked), line);
  return line;
}

/**
 * Opens each of your messages' work with its line, right after the message: the last one shows the
 * live caption while the chat works, earlier ones how long they worked. A message still in the
 * outbox (or work with no message of yours on screen) has the live line parked after the outbox.
 */
function placeTurnLines(rows: HTMLElement[], workedSegments: ReadonlyMap<number, ExchangeSegment>): void {
  const status = deps.state()?.config.ui.developerMode ? null : stateLine();
  const working = status?.working === true;
  turnWorking = working;
  const stopped = !working && status?.tone === 'is-bad' ? status : null;
  turnStoppedShown = false;
  const asks = rows.map((row, index) => ({ row, index, asked: Number(row.dataset.askedAt) }))
    .filter(entry => entry.row.matches('.ev-user_message') && Number.isFinite(entry.asked));
  const pending = messageOnItsWay();
  // A message sent while a turn already runs does not open that turn: the turn keeps its line under its
  // own question. Parked after the pending message, the line said the chat had moved on to it, and the
  // rows jumped again once it was delivered or cancelled (2026-10-12). Only a message that will open
  // the work parks the line after it.
  const runningBefore = working && openTurnId(events) !== null;
  // A page of history read further up ends before the chat does: its newest question is not the one
  // the running turn answers, so it keeps its own worked line and the live one stays off it.
  const live = working && timelineReachesEnd();
  const used = new Set<string>();
  // Insert from the end so earlier indices stay valid.
  for (let i = asks.length - 1; i >= 0; i--) {
    const { index, asked } = asks[i]!;
    const latest = i === asks.length - 1;
    // An edit's earlier versions fold right under its question (#365); the turn's line follows them.
    const at = rows[index + 1]?.matches('.earlier-version') ? index + 2 : index + 1;
    if (latest && live && (!pending || runningBefore)) { rows.splice(at, 0, turnStatusLine); rows.push(turnNow); continue; }
    const segment = workedSegments.get(asked);
    if (latest && stopped && segment === undefined && timelineReachesEnd()) {
      ui(turnStoppedLine.firstElementChild as HTMLElement, 'textContent', () => stateLine().text);
      rows.splice(at, 0, turnStoppedLine); turnStoppedShown = true; continue;
    }
    if (segment === undefined || (latest && live)) continue;
    rows.splice(at, 0, workedLine(asked, segment.seconds, segment.steered)); used.add(String(asked));
  }
  for (const key of workedLines.keys()) if (!used.has(key)) workedLines.delete(key);
  // A long turn pushes its question out of the loaded rows: every row left is that turn's work, so its
  // line heads them, where the question would put it. Parked after the queue it sat under the newest
  // action and jumped back up whenever the question was loaded again (2026-10-12).
  if (live && !pending && asks.length === 0 && (historyBefore !== null || totalEvents > events.length) && rows.length > 0) { rows.unshift(turnStatusLine); rows.push(turnNow); }
  // The same for a stopped turn whose question is further up: its line heads the loaded rows.
  if (stopped && !turnStoppedShown && asks.length === 0 && timelineReachesEnd() && rows.length > 0) {
    ui(turnStoppedLine.firstElementChild as HTMLElement, 'textContent', () => stateLine().text);
    rows.unshift(turnStoppedLine); turnStoppedShown = true;
  }
  const inTimeline = rows.includes(turnStatusLine);
  if (!inTimeline) parkTurnStatus(working);
  if (working && status) paintTurnStatus(status);
  $('chatState').classList.toggle('is-mirrored', !deps.state()?.config.ui.developerMode);
}

/**
 * A message still on its way to ChatGPT. A failed delivery keeps its notice in the queue until it
 * is retried or dismissed, but nothing of it is on its way: counting it parked the running turn's
 * line after the queue for good, below the question it belongs to (measured 2026-10-12).
 */
function messageOnItsWay(): boolean {
  return !!$('inputQueue').querySelector('.pending-message:not(.is-delivery-error)');
}

/** Whether the loaded rows reach the chat's newest event, as jumpToLatest decides it. */
function timelineReachesEnd(): boolean {
  if (historyBefore === null || detailCursor === null) return true;
  return events.reduce((newest, event) => Math.max(newest, event.seq), 0) + 1 >= detailCursor;
}

/**
 * A running turn with no row yet: its line waits right after your pending message.
 *
 * `after` re-inserts even nodes that are already there, and every re-insertion restarts the lines'
 * animations. Repaints run several times a second while a turn works, so a parked line that was
 * moved each time blinked ("Thinking" restarting about 15 times a second, measured 2026-10-12).
 */
function parkTurnStatus(working: boolean): void {
  if (working) {
    const queue = $('inputQueue');
    if (queue.nextElementSibling !== turnStatusLine || turnStatusLine.nextElementSibling !== turnNow) queue.after(turnStatusLine, turnNow);
  }
  else if (!turnStatusLine.closest('#timeline')) { turnStatusLine.remove(); turnNow.remove(); }
}

function paintTurnStatus(status: ReturnType<typeof stateLine>): void {
  ui(turnStatusLine.firstElementChild as HTMLElement, 'textContent', () => stateLine().text);
  turnStatusLine.classList.toggle('is-working', status.working === true);
  paintTurnNow();
  pollRunningTools();
}

/** One line under the header saying what is happening right now. */
function paintStateLine(): void {
  window.clearTimeout(durationTimer);
  durationTimer = undefined;
  const note = $('chatState');
  const { tone, working, ticking } = stateLine();
  ui(note, 'textContent', () => stateLine().text);
  note.className = `subhead-note${tone ? ` ${tone}` : ''}`;
  // Running state and timer ownership cannot depend on a translated label.
  note.classList.toggle('is-working', working === true);
  // When the turn's own line is on screen it carries this, and the header does not repeat it. A turn
  // that starts before its first row parks the line now, so it never shows in the header first.
  const developer = deps.state()?.config.ui.developerMode;
  if (!developer && !turnStatusLine.closest('#timeline')) parkTurnStatus(working === true);
  if (!developer && working === true) paintTurnStatus({ text: note.textContent ?? '', tone, working, ticking });
  // The turn's end can reach this line after the rows were last drawn: the header already said
  // "Worked for", while the timeline kept "Working for" and "Thinking" frozen until the next event
  // (2026-10-12). Only a redraw of the rows retires them; one, after this repaint. The guard holds
  // until the stale state itself ends: a redraw that cannot retire the lines (no rows to redraw)
  // would otherwise schedule the next one from its own repaint, forever.
  // The stopped line belongs to the rows: drawing or removing it is a redraw, once per change. A
  // stopped turn whose question is not loaded draws no line, and must not redraw on every repaint.
  const wantStopped = !developer && tone === 'is-bad' && working !== true;
  if (wantStopped === turnStoppedShown) turnStoppedAsked = null;
  else if (turnStoppedAsked !== wantStopped) {
    turnStoppedAsked = wantStopped;
    queueMicrotask(() => { if (turnStoppedAsked === wantStopped) paintDetail(); });
  }
  if (developer || working === true || !turnWorking) staleTurnRedraw = false;
  else if (!staleTurnRedraw) {
    staleTurnRedraw = true;
    queueMicrotask(() => { if (turnWorking && stateLine().working !== true) paintDetail(); });
  }
  // The turn lines carry the caption outside developer mode; the header keeps developer detail.
  note.classList.toggle('is-mirrored', !developer);
  const recovering = paintRecoveryStatus();
  const goalWaiting = controlledSessionId === selectedId && controlledSelection === selectionGeneration && !!goalWaitView;
  if (goalWaiting) paintGoalProgress();
  // A stopped line is the app's word too, and it lapses the same way when the page comes back idle.
  const stoppedShown = tone === 'is-bad' && working !== true && !developer;
  if (visible && (ticking || recovering || goalWaiting || stoppedShown)) durationTimer = window.setTimeout(paintStateLine, 1000);
  if (visible && (ticking || stoppedShown) && Date.now() - controlsAskedAt >= RUNNING_CONTROLS_RECHECK_MS) void refreshSessionControls();
  repaintBadges();
}

/**
 * Redraws the list when a row's badges would change, and not otherwise.
 *
 * The badges follow live state, which changes as fast as the recorder writes. Rebuilding
 * every row for each of those would be a list that flickers while it is being read, so the
 * redraw is keyed on the badges themselves.
 */
function repaintBadges(): void {
  const key = badgeSignature();
  if (key === badgeKey) return;
  paintSessions();
}

function badgeSignature(): string {
  return sessions.map((entry) => sessionBadges(entry).map((badge) => badge.text).join(',')).join('|');
}

/**
 * How recently a recorded tool call still means "working now" for the caption above.
 *
 * Short enough that a finished chat stops claiming to work within a minute and a half, long
 * enough to survive the gaps between calls of a chat that is thinking between them. The app's
 * own blind-work stretch uses three minutes before it starts repairing; this is the display
 * half of the same fact and may be quicker, because being wrong here costs a stale word rather
 * than an interrupted page.
 */
const BLIND_CAPTION_MS = 90_000;

// Opt-in (Settings → Playful status words). Kept in English: they are wordplay, not labels.
const TURN_WORK_WORDS = [
  'Pumping tokens', 'Juicing context', 'Bulking output', 'Repping prompts', 'Spotting agents',
  'Loading creatine', 'Chasing gains', 'Flexing neurons', 'TRT mode', 'Testosterone boost',
  'Tren thoughts', 'Deca stack', 'Anavar cutting', 'Dianabol bulking', 'Winstrol drying',
  'Primobolan polishing', 'Pissing OpenAI off a little more', 'Clauding deez nuts',
  'Warming up the GPUs', 'Deadlifting the context window', 'Carb-loading tokens', 'Doing reps on the repo',
  'Hitting a new PR', 'Skipping leg day', 'Pre-workout kicking in', 'Protein-shaking the stack trace',
  'Benching the build', 'Spotting the next token', 'Stretching the attention span', 'Counting macros',
  'Pumping iron and ideas', 'Cutting the fluff', 'Going beast mode', 'One more set',
  'Oiling up the prompt', 'Flexing for the mirror', 'Grinding through the backlog', 'Chugging creatine', 'No pain, no merge'
] as const;

/** Stable per turn, then advances every five seconds so it reads as authored rather than jittery. */
function turnWorkWord(turnId: string, elapsedSeconds: number): string {
  let seed = 0;
  for (const character of turnId) seed = (seed * 31 + character.charCodeAt(0)) >>> 0;
  return TURN_WORK_WORDS[(seed + Math.floor(elapsedSeconds / 5)) % TURN_WORK_WORDS.length]!;
}

function workingLabel(turnId: string, elapsedSeconds: number): string {
  return deps.state()?.config.ui.playfulStatus === true ? turnWorkWord(turnId, elapsedSeconds) : t("Working");
}

function stateLine(): { text: string; tone: '' | 'is-live' | 'is-bad'; working?: boolean; ticking?: boolean } {
  if (!deps.state()?.config.ui.developerMode) {
    const summary = sessions.find(entry => entry.id === selectedId);
    if (!summary || detailFor !== selectedId) return { text: '', tone: '' };
    const active = controlledSessionId === selectedId && controlledSelection === selectionGeneration ? controlledTurnId : null;
    // Latest by recording order: the rows are ordered for reading (a turn's events together), so a
    // turn started again after its end can sit before that end in this list.
    const latest = <T extends SessionEvent>(rows: readonly T[]): T | undefined => rows.reduce<T | undefined>((best, row) => !best || row.seq > best.seq ? row : best, undefined);
    const lastBoundary = latest(events.filter(event => event.kind === 'turn_start' || event.kind === 'turn_end'));
    /*
     * A chat whose page never opened a turn is still working, and this app knows it.
     *
     * Every line below needs a turn to describe, and a page that stopped reporting supplies
     * none — so the caption fell silent, or worse, kept describing the *previous* turn as
     * "Worked for 12s" while the chat went on editing files. Measured on 2026-09-25: a
     * conversation resumed after an automatic compaction made 650 exactly attributed tool
     * calls over two and a half hours without its page reporting a single turn, and the app
     * said nothing about any of it. The complaint that follows is always the same one — the
     * chat looks idle, there is no Stop control, and the person sits and waits for something
     * that is already happening.
     *
     * The recorded tool clock is the honest witness the page is not: the app keeps
     * `lastToolCallAt` from calls the request-id join has already tied to this exact
     * conversation. A call in the last ninety seconds means work now, whatever the page says.
     * This only changes what the caption admits — no turn is invented, and nothing here
     * offers a Stop the app could not carry out.
     */
    // The tool clock only speaks for work the page has not accounted for: a call newer than the
    // last reported end (turn end or final answer), the same rule the sidebar applies. When the
    // page reports the end after the last call, the turn is over; letting the ninety-second
    // window run on kept a finished chat saying "Working…" long after it had stopped.
    const reportedEnd = Math.max(lastBoundary?.kind === 'turn_end' ? lastBoundary.time : 0,
      summary.lastTurnEndAt ?? 0, summary.lastAssistantFinalAt ?? 0);
    const blind = !active && summary.lastToolCallAt !== null &&
      Date.now() - summary.lastToolCallAt < BLIND_CAPTION_MS &&
      summary.lastToolCallAt > reportedEnd
      ? { text: t("Working…"), tone: '' as const, working: true }
      : null;
    const turnId = active ?? lastBoundary?.turnId;
    // An unfinished turn the app gave up recovering: say so, instead of an empty caption or a clock.
    // Unfinished: its latest loaded boundary is a start, or none is loaded (a long turn's start is
    // further up) and the recorded session still has its turn open.
    const unfinished = lastBoundary ? lastBoundary.kind === 'turn_start' : !!summary.activeTurnId;
    const stopped = controlledPageless && controlledSessionId === selectedId && controlledSelection === selectionGeneration && unfinished
      ? { text: t("Stopped · open this chat's tab again to continue"), tone: 'is-bad' as const } : null;
    if (!turnId) return blind ?? stopped ?? { text: '', tone: '' };
    const startedAt = summary.finishTurn?.turnId === turnId ? summary.finishTurn.startedAt
      : events.find(event => event.kind === 'turn_start' && event.turnId === turnId)?.time;
    // The latest boundary of this turn decides: a turn that started again after an end is not over.
    const lastOfTurn = latest(events.filter(event => (event.kind === 'turn_start' || event.kind === 'turn_end') && event.turnId === turnId));
    const endedAt = lastOfTurn?.kind === 'turn_end' ? lastOfTurn.time : undefined;
    if (startedAt === undefined) return active
      ? { text: deps.state()?.config.ui.playfulStatus === true ? `${turnWorkWord(turnId, 0)}…` : t("Working…"), tone: '', working: true }
      : blind ?? stopped ?? { text: '', tone: '' };
    if (!active && endedAt === undefined) return blind ?? stopped ?? { text: '', tone: '' };
    if (blind) return blind;
    const seconds = Math.max(0, Math.floor(((active ? Date.now() : endedAt!) - startedAt) / 1000));
    return { text: t("{0} for {1}{2}s", [active ? workingLabel(turnId, seconds) : t("Worked"), clockPrefix(seconds), seconds % 60]), tone: '', working: !!active, ticking: !!active };
  }
  // Recording follows the conversation the browser can see. A tool call arrives over the
  // connector carrying nothing that identifies its caller, so work driven from the phone,
  // from another browser or from another machine can only be recorded as what it is:
  // real, complete, and not placeable in any chat this app can observe.
  const selected = sessions.find((entry) => entry.id === selectedId) ?? null;
  if (selected && isUnattributedSession(selected)) {
    return {
      text: t("Work this app could not place in a chat — driven from another device, or with no ChatGPT tab open"),
      tone: ''
    };
  }

  const workers = swarm?.agents.filter((agent) => agent.role === 'worker') ?? [];
  if (workers.length === 0) return { text: '', tone: '' };
  const count = (state: AgentState): number => workers.filter((agent) => agent.state === state).length;
  const parts: string[] = [];
  if (count('active') > 0) parts.push(tn("{0} working", "{0} working", count('active')));
  // "invited" is a worker whose ChatGPT tab has been asked for but has not joined yet.
  if (count('invited') > 0) parts.push(tn("{0} opening", "{0} opening", count('invited')));
  // Detached is a live worker with no tab: its turn is running on OpenAI's servers and its
  // tool calls still arrive here, so it is counted among the working rather than the lost.
  if (count('detached') > 0) parts.push(tn("{0} working with no tab", "{0} working with no tab", count('detached')));
  if (count('waking') > 0) parts.push(tn("{0} waking up", "{0} waking up", count('waking')));
  // Said as "waiting" rather than counted with the finished ones: these are the run's reusable
  // chats, and the number the user wants is how much of the run is still available to it.
  if (count('sleeping') > 0) parts.push(tn("{0} sleeping", "{0} sleeping", count('sleeping')));
  if (count('finished') > 0) parts.push(tn("{0} finished", "{0} finished", count('finished')));
  if (count('failed') > 0) parts.push(tn("{0} failed", "{0} failed", count('failed')));
  const live = count('invited') + count('active') + count('detached') + count('waking');
  return {
    text: `${tn("{0} worker", "{0} workers", workers.length)} · ${parts.join(' · ')}`,
    tone: count('failed') > 0 ? 'is-bad' : live > 0 ? 'is-live' : ''
  };
}

// ----------------------------------------------------------------- settings

/**
 * Shows where the extension actually is on this machine.
 *
 * An installed build has no source tree, so "load extension/ from the repo" is advice
 * that cannot be followed. Asked once and cached, because the answer cannot change while
 * the app is running.
 */
let extensionPathShown = false;
async function showExtensionPath(): Promise<void> {
  if (extensionPathShown) return;
  extensionPathShown = true;
  const dir = await run(api.extensionPath());
  const node = $('extensionPath');
  if (dir) {
    ui(node, 'textContent', () => t("Extension folder: {0}", [dir]));
    node.classList.remove('is-warn');
  } else {
    ui(node, 'textContent', () => t("The extension folder is missing from this installation. Reinstall the app, or use the extension/ folder from a source checkout."));
    node.classList.add('is-warn');
    $<HTMLButtonElement>('bridgeFolder').disabled = true;
  }
}

function paintSwarm(state: SwarmState): void {
  swarm = state;
  paintStateLine();
  // Session rows borrow their live badge from the swarm, so a worker that just went to sleep
  // must not keep saying "active" until some unrelated session update repaints the list.
  paintSessions();
  const list = $('swarmList');
  if (state.agents.length === 0) {
    list.replaceChildren(
      el(
        'p',
        'hint',
        () => state.retainedHistory
          ? t("No workers are running. Their histories stay available to the chats that started them; Clear workers removes them for good.")
          : t("No agents. The prime agent creates workers with the agents tool’s spawn action.")
      )
    );
  } else {
    list.replaceChildren(
      ...state.agents.map((agent) => {
        const row = el('div', 'agent');
        const top = el('div', 'model-top');
        // The prime is the chat the person started; its internal id says nothing to them.
        if (agent.role === 'prime') top.append(el('b', '', () => t('Main chat')));
        else {
          top.append(el('b', '', () => workerName(agent.id, agent.label)));
          // The id is what the main chat calls it; worth showing beside a name of its own.
          if (agent.label?.trim() && agent.label.trim() !== agent.id) top.append(el('span', 'chip', agent.id));
        }
        top.append(el('span', `chip is-${agent.state}`, () => t(AGENT_STATE_WORDS[agent.state] ?? agent.state)));
        // Clearing is offered where the agent is, not only as one global reset at the
        // bottom of a settings form. The two rows mean different things and the tooltip
        // says which: the prime is the run, a worker is one slot.
        const over = agent.state === 'finished' || agent.state === 'failed';
        if (!over) {
          const clear = el('button', 'btn btn-quiet agent-clear');
          clear.append(icon('i-x'));
          clear.dataset.clear = agent.id;
          if (agent.runId) clear.dataset.runId = agent.runId;
          ui(clear, 'title', () => agent.role === 'prime'
              ? t("Clear session — ends this run and every worker in it")
              : t("Clear session — ends {0} and frees its slot", [agent.id]));
          top.append(clear);
        }
        const sub = el('div', 'model-sub');
        const pendingText = () => [tn("{0} pending", "{0} pending", agent.pending), tn("{0} delivered", "{0} delivered", agent.delivered)].join(' · ');
        ui(sub, 'textContent', pendingText);
        ui(sub, 'title', pendingText);
        row.append(top, sub);
        if (agent.task) row.append(el('p', 'hint', agent.task));
        // Why it failed, not just that it did. A worker only reaches this state when its
        // chat could not be opened, and the reason is the only actionable part.
        if (agent.state === 'failed' && agent.result) row.append(el('p', 'hint is-warn', agent.result));
        return row;
      })
    );
  }
  // Usable whenever there is a run to clear, not only while a worker is still going.
  // Gating on `running` left finished-but-present swarm state with no way out, which is
  // exactly the state a user wants to clear before starting the next run.
  $<HTMLButtonElement>('swarmReset').disabled = state.agents.length === 0 && state.retainedHistory !== true;
}

/** A presentation of already verified cleanup offers; no marker or filesystem discovery here. */
export function paintWorktreeCleanupOffers(offers: WorkerWorktreeCleanupOffer[], panel: HTMLElement = $('worktreeCleanupList')): void {
  if (!offers.length) {
    const empty = el('div', 'setting worktree-cleanup-empty');
    const message = el('span', 'setting-text');
    message.append(el('b', '', () => t('No checkouts to remove')), el('em', '', () => t('Finished or cleared checkouts awaiting review will appear here.')));
    empty.append(message);
    panel.replaceChildren(empty);
    return;
  }

  const rows = offers.map(offer => {
    const row = el('div', 'setting worktree-checkout-row');
    const copy = el('div', 'setting-text worktree-checkout-copy');
    const name = () => workerName(offer.agentId, offer.label);
    const title = el('b', 'worktree-checkout-name', name);
    // The technical id is useful for support, but not as the prominent name.
    title.title = offer.agentId;
    const meta = el('span', 'worktree-checkout-status', () => offer.reason === 'completed' ? t('Finished')
      : offer.reason === 'failed' ? t('Failed') : t('Cleared'));
    const path = el('span', 'worktree-checkout-path', offer.workspace);
    path.title = offer.workspace;
    copy.append(title, meta);

    const facts = el('div', 'worktree-checkout-facts');
    if (offer.dirty) {
      facts.append(el('span', 'chip worktree-risk', () => offer.changeCount > 1
        ? tn('{0} uncommitted change', '{0} uncommitted changes', offer.changeCount) : t('Uncommitted changes')));
    }
    if (offer.ignoredFiles) facts.append(el('span', 'chip worktree-risk', () => t('Ignored files')));
    if (offer.uniqueCommits) facts.append(el('span', 'chip worktree-commits', () => t('Commits only on this branch')));
    if (!offer.dirty && !offer.ignoredFiles) {
      facts.append(el('span', 'worktree-clean-state', () => t('Nothing would be lost')));
    }
    copy.append(facts, path);

    // Use the same visible solid action as other Settings controls, not a quiet
    // text-only link for a destructive workflow.
    const remove = el('button', 'btn btn-solid worktree-remove-button', () => t('Remove checkout…'));
    remove.setAttribute('type', 'button');
    ui(remove, 'aria-label', () => `${t('Remove checkout…')} — ${name()}`);
    remove.dataset.worktreeRemove = 'true';
    remove.dataset.runId = offer.runId;
    remove.dataset.agentId = offer.agentId;
    row.append(copy, remove);
    return row;
  });
  panel.replaceChildren(...rows);
}

async function showWorktreeCleanupOffers(): Promise<void> {
  const review = $<HTMLButtonElement>('worktreeCleanupReview');
  if (review.disabled) return;
  const panel = $('worktreeCleanupList');
  const restoreFocus = document.activeElement === review;
  review.disabled = true;
  panel.setAttribute('aria-busy', 'true');
  try {
    const offers = await run(api.listWorktreeCleanupOffers());
    if (offers) paintWorktreeCleanupOffers(offers, panel);
  } finally {
    panel.removeAttribute('aria-busy');
    review.disabled = false;
    if (restoreFocus && document.activeElement === document.body) review.focus();
  }
}

/**
 * The meter's red line, derived from the one threshold the user actually sets.
 *
 * There used to be three numbers for one quantity — "suggest at", "urgent at" and
 * "compact at" — all measured in the same local estimate and all editable apart. That is
 * three ways to describe one line, and they drifted: a meter could sit red for an hour on
 * a chat whose automatic trigger was set far higher, or fill only halfway on the turn that
 * compaction actually fired. The threshold is now the amber line by definition, and the red
 * line sits a third further on, which is the relation the app's own defaults have always
 * carried (300k → 400k when the threshold was 300k; 400k → 533k now).
 */
function urgentFrom(threshold: number): number {
  return Math.min(4_000_000, Math.max(10_000, Math.round((threshold * 4) / 3)));
}

/** Reads the three config sections this panel owns, for the renderer's save path. */
export function chatSettingsPatch(current: Config): {
  sessions: Config['sessions'];
  compaction: Config['compaction'];
  multiAgent: Config['multiAgent'];
  goal: Config['goal'];
  mcp: Config['mcp'];
} {
  const number = (id: string, fallback: number, min: number, max: number): number => {
    // An emptied field means no new value, not 0: Number('') is 0, and an emptied threshold was
    // saved as its 10,000-token minimum.
    const text = $<HTMLInputElement>(id).value.trim();
    if (!text) return fallback;
    const raw = Number(text);
    if (!Number.isFinite(raw)) return fallback;
    return Math.min(max, Math.max(min, Math.round(raw)));
  };
  const threshold = number('autoCompactTokens', current.compaction.autoTokens, 10_000, 4_000_000);
  return {
    sessions: {
      // Main enforces these invariants too. Keeping the canonical values in the complete
      // renderer snapshot prevents an old/foreign control value from being proposed at all.
      record: true,
      retainDays: 0,
      // Both follow the single threshold above rather than being typed separately.
      advisoryTokens: threshold,
      limitTokens: urgentFrom(threshold),
      checkWebChatTitles: $<HTMLInputElement>('checkWebChatTitles').checked,
      renameWebChatTitles: $<HTMLInputElement>('renameWebChatTitles').checked,
      storageLimitGiB: (RECORDING_STORAGE_LIMITS_GIB as readonly number[]).includes(Number($<HTMLSelectElement>('recordingStorageLimit').value))
        ? Number($<HTMLSelectElement>('recordingStorageLimit').value) as RecordingStorageLimitGiB
        : current.sessions.storageLimitGiB ?? DEFAULT_RECORDING_STORAGE_GIB
    },
    compaction: {
      auto: $<HTMLInputElement>('autoCompact').checked,
      autoTokens: threshold,
      handoffPrompt: $<HTMLTextAreaElement>('handoffPrompt').value.trim() || DEFAULT_HANDOFF_PROMPT,
      handoffLength: (HANDOFF_LENGTHS as readonly string[]).includes($<HTMLSelectElement>('handoffLength').value)
        ? $<HTMLSelectElement>('handoffLength').value as HandoffLength
        : DEFAULT_HANDOFF_LENGTH
    },
    multiAgent: {
      defaultModel: $<HTMLSelectElement>('workerModel').value,
      defaultReasoning: $<HTMLSelectElement>('workerReasoning').value as Config['multiAgent']['defaultReasoning'],
      // The exposure switch lives with every other ChatGPT tool switch, on Home. Settings owns
      // the per-family worker limit and the optional broker-wide admission cap below.
      enabled: $<HTMLInputElement>('homeMaEnabled').checked,
      maxWorkers: number('maWorkers', current.multiAgent.maxWorkers, 1, 8),
      globalMaxWorkers: number('globalMaWorkers', current.multiAgent.globalMaxWorkers ?? 0, 0, 64),
      chatsAtOnce: Math.min(10, Math.max(0, Number.parseInt($<HTMLSelectElement>('chatsAtOnce').value, 10) || 0)),
      allowUnattributedCalls: $<HTMLInputElement>('allowUnattributedCalls').checked,
      strictChatAllowlist: $<HTMLInputElement>('strictChatAllowlist').checked,
      recoverAgentTabs: $<HTMLInputElement>('recoverAgentTabs').checked,
      waitForSubAgents: $<HTMLInputElement>('waitForSubAgents').checked,
      autoWorktrees: $<HTMLInputElement>('autoWorktrees').checked,
      endSleepingWorkerProcesses: $<HTMLInputElement>('endSleepingWorkerProcesses').checked,
      archiveWorkerChats: $<HTMLInputElement>('archiveWorkerChats').checked
    },
    goal: {
      enabled: current.goal.enabled, mode: current.goal.mode,
      includeToolCalls: $<HTMLInputElement>('goalIncludeToolCalls').checked,
      backend: $<HTMLSelectElement>('goalBackend').value as Config['goal']['backend'],
      loopBackend: $<HTMLSelectElement>('loopBackend').value as Config['goal']['loopBackend'],
      helperModel: $<HTMLSelectElement>('helperModel').value || current.goal.helperModel || DEFAULT_HELPER_CHAT_MODEL,
      helperReasoning: ($<HTMLSelectElement>('helperReasoning').value || current.goal.helperReasoning || 'high') as Config['goal']['helperReasoning'],
      reviewerModel: $<HTMLSelectElement>('goalReviewer').value,
      provider: {
        kind: ($<HTMLSelectElement>('goalProvider').value || current.goal.provider?.kind || 'openrouter') as Config['goal']['provider']['kind'],
        baseUrl: $<HTMLInputElement>('goalBaseUrl').value
      },
      // The api-backend model is picked from the catalogue and never typed, except on a
      // custom endpoint whose id is typed in its own field instead. `current` is the
      // fallback for the first save after a repaint.
      model:
        $<HTMLSelectElement>('goalProvider').value === 'custom'
          ? $<HTMLInputElement>('goalCustomModel').value.trim() || current.goal.model
          : goalModel || current.goal.model,
      reasoning: $<HTMLSelectElement>('goalReasoning').value as Config['goal']['reasoning'],
      // Blank means "restore the safe default", not "send an unconstrained system message".
      prompt: $<HTMLTextAreaElement>('goalPrompt').value.trim() || DEFAULT_GOAL_SYSTEM_PROMPT,
      objectivePrompt:
        $<HTMLTextAreaElement>('goalObjectivePrompt').value.trim() ||
        DEFAULT_GOAL_OBJECTIVE_SYSTEM_PROMPT,
      loopPrompt:
        $<HTMLTextAreaElement>('goalLoopPrompt').value.trim() || DEFAULT_GOAL_LOOP_SYSTEM_PROMPT
    },
    // The retired editor no longer owns this stored configuration.
    mcp: current.mcp ?? { instructions: '' }
  };
}

// --------------------------------------------------------------- the goal loop

/**
 * The OpenRouter model this panel currently has chosen.
 *
 * Kept beside the controls rather than in one, because the picker is a list that is not
 * loaded most of the time: an `<input>` would have to hold an id nobody typed, and a
 * `<select>` would have to hold several hundred options nobody asked for.
 */
let goalModel = DEFAULT_GOAL_MODEL;
/** The catalogue as far as it has been paged in, and how long it actually is. */
let goalModels: GoalModel[] = [];
let selectedGoalModel: GoalModel | undefined;
let goalCatalogEpoch = 0;
let goalTotal = 0;
let goalLoading = false;
let goalModelQuery = '';

function invalidateGoalModels(): void {
  goalCatalogEpoch++;
  goalModels = [];
  selectedGoalModel = undefined;
  goalTotal = 0;
}

function paintGoalReasoning(selected?: Config['goal']['reasoning'], changingModel = false): void {
  const select = $<HTMLSelectElement>('goalReasoning');
  const model = goalModels.find(model => model.id === goalModel) ?? (selectedGoalModel?.id === goalModel ? selectedGoalModel : undefined);
  const custom = $<HTMLSelectElement>('goalProvider').value === 'custom';
  renderGoalReasoning(select, custom ? undefined : model, custom,
    selected ?? (select.value || 'default') as Config['goal']['reasoning'], changingModel);
}

/** The release date OpenRouter publishes, as a person would date a model. */
function releasedOn(created: number): string {
  if (!created) return t("release date not published");
  return new Date(created * 1000).toLocaleDateString(currentLanguage(), { year: 'numeric', month: 'short', day: 'numeric' });
}

/**
 * Loads the next twenty models, newest first.
 *
 * Paged rather than fetched whole because the catalogue is several hundred entries long and
 * the question this list answers — what is new — is answered by the first screen of it.
 */
async function loadGoalModels(reset: boolean): Promise<void> {
  // A new query invalidates an older in-flight page immediately. The older request may still
  // finish, but its epoch can no longer paint rows for the new query.
  if (reset) invalidateGoalModels();
  if (goalLoading) return;
  goalLoading = true;
  const epoch = goalCatalogEpoch;
  const query = goalModelQuery;
  ui($('goalModelsState'), 'textContent', () => t("Loading models from OpenRouter…"));
  $<HTMLButtonElement>('goalMore').disabled = true;
  const page = await run(api.listGoalModels(goalModels.length, query));
  goalLoading = false;
  if (epoch !== goalCatalogEpoch || query !== goalModelQuery) {
    // If search changed while the request was in flight, service the newest query now that the
    // old request released the single-flight guard. It starts at offset zero because reset()
    // cleared the visible rows when the query changed.
    void loadGoalModels(false);
    return;
  }
  if (!page) {
    // `run` has already shown the reason. Say what it means *here*: the list is empty and
    // the model in use has not changed.
    ui($('goalModelsState'), 'textContent', () => t("OpenRouter could not be reached. The model in use is unchanged."));
    $<HTMLButtonElement>('goalMore').disabled = goalModels.length === 0;
    return;
  }
  goalModels = [...goalModels, ...page.models];
  selectedGoalModel = page.selectedModel;
  goalTotal = page.total;
  paintGoalReasoning();
  paintGoalModels();
}

function paintGoalModels(): void {
  const list = $('goalModelList');
  // Emptying an element scrolls it back to the top, and this repaints the whole list every
  // time a page lands. Without holding the offset, paging in the next twenty threw the
  // reader back to the newest model — which is the one place they had already decided
  // against by scrolling away from it.
  const keep = list.scrollTop;
  list.textContent = '';
  for (const model of goalModels) {
    const row = el('button', 'goal-model');
    row.setAttribute('type', 'button');
    row.dataset.model = model.id;
    if (model.id === goalModel) row.dataset.chosen = '1';
    row.append(el('b', 'goal-model-name', model.name));
    const meta = [releasedOn(model.created), model.contextLength > 0 ? t("{0} ctx", [compactNumber(model.contextLength)]) : '']
      .filter(Boolean)
      .join(' · ');
    row.append(el('em', 'goal-model-meta', `${model.id} · ${meta}`));
    list.append(row);
  }
  const shown = goalModels.length;
  ui($('goalModelsState'), 'textContent', () => shown === 0 ? t("No models came back.") : tn("Showing the {0} newest of {1}, newest release first.", "Showing the {0} newest of {1}, newest release first.", shown, [shown, goalTotal]));
  $<HTMLButtonElement>('goalMore').disabled = shown >= goalTotal;
  $<HTMLButtonElement>('goalMore').hidden = shown >= goalTotal;
  list.scrollTop = keep;
  // A page that did not fill the box leaves nothing to scroll, so the scroll handler can
  // never fire and the list would stop at twenty with more still to come. Ask again here.
  maybePageGoalModels();
}

/**
 * Pages the catalogue in as the list is scrolled.
 *
 * "Load 20 more" is the deliberate way to ask; scrolling to the bottom is the way people
 * actually ask. It fires a screenful early rather than at the exact bottom, so the next
 * twenty are usually already in place by the time the scroll arrives where they go.
 */
function maybePageGoalModels(): void {
  if (goalLoading || goalModels.length === 0 || goalModels.length >= goalTotal) return;
  const list = $('goalModelList');
  // A closed picker measures zero in every direction, which reads as "scrolled to the end"
  // and would page the whole catalogue in behind a panel nobody has open.
  if (list.clientHeight === 0) return;
  if (list.scrollHeight - list.scrollTop - list.clientHeight > GOAL_SCROLL_MARGIN) return;
  void loadGoalModels(false);
}

/** Keep an in-progress form edit when an unrelated main-process push carries the old value. */
function applyChatValue(
  input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
  previous: string | number | undefined
): void {
  if (document.activeElement === input && previous !== undefined && input.value !== String(previous)) return;
  input.value = value;
}

/** Checkbox counterpart to applyChatValue. */
function applyChatChecked(input: HTMLInputElement, value: boolean, previous: boolean | undefined): void {
  if (document.activeElement === input && previous !== undefined && input.checked !== previous) return;
  input.checked = value;
}

/** Writes the goal block from app state. Called from chatApply, so it never guesses. */
function applyGoal(state: AppState, previous?: Config): void {
  const { config } = state;
  applyChatChecked($<HTMLInputElement>('goalIncludeToolCalls'), config.goal.includeToolCalls === true, previous?.goal.includeToolCalls);
  const automation = $<HTMLSelectElement>('chatAutomation');
  automation.disabled = false;
  ui(automation, 'title', () => t("Continue this chat automatically"));
  paintAutomationSwitch();
  const secureStorageAvailable = state.secureStorage?.available ?? true;
  // This picker owns the last known OpenRouter selection. A custom deployment uses
  // its own input and must not replace that selection during an unrelated repaint.
  // A session opened directly on custom starts with the picker's defined default.
  if (config.goal.provider?.kind !== 'custom') goalModel = config.goal.model;
  const reasoningSelect = $<HTMLSelectElement>('goalReasoning');
  const reasoning = document.activeElement === reasoningSelect && previous && reasoningSelect.value !== previous.goal.reasoning
    ? reasoningSelect.value as Config['goal']['reasoning'] : config.goal.reasoning;
  if (previous && JSON.stringify(previous.goal.provider) !== JSON.stringify(config.goal.provider)) invalidateGoalModels();
  applyChatValue($<HTMLTextAreaElement>('goalPrompt'), config.goal.prompt, previous?.goal.prompt);
  applyChatValue(
    $<HTMLTextAreaElement>('goalObjectivePrompt'),
    config.goal.objectivePrompt,
    previous?.goal.objectivePrompt
  );
  applyChatValue(
    $<HTMLTextAreaElement>('goalLoopPrompt'),
    config.goal.loopPrompt,
    previous?.goal.loopPrompt
  );
  // Which endpoint the api backend talks to. The key sentence below only applies to
  // OpenRouter: a custom endpoint is often keyless, so a missing key never means custom.
  const customProvider = config.goal.provider?.kind === 'custom';
  const providerBaseUrl = config.goal.provider?.baseUrl ?? '';
  applyChatValue($<HTMLSelectElement>('goalProvider'), customProvider ? 'custom' : 'openrouter', previous?.goal.provider?.kind);
  applyChatValue($<HTMLInputElement>('goalBaseUrl'), providerBaseUrl, previous?.goal.provider?.baseUrl);
  applyChatValue($<HTMLInputElement>('goalCustomModel'), config.goal.model, previous?.goal.model);
  $('goalCustomPanel').hidden = !customProvider;
  $('goalPickerRow').hidden = customProvider;
  if (customProvider) $('goalModels').hidden = true;
  $('goalKeyField').hidden = customProvider;
  $('goalModelName').textContent = config.goal.model;
  const goalKey = $<HTMLInputElement>('goalKey');
  ui(goalKey, 'placeholder', () => state.hasGoalKey ? t("•••••••• stored") : 'sk-or-v1-…');
  goalKey.disabled = !secureStorageAvailable;
  ui($('goalKeyState'), 'textContent', () => !secureStorageAvailable
    ? (state.secureStorage?.detail ?? t("Secure credential storage is unavailable."))
    : state.hasGoalKey
      ? t("A key is stored with secure OS credential storage. Type a new one to replace it.")
      : t("Stored with secure OS credential storage. It never leaves this app, and the browser is only ever handed the reply."));
  $('goalKeyState').classList.toggle('is-warn', !secureStorageAvailable);
  $<HTMLButtonElement>('goalKeyRemove').disabled = !state.hasGoalKey || !secureStorageAvailable;
  const goalCustomKey = $<HTMLInputElement>('goalCustomKey');
  ui(goalCustomKey, 'placeholder', () => state.hasCustomProviderKey ? t("•••••••• stored") : t("leave empty for a keyless local server"));
  goalCustomKey.disabled = !secureStorageAvailable;
  ui($('goalCustomKeyState'), 'textContent', () => !secureStorageAvailable
    ? (state.secureStorage?.detail ?? t("Secure credential storage is unavailable."))
    : state.hasCustomProviderKey
      ? t("A key is stored with secure OS credential storage. Type a new one to replace it.")
      : t("Optional. Stored with secure OS credential storage and sent only by the app to your configured API endpoint. The browser receives only the reply."));
  $('goalCustomKeyState').classList.toggle('is-warn', !secureStorageAvailable);
  $<HTMLButtonElement>('goalCustomKeyRemove').disabled = !state.hasCustomProviderKey || !secureStorageAvailable;
  paintGoalReasoning(reasoning);
  if (goalModels.length > 0) paintGoalModels();
}

function wireGoal(save: () => Promise<boolean>): void {
  $<HTMLTextAreaElement>('handoffPrompt').maxLength = MAX_HANDOFF_PROMPT_CHARS;
  $('handoffPromptEdit').addEventListener('click', () => {
    const panel = $('handoffPromptPanel');
    panel.hidden = !panel.hidden;
    $('handoffPromptEdit').textContent = panel.hidden ? 'Edit prompt' : 'Close prompt';
    if (!panel.hidden) $<HTMLTextAreaElement>('handoffPrompt').focus();
  });
  $('handoffPromptReset').addEventListener('click', async () => {
    $<HTMLTextAreaElement>('handoffPrompt').value = DEFAULT_HANDOFF_PROMPT;
    await save();
    toast('Handoff prompt restored to default');
  });
  // Empty means the built-in phrases; main.ts owns the ui field it saves into.
  $<HTMLTextAreaElement>('customContinue').maxLength = CUSTOM_CONTINUE_MAX_CHARS;
  $('customContinueEdit').addEventListener('click', () => {
    const panel = $('customContinuePanel');
    panel.hidden = !panel.hidden;
    ui($('customContinueEdit'), 'textContent', () => panel.hidden ? t('Edit prompt') : t('Close prompt'));
    if (!panel.hidden) $<HTMLTextAreaElement>('customContinue').focus();
  });
  $('customContinueReset').addEventListener('click', async () => {
    $<HTMLTextAreaElement>('customContinue').value = '';
    if (await save()) toast(t('Continue prompt restored to default'));
  });
  // #1856: Personality and Writing style of new chats; main.ts owns the ui fields they save into.
  for (const [id, fallback, restored] of [
    ['chatPersonality', DEFAULT_CHAT_PERSONALITY, () => t('Personality restored to default')],
    ['chatWritingStyle', DEFAULT_CHAT_WRITING_STYLE, () => t('Writing style restored to default')]
  ] as const) {
    $<HTMLTextAreaElement>(id).maxLength = MAX_CHAT_STYLE_CHARS;
    $(`${id}Edit`).addEventListener('click', async () => {
      const panel = $(`${id}Panel`), box = $<HTMLTextAreaElement>(id);
      if (!panel.hidden) {
        // Closing with text not yet stored: it closes only once that text is saved. A refused save
        // keeps the editor open with what was typed, instead of hiding it behind the stored value.
        const draft = box.value, typed = draft.trim();
        const wanted = typed === fallback.trim() ? undefined : typed;
        // A failed save reloads the settings; a text stored before a later step of that save failed
        // counts as saved, so only a text that really isn't stored keeps the editor open.
        if (wanted !== deps.state()?.config.ui[id] && !(await save()) && wanted !== deps.state()?.config.ui[id]) {
          box.value = draft;
          box.focus();
          return;
        }
      }
      panel.hidden = !panel.hidden;
      ui($(`${id}Edit`), 'textContent', () => panel.hidden ? t('Edit prompt') : t('Close prompt'));
      if (!panel.hidden) box.focus();
    });
    $(`${id}Reset`).addEventListener('click', async () => {
      $<HTMLTextAreaElement>(id).value = fallback;
      // Said only when the save went through; a refused one keeps the person's text stored.
      if (await save()) toast(restored());
    });
  }
  $<HTMLTextAreaElement>('goalPrompt').maxLength = MAX_GOAL_SYSTEM_PROMPT_CHARS;
  $('goalPromptEdit').addEventListener('click', () => {
    const panel = $('goalPromptPanel');
    panel.hidden = !panel.hidden;
    ui($('goalPromptEdit'), 'textContent', () => panel.hidden ? t('Edit prompt') : t('Close prompt'));
    if (!panel.hidden) $<HTMLTextAreaElement>('goalPrompt').focus();
  });
  $('goalPromptReset').addEventListener('click', async () => {
    $<HTMLTextAreaElement>('goalPrompt').value = DEFAULT_GOAL_SYSTEM_PROMPT;
    await save();
    toast(t('Goal prompt (no task) restored to default'));
  });
  $<HTMLTextAreaElement>('goalObjectivePrompt').maxLength = MAX_GOAL_SYSTEM_PROMPT_CHARS;
  $('goalObjectivePromptEdit').addEventListener('click', () => {
    const panel = $('goalObjectivePromptPanel');
    panel.hidden = !panel.hidden;
    ui($('goalObjectivePromptEdit'), 'textContent', () => panel.hidden ? t('Edit prompt') : t('Close prompt'));
    if (!panel.hidden) $<HTMLTextAreaElement>('goalObjectivePrompt').focus();
  });
  $('goalObjectivePromptReset').addEventListener('click', async () => {
    $<HTMLTextAreaElement>('goalObjectivePrompt').value = DEFAULT_GOAL_OBJECTIVE_SYSTEM_PROMPT;
    await save();
    toast(t('Goal prompt (with a task) restored to default'));
  });
  $<HTMLTextAreaElement>('goalLoopPrompt').maxLength = MAX_GOAL_SYSTEM_PROMPT_CHARS;
  $('goalLoopPromptEdit').addEventListener('click', () => {
    const panel = $('goalLoopPromptPanel');
    panel.hidden = !panel.hidden;
    ui($('goalLoopPromptEdit'), 'textContent', () => panel.hidden ? t('Edit prompt') : t('Close prompt'));
    if (!panel.hidden) $<HTMLTextAreaElement>('goalLoopPrompt').focus();
  });
  $('goalLoopPromptReset').addEventListener('click', async () => {
    $<HTMLTextAreaElement>('goalLoopPrompt').value = DEFAULT_GOAL_LOOP_SYSTEM_PROMPT;
    await save();
    toast(t('Loop prompt restored to default'));
  });
  // The catalogue is fetched on the first press and kept afterwards: the picker closing is
  // not a reason to spend another round trip on a list that changes weekly.
  $('goalPick').addEventListener('click', () => {
    const panel = $('goalModels');
    panel.hidden = !panel.hidden;
    ui($('goalPick'), 'textContent', () => panel.hidden ? t('Select model') : t('Close'));
    if (!panel.hidden && goalModels.length === 0) void loadGoalModels(true);
  });
  const modelSearch = $<HTMLInputElement>('goalModelSearch');
  modelSearch.maxLength = 160;
  modelSearch.addEventListener('input', () => {
    const next = modelSearch.value.slice(0, 160);
    if (next === goalModelQuery) return;
    goalModelQuery = next;
    void loadGoalModels(true);
  });
  $('goalMore').addEventListener('click', () => void loadGoalModels(false));
  $('goalReasoning').addEventListener('focus', () => {
    if ($<HTMLSelectElement>('goalProvider').value !== 'custom' && !goalModels.some(model => model.id === goalModel) && selectedGoalModel?.id !== goalModel)
      void loadGoalModels(true);
  });
  $('goalModelList').addEventListener('scroll', maybePageGoalModels);
  $('goalModelList').addEventListener('click', (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-model]');
    if (!row?.dataset.model) return;
    goalModel = row.dataset.model;
    $('goalModelName').textContent = goalModel;
    paintGoalReasoning(undefined, true);
    paintGoalModels();
    void save();
    toast(t('Goal model set to {0}', [goalModel]));
  });
  // On blur, like every other key in this app: not saved keystroke by keystroke, and the
  // field is emptied the moment it has been handed over.
  $('goalKey').addEventListener('blur', async () => {
    const input = $<HTMLInputElement>('goalKey');
    const submitted = input.value;
    const key = submitted.trim();
    // Whitespace is not a key. Passing it through trim as an empty string used to invoke the
    // remove-key path and then claim a key was stored.
    if (key === '') return;
    const next = await run(api.setGoalKey(key));
    if (next) {
      invalidateGoalModels();
      // A blur can be followed immediately by refocus + new typing while IPC is in flight.
      // Clear only the exact value that successfully crossed the secret-store boundary.
      if (input.value === submitted) input.value = '';
      applyGoal(next);
      toast(t('OpenRouter key stored'));
    }
  });
  $('goalKeyRemove').addEventListener('click', async () => {
    const next = await run(api.setGoalKey(''));
    if (next) {
      invalidateGoalModels();
      applyGoal(next);
      toast(t('OpenRouter key removed'));
    }
  });
  // Same blur-to-save discipline as the OpenRouter key above. Empty submits nothing:
  // a keyless local endpoint is a supported configuration, not a key being removed.
  $('goalCustomKey').addEventListener('blur', async () => {
    const input = $<HTMLInputElement>('goalCustomKey');
    const submitted = input.value;
    const key = submitted.trim();
    if (key === '') return;
    const next = await run(api.setCustomProviderKey(key));
    if (next) {
      if (input.value === submitted) input.value = '';
      applyGoal(next);
      toast(t('Custom provider key stored'));
    }
  });
  $('goalCustomKeyRemove').addEventListener('click', async () => {
    const next = await run(api.setCustomProviderKey(''));
    if (next) {
      applyGoal(next);
      toast(t('Custom provider key removed'));
    }
  });
}

/**
 * One clause under the row, not a paragraph: what the switch will do, and the fact that
 * the number it fires on is this app's own estimate rather than ChatGPT's accounting.
 */
function applyAutoCompactHint(config: Config): void {
  ui($('autoCompactHint'), 'textContent', () => config.compaction.auto
    ? t("Interrupts an active answer at this many tokens, writes a handoff, and opens a fresh chat.")
    : t("Off — only the Compact & resume button in the ChatGPT tab compacts."));
}

/**
 * Every control on the settings sheet, and the whole of it.
 *
 * A field that is not here does not save: it keeps what was typed until the next repaint
 * and then quietly reverts. `autoCompactTokens` was missing, which made the one number the
 * automatic trigger fires on the one control in the app that never kept what you typed.
 * Recording and age retention are absent because history is always recorded and does not
 * expire by age.
 */
const CHAT_INPUTS = [
  'chatBrowser', 'cosBrowserMinimize', 'browserBridgePort',
  'goalIncludeToolCalls',
  'planBackend',
  'finishTool', 'finishHoldOnStop', 'finishLeadMinutes', 'rotateTurnMinutes', 'rotateStopFallback', 'idlePageCloseMinutes', 'localAppUsage', 'composerUsageChip', 'defaultChatModel', 'defaultChatReasoning', 'workerModel', 'workerReasoning', 'autoSelectSkills', 'backgroundChats', 'backgroundPlacement', 'browserOnly', 'autoRefreshPlugins',
  'goalBackend',
  'loopBackend',
  'helperModel', 'helperReasoning',
  'goalReviewer',
  'autoCompact',
  'autoCompactTokens',
  'maWorkers', 'globalMaWorkers', 'chatsAtOnce',
  'allowUnattributedCalls',
  'strictChatAllowlist',
  'recoverAgentTabs',
  'waitForSubAgents',
  'autoWorktrees',
  'endSleepingWorkerProcesses',
  'archiveWorkerChats',
  'autoContinue',
  'customContinue',
  'goalProvider',
  'goalBaseUrl',
  'goalCustomModel',
  'goalReasoning',
  'handoffPrompt',
  'handoffLength',
  'recordingStorageLimit',
  'checkWebChatTitles',
  'renameWebChatTitles',
  'goalPrompt',
  'goalObjectivePrompt',
  'goalLoopPrompt',
  'chatPersonality',
  'chatWritingStyle'
];

/** Writes app state into this panel's controls. Called from the renderer's apply(). */
/** Until when a message for an existing chat waits for a new tunnel-client's route (#1220). */
let routeSettlingUntil = 0;
let routeSettleTimer: number | undefined;
function applyRouteSettling(until: number): void {
  if (until === routeSettlingUntil) return;
  routeSettlingUntil = until;
  window.clearTimeout(routeSettleTimer);
  void refreshInputQueue();
  if (until > Date.now()) routeSettleTimer = window.setTimeout(() => void refreshInputQueue(), until - Date.now() + 50);
}
function routeHeld(entry: InputEntry): boolean {
  // The app holds only messages for a chat that already exists; a new chat goes at once.
  return entry.state === 'queued' && !entry.error && !!entry.sessionId && Date.now() < routeSettlingUntil &&
    !!sessions.find(session => session.id === entry.sessionId)?.conversationId;
}
/** Whether the browser extension is connected; messages only leave through it. */
let bridgePresent = true;
/**
 * Why a queued message is still waiting, when the app knows for certain: without the extension
 * nothing is sent, and a message for a chat waits while one of its tool calls runs, because
 * ChatGPT would otherwise keep that call's result (#1231). Mid-turn sends do not wait for calls,
 * and an after-turn message also waits for the answer to end, so neither claims this reason.
 */
/** Why the person's send check holds this automatic send (#1794), or null when it does not. */
function sendCheckHold(entry: InputEntry): string | null {
  if (!heldBySendCheck(entry)) return null;
  const hold = entry.sendCheck!;
  if (!hold.answered) return t('Held: your send check did not answer');
  return hold.reason ? t('Held by your send check: {0}', [hold.reason]) : t('Held by your send check');
}
/** Whether a send check is configured, from the last applied state; clearing it releases every hold at once. */
let sendCheckConfigured = false;
/** The app's own rule (session/input.ts): held only while a check is configured and its next ask is still ahead. */
function heldBySendCheck(entry: InputEntry): boolean {
  return entry.state === 'queued' && !!entry.sendCheck && sendCheckConfigured && entry.sendCheck.nextAt > Date.now();
}

/**
 * Why the app itself holds a queued message back, in words (the outbox names it; session/input.ts
 * decides). Shown only where no more specific line above applies.
 */
function queueGateText(reason: NonNullable<InputEntry['waitReason']>): string {
  switch (reason) {
    case 'earlier-message': return t("Waiting for an earlier message of this chat to go first");
    case 'turn-running': return t("Waiting for ChatGPT's current turn to end");
    case 'tool-result': return t("Waiting for the next tool call");
    case 'recovery': return t("Waiting for the automatic Continue of this chat to be ready");
    case 'busy-retry': return t("ChatGPT's page was busy · trying this message again shortly");
    case 'chat-unresolved': return t("Waiting for this chat to be linked to a ChatGPT conversation");
    case 'tab-closed': return t("Waiting: this chat's browser tab was closed");
    case 'chat-blocked': return t("Waiting: this chat is blocked");
    case 'chat-restoring': return t("Waiting for this chat to be restored from ChatGPT's archive");
    default: return t("Queued");
  }
}

function queuedWaitReason(entry: InputEntry): 'send-check' | 'extension' | 'tool-call' | 'chatgpt-answering' | 'chatgpt-turn' | 'chatgpt-project' | 'chatgpt-project-failed' | 'project-removed' | 'slots' | 'paused' | null {
  if (entry.state !== 'queued' || entry.error || entry.dueAt > Date.now() || entry.delivery === 'tool') return null;
  if (heldBySendCheck(entry)) return 'send-check';
  // Chats working at once (#1694): main says which automatic sends wait, and for what.
  if (entry.slotWait) return entry.slotWait;
  if (!bridgePresent) return 'extension';
  // The chat's page has it and sends it when its own turn ends (2026-11-03); pages repeat the hold
  // every few seconds, so an older one no longer says why.
  if (entry.pageHold && Date.now() - entry.pageHold.at < 75_000)
    return entry.pageHold.reason === 'tool-running' ? 'tool-call' : entry.pageHold.reason === 'still-answering' ? 'chatgpt-answering' : 'chatgpt-turn';
  const project = chatgptProjectWait(entry);
  if (project) return project;
  if (entry.mode === 'auto' && entry.sessionId && entry.sessionId === runningToolsFor && runningTools.length > 0 && !entry.directTurn) return 'tool-call';
  return null;
}

export function chatApply(state: AppState, previous?: Config): void {
  const { config, bridge } = state;
  const sidebarPolicyChanged = !sidebarPolicyMatches(paintedSidebarPolicy, sidebarPolicySnapshot(config));
  syncInboxAgeTimer(config.ui.appearance?.sidebarLayout === 'inbox' ? 'inbox' : 'projects');
  if (previous && JSON.stringify(previous.roots) !== JSON.stringify(config.roots)) reviewPanel?.invalidateChatEdits();
  applyRouteSettling(state.status.routeSettlingUntil ?? 0);
  if (bridgePresent !== bridge.present) { bridgePresent = bridge.present; paintPendingInputs(); }
  const openChats = bridge.openChats ?? [];
  if (openChats.length !== chatsOpenInBrowser.size || openChats.some(id => !chatsOpenInBrowser.has(id))) {
    chatsOpenInBrowser = new Set(openChats);
    paintSessions();
    // An open row menu says what its Open in browser item does now (no-op when none is open).
    refreshRowMenu();
  }
  selectedTabFollow?.observe(sessions.find(row => row.id === selectedId));
  if (sendCheckConfigured !== !!config.ui.sendCheckUrl) { sendCheckConfigured = !!config.ui.sendCheckUrl; paintPendingInputs(); }
  if (visible && selectedId) void refreshSessionControls();
  applyChatModels(config, previous);
  // After the picker took this state: the meter's Pro rule reads the picker, and before it could
  // still describe the previous model and fill a Pro chat toward a compaction point it never uses.
  paintContextMeter(sessions.find(session => session.id === selectedId) ?? null, config, confirmedComposerModel());
  usageChip?.setEnabled(config.ui.composerUsageChip === true);

  applyChatChecked($<HTMLInputElement>('autoCompact'), config.compaction.auto, previous?.compaction.auto);
  applyChatValue(
    $<HTMLInputElement>('autoCompactTokens'),
    String(config.compaction.autoTokens),
    previous?.compaction.autoTokens
  );
  applyChatValue(
    $<HTMLTextAreaElement>('handoffPrompt'),
    config.compaction.handoffPrompt ?? DEFAULT_HANDOFF_PROMPT,
    previous?.compaction.handoffPrompt
  );
  applyChatValue(
    $<HTMLSelectElement>('handoffLength'),
    config.compaction.handoffLength ?? DEFAULT_HANDOFF_LENGTH,
    previous?.compaction.handoffLength
  );
  applyChatValue(
    $<HTMLSelectElement>('recordingStorageLimit'),
    String(config.sessions.storageLimitGiB ?? DEFAULT_RECORDING_STORAGE_GIB),
    previous === undefined ? undefined : String(previous.sessions.storageLimitGiB ?? DEFAULT_RECORDING_STORAGE_GIB)
  );
  applyChatChecked($<HTMLInputElement>('checkWebChatTitles'), config.sessions.checkWebChatTitles === true, previous?.sessions.checkWebChatTitles);
  applyChatChecked($<HTMLInputElement>('renameWebChatTitles'), config.sessions.renameWebChatTitles === true, previous?.sessions.renameWebChatTitles);
  if (previous && (previous.ui.chatBrowser !== config.ui.chatBrowser ||
      previous.sessions.checkWebChatTitles !== config.sessions.checkWebChatTitles)) {
    webTitleSettingsRevision++;
    refreshRowMenu();
  }
  applyAutoCompactHint(config);
  $<HTMLInputElement>('autoCompactTokens').disabled = !config.compaction.auto;

  applyChatValue($<HTMLInputElement>('maWorkers'), String(config.multiAgent.maxWorkers), previous?.multiAgent.maxWorkers);
  applyChatValue(
    $<HTMLInputElement>('globalMaWorkers'),
    String(config.multiAgent.globalMaxWorkers ?? 0),
    previous?.multiAgent.globalMaxWorkers
  );
  applyChatValue($<HTMLSelectElement>('chatsAtOnce'), String(config.multiAgent.chatsAtOnce ?? 0), previous?.multiAgent.chatsAtOnce);
  if (previous && workerSlotLimit(previous.multiAgent) !== workerSlotLimit(config.multiAgent)) agentPanel?.refreshSlots();
  applyChatChecked(
    $<HTMLInputElement>('allowUnattributedCalls'),
    config.multiAgent.allowUnattributedCalls,
    previous?.multiAgent.allowUnattributedCalls
  );
  applyChatChecked(
    $<HTMLInputElement>('strictChatAllowlist'),
    config.multiAgent.strictChatAllowlist === true,
    previous?.multiAgent.strictChatAllowlist
  );
  $<HTMLInputElement>('allowUnattributedCalls').disabled = config.multiAgent.strictChatAllowlist === true;
  applyChatChecked(
    $<HTMLInputElement>('recoverAgentTabs'),
    config.multiAgent.recoverAgentTabs,
    previous?.multiAgent.recoverAgentTabs
  );
  applyChatChecked(
    $<HTMLInputElement>('waitForSubAgents'),
    config.multiAgent.waitForSubAgents === true,
    previous?.multiAgent.waitForSubAgents
  );
  applyChatChecked(
    $<HTMLInputElement>('autoWorktrees'),
    config.multiAgent.autoWorktrees === true,
    previous?.multiAgent.autoWorktrees
  );
  applyChatChecked(
    $<HTMLInputElement>('endSleepingWorkerProcesses'),
    config.multiAgent.endSleepingWorkerProcesses === true,
    previous?.multiAgent.endSleepingWorkerProcesses
  );
  applyChatChecked(
    $<HTMLInputElement>('archiveWorkerChats'),
    config.multiAgent.archiveWorkerChats === true,
    previous?.multiAgent.archiveWorkerChats
  );

  // The model and reasoning selects are painted by applyChatModels above, which resolves a saved
  // value (an old short label such as "6") to the catalog's id. Writing the raw saved value here
  // again matched no option and showed those settings blank (2.1.31 release check).
  applyChatValue($<HTMLSelectElement>('goalBackend'), config.goal.backend ?? 'chatgpt', previous?.goal.backend);
  applyChatValue($<HTMLSelectElement>('loopBackend'), config.goal.loopBackend ?? 'chatgpt', previous?.goal.loopBackend);
  // The step reviewer is a worker chat (#1832): chosen while Sub-agents are off, it says so and offers them.
  $('goalReviewerWorkersRow').hidden = !config.goal.reviewerModel || config.multiAgent.enabled;
  applyGoal(state, previous);

  // Extension bridge. Connecting is automatic, so this reports rather than asks.
  const browserRequired = browserExtensionRequired(config);
  $<HTMLButtonElement>('bridgeUnpair').disabled = !bridge.paired;
  const secureStorageAvailable = state.secureStorage?.available ?? true;
  ui($('bridgeState'), 'textContent', () => !browserRequired
    ? t("Browser-backed features are off. The extension is not needed right now.")
    : !secureStorageAvailable
      ? (state.secureStorage?.detail ?? t("Secure credential storage is unavailable, so the extension cannot pair safely."))
    : !bridge.running && bridge.error
      ? t("Browser bridge could not start: {0}", [bridge.error])
    : !bridge.running
      ? t("The local bridge is off even though recording or multi-agent mode needs it.")
      : bridge.present
        ? t("Connected. Listening on 127.0.0.1:{0} · last message {1}.", [bridge.port ?? '?', ago(bridge.lastSeenAt)])
        : bridge.paired
          ? t("Authorized, but the browser extension is not currently connected. {0}", [bridge.lastSeenAt === null ? t("It has not checked in since this app started.") : t("Last seen {0}.", [ago(bridge.lastSeenAt)])])
          : t("Listening on 127.0.0.1:{0} · no browser is authorized or connected yet.", [bridge.port ?? '?']));
  $('bridgeState').classList.toggle('is-warn', browserRequired && (!bridge.present || !secureStorageAvailable));
  void showExtensionPath();

  // Session rows are owned by the catalog/session-change path. A general state push carries
  // settings and connection status; rebuilding every sidebar row here detached the whole list
  // on every bridge/status update, even when none of its data had changed.
  if (sidebarPolicyChanged || sidebarLayout() !== paintedLayout) paintSessions();
}

/** Called when the Chat tab becomes visible or is left, so it only polls when shown. */
export function chatVisible(next: boolean): void {
  if (visible === next) return;
  visible = next;
  syncInboxAgeTimer();
  if (next) void refreshAll();
  else {
    window.clearTimeout(toolActivityTimer);
    window.clearTimeout(durationTimer);
    toolActivityTimer = undefined;
    listTimerSeq++;
    if (listTimer !== undefined) {
      window.clearTimeout(listTimer);
      listTimer = undefined;
    }
    listRefreshDirty = false;
    clearActiveDetailTimers();
    activeDetailDirty = false;
  }
}

async function refreshAll(): Promise<void> {
  await loadSessions();
  const swarmNow = await run(api.getSwarm());
  if (swarmNow) paintSwarm(swarmNow);
}

function clearActiveDetailTimers(): void {
  if (activeDetailTimer !== undefined) {
    window.clearTimeout(activeDetailTimer);
    activeDetailTimer = undefined;
  }
  if (activeDetailDrainTimer !== undefined) {
    window.clearTimeout(activeDetailDrainTimer);
    activeDetailDrainTimer = undefined;
  }
}

function resetActiveDetailRefresh(): void {
  clearActiveDetailTimers();
  activeDetailDirty = false;
  activeDetailInFlight = null;
  activeDetailLastAt = 0;
  detailSatisfiedPushSeq = -1;
  controlsRefreshNeeded = false;
}

function targetsSelectedLiveTail(change?: SessionChange): boolean {
  if (!visible || selectedId === null || historyBefore !== null || historyLoading) return false;
  if (detailFor !== selectedId || detailCursor === null) return false;
  return change?.allTranscripts === true || Boolean(change?.sessionIds?.includes(selectedId));
}

function scheduleActiveDetailRefresh(sessionId: string): void {
  if (!visible || selectedId !== sessionId || historyBefore !== null || historyLoading || detailFor !== sessionId || detailCursor === null) return;
  if (activeDetailInFlight?.sessionId === sessionId) {
    activeDetailDirty = true;
    return;
  }
  if (activeDetailTimer !== undefined) return;
  const delay = activeDetailLastAt === 0 ? 0 : Math.max(0, ACTIVE_DETAIL_COOLDOWN_MS - (Date.now() - activeDetailLastAt));
  activeDetailTimer = window.setTimeout(() => {
    activeDetailTimer = undefined;
    if (!visible || selectedId !== sessionId || historyBefore !== null || historyLoading || detailFor !== sessionId || detailCursor === null) return;
    activeDetailLastAt = Date.now();
    activeDetailDirty = false;
    void loadDetail();
  }, delay);
}

/** Sessions change on every recorded event, so the reload is coalesced. */
function scheduleReload(change?: SessionChange): void {
  if (!visible) return;
  if (change?.allTranscripts) changedTranscripts.all = true;
  for (const id of change?.sessionIds ?? []) changedTranscripts.ids.add(id);
  controlsRefreshNeeded = true;
  if (selectedId !== null && (change?.allTranscripts || change?.sessionIds?.includes(selectedId))) {
    activeDetailPushSeq++;
    if (targetsSelectedLiveTail(change)) scheduleActiveDetailRefresh(selectedId);
  }
  // One refresh owns the timer until its asynchronous read completes. Starting a
  // newer read frequently can invalidate every result on a busy/slower store.
  if (listTimer !== undefined) { listRefreshDirty = true; return; }
  const owner = ++listTimerSeq;
  listTimer = window.setTimeout(() => {
    if (owner !== listTimerSeq) return;
    listRefreshDirty = false;
    if (!visible) {
      listTimer = undefined;
      return;
    }
    void loadSessions('changed').finally(() => {
      if (owner !== listTimerSeq) return;
      listTimer = undefined;
      if (listRefreshDirty && visible) scheduleReload();
    });
  }, LIST_RELOAD_MS);
}

/**
 * Retired automatic drafts belong to their creation time, never the live composer queue. A dropped
 * fresh-turn continue (#1402) is one too, cancelled or failed: the app files it again by itself, and
 * failed ones kept at the end of the chat read as its newest messages long after (2026-10-15).
 */
function historicalAutomaticInput(entry: InputEntry): boolean {
  if (entry.purpose === 'rotation') return (entry.state === 'cancelled' || entry.state === 'failed') && !!entry.error;
  return (!!entry.recovery || (!!entry.finishOwner && !entry.finishOwner.userRequested)) &&
    entry.state === 'cancelled' && !!entry.error;
}

/** #1826: a run of the chat's schedule says so, and, when it went out late, when it was due. */
function scheduledLabel(entry: { scheduled?: { dueAt: number; late: boolean } }): string {
  const scheduled = entry.scheduled;
  if (!scheduled) return '';
  return scheduled.late
    ? t('Scheduled · late, was due {0}', [new Date(scheduled.dueAt).toLocaleTimeString(currentLanguage(), { hour: '2-digit', minute: '2-digit' })])
    : t('Scheduled');
}

function inputMessageRow(entry: InputEntry, notice: boolean): HTMLElement {
  const row = el('div', 'pending-message');
  row.classList.toggle('is-delivered', !entry.error && ['sent', 'tool'].includes(entry.state));
  row.classList.toggle('is-delivery-error', !!entry.error || entry.state === 'failed');
  const held = routeHeld(entry);
  row.classList.toggle('is-route-held', held);
  // #2437: a message ChatGPT has not taken must not read as part of the conversation: its own row says so.
  // A receipt (deliveredAt) is proof of delivery, even on a row that was cancelled before it arrived.
  const undelivered = ['queued', 'browser', 'failed', 'cancelled'].includes(entry.state) && entry.deliveredAt === undefined;
  // One flag drives the badge word and every red part of the look, so they cannot disagree.
  const notTaken = entry.state === 'failed' || entry.state === 'cancelled';
  row.classList.toggle('is-undelivered', undelivered);
  row.classList.toggle('is-not-taken', undelivered && notTaken);
  const waiting = queuedWaitReason(entry);
  // The app's own gates (an earlier message, a running turn, a closed tab) when no line above says why.
  const gate = !waiting && !held && entry.state === 'queued' && !entry.error ? entry.waitReason : undefined;
  row.classList.toggle('is-waiting', (!!waiting || !!gate) && !held);
  row.dataset.inputId = entry.id;
  row.dataset.timelineKey = `input:${entry.id}`;
  if (!visibleInputIds.has(entry.id)) row.classList.add('is-entering');
  visibleInputIds.add(entry.id);
  if (visibleInputIds.size > 100) visibleInputIds.delete(visibleInputIds.values().next().value!);
  const status = () => entry.error ? t(entry.error) : held ? t("Sending in a moment…") : waiting === 'send-check' ? sendCheckHold(entry)! : waiting === 'slots' ? t("Waiting for a free slot (Chats working at once)") : waiting === 'paused' ? t("ChatGPT asked to slow down · waits until it says") : waiting === 'extension' ? t("Waiting for the browser extension to connect") : waiting === 'tool-call' ? t("Waiting for the running tool call to finish") : waiting === 'chatgpt-answering' ? t("Waiting for ChatGPT to finish its answer") : waiting === 'chatgpt-turn' ? t("Waiting for ChatGPT's page to end its turn") : waiting === 'chatgpt-project' ? t("Creating this project in ChatGPT…") : waiting === 'chatgpt-project-failed' ? t("This project's ChatGPT Project isn't available. Retry it from the project's menu.") : waiting === 'project-removed' ? t("This chat's project was removed from the sidebar. Add its folder again to send this message, or cancel it.") : gate ? queueGateText(gate) : (entry.state === 'failed' ? t("Delivery not confirmed") : entry.state === 'decision' ? t("Preparing follow-up") : entry.state === 'browser' ? t("Delivery confirmation pending") : entry.state === 'tool' ? t("Sent to the active turn · awaiting receipt") : entry.dueAt > Date.now() ? t("Scheduled {0}", [new Date(entry.dueAt).toLocaleString(currentLanguage())]) : entry.delivery === 'tool' ? t("Waiting for the next tool call") : t("Queued"));
  if (undelivered) {
    // role="status" on the badge only: a queued row turning failed is announced, the rest of the chat is not.
    const badge = el('div', 'pending-message-badge', () => notTaken ? t('Failed') : entry.state === 'browser' ? t("Delivery confirmation pending") : t('Queued'));
    badge.setAttribute('role', 'status');
    row.append(badge);
  }
  const files = el('div', 'message-attachments');
  if (entry.attachments?.length) files.append(...entry.attachments.map(file => attachmentCard(file)));
  for (const image of entry.images ?? []) { const preview = document.createElement('img'); preview.src = image.dataUrl; preview.alt = image.name; files.append(preview); }
  if (files.childElementCount) row.append(files);
  // What the person wrote: a plan's first message shows their request, as it will once recorded.
  const authored = authoredTextOf(entry);
  if (entry.scheduled) row.append(el('div', 'pending-message-origin', () => scheduledLabel(entry)));
  else if (entry.via === 'telegram') row.append(el('div', 'pending-message-origin', () => t('From Telegram')));
  if (authored) {
    const text = el('div', 'pending-message-text', authored);
    text.setAttribute('dir', 'auto');
    row.append(text);
  }
  const receipt = el('span', 'pending-message-status');
  ui(receipt, 'title', status); ui(receipt, 'aria-label', status);
  if (entry.error || entry.state === 'failed' || held || waiting || gate) {
    ui(receipt, 'textContent', status);
  }
  else receipt.append(icon(['sent', 'tool'].includes(entry.state) ? 'i-check' : 'i-clock'));
  receipt.hidden = !entry.error && ['sent', 'tool'].includes(entry.state) && hasLaterModelActivity(entry.deliveredAt ?? entry.offeredAt ?? entry.createdAt);
  row.append(receipt);
  if (notice) {
    const dismiss = dockAction(() => t("Dismiss delivery notice"), 'i-x', () => {});
    dismiss.onclick = async () => {
      dismiss.disabled = true;
      const result = await run(api.cancelInput(entry.id));
      if (result) dismissInputNotice(entry.id);
      else dismiss.disabled = false;
      void refreshInputQueue();
    };
    row.append(dismiss);
    const retry = dockAction(() => t("Retry delivery"), 'i-retry', () => {});
    retry.classList.add('delivery-retry');
    const unqueuedPlan = entry.stages !== undefined && !entry.stagesApplied;
    ui(retry, 'title', () => unqueuedPlan ? t("Retry stage one with the complete plan and queued checkpoints") : t("Restore this message to the composer for review and sending"));
    retry.onclick = () => {
      if (unqueuedPlan) { void retryPlannedInput(entry); return; }
      const input = $<HTMLTextAreaElement>('chatInput');
      // An edit in progress is an unsent draft too, even with the composer cleared: retrying must not replace it.
      if (authoredComposerText().trim() || imageDrafts.get(draftKey())?.length || editingQuestion?.sessionId === selectedId) { toast(t("Send or clear your current draft before retrying this message.")); return; }
      // A failed edit stays an edit of that question; if it cannot be edited any more it is a new message.
      const edit = entry.edit && selectedId && (entry.sessionId ?? entry.deliveredSessionId) === selectedId ? entry.edit : null;
      const question = edit && events.find(event => event.kind === 'user_message' && event.messageId === edit.messageId);
      // Editing needs the question and what follows it; an older one is not loaded until it is scrolled to.
      if (edit && !question && olderHistoryPending()) { toast(t("Scroll up to the message you edited, then retry.")); return; }
      replaceComposerDraft();
      input.value = entry.text;
      if (edit) {
        if (question && editableQuestion(question, events)) {
          // The edit replaces everything after the question, whatever an agent filter shows.
          const later = laterMessageCounts(timelineItems(foldAgentCommunication(events))).get(question.seq) ?? 0;
          editingQuestion = { sessionId: selectedId!, messageId: edit.messageId, later, previousDraft: '' };
        } else toast(t("That message can no longer be edited, so this is restored as a new message."));
      }
      if (entry.images?.length) setDraftAttachments(draftKey(), [...entry.images]);
      if (entry.attachments?.length) setDraftAttachments(draftKey(), [...(entry.images ?? []), ...entry.attachments]);
      rememberDraft(); skillPicker?.restore(); paintComposerImages(); paintDeliveryControls(); paintEditNotice(); input.focus();
      dismissInputNotice(entry.id);
    };
    row.append(retry);
  }
  if (['queued', 'browser'].includes(entry.state)) {
    const cancel = dockAction(() => t("Cancel delivery"), 'i-x', () => {});
    cancel.onclick = async () => {
      cancel.disabled = true;
      const result = await run(api.cancelInput(entry.id));
      if (result) dismissInputNotice(entry.id);
      void refreshInputQueue();
    };
    row.append(cancel);
  }
  if (entry.state === 'queued' && (entry.error?.startsWith('Message queued. Browser startup failed:') ||
      entry.error?.startsWith('Message queued. Finish Setup to send:') || entry.error?.startsWith('Local chat setup failed:'))) {
    const retry = dockAction(() => t("Retry browser"), 'i-retry', () => {});
    retry.classList.add('delivery-retry');
    retry.onclick = async () => { retry.setAttribute('disabled', ''); await run(api.retryInputBrowser(entry.id)); void refreshInputQueue(); };
    row.append(retry);
  }
  return row;
}

/** Local admission moves the draft; a native receipt alone may mark it sent. */
async function adoptAcceptedOpening(entry: InputEntry): Promise<boolean> {
  const pending = pendingNewInput;
  const id = entry.opening ? entry.sessionId : entry.state === 'sent' ? entry.deliveredSessionId : null;
  if (!id || !pending || pending.id !== entry.id || pending.generation !== selectionGeneration || !newChatSelected || selectedId !== null) return false;
  let summary = sessions.find(row => row.id === id);
  if (!summary) summary = (await run(api.getSession(id, { limit: 1 })))?.summary ?? undefined;
  if (!summary || pendingNewInput !== pending || pending.generation !== selectionGeneration || selectedId !== null) return false;
  pendingNewInput = null;
  mergeSessionRows([summary]);
  const from = draftKey();
  inputDrafts.set(summary.id, authoredComposerText());
  const images = imageDrafts.get(from);
  if (images) setDraftAttachments(summary.id, images);
  selectSession(summary.id);
  inputDrafts.delete(from); deleteDraftAttachments(from); newChatTasks.delete(from);
  return true;
}
/** A repaint for when the oldest shown page hold lapses, so a reason no page repeats goes away. */
let pageHoldLapseTimer: number | undefined;
function schedulePageHoldLapse(): void {
  if (pageHoldLapseTimer !== undefined) window.clearTimeout(pageHoldLapseTimer);
  pageHoldLapseTimer = undefined;
  const now = Date.now();
  const due = pendingComposerInputs.flatMap(entry => entry.state === 'queued' && entry.pageHold && now - entry.pageHold.at < 75_000
    ? [entry.pageHold.at + 75_000] : []);
  if (!due.length) return;
  pageHoldLapseTimer = window.setTimeout(() => { pageHoldLapseTimer = undefined; paintPendingInputs(); }, Math.max(0, Math.min(...due) - now) + 50);
}

let paintedTimelineFor: string | null = null;
let paintedTimelineEvents: SessionEvent[] = [];
let paintedDetailEvents: SessionEvent[] = [];
const pageEchoMatches = new Map<string, { sessionId: string | null; messageId: string }>();

function pageEchoAnchored(entry: InputEntry, all: readonly InputEntry[]): boolean {
  if (!selectedId || detailFor !== selectedId || paintedTimelineFor !== selectedId || historyBefore !== null ||
      !inputBelongsToCurrentSelection(entry)) return false;
  const selectedSession = sessions.find(session => session.id === selectedId);
  const multiChat = (selectedSession?.chatIds?.length ?? 0) > 1;
  if (entry.requiresAuthorization && entry.sendAuthorizedAt === undefined) return false;
  const dispatched = entry.state === 'browser' ||
    (entry.state === 'queued' && !entry.error && !entry.scheduled && !heldBySendCheck(entry) &&
      !queuedWaitReason(entry) && !routeHeld(entry) &&
      (entry.offeredAt !== undefined || entry.sendAuthorizedAt !== undefined));
  if (!dispatched || queuedFollowup(entry) || entry.messageId) return false;
  const norm = (value: string) => value.replace(/\s+/g, ' ').trim();
  const authored = norm(authoredTextOf(entry));
  const companion = entry.companionInputId ? all.find(other => other.id === entry.companionInputId) : undefined;
  const combined = companion ? norm(`${authoredTextOf(entry)}\n\nNext queued instruction:\n${companion.text}`) : '';
  const delivered = entry.deliveryText ? norm(entry.deliveryText) : '';
  const candidates = [authored, combined, delivered].filter(Boolean);
  if (!candidates.length) return false;
  const pendingMedia = (entry.images?.length ?? 0) > 0 || (entry.attachments?.length ?? 0) > 0;
  const minEchoTime = entry.requiresAuthorization ? entry.sendAuthorizedAt! : entry.createdAt;
  const settledBefore = entry.sendAuthorizedAt ?? entry.offeredAt ?? entry.createdAt;
  const echoMatchesEntry = (event: SessionEvent): event is Extract<SessionEvent, { kind: 'user_message' }> => {
    if (event.kind !== 'user_message' || event.source !== 'extension' || event.inputId || !event.messageId ||
        event.messageId.startsWith('input:') || event.time < minEchoTime) return false;
    if (multiChat && (!entry.conversationId || event.conversationId !== entry.conversationId)) return false;
    if (!multiChat && event.conversationId && entry.conversationId && event.conversationId !== entry.conversationId) return false;
    if (entry.edit && event.messageId === entry.edit.messageId) return false;
    if (all.some(other => other.id !== entry.id && other.messageId === event.messageId)) return false;
    for (const [otherId, cached] of pageEchoMatches) {
      if (otherId !== entry.id && cached.sessionId === selectedId && cached.messageId === event.messageId) return false;
    }
    if (paintedDetailEvents.some(later => positionOf(later) > positionOf(event) && later.kind === 'turn_end' && later.time <= settledBefore)) return false;
    const shown = norm(event.authoredText ?? userPromptText(event.message.text.trimStart()) ?? event.message.text);
    const raw = norm(event.message.text);
    const textMatch = candidates.includes(shown) || candidates.includes(raw);
    return textMatch && (!pendingMedia || !!event.attachments?.length || !!event.assets?.length);
  };
  const priorMatch = pageEchoMatches.get(entry.id);
  const priorEvent = priorMatch && priorMatch.sessionId === selectedId
    ? paintedTimelineEvents.find((event): event is Extract<SessionEvent, { kind: 'user_message' }> =>
        echoMatchesEntry(event) && event.messageId === priorMatch.messageId)
    : undefined;
  if (priorEvent) return true;
  const sameConversationLaterUser = (event: SessionEvent, later: SessionEvent) =>
    positionOf(later) > positionOf(event) && later.kind === 'user_message' &&
    !(later.messageId?.startsWith('input:') && later.time < event.time) &&
    (!entry.conversationId || !later.conversationId || later.conversationId === entry.conversationId);
  const match = paintedTimelineEvents.find((event): event is Extract<SessionEvent, { kind: 'user_message' }> =>
    echoMatchesEntry(event) && !paintedDetailEvents.some(later => sameConversationLaterUser(event, later)));
  if (match?.messageId) {
    pageEchoMatches.set(entry.id, { sessionId: selectedId, messageId: match.messageId });
    return true;
  }
  pageEchoMatches.delete(entry.id);
  return false;
}

function anchoredPendingInput(entry: InputEntry, all: readonly InputEntry[] = pendingComposerInputs): boolean {
  return detailFor === selectedId && ((paintedTimelineFor === selectedId && paintedTimelineEvents.some(event =>
    event.kind === 'user_message' && (event.inputId === entry.id ||
      event.messageId === (entry.messageId ?? `input:${entry.id}`)))) ||
    pageEchoAnchored(entry, all) ||
    // History owns committed off-page rows. Keep only receipts newer than our
    // loaded publication cursor while the corresponding live snapshot arrives.
    (Boolean(entry.historyAnchored || entry.historyRecorded) &&
      (historyBefore !== null || (entry.historySeq !== undefined
        ? (detailCursor ?? 0) > entry.historySeq
        : events.length > 0))));
}

function paintPendingInputs(): void {
  schedulePageHoldLapse();
  const all = pendingComposerInputs;
  for (const id of [...pageEchoMatches.keys()]) {
    const current = all.find(entry => entry.id === id) ?? startingInputs.get(id);
    if (!current || current.messageId || ['sent', 'cancelled', 'failed'].includes(current.state)) pageEchoMatches.delete(id);
  }
  const belongsToSelection = inputBelongsToCurrentSelection;
  // A pre-acceptance or failed-materialization row belongs only to its exact draft.
  // A fresh New Chat never inherits another opening.
  const unbound = (entry: InputEntry) => selectedId === null && pendingNewInput?.id === entry.id && pendingNewInput.generation === selectionGeneration && !entry.deliveredSessionId && entry.purpose !== 'decision' && ['queued', 'browser'].includes(entry.state);
  const notice = (entry: InputEntry) => belongsToSelection(entry) && entry.purpose !== 'decision' && entry.purpose !== 'rotation' &&
    ['failed', 'cancelled'].includes(entry.state) && !!entry.error && !dismissedInputNotices.has(entry.id);
  const anchored = (entry: InputEntry) => anchoredPendingInput(entry, all);
  const rows = all.filter((entry) => !dismissedInputNotices.has(entry.id) && (belongsToSelection(entry) || unbound(entry) || notice(entry)) && !(!notice(entry) && anchored(entry)) && !(queuedFollowup(entry) && ['queued', 'tool', 'browser'].includes(entry.state)) &&
    (notice(entry) || unbound(entry) || selectedId !== null || projectGroup(entry.projectId) === selectedProjectId) &&
    (notice(entry) || !['sent', 'cancelled'].includes(entry.state) || (entry.state === 'sent' && entry.messageId && !anchored(entry))));
  for (const entry of startingInputs.values()) if (belongsToSelection(entry) && !anchored(entry) && !all.some(row => row.id === entry.id)) rows.push(entry);
  const host = $('inputQueue');
  // A row whose status changed is rebuilt; a control of it that had keyboard focus keeps it (CodeRabbit on #2054).
  const active = document.activeElement instanceof HTMLElement && host.contains(document.activeElement) ? document.activeElement : null;
  const focused = active ? { id: active.closest<HTMLElement>('.pending-message')?.dataset.inputId, label: active.getAttribute('aria-label'), cls: active.className } : null;
  const previous = new Map([...host.querySelectorAll<HTMLElement>(':scope > .pending-message')].map(row => [row.dataset.inputId, row]));
  const next = rows.filter(entry => !historicalAutomaticInput(entry)).map(entry => {
    const sig = JSON.stringify([entry.text, entry.state, entry.error, entry.dueAt, entry.scheduled, notice(entry), routeHeld(entry), queuedWaitReason(entry), entry.waitReason, entry.sendCheck, entry.stagesApplied,
      entry.stages, entry.attachments?.map(file => file.id), entry.images?.map(image => [image.name, image.dataUrl.length]),
      hasLaterModelActivity(entry.deliveredAt ?? entry.offeredAt ?? entry.createdAt)]);
    const old = previous.get(entry.id);
    if (old?.dataset.inputSignature === sig) return old;
    const row = inputMessageRow(entry, notice(entry)); row.dataset.inputSignature = sig; return row;
  });
  // Helper controls have their own owner and are refreshed by the queue read below.
  reconcileChildren(host, [...next, ...host.querySelectorAll<HTMLElement>(':scope > .queued-input')]);
  if (focused?.id && active && !active.isConnected) {
    const row = [...host.querySelectorAll<HTMLElement>(':scope > .pending-message')].find(candidate => candidate.dataset.inputId === focused.id);
    if (row) {
      const buttons = [...row.querySelectorAll<HTMLElement>('button')];
      // The same control if the rebuilt row still has it, else the row's first one (a failed row shows Retry and Dismiss instead).
      (buttons.find(button => button.className === focused.cls && button.getAttribute('aria-label') === focused.label) ?? buttons[0])?.focus({ preventScroll: true });
    } else {
      $<HTMLTextAreaElement>('chatInput').focus({ preventScroll: true });
    }
  }
  holdSentMessage();
}
/** How a schedule repeats, in the chosen language: "every weekday at 09:00". */
function repeatText(repeat: ScheduleRepeat): string {
  if (repeat.kind === 'hours') return repeat.every === 1 ? t('every hour') : tn('every {0} hour', 'every {0} hours', repeat.every);
  // The stored wall-clock time, written the way the next time beside it is (09:00 or 9:00 AM).
  const [hour, minute] = repeat.at.split(':').map(Number) as [number, number];
  const at = new Date(2024, 0, 1, hour, minute).toLocaleTimeString(currentLanguage(), { hour: '2-digit', minute: '2-digit' });
  if (repeat.kind === 'daily') return t('every day at {0}', [at]);
  if (repeat.kind === 'weekdays') return t('every weekday at {0}', [at]);
  const day = new Intl.DateTimeFormat(currentLanguage(), { weekday: 'long' }).format(new Date(2024, 0, 7 + repeat.day));
  return t('every {0} at {1}', [day, at]);
}

let scheduleLineGeneration = 0;
/** #1826: the selected chat's schedule as one quiet line above its queue, with Pause and Edit. */
async function paintScheduleLine(): Promise<void> {
  const request = ++scheduleLineGeneration;
  const sessionId = selectedId;
  const line = $('scheduleLine');
  const reply = sessionId ? await api.getSchedule(sessionId) : null;
  if (request !== scheduleLineGeneration || sessionId !== selectedId) return;
  const schedule = reply?.ok ? reply.data : null;
  line.hidden = !schedule;
  if (!schedule) return;
  // A time today is its time alone; another day's names the day ("Wed 07:17" today read as next week).
  const clock = (instant: number) => new Date(instant).toLocaleString(currentLanguage(), sameLocalDay(instant, Date.now())
    ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  const next = nextRunAfter(schedule, Math.max(Date.now(), schedule.lastDueAt ?? 0));
  const parts = [schedule.paused ? t('Paused') : t('Scheduled'), repeatText(schedule.repeat)];
  if (schedule.missedDueAt !== undefined) parts.push(t('missed {0}', [clock(schedule.missedDueAt)]));
  if (!schedule.paused) parts.push(next === null ? t('ended') : t('next {0}', [clock(next)]));
  ui($('scheduleLineText'), 'textContent', () => parts.join(' · '));
  // Pause and Edit drawn like the Goal row's: the dock's own icon actions, named by tooltip.
  const pause = $<HTMLButtonElement>('scheduleLinePause');
  const pauseLabel = () => schedule.paused ? t('Resume schedule') : t('Pause schedule');
  pause.replaceChildren(icon(schedule.paused ? 'i-play' : 'i-power'));
  ui(pause, 'title', pauseLabel); ui(pause, 'aria-label', pauseLabel);
  pause.onclick = async () => {
    pause.disabled = true;
    try { await run(api.pauseSchedule(schedule.sessionId, !schedule.paused)); } finally { pause.disabled = false; }
    void paintScheduleLine();
  };
  const edit = $<HTMLButtonElement>('scheduleLineEdit');
  if (!edit.firstChild) edit.append(icon('i-pencil'));
  ui(edit, 'title', () => t('Edit schedule')); ui(edit, 'aria-label', () => t('Edit schedule'));
  edit.onclick = () => void scheduleDialog?.open(schedule.sessionId, '');
}

async function refreshInputQueue(): Promise<void> {
  void paintScheduleLine();
  const request = ++inputQueueGeneration;
  const selection = selectionGeneration;
  const [all, pausedHelpers] = await Promise.all([run(api.listInputs()), run(api.listPausedHelpers())]);
  if (!all || selection !== selectionGeneration || request !== inputQueueGeneration) return;
  pendingComposerInputs = all; composerInputsLoaded = true;
  for (const id of dismissedInputNotices) if (!all.some(entry => entry.id === id)) dismissedInputNotices.delete(id);
  paintDeliveryControls();
  const accepted = pendingNewInput && all.find(entry => entry.id === pendingNewInput!.id);
  if (accepted && await adoptAcceptedOpening(accepted)) return;
  if (selection !== selectionGeneration || request !== inputQueueGeneration) return;
  const belongsToSelection = (entry: { id: string; sessionId: string | null; deliveredSessionId?: string | null }): boolean => selectedId === null
    ? pendingNewInput?.generation === selectionGeneration && entry.id === pendingNewInput.id
    : (entry.sessionId ?? entry.deliveredSessionId) === selectedId;
  const queuedTasks = all.filter(entry => belongsToSelection(entry) && queuedFollowup(entry) && ['queued', 'tool', 'browser'].includes(entry.state));
  // The first input already durably owns every later stage. Show that authority
  // until its native receipt materializes the actual queue, without a blank gap.
  const staged = [...all, ...[...startingInputs.values()].filter(entry => !all.some(row => row.id === entry.id))]
    .filter(entry => belongsToSelection(entry) && !entry.stagesApplied && ['queued', 'browser', 'tool'].includes(entry.state));
  const projectedIds = new Set<string>();
  for (const entry of staged) for (const [index, text] of (entry.stages ?? []).entries()) {
    const id = `${entry.id}:stage:${index}`; projectedIds.add(id);
    queuedTasks.push({ ...entry, id, text, mode: 'finish', state: 'browser', stages: undefined });
  }
  const queueSession = selectedId;
  const reorder = async (from: string, to: string, after: boolean) => {
    if (!queueSession || selectedId !== queueSession) return;
    const ids = queuedTasks.filter(row => row.state === 'queued' && !row.recovery).map(row => row.id);
    if (from === to || !ids.includes(from) || !ids.includes(to)) return;
    ids.splice(ids.indexOf(from), 1);
    ids.splice(ids.indexOf(to) + Number(after), 0, from);
    const saved = await run(api.reorderQueuedInputs(queueSession, ids));
    if (saved === false) toast(t("The queue changed during the move. Try again."));
    void refreshInputQueue();
  };
  const taskList = $('finishQueue'); taskList.hidden = queuedTasks.length === 0;
  const oldCards = new Map([...taskList.children].map(node => [(node as HTMLElement).dataset.inputId, node as HTMLElement]));
  const dragging = !!taskList.querySelector('.is-dragging');
  reconcileChildren(taskList, queuedTasks.map(entry => {
    const existing = oldCards.get(entry.id);
    if (dragging && existing) return existing;
    if (entry.state === 'queued' && existing?.classList.contains('is-editing')) return existing;
    const card = el('div', 'queued-input'); card.dataset.inputId = entry.id;
    if (projectedIds.has(entry.id)) ui(card, 'aria-label', () => t("Plan stage · waiting for the first message to be sent"));
    if (entry.recovery) ui(card, 'aria-label', () => t('Automatic Continue'));
    // Held by the send check: the card says so in place of the text, which stays in the tooltip.
    const label = el('span', 'queue-label', entry.recovery ? () => `${t('Automatic Continue')} · ${sendCheckHold(entry) ?? entry.text}`
      : entry.scheduled ? () => `${scheduledLabel(entry)} · ${sendCheckHold(entry) ?? entry.text}`
      : entry.via === 'telegram' ? () => `${t('From Telegram')} · ${sendCheckHold(entry) ?? entry.text}` : entry.text);
    card.classList.toggle('is-held', !!sendCheckHold(entry));
    ui(label, 'title', () => `${entry.recovery
      ? t('Resumes without a final answer. If ChatGPT is still generating, the silent turn is stopped before Continue is sent.')
      : entry.state === 'queued' ? (entry.mode === 'after-turn' ? t("After the next completed answer") : t("At Session finish or after a completed answer")) : t("Awaiting receipt")} · ${entry.text}`);
    label.dir = 'auto';
    card.append(icon(entry.recovery ? 'i-pulse' : 'i-clock'), label);
    if (entry.state === 'queued') {
      const retireCard = () => { card.remove(); taskList.hidden = taskList.childElementCount === 0; };
      const cancel = dockAction(() => entry.recovery ? t('Cancel automatic Continue') : t("Remove queued task"), 'i-trash', () => {});
      cancel.onclick = async () => {
        if (cancel.disabled || !card.isConnected || selection !== selectionGeneration) return;
        cancel.disabled = true;
        const removed = await run(api.cancelInput(entry.id));
        if (!card.isConnected || selection !== selectionGeneration) return;
        if (removed === true || removed === false) {
          inputQueueGeneration++;
          if (removed) pendingComposerInputs = pendingComposerInputs.filter(row => row.id !== entry.id);
          retireCard();
          void refreshInputQueue();
        } else cancel.disabled = false;
      };
      if (entry.recovery) { card.append(cancel); return card; }
      // Like Codex's Steer: send a message that waits for the end of the turn into the turn now.
      if (entry.mode === 'after-turn' && !entry.attachments?.length && !entry.images?.length && !entry.stages?.length) {
        const now = dockAction(() => t("Send now"), 'i-arrow-up', () => {});
        now.classList.add('queue-send-now');
        ui(now, 'title', () => t("Send into the running turn now"));
        now.hidden = !canSendQueuedNow();
        now.onclick = async () => {
          if (now.disabled || !card.isConnected || selection !== selectionGeneration) return;
          now.disabled = true;
          const sent = await run(api.sendQueuedInputNow(entry.id));
          if (!card.isConnected || selection !== selectionGeneration) return;
          if (sent === false) toast(t("The turn ended before this message could join it. It stays queued."));
          if (sent !== true) now.disabled = false;
          inputQueueGeneration++;
          void refreshInputQueue();
        };
        card.append(now);
      }
      const queueSessionSummary = sessions.find(row => row.id === selectedId);
      const modelSelection = queueSessionSummary?.selectedModel;
      if (entry.mode === 'finish' && modelSelection?.conversationId === queueSessionSummary?.conversationId && isAstraModel(modelSelection?.model, modelSelection?.reasoningEffort)) {
        const delivery = el('button', 'btn queue-delivery', () => entry.afterTurn === true ? t("Also after turn") : t("Finish only")) as HTMLButtonElement;
        delivery.type = 'button';
        ui(delivery, 'aria-label', () => t("Also send this task as a new message after Astra finishes its turn"));
        delivery.setAttribute('aria-pressed', String(entry.afterTurn === true));
        ui(delivery, 'title', () => entry.afterTurn === true ? t("At Session Finish, or as a new message after verified turn completion") : t("Only inside the Session Finish tool result; never start a new turn"));
        delivery.onclick = async () => {
          delivery.disabled = true;
          await run(api.editQueuedInput(entry.id, entry.text, entry.afterTurn !== true));
          void refreshInputQueue();
        };
        card.append(delivery);
      }
      label.draggable = true;
      label.tabIndex = 0;
      ui(label, 'title', () => t("Drag to reorder. Alt + Up/Down also moves this task."));
      label.ondragstart = event => {
        card.classList.add('is-dragging');
        event.dataTransfer?.setData('application/x-cos-queued-input', `${queueSession}:${entry.id}`);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      };
      label.ondragend = () => { card.classList.remove('is-dragging'); void refreshInputQueue(); };
      card.ondragover = event => {
        if (event.dataTransfer?.types.includes('application/x-cos-queued-input')) {
          event.preventDefault(); event.dataTransfer.dropEffect = 'move';
        }
      };
      card.ondrop = event => {
        const value = event.dataTransfer?.getData('application/x-cos-queued-input') ?? '';
        if (!queueSession || !value.startsWith(`${queueSession}:`)) return;
        event.preventDefault();
        void reorder(value.slice(queueSession.length + 1), entry.id, event.clientY > card.getBoundingClientRect().top + card.getBoundingClientRect().height / 2);
      };
      label.onkeydown = event => {
        if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        const ids = queuedTasks.filter(row => row.state === 'queued' && !row.recovery).map(row => row.id);
        const next = ids[ids.indexOf(entry.id) + (event.key === 'ArrowDown' ? 1 : -1)];
        if (next) void reorder(entry.id, next, event.key === 'ArrowDown');
      };
      const edit = dockAction(() => t("Edit queued task"), 'i-pencil', () => {});
      edit.onclick = () => {
        if (!card.isConnected || selection !== selectionGeneration) return;
        const field = document.createElement('textarea'); field.dir = 'auto'; field.value = entry.text; ui(field, 'aria-label', () => t("Queued task"));
        const contents = [...card.childNodes];
        const save = el('button', 'btn', () => t("Save")) as HTMLButtonElement; save.type = 'button';
        save.onclick = async () => {
          if (save.disabled || cancel.disabled || !card.isConnected || selection !== selectionGeneration) return;
          const value = field.value;
          if (!value.trim()) { cancel.click(); return; }
          save.disabled = true; cancel.disabled = true; ui(save, 'textContent', () => t("Saving…")); field.readOnly = true;
          try {
            const saved = await run(api.editQueuedInput(entry.id, value));
            if (!card.isConnected || selection !== selectionGeneration) return;
            if (saved) {
              // The durable edit receipt ends editing, regardless of focus or a slower
              // queue refresh. Refreshes preserve drafts; they do not own Save completion.
              entry.text = value.trim(); label.textContent = entry.text;
              card.classList.remove('is-editing'); card.replaceChildren(...contents);
              inputQueueGeneration++;
              void refreshInputQueue();
            } else if (saved === false) {
              // A claimed or removed row no longer owns an editor. Refresh projects
              // its actual delivery state; it must never preserve this stale draft.
              // The text the user typed must not vanish with it: an empty composer takes it.
              keepUnsavedQueueEdit(value);
              inputQueueGeneration++;
              retireCard();
              void refreshInputQueue();
            }
          } catch (error) { toast(error instanceof Error ? error.message : t("Could not save this task.")); }
          finally { save.disabled = false; cancel.disabled = false; ui(save, 'textContent', () => t("Save")); field.readOnly = false; }
        };
        card.classList.add('is-editing'); card.replaceChildren(field, save, cancel); field.focus();
      };
      card.append(edit, cancel);
    }
    return card;
  }));
  paintDetail(false);
  for (const node of $('inputQueue').querySelectorAll(':scope > .queued-input')) node.remove();
  for (const helper of pausedHelpers ?? []) {
    if (helper.sourceSessionId !== selectedId) continue;
    const row = el('div', 'queued-input');
    row.append(el('span', '', () => t("Helper delivery was not confirmed. Its old chat may still be running.")));
    const retry = el('button', 'btn', () => t("Start a new helper"));
    retry.setAttribute('type', 'button');
    retry.onclick = async () => {
      retry.setAttribute('disabled', '');
      const accepted = await run(api.retryHelper(helper.id, helper.sourceSessionId));
      if (accepted) toast(t("New helper authorized for this chat"));
      else toast(t("This helper has changed. Refreshing its status."));
      void refreshInputQueue();
    };
    row.append(retry);
    $('inputQueue').append(row);
  }
}
/**
 * A queued edit whose Save came too late: the message was sent or removed while it was open. The
 * typed text goes into an empty composer, as Retry does, so it can still be sent; a draft the user
 * already has there is never replaced.
 */
function keepUnsavedQueueEdit(text: string): void {
  const input = $<HTMLTextAreaElement>('chatInput');
  if (authoredComposerText().trim() || imageDrafts.get(draftKey())?.length) {
    toast(t("This task was sent or removed before your edit was saved."));
    return;
  }
  replaceComposerDraft();
  input.value = text.trim();
  rememberDraft(); skillPicker?.restore(); paintComposerImages(); paintDeliveryControls();
  toast(t("This task was sent or removed before your edit was saved, so your edit is in the composer."));
}

async function retryPlannedInput(entry: InputEntry): Promise<void> {
  if (dismissedInputNotices.has(entry.id) || entry.stagesApplied || !['failed', 'cancelled'].includes(entry.state)) return;
  // The outbox retains the authored workflow after failure. Retry that payload, not
  // its stage-one display text, and never revive the old browser claim/receipt.
  const { sessionId, projectId, text, objective, stages, images, attachments, attachmentDelivery, automation, loopAfterTurn, model, reasoningEffort, afterTurn } = entry;
  const args: InputArgs = { id: crypto.randomUUID(), sessionId, projectId, text, objective, stages, images, attachments, attachmentDelivery,
    automation, loopAfterTurn, model, reasoningEffort, afterTurn, mode: entry.requestedMode ?? entry.mode, dueAt: Date.now() };
  const generation = selectionGeneration;
  // Hide during the attempt, but persist dismissal only after its replacement is durable.
  dismissedInputNotices.add(entry.id); void refreshInputQueue();
  let accepted = false;
  try {
    if (entry.error === 'Requested model or reasoning could not be confirmed') {
      const selection = await ensureComposerModel(true);
      if (generation !== selectionGeneration || cancelledStarts.has(args.id)) return;
      // This message asked for an exact model; Automatic would quietly replace it (#864).
      if (!selection?.model) { toast(t("Model refresh could not confirm your selection. Choose an available model, then retry the plan.")); return; }
      Object.assign(args, selection);
    }
    setStartingInput(args.id, { ...args, state: 'queued', owner: null, createdAt: args.dueAt, conversationId: null });
    if (sessionId === null) pendingNewInput = { id: args.id, generation };
    paintDeliveryControls(); void refreshInputQueue();
    const result = await run(api.sendInput(args));
    if (cancelledStarts.has(args.id)) return;
    if (!result) return;
    accepted = true;
    inputQueueGeneration++;
    pendingComposerInputs = [...pendingComposerInputs.filter(row => row.id !== result.id), result];
    showAutoSkillReceipt(result);
    await adoptAcceptedOpening(result);
  } finally {
    if (accepted) dismissInputNotice(entry.id);
    if (!accepted && !cancelledStarts.has(args.id)) dismissedInputNotices.delete(entry.id);
    if (!accepted && pendingNewInput?.id === args.id) pendingNewInput = null;
    cancelledStarts.delete(args.id); forgetStartingInput(args.id);
    paintDeliveryControls(); void refreshInputQueue();
  }
}
function showAutoSkillReceipt(entry: Pick<InputEntry, 'autoSkills'>): void {
  if (entry.autoSkills?.length) toast(t('Auto-selected Skill: /{0}', [entry.autoSkills[0]!.id]));
}
/**
 * Stop for the turn and chat the window showed. What came of it is said only while that chat is still
 * the one in view: a reply that arrives after the person moved on belongs to the other chat (CodeRabbit on #2066).
 */
async function stopShownTurn(sessionId: string, turnId: string, conversationId: string | null, stillShown: () => boolean): Promise<void> {
  const reply = await api.stopSessionTurn(sessionId, turnId, conversationId);
  if (!reply.ok && stillShown()) toast(t(reply.error));
}
async function stopCurrentTurn(): Promise<void> {
  const id = selectedId, turnId = controlledTurnId ?? controlledHeldTurnId, generation = selectionGeneration;
  if (!id || controlledSessionId !== id || controlledSelection !== generation || !turnId || controlledStopPending) return;
  controlledStopPending = true; paintDeliveryControls();
  try { await stopShownTurn(id, turnId, controlledConversationId, () => selectedId === id && selectionGeneration === generation); }
  finally { if (selectedId === id && selectionGeneration === generation) { controlledStopPending = false; void refreshSessionControls(); } }
}
let composerDiscoveryGeneration = 0;
async function sendComposer(delivery?: 'finish' | 'auto' | 'after-turn', plan?: string[], planObjective?: string, controlAction = false): Promise<boolean | void> {
  const input = $<HTMLTextAreaElement>('chatInput');
  const key = draftKey();
  // Taken by this send whatever happens next, so a send that stops early marks no later message.
  const picture = pictureRequestFor === key;
  pictureRequestFor = null;
  const projectId = selectedId ? sessions.find(row => row.id === selectedId)?.projectId ?? null : selectedProjectId;
  const images = imageDrafts.get(key) ?? [];
  const text = plan?.[0] ?? (authoredComposerText().trim() || (images.length ? 'Please look at the attached files.' : ''));
  if ($<HTMLButtonElement>('chatSend').disabled) return;
  if (!text) {
    // An empty/repeated form submission is not a Stop gesture. Only activation
    // of the button while it actually displays Stop/Cancel owns this branch.
    if (!controlAction) return;
    const target = selectedId, selection = selectionGeneration;
    const sameSelection = () => selectedId === target && selectionGeneration === selection;
    // The turn or pending delivery the button showed Stop/Cancel for, before the refresh can change it (CodeRabbit).
    const shownTurn = controlledSessionId === target && controlledSelection === selection ? controlledTurnId ?? controlledHeldTurnId : null;
    const shownConversation = shownTurn ? controlledConversationId : null;
    const shownPendingId = !shownTurn && paintedPendingCancel?.target === target && paintedPendingCancel.selection === selection
      ? paintedPendingCancel.id : null;
    await refreshSessionControls();
    if (!sameSelection()) return;
    // An actual turn takes precedence over queued follow-ups. Stop never silently
    // becomes cancellation of a different pending input in that same chat.
    const nowTurn = target && controlledSessionId === target && controlledSelection === selection ? controlledTurnId ?? controlledHeldTurnId : null;
    if (nowTurn && (!shownTurn || nowTurn === shownTurn)) {
      await stopCurrentTurn(); return;
    }
    // The turn it showed Stop for ended or changed meanwhile (or the read failed): ChatGPT is asked to
    // stop nothing else and no message is cancelled, but main still ends the app's own work for this
    // chat and says what happened (Haz on #1883).
    if (shownTurn) {
      if (target) { await stopShownTurn(target, shownTurn, shownConversation, sameSelection); if (sameSelection()) void refreshSessionControls(); }
      return;
    }
    const pending = shownPendingId
      ? [...pendingComposerInputs, ...startingInputs.values()].find(entry => entry.id === shownPendingId)
      : undefined;
    if (pending && cancellablePendingInput(pending)) {
      const wasStarting = startingInputs.has(pending.id);
      if (wasStarting) cancelledStarts.add(pending.id);
      const cancelled = await run(api.cancelInput(pending.id));
      if (cancelled) {
        forgetStartingInput(pending.id);
        pendingComposerInputs = pendingComposerInputs.filter(row => row.id !== pending.id);
        dismissInputNotice(pending.id);
        paintDeliveryControls();
      } else {
        cancelledStarts.delete(pending.id);
        if (sameSelection()) { await refreshSessionControls(); if (sameSelection()) await stopCurrentTurn(); }
      }
      void refreshInputQueue();
    }
    return;
  }
  const discoveryGeneration = ++composerDiscoveryGeneration;
  const discoverySelection = selectionGeneration, discoverySession = selectedId, discoveryDraft = authoredComposerText();
  const modelSettings = composerSendModel() ?? await ensureComposerModel();
  // Discovery can outlive navigation or draft edits. Only the latest unchanged
  // authored send may continue; a second click must never send the same text twice.
  if (discoveryGeneration !== composerDiscoveryGeneration || discoverySelection !== selectionGeneration || discoverySession !== selectedId ||
      authoredComposerText() !== discoveryDraft || (imageDrafts.get(key) ?? []).some((image, index) => image !== images[index]) ||
      (imageDrafts.get(key)?.length ?? 0) !== images.length) return false;
  if (!modelSettings) { toast(t("Model discovery could not confirm your selection. Choose an available model and thinking effort, then send again.")); return false; }
  const sessionId = selectedId;
  const generation = selectionGeneration;
  // Edit & resubmit (#365): the composer is editing one of this chat's questions.
  const editing = sessionId && editingQuestion?.sessionId === sessionId ? editingQuestion : null;
  if (editing && images.length) { toast(t('An edit changes only the text. Send files in a new message.')); return false; }
  if (editing && plan) { toast(t('An edit is sent as one message, not as a plan.')); return false; }
  const edit = editing ? { messageId: editing.messageId } : undefined;
  const chosenMode = edit ? 'auto' : delivery ?? $<HTMLSelectElement>('sendMode').value;
  const mode = chosenMode === 'tool' ? 'auto' : chosenMode === 'after-turn' && controlledSessionId === selectedId && controlledSelection === selectionGeneration && controlledQueueAtFinish ? 'finish' : chosenMode;
  const dueAt = Date.now();
  const id = crypto.randomUUID();
  const authoredDraft = authoredComposerText();
  const attachmentPayload = { images: images.filter((file): file is InputImage => 'dataUrl' in file), attachments: images.filter((file): file is InputAttachment => 'id' in file),
    ...(chosenMode === 'tool' && !plan ? { delivery: 'tool' as const } : {}),
    ...(mode === 'auto' && !plan && selectedId && controlledSessionId === selectedId && controlledSelection === generation &&
      controlledCanInject && images.some(file => 'id' in file) && injectableAttachments(images) ? { attachmentDelivery: 'tool' as const } : {}) };
  const objective = plan ? planObjective : mode === 'finish' ? undefined : $<HTMLTextAreaElement>('sessionObjective').value.trim() || undefined;
  const authoredSource = plan ? 'objective' as const : 'text' as const;
  // Branch in new chat (#482): the first message of a branch, or its retry before ChatGPT has it.
  const reserved = sessionId ? sessions.find(row => row.id === sessionId) : undefined;
  const branch = sessionId === null && newChatBranch
    ? { sessionId: newChatBranch.sessionId, conversationId: newChatBranch.conversationId, messageId: newChatBranch.messageId }
    : reserved?.origin?.branchOf && reserved.origin.fromSessionId && !reserved.conversationId
      ? { sessionId: reserved.origin.fromSessionId, ...reserved.origin.branchOf } : undefined;
  setStartingInput(id, { id, sessionId, projectId, text, ...attachmentPayload, ...(branch ? { branch } : {}), ...(edit ? { edit } : {}), stages: plan?.slice(1), objective, authoredSource, mode: mode === 'finish' ? 'finish' : mode === 'auto' ? 'auto' : 'after-turn',
    dueAt, ...modelSettings, state: 'queued', owner: null, createdAt: dueAt, conversationId: null });
  replaceComposerDraft();
  input.value = ''; inputDrafts.delete(key);
  // The edit is on its way; the composer gets back the draft it held before the edit began.
  if (editing) {
    editingQuestion = null; paintEditNotice();
    if (editing.previousDraft) { input.value = editing.previousDraft; inputDrafts.set(key, editing.previousDraft); }
  }
  skillPicker?.restore();
  deleteDraftAttachments(key); paintComposerImages();
  if (sessionId === null) pendingNewInput = { id, generation };
  // A page of history takes no live rows: a message sent while one is shown (a search result, or the
  // reply a cancelled branch went back to) reached ChatGPT unseen. The chat returns to its end first.
  if (mode !== 'finish' && sessionId !== null && sessionId === selectedId && onHistoryPage()) jumpToLatest();
  else if (mode !== 'finish' && followOutput()) { sendAnchor = null; readingAfterSend = false; readerAtEnd = true; }
  else if (mode !== 'finish') { sendAnchor = { key: `input:${id}`, inputId: id, before: userMessageKeys(), session: selectedId, seen: false, smoothUntil: 0 }; readingAfterSend = false; }
  void refreshInputQueue();
  paintDeliveryControls();
  try {
    const result = await run(api.sendInput({ id, sessionId, projectId, text, ...attachmentPayload, ...(picture ? { imageRequest: true as const } : {}), ...(branch ? { branch } : {}), ...(edit ? { edit } : {}), stages: plan?.slice(1), objective, authoredSource, automation: mode === 'finish' ? undefined : $<HTMLSelectElement>('chatAutomation').value as InputAutomation, loopAfterTurn: openingLoopDelivery(), mode: mode === 'finish' ? 'finish' : mode === 'auto' ? 'auto' : 'after-turn', dueAt, ...modelSettings }));
    if (cancelledStarts.has(id)) return;
    if (!result) {
      // A disk failure after outbox commit still owns this input. Keep its exact
      // queue/error visible rather than restoring a second copy into the composer.
      const retained = (await run(api.listInputs()))?.find(row => row.id === id);
      if (retained) {
        pendingComposerInputs = [...pendingComposerInputs.filter(row => row.id !== id), retained];
        showAutoSkillReceipt(retained);
        await adoptAcceptedOpening(retained);
        return true;
      }
      // A refused edit stays an edit of that question, with its text back to send again.
      if (editing && selectedId === sessionId && selectionGeneration === generation) {
        editingQuestion = editing; paintEditNotice();
        inputDrafts.set(key, authoredDraft); input.value = authoredDraft; skillPicker?.restore();
      } else if (selectedId === sessionId && selectionGeneration === generation && !authoredComposerText()) {
        inputDrafts.set(key, authoredDraft); input.value = authoredDraft; skillPicker?.restore();
      }
      else if (!inputDrafts.get(key)) inputDrafts.set(key, authoredDraft);
      if (images.length) setDraftAttachments(key, [...images, ...(imageDrafts.get(key) ?? [])]);
      if (draftKey() === key) paintComposerImages();
      if (pendingNewInput?.id === id) pendingNewInput = null;
      return;
    }
    // The accepted IPC result is newer than any queue read started before it. Keep
    // that durable row visible while the next listing crosses the process boundary.
    inputQueueGeneration++;
    pendingComposerInputs = [...pendingComposerInputs.filter(row => row.id !== result.id), result];
    showAutoSkillReceipt(result);
    if (sessionId === null && selectionGeneration === generation && pendingNewInput?.id === id && result.automation &&
        ($<HTMLSelectElement>('chatAutomation').value !== result.automation || openingLoopDelivery() !== result.loopAfterTurn))
      await run(api.setInputAutomation(result.id, $<HTMLSelectElement>('chatAutomation').value as InputAutomation, openingLoopDelivery()));
    if (sessionId === null && selectionGeneration === generation) {
      pendingNewInput = { id: result.id, generation };
      await adoptAcceptedOpening(result);
    }
    $('composerStatus').textContent = '';
    void refreshInputQueue();
    return true;
  } finally { cancelledStarts.delete(id); forgetStartingInput(id); paintDeliveryControls(); void refreshInputQueue(); }
}

// ------------------------------------------------------------------- wiring

/** Opens the search dialog, as ⌘K / Ctrl+K does (the View menu). */
export function openChatSearch(): void {
  chatSearch?.open();
}

/**
 * Switches the session card's body.
 *
 * Settings is reachable only from the gear, so it is deliberately not one of the switcher
 * buttons: while it is open no switcher button is selected, and the gear itself carries
 * the selected state instead. That is what keeps a property sheet from reading as a third
 * view of this session.
 */
export function openChatView(name: string): void {
  showView(name);
}

function showView(name: string): void {
  quoteSelection?.reset();
  const pane = $('chatBody');
  if (name === 'settings') retireDictation();
  const leavingTimeline = timelineShown() && name !== 'timeline';
  if (leavingTimeline) timelineScrollTop = pane.scrollTop;
  $('composer').hidden = name === 'settings';
  $('composerDock').hidden = name === 'settings';
  $('inputQueue').hidden = name !== 'timeline';
  for (const button of $('chatView').querySelectorAll<HTMLButtonElement>('[data-view]')) {
    button.classList.toggle('is-sel', button.dataset.view === name);
  }
  for (const view of document.querySelectorAll<HTMLElement>('#chatBody > .view')) {
    view.hidden = view.dataset.view !== name;
  }
  $('chatSettingsBtn').classList.toggle('is-on', name === 'settings');
  // Another view starts at its top; the chat comes back where its reader left it, or at its end
  // when it was following.
  if (leavingTimeline) pane.scrollTop = 0;
  else if (name === 'timeline' && timelineScrollTop !== null) {
    pane.scrollTop = readerAtEnd && !sendAnchor && !readingAfterSend ? pane.scrollHeight : timelineScrollTop;
    timelineScrollTop = null;
  }
  paintJumpLatest();
}

function selectSession(id: string): void {
  quoteSelection?.reset();
  newChatBranch = null;
  // An edit belongs to its chat: leaving it gives the composer back the draft it held before.
  if (editingQuestion) endEditing(true);
  const ownerChanged = id !== selectedId;
  if (selectedCatalogFallback?.id !== id) selectedCatalogFallback = null;
  rememberDraft();
  selectionGeneration++; chatFind?.selectionChanged(); replaceComposerDraft();
  inputQueueGeneration++;
  $('finishQueue').replaceChildren(); $('finishQueue').hidden = true;
  newChatSelected = false;
  selectedId = id;
  refreshBackgroundProcesses();
  const selected = sessions.find(row => row.id === id);
  applyComposerSessionModel(`${id}:${selectionGeneration}`, composerSessionSelection(selected) ?? null);
  const parent = selected?.origin?.kind === 'worker' ? selected.origin.fromSessionId : null;
  if (parent) expandedWorkers.add(parent);
  selectedProjectId = projectGroup(parent ? sessions.find(row => row.id === parent)?.projectId : selected?.projectId);
  if (selectedProjectId) expandedProjects.add(selectedProjectId);
  setComposerPlaceholder(() => t("Ask anything…"));
  restoreDraft();
  if (ownerChanged) {
    resetActiveDetailRefresh();
    // Retire the prior owner now; retain only its inert painted transcript until the
    // selected detail arrives. Existing async image/load generation fences still apply.
    // Reading away from a sent message belongs to the chat it happened in.
    sendAnchor = null; readingAfterSend = false; readerAtEnd = true;
    events = [];
    totalEvents = 0;
    historyBefore = null;
    detailFor = null;
    detailCursor = null;
    forgetTimelineRows();
    $('timeline').setAttribute('inert', '');
    $('timeline').setAttribute('aria-busy', 'true');
    handoff = null;
    handoffFor = null;
    handoffLoadGeneration++;
  }
  paintSessions();
  if (ownerChanged) {
    paintDetail(false);
    paintHandoff();
    // With Background chats on, the chat's tab becomes the selected one in that window (#1249).
    requestSelectedTabFollow(id);
  }
  void loadDetail();
  void refreshInputQueue();
}

/** Open a chat from the global Scheduled list using the same selection path as the sidebar. */
export async function openScheduledChat(sessionId: string): Promise<void> {
  const opening = ++scheduledOpenGeneration;
  const selection = selectionGeneration;
  // showTab('chat') starts a catalog read before calling here. Let the read current at this moment
  // settle before deciding the target is off-page; a later refresh is fenced by the fallback below.
  await awaitCurrentSessionsLoad();
  if (opening !== scheduledOpenGeneration || selection !== selectionGeneration) return;
  let summary = sessions.find(row => row.id === sessionId);
  if (!summary) {
    const detail = await run(api.getSession(sessionId, { limit: 1 }));
    if (opening !== scheduledOpenGeneration || selection !== selectionGeneration || !detail?.summary) return;
    summary = detail.summary;
    selectedCatalogFallback = summary;
    mergeSessionRows([summary]);
  }
  if (opening !== scheduledOpenGeneration || selection !== selectionGeneration) return;
  selectSession(summary.id);
}

function selectNewChat(projectId: string | null = null, branch: typeof newChatBranch = null): void {
  quoteSelection?.reset();
  if (editingQuestion) endEditing(true);
  newChatBranch = branch;
  rememberDraft(); selectionGeneration++; chatFind?.selectionChanged(); replaceComposerDraft(); pendingNewInput = null;
  inputQueueGeneration++;
  $('finishQueue').replaceChildren(); $('finishQueue').hidden = true;
  selectedCatalogFallback = null;
  resetActiveDetailRefresh();
  newChatSelected = true; selectedId = null; selectedProjectId = projectId; detailFor = null; detailCursor = null;
  requestSelectedTabFollow(null);
  refreshBackgroundProcesses();
  sendAnchor = null; readingAfterSend = false; readerAtEnd = true;
  if (projectId) expandedProjects.add(projectId);
  applyComposerSessionModel(null, null);
  // New Chat selects its existing draft, just like a session. Navigation is not
  // permission to discard authored text, attachments or a prepared workflow.
  $('inputQueue').replaceChildren();
  restoreDraft(); showView('timeline'); paintSessions(); void loadDetail();
  if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    $('composer').animate?.([{ opacity: 0.45 }, { opacity: 1 }], { duration: 150, easing: 'ease-out' });
  }
  setComposerPlaceholder(() => projectId ? t("Message in {0}…", [projects.find(project => project.id === projectId)?.name ?? 'project']) : t("Ask anything…"));
  paintBranchNotices();
  $<HTMLTextAreaElement>('chatInput').focus();
}

export function initChat(next: Deps): void {
  publishDraftAttachments();
  selectedTabFollow = createSelectedTabFollow(id => api.followSessionTab?.(id));
  sidebarCompletion = createSidebarCompletionState();
  sidebarPins = createSidebarPins();
  sidebarOrder = createSidebarOrder($('sessionList'), () => [
    ...projectSortEntries(),
    ...chatGroups.groups.map(group => ({ id: group.id, scope: chatGroupsScope(group.projectId) })),
    ...sessions.filter(entry => !isUnattributedSession(entry) && entry.origin?.kind !== 'worker')
      .map(entry => ({ id: entry.id, scope: pinnedSortScope(chatSortList(entry), pinnedChat(entry)) }))
  ], paintSessions, removeSessionTooltip, {
    // A main chat dragged onto a project or one of its groups (its row or its chats) moves there
    // (#1919); the heading of that place lights up.
    target: (id, at) => {
      const summary = sessions.find(entry => entry.id === id);
      const heading = at?.closest<HTMLElement>('.chat-group, .project-group')?.querySelector<HTMLElement>(':scope > .project-heading, :scope > .chat-group-heading');
      const projectId = heading?.closest<HTMLElement>('.project-group')?.dataset.projectId;
      if (!summary || !heading || !projectId || summary.origin?.kind === 'worker' || summary.origin?.kind === 'helper' || isUnattributedSession(summary)) return null;
      const groupId = heading.classList.contains('chat-group-heading') ? heading.closest<HTMLElement>('.chat-group')?.dataset.groupId : undefined;
      const here = projectGroup(summary.projectId) === projectId;
      if (here && (!groupId || chatGroupOf(chatGroups, summary)?.id === groupId)) return null;
      return heading;
    },
    drop: (id, heading) => {
      const projectId = heading.closest<HTMLElement>('.project-group')?.dataset.projectId;
      const groupId = heading.classList.contains('chat-group-heading') ? heading.closest<HTMLElement>('.chat-group')?.dataset.groupId ?? null : null;
      const summary = sessions.find(entry => entry.id === id);
      if (!projectId || !summary) return;
      if (projectGroup(summary.projectId) === projectId) { if (groupId) void applyChatGroups(api.assignChatGroup(id, groupId)); return; }
      void moveChatToProject(id, projectId, groupId);
    }
  });
  void run(api.chatGroups()).then(state => { if (state) { chatGroups = state; paintSessions(); } });
  deps = next;
  initComposerDictation();
  const stopComposerHeightMotion = installComposerHeightMotion($('composer'));
  const stopComposerDockMotion = installComposerDockMotion($('composerDock'));
  window.addEventListener('beforeunload', () => {
    stopComposerHeightMotion(); stopComposerDockMotion();
  }, { once: true });
  const chatHost = document.querySelector<HTMLElement>('[data-panel="chat"]')!;
  const docks = createWorkspaceDocks(chatHost);
  workspaceDocks = docks;
  const agentToolGroups = new Map<string, HTMLElement>();
  const agentSays = new Map<string, { text: string; row: HTMLElement }>();
  agentPanel = createAgentPanel({
    host: chatHost, mount: docks.body,
    onShow: () => { filePanel?.hide(); docks.adopt('agents'); },
    onEscape: () => { docks.setOpen(false); docks.rightToggle.focus(); },
    load: async id => {
      const detail = await run(api.getSession(id, { limit: 160 }));
      if (!detail) return null;
      const outlined = await api.turnTraces(id, traceTurnIds(detail.events)).catch(() => null);
      return { events: detail.events, traces: outlined?.ok ? outlined.data ?? {} : {} };
    },
    loadActivity: async id => (await run(api.getSession(id, { limit: 400, actions: true })))?.events ?? null,
    openMain: selectSession, working: sessionWorking,
    modelLabel: chatModelName,
    slotLimit: () => workerSlotLimit(deps.state()?.config.multiAgent),
    agent: worker => [...(swarm?.agents ?? []), ...(swarm?.retainedWorkers ?? [])].find(entry => entry.role === 'worker' && entry.id === worker.origin?.agentId &&
      !!entry.conversationId && entry.conversationId === worker.conversationId) ?? null,
    render: (source, id, current, outlines) => {
      const rows = foldAgentCommunication(source).flatMap(event => {
        if (!['user_message', 'assistant_message', 'native_image', 'tool_call', 'page_tool', 'agent_message', 'chat_error'].includes(event.kind)) return [];
        const row = el('div', `ev ev-${event.kind}`); const body = el('div', 'ev-body');
        tagImageRow(row, event);
        row.dataset.timelineKey = `pane:${id}:event:${event.seq}`; rowEvents.set(row, event);
        body.append(eventBody(event, { id, current, history: source })); row.append(body); return [row];
      });
      const summary = sessions.find(entry => entry.id === id);
      const working = !!summary && sessionWorking(summary);
      return groupImageRows(renderRounds(rows, outlines, working, working ? openTurnId(source) : null, `pane:${id}`, agentToolGroups, agentSays, false));
    }
  });
  initChatModels(() => {
    paintLoopDelivery();
    const config = deps.state()?.config;
    if (config) paintContextMeter(sessions.find(session => session.id === selectedId) ?? null, config, confirmedComposerModel());
  });
  $('queueAtFinish').addEventListener('click', () => {
    if ($('queueAtFinish').hidden) return;
    $<HTMLSelectElement>('sendMode').value = 'after-turn';
    const input = $<HTMLTextAreaElement>('chatInput');
    if (input.value.trim() || imageDrafts.get(draftKey())?.length) void sendComposer('finish');
    else { input.focus(); paintDeliveryControls(); }
  });
  $('sendOptions').addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLElement>('[data-delivery]');
    if (!button || $('sendOptions').hidden) return;
    $<HTMLSelectElement>('sendMode').value = button.dataset.delivery!;
    paintDeliveryControls();
  });
  $('automationSwitch').addEventListener('click', (event) => {
    const edit = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-edit-mode]');
    if (edit) {
      if (edit.disabled) return;
      openObjectiveEditor(edit.dataset.editMode as 'goal' | 'loop');
      return;
    }
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-mode]');
    if (!button || button.disabled) return;
    const select = $<HTMLSelectElement>('chatAutomation');
    select.value = button.dataset.mode!;
    select.dispatchEvent(new Event('change'));
    $<HTMLDetailsElement>('composerSettings').open = false;
    $('composerSettings').querySelector<HTMLElement>('summary')!.focus();
  });
  $('chatAutomation').addEventListener('change', async () => {
    goalIntentGeneration++;
    const select = $<HTMLSelectElement>('chatAutomation');
    objectiveEditMode = null;
    cancelGoalRequest();
    if (select.value === 'off') goalDraftView = null;
    select.dataset.edited = 'true'; paintAutomationSwitch();
    const id = selectedId, generation = selectionGeneration;
    const mode = select.value as InputAutomation;
    const opening = id && pendingComposerInputs.find(row => row.sessionId === id && row.opening && !row.deliveredAt && ['queued', 'browser'].includes(row.state));
    if (opening) {
      inputQueueGeneration++;
      opening.automation = mode;
      await run(api.setInputAutomation(opening.id, mode));
      void refreshInputQueue(); return;
    }
    if (!id) {
      const pending = pendingNewInput;
      if (pending?.generation === generation) await run(api.setInputAutomation(pending.id, mode));
      return;
    }
    select.disabled = true; paintAutomationSwitch();
    try { await run(api.setSessionAutomation(id, mode)); }
    finally {
      select.disabled = false;
      if (id === selectedId && generation === selectionGeneration) { delete select.dataset.edited; void refreshSessionControls(); }
      paintAutomationSwitch();
    }
  });
  paintLoopDeliveryTitle();
  $('loopDelivery').addEventListener('change', async () => {
    const id = selectedId, generation = selectionGeneration;
    const select = $<HTMLSelectElement>('loopDelivery');
    paintLoopDeliveryTitle();
    const opening = id && pendingComposerInputs.find(row => row.sessionId === id && row.opening && !row.deliveredAt && ['queued', 'browser'].includes(row.state));
    if (opening) {
      inputQueueGeneration++;
      opening.loopAfterTurn = select.value === 'after-turn';
      opening.automation = $<HTMLSelectElement>('chatAutomation').value as InputAutomation;
      await run(api.setInputAutomation(opening.id, opening.automation, opening.loopAfterTurn));
      void refreshInputQueue(); return;
    }
    if (!id) {
      const pending = pendingNewInput;
      if (pending?.generation === generation)
        await run(api.setInputAutomation(pending.id, $<HTMLSelectElement>('chatAutomation').value as InputAutomation, select.value === 'after-turn'));
      return;
    }
    select.disabled = true;
    try { await run(api.setSessionAutomation(id, $<HTMLSelectElement>('chatAutomation').value as InputAutomation, select.value === 'after-turn')); }
    finally {
      select.disabled = false;
      if (id === selectedId && generation === selectionGeneration) void refreshSessionControls();
    }
  });
  $('sessionObjective').addEventListener('input', () => { cancelGoalRequest(); goalIntentGeneration++; $('sessionObjective').dataset.edited = 'true'; delete $('sessionObjective').dataset.saved; paintTaskActions(); });
  $('sessionObjectiveMode').addEventListener('change', () => { cancelGoalRequest(); goalIntentGeneration++; $('sessionObjective').dataset.edited = 'true'; delete $('sessionObjective').dataset.saved; paintTaskActions(); });
  for (const buttonId of ['saveSessionObjective'] as const) {
    $(buttonId).addEventListener('click', async () => {
      const id = selectedId;
      const objective = $<HTMLTextAreaElement>('sessionObjective');
      if (!id) {
        const draft = objective.value, mode = $<HTMLSelectElement>('sessionObjectiveMode').value as 'goal' | 'loop';
        if (!draft.trim()) return;
        const settings = confirmedComposerModel();
        if (!settings) { toast(t('Reload model choices and select an available model and thinking effort before sending.')); return; }
        closeObjectiveEditor();
        const selection = selectionGeneration, intent = goalIntentGeneration, requestId = crypto.randomUUID();
        const projectId = selectedProjectId;
        const { model, reasoningEffort } = settings;
        const automation = $<HTMLSelectElement>('chatAutomation');
        automation.value = mode;
        automation.dataset.edited = 'true'; paintAutomationSwitch();
        goalProgress = { requestId, selection, phase: 'preparing', text: '' };
        const button = $<HTMLButtonElement>(buttonId); button.dataset.busy = 'true'; paintTaskActions(); paintGoalProgress();
        const current = () => selectedId === null && selectionGeneration === selection && goalIntentGeneration === intent && objective.value === draft && automation.value === mode;
        try {
          const result = await api.draftGoalOpening(draft.trim(), mode, requestId);
          const opening = result.ok ? result.data : null;
          if (!result.ok && current() && goalProgress?.requestId === requestId) goalProgress.error = result.error;
          if (!current()) { if (goalProgress?.requestId === requestId) { goalProgress.phase = 'paused'; paintGoalProgress(); } return; }
          if (!opening) { if (goalProgress?.requestId === requestId) { goalProgress.phase = 'failed'; goalProgress.error ||= 'Opening message generation failed'; paintGoalProgress(); } return; }
          const dueAt = Date.now(), inputId = crypto.randomUUID();
          const entry: InputEntry = { id: inputId, sessionId: null, projectId, text: opening.reply, objective: draft.trim(), authoredSource: 'objective', automation: mode,
            loopAfterTurn: openingLoopDelivery(),
            mode: 'auto', dueAt, model, reasoningEffort, state: 'queued', owner: null, createdAt: dueAt, conversationId: null };
          setStartingInput(inputId, entry); pendingNewInput = { id: inputId, generation: selection };
          goalProgress = { requestId, selection, inputId, phase: 'queued', text: '' }; paintDeliveryControls();
          try {
            const accepted = await run(api.sendInput(entry));
            if (accepted) { inputQueueGeneration++; pendingComposerInputs = [...pendingComposerInputs.filter(row => row.id !== inputId), accepted];
              // Off may arrive while sendInput is still validating/enqueuing, before
              // the outbox row exists. Reconcile that same pending intent after acceptance.
              if (selectionGeneration === selection && pendingNewInput?.id === inputId &&
                  (automation.value !== mode || openingLoopDelivery() !== entry.loopAfterTurn))
                await run(api.setInputAutomation(inputId, automation.value as InputAutomation, openingLoopDelivery()));
              await adoptAcceptedOpening(accepted);
              if (current()) objective.dataset.saved = draft;
            } else if (goalProgress?.requestId === requestId) { goalProgress.phase = 'failed'; goalProgress.error = 'Opening message could not be queued'; }
          } finally { forgetStartingInput(inputId); paintDeliveryControls(); void refreshInputQueue(); }
        } finally { delete button.dataset.busy; paintTaskActions(); }
        return;
      }
      if (objective.dataset.sessionId !== id) return;
      const selection = selectionGeneration, draft = objective.value;
      const text = objective.value.trim();
      if (!text) return;
      closeObjectiveEditor();
      const mode = $<HTMLSelectElement>('sessionObjectiveMode').value as 'goal' | 'loop';
      const button = $<HTMLButtonElement>(buttonId); button.dataset.busy = 'true'; paintTaskActions();
      const requestId = crypto.randomUUID(); goalProgress = { requestId, selection, phase: 'saving', text: '' }; paintGoalProgress();
      try {
        const saved = await run(api.setSessionObjective(id, text, mode));
        if (goalProgress?.requestId === requestId) { goalProgress.phase = saved ? 'saved' : 'failed'; if (!saved) goalProgress.error = 'Task could not be saved'; paintGoalProgress(); }
        if (saved && selectedId === id && selectionGeneration === selection && objective.value === draft &&
            $<HTMLSelectElement>('sessionObjectiveMode').value === mode) { delete objective.dataset.edited; objective.dataset.saved = objective.value; }
      } finally {
        delete button.dataset.busy; paintTaskActions();
        if (selectedId === id) void refreshSessionControls();
      }
    });
  }
  $('resumeLastSummary').addEventListener('click', async () => {
    const id = selectedId, button = $<HTMLButtonElement>('resumeLastSummary'), handoffId = button.dataset.handoffId;
    // One request per chat at a time, each chat on its own (CodeRabbit on #2019); its answer belongs to the
    // chat and selection it was asked in.
    if (!id || !handoffId || summaryActions.has(id)) return;
    const selection = selectionGeneration;
    summaryActions.set(id, selection);
    button.disabled = true;
    try {
      const resumed = await run(api.resumeFromHandoff(id, handoffId));
      if (resumed && selectedId === id && selectionGeneration === selection) toast(t("Opening a new chat with the saved summary"));
    } finally {
      if (summaryActions.get(id) === selection) summaryActions.delete(id);
      if (selectedId === id) { button.disabled = false; void refreshSessionControls(); }
    }
  });
  for (const [buttonId, cancel] of [['compactSession', false], ['cancelCompaction', true]] as const) {
    $(buttonId).addEventListener('click', async () => {
      if (!cancel) { await triggerCompaction(); return; }
      const id = selectedId; if (!id) return;
      const button = $<HTMLButtonElement>(buttonId); button.disabled = true;
      try { await run(api.cancelSessionCompaction(id)); }
      finally { button.disabled = false; if (selectedId === id) void refreshSessionControls(); }
    });
  }
  const appendImages = (owner: ComposerDraftOwner, chosen: InputAttachment[] | null | undefined): boolean => {
    if (!chosen?.length) return false;
    if (!ownsComposerDraft(owner)) { toast(t("Files were not added because the draft changed.")); return false; }
    const combined = [...(imageDrafts.get(owner.key) ?? []), ...chosen];
    if (combined.length > 20 || combined.reduce((sum, file) => sum + ('size' in file ? file.size : 0), 0) > 512 * 1024 * 1024) { toast(t("Attach up to 20 files and 512 MB per message")); return false; }
    setDraftAttachments(owner.key, combined); paintComposerImages();
    return true;
  };
  filePanel = createFilePanel({
    host: chatHost, mount: docks.body,
    onShow: () => { agentPanel?.hide(); docks.adopt('files'); },
    onOpenChanges: () => docks.activate('review'),
    onEscape: () => { docks.setOpen(false); docks.rightToggle.focus(); },
    captureAttachment: () => {
      const owner = composerDraftOwner();
      return attachment => appendImages(owner, [attachment]);
    }
  });
  filePanel.update(selectedLocalProject());
  reviewPanel = createFilePanel({
    host: chatHost, mount: docks.body, reviewOnly: true,
    onCommit: projectId => (commitDialog ??= initCommitDialog(api, {
      flow: () => deps.state()?.config.ui.commitFlow,
      // The chat Review belongs to; its task starts the message.
      task: id => { const chat = openChatSummary(); return selectedLocalProject()?.id === id && chat?.title?.trim() ? chat.title : null; }
    })).open(projectId),
    onShow: () => docks.adopt('review'),
    onEditSource: (id, edit) => {
      if (id !== selectedId) return;
      // Keep side-by-side Review open; close it only when its layout hides the timeline.
      if (chatHost.classList.contains('is-work-dock-expanded') ||
          window.matchMedia?.('(max-width: 850px)').matches) docks.setOpen(false);
      showView('timeline');
      void revealChatLocation(id, edit);
    },
    // A new message: not an edit of an earlier question, which would replace the messages after it.
    // A narrow window shows the dock instead of the chat; it closes so the composer is in view.
    onAskChat: request => {
      // Send submits a prepared plan, not what the composer shows, so the request would sit there unsent.
      if (currentPreparedPlan()) { toast(t("Start or cancel the prepared plan first, then ask again.")); return; }
      if (editingQuestion) endEditing(true);
      if (window.matchMedia?.('(max-width: 850px)').matches) docks.setOpen(false);
      prefillComposer(request);
    },
    onEscape: () => { docks.setOpen(false); docks.rightToggle.focus(); }
  });
  syncSelectedWorkspace();
  const onSendSelection = (text: string): boolean => sendTerminalSelection($<HTMLTextAreaElement>('chatInput'), text);
  workspaceTerminal = createWorkspaceTerminal(() => docks.toggleBottomTerminal(), docks.bottomBody,
    { onEmpty: () => docks.setBottomOpen(false), onClosePanel: () => docks.setBottomOpen(false), onSendSelection });
  workspaceTerminal.update(selectedLocalProject());
  openBottomTerminalWithoutNewShell = () => docks.setBottomOpen(true, false);
  rightWorkspaceTerminal = createWorkspaceTerminal(() => docks.toggleBottomTerminal(), docks.body,
    { id: 'workspaceTerminalRight', dockedTabs: true, onTabsChanged: () => docks.sync(), onSendSelection });
  rightWorkspaceTerminal.update(selectedLocalProject());
  docks.register('review', 'Review', 'i-git-diff', mount => {
    reviewPanel?.mountAt(mount); void reviewPanel?.show();
  }, () => reviewPanel?.hide(), () => selectedLocalProject() !== null);
  docks.registerTerminal({
    show: (mount, createIfEmpty) => rightWorkspaceTerminal?.show(mount, createIfEmpty),
    hide: () => rightWorkspaceTerminal?.hide(), canCreate: () => true,
    newTab: () => rightWorkspaceTerminal?.newTab() ?? null,
    tabs: () => rightWorkspaceTerminal?.tabs() ?? [],
    selectTab: id => rightWorkspaceTerminal?.selectTab(id), closeTab: id => rightWorkspaceTerminal?.closeTab(id),
    moveTab: (id, index) => rightWorkspaceTerminal?.moveTab(id, index)
  }, {
    show: (mount, createIfEmpty) => workspaceTerminal?.show(mount, createIfEmpty),
    hide: () => workspaceTerminal?.hide()
  });
  docks.register('files', 'Files', 'i-folder', mount => {
    filePanel?.mountAt(mount); void filePanel?.show();
  }, () => filePanel?.hide(), () => selectedLocalProject() !== null);
  docks.register('agents', 'Sub-agents', 'i-agents', () => agentPanel?.show(), () => agentPanel?.hide(), () => selectedId !== null);
  $('attachImages').addEventListener('click', async () => {
    const owner = composerDraftOwner();
    appendImages(owner, await run(api.chooseFiles()));
  });
  skillPicker = initSkills({ input: $<HTMLTextAreaElement>('chatInput'), host: $('skillPicker'),
    openButton: $('composerSkills'), addButton: $('composerAddSkill'),
    selectedHost: $('composerSelectedSkills'), owner: () => `${draftKey()}:${composerDraftGeneration}`,
    scope: () => ({ sessionId: selectedId, projectId: selectedLocalProject()?.id ?? selectedProjectId }),
    draft: () => inputDrafts.get(draftKey()), saveDraft: text => inputDrafts.set(draftKey(), text),
    list: scope => api.skillLibrary(scope), command: runComposerCommand,
    commandAvailable: name => !CHAT_COMMANDS.has(name) || openChatSummary() !== null,
    listFiles: async (projectId, directory) => {
      const result = await api.listProjectFiles(projectId, directory);
      if (!result.ok) throw new Error(result.error);
      return result.data;
    } });
  skillPicker.restore();
  $('generateFinishGoal').addEventListener('click', async () => {
    const button = $<HTMLButtonElement>('generateFinishGoal'), id = selectedId, turnId = controlledTurnId;
    if (!id || !turnId || button.hidden || button.disabled || controlledSessionId !== id || controlledSelection !== selectionGeneration) return;
    const owner = `${id}:${turnId}`;
    button.dataset.busy = owner; paintDeliveryControls();
    try { await run(api.generateFinishGoal(id, turnId)); }
    finally {
      if (button.dataset.busy === owner) delete button.dataset.busy;
      if (selectedId === id) void refreshSessionControls();
      else paintDeliveryControls();
    }
  });
  $('composer').addEventListener('dragover', event => {
    if (!event.dataTransfer?.types.some(type => type === 'text/plain') || event.dataTransfer.types.includes('Files')) return;
    event.preventDefault(); event.dataTransfer.dropEffect = 'copy';
  });
  $('composer').addEventListener('drop', async event => {
    if (!event.dataTransfer?.types.some(type => type === 'text/plain') || event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    const text = event.dataTransfer.getData('text/plain'), owner = composerDraftOwner();
    if (text) { const file = await run(api.attachText(text)); if (file) appendImages(owner, [file]); }
  });
  window.addEventListener('paste', async event => {
    const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'));
    if (!files.length) return;
    event.preventDefault();
    const owner = composerDraftOwner();
    if (files.length + (imageDrafts.get(owner.key)?.length ?? 0) > 20) { toast(t('Attach up to 20 files per message')); return; }
    appendImages(owner, await run(api.dropFiles(files)));
  });
  // #1884 (Haz): files dragged over the window go to the message being written, so the composer says
  // so while they are over it: the existing composer outlined, and its own placeholder as the one-line
  // hint (no overlay, nothing to collide with the Plan row above). The Folders card keeps its own drops.
  // Leaving the window, dropping and ending the drag end it. dragover repeats about every 350 ms
  // (±200) while the drag rests, so only a much longer silence ends a drag whose leave was missed.
  let dropGlow: ReturnType<typeof setTimeout> | undefined;
  const fileDrop = (on: boolean) => {
    clearTimeout(dropGlow);
    if (on) dropGlow = setTimeout(() => fileDrop(false), 1500);
    $('composer').classList.toggle('is-file-drop', on);
    if (on === fileDragOver) return;
    fileDragOver = on;
    setComposerPlaceholder(composerPlaceholder);
  };
  window.addEventListener('dragover', event => {
    if ((event.target as Element | null)?.closest?.('#foldersCard') || !event.dataTransfer?.types?.includes?.('Files')) { fileDrop(false); return; }
    event.preventDefault(); event.dataTransfer.dropEffect = 'copy';
    fileDrop(true);
  });
  window.addEventListener('dragleave', event => { if (!event.relatedTarget) fileDrop(false); });
  window.addEventListener('dragend', () => fileDrop(false));
  window.addEventListener('drop', async event => {
    fileDrop(false);
    if ((event.target as Element | null)?.closest?.('#foldersCard') || !event.dataTransfer?.types?.includes?.('Files')) return;
    event.preventDefault();
    const files = Array.from(event.dataTransfer.files), owner = composerDraftOwner();
    if (!files.length) return;
    if (files.length + (imageDrafts.get(owner.key)?.length ?? 0) > 20) { toast(t('Attach up to 20 files per message')); return; }
    appendImages(owner, await run(api.dropFiles(files)));
  });
  api.onWriteSession?.(id => { selectSession(id); $<HTMLTextAreaElement>('chatInput').focus(); });
  $('newChat').addEventListener('click', () => {
    selectNewChat();
  });
  // A project picked or added elsewhere published a newer durable catalog. A list refresh started
  // before it may still return an empty catalog and otherwise erase this sidebar group.
  const showAddedProject = (project: LocalProject, generation: number) => {
    ++sessionsLoadGeneration;
    projects = [...projects.filter(row => row.id !== project.id), project];
    expandedProjects.add(project.id);
    if (generation === selectionGeneration) selectNewChat(project.id); else paintSessions();
  };
  // With ChatGPT Projects to choose from, a new project's own is decided right after it is added (#1756).
  const offerChatgptProject = (project: LocalProject, known: ReadonlySet<string>, asked: boolean) => {
    if (asked && !known.has(project.id) && !project.chatgpt) setTimeout(() => void chatgptProjectPicker.offer(project, 'added'), 0);
  };
  const addLocalProject = async () => {
    const button = $<HTMLButtonElement>('addProject'); button.disabled = true;
    const generation = selectionGeneration;
    try {
      const asked = await chatgptProjectPicker.hasChoices();
      const known = new Set(projects.map(row => row.id));
      const project = await run(asked ? api.addProject({ chatgpt: 'later' }) : api.addProject());
      if (project) { showAddedProject(project, generation); offerChatgptProject(project, known, asked); }
    } catch (error) {
      toast(t(error instanceof Error ? error.message : String(error)));
    } finally { button.disabled = false; }
  };
  // The composer's Share a folder means a folder on this computer: straight to the picker.
  $('composerFolder').addEventListener('click', () => void addLocalProject());
  scheduleDialog = initScheduleDialog(api, () => void paintScheduleLine());
  let sshDialogGeneration = 0;
  const sshProjectDialog = initSshProjectDialog(api, (project, known, asked) => {
    showAddedProject(project, sshDialogGeneration);
    offerChatgptProject(project, known, asked);
  }, async () => ({ asked: await chatgptProjectPicker.hasChoices(), known: new Set(projects.map(row => row.id)) }));
  // A folder on this computer, or one on a server (#1469).
  $('addProject').addEventListener('click', event => {
    event.preventDefault();
    toggleRowMenu({
      owner: 'add-project',
      // The Inbox hides the Projects heading and opens this from its own add button: the menu sits there.
      anchor: () => $('chatList').querySelector<HTMLElement>('[data-inbox-control="add"]') ?? document.getElementById('addProject'),
      label: () => t('Add a project folder'),
      items: () => [
        { action: 'add-local-project', label: () => t('Folder on this computer…'), icon: 'i-folder', run: () => void addLocalProject() },
        { action: 'add-ssh-project', label: () => t('Folder on a server (SSH)…'), icon: 'i-terminal', run: () => { sshDialogGeneration = selectionGeneration; sshProjectDialog.open(); } }
      ]
    });
  });
  const composerMenus = [...document.querySelectorAll<HTMLDetailsElement>('.composer-menu, .session-controls')];
  document.addEventListener('click', (event) => {
    for (const menu of composerMenus) if (!menu.contains(event.target as Node) || ((event.target as HTMLElement).closest('button') && !(event.target as HTMLElement).closest('[data-keep-menu]'))) menu.open = false;
  });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') for (const menu of composerMenus) menu.open = false; });
  // After every other handler: a focused queued task moves with the same keys, and text fields keep theirs.
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    if (!visible || document.querySelector<HTMLElement>('.app')?.dataset.screen !== 'chat' || keyBelongsElsewhere(event.target)) return;
    // Only the selected chat's own loaded timeline: not while the chat's settings or another view of
    // the pane is shown, nor while a switch still shows the previous chat's rows.
    if (!selectedId || detailFor !== selectedId || !timelineShown()) return;
    event.preventDefault();
    jumpOwnMessage(event.key === 'ArrowUp' ? -1 : 1);
  });
  $('chatInput').addEventListener('input', () => {
    recall = null;
    // The same message recalled again later must change the live region to be read again.
    const recalled = $('recallAnnounce'); if (recalled.textContent) recalled.textContent = '';
    const hasText = !!authoredComposerText().trim();
    const plan = taskPlans.get(draftKey());
    if (plan && !plan.stages && plan.requestId) {
      cancelTaskPlan();
      if (hasText) taskPlans.set(draftKey(), { text: '', requestId: null, stages: null, sending: false, progress: null, error: null });
    }
    paintDeliveryControls(); paintTaskActions();
  });
  $('chatInput').addEventListener('keydown', (event) => {
    // A slash or @file menu on screen keeps its arrows, also while it loads, has no choices, or is
    // closed by this very key because the caret left its fragment.
    const menuShown = !!skillPicker?.open();
    // Any key but Esc ends an armed Esc-to-stop, also one the menu or prompt recall takes.
    if (event.key !== 'Escape') disarmEscapeStop();
    if (skillPicker?.keydown(event)) { disarmEscapeStop(); return; }
    if (!menuShown && (recallPrompt(event) || escapeStopsTurn(event))) return;
    // Codex's "Enter key behavior": Enter sends, or only Cmd/Ctrl+Enter does and Enter adds a line.
    const enterSends = deps.state()?.config.ui.enterSends !== false || event.metaKey || event.ctrlKey;
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && enterSends) { event.preventDefault(); if (currentPreparedPlan() || authoredComposerText().trim() || imageDrafts.get(draftKey())?.length) $<HTMLFormElement>('composer').requestSubmit(); }
    // Cmd/Ctrl+Shift+Enter sends the other way than the Follow-up default (Codex does the same).
    else if (event.key === 'Enter' && event.shiftKey && (event.metaKey || event.ctrlKey) && !event.isComposing) {
      event.preventDefault();
      if (!authoredComposerText().trim() && !imageDrafts.get(draftKey())?.length) return;
      if ($('sendOptions').hidden || currentPreparedPlan() || taskPlans.has(draftKey())) { $<HTMLFormElement>('composer').requestSubmit(); return; }
      retireDictation();
      const other = $<HTMLSelectElement>('sendMode').value === 'after-turn' ? 'auto' : 'after-turn';
      // A leading app command runs as Enter would run it, not as a Skill directive.
      if (/^\s*\/[a-z]/i.test($<HTMLTextAreaElement>('chatInput').value)) void sendTypedCommand(false, other);
      else void sendComposer(other);
    }
  });
  $('composerSettings').addEventListener('toggle', paintTaskActions);
  $('composerSettings').querySelector('summary')!.addEventListener('click', () => {
    // Retain the same contents through closing; switching views here on close
    // would flash the task editor during the exit transition.
    if (!$<HTMLDetailsElement>('composerSettings').open) {
      $('composerSettings').classList.add('mode-picker');
      if (objectiveEditMode) { objectiveEditMode = null; paintAutomationSwitch(); }
    }
  });
  initContextMeter();
  usageChip = initUsageChip(() => openSettingsTab('usage'));
  {
    // Only the reader's own scrolling releases the send hold: the wheel, touch, scrolling keys and
    // the scrollbar itself. Clicking content (a tool group, a call's details, a link) never does,
    // nor does a key that acts on a focused control (Space toggling a disclosure), nor
    // programmatic scrolling.
    const pane = $('chatBody');
    /** How long a wheel, touch or key waits for the scroll it starts before it stops counting. */
    const INTENT_SETTLE_MS = 100;
    let intent: { generation: number; scrolled: boolean } | null = null;
    let heldPointer: { id: number; generation: number; middle: boolean; released: boolean } | null = null;
    let intentFrame: number | null = null;
    const clearIntent = (): void => {
      intent = null;
      heldPointer = null;
      if (intentFrame !== null) window.cancelAnimationFrame(intentFrame);
      intentFrame = null;
    };
    const noteIntent = (): void => {
      if (heldPointer && heldPointer.generation !== selectionGeneration) heldPointer = null;
      const owner = intent?.generation === selectionGeneration ? intent : { generation: selectionGeneration, scrolled: false };
      intent = owner;
      if (intentFrame !== null) window.cancelAnimationFrame(intentFrame);
      // Input that did not move anything expires, but not at the next frame: a smooth wheel scroll
      // starts one frame after its wheel event, so that frame's callback ran before the first scroll
      // and a single notch up never counted as reading (the reader was then pulled back to the end
      // by the next resize or delivery). Wait two frames and at least INTENT_SETTLE_MS; a slow or
      // hidden rendering opportunity still cannot age out real input.
      const armedAt = performance.now();
      let frames = 0;
      const expire = (): void => {
        frames++;
        if (frames < 2 || performance.now() - armedAt < INTENT_SETTLE_MS) { intentFrame = window.requestAnimationFrame(expire); return; }
        intentFrame = null;
        if (intent === owner && !owner.scrolled && heldPointer?.generation !== owner.generation) intent = null;
      };
      intentFrame = window.requestAnimationFrame(expire);
    };
    const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
    pane.addEventListener('wheel', noteIntent, { passive: true });
    pane.addEventListener('touchmove', noteIntent, { passive: true });
    pane.addEventListener('keydown', event => {
      if (scrollKeys.has(event.key) && !(event.target as Element).closest('summary, button, a, input, textarea, select, [contenteditable]')) noteIntent();
    });
    // The scrollbar itself, and middle-button autoscroll, which starts anywhere over the content.
    pane.addEventListener('pointerdown', event => {
      // A second middle click only cancels the toggle. A new scrollbar press may itself
      // move the viewport, so retire the old owner before classifying that new input.
      if (heldPointer?.released && heldPointer.generation === selectionGeneration) {
        clearIntent();
        if (event.button === 1) return;
      }
      if (event.target !== pane && event.button !== 1) return;
      const middle = event.button === 1 && pane.scrollHeight > pane.clientHeight &&
        !(event.target as Element).closest('a, button, input, textarea, select, [contenteditable]');
      heldPointer = { id: event.pointerId, generation: selectionGeneration, middle, released: false };
      noteIntent();
    }, { passive: true, capture: true });
    const releasePointer = (event: PointerEvent): void => {
      if (!heldPointer || heldPointer.id !== event.pointerId) return;
      const generation = heldPointer.generation;
      // Chromium's middle-click toggle starts moving after the button was released in its
      // deadzone. Keep that pending input until its first scroll, or an explicit cancellation.
      if (heldPointer.middle && !intent?.scrolled && event.type === 'pointerup') {
        heldPointer.released = true;
        return;
      }
      heldPointer = null;
      if (intent?.generation === generation && (!intent.scrolled || event.type === 'pointercancel')) clearIntent();
    };
    window.addEventListener('pointerup', releasePointer, { passive: true });
    window.addEventListener('pointercancel', releasePointer, { passive: true });
    window.addEventListener('blur', () => { if (heldPointer) clearIntent(); });
    window.addEventListener('pointerdown', event => {
      if (heldPointer?.released && !pane.contains(event.target as Node)) clearIntent();
    }, { passive: true, capture: true });
    window.addEventListener('keydown', event => { if (event.key === 'Escape' && heldPointer?.released) clearIntent(); }, { capture: true });
    pane.addEventListener('scroll', () => {
      if (intent?.generation === selectionGeneration && timelineShown()) {
        intent.scrolled = true;
        if (heldPointer?.released) heldPointer = null;
        // The absolute end, reserve included: scrolling up out of an underfilled page's blank
        // space is reading too, and must not be pulled back down by the next delivery.
        readerAtEnd = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 2;
        if (sendAnchor) { sendAnchor = null; readingAfterSend = true; }
        if (readingAfterSend && distanceFromTail() <= 1) readingAfterSend = false;
      }
      paintJumpLatest();
    }, { passive: true });
    // Keep a smooth/inertial gesture through its final position, then retire its authority.
    pane.addEventListener('scrollend', () => {
      if (intent && heldPointer?.generation === intent.generation) intent.scrolled = false;
      else clearIntent();
    }, { passive: true });
    const dock = el('div', 'jump-latest-dock');
    const jump = el('button', 'jump-latest') as HTMLButtonElement;
    jump.id = 'jumpLatest'; jump.type = 'button'; jump.append(icon('i-arrow-down'));
    ui(jump, 'title', () => t('Jump to latest')); ui(jump, 'aria-label', () => t('Jump to latest'));
    jump.addEventListener('click', jumpToLatest);
    dock.append(jump); pane.append(dock);
  }
  $('createPlan').addEventListener('click', () => {
    // The toolbar toggle only arms planning; Send/Enter generates from the draft.
    if (taskPlans.has(draftKey())) dismissTaskPlan();
    else { taskPlans.set(draftKey(), { text: '', requestId: null, stages: null, sending: false, progress: null, error: null }); paintTaskPlan(); $('chatInput').focus(); }
  });
  $('composer').addEventListener('submit', (event) => {
    event.preventDefault();
    // Explicit user submission ends dictation; no transcript event can rewrite a new draft.
    retireDictation();
    const controlAction = event.submitter === $('chatSend') && $('chatSend').dataset.action === 'stop';
    if (currentPreparedPlan()) void sendPreparedPlan();
    else if (!controlAction && /^\s*\/[a-z]/i.test($<HTMLTextAreaElement>('chatInput').value)) void sendTypedCommand(controlAction);
    // The button showed Stop (or Cancel): that is what it does, also with Plan armed (CodeRabbit).
    else if (controlAction) void sendComposer(undefined, undefined, undefined, true);
    else if (taskPlans.has(draftKey())) {
      if (!$('createPlan').dataset.busy) void createTaskPlan(deps.state()?.config.ui.planBackend ?? 'chatgpt');
    } else void sendComposer(undefined, undefined, undefined, controlAction);
  });

  $('chatBookmarks').addEventListener('click', () => toggleRowMenu({
    owner: 'bookmarks', anchor: () => $('chatBookmarks'), label: () => t('Bookmarks'), items: bookmarkMenuItems, wide: true
  }));
  onRowMenuChange(() => $('chatBookmarks').setAttribute('aria-expanded', String(rowMenuOpenFor('bookmarks'))));
  chatFind = initChatFind({
    selectedId: () => selectedId,
    find: async (id, query) => (await run(api.findInChat(id, query))) ?? null,
    reveal: revealChatLocation,
    row: rowForLocation
  });
  quoteSelection = initQuoteSelection({ timeline: $('timeline'), input: $<HTMLTextAreaElement>('chatInput'), blocked: () => !!currentPreparedPlan() });
  chatSearch = initChatSearch({
    select: (id, match) => {
      if (id !== selectedId) { pendingNewInput = null; selectSession(id); }
      if (match) void revealSearchMatch(id, match);
    },
    selectedId: () => selectedId,
    // The chats the sidebar lists, newest first: sub-agents, helpers and diagnostics rows stay out.
    recent: () => sessions
      .filter(entry => entry.origin?.kind !== 'worker' && entry.origin?.kind !== 'helper' && !isUnattributedSession(entry))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(entry => ({ id: entry.id, title: entry.title })),
    // #1884 (Haz): a curated few, named and keyed as the menus and the shortcuts dialog name them.
    actions: () => {
      const rows = shortcutGroups(() => deps.state()?.config.ui.enterSends !== false).flatMap(group => group.rows);
      const keyed = (label: () => string, run: () => void, available?: () => boolean): PaletteAction =>
        ({ label, run, available, keys: () => rows.find(row => row.label() === label())?.keys() ?? [] });
      // An action on the chat's view goes back to the chat first, so it is not done out of sight (CodeRabbit on #1890).
      const inChat = (run: () => void) => (): void => { deps.palette?.showChat?.(); run(); };
      return [
        keyed(() => t('New chat'), () => $('newChat').click()),
        keyed(() => t('Find in chat'), inChat(() => chatFind?.open()), () => selectedId !== null),
        ...(['review', 'terminal', 'files', 'agents'] as const).map(view => keyed(
          () => t(view === 'review' ? 'Review' : view === 'terminal' ? 'Terminal' : view === 'files' ? 'Files' : 'Sub-agents'),
          // A terminal takes the keyboard itself; the other views put it on their tab.
          inChat(() => docks.activate(view, { focus: view !== 'terminal' })), () => docks.canActivate(view))),
        ...(deps.palette?.actions() ?? [])
      ];
    },
    settings: query => deps.palette?.settings(query) ?? [],
    // An action chosen for one chat never runs for the next one (CodeRabbit on #1890).
    epoch: () => `${selectionGeneration}:${selectedId ?? ''}:${selectedProjectId ?? ''}`
  });
  $('sessionList').addEventListener('click', (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-id]');
    if (!row?.dataset.id || row.dataset.id === selectedId) return;
    pendingNewInput = null;
    selectSession(row.dataset.id);
  });
  $('sessionList').addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || !['Enter', ' '].includes(event.key)) return;
    const target = event.target as HTMLElement;
    const control = target.closest<HTMLElement>('[data-session-select]');
    const row = control?.closest<HTMLElement>('[data-id]');
    if (!control || target !== control || !row?.dataset.id) return;
    event.preventDefault();
    if (row.dataset.id === selectedId) return;
    pendingNewInput = null;
    selectSession(row.dataset.id);
  });
  initChatCycle($('sessionList'), () => selectedId);
  $('sessionList').closest<HTMLElement>('.scroll')?.addEventListener('scroll', maybePageSessions);
  // Prefetch the visible edge, retaining direction across collapsed batches.
  // Layout restoration alone never starts another history read.
  const historyPane = $('chatBody');
  let pendingScrollDirection = 0;
  historyPane.addEventListener('wheel', event => {
    pendingScrollDirection = Math.sign(event.deltaY);
    requestHistory(pendingScrollDirection);
  }, { passive: true });
  let pointerScrollTop: number | null = null;
  historyPane.addEventListener('pointerdown', () => { pointerScrollTop = historyPane.scrollTop; });
  window.addEventListener('pointerup', () => { pointerScrollTop = null; });
  historyPane.addEventListener('keydown', event => {
    pendingScrollDirection = ['ArrowUp', 'PageUp', 'Home'].includes(event.key) ? -1 : ['ArrowDown', 'PageDown', 'End'].includes(event.key) ? 1 : 0;
    requestHistory(pendingScrollDirection);
  });
  historyPane.addEventListener('scroll', () => {
    if (pointerScrollTop !== null) {
      const direction = Math.sign(historyPane.scrollTop - pointerScrollTop);
      pointerScrollTop = historyPane.scrollTop;
      requestHistory(direction);
    } else if (pendingScrollDirection) {
      const direction = pendingScrollDirection;
      pendingScrollDirection = 0;
      requestHistory(direction);
    }
    if (historyDemand) void fillTimelineHistory();
  }, { passive: true });
  // The visible chat area also shrinks without new content: opening the bottom terminal or a
  // side panel, or a growing message box. Use the reader's existing intent here too: explicit
  // round inspection releases following even when its indicator was reached at the tail.
  if (typeof ResizeObserver === 'function') {
    let lastHeight = historyPane.clientHeight;
    new ResizeObserver(() => {
      const height = historyPane.clientHeight;
      if (height !== lastHeight && timelineShown() && readerAtEnd && !sendAnchor && !readingAfterSend) historyPane.scrollTop = historyPane.scrollHeight;
      lastHeight = height;
    }).observe(historyPane);
  }
  installFormulaMenu($('timeline'));
  $('timeline').addEventListener('click', event => {
    // Disclosure changes deliberately change geometry. Padding retained for an
    // earlier reconciliation is not part of the collapsed headline's height.
    // A held sent message keeps its padding: the hold measures it again once the disclosure moved.
    if (!sendAnchor && (event.target as Element).closest('summary')) $('timelineContent').style.removeProperty('--timeline-scroll-reserve');
  });
  // Opening a disclosure or resizing the window changes geometry between repaints. Observing the
  // content and the pane corrects the hold after layout and before paint, so the held message never
  // shows a clamped frame.
  if (typeof ResizeObserver === 'function') {
    // Content height at the last observation. Following needs real growth: at a fractional zoom a
    // badge can move the height by a rounding pixel, and following that moved every message.
    let observedHeight = $('chatBody').scrollHeight;
    const observer = new ResizeObserver(() => {
      if (!timelineShown()) return;
      holdSentMessage();
      // Growth that no repaint saw (a row expanding, an image loading, streamed text): follow it
      // while the reader is at the end. Older history pages never follow.
      const pane = $('chatBody');
      const grew = pane.scrollHeight - observedHeight >= ROUNDING_PX;
      observedHeight = pane.scrollHeight;
      if (grew && followOutput() && readerAtEnd && !sendAnchor && !readingAfterSend && historyBefore === null &&
          distanceFromTail() >= ROUNDING_PX) {
        pane.scrollTop = pane.scrollHeight;
        paintJumpLatest();
      }
    });
    observer.observe($('timelineContent')); observer.observe($('chatBody'));
  } else $('timeline').addEventListener('toggle', () => { holdSentMessage(); }, true);

  $('chatView').addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-view]');
    if (!button?.dataset.view) return;
    showView(button.dataset.view);
  });


  $('chatAgentFilter').addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-agent]');
    if (!button) return;
    agentFilter = button.dataset.agent === '' ? null : (button.dataset.agent ?? null);
    // A recall pages through the messages the old filter showed.
    recall = null;
    paintDetail();
  });

  $('chatRefresh').addEventListener('click', event => { event.preventDefault(); void refreshAll(); });
  $('markAllSeen').addEventListener('click', () => markAllSeen());

  $('copyHandoff').addEventListener('click', async () => {
    if (!handoff) return;
    const copied = await run(api.writeClipboard(handoff.text));
    if (copied) toast(t('Handoff copied'));
  });

  $('swarmReset').addEventListener('click', async () => {
    // Permanent, like removing recorded images: ask first. A misclick used to end running
    // workers and delete every worker history at once.
    if (!window.confirm(t('Clear all workers? Running workers stop, and their saved histories are removed for good. Their chats stay in ChatGPT.'))) return;
    const state = await run(api.resetSwarm());
    if (state) {
      paintSwarm(state);
      toast(t('Workers cleared; retained Git checkouts can be reviewed below.'));
    }
  });

  // Which of the two things happened is decided in the main process and reported back,
  // so the toast describes the actual outcome rather than the intent of the click.
  $('worktreeCleanupSection').addEventListener('click', async (event) => {
    const target = event.target as HTMLElement;
    if (target.closest<HTMLElement>('[data-worktree-review]')) {
      await showWorktreeCleanupOffers();
      return;
    }
    const worktreeRemove = target.closest<HTMLElement>('[data-worktree-remove]');
    if (worktreeRemove) {
      const runId = worktreeRemove.dataset.runId;
      const agentId = worktreeRemove.dataset.agentId;
      if (!runId || !agentId) return;
      const button = worktreeRemove as HTMLButtonElement;
      if (button.disabled) return;
      const restoreFocus = document.activeElement === button;
      const initialActions = [...$('worktreeCleanupList').querySelectorAll<HTMLButtonElement>('[data-worktree-remove]')];
      const initialIndex = initialActions.indexOf(button);
      button.disabled = true;
      try {
        const result = await run(api.removeWorktreeCleanupOffer(runId, agentId));
        if (!result) return;
        toast(result.removed ? t('Worker checkout removed; its Git branch was preserved.') : t('Worker checkout kept.'));
        await showWorktreeCleanupOffers();
      } finally {
        // If confirmation is cancelled or inspection fails, the action stays usable.
        button.disabled = false;
        // Refresh replaces the clicked row. Keep keyboard focus in the same group rather
        // than dropping it to the page body when the focused control is detached.
        if (restoreFocus && (document.activeElement === button || document.activeElement === document.body ||
            !document.activeElement?.isConnected)) {
          const actions = [...$('worktreeCleanupList').querySelectorAll<HTMLButtonElement>('[data-worktree-remove]')];
          const same = actions.find(action => action.dataset.runId === runId && action.dataset.agentId === agentId);
          (same ?? actions[Math.min(Math.max(initialIndex, 0), actions.length - 1)] ?? $('worktreeCleanupReview')).focus();
        }
      }
      return;
    }
  });
  $('swarmList').addEventListener('click', async (event) => {
    const target = event.target as HTMLElement;
    const button = target.closest<HTMLElement>('[data-clear]');
    const id = button?.dataset.clear;
    if (!id) return;
    const outcome = await run(api.clearAgent(id, button?.dataset.runId));
    if (!outcome) return;
    paintSwarm(outcome.swarm);
    toast(
      outcome.cleared === 'run'
        ? t('Run cleared — worker Git checkouts can be reviewed below')
        : outcome.cleared === 'worker'
          ? t('{0} cleared — its checkout can be reviewed below', [id])
          : t(outcome.reason)
    );
  });

  for (const id of CHAT_INPUTS) {
    $(id).addEventListener('change', () => void deps.save());
  }

  wireGoal(() => deps.save());
  // Only the person's press turns Sub-agents on for the reviewer, through Home's own switch and save.
  $('goalReviewerWorkers').addEventListener('click', async () => {
    const workers = $<HTMLInputElement>('homeMaEnabled');
    if (workers.checked) return;
    workers.checked = true;
    // The saved state hides this row with the focused button in it; the reviewer's choice keeps the keyboard's place.
    const button = $<HTMLButtonElement>('goalReviewerWorkers');
    if (document.activeElement === button) $<HTMLSelectElement>('goalReviewer').focus();
    if (await deps.save()) return;
    // Refused (an invalid field elsewhere): Sub-agents stay off, and the switch must not say otherwise.
    workers.checked = false;
    if (document.activeElement === $('goalReviewer') && !$('goalReviewerWorkersRow').hidden) button.focus();
  });

  $('bridgeUnpair').addEventListener('click', async () => {
    const state = await run(api.unpairExtension());
    if (state) toast(t('Browser disconnected'));
  });
  $('bridgeFolder').addEventListener('click', async () => {
    const dir = await run(api.openExtensionFolder());
    if (dir) toast(t('Extension folder opened'));
  });

  api.onSessionChanged(scheduleReload);
  api.onBackgroundProcessesChanged(refreshBackgroundProcesses);
  api.onTaskProgress(progress => {
    if (!goalProgress || progress.requestId !== goalProgress.requestId || goalProgress.selection !== selectionGeneration) return;
    Object.assign(goalProgress, progress); paintGoalProgress();
  });
  api.onSwarmChanged(paintSwarm);
}
