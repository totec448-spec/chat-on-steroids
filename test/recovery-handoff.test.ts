import { beforeEach, expect, it, vi } from 'vitest';
import type { SessionEvent, SessionSummary } from '../src/shared/session.js';
import { prependUserPrompt } from '../src/shared/user-prompt.js';

const state = vi.hoisted(() => ({
  session: null as unknown,
  events: [] as unknown[],
  priorHandoff: null as unknown,
  overflow: new Map<string, string>(),
  overflowReads: [] as string[],
  budget: 90_000,
  snapshots: [] as string[],
  recentReads: [] as { limit: number; kinds: string[] }[]
}));

vi.mock('../src/main/session/store.js', () => ({
  getSession: vi.fn(async () => state.session),
  readRecoveryUserEvents: vi.fn(async (_sessionId: string, include: (event: Extract<SessionEvent, { kind: 'user_message' }>) => boolean) =>
    (state.events as SessionEvent[]).filter((event): event is Extract<SessionEvent, { kind: 'user_message' }> =>
      event.kind === 'user_message').filter(include)),
  readRecentEvents: vi.fn(async (_sessionId: string, limit: number, options: { kinds: string[]; acceptEvent?: (event: SessionEvent) => boolean }) => {
    state.recentReads.push({ limit, kinds: options.kinds });
    return (state.events as SessionEvent[]).filter(event =>
      options.kinds.includes(event.kind) && (!options.acceptEvent || options.acceptEvent(event))).slice(-limit);
  }),
  readHandoff: vi.fn(async () => state.priorHandoff),
  RECOVERY_INSTRUCTION_SNAPSHOT_BYTES: 8 * 1024 * 1024,
  saveRecoveryInstructions: vi.fn(async (_sessionId: string, text: string) => {
    state.snapshots.push(text);
    return 'a'.repeat(64);
  }),
  readOverflowText: vi.fn(async (_sessionId: string, assetId: string) => {
    state.overflowReads.push(assetId);
    return state.overflow.get(assetId) ?? null;
  })
}));
vi.mock('../src/main/session/handoff.js', () => ({
  recordedRecoveryPacketBudget: vi.fn(async () => state.budget)
}));

const { buildRecordedRecoveryBrief } = await import('../src/main/session/recovery-handoff.js');

function stored(text: string, extra: Record<string, unknown> = {}) {
  return { text, chars: text.length, truncated: false, ...extra };
}

function user(seq: number, text: string, extra: Record<string, unknown> = {}): SessionEvent {
  return {
    seq, time: 1_700_000_000_000 + seq, source: 'extension', kind: 'user_message',
    message: stored(text), messageId: `user-${seq}`, conversationId: 'chat-a', ...extra
  } as SessionEvent;
}

function assistant(seq: number, text: string): SessionEvent {
  return {
    seq, time: 1_700_000_000_000 + seq, source: 'extension', kind: 'assistant_message',
    message: stored(text), messageId: `assistant-${seq}`, state: 'final', final: true
  } as SessionEvent;
}

function tool(seq: number, args: string, result: string): SessionEvent {
  return {
    seq, time: 1_700_000_000_000 + seq, source: 'mcp', kind: 'tool_call',
    call: {
      callId: `call-${seq}`, tool: 'exec_command', attribution: 'request_id', requestId: `request-${seq}`,
      conversationId: 'chat-a', attributionMethod: 'request_id', args: stored(args), result: stored(result),
      outcome: 'ok', durationMs: 42,
      summary: { kind: 'process', tone: 'good', title: 'Ran focused validation', detail: 'The focused test suite passed' },
      changes: [{ path: 'src/main/example.ts', added: 4, removed: 1 }]
    }
  } as SessionEvent;
}

beforeEach(() => {
  state.session = {
    id: 'session-id', title: 'Original CoS task', conversationId: 'chat-a', chatIds: ['chat-a'], projectId: 'g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    contextTokens: 12_345, estimatedTokens: 23_456, lastHandoffId: null, lastHandoffAt: null,
    activeTurnId: null, lastTurnOutcome: 'completed', workerAssignment: null
  } as unknown as SessionSummary;
  state.events = [];
  state.priorHandoff = null;
  state.overflow = new Map();
  state.overflowReads = [];
  state.recentReads = [];
  state.budget = 90_000;
  state.snapshots = [];
});

it('keeps every authored user instruction and correction in order while excluding automation prompts', async () => {
  state.events = [
    user(1, 'Original task: implement the deployment workflow.'),
    user(2, prependUserPrompt('Correction: preserve the existing deployment target.', 'internal transport instructions')),
    user(3, 'App generated schedule tick', { automatic: true }),
    user(4, '[[CLF-RESUME:abcdefghijklmnopqrstuvwx]] Continue this handoff.', { messageId: 'resume-marker' }),
    assistant(5, 'The workflow has been implemented, but deployment still needs validation.'),
    tool(6, '{"command":"npm test"}', 'All focused tests passed.')
  ];

  const brief = await buildRecordedRecoveryBrief('session-id', 'chat-a');
  expect(brief.indexOf('Original task: implement the deployment workflow.')).toBeLessThan(
    brief.indexOf('Correction: preserve the existing deployment target.')
  );
  expect(brief).toContain('RECOVERY SOURCE: ChatGPT refused further messages');
  expect(brief).toContain('The focused test suite passed');
  expect(brief).toContain('src/main/example.ts (+4/-1)');
  expect(brief).not.toContain('internal transport instructions');
  expect(brief).not.toContain('App generated schedule tick');
  expect(brief).not.toContain('CLF-RESUME');
});

it('preserves authored instruction whitespace instead of trimming its end', async () => {
  state.events = [user(1, 'preview', { authoredText: 'Keep the exact trailing whitespace. \n\n' })];
  const brief = await buildRecordedRecoveryBrief('session-id', 'chat-a');
  expect(brief).toContain('Keep the exact trailing whitespace. \n\n');
});

it('preserves attachment-only user messages as recorded instruction references', async () => {
  state.events = [user(1, '', { attachments: [
    { id: 'native-file-1', name: 'requirements.png', mimeType: 'image/png', size: 12_345 }
  ] })];
  const brief = await buildRecordedRecoveryBrief('session-id', 'chat-a');
  expect(brief).toContain('(Attachment-only user message; no text was recorded.)');
  expect(brief).toContain('requirements.png [id=native-file-1, image/png, 12345 bytes]');
  expect(brief).toContain('attachment bytes are not embedded in this text packet');
});

it('carries the latest saved handoff and the configured custom handoff preference as historical context', async () => {
  const current = state.session as SessionSummary;
  state.session = { ...current, lastHandoffId: 'handoff-previous', lastHandoffAt: 1_700_000_000_000 };
  state.priorHandoff = {
    id: 'handoff-previous', sessionId: 'session-id', createdAt: 1_700_000_000_000,
    text: 'Previous handoff: the migration is implemented, but production validation remains unfinished.',
    sourceEvents: 10, sourceTokens: 20_000, notes: ['The final smoke test was not run.'],
    provenance: { sourceConversationId: 'chat-a', sourceGeneration: 1, sourceTurnId: null, continuationId: null }
  };
  state.events = [user(1, 'Continue the migration and finish production validation.')];

  const brief = await buildRecordedRecoveryBrief('session-id', 'chat-a', {
    handoffPrompt: 'Preserve deployment blockers and exact verification commands.', handoffLength: 'standard'
  });
  expect(brief).toContain('Previous handoff: the migration is implemented');
  expect(brief).toContain('The final smoke test was not run.');
  expect(brief).toContain('Preserve deployment blockers and exact verification commands.');
  expect(brief).toContain('Configured handoff length: standard');
});

it('includes raw tool evidence only when the configured handoff preference allows it', async () => {
  state.events = [user(1, 'Audit the workflow.'), tool(2, '{"command":"npm test"}', 'All focused tests passed.')];

  const brief = await buildRecordedRecoveryBrief('session-id', 'chat-a', { includeToolCalls: true });
  expect(brief).toContain('Arguments: {"command":"npm test"}');
  expect(brief).toContain('Result: All focused tests passed.');
});

it('requests independent bounded evidence windows so tool-heavy history cannot hide user instructions or final answers', async () => {
  state.events = [
    user(1, 'Original instruction must survive.'),
    assistant(2, 'Earlier final answer remains relevant.'),
    ...Array.from({ length: 100 }, (_, index) => tool(index + 3, 'args', 'result')),
    user(103, 'Later correction must survive.')
  ];
  const brief = await buildRecordedRecoveryBrief('session-id', 'chat-a');
  expect(brief).toContain('Original instruction must survive.');
  expect(brief).toContain('Later correction must survive.');
  expect(brief).toContain('Earlier final answer remains relevant.');
  expect(state.recentReads).toEqual([
    { limit: 6, kinds: ['assistant_message'] },
    { limit: 12, kinds: ['tool_call'] },
    { limit: 12, kinds: ['agent_message'] },
    { limit: 16, kinds: ['progress', 'note', 'turn_end', 'handoff'] }
  ]);
});

it('refuses a truncated overflow asset whose contents do not match the recorded instruction length', async () => {
  state.events = [user(1, 'preview', { message: { text: 'preview', chars: 500, truncated: true, assetId: 'short-overflow' } })];
  state.overflow.set('short-overflow', 'incomplete');
  await expect(buildRecordedRecoveryBrief('session-id', 'chat-a')).rejects.toThrow('recorded_user_history_unavailable');
});

it('recovers a truncated authored instruction from its local overflow asset', async () => {
  const original = 'Preserve this full instruction '.repeat(400);
  state.events = [user(1, 'preview', { message: { text: 'preview', chars: original.length, truncated: true, assetId: 'overflow-1' } })];
  state.overflow.set('overflow-1', original);

  const brief = await buildRecordedRecoveryBrief('session-id', 'chat-a');
  expect(state.overflowReads).toContain('overflow-1');
  expect(brief).toContain(original);
});

it('refuses to silently drop a truncated instruction when its overflow asset is unavailable', async () => {
  state.events = [user(1, 'preview', { message: { text: 'preview', chars: 500, truncated: true, assetId: 'missing-overflow' } })];
  await expect(buildRecordedRecoveryBrief('session-id', 'chat-a')).rejects.toThrow('recorded_user_history_unavailable');
});

it('recovers the entire authored history of a long session above the former 38k limit', async () => {
  const bodies = Array.from({ length: 136 }, (_, i) => `Instruction ${i}: ` + 'a'.repeat(500) + ' \n');
  state.events = bodies.map((body, index) => user(index + 1, body));
  state.budget = 86_000;
  const brief = await buildRecordedRecoveryBrief('session-id', 'chat-a');
  for (const body of bodies) expect(brief).toContain(body);
  expect(brief.length).toBeLessThanOrEqual(state.budget);
  expect(state.snapshots).toEqual([]);
});

it('reserves the exact remaining budget for instructions before allocating optional evidence', async () => {
  const body = 'A'.repeat(70_000);
  state.events = [user(1, body), assistant(2, 'B'.repeat(3000))];
  state.budget = 73_000;
  const brief = await buildRecordedRecoveryBrief('session-id', 'chat-a', { handoffPrompt: 'P'.repeat(20000) });
  expect(brief).toContain(body);
  expect(brief.length).toBeLessThanOrEqual(state.budget);
  expect(state.snapshots).toEqual([]);
});

it('pages the exact ordered instructions, including restored overflow, when one message cannot fit', async () => {
  const first = 'A'.repeat(60_000);
  const second = 'B'.repeat(50_000) + ' LAST CORRECTION \n';
  state.events = [user(1, first), user(2, 'preview', { message: stored('preview', {
    truncated: true, chars: second.length, assetId: 'overflow-large'
  }) })];
  state.overflow.set('overflow-large', second);
  const brief = await buildRecordedRecoveryBrief('session-id', 'chat-a', { allowPagedInstructions: true });
  expect(brief).toContain('recovery://' + 'a'.repeat(64) + '/0');
  expect(brief).toContain('Before acting on the task');
  expect(brief).not.toContain(first);
  expect(brief.length).toBeLessThanOrEqual(state.budget);
  expect(state.snapshots).toHaveLength(1);
  expect(state.snapshots[0]).toContain(first);
  expect(state.snapshots[0]).toContain(second);
  expect(state.snapshots[0]!.indexOf(first)).toBeLessThan(state.snapshots[0]!.indexOf(second));
});

it('refuses paged recovery explicitly if Core Read is unavailable', async () => {
  state.events = [user(1, 'A'.repeat(100_000))];
  await expect(buildRecordedRecoveryBrief('session-id', 'chat-a')).rejects.toThrow('recorded_recovery_read_required');
  expect(state.snapshots).toEqual([]);
});

it('refuses a stale source conversation after the session has moved', async () => {
  const current = state.session as SessionSummary;
  state.session = { ...current, conversationId: 'chat-b', chatIds: ['chat-a', 'chat-b'] };
  state.events = [user(1, 'Continue the task.')];
  await expect(buildRecordedRecoveryBrief('session-id', 'chat-a')).rejects.toThrow('conversation_changed');
});
