import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { resetLoggerForTests } from '../src/main/logger.js';
import { seedBranchHistory } from '../src/main/session/branch-history.js';
import {
  appendEvent, createSession, getSession, initSessionStore, readEvents, readOverflowText, rebindSession, resetSessionStoreForTests,
  upsertMessageEvent, writeOverflowText
} from '../src/main/session/store.js';
import { positionOf } from '../src/shared/chronology.js';
import type { StoredText } from '../src/shared/session.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let directory = '';

beforeAll(async () => {
  directory = await makeTempDir('clf-branch-history-');
  initConfigPath(directory);
  initSessionStore(directory);
  await saveConfig(defaultConfig());
});
beforeEach(() => { resetLoggerForTests(); });
afterAll(async () => { resetLoggerForTests(); resetSessionStoreForTests(); await removeTempDir(directory); });

const kinds = ['user_message', 'assistant_message', 'page_tool'] as const;
const text = (value: string): StoredText => ({ text: value, chars: value.length, truncated: false });

async function ask(sessionId: string, messageId: string, value: string, time: number, extra: Record<string, unknown> = {}) {
  await upsertMessageEvent(sessionId, { kind: 'user_message', source: 'extension', time, messageId, message: text(value), ...extra } as never);
}
async function answer(sessionId: string, messageId: string, value: string | StoredText, time: number, extra: Record<string, unknown> = {}) {
  await upsertMessageEvent(sessionId, { kind: 'assistant_message', source: 'extension', time, messageId,
    message: typeof value === 'string' ? text(value) : value, final: true, state: 'final', ...extra } as never);
}
async function step(sessionId: string, messageId: string, label: string, time: number) {
  await appendEvent(sessionId, { kind: 'page_tool', source: 'extension', time, messageId, label });
}
/** A source chat, and a branch session that records a first question before its chat id is known. */
async function branchOf(sourceConversationId: string, replyId: string) {
  const source = await createSession({ title: 'Source', conversationId: sourceConversationId });
  const conversationId = randomUUID();
  const branch = await createSession({ title: 'Branch', conversationId, origin: { kind: 'desktop', fromSessionId: source.id,
    agentId: null, task: '', branchOf: { conversationId: sourceConversationId, messageId: replyId } } });
  return { source, branch, conversationId };
}
const recorded = async (sessionId: string) => (await readEvents(sessionId, { kinds: [...kinds] }))
  .sort((a, b) => positionOf(a) - positionOf(b));
const ids = (events: Awaited<ReturnType<typeof recorded>>) => events.map(event => 'messageId' in event ? event.messageId : '');

it('copies nothing for a chat that is not a branch, one bound to another chat, or a source with no such reply', async () => {
  const plain = await createSession({ title: 'Plain', conversationId: randomUUID() });
  expect(await seedBranchHistory(plain.id, plain.conversationId!)).toBe(0);

  const replyId = randomUUID();
  const { source, branch, conversationId } = await branchOf(randomUUID(), replyId);
  await ask(source.id, 'q1', 'First question', 1000);
  await answer(source.id, replyId, 'First answer', 1001);
  // The page has not bound this chat to the conversation it was asked about: nothing is guessed.
  expect(await seedBranchHistory(branch.id, randomUUID())).toBe(0);
  expect(await recorded(branch.id)).toEqual([]);

  // The reply the branch names was never recorded in the source, so there is no history to place.
  const { source: lonely, branch: orphan, conversationId: orphanChat } = await branchOf(randomUUID(), randomUUID());
  await ask(lonely.id, 'q1', 'Only a question', 1000);
  expect(await seedBranchHistory(orphan.id, orphanChat)).toBe(0);
  expect(conversationId).toBeTruthy();
});

it('copies the exchange up to the named reply under its own ids, leaves later exchanges out, and runs only once', async () => {
  const replyId = randomUUID();
  const { source, branch, conversationId } = await branchOf(randomUUID(), replyId);
  await ask(source.id, 'q1', 'Plan the release', 1000, { inputId: 'outbox-1', turnId: 'turn-1', inputDelivery: 'confirmed' });
  await answer(source.id, replyId, 'Tag first, then build.', 1002, { turnId: 'turn-1' });
  await step(source.id, 'step-1', 'Read the changelog', 1001);
  await ask(source.id, 'q2', 'A question after the branch point', 1003);
  await answer(source.id, 'a2', 'Not part of the branch', 1004);

  expect(await seedBranchHistory(branch.id, conversationId)).toBe(3);
  const copied = await recorded(branch.id);
  // As the source draws it: the question, its step, then the final answer.
  expect(ids(copied)).toEqual(['q1', 'step-1', replyId]);
  const [question] = copied;
  expect(question).toMatchObject({ kind: 'user_message', source: 'extension', message: { text: 'Plan the release' } });
  // Delivery details belong to the source's own record; the branch's page reports the copy as plain history.
  expect(question).not.toHaveProperty('inputId');
  expect(question).not.toHaveProperty('inputDelivery');
  expect(question).not.toHaveProperty('turnId');
  // The source keeps all of its own rows, in the order it recorded them (the step came after the answer).
  expect(ids(await recorded(source.id))).toEqual(['q1', replyId, 'step-1', 'q2', 'a2']);

  // A second call, as when the chat binds again, finds history already there and adds none.
  expect(await seedBranchHistory(branch.id, conversationId)).toBe(0);
  expect(ids(await recorded(branch.id))).toEqual(['q1', 'step-1', replyId]);
});

it('keeps the whole history when the branch point is the last exchange of the source', async () => {
  const replyId = randomUUID();
  const { source, branch, conversationId } = await branchOf(randomUUID(), replyId);
  await ask(source.id, 'q1', 'One', 1000);
  await answer(source.id, 'a1', 'Uno', 1001);
  await ask(source.id, 'q2', 'Two', 1002);
  await answer(source.id, replyId, 'Dos', 1003);
  expect(await seedBranchHistory(branch.id, conversationId)).toBe(4);
  expect(ids(await recorded(branch.id))).toEqual(['q1', 'a1', 'q2', replyId]);
});

it('uses the latest revision of a message, so a reaction added later is kept', async () => {
  const replyId = randomUUID();
  const { source, branch, conversationId } = await branchOf(randomUUID(), replyId);
  await ask(source.id, 'q1', 'Plan', 1000);
  await answer(source.id, replyId, 'Draft', 1001);
  await ask(source.id, 'q1', 'Plan', 1000, { reaction: 'liked' });
  expect(await seedBranchHistory(branch.id, conversationId)).toBe(2);
  expect((await recorded(branch.id))[0]).toMatchObject({ messageId: 'q1', reaction: 'liked' });
});

it('does not copy what a Compact & Resume source recorded in a chat it had already left', async () => {
  const oldChat = randomUUID(), currentChat = randomUUID(), replyId = randomUUID();
  const source = await createSession({ title: 'Resumed source', conversationId: oldChat });
  await ask(source.id, 'old-q', 'Asked in the first chat', 1000);
  await answer(source.id, 'old-a', 'Answered in the first chat', 1001);
  expect(await rebindSession(source.id, oldChat, currentChat)).toBe(true);
  const left = (await getSession(source.id))!.retiredChatAt![oldChat]!;
  await ask(source.id, 'new-q', 'Asked in the second chat', left + 10);
  await answer(source.id, replyId, 'Answered in the second chat', left + 11);

  const conversationId = randomUUID();
  const branch = await createSession({ title: 'Branch', conversationId, origin: { kind: 'desktop', fromSessionId: source.id,
    agentId: null, task: '', branchOf: { conversationId: currentChat, messageId: replyId } } });
  expect(await seedBranchHistory(branch.id, conversationId)).toBe(2);
  expect(ids(await recorded(branch.id))).toEqual(['new-q', replyId]);
});

it('copies the full text of a long message into the branch, and drops the link when the source text is gone', async () => {
  const replyId = randomUUID();
  const { source, branch, conversationId } = await branchOf(randomUUID(), replyId);
  const full = 'Long answer. '.repeat(500);
  const assetId = (await writeOverflowText(source.id, full))!;
  expect(assetId).toBeTruthy();
  await ask(source.id, 'q1', 'Write a lot', 1000);
  await answer(source.id, replyId, { text: full.slice(0, 40), chars: full.length, truncated: true, assetId }, 1001);
  // A second long message whose stored full text was removed: a well-formed asset id whose file does not exist, so only the preview remains.
  await ask(source.id, 'q2', 'Written, then lost', 1002);
  await answer(source.id, 'lost-reply', { text: 'Preview only', chars: 9999, truncated: true, assetId: 'a'.repeat(64) + '.txt' }, 1003);
  await ask(source.id, 'q3', 'Branch from here', 1004);
  // Branch from the long one: only q1 and its reply are in the history.
  expect(await seedBranchHistory(branch.id, conversationId)).toBe(2);
  const reply = (await recorded(branch.id)).find(event => 'messageId' in event && event.messageId === replyId);
  expect(reply).toMatchObject({ kind: 'assistant_message', message: { truncated: true, chars: full.length } });
  const copiedId = (reply as { message: StoredText }).message.assetId!;
  expect(copiedId).toBeTruthy();
  expect(await readOverflowText(branch.id, copiedId)).toBe(full);
  // The branch reads its own copy, so the source can be pruned without damaging it.
  expect((reply as { message: StoredText }).message.text).toBe(full.slice(0, 40));

  const lostBranch = await createSession({ title: 'Lost branch', conversationId: randomUUID(), origin: { kind: 'desktop',
    fromSessionId: source.id, agentId: null, task: '', branchOf: { conversationId: source.conversationId!, messageId: 'lost-reply' } } });
  expect(await seedBranchHistory(lostBranch.id, lostBranch.conversationId!)).toBe(4);
  const lost = (await recorded(lostBranch.id)).find(event => 'messageId' in event && event.messageId === 'lost-reply') as { message: StoredText };
  expect(lost.message).toMatchObject({ text: 'Preview only', truncated: true });
  expect(lost.message.assetId).toBeUndefined();
});
