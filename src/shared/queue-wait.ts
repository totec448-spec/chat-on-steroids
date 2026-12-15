/**
 * Why a queued message is not on its way yet. A closed list: the outbox names one of these for every
 * hold it can see, the queue row says the visible ones in words, and the log lines of the same
 * decision carry the same code, so a line in the log and a row on the screen are the same fact.
 *
 * Naming a reason never changes when anything is sent; the gates that decide that stay where they are.
 */
export const QUEUE_WAIT_REASONS = [
  /** The row is no longer waiting in the queue (sent, cancelled, failed). */
  'not-queued',
  /** The row cannot be handed to a browser page at all right now. */
  'not-offerable',
  /** A scheduled or delayed message whose time has not come. */
  'not-due',
  /** The person's send check holds it. */
  'send-check',
  /** An earlier message of the same chat goes first, or is still being sent. */
  'earlier-message',
  /** ChatGPT's turn, or a tool call of the chat, is still running. */
  'turn-running',
  /** It goes out with the next tool result instead of through the page. */
  'tool-result',
  /** An automatic Continue is still being prepared, or its turn moved on. */
  'recovery',
  /** A person's own message that the page rejected as busy; the app tries it again when the wait is over. */
  'busy-retry',
  /** The chat has no ChatGPT conversation yet, or it cannot be looked up. */
  'chat-unresolved',
  /** The chat's browser tab was closed. */
  'tab-closed',
  /** The chat is blocked. */
  'chat-blocked',
  /** The chat is being restored from ChatGPT's archive. */
  'chat-restoring',
  /** The chat's local setup failed; the row shows that error itself. */
  'setup-failed',
  /** "Chats working at once" or ChatGPT's pause holds the automatic send. */
  'slot'
] as const;
export type QueueWaitReason = typeof QUEUE_WAIT_REASONS[number];

/** The reasons the queue row says in words. The others have their own line, or are not a wait. */
const VISIBLE: ReadonlySet<QueueWaitReason> = new Set<QueueWaitReason>([
  'earlier-message', 'turn-running', 'tool-result', 'recovery', 'busy-retry', 'chat-unresolved', 'tab-closed', 'chat-blocked', 'chat-restoring'
]);
export function visibleQueueWait(reason: QueueWaitReason | null | undefined): QueueWaitReason | undefined {
  return reason && VISIBLE.has(reason) ? reason : undefined;
}

/** One wording for the code in a log line: `[turn-running] its chat's turn is still running`. */
export function queueWaitLogText(reason: QueueWaitReason, text: string): string {
  return `[${reason}] ${text}`;
}
