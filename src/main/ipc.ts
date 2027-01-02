import { appBrand } from './app-brand.js';
import { conversationIdFromChatUrl } from '../shared/chat-url.js';
import { registerAgentOutputIpc } from './agent-output-ipc.js';
import { onChatsAtOnceChange, resumeAutomaticSends } from './chats-at-once.js';
import { MAX_CHAT_STYLE_CHARS } from '../shared/chat-style.js';
import { registerWorkspaceTerminalIpc } from './workspace-terminal-ipc.js';
import { forgetSurfaceTokens } from './mcp/persistent-paths.js';
import { firefoxAddonUrl } from '../shared/firefox-addon.js';
import { approvalCardView, approvalScopeFor, grantApprovalScope, requestApprovalAnswer, revokeApprovalScope } from './approval-wait.js';
import { registerDictationIpc } from './dictation.js';
import { CONNECTOR_SUFFIX_MAX, CONNECTOR_SUFFIX_PATTERN } from '../shared/connector-names.js';
import { setStopNoticeTranslations } from './stuck-notice.js';
import { dialogLabel, mainText, setMainTextTranslations } from './main-texts.js';
import { MAIN_TEXTS } from '../shared/main-texts.js';
import { MAX_TASK_REQUEST_CHARS } from '../shared/task-progress.js';
import { MAX_COMPACT_FOCUS_CHARS } from '../shared/handoff.js';
import { restoreCheckpoint, restoreTurnCheckpoint, turnCheckpointRef } from './checkpoints/index.js';
import { applyLoginStartup, supportsLoginStartup } from './window-lifecycle.js';
import { startControlApi, stopControlApi } from './control-api.js';
import { appearanceSchema } from './appearance-schema.js';
import { mergeAppearance } from '../shared/appearance.js';
import { prepareSessionPrompt, prepareSkillFollowup } from './session/prompt.js';
import { importSkillFile, importSkillPackage, listManagedSkills, listSkills, managedSkillDirectory, removeSkill, setManagedSkillEnabled } from './skills.js';
import { checkGitHubSkillUpdates, importGitHubSkill, linkGitHubSkill, updateGitHubSkill } from './skill-github.js';
import { SKILL_ID_PATTERN } from '../shared/skills.js';
import { listSkillLibrary } from './skill-library.js';
import { installRecommendedSkill, listRecommendedSkills } from './recommended-skills.js';
import { noteChatOrigin } from './session/recorder.js';
import { refreshAppProxy } from './app-proxy.js';
import { committedResumeAncestorsFromSummary, DEFAULT_RECORDING_STORAGE_GIB, REASONING_EFFORTS, RECORDING_STORAGE_LIMITS_GIB, type RecordingStorageLimitGiB, type SessionChange } from '../shared/session.js';
import { safeExternalLink } from '../shared/external-link.js';
import { wakeBrowserWork } from './browser-wake.js';
import { refreshKeepAwake } from './keep-awake.js';
import { getChatModels, startChatModelDiscovery, configureChatModelDiscovery } from './chat-models.js';
import { releaseSessionFinish, requestSessionFinishGoal } from './session/finish.js';
import { GOAL_MARKER_INSTRUCTION } from '../shared/goal-templates.js';
import { validateInputImages } from './session/input-images.js';
import { stageInputAttachment, stageInputAttachments, type AttachmentSource } from './session/input-attachments.js';
import { recordDeliveredInput, recordedInputImage } from './session/input-history.js';
import { UI_BASE_ZOOM } from './window-layout.js';
import { paintWindowTheme } from './theme.js';
import { reportedUsageLimits, usageOverview } from './session/usage.js';
import { usageChipState } from '../shared/usage-chip.js';
import { exportUsageCsv } from './session/usage-export.js';
import { readProviderUsage } from './provider-usage.js';
import { inputArgs, deliveryProof, enqueueInput, listInputs, outboxRetainsAttachment, editQueuedInput, sendQueuedInputNow, reorderQueuedInputs, setInputAutomation, configureInputDelivery, pausedBrowserHelpers, cancelFinishInputs, forgetOwnSent, type InputEntry } from './session/input.js';
import { draftOpeningMessage, onGoalChange, nativeGoalFailure } from './goal.js';
import { cancelTaskRequest, runTaskRequest } from './task-request.js';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isValidTopic, normalizeServer, testPhonePush } from './phone-push.js';
import { connectTelegram, disconnectTelegram, onTelegramChange, telegramView, testTelegram } from './telegram-app.js';

import { DEFAULT_PHONE_PUSH, type PhonePushSettings } from '../shared/phone-push.js';
import { retryGoalBrowserHelper } from './goal.js';
import { requestBrowserPreferences } from './browser-preferences.js';
import { cancelWebChatTitleCheck, captureWebChatTitleForRename, readWebChatTitle, renameWebChatTitle } from './web-chat-title.js';
import { sendDesktopInput, cancelDesktopInput, retryQueuedInputBrowser, retireDesktopOpening } from './session/start-input.js';
import { isSessionRemoving, withSessionRemoval } from './session/removal.js';
import { wakeBrowserUrl } from './browser-startup.js';
import { registerPluginIpc } from './plugins-ipc.js';
import { deletePet, importPet, loadPetAsset, petLibraryState, petPositions, setPetEnabled, setPetFavorite, setPetPosition } from './pet-library.js';
import { assignChatGroup, chatGroupsState, createChatGroup, deleteChatGroup, forgetChatGroupMember, renameChatGroup } from './chat-groups.js';
import { petOverlayControlState, refreshPetOverlayActivities, refreshPetOverlayAppearance, setPetOverlayVisible } from './pet-overlay.js';
import { confirmedPluginSchemas, pluginRefreshPublications, pluginRefreshStatuses, onPluginRefreshChange, pluginRefreshUnreadable, resetPluginRefreshLedger } from './plugin-refresh.js';
/**
 * IPC surface.
 *
 * A fixed list of named handlers, each validating its own input with zod. There is no
 * generic "call this method" or "read this file" channel, so a compromised renderer
 * gains only the operations listed below — it can never reach the filesystem or spawn
 * a process directly. Secrets travel one way: the renderer can set or clear the API
 * key but can never read it back.
 */

import { answerDesktopAsk, currentDesktopAsk, mirrorDesktopAsk } from './desktop-ask-window.js';
import { app, BrowserWindow, clipboard, desktopCapturer, dialog, ipcMain, nativeTheme, shell, type IpcMainInvokeEvent } from 'electron';
import { repairMacOSPermissions, resetMacOSPermissions } from './computer/macos-grants.js';
import { testLinuxScreenshotConsent } from './computer/linux-screenshot-consent.js';
import { z } from 'zod';
import {
  CAPABILITIES,
  browserExtensionRequired,
  CHAT_BROWSERS,
  GOAL_MODES,
  GOAL_PROVIDERS,
  GOAL_REASONING_LEVELS,
  type AppState,
  type Config,
  type SettingsBackupChoice
} from '../shared/types.js';
import { MAX_GOAL_SYSTEM_PROMPT_CHARS } from '../shared/goal.js';
import { DEFAULT_HANDOFF_LENGTH, HANDOFF_LENGTHS, MAX_HANDOFF_PROMPT_CHARS } from '../shared/handoff.js';
import { CUSTOM_CONTINUE_MAX_CHARS } from '../shared/recovery.js';
import { applySettings, connect, disconnect, getStatus, onStatusChange, rememberRunningSurfaceTokens } from './connection.js';
import { effectiveCapabilities, getConfig, updateConfig, MAX_MCP_INSTRUCTIONS_CHARS, browserBridgePortSchema, settingsRecovered } from './config.js';
import { UI_LANGUAGES } from '../shared/ui-language.js';
import { CHATGPT_PROJECT_ID, PROJECT_COLORS } from '../shared/projects.js';
import { chatgptProjectChoices } from './chatgpt-project-catalog.js';
import { bridgePortSelection } from './bridge-ports.js';
import { clearAllGoalSwitches, persistMasterGoalStopNow, draftTaskPlan, listGoalModels, MODEL_PAGE_SIZE, retireGoalDrafts, goalBackendFor, goalSwitchFor, setGoalSwitchNow, setGoalReplyActiveNow, setGoalObjectiveNow } from './goal.js';
import { forgetExposedSurface } from './mcp/server.js';
import { runningToolActivity } from './mcp/call-context.js';
import { onBackgroundExecChange, runningExecProcesses, stopExecProcess } from './codex/ownership.js';
import { keychainNoticeReady } from './keychain-notice.js';
import { runDiagnostics } from './diagnostics.js';
import { collectReportFacts, readRecentLog, renderDiagnosticsReport, saveDiagnosticsReport, systemFacts, memoryFacts, windowPageFacts } from './diagnostics-report.js';
import { answerUserRequest, clearProjectNote, getSessionOrNullIfMissing, listSessions, readTurnTraces } from './session/store.js';
import { deleteSchedule, listScheduleItems, listSchedules, runScheduleNow, safeFailureReason, saveSchedule, scheduleRepeatSchema, setSchedulePaused } from './scheduled-runs.js';
import { formatLogAsJson, formatLogForClipboard, getLog, logInfo, logWarn, onLog } from './logger.js';
import { markStartup } from './startup-timing.js';
import { managedWorktreeCleanupOffers, acknowledgeManagedWorktreeCleanupOffer } from './agents.js';
import { listOfferedWorkerWorktrees, disposeOfferedWorkerWorktree, WorkerWorktreeError } from './worktrees/index.js';
import type { WorkerWorktreeCleanupOffer } from '../shared/session.js';
import { unifiedExecManager } from './codex/manager.js';
import { inFlightToolCalls } from './mcp/call-context.js';
import { RESERVED_ROOT_NAMES, uniqueRootName, validateNewRoot, SandboxError, resolvePath } from './sandbox.js';
import { addProject, addRemoteProject, createChatgptProjectFor, linkChatgptProject, unlinkChatgptProject, expireArmedProjectCreates, getSessionProject, listProjects, localProjectPath, moveChatWithGroup, onProjectLinkChange, projectWorkspace, relatedFolderViews, removeProject, retryProjectCreate, setProjectColor, setProjectSecretsShieldOff, setRelatedFolders } from './projects.js';
import { createProjectEntry, listProjectDirectory, previewProjectFile, projectFileTarget, renameProjectEntry, revalidateProjectFileTarget, saveProjectTextFile, serverFileSnapshot } from './project-files.js';
import { ProjectFileWatchSet } from './project-file-watcher.js';
import { ProjectGitWatchSet, readProjectGitDiff, readProjectGitSnapshot } from './project-git.js';
import { hasSecret, isEncryptionAvailable, readSecretsFor, secureStorageStatus, setAsideUnreadableSecrets, setSecret, setSecrets, storedSecretsUnreadable, type SecretKey } from './secrets.js';
import { BackupError, buildBackup, changedSettings, widerAccess, exportableSecret, openSecrets, overlaySettings, passphraseLongEnough, pickByShape, readBackup, settingsForBackup, withoutPerComputer, type ParsedBackup } from './settings-backup.js';
import { setupApiKeySlot } from '../shared/setup-profile.js';
import { addSetupProfile, removeSetupProfile, switchSetupProfile } from './setup-profiles.js';
import { bundledVersion, locateBinary } from './tunnel/locate.js';
import { TUNNEL_ID_PATTERN } from './tunnel/index.js';
import {
  bridgeStatus,
  publishBridgePortChange,
  companionDiagnostics,
  sessionInputActivity,
  recoveryHeldByCalls, recoveryInputAllowed,
  sessionControlsFor, userRequestViews, cancelAssistantRecovery, pickupNow, stopSessionTurn, endOwnWorkAfterStop, setSessionAutomation, setSessionObjective, compactSession, resumeFromSavedSummary, cancelSessionCompaction,
  cancelWorkerCommands,
  chatUrl,
  revealChatInBrowser,
  pendingCommands,
  onBridgeChange,
  startBridge,
  stopBridge,
  sweepStaleSwarm,
  unpair,
  followChatInBackground,
  browserPickupContext,
  notifyBrowserActivity
} from './bridge.js';
import { extensionDir } from './extension-path.js';
import { APP_VERSION, extensionDownloadUrl } from './version.js';
import {
  deleteSession,
  clearImageStorage,
  onRecordingStorageFullChange,
  recordingStorageFull,
  clearSessionName,
  renameSession,
  getSession,
  getImageStorage,
  setRecordingStorageLimit,
  readHandoff,
  readToolEditReview,
  readEditReviewAsset,
  readEvents,
  withSessionMutationFence
} from './session/store.js';
import { readChatEdits, reviewChatEditPath } from './session/chat-edits.js';
import { netTurnChanges, netTurnFileDiff, turnFileEdits, type EditAt } from './session/turn-changes.js';
import { forgetSession, notifyChanged, onSessionChange } from './session/recorder.js';
import { findInSession, locateMessage, locateSearchMatch, searchSessions } from './session/search.js';
import { listBookmarks, setBookmark } from './session/bookmarks.js';
import { readSessionEvents, readSessionList, sessionListCursorSchema } from './session/read-model.js';
import { exportSessionMarkdown } from './session/markdown-export.js';
import { commitProjectChanges, createPullRequest, pushProject, readCommitState } from './project-commit.js';
import { exportSessionPage } from './session/page-export.js';
import { feedbackIssueUrl, operatingSystemName, systemVersion } from './feedback.js';
import { saveCodeFile } from './code-file.js';
import { blockedChatIds, setChatsBlocked } from './session/blocked-chats.js';
import { setChatsTrusted, trustedChatIds } from './session/trusted-chats.js';
import {
  clearAgent,
  onSwarmChange,
  pauseSwarmForDisable,
  persistAgentAuthorityNow,
  workerPrimeOwner,
  resetSwarm,
  swarmState
} from './agents.js';
import { forgetWorkspaceRoot, renameWorkspaceRoot } from './workspace.js';
import { hostPlatformInfo } from './platform.js';
import {
  MAX_COMMAND_ALLOWLIST_RULES,
  MAX_COMMAND_ALLOWLIST_RULE_CHARS,
  validateCommandAllowlistRule
} from '../shared/command-allowlist.js';
import { cosBrowserSignedIn, onCosBrowserSignInChange } from './cos-browser/sign-in.js';
import { loadCosBrowser, syncCosBrowser } from './cos-browser/selection.js';
import { onConnectorProofChange } from './connector-proof.js';
import { opensInCosBrowser } from '../shared/cos-browser-sites.js';
import { openInPreferredBrowser } from './browser.js';
import { checkForUpdatesIfStale, manualDownloadUrl, markInstallOnQuit, onUpdateChange, updateStatus } from './update.js';
import { updateAll } from './update-all.js';
import {
  getMacOSDesktopAccess,
  onMacOSDesktopAccessChange,
  refreshMacOSDesktopAccess
} from './computer/index.js';

/** Why phone settings cannot be saved as they are, or null. Only an enabled form is checked. */
function phonePushProblem(push: { enabled: boolean; ntfy?: boolean; topic: string; server: string }): string | null {
  // ntfy's topic and server matter only while ntfy is a destination; Telegram needs neither (#1934).
  if (!push.enabled || push.ntfy === false) return null;
  if (!isValidTopic(push.topic)) return 'Choose a topic of letters, digits, - and _ (up to 64).';
  if (!normalizeServer(push.server)) return 'Enter the address of an ntfy server, such as https://ntfy.sh.';
  return null;
}

/** Fixed native Settings destinations; authored chat links use the shared web/mail policy. */
const ALLOWED_LINKS = new Set([
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
]);

const capabilityPatch = z.object(
  Object.fromEntries(CAPABILITIES.map((c) => [c, z.boolean()])) as Record<
    (typeof CAPABILITIES)[number],
    z.ZodBoolean
  >
);

const settingsPatch = z.object({
  // This computer's connector name suffix; see shared/connector-names.ts. Spaces are collapsed.
  connectorSuffix: z.string().max(64).transform(value => value.trim().replace(/\s+/g, ' '))
    .refine(value => value.length <= CONNECTOR_SUFFIX_MAX && CONNECTOR_SUFFIX_PATTERN.test(value),
      'Use up to 32 letters, digits, spaces, dots, dashes or underscores').optional(),
  capabilities: capabilityPatch,
  readOnly: z.boolean(),
  commandAllowlist: z.object({
    enabled: z.boolean(),
    mode: z.enum(['allow', 'deny']).optional().default('allow'),
    rules: z.array(z.string().max(MAX_COMMAND_ALLOWLIST_RULE_CHARS).superRefine((rule, ctx) => {
      const message = validateCommandAllowlistRule(rule);
      if (message) ctx.addIssue({ code: 'custom', message });
    })).max(MAX_COMMAND_ALLOWLIST_RULES)
  }),
  tunnel: z.object({
    profileId: z.string().max(64).optional(),
    profileEpoch: z.number().int().nonnegative().optional(),
    pluginsTunnelId: z.string().max(128).refine(v => v === '' || TUNNEL_ID_PATTERN.test(v), 'Expected tunnel_ followed by 32 hex characters').optional(),
    kind: z.enum(['openai', 'cloudflared', 'manual']),
    tunnelId: z
      .string()
      .max(128)
      .refine((v) => v === '' || TUNNEL_ID_PATTERN.test(v), 'Expected tunnel_ followed by 32 hex characters'),
    // The Desktop connector's own tunnel. Empty is normal and means "not published":
    // Desktop is optional, and most users will never create a second Secure Tunnel.
    desktopTunnelId: z
      .string()
      .max(128)
      .refine((v) => v === '' || TUNNEL_ID_PATTERN.test(v), 'Expected tunnel_ followed by 32 hex characters'),
    binaryPath: z.string().max(4096)
  }),
  ui: z.object({
    appearance: appearanceSchema.optional(),
    autoContinue: z.boolean().optional(),
    defaultChatModel: z.string().trim().min(1).max(80).optional(),
    defaultChatReasoning: z.enum(REASONING_EFFORTS).optional(),
    chatBrowser: z.enum(CHAT_BROWSERS).optional(),
    cosBrowserMinimize: z.enum(['taskbar', 'tray']).optional(),
    desktopAsk: z.enum(['off', 'active', 'always']).optional(),
    desktopUnattributed: z.boolean().optional(),
    linuxDesktopEnabled: z.boolean().optional(),
    developerMode: z.boolean().optional(),
    playfulStatus: z.boolean().optional(),
    playfulContinue: z.boolean().optional(),
    announceTurns: z.boolean().optional(),
    customContinue: z.string().trim().max(CUSTOM_CONTINUE_MAX_CHARS).optional(),
    // #1856: absent is the built-in text; '' leaves that part out.
    chatPersonality: z.string().trim().max(MAX_CHAT_STYLE_CHARS).optional(),
    chatWritingStyle: z.string().trim().max(MAX_CHAT_STYLE_CHARS).optional(),
    // #1794: the renderer saves only an address on this computer; main checks it again before use.
    sendCheckUrl: z.string().trim().max(300).optional(),
    followOutput: z.boolean().optional(),
    showMessageTimes: z.boolean().optional(),
    mentionCore: z.boolean().optional(),
    mentionPlugins: z.boolean().optional(),
    language: z.enum(UI_LANGUAGES).optional(),
    browserPreferences: z.object({ overwrite: z.boolean(), durations: z.boolean() }).strict().optional(),
    cosBrowserTrayHint: z.boolean().optional(),
    finishTool: z.boolean().optional(),
    planBackend: z.enum(['chatgpt', 'api']).optional(),
    finishAction: z.enum(['notify', 'goal']).optional(),
    finishHoldOnStop: z.boolean().optional(),
    finishLeadMinutes: z.number().int().min(3).max(5).optional(),
    backgroundChats: z.boolean().optional(),
    backgroundPlacement: z.enum(['window', 'group']).optional(),
    followUp: z.enum(['steer', 'queue']).optional(),
    enterSends: z.boolean().optional(),
    browserBridgePort: browserBridgePortSchema.optional(),
    browserOnly: z.boolean().optional(),
    autoRefreshPlugins: z.boolean().optional(),
    autoRefreshPluginsAsked: z.boolean().optional(),
    autoSelectSkills: z.boolean().optional(),
    tabsToKeepOpen: z.number().int().min(1).max(50).optional(),
    minimizeToTray: z.boolean(),
    showTrayIcon: z.boolean().optional(),
    autoConnect: z.boolean(),
    startAtLogin: z.boolean().optional(),
    turnNotifications: z.boolean().optional(),
    sounds: z.boolean().optional(),
    rotateTurnMinutes: z.number().int().min(0).max(120).optional(),
    idlePageCloseMinutes: z.number().int().min(0).max(1440).optional(),
    rotateStopFallback: z.boolean().optional(),
    localAppUsage: z.boolean().optional(),
    composerUsageChip: z.boolean().optional(),
    keepAwake: z.boolean().optional(),
    keepScreenAwake: z.boolean().optional(),
    privacyScreenshots: z.boolean(),
    phonePush: z.object({
      enabled: z.boolean(), ntfy: z.boolean().optional(), server: z.string().max(2048), topic: z.string().max(64), needsYou: z.boolean(), failures: z.boolean(),
      finishedAfterMinutes: z.number().int().min(0).max(240).nullable(), onlyWhenAway: z.boolean(),
      quietHours: z.object({ from: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), to: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }).strict().nullable(),
      includeDetails: z.boolean(),
      telegramSteer: z.boolean().optional()
    }).strict().optional(),
    secretsShield: z.boolean().optional(),
    // Set from the Commit dialog (projectCommit:flow); a settings save carries it through.
    commitFlow: z.enum(['commit', 'ask-push', 'pr']).optional(),
    theme: z.enum(['light', 'dark', 'system'])
  }),
  sessions: z.object({
    record: z.boolean(),
    retainDays: z.number().int().min(0).max(3650),
    advisoryTokens: z.number().int().min(10_000).max(4_000_000),
    limitTokens: z.number().int().min(10_000).max(4_000_000),
    checkWebChatTitles: z.boolean().optional(),
    renameWebChatTitles: z.boolean().optional(),
    storageLimitGiB: z.number().refine(size => (RECORDING_STORAGE_LIMITS_GIB as readonly number[]).includes(size))
      .transform(size => size as RecordingStorageLimitGiB).optional()
  }),
  compaction: z.object({
    auto: z.boolean(),
    // Floored well above what a fresh chat holds, so a threshold cannot be set somewhere
    // every conversation is already past the moment it opens.
    autoTokens: z.number().int().min(10_000).max(4_000_000),
    handoffPrompt: z.string().trim().min(1).max(MAX_HANDOFF_PROMPT_CHARS),
    handoffLength: z.enum(HANDOFF_LENGTHS).optional()
  }),
  multiAgent: z.object({
    enabled: z.boolean(),
    defaultModel: z.string().max(80).optional(),
    defaultReasoning: z.enum(['', ...REASONING_EFFORTS]).optional(),
    maxWorkers: z.number().int().min(1).max(8),
    globalMaxWorkers: z.number().int().min(0).max(64).optional(),
    chatsAtOnce: z.number().int().min(0).max(10).optional(),
    allowUnattributedCalls: z.boolean(),
    strictChatAllowlist: z.boolean().optional(),
    recoverAgentTabs: z.boolean(),
    waitForSubAgents: z.boolean().optional(),
    autoWorktrees: z.boolean().optional(),
    endSleepingWorkerProcesses: z.boolean().optional(),
    archiveWorkerChats: z.boolean().optional()
  }),
  mcp: z.object({
    instructions: z.string().trim().max(MAX_MCP_INSTRUCTIONS_CHARS),
    persistentUrls: z.boolean().optional(),
    suppressUnattributedNotices: z.boolean().optional(),
    browserToolsEnabled: z.boolean().optional()
  }).strict().optional(),
  controlApi: z.object({ enabled: z.boolean(), allowActions: z.boolean().optional() }).strict().optional(),
  projects: z.object({ codeCheckpoints: z.boolean() }).strict().optional(),
  goal: z.object({
    impulseMinutes: z.number().int().min(0).max(60).optional(),
    includeToolCalls: z.boolean().optional(),
      backend: z.enum(['api', 'chatgpt', 'templates']).optional(),
      loopBackend: z.enum(['api', 'chatgpt']).optional(),
      helperModel: z.string().trim().min(1).max(80).optional(),
      helperReasoning: z.enum(REASONING_EFFORTS).optional(),
      reviewerModel: z.string().trim().max(80).optional(),
    enabled: z.boolean(),
    // Which of the two standing modes the switch runs. One field, so the renderer has no way
    // to describe a state where Goal and Loop are both on.
    mode: z.enum(GOAL_MODES),
    // Which LLM endpoint Goal/Loop drafts run on, plus the custom endpoint's base URL.
    // The URL is stored verbatim and validated at draft time (see resolveGoalBaseUrl):
    // a shape check here would either duplicate that logic or silently rewrite the address.
    provider: z.object({
      kind: z.enum(GOAL_PROVIDERS),
      baseUrl: z.string().max(2048)
    }),
    // An OpenRouter model id while the provider is openrouter, validated only as a shape:
    // the catalogue changes weekly, and an allow-list here would mean this app deciding
    // which models exist.
    // The leading `~` is OpenRouter's own marker for an alias that always resolves to the
    // newest model in a family — `~deepseek/deepseek-v4-flash-latest` and eleven others. The
    // picker lists them because the listing does, so refusing them here meant the one kind
    // of entry most worth choosing was the one kind that could not be saved.
    // A custom endpoint names its own models (`llama3.1`, a deployment id), so while custom
    // it is any non-empty id instead.
    model: z.string().min(1).max(160),
    reasoning: z.enum(GOAL_REASONING_LEVELS),
    prompt: z.string().trim().min(1).max(MAX_GOAL_SYSTEM_PROMPT_CHARS),
    objectivePrompt: z.string().trim().min(1).max(MAX_GOAL_SYSTEM_PROMPT_CHARS),
    loopPrompt: z.string().trim().min(1).max(MAX_GOAL_SYSTEM_PROMPT_CHARS)
  }).superRefine((goal, ctx) => {
    if (goal.provider.kind !== 'custom' && !/^~?[a-z0-9._-]+\/[a-z0-9._-]+(:[a-z0-9._-]+)?$/i.test(goal.model)) {
      ctx.addIssue({
        code: 'custom',
        path: ['model'],
        message: 'Expected an OpenRouter model id like vendor/model'
      });
    }
  })
});

const settingsSave = z.object({ base: settingsPatch, patch: settingsPatch }).strict();
type SettingsSnapshot = z.infer<typeof settingsPatch>;

/**
 * Three-way merge for the renderer's settings form.
 *
 * The Chrome extension is a second writer for Goal/Auto Compact. The renderer previously sent
 * a blind full snapshot for every checkbox/theme edit, so a snapshot captured just before an
 * extension write could land just after it and silently undo that newer value. A field which is
 * unchanged between `base` and `wanted` was not edited by this renderer save and therefore keeps
 * the current main-process value. A field that differs was deliberately edited here and wins.
 */
function mergeSettings(current: Config, base: SettingsSnapshot, wanted: SettingsSnapshot): Omit<SettingsSnapshot, 'controlApi' | 'projects'> & { controlApi: Config['controlApi']; projects: Config['projects'] } {
  const tunnelEdited = (['tunnelId', 'desktopTunnelId', 'pluginsTunnelId'] as const)
    .some(key => (base.tunnel[key] ?? '') !== (wanted.tunnel[key] ?? ''));
  if (tunnelEdited && ((base.tunnel.profileId ?? 'default') !== (current.tunnel.profileId ?? 'default') ||
      (base.tunnel.profileEpoch ?? 0) !== (current.tunnel.profileEpoch ?? 0))) {
    throw new Error('Setup profile changed. Edit the tunnel ID in the selected profile again.');
  }
  const pick = <T>(live: T, before: T, next: T): T => (Object.is(before, next) ? live : next);
  // Field by field, like the rest of the form: a change elsewhere never undoes one made here.
  const mergePhonePush = (live: PhonePushSettings | undefined, before: Partial<PhonePushSettings> | undefined, next: (Omit<PhonePushSettings, 'ntfy'> & { ntfy?: boolean }) | undefined): PhonePushSettings | undefined => {
    if (!next) return live;
    const now = { ...DEFAULT_PHONE_PUSH, ...live }, was = { ...DEFAULT_PHONE_PUSH, ...before };
    // A form or backup from before Telegram has no ntfy switch: it changes nothing about it.
    const wanted: PhonePushSettings = { ...next, ntfy: next.ntfy ?? was.ntfy, telegramSteer: next.telegramSteer ?? was.telegramSteer };
    const field = <K extends keyof PhonePushSettings>(key: K): PhonePushSettings[K] =>
      JSON.stringify(was[key]) === JSON.stringify(wanted[key]) ? now[key] : wanted[key];
    const merged: PhonePushSettings = {
      enabled: field('enabled'), ntfy: field('ntfy'), server: field('server'), topic: field('topic'), needsYou: field('needsYou'), failures: field('failures'),
      finishedAfterMinutes: field('finishedAfterMinutes'), onlyWhenAway: field('onlyWhenAway'), quietHours: field('quietHours'), includeDetails: field('includeDetails'),
      ...(field('telegramSteer') !== undefined ? { telegramSteer: field('telegramSteer') } : {})
    };
    return { ...merged, server: normalizeServer(merged.server) ?? merged.server.trim() };
  };
  const pickRules = (live: string[], before: string[], next: string[]): string[] =>
    before.length === next.length && before.every((rule, index) => rule === next[index]) ? live : next;
  const capabilities = Object.fromEntries(
    CAPABILITIES.map((capability) => [
      capability,
      pick(current.capabilities[capability], base.capabilities[capability], wanted.capabilities[capability])
    ])
  ) as Config['capabilities'];
  // The two switches merge independently, and actions never outlive the API. A form that omits
  // `allowActions` leaves it as it is.
  let controlApi = current.controlApi;
  if (wanted.controlApi) {
    const enabled = pick(current.controlApi.enabled, base.controlApi?.enabled ?? false, wanted.controlApi.enabled);
    const allowActions = wanted.controlApi.allowActions === undefined
      ? current.controlApi.allowActions
      : pick(current.controlApi.allowActions, base.controlApi?.allowActions ?? false, wanted.controlApi.allowActions);
    controlApi = { enabled, allowActions: enabled && allowActions === true };
  }
  // A form that omits the section leaves the live value alone.
  const projects: Config['projects'] = wanted.projects
    ? { codeCheckpoints: pick(current.projects.codeCheckpoints, base.projects?.codeCheckpoints ?? false, wanted.projects.codeCheckpoints) }
    : current.projects;
  return {
    ...(wanted.connectorSuffix === undefined ? {} : {
      connectorSuffix: pick(current.connectorSuffix ?? '', base.connectorSuffix ?? '', wanted.connectorSuffix)
    }),
    mcp: wanted.mcp ? {
      instructions: pick(current.mcp.instructions, base.mcp?.instructions ?? '', wanted.mcp.instructions),
      persistentUrls: pick(current.mcp.persistentUrls === true, base.mcp?.persistentUrls === true, wanted.mcp.persistentUrls ?? current.mcp.persistentUrls === true),
      suppressUnattributedNotices: wanted.mcp.suppressUnattributedNotices === undefined
        ? current.mcp.suppressUnattributedNotices === true
        : pick(current.mcp.suppressUnattributedNotices === true, base.mcp?.suppressUnattributedNotices === true, wanted.mcp.suppressUnattributedNotices),
      browserToolsEnabled: wanted.mcp.browserToolsEnabled === undefined
        ? current.mcp.browserToolsEnabled !== false
        : pick(current.mcp.browserToolsEnabled !== false, base.mcp?.browserToolsEnabled !== false, wanted.mcp.browserToolsEnabled)
    } : current.mcp,
    controlApi,
    projects,
    capabilities,
    readOnly: pick(current.readOnly, base.readOnly, wanted.readOnly),
    commandAllowlist: {
      enabled: pick(current.commandAllowlist.enabled, base.commandAllowlist.enabled, wanted.commandAllowlist.enabled),
      mode: pick(current.commandAllowlist.mode, base.commandAllowlist.mode, wanted.commandAllowlist.mode),
      rules: pickRules(current.commandAllowlist.rules, base.commandAllowlist.rules, wanted.commandAllowlist.rules)
    },
    tunnel: {
      ...current.tunnel,
        pluginsTunnelId: wanted.tunnel.pluginsTunnelId === undefined ? current.tunnel.pluginsTunnelId ?? ''
          : pick(current.tunnel.pluginsTunnelId ?? '', base.tunnel.pluginsTunnelId ?? '', wanted.tunnel.pluginsTunnelId),
      kind: pick(current.tunnel.kind, base.tunnel.kind, wanted.tunnel.kind),
      tunnelId: pick(current.tunnel.tunnelId, base.tunnel.tunnelId, wanted.tunnel.tunnelId),
      desktopTunnelId: pick(
        current.tunnel.desktopTunnelId,
        base.tunnel.desktopTunnelId,
        wanted.tunnel.desktopTunnelId
      ),
      binaryPath: pick(current.tunnel.binaryPath, base.tunnel.binaryPath, wanted.tunnel.binaryPath)
    },
    ui: {
      // Fields the settings form does not own (the What's New version) stay as they are; every
      // save rebuilt \`ui\` without them, so What's New came back after any changed setting.
      ...current.ui,
      appearance: mergeAppearance(current.ui.appearance, base.ui.appearance, wanted.ui.appearance),
      autoContinue: pick(current.ui.autoContinue, base.ui.autoContinue, wanted.ui.autoContinue),
      defaultChatModel: pick(current.ui.defaultChatModel, base.ui.defaultChatModel, wanted.ui.defaultChatModel),
      defaultChatReasoning: pick(current.ui.defaultChatReasoning, base.ui.defaultChatReasoning, wanted.ui.defaultChatReasoning),
      chatBrowser: pick(current.ui.chatBrowser, base.ui.chatBrowser, wanted.ui.chatBrowser),
      cosBrowserMinimize: pick(current.ui.cosBrowserMinimize, base.ui.cosBrowserMinimize, wanted.ui.cosBrowserMinimize),
      // None saved is the default, off: a stale snapshot without the field and the form's Off are the same
      // choice, so the live value stays (also when none is saved, so nothing reads as changed).
      desktopAsk: (base.ui.desktopAsk ?? 'off') === (wanted.ui.desktopAsk ?? 'off') ? current.ui.desktopAsk : wanted.ui.desktopAsk,
      // None saved is off, as in desktopAsk: a stale snapshot without the field changes nothing.
      desktopUnattributed: (base.ui.desktopUnattributed === true) === (wanted.ui.desktopUnattributed === true)
        ? current.ui.desktopUnattributed : wanted.ui.desktopUnattributed,
      linuxDesktopEnabled: (base.ui.linuxDesktopEnabled === true) === (wanted.ui.linuxDesktopEnabled === true)
        ? current.ui.linuxDesktopEnabled : wanted.ui.linuxDesktopEnabled,
      developerMode: pick(current.ui.developerMode, base.ui.developerMode, wanted.ui.developerMode),
      playfulStatus: pick(current.ui.playfulStatus, base.ui.playfulStatus, wanted.ui.playfulStatus),
      playfulContinue: pick(current.ui.playfulContinue, base.ui.playfulContinue, wanted.ui.playfulContinue),
      announceTurns: pick(current.ui.announceTurns, base.ui.announceTurns, wanted.ui.announceTurns),
      // An emptied field means the built-in phrases again.
      customContinue: pick(current.ui.customContinue, base.ui.customContinue, wanted.ui.customContinue || undefined),
      // Unlike the Continue prompt, an emptied part is kept as '': it means "leave this part out".
      chatPersonality: pick(current.ui.chatPersonality, base.ui.chatPersonality, wanted.ui.chatPersonality),
      chatWritingStyle: pick(current.ui.chatWritingStyle, base.ui.chatWritingStyle, wanted.ui.chatWritingStyle),
      // An emptied address turns the send check off.
      sendCheckUrl: pick(current.ui.sendCheckUrl, base.ui.sendCheckUrl, wanted.ui.sendCheckUrl || undefined),
      followOutput: pick(current.ui.followOutput, base.ui.followOutput, wanted.ui.followOutput),
      // An absent value is off: a form from before the switch sends off without an edit (CodeRabbit on #1948).
      showMessageTimes: (base.ui.showMessageTimes === true) === (wanted.ui.showMessageTimes === true)
        ? current.ui.showMessageTimes : wanted.ui.showMessageTimes,
      mentionCore: pick(current.ui.mentionCore, base.ui.mentionCore, wanted.ui.mentionCore),
      mentionPlugins: pick(current.ui.mentionPlugins, base.ui.mentionPlugins, wanted.ui.mentionPlugins),
      // Not part of the settings form: reported by the window and the extension, carried through.
      language: current.ui.language,
      commitFlow: current.ui.commitFlow,
      browserPreferences: current.ui.browserPreferences,
      cosBrowserTrayHint: current.ui.cosBrowserTrayHint,
      finishTool: pick(current.ui.finishTool, base.ui.finishTool, wanted.ui.finishTool),
      planBackend: pick(current.ui.planBackend, base.ui.planBackend, wanted.ui.planBackend),
      finishAction: pick(current.ui.finishAction, base.ui.finishAction, wanted.ui.finishAction),
      finishHoldOnStop: pick(current.ui.finishHoldOnStop, base.ui.finishHoldOnStop, wanted.ui.finishHoldOnStop),
      finishLeadMinutes: pick(current.ui.finishLeadMinutes, base.ui.finishLeadMinutes, wanted.ui.finishLeadMinutes),
      backgroundChats: pick(current.ui.backgroundChats, base.ui.backgroundChats, wanted.ui.backgroundChats),
      backgroundPlacement: pick(current.ui.backgroundPlacement, base.ui.backgroundPlacement, wanted.ui.backgroundPlacement),
      followUp: pick(current.ui.followUp, base.ui.followUp, wanted.ui.followUp),
      enterSends: pick(current.ui.enterSends, base.ui.enterSends, wanted.ui.enterSends),
      browserBridgePort: wanted.ui.browserBridgePort === undefined ? current.ui.browserBridgePort
        : pick(current.ui.browserBridgePort ?? 'auto', base.ui.browserBridgePort ?? 'auto', wanted.ui.browserBridgePort),
      browserOnly: pick(current.ui.browserOnly, base.ui.browserOnly, wanted.ui.browserOnly),
      autoRefreshPlugins: pick(current.ui.autoRefreshPlugins, base.ui.autoRefreshPlugins, wanted.ui.autoRefreshPlugins),
      // Only the offer's own call answers it; a settings save never takes it back.
      autoRefreshPluginsAsked: current.ui.autoRefreshPluginsAsked === true || wanted.ui.autoRefreshPluginsAsked === true,
      autoSelectSkills: pick(current.ui.autoSelectSkills, base.ui.autoSelectSkills, wanted.ui.autoSelectSkills),
      tabsToKeepOpen: pick(current.ui.tabsToKeepOpen, base.ui.tabsToKeepOpen, wanted.ui.tabsToKeepOpen),
      minimizeToTray: pick(current.ui.minimizeToTray, base.ui.minimizeToTray, wanted.ui.minimizeToTray),
      showTrayIcon: pick(current.ui.showTrayIcon !== false, (base.ui as { showTrayIcon?: boolean }).showTrayIcon !== false, wanted.ui.showTrayIcon ?? current.ui.showTrayIcon !== false),
      autoConnect: pick(current.ui.autoConnect, base.ui.autoConnect, wanted.ui.autoConnect),
      startAtLogin: pick(current.ui.startAtLogin, base.ui.startAtLogin, wanted.ui.startAtLogin),
      turnNotifications: pick(current.ui.turnNotifications, base.ui.turnNotifications, wanted.ui.turnNotifications),
      sounds: pick(current.ui.sounds === true, base.ui.sounds === true, wanted.ui.sounds ?? current.ui.sounds === true),
      rotateTurnMinutes: pick(current.ui.rotateTurnMinutes, base.ui.rotateTurnMinutes, wanted.ui.rotateTurnMinutes),
      idlePageCloseMinutes: pick(current.ui.idlePageCloseMinutes ?? 0, base.ui.idlePageCloseMinutes ?? 0, wanted.ui.idlePageCloseMinutes ?? 0),
      // On unless false (2.1.49): a missing value is the default, on.
      rotateStopFallback: pick(current.ui.rotateStopFallback !== false, base.ui.rotateStopFallback !== false, wanted.ui.rotateStopFallback ?? current.ui.rotateStopFallback !== false),
      localAppUsage: pick(current.ui.localAppUsage, base.ui.localAppUsage, wanted.ui.localAppUsage),
      composerUsageChip: pick(current.ui.composerUsageChip === true, base.ui.composerUsageChip === true, wanted.ui.composerUsageChip ?? current.ui.composerUsageChip === true),
      keepAwake: pick(current.ui.keepAwake, base.ui.keepAwake, wanted.ui.keepAwake),
      keepScreenAwake: pick(current.ui.keepScreenAwake, base.ui.keepScreenAwake, wanted.ui.keepScreenAwake),
      privacyScreenshots: pick(
        current.ui.privacyScreenshots,
        base.ui.privacyScreenshots,
        wanted.ui.privacyScreenshots
      ),
      phonePush: mergePhonePush(current.ui.phonePush, base.ui.phonePush as PhonePushSettings | undefined, wanted.ui.phonePush as PhonePushSettings | undefined),
      // Missing means on, here as in the saved settings.
      secretsShield: pick(current.ui.secretsShield !== false, base.ui.secretsShield !== false, wanted.ui.secretsShield ?? current.ui.secretsShield !== false),
      theme: pick(current.ui.theme, base.ui.theme, wanted.ui.theme)
    },
    sessions: {
      record: pick(current.sessions.record, base.sessions.record, wanted.sessions.record),
      retainDays: pick(current.sessions.retainDays, base.sessions.retainDays, wanted.sessions.retainDays),
      advisoryTokens: pick(
        current.sessions.advisoryTokens,
        base.sessions.advisoryTokens,
        wanted.sessions.advisoryTokens
      ),
      limitTokens: pick(current.sessions.limitTokens, base.sessions.limitTokens, wanted.sessions.limitTokens),
      checkWebChatTitles: pick(
        current.sessions.checkWebChatTitles ?? false,
        base.sessions.checkWebChatTitles ?? false,
        wanted.sessions.checkWebChatTitles ?? base.sessions.checkWebChatTitles ?? false
      ),
      renameWebChatTitles: pick(
        current.sessions.renameWebChatTitles ?? false,
        base.sessions.renameWebChatTitles ?? false,
        wanted.sessions.renameWebChatTitles ?? base.sessions.renameWebChatTitles ?? false
      ),
      storageLimitGiB: pick(current.sessions.storageLimitGiB, base.sessions.storageLimitGiB, wanted.sessions.storageLimitGiB)
    },
    compaction: {
      auto: pick(current.compaction.auto, base.compaction.auto, wanted.compaction.auto),
      autoTokens: pick(current.compaction.autoTokens, base.compaction.autoTokens, wanted.compaction.autoTokens),
      handoffPrompt: pick(
        current.compaction.handoffPrompt,
        base.compaction.handoffPrompt,
        wanted.compaction.handoffPrompt
      ),
      handoffLength: pick(
        current.compaction.handoffLength ?? DEFAULT_HANDOFF_LENGTH,
        base.compaction.handoffLength ?? DEFAULT_HANDOFF_LENGTH,
        wanted.compaction.handoffLength ?? DEFAULT_HANDOFF_LENGTH
      )
    },
    multiAgent: {
      defaultModel: pick(current.multiAgent.defaultModel, base.multiAgent.defaultModel, wanted.multiAgent.defaultModel),
      defaultReasoning: pick(current.multiAgent.defaultReasoning, base.multiAgent.defaultReasoning, wanted.multiAgent.defaultReasoning),
      enabled: pick(current.multiAgent.enabled, base.multiAgent.enabled, wanted.multiAgent.enabled),
      maxWorkers: pick(current.multiAgent.maxWorkers, base.multiAgent.maxWorkers, wanted.multiAgent.maxWorkers),
      globalMaxWorkers: pick(
        current.multiAgent.globalMaxWorkers ?? 0,
        base.multiAgent.globalMaxWorkers ?? 0,
        wanted.multiAgent.globalMaxWorkers ?? 0
      ),
      chatsAtOnce: pick(current.multiAgent.chatsAtOnce ?? 0, base.multiAgent.chatsAtOnce ?? 0, wanted.multiAgent.chatsAtOnce ?? 0),
      allowUnattributedCalls: pick(
        current.multiAgent.allowUnattributedCalls,
        base.multiAgent.allowUnattributedCalls,
        wanted.multiAgent.allowUnattributedCalls
      ),
      strictChatAllowlist: pick(
        current.multiAgent.strictChatAllowlist ?? false,
        base.multiAgent.strictChatAllowlist ?? false,
        wanted.multiAgent.strictChatAllowlist ?? false
      ),
      recoverAgentTabs: pick(
        current.multiAgent.recoverAgentTabs,
        base.multiAgent.recoverAgentTabs,
        wanted.multiAgent.recoverAgentTabs
      ),
      waitForSubAgents: pick(
        current.multiAgent.waitForSubAgents,
        base.multiAgent.waitForSubAgents,
        wanted.multiAgent.waitForSubAgents
      ),
      autoWorktrees: pick(
        current.multiAgent.autoWorktrees ?? false,
        base.multiAgent.autoWorktrees ?? false,
        wanted.multiAgent.autoWorktrees ?? false
      ),
      endSleepingWorkerProcesses: pick(
        current.multiAgent.endSleepingWorkerProcesses ?? false,
        base.multiAgent.endSleepingWorkerProcesses ?? false,
        wanted.multiAgent.endSleepingWorkerProcesses ?? false
      ),
      archiveWorkerChats: pick(
        current.multiAgent.archiveWorkerChats ?? false,
        base.multiAgent.archiveWorkerChats ?? false,
        wanted.multiAgent.archiveWorkerChats ?? false
      )
    },
    goal: {
      impulseMinutes: pick(current.goal.impulseMinutes, base.goal.impulseMinutes, wanted.goal.impulseMinutes),
      includeToolCalls: pick(current.goal.includeToolCalls, base.goal.includeToolCalls, wanted.goal.includeToolCalls),
      backend: pick(current.goal.backend, base.goal.backend, wanted.goal.backend),
      loopBackend: pick(current.goal.loopBackend, base.goal.loopBackend, wanted.goal.loopBackend),
      helperModel: pick(current.goal.helperModel, base.goal.helperModel, wanted.goal.helperModel),
      helperReasoning: pick(current.goal.helperReasoning, base.goal.helperReasoning, wanted.goal.helperReasoning),
      reviewerModel: pick(current.goal.reviewerModel, base.goal.reviewerModel, wanted.goal.reviewerModel),
      enabled: pick(current.goal.enabled, base.goal.enabled, wanted.goal.enabled),
      mode: pick(current.goal.mode, base.goal.mode, wanted.goal.mode),
      provider: {
        kind: pick(current.goal.provider.kind, base.goal.provider.kind, wanted.goal.provider.kind),
        baseUrl: pick(current.goal.provider.baseUrl, base.goal.provider.baseUrl, wanted.goal.provider.baseUrl)
      },
      model: pick(current.goal.model, base.goal.model, wanted.goal.model),
      reasoning: pick(current.goal.reasoning, base.goal.reasoning, wanted.goal.reasoning),
      prompt: pick(current.goal.prompt, base.goal.prompt, wanted.goal.prompt),
      objectivePrompt: pick(
        current.goal.objectivePrompt,
        base.goal.objectivePrompt,
        wanted.goal.objectivePrompt
      ),
      loopPrompt: pick(current.goal.loopPrompt, base.goal.loopPrompt, wanted.goal.loopPrompt)
    }
  };
}

const sessionIdArg = z.object({ id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i) });
/** A chat's own name in the app (#1107): one line, no control characters; null or blank clears it. */
const webRenameEditArg = sessionIdArg.extend({ editId: z.string().uuid() });
const sessionNameArg = sessionIdArg.extend({ title: z.string().max(2000).nullable(), editId: z.string().uuid().optional() });
type WebRenameEdit = {
  id: string;
  editId: string;
  expiresAt: number;
  baseline: { conversationId: string; title: string; accountKey: string; browser: Config['ui']['chatBrowser'] } | null;
};
let webRenameEdit: WebRenameEdit | null = null;
let webRenameSettingsRevision = 0;
export function cleanSessionName(title: string | null): string | null {
  const clean = (title ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120).trim();
  return clean || null;
}
const agentIdArg = z.string().min(1).max(64).regex(/^[0-9a-z-]+$/i);

const renameRoot = z.object({
  name: z.string().min(1).max(32),
  newName: z
    .string()
    .min(1)
    .max(32)
    .regex(/^[a-z0-9][a-z0-9._-]*$/, 'Lowercase letters, digits, dot, dash and underscore only')
});

function resolvedBinary(config: Config): string | null {
  if (config.tunnel.kind === 'cloudflared') return locateBinary('cloudflared', config.tunnel.binaryPath);
  if (config.tunnel.kind === 'openai') return locateBinary('tunnel-client', config.tunnel.binaryPath);
  return null;
}

async function buildState(): Promise<AppState> {
  const config = getConfig();
  return {
    displayName: appBrand.displayName,
    config,
    status: getStatus(),
    connectorSchemas: Object.fromEntries(
      pluginRefreshPublications().map(({ surface, schemaId }) => [surface, schemaId])
    ),
    connectorRefresh: await pluginRefreshStatuses(),
    confirmedConnectorSchemas: confirmedPluginSchemas(),
    pluginRefreshUnreadable: await pluginRefreshUnreadable(),
    recordingStorageFull: recordingStorageFull(),
    platform: hostPlatformInfo(),
    loginStartupAvailable: supportsLoginStartup(process.platform, app.isPackaged),
    secureStorage: await secureStorageStatus(),
    hasApiKey: await hasSecret(setupApiKeySlot(config.tunnel.profileId)),
    hasGoalKey: await hasSecret('openRouterApiKey'),
    hasCustomProviderKey: await hasSecret('customProviderApiKey'),
    hasPhonePushToken: await hasSecret('ntfyToken'),
    telegram: telegramView(),
    // After the reads above: only a read can find the file unreadable.
    credentialsUnreadable: storedSecretsUnreadable(),
    resolvedBinary: resolvedBinary(config),
    bundledTunnelVersion: bundledVersion(),
    bridge: await bridgeStatus(),
    cosBrowserSignedIn: cosBrowserSignedIn(),
    update: updateStatus(),
    desktopAccess: getMacOSDesktopAccess(),
    settingsRecovered: settingsRecovered()
  };
}

const SCHEDULE_SAFE_ERRORS = new Set([
  'The session exists but its metadata could not be read.',
  'Could not read scheduled-runs state',
  'The saved manual run id belongs to a different scheduled message.',
  'These schedules were saved by a newer version of Chat On Steroids. Update the app to change them.',
  'This chat is not connected to a ChatGPT conversation yet.',
  'Write the message to send.',
  'Choose a schedule that runs at least once an hour apart.',
  'Choose an end date in the future.',
  'There are too many scheduled chats. Remove one first.',
  'This chat is not connected to a ChatGPT conversation yet.',
  'This chat no longer exists.'
]);

/** Listed texts that report a damaged or unreadable store, not a mistake the person can fix: the log must carry them too. */
const SCHEDULE_STORAGE_ERRORS = new Set([
  'The session exists but its metadata could not be read.',
  'Could not read scheduled-runs state'
]);

/** Schedule IPC must not expose native filesystem errors or user-data paths to the renderer. */
function scheduleIpcError(err: unknown): string {
  if (err instanceof z.ZodError) return err.issues[0]?.message ?? 'Invalid input';
  return err instanceof Error && SCHEDULE_SAFE_ERRORS.has(err.message)
    ? err.message
    : 'The schedule operation failed. Check the local app logs for details.';
}

/** Wraps a handler so a thrown error becomes a message the UI can show. */
function handle<T>(channel: string, fn: (payload: unknown, event: IpcMainInvokeEvent) => Promise<T>): void {
  ipcMain.handle(channel, async (event, payload: unknown) => {
    try {
      return { ok: true as const, data: await fn(payload, event) };
    } catch (err) {
      // The renderer gets a generic text for schedule failures, so the log says which one failed and a safe code, never
      // the message or a path (CodeRabbit on #2063). Refusals the person can fix (listed messages, bad input) are not failures.
      if (channel.startsWith('schedules:') && !(err instanceof z.ZodError)) {
        if (err instanceof Error && SCHEDULE_STORAGE_ERRORS.has(err.message)) logWarn(`${channel} failed (${err.message})`);
        else if (!(err instanceof Error && SCHEDULE_SAFE_ERRORS.has(err.message))) logWarn(`${channel} failed (${safeFailureReason(err)})`);
      }
      const message = channel.startsWith('schedules:')
        ? scheduleIpcError(err)
        :
        err instanceof SandboxError || err instanceof z.ZodError
          ? err instanceof z.ZodError
            ? (err.issues[0]?.message ?? 'Invalid input')
            : err.message
          : err instanceof Error
            ? err.message
            : String(err);
      return { ok: false as const, error: message };
    }
  });
}

/** Shows a recorded chat's ChatGPT page: its open tab when there is one, else a new one. */
export async function openSessionChat(id: string): Promise<void> {
  const summary = await getSession(id);
  const conversationId = summary?.conversationId;
  if (!conversationId || !/^[0-9a-z-]{8,64}$/i.test(conversationId)) {
    throw new Error('This session has no valid ChatGPT conversation');
  }
  // The selected browser owns this explicit action. In particular, a connected companion in
  // Chrome/Edge must not override the user's choice to open the chat in the CoS browser.
  if (getConfig().ui.chatBrowser === 'cos') {
    await openInPreferredBrowser(chatUrl(conversationId), { reveal: true });
    return;
  }
  // For an explicitly selected external browser, reveal its existing chat first; otherwise open
  // the conversation in that same preferred browser (never the system default by accident).
  if (!(await revealChatInBrowser(conversationId))) await openInPreferredBrowser(chatUrl(conversationId), { reveal: true });
}

/** The Telegram bot's change listener of the current registration; a second registration replaces it. */
let dropTelegramListener: (() => void) | null = null;

/** A message the person wrote: not an automatic Continue, a Goal decision, a finish step or an opening. */
export function personsMessage(entry: InputEntry): boolean {
  // Who wrote it, not when it goes: a message the person queued for the finish is still theirs,
  // while the finish's generated checkpoints carry no authored text (CodeRabbit on #1981).
  return !entry.opening && !entry.recovery && !entry.continuedFrom && !entry.purpose && !entry.finishOwner &&
    (entry.authoredSource ?? 'text') !== 'none';
}

export function registerIpc(getWindow: () => BrowserWindow | null, quitToInstall: () => void, syncTrayVisibility?: () => void): void {
  registerWorkspaceTerminalIpc(getWindow);
  registerAgentOutputIpc(getWindow);
  registerDictationIpc(getWindow);
  // The renderer owns the live draft references; the outbox owns admitted input.
  // Look up the latest draft references at prune time, including after a native picker or SFTP wait.
  const draftAttachments = new WeakMap<IpcMainInvokeEvent['sender'], Set<string>>();
  handle('sessions:retainDraftAttachments', async (payload, event) => {
    const { ids } = z.object({ ids: z.array(z.string().uuid()).max(20_000) }).strict().parse(payload);
    draftAttachments.set(event.sender, new Set(ids));
  });
  const attachmentRetention = async (event: IpcMainInvokeEvent) => {
    await listInputs(); // Load durable input before entering the staging lock.
    return { has: (id: string) => outboxRetainsAttachment(id) || draftAttachments.get(event?.sender)?.has(id) === true };
  };
  const stageFiles = async (sources: AttachmentSource[], event: IpcMainInvokeEvent) =>
    stageInputAttachments(sources, await attachmentRetention(event));
  let watchedWindow: BrowserWindow | null = null;
  const projectFileWatches = new ProjectFileWatchSet(event => {
    const target = getWindow();
    if (!target || target !== watchedWindow || target.isDestroyed() || target.webContents.isDestroyed()) return;
    target.webContents.send('projectFiles:changed', event);
  });
  const projectGitWatches = new ProjectGitWatchSet(event => {
    const target = getWindow();
    if (!target || target !== watchedWindow || target.isDestroyed() || target.webContents.isDestroyed()) return;
    target.webContents.send('projectGit:changed', event);
  });
  let projectWatchRequest = 0;
  const closeProjectWatches = (): void => {
    projectWatchRequest++;
    projectFileWatches.close();
    projectGitWatches.close();
  };
  handle('setup:profile', async payload => {
    const request = z.discriminatedUnion('action', [
      z.object({ action: z.literal('add'), name: z.string().trim().min(1).max(80) }),
      z.object({ action: z.literal('select'), id: z.string().min(1).max(64) }),
      z.object({ action: z.literal('remove'), id: z.string().min(1).max(64) })
    ]).parse(payload);
    await updateConfig(config => request.action === 'add'
      ? addSetupProfile(config, request.name)
      : request.action === 'remove' ? removeSetupProfile(config, request.id) : switchSetupProfile(config, request.id),
    async () => {
      // The committed profile owns the connection even if credential cleanup fails.
      try { if (request.action === 'remove') await setSecret(setupApiKeySlot(request.id), ''); }
      finally { await applySettings(); }
    });
    return buildState();
  });
  handle('usage:get', () => usageOverview());
  // The composer chip's read: the rows already held, no request to ChatGPT. The decision of what
  // the chip may show is logged once per change, not once per poll.
  let chipLogged = '';
  handle('usage:limits', async () => {
    const rows = reportedUsageLimits();
    const state = usageChipState(rows, Date.now());
    const key = state.kind === 'fresh' ? `fresh:${state.windows.length}` : state.kind;
    if (key !== chipLogged) {
      chipLogged = key;
      logInfo(state.kind === 'fresh' ? `usage chip: showing ${state.windows.length} window(s) from ChatGPT's reading`
        : state.kind === 'stale' ? 'usage chip: showing only when it was last seen, no percentage, because the reading is older than 10 minutes or its window has reset'
          : "usage chip: hidden, ChatGPT's page has not reported a percentage window");
    }
    return rows;
  });
  handle('usage:providers', (payload) => readProviderUsage({ fresh: z.object({ fresh: z.boolean() }).parse(payload).fresh }));
  // The page sends only its divisor, so the file's tokens match the page; main reads the numbers.
  handle('usage:export', (payload) => {
    const request = z.object({ divisor: z.number().finite().positive() }).safeParse(payload);
    if (!request.success) {
      logWarn('usage export: refused, the page sent no positive, finite token divisor');
      throw request.error;
    }
    return exportUsageCsv(request.data.divisor, getWindow());
  });
  handle('plugin-refresh:reset', async () => {
    await resetPluginRefreshLedger();
    return buildState();
  });
  // The renderer asks the person first. Nothing is set aside when the file can be read after all.
  handle('credentials:start-fresh', async () => {
    const setAside = (await setAsideUnreadableSecrets()) !== null;
    return { state: await buildState(), setAside };
  });
  handle('state:get', async () => {
    const state = await buildState();
    // Native package smoke uses this as the end-to-end renderer readiness barrier. Unlike
    // `did-finish-load`, it can only happen after the renderer's first IPC request has completed
    // secure-storage availability/decryption probes and the rest of the initial state snapshot.
    logInfo('renderer state ready');
    markStartup('renderer');
    return state;
  });

  // Phone notifications: a test message now, and the optional access token (kept in secure storage).
  handle('phonePush:test', async () => { await testPhonePush(); });
  // Telegram (#1934): the token goes to secure storage and never comes back to the window.
  handle('telegram:connect', async payload => {
    const { token } = z.object({ token: z.string().max(256) }).strict().parse(payload);
    await connectTelegram(token);
    return buildState();
  });
  handle('telegram:disconnect', async () => { await disconnectTelegram(); return buildState(); });
  handle('telegram:test', async () => { await testTelegram(); });
  dropTelegramListener?.();
  dropTelegramListener = onTelegramChange(() => { void buildState().then(state => push('state:changed', state)).catch(() => undefined); });
  handle('phonePush:token', async payload => {
    const { token } = z.object({ token: z.string().max(512) }).strict().parse(payload);
    const trimmed = token.trim();
    if (trimmed && !/^[\x21-\x7e]+$/.test(trimmed)) {
      // Never the token itself.
      logWarn('phone push: access token not saved: it has spaces or other characters a token cannot have');
      throw new Error('An access token is letters, digits and symbols, without spaces.');
    }
    await setSecret('ntfyToken', trimmed);
    logInfo(`phone push: access token ${trimmed ? 'saved' : 'removed'}`);
    return buildState();
  });
  /** One settings save: the Settings form's, and a settings backup's import. */
  /**
   * Saves the settings and reports, apart from the state, an error that came after they were
   * written (worker history, login item, control API). An error before the write is thrown.
   */
  const saveSettingsReport = async (request: z.infer<typeof settingsSave>, importing?: {
    validate: (config: Config) => void; language: Config['ui']['language'];
  }): Promise<{ state: AppState; lateError: unknown }> => {
    // The phone settings are checked only when this save changes them, and only while on: a damaged
    // stored value (hand-edited, or from an older version) must not block every other save, nor the
    // save that repairs it or switches it off.
    const push = request.patch.ui.phonePush;
    const phoneChanged = !!push && JSON.stringify(push) !== JSON.stringify(request.base.ui.phonePush);
    const before = getConfig();
    const next = await updateConfig(async config => {
      // An import's confirmation is tied to values, checked after earlier settings saves commit.
      importing?.validate(config);
      if (request.patch.ui.browserBridgePort !== undefined &&
          request.patch.ui.browserBridgePort !== (request.base.ui.browserBridgePort ?? 'auto') &&
          bridgePortSelection().overridden) {
        throw new Error('Browser bridge port is controlled by CLF_BRIDGE_PORTS.');
      }
      const proposed = { ...config, ...mergeSettings(config, request.base, request.patch) };
      // The normal form keeps language; only an import owns it, in this same guarded commit.
      if (importing) proposed.ui = { ...proposed.ui, language: importing.language };
      // Checked as it will be saved: the form may be stale, and the merge keeps fields another
      // window changed meanwhile (a cleared topic stays cleared while this save turns it on).
      if (phoneChanged && proposed.ui.phonePush) {
        const problem = phonePushProblem(proposed.ui.phonePush);
        if (problem) {
          logWarn(`settings save refused: ${problem}`);
          throw new Error(problem);
        }
      }
      // If an earlier Off retirement failed, On must retry it before admission.
      if (!config.ui.finishTool && proposed.ui.finishTool) await cancelFinishInputs(false);
      else if (!config.goal.impulseMinutes && (proposed.goal.impulseMinutes ?? 0) > 0) await cancelFinishInputs(true);
      return proposed;
    }, async (published, previous) => {
      try {
        if (published.sessions.checkWebChatTitles !== previous.sessions.checkWebChatTitles ||
            published.sessions.renameWebChatTitles !== previous.sessions.renameWebChatTitles ||
            published.ui.chatBrowser !== previous.ui.chatBrowser) cancelWebChatTitleCheck();
        if (published.sessions.renameWebChatTitles !== previous.sessions.renameWebChatTitles ||
            published.ui.chatBrowser !== previous.ui.chatBrowser) {
          webRenameEdit = null;
          webRenameSettingsRevision++;
        }
        if (previous.ui.finishTool && !published.ui.finishTool) await cancelFinishInputs(false);
        else if ((previous.goal.impulseMinutes ?? 0) > 0 && !published.goal.impulseMinutes) await cancelFinishInputs(true);
      } finally {
        if ((previous.ui.showTrayIcon !== false) !== (published.ui.showTrayIcon !== false)) syncTrayVisibility?.();
      }
    }, publishBridgePortChange);
    // Renderer palette changes are immediate, so keep OS/Electron-owned chrome in lock-step too.
    // Without this, selecting Dark on macOS left the title bar, menus and file picker in the
    // system theme until restart (and startup still defaulted to system before index.ts applies it).
    // A changed Goal provider address may be one the system reaches directly.
    void refreshAppProxy();
    setRecordingStorageLimit(next.sessions.storageLimitGiB ?? DEFAULT_RECORDING_STORAGE_GIB);
    if ((before.ui.keepAwake !== false) !== (next.ui.keepAwake !== false) || (before.ui.keepScreenAwake === true) !== (next.ui.keepScreenAwake === true)) refreshKeepAwake();
    // Electron's own `system` source is what System (#1914) means; set first, so the shown theme is current.
    nativeTheme.themeSource = next.ui.theme;
    // The default macOS application menu exposes Reload, and after a live theme switch an old
    // opposite background otherwise flashes behind the renderer while it paints again. This is
    // also the color Electron shows during any later renderer reload/failure.
    paintWindowTheme(next.ui, getWindow());
    refreshPetOverlayAppearance();
    if (
      before.goal.enabled !== next.goal.enabled ||
      // The mode is authority too: a draft started as a gate must not be typed after the user
      // asked for a loop, and a loop draft must not be typed after they asked for a gate.
      before.goal.mode !== next.goal.mode ||
      before.goal.model !== next.goal.model ||
      before.goal.backend !== next.goal.backend ||
      before.goal.loopBackend !== next.goal.loopBackend ||
      before.goal.helperModel !== next.goal.helperModel || before.goal.helperReasoning !== next.goal.helperReasoning ||
      before.goal.provider.kind !== next.goal.provider.kind ||
      before.goal.provider.baseUrl !== next.goal.provider.baseUrl ||
      before.goal.reasoning !== next.goal.reasoning ||
      before.goal.prompt !== next.goal.prompt ||
      before.goal.objectivePrompt !== next.goal.objectivePrompt ||
      before.goal.loopPrompt !== next.goal.loopPrompt
    ) {
      retireGoalDrafts(before.goal.enabled && !next.goal.enabled);
    }
    // The app-wide switch going off is the master stop, and has to actually stop things. Chats
    // carry their own Goal/Loop answer now, so without this the one control that looks like it
    // governs everything would govern only the chats that never disagreed with it — and a loop
    // somebody wanted stopped would go on running with nowhere obvious to switch it off.
    // Turning it *on* deliberately does not reach into a chat that has said no.
    let goalStopError: unknown;
    if (before.goal.enabled && !next.goal.enabled) clearAllGoalSwitches();
    if (!next.goal.enabled) {
      try { await persistMasterGoalStopNow(); } catch (error) { goalStopError = error instanceof Error ? error : new Error(String(error)); }
    }
    // Explicit settings changes replace discovery's monotonic snapshot. Otherwise
    // disabled permissions/finish/session tools remain published and no schema change
    // reaches automatic plugin refresh. Cosmetic saves must not invalidate discovery.
    if (before.multiAgent.enabled !== next.multiAgent.enabled || before.sessions.record !== next.sessions.record ||
        before.ui.finishTool !== next.ui.finishTool ||
        (before.mcp.browserToolsEnabled !== false) !== (next.mcp.browserToolsEnabled !== false) ||
        (before.ui.linuxDesktopEnabled === true) !== (next.ui.linuxDesktopEnabled === true) ||
        JSON.stringify(effectiveCapabilities(before)) !== JSON.stringify(effectiveCapabilities(next))) forgetExposedSurface();
    // Order matters, and it used to be wrong. Pausing the run and withdrawing worker browser
    // commands has to happen while the bridge can still cancel those transports; stopping the
    // bridge first left queued worker/revival commands behind for a later restart to deliver.
    let authorityPersistError: Error | null = null;
    if (!next.multiAgent.enabled) {
      // Off pauses execution; it is not the destructive Clear swarm action. Preserve every
      // prime-owned worker history so re-enable/restart can still show and revive exact chats.
      pauseSwarmForDisable();
      cancelWorkerCommands('multi-agent mode was turned off');
      try {
        if (!(await persistAgentAuthorityNow())) {
          throw new Error('Multi-agent teardown has no immediate durable persistence sink.');
        }
      } catch (error) {
        authorityPersistError = error instanceof Error ? error : new Error(String(error));
      }
    }
    // The settings are written. A step after this that fails is reported, but never stops the
    // steps after it: the app does not stay half-on, and an import is not left half done.
    let runtimeError: unknown;
    const step = async (run: () => unknown): Promise<void> => {
      try { await run(); } catch (error) { runtimeError ??= error; }
    };
    // Recording, workers and direct browser tools share the same extension transport.
    // Startup and settings saves use one eligibility rule.
    await step(() => browserExtensionRequired(next) ? startBridge() : stopBridge());
    if (before.ui.chatBrowser !== next.ui.chatBrowser) await step(syncCosBrowser);
    if (before.capabilities.screen !== next.capabilities.screen || before.capabilities.control !== next.capabilities.control || before.readOnly !== next.readOnly ||
        (before.mcp.browserToolsEnabled !== false) !== (next.mcp.browserToolsEnabled !== false)) wakeBrowserWork('browser-control');
    // Permissions and the second tunnel id both decide whether the optional Desktop
    // connector should be published. Without this, enabling desktop access or pasting its
    // tunnel id left the connector unpublished until the user happened to reconnect, with
    // the card still saying "not published" and nothing explaining why.
    await step(applySettings);
    if (before.ui.autoRefreshPlugins !== next.ui.autoRefreshPlugins) wakeBrowserWork();
    logInfo('settings updated');
    // The config and runtime side effects above still complete so the app does not stay half-on,
    // but the UI must not be told the pause was safely accepted when its retained authority
    // snapshot failed to cross disk. Startup with the feature off restores and canonicalizes
    // that same history instead of deleting it.
    // Login registration is an independent OS preference. Cosmetic saves do not rewrite
    // it, and its failure cannot interrupt permission publication or Goal/worker teardown.
    let loginStartupError: unknown;
    if ((before.ui.startAtLogin === true) !== (next.ui.startAtLogin === true)) {
      try { applyLoginStartup(app, next.ui.startAtLogin === true); }
      catch (error) { loginStartupError = error; }
    }
    // The local control API is independent in the same way: only an actual change starts or
    // stops it, and a listener that cannot bind never undoes the rest of the save.
    let controlApiError: unknown;
    if (before.controlApi.enabled !== next.controlApi.enabled) {
      try { await (next.controlApi.enabled ? startControlApi() : stopControlApi()); }
      catch (error) { controlApiError = error; }
    }
    // Stable connector URLs (#924): turning it on keeps the URLs running now, so nothing has to be
    // re-entered in ChatGPT; turning it off forgets them, and the next start rotates again.
    if ((before.mcp.persistentUrls === true) !== (next.mcp.persistentUrls === true)) {
      await step(async () => {
        if (next.mcp.persistentUrls === true) {
          if (!(await rememberRunningSurfaceTokens())) logWarn('connector URLs: secure storage is unavailable, so they still change at the next start');
          else logInfo('connector URLs: kept across restarts from now on');
        } else {
          await forgetSurfaceTokens();
          logInfo('connector URLs: forgotten; the next start gives each connector a new one');
        }
      });
    }
    // The listener reads this switch on every request, so a flip needs no restart; it is logged.
    if (before.controlApi.allowActions !== next.controlApi.allowActions) {
      logInfo('control API: actions ' + (next.controlApi.allowActions ? 'allowed' : 'refused'));
    }
    if (before.projects.codeCheckpoints !== next.projects.codeCheckpoints) {
      logInfo('code checkpoints: ' + (next.projects.codeCheckpoints ? 'on' : 'off'));
    }
    // Each of these came after the settings were written; the caller decides how to report it.
    const lateError = goalStopError ?? authorityPersistError ?? runtimeError ?? loginStartupError ?? controlApiError ?? null;
    if (runtimeError) logWarn(`settings saved, but a later step failed: ${runtimeError instanceof Error ? runtimeError.message : String(runtimeError)}`);
    return { state: await buildState(), lateError };
  };
  const saveSettings = async (request: z.infer<typeof settingsSave>): Promise<AppState> => {
    const { state, lateError } = await saveSettingsReport(request);
    if (lateError) throw lateError;
    return state;
  };
  handle('settings:save', async payload => {
    const parsed = settingsSave.safeParse(payload);
    if (!parsed.success) {
      // A refusal the person caused by an out-of-range time is the app's decision; say which field and that the saved value stays.
      if (parsed.error.issues.some(issue => issue.path.includes('idlePageCloseMinutes'))) {
        logWarn('settings: refused the idle page closer time because it is not a whole number from 0 to 1440; the saved time is unchanged');
      }
      throw parsed.error;
    }
    return saveSettings(parsed.data);
  });

  // Settings backup. The file is read and checked in the main process; the renderer sees only a
  // summary and a token, and saved keys never cross to it. Errors are sentences it translates.
  let pendingImport: { token: string; backup: ParsedBackup; baseline: ReturnType<typeof settingsForBackup> } | null = null;
  // What importing would change, as a save really applies it: mergeSettings keeps the fields the
  // settings form does not own, so only changes that happen are counted. An import also applies
  // the interface language in its guarded save, while ordinary form saves preserve it.
  const importPlan = (backup: ParsedBackup) => {
    const config = getConfig();
    const base = pickByShape(settingsPatch, config);
    const merged = overlaySettings(settingsPatch, base, backup.settings);
    const typed = settingsSave.parse({ base, patch: merged });
    const saved = pickByShape(settingsPatch, mergeSettings(config, typed.base, typed.patch));
    const asked = z.enum(UI_LANGUAGES).safeParse((merged.ui as { language?: unknown } | undefined)?.language);
    const language = asked.success ? asked.data : config.ui.language;
    const result = { ...saved, ui: { ...(saved.ui as object), language } };
    return { base, merged, language, changed: changedSettings(base, result), wider: widerAccess(base, result) };
  };
  handle('settings:export', async payload => {
    const { includeKeys, passphrase } = z.object({ includeKeys: z.boolean(), passphrase: z.string().max(1024).optional() }).strict().parse(payload);
    // Checked before the keys are read, so a short passphrase never touches secure storage.
    if (includeKeys && !passphraseLongEnough(passphrase ?? '')) {
      logInfo('settings backup: export refused, the passphrase is too short; nothing was read or written');
      throw new Error('Use a passphrase of at least 8 characters.');
    }
    const keys = includeKeys ? await readSecretsFor(exportableSecret).catch(error => {
      logWarn(`settings backup: saved keys could not be read: ${error instanceof Error ? error.message : String(error)}`);
      throw new Error('The saved keys could not be read, so no backup was made. Try again, or export without them.');
    }) : null;
    // Its errors are sentences the renderer translates (a short passphrase).
    const text = await buildBackup({ settings: settingsForBackup(settingsPatch, getConfig()), appVersion: app.getVersion(), now: new Date(),
      ...(keys ? { secrets: { values: keys, passphrase: passphrase! } } : {}) });
    const options: Electron.SaveDialogOptions = { ...dialogLabel('Export settings'),
      defaultPath: path.join(app.getPath('documents'), `chat-on-steroids-settings-${new Date().toISOString().slice(0, 10)}.json`),
      filters: [{ name: mainText('Settings backups'), extensions: ['json'] }] };
    const owner = getWindow();
    const chosen = owner && !owner.isDestroyed() ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
    if (chosen.canceled || !chosen.filePath) return null;
    // Written beside the target and renamed, so a failed write never leaves half a backup; readable
    // by this user only, since it may hold keys.
    const temporary = `${chosen.filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temporary, chosen.filePath);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    const keyCount = keys ? Object.keys(keys).length : 0;
    logInfo(`settings backup: exported ${keyCount ? `with ${keyCount} saved key${keyCount === 1 ? '' : 's'}` : 'without saved keys'}`);
    return { file: path.basename(chosen.filePath), keyCount };
  });
  handle('settings:importPick', async (): Promise<SettingsBackupChoice | null> => {
    const options: Electron.OpenDialogOptions = { ...dialogLabel('Import settings'), properties: ['openFile'],
      filters: [{ name: mainText('Settings backups'), extensions: ['json'] }] };
    const owner = getWindow();
    const selected = owner && !owner.isDestroyed() ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    if (selected.canceled || !selected.filePaths[0]) return null;
    const file = selected.filePaths[0];
    // Size first: a large file is refused without reading it.
    if ((await fs.stat(file)).size > 4_000_000) {
      logInfo('settings backup: refused the chosen file (too-large), it was not read');
      throw new BackupError('too-large', 'This file is too large to be a settings backup.');
    }
    let backup: ParsedBackup;
    try { backup = readBackup(await fs.readFile(file, 'utf8')); } catch (error) {
      if (error instanceof BackupError) logInfo(`settings backup: refused the chosen file (${error.code})`);
      throw error;
    }
    // A value this version's settings do not accept (an edited file, or a value a later version
    // dropped) refuses the whole file: importing the rest would leave a half-applied backup.
    let plan: ReturnType<typeof importPlan>;
    try { plan = importPlan(backup); } catch (error) {
      if (!(error instanceof z.ZodError)) throw error;
      logInfo(`settings backup: refused the chosen file (invalid-settings at ${error.issues[0]?.path.join('.') || 'settings'}); nothing changed`);
      throw new BackupError('invalid-settings', 'This backup has a setting this version does not accept, so nothing was imported.');
    }
    const { changed, wider } = plan;
    pendingImport = { token: randomUUID(), backup, baseline: withoutPerComputer(settingsForBackup(settingsPatch, plan.base)) };
    return {
      token: pendingImport.token, file: path.basename(file), appVersion: backup.appVersion, exportedAt: backup.exportedAt,
      changed, wider, keyCount: backup.secretCount
    };
  });
  handle('settings:importApply', async payload => {
    const { token, includeKeys, passphrase } = z.object({ token: z.string().uuid(), includeKeys: z.boolean(), passphrase: z.string().max(1024).optional() }).strict().parse(payload);
    if (!pendingImport || pendingImport.token !== token) {
      logInfo('settings backup: import refused, its choice is gone or was already used; nothing changed');
      throw new Error('Choose the backup file again.');
    }
    const choice = pendingImport;
    const { backup } = choice;
    const validateImport = (config: Config): void => {
      // Decryption/preflight can yield while another file is picked or an earlier import ends.
      if (pendingImport !== choice) {
        logInfo('settings backup: import refused, its choice is gone or was already used; nothing changed');
        throw new Error('Choose the backup file again.');
      }
      if (changedSettings(choice.baseline, withoutPerComputer(settingsForBackup(settingsPatch, config))).length) {
        pendingImport = null;
        logInfo('settings backup: import refused, the settings changed after the file was chosen; nothing changed');
        throw new Error('Your settings changed after the file was chosen. Choose it again.');
      }
    };
    // Keys open first: a wrong passphrase changes nothing, and the dialog can ask again.
    let keys: Record<string, string> = {};
    if (includeKeys && backup.secrets) {
      try { keys = await openSecrets(backup.secrets, passphrase ?? ''); } catch (error) {
        logInfo('settings backup: import refused, the passphrase did not open the saved keys; nothing changed');
        throw error;
      }
    }
    validateImport(getConfig());
    const { base, merged, language, changed } = importPlan(backup);
    // Checked before anything changes, so a computer without secure storage gets a clear refusal
    // rather than its settings changed and its keys missing.
    if (Object.keys(keys).length && !(await isEncryptionAvailable())) {
      logInfo('settings backup: import refused, secure storage is not available for the saved keys; nothing changed');
      throw new Error('Secure storage is not available on this computer, so the saved keys cannot be imported. Import without them.');
    }
    // An unreadable key store would refuse the key write after the settings changed: refused first.
    if (Object.keys(keys).length && storedSecretsUnreadable()) {
      logInfo('settings backup: import refused, the saved keys on this computer cannot be read; nothing changed');
      throw new Error('The saved keys on this computer cannot be read, so the backup\'s keys cannot be added. Import without them.');
    }
    // A save can fail after it wrote the settings (login registration, the control API, worker
    // history): it finishes its own work and then reports. The import does the same, so the
    // language and keys are not left out of a backup whose settings already changed.
    // Said after "Imported", each a sentence the renderer translates on its own.
    const warnings: string[] = [];
    // Also covers a key-only import after asynchronous secure-storage preflight.
    validateImport(getConfig());
    if (changed.length) {
      // This save's own report, never an inference from the config: another window's save may land meanwhile.
      const { lateError } = await saveSettingsReport(settingsSave.parse({ base, patch: merged }), { validate: validateImport, language });
      if (lateError) {
        const message = lateError instanceof Error ? lateError.message : String(lateError);
        warnings.push(message);
        logWarn(`settings backup: the settings were saved, but a later step of the save failed (${message}); the import goes on`);
      }
    }
    // The settings are written by now: a key write that still fails is reported, never as a failed
    // import, and never by undoing settings (an undo that fails halfway would be worse).
    let keysFailed = false;
    if (Object.keys(keys).length) {
      try { await setSecrets(keys as Partial<Record<SecretKey, string>>); } catch (error) {
        keysFailed = true;
        logWarn(`settings backup: the settings were imported, but the saved keys could not be stored (${error instanceof Error ? error.message : String(error)})`);
        warnings.push('The settings were imported, but the saved keys could not be stored. Add them again in Settings.');
      }
    }
    if (pendingImport === choice) pendingImport = null;
    const keyCount = keysFailed ? 0 : Object.keys(keys).length;
    logInfo(`settings backup: imported ${changed.length} changed setting${changed.length === 1 ? '' : 's'}` +
      `${keyCount ? ` and ${keyCount} saved key${keyCount === 1 ? '' : 's'}` : ''}${backup.appVersion ? ` from a ${backup.appVersion} backup` : ''}`);
    return { state: await buildState(), changedCount: changed.length, keyCount, ...(warnings.length ? { warnings } : {}) };
  });

  /** Approves one folder by path. The picker dialog and the drop zone both end here. */
  const approveRoot = async (folderPath: string): Promise<AppState> => {
    let addedName = '';
    await updateConfig(async (config) => {
      const real = await validateNewRoot(folderPath, config.roots);
      const name = uniqueRootName(real, config.roots);
      addedName = name;
      return { ...config, roots: [...config.roots, { name, path: real }] };
    });
    logInfo(`approved folder /${addedName}`);
    return buildState();
  };

  handle('roots:add', async () => {
    const window = getWindow();
    if (!window) throw new Error('No window');
    const result = await dialog.showOpenDialog(window, {
      ...dialogLabel('Approve a folder for ChatGPT'),
      properties: ['openDirectory']
    });
    if (result.canceled || !result.filePaths[0]) return buildState();
    return approveRoot(result.filePaths[0]);
  });

  handle('projects:list', () => listProjects());
  handle('ui:language', async payload => {
    // The renderer owns the choice; the main process keeps it for the browser extension.
    const language = z.enum(UI_LANGUAGES).parse(payload);
    if (getConfig().ui.language !== language) await updateConfig(config => ({ ...config, ui: { ...config.ui, language } }));
  });
  // The one-time offer to turn automatic plugin refresh on (installs from before it existed have
  // it saved as off). Either answer is kept, so the offer never comes back.
  handle('pluginRefresh:offer', async (payload) => {
    const { turnOn } = z.object({ turnOn: z.boolean() }).strict().parse(payload);
    await updateConfig(config => ({ ...config, ui: { ...config.ui, autoRefreshPluginsAsked: true, ...(turnOn ? { autoRefreshPlugins: true } : {}) } }));
    if (turnOn) wakeBrowserWork();
    return buildState();
  });
  // #1864 (Haz's keyboard condition): the desktop question also waits in the app's window, answered there.
  handle('desktopAsk:pending', async () => currentDesktopAsk());
  handle('desktopAsk:answer', async (payload) => {
    const { id, choice } = z.object({ id: z.string().min(1).max(64), choice: z.enum(['go', 'not-now']) }).parse(payload);
    return answerDesktopAsk(id, choice);
  });
  handle('ui:tourDone', async () => {
    // #1833: only ever set; Settings replays the tour without asking main to offer it again.
    if (getConfig().ui.tourDone !== true) await updateConfig(config => ({ ...config, ui: { ...config.ui, tourDone: true } }));
  });
  handle('ui:whatsNewSeen', async () => {
    // Only this version can be recorded; the renderer cannot write another one (#1172).
    if (getConfig().ui.lastSeenVersion !== APP_VERSION) await updateConfig(config => ({ ...config, ui: { ...config.ui, lastSeenVersion: APP_VERSION } }));
  });
  handle('ui:stopNoticeTexts', async payload => {
    // The renderer's catalogs translate the stopped-chat notices (#855); bounded and allowlisted.
    setStopNoticeTranslations(z.record(z.string().max(200), z.string().max(400)).refine(value => Object.keys(value).length <= 16).parse(payload));
  });
  handle('ui:mainTexts', async payload => {
    // The tray menu, notices and native dialogs in the interface language; bounded and allowlisted.
    // The bound follows the list: a fixed 32 refused the whole set once it grew past that.
    setMainTextTranslations(z.record(z.string().max(200), z.string().max(200))
      .refine(value => Object.keys(value).length <= MAIN_TEXTS.length).parse(payload));
  });
  // Chat groups (#1038): organisation inside a project only; see chat-groups.ts.
  const groupId = z.string().min(1).max(64);
  handle('chatGroups:get', async () => chatGroupsState());
  handle('chatGroups:create', async payload => {
    const { projectId, name } = z.object({ projectId: z.string().min(1).max(160), name: z.string().max(400) }).strict().parse(payload);
    const projects = await listProjects();
    return createChatGroup(projectId, name, id => projects.some(project => project.id === id && !project.ungrouped));
  });
  handle('chatGroups:rename', async payload => {
    const { id, name } = z.object({ id: groupId, name: z.string().max(400) }).strict().parse(payload);
    return renameChatGroup(id, name);
  });
  handle('chatGroups:delete', async payload => {
    const { id } = z.object({ id: groupId }).strict().parse(payload);
    return deleteChatGroup(id);
  });
  handle('chatGroups:assign', async payload => {
    const { sessionId, groupId: target } = z.object({ sessionId: sessionIdArg.shape.id, groupId: groupId.nullable() }).strict().parse(payload);
    return assignChatGroup(() => getSession(sessionId), target);
  });
  // Move to project (#1919): the chat, its sub-agents and its group place change; nothing it does.
  handle('sessions:moveProject', async payload => {
    const { sessionId, projectId, groupId: target } = z.object({ sessionId: sessionIdArg.shape.id,
      projectId: z.string().min(1).max(160).nullable(), groupId: groupId.nullable().optional() }).strict().parse(payload);
    const { from, fromGroup, moved, groups } = await moveChatWithGroup(sessionId, projectId, target);
    // The moved chats' own summaries: a row from older history is not on the newest page the
    // sidebar rereads, and a move does not change its place in the list (CodeRabbit on #1965).
    const summaries = (await Promise.all([...new Set([sessionId, ...moved])].map(id => getSession(id))))
      .filter((summary): summary is NonNullable<typeof summary> => !!summary);
    return { from, fromGroup, groups, summaries };
  });
  handle('pets:list', async () => petLibraryState());
  handle('pets:positions', async () => petPositions());
  handle('pets:position', async payload => {
    const { id, x, y } = z.object({ id: z.string().min(1).max(100), x: z.number().finite(), y: z.number().finite() }).strict().parse(payload);
    setPetPosition(id, x, y);
    return null;
  });
  handle('pets:overlayState', async () => petOverlayControlState());
  handle('pets:overlayVisible', async payload => {
    const { visible } = z.object({ visible: z.boolean() }).strict().parse(payload);
    return setPetOverlayVisible(visible);
  });
  handle('pets:import', async () => {
    const options: Electron.OpenDialogOptions = { ...dialogLabel('Import CoS Pet folder'), properties: ['openDirectory'] };
    const owner = getWindow();
    const selected = owner && !owner.isDestroyed()
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    if (selected.canceled || !selected.filePaths[0]) return null;
    return importPet(selected.filePaths[0]);
  });
  handle('pets:enabled', async payload => {
    const { id, enabled } = z.object({ id: z.string().min(1).max(100), enabled: z.boolean() }).strict().parse(payload);
    const state = setPetEnabled(id, enabled);
    // Enabling shows the overlay, without restoring other pets dismissed for this run.
    if (enabled) await setPetOverlayVisible(true, false);
    return state;
  });
  handle('pets:favorite', async payload => {
    const { id, favorite } = z.object({ id: z.string().min(1).max(100), favorite: z.boolean() }).strict().parse(payload);
    return setPetFavorite(id, favorite);
  });
  handle('pets:delete', async payload => {
    const { id } = z.object({ id: z.string().min(1).max(100) }).strict().parse(payload);
    return deletePet(id);
  });
  handle('pets:asset', async payload => {
    const { id, preview } = z.object({ id: z.string().min(1).max(100), preview: z.boolean() }).strict().parse(payload);
    return loadPetAsset(id, preview);
  });
  handle('skills:list', () => listSkills());
  handle('skills:managed', () => listManagedSkills());
  handle('skills:setEnabled', async payload => {
    const { id, enabled } = z.object({ id: z.string().regex(SKILL_ID_PATTERN), enabled: z.boolean() }).strict().parse(payload);
    try {
      const result = await setManagedSkillEnabled(id, enabled);
      logInfo(`Managed Skill ${enabled ? 'enabled' : 'disabled'} by user`);
      return result;
    } catch (error) {
      logWarn(`Managed Skill toggle refused: ${error instanceof Error && /no longer installed/.test(error.message) ? 'missing-package' : 'state-or-access-error'}`);
      throw error;
    }
  });
  handle('skills:openFolder', async payload => {
    const { id } = z.object({ id: z.string().regex(SKILL_ID_PATTERN) }).strict().parse(payload);
    try {
      const directory = await managedSkillDirectory(id);
      const error = await shell.openPath(directory);
      // Keep the OS-facing error contract for callers. The separate diagnostic
      // log below deliberately records only a reason code, never the shell text.
      if (error) throw new Error(`Could not open the Skill folder: ${error}`);
      return true;
    } catch (error) {
      logWarn(`Managed Skill folder refused: ${error instanceof Error && /not found or is invalid/.test(error.message) ? 'missing-package' : 'access-or-shell-error'}`);
      throw error;
    }
  });
  handle('skills:recommended', () => listRecommendedSkills());
  handle('skills:installRecommended', async payload => {
    const { id } = z.object({ id: z.string().regex(SKILL_ID_PATTERN) }).strict().parse(payload);
    return installRecommendedSkill(id);
  });
  handle('skills:import', async payload => {
    const { kind } = z.object({ kind: z.enum(['folder', 'file']) }).strict().parse(payload);
    const options: Electron.OpenDialogOptions = kind === 'folder'
      ? { ...dialogLabel('Import Skill folder'), properties: ['openDirectory'] }
      : { ...dialogLabel('Import SKILL.md'), properties: ['openFile'], filters: [{ name: mainText('Markdown skills'), extensions: ['md'] }] };
    const owner = getWindow();
    const selected = owner && !owner.isDestroyed()
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    if (selected.canceled || !selected.filePaths[0]) return null;
    if (kind === 'folder') await importSkillPackage(selected.filePaths[0]);
    else await importSkillFile(selected.filePaths[0]);
    return listManagedSkills();
  });
  handle('skills:githubImport', async payload => {
    const { url } = z.object({ url: z.string().trim().min(1).max(2048) }).strict().parse(payload);
    return importGitHubSkill(url);
  });
  handle('skills:githubLink', async payload => {
    const { id, url } = z.object({ id: z.string().regex(SKILL_ID_PATTERN), url: z.string().trim().min(1).max(2048) }).strict().parse(payload);
    return linkGitHubSkill(id, url);
  });
  handle('skills:githubCheck', async payload => {
    const { id } = z.object({ id: z.string().regex(SKILL_ID_PATTERN) }).strict().parse(payload);
    return checkGitHubSkillUpdates(id);
  });
  handle('skills:githubUpdate', async payload => {
    const { id } = z.object({ id: z.string().regex(SKILL_ID_PATTERN) }).strict().parse(payload);
    return updateGitHubSkill(id, directory => shell.trashItem(directory));
  });
  handle('skills:remove', async payload => {
    const { id } = z.object({ id: z.string().regex(SKILL_ID_PATTERN) }).strict().parse(payload);
    await removeSkill(id, directory => shell.trashItem(directory));
    return listManagedSkills();
  });
  handle('skills:library', async payload => {
    const scope = z.object({ sessionId: z.string().min(1).max(80).nullable().optional(), projectId: z.string().uuid().nullable().optional() }).strict().parse(payload ?? {});
    const folder = () => scope.sessionId ? getSessionProject(scope.sessionId)
      : scope.projectId ? projectWorkspace(scope.projectId) : Promise.resolve(null);
    const before = await folder();
    const library = await listSkillLibrary({ projectPath: localProjectPath(before), refreshCodexPlugins: true });
    if ((await folder())?.real !== before?.real) throw new Error('The project changed while Skills were loading');
    return library;
  });
  handle('projects:remove', async (payload) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(payload);
    const project = await removeProject(id);
    push('session:changed');
    return project;
  });
  handle('projects:add', async (payload) => {
    const { chatgpt } = z.object({ chatgpt: z.literal('later').optional() }).strict().parse(payload ?? {});
    const window = getWindow();
    if (!window) throw new Error('No window');
    const result = await dialog.showOpenDialog(window, { ...dialogLabel('Choose a project folder for ChatGPT'), properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    const folder = result.filePaths[0];
    try { await resolvePath(getConfig().roots, folder); }
    catch (error) {
      if (!(error instanceof SandboxError)) throw error;
      const state = await approveRoot(folder);
      push('state:changed', state);
    }
    const project = await addProject(folder, chatgpt ? { chatgpt } : {});
    push('session:changed');
    // Its native ChatGPT Project is created by the browser; tell it there is work.
    if (project.chatgpt?.state === 'requested') wakeBrowserWork();
    return project;
  });
  // A folder on a server (#1469): the address and folder as typed; the server is asked once.
  handle('projects:addRemote', async payload => {
    const { address, folder, chatgpt } = (payload ?? {}) as { address?: unknown; folder?: unknown; chatgpt?: unknown };
    if (typeof address !== 'string' || typeof folder !== 'string' || address.length > 300 || folder.length > 4096) throw new Error('Enter an SSH address and a folder');
    const project = await addRemoteProject(address, folder, {}, chatgpt === 'later' ? { chatgpt: 'later' } : {});
    push('session:changed');
    if (project.chatgpt?.state === 'requested') wakeBrowserWork();
    return project;
  });
  handle('projects:chatgpt-retry', async payload => {
    const { id } = z.object({ id: z.string().uuid() }).strict().parse(payload);
    const project = await retryProjectCreate(id);
    if (project) wakeBrowserWork();
    push('session:changed');
    return project;
  });
  // #1826: a chat's schedule. Its rules and checks live in scheduled-runs.ts; errors are sentences the renderer translates.
  const scheduleSession = z.string().min(8).max(64);
  handle('schedules:get', async payload => {
    const { sessionId } = z.object({ sessionId: scheduleSession }).strict().parse(payload);
    return (await listSchedules()).find(row => row.sessionId === sessionId) ?? null;
  });
  handle('schedules:list', async () => listScheduleItems(Date.now(), {
    session: async id => {
      const summary = await getSessionOrNullIfMissing(id);
      return summary ? { id: summary.id, title: summary.title } : null;
    },
    inputs: async () => (await listInputs()).map(row => ({
      id: row.id, state: row.state, deliveredAt: row.deliveredAt, scheduled: row.scheduled,
      sendAuthorizedAt: row.sendAuthorizedAt, deliveryProof: deliveryProof(row)
    })),
    log: logInfo
  }));
  handle('schedules:save', async payload => {
    const request = z.object({ sessionId: scheduleSession, text: z.string().max(200_000), repeat: z.unknown(), until: z.number().int().nonnegative().nullable(),
      catchUp: z.boolean().optional() }).strict().parse(payload);
    const repeat = scheduleRepeatSchema.parse(request.repeat);
    const session = await getSessionOrNullIfMissing(request.sessionId);
    if (!session) throw new Error('This chat no longer exists.');
    if (!session.conversationId) throw new Error('This chat is not connected to a ChatGPT conversation yet.');
    const saved = await saveSchedule({ sessionId: request.sessionId, text: request.text, repeat, until: request.until, catchUp: request.catchUp === true });
    logInfo(`scheduled run: schedule saved (${repeat.kind})`);
    push('session:changed');
    return saved;
  });
  handle('schedules:pause', async payload => {
    const { sessionId, paused } = z.object({ sessionId: scheduleSession, paused: z.boolean() }).strict().parse(payload);
    const updated = await setSchedulePaused(sessionId, paused);
    if (updated) logInfo(`scheduled run: ${paused ? 'paused' : 'resumed'}`);
    push('session:changed');
    return updated;
  });
  handle('schedules:delete', async payload => {
    const { sessionId } = z.object({ sessionId: scheduleSession }).strict().parse(payload);
    const removed = await deleteSchedule(sessionId);
    if (removed) logInfo('scheduled run: schedule removed');
    push('session:changed');
    return removed;
  });
  handle('schedules:runNow', async payload => {
    const { sessionId } = z.object({ sessionId: scheduleSession }).strict().parse(payload);
    const session = await getSessionOrNullIfMissing(sessionId);
    if (session && !session.conversationId) throw new Error('This chat is not connected to a ChatGPT conversation yet.');
    const changed = () => push('session:changed');
    const queued = await runScheduleNow(sessionId, Date.now(), {
      session: async id => {
        const summary = await getSessionOrNullIfMissing(id);
        return summary ? { id: summary.id, conversationId: summary.conversationId ?? null, activeTurnId: summary.activeTurnId ?? null } : null;
      },
      enqueue: (input, options) => enqueueInput(input, undefined, options),
      inputs: async () => (await listInputs()).map(row => ({
        id: row.id, state: row.state, deliveredAt: row.deliveredAt, scheduled: row.scheduled,
        sendAuthorizedAt: row.sendAuthorizedAt, deliveryProof: deliveryProof(row)
      })),
      log: logInfo,
      changed
    });
    return queued;
  });
  // Linking a project to a ChatGPT Project the account already has (#1756).
  handle('projects:chatgpt-choices', async () => chatgptProjectChoices());
  handle('projects:chatgpt-link', async payload => {
    const { id, chatgptId } = z.object({ id: z.string().uuid(), chatgptId: z.string().regex(CHATGPT_PROJECT_ID) }).strict().parse(payload);
    const project = await linkChatgptProject(id, chatgptId);
    push('session:changed');
    return project;
  });
  handle('projects:chatgpt-create', async payload => {
    const { id, replace } = z.object({ id: z.string().uuid(), replace: z.boolean().optional() }).strict().parse(payload);
    const project = await createChatgptProjectFor(id, { replace: replace === true });
    if (project.chatgpt?.state === 'requested') wakeBrowserWork();
    push('session:changed');
    return project;
  });
  // Unlinking leaves the ChatGPT Project and its chats in ChatGPT; the project's new chats start outside it.
  handle('projects:chatgpt-unlink', async payload => {
    const { id } = z.object({ id: z.string().uuid() }).strict().parse(payload);
    const project = await unlinkChatgptProject(id);
    push('session:changed');
    return project;
  });
  handle('projects:secrets-shield', async payload => {
    const { id, off } = z.object({ id: z.string().uuid(), off: z.boolean() }).strict().parse(payload);
    const project = await setProjectSecretsShieldOff(id, off);
    logInfo(`secrets shield: turned ${off ? 'off' : 'back on'} for a project's chats`);
    push('session:changed');
    return project;
  });
  // Related folders (#1689): context for a project's chats, chosen from approved folders only.
  handle('projects:related', async payload => {
    const { id } = z.object({ id: z.string().uuid() }).strict().parse(payload);
    const project = (await listProjects()).find(row => row.id === id);
    if (!project) throw new Error('Project not found');
    return relatedFolderViews(project);
  });
  handle('projects:related-set', async payload => {
    const { id, folders } = z.object({ id: z.string().uuid(), folders: z.array(z.string().min(1).max(32768)).max(40) }).strict().parse(payload);
    const project = await setRelatedFolders(id, folders);
    push('session:changed');
    return relatedFolderViews(project);
  });
  handle('projects:color', async payload => {
    const { id, color } = z.object({ id: z.string().uuid(), color: z.enum(PROJECT_COLORS).nullable() }).strict().parse(payload);
    const project = await setProjectColor(id, color);
    push('session:changed');
    return project;
  });

  // A folder dropped onto the Folders card. The renderer never sees a system path itself:
  // the preload turns the dropped File into one, and the same validation the dialog goes
  // through decides whether it is a folder this app may approve at all.
  handle('roots:addPath', async (payload) => {
    const { path: folderPath } = z.object({ path: z.string().min(1).max(4096) }).parse(payload);
    return approveRoot(folderPath);
  });

  handle('roots:remove', async (payload) => {
    const { name } = z.object({ name: z.string().min(1).max(32) }).parse(payload);
    await updateConfig((config) => {
      if (!config.roots.some((root) => root.name === name)) throw new Error(`/${name} is not an approved folder`);
      return {
        ...config,
        roots: config.roots.filter((r) => r.name !== name)
      };
    });
    forgetWorkspaceRoot(name);
    projectFileWatches.close();
    logInfo(`removed folder /${name}`);
    return buildState();
  });

  handle('roots:rename', async (payload) => {
    const { name, newName } = renameRoot.parse(payload);
    if (RESERVED_ROOT_NAMES.has(newName)) {
      throw new SandboxError(`/${newName} is reserved by Chat On Steroids and cannot be used as a folder name`);
    }
    await updateConfig((config) => {
      if (!config.roots.some((root) => root.name === name)) throw new Error(`/${name} is not an approved folder`);
      if (config.roots.some((r) => r.name !== name && r.name === newName)) {
        throw new Error(`/${newName} is already used`);
      }
      return {
        ...config,
        roots: config.roots.map((r) => (r.name === name ? { ...r, name: newName } : r))
      };
    });
    renameWorkspaceRoot(name, newName);
    return buildState();
  });

  const projectFileId = z.string().uuid();
  const projectRelativePath = z.string().max(4096);
  handle('projectFiles:list', async payload => {
    const { projectId, directory } = z.object({ projectId: projectFileId, directory: projectRelativePath.default('') }).strict().parse(payload);
    return listProjectDirectory(projectId, directory);
  });
  handle('projectFiles:watch', async payload => {
    const { projectId, directories } = z.object({ projectId: projectFileId.nullable(), directories: z.array(projectRelativePath).max(128) }).strict().parse(payload);
    const target = getWindow();
    if (!target || target.isDestroyed()) { closeProjectWatches(); return false; }
    if (target !== watchedWindow) {
      closeProjectWatches();
      watchedWindow = target;
      target.webContents.once('destroyed', () => {
        if (watchedWindow === target) { watchedWindow = null; closeProjectWatches(); }
      });
      target.webContents.on('did-start-loading', () => {
        if (watchedWindow === target) closeProjectWatches();
      });
    }
    const request = ++projectWatchRequest;
    await projectFileWatches.sync(projectId, projectId ? directories : []);
    if (request !== projectWatchRequest || watchedWindow !== target) return false;
    await projectGitWatches.sync(projectId);
    return request === projectWatchRequest && watchedWindow === target;
  });
  handle('projectGit:snapshot', async payload => {
    const { projectId, baseRef } = z.object({ projectId: projectFileId,
      baseRef: z.string().min(1).max(256).optional() }).strict().parse(payload);
    return readProjectGitSnapshot(projectId, baseRef);
  });
  // Commit & PR from Review. Each step is its own call, so the dialog can stop after any of them.
  handle('projectCommit:state', async payload => {
    const { projectId } = z.object({ projectId: projectFileId }).strict().parse(payload);
    return readCommitState(projectId);
  });
  // A changed file's path as Review listed it: relative, and never leaving the project.
  const commitPath = projectRelativePath.min(1).refine(file => !/^(?:[\\/]|[A-Za-z]:)/.test(file) && !file.split(/[\\/]/).includes('..'),
    'A path must stay inside the project.');
  handle('projectCommit:commit', async payload => {
    const request = z.object({ projectId: projectFileId, message: z.string().max(10_000), paths: z.array(commitPath).max(2_000),
      newBranch: z.string().min(1).max(200).optional(), expectedToken: z.string().length(64).regex(/^[0-9a-f]+$/) }).strict().parse(payload);
    return commitProjectChanges(request.projectId, request);
  });
  handle('projectCommit:push', async payload => {
    const { projectId } = z.object({ projectId: projectFileId }).strict().parse(payload);
    return pushProject(projectId);
  });
  handle('projectCommit:pullRequest', async payload => {
    const { projectId, title, body } = z.object({ projectId: projectFileId, title: z.string().max(1_000), body: z.string().max(10_000) }).strict().parse(payload);
    const result = await createPullRequest(projectId, { title, body });
    // Without gh, GitHub's own page opens filled in; the person creates the pull request there.
    if (result.via === 'browser') await shell.openExternal(result.url);
    return result;
  });
  handle('projectCommit:flow', async payload => {
    const { flow } = z.object({ flow: z.enum(['commit', 'ask-push', 'pr']) }).strict().parse(payload);
    if (getConfig().ui.commitFlow !== flow) {
      await updateConfig(config => ({ ...config, ui: { ...config.ui, commitFlow: flow } }));
      // The dialog reads the choice from the window's copy of the state; it must not open with the old one.
      push('state:changed', await buildState());
    }
    return true;
  });
  handle('projectGit:diff', async payload => {
    const { projectId, path, baseRef, expectedRevision } = z.object({ projectId: projectFileId, path: projectRelativePath.min(1),
      baseRef: z.string().min(1).max(256).optional(), expectedRevision: z.string().length(64).regex(/^[0-9a-f]+$/).optional() }).strict().parse(payload);
    return readProjectGitDiff(projectId, path, baseRef, expectedRevision);
  });
  // #1827: what one answer changed, per file, read from the turn's start on.
  const turnChangesRequest = z.object({ sessionId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i), turnId: z.string().min(1).max(256),
    from: z.number().int().nonnegative() });
  // Read once for a turn's card and each of its files' diffs, not once per request; any change to
  // the chat reads it again, since a turn can still gain an edit.
  const turnEditsRead = new Map<string, Promise<ReturnType<typeof turnFileEdits>>>();
  onSessionChange(change => {
    for (const key of [...turnEditsRead.keys()])
      if (!change.sessionIds || change.sessionIds.some(id => key.startsWith(`${id}\0`))) turnEditsRead.delete(key);
  });
  const turnEdits = (request: z.infer<typeof turnChangesRequest>) => {
    const key = `${request.sessionId}\0${request.turnId}\0${request.from}`;
    let read = turnEditsRead.get(key);
    if (!read) {
      read = readEvents(request.sessionId, { from: request.from, kinds: ['tool_call'] }).then(events => turnFileEdits(events, request.turnId));
      turnEditsRead.set(key, read);
      read.catch(() => turnEditsRead.delete(key));
      if (turnEditsRead.size > 64) turnEditsRead.delete(turnEditsRead.keys().next().value!);
    }
    return read;
  };
  /** A malformed request is refused with one fixed log line, never its paths or ids. */
  const turnRequest = <T extends z.ZodTypeAny>(channel: string, schema: T, payload: unknown): z.infer<T> => {
    const parsed = schema.safeParse(payload);
    if (parsed.success) return parsed.data;
    logWarn(`ipc: ${channel} refused: invalid_payload`);
    throw new Error('The request was not valid.');
  };
  const reviewOf = (sessionId: string) => (at: EditAt) => at.assetId ? readEditReviewAsset(sessionId, at.assetId) : Promise.resolve(null);
  handle('sessions:turnChanges', async payload => {
    const request = turnRequest('sessions:turnChanges', turnChangesRequest.strict(), payload);
    const [files, checkpointRef] = await Promise.all([
      turnEdits(request),
      turnCheckpointRef(request.sessionId, request.turnId)
    ]);
    return {
      changes: await netTurnChanges(files, reviewOf(request.sessionId)),
      total: files.length,
      ...(checkpointRef ? { checkpointRef } : {})
    };
  });
  handle('sessions:turnFileDiff', async payload => {
    const request = turnRequest('sessions:turnFileDiff', turnChangesRequest.extend({ path: z.string().min(1).max(4096) }).strict(), payload);
    return netTurnFileDiff(await turnEdits(request), request.path, reviewOf(request.sessionId));
  });
  const confirmCheckpointRestore = async (selected: string[], note?: string): Promise<boolean> => {
    const shown = selected.slice(0, 25).map(name => `  - ${name.replace(/[\x00-\x1f\x7f]/g, '?').slice(0, 180)}`);
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: mainText('Restore files from this checkpoint?'),
      message: mainText('Restore files from this checkpoint?'),
      detail: [
        mainText('Files return to their checkpoint version; files added since are removed. Current files are saved first, so you can undo this in Review.'),
        ...(note ? ['', note] : []),
        '', ...shown, ...(selected.length > shown.length ? [mainText('More files are not shown.')] : [])
      ].join('\n'),
      buttons: [mainText('Keep current files'), mainText('Restore files')],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    });
    return response === 1;
  };
  handle('checkpoints:restore', async payload => {
    const { projectId, checkpointId, paths, expectedRevision } = z.object({ projectId: projectFileId,
      checkpointId: z.string().regex(/^[0-9a-f]{32}$/), paths: z.array(projectRelativePath.min(1)).min(1).max(256).nullable(),
      expectedRevision: z.string().length(64).regex(/^[0-9a-f]+$/) }).strict().parse(payload);
    // Approval comes from this trusted dialog, never from a renderer boolean; the default keeps the files.
    return restoreCheckpoint(projectId, checkpointId, paths, expectedRevision, selected => confirmCheckpointRestore(selected));
  });
  handle('checkpoints:restoreTurn', async payload => {
    const request = turnRequest('checkpoints:restoreTurn', turnChangesRequest.strict(), payload);
    return restoreTurnCheckpoint(request.sessionId, request.turnId, request.from, (selected, { editedLater }) =>
      confirmCheckpointRestore(selected, editedLater ? mainText('Some of these files were also edited in a later turn.') : undefined));
  });
  handle('sessions:chatEdits', async payload => {
    const { id, projectId } = turnRequest('sessions:chatEdits', sessionIdArg.extend({ projectId: projectFileId }).strict(), payload);
    return readChatEdits(id, projectId);
  });
  handle('sessions:toolEditReview', async payload => {
    const { sessionId, callId, changeIndex, projectId } = z.object({
      sessionId: sessionIdArg.shape.id,
      callId: z.string().uuid(),
      changeIndex: z.number().int().min(0).max(63),
      projectId: projectFileId.optional()
    }).strict().parse(payload);
    if (!projectId) return readToolEditReview(sessionId, callId, changeIndex);
    let path: string | null = null;
    const value = await readToolEditReview(sessionId, callId, changeIndex, async (event, index) => {
      path = await reviewChatEditPath(sessionId, projectId, event, index);
      return path !== null;
    });
    if (!value || path === null) { logInfo('chat edits: recorded diff unavailable or outside current scope'); return null; }
    return { ...value, path };
  });
  handle('projectFiles:preview', async payload => {
    const { projectId, path } = z.object({ projectId: projectFileId, path: projectRelativePath.min(1) }).strict().parse(payload);
    return previewProjectFile(projectId, path);
  });
  handle('projectFiles:create', async payload => {
    const { projectId, directory, name, kind } = z.object({ projectId: projectFileId, directory: projectRelativePath.default(''),
      name: z.string().min(1).max(255), kind: z.enum(['file', 'directory']) }).strict().parse(payload);
    return createProjectEntry(projectId, directory, name, kind);
  });
  handle('projectFiles:rename', async payload => {
    const { projectId, path, name } = z.object({ projectId: projectFileId, path: projectRelativePath.min(1), name: z.string().min(1).max(255) }).strict().parse(payload);
    return renameProjectEntry(projectId, path, name);
  });
  handle('projectFiles:save', async payload => {
    const { projectId, path, text, expectedModifiedAt, expectedBytes, expectedRevision } = z.object({ projectId: projectFileId, path: projectRelativePath.min(1),
      text: z.string().max(256 * 1024), expectedModifiedAt: z.string().min(1).max(64), expectedBytes: z.number().int().min(0).max(256 * 1024),
      expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(payload);
    return saveProjectTextFile(projectId, path, text, expectedModifiedAt, expectedBytes, expectedRevision);
  });
  handle('projectFiles:delete', async payload => {
    const { projectId, path } = z.object({ projectId: projectFileId, path: projectRelativePath.min(1) }).strict().parse(payload);
    const target = await projectFileTarget(projectId, path, { allowRoot: false });
    if (target.kind !== 'file' && target.kind !== 'directory') throw new Error('Only regular files and folders can be deleted');
    await revalidateProjectFileTarget(target);
    await shell.trashItem(target.real);
    return true;
  });
  handle('projectFiles:reveal', async payload => {
    const { projectId, path } = z.object({ projectId: projectFileId, path: projectRelativePath.default('') }).strict().parse(payload);
    const target = await projectFileTarget(projectId, path);
    shell.showItemInFolder(target.real);
    return true;
  });
  handle('projectFiles:attach', async (payload, event) => {
    const { projectId, path } = z.object({ projectId: projectFileId, path: projectRelativePath.min(1) }).strict().parse(payload);
    // A file in a project on a server (#1469) is copied over SFTP first.
    const snapshot = await serverFileSnapshot(projectId, path);
    if (snapshot) {
      try { return (await stageFiles([snapshot.file], event))[0]!; } finally { await snapshot.cleanup(); }
    }
    const target = await projectFileTarget(projectId, path, { allowRoot: false, fileOnly: true });
    const retained = await attachmentRetention(event);
    const checked = await projectFileTarget(projectId, path, { allowRoot: false, fileOnly: true });
    if (checked.real !== target.real) throw new Error('The project file changed location');
    return stageInputAttachment(checked.real, retained);
  });

  /**
   * Stores one of the defined provider keys by name.
   *
   * The name is an enum rather than a string, so the renderer can choose *which* credential
   * it is writing but cannot name a slot nobody defined — and the value still only ever
   * travels inwards. Nothing reads a key back out over IPC; the state carries a boolean.
   */
  handle('secret:set', async (payload) => {
    const { value, key, profileId } = z
      .object({
        value: z.string().max(500),
        profileId: z.string().min(1).max(64).optional(),
        key: z.enum(['openaiApiKey', 'openRouterApiKey', 'customProviderApiKey']).default('openaiApiKey')
      })
      .parse(payload);
    if (!(await isEncryptionAvailable())) {
      throw new Error('Secure OS credential storage is unavailable, so the key cannot be stored safely.');
    }
    const owner = profileId ?? 'default';
    const config = getConfig();
    if (key === 'openaiApiKey' && owner !== (config.tunnel.profileId ?? 'default') &&
        !config.setupProfiles?.some(profile => profile.id === owner)) throw new Error('Setup profile not found');
    await setSecret(key === 'openaiApiKey' ? setupApiKeySlot(owner) : key, value);
    const activeGoalKey = getConfig().goal.provider.kind === 'custom' ? 'customProviderApiKey' : 'openRouterApiKey';
    if (key === activeGoalKey) retireGoalDrafts();
    const what = key === 'openRouterApiKey' ? 'openrouter key' : key === 'customProviderApiKey' ? 'custom provider key' : 'api key';
    logInfo(value.trim() === '' ? `${what} cleared` : `${what} stored`);
    return buildState();
  });

  /**
   * The OpenRouter catalogue, newest first, one page at a time.
   *
   * Fetched here rather than in the renderer for the same reason every other network call
   * is: the key that authorises it never crosses this boundary. The page size is the
   * module's own, so the renderer cannot ask for the whole catalogue in one call.
   */
  handle('goal:models', async (payload) => {
    const { offset, query } = z.object({
      offset: z.number().int().min(0).max(2000).default(0),
      query: z.string().max(160).default('')
    }).parse(payload ?? {});
    return listGoalModels(offset, MODEL_PAGE_SIZE, query);
  });

  handle('binary:pick', async () => {
    const window = getWindow();
    if (!window) throw new Error('No window');
    const result = await dialog.showOpenDialog(window, {
      ...dialogLabel('Select the tunnel executable'),
      properties: ['openFile'],
      ...(process.platform === 'win32' ? { filters: [{ name: mainText('Programs'), extensions: ['exe'] }] } : {})
    });
    if (result.canceled || !result.filePaths[0]) return buildState();
    await updateConfig((config) => ({
      ...config,
      tunnel: { ...config.tunnel, binaryPath: result.filePaths[0]! }
    }));
    // This is a Core transport setting just like changing the method/tunnel id in the form.
    // Apply it immediately when connected rather than saving a path the running child never
    // uses until some unrelated future reconnect.
    await applySettings();
    return buildState();
  });

  handle('connection:connect', async () => {
    await connect();
    return buildState();
  });

  handle('connection:disconnect', async () => {
    await disconnect();
    return buildState();
  });

  handle('diagnostics:run', async () => runDiagnostics());
  // "Save diagnostics report": one plain-text file for a bug report, personal details removed
  // (see diagnostics-report.ts). Revealed after saving so the user reads what they would share.
  // In-app feedback: GitHub's issue form, filled in, opens in the browser. The person reads it and
  // submits it there; the app sends nothing itself. The diagnostics report is saved separately.
  handle('feedback:openIssue', async (payload) => {
    const text = (max: number) => z.string().max(max);
    const report = z.object({ kind: z.literal('bug'), what: text(4000).refine(value => value.trim().length > 0), steps: text(4000).optional(),
      frequency: z.enum(['Every time', 'Sometimes', 'It happened once']).optional() }).strict().parse(payload);
    const bridge = await bridgeStatus();
    const { url, trimmed } = feedbackIssueUrl(report, {
      version: app.getVersion(), os: operatingSystemName(process.platform, systemVersion()), arch: process.arch,
      extension: bridge.paired || bridge.extensionVersion ? { present: bridge.present, version: bridge.extensionVersion } : null
    });
    await shell.openExternal(url);
    logInfo(`feedback: opened GitHub's ${report.kind === 'bug' ? 'bug report' : 'feature request'} form, filled in${trimmed ? ' (text shortened to fit the link)' : ''}`);
    return { trimmed };
  });

  handle('diagnostics:saveReport', async () => {
    const selfTest = await Promise.race([
      runDiagnostics().catch(() => null),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 10_000).unref())
    ]);
    const workers = swarmState().agents;
    const sessions = await listSessions().catch(() => []);
    const now = Date.now();
    const facts = await collectReportFacts({ update: updateStatus(), sessions,
      inputs: await listInputs().catch(() => []), now }).catch(() => undefined);
    const windowPage = await windowPageFacts(getWindow());
    const text = renderDiagnosticsReport({
      app: systemFacts(app), home: app.getPath('home'),
      bridge: await bridgeStatus(), extension: await companionDiagnostics().catch(() => null),
      selfTest: selfTest && { summary: selfTest.summary, checks: selfTest.checks.map(({ name, status, detail }) => ({ name, status, detail })) },
      commands: pendingCommands().map(({ id, what, lastError }) => ({ command: id, what, lastError })),
      workers: workers.map(({ id, role, state, model, reasoningEffort, createdAt, activatedAt, finishedAt, pending, delivered, conversationId, revivable }) =>
        ({ worker: id, role, state, model, reasoningEffort, createdAt, activatedAt, finishedAt, pending, delivered, conversationId, revivable })),
      sessions,
      projects: await listProjects().catch(() => []),
      workerTexts: workers.flatMap(worker => [worker.task ?? '', worker.label ?? '', worker.result ?? '']),
      log: await readRecentLog(),
      memory: memoryFacts(getWindow()),
      ...(windowPage ? { windowPage } : {}),
      ...(facts ? { facts } : {}),
      now
    });
    return saveDiagnosticsReport(text, getWindow());
  });
  handle('desktop:requestAccessibility', async () => {
    await refreshMacOSDesktopAccess({ promptAccessibility: true });
    return buildState();
  });
  // A user action inside the focused main window is necessary for GNOME's Screenshot
  // portal to display its consent dialog. Never synthesize a grant or send image bytes
  // to the renderer. This is a diagnostic probe, not a general-purpose screen IPC.
  let linuxScreenshotConsentPending = false;
  handle('desktop:linuxScreenshotConsent', async (_payload, event) => {
    // A different renderer must not borrow the main window's foreground state
    // to trigger an operating-system access dialog.
    const window = getWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents) {
      logInfo('linux screenshot consent: refused because the request was not from the main window');
      throw new Error('Screenshot permission can be requested only from the Chat On Steroids main window.');
    }
    if (linuxScreenshotConsentPending) {
      logInfo('linux screenshot consent: refused because another request is already running');
      throw new Error('A screenshot permission request is already running.');
    }
    linuxScreenshotConsentPending = true;
    try {
      return await testLinuxScreenshotConsent({
        focused: () => {
          const window = getWindow();
          return !!window && !window.isDestroyed() && window.isFocused();
        },
        enabled: () => getConfig().ui.linuxDesktopEnabled === true,
        screenAllowed: () => effectiveCapabilities(getConfig()).screen === true
      });
    } finally {
      linuxScreenshotConsentPending = false;
    }
  });
  // A grant from an earlier build no longer applies, yet System Settings shows it on: reset this
  // app's own entries and ask again, so macOS files the grant under the build running now.
  handle('desktop:repairPermissions', async () => {
    const access = getMacOSDesktopAccess();
    if (process.platform !== 'darwin' || !access) return buildState();
    const reset = await repairMacOSPermissions(access, {
      reset: resetMacOSPermissions,
      requestScreen: async () => { await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }); },
      refresh: async options => { await refreshMacOSDesktopAccess(options); }
    });
    logInfo(`desktop macos permissions reset for a new prompt: ${reset.join(', ') || 'none'}`);
    return buildState();
  });

  handle('log:get', async () => getLog());
  handle('log:text', async () => formatLogForClipboard());
  handle('log:json', async () => formatLogAsJson());
  handle('clipboard:write', async (payload) => {
    const { text } = z.object({ text: z.string().max(1_000_000) }).parse(payload);
    await clipboard.writeText(text);
    return true;
  });
  // A code block's Save: a bare `name.ext` suggestion only, so no renderer value can point outside the dialog's choice.
  handle('code:save', async (payload) => {
    const { text, name } = z.object({
      text: z.string().max(1_000_000),
      name: z.string().regex(/^[a-z0-9-]{1,40}\.[a-z0-9]{1,8}$/i)
    }).parse(payload);
    return saveCodeFile(text, name, getWindow());
  });

  // Copy or save a completed turn's answer, or the session transcript, as Markdown. Main reads
  // the full text of answers that were cut in the log, so neither comes out truncated. A whole
  // chat as a web page goes through sessions:sharePage, which previews it first.
  handle('sessions:exportMarkdown', async (payload) => {
    const request = z.object({
      id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
      scope: z.enum(['answer', 'latest', 'session']),
      turnId: z.string().min(1).max(200).optional(),
      messageId: z.string().min(1).max(200).optional(),
      target: z.enum(['clipboard', 'file'])
    }).parse(payload);
    return exportSessionMarkdown(request, getWindow());
  });

  // Share a chat as one web page: the dialog previews exactly what Save writes, with or without
  // the details the person chose to hide.
  handle('sessions:sharePage', async (payload) => {
    const id = z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i);
    const request = z.discriminatedUnion('target', [
      z.object({ id, target: z.literal('preview'), hide: z.boolean(), lang: z.string().max(35).regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/) }),
      z.object({ id, target: z.literal('file'), preview: z.string().uuid() })
    ]).parse(payload);
    return exportSessionPage(request, getWindow());
  });

  // The Install button. The renderer decides nothing about what is installed - it cannot
  // name a file, a version or a path - it only says "now", and only a staged, digest-checked
  // artifact makes that mean anything. The quit is what applies it, at the end of the same
  // shutdown sequence every other quit runs; refusing here is how a press with nothing staged
  // avoids closing the app for no reason.
  // Update all. A downloaded update restarts only for the exact version the person approved in
  // the app's own dialog; any other call answers `confirm`, so the window can ask first.
  handle('update:all', async payload => updateAll(quitToInstall, url => shell.openExternal(url),
    async version => typeof payload === 'string' && payload === version));
  handle('update:install', async () => {
    if (!markInstallOnQuit()) throw new Error('There is no downloaded update to install yet');
    logInfo('update: install requested; quitting to hand the update over');
    quitToInstall();
    return true;
  });

  // "Get update" for an installation that cannot update itself: the exact published file for
  // this machine and the announced version, opened in the user's browser. The renderer names
  // nothing; the URL is built here from the checked release and this process's platform.
  // Opening Settings: ask GitHub again if the last answer is older than ten minutes. The status
  // reaches the window through the ordinary state push; this returns before the check does.
  handle('update:refresh', async () => {
    void checkForUpdatesIfStale();
    return true;
  });

  handle('update:download', async () => {
    await shell.openExternal(manualDownloadUrl(updateStatus().latest));
    return true;
  });

  handle('link:open', async (payload) => {
    const { url, external } = z.object({ url: z.string().max(8192), external: z.boolean().optional() }).parse(payload);
    if (!ALLOWED_LINKS.has(url) && !safeExternalLink(url)) throw new Error('That link is not allowed');
    // Setup's ChatGPT and OpenAI pages open where the user is already signed in, unless the
    // user asked for their own browser instead.
    if (!external && getConfig().ui.chatBrowser === 'cos' && opensInCosBrowser(url)) await openInPreferredBrowser(url, { reveal: true });
    else await shell.openExternal(url);
    return true;
  });

  // Setup's "Open ChatGPT" for Chrome, Edge or Brave: the chosen browser, where the extension is.
  handle('chatgpt:open', async () => {
    await openInPreferredBrowser('https://chatgpt.com/', { reveal: true });
    return true;
  });

  // Setup's button once ChatGPT is surely signed in: ChatGPT's own sign-out, where it runs. The
  // status follows from that browser's own answer, as it does for any sign-out.
  handle('chatgpt:signOut', async () => {
    await openInPreferredBrowser('https://chatgpt.com/auth/logout', { reveal: true });
    return true;
  });

  // Installation does not change the saved execution browser or load the CoS host.
  handle('browser:setupOpen', async (payload) => {
    const { browser, page } = z.object({ browser: z.enum(['chrome', 'edge', 'brave', 'firefox']), page: z.enum(['extensions', 'chatgpt']) }).strict().parse(payload);
    if (page === 'chatgpt') {
      await openInPreferredBrowser('https://chatgpt.com/', { browser, reveal: true });
      return true;
    }
    // Firefox installs the signed add-on from its release download; it asks before adding it.
    if (browser === 'firefox') {
      await openInPreferredBrowser(firefoxAddonUrl(APP_VERSION), { browser, reveal: true });
      return true;
    }
    // A browser opens its own internal pages only from its address bar: given on the command line,
    // chrome://extensions and edge://extensions both open a new tab instead (measured 2026-10-12).
    // So the address goes on the clipboard and the browser comes up with a new tab to paste it into.
    await clipboard.writeText(`${browser}://extensions`);
    await openInPreferredBrowser('about:blank', { browser, reveal: true });
    return true;
  });

  // Setup's first step: the CoS browser on screen, on ChatGPT's login when signed out.
  handle('cosBrowser:show', async () => {
    if (getConfig().ui.chatBrowser !== 'cos') throw new Error('The CoS browser is not the selected ChatGPT browser');
    await (await loadCosBrowser()).showSignIn();
    return true;
  });

  // ------------------------------------------------------------- sessions

  handle('sessions:list', async (payload) => {
    const { cursor, limit, projectId } = z
      .object({
        cursor: sessionListCursorSchema.optional(),
        // Keep one renderer payload small even when the store can index much more history.
        limit: z.number().int().min(1).max(60).optional(),
        // One project's own pages: expanding a project must not page the whole history (#1190).
        projectId: z.string().regex(/^[a-f0-9-]{36}$/i).optional()
      })
      .parse(payload ?? {});
    return readSessionList({ cursor, limit: limit ?? 60, ...(projectId ? { projectId } : {}) });
  });

  const sessionIdSchema = z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i);
  handle('sessions:image', async (payload) => {
    const { id, assetId } = z.object({ id: sessionIdSchema, assetId: z.string().max(100).regex(/^[a-f0-9]{8,64}\.(?:bin|png|jpg)$/) }).parse(payload);
    return recordedInputImage(id, assetId);
  });
  handle('sessions:imageStorage', async (payload) => {
    const { id } = payload === undefined ? {} : z.object({ id: sessionIdSchema.optional() }).parse(payload);
    return getImageStorage(id);
  });
  handle('sessions:clearImageStorage', async (payload) => {
    const parsed = z.discriminatedUnion('mode', [
      z.object({ mode: z.enum(['oldest-gib', 'all', 'old-chats-gib']), id: sessionIdSchema.optional() }),
      z.object({ mode: z.enum(['session-images', 'session-texts']), id: sessionIdSchema })
    ]).parse(payload);
    const result = await clearImageStorage(parsed.mode, parsed.id);
    const change: SessionChange = parsed.mode === 'session-images' || parsed.mode === 'session-texts'
      ? { sessionIds: [parsed.id] }
      : { allTranscripts: true };
    // Per-chat cleanup retires references in that chat only; global modes can touch any transcript.
    push('session:changed', change);
    return result;
  });
  handle('sessions:events', async (payload) => {
    const { id, ...options } = z
      .object({
        id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
        from: z.number().int().min(0).max(10_000_000).optional(),
        before: z.number().int().min(1).max(10_000_000).optional(),
        after: z.number().int().min(0).max(10_000_000).optional(),
        limit: z.number().int().min(1).max(1000).optional(),
        /** Only the chat's tool calls (and its start, to tell a whole history from a window): a sub-agent's Activity. */
        actions: z.boolean().optional()
      })
      .parse(payload);
    const { actions, ...paging } = options;
    const page = await readSessionEvents(id, actions ? { ...paging, kinds: ['session_start', 'tool_call'] } : paging);
    if (!page) throw new Error('Session not found');
    return page;
  });

  handle('sessions:files', async (_payload, event) => {
    const chosen = await dialog.showOpenDialog({ ...dialogLabel('Attach files'), properties: ['openFile', 'multiSelections'] });
    if (chosen.canceled) return [];
    if (chosen.filePaths.length > 20) throw new Error('Attach up to 20 files per message');
    return stageFiles(chosen.filePaths, event);
  });
  handle('sessions:dropFiles', async (payload, event) => {
    const { files } = z.object({ files: z.array(z.union([
      z.string().min(1).max(32768),
      z.object({ name: z.string().min(1).max(255), bytes: z.instanceof(Uint8Array).refine(bytes => bytes.byteLength > 0 && bytes.byteLength <= 12 * 1024 * 1024) }).strict()
    ])).min(1).max(20) }).strict().parse(payload);
    return stageFiles(files, event);
  });
  handle('sessions:pasteImage', async (_payload, event) => {
    const item = (await clipboard.read().catch(() => [])).find(entry => entry.types.includes('image/png'));
    if (!item) return [];
    const bytes = new Uint8Array(await (await item.getType('image/png') as Blob).arrayBuffer());
    if (!bytes.byteLength) return [];
    if (bytes.byteLength > 12 * 1024 * 1024) throw new Error('Pasted images must be 12 MB or smaller');
    return stageFiles([{ name: 'image.png', bytes }], event);
  });
  handle('sessions:attachText', async (payload, event) => {
    const { text } = z.object({ text: z.string().min(1).max(4 * 1024 * 1024) }).parse(payload);
    return (await stageFiles([{ text }], event))[0]!;
  });
  handle('sessions:stopTurn', async payload => {
    const { id, expectedTurnId, expectedConversationId } = sessionIdArg.extend({ expectedTurnId: z.string().min(1).max(256),
      expectedConversationId: z.string().min(1).max(256).optional() }).parse(payload);
    // The chat and its Goal or Loop as Stop found them, before any of it changes. The window names the
    // chat it showed Stop for: a Compact & Resume that moved the session since is not that chat (CodeRabbit on #2066).
    const found = await sessionControlsFor(id).catch(() => null);
    // A failed read is no licence to act on whatever chat the session shows now: the named chat still binds,
    // and Goal or Loop that could not be read is not counted as stopped (CodeRabbit on #2066).
    const before = found ? { ...found, conversationId: expectedConversationId ?? found.conversationId }
      : expectedConversationId ? { conversationId: expectedConversationId, automation: 'off' as const } : null;
    try {
      return await stopSessionTurn(id, expectedTurnId, expectedConversationId ? { expectedConversationId } : {});
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'active_turn_changed') throw error;
      // The answer Stop showed for is no longer running: the app's own work still stops (Haz on #1883),
      // and the person reads what happened, not an error code.
      const outcome = await endOwnWorkAfterStop(id, expectedTurnId, before);
      throw new Error(outcome.resumeGoesOn
        ? 'That answer had already ended, so ChatGPT was not asked to stop. Compact & Resume was already moving this chat and goes on.'
        : outcome.ended
          ? "That answer had already ended, so ChatGPT was not asked to stop. This chat's automatic work is stopped."
          : 'That answer had already ended; there was nothing to stop.');
    }
  });
  handle('sessions:releaseFinish', async (payload) => {
    const { id, expectedTurnId } = sessionIdArg.extend({ expectedTurnId: z.string().min(1).max(256) }).parse(payload);
    await sessionControlsFor(id);
    await releaseSessionFinish(id, expectedTurnId);
    return sessionControlsFor(id);
  });
  handle('sessions:generateFinishGoal', async payload => {
    const { id, expectedTurnId } = sessionIdArg.extend({ expectedTurnId: z.string().min(1).max(256) }).parse(payload);
    return requestSessionFinishGoal(id, expectedTurnId);
  });
  handle('chatModels:get', async () => getChatModels());
  handle('browser:preferences', async (payload) => requestBrowserPreferences(payload));
  handle('chatModels:request', async () => startChatModelDiscovery());
  handle('sessions:controls', async (payload) => sessionControlsFor(sessionIdArg.parse(payload).id));
  // Resume now (#1694): the person ends ChatGPT's pause early, at the risk of the limit returning.
  handle('automation:resumeNow', async () => resumeAutomaticSends());
  // A step handed to the person (#1695): only their click answers it, and the app runs nothing.
  handle('sessions:answerUserRequest', async (payload) => {
    const parsed = sessionIdArg.extend({
      requestId: z.string().regex(/^ur_[a-z0-9]{12}$/),
      answer: z.enum(['done', 'skipped'])
    }).safeParse(payload);
    if (!parsed.success) {
      // Field names only, never the payload (CodeRabbit on #2049).
      logWarn(`user request answer refused: invalid ${[...new Set(parsed.error.issues.map(issue => String(issue.path[0] ?? 'payload')))].join(', ')}`);
      throw parsed.error;
    }
    const { id, requestId, answer } = parsed.data;
    const answered = await answerUserRequest(id, requestId, answer);
    if (answered?.changed) logInfo(`user request ${requestId} marked ${answer} by the person in session ${id}`);
    else logInfo(`user request ${requestId} not changed: ${answered ? `already ${answered.request.state}` : 'not found'} (session ${id})`);
    return userRequestViews(id);
  });
  // #1032: the user keeps this answer from being reloaded; false once the browser claimed it.
  handle('sessions:cancelRecovery', async (payload) => cancelAssistantRecovery(sessionIdArg.parse(payload).id));
  // A chat whose next step was not picked up: the person's one click (2026-10-31).
  handle('sessions:pickupNow', async (payload) => {
    const args = z.object({ id: z.string().min(1).max(200), next: z.enum(['queue', 'goal', 'loop', 'continue']), stoppedAt: z.number().finite() }).parse(payload);
    return pickupNow(args.id, { next: args.next, stoppedAt: args.stoppedAt });
  });
  handle('sessions:automation', async (payload) => {
    const { id, automation, afterTurn } = sessionIdArg.extend({ automation: z.enum(['off', 'goal', 'loop']), afterTurn: z.boolean().optional() }).parse(payload);
    return setSessionAutomation(id, automation, afterTurn, 'the app');
  });
  handle('sessions:objective', async (payload) => {
    const { id, text, mode } = sessionIdArg.extend({ text: z.string().max(MAX_TASK_REQUEST_CHARS), mode: z.enum(['goal', 'loop']) }).parse(payload);
    return setSessionObjective(id, text, mode);
  });
  handle('sessions:compact', async (payload) => {
    const args = sessionIdArg.extend({ focus: z.string().max(MAX_COMPACT_FOCUS_CHARS).optional() }).parse(payload);
    return compactSession(args.id, args.focus);
  });
  handle('sessions:resumeFromHandoff', async (payload) => {
    const input = sessionIdArg.extend({ handoffId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i) }).strict().parse(payload);
    return resumeFromSavedSummary(input.id, input.handoffId);
  });
  handle('sessions:cancelCompaction', async (payload) => cancelSessionCompaction(sessionIdArg.parse(payload).id));
  handle('sessions:plan', async (payload) => {
    const { text, backend, requestId } = z.object({ text: z.string().trim().min(1).max(MAX_TASK_REQUEST_CHARS), backend: z.enum(['api', 'chatgpt']), requestId: z.string().uuid().optional() }).parse(payload);
    const publish = (progress: import('../shared/task-progress.js').TaskProgressUpdate) => {
      const target = getWindow();
      if (requestId && target && !target.isDestroyed()) target.webContents.send('task:progress', { requestId, ...progress });
    };
    return runTaskRequest(requestId ?? randomUUID(), JSON.stringify(['plan', text, backend]), signal => draftTaskPlan(text, backend, publish, signal), publish);
  });
  handle('sessions:send', async (payload) => {
    // Where a message came from is main's to say: the window never marks one as from Telegram.
    const { via: _via, ...input } = inputArgs.parse(payload);
    await validateInputImages(input.images ?? []);
    return sendDesktopInput(input);
  });
  handle('sessions:outbox', async () => (await listInputs()).filter((row) => row.purpose !== 'decision'));
  handle('sessions:reorderInputs', async (payload) => {
    const { sessionId, ids } = z.object({ sessionId: z.string().min(8).max(64), ids: z.array(z.string().uuid()).min(1).max(10000) }).parse(payload);
    return reorderQueuedInputs(sessionId, ids);
  });
  handle('sessions:retryBrowser', async (payload) => retryQueuedInputBrowser(z.object({ id: z.string().uuid() }).parse(payload).id));
  handle('sessions:pausedHelpers', async () => pausedBrowserHelpers());
  // What a working chat's tool calls are doing right now, for its live caption.
  handle('sessions:runningTools', async (payload) => {
    const { conversationIds } = z.object({ conversationIds: z.array(z.string().min(1).max(200)).max(16) }).parse(payload);
    return runningToolActivity(conversationIds);
  });
  handle('sessions:runningProcesses', async (payload) => {
    const { sessionId } = z.object({
      sessionId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i)
    }).parse(payload);
    return runningExecProcesses(sessionId);
  });
  handle('sessions:stopProcess', async (payload) => {
    const { sessionId, processId, incarnation } = z.object({
      sessionId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
      processId: z.number().int().min(1_000).max(99_999),
      incarnation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
    }).parse(payload);
    return stopExecProcess(sessionId, processId, incarnation);
  });
  // The window armed its Keychain notice; the first Keychain read may start.
  handle('keychain:noticeReady', async () => keychainNoticeReady());
  // The round outlines (shared/turn-trace.ts) of the turns a timeline shows.
  handle('sessions:traces', async (payload) => {
    const { id, turnIds } = z.object({
      id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
      turnIds: z.array(z.string().min(1).max(100)).max(64)
    }).parse(payload);
    return readTurnTraces(id, turnIds);
  });
  handle('sessions:retryHelper', async (payload) => {
    const { id, sourceSessionId } = z.object({ id: z.string().uuid(), sourceSessionId: z.string().min(8).max(64) }).parse(payload);
    return retryGoalBrowserHelper(sourceSessionId, id);
  });
  handle('sessions:sendQueuedNow', async (payload) => {
    const { id } = z.object({ id: z.string().uuid() }).strict().parse(payload);
    const sent = await sendQueuedInputNow(id);
    if (sent) wakeBrowserWork();
    return sent;
  });
  handle('sessions:editInput', async (payload) => { const { id, text, afterTurn } = z.object({ id: z.string().uuid(), text: inputArgs.shape.text, afterTurn: z.boolean().optional() }).parse(payload); return editQueuedInput(id, text, afterTurn); });
  handle('sessions:cancelInput', async (payload) => cancelDesktopInput(z.object({ id: z.string().uuid() }).parse(payload).id));
  handle('sessions:inputAutomation', async payload => {
    const { id, mode, loopAfterTurn } = z.object({ id: z.string().uuid(), mode: z.enum(['off', 'goal', 'loop']), loopAfterTurn: z.boolean().optional() }).parse(payload);
    return setInputAutomation(id, mode, loopAfterTurn);
  });
  handle('window:getZoom', async () => (getWindow()?.webContents.getZoomFactor() ?? UI_BASE_ZOOM) / UI_BASE_ZOOM);
  handle('window:zoom', async (payload) => {
    const { factor } = z.object({ factor: z.number().min(0.75).max(1.5) }).parse(payload);
    getWindow()?.webContents.setZoomFactor(factor * UI_BASE_ZOOM);
    return factor;
  });

  handle('sessions:openChat', async (payload) => {
    const { id } = sessionIdArg.parse(payload);
    await openSessionChat(id);
    return true;
  });

  // ChatGPT's tool approval card, answered in the app (approval-wait.ts). Only a person's click
  // in the renderer reaches `answerApproval`; the page presses the button for that exact card.
  handle('sessions:approvalCard', async (payload) => {
    const { id } = sessionIdArg.parse(payload);
    const conversationId = (await getSession(id))?.conversationId;
    return conversationId ? approvalCardView(conversationId) : null;
  });
  handle('sessions:answerApproval', async (payload) => {
    const { id, cardId, choice, scope } = sessionIdArg.extend({ cardId: z.string().min(8).max(64), choice: z.enum(['allow', 'deny']), scope: z.literal('chat').optional() })
      .strict().refine(value => value.scope === undefined || value.choice === 'allow').parse(payload);
    const conversationId = (await getSession(id))?.conversationId;
    if (!conversationId) return { ok: false as const, error: 'no_card' as const };
    // "Allow in this chat" is the person's click on this one card; see grantApprovalScope for what it covers.
    const answer = scope ? grantApprovalScope(conversationId, cardId, Date.now(), logInfo) : requestApprovalAnswer(conversationId, cardId, choice);
    if (answer.ok) {
      logInfo(`approval card: the user chose ${choice}${scope ? ' for this chat' : ''} in the app for ${conversationId}`);
      notifyBrowserActivity(conversationId);
      return { ok: true as const };
    }
    return answer;
  });

  // The chat's standing "Allow in this chat" choice, and the one click that ends it (#2393).
  handle('sessions:approvalScope', async (payload) => {
    const { id } = sessionIdArg.parse(payload);
    const conversationId = (await getSession(id))?.conversationId;
    return conversationId ? approvalScopeFor(conversationId, Date.now(), logInfo) : null;
  });
  handle('sessions:revokeApprovalScope', async (payload) => {
    const { id } = sessionIdArg.parse(payload);
    const conversationId = (await getSession(id))?.conversationId;
    return conversationId ? revokeApprovalScope(conversationId, logInfo) : false;
  });

  // Selecting a chat in the app selects its tab in the Background chats window (#1249). Only
  // the newest selection counts: a slower lookup for an earlier click must not win (#1267).
  let followSelection = 0;
  handle('sessions:followTab', async (payload) => {
    const { id } = sessionIdArg.extend({ id: sessionIdArg.shape.id.nullable() }).parse(payload);
    const selection = ++followSelection;
    // Clear an older queued follow before awaiting a lookup (or when New Chat has no session).
    followChatInBackground(null);
    if (id === null) return true;
    const session = await getSession(id);
    const conversationId = session?.conversationId;
    if (selection !== followSelection) return true;
    if (!session) return true;
    if (!conversationId) {
      logInfo('browser follow: selected chat has no conversation binding; follow stays pending for retry');
      return false;
    }
    if (/^[0-9a-z-]{8,64}$/i.test(conversationId)) return followChatInBackground(conversationId);
    return true;
  });

  /**
   * Blocks or releases the ChatGPT conversation this session is attached to.
   *
   * The renderer names a session, never a conversation, for the same reason `sessions:openChat`
   * does: the stored conversation id is re-read and validated here, so a renderer-supplied id
   * can neither invent a conversation nor block one it is not looking at. A session with no
   * conversation has no rogue turn to stop and is refused rather than silently ignored.
   */
  handle('sessions:block', async (payload) => {
    const { id, blocked } = z
      .object({ id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i), blocked: z.boolean() })
      .parse(payload);
    if (isSessionRemoving(id)) {
      throw new Error('This session is being deleted; its block cannot be changed');
    }
    const conversationId = await withSessionMutationFence(id, async (summary) => {
      if (isSessionRemoving(id)) {
        throw new Error('This session is being deleted; its block cannot be changed');
      }
      const currentConversationId = summary.conversationId;
      if (!currentConversationId || !/^[0-9a-z-]{8,64}$/i.test(currentConversationId)) {
        throw new Error('This session has no valid ChatGPT conversation');
      }
      setChatsBlocked(
        blocked
          ? [currentConversationId]
          : [currentConversationId, ...committedResumeAncestorsFromSummary(summary, currentConversationId)],
        blocked
      );
      return currentConversationId;
    });
    logInfo(
      blocked
        ? `conversation ${conversationId} blocked; its tool calls are refused until it is released`
        : `conversation ${conversationId} released; its tool calls run again`
    );
    // A blocked worker chat frees its swarm slot now, not on the next 30-second pass: the
    // user pressing Block on a worker is usually about to start something in its place.
    notifyBrowserActivity(conversationId);
    if (blocked) await sweepStaleSwarm().catch(() => undefined);
    refreshPetOverlayActivities();
    return blockedChatIds();
  });

  handle('sessions:trust', async (payload) => {
    const { id, expectedConversationId, trusted } = z
      .object({
        id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
        expectedConversationId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
        trusted: z.boolean()
      })
      .parse(payload);
    if (isSessionRemoving(id)) {
      throw new Error('This session is being deleted; its trust cannot be changed');
    }
    const conversationId = await withSessionMutationFence(id, async (summary) => {
      // Delete may have started while this operation was waiting behind an earlier session write.
      // If Trust entered this queue first it linearizes before Delete; otherwise the tombstone wins.
      if (isSessionRemoving(id)) {
        throw new Error('This session is being deleted; its trust cannot be changed');
      }
      const currentConversationId = summary.conversationId;
      if (!currentConversationId || !/^[0-9a-z-]{8,64}$/i.test(currentConversationId)) {
        throw new Error('This session has no valid ChatGPT conversation');
      }
      if (currentConversationId !== expectedConversationId) {
        throw new Error('This session moved to another ChatGPT conversation; refresh the chat list before changing trust');
      }
      const workerOwner = workerPrimeOwner(currentConversationId);
      if (trusted && (workerOwner.owned || summary.origin?.kind === 'worker')) {
        throw new Error('Worker chats cannot be trusted directly; trust the owning prime chat instead');
      }
      // The current resumed row is the only UI handle left after A -> B. Its Untrust action must
      // remove every explicit Trust entry that can still grant B through committed provenance;
      // deleting only B would immediately fall through to a still-trusted A. Worker Untrust is
      // deliberately exact-only so stale pre-fix worker entries can be cleaned without touching
      // the owning prime.
      const trustTargets = !trusted && !workerOwner.owned
        ? [currentConversationId, ...committedResumeAncestorsFromSummary(summary, currentConversationId)]
        : [currentConversationId];
      await setChatsTrusted(trustTargets, trusted);
      return currentConversationId;
    });
    logInfo(trusted
      ? `conversation ${conversationId} trusted for strict chat allowlisting`
      : `conversation ${conversationId} removed from strict chat allowlisting`);
    return trustedChatIds();
  });

  // Search chats by title and by what was said in them (#1107).
  handle('sessions:search', async (payload) => {
    // A word search stays at 200 characters; a pasted chat address may carry a longer query string, up to the
    // parser's own bound (400), and only a text that is exactly one chat address gets that room.
    const { query, primeOnly } = z.object({
      query: z.string().max(400).refine(text => text.length <= 200 || conversationIdFromChatUrl(text) !== null),
      primeOnly: z.boolean().optional()
    }).strict().parse(payload);
    return searchSessions(query, undefined, { primeOnly: primeOnly === true });
  });
  // Where a text match is in its chat, so opening the result shows that message.
  handle('sessions:find', async (payload) => {
    const { id, query } = z.object({ id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i), query: z.string().max(200) }).strict().parse(payload);
    return findInSession(id, query);
  });
  handle('sessions:locate-match', async (payload) => {
    const { id, query } = sessionIdArg.extend({ query: z.string().max(200) }).parse(payload);
    return locateSearchMatch(id, query);
  });
  // Branch in new chat (#482): where the reply a branch was made from is, to open the source there.
  handle('sessions:locate-message', async (payload) => {
    const { id, messageId } = sessionIdArg.extend({ messageId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i) }).parse(payload);
    return locateMessage(id, messageId);
  });
  // Bookmarked answers: marked under an answer, listed in the chat's header to jump back to them.
  handle('sessions:bookmarks', async (payload) => {
    const { id } = sessionIdArg.parse(payload);
    if (!await getSession(id)) return [];
    return listBookmarks(id);
  });
  handle('sessions:bookmark', async (payload) => {
    const { id, messageId, excerpt, messageTime, on } = sessionIdArg.extend({
      messageId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
      excerpt: z.string().max(4000),
      messageTime: z.number().finite().nonnegative(),
      on: z.boolean()
    }).parse(payload);
    if (!await getSession(id)) throw new Error('Session not found');
    return setBookmark(id, { messageId, excerpt, messageTime }, on);
  });
  handle('sessions:checkWebTitle', async (payload) => {
    const { id } = z.object({ id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i) }).strict().parse(payload);
    const { ui: { chatBrowser }, sessions: settings } = getConfig();
    if (!settings.checkWebChatTitles) {
      logInfo('web chat title: check skipped (disabled)');
      return 'unavailable';
    }
    const chat = await getSession(id);
    if (chat?.titleSource !== 'manual' || !chat.conversationId) {
      logInfo('web chat title: check skipped (ineligible session)');
      return 'unavailable';
    }
    if (getConfig().ui.chatBrowser !== chatBrowser) {
      logInfo('web chat title: check skipped (browser changed)');
      return 'unavailable';
    }
    const title = await readWebChatTitle(chat.conversationId);
    if (title === null) return 'unavailable';
    const current = await getSession(id);
    const config = getConfig();
    if (config.ui.chatBrowser !== chatBrowser) {
      logInfo('web chat title: comparison discarded (browser changed)');
      return 'unavailable';
    }
    if (!config.sessions.checkWebChatTitles) {
      logInfo('web chat title: comparison discarded (disabled)');
      return 'unavailable';
    }
    if (current?.titleSource !== 'manual' || current.conversationId !== chat.conversationId || current.title !== chat.title) {
      logInfo('web chat title: comparison discarded (session changed)');
      return 'unavailable';
    }
    return title === chat.title ? 'match' : 'different';
  });
  handle('sessions:prepareWebRename', async (payload) => {
    const { id, editId } = webRenameEditArg.parse(payload);
    if (!getConfig().sessions.renameWebChatTitles) {
      logInfo('web chat title: native rename preparation skipped (setting disabled)');
      return false;
    }
    const browser = getConfig().ui.chatBrowser;
    const revision = webRenameSettingsRevision;
    const edit: WebRenameEdit = { id, editId, baseline: null, expiresAt: Date.now() + 120_000 };
    webRenameEdit = edit;
    void (async () => {
      const chat = await getSession(id);
      if (!chat?.conversationId || webRenameEdit !== edit || revision !== webRenameSettingsRevision) return;
      const proof = await captureWebChatTitleForRename(chat.conversationId);
      if (proof && webRenameEdit === edit && revision === webRenameSettingsRevision) {
        edit.baseline = { conversationId: chat.conversationId, ...proof, browser };
      }
    })().catch(() => logInfo('web chat title: native rename baseline unavailable'));
    return true;
  });
  handle('sessions:rename', async (payload) => {
    const { id, title, editId } = sessionNameArg.parse(payload);
    const edit = webRenameEdit?.id === id && webRenameEdit.editId === editId ? webRenameEdit : null;
    if (edit) webRenameEdit = null;
    const baseline = edit && Date.now() < edit.expiresAt ? edit.baseline : null;
    const revision = webRenameSettingsRevision;
    const chat = await getSession(id);
    if (!chat) throw new Error('Session not found');
    const name = cleanSessionName(title);
    if (name) await renameSession(id, name, 'manual');
    else await clearSessionName(id);
    notifyChanged(id);
    if (name && name !== chat.title && editId) {
      if (!getConfig().sessions.renameWebChatTitles) {
        logInfo('web chat title: native rename skipped (setting disabled)');
      } else if (!baseline || baseline.conversationId !== chat.conversationId ||
            revision !== webRenameSettingsRevision || baseline.browser !== getConfig().ui.chatBrowser) {
        logInfo('web chat title: native rename skipped (no current edit baseline)');
      } else {
        void renameWebChatTitle(baseline.conversationId, baseline.title, baseline.accountKey, name, async () => {
          const current = await getSession(id);
          return revision === webRenameSettingsRevision && current?.conversationId === baseline.conversationId &&
            current.titleSource === 'manual' && current.title === name;
        });
      }
    }
    return true;
  });
  handle('sessions:delete', async (payload) => {
    const { id } = sessionIdArg.parse(payload);
    return withSessionRemoval(id, async () => {
      const summary = await getSessionOrNullIfMissing(id);
      // Trust is permission. Revoke it durably before any other deletion side effect; otherwise
      // a failed disk commit could leave this chat both trusted and newly unblocked, with its row
      // already gone and no user control left to repair that authority.
      if (summary?.conversationId) {
        await setChatsTrusted([
          summary.conversationId,
          ...committedResumeAncestorsFromSummary(summary, summary.conversationId)
        ], false);
      }
      // An unbound desktop chat's opening can recreate the local reservation on startup.
      // Retire it under the outbox's claim/Send queue before deleting the history.
      if (summary?.origin?.kind === 'desktop' && !summary.conversationId) await retireDesktopOpening(id);
      // Detach first. The recorder maps live ChatGPT conversations to session ids, so
      // deleting the folder underneath a live one left it appending to a session that no
      // longer existed — the events went to a resurrected half-session with no summary.
      // Forgetting the mapping makes the next observation open a fresh session instead.
      const detached = forgetSession(id);
      // Release first. The current resumed row is also the only UI handle for a Block on one of
      // its committed predecessors, so deleting the row must clear that whole policy lineage.
      // Otherwise a hidden source block survives with no remaining row that can release it.
      if (summary?.conversationId) {
        setChatsBlocked([
          summary.conversationId,
          ...committedResumeAncestorsFromSummary(summary, summary.conversationId)
        ], false);
      }
      // The app's record of its latest automatic message goes first, saved before the chat is (#2074):
      // that text can be the person's own words, and a crash in between must not leave it behind.
      if (summary) await forgetOwnSent([...new Set([...(summary.conversationId ? [summary.conversationId] : []), ...(summary.chatIds ?? [])])])
        .catch((error: Error) => logWarn(`session ${id}: its own-sent record could not be removed (${error.message})`));
      await deleteSession(id);
      // A deleted chat leaves its group too; the group itself stays.
      await forgetChatGroupMember(id);
      logInfo(
        detached.length > 0
          ? `session ${id} deleted; ${detached.length} live conversation(s) will start a new session`
          : `session ${id} deleted`
      );
      return true;
    });
  });

  handle('handoff:get', async (payload) => {
    const { id, handoffId } = z
      .object({
        id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
        handoffId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i).optional()
      })
      .parse(payload);
    if (handoffId) return readHandoff(id, handoffId);
    const summary = await getSession(id);
    return summary?.lastHandoffId ? readHandoff(id, summary.lastHandoffId) : null;
  });

  // ---------------------------------------------------------------- bridge

  handle('bridge:unpair', async () => {
    await unpair();
    return buildState();
  });

  handle('bridge:diagnostics', async () => companionDiagnostics());

  handle('bridge:downloadExtension', async () => {
    // This is a recovery path for the extension bundled with *this installed app*. Never use
    // releases/latest here: an old app must not fetch a newer extension with a newer protocol.
    await shell.openExternal(extensionDownloadUrl(app.getVersion()));
    return true;
  });

  /**
   * Opens the folder Chrome should load the extension from.
   *
   * The renderer never learns the path unless it asks for it here, and all it can do
   * with the answer is show it; the open itself happens in the main process against a
   * path the renderer did not choose.
   */
  handle('bridge:openExtensionFolder', async () => {
    const dir = extensionDir();
    if (!dir) {
      throw new Error(
        'The extension folder is missing from this installation. Reinstall the app, or use the extension/ folder from the source checkout.'
      );
    }
    const error = await shell.openPath(dir);
    if (error) throw new Error(`Could not open the extension folder: ${error}`);
    return dir;
  });

  handle('bridge:extensionPath', async () => extensionDir());

  // ----------------------------------------------------------------- swarm

  handle('swarm:get', async () => swarmState());
  handle('swarm:reset', async () => {
    resetSwarm();
    if (!(await persistAgentAuthorityNow())) {
      throw new Error('The cleared run could not be made durable. Retry clearing the swarm.');
    }
    return swarmState();
  });
  /**
   * Clearing one row in the app: the prime ends the run, a worker frees its own slot.
   *
   * The queued bootstrap is withdrawn here rather than from inside the broker. The broker
   * deliberately knows nothing about HTTP or tabs, and `drop()` reaches `failAgent` from
   * inside a delivery — cancelling from there would re-enter it. An IPC call never is.
   * `tidyCommands()` would retire the command on its own at the next poll; doing it now is
   * what stops a tab opening for a slot the user has just cleared.
   */
  handle('swarm:clearAgent', async (payload) => {
    const { id, runId } = z.object({ id: agentIdArg, runId: z.string().min(1).max(200).optional() }).parse(typeof payload === 'string' ? { id: payload } : payload);
    const outcome = clearAgent(id, runId);
    if (outcome.cleared !== 'none') {
      if (!(await persistAgentAuthorityNow())) {
        throw new Error('The agent clear could not be made durable. Retry the clear action.');
      }
      if (outcome.cleared === 'worker') cancelWorkerCommands(outcome.reason, id, runId);
    }
    // The prime's report stays in the main process: the renderer needs the outcome, not
    // the message queued for the prime agent.
    return { cleared: outcome.cleared, reason: outcome.reason, swarm: swarmState() };
  });

  // Retiring a worker must never silently erase its branch, ignored files or uncommitted
  // work. The UI offers a review after finished/failed/cleared (including after restart).
  // Lookup is *on demand*: startup only restores worktrees for still-broker-owned workers.
  const worktreeCleanupId = z.object({
    runId: z.string().uuid(),
    agentId: z.string().regex(/^worker-[1-9][0-9]{0,5}$/)
  }).strict();
  handle('swarm:worktreeCleanupList', async (): Promise<WorkerWorktreeCleanupOffer[]> => {
    try {
      if (!(await persistAgentAuthorityNow())) throw new Error('worker authority could not be persisted');
      const candidates = await listOfferedWorkerWorktrees(getConfig().roots, managedWorktreeCleanupOffers());
      return candidates.map(candidate => ({
        runId: candidate.runId,
        agentId: candidate.agentId,
        reason: candidate.reason,
        label: managedWorktreeCleanupOffers().find(offer =>
          offer.runId === candidate.runId && offer.agentId === candidate.agentId)?.label,
        workspace: candidate.workspace,
        dirty: candidate.dirty,
        ignoredFiles: candidate.ignoredFiles,
        uniqueCommits: candidate.uniqueCommits,
        changeCount: candidate.changes.length
      }));
    } catch (error) {
      // Native paths from Git failures belong to local logs, never the browser/AI surface.
      logInfo(`worktree cleanup inspection failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new Error('Could not review retained worker worktrees. Check the local app logs.');
    }
  });
  handle('swarm:worktreeCleanupRemove', async (payload) => {
    const { runId, agentId } = worktreeCleanupId.parse(payload);
    if (!(await persistAgentAuthorityNow())) throw new Error('Cleanup could not confirm durable worker retirement. No files were removed.');
    const offer = managedWorktreeCleanupOffers().find(entry => entry.runId === runId && entry.agentId === agentId);
    if (!offer) throw new Error('This worker cleanup offer is no longer available. Refresh the list.');
    let candidate: Awaited<ReturnType<typeof listOfferedWorkerWorktrees>>[number] | undefined;
    try {
      candidate = (await listOfferedWorkerWorktrees(getConfig().roots, [offer]))[0];
    } catch (error) {
      logInfo(`worktree cleanup preview failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new Error('Could not verify this worker checkout. No files were removed.');
    }
    if (!candidate) throw new Error('This checkout is missing or has no verified cleanup owner. No files were removed.');
    // The native confirmation must describe a complete, byte-verified snapshot.
    // A bounded/truncated inspection cannot authorize discarding files.
    if (candidate.changesTruncated || !candidate.contentFingerprint) {
      throw new Error('Could not safely inspect all contents of this worker checkout. No files were removed.');
    }
    // The preview is shown only in the trusted desktop confirmation, not the renderer
    // or a model-facing tool. List bounded relative paths instead of native paths.
    const changedFiles = candidate.changes.slice(0, 25).map(name =>
      `  - ${name.replace(/[\x00-\x1f\x7f]/g, '?').slice(0, 180)}`);
    // Function replacements: a checkout path may contain `$&` or `$'`.
    const workspace = candidate.workspace;
    const discarded = String(candidate.changes.length);
    const details = [
      mainText('Checkout: {0}').replace('{0}', () => workspace),
      candidate.changes.length
        ? mainText('Uncommitted or ignored paths that would be discarded ({0}):').replace('{0}', () => discarded)
        : mainText('No uncommitted or ignored paths were detected.'),
      ...changedFiles,
      candidate.changes.length > changedFiles.length || candidate.changesTruncated
        ? mainText('Additional paths are not shown; review the checkout before confirming.') : '',
      candidate.ignoredFiles ? mainText('Ignored files are included in the removal.') : '',
      candidate.uniqueCommits ? mainText('Commits made only on this branch will remain in Git.') : '',
      // Two sentences, each within the 200 characters a published translation may have.
      mainText('This removes the entire checkout folder, including tracked working files, ignored files and uncommitted changes.'),
      mainText('The Git branch and its commits are kept. Uncommitted files cannot be recovered from Git.')
    ].filter(Boolean).join('\n');
    // Approval is acquired in the trusted main process, not supplied as a boolean by renderer
    // or model. Default is cancellation, even for an apparently clean checkout.
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: mainText('Remove worker Git checkout?'),
      message: mainText('Review the worker checkout before removing it'),
      detail: details,
      buttons: [mainText('Keep checkout'), mainText('Remove checkout; preserve Git branch')],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    });
    if (response !== 1) return { removed: false, branchPreserved: true };
    // Git's name/size status can stay identical across same-size byte edits.
    // Compare the complete content fingerprint, including ignored/untracked files.
    // The manager also checks this fingerprint inside its mutation fence.
    let fresh: typeof candidate | undefined;
    try {
      fresh = (await listOfferedWorkerWorktrees(getConfig().roots, [offer]))[0];
    } catch (error) {
      logInfo(`worktree cleanup reinspection failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new Error('Could not recheck this checkout after confirmation. No files were removed.');
    }
    if (!fresh || fresh.workspace !== candidate.workspace || fresh.branch !== candidate.branch ||
        fresh.headOid !== candidate.headOid || fresh.dirty !== candidate.dirty ||
        fresh.ignoredFiles !== candidate.ignoredFiles || fresh.uniqueCommits !== candidate.uniqueCommits ||
        fresh.changesTruncated || !fresh.contentFingerprint ||
        fresh.contentFingerprint !== candidate.contentFingerprint ||
        JSON.stringify(fresh.changes) !== JSON.stringify(candidate.changes)) {
      throw new Error('The checkout changed while you were reviewing it. No files were removed.');
    }
    // Root approval and exact broker-offer identity are checked again after user interaction.
    if (!(await persistAgentAuthorityNow())) throw new Error('Cleanup could not reconfirm durable worker retirement. No files were removed.');
    const current = managedWorktreeCleanupOffers().find(entry => entry.runId === runId && entry.agentId === agentId);
    if (!current || current.createdAt !== offer.createdAt || current.reason !== offer.reason) {
      throw new Error('Cleanup ownership changed during confirmation. No files were removed.');
    }
    // A cleared worker's child processes do not stop merely because its broker row was
    // retired. Refuse destructive removal while any tool may still be writing files.
    if (inFlightToolCalls() > 0) {
      throw new Error('Local tools are still executing. No worker files were removed.');
    }
    try {
      const result = await disposeOfferedWorkerWorktree(getConfig().roots, current,
        unifiedExecManager.listProcesses().map(process => process.cwd), candidate.contentFingerprint);
      if (result.removed && acknowledgeManagedWorktreeCleanupOffer(runId, agentId)) {
        // The files are already removed at this point. Failure to persist the acknowledgment
        // is a recoverable stale UI offer, not permission to claim that deletion failed.
        try {
          if (!(await persistAgentAuthorityNow())) logInfo('worktree cleanup acknowledgment could not be persisted');
        } catch (error) {
          logInfo(`worktree cleanup acknowledgment persistence failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { removed: result.removed, branchPreserved: !result.branchRemoved };
    } catch (error) {
      logInfo(`worktree cleanup removal refused: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof WorkerWorktreeError && error.code === 'WORKTREE_CONTENT_CHANGED') {
        throw new Error('The checkout changed while you were reviewing it. No files were removed.');
      }
      throw new Error('The checkout was not removed safely. Inspect the local app logs for details.');
    }
  });


  // Push updates so the UI reflects tunnel progress without polling. buildState() crosses
  // async secret/bridge reads, so an older snapshot can otherwise resolve after a newer one and
  // repaint stale config/status. Latest-request-wins makes the push stream monotonic.
  /**
   * Sends to the renderer, if there still is one.
   *
   * A null window was always handled; a *destroyed* one was not. Electron keeps the object
   * alive after the window is gone, so `getWindow()` stays truthy and merely reading
   * `.webContents` off it throws. That is not just a missed repaint: `onLog` runs inside
   * `log()`, synchronously, on the caller's own stack — so once the window was destroyed,
   * every log line written during teardown threw into whatever was writing it. The MCP drain's
   * force-close timer died on its own `logWarn` before it could force anything, and the app
   * sat draining a half-closed tunnel socket forever, with no window, no tray, and the
   * single-instance lock still held.
   */
  const push = (channel: string, ...args: unknown[]): void => {
    const target = getWindow();
    if (!target || target.isDestroyed()) return;
    target.webContents.send(channel, ...args);
  };
  configureInputDelivery({
    pickupContext: () => browserPickupContext(),
    recoveryAllowed: recoveryInputAllowed,
    callsHoldRecovery: recoveryHeldByCalls,
    activity: sessionInputActivity,
    wakeDecision: async (entry, signal) => {
      signal.throwIfAborted();
      if (!await startBridge()) throw new Error('The browser bridge could not start');
      signal.throwIfAborted();
      const marker = `cos-input=${encodeURIComponent(entry.id)}`;
      await wakeBrowserUrl(entry.conversationId ? `https://chatgpt.com/c/${encodeURIComponent(entry.conversationId)}`
        : `https://chatgpt.com/?${entry.lifetime === 'temporary-planner' ? 'temporary-chat=true&' : ''}${marker}#${marker}`);
    },
    bindHelper: async (conversationId, fromSessionId) => {
      const source = fromSessionId ? await getSession(fromSessionId) : null;
      if (source?.conversationId === conversationId || source?.chatIds.includes(conversationId)) return;
      await noteChatOrigin(conversationId, { kind: 'helper', fromSessionId, agentId: null, task: '' });
    },
    trustOpening: async (sessionId, conversationId) => {
      // Composer openings use the same deletion/rebind fence as an explicit Trust click. The
      // second tombstone check and synchronous queue admission ensure Delete either wins before
      // this grant or durably revokes it afterwards; no orphan permission can survive the row.
      if (isSessionRemoving(sessionId)) return false;
      return withSessionMutationFence(sessionId, async (summary) => {
        if (isSessionRemoving(sessionId) || summary.conversationId !== conversationId || summary.origin?.kind === 'worker') return false;
        await setChatsTrusted([conversationId], true);
        return true;
      });
    },
    changed: () => push('session:changed'),
    recordDelivered: async (entry, anchorCommitted) => {
      // The message that named a moved chat's folder went out: no other one repeats it (#1919).
      if (entry.sessionId && personsMessage(entry) && (await getSession(entry.sessionId))?.projectNotePending)
        await clearProjectNote(entry.sessionId).catch(error => logWarn(`projects: could not mark the folder note sent for ${entry.sessionId}: ${String(error)}`));
      return getConfig().sessions.record ? recordDeliveredInput(entry, anchorCommitted) : true;
    },
    prepareText: async (entry, limits, authored) => {
      const control = entry.conversationId ? goalSwitchFor(entry.conversationId) : getConfig().goal;
      const mode = entry.automation ?? (control.enabled ? control.mode : 'off');
      const text = mode === 'goal' && goalBackendFor('goal') === 'templates' && !entry.text.includes(GOAL_MARKER_INSTRUCTION)
        ? entry.text + GOAL_MARKER_INSTRUCTION : entry.text;
      // Only the opening user input owns executor setup. Existing chats, queued
      // checkpoints and automatic continuations already have their instructions.
      // An edit of a chat's first question (#365) replaces the message that carried its setup.
      return ((entry.opening || !entry.sessionId) && !entry.conversationId && !entry.finishOwner && entry.mode !== 'finish') || entry.editFramed
        ? prepareSessionPrompt(text, entry, limits, authored)
        : !entry.finishOwner && entry.purpose !== 'decision'
          ? prepareSkillFollowup(text, authored, limits, entry, personsMessage(entry) && !!entry.sessionId && (await getSession(entry.sessionId))?.projectNotePending === true)
          : text;
    },
    applyAutomation: async (conversationId, automation, phase, objective, loopAfterTurn) => {
      // This message supersedes the old final; never pick that old final up merely
      // because the composer enabled Goal for the next turn.
      const mode = automation === 'off' ? goalSwitchFor(conversationId).mode : automation;
      // Reserve switch ordering immediately, before awaiting another ledger write.
      // A user Off arriving during persistence must remain later than this attempt.
      const switchWrite = setGoalSwitchNow(conversationId, mode, automation !== 'off', loopAfterTurn, "the app's message settings");
      const [held] = await Promise.all([switchWrite, setGoalReplyActiveNow(conversationId, false)]);
      // A fresh chat can finish before its send ACK arrives. Its newest final is
      // this message's own response, so it may be picked up after binding.
      // Objective ownership transfers with delivery even if the user switched Off
      // before the fresh chat acquired its identity. The saved Off row remains the
      // execution authority; retaining authored text must never imply reactivation.
      if (objective !== undefined) await setGoalObjectiveNow(conversationId, objective);
      const live = goalSwitchFor(conversationId);
      if (phase === 'after-send' && held.enabled && live.enabled && live.mode === held.mode) await setGoalReplyActiveNow(conversationId, true);
    }
  });

  let statePushGeneration = 0;
  const pushState = (): void => {
    const generation = ++statePushGeneration;
    void buildState().then((state) => {
      if (generation !== statePushGeneration) return;
      push('state:changed', state);
    });
  };
  onStatusChange(pushState);
  onChatsAtOnceChange(pushState);
  onRecordingStorageFullChange(pushState);
  onBridgeChange(pushState);
  onCosBrowserSignInChange(pushState);
  onConnectorProofChange(pushState);
  onPluginRefreshChange(pushState);
  // A project's native ChatGPT Project changes from the browser; the sidebar and a waiting new chat say so.
  onProjectLinkChange(() => push('session:changed'));
  // A creation armed before the app last quit becomes uncertain on time, not on the browser's next pass.
  void expireArmedProjectCreates().catch(() => undefined);
  registerPluginIpc(handle, getWindow, pushState);
  // Draft stages belong to session controls; state:changed only refreshes settings.
  onGoalChange(() => push('session:changed'));
  handle('tasks:cancel', async payload => cancelTaskRequest(z.object({ requestId: z.string().uuid() }).parse(payload).requestId));
  handle('sessions:goalOpening', async payload => {
    const { text, mode, requestId } = z.object({ text: z.string().trim().min(1).max(MAX_TASK_REQUEST_CHARS),
      mode: z.enum(['goal', 'loop']), requestId: z.string().uuid() }).parse(payload);
    const backend = goalBackendFor(mode);
    const publish = (progress: import('../shared/task-progress.js').TaskProgressUpdate) => push('task:progress', { requestId, ...progress });
    return runTaskRequest(requestId, JSON.stringify(['goal', text, mode]), async signal => {
      if (goalBackendFor(mode) !== backend) throw new Error('task_settings_changed');
      const drafted = await draftOpeningMessage(text, mode, publish, signal);
      if ('error' in drafted) throw nativeGoalFailure(drafted.error, backend, drafted.retryAfterMs);
      signal.throwIfAborted(); publish({ phase: 'ready', text: drafted.reply.slice(-8000) });
      return drafted;
    }, publish);
  });
  configureChatModelDiscovery({ changed: () => push('chatModels:changed', getChatModels()), wake: async (nonce, allowOpen) => {
    if (!await startBridge()) throw new Error('The browser bridge could not start');
    if (allowOpen) {
      await wakeBrowserUrl(`https://chatgpt.com/?cos-model-catalog=${nonce}`, true, true);
      // The approval prompt it describes comes with ChatGPT's first Core tool call, which needs a Core
      // tunnel. On a fresh install, discovery opened ChatGPT before any of that existed and the
      // reminder read "One last step" at step 0 of 6; Setup's last card keeps it until then.
      if (getConfig().tunnel.tunnelId.trim()) push('setup:toolApprovalNotice');
    }
  } });
  onUpdateChange(pushState);
  onMacOSDesktopAccessChange(pushState);
  onLog((entry) => push('log:entry', entry));
  // Recorder pushes name their exact transcript owners; payload-less pushes are catalog/control only.
  onSessionChange(change => push('session:changed', change));
  onBackgroundExecChange(() => push('sessions:backgroundExecChanged'));
  onSwarmChange(() => push('swarm:changed', swarmState()));
  mirrorDesktopAsk(pending => push('desktopAsk:pending', pending));
}
