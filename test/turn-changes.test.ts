import { expect, it, vi } from 'vitest';
import { netTurnChanges, netTurnFileDiff, turnFileEdits } from '../src/main/session/turn-changes.js';
import type { SessionEvent, ToolCallRecord } from '../src/shared/session.js';

/**
 * #1827: what one answer changed, per file. A file edited three times is one row with one net
 * diff: before the turn's first edit against after its last one.
 */
let seq = 0;
const call = (turnId: string, changes: Array<{ path: string; added?: number; removed?: number; kept?: boolean; approximate?: boolean }>,
  kind: 'edit' | 'create' | 'delete' = 'edit', agent?: string): SessionEvent => ({
  seq: ++seq, time: seq, source: 'mcp', kind: 'tool_call', turnId, ...(agent ? { agent } : {}),
  call: { callId: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, tool: 'apply_patch', outcome: 'ok',
    summary: { title: 'Edited', tone: 'good', kind }, changes: changes.map(change => ({ path: change.path, added: change.added ?? 1, removed: change.removed ?? 0,
      approximate: change.approximate ?? false, ...(change.kept === false ? { reviewUnavailable: 'not-kept' as const } : { reviewAssetId: `asset-${seq}` }) })) } as unknown as ToolCallRecord
} as SessionEvent);

it('indexes loaded edits without treating a reopened turn as its original start', async () => {
  const { loadedTurnChanges } = await import('../src/renderer/turn-changes.js');
  const start = { seq: 0, time: 10, source: 'app', kind: 'turn_start', turnId: 'a' } as const;
  const changes = loadedTurnChanges([
    start, call('a', [{ path: 'a' }, { path: 'b' }]), call('a', [{ path: 'b' }], 'edit', 'worker-1'),
    { ...start, seq: 7, turnId: 'b', detail: 'Work resumed' }, call('b', [{ path: 'c' }]),
    { ...start, seq: 9, detail: 'Work resumed' }, call('c', [])
  ]);
  expect(changes.get('a')).toEqual({ from: 0, edits: 1 });
  expect(changes.get('b')).toEqual({ edits: 1 });
  expect(changes.has('c')).toBe(false);
});

it('lists each file once, in the order it was first changed, from this turn only and not a worker\'s', () => {
  seq = 0;
  const events = [
    call('t1', [{ path: 'src/b.ts' }]),
    call('t2', [{ path: 'src/a.ts', added: 3 }, { path: 'src/new.ts', added: 12 }], 'edit'),
    call('t2', [{ path: 'src/a.ts', added: 2, removed: 1 }]),
    call('t2', [{ path: 'src/worker.ts' }], 'edit', 'worker-1'),
    call('t2', [{ path: 'old/helper.ts', added: 0, removed: 2 }], 'delete')
  ];
  const edits = turnFileEdits(events, 't2');
  expect(edits.map(edit => edit.path)).toEqual(['src/a.ts', 'src/new.ts', 'old/helper.ts']);
  expect(edits[0]).toMatchObject({ edits: 2, recordedAdded: 5, recordedRemoved: 1, first: { callId: expect.any(String), index: 0 }, last: { index: 0 } });
  expect(edits[0]!.first.callId).not.toBe(edits[0]!.last.callId);
  expect(edits[2]).toMatchObject({ deleted: true });
});

it('measures one net diff per file from the first edit\'s before to the last edit\'s after', async () => {
  seq = 0;
  const events = [call('t', [{ path: 'a.ts' }]), call('t', [{ path: 'a.ts' }]), call('t', [{ path: 'back.ts' }]), call('t', [{ path: 'back.ts' }])];
  const texts: Record<string, { before: string; after: string }> = {
    [events[0]!.kind === 'tool_call' ? events[0]!.call.callId : '']: { before: 'one\ntwo\n', after: 'one\nTWO\n' },
    [events[1]!.kind === 'tool_call' ? events[1]!.call.callId : '']: { before: 'one\nTWO\n', after: 'one\nTWO\nthree\n' },
    [events[2]!.kind === 'tool_call' ? events[2]!.call.callId : '']: { before: 'x\n', after: 'y\n' },
    [events[3]!.kind === 'tool_call' ? events[3]!.call.callId : '']: { before: 'y\n', after: 'x\n' }
  };
  const changes = await netTurnChanges(turnFileEdits(events, 't'), async ({ callId }) => texts[callId] ?? null);
  expect(changes).toEqual([
    expect.objectContaining({ path: 'a.ts', state: 'edited', added: 2, removed: 1, approximate: false, diff: 'kept' }),
    expect.objectContaining({ path: 'back.ts', state: 'unchanged', added: 0, removed: 0, diff: 'kept' })
  ]);
});

it('says created and deleted, and falls back to the recorded counts, marked approximate, when an end was not kept', async () => {
  seq = 0;
  const events = [
    call('t', [{ path: 'new.ts', added: 12 }], 'create'),
    call('t', [{ path: 'gone.ts', added: 0, removed: 4 }], 'delete'),
    call('t', [{ path: 'big.ts', added: 900, removed: 10, kept: false }]),
    call('t', [{ path: 'brief.ts', added: 1, removed: 0 }], 'create'),
    call('t', [{ path: 'brief.ts', added: 0, removed: 1 }], 'delete')
  ];
  const id = (index: number) => (events[index] as Extract<SessionEvent, { kind: 'tool_call' }>).call.callId;
  const texts: Record<string, { before: string; after: string }> = {
    [id(0)]: { before: '', after: 'a\n'.repeat(12) }, [id(1)]: { before: 'x\n'.repeat(4), after: '' },
    [id(3)]: { before: '', after: 'tmp\n' }, [id(4)]: { before: 'tmp\n', after: '' }
  };
  const changes = await netTurnChanges(turnFileEdits(events, 't'), async ({ callId }) => texts[callId] ?? null);
  expect(changes.map(change => [change.path, change.state, change.added, change.removed, change.approximate, change.diff])).toEqual([
    ['new.ts', 'created', 12, 0, false, 'kept'],
    ['gone.ts', 'deleted', 0, 4, false, 'kept'],
    ['big.ts', 'edited', 900, 10, true, 'not-kept'],
    // Made and removed in the same answer: listed, so the list matches what the answer did.
    ['brief.ts', 'unchanged', 0, 0, false, 'kept']
  ]);
});

it('shows the first fifty files and says how many more', async () => {
  seq = 0;
  const events = Array.from({ length: 62 }, (_, index) => call('t', [{ path: `f${index}.ts` }]));
  const edits = turnFileEdits(events, 't');
  expect(edits).toHaveLength(62);
  const changes = await netTurnChanges(edits, async () => ({ before: 'a\n', after: 'b\n' }), 50);
  expect(changes).toHaveLength(50);
});

it('reads the net diff from the stored edit records', async () => {
  const { makeTempDir, removeTempDir } = await import('./helpers.js');
  const dir = await makeTempDir('cos-turn-changes-');
  const store = await import('../src/main/session/store.js');
  store.initSessionStore(dir);
  try {
    const session = await store.createSession({ title: 'Changes' });
    const asset = async (before: string, after: string) => (await store.writeAsset(session.id, Buffer.from(JSON.stringify({ before, after })), 'text/plain')).id;
    const edit = async (turnId: string, path: string, before: string, after: string) => store.appendEvent(session.id, {
      time: Date.now(), source: 'mcp', kind: 'tool_call', turnId,
      call: { callId: crypto.randomUUID(), tool: 'apply_patch', outcome: 'ok', summary: { title: 'Edited', tone: 'good', kind: 'edit' }, durationMs: 1, attribution: 'request_id',
        args: { text: '', truncated: false, chars: 0 }, result: { text: '', truncated: false, chars: 0 },
        changes: [{ path, added: 1, removed: 1, approximate: false, reviewAssetId: await asset(before, after) }] } as never
    } as never);
    const start = await store.appendEvent(session.id, { time: Date.now(), source: 'extension', kind: 'turn_start', turnId: 'answer' });
    await edit('answer', 'src/a.ts', 'one\ntwo\n', 'one\nTWO\n');
    await edit('answer', 'src/a.ts', 'one\nTWO\n', 'one\nTWO\nthree\n');
    const files = turnFileEdits(await store.readEvents(session.id, { from: start.seq, kinds: ['tool_call'] }), 'answer');
    const review = (at: { assetId?: string }) => at.assetId ? store.readEditReviewAsset(session.id, at.assetId) : Promise.resolve(null);
    expect(await netTurnChanges(files, review)).toEqual([expect.objectContaining({ path: 'src/a.ts', state: 'edited', added: 2, removed: 1, edits: 2, diff: 'kept' })]);
    expect(await netTurnFileDiff(files, 'src/a.ts', review)).toEqual({ before: 'one\ntwo\n', after: 'one\nTWO\nthree\n' });
    expect(await netTurnFileDiff(files, 'other.ts', review)).toBeNull();
  } finally { store.resetSessionStoreForTests(); await removeTempDir(dir); }
});

it('keeps the net diff when only an edit between the first and the last lost its record (CodeRabbit)', async () => {
  seq = 0;
  const events = [call('t', [{ path: 'a.ts' }]), call('t', [{ path: 'a.ts', kept: false }]), call('t', [{ path: 'a.ts' }])];
  const ends: Record<string, { before: string; after: string }> = {
    [events[0]!.kind === 'tool_call' ? events[0]!.call.callId : '']: { before: 'one\n', after: 'two\n' },
    [events[2]!.kind === 'tool_call' ? events[2]!.call.callId : '']: { before: 'three\n', after: 'four\n' }
  };
  const files = turnFileEdits(events, 't');
  expect(files[0]).toMatchObject({ edits: 3, unavailable: null });
  expect(await netTurnFileDiff(files, 'a.ts', async ({ callId }) => ends[callId] ?? null)).toEqual({ before: 'one\n', after: 'four\n' });
  // An end that was not kept still makes the net diff unavailable.
  const lastLost = turnFileEdits([call('u', [{ path: 'b.ts' }]), call('u', [{ path: 'b.ts', kept: false }])], 'u');
  expect(lastLost[0]).toMatchObject({ unavailable: 'not-kept' });
});

it('says once why a recorded edit could not be shown, never its content (CodeRabbit)', async () => {
  const { makeTempDir, removeTempDir } = await import('./helpers.js');
  const dir = await makeTempDir('cos-turn-changes-log-');
  const store = await import('../src/main/session/store.js');
  const logger = await import('../src/main/logger.js');
  const warn = vi.spyOn(logger, 'logWarn');
  store.initSessionStore(dir);
  try {
    const session = await store.createSession({ title: 'Changes' });
    const damaged = (await store.writeAsset(session.id, Buffer.from('{not json secret-content'), 'text/plain')).id;
    expect(await store.readEditReviewAsset(session.id, damaged)).toBeNull();
    expect(await store.readEditReviewAsset(session.id, damaged)).toBeNull();
    expect(await store.readEditReviewAsset(session.id, 'f'.repeat(64))).toBeNull();
    const lines = warn.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('turn changes:'));
    expect(lines).toEqual([
      `turn changes: recorded edit ${damaged.slice(0, 12)} is damaged; its file shows approximate counts`,
      `turn changes: recorded edit ${'f'.repeat(12)} is missing or too large; its file shows approximate counts`
    ]);
    expect(lines.join()).not.toContain('secret-content');
  } finally { warn.mockRestore(); store.resetSessionStoreForTests(); await removeTempDir(dir); }
});

it('shows the Restore turn action only when the turn has a checkpoint ref, opens undoRef in Review, and honors current()', async () => {
  const { JSDOM } = await import('jsdom');
  const { renderTurnChanges } = await import('../src/renderer/turn-changes.js');
  const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'https://cos.local/' });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('HTMLButtonElement', dom.window.HTMLButtonElement);
  const tick = async () => { await Promise.resolve(); await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); };
  const checkpointRef = `checkpoint:${'a'.repeat(32)}`;
  const turnChanges = vi.fn()
    .mockResolvedValueOnce({
      ok: true,
      data: { changes: [{ path: 'src/a.ts', state: 'edited', added: 2, removed: 1, approximate: false, diff: 'kept', edits: 1 }], total: 1, checkpointRef }
    })
    .mockResolvedValueOnce({
      ok: true,
      data: { changes: [{ path: 'src/b.ts', state: 'edited', added: 1, removed: 0, approximate: false, diff: 'kept', edits: 1 }], total: 1 }
    });
  Object.assign(dom.window, { api: { turnChanges } });
  try {
    const root = document.getElementById('root')!;
    let active = true;
    const openReview = vi.fn();
    const openCheckpoint = vi.fn();
    const undoRef = `checkpoint:${'b'.repeat(32)}`;
    const projectId = 'project-one';
    let resolveRestore!: (value: { confirmed: boolean; restored: string[]; skipped: never[]; undoRef: string | null; projectId: string }) => void;
    const restoreTurn = vi.fn().mockImplementation(() => new Promise(resolve => { resolveRestore = resolve; }));

    const withCheckpoint = renderTurnChanges({
      sessionId: 'session-1', turnId: 'turn-1', from: 0, current: () => active, openReview, openCheckpoint, restoreTurn
    });
    root.append(withCheckpoint);
    await tick();

    const restoreButton = withCheckpoint.querySelector<HTMLButtonElement>('.turn-changes-restore');
    expect(restoreButton).not.toBeNull();
    // A second click while the first restore is still pending is ignored.
    restoreButton!.click();
    restoreButton!.click();
    expect(restoreTurn).toHaveBeenCalledTimes(1);
    expect(restoreButton!.disabled).toBe(true);
    resolveRestore({ confirmed: true, restored: ['src/a.ts'], skipped: [], undoRef, projectId });
    await tick();
    expect(restoreButton!.disabled).toBe(false);
    expect(document.querySelector('.toast')?.textContent).toContain('Restored 1 of 1 file');
    expect(document.querySelector('.toast')?.textContent).not.toContain('Restored 1 of 1 files');
    const undoButton = document.querySelector<HTMLButtonElement>('.toast-action');
    expect(undoButton).not.toBeNull();
    undoButton!.click();
    expect(openCheckpoint).toHaveBeenCalledWith(projectId, undoRef);

    // Clicking after switching chats is ignored.
    active = false;
    restoreButton!.click();
    expect(restoreTurn).toHaveBeenCalledTimes(1);

    // Without checkpointRef, no restore button is rendered.
    active = true;
    const withoutCheckpoint = renderTurnChanges({
      sessionId: 'session-1', turnId: 'turn-2', from: 0, current: () => active, openReview, openCheckpoint, restoreTurn
    });
    root.append(withoutCheckpoint);
    await tick();
    expect(withoutCheckpoint.querySelector('.turn-changes-review')).not.toBeNull();
    expect(withoutCheckpoint.querySelector('.turn-changes-restore')).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

