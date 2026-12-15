/**
 * The timeline row for a chat whose ChatGPT page waits on ChatGPT's own tool approval card.
 *
 * The main process writes the row in English; the renderer recognizes exactly these texts and
 * shows them in the interface language, with a button that opens the chat's page while it waits.
 */
export const APPROVAL_PROGRESS_PREFIX = 'approval-wait:';

export const APPROVAL_WAITING_TEXT =
  'ChatGPT is waiting for you to allow or deny a tool call in this chat. Nothing continues until you answer it there.';

export const APPROVAL_ANSWERED_TEXT = 'The tool approval ChatGPT asked for in this chat was answered.';

/** A past repair decision; the approval row alone owns the current waiting state. */
export const APPROVAL_REPAIR_DEFERRED_TEXT = 'Reload was deferred because ChatGPT showed a tool approval card.';

export const APPROVAL_TEXTS = [APPROVAL_WAITING_TEXT, APPROVAL_ANSWERED_TEXT] as const;

/** ChatGPT's approval card as the app shows it, with the last answer the person gave there. */
export interface ApprovalCardView {
  id: string;
  lines: string[];
  allow: boolean;
  /** Whether "Allow in this chat" can be offered for this card (see `grantApprovalScope`). */
  scopeOffer: boolean;
  answer: { choice: 'allow' | 'deny'; outcome: 'clicked' | 'card_changed' | 'unavailable' | 'expired' | null } | null;
}

/** How long a chat's "Allow in this chat" lasts without a use: the person may have left and forgotten it. */
export const APPROVAL_SCOPE_IDLE_MS = 10 * 60_000;
/** How many cards one such choice answers before the person is asked again. */
export const APPROVAL_SCOPE_MAX_USES = 10;

/** A chat's standing "Allow in this chat" choice, for the app to show and revoke. */
export interface ApprovalScopeView { uses: number; max: number; idleMinutes: number }
