/**
 * Regression tests for the unpacked Chrome companion itself.
 *
 * These execute the shipped JavaScript rather than a TypeScript reimplementation. The
 * DOM adapter runs against tiny structural fakes for the ChatGPT shapes we have seen in
 * the browser, and the service worker runs in a VM with fake Chrome storage so its
 * restart/durability rules are exercised without needing a Chrome process in CI.
 */

import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { APP_VERSION, BRIDGE_PROTOCOL } = await import('../src/main/version.js');

let domSource = '';
let backgroundSource = '';

beforeAll(async () => {
  [domSource, backgroundSource] = await Promise.all([
    fs.readFile(path.join(process.cwd(), 'extension', 'chatgpt-dom.js'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'extension', 'background.js'), 'utf8')
  ]);
  backgroundSource = backgroundSource.replace(/\r\n/g, '\n');
});
/** The worker's own conversationFromUrl, for the sandboxes that run one slice of the worker. */
const conversationFromUrl = (value: string): string | null => {
  const start = backgroundSource.indexOf('function conversationFromUrl(');
  const source = backgroundSource.slice(start, backgroundSource.indexOf('\n}\n', start) + 3);
  return (vm.runInNewContext(`${source}\nconversationFromUrl`, { URL }) as (v: string) => string | null)(value);
};

it.each([
  { state: 'active', replies: true, reason: null },
  { state: 'background', replies: true, reason: null },
  { state: 'replaced', replies: true, reason: 'document-changed' },
  { state: 'navigated', replies: true, reason: 'document-changed' },
  { state: 'terminal', replies: true, reason: 'document-changed' },
  { state: 'duplicate after reply', replies: true, reason: 'document-changed' },
  { state: 'duplicate', replies: false, reason: 'multiple-matching-tabs' },
  { state: 'rename duplicate', replies: false, reason: 'multiple-matching-tabs' },
  { state: 'rename absent', replies: false, reason: 'no-matching-tab' },
  { state: 'discarded', replies: false, reason: 'tab-unavailable' },
  { state: 'private only', replies: false, reason: 'no-matching-tab' }
])('checks only a uniquely matching live Web title document ($state)', async ({ state, replies, reason }) => {
  const source = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('async function matchingWebChatTabs('), source.indexOf('async function maintainOnce()'));
  const conversationId = '11111111-1111-4111-8111-111111111111';
  const id = '22222222-2222-4222-8222-222222222222';
  const target = { id: 7, status: 'complete', url: 'https://chatgpt.com/c/' + conversationId,
    active: state === 'active', incognito: state === 'private only', discarded: state === 'discarded' };
  const other = { ...target, id: 8, url: 'https://chatgpt.com/c/another-chat', active: !target.active, incognito: false };
  const duplicate = { ...target, id: 9 };
  const initial = state === 'rename absent' ? [other]
    : [other, target, ...(['duplicate', 'rename duplicate'].includes(state) ? [duplicate] : [])];
  const terminalDocuments: Record<string, string> = {};
  let reads = 0;
  const query = vi.fn(async ({ active }: { active?: boolean }) => {
    const afterReply = reads++ > 0;
    let tabs: Array<typeof target & { pendingUrl?: string }> = initial;
    if (afterReply) {
      if (state === 'terminal') terminalDocuments['7'] = 'doc-one';
      if (state === 'replaced') tabs = [other, duplicate];
      if (state === 'navigated') tabs = [other, { ...target, pendingUrl: other.url }];
      if (state === 'duplicate after reply') tabs = [other, target, duplicate];
    }
    return active ? tabs.filter(tab => tab.active) : tabs;
  });
  const call = vi.fn(async () => ({ ok: true }));
  const tabReply = vi.fn(async () => ({ title: 'Current Web title' }));
  const ownerStart = source.indexOf('function ownsDocument(');
  const ownership = source.slice(ownerStart, source.indexOf('async function markTerminal(', ownerStart));
  const check = vm.runInNewContext(ownership + code + '\ncheckWebChatTitle', {
    chrome: { tabs: { query } }, CHATGPT_TAB_URLS: ['https://chatgpt.com/*'],
    connectionEpoch: 1, token: 'fixture', disconnected: false,
    cleanConversationId: (value: string) => value, conversationFromUrl: (url: string) => url.split('/').at(-1),
    tabDocuments: { '7': 'doc-one' }, tabEpochs: { '7': 1 },
    terminalDocuments, retiredDocuments: {}, tabReply, call
  });
  await check({ id, conversationId, ...(state.startsWith('rename ') ? { rename: { title: 'After' } } : {}) });
  if (replies) {
    expect(tabReply).toHaveBeenCalledExactlyOnceWith(7, { type: 'clf-check-web-chat-title', conversationId }, { documentId: 'doc-one' }, 3000);
  } else {
    expect(tabReply).not.toHaveBeenCalled();
  }
  expect(call).toHaveBeenCalledExactlyOnceWith('/browser/web-chat-title', {
    method: 'POST', body: JSON.stringify({
      id, conversationId, title: reason ? null : 'Current Web title',
      ...(reason ? { reason } : {})
    })
  });
});

it.each([false, true])('checks tab uniqueness at native rename authorization (duplicate=%s)', async duplicate => {
  const source = backgroundSource;
  const start = source.indexOf('async web_chat_rename_commit(');
  const handler = source.slice(start, source.indexOf('  // Only the tab', start));
  const conversationId = '11111111-1111-4111-8111-111111111111';
  const page = { tab: 7, documentId: 'document', navigationEpoch: 1 };
  const tab = { id: page.tab, url: 'https://chatgpt.com/c/' + conversationId, status: 'complete' };
  const query = vi.fn(async () => [tab, ...(duplicate ? [{ ...tab, id: 8 }] : [])]);
  const call = vi.fn(async () => ({ ok: true, data: { ok: true } }));
  const helpers = source.slice(source.indexOf('async function matchingWebChatTabs('), source.indexOf('async function checkWebChatTitle('));
  const commit = vm.runInNewContext(`${helpers}\n({ ${handler} }).web_chat_rename_commit`, {
    chrome: { tabs: { query } }, CHATGPT_TAB_URLS: ['https://chatgpt.com/*'],
    conversationFromUrl, connectionEpoch: 1, ownsDocument: () => true,
    webChatRenameOwner: { id: 'rename', source: page, intent: 1, conversationId }, call
  });
  await expect(commit({ id: 'rename' }, null, page)).resolves.toEqual({ ok: !duplicate });
  expect(call).toHaveBeenCalledTimes(duplicate ? 0 : 1);
});

describe('extension release metadata', () => {
  it('keeps the app package, bundled extension and bridge protocol on the same release', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(process.cwd(), 'package.json'), 'utf8')) as { version: string };
    const lock = JSON.parse(await fs.readFile(path.join(process.cwd(), 'package-lock.json'), 'utf8')) as {
      version: string;
      packages?: Record<string, { version?: string }>;
    };
    const manifest = JSON.parse(
      await fs.readFile(path.join(process.cwd(), 'extension', 'manifest.json'), 'utf8')
    ) as { version: string };
    expect(pkg.version).toBe(APP_VERSION);
    expect(lock.version).toBe(APP_VERSION);
    expect(lock.packages?.['']?.version).toBe(APP_VERSION);
    expect(manifest.version).toBe(APP_VERSION);
    expect(BRIDGE_PROTOCOL).toBe(15);
    expect(backgroundSource).toContain('const BRIDGE_PROTOCOL = 15;');
  });

  /**
   * The Fiber helper is the one piece of this extension that runs in ChatGPT's own
   * JavaScript context, and it only does so because the manifest says `"world": "MAIN"`.
   * Lose that one word and the file still loads, still finds nothing — `__reactFiber$` is
   * invisible from an isolated world — and fails closed, so every collapsed row silently
   * goes back to standing for one call. That is a regression with no symptom, which is
   * why it is pinned here.
   */
  it('runs only the fiber and bounded usage readers in the page context', async () => {
    const manifest = JSON.parse(
      await fs.readFile(path.join(process.cwd(), 'extension', 'manifest.json'), 'utf8')
    ) as { content_scripts: Array<{ js: string[]; world?: string }> };

    const main = manifest.content_scripts.filter((entry) => entry.world === 'MAIN');
    expect(main).toHaveLength(2);
    expect(main.flatMap((entry) => entry.js).sort()).toEqual(['fiber.js', 'usage.js']);
    // The rest stays isolated: the page must not be able to reach the code that talks to
    // the service worker, holds the bridge token, or decides what gets recorded.
    for (const entry of manifest.content_scripts) {
      if (entry.world === 'MAIN') continue;
      expect(entry.js).not.toContain('fiber.js');
      expect(entry.world ?? 'ISOLATED').toBe('ISOLATED');
    }
  });

  /**
   * The helper's whole justification is that it reads props the page owns. What it may
   * hand back is an allowlist, and these are the two things that must never be in it: a
   * tool's arguments, which are the user's text, and the secrets observed inside them.
   */
  it('never sends tool arguments or secrets out of the page context', async () => {
    const source = await fs.readFile(path.join(process.cwd(), 'extension', 'fiber.js'), 'utf8');
    // Comments discuss the secrets by name; the code must never touch them.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/agent_key|authorization|access_token/i);
    // The payload is never turned into an object at all. It used to be parsed for its
    // `path`, which meant the arguments — the user's text, and the secrets observed inside
    // them — existed as live values in this scope, one careless line from crossing over.
    // The path is read off the front of the string instead, so `args` is never walked.
    expect(code).not.toMatch(/JSON\.parse/);
    expect(code).not.toMatch(/\bargs\b/);
    // Nor may a whole object be serialised across, which would defeat the allowlist.
    expect(code).not.toMatch(/JSON\.stringify/);
  });

  it('does not identify the provider Plugins panel by its localized tab label', async () => {
    const source = await fs.readFile(path.join(process.cwd(), 'extension', 'fiber.js'), 'utf8');
    expect(source).not.toContain('-trigger-Plugins');
    expect(source).toContain("^#settings\\/Plugins\\/plugin_");
    expect(source).toContain("document.querySelectorAll('[role=\"tabpanel\"]')");
    expect(source).toContain("props.connector?.id !== route[1]");
  });

  /**
   * The installed popup showed "Paired · port 8765" with a green dot and, underneath it,
   * a six-digit code field and a Pair button — a page contradicting itself about the one
   * thing it exists to report. There is nothing to type any more, so the way to keep that
   * from coming back is for the markup to have no field to type into.
   */
  it('has no pairing-code UI anywhere in the popup', async () => {
    const dir = path.join(process.cwd(), 'extension');
    const [html, js] = await Promise.all([
      fs.readFile(path.join(dir, 'popup.html'), 'utf8'),
      fs.readFile(path.join(dir, 'popup.js'), 'utf8')
    ]);
    expect(html).not.toMatch(/<form/i);
    expect(html).not.toMatch(/000000|six[- ]digit|pairing code/i);
    expect(html).not.toMatch(/type=["'](?:text|number|password)["']/i);
    expect(js).not.toMatch(/\bcode\b/);
    // The message the worker understands carries no code either.
    expect(js).not.toMatch(/type: 'pair'[^}]*code/);
  });

  it('ships Overwrite on by default and exposes one persistent toggle that refreshes immediately', async () => {
    const dir = path.join(process.cwd(), 'extension');
    const [content, html, js] = await Promise.all([
      fs.readFile(path.join(dir, 'content.js'), 'utf8'),
      fs.readFile(path.join(dir, 'popup.html'), 'utf8'),
      fs.readFile(path.join(dir, 'popup.js'), 'utf8')
    ]);
    expect(content).toContain("const RENDER_STREAM_KEY = 'renderStreamEnabled';");
    expect(content).toContain("const SHOW_TIMES_KEY = 'showStreamTimes';");
    expect(content).toContain('let RENDER_STREAM = TEST_MODE ? false : true;');
    expect(html).toContain('id="overwriteToggle"');
    expect(html).toContain('id="timeToggle"');
    expect(html).toContain('type="checkbox"');
    expect(html).not.toContain('id="overwriteBtn"');
    expect(js).toContain("const RENDER_STREAM_KEY = 'renderStreamEnabled';");
    expect(js).toContain("const SHOW_TIMES_KEY = 'showStreamTimes';");
    expect(js).toContain('chrome.storage.local.set');
    expect(js).toContain("type: 'overwriteNow'");
    expect(backgroundSource).toContain('async overwriteNow()');
    expect(backgroundSource).toContain("chrome.tabs.sendMessage(id, { type: 'clf-overwrite-now' })");
  });
});

// ---------------------------------------------------------------------- DOM

const TURN_SELECTOR = 'section[data-testid^="conversation-turn"]';
const TOOL_SELECTOR = 'span[class*="tool-message"]';

class FakeNode {
  textContent = '';
  innerText = '';
  className = '';
  tagName = 'DIV';
  children: FakeNode[] = [];
  private attrs = new Map<string, string>();
  private all = new Map<string, FakeNode[]>();
  private closestMatches = new Set<string>();

  constructor(attrs: Record<string, string> = {}, text = '') {
    for (const [key, value] of Object.entries(attrs)) this.attrs.set(key, value);
    this.textContent = text;
    this.innerText = text;
    this.className = attrs.class ?? '';
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  querySelectorAll(selector: string): FakeNode[] {
    // @ehkogh/#318: flat classic fixtures must understand the adapter's union selectors.
    return this.all.get(selector) ?? [...new Set(selector.split(/,\s*/).flatMap(part => this.all.get(part) ?? []))];
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  with(selector: string, nodes: FakeNode[]): this {
    this.all.set(selector, nodes);
    return this;
  }

  under(selector: string): this {
    this.closestMatches.add(selector);
    return this;
  }

  closest(selector: string): FakeNode | null {
    return selector.split(/,\s*/).some(part => this.closestMatches.has(part)) ? this : null;
  }

  /** Flat fakes: a node only ever contains itself, which is all toolBlocks() asks. */
  contains(other: FakeNode): boolean {
    return other === this;
  }
}

/** A tool block as the live page renders it: a short header line and nothing else. */
function toolBlock(label = 'Called tool'): FakeNode {
  return new FakeNode({ class: 'pointer-events-none contents' }, label);
}

interface DomApi {
  conversationId(): string | null;
  conversationFromPath(pathname: unknown): string | null;
  turns(): Array<{ node: FakeNode; nodes: FakeNode[]; id: string | null; role: string | null }>;
  messages(): Array<{ id: string; role: string; text: string; turnId: string | null }>;
  progressLine(turn: unknown): string | null;
  interrupted(turn: unknown): boolean;
  markProgress(turn: unknown): number;
  hideProgress(turn: unknown, hidden: boolean): void;
  toolBlocks(turn: unknown): FakeNode[];
  errors(): string[];
}

function loadDom(sections: FakeNode[], pathname = '/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'): DomApi {
  const document = {
    querySelectorAll: (selector: string) => (selector.split(/,\s*/).includes(TURN_SELECTOR) ? sections : []),
    querySelector: () => null
  };
  const context = vm.createContext({ document, location: { pathname } });
  vm.runInContext(domSource, context, { filename: 'chatgpt-dom.js' });
  return (context as unknown as { CLF_DOM: DomApi }).CLF_DOM;
}

function turn(role: 'user' | 'assistant', id: string): FakeNode {
  return new FakeNode({ 'data-testid': 'conversation-turn-1', 'data-turn': role, 'data-turn-id': id });
}

describe('ChatGPT DOM adapter', () => {
  const CONVERSATION = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  /**
   * Project conversations are routed under the project, and everything downstream — app
   * session, ownership registry, caller attribution — is keyed on the id this returns.
   * A shared snapshot is deliberately not a conversation this document can own.
   */
  it('recognises a conversation at the site root and inside a Project, and only those', () => {
    const dom = loadDom([]);
    for (const accepted of [
      `/c/${CONVERSATION}`,
      `/c/${CONVERSATION}/`,
      `/g/g-p-68abcdef1234/c/${CONVERSATION}`,
      `/g/g-p-68abcdef1234/c/${CONVERSATION}/`,
      `/g/g-abcdef/c/${CONVERSATION}`
    ]) {
      expect(dom.conversationFromPath(accepted), accepted).toBe(CONVERSATION);
    }

    for (const rejected of [
      '/',
      '/c/short',
      `/share/c/${CONVERSATION}`,
      `/share/${CONVERSATION}`,
      `/gpts/c/${CONVERSATION}`,
      `/g/g-p-one/g/g-p-two/c/${CONVERSATION}`
    ]) {
      expect(dom.conversationFromPath(rejected), rejected).toBeNull();
    }

    expect(dom.conversationFromPath(null)).toBeNull();
    expect(dom.conversationFromPath(undefined)).toBeNull();
  });

  it('reads the live route through that same parser', () => {
    expect(loadDom([], `/g/g-p-68abcdef1234/c/${CONVERSATION}`).conversationId()).toBe(CONVERSATION);
    expect(loadDom([], `/share/c/${CONVERSATION}`).conversationId()).toBeNull();
    expect(loadDom([], '/').conversationId()).toBeNull();
  });

  it('groups split assistant sections that share one data-turn-id before counting tool blocks', () => {
    const user = turn('user', 'user-1');
    const a1 = turn('assistant', 'request-1').with(TOOL_SELECTOR, [toolBlock(), toolBlock()]);
    const a2 = turn('assistant', 'request-1').with(TOOL_SELECTOR, [toolBlock(), toolBlock(), toolBlock()]);
    const dom = loadDom([user, a1, a2]);

    const turns = dom.turns();
    expect(turns).toHaveLength(2);
    const assistant = turns[1]!;
    expect(assistant.id).toBe('request-1');
    expect(assistant.nodes).toEqual([a1, a2]);
    expect(dom.toolBlocks(assistant)).toHaveLength(5);
  });

  /**
   * `div.pointer-events-none.contents` is a layout shape ChatGPT also uses for containers
   * that hold a whole answer. Counting one of those as a tool block inflates the block
   * count of the turn, which is exactly what the relabelling has to match against.
   */
  it('refuses a display-contents container that holds prose rather than a tool label', () => {
    const prose = toolBlock('a very long assistant answer').with('.markdown', [new FakeNode({}, 'answer')]);
    const real = toolBlock();
    const assistant = turn('assistant', 'request-3').with(TOOL_SELECTOR, [prose, real]);
    const dom = loadDom([assistant]);

    expect(dom.toolBlocks(dom.turns()[0]!)).toEqual([real]);
  });

  it('does not mistake ChatGPT transport-failure markdown for a completed assistant answer', () => {
    const failure = new FakeNode({}, 'Message delivery timed out. Please try again. Retry');
    const assistant = turn('assistant', 'request-failed')
      .with('[data-message-id]', [])
      .with('.markdown', [failure])
      .with('[data-interrupted="true"]', []);
    const dom = loadDom([assistant]);

    expect(dom.messages()).toEqual([]);
    // An occurrence, not a bare string: the node is what tells one showing of this banner
    // apart from the next, and the turn is what scopes it.
    expect(dom.errors()).toMatchObject([
      { text: 'Message delivery timed out. Please try again. Retry', node: failure, turnId: 'request-failed' }
    ]);
  });

  it('records assistant prose from .markdown when ChatGPT supplies no assistant data-message-id', () => {
    const userMessage = new FakeNode(
      { 'data-message-id': 'user-message-1', 'data-message-author-role': 'user' },
      'do the thing'
    );
    const user = turn('user', 'user-1').with('[data-message-id]', [userMessage]);

    const liveProgress = new FakeNode({}, 'Reading files').under('[data-interrupted]');
    const finalA = new FakeNode({}, 'First paragraph');
    const finalB = new FakeNode({}, 'Second paragraph');
    const assistant = turn('assistant', 'request-2')
      .with('[data-message-id]', [])
      .with('.markdown', [liveProgress, finalA, finalB])
      .with('[data-interrupted="true"]', []);

    const messages = loadDom([user, assistant]).messages();
    // toMatchObject rather than toEqual: each message also carries the section it was read
    // from, which is what lets the content script tell a message left behind by a chat it
    // has navigated away from apart from one belonging to the chat it is on now.
    expect(messages).toMatchObject([
      { id: 'user-message-1', role: 'user', text: 'do the thing', turnId: 'user-1', interrupted: false, node: user },
      {
        id: 'assistant:request-2',
        role: 'assistant',
        text: 'Second paragraph',
        turnId: 'request-2',
        interrupted: false,
        node: assistant
      }
    ]);
    expect(messages).toHaveLength(2);
  });

  it('marks only the observed progress containers so the overlay can make them legible', () => {
    const firstBox = new FakeNode({ 'data-interrupted': 'true' }, 'Thinking');
    const secondBox = new FakeNode({ 'data-interrupted': 'true' }, 'Running tests');
    const a1 = turn('assistant', 'request-progress').with('[data-interrupted]', [firstBox]);
    const a2 = turn('assistant', 'request-progress').with('[data-interrupted]', [secondBox]);
    const dom = loadDom([a1, a2]);
    const logical = dom.turns()[0]!;
    expect(dom.markProgress(logical)).toBe(2);
    expect(firstBox.getAttribute('data-clf-progress')).toBe('1');
    expect(secondBox.getAttribute('data-clf-progress')).toBe('1');
    expect(dom.markProgress(logical)).toBe(0);
  });

  it('never hides a progress container that ChatGPT has put the answer inside', () => {
    // ChatGPT reparents the finished prose into a data-interrupted box on some turns.
    // Hiding by the attribute alone therefore hid the answer as well, which is what left
    // completed turns showing "Worked for 45s" over an empty gap with no way to get the
    // text back. Commentary is replaceable; the answer is not.
    const commentary = new FakeNode({ 'data-interrupted': 'false' }, 'Reading files');
    const answer = new FakeNode({ 'data-interrupted': 'false' }, 'Here is the summary');
    answer.with('.markdown', [new FakeNode({ class: 'markdown' }, 'Here is the summary')]);
    const section = turn('assistant', 'request-answer').with('[data-interrupted], [data-clf-progress]', [commentary, answer]);
    const dom = loadDom([section]);
    const logical = dom.turns()[0]!;

    dom.hideProgress(logical, true);
    expect(commentary.getAttribute('data-clf-native-hidden')).toBe('1');
    expect(answer.getAttribute('data-clf-native-hidden')).toBeNull();

    dom.hideProgress(logical, false);
    expect(commentary.getAttribute('data-clf-native-hidden')).toBeNull();
  });

  it('reads every progress container of the turn, in order, rather than only the last', () => {
    const firstBox = new FakeNode({ 'data-interrupted': 'true' }, 'Thinking\nReading files');
    const secondBox = new FakeNode({ 'data-interrupted': 'true' }, 'Running tool\nRunning tests');
    const a1 = turn('assistant', 'request-3')
      .with('[data-interrupted]', [firstBox])
      .with('[data-interrupted="true"]', [firstBox]);
    const a2 = turn('assistant', 'request-3')
      .with('[data-interrupted]', [secondBox])
      .with('[data-interrupted="true"]', [secondBox]);
    const dom = loadDom([a1, a2]);
    const logical = dom.turns()[0]!;

    // Taking only the newest box made this value shrink whenever ChatGPT grew a new one,
    // and a shrink reads as new text to the delta logic, which printed it all over again.
    expect(dom.progressLine(logical)).toBe('Thinking\nReading files\nRunning tool\nRunning tests');
    expect(dom.interrupted(logical)).toBe(true);
  });
});

// --------------------------------------------------------------- service worker

class FakeStorageArea {
  data: Record<string, unknown>;
  /** Optional quota used to make writes fail the way Chrome does. */
  maxBytes: number | null = null;
  /** Deterministic transient write failure seam for durability/restart regressions. */
  failNextSets = 0;
  /**
   * Optional read latency, in milliseconds.
   *
   * Chrome answers a read from another process, so a read is not instant and two readers
   * do not advance in lockstep. The snapshot is still taken when the read is *issued* —
   * that is the whole point of modelling it: a read issued before someone else's write
   * can be answered after it, and then it carries stale data into live state.
   */
  lagMs = 0;
  /** Per-write completion delay; the snapshot is taken before waiting, like an async IPC write. */
  setDelays: number[] = [];
  private setCount = 0;

  constructor(initial: Record<string, unknown> = {}) {
    this.data = structuredClone(initial);
  }

  async get(keys: string[] | string): Promise<Record<string, unknown>> {
    const wanted = Array.isArray(keys) ? keys : [keys];
    const snapshot = Object.fromEntries(
      wanted.filter((key) => key in this.data).map((key) => [key, structuredClone(this.data[key])])
    );
    if (this.lagMs > 0) await new Promise((resolve) => setTimeout(resolve, this.lagMs));
    return snapshot;
  }

  async set(values: Record<string, unknown>): Promise<void> {
    if (this.failNextSets > 0) {
      this.failNextSets--;
      throw new Error('synthetic storage write failure');
    }
    const next = { ...this.data, ...structuredClone(values) };
    if (this.maxBytes !== null && Buffer.byteLength(JSON.stringify(next), 'utf8') > this.maxBytes) {
      throw new Error('QUOTA_BYTES exceeded');
    }
    const delay = this.setDelays[this.setCount++] ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    this.data = next;
  }

  async remove(keys: string[] | string): Promise<void> {
    const next = { ...this.data };
    for (const key of Array.isArray(keys) ? keys : [keys]) delete next[key];
    this.data = next;
  }
}

interface WorkerHarness {
  sendPopup(message: Record<string, unknown>): Promise<any>;
  /** Fires tabs.onUpdated with the tab Chrome passes alongside. */
  updateTab(tabId: number, changeInfo: { url?: string; status?: string }, tab: Record<string, unknown>): void;
  send(message: Record<string, unknown>, tabId?: number, documentId?: string, senderUrl?: string): Promise<any>;
  /** Fires Chrome's real tab-close lifecycle event. */
  closeTab(tabId: number): Promise<void>;
  /** Fires only Chrome's navigation-start signal, without inventing a replacement document. */
  startTabNavigation(tabId: number, url?: string): Promise<void>;
  /** Completes navigation with no URL, as Chrome does outside granted hosts. */
  completeTabNavigation(tabId: number): Promise<void>;
  /** Fires Chrome's tab URL-change lifecycle event. */
  navigateTab(tabId: number, url: string): Promise<void>;
  /** Fires the extension install/update lifecycle event. */
  installed(reason?: string): Promise<void>;
  startup(): Promise<void>;
  /** Fires the periodic maintenance alarm this worker schedules for itself. */
  fireAlarm(name?: string): Promise<void>;
  /** Registers the browser document that owns subsequent tab-scoped messages. */
  registerTab(tabId: number, documentId?: string, senderUrl?: string): Promise<any>;
  /** Fires Chrome's tab-created lifecycle event, the way opening a link in a new tab does. */
  createTab(tab: { id: number; url?: string; pendingUrl?: string; autoDiscardable?: boolean }): Promise<void>;
  tabsCreate: ReturnType<typeof vi.fn>;
  tabsQuery: ReturnType<typeof vi.fn>;
  tabsUpdate: ReturnType<typeof vi.fn>;
  tabsSendMessage: ReturnType<typeof vi.fn>;
  tabsRemove: ReturnType<typeof vi.fn>;
  tabsReload: ReturnType<typeof vi.fn>;
  windowsUpdate: ReturnType<typeof vi.fn>;
  tabGroupsUpdate: ReturnType<typeof vi.fn>;
  tabsGroup: ReturnType<typeof vi.fn> | undefined;
  scriptingExecuteScript: ReturnType<typeof vi.fn>;
  scriptingInsertCSS: ReturnType<typeof vi.fn>;
  alarmCreate: ReturnType<typeof vi.fn>;
  alarmClear: ReturnType<typeof vi.fn>;
}

function response(status: number, data: unknown) {
  const body =
    data && typeof data === 'object' && (data as Record<string, unknown>).app === 'chat-on-steroids'
      ? { bridge: BRIDGE_PROTOCOL, compatible: true, ...structuredClone(data as Record<string, unknown>) }
      : structuredClone(data);
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return structuredClone(body);
    }
  };
}

function loadWorker(options: {
  local: FakeStorageArea;
  session: FakeStorageArea;
  cookies?: { getAllCookieStores(): Promise<any[]>; getAll(filter: unknown): Promise<any[]> };
  permissions?: { contains(filter: unknown): Promise<boolean> };
  action?: Record<string, (...args: any[]) => Promise<unknown>>;
  fetch?: (input: string, init?: Record<string, unknown>) => Promise<ReturnType<typeof response>>;
  tabsGet?: (tabId: number) => Promise<{ id?: number; url?: string; pendingUrl?: string; status?: string; autoDiscardable?: boolean }>;
  tabsQuery?: () => Promise<
    Array<{ id?: number; windowId?: number; url?: string; pendingUrl?: string; status?: string; autoDiscardable?: boolean; active?: boolean; discarded?: boolean; frozen?: boolean }>
  >;
  tabsSendMessage?: (tabId: number, message: Record<string, unknown>) => Promise<unknown>;
  windowsGet?: (windowId: number) => Promise<{ focused?: boolean }>;
  /** A Chrome debugger API: the worker then keeps background tabs rendering with the real active-tabs.js. */
  debuggerApi?: Record<string, unknown>;
  /** Chrome's tab-group API with these groups; omitted, the browser has none. */
  tabGroups?: Array<{ id: number; windowId: number; title?: string; collapsed?: boolean }>;
  clock?: { Date?: DateConstructor; setTimeout?: typeof setTimeout; clearTimeout?: typeof clearTimeout };
  WebSocket?: unknown;
}): WorkerHarness {
  let listener: ((message: any, sender: any, sendResponse: (value: any) => void) => boolean) | null = null;
  const tabRemovedListeners: Array<(tabId: number) => void> = [];
  const tabCreatedListeners: Array<(tab: { id?: number; url?: string; pendingUrl?: string }) => void> = [];
  const tabUpdatedListeners: Array<(tabId: number, changeInfo: { url?: string; status?: string }, tab?: Record<string, unknown>) => void> = [];
  const installedListeners: Array<(details: { reason: string }) => void> = [];
  const startupListeners: Array<() => void> = [];
  const alarmListeners: Array<(alarm: { name: string }) => void> = [];
  const knownTabs = new Map<
    number,
    { id: number; windowId: number; url?: string; pendingUrl?: string; autoDiscardable?: boolean }
  >();
  const tabsCreate = vi.fn(async ({ url }: { url?: string } = {}) => {
    knownTabs.set(99, { id: 99, windowId: 7, ...(url ? { url } : {}) });
    return { id: 99 };
  });
  const tabsQuery = vi.fn(options.tabsQuery ?? (async () => [...knownTabs.values()]));
  const tabsUpdate = vi.fn(async (id: number, properties: { autoDiscardable?: boolean } = {}) => {
    const tab = knownTabs.get(id);
    if (tab && typeof properties.autoDiscardable === 'boolean') tab.autoDiscardable = properties.autoDiscardable;
    return { id, windowId: 7, ...properties };
  });
  const tabsSendMessage = vi.fn(options.tabsSendMessage ?? (async () => ({ ok: true })));
  const tabsRemove = vi.fn(async () => undefined);
  const tabsReload = vi.fn(async () => undefined);
  const scriptingExecuteScript = vi.fn(async () => []);
  const scriptingInsertCSS = vi.fn(async () => undefined);
  const alarmCreate = vi.fn(() => undefined);
  const alarmClear = vi.fn(async () => true);
  const windowsUpdate = vi.fn(async () => ({ id: 7 }));
  const groups = new Map((options.tabGroups ?? []).map(group => [group.id, { title: '', collapsed: false, ...group }]));
  const tabGroupsUpdate = vi.fn(async (id: number, properties: Record<string, unknown>) => {
    const group = groups.get(id);
    if (!group) throw new Error(`No group with id: ${id}.`);
    Object.assign(group, properties);
    return { ...group };
  });
  const groupApi = options.tabGroups ? {
    tabGroups: {
      get: async (id: number) => { const group = groups.get(id); if (!group) throw new Error(`No group with id: ${id}.`); return { ...group }; },
      update: tabGroupsUpdate,
      query: async () => [...groups.values()].map(group => ({ ...group }))
    },
    group: vi.fn(async (properties: { groupId?: number }) => properties.groupId ?? 999),
    getLastFocused: async () => ({ id: 7, type: 'normal' }),
    getAll: async () => [{ id: 7, type: 'normal' }]
  } : null;
  const documentNumbers = new Map<number, number>();
  const currentDocuments = new Map<number, string>();
  const documentFor = (tabId: number): string => {
    const current = currentDocuments.get(tabId);
    if (current) return current;
    const created = `document-${tabId}-0`;
    currentDocuments.set(tabId, created);
    documentNumbers.set(tabId, 0);
    return created;
  };
  const chrome = {
    cookies: options.cookies,
    permissions: options.permissions,
    action: options.action,
    storage: { local: options.local, session: options.session },
    runtime: {
      id: 'abcdefghijklmnopabcdefghijklmnop',
      getURL: (file: string) => {
        if (file === 'build-stamp.txt') throw new Error('No packaged stamp in this fixture');
        return `chrome-extension://abcdefghijklmnopabcdefghijklmnop/${file}`;
      },
      getManifest: () => ({ version: '1.6.0' }),
      onMessage: {
        addListener(fn: typeof listener) {
          listener = fn;
        }
      },
      onInstalled: {
        addListener(fn: (details: { reason: string }) => void) {
          installedListeners.push(fn);
        }
      },
      onStartup: { addListener(fn: () => void) { startupListeners.push(fn); } }
    },
    windows: { update: windowsUpdate, get: options.windowsGet ?? (async () => ({ focused: true })),
      ...(groupApi ? { getLastFocused: groupApi.getLastFocused, getAll: groupApi.getAll } : {}) },
    ...(groupApi ? { tabGroups: groupApi.tabGroups } : {}),
    scripting: {
      executeScript: scriptingExecuteScript,
      insertCSS: scriptingInsertCSS
    },
    alarms: {
      create: alarmCreate,
      clear: alarmClear,
      onAlarm: {
        addListener(fn: (alarm: { name: string }) => void) {
          alarmListeners.push(fn);
        }
      }
    },
    tabs: {
      create: tabsCreate,
      query: tabsQuery,
      update: tabsUpdate,
      get: options.tabsGet ?? vi.fn(async () => {
        throw new Error('tab state unavailable in this harness');
      }),
      sendMessage: tabsSendMessage,
      ...(groupApi ? { group: groupApi.group } : {}),
      remove: tabsRemove,
      reload: tabsReload,
      onCreated: {
        addListener(fn: (tab: { id?: number; url?: string; pendingUrl?: string }) => void) {
          tabCreatedListeners.push(fn);
        }
      },
      onRemoved: {
        addListener(fn: (tabId: number) => void) {
          tabRemovedListeners.push(fn);
        }
      },
      onUpdated: {
        addListener(fn: (tabId: number, changeInfo: { url?: string; status?: string }, tab?: Record<string, unknown>) => void) {
          tabUpdatedListeners.push(fn);
        }
      }
    }
  };
  const fetch = options.fetch ?? (async () => response(503, {}));
  // This legacy VM harness exercises non-debugger hosts. The real MV3 entry fixture
  // separately loads the unchanged module graph and verifies browser registration.
  if (options.debuggerApi) (chrome as Record<string, unknown>).debugger = options.debuggerApi;
  const activeTabsSource = options.debuggerApi ? readFileSync('extension/active-tabs.js', 'utf8').replace('export function', 'function') : '';
  vm.runInNewContext(activeTabsSource + backgroundSource.replace(/^import .*$/gm, ''), {
    // The browser-control module is imported in the real worker; with a debugger it is asked for one.
    ...(options.debuggerApi ? { createBrowserControl: () => ({ pump: async () => undefined, event: async () => undefined }) } : {}),
    ...(options.WebSocket ? { WebSocket: options.WebSocket } : {}),
    ...(options.clock?.Date ? { Date: options.clock.Date } : {}),
    chrome,
    fetch,
    AbortController,
    setTimeout: options.clock?.setTimeout ?? setTimeout,
    clearTimeout: options.clock?.clearTimeout ?? clearTimeout,
    URL,
    TextEncoder,
    crypto: globalThis.crypto,
    console
  }, { filename: 'background.js' });
  if (!listener) throw new Error('background.js did not register a message listener');

  return {
    updateTab: (tabId, changeInfo, tab) => { for (const fn of tabUpdatedListeners) fn(tabId, changeInfo, tab); },
    sendPopup: message => new Promise(resolve => {
      listener!(message, { id: chrome.runtime.id, url: chrome.runtime.getURL('popup.html') }, resolve);
    }),
    tabsCreate,
    tabsQuery,
    tabsUpdate,
    tabsSendMessage,
    tabsRemove,
    tabsReload,
    windowsUpdate,
    tabGroupsUpdate,
    tabsGroup: groupApi?.group,
    scriptingExecuteScript,
    scriptingInsertCSS,
    alarmCreate,
    alarmClear,
    async fireAlarm(name = 'clf-bridge-drain') {
      for (const fn of alarmListeners) fn({ name });
      for (let turn = 0; turn < 12; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async startup() {
      for (const fn of startupListeners) fn();
      for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async installed(reason = 'update') {
      for (const fn of installedListeners) fn({ reason });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async createTab(tab: { id: number; url?: string; pendingUrl?: string; autoDiscardable?: boolean }) {
      knownTabs.set(tab.id, {
        id: tab.id,
        windowId: 7,
        ...(tab.url ? { url: tab.url } : {}),
        ...(tab.pendingUrl ? { pendingUrl: tab.pendingUrl } : {}),
        autoDiscardable: tab.autoDiscardable ?? true
      });
      for (const fn of tabCreatedListeners) fn(tab);
      for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async closeTab(tabId: number) {
      knownTabs.delete(tabId);
      for (const fn of tabRemovedListeners) fn(tabId);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async startTabNavigation(tabId: number, url?: string) {
      for (const fn of tabUpdatedListeners) fn(tabId, { ...(url ? { url } : {}), status: 'loading' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async completeTabNavigation(tabId: number) {
      for (const fn of tabUpdatedListeners) fn(tabId, { status: 'complete' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    registerTab(tabId, documentId = documentFor(tabId)) {
      return new Promise((resolve, reject) => {
        try {
          const keep = listener!(
            { type: 'register_document' },
            { tab: { id: tabId }, documentId, frameId: 0 },
            resolve
          );
          if (keep !== true) reject(new Error('listener did not keep the response channel open'));
        } catch (err) {
          reject(err);
        }
      });
    },
    async navigateTab(tabId: number, url: string) {
      knownTabs.set(tabId, { id: tabId, windowId: 7, url });
      const chatGpt = /^https:\/\/(?:chatgpt\.com|chat\.openai\.com)(?:\/|$)/i.test(url);
      for (const fn of tabUpdatedListeners) fn(tabId, { url, ...(chatGpt ? { status: 'loading' } : {}) });
      let newDocument: string | null = null;
      if (chatGpt) {
        const next = (documentNumbers.get(tabId) ?? 0) + 1;
        documentNumbers.set(tabId, next);
        newDocument = `document-${tabId}-${next}`;
        currentDocuments.set(tabId, newDocument);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Static content injection registers the new ChatGPT document before its normal page
      // traffic. Model that handshake here rather than letting a later bind implicitly clear
      // a terminal lease.
      if (newDocument) {
        await new Promise((resolve, reject) => {
          try {
            const keep = listener!(
              { type: 'register_document' },
              { tab: { id: tabId }, documentId: newDocument, frameId: 0 },
              resolve
            );
            if (keep !== true) reject(new Error('listener did not keep the response channel open'));
          } catch (err) {
            reject(err);
          }
        });
      }
    },
    send(message, tabId = 1, documentId = documentFor(tabId), senderUrl) {
      if (message.type === 'bind' && typeof message.conversationId === 'string') {
        knownTabs.set(tabId, {
          ...knownTabs.get(tabId),
          id: tabId,
          windowId: 7,
          url: `https://chatgpt.com/c/${message.conversationId}`,
          autoDiscardable: knownTabs.get(tabId)?.autoDiscardable ?? true
        });
      }
      return new Promise((resolve, reject) => {
        try {
          const keep = listener!(message, { tab: { id: tabId }, documentId, frameId: 0, url: senderUrl }, resolve);
          if (keep !== true) reject(new Error('listener did not keep the response channel open'));
        } catch (err) {
          reject(err);
        }
      });
    }
  };
}

describe('popup-only ChatGPT session transfer', () => {
  const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const sessionCookie = { name: '__Secure-next-auth.session-token', value: 'synthetic-test-session',
    domain: '.chatgpt.com', path: '/', secure: true, httpOnly: true, hostOnly: false, sameSite: 'lax', storeId: 'normal' };
  function fixture(permission = true, action?: Record<string, (...args: any[]) => Promise<unknown>>) {
    const requests: any[] = [];
    const cookies = {
      getAllCookieStores: vi.fn(async () => [{ id: 'normal', tabIds: [41] }, { id: 'incognito', tabIds: [42] }]),
      getAll: vi.fn(async () => [sessionCookie, { ...sessionCookie, name: 'unrelated-cookie', value: 'not-for-transfer' }])
    };
    const permissions = { contains: vi.fn(async () => permission) };
    const fetch = vi.fn(async (input: string, init?: Record<string, unknown>) => {
      if (input.endsWith('/hello')) return response(200, { app: 'chat-on-steroids', paired: true });
      if (input.endsWith('/cos-browser/sign-in')) {
        if (init?.method === 'POST') { requests.push(JSON.parse(String(init.body))); return response(200, { ok: true, imported: true }); }
        return response(200, { offer: { id, browser: 'brave' } });
      }
      return response(404, {});
    });
    const tab = { id: 41, url: 'https://chatgpt.com/', active: true };
    const tabsGet = vi.fn(async (_tabId: number): Promise<Record<string, unknown>> => tab);
    const worker = loadWorker({ local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
      session: new FakeStorageArea(), cookies, permissions, fetch, action,
      tabsQuery: async () => [tab], tabsGet });
    return { worker, cookies, permissions, requests, tab, tabsGet };
  }
  it('opens the popup only once ChatGPT confirms the watched login, sending a logout back to the login form once', async () => {
    const action = { openPopup: vi.fn(async () => undefined), setBadgeText: vi.fn(async () => undefined),
      setBadgeBackgroundColor: vi.fn(async () => undefined) };
    const cookies = { getAllCookieStores: vi.fn(async () => []), getAll: vi.fn(async () => []) };
    let offer: unknown = { id, browser: 'edge' };
    const fetch = vi.fn(async (input: string) => input.endsWith('/hello') ? response(200, { app: 'chat-on-steroids', paired: true })
      : input.endsWith('/cos-browser/sign-in') ? response(200, { offer }) : response(404, {}));
    const worker = loadWorker({ local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session: new FakeStorageArea(),
      cookies, action, fetch });
    // ChatGPT's own answer about this tab's session, asked inside the tab.
    let signedIn = false;
    worker.scriptingExecuteScript.mockImplementation(async () => [{ frameId: 0, result: signedIn }]);
    const tab = (url: string) => ({ id: 41, windowId: 7, url });
    const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
    const visit = (url: string) => worker.updateTab(41, { url, status: 'loading' }, tab(url));
    const land = () => worker.updateTab(41, { status: 'complete' }, tab('https://chatgpt.com/'));
    const toLogin = () => worker.tabsUpdate.mock.calls.filter(call => call[0] === 41 && call[1]?.url === 'https://chatgpt.com/auth/login');

    // A plain visit to ChatGPT is not a login.
    land();
    await settle();
    expect(action.openPopup).not.toHaveBeenCalled();
    expect(worker.scriptingExecuteScript).not.toHaveBeenCalled();

    // auth/login -> auth/logout -> ChatGPT signed out: no popup; back to the login form, once.
    visit('https://chatgpt.com/auth/login');
    visit('https://chatgpt.com/auth/logout');
    visit('https://chatgpt.com/');
    land();
    await settle();
    expect(action.openPopup).not.toHaveBeenCalled();
    expect(toLogin()).toHaveLength(1);
    visit('https://chatgpt.com/auth/login');
    land();
    await settle();
    expect(action.openPopup).not.toHaveBeenCalled();
    expect(toLogin()).toHaveLength(1);

    // The person signs in: ChatGPT confirms the session, and only then the popup opens.
    signedIn = true;
    for (const url of ['https://auth.openai.com/log-in', 'https://accounts.google.com/o/oauth2/v2/auth']) visit(url);
    land();
    await settle();
    expect(action.openPopup).toHaveBeenCalledExactlyOnceWith({ windowId: 7 });
    // Opening the popup reads no cookie; only its button transfers.
    expect(cookies.getAll).not.toHaveBeenCalled();

    // Without an offer, a finished login opens nothing and is not checked.
    offer = null;
    worker.scriptingExecuteScript.mockClear();
    visit('https://auth.openai.com/log-in');
    land();
    await settle();
    expect(action.openPopup).toHaveBeenCalledTimes(1);
    expect(worker.scriptingExecuteScript).not.toHaveBeenCalled();
  });

  it('offers the transfer button only while ChatGPT confirms a signed-in account in the active tab', async () => {
    const { worker, tab } = fixture();
    // Unknown (the check could not run): no button.
    expect((await worker.sendPopup({ type: 'status' })).signInOffer).toBeNull();
    worker.scriptingExecuteScript.mockImplementation(async () => [{ frameId: 0, result: false }]);
    expect((await worker.sendPopup({ type: 'status' })).signInOffer).toBeNull();
    // The login form is not a finished login, whatever the session says.
    worker.scriptingExecuteScript.mockImplementation(async () => [{ frameId: 0, result: true }]);
    tab.url = 'https://chatgpt.com/auth/login';
    expect((await worker.sendPopup({ type: 'status' })).signInOffer).toBeNull();
    tab.url = 'https://chatgpt.com/';
    expect((await worker.sendPopup({ type: 'status' })).signInOffer).toEqual({ id, browser: 'brave' });
  });

  it('offers and transfers the watched login even when another window has focus', async () => {
    // The CoS browser opens its login in a window of its own; the last focused window's active
    // tab can be any other page, and the popup must still show and use the finished login.
    const { worker, requests, cookies, tabsGet } = fixture(true, { openPopup: vi.fn(async () => undefined) });
    const login = { id: 41, windowId: 7, url: 'https://chatgpt.com/' };
    const elsewhere = { id: 50, windowId: 3, url: 'https://example.com/', active: true };
    worker.tabsQuery.mockImplementation(async (query: Record<string, unknown>) => query?.active ? [elsewhere] : []);
    tabsGet.mockImplementation(async (tabId: number) => tabId === 41 ? login : elsewhere);
    worker.scriptingExecuteScript.mockImplementation(async () => [{ frameId: 0, result: true }]);
    // Nothing watched yet: the focused page is not ChatGPT, so no button.
    expect((await worker.sendPopup({ type: 'status' })).signInOffer).toBeNull();
    worker.updateTab(41, { url: 'https://auth.openai.com/log-in', status: 'loading' }, { ...login, url: 'https://auth.openai.com/log-in' });
    worker.updateTab(41, { url: 'https://chatgpt.com/', status: 'complete' }, login);
    for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0));
    expect((await worker.sendPopup({ type: 'status' })).signInOffer).toEqual({ id, browser: 'brave' });
    expect(await worker.sendPopup({ type: 'cos_sign_in_transfer', id })).toEqual({ ok: true, imported: true });
    expect(cookies.getAll).toHaveBeenCalledWith({ url: 'https://chatgpt.com/', storeId: 'normal' });
    expect(requests).toHaveLength(1);
  });

  // Without access to chatgpt.com no content script runs: the extension pairs and takes work, but
  // nothing on the page ever answers. Firefox shows this after a revoked permission, Chrome with
  // site access "On click"; measured on the VM 2026-10-14, a new chat then sat unclaimed.
  it.each([[true, true], [false, false], [undefined, undefined]] as const)('reports whether it may access ChatGPT (%s)', async (granted, reported) => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (input: string, init?: Record<string, unknown>) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/status') { if (init?.body) bodies.push(JSON.parse(String(init.body))); return response(200, { ok: true, repairs: [] }); }
      return response(404, {});
    });
    const contains = vi.fn(async (_query: { origins?: string[] }) => granted as boolean);
    const worker = loadWorker({ local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session: new FakeStorageArea(), fetch,
      ...(granted === undefined ? {} : { permissions: { contains } }) });
    await worker.fireAlarm();
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.at(-1)!.chatgptAccess).toBe(reported);
    if (granted !== undefined) expect(contains).toHaveBeenCalledWith({ origins: ['https://chatgpt.com/*'] });
  });

  it('reports the browser presence with ChatGPT’s answer, asking once per page load', async () => {
    const presence: unknown[] = [];
    const fetch = vi.fn(async (input: string, init?: Record<string, unknown>) => {
      if (input.endsWith('/hello')) return response(200, { app: 'chat-on-steroids', paired: true });
      if (input.endsWith('/browser/presence')) { presence.push(JSON.parse(String(init?.body))); return response(200, { ok: true }); }
      if (input.endsWith('/cos-browser/sign-in')) return response(200, { offer: { id, browser: 'chrome' } });
      return response(404, {});
    });
    const page = { id: 41, windowId: 7, url: 'https://chatgpt.com/', status: 'complete' };
    const worker = loadWorker({ local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session: new FakeStorageArea(),
      fetch, action: { openPopup: vi.fn(async () => undefined) }, tabsQuery: async () => [page], tabsGet: async () => page });
    worker.scriptingExecuteScript.mockImplementation(async () => [{ frameId: 0, result: true }]);
    const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
    await settle();
    presence.length = 0;
    worker.scriptingExecuteScript.mockClear();
    // A login lands: the watcher and the presence report both want ChatGPT's answer.
    worker.updateTab(41, { url: 'https://auth.openai.com/log-in', status: 'loading' }, { ...page, url: 'https://auth.openai.com/log-in', status: 'loading' });
    worker.updateTab(41, { url: 'https://chatgpt.com/', status: 'loading' }, { ...page, status: 'loading' });
    worker.updateTab(41, { status: 'complete' }, page);
    await settle();
    expect(presence.at(-1)).toEqual({ chatGptSignedIn: true });
    expect(worker.scriptingExecuteScript).toHaveBeenCalledTimes(1);
    // The popup is a person looking: it asks again.
    expect((await worker.sendPopup({ type: 'status' })).signInOffer).toEqual({ id, browser: 'chrome' });
    expect(worker.scriptingExecuteScript).toHaveBeenCalledTimes(2);
    // A new page is a new answer: a sign-out reaches the report.
    worker.scriptingExecuteScript.mockImplementation(async () => [{ frameId: 0, result: false }]);
    worker.updateTab(41, { url: 'https://chatgpt.com/', status: 'loading' }, { ...page, status: 'loading' });
    worker.updateTab(41, { status: 'complete' }, page);
    await settle();
    expect(presence.at(-1)).toEqual({ chatGptSignedIn: false });
  });

  it('closes only the watched login tab once its session is transferred', async () => {
    const action = { openPopup: vi.fn(async () => undefined) };
    const { worker } = fixture(true, action);
    worker.scriptingExecuteScript.mockImplementation(async () => [{ frameId: 0, result: true }]);
    const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
    // Signed in by hand in a tab the flow never watched: transferring leaves it open.
    expect(await worker.sendPopup({ type: 'cos_sign_in_transfer', id })).toEqual({ ok: true, imported: true });
    await new Promise(resolve => setTimeout(resolve, 1700));
    expect(worker.tabsRemove).not.toHaveBeenCalled();
    // The CoS flow's own login tab: watched through auth, finished on ChatGPT, then transferred.
    worker.updateTab(41, { url: 'https://auth.openai.com/log-in', status: 'loading' }, { id: 41, windowId: 7, url: 'https://auth.openai.com/log-in' });
    worker.updateTab(41, { url: 'https://chatgpt.com/', status: 'complete' }, { id: 41, windowId: 7, url: 'https://chatgpt.com/' });
    await settle();
    expect(action.openPopup).toHaveBeenCalledTimes(1);
    expect(await worker.sendPopup({ type: 'cos_sign_in_transfer', id })).toEqual({ ok: true, imported: true });
    // The popup's receipt shows first.
    expect(worker.tabsRemove).not.toHaveBeenCalled();
    await new Promise(resolve => setTimeout(resolve, 1700));
    expect(worker.tabsRemove).toHaveBeenCalledExactlyOnceWith(41);
  });

  it('reads only the active normal profile and sends only session cookies through authenticated HTTP', async () => {
    const { worker, cookies, requests } = fixture();
    await worker.sendPopup({ type: 'status' });
    expect(cookies.getAll).not.toHaveBeenCalled();
    const reply = await worker.sendPopup({ type: 'cos_sign_in_transfer', id });
    expect(reply).toEqual({ ok: true, imported: true });
    expect(cookies.getAll).toHaveBeenCalledWith({ url: 'https://chatgpt.com/', storeId: 'normal' });
    expect(requests).toHaveLength(1);
    expect(requests[0].cookies).toHaveLength(1);
    expect(requests[0].cookies[0]).not.toHaveProperty('storeId');
    expect(JSON.stringify(reply)).not.toContain(sessionCookie.value);
  });
  it('rejects content-script requests and denied permission before reading cookies', async () => {
    const { worker, cookies } = fixture(false);
    expect(await worker.send({ type: 'cos_sign_in_transfer', id })).toEqual({ ok: false, error: 'forbidden_transfer' });
    expect(await worker.sendPopup({ type: 'cos_sign_in_transfer', id })).toEqual({ ok: false, error: 'permission_denied' });
    expect(cookies.getAllCookieStores).not.toHaveBeenCalled();
    expect(cookies.getAll).not.toHaveBeenCalled();
  });
  it('fails closed for a departed ChatGPT tab without transferring any cookie', async () => {
    const { worker, cookies, requests, tab } = fixture();
    tab.url = 'https://accounts.google.com/';
    expect(await worker.sendPopup({ type: 'cos_sign_in_transfer', id })).toEqual({ ok: false, error: 'chatgpt_tab_required' });
    expect(cookies.getAll).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });
});

function journalOf(session: FakeStorageArea): any[] {
  const value = session.data.journal;
  return Array.isArray(value) ? value : [];
}

it.each(['discarded', 'frozen', 'woke', 'navigated', 'loading', 'closed', 'missing'])(
  'rechecks suspended-tab recovery at the browser action (%s)', async state => {
    const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const tab = { id: 71, url: `https://chatgpt.com/c/${conversationId}`, discarded: state !== 'frozen', frozen: state === 'frozen' };
    const reload = vi.fn();
    const create = vi.fn();
    const call = vi.fn(async () => ({ ok: true }));
    const source = backgroundSource.slice(backgroundSource.indexOf('async function performBrowserRepairs('),
      backgroundSource.indexOf('\nfunction conversationStillOpen('));
    const repair = vm.runInNewContext(`${source}\nperformBrowserRepairs`, {
      tabConversations: { '71': conversationId }, tabDocuments: { '71': 'suspended-document' },
      conversationFromUrl, conversationForTab: (value: { url?: string }) => value.url?.split('/c/')[1] ?? null,
      createChatTab: create, call,
      chrome: { tabs: {
        query: async () => state === 'missing' ? [] : [tab], reload,
        get: async () => {
          if (state === 'closed') throw new Error('Tab closed');
          return { ...tab, discarded: state !== 'woke' && state !== 'frozen',
            ...(state === 'navigated' ? { url: 'https://example.com/' } : {}),
            ...(state === 'loading' ? { pendingUrl: tab.url } : {}) };
        }
      } }, CHATGPT_TAB_URLS: ['https://chatgpt.com/*']
    });
    await repair([{ conversationId, token: 'suspension', suspended: true }], {});
    expect(reload).toHaveBeenCalledTimes(state === 'discarded' || state === 'frozen' ? 1 : 0);
    expect(create).not.toHaveBeenCalled();
  }
);

it.each(['still-frozen', 'woke', 'navigated', 'new-document'] as const)(
  'rechecks suspension after the app grants the reload (%s)', async state => {
    const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const tab = { id: 71, url: `https://chatgpt.com/c/${conversationId}`, frozen: true };
    const documents = { '71': 'suspended-document' };
    let claimed = false;
    const reload = vi.fn();
    const call = vi.fn(async (url: string) => {
      if (url === '/repairs/claim') {
        claimed = true;
        if (state === 'new-document') documents['71'] = 'replacement-document';
      }
      return { ok: true, data: { allowed: true } };
    });
    const source = backgroundSource.slice(backgroundSource.indexOf('async function performBrowserRepairs('),
      backgroundSource.indexOf('\nfunction conversationStillOpen('));
    const repair = vm.runInNewContext(`${source}\nperformBrowserRepairs`, {
      tabConversations: { '71': conversationId }, tabDocuments: documents,
      conversationFromUrl, conversationForTab: (value: { url?: string }) => value.url?.split('/c/')[1] ?? null,
      createChatTab: vi.fn(), call,
      chrome: { tabs: { query: async () => [tab], reload, get: async () => ({ ...tab,
        frozen: !(claimed && state === 'woke'),
        ...(claimed && state === 'navigated' ? { url: 'https://example.com/' } : {})
      }) } }, CHATGPT_TAB_URLS: ['https://chatgpt.com/*']
    });
    await repair([{ conversationId, token: 'suspension-claim', reason: 'stalled', suspended: true, requiresClaim: true }], {});
    expect(claimed).toBe(true);
    expect(reload).toHaveBeenCalledTimes(state === 'still-frozen' ? 1 : 0);
    expect(call.mock.calls.filter(([url]) => url.includes('repairFailed='))).toHaveLength(state === 'still-frozen' ? 0 : 1);
  });

describe('accepted helper tab cleanup', () => {
  // CodeRabbit on #1911: a change while a report is under way gets one more report after it.
  it('sends one more report when something changed while a report was under way', async () => {
    const source = backgroundSource.slice(backgroundSource.indexOf('function publishCompanionDiagnostics('),
      backgroundSource.indexOf('\nchrome.runtime.onMessage.addListener', backgroundSource.indexOf('function publishCompanionDiagnostics(')));
    const releases: Array<() => void> = [];
    const snapshot = vi.fn(() => new Promise(resolve => { releases.push(() => resolve({ capturedAt: releases.length })); }));
    const call = vi.fn(async () => ({ ok: true }));
    const context = vm.createContext({ token: 'fixture-token', disconnected: false, connectionEpoch: 1, port: 8765,
      companionDiagnosticsFlight: null, companionDiagnosticsDirty: false, discover: async () => ({ port: 8765 }), companionDiagnosticSnapshot: snapshot, call });
    const publish = vm.runInContext(`${source}\npublishCompanionDiagnostics`, context);
    const first = publish();
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    publish(true);
    publish(true);
    releases[0]!();
    await first;
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    releases[1]!();
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it('shares pending diagnostic reads and discards a result after disconnect', async () => {
    const source = backgroundSource.slice(backgroundSource.indexOf('function publishCompanionDiagnostics('),
      backgroundSource.indexOf('\nchrome.runtime.onMessage.addListener', backgroundSource.indexOf('function publishCompanionDiagnostics(')));
    let complete!: (value: unknown) => void;
    const snapshot = vi.fn(() => new Promise(resolve => { complete = resolve; }));
    const call = vi.fn(async () => ({ ok: true }));
    const context = vm.createContext({ token: 'fixture-token', disconnected: false, connectionEpoch: 1, port: 8765,
      companionDiagnosticsFlight: null, companionDiagnosticsDirty: false, discover: async () => ({ port: 8765 }), companionDiagnosticSnapshot: snapshot, call });
    const publish = vm.runInContext(`${source}\npublishCompanionDiagnostics`, context);
    const first = publish();
    const second = publish();
    expect(first).toBe(second);
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1));
    context.connectionEpoch++;
    context.disconnected = true;
    complete({ capturedAt: 1 });
    await first;
    expect(call).not.toHaveBeenCalled();
    context.disconnected = false;
    const third = publish();
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(2));
    complete({ capturedAt: 2 });
    await third;
    expect(call).toHaveBeenCalledTimes(1);
  });

  for (const outcome of ['accepted', 'rejected', 'navigated', 'pinned', 'busy', 'draft', 'pinned-during-proof'] as const) {
    it(`closes only the exact accepted helper document (${outcome})`, async () => {
      const helper = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const other = '11111111-2222-4333-8444-555555555555';
      let url = `https://chatgpt.com/c/${helper}`;
      let pinned = outcome === 'pinned';
      const worker = loadWorker({
        local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session: new FakeStorageArea(),
        tabsGet: async () => ({ id: 1, url, pinned }),
        tabsSendMessage: async (_id, message) => {
          if (message.type !== 'clf-tab-close-check') return { ok: true };
          if (outcome === 'pinned-during-proof') pinned = true;
          return { safe: outcome !== 'busy' && outcome !== 'draft', conversationId: helper, navigationEpoch: 0 };
        },
        fetch: async (input) => {
          const route = new URL(input).pathname;
          if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
          if (route === '/input/answer') {
            if (outcome === 'navigated') url = `https://chatgpt.com/c/${other}`;
            return response(200, { ok: outcome !== 'rejected' });
          }
          return response(200, {});
        }
      });
      await worker.registerTab(1);
      const result = await worker.send({ type: 'desktop_input', id: 'ffffffff-1111-4222-8333-444444444444',
        owner: '1:document-1-0:0', response: '{"action":"stop","reply":""}' });
      expect(result.ok).toBe(true);
      if (outcome === 'accepted') expect(worker.tabsRemove).toHaveBeenCalledExactlyOnceWith(1);
      else expect(worker.tabsRemove).not.toHaveBeenCalled();
    });
  }
});

describe('a linked Project ChatGPT no longer has (#1759)', () => {
  const inputId = 'ffffffff-1111-4222-8333-444444444444';
  const project = 'g-p-11111111222233334444555555555555';
  it.each([
    ['the opened tab on that Project', 1, `https://chatgpt.com/g/${project}-work/project?cos-input=${inputId}`, project, true],
    ['another tab', 2, `https://chatgpt.com/g/${project}/project`, project, false],
    ['a tab that moved away', 1, 'https://chatgpt.com/', project, false],
    ['another Project', 1, `https://chatgpt.com/g/${project}/project`, 'g-p-99999999888877776666555555555555', false],
    ['a tab already leaving the Project', 1, `https://chatgpt.com/g/${project}/project`, project, false, 'https://chatgpt.com/']
  ] as const)('is reported only by %s', async (_name, tabId, url, reportedProject, posted, pendingUrl?: string) => {
    const calls: any[] = [];
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token', inputOpenings: { [inputId]: { tab: 1, stage: 'ready', project } } }),
      session: new FakeStorageArea(),
      tabsGet: async () => ({ id: tabId, url, ...(pendingUrl ? { pendingUrl } : {}) }),
      fetch: async (input, init: any = {}) => {
        const route = new URL(input).pathname;
        if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (route === '/project-create') calls.push(JSON.parse(init.body));
        return response(200, { ok: true });
      }
    });
    await worker.registerTab(tabId);
    await worker.send({ type: 'project_unavailable', id: inputId, project: reportedProject }, tabId);
    expect(calls).toEqual(posted ? [{ action: 'gone', inputId, chatgptId: project }] : []);
  });

  it('is not reported by a tab that closed while asking', async () => {
    const calls: any[] = [];
    let closed = false;
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token', inputOpenings: { [inputId]: { tab: 1, stage: 'ready', project } } }),
      session: new FakeStorageArea(),
      tabsGet: async () => { if (closed) throw new Error('No tab with id: 1.'); return { id: 1, url: `https://chatgpt.com/g/${project}/project` }; },
      fetch: async (input, init: any = {}) => {
        const route = new URL(input).pathname;
        if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (route === '/project-create') calls.push(JSON.parse(init.body));
        return response(200, { ok: true });
      }
    });
    await worker.registerTab(1);
    closed = true;
    const reply = await worker.send({ type: 'project_unavailable', id: inputId, project }, 1);
    expect(reply).toEqual({ ok: false });
    expect(calls).toEqual([]);
  });
});

describe('a page\'s release reason', () => {
  it.each(['send-not-ready', 'turn-progressed by app-tool_call', 'turn-progressed by page-text'])('reaches the app whole: %s', async (detail) => {
    const posted: any[] = [];
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session: new FakeStorageArea(),
      tabsGet: async () => ({ id: 1, url: 'https://chatgpt.com/c/6adb3318-5500-83eb-afe8-d70d1bd49d1f' }),
      fetch: async (input, init: any = {}) => {
        const route = new URL(input).pathname;
        if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (route === '/input/fail') posted.push(JSON.parse(init.body));
        return response(200, { ok: true });
      }
    });
    await worker.registerTab(1);
    await worker.send({ type: 'desktop_input', id: 'ffffffff-1111-4222-8333-444444444444', owner: '1:document-1-0:0',
      fail: true, error: 'After-turn pickup was withdrawn before Send.', detail });
    expect(posted.at(-1)?.detail).toBe(detail);
  });

  it('drops a reason that is not one of the page\'s own short codes', async () => {
    const posted: any[] = [];
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session: new FakeStorageArea(),
      tabsGet: async () => ({ id: 1, url: 'https://chatgpt.com/c/6adb3318-5500-83eb-afe8-d70d1bd49d1f' }),
      fetch: async (input, init: any = {}) => {
        const route = new URL(input).pathname;
        if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (route === '/input/fail') posted.push(JSON.parse(init.body));
        return response(200, { ok: true });
      }
    });
    await worker.registerTab(1);
    for (const [index, detail] of ['Some sentence. With dots', 'x'.repeat(81), 'UPPER-case'].entries()) {
      await worker.send({ type: 'desktop_input', id: 'ffffffff-1111-4222-8333-444444444444', owner: '1:document-1-0:0',
        fail: true, error: 'After-turn pickup was withdrawn before Send.', detail });
      // The report itself still travels; only its reason is left out.
      expect(posted).toHaveLength(index + 1);
      expect(posted.at(-1)).toMatchObject({ error: 'After-turn pickup was withdrawn before Send.' });
      expect(posted.at(-1)?.detail).toBeUndefined();
    }
  });
});

describe('browser identity', () => {
  it('sends one stable random browser id with every app request', async () => {
    const seen: string[] = [];
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const worker = loadWorker({
      local, session: new FakeStorageArea(),
      fetch: async (input, init = {}) => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        if (new URL(input).pathname !== '/hello') seen.push(headers['x-extension-browser'] ?? '');
        return new URL(input).pathname === '/hello'
          ? response(200, { app: 'chat-on-steroids', paired: true })
          : response(200, { ok: true });
      }
    });
    await worker.fireAlarm();
    await worker.fireAlarm();
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(seen).size).toBe(1);
    expect((await local.get(['browserId'])).browserId).toBe(seen[0]);
  });
});

describe('ChatGPT\'s plugin list as proof', () => {
  it('passes core_plugin to the app only from the current ChatGPT document of its tab', async () => {
    const posted: unknown[] = [];
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session: new FakeStorageArea(),
      fetch: async (input, init = {}) => {
        const route = new URL(input).pathname;
        if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (route === '/core-plugin') posted.push(JSON.parse(String(init.body)));
        return response(200, { ok: true });
      }
    });
    // A sender without a document identity is refused before anything reaches the app.
    expect((await worker.send({ type: 'core_plugin', appId: 'asdk_app_6aa5b6651c3c81919f03cb5dc38bf019' }, 2, '')).ok).toBe(false);
    expect(posted).toEqual([]);
    await worker.registerTab(1);
    expect((await worker.send({ type: 'core_plugin', appId: 'asdk_app_6aa5b6651c3c81919f03cb5dc38bf019' }, 1)).ok).toBe(true);
    expect((await worker.send({ type: 'core_plugin', missing: true }, 1)).ok).toBe(true);
    expect((await worker.send({ type: 'core_plugin', appId: 'app://not-an-id' }, 1)).ok).toBe(false);
    expect(posted).toEqual([{ appId: 'asdk_app_6aa5b6651c3c81919f03cb5dc38bf019' }, { missing: true }]);
    // The page that navigated away no longer speaks for this tab.
    await worker.navigateTab(1, 'https://chatgpt.com/');
    expect((await worker.send({ type: 'core_plugin', missing: true }, 1, 'document-1-0')).ok).toBe(false);
    expect(posted).toHaveLength(2);
  });
});

describe('a chat deleted in ChatGPT', () => {
  it('passes conversation_deleted to the app only from a current ChatGPT document, with one exact chat id', async () => {
    const posted: unknown[] = [];
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session: new FakeStorageArea(),
      fetch: async (input, init = {}) => {
        const route = new URL(input).pathname;
        if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (route === '/conversation-deleted') posted.push(JSON.parse(String(init.body)));
        return response(200, { ok: true, ended: 0 });
      }
    });
    const chat = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
    expect((await worker.send({ type: 'conversation_deleted', conversationId: chat }, 2, '')).ok).toBe(false);
    await worker.registerTab(1);
    expect((await worker.send({ type: 'conversation_deleted', conversationId: 'not-a-chat' }, 1)).ok).toBe(false);
    expect((await worker.send({ type: 'conversation_deleted', conversationId: chat, extra: 'dropped' }, 1)).ok).toBe(true);
    expect(posted).toEqual([{ conversationId: chat.toLowerCase() }]);
  });
});

describe('this install\'s Core app for fresh tabs (#1086)', () => {
  it('hands a redeeming page this install\'s Core identity with its command', async () => {
    // A tab the app opened runs its command before its first status reply, so the command
    // carries what the page needs to mention this install's own Core rather than another's.
    const names = { core: 'Chat On Steroids Core (Windows)', desktop: 'Chat On Steroids Desktop (Windows)', plugins: 'Chat On Steroids Plugins (Windows)' };
    const ownCoreApp = { appId: 'asdk_app_win2222', name: 'Chat On Steroids Core (Windows)' };
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token', connectorNames: names, ownCoreApp });
    const worker = loadWorker({
      local, session: new FakeStorageArea(),
      fetch: async input => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/commands/redeem') return response(200, { command: { id: 'cmd-1', kind: 'resume', text: 'brief', agent: null } });
        return response(404, {});
      }
    });
    expect(await worker.send({ type: 'redeem', id: 'cmd-1', client: 'page-1' })).toMatchObject({
      ok: true, command: { id: 'cmd-1' }, identity: { connectorNames: names, ownCoreApp } });
  });

  it('remembers the Core app a page lists under this install\'s name, and forgets it when it goes missing', async () => {
    const names = { core: 'Chat On Steroids Core (Windows)', desktop: 'Chat On Steroids Desktop (Windows)', plugins: 'Chat On Steroids Plugins (Windows)' };
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token', connectorNames: names });
    const worker = loadWorker({
      local, session: new FakeStorageArea(),
      fetch: async input => new URL(input).pathname === '/hello'
        ? response(200, { app: 'chat-on-steroids', paired: true }) : response(200, { ok: true })
    });
    await worker.registerTab(1);
    expect((await worker.send({ type: 'status' }, 1)).ownCoreApp).toBeNull();
    expect((await worker.send({ type: 'core_plugin', appId: 'asdk_app_win2222' }, 1)).ok).toBe(true);
    const remembered = { appId: 'asdk_app_win2222', name: 'Chat On Steroids Core (Windows)' };
    expect((await worker.send({ type: 'status' }, 1)).ownCoreApp).toEqual(remembered);
    expect((await local.get(['ownCoreApp'])).ownCoreApp).toEqual(remembered);
    // The page's complete plugin list without this install's Core takes the sighting back.
    expect((await worker.send({ type: 'core_plugin', missing: true }, 1)).ok).toBe(true);
    expect((await worker.send({ type: 'status' }, 1)).ownCoreApp).toBeNull();
  });
});

describe('automatic Continue shares scheduled reload custody', () => {
  it.each(['accepted', 'draft', 'navigated', 'rejected'] as const)('never reloads immediately after Stop (%s)', async outcome => {
    const chat = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    let url = `https://chatgpt.com/c/${chat}`;
    const actions: string[] = [];
    let consumed = false;
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session: new FakeStorageArea(),
      tabsGet: async () => ({ id: 1, url }),
      tabsSendMessage: async (_id, message) => {
        if (message.type === 'clf-recovery-reload-check') return { safe: outcome !== 'draft' };
        return { ok: true };
      },
      fetch: async (address, init) => {
        const route = new URL(address).pathname;
        if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (route === '/input/claim') {
          const body = JSON.parse(String(init?.body)); actions.push(body.recoveryAction);
          if (body.recoveryAction === 'stopped') {
            if (outcome === 'navigated') url = 'https://chatgpt.com/';
            const allowed = !consumed && outcome !== 'rejected'; consumed = true;
            return response(200, { ok: allowed });
          }
          return response(200, { ok: true });
        }
        return response(200, {});
      }
    });
    await worker.registerTab(1);
    const message = { type: 'desktop_input', id: 'ffffffff-1111-4222-8333-444444444444',
      owner: '1:document-1-0:0', conversationId: chat, recoveryAction: 'stopped' };
    await worker.send(message);
    expect(worker.tabsReload).not.toHaveBeenCalled();
    expect(actions.includes('reloaded')).toBe(false);
    if (outcome === 'accepted') {
      await worker.send(message);
      expect(worker.tabsReload).not.toHaveBeenCalled();
    }
  });
});

/**
 * Exact chat recovery, from the browser's side.
 *
 * The app can prove one chat's tool calls stopped being attributable to it, and can name that
 * chat — but it cannot reach it. The page it would instruct is the page that stopped listening,
 * and opening the url would make a second tab of a chat that is still on screen, which is the
 * failure this whole path exists to avoid. The tab registry lives here, so the decision does
 * too: this worker asks on the maintenance alarm it already runs, and reloads the exact tab.
 */
describe('exact chat recovery from a fresh Chrome tab scan', () => {
  const paired = { port: 8765, token: 'paired-token' };
  const CHAT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const OTHER = '11111111-2222-4333-8444-555555555555';

  /**
   * The app, as far as this worker can tell: it keeps handing the same repair out until a pass
   * reports having carried it out. That is the contract these tests are written against - a
   * pass that reports nothing must leave the repair outstanding.
   *
   * Each handout is minted with its own token, and only that token closes it, exactly as the
   * app does it. `asked` records what a receipt actually quoted, so a test can tell the
   * difference between a pass that reported the repair and one that reported something else.
   */
  function appWith(repair: string | null, browserOnly = false) {
    const asked: string[] = [];
    const actions: string[] = [];
    const failedActions: string[] = [];
    let outstanding = repair;
    let token = '';
    let minted = 0;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/closed') return response(200, { ok: true });
      if (url.pathname === '/status') {
        const repaired = url.searchParams.get('repaired');
        const repairFailed = url.searchParams.get('repairFailed');
        if (repairFailed) {
          failedActions.push(url.searchParams.get('repairAction') || '');
          asked.push(repairFailed === token ? `failed:${outstanding}` : `stale-failure:${repairFailed}`);
          return response(200, { ok: true, repairs: [] });
        }
        if (repaired) actions.push(url.searchParams.get('repairAction') || '');
        asked.push(repaired ? (repaired === token ? `repaired:${outstanding}` : `stale:${repaired}`) : 'status');
        if (repaired && repaired === token) outstanding = null;
        if (!outstanding) return response(200, { ok: true, repairs: [] });
        token = `tok-${(minted += 1)}`;
        return response(200, { ok: true, browserOnly, repairs: [{ conversationId: outstanding, token }] });
      }
      return response(404, {});
    });
    return { fetch, asked, actions, failedActions, arm: (id: string) => { outstanding = id; } };
  }

  it('browser-only recovery waits for the missing chat and then reloads its exact existing tab', async () => {
    const { fetch, asked } = appWith(OTHER, true);
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.registerTab(41);
    await worker.send({ type: 'bind', conversationId: CHAT }, 41);
    await worker.fireAlarm(); await worker.fireAlarm();
    expect(worker.tabsCreate).not.toHaveBeenCalled();
    expect(worker.tabsReload).not.toHaveBeenCalled();
    expect(asked.every(item => item === 'status')).toBe(true);
    await worker.registerTab(42);
    await worker.send({ type: 'bind', conversationId: OTHER }, 42);
    await worker.fireAlarm();
    expect(worker.tabsReload).toHaveBeenCalledWith(42);
    expect(worker.tabsCreate).not.toHaveBeenCalled();
    expect(asked).toContain(`repaired:${OTHER}`);
  });
  it('reloads the exact tab holding the chat the app named, and reports it once', async () => {
    const { fetch, asked, actions } = appWith(CHAT);
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.registerTab(21);
    await worker.send({ type: 'bind', conversationId: CHAT }, 21);
    await worker.registerTab(22);
    await worker.send({ type: 'bind', conversationId: OTHER }, 22);

    await worker.fireAlarm();
    expect(worker.tabsReload).toHaveBeenCalledTimes(1);
    expect(worker.tabsReload).toHaveBeenCalledWith(21);
    // Document registration also wakes maintenance immediately; the repair itself is once.
    expect(asked.filter((item) => item !== 'status')).toEqual([`repaired:${CHAT}`]);
    expect(asked[0]).toBe('status');
    expect(actions).toEqual(['reloaded']);

    // Reported, so the app has nothing outstanding and nothing here repeats it.
    await worker.fireAlarm();
    expect(worker.tabsReload).toHaveBeenCalledTimes(1);
  });

  it.each(['unattributed', 'assistant-error', 'silence', 'no-tab', 'goal', 'compaction'].flatMap(reason =>
    ['unresolved', 'resolved-during-scan', 'claim-unavailable', 'navigated-during-claim'].map(mode => ({ reason, mode }))))(
    'claims $reason recovery after the tab scan: $mode', async ({ reason, mode }) => {
      let armed = false;
      let handed = false;
      let resolved = false;
      let navigated = false;
      const trace: string[] = [];
      const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/repairs/claim') {
          trace.push('claim');
          if (mode === 'navigated-during-claim') navigated = true;
          expect(init.method).toBe('POST');
          expect(JSON.parse(String(init.body))).toEqual({ token: 'attribution-attempt' });
          return mode === 'claim-unavailable' ? response(503, {}) : response(200, { allowed: !resolved });
        }
        if (url.pathname === '/status') {
          if (url.searchParams.has('repaired')) trace.push('repaired');
          if (armed && !handed) {
            handed = true;
            trace.push('handout');
            return response(200, { repairs: [{ conversationId: CHAT, token: 'attribution-attempt', reason, requiresClaim: true }] });
          }
          return response(200, { repairs: [] });
        }
        return response(200, {});
      });
      const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
        tabsGet: async () => ({ id: 21, url: `https://chatgpt.com/c/${navigated ? OTHER : CHAT}` }),
        tabsSendMessage: async (_id, message) => message.type === 'clf-repair-check'
          ? { safe: true, revision: 1, turnId: 'source', questionId: 'question' }
          : message.type === 'clf-resume-compaction' ? { accepted: true }
          : message.type === 'clf-page-status' ? { ok: true, conversationId: CHAT } : { ok: true },
        tabsQuery: async () => {
          if (handed) {
            trace.push('scan');
            if (mode === 'resolved-during-scan') resolved = true;
          }
          return [{ id: 21, url: `https://chatgpt.com/c/${CHAT}` }];
        } });
      await worker.registerTab(21);
      await worker.send({ type: 'bind', conversationId: CHAT }, 21);
      await worker.fireAlarm();
      armed = true;
      await worker.fireAlarm();
      expect(trace.indexOf('scan')).toBeGreaterThan(trace.indexOf('handout'));
      expect(trace.indexOf('claim')).toBeGreaterThan(trace.indexOf('scan'));
      if (mode === 'unresolved') {
        // A no-tab repair whose chat has a live tab again keeps that tab (#864).
        if (reason === 'compaction' || reason === 'no-tab') expect(worker.tabsReload).not.toHaveBeenCalled();
        else expect(worker.tabsReload).toHaveBeenCalledExactlyOnceWith(21);
        expect(trace).toContain('repaired');
      } else {
        expect(worker.tabsReload).not.toHaveBeenCalled();
        expect(trace).not.toContain('repaired');
      }
      expect(worker.tabsCreate).not.toHaveBeenCalled();
    }
  );

  // 2026-11-01, the maintainer's Mac: a Loop chat's repairs were handed out ten times and never claimed, twice,
  // and the app stopped recovering it. Each status pass waited for the rendering leases (a debugger command to
  // every background chat tab, without a time limit) before it looked at its repairs. A lease that never answers
  // or fails to release must not keep recovery waiting.
  it.each(['hangs', 'cannot release'] as const)('performs a handed repair when keeping tabs rendering %s', async mode => {
    let armed = false;
    let handed = false;
    const trace: string[] = [];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/repairs/claim') { trace.push('claim'); return response(200, { allowed: true }); }
      if (url.pathname === '/status') {
        if (url.searchParams.has('repaired')) trace.push('repaired');
        // Released once the repair is due: a lease whose release keeps failing rejected every later pass.
        const leased = mode === 'hangs' || !armed ? [CHAT] : [];
        if (!armed || handed) return response(200, { nonDiscardableConversations: leased, repairs: [] });
        handed = true;
        return response(200, { nonDiscardableConversations: leased,
          repairs: [{ conversationId: CHAT, token: 'stuck-lease', reason: 'assistant-error', requiresClaim: true }] });
      }
      return response(200, {});
    });
    const debuggerApi = {
      attach: vi.fn(async () => undefined),
      detach: vi.fn(async () => { throw new Error('detach failed'); }),
      getTargets: vi.fn(async () => [{ tabId: 21, attached: true }]),
      sendCommand: vi.fn(() => mode === 'hangs' ? new Promise(() => undefined) : Promise.resolve({})),
      onDetach: { addListener: () => undefined },
      onEvent: { addListener: () => undefined }
    };
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch, debuggerApi,
      tabsGet: async () => ({ id: 21, url: `https://chatgpt.com/c/${CHAT}` }),
      tabsSendMessage: async (_id, message) => message.type === 'clf-repair-check'
        ? { safe: true, revision: 1, turnId: 'source', questionId: 'question' }
        : message.type === 'clf-page-status' ? { ok: true, conversationId: CHAT } : { ok: true },
      tabsQuery: async () => [{ id: 21, url: `https://chatgpt.com/c/${CHAT}` }] });
    await worker.registerTab(21);
    await worker.send({ type: 'bind', conversationId: CHAT }, 21);
    await worker.fireAlarm();
    armed = true;
    // Alarms keep coming, as Chrome's do; a pass still running takes none. Each lease change waits at most
    // three seconds, so the repair follows instead of never.
    const alarms = setInterval(() => void worker.fireAlarm(), 1000);
    try { await vi.waitFor(() => expect(trace).toContain('repaired'), { timeout: 25_000 }); } finally { clearInterval(alarms); }
    expect(trace).toContain('claim');
    expect(worker.tabsReload).toHaveBeenCalledExactlyOnceWith(21);
  }, 40_000);

  it.each([
    { page: 'still loading', status: 'loading', answers: false, reload: false },
    { page: 'answering', status: 'complete', answers: true, reload: false },
    { page: 'silent', status: 'complete', answers: false, reload: true }
  ])('keeps a chat tab that is $page when a no-tab repair finds it (#864)', async ({ status, answers, reload }) => {
    // The wake that queued this repair has usually opened the tab itself by now; a reload would
    // cut that page off in the middle of the worker's send.
    let handed = false;
    const actions: string[] = [];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/status') {
        if (url.searchParams.has('repaired')) actions.push(url.searchParams.get('repairAction')!);
        if (handed) return response(200, { repairs: [] });
        handed = true;
        return response(200, { repairs: [{ conversationId: CHAT, token: 'wake-tab', reason: 'no-tab' }] });
      }
      return response(200, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
      tabsGet: async () => ({ id: 21, url: `https://chatgpt.com/c/${CHAT}`, status }),
      tabsSendMessage: async (_id, message) => message.type === 'clf-page-status' && answers ? { ok: true, streaming: false } : undefined,
      tabsQuery: async () => [{ id: 21, url: `https://chatgpt.com/c/${CHAT}` }] });
    await worker.registerTab(21);
    await worker.send({ type: 'bind', conversationId: CHAT }, 21);
    await worker.fireAlarm();
    if (reload) expect(worker.tabsReload).toHaveBeenCalledExactlyOnceWith(21);
    else expect(worker.tabsReload).not.toHaveBeenCalled();
    expect(worker.tabsCreate).not.toHaveBeenCalled();
    expect(actions).toEqual([reload ? 'reloaded' : 'present']);
  });

  it('tells the app why the page held a repair, and neither claims nor reloads it', async () => {
    let handed = false;
    const reports: string[] = [];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/repairs/claim') throw new Error('a held repair must not be claimed');
      if (url.pathname === '/status') {
        if (url.searchParams.has('repairHeld')) reports.push(`${url.searchParams.get('repairHeld')}:${url.searchParams.get('why')}`);
        if (handed) return response(200, { repairs: [] });
        handed = true;
        return response(200, { repairs: [{ conversationId: CHAT, token: 'held-attempt', reason: 'silence', requiresClaim: true }] });
      }
      return response(200, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
      tabsGet: async () => ({ id: 21, url: `https://chatgpt.com/c/${CHAT}` }),
      tabsSendMessage: async (_id, message) => message.type === 'clf-repair-check' ? { safe: false, why: 'sending' } : { ok: true },
      tabsQuery: async () => [{ id: 21, url: `https://chatgpt.com/c/${CHAT}` }] });
    await worker.registerTab(21);
    await worker.send({ type: 'bind', conversationId: CHAT }, 21);
    await worker.fireAlarm();
    expect(reports).toEqual(['held-attempt:sending']);
    expect(worker.tabsReload).not.toHaveBeenCalled();
  });

  // #2074: the page is told which texts the app sent by itself, and a cleared leftover is reported.
  it("hands the page the app's own sent texts for its check, and tells the app it cleared one", async () => {
    let handed = false;
    const cleared: string[] = [];
    const checks: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/repairs/claim') return response(200, { allowed: false });
      if (url.pathname === '/status') {
        if (url.searchParams.has('repairCleared')) cleared.push(url.searchParams.get('repairCleared')!);
        if (handed) return response(200, { repairs: [] });
        handed = true;
        return response(200, { repairs: [{ conversationId: CHAT, token: 'own-leftover', reason: 'silence', requiresClaim: true,
          ownSent: [{ text: 'Continue with the task', messageId: 'm-continue' }, { text: 'no id' }] }] });
      }
      return response(200, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
      tabsGet: async () => ({ id: 21, url: `https://chatgpt.com/c/${CHAT}` }),
      tabsSendMessage: async (_id, message) => {
        if (message.type !== 'clf-repair-check') return { ok: true };
        checks.push(message);
        return { safe: true, cleared: 'own-sent' };
      },
      tabsQuery: async () => [{ id: 21, url: `https://chatgpt.com/c/${CHAT}` }] });
    await worker.registerTab(21);
    await worker.send({ type: 'bind', conversationId: CHAT }, 21);
    await worker.fireAlarm();
    expect(checks[0]).toMatchObject({ conversationId: CHAT, ownSent: [{ text: 'Continue with the task', messageId: 'm-continue' }] });
    expect((checks[0]!.ownSent as unknown[]).length).toBe(1);
    expect(cleared).toEqual(['own-leftover']);
  });

  /**
   * Two tabs of one chat used to end the repair: neither was reloaded and the duplicate stayed
   * open, so the chat was left broken *and* the tab spam was left standing. One chat is one tab,
   * so the ambiguity is resolved rather than deferred - the registry-bound copy is the one
   * reloaded, deterministically, and no third tab is ever created to settle it.
   */
  it.each(['stop-before-claim', 'work-after-claim', 'stop-after-claim', 'navigation-after-claim'] as const)(
    'vetoes the exact browser repair at its last page check: %s', async scenario => {
      let armed = false, handed = false, claimed = false, receipts = 0;
      const fetch = vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/repairs/claim') { claimed = true; return response(200, { allowed: true }); }
        if (url.pathname === '/status') {
          if (url.searchParams.has('repaired')) receipts++;
          if (armed && !handed) { handed = true; return response(200, { repairs: [{ conversationId: CHAT,
            token: 'quiet-repair', reason: 'silence', requiresClaim: true }] }); }
          return response(200, { repairs: [] });
        }
        return response(200, {});
      });
      const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
        tabsQuery: async () => [{ id: 21, url: `https://chatgpt.com/c/${CHAT}` }],
        tabsGet: async () => ({ id: 21, url: `https://chatgpt.com/c/${claimed && scenario === 'navigation-after-claim' ? OTHER : CHAT}` }),
        tabsSendMessage: async (_id, message) => {
          if (message.type !== 'clf-repair-check') return { ok: true };
          if (scenario === 'stop-before-claim') return { safe: false };
          if (message.expected) {
            expect(message.expected).toEqual({ revision: 1, turnId: 'source', questionId: 'question' });
            return { safe: scenario === 'navigation-after-claim', revision: 2, turnId: 'source', questionId: 'question' };
          }
          return { safe: true, revision: 1, turnId: 'source', questionId: 'question' };
        } });
      await worker.registerTab(21);
      await worker.send({ type: 'bind', conversationId: CHAT }, 21);
      await worker.fireAlarm(); armed = true; await worker.fireAlarm();
      expect(claimed).toBe(scenario !== 'stop-before-claim');
      expect(worker.tabsReload).not.toHaveBeenCalled();
      expect(worker.tabsCreate).not.toHaveBeenCalled();
      expect(receipts).toBe(0);
    });

  it.each([
    ['progress', 'changed-progress:app-progress'],
    ['first-unanswered', 'first-unanswered'],
    ['navigating', 'navigating']
  ] as const)('names exactly why a claimed repair took no action: %s (#1086)', async (scenario, detail) => {
    // A long run logged "the page changed before the action" ten times in a row with nothing
    // else happening, and nothing said which check moved.
    let armed = false, handed = false, claimed = false;
    const failures: (string | null)[] = [];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/repairs/claim') { claimed = true; return response(200, { allowed: true }); }
      if (url.pathname === '/status') {
        if (url.searchParams.has('repairFailed')) failures.push(url.searchParams.get('detail'));
        if (armed && !handed) { handed = true; return response(200, { repairs: [{ conversationId: CHAT,
          token: 'exact-repair', reason: 'silence', requiresClaim: true }] }); }
        return response(200, { repairs: [] });
      }
      return response(200, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
      tabsQuery: async () => [{ id: 21, url: `https://chatgpt.com/c/${CHAT}` }],
      tabsGet: async () => ({ id: 21, url: `https://chatgpt.com/c/${CHAT}`,
        ...(claimed && scenario === 'navigating' ? { pendingUrl: 'https://chatgpt.com/' } : {}) }),
      tabsSendMessage: async (_id, message) => {
        if (message.type !== 'clf-repair-check') return { ok: true };
        const state = { revision: 1, turnId: 'source', questionId: 'question' };
        if (!message.expected) return scenario === 'first-unanswered' && !claimed ? null : { safe: true, ...state };
        return scenario === 'progress'
          ? { safe: false, why: 'changed', changed: 'progress', progressBy: 'app-progress', ...state, revision: 2 }
          : { safe: true, ...state };
      } });
    await worker.registerTab(21);
    await worker.send({ type: 'bind', conversationId: CHAT }, 21);
    await worker.fireAlarm(); armed = true; await worker.fireAlarm();
    expect(claimed).toBe(true);
    expect(worker.tabsReload).not.toHaveBeenCalled();
    expect(failures).toEqual([detail]);
  });

  it.each(['empty', 'draft-before-claim', 'draft-after-claim', 'question-after-claim', 'unresponsive'] as const)(
    'preserves the compaction draft at the browser claim boundary: %s', async scenario => {
      let armed = false, handed = false, claimed = false, repaired = 0, failed = 0;
      const fetch = vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/repairs/claim') { claimed = true; return response(200, { allowed: true }); }
        if (url.pathname === '/status') {
          if (url.searchParams.has('repaired')) repaired++;
          if (url.searchParams.has('repairFailed')) failed++;
          if (armed && !handed) {
            handed = true;
            return response(200, { repairs: [{ conversationId: CHAT, token: 'compaction-draft',
              reason: 'compaction', requiresClaim: true }] });
          }
          return response(200, { repairs: [] });
        }
        return response(200, {});
      });
      const checks: Record<string, unknown>[] = [];
      const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
        tabsQuery: async () => [{ id: 21, url: `https://chatgpt.com/c/${CHAT}` }],
        tabsGet: async () => ({ id: 21, url: `https://chatgpt.com/c/${CHAT}` }),
        tabsSendMessage: async (_id, message) => {
          if (message.type !== 'clf-repair-check') return { ok: true };
          checks.push(message);
          if (scenario === 'unresponsive') return null;
          return { safe: scenario !== 'draft-before-claim' &&
            !(claimed && (scenario === 'draft-after-claim' || scenario === 'question-after-claim')),
            revision: 1, turnId: 'source', questionId: claimed && scenario === 'question-after-claim' ? 'next' : 'question' };
        } });
      await worker.registerTab(21);
      await worker.send({ type: 'bind', conversationId: CHAT }, 21);
      await worker.fireAlarm(); armed = true; await worker.fireAlarm();
      const reloads = scenario === 'empty' || scenario === 'unresponsive' ? 1 : 0;
      expect(worker.tabsReload).toHaveBeenCalledTimes(reloads);
      expect(worker.tabsCreate).not.toHaveBeenCalled();
      expect(repaired).toBe(reloads);
      expect(claimed).toBe(scenario !== 'draft-before-claim');
      expect(failed).toBe(scenario === 'draft-after-claim' || scenario === 'question-after-claim' ? 1 : 0);
      expect(checks).toHaveLength(claimed ? 2 : 1);
      expect(checks.every(message => message.draftOnly === true)).toBe(true);
      if (claimed && scenario !== 'unresponsive') expect(checks[1]!.expected)
        .toEqual({ revision: 1, turnId: 'source', questionId: 'question' });
    });

  it('does not reload a tab that moved to another chat while the page was asked to resume (#2245)', async () => {
    // The page may take seconds to answer the resume ask. The earlier check of the tab is older than
    // that, so the reload that follows a declined ask looks at the tab again.
    let armed = false, handed = false, moved = false, failed: string[] = [];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/repairs/claim') return response(200, { allowed: true });
      if (url.pathname === '/status') {
        if (url.searchParams.has('repairFailed')) failed.push(`${url.searchParams.get('why')}:${url.searchParams.get('detail')}`);
        if (armed && !handed) {
          handed = true;
          return response(200, { repairs: [{ conversationId: CHAT, token: 'compaction-moved', reason: 'compaction', requiresClaim: true }] });
        }
        return response(200, { repairs: [] });
      }
      return response(200, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
      tabsQuery: async () => [{ id: 21, url: `https://chatgpt.com/c/${moved ? OTHER : CHAT}` }],
      tabsGet: async () => ({ id: 21, url: `https://chatgpt.com/c/${moved ? OTHER : CHAT}` }),
      tabsSendMessage: async (_id, message) => {
        if (message.type === 'clf-resume-compaction') { moved = true; return { accepted: false }; }
        return message.type === 'clf-repair-check' ? { safe: true, revision: 1, turnId: 'source', questionId: 'question' } : { ok: true };
      } });
    await worker.registerTab(21);
    await worker.send({ type: 'bind', conversationId: CHAT }, 21);
    await worker.fireAlarm(); armed = true; await worker.fireAlarm();
    expect(worker.tabsReload).not.toHaveBeenCalled();
    expect(failed).toEqual(['changed:other-chat']);
  });
  it('reloads the registry-bound copy when one chat has two tabs', async () => {
    const { fetch, asked } = appWith(CHAT);
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.registerTab(31);
    await worker.send({ type: 'bind', conversationId: CHAT }, 31);
    await worker.registerTab(32);
    await worker.send({ type: 'bind', conversationId: CHAT }, 32);

    await worker.fireAlarm();
    expect(worker.tabsReload).toHaveBeenCalledTimes(1);
    expect(worker.tabsReload).toHaveBeenCalledWith(31);
    expect(worker.tabsCreate).not.toHaveBeenCalled();
    expect(asked).toContain(`repaired:${CHAT}`);

    // Reported, so nothing outstanding remains and the duplicate is never reloaded after it.
    await worker.fireAlarm();
    expect(worker.tabsReload).toHaveBeenCalledTimes(1);
  });

  it.each([['another chat', 'other-chat'], ['the new-chat page', 'new-chat'], ['a temporary chat', 'temporary-chat'], ['a public snapshot of the same chat', 'snapshot']] as const)(
    'does not reload a tab that moved to %s while its page was being asked about its state', async (_name, kind) => {
      // The reload follows the page's reply, which can take seconds. The scan it started from is
      // older than that, so the tab is read again right before the reload.
      let armed = false, handed = false, moved = false;
      const failed: string[] = [], kept: string[] = [];
      const here = () => !moved ? `https://chatgpt.com/c/${CHAT}` : kind === 'other-chat' ? `https://chatgpt.com/c/${OTHER}`
        : kind === 'new-chat' ? 'https://chatgpt.com/' : kind === 'snapshot' ? `https://chatgpt.com/share/c/${CHAT}`
        : `https://chatgpt.com/c/${CHAT}?temporary-chat=true`;
      const fetch = vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/repairs/claim') return response(200, { allowed: true });
        if (url.pathname === '/status') {
          if (url.searchParams.has('repairFailed')) failed.push(`${url.searchParams.get('why')}:${url.searchParams.get('detail')}`);
          if (url.searchParams.has('repaired')) kept.push(`${url.searchParams.get('repairAction')}:${url.searchParams.get('preservedFor') ?? ''}`);
          if (armed && !handed) {
            handed = true;
            return response(200, { repairs: [{ conversationId: CHAT, token: 'moved-after-status', reason: 'unattributed', requiresClaim: false }] });
          }
          return response(200, { repairs: [] });
        }
        return response(200, {});
      });
      const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
        tabsQuery: async () => [{ id: 21, url: `https://chatgpt.com/c/${CHAT}` }],
        tabsGet: async () => ({ id: 21, url: here() }),
        tabsSendMessage: async (_id, message) => {
          // The page answers from the document it was: still the old chat, not streaming.
          if (message.type === 'clf-page-status') { moved = true; return { ok: true, conversationId: CHAT, streaming: false, assistantError: true }; }
          return { ok: true };
        } });
      await worker.registerTab(21);
      await worker.send({ type: 'bind', conversationId: CHAT }, 21);
      await worker.fireAlarm(); armed = true; await worker.fireAlarm();
      expect(worker.tabsReload).not.toHaveBeenCalled();
      expect([...failed, ...kept]).toEqual(kind === 'temporary-chat' ? ['preserved:temporary-chat'] : ['changed:other-chat']);
    });
  /** A reload that throws reports that attempt as failed, then the next pass retries it. */
  it('retries a repair whose reload failed', async () => {
    const { fetch, asked, failedActions, arm } = appWith(null);
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.registerTab(51);
    await worker.send({ type: 'bind', conversationId: CHAT }, 51);
    await worker.fireAlarm();
    asked.length = 0;
    worker.tabsReload.mockRejectedValueOnce(new Error('tab is gone'));
    arm(CHAT);

    await worker.fireAlarm();
    expect(worker.tabsReload).toHaveBeenCalledTimes(1);
    expect(asked).toEqual(['status', `failed:${CHAT}`]);
    expect(failedActions).toEqual(['reloaded']);

    await worker.fireAlarm();
    expect(worker.tabsReload).toHaveBeenCalledTimes(2);
    expect(asked).toEqual(['status', `failed:${CHAT}`, 'status', `repaired:${CHAT}`]);
  });

  /** A missing exact chat is opened once after the same fresh scan that prevents duplicates. */
  it('opens the exact chat when the scan proves this browser is not holding it', async () => {
    const { fetch, asked, actions } = appWith(OTHER);
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.registerTab(41);
    await worker.send({ type: 'bind', conversationId: CHAT }, 41);

    await worker.fireAlarm();
    expect(worker.tabsReload).not.toHaveBeenCalled();
    expect(worker.tabsCreate).toHaveBeenCalledWith({ url: `https://chatgpt.com/c/${OTHER}`, active: false });
    expect(worker.windowsUpdate).not.toHaveBeenCalled();
    expect(asked).toEqual(['status', `repaired:${OTHER}`]);
    expect(actions).toEqual(['reopened']);
  });

  /**
   * Automatic compaction selects its exact tab before reload while preserving
   * OS focus on the user's current app, even when Chrome is minimized.
   */
  it('selects the repair tab before reload without activating the Chrome window', async () => {
    let outstanding: string | null = CHAT;
    let token = '';
    let minted = 0;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/closed') return response(200, { ok: true });
      if (url.pathname === '/status') {
        const repaired = url.searchParams.get('repaired');
        if (repaired && repaired === token) outstanding = outstanding === CHAT ? OTHER : null;
        if (!outstanding) return response(200, { ok: true, repairs: [] });
        token = `tok-${(minted += 1)}`;
        return response(200, { ok: true, repairs: [{ conversationId: outstanding, token, focus: true }] });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.registerTab(51);
    await worker.send({ type: 'bind', conversationId: CHAT }, 51);

    await worker.fireAlarm();
    expect(worker.tabsUpdate).toHaveBeenCalledWith(51, { active: true });
    expect(worker.windowsUpdate).not.toHaveBeenCalled();
    expect(worker.tabsReload).toHaveBeenCalledWith(51);
    const raised = worker.tabsUpdate.mock.invocationCallOrder.find(
      (_order, index) => worker.tabsUpdate.mock.calls[index]?.[1]?.active === true
    );
    expect(raised).toBeLessThan(worker.tabsReload.mock.invocationCallOrder[0]!);

    await worker.fireAlarm();
    expect(worker.tabsCreate).toHaveBeenCalledWith({ url: `https://chatgpt.com/c/${OTHER}`, active: true });
  });

  it.each([
    ['window placement selects the tab, as before', 'window', 9, true],
    ['group placement leaves a tab in the user\'s window unselected', 'group', 9, false],
    ['group placement still selects a tab inside the background window', 'group', 7, true]
  ])('compaction repair focus: %s (#128)', async (_name, placement, backgroundWindow, selected) => {
    let token = '';
    let done = false;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/closed') return response(200, { ok: true });
      if (url.pathname === '/status') {
        if (token && url.searchParams.get('repaired') === token) done = true;
        if (done) return response(200, { ok: true, repairs: [], backgroundPlacement: placement });
        token = 'tok-1';
        return response(200, { ok: true, repairs: [{ conversationId: CHAT, token, focus: true }], backgroundPlacement: placement });
      }
      return response(404, {});
    });
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea({ chatBackgroundWindow: backgroundWindow }),
      fetch,
      windowsGet: async (windowId: number) => ({ id: windowId, type: 'normal', focused: false } as { focused?: boolean })
    });
    await worker.registerTab(51);
    await worker.send({ type: 'bind', conversationId: CHAT }, 51);
    await worker.fireAlarm();
    expect(worker.tabsReload).toHaveBeenCalledWith(51);
    expect(worker.tabsUpdate.mock.calls.some(([id, change]) => id === 51 && (change as { active?: boolean }).active === true)).toBe(selected);
    expect(worker.windowsUpdate).not.toHaveBeenCalled();
  });

  it('opens an active agent chat in the same close transaction instead of losing its retry alarm', async () => {
    const asked: string[] = [];
    let repaired = false;
    let closed = false;
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/closed' && init.method === 'POST') {
        closed = true;
        return response(200, { ok: true });
      }
      if (url.pathname === '/status') {
        const receipt = url.searchParams.get('repaired');
        asked.push(receipt ? `repaired:${receipt}` : 'status');
        if (receipt === 'close-repair') repaired = true;
        return response(200, {
          ok: true,
          recoveryMonitoring: closed && !repaired,
          repairs: !closed || repaired ? [] : [{ conversationId: CHAT, token: 'close-repair' }]
        });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.registerTab(71);
    await worker.send({ type: 'bind', conversationId: CHAT }, 71);

    await worker.closeTab(71);
    for (let turn = 0; turn < 8; turn++) await new Promise((resolve) => setTimeout(resolve, 0));

    expect(worker.tabsCreate).toHaveBeenCalledTimes(1);
    expect(worker.tabsCreate).toHaveBeenCalledWith({ url: `https://chatgpt.com/c/${CHAT}`, active: false });
    expect(asked.filter((item) => item !== 'status')).toEqual(['repaired:close-repair']);
    expect(asked[0]).toBe('status');
    expect(worker.alarmClear).not.toHaveBeenCalled();
  });

  /**
   * The alarm is the only thing that wakes a stopped service worker, and a dead reporter is
   * precisely the case where no page will wake it. So holding a chat is itself a reason to
   * keep the alarm running - without that, the repair waits for traffic that never comes.
   */
  /**
   * Paired is reason enough to ask. The app hands out reopen work only when this worker asks,
   * and after a browser restart the worker holds no tabs — which is exactly when a Loop chat
   * the user closed is waiting to be opened again (2026-09-02: a Loop prime never came back
   * because the worker, holding nothing, never asked).
   */
  it('keeps its maintenance alarm running and asks the app on every pass while it is paired, tabs or none', async () => {
    const { fetch, asked } = appWith(null);
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.fireAlarm();
    expect(asked).toEqual(['status']);
    expect(worker.alarmCreate).toHaveBeenCalledWith('clf-bridge-drain', { delayInMinutes: 0.5 });

    await worker.registerTab(51);
    await worker.send({ type: 'bind', conversationId: CHAT }, 51);
    await worker.fireAlarm();
    // Fresh content readiness wakes a pass without waiting for the maintenance alarm.
    expect(asked).toEqual(['status', 'status', 'status']);
  });

  it('asks nobody while it is not paired', async () => {
    const { fetch, asked } = appWith(null);
    const worker = loadWorker({ local: new FakeStorageArea({}), session: new FakeStorageArea(), fetch });
    await worker.fireAlarm();
    expect(asked).toEqual([]);
  });

  /**
   * How long a repair can sit in the app before this browser sees it.
   *
   * The app arms a repair fifteen to sixty seconds into an unattributed incident. A collector
   * that came round once a minute would make that deadline meaningless: an alarm created at
   * T+0 with `periodInMinutes: 1` ticks at T+15, too early for the app to have decided, and
   * then not again until T+75.
   *
   * Every pass re-arms the next one at Chrome's floor instead. Thirty seconds is that floor -
   * alarms fire at most twice a minute, and a packed extension has anything shorter clamped up
   * to it whatever this asks for - so the honest guarantee is that a repair armed at T+20 is
   * collected by T+50 at the latest, not that it is collected at T+20. One alarm, one owner,
   * one cadence, and it still stops dead when there is nothing left to hold.
   */
  it('comes round at Chrome’s alarm floor while it holds a chat, so a repair waits at most one pass', async () => {
    const { fetch, asked, arm } = appWith(null);
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.registerTab(61);
    await worker.send({ type: 'bind', conversationId: CHAT }, 61);

    const armings = () => worker.alarmCreate.mock.calls.filter((call) => call[0] === 'clf-bridge-drain');
    expect(armings()).toHaveLength(1);

    // Every pass leaves the next one armed, and never asks for a delay Chrome would clamp -
    // asking for less is not an error, it is a number that quietly means something else in a
    // packed extension than it does in the unpacked copy a developer is looking at.
    for (let pass = 1; pass <= 3; pass++) {
      await worker.fireAlarm();
      expect(armings()).toHaveLength(pass + 1);
      expect(armings().at(-1)![1]).toEqual({ delayInMinutes: 0.5 });
      expect(armings().at(-1)![1].delayInMinutes).toBeGreaterThanOrEqual(0.5);
    }

    // A repair armed by the app between two passes is carried out on the very next one.
    arm(CHAT);
    await worker.fireAlarm();
    expect(worker.tabsReload).toHaveBeenCalledWith(61);
    expect(asked.slice(-2)).toEqual(['status', `repaired:${CHAT}`]);

    // The cadence outlives the tab: a paired worker with nothing open is the one that has to
    // open the chat the app is owed.
    await worker.closeTab(61);
    expect(worker.alarmClear).not.toHaveBeenCalledWith('clf-bridge-drain');
  });
});

describe('active agent tab discard protection', () => {
  const paired = { port: 8765, token: 'paired-token' };
  const CHAT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  it('protects the exact live chat and restores only the tab policy it changed', async () => {
    let live = true;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/status') {
        return response(200, {
          ok: true,
          repairs: [],
          recoveryMonitoring: live,
          nonDiscardableConversations: live ? [CHAT] : []
        });
      }
      return response(404, {});
    });
    const session = new FakeStorageArea();
    const worker = loadWorker({ local: new FakeStorageArea(paired), session, fetch });
    await worker.registerTab(81);
    await worker.send({ type: 'bind', conversationId: CHAT }, 81);

    await worker.fireAlarm();
    expect(worker.tabsUpdate).toHaveBeenCalledWith(81, { autoDiscardable: false });
    expect(session.data.discardProtectedTabs).toEqual({ '81': true });

    live = false;
    const restarted = loadWorker({
      local: new FakeStorageArea(paired),
      session,
      fetch,
      tabsQuery: async () => [
        { id: 81, windowId: 7, url: `https://chatgpt.com/c/${CHAT}`, autoDiscardable: false }
      ]
    });
    await restarted.fireAlarm();
    expect(restarted.tabsUpdate).toHaveBeenLastCalledWith(81, { autoDiscardable: true });
    expect(session.data.discardProtectedTabs).toEqual({});
  });

  it('closes finished managed chats including an idle selected tab', async () => {
    const OLD_WORKER = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const COMPACTED = 'cccccccc-dddd-4eee-8fff-000000000000';
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/status') {
        return response(200, {
          ok: true,
          repairs: [],
          recoveryMonitoring: true,
          nonDiscardableConversations: [CHAT],
          managedConversations: [CHAT, OLD_WORKER, COMPACTED],
          retiredConversations: [COMPACTED],
          tabsToKeepOpen: 1,
          closableConversations: [OLD_WORKER, COMPACTED]
        });
      }
      return response(404, {});
    });
    const tabs = [
      { id: 91, windowId: 7, url: `https://chatgpt.com/c/${CHAT}` },
      { id: 92, windowId: 7, url: `https://chatgpt.com/c/${OLD_WORKER}` },
      { id: 93, windowId: 7, url: `https://chatgpt.com/c/${COMPACTED}`, active: true },
      { id: 94, windowId: 8, url: `https://chatgpt.com/c/${COMPACTED}` }
    ];
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea({ tabDocuments: Object.fromEntries(tabs.map(tab => [tab.id, `doc-${tab.id}`])), tabEpochs: Object.fromEntries(tabs.map(tab => [tab.id, 0])) }),
      fetch,
      tabsQuery: async () => tabs,
      tabsGet: async id => tabs.find(tab => tab.id === id)!,
      tabsSendMessage: async id => ({ safe: true, navigationEpoch: 0, conversationId: tabs.find(tab => tab.id === id)!.url.split('/c/')[1] })
    });

    await worker.fireAlarm();
    expect(worker.tabsRemove.mock.calls.map((call) => call[0]).sort()).toEqual([92, 93, 94]);
    // The live prime chat is still protected, never closed.
    expect(worker.tabsUpdate).toHaveBeenCalledWith(91, { autoDiscardable: false });
  });

  it('does not claim or restore a tab Chrome was already told not to discard', async () => {
    let live = true;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/status') {
        return response(200, {
          ok: true,
          repairs: [],
          recoveryMonitoring: live,
          nonDiscardableConversations: live ? [CHAT] : []
        });
      }
      return response(404, {});
    });
    const session = new FakeStorageArea();
    const worker = loadWorker({ local: new FakeStorageArea(paired), session, fetch });
    await worker.createTab({ id: 82, url: `https://chatgpt.com/c/${CHAT}`, autoDiscardable: false });
    await worker.registerTab(82);
    await worker.send({ type: 'bind', conversationId: CHAT }, 82);

    await worker.fireAlarm();
    expect(worker.tabsUpdate).not.toHaveBeenCalled();
    expect(session.data.discardProtectedTabs).toEqual({});

    live = false;
    await worker.fireAlarm();
    expect(worker.tabsUpdate).not.toHaveBeenCalled();
  });

  it('reports discarded and frozen shells separately from genuinely open conversations', async () => {
    const DISCARDED = 'bbbbbbbb-cccc-4ddd-8eee-111111111111';
    const FROZEN = 'cccccccc-dddd-4eee-8fff-222222222222';
    const posted: Array<{ openConversations?: string[]; stalledConversations?: string[] }> = [];
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch: vi.fn(async (input: string, init?: Record<string, unknown>) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/status') {
          posted.push(JSON.parse(String(init?.body || '{}')));
          return response(200, { ok: true, repairs: [] });
        }
        return response(404, {});
      }),
      tabsQuery: async () => [
        { id: 1, windowId: 7, url: `https://chatgpt.com/c/${DISCARDED}`, discarded: true },
        { id: 2, windowId: 7, url: `https://chatgpt.com/c/${FROZEN}`, frozen: true },
        { id: 3, windowId: 7, url: `https://chatgpt.com/c/${CHAT}`, status: 'complete' }
      ]
    });

    await worker.fireAlarm();

    // The shells keep their URLs and stay inside openConversations — the app decides what a
    // dead page means — while stalledConversations names the ones that cannot record or receive.
    expect(posted.at(-1)?.openConversations).toEqual([DISCARDED, FROZEN, CHAT]);
    expect(posted.at(-1)?.stalledConversations).toEqual([DISCARDED, FROZEN]);
  });

  it.each([
    ['focuses the open tab, restoring a minimized window', true, 'minimized'],
    ['opens the chat in a new tab when none has it', false, 'normal']
  ])('shows a chat the app asks it to open: %s (#882)', async (_name, open, state) => {
    const TARGET = 'dddddddd-eeee-4fff-8aaa-333333333333';
    const posted: Array<{ canReveal?: boolean }> = [];
    let handed = false;
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch: vi.fn(async (input: string, init?: Record<string, unknown>) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/status') {
          posted.push(JSON.parse(String(init?.body || '{}')));
          const reveals = handed ? [] : [TARGET, 'not a chat id'];
          handed = true;
          return response(200, { ok: true, repairs: [], reveals });
        }
        return response(404, {});
      }),
      tabsQuery: async () => [
        { id: 3, windowId: 7, url: `https://chatgpt.com/c/${CHAT}`, status: 'complete' },
        ...(open ? [{ id: 5, windowId: 7, url: `https://chatgpt.com/c/${TARGET}`, status: 'complete' }] : [])
      ],
      windowsGet: async () => ({ focused: false, state } as { focused?: boolean })
    });

    await worker.fireAlarm();
    await vi.waitFor(() => expect(worker.windowsUpdate.mock.calls.length + worker.tabsCreate.mock.calls.length).toBeGreaterThan(0));

    expect(posted[0]?.canReveal).toBe(true);
    if (open) {
      expect(worker.tabsUpdate).toHaveBeenCalledWith(5, { active: true });
      expect(worker.tabsCreate).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(worker.windowsUpdate).toHaveBeenCalledWith(7, { state: 'normal', focused: true }));
    } else {
      expect(worker.tabsCreate).toHaveBeenCalledTimes(1);
      expect(worker.tabsCreate).toHaveBeenCalledWith({ url: `https://chatgpt.com/c/${TARGET}`, active: true });
    }
  });

  // CodeRabbit on #2027: taking a chat is not showing it. A show that fails is reported, so the app can
  // show it again instead of counting it as done.
  it('reports a chat it could not show', async () => {
    const TARGET = 'dddddddd-eeee-4fff-8aaa-444444444444';
    const failed: string[] = [];
    let handed = false;
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch: vi.fn(async (input: string, init?: Record<string, unknown>) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/reveal/failed') { failed.push(JSON.parse(String(init?.body)).conversationId); return response(200, { ok: true }); }
        if (url.pathname === '/status') {
          const reveals = handed ? [] : [TARGET];
          handed = true;
          return response(200, { ok: true, repairs: [], reveals });
        }
        return response(404, {});
      }),
      tabsQuery: async () => [{ id: 5, windowId: 7, url: `https://chatgpt.com/c/${TARGET}`, status: 'complete' }]
    });
    worker.windowsUpdate.mockRejectedValue(new Error('No window with id: 7.'));
    await worker.fireAlarm();
    await vi.waitFor(() => expect(failed).toEqual([TARGET]), { timeout: 5_000 });
  });

  it.each([
    ['adopts its mirrored window after an extension reload', true],
    ['refuses a mirrored window that also holds a non-ChatGPT tab', false]
  ])('keeps the Background chats window across an extension reload: %s', async (_name, onlyChatGpt) => {
    const BACKGROUND = 9;
    const TARGET = 'dddddddd-eeee-4fff-8aaa-777777777777';
    const session = new FakeStorageArea();
    const local = new FakeStorageArea({ ...paired, chatBackgroundWindowMirror: BACKGROUND });
    const tabs = [
      { id: 11, windowId: BACKGROUND, url: `https://chatgpt.com/c/${CHAT}`, status: 'complete', active: true },
      { id: 12, windowId: BACKGROUND, url: `https://chatgpt.com/c/${TARGET}`, status: 'complete', active: false },
      ...(onlyChatGpt ? [] : [{ id: 13, windowId: BACKGROUND, url: 'https://example.com/', status: 'complete', active: false }])
    ];
    let handed = false;
    const worker = loadWorker({
      local, session,
      fetch: vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/status') { const follow = handed ? undefined : TARGET; handed = true; return response(200, { ok: true, repairs: [], ...(follow ? { follow } : {}) }); }
        return response(404, {});
      }),
      tabsQuery: async () => tabs,
      windowsGet: async (windowId: number) => ({ id: windowId, type: 'normal', focused: false, state: 'minimized', tabs } as { focused?: boolean })
    });
    await worker.fireAlarm();
    if (onlyChatGpt) {
      await vi.waitFor(() => expect(worker.tabsUpdate).toHaveBeenCalledWith(12, { active: true }));
      expect((await session.get('chatBackgroundWindow')).chatBackgroundWindow).toBe(BACKGROUND);
    } else {
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(worker.tabsUpdate.mock.calls.filter(([, change]) => (change as { active?: boolean }).active === true)).toEqual([]);
      expect((await local.get('chatBackgroundWindowMirror')).chatBackgroundWindowMirror).toBeUndefined();
    }
  });

  it('forgets the mirrored Background chats window when the browser starts', async () => {
    const local = new FakeStorageArea({ ...paired, chatBackgroundWindowMirror: 9 });
    const worker = loadWorker({ local, session: new FakeStorageArea(), fetch: vi.fn(async () => response(404, {})) });
    await worker.startup();
    expect((await local.get('chatBackgroundWindowMirror')).chatBackgroundWindowMirror).toBeUndefined();
  });

  describe('keep-awake in the app tab group (#128)', () => {
    type GroupTab = { id: number; windowId: number; groupId: number; url: string; status: string; active: boolean; frozen: boolean };
    const GROUP = { id: 50, windowId: 7, title: 'Chat On Steroids', collapsed: true };
    const groupWorker = (tabs: GroupTab[], placement: () => string = () => 'group', groups = [GROUP]) => loadWorker({
      local: new FakeStorageArea({ ...paired, backgroundPlacement: 'group' }),
      session: new FakeStorageArea({ chatBackgroundGroup: 50 }),
      fetch: vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/status') return response(200, { ok: true, repairs: [], backgroundPlacement: placement() });
        return response(404, {});
      }),
      tabsQuery: async () => tabs.map(tab => ({ ...tab })),
      tabsGet: async (id: number) => {
        const tab = tabs.find(candidate => candidate.id === id);
        if (!tab) throw new Error(`No tab with id: ${id}.`);
        return { ...tab };
      },
      tabGroups: groups.map(group => ({ ...group }))
    });
    const keepAwakeCalls = (worker: WorkerHarness) => worker.tabsSendMessage.mock.calls
      .filter(([, message]) => (message as { type?: string }).type === 'clf-keep-awake')
      .map(([tabId, message]) => [tabId, (message as { on: boolean }).on]);
    const tab = (id: number, groupId: number, extra: Partial<GroupTab> = {}): GroupTab =>
      ({ id, windowId: 7, groupId, url: `https://chatgpt.com/c/${CHAT}`, status: 'complete', active: false, frozen: false, ...extra });

    it.each([[50, true], [-1, false], [51, false]])('answers a page registering in group %s with keepAwake %s', async (groupId, keepAwake) => {
      const worker = groupWorker([tab(61, groupId)]);
      await expect(worker.registerTab(61)).resolves.toMatchObject({ ok: true, keepAwake });
    });

    it('lets a page go once its tab leaves the app group, and tells it nothing twice', async () => {
      const tabs = [tab(61, 50), tab(62, -1)];
      const worker = groupWorker(tabs);
      await worker.registerTab(61);
      await worker.registerTab(62);
      await worker.fireAlarm();
      expect(keepAwakeCalls(worker)).toEqual([]);
      tabs[0]!.groupId = -1;
      await worker.fireAlarm();
      expect(keepAwakeCalls(worker)).toEqual([[61, false]]);
      await worker.fireAlarm();
      expect(keepAwakeCalls(worker)).toEqual([[61, false]]);
    });

    it('wakes a page whose tab joins the app group after it registered', async () => {
      const tabs = [tab(61, -1)];
      const worker = groupWorker(tabs);
      await worker.registerTab(61);
      await worker.fireAlarm();
      tabs[0]!.groupId = 50;
      // Chrome reports the move at once; the page is told before the group can pause it.
      worker.updateTab(61, { groupId: 50 } as never, { ...tabs[0]! });
      await vi.waitFor(() => expect(keepAwakeCalls(worker)).toEqual([[61, true]]));
      await worker.fireAlarm();
      expect(keepAwakeCalls(worker)).toEqual([[61, true]]);
    });

    it('releases every page when the placement switches back to the window', async () => {
      let placement = 'group';
      const worker = groupWorker([tab(61, 50)], () => placement);
      await worker.registerTab(61);
      placement = 'window';
      await worker.fireAlarm();
      expect(keepAwakeCalls(worker)).toEqual([[61, false]]);
    });

    it('opens the group for a page Chrome froze before it could hold its lock, then collapses it again', async () => {
      const tabs = [tab(61, 50, { frozen: true })];
      const worker = groupWorker(tabs);
      await worker.fireAlarm();
      expect(worker.tabGroupsUpdate.mock.calls).toEqual([[50, { collapsed: false }]]);
      tabs[0]!.frozen = false;
      await worker.registerTab(61);
      await worker.fireAlarm();
      expect(worker.tabGroupsUpdate.mock.calls).toEqual([[50, { collapsed: false }], [50, { collapsed: true }]]);
    });

    it('leaves a group it opened open while the user is reading a tab in it', async () => {
      const tabs = [tab(61, 50, { frozen: true })];
      const worker = groupWorker(tabs);
      await worker.fireAlarm();
      tabs[0]!.frozen = false;
      tabs[0]!.active = true;
      await worker.registerTab(61);
      await worker.fireAlarm();
      expect(worker.tabGroupsUpdate.mock.calls).toEqual([[50, { collapsed: false }]]);
    });

    it.each([
      ['in the app group', 50, { active: false }, true],
      ['in the user\'s own window', -1, { active: true }, false]
    ])('places the successor of a chat %s beside it', async (_name, groupId, expected, grouped) => {
      let offered = false;
      const home = { id: 61, windowId: 7, index: 3, groupId, url: `https://chatgpt.com/c/${CHAT}`, status: 'complete', active: false, frozen: false };
      const worker = loadWorker({
        local: new FakeStorageArea({ ...paired, backgroundPlacement: 'group' }),
        session: new FakeStorageArea({ chatBackgroundGroup: 50 }),
        fetch: vi.fn(async (input: string) => {
          const url = new URL(input);
          if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
          if (url.pathname === '/status') {
            const placement = offered ? {} : { placement: { id: 'cmd-successor', homeConversationId: CHAT } };
            offered = true;
            return response(200, { ok: true, repairs: [], backgroundPlacement: 'group', ...placement });
          }
          return response(404, {});
        }),
        tabsQuery: async () => [{ ...home }],
        tabsGet: async (id: number) => {
          if (id !== home.id) throw new Error(`No tab with id: ${id}.`);
          return { ...home };
        },
        tabGroups: [{ ...GROUP }]
      });
      await worker.fireAlarm();
      expect(worker.tabsCreate).toHaveBeenCalledWith(expect.objectContaining({ windowId: 7, index: 4, ...expected }));
      if (grouped) expect(worker.tabsGroup).toHaveBeenCalledWith({ groupId: 50, tabIds: [99] });
      else expect(worker.tabsGroup).not.toHaveBeenCalled();
    });

    it.each([[50, false], [-1, true]])('selects a page asking for focus only outside the app group (group %s)', async (groupId, focused) => {
      const worker = groupWorker([tab(61, groupId)]);
      await worker.registerTab(61);
      await worker.send({ type: 'bind', conversationId: CHAT }, 61);
      await expect(worker.send({ type: 'focus_tab', conversationId: CHAT, turnId: 'generation-owned' }, 61))
        .resolves.toMatchObject({ ok: true, focused });
      expect(worker.tabsUpdate.mock.calls.some(([, change]) => (change as { active?: boolean }).active === true)).toBe(focused);
    });

    it('opens a worker revival in the app group, inactive', async () => {
      const revival = { id: 'cmd-wake', conversationId: CHAT };
      const worker = loadWorker({
        local: new FakeStorageArea({ ...paired, backgroundPlacement: 'group', deferredRevivals: [revival] }),
        session: new FakeStorageArea({ chatBackgroundGroup: 50 }),
        fetch: vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
          const url = new URL(input);
          if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
          if (url.pathname === '/status') return response(200, { ok: true, recoveryMonitoring: true, repairs: [], revival, backgroundPlacement: 'group' });
          if (url.pathname === '/commands/revivals/pending') {
            const body = JSON.parse(String(init.body || '{}'));
            return response(200, { pending: body.entries.map((entry: { id: string }) => entry.id) });
          }
          return response(404, {});
        }),
        tabsQuery: async () => [],
        tabGroups: [{ ...GROUP }]
      });
      await vi.waitFor(() => expect(worker.tabsCreate).toHaveBeenCalledTimes(1));
      expect(worker.tabsCreate).toHaveBeenCalledWith(expect.objectContaining({ windowId: 7, active: false }));
      await vi.waitFor(() => expect(worker.tabsGroup).toHaveBeenCalledWith({ groupId: 50, tabIds: [99] }));
    });

    it('never touches a group the user collapsed or expanded when no app page is frozen', async () => {
      const worker = groupWorker([tab(61, 50)]);
      await worker.registerTab(61);
      await worker.fireAlarm();
      await worker.fireAlarm();
      expect(worker.tabGroupsUpdate).not.toHaveBeenCalled();
    });
  });

  it('forgets the mirrored tab group when the browser starts', async () => {
    const local = new FakeStorageArea({ ...paired, chatBackgroundGroupMirror: 50 });
    const worker = loadWorker({ local, session: new FakeStorageArea(), fetch: vi.fn(async () => response(404, {})) });
    await worker.startup();
    expect((await local.get('chatBackgroundGroupMirror')).chatBackgroundGroupMirror).toBeUndefined();
  });

  it('requests the tabGroups permission without an install warning', () => {
    const manifest = JSON.parse(readFileSync('extension/manifest.json', 'utf8'));
    expect(manifest.permissions).toContain('tabGroups');
  });

  it('restores the background placement before the first status pass', () => {
    const source = readFileSync('extension/background.js', 'utf8');
    const start = source.indexOf('async function loadOnce');
    const loadOnce = source.slice(start, source.indexOf('\n}\n', start));
    expect(loadOnce).toContain("'backgroundPlacement'");
    expect(loadOnce).toContain('setBackgroundPlacement(stored.backgroundPlacement)');
  });

  it.each([
    ['group', 'group'],
    ['window', 'window'],
    [undefined, 'window'],
    ['sidebar', 'window']
  ])('remembers the background placement %s from /status as %s', async (sent, kept) => {
    const local = new FakeStorageArea({ ...paired, backgroundPlacement: sent === 'window' ? 'group' : 'window' });
    const worker = loadWorker({
      local, session: new FakeStorageArea(),
      fetch: vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/status') return response(200, { ok: true, repairs: [], ...(sent === undefined ? {} : { backgroundPlacement: sent }) });
        return response(404, {});
      })
    });
    await worker.fireAlarm();
    await vi.waitFor(async () => expect((await local.get('backgroundPlacement')).backgroundPlacement).toBe(kept));
  });

  it('does not follow a selection in tab-group mode', async () => {
    const BACKGROUND = 9;
    const TARGET = 'dddddddd-eeee-4fff-8aaa-777777777777';
    const tabs = [{ id: 12, windowId: BACKGROUND, url: `https://chatgpt.com/c/${TARGET}`, status: 'complete', active: false }];
    const worker = loadWorker({
      local: new FakeStorageArea({ ...paired, backgroundPlacement: 'group' }),
      session: new FakeStorageArea({ chatBackgroundWindow: BACKGROUND }),
      fetch: vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/status') return response(200, { ok: true, repairs: [], backgroundPlacement: 'group', follow: TARGET });
        return response(404, {});
      }),
      tabsQuery: async () => tabs,
      windowsGet: async (windowId: number) => ({ id: windowId, type: 'normal', focused: false, tabs } as { focused?: boolean })
    });
    await worker.fireAlarm();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(worker.tabsUpdate.mock.calls.filter(([, change]) => (change as { active?: boolean }).active === true)).toEqual([]);
  });

  it.each([
    ['selects its tab in the Background chats window', 'dddddddd-eeee-4fff-8aaa-777777777777', 12],
    ['leaves a chat whose only tab is in the user\'s window alone', 'dddddddd-eeee-4fff-8aaa-888888888888', null],
    ['discards the follow for a closed chat tab without recreating it', 'dddddddd-eeee-4fff-8aaa-999999999999', null]
  ])('follows the chat selected in the app: %s (#1249)', async (_name, target, selected) => {
    const BACKGROUND = 9;
    let handed = false;
    let polls = 0;
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea({ chatBackgroundWindow: BACKGROUND }),
      fetch: vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/status') {
          polls++;
          const follow = handed ? undefined : target;
          handed = true;
          return response(200, { ok: true, repairs: [], ...(follow ? { follow } : {}) });
        }
        return response(404, {});
      }),
      tabsQuery: async () => [
        // The user's own window holds a lower-numbered copy of the first chat; it is never touched.
        { id: 3, windowId: 7, url: 'https://chatgpt.com/c/dddddddd-eeee-4fff-8aaa-777777777777', status: 'complete', active: true },
        { id: 4, windowId: 7, url: 'https://chatgpt.com/c/dddddddd-eeee-4fff-8aaa-888888888888', status: 'complete' },
        { id: 11, windowId: BACKGROUND, url: `https://chatgpt.com/c/${CHAT}`, status: 'complete', active: true },
        { id: 12, windowId: BACKGROUND, url: 'https://chatgpt.com/c/dddddddd-eeee-4fff-8aaa-777777777777', status: 'complete', active: false }
      ],
      windowsGet: async (windowId: number) => ({ id: windowId, focused: false, state: 'minimized' } as { focused?: boolean })
    });

    await worker.fireAlarm();
    await vi.waitFor(() => expect(polls).toBeGreaterThan(0));
    if (selected) await vi.waitFor(() => expect(worker.tabsUpdate).toHaveBeenCalledWith(selected, { active: true }));
    else await new Promise(resolve => setTimeout(resolve, 50));
    expect(worker.tabsUpdate.mock.calls.filter(([id]) => id === 3 || id === 4)).toEqual([]);
    expect(worker.tabsUpdate.mock.calls.filter(([, change]) => (change as { active?: boolean }).active === true))
      .toHaveLength(selected ? 1 : 0);
    expect(worker.windowsUpdate.mock.calls.filter(([, change]) => (change as { focused?: boolean }).focused === true)).toEqual([]);
    expect(worker.tabsCreate).not.toHaveBeenCalled();
  });

  it('hands an image export to the tab showing its chat and posts the page\'s answer, once (#889)', async () => {
    const SHOWN = 'dddddddd-eeee-4fff-8aaa-444444444444';
    const CLOSED = 'dddddddd-eeee-4fff-8aaa-555555555555';
    const NONCE_SHOWN = '11111111-2222-4333-8444-555555555555';
    const NONCE_CLOSED = '66666666-7777-4888-8999-000000000000';
    const posted: Array<{ canExportImages?: boolean }> = [];
    const delivered: Array<Record<string, unknown>> = [];
    const jobs = [
      { nonce: NONCE_SHOWN, conversationId: SHOWN, messageId: 'message-1', assetId: 'file_1' },
      { nonce: NONCE_CLOSED, conversationId: CLOSED, messageId: 'message-2', assetId: 'file_2' },
      { nonce: 'not-a-nonce', conversationId: SHOWN, messageId: 'message-3', assetId: 'file_3' }
    ];
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch: vi.fn(async (input: string, init?: Record<string, unknown>) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/status') {
          posted.push(JSON.parse(String(init?.body || '{}')));
          // Still pending on the next poll: the worker must not hand the same export out twice.
          return response(200, { ok: true, repairs: [], imageExports: jobs });
        }
        if (url.pathname === '/image-export') { delivered.push(JSON.parse(String(init?.body || '{}'))); return response(200, { ok: true }); }
        return response(404, {});
      }),
      tabsQuery: async () => [
        { id: 3, windowId: 7, url: `https://chatgpt.com/c/${CHAT}`, status: 'complete' },
        { id: 5, windowId: 7, url: `https://chatgpt.com/c/${SHOWN}`, status: 'complete' }
      ],
      tabsSendMessage: async (_tabId, message) => message.type === 'clf-image-export' ? { data: 'iVBORw0KGgo=' } : { ok: true }
    });

    await worker.fireAlarm();
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    await worker.fireAlarm();
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(posted[0]?.canExportImages).toBe(true);
    const asked = worker.tabsSendMessage.mock.calls.filter(([, message]) => (message as { type?: string }).type === 'clf-image-export');
    expect(asked).toEqual([[5, { type: 'clf-image-export', conversationId: SHOWN, messageId: 'message-1', assetId: 'file_1' }, undefined]]);
    expect(delivered).toEqual(expect.arrayContaining([
      { nonce: NONCE_SHOWN, data: 'iVBORw0KGgo=' },
      { nonce: NONCE_CLOSED, error: 'not_open' }
    ]));
    expect(delivered).toHaveLength(2);
  });

  // #2184: only the question-changed hold names the question the page read and when its document loaded; anything
  // else on the note, a malformed id, or the same fields on another reason never reach the app.
  it('forwards the question a page read and its document start only on the question-changed hold', async () => {
    const notes: Array<Record<string, unknown>> = [];
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch: vi.fn(async (input: string, init?: Record<string, unknown>) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/page-note') { notes.push(JSON.parse(String(init?.body || '{}'))); return response(200, { ok: true }); }
        return response(200, { ok: true, repairs: [] });
      })
    });
    await worker.createTab({ id: 42, url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
    await worker.registerTab(42);
    const inputId = '11111111-2222-4333-8444-555555555555', conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const send = (extra: Record<string, unknown>) => worker.send({ type: 'page_note', note: 'input-held', inputId, conversationId, text: 'never forwarded', ...extra }, 42);
    await send({ reason: 'recovery-question-changed', newestUser: 'm-older', documentSince: 1_700_000_000_123.9 });
    await send({ reason: 'still-answering', newestUser: 'm-older', documentSince: 1_700_000_000_123 });
    await send({ reason: 'recovery-question-changed', newestUser: 'm-\u0007bad', documentSince: 1_700_000_000_123 });
    await send({ reason: 'recovery-question-changed', newestUser: 'm-'.padEnd(300, 'x'), documentSince: 1_700_000_000_123 });
    await send({ reason: 'recovery-question-changed', newestUser: 'm-older', documentSince: -1 });
    // The notes go out detached from send(): a loaded release runner needs more than waitFor's one-second default.
    await vi.waitFor(() => expect(notes).toHaveLength(5), { timeout: 10_000 });
    expect(notes).toEqual([
      { note: 'input-held', reason: 'recovery-question-changed', inputId, conversationId, newestUser: 'm-older', documentSince: 1_700_000_000_123 },
      { note: 'input-held', reason: 'still-answering', inputId, conversationId },
      { note: 'input-held', reason: 'recovery-question-changed', inputId, conversationId },
      { note: 'input-held', reason: 'recovery-question-changed', inputId, conversationId },
      { note: 'input-held', reason: 'recovery-question-changed', inputId, conversationId }
    ]);
  });

  // #2364: a history Retry pressed without a fresh word names its case and the word's age, nothing else.
  it('forwards the case and age of a history Retry pressed without a fresh word, and nothing else', async () => {
    const notes: Array<Record<string, unknown>> = [];
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch: vi.fn(async (input: string, init?: Record<string, unknown>) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/page-note') { notes.push(JSON.parse(String(init?.body || '{}'))); return response(200, { ok: true }); }
        return response(200, { ok: true, repairs: [] });
      })
    });
    await worker.createTab({ id: 42, url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
    await worker.registerTab(42);
    const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const send = (extra: Record<string, unknown>) => worker.send({ type: 'page_note', note: 'history-retry', conversationId, text: 'never forwarded', ...extra }, 42);
    await send({ basis: 'stale', ageSec: 200.7 });
    await send({ basis: 'made-up', ageSec: 5 });
    await send({ basis: 'no-reply', ageSec: -1 });
    await send({ basis: 'pull-failed', ageSec: 1e9 });
    // An age above one day is kept as it is (a fallback press can follow a word that old); a year is the bound.
    await send({ basis: 'no-word', ageSec: 200_000.9 });
    await send({ basis: 'no-word', ageSec: 31_536_000 });
    await send({ basis: 'no-word', ageSec: 31_536_001 });
    await vi.waitFor(() => expect(notes).toHaveLength(3), { timeout: 10_000 });
    expect(notes).toEqual([
      { note: 'history-retry', basis: 'stale', ageSec: 200, conversationId },
      { note: 'history-retry', basis: 'no-word', ageSec: 200_000, conversationId },
      { note: 'history-retry', basis: 'no-word', ageSec: 31_536_000, conversationId }
    ]);
  });

  it('relays a page bootstrap step to the app by name and id only (#882)', async () => {
    const steps: unknown[] = [];
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch: vi.fn(async (input: string, init?: Record<string, unknown>) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/commands/step') { steps.push(JSON.parse(String(init?.body || '{}'))); return response(200, { ok: true }); }
        return response(200, { ok: true, repairs: [] });
      })
    });
    await worker.createTab({ id: 41, url: 'https://chatgpt.com/?clf=cmd-steps' });
    await worker.registerTab(41);
    expect(await worker.send({ type: 'command_step', id: 'cmd-steps', client: 'doc-1', step: 'model', text: 'never forwarded' }, 41))
      .toEqual({ ok: true });
    expect(steps).toEqual([{ id: 'cmd-steps', client: 'doc-1', step: 'model' }]);
    const modelSelection = { phase: 'select-effort', outcome: 'pending' };
    expect(await worker.send({ type: 'command_step', id: 'cmd-steps', client: 'doc-1', step: 'model-diagnostic', modelSelection, text: 'never forwarded' }, 41))
      .toEqual({ ok: true });
    await vi.waitFor(() => expect(steps.at(-1)).toEqual({ id: 'cmd-steps', client: 'doc-1', step: 'model-diagnostic', modelSelection }));
    await worker.send({ type: 'command_step', id: 'cmd-steps', client: 'doc-1', step: 'model-diagnostic', modelSelection: { pageText: 'x'.repeat(8193) } }, 41);
    await vi.waitFor(() => expect(steps.at(-1)).toEqual({ id: 'cmd-steps', client: 'doc-1', step: 'model-diagnostic' }));
  });

  // #2270 / CodeRabbit on #2300: the app's reply to a worker's later stage carries the deadline it now allows. The
  // extension read it from the wrong place (the fetch wrapper nests the body under `data`) and never passed it on.
  it('hands the app\'s new command deadline to the page, and nothing else from the reply', async () => {
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch: vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/commands/step') return response(200, { ok: true, expiresAt: 1_900_000_000_000, secret: 'never forwarded' });
        return response(200, { ok: true, repairs: [] });
      })
    });
    await worker.createTab({ id: 41, url: 'https://chatgpt.com/?clf=cmd-steps' });
    await worker.registerTab(41);
    expect(await worker.send({ type: 'command_step', id: 'cmd-steps', client: 'doc-1', step: 'composer' }, 41))
      .toEqual({ ok: true, expiresAt: 1_900_000_000_000 });
  });

  it('forwards no deadline when the app sends none or an invalid one', async () => {
    for (const expiresAt of [undefined, 'soon', null, -5]) {
      const worker = loadWorker({
        local: new FakeStorageArea(paired),
        session: new FakeStorageArea(),
        fetch: vi.fn(async (input: string) => {
          const url = new URL(input);
          if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
          if (url.pathname === '/commands/step') return response(200, { ok: true, ...(expiresAt === undefined ? {} : { expiresAt }) });
          return response(200, { ok: true, repairs: [] });
        })
      });
      await worker.createTab({ id: 41, url: 'https://chatgpt.com/?clf=cmd-steps' });
      await worker.registerTab(41);
      expect(await worker.send({ type: 'command_step', id: 'cmd-steps', client: 'doc-1', step: 'composer' }, 41)).toEqual({ ok: true });
    }
  });

  it('coalesces model diagnostics without delaying a resume permit or command ACK', async () => {
    const reports: any[] = [], critical: string[] = [], work: Promise<unknown>[] = [];
    let release = () => {};
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(),
      tabsGet: async () => ({ id: 41, url: 'https://chatgpt.com/' }),
      fetch: async (input, init = {}) => {
        const route = new URL(input).pathname, body = JSON.parse(String(init.body || '{}'));
        if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (route === '/commands/step' && body.step === 'model-diagnostic') {
          reports.push(body.modelSelection);
          if (reports.length === 1) return new Promise(resolve => { release = () => resolve(response(200, { ok: true })); });
        }
        if (route === '/compact' || route === '/commands/ack') critical.push(route);
        return response(200, { ok: true, allowed: true });
      } });
    await worker.registerTab(41);
    const report = (attempt: number, outcome: string, phase = 'select-effort') => worker.send({
      type: 'command_step', id: 'cmd-steps', client: 'doc-1', step: 'model-diagnostic', modelSelection: { attempt, outcome, phase }
    }, 41);
    try {
      work.push(report(1, 'pending'));
      await vi.waitFor(() => expect(reports).toHaveLength(1));
      for (let i = 0; i < 30; i++) work.push(report(1, 'pending'));
      work.push(report(1, 'failed', 'close'), report(1, 'pending'), report(2, 'pending'),
        report(2, 'confirmed', 'close'), report(2, 'pending'), report(1, 'failed', 'close'));
      work.push(worker.send({ type: 'compact', token: '0123456789abcdef0123456789abcdef',
        commandId: 'cmd-steps', client: 'doc-1', destinationAttempt: true }, 41));
      work.push(worker.send({ type: 'ack', id: 'cmd-steps', client: 'doc-1', status: 'failed' }, 41));
      await vi.waitFor(() => expect(critical).toEqual(['/compact', '/commands/ack']));
      expect(reports).toHaveLength(1);
      release();
      await Promise.all(work);
      await vi.waitFor(() => expect(reports).toHaveLength(2));
      expect(reports[1]).toEqual({ attempt: 2, outcome: 'confirmed', phase: 'close' });
    } finally { release(); await Promise.allSettled(work); }
  });

  it.each(['navigation', 'disconnect'])('discards queued model diagnostics after %s', async change => {
    const reports: unknown[] = [];
    let release = () => {};
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(),
      fetch: async (input, init = {}) => {
        const route = new URL(input).pathname;
        if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (route === '/commands/step') {
          reports.push(JSON.parse(String(init.body || '{}')));
          if (reports.length === 1) return new Promise(resolve => { release = () => resolve(response(200, { ok: true })); });
        }
        return response(200, { ok: true });
      } });
    await worker.registerTab(41);
    const message = { type: 'command_step', id: 'cmd-steps', client: 'doc-1', step: 'model-diagnostic',
      modelSelection: { attempt: 1, outcome: 'pending' } };
    const first = worker.send(message, 41);
    let queued: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(reports).toHaveLength(1));
      queued = worker.send({ ...message, modelSelection: { attempt: 1, outcome: 'failed' } }, 41);
      expect(await queued).toEqual({ ok: true });
      if (change === 'navigation') {
        await worker.registerTab(41, 'replacement-document');
        expect(await worker.send(message, 41, 'document-41-0')).toMatchObject({ ok: false, error: 'stale_document' });
      } else await worker.sendPopup({ type: 'unpair' });
      release();
      await first;
      // A following critical request settles after the already-released diagnostic continuation.
      await worker.send({ type: 'command_step', id: 'cmd-other', client: 'doc-2', step: 'model' }, 42);
      expect(reports.filter((entry: any) => entry.id === 'cmd-steps')).toHaveLength(1);
    } finally { release(); await Promise.allSettled([first, ...(queued ? [queued] : [])]); }
  });

  it('rechecks a model diagnostic document after asynchronous bridge discovery', async () => {
    const reports: unknown[] = [];
    let release: (() => void) | undefined;
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(),
      fetch: async (input, init = {}) => {
        const route = new URL(input).pathname;
        if (route === '/hello') return new Promise(resolve => {
          release = () => resolve(response(200, { app: 'chat-on-steroids', paired: true }));
        });
        if (route === '/commands/step') reports.push(JSON.parse(String(init.body || '{}')));
        return response(200, { ok: true });
      } });
    await worker.registerTab(41);
    try {
      expect(await worker.send({ type: 'command_step', id: 'cmd-stale', client: 'doc-1', step: 'model-diagnostic',
        modelSelection: { attempt: 1, outcome: 'pending' } }, 41)).toEqual({ ok: true });
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      await worker.registerTab(41, 'replacement-document');
      release!();
      await worker.send({ type: 'command_step', id: 'cmd-current', client: 'doc-2', step: 'model' }, 42);
      expect(reports).toEqual([{ id: 'cmd-current', client: 'doc-2', step: 'model' }]);
    } finally { release?.(); }
  });

  it('protects a newly created input tab until its conversation binds', async () => {
    const inputId = 'ffffffff-1111-4222-8333-444444444444';
    const session = new FakeStorageArea();
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session,
      fetch: vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/status') {
          return response(200, { ok: true, repairs: [], inputs: [{ id: inputId }], inputOpeningIds: [inputId] });
        }
        return response(404, {});
      })
    });

    await worker.fireAlarm();

    expect(worker.tabsCreate).toHaveBeenCalledTimes(1);
    expect(worker.tabsUpdate).toHaveBeenCalledWith(99, { autoDiscardable: false });
    expect(session.data.discardProtectedTabs).toEqual({ '99': true });

    // The cos-input marker holds the protection across later passes; release belongs to the
    // app's policy set once a real conversation binds, not to a sweep that cannot see one yet.
    await worker.fireAlarm();
    expect(worker.tabsUpdate).not.toHaveBeenCalledWith(99, { autoDiscardable: true });
    expect(session.data.discardProtectedTabs).toEqual({ '99': true });
  });
});

describe('app-owned retained tab pool', () => {
  // Use the exact original queue when running the fail-first test against
  // unpatched main; include the optional guard only when the patch is present.
  const closeQueueCode = () => {
    const guarded = backgroundSource.indexOf('async function verifiedConversationGone(');
    return backgroundSource.slice(guarded < 0 ? backgroundSource.indexOf('async function enqueueClose(') : guarded,
      backgroundSource.indexOf('\n/**\n * Removes one tab'));
  };
  it('keeps a later manual close queued when an older automatic close response arrives', async () => {
    const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000071';
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    const bodies: Array<{ manual: boolean }> = [];
    const code = closeQueueCode();
    const outbox = vm.runInNewContext(`${code}\n({enqueueClose, drainCloses})`, {
      cleanConversationId: (id: string) => id, recoveryMonitoring: false,
      closeOutbox: [], closeOutboxDecision: null, closing: false, token: 'paired',
      load: async () => undefined, persistLive: async () => undefined,
      scheduleRetry: () => undefined, clearRetryIfIdle: () => undefined,
      conversationStillOpen: () => false,
      chrome: { tabs: { query: async () => [] } }, CHATGPT_TAB_URLS: ['*://chatgpt.com/*'],
      conversationFromUrl: () => null,
      call: async (_route: string, init: { body: string }) => {
        bodies.push(JSON.parse(init.body));
        if (bodies.length === 1) await first;
        return { ok: true };
      }
    });
    await outbox.enqueueClose(conversationId, true);
    const draining = outbox.drainCloses();
    await vi.waitFor(() => expect(bodies).toHaveLength(1));
    await outbox.enqueueClose(conversationId, false);
    release();
    expect(await draining).toMatchObject({ pending: 1 });
    expect(await outbox.drainCloses()).toMatchObject({ pending: 0 });
    expect(bodies).toEqual([{ conversationId, manual: false }, { conversationId, manual: true }]);
  });

  it('does not report a deliberate close when Chrome still has the chat after the worker cache loses its binding', async () => {
    const chat = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000072';
    const closed = vi.fn(async () => ({ ok: true }));
    const info = vi.fn();
    const report = vi.fn();
    let tabOpen = true;
    const code = closeQueueCode();
    const api = vm.runInNewContext(`${code}\n({enqueueClose, drainCloses, queued: () => closeOutbox})`, {
      closeOutbox: [], closeOutboxDecision: null, closing: false, token: 'paired', recoveryMonitoring: false,
      cleanConversationId: (id: string) => id, load: async () => undefined,
      persistLive: async () => undefined, scheduleRetry: () => undefined,
      clearRetryIfIdle: () => undefined, conversationStillOpen: () => false,
      CHATGPT_TAB_URLS: ['https://chatgpt.com/*'],
      chrome: { tabs: { query: async () => tabOpen ? [{ id: 2, url: `https://chatgpt.com/c/${chat}` }] : [] } },
      conversationFromUrl: (url: string) => new URL(url).pathname.split('/c/')[1], call: closed,
      console: { info }, publishCompanionDiagnostics: report
    });
    await api.enqueueClose(chat);
    expect(await api.drainCloses()).toMatchObject({ pending: 1 });
    expect(api.queued()).toHaveLength(1);
    expect(closed).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith('close outbox: deferred close; chrome_tab_open');
    expect(report).toHaveBeenCalledTimes(1);
    // A streaming answer can drain the close outbox after every event batch.
    // Rechecking an unchanged open tab must not spam diagnostics or the app log.
    expect(await api.drainCloses()).toMatchObject({ pending: 1 });
    expect(info).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(1);
    // A late true departure must still be reported: the close was deferred,
    // not dropped just because the tab was visible before navigation.
    tabOpen = false;
    expect(await api.drainCloses()).toMatchObject({ pending: 0 });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('keeps the close queued if Chrome cannot provide the tab list', async () => {
    const chat = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000073';
    const closed = vi.fn(async () => ({ ok: true }));
    const info = vi.fn();
    const code = closeQueueCode();
    const api = vm.runInNewContext(`${code}\n({enqueueClose, drainCloses, queued: () => closeOutbox})`, {
      closeOutbox: [], closeOutboxDecision: null, closing: false, token: 'paired', recoveryMonitoring: false,
      cleanConversationId: (id: string) => id, load: async () => undefined,
      persistLive: async () => undefined, scheduleRetry: () => undefined,
      clearRetryIfIdle: () => undefined, conversationStillOpen: () => false,
      CHATGPT_TAB_URLS: ['https://chatgpt.com/*'],
      chrome: { tabs: { query: async () => { throw new Error('Chrome restarting'); } } },
      conversationFromUrl: () => null, call: closed, console: { info }
    });
    await api.enqueueClose(chat);
    expect(await api.drainCloses()).toMatchObject({ pending: 1 });
    expect(api.queued()).toHaveLength(1);
    expect(closed).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith('close outbox: deferred close; chrome_inventory_unavailable');
  });

  it('reports one diagnostic per changed reason for the same pending close', async () => {
    const chat = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000074';
    const info = vi.fn(), report = vi.fn(), close = vi.fn(async () => ({ ok: true }));
    let browser = 'open';
    const api = vm.runInNewContext(`${closeQueueCode()}\n({enqueueClose, drainCloses})`, {
      closeOutbox: [], closeOutboxDecision: null, closing: false, token: 'paired', recoveryMonitoring: false,
      cleanConversationId: (id: string) => id, load: async () => undefined,
      persistLive: async () => undefined, scheduleRetry: () => undefined,
      clearRetryIfIdle: () => undefined, conversationStillOpen: () => false,
      CHATGPT_TAB_URLS: ['https://chatgpt.com/*'],
      chrome: { tabs: { query: async () => {
        if (browser === 'error') throw Error('Chrome restarting');
        return browser === 'open' ? [{ url: `https://chatgpt.com/c/${chat}` }] : [];
      } } },
      conversationFromUrl: (url: string) => new URL(url).pathname.split('/c/')[1],
      call: close, console: { info }, publishCompanionDiagnostics: report
    });
    await api.enqueueClose(chat);
    await api.drainCloses();
    await api.drainCloses();
    expect(report).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledTimes(1);

    browser = 'error';
    await api.drainCloses();
    await api.drainCloses();
    expect(report).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenNthCalledWith(2, 'close outbox: deferred close; chrome_inventory_unavailable');

    browser = 'open';
    await api.drainCloses();
    await api.drainCloses();
    expect(report).toHaveBeenCalledTimes(3);
    expect(info).toHaveBeenNthCalledWith(3, 'close outbox: deferred close; chrome_tab_open');

    browser = 'gone';
    expect(await api.drainCloses()).toMatchObject({ pending: 0 });
    expect(close).toHaveBeenCalledTimes(1);
  });

  const id = (n: number) => `aaaaaaaa-bbbb-4ccc-8ddd-${String(n).padStart(12, '0')}`;
  it.each(['same-worker', 'restart', 'early-event', 'rejected', 'replacement', 'navigation', 'retry-close', 'duplicate', 'manual-after-reopen'])(
    'preserves the proven origin of a pruned tab close: %s', async scenario => {
      const conversationId = id(71);
      const tab = { id: 71, windowId: 7, url: `https://chatgpt.com/c/${conversationId}`, active: false };
      const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
      const session = new FakeStorageArea();
      let exists = true, prune = true, closeOnline = !['retry-close', 'manual-after-reopen'].includes(scenario);
      const closes: Array<{ conversationId: string; manual: boolean }> = [];
      const options = { local, session,
        fetch: async (input: string, init: Record<string, unknown> = {}) => {
          const route = new URL(input).pathname;
          if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
          if (route === '/closed') {
            closes.push(JSON.parse(String(init.body)));
            return response(closeOnline ? 200 : 503, {});
          }
          return response(200, { ok: true, repairs: [], managedConversations: [conversationId],
            closableConversations: prune ? [conversationId] : [] });
        },
        tabsQuery: async () => exists ? [tab] : [],
        tabsGet: async () => { if (!exists) throw Error('Tab gone'); return tab; },
        tabsSendMessage: async () => ({ safe: true, conversationId, navigationEpoch: 0 })
      };
      let worker = loadWorker(options);
      await worker.send({ type: 'bind', conversationId }, 71);
      worker.tabsRemove.mockImplementation(async () => {
        if (scenario === 'rejected') throw Error('Removal refused');
        exists = false;
        if (scenario === 'early-event') await worker.closeTab(71);
      });
      await worker.fireAlarm();
      expect(worker.tabsRemove).toHaveBeenCalledWith(71);
      prune = false;
      if (scenario === 'restart') worker = loadWorker(options);
      if (scenario === 'replacement') {
        exists = true;
        await worker.registerTab(71, 'replacement-document');
        await worker.send({ type: 'bind', conversationId }, 71, 'replacement-document');
      }
      if (scenario === 'navigation') {
        exists = true;
        await worker.send({ type: 'bind', conversationId, navigationEpoch: 1 }, 71);
      }
      if (scenario === 'duplicate') await worker.send({ type: 'bind', conversationId }, 72);
      if (scenario !== 'early-event') { exists = false; await worker.closeTab(71); }
      if (scenario === 'duplicate') {
        expect(closes).toEqual([]);
        await worker.closeTab(72); // The user's last remaining copy still owns the departure.
      }
      await vi.waitFor(() => expect(closes.length).toBeGreaterThan(0));
      const manual = ['rejected', 'replacement', 'navigation', 'duplicate'].includes(scenario);
      expect(closes[0]).toEqual({ conversationId, manual });
      if (scenario === 'manual-after-reopen') {
        exists = true;
        await worker.send({ type: 'bind', conversationId }, 72);
        closeOnline = true;
        exists = false;
        await worker.closeTab(72);
        await vi.waitFor(() => expect(closes.at(-1)).toEqual({ conversationId, manual: true }));
      }
      if (scenario === 'retry-close') {
        closeOnline = true;
        worker = loadWorker(options);
        await worker.fireAlarm();
        expect(closes.at(-1)).toEqual({ conversationId, manual: false });
        expect(session.data.closeOutbox).toEqual([]);
      }
      expect(worker.tabsCreate).not.toHaveBeenCalled();
    });

  async function budget(options: { safe?: (tab: number) => boolean; changed?: number; keep?: number; recent?: number; protectDuplicate?: boolean; reverseActivity?: boolean; retired?: boolean; idle?: boolean; ordinary?: number; pinned?: number } = {}) {
    const tabs = [1, 2, 3, 4, 5, 6].map(n => ({ id: n, windowId: n === 5 ? 9 : 7, url: `https://chatgpt.com/c/${id(n === 4 ? 3 : n)}`, active: n === 5, pinned: n === options.pinned, lastAccessed: n === options.recent ? Date.now() : 0 }));
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
      session: new FakeStorageArea({ tabDocuments: Object.fromEntries(tabs.map(tab => [tab.id, `doc-${tab.id}`])), tabEpochs: Object.fromEntries(tabs.map(tab => [tab.id, 0])) }),
      fetch: async input => response(200, new URL(input).pathname === '/hello' ? { app: 'chat-on-steroids', paired: true } : {
        ok: true, repairs: [], tabsToKeepOpen: options.keep ?? 2, retiredConversations: options.retired ? [id(2), id(5)] : [],
        workerConversations: [1, 2, 3, 5].filter(n => n !== options.ordinary).map(id), sleepingWorkerConversations: [2, 3, 5].map(id),
        conversationActivityAt: Object.fromEntries([1, 2, 3, 5].map(n => [id(n), (options.reverseActivity ? 10 - n : n) * 1000])),
        managedConversations: [1, 2, 3, 5].map(id), nonDiscardableConversations: [id(1), ...(options.protectDuplicate ? [id(3)] : [])], closableConversations: options.idle ? [2, 3, 5].map(id) : []
      }),
      tabsQuery: async () => tabs,
      windowsGet: async () => ({ focused: true }),
      tabsGet: async n => ({ ...tabs.find(tab => tab.id === n)!, ...(n === options.changed ? { url: `https://chatgpt.com/c/${id(99)}` } : {}) }),
      tabsSendMessage: async n => ({ safe: options.safe?.(n) ?? true, navigationEpoch: 0, conversationId: tabs.find(tab => tab.id === n)!.url.split('/c/')[1] })
    });
    await worker.fireAlarm();
    return worker;
  }
  it('retains sleeping chats regardless of broker capacity and removes only an exact idle duplicate', async () => {
    const worker = await budget();
    expect(worker.tabsRemove.mock.calls.map(call => call[0])).toEqual([4]);
    expect(worker.tabsRemove).not.toHaveBeenCalledWith(1); // live app work
    expect(worker.tabsRemove).not.toHaveBeenCalledWith(6); // unrelated manual chat
  });
  it('preserves a user-pinned duplicate while still retiring an unpinned terminal worker', async () => {
    const worker = await budget({ pinned: 4, retired: true });
    expect(worker.tabsRemove.mock.calls.map(call => call[0])).toEqual([2, 5]);
  });
  it('retires explicitly terminal workers while preserving drafts and live work', async () => {
    const worker = await budget({ keep: 20, retired: true, safe: n => n !== 5 });
    expect(worker.tabsRemove.mock.calls.map(call => call[0])).toEqual([4, 2]);
    expect(worker.tabsRemove).not.toHaveBeenCalledWith(5);
    expect(worker.tabsRemove).not.toHaveBeenCalledWith(1);
  });
  it('keeps idle conversations below the pool limit while removing an idle duplicate', async () => {
    const worker = await budget({ keep: 20 });
    expect(worker.tabsRemove.mock.calls.map(call => call[0])).toEqual([4]);
  });
  it('keeps waiting prime and helper tabs as well as reusable worker tabs', async () => {
    const worker = await budget({ ordinary: 1 });
    expect(worker.tabsRemove.mock.calls.map(call => call[0])).toEqual([4]);
  });
  it('releases idle pages independently of worker capacity while keeping the selected page', async () => {
    const worker = await budget({ keep: 20, idle: true });
    expect(worker.tabsRemove.mock.calls.map(call => call[0])).toEqual([4, 2, 3]);
  });
  it('does not use tab selection as model activity', async () => {
    const worker = await budget({ recent: 5 });
    expect(worker.tabsRemove.mock.calls.map(call => call[0])).toEqual([4]);
  });
  it('never removes copies of a protected active conversation', async () => {
    const worker = await budget({ protectDuplicate: true, retired: true });
    expect(worker.tabsRemove.mock.calls.map(call => call[0]).sort()).toEqual([2, 5]);
  });
  it('orders terminal retirement by work time without evicting other waiting chats', async () => {
    const worker = await budget({ reverseActivity: true, recent: 5, retired: true });
    expect(worker.tabsRemove.mock.calls.map(call => call[0])).toEqual([4, 5, 2]);
  });
  it('retains drafts/unreadable pages and refuses a navigated candidate', async () => {
    const worker = await budget({ safe: n => n !== 3 && n !== 4, changed: 5, retired: true });
    expect(worker.tabsRemove.mock.calls.map(call => call[0])).toEqual([2]);
  });

  describe('opt-in idle page closer (#2303)', () => {
    const MIN = 60_000;
    /** Tabs 1-6 each show one chat of the user's. The app grants all of them; the browser decides what really closes. */
    async function idleClose(seen: { active?: number; pinned?: number; draft?: number; accessedMinutesAgo: Record<number, number>; listed?: number[] }) {
      const tabs = [1, 2, 3, 4, 5, 6].map(n => ({ id: n, windowId: 7, url: `https://chatgpt.com/c/${id(n)}`, active: n === seen.active,
        pinned: n === seen.pinned, lastAccessed: Date.now() - (seen.accessedMinutesAgo[n] ?? 600) * MIN }));
      const granted = [1, 2, 3, 4, 5, 6].map(id);
      const listed = (seen.listed ?? [1, 2, 3, 4, 5, 6]).map(id);
      const worker = loadWorker({
        local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
        session: new FakeStorageArea({ tabDocuments: Object.fromEntries(tabs.map(tab => [tab.id, `doc-${tab.id}`])), tabEpochs: Object.fromEntries(tabs.map(tab => [tab.id, 0])) }),
        fetch: async input => response(200, new URL(input).pathname === '/hello' ? { app: 'chat-on-steroids', paired: true } : {
          ok: true, repairs: [], idleCloseAfterMs: 5 * MIN, userIdleCloseAfterMs: 30 * MIN, userIdleConversations: listed,
          managedConversations: [], nonDiscardableConversations: [], closableConversations: granted
        }),
        tabsQuery: async () => tabs,
        windowsGet: async () => ({ focused: true }),
        tabsGet: async n => tabs.find(tab => tab.id === n)!,
        tabsSendMessage: async n => ({ safe: n !== seen.draft, navigationEpoch: 0, conversationId: tabs.find(tab => tab.id === n)!.url.split('/c/')[1] })
      });
      await worker.fireAlarm();
      return worker.tabsRemove.mock.calls.map(call => call[0]).sort();
    }

    it('closes a granted page nobody looked at for the chosen time', async () => {
      expect(await idleClose({ accessedMinutesAgo: {} })).toEqual([1, 2, 3, 4, 5, 6]);
    });
    it('keeps the page the person is looking at', async () => {
      expect(await idleClose({ active: 3, accessedMinutesAgo: {} })).toEqual([1, 2, 4, 5, 6]);
    });
    it('keeps a page the person read within the chosen time, not only within five minutes', async () => {
      expect(await idleClose({ accessedMinutesAgo: { 2: 10, 4: 29 } })).toEqual([1, 3, 5, 6]);
    });
    it('keeps a pinned tab, and a page with an unsent draft or a generation the page itself reports', async () => {
      expect(await idleClose({ pinned: 2, draft: 5, accessedMinutesAgo: {} })).toEqual([1, 3, 4, 6]);
    });
    it('applies the longer read veto only to the chats the app listed as idle ones, keeping five minutes for the rest', async () => {
      expect(await idleClose({ accessedMinutesAgo: { 2: 10, 4: 10 }, listed: [2] })).toEqual([1, 3, 4, 5, 6]);
    });
  });
});

describe('worker settings authority', () => {
  const paired = { port: 8765, token: 'paired-token' };
  const CHAT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  it('authorizes Stop through the real runtime dispatcher and rejects a retired document', async () => {
    const posted: string[] = [];
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(),
      tabsGet: async () => ({ id: 42, url: `https://chatgpt.com/c/${CHAT}` }),
      fetch: async input => {
        const route = new URL(input).pathname;
        if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        posted.push(route);
        return response(200, { ok: true, command: { type: 'stop', conversationId: CHAT, turnId: 'live-turn' } });
      }
    });
    await worker.registerTab(42);
    const command = { id: '1111111111111111', client: 'page-owner', conversationId: CHAT, turnId: 'live-turn' };
    expect(await worker.send({ type: 'stop_redeem', ...command }, 42)).toMatchObject({ ok: true, command: { type: 'stop' } });
    expect(await worker.send({ type: 'stop_ack', status: 'sent', ...command }, 42)).toMatchObject({ ok: true });
    expect(posted).toContain('/commands/redeem');
    await worker.registerTab(42, 'replacement-document');
    const before = posted.filter(route => route === '/commands/redeem').length;
    expect(await worker.send({ type: 'stop_redeem', ...command }, 42, 'document-42-0')).toMatchObject({ ok: false, error: 'stale_document' });
    expect(posted.filter(route => route === '/commands/redeem')).toHaveLength(before);
  });

  it('forwards auto-compaction writes with the source tab conversation so the app can reject worker authority', async () => {
    const posted: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/settings' && init.method === 'POST') {
        posted.push(JSON.parse(String(init.body || '{}')));
        return response(409, { error: 'worker_compaction_disabled' });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.registerTab(42);
    await worker.send({ type: 'bind', conversationId: CHAT }, 42);

    const reply = await worker.send({ type: 'settings_set', conversationId: CHAT, autoCompact: false }, 42);
    expect(reply).toMatchObject({ ok: false, status: 409, data: { error: 'worker_compaction_disabled' } });
    expect(posted).toEqual([{ autoCompact: false, conversationId: CHAT }]);
  });

  it('forwards compaction ticket, safe source loss, a deferred automatic attempt, and both irreversible dispatch checkpoints', async () => {
    const posted: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/compact' && init.method === 'POST') {
        posted.push(JSON.parse(String(init.body || '{}')));
        return response(200, { ok: true });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
      tabsGet: async () => ({ id: 44, url: `https://chatgpt.com/c/${CHAT}` }) });
    await worker.registerTab(44);
    await worker.send({ type: 'bind', conversationId: CHAT }, 44);
    const token = '0123456789abcdef0123456789abcdef';

    await worker.send({ type: 'compact', conversationId: CHAT, ticket: true, automatic: true }, 44);
    const sourceError = 'The browser could not insert the handoff request (native_edit_rejected).';
    await worker.send({ type: 'compact', conversationId: CHAT, token, sourceLost: true, sourceError }, 44);
    const deferredError = 'ChatGPT has not confirmed receiving the latest tool results. Nothing was compacted.';
    await worker.send({ type: 'compact', conversationId: CHAT, token, sourceDeferred: true, sourceError: deferredError, sourceErrorCode: 'results-unconfirmed' }, 44);
    await worker.send({ type: 'compact', conversationId: CHAT, token, sourceDispatch: true }, 44);
    await worker.send({ type: 'compact', conversationId: CHAT, token, destinationDispatch: true }, 44);

    expect(posted).toEqual([
      expect.objectContaining({ conversationId: CHAT, ticket: true, automatic: true }),
      expect.objectContaining({ conversationId: CHAT, token, sourceLost: true, sourceError }),
      // Why it stopped, as a code the app counts (2026-11-03), not only the translated sentence.
      expect.objectContaining({ conversationId: CHAT, token, sourceDeferred: true, sourceError: deferredError, sourceErrorCode: 'results-unconfirmed' }),
      expect.objectContaining({ conversationId: CHAT, token, sourceDispatch: true }),
      expect.objectContaining({ conversationId: CHAT, token, destinationDispatch: true })
    ]);
  });

  it('carries destinationLost, and still refuses anything not on the checkpoint list', async () => {
    const posted: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/compact' && init.method === 'POST') {
        posted.push(JSON.parse(String(init.body || '{}')));
        return response(200, { ok: true });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
      tabsGet: async () => ({ id: 44, url: `https://chatgpt.com/c/${CHAT}` }) });
    await worker.registerTab(44);
    await worker.send({ type: 'bind', conversationId: CHAT }, 44);
    const token = '0123456789abcdef0123456789abcdef';

    // The page sends this and the app acts on it — it retires the lease and re-offers the brief
    // to a fresh chat at once instead of waiting the lease out. The relay used to drop it.
    await worker.send({ type: 'compact', conversationId: CHAT, token, destinationLost: true }, 44);
    // A field nobody named must not ride along on a valid token.
    await worker.send({ type: 'compact', conversationId: CHAT, token, sourceLost: true, invented: true }, 44);
    // And a checkpoint without its token says nothing about any transaction.
    await worker.send({ type: 'compact', conversationId: CHAT, destinationLost: true }, 44);

    expect(posted).toHaveLength(3);
    expect(posted[0]).toMatchObject({ conversationId: CHAT, token, destinationLost: true });
    expect(posted[1]).toMatchObject({ conversationId: CHAT, token, sourceLost: true });
    expect(posted[1]).not.toHaveProperty('invented');
    expect(posted[2]).not.toHaveProperty('destinationLost');
    expect(posted[2]).not.toHaveProperty('token');
  });

  it('carries the pre-click message with the dispatch and the proof that a click never reached ChatGPT', async () => {
    const posted: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/compact' && init.method === 'POST') {
        posted.push(JSON.parse(String(init.body || '{}')));
        return response(200, { ok: true });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
      tabsGet: async () => ({ id: 44, url: `https://chatgpt.com/c/${CHAT}` }) });
    await worker.registerTab(44);
    await worker.send({ type: 'bind', conversationId: CHAT }, 44);
    const token = '0123456789abcdef0123456789abcdef';

    await worker.send({ type: 'compact', conversationId: CHAT, token, sourceDispatch: true, before: 'm-before' }, 44);
    await worker.send({ type: 'compact', conversationId: CHAT, token, sourceUndelivered: true, newestUserMessage: 'm-before', documentSince: 1_791_650_000_000 }, 44);
    // The document time only qualifies the message it reports; alone it carries nothing.
    await worker.send({ type: 'compact', conversationId: CHAT, token, sourceUndelivered: true, documentSince: 1_791_650_000_000 }, 44);

    expect(posted[0]).toMatchObject({ token, sourceDispatch: true, before: 'm-before' });
    expect(posted[1]).toMatchObject({ token, sourceUndelivered: true, newestUserMessage: 'm-before', documentSince: 1_791_650_000_000 });
    expect(posted[2]).toMatchObject({ token, sourceUndelivered: true });
    expect(posted[2]).not.toHaveProperty('documentSince');
  });

  it.each(['new-chat', 'other-chat', 'pending-navigation'])('checks the current Chrome route for compaction after %s', async scenario => {
    const currentUrl = scenario === 'other-chat' ? 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
      : `https://chatgpt.com/g/g-p-abcdef1234567890abcdef1234567890/c/${CHAT}`;
    const posted: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      if (new URL(input).pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (new URL(input).pathname === '/compact') posted.push(JSON.parse(String(init.body)));
      return response(200, { ok: true });
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
      tabsGet: async () => ({ id: 44, url: currentUrl, ...(scenario === 'pending-navigation' ? { pendingUrl: 'https://chatgpt.com/' } : {}) }) });
    await worker.registerTab(44);
    const reply = await worker.send({ type: 'compact', conversationId: CHAT, ticket: true }, 44, undefined, 'https://chatgpt.com/');
    if (scenario === 'new-chat') {
      expect(reply).toMatchObject({ ok: true });
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({ conversationId: CHAT, project: expect.any(String) });
    } else {
      expect(reply).toMatchObject({ ok: false, error: 'stale_document' });
      expect(posted).toEqual([]);
    }
  });

  /**
   * Which Chrome instance the replacement chat is created in.
   *
   * The user had two Chrome instances open. A chat finished in the background one, Compact &
   * Resume captured its summary, and the app asked the operating system to open chat B — which
   * resolved to the foreground instance, because that is what `chrome.exe <url>` does. The
   * summary was typed into a chat in a browser this extension was not loaded in, nothing ever
   * redeemed the command, and the handoff was left connected to nothing.
   *
   * No argument names a window and no extension can report which instance it is, so the app
   * cannot decide this from outside. It answers the capture request with the successor instead,
   * and the browser that holds chat A creates the tab in chat A's own window.
   */
  /**
   * A successor with nowhere to be placed is still opened.
   *
   * The placement below arranges the new tab beside its predecessor, which needs the home
   * conversation's own tab to decide the window and the index. When that cannot be worked out the
   * opener used to return without opening anything and without saying so, and the app then waited
   * out its redeem deadline and reported "the chat this app opened did not report back in time"
   * about a chat it had never opened.
   *
   * Two ordinary situations reach it, both reported from a live machine on 2026-09-25 with
   * Background chats off: a command from a caller that has no ChatGPT conversation of its own —
   * an unattributed MCP client spawning a worker, where the run starts "by conversation null" —
   * and a home conversation whose tab the user has since closed. In both, no tab appeared at all
   * and the only trace was the timeout twenty seconds later.
   */
  it('opens a successor that names no home conversation instead of silently giving up', async () => {
    let offered = false;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/status') {
        if (offered) return response(200, { ok: true, repairs: [] });
        offered = true;
        // What a worker spawn from an unattributed caller answers with: a command to redeem and
        // no conversation to sit beside.
        return response(200, { ok: true, repairs: [], placement: { id: 'cmd-orphan' } });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.registerTab(41);
    await worker.fireAlarm();

    expect(worker.tabsCreate, 'the command was left to time out with no tab').toHaveBeenCalledTimes(1);
    const created = worker.tabsCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(String(created.url)).toBe('https://chatgpt.com/?clf=cmd-orphan#clf=cmd-orphan');
    // The ordinary current window: no placement was possible, and none is claimed.
    expect(created.windowId).toBeUndefined();
    expect(created.active).toBe(true);
  });

  it('opens the replacement chat in the window of the chat it continues', async () => {
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/compact' && init.method === 'POST') {
        return response(200, { stored: true, commandId: 'cmd-handoff', placement: { id: 'cmd-handoff' } });
      }
      return response(404, {});
    });
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch,
      // Chat A's tab, in the background instance's window, third from the left.
      tabsGet: async () => ({ id: 45, windowId: 9, index: 2, url: `https://chatgpt.com/c/${CHAT}` }) as never
    });
    await worker.registerTab(45);
    await worker.send({ type: 'bind', conversationId: CHAT }, 45);

    await worker.send(
      { type: 'compact', conversationId: CHAT, token: '0123456789abcdef0123456789abcdef', summary: 'the brief' },
      45
    );

    expect(worker.tabsCreate).toHaveBeenCalledTimes(1);
    const created = worker.tabsCreate.mock.calls[0]![0] as Record<string, unknown>;
    // The window is the whole point. The marker is the app's command id and nothing else —
    // redeeming it still requires the pairing token this worker holds.
    expect(created.windowId).toBe(9);
    expect(created.index).toBe(3);
    expect(String(created.url)).toBe('https://chatgpt.com/?clf=cmd-handoff#clf=cmd-handoff');
    // Active in its own window, and its own window only: nothing here focuses that window, so
    // a handoff in the background instance does not yank the user out of the one they are in.
    expect(created.active).toBe(true);
    expect(worker.windowsUpdate).not.toHaveBeenCalled();
  });

  it('reports successor tab creation failure instead of waiting for the command deadline', async () => {
    const acknowledgements: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/compact' && init.method === 'POST') {
        return response(200, { stored: true, commandId: 'cmd-create-failed', placement: { id: 'cmd-create-failed' } });
      }
      if (url.pathname === '/commands/ack') {
        acknowledgements.push(JSON.parse(String(init.body)));
        return response(200, { ok: true, outcome: 'terminal-failure', committed: false });
      }
      return response(404, {});
    });
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch,
      tabsGet: async () => ({ id: 45, windowId: 9, index: 2, url: `https://chatgpt.com/c/${CHAT}` }) as never
    });
    worker.tabsCreate.mockRejectedValueOnce(new Error('Chrome refused tab creation'));
    await worker.registerTab(45);
    await worker.send({ type: 'bind', conversationId: CHAT }, 45);

    await worker.send(
      { type: 'compact', conversationId: CHAT, token: '0123456789abcdef0123456789abcdef', summary: 'the brief' },
      45
    );

    expect(worker.tabsCreate).toHaveBeenCalledTimes(1);
    expect(acknowledgements).toEqual([
      expect.objectContaining({
        id: 'cmd-create-failed',
        status: 'failed',
        error: 'successor_tab_create_failed: Chrome refused tab creation'
      })
    ]);
  });

  it('leaves a successor tab Chrome did create to its page when protecting it fails', async () => {
    const acknowledgements: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/compact' && init.method === 'POST') {
        return response(200, { stored: true, commandId: 'cmd-created', placement: { id: 'cmd-created' } });
      }
      if (url.pathname === '/commands/ack') {
        acknowledgements.push(JSON.parse(String(init.body)));
        return response(200, { ok: true, outcome: 'terminal-failure', committed: false });
      }
      return response(404, {});
    });
    const session = new FakeStorageArea();
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session,
      fetch,
      tabsGet: async () => ({ id: 45, windowId: 9, index: 2, url: `https://chatgpt.com/c/${CHAT}` }) as never
    });
    await worker.registerTab(45);
    await worker.send({ type: 'bind', conversationId: CHAT }, 45);
    // The tab exists and will load its marker; only recording its protection fails.
    worker.tabsCreate.mockImplementationOnce(async () => { session.failNextSets = 1; return { id: 99 }; });

    await worker.send(
      { type: 'compact', conversationId: CHAT, token: '0123456789abcdef0123456789abcdef', summary: 'the brief' },
      45
    ).catch(() => undefined);

    expect(worker.tabsCreate).toHaveBeenCalledTimes(1);
    expect(acknowledgements).not.toContainEqual(expect.objectContaining({ id: 'cmd-created', status: 'failed' }));
  });

  it('reports a missing successor home window instead of waiting for the command deadline', async () => {
    const acknowledgements: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/compact' && init.method === 'POST') {
        return response(200, { stored: true, commandId: 'cmd-window-missing', placement: { id: 'cmd-window-missing' } });
      }
      if (url.pathname === '/commands/ack') {
        acknowledgements.push(JSON.parse(String(init.body)));
        return response(200, { ok: true, outcome: 'terminal-failure', committed: false });
      }
      return response(404, {});
    });
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch,
      tabsGet: async () => ({ id: 45, url: `https://chatgpt.com/c/${CHAT}` })
    });
    await worker.registerTab(45);
    await worker.send({ type: 'bind', conversationId: CHAT }, 45);

    await worker.send(
      { type: 'compact', conversationId: CHAT, token: '0123456789abcdef0123456789abcdef', summary: 'the brief' },
      45
    );

    expect(worker.tabsCreate).not.toHaveBeenCalled();
    expect(acknowledgements).toEqual([
      expect.objectContaining({
        id: 'cmd-window-missing',
        status: 'failed',
        error: 'successor_home_window_missing'
      })
    ]);
  });

  it('reports a successor home tab that disappears after placement is handed out', async () => {
    const acknowledgements: Array<Record<string, unknown>> = [];
    let placementHandedOut = false;
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/compact' && init.method === 'POST') {
        placementHandedOut = true;
        return response(200, { stored: true, commandId: 'cmd-home-gone', placement: { id: 'cmd-home-gone' } });
      }
      if (url.pathname === '/commands/ack') {
        acknowledgements.push(JSON.parse(String(init.body)));
        return response(200, { ok: true, outcome: 'terminal-failure', committed: false });
      }
      return response(404, {});
    });
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch,
      tabsGet: async () => {
        if (placementHandedOut) throw new Error('No tab with id: 45');
        return { id: 45, windowId: 9, index: 2, url: `https://chatgpt.com/c/${CHAT}` } as never;
      }
    });
    await worker.registerTab(45);
    await worker.send({ type: 'bind', conversationId: CHAT }, 45);

    await worker.send(
      { type: 'compact', conversationId: CHAT, token: '0123456789abcdef0123456789abcdef', summary: 'the brief' },
      45
    );

    expect(worker.tabsCreate).not.toHaveBeenCalled();
    expect(acknowledgements).toEqual([
      expect.objectContaining({
        id: 'cmd-home-gone',
        status: 'failed',
        error: 'successor_home_tab_unavailable: No tab with id: 45'
      })
    ]);
  });

  it('leaves a compaction reply that places nothing to the app’s own opener', async () => {
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/compact' && init.method === 'POST') {
        // What an automatic pickup or a restart-restored resume answers with: there is no page
        // in flight to hand the successor to, so the app opened it the way it always did.
        return response(200, { stored: true, commandId: 'cmd-auto', placement: null });
      }
      return response(404, {});
    });
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch,
      tabsGet: async () => ({ id: 46, windowId: 9, index: 0, url: `https://chatgpt.com/c/${CHAT}` }) as never
    });
    await worker.registerTab(46);
    await worker.send({ type: 'bind', conversationId: CHAT }, 46);

    await worker.send(
      { type: 'compact', conversationId: CHAT, token: '0123456789abcdef0123456789abcdef', summary: 'the brief' },
      46
    );

    expect(worker.tabsCreate).not.toHaveBeenCalled();
  });

  it('refuses a settings write that names a different conversation than the source tab owns', async () => {
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      return response(200, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.registerTab(43);
    await worker.send({ type: 'bind', conversationId: CHAT }, 43);
    const other = '11111111-2222-4333-8444-555555555555';

    expect(await worker.send({ type: 'settings_set', conversationId: other, autoCompact: true }, 43)).toMatchObject({
      ok: false,
      error: 'stale_conversation'
    });
    expect(fetch.mock.calls.some(([input]) => new URL(String(input)).pathname === '/settings')).toBe(false);
  });

  /**
   * The half of this route that no test covered: the replacement chat's own checkpoints.
   *
   * Every case above sends `conversationId` alongside the token, because every one of them is
   * the *source* chat — a conversation that exists. The destination is the opposite by
   * construction: content.js asks for its permit from a page opened at `/?clf=<id>`, before
   * ChatGPT has assigned anything, so it sends a token and a flag and no conversation id at
   * all. Nothing here ever exercised that shape, and it is the shape the whole handoff depends
   * on: refuse it and the page clears its composer and stops, with no ack and no log line
   * anywhere — which is exactly what a stuck handoff looks like from the outside.
   */
  /**
   * The replacement chat asks for its permit while ChatGPT is still loading.
   *
   * Measured in the browser on 2026-09-10: the tab redeemed at 04:39:55.218 and got the whole
   * 48,975-character brief, then asked for `destinationAttempt` at 04:39:58.262 — three seconds
   * into a freshly opened ChatGPT, which is still `loading`. The worker refused it as a stale
   * document without ever calling the app, content.js read that as a denied permit, cleared the
   * composer and returned without an ack. The app then waited out its whole deadline and gave up
   * with "the chat this app opened did not report back in time", and nothing anywhere said why.
   *
   * The loading/pendingUrl guard is for a tab navigating *away* from what the message names. A
   * checkpoint that names no conversation, from a document the worker still owns, is the
   * opposite case: there is nothing to navigate away from yet.
   */
  it.each(['loading', 'pending'])('forwards a replacement chat permit while the tab is still %s', async state => {
    const posted: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/compact' && init.method === 'POST') {
        posted.push(JSON.parse(String(init.body || '{}')));
        return response(200, { allowed: true });
      }
      return response(404, {});
    });
    const tab = state === 'loading'
      ? { id: 47, url: 'https://chatgpt.com/?clf=cmd-successor', status: 'loading' }
      : { id: 47, url: 'https://chatgpt.com/?clf=cmd-successor', pendingUrl: 'https://chatgpt.com/?clf=cmd-successor' };
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
      tabsGet: async () => tab });
    await worker.registerTab(47);
    const token = '0123456789abcdef0123456789abcdef';

    const commandId = 'cmd-successor', client = 'run-successor-document';
    const reply = await worker.send({ type: 'compact', token, commandId, client, destinationAttempt: true }, 47);

    expect(reply).not.toMatchObject({ error: 'stale_document' });
    expect(posted).toEqual([expect.objectContaining({ token, commandId, client, destinationAttempt: true })]);
  });

  it('forwards the destination checkpoints a replacement chat sends, which name no conversation', async () => {
    const posted: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/compact' && init.method === 'POST') {
        posted.push(JSON.parse(String(init.body || '{}')));
        return response(200, { allowed: true });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
      tabsGet: async () => ({ id: 46, url: 'https://chatgpt.com/?clf=cmd-successor' }) });
    await worker.registerTab(46);
    const token = '0123456789abcdef0123456789abcdef';

    const commandId = 'cmd-successor', client = 'run-successor-document';
    await worker.send({ type: 'compact', token, commandId, client, destinationAttempt: true }, 46);
    await worker.send({ type: 'compact', token, commandId, client, destinationDispatch: true }, 46);
    await worker.send({ type: 'compact', token, commandId, client, destinationLost: true }, 46);

    expect(posted).toEqual([
      expect.objectContaining({ token, commandId, client, destinationAttempt: true }),
      expect.objectContaining({ token, commandId, client, destinationDispatch: true }),
      expect.objectContaining({ token, commandId, client, destinationLost: true })
    ]);
  });

  it.each(['conversation', 'pending-conversation', 'pending-foreign'])('refuses a replacement permit on a %s route', async state => {
    const fetch = vi.fn(async (input: string) => new URL(input).pathname === '/hello'
      ? response(200, { app: 'chat-on-steroids', paired: true }) : response(200, { allowed: true }));
    const home = 'https://chatgpt.com/?clf=cmd-successor';
    const chat = `https://chatgpt.com/c/${CHAT}`;
    const tab = { id: 48, url: state === 'conversation' ? chat : home,
      ...(state === 'pending-conversation' ? { pendingUrl: chat } : {}),
      ...(state === 'pending-foreign' ? { pendingUrl: 'https://example.com/' } : {}) };
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
      tabsGet: async () => tab });
    await worker.registerTab(48);
    expect(await worker.send({ type: 'compact', token: '0123456789abcdef0123456789abcdef',
      commandId: 'cmd-successor', client: 'run-successor-document', destinationAttempt: true }, 48))
      .toMatchObject({ ok: false, error: 'stale_document' });
    expect(fetch.mock.calls.some(([input]) => new URL(input).pathname === '/compact')).toBe(false);
  });


  /**
   * The mode a goal was written in, which the app turns into a durable per-chat switch.
   *
   * Both halves matter. It has to cross — a goal written with "add specific loop" that arrives
   * without its mode is answered by the standing switch, which is how an unattended run meant
   * to be endless stopped at its second turn. And only these two words may cross, because what
   * arrives here is written to disk and then decides whether a run is allowed to end at all.
   */
  it('passes the goal mode through, and only ever the two words that are modes', async () => {
    const posted: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/goal/objective') {
        posted.push(JSON.parse(String(init.body || '{}')));
        return response(200, { objective: 'build the sandbox', enabled: true, mode: 'loop' });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
    await worker.registerTab(44);
    await worker.send({ type: 'bind', conversationId: CHAT }, 44);

    const looped = await worker.send(
      { type: 'goal_objective', conversationId: CHAT, text: 'build the sandbox', mode: 'loop' },
      44
    );
    expect(looped).toMatchObject({ ok: true, data: { enabled: true, mode: 'loop' } });
    expect(posted.at(-1)).toEqual({ conversationId: CHAT, text: 'build the sandbox', mode: 'loop' });

    // Anything else is absent rather than forwarded, which leaves the standing switch deciding
    // exactly as it did before the two buttons existed — a state the app already handles.
    await worker.send({ type: 'goal_objective', conversationId: CHAT, text: 'build the sandbox', mode: 'endless' }, 44);
    expect(posted.at(-1)).toEqual({ conversationId: CHAT, text: 'build the sandbox' });

    await worker.send({ type: 'goal_objective', conversationId: CHAT, text: 'build the sandbox' }, 44);
    expect(posted.at(-1)).toEqual({ conversationId: CHAT, text: 'build the sandbox' });
  });
});

// ------------------------------------------------------------ command delivery

/**
 * The half of delivery that lives in the browser.
 *
 * The app opens the marked chat itself, so what is tested here is what the extension
 * does with a marker once a page has it, and the recovery path for commands the app
 * could not open — which is the only thing that runs while no ChatGPT page exists.
 */
describe('extension command delivery', () => {
  const paired = { port: 8765, token: 'paired-token' };

  it('redeems only the command id the page was opened for', async () => {
    const local = new FakeStorageArea(paired);
    const session = new FakeStorageArea();
    const bodies: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/commands/redeem') {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        if (body.id !== 'cmd-1') return response(404, { error: 'gone' });
        return response(200, { command: { id: 'cmd-1', kind: 'open-chat', text: 'do the thing', agent: null } });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });

    const mine = await worker.send({ type: 'redeem', id: 'cmd-1', client: 'page-1' });
    expect(mine).toMatchObject({ ok: true, command: { id: 'cmd-1', text: 'do the thing' } });

    // A marker for a command that has been cancelled, superseded or already sent gets
    // nothing, so a stale URL in history types nothing into a chat.
    const stale = await worker.send({ type: 'redeem', id: 'cmd-gone', client: 'page-1' });
    expect(stale).toMatchObject({ ok: true, command: null, gone: true });
    // The page identifies itself, because a command belongs to one page: a second tab on
    // the same marker is a different claimant and the app refuses it.
    expect(bodies).toEqual([
      { id: 'cmd-1', client: 'page-1' },
      { id: 'cmd-gone', client: 'page-1' }
    ]);
  });

  it('never redeems a command this browser already delivered', async () => {
    const local = new FakeStorageArea(paired);
    const session = new FakeStorageArea({ settled: ['cmd-done'] });
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      return response(200, { command: { id: 'cmd-done', text: 'again?' } });
    });
    const worker = loadWorker({ local, session, fetch });

    expect(await worker.send({ type: 'redeem', id: 'cmd-done' })).toMatchObject({ ok: true, command: null });
    expect(fetch.mock.calls.some(([input]) => String(input).includes('/commands/redeem'))).toBe(false);
  });

  /**
   * The extension does not go looking for work, and cannot open a chat of its own accord.
   *
   * This replaces the whole recovery-alarm path. A command used to be a thing the browser
   * fetched: a half-minute `chrome.alarms` tick pulled `GET /commands`, opened a marked tab
   * per unopened command, and persisted an `opened` list so a restarted service worker would
   * not open a second chat for the same job. Every part of that could act on a run the app
   * had already finished with, and every part of it was a clock. The app opens the chat now,
   * in the same transaction that creates the command, so the extension has nothing to poll
   * and nothing to remember. The only alarm now is a delivery retry for observations and
   * close notices already accepted into durable session storage; it never discovers work
   * and never opens a tab.
   */
  it('opens no tabs and holds no alarm of its own', async () => {
    const local = new FakeStorageArea(paired);
    const session = new FakeStorageArea();
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });

    // Starting up is not a reason to open anything, and neither is asking how things are.
    await worker.send({ type: 'status' });
    expect(worker.tabsCreate).not.toHaveBeenCalled();
    expect(worker.tabsUpdate).not.toHaveBeenCalled();
    expect(session.data.opened).toBeUndefined();

    // There is no listing route left to ask, so nothing here ever asks for one.
    expect(fetch.mock.calls.every(([input]) => new URL(String(input)).pathname !== '/commands')).toBe(true);
    expect(backgroundSource).toContain("const RETRY_ALARM = 'clf-bridge-drain'");
    expect(backgroundSource).not.toContain("call('/commands'");
  });

  it('re-injects the recorder into already-open ChatGPT tabs after an extension reload', async () => {
    const local = new FakeStorageArea(paired);
    const session = new FakeStorageArea();
    const worker = loadWorker({ local, session });
    worker.tabsQuery.mockResolvedValueOnce([{ id: 41 }, { id: 42 }]);

    await worker.installed('update');

    expect(worker.tabsQuery).toHaveBeenCalledWith({
      url: ['https://chatgpt.com/*', 'https://chat.openai.com/*']
    });
    expect(worker.scriptingExecuteScript.mock.calls).toEqual([
      [{ target: { tabId: 41 }, files: ['i18n.js'] }],
      [{ target: { tabId: 41 }, files: ['chatgpt-dom.js'] }],
      // The app's colors before content.js, as the manifest loads them (CodeRabbit on #2038).
      [{ target: { tabId: 41 }, files: ['app-palette.js'] }],
      [{ target: { tabId: 41 }, world: 'MAIN', files: ['usage.js', 'fiber.js'] }],
      [{ target: { tabId: 41 }, files: ['content.js'] }],
      [{ target: { tabId: 42 }, files: ['i18n.js'] }],
      [{ target: { tabId: 42 }, files: ['chatgpt-dom.js'] }],
      // The app's colors before content.js, as the manifest loads them (CodeRabbit on #2038).
      [{ target: { tabId: 42 }, files: ['app-palette.js'] }],
      [{ target: { tabId: 42 }, world: 'MAIN', files: ['usage.js', 'fiber.js'] }],
      [{ target: { tabId: 42 }, files: ['content.js'] }]
    ]);
    expect(worker.scriptingInsertCSS.mock.calls).toEqual([
      [{ target: { tabId: 41 }, files: ['overlay.css'] }],
      [{ target: { tabId: 42 }, files: ['overlay.css'] }]
    ]);
  });

  it.each(['healthy', 'missing', 'loading', 'discarded', 'frozen', 'navigated'] as const)(
    'repairs missing recorders through maintenance without opening or reloading (%s)', async scenario => {
      const chat = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const fetch = vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/status') return response(200, { ok: true, repairs: [], commandIds: [] });
        return response(404, {});
      });
      const tab = { id: 41, url: `https://chatgpt.com/c/${chat}`,
        ...(scenario === 'loading' ? { status: 'loading' } : {}),
        ...(scenario === 'discarded' ? { discarded: true } : {}),
        ...(scenario === 'frozen' ? { frozen: true } : {}) };
      const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch,
        tabsQuery: async () => [tab],
        tabsGet: async () => scenario === 'navigated' ? { id: 41, url: 'https://example.com/' } : tab });
      if (scenario === 'healthy') worker.tabsSendMessage.mockResolvedValue({ ok: true, recorderVersion: 22 });
      // Startup restoration is a separate path; exercise the later maintenance pass.
      await worker.installed('update');
      worker.scriptingExecuteScript.mockClear();
      worker.scriptingInsertCSS.mockClear();
      await worker.fireAlarm();
      if (scenario === 'healthy' || scenario === 'missing') {
        await vi.waitFor(() => expect(worker.scriptingExecuteScript).toHaveBeenCalledWith({
          target: { tabId: 41 }, world: 'MAIN', files: ['usage.js', 'fiber.js']
        }));
        if (scenario === 'missing') await vi.waitFor(() => expect(worker.scriptingInsertCSS).toHaveBeenCalled());
      } else expect(worker.scriptingExecuteScript).not.toHaveBeenCalled();
      const calls = worker.scriptingExecuteScript.mock.calls.length;
      await worker.fireAlarm();
      expect(worker.scriptingExecuteScript).toHaveBeenCalledTimes(calls);
      expect(worker.tabsCreate).not.toHaveBeenCalled();
      expect(worker.tabsReload).not.toHaveBeenCalled();
    });

  it.each(['live', 'retired', 'expired', 'foreign-chat', 'unknown-policy'] as const)(
    'keeps command tab custody through conversation promotion and MV3 restoration (%s)', async scenario => {
      const CHAT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      let commandIds: string[] | undefined = scenario === 'unknown-policy' ? undefined : ['cmd-handoff'];
      const fetch = vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (url.pathname === '/status') return response(200, { ok: true, repairs: [], commandIds });
        return response(404, {});
      });
      const session = new FakeStorageArea({ discardProtectedTabs: { '71': {
        commandId: 'cmd-handoff', at: Date.now() - (scenario === 'expired' ? 31 * 60_000 : 0),
        conversationId: scenario === 'foreign-chat' ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : null
      } } });
      const worker = loadWorker({ local: new FakeStorageArea(paired), session, fetch });
      await worker.createTab({ id: 71, url: `https://chatgpt.com/c/${CHAT}`, autoDiscardable: false });
      if (scenario === 'retired') commandIds = [];
      await worker.fireAlarm();
      const releases = () => worker.tabsUpdate.mock.calls.filter(call =>
        (call[1] as { autoDiscardable?: boolean })?.autoDiscardable === true);
      expect(releases()).toHaveLength(scenario === 'live' ? 0 : 1);
      if (scenario === 'live') {
        expect(session.data.discardProtectedTabs).toMatchObject({ '71': { commandId: 'cmd-handoff', conversationId: CHAT } });
        commandIds = [];
        await worker.fireAlarm();
        expect(releases()).toEqual([[71, { autoDiscardable: true }]]);
      }
    });

  it('keeps a live recorder but revalidates the idempotent MAIN-world Fiber helper', async () => {
    const local = new FakeStorageArea(paired);
    const session = new FakeStorageArea();
    const worker = loadWorker({ local, session });
    worker.tabsQuery.mockResolvedValueOnce([{ id: 41 }]);
    worker.tabsSendMessage.mockResolvedValueOnce({ ok: true, recorderVersion: 22 });

    await worker.installed('update');

    expect(worker.tabsSendMessage).toHaveBeenCalledWith(41, { type: 'clf-recorder-ping' }, undefined);
    expect(worker.scriptingExecuteScript.mock.calls).toEqual([
      [{ target: { tabId: 41 }, world: 'MAIN', files: ['usage.js', 'fiber.js'] }]
    ]);
    expect(worker.scriptingInsertCSS).not.toHaveBeenCalled();
  });

  it('repairs the matching recorder and helper together for the requesting document only', async () => {
    const local = new FakeStorageArea(paired);
    const session = new FakeStorageArea();
    const worker = loadWorker({ local, session });

    const repaired = await worker.send({ type: 'repair_fiber' }, 73);

    expect(repaired).toMatchObject({ ok: true });
    const target = { tabId: 73, documentIds: ['document-73-0'] };
    expect(worker.scriptingExecuteScript.mock.calls).toEqual([
      [{ target, files: ['i18n.js'] }],
      [{ target, files: ['chatgpt-dom.js'] }],
      [{ target, files: ['app-palette.js'] }],
      [{ target, world: 'MAIN', files: ['usage.js', 'fiber.js'] }],
      [{ target, files: ['content.js'] }]
    ]);
    expect(worker.scriptingInsertCSS).toHaveBeenCalledWith({ target, files: ['overlay.css'] });
    expect(worker.tabsReload).not.toHaveBeenCalled();
    expect(worker.tabsCreate).not.toHaveBeenCalled();

    await worker.navigateTab(73, 'https://example.com/left');
    expect(await worker.send({ type: 'repair_fiber' }, 73)).toMatchObject({ ok: false, error: 'tab_closed' });
  });

  it.each([1, 2, 3])('stops paired helper repair when Chrome loses the target during injection %s', async stage => {
    const session = new FakeStorageArea();
    const worker = loadWorker({ local: new FakeStorageArea(paired), session });
    let injections = 0;
    worker.scriptingExecuteScript.mockImplementation(async () => {
      if (++injections === stage) throw new Error('The target document no longer exists');
      return [];
    });
    expect(await worker.send({ type: 'repair_fiber' }, 73)).toMatchObject({ ok: false });
    expect(worker.scriptingExecuteScript).toHaveBeenCalledTimes(stage);
    expect(worker.scriptingInsertCSS).not.toHaveBeenCalled();
    expect(worker.tabsReload).not.toHaveBeenCalled();
    expect(worker.tabsCreate).not.toHaveBeenCalled();
  });

  it('has no way to ask the app for work at all', async () => {
    const local = new FakeStorageArea(paired);
    const session = new FakeStorageArea();
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });

    // The old poll message, from a stale content script that was never reloaded. It is not
    // a route any more, so it is answered as the unknown message it is rather than
    // reopening a path the app has stopped serving.
    const reply = await worker.send({ type: 'poll' });
    expect(reply?.ok).not.toBe(true);
    expect(fetch.mock.calls.every(([input]) => new URL(String(input)).pathname !== '/commands')).toBe(true);
  });

  it('provisions itself silently on the first call and retries with the new token', async () => {
    const local = new FakeStorageArea({ port: 8765 });
    const session = new FakeStorageArea();
    const seen: Array<{ path: string; auth: unknown }> = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      const headers = (init.headers ?? {}) as Record<string, string>;
      seen.push({ path: url.pathname, auth: headers.authorization });
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: false });
      if (url.pathname === '/pair') return response(200, { token: 'fresh-token' });
      if (url.pathname === '/commands/redeem') return response(200, { command: null });
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });

    const status = await worker.send({ type: 'status' });
    expect(status).toMatchObject({ connected: true, paired: true });
    expect(seen.some((call) => call.path === '/pair')).toBe(true);
    expect(local.data.token).toBe('fresh-token');

    await worker.send({ type: 'redeem', id: 'cmd-1', client: 'page-1' });
    expect(seen.find((call) => call.path === '/commands/redeem')?.auth).toBe('Bearer fresh-token');
    // Nothing anywhere asked for a code.
    expect(fetch.mock.calls.some(([, init]) => String((init as any)?.body ?? '').includes('code'))).toBe(false);
  });

  it('pairs on its own after a fresh load, without the popup or a ChatGPT page (#568)', async () => {
    // Remove + Load unpacked gives the extension a new id with empty storage. Nothing but the
    // popup or page traffic used to reach /pair, so the worker sat idle and never connected.
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    const paths: string[] = [];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      paths.push(url.pathname);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, paired: true });
      if (url.pathname === '/pair') return response(200, { token: 'fresh-start-token' });
      return response(200, {});
    });
    loadWorker({ local, session, fetch });
    await vi.waitFor(() => expect(local.data.token).toBe('fresh-start-token'), { timeout: 5_000 });
    expect(paths).toContain('/pair');
  });

  it('does not pair on its own after the user disconnected it', async () => {
    const local = new FakeStorageArea({ port: 8765, disconnected: true });
    const session = new FakeStorageArea();
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', bridge: BRIDGE_PROTOCOL, paired: false });
      if (url.pathname === '/pair') return response(200, { token: 'unwanted-token' });
      return response(200, {});
    });
    loadWorker({ local, session, fetch });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(fetch.mock.calls.some(([input]) => new URL(String(input)).pathname === '/pair')).toBe(false);
    expect(local.data.token).toBeUndefined();
  });

  it('re-provisions once when the app no longer recognises the stored token', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'stale-token' });
    const session = new FakeStorageArea();
    const tokens: Array<unknown> = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      const headers = (init.headers ?? {}) as Record<string, string>;
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/pair') return response(200, { token: 'second-token' });
      if (url.pathname === '/commands/redeem') {
        tokens.push(headers.authorization);
        return headers.authorization === 'Bearer second-token'
          ? response(200, { command: null })
          : response(401, { error: 'unauthorised' });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });

    const result = await worker.send({ type: 'redeem', id: 'cmd-1', client: 'page-1' });
    expect(result.ok).toBe(true);
    expect(tokens).toEqual(['Bearer stale-token', 'Bearer second-token']);
    expect(local.data.token).toBe('second-token');
  });
});

/**
 * Waking a worker happens in the chat that worker already has.
 *
 * The app cannot reach into the browser, so it opens `/c/<id>?clf=<command>` and lets the
 * page redeem the marker. That is right when the chat is closed and wrong when it is not:
 * ChatGPT is a single-page app, and a second tab on the same conversation is exactly the
 * duplicate this whole feature exists to avoid. The service worker sees the tab being
 * created, notices the conversation is already open somewhere, and hands the job over to
 * that document instead.
 */
describe('extension revival delivery', () => {
  const paired = { port: 8765, token: 'paired-token' };
  const CHAT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const PRIME = '11111111-2222-4333-8444-555555555555';
  const revival = { id: 'cmd-wake', conversationId: CHAT };

  const app = (route: 'status' | 'activity' = 'status') =>
    vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === `/${route}`) {
        return response(200, { ok: true, recoveryMonitoring: true, repairs: [], revival });
      }
      if (url.pathname === '/commands/revivals/pending') {
        const body = JSON.parse(String(init.body || '{}'));
        return response(200, { pending: body.entries.map((entry: { id: string }) => entry.id) });
      }
      return response(404, {});
    });

  const liveRecorder = async (_tabId: number, message: Record<string, unknown>) =>
    message.type === 'clf-recorder-ping'
      ? { ok: true, recorderVersion: 22 }
      : { ok: true, claimed: true };

  it('scans before opening and routes to the oldest exact worker tab', async () => {
    const local = new FakeStorageArea(paired);
    const worker = loadWorker({
      local,
      session: new FakeStorageArea({ recoveryMonitoring: true }),
      fetch: app(),
      tabsQuery: async () => [
        { id: 9, windowId: 7, url: `https://chatgpt.com/c/${CHAT}`, status: 'complete' },
        { id: 4, windowId: 7, url: `https://chat.openai.com/c/${CHAT}`, status: 'complete' }
      ],
      tabsSendMessage: liveRecorder
    });

    await worker.fireAlarm();

    await vi.waitFor(() =>
      expect(worker.tabsSendMessage).toHaveBeenCalledWith(4, {
        type: 'clf-run-command',
        id: revival.id,
        conversationId: CHAT,
        deferredRecovery: true
      })
    );
    expect(worker.tabsCreate).not.toHaveBeenCalled();
    expect(worker.tabsRemove).not.toHaveBeenCalled();
    expect(worker.tabsUpdate).not.toHaveBeenCalled();
    expect(worker.windowsUpdate).not.toHaveBeenCalled();
    expect(local.data.deferredRevivals).toMatchObject([revival]);
  });

  it('takes every wake in one reply and opens a marked tab for each chat that has none (#882)', async () => {
    const OTHER_CHAT = 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const second = { id: 'cmd-wake-2', conversationId: OTHER_CHAT };
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/status') return response(200, { ok: true, recoveryMonitoring: true, repairs: [], revival, revivals: [revival, second] });
      if (url.pathname === '/commands/revivals/pending') {
        const body = JSON.parse(String(init.body || '{}'));
        return response(200, { pending: body.entries.map((entry: { id: string }) => entry.id) });
      }
      return response(404, {});
    });
    const local = new FakeStorageArea(paired);
    const worker = loadWorker({ local, session: new FakeStorageArea({ recoveryMonitoring: true }), fetch });
    await worker.createTab({ id: 41, url: `https://chatgpt.com/c/${PRIME}` });

    await worker.fireAlarm();

    const opened = worker.tabsCreate.mock.calls.map(call => String(call[0]?.url || ''));
    expect(opened).toHaveLength(2);
    expect(opened.some(url => url.includes(`/c/${CHAT}`) && url.includes(`clf=${revival.id}`))).toBe(true);
    expect(opened.some(url => url.includes(`/c/${OTHER_CHAT}`) && url.includes(`clf=${second.id}`))).toBe(true);
    expect(local.data.deferredRevivals).toMatchObject([revival, second]);
  });

  it('opens one marked exact-chat tab only when the fresh scan finds none', async () => {
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea({ recoveryMonitoring: true }),
      fetch: app()
    });
    await worker.createTab({ id: 41, url: `https://chatgpt.com/c/${PRIME}` });

    await worker.fireAlarm();

    expect(worker.tabsCreate).toHaveBeenCalledTimes(1);
    const opened = String(worker.tabsCreate.mock.calls[0]?.[0]?.url || '');
    expect(opened).toContain(`/c/${CHAT}`);
    expect(opened).toContain(`clf=${revival.id}`);
    expect(worker.tabsCreate.mock.calls[0]?.[0]?.active).toBe(false);

    // The marker tab is visible to the next fresh scan even before redeem settles. The same
    // pending revival can therefore never turn an alarm/activity burst into a tab spiral.
    await worker.fireAlarm();
    expect(worker.tabsCreate).toHaveBeenCalledTimes(1);
  });

  it('does not duplicate an exact tab while its replacement document is still loading', async () => {
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea({ recoveryMonitoring: true }),
      fetch: app(),
      tabsQuery: async () => [
        { id: 4, windowId: 7, url: `https://chatgpt.com/c/${CHAT}`, status: 'loading' }
      ],
      tabsSendMessage: async () => {
        throw new Error('receiver is still starting');
      }
    });
    worker.scriptingExecuteScript.mockRejectedValue(new Error('document is navigating'));

    await worker.fireAlarm();

    expect(worker.tabsCreate).not.toHaveBeenCalled();
  });

  it('does not turn a failed browser scan into absence or an opening permit', async () => {
    const worker = loadWorker({
      local: new FakeStorageArea(paired), session: new FakeStorageArea({ recoveryMonitoring: true }),
      fetch: app(), tabsQuery: async () => { throw new Error('browser snapshot unavailable'); }
    });
    await worker.fireAlarm();
    await worker.fireAlarm();
    expect(worker.tabsCreate).not.toHaveBeenCalled();
  });

  it('keeps an inaccessible complete exact tab as the only revival target', async () => {
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea({ recoveryMonitoring: true }),
      fetch: app(),
      tabsQuery: async () => [
        { id: 4, windowId: 7, url: `https://chatgpt.com/c/${CHAT}`, status: 'complete' }
      ],
      tabsSendMessage: async () => {
        throw new Error('no receiver');
      }
    });
    worker.scriptingExecuteScript.mockRejectedValue(new Error('page cannot be repaired'));

    await worker.fireAlarm();

    await worker.fireAlarm();
    expect(worker.tabsCreate).not.toHaveBeenCalled();
  });

  it('reloads a discarded exact tab and offers the revival to its reloaded document', async () => {
    let discarded = true;
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea({ recoveryMonitoring: true }),
      fetch: app(),
      tabsQuery: async () => [
        { id: 4, windowId: 7, url: `https://chatgpt.com/c/${CHAT}`, ...(discarded ? { discarded: true } : { status: 'complete' }) }
      ],
      tabsGet: async id => ({ id, url: `https://chatgpt.com/c/${CHAT}`, discarded }),
      tabsSendMessage: liveRecorder
    });

    await worker.fireAlarm();

    // A discarded shell can never answer the ping or accept an injection. Reloading it is the
    // exact repair; creating a second tab for the same conversation is the failure this
    // prevents.
    expect(worker.tabsReload).toHaveBeenCalledWith(4);
    expect(worker.tabsCreate).not.toHaveBeenCalled();
    expect(worker.tabsSendMessage.mock.calls.some(([id, message]) => id === 4 && message.type === 'clf-run-command')).toBe(false);

    // The reloaded document registers, and that registration re-enters this exact flow.
    discarded = false;
    await worker.registerTab(4, 'document-4-reloaded');
    await vi.waitFor(() =>
      expect(worker.tabsSendMessage).toHaveBeenCalledWith(4, {
        type: 'clf-run-command',
        id: revival.id,
        conversationId: CHAT,
        deferredRecovery: true
      })
    );
    expect(worker.tabsCreate).not.toHaveBeenCalled();
  });

  it('takes the fast path from any live activity poll without waiting for the alarm', async () => {
    const worker = loadWorker({
      local: new FakeStorageArea(paired),
      session: new FakeStorageArea(),
      fetch: app('activity'),
      tabsQuery: async () => [
        { id: 4, windowId: 7, url: `https://chatgpt.com/c/${CHAT}`, status: 'complete' },
        { id: 9, windowId: 7, url: `https://chatgpt.com/c/${PRIME}`, status: 'complete' }
      ],
      tabsSendMessage: liveRecorder
    });
    await worker.registerTab(9, 'prime-document');
    await worker.send({ type: 'bind', conversationId: PRIME }, 9, 'prime-document');

    await worker.send({ type: 'activity', conversationId: PRIME, since: 0 }, 9, 'prime-document');

    await vi.waitFor(() =>
      expect(worker.tabsSendMessage).toHaveBeenCalledWith(4, {
        type: 'clf-run-command',
        id: revival.id,
        conversationId: CHAT,
        deferredRecovery: true
      })
    );
    expect(worker.tabsCreate).not.toHaveBeenCalled();
  });

  it('persists revival custody and never recreates its user-closed tab after browser restart', async () => {
    const local = new FakeStorageArea(paired);
    const first = loadWorker({ local, session: new FakeStorageArea(), fetch: app() });
    await first.registerTab(4, 'document-4-live');

    local.failNextSets = 1;
    const failed = await first.send({ type: 'defer_revival', ...revival }, 4, 'document-4-live');
    expect(failed).toMatchObject({ ok: false });
    expect(local.data.deferredRevivals ?? []).toEqual([]);

    const retried = await first.send({ type: 'defer_revival', ...revival }, 4, 'document-4-live');
    expect(retried).toEqual({ ok: true, deferred: true });
    expect(local.data.deferredRevivals).toMatchObject([revival]);

    const restarted = loadWorker({
      local,
      session: new FakeStorageArea(),
      fetch: app(),
      tabsQuery: async () => []
    });
    await restarted.fireAlarm();
    expect(restarted.tabsCreate).not.toHaveBeenCalled();
    expect(local.data.deferredRevivals).toMatchObject([{ ...revival, openingSpent: true }]);
  });

  it('persists the first revival opening before Chrome and never repeats it across restart', async () => {
    const local = new FakeStorageArea({ ...paired, deferredRevivals: [revival] });
    const first = loadWorker({ local, session: new FakeStorageArea(), fetch: app(), tabsQuery: async () => [] });
    await vi.waitFor(() => expect(first.tabsCreate).toHaveBeenCalledTimes(1));
    expect(local.data.deferredRevivals).toMatchObject([{ ...revival, openingSpent: true }]);
    await first.fireAlarm();
    expect(first.tabsCreate).toHaveBeenCalledTimes(1);
    const restarted = loadWorker({ local, session: new FakeStorageArea(), fetch: app(), tabsQuery: async () => [] });
    await restarted.fireAlarm();
    expect(restarted.tabsCreate).not.toHaveBeenCalled();
  });

  it('prunes a stale deferred revival before browser startup can recreate its ChatGPT tab', async () => {
    const local = new FakeStorageArea({
      ...paired,
      deferredRevivals: [{ id: 'cmd-dead-after-restart', conversationId: CHAT, queuedAt: Date.now() }]
    });
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/commands/revivals/pending') return response(200, { pending: [] });
      return response(404, {});
    });

    const restarted = loadWorker({ local, session: new FakeStorageArea(), fetch, tabsQuery: async () => [] });
    await vi.waitFor(() => expect(fetch.mock.calls.some(([input]) => new URL(String(input)).pathname === '/commands/revivals/pending')).toBe(true));

    expect(restarted.tabsCreate).not.toHaveBeenCalled();
    expect(local.data.deferredRevivals).toEqual([]);
  });

  it('fails closed when deferred-revival validation is unavailable instead of opening an unproven tab', async () => {
    const marker = { id: 'cmd-validation-unavailable', conversationId: CHAT, queuedAt: Date.now() };
    const local = new FakeStorageArea({ ...paired, deferredRevivals: [marker] });
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/commands/revivals/pending') return response(503, { error: 'bridge_recovering' });
      return response(404, {});
    });

    const restarted = loadWorker({ local, session: new FakeStorageArea(), fetch, tabsQuery: async () => [] });
    await vi.waitFor(() => expect(fetch.mock.calls.some(([input]) => new URL(String(input)).pathname === '/commands/revivals/pending')).toBe(true));

    expect(restarted.tabsCreate).not.toHaveBeenCalled();
    expect(local.data.deferredRevivals).toMatchObject([marker]);
  });

  it('replaces an obsolete deferred wake for the same worker conversation', async () => {
    const oldId = 'cmd-old-deferred-worker-wake';
    const local = new FakeStorageArea({
      ...paired,
      deferredRevivals: [{ id: oldId, conversationId: CHAT, queuedAt: 1 }]
    });
    const worker = loadWorker({ local, session: new FakeStorageArea() });
    await worker.registerTab(4, 'document-4-current');

    const custody = await worker.send({ type: 'defer_revival', ...revival }, 4, 'document-4-current');

    expect(custody).toEqual({ ok: true, deferred: true });
    expect(local.data.deferredRevivals).toMatchObject([revival]);
    expect((local.data.deferredRevivals as Array<{ id: string }>).some((entry) => entry.id === oldId)).toBe(false);
  });
});

describe('the ChatGPT Projects a page lists (#1756)', () => {
  it('passes only valid Projects from a registered page to the app', async () => {
    const posted: Array<Record<string, unknown>> = [];
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
      session: new FakeStorageArea(),
      fetch: async (input, init = {}) => {
        const pathname = new URL(input).pathname;
        if (pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (pathname !== '/chatgpt-projects') return response(404, {});
        posted.push(JSON.parse(String(init.body)));
        return response(200, { ok: true, changed: true });
      },
      tabsGet: async (id) => ({ id, url: 'https://chatgpt.com/' })
    });
    await worker.registerTab(61);
    const listed = `g-p-${'a'.repeat(32)}`;
    expect(await worker.send({ type: 'project_catalog', projects: [{ id: listed, name: 'Kunden' }, { id: 'g-p-bad', name: 'x' }, { id: `g-p-${'b'.repeat(32)}` }], workspace: 'team-account-0001' }, 61))
      .toEqual({ ok: true });
    expect(posted).toEqual([{ projects: [{ id: listed, name: 'Kunden' }], workspace: 'team-account-0001' }]);
    // No workspace, or something that is not one, goes on as none.
    expect(await worker.send({ type: 'project_catalog', projects: [{ id: listed, name: 'Kunden' }], workspace: { x: 1 } }, 61)).toEqual({ ok: true });
    expect(posted[1]).toEqual({ projects: [{ id: listed, name: 'Kunden' }], workspace: null });
    posted.pop();
    expect(await worker.send({ type: 'project_catalog', projects: [{ id: 'g-p-bad', name: 'x' }] }, 61)).toEqual({ ok: false });
    expect(await worker.send({ type: 'project_catalog', projects: 'nope' }, 61)).toEqual({ ok: false });
    expect(posted).toHaveLength(1);
    // An empty sidebar still names the workspace in use (CodeRabbit on #1757).
    expect(await worker.send({ type: 'project_catalog', projects: [], workspace: 'team-account-0002' }, 61)).toEqual({ ok: true });
    expect(posted[1]).toEqual({ projects: [], workspace: 'team-account-0002' });
  });
});

describe('extension observation journal', () => {
  // #1744: a chat started inside a ChatGPT Project joins the CoS project linked to it; the app
  // learns the Project from the tab that recorded the chat, never from the page's own report.
  it.each([
    ['inside a ChatGPT Project', `https://chatgpt.com/g/g-p-${'d'.repeat(32)}-kunden/c/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`, `g-p-${'d'.repeat(32)}`],
    ['on a Project home before the chat has an id', `https://chatgpt.com/g/g-p-${'d'.repeat(32)}/project`, `g-p-${'d'.repeat(32)}`, true],
    // A late batch for a named chat must not take the Project a tab shows by then.
    ['on a Project home for a chat that already has an id', `https://chatgpt.com/g/g-p-${'d'.repeat(32)}/project`, undefined],
    ['outside any Project', 'https://chatgpt.com/c/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', undefined],
    ['showing another chat of that Project', `https://chatgpt.com/g/g-p-${'d'.repeat(32)}/c/11111111-2222-4333-8444-555555555555`, undefined]
  ] as Array<[string, string, string | undefined, boolean?]>)('sends the ChatGPT Project its tab showed with a chat\'s events: %s', async (_case, url, expected, fresh) => {
    const chat = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const posted: Array<Record<string, unknown>> = [];
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
      session: new FakeStorageArea(),
      fetch: async (input, init = {}) => {
        const pathname = new URL(input).pathname;
        if (pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (pathname !== '/events') return response(404, {});
        const batch = JSON.parse(String(init.body));
        posted.push(batch);
        return response(200, { stored: batch.events.length });
      },
      tabsGet: async (id) => ({ id, url })
    });
    await worker.registerTab(61);
    // A fresh chat's first observation has no id yet; it is journalled under the tab and bound once ChatGPT names it.
    await worker.send({ type: 'events', ...(fresh ? {} : { conversationId: chat }), entries: [{ ...(fresh ? {} : { conversationId: chat }), event: { kind: 'progress', time: Date.now(), text: 'x' } }] }, 61);
    if (fresh) await worker.send({ type: 'events', conversationId: chat, entries: [] }, 61);
    await vi.waitFor(() => expect(posted).toHaveLength(1), { timeout: 10_000 });
    expect(posted[0]!.chatgptProject).toBe(expected);
  });

  it.each([false, true])('retains a slow durable event batch beyond ten seconds, including a split retry: %s', async split => {
    vi.useFakeTimers();
    const chat = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const signals: AbortSignal[] = [];
    const posted: Array<{ events: Array<{ text: string }> }> = [];
    let release = () => {};
    let delayed = false;
    const worker = loadWorker({ local, session, fetch: async (input, init = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname !== '/events') return response(404, {});
      const batch = JSON.parse(String(init.body));
      posted.push(batch);
      if (split && posted.length === 1) return response(413, { error: 'body_too_large' });
      if (delayed) return response(200, { stored: batch.events.length });
      delayed = true;
      const signal = init.signal as AbortSignal;
      signals.push(signal);
      return new Promise<ReturnType<typeof response>>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        release = () => {
          signal.removeEventListener('abort', abort);
          resolve(response(200, { stored: batch.events.length }));
        };
      });
    } });
    let pending: Promise<unknown> | undefined;
    try {
      await worker.registerTab(61);
      pending = worker.send({ type: 'events', conversationId: chat, entries: ['first', 'second'].map(text => ({
        conversationId: chat, event: { kind: 'progress', time: Date.now(), text }
      })) }, 61);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);
      expect(journalOf(session).map(entry => entry.event.text)).toEqual(['first', 'second']);
      release();
      await vi.advanceTimersByTimeAsync(0);
      await pending;
      expect(journalOf(session)).toEqual([]);
      expect(posted.map(batch => batch.events.map(event => event.text))).toEqual(
        split ? [['first', 'second'], ['first'], ['second']] : [['first', 'second']]
      );
    } finally {
      release();
      await pending;
      vi.useRealTimers();
    }
  });

  it('keeps an event batch durable when its extended deadline expires and drains it on a later successful attempt', async () => {
    vi.useFakeTimers();
    const chat = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const signals: AbortSignal[] = [];
    let healthy = false;
    const worker = loadWorker({ local, session, fetch: async (input, init = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname !== '/events') return response(404, {});
      if (healthy) return response(200, { stored: 1 });
      const signal = init.signal as AbortSignal;
      signals.push(signal);
      return new Promise<ReturnType<typeof response>>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    } });
    try {
      await worker.registerTab(61);
      const pending = worker.send({ type: 'events', conversationId: chat, entries: [{
        conversationId: chat, event: { kind: 'progress', time: Date.now(), text: 'preserve this observation' }
      }] }, 61);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(signals[0]!.aborted).toBe(true);
      expect(journalOf(session).map(entry => entry.event.text)).toEqual(['preserve this observation']);
      healthy = true;
      const retry = worker.send({ type: 'status' }, 61);
      await vi.advanceTimersByTimeAsync(0);
      await retry;
      expect(journalOf(session)).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('delivers another chat and its Goal while a slow chat holds one slot, without overlapping same-chat batches', async () => {
    const a = '11111111-2222-3333-4444-555555555555';
    const b = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>(resolve => { releaseA = resolve; });
    const gateB = new Promise<void>(resolve => { releaseB = resolve; });
    const posted: Array<{ conversationId: string; events: Array<{ text: string }> }> = [];
    const active = new Set<string>();
    let maximum = 0;
    let overlaps = 0;
    let drafts = 0;
    const worker = loadWorker({ local, session, fetch: async (input, init = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/events') {
        const batch = JSON.parse(String(init.body));
        posted.push(batch);
        if (active.has(batch.conversationId)) overlaps++;
        active.add(batch.conversationId);
        maximum = Math.max(maximum, active.size);
        if (batch.conversationId === a) await gateA;
        if (batch.conversationId === b && batch.events[0].text === 'B1') await gateB;
        active.delete(batch.conversationId);
        return response(200, { stored: batch.events.length });
      }
      if (url.pathname === '/goal/draft') { drafts++; return response(200, { goal: { stage: 'drafting' } }); }
      return response(404, {});
    } });
    const event = (conversationId: string, text: string) => ({
      type: 'events', conversationId,
      entries: [{ conversationId, event: { kind: 'progress', time: Date.now(), text } }]
    });
    let aFinished = false;
    const pendingA = worker.send(event(a, 'A1'), 61).then(result => { aFinished = true; return result; });
    try {
      await vi.waitFor(() => expect(active.has(a)).toBe(true));
      await worker.send(event(b, 'B1'), 62);
      await vi.waitFor(() => expect(active.has(b)).toBe(true));
      await worker.send(event(b, 'B2'), 62);
      expect(posted.filter(batch => batch.conversationId === b)).toHaveLength(1);
      const goal = worker.send({ type: 'goal_draft', conversationId: b, turnId: 'B-final' }, 62);
      releaseB();
      await expect(goal).resolves.toMatchObject({ ok: true });
      expect(aFinished).toBe(false);
      expect(drafts).toBe(1);
      expect(posted.filter(batch => batch.conversationId === b).flatMap(batch => batch.events.map(row => row.text))).toEqual(['B1', 'B2']);
      expect(maximum).toBe(2);
      expect(overlaps).toBe(0);
      expect(journalOf(session).map(entry => entry.conversationId)).toEqual([a]);
    } finally { releaseA(); releaseB(); }
    await pendingA;
    expect(journalOf(session)).toEqual([]);
  });

  it('keeps command-receipt custody and failed batches isolated while another transport slot is busy', async () => {
    const a = '11111111-2222-3333-4444-555555555555';
    const b = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const c = '33333333-4444-5555-6666-777777777777';
    const d = '44444444-5555-6666-7777-888888888888';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let healthy = false;
    const posted: string[] = [];
    const worker = loadWorker({ local, session, fetch: async (input, init = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/commands/ack') return healthy ? response(200, { ok: true }) : response(503, {});
      if (url.pathname === '/events') {
        const id = JSON.parse(String(init.body)).conversationId;
        posted.push(id);
        if (id === a) await gate;
        if (id === c && !healthy) return response(503, {});
        return response(200, { stored: 1 });
      }
      return response(404, {});
    } });
    await worker.send({ type: 'ack', id: 'blocked-command', status: 'sent', conversationId: b }, 62);
    const row = (conversationId: string) => ({ conversationId, event: { kind: 'progress', time: Date.now(), text: conversationId } });
    const pending = worker.send({ type: 'events', entries: [a, b, c, d].map(row) }, 61);
    try {
      await vi.waitFor(() => expect(posted).toContain(d));
      expect(posted).not.toContain(b);
      expect(posted.filter(id => id === c)).toHaveLength(1);
      await expect(worker.send({ type: 'goal_draft', conversationId: b, turnId: 'blocked' }, 62))
        .resolves.toMatchObject({ ok: false, error: 'transcript_not_delivered' });
      expect(journalOf(session).map(entry => entry.conversationId)).toEqual([a, b, c]);
    } finally { release(); }
    await pending;
    healthy = true;
    await worker.send({ type: 'status' }, 62);
    await vi.waitFor(() => expect(journalOf(session)).toEqual([]));
    expect(posted).toContain(b);
    expect(posted.filter(id => id === c)).toHaveLength(2);
  });

  it('yields a hot conversation to an unserved conversation between batches', async () => {
    const a = '11111111-2222-3333-4444-555555555555';
    const b = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const c = '33333333-4444-5555-6666-777777777777';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const posted: string[] = [];
    const worker = loadWorker({ local, session, fetch: async (input, init = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/events') {
        const id = JSON.parse(String(init.body)).conversationId;
        posted.push(id);
        if (id === a) await gate;
        return response(200, { stored: 1 });
      }
      return response(404, {});
    } });
    const row = (conversationId: string, index: number) => ({ conversationId, event: { kind: 'progress', time: index, text: String(index) } });
    const pending = worker.send({ type: 'events', entries: [row(a, 0), ...Array.from({ length: 101 }, (_, i) => row(b, i)), row(c, 0)] });
    try {
      await vi.waitFor(() => expect(posted).toHaveLength(4));
      expect(posted).toEqual([a, b, c, b]);
    } finally { release(); }
    await pending;
    expect(journalOf(session)).toEqual([]);
  });

  it('does not permanently settle a worker command merely because its bootstrap message was sent', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/commands/ack') return response(200, { ok: true });
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });
    await worker.send({ type: 'ack', id: 'worker-command', status: 'sent', agent: 'worker-1' });
    expect(session.data.settled ?? []).toEqual([]);

    await worker.send({ type: 'ack', id: 'resume-command', status: 'sent' });
    expect(session.data.settled).toEqual(['resume-command']);
  });

  it('preserves the observation journal on a 426 protocol mismatch', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/events') return response(426, { error: 'upgrade_required' });
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });
    const conversationId = '11111111-2222-3333-4444-555555555555';

    const result = await worker.send({
      type: 'events',
      conversationId,
      entries: [
        { conversationId, event: { kind: 'user_message', time: 1_700_000_000_000, text: 'must survive upgrade skew' } }
      ]
    });

    expect(result).toMatchObject({ ok: true, pending: 1, durable: true });
    expect(journalOf(session)).toEqual([
      expect.objectContaining({
        conversationId,
        event: expect.objectContaining({ kind: 'user_message', text: 'must survive upgrade skew' })
      })
    ]);
    expect(JSON.stringify(journalOf(session))).not.toContain('rejected by the local bridge');
  });

  it('keeps one retry alarm while work remains instead of resetting it on every failure', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    let healthy = false;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/events') return healthy ? response(200, { ok: true }) : response(503, { error: 'retry' });
      if (url.pathname === '/closed') return response(200, { ok: true });
      if (url.pathname === '/status') return response(200, { ok: true, repairs: [], recoveryMonitoring: false });
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });
    const conversationId = '12121212-3434-5656-7878-909090909090';
    const event = (text: string) => ({ conversationId, event: { kind: 'progress', time: 1, text } });

    await worker.send({ type: 'events', conversationId, entries: [event('first')] });
    await worker.send({ type: 'events', conversationId, entries: [event('second')] });
    expect(worker.alarmCreate).toHaveBeenCalledTimes(1);
    expect(worker.alarmCreate).toHaveBeenCalledWith('clf-bridge-drain', { delayInMinutes: 0.5 });
    expect(journalOf(session)).toHaveLength(2);

    healthy = true;
    await worker.send({ type: 'events', conversationId, entries: [event('third')] });
    expect(journalOf(session)).toEqual([]);
    // Delivered, but this browser is paired - and a paired worker keeps asking, because the
    // alarm is the only thing that wakes a stopped worker to collect a repair, tab or no tab.
    expect(worker.alarmClear).not.toHaveBeenCalled();

    await worker.closeTab(1);
    expect(worker.alarmClear).not.toHaveBeenCalledWith('clf-bridge-drain');
  });

  it('durably retries a lost command ACK after the service worker restarts', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const firstFetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/commands/ack') return response(503, { error: 'temporarily_unavailable' });
      return response(404, {});
    });
    const first = loadWorker({ local, session, fetch: firstFetch });
    const conversationId = '22222222-3333-4444-5555-666666666666';

    const attempted = await first.send({
      type: 'ack',
      id: 'resume-retry',
      status: 'sent',
      conversationId,
      client: 'page-one'
    });
    expect(attempted.ok).toBe(false);
    expect(session.data.commandAckOutbox).toMatchObject([
      { id: 'resume-retry', status: 'sent', conversationId, client: 'page-one' }
    ]);
    expect(session.data.settled ?? []).toEqual([]);

    const bodies: Array<Record<string, unknown>> = [];
    const secondFetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/commands/ack') {
        bodies.push(JSON.parse(String(init.body)));
        return response(200, { ok: true, committed: true });
      }
      return response(404, {});
    });
    const restarted = loadWorker({ local, session, fetch: secondFetch });
    await restarted.send({ type: 'status' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(bodies).toEqual([
      { id: 'resume-retry', status: 'sent', conversationId, client: 'page-one' }
    ]);
    expect(session.data.commandAckOutbox).toEqual([]);
    expect(session.data.settled).toEqual(['resume-retry']);
  });

  it('durably keeps a failed command diagnostic detail through a service worker restart', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const firstFetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/commands/ack') return response(503, { error: 'temporarily_unavailable' });
      return response(404, {});
    });
    const first = loadWorker({ local, session, fetch: firstFetch });

    const attempted = await first.send({
      type: 'ack',
      id: 'resume-failure-detail',
      status: 'failed',
      error: 'plain translated failure',
      detail: 'project-entry:transition-timeout:last=source-route',
      client: 'page-one'
    });
    expect(attempted.ok).toBe(false);
    expect(session.data.commandAckOutbox).toMatchObject([{
      id: 'resume-failure-detail',
      status: 'failed',
      error: 'plain translated failure',
      detail: 'project-entry:transition-timeout:last=source-route',
      client: 'page-one'
    }]);

    const bodies: Array<Record<string, unknown>> = [];
    const secondFetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/commands/ack') {
        bodies.push(JSON.parse(String(init.body)));
        return response(200, { ok: true, committed: false, outcome: 'terminal-failure' });
      }
      return response(404, {});
    });
    const restarted = loadWorker({ local, session, fetch: secondFetch });
    await restarted.send({ type: 'status' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(bodies).toEqual([{
      id: 'resume-failure-detail',
      status: 'failed',
      error: 'plain translated failure',
      detail: 'project-entry:transition-timeout:last=source-route',
      client: 'page-one'
    }]);
    expect(session.data.commandAckOutbox).toEqual([]);
    expect(session.data.settled ?? []).toEqual([]);
  });

  it('keeps a fresh command page journal behind its pending ACK after the route gets an id', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    let ackHealthy = false;
    const postedEvents: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/commands/ack') {
        return ackHealthy ? response(200, { ok: true, committed: true }) : response(503, { error: 'retry' });
      }
      if (url.pathname === '/events') {
        postedEvents.push(JSON.parse(String(init.body)));
        return response(200, { sessionId: 'session', stored: 1 });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });
    const tabId = 42;
    const documentId = 'command-document';
    const conversationId = '33333333-4444-5555-6666-777777777777';
    await worker.registerTab(tabId, documentId);

    await worker.send(
      { type: 'ack', id: 'cmd-gate', status: 'sent', client: 'command-page' },
      tabId,
      documentId
    );
    expect(session.data.commandAckOutbox).toMatchObject([
      { id: 'cmd-gate', conversationId: undefined, provisional: `tab-${tabId}:${documentId}` }
    ]);

    // The command result and its id-less observations may both survive a real fresh-chat
    // reload. They must migrate to the replacement document together or the later /c/<id>
    // bind would gate only the journal and let it overtake the still-pending command ACK.
    await worker.navigateTab(tabId, 'https://chatgpt.com/');
    const replacementDocument = `document-${tabId}-1`;
    expect(session.data.commandAckOutbox).toMatchObject([
      { id: 'cmd-gate', conversationId: undefined, provisional: `tab-${tabId}:${replacementDocument}` }
    ]);

    await worker.send(
      {
        type: 'events',
        conversationId,
        entries: [{ conversationId, event: { kind: 'user_message', time: 10, text: 'command bootstrap' } }]
      },
      tabId,
      replacementDocument
    );
    expect(postedEvents).toEqual([]);
    expect(session.data.commandAckOutbox).toMatchObject([{ id: 'cmd-gate', conversationId }]);
    expect(journalOf(session)).toHaveLength(1);

    ackHealthy = true;
    await worker.send({ type: 'status' }, tabId, replacementDocument);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(postedEvents).toEqual([
      { conversationId, events: [expect.objectContaining({ kind: 'user_message', text: 'command bootstrap' })] }
    ]);
    expect(session.data.commandAckOutbox).toEqual([]);
    expect(journalOf(session)).toEqual([]);
  });

  it('keeps pre-conversation observations across page/service-worker reload and binds them when /c/<id> exists', async () => {
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    const first = loadWorker({ local, session });
    await first.send(
      {
        type: 'events',
        entries: [
          {
            conversationId: null,
            agent: null,
            event: { kind: 'user_message', time: Date.now(), text: 'opening requirement' }
          }
        ]
      },
      42
    );

    expect(journalOf(session)).toMatchObject([
      {
        conversationId: null,
        provisional: 'tab-42:document-42-0',
        event: { kind: 'user_message', text: 'opening requirement' }
      }
    ]);

    // Same Chrome tab after the page and service worker have both been recreated.
    const reloaded = loadWorker({ local, session });
    const bound = await reloaded.send(
      { type: 'bind', conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
      42
    );
    expect(bound).toMatchObject({ ok: true, bound: 1 });
    expect(journalOf(session)).toMatchObject([
      {
        conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        provisional: null,
        event: { kind: 'user_message', text: 'opening requirement' }
      }
    ]);
  });

  it('keeps a fresh chat provisional journal through a real ChatGPT page reload', async () => {
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    const worker = loadWorker({ local, session });
    await worker.send(
      {
        type: 'events',
        entries: [{ conversationId: null, event: { kind: 'user_message', time: Date.now(), text: 'fresh prompt' } }]
      },
      42
    );
    expect(journalOf(session)[0]).toMatchObject({ provisional: 'tab-42:document-42-0', conversationId: null });

    await worker.navigateTab(42, 'https://chatgpt.com/');
    expect(journalOf(session)[0]).toMatchObject({ provisional: 'tab-42:document-42-1', conversationId: null });

    const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const bound = await worker.send({ type: 'bind', conversationId }, 42);
    expect(bound).toMatchObject({ ok: true, bound: 1 });
    expect(journalOf(session)[0]).toMatchObject({ provisional: null, conversationId });
  });

  it('does not lose an observation when two tabs wake a cold service worker at once', async () => {
    // Chrome shuts the worker down after seconds of idling, so two tabs reporting at the
    // same moment after that is ordinary, not exotic. Both handlers used to walk the cold
    // load path concurrently, and the second one assigned the journal it had read — before
    // the first one's write — straight over the global, discarding an entry the first tab
    // had already been told was durable.
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    local.lagMs = 40;
    session.lagMs = 40;
    const worker = loadWorker({ local, session });
    const conversationId = '11111111-2222-3333-4444-555555555555';

    // Tab one starts the cold load. Tab two arrives while that load is still in flight, so
    // its own reads are issued before tab one's journal write and answered after it.
    const first = worker.send(
      { type: 'events', entries: [{ conversationId, event: { kind: 'user_message', time: 1, text: 'from tab one' } }] },
      1
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = worker.send(
      { type: 'events', entries: [{ conversationId, event: { kind: 'user_message', time: 2, text: 'from tab two' } }] },
      2
    );
    const answers = await Promise.all([first, second]);

    for (const answer of answers) expect(answer).toMatchObject({ ok: true, durable: true });
    expect(journalOf(session).map((entry) => entry.event.text)).toEqual(['from tab one', 'from tab two']);
  });

  it('serializes durable journal snapshots so an older slow write cannot erase a newer event', async () => {
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    session.setDelays = [60, 0];
    const worker = loadWorker({ local, session });

    const first = worker.send(
      { type: 'events', entries: [{ conversationId: null, event: { kind: 'user_message', time: 1, text: 'A' } }] },
      1
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = worker.send(
      { type: 'events', entries: [{ conversationId: null, event: { kind: 'user_message', time: 2, text: 'B' } }] },
      2
    );
    const replies = await Promise.all([first, second]);

    for (const reply of replies) expect(reply).toMatchObject({ ok: true, durable: true });
    expect(journalOf(session).map((entry) => entry.event.text)).toEqual(['A', 'B']);
  });

  // #1648: on a slow Windows machine every events message rewrote the whole journal (up to 4 MiB),
  // one write after another, and pages waited up to ~100 s for their acknowledgement. Messages that
  // arrive while a write is in flight share the next write: it is taken when it starts, so it holds
  // every one of them, and each reply still waits until its observations are stored.
  it('stores observations that arrive during a slow journal write together in one following write', async () => {
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    const journalWrites: string[][] = [];
    const set = session.set.bind(session);
    session.set = async (values: Record<string, unknown>) => {
      if (Array.isArray(values.journal)) {
        journalWrites.push((values.journal as Array<{ event: { text: string } }>).map(entry => entry.event.text));
        // The first journal write is slow, as on the loaded machine.
        if (journalWrites.length === 1) await new Promise((resolve) => setTimeout(resolve, 80));
      }
      return set(values);
    };
    const worker = loadWorker({ local, session });
    // Each message comes from its own ChatGPT tab, as with a main chat and its workers.
    const send = (text: string, time: number) => worker.send(
      { type: 'events', entries: [{ conversationId: null, event: { kind: 'user_message', time, text } }] }, time);
    const first = send('A', 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const later = ['B', 'C', 'D', 'E'].map((text, index) => send(text, index + 2));
    const replies = await Promise.all([first, ...later]);

    for (const reply of replies) expect(reply).toMatchObject({ ok: true, durable: true });
    expect(journalOf(session).map((entry) => entry.event.text)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(journalWrites).toEqual([['A'], ['A', 'B', 'C', 'D', 'E']]);
  });

  it('serializes live tab snapshots so a slow older write cannot forget a newer tab owner', async () => {
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    session.setDelays = [60, 0];
    const worker = loadWorker({ local, session });
    const a = '11111111-2222-3333-4444-555555555555';
    const b = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    const first = worker.send({ type: 'activity', conversationId: a, since: 0 }, 10);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = worker.send({ type: 'activity', conversationId: b, since: 0 }, 11);
    await Promise.all([first, second]);

    expect(session.data.tabConversations).toEqual({ '10': a, '11': b });
  });

  it('drains each conversation separately so navigation cannot file chat A observations into chat B', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const posted: Array<{ conversationId: string; events: Array<{ text?: string }> }> = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/events') {
        posted.push(JSON.parse(String(init.body)));
        return response(200, { sessionId: 'session', stored: 1 });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });
    const a = '11111111-2222-3333-4444-555555555555';
    const b = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    await worker.send({
      type: 'events',
      entries: [
        { conversationId: a, event: { kind: 'progress', time: Date.now(), text: 'A1' } },
        { conversationId: b, event: { kind: 'progress', time: Date.now(), text: 'B1' } },
        { conversationId: a, event: { kind: 'progress', time: Date.now(), text: 'A2' } }
      ]
    });

    expect(posted).toEqual([
      { conversationId: a, events: [{ kind: 'progress', time: expect.any(Number), text: 'A1' }, { kind: 'progress', time: expect.any(Number), text: 'A2' }] },
      { conversationId: b, events: [{ kind: 'progress', time: expect.any(Number), text: 'B1' }] }
    ]);
    expect(journalOf(session)).toEqual([]);
  });

  it('delivers the triggering conversation journal before asking the app for a Goal draft', async () => {
    const conversationId = '11111111-2222-3333-4444-555555555555';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    let acceptEvents = false;
    const order: string[] = [];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/events') {
        order.push('/events');
        return acceptEvents
          ? response(200, { sessionId: 'session', stored: 1 })
          : response(503, { error: 'temporarily_unavailable' });
      }
      if (url.pathname === '/goal/draft') {
        order.push('/goal/draft');
        return response(200, { goal: { stage: 'drafting' } });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });

    // The page handed the final assistant row to the service worker, but the app was briefly
    // unavailable, so the row is durable only in the worker journal when Goal asks for its
    // continuation. Drafting before retrying /events would omit the very answer that triggered
    // the Goal turn from conversationMessages().
    await worker.send(
      {
        type: 'events',
        conversationId,
        entries: [
          {
            conversationId,
            event: {
              kind: 'assistant_message',
              time: Date.now(),
              text: 'the answer Goal must continue from',
              messageId: 'assistant-final',
              final: true,
              state: 'final'
            }
          }
        ]
      },
      61
    );
    expect(journalOf(session)).toHaveLength(1);

    order.length = 0;
    acceptEvents = true;
    const drafted = await worker.send(
      { type: 'goal_draft', conversationId, turnId: 'generation-final' },
      61
    );

    expect(drafted).toMatchObject({ ok: true });
    expect(order).toEqual(['/events', '/goal/draft']);
    expect(journalOf(session)).toEqual([]);
  });

  it('carries the browser tab identity through Goal activity, draft and acknowledgement', async () => {
    const conversationId = '22222222-3333-4444-5555-666666666666';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const seen: Array<{ route: string; client: string | null }> = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/activity') {
        seen.push({ route: url.pathname, client: url.searchParams.get('goalClient') });
        return response(200, { sessionId: 'session', entries: [], stream: [], nextSince: 0 });
      }
      if (url.pathname === '/goal/draft' || url.pathname === '/goal/ack') {
        const body = JSON.parse(String(init.body || '{}'));
        seen.push({ route: url.pathname, client: typeof body.clientId === 'string' ? body.clientId : null });
        return response(200, url.pathname.endsWith('/draft') ? { goal: { stage: 'drafting' } } : { acknowledged: true });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });

    await worker.send({ type: 'activity', conversationId, since: 0 }, 73);
    await worker.send({ type: 'goal_draft', conversationId, turnId: 'generation-owned' }, 73);
    await worker.send({ type: 'goal_ack', conversationId, token: 'goal-token' }, 73);

    expect(seen).toEqual([
      { route: '/activity', client: '73' },
      { route: '/goal/draft', client: '73' },
      { route: '/goal/ack', client: '73' }
    ]);
  });

  it('forwards the page-model helper health, and only the words the page may say', async () => {
    // This field crosses three files, and that join is where two checkpoint fields have already
    // been lost with every unit test still green — see scripts/verify-compact-chain.mjs. The
    // page is the only thing that can see the MAIN-world helper, and the app is the only thing
    // that can say a handoff will never reconcile its marker without it.
    const conversationId = '22222222-3333-4444-5555-666666666666';
    const seen: Array<string | null> = [];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/activity') {
        seen.push(url.searchParams.get('fiber'));
        return response(200, { sessionId: 'session', entries: [], stream: [], nextSince: 0 });
      }
      return response(404, {});
    });
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
      session: new FakeStorageArea(),
      fetch
    });

    for (const fiber of ['absent', 'empty', 'ok']) {
      await worker.send({ type: 'activity', conversationId, since: 0, fiber }, 73);
    }
    // Anything else is dropped rather than passed on for the app to validate a second time.
    await worker.send({ type: 'activity', conversationId, since: 0, fiber: 'maybe' }, 73);
    await worker.send({ type: 'activity', conversationId, since: 0 }, 73);

    expect(seen).toEqual(['absent', 'empty', 'ok', null, null]);
  });

  it('selects only the exact owned Goal tab without activating Chrome or opening a duplicate', async () => {
    const conversationId = '22222222-3333-4444-5555-666666666666';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const worker = loadWorker({ local, session });

    await worker.registerTab(73);
    await worker.send({ type: 'bind', conversationId }, 73);

    expect(await worker.send({ type: 'focus_tab', conversationId, turnId: 'generation-owned' }, 73)).toMatchObject({
      ok: true,
      focused: true
    });
    expect(worker.tabsUpdate).toHaveBeenCalledTimes(1);
    expect(worker.tabsUpdate).toHaveBeenCalledWith(73, { active: true });
    expect(worker.windowsUpdate).not.toHaveBeenCalled();
    expect(worker.tabsCreate).not.toHaveBeenCalled();

    const other = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    expect(await worker.send({ type: 'focus_tab', conversationId: other, turnId: 'wrong-chat' }, 73)).toMatchObject({
      ok: false,
      error: 'stale_conversation'
    });
    expect(worker.tabsUpdate).toHaveBeenCalledTimes(1);
    expect(worker.windowsUpdate).not.toHaveBeenCalled();
    expect(worker.tabsCreate).not.toHaveBeenCalled();
  });

  it('refuses a Goal draft while the triggering transcript is still not deliverable', async () => {
    const conversationId = '11111111-2222-3333-4444-555555555555';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    let drafts = 0;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/events') return response(503, { error: 'temporarily_unavailable' });
      if (url.pathname === '/goal/draft') {
        drafts += 1;
        return response(200, { goal: { stage: 'drafting' } });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });

    await worker.send(
      {
        type: 'events',
        conversationId,
        entries: [
          {
            conversationId,
            event: {
              kind: 'assistant_message',
              time: Date.now(),
              text: 'still only in the browser journal',
              messageId: 'assistant-undelivered',
              final: true,
              state: 'final'
            }
          }
        ]
      },
      62
    );
    expect(journalOf(session)).toHaveLength(1);

    const drafted = await worker.send(
      { type: 'goal_draft', conversationId, turnId: 'generation-undelivered' },
      62
    );

    expect(drafted).toMatchObject({
      ok: false,
      status: 503,
      error: 'transcript_not_delivered',
      retryable: true
    });
    expect(drafts).toBe(0);
    expect(journalOf(session)).toHaveLength(1);
  });

  it('closes a conversation only when its final browser tab is actually gone', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const closed: string[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/events') return response(200, { sessionId: 'session', stored: 1 });
      if (url.pathname === '/closed') {
        closed.push(JSON.parse(String(init.body)).conversationId);
        return response(200, { ok: true });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });
    const conversationId = '11111111-2222-3333-4444-555555555555';

    for (const tabId of [10, 11]) {
      await worker.send(
        {
          type: 'events',
          conversationId,
          entries: [{ conversationId, event: { kind: 'progress', time: Date.now(), text: `tab ${tabId}` } }]
        },
        tabId
      );
    }

    await worker.closeTab(10);
    expect(closed).toEqual([]);
    await worker.closeTab(11);
    expect(closed).toEqual([conversationId]);
    const closeRequest = fetch.mock.calls.find(([input]) => new URL(input).pathname === '/closed');
    expect(JSON.parse(String(closeRequest?.[1]?.body))).toEqual({ conversationId, manual: true });
  });

  it('relays one exact recorded-call disclosure only while its document and route stay current', async () => {
    const conversationId = '11111111-2222-3333-4444-555555555555';
    const other = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    let tabUrl = `https://chatgpt.com/c/${conversationId}`;
    let tabStatus = 'complete';
    let pendingUrl: string | undefined;
    const detailBodies: unknown[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const path = new URL(input).pathname;
      if (path === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (path === '/activity/detail') {
        detailBodies.push(JSON.parse(String(init.body)));
        return response(200, { ok: true, conversationId, callId: 'call-1', detailRevision: 17 });
      }
      return response(200, {});
    });
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
      session: new FakeStorageArea(),
      fetch,
      tabsGet: async (id) => ({ id, url: tabUrl, status: tabStatus, ...(pendingUrl ? { pendingUrl } : {}) })
    });

    await worker.send({ type: 'bind', conversationId }, 63);
    await expect(worker.send({ type: 'activity_detail', conversationId, callId: 'call-1', detailRevision: 17 }, 63))
      .resolves.toMatchObject({ ok: true, data: { callId: 'call-1', detailRevision: 17 } });
    expect(detailBodies).toEqual([{ conversationId, callId: 'call-1', detailRevision: 17 }]);

    await expect(worker.send({ type: 'activity_detail', conversationId, callId: ['call-1'], detailRevision: 17 }, 63))
      .resolves.toMatchObject({ ok: false, status: 400, error: 'bad_activity_detail' });
    await expect(worker.send({ type: 'activity_detail', conversationId, callId: 'call-1', detailRevision: 0 }, 63))
      .resolves.toMatchObject({ ok: false, status: 400, error: 'bad_activity_detail' });
    await expect(worker.send({ type: 'activity_detail', conversationId: other, callId: 'call-1', detailRevision: 17 }, 63))
      .resolves.toMatchObject({ ok: false, error: 'stale_document' });
    tabStatus = 'loading';
    await expect(worker.send({ type: 'activity_detail', conversationId, callId: 'call-1', detailRevision: 17 }, 63))
      .resolves.toMatchObject({ ok: false, error: 'stale_document' });
    tabStatus = 'complete'; pendingUrl = tabUrl;
    await expect(worker.send({ type: 'activity_detail', conversationId, callId: 'call-1', detailRevision: 17 }, 63))
      .resolves.toMatchObject({ ok: false, error: 'stale_document' });
    pendingUrl = undefined;
    tabUrl = `https://chatgpt.com/c/${other}`;
    await expect(worker.send({ type: 'activity_detail', conversationId, callId: 'call-1', detailRevision: 17 }, 63))
      .resolves.toMatchObject({ ok: false, error: 'stale_document' });
    expect(detailBodies).toHaveLength(1);
  });

  it('discards a recorded-call detail response if the browser route changes during the read', async () => {
    const conversationId = '11111111-2222-3333-4444-555555555555';
    const other = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    let tabUrl = `https://chatgpt.com/c/${conversationId}`;
    const fetch = vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      if (path === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (path === '/activity/detail') {
        tabUrl = `https://chatgpt.com/c/${other}`;
        return response(200, { ok: true, conversationId, callId: 'call-1', detailRevision: 17 });
      }
      return response(200, {});
    });
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
      session: new FakeStorageArea(), fetch,
      tabsGet: async (id) => ({ id, url: tabUrl, status: 'complete' })
    });

    await worker.send({ type: 'bind', conversationId }, 64);
    await expect(worker.send({ type: 'activity_detail', conversationId, callId: 'call-1', detailRevision: 17 }, 64))
      .resolves.toMatchObject({ ok: false, error: 'stale_document' });
    expect(fetch.mock.calls.filter(([input]) => new URL(String(input)).pathname === '/activity/detail')).toHaveLength(1);
  });

  it.each(['absent', 'present', 'query-failed', 'same-chat', 'pending-chat', 'still-loading'])(
    'only closes a URL-redacted completed departure with positive absence: %s', async (mode) => {
      const conversationId = '11111111-2222-3333-4444-555555555555';
      const session = new FakeStorageArea();
      const closed: string[] = [];
      let completed = false;
      const worker = loadWorker({
        local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session,
        tabsGet: async () => ({ id: 12, status: completed && mode !== 'still-loading' ? 'complete' : 'loading',
          ...(mode === 'same-chat' ? { url: `https://chatgpt.com/c/${conversationId}` } : {}),
          ...(mode === 'pending-chat' ? { pendingUrl: `https://chatgpt.com/c/${conversationId}` } : {}) }),
        tabsQuery: async () => {
          if (mode === 'query-failed') throw new Error('query unavailable');
          return mode === 'present' ? [{ id: 12 }] : [];
        },
        fetch: async (input, init = {}) => {
          const path = new URL(input).pathname;
          if (path === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
          if (path === '/closed') closed.push(JSON.parse(String(init.body)).conversationId);
          return response(200, {});
        }
      });
      await worker.send({ type: 'bind', conversationId }, 12);
      await worker.startTabNavigation(12);
      expect(closed).toEqual([]);
      completed = true;
      await worker.completeTabNavigation(12);
      await worker.completeTabNavigation(12);
      expect(closed).toEqual(mode === 'absent' ? [conversationId] : []);
      expect(session.data.tabConversations).toEqual(mode === 'absent' ? {} : { '12': conversationId });
    }
  );

  it('does not let delayed departure absence release a newly registered document', async () => {
    const conversationId = '11111111-2222-3333-4444-555555555555';
    const session = new FakeStorageArea();
    const closed: string[] = [];
    let finishQuery!: (tabs: []) => void;
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session,
      tabsGet: async () => ({ id: 12, status: 'complete' }),
      tabsQuery: () => new Promise((resolve) => { finishQuery = resolve; }),
      fetch: async (input, init = {}) => {
        const path = new URL(input).pathname;
        if (path === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (path === '/closed') closed.push(JSON.parse(String(init.body)).conversationId);
        return response(200, {});
      }
    });
    await worker.send({ type: 'bind', conversationId }, 12);
    await worker.startTabNavigation(12);
    await worker.completeTabNavigation(12);
    await worker.registerTab(12, 'replacement-document');
    finishQuery([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closed).toEqual([]);
    expect(session.data.tabConversations).toEqual({ '12': conversationId });
    expect(session.data.tabDocuments).toMatchObject({ '12': 'replacement-document' });
  });

  it('uses the pending destination before an old committed ChatGPT URL', async () => {
    const conversationId = '11111111-2222-3333-4444-555555555555';
    const session = new FakeStorageArea();
    const closed: string[] = [];
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session,
      tabsGet: async () => ({ id: 12, status: 'loading',
        url: `https://chatgpt.com/c/${conversationId}`, pendingUrl: 'https://example.com/away' }),
      tabsQuery: async () => [{ id: 12, status: 'loading',
        url: `https://chatgpt.com/c/${conversationId}`, pendingUrl: 'https://example.com/away' }],
      fetch: async (input, init = {}) => {
        const path = new URL(input).pathname;
        if (path === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (path === '/closed') closed.push(JSON.parse(String(init.body)).conversationId);
        return response(200, {});
      }
    });
    await worker.send({ type: 'bind', conversationId }, 12);
    await worker.startTabNavigation(12);
    // The actual Chrome tab inventory is read asynchronously before /closed.
    await vi.waitFor(() => expect(closed).toEqual([conversationId]));
    expect(session.data.tabConversations).toEqual({});
  });

  it('closes a conversation when its tab survives but navigates away from ChatGPT', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const closed: string[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/events') return response(200, { sessionId: 'session', stored: 1 });
      if (url.pathname === '/closed') {
        closed.push(JSON.parse(String(init.body)).conversationId);
        return response(200, { ok: true });
      }
      return response(404, {});
    });
    const worker = loadWorker({ local, session, fetch });
    const conversationId = '11111111-2222-3333-4444-555555555555';

    await worker.send(
      {
        type: 'events',
        conversationId,
        entries: [{ conversationId, event: { kind: 'progress', time: Date.now(), text: 'still here' } }]
      },
      12
    );
    await worker.navigateTab(12, 'https://example.com/elsewhere');

    expect(closed).toEqual([conversationId]);
    expect(session.data.tabConversations).toEqual({});
  });

  /**
   * Typing chatgpt.com into a Prime's tab used to leave that chat bound to the tab until some
   * later chat happened to be given an id there, so the app never heard the page was gone and
   * never reopened it (2026-09-03). A full document load of any ChatGPT URL that is concretely
   * not the chat's own is the chat leaving; its own URL is the ambiguous reload it always was.
   */
  it('closes a conversation when its tab does a full navigation to another ChatGPT URL', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const closed: string[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/events') return response(200, { sessionId: 'session', stored: 1 });
      if (url.pathname === '/closed') {
        closed.push(JSON.parse(String(init.body)).conversationId);
        return response(200, { ok: true });
      }
      return response(200, {});
    });
    const worker = loadWorker({ local, session, fetch });
    const conversationId = '11111111-2222-3333-4444-555555555555';

    await worker.send({ type: 'bind', conversationId }, 12);
    // A reload of the chat's own URL is not a departure.
    await worker.navigateTab(12, `https://chatgpt.com/c/${conversationId}`);
    expect(closed).toEqual([]);
    expect(session.data.tabConversations).toEqual({ '12': conversationId });

    await worker.navigateTab(12, 'https://chatgpt.com/');
    expect(closed).toEqual([conversationId]);
    expect(session.data.tabConversations).toEqual({});
  });

  it('lets terminal navigation beat a delayed message from the dying document', async () => {
    const conversationId = '11111111-2222-3333-4444-555555555555';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea({ tabConversations: { '12': conversationId } });
    // Force both handlers through the same cold-worker load window. The browser event is
    // delivered first; stale content IPC arrives while storage is still resolving.
    session.lagMs = 40;
    const closed: string[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/closed') {
        closed.push(JSON.parse(String(init.body)).conversationId);
        return response(200, { ok: true });
      }
      if (url.pathname === '/activity') return response(200, { sessionId: 'should-not-be-called', stream: [] });
      return response(200, {});
    });
    const worker = loadWorker({ local, session, fetch });

    const leaving = worker.navigateTab(12, 'https://example.com/elsewhere');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stale = await worker.send({ type: 'activity', conversationId, since: 0 }, 12);
    await leaving;
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(stale).toMatchObject({ ok: false, error: 'tab_closed' });
    expect(closed).toEqual([conversationId]);
    expect(session.data.tabConversations).toEqual({});
    expect(fetch.mock.calls.some(([input]) => new URL(String(input)).pathname === '/activity')).toBe(false);
  });

  it('rejects the old document after an external round trip and lets only the new document own the tab', async () => {
    const a = '11111111-2222-3333-4444-555555555555';
    const b = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const closed: string[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/closed') {
        closed.push(JSON.parse(String(init.body)).conversationId);
        return response(200, { ok: true });
      }
      if (url.pathname === '/activity') return response(200, { sessionId: 'session', stream: [] });
      return response(200, {});
    });
    const worker = loadWorker({ local, session, fetch });
    const oldDocument = 'document-12-0';

    await worker.send({ type: 'bind', conversationId: a }, 12, oldDocument);
    await worker.navigateTab(12, 'https://example.com/away');
    await worker.navigateTab(12, `https://chatgpt.com/c/${b}`);

    expect(await worker.send({ type: 'activity', conversationId: a, since: 0 }, 12, oldDocument)).toMatchObject({
      ok: false,
      error: 'stale_document'
    });
    expect(await worker.send({ type: 'bind', conversationId: b }, 12)).toMatchObject({ ok: true });
    expect(session.data.tabConversations).toEqual({ '12': b });
    expect(closed).toEqual([a]);
  });

  it('tombstones a direct ChatGPT document navigation before the replacement document registers', async () => {
    const a = '11111111-2222-3333-4444-555555555555';
    const b = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const calls: string[] = [];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      calls.push(url.pathname);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/activity') return response(200, { sessionId: 'session', stream: [] });
      return response(200, { ok: true });
    });
    const worker = loadWorker({ local, session, fetch });
    const oldDocument = 'document-19-0';

    await worker.send(
      {
        type: 'events',
        conversationId: null,
        entries: [{ conversationId: null, event: { kind: 'user_message', time: 1, text: 'belongs only to A' } }]
      },
      19,
      oldDocument
    );
    await worker.send({ type: 'bind', conversationId: a }, 19, oldDocument);

    const navigating = worker.navigateTab(19, `https://chatgpt.com/c/${b}`);
    const dying = await worker.send({ type: 'activity', conversationId: a, since: 0 }, 19, oldDocument);
    await navigating;

    expect(dying).toMatchObject({ ok: false, error: 'tab_closed' });
    expect(calls).not.toContain('/activity');
    expect(await worker.send({ type: 'bind', conversationId: b }, 19)).toMatchObject({ ok: true, bound: 0 });
    expect(journalOf(session)).toEqual([]);
    expect(session.data.tabConversations).toEqual({ '19': b });
    expect(calls).toContain('/closed');
  });

  it('does not let the dying document revoke its terminal lease while Chrome is still navigating', async () => {
    const a = '11111111-2222-3333-4444-555555555555';
    const b = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const calls: string[] = [];
    const target = `https://chatgpt.com/c/${b}`;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      calls.push(url.pathname);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/activity') return response(200, { sessionId: 'session', stream: [] });
      return response(200, { ok: true });
    });
    const worker = loadWorker({
      local,
      session,
      fetch,
      // During a real navigation Chrome can still deliver IPC from the old document while
      // tabs.get already describes the destination. That message is not evidence the
      // navigation was a false-positive terminal prediction.
      tabsGet: vi.fn(async (tabId) => ({ id: tabId, url: target, pendingUrl: target, status: 'loading' }))
    });
    const oldDocument = 'document-31-0';

    await worker.send({ type: 'bind', conversationId: a }, 31, oldDocument);
    const navigating = worker.navigateTab(31, target);
    const dying = await worker.send({ type: 'activity', conversationId: a, since: 0 }, 31, oldDocument);
    await navigating;

    expect(dying).toMatchObject({ ok: false, error: 'tab_closed' });
    expect(calls).not.toContain('/activity');
    expect(await worker.send({ type: 'bind', conversationId: b }, 31)).toMatchObject({ ok: true });
  });

  it('reopens a speculative terminal lease once Chrome proves the original document is settled', async () => {
    const a = '11111111-2222-3333-4444-555555555555';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const calls: string[] = [];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      calls.push(url.pathname);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/activity') return response(200, { sessionId: 'session', stream: [] });
      return response(200, { ok: true });
    });
    const worker = loadWorker({
      local,
      session,
      fetch,
      tabsGet: vi.fn(async (tabId) => ({ id: tabId, url: `https://chatgpt.com/c/${a}`, status: 'complete' }))
    });
    const documentId = 'document-32-0';

    await worker.send({ type: 'bind', conversationId: a }, 32, documentId);
    // Chrome emitted a speculative loading transition but the navigation was cancelled or
    // otherwise never replaced this document. Once tabs.get reports the page settled again,
    // its next message is the evidence that should reopen the lease.
    await worker.startTabNavigation(32, `https://chatgpt.com/c/${a}`);
    const recovered = await worker.send({ type: 'activity', conversationId: a, since: 0 }, 32, documentId);

    expect(recovered).toMatchObject({ ok: true });
    expect(calls).toContain('/activity');
  });

  it('blocks the dying reload document without closing the same conversation', async () => {
    const conversationId = '11111111-2222-3333-4444-555555555555';
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const closed: string[] = [];
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/closed') closed.push(JSON.parse(String(init.body)).conversationId);
      return response(200, { ok: true });
    });
    const worker = loadWorker({ local, session, fetch });
    const oldDocument = 'document-27-0';

    await worker.send({ type: 'bind', conversationId }, 27, oldDocument);
    const reloading = worker.navigateTab(27, `https://chatgpt.com/c/${conversationId}`);
    const dying = await worker.send({ type: 'activity', conversationId, since: 0 }, 27, oldDocument);
    await reloading;
    expect(dying).toMatchObject({ ok: false, error: 'tab_closed' });

    expect(await worker.send({ type: 'bind', conversationId }, 27)).toMatchObject({ ok: true });
    expect(session.data.tabConversations).toEqual({ '27': conversationId });
    expect(closed).toEqual([]);
  });

  it('keeps a terminal document tombstone across service-worker restart', async () => {
    const conversationId = '11111111-2222-3333-4444-555555555555';
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    const oldDocument = 'document-44-old';
    const first = loadWorker({ local, session });
    await first.send({ type: 'bind', conversationId }, 44, oldDocument);
    await first.navigateTab(44, 'https://example.com/away');

    const restarted = loadWorker({ local, session });
    expect(
      await restarted.send({ type: 'compact', conversationId, resume: true }, 44, oldDocument)
    ).toMatchObject({ ok: false, error: 'tab_closed' });

    const newDocument = 'document-44-new';
    expect(await restarted.registerTab(44, newDocument)).toMatchObject({ ok: true });
    expect(await restarted.send({ type: 'bind', conversationId }, 44, newDocument)).toMatchObject({ ok: true });
  });

  it('does not bind an abandoned fresh chat into a later chat that reuses the tab', async () => {
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    const worker = loadWorker({ local, session });

    await worker.send(
      {
        type: 'events',
        entries: [{ conversationId: null, event: { kind: 'user_message', time: Date.now(), text: 'chat A opening' } }]
      },
      12
    );
    expect(journalOf(session)).toHaveLength(1);

    await worker.navigateTab(12, 'https://example.com/abandoned');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(journalOf(session)).toEqual([]);

    // A later real ChatGPT navigation is a new document and clears the terminal tombstone.
    await worker.navigateTab(12, 'https://chatgpt.com/');
    const bound = await worker.send({ type: 'bind', conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }, 12);
    expect(bound).toMatchObject({ ok: true, bound: 0 });
    expect(journalOf(session)).toEqual([]);
  });

  it('stays inside the count budget and leaves an explicit gap when progress has to be discarded', async () => {
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    const worker = loadWorker({ local, session });
    const conversationId = '11111111-2222-3333-4444-555555555555';
    const entries = Array.from({ length: 4200 }, (_, index) => ({
      conversationId,
      event: { kind: 'progress', time: Date.now(), text: `progress ${index}` }
    }));

    await worker.send({ type: 'events', entries });
    const journal = journalOf(session);
    expect(journal.length).toBeLessThanOrEqual(4000);
    expect(journal.some((entry) => entry.gap === true && /progress line\(s\).*dropped/.test(entry.event.text))).toBe(true);
  });

  it('keeps queue-pressure gap evidence scoped to every affected chat and provisional route', async () => {
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    const worker = loadWorker({ local, session });
    const chatA = 'aaaaaaaa-1111-2222-3333-444444444444';
    const chatB = 'bbbbbbbb-1111-2222-3333-444444444444';
    const tabId = 42;
    const provisional = `tab-${tabId}:document-${tabId}-0`;
    const entries = Array.from({ length: 4200 }, (_, index) => ({
      conversationId: index % 3 === 0 ? chatA : index % 3 === 1 ? chatB : null,
      event: { kind: 'progress', time: Date.now(), text: `progress ${index}` }
    }));

    await worker.send({ type: 'events', entries }, tabId);
    let journal = journalOf(session);
    const gaps = journal.filter((entry) => entry.gap === true);
    expect(gaps.some((entry) => entry.conversationId === chatA && /progress line\(s\).*dropped/.test(entry.event.text))).toBe(true);
    expect(gaps.some((entry) => entry.conversationId === chatB && /progress line\(s\).*dropped/.test(entry.event.text))).toBe(true);
    expect(gaps.some((entry) => entry.conversationId === null && entry.provisional === provisional)).toBe(true);

    const freshChat = 'cccccccc-1111-2222-3333-444444444444';
    await worker.send({ type: 'bind', conversationId: freshChat }, tabId);
    journal = journalOf(session);
    expect(journal.some((entry) => entry.gap === true && entry.conversationId === freshChat && entry.provisional === null)).toBe(true);
    expect(journal.some((entry) => entry.gap === true && entry.conversationId === null && entry.provisional === provisional)).toBe(false);
  });

  it('keeps essential-loss markers scoped to each affected conversation', async () => {
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    const worker = loadWorker({ local, session });
    const chatA = 'dddddddd-1111-2222-3333-444444444444';
    const chatB = 'eeeeeeee-1111-2222-3333-444444444444';
    const entries = Array.from({ length: 4200 }, (_, index) => ({
      conversationId: index % 2 === 0 ? chatA : chatB,
      event: { kind: 'user_message', time: Date.now(), text: `essential ${index}` }
    }));

    await worker.send({ type: 'events', entries });
    const gaps = journalOf(session).filter((entry) => entry.gap === true && entry.event.kind === 'chat_error');
    expect(gaps.some((entry) => entry.conversationId === chatA && /observation\(s\).*lost/.test(entry.event.text))).toBe(true);
    expect(gaps.some((entry) => entry.conversationId === chatB && /observation\(s\).*lost/.test(entry.event.text))).toBe(true);
  });

  it('stays inside the journal byte budget under large observations', async () => {
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    const worker = loadWorker({ local, session });
    const conversationId = '99999999-8888-7777-6666-555555555555';
    // Four UTF-8 bytes but only two UTF-16 code units each. The old string-length budget
    // undercounted this journal by half and could acknowledge more than Chrome could store.
    const blob = '🧠'.repeat(2500);
    const entries = Array.from({ length: 1200 }, (_, index) => ({
      conversationId,
      event: { kind: 'progress', time: Date.now(), text: `${index}:${blob}` }
    }));

    await worker.send({ type: 'events', entries });
    const journal = journalOf(session);
    expect(Buffer.byteLength(JSON.stringify(journal), 'utf8')).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(journal.some((entry) => entry.gap === true)).toBe(true);
  });

  it('replaces a single unhalvable 413 observation with an explicit durable gap', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const session = new FakeStorageArea();
    const received: any[] = [];
    let rejected = false;
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/events') {
        const body = JSON.parse(String(init.body));
        if (!rejected) {
          rejected = true;
          return response(413, { error: 'body_too_large' });
        }
        received.push(...body.events);
        return response(200, { ok: true });
      }
      return response(200, {});
    });
    const worker = loadWorker({ local, session, fetch });

    await worker.send({
      type: 'events',
      conversationId: '11111111-2222-3333-4444-555555555555',
      entries: [{
        conversationId: '11111111-2222-3333-4444-555555555555',
        event: { kind: 'assistant_message', time: 1, text: 'x'.repeat(600_000) }
      }]
    });

    expect(journalOf(session)).toEqual([]);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ kind: 'chat_error' });
    expect(received[0].text).toMatch(/too large.*explicit gap/i);
  });

  it('tightens and retries when Chrome rejects a session-storage write', async () => {
    const local = new FakeStorageArea();
    const session = new FakeStorageArea();
    // Below the journal's normal 4 MiB target but above its tightened 3 MiB target,
    // purely to force the "write rejected → compact harder → retry" path.
    session.maxBytes = 3_500_000;
    const worker = loadWorker({ local, session });
    const conversationId = 'abababab-cdcd-efef-1212-343434343434';
    const entries = Array.from({ length: 3200 }, (_, index) => ({
      conversationId,
      event: { kind: 'progress', time: Date.now(), text: `${index}:${'y'.repeat(1500)}` }
    }));

    const reply = await worker.send({ type: 'events', entries });
    expect(reply.durable).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(session.data), 'utf8')).toBeLessThanOrEqual(3_500_000);
  });
});

// ---------------------------------------------------------------- connecting

/**
 * How this browser gets, keeps and gives up a credential.
 *
 * All three of these were the same shape of bug: a decision taken once being quietly
 * retaken a couple of seconds later by a poll that runs in every open tab.
 */
describe('extension connection', () => {
  /** Records every request the worker makes, and answers them the way the app would. */
  function app(): {
    calls: string[];
    fetch: (input: string, init?: Record<string, unknown>) => Promise<any>;
    tokens: number;
  } {
    const state = {
      calls: [] as string[],
      tokens: 0,
      async fetch(input: string) {
        state.calls.push(input);
        if (input.endsWith('/hello')) return response(200, { app: 'chat-on-steroids', paired: true });
        if (input.endsWith('/pair')) {
          state.tokens++;
          return response(200, { token: `token-${state.tokens}` });
        }
        return response(200, {});
      }
    };
    return state;
  }

  /**
   * `/pair` mints a fresh credential and invalidates the one before it, so two callers
   * arriving together do not get two tokens — they get one working token and one that
   * has already been revoked, and then each 401 provisions again.
   */
  it('mints one token however many callers ask at once', async () => {
    const server = app();
    const worker = loadWorker({ local: new FakeStorageArea(), session: new FakeStorageArea(), fetch: server.fetch });

    await Promise.all([
      worker.send({ type: 'status' }),
      worker.send({ type: 'status' }),
      worker.send({ type: 'status' }),
      worker.send({ type: 'status' })
    ]);
    expect(server.tokens).toBe(1);
  });

  /**
   * A `/hello` in front of every authenticated request doubled the traffic of a poll that
   * already runs every two seconds in every open tab, against a 900/min budget.
   */
  it('forwards an exact live request ownership handshake and returns the app read-back', async () => {
    const conversationId = 'abababab-cdcd-efef-1212-343434343434';
    const requestId = 'f0f00009-1111-4111-8111-111111111111';
    let body: any = null;
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/correlations') {
        body = JSON.parse(String(init.body));
        return response(200, {
          ok: true,
          conversationId,
          sessionId: '2026-08-21-live',
          requestIds: [requestId],
          confirmed: [requestId],
          complete: true
        });
      }
      return response(404, {});
    });
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
      session: new FakeStorageArea(),
      fetch,
      tabsGet: async (id) => ({ id, url: `https://chatgpt.com/c/${conversationId}` })
    });

    const reply = await worker.send({
      type: 'correlate',
      conversationId,
      agent: 'worker-3',
      agentCommandId: 'command-worker-3',
      calls: [{ messageId: 'request-message', tool: 'exec_command', order: 0, answered: false, requestId }]
    });

    expect(body).toMatchObject({
      conversationId,
      agent: 'worker-3',
      agentCommandId: 'command-worker-3',
      calls: [expect.objectContaining({ requestId, messageId: 'request-message' })]
    });
    expect(reply).toMatchObject({
      ok: true,
      status: 200,
      data: { conversationId, confirmed: [requestId], complete: true }
    });
  });

  it('does not publish request ownership from a document on another conversation route', async () => {
    const conversationId = 'abababab-cdcd-efef-1212-343434343434';
    const otherConversationId = '11111111-2222-3333-4444-555555555555';
    const requested: string[] = [];
    const fetch = vi.fn(async (input: string) => {
      const pathname = new URL(input).pathname;
      requested.push(pathname);
      return pathname === '/hello'
        ? response(200, { app: 'chat-on-steroids', paired: true })
        : response(200, { ok: true });
    });
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
      session: new FakeStorageArea(),
      fetch,
      tabsGet: async (id) => ({ id, url: `https://chatgpt.com/c/${otherConversationId}` })
    });

    await expect(worker.send({
      type: 'correlate',
      conversationId,
      calls: [{ messageId: 'request-message', tool: 'exec_command', order: 0, answered: false,
        requestId: 'f0f00009-1111-4111-8111-111111111111' }]
    })).resolves.toMatchObject({ ok: false, error: 'stale_document' });
    expect(requested).not.toContain('/correlations');
  });

  it('does not re-ask where the app is before every single request', async () => {
    const server = app();
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const worker = loadWorker({ local, session: new FakeStorageArea(), fetch: server.fetch });

    for (let n = 0; n < 5; n++) {
      await worker.send({ type: 'activity', conversationId: 'abababab-cdcd-efef-1212-343434343434', since: 0 });
    }
    const hellos = server.calls.filter((url) => url.endsWith('/hello'));
    expect(hellos.length).toBeLessThanOrEqual(1);
    expect(server.calls.filter((url) => url.includes('/activity'))).toHaveLength(5);
  });

  it('stays disconnected once it has been disconnected', async () => {
    const server = app();
    const local = new FakeStorageArea();
    const worker = loadWorker({ local, session: new FakeStorageArea(), fetch: server.fetch });

    await worker.send({ type: 'status' });
    expect(server.tokens).toBe(1);

    await worker.send({ type: 'unpair' });
    expect(local.data.disconnected).toBe(true);

    // The two things that used to undo it: the next poll from a tab, and opening the
    // popup to check. Neither is a request to connect.
    const activity = await worker.send({
      type: 'activity',
      conversationId: 'abababab-cdcd-efef-1212-343434343434',
      since: 0
    });
    expect(activity.ok).toBe(false);
    expect(activity.error).toBe('disconnected');
    const status = await worker.send({ type: 'status' });
    expect(status.paired).toBe(false);
    expect(status.disconnected).toBe(true);
    expect(server.tokens).toBe(1);
  });

  it('does not silently re-pair after the app explicitly disconnects this browser', async () => {
    let pairCalls = 0;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/pair') {
        pairCalls++;
        return response(200, { token: 'should-never-be-minted' });
      }
      if (url.pathname === '/activity') return response(401, { error: 'browser_disconnected' });
      return response(404, {});
    });
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const worker = loadWorker({ local, session: new FakeStorageArea(), fetch });

    const activity = await worker.send({
      type: 'activity',
      conversationId: 'abababab-cdcd-efef-1212-343434343434',
      since: 0
    });

    expect(activity).toMatchObject({ ok: false, status: 401, error: 'disconnected' });
    expect(local.data.token).toBeNull();
    expect(local.data.disconnected).toBe(true);
    expect(pairCalls).toBe(0);

    // Opening the popup after the failed poll is observation, not reconnect intent.
    expect(await worker.send({ type: 'status' })).toMatchObject({ paired: false, disconnected: true });
    expect(pairCalls).toBe(0);
  });

  it('mirrors an app-side disconnect from hello before the popup can report a stale pair', async () => {
    let pairCalls = 0;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') {
        return response(200, { app: 'chat-on-steroids', paired: false, disconnected: true });
      }
      if (url.pathname === '/pair') {
        pairCalls++;
        return response(200, { token: 'must-not-auto-pair' });
      }
      return response(404, {});
    });
    const local = new FakeStorageArea({ port: 8765, token: 'old-token' });
    const worker = loadWorker({ local, session: new FakeStorageArea(), fetch });

    expect(await worker.send({ type: 'status' })).toMatchObject({
      connected: true,
      paired: false,
      disconnected: true
    });
    expect(local.data.token).toBeNull();
    expect(local.data.disconnected).toBe(true);
    expect(pairCalls).toBe(0);
  });

  it('does not let an older in-flight connect undo a later Disconnect', async () => {
    let releasePair!: () => void;
    let pairStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      pairStarted = resolve;
    });
    const pairGate = new Promise<void>((resolve) => {
      releasePair = resolve;
    });
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: false });
      if (url.pathname === '/pair') {
        pairStarted();
        await pairGate;
        return response(200, { token: 'late-token' });
      }
      return response(200, {});
    });
    const local = new FakeStorageArea();
    const worker = loadWorker({ local, session: new FakeStorageArea(), fetch });

    // Status auto-connects a never-paired browser. Disconnect wins when the user clicks it
    // after that request has already left, even if the old /pair answer arrives afterwards.
    const connecting = worker.send({ type: 'status' });
    await started;
    expect(await worker.send({ type: 'unpair' })).toMatchObject({ ok: true });
    expect(local.data.disconnected).toBe(true);
    releasePair();
    await connecting;

    expect(local.data.token).toBeNull();
    expect(local.data.disconnected).toBe(true);
    expect(await worker.send({ type: 'status' })).toMatchObject({ paired: false, disconnected: true });
  });

  /** Persisted in `local`, not `session`: a choice a restart undoes is not a choice. */
  it('is still disconnected after the worker has been shut down and restarted', async () => {
    const server = app();
    const local = new FakeStorageArea();
    const first = loadWorker({ local, session: new FakeStorageArea(), fetch: server.fetch });
    await first.send({ type: 'status' });
    await first.send({ type: 'unpair' });

    const second = loadWorker({ local, session: new FakeStorageArea(), fetch: server.fetch });
    expect((await second.send({ type: 'status' })).disconnected).toBe(true);
    expect(server.tokens).toBe(1);
  });

  it('connects again when the user asks it to, and only then', async () => {
    const pairBodies: unknown[] = [];
    const server = app();
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      if (input.endsWith('/pair')) pairBodies.push(JSON.parse(String(init.body ?? '{}')));
      return server.fetch(input, init);
    });
    const local = new FakeStorageArea();
    const worker = loadWorker({ local, session: new FakeStorageArea(), fetch });
    await worker.send({ type: 'status' });
    await worker.send({ type: 'unpair' });

    expect(await worker.send({ type: 'pair' })).toMatchObject({ ok: true });
    const status = await worker.send({ type: 'status' });
    expect(status.paired).toBe(true);
    expect(status.disconnected).toBe(false);
    expect(local.data.disconnected).toBe(false);
    expect(pairBodies).toEqual([{ reuse: true }, { reconnect: true }]);
  });

  it('forces an immediate overwrite in known and newly discovered ChatGPT tabs', async () => {
    const local = new FakeStorageArea({ port: 8765, token: 'paired-token' });
    const worker = loadWorker({ local, session: new FakeStorageArea(), fetch: app().fetch });
    await worker.send({ type: 'bind', conversationId: '11111111-2222-3333-4444-555555555555' }, 11);
    await worker.send({ type: 'bind', conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }, 12);
    worker.tabsQuery.mockResolvedValueOnce([{ id: 12 }, { id: 13 }]);

    const result = await worker.send({ type: 'overwriteNow' });

    expect(result).toMatchObject({ ok: true, tabs: 3, attempted: 3 });
    expect(worker.tabsSendMessage).toHaveBeenCalledTimes(3);
    expect(worker.tabsSendMessage).toHaveBeenCalledWith(11, { type: 'clf-overwrite-now' });
    expect(worker.tabsSendMessage).toHaveBeenCalledWith(12, { type: 'clf-overwrite-now' });
    expect(worker.tabsSendMessage).toHaveBeenCalledWith(13, { type: 'clf-overwrite-now' });
  });
});

/**
 * A CSS `animation` naming keyframes nobody wrote is not an error. The declaration parses,
 * the name resolves to nothing, and the element simply appears — which is how the settings
 * menu and the hover bubble both shipped with `clf-pop-in` on them and no fade at all,
 * beside a page whose own popovers fade. Nothing in the browser will ever say so, so this
 * asks the stylesheet the question instead: everything it animates, it defines.
 */
describe('the overlay stylesheet', () => {
  it('defines every animation it asks for', async () => {
    const css = await fs.readFile(path.join(process.cwd(), 'extension', 'overlay.css'), 'utf8');
    const defined = new Set([...css.matchAll(/@keyframes\s+([\w-]+)/g)].map((match) => match[1]!));
    // Every animation this stylesheet owns is namespaced, so the name is the one token in
    // the shorthand that starts with `clf-`; durations, easings and `none` are not.
    const used = new Set(
      [...css.matchAll(/^[ 	]*animation(?:-name)?[ 	]*:([^;]+);/gm)]
        .flatMap((match) => match[1]!.split(/[\s,]+/))
        .filter((token) => token.startsWith('clf-'))
    );

    expect(used.size, 'the stylesheet animates nothing — has the namespace changed?').toBeGreaterThan(0);
    expect([...used].filter((name) => !defined.has(name))).toEqual([]);
  });

  it('wraps long recorded call lines inside their disclosure panel', async () => {
    const css = await fs.readFile(path.join(process.cwd(), 'extension', 'overlay.css'), 'utf8');
    const rule = /\.clf-stream-recorded-detail\s+pre\s*\{([^}]+)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/white-space:\s*pre-wrap/);
    expect(rule).toMatch(/overflow-wrap:\s*anywhere/);
    expect(rule).toMatch(/overflow:\s*auto/);
  });
});

/**
 * The one request this worker makes that waits on a model rather than on the app.
 *
 * A goal written on a New Chat has no conversation to stream a draft onto, so `/goal/open`
 * holds the connection open for a whole OpenRouter completion — which the app allows 180s
 * for. This worker allowed every request ten seconds. A completion that took longer was
 * therefore abandoned here while the app went on to finish it: the account was billed for an
 * answer, the reply arrived with nobody left to receive it, and the page reported the
 * platform's opaque "signal is aborted without reason" and stopped. That is the shape these
 * tests pin — the deadline, and what a deadline is allowed to mean.
 */
describe('the goal opening, which waits on a model', () => {
  const paired = { port: 8765, token: 'paired-token' };

  /** A worker whose `/goal/open` never answers on its own, and the signal it was handed. */
  function hangingApp() {
    const seen: { signal: AbortSignal | null } = { signal: null };
    const fetch = vi.fn(async (input: string, init: Record<string, unknown> = {}) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/goal/open') {
        const signal = init.signal as AbortSignal;
        seen.signal = signal;
        return await new Promise<ReturnType<typeof response>>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return response(404, {});
    });
    return { fetch, seen };
  }

  it('waits past the ordinary request deadline, because the app is still allowed to answer', async () => {
    vi.useFakeTimers();
    try {
      const { fetch, seen } = hangingApp();
      const worker = loadWorker({ local: new FakeStorageArea(paired), session: new FakeStorageArea(), fetch });
      await worker.registerTab(5);
      const pending = worker.send({ type: 'goal_open', text: 'ship the release' }, 5);

      // Comfortably past the ten seconds every other route gets, and still inside the 180s
      // the app itself allows the model. Giving up here is the whole bug.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(seen.signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(120_000);
      const reply = await pending;
      // Past the app's own deadline it does end — but as a deadline, not as prose, and as
      // something worth asking again rather than a verdict.
      expect(reply).toMatchObject({ ok: false, status: 0, retryable: true });
      expect(String(reply.error)).toContain('took too long');
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * The deadline this worker enforces has to stay above the one the app enforces, or the app's
   * own error handling never gets to speak. Read from both files rather than restated, because
   * the regression was precisely the two numbers drifting apart.
   */
  it('keeps its deadline above the app’s own model timeout', async () => {
    const goalSource = await fs.readFile(path.join(process.cwd(), 'src', 'main', 'goal.ts'), 'utf8');
    const appMs = Number(/const REQUEST_TIMEOUT_MS = ([\d_]+);/.exec(goalSource)?.[1]?.replace(/_/g, ''));
    const workerMs = Number(
      /const MODEL_REQUEST_TIMEOUT_MS = ([\d_]+);/.exec(backgroundSource)?.[1]?.replace(/_/g, '')
    );
    expect(Number.isFinite(appMs)).toBe(true);
    expect(workerMs).toBeGreaterThan(appMs);
    // And it is the goal opening that spends it. Nothing else here waits on a model.
    expect(backgroundSource).toContain("await call('/goal/open', {\n      method: 'POST',\n      timeoutMs: MODEL_REQUEST_TIMEOUT_MS,");
    // A ChatGPT helper may take longer than that (#2033); the page's opening message stays capped.
    const bridgeSource = await fs.readFile(path.join(process.cwd(), 'src', 'main', 'bridge.ts'), 'utf8');
    expect(bridgeSource).toContain('await draftOpeningMessage(text, opening, undefined, undefined, REQUEST_TIMEOUT_MS)');
  });
});


it.each(['matching', 'wrong-document', 'unsafe-draft', 'newer-navigation', 'pinned', 'pinned-before-proof', 'pinned-during-proof'])('retires a cancelled helper only under its exact safe claim: %s', async scenario => {
  const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const tab = { id: 71, url: `https://chatgpt.com/c/${conversationId}`, active: false, pinned: scenario === 'pinned' };
  const claims = [{ id: 'old-input', owner: '71:doc:0', conversationId }, { id: 'new-input', owner: '71:doc:0', conversationId }];
  const tabsRemove = vi.fn();
  const sendMessage = vi.fn(async (..._args: unknown[]) => {
    if (scenario === 'pinned-during-proof') tab.pinned = true;
    return { safe: scenario !== 'unsafe-draft', conversationId, navigationEpoch: 0 };
  });
  const code = backgroundSource.slice(backgroundSource.indexOf('async function pruneManagedTabs('), backgroundSource.indexOf('\nfunction maintain(', backgroundSource.indexOf('async function pruneManagedTabs(')));
  const prune = vm.runInNewContext(`${code}\npruneManagedTabs`, {
    serializeTab: (_id: number, run: () => Promise<unknown>) => run(), tabRemovals: {}, persistLive: async () => undefined,
    cleanConversationId: (id: string) => id, conversationForTab: () => conversationId,
    conversationFromUrl: (url: string) => url.split('/c/')[1], tabDocuments: { '71': scenario === 'wrong-document' ? 'replacement' : 'doc' },
    tabEpochs: { '71': 0 }, ownsDocument: () => true, journalCountForConversation: () => 0,
    tabReply: (...args: unknown[]) => sendMessage(...args),
    chrome: { tabs: { get: async () => ({ ...tab, pinned: tab.pinned || scenario === 'pinned-before-proof', ...(scenario === 'newer-navigation' ? { pendingUrl: 'https://chatgpt.com/' } : {}) }),
      sendMessage, remove: tabsRemove } }
  });
  await prune([tab], { managedConversations: [conversationId], retiredConversations: [conversationId], cancelledDecisionClaims: claims }, new Set(), new Set());
  expect(tabsRemove).toHaveBeenCalledTimes(scenario === 'matching' ? 1 : 0);
  if (scenario === 'matching') expect(sendMessage.mock.calls[0]?.[1]).toMatchObject({ cancelledDecisions: claims });
});

it.each(['idle', 'selected', 'selected-before-proof', 'selected-during-proof', 'draft', 'pinned', 'navigation', 'journal'])('releases an idle page only while its document remains unused: %s', async scenario => {
  const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const tab = { id: 71, url: `https://chatgpt.com/c/${conversationId}`, active: scenario === 'selected', pinned: scenario === 'pinned' };
  const remove = vi.fn();
  const code = backgroundSource.slice(backgroundSource.indexOf('async function pruneManagedTabs('), backgroundSource.indexOf('\nfunction maintain(', backgroundSource.indexOf('async function pruneManagedTabs(')));
  let probed = false;
  const prune = vm.runInNewContext(`${code}\npruneManagedTabs`, {
    serializeTab: (_id: number, run: () => Promise<unknown>) => run(), tabRemovals: {}, persistLive: async () => undefined,
    cleanConversationId: (id: string) => id, conversationForTab: () => conversationId,
    conversationFromUrl: (url: string) => url.split('/c/')[1], tabDocuments: { '71': 'doc' },
    tabEpochs: { '71': 0 }, ownsDocument: () => true,
    journalCountForConversation: () => scenario === 'journal' && probed ? 1 : 0,
    tabReply: async () => {
      probed = true;
      if (scenario === 'selected-during-proof') tab.active = true;
      return { safe: scenario !== 'draft', conversationId, navigationEpoch: 0 };
    },
    chrome: { tabs: { get: async () => ({ ...tab, active: tab.active || scenario === 'selected-before-proof',
      ...(scenario === 'navigation' && probed ? { pendingUrl: 'https://chatgpt.com/' } : {}) }), remove } }
  });
  await prune([tab], { managedConversations: [conversationId] }, new Set(), new Set([conversationId]));
  expect(remove).toHaveBeenCalledTimes(scenario === 'idle' ? 1 : 0);
});

it.each([
  { name: 'just read then switched away', age: 0, close: false },
  { name: 'one millisecond before grace expires', age: 299_999, close: false },
  { name: 'exact grace boundary', age: 300_000, close: true },
  { name: 'old access', age: 600_000, close: true },
  { name: 'absent timestamp', timestamp: undefined, close: true },
  { name: 'invalid timestamp', timestamp: NaN, close: true },
  { name: 'infinite timestamp', timestamp: Infinity, close: true },
  { name: 'zero timestamp', timestamp: 0, close: true },
  { name: 'negative timestamp', timestamp: -1, close: true },
  { name: 'future timestamp', age: -1, close: true },
  { name: 'read and left before proof', age: 600_000, freshAt: 1, close: false },
  { name: 'read and left during proof', age: 600_000, freshAt: 2, close: false },
  { name: 'explicit retired cleanup', age: 0, retired: true, close: true },
  { name: 'surplus copy cleanup', age: 10, duplicate: true, close: true }
])('honors tab-local reading intent without changing separate retirement authority: $name', async scenario => {
  const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const now = 1_800_000_000_000;
  const tab = { id: 71, url: `https://chatgpt.com/c/${conversationId}`, active: false, pinned: false,
    lastAccessed: 'age' in scenario ? now - scenario.age! : scenario.timestamp };
  const remove = vi.fn();
  const proof = vi.fn(async () => ({ safe: true, conversationId, navigationEpoch: 0 }));
  let snapshots = 0;
  const get = vi.fn(async () => ({ ...tab,
    lastAccessed: ++snapshots === scenario.freshAt ? now : tab.lastAccessed }));
  const code = backgroundSource.slice(backgroundSource.indexOf('async function pruneManagedTabs('),
    backgroundSource.indexOf('\nfunction maintain(', backgroundSource.indexOf('async function pruneManagedTabs(')));
  const prune = vm.runInNewContext(`${code}\npruneManagedTabs`, {
    serializeTab: (_id: number, run: () => Promise<unknown>) => run(), tabRemovals: {}, persistLive: async () => undefined,
    Date: { now: () => now },
    cleanConversationId: (id: string) => id, conversationForTab: () => conversationId,
    conversationFromUrl: (url: string) => url.split('/c/')[1], tabDocuments: { '71': 'doc' },
    tabEpochs: { '71': 0 }, ownsDocument: (source: { tab: number }) => source.tab === 71,
    journalCountForConversation: () => 0, tabReply: proof, chrome: { tabs: { get, remove } }
  });
  const policy = { managedConversations: [conversationId], idleCloseAfterMs: 300_000,
    retiredConversations: scenario.retired ? [conversationId] : [],
    conversationActivityAt: { [conversationId]: now - 3_600_000 } };
  const tabs = scenario.duplicate ? [tab, { ...tab, id: 72, lastAccessed: now }] : [tab];
  const remaining = await prune(tabs, policy, new Set(), new Set([conversationId]));
  expect(remove.mock.calls).toEqual(scenario.close ? [[71]] : []);
  expect(remaining.map((held: { id: number }) => held.id)).toEqual(
    scenario.close ? tabs.filter(held => held.id !== 71).map(held => held.id) : tabs.map(held => held.id));
  if (scenario.freshAt === 1) expect(proof).not.toHaveBeenCalled();
  if (scenario.freshAt === 2) expect(proof).toHaveBeenCalledOnce();
  expect(policy.conversationActivityAt[conversationId]).toBe(now - 3_600_000);
});

/**
 * #393, 2026-09-26: an attribution refresh reloaded a page in the middle of its stream, and the
 * turn was lost ("Resume stream unavailable"). Interrupted-response recovery needs a narrower
 * fence: a resumed stream stands down without spending the episode; once the current transport
 * error has disappeared the episode can be retired without navigation; a still-visible error
 * keeps the existing reload recovery.
 */
it.each([
  ['unattributed', { ok: true, draft: false, streaming: true }, 0],
  ['unattributed', { ok: true, draft: false, streaming: true, approval: true }, 0],
  ['unattributed', { ok: true, draft: false, streaming: false }, 1],
  ['unattributed', null, 1],
  ['blind', { ok: true, draft: false, streaming: true }, 0],
  ['blind', { ok: true, draft: false, streaming: false }, 1],
  ['assistant-error', { ok: true, draft: false, streaming: true, assistantError: true }, 1],
  ['assistant-error', { ok: true, draft: false, streaming: true, assistantError: false }, 0],
  ['assistant-error', { ok: true, draft: false, streaming: false, assistantError: true }, 1],
  ['assistant-error', { ok: true, draft: false, streaming: false, assistantError: false }, 0],
  ['assistant-error', { ok: true, draft: false, streaming: false }, 1],
  ['assistant-error', null, 1],
  ['silence', { ok: true, draft: false, streaming: true }, 1],
  // 2026-10-12: a silent chat still showing ChatGPT's transport error is left for Stop + Continue.
  ['silence', { ok: true, draft: false, streaming: true, assistantError: true }, 0],
  ['silence', { ok: true, draft: false, streaming: false, assistantError: false }, 1],
  // With automatic recovery off and no Goal no Continue follows, so the reload stays.
  ['silence', { ok: true, draft: false, streaming: true, assistantError: true }, 1, false]
])('for reason %s and page status %j reloads %i time(s)', async (reason, status, reloads, continueFollows = true) => {
  const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const tab = { id: 76, url: `https://chatgpt.com/c/${conversationId}`, discarded: false, frozen: false };
  const reload = vi.fn();
  const call = vi.fn(async () => ({ ok: true }));
  const source = backgroundSource.slice(backgroundSource.indexOf('async function performBrowserRepairs('),
    backgroundSource.indexOf('\nfunction conversationStillOpen('));
  const repair = vm.runInNewContext(`${source}\nperformBrowserRepairs`, {
    tabConversations: { '76': conversationId }, tabDocuments: { '76': 'live-document' },
    conversationFromUrl, conversationForTab: (value: { url?: string }) => value.url?.split('/c/')[1] ?? null,
    createChatTab: vi.fn(), call, tabReply: async () => status && { ...status, conversationId },
    chrome: { tabs: { query: async () => [tab], reload, get: async () => tab, update: vi.fn() } },
    CHATGPT_TAB_URLS: ['https://chatgpt.com/*']
  });
  await repair([{ conversationId, token: `stream-${reason}`, reason, suspended: false, continueFollows }], {});
  expect(reload).toHaveBeenCalledTimes(reloads);
  const reported = call.mock.calls.map((args: unknown[]) => String(args[0]));
  if ((reason === 'assistant-error' && status?.ok === true && status.streaming !== true &&
      'assistantError' in status && status.assistantError === false) ||
      (reason === 'silence' && continueFollows && status?.ok === true && 'assistantError' in status && status.assistantError === true)) {
    expect(reported.some((url) => url.includes('repaired=') && url.includes('repairAction=preserved'))).toBe(true);
    expect(reported.filter((url) => url.includes('repairFailed='))).toHaveLength(0);
  } else {
    expect(reported.filter((url) => url.includes('repairFailed='))).toHaveLength(1 - reloads);
    // A stream that is running again is a reason to wait, and the app is told so (not "Reload failed").
    if (reloads === 0) {
      const failure = reported.find((url) => url.includes('repairFailed='))!;
      expect(failure).toContain('&why=streaming');
      expect(new URL(failure, 'http://localhost').searchParams.get('approval')).toBe(
        status && 'approval' in status && status.approval === true ? '1' : null
      );
    }
  }
});

it.each([true, false])('rejects another chat from the repair page check (streaming=%s)', async streaming => {
  const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const otherChat = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  const tab = { id: 76, url: `https://chatgpt.com/c/${conversationId}` };
  const reload = vi.fn();
  const call = vi.fn(async () => ({ ok: true }));
  const source = backgroundSource.slice(backgroundSource.indexOf('async function performBrowserRepairs('),
    backgroundSource.indexOf('\nfunction conversationStillOpen('));
  const repair = vm.runInNewContext(`${source}\nperformBrowserRepairs`, {
    tabConversations: { '76': conversationId }, tabDocuments: { '76': 'live-document' },
    conversationFromUrl, conversationForTab: (value: { url?: string }) => value.url?.split('/c/')[1] ?? null,
    createChatTab: vi.fn(), call,
    tabReply: async () => {
      // The selected tab changes chat while the page-status request is in flight.
      tab.url = `https://chatgpt.com/c/${otherChat}`;
      return { ok: true, conversationId: otherChat, streaming, approval: true };
    },
    chrome: { tabs: { query: async () => [tab], reload, get: async () => tab, update: vi.fn() } },
    CHATGPT_TAB_URLS: ['https://chatgpt.com/*']
  });
  await repair([{ conversationId, token: 'switched-chat', reason: 'unattributed' }], {});
  expect(reload).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledExactlyOnceWith('/status?repairFailed=switched-chat&repairAction=reloaded&why=changed&detail=other-chat');
});

it('leaves a Temporary Chat open when recovery would reload it', async () => {
  const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const tab = { id: 76, url: `https://chatgpt.com/c/${conversationId}?temporary-chat=true` };
  const reload = vi.fn();
  const call = vi.fn(async () => ({ ok: true }));
  const source = backgroundSource.slice(backgroundSource.indexOf('async function performBrowserRepairs('),
    backgroundSource.indexOf('\nfunction conversationStillOpen('));
  const repair = vm.runInNewContext(`${source}\nperformBrowserRepairs`, {
    URL,
    tabConversations: { '76': conversationId }, tabDocuments: { '76': 'live-document' },
    conversationFromUrl, conversationForTab: (value: { url?: string }) => new URL(value.url!).pathname.split('/c/')[1] ?? null,
    createChatTab: vi.fn(), call, tabReply: async () => ({ ok: true, conversationId, streaming: false, assistantError: false }),
    chrome: { tabs: { query: async () => [tab], reload, get: async () => tab, update: vi.fn() } },
    CHATGPT_TAB_URLS: ['https://chatgpt.com/*']
  });

  await repair([{ conversationId, token: 'temporary-repair', reason: 'unattributed' }], {});

  expect(reload).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledExactlyOnceWith('/status?repaired=temporary-repair&repairAction=preserved&preservedFor=temporary-chat');
});

it('keeps the temporary destination URL when a normal tab starts navigating there', async () => {
  const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const tab = { id: 76, url: `https://chatgpt.com/c/${conversationId}`,
    pendingUrl: `https://chatgpt.com/c/${conversationId}?temporary-chat=true` };
  const reload = vi.fn();
  const call = vi.fn(async () => ({ ok: true }));
  const source = backgroundSource.slice(backgroundSource.indexOf('async function performBrowserRepairs('),
    backgroundSource.indexOf('\nfunction conversationStillOpen('));
  const repair = vm.runInNewContext(`${source}\nperformBrowserRepairs`, {
    tabConversations: { '76': conversationId }, tabDocuments: { '76': 'live-document' },
    conversationFromUrl, conversationForTab: (value: { url?: string }) => value.url?.split('/c/')[1]?.split(/[?#]/)[0] ?? null,
    createChatTab: vi.fn(), call,
    tabReply: async () => ({ ok: true, conversationId, streaming: false, assistantError: false }),
    chrome: { tabs: { query: async () => [tab], reload, get: async () => tab, update: vi.fn() } },
    CHATGPT_TAB_URLS: ['https://chatgpt.com/*']
  });

  await repair([{ conversationId, token: 'temporary-navigation', reason: 'unattributed' }], {});

  expect(reload).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledExactlyOnceWith('/status?repaired=temporary-navigation&repairAction=preserved&preservedFor=temporary-chat');
});

it('keeps a Temporary Chat open when its pending destination is a regular chat', async () => {
  const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const tab = { id: 76,
    url: `https://chatgpt.com/c/${conversationId}?temporary-chat=true`,
    pendingUrl: `https://chatgpt.com/c/${conversationId}` };
  const reload = vi.fn();
  const call = vi.fn(async () => ({ ok: true }));
  const source = backgroundSource.slice(backgroundSource.indexOf('async function performBrowserRepairs('),
    backgroundSource.indexOf('\nfunction conversationStillOpen('));
  const repair = vm.runInNewContext(`${source}\nperformBrowserRepairs`, {
    tabConversations: { '76': conversationId }, tabDocuments: { '76': 'live-document' },
    conversationFromUrl, conversationForTab: (value: { url?: string }) => value.url?.split('/c/')[1]?.split(/[?#]/)[0] ?? null,
    createChatTab: vi.fn(), call,
    tabReply: async () => ({ ok: true, conversationId, streaming: false, assistantError: false }),
    chrome: { tabs: { query: async () => [tab], reload, get: async () => tab, update: vi.fn() } },
    CHATGPT_TAB_URLS: ['https://chatgpt.com/*']
  });

  await repair([{ conversationId, token: 'leaving-temporary-chat', reason: 'unattributed' }], {});

  expect(reload).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledExactlyOnceWith('/status?repaired=leaving-temporary-chat&repairAction=preserved&preservedFor=temporary-chat');
});

/**
 * 2026-09-26: after an extension update, open tabs kept the old MAIN-world usage observer. The
 * worker asks usage.js to replace itself, and only while the page says it is not streaming.
 */
it('replaces the usage observer of an open tab only once it is not streaming', async () => {
  const source = backgroundSource.slice(backgroundSource.indexOf('const USAGE_REPLACE_RETRY_MS'),
    backgroundSource.indexOf('async function restoreOpenChatgptTabs('));
  const statuses: Array<unknown> = [{ ok: true, streaming: true }, null, { ok: true, streaming: false }];
  const timers: Array<() => void> = [];
  const executed: Array<Record<string, unknown>> = [];
  const replace = vm.runInNewContext(`${source}\nreplaceUsageObserver`, {
    tabReply: async () => statuses.shift(),
    setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
    chrome: { scripting: { executeScript: async (options: Record<string, unknown>) => { executed.push(options); return []; } } }
  });
  expect(await replace(7)).toBe(false);
  expect(executed).toEqual([]);
  timers.shift()!();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(executed).toEqual([]);
  timers.shift()!();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(executed.map(options => options.files ?? 'flag')).toEqual(['flag', ['usage.js']]);
  expect(executed.every(options => options.world === 'MAIN')).toBe(true);
});

describe('this install\'s connector names', () => {
  const windows = {
    core: 'Chat On Steroids Core (Windows)', desktop: 'Chat On Steroids Desktop (Windows)', plugins: 'Chat On Steroids Plugins (Windows)'
  };
  const paired = { port: 8765, token: 'paired-token' };
  it('keeps the app\'s proven connector apps across a worker restart, drops malformed ones and hands them to pages', async () => {
    // A connector renamed in ChatGPT keeps its app id (2026-10-11). Pages recognize this install's
    // calls by the ids the app proved from its own served requests.
    const local = new FakeStorageArea(paired);
    const session = new FakeStorageArea();
    const apps = { core: [{ appId: 'asdk_app_x1', linkId: 'link_x1', name: 'My tools' }, { appId: 'not-an-id', linkId: 'link_y', name: 'bad' }],
      desktop: [], plugins: [{ appId: 'asdk_app_p1', linkId: 'bogus', name: 'x'.repeat(80) }] };
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/status') return response(200, { connectorNames: windows, connectorApps: apps });
      return response(200, {});
    });
    const worker = loadWorker({ local, session, fetch });
    await worker.fireAlarm();
    const expected = { core: [{ appId: 'asdk_app_x1', linkId: 'link_x1', name: 'My tools' }], desktop: [],
      plugins: [{ appId: 'asdk_app_p1', linkId: null, name: 'x'.repeat(64) }] };
    expect((await worker.send({ type: 'status' }) as any).connectorApps).toEqual(expected);
    expect(local.data.connectorApps).toEqual(expected);
    const quiet = vi.fn(async (input: string) => new URL(input).pathname === '/hello'
      ? response(200, { app: 'chat-on-steroids', paired: true }) : response(200, {}));
    const restarted = loadWorker({ local, session, fetch: quiet });
    expect((await restarted.send({ type: 'status' }) as any).connectorApps).toEqual(expected);
  });

  it('keeps the app\'s names across a worker restart, refuses foreign ones and hands them to pages', async () => {
    // One ChatGPT account on two computers: pages recognize this install's calls by these names.
    // A restarted worker that fell back to the plain names would claim the other computer's calls.
    const local = new FakeStorageArea(paired);
    const session = new FakeStorageArea();
    let names: unknown = windows;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
      if (url.pathname === '/status') return response(200, { connectorNames: names });
      return response(200, {});
    });
    const worker = loadWorker({ local, session, fetch });
    expect((await worker.send({ type: 'status' }) as any).connectorNames).toBeNull();
    await worker.fireAlarm();
    expect((await worker.send({ type: 'status' }) as any).connectorNames).toEqual(windows);
    expect(local.data.connectorNames).toEqual(windows);

    const quiet = vi.fn(async (input: string) => new URL(input).pathname === '/hello'
      ? response(200, { app: 'chat-on-steroids', paired: true }) : response(200, {}));
    const restarted = loadWorker({ local, session, fetch: quiet });
    expect((await restarted.send({ type: 'status' }) as any).connectorNames).toEqual(windows);

    for (const foreign of [
      { ...windows, core: 'Chat On Steroids Backup' },
      { ...windows, core: 'Chat On Steroids Desktop (Windows)' },
      { ...windows, plugins: 'Chat On Steroids Plugins (Win/VM)' },
      'Chat On Steroids Core'
    ]) {
      names = foreign;
      await worker.fireAlarm();
      expect((await worker.send({ type: 'status' }) as any).connectorNames).toEqual(windows);
    }
    names = { core: 'Chat On Steroids Core', desktop: 'Chat On Steroids Desktop', plugins: 'Chat On Steroids Plugins' };
    await worker.fireAlarm();
    expect((await worker.send({ type: 'status' }) as any).connectorNames).toEqual(names);
  });
});

describe('archiving retired worker chats (#1460)', () => {
  const chat = 'aaaaaaaa-1111-4222-8333-444444444444';
  function archiveWorker(outcome: unknown, job: Record<string, unknown> = { conversationId: chat }) {
    const results: unknown[] = [];
    let next: Record<string, unknown> | null = job;
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session: new FakeStorageArea(),
      fetch: async (input, init = {}) => {
        const route = new URL(input).pathname;
        if (route === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (route === '/worker-archive/next') { const body = next ?? { conversationId: null }; next = null; return response(200, body); }
        if (route === '/worker-archive/result') { results.push(JSON.parse(String(init.body))); return response(200, { ok: true }); }
        return response(200, {});
      },
      tabsSendMessage: async (_tabId, message) => message.type === 'clf-archive-chat' ? outcome : { ok: true }
    });
    return { worker, results };
  }

  it('archives the next chat from a registered ChatGPT page and reports what it said', async () => {
    const { worker, results } = archiveWorker({ outcome: 'archived' });
    await worker.createTab({ id: 1, url: 'https://chatgpt.com/' });
    await worker.registerTab(1);
    await worker.fireAlarm();
    expect(worker.tabsSendMessage).toHaveBeenCalledWith(1, { type: 'clf-archive-chat', conversationId: chat, archive: true }, expect.objectContaining({ documentId: expect.any(String) }));
    expect(results).toEqual([{ conversationId: chat, outcome: 'archived' }]);
  });

  it('defers when no ChatGPT page of this extension is open', async () => {
    const { worker, results } = archiveWorker({ outcome: 'archived' });
    await worker.fireAlarm();
    expect(worker.tabsSendMessage).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'clf-archive-chat' }), expect.anything());
    expect(results).toEqual([{ conversationId: chat, outcome: 'deferred' }]);
  });

  it('restores a chat the app archived before its worker is woken (#1701)', async () => {
    const { worker, results } = archiveWorker({ outcome: 'unarchived' }, { conversationId: null, unarchive: chat });
    await worker.createTab({ id: 1, url: 'https://chatgpt.com/' });
    await worker.registerTab(1);
    await worker.fireAlarm();
    expect(worker.tabsSendMessage).toHaveBeenCalledWith(1, { type: 'clf-archive-chat', conversationId: chat, archive: false }, expect.objectContaining({ documentId: expect.any(String) }));
    expect(results).toEqual([{ conversationId: chat, outcome: 'unarchived' }]);
  });

  it('never reports a restore as an archive, or the other way round', async () => {
    const restoring = archiveWorker({ outcome: 'archived' }, { conversationId: null, unarchive: chat });
    await restoring.worker.createTab({ id: 1, url: 'https://chatgpt.com/' });
    await restoring.worker.registerTab(1);
    await restoring.worker.fireAlarm();
    expect(restoring.results).toEqual([{ conversationId: chat, outcome: 'failed' }]);
    const archiving = archiveWorker({ outcome: 'unarchived' });
    await archiving.worker.createTab({ id: 1, url: 'https://chatgpt.com/' });
    await archiving.worker.registerTab(1);
    await archiving.worker.fireAlarm();
    expect(archiving.results).toEqual([{ conversationId: chat, outcome: 'failed' }]);
  });

  it('reports a failure the page could not explain as failed', async () => {
    const { worker, results } = archiveWorker({ outcome: 'deleted' });
    await worker.createTab({ id: 1, url: 'https://chatgpt.com/' });
    await worker.registerTab(1);
    await worker.fireAlarm();
    expect(results).toEqual([{ conversationId: chat, outcome: 'failed' }]);
  });
});

describe('a ChatGPT page that moves to a new address', () => {
  const chat = 'bbbbbbbb-1111-4222-8333-444444444444';
  function routeWorker() {
    return loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }), session: new FakeStorageArea(),
      fetch: async (input) => new URL(input).pathname === '/hello'
        ? response(200, { app: 'chat-on-steroids', paired: true }) : response(200, {})
    });
  }
  const routeNotices = (worker: ReturnType<typeof routeWorker>) =>
    worker.tabsSendMessage.mock.calls.filter(call => (call[1] as { type?: string }).type === 'clf-route-changed');

  it('tells that same page at once, so a hidden tab need not wait for its own throttled timer', async () => {
    // 2026-10-15, Firefox: an app-opened chat in a minimized window moved to /c/<id> while its
    // own once-a-second check ran far less often, so its Send receipt came late.
    const worker = routeWorker();
    const documentId = 'route-document-1';
    await worker.registerTab(5, documentId);
    const url = `https://chatgpt.com/c/${chat}`;
    worker.scriptingExecuteScript.mockImplementation(async () => [{ frameId: 0, documentId, result: url }]);
    worker.updateTab(5, { url }, { id: 5, windowId: 7, url });
    await vi.waitFor(() => expect(routeNotices(worker)).toEqual([[5, { type: 'clf-route-changed' }, { documentId }]]));
  });

  it('tells nothing to a page the address change did not happen in', async () => {
    const worker = routeWorker();
    await worker.registerTab(5, 'route-document-1');
    const url = `https://chatgpt.com/c/${chat}`;
    // Another document answers: the change was a new page load, not this page's own route.
    worker.scriptingExecuteScript.mockImplementation(async () => [{ frameId: 0, documentId: 'route-document-2', result: url }]);
    worker.updateTab(5, { url }, { id: 5, windowId: 7, url });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(routeNotices(worker)).toEqual([]);
  });
});

// CodeRabbit on #2027: every lease change the worker waits for goes through the bounded, non-failing
// `renderingLeases`, so another tab's stuck lease can neither hold nor fail an unrelated caller.
it('waits for rendering leases only through renderingLeases', () => {
  const source = readFileSync('extension/background.js', 'utf8');
  const raw = source.split('\n').filter(line => /await\s+activeTabs/.test(line) && !line.includes('renderingLeases'));
  expect(raw).toEqual([]);
});

describe('activity push wakes over /wake', () => {
  const convA = '11111111-1111-4111-8111-111111111111';
  const convB = '22222222-2222-4222-8222-222222222222';

  it('forwards targeted activity wakes only to matching bound tabs and global wakes to all known tabs', async () => {
    const sockets: any[] = [];
    class FakeWebSocket {
      url: string;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      sent: unknown[] = [];
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(data: unknown) { this.sent.push(data); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
      session: new FakeStorageArea(),
      WebSocket: FakeWebSocket,
      fetch: async (input) => {
        const pathName = new URL(input).pathname;
        if (pathName === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (pathName === '/status') return response(200, { inputs: [], commands: [] });
        if (pathName === '/bind') return response(200, { ok: true, sessionId: 'sess-1' });
        return response(200, { ok: true });
      }
    });
    await worker.registerTab(10, 'doc-10', `https://chatgpt.com/c/${convA}`);
    await worker.send({ type: 'bind', conversationId: convA }, 10, 'doc-10');
    await worker.registerTab(20, 'doc-20', `https://chatgpt.com/c/${convB}`);
    await worker.send({ type: 'bind', conversationId: convB }, 20, 'doc-20');
    await worker.startup();
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(0), { timeout: 5_000 });
    const socket = sockets.at(-1)!;
    expect(socket.sent).toContain('paired-token');

    worker.tabsSendMessage.mockClear();
    socket.onmessage?.({ data: `activity:${convA}` });
    await vi.waitFor(() => expect(worker.tabsSendMessage).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect(worker.tabsSendMessage).toHaveBeenCalledWith(10, { type: 'clf-activity-wake', conversationId: convA });
    expect(worker.tabsSendMessage).not.toHaveBeenCalledWith(20, expect.anything());

    worker.tabsSendMessage.mockClear();
    socket.onmessage?.({ data: 'activity' });
    await vi.waitFor(() => expect(worker.tabsSendMessage).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    expect(worker.tabsSendMessage).toHaveBeenCalledWith(10, { type: 'clf-activity-wake' });
    expect(worker.tabsSendMessage).toHaveBeenCalledWith(20, { type: 'clf-activity-wake' });

    // Malformed non-empty activity:<id> payloads must not wake any tab.
    worker.tabsSendMessage.mockClear();
    socket.onmessage?.({ data: 'activity:not valid!' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(worker.tabsSendMessage).not.toHaveBeenCalled();
  });

  it('unions unregistered queried tabs with bound tabs and paces sustained cross-tab wakes', async () => {
    const sockets: any[] = [];
    class FakeWebSocket {
      url: string;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send() {}
      close() { this.readyState = 3; this.onclose?.(); }
    }
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
      session: new FakeStorageArea(),
      WebSocket: FakeWebSocket,
      tabsQuery: async () => [
        { id: 10, url: `https://chatgpt.com/c/${convA}` },
        { id: 30, url: `https://chatgpt.com/c/${convA}` },
        { id: 20, url: `https://chatgpt.com/c/${convB}` }
      ],
      fetch: async (input) => {
        const pathName = new URL(input).pathname;
        if (pathName === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (pathName === '/status') return response(200, { inputs: [], commands: [] });
        if (pathName === '/bind') return response(200, { ok: true, sessionId: 'sess-1' });
        return response(200, { ok: true });
      }
    });
    await worker.registerTab(10, 'doc-10', `https://chatgpt.com/c/${convA}`);
    await worker.send({ type: 'bind', conversationId: convA }, 10, 'doc-10');
    await worker.startup();
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(0), { timeout: 5_000 });
    const socket = sockets.at(-1)!;

    // Tab 10 is registered while tab 30 is only discovered via tabs.query: both receive the wake once.
    worker.tabsSendMessage.mockClear();
    socket.onmessage?.({ data: `activity:${convA}` });
    await vi.waitFor(() => expect(worker.tabsSendMessage).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    expect(worker.tabsSendMessage).toHaveBeenCalledWith(10, { type: 'clf-activity-wake', conversationId: convA });
    expect(worker.tabsSendMessage).toHaveBeenCalledWith(30, { type: 'clf-activity-wake', conversationId: convA });

    // A burst of 20 cross-tab wakes coalesces and stays bounded within the shared token bucket budget.
    worker.tabsSendMessage.mockClear();
    for (let i = 0; i < 10; i += 1) {
      socket.onmessage?.({ data: `activity:${convA}` });
      socket.onmessage?.({ data: `activity:${convB}` });
    }
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(worker.tabsSendMessage.mock.calls.length).toBeLessThanOrEqual(8);
    await vi.waitFor(() => {
      const sentTabIds = worker.tabsSendMessage.mock.calls.map((call) => call[0]);
      expect(sentTabIds).toContain(10);
      expect(sentTabIds).toContain(30);
      expect(sentTabIds).toContain(20);
    }, { timeout: 5_000 });
    socket.close();
  });

  it('merges queued wakes with differing conversation targets for the same tab into an unfiltered wake', async () => {
    const sockets: any[] = [];
    class FakeWebSocket {
      url: string;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send() {}
      close() { this.readyState = 3; this.onclose?.(); }
    }
    let navigated = false;
    let fakeNow = 1_000_000;
    let nextTimerId = 1;
    const timers = new Map<number, { due: number; fn: () => void }>();
    const FakeDate = class extends Date {
      constructor(...args: unknown[]) {
        if (args.length === 0) super(fakeNow);
        else super(...(args as [number]));
      }
      static override now() { return fakeNow; }
    } as unknown as DateConstructor;
    const fakeSetTimeout = ((fn: () => void, ms = 0) => {
      const id = nextTimerId++;
      timers.set(id, { due: fakeNow + Math.max(0, ms), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    const fakeClearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    }) as typeof clearTimeout;
    const advanceClock = async (ms: number) => {
      fakeNow += ms;
      for (const [id, entry] of [...timers.entries()].sort((a, b) => a[1].due - b[1].due)) {
        if (entry.due <= fakeNow && timers.delete(id)) entry.fn();
      }
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };
    const worker = loadWorker({
      local: new FakeStorageArea({ port: 8765, token: 'paired-token' }),
      session: new FakeStorageArea(),
      WebSocket: FakeWebSocket,
      clock: { Date: FakeDate, setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout },
      tabsQuery: async () => [{ id: 10, url: `https://chatgpt.com/c/${navigated ? convB : convA}` }],
      fetch: async (input) => {
        const pathName = new URL(input).pathname;
        if (pathName === '/hello') return response(200, { app: 'chat-on-steroids', paired: true });
        if (pathName === '/status') return response(200, { inputs: [], commands: [] });
        if (pathName === '/bind') return response(200, { ok: true, sessionId: 'sess-1' });
        return response(200, { ok: true });
      }
    });
    await worker.registerTab(10, 'doc-10', `https://chatgpt.com/c/${convA}`);
    await worker.send({ type: 'bind', conversationId: convA }, 10, 'doc-10');
    await worker.startup();
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(0), { timeout: 5_000 });
    const socket = sockets.at(-1)!;

    // Drain initial token bucket with the VM clock pinned below refill so subsequent wakes queue.
    for (let i = 0; i < 6; i += 1) socket.onmessage?.({ data: `activity:${convA}` });
    await advanceClock(10);
    worker.tabsSendMessage.mockClear();

    // Tab navigated to convB while still bound to convA; queueing convB then convA must merge to unfiltered.
    navigated = true;
    socket.onmessage?.({ data: `activity:${convB}` });
    socket.onmessage?.({ data: `activity:${convA}` });
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    expect(worker.tabsSendMessage).not.toHaveBeenCalled();

    await advanceClock(250);
    expect(worker.tabsSendMessage).toHaveBeenCalledTimes(1);
    expect(worker.tabsSendMessage).toHaveBeenCalledWith(10, { type: 'clf-activity-wake' });

    // Peer socket close clears queued wakes and discards in-flight tab discovery from the closed epoch.
    for (let i = 0; i < 6; i += 1) socket.onmessage?.({ data: `activity:${convA}` });
    await advanceClock(10);
    worker.tabsSendMessage.mockClear();

    let resolveDelayedQuery: ((tabs: Array<{ id: number; url: string }>) => void) | null = null;
    worker.tabsQuery.mockImplementationOnce(
      () => new Promise((resolve) => { resolveDelayedQuery = resolve; })
    );
    socket.onmessage?.({ data: `activity:${convB}` });
    await vi.waitFor(() => expect(resolveDelayedQuery).not.toBeNull(), { timeout: 5_000 });

    // Also queue a wake before the peer closes the socket: onclose must cancel the drain timer and clear the queue.
    socket.onmessage?.({ data: `activity:${convA}` });
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    socket.close();

    resolveDelayedQuery!([{ id: 99, url: `https://chatgpt.com/c/${convB}` }]);
    await advanceClock(400);
    expect(worker.tabsSendMessage).not.toHaveBeenCalled();
  });
});
