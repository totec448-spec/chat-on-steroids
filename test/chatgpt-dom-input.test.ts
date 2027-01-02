import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
interface DomApi {
  insertPrompt(text: string, mode?: boolean | 'append', failure?: (reason: string) => void): boolean;
  clearResumeResidue(): boolean;
  enterProject(entry: { id: string; sourceConversationId: string }, current?: () => boolean,
    failure?: (reason: string) => void): Promise<boolean>;
  setConnectorApps(value: { core?: Array<{ appId: string; linkId: string | null; name: string | null }> } | null): boolean;
  composer(): HTMLElement | null;
  composerText(box?: Element | null): string;
  composerActions(): { host: HTMLElement; before: HTMLElement | null } | null;
  generating(): boolean;
  sendButton(): HTMLButtonElement | null;
  temporaryChatReady(): boolean;
  confirmTemporaryChatIntroduction(): void;
  errors(): Array<{ text: string; recoverable: boolean; blocking?: boolean }>;
  captureComposerDraft(text: string, current?: () => boolean): { current(): boolean; currentFailure(): string | null; clear(): Promise<boolean>; withdraw(): boolean; dispose(): void; attachments(nodes: Element[]): void };
  visibleModelSelection(): { model: string; reasoningEffort?: string } | null;
  hasComposerAttachments(): boolean;
  stopGeneration(current: () => boolean): boolean;
  inspectModelSettings(current?: () => boolean, failure?: (reason: string, skippedVersions?: string[]) => void, cleanupCurrent?: () => boolean): Promise<Array<{id: string; label: string; efforts: string[]}> | null>;
  send(options?: { acceptanceTimeoutMs?: number; stillCurrent?: () => boolean; beforeSend?: () => Promise<boolean>;
    mention?: { path: string; name: string } | null; explain?: (why: string) => void }): Promise<boolean>;
  selectModelSettings(model: string | null, effort: string | null, current?: () => boolean): Promise<boolean>;
  uploadImages(images: Array<{ name: string; dataUrl: string }>, current?: () => boolean, draft?: ReturnType<DomApi['captureComposerDraft']>, files?: File[], onFailure?: (reason: string) => void): Promise<boolean>;
  messages(): Array<{ id: string; role: 'user' | 'assistant'; text: string; turnId: string | null }>;
  turns(): Array<{ id: string | null; role: string; node: HTMLElement; nodes: HTMLElement[] }>;
  toolBlocks(turn: ReturnType<DomApi['turns']>[number]): HTMLElement[];
  hideActivity(turn: ReturnType<DomApi['turns']>[number], covered: HTMLElement[]): void;
  sidebarListsProject(id: string): boolean | null;
  confirmedConversationTitle(id: string): string | null;
}
let dom: JSDOM;
let document: Document;
let api: DomApi;
let box: HTMLElement;
let button: HTMLButtonElement;
beforeEach(() => {
  vi.useFakeTimers();
  dom = new JSDOM('<form><div id="prompt-textarea" contenteditable="true">Exact app prompt</div><div data-testid="composer-trailing-actions"><button type="button" aria-haspopup="menu">Medium</button><button type="button" data-testid="send-button">Send</button></div></form>', { url: 'https://chatgpt.com/', runScripts: 'outside-only', pretendToBeVisual: true });
  document = dom.window.document;
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{ width: 10, height: 10 }]; } });
  dom.window.eval(source);
  api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
  box = document.getElementById('prompt-textarea')!;
  button = document.querySelector('[data-testid="send-button"]')!;
});
afterEach(() => { dom.window.close(); vi.useRealTimers(); });
function user(text: string) {
  const section = document.createElement('section');
  section.setAttribute('data-testid', 'conversation-turn-1');
  section.setAttribute('data-turn', 'user');
  section.setAttribute('data-turn-id', 'turn-one');
  const message = document.createElement('div');
  message.setAttribute('data-message-id', 'message-one');
  message.setAttribute('data-message-author-role', 'user');
  message.textContent = text;
  section.append(message); document.body.append(section);
}

it('confirms titles only from the exact visible conversation and sidebar row', () => {
  const previous = '11111111-1111-4111-8111-111111111111';
  const current = '22222222-2222-4222-8222-222222222222';
  dom.window.history.replaceState(null, '', '/c/' + previous);
  document.title = 'Old name - ChatGPT';
  document.body.insertAdjacentHTML('beforeend',
    '<a data-sidebar-item="true" href="/c/' + previous + '"><span dir="auto">Old name</span></a>');
  expect(api.confirmedConversationTitle(previous)).toBe('Old name');

  dom.window.history.replaceState(null, '', '/g/project/c/' + current);
  expect(api.confirmedConversationTitle(previous)).toBeNull();
  expect(api.confirmedConversationTitle(current)).toBeNull();
  document.body.insertAdjacentHTML('beforeend',
    '<a data-sidebar-item="true" href="/g/project/c/' + current + '"><span dir="auto">New name</span></a>');
  expect(api.confirmedConversationTitle(current)).toBeNull();
  document.title = 'New name - ChatGPT';
  expect(api.confirmedConversationTitle(current)).toBe('New name');
  const row = document.querySelector<HTMLAnchorElement>('a[href$="' + current + '"]')!;
  row.title = 'New name';
  const label = row.querySelector('span')!;
  label.textContent = 'Stale name';
  expect(api.confirmedConversationTitle(current)).toBeNull();
  label.textContent = '';
  expect(api.confirmedConversationTitle(current)).toBe('New name');
  label.textContent = 'New name';
  row.title = 'Stale name';
  expect(api.confirmedConversationTitle(current)).toBeNull();
  row.title = 'New name';
  expect(api.confirmedConversationTitle(current)).toBe('New name');
  row.hidden = true;
  expect(api.confirmedConversationTitle(current)).toBeNull();
  row.hidden = false;
  row.append(document.createElement('input'));
  expect(api.confirmedConversationTitle(current)).toBeNull();
  row.remove();
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  document.body.insertAdjacentHTML('beforeend',
    '<nav><a href="/c/' + current + '"><span dir="auto">New name</span></a></nav>');
  expect(api.confirmedConversationTitle(current)).toBe('New name');
  document.body.insertAdjacentHTML('beforeend',
    '<nav><a href="/c/' + current + '"><span dir="auto">Older name</span></a></nav>');
  expect(api.confirmedConversationTitle(current)).toBeNull();
});

it('reads the September search-unit renderer without legacy message attributes', () => {
  const turn = document.createElement('div');
  turn.setAttribute('data-turn-key', 'search-turn');
  const userUnit = document.createElement('div');
  userUnit.setAttribute('data-chatgpt-search-unit-key', 'search-turn:0:user');
  userUnit.setAttribute('data-chatgpt-search-message-ids', 'search-user');
  const userText = document.createElement('div');
  userText.className = 'whitespace-pre-wrap';
  userText.textContent = 'Search unit question';
  userUnit.append(userText);
  const assistantUnit = document.createElement('div');
  assistantUnit.setAttribute('data-chatgpt-search-unit-key', 'search-turn:2:assistant');
  assistantUnit.setAttribute('data-chatgpt-selection-message-id', 'search-assistant');
  const prose = document.createElement('div');
  prose.setAttribute('data-markdown-text-style', 'assistant-message');
  prose.textContent = 'Search unit answer';
  assistantUnit.append(prose);
  turn.append(userUnit, assistantUnit);
  document.body.append(turn);

  expect(api.messages()).toEqual([
    expect.objectContaining({ id: 'search-user', role: 'user', text: 'Search unit question', turnId: 'search-turn' }),
    expect.objectContaining({ id: 'search-assistant', role: 'assistant', text: 'Search unit answer', turnId: 'search-turn' })
  ]);
});

describe('a restored handoff the app typed itself (#2379)', () => {
  beforeEach(() => {
    document.execCommand = (command, _ui, value) => {
      const selection = document.getSelection();
      if (document.activeElement !== box || !selection?.rangeCount) return false;
      const range = selection.getRangeAt(0);
      if (command === 'delete') { range.deleteContents(); return true; }
      if (command !== 'insertHTML') return false;
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      range.insertNode(template.content);
      return true;
    };
  });
  // A handoff holds shell commands, and a line that ends in a backslash is a line continuation. The editor shows
  // the line break as <br>, which textContent drops, so the backslash lost the newline it was written before.
  it.each([
    ['a line that ends in a backslash', 'Run the build:\nnpm run build \\\n  --watch\n\nDone.'],
    ['two lines and a backslash at the end of the first', 'First line \\\nSecond line'],
    ['plain paragraphs', 'First paragraph.\n\nSecond paragraph.']
  ])('clears its own handoff with %s', (_name, body) => {
    const handoff = `[[CLF-HANDOFF:abcdefghijklmnopqrst]]\n\n${body}`;
    expect(api.insertPrompt(handoff, true)).toBe(true);
    expect(box.textContent).not.toBe('');
    expect(api.clearResumeResidue()).toBe(true);
    expect(box.textContent).toBe('');
  });

  it('keeps a handoff that a person added to', () => {
    const handoff = '[[CLF-HANDOFF:abcdefghijklmnopqrst]]\n\nnpm run build \\\n  --watch';
    expect(api.insertPrompt(handoff, true)).toBe(true);
    box.append(' And one more thing.');
    expect(api.clearResumeResidue()).toBe(false);
    expect(box.textContent).toContain('And one more thing.');
  });
});

describe('one native HTML edit for prepared text', () => {
  beforeEach(() => {
    document.execCommand = (command, _ui, value) => {
      const selection = document.getSelection();
      if (command !== 'insertHTML' || document.activeElement !== box || !selection?.rangeCount) return false;
      const range = selection.getRangeAt(0);
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      range.insertNode(template.content);
      return true;
    };
  });
  it('hands a 96000-character multiline frame to the editor once without native per-line editing', () => {
    const value = ('Literal <abc> & "quoted" instructions.\n\n').repeat(2600).slice(0, 96000);
    const nativeEdit = vi.spyOn(document, 'execCommand');
    const events = vi.spyOn(document, 'dispatchEvent');
    const pasted = vi.fn(); box.addEventListener('paste', pasted);
    expect(api.insertPrompt(value, true)).toBe(true);
    expect(nativeEdit).toHaveBeenCalledOnce();
    expect(nativeEdit).toHaveBeenCalledWith('insertHTML', false, expect.any(String));
    expect(events).not.toHaveBeenCalled();
    expect(pasted).not.toHaveBeenCalled();
    expect(box.querySelectorAll('p')).toHaveLength(0);
    expect(box.querySelector('abc')).toBeNull();
    expect(box.innerHTML.replaceAll('<br>', '\n')).toContain('&lt;abc&gt;');
    expect(box.textContent!.replace(/\s/g, '')).toBe(value.replace(/\s/g, ''));
  });
  it('preserves an existing draft when native editing refuses it without falling back', () => {
    const nativeEdit = vi.fn(() => false); document.execCommand = nativeEdit;
    expect(api.insertPrompt('replacement', true)).toBe(false);
    expect(box.textContent).toBe('Exact app prompt');
    expect(nativeEdit).toHaveBeenCalledOnce();
  });
  it.each(['replace', 'append', 'empty'] as const)('uses the browser range for one %s edit even when a cold custom paste handler drops text', mode => {
    const original = mode === 'empty' ? '' : 'Original draft';
    box.textContent = original;
    const pasted = vi.fn((event: Event) => event.preventDefault());
    box.addEventListener('paste', pasted);
    const nativeEdit = vi.spyOn(document, 'execCommand');
    expect(api.insertPrompt('Replacement', mode === 'append' ? 'append' : true)).toBe(true);
    expect(nativeEdit).toHaveBeenCalledOnce();
    expect(pasted).not.toHaveBeenCalled();
    expect(box.textContent).toBe(mode === 'append' ? original + 'Replacement' : 'Replacement');
  });
  it('does not edit a host replaced while it takes focus', () => {
    const nativeEdit = vi.spyOn(document, 'execCommand');
    box.focus = () => box.replaceWith(box.cloneNode(true));
    expect(api.insertPrompt('Replacement', true)).toBe(false);
    expect(nativeEdit).not.toHaveBeenCalled();
    expect(document.getElementById('prompt-textarea')!.textContent).toBe('Exact app prompt');
  });
  it.each(['refused', 'modified', 'replaced', 'exception'])('reports only bounded predicate metadata for %s insertion', kind => {
    const secret = 'PRIVATE authored prompt';
    document.execCommand = () => {
      if (kind === 'refused') return false;
      if (kind === 'modified') box.textContent = 'Other text';
      if (kind === 'replaced') box.replaceWith(box.cloneNode(true));
      if (kind === 'exception') throw new Error(secret);
      return true;
    };
    const failure = vi.fn();
    expect(api.insertPrompt(secret, true, failure)).toBe(false);
    expect(failure).toHaveBeenCalledOnce();
    const reason = failure.mock.calls[0]![0];
    expect(reason).toBe({ refused: 'native_edit_rejected', modified: 'text_mismatch', replaced: 'editor_replaced', exception: 'insertion_exception' }[kind]);
    expect(reason).not.toContain(secret);
    expect(reason).not.toContain('Other text');
  });
  it('restores an originally empty draft through one native inline edit', () => {
    const nativeEdit = vi.spyOn(document, 'execCommand');
    expect(api.insertPrompt('', true)).toBe(true);
    expect(box.textContent).toBe('');
    expect(nativeEdit).toHaveBeenCalledOnce();
    expect(nativeEdit).toHaveBeenCalledWith('insertHTML', false, '<br>');
  });
  it('refuses another draft before native editing', () => {
    const nativeEdit = vi.spyOn(document, 'execCommand');
    expect(api.insertPrompt('replacement')).toBe(false);
    expect(nativeEdit).not.toHaveBeenCalled();
  });
  it('retains the exact editor lease through paragraph normalization but rejects changed content and remounts', () => {
    box.textContent = 'First line\nSecond line';
    const draft = api.captureComposerDraft(box.textContent);
    box.innerHTML = '<p>First line</p><p>Second line</p>';
    expect(draft.current()).toBe(true);
    box.lastElementChild!.textContent = 'Different line';
    expect(draft.current()).toBe(false);
    box.innerHTML = '<p>First line</p><p>Second line</p>';
    box.replaceWith(box.cloneNode(true));
    expect(draft.current()).toBe(false);
    draft.dispose();
  });

  // #2644: a goal helper message is text only, yet ChatGPT's composer host can carry an aria-busy element
  // (a spinner, a disabled Send) and the lease then refused with "The composer changed".
  describe('busy composer markers (#2644)', () => {
    const host = () => document.querySelector('form')!;
    const busy = () => { const node = document.createElement('div'); node.setAttribute('aria-busy', 'true'); host().append(node); return node; };
    const tile = () => {
      const node = document.createElement('button'); node.type = 'button'; node.setAttribute('aria-label', 'Remove file 1: app.webp');
      node.addEventListener('click', () => node.remove()); host().append(node); return node;
    };
    it('keeps a text-only draft current while an aria-busy element is in the composer host', async () => {
      const draft = api.captureComposerDraft('Exact app prompt');
      busy();
      expect(draft.current()).toBe(true);
      expect(draft.currentFailure()).toBeNull();
      document.execCommand = command => { if (command === 'delete') box.replaceChildren(); return true; };
      expect(await draft.clear()).toBe(true);
      draft.dispose();
    });
    it('refuses a draft that holds attachments while the composer is aria-busy, and names it', () => {
      const draft = api.captureComposerDraft('Exact app prompt');
      draft.attachments([tile()]);
      expect(draft.current()).toBe(true);
      const marker = busy();
      expect(draft.current()).toBe(false);
      expect(draft.currentFailure()).toBe('composer-draft-upload-busy');
      marker.remove();
      expect(draft.current()).toBe(true);
      draft.dispose();
    });
    it('does not clear a draft that holds attachments while the composer is aria-busy', async () => {
      const draft = api.captureComposerDraft('Exact app prompt');
      const node = tile(); draft.attachments([node]);
      busy();
      expect(await draft.clear()).toBe(false);
      expect(node.isConnected).toBe(true); expect(box.textContent).toBe('Exact app prompt');
      draft.dispose();
    });
    it.each(['[role="progressbar"]', '[data-inline-file-uploading]'])('still refuses a text-only draft while %s is in the composer host', selector => {
      const draft = api.captureComposerDraft('Exact app prompt');
      const marker = document.createElement('div');
      if (selector.startsWith('[role')) marker.setAttribute('role', 'progressbar'); else marker.setAttribute('data-inline-file-uploading', '');
      host().append(marker);
      expect(draft.current()).toBe(false);
      expect(draft.currentFailure()).toBe('composer-draft-upload-progress');
      draft.dispose();
    });
    it('still refuses a draft with attachments while a progressbar shows', () => {
      const draft = api.captureComposerDraft('Exact app prompt');
      draft.attachments([tile()]);
      const marker = document.createElement('div'); marker.setAttribute('role', 'progressbar'); host().append(marker);
      expect(draft.current()).toBe(false);
      expect(draft.currentFailure()).toBe('composer-draft-upload-progress');
      draft.dispose();
    });
    it('reports an attachment tile the lease does not own', () => {
      const draft = api.captureComposerDraft('Exact app prompt');
      tile();
      expect(draft.current()).toBe(false);
      expect(draft.currentFailure()).toBe('composer-draft-file-tiles-changed');
      draft.dispose();
    });
    it('still revokes a busy-tolerant text-only draft after a text change or a remount', () => {
      const draft = api.captureComposerDraft('Exact app prompt');
      busy();
      expect(draft.current()).toBe(true);
      box.textContent = 'Different';
      expect(draft.currentFailure()).toBe('attachment-draft-changed-text');
      box.textContent = 'Exact app prompt';
      box.replaceWith(box.cloneNode(true));
      expect(draft.current()).toBe(false);
      expect(draft.currentFailure()).toBe('attachment-draft-changed-editor-replaced');
      draft.dispose();
    });
    it('still revokes a busy-tolerant text-only draft after a trusted user edit', () => {
      const host = document.querySelector('form')!;
      const listen = vi.spyOn(host, 'addEventListener');
      const draft = api.captureComposerDraft('Exact app prompt');
      busy();
      expect(draft.current()).toBe(true);
      // JSDOM cannot synthesize trusted browser events. Exercise the captured listener's predicate.
      const handler = listen.mock.calls.find(([type]) => type === 'pointerdown')?.[1] as EventListener;
      expect(handler).toBeTypeOf('function');
      handler.call(host, { isTrusted: true } as Event);
      expect(draft.current()).toBe(false);
      expect(draft.currentFailure()).toBe('attachment-draft-changed-trusted-interaction');
      draft.dispose(); listen.mockRestore();
    });
    it('reports a revoked target before any busy marker', () => {
      let live = true;
      const draft = api.captureComposerDraft('Exact app prompt', () => live);
      busy(); live = false;
      expect(draft.current()).toBe(false);
      expect(draft.currentFailure()).toBe('attachment-draft-changed-target-revoked');
      draft.dispose();
    });
  });
});

describe('a workspace page kept mounted behind the current one', () => {
  // Measured 2026-10-01: a tab opened on /c/<id> and moved into its Project keeps the first page
  // mounted under display:none, editor and header included. Two editors meant no composer at all,
  // so the tab could neither send nor enter its Project.
  function keptPage(shown = false) {
    const kept = document.createElement('div');
    kept.setAttribute('data-app-shell-page-surface', 'true');
    if (!shown) kept.style.display = 'none';
    kept.innerHTML = '<form><div id="prompt-textarea" contenteditable="true">Old page</div><button type="button" data-testid="send-button">Send</button></form>';
    document.body.prepend(kept);
    return kept;
  }
  it('takes the rendered editor and its own Send', async () => {
    keptPage();
    expect(api.composer()).toBe(box);
    let clicked = false;
    button.addEventListener('click', () => { clicked = true; user('Exact app prompt'); box.replaceChildren(); });
    expect(await api.send()).toBe(true);
    expect(clicked).toBe(true);
  });
  it.each([
    ['display', 'none'],
    ['visibility', 'hidden']
  ] as const)('ignores a model-transition editor hidden only by computed %s', (property, value) => {
    const stale = document.createElement('div');
    stale.style[property] = value;
    stale.innerHTML = '<form><div id="prompt-textarea" contenteditable="true">Old transition editor</div></form>';
    document.body.prepend(stale);
    expect(api.composer()).toBe(box);
  });
  it("reads only this page's turns, not those of an earlier page kept undisplayed", () => {
    // After a Project resume the tab keeps the source chat hidden; its turns are another chat's.
    const kept = keptPage();
    const old = document.createElement('section');
    old.setAttribute('data-testid', 'conversation-turn-1'); old.setAttribute('data-turn', 'user'); old.setAttribute('data-turn-id', 'old-turn');
    const oldMessage = document.createElement('div');
    oldMessage.setAttribute('data-message-id', 'old-message'); oldMessage.setAttribute('data-message-author-role', 'user');
    oldMessage.textContent = 'Source chat question'; old.append(oldMessage); kept.append(old);
    user('Resumed chat question');
    expect(api.messages().map(message => message.text)).toEqual(['Resumed chat question']);
  });
  it('still refuses two displayed editors', () => {
    keptPage(true);
    expect(api.composer()).toBeNull();
  });
});

describe('native Project entry readiness', () => {
  const entry = { id: 'g-p-11111111222233334444555555555555', sourceConversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
  const projectUrl = `https://chatgpt.com/g/${entry.id}-example/project`;
  function sourceLink(markup = `<a href="${projectUrl}"><span data-testid="project-folder-icon"></span>Project</a>`) {
    dom.reconfigure({ url: `https://chatgpt.com/c/${entry.sourceConversationId}` });
    const header = document.createElement('header');
    header.innerHTML = markup;
    document.body.prepend(header);
    return header.querySelector('a')!;
  }

  function sidebarProjectRow(id = entry.id, label = 'Example Academy') {
    const row = document.createElement('div');
    row.setAttribute('data-sidebar-project-mode', 'chatgpt');
    row.setAttribute('data-app-action-sidebar-project-row', '');
    row.setAttribute('data-app-action-sidebar-project-id', id);
    row.setAttribute('data-app-action-sidebar-project-label', label);
    row.setAttribute('role', 'button');
    row.setAttribute('aria-expanded', 'true');
    row.innerHTML = `<button type="button" data-uniform aria-haspopup="menu" aria-label="Projektaktionen für ${label}"></button>
      <span style="opacity:0"><button type="button" data-uniform aria-label="Neuer Chat in ${label}"></button></span>`;
    return row;
  }

  it('enters through the exact native Project new-chat button when the new shell has no home link', async () => {
    dom.reconfigure({ url: `https://chatgpt.com/g/${entry.id}-example/c/${entry.sourceConversationId}` });
    box.textContent = '';
    const sidebar = document.createElement('nav');
    const wanted = sidebarProjectRow();
    const foreign = sidebarProjectRow('g-p-99999999888877776666555555555555');
    const hidden = sidebarProjectRow();
    hidden.style.display = 'none';
    sidebar.append(foreign, hidden, wanted);
    document.body.prepend(sidebar);
    const newChat = wanted.querySelectorAll('button')[1]!;
    const clicks = vi.fn(() => { dom.reconfigure({ url: projectUrl }); });
    const otherClicks = vi.fn();
    newChat.addEventListener('click', clicks);
    for (const node of sidebar.querySelectorAll('button')) {
      if (node !== newChat) node.addEventListener('click', otherClicks);
    }
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await entered).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(otherClicks).not.toHaveBeenCalled();
  });

  it('refuses ambiguous native Project new-chat buttons rather than guessing', async () => {
    dom.reconfigure({ url: `https://chatgpt.com/c/${entry.sourceConversationId}` });
    box.textContent = '';
    const row = sidebarProjectRow();
    row.append(row.querySelectorAll('button')[1]!.cloneNode(true));
    document.body.prepend(row);
    const clicks = vi.fn();
    row.querySelectorAll('button').forEach(button => button.addEventListener('click', clicks));
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await entered).toBe(false);
    expect(clicks).not.toHaveBeenCalled();
    expect(failure).toHaveBeenCalledWith('source-ready-timeout:last=candidate-count-2:links=0:rows=1:buttons=2');
  });

  // #2567, #2643, #2668: `candidate-count-0` could not tell a missing Project row from a present row whose
  // new-chat button failed the checks. The counts after it say which, and nothing else about the page.
  it('tells a visible exact Project row without an eligible new-chat button from no row at all, and clicks nothing', async () => {
    dom.reconfigure({ url: `https://chatgpt.com/c/${entry.sourceConversationId}` });
    box.textContent = '';
    const row = sidebarProjectRow();
    // The button's name no longer contains the Project's label, so it is not the new-chat action.
    row.querySelectorAll('button')[1]!.setAttribute('aria-label', 'Neuer Chat');
    document.body.prepend(row);
    const clicks = vi.fn();
    row.querySelectorAll('button').forEach(button => button.addEventListener('click', clicks));
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await entered).toBe(false);
    expect(clicks).not.toHaveBeenCalled();
    expect(dom.window.location.pathname).toBe(`/c/${entry.sourceConversationId}`);
    expect(failure).toHaveBeenCalledTimes(1);
    const reason = failure.mock.calls[0]![0] as string;
    expect(reason.startsWith('source-ready-timeout:last=candidate-count-0')).toBe(true);
    expect(reason).toBe('source-ready-timeout:last=candidate-count-0:links=0:rows=1:buttons=0');
  });

  it('reports no Project row when the only rows are another Project or hidden', async () => {
    dom.reconfigure({ url: `https://chatgpt.com/c/${entry.sourceConversationId}` });
    box.textContent = '';
    const sidebar = document.createElement('nav');
    const hidden = sidebarProjectRow();
    hidden.style.display = 'none';
    sidebar.append(sidebarProjectRow('g-p-99999999888877776666555555555555'), hidden);
    document.body.prepend(sidebar);
    const clicks = vi.fn();
    sidebar.querySelectorAll('button').forEach(button => button.addEventListener('click', clicks));
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await entered).toBe(false);
    expect(clicks).not.toHaveBeenCalled();
    expect(failure).toHaveBeenCalledWith('source-ready-timeout:last=candidate-count-0:links=0:rows=0:buttons=0');
  });

  it('keeps the old count as the prefix and clamps only the appended counts, naming nothing of the page', async () => {
    dom.reconfigure({ url: `https://chatgpt.com/c/${entry.sourceConversationId}` });
    box.textContent = '';
    const sidebar = document.createElement('nav');
    for (let index = 0; index < 120; index++) sidebar.append(sidebarProjectRow(entry.id, 'Secret Project Name'));
    document.body.prepend(sidebar);
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await entered).toBe(false);
    const reason = failure.mock.calls[0]![0] as string;
    expect(reason).toBe('source-ready-timeout:last=candidate-count-120:links=0:rows=99:buttons=0');
    expect(reason).toMatch(/^[a-z][a-z0-9 _:=-]{0,79}$/);
    expect(reason).not.toContain('Secret');
    expect(reason).not.toContain(entry.id);
  });

  it('reveals the collapsed sidebar and Projects section once before entering the exact Project', async () => {
    dom.reconfigure({ url: `https://chatgpt.com/c/${entry.sourceConversationId}` });
    box.textContent = '';
    const opener = document.createElement('button');
    opener.setAttribute('data-testid', 'open-sidebar-button');
    opener.setAttribute('aria-expanded', 'false');
    document.body.prepend(opener);
    const section = document.createElement('section');
    section.setAttribute('data-app-action-sidebar-section', '');
    section.setAttribute('data-app-action-sidebar-section-heading', 'Projects');
    section.setAttribute('data-app-action-sidebar-section-collapsed', 'true');
    section.innerHTML = '<button data-app-action-sidebar-section-toggle aria-expanded="false">Projekte</button>';
    const toggle = section.querySelector('button')!;
    const row = sidebarProjectRow();
    const openSidebar = vi.fn(() => { opener.remove(); document.body.prepend(section); });
    const openProjects = vi.fn(() => {
      section.setAttribute('data-app-action-sidebar-section-collapsed', 'false');
      toggle.setAttribute('aria-expanded', 'true');
      section.append(row);
    });
    const newChat = vi.fn(() => { dom.reconfigure({ url: projectUrl }); });
    opener.addEventListener('click', openSidebar);
    toggle.addEventListener('click', openProjects);
    row.querySelectorAll('button')[1]!.addEventListener('click', newChat);
    expect(await api.enterProject(entry)).toBe(true);
    expect(openSidebar).toHaveBeenCalledTimes(1);
    expect(openProjects).toHaveBeenCalledTimes(1);
    expect(newChat).toHaveBeenCalledTimes(1);
  });

  it('waits for the mounted source editor before spending its one native click', async () => {
    const link = sourceLink();
    box.textContent = '';
    box.remove();
    const clicks = vi.fn((event: Event) => event.preventDefault());
    link.addEventListener('click', clicks);
    const entered = api.enterProject(entry);
    // The native header can mount before its source chat. A premature click can be
    // swallowed while the provider is hydrating, leaving the one-click attempt spent.
    await Promise.resolve();
    expect(clicks).not.toHaveBeenCalled();
    link.addEventListener('click', () => {
      dom.reconfigure({ url: projectUrl });
      box.replaceWith(box.cloneNode(true));
    });
    document.querySelector('form')!.prepend(box);
    expect(await entered).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the October 2026 header link', `<a href="/g/${entry.id}/project" data-discover="true"><span><span><svg></svg></span><span>Homelab</span></span></a>`]
  ])('enters through %s, which no longer carries the folder icon test id', async (_shape, markup) => {
    // Measured 2026-10-01: every Compact & resume from a Project chat failed with "could not
    // open the source Project" because the header link lost data-testid="project-folder-icon".
    const link = sourceLink(markup);
    box.textContent = '';
    link.addEventListener('click', event => { event.preventDefault(); dom.reconfigure({ url: projectUrl }); box.replaceWith(box.cloneNode(true)); });
    expect(await api.enterProject(entry)).toBe(true);
  });

  it('enters through the current Project chrome link when it is no longer inside header or banner', async () => {
    // Measured 2026-10-04: the native Project-home link is still exact and same-origin, but
    // ChatGPT moved it out of both <header> and [role="banner"]. Restricting discovery to those
    // two old shells leaves zero candidates and Compact & resume fails before Send.
    dom.reconfigure({ url: `https://chatgpt.com/c/${entry.sourceConversationId}` });
    const chrome = document.createElement('div');
    chrome.innerHTML = `<a href="/g/${entry.id}/project" data-discover="true"><span>Homelab</span></a>`;
    document.body.prepend(chrome);
    const link = chrome.querySelector('a')!;
    box.textContent = '';
    const clicks = vi.fn((event: Event) => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      box.replaceWith(box.cloneNode(true));
    });
    link.addEventListener('click', clicks);
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await entered).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it('never uses an exact Project-home link rendered only inside a conversation turn', async () => {
    dom.reconfigure({ url: `https://chatgpt.com/c/${entry.sourceConversationId}` });
    user('Earlier turn');
    const turn = document.querySelector('section[data-testid^="conversation-turn"]')!;
    const transcriptLink = document.createElement('a');
    transcriptLink.href = `/g/${entry.id}/project`;
    transcriptLink.textContent = 'Project link quoted in chat';
    turn.querySelector('[data-message-author-role="user"]')!.append(transcriptLink);
    const transcriptClicks = vi.fn((event: Event) => event.preventDefault());
    transcriptLink.addEventListener('click', transcriptClicks);
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transcriptClicks).not.toHaveBeenCalled();
    expect(await entered).toBe(false);
  });

  it('accepts the Project home when ChatGPT keeps the same editor element', async () => {
    // Measured 2026-10-01: from a Project chat, the header link leads to the Project home in
    // the same editor element. Waiting for a new editor failed every Compact & resume there.
    const link = sourceLink(`<a href="/g/${entry.id}/project"><span>Homelab</span></a>`);
    box.textContent = '';
    user('Earlier turn');
    const turn = document.querySelector('section[data-testid^="conversation-turn"]')!;
    const kept = box;
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: `https://chatgpt.com/g/${entry.id}/project` });
      dom.window.setTimeout(() => turn.remove(), 300);
    });
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(200);
    // Still the source's turns on screen: not entered yet.
    let settled = false; void entered.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await entered).toBe(true);
    expect(document.getElementById('prompt-textarea')).toBe(kept);
  });

  it('enters while turns of an earlier page stay mounted but undisplayed', async () => {
    // Measured 2026-10-01: the app's tab keeps its redirect steps as hidden pages, turns included.
    const link = sourceLink(`<a href="/g/${entry.id}/project"><span>Homelab</span></a>`);
    box.textContent = '';
    user('Earlier turn');
    const turn = document.querySelector('section[data-testid^="conversation-turn"]')!;
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: `https://chatgpt.com/g/${entry.id}/project` });
      const kept = document.createElement('div');
      kept.setAttribute('data-app-shell-page-surface', 'true'); kept.style.display = 'none';
      turn.replaceWith(kept); kept.append(turn);
    });
    expect(await api.enterProject(entry)).toBe(true);
    expect(turn.isConnected).toBe(true);
  });

  it('ignores the header of an earlier page ChatGPT keeps undisplayed', async () => {
    // Measured 2026-10-01: a replacement tab's header held the Project link twice, one on a kept,
    // undisplayed page. Counting both refused the only real link and the resume failed.
    const link = sourceLink(`<div data-app-shell-page-surface="true" style="display:none"><a href="/g/${entry.id}/project"><span>Homelab</span></a></div><a href="/g/${entry.id}/project"><span>Homelab</span></a>`);
    const shown = document.querySelectorAll('header a')[1]!;
    box.textContent = '';
    const clicks = vi.fn((event: Event) => { event.preventDefault(); dom.reconfigure({ url: `https://chatgpt.com/g/${entry.id}/project` }); });
    shown.addEventListener('click', clicks);
    expect(await api.enterProject(entry)).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    void link;
  });

  it('refuses two header links to the same Project instead of guessing', async () => {
    const link = sourceLink(`<a href="/g/${entry.id}/project"><span>A</span></a><a href="/g/${entry.id}/project"><span>B</span></a>`);
    box.textContent = '';
    const clicks = vi.fn((event: Event) => event.preventDefault());
    document.querySelectorAll('header a').forEach(node => node.addEventListener('click', clicks));
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith('source-ready-timeout:last=candidate-count-2:links=2:rows=0:buttons=0');
    expect(clicks).not.toHaveBeenCalled();
    void link;
  });

  it('gives the native transition its own deadline after source loading', async () => {
    const link = sourceLink();
    box.textContent = '';
    box.remove();
    let clicks = 0;
    link.addEventListener('click', event => {
      event.preventDefault(); clicks++;
      dom.window.setTimeout(() => {
        dom.reconfigure({ url: projectUrl });
        box.replaceWith(box.cloneNode(true));
      }, 2_000);
    });
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(clicks).toBe(0);
    document.querySelector('form')!.prepend(box);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await entered).toBe(true);
    expect(clicks).toBe(1);
  });

  it('lets a large source chat take longer than the transition deadline to load (#212)', async () => {
    // The published reproduction: a source ready at 13 s failed against the old shared 12 s.
    const link = sourceLink();
    box.textContent = '';
    box.remove();
    let clicks = 0;
    link.addEventListener('click', event => {
      event.preventDefault(); clicks++;
      dom.window.setTimeout(() => { dom.reconfigure({ url: projectUrl }); box.replaceWith(box.cloneNode(true)); }, 2_000);
    });
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(clicks).toBe(0);
    document.querySelector('form')!.prepend(box);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await entered).toBe(true);
    expect(clicks).toBe(1);
  });

  it('still gives up on a native transition that does not arrive within its own deadline', async () => {
    const link = sourceLink();
    let clicks = 0;
    link.addEventListener('click', event => { event.preventDefault(); clicks++; });
    box.textContent = '';
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(clicks).toBe(1);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith('transition-timeout:last=source-route');
  });

  it('clicks again when ChatGPT rewrites the source route under the first click', async () => {
    // Measured 2026-10-10: a replacement tab opens /c/<id>; ChatGPT rewrites it to /g/<id>/c/<chat>
    // and then to /g/<id>-<name>/c/<chat>. A click between the two was taken by the router and
    // dropped by the second rewrite, so the entry timed out on the source chat (8 of 14 attempts).
    const link = sourceLink(`<a href="/g/${entry.id}/project"><span>Homelab</span></a>`);
    box.textContent = '';
    let clicks = 0;
    link.addEventListener('click', event => {
      event.preventDefault(); clicks++;
      if (clicks === 1) {
        // The router's own rewrite takes this click away.
        dom.window.setTimeout(() => dom.reconfigure({ url: `https://chatgpt.com/g/${entry.id}-homelab/c/${entry.sourceConversationId}` }), 200);
        return;
      }
      dom.reconfigure({ url: projectUrl });
    });
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await entered).toBe(true);
    expect(clicks).toBe(2);
  });

  it('stops clicking after two rewrites and still gives up within the transition deadline', async () => {
    const link = sourceLink(`<a href="/g/${entry.id}/project"><span>Homelab</span></a>`);
    box.textContent = '';
    let clicks = 0;
    link.addEventListener('click', event => {
      event.preventDefault(); clicks++;
      dom.window.setTimeout(() => dom.reconfigure({ url: `https://chatgpt.com/g/${entry.id}-v${clicks}/c/${entry.sourceConversationId}` }), 100);
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(await entered).toBe(false);
    expect(clicks).toBe(3);
    expect(failure).toHaveBeenCalledWith(expect.stringMatching(/^transition-timeout:last=source-route/));
  });

  it('reports a Project route whose editor never becomes ready after the one click', async () => {
    const link = sourceLink();
    box.textContent = '';
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      box.remove();
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith('transition-timeout:last=composer-not-ready:draft=no-editor:clears=0:chips=0');
  });

  it.each(['aria-hidden', 'inert', 'visible'] as const)(
    'does not mistake a retained legacy editor for the current rich Project editor (%s)', async state => {
      const link = sourceLink();
      box.textContent = '';
      const oldForm = box.closest('form')!;
      let currentEditor!: HTMLElement;
      link.addEventListener('click', event => {
        event.preventDefault();
        dom.reconfigure({ url: projectUrl });
        // The current native editor has no prompt-textarea id. A retained
        // source editor can still contain text, even while its route is gone.
        box.textContent = 'Retained source draft';
        if (state === 'aria-hidden') oldForm.setAttribute('aria-hidden', 'true');
        if (state === 'inert') oldForm.setAttribute('inert', '');
        const form = document.createElement('form');
        form.setAttribute('data-chatgpt-composer', '');
        form.innerHTML = '<div contenteditable="true" role="textbox" data-composer-markdown class="ProseMirror"><p data-empty-paragraph="true"><br class="ProseMirror-trailingBreak"></p></div>';
        document.body.append(form);
        currentEditor = form.firstElementChild as HTMLElement;
      });
      const failure = vi.fn();
      const entered = api.enterProject(entry, undefined, failure);
      await vi.advanceTimersByTimeAsync(12_500);
      expect(await entered).toBe(state !== 'visible');
      expect(api.composer()).toBe(state === 'visible' ? null : currentEditor);
      expect(box.textContent).toBe('Retained source draft');
      if (state !== 'visible') expect(failure).not.toHaveBeenCalled();
    });

  it('refuses Project entry and insertion when two visible native composers are empty', async () => {
    const link = sourceLink();
    box.textContent = '';
    const oldClick = vi.fn(), newClick = vi.fn();
    button.addEventListener('click', oldClick);
    let rich!: HTMLElement;
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      const form = document.createElement('form');
      form.innerHTML = '<div contenteditable="true" role="textbox" data-composer-markdown></div><button type="button" data-testid="send-button">Send</button>';
      document.body.append(form);
      rich = form.firstElementChild as HTMLElement;
      form.querySelector('button')!.addEventListener('click', newClick);
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith(expect.stringContaining('composer-not-ready'));
    expect(api.composer()).toBeNull();
    expect(api.insertPrompt('Do not submit')).toBe(false);
    expect(await api.send()).toBe(false);
    expect(box.textContent).toBe('');
    expect(rich.textContent).toBe('');
    expect(oldClick).not.toHaveBeenCalled();
    expect(newClick).not.toHaveBeenCalled();
  });

  // #2068: within one tab ChatGPT keeps the Project home's text after it was sent, so the next resume
  // found its predecessor's brief there and gave up. Only a brief this page typed itself, unchanged, is
  // cleared (CodeRabbit on #2069); anything else stays and the entry fails as before.
  it.each([
    ['a brief this page typed', 'own', true],
    ['the same brief with a hard line break ChatGPT escaped', 'escaped', true],
    ['that brief with a person\'s note added', 'edited', false],
    ['a brief this page never typed', 'foreign', false],
    ['a person\'s own words', 'person', false]
  ] as const)('on the Project home, clears %s only when it is the app\'s own', async (_name, kind, cleared) => {
    const { resumeBootstrapText } = await import('../src/main/session/handoff.js');
    const brief = resumeBootstrapText('# TASK — the original goal\n\nShip the mail service.', 'pTYR0VjLJ5Xtz2FHFqajqA');
    document.execCommand = (command: string, _ui?: boolean, value?: string) => {
      const selection = document.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range) return false;
      if (command === 'delete') { range.deleteContents(); return true; }
      if (command !== 'insertHTML') return false;
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      range.insertNode(template.content);
      return true;
    };
    const link = sourceLink();
    box.textContent = '';
    // The previous resume, typed and sent from this page.
    if (kind !== 'foreign') { expect(api.insertPrompt(brief, true)).toBe(true); box.textContent = ''; }
    // A hard line break inside one paragraph: ChatGPT stores it as a backslash before the line feed.
    const left = kind === 'escaped' ? brief.replace(']]\n\n', ']]\\\n') : kind === 'edited' ? `${brief}\n\nAlso check the SMTP port.`
      : kind === 'person' ? 'Remember to ask about the SMTP port' : brief;
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      box.replaceChildren(...left.split(/\n\n/).map(part => { const p = document.createElement('p'); p.textContent = part; return p; }));
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(await entered).toBe(cleared);
    if (cleared) expect(box.textContent).toBe('');
    else {
      // What kept it is said in the reason (#2159): a person's words and a brief this page never typed are not the same thing.
      // A brief also says how long the kept draft is and how many briefs this page remembers typing, with their
      // lengths, never any of the text: a draft that is not one of those lengths was rewritten on its way back.
      const compact = (text: string) => text.replace(/\\(?=\r?\n)/g, '').replace(/\\(?=[!-/:-@[-`{-~])/g, '').replace(/\s+/g, '');
      const size = kind === 'person' ? '' : kind === 'foreign' ? `:len=${compact(left).length}:typed=0`
        : `:len=${compact(left).length}:typed=1:lens=${compact(brief).length}`;
      expect(failure).toHaveBeenCalledWith(`transition-timeout:last=composer-not-ready:draft=${kind === 'person' ? 'other' : 'brief-foreign'}:clears=0:chips=0${size}`);
      expect(box.textContent?.length).toBeGreaterThan(0);
    }
  });
  it('names the lengths of the four briefs this page typed most recently, newest first, when it keeps a brief (#2159)', async () => {
    const { resumeBootstrapText } = await import('../src/main/session/handoff.js');
    const brief = resumeBootstrapText('# TASK — the original goal\n\nShip the mail service.', 'pTYR0VjLJ5Xtz2FHFqajqA');
    dom.window.localStorage.setItem('clf-typed-briefs-v1', JSON.stringify(['101:a', '102:b', '103:c', '104:d', '105:e']));
    const link = sourceLink();
    box.textContent = '';
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      box.replaceChildren(...brief.split(/\n\n/).map(part => { const p = document.createElement('p'); p.textContent = part; return p; }));
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith(`transition-timeout:last=composer-not-ready:draft=brief-foreign:clears=0:chips=0:len=${brief.replace(/\s+/g, '').length}:typed=5:lens=105/104/103/102`);
  });
  it('adds no numbers to a reason that is not about a draft the app knows, even when the editor holds a brief (#2159)', async () => {
    const { resumeBootstrapText } = await import('../src/main/session/handoff.js');
    const brief = resumeBootstrapText('# TASK — the original goal\n\nShip the mail service.', 'pTYR0VjLJ5Xtz2FHFqajqA');
    const link = sourceLink();
    box.textContent = '';
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      box.replaceChildren(...brief.split(/\n\n/).map(part => { const p = document.createElement('p'); p.textContent = part; return p; }));
      box.setAttribute('contenteditable', 'false');
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith('transition-timeout:last=composer-not-ready:draft=readonly:clears=0:chips=0');
  });
  it('lists a brief typed again as the newest one even when the page storage is unavailable (#2159)', async () => {
    const { resumeBootstrapText } = await import('../src/main/session/handoff.js');
    const first = resumeBootstrapText('# TASK — A\n\nShip.', 'pTYR0VjLJ5Xtz2FHFqajqA');
    const second = resumeBootstrapText('# TASK — B, a longer goal\n\nShip the mail service now.', 'pTYR0VjLJ5Xtz2FHFqajqA');
    const compact = (text: string) => text.replace(/\s+/g, '').length;
    expect(compact(first)).not.toBe(compact(second));
    document.execCommand = (command: string, _ui?: boolean, value?: string) => {
      const selection = document.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range) return false;
      if (command === 'delete') { range.deleteContents(); return true; }
      if (command !== 'insertHTML') return false;
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      range.insertNode(template.content);
      return true;
    };
    vi.spyOn(dom.window.Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage unavailable'); });
    vi.spyOn(dom.window.Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage unavailable'); });
    const link = sourceLink();
    box.textContent = '';
    for (const text of [first, second, first]) { expect(api.insertPrompt(text, true)).toBe(true); box.textContent = ''; }
    const kept = `${first}\n\nAlso check the SMTP port.`;
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      box.replaceChildren(...kept.split(/\n\n/).map(part => { const p = document.createElement('p'); p.textContent = part; return p; }));
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith(`transition-timeout:last=composer-not-ready:draft=brief-foreign:clears=0:chips=0:len=${compact(kept)}:typed=2:lens=${compact(first)}/${compact(second)}`);
  });

  // 2026-11-12 (Windows VM, Project chat started through the app): ChatGPT also keeps the Project home's text
  // after the app's FIRST message of a chat was sent from there (its context block, the message and the
  // connector mention's label). The next Compact & Resume in that Project found it, waited for an empty
  // editor and gave up: "could not open the source Project", every time. That message is the app's own, so
  // it is recognised like a brief; the mention label that follows it is allowed, a person's words are not.
  it.each([
    ['the first message of a chat this app typed, followed by its mention label', 'own', ' Chat On Steroids Core', true],
    ['that message with no label', 'own', '', true],
    ['that message followed by a label that is not this installation\'s connector', 'own', ' Some Other App', false],
    ['that message followed by a person\'s note', 'own', '\n\nAlso check the SMTP port, please, and then summarise what you found about the mail service in three short paragraphs for the team lead.', false],
    ['a first message this app never typed', 'foreign', ' Chat On Steroids Core', false]
  ] as const)('on the Project home, clears %s only when it is the app\'s own', async (_name, kind, suffix, cleared) => {
    const typed = '[[COS_CONTEXT:21006]]You are a coding agent working with the user.\n\nRoots: /project\n[[/COS_CONTEXT]]Compaction live test: reply with exactly PROJ-OK-1.';
    document.execCommand = (command: string, _ui?: boolean, value?: string) => {
      const selection = document.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range) return false;
      if (command === 'delete') { range.deleteContents(); return true; }
      if (command !== 'insertHTML') return false;
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      range.insertNode(template.content);
      return true;
    };
    const link = sourceLink();
    box.textContent = '';
    // The first message, typed and sent from this page; ChatGPT keeps its text on the Project home.
    if (kind === 'own') { expect(api.insertPrompt(typed, true)).toBe(true); box.textContent = ''; }
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      box.replaceChildren(...(typed + suffix).split(/\n\n/).map(part => { const p = document.createElement('p'); p.textContent = part; return p; }));
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(await entered).toBe(cleared);
    if (cleared) expect(box.textContent).toBe('');
    else {
      expect(failure).toHaveBeenCalledWith(expect.stringMatching(/^transition-timeout:last=composer-not-ready:draft=context-foreign:clears=0:chips=0:len=\d+:typed=\d+(:lens=\d+(\/\d+)*)?$/));
      expect(box.textContent?.length).toBeGreaterThan(0);
    }
  });

  // #2115: the page that typed a brief is gone (a reload, an app restart, another tab); ChatGPT still holds the
  // text in the Project home. The brief is the app's own whoever typed it, so it is recognised from storage.
  // ChatGPT may also put the draft back after it was cleared, so one clear is not enough.
  it.each([
    ['a brief an earlier page of this tab typed', 0, true],
    ['that brief put back twice while the source turns are still going away', 2, true],
    ['that brief put back four times (it stops, so a busy page cannot loop forever)', 4, false]
  ] as const)('on the Project home, clears %s', async (_name, restores, cleared) => {
    const { resumeBootstrapText } = await import('../src/main/session/handoff.js');
    const brief = resumeBootstrapText('# TASK — the original goal\n\nShip the mail service.', 'pTYR0VjLJ5Xtz2FHFqajqA');
    document.execCommand = (command: string, _ui?: boolean, value?: string) => {
      const selection = document.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range) return false;
      if (command === 'delete') { range.deleteContents(); return true; }
      if (command !== 'insertHTML') return false;
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      range.insertNode(template.content);
      return true;
    };
    box.textContent = '';
    expect(api.insertPrompt(brief, true)).toBe(true);
    box.textContent = '';
    // The page reloads: its memory of what it typed is gone, the stored fingerprint is not.
    dom.window.eval(source);
    api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
    const put = () => box.replaceChildren(...brief.split(/\n\n/).map(part => { const p = document.createElement('p'); p.textContent = part; return p; }));
    const link = sourceLink();
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      put();
      // The source chat's turns are still on the page for a moment, and ChatGPT puts the draft back meanwhile.
      user('Earlier turn');
      for (let index = 1; index <= restores; index++) setTimeout(() => { if (box.textContent === '') put(); }, 400 * index);
      setTimeout(() => { document.querySelector('[data-testid="conversation-turn-1"]')?.remove(); }, 400 * (restores + 1));
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(await entered).toBe(cleared);
    // The app knows this brief and still gave up: the reason says it was the limit on clears, not the recognition.
    if (!cleared) expect(failure).toHaveBeenCalledWith(expect.stringMatching(/^transition-timeout:last=composer-not-ready:draft=brief-own:clears=3:chips=0:len=\d+:typed=\d+(:lens=\d+(\/\d+)*)?$/));
  });

  // #2159 (2.1.53, the reporter's Project home): the draft ChatGPT keeps ends with the connector mention as a chip that
  // names the app as it is called now. An app renamed in ChatGPT shows under a name the app does not list, but the
  // chip carries the app's id, and the app proved that id is its own. Another app's chip is not.
  it.each([
    ['this installation\'s own app, renamed in ChatGPT', 'asdk_app_6ac261da79588191af4e6096fadeeee2', '', true, 'brief-own', 1],
    ['an app that is not this installation\'s', 'asdk_app_00000000000000000000000000000000', '', false, 'brief-foreign', 1],
    // CodeRabbit on #2185: the foreign chip's label would pass for a connector name once the own chip is gone.
    ['this installation\'s own app, renamed, and then another app named like a connector', 'asdk_app_6ac261da79588191af4e6096fadeeee2', 'Chat On Steroids Core', false, 'brief-foreign', 2]
  ] as const)('on the Project home, clears a brief that ends with the mention chip of %s only when its id is the app\'s own', async (_name, chipId, foreignLabel, cleared, kind, chips) => {
    const { resumeBootstrapText } = await import('../src/main/session/handoff.js');
    const brief = resumeBootstrapText('# TASK — the original goal\n\nShip the mail service.', 'pTYR0VjLJ5Xtz2FHFqajqA');
    document.execCommand = (command: string, _ui?: boolean, value?: string) => {
      const selection = document.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range) return false;
      if (command === 'delete') { range.deleteContents(); return true; }
      if (command !== 'insertHTML') return false;
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      range.insertNode(template.content);
      return true;
    };
    api.setConnectorApps({ core: [{ appId: 'asdk_app_6ac261da79588191af4e6096fadeeee2', linkId: null, name: 'Handoff Helper' }] });
    const link = sourceLink();
    box.textContent = '';
    expect(api.insertPrompt(brief, true)).toBe(true);
    box.textContent = '';
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      const paragraphs = brief.split(/\n\n/).map(part => { const p = document.createElement('p'); p.textContent = part; return p; });
      const chip = document.createElement('span');
      chip.setAttribute('app-mention-path', `app://${chipId}`);
      chip.setAttribute('data-prompt-link-href', `app://${chipId}`);
      chip.innerHTML = '<span class="Label">Handoff Helper</span>';
      paragraphs.at(-1)!.append(chip);
      if (foreignLabel) {
        const foreign = document.createElement('span');
        foreign.setAttribute('app-mention-path', 'app://asdk_app_00000000000000000000000000000000');
        foreign.setAttribute('data-prompt-link-href', 'app://asdk_app_00000000000000000000000000000000');
        foreign.innerHTML = `<span class="Label">${foreignLabel}</span>`;
        paragraphs.at(-1)!.append(foreign);
      }
      box.replaceChildren(...paragraphs);
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(await entered).toBe(cleared);
    if (cleared) expect(box.textContent).toBe('');
    else {
      expect(failure).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^transition-timeout:last=composer-not-ready:draft=${kind}:clears=0:chips=${chips}:len=\\d+:typed=1:lens=\\d+$`)));
      expect(box.textContent?.length).toBeGreaterThan(0);
    }
  });

  it('reports visible source turns as the last observation when the Project transition times out', async () => {
    const link = sourceLink();
    box.textContent = '';
    user('Earlier turn');
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith('transition-timeout:last=source-turns-remain');
  });

  // CodeRabbit on #2190: the source chat and the Project home are two places ChatGPT can put a draft back into. Three
  // clears spent in the source chat must not leave the Project home's restored brief without its own.
  it('clears a brief restored in the Project home even after three clears were spent in the source chat', async () => {
    const { resumeBootstrapText } = await import('../src/main/session/handoff.js');
    const brief = resumeBootstrapText('# TASK — the original goal\n\nShip the mail service.', 'pTYR0VjLJ5Xtz2FHFqajqA');
    const request = '[[CLF-HANDOFF:9cY6SN6A7R4hDbXp7mNVCg]]\n\nChat On Steroids is compacting this conversation. Write the handoff as one reply.';
    document.execCommand = (command: string, _ui?: boolean, value?: string) => {
      const selection = document.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range) return false;
      if (command === 'delete') { range.deleteContents(); return true; }
      if (command !== 'insertHTML') return false;
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      range.insertNode(template.content);
      return true;
    };
    const put = (text: string) => box.replaceChildren(...text.split(/\n\n/).map(part => { const p = document.createElement('p'); p.textContent = part; return p; }));
    box.textContent = '';
    expect(api.insertPrompt(brief, true)).toBe(true);
    box.textContent = '';
    expect(api.insertPrompt(request, true)).toBe(true);
    put(request);
    const link = sourceLink();
    // The Project link is not on the page yet, so the entry keeps waiting in the source chat while ChatGPT puts the
    // request back twice after the first clear: three clears in all, the whole budget.
    const parent = link.parentNode as Node;
    link.remove();
    setTimeout(() => parent.appendChild(link), 1_000);
    let clicked = false, restores = 2;
    const restore = setInterval(() => { if (!clicked && restores > 0 && box.textContent === '') { restores--; put(request); } }, 100);
    link.addEventListener('click', event => {
      event.preventDefault(); clicked = true;
      dom.reconfigure({ url: projectUrl });
      put(brief);
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(61_000);
    clearInterval(restore);
    const result = await entered;
    expect(failure.mock.calls).toEqual([]);
    expect(result).toBe(true);
    expect(box.textContent).toBe('');
  });

  // 2026-11-14 (Windows VM, second Compact & Resume in one Project, 2.1.53): ChatGPT put the handoff request the app had
  // just sent back into the source chat's composer as a draft. The entry waits for an empty source editor before its one
  // click, so it gave up after 60 s ("source-not-ready", nothing sent). A composer holding only the handoff request this
  // app typed, unchanged, is the app's own text like a brief: emptied; anything a person changed or wrote stays.
  it.each([
    ['the handoff request this app typed', 'own', true],
    ['that request with a person\'s words added', 'edited', false],
    ['a handoff request this app never typed', 'foreign', false]
  ] as const)('before the click, empties a source composer that holds %s only when it is the app\'s own', async (_name, kind, cleared) => {
    const typed = '[[CLF-HANDOFF:9cY6SN6A7R4hDbXp7mNVCg]]\n\nChat On Steroids is compacting this conversation. Write the handoff as one reply.';
    document.execCommand = (command: string, _ui?: boolean, value?: string) => {
      const selection = document.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range) return false;
      if (command === 'delete') { range.deleteContents(); return true; }
      if (command !== 'insertHTML') return false;
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      range.insertNode(template.content);
      return true;
    };
    const link = sourceLink();
    box.textContent = '';
    if (kind !== 'foreign') expect(api.insertPrompt(typed, true)).toBe(true);
    const left = kind === 'edited' ? `${typed}\n\nAlso list the open pull requests.` : typed;
    box.replaceChildren(...left.split(/\n\n/).map(part => { const p = document.createElement('p'); p.textContent = part; return p; }));
    let clicks = 0;
    link.addEventListener('click', event => {
      event.preventDefault(); clicks++;
      dom.reconfigure({ url: projectUrl });
      box.textContent = '';
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await entered).toBe(cleared);
    expect(clicks).toBe(cleared ? 1 : 0);
    if (!cleared) {
      expect(failure).toHaveBeenCalledWith(expect.stringMatching(/^source-ready-timeout:last=source-not-ready:draft=handoff-foreign:clears=0:chips=0:len=\d+:typed=\d+(:lens=\d+(\/\d+)*)?$/));
      expect(box.textContent?.length).toBeGreaterThan(0);
    }
  });

  it.each([
    ['missing', 'source-ready-timeout:last=source-not-ready:draft=no-editor:clears=0:chips=0'],
    ['draft', 'source-ready-timeout:last=source-not-ready:draft=other:clears=0:chips=0'],
    ['cancelled', 'current-lost'],
    ['foreign-route', 'wrong-route-before-click']
  ])('never clicks an unready or retired source: %s', async (reason, expectedFailure) => {
    const link = sourceLink();
    box.textContent = reason === 'draft' ? 'Keep my draft' : '';
    box.remove();
    let current = true;
    const clicks = vi.fn((event: Event) => event.preventDefault());
    link.addEventListener('click', clicks);
    const failure = vi.fn();
    const entered = api.enterProject(entry, () => current, failure);
    if (reason === 'cancelled') current = false;
    if (reason === 'foreign-route') dom.reconfigure({ url: 'https://chatgpt.com/c/bbbbbbbb-1111-4222-8333-444444444444' });
    if (reason !== 'missing') document.querySelector('form')!.prepend(box);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith(expectedFailure);
    expect(clicks).not.toHaveBeenCalled();
    if (reason === 'draft') expect(box.textContent).toBe('Keep my draft');
  });
});

describe('one native Send and bounded acceptance observation', () => {
  it.each([false, true])('retires only the unchanged accepted composer text (new draft: %s)', async edited => {
    document.execCommand = command => { if (command === 'delete') box.replaceChildren(); return true; };
    button.addEventListener('click', () => {
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      user('Exact app prompt');
      if (edited) box.textContent = 'My next unsent draft';
    });
    expect(await api.send()).toBe(true);
    expect(box.textContent).toBe(edited ? 'My next unsent draft' : '');
  });
  it('recognizes the live Stop answering composer-submit control without treating Start Voice as Stop', () => {
    button.dataset.testid = 'composer-submit-button'; button.setAttribute('aria-label', 'Stop answering');
    const clicked = vi.fn(); button.addEventListener('click', clicked);
    expect(api.stopGeneration(() => true)).toBe(true);
    expect(clicked).toHaveBeenCalledTimes(1);
    button.setAttribute('aria-label', 'Start Voice');
    expect(api.stopGeneration(() => true)).toBe(false);
  });
  it.each(['Remove file:', 'Remove file 1:'])('recognizes %s attachment-only drafts before helper cleanup', (label) => {
    box.textContent = '';
    expect(api.hasComposerAttachments()).toBe(false);
    const tile = document.createElement('button'); tile.setAttribute('aria-label', `${label} user.webp`);
    document.querySelector('form')!.append(tile);
    expect(api.hasComposerAttachments()).toBe(true);
    tile.remove();
    const upload = document.createElement('span'); upload.setAttribute('data-inline-file-uploading', '');
    document.querySelector('form')!.append(upload);
    expect(api.hasComposerAttachments()).toBe(true);
  });
  it('stops only a visible enabled native control while exact ownership remains current', () => {
    button.dataset.testid = 'stop-button';
    const clicks = vi.fn(); button.addEventListener('click', clicks);
    expect(api.stopGeneration(() => false)).toBe(false);
    button.disabled = true;
    expect(api.stopGeneration(() => true)).toBe(false);
    button.disabled = false; button.hidden = true;
    expect(api.stopGeneration(() => true)).toBe(false);
    button.hidden = false;
    let checks = 0;
    expect(api.stopGeneration(() => ++checks === 1)).toBe(false);
    expect(clicks).not.toHaveBeenCalled();
    expect(api.stopGeneration(() => true)).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
  });
  it('accepts a composer clear after the old 3-second deadline without sending twice', async () => {
    const clicks = vi.fn(() => dom.window.setTimeout(() => { box.textContent = ''; }, 3200));
    button.addEventListener('click', clicks);
    const result = api.send();
    let settled = false; void result.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(3100);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(101);
    expect(await result).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it('times out once after 30 seconds and never clicks a Send that stays disabled', async () => {
    const clicks = vi.fn(); button.addEventListener('click', clicks);
    const result = api.send({ acceptanceTimeoutMs: Infinity });
    await vi.advanceTimersByTimeAsync(30000);
    expect(await result).toBe(false);
    expect(clicks).toHaveBeenCalledTimes(1);
    button.disabled = true;
    const disabled = api.send();
    await vi.advanceTimersByTimeAsync(30000);
    expect(await disabled).toBe(false);
    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it('allows fresh conversation assignment only with a new exact user message', async () => {
    button.addEventListener('click', () => {
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      user('Exact app prompt');
    });
    expect(await api.send()).toBe(true);
  });

  it('does not accept navigation to an unrelated conversation with an empty composer', async () => {
    button.addEventListener('click', () => {
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      box.textContent = ''; user('An unrelated user message');
    });
    const result = api.send({ acceptanceTimeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe(false);
  });

  it('fails closed when target ownership is revoked before late acceptance', async () => {
    let current = true;
    const clicks = vi.fn(); button.addEventListener('click', clicks);
    const result = api.send({ stillCurrent: () => current });
    current = false; box.textContent = '';
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe(false);
    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it('does not retarget an existing conversation even when the new page contains matching text', async () => {
    dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
    button.addEventListener('click', () => {
      dom.reconfigure({ url: 'https://chatgpt.com/c/bbbbbbbb-cccc-dddd-eeee-ffffffffffff' });
      user('Exact app prompt');
    });
    expect(await api.send()).toBe(false);
  });

  it('does not confuse missing word boundaries with exact submitted text', async () => {
    box.textContent = 'a b';
    button.addEventListener('click', () => user('ab'));
    const result = api.send({ acceptanceTimeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe(false);
  });

  it('preserves adjacent rich-editor paragraphs when matching the submitted message', async () => {
    box.innerHTML = '<p>first line</p><p>second line</p>';
    button.addEventListener('click', () => user('first line\nsecond line'));
    expect(await api.send()).toBe(true);
  });

  it('does not mistake a remounted historical message for the newly submitted prompt', async () => {
    user('Exact app prompt');
    button.addEventListener('click', () => {
      document.querySelector('section')!.remove();
      user('Exact app prompt');
    });
    const result = api.send({ acceptanceTimeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe(false);
  });
});

describe('Core app mention on app-owned sends (#861)', () => {
  const mention = { path: 'app://asdk_app_TESTCORE123', name: 'Chat On Steroids Core' };
  beforeEach(() => {
    // The editor turns the pasted mention element into its own non-editable token.
    document.execCommand = (command, _ui, value) => {
      const selection = document.getSelection();
      if (command === 'delete') { box.replaceChildren(); return true; }
      if (command !== 'insertHTML' || document.activeElement !== box || !selection?.rangeCount) return false;
      const range = selection.getRangeAt(0);
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      template.content.querySelectorAll('[app-mention-path]').forEach(token => token.setAttribute('contenteditable', 'false'));
      range.insertNode(template.content);
      return true;
    };
  });
  // The mention waits at least one task for the editor before Send.
  async function sendMention(options: Parameters<DomApi['send']>[0] = {}) {
    const result = api.send({ mention, ...options });
    await vi.advanceTimersByTimeAsync(10);
    return result;
  }
  it('uses the exact Plugins app token and does not add a Core token for an opted-in send', async () => {
    const plugins = { path: 'app://asdk_app_plugins123', name: 'Chat On Steroids Plugins (Windows)' };
    let atClick = '';
    button.addEventListener('click', () => {
      atClick = box.innerHTML;
      user('Exact app prompt');
      box.replaceChildren();
    });
    expect(await sendMention({ mention: plugins })).toBe(true);
    const sent = document.createElement('div'); sent.innerHTML = atClick;
    const chips = sent.querySelectorAll('[app-mention-path]');
    expect(chips).toHaveLength(1);
    expect(chips[0]?.getAttribute('app-mention-path')).toBe(plugins.path);
    expect(chips[0]?.getAttribute('data-prompt-link-label')).toBe('$chat-on-steroids-plugins-windows');
  });
  // ChatGPT's editor drops the inserted element on a microtask and draws its own token one
  // task later; only that token is part of what Send submits.
  function redrawingEditor(draw = true) {
    const state = { drawn: null as Element | null };
    document.execCommand = (command, _ui, value) => {
      if (command === 'delete') { box.replaceChildren(); return true; }
      if (command !== 'insertHTML' || document.activeElement !== box) return false;
      const template = document.createElement('template'); template.innerHTML = value || '';
      const inserted = template.content.querySelector('[app-mention-path]')!;
      box.append(template.content);
      queueMicrotask(() => {
        const copy = inserted.cloneNode(true) as Element;
        inserted.remove();
        if (draw) setTimeout(() => { copy.setAttribute('contenteditable', 'false'); box.append(copy); state.drawn = copy; }, 0);
      });
      return true;
    };
    return state;
  }
  function mentionedUser(text: string) {
    user('');
    const row = document.querySelector('[data-message-author-role="user"]')!;
    const body = document.createElement('div'); body.className = 'whitespace-pre-wrap';
    const chip = document.createElement('span'); chip.setAttribute('data-prompt-link-href', mention.path);
    chip.setAttribute('data-prompt-link-label', '$chat-on-steroids-core'); chip.textContent = mention.name;
    body.append(text + ' ', chip); row.append(body);
  }
  it('adds the token at the end right before Send and recognizes the rendered message without it', async () => {
    let atClick = '';
    button.addEventListener('click', () => {
      atClick = box.innerHTML;
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      mentionedUser('Exact app prompt');
      box.replaceChildren();
    });
    expect(await sendMention()).toBe(true);
    const clicked = document.createElement('div'); clicked.innerHTML = atClick;
    const token = clicked.querySelector('[app-mention-path]')!;
    expect(token.getAttribute('app-mention-path')).toBe(mention.path);
    expect(token.getAttribute('data-prompt-link-label')).toBe('$chat-on-steroids-core');
    expect(clicked.textContent!.trim().startsWith('Exact app prompt')).toBe(true);
    expect(api.messages().find(message => message.role === 'user')?.text).toBe('Exact app prompt');
  });
  it('clicks Send once the editor drew the token while this page\'s timers are held back', async () => {
    // 2026-10-15, Firefox: in the minimized window that holds app-opened chats, a 0 ms timer
    // fired 25 s late. The editor had drawn the token at once; the wait for one task was the delay.
    (dom.window as unknown as { MessageChannel: typeof MessageChannel }).MessageChannel = MessageChannel;
    let clicked = false;
    button.addEventListener('click', () => {
      clicked = true;
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      mentionedUser('Exact app prompt'); box.replaceChildren();
    });
    const result = api.send({ mention });
    // Real tasks pass; no timer of this page fires.
    for (let task = 0; task < 5 && !clicked; task++) await new Promise(resolve => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { channel.port1.close(); resolve(null); };
      channel.port2.postMessage(null);
    });
    expect(clicked).toBe(true);
    expect(await result).toBe(true);
  });
  it('removes its own token again when Send is not accepted', async () => {
    const result = api.send({ mention, acceptanceTimeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await result).toBe(false);
    expect(box.querySelector('[app-mention-path]')).toBeNull();
    expect(box.textContent!.trim()).toBe('Exact app prompt');
  });
  it('sends unchanged when the editor does not turn the mention into a token', async () => {
    document.execCommand = (command, _ui, value) => {
      if (command === 'undo') { box.textContent = 'Exact app prompt'; return true; }
      if (command !== 'insertHTML') return false;
      // An editor without the mention node keeps only the element's text.
      const parsed = document.createElement('template'); parsed.innerHTML = String(value);
      box.append(document.createTextNode(parsed.content.textContent || ''));
      return true;
    };
    let atClick = '';
    button.addEventListener('click', () => { atClick = box.textContent || ''; user('Exact app prompt'); box.replaceChildren(); });
    expect(await sendMention()).toBe(true);
    expect(atClick.trim()).toBe('Exact app prompt');
  });
  it('adds the mention even when rendered text and raw text of the prompt differ', async () => {
    // A hidden editor node counts in textContent but not in innerText. Comparing the two
    // aborted an approved Send; the mention is now checked against the box itself.
    const hidden = document.createElement('span'); hidden.textContent = '\u200b'; hidden.hidden = true; box.append(hidden);
    Object.defineProperty(box, 'innerText', { configurable: true, get: () => 'Exact app prompt' });
    let tokenAtClick = false;
    button.addEventListener('click', () => {
      tokenAtClick = !!box.querySelector('[app-mention-path]');
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      mentionedUser('Exact app prompt'); box.replaceChildren();
    });
    expect(await sendMention()).toBe(true);
    expect(tokenAtClick).toBe(true);
  });
  it('sends unchanged when adding the mention throws', async () => {
    document.execCommand = () => { throw new Error('editor refused'); };
    button.addEventListener('click', () => { user('Exact app prompt'); box.replaceChildren(); });
    expect(await sendMention()).toBe(true);
  });
  it('clicks Send only after the editor has drawn its own token', async () => {
    const editor = redrawingEditor();
    let submittedWithMention = false;
    button.addEventListener('click', () => {
      submittedWithMention = !!editor.drawn?.isConnected;
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      mentionedUser('Exact app prompt'); box.replaceChildren();
    });
    expect(await sendMention()).toBe(true);
    expect(submittedWithMention).toBe(true);
  });
  it('sends unchanged when the editor drops the token without drawing its own', async () => {
    redrawingEditor(false);
    let atClick: string | null = null;
    button.addEventListener('click', () => { atClick = box.innerHTML; user('Exact app prompt'); box.replaceChildren(); });
    const result = api.send({ mention });
    await vi.advanceTimersByTimeAsync(1000);
    expect(atClick).toBeNull();
    await vi.advanceTimersByTimeAsync(600);
    expect(await result).toBe(true);
    expect(atClick!.trim()).toBe('Exact app prompt');
  });
  it("removes the editor's own token when Send is not accepted", async () => {
    const editor = redrawingEditor();
    const result = api.send({ mention, acceptanceTimeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await result).toBe(false);
    expect(editor.drawn).not.toBeNull();
    expect(box.querySelector('[app-mention-path]')).toBeNull();
    expect(box.textContent!.trim()).toBe('Exact app prompt');
  });
  it('does not send when the prompt changed while the editor drew the token', async () => {
    redrawingEditor();
    let clicked = false;
    button.addEventListener('click', () => { clicked = true; });
    const reasons: string[] = [];
    const result = api.send({ mention, explain: why => reasons.push(why) });
    box.prepend(document.createTextNode('typed by the user '));
    await vi.advanceTimersByTimeAsync(10);
    expect(await result).toBe(false);
    expect(clicked).toBe(false);
    // Its own reason, apart from an edit before the mention step (#1086).
    expect(reasons).toEqual(['mention-changed']);
  });
  it('adds the mention only after the caller authorized the unchanged prompt', async () => {
    // Measured 2026-10-01: added at readiness, the token made the app's draft lease refuse
    // authorization, and every app prompt stayed typed in the composer.
    const editor = redrawingEditor();
    let tokenWhenAuthorizing = true;
    let submittedWithMention = false;
    button.addEventListener('click', () => {
      submittedWithMention = !!editor.drawn?.isConnected;
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      mentionedUser('Exact app prompt'); box.replaceChildren();
    });
    const beforeSend = async () => { tokenWhenAuthorizing = !!box.querySelector('[app-mention-path]'); return true; };
    expect(await sendMention({ beforeSend })).toBe(true);
    expect(tokenWhenAuthorizing).toBe(false);
    expect(submittedWithMention).toBe(true);
  });
  it('clicks the Send control the editor drew again after the mention', async () => {
    redrawingEditor();
    let clicked = false;
    const redraw = new dom.window.MutationObserver(() => {
      if (!box.querySelector('[app-mention-path][contenteditable="false"]') || button.isConnected === false) return;
      redraw.disconnect();
      const fresh = button.cloneNode(true) as HTMLButtonElement;
      fresh.addEventListener('click', () => {
        clicked = true;
        dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
        mentionedUser('Exact app prompt'); box.replaceChildren();
      });
      button.replaceWith(fresh);
    });
    redraw.observe(box, { childList: true });
    expect(await sendMention({ beforeSend: async () => true })).toBe(true);
    expect(clicked).toBe(true);
  });
  it('sends exactly as before without a mention', async () => {
    const insert = vi.spyOn(document, 'execCommand');
    button.addEventListener('click', () => { user('Exact app prompt'); box.replaceChildren(); });
    expect(await api.send()).toBe(true);
    expect(insert).not.toHaveBeenCalledWith('insertHTML', expect.anything(), expect.anything());
  });
});

describe('why a Send ended without acceptance (#820)', () => {
  it.each<[string, () => void]>([
    ['page-busy', () => { const stop = document.createElement('button'); stop.setAttribute('data-testid', 'stop-button'); stop.textContent = 'Stop'; button.closest('div')!.append(stop); }],
    ['editor-missing', () => { box.remove(); }],
    ['draft-empty', () => { box.textContent = ''; }],
    ['chat-changed', () => undefined]
  ])('names %s at once', async (why, arrange) => {
    arrange();
    const said: string[] = [];
    expect(await api.send({ explain: reason => said.push(reason), stillCurrent: () => why !== 'chat-changed' })).toBe(false);
    expect(said).toEqual([why]);
  });
  it('names a refused authorization and a Send that never became ready', async () => {
    const refused: string[] = [];
    expect(await api.send({ explain: reason => refused.push(reason), beforeSend: async () => false })).toBe(false);
    expect(refused).toEqual(['not-authorized']);
    button.disabled = true;
    const late: string[] = [];
    const result = api.send({ explain: reason => late.push(reason), acceptanceTimeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await result).toBe(false);
    expect(late).toEqual(['send-not-ready']);
  });
  it('says nothing for an accepted Send', async () => {
    const said: string[] = [];
    button.addEventListener('click', () => { user('Exact app prompt'); box.replaceChildren(); });
    expect(await api.send({ explain: reason => said.push(reason) })).toBe(true);
    expect(said).toEqual([]);
  });
});

describe('composer-owned controls and Send readiness', () => {
  it.each(['allowed', 'revoked', 'replaced', 'deadline'])('authorizes only a ready Send and rechecks after authorization (%s)', async state => {
    button.disabled = true;
    let release!: (allowed: boolean) => void;
    const authorize = vi.fn(() => new Promise<boolean>(resolve => { release = resolve; }));
    const clicks = vi.fn(() => { box.textContent = ''; });
    button.addEventListener('click', clicks);
    const sending = api.send({ beforeSend: authorize, acceptanceTimeoutMs: 2000 });
    await vi.advanceTimersByTimeAsync(500);
    expect(authorize).not.toHaveBeenCalled();
    button.disabled = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(authorize).toHaveBeenCalledTimes(1);
    button.setAttribute('aria-label', 'Send prompt');
    if (state === 'replaced') button.replaceWith(button.cloneNode(true));
    if (state === 'deadline') await vi.advanceTimersByTimeAsync(2000);
    release(state !== 'revoked');
    await vi.advanceTimersByTimeAsync(2000);
    expect(await sending).toBe(state === 'allowed');
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(clicks).toHaveBeenCalledTimes(state === 'allowed' ? 1 : 0);
  });

  it.each(['disabled', 'aria-disabled', 'unmounted'])('waits for the same draft and its %s Send control without synthetic Enter', async state => {
    const trailing = button.parentElement!;
    if (state === 'disabled') button.disabled = true;
    if (state === 'aria-disabled') button.setAttribute('aria-disabled', 'true');
    if (state === 'unmounted') button.remove();
    const clicks = vi.fn(() => { box.textContent = ''; });
    const keys = vi.fn();
    button.addEventListener('click', clicks); box.addEventListener('keydown', keys);
    const result = api.send({ acceptanceTimeoutMs: 2000 });
    let settled = false; void result.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(900);
    expect(settled).toBe(false);
    expect(clicks).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
    button.disabled = false; button.removeAttribute('aria-disabled'); trailing.append(button);
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(keys).not.toHaveBeenCalled();
  });

  it.each(['draft', 'editor', 'route', 'authority', 'other-generation'])('revokes a waiting Send when its %s changes', async reason => {
    button.remove();
    const keys = vi.fn(); box.addEventListener('keydown', keys);
    const clicks = vi.fn(); button.addEventListener('click', clicks);
    let current = true;
    const result = api.send({ acceptanceTimeoutMs: 2000, stillCurrent: () => current });
    await vi.advanceTimersByTimeAsync(50);
    if (reason === 'draft') box.textContent = 'A newer user draft';
    if (reason === 'editor') box.replaceWith(box.cloneNode(true));
    if (reason === 'route') dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
    if (reason === 'authority') current = false;
    if (reason === 'other-generation') {
      const stop = document.createElement('button'); stop.dataset.testid = 'stop-button';
      document.querySelector('form')!.append(stop);
    }
    document.querySelector('form')!.append(button);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toBe(false);
    expect(clicks).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
  });

  it.each(['hidden', 'inert', 'transcript', 'other-form'])('does not let a %s Stop control block this composer', async place => {
    const stale = document.createElement('button'); stale.dataset.testid = 'stop-button';
    const host = document.createElement(place === 'other-form' ? 'form' : 'section');
    if (place === 'hidden') host.hidden = true;
    if (place === 'inert') host.setAttribute('inert', '');
    if (place === 'transcript') host.dataset.testid = 'conversation-turn-100';
    host.append(stale);
    if (place === 'hidden' || place === 'inert') document.querySelector('form')!.prepend(host);
    else document.body.prepend(host);
    expect(api.generating()).toBe(false);
    button.addEventListener('click', () => { box.textContent = ''; });
    expect(await api.send()).toBe(true);
  });

  it('uses only the visible Send in the current form and never a quoted or hidden control', async () => {
    const stale = button.cloneNode(true) as HTMLButtonElement;
    stale.hidden = true; button.parentElement!.prepend(stale);
    const quote = document.createElement('section'); quote.dataset.testid = 'conversation-turn-100';
    const quotedSend = button.cloneNode(true); quote.append(quotedSend); document.body.prepend(quote);
    const wrong = vi.fn(); stale.addEventListener('click', wrong); quotedSend.addEventListener('click', wrong);
    const clicks = vi.fn(() => { box.textContent = ''; }); button.addEventListener('click', clicks);
    expect(api.sendButton()).toBe(button);
    expect(await api.send()).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(wrong).not.toHaveBeenCalled();
  });

  it('does not guess between two visible Send controls while the composer is remounting', async () => {
    const duplicate = button.cloneNode(true) as HTMLButtonElement;
    button.parentElement!.append(duplicate);
    const wrong = vi.fn(); duplicate.addEventListener('click', wrong);
    const clicks = vi.fn(() => { box.textContent = ''; }); button.addEventListener('click', clicks);
    expect(api.sendButton()).toBeNull();
    const result = api.send({ acceptanceTimeoutMs: 2000 });
    expect(clicks).not.toHaveBeenCalled();
    duplicate.remove(); await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(wrong).not.toHaveBeenCalled();
  });
});

function upload() {
  const input = document.createElement('input');
  input.id = 'upload-photos'; input.type = 'file'; input.accept = 'image/*';
  Object.defineProperty(input, 'files', { writable: true, value: [] });
  document.querySelector('form')!.append(input);
  class Transfer {
    files: File[] = [];
    items = { add: (file: File) => { this.files.push(file); } };
  }
  Object.defineProperty(dom.window, 'DataTransfer', { value: Transfer });
  return input;
}
describe('native image readiness', () => {
  it.each(['wrong filename', 'multiple actions', 'outside attachments'])('rejects a shell attachment lookalike: %s', variant => {
    const holder = document.createElement('div'); holder.setAttribute('data-composer-attachments', '');
    holder.innerHTML = '<div role="button" aria-label="app.webp"><img alt="app.webp"><button aria-label="Remover app.webp"></button></div>';
    if (variant === 'wrong filename') holder.querySelector('img')!.alt = 'other.webp';
    if (variant === 'multiple actions') holder.firstElementChild!.append(document.createElement('button'));
    if (variant === 'outside attachments') holder.removeAttribute('data-composer-attachments');
    document.querySelector('form')!.append(holder);
    expect(api.hasComposerAttachments()).toBe(false);
  });
  it('recognizes the shell image tile by filename and its unique localized remove action', async () => {
    const input = upload(); input.id = '_r_image_';
    const draft = api.captureComposerDraft('Exact app prompt');
    document.execCommand = command => { if (command === 'delete') box.replaceChildren(); return true; };
    input.addEventListener('change', () => {
      const holder = document.createElement('div'); holder.setAttribute('data-composer-attachments', '');
      holder.innerHTML = '<div role="button" aria-label="app.webp"><img alt="app.webp"><button aria-label="Remover app.webp"></button></div>';
      holder.querySelector('button')!.addEventListener('click', () => holder.remove());
      document.querySelector('form')!.append(holder);
    });
    expect(await api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }], () => true, draft)).toBe(true);
    expect(api.hasComposerAttachments()).toBe(true);
    expect(await draft.clear()).toBe(true);
    expect(api.hasComposerAttachments()).toBe(false); draft.dispose();
  });

  it('sends once when a PNG tile finishes by updating its filename text in place', async () => {
    const input = upload();
    input.accept = '';
    const attachments = document.createElement('div');
    attachments.setAttribute('data-composer-attachments', '');
    attachments.innerHTML = '<span><span><span>Uploading</span><button type="button" aria-label="capture.png"></button></span><button type="button" aria-label="Quitar"></button></span>';
    const filename = attachments.querySelector('span span span')!.firstChild!;
    input.addEventListener('change', () => document.querySelector('form')!.append(attachments));
    const file = new dom.window.File(['image bytes'], 'capture.png', { type: 'image/png' });
    const authorize = vi.fn(async () => true);
    const click = vi.fn(() => user('Exact app prompt'));
    button.addEventListener('click', click);
    const delivery = api.uploadImages([], () => true, undefined, [file])
      .then(ready => ready && api.send({ beforeSend: authorize }));

    await vi.advanceTimersByTimeAsync(0);
    expect(authorize).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();

    filename.nodeValue = file.name;
    await vi.advanceTimersByTimeAsync(0);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    await expect(delivery).resolves.toBe(true);
  });

  // #1942 (2026-10-30): in German the remove label is "<name> entfernen", the name first, so no file was
  // ever recognized and every message with an attachment hung until "upload not confirmed".
  it.each([['German', 'notes.zip entfernen'], ['no name in the label', 'Datei entfernen']])('accepts the two-button file tile whatever its remove label says (%s)', async (_case, removal) => {
    const input = upload(); input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    input.addEventListener('change', () => {
      const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
      host.innerHTML = `<span><span><span>notes.zip</span><button type="button" aria-label="notes.zip"></button></span><button type="button" aria-label="${removal}"></button></span>`;
      document.querySelector('form')!.append(host);
    });
    const file = new dom.window.File(['exact bytes'], 'notes.zip', { type: 'application/zip' });
    expect(await api.uploadImages([], () => true, draft, [file])).toBe(true);
    expect(api.hasComposerAttachments()).toBe(true);
    draft.dispose();
  });
  // #1986 (2026-11-01, Spanish ChatGPT on Windows): the open button's label is the file name twice, and
  // the remove label repeats it too; the tile was never recognized and the message waited 10 minutes.
  it('accepts a file tile whose open label repeats the name twice, by the name it shows', async () => {
    const input = upload(); input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    input.addEventListener('change', () => {
      const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
      host.innerHTML = '<span><span><span>notes.zip</span><button type="button" aria-label="notes.zipnotes.zip"></button></span><button type="button" aria-label="Quitar notes.zipnotes.zip"></button></span>';
      document.querySelector('form')!.append(host);
    });
    const file = new dom.window.File(['exact bytes'], 'notes.zip', { type: 'application/zip' });
    expect(await api.uploadImages([], () => true, draft, [file])).toBe(true);
    expect(api.hasComposerAttachments()).toBe(true);
    draft.dispose();
  });
  it.each([['Attached text(1).txt', true], ['Attached text-other.txt', false]])('matches the first collision-renamed tile only when it belongs to the untouched upload (%s)', async (name, expected) => {
    const input = upload(); input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    const authorize = vi.fn(async () => true);
    const click = vi.fn(() => user('Exact app prompt'));
    button.addEventListener('click', click);
    input.addEventListener('change', () => {
      const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
      host.innerHTML = `<span><span><span>${name}</span><button type="button" aria-label="${name}"></button></span><button type="button" aria-label="Remover ${name}"></button></span>`;
      input.form!.append(host);
    });
    const file = new dom.window.File(['exact bytes'], 'Attached text.txt', { type: 'text/plain' });
    const refusal = vi.fn();
    const delivery = api.uploadImages([], () => true, draft, [file], refusal).then(ready => ready && draft.current() && api.send({ beforeSend: authorize }));
    // Advance the bounded upload deadline even for the success case, so main
    // fails an assertion rather than hanging at the real test timeout.
    await vi.advanceTimersByTimeAsync(600000);
    await expect(delivery).resolves.toBe(expected);
    expect(authorize).toHaveBeenCalledTimes(expected ? 1 : 0);
    expect(click).toHaveBeenCalledTimes(expected ? 1 : 0);
    if (expected) expect(refusal).not.toHaveBeenCalled();
    else expect(refusal).toHaveBeenCalledExactlyOnceWith('attachment-tile-unconfirmed');
    draft.dispose();
  });
  it.each([
    { scenario: 'competing collision matches', names: ['report.txt', 'report(1).txt'], tiles: ['report(1).txt', 'report(2).txt'] },
    { scenario: 'two files sharing one candidate', names: ['report.txt', 'report.txt'], tiles: ['report(1).txt', 'other.txt'] },
  ])('refuses equal-count collision ambiguity ($scenario)', async ({ names, tiles }) => {
    const input = upload(); input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    const record = vi.spyOn(draft, 'attachments');
    const authorize = vi.fn(async () => true);
    const click = vi.fn();
    const refusal = vi.fn();
    button.addEventListener('click', click);
    input.addEventListener('change', () => {
      const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
      host.innerHTML = tiles.map(name => `<span><span><span>${name}</span><button type="button" aria-label="${name}"></button></span><button type="button" aria-label="Remover ${name}"></button></span>`).join('');
      input.form!.append(host);
    });
    const files = names.map((name, index) => new dom.window.File([`file ${index}`], name, { type: 'text/plain' }));
    try {
      const uploaded = api.uploadImages([], () => true, draft, files, refusal);
      const delivery = uploaded.then(ready => ready && draft.current() && api.send({ beforeSend: authorize }));
      await vi.advanceTimersByTimeAsync(600000);
      await expect(uploaded).resolves.toBe(false);
      await expect(delivery).resolves.toBe(false);
      expect(refusal).toHaveBeenCalledExactlyOnceWith('attachment-tile-unconfirmed');
      expect(record).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
    } finally { draft.dispose(); }
  });
  it('refuses a collision-renamed tile when the composer text changes during upload', async () => {
    const input = upload(); input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    const record = vi.spyOn(draft, 'attachments');
    const authorize = vi.fn(async () => true);
    const click = vi.fn();
    const refusal = vi.fn();
    button.addEventListener('click', click);
    const file = new dom.window.File(['exact bytes'], 'report.txt', { type: 'text/plain' });
    try {
      const uploaded = api.uploadImages([], () => true, draft, [file], refusal);
      const delivery = uploaded.then(ready => ready && draft.current() && api.send({ beforeSend: authorize }));
      const settled = vi.fn(); void uploaded.then(settled);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
      box.textContent = 'New user draft';
      const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
      host.innerHTML = '<span><span><span>report(1).txt</span><button type="button" aria-label="report(1).txt"></button></span><button type="button" aria-label="Remover report(1).txt"></button></span>';
      input.form!.append(host);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledExactlyOnceWith(false);
      await expect(delivery).resolves.toBe(false);
      expect(refusal).toHaveBeenCalledExactlyOnceWith('attachment-draft-changed-text');
      expect(record).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(box.textContent).toBe('New user draft');
    } finally { draft.dispose(); }
  });
  it.each(['editor-replaced', 'editor-missing', 'target-revoked', 'trusted-interaction'])('reports attachment draft refusal (%s) without submitting', async reason => {
    const input = upload(); input.accept = '';
    const host = input.form!;
    const listen = vi.spyOn(host, 'addEventListener');
    let current = true;
    const draft = api.captureComposerDraft('Exact app prompt', () => current);
    const refusal = vi.fn();
    const authorize = vi.fn(async () => true);
    const click = vi.fn(); button.addEventListener('click', click);
    try {
      const file = new dom.window.File(['image bytes'], 'capture.png', { type: 'image/png' });
      const uploadResult = api.uploadImages([], () => true, draft, [file], refusal);
      const delivery = uploadResult.then(ready => ready && draft.current() && api.send({ beforeSend: authorize }));
      await vi.advanceTimersByTimeAsync(0);
      if (reason === 'editor-replaced') box.replaceWith(box.cloneNode(true));
      if (reason === 'editor-missing') box.remove();
      if (reason === 'target-revoked') current = false;
      if (reason === 'trusted-interaction') {
        // JSDOM cannot synthesize trusted browser events. Exercise the captured listener's predicate.
        const handler = listen.mock.calls.find(([type]) => type === 'pointerdown')?.[1] as EventListener;
        expect(handler).toBeTypeOf('function');
        handler.call(host, { isTrusted: true } as Event);
      }
      host.insertAdjacentHTML('beforeend', '<button type="button" aria-label="Remove file: capture.png"></button>');
      await vi.advanceTimersByTimeAsync(0);
      await expect(delivery).resolves.toBe(false);
      expect(refusal).toHaveBeenCalledExactlyOnceWith(`attachment-draft-changed-${reason}`);
      expect(authorize).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      // With the editor gone there is no composer text left to preserve.
      expect(api.composerText()).toBe(reason === 'editor-missing' ? '' : 'Exact app prompt');
    } finally { draft.dispose(); listen.mockRestore(); }
  });
  it.each([['a different name repeated', 'other.zipother.zip'], ['the name and more', 'notes.zip (copy)'], ['the name three times', 'notes.zipnotes.zipnotes.zip']])(
    'still refuses an open label that is not the shown name or exactly it twice (%s)', (_case, label) => {
      const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
      host.innerHTML = `<span><span><span>notes.zip</span><button type="button" aria-label="${label}"></button></span><button type="button" aria-label="Quitar ${label}"></button></span>`;
      document.querySelector('form')!.append(host);
      expect(api.hasComposerAttachments()).toBe(false);
    });
  // CodeRabbit on #1944: a blank label, or the file name with spaces around it, names no remove control.
  it.each(['notes.zip', ' notes.zip ', '   ', ''])('still refuses a tile whose second button is not a remove control (label "%s")', label => {
    const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
    host.innerHTML = `<span><span><span>notes.zip</span><button type="button" aria-label="notes.zip"></button></span><button type="button" aria-label="${label}"></button></span>`;
    document.querySelector('form')!.append(host);
    expect(api.hasComposerAttachments()).toBe(false);
  });
  it.each(['Quitar', 'Remove', '削除'])('accepts the current two-button file tile before authorizing Send (%s)', async removeLabel => {
    const input = upload(); input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    input.addEventListener('change', () => {
      const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
      host.innerHTML = `<span><span><span>notes.zip</span><button type="button" aria-label="notes.zip"></button></span><button type="button" aria-label="${removeLabel} notes.zip"></button></span>`;
      document.querySelector('form')!.append(host);
    });
    const file = new dom.window.File(['exact bytes'], 'notes.zip', { type: 'application/zip' });
    const uploaded = api.uploadImages([], () => true, draft, [file]);
    let ready = false; void uploaded.then(value => { ready = value; });
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
    expect(await uploaded).toBe(true);
    expect(api.hasComposerAttachments()).toBe(true);
    expect(draft.current()).toBe(true);
    const authorize = vi.fn(async () => true);
    button.addEventListener('click', () => user('Exact app prompt'));
    expect(await api.send({ beforeSend: authorize })).toBe(true);
    expect(authorize).toHaveBeenCalledTimes(1);
    draft.dispose();
  });
  it.each(['extra action', 'wrong filename', 'outside attachments'])('refuses an ambiguous current file tile (%s)', change => {
    const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
    host.innerHTML = '<span><span><span>notes.zip</span><button type="button" aria-label="notes.zip"></button></span><button type="button" aria-label="Quitar notes.zip"></button></span>';
    if (change === 'extra action') host.firstElementChild!.append(document.createElement('button'));
    if (change === 'wrong filename') host.querySelector('span span span')!.textContent = 'other.zip';
    if (change === 'outside attachments') host.removeAttribute('data-composer-attachments');
    document.querySelector('form')!.append(host);
    expect(api.hasComposerAttachments()).toBe(false);
  });
  it.each([false, true])('uses the current composer upload kind with dynamic ids (files=%s)', async files => {
    const input = upload(); input.id = '_r_photo_';
    if (files) { input.id = '_r_file_'; input.accept = ''; }
    const media = document.createElement('input'); media.type = 'file'; media.accept = 'image/*,video/*';
    input.after(media);
    const foreign = input.cloneNode() as HTMLInputElement; foreign.id = 'upload-photos';
    document.body.prepend(foreign);
    const wrong = vi.fn(); foreign.addEventListener('change', wrong); media.addEventListener('change', wrong);
    input.addEventListener('change', () => {
      const tile = document.createElement('button'); tile.setAttribute('aria-label', 'Remove file: app.webp');
      document.querySelector('form')!.append(tile);
    });
    const image = { name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' };
    const originals = files ? [new dom.window.File(['bytes'], image.name, { type: 'image/webp' })] : [];
    expect(await api.uploadImages(files ? [] : [image], () => true, undefined, originals)).toBe(true);
    expect(wrong).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: 'matching PNG', expected: true },
    { scenario: 'different bytes', data: 'Yg==' },
    { scenario: 'different name', name: 'other(20261119-233120).png' },
    { scenario: 'extra attachment', extra: true },
    { scenario: 'disabled Send', disabled: true },
    { scenario: 'draft becomes stale during the read', stale: true },
  ])('checks the original bytes before sending a timestamped attachment ($scenario)', async ({
    name = 'image(20261119-233120).png', data = 'YQ==', extra = false, disabled = false, stale = false, expected = false
  }) => {
    const input = upload();
    input.accept = '';
    let current = true;
    const stillCurrent = () => current;
    const draft = api.captureComposerDraft('Exact app prompt', stillCurrent);
    const recordAttachments = vi.spyOn(draft, 'attachments');
    const originalRead = dom.window.FileReader.prototype.readAsDataURL;
    const read = vi.spyOn(dom.window.FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader, file) {
      originalRead.call(this, file);
      if (stale) current = false;
    });
    const authorize = vi.fn(async () => true);
    const click = vi.fn(() => user('Exact app prompt'));
    button.addEventListener('click', click);
    button.disabled = disabled;
    input.addEventListener('change', () => {
      const area = document.createElement('div');
      area.setAttribute('data-composer-attachments', '');
      area.innerHTML = `<div role="button" aria-label="${name}"><img alt="${name}" src="data:image/png;base64,${data}"><button type="button" aria-label="Quitar ${name}"></button></div>`;
      if (extra) area.insertAdjacentHTML('beforeend', '<button type="button" aria-label="Other attachment"></button>');
      input.form!.append(area);
    });
    const file = new dom.window.File(['a'], 'image.png', { type: 'image/png' });
    try {
      const delivery = api.uploadImages([], stillCurrent, draft, [file])
        .then(ready => ready && draft.current() && api.send({ beforeSend: authorize }));
      const settled = vi.fn();
      void delivery.then(settled);

      if (expected || stale) {
        await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      } else {
        await vi.advanceTimersByTimeAsync(600_000);
      }
      await expect(delivery).resolves.toBe(expected);
      if (stale) expect(read).toHaveBeenCalledTimes(1);
      if (disabled) expect(read).not.toHaveBeenCalled();
      expect(recordAttachments).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(authorize).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(click).toHaveBeenCalledTimes(expected ? 1 : 0);
    } finally {
      draft.dispose();
      read.mockRestore();
    }
  });
  // #2474: ChatGPT can re-encode a pasted PNG to WebP and rename the tile with a timestamp.
  const pngBytes = (width: number, height: number) => {
    const bytes = new Uint8Array(33);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    const view = new DataView(bytes.buffer);
    view.setUint32(16, width); view.setUint32(20, height);
    return bytes;
  };
  it.each([
    { scenario: 'a WebP copy at the original pixel size', expected: true },
    { scenario: 'a WebP copy of another pixel size', height: 1080 },
    { scenario: 'a different name', name: 'other(20261211-215426).webp' },
    { scenario: 'a name without the timestamp', name: 'image.webp' },
    { scenario: 'a timestamp in another extension', name: 'image(20261211-215426).gif' },
    { scenario: 'an extra attachment', extra: true },
    { scenario: 'a preview that is not decoded yet', decoded: false },
    { scenario: 'a preview that is not an image data URL', src: 'https://example.invalid/a.webp' },
    { scenario: 'an original that is not a PNG', notPng: true },
    { scenario: 'disabled Send', disabled: true },
  ])('checks the pixel size of a re-encoded timestamped attachment ($scenario)', async ({
    name = 'image(20261211-215426).webp', height = 1079, extra = false, decoded = true, notPng = false, disabled = false,
    src = 'data:image/webp;base64,YQ==', expected = false
  }) => {
    const input = upload();
    input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    const recordAttachments = vi.spyOn(draft, 'attachments');
    const authorize = vi.fn(async () => true);
    const click = vi.fn(() => user('Exact app prompt'));
    button.addEventListener('click', click);
    button.disabled = disabled;
    input.addEventListener('change', () => {
      const area = document.createElement('div');
      area.setAttribute('data-composer-attachments', '');
      area.innerHTML = `<div role="button" aria-label="${name}"><img alt="${name}" src="${src}"><button type="button" aria-label="Quitar ${name}"></button></div>`;
      const image = area.querySelector('img')!;
      Object.defineProperty(image, 'complete', { value: decoded });
      Object.defineProperty(image, 'naturalWidth', { value: decoded ? 1919 : 0 });
      Object.defineProperty(image, 'naturalHeight', { value: decoded ? height : 0 });
      if (extra) area.insertAdjacentHTML('beforeend', '<button type="button" aria-label="Other attachment"></button>');
      input.form!.append(area);
    });
    const file = new dom.window.File([notPng ? 'a' : pngBytes(1919, 1079)], 'image.png', { type: 'image/png' });
    try {
      const delivery = api.uploadImages([], () => true, draft, [file])
        .then(ready => ready && draft.current() && api.send({ beforeSend: authorize }));
      const settled = vi.fn();
      void delivery.then(settled);
      if (expected) await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      else await vi.advanceTimersByTimeAsync(600_000);
      await expect(delivery).resolves.toBe(expected);
      expect(recordAttachments).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(authorize).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(click).toHaveBeenCalledTimes(expected ? 1 : 0);
    } finally {
      draft.dispose();
    }
  });
  it.each([
    { scenario: 'matching', height: 1079, expected: true },
    { scenario: 'different', height: 1080, expected: false },
  ])('waits for the re-encoded preview to load before checking its pixel size ($scenario size)', async ({ height, expected }) => {
    const input = upload();
    input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    const recordAttachments = vi.spyOn(draft, 'attachments');
    const authorize = vi.fn(async () => true);
    const click = vi.fn(() => user('Exact app prompt'));
    button.addEventListener('click', click);
    const name = 'image(20261211-215426).webp';
    let image!: HTMLImageElement;
    const size = { complete: false, width: 0, height: 0 };
    input.addEventListener('change', () => {
      const area = document.createElement('div');
      area.setAttribute('data-composer-attachments', '');
      area.innerHTML = `<div role="button" aria-label="${name}"><img alt="${name}" src="data:image/webp;base64,YQ=="><button type="button" aria-label="Quitar ${name}"></button></div>`;
      image = area.querySelector('img')!;
      Object.defineProperty(image, 'complete', { get: () => size.complete });
      Object.defineProperty(image, 'naturalWidth', { get: () => size.width });
      Object.defineProperty(image, 'naturalHeight', { get: () => size.height });
      input.form!.append(area);
    });
    const file = new dom.window.File([pngBytes(1919, 1079)], 'image.png', { type: 'image/png' });
    try {
      const delivery = api.uploadImages([], () => true, draft, [file])
        .then(ready => ready && draft.current() && api.send({ beforeSend: authorize }));
      const settled = vi.fn();
      void delivery.then(settled);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).not.toHaveBeenCalled();
      // The preview decodes later; no DOM mutation, only the load event.
      Object.assign(size, { complete: true, width: 1919, height });
      image.dispatchEvent(new dom.window.Event('load'));
      if (expected) await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      else await vi.advanceTimersByTimeAsync(600_000);
      await expect(delivery).resolves.toBe(expected);
      expect(recordAttachments).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(authorize).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(click).toHaveBeenCalledTimes(expected ? 1 : 0);
    } finally {
      draft.dispose();
    }
  });
  it.each(['duplicate', 'disabled', 'foreign'])('does not dispatch an upload with %s native ownership', async reason => {
    const input = upload(); const changed = vi.fn(); input.addEventListener('change', changed);
    if (reason === 'duplicate') input.after(input.cloneNode());
    if (reason === 'disabled') input.disabled = true;
    if (reason === 'foreign') document.body.append(input);
    const report = vi.fn();
    expect(await api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }], undefined, undefined, [], report)).toBe(false);
    expect(report).toHaveBeenCalledExactlyOnceWith('attachment-input-unavailable');
    expect(changed).not.toHaveBeenCalled();
  });
  it.each(['rename', 'replacement', 'extra file', 'cancel'])('retains exact image upload nodes across %s while processing', async change => {
    const input = upload();
    const tile = document.createElement('button');
    tile.setAttribute('aria-label', 'Remove file 1: app.webp');
    let current = true;
    input.addEventListener('change', () => {
      document.querySelector('form')!.append(tile);
      button.setAttribute('aria-disabled', 'true');
    });
    const report = vi.fn();
    const uploaded = api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }], () => current, undefined, [], report);
    await vi.advanceTimersByTimeAsync(0);
    if (change === 'rename') tile.setAttribute('aria-label', 'Remove file 1: app(1).webp');
    if (change === 'replacement') tile.replaceWith(tile.cloneNode(true));
    if (change === 'extra file') tile.after(tile.cloneNode(true));
    if (change === 'cancel') current = false;
    button.setAttribute('aria-disabled', 'false');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(await uploaded).toBe(change === 'rename');
    if (change === 'rename') expect(report).not.toHaveBeenCalled();
    else expect(report).toHaveBeenCalledExactlyOnceWith(change === 'replacement' ? 'attachment-tile-ownership-changed' : change === 'extra file' ? 'attachment-extra-tiles' : 'attachment-target-changed');
  });
  it('waits for ARIA-only Send readiness after an attachment tile appears', async () => {
    const input = upload();
    input.addEventListener('change', () => {
      const tile = document.createElement('button');
      tile.setAttribute('aria-label', 'Remove file 1: app.webp');
      document.querySelector('form')!.append(tile);
      button.setAttribute('aria-disabled', 'true');
    });
    const uploaded = api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }]);
    let ready = false; void uploaded.then(value => { ready = value; });
    await vi.advanceTimersByTimeAsync(0);
    expect(button.disabled).toBe(false);
    expect(ready).toBe(false);
    button.setAttribute('aria-disabled', 'false');
    await vi.advanceTimersByTimeAsync(0);
    expect(await uploaded).toBe(true);
  });
  it('uploads original Markdown bytes and recognizes localized native file actions without duplicate tiles', async () => {
    const input = upload(); input.id = 'upload-files'; input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    document.execCommand = command => { if (command === 'delete') box.replaceChildren(); return true; };
    input.addEventListener('change', () => {
      const tile = document.createElement('div'); tile.setAttribute('role', 'group'); tile.setAttribute('aria-label', 'Notes.md');
      tile.innerHTML = '<div data-default-action="true"><button aria-label="Notes.md"></button></div><button aria-label="删除文件 1: Notes.md"></button>';
      tile.lastElementChild!.addEventListener('click', () => tile.remove());
      document.querySelector('form')!.append(tile);
    });
    const file = new dom.window.File(['# exact markdown'], 'Notes.md', { type: 'text/markdown' });
    expect(await api.uploadImages([], () => true, draft, [file])).toBe(true);
    expect(input.files?.[0]).toBe(file);
    expect(api.hasComposerAttachments()).toBe(true);
    expect(await draft.clear()).toBe(true);
    expect(api.hasComposerAttachments()).toBe(false); draft.dispose();
  });
  it('withdraws only the exact prepared app text and ready attachment nodes before Send', async () => {
    const input = upload();
    document.execCommand = command => { if (command === 'delete') box.replaceChildren(); return true; };
    const draft = api.captureComposerDraft('Exact app prompt');
    const tile = document.createElement('button'); tile.type = 'button'; tile.setAttribute('aria-label', 'Remove file 1: app.webp');
    tile.addEventListener('click', () => tile.remove());
    input.addEventListener('change', () => document.querySelector('form')!.append(tile));
    expect(await api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }], () => true, draft)).toBe(true);
    expect(await draft.clear()).toBe(true);
    expect(tile.isConnected).toBe(false); expect(box.textContent).toBe(''); draft.dispose();
  });
  it.each(['edited text', 'extra attachment', 'replacement attachment', 'navigation'])('preserves the entire draft after %s breaks exact ownership', async reason => {
    const input = upload();
    document.execCommand = command => { if (command === 'delete') box.replaceChildren(); return true; };
    let current = true;
    const draft = api.captureComposerDraft('Exact app prompt', () => current);
    const tile = document.createElement('button'); tile.type = 'button'; tile.setAttribute('aria-label', 'Remove file 1: app.webp');
    const removed = vi.fn(); tile.addEventListener('click', removed);
    input.addEventListener('change', () => document.querySelector('form')!.append(tile));
    expect(await api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }], () => current, draft)).toBe(true);
    if (reason === 'edited text') box.textContent += ' user change';
    if (reason === 'extra attachment') tile.after(tile.cloneNode(true));
    if (reason === 'replacement attachment') tile.replaceWith(tile.cloneNode(true));
    if (reason === 'navigation') current = false;
    expect(await draft.clear()).toBe(false);
    expect(removed).not.toHaveBeenCalled(); expect(box.textContent).not.toBe(''); draft.dispose();
  });
  it('withdraws exact app text across one remount after send authority is revoked', () => {
    document.execCommand = command => { if (command === 'delete') api.composer()?.replaceChildren(); return true; };
    let current = true;
    const draft = api.captureComposerDraft('Exact app prompt', () => current);
    current = false;
    const replacement = box.cloneNode(true) as HTMLElement;
    box.replaceWith(replacement);
    box = replacement;
    expect(draft.current()).toBe(false);
    expect(draft.withdraw()).toBe(true);
    expect(box.textContent).toBe('');
    draft.dispose();
  });
  it('does not withdraw a changed remounted draft after send authority is revoked', () => {
    document.execCommand = command => { if (command === 'delete') api.composer()?.replaceChildren(); return true; };
    let current = true;
    const draft = api.captureComposerDraft('Exact app prompt', () => current);
    current = false;
    const replacement = box.cloneNode(true) as HTMLElement;
    replacement.textContent = 'User-authored replacement';
    box.replaceWith(replacement);
    box = replacement;
    expect(draft.withdraw()).toBe(false);
    expect(box.textContent).toBe('User-authored replacement');
    draft.dispose();
  });
  it.each(['Remove file:', 'Remove file 1:'])('waits for matching %s attachment and upload completion before Send', async (label) => {
    const input = upload();
    const tile = document.createElement('button'); tile.type = 'button';
    tile.setAttribute('aria-label', `${label} example.webp`); tile.setAttribute('aria-busy', 'true');
    input.addEventListener('change', () => document.querySelector('form')!.append(tile));
    const result = api.uploadImages([{ name: 'example.webp', dataUrl: 'data:image/webp;base64,YQ==' }]);
    let settled = false; void result.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    tile.removeAttribute('aria-busy');
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe(true);
  });

  it('rejects invalid attachments before changing the native file input', async () => {
    const input = upload(); const changed = vi.fn(); input.addEventListener('change', changed);
    expect(await api.uploadImages([{ name: 'bad.webp', dataUrl: 'data:image/png;base64,YQ==' }])).toBe(false);
    expect(changed).not.toHaveBeenCalled();
  });

  it('does not add app images to an existing attachment-only draft', async () => {
    const input = upload(); const changed = vi.fn(); input.addEventListener('change', changed);
    const tile = document.createElement('button'); tile.setAttribute('aria-label', 'Remove file: personal.webp');
    document.querySelector('form')!.append(tile);
    expect(await api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }])).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    expect(tile.isConnected).toBe(true);
  });

  it('refuses extra attachments added while the requested upload is completing', async () => {
    const input = upload();
    input.addEventListener('change', () => {
      for (const name of ['app.webp', 'personal.webp']) {
        const tile = document.createElement('button'); tile.setAttribute('aria-label', `Remove file: ${name}`);
        document.querySelector('form')!.append(tile);
      }
    });
    expect(await api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }])).toBe(false);
    expect(document.querySelectorAll('[aria-label^="Remove file:"]')).toHaveLength(2);
  });

  it('requires distinct new tiles with exact filenames rather than substring matches', async () => {
    const input = upload();
    const form = document.querySelector('form')!;
    const old = document.createElement('button'); old.setAttribute('aria-label', 'Other action'); form.append(old);
    const tile = document.createElement('button'); tile.setAttribute('aria-label', 'Remove file: data.webp');
    input.addEventListener('change', () => form.append(tile));
    const result = api.uploadImages(Array.from({ length: 2 }, () => ({ name: 'a.webp', dataUrl: 'data:image/webp;base64,YQ==' })));
    let settled = false; void result.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    tile.setAttribute('aria-label', 'Remove file: a.webp');
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    const second = document.createElement('button'); second.setAttribute('aria-label', 'Remove file: a.webp'); form.append(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe(true);
  });
});


describe('transport failures in German', () => {
  // Measured 2026-10-14 on a German account: a long answer whose stream broke showed
  // "Verbindung unterbrochen…" after every reload, and its end the delivery timeout alert with
  // "Erneut versuchen". Neither was a failure, so each recovery reload claimed a phantom turn.
  it('recognises the delivery timeout alert with its localized Retry', () => {
    const alert = document.createElement('div');
    alert.setAttribute('role', 'alert');
    alert.innerHTML = '<p>Zeitüberschreitung bei der Übermittlung der Nachricht. Bitte versuche es erneut.</p><button>Erneut versuchen</button>';
    document.body.append(alert);
    expect(api.errors()).toEqual([expect.objectContaining({ recoverable: true })]);
    alert.remove();
  });

  it('recognises the interrupted-connection notice', () => {
    const card = document.createElement('div');
    card.innerHTML = '<p>Verbindung unterbrochen. Warten auf die vollständige Antwort.</p><button>Erneut versuchen</button>';
    document.body.append(card);
    expect(api.errors()).toEqual([
      expect.objectContaining({ text: 'Verbindung unterbrochen. Warten auf die vollständige Antwort.', recoverable: true })
    ]);
    card.remove();
  });

  it('still ignores other German announcements', () => {
    for (const text of ['Einstellungen gespeichert', 'Die Verbindung wurde unterbrochen, als ich den Server neu startete.']) {
      const alert = document.createElement('div');
      alert.setAttribute('role', 'alert');
      alert.textContent = text;
      document.body.append(alert);
      expect(api.errors(), text).toEqual([]);
      alert.remove();
    }
  });
});

describe('transport failures in Portuguese', () => {
  // Measured 2026-10-12 on a pt-BR account: a send ChatGPT could not deliver showed this alert with
  // its Retry button, and the dropped answer "Conexão interrompida…". Read only in English, neither
  // was a failure, so the undelivered message counted as sent and nothing retried it.
  it('recognises the delivery timeout alert with its localized Retry', () => {
    const alert = document.createElement('div');
    alert.setAttribute('role', 'alert');
    alert.innerHTML = '<p>A entrega da mensagem atingiu o tempo limite. Tente novamente.</p><button>Tentar novamente</button>';
    document.body.append(alert);
    expect(api.errors()).toEqual([expect.objectContaining({ recoverable: true })]);
    alert.remove();
  });

  it('recognises the interrupted-connection card by its Retry control', () => {
    const card = document.createElement('div');
    card.innerHTML = '<p>Conexão interrompida. Aguardando a resposta completa </p><button>Tentar novamente</button>';
    document.body.append(card);
    expect(api.errors()).toEqual([
      expect.objectContaining({ text: 'Conexão interrompida. Aguardando a resposta completa', recoverable: true })
    ]);
    card.remove();
  });

  it('still ignores other Portuguese announcements', () => {
    const alert = document.createElement('div');
    alert.setAttribute('role', 'alert');
    alert.textContent = 'Configurações salvas';
    document.body.append(alert);
    expect(api.errors()).toEqual([]);
    alert.remove();
  });
});

describe('transport-card scan cost', () => {
  it('skips hundreds of sidebar buttons without reading innerText and still finds the real card', () => {
    const sidebar = document.createElement('nav');
    const readSidebarText = vi.fn(function (this: HTMLElement) { return this.textContent; });
    Object.defineProperty(sidebar, 'innerText', { get: readSidebarText });
    for (let index = 0; index < 300; index++) {
      const row = document.createElement('div');
      const control = document.createElement('button');
      control.textContent = `Chat ${index}`;
      Object.defineProperty(control, 'innerText', { get: readSidebarText });
      Object.defineProperty(row, 'innerText', { get: readSidebarText });
      row.append(control); sidebar.append(row);
    }
    document.body.append(sidebar);
    const card = document.createElement('div');
    card.innerHTML = '<p>Resume stream unavailable </p><button>Reintentar</button>';
    document.body.append(card);

    for (let tick = 0; tick < 3; tick++) {
      expect(api.errors()).toEqual([
        expect.objectContaining({ text: 'Resume stream unavailable', recoverable: true })
      ]);
    }
    expect(readSidebarText.mock.calls.length).toBe(0);
  });

  it.each(['nav', 'aside', 'header', 'form', '[role="navigation"]', '[role="menu"]'])(
    'does not read or classify a retry-like control inside %s', selector => {
      const host = document.createElement(selector.startsWith('[') ? 'div' : selector);
      if (selector.startsWith('[')) host.setAttribute('role', selector.includes('navigation') ? 'navigation' : 'menu');
      host.innerHTML = '<p>Resume stream unavailable </p><button>Reintentar</button>';
      const readText = vi.fn(function (this: HTMLElement) { return this.textContent; });
      Object.defineProperty(host, 'innerText', { get: readText });
      Object.defineProperty(host.querySelector('button')!, 'innerText', { get: readText });
      document.body.append(host);

      expect(api.errors()).toEqual([]);
      expect(readText.mock.calls.length).toBe(0);
    }
  );

  it('still finds an English Retry card rendered beside the composer', () => {
    const form = document.createElement('form');
    form.innerHTML = '<div><p>A network error occurred. </p><button>Retry</button></div><div contenteditable="true"></div>';
    document.body.append(form);

    expect(api.errors()).toEqual([
      expect.objectContaining({ text: 'A network error occurred. Retry', recoverable: true })
    ]);
  });

  it('classifies Stream cache expired with a localized Retry control as recoverable', () => {
    const card = document.createElement('div');
    card.innerHTML = '<p>Stream cache expired </p><button>Reintentar</button>';
    document.body.append(card);

    expect(api.errors()).toEqual([
      expect.objectContaining({ text: 'Stream cache expired', recoverable: true })
    ]);
  });

  // ChatGPT's own notice for a full conversation (reported on #2284): red text in an outlined card with a
  // "Start new chat" button. The chat takes no more messages, so it is not a transport failure to retry.
  it('records ChatGPT\'s maximum-length notice as a failure no reload can repair', () => {
    const card = document.createElement('div');
    card.innerHTML = '<p>You\u2019ve reached the maximum length for this conversation, but you can keep talking by starting a new chat.</p><button>Start new chat</button>';
    document.body.append(card);

    expect(api.errors()).toEqual([expect.objectContaining({
      text: 'You\u2019ve reached the maximum length for this conversation, but you can keep talking by starting a new chat.',
      recoverable: false,
      fullConversation: true
    })]);
  });

  it('does not take the notice on a retained page that CSS hides for the maximum-length notice', () => {
    const kept = document.createElement('div');
    kept.setAttribute('data-app-shell-page-surface', 'true');
    kept.style.display = 'none';
    kept.innerHTML = '<p>You\u2019ve reached the maximum length for this conversation, but you can keep talking by starting a new chat.</p><button>Start new chat</button>';
    document.body.append(kept);

    expect(api.errors()).toEqual([]);
  });

  it('keeps two visible notice cards with the same sentence as two occurrences', () => {
    for (let at = 0; at < 2; at++) {
      const card = document.createElement('div');
      card.innerHTML = '<p>You\u2019ve reached the maximum length for this conversation, but you can keep talking by starting a new chat.</p><button>Start new chat</button>';
      document.body.append(card);
    }

    const found = api.errors() as Array<{ node?: unknown }>;
    expect(found).toHaveLength(2);
    expect(found[0]!.node).not.toBe(found[1]!.node);
  });

  it.each([
    ['the same words written in an answer', '<div class="markdown"><p>You\'ve reached the maximum length for this conversation, but you can keep talking by starting a new chat.</p><button>Start new chat</button></div>'],
    ['other words beside the button', '<p>You have reached the daily limit for this feature.</p><button>Start new chat</button>'],
    ['the sentence with extra text around it', '<p>Note: you\'ve reached the maximum length for this conversation, but you can keep talking by starting a new chat. Please read the guide.</p><button>Start new chat</button>']
  ])('does not take %s for the maximum-length notice', (_name, html) => {
    const card = document.createElement('div');
    card.innerHTML = html;
    document.body.append(card);

    expect(api.errors()).toEqual([]);
  });

  it.each([500, 5000])('rejects a %i-character container before reading its rendered text', length => {
    const host = document.createElement('div');
    const control = document.createElement('button');
    control.textContent = 'Reintentar';
    host.append('x'.repeat(length - control.textContent.length), control);
    const readText = vi.fn(() => 'Resume stream unavailable Reintentar');
    Object.defineProperty(host, 'innerText', { get: readText });
    document.body.append(host);

    expect(host.textContent).toHaveLength(length);
    expect(api.errors()).toEqual([]);
    expect(readText.mock.calls.length).toBe(0);
  });
});

describe('provider limit notice', () => {
  it('records and acknowledges the exact Korean access notice once without accepting other dialogs', () => {
    const notice = document.createElement('div'); notice.setAttribute('role', 'dialog');
    notice.innerHTML = '<h2>요청이 너무 많습니다</h2><p>요청을 너무 빠르게 보내고 있습니다. 데이터를 보호하기 위해 대화에 대한 액세스가 일시적으로 제한되었습니다. 몇 분 후 다시 시도해 주세요.</p><button>알겠습니다</button>';
    document.body.append(notice);
    const click = vi.fn(); notice.querySelector('button')!.addEventListener('click', click);
    expect(api.errors()).toEqual([expect.objectContaining({ blocking: true, recoverable: false })]);
    expect(click).toHaveBeenCalledTimes(1);
    api.errors(); expect(click).toHaveBeenCalledTimes(1);
    const unrelated = notice.cloneNode(true) as HTMLElement;
    unrelated.querySelector('h2')!.textContent = 'Permission required';
    const accept = vi.fn(); unrelated.querySelector('button')!.addEventListener('click', accept);
    document.body.append(unrelated); api.errors(); expect(accept).not.toHaveBeenCalled();
    const hidden = notice.cloneNode(true) as HTMLElement; hidden.setAttribute('aria-hidden', 'true');
    hidden.querySelector('button')!.addEventListener('click', accept); document.body.append(hidden);
    api.errors(); expect(accept).not.toHaveBeenCalled();
  });
  it('recognizes only the visible provider access-limit dialog as a blocking nontransport error', () => {
    const notice = document.createElement('div');
    notice.innerHTML = '<h2>Too many requests</h2><p>We have temporarily limited access to conversations to protect your data. Please wait a few minutes.</p>';
    document.body.append(notice);
    expect(api.errors()).toEqual([]);
    notice.setAttribute('role', 'dialog');
    expect(api.errors()).toEqual([expect.objectContaining({ blocking: true, recoverable: false, text: expect.stringContaining('Too many requests') })]);
    notice.querySelector('p')!.setAttribute('role', 'alert');
    expect(api.errors()).toHaveLength(1);
    notice.setAttribute('aria-hidden', 'true'); expect(api.errors()).toEqual([]);
    notice.querySelector('p')!.removeAttribute('role');
    notice.removeAttribute('aria-hidden'); notice.querySelector('p')!.textContent = 'An article about rate limits';
    expect(api.errors()).toEqual([]);
  });
});

describe('rendered temporary-chat state independent of language', () => {
  function toggle(label: string, checked: boolean) {
    const control = document.createElement('button');
    control.setAttribute('aria-label', label);
    control.innerHTML = `<svg style="opacity:${checked ? 0 : 1}"><use href="/cdn/assets/sprites-shell-anyhash.svg#chat-temp"></use></svg><svg aria-hidden="true" style="opacity:${checked ? 1 : 0}"><use href="/cdn/assets/sprites-shell-anyhash.svg#chat-temp-checked"></use></svg>`;
    document.body.append(control);
    return control;
  }
  function currentToggle(label: string, active: boolean) {
    const control = document.createElement('button');
    control.setAttribute('aria-label', label);
    const paths = [
      'M16.8525 7.06128C17.1968 6.93341 17.5801 7.10859 17.708 7.45288Z',
      'M2.29199 7.45288C2.41986 7.10859 2.80317 6.93341 3.14746 7.06128Z',
      'M11.957 7.40698C12.1557 7.09821 12.5671 7.00824 12.8756 7.20697Z'
    ];
    if (active) paths.push('M9.99902 2.25171C11.8772 2.25171 13.6066 2.88171 14.9531 3.93042Z');
    control.innerHTML = `<svg viewBox="0 0 20 20">${paths.map(d => `<path d="${d}"></path>`).join('')}</svg>`;
    document.body.append(control);
    return control;
  }
  it.each(['Temporären Chat ausschalten', '一時チャットをオフにする', 'Turn off temporary chat', ''])('reads the checked glyph with arbitrary label %s', label => {
    toggle(label, true);
    expect(api.temporaryChatReady()).toBe(true);
  });
  it.each(['beliebig', '任意', ''])('reads the current four-path active temporary-chat icon with arbitrary label %s', label => {
    currentToggle(label, true);
    expect(api.temporaryChatReady()).toBe(true);
  });
  it.each([[true, true], [false, false]])('reads the checked glyph behind the codex-icon- sprite prefix (checked %s)', (checked, active) => {
    // The sprite ids gained a `codex-icon-` prefix on 2026-11-02 (see the microphone anchor).
    const control = toggle('beliebig', checked);
    for (const use of control.querySelectorAll('use')) use.setAttribute('href', use.getAttribute('href')!.replace('#chat-temp', '#codex-icon-chat-temp'));
    expect(api.temporaryChatReady()).toBe(active);
  });
  it('does not take a checked glyph whose own <use> is hidden', () => {
    const control = toggle('beliebig', false);
    // The visible svg holds the checked glyph, but the <use> element itself is hidden.
    const svg = control.querySelector('svg')!;
    svg.innerHTML = '<use href="/cdn/assets/icons-anyhash.svg#codex-icon-chat-temp-checked" style="display:none"></use>';
    expect(api.temporaryChatReady()).toBe(false);
  });
  it('does not mistake the current three-path inactive temporary-chat icon for active mode', () => {
    currentToggle('Temporary chat', false);
    expect(api.temporaryChatReady()).toBe(false);
  });
  it('accepts the current Temporary Chat introduction wording', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.innerHTML = '<h2>Temporary chat</h2><p>This chat won\'t appear in history.</p><button>Continue</button>';
    document.body.append(dialog);
    const clicked = vi.fn();
    dialog.querySelector('button')!.addEventListener('click', clicked);
    api.confirmTemporaryChatIntroduction();
    expect(clicked).toHaveBeenCalledOnce();
  });
  /**
   * The same answer from the page's own state, for a layout that no longer draws the glyph.
   *
   * Measured on 2026-09-25 across both kinds of chat: React holds `entry.isTemporaryChat`, true
   * on `/c/<id>?temporary-chat=true` and false on an ordinary chat. `fiber.js` stamps that onto
   * the turn with the pathname it was observed on, so a stamp left behind by another route
   * cannot answer for this one — the same rule the running hint beside it follows.
   */
  it('accepts the state a mounted turn published, and only for this route', () => {
    const shell = document.createElement('main');
    shell.setAttribute('data-app-shell-main-surface', '');
    shell.innerHTML = '<div data-thread-find-target="conversation"><div data-turn-key="t-1"></div></div>';
    document.body.append(shell);
    const turn = shell.querySelector('[data-turn-key]')!;
    expect(api.temporaryChatReady(), 'an unstamped turn claimed the mode').toBe(false);

    turn.setAttribute('data-clf-temporary-chat', '/c/somewhere-else');
    expect(api.temporaryChatReady(), 'a stamp from another route answered for this one').toBe(false);

    turn.setAttribute('data-clf-temporary-chat', dom.window.location.pathname);
    expect(api.temporaryChatReady()).toBe(true);
  });

  it('does not mistake a hidden checked glyph, English wording or URL intent for active mode', () => {
    dom.reconfigure({ url: 'https://chatgpt.com/?temporary-chat=true' });
    toggle('Turn off temporary chat', false);
    expect(api.temporaryChatReady()).toBe(false);
  });
  it('rejects a hidden toolbar or a glyph quoted in assistant content', () => {
    const control = toggle('arbitrary', true);
    control.hidden = true;
    expect(api.temporaryChatReady()).toBe(false);
    control.hidden = false;
    const authored = document.createElement('div'); authored.setAttribute('data-message-author-role', 'assistant');
    document.body.append(authored); authored.append(control);
    expect(api.temporaryChatReady()).toBe(false);
  });
});


describe('locale-independent provider composer evidence', () => {
  it.each([['ja', '送信', '回答を停止'], ['ar', 'إرسال', 'إيقاف الإجابة']])('uses provider Send and Stop identities in %s', (language, sendLabel, stopLabel) => {
    document.documentElement.lang = language;
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
    button.setAttribute('aria-label', sendLabel);
    button.textContent = sendLabel;
    expect(api.sendButton()).toBe(button);
    expect(api.generating()).toBe(false);
    button.dataset.testid = 'stop-button';
    button.id = 'composer-submit-button';
    button.setAttribute('aria-label', stopLabel);
    expect(api.sendButton()).toBeNull();
    expect(api.generating()).toBe(true);
    expect(api.stopGeneration(() => true)).toBe(true);
  });

  it.each([['ja', '音声入力'], ['ar', 'إملاء']])('anchors to the provider microphone glyph in %s', (language, label) => {
    document.documentElement.lang = language;
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
    button.removeAttribute('data-testid'); button.setAttribute('aria-label', label);
    button.id = 'composer-submit-button';
    button.innerHTML = '<svg><use href="#microphone-regular-24"></use></svg>';
    const trailing = button.parentElement!;
    // The observed grid area survives even when no test id names its action row.
    trailing.removeAttribute('data-testid'); trailing.className = '[grid-area:trailing]';
    expect(api.composerActions()).toEqual({ host: trailing, before: button });
    expect(api.sendButton()).toBeNull();
    expect(api.generating()).toBe(false);
    expect(api.stopGeneration(() => true)).toBe(false);
  });

  it('anchors to the provider microphone in an empty composer without action-row markers', () => {
    // ChatGPT 2026-10-17 (German UI): no test ids and no trailing grid area anywhere in the
    // composer, the microphone glyph is microphone-light-*, and an empty composer shows Voice,
    // not Send. The app's composer control never appeared on such a page.
    document.documentElement.lang = 'de-DE';
    document.querySelector('form')!.innerHTML = '<div id="prompt-textarea" contenteditable="true"></div>' +
      '<div class="flex justify-end"><div><div><span><button type="button" aria-label="ChatGPT-Modell auswählen">5.6</button></span></div></div>' +
      '<div id="row"><div id="mic-wrap"><div><span><button type="button" aria-label="Diktieren"><svg><use href="/cdn/sprites.svg#microphone-light-20"></use></svg></button></span></div></div>' +
      '<div><button type="button" aria-label="Sprachchat starten"><svg><use href="/cdn/sprites.svg#voice-regular-20"></use></svg></button></div></div></div>';
    expect(api.sendButton()).toBeNull();
    expect(api.composerActions()).toEqual({ host: document.getElementById('row'), before: document.getElementById('mic-wrap') });
  });

  it.each(['microphone-light-20', 'codex-icon-microphone-light-20'])('anchors to the microphone whatever prefix the sprite carries (%s)', glyph => {
    // ChatGPT 2026-11-02 (German UI, logged in): the sprite ids gained a `codex-icon-` prefix
    // (`#codex-icon-microphone-light-20`, `#codex-icon-voice-regular-20`), so an empty composer
    // had no anchor again and the app's composer control never appeared until something was typed.
    document.documentElement.lang = 'de-DE';
    document.querySelector('form')!.innerHTML = '<div id="prompt-textarea" contenteditable="true"></div>' +
      '<div class="flex justify-end"><div><div><span><button type="button" aria-label="ChatGPT-Modell auswählen">5.6</button></span></div></div>' +
      `<div id="row"><div id="mic-wrap" class="flex shrink-0 items-center empty:hidden"><button type="button" aria-label="Diktieren"><svg><use href="/cdn/assets/icons-anyhash.svg#${glyph.replace('20', '16')}"></use></svg><svg><use href="/cdn/assets/icons-anyhash.svg#${glyph}"></use></svg></button></div>` +
      '<div><button type="button" aria-label="Sprachchat starten"><svg><use href="/cdn/assets/icons-anyhash.svg#codex-icon-voice-regular-20"></use></svg></button></div></div></div>';
    expect(api.sendButton()).toBeNull();
    expect(api.composerActions()).toEqual({ host: document.getElementById('row'), before: document.getElementById('mic-wrap') });
  });

  it('does not take a sprite that only ends like the microphone for it', () => {
    button.parentElement!.removeAttribute('data-testid');
    button.removeAttribute('data-testid'); button.removeAttribute('aria-label');
    button.innerHTML = '<svg><use href="#codex-icon-notmicrophone-light-20"></use></svg>';
    expect(api.composerActions()).toBeNull();
  });

  it('does not anchor to a microphone glyph in prose or outside the composer', () => {
    button.parentElement!.removeAttribute('data-testid');
    button.removeAttribute('data-testid'); button.removeAttribute('aria-label');
    button.innerHTML = '<svg><use href="#plus-regular-24"></use></svg>';
    const quote = document.createElement('section'); quote.setAttribute('data-testid', 'conversation-turn-1');
    quote.innerHTML = '<button><svg><use href="#microphone-regular-24"></use></svg></button>';
    document.body.prepend(quote);
    const outside = document.createElement('div');
    outside.innerHTML = '<button><svg><use href="#microphone-light-20"></use></svg></button>';
    document.body.append(outside);
    expect(api.composerActions()).toBeNull();
    expect(api.sendButton()).toBeNull();
    expect(api.generating()).toBe(false);
  });

  // #2631: ChatGPT's current composer, measured on a Russian page (2.1.61): the form has no
  // `data-chatgpt-composer`, the Send button has no test id, and its label is translated.
  const primaryComposer = (action: string) =>
    '<form data-composer-placement="home" data-thread-find-composer="true">' +
    '<div contenteditable="true" role="textbox" data-composer-markdown="">Привет</div>' + action + '</form>';
  const STOP_SQUARE_PATH = 'M4.5 5.75C4.5 5.05964 5.05964 4.5 5.75 4.5H14.25C14.9404 4.5 15.5 5.05964 15.5 5.75V14.25C15.5 14.9404 14.9404 15.5 14.25 15.5H5.75C5.05964 15.5 4.5 14.9404 4.5 14.25V5.75Z';

  it.each([['ru', 'Отправить'], ['de', 'Prompt senden'], ['es', 'Enviar mensaje'], ['ja', 'プロンプトを送信']])(
    'finds the localized Send by its primary-action submit control without a label (%s)', (language, label) => {
      document.documentElement.lang = language;
      document.body.innerHTML = primaryComposer(
        `<button type="submit" aria-label="${label}" data-composer-primary-action="" data-state="closed"><svg><path d="M2 2"/></svg></button>`);
      expect(api.sendButton(), `${language} Send was not found`).toBe(document.querySelector('button[type="submit"]'));
    });

  it('does not take the voice, Stop, ambiguous, foreign or plain controls of that composer for Send', () => {
    const voice = '<button type="button" aria-label="Голосовой ввод" data-composer-primary-action="" data-state="closed">' +
      '<svg><path d="M1 1"/><path d="M2 2"/><path d="M3 3"/><path d="M4 4"/></svg></button>';
    document.body.innerHTML = primaryComposer(voice);
    expect(api.sendButton(), 'a non-submit voice control was read as Send').toBeNull();

    // Even if Stop were a submit control, it must not be offered as Send, in any language.
    document.body.innerHTML = primaryComposer(
      `<button type="submit" aria-label="Остановить" data-composer-primary-action=""><svg><path d="${STOP_SQUARE_PATH}"/></svg></button>`);
    expect(api.sendButton(), 'Stop was read as Send').toBeNull();

    const send = '<button type="submit" aria-label="Отправить" data-composer-primary-action=""><svg><path d="M2 2"/></svg></button>';
    document.body.innerHTML = primaryComposer(send + send);
    expect(api.sendButton(), 'two candidates were guessed between').toBeNull();

    document.body.innerHTML = primaryComposer('<button type="submit" aria-label="Отправить">x</button>');
    expect(api.sendButton(), 'a submit control without the primary-action mark was taken').toBeNull();

    document.body.innerHTML = primaryComposer('') +
      '<form><button type="submit" aria-label="Отправить" data-composer-primary-action=""><svg><path d="M2 2"/></svg></button></form>';
    expect(api.sendButton(), 'a control of another form was taken').toBeNull();
  });

  it.each(['画像.webp', 'صورة.webp'])('recognizes the provider attachment group independently of translated removal labels (%s)', name => {
    const group = document.createElement('div'); group.setAttribute('role', 'group'); group.setAttribute('aria-label', name);
    group.innerHTML = '<div data-default-action="true"><button type="button">開く</button></div><button aria-label="削除" type="button">×</button>';
    document.querySelector('form')!.append(group);
    expect(api.hasComposerAttachments()).toBe(true);
    group.querySelector('[data-default-action]')!.removeAttribute('data-default-action');
    expect(api.hasComposerAttachments()).toBe(false);
    group.firstElementChild!.setAttribute('data-default-action', 'true');
    group.append(group.lastElementChild!.cloneNode(true));
    expect(api.hasComposerAttachments()).toBe(false);
  });

  it.each(['画像を編集', '分享此图片'])('keeps a localized generated-output action beside a hidden duplicate tool row (%s)', actionLabel => {
    const section = document.createElement('section');
    section.setAttribute('data-testid', 'conversation-turn-output-action');
    section.setAttribute('data-turn', 'assistant');
    section.setAttribute('data-turn-id', 'output-action');
    const layout = document.createElement('div');
    const branch = document.createElement('div');
    const tool = document.createElement('span'); tool.className = 'tool-message'; tool.textContent = 'Called image tool';
    const disclosure = document.createElement('button'); disclosure.setAttribute('aria-label', 'Called image tool');
    const action = document.createElement('button'); action.setAttribute('aria-label', actionLabel);
    branch.append(tool, disclosure, action); layout.append(branch); section.append(layout); document.body.append(section);

    const turn = api.turns().find(item => item.id === 'output-action')!;
    const blocks = api.toolBlocks(turn);
    expect(blocks).toEqual([tool]);
    api.hideActivity(turn, blocks);
    expect(tool.getAttribute('data-clf-native-hidden')).toBe('1');
    expect(disclosure.getAttribute('data-clf-native-hidden')).toBe('1');
    expect(action.closest('[data-clf-native-hidden]')).toBeNull();
  });
});

// 2026-10-15: the diagnostics report says which of ChatGPT's controls the extension still finds,
// so a report after ChatGPT changed its page says what broke without a follow-up question.
describe('page checks for the diagnostics report', () => {
  type Checks = { composer: boolean; sendArea: boolean; modelMenu: boolean; plusMenu: boolean; language: string | null };
  const checks = () => (api as unknown as { pageChecks(): Checks }).pageChecks();

  it('finds the composer, its send area and the model menu on a normal page, and names the page language', () => {
    document.documentElement.lang = 'de-DE';
    const plus = document.createElement('button'); plus.id = 'composer-plus-btn'; document.querySelector('form')!.prepend(plus);
    expect(checks()).toEqual({ composer: true, sendArea: true, modelMenu: true, plusMenu: true, language: 'de-DE' });
    // Measured 2026-10-15: the current composer's + button has no id, only its navigation target.
    plus.removeAttribute('id'); plus.setAttribute('data-composer-navigation-target', 'add-context');
    expect(checks().plusMenu).toBe(true);
    plus.remove();
    expect(checks().plusMenu).toBe(false);
  });

  it('says what is missing when ChatGPT moved things, and reports no text from the page', () => {
    document.querySelector('form')!.remove();
    document.documentElement.lang = 'en <script>';
    expect(checks()).toEqual({ composer: false, sendArea: false, modelMenu: false, plusMenu: false, language: null });
  });
});

/**
 * #1792: ChatGPT turns a pasted URL into a rich-link preview and puts the preview's own <style> inside
 * the editor. Its CSS is part of `textContent` but not of the prompt, so an untouched prompt read as
 * changed: Compact & Resume never sent its handoff ("ChatGPT replaced the composer while inserting the
 * bootstrap"), and a lease on any prompt with a link was lost.
 */
describe('a rich-link preview inside the editor (#1792)', () => {
  const css = '@supports (display:grid){.link-card{display:grid}}@media (min-width:600px){.link-card{gap:8px}}';
  const enrich = () => {
    const card = document.createElement('span');
    card.className = 'link-card';
    const style = document.createElement('style');
    style.textContent = css;
    card.append(style);
    box.append(card);
  };

  it('reads the prompt without the preview stylesheet', () => {
    enrich();
    expect(box.textContent).toContain('@supports');
    expect(api.composerText()).toBe('Exact app prompt');
    expect(api.composerText(box)).toBe('Exact app prompt');
  });

  it('reads nothing from a stylesheet that is itself a direct child of the editor', () => {
    const style = document.createElement('style');
    style.textContent = css;
    box.append(style);
    expect(api.composerText(style)).toBe('');
    expect(api.composerText()).toBe('Exact app prompt');
  });

  it('keeps the lease on an untouched prompt when ChatGPT adds a preview', () => {
    const draft = api.captureComposerDraft('Exact app prompt');
    enrich();
    expect(draft.current()).toBe(true);
  });

  it('still notices a real edit next to a preview', () => {
    const draft = api.captureComposerDraft('Exact app prompt');
    enrich();
    box.append(document.createTextNode(' and more'));
    expect(draft.current()).toBe(false);
  });

  it('keeps literal style text that the prompt itself contains', () => {
    box.textContent = 'Explain <style> tags';
    expect(api.composerText()).toBe('Explain <style> tags');
  });

  it('sends a prompt whose link became a preview while Send waited', async () => {
    const sends = vi.fn(() => { box.textContent = ''; });
    button.addEventListener('click', sends);
    const sent = api.send({ acceptanceTimeoutMs: 1000, beforeSend: async () => { enrich(); return true; } });
    await vi.advanceTimersByTimeAsync(50);
    expect(await sent).toBe(true);
    expect(sends).toHaveBeenCalledTimes(1);
  });
});

describe('whether ChatGPT\'s sidebar lists a Project (#1759)', () => {
  const ours = 'g-p-11111111222233334444555555555555';
  const other = 'g-p-99999999888877776666555555555555';
  // The October 2026 sidebar: the Projects section holds the New project control and one row per
  // Project, collapsed or not, each naming its id (measured 2026-10-23).
  const sidebar = (rows: string[], { collapsed = 'false', create = true } = {}) => {
    const nav = document.createElement('nav');
    nav.innerHTML = `<div data-app-action-sidebar-section="" data-app-action-sidebar-section-collapsed="${collapsed}">
      ${create ? '<button data-app-action-sidebar-project-create="">New project</button>' : ''}
      <div role="list">${rows.map(id => `<div role="listitem"><div data-app-action-sidebar-project-id="${id}" data-app-action-sidebar-project-label="Work" data-app-action-sidebar-project-collapsed="true" role="button"></div></div>`).join('')}</div>
    </div><div data-app-action-sidebar-section="" data-app-action-sidebar-section-collapsed="false"><a href="/c/aaaa">A chat</a></div>`;
    document.body.prepend(nav);
  };

  it('says yes for a listed Project, collapsed rows included, and no for one it does not list', () => {
    sidebar([other, ours.toUpperCase()]);
    expect(api.sidebarListsProject(ours)).toBe(true);
    expect(api.sidebarListsProject('g-p-00000000000000000000000000000000')).toBe(false);
  });

  it('says no for an account whose open Projects section lists none', () => {
    sidebar([]);
    expect(api.sidebarListsProject(ours)).toBe(false);
  });

  it.each([
    ['the sidebar is closed', () => undefined],
    ['the Projects section is collapsed', () => sidebar([other], { collapsed: 'true' })],
    ['no section holds the New project control', () => sidebar([other], { create: false })]
  ])('cannot tell when %s', (_name, build) => {
    build();
    expect(api.sidebarListsProject(ours)).toBeNull();
  });
});
