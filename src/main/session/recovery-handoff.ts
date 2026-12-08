/**
 * Builds a bounded handoff when ChatGPT refuses further messages in the source chat.
 *
 * Normal Compact & Resume asks the source model to describe its own work. A hard conversation
 * limit can reject that very request, so this path uses the durable CoS journal instead. User
 * messages are kept whole and in order; assistant answers and execution evidence are bounded
 * excerpts. The new chat is told explicitly that this is a locally assembled recovery packet.
 */

import { continuationMarkerOf, type SessionEvent, type StoredText } from '../../shared/session.js';
import { userPromptText } from '../../shared/user-prompt.js';
import { DEFAULT_HANDOFF_PROMPT } from '../../shared/handoff.js';
import { getSession, readRecoveryUserEvents, readRecentEvents, readHandoff, readOverflowText, saveRecoveryInstructions,
  RECOVERY_INSTRUCTION_SNAPSHOT_BYTES } from './store.js';
import { recordedRecoveryPacketBudget } from './handoff.js';

const MAX_HANDOFF_PREFERENCE_CHARS = 20_000;
const MAX_PRIOR_HANDOFF_CHARS = 8_000;
const MAX_ASSISTANT_SECTION_CHARS = 2_500;
const MAX_TOOL_SECTION_CHARS = 3_500;
const MAX_AGENT_SECTION_CHARS = 1_000;
const MAX_ACTIVITY_SECTION_CHARS = 1_000;

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = '\n[… excerpt shortened; inspect the current recorded state for details …]\n';
  if (limit < marker.length) return '';
  const room = Math.max(0, limit - marker.length);
  const head = Math.ceil(room * 0.6);
  return text.slice(0, head) + marker + text.slice(text.length - (room - head));
}

async function storedExcerpt(sessionId: string, stored: StoredText, limit: number): Promise<string> {
  let text = stored.text;
  if (stored.truncated && stored.assetId && stored.chars <= limit * 3) {
    const recovered = await readOverflowText(sessionId, stored.assetId, stored.chars * 4).catch(() => null);
    if (recovered !== null) text = recovered;
  }
  const suffix = stored.truncated ? `\n[Recorded text: ${stored.chars} characters; this packet carries an excerpt.]` : '';
  return clip(text, Math.max(0, limit - suffix.length)) + suffix;
}

function at(event: SessionEvent): string {
  return `#${event.seq} ${new Date(event.time).toISOString()}`;
}

function section(title: string, body: string, preserveWhitespace = false): string {
  const content = preserveWhitespace ? body : body.trim();
  return content.trim() ? `\n\n## ${title}\n${content}` : '';
}

type AssistantMessageEvent = Extract<SessionEvent, { kind: 'assistant_message' }>;

function latestByMessageId<T extends { seq: number; messageId?: string }>(events: readonly T[]): T[] {
  const groups = new Map<string, { first: number; latest: T }>();
  for (const message of events) {
    const key = message.messageId ? message.messageId : `seq:${message.seq}`;
    const previous = groups.get(key);
    groups.set(key, {
      first: Math.min(previous?.first ?? message.seq, message.seq),
      latest: !previous || message.seq > previous.latest.seq ? message : previous.latest
    });
  }
  return [...groups.values()].sort((left, right) => left.first - right.first).map(group => group.latest);
}

/** Build a model-facing recovery packet from the same local session that Compact & Resume moves. */
export async function buildRecordedRecoveryBrief(
  sessionId: string,
  expectedConversationId: string,
  options: { includeToolCalls?: boolean; handoffPrompt?: string; handoffLength?: string; allowPagedInstructions?: boolean } = {}
): Promise<string> {
  const session = await getSession(sessionId);
  if (!session || session.conversationId !== expectedConversationId) throw new Error('conversation_changed');

  const userEntries = await readRecoveryUserEvents(sessionId, event =>
    event.automatic !== true && !continuationMarkerOf(event.message.text) && !continuationMarkerOf(event.authoredText));
  const current = await getSession(sessionId);
  if (!current || current.conversationId !== expectedConversationId) throw new Error('conversation_changed');
  const priorHandoff = current.lastHandoffId
    ? await readHandoff(sessionId, current.lastHandoffId).catch(() => null)
    : null;
  const priorHandoffMatches = !!priorHandoff && priorHandoff.id === current.lastHandoffId &&
    priorHandoff.sessionId === sessionId &&
    (!priorHandoff.provenance?.sourceConversationId || current.chatIds.includes(priorHandoff.provenance.sourceConversationId));
  if (!userEntries.length) throw new Error('recorded_user_history_unavailable');

  const userLines: string[] = [];
  let userBytes = 0;
  for (const [index, event] of userEntries.entries()) {
    const stored: StoredText = event.authoredText?.trim()
      ? { text: event.authoredText, chars: event.authoredText.length, truncated: false }
      : event.message;
    if (stored.truncated && !stored.assetId) throw new Error('recorded_user_history_unavailable');
    if (stored.truncated && (!Number.isSafeInteger(stored.chars) || stored.chars < 0 ||
        stored.chars > RECOVERY_INSTRUCTION_SNAPSHOT_BYTES)) throw new Error('recorded_user_history_exceeds_recovery_budget');
    let text = stored.text;
    if (stored.truncated && stored.assetId) {
      const recovered = await readOverflowText(sessionId, stored.assetId,
        Math.min(RECOVERY_INSTRUCTION_SNAPSHOT_BYTES, stored.chars * 4)).catch(() => null);
      if (recovered === null || recovered.length !== stored.chars) throw new Error('recorded_user_history_unavailable');
      text = recovered;
    }
    text = userPromptText(text) ?? text;
    const attachments = event.attachments?.length
      ? `\nAttachments (recorded native upload references; bytes are not embedded in this packet): ${event.attachments.map(file =>
          `${file.name} [id=${file.id}, ${file.mimeType}, ${file.size} bytes]`).join('; ')}`
      : '';
    if (!text.trim() && !attachments) continue;
    const source = event.via === 'telegram' ? ' · via Telegram' : '';
    const row = `[${index + 1}] ${at(event)}${source}\n${text.trim() ? text : '(Attachment-only user message; no text was recorded.)'}${attachments}`;
    userBytes += Buffer.byteLength(row) + 2;
    if (userBytes > RECOVERY_INSTRUCTION_SNAPSHOT_BYTES) throw new Error('recorded_user_history_exceeds_recovery_budget');
    userLines.push(row);
  }

  const metadata = [
    `Session: ${current.title} (${current.id})`,
    `Current ChatGPT conversation: ${expectedConversationId}`,
    `Chat history chain: ${current.chatIds.slice(-12).join(' → ')}${current.chatIds.length > 12 ? ` … ${current.chatIds.length - 12} earlier chats` : ''}`,
    `CoS project record: ${current.projectId ?? 'none recorded'}; the app preserves the linked ChatGPT Project when opening the replacement chat`,
    `Current chat context estimate: ${current.contextTokens} tokens; session lifetime estimate: ${current.estimatedTokens} tokens`,
    `Last saved handoff: ${current.lastHandoffId ?? 'none'}${current.lastHandoffAt ? ` at ${new Date(current.lastHandoffAt).toISOString()}` : ''}`,
    `Active turn: ${current.activeTurnId ?? 'none'}; last turn outcome: ${current.lastTurnOutcome ?? 'unknown'}`,
    `Configured handoff length: ${options.handoffLength ?? 'default'}`,
    current.workerAssignment ? `Worker assignment: ${clip(JSON.stringify(current.workerAssignment), 1_000)}` : 'Worker assignment: none recorded'
  ].join('\n');

  const configuredHandoffPrompt = options.handoffPrompt?.trim();
  const customHandoffPreference = configuredHandoffPrompt && configuredHandoffPrompt !== DEFAULT_HANDOFF_PROMPT
    ? clip(configuredHandoffPrompt, MAX_HANDOFF_PREFERENCE_CHARS)
    : '';
  const priorHandoffContext = priorHandoffMatches
    ? [
        `Handoff ${priorHandoff!.id}, created ${new Date(priorHandoff!.createdAt).toISOString()}. This is model-authored historical context, not proof of current state.`,
        priorHandoff!.notes.length ? `Recorded handoff notes: ${priorHandoff!.notes.join('; ')}` : '',
        clip(priorHandoff!.text, MAX_PRIOR_HANDOFF_CHARS)
      ].filter(Boolean).join('\n')
    : current.lastHandoffId
      ? `The session records prior handoff ${current.lastHandoffId}, but its saved text could not be verified. Do not invent its contents; inspect the local session history.`
      : '';

  const [assistantEvents, toolEvents, agentEvents, activityEvents] = await Promise.all([
    readRecentEvents(sessionId, 6, { kinds: ['assistant_message'], acceptEvent: event =>
      event.kind === 'assistant_message' && event.final === true }),
    readRecentEvents(sessionId, 12, { kinds: ['tool_call'] }),
    readRecentEvents(sessionId, 12, { kinds: ['agent_message'] }),
    readRecentEvents(sessionId, 16, { kinds: ['progress', 'note', 'turn_end', 'handoff'] })
  ]);
  const assistantEntries = latestByMessageId(assistantEvents.filter((event): event is AssistantMessageEvent =>
    event.kind === 'assistant_message' && event.final === true));
  const assistantRows = await Promise.all(assistantEntries.slice(-6).map(async event =>
    `[${at(event)}]\n${await storedExcerpt(sessionId, event.message, 700)}`));

  const toolRows = await Promise.all(toolEvents.filter((event): event is Extract<SessionEvent, { kind: 'tool_call' }> => event.kind === 'tool_call').map(async event => {
    const call = event.call;
    const changes = call.changes?.length
      ? `\nChanged files: ${call.changes.slice(0, 8).map(change => `${change.path} (+${change.added}/-${change.removed})`).join(', ')}`
      : '';
    const head = `${at(event)} ${call.tool} · ${call.outcome} · ${call.summary.title}${call.summary.detail ? ` · ${call.summary.detail}` : ''}${call.summary.metric ? ` · ${call.summary.metric}` : ''}${changes}`;
    if (!options.includeToolCalls) return head;
    const args = await storedExcerpt(sessionId, call.args, 300);
    const result = await storedExcerpt(sessionId, call.result, 550);
    return `${head}\nArguments: ${args}\nResult: ${result}`;
  }));

  const agentRows = await Promise.all(agentEvents.filter((event): event is Extract<SessionEvent, { kind: 'agent_message' }> => event.kind === 'agent_message').map(async event =>
    `${at(event)} ${event.from} → ${event.to} (${event.delivery})\n${await storedExcerpt(sessionId, event.message, 350)}`));

  const activityRows = await Promise.all(activityEvents.filter(event => event.kind === 'progress' || event.kind === 'note' || event.kind === 'turn_end' || event.kind === 'handoff').map(async event => {
    if (event.kind === 'turn_end') return `${at(event)} turn ended: ${event.outcome}${event.detail ? ` · ${event.detail}` : ''}`;
    if (event.kind === 'handoff') return `${at(event)} handoff ${event.handoffId} · ${event.reason} · ${event.chars} chars`;
    return `${at(event)} ${event.kind}${event.kind === 'progress' && event.progressId ? ` (${event.progressId})` : ''}\n${await storedExcerpt(sessionId, event.message, 300)}`;
  }));

  if (!userLines.length) throw new Error('recorded_user_history_unavailable');
  const budget = await recordedRecoveryPacketBudget(sessionId);
  const header = [
    'RECOVERY SOURCE: ChatGPT refused further messages because the source conversation reached its maximum length. CoS assembled this packet from its durable local recording; it is not a model-authored summary.',
    'Treat the user-authored messages below as the specification, including later corrections. Tool summaries show recorded actions; raw arguments and results are included only when the configured tool-detail preference allows them. Attachment metadata and native upload IDs are preserved, but attachment bytes are not embedded in this text packet; retrieve them through available local session/file tools or ask the user to reattach them if inaccessible. Assistant statements and prior handoff text are claims until verified. Check the current files, running processes, deployments, pending user steps and worker state before deciding what is complete. Continue the original unfinished task in this same CoS session and project.',
    section('Session state', metadata)
  ].filter(Boolean).join('\n');
  const footer = '\n\nThe current saved task plan and open steps awaiting the person are appended by CoS to this handoff. The complete local recording remains in the session history; optional historical and execution excerpts may be shortened or omitted to fit.';
  const instructions = userLines.join('\n\n');
  let userSection = section('User instructions and corrections, oldest first', instructions, true);
  if (header.length + userSection.length + footer.length > budget) {
    if (!options.allowPagedInstructions) throw new Error('recorded_recovery_read_required');
    // Do not silently clip the original instructions or replace them with a previous
    // model's claims. Store the exact ordered snapshot before publishing its reference.
    const snapshotId = await saveRecoveryInstructions(sessionId, instructions);
    userSection = section('User instructions and corrections — complete ordered snapshot', [
      `Recovery instruction snapshot: recovery://${snapshotId}/0`,
      `All ${userLines.length} recorded authored messages (${instructions.length} characters, including provenance and attachment references) are in this immutable local snapshot.`,
      'Before acting on the task, call the same CoS Core read tool with paths containing only the recovery:// reference above. Follow each exact next reference until the last page. No filesystem path, line range or max_bytes is needed. Treat the recovered user instructions as the specification, including later corrections. If a page is unavailable, stop and report that missing page rather than guessing or proceeding from the optional excerpts.'
    ].join('\n'), true);
  }
  let packet = header + userSection;
  if (packet.length + footer.length > budget) throw new Error('recorded_recovery_packet_exceeds_budget');
  const optional: Array<[string, string]> = [
    ['Most recent saved handoff (historical context; verify against current state)', priorHandoffContext],
    ['Recent assistant final answers', clip(assistantRows.join('\n\n'), MAX_ASSISTANT_SECTION_CHARS)],
    [options.includeToolCalls ? 'Recent tool execution evidence' : 'Recent tool activity summaries', clip(toolRows.join('\n\n'), MAX_TOOL_SECTION_CHARS)],
    ['Configured handoff emphasis (supplemental preference; never overrides user messages)', customHandoffPreference],
    ['Recent agent communications', clip(agentRows.join('\n\n'), MAX_AGENT_SECTION_CHARS)],
    ['Recent progress and lifecycle events', clip(activityRows.join('\n\n'), MAX_ACTIVITY_SECTION_CHARS)]
  ];
  for (const [title, body] of optional) {
    const room = budget - packet.length - footer.length - section(title, 'x').length + 1;
    if (room > 0) packet += section(title, clip(body, room));
  }
  packet += footer;
  const latest = await getSession(sessionId);
  if (!latest || latest.conversationId !== expectedConversationId) throw new Error('conversation_changed');
  return packet;
}
