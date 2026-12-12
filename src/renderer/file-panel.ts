import { byteSize } from '../shared/age.js';
import type { InputAttachment } from '../shared/input.js';
import type { LocalProject } from '../shared/projects.js';
import type { ChatEdit, ChatEdits, ToolEditReview } from '../shared/session.js';
import type { ProjectDirectoryListing, ProjectFileEntry, ProjectFileKind, ProjectFilePreview, ProjectFilesChanged } from '../shared/project-files.js';
import { CHECKPOINT_REF_PREFIX, type ProjectGitChange, type ProjectGitChanged, type ProjectGitDiff, type ProjectGitSnapshot, type ProjectGitStatus } from '../shared/project-git.js';
import { requestName } from './name-dialog.js';
import { safeExternalLink } from '../shared/external-link.js';
import { marked } from 'marked';
import { currentLanguage, onLanguageChange, t, tn, ui } from './i18n.js';
import { disclosureChevron, el, filePathLabel, filePathChangeLabel, icon, run, toast } from './dom.js';
import { attachWorkPanelResize } from './work-panel-resize.js';
import { createSearchPopup } from './search-popup.js';
import { openRowMenu, type RowMenuItem } from './row-menu.js';
import { appendGitignoreEntry, gitignoreEntry } from './gitignore-entry.js';
import { sanitizeHtmlTree } from './sanitize-html.js';
import type { ProjectCodeEditor, ProjectDiffViewer } from './file-code-editor.js';
import type { ProjectPdfViewer } from './file-pdf-viewer.js';

interface FilePanelOptions {
  host: HTMLElement;
  mount?: HTMLElement;
  toggle?: HTMLButtonElement;
  reviewOnly?: boolean;
  onOpenChanges?: () => void;
  onEditSource?: (sessionId: string, edit: ChatEdit) => void;
  onEscape?: () => void;
  onShow?: () => void;
  onAttach?: (attachment: InputAttachment) => void;
  /** Capture the current composer owner before staging starts, including its draft epoch. */
  captureAttachment?: () => (attachment: InputAttachment) => boolean;
  /** Review's Commit button: opens the Commit dialog for this project. */
  onCommit?: (projectId: string) => void;
  /** Puts a request in the composer for the person to read and send; never sends it. */
  onAskChat?: (request: string) => void;
}

interface Selection {
  path: string;
  kind: ProjectFileKind | 'root';
}

/** Main's sentence for a checkpoint whose tree Git's garbage collection removed. */
const CHECKPOINT_GONE = 'This checkpoint is no longer available. Git has cleaned it up.';
const PREVIEW_HEIGHT_KEY = 'chat-on-steroids.file-preview-height';
const PREVIEW_MIN_HEIGHT = 140;
const GITIGNORE = '.gitignore';
const MARKDOWN_TAGS = new Set([
  'A', 'BLOCKQUOTE', 'BR', 'CODE', 'DEL', 'EM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HR', 'KBD', 'LI', 'OL', 'P', 'PRE', 'S', 'STRONG', 'TABLE', 'TBODY', 'TD', 'TFOOT',
  'TH', 'THEAD', 'TR', 'UL'
]);
const DROP_MARKDOWN_TAGS = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH', 'FORM', 'INPUT', 'BUTTON',
  'TEXTAREA', 'SELECT', 'OPTION', 'META', 'LINK', 'IMG', 'VIDEO', 'AUDIO', 'SOURCE'
]);

function parentPath(relative: string): string {
  const at = relative.lastIndexOf('/');
  return at < 0 ? '' : relative.slice(0, at);
}

function baseName(relative: string): string {
  const at = relative.lastIndexOf('/');
  return at < 0 ? relative : relative.slice(at + 1);
}

// IPC supplies fresh objects even when the file did not change. All preview fields
// are primitives, including bounded content; compare the complete projection rather
// than timestamps or encoded lengths (which can miss same-size replacements).
function samePreview(a: ProjectFilePreview | null, b: ProjectFilePreview | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a) as (keyof ProjectFilePreview)[];
  return keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key]);
}

/** "1023 B", "1.0 KB", "10 KB", "2.0 GB": a large file never reads "2048 MB". */
function humanBytes(bytes: number): string {
  return byteSize(bytes);
}

function markdownPreview(source: string): HTMLElement {
  const root = el('div', 'file-preview-markdown');
  const template = document.createElement('template');
  template.innerHTML = marked.parse(source, { async: false, gfm: true });

  sanitizeHtmlTree(template.content, {
    allowedTags: MARKDOWN_TAGS,
    dropTags: DROP_MARKDOWN_TAGS,
    safeHref: value => {
      const href = value.trim();
      return safeExternalLink(href) ? href : null;
    }
  });
  root.append(template.content);
  for (const table of root.querySelectorAll('table')) {
    const viewport = el('div', 'file-preview-markdown-table');
    viewport.tabIndex = 0;
    table.replaceWith(viewport);
    viewport.append(table);
  }
  root.addEventListener('click', event => {
    const anchor = (event.target as Element | null)?.closest?.('a[href]');
    if (!anchor || !root.contains(anchor)) return;
    const href = anchor.getAttribute('href') ?? '';
    event.preventDefault();
    if (safeExternalLink(href)) void run(window.api.openLink(href));
  });
  return root;
}

function actionButton(label: () => string, glyph: string, action: () => void | Promise<void>): HTMLButtonElement {
  const button = el('button', 'btn file-panel-action') as HTMLButtonElement;
  button.type = 'button';
  button.append(icon(glyph), el('span', '', label));
  ui(button, 'title', label);
  // The label can be hidden when the toolbar is narrow; the name stays (fitToolbarActions).
  ui(button, 'aria-label', label);
  button.addEventListener('click', () => void action());
  return button;
}

function requestEntryName(options: { title: string; initial?: string; confirm: string }): Promise<string | null> {
  return requestName({
    ...options, maxLength: 255,
    validate: value => !value || value === '.' || value === '..' || /[\\/\0]/.test(value) ? t('Use one file or folder name.') : null
  });
}

function requestFileConfirmation(options: { title: string; message: string; detail?: string; confirm: string; danger?: boolean }): Promise<boolean> {
  document.querySelector('.file-confirm-dialog')?.remove();
  const opener = document.activeElement as HTMLElement | null;
  return new Promise(resolve => {
    const box = document.createElement('dialog');
    box.className = 'file-confirm-dialog';
    const body = el('div', 'file-confirm-dialog-body');
    body.append(el('h2', '', options.title), el('p', 'file-confirm-dialog-message', options.message));
    if (options.detail) body.append(el('p', 'file-confirm-dialog-detail', options.detail));
    const actions = el('div', 'file-entry-dialog-actions');
    const cancel = el('button', 'btn', () => t('Cancel')) as HTMLButtonElement;
    cancel.type = 'button';
    const confirm = el('button', `btn btn-solid${options.danger === false ? '' : ' file-dialog-danger'}`, options.confirm) as HTMLButtonElement;
    confirm.type = 'button';
    actions.append(cancel, confirm);
    body.append(actions);
    box.append(body);
    document.body.append(box);

    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      // Closing a modal dialog hands focus back to where it was; removing it leaves focus on the page body.
      if (typeof box.close === 'function' && box.open) box.close();
      box.remove();
      if ((!document.activeElement || document.activeElement === document.body) && opener?.isConnected) opener.focus({ preventScroll: true });
      resolve(value);
    };
    cancel.addEventListener('click', () => finish(false));
    confirm.addEventListener('click', () => finish(true));
    box.addEventListener('cancel', event => { event.preventDefault(); finish(false); });

    if (typeof box.showModal === 'function') box.showModal();
    else box.setAttribute('open', '');
    confirm.focus();
  });
}

/**
 * Project-scoped file explorer. It never receives native paths; all operations name one
 * LocalProject id plus a project-relative path and main re-resolves the filesystem authority.
 */
export function createFilePanel(options: FilePanelOptions) {
  const pane = el('aside', `file-panel${options.reviewOnly ? ' review-panel' : ''}`); pane.hidden = true;
  ui(pane, 'aria-label', () => t(options.reviewOnly ? 'Review' : 'Files'));
  if (!options.mount) attachWorkPanelResize(options.host, pane);

  const refresh = el('button', 'btn btn-icon file-panel-refresh') as HTMLButtonElement;
  refresh.type = 'button'; refresh.append(icon('i-retry'));
  ui(refresh, 'title', () => t('Refresh files')); ui(refresh, 'aria-label', () => t('Refresh files'));

  const toolbar = el('div', 'file-panel-toolbar');
  const toolbarActions = el('div', 'file-panel-toolbar-actions');
  const newFile = actionButton(() => t('New file'), 'i-plus', () => createEntry('file'));
  const newFolder = actionButton(() => t('New folder'), 'i-folder', () => createEntry('directory'));
  const rename = actionButton(() => t('Rename'), 'i-pencil', renameSelection);
  const remove = actionButton(() => t('Delete'), 'i-trash', deleteSelection);
  const reveal = actionButton(() => t('Reveal'), 'i-out', revealSelection);
  const changes = actionButton(() => t('Changes'), 'i-git-diff', () => options.onOpenChanges ? options.onOpenChanges() : toggleChanges());
  changes.classList.add('file-panel-changes-toggle');
  changes.setAttribute('aria-pressed', 'false');
  const changesBadge = el('span', 'file-panel-changes-badge');
  changesBadge.hidden = true;
  changes.append(changesBadge);
  if (!options.reviewOnly) {
    toolbarActions.append(newFile, newFolder, rename, remove, reveal, changes);
    toolbar.append(toolbarActions, refresh);
  }
  // Labels that do not fit hid the last actions behind an invisible scrollbar (German: Delete,
  // Reveal and Changes). Show icons only then; each button keeps its title and accessible name.
  const fitToolbarActions = (): void => {
    toolbarActions.classList.remove('is-compact');
    toolbarActions.classList.toggle('is-compact', toolbarActions.scrollWidth > toolbarActions.clientWidth + 1);
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(fitToolbarActions).observe(toolbar);
  onLanguageChange(() => { updateChangesButton(); fitToolbarActions(); });

  const body = el('div', 'file-panel-body');
  const tree = el('div', 'file-tree'); tree.setAttribute('role', 'tree');
  const changesView = el('div', 'file-changes-view'); changesView.hidden = true;
  const changesHeader = el('div', 'file-changes-header');
  const backToFiles = el('button', 'file-changes-back') as HTMLButtonElement;
  backToFiles.type = 'button';
  const backToFilesLabel = el('span', '', () => t('Files'));
  backToFiles.append(icon('i-back'), backToFilesLabel);
  backToFiles.setAttribute('aria-label', t('Back to files'));
  backToFiles.addEventListener('click', () => {
    if (mode === 'review') {
      const returnsToFiles = reviewReturnMode === 'files';
      leaveReview();
      if (returnsToFiles) tree.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]')?.focus();
    }
    else if (gitDiffPath) closeGitDiff();
    else {
      showFiles();
      tree.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]')?.focus();
    }
  });
  const changesHeaderTitle = el('strong', 'file-changes-header-title', () => t('Working tree'));
  const changesHeaderContent = el('div', 'file-changes-header-content');
  changesHeaderContent.append(backToFiles, changesHeaderTitle);
  const branchArrow = el('span', 'file-branch-arrow'); branchArrow.append(icon('i-arrow-right'));
  const branchTrigger = el('button', 'file-branch-trigger') as HTMLButtonElement;
  branchTrigger.type = 'button';
  branchTrigger.setAttribute('aria-haspopup', 'dialog');
  branchTrigger.setAttribute('aria-expanded', 'false');
  branchTrigger.append(el('span', 'file-branch-trigger-label', () => t('Working tree')), disclosureChevron('ico'));
  const branchStats = el('span', 'file-branch-stats');
  if (options.reviewOnly) changesHeaderContent.append(branchArrow, branchTrigger, branchStats);
  changesHeader.append(changesHeaderContent);
  if (options.reviewOnly) changesHeader.append(refresh);
  const changesList = el('div', 'file-changes-list');
  changesList.setAttribute('role', 'region');
  ui(changesList, 'aria-label', () => t('Git changes'));
  const chatList = el('section', 'review-chat-edits');
  chatList.hidden = true;
  ui(chatList, 'aria-label', () => t('Recorded edits in this chat'));
  // Commit sits under the working-tree changes it commits; a branch comparison has nothing to commit.
  const commitBar = el('div', 'file-commit-bar'); commitBar.hidden = true;
  // Whether the working tree's changes can be committed from here; shown only with their list, not over a diff.
  let commitOffered = false;
  const paintCommitBar = (): void => { commitBar.hidden = !commitOffered || mode === 'review' || (mode === 'changes' && gitDiffPath !== null); };
  const commitButton = el('button', 'btn btn-solid file-commit-open', () => t('Commit…')) as HTMLButtonElement;
  commitButton.type = 'button';
  commitButton.addEventListener('click', () => { if (project) options.onCommit?.(project.id); });
  commitBar.append(commitButton);
  changesView.append(chatList, changesHeader, changesList, commitBar);
  const preview = el('section', 'file-preview'); preview.hidden = true;
  const previewResize = el('div', 'file-preview-resize');
  previewResize.tabIndex = 0;
  previewResize.setAttribute('role', 'separator');
  previewResize.setAttribute('aria-orientation', 'horizontal');
  ui(previewResize, 'aria-label', () => t('Resize file preview'));
  body.append(tree, changesView, preview);
  if (!options.reviewOnly) pane.append(toolbar);
  pane.append(body); (options.mount ?? options.host).append(pane);

  let project: LocalProject | null = null;
  let generation = 0;
  /** Latest watcher preview request; accepting a save or explicit refresh retires earlier reads. */
  let watcherReadGeneration = 0;
  /** Changes when the pane hides, its project changes or Review is left: a restore's follow-up then stops. */
  let viewEpoch = 0;
  let selection: Selection = { path: '', kind: 'root' };
  let previewPath: string | null = null;
  let previewValue: ProjectFilePreview | null = null;
  let renderedPreview: ProjectFilePreview | null = null;
  let pendingCodePreview: ProjectFilePreview | null = null;
  let codeEditor: ProjectCodeEditor | null = null;
  let codeViewer: ProjectCodeEditor | null = null;
  let diffViewer: ProjectDiffViewer | null = null;
  let pdfViewer: ProjectPdfViewer | null = null;
  let pdfAbort: AbortController | null = null;
  let pdfSurfaceRevision: string | null = null;
  let editingPath: string | null = null;
  let editorOriginalText = '';
  let editorDraft = '';
  let editorDirty = false;
  let editorExternalChange = false;
  let editorMountToken = 0;
  let viewerMountToken = 0;
  let diffMountToken = 0;
  let pdfMountToken = 0;
  let editorSaveButton: HTMLButtonElement | null = null;
  let editorDirtyBadge: HTMLElement | null = null;
  let saving = false;
  let mode: 'files' | 'changes' | 'review' = options.reviewOnly ? 'changes' : 'files';
  let reviewReturnMode: 'files' | 'changes' = 'files';
  let reviewSource: { sessionId: string; callId: string; indices: number[]; cursor: number } | null = null;
  let reviewValue: ToolEditReview | null = null;
  let chatOwner: string | null = null;
  let chatRequest = 0;
  let chatEdits: ChatEdits | null | undefined;
  let fromChat: ChatEdit | null = null;
  let reviewGeneration = 0;
  let gitSnapshot: ProjectGitSnapshot | null = null;
  let selectedBaseRef: string | null = null;
  let restoring = false;
  const branchPopup = createSearchPopup({
    trigger: () => branchTrigger, className: 'file-branch',
    label: () => t('Compare branches'), placeholder: () => t('Search branches…'), empty: () => t('No branches found'),
    choices: () => [
      ...[{ ref: '', label: t('Working tree') }, ...(gitSnapshot?.branches ?? [])],
      ...(gitSnapshot?.checkpoints ?? []).map(entry => ({ ref: entry.ref, label: checkpointLabel(entry.ref), gone: entry.available === false }))
    ].map(choice => ({
      label: choice.label, selected: choice.ref === (selectedBaseRef ?? ''),
      ...(choice.ref.startsWith('refs/remotes/') ? { title: t('Locally cached remote branch; no automatic fetch') } : {}),
      // Checkpoints are temporary: one Git has cleaned up says so, and opening it explains why.
      ...(choice.ref.startsWith(CHECKPOINT_REF_PREFIX) ? { hint: 'gone' in choice && choice.gone ? t('Cleaned up') : t('Checkpoints') } : {}),
      pick: () => {
        if (selectedBaseRef === (choice.ref || null)) return;
        selectedBaseRef = choice.ref || null;
        gitDiffGeneration++; gitDiffPath = null; gitDiffValue = null;
        gitSnapshot = null;
        destroyDiffViewer(); render();
        void reconcileGitChanges();
      }
    })),
    notes: () => gitSnapshot?.branchesTruncated ? [t('More branches exist than can be shown.')] : []
  });
  let gitLoading = false;
  let gitGeneration = 0;
  let gitDiffGeneration = 0;
  let gitDiffPath: string | null = null;
  let gitDiffValue: ProjectGitDiff | null = null;
  let renderedGitDiffRevision: string | null = null;
  let conflictThreeWay = true;
  let gitReconcileTimer: number | null = null;
  const retainedDrafts = new Map<string, { preview: ProjectFilePreview & { text: string }; text: string }>();
  let expanded = new Set<string>(['']);
  const listings = new Map<string, ProjectDirectoryListing>();
  let watchSignature = '';
  let previewHeight: number | null = null;
  try {
    const saved = Number(window.localStorage.getItem(PREVIEW_HEIGHT_KEY));
    if (Number.isFinite(saved) && saved >= PREVIEW_MIN_HEIGHT) previewHeight = saved;
  } catch { /* Layout persistence is optional. */ }

  function previewMaximum(): number {
    const height = body.getBoundingClientRect().height || body.clientHeight || 400;
    return Math.max(PREVIEW_MIN_HEIGHT, height - 36);
  }

  function currentPreviewHeight(): number {
    if (previewHeight !== null) return previewHeight;
    const measured = preview.getBoundingClientRect().height;
    if (measured > 0) return measured;
    const height = body.getBoundingClientRect().height || body.clientHeight || 400;
    return Math.max(PREVIEW_MIN_HEIGHT, height * 0.52);
  }

  function setPreviewHeight(height: number, persist = false): void {
    previewHeight = Math.round(Math.max(PREVIEW_MIN_HEIGHT, Math.min(previewMaximum(), height)));
    preview.style.height = `${previewHeight}px`;
    previewResize.setAttribute('aria-valuemin', String(PREVIEW_MIN_HEIGHT));
    previewResize.setAttribute('aria-valuemax', String(Math.round(previewMaximum())));
    previewResize.setAttribute('aria-valuenow', String(previewHeight));
    if (persist) {
      try { window.localStorage.setItem(PREVIEW_HEIGHT_KEY, String(previewHeight)); } catch { /* optional */ }
    }
  }

  function resetPreviewHeight(): void {
    previewHeight = null;
    preview.style.removeProperty('height');
    try { window.localStorage.removeItem(PREVIEW_HEIGHT_KEY); } catch { /* optional */ }
    const bodyHeight = body.getBoundingClientRect().height || body.clientHeight || 400;
    const fallback = Math.round(Math.max(PREVIEW_MIN_HEIGHT, Math.min(previewMaximum(), bodyHeight * 0.52)));
    previewResize.setAttribute('aria-valuemin', String(PREVIEW_MIN_HEIGHT));
    previewResize.setAttribute('aria-valuemax', String(Math.round(previewMaximum())));
    previewResize.setAttribute('aria-valuenow', String(fallback));
  }

  function replacePreview(...nodes: Node[]): void {
    renderedPreview = null;
    preview.replaceChildren(previewResize, ...nodes);
  }

  function destroyCodeEditor(): void {
    editorMountToken++;
    codeEditor?.destroy();
    codeEditor = null;
    editorSaveButton = null;
    editorDirtyBadge = null;
    preview.classList.remove('is-editing');
  }

  function destroyCodeViewer(): void {
    pendingCodePreview = null;
    renderedPreview = null;
    viewerMountToken++;
    codeViewer?.destroy();
    codeViewer = null;
  }

  function destroyDiffViewer(): void {
    renderedGitDiffRevision = null;
    diffMountToken++;
    diffViewer?.destroy();
    diffViewer = null;
  }

  function destroyPdfViewer(): void {
    renderedPreview = null;
    pdfMountToken++;
    pdfAbort?.abort(); pdfAbort = null;
    pdfViewer?.destroy();
    pdfViewer = null;
    pdfSurfaceRevision = null;
  }

  function pdfPreviewRevision(value: ProjectFilePreview): string | null {
    return value.pdfDataBase64
      ? `${value.path}\0${value.modifiedAt}\0${value.bytes}\0${value.pdfDataBase64.length}`
      : null;
  }

  function clearEditorState(): void {
    destroyCodeEditor();
    editingPath = null;
    editorOriginalText = '';
    editorDraft = '';
    editorDirty = false;
    editorExternalChange = false;
  }

  function updateEditorDirtyState(): void {
    if (editorSaveButton) editorSaveButton.disabled = !editorDirty || saving || !previewValue || !editablePreview(previewValue);
    if (editorDirtyBadge) {
      editorDirtyBadge.hidden = !editorDirty;
      editorDirtyBadge.classList.toggle('is-conflict', editorExternalChange);
      ui(editorDirtyBadge, 'title', () => editorDirty
        ? editorExternalChange ? t('Unsaved changes · file changed on disk') : t('Unsaved changes')
        : '');
    }
  }

  function markEditorExternalChange(): void {
    if (editorExternalChange) return;
    editorExternalChange = true;
    updateEditorDirtyState();
    toast(t('This file changed on disk while you were editing it. Your unsaved edits were kept.'));
  }

  function textPreview(value: ProjectFilePreview): value is ProjectFilePreview & { text: string } {
    return !value.binary && value.text !== null && !value.truncated;
  }

  function editablePreview(value: ProjectFilePreview): value is ProjectFilePreview & { text: string; revision: string } {
    return !project?.remote && textPreview(value) && typeof value.revision === 'string';
  }

  async function leaveEditorIfNeeded(): Promise<boolean> {
    if (!editingPath) return true;
    const token = editorMountToken, owner = project?.id;
    if (editorDirty) {
      const discard = await requestFileConfirmation({
        title: t('Discard changes?'),
        message: t('Your edits to “{0}” have not been saved.', [baseName(editingPath)]),
        detail: t('Discard these edits and continue?'),
        confirm: t('Discard')
      });
      if (!discard || token !== editorMountToken || owner !== project?.id) return false;
    }
    if (owner) retainedDrafts.delete(owner);
    clearEditorState();
    return true;
  }

  let previewDrag: { id: number; y: number; height: number } | null = null;
  previewResize.addEventListener('pointerdown', event => {
    if (event.button !== 0 || previewDrag) return;
    previewResize.setPointerCapture(event.pointerId);
    previewDrag = { id: event.pointerId, y: event.clientY, height: currentPreviewHeight() };
    pane.classList.add('is-resizing-file-preview');
    event.preventDefault();
  });
  previewResize.addEventListener('pointermove', event => {
    if (previewDrag?.id !== event.pointerId) return;
    setPreviewHeight(previewDrag.height + previewDrag.y - event.clientY);
  });
  const finishPreviewResize = (event: PointerEvent): void => {
    if (previewDrag?.id !== event.pointerId) return;
    previewDrag = null;
    pane.classList.remove('is-resizing-file-preview');
    if (previewResize.hasPointerCapture(event.pointerId)) previewResize.releasePointerCapture(event.pointerId);
    setPreviewHeight(currentPreviewHeight(), true);
  };
  previewResize.addEventListener('pointerup', finishPreviewResize);
  previewResize.addEventListener('pointercancel', finishPreviewResize);
  previewResize.addEventListener('lostpointercapture', finishPreviewResize);
  previewResize.addEventListener('dblclick', resetPreviewHeight);
  previewResize.addEventListener('keydown', event => {
    const height = currentPreviewHeight();
    if (event.key === 'ArrowUp') setPreviewHeight(height + 20, true);
    else if (event.key === 'ArrowDown') setPreviewHeight(height - 20, true);
    else if (event.key === 'Home') setPreviewHeight(PREVIEW_MIN_HEIGHT, true);
    else if (event.key === 'End') setPreviewHeight(previewMaximum(), true);
    else return;
    event.preventDefault();
  });
  const clampPreviewHeight = () => { if (previewHeight !== null) setPreviewHeight(previewHeight); };
  if (typeof ResizeObserver === 'function') new ResizeObserver(clampPreviewHeight).observe(body);
  window.addEventListener('resize', clampPreviewHeight);
  resetPreviewHeight();

  function hide(): void {
    closeBranchMenu();
    generation++; viewEpoch++; chatRequest++;
    if (gitReconcileTimer !== null) window.clearTimeout(gitReconcileTimer);
    gitReconcileTimer = null;
    destroyPdfViewer();
    destroyDiffViewer();
    pane.hidden = true;
    if (fromChat && !reviewValue) leaveReview();
    if (!options.mount) options.host.classList.remove('has-file-panel');
    options.toggle?.setAttribute('aria-expanded', 'false');
    syncWatches();
  }

  async function show(reconcile = true): Promise<void> {
    if (!project) return;
    options.onShow?.();
    pane.hidden = false;
    if (!options.mount) options.host.classList.add('has-file-panel');
    options.toggle?.setAttribute('aria-expanded', 'true');
    if (mode === 'files' && !listings.has('')) await loadDirectory('');
    else render();
    if (reconcile) {
      void reconcileGitChanges();
      void loadChatEdits();
    }
    const draft = project && retainedDrafts.get(project.id);
    if (mode === 'files' && draft && !editingPath) {
      selection = { path: draft.preview.path, kind: 'file' };
      previewPath = draft.preview.path; previewValue = draft.preview;
      await startEditing(draft.preview, draft.text);
    }
  }

  function actionSelection(): Selection {
    return mode === 'files' ? selection : { path: '', kind: 'root' };
  }

  function actionTargetStillCurrent(target: Selection): boolean {
    if (mode !== 'files') return false;
    const current = actionSelection();
    return current.path === target.path && current.kind === target.kind;
  }

  function selectedDirectory(): string {
    const target = actionSelection();
    return target.kind === 'directory' || target.kind === 'root' ? target.path : parentPath(target.path);
  }

  function updateActions(): void {
    const target = actionSelection();
    const inFiles = mode === 'files';
    // A project on a server (#1469) is browsed and previewed here; v1 changes its files only
    // through ChatGPT's tools, so actions that could only fail there are not offered.
    const onServer = Boolean(project?.remote);
    for (const button of [newFile, newFolder, rename, remove, reveal]) button.hidden = onServer;
    const mutable = inFiles && Boolean(project) && target.path !== '' &&
      (target.kind === 'file' || target.kind === 'directory');
    rename.disabled = !mutable;
    remove.disabled = !mutable;
    reveal.disabled = !inFiles || !project;
    newFile.disabled = !inFiles || !project || (target.kind !== 'root' && target.kind !== 'directory' && target.kind !== 'file');
    newFolder.disabled = newFile.disabled;
  }

  async function loadDirectory(relative: string, expectedGeneration = generation): Promise<void> {
    const current = project;
    if (!current) return;
    const listing = await run(window.api.listProjectFiles(current.id, relative));
    if (!listing || expectedGeneration !== generation || project?.id !== current.id) return;
    listings.set(relative, listing);
    render();
  }

  function forgetDirectory(relative: string): void {
    for (const key of listings.keys()) if (key === relative || key.startsWith(`${relative}/`)) listings.delete(key);
    for (const key of expanded) if (key === relative || key.startsWith(`${relative}/`)) expanded.delete(key);
  }

  async function toggleDirectory(entry: ProjectFileEntry): Promise<void> {
    if (editingPath && !(await leaveEditorIfNeeded())) return;
    selection = { path: entry.path, kind: 'directory' };
    previewPath = null; previewValue = null;
    if (expanded.has(entry.path)) {
      forgetDirectory(entry.path);
      render();
      return;
    }
    if (expanded.size >= 128) { toast(t('Collapse a folder before expanding more folders.')); return; }
    expanded.add(entry.path);
    render();
    if (!listings.has(entry.path)) await loadDirectory(entry.path);
  }

  async function selectFile(entry: ProjectFileEntry): Promise<void> {
    if (entry.path === editingPath) return;
    if (editingPath) {
      if (!(await leaveEditorIfNeeded())) return;
      renderPreview();
    }
    if (entry.kind !== 'file' || !project) {
      selection = { path: entry.path, kind: entry.kind };
      previewPath = null; previewValue = null; render(); return;
    }
    const request = ++generation;
    const current = project;
    const previousSelection = selection;
    // Keep the last accepted file visible until the replacement is available. No
    // intermediate empty/loading panel, and no old response after newer navigation.
    const value = await run(window.api.previewProjectFile(current.id, entry.path));
    if (!value || request !== generation || project?.id !== current.id || selection !== previousSelection || editingPath) return;
    selection = { path: entry.path, kind: entry.kind };
    previewValue = value; previewPath = entry.path;
    render();
  }

  function gitStatusLabel(status: ProjectGitStatus): string {
    if (status === 'C') return t('Conflict');
    if (status === 'U') return t('Untracked');
    if (status === 'A') return t('Added');
    if (status === 'D') return t('Deleted');
    if (status === 'R') return t('Renamed');
    return t('Modified');
  }

  function treeGitStatus(relative: string): ProjectGitChange | undefined {
    if (gitSnapshot?.state !== 'ready') return undefined;
    return gitSnapshot.changes.find(change => change.path === relative && change.status !== 'D');
  }

  function changedDirectoryCounts(): Map<string, { count: number; statuses: Set<ProjectGitStatus> }> {
    const counts = new Map<string, { count: number; statuses: Set<ProjectGitStatus> }>();
    if (gitSnapshot?.state !== 'ready') return counts;
    for (const change of gitSnapshot.changes) {
      const visited = new Set<string>();
      for (const changedPath of [change.path, change.previousPath]) {
        if (!changedPath) continue;
        let directory = parentPath(changedPath);
        while (directory) {
          if (!visited.has(directory)) {
            const summary = counts.get(directory) ?? { count: 0, statuses: new Set<ProjectGitStatus>() };
            summary.count++;
            summary.statuses.add(change.status);
            counts.set(directory, summary);
            visited.add(directory);
          }
          directory = parentPath(directory);
        }
      }
    }
    return counts;
  }

  function folderGitLabel(count: number): string {
    return t('Git changes in this folder: {0}', [count]);
  }

  function folderGitStatus(statuses: ReadonlySet<ProjectGitStatus>): ProjectGitStatus {
    // A folder holding a conflict says so, whatever else changed in it.
    if (statuses.has('C')) return 'C';
    return statuses.size === 1 ? [...statuses][0]! : 'M';
  }

  function treeRow(entry: ProjectFileEntry, depth: number, directoryCounts: ReturnType<typeof changedDirectoryCounts>): HTMLElement {
    const row = el('button', `file-tree-row${selection.path === entry.path ? ' is-selected' : ''}`) as HTMLButtonElement;
    row.type = 'button'; row.dataset.path = entry.path; row.dataset.kind = entry.kind;
    row.style.setProperty('--file-depth', String(depth));
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-level', String(depth + 2));
    row.setAttribute('aria-selected', String(selection.path === entry.path));
    row.tabIndex = selection.path === entry.path ? 0 : -1;
    if (entry.kind === 'directory') row.setAttribute('aria-expanded', String(expanded.has(entry.path)));
    const disclosure = el('span', `file-tree-disclosure${entry.kind === 'directory' && expanded.has(entry.path) ? ' is-open' : ''}`);
    disclosure.setAttribute('aria-hidden', 'true');
    row.append(disclosure, icon(entry.kind === 'directory' ? 'i-folder' : entry.kind === 'file' ? 'i-file' : 'i-ban', 'ico file-tree-icon'));
    row.append(filePathLabel('span', 'file-tree-name', entry.name));
    const gitChange = entry.kind === 'file' ? treeGitStatus(entry.path) : undefined;
    const descendants = entry.kind === 'directory' ? directoryCounts.get(entry.path) : undefined;
    if (gitChange || descendants) {
      const status = gitChange?.status ?? folderGitStatus(descendants!.statuses);
      const marker = el('span', `file-tree-git-status is-${status.toLowerCase()}${descendants ? ' is-directory' : ''}`, status);
      marker.setAttribute('role', 'img');
      const label = gitChange ? gitStatusLabel(gitChange.status) : folderGitLabel(descendants!.count);
      marker.title = label;
      marker.setAttribute('aria-label', label);
      row.append(marker);
    }
    if (entry.kind === 'file' && entry.bytes !== null) row.append(el('span', 'file-tree-size', humanBytes(entry.bytes)));
    row.title = entry.path;
    row.addEventListener('click', () => void (entry.kind === 'directory' ? toggleDirectory(entry) : selectFile(entry)));
    return row;
  }

  function appendDirectory(target: DocumentFragment | HTMLElement, relative: string, depth: number, directoryCounts: ReturnType<typeof changedDirectoryCounts>): void {
    const listing = listings.get(relative);
    if (!listing) {
      if (expanded.has(relative)) target.append(el('div', 'file-tree-status', () => t('Loading…')));
      return;
    }
    for (const entry of listing.entries) {
      target.append(treeRow(entry, depth, directoryCounts));
      if (entry.kind === 'directory' && expanded.has(entry.path)) appendDirectory(target, entry.path, depth + 1, directoryCounts);
    }
    if (listing.truncated) target.append(el('div', 'file-tree-status', () => t('This folder has more items than the explorer can show at once.')));
  }

  function renderTree(): void {
    const focused = tree.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.path : undefined;
    tree.replaceChildren();
    if (!project) {
      tree.append(el('p', 'meta', () => t('Files is available only for chats in a local project.')));
      return;
    }
    const root = el('button', `file-tree-root${selection.path === '' ? ' is-selected' : ''}`) as HTMLButtonElement;
    root.type = 'button'; root.setAttribute('role', 'treeitem'); root.setAttribute('aria-expanded', 'true');
    root.dataset.path = ''; root.dataset.kind = 'root';
    root.setAttribute('aria-level', '1'); root.setAttribute('aria-selected', String(selection.path === ''));
    root.tabIndex = selection.path === '' ? 0 : -1;
    root.append(icon('i-folder', 'ico file-tree-icon'), el('strong', 'file-tree-name', project.name));
    const directoryCounts = changedDirectoryCounts();
    if (gitSnapshot?.state === 'ready' && gitSnapshot.changes.length) {
      const status = folderGitStatus(new Set(gitSnapshot.changes.map(change => change.status)));
      const marker = el('span', `file-tree-git-status is-${status.toLowerCase()} is-directory`, status);
      const label = folderGitLabel(gitSnapshot.changes.length);
      marker.setAttribute('role', 'img'); marker.setAttribute('aria-label', label); marker.title = label;
      root.append(marker);
    }
    root.title = project.path;
    root.onclick = () => void (async () => {
      if (editingPath && !(await leaveEditorIfNeeded())) return;
      selection = { path: '', kind: 'root' }; previewPath = null; previewValue = null; render();
    })();
    tree.append(root);
    const fragment = document.createDocumentFragment(); appendDirectory(fragment, '', 0, directoryCounts); tree.append(fragment);
    const rows = [...tree.querySelectorAll<HTMLButtonElement>('[role="treeitem"]')];
    if (!rows.some(row => row.tabIndex === 0)) root.tabIndex = 0;
    if (focused !== undefined) {
      let path = focused;
      while (!rows.some(row => row.dataset.path === path) && path) path = parentPath(path);
      rows.find(row => row.dataset.path === path)?.focus({ preventScroll: true });
    }
  }

  tree.addEventListener('focusin', event => {
    const row = (event.target as HTMLElement).closest<HTMLButtonElement>('[role="treeitem"]');
    if (!row) return;
    for (const item of tree.querySelectorAll<HTMLButtonElement>('[role="treeitem"]')) item.tabIndex = item === row ? 0 : -1;
  });
  tree.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const rows = [...tree.querySelectorAll<HTMLButtonElement>('[role="treeitem"]')];
    const row = (event.target as HTMLElement).closest<HTMLButtonElement>('[role="treeitem"]');
    if (!row) return;
    const index = rows.indexOf(row);
    let next: HTMLButtonElement | undefined;
    if (event.key === 'ArrowDown') next = rows[Math.min(index + 1, rows.length - 1)];
    else if (event.key === 'ArrowUp') next = rows[Math.max(0, index - 1)];
    else if (event.key === 'Home') next = rows[0];
    else if (event.key === 'End') next = rows.at(-1);
    else if (event.key === 'ArrowRight') {
      if (row.getAttribute('aria-expanded') === 'false') row.click();
      else if (row.hasAttribute('aria-expanded')) next = rows[index + 1];
    } else if (event.key === 'ArrowLeft') {
      if (row.dataset.kind === 'directory' && row.getAttribute('aria-expanded') === 'true') row.click();
      else next = rows.find(item => item.dataset.path === parentPath(row.dataset.path ?? ''));
    } else return;
    event.preventDefault();
    next?.focus();
  });

  async function closePreview(): Promise<void> {
    if (editingPath && !(await leaveEditorIfNeeded())) return;
    generation++;
    previewPath = null;
    previewValue = null;
    renderPreview();
  }

  function previewCloseButton(): HTMLButtonElement {
    const button = actionButton(() => t('Close preview'), 'i-x', closePreview);
    button.classList.add('file-preview-close');
    return button;
  }

  function previewTreeButton(): HTMLButtonElement {
    const button = actionButton(() => t('Files'), 'i-folder', () => {
      body.classList.toggle('is-reading');
      button.setAttribute('aria-pressed', String(!body.classList.contains('is-reading')));
    });
    button.classList.add('file-preview-toggle-tree');
    button.setAttribute('aria-pressed', String(!body.classList.contains('is-reading')));
    return button;
  }

  function viewerHeader(value: ProjectFilePreview): HTMLElement {
    const head = el('div', 'file-preview-head');
    const nameWrap = el('div', 'file-preview-title');
    const name = filePathLabel('strong', '', value.name); name.title = value.path;
    nameWrap.append(name);
    const actions = el('div', 'file-preview-actions');
    actions.append(previewTreeButton());
    if (editablePreview(value)) {
      actions.append(actionButton(() => t('Edit'), 'i-pencil', () => startEditing(value)));
    }
    const attach = actionButton(() => t('Attach'), 'i-plus', async () => {
      const expected = generation, current = project;
      if (!current) return;
      const deliver: ((attachment: InputAttachment) => unknown) | undefined = options.captureAttachment?.() ?? options.onAttach;
      const attachment = await run(window.api.attachProjectFile(current.id, value.path));
      if (!attachment || expected !== generation || project?.id !== current.id) return;
      if (deliver?.(attachment) !== false) toast(t('{0} attached', [attachment.name]));
    });
    const copy = actionButton(() => t('Copy path'), 'i-copy', async () => {
      if (await run(window.api.writeClipboard(value.path))) toast(t('Path copied'));
    });
    actions.append(attach, copy, previewCloseButton());
    head.append(nameWrap, actions);
    return head;
  }

  async function stopEditing(): Promise<void> {
    if (!(await leaveEditorIfNeeded())) return;
    renderPreview();
  }

  async function saveEditing(): Promise<void> {
    const current = project;
    const value = previewValue;
    if (saving || !current || !value || editingPath !== value.path || !editablePreview(value) || !editorDirty) return;
    const draft = codeEditor?.getValue() ?? editorDraft;
    const token = editorMountToken;
    saving = true; updateEditorDirtyState();
    try {
      const saved = await run(window.api.saveProjectFile(current.id, value.path, draft, value.modifiedAt, value.bytes, value.revision));
      if (!saved) return;
      // With no readback, this is only the acknowledged editor baseline, not a fresh disk
      // snapshot. Invalidate the old token; keep any newer draft until an explicit refresh.
      const next = saved.preview ?? { ...value, text: draft, bytes: new TextEncoder().encode(draft).length,
        modifiedAt: '', revision: undefined };
      const retained = retainedDrafts.get(current.id);
      const retainedMatches = retained?.preview.path === value.path && retained.preview.revision === value.revision;
      if (retained && retainedMatches && textPreview(next)) {
        if (retained.text === draft) retainedDrafts.delete(current.id);
        else retained.preview = next;
      }
      // A retained draft may already have been remounted after A → B → A. Its exact old
      // revision proves receipt ownership; a discarded/replaced draft has no such proof.
      if ((token !== editorMountToken && !retainedMatches) || project?.id !== current.id ||
          previewPath !== value.path || editingPath !== value.path || previewValue?.revision !== value.revision) return;
      retainedDrafts.delete(current.id);
      watcherReadGeneration++;
      previewValue = next;
      editorOriginalText = next.text ?? draft;
      editorDraft = codeEditor?.getValue() ?? editorDraft;
      editorDirty = editorDraft !== editorOriginalText;
      editorExternalChange = false;
      if (!saved.preview) await startEditing(next, editorDraft);
      else if (!editorDirty) clearEditorState();
      toast(saved.preview ? t('Saved {0}', [value.name]) : t('Saved {0}. Refresh the file before saving again.', [value.name]));
      renderPreview();
      await reloadDirectory(parentPath(value.path));
      await reconcileGitChanges(true);
    } finally {
      saving = false;
      updateEditorDirtyState();
    }
  }

  async function refreshSavedEditor(): Promise<void> {
    const current = project, value = previewValue, token = editorMountToken;
    if (saving || !current || !value || value.revision || editingPath !== value.path) return;
    saving = true; updateEditorDirtyState();
    try {
      const fresh = await run(window.api.previewProjectFile(current.id, value.path));
      if (!fresh || token !== editorMountToken || project?.id !== current.id || previewPath !== value.path) return;
      // A new token can authorize the draft only when disk still contains the saved baseline.
      if (!editablePreview(fresh) || fresh.text !== value.text) { markEditorExternalChange(); return; }
      const draft = codeEditor?.getValue() ?? editorDraft;
      watcherReadGeneration++;
      previewValue = fresh;
      retainedDrafts.delete(current.id);
      await startEditing(fresh, draft);
    } finally {
      saving = false; updateEditorDirtyState();
    }
  }

  async function startEditing(value: ProjectFilePreview, draft = value.text ?? ''): Promise<void> {
    if (project?.remote || !textPreview(value) || previewPath !== value.path || selection.path !== value.path) return;
    if (!project || (!retainedDrafts.has(project.id) && retainedDrafts.size >= 8)) {
      toast(t('Save or discard an existing project draft before editing another project.')); return;
    }
    destroyCodeViewer();
    clearEditorState();
    editingPath = value.path;
    editorOriginalText = value.text;
    editorDraft = draft;
    editorDirty = draft !== value.text;
    editorExternalChange = false;
    preview.classList.add('is-editing');
    preview.hidden = false;

    const head = el('div', 'file-preview-head');
    const titleWrap = el('div', 'file-preview-title');
    const name = filePathLabel('strong', '', value.name); name.title = value.path;
    const dirty = el('span', 'file-editor-dirty', '●'); dirty.hidden = true;
    ui(dirty, 'aria-label', () => t('Unsaved changes'));
    editorDirtyBadge = dirty;
    titleWrap.append(name, dirty);
    const actions = el('div', 'file-preview-actions');
    const save = actionButton(() => t('Save'), 'i-check', saveEditing);
    save.classList.add('file-editor-save');
    save.disabled = true;
    editorSaveButton = save;
    const view = actionButton(() => t('View'), 'i-eye', stopEditing);
    actions.append(save, view, previewTreeButton(), previewCloseButton());
    if (!value.revision) {
      const refresh = actionButton(() => t('Refresh files'), 'i-retry', refreshSavedEditor);
      refresh.classList.add('file-editor-refresh');
      actions.prepend(refresh);
    }
    head.append(titleWrap, actions);

    const languageLabel = el('span', 'file-editor-language', () => t('Detecting language…'));
    const meta = el('div', 'file-preview-meta file-editor-meta');
    const detail = el('span');
    detail.append(filePathLabel('bdi', '', value.path), ` · ${humanBytes(value.bytes)}`);
    meta.append(detail, languageLabel);
    const editorHost = el('div', 'file-code-editor-host');
    replacePreview(head, meta, editorHost);

    const token = ++editorMountToken;
    const module = await import('./file-code-editor.js');
    if (token !== editorMountToken || editingPath !== value.path || previewPath !== value.path) return;
    const created = await module.createProjectCodeEditor({
      parent: editorHost,
      filename: value.name,
      text: draft,
      onChange: draft => {
        if (editingPath !== value.path) return;
        editorDraft = draft;
        editorDirty = draft !== editorOriginalText;
        updateEditorDirtyState();
      }
    });
    if (token !== editorMountToken || editingPath !== value.path || previewPath !== value.path) {
      created.destroy();
      return;
    }
    codeEditor = created;
    languageLabel.textContent = created.language;
    updateEditorDirtyState();
    created.focus();
  }

  async function mountCodeViewer(value: ProjectFilePreview & { text: string }, host: HTMLElement, languageLabel: HTMLElement, publish: () => void): Promise<void> {
    const token = ++viewerMountToken;
    pendingCodePreview = value;
    const module = await import('./file-code-editor.js');
    if (token !== viewerMountToken || editingPath || previewPath !== value.path || selection.path !== value.path) return;
    const created = await module.createProjectCodeEditor({
      parent: host,
      filename: value.name,
      text: value.text,
      readOnly: true
    });
    if (token !== viewerMountToken || editingPath || previewPath !== value.path || selection.path !== value.path) {
      created.destroy();
      return;
    }
    languageLabel.textContent = created.language;
    publish();
    codeViewer = created;
  }

  async function mountPdfViewer(value: ProjectFilePreview & { pdfDataBase64: string }, host: HTMLElement, revision: string): Promise<void> {
    const token = ++pdfMountToken;
    const controller = new AbortController(); pdfAbort = controller;
    const module = await import('./file-pdf-viewer.js');
    if (token !== pdfMountToken || pdfSurfaceRevision !== revision || editingPath || previewPath !== value.path || selection.path !== value.path) return;
    const created = await module.createProjectPdfViewer({
      parent: host,
      filename: value.name,
      dataBase64: value.pdfDataBase64,
      signal: controller.signal
    });
    if (token !== pdfMountToken || pdfSurfaceRevision !== revision || editingPath || previewPath !== value.path || selection.path !== value.path) {
      created.destroy();
      return;
    }
    pdfViewer = created;
  }

  function renderPreview(): void {
    if (editingPath && editingPath === previewPath && selection.path === previewPath) return;
    // Routine session paints and unrelated directory events do not own the viewer's
    // lifetime. Keep its DOM, scroll, selection and in-flight language/PDF loader.
    if (renderedPreview && previewPath === selection.path && samePreview(renderedPreview, previewValue)) {
      preview.hidden = false;
      return;
    }
    if (!previewPath || !previewValue || selection.path !== previewPath) {
      destroyCodeViewer();
      destroyPdfViewer();
      body.classList.remove('is-reading');
      preview.classList.remove('is-editing');
      preview.hidden = true; replacePreview(); return;
    }
    if (pendingCodePreview && samePreview(pendingCodePreview, previewValue)) return;
    const value = previewValue;
    const head = viewerHeader(value);
    const meta = el('div', 'file-preview-meta');
    const detail = el('span');
    detail.append(filePathLabel('bdi', '', value.path), el('span', '', () => ` · ${humanBytes(value.bytes)}${value.modifiedAt ? ` · ${new Date(value.modifiedAt).toLocaleString(currentLanguage())}` : ''}`));
    meta.append(detail);
    let content: HTMLElement;
    let viewerHost: HTMLElement | null = null;
    let languageLabel: HTMLElement | null = null;
    let pdfHost: HTMLElement | null = null;
    let surfaceClass: string | null = null;
    if (value.imageDataUrl && value.imageMimeType) {
      const wrap = el('div', 'file-preview-image-wrap');
      const image = document.createElement('img');
      image.className = 'file-preview-image';
      image.src = value.imageDataUrl;
      image.alt = value.name;
      image.decoding = 'async';
      wrap.append(image);
      content = wrap;
    } else if (value.pdfDataBase64) {
      pdfHost = el('div', 'file-pdf-viewer-host');
      surfaceClass = 'has-pdf-viewer';
      content = pdfHost;
    } else if (value.binary) {
      content = el('p', 'file-preview-empty', () => value.note ? t(value.note) : t('Binary file · preview unavailable'));
    } else if (value.text === null) {
      content = el('p', 'file-preview-empty', () => value.note ? t(value.note) : t('Preview unavailable'));
    } else if (/\.(?:md|markdown)$/i.test(value.name)) {
      content = markdownPreview(value.text);
    } else {
      meta.classList.add('file-editor-meta');
      languageLabel = el('span', 'file-editor-language', () => t('Detecting language…'));
      meta.append(languageLabel);
      viewerHost = el('div', 'file-code-editor-host file-code-viewer-host');
      surfaceClass = 'has-code-viewer';
      content = viewerHost;
    }
    const publish = (): void => {
      destroyCodeViewer(); destroyPdfViewer();
      preview.classList.remove('is-editing', 'has-code-viewer', 'has-pdf-viewer');
      if (surfaceClass) preview.classList.add(surfaceClass);
      replacePreview(head, meta, content);
      renderedPreview = value;
      if (value.truncated) preview.append(el('div', 'file-preview-truncated', () => t('Preview truncated.')));
      preview.hidden = false;
    };
    if (viewerHost && languageLabel && value.text !== null) {
      void mountCodeViewer(value as ProjectFilePreview & { text: string }, viewerHost, languageLabel, publish);
      return;
    }
    publish();
    if (pdfHost && value.pdfDataBase64) {
      const revision = pdfPreviewRevision(value)!;
      pdfSurfaceRevision = revision;
      void mountPdfViewer(value as ProjectFilePreview & { pdfDataBase64: string }, pdfHost, revision);
    }
  }

  function updateChangesButton(): void {
    const count = gitSnapshot?.state === 'ready' ? gitSnapshot.changes.length : 0;
    changesBadge.textContent = String(count);
    changesBadge.hidden = count === 0;
    changes.classList.toggle('is-active', mode === 'changes');
    changes.setAttribute('aria-pressed', String(mode === 'changes'));
    const label = count > 0 ? t('Changes ({0})', [count]) : t('Changes');
    changes.title = label;
    changes.setAttribute('aria-label', label);
    fitToolbarActions();
  }

  function checkpointLabel(ref: string): string {
    const entry = gitSnapshot?.checkpoints?.find(choice => choice.ref === ref);
    if (!entry) return t('Checkpoint');
    const when = new Date(entry.createdAt).toLocaleString(currentLanguage(), { dateStyle: 'short', timeStyle: 'short' });
    const beforeRestore = entry.reason === 'restore';
    return t(beforeRestore ? 'Before restore · {0}' : 'Before turn · {0}', [when]);
  }

  async function restoreFromCheckpoint(paths: string[] | null): Promise<void> {
    const current = project, snapshot = gitSnapshot, ref = selectedBaseRef, epoch = viewEpoch, view = mode;
    if (!current || !ref || snapshot?.state !== 'ready' || !snapshot.comparison?.checkpoint || restoring) return;
    // The same project, pane and view as when the restore started (an A→B→A switch or a hide in between ends it).
    const sameView = () => project?.id === current.id && viewEpoch === epoch && mode === view && !pane.hidden;
    restoring = true;
    try {
      const result = await run(window.api.restoreCheckpoint(current.id, ref.slice(CHECKPOINT_REF_PREFIX.length), paths, snapshot.revision));
      if (result) {
        const conflicts = result.skipped.filter(item => item.reason === 'conflict').length;
        const messages: string[] = [];
        if (result.confirmed) messages.push(t('Restored {0} of {1} files', [result.restored.length, result.restored.length + result.skipped.length]));
        if (conflicts) messages.push(t('Skipped {0} paths because files and folders share a name', [conflicts]));
        if (messages.length) toast(messages.join(' · '));
      }
    } finally {
      restoring = false;
    }
    if (!sameView()) return;
    await reconcileGitChanges(true);
    // The refresh removes the Restore button that had the keyboard: continue where Add to .gitignore does.
    if (!sameView() || (document.activeElement && document.activeElement !== document.body)) return;
    (options.reviewOnly ? refresh : backToFiles).focus({ preventScroll: true });
  }

  function changeStats(change: ProjectGitChange): HTMLElement {
    const stats = el('span', 'file-change-stats');
    if (change.status === 'U') {
      stats.title = t('All lines in this untracked file');
      stats.append(el('span', 'is-muted', change.binary ? t('Binary') :
        change.additions === null ? '—' : tn('{0} line', '{0} lines', change.additions)));
      return stats;
    }
    stats.title = gitSnapshot?.comparison ? t('Changes from comparison base') : t('Changes since HEAD');
    if (change.additions !== null) stats.append(el('span', 'is-added', `+${change.additions}`));
    if (change.deletions !== null) stats.append(el('span', 'is-deleted', `−${change.deletions}`));
    if (change.additions === null && change.deletions === null) {
      stats.append(el('span', 'is-muted', change.binary ? t('Binary') : '—'));
    }
    return stats;
  }

  function paintChatEdits(): void {
    const owner = chatOwner, projectId = project?.id;
    chatList.hidden = !owner || !projectId || mode !== 'changes' || gitDiffPath !== null;
    if (!owner || !projectId) { chatList.replaceChildren(); return; }
    const focused = document.activeElement instanceof HTMLElement && chatList.contains(document.activeElement)
      ? document.activeElement.dataset.path : undefined;
    const title = el('h3', 'file-change-group-title', () => t('Recorded edits in this chat'));
    title.tabIndex = -1;
    chatList.replaceChildren(title);
    if (!chatEdits?.rows.length) {
      const message = chatEdits === undefined ? 'Loading…' : chatEdits === null ? 'Recorded edits are unavailable.' : 'No recent recorded edits.';
      chatList.append(el('p', 'review-chat-note', () => t(message)));
    }
    for (const edit of chatEdits?.rows ?? []) {
      const status = () => t(edit.state === 'deleted' ? 'Deleted' : edit.state === 'missing' ? 'Missing' :
        edit.state === 'unavailable' || !edit.reviewable ? 'Unavailable' : 'Modified');
      const action = () => t(edit.reviewable ? 'Review edit' : 'Go to recorded edit');
      const row = el('button', 'file-change-row') as HTMLButtonElement;
      row.type = 'button';
      row.dataset.path = edit.path;
      ui(row, 'title', () => `${edit.path} · ${status()} · ${action()}`);
      ui(row, 'aria-label', () => `${edit.path} · ${status()} · ${action()}`);
      const mark = el('span', `file-change-status is-${edit.state === 'deleted' ? 'd' : edit.state === 'changed' ? 'm' : 'u'}`);
      mark.setAttribute('aria-hidden', 'true');
      mark.append(icon(edit.reviewable ? 'i-git-diff' : 'i-arrow-right'));
      const names = el('span', 'file-change-names');
      names.append(filePathLabel('span', 'file-change-path', edit.path));
      row.append(mark, names, el('span', 'file-change-stats review-chat-state', status));
      row.addEventListener('click', () => {
        if (!row.isConnected || chatOwner !== owner || project?.id !== projectId) return;
        if (!edit.reviewable) { options.onEditSource?.(owner, edit); return; }
        void openReview(projectId, owner, edit.callId, [edit.index], edit);
      });
      chatList.append(row);
    }
    if (chatEdits?.limited && chatEdits.rows.length)
      chatList.append(el('p', 'review-chat-note', () => t('Showing recent recorded edits.')));
    if (focused) ([...chatList.querySelectorAll('button')].find(row => row.dataset.path === focused) ?? title).focus({ preventScroll: true });
  }

  async function loadChatEdits(): Promise<void> {
    const owner = chatOwner, projectId = project?.id;
    if (!owner || !projectId || pane.hidden) return;
    const request = ++chatRequest;
    const reply = await window.api.getChatEdits(owner, projectId).catch(() => null);
    if (request !== chatRequest || pane.hidden) return;
    chatEdits = reply?.ok ? reply.data : null;
    paintChatEdits();
  }

  function renderChangesList(): void {
    changesList.replaceChildren();
    commitOffered = !!(options.reviewOnly && options.onCommit && project && !project.remote && gitSnapshot?.state === 'ready'
      && !gitSnapshot.comparison && !gitSnapshot.truncated && gitSnapshot.changes.some(change => change.status !== 'C'));
    paintCommitBar();
    if (!project) {
      changesList.append(el('p', 'file-changes-empty', () => t('Changes is available only for chats in a local project.')));
      return;
    }
    if (gitLoading && !gitSnapshot) {
      changesList.append(el('p', 'file-changes-empty', () => t('Reading Git changes…')));
      return;
    }
    if (!gitSnapshot) {
      changesList.append(el('p', 'file-changes-empty', () => t('Open Changes to inspect this project.')));
      return;
    }
    if (gitSnapshot.state === 'not-repository') {
      changesList.append(el('p', 'file-changes-empty', () => t('This folder is not a Git repository.')));
      return;
    }
    if (gitSnapshot.state === 'unavailable' && gitSnapshot.message === CHECKPOINT_GONE) {
      changesList.append(el('p', 'file-changes-empty', () => t(CHECKPOINT_GONE)));
      return;
    }
    if (gitSnapshot.state === 'unavailable') {
      const message = el('p', 'file-changes-empty', () => t('Git changes are unavailable.'));
      if (gitSnapshot.message) message.title = gitSnapshot.message;
      changesList.append(message);
      return;
    }
    // Nothing listed but some changes left out (names that cannot be shown): not a clean tree.
    if (!gitSnapshot.changes.length && gitSnapshot.truncated) {
      changesList.append(el('p', 'file-changes-limit', () => t('More changes exist than can be shown at once.')));
      return;
    }
    if (!gitSnapshot.changes.length) {
      const clean = el('div', 'file-changes-clean');
      clean.append(icon('i-check'), el('span', '', () => gitSnapshot?.comparison?.checkpoint ? t('No changes since this checkpoint')
        : t(gitSnapshot?.comparison ? 'No changes between branches' : 'Working tree is clean')));
      changesList.append(clean);
      return;
    }
    if (gitSnapshot.comparison?.checkpoint && !gitSnapshot.truncated) {
      const bar = el('div', 'file-checkpoint-bar');
      bar.append(actionButton(() => t('Restore all'), 'i-restore', () => restoreFromCheckpoint(null)));
      changesList.append(bar);
    }
    const groups: Array<[ProjectGitStatus, string]> = [
      ['C', t('Conflicts')], ['M', t('Modified')], ['A', t('Added')], ['D', t('Deleted')],
      ['R', t('Renamed')], ['U', t('Untracked')]
    ];
    for (const [status, label] of groups) {
      const entries = gitSnapshot.changes.filter(change => change.status === status);
      if (!entries.length) continue;
      const section = el('section', 'file-change-group');
      section.append(el('h3', 'file-change-group-title', `${label} (${entries.length})`));
      for (const change of entries) {
        const row = el('button', `file-change-row${gitDiffPath === change.path ? ' is-selected' : ''}`) as HTMLButtonElement;
        row.type = 'button';
        row.dataset.path = change.path;
        row.setAttribute('aria-pressed', String(gitDiffPath === change.path));
        const statusMark = el('span', `file-change-status is-${status.toLowerCase()}`, status);
        statusMark.setAttribute('aria-hidden', 'true');
        const names = el('span', 'file-change-names');
        names.dir = 'ltr';
        if (change.previousPath) {
          names.append(filePathLabel('span', 'file-change-previous', change.previousPath), icon('i-arrow-right', 'ico file-change-arrow'));
        }
        names.append(filePathLabel('span', 'file-change-path', change.path));
        const stats = changeStats(change);
        row.append(statusMark, names, stats);
        row.title = `${gitStatusLabel(change.status)} · ${change.previousPath ? `${change.previousPath} → ` : ''}${change.path} · ${stats.textContent ?? ''}`;
        row.setAttribute('aria-label', row.title);
        row.addEventListener('click', () => void openGitDiff(change));
        // A name no single .gitignore line can hold (a line break) gets no menu rather than one that does nothing.
        if (status === 'U' && !gitSnapshot.comparison && !project.remote && gitignoreEntry(change.path, false)) {
          row.addEventListener('contextmenu', event => {
            event.preventDefault();
            // The context-menu key reports no pointer position; the menu then opens below the row.
            const pointer = event.clientX || event.clientY ? { at: { x: event.clientX, y: event.clientY } } : {};
            openRowMenu({
              owner: `git-change:${change.path}`,
              anchor: () => [...changesList.querySelectorAll<HTMLElement>('.file-change-row')].find(item => item.dataset.path === change.path) ?? null,
              label: () => t('Add to .gitignore'),
              items: () => ignoreMenuItems(change.path),
              ...pointer
            });
          });
        }
        section.append(row);
      }
      changesList.append(section);
    }
    if (gitSnapshot.truncated) changesList.append(el('p', 'file-changes-limit', () => t('More changes exist than can be shown at once.')));
  }

  function ignoreMenuItems(path: string): RowMenuItem[] {
    const items: RowMenuItem[] = [{
      action: 'gitignore-file', icon: 'i-ban', label: () => t('Add “{0}” to .gitignore', [baseName(path)]),
      run: () => void addToGitignore(path, false)
    }];
    const folder = parentPath(path);
    if (folder) {
      items.push({
        action: 'gitignore-folder', icon: 'i-folder', label: () => t('Add “{0}” to .gitignore', [`${baseName(folder)}/`]),
        title: () => `${folder}/`, run: () => void addToGitignore(folder, true)
      });
    }
    return items;
  }

  /**
   * Appends one untracked path to the project folder's .gitignore through the Files save path.
   * The file is read before the dialog and saved against that revision, so an edit made
   * elsewhere while the dialog is open is refused instead of overwritten.
   */
  async function addToGitignore(path: string, folder: boolean): Promise<void> {
    const current = project;
    const entry = gitignoreEntry(path, folder);
    if (!current || current.remote || !entry) return;
    const expected = generation;
    const rowPosition = [...changesList.querySelectorAll<HTMLElement>('.file-change-row')].findIndex(row => row.dataset.path === path);
    const read = await window.api.previewProjectFile(current.id, GITIGNORE);
    if (expected !== generation || project?.id !== current.id) return;
    let base: (ProjectFilePreview & { text: string; revision: string }) | null = null;
    if (read.ok) {
      if (!editablePreview(read.data)) { toast(t('.gitignore is too large or not plain text, so it cannot be changed here.')); return; }
      base = read.data;
    } else {
      // A missing file is created after the dialog; any other read failure is reported as is.
      const root = await run(window.api.listProjectFiles(current.id, ''));
      if (!root || expected !== generation || project?.id !== current.id) return;
      if (root.entries.some(item => item.path === GITIGNORE)) { toast(t(read.error)); return; }
    }
    const confirmed = await requestFileConfirmation({
      title: t('Add to .gitignore?'),
      message: t('Add the line “{0}” to .gitignore?', [entry]),
      ...(base ? {} : { detail: t('This project has no .gitignore yet. One is created in the project folder.') }),
      confirm: t('Add'),
      danger: false
    });
    if (!confirmed || expected !== generation || project?.id !== current.id) return;
    if (!base) {
      if (!(await run(window.api.createProjectFileEntry(current.id, '', GITIGNORE, 'file')))) return;
      const created = await run(window.api.previewProjectFile(current.id, GITIGNORE));
      if (!created || !editablePreview(created)) return;
      base = created;
    }
    const saved = await run(window.api.saveProjectFile(current.id, GITIGNORE, appendGitignoreEntry(base.text, entry),
      base.modifiedAt, base.bytes, base.revision));
    if (!saved) return;
    toast(t('Added {0} to .gitignore', [entry]));
    if (expected !== generation || project?.id !== current.id) return;
    if (!options.reviewOnly) await reloadDirectory('');
    await reconcileGitChanges(true);
    // The ignored row is gone after the refresh, taking focus with it: continue at the row now in its place.
    if (document.activeElement && document.activeElement !== document.body) return;
    const rows = [...changesList.querySelectorAll<HTMLElement>('.file-change-row')];
    (rows.find(row => row.dataset.path === path) ?? rows[Math.min(Math.max(rowPosition, 0), rows.length - 1)]
      ?? (options.reviewOnly ? refresh : backToFiles)).focus({ preventScroll: true });
  }

  function closeGitDiff(): void {
    gitDiffGeneration++;
    gitDiffPath = null;
    gitDiffValue = null;
    destroyDiffViewer();
    render();
  }

  function leaveReview(): void {
    if (mode !== 'review') return;
    reviewGeneration++; viewEpoch++;
    const prior = fromChat;
    fromChat = null;
    reviewSource = null; reviewValue = null;
    mode = reviewReturnMode;
    destroyDiffViewer();
    if (mode === 'changes' && gitDiffPath) {
      const selected = gitSnapshot?.state === 'ready' ? gitSnapshot.changes.find(change => change.path === gitDiffPath) : undefined;
      if (selected) { void openGitDiff(selected); return; }
      gitDiffPath = null;
      gitDiffValue = null;
    }
    render();
    if (prior) [...chatList.querySelectorAll('button')].find(row => row.dataset.path === prior.path)?.focus();
  }

  async function selectReview(cursor: number): Promise<void> {
    const source = reviewSource;
    const current = project;
    if (!source || !current || cursor < 0 || cursor >= source.indices.length) return;
    const token = ++reviewGeneration;
    source.cursor = cursor;
    reviewValue = null;
    destroyDiffViewer();
    render();
    const projected = fromChat;
    const index = source.indices[cursor]!;
    const value = await run(projected ? window.api.getToolEditReview(source.sessionId, source.callId, index, current.id)
      : window.api.getToolEditReview(source.sessionId, source.callId, index));
    if (token !== reviewGeneration || project?.id !== current.id || mode !== 'review' || reviewSource !== source) return;
    if (!value || (projected && (value.callId !== source.callId || value.changeIndex !== index ||
        value.path !== projected.path))) {
      if (projected && chatEdits) {
        chatEdits = { ...chatEdits, rows: chatEdits.rows.map(row =>
          row.callId === projected.callId && row.index === projected.index && row.path === projected.path
            ? { ...row, reviewable: false } : row) };
        paintChatEdits();
      }
      leaveReview(); toast(t('Recorded edit is unavailable.')); return;
    }
    reviewValue = value;
    render();
  }

  async function mountGitDiff(value: ProjectGitDiff | ToolEditReview, host: HTMLElement, language: HTMLElement, revision: string): Promise<void> {
    const token = ++diffMountToken;
    const module = await import('./file-code-editor.js');
    if (token !== diffMountToken || (mode === 'changes' ? gitDiffPath !== value.path : mode !== 'review' || reviewValue !== value) || revision !== renderedGitDiffRevision) return;
    const created = await module.createProjectDiffViewer({
      parent: host,
      filename: value.path,
      baseText: value.baseText ?? '',
      currentText: value.currentText ?? ''
    });
    if (token !== diffMountToken || (mode === 'changes' ? gitDiffPath !== value.path : mode !== 'review' || reviewValue !== value) || revision !== renderedGitDiffRevision) {
      created.destroy(); return;
    }
    diffViewer = created;
    language.textContent = created.language;
  }

  async function mountConflictPanes(value: ProjectGitDiff, panes: Array<[HTMLElement, string]>, language: HTMLElement, revision: string): Promise<void> {
    const token = ++diffMountToken;
    const module = await import('./file-code-editor.js');
    const current = (): boolean => token === diffMountToken && mode === 'changes' && gitDiffPath === value.path && revision === renderedGitDiffRevision;
    if (!current()) return;
    const editors = await Promise.all(panes.map(([parent, text]) =>
      module.createProjectCodeEditor({ parent, filename: value.path, text, readOnly: true })));
    if (!current() || !editors.length) { for (const editor of editors) editor.destroy(); return; }
    diffViewer = { view: editors[0]!.view, language: editors[0]!.language, destroy: () => { for (const editor of editors) editor.destroy(); } };
    language.textContent = editors[0]!.language;
  }

  function renderGitDiff(): void {
    const historical = mode === 'review';
    const path = historical ? reviewValue?.path ?? t('Review edit') : gitDiffPath;
    if (!path) {
      destroyDiffViewer();
      preview.hidden = true;
      replacePreview();
      return;
    }
    const value = historical ? reviewValue : gitDiffValue;
    const revision = historical
      ? `review\0${reviewSource?.callId ?? ''}\0${reviewSource?.cursor ?? 0}`
      : `${gitSnapshot?.revision ?? ''}\0${gitDiffPath}\0${conflictThreeWay}`;
    if (renderedGitDiffRevision === revision && (diffViewer || (value && 'binary' in value && (value.binary || value.tooLarge)))) {
      preview.hidden = false;
      return;
    }
    destroyCodeViewer(); destroyPdfViewer(); destroyDiffViewer();
    renderedGitDiffRevision = revision;
    const head = el('div', 'file-preview-head');
    const title = el('div', 'file-preview-title');
    const resolvedPath = value?.path ?? path;
    const name = filePathLabel('strong', '', baseName(resolvedPath)); name.title = resolvedPath;
    title.append(name);
    const actions = el('div', 'file-preview-actions');
    if (historical && reviewSource && reviewSource.indices.length > 1) {
      const previous = actionButton(() => t('Previous edited file'), 'i-back', () => void selectReview(reviewSource!.cursor - 1));
      previous.disabled = reviewSource.cursor === 0;
      const next = actionButton(() => t('Next edited file'), 'i-arrow-right', () => void selectReview(reviewSource!.cursor + 1));
      next.disabled = reviewSource.cursor === reviewSource.indices.length - 1;
      actions.append(previous, el('span', 'file-review-counter', `${reviewSource.cursor + 1}/${reviewSource.indices.length}`), next);
    }
    if (!historical && gitSnapshot?.comparison?.checkpoint) {
      actions.append(actionButton(() => t('Restore file'), 'i-restore', () => restoreFromCheckpoint([path])));
    }
    const conflicted = !historical && value && 'status' in value && value.status === 'C' ? value : null;
    if (conflicted?.conflict) {
      const threeWay = actionButton(() => t('Three-way view'), 'i-git-branch', () => {
        conflictThreeWay = !conflictThreeWay; render();
        // The header is rebuilt: focus stays on the toggle.
        preview.querySelector<HTMLButtonElement>('.file-conflict-toggle')?.focus();
      });
      threeWay.classList.add('file-conflict-toggle');
      threeWay.setAttribute('aria-pressed', String(conflictThreeWay));
      actions.append(threeWay);
    }
    if (conflicted && options.onAskChat) {
      const ask = options.onAskChat;
      actions.append(actionButton(() => t('Ask chat to resolve'), 'i-chat', () => ask(t(
        'Help me resolve the merge conflict in {0}. Read the common base, ours and theirs with git show :1:./{0}, :2:./{0} and :3:./{0}, then write a version that keeps what both sides meant and tell me what you chose. Do not stage or commit it.',
        [conflicted.path]))));
    }
    if (historical && fromChat && reviewSource && value) {
      const source = fromChat, owner = reviewSource.sessionId;
      actions.append(actionButton(() => t('Go to recorded edit'), 'i-arrow-right', () => {
        if (source === fromChat && owner === chatOwner) options.onEditSource?.(owner, source);
      }));
    }
    actions.append(actionButton(() => t('Close preview'), 'i-x', historical ? leaveReview : closeGitDiff));
    head.append(title, actions);
    if (!value) {
      replacePreview(head, el('p', 'file-preview-empty', () => t('Loading diff…')));
      preview.hidden = false;
      // Nothing is shown for this revision yet: a binary, too large or conflicted result must still render.
      renderedGitDiffRevision = null;
      return;
    }
    const language = el('span', 'file-editor-language', () => t('Detecting language…'));
    const meta = el('div', 'file-preview-meta file-editor-meta');
    const detail = el('span');
    if (historical) {
      detail.append(el('span', '', () => t('This edit') + ' · '), filePathLabel('bdi', '', value.path),
        ` · +${(value as ToolEditReview).added} −${(value as ToolEditReview).removed}`);
    } else {
      const change = value as ProjectGitDiff;
      detail.append(el('span', '', () => gitStatusLabel(change.status) + ' · '),
        filePathChangeLabel('', change.path, change.previousPath));
    }
    meta.append(detail, language);
    if (conflicted?.conflict && conflictThreeWay) {
      const sides: Array<[() => string, string | null]> = [
        [() => t('Ours (HEAD)'), conflicted.conflict.ours], [() => t('Common base'), conflicted.conflict.base],
        [() => t('Theirs (incoming)'), conflicted.conflict.theirs]
      ];
      // The view is a size container: three columns when the panel is wide, three rows when not.
      const panesHost = el('div', 'file-conflict-view');
      const grid = el('div', 'file-conflict-panes');
      panesHost.append(grid);
      const panes: Array<[HTMLElement, string]> = [];
      for (const [label, text] of sides) {
        const body = el('div', 'file-code-editor-host file-conflict-pane-body');
        if (text === null) body.append(el('p', 'file-preview-empty', () => t('Not in this version')));
        else panes.push([body, text]);
        const pane = el('section', 'file-conflict-pane');
        ui(pane, 'aria-label', label);
        pane.append(el('div', 'file-conflict-pane-label', label), body);
        grid.append(pane);
      }
      preview.classList.remove('is-editing', 'has-pdf-viewer', 'has-diff-viewer');
      preview.classList.add('has-code-viewer');
      replacePreview(head, meta, panesHost);
      preview.hidden = false;
      void mountConflictPanes(conflicted, panes, language, revision);
      return;
    }
    if (('binary' in value && (value.binary || value.tooLarge)) || value.baseText === null || value.currentText === null) {
      language.remove();
      replacePreview(head, meta, el('p', 'file-preview-empty', () => 'note' in value && value.note ? t(value.note) : t('Diff preview unavailable')));
      preview.hidden = false;
      return;
    }
    const host = el('div', 'file-code-editor-host file-diff-viewer-host');
    preview.classList.remove('is-editing', 'has-pdf-viewer');
    preview.classList.add('has-code-viewer', 'has-diff-viewer');
    replacePreview(head, meta, host);
    preview.hidden = false;
    void mountGitDiff(value, host, language, revision);
  }

  async function openGitDiff(change: ProjectGitChange): Promise<void> {
    const current = project;
    if (!current || mode !== 'changes') return;
    const entering = gitDiffPath !== change.path;
    const token = ++gitDiffGeneration;
    gitDiffPath = change.path;
    gitDiffValue = null;
    destroyDiffViewer();
    render();
    if (entering) backToFiles.focus();
    const baseRef = selectedBaseRef;
    const expectedRevision = baseRef ? gitSnapshot?.revision : undefined;
    const value = await run(window.api.getProjectGitDiff(current.id, change.path, baseRef ?? undefined, expectedRevision));
    if (!value) {
      if (token === gitDiffGeneration && project?.id === current.id && gitDiffPath === change.path) closeGitDiff();
      return;
    }
    if (token !== gitDiffGeneration || project?.id !== current.id || mode !== 'changes' ||
        gitDiffPath !== change.path || selectedBaseRef !== baseRef) return;
    gitDiffValue = value;
    render();
  }

  async function reconcileGitChanges(forceDiff = false): Promise<void> {
    const current = project;
    if (!current) {
      gitSnapshot = null; gitLoading = false; updateChangesButton(); renderTree(); renderChangesList(); return;
    }
    const token = ++gitGeneration;
    gitLoading = true;
    if (mode === 'changes') renderChangesList();
    const baseRef = selectedBaseRef;
    const snapshot = await run(window.api.getProjectGitSnapshot(current.id, baseRef ?? undefined));
    if (token !== gitGeneration || project?.id !== current.id || selectedBaseRef !== baseRef) return;
    if (!snapshot) {
      gitLoading = false;
      gitSnapshot = { projectId: current.id, state: 'unavailable', changes: [], truncated: false, revision: '' };
      if (gitDiffPath && mode !== 'review') closeGitDiff();
      else render();
      return;
    }
    const previousRevision = gitSnapshot?.revision;
    gitSnapshot = snapshot;
    gitLoading = false;
    const selected = gitDiffPath && snapshot.state === 'ready'
      ? snapshot.changes.find(change => change.path === gitDiffPath)
      : undefined;
    if (mode !== 'review') {
      if (gitDiffPath && !selected) { closeGitDiff(); return; }
      if (selected && (forceDiff || previousRevision !== snapshot.revision)) { void openGitDiff(selected); return; }
    }
    render();
  }

  function scheduleGitReconcile(): void {
    if (gitReconcileTimer !== null) window.clearTimeout(gitReconcileTimer);
    // The renderer window owns this debounce. Closing the document must retire it instead of
    // leaving a Node timer that can call back after the preload/DOM authority is gone.
    gitReconcileTimer = window.setTimeout(() => {
      gitReconcileTimer = null;
      if (!pane.isConnected || pane.hidden) return;
      void reconcileGitChanges(Boolean(gitDiffPath));
    }, 120);
  }

  function showFiles(): void {
    if (options.reviewOnly) return;
    if (mode !== 'changes') return;
    mode = 'files';
    gitDiffGeneration++;
    gitDiffPath = null; gitDiffValue = null;
    destroyDiffViewer();
    render();
  }

  async function toggleChanges(): Promise<void> {
    if (!project) return;
    if (mode === 'changes') { showFiles(); return; }
    if (editingPath && !(await leaveEditorIfNeeded())) return;
    if (mode === 'review') leaveReview();
    mode = 'changes';
    body.classList.remove('is-reading');
    destroyCodeViewer(); destroyPdfViewer();
    render();
    await reconcileGitChanges();
  }

  async function openReview(projectId: string, sessionId: string, callId: string, indices: number[], edit: ChatEdit | null = null): Promise<boolean> {
    const projectGeneration = generation;
    if (project?.id !== projectId || !indices.length || indices.length > 32 ||
        indices.some(index => !Number.isSafeInteger(index) || index < 0 || index >= 64)) return false;
    if (editingPath && !(await leaveEditorIfNeeded())) return false;
    if (project?.id !== projectId || generation !== projectGeneration) return false;
    reviewGeneration++;
    if (mode !== 'review') reviewReturnMode = mode;
    fromChat = edit;
    reviewSource = { sessionId, callId, indices, cursor: 0 };
    reviewValue = null;
    mode = 'review';
    body.classList.remove('is-reading');
    destroyCodeViewer(); destroyPdfViewer(); destroyDiffViewer();
    if (pane.hidden) await show(false);
    else render();
    if (project?.id !== projectId || mode !== 'review') return false;
    const opening = reviewSource;
    await selectReview(0);
    if (!pane.hidden && project?.id === projectId && reviewSource === opening && reviewValue !== null) {
      backToFiles.focus();
      return true;
    }
    return false;
  }

  async function openCheckpoint(projectId: string, ref: string): Promise<boolean> {
    const projectGeneration = generation;
    if (project?.id !== projectId || !ref.startsWith(CHECKPOINT_REF_PREFIX)) return false;
    if (editingPath && !(await leaveEditorIfNeeded())) return false;
    if (project?.id !== projectId || generation !== projectGeneration) return false;
    closeBranchMenu();
    if (mode === 'review') leaveReview();
    mode = 'changes';
    body.classList.remove('is-reading');
    destroyCodeViewer(); destroyPdfViewer(); destroyDiffViewer();
    selectedBaseRef = ref;
    gitDiffGeneration++; gitDiffPath = null; gitDiffValue = null;
    gitSnapshot = null;
    if (pane.hidden) await show(true);
    else { render(); void reconcileGitChanges(); }
    const opened = project?.id === projectId && !pane.hidden && selectedBaseRef === ref;
    if (opened && (!document.activeElement || document.activeElement === document.body)) refresh.focus({ preventScroll: true });
    return opened;
  }

  function render(): void {
    const showingChanges = mode === 'changes';
    const showingReview = mode === 'review';
    const showingDiff = showingReview || (showingChanges && gitDiffPath !== null);
    tree.hidden = showingChanges || showingReview;
    changesView.hidden = !showingChanges && !showingReview;
    changesList.hidden = showingDiff;
    chatList.hidden = !chatOwner || !showingChanges || showingDiff;
    paintCommitBar();
    ui(changesHeaderTitle, 'textContent', () => t(showingReview ? 'Review edit' : showingDiff ? 'Diff' :
      options.reviewOnly && gitSnapshot?.state === 'ready' ? gitSnapshot.currentBranch ?? 'HEAD' : 'Working tree'));
    branchArrow.hidden = !options.reviewOnly || showingDiff || !project ||
      (gitSnapshot?.state !== 'ready' && !selectedBaseRef);
    branchTrigger.hidden = branchArrow.hidden;
    // Bound, so a language change rewrites the checkpoint's words and date format too.
    const baseRef = selectedBaseRef, comparisonLabel = gitSnapshot?.comparison?.label;
    ui(branchTrigger.querySelector('.file-branch-trigger-label')!, 'textContent', () => baseRef?.startsWith(CHECKPOINT_REF_PREFIX)
      ? checkpointLabel(baseRef)
      : baseRef
        ? comparisonLabel ?? baseRef.replace(/^refs\/(heads|remotes)\//, '')
        : t('Working tree'));
    branchStats.hidden = branchTrigger.hidden || !gitSnapshot?.comparison || gitSnapshot.truncated;
    branchStats.replaceChildren();
    if (!branchStats.hidden && gitSnapshot?.state === 'ready') {
      const additions = gitSnapshot.changes.reduce((sum, change) => sum + (change.additions ?? 0), 0);
      const deletions = gitSnapshot.changes.reduce((sum, change) => sum + (change.deletions ?? 0), 0);
      branchStats.append(el('span', 'is-added', `+${additions.toLocaleString(currentLanguage())}`),
        el('span', 'is-deleted', `−${deletions.toLocaleString(currentLanguage())}`));
      branchStats.title = gitSnapshot.truncated ? t('More changes exist than can be shown at once.') :
        gitSnapshot.comparison?.checkpoint ? t('Changes since this checkpoint, local work included') :
          t('Committed changes only; local work is excluded');
    }
    const backToChanges = showingReview ? reviewReturnMode === 'changes' : showingChanges && gitDiffPath !== null;
    backToFiles.hidden = !!options.reviewOnly && showingChanges && !showingDiff;
    ui(backToFilesLabel, 'textContent', () => t(backToChanges ? 'Changes' : 'Files'));
    ui(backToFiles, 'aria-label', () => t(backToChanges ? 'Back to changes' : 'Back to files'));
    const refreshLabel = (): string => t(showingChanges ? 'Refresh changes' : 'Refresh files');
    ui(refresh, 'title', refreshLabel);
    ui(refresh, 'aria-label', refreshLabel);
    body.classList.toggle('is-changes', showingChanges);
    body.classList.toggle('is-review', showingReview);
    body.classList.toggle('is-diff-open', showingDiff);
    renderTree();
    if (showingChanges || showingReview) {
      if (!showingDiff) renderChangesList();
      if (!pane.hidden) renderGitDiff();
    } else if (!pane.hidden) {
      destroyDiffViewer();
      preview.classList.remove('has-diff-viewer');
      renderPreview();
    }
    updateChangesButton();
    updateActions();
    syncWatches();
  }

  // Group titles, counts and row labels are plain text; repaint them when the language changes.
  onLanguageChange(() => {
    renderTree();
    if (mode === 'changes' && gitDiffPath === null) renderChangesList();
  });

  function watchedDirectories(): string[] {
    if (!project) return [];
    const result = [''];
    const included = new Set(result);
    // Changes are the live projection, so its known parent folders get the bounded watcher
    // budget before optional expanded tree folders.
    if (gitSnapshot?.state === 'ready') {
      for (const change of gitSnapshot.changes) {
        const directory = parentPath(change.path);
        if (!included.has(directory) && result.length < 128) {
          result.push(directory);
          included.add(directory);
        }
      }
    }
    const visit = (directory: string): void => {
      const listing = listings.get(directory);
      if (!listing) return;
      for (const entry of listing.entries) {
        if (entry.kind !== 'directory' || !expanded.has(entry.path)) continue;
        if (!included.has(entry.path) && result.length < 128) {
          result.push(entry.path);
          included.add(entry.path);
        }
        visit(entry.path);
      }
    };
    visit('');
    return result;
  }

  function syncWatches(): void {
    if (options.reviewOnly) return;
    const current = pane.hidden ? null : project;
    const directories = current ? watchedDirectories() : [];
    const signature = current ? `${current.id}\0${directories.join('\0')}` : '<none>';
    if (signature === watchSignature) return;
    watchSignature = signature;
    void window.api.watchProjectFiles(current?.id ?? null, directories).then(reply => {
      if (!reply.ok && watchSignature === signature) watchSignature = '';
    });
  }

  function firstChildWithin(directory: string, candidate: string): string | null {
    const prefix = directory ? `${directory}/` : '';
    if (!candidate.startsWith(prefix) || candidate === directory) return null;
    const remainder = candidate.slice(prefix.length);
    const first = remainder.split('/')[0];
    return first ? `${prefix}${first}` : null;
  }

  async function reloadPreviewFromDisk(directory: string, expectedGeneration: number): Promise<void> {
    const current = project;
    const relative = previewPath;
    if (!current || !relative || parentPath(relative) !== directory) return;
    const read = ++watcherReadGeneration;
    const fresh = await run(window.api.previewProjectFile(current.id, relative));
    if (!fresh || read !== watcherReadGeneration || expectedGeneration !== generation || project?.id !== current.id || previewPath !== relative) return;
    // Only the latest request can publish; accepting a save or explicit refresh also invalidates
    // pending reads. A revisionless saved baseline still belongs to refreshSavedEditor alone.
    if (editingPath === relative && !previewValue?.revision) return;
    if (editingPath === relative && editorDirty) {
      if (fresh.revision !== previewValue?.revision) markEditorExternalChange();
      return;
    }
    if (samePreview(previewValue, fresh)) return;
    previewValue = fresh;
    if (editingPath === relative) {
      if (editablePreview(fresh)) await startEditing(fresh);
      else { clearEditorState(); renderPreview(); }
    } else {
      renderPreview();
    }
  }

  async function handleWatchedChange(change: ProjectFilesChanged): Promise<void> {
    const current = project;
    if (!current || change.projectId !== current.id) return;
    if (change.watchLost) { watchSignature = ''; syncWatches(); }
    scheduleGitReconcile();
    const expectedGeneration = generation;
    const listing = await run(window.api.listProjectFiles(current.id, change.directory));
    if (!listing || expectedGeneration !== generation || project?.id !== current.id) return;
    listings.set(change.directory, listing);

    const child = firstChildWithin(change.directory, selection.path);
    if (child && !listing.entries.some(entry => entry.path === child)) {
      if (editingPath && editorDirty && firstChildWithin(change.directory, editingPath) === child) {
        markEditorExternalChange();
      } else {
        if (editingPath) clearEditorState();
        selection = { path: change.directory, kind: change.directory ? 'directory' : 'root' };
        previewPath = null;
        previewValue = null;
      }
    }
    render();
    await reloadPreviewFromDisk(change.directory, expectedGeneration);
  }

  async function reloadDirectory(relative: string): Promise<void> {
    const current = project;
    if (!current) return;
    const request = generation;
    const listing = await run(window.api.listProjectFiles(current.id, relative));
    if (!listing || request !== generation || project?.id !== current.id) return;
    listings.set(relative, listing); render();
  }

  async function createEntry(kind: 'file' | 'directory'): Promise<void> {
    const current = project;
    if (!current) return;
    const target = actionSelection();
    const directory = selectedDirectory(), expected = generation;
    // Creation selects the new entry, so it must leave the current editor through
    // the same draft guard as navigation, rename and delete.
    if (editingPath) {
      if (!(await leaveEditorIfNeeded())) return;
      renderPreview();
    }
    if (expected !== generation || project?.id !== current.id) return;
    const name = await requestEntryName({
      title: kind === 'file' ? t('New file') : t('New folder'),
      confirm: t('Create')
    });
    if (!name || expected !== generation || project?.id !== current.id ||
        !actionTargetStillCurrent(target)) return;
    const created = await run(window.api.createProjectFileEntry(current.id, directory, name, kind));
    if (!created || expected !== generation || project?.id !== current.id) return;
    expanded.add(directory);
    selection = { path: created.path, kind: created.kind };
    await reloadDirectory(directory);
    if (expected !== generation || project?.id !== current.id) return;
    if (created.kind === 'directory' && expanded.size < 128) {
      expanded.add(created.path);
      listings.delete(created.path);
      render();
      await loadDirectory(created.path, expected);
    }
    await reconcileGitChanges(true);
  }

  async function renameSelection(): Promise<void> {
    const current = project;
    const target = actionSelection();
    if (!current || !target.path || (target.kind !== 'file' && target.kind !== 'directory')) return;
    const oldPath = target.path, parent = parentPath(oldPath), expected = generation;
    if (editingPath && !(await leaveEditorIfNeeded())) return;
    const nextName = await requestEntryName({
      title: t('Rename item'),
      initial: baseName(oldPath),
      confirm: t('Rename')
    });
    if (!nextName || nextName === baseName(oldPath) || expected !== generation || project?.id !== current.id ||
        !actionTargetStillCurrent(target)) return;
    const renamed = await run(window.api.renameProjectFileEntry(current.id, oldPath, nextName));
    if (!renamed || expected !== generation || project?.id !== current.id) return;
    const wasExpanded = expanded.has(oldPath);
    forgetDirectory(oldPath);
    if (wasExpanded && renamed.kind === 'directory') expanded.add(renamed.path);
    selection = { path: renamed.path, kind: renamed.kind };
    previewPath = null; previewValue = null;
    await reloadDirectory(parent);
    if (expected !== generation || project?.id !== current.id) return;
    if (wasExpanded && renamed.kind === 'directory') await loadDirectory(renamed.path, expected);
    await reconcileGitChanges(true);
  }

  async function deleteSelection(): Promise<void> {
    const current = project;
    const target = actionSelection();
    if (!current || !target.path || (target.kind !== 'file' && target.kind !== 'directory')) return;
    if (editingPath && !(await leaveEditorIfNeeded())) return;
    const oldPath = target.path, parent = parentPath(oldPath), expected = generation;
    const confirmed = await requestFileConfirmation({
      title: t('Delete item?'),
      message: t('Move “{0}” to the Trash?', [oldPath]),
      detail: t('You can restore it from the operating system Trash.'),
      confirm: t('Move to Trash')
    });
    if (!confirmed || expected !== generation || project?.id !== current.id ||
        !actionTargetStillCurrent(target)) return;
    const deleted = await run(window.api.deleteProjectFileEntry(current.id, oldPath));
    if (!deleted || expected !== generation || project?.id !== current.id) return;
    forgetDirectory(oldPath);
    selection = { path: parent, kind: parent ? 'directory' : 'root' };
    previewPath = null; previewValue = null;
    await reloadDirectory(parent);
    await reconcileGitChanges(true);
  }

  async function revealSelection(): Promise<void> {
    if (!project) return;
    await run(window.api.revealProjectFileEntry(project.id, actionSelection().path));
  }

  async function refreshAll(): Promise<void> {
    if (!project) return;
    if (editingPath && !(await leaveEditorIfNeeded())) return;
    generation++;
    watchSignature = '';
    listings.clear(); expanded = new Set(['']);
    selection = { path: '', kind: 'root' }; previewPath = null; previewValue = null;
    render();
    await loadDirectory('', generation);
    await reconcileGitChanges(true);
  }

  refresh.onclick = () => {
    if (mode === 'changes') { void reconcileGitChanges(true); void loadChatEdits(); }
    else void refreshAll();
  };
  function closeBranchMenu(restoreFocus = false): void { branchPopup.close(restoreFocus); }
  branchTrigger.addEventListener('click', () => {
    if (branchPopup.open) { closeBranchMenu(); return; }
    if (!project || (gitSnapshot?.state !== 'ready' && !selectedBaseRef)) return;
    branchPopup.show();
  });
  pane.addEventListener('keydown', event => {
    if (editingPath && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void saveEditing();
      return;
    }
    if (editingPath && event.key === 'Escape') return;
    if (event.key !== 'Escape') return;
    event.preventDefault(); hide();
    if (options.onEscape) options.onEscape(); else options.toggle?.focus();
  });
  if (options.toggle) options.toggle.onclick = () => { if (pane.hidden) void show(); else hide(); };
  if (!options.reviewOnly) window.api.onProjectFilesChanged?.(change => { void handleWatchedChange(change); });
  window.api.onProjectGitChanged?.((change: ProjectGitChanged) => {
    if (change.projectId === project?.id) scheduleGitReconcile();
  });

  updateActions();
  return {
    hide,
    show,
    mountAt(parent: HTMLElement): void { if (pane.parentElement !== parent) parent.append(pane); },
    openReview,
    openCheckpoint,
    visible: () => !pane.hidden,
    refreshChatEdits: loadChatEdits,
    invalidateChatEdits(): void {
      if (!chatOwner) return;
      chatEdits = undefined;
      if (fromChat) leaveReview();
      paintChatEdits();
      void loadChatEdits();
    },
    update(next: LocalProject | null, nextChat: string | null = null): void {
      const chatChanged = nextChat !== chatOwner || project?.id !== next?.id;
      if (chatChanged) {
        chatOwner = nextChat;
        chatRequest++;
        chatEdits = undefined;
        if (fromChat && project?.id === next?.id) leaveReview();
      }
      const changed = project?.id !== next?.id;
      const labelChanged = project?.name !== next?.name || project?.path !== next?.path;
      if (changed && project && editingPath && editorDirty && previewValue && textPreview(previewValue)) {
        retainedDrafts.set(project.id, { preview: previewValue, text: codeEditor?.getValue() ?? editorDraft });
      }
      project = next;
      if (chatChanged) paintChatEdits();
      if (changed) watchSignature = '';
      if (changed) { closeBranchMenu(); selectedBaseRef = null; }
      if (options.toggle) {
        options.toggle.hidden = next === null;
        ui(options.toggle, 'title', () => next ? t('Files · {0}', [next.name]) : t('Files'));
      }
      if (!changed) {
        if (labelChanged) renderTree();
        if (chatChanged) void loadChatEdits();
        return;
      }
      if (editingPath) {
        clearEditorState();
      }
      destroyCodeViewer(); destroyPdfViewer(); destroyDiffViewer();
      gitGeneration++; gitDiffGeneration++;
      if (gitReconcileTimer !== null) window.clearTimeout(gitReconcileTimer);
      gitReconcileTimer = null;
      gitSnapshot = null; gitLoading = false; gitDiffPath = null; gitDiffValue = null;
      reviewGeneration++; fromChat = null; reviewSource = null; reviewValue = null; mode = options.reviewOnly ? 'changes' : 'files';
      generation++; viewEpoch++;
      listings.clear(); expanded = new Set(['']); selection = { path: '', kind: 'root' };
      previewPath = null; previewValue = null;
      if (!next) { hide(); render(); return; }
      render();
      if (!pane.hidden) void show();
    }
  };
}
