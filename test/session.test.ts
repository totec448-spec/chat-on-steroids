/**
 * The session recorder, its store, and everything that reads back out of it.
 *
 * Real files in a real temp folder, because the properties that matter here are
 * durability properties: a torn line must cost one event and not a session, a
 * reopened conversation must continue its own log, and a handoff must survive the
 * pruner. None of that is observable against an in-memory fake.
 */

import { APPROVAL_ANSWERED_TEXT, APPROVAL_PROGRESS_PREFIX, APPROVAL_WAITING_TEXT } from '../src/shared/approval-wait.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { estimateContextText, modelContextEventTokens } from '../src/main/session/context-estimate.js';
import { positionOf } from '../src/shared/chronology.js';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { lineDelta, formatDelta } from '../src/main/diffstat.js';
import { chunkText } from '../src/main/mcp/tools.js';
import { emptyEvidence } from '../src/main/mcp/call-context.js';
import { getLog } from '../src/main/logger.js';
import {
  closeConversation,
  liveConversations,
  noteChatOrigin,
  recordChatObservations,
  recordToolCall,
  repairDeterministicAttribution,
  rebindConversation,
  REOPENED_STOP_PRO_QUIET_MS,
  REOPENED_COMPLETED_QUIET_MS,
  REOPENED_STOP_QUIET_MS,
  resetRecorderForTests,
  sessionForConversation,
} from '../src/main/session/recorder.js';
import {
  appendEvent,
  autoCompactionReady,
  observeSessionModel,
  recordWorkerAssignment,
  createSession,
  deleteSession,
  endSession,
  flushSessions,
  findSessionByConversation,
  getSession,
  getSessionOrNullIfMissing,
  initSessionStore,
  latestHandoff,
  listSessions,
  MAX_ASSET_BYTES,
  pruneSessions,
  readAsset,
  readEvents,
  readActivityEvents,
  readRecentEvents,
  readRecoveryUserEvents,
  saveRecoveryInstructions,
  readRecoveryInstructionPage,
  readToolEditReview,
  readLatestUserMessage,
  turnHasMcpCall,
  conversationHasMcpCallSince,
  readHandoff,
  rebindSession,
  renameSession,
  clearSessionName,
  reopenSession,
  resetSessionStoreForTests,
  rewriteUnattributedToolCalls,
  saveHandoff,
  sessionsRoot,
  unsetSessionRootForTests,
  upsertMessageEvent,
  writeAsset
} from '../src/main/session/store.js';
import { summarizeToolCall } from '../src/main/session/summarize.js';
import { nativeHandoffPrompt } from '../src/main/session/handoff-prompt.js';
import { DEFAULT_HANDOFF_PROMPT } from '../src/shared/handoff.js';
import {
  CHAT_ACTIVE_MS,
  CHAT_SILENCE_MS,
  estimateTokens,
  eventTokens,
  foldProgress,
  originTitle,
  tokenPressure,
  type SessionEvent,
  type SessionOrigin,
  type ToolOutcome
} from '../src/shared/session.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir: string;

async function enableRecording(record = true): Promise<void> {
  await saveConfig({ ...defaultConfig(), sessions: { ...defaultConfig().sessions, record } });
}

beforeAll(async () => {
  dir = await makeTempDir('clf-session-');
  initConfigPath(dir);
  initSessionStore(dir);
  await enableRecording();
});

afterAll(async () => {
  resetSessionStoreForTests();
  await removeTempDir(dir);
});

beforeEach(() => {
  resetRecorderForTests();
  resetSessionStoreForTests();
});

const evidence = (patch: Partial<ReturnType<typeof emptyEvidence>> = {}) => ({ ...emptyEvidence(), ...patch });
// ------------------------------------------------------------------- store

describe('session store', () => {
  it('reports the same unreadable recent event only once until the journal recovers or worsens (#1269)', async () => {
    const session = await createSession({ title: 'damaged recent journal', conversationId: 'recent-warning-test' });
    await appendEvent(session.id, { time: 100, source: 'extension', kind: 'turn_start', turnId: 'known-good' });
    await flushSessions();
    const file = path.join(sessionsRoot(), session.id, 'events.jsonl');
    const good = await fs.readFile(file, 'utf8');
    const warnings = () => getLog().filter(entry => entry.message.includes(`session ${session.id}: skipped`) &&
      entry.message.includes('unreadable recent event line(s)'));

    await fs.appendFile(file, '{unreadable one}\n');
    expect(await readRecentEvents(session.id, 10)).toHaveLength(1);
    expect(await readRecentEvents(session.id, 10)).toHaveLength(1);
    expect(warnings()).toHaveLength(1);

    // A second damaged line is new information, not a reason to suppress all warnings.
    await fs.appendFile(file, '{unreadable two}\n');
    expect(await readRecentEvents(session.id, 10)).toHaveLength(1);
    expect(warnings()).toHaveLength(2);

    // Once the journal is readable, a later new corruption must be reported again.
    await fs.writeFile(file, good);
    expect(await readRecentEvents(session.id, 10)).toHaveLength(1);
    await fs.appendFile(file, '{unreadable again}\n');
    expect(await readRecentEvents(session.id, 10)).toHaveLength(1);
    expect(warnings()).toHaveLength(3);
    // Ordinary new activity must not turn one old malformed line into new warnings.
    await fs.appendFile(file, `${JSON.stringify({ seq: 2, time: 101, source: 'extension',
      kind: 'turn_end', turnId: 'known-good', outcome: 'completed' })}\n`);
    expect(await readRecentEvents(session.id, 10)).toHaveLength(2);
    expect(warnings()).toHaveLength(3);
  });

  it('keeps an exact tool edit review after later edits, but never invents one for failed or oversized calls', async () => {
    const conversationId = 'conv-exact-edit-review';
    const sessionId = await sessionForConversation(conversationId);
    const changed = evidence({
      changes: [{ path: '/project/src/main.ts', added: 1, removed: 1, approximate: false }],
      reviews: [{ changeIndex: 0, before: 'one\n', after: 'two\n' }]
    });
    const first = await recordToolCall({ tool: 'apply_patch', args: { patch: 'first' },
      content: [{ type: 'text', text: 'ok' }], outcome: 'ok', durationMs: 1, startedAt: Date.now(),
      conversationId, sessionId, evidence: changed });
    expect(first?.changes?.[0]?.reviewAssetId).toMatch(/^[a-f0-9]{32}\.txt$/);
    const second = await recordToolCall({ tool: 'apply_patch', args: { patch: 'second' },
      content: [{ type: 'text', text: 'ok' }], outcome: 'ok', durationMs: 1, startedAt: Date.now() + 1,
      conversationId, sessionId, evidence: evidence({
        changes: [{ path: '/project/src/main.ts', added: 1, removed: 1, approximate: false }],
        reviews: [{ changeIndex: 0, before: 'two\n', after: 'three\n' }]
      }) });
    expect(await readToolEditReview(sessionId!, first!.callId, 0)).toMatchObject({ baseText: 'one\n', currentText: 'two\n' });
    expect(await readToolEditReview(sessionId!, second!.callId, 0)).toMatchObject({ baseText: 'two\n', currentText: 'three\n' });
    expect(await readToolEditReview(sessionId!, first!.callId, 1)).toBeNull();
    const failed = await recordToolCall({ tool: 'apply_patch', args: { patch: 'failed' },
      content: [{ type: 'text', text: 'failed' }], outcome: 'tool_execution_error', durationMs: 1, startedAt: Date.now() + 2,
      conversationId, sessionId, evidence: changed });
    expect(failed?.changes?.[0]?.reviewAssetId).toBeUndefined();
    const huge = await recordToolCall({ tool: 'apply_patch', args: { patch: 'huge' },
      content: [{ type: 'text', text: 'ok' }], outcome: 'ok', durationMs: 1, startedAt: Date.now() + 3,
      conversationId, sessionId, evidence: evidence({
        changes: [{ path: '/project/src/huge.ts', added: 1, removed: 0, approximate: false }],
        reviews: [{ changeIndex: 0, before: '', after: 'x'.repeat(512 * 1024) }]
      }) });
    expect(huge?.changes?.[0]?.reviewAssetId).toBeUndefined();
    expect(huge?.changes?.[0]?.reviewUnavailable).toBe('too-large');
    expect(first?.changes?.[0]?.reviewUnavailable).toBeUndefined();
  });

  it('keeps reviews for every file of a larger patch and says why one was not kept (#563)', async () => {
    const conversationId = 'conv-many-file-review';
    const sessionId = await sessionForConversation(conversationId);
    const files = Array.from({ length: 10 }, (_, index) => `/project/src/file-${index}.ts`);
    const many = await recordToolCall({ tool: 'apply_patch', args: { patch: 'many' },
      content: [{ type: 'text', text: 'ok' }], outcome: 'ok', durationMs: 1, startedAt: Date.now(),
      conversationId, sessionId, evidence: evidence({
        changes: files.map(path => ({ path, added: 1, removed: 1, approximate: false })),
        reviews: files.map((_, changeIndex) => ({ changeIndex, before: `a${changeIndex}\n`, after: `b${changeIndex}\n` }))
      }) });
    // Before, only the first 8 files of a patch could ever be reviewed.
    expect(many?.changes?.every(change => change.reviewAssetId && !change.reviewUnavailable)).toBe(true);
    expect(await readToolEditReview(sessionId!, many!.callId, 9)).toMatchObject({ baseText: 'a9\n', currentText: 'b9\n' });
    const budget = await recordToolCall({ tool: 'apply_patch', args: { patch: 'budget' },
      content: [{ type: 'text', text: 'ok' }], outcome: 'ok', durationMs: 1, startedAt: Date.now() + 1,
      conversationId, sessionId, evidence: evidence({
        changes: [0, 1, 2, 3, 4].map(index => ({ path: `/project/big-${index}.txt`, added: 1, removed: 0, approximate: false })),
        reviews: [0, 1, 2, 3, 4].map(changeIndex => ({ changeIndex, before: '', after: 'x'.repeat(480 * 1024) }))
      }) });
    expect(budget?.changes?.slice(0, 4).every(change => change.reviewAssetId)).toBe(true);
    expect(budget?.changes?.[4]).toMatchObject({ reviewUnavailable: 'not-kept' });
    expect(budget?.changes?.[4]?.reviewAssetId).toBeUndefined();
  });

  it('uses original call time and exact conversation for late attribution health proof', async () => {
    const conversationId = 'health-current';
    const session = await createSession({ title: 'attribution health', conversationId });
    let index = 0;
    const append = (time: number, owner: string, turnId?: string, exact = true, source: 'mcp' | 'extension' = 'mcp') =>
      appendEvent(session.id, { time, source, kind: 'tool_call', turnId,
        call: { callId: `health-${++index}`, tool: 'read', requestId: `health-request-${index}`,
          conversationId: owner, attribution: exact ? 'request_id' : 'unattributed',
          attributionMethod: exact ? 'request_id' : 'unattributed',
          args: { text: '{}', truncated: false, chars: 2 }, result: { text: 'ok', truncated: false, chars: 2 },
          outcome: 'ok', durationMs: 1, summary: { title: 'read', tone: 'neutral', kind: 'read' } } });
    await append(999, conversationId); // Stored now, but started before the incident.
    await append(1_100, 'health-retired-source');
    await append(1_100, conversationId, 'older-turn');
    await append(1_100, conversationId, 'current-turn', false);
    await append(1_100, conversationId, 'current-turn', true, 'extension');
    expect(await conversationHasMcpCallSince(session.id, conversationId, 1_000, 'current-turn')).toBe(false);
    // Exact repaired work can have no local turn id, and need not be the newest append.
    await append(1_001, conversationId);
    await append(1_200, 'health-retired-source');
    expect(await conversationHasMcpCallSince(session.id, conversationId, 1_000, 'current-turn')).toBe(true);
    expect(await conversationHasMcpCallSince(session.id, conversationId, 1_002, 'current-turn')).toBe(false);
  });

  it('retains exact turn execution proof behind paginated historical attribution repairs', async () => {
    const conversationId = 'mcp-proof-conversation';
    const session = await createSession({ title: 'turn execution proof', conversationId });
    let callIndex = 0;
    const appendCall = (turnId: string | undefined, owner = conversationId, exact = true, source: 'mcp' | 'extension' = 'mcp') =>
      appendEvent(session.id, {
        time: 1_000, source, kind: 'tool_call', turnId,
        call: {
          callId: `proof-${++callIndex}`, tool: 'read', requestId: 'request-proof',
          conversationId: owner, attribution: exact ? 'request_id' : 'unattributed',
          attributionMethod: exact ? 'request_id' : 'unattributed',
          args: { text: '{}', truncated: false, chars: 2 },
          result: { text: 'ok', truncated: false, chars: 2 },
          outcome: 'ok', durationMs: 1,
          summary: { title: 'read', tone: 'neutral', kind: 'read' }
        }
      });
    await appendCall('older-turn');
    expect(await turnHasMcpCall(session.id, conversationId, 'source-turn')).toBe(false);
    await appendCall('source-turn', 'foreign-conversation');
    await appendCall('source-turn', conversationId, false);
    await appendCall('source-turn', conversationId, true, 'extension');
    expect(await turnHasMcpCall(session.id, conversationId, 'source-turn')).toBe(false);
    await appendCall('source-turn');
    // More than one presentation page of repairs must neither hide proof nor restart scans.
    for (let index = 0; index < 105; index++) await appendCall(undefined);
    expect(await turnHasMcpCall(session.id, conversationId, 'source-turn')).toBe(true);
    await appendCall('newer-turn', 'foreign-conversation');
    expect(await turnHasMcpCall(session.id, conversationId, 'source-turn')).toBe(true);
    const openFile = vi.spyOn(fs, 'open');
    try {
      expect(await turnHasMcpCall(session.id, conversationId, 'newer-turn')).toBe(false);
      expect(openFile.mock.calls.filter(([file]) => String(file).endsWith('events.jsonl'))).toHaveLength(1);
    } finally {
      openFile.mockRestore();
    }
    await fs.appendFile(path.join(sessionsRoot(), session.id, 'events.jsonl'),
      JSON.stringify({ seq: 9999, time: 1000, kind: 'tool_call', source: 'mcp', turnId: 'source-turn' }) + '\n');
    expect(await turnHasMcpCall(session.id, conversationId, 'source-turn')).toBe(true);
  });

  it('preserves tool calls appended after an unattributed repair snapshot', async () => {
    const summary = await createSession({ title: 'Unattributed activity', conversationId: null });
    const call = (callId: string, time: number) => ({
      time,
      source: 'mcp' as const,
      kind: 'tool_call' as const,
      call: {
        callId,
        tool: 'read',
        attribution: 'unattributed' as const,
        requestId: null,
        conversationId: null,
        attributionMethod: 'unattributed' as const,
        args: { text: '{}', truncated: false, chars: 2 },
        result: { text: 'ok', truncated: false, chars: 2 },
        outcome: 'ok' as const,
        durationMs: 1,
        summary: { title: callId, tone: 'neutral' as const, kind: 'read' as const }
      }
    });

    await appendEvent(summary.id, call('keep-old-unknown', 1));
    await appendEvent(summary.id, call('remove-old-repaired', 2));
    const snapshot = await readEvents(summary.id);
    const scannedThroughSeq = Math.max(...snapshot.map((event) => event.seq));
    const keptFromSnapshot = snapshot.filter(
      (event): event is Extract<SessionEvent, { kind: 'tool_call' }> =>
        event.kind === 'tool_call' && event.call.callId === 'keep-old-unknown'
    );

    // This append lands after the repair decided its old keep/remove set, but before the rewrite
    // is enqueued. It used to be silently discarded when the old snapshot replaced events.jsonl.
    await appendEvent(summary.id, call('keep-concurrent-new', 3));
    await rewriteUnattributedToolCalls(summary.id, keptFromSnapshot, scannedThroughSeq);

    const callIds = (await readEvents(summary.id))
      .filter((event): event is Extract<SessionEvent, { kind: 'tool_call' }> => event.kind === 'tool_call')
      .map((event) => event.call.callId);
    expect(callIds).toEqual(['keep-old-unknown', 'keep-concurrent-new']);

    // The rewrite re-sequences its retained snapshot. A subsequent append must continue after it
    // rather than reusing the concurrent row's sequence number.
    await appendEvent(summary.id, call('keep-after-rewrite', 4));
    const after = (await readEvents(summary.id)).filter((event) => event.kind === 'tool_call');
    expect(after.map((event) => event.call.callId)).toEqual([
      'keep-old-unknown',
      'keep-concurrent-new',
      'keep-after-rewrite'
    ]);
    expect(new Set(after.map((event) => event.seq)).size).toBe(3);
  });

  it('synchronizes reads only with their target session instead of flushing every open session', async () => {
    const first = await createSession({ title: 'read target' });
    const other = await createSession({ title: 'unrelated writer' });
    await appendEvent(first.id, { time: 1000, source: 'app', kind: 'note', message: { text: 'a', truncated: false, chars: 1 } });
    await appendEvent(other.id, { time: 1001, source: 'app', kind: 'note', message: { text: 'b', truncated: false, chars: 1 } });

    await readEvents(first.id);
    const otherMetaAfterFullRead = JSON.parse(
      await fs.readFile(path.join(sessionsRoot(), other.id, 'meta.json'), 'utf8')
    ) as { events: number };
    expect(otherMetaAfterFullRead.events).toBe(0);

    await flushSessions();
    const otherMetaAfterExplicitFlush = JSON.parse(
      await fs.readFile(path.join(sessionsRoot(), other.id, 'meta.json'), 'utf8')
    ) as { events: number };
    expect(otherMetaAfterExplicitFlush.events).toBe(1);

    await appendEvent(first.id, { time: 1002, source: 'app', kind: 'note', message: { text: 'c', truncated: false, chars: 1 } });
    await appendEvent(other.id, { time: 1003, source: 'app', kind: 'note', message: { text: 'd', truncated: false, chars: 1 } });
    await readRecentEvents(first.id, 10);
    const otherMetaAfterRecentRead = JSON.parse(
      await fs.readFile(path.join(sessionsRoot(), other.id, 'meta.json'), 'utf8')
    ) as { events: number };
    expect(otherMetaAfterRecentRead.events).toBe(1);
  });

  it('pages backwards over journal and canonical messages without overlapping sequence boundaries', async () => {
    const session = await createSession({ title: 'backward history' });
    for (let i = 0; i < 12; i++) await appendEvent(session.id, {
      time: 1000 + i, source: 'extension', kind: 'user_message', messageId: `back-${i}`,
      message: { text: `message ${i}`, truncated: false, chars: 10 }
    } as never);
    const seen = new Set<number>();
    let before: number | undefined;
    for (let i = 0; i < 5; i++) {
      const page = await readRecentEvents(session.id, 3, { before });
      if (!page.length) break;
      expect(page.length).toBeLessThanOrEqual(3);
      for (const event of page) { expect(seen.has(event.seq)).toBe(false); seen.add(event.seq); }
      before = Math.min(...page.map(event => event.seq));
    }
    expect(seen.size).toBeGreaterThanOrEqual(12);
  });
  it('pages revised long answers by origin in both directions while live deltas still use revision sequence', async () => {
    const session = await createSession({ title: 'Origin paging' });
    const body = { text: 'Detailed review. '.repeat(1200), truncated: false, chars: 19200 };
    const answer = { kind: 'assistant_message' as const, source: 'extension' as const,
      time: 100, messageId: 'long-review', message: body, final: true };
    const first = await upsertMessageEvent(session.id, answer);
    for (let i = 0; i < 12; i++) await appendEvent(session.id, {
      time: 200 + i, source: 'app', kind: 'note', message: { text: `later ${i}`, truncated: false, chars: 8 }
    });
    const revised = await upsertMessageEvent(session.id, { ...answer, renderedHtml: { text: '<p>Detailed review.</p>', truncated: false, chars: 23 } });
    expect(revised.event.seq).toBeGreaterThan(first.event.seq);
    const all = await readEvents(session.id);
    const expected = all.map(positionOf).sort((a, b) => a - b);
    const backwards: number[] = [];
    let before: number | undefined;
    for (;;) {
      const page = await readRecentEvents(session.id, 3, { before, orderByOrigin: true });
      if (!page.length) break;
      backwards.push(...page.map(positionOf));
      before = Math.min(...page.map(positionOf));
    }
    expect(backwards.sort((a, b) => a - b)).toEqual(expected);
    const forwards: number[] = [];
    let after = 0;
    for (;;) {
      const page = await readRecentEvents(session.id, 3, { after, orderByOrigin: true });
      if (!page.length) break;
      forwards.push(...page.map(positionOf));
      after = Math.max(...page.map(positionOf));
    }
    expect(forwards).toEqual(expected);
    expect((await readEvents(session.id, { from: revised.event.seq })).find(e => e.kind === 'assistant_message')).toMatchObject({
      seq: revised.event.seq, origin: first.event.seq, message: body
    });
  });

  it('counts stable legacy message revisions once when building a recent presentation window', async () => {
    const summary = await createSession({ title: 'legacy recent dedupe' });
    await appendEvent(summary.id, {
      time: 1_000,
      source: 'extension',
      kind: 'user_message',
      messageId: 'legacy-user-1',
      message: { text: 'original user request', truncated: false, chars: 21 }
    } as never);
    // Pre-canonical recordings could append every streaming snapshot of one stable ChatGPT
    // message to events.jsonl. The recent reader used those revisions as separate rows, so a
    // long answer could fill Goal Mode's entire recent window with copies of itself and hide
    // the user turn it was answering. Newest-first scanning should keep the latest revision
    // for a stable message id, but keep walking until it has the requested number of logical
    // messages.
    for (let index = 0; index < 8; index++) {
      await appendEvent(summary.id, {
        time: 1_001 + index,
        source: 'extension',
        kind: 'assistant_message',
        messageId: 'legacy-assistant-1',
        message: { text: `answer revision ${index}`, truncated: false, chars: 17 },
        final: index === 7
      } as never);
    }

    const recent = await readRecentEvents(summary.id, 2, {
      kinds: ['user_message', 'assistant_message']
    });
    expect(recent).toHaveLength(2);
    expect(recent.map((event) => event.kind)).toEqual(['user_message', 'assistant_message']);
    expect(recent[1]?.kind === 'assistant_message' ? recent[1].message.text : '').toBe('answer revision 7');
  });

  it('negative-caches unknown current conversation lookups until that exact attachment can be created', async () => {
    const conversationId = `conv-missing-${Date.now()}`;
    const readdir = vi.spyOn(fs, 'readdir');
    const rootPath = sessionsRoot();
    const rootReads = (): number => readdir.mock.calls.filter(([target]) => String(target) === rootPath).length;

    // Restored in `finally`, like every other readdir spy in this file. Restoring on the
    // success path alone turns one failure here into a file-wide cascade: the spy survives
    // the failing test, the next test binds `realReaddir` to that leaked spy and installs its
    // own delegating to it, and the pair recurses until "Maximum call stack size exceeded" —
    // which is what the failure then reads as, in a different test, with the real one buried.
    try {
      expect(await findSessionByConversation(conversationId)).toBeNull();
      expect(rootReads()).toBe(1);
      expect(await findSessionByConversation(conversationId)).toBeNull();
      expect(rootReads()).toBe(1);

      const created = await createSession({ conversationId, title: 'now attached' });
      expect((await findSessionByConversation(conversationId))?.id).toBe(created.id);
      // The durable create updates the derived attachment catalog directly. No second global
      // metadata scan is needed merely to discover the session this process just committed.
      expect(rootReads()).toBe(1);
    } finally {
      readdir.mockRestore();
    }
  });

  it('invalidates a cached miss before an in-flight session creation can be hidden by it', async () => {
    const conversationId = `conv-creating-${Date.now()}`;
    expect(await findSessionByConversation(conversationId)).toBeNull();

    const realWriteFile = fs.writeFile.bind(fs);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const creationVisible = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let paused = false;
    const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation(
      (async (target: Parameters<typeof fs.writeFile>[0], ...args: unknown[]) => {
        if (!paused && String(target).endsWith('messages.json')) {
          paused = true;
          reached();
          await gate;
        }
        return (realWriteFile as (...callArgs: unknown[]) => ReturnType<typeof fs.writeFile>)(target, ...args);
      }) as typeof fs.writeFile
    );

    try {
      const creating = createSession({ conversationId, title: 'in flight' });
      await creationVisible;
      const visible = await findSessionByConversation(conversationId);
      expect(visible?.conversationId).toBe(conversationId);
      release();
      expect((await creating).id).toBe(visible?.id);
    } finally {
      release();
      writeSpy.mockRestore();
    }
  });

  it('finds an attachment beyond the 5,000-session maintenance scan cap', async () => {
    const seed = await createSession({ title: 'catalog seed', conversationId: null });
    await flushSessions();
    // Clone an actual persisted checkpoint, including its private version/watermark
    // fields. A public summary is a legacy fixture and causes 5,001 real migrations.
    const seedSummary = JSON.parse(await fs.readFile(path.join(sessionsRoot(), seed.id, 'meta.json'), 'utf8'));
    const seedStat = await fs.stat(path.join(sessionsRoot(), seed.id, 'meta.json'));
    // Force the next lookup to rebuild from the durable catalog rather than the live seed.
    resetSessionStoreForTests();

    const conversationId = `conv-deep-catalog-${Date.now()}`;
    const names = Array.from({ length: 5001 }, (_, index) => `catalog-${String(index).padStart(5, '0')}`);
    const targetId = names[names.length - 1] as string;
    const realReaddir = fs.readdir.bind(fs);
    const realReadFile = fs.readFile.bind(fs);
    const realStat = fs.stat.bind(fs);
    const rootPath = sessionsRoot();
    const virtualNames = new Set(names);
    const virtualId = (file: string): string | null => {
      const parts = path.relative(rootPath, file).split(path.sep);
      return parts.length === 2 && virtualNames.has(parts[0]!) ? parts[0]! : null;
    };
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation(
      (async (target: Parameters<typeof fs.stat>[0], ...args: unknown[]) => {
        const file = String(target);
        if (virtualId(file)) {
          if (path.basename(file) === 'meta.json') return seedStat;
          throw Object.assign(new Error('synthetic catalog has no message history'), { code: 'ENOENT' });
        }
        return (realStat as (...callArgs: unknown[]) => ReturnType<typeof fs.stat>)(target, ...args);
      }) as typeof fs.stat
    );
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(
      (async (target: Parameters<typeof fs.readdir>[0], ...args: unknown[]) => {
        if (String(target) === rootPath) return names;
        return (realReaddir as (...callArgs: unknown[]) => ReturnType<typeof fs.readdir>)(target, ...args);
      }) as typeof fs.readdir
    );
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(
      (async (target: Parameters<typeof fs.readFile>[0], ...args: unknown[]) => {
        const file = String(target);
        const id = virtualId(file);
        if (path.basename(file) === 'meta.json' && id) {
          return JSON.stringify({
            ...seedSummary,
            id,
            title: id,
            conversationId: id === targetId ? conversationId : null,
            chatIds: id === targetId ? [conversationId] : []
          });
        }
        return (realReadFile as (...callArgs: unknown[]) => ReturnType<typeof fs.readFile>)(target, ...args);
      }) as typeof fs.readFile
    );

    try {
      expect((await findSessionByConversation(conversationId, { requireUnique: true }))?.id).toBe(targetId);
      expect((await realReaddir(rootPath)).some(name => virtualNames.has(name))).toBe(false);
    } finally {
      readSpy.mockRestore();
      readdirSpy.mockRestore();
      statSpy.mockRestore();
      resetSessionStoreForTests();
      await deleteSession(seed.id);
    }
  }, 90_000);

  it('does not cache a transient root scan failure as an authoritative empty attachment catalog', async () => {
    const conversationId = `conv-transient-catalog-${Date.now()}`;
    const created = await createSession({ conversationId, title: 'durable attachment' });
    await flushSessions();
    resetSessionStoreForTests();

    const rootPath = sessionsRoot();
    const realReaddir = fs.readdir.bind(fs);
    let failedOnce = false;
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(
      (async (target: Parameters<typeof fs.readdir>[0], ...args: unknown[]) => {
        if (!failedOnce && String(target) === rootPath) {
          failedOnce = true;
          throw Object.assign(new Error('transient session-root read failure'), { code: 'EBUSY' });
        }
        return (realReaddir as (...callArgs: unknown[]) => ReturnType<typeof fs.readdir>)(target, ...args);
      }) as typeof fs.readdir
    );

    try {
      await expect(findSessionByConversation(conversationId, { requireUnique: true })).rejects.toMatchObject({
        code: 'EBUSY'
      });
      expect((await findSessionByConversation(conversationId, { requireUnique: true }))?.id).toBe(created.id);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('numbers events in append order and reads them back unchanged', async () => {
    const summary = await createSession({ title: 'ordering', conversationId: null });
    const kinds: SessionEvent['kind'][] = ['user_message', 'turn_start', 'progress', 'turn_end'];
    await appendEvent(summary.id, {
      time: 1000,
      source: 'extension',
      kind: 'user_message',
      message: { text: 'do the thing', truncated: false, chars: 12 }
    });
    await appendEvent(summary.id, { time: 1001, source: 'extension', kind: 'turn_start' });
    await appendEvent(summary.id, {
      time: 1002,
      source: 'extension',
      kind: 'progress',
      message: { text: 'reading files', truncated: false, chars: 13 }
    });
    await appendEvent(summary.id, { time: 1003, source: 'extension', kind: 'turn_end', outcome: 'completed' });

    const events = await readEvents(summary.id);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(events.map((event) => event.kind)).toEqual(kinds);
  });

  /**
   * A file that cannot be read right now is not a file that holds nothing.
   *
   * Reported as #393 from Windows 11: thirteen `no valid metadata projection` warnings inside
   * thirteen milliseconds across several sessions — one catalog sweep, which reads sixty-four
   * folders at a time — and from then on the app behaved as if those chats did not exist.
   * Genuine corruption does not arrive in every session at the same instant; a share lock or an
   * exhausted descriptor table does. Every read path here used to answer such a failure with the
   * value that means "empty", and the empty answer is the destructive one: an unread journal is
   * reported as sequence zero, and the projection is then stamped over a full session.
   */
  it('answers a locked journal with a failure instead of stamping the session empty', async () => {
    const session = await createSession({ title: 'locked journal', conversationId: 'locked-journal' });
    await appendEvent(session.id, { time: 100, source: 'extension', kind: 'turn_start', turnId: 'work' });
    await appendEvent(session.id, { time: 200, source: 'extension', kind: 'turn_end', turnId: 'work', outcome: 'completed' });
    await flushSessions();
    const folder = path.join(sessionsRoot(), session.id);
    const metaBefore = await fs.readFile(path.join(folder, 'meta.json'), 'utf8');
    const journalBefore = await fs.readFile(path.join(folder, 'events.jsonl'), 'utf8');
    resetRecorderForTests();
    resetSessionStoreForTests();

    const stat = fs.stat.bind(fs);
    const spy = vi.spyOn(fs, 'stat').mockImplementation((async (target, ...args) => {
      if (String(target) === path.join(folder, 'events.jsonl')) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      return stat(target, ...args);
    }) as typeof fs.stat);
    try {
      await expect(getSession(session.id)).rejects.toThrow(/locked/);
    } finally {
      spy.mockRestore();
    }

    // Nothing was rewritten while the answer was unknown, so the session is simply itself again.
    expect(await fs.readFile(path.join(folder, 'events.jsonl'), 'utf8')).toBe(journalBefore);
    expect(await fs.readFile(path.join(folder, 'meta.json'), 'utf8')).toBe(metaBefore);
    resetSessionStoreForTests();
    expect((await readEvents(session.id)).map(event => event.seq)).toEqual([1, 2]);
    expect((await getSession(session.id))?.timelineTurns?.work).toMatchObject({ time: 100 });
  });

  /**
   * An empty folder is not a session, and does not get a warning about one.
   *
   * `refusing to treat it as an empty session` was written for metadata that went missing under
   * a session that still has its history. A folder with nothing in it says the same sentence,
   * and it reached two bug reports that way: measured from a reporter's log on 2026-09-25, the
   * same pair of warnings every few minutes for hours, both files simply absent, nothing lost
   * and nothing for anybody to do about it.
   */
  it('says nothing about a session folder that holds nothing, and still reports one that lost its metadata', async () => {
    const empty = path.join(sessionsRoot(), '2026-09-25-0000beef');
    await fs.mkdir(empty, { recursive: true });
    const log = vi.spyOn(console, 'warn');
    try {
      resetSessionStoreForTests();
      expect(await getSession('2026-09-25-0000beef')).toBeNull();
      const lines = getLog().filter(entry => entry.message.includes('2026-09-25-0000beef')).map(entry => entry.message);
      expect(lines, `an empty folder was reported as a session: ${lines.join(' | ')}`).toHaveLength(0);

      // The same folder with history and no metadata is the case the sentence was written for.
      await fs.writeFile(path.join(empty, 'events.jsonl'),
        `${JSON.stringify({ seq: 1, kind: 'note', time: 1, source: 'app', message: { text: 'kept', chars: 4, truncated: false } })}\n`);
      resetSessionStoreForTests();
      await getSession('2026-09-25-0000beef');
      expect(getLog().some(entry => entry.message.includes('2026-09-25-0000beef') && /meta\.json absent/.test(entry.message))).toBe(true);
    } finally {
      log.mockRestore();
      await fs.rm(empty, { recursive: true, force: true });
    }
  });

  /**
   * A file where a session folder should be is an answer, not a refusal.
   *
   * Anything with a session-shaped name in the history folder is read as a session — a stray
   * file somebody dropped there, a leftover from a copy. Opening `<that file>/meta.json` fails
   * with ENOTDIR, which is not a filesystem refusing to cooperate: there is no projection under
   * a file and never was. Reporting it as unreadable would stop the catalog from being cached
   * for the life of the process because of one thing that is not a session at all.
   */
  it('reads a file sitting where a session folder would be as simply absent', async () => {
    const present = await createSession({ title: 'real session', conversationId: 'stray-neighbour' });
    await flushSessions();
    const stray = path.join(sessionsRoot(), '2026-09-25-deadbeef');
    await fs.writeFile(stray, 'not a session');
    try {
      resetRecorderForTests();
      resetSessionStoreForTests();
      expect((await findSessionByConversation('stray-neighbour', { requireUnique: true }))?.id).toBe(present.id);
      expect(await getSession('2026-09-25-deadbeef')).toBeNull();
    } finally {
      await fs.rm(stray, { force: true });
    }
  });

  /**
   * The three answers metadata can give, told apart.
   *
   * `refusing to treat it as an empty session` named neither the file's state nor whether the
   * validated checkpoint beside it was usable, so #393 could not be read as either "your
   * meta.json was truncated" or "this machine would not let the app read it" — which are a
   * restore and a lock, and nothing a reader does about one helps the other.
   */
  it('recovers a damaged projection from its checkpoint and refuses an unreadable one', async () => {
    const session = await createSession({ title: 'damaged projection', conversationId: 'damaged-projection' });
    await appendEvent(session.id, { time: 100, source: 'extension', kind: 'turn_start', turnId: 'work' });
    await flushSessions();
    await appendEvent(session.id, { time: 200, source: 'extension', kind: 'turn_end', turnId: 'work', outcome: 'completed' });
    await flushSessions();
    const folder = path.join(sessionsRoot(), session.id);
    expect((await fs.stat(path.join(folder, 'meta.backup.json'))).size).toBeGreaterThan(0);

    // Truncated bytes are the session's own damage, and the checkpoint is what it is for.
    await fs.writeFile(path.join(folder, 'meta.json'), '{"id":"damaged-pro');
    resetRecorderForTests();
    resetSessionStoreForTests();
    expect((await getSession(session.id))?.title).toBe('damaged projection');

    // A refusal to read is not damage, and may not be answered as "no such session".
    resetSessionStoreForTests();
    const readFile = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, 'readFile').mockImplementation((async (target: Parameters<typeof fs.readFile>[0], ...args: unknown[]) => {
      if (String(target).startsWith(path.join(folder, 'meta'))) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return (readFile as (...input: unknown[]) => Promise<unknown>)(target, ...args);
    }) as unknown as typeof fs.readFile);
    try {
      await expect(getSession(session.id)).rejects.toThrow(/EACCES/);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not mistake damaged metadata in an existing session folder for a deleted chat', async () => {
    const session = await createSession({ title: 'metadata unavailable', conversationId: 'metadata-unavailable' });
    await flushSessions();
    const folder = path.join(sessionsRoot(), session.id);
    await fs.writeFile(path.join(folder, 'meta.json'), '{"id":"damaged');
    await fs.rm(path.join(folder, 'meta.backup.json'), { force: true });
    resetRecorderForTests();
    resetSessionStoreForTests();

    expect(await getSession(session.id)).toBeNull();
    await expect(getSessionOrNullIfMissing(session.id)).rejects.toThrow('The session exists but its metadata could not be read.');

    await fs.rm(folder, { recursive: true, force: true });
    resetSessionStoreForTests();
    expect(await getSessionOrNullIfMissing(session.id)).toBeNull();
  });

  /**
   * One unreadable folder may not outlive the moment it was unreadable.
   *
   * The catalog is built once and kept for the life of the process — it answers ownership,
   * retention and the newest resumable handoff — so a folder dropped from one sweep used to be
   * missing from every later answer too. That is the shape #393 reports: the chats came back
   * after a restart, because only the restart rebuilt the catalog.
   */
  it('does not keep a catalog that lost a folder to a read failure', async () => {
    const present = await createSession({ title: 'readable', conversationId: 'catalog-readable' });
    const blocked = await createSession({ title: 'blocked', conversationId: 'catalog-blocked' });
    await flushSessions();
    resetRecorderForTests();
    resetSessionStoreForTests();

    const folder = path.join(sessionsRoot(), blocked.id);
    const readFile = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, 'readFile').mockImplementation((async (target: Parameters<typeof fs.readFile>[0], ...args: unknown[]) => {
      if (String(target).startsWith(path.join(folder, 'meta'))) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return (readFile as (...input: unknown[]) => Promise<unknown>)(target, ...args);
    }) as unknown as typeof fs.readFile);
    try {
      expect(await findSessionByConversation('catalog-readable', { requireUnique: true })).not.toBeNull();
      expect(await findSessionByConversation('catalog-blocked', { requireUnique: true })).toBeNull();
    } finally {
      spy.mockRestore();
    }

    // The lock is gone, and so is the belief that the session was not there.
    expect((await findSessionByConversation('catalog-blocked', { requireUnique: true }))?.id).toBe(blocked.id);
    expect((await findSessionByConversation('catalog-readable', { requireUnique: true }))?.id).toBe(present.id);
  });

  /**
   * The publishing rename may not outrun the bytes it publishes.
   *
   * `writeFile` then `rename` makes the *name* change atomically and says nothing about the
   * contents: the entry can be in place while the data is still in the page cache, so an unclean
   * shutdown in that window leaves a meta.json that exists and is empty — which is exactly the
   * damage the recovery path above cannot undo, since a zero-length projection is no longer a
   * projection of anything. Both the summary and the checkpoint it rotates are flushed first.
   */
  it('flushes a summary and its checkpoint before the rename that publishes them', async () => {
    const steps: string[] = [];
    const label = (file: unknown): string =>
      String(file).includes('meta.backup.json') ? 'checkpoint' : String(file).includes('meta.json') ? 'summary' : '';
    const open = fs.open.bind(fs);
    const rename = fs.rename.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (file, ...args) => {
      const handle = await open(file as string, ...args as []);
      const named = label(file);
      if (named) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { steps.push(`flush ${named}`); return sync(); };
      }
      return handle;
    }) as typeof fs.open);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation((async (from, to) => {
      if (label(to)) steps.push(`publish ${label(to)}`);
      return rename(from as string, to as string);
    }) as typeof fs.rename);
    try {
      const session = await createSession({ title: 'durable summary' });
      await appendEvent(session.id, { time: 100, source: 'extension', kind: 'turn_start', turnId: 'work' });
      await flushSessions();
    } finally {
      openSpy.mockRestore();
      renameSpy.mockRestore();
    }
    // The first write has no valid predecessor to keep; the second rotates one.
    expect(steps.slice(0, 2)).toEqual(['flush summary', 'publish summary']);
    expect(steps).toContain('flush checkpoint');
    for (let i = 0; i < steps.length; i++) {
      if (steps[i]!.startsWith('publish')) {
        expect(steps.slice(0, i), `${steps[i]} was published unflushed`)
          .toContain(`flush ${steps[i]!.slice('publish '.length)}`);
      }
    }
  });

  it.each([false, true])('projects exact handoff ownership even when the question lies outside the bounded page (%s)', async restart => {
    const session = await createSession({ title: 'handoff page', conversationId: 'handoff-page-chat' });
    const text = (value: string) => ({ text: value, chars: value.length, truncated: false });
    const token = 'handoff_token_0123456789';
    await upsertMessageEvent(session.id, { kind: 'user_message', messageId: 'handoff-request', time: 10, source: 'extension', message: text(`[[CLF-HANDOFF:${token}]] Write the brief`) });
    await appendEvent(session.id, { kind: 'turn_start', turnId: 'brief-turn', time: 20, source: 'extension' });
    const brief = await upsertMessageEvent(session.id, { kind: 'assistant_message', messageId: 'brief', turnId: 'brief-turn', time: 30, source: 'extension', final: true, message: text('Saved brief') });
    await appendEvent(session.id, { kind: 'turn_end', turnId: 'brief-turn', time: 40, source: 'extension', outcome: 'completed' });
    await upsertMessageEvent(session.id, { kind: 'user_message', messageId: 'ordinary-request', time: 50, source: 'extension', message: text('Actual request') });
    await appendEvent(session.id, { kind: 'turn_start', turnId: 'ordinary-turn', time: 60, source: 'extension' });
    const reply = await upsertMessageEvent(session.id, { kind: 'assistant_message', messageId: 'ordinary-reply', turnId: 'ordinary-turn', time: 70, source: 'extension', final: true, message: text('Actual reply') });
    await flushSessions();
    if (restart) resetSessionStoreForTests();
    expect(await readEvents(session.id, { from: brief.event.seq, limit: 1 })).toEqual([expect.objectContaining({ compactionToken: token, messageId: 'brief' })]);
    expect(await readRecentEvents(session.id, 1, { before: brief.event.seq + 1, kinds: ['assistant_message'] })).toEqual([expect.objectContaining({ compactionToken: token })]);
    expect(await readEvents(session.id, { from: reply.event.seq, limit: 1 })).toEqual([expect.objectContaining({ compactionToken: null, messageId: 'ordinary-reply' })]);
  });

  it.each([false, true])('keeps recovered replies in their original turn across bounded reads and legacy restart (%s)', async restart => {
    const session = await createSession({ title: 'paged turn boundaries', conversationId: 'timeline-boundaries' });
    const text = (value: string) => ({ text: value, chars: value.length, truncated: false });
    await upsertMessageEvent(session.id, { kind: 'user_message', messageId: 'first-question', time: 90, source: 'extension', message: text('First question') });
    const start = await appendEvent(session.id, { kind: 'turn_start', turnId: 'first', time: 100, source: 'extension' });
    await appendEvent(session.id, { kind: 'progress', turnId: 'first', time: 120, source: 'app', message: text('First work') });
    await appendEvent(session.id, { kind: 'turn_end', turnId: 'first', time: 180, source: 'extension', outcome: 'completed' });
    await upsertMessageEvent(session.id, { kind: 'user_message', messageId: 'second-question', time: 200, source: 'extension', message: text('Second question') });
    await appendEvent(session.id, { kind: 'turn_start', turnId: 'second', time: 210, source: 'extension' });
    const work = await appendEvent(session.id, { kind: 'progress', turnId: 'second', time: 230, source: 'app', message: text('Second work') });
    const recovered = await upsertMessageEvent(session.id, { kind: 'assistant_message', turnId: 'first', time: 290,
      authoredAt: 150, messageId: 'first-reply', source: 'extension', message: text('Recovered first answer'), final: true });
    await upsertMessageEvent(session.id, { kind: 'assistant_message', turnId: 'second', time: 280,
      messageId: 'second-reply', source: 'extension', message: text('Second answer'), final: true });
    await appendEvent(session.id, { kind: 'turn_end', turnId: 'second', time: 300, source: 'extension', outcome: 'completed' });
    await flushSessions();
    const folder = path.join(sessionsRoot(), session.id);
    const journal = await fs.readFile(path.join(folder, 'events.jsonl'), 'utf8');
    const before = await readEvents(session.id);
    const coordinates = (event: SessionEvent) => ({ seq: event.seq, position: positionOf(event), time: event.time, turnId: event.turnId });
    const original = before.map(coordinates);
    if (restart) {
      resetRecorderForTests(); resetSessionStoreForTests();
      for (const name of ['meta.json', 'meta.backup.json']) {
        const file = path.join(folder, name);
        const metadata = JSON.parse(await fs.readFile(file, 'utf8'));
        delete metadata.timelineTurns;
        await fs.writeFile(file, JSON.stringify(metadata));
      }
    }
    const page = await readRecentEvents(session.id, 4, { orderByOrigin: true });
    expect(page[0]).toMatchObject({ kind: 'assistant_message', messageId: 'first-reply',
      seq: recovered.event.seq, origin: recovered.event.origin, time: 290, authoredAt: 150, turnId: 'first', turnOrigin: start.seq });
    expect(page[1]?.seq).toBe(work.seq);
    const full = await readEvents(session.id);
    expect(full.map(coordinates)).toEqual(original);
    for (const row of full) {
      const older = await readRecentEvents(session.id, 3, { before: positionOf(row) + 1, orderByOrigin: true });
      const keys = new Set(older.map(event => event.seq));
      expect(older.map(event => event.seq)).toEqual(full.filter(event => keys.has(event.seq)).map(event => event.seq));
    }
    expect((await getSession(session.id))?.activeTurnId).toBeNull();
    expect((await getSession(session.id))?.timelineTurns?.first).toEqual({ origin: start.seq, time: 100,
      endTime: 180, endOrigin: 4, questionId: 'first-question' });
    expect(await fs.readFile(path.join(folder, 'events.jsonl'), 'utf8')).toBe(journal);
  });

  it.each([false, true])('keeps reloaded interim prose before later tools across every read path and restart (%s)', async restart => {
    const session = await createSession({ title: 'native interim ordering', conversationId: 'interim-order' });
    const working = '11111111-1111-4111-8111-111111111111';
    const exchange = '22222222-2222-4222-8222-222222222222';
    const parent = '33333333-3333-4333-8333-333333333333';
    const text = (value: string) => ({ text: value, chars: value.length, truncated: false });
    const start = await appendEvent(session.id, { kind: 'turn_start', source: 'extension', time: 100, turnId: 'working' });
    await upsertMessageEvent(session.id, { kind: 'assistant_message', source: 'extension', time: 110,
      messageId: `assistant:${parent}:${working}:${exchange}`, turnId: 'working', message: text('First update'), final: false });
    const later = await appendEvent(session.id, { kind: 'tool_call', source: 'mcp', time: 150, turnId: 'working',
      call: { callId: 'later-tool', tool: 'read', requestId: 'interim-request', conversationId: 'interim-order',
        attribution: 'request_id', attributionMethod: 'request_id', args: text('{}'), result: text('ok'), outcome: 'ok', durationMs: 1,
        summary: { kind: 'read', title: 'Later tool', tone: 'neutral' } } });
    const interim = await upsertMessageEvent(session.id, { kind: 'assistant_message', source: 'extension', time: 140,
      messageId: `assistant:${exchange}:${working}:${exchange}`, message: text('Second update'), final: false });
    await flushSessions();
    const folder = path.join(sessionsRoot(), session.id);
    const journal = await fs.readFile(path.join(folder, 'events.jsonl'), 'utf8');
    const shardName = createHash('sha256').update(`assistant_message\u0000${interim.event.messageId}`).digest('hex') + '.json';
    const shard = await fs.readFile(path.join(folder, 'messages', shardName), 'utf8');
    if (restart) resetSessionStoreForTests();
    const full = await readEvents(session.id);
    expect(full.map(row => row.seq)).toEqual([start.seq, 2, interim.event.seq, later.seq]);
    for (const page of [
      await readRecentEvents(session.id, 2, { orderByOrigin: true }),
      await readRecentEvents(session.id, 2, { after: 2, orderByOrigin: true }),
      await readEvents(session.id, { from: 3, limit: 2 }),
      (await readActivityEvents(session.id, 3, 2)).events
    ]) {
      expect(page.map(row => row.seq)).toEqual([interim.event.seq, later.seq]);
      expect(page[0]).toMatchObject({ origin: interim.event.origin, time: 140, turnOrigin: start.seq });
      expect(page[0]?.turnId).toBeUndefined();
    }
    const summary = await getSession(session.id);
    expect(summary?.activeTurnId).toBe('working');
    expect(summary?.lastAssistantFinalAt).toBeNull();
    expect(await fs.readFile(path.join(folder, 'events.jsonl'), 'utf8')).toBe(journal);
    expect(await fs.readFile(path.join(folder, 'messages', shardName), 'utf8')).toBe(shard);
  });

  it('preserves the legacy authored position when a reload changes the provider timestamp for the same UUID', async () => {
    const session = await createSession({ title: 'reload authored timestamp' });
    const owner = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const providerMessageId = '11111111-2222-4333-8444-555555555555';
    const message = { text: 'The recorded answer', chars: 19, truncated: false };
    const first = await upsertMessageEvent(session.id, { kind: 'assistant_message', source: 'extension', final: true,
      messageId: `assistant:${owner}:${owner}:1789662776481`, providerMessageId, time: 1789662900000, message });
    const replay = await upsertMessageEvent(session.id, { kind: 'assistant_message', source: 'extension', final: true,
      messageId: `assistant:${owner}:${owner}:1789662999999`, providerMessageId, time: 1789663000000,
      authoredAt: 1789662999999, message }, { preferTime: true });
    expect(replay.event).toMatchObject({ messageId: first.event.messageId, time: first.event.time,
      origin: first.event.origin, authoredAt: 1789662776481 });
    expect(await readEvents(session.id)).toHaveLength(1);
  });

  it('reorders late events only inside the durable turn that owns them', async () => {
    const summary = await createSession({ title: 'deferred append' });
    await appendEvent(summary.id, { time: 1000, source: 'extension', kind: 'turn_start', turnId: 'g-order' });
    await appendEvent(summary.id, {
      time: 5000,
      source: 'extension',
      kind: 'progress',
      turnId: 'g-order',
      message: { text: 'later progress', truncated: false, chars: 14 }
    });
    // Arrived late, but logically happened between the two rows above.
    await appendEvent(summary.id, {
      time: 2000,
      source: 'extension',
      kind: 'progress',
      turnId: 'g-order',
      message: { text: 'earlier progress', truncated: false, chars: 16 }
    });
    await appendEvent(summary.id, { time: 6000, source: 'extension', kind: 'turn_end', turnId: 'g-order', outcome: 'completed' });
    const events = await readEvents(summary.id);
    expect(events.map((event) => event.kind)).toEqual(['turn_start', 'progress', 'progress', 'turn_end']);
    expect(events.slice(1, 3).map((event) => event.time)).toEqual([2000, 5000]);
    // The JSONL stays append-only: the logically earlier progress still has the later seq.
    expect(events[1]!.seq).toBeGreaterThan(events[2]!.seq);
  });

  it('keeps a session from ageing backwards when a call is written late', async () => {
    const summary = await createSession({ title: 'late append' });
    const now = Date.now();
    await appendEvent(summary.id, { time: now, source: 'extension', kind: 'turn_end', outcome: 'completed' });
    await appendEvent(summary.id, { time: now - 5000, source: 'mcp', kind: 'turn_start' });
    expect((await getSession(summary.id))?.updatedAt).toBe(now);
  });

  it('filters by kind and by starting sequence number', async () => {
    const summary = await createSession({ title: 'filters' });
    for (let i = 0; i < 6; i++) {
      await appendEvent(summary.id, {
        time: 1000 + i,
        source: 'extension',
        kind: i % 2 === 0 ? 'progress' : 'turn_start',
        ...(i % 2 === 0 ? { message: { text: `step ${i}`, truncated: false, chars: 6 } } : {})
      } as never);
    }
    const progress = await readEvents(summary.id, { kinds: ['progress'] });
    expect(progress).toHaveLength(3);
    const tail = await readEvents(summary.id, { from: 4 });
    expect(tail.every((event) => event.seq >= 4)).toBe(true);
    expect(await readEvents(summary.id, { limit: 2 })).toHaveLength(2);
  });

  it('scans recovery user history independently of the recent evidence window and overlays canonical revisions', async () => {
    const summary = await createSession({ title: 'recovery user scan' });
    const message = (text: string) => ({ text, chars: text.length, truncated: false });
    const user = (messageId: string, text: string, time: number) => ({
      kind: 'user_message' as const, source: 'extension' as const, time, messageId, message: message(text)
    });
    await appendEvent(summary.id, user('earliest', 'Original instructions', 1));
    await appendEvent(summary.id, user('revised', 'Superseded legacy text', 2));
    await appendEvent(summary.id, user('automated', 'Legacy text must not resurrect', 3));
    for (let i = 0; i < 50; i++) await appendEvent(summary.id, {
      kind: 'note', source: 'app', time: i + 4, message: message('Unrelated execution evidence')
    });
    await upsertMessageEvent(summary.id, user('revised', 'Canonical correction', 60));
    await upsertMessageEvent(summary.id, { ...user('automated', 'Generated follow-up', 61), automatic: true });
    await upsertMessageEvent(summary.id, user('latest', 'Final instruction', 62));
    const expected = ['Original instructions', 'Canonical correction', 'Final instruction'];
    const read = async () => (await readRecoveryUserEvents(summary.id, event => event.automatic !== true)).map(event => event.message.text);
    expect(await read()).toEqual(expected);
    await flushSessions();
    resetSessionStoreForTests();
    expect(await read()).toEqual(expected);
  });

  it('fails recovery explicitly on scan-budget exhaustion, retention-budget exhaustion or an unreadable journal row', async () => {
    const summary = await createSession({ title: 'recovery limits' });
    await appendEvent(summary.id, { kind: 'user_message', source: 'extension', time: 1,
      messageId: 'required', message: { text: 'Required instruction', chars: 20, truncated: false } });
    await expect(readRecoveryUserEvents(summary.id, () => true, { maxScanBytes: 1 }))
      .rejects.toThrow('recorded_user_history_exceeds_recovery_budget');
    await expect(readRecoveryUserEvents(summary.id, () => true, { maxRetainedBytes: 1 }))
      .rejects.toThrow('recorded_user_history_exceeds_recovery_budget');
    await flushSessions();
    await fs.appendFile(path.join(sessionsRoot(), summary.id, 'events.jsonl'), '{unreadable\n');
    await expect(readRecoveryUserEvents(summary.id, () => true)).rejects.toThrow('recorded_user_history_unavailable');
  });

  it('does not silently skip an unreadable canonical user shard during recovery, even while open', async () => {
    const summary = await createSession({ title: 'unreadable recovery shard' });
    await upsertMessageEvent(summary.id, { kind: 'user_message', source: 'extension', time: 1,
      messageId: 'required', message: { text: 'Required instruction', chars: 20, truncated: false } });
    await flushSessions();
    const name = createHash('sha256').update('user_message\u0000required').digest('hex') + '.json';
    await fs.writeFile(path.join(sessionsRoot(), summary.id, 'messages', name), '{unreadable');
    await expect(readRecoveryUserEvents(summary.id, () => true)).rejects.toThrow('recorded_user_history_unavailable');
    resetSessionStoreForTests();
    await expect(readRecoveryUserEvents(summary.id, () => true)).rejects.toThrow('recorded_user_history_unavailable');
  });

  it('preserves app-staged attachment identity and preview when native metadata observes the same user send', async () => {
    const summary = await createSession({ title: 'attachment custody' });
    const original = { id: 'app-staged-id', name: 'example.png', size: 123, mimeType: 'image/png', preview: 'data:image/webp;base64,YQ==' };
    const base = { kind: 'user_message' as const, source: 'extension' as const, time: 100, messageId: 'native-user',
      message: { text: '', chars: 0, truncated: false } };
    await upsertMessageEvent(summary.id, { ...base, inputId: 'app-input', attachments: [original] });
    await upsertMessageEvent(summary.id, { ...base, attachments: [{ ...original, id: 'provider-file-id', preview: undefined }] });
    const [recorded] = await readEvents(summary.id, { kinds: ['user_message'] });
    expect(recorded).toMatchObject({ inputId: 'app-input', attachments: [original] });
  });

  it('keeps the original anchor when provider creation time changes on reload, without merging sibling messages', async () => {
    const summary = await createSession({ title: 'provider timestamp revision' });
    const row = (messageId: string, providerMessageId: string) => ({
      kind: 'assistant_message' as const, source: 'extension' as const, time: 100,
      messageId, providerMessageId, message: { text: 'Same greeting', chars: 13, truncated: false },
      final: true, state: 'final' as const
    });
    const first = await upsertMessageEvent(summary.id, row('assistant:working:exchange:1000', 'provider-one'));
    await upsertMessageEvent(summary.id, row('assistant:working:exchange:1100', 'provider-two'));
    const replay = await upsertMessageEvent(summary.id,
      { ...row('assistant:working:exchange:2000', 'provider-one'), time: 900 }, { preferTime: true });
    expect(replay.event.messageId).toBe(first.event.messageId);
    expect(replay.event.origin).toBe(first.event.origin);
    expect(replay.event.time).toBe(first.event.time);
    await flushSessions();
    const rows = await readEvents(summary.id, { kinds: ['assistant_message'] });
    expect(rows).toHaveLength(2);
  });

  it('reads already stored reload aliases once at their original position without deleting source shards', async () => {
    const summary = await createSession({ title: 'existing reload aliases' });
    const first = await upsertMessageEvent(summary.id, { kind: 'assistant_message', source: 'extension', time: 100,
      messageId: 'assistant:working:exchange:1000', providerMessageId: 'actual-provider-uuid',
      message: { text: 'The old complete answer.', chars: 24, truncated: false }, final: true, state: 'final' });
    await upsertMessageEvent(summary.id, { kind: 'user_message', source: 'extension', time: 200,
      messageId: 'new-user', message: { text: 'ghjkghk', chars: 7, truncated: false } });
    await flushSessions();
    const duplicate = { ...first.event, seq: first.event.seq + 2, origin: first.event.seq + 2,
      time: 300, messageId: 'assistant:working:exchange:2000', turnId: undefined };
    const name = createHash('sha256').update(`assistant_message\u0000${duplicate.messageId}`).digest('hex') + '.json';
    const file = path.join(sessionsRoot(), summary.id, 'messages', name);
    await fs.writeFile(file, JSON.stringify(duplicate));
    resetSessionStoreForTests();
    const rows = await readEvents(summary.id, { kinds: ['assistant_message', 'user_message'] });
    expect(rows.map(row => row.kind)).toEqual(['assistant_message', 'user_message']);
    expect(rows[0]?.kind === 'assistant_message' && rows[0].origin).toBe(first.event.origin);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).messageId).toBe(duplicate.messageId);
    await upsertMessageEvent(summary.id, { ...duplicate, message: { text: 'The corrected complete answer.', chars: 30, truncated: false } });
    resetSessionStoreForTests();
    expect(await readEvents(summary.id, { kinds: ['assistant_message'] })).toHaveLength(1);
  });

  it('selects terminal alias content independently of cursor and repairs an otherwise current legacy summary once', async () => {
    const summary = await createSession({ title: 'legacy alias checkpoint' });
    const first = await upsertMessageEvent(summary.id, { kind: 'assistant_message', source: 'extension', time: 100,
      messageId: 'first', providerMessageId: 'same-provider', turnId: 'original-turn', goalEligible: true,
      message: { text: 'Old final', chars: 9, truncated: false }, final: true, state: 'final' });
    await flushSessions();
    const metaFile = path.join(sessionsRoot(), summary.id, 'meta.json');
    const baseline = JSON.parse(await fs.readFile(metaFile, 'utf8'));
    const streaming = { ...first.event, messageId: 'streaming-alias', origin: 3, seq: 30, time: 300,
      message: { text: 'Partial', chars: 7, truncated: false }, final: false, state: 'streaming' as const };
    const terminal = { ...first.event, messageId: 'final-alias', origin: 4, seq: 20, time: 400,
      turnId: undefined, goalEligible: undefined,
      message: { text: 'Latest complete final answer', chars: 28, truncated: false } };
    const files: string[] = [];
    for (const event of [streaming, terminal]) {
      const name = createHash('sha256').update(`assistant_message\u0000${event.messageId}`).digest('hex') + '.json';
      const file = path.join(sessionsRoot(), summary.id, 'messages', name);
      await fs.writeFile(file, JSON.stringify(event)); files.push(file);
    }
    const extraTokens = eventTokens(streaming) + eventTokens(terminal);
    const oldMeta = { ...baseline, __historySeq: 30, events: baseline.events + 2,
      estimatedTokens: baseline.estimatedTokens + extraTokens,
      contextTokens: baseline.contextTokens + extraTokens - 1 };
    delete oldMeta.__canonicalProjection;
    await fs.writeFile(metaFile, JSON.stringify(oldMeta));
    resetSessionStoreForTests();
    const recovered = await getSession(summary.id);
    const expectedTokens = baseline.estimatedTokens - eventTokens(first.event) + eventTokens(terminal);
    expect(recovered).toMatchObject({ events: baseline.events, estimatedTokens: expectedTokens,
      contextTokens: baseline.contextTokens - modelContextEventTokens(first.event) + modelContextEventTokens(terminal) });
    const rows = await readEvents(summary.id, { kinds: ['assistant_message'], from: 21 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ messageId: 'first', time: 100, origin: first.event.origin,
      seq: 30, turnId: 'original-turn', goalEligible: true, message: terminal.message });
    const repairedMeta = await fs.readFile(metaFile, 'utf8');
    resetSessionStoreForTests();
    expect((await getSession(summary.id))?.estimatedTokens).toBe(expectedTokens);
    expect(await fs.readFile(metaFile, 'utf8')).toBe(repairedMeta);
    expect(JSON.parse(await fs.readFile(files[0]!, 'utf8')).seq).toBe(30);
    expect(JSON.parse(await fs.readFile(files[1]!, 'utf8')).seq).toBe(20);
  });

  it('never downgrades a final canonical message when a stale streaming snapshot arrives later', async () => {
    const summary = await createSession({ title: 'terminal canonical final' });
    const messageId = 'msg-terminal-final';
    const final = await upsertMessageEvent(summary.id, {
      time: 100,
      source: 'extension',
      kind: 'assistant_message',
      messageId,
      message: { text: 'Complete answer.', truncated: false, chars: 16 },
      renderedHtml: { text: '<p><strong>Complete</strong> answer.</p>', truncated: false, chars: 40 },
      state: 'final',
      final: true
    });
    const stale = await upsertMessageEvent(summary.id, {
      time: 120,
      source: 'extension',
      kind: 'assistant_message',
      messageId,
      message: { text: 'Complete', truncated: false, chars: 8 },
      renderedHtml: { text: '<p>Complete</p>', truncated: false, chars: 15 },
      state: 'streaming',
      final: false
    });

    expect(stale.changed).toBe(false);
    expect(stale.event.seq).toBe(final.event.seq);
    const [stored] = await readEvents(summary.id, { kinds: ['assistant_message'] });
    expect(stored?.kind === 'assistant_message' && stored.final).toBe(true);
    expect(stored?.kind === 'assistant_message' && stored.message.text).toBe('Complete answer.');
  });

  // #2097: after a Stop the page reported the first sentence as final, but ChatGPT had not stopped and
  // kept writing the same message. The rest was thrown away because "final is terminal".
  it('keeps the rest of a message that continues after the page reported it final', async () => {
    const summary = await createSession({ title: 'final that continues' });
    const messageId = 'msg-continues';
    const text = (value: string) => ({ text: value, truncated: false, chars: value.length });
    await upsertMessageEvent(summary.id, { time: 100, source: 'extension', kind: 'assistant_message', messageId,
      message: text('I found the relevant code paths.'), state: 'final', final: true });
    const more = await upsertMessageEvent(summary.id, { time: 140, source: 'extension', kind: 'assistant_message', messageId,
      message: text('I found the relevant code paths. There are two separations to keep.'), state: 'streaming', final: false });
    expect(more.changed).toBe(true);
    // The grown message is still final; a delayed shorter streaming snapshot must not shrink it (CodeRabbit on #2099).
    const delayed = await upsertMessageEvent(summary.id, { time: 150, source: 'extension', kind: 'assistant_message', messageId,
      message: text('I found the relevant code paths. There'), state: 'streaming', final: false });
    expect(delayed.changed).toBe(false);
    // The worker dock's answer line follows the grown text, not the first sentence.
    expect((await getSession(summary.id))?.lastAnswerLine).toContain('There are two separations');
    // A delayed final replay of only the first sentence is not a correction and cannot cut the text back.
    const replay = await upsertMessageEvent(summary.id, { time: 160, source: 'extension', kind: 'assistant_message', messageId,
      message: text('I found the relevant code paths.'), state: 'final', final: true });
    expect(replay.changed).toBe(false);
    const done = await upsertMessageEvent(summary.id, { time: 180, source: 'extension', kind: 'assistant_message', messageId,
      message: text('I found the relevant code paths. There are two separations to keep. Done.'), state: 'final', final: true });
    expect(done.changed).toBe(true);
    const stored = await readEvents(summary.id, { kinds: ['assistant_message'] });
    const last = stored.at(-1);
    expect(last?.kind === 'assistant_message' && last.message.text).toBe('I found the relevant code paths. There are two separations to keep. Done.');
    expect(last?.kind === 'assistant_message' && last.final).toBe(true);
    // An unrelated or shorter streaming snapshot of a final message is still ignored.
    const stale = await upsertMessageEvent(summary.id, { time: 200, source: 'extension', kind: 'assistant_message', messageId,
      message: text('I found'), state: 'streaming', final: false });
    expect(stale.changed).toBe(false);
    const other = await upsertMessageEvent(summary.id, { time: 210, source: 'extension', kind: 'assistant_message', messageId,
      message: text('Something else entirely, and it is even longer than the final text above it was.'), state: 'streaming', final: false });
    expect(other.changed).toBe(false);
  });

  // CodeRabbit on #2099: streaming first, final later, then the continuation: the answer line must follow the text.
  it('shows the grown text in the answer line when a streaming message becomes final and then continues', async () => {
    const summary = await createSession({ title: 'answer line of a growing final' });
    const messageId = 'msg-line';
    const text = (value: string) => ({ text: value, truncated: false, chars: value.length });
    await upsertMessageEvent(summary.id, { time: 80, source: 'extension', kind: 'assistant_message', messageId,
      message: text('First part'), state: 'streaming', final: false });
    await upsertMessageEvent(summary.id, { time: 100, source: 'extension', kind: 'assistant_message', messageId,
      message: text('First part is done.'), state: 'final', final: true });
    expect((await getSession(summary.id))?.lastAnswerLine).toBe('First part is done.');
    await upsertMessageEvent(summary.id, { time: 140, source: 'extension', kind: 'assistant_message', messageId,
      message: text('First part is done. And then more.'), state: 'streaming', final: false });
    expect((await getSession(summary.id))?.lastAnswerLine).toBe('First part is done. And then more.');
  });

  it('does not let an older message with the same first line take over the answer line when it grows', async () => {
    const summary = await createSession({ title: 'two finals with one first line' });
    const text = (value: string) => ({ text: value, truncated: false, chars: value.length });
    await upsertMessageEvent(summary.id, { time: 100, source: 'extension', kind: 'assistant_message', messageId: 'older',
      message: text('Done.'), state: 'final', final: true });
    await upsertMessageEvent(summary.id, { time: 200, source: 'extension', kind: 'assistant_message', messageId: 'newer',
      message: text('Done.\nSecond answer.'), state: 'final', final: true });
    expect((await getSession(summary.id))?.lastAnswerLine).toBe('Done.');
    await upsertMessageEvent(summary.id, { time: 240, source: 'extension', kind: 'assistant_message', messageId: 'older',
      message: text('Done. And then a lot more text for the older one.'), state: 'streaming', final: false });
    expect((await getSession(summary.id))?.lastAnswerLine).toBe('Done.');
  });

  // CodeRabbit on #2099: an authored-time promotion moves the message's own time forward; it must not count as "a newer final".
  it('updates the answer line of a growing message whose time was promoted by the same revision', async () => {
    const summary = await createSession({ title: 'promoted time' });
    const text = (value: string) => ({ text: value, truncated: false, chars: value.length });
    await upsertMessageEvent(summary.id, { time: 100, source: 'extension', kind: 'assistant_message', messageId: 'm',
      message: text('Done.'), state: 'final', final: true });
    await upsertMessageEvent(summary.id, { time: 150, source: 'extension', kind: 'assistant_message', messageId: 'm',
      message: text('Done. And then more.'), state: 'streaming', final: false }, { preferTime: true });
    expect((await getSession(summary.id))?.lastAnswerLine).toBe('Done. And then more.');
  });

  it('keeps rich HTML when the same canonical prose is reobserved without rendered HTML', async () => {
    const summary = await createSession({ title: 'sparse rich final' });
    const messageId = 'msg-sparse-rich';
    const providerMessageId = 'f0f00016-1111-4111-8111-111111111111';
    const message = { text: 'Bold answer', truncated: false, chars: 11 };
    await upsertMessageEvent(summary.id, {
      time: 200,
      source: 'extension',
      kind: 'assistant_message',
      messageId,
      message,
      renderedHtml: { text: '<p><strong>Bold</strong> answer</p>', truncated: false, chars: 35 },
      providerMessageId,
      state: 'final',
      final: true
    });
    const repeated = await upsertMessageEvent(summary.id, {
      time: 220,
      source: 'extension',
      kind: 'assistant_message',
      messageId,
      message,
      state: 'final',
      final: true
    });

    expect(repeated.changed).toBe(false);
    expect(repeated.event.kind === 'assistant_message' && repeated.event.providerMessageId).toBe(providerMessageId);
    expect(repeated.event.kind === 'assistant_message' && repeated.event.renderedHtml?.text).toBe(
      '<p><strong>Bold</strong> answer</p>'
    );
    expect(await readEvents(summary.id, { kinds: ['assistant_message'] })).toHaveLength(1);
  });

  it('lets an authoritative page-model timestamp correct a delayed DOM first sight', async () => {
    const summary = await createSession({ title: 'authored timestamp correction' });
    const messageId = 'user-authored-time';
    const message = { text: 'the real question', truncated: false, chars: 17 };
    const first = await upsertMessageEvent(summary.id, {
      time: 20_000,
      source: 'extension',
      kind: 'user_message',
      messageId,
      message
    });
    const corrected = await upsertMessageEvent(
      summary.id,
      {
        time: 10_000,
        source: 'extension',
        kind: 'user_message',
        messageId,
        message
      },
      { preferTime: true }
    );

    expect(corrected.changed).toBe(true);
    expect(corrected.event.time).toBe(10_000);
    expect(corrected.event.kind === 'user_message' && corrected.event.origin).toBe(first.event.seq);
    const [stored] = await readEvents(summary.id, { kinds: ['user_message'] });
    expect(stored?.time).toBe(10_000);
    expect(stored?.kind === 'user_message' && stored.origin).toBe(first.event.seq);
  });

  it('revises one canonical row only when the website logical identity is the same', async () => {
    const summary = await createSession({ title: 'stable website identity' });
    const turnId = 'g-stream-growth';
    const logicalId = 'thought-website-parent';
    const snapshots = [
      'Eight calls in, still zero writes.',
      'Eight calls in, still zero writes. The repo was already very',
      'Eight calls in, still zero writes. The repo was already very dirty before this check.'
    ];

    for (let index = 0; index < snapshots.length; index++) {
      const text = snapshots[index]!;
      await upsertMessageEvent(summary.id, {
        time: 100 + index,
        source: 'extension',
        kind: 'assistant_message',
        turnId,
        messageId: logicalId,
        message: { text, truncated: false, chars: text.length },
        state: index === snapshots.length - 1 ? 'final' : 'streaming',
        final: index === snapshots.length - 1
      });
    }

    const messages = await readEvents(summary.id, { kinds: ['assistant_message'] });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.kind === 'assistant_message' && messages[0].messageId).toBe(logicalId);
    expect(messages[0]?.kind === 'assistant_message' && messages[0].message.text).toBe(snapshots.at(-1));
    expect(messages[0]?.kind === 'assistant_message' && messages[0].state).toBe('final');
  });

  it('keeps the first sequence as the origin of a revised stable user message', async () => {
    const summary = await createSession({ title: 'stable user boundary' });
    const message = { text: 'the user turn boundary', truncated: false, chars: 22 };
    const first = await upsertMessageEvent(summary.id, {
      time: 100,
      source: 'extension',
      kind: 'user_message',
      turnId: 'page-user-before',
      messageId: 'user-stable-boundary',
      message
    });
    const revised = await upsertMessageEvent(summary.id, {
      time: 200,
      source: 'extension',
      kind: 'user_message',
      turnId: 'page-user-after',
      messageId: 'user-stable-boundary',
      message
    });

    expect(revised.changed).toBe(true);
    expect(first.event.kind === 'user_message' && first.event.origin).toBe(first.event.seq);
    expect(revised.event.kind === 'user_message' && revised.event.origin).toBe(first.event.seq);
    expect(revised.event.seq).toBeGreaterThan(first.event.seq);
    const stored = await readEvents(summary.id, { kinds: ['user_message'] });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.kind === 'user_message' && stored[0].origin).toBe(first.event.seq);
  });

  it('never merges distinct website identities merely because their prose is a prefix continuation', async () => {
    const summary = await createSession({ title: 'distinct website identities' });
    const turnId = 'g-distinct-prefix';
    const first = 'First checkpoint.';
    const second = 'First checkpoint. Second checkpoint.';

    for (const [messageId, text] of [
      ['thought-parent-a', first],
      ['thought-parent-b', second]
    ] as const) {
      await upsertMessageEvent(summary.id, {
        time: Date.now(),
        source: 'extension',
        kind: 'assistant_message',
        turnId,
        messageId,
        message: { text, truncated: false, chars: text.length },
        state: 'streaming',
        final: false
      });
    }

    const messages = await readEvents(summary.id, { kinds: ['assistant_message'] });
    expect(messages).toHaveLength(2);
    expect(messages.map((event) => event.kind === 'assistant_message' && event.messageId)).toEqual([
      'thought-parent-a',
      'thought-parent-b'
    ]);
  });

  it('does not merge separate streaming commentary that merely shares a turn', async () => {
    const summary = await createSession({ title: 'separate streaming commentary' });
    const turnId = 'g-separate-commentary';
    for (const [messageId, text] of [
      ['comment-a', 'First three are clean; continuing the checks.'],
      ['comment-b', 'Eight calls in; still zero writes.']
    ] as const) {
      await upsertMessageEvent(summary.id, {
        time: Date.now(),
        source: 'extension',
        kind: 'assistant_message',
        turnId,
        messageId,
        message: { text, truncated: false, chars: text.length },
        state: 'streaming',
        final: false
      });
    }

    const messages = await readEvents(summary.id, { kinds: ['assistant_message'] });
    expect(messages).toHaveLength(2);
    expect(messages.map((event) => event.kind === 'assistant_message' && event.message.text)).toEqual([
      'First three are clean; continuing the checks.',
      'Eight calls in; still zero writes.'
    ]);
  });

  it('keeps a settled raw website id distinct from a different provisional id', async () => {
    const summary = await createSession({ title: 'different id at final' });
    const turnId = 'g-stream-final-remount';
    const text = 'The completed answer is already fully visible.';
    await upsertMessageEvent(summary.id, {
      time: 100,
      source: 'extension',
      kind: 'assistant_message',
      turnId,
      messageId: 'raw-streaming',
      message: { text, truncated: false, chars: text.length },
      state: 'streaming',
      final: false
    });
    await upsertMessageEvent(summary.id, {
      time: 110,
      source: 'extension',
      kind: 'assistant_message',
      turnId,
      messageId: 'raw-final-remount',
      message: { text, truncated: false, chars: text.length },
      state: 'final',
      final: true
    });

    const messages = await readEvents(summary.id, { kinds: ['assistant_message'] });
    expect(messages).toHaveLength(2);
    expect(messages.map((event) => event.kind === 'assistant_message' && event.messageId)).toEqual([
      'raw-streaming',
      'raw-final-remount'
    ]);
    expect(messages[1]?.kind === 'assistant_message' && messages[1].state).toBe('final');
  });

  it('keeps running counters and a token estimate on the summary', async () => {
    const summary = await createSession({ title: 'counters' });
    await appendEvent(summary.id, {
      time: 1,
      source: 'extension',
      kind: 'user_message',
      message: { text: 'x'.repeat(400), truncated: false, chars: 400 }
    });
    await appendEvent(summary.id, {
      time: 2,
      source: 'extension',
      kind: 'chat_error',
      message: { text: 'something broke', truncated: false, chars: 15 }
    });
    await appendEvent(summary.id, { time: 3, source: 'extension', kind: 'turn_end', outcome: 'interrupted' });

    const after = await getSession(summary.id);
    expect(after?.userMessages).toBe(1);
    expect(after?.errors).toBe(1);
    expect(after?.lastTurnOutcome).toBe('interrupted');
    expect(after?.estimatedTokens).toBeGreaterThanOrEqual(100);
  });

  it("keeps what a worker's dock line shows: a failed step, its last answer's first line, and a wait on ChatGPT's approval card (#1831)", async () => {
    const summary = await createSession({ title: 'worker line' });
    const at = summary.startedAt;
    const call = (time: number, title: string, tone: 'neutral' | 'bad') => appendEvent(summary.id, {
      time, source: 'mcp', kind: 'tool_call',
      call: { callId: `call-${time}`, tool: 'exec', attribution: 'request_id', requestId: `wfr-${time}`, conversationId: 'c-line', attributionMethod: 'request_id',
        args: { text: '{}', truncated: false, chars: 2 }, result: { text: 'x', truncated: false, chars: 1 }, outcome: 'ok', durationMs: 1,
        summary: { title, tone, kind: 'run' } }
    });
    await call(at + 10, 'Ran npm test', 'bad');
    expect(await getSession(summary.id)).toMatchObject({ lastToolActivity: { kind: 'run', title: 'Ran npm test', tone: 'bad' } });
    await call(at + 20, 'Ran npm test again', 'neutral');
    expect((await getSession(summary.id))!.lastToolActivity).toEqual({ kind: 'run', title: 'Ran npm test again' });
    // ChatGPT's approval card holds the turn: the line says so until it is answered.
    const approval = (time: number, text: string) => appendEvent(summary.id, {
      time, source: 'app', kind: 'progress', progressId: `${APPROVAL_PROGRESS_PREFIX}c-line`, message: { text, truncated: false, chars: text.length }
    });
    await approval(at + 30, APPROVAL_WAITING_TEXT);
    expect((await getSession(summary.id))!.approvalWaitingAt).toBe(at + 30);
    await approval(at + 40, APPROVAL_ANSWERED_TEXT);
    expect((await getSession(summary.id))!.approvalWaitingAt).toBeNull();
    // The first line of the last final answer, without Markdown marks, bounded.
    const answer = '## **Done.** All 12 tests pass now\n\nThe fix was in `parse()`.';
    await upsertMessageEvent(summary.id, { kind: 'assistant_message', source: 'extension', time: at + 50, messageId: 'a-1', final: true,
      message: { text: answer, truncated: false, chars: answer.length } });
    expect((await getSession(summary.id))!.lastAnswerLine).toBe('Done. All 12 tests pass now');
    // A later approval wait ends with the next step, even without its "answered" row.
    await approval(at + 60, APPROVAL_WAITING_TEXT);
    await call(at + 70, 'Edited a.ts', 'neutral');
    expect((await getSession(summary.id))!.approvalWaitingAt).toBeNull();
    await flushSessions();
    resetSessionStoreForTests();
    expect(await getSession(summary.id)).toMatchObject({ lastAnswerLine: 'Done. All 12 tests pass now', approvalWaitingAt: null,
      lastToolActivity: { kind: 'run', title: 'Edited a.ts' } });
    // Applied out of order, as a history rebuild applies canonical answers after the journal (CodeRabbit):
    // an answer older than a wait does not end that wait.
    await approval(at + 80, APPROVAL_WAITING_TEXT);
    await upsertMessageEvent(summary.id, { kind: 'assistant_message', source: 'extension', time: at + 75, messageId: 'a-older', final: true,
      message: { text: 'Older answer', truncated: false, chars: 12 } });
    expect((await getSession(summary.id))!.approvalWaitingAt).toBe(at + 80);
  });

  it('rebuilds a worker line saved before it existed, so an older chat shows its last answer (CodeRabbit)', async () => {
    const summary = await createSession({ title: 'legacy worker line' });
    const answer = 'Finished the migration.';
    await upsertMessageEvent(summary.id, { kind: 'assistant_message', source: 'extension', time: summary.startedAt + 10, messageId: 'a-legacy', final: true,
      message: { text: answer, truncated: false, chars: answer.length } });
    await flushSessions();
    // As a version before #1831 saved it: neither field is there.
    const strip = (value: any): any => {
      if (Array.isArray(value)) return value.map(strip);
      if (!value || typeof value !== 'object') return value;
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) if (key !== 'lastAnswerLine' && key !== 'approvalWaitingAt') out[key] = strip(item);
      return out;
    };
    for (const name of ['meta.json', 'meta.backup.json']) {
      const file = path.join(sessionsRoot(), summary.id, name);
      const saved = await fs.readFile(file, 'utf8').catch(() => null);
      if (saved !== null) await fs.writeFile(file, JSON.stringify(strip(JSON.parse(saved))));
    }
    resetSessionStoreForTests();
    expect(await getSession(summary.id)).toMatchObject({ lastAnswerLine: 'Finished the migration.', approvalWaitingAt: null });
  });

  it('skips tilde fences when it takes an answer\'s first line (CodeRabbit)', async () => {
    const { answerLine } = await import('../src/main/session/store.js');
    expect(answerLine('~~~ts\nconst x = 1;\n~~~')).toBe('const x = 1;');
    expect(answerLine('```\nplain\n```')).toBe('plain');
  });

  it('keeps the exact last attributed tool-call time separate from unrelated session activity', async () => {
    const summary = await createSession({ title: 'tool activity clock' });
    const toolAt = summary.startedAt + 20;
    const laterAt = summary.startedAt + 90;
    await appendEvent(summary.id, {
      time: toolAt,
      source: 'mcp',
      kind: 'tool_call',
      call: {
        callId: 'call-tool-clock',
        tool: 'read',
        attribution: 'request_id',
        requestId: 'wfr-tool-clock',
        conversationId: 'c-tool-clock',
        attributionMethod: 'request_id',
        args: { text: '{"paths":["/project/a.ts"]}', truncated: false, chars: 27 },
        result: { text: 'ok', truncated: false, chars: 2 },
        outcome: 'ok',
        durationMs: 1,
        summary: { title: 'Read a.ts', tone: 'neutral', kind: 'read' }
      }
    });
    // A repaired historical call can be appended later even though it started earlier. It
    // counts as an action, but it must not replace the latest-activity projection.
    await appendEvent(summary.id, {
      time: toolAt - 5,
      source: 'mcp',
      kind: 'tool_call',
      call: {
        callId: 'call-tool-clock-older',
        tool: 'find',
        attribution: 'request_id',
        requestId: 'wfr-tool-clock-older',
        conversationId: 'c-tool-clock',
        attributionMethod: 'request_id',
        args: { text: '{"query":"older"}', truncated: false, chars: 17 },
        result: { text: 'ok', truncated: false, chars: 2 },
        outcome: 'ok',
        durationMs: 1,
        summary: { title: 'Searched older history', tone: 'neutral', kind: 'search' }
      }
    });
    await appendEvent(summary.id, {
      time: laterAt,
      source: 'extension',
      kind: 'note',
      message: { text: 'later but not a tool call', truncated: false, chars: 25 }
    });

    expect(await getSession(summary.id)).toMatchObject({
      updatedAt: laterAt,
      toolCalls: 2,
      lastToolCallAt: toolAt,
      lastToolActivity: { kind: 'read', title: 'Read a.ts' }
    });
    await flushSessions();
    resetSessionStoreForTests();
    expect(await getSession(summary.id)).toMatchObject({
      toolCalls: 2,
      lastToolCallAt: toolAt,
      lastToolActivity: { kind: 'read', title: 'Read a.ts' }
    });
  });

  /**
   * A stopped turn has no final assistant message, so it never moved the activity boundary and
   * a blocked, stopped prime kept its `active` badge on the refused call before the stop.
   */
  it('projects any turn end, a stop included, as an end of recent tool activity', async () => {
    const summary = await createSession({ title: 'turn end boundary' });
    expect((await getSession(summary.id))?.lastTurnEndAt).toBeNull();
    await appendEvent(summary.id, { time: 300, source: 'extension', kind: 'turn_start', turnId: 'g-stop' });
    await appendEvent(summary.id, {
      time: 400,
      source: 'extension',
      kind: 'turn_end',
      turnId: 'g-stop',
      outcome: 'stopped'
    });
    expect((await getSession(summary.id))?.lastTurnEndAt).toBe(400);
  });

  it('projects a stable final assistant message as the exact end of recent tool activity', async () => {
    const summary = await createSession({ title: 'final activity boundary' });
    const messageId = 'assistant-final-activity-boundary';
    await upsertMessageEvent(summary.id, {
      time: 100,
      source: 'extension',
      kind: 'assistant_message',
      messageId,
      message: { text: 'Still working', truncated: false, chars: 13 },
      state: 'streaming',
      final: false
    });
    expect((await getSession(summary.id))?.lastAssistantFinalAt).toBeNull();

    await upsertMessageEvent(summary.id, {
      time: 200,
      source: 'extension',
      kind: 'assistant_message',
      messageId,
      message: { text: 'Finished.', truncated: false, chars: 9 },
      state: 'final',
      final: true
    });

    expect((await getSession(summary.id))?.lastAssistantFinalAt).toBe(200);
  });

  it('keeps the final boundary when a reloaded page reports the same finished answer again', async () => {
    const summary = await createSession({ title: 'final reread' });
    const messageId = 'assistant-final-reread';
    const final = (time: number, text: string, extra: { goalEligible?: boolean; providerMessageId?: string } = {}) =>
      upsertMessageEvent(summary.id, {
        time,
        source: 'extension',
        kind: 'assistant_message',
        messageId,
        message: { text, truncated: false, chars: text.length },
        state: 'final',
        final: true,
        ...extra
      });
    await final(200, 'Finished.');

    // ChatGPT redraws the same answer after a reload or a branch and the page learns more about
    // it: a revision of the stored answer, not a new one.
    expect((await final(900, 'Finished.', { goalEligible: true, providerMessageId: messageId })).changed).toBe(true);
    expect((await getSession(summary.id))?.lastAssistantFinalAt).toBe(200);

    // A final whose text changed is a new answer.
    await final(1000, 'Finished, revised.');
    expect((await getSession(summary.id))?.lastAssistantFinalAt).toBe(1000);
  });

  it('projects a successful worker finish report as the session finish boundary', async () => {
    const summary = await createSession({ title: 'finish boundary' });
    const call = (callId: string, tool: string, finish: boolean) => ({
      callId,
      tool,
      attribution: 'exact',
      requestId: callId,
      conversationId: 'conv-finish',
      attributionMethod: 'request_id',
      args: { text: '{}', truncated: false, chars: 2 },
      result: { text: 'ok', truncated: false, chars: 2 },
      outcome: 'ok',
      durationMs: 1,
      summary: { kind: 'agent', tone: 'good', title: 'Reported the finished task' },
      ...(finish ? { endsActivity: true } : {})
    });
    await appendEvent(summary.id, { time: 300, source: 'mcp', kind: 'tool_call', call: call('c-work', 'read', false) } as SessionEvent);
    expect((await getSession(summary.id))?.lastFinishReportAt).toBeNull();

    await appendEvent(summary.id, { time: 400, source: 'mcp', kind: 'tool_call', call: call('c-finish', 'agents', true) } as SessionEvent);
    const after = await getSession(summary.id);
    expect(after?.lastFinishReportAt).toBe(400);
    expect(after?.lastToolCallAt).toBe(400);
  });

  it('keeps the open turn open when the ChatGPT page detaches mid-turn', async () => {
    const conversationId = 'c-detach-keeps-turn-open';
    const opened = await recordChatObservations(conversationId, [
      { kind: 'user_message', time: 10, text: 'run the long job', messageId: 'detach-user-1' },
      { kind: 'turn_start', time: 11, turnId: 'g-detach-open' }
    ]);
    const sessionId = opened.sessionId!;

    await closeConversation(conversationId);

    // A detach is not evidence about the turn. It may not end it, and it may not end it
    // "unknown" either: an ended turn is unreachable for the recovery that follows.
    expect(await readEvents(sessionId, { kinds: ['turn_end'] })).toEqual([]);
    const notes = await readEvents(sessionId, { kinds: ['note'] });
    expect(notes).toHaveLength(1);
    expect(notes[0]?.turnId).toBe('g-detach-open');

    const reopened = await recordChatObservations(conversationId, [
      { kind: 'turn_end', time: 30, turnId: 'g-detach-open', outcome: 'completed' }
    ]);
    expect(reopened.sessionId).toBe(sessionId);
    const ends = await readEvents(sessionId, { kinds: ['turn_end'] });
    expect(ends.map((event) => event.kind === 'turn_end' && event.outcome)).toEqual(['completed']);
  });

  it.each(['completed', 'stopped'] as const)('does not restore an abandoned older turn after the latest turn %s', async (outcome) => {
    const conversationId = `c-restore-latest-terminal-${outcome}`;
    const opened = await recordChatObservations(conversationId, [
      { kind: 'turn_start', time: 10, turnId: 'g-abandoned' },
      { kind: 'turn_start', time: 20, turnId: 'g-latest' },
      { kind: 'turn_end', time: 30, turnId: 'g-latest', outcome }
    ]);
    for (let attempt = 0; attempt < 4; attempt++) {
      await closeConversation(conversationId);
      await sessionForConversation(conversationId);
      expect(liveConversations().find(entry => entry.conversationId === conversationId)).toMatchObject({
        generating: false, activeTurnId: null
      });
    }
    // The older incomplete history is preserved without inventing a terminal for it.
    expect((await readEvents(opened.sessionId!, { kinds: ['turn_end'] })).map(event => event.turnId)).toEqual(['g-latest']);
  });

  it('restores the latest committed start without promoting an older orphan by timestamp', async () => {
    const conversationId = 'c-restore-latest-start';
    await recordChatObservations(conversationId, [
      { kind: 'turn_start', time: 100, turnId: 'g-orphan-clock-ahead' },
      { kind: 'turn_start', time: 20, turnId: 'g-current' },
      { kind: 'turn_end', time: 110, turnId: 'g-orphan-clock-ahead', outcome: 'completed' }
    ]);
    await closeConversation(conversationId);
    await sessionForConversation(conversationId);
    expect(liveConversations().find(entry => entry.conversationId === conversationId)).toMatchObject({
      generating: true, activeTurnId: 'g-current'
    });
  });

  it('offers a stable final reply to Goal after reload lost an uncertain turn identity', async () => {
    const conversationId = 'c-goal-final-after-reload';
    await recordChatObservations(conversationId, [
      { kind: 'turn_start', time: 10, turnId: 'g-before-reload' },
      { kind: 'turn_end', time: 20, turnId: 'g-before-reload', outcome: 'unknown' }
    ]);

    const recovered = await recordChatObservations(conversationId, [{
      kind: 'assistant_message',
      // ChatGPT may stamp the assistant object when generation starts, before a later detach.
      time: 15,
      messageId: 'assistant-stable-after-reload',
      text: 'The complete final answer that appeared after reload.',
      state: 'final',
      final: true
    }]);

    expect(recovered.goalCandidates).toEqual([{
      replyId: 'assistant-stable-after-reload',
      turnId: 'reply:assistant-stable-after-reload',
      eventSeq: expect.any(Number)
    }]);

    const replayed = await recordChatObservations(conversationId, [{
      kind: 'assistant_message',
      time: 15,
      messageId: 'assistant-stable-after-reload',
      text: 'The complete final answer that appeared after reload.',
      state: 'final',
      final: true
    }]);
    expect(replayed.goalCandidates).toEqual(recovered.goalCandidates);
    const [storedFinal] = await readEvents(recovered.sessionId!, { kinds: ['assistant_message'] });
    expect(storedFinal?.kind === 'assistant_message' && storedFinal.goalEligible).toBe(true);
  });

  it('does not turn a historical final answer into Goal work merely because a chat was opened', async () => {
    const conversationId = 'c-goal-historical-final';
    await recordChatObservations(conversationId, [
      { kind: 'turn_start', time: 100, turnId: 'g-newer-uncertain' },
      { kind: 'turn_end', time: 200, turnId: 'g-newer-uncertain', outcome: 'unknown' }
    ]);
    const recovered = await recordChatObservations(conversationId, [{
      kind: 'assistant_message',
      time: 30,
      messageId: 'assistant-historical-final',
      text: 'An answer from an already idle chat.',
      state: 'final',
      final: true
    }]);

    expect(recovered.goalCandidates).toEqual([]);
  });

  it('uses the stable final when it and the uncertain end arrive in the same browser batch', async () => {
    const recovered = await recordChatObservations('c-goal-final-same-batch', [
      { kind: 'turn_start', time: 10, turnId: 'g-same-batch' },
      {
        kind: 'assistant_message',
        time: 15,
        messageId: 'assistant-final-same-batch',
        text: 'Complete despite the page losing its finish edge.',
        state: 'final',
        final: true
      },
      { kind: 'turn_end', time: 20, turnId: 'g-same-batch', outcome: 'unknown' }
    ]);

    expect(recovered.goalCandidates).toEqual([expect.objectContaining({
      replyId: 'assistant-final-same-batch',
      turnId: 'reply:assistant-final-same-batch'
    })]);
  });

  it('does not spend an earlier uncertain boundary while a newer turn is still open', async () => {
    const conversationId = 'c-goal-newer-turn-open';
    await recordChatObservations(conversationId, [
      { kind: 'turn_start', time: 10, turnId: 'g-old-uncertain' },
      { kind: 'turn_end', time: 20, turnId: 'g-old-uncertain', outcome: 'unknown' }
    ]);
    const current = await recordChatObservations(conversationId, [
      { kind: 'turn_start', time: 30, turnId: 'g-new-open' },
      {
        kind: 'assistant_message',
        time: 35,
        messageId: 'assistant-while-new-open',
        text: 'Do not decide this turn before its own terminal boundary.',
        state: 'final',
        final: true
      }
    ]);

    expect(current.goalCandidates).toEqual([]);
  });

  it('does not advance seq or summary state when the durable append fails', async () => {
    const summary = await createSession({ title: 'append failure is not an event' });
    const append = vi.spyOn(fs, 'appendFile').mockRejectedValueOnce(new Error('disk full'));
    try {
      await expect(
        appendEvent(summary.id, {
          time: 10,
          source: 'extension',
          kind: 'user_message',
          message: { text: 'phantom', truncated: false, chars: 7 }
        })
      ).rejects.toThrow('disk full');
    } finally {
      append.mockRestore();
    }

    const afterFailure = await getSession(summary.id);
    expect(afterFailure?.events).toBe(0);
    expect(afterFailure?.userMessages).toBe(0);
    expect(await readEvents(summary.id)).toHaveLength(0);

    const written = await appendEvent(summary.id, {
      time: 11,
      source: 'extension',
      kind: 'user_message',
      message: { text: 'real', truncated: false, chars: 4 }
    });
    expect(written.seq).toBe(1);
    expect((await getSession(summary.id))?.events).toBe(1);
  });

  it('shares one disk reconstruction across concurrent callers after a restart', async () => {
    const summary = await createSession({ title: 'concurrent reopen' });
    resetSessionStoreForTests();

    const written = await Promise.all([
      appendEvent(summary.id, {
        time: 20,
        source: 'app',
        kind: 'note',
        message: { text: 'first concurrent writer', truncated: false, chars: 23 }
      }),
      appendEvent(summary.id, {
        time: 21,
        source: 'app',
        kind: 'note',
        message: { text: 'second concurrent writer', truncated: false, chars: 24 }
      })
    ]);

    expect(written.map((event) => event.seq).sort((a, b) => a - b)).toEqual([1, 2]);
    expect((await readEvents(summary.id)).map((event) => event.seq)).toEqual([1, 2]);
  });

  it('skips a torn final line and keeps appending after it', async () => {
    const summary = await createSession({ title: 'recovery' });
    await appendEvent(summary.id, {
      time: 1,
      source: 'extension',
      kind: 'user_message',
      message: { text: 'first', truncated: false, chars: 5 }
    });
    await appendEvent(summary.id, {
      time: 2,
      source: 'extension',
      kind: 'user_message',
      message: { text: 'second', truncated: false, chars: 6 }
    });

    // Exactly what a crash mid-append leaves behind: a line with no closing brace.
    const file = path.join(sessionsRoot(), summary.id, 'events.jsonl');
    await fs.appendFile(file, '{"seq":3,"kind":"user_mess', 'utf8');
    resetSessionStoreForTests();

    const recovered = await readEvents(summary.id);
    expect(recovered).toHaveLength(2);

    await appendEvent(summary.id, {
      time: 4,
      source: 'extension',
      kind: 'user_message',
      message: { text: 'third', truncated: false, chars: 5 }
    });
    const all = await readEvents(summary.id);
    expect(all).toHaveLength(3);
    // The number after a torn line must not collide with one already used.
    expect(new Set(all.map((event) => event.seq)).size).toBe(3);
    expect(all[2]!.seq).toBeGreaterThan(all[1]!.seq);
  });

  it('recovers the prior sequence behind a near-limit torn final line', async () => {
    const summary = await createSession({ title: 'large torn tail recovery' });
    const prior = await appendEvent(summary.id, {
      time: 1,
      source: 'extension',
      kind: 'chat_error',
      message: { text: 'durable predecessor', truncated: false, chars: 19 }
    });
    const file = path.join(sessionsRoot(), summary.id, 'events.jsonl');
    // Larger than the historical 128 KiB restart window, but still within the maximum
    // amount a crash can leave from one otherwise legal event line.
    await fs.appendFile(file, `{"seq":${prior.seq + 1},"kind":"chat_error","padding":"${'x'.repeat(400 * 1024)}`, 'utf8');
    resetSessionStoreForTests();

    const next = await appendEvent(summary.id, {
      time: 2,
      source: 'extension',
      kind: 'chat_error',
      message: { text: 'after restart', truncated: false, chars: 13 }
    });

    expect(next.seq).toBe(prior.seq + 1);
    expect((await readEvents(summary.id)).map((event) => event.seq)).toEqual([prior.seq, next.seq]);
  });

  it('recovers a session whose meta.json is gone', async () => {
    const summary = await createSession({ title: 'no meta' });
    await appendEvent(summary.id, { time: 1, source: 'extension', kind: 'turn_start' });
    resetSessionStoreForTests();
    await fs.rm(path.join(sessionsRoot(), summary.id, 'meta.json'), { force: true });

    await appendEvent(summary.id, { time: 2, source: 'extension', kind: 'turn_end', outcome: 'completed' });
    const events = await readEvents(summary.id);
    expect(events.map((event) => event.seq)).toEqual([1, 2]);
  });

  it('reconciles durable journal state when a crash loses the debounced metadata write', async () => {
    const summary = await createSession({ title: 'stale meta journal recovery' });
    const handoffId = '2026-08-25-crash001';
    await appendEvent(summary.id, { time: 10, source: 'extension', kind: 'turn_start', turnId: 'turn-crash' });
    await appendEvent(summary.id, {
      time: 11,
      source: 'extension',
      kind: 'user_message',
      message: { text: 'durable before the crash', truncated: false, chars: 24 }
    });
    await appendEvent(summary.id, {
      time: 12,
      source: 'extension',
      kind: 'chat_error',
      message: { text: 'also durable', truncated: false, chars: 12 }
    });
    await saveHandoff({
      id: handoffId,
      sessionId: summary.id,
      createdAt: 13,
      text: 'TASK — recover this durable handoff',
      sourceEvents: 3,
      sourceTokens: 10,
      notes: []
    });
    await appendEvent(summary.id, {
      time: 13,
      source: 'app',
      kind: 'handoff',
      handoffId,
      chars: 34,
      reason: 'manual'
    });

    const staleMeta = JSON.parse(
      await fs.readFile(path.join(sessionsRoot(), summary.id, 'meta.json'), 'utf8')
    ) as { events: number; lastHandoffId: string | null };
    expect(staleMeta.events).toBe(0);
    expect(staleMeta.lastHandoffId).toBeNull();

    // Simulate process death before the 1.5 s metadata debounce fires. The next mutation opens
    // from disk and must project the four already-durable records before applying sequence 5.
    resetSessionStoreForTests();
    const afterCrash = await appendEvent(summary.id, {
      time: 14,
      source: 'app',
      kind: 'note',
      message: { text: 'after restart', truncated: false, chars: 13 }
    });
    expect(afterCrash.seq).toBe(5);

    const recovered = await getSession(summary.id);
    expect(recovered).toMatchObject({
      events: 5,
      userMessages: 1,
      errors: 1,
      activeTurnId: 'turn-crash',
      lastHandoffId: handoffId,
      lastHandoffAt: 13
    });
  });

  it('repairs a stale metadata projection on the first read after restart without a new mutation', async () => {
    const summary = await createSession({ title: 'read-only crash recovery' });
    const handoffId = '2026-08-25-readonly1';
    await appendEvent(summary.id, { time: 30, source: 'extension', kind: 'turn_start', turnId: 'turn-read' });
    await appendEvent(summary.id, {
      time: 31,
      source: 'extension',
      kind: 'user_message',
      message: { text: 'survived on disk', truncated: false, chars: 16 }
    });
    await saveHandoff({
      id: handoffId,
      sessionId: summary.id,
      createdAt: 32,
      text: 'TASK — read-only recovery',
      sourceEvents: 2,
      sourceTokens: 8,
      notes: []
    });
    await appendEvent(summary.id, {
      time: 32,
      source: 'app',
      kind: 'handoff',
      handoffId,
      chars: 25,
      reason: 'manual'
    });

    const metaPath = path.join(sessionsRoot(), summary.id, 'meta.json');
    expect(JSON.parse(await fs.readFile(metaPath, 'utf8'))).toMatchObject({ events: 0, lastHandoffId: null });

    // Simulate process death before the metadata debounce. There is deliberately no append,
    // reopen or other mutation after reset: merely opening history must repair the projection.
    resetSessionStoreForTests();
    const recovered = await getSession(summary.id);
    expect(recovered).toMatchObject({
      events: 3,
      userMessages: 1,
      activeTurnId: 'turn-read',
      lastHandoffId: handoffId,
      lastHandoffAt: 32
    });
    expect(JSON.parse(await fs.readFile(metaPath, 'utf8'))).toMatchObject({
      events: 3,
      userMessages: 1,
      lastHandoffId: handoffId
    });
  });

  const toolCall = (callId: string, tool: string, outcome: string, metric: string | undefined, seq: number) => ({
    time: 100 + seq,
    source: 'app' as const,
    kind: 'tool_call' as const,
    call: {
      callId,
      tool,
      attribution: 'unattributed' as const,
      requestId: null,
      conversationId: null,
      attributionMethod: 'unattributed' as const,
      args: { text: '{}', truncated: false, chars: 2 },
      result: { text: 'ok', truncated: false, chars: 2 },
      outcome: outcome as ToolOutcome,
      durationMs: 1,
      summary: { title: callId, tone: 'neutral' as const, kind: 'run' as const, ...(metric ? { metric } : {}) }
    }
  });

  it('charges the reliability count for a defect here and for nothing else', async () => {
    const summary = await createSession({ title: 'reliability numerator' });
    await appendEvent(summary.id, toolCall('clean', 'exec_command', 'ok', undefined, 1));
    await appendEvent(summary.id, toolCall('failing-build', 'exec_command', 'process_exit_nonzero', undefined, 2));
    await appendEvent(summary.id, toolCall('refused', 'apply_patch', 'tool_rejected', undefined, 3));
    expect(await getSession(summary.id)).toMatchObject({ toolCalls: 3, errors: 0 });

    await appendEvent(summary.id, toolCall('broken', 'exec_command', 'tool_internal_error', undefined, 4));
    expect(await getSession(summary.id)).toMatchObject({
      toolCalls: 4,
      processExitNonzero: 1,
      toolRejected: 1,
      toolInternalErrors: 1,
      errors: 1
    });
  });

  it('re-derives outcome counters for a session recorded before the taxonomy existed', async () => {
    const summary = await createSession({ title: 'legacy outcome projection' });
    await appendEvent(summary.id, toolCall('legacy-exit', 'exec_command', 'error', '✕ exit 7', 1));
    await appendEvent(summary.id, toolCall('legacy-refusal', 'apply_patch', 'rejected', 'refused', 2));
    await appendEvent(summary.id, toolCall('legacy-ambiguous', 'read', 'error', undefined, 3));
    await flushSessions();

    const metaPath = path.join(sessionsRoot(), summary.id, 'meta.json');
    const stored = JSON.parse(await fs.readFile(metaPath, 'utf8')) as Record<string, unknown>;
    delete stored.processExitNonzero;
    delete stored.toolRejected;
    delete stored.toolInternalErrors;
    stored.errors = 3;
    await fs.writeFile(metaPath, JSON.stringify(stored, null, 2), 'utf8');

    resetSessionStoreForTests();
    const expected = { processExitNonzero: 1, toolRejected: 1, toolInternalErrors: 0, errors: 0 };
    expect(await getSession(summary.id)).toMatchObject({ toolCalls: 3, ...expected });
    expect(JSON.parse(await fs.readFile(metaPath, 'utf8'))).toMatchObject(expected);

    const outcomes = (await readEvents(summary.id))
      .filter((event): event is Extract<SessionEvent, { kind: 'tool_call' }> => event.kind === 'tool_call')
      .map((event) => event.call.outcome);
    expect(outcomes).toEqual(['error', 'rejected', 'error']);
  });

  it('reconciles a canonical message revision newer than the metadata checkpoint', async () => {
    const summary = await createSession({ title: 'stale meta canonical recovery' });
    const messageId = 'canonical-crash-revision';
    await upsertMessageEvent(summary.id, {
      time: 20,
      source: 'extension',
      kind: 'user_message',
      messageId,
      message: { text: 'small', truncated: false, chars: 5 }
    });
    await flushSessions();

    const revised = await upsertMessageEvent(summary.id, {
      time: 21,
      source: 'extension',
      kind: 'user_message',
      messageId,
      message: { text: 'x'.repeat(400), truncated: false, chars: 400 }
    });
    const checkpoint = JSON.parse(
      await fs.readFile(path.join(sessionsRoot(), summary.id, 'meta.json'), 'utf8')
    ) as { estimatedTokens: number };
    expect(checkpoint.estimatedTokens).toBeLessThan(eventTokens(revised.event));

    resetSessionStoreForTests();
    const afterCrash = await appendEvent(summary.id, {
      time: 22,
      source: 'app',
      kind: 'note',
      message: { text: 'open recovered state', truncated: false, chars: 20 }
    });
    expect(afterCrash.seq).toBe(revised.event.seq + 1);

    const recovered = await getSession(summary.id);
    expect(recovered?.events).toBe(2);
    expect(recovered?.userMessages).toBe(1);
    const expectedTokens = eventTokens(revised.event) + eventTokens(afterCrash);
    expect(recovered?.estimatedTokens).toBe(expectedTokens);
    expect(recovered?.contextTokens).toBe(modelContextEventTokens(revised.event));
  });

  it('repairs a canonical message revision while building the read-only session list after restart', async () => {
    const summary = await createSession({ title: 'catalog crash recovery' });
    const messageId = 'canonical-read-only-revision';
    await upsertMessageEvent(summary.id, {
      time: 40,
      source: 'extension',
      kind: 'user_message',
      messageId,
      message: { text: 'tiny', truncated: false, chars: 4 }
    });
    await flushSessions();

    const revised = await upsertMessageEvent(summary.id, {
      time: 41,
      source: 'extension',
      kind: 'user_message',
      messageId,
      message: { text: 'r'.repeat(800), truncated: false, chars: 800 }
    });
    resetSessionStoreForTests();

    const listed = (await listSessions()).find((entry) => entry.id === summary.id);
    expect(listed?.userMessages).toBe(1);
    expect(listed?.events).toBe(1);
    expect(listed?.estimatedTokens).toBe(eventTokens(revised.event));
    expect(listed?.contextTokens).toBe(modelContextEventTokens(revised.event));
  });

  it('keeps retired revisions out of replacement pressure, including after a stale metadata restart', async () => {
    const s = await createSession({ conversationId: 'context-old', title: 'frontend pressure' });
    const text = (value: string) => ({ text: value, chars: value.length, truncated: false });
    const old = { kind: 'assistant_message' as const, messageId: 'old-reply', time: 10, source: 'extension' as const, final: true, message: text('old') };
    await upsertMessageEvent(s.id, old);
    expect(await rebindSession(s.id, 'context-old', 'context-new', 'handoff123456')).toBe(true);
    const fresh = await upsertMessageEvent(s.id, { kind: 'user_message', messageId: 'bootstrap', time: Date.now(), source: 'extension', conversationId: 'context-new', message: text('[[CLF-RESUME:context_token_012345]] New task') });
    await flushSessions();
    const late = await upsertMessageEvent(s.id, { ...old, message: text('x'.repeat(120000)) });
    expect((await getSession(s.id))?.contextTokens).toBe(modelContextEventTokens(fresh.event));
    resetSessionStoreForTests();
    const repaired = (await getSession(s.id))!;
    expect(repaired.contextTokens).toBe(modelContextEventTokens(fresh.event));
    expect(repaired.estimatedTokens).toBe(eventTokens(late.event) + eventTokens(fresh.event));
    const metaFile = path.join(sessionsRoot(), s.id, 'meta.json');
    const meta = JSON.parse(await fs.readFile(metaFile, 'utf8'));
    delete meta.contextStartSeq; delete meta.__contextEstimate;
    meta.contextTokens = 999999;
    await fs.writeFile(metaFile, JSON.stringify(meta));
    resetSessionStoreForTests();
    expect(await getSession(s.id)).toMatchObject({ contextStartSeq: fresh.event.origin, contextTokens: modelContextEventTokens(fresh.event) });
  });

  it('bounds bulk argument pressure without changing full lifetime accounting and gates immediate automatic re-compaction', async () => {
    const s = await createSession({ conversationId: 'bulk-source', title: 'bulk pressure' });
    const config = defaultConfig();
    await saveConfig({ ...config, compaction: { ...config.compaction, auto: true, autoTokens: 10000 } });
    try {
      expect(await rebindSession(s.id, 'bulk-source', 'bulk-dest', 'handoff123456')).toBe(true);
      const call = await appendEvent(s.id, { time: Date.now(), source: 'mcp', kind: 'tool_call', call: {
        callId: 'bulk-call', conversationId: 'bulk-dest', requestId: 'bulk-request', tool: 'apply_patch', attribution: 'request_id', attributionMethod: 'request_id',
        args: { text: 'preview', chars: 100000, truncated: true }, result: { text: 'ok', chars: 2, truncated: false },
        outcome: 'ok', durationMs: 1, summary: { title: 'Patch', tone: 'neutral', kind: 'edit' }
      } });
      const current = (await getSession(s.id))!;
      expect(current.estimatedTokens).toBe(eventTokens(call));
      expect(current.contextTokens).toBe(10001);
      expect(autoCompactionReady(current, true)).toBe(false);
      await flushSessions(); resetSessionStoreForTests();
      const restarted = (await getSession(s.id))!;
      expect(restarted.contextTokens).toBe(current.contextTokens);
      expect(autoCompactionReady(restarted, true)).toBe(false);
      expect(autoCompactionReady({ ...restarted, retiredChatAt: { 'bulk-source': Date.now() - 301000 } }, true)).toBe(true);
    } finally { await enableRecording(); }
  });

  it('migrates version-one context without rewriting Usage or counting duplicate local projections', async () => {
    const session = await createSession({ conversationId: 'migration-v2', title: 'Context migration' });
    const text = (value: string) => ({ text: value, chars: value.length, truncated: false });
    await upsertMessageEvent(session.id, { kind: 'user_message', source: 'extension', time: 10, messageId: 'native',
      conversationId: 'migration-v2', message: text('Hello world') });
    await upsertMessageEvent(session.id, { kind: 'user_message', source: 'app', time: 11, messageId: 'input:one',
      inputId: 'one', message: text('Hello world') });
    await appendEvent(session.id, { kind: 'agent_message', source: 'app', time: 12, messageId: 'report',
      from: 'worker-1', to: 'prime', delivery: 'delivered', message: text('Hello world') });
    await appendEvent(session.id, { kind: 'note', source: 'app', time: 13, message: text('Hello world') });
    await appendEvent(session.id, { kind: 'tool_call', source: 'mcp', time: 14, call: {
      callId: 'outer', conversationId: 'migration-v2', requestId: 'request', tool: 'read',
      attribution: 'request_id', attributionMethod: 'request_id', args: text('{}'), result: text('Hello world'),
      durationMs: 1, outcome: 'ok', summary: { title: 'Read', tone: 'neutral', kind: 'read' }
    } });
    await flushSessions();
    const metaPath = path.join(sessionsRoot(), session.id, 'meta.json');
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    const lifetime = meta.estimatedTokens;
    meta.__contextEstimate = 1;
    meta.contextTokens = lifetime;
    await fs.writeFile(metaPath, JSON.stringify(meta));
    resetSessionStoreForTests();
    expect(await getSession(session.id)).toMatchObject({ contextTokens: 5, estimatedTokens: lifetime, events: meta.events });
    expect(JSON.parse(await fs.readFile(metaPath, 'utf8')).__contextEstimate).toBe(2);
    resetSessionStoreForTests();
    expect(await getSession(session.id)).toMatchObject({ contextTokens: 5, estimatedTokens: lifetime, events: meta.events });
    expect(await readEvents(session.id)).toHaveLength(meta.events);
  });

  it('retains newly measured wire and clipped-text counts through sparse canonical observations and reopen', async () => {
    const session = await createSession({ title: 'Context enrichment' });
    const question = { kind: 'user_message' as const, source: 'app' as const, time: 10, messageId: 'native',
      message: { text: 'Hello world', chars: 11, truncated: false } };
    await upsertMessageEvent(session.id, question);
    await upsertMessageEvent(session.id, { ...question, wireContextTokens: 30 });
    await upsertMessageEvent(session.id, question);
    const answer = { kind: 'assistant_message' as const, source: 'extension' as const, time: 11, messageId: 'reply',
      final: true, message: { text: 'Hello world', chars: 110, truncated: true } };
    await upsertMessageEvent(session.id, answer);
    await upsertMessageEvent(session.id, { ...answer, message: { ...answer.message, contextTokenEstimate: 25 } });
    await upsertMessageEvent(session.id, answer);
    expect(await getSession(session.id)).toMatchObject({ contextTokens: 55 });
    await flushSessions();
    resetSessionStoreForTests();
    expect(await getSession(session.id)).toMatchObject({ contextTokens: 55 });
    expect(await readEvents(session.id, { kinds: ['assistant_message'] })).toMatchObject([
      { message: { contextTokenEstimate: 25 } }
    ]);
  });

  it('does not trigger at a character-heavy but token-light message, then triggers for genuine pressure', async () => {
    const base = defaultConfig();
    await saveConfig({ ...base, compaction: { ...base.compaction, auto: true, autoTokens: 10000 } });
    try {
      const session = await createSession({ conversationId: 'token-pressure', title: 'Token pressure' });
      await appendEvent(session.id, { kind: 'user_message', source: 'extension', time: 1, messageId: 'a',
        message: { text: 'x'.repeat(44000), chars: 44000, truncated: false } });
      expect(await getSession(session.id)).toMatchObject({ contextTokens: 5500, estimatedTokens: 11000 });
      expect(autoCompactionReady(await getSession(session.id))).toBe(false);
      await appendEvent(session.id, { kind: 'user_message', source: 'extension', time: 2, messageId: 'b',
        message: { text: 'x '.repeat(6000), chars: 12000, truncated: false } });
      expect(autoCompactionReady(await getSession(session.id))).toBe(true);
    } finally { await saveConfig(base); }
  });

  it.each([false, true])('migrates legacy return estimates once while preserving frontend resets (rebound=%s)', async rebound => {
    const summary = await createSession({ title: 'return estimate migration', conversationId: 'estimate-source' });
    const call = (conversationId: string, chars: number) => ({ time: Date.now(), source: 'mcp' as const,
      kind: 'tool_call' as const, call: {
        callId: conversationId, conversationId, tool: 'read', attribution: 'request_id' as const,
        requestId: `request-${conversationId}`, attributionMethod: 'request_id' as const,
        args: { text: '{}', chars: 2, truncated: false },
        result: { text: 'preview', chars, truncated: true },
        outcome: 'ok' as const, durationMs: 1, summary: { title: 'Read', tone: 'neutral' as const, kind: 'read' as const }
      } });
    await appendEvent(summary.id, call('estimate-source', 524582));
    if (rebound) {
      expect(await rebindSession(summary.id, 'estimate-source', 'estimate-destination')).toBe(true);
      await appendEvent(summary.id, call('estimate-destination', 80000));
    }
    await flushSessions();
    const metaPath = path.join(sessionsRoot(), summary.id, 'meta.json');
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    const expected = { estimatedTokens: meta.estimatedTokens, contextTokens: meta.contextTokens };
    delete meta.__tokenEstimate;
    meta.estimatedTokens += 121146 + (rebound ? 10000 : 0);
    meta.contextTokens += rebound ? 10000 : 121146;
    await fs.writeFile(metaPath, JSON.stringify(meta));
    resetSessionStoreForTests();
    expect((await listSessions()).find(entry => entry.id === summary.id)).toMatchObject(expected);
    expect(JSON.parse(await fs.readFile(metaPath, 'utf8')).__tokenEstimate).toBe(1);
    resetSessionStoreForTests();
    expect(await getSession(summary.id)).toMatchObject(expected);
    const events = await readEvents(summary.id);
    expect(events.find(event => event.kind === 'tool_call' && event.call.conversationId === 'estimate-source'))
      .toMatchObject({ call: { result: { chars: 524582, text: 'preview' } } });
  });

  it('stores assets once per content and refuses a malformed asset id', async () => {
    const summary = await createSession({ title: 'assets' });
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const first = await writeAsset(summary.id, png, 'image/png');
    const second = await writeAsset(summary.id, png, 'image/png');
    expect(second.id).toBe(first.id);
    expect(first.id.endsWith('.png')).toBe(true);

    const files = await fs.readdir(path.join(sessionsRoot(), summary.id, 'assets'));
    expect(files).toHaveLength(1);
    expect(await readAsset(summary.id, first.id)).toEqual(png);
    expect(await readAsset(summary.id, '../../../config.json')).toBeNull();
  });

  it('keeps the compaction exemption model-scoped even with Infinite Astra enabled', async () => {
    const base = defaultConfig();
    await saveConfig({ ...base, compaction: { ...base.compaction, auto: true, autoTokens: 10_000 } });
    try {
      const summary = await createSession({ title: 'Astra policy', conversationId: 'conv-astra' });
      await appendEvent(summary.id, {
        time: Date.now(), source: 'extension', kind: 'user_message', messageId: 'astra-u',
        message: { text: 'x '.repeat(22_000), chars: 44_000, truncated: false }
      });
      expect(autoCompactionReady(await getSession(summary.id))).toBe(true);
      await observeSessionModel(summary.id, 'conv-astra', 'GPT-6 Pro', 200);
      expect(autoCompactionReady(await getSession(summary.id))).toBe(false);
      // A delayed old receipt and a foreign document are neither the current selection.
      await observeSessionModel(summary.id, 'conv-astra', 'gpt-6-sol', 100);
      await observeSessionModel(summary.id, 'other-chat', 'gpt-6-sol', 300);
      await flushSessions();
      resetSessionStoreForTests();
      expect((await getSession(summary.id))?.selectedModel?.model).toBe('GPT-6 Pro');
      expect(autoCompactionReady(await getSession(summary.id))).toBe(false);
      await observeSessionModel(summary.id, 'conv-astra', 'gpt-5.6-sol', 400);
      expect(autoCompactionReady(await getSession(summary.id))).toBe(true);
      await saveConfig({ ...base, ui: { ...base.ui, finishTool: true }, compaction: { ...base.compaction, auto: true, autoTokens: 10_000 } });
      expect(autoCompactionReady(await getSession(summary.id))).toBe(true);
      await observeSessionModel(summary.id, 'conv-astra', 'gpt-6-astra', 500);
      expect(autoCompactionReady(await getSession(summary.id))).toBe(false);
      await observeSessionModel(summary.id, 'conv-astra', 'gpt-5.6-pro', 510);
      expect(autoCompactionReady(await getSession(summary.id))).toBe(false);
      await observeSessionModel(summary.id, 'conv-astra', 'gpt-5.6-sol', 520, 'pro');
      expect(autoCompactionReady(await getSession(summary.id))).toBe(false);
      await observeSessionModel(summary.id, 'conv-astra', 'gpt-6', 530, 'pro');
      expect(autoCompactionReady(await getSession(summary.id))).toBe(false);
      await observeSessionModel(summary.id, 'conv-astra', 'gpt-5.6-sol', 600);
      expect(autoCompactionReady(await getSession(summary.id))).toBe(true);
    } finally { await saveConfig(base); }
  });

  it('keeps automatic compaction ready above the line across interrupted and later turns', async () => {
    const base = defaultConfig();
    await saveConfig({ ...base, compaction: { ...base.compaction, auto: true, autoTokens: 10_000 } });
    try {
      const summary = await createSession({ title: 'auto level', conversationId: 'conv-auto-level' });
      await appendEvent(summary.id, { time: 1, source: 'extension', kind: 'turn_start', turnId: 't-1' });
      await appendEvent(summary.id, {
        time: 2,
        source: 'extension',
        kind: 'user_message',
        messageId: 'u1',
        turnId: 't-1',
        message: { text: 'a '.repeat(22_000), truncated: false, chars: 44_000 }
      });
      expect(autoCompactionReady(await getSession(summary.id))).toBe(true);

      await appendEvent(summary.id, { time: 3, source: 'extension', kind: 'turn_end', turnId: 't-1', outcome: 'interrupted' });
      await appendEvent(summary.id, { time: 4, source: 'extension', kind: 'turn_start', turnId: 't-2' });
      expect(autoCompactionReady(await getSession(summary.id))).toBe(true);
    } finally {
      await saveConfig(base);
    }
  });

  it('offers nothing while the switch is off or below the line', async () => {
    const base = defaultConfig();
    await saveConfig({ ...base, compaction: { ...base.compaction, auto: false, autoTokens: 10_000 } });
    try {
      const summary = await createSession({ title: 'off', conversationId: 'conv-auto-off' });
      await appendEvent(summary.id, {
        time: 1,
        source: 'extension',
        kind: 'user_message',
        messageId: 'u1',
        message: { text: 'a '.repeat(22_000), truncated: false, chars: 44_000 }
      });
      expect(autoCompactionReady(await getSession(summary.id))).toBe(false);

      await saveConfig({ ...base, compaction: { ...base.compaction, auto: true, autoTokens: 4_000_000 } });
      expect(autoCompactionReady(await getSession(summary.id))).toBe(false);

      await saveConfig({ ...base, compaction: { ...base.compaction, auto: true, autoTokens: 10_000 } });
      expect(autoCompactionReady(await getSession(summary.id))).toBe(true);
    } finally {
      await saveConfig(base);
    }
  });

  it('keeps the level ready across a close and reopen so a later generation can retry', async () => {
    const base = defaultConfig();
    await saveConfig({ ...base, compaction: { ...base.compaction, auto: true, autoTokens: 10_000 } });
    try {
      const summary = await createSession({ title: 'reopened', conversationId: 'conv-auto-reopen' });
      await appendEvent(summary.id, {
        time: 1,
        source: 'extension',
        kind: 'user_message',
        messageId: 'u1',
        message: { text: 'r '.repeat(22_000), truncated: false, chars: 44_000 }
      });
      await endSession(summary.id);
      await reopenSession(summary.id);
      const reopened = await getSession(summary.id);
      expect(autoCompactionReady(reopened)).toBe(true);
    } finally {
      await saveConfig(base);
    }
  });
});

// ---------------------------------------------------------------- handoffs

describe('handoff storage', () => {
  const handoff = (sessionId: string, id: string, createdAt: number) => ({
    id,
    sessionId,
    createdAt,
    model: 'deepseek/test',
    reasoning: 'medium',
    text: 'TASK — finish the thing',
    sourceEvents: 3,
    sourceTokens: 120,
    notes: []
  });

  it('reads complete immutable recovery snapshots only from their committed replacement, across restart', async () => {
    const source = await createSession({ conversationId: 'recovery-page-source' });
    const unrelated = await createSession({ conversationId: 'recovery-page-unrelated' });
    const original = 'x'.repeat(11999) + '😀' + '\n' + 'Preserve this exact instruction. \n'.repeat(1800) + '\uD800';
    const id = await saveRecoveryInstructions(source.id, original);
    expect(await saveRecoveryInstructions(source.id, original)).toBe(id);
    const savedId = 'recovery-page-handoff';
    await saveHandoff({ ...handoff(source.id, savedId, 1000), text: `Recovery instruction snapshot: recovery://${id}/0` });
    expect(await readRecoveryInstructionPage(source.id, 'recovery-page-source', id, 0)).toBeNull();
    expect(await rebindSession(source.id, 'recovery-page-source', 'recovery-page-destination', savedId)).toBe(true);
    expect(await readRecoveryInstructionPage(source.id, 'recovery-page-source', id, 0)).toBeNull();
    expect(await readRecoveryInstructionPage(unrelated.id, 'recovery-page-unrelated', id, 0)).toBeNull();
    expect(await readRecoveryInstructionPage(source.id, 'recovery-page-destination', '../escape', 0)).toBeNull();
    expect(await readRecoveryInstructionPage(source.id, 'recovery-page-destination', id, 12000)).toBeNull();
    await flushSessions();
    resetSessionStoreForTests();
    let offset: number | null = 0;
    let collected = '';
    while (offset !== null) {
      const page = await readRecoveryInstructionPage(source.id, 'recovery-page-destination', id, offset);
      expect(page).not.toBeNull();
      expect(page!.offset).toBe(offset);
      expect(page!.total).toBe(original.length);
      expect(page!.text.length).toBeLessThanOrEqual(12000);
      collected += page!.text;
      offset = page!.next;
    }
    expect(collected).toBe(original);
    await fs.writeFile(path.join(sessionsRoot(), source.id, 'recovery-instructions', id + '.json'), 'corrupt fixture');
    expect(await readRecoveryInstructionPage(source.id, 'recovery-page-destination', id, 0)).toBeNull();
    await expect(saveRecoveryInstructions(source.id, original)).rejects.toThrow('recorded_user_history_unavailable');
    await deleteSession(source.id);
    await deleteSession(unrelated.id);
  });

  it('saves, reads back and reports the newest across sessions', async () => {
    const older = await createSession({ title: 'older' });
    const newer = await createSession({ title: 'newer' });
    await saveHandoff(handoff(older.id, '2026-01-01-aaaaaaaa', 1000));
    await saveHandoff(handoff(newer.id, '2026-01-02-bbbbbbbb', 2000));
    await appendEvent(older.id, {
      time: 1000,
      source: 'app',
      kind: 'handoff',
      handoffId: '2026-01-01-aaaaaaaa',
      chars: 23,
      reason: 'manual'
    });
    await appendEvent(newer.id, {
      time: 2000,
      source: 'app',
      kind: 'handoff',
      handoffId: '2026-01-02-bbbbbbbb',
      chars: 23,
      reason: 'resume'
    });

    expect((await readHandoff(older.id, '2026-01-01-aaaaaaaa'))?.text).toContain('TASK');
    expect((await latestHandoff())?.id).toBe('2026-01-02-bbbbbbbb');
    expect((await getSession(newer.id))?.lastHandoffId).toBe('2026-01-02-bbbbbbbb');
    await deleteSession(older.id);
    await deleteSession(newer.id);
  });

  it('reports a durable handoff after restart even when meta.json missed its debounced projection', async () => {
    const summary = await createSession({ title: 'handoff crash recovery' });
    const handoffId = '2026-08-25-crash002';
    await saveHandoff(handoff(summary.id, handoffId, 3_000));
    await appendEvent(summary.id, {
      time: 3_000,
      source: 'app',
      kind: 'handoff',
      handoffId,
      chars: 23,
      reason: 'manual'
    });

    const staleMeta = JSON.parse(
      await fs.readFile(path.join(sessionsRoot(), summary.id, 'meta.json'), 'utf8')
    ) as { lastHandoffId: string | null };
    expect(staleMeta.lastHandoffId).toBeNull();

    resetSessionStoreForTests();
    expect((await latestHandoff())?.id).toBe(handoffId);
    expect((await getSession(summary.id))?.lastHandoffId).toBe(handoffId);
    await deleteSession(summary.id);
  });

  it('finds the newest handoff even when its session is beyond the 5,000-folder maintenance cap', async () => {
    const seed = await createSession({ title: 'handoff catalog seed' });
    await flushSessions();
    const seedSummary = JSON.parse(await fs.readFile(path.join(sessionsRoot(), seed.id, 'meta.json'), 'utf8'));
    const seedStat = await fs.stat(path.join(sessionsRoot(), seed.id, 'meta.json'));
    resetSessionStoreForTests();

    const names = Array.from({ length: 5001 }, (_, index) => `handoff-${String(index).padStart(5, '0')}`);
    const targetId = names.at(-1)!;
    const handoffId = '2026-08-24-deadbeef';
    const realReaddir = fs.readdir.bind(fs);
    const realReadFile = fs.readFile.bind(fs);
    const realStat = fs.stat.bind(fs);
    const rootPath = sessionsRoot();
    const virtualNames = new Set(names);
    const virtualId = (file: string): string | null => {
      const parts = path.relative(rootPath, file).split(path.sep);
      return parts.length === 2 && virtualNames.has(parts[0]!) ? parts[0]! : null;
    };
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation(
      (async (target: Parameters<typeof fs.stat>[0], ...args: unknown[]) => {
        const file = String(target);
        if (virtualId(file)) {
          if (path.basename(file) === 'meta.json') return seedStat;
          throw Object.assign(new Error('synthetic catalog has no message history'), { code: 'ENOENT' });
        }
        return (realStat as (...callArgs: unknown[]) => ReturnType<typeof fs.stat>)(target, ...args);
      }) as typeof fs.stat
    );
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(
      (async (target: Parameters<typeof fs.readdir>[0], ...args: unknown[]) => {
        if (String(target) === rootPath) return names;
        return (realReaddir as (...callArgs: unknown[]) => ReturnType<typeof fs.readdir>)(target, ...args);
      }) as typeof fs.readdir
    );
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(
      (async (target: Parameters<typeof fs.readFile>[0], ...args: unknown[]) => {
        const file = String(target);
        const id = virtualId(file);
        if (path.basename(file) === 'meta.json' && id) {
          return JSON.stringify({
            ...seedSummary,
            id,
            title: id,
            updatedAt: id === targetId ? 20_000 : 10_000,
            lastHandoffId: id === targetId ? handoffId : null,
            lastHandoffAt: id === targetId ? 20_000 : null
          });
        }
        if (file === path.join(rootPath, targetId, 'handoffs', `${handoffId}.json`)) {
          return JSON.stringify(handoff(targetId, handoffId, 20_000));
        }
        return (realReadFile as (...callArgs: unknown[]) => ReturnType<typeof fs.readFile>)(target, ...args);
      }) as typeof fs.readFile
    );

    try {
      expect((await latestHandoff())?.id).toBe(handoffId);
      expect((await realReaddir(rootPath)).some(name => virtualNames.has(name))).toBe(false);
    } finally {
      readdirSpy.mockRestore();
      readSpy.mockRestore();
      statSpy.mockRestore();
      resetSessionStoreForTests();
      await deleteSession(seed.id);
    }
  }, 90_000);

  it('never age-prunes closed recordings, including sessions without a handoff', async () => {
    const stale = await createSession({ title: 'stale' });
    const kept = await createSession({ title: 'kept' });
    await saveHandoff(handoff(kept.id, '2026-01-03-cccccccc', Date.now()));
    await appendEvent(kept.id, {
      time: Date.now(),
      source: 'app',
      kind: 'handoff',
      handoffId: '2026-01-03-cccccccc',
      chars: 23,
      reason: 'manual'
    });

    // Age both sessions past the retention window by rewriting their summaries.
    // Flushed first: the test seam forgets state without writing meta.json.
    await flushSessions();
    resetSessionStoreForTests();
    const long = Date.now() - 90 * 24 * 3600_000;
    for (const id of [stale.id, kept.id]) {
      const metaPath = path.join(sessionsRoot(), id, 'meta.json');
      const meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as Record<string, unknown>;
      await fs.writeFile(metaPath, JSON.stringify({ ...meta, updatedAt: long }), 'utf8');
    }

    const removed = await pruneSessions(30);
    expect(removed).toBe(0);
    expect(await getSession(kept.id)).not.toBeNull();
    expect(await getSession(stale.id)).not.toBeNull();
    await deleteSession(stale.id);
    await deleteSession(kept.id);
  }, 90_000);

  it('does not scan or remove even an expired recording when asked through the legacy prune seam', async () => {
    const seed = await createSession({ title: 'retention catalog seed' });
    const seedSummary = await getSession(seed.id);
    expect(seedSummary).not.toBeNull();
    resetSessionStoreForTests();

    const names = Array.from({ length: 5001 }, (_, index) => `prune-${String(index).padStart(5, '0')}`);
    const targetId = names.at(-1)!;
    const recent = Date.now();
    const expired = recent - 90 * 24 * 3600_000;
    const rootPath = sessionsRoot();
    const realReaddir = fs.readdir.bind(fs);
    const realReadFile = fs.readFile.bind(fs);
    const realStat = fs.stat.bind(fs);
    const realRm = fs.rm.bind(fs);
    const removed: string[] = [];

    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(
      (async (target: Parameters<typeof fs.readdir>[0], ...args: unknown[]) => {
        const location = String(target);
        if (location === rootPath) return names;
        if (path.basename(location) === 'messages' && path.basename(path.dirname(location)).startsWith('prune-')) return [];
        return (realReaddir as (...callArgs: unknown[]) => ReturnType<typeof fs.readdir>)(target, ...args);
      }) as typeof fs.readdir
    );
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(
      (async (target: Parameters<typeof fs.readFile>[0], ...args: unknown[]) => {
        const file = String(target);
        const id = path.basename(path.dirname(file));
        if (id.startsWith('prune-') && file.endsWith('meta.json')) {
          return JSON.stringify({
            ...seedSummary,
            id,
            title: id,
            updatedAt: id === targetId ? expired : recent,
            endedAt: recent,
            conversationId: null,
            chatIds: [],
            lastHandoffId: null,
            lastHandoffAt: null,
            __historySeq: 0
          });
        }
        if (id.startsWith('prune-') && file.endsWith('messages.json')) return '{}';
        return (realReadFile as (...callArgs: unknown[]) => ReturnType<typeof fs.readFile>)(target, ...args);
      }) as typeof fs.readFile
    );
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation(
      (async (target: Parameters<typeof fs.stat>[0], ...args: unknown[]) => {
        const file = String(target);
        if (path.basename(path.dirname(file)).startsWith('prune-') && file.endsWith('events.jsonl')) {
          const error = Object.assign(new Error('synthetic missing journal'), { code: 'ENOENT' });
          throw error;
        }
        return (realStat as (...callArgs: unknown[]) => ReturnType<typeof fs.stat>)(target, ...args);
      }) as typeof fs.stat
    );
    const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(
      (async (target: Parameters<typeof fs.rm>[0], ...args: unknown[]) => {
        const id = path.basename(String(target));
        if (id.startsWith('prune-')) {
          removed.push(id);
          return;
        }
        return (realRm as (...callArgs: unknown[]) => ReturnType<typeof fs.rm>)(target, ...args);
      }) as typeof fs.rm
    );

    try {
      expect(await pruneSessions(30)).toBe(0);
      expect(removed).toEqual([]);
    } finally {
      rmSpy.mockRestore();
      statSpy.mockRestore();
      readSpy.mockRestore();
      readdirSpy.mockRestore();
      resetSessionStoreForTests();
      await deleteSession(seed.id);
    }
  // Keep the former pathological catalogue shape: the invariant is that no reader or remover
  // is touched at all, regardless of how much expired history exists.
  }, 90_000);

  it('splits a long brief on blank lines and keeps every character', () => {
    const blocks = Array.from({ length: 40 }, (_, i) => `SECTION ${i}\n${'detail '.repeat(20)}`);
    const text = blocks.join('\n\n');
    const parts = chunkText(text, 500);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(500);
    expect(parts.join('\n\n')).toBe(text);
  });

  it('splits a single oversized block rather than returning it whole', () => {
    const parts = chunkText('x'.repeat(2500), 1000);
    expect(parts).toHaveLength(3);
    expect(parts.join('')).toHaveLength(2500);
  });

  it('returns one part when the brief already fits', () => {
    expect(chunkText('short brief', 1000)).toEqual(['short brief']);
  });

  it('asks for user-authoritative handoffs up to the documented 30k-token ceiling', () => {
    const prompt = nativeHandoffPrompt();
    expect(prompt).toContain(DEFAULT_HANDOFF_PROMPT);
    expect(prompt).toMatch(/user's messages as the highest-authority source/i);
    expect(prompt).toMatch(/10,000[–-]30,000 tokens/i);
    expect(prompt).toMatch(/~6,000-token brief is normally too short/i);
    expect(prompt).toMatch(/Never exceed 30,000 tokens/i);
    expect(prompt).toMatch(/lossless operational compression/i);
    expect(prompt).toMatch(/failure.*root cause.*change.*verification/i);
    expect(prompt).toMatch(/PLANNED \/ DECIDED/i);
    expect(prompt).toMatch(/FAILED \/ UNRESOLVED/i);
    expect(prompt).toMatch(/VERIFICATION/i);
    expect(prompt).toMatch(/completed and verified/i);
  });

  it('keeps continuation framing code-owned around an editable handoff prompt', () => {
    const custom = 'CUSTOM HANDOFF POLICY: carry only the state needed for the next action.';
    const prompt = nativeHandoffPrompt('abcdefghijklmnop', false, custom);
    expect(prompt).toContain('[[CLF-HANDOFF:abcdefghijklmnop]]');
    expect(prompt).toContain(custom);
    expect(prompt).not.toContain(DEFAULT_HANDOFF_PROMPT);
    expect(prompt).toContain('omit raw tool-call arguments and result bodies');
    expect(prompt).toContain('Your reply to this message must be the brief itself and nothing else');
    expect(prompt).toContain('no tool calls');
  });

  it('keeps the thorough default byte for byte and swaps only the length for a shorter brief (#995)', () => {
    expect(nativeHandoffPrompt('token', true, DEFAULT_HANDOFF_PROMPT, 'thorough')).toBe(nativeHandoffPrompt('token', true));
    const short = nativeHandoffPrompt('token', true, DEFAULT_HANDOFF_PROMPT, 'short');
    expect(short).not.toMatch(/10,000[–-]30,000|10k[–-]30k|~6,000-token brief is normally too short|Never exceed 30,000/i);
    expect(short).toMatch(/target roughly 2,000–6,000 tokens/);
    expect(short).toContain('Length setting: aim for roughly 2,000–6,000 tokens and never exceed 6,000.');
    // Everything else the brief must carry stays exactly as it was.
    expect(short).toMatch(/user's messages as the highest-authority source/i);
    expect(short).toMatch(/PLANNED \/ DECIDED/i);
    const standard = nativeHandoffPrompt('token', true, DEFAULT_HANDOFF_PROMPT, 'standard');
    expect(standard).toMatch(/target roughly 4,000–10,000 tokens/);
    expect(standard).toContain('never exceed 10,000');
    // An edited prompt has no default sentence to swap; the code-owned line still sets the length.
    const custom = 'Carry only the state needed for the next action. Aim for about 20,000 tokens.';
    const edited = nativeHandoffPrompt('token', true, custom, 'short');
    expect(edited).toContain(custom);
    expect(edited).toContain('This replaces any other length target in these instructions.');
  });

  it('honors the tool-detail setting in the handoff brief without claiming to erase seen history', () => {
    expect(nativeHandoffPrompt('token', false)).toContain('omit raw tool-call arguments and result bodies');
    expect(nativeHandoffPrompt('token', false)).toContain('not the history you already saw');
    expect(nativeHandoffPrompt('token', true)).not.toContain('omit raw tool-call arguments');
    expect(nativeHandoffPrompt('token', false)).toContain('interim updates');
  });
});

// ---------------------------------------------------------------- recorder

describe('canonical recorder 1.8', () => {
  it('caps the estimated tool return after rebind while retaining its full recorded result', async () => {
    const config = defaultConfig();
    await saveConfig({ ...config, compaction: { ...config.compaction, auto: true, autoTokens: 10000 } });
    try {
      const source = 'conv-fulltext-source';
      const destination = 'conv-fulltext-destination';
      const opened = await recordChatObservations(source, [{ kind: 'user_message', time: Date.now(),
        messageId: 'old-large-context', text: 'x'.repeat(50000) }]);
      const sessionId = opened.sessionId!;
      expect(await rebindSession(sessionId, source, destination)).toBe(true);
      rebindConversation(sessionId, source, destination);
      const requestId = 'wfr-fulltext-result';
      await recordChatObservations(destination, [
        { kind: 'user_message', time: Date.now(), messageId: 'new-handoff', text: 'h'.repeat(13237) },
        { kind: 'tool_evidence', time: Date.now(), calls: [{ messageId: 'fulltext-call', requestId,
          tool: 'read', order: 0, answered: false }] }
      ]);
      const before = (await getSession(sessionId))!;
      const args = { paths: ['a.ts', 'b.ts', 'c.ts'] };
      const result = 'r'.repeat(60306);
      const call = await recordToolCall({ tool: 'read', args, content: [{ type: 'text', text: result }],
        outcome: 'ok', durationMs: 1, startedAt: Date.now(), requestId });
      expect(call?.result).toMatchObject({ truncated: true, chars: result.length });
      expect(call!.result.text.length).toBeLessThan(8200);
      expect((await readAsset(sessionId, call!.result.assetId!))?.toString('utf8')).toBe(result);
      const expected = estimateTokens(JSON.stringify(args)) + 10000 + estimateTokens(call!.summary.title);
      const after = (await getSession(sessionId))!;
      expect(after.estimatedTokens - before.estimatedTokens).toBe(expected);
      expect(after.contextTokens).toBe(3310 + estimateContextText(JSON.stringify(args)) + 10000);
      expect(autoCompactionReady(after)).toBe(true);
    } finally { await enableRecording(); }
  });

  it('replaces a canonical truncated message contribution with its new full length once', async () => {
    const opened = await createSession({ title: 'full message revisions' });
    const revision = (chars: number) => ({ time: Date.now(), source: 'extension' as const, kind: 'assistant_message' as const,
      messageId: 'full-answer', state: 'streaming' as const, final: false,
      message: { text: 'same bounded head', truncated: true, chars, digest: String(chars) } });
    await upsertMessageEvent(opened.id, revision(20000));
    await upsertMessageEvent(opened.id, revision(60000));
    await upsertMessageEvent(opened.id, revision(60000));
    expect(await getSession(opened.id)).toMatchObject({ estimatedTokens: 15000, contextTokens: Math.ceil(3 * 60000 / 17) });
  });

  it('refuses rejected native-image owners before writing preview assets', async () => {
    const conversationId = `conv-native-image-owner-${Date.now()}`;
    const messageId = '5150f756-bf2d-45fa-ac0f-45010b2239fb';
    const providerAssetId = 'file_00000000000000000000000000000071';
    const preview = async (color: string) => {
      const bytes = await sharp({ create: { width: 12, height: 8, channels: 3, background: color } }).webp().toBuffer();
      return `data:image/webp;base64,${bytes.toString('base64')}`;
    };
    const first = await recordChatObservations(conversationId, [{
      kind: 'native_image', time: 100, messageId, providerAssetId, providerRole: 'tool',
      providerChannel: 'final', providerStatus: 'in_progress', width: 1254, height: 1254,
      previewStatus: 'pending'
    }], 'worker-a');
    const sessionId = first.sessionId!;

    const roleConflict = await recordChatObservations(conversationId, [{
      kind: 'native_image', time: 200, messageId, providerAssetId, providerRole: 'assistant',
      providerChannel: 'final', providerStatus: 'finished_successfully', width: 1254, height: 1254,
      previewStatus: 'available', previewWidth: 12, previewHeight: 8, previewDataUrl: await preview('#0044ff')
    }], 'worker-a');
    const agentConflict = await recordChatObservations(conversationId, [{
      kind: 'native_image', time: 300, messageId, providerAssetId, providerRole: 'tool',
      providerChannel: 'final', providerStatus: 'finished_successfully', width: 1254, height: 1254,
      previewStatus: 'available', previewWidth: 12, previewHeight: 8, previewDataUrl: await preview('#ff6600')
    }], 'worker-b');

    expect(roleConflict.stored).toBe(0);
    expect(agentConflict.stored).toBe(0);
    const rows = await readEvents(sessionId, { kinds: ['native_image'] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ providerRole: 'tool', agent: 'worker-a', providerStatus: 'in_progress', previewStatus: 'pending' });
    const assets = await fs.readdir(path.join(sessionsRoot(), sessionId, 'assets')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    expect(assets).toEqual([]);
  });

  it('lets the store deduplicate repeated recorder assets instead of shadow-counting the same bytes toward quota', async () => {
    const conversationId = `conv-dedup-shot-${Date.now()}`;
    const sessionId = await sessionForConversation(conversationId);
    const requestIds = Array.from({ length: 25 }, (_, index) => `wfr_dedup_asset_${index}`);
    const now = Date.now();
    await recordChatObservations(conversationId, [
      { kind: 'turn_start', time: now, turnId: 'dedup-asset-turn' },
      {
        kind: 'tool_evidence',
        time: now + 1,
        turnId: 'dedup-asset-turn',
        calls: requestIds.map((requestId, index) => ({
          messageId: `dedup-asset-${index}`,
          tool: 'screenshot',
          order: index,
          answered: false,
          requestId
        }))
      }
    ]);

    // Exactly one maximum-sized file exists on disk. Twenty-five references total 200 MiB
    // logically, which used to trip recorder.ts's separate 192 MiB shadow counter even though
    // the authoritative content-addressed store correctly charged only the first 8 MiB.
    const imageBase64 = Buffer.alloc(MAX_ASSET_BYTES, 0x5a).toString('base64');
    const assetIds: Array<string | undefined> = [];
    for (const [index, requestId] of requestIds.entries()) {
      const call = await recordToolCall({
        tool: 'screenshot',
        args: { index },
        content: [{ type: 'image', data: imageBase64, mimeType: 'image/png' }],
        outcome: 'ok',
        durationMs: 1,
        startedAt: now + 2 + index,
        requestId
      });
      assetIds.push(call?.assets?.[0]?.id);
    }

    expect(assetIds.every(Boolean)).toBe(true);
    expect(new Set(assetIds).size).toBe(1);
    expect((await readEvents(sessionId!, { kinds: ['tool_call'] }))).toHaveLength(25);
  });

  it('records one provider-limit notice for concurrent tab reports and journal replay after restart', async () => {
    const conversationId = 'conv-error-burst';
    const error = { kind: 'chat_error' as const, time: 100_000,
      text: 'Too many requests. Please wait a few minutes.', blocking: true, recoverable: false };
    const reports = await Promise.all(Array.from({ length: 10 }, (_, index) =>
      recordChatObservations(conversationId, [{ ...error, time: error.time + index * 50, turnId: `tab-${index}` }])));
    expect(reports.reduce((count, report) => count + report.stored, 0)).toBe(1);
    expect(reports.slice(1).every(report => !report.activity.meaningful)).toBe(true);
    const sessionId = reports[0]!.sessionId!;
    await flushSessions();
    resetRecorderForTests();
    resetSessionStoreForTests();
    await recordChatObservations(conversationId, [{ ...error, time: error.time + 1_000 }]);
    expect(await readEvents(sessionId, { kinds: ['chat_error'] })).toEqual([
      expect.objectContaining({ blocking: true, recoverable: false })
    ]);

    await recordChatObservations(conversationId, [{ ...error, time: error.time + 30_001 }]);
    expect(await readEvents(sessionId, { kinds: ['chat_error'] })).toHaveLength(2);
    const other = await recordChatObservations('conv-error-burst-other', [error]);
    expect(other.stored).toBe(1);
  });

  it('coalesces same-turn error bursts but preserves different errors and genuine turn failures', async () => {
    const error = { kind: 'chat_error' as const, time: 100_000, text: 'Message delivery timed out.', turnId: 'first' };
    const first = await recordChatObservations('conv-error-turns', [error,
      { ...error, time: 100_100, text: 'Message  delivery\n timed out.' },
      { ...error, time: 100_200, text: 'Something went wrong.' },
      { ...error, time: 100_300, turnId: 'second' }]);
    const errors = await readEvents(first.sessionId!, { kinds: ['chat_error'] });
    expect(errors).toHaveLength(3);
    expect(errors.map(event => event.turnId)).toEqual(['first', 'first', 'second']);
  });

  it('owns reload errors by the canonical question across missing and reminted document turns', async () => {
    const conversationId = 'conv-reload-error-owner';
    const error = { kind: 'chat_error' as const, time: 100_000, text: 'Connection interrupted', recoverable: true, turnId: 'original' };
    const first = await recordChatObservations(conversationId, [
      { kind: 'user_message', time: 90_000, messageId: 'question-one', text: 'Build it', authoredNow: true }, error]);
    await flushSessions(); resetRecorderForTests(); resetSessionStoreForTests();
    for (const [turnId, time] of [[undefined, 110_000], ['replacement', 121_000], ['replacement-again', 200_000]] as const) {
      const replay = await recordChatObservations(conversationId, [{ ...error, turnId, time }]);
      expect(replay.activity.meaningful).not.toBe(true);
    }
    expect(await readEvents(first.sessionId!, { kinds: ['chat_error'] })).toHaveLength(1);
    await recordChatObservations(conversationId, [
      { kind: 'user_message', time: 210_000, messageId: 'question-two', text: 'Build it', authoredNow: true },
      { kind: 'user_message', time: 90_000, messageId: 'question-one', text: 'Build it with corrected rendering' },
      { ...error, time: 211_000 }]);
    expect((await readLatestUserMessage(first.sessionId!))?.messageId).toBe('question-two');
    expect(await readEvents(first.sessionId!, { kinds: ['chat_error'] })).toHaveLength(2);
  });

  it('keeps a failed error append eligible for retry', async () => {
    const conversationId = 'conv-error-append-retry';
    await sessionForConversation(conversationId);
    const error = { kind: 'chat_error' as const, time: 100, text: 'Something went wrong.' };
    const append = vi.spyOn(fs, 'appendFile').mockRejectedValueOnce(new Error('disk full'));
    try {
      await expect(recordChatObservations(conversationId, [error])).rejects.toThrow('disk full');
    } finally {
      append.mockRestore();
    }
    const retry = await recordChatObservations(conversationId, [error]);
    expect(retry.stored).toBe(1);
    expect(await readEvents(retry.sessionId!, { kinds: ['chat_error'] })).toHaveLength(1);
  });

  it('coalesces the same transport notice with Retry button text across document turns', async () => {
    const conversationId = 'conv-error-retry-label';
    const error = { kind: 'chat_error' as const, time: 100_000,
      text: 'Message delivery timed out. Please try again.', recoverable: true, turnId: 'original' };
    const first = await recordChatObservations(conversationId, [
      { kind: 'user_message', messageId: 'question', text: 'Build', time: 90_000, authoredNow: true },
      { ...error, text: `${error.text} Retry` }, { ...error, time: 100_100, turnId: undefined }
    ]);
    await flushSessions(); resetRecorderForTests(); resetSessionStoreForTests();
    await recordChatObservations(conversationId, [{ ...error, time: 200_000, turnId: 'replacement' }]);
    expect(await readEvents(first.sessionId!, { kinds: ['chat_error'] })).toHaveLength(1);
    await recordChatObservations(conversationId, [{ ...error, time: 201_000, text: 'Connection interrupted' }]);
    expect(await readEvents(first.sessionId!, { kinds: ['chat_error'] })).toHaveLength(2);
  });

  it('keeps one exact Thinking failed notice across reload/restart beyond the burst window', async () => {
    const conversationId = 'conv-failed-header-reload';
    const error = { kind: 'chat_error' as const, time: 100_000, text: 'Thinking failed',
      reason: 'thinking_failed' as const, turnId: 'failed-turn', recoverable: false };
    const first = await recordChatObservations(conversationId, [error]);
    await flushSessions(); resetRecorderForTests(); resetSessionStoreForTests();
    await recordChatObservations(conversationId, [{ ...error, time: 500_000 }]);
    await recordChatObservations(conversationId, [{ ...error, time: 600_000, turnId: undefined }]);
    expect(await readEvents(first.sessionId!, { kinds: ['chat_error'] })).toEqual([
      expect.objectContaining({ reason: 'thinking_failed', turnId: 'failed-turn' })
    ]);
    await recordChatObservations(conversationId, [{ ...error, time: 700_000, turnId: 'another-turn' }]);
    expect(await readEvents(first.sessionId!, { kinds: ['chat_error'] })).toHaveLength(2);
  });

  it('deduplicates replayed turn lifecycle boundaries from the at-least-once browser journal', async () => {
    const conversationId = 'conv-lifecycle-replay';
    const batch = [
      { kind: 'turn_start' as const, time: 100, turnId: 'g-replayed-lifecycle' },
      { kind: 'turn_end' as const, time: 200, turnId: 'g-replayed-lifecycle', outcome: 'completed' as const }
    ];
    const first = await recordChatObservations(conversationId, batch);
    await recordChatObservations(conversationId, batch);

    const lifecycle = await readEvents(first.sessionId!, { kinds: ['turn_start', 'turn_end'] });
    expect(lifecycle.map((event) => event.kind)).toEqual(['turn_start', 'turn_end']);
    expect(lifecycle.map((event) => event.turnId)).toEqual(['g-replayed-lifecycle', 'g-replayed-lifecycle']);
  });

  it('serializes concurrent replays before lifecycle dedupe is decided', async () => {
    const conversationId = 'conv-lifecycle-concurrent-replay';
    const batch = [
      { kind: 'turn_start' as const, time: 100, turnId: 'g-concurrent-lifecycle' },
      { kind: 'turn_end' as const, time: 200, turnId: 'g-concurrent-lifecycle', outcome: 'completed' as const }
    ];
    const [first] = await Promise.all([
      recordChatObservations(conversationId, batch),
      recordChatObservations(conversationId, batch)
    ]);

    const lifecycle = await readEvents(first.sessionId!, { kinds: ['turn_start', 'turn_end'] });
    expect(lifecycle.map((event) => event.kind)).toEqual(['turn_start', 'turn_end']);
  });

  it('does not mark a lifecycle retry duplicate before its durable append commits', async () => {
    const conversationId = 'conv-lifecycle-commit-failure';
    const sessionId = await sessionForConversation(conversationId);
    const start = { kind: 'turn_start' as const, time: 100, turnId: 'g-retry-after-disk-failure' };
    const append = vi.spyOn(fs, 'appendFile').mockRejectedValueOnce(new Error('disk full'));
    try {
      await expect(recordChatObservations(conversationId, [start])).rejects.toThrow('disk full');
    } finally {
      append.mockRestore();
    }

    await recordChatObservations(conversationId, [start]);
    const lifecycle = await readEvents(sessionId!, { kinds: ['turn_start'] });
    expect(lifecycle).toHaveLength(1);
    expect(lifecycle[0]?.turnId).toBe(start.turnId);
  });

  const tool = (requestId: string, startedAt = Date.now()) =>
    recordToolCall({
      tool: 'read',
      args: { paths: ['/project/a.ts'] },
      content: [{ type: 'text', text: 'ok' }],
      outcome: 'ok' as const,
      durationMs: 1,
      startedAt,
      requestId
    });

  it('creates exactly one session when the same conversation is first observed concurrently', async () => {
    const conversationId = 'conv-concurrent-first-sight';
    const [first, second] = await Promise.all([
      sessionForConversation(conversationId),
      sessionForConversation(conversationId)
    ]);
    expect(second).toBe(first);
    expect((await listSessions()).filter((entry) => entry.conversationId === conversationId)).toHaveLength(1);
    expect(await readEvents(first!, { kinds: ['session_start'] })).toHaveLength(1);
  });

  it('many streaming updates become exactly one final canonical message', async () => {
    const conversationId = 'conv-canonical-stream';
    const messageId = 'msg-stream-123';
    const result = await recordChatObservations(conversationId, [
      { kind: 'assistant_message', time: 100, messageId, text: 'I inspected', renderedHtml: '<p>I inspected</p>', state: 'streaming' },
      { kind: 'assistant_message', time: 110, messageId, text: 'I inspected the current tree', renderedHtml: '<p>I inspected the current tree</p>', state: 'streaming' },
      { kind: 'assistant_message', time: 120, messageId, text: 'I inspected the current tree.', renderedHtml: '<p><strong>I inspected</strong> the current tree.</p>', state: 'final', final: true }
    ]);

    const messages = await readEvents(result.sessionId!, { kinds: ['assistant_message'] });
    expect(messages).toHaveLength(1);
    const message = messages[0]!;
    expect(message.kind).toBe('assistant_message');
    if (message.kind !== 'assistant_message') throw new Error('wrong event');
    expect(message.messageId).toBe(messageId);
    expect(message.state).toBe('final');
    expect(message.final).toBe(true);
    expect(message.message.text).toBe('I inspected the current tree.');
    expect(message.renderedHtml?.text).toBe('<p><strong>I inspected</strong> the current tree.</p>');
  });

  it('repeating the same final snapshot never creates another logical message', async () => {
    const conversationId = 'conv-repeat-final';
    const snapshot = {
      kind: 'assistant_message' as const,
      time: 200,
      messageId: 'msg-repeat-final',
      text: 'Done.',
      renderedHtml: '<p>Done.</p>',
      state: 'final' as const,
      final: true
    };
    const first = await recordChatObservations(conversationId, [snapshot]);
    await recordChatObservations(conversationId, [{ ...snapshot, time: 210 }, { ...snapshot, time: 220 }]);
    const messages = await readEvents(first.sessionId!, { kinds: ['assistant_message'] });
    expect(messages).toHaveLength(1);
  });

  it('correlates every hidden or rowless MCP request independently by request id', async () => {
    const conversationId = 'conv-rowless-modern';
    const sessionId = await sessionForConversation(conversationId);
    const now = Date.now();
    await recordChatObservations(conversationId, [
      {
        kind: 'tool_evidence',
        time: now,
        fiberConversationId: conversationId,
        calls: Array.from({ length: 5 }, (_unused, index) => ({
          messageId: `hidden-${index}`,
          tool: 'read',
          order: index,
          answered: false,
          requestId: `wfr_hidden_${index}`
        }))
      }
    ]);
    for (let index = 0; index < 5; index++) await tool(`wfr_hidden_${index}`, now + index);
    const calls = await readEvents(sessionId!, { kinds: ['tool_call'] });
    expect(calls).toHaveLength(5);
    for (const event of calls) {
      if (event.kind !== 'tool_call') throw new Error('wrong event');
      expect(event.call.attributionMethod).toBe('request_id');
      expect(event.call.conversationId).toBe(conversationId);
      expect(event.call.requestId).toMatch(/^wfr_hidden_/);
    }
  });

  /**
   * Live 2026-09-02: the page reloaded mid-turn, adopted the open turn and reported it
   * completed four seconds later; the same ChatGPT request id then called tools for another
   * twenty-four minutes. The request id is per server turn, so a call under the ended turn's
   * request id that starts after the reported end is proof the end was the page's, not
   * ChatGPT's. The recorder reopens the turn durably and lets the real end close it later.
   */
  it.each(['completed', 'stopped', 'interrupted'] as const)('reopens a turn the page marked %s while its server turn kept calling tools', async outcome => {
    const conversationId = `conv-false-turn-end-${outcome}`;
    const sameRequest = `wfr_same_turn_${outcome}`, nextRequest = `wfr_next_turn_${outcome}`;
    const sessionId = await sessionForConversation(conversationId);
    const now = Date.now();
    const active = () => liveConversations().find((entry) => entry.conversationId === conversationId)?.activeTurnId ?? null;
    await recordChatObservations(conversationId, [
      { kind: 'turn_start', time: now, turnId: 'g-false-end' },
      {
        kind: 'tool_evidence', time: now, fiberConversationId: conversationId,
        calls: [
          { messageId: 'same-0', tool: 'read', order: 0, answered: false, requestId: sameRequest },
          { messageId: 'next-0', tool: 'read', order: 1, answered: false, requestId: nextRequest }
        ]
      }
    ]);
    await tool(sameRequest, now + 10);
    expect(active()).toBe('g-false-end');

    await recordChatObservations(conversationId, [
      { kind: 'turn_end', time: now + 20, turnId: 'g-false-end', outcome }
    ]);
    expect(active()).toBeNull();

    // An in-flight call that merely finished late proves nothing about the end.
    await tool(sameRequest, now + 15);
    expect(active()).toBeNull();
    // Nor does a different server turn: that is a different turn.
    await tool(nextRequest, now + 30);
    expect(active()).toBeNull();

    // The same server turn calling on after the end is the turn not having ended.
    await tool(sameRequest, now + 40);
    expect(active()).toBe('g-false-end');
    const starts = await readEvents(sessionId!, { kinds: ['turn_start'] });
    expect(starts.map((event) => [event.turnId, event.source])).toEqual([
      ['g-false-end', 'extension'],
      ['g-false-end', 'app']
    ]);
    expect(starts[1]?.kind === 'turn_start' && starts[1].detail).toMatch(/kept calling tools/);

    // Reopened once; the same turn going on is not news, and the real end is accepted.
    await tool(sameRequest, now + 50);
    expect(await readEvents(sessionId!, { kinds: ['turn_start'] })).toHaveLength(2);
    await recordChatObservations(conversationId, [
      { kind: 'turn_end', time: now + 60, turnId: 'g-false-end', outcome: 'completed' }
    ]);
    expect(active()).toBeNull();
    const ends = await readEvents(sessionId!, { kinds: ['turn_end'] });
    expect(ends.map((event) => event.time)).toEqual([now + 20, now + 60]);
  });

  it.each(['continued-work', 'native-final'] as const)(
    'reconciles a stopped response after recorder restart from %s', async evidenceKind => {
    const conversationId = `conv-stop-restart-${evidenceKind}`;
    const requestId = `wfr_stop_restart_${evidenceKind}`, turnId = 'stopped-before-restart';
    const now = Date.now();
    const { sessionId } = await recordChatObservations(conversationId, [
      { kind: 'user_message', time: now, messageId: 'restart-question', text: 'Complete the task.' },
      { kind: 'turn_start', time: now + 1, turnId },
      { kind: 'tool_evidence', time: now + 2, turnId, fiberConversationId: conversationId,
        calls: [{ messageId: 'restart-call', tool: 'read', order: 0, answered: false, requestId }] }
    ]);
    await tool(requestId, now + 3);
    await recordChatObservations(conversationId, [{ kind: 'turn_end', time: now + 10, turnId, outcome: 'stopped' }]);
    await flushSessions();
    resetRecorderForTests();
    resetSessionStoreForTests();
    await sessionForConversation(conversationId);
    // Restored exact request proof is supplied by a re-observed native call.
    await recordChatObservations(conversationId, [{ kind: 'tool_evidence', time: now + 20, turnId,
      fiberConversationId: conversationId,
      calls: [{ messageId: 'restart-call', tool: 'read', order: 0, answered: true, requestId }] }]);
    if (evidenceKind === 'continued-work') {
      await tool(requestId, now + 21);
      expect((await getSession(sessionId!))?.activeTurnId).toBe(turnId);
    }
    await recordChatObservations(conversationId, [{ kind: 'assistant_message', time: now + 30,
      turnId, messageId: 'native-final-after-reload', providerMessageId: '11111111-2222-4333-8444-555555555555',
      text: 'The full answer is available after reload.', state: 'final', final: true, activeNow: false }]);
    const { readCompletedFinal } = await import('../src/main/session/store.js');
    expect(await readCompletedFinal(sessionId!, conversationId, turnId))
      .toMatchObject({ messageId: 'native-final-after-reload', turnId });
    await tool(requestId, now + 31);
    expect((await getSession(sessionId!))?.activeTurnId).toBeNull();
    expect(await readCompletedFinal(sessionId!, conversationId, turnId)).not.toBeNull();
  });

  it('never cross-attributes concurrent same-tool calls from two chats', async () => {
    const now = Date.now();
    const firstId = 'conv-concurrent-a';
    const secondId = 'conv-concurrent-b';
    const first = await sessionForConversation(firstId);
    const second = await sessionForConversation(secondId);
    await recordChatObservations(firstId, [{
      kind: 'tool_evidence', time: now, fiberConversationId: firstId,
      calls: [{ messageId: 'call-a', tool: 'read', order: 0, answered: false, requestId: 'wfr_concurrent_a' }]
    }]);
    await recordChatObservations(secondId, [{
      kind: 'tool_evidence', time: now, fiberConversationId: secondId,
      calls: [{ messageId: 'call-b', tool: 'read', order: 0, answered: false, requestId: 'wfr_concurrent_b' }]
    }]);

    await Promise.all([tool('wfr_concurrent_b', now), tool('wfr_concurrent_a', now)]);
    const firstCalls = await readEvents(first!, { kinds: ['tool_call'] });
    const secondCalls = await readEvents(second!, { kinds: ['tool_call'] });
    expect(firstCalls).toHaveLength(1);
    expect(secondCalls).toHaveLength(1);
    expect(firstCalls[0]!.kind === 'tool_call' && firstCalls[0]!.call.requestId).toBe('wfr_concurrent_a');
    expect(secondCalls[0]!.kind === 'tool_call' && secondCalls[0]!.call.requestId).toBe('wfr_concurrent_b');
  });

  /**
   * #2082 (three reports, 2026-11-06; reproduced on the Windows VM 2026-11-07): the person stops a
   * turn, a call ChatGPT had already lined up reopens it, and then the calls stop. A hidden or
   * reloaded page never ended it again, so the app showed the turn running for good and every next
   * message waited behind it. Once that request is quiet with no call running, the app ends the
   * reopened turn as stopped again itself.
   */
  it.each([
    ['stopped', REOPENED_STOP_QUIET_MS],
    ['completed', REOPENED_COMPLETED_QUIET_MS]
  ] as const)('ends a turn reopened after a %s end once its request goes quiet (#2082, #2103)', async (outcome, quiet) => {
    vi.useFakeTimers();
    try {
      const conversationId = `conv-reopened-quiet-${outcome}`;
      const request = `wfr_reopened_quiet_${outcome}`;
      const sessionId = await sessionForConversation(conversationId);
      const active = () => liveConversations().find((entry) => entry.conversationId === conversationId)?.activeTurnId ?? null;
      const start = Date.now();
      await recordChatObservations(conversationId, [
        { kind: 'turn_start', time: start, turnId: 'g-quiet' },
        { kind: 'tool_evidence', time: start, fiberConversationId: conversationId,
          calls: [{ messageId: 'quiet-0', tool: 'read', order: 0, answered: false, requestId: request }] }
      ]);
      await tool(request, start + 10);
      await recordChatObservations(conversationId, [{ kind: 'turn_end', time: start + 20, turnId: 'g-quiet', outcome }]);
      await vi.advanceTimersByTimeAsync(1_000);
      await tool(request, Date.now());
      expect(active()).toBe('g-quiet');
      // Another call of the same request inside the quiet window keeps it open.
      await vi.advanceTimersByTimeAsync(quiet - 10_000);
      await tool(request, Date.now());
      await vi.advanceTimersByTimeAsync(quiet - 10_000);
      expect(active()).toBe('g-quiet');
      await vi.advanceTimersByTimeAsync(20_000);
      // The end is a durable journal write; wait for it rather than for a fixed time.
      await vi.waitFor(() => expect(active()).toBeNull(), { timeout: 10_000 });
      const ends = await readEvents(sessionId!, { kinds: ['turn_end'] });
      // It ends the way the page had ended it, so Goal and the next message see the same verdict.
      expect(ends.at(-1)).toMatchObject({ kind: 'turn_end', turnId: 'g-quiet', outcome, source: 'app' });
      expect((await getSession(sessionId!))?.activeTurnId ?? null).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a turn reopened after a failed end open: only stopped and completed ends are closed again by quiet', async () => {
    vi.useFakeTimers();
    try {
      const conversationId = 'conv-reopened-quiet-failed';
      const request = 'wfr_reopened_quiet_failed';
      const sessionId = await sessionForConversation(conversationId);
      const active = () => liveConversations().find((entry) => entry.conversationId === conversationId)?.activeTurnId ?? null;
      const start = Date.now();
      await recordChatObservations(conversationId, [
        { kind: 'turn_start', time: start, turnId: 'g-failed' },
        { kind: 'tool_evidence', time: start, fiberConversationId: conversationId,
          calls: [{ messageId: 'failed-0', tool: 'read', order: 0, answered: false, requestId: request }] }
      ]);
      await tool(request, start + 10);
      await recordChatObservations(conversationId, [{ kind: 'turn_end', time: start + 20, turnId: 'g-failed', outcome: 'failed' }]);
      await vi.advanceTimersByTimeAsync(1_000);
      await tool(request, Date.now());
      await vi.advanceTimersByTimeAsync(REOPENED_COMPLETED_QUIET_MS + 60_000);
      expect(active()).toBe('g-failed');
      expect(await readEvents(sessionId!, { kinds: ['turn_end'] })).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // CodeRabbit on #2105: a recovered Goal verdict overwrites lastTurnOutcome with 'completed'; the turn's own end must still decide.
  it('does not close a turn reopened after a failed end as completed when a recovered final overwrote the last outcome', async () => {
    vi.useFakeTimers();
    try {
      const conversationId = 'conv-reopened-failed-recovered';
      const request = 'wfr_reopened_failed_recovered';
      const sessionId = await sessionForConversation(conversationId);
      const active = () => liveConversations().find((entry) => entry.conversationId === conversationId)?.activeTurnId ?? null;
      const start = Date.now();
      await recordChatObservations(conversationId, [
        { kind: 'turn_start', time: start, turnId: 'g-fr' },
        { kind: 'tool_evidence', time: start, fiberConversationId: conversationId,
          calls: [{ messageId: 'fr-0', tool: 'read', order: 0, answered: false, requestId: request }] }
      ]);
      await tool(request, start + 10);
      await recordChatObservations(conversationId, [
        { kind: 'turn_end', time: start + 20, turnId: 'g-fr', outcome: 'failed' },
        { kind: 'assistant_message', time: start + 30, messageId: 'fr-final', text: 'Done.', state: 'final', final: true, goalEligible: true }
      ]);
      expect(liveConversations().find((entry) => entry.conversationId === conversationId)?.lastTurnOutcome).toBe('completed');
      await vi.advanceTimersByTimeAsync(1_000);
      await tool(request, Date.now());
      await vi.advanceTimersByTimeAsync(REOPENED_COMPLETED_QUIET_MS + 60_000);
      expect(active()).toBe('g-fr');
      const ends = await readEvents(sessionId!, { kinds: ['turn_end'] });
      expect(ends.filter((event) => event.kind === 'turn_end' && event.source === 'app')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits the longer Pro window before it ends a Pro turn reopened after a Stop (#2082)', async () => {
    vi.useFakeTimers();
    try {
      const conversationId = 'conv-reopened-quiet-pro';
      const request = 'wfr_reopened_quiet_pro';
      await sessionForConversation(conversationId);
      const active = () => liveConversations().find((entry) => entry.conversationId === conversationId)?.activeTurnId ?? null;
      const start = Date.now();
      await recordChatObservations(conversationId, [
        { kind: 'model_selection', model: 'gpt-6-pro', reasoningEffort: 'pro', time: start },
        { kind: 'turn_start', time: start, turnId: 'g-quiet-pro' },
        { kind: 'tool_evidence', time: start, fiberConversationId: conversationId,
          calls: [{ messageId: 'quiet-pro-0', tool: 'read', order: 0, answered: false, requestId: request }] }
      ]);
      await tool(request, start + 10);
      await recordChatObservations(conversationId, [{ kind: 'turn_end', time: start + 20, turnId: 'g-quiet-pro', outcome: 'stopped' }]);
      await vi.advanceTimersByTimeAsync(1_000);
      await tool(request, Date.now());
      expect(active()).toBe('g-quiet-pro');
      await vi.advanceTimersByTimeAsync(REOPENED_STOP_QUIET_MS + 10_000);
      expect(active()).toBe('g-quiet-pro');
      await vi.advanceTimersByTimeAsync(REOPENED_STOP_PRO_QUIET_MS - REOPENED_STOP_QUIET_MS);
      await vi.waitFor(() => expect(active()).toBeNull(), { timeout: 10_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an unmatched modern request unattributed and never borrows another chat', async () => {
    vi.useFakeTimers();
    try {
      const other = await sessionForConversation('conv-other-evidence');
      await recordChatObservations('conv-other-evidence', [{
        kind: 'tool_evidence', time: Date.now(), fiberConversationId: 'conv-other-evidence',
        calls: [{ messageId: 'other-call', tool: 'read', order: 0, answered: false, requestId: 'wfr_other' }]
      }]);
      const pending = tool('wfr_missing', Date.now());
      await vi.advanceTimersByTimeAsync(15_100);
      const call = await pending;
      expect(call?.attributionMethod).toBe('unattributed');
      expect(call?.conversationId).toBeNull();
      expect(await readEvents(other!, { kinds: ['tool_call'] })).toHaveLength(0);
      const unattributed = (await listSessions()).find((entry) => entry.title === 'Unattributed activity');
      expect(unattributed?.toolCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects URL/Fiber conversation conflicts instead of choosing either identity', async () => {
    const now = Date.now();
    await sessionForConversation('conv-url-identity');
    await sessionForConversation('conv-fiber-identity');
    await recordChatObservations('conv-url-identity', [{
      kind: 'tool_evidence',
      time: now,
      fiberConversationId: 'conv-fiber-identity',
      calls: [{ messageId: 'conflict-call', tool: 'read', order: 0, answered: false, requestId: 'wfr_identity_conflict' }]
    }]);
    const call = await tool('wfr_identity_conflict', now);
    expect(call?.attributionMethod).toBe('unattributed');
    expect(call?.conversationId).toBeNull();
  });

  /**
   * One line, and not a problem line.
   *
   * A refused claim means the registry did its job: the id keeps the chat that proved it and
   * every call under it keeps arriving there. Reporting that as a fault put a run that was
   * working perfectly into the problem count, and reporting it once per call put it there
   * thirty-five times over.
   */
  it('reports a refused claim once per batch, and as a note rather than a problem', async () => {
    const firstConversation = 'conv-conflict-log-first';
    const secondConversation = 'conv-conflict-log-second';
    const requestId = `wfr_conflict_log_${Date.now()}`;
    const now = Date.now();
    await sessionForConversation(firstConversation);
    await sessionForConversation(secondConversation);
    await recordChatObservations(firstConversation, [{
      kind: 'tool_evidence',
      time: now,
      fiberConversationId: firstConversation,
      calls: [{ messageId: 'first-proof', tool: 'read', order: 0, answered: true, requestId }]
    }]);

    const lines = (level: 'warn' | 'info'): number => getLog().filter(
      (entry) => entry.level === level && entry.message.includes(`${requestId} stays with conversation`)
    ).length;
    const conflictingCalls = Array.from({ length: 35 }, (_, index) => ({
      messageId: `conflicting-call-${index}`,
      tool: index % 2 === 0 ? 'read' : 'exec_command',
      order: index,
      answered: true,
      requestId
    }));
    await recordChatObservations(secondConversation, [{
      kind: 'tool_evidence',
      time: now + 1,
      fiberConversationId: secondConversation,
      calls: conflictingCalls
    }]);
    expect(lines('info')).toBe(1);
    expect(lines('warn')).toBe(0);

    // And the id still belongs to the chat that proved it, which is the whole point of having
    // refused: a call arriving under it now is filed there, not left unattributed.
    const call = await tool(requestId, now + 2);
    expect(call?.attributionMethod).toBe('request_id');
    expect(call?.conversationId).toBe(firstConversation);
  });

  /**
   * A disagreement is a bad moment, not a bad request id.
   *
   * The page can be mid-navigation, still holding the previous chat's model, or showing a
   * conversation whose client-side thread id is not yet the server's. All of those make the
   * URL and the React tree disagree for a tick. Marking the request ids in that batch
   * contradictory — which is what this used to do — is permanent: nothing republishes a
   * conflicted id, and the deterministic repair pass skips it. Whole turns of provable tool
   * calls stayed in Unattributed activity for good because of one transient tick.
   */
  it('lets agreeing evidence prove a call whose first sighting disagreed with the URL', async () => {
    const conversationId = 'conv-late-agreement';
    const sessionId = await sessionForConversation(conversationId);
    const now = Date.now();

    await recordChatObservations(conversationId, [{
      kind: 'tool_evidence',
      time: now,
      fiberConversationId: 'conv-still-the-old-one',
      calls: [{ messageId: 'late-call', tool: 'read', order: 0, answered: false, requestId: 'wfr_late_agreement' }]
    }]);

    // The same sighting a tick later, from a page that now agrees with its own URL.
    await recordChatObservations(conversationId, [{
      kind: 'tool_evidence',
      time: now + 5,
      fiberConversationId: conversationId,
      calls: [{ messageId: 'late-call', tool: 'read', order: 0, answered: false, requestId: 'wfr_late_agreement' }]
    }]);

    const call = await tool('wfr_late_agreement', now + 10);
    expect(call?.attributionMethod).toBe('request_id');
    expect(call?.conversationId).toBe(conversationId);
    expect(await readEvents(sessionId!, { kinds: ['tool_call'] })).toHaveLength(1);
  });

  it('preserves captured rendered Markdown HTML on the canonical transcript message', async () => {
    const html = '<h2>Heading</h2><p><strong>bold</strong> and <em>italic</em></p><pre><code>const x = 1;</code></pre><table><tbody><tr><td>A</td></tr></tbody></table>';
    const result = await recordChatObservations('conv-rendered', [{
      kind: 'assistant_message', time: 300, messageId: 'msg-rendered', text: 'Heading\nbold and italic\nconst x = 1;\nA', renderedHtml: html, state: 'final', final: true
    }]);
    const [message] = await readEvents(result.sessionId!, { kinds: ['assistant_message'] });
    expect(message?.kind === 'assistant_message' && message.renderedHtml?.text).toBe(html);
  });

  it('keeps one message anchored before tool calls while streaming revisions update it', async () => {
    const conversationId = 'conv-interleaved';
    const sessionId = await sessionForConversation(conversationId);
    const now = Date.now();
    await recordChatObservations(conversationId, [{
      kind: 'assistant_message', time: now, messageId: 'msg-interleaved', text: 'Working', renderedHtml: '<p>Working</p>', state: 'streaming'
    }]);
    await recordChatObservations(conversationId, [{
      kind: 'tool_evidence', time: now + 10, fiberConversationId: conversationId,
      calls: [{ messageId: 'tool-interleaved', tool: 'read', order: 0, answered: false, requestId: 'wfr_interleaved' }]
    }]);
    await tool('wfr_interleaved', now + 20);
    await recordChatObservations(conversationId, [{
      kind: 'assistant_message', time: now + 30, messageId: 'msg-interleaved', text: 'Working — done', renderedHtml: '<p>Working — <strong>done</strong></p>', state: 'final', final: true
    }]);
    const timeline = (await readEvents(sessionId!)).filter((event) => event.kind === 'assistant_message' || event.kind === 'tool_call');
    expect(timeline.map((event) => event.kind)).toEqual(['assistant_message', 'tool_call']);
    expect(timeline.filter((event) => event.kind === 'assistant_message')).toHaveLength(1);
  });
});

// ------------------------------------------------------------------ naming

/**
 * What a chat this app opened is called.
 *
 * A session is normally named after the first thing said in it, which for a resumed or
 * worker chat is the bootstrap prompt this app typed itself. The installed build's
 * session list was consequently a column of near-identical rows reading
 * `Continue the previous ChatGPT ...` and `You are worker agent "worker-1" in a ...`,
 * with nothing to say which run any of them belonged to.
 */
describe('naming the chats this app opened', () => {
  const worker: SessionOrigin = {
    kind: 'worker',
    fromSessionId: null,
    agentId: 'worker-1',
    task: 'Port the recorder tests to the new fixture'
  };

  it('names a worker chat for its agent and task', () => {
    expect(originTitle(worker, null)).toBe('worker-1 · Port the recorder tests to the new fixture');
  });

  it('names a resumed chat after the session it continues', () => {
    expect(originTitle({ kind: 'resume', fromSessionId: 's1', agentId: null, task: '' }, 'Fix the bridge')).toBe(
      'Resumed · Fix the bridge'
    );
  });

  // A resumed chat is itself resumable, and a long session is resumed repeatedly.
  it('does not stack the prefix when a resumed chat is resumed again', () => {
    expect(
      originTitle({ kind: 'resume', fromSessionId: 's1', agentId: null, task: '' }, 'Resumed · Fix the bridge')
    ).toBe('Resumed · Fix the bridge');
  });

  it('shortens a task that would otherwise fill the row', () => {
    const long = { ...worker, task: 'x'.repeat(200) };
    expect(originTitle(long, null).length).toBeLessThan(80);
    expect(originTitle(long, null).endsWith('…')).toBe(true);
  });

  it('still names a resume whose source session has been deleted', () => {
    expect(originTitle({ kind: 'resume', fromSessionId: null, agentId: null, task: '' }, null)).toBe(
      'Resumed session'
    );
  });

  /**
   * The ordering that actually happens: the extension acknowledges typing the bootstrap
   * into the fresh tab before that tab has told the app anything about itself, so the
   * origin is known before the session exists.
   */
  it('keeps desktop chat titles and durable creation provenance without treating them as resumes', async () => {
    const opened = await recordChatObservations('desktop-created', [{ kind: 'user_message', time: Date.now(), text: 'Inspect my project', messageId: 'first-user' }]);
    const before = (await getSession(opened.sessionId!))!.title;
    await noteChatOrigin('desktop-created', { kind: 'desktop', fromSessionId: null, agentId: null, task: '' });
    expect((await getSession(opened.sessionId!))?.origin?.kind).toBe('desktop');
    expect((await getSession(opened.sessionId!))?.title).toBe(before);
    expect(originTitle({ kind: 'desktop', fromSessionId: null, agentId: null, task: '' }, before)).toBe(before);
    await noteChatOrigin('desktop-before-recording', { kind: 'desktop', fromSessionId: null, agentId: null, task: '' });
    const fresh = await recordChatObservations('desktop-before-recording', [{ kind: 'user_message', time: Date.now(), text: 'Keep my authored title', messageId: 'next-user' }]);
    expect((await getSession(fresh.sessionId!))?.title).toBe('Keep my authored title');
  });

  it('names the session at creation when the origin arrives first', async () => {
    const source = await createSession({ title: 'Fix the bridge' });
    await noteChatOrigin('conv-fresh', {
      kind: 'resume',
      fromSessionId: source.id,
      agentId: null,
      task: ''
    });
    const sessionId = await recordChatObservations('conv-fresh', [
      {
        kind: 'user_message',
        time: Date.now(),
        text: 'Continue the previous Chat On Steroids session. Read the handoff below.',
        messageId: 'boot-1'
      }
    ]);
    const summary = await getSession(sessionId.sessionId!);
    expect(summary?.title).toBe('Resumed · Fix the bridge');
    expect(summary?.origin?.kind).toBe('resume');
    expect(summary?.origin?.fromSessionId).toBe(source.id);
  });

  /** The other ordering: a slow ack, or a page that reported itself unusually fast. */
  it('renames a session that was already created under the bootstrap prompt', async () => {
    const opened = await recordChatObservations('conv-late', [
      {
        kind: 'user_message',
        time: Date.now(),
        text: 'You are worker agent "worker-1" in a Chat On Steroids run.',
        messageId: 'boot-2'
      }
    ]);
    expect((await getSession(opened.sessionId!))?.title).toContain('worker agent');

    await noteChatOrigin('conv-late', worker);
    const summary = await getSession(opened.sessionId!);
    expect(summary?.title).toBe('worker-1 · Port the recorder tests to the new fixture');
    expect(summary?.origin?.agentId).toBe('worker-1');
  });

  /**
   * A worker's bootstrap stays leased until the worker joins, so the same command can be
   * acknowledged more than once. The second ack must not rename a session whose name has
   * since become somebody else's to choose.
   */
  it('stamps an origin once', async () => {
    const opened = await recordChatObservations('conv-twice', [
      { kind: 'user_message', time: Date.now(), text: 'bootstrap', messageId: 'boot-3' }
    ]);
    await noteChatOrigin('conv-twice', worker);
    await renameSession(opened.sessionId!, 'Renamed by hand');
    await noteChatOrigin('conv-twice', { ...worker, task: 'Something else entirely' });
    expect((await getSession(opened.sessionId!))?.title).toBe('Renamed by hand');
  });

  it('leaves a chat the user started alone', async () => {
    const opened = await recordChatObservations('conv-organic', [
      { kind: 'user_message', time: Date.now(), text: 'why is the bridge flaky', messageId: 'm-1' }
    ]);
    const summary = await getSession(opened.sessionId!);
    expect(summary?.title).toBe('why is the bridge flaky');
    expect(summary?.origin).toBeNull();
  });

  it('promotes only the generic fallback when the first authored user title arrives late', async () => {
    const conversationId = 'conv-late-first-user-title';
    const sessionId = await sessionForConversation(conversationId);
    expect((await getSession(sessionId!))?.title).toBe('ChatGPT session');

    const observed = await recordChatObservations(conversationId, [
      { kind: 'user_message', time: Date.now(), text: 'the real opening question', messageId: 'late-first-user' }
    ]);
    expect(observed.sessionId).toBe(sessionId);
    expect((await getSession(sessionId!))?.title).toBe('the real opening question');

    const manualConversation = 'conv-manual-title-before-user';
    const manualSessionId = await sessionForConversation(manualConversation);
    await renameSession(manualSessionId!, 'My chosen title');
    await recordChatObservations(manualConversation, [
      { kind: 'user_message', time: Date.now(), text: 'must not replace manual title', messageId: 'manual-first-user' }
    ]);
    expect((await getSession(manualSessionId!))?.title).toBe('My chosen title');
  });

  it('promotes the first-user fallback to ChatGPT’s real generated conversation title', async () => {
    const conversationId = 'conv-real-page-title';
    const opened = await recordChatObservations(conversationId, [
      { kind: 'user_message', time: Date.now(), text: 'bro fix this exact thing please', messageId: 'title-user-1' }
    ]);
    expect((await getSession(opened.sessionId!))?.title).toBe('bro fix this exact thing please');

    await recordChatObservations(conversationId, [
      { kind: 'conversation_title', time: Date.now(), text: 'Fix Local Files Reconstruction' }
    ]);
    expect((await getSession(opened.sessionId!))?.title).toBe('Fix Local Files Reconstruction');

    await renameSession(opened.sessionId!, 'My manual title');
    await recordChatObservations(conversationId, [
      { kind: 'conversation_title', time: Date.now(), text: 'A Later ChatGPT Rename' }
    ]);
    expect((await getSession(opened.sessionId!))?.title).toBe('My manual title');
  });

  it('keeps rendered instruction frames out of titles and repairs only their exact recorded fallback', async () => {
    const conversationId = 'conv-rendered-prompt-title';
    const rendered = '[[COS_CONTEXT:100]]\nGuidance whose Markdown whitespace changed.\n[[/COS_CONTEXT]]\n\nReal request';
    const opened = await recordChatObservations(conversationId, [
      { kind: 'user_message', time: Date.now(), text: rendered, messageId: 'framed-title-user' }
    ]);
    expect((await getSession(opened.sessionId!))?.title).toBe('ChatGPT session');
    await upsertMessageEvent(opened.sessionId!, {
      time: Date.now(), source: 'app', kind: 'user_message', messageId: 'framed-title-user',
      authoredText: 'Real request', message: { text: rendered, chars: rendered.length, truncated: false }
    });
    expect((await getSession(opened.sessionId!))?.title).toBe('Real request');
    await recordChatObservations(conversationId, [
      { kind: 'conversation_title', time: Date.now(), text: 'Readable generated title' }
    ]);
    expect((await getSession(opened.sessionId!))?.title).toBe('Readable generated title');
    await renameSession(opened.sessionId!, 'My title');
    await recordChatObservations(conversationId, [
      { kind: 'conversation_title', time: Date.now(), text: 'Later generated title' }
    ]);
    expect((await getSession(opened.sessionId!))?.title).toBe('My title');
  });

  it.each([80, 120])('promotes a legacy %i-character preview even when title precedes its first message', async length => {
    const text = '  A long authored request '.repeat(12);
    const conversationId = `legacy-preview-${length}`;
    const session = await createSession({ conversationId, title: text.slice(0, length) });
    await recordChatObservations(conversationId, [
      { kind: 'conversation_title', time: Date.now(), text: 'Generated title' },
      { kind: 'user_message', time: Date.now(), text, messageId: 'legacy-opening' }
    ]);
    expect((await getSession(session.id))?.title).toBe('Generated title');
  });

  it('keeps provider naming authority across receipts, later provider renames and restart', async () => {
    const conversationId = 'provider-title-restart';
    const opened = await recordChatObservations(conversationId, [
      { kind: 'conversation_title', time: Date.now(), text: 'Initial provider title' }
    ]);
    await upsertMessageEvent(opened.sessionId!, { kind: 'user_message', source: 'app', time: Date.now(),
      messageId: 'provider-opening', authoredText: 'Actual request', message: { text: 'wire', chars: 4, truncated: false } });
    expect((await getSession(opened.sessionId!))?.title).toBe('Initial provider title');
    await flushSessions(); resetRecorderForTests(); resetSessionStoreForTests();
    await recordChatObservations(conversationId, [{ kind: 'conversation_title', time: Date.now(), text: 'Updated provider title' }]);
    expect((await getSession(opened.sessionId!))?.title).toBe('Updated provider title');
    // Even a manual name identical to the preview must stay manual.
    await renameSession(opened.sessionId!, 'Actual request');
    await recordChatObservations(conversationId, [{ kind: 'conversation_title', time: Date.now(), text: 'Must not win' }]);
    expect((await getSession(opened.sessionId!))?.title).toBe('Actual request');
  });

  it('names a chat this app opened after the request, not after ChatGPT\'s title for the instructions', async () => {
    // Live: all 21 app-started chats were called "Coding Agent Instructions" or a variant.
    const conversationId = 'desktop-provider-title';
    await noteChatOrigin(conversationId, { kind: 'desktop', fromSessionId: null, agentId: null, task: '' });
    const opened = await recordChatObservations(conversationId, [
      { kind: 'conversation_title', time: Date.now(), text: 'Coding Agent Instructions' }
    ]);
    await upsertMessageEvent(opened.sessionId!, { kind: 'user_message', source: 'app', time: Date.now(),
      messageId: 'desktop-opening', authoredText: 'Fix the flaky bridge test', message: { text: '[[COS_CONTEXT:10]]\nwire', chars: 23, truncated: false } });
    expect((await getSession(opened.sessionId!))?.title).toBe('Fix the flaky bridge test');
    await recordChatObservations(conversationId, [{ kind: 'conversation_title', time: Date.now(), text: 'Coding Agent Anleitung' }]);
    expect((await getSession(opened.sessionId!))?.title).toBe('Fix the flaky bridge test');
    await renameSession(opened.sessionId!, 'My own name');
    expect((await getSession(opened.sessionId!))?.title).toBe('My own name');
  });

  it('clears a name back to ChatGPT\'s newest title, also after a restart (#1107)', async () => {
    const conversationId = 'named-then-cleared';
    const opened = await recordChatObservations(conversationId, [
      { kind: 'conversation_title', time: Date.now(), text: 'First provider title' }
    ]);
    await renameSession(opened.sessionId!, 'My name');
    await recordChatObservations(conversationId, [{ kind: 'conversation_title', time: Date.now(), text: 'Newer provider title' }]);
    let summary = await getSession(opened.sessionId!);
    expect(summary).toMatchObject({ title: 'My name', titleSource: 'manual', autoTitle: { title: 'Newer provider title', source: 'provider' } });
    await flushSessions(); resetRecorderForTests(); resetSessionStoreForTests();
    expect(await getSession(opened.sessionId!)).toMatchObject({ title: 'My name', autoTitle: { title: 'Newer provider title' } });
    await clearSessionName(opened.sessionId!);
    summary = await getSession(opened.sessionId!);
    expect(summary).toMatchObject({ title: 'Newer provider title', titleSource: 'provider' });
    expect(summary?.autoTitle).toBeUndefined();
    // ChatGPT names it again from here on.
    await recordChatObservations(conversationId, [{ kind: 'conversation_title', time: Date.now(), text: 'Latest provider title' }]);
    expect((await getSession(opened.sessionId!))?.title).toBe('Latest provider title');
  });

  it('clears a name to the title the chat had by its own rules: request, first message or worker task (#1107)', async () => {
    // A chat this app opened: named by its request, and ChatGPT's instructions title never wins.
    const desktop = 'named-desktop';
    await noteChatOrigin(desktop, { kind: 'desktop', fromSessionId: null, agentId: null, task: '' });
    const opened = await recordChatObservations(desktop, [{ kind: 'conversation_title', time: Date.now(), text: 'Coding Agent Instructions' }]);
    await upsertMessageEvent(opened.sessionId!, { kind: 'user_message', source: 'app', time: Date.now(),
      messageId: 'named-desktop-opening', authoredText: 'Fix the flaky bridge test', message: { text: '[[COS_CONTEXT:10]]\nwire', chars: 23, truncated: false } });
    await renameSession(opened.sessionId!, 'Bridge work');
    await recordChatObservations(desktop, [{ kind: 'conversation_title', time: Date.now(), text: 'Coding Agent Anleitung' }]);
    await clearSessionName(opened.sessionId!);
    expect((await getSession(opened.sessionId!))?.title).toBe('Fix the flaky bridge test');

    // A chat with no title from ChatGPT yet: its first message.
    const plain = await recordChatObservations('named-plain', [
      { kind: 'user_message', time: Date.now(), text: 'why is the bridge flaky', messageId: 'named-plain-1' }
    ]);
    await renameSession(plain.sessionId!, 'Flaky bridge');
    await clearSessionName(plain.sessionId!);
    expect(await getSession(plain.sessionId!)).toMatchObject({ title: 'why is the bridge flaky', titleSource: 'fallback' });

    // A worker: its task title, also when the origin is stamped while it carries a name.
    const work = await recordChatObservations('named-worker', [
      { kind: 'user_message', time: Date.now(), text: 'bootstrap', messageId: 'named-worker-boot' }
    ]);
    await renameSession(work.sessionId!, 'My worker');
    await noteChatOrigin('named-worker', worker);
    expect((await getSession(work.sessionId!))?.title).toBe('My worker');
    await clearSessionName(work.sessionId!);
    expect((await getSession(work.sessionId!))?.title).toBe('worker-1 · Port the recorder tests to the new fixture');
  });

  it('repairs a stored instructions title of an app-opened chat on cold read', async () => {
    const session = await createSession({ conversationId: 'desktop-stored-provider', title: 'Temporary' });
    await upsertMessageEvent(session.id, { kind: 'user_message', source: 'app', time: Date.now(),
      messageId: 'desktop-stored-opening', authoredText: 'Plan the release', message: { text: '[[COS_CONTEXT:10]]\nwire', chars: 23, truncated: false } });
    await flushSessions(); resetSessionStoreForTests();
    const metaPath = path.join(sessionsRoot(), session.id, 'meta.json');
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    Object.assign(meta, { title: 'Coding Agent Instructions', titleSource: 'provider', origin: { kind: 'desktop', fromSessionId: null, agentId: null, task: '' } });
    await fs.writeFile(metaPath, JSON.stringify(meta));
    expect((await getSession(session.id))?.title).toBe('Plan the release');
  });

  it('never takes a project page title as the chat name and repairs one already stored', async () => {
    const conversationId = 'project-page-title';
    const opened = await recordChatObservations(conversationId, [
      { kind: 'user_message', time: Date.now(), text: 'Fix the homelab backup', messageId: 'project-user' }
    ]);
    await recordChatObservations(conversationId, [{ kind: 'conversation_title', time: Date.now(), text: 'ChatGPT - Homelab Development' }]);
    expect((await getSession(opened.sessionId!))?.title).toBe('Fix the homelab backup');
    await recordChatObservations(conversationId, [{ kind: 'conversation_title', time: Date.now(), text: 'Homelab Backup Fix' }]);
    expect((await getSession(opened.sessionId!))?.title).toBe('Homelab Backup Fix');

    // Stored by a build before the filter: repaired on the next cold read.
    const stored = await createSession({ conversationId: 'stored-project-title', title: 'Temporary' });
    await upsertMessageEvent(stored.id, { kind: 'user_message', source: 'app', time: Date.now(),
      messageId: 'stored-project-user', authoredText: 'Plan the NAS migration', message: { text: 'Plan the NAS migration', chars: 22, truncated: false } });
    await flushSessions(); resetSessionStoreForTests();
    const metaPath = path.join(sessionsRoot(), stored.id, 'meta.json');
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    Object.assign(meta, { title: 'ChatGPT - Homelab Development', titleSource: 'provider' });
    await fs.writeFile(metaPath, JSON.stringify(meta));
    expect((await getSession(stored.id))?.title).toBe('Plan the NAS migration');
  });

  it('hides a leftover Plan helper and names a message-less project page chat after its project', async () => {
    const legacy = async (conversationId: string, patch: Record<string, unknown>) => {
      const session = await createSession({ conversationId, title: 'Temporary' });
      await flushSessions(); resetSessionStoreForTests();
      const metaPath = path.join(sessionsRoot(), session.id, 'meta.json');
      const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
      Object.assign(meta, patch); delete meta.origin;
      await fs.writeFile(metaPath, JSON.stringify(meta));
      return { id: session.id, metaPath };
    };
    const planner = await legacy('legacy-planner', { title: 'You are a task planner, not the executor. Produce 2 to 12 substantial workflow stages', titleSource: 'provider' });
    const project = await legacy('tools-only-project', { title: 'ChatGPT - Homelab Development' });
    const manual = await legacy('manual-project-name', { title: 'ChatGPT - My own name', titleSource: 'manual' });
    // The chat list is read first, as in the app: it must already be repaired, without any of these
    // sessions having been opened.
    const listed = await listSessions();
    expect(listed.map(row => row.id)).not.toContain(planner.id);
    expect(listed.find(row => row.id === project.id)?.title).toBe('Homelab Development');
    expect(listed.find(row => row.id === manual.id)?.title).toBe('ChatGPT - My own name');
    expect((await getSession(planner.id))?.origin?.kind).toBe('helper');
    // Repaired once, on disk: the next cold start serves the fixed labels from the fast path.
    expect(JSON.parse(await fs.readFile(project.metaPath, 'utf8')).title).toBe('Homelab Development');
    expect(JSON.parse(await fs.readFile(planner.metaPath, 'utf8')).origin?.kind).toBe('helper');
    // Hidden, never deleted: the recording stays on disk.
    await expect(fs.stat(planner.metaPath)).resolves.toBeTruthy();
  });

  it('repairs those labels on recordings shaped like the real ones from September', async () => {
    // Real leftovers carry a user message: a Plan helper's is the planner instructions themselves,
    // and an old project page chat has an ordinary request but no stored title source.
    const legacy = async (conversationId: string, message: string, patch: Record<string, unknown>) => {
      const session = await createSession({ conversationId, title: 'Temporary' });
      await upsertMessageEvent(session.id, { kind: 'user_message', source: 'extension', time: Date.now(),
        messageId: `${conversationId}-user`, message: { text: message, chars: message.length, truncated: false } });
      await flushSessions(); resetSessionStoreForTests();
      const metaPath = path.join(sessionsRoot(), session.id, 'meta.json');
      const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
      Object.assign(meta, patch); delete meta.origin;
      if (!('titleSource' in patch)) delete meta.titleSource;
      await fs.writeFile(metaPath, JSON.stringify(meta));
      return { id: session.id, metaPath };
    };
    const instructions = 'You are a task planner, not the executor. Produce 2 to 12 substantial workflow stages.';
    const planner = await legacy('sept-planner', instructions, { title: 'You are a task planner, not the executor', titleSource: 'provider' });
    const project = await legacy('sept-project-page', 'Check the desktop and browser automation', { title: 'ChatGPT - Homelab Development' });
    const listed = await listSessions();
    expect(listed.map(row => row.id)).not.toContain(planner.id);
    expect(listed.find(row => row.id === project.id)?.title).toBe('Check the desktop and browser automation');
    expect(JSON.parse(await fs.readFile(planner.metaPath, 'utf8')).origin?.kind).toBe('helper');
    expect(JSON.parse(await fs.readFile(project.metaPath, 'utf8')).title).toBe('Check the desktop and browser automation');
  });

  it('repairs a legacy context preview on cold read using durable authored text', async () => {
    const raw = '[[COS_CONTEXT:19268]]\nInternal instructions and AGENTS.md '.repeat(3);
    const session = await createSession({ conversationId: 'legacy-context-preview', title: 'Temporary' });
    await upsertMessageEvent(session.id, { kind: 'user_message', source: 'app', time: Date.now(),
      messageId: 'context-opening', authoredText: 'Only my request', message: { text: raw, chars: raw.length, truncated: false } });
    await flushSessions(); resetSessionStoreForTests();
    const metaPath = path.join(sessionsRoot(), session.id, 'meta.json');
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    meta.title = raw.slice(0, 80).trim(); delete meta.titleSource;
    await fs.writeFile(metaPath, JSON.stringify(meta));
    expect((await listSessions()).find(row => row.id === session.id)?.title).toBe('Only my request');
    expect((await getSession(session.id))?.title).toBe('Only my request');
    expect(JSON.parse(await fs.readFile(metaPath, 'utf8')).titleSource).toBe('fallback');
  });

  it('keeps the complete sent prompt weight when the page later projects only authored user text', async () => {
    const session = await createSession({ conversationId: 'wire-context-weight', title: 'Wire context weight' });
    const authored = 'Inspect the project.';
    const instructions = 'Internal executor guidance. '.repeat(500);
    const wire = `[[COS_CONTEXT:${instructions.length}]]\n${instructions}\n[[/COS_CONTEXT]]\n\n${authored}`;
    const wireTokens = estimateTokens(wire);
    await upsertMessageEvent(session.id, {
      kind: 'user_message', source: 'app', time: 100, messageId: 'wire-user', authoredText: authored,
      wireTokenEstimate: wireTokens, message: { text: wire, chars: wire.length, truncated: false }
    });
    const before = (await getSession(session.id))!.contextTokens;
    await upsertMessageEvent(session.id, {
      kind: 'user_message', source: 'extension', time: 101, messageId: 'wire-user',
      message: { text: authored, chars: authored.length, truncated: false }
    });
    const after = (await getSession(session.id))!.contextTokens;
    const [stored] = await readEvents(session.id, { kinds: ['user_message'] });
    expect(after).toBe(before);
    expect(stored).toMatchObject({ kind: 'user_message', authoredText: authored, wireTokenEstimate: wireTokens,
      message: { text: authored } });
    expect(stored && eventTokens(stored)).toBeGreaterThan(estimateTokens(authored));
  });

  it('does not persist native file credentials in recorded artifact arguments', async () => {
    const conversationId = 'conv-artifact-privacy';
    const requestId = 'wfr_artifact_privacy';
    const opened = await recordChatObservations(conversationId, [{
      kind: 'tool_evidence', time: Date.now(), fiberConversationId: conversationId,
      calls: [{ messageId: 'artifact-private', tool: 'download_artifact', order: 0, answered: false, requestId }]
    }]);
    await recordToolCall({ tool: 'download_artifact',
      args: { file: { download_url: 'https://files.oaiusercontent.com/f?sig=PRIVATE_SIGNATURE', file_id: 'file-PRIVATE_ID' }, path: '/project/image.png' },
      content: [{ type: 'text', text: 'Saved /project/image.png.' }], outcome: 'ok', durationMs: 1,
      startedAt: Date.now(), requestId, agent: null });
    const stored = JSON.stringify(await readEvents(opened.sessionId!, { kinds: ['tool_call'] }));
    expect(stored).toContain('native file credentials not stored');
    expect(stored).toContain('/project/image.png');
    expect(stored).not.toContain('PRIVATE_SIGNATURE');
    expect(stored).not.toContain('PRIVATE_ID');
  });

  it('recovers a late worker call agent from the durable worker session origin after live broker state is gone', async () => {
    const conversationId = 'conv-late-worker-call';
    const requestId = 'wfr_late_worker_exact';
    await noteChatOrigin(conversationId, worker);
    const opened = await recordChatObservations(conversationId, [
      { kind: 'user_message', time: Date.now(), text: 'worker bootstrap', messageId: 'worker-boot-late-call' },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        fiberConversationId: conversationId,
        calls: [{ messageId: 'worker-late-request', tool: 'read', order: 0, answered: false, requestId }]
      }
    ]);
    const originalSessionId = opened.sessionId!;
    await closeConversation(conversationId);
    expect((await getSession(originalSessionId))?.endedAt).not.toBeNull();

    const call = await recordToolCall({
      tool: 'read',
      args: { paths: ['/project/src/main.ts'] },
      content: [{ type: 'text', text: 'ok' }],
      outcome: 'ok',
      durationMs: 5,
      startedAt: Date.now(),
      requestId,
      // Deliberately contradictory live broker context. Durable request/session epoch wins.
      agent: 'prime'
    });

    expect(call?.conversationId).toBe(conversationId);
    expect(call?.attributionMethod).toBe('request_id');
    const stored = await readEvents(originalSessionId, { kinds: ['tool_call'] });
    expect(stored).toHaveLength(1);
    const recorded = stored[0];
    expect(recorded?.kind === 'tool_call' && recorded.agent).toBe('worker-1');
    expect(recorded?.kind === 'tool_call' && recorded.call.requestId).toBe(requestId);
    // A late request is not evidence that the worker tab or browser conversation reopened.
    expect((await getSession(originalSessionId))?.endedAt).not.toBeNull();
  });

  it('files a retired source chat into its own lineage and refuses its later requests as superseded', async () => {
    const oldConversation = 'conv-worker-before-transfer';
    const newConversation = 'conv-worker-after-transfer';
    const oldRequest = 'wfr_worker_before_transfer';
    const freshRequest = 'wfr_stale_tab_fresh_epoch';
    await noteChatOrigin(oldConversation, worker);
    const original = await recordChatObservations(oldConversation, [
      { kind: 'user_message', time: Date.now(), text: 'worker bootstrap', messageId: 'boot-before-transfer' },
      {
        kind: 'tool_evidence',
        time: Date.now(),
        fiberConversationId: oldConversation,
        calls: [{ messageId: 'old-request-message', tool: 'read', order: 0, answered: false, requestId: oldRequest }]
      }
    ]);
    const originalSessionId = original.sessionId!;

    expect(await rebindSession(originalSessionId, oldConversation, newConversation)).toBe(true);
    rebindConversation(originalSessionId, oldConversation, newConversation);

    // The stale old tab is a retired frontend of the one session, never a chat of its own: its
    // prose files into the lineage (2026-09-02: the brief's late re-render minted a session
    // holding nothing but the summary) and it moves none of the projections B now owns.
    const stale = await recordChatObservations(oldConversation, [
      { kind: 'user_message', time: Date.now(), text: 'stale tab carried on', messageId: 'stale-epoch-user' },
      { kind: 'turn_start', time: Date.now(), turnId: 'g-stale-tab-turn' }
    ]);
    expect(stale.sessionId).toBe(originalSessionId);
    expect(stale.activity).toEqual({ meaningful: false, working: false, terminal: false });
    expect(
      (await readEvents(originalSessionId, { kinds: ['user_message'] })).some(
        (event) => event.kind === 'user_message' && event.messageId === 'stale-epoch-user'
      )
    ).toBe(true);
    expect(await readEvents(originalSessionId, { kinds: ['turn_start'] })).toEqual([]);
    expect((await getSession(originalSessionId))?.conversationId).toBe(newConversation);
    expect((await listSessions()).filter((entry) => entry.chatIds.includes(oldConversation))).toHaveLength(1);

    // Exact proof preserves forensic identity, but it is not execution authority after A was
    // replaced. The call stays out of B's live history.
    await recordToolCall({
      tool: 'read',
      args: { paths: ['/project/old.ts'] },
      content: [{ type: 'text', text: 'old request completed late' }],
      outcome: 'ok',
      durationMs: 10,
      startedAt: Date.now(),
      requestId: oldRequest,
      agent: 'prime'
    });
    const originalCalls = await readEvents(originalSessionId, { kinds: ['tool_call'] });
    expect(originalCalls).toHaveLength(0);
    const buckets = (await listSessions()).filter((entry) => entry.title === 'Unattributed activity');
    let isolated: Extract<SessionEvent, { kind: 'tool_call' }> | undefined;
    let isolatedBucketId = '';
    for (const bucket of buckets) {
      const calls = await readEvents(bucket.id, { kinds: ['tool_call'] });
      const match = calls.find(
        (event): event is Extract<SessionEvent, { kind: 'tool_call' }> =>
          event.kind === 'tool_call' && event.call.requestId === oldRequest
      );
      if (!match) continue;
      isolated = match;
      isolatedBucketId = bucket.id;
      break;
    }
    expect(isolated?.call.attributionMethod).toBe('superseded');
    await repairDeterministicAttribution();
    expect(
      (await readEvents(isolatedBucketId, { kinds: ['tool_call'] })).some(
        (event) => event.kind === 'tool_call' && event.call.requestId === oldRequest
      )
    ).toBe(true);

    // A request first proved in the stale tab after the move is still the retired chat's, so it
    // is refused as superseded — a message that names the handover — instead of waiting out
    // the identity window as nobody's. It lands beside the late one, never in the lineage.
    await recordChatObservations(oldConversation, [
      {
        kind: 'tool_evidence',
        time: Date.now(),
        fiberConversationId: oldConversation,
        calls: [{ messageId: 'fresh-request-message', tool: 'read', order: 0, answered: false, requestId: freshRequest }]
      }
    ]);
    await recordToolCall({
      tool: 'read',
      args: { paths: ['/project/fresh.ts'] },
      content: [{ type: 'text', text: 'fresh request' }],
      outcome: 'ok',
      durationMs: 1,
      startedAt: Date.now(),
      requestId: freshRequest,
      agent: null
    });
    expect(await readEvents(originalSessionId, { kinds: ['tool_call'] })).toHaveLength(0);
    const fresh = (await readEvents(isolatedBucketId, { kinds: ['tool_call'] })).find(
      (event) => event.kind === 'tool_call' && event.call.requestId === freshRequest
    );
    expect(fresh?.kind === 'tool_call' && fresh.call.attributionMethod).toBe('superseded');
    expect((await listSessions()).filter((entry) => entry.chatIds.includes(oldConversation))).toHaveLength(1);
  });

  it('does not publish or return stale A→S first-sight state after S durably rebinds to B', async () => {
    const oldConversation = `conv-init-old-${Date.now()}`;
    const newConversation = `conv-init-new-${Date.now()}`;
    const summary = await createSession({ conversationId: oldConversation, title: 'racing restore' });

    const realOpen = fs.open.bind(fs);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reachedRead!: () => void;
    const reached = new Promise<void>((resolve) => {
      reachedRead = resolve;
    });
    let paused = false;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(
      (async (target: Parameters<typeof fs.open>[0], ...args: unknown[]) => {
        if (!paused && String(target) === path.join(sessionsRoot(), summary.id, 'events.jsonl')) {
          paused = true;
          reachedRead();
          await gate;
        }
        return (realOpen as (...callArgs: unknown[]) => ReturnType<typeof fs.open>)(target, ...args);
      }) as typeof fs.open
    );

    try {
      const staleInitialization = sessionForConversation(oldConversation);
      await reached;

      expect(await rebindSession(summary.id, oldConversation, newConversation)).toBe(true);
      rebindConversation(summary.id, oldConversation, newConversation);
      release();

      expect(await staleInitialization).toBeNull();
      expect((await getSession(summary.id))?.conversationId).toBe(newConversation);
      expect(liveConversations().find((entry) => entry.conversationId === oldConversation)).toBeUndefined();
      expect(liveConversations().find((entry) => entry.conversationId === newConversation)?.sessionId).toBe(summary.id);
    } finally {
      release();
      openSpy.mockRestore();
    }
  });
});

// --------------------------------------------------------------- summaries

describe('tool summaries', () => {
  const summarize = (tool: string, args: unknown, patch: Partial<ReturnType<typeof emptyEvidence>> = {}, outcome: ToolOutcome = 'ok', durationMs = 10) =>
    summarizeToolCall({ tool, args, evidence: evidence(patch), outcome, durationMs, resultHead: 'head line' });

  /** The patch text a summary reads its intent off. */
  const patch = (header: string, path: string): string =>
    `*** Begin Patch\n*** ${header}: ${path}\n*** End Patch`;

  it('names one edited file and totals several', () => {
    const one = summarize('apply_patch', { patch: patch('Update File', '/p/src/a.ts') }, {
      changes: [{ path: '/p/src/a.ts', added: 18, removed: 4, approximate: false }]
    });
    expect(one.title).toBe('Edited src/a.ts');
    expect(one.metric).toBe('+18 −4');

    const many = summarize('apply_patch', { patch: patch('Update File', '/p/a.ts') }, {
      changes: [
        { path: '/p/a.ts', added: 40, removed: 9, approximate: false },
        { path: '/p/b.ts', added: 32, removed: 10, approximate: false }
      ]
    });
    expect(many.title).toBe('Edited 2 files');
    expect(many.metric).toBe('+72 −19');
  });

  it('marks an approximate diffstat rather than pretending it is exact', () => {
    const summary = summarize('apply_patch', { patch: patch('Update File', '/p/big.ts') }, {
      changes: [{ path: '/p/big.ts', added: 4000, removed: 3000, approximate: true }]
    });
    expect(summary.metric).toBe('~+4000 −3000');
  });

  // One tool now covers create, edit, move and delete, so the title has to come from what
  // the patch did. A timeline that said "Applied a patch" four times would be useless.
  it('tells creates, deletes and moves apart from the patch itself', () => {
    expect(summarize('apply_patch', { patch: patch('Add File', '/p/src/history.ts') }, {
      changes: [{ path: '/p/src/history.ts', added: 214, removed: 0, approximate: false }]
    })).toMatchObject({ title: 'Created src/history.ts', metric: '+214', kind: 'create' });

    expect(summarize('apply_patch', { patch: patch('Delete File', '/p/old-helper.ts') }, {
      changes: [{ path: '/p/old-helper.ts', added: 0, removed: 83, approximate: false }]
    })).toMatchObject({ title: 'Deleted old-helper.ts', metric: '−83', tone: 'warn', kind: 'delete' });

    const moved = summarize(
      'apply_patch',
      { patch: '*** Begin Patch\n*** Move to: /p/new.ts\n*** End Patch' },
      { changes: [{ path: '/p/new.ts', added: 0, removed: 0, approximate: false }] }
    );
    expect(moved).toMatchObject({ title: 'Moved new.ts', kind: 'move' });

    // A patch that both adds and updates is simply an edit; it must not claim to be a create.
    const mixed = summarize(
      'apply_patch',
      { patch: `${patch('Add File', '/p/a.ts')}\n*** Update File: /p/b.ts` },
      {
        changes: [
          { path: '/p/a.ts', added: 5, removed: 0, approximate: false },
          { path: '/p/b.ts', added: 1, removed: 1, approximate: false }
        ]
      }
    );
    expect(mixed.kind).toBe('edit');
  });

  it('describes a read by its paths and range', () => {
    expect(summarize('read', { paths: ['/p/tools.ts'], start_line: 200, end_line: 420 })).toMatchObject({
      title: 'Read tools.ts',
      detail: 'lines 200–420',
      metric: '221 lines'
    });
    expect(
      summarize('read', { paths: ['/p/tools.ts'], start_line: 200, end_line: 420 }, { detail: 'lines 200–237' })
    ).toMatchObject({ detail: 'lines 200–237', metric: '38 lines' });
    expect(summarize('read', { paths: ['/p/a.ts', '/p/b.ts', '/p/c.ts'] })).toMatchObject({
      title: 'Read 3 paths',
      detail: 'a.ts, b.ts, c.ts'
    });
  });

  it('reports how a command exited', () => {
    expect(summarize('exec_command', { cmd: 'npm run verify' }, { exitCode: 0, durationMs: 4800 })).toMatchObject({
      title: 'Ran npm run verify',
      metric: '✓ 4.8s',
      tone: 'good'
    });
    const failed = summarize('exec_command', { cmd: 'npm test' }, { exitCode: 1, durationMs: 900 });
    expect(failed.title).toContain('Command failed');
    expect(failed.metric).toBe('✕ exit 1');
    expect(failed.tone).toBe('bad');
    expect(summarize('exec_command', { cmd: 'sleep 100' }, { exitCode: null, timedOut: true }).metric).toBe(
      '✕ timed out'
    );
    expect(
      summarize('exec_command', { cmd: 'npm run verify' }, { exitCode: null, durationMs: 10_000 })
    ).toMatchObject({ title: 'Started npm run verify', metric: 'started', tone: 'neutral' });
  });

  it('says which way a session was interrupted', () => {
    expect(summarize('write_stdin', { session_id: 'p1', signal: 'kill' })).toMatchObject({
      title: 'Stopped session p1',
      tone: 'warn'
    });
    expect(summarize('write_stdin', { session_id: 'p1', signal: 'int' }).title).toBe('Interrupted session p1');
    expect(summarize('write_stdin', { session_id: 'p1', chars: 'y\n' }).title).toBe('Wrote to session p1');
    expect(summarize('write_stdin', { session_id: 'p1' }).title).toBe('Waited on session p1');
  });

  it('keeps the subject but not the claim when a call fails or is refused', () => {
    const refused = summarize('apply_patch', { patch: patch('Delete File', '/p/x.ts') }, {
      changes: [{ path: '/p/x.ts', added: 0, removed: 3, approximate: false }]
    }, 'tool_rejected');
    expect(refused.title).toBe('Refused to delete x.ts');
    expect(refused.metric).toBe('refused');
    expect(refused.tone).toBe('warn');

    const errored = summarize('apply_patch', { patch: patch('Update File', '/p/x.ts') }, {
      changes: [{ path: '/p/x.ts', added: 1, removed: 1, approximate: false }]
    }, 'tool_internal_error');
    expect(errored.title).toBe('Could not edit x.ts');
    expect(errored.metric).toBe('✕ failed');
    expect(errored.detail).toBe('head line');
    expect(errored.tone).toBe('bad');
  });

  it('says a failed call failed in words, for every tool family', () => {
    const cases: Array<[string, unknown, string]> = [
      ['read', { paths: ['/p/x.ts'] }, 'Could not read x.ts'],
      ['find', { query: 'todo' }, 'Could not search "todo"'],
      ['apply_patch', { patch: patch('Update File', '/p/x.ts') }, 'Could not apply a patch'],
      ['exec_command', { cmd: 'npm test' }, 'Could not run npm test'],
      ['observe', {}, 'Could not look at the screen'],
      ['agents', { action: 'spawn', workers: [{ task: 'a' }, { task: 'b' }] }, 'Could not create 2 worker agents'],
      [
        'agents',
        { action: 'message', messages: [{ to: 'worker-1', text: 'a' }, { to: 'worker-2', text: 'b' }] },
        'Could not message 2 agents'
      ],
      ['agents', { action: 'finish', result: 'done' }, 'Could not report the finished task'],
      ['some_future_tool', {}, 'Could not run some_future_tool']
    ];
    for (const [tool, args, title] of cases) {
      const summary = summarize(tool, args, {}, 'tool_internal_error');
      expect(summary.title, tool).toBe(title);
      // Nothing may still read as an accomplished action.
      expect(summary.title, tool).not.toMatch(/^(Read|Applied|Created|Searched|Ran|Messaged|Reported|Looked) /);
    }
  });

  it('reads the action out of the flat session and agents tools', () => {
    expect(summarize('agents', { action: 'spawn', workers: [{ task: 'a' }, { task: 'b' }] }).title).toBe(
      'Created 2 worker agents'
    );
    expect(summarize('agents', { action: 'message', to: 'worker-2' }).title).toBe('Messaged worker-2');
    expect(summarize('agents', { action: 'status' }).title).toBe('Checked agent status');
    expect(summarize('session', { action: 'search', query: 'tunnel' }).title).toBe(
      'Searched recordings "tunnel"'
    );
    expect(summarize('session', { action: 'search' }).title).toBe('Listed recent recordings');
    expect(summarize('session', { action: 'read', session_id: 'session-one' }).title).toBe(
      'Read a recorded session'
    );
    expect(summarize('session', { action: 'read', session_id: 'session-one', cursor: 'opaque' }).title).toBe(
      'Continued reading a recorded session'
    );
  });

  it('names the desktop action rather than saying "computer"', () => {
    expect(summarize('computer', { actions: [{ type: 'click_ref', ref: 'e1' }] })).toMatchObject({
      title: 'Clicked',
      kind: 'input'
    });
    // Clipboard-only work is not desktop input and should not read as if it were.
    expect(summarize('computer', { actions: [{ type: 'read_clipboard' }] })).toMatchObject({
      title: 'Read the clipboard',
      kind: 'clipboard'
    });
    expect(
      summarize('computer', { actions: [{ type: 'write_clipboard', text: 'x' }, { type: 'keypress', keys: ['ctrl', 'v'] }] })
    ).toMatchObject({ kind: 'input', detail: '2 actions' });
  });

  it('shows the command that actually ran instead of the words "a command"', () => {
    const single = summarize('exec_command', { cmd: 'Get-Process -Name node' }, { exitCode: 0, durationMs: 120 });
    expect(single.title).toBe('Ran Get-Process -Name node');

    const many = summarize(
      'exec_command',
      { cmd: '# find the build\r\nGet-ChildItem -Recurse -Filter *.log\nSelect-Object -First 5' },
      { exitCode: 0, durationMs: 120 }
    );
    // Comments are skipped, the first real line leads, and the rest is signalled.
    expect(many.title).toBe('Ran Get-ChildItem -Recurse -Filter *.log …');

    const long = summarize('exec_command', { cmd: `Write-Output ${'x'.repeat(200)}` }, { exitCode: 0 });
    expect(long.title.length).toBeLessThan(90);
    expect(long.title.endsWith('…')).toBe(true);

    expect(summarize('exec_command', {}, { exitCode: 1, durationMs: 5 }).title).toBe('Command failed a command');
  });

  it('falls back to the tool name rather than "Called tool"', () => {
    expect(summarize('some_future_tool', {}).title).toBe('Ran some_future_tool');
  });
});

// ---------------------------------------------------------------- diffstat

describe('line deltas', () => {
  it('counts a pure insertion and a pure deletion exactly', () => {
    expect(lineDelta('a\nb\n', 'a\nnew\nb\n')).toEqual({ added: 1, removed: 0, approximate: false });
    expect(lineDelta('a\nb\nc\n', 'a\nc\n')).toEqual({ added: 0, removed: 1, approximate: false });
  });

  it('counts a replacement as one added and one removed', () => {
    expect(lineDelta('a\nb\nc\n', 'a\nB\nc\n')).toEqual({ added: 1, removed: 1, approximate: false });
  });

  it('reports nothing for identical text, including a new file', () => {
    expect(lineDelta('same\n', 'same\n')).toEqual({ added: 0, removed: 0, approximate: false });
    expect(lineDelta('', 'one\ntwo\n')).toEqual({ added: 2, removed: 0, approximate: false });
    expect(formatDelta({ added: 0, removed: 0 })).toBeNull();
  });

  it('handles a reordered block without inventing changes', () => {
    const before = ['a', 'b', 'c', 'd', 'e'].join('\n');
    const after = ['a', 'c', 'b', 'd', 'e'].join('\n');
    expect(lineDelta(before, after)).toEqual({ added: 1, removed: 1, approximate: false });
  });

  it('counts sparse edits exactly even when they are thousands of lines apart', () => {
    const before = Array.from({ length: 4000 }, (_, i) => `line ${i}`);
    const after = [...before];
    after[10] = 'changed ten';
    after[3500] = 'changed thirty-five hundred';
    expect(lineDelta(before.join('\n'), after.join('\n'))).toEqual({
      added: 2,
      removed: 2,
      approximate: false
    });
  });

  it('normalizes CRLF/LF for sparse large-file counting', () => {
    const before = Array.from({ length: 3200 }, (_, i) => `line ${i}`);
    const after = [...before];
    after[5] = 'changed five';
    after[3000] = 'changed three thousand';
    expect(lineDelta(`${before.join('\r\n')}\r\n`, `${after.join('\n')}\n`)).toEqual({
      added: 2,
      removed: 2,
      approximate: false
    });
  });

  it('says so when a rewrite is too large to diff exactly', () => {
    const before = Array.from({ length: 4000 }, (_, i) => `line ${i}`).join('\n');
    const after = Array.from({ length: 4000 }, (_, i) => `changed ${i}`).join('\n');
    const delta = lineDelta(before, after);
    expect(delta.approximate).toBe(true);
    expect(delta.added).toBe(4000);
  });

  it('formats the metric the way the timeline shows it', () => {
    expect(formatDelta({ added: 18, removed: 4 })).toBe('+18 −4');
    expect(formatDelta({ added: 214, removed: 0 })).toBe('+214');
    expect(formatDelta({ added: 0, removed: 83 })).toBe('−83');
  });
});

// ------------------------------------------------------------------ tokens

describe('token estimation', () => {
  it('is an explicit approximation of local text only', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('a'.repeat(4001))).toBe(1001);
  });

  it('weighs an event by the text actually kept', () => {
    const event = {
      seq: 1,
      time: 1,
      source: 'mcp',
      kind: 'tool_call',
      call: {
        callId: 'c1',
        tool: 'read_file',
        attribution: 'turn',
        args: { text: 'a'.repeat(400), truncated: false, chars: 400 },
        result: { text: 'b'.repeat(800), truncated: false, chars: 800 },
        outcome: 'ok',
        durationMs: 3,
        summary: { title: 'Read a.ts', tone: 'neutral', kind: 'read' }
      }
    } as SessionEvent;
    expect(eventTokens(event)).toBe(100 + 200 + Math.ceil('Read a.ts'.length / 4));
  });

  it('caps a truncated tool return independently of its preview and asset reference', () => {
    const event = { seq: 1, time: 1, source: 'mcp', kind: 'tool_call', call: {
      callId: 'full-result', tool: 'read', attribution: 'turn',
      args: { text: 'short preview with a recorder annotation', truncated: true, chars: 20001, assetId: 'args.txt' },
      result: { text: 'x'.repeat(8000) + ' [52306 characters stored as result.txt]', truncated: true, chars: 60306, assetId: 'result.txt' },
      outcome: 'ok', durationMs: 1, summary: { title: 'Read 3 paths', tone: 'neutral', kind: 'read' },
      assets: [{ id: 'result.txt', mimeType: 'text/plain', bytes: 60306 }]
    } } as SessionEvent;
    expect(eventTokens(event)).toBe(Math.ceil(20001 / 4) + 10000 + estimateTokens('Read 3 paths'));
    if (event.kind !== 'tool_call') throw new Error('fixture');
    delete event.call.result.assetId;
    event.call.result.text = 'Another bounded preview; overflow asset unavailable';
    expect(eventTokens(event)).toBe(Math.ceil(20001 / 4) + 10000 + estimateTokens('Read 3 paths'));
  });

  it.each([0, 39996, 40000, 40004, 524582])('caps inline MCP returns at the boundary (%i characters)', chars => {
    const event = { seq: 1, time: 1, source: 'mcp', kind: 'tool_call', call: {
      args: { text: 'a'.repeat(80000), truncated: false, chars: 80000 },
      result: { text: 'r'.repeat(chars), truncated: false, chars }, summary: { title: '' }
    } } as SessionEvent;
    expect(eventTokens(event)).toBe(20000 + Math.min(10000, Math.ceil(chars / 4)));
  });

  it.each([undefined, -1, NaN, Infinity, 2.5])('keeps legacy or malformed original lengths bounded by actual inline text (%s)', chars => {
    const event = { seq: 1, time: 1, source: 'extension', kind: 'user_message',
      message: { text: 'abcdefgh', truncated: true, chars } } as SessionEvent;
    expect(eventTokens(event)).toBe(2);
  });

  it('does not inflate the context advisory with transient progress captions', () => {
    const event = {
      seq: 1,
      time: 1,
      source: 'extension',
      kind: 'progress',
      message: { text: 'reasoning status '.repeat(100), truncated: false, chars: 1700 }
    } as SessionEvent;
    expect(eventTokens(event)).toBe(0);
  });

  it('counts a brokered agent message, which the model does read', () => {
    const event = {
      seq: 1,
      time: 1,
      source: 'app',
      kind: 'agent_message',
      messageId: 'm1',
      from: 'worker-1',
      to: 'prime',
      message: { text: 'r'.repeat(1200), truncated: false, chars: 1200 },
      delivery: 'delivered'
    } as SessionEvent;
    expect(eventTokens(event)).toBe(300);
  });

  it('grades pressure against the configured thresholds', () => {
    expect(tokenPressure(50_000, 180_000, 200_000).level).toBe('ok');
    expect(tokenPressure(185_000, 180_000, 200_000).level).toBe('large');
    expect(tokenPressure(220_000, 180_000, 200_000).level).toBe('huge');
  });
});

/**
 * The log is append-only, so a commentary line being written arrives as a run of records
 * under one id. Every reader that is not watching it live wants the opposite: the newest
 * text, once, where the line started.
 */
describe('folding redrawn commentary', () => {
  const progress = (seq: number, progressId: string, text: string, origin?: number): SessionEvent =>
    ({
      seq,
      time: seq,
      source: 'extension',
      kind: 'progress',
      progressId,
      ...(origin === undefined ? {} : { origin }),
      message: { text, truncated: false, chars: text.length }
    }) as SessionEvent;

  it('keeps a Stop request truthful when the page reports stopped without a final answer', () => {
    const pending: SessionEvent = { ...progress(2, 'finish-release:stop-one', 'Stop requested. ChatGPT has not yet confirmed that generation stopped.'), source: 'app', turnId: 'stop-one' };
    const stopped: SessionEvent = { seq: 4, time: 4, source: 'extension', kind: 'turn_end', turnId: 'stop-one', outcome: 'stopped' };
    const rows = [pending, stopped];
    const folded = foldProgress(rows);
    expect(folded).toHaveLength(2);
    expect(folded[0]).toEqual(pending);
    expect(foldProgress(folded)).toEqual(folded);
    expect(pending.kind === 'progress' && pending.message.text).toContain('not yet confirmed');
  });
  it.each(['completed', 'interrupted', 'error', 'unknown'])('does not confirm Stop from a %s outcome', outcome => {
    const pending: SessionEvent = { ...progress(2, 'finish-release:stop-one', 'Stop requested. Still unconfirmed.'), source: 'app', turnId: 'stop-one' };
    const end = { seq: 4, time: 4, source: 'extension', kind: 'turn_end', turnId: 'stop-one', outcome } as SessionEvent;
    expect(foldProgress([pending, end])[0]).toEqual(pending);
  });
  it('never lets another turn or app-authored terminal evidence confirm a pending Stop', () => {
    const pending: SessionEvent = { ...progress(2, 'finish-release:stop-one', 'Stop requested. Still unconfirmed.'), source: 'app', turnId: 'stop-one' };
    const other: SessionEvent = { seq: 4, time: 4, source: 'extension', kind: 'turn_end', turnId: 'other', outcome: 'stopped' };
    const synthetic: SessionEvent = { ...other, source: 'app', turnId: 'stop-one' };
    expect(foldProgress([pending, other, synthetic])[0]).toEqual(pending);
  });

  it('keeps the newest text at the earliest record’s position', () => {
    const folded = foldProgress([
      progress(1, 'p1', 'Monitoring'),
      progress(2, 'p2', 'Reading'),
      progress(3, 'p1', 'Monitoring the review', 1),
      progress(4, 'p1', 'Wrote the summary', 1)
    ]);

    expect(folded.map((event) => event.seq)).toEqual([1, 2]);
    expect(folded.map((event) => (event as { message: { text: string } }).message.text)).toEqual([
      'Wrote the summary',
      'Reading'
    ]);
  });

  it('leaves everything that is not identified commentary exactly where it was', () => {
    const events: SessionEvent[] = [
      { seq: 1, time: 1, source: 'extension', kind: 'turn_start' } as SessionEvent,
      progress(2, 'p1', 'first'),
      // No id: an older recording, or a page that would not take the stamp. Nothing to fold.
      {
        seq: 3,
        time: 3,
        source: 'extension',
        kind: 'progress',
        message: { text: 'unidentified', truncated: false, chars: 12 }
      } as SessionEvent,
      progress(4, 'p1', 'second', 2),
      { seq: 5, time: 5, source: 'extension', kind: 'turn_end', outcome: 'completed' } as SessionEvent
    ];

    const folded = foldProgress(events);
    expect(folded.map((event) => event.seq)).toEqual([1, 2, 3, 5]);
    expect(foldProgress(events)).toEqual(folded);
    // Non-destructive: the original array is untouched.
    expect(events).toHaveLength(5);
  });
});

/**
 * Where the store writes when nobody has told it where.
 *
 * `root` starts as the empty string, and `path.join('', id)` is a relative path — so an
 * uninitialised store did not fail, it wrote real session folders into the process's
 * working directory. Recording being off by default hid that completely. The moment it
 * was turned on, a test run started leaving recordings scattered through the repository,
 * and the only reason it was noticed was `git status`.
 */
describe('a session store nobody has pointed anywhere', () => {
  afterEach(() => {
    initSessionStore(dir);
  });

  it('refuses to write rather than falling back to the working directory', async () => {
    unsetSessionRootForTests();
    await expect(createSession({ conversationId: null })).rejects.toThrow(/initSessionStore/);
  });

  it('refuses to read as well, instead of reporting an empty history', async () => {
    unsetSessionRootForTests();
    await expect(listSessions()).rejects.toThrow(/initSessionStore/);
  });
});

describe('activity windows', () => {
  /**
   * The label must outlive the reload it triggers.
   *
   * Both durations came from one constant, so the Active badge expired on the same instant the
   * silence ledger did — and the browser action still had this app's sweep and Chrome's alarm
   * ahead of it. What a user saw was a chat going idle and then reloading itself half a minute
   * later for no visible reason. Any future edit that collapses these two back into one number,
   * or reorders them, reproduces that exactly.
   */
  it('keeps the Active badge alive past the silence reload it triggers', () => {
    expect(CHAT_SILENCE_MS).toBe(2 * 60_000);
    expect(CHAT_ACTIVE_MS).toBeGreaterThan(CHAT_SILENCE_MS);
    // Enough headroom for both hops a queued reload still has to make: this app's maintenance
    // tick and the extension's thirty-second alarm floor.
    expect(CHAT_ACTIVE_MS - CHAT_SILENCE_MS).toBeGreaterThanOrEqual(60_000);
  });
});

it('ships the long-standing handoff brief rules as the editable default, unchanged', () => {
  // Making the prompt editable must not quietly change Compact & Resume for everyone who never
  // opens the editor: the default is the brief the app has always asked for.
  expect(DEFAULT_HANDOFF_PROMPT).toContain('target roughly 10,000–30,000 tokens');
  for (const heading of ['TASK —', 'USER SPECIFICATION —', 'CURRENT STATE —', 'DONE —', 'IN PROGRESS —', 'PLANNED / DECIDED —',
    'FAILED / UNRESOLVED —', 'FILES —', 'VERIFICATION —', 'ENVIRONMENT —', 'NEXT —', 'DO NOT —']) {
    expect(DEFAULT_HANDOFF_PROMPT, heading).toContain(heading);
  }
});

it('persists worker presentation independently of broker retention and rejects stale or foreign projections', async () => {
  const session = await createSession({ conversationId: 'archive-worker', title: 'Original',
    origin: { kind: 'worker', fromSessionId: null, agentId: 'worker-1', task: 'Original task' } });
  const assignment = { conversationId: 'archive-worker', agentId: 'worker-1', label: 'Review', task: 'New task', recordedAt: 20 };
  await recordWorkerAssignment(assignment);
  await recordWorkerAssignment({ ...assignment, label: 'Stale', recordedAt: 10 });
  await recordWorkerAssignment({ ...assignment, agentId: 'worker-2', label: 'Foreign', recordedAt: 30 });
  await flushSessions(); resetSessionStoreForTests();
  const restored = await getSession(session.id);
  expect(restored?.workerAssignment).toEqual(assignment);
  expect(restored?.origin?.task).toBe('Original task');
  expect(restored?.title).toBe('Original');
});

// 2026-11-02, the maintainer's Mac: a queued Continue offered several times a minute made the main process
// scan a 16 MB journal from end to start on every offer (questions live outside it, so no scan stopped
// early). Tool calls took up to 86 s. The latest question is read once per revision of the chat.
describe('the latest question of a chat', () => {
  it('reads the journal once per revision, and again after anything new is recorded', async () => {
    const session = await createSession({ conversationId: 'conv-latest-question-cache' });
    await upsertMessageEvent(session.id, { kind: 'user_message', time: 1_000, source: 'extension', messageId: 'q-one', message: { text: 'Build it', chars: 8, truncated: false } });
    for (let n = 0; n < 50; n++) await appendEvent(session.id, { kind: 'progress', time: 2_000 + n, source: 'extension', message: { text: `step ${n}`, chars: 6, truncated: false } });
    const opened = vi.spyOn(fs, 'open');
    // Either slash: Windows paths use backslashes (CodeRabbit on #2030).
    const journalReads = () => opened.mock.calls.filter(([file]) => String(file).replace(/\\/g, '/').endsWith(`${session.id}/events.jsonl`)).length;
    try {
      expect((await readLatestUserMessage(session.id))?.messageId).toBe('q-one');
      const first = journalReads();
      expect(first).toBeGreaterThan(0);
      expect((await readLatestUserMessage(session.id))?.messageId).toBe('q-one');
      expect((await readLatestUserMessage(session.id))?.messageId).toBe('q-one');
      expect(journalReads(), 'an unchanged chat was scanned again').toBe(first);
      // Callers at the same new revision share one scan instead of each reading the journal.
      await appendEvent(session.id, { kind: 'progress', time: 8_000, source: 'extension', message: { text: 'shared', chars: 6, truncated: false } });
      const beforeShared = journalReads();
      const answers = await Promise.all([readLatestUserMessage(session.id), readLatestUserMessage(session.id), readLatestUserMessage(session.id)]);
      expect(answers.map(answer => answer?.messageId)).toEqual(['q-one', 'q-one', 'q-one']);
      expect(journalReads() - beforeShared).toBe(1);
      // A new question is seen at once.
      await upsertMessageEvent(session.id, { kind: 'user_message', time: 9_000, source: 'extension', messageId: 'q-two', message: { text: 'Now test it', chars: 11, truncated: false } });
      expect((await readLatestUserMessage(session.id))?.messageId).toBe('q-two');
      // So is anything else recorded: the next read checks the journal again.
      const beforeAppend = journalReads();
      await appendEvent(session.id, { kind: 'progress', time: 9_500, source: 'extension', message: { text: 'more', chars: 4, truncated: false } });
      expect((await readLatestUserMessage(session.id))?.messageId).toBe('q-two');
      expect(journalReads()).toBeGreaterThan(beforeAppend);
    } finally { opened.mockRestore(); }
  });
});
