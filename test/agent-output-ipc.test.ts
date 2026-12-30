import { beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

// The window's read-only views of agent commands (#1920): only this chat's own running command opens.
const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<any>>();
vi.mock('electron', () => ({ app: { on: vi.fn() }, ipcMain: { handle: (name: string, handler: any) => handlers.set(name, handler) } }));
const running = vi.hoisted(() => ({ rows: [] as Array<{ processId: number; incarnation: number }> }));
vi.mock('../src/main/codex/ownership.js', () => ({ runningExecProcesses: () => running.rows }));
const watched = vi.hoisted(() => ({ calls: 0, unsubscribed: 0, chunk: null as null | ((b: Buffer) => void), exit: null as null | ((c: any) => void) }));
vi.mock('../src/main/codex/manager.js', () => ({ unifiedExecManager: { watchOutput: (_id: number, _inc: number, chunk: any, exit: any) => {
  watched.calls++; watched.chunk = chunk; watched.exit = exit;
  return { history: Buffer.from('so far\n'), startedAt: 0, unsubscribe: () => { watched.unsubscribed++; } };
} } }));
const shieldRead = vi.hoisted(() => ({ wait: null as null | Promise<void> }));
vi.mock('../src/main/projects.js', () => ({ sessionSecretsShieldOff: vi.fn(async () => { await shieldRead.wait; return false; }) }));
const { getLog } = await import('../src/main/logger.js');
const { registerAgentOutputIpc } = await import('../src/main/agent-output-ipc.js');

const sent: unknown[] = [];
const webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: (_channel: string, value: unknown) => sent.push(value), mainFrame: {} });
const window = { isDestroyed: () => false, webContents };
registerAgentOutputIpc(() => window as never);
const call = (payload: unknown) => handlers.get('agentOutput:request')!({ sender: webContents, senderFrame: webContents.mainFrame }, payload);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const open = (n: number, processId = 4001) => call({ action: 'open', id: id(n), sessionId: 'session-one', processId, incarnation: 1 });

beforeEach(async () => {
  for (let n = 0; n < 20; n++) await call({ action: 'close', id: id(n) });
  sent.length = 0; watched.calls = 0; watched.unsubscribed = 0; running.rows = [{ processId: 4001, incarnation: 1 }];
});

it("opens only a command this chat's session is running, and shows its output so far", async () => {
  expect(await call({ action: 'open', id: id(1), sessionId: 'session-one', processId: 4001, incarnation: 2 }))
    .toEqual({ ok: false, error: 'This command is no longer running' });
  expect(await open(1, 4002)).toEqual({ ok: false, error: 'This command is no longer running' });
  expect(watched.calls).toBe(0);
  expect(await open(1)).toEqual({ ok: true, data: true });
  expect(sent).toEqual([{ id: id(1), data: 'so far\n' }]);
  // Opening the same view again watches nothing twice.
  expect(await open(1)).toEqual({ ok: true, data: true });
  expect(watched.calls).toBe(1);
});

it('says how the command ended, and closing the tab stops watching without touching the command', async () => {
  await open(2);
  watched.chunk!(Buffer.from('last line'));
  watched.exit!({ exitCode: 1, durationMs: 61_000 });
  expect(sent.slice(1)).toEqual([{ id: id(2), data: 'last line' }, { id: id(2), exit: { exitCode: 1, seconds: 61 } }]);
  await call({ action: 'close', id: id(2) });
  expect(watched.unsubscribed).toBe(1);
});

it.each(['close', 'reload'])('ignores late chunks and exit after %s and reuse of the same view id', async action => {
  await open(1);
  const oldChunk = watched.chunk!, oldExit = watched.exit!;
  if (action === 'close') await call({ action: 'close', id: id(1) });
  else webContents.emit('did-start-loading');
  await open(1);
  expect(watched.calls).toBe(2);
  sent.length = 0;
  oldChunk(Buffer.from('late'));
  oldExit({ exitCode: 1, durationMs: 2000 });
  expect(sent).toEqual([]);
  watched.chunk!(Buffer.from('current'));
  watched.exit!({ exitCode: 0, durationMs: 3000 });
  expect(sent).toEqual([{ id: id(1), data: 'current' }, { id: id(1), exit: { exitCode: 0, seconds: 3 } }]);
});

it('keeps at most eight views open, and a reload of the window closes them all', async () => {
  for (let n = 0; n < 8; n++) expect((await open(n)).ok).toBe(true);
  expect(await open(9)).toEqual({ ok: false, error: 'Close an agent output tab first' });
  webContents.emit('did-start-loading');
  expect(watched.unsubscribed).toBe(8);
});

// CodeRabbit on #2052: a tab closed while its open request still waits leaves nothing behind.
it('watches nothing for a tab closed while its open request was still waiting', async () => {
  let release!: () => void;
  shieldRead.wait = new Promise(resolve => { release = resolve; });
  const opening = open(3);
  await call({ action: 'close', id: id(3) });
  release();
  expect((await opening).ok).toBe(true);
  shieldRead.wait = null;
  expect(watched.calls).toBe(0);
  // Its slot is free again: eight other views still open.
  for (let n = 10; n < 18; n++) expect((await open(n)).ok).toBe(true);
});

it('says in the log why it refused, without the request itself', async () => {
  const refusals = () => getLog().filter(entry => entry.message.startsWith('agent output: refused')).map(entry => entry.message);
  const before = refusals().length;
  expect((await call({ action: 'open', id: 'not-a-uuid', sessionId: 'secret-session-name', processId: 4001, incarnation: 1 })).ok).toBe(false);
  expect((await open(4, 4002)).ok).toBe(false);
  const lines = refusals().slice(before);
  expect(lines).toEqual(['agent output: refused a request: it was not a valid request', 'agent output: refused to open a view: the command is no longer running']);
  expect(lines.join('\n')).not.toContain('secret-session-name');
});

it('shows a partial prompt after idle without waiting for another chunk', async () => {
  vi.useFakeTimers();
  try {
    // With the shield enabled a credential prompt is intentionally held back.
    const projects = await import('../src/main/projects.js');
    vi.mocked(projects.sessionSecretsShieldOff).mockResolvedValueOnce(true);
    await open(1);
    vi.advanceTimersByTime(2000);
    watched.chunk!(Buffer.from('Password: '));
    vi.advanceTimersByTime(999);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(501);
    expect(sent.slice(1)).toEqual([{ id: id(1), data: 'Password: ' }]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await call({ action: 'close', id: id(1) });
    vi.useRealTimers();
  }
});

it('releases the idle timer and both navigation listeners when a view reloads', async () => {
  vi.useFakeTimers();
  try {
    webContents.emit('did-start-loading');
    const before = webContents.listenerCount('destroyed');
    for (let i = 0; i < 2; i++) {
      expect(await open(1)).toMatchObject({ ok: true });
      expect(vi.getTimerCount()).toBe(0);
      watched.chunk!(Buffer.from('next line\n'));
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(1000);
      expect(vi.getTimerCount()).toBe(0);
      webContents.emit('did-start-loading');
      expect(webContents.listenerCount('destroyed')).toBe(before);
      const count = sent.length;
      watched.exit!({ exitCode: 0, durationMs: 200 });
      expect(sent).toHaveLength(count);
    }
    expect(watched.unsubscribed).toBe(2);
  } finally { vi.useRealTimers(); }
});
