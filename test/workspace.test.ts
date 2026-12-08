/**
 * The folder a chat is working in.
 *
 * Two things are being defended here, and they pull against each other. Shorthand has to
 * work — that is the whole point, and a workspace that keeps forgetting saves nothing — but
 * it must never resolve against *another* chat's folder, because that reads or writes the
 * wrong file with no error to notice. So the tests below are mostly about isolation and
 * about what happens when identity is not available, not about the happy path.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyEvidence, runInCallContext, type CallContext } from '../src/main/mcp/call-context.js';
import {
  executionPrincipal,
  execOwner,
  execOwnershipFailure,
  noteExecOwner,
  onBackgroundExecChange,
  resetExecOwnershipForTests
} from '../src/main/codex/ownership.js';
import { observeProviderSessionRequest, observeRequestCorrelation, resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { resetRequestPlansForTests } from '../src/main/session/request-plans.js';
import { resolveIn } from '../src/main/mcp/kernel.js';
import { SandboxError, resolvePath } from '../src/main/sandbox.js';
import {
  activateAgentWorkspace,
  bindAgentWorkspace,
  currentWorkspace,
  forgetMissingWorkspace,
  inheritWorkspace,
  learnedEntriesFor,
  moveChatWorkspace,
  parkAgentWorkspace,
  primeWorkspace,
  projectFolderOf,
  resetWorkspaces,
  setCurrentWorkspace,
  setWorkspaceFor,
  workspaceEntries,
  workspaceForChat,
  workspaceKey
} from '../src/main/workspace.js';
import type { Root } from '../src/shared/types.js';
import { DIR_LINK, makeTempDir, removeTempDir, writeTree } from './helpers.js';

let base = '';
let approved = '';
let outside = '';
let roots: Root[] = [];

/** Each friendly agent in these path tests has an exact, distinct conversation. */
function asAgent(agent: string | null): CallContext {
  return {
    startedAt: Date.now(),
    transportKey: null,
    agent,
    caller: { transportKey: null, requestId: null, conversationId: agent ? `conv-${agent}` : null },
    outcome: null,
    evidence: emptyEvidence()
  } as CallContext;
}

const run = <T>(agent: string | null, fn: () => T): T => runInCallContext(asAgent(agent), fn);

function asConversation(agent: string | null, conversationId: string): CallContext {
  const context = asAgent(agent);
  context.caller.conversationId = conversationId;
  return context;
}

const runAsConversation = <T>(agent: string | null, conversationId: string, fn: () => T): T =>
  runInCallContext(asConversation(agent, conversationId), fn);

function asRequest(
  requestId: string,
  conversationId: string | null = null,
  sessionId: string | null = null
): CallContext {
  return {
    startedAt: Date.now(), transportKey: null, agent: null, allowUnattributed: true,
    caller: { transportKey: null, requestId, conversationId, sessionId },
    outcome: null, evidence: emptyEvidence()
  } as CallContext;
}

const runAsRequest = <T>(
  requestId: string,
  fn: () => T,
  conversationId: string | null = null,
  sessionId: string | null = null
): T => runInCallContext(asRequest(requestId, conversationId, sessionId), fn);

function asProviderSession(providerSessionKey: string, requestId: string): CallContext {
  return {
    startedAt: Date.now(), transportKey: null, agent: null, allowUnattributed: false,
    caller: { transportKey: null, requestId, conversationId: null, providerSessionKey },
    outcome: null, evidence: emptyEvidence()
  } as CallContext;
}

const runAsProviderSession = <T>(providerSessionKey: string, requestId: string, fn: () => T): T =>
  runInCallContext(asProviderSession(providerSessionKey, requestId), fn);

beforeAll(async () => {
  base = await makeTempDir('clf-workspace-');
  approved = path.join(base, 'approved');
  outside = path.join(base, 'outside');
  await writeTree(approved, {
    'project/.git/HEAD': 'ref: refs/heads/main\n',
    'project/package.json': '{"name":"project"}\n',
    'project/src/main/patch.ts': 'export const patch = 1;\n',
    'project/src/renderer/chat.ts': 'export const chat = 1;\n',
    'project/notes.txt': 'top level\n',
    'other/package.json': '{"name":"other"}\n',
    'other/src/index.ts': 'export const other = 1;\n',
    'loose/file.txt': 'no marker anywhere\n'
  });
  await writeTree(outside, { 'secret.txt': 'hunter2\n' });
  await fs.symlink(outside, path.join(approved, 'project', 'escape'), DIR_LINK).catch(() => undefined);
  roots = [{ name: 'workspace', path: approved }];
});

afterAll(async () => {
  await removeTempDir(base);
});

beforeEach(() => {
  resetWorkspaces();
  resetExecOwnershipForTests();
  resetCorrelationRegistryForTests();
  resetRequestPlansForTests();
});

describe('live process ownership across chat replacement', () => {
  it('stays with the durable session while its frontend changes from A to B', () => {
    noteExecOwner(101, 'session-a-b');
    noteExecOwner(102, null);
    noteExecOwner(103, 'session-other');

    expect(execOwner(101)).toBe('session-a-b');
    expect(execOwnershipFailure(101, 'session-a-b')).toBeNull();
    expect(execOwnershipFailure(101, 'session-other')).toBe('different-owner');
    expect(execOwnershipFailure(101, null)).toBe('unidentified');

    expect(execOwner(102)).toBeNull();
    expect(execOwnershipFailure(102, null)).toBeNull();
    expect(execOwnershipFailure(102, 'session-a-b')).toBe('anonymous');
    expect(execOwnershipFailure(999, 'session-a-b')).toBe('unavailable');
    expect(execOwner(103)).toBe('session-other');
    expect(execOwnershipFailure(103, 'session-other')).toBeNull();
  });

  it('lets one request continue its terminal and upgrades that owner to the proven session', () => {
    const temporary = executionPrincipal('wfr_exec_request', null);
    expect(temporary).toBe('request:wfr_exec_request');
    noteExecOwner(104, temporary);
    expect(execOwnershipFailure(104, executionPrincipal('wfr_exec_request', null))).toBeNull();
    const changed = vi.fn();
    const unsubscribe = onBackgroundExecChange(changed);
    changed.mockClear();
    expect(observeRequestCorrelation({
      requestId: 'wfr_exec_request', conversationId: 'conv-request', sessionId: 'session-request',
      messageId: 'msg-request', tool: 'write_stdin', observedAt: Date.now()
    })).toBe('stored');
    expect(execOwner(104)).toBe('session-request');
    expect(changed).toHaveBeenCalledTimes(1);
    expect(executionPrincipal('wfr_exec_request', null)).toBe('session-request');
    expect(execOwnershipFailure(104, 'session-request')).toBeNull();
    expect(execOwnershipFailure(104, 'session-other')).toBe('different-owner');
    unsubscribe();
  });

  it('keeps an unresolved request out of a process it did not open, then admits it after exact proof', () => {
    noteExecOwner(105, 'session-owner');
    expect(execOwnershipFailure(105, 'request:wfr_unknown')).toBe('unidentified');
    expect(observeRequestCorrelation({
      requestId: 'wfr_unknown', conversationId: 'conv-owner', sessionId: 'session-owner',
      messageId: 'msg-owner', tool: 'write_stdin', observedAt: Date.now()
    })).toBe('stored');
    expect(execOwnershipFailure(105, 'request:wfr_unknown')).toBeNull();
    expect(execOwnershipFailure(105, 'session-other')).toBe('different-owner');
  });

  it('stores durable custody when proof lands before a yielded exec publishes its owner', () => {
    const temporary = executionPrincipal('wfr_exec_race', null);
    expect(temporary).toBe('request:wfr_exec_race');
    expect(observeRequestCorrelation({
      requestId: 'wfr_exec_race', conversationId: 'conv-race', sessionId: 'session-race',
      messageId: 'msg-race', tool: 'exec_command', observedAt: Date.now()
    })).toBe('stored');
    // exec_command captured `temporary` before the proof arrived, then yielded later.
    noteExecOwner(106, temporary);
    expect(execOwner(106)).toBe('session-race');
    expect(execOwnershipFailure(106, 'session-race')).toBeNull();
  });

  it('keeps request custody with unattributed calls blocked, so the proven chat can poll it', () => {
    // Live 2026-10-12 (VM, "Allow unattributed calls" off): a new chat's first exec_command
    // started a second before its request was proven. It was stored with no owner, so the same
    // chat's write_stdin was refused as EXEC_SESSION_ANONYMOUS and the model reran the command.
    const temporary = executionPrincipal('wfr_exec_blocked', null);
    expect(temporary).toBe('request:wfr_exec_blocked');
    noteExecOwner(107, temporary);
    expect(execOwnershipFailure(107, null)).toBe('unidentified');
    expect(observeRequestCorrelation({
      requestId: 'wfr_exec_blocked', conversationId: 'conv-blocked', sessionId: 'session-blocked',
      messageId: 'msg-blocked', tool: 'write_stdin', observedAt: Date.now()
    })).toBe('stored');
    expect(execOwner(107)).toBe('session-blocked');
    expect(execOwnershipFailure(107, executionPrincipal('wfr_exec_blocked', 'session-blocked'))).toBeNull();
  });
});

describe('who a workspace belongs to', () => {
  it('keys on the exact conversation rather than its reusable friendly id', () => {
    expect(run('worker-1', workspaceKey)).toBe('chat:conv-worker-1');
  });

  it('has no key at all when nothing identifies the caller', () => {
    // Neither an agent nor a single generating chat. The whole safety argument rests on
    // this returning null rather than picking somebody: an unidentified call must not be
    // able to reach another chat's folder, and it cannot leave one behind either.
    expect(run(null, workspaceKey)).toBeNull();
  });

  it('learns nothing when it does not know who is asking', async () => {
    await run(null, () => resolveIn(roots, '/workspace/project/src/main/patch.ts'));
    expect(workspaceEntries()).toEqual([]);
  });

  it('keeps an allowed unresolved workflow under its exact request id', async () => {
    await runAsRequest('wfr_workspace_a', () => resolveIn(roots, '/workspace/project/src/main/patch.ts'));
    expect(runAsRequest('wfr_workspace_a', workspaceKey)).toBe('request:wfr_workspace_a');
    expect(runAsRequest('wfr_workspace_a', currentWorkspace)?.virtual).toBe('/workspace/project');
    const relative = await runAsRequest('wfr_workspace_a', () => resolveIn(roots, 'src/renderer/chat.ts'));
    expect(relative.virtual).toBe('/workspace/project/src/renderer/chat.ts');
    await expect(runAsRequest('wfr_workspace_b', () => resolveIn(roots, 'src/renderer/chat.ts'))).rejects.toThrow(SandboxError);
  });

  it('aliases a request workspace to the durable chat when exact proof arrives', async () => {
    await runAsRequest('wfr_workspace_upgrade', () => resolveIn(roots, '/workspace/project/notes.txt'));
    expect(runAsRequest('wfr_workspace_upgrade', currentWorkspace, 'conv-workspace-upgrade')?.virtual).toBe('/workspace/project');
    expect(workspaceForChat('conv-workspace-upgrade')?.virtual).toBe('/workspace/project');
  });

  it('adopts a request workspace when exact proof arrives after the original call returned', async () => {
    await runAsRequest('wfr_workspace_late', () => resolveIn(roots, '/workspace/project/notes.txt'));
    expect(observeRequestCorrelation({
      requestId: 'wfr_workspace_late', conversationId: 'conv-workspace-late', sessionId: 'session-workspace-late',
      messageId: 'msg-workspace-late', tool: 'read', observedAt: Date.now()
    })).toBe('stored');

    const adopted = runAsRequest(
      'wfr_workspace_next', currentWorkspace, 'conv-workspace-late', 'session-workspace-late'
    );
    expect(adopted?.virtual).toBe('/workspace/project');
    expect(workspaceForChat('conv-workspace-late')?.virtual).toBe('/workspace/project');
  });

  it('adopts a late request workspace after Compact & Resume changes the conversation', async () => {
    await runAsRequest('wfr_workspace_before_resume', () => resolveIn(roots, '/workspace/project/notes.txt'));
    expect(observeRequestCorrelation({
      requestId: 'wfr_workspace_before_resume', conversationId: 'conv-before-resume',
      sessionId: 'session-across-resume', messageId: 'msg-before-resume',
      tool: 'read', observedAt: Date.now()
    })).toBe('stored');

    const adopted = runAsRequest(
      'wfr_workspace_after_resume', currentWorkspace, 'conv-after-resume', 'session-across-resume'
    );
    expect(adopted?.virtual).toBe('/workspace/project');
    expect(workspaceForChat('conv-after-resume')?.virtual).toBe('/workspace/project');
  });
});

describe('learning a folder from the paths a call already uses', () => {
  it('takes the project, not the folder the file happens to sit in', async () => {
    await run('worker-1', () => resolveIn(roots, '/workspace/project/src/main/patch.ts'));
    // `src/main` would be technically true and useless: the next call would have to write
    // `../renderer/chat.ts` and nothing would have been saved.
    expect(run('worker-1', currentWorkspace)?.virtual).toBe('/workspace/project');
  });

  it('lets the next call write the path short', async () => {
    await run('worker-1', () => resolveIn(roots, '/workspace/project/src/main/patch.ts'));
    const resolved = await run('worker-1', () => resolveIn(roots, 'src/renderer/chat.ts'));
    expect(resolved.virtual).toBe('/workspace/project/src/renderer/chat.ts');
    expect(resolved.real).toBe(path.join(approved, 'project', 'src', 'renderer', 'chat.ts'));
  });

  it('does not learn from a relative path', async () => {
    await run('worker-1', () => resolveIn(roots, '/workspace/project/notes.txt'));
    await run('worker-1', () => resolveIn(roots, 'src/main/patch.ts'));
    // Still the project. If shorthand could redefine the base, one loose resolution would
    // decide where the next loose resolution points, and the folder would drift downwards
    // one call at a time.
    expect(run('worker-1', currentWorkspace)?.virtual).toBe('/workspace/project');
  });

  it('follows the chat into another project when it moves', async () => {
    await run('worker-1', () => resolveIn(roots, '/workspace/project/notes.txt'));
    await run('worker-1', () => resolveIn(roots, '/workspace/other/src/index.ts'));
    expect(run('worker-1', currentWorkspace)?.virtual).toBe('/workspace/other');
    const resolved = await run('worker-1', () => resolveIn(roots, 'src/index.ts'));
    expect(resolved.virtual).toBe('/workspace/other/src/index.ts');
  });

  it('falls back to the containing folder where no project marker exists', async () => {
    await run('worker-1', () => resolveIn(roots, '/workspace/loose/file.txt'));
    expect(run('worker-1', currentWorkspace)?.virtual).toBe('/workspace/loose');
  });

  it('never walks above the approved root looking for a marker', async () => {
    // `approved` itself has no marker, and neither should the search be allowed to leave it
    // even if a parent on the real disk did: containment is the boundary here as everywhere.
    const folder = await projectFolderOf(
      { real: path.join(approved, 'loose', 'file.txt'), virtual: '/workspace/loose/file.txt' },
      approved
    );
    expect(folder.virtual).toBe('/workspace/loose');
  });
});

describe("one chat's folder is not another's", () => {
  it('keeps two callers apart', async () => {
    await run('worker-1', () => resolveIn(roots, '/workspace/project/notes.txt'));
    await run('worker-2', () => resolveIn(roots, '/workspace/other/src/index.ts'));
    expect(run('worker-1', currentWorkspace)?.virtual).toBe('/workspace/project');
    expect(run('worker-2', currentWorkspace)?.virtual).toBe('/workspace/other');
  });

  it('resolves the same shorthand to different files for different callers', async () => {
    await run('worker-1', () => resolveIn(roots, '/workspace/project/package.json'));
    await run('worker-2', () => resolveIn(roots, '/workspace/other/package.json'));
    const one = await run('worker-1', () => resolveIn(roots, 'package.json'));
    const two = await run('worker-2', () => resolveIn(roots, 'package.json'));
    expect(one.virtual).toBe('/workspace/project/package.json');
    expect(two.virtual).toBe('/workspace/other/package.json');
  });

  it('refuses shorthand from a caller that has not worked anywhere yet', async () => {
    await run('worker-1', () => resolveIn(roots, '/workspace/project/notes.txt'));
    await expect(run('worker-2', () => resolveIn(roots, 'notes.txt'))).rejects.toThrow(SandboxError);
  });

  it('says what to write instead, rather than complaining about an unknown root', async () => {
    const error = await run('worker-2', () => resolveIn(roots, 'src/main/patch.ts')).catch((e: Error) => e);
    expect(String((error as Error).message)).toContain('/workspace');
    expect(String((error as Error).message)).not.toContain('Unknown root');
  });
});

describe('run-scoped worker inheritance', () => {
  it('keeps a provider-session workspace across MCP request ids and inherits it only into that session\'s worker', () => {
    const providerSessionKey = 'a'.repeat(64);
    const otherSessionKey = 'b'.repeat(64);
    const project = { virtual: '/workspace/project', real: path.join(approved, 'project') };
    expect(runAsProviderSession(providerSessionKey, 'wfr_provider_workspace_1', () => setCurrentWorkspace(project))).toBe(true);
    expect(runAsProviderSession(providerSessionKey, 'wfr_provider_workspace_2', () => workspaceKey()))
      .toBe(`provider:${providerSessionKey}`);
    expect(runAsProviderSession(providerSessionKey, 'wfr_provider_workspace_2', () => currentWorkspace()?.virtual))
      .toBe('/workspace/project');
    expect(runAsProviderSession(otherSessionKey, 'wfr_other_workspace', () => currentWorkspace())).toBeNull();
    expect(runAsProviderSession(providerSessionKey, 'wfr_provider_workspace_spawn', () =>
      inheritWorkspace('worker-1', null, 'run-provider', 'wfr_provider_workspace_spawn'))).toBe(true);
    expect(workspaceEntries().find(row => row.key === 'agent:run-provider:worker-1')?.virtual).toBe('/workspace/project');
  });

  it('never lets a page-proven chat reach a provider workspace through a shared provider key', () => {
    // Native chats A and B both sent key K (a conflicting binding). A owns a provider workspace;
    // B is page-proven and has none, so it must not fall through to A's directory.
    const sharedKey = 'f'.repeat(64);
    const project = { virtual: '/workspace/project', real: path.join(approved, 'project') };
    expect(runAsProviderSession(sharedKey, 'wfr_shared_key_a', () => setCurrentWorkspace(project))).toBe(true);
    const chatB = asProviderSession(sharedKey, 'wfr_shared_key_b');
    chatB.caller.conversationId = 'shared-key-chat-b';
    expect(runInCallContext(chatB, workspaceKey)).toBe('chat:shared-key-chat-b');
    expect(runInCallContext(chatB, currentWorkspace)).toBeNull();
    // A conversation-owned prime never hands its worker the provider workspace either.
    expect(runInCallContext(chatB, () => inheritWorkspace('worker-1', 'shared-key-chat-b', 'run-shared', 'wfr_shared_key_b'))).toBe(false);
    expect(workspaceEntries().find(row => row.key === 'agent:run-shared:worker-1')).toBeUndefined();
  });

  it('moves a provider-learned folder to the chat its key is proven for, and only that chat', async () => {
    const key = 'd4'.repeat(32);
    const project = { virtual: '/workspace/project', real: path.join(approved, 'project') };
    expect(runAsProviderSession(key, 'wfr_learn_before_proof', () => setCurrentWorkspace(project))).toBe(true);
    expect(await observeProviderSessionRequest('wfr_provider_proof', key)).toBe('unbound');
    observeRequestCorrelation({ requestId: 'wfr_provider_proof', conversationId: 'proven-provider-chat', sessionId: 'proven-provider-session',
      messageId: 'proven-provider-message', tool: 'read', observedAt: Date.now() });
    const proven = asProviderSession(key, 'wfr_after_proof');
    proven.caller.conversationId = 'proven-provider-chat';
    expect(runInCallContext(proven, currentWorkspace)?.virtual).toBe('/workspace/project');
    expect(workspaceEntries().find(row => row.key === 'chat:proven-provider-chat')?.virtual).toBe('/workspace/project');
    // Another chat sending the same key, but not the one the key is proven for, gets nothing.
    const other = asProviderSession(key, 'wfr_other_chat');
    other.caller.conversationId = 'another-chat';
    expect(runInCallContext(other, currentWorkspace)).toBeNull();
    // Forgetting the folder (deleted on disk) also forgets the provider entry it was recovered from.
    runInCallContext(proven, () => forgetMissingWorkspace(project.real));
    expect(runInCallContext(proven, currentWorkspace)).toBeNull();
    expect(workspaceEntries().find(row => row.key === `provider:${key}`)).toBeUndefined();
  });

  it('keeps a folder learned again while its missing-folder check was running', () => {
    const key = 'e5'.repeat(32);
    const project = { virtual: '/workspace/project', real: path.join(approved, 'project') };
    expect(runAsProviderSession(key, 'wfr_check_learn', () => setCurrentWorkspace(project))).toBe(true);
    // The check sees the folder missing, but another call learns it again before the check forgets it.
    const seen = learnedEntriesFor(project.real);
    expect(runAsProviderSession(key, 'wfr_check_relearn', () => setCurrentWorkspace(project))).toBe(true);
    runAsProviderSession(key, 'wfr_check_forget', () => forgetMissingWorkspace(project.real, seen));
    expect(workspaceEntries().find(row => row.key === `provider:${key}`)?.virtual).toBe('/workspace/project');
    // Unchanged since the check, the entry goes.
    runAsProviderSession(key, 'wfr_check_forget_again', () => forgetMissingWorkspace(project.real, learnedEntriesFor(project.real)));
    expect(workspaceEntries().find(row => row.key === `provider:${key}`)).toBeUndefined();
  });

  it('isolates two simultaneous worker-1 bootstraps and their exact bound chats', () => {
    setWorkspaceFor('chat:prime-a', { virtual: '/workspace/project', real: path.join(approved, 'project') });
    setWorkspaceFor('chat:prime-b', { virtual: '/workspace/other', real: path.join(approved, 'other') });
    expect(inheritWorkspace('worker-1', 'prime-a', 'run-a')).toBe(true);
    expect(inheritWorkspace('worker-1', 'prime-b', 'run-b')).toBe(true);
    expect(bindAgentWorkspace('worker-1', 'worker-a', 'run-a')).toBe(true);
    expect(bindAgentWorkspace('worker-1', 'worker-b', 'run-b')).toBe(true);
    expect(runAsConversation('worker-1', 'worker-a', currentWorkspace)?.virtual).toBe('/workspace/project');
    expect(runAsConversation('worker-1', 'worker-b', currentWorkspace)?.virtual).toBe('/workspace/other');
    expect(workspaceEntries().filter(row => row.key.startsWith('agent:'))).toEqual([]);
  });
  it('never gives an unproven friendly identity another run workspace', () => {
    setWorkspaceFor('agent:worker-1', { virtual: '/workspace/other', real: path.join(approved, 'other') });
    const context = asAgent('worker-1'); context.caller.conversationId = null;
    expect(runInCallContext(context, workspaceKey)).toBeNull();
    expect(runInCallContext(context, currentWorkspace)).toBeNull();
    expect(inheritWorkspace('worker-1', 'prime-a')).toBe(false);
    expect(bindAgentWorkspace('worker-1', 'worker-a')).toBe(false);
  });
  it('does not borrow a different prime cwd and clears only its own failed inheritance', () => {
    setWorkspaceFor('agent:prime', { virtual: '/workspace/other', real: path.join(approved, 'other') });
    setWorkspaceFor('agent:run-a:worker-1', { virtual: '/workspace/project', real: path.join(approved, 'project') });
    setWorkspaceFor('agent:run-b:worker-1', { virtual: '/workspace/other', real: path.join(approved, 'other') });
    expect(inheritWorkspace('worker-1', 'unknown-prime', 'run-a')).toBe(false);
    expect(primeWorkspace('unknown-prime')).toBeNull();
    expect(bindAgentWorkspace('worker-1', 'worker-a', 'run-a')).toBe(false);
    expect(bindAgentWorkspace('worker-1', 'worker-b', 'run-b')).toBe(true);
    expect(workspaceForChat('worker-b')?.virtual).toBe('/workspace/other');
  });
  it('never replaces work already learned by a bound conversation with stale inheritance', () => {
    setWorkspaceFor('chat:worker-a', { virtual: '/workspace/other', real: path.join(approved, 'other') });
    setWorkspaceFor('agent:run-a:worker-1', { virtual: '/workspace/project', real: path.join(approved, 'project') });
    expect(parkAgentWorkspace('worker-1', 'worker-a', 'run-a')).toBe(true);
    expect(workspaceForChat('worker-a')?.virtual).toBe('/workspace/other');
    expect(activateAgentWorkspace('worker-1', 'missing-chat', 'run-a')).toBe(false);
  });
});

describe('carrying the folder across a compaction', () => {
  // The folder is not written into the brief and re-adopted by the model. It belongs to the
  // durable local session, so it moves with the session's rebind: one map move inside the
  // commit, after the durable write has landed, and therefore not allowed to fail.
  it('moves the compacted chat’s folder to the chat replacing it', () => {
    setWorkspaceFor('chat:conv-a', { virtual: '/workspace/project', real: path.join(approved, 'project') });
    expect(moveChatWorkspace('conv-a', 'conv-b')).toBe(true);
    expect(workspaceForChat('conv-b')?.virtual).toBe('/workspace/project');
  });

  it('leaves nothing behind on the compacted chat', () => {
    // A stale tab still open on chat A must not go on resolving relative paths against a
    // workspace the session has moved on from.
    setWorkspaceFor('chat:conv-a', { virtual: '/workspace/project', real: path.join(approved, 'project') });
    moveChatWorkspace('conv-a', 'conv-b');
    expect(workspaceForChat('conv-a')).toBeNull();
    expect(workspaceEntries().map((entry) => entry.key)).toEqual(['chat:conv-b']);
  });

  it('carries the real folder over, not just the virtual name it is known by', () => {
    // The replacement chat resolves relative paths through this entry, so a move that kept
    // only the virtual path would point the fresh chat at nothing on disk.
    const real = path.join(approved, 'project');
    setWorkspaceFor('chat:conv-a', { virtual: '/workspace/project', real });
    moveChatWorkspace('conv-a', 'conv-b');
    expect(workspaceForChat('conv-b')?.real).toBe(real);
  });

  it('moves nothing when the compacted chat never learned a folder', () => {
    expect(moveChatWorkspace('conv-a', 'conv-b')).toBe(false);
    expect(workspaceEntries()).toEqual([]);
  });

  it('refuses a move that has no two ends to it', () => {
    setWorkspaceFor('chat:conv-a', { virtual: '/workspace/project', real: path.join(approved, 'project') });
    expect(moveChatWorkspace('conv-a', '')).toBe(false);
    expect(moveChatWorkspace('', 'conv-b')).toBe(false);
    expect(moveChatWorkspace('conv-a', 'conv-a')).toBe(false);
    expect(workspaceForChat('conv-a')?.virtual).toBe('/workspace/project');
  });

  it('overwrites whatever the replacement chat had picked up on its own', () => {
    setWorkspaceFor('chat:conv-a', { virtual: '/workspace/project', real: path.join(approved, 'project') });
    setWorkspaceFor('chat:conv-b', { virtual: '/workspace/other', real: path.join(approved, 'other') });
    expect(moveChatWorkspace('conv-a', 'conv-b')).toBe(true);
    expect(workspaceForChat('conv-b')?.virtual).toBe('/workspace/project');
  });
});

describe('the sandbox is still the boundary', () => {
  beforeEach(async () => {
    resetWorkspaces();
    await run('worker-1', () => resolveIn(roots, '/workspace/project/src/main/patch.ts'));
  });

  it('refuses shorthand that climbs out of the workspace', async () => {
    // The point of prefixing before validation rather than joining and normalising: the
    // `..` is still there when checkSegment sees it. `posix.normalize` would have turned
    // this into a clean-looking path with nothing left to refuse.
    await expect(run('worker-1', () => resolveIn(roots, '../other/src/index.ts'))).rejects.toThrow(SandboxError);
  });

  it('refuses shorthand that climbs out of the root', async () => {
    await expect(run('worker-1', () => resolveIn(roots, '../../outside/secret.txt'))).rejects.toThrow(SandboxError);
    await expect(run('worker-1', () => resolveIn(roots, '..\\..\\outside\\secret.txt'))).rejects.toThrow(SandboxError);
  });

  it('refuses a symlink out of the root reached by shorthand', async () => {
    await expect(run('worker-1', () => resolveIn(roots, 'escape/secret.txt'))).rejects.toThrow(SandboxError);
  });

  it('refuses a native drive path even with a workspace set', async () => {
    await expect(run('worker-1', () => resolveIn(roots, path.join(outside, 'secret.txt')))).rejects.toThrow(
      SandboxError
    );
  });

  it('leaves absolute virtual paths meaning exactly what they always meant', async () => {
    const resolved = await run('worker-1', () => resolveIn(roots, '/workspace/other/src/index.ts'));
    expect(resolved.virtual).toBe('/workspace/other/src/index.ts');
    // And the same path resolves identically with no workspace and no call context at all,
    // which is what makes every existing caller and every stored path still correct.
    const legacy = await resolvePath(roots, '/workspace/other/src/index.ts');
    expect(legacy.virtual).toBe(resolved.virtual);
    expect(legacy.real).toBe(resolved.real);
  });

  it('refuses an absolute path that traverses, instead of normalising it away', async () => {
    await expect(run('worker-1', () => resolveIn(roots, '/workspace/project/../../outside/secret.txt'))).rejects.toThrow(
      SandboxError
    );
  });
});
