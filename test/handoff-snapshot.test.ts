import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  appendEvent,
  createSession,
  flushSessions,
  initSessionStore,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import { prepareHandoff, resumeBootstrapMatches, resumeBootstrapText } from '../src/main/session/handoff.js';
import { resetWorkspaces, setWorkspaceFor } from '../src/main/workspace.js';
import { MAX_CHATGPT_MESSAGE_CHARS } from '../src/shared/user-prompt.js';
import type { ToolCallRecord } from '../src/shared/session.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir: string;
const BASE_BRIEF = 'TASK — Continue the authentication refactor.\n\nCURRENT STATE — Mid-migration.\n\nNEXT — Fix remaining type errors and re-run tests. '.repeat(4).trim();

function makeCall(overrides: Partial<ToolCallRecord> & Pick<ToolCallRecord, 'callId' | 'tool' | 'summary'>): ToolCallRecord {
  return {
    attribution: 'request_id',
    requestId: `req-${overrides.callId}`,
    conversationId: 'snap-chat-a',
    attributionMethod: 'request_id',
    args: { text: '{}', truncated: false, chars: 2 },
    result: { text: 'ok', truncated: false, chars: 2 },
    outcome: 'ok',
    durationMs: 120,
    ...overrides
  };
}

beforeAll(async () => {
  dir = await makeTempDir('clf-handoff-snapshot-');
  initSessionStore(dir);
});

afterAll(async () => {
  await flushSessions();
  resetSessionStoreForTests();
  await removeTempDir(dir);
});

describe('verified session snapshot in handoffs', () => {
  it('appends aggregated verified file changes and recent command outcomes while excluding rejected edits', async () => {
    const session = await createSession({ conversationId: 'snap-chat-a' });
    const now = Date.now();

    await appendEvent(session.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: now,
      call: makeCall({
        callId: 'c1',
        tool: 'apply_patch',
        summary: { kind: 'edit', tone: 'good', title: 'Edited src/auth.ts', metric: '+10 −2' },
        changes: [{ path: 'src/auth.ts', added: 10, removed: 2, approximate: false }]
      })
    });
    await appendEvent(session.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: now + 10,
      call: makeCall({
        callId: 'c2',
        tool: 'apply_patch',
        summary: { kind: 'edit', tone: 'good', title: 'Edited src/auth.ts', metric: '+5 −1' },
        changes: [{ path: 'src/auth.ts', added: 5, removed: 1, approximate: false }]
      })
    });
    await appendEvent(session.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: now + 20,
      call: makeCall({
        callId: 'c3',
        tool: 'apply_patch',
        outcome: 'tool_rejected',
        summary: { kind: 'edit', tone: 'warn', title: 'Patch didn’t match', metric: 'not applied' },
        changes: [{ path: 'src/untouched.ts', added: 99, removed: 0, approximate: false }]
      })
    });
    await appendEvent(session.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: now + 30,
      call: makeCall({
        callId: 'c4',
        tool: 'exec_command',
        outcome: 'ok',
        summary: { kind: 'run', tone: 'good', title: 'Ran npm test', metric: '✓ 1.2s' }
      })
    });
    await appendEvent(session.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: now + 40,
      call: makeCall({
        callId: 'c5',
        tool: 'exec_command',
        outcome: 'process_exit_nonzero',
        summary: { kind: 'run', tone: 'bad', title: 'Command failed npm run typecheck', metric: '✕ exit 1' }
      })
    });

    const handoff = await prepareHandoff({ sessionId: session.id, text: BASE_BRIEF });
    expect(handoff.text).toContain('Verified tool evidence from this chat');
    expect(handoff.text).toContain('src/auth.ts');
    expect(handoff.text).toContain('+15');
    expect(handoff.text).not.toContain('src/untouched.ts');
    expect(handoff.text).toContain('Ran npm test');
    expect(handoff.text).toContain('✓ 1.2s');
    expect(handoff.text).toContain('Command failed npm run typecheck');
    expect(handoff.text).toContain('✕ exit 1');
    expect(resumeBootstrapMatches(resumeBootstrapText(handoff.text), handoff.text)).toBe(true);
  });

  it('scopes verified evidence to events after the previous handoff and current conversation', async () => {
    const session = await createSession({ conversationId: 'snap-gen-b' });
    const now = Date.now();

    await appendEvent(session.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: now,
      call: makeCall({
        callId: 'old-1',
        conversationId: 'snap-gen-a',
        tool: 'apply_patch',
        summary: { kind: 'edit', tone: 'good', title: 'Edited src/old-gen.ts', metric: '+3' },
        changes: [{ path: 'src/old-gen.ts', added: 3, removed: 0, approximate: false }]
      })
    });
    await appendEvent(session.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: now + 5,
      call: makeCall({
        callId: 'old-2',
        conversationId: 'snap-gen-a',
        tool: 'exec_command',
        summary: { kind: 'run', tone: 'good', title: 'Ran old-generation-cmd', metric: '✓ 0.5s' }
      })
    });
    await appendEvent(session.id, {
      kind: 'handoff',
      source: 'app',
      time: now + 10,
      handoffId: '2026-12-09-prev1234',
      chars: 500,
      reason: 'manual'
    });
    await appendEvent(session.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: now + 20,
      call: makeCall({
        callId: 'new-1',
        conversationId: 'snap-gen-b',
        tool: 'apply_patch',
        summary: { kind: 'edit', tone: 'good', title: 'Edited src/new-gen.ts', metric: '+8 −1' },
        changes: [{ path: 'src/new-gen.ts', added: 8, removed: 1, approximate: false }]
      })
    });
    await appendEvent(session.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: now + 25,
      call: makeCall({
        callId: 'new-2',
        conversationId: 'snap-gen-b',
        tool: 'exec_command',
        summary: { kind: 'run', tone: 'good', title: 'Ran new-generation-cmd', metric: '✓ 0.9s' }
      })
    });

    const handoff = await prepareHandoff({
      sessionId: session.id,
      text: BASE_BRIEF,
      sourceConversationId: 'snap-gen-b'
    });

    expect(handoff.text).toContain('src/new-gen.ts');
    expect(handoff.text).toContain('Ran new-generation-cmd');
    expect(handoff.text).not.toContain('src/old-gen.ts');
    expect(handoff.text).not.toContain('Ran old-generation-cmd');
  });

  it('bounds many file changes and command runs within the replacement message budget', async () => {
    const session = await createSession({ conversationId: 'snap-bounded' });
    const now = Date.now();

    for (let i = 1; i <= 40; i++) {
      await appendEvent(session.id, {
        kind: 'tool_call',
        source: 'mcp',
        time: now + i,
        call: makeCall({
          callId: `file-${i}`,
          conversationId: 'snap-bounded',
          tool: 'apply_patch',
          summary: { kind: 'edit', tone: 'good', title: `Edited src/mod-${i}.ts`, metric: '+2' },
          changes: [{ path: `src/mod-${i}.ts`, added: 2, removed: 0, approximate: false }]
        })
      });
    }
    for (let i = 1; i <= 18; i++) {
      await appendEvent(session.id, {
        kind: 'tool_call',
        source: 'mcp',
        time: now + 100 + i,
        call: makeCall({
          callId: `cmd-${i}`,
          conversationId: 'snap-bounded',
          tool: 'exec_command',
          summary: { kind: 'run', tone: 'good', title: `Ran check-${i}`, metric: '✓ 0.3s' }
        })
      });
    }

    const hugeBrief = 'TASK — Keep everything in budget.\n' + 'details '.repeat(14_000) + '\nNEXT — Finish up.';
    const handoff = await prepareHandoff({ sessionId: session.id, text: hugeBrief });
    const bootstrap = resumeBootstrapText(handoff.text);

    expect(bootstrap.length).toBeLessThanOrEqual(MAX_CHATGPT_MESSAGE_CHARS);
    expect(handoff.text).toContain('Verified tool evidence from this chat');
    expect(handoff.text).toContain('10 more');
    expect(handoff.text).toContain('- Ran check-7 (✓ 0.3s)');
    expect(handoff.text).toContain('- Ran check-18 (✓ 0.3s)');
    expect(handoff.text).not.toContain('- Ran check-1 (');
    expect(handoff.text).not.toContain('- Ran check-6 (');
  });

  it('adds nothing to sessions without recorded file changes or command runs', async () => {
    const session = await createSession({ conversationId: 'snap-empty' });
    await appendEvent(session.id, {
      kind: 'user_message',
      source: 'extension',
      time: Date.now(),
      message: { text: 'Just talking through the architecture.', truncated: false, chars: 38 }
    });

    const handoff = await prepareHandoff({ sessionId: session.id, text: BASE_BRIEF });
    expect(handoff.text).toBe(BASE_BRIEF);
  });

  it('formats modified file paths relative to the workspace/project root and never leaks user home prefixes', async () => {
    const session = await createSession({ conversationId: 'snap-paths' });
    setWorkspaceFor('chat:snap-paths', {
      virtual: '/workspace/my-project',
      real: 'C:\\Users\\alice\\work\\my-project'
    });
    const now = Date.now();
    await appendEvent(session.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: now,
      call: makeCall({
        callId: 'p1',
        conversationId: 'snap-paths',
        tool: 'apply_patch',
        summary: { kind: 'edit', tone: 'good', title: 'Edited src/auth.ts', metric: '+4' },
        changes: [
          { path: '/workspace/my-project/src/auth.ts', added: 4, removed: 0, approximate: false },
          { path: 'C:\\Users\\alice\\work\\my-project\\src\\auth.ts', added: 2, removed: 1, approximate: false },
          { path: '/other-root/src/auth.ts', added: 7, removed: 0, approximate: false },
          { path: 'C:\\Users\\alice\\Documents\\notes.md', added: 1, removed: 0, approximate: false },
          { path: '/Users/bob/other/index.ts', added: 3, removed: 0, approximate: false }
        ]
      })
    });

    try {
      const handoff = await prepareHandoff({ sessionId: session.id, text: BASE_BRIEF });
      expect(handoff.text).toContain('- src/auth.ts (+6 −1)');
      expect(handoff.text).toContain('- /other-root/src/auth.ts (+7)');
      expect(handoff.text).toContain('- ~/Documents/notes.md (+1)');
      expect(handoff.text).toContain('- ~/other/index.ts (+3)');
      expect(handoff.text).not.toContain('alice');
      expect(handoff.text).not.toContain('bob');
      expect(handoff.text).not.toContain('C:\\Users');
    } finally {
      resetWorkspaces();
    }
  });

  it('marks only non-additive deleted files as deleted when a call has both an update and a delete', async () => {
    const session = await createSession({ conversationId: 'snap-mixed-delete' });
    const now = Date.now();
    await appendEvent(session.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: now,
      call: makeCall({
        callId: 'mix-1',
        conversationId: 'snap-mixed-delete',
        tool: 'apply_patch',
        summary: { kind: 'delete', tone: 'warn', title: 'Deleted 2 files', metric: '+3 −13' },
        changes: [
          { path: 'src/updated.ts', added: 3, removed: 1, approximate: false },
          { path: 'src/removed.ts', added: 0, removed: 12, approximate: false },
          { path: 'src/empty-removed.ts', added: 0, removed: 0, approximate: false }
        ]
      })
    });

    const handoff = await prepareHandoff({ sessionId: session.id, text: BASE_BRIEF });
    expect(handoff.text).toContain('- src/updated.ts (+3 −1)');
    expect(handoff.text).not.toContain('src/updated.ts (deleted)');
    expect(handoff.text).toContain('- src/removed.ts (deleted)');
    expect(handoff.text).toContain('- src/empty-removed.ts');
    expect(handoff.text).not.toContain('src/empty-removed.ts (deleted)');
  });

  it('caps the verified snapshot appendix at 4,000 characters when long command titles exceed the cap', async () => {
    const session = await createSession({ conversationId: 'snap-char-cap' });
    const now = Date.now();
    for (let i = 1; i <= 12; i++) {
      await appendEvent(session.id, {
        kind: 'tool_call',
        source: 'mcp',
        time: now + i,
        call: makeCall({
          callId: `long-cmd-${i}`,
          conversationId: 'snap-char-cap',
          tool: 'exec_command',
          summary: {
            kind: 'run',
            tone: 'good',
            title: `Ran verification-step-${i} ${'arg-segment-'.repeat(32)}`,
            metric: '✓ 0.4s'
          }
        })
      });
    }

    const handoff = await prepareHandoff({ sessionId: session.id, text: BASE_BRIEF });
    const markerIdx = handoff.text.indexOf('\n\nVerified tool evidence from this chat');
    expect(markerIdx).toBeGreaterThan(0);
    const appendix = handoff.text.slice(markerIdx);
    expect(appendix.length).toBeLessThanOrEqual(4_000);
    expect(appendix.endsWith('[… snapshot capped …]')).toBe(true);
  });
});
