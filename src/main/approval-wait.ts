/**
 * Chats whose ChatGPT page shows ChatGPT's own tool approval card.
 *
 * Found by the VM stress test on 2026-10-06: a Loop ran ten clean turns, then ChatGPT asked
 * "Allow ChatGPT to use Chat On Steroids Core?" before an `echo` and flagged it as suspicious.
 * Only a person can answer that card. No call reached the app, silence recovery found nothing it
 * could repair, and the chat stood still with nobody told.
 *
 * The page reports the card on every activity poll. While it stands, this module says so once
 * in the chat's timeline, sends one desktop notice after a short grace (a person already looking
 * at the card answers it first), and holds recovery: a reload or a Continue cannot answer the
 * card and could lose it. The app never answers the card itself; that consent is the user's.
 *
 * Since 2.1.38 the person can answer it in the app (the maintainer's request, 2026-10-14): the page
 * reports the card's words, an id for that exact card and whether ChatGPT lets Allow once be pressed.
 * A click in the app files one answer for that card id, which the same page's next poll carries
 * back; the page presses the button only if the card it shows is still that card. A replaced card,
 * a second click or an answer nobody took within `APPROVAL_ANSWER_MS` sends nothing.
 *
 * The one exception to "the app never answers" is the chat scope (#2393): the person clicks
 * "Allow in this chat" on a card, and from then on an identical card in that chat is answered Allow
 * once for them. See `grantApprovalScope` for exactly what that covers and when it ends.
 */
import { randomUUID } from 'node:crypto';
import { APPROVAL_ANSWERED_TEXT, APPROVAL_SCOPE_IDLE_MS, APPROVAL_SCOPE_MAX_USES, APPROVAL_PROGRESS_PREFIX, APPROVAL_WAITING_TEXT, type ApprovalCardView, type ApprovalScopeView } from '../shared/approval-wait.js';

/** Hidden idle tabs poll every 30 s; two missed polls end the episode. */
export const APPROVAL_FRESH_MS = 75_000;
/** Time for a person looking at the card to answer it before a desktop notice interrupts them. */
export const APPROVAL_NOTICE_GRACE_MS = 30_000;
/** How long an answer waits for the card's page to take it; a visible card's page polls every 2 s. */
export const APPROVAL_ANSWER_MS = 30_000;
/**
 * ChatGPT sometimes redraws the card: gone for a poll, then back with the same words (VM,
 * 2026-10-20: 1.2 s). Back within this long, it is the same request, not an answer and a new one.
 */
export const APPROVAL_GONE_MS = 4_000;

export { APPROVAL_SCOPE_IDLE_MS, APPROVAL_SCOPE_MAX_USES };
/** The page keeps 8 lines of 300 characters; a card that reached either limit may have been cut. */
const SCOPE_MAX_LINES = 7;
const SCOPE_MAX_LINE = 299;

/** What the page reports about the card it shows. */
export interface ApprovalCardFacts {
  id: string; lines: string[]; allow: boolean;
  /** The card hides part of its request behind a button, or a line changed when the page normalized its whitespace (older pages omit this, which counts as hidden). */
  more?: boolean;
}
export type ApprovalChoice = 'allow' | 'deny';
export type ApprovalOutcome = 'clicked' | 'card_changed' | 'unavailable' | 'expired';
interface ApprovalAnswer { token: string; cardId: string; choice: ApprovalChoice; at: number; outcome: ApprovalOutcome | null }

export interface ApprovalWaitDeps {
  record(sessionId: string, progressId: string, text: string, anchor?: { seq: number; time: number }): Promise<{ seq: number; time: number } | null>;
  notify(sessionId: string): void;
  log(message: string): void;
  /** A chat started or stopped waiting, so the session list's `approval` changed. */
  changed?(): void;
  /**
   * The session's latest approval row if it still says waiting: one an earlier app run wrote and
   * never rewrote. A new wait takes it over instead of adding a row after every restart.
   */
  previous?(sessionId: string): Promise<{ progressId: string; anchor: { seq: number; time: number } } | null>;
}

interface Wait {
  since: number;
  seenAt: number;
  noticed: boolean;
  progressId: string;
  sessionId: string | null;
  row: Promise<{ seq: number; time: number } | null> | null;
  card: ApprovalCardFacts | null;
  answer: ApprovalAnswer | null;
  /** Fires when no poll has refreshed the wait for `APPROVAL_FRESH_MS`: nothing else would say so. */
  stale: NodeJS.Timeout | null;
}

const waits = new Map<string, Wait>();
/**
 * Chat scopes by conversation id, in memory only: a restart, a new chat or a reset starts with none.
 * A scope holds the exact words of the card the person chose it on, never a tool, plugin or folder.
 */
interface ScopeGrant {
  lines: string[]; since: number; lastUsed: number; uses: number;
  /**
   * Every card id this scope has decided on, the card it was chosen on included, for the scope's whole
   * life. Two tabs of one chat can report cards as A, B, A; a redrawn A must neither be answered nor
   * count a second use.
   */
  decided: Set<string>;
}
const grants = new Map<string, ScopeGrant>();
/** The episode a page last reported answered, kept for `APPROVAL_GONE_MS` in case the card was only redrawn. */
const answered = new Map<string, { wait: Wait; at: number; anchor: { seq: number; time: number } | null }>();

function sameWords(a: ApprovalCardFacts | null, b: ApprovalCardFacts | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.lines.length === b.lines.length && a.lines.every((line, index) => line === b.lines[index]);
}

/** Whether this chat's page said, recently enough to still be true, that the card is waiting. */
export function approvalCardWaiting(conversationId: string, now = Date.now()): boolean {
  const wait = waits.get(conversationId);
  return !!wait && now - wait.seenAt < APPROVAL_FRESH_MS;
}

/** Every chat `approvalCardWaiting` holds true for; the session list carries it as `approval`. */
export function approvalWaitingChats(now = Date.now()): string[] {
  return [...waits.keys()].filter(conversationId => approvalCardWaiting(conversationId, now));
}

/**
 * One activity poll's word on the card. `sessionId` is the recorded session of this chat, if any:
 * the row and the notice need one, the recovery hold does not.
 */
export async function noteApprovalCard(
  conversationId: string,
  waiting: boolean,
  sessionId: string | null,
  deps: ApprovalWaitDeps,
  now = Date.now(),
  card?: ApprovalCardFacts | null
): Promise<void> {
  let wait = waits.get(conversationId);
  if (wait && (!waiting || now - wait.seenAt >= APPROVAL_FRESH_MS)) {
    waits.delete(conversationId);
    if (wait.stale) clearTimeout(wait.stale);
    deps.log(`bridge: ${conversationId} no longer shows ChatGPT's tool approval card`);
    try { deps.changed?.(); } catch { /* The list is reread on the next push. */ }
    // Only an answer seen on the page itself rewrites the row; a page that stopped reporting
    // says nothing about the card.
    const anchor = waiting ? null : await wait.row;
    if (anchor && wait.sessionId) await deps.record(wait.sessionId, wait.progressId, APPROVAL_ANSWERED_TEXT, anchor).catch(() => null);
    if (!waiting) {
      for (const [id, entry] of answered) if (now - entry.at >= APPROVAL_GONE_MS) answered.delete(id);
      answered.set(conversationId, { wait, at: now, anchor });
    }
    wait = undefined;
  }
  if (!waiting) return;
  const before = answered.get(conversationId);
  answered.delete(conversationId);
  if (!wait && before && now - before.at < APPROVAL_GONE_MS && sameWords(before.wait.card, card) && !waits.has(conversationId)) {
    // Only redrawn: the same episode goes on, its row says waiting again and no second notice comes.
    wait = before.wait;
    wait.seenAt = now;
    waits.set(conversationId, wait);
    deps.log(`bridge: ${conversationId} shows the same tool approval card again; it was redrawn, not answered`);
    try { deps.changed?.(); } catch { /* The list is reread on the next push. */ }
    if (before.anchor && wait.sessionId) await deps.record(wait.sessionId, wait.progressId, APPROVAL_WAITING_TEXT, before.anchor).catch(() => null);
  }
  if (!wait) {
    wait = { since: now, seenAt: now, noticed: false, progressId: `${APPROVAL_PROGRESS_PREFIX}${conversationId}:${now}`, sessionId: null, row: null, card: null, answer: null, stale: null };
    waits.set(conversationId, wait);
    deps.log(`bridge: ${conversationId} waits for the user to answer ChatGPT's tool approval card`);
    try { deps.changed?.(); } catch { /* The list is reread on the next push. */ }
  }
  wait.seenAt = now;
  if (deps.changed) {
    // A page that stops reporting ends the wait with no poll left to say so.
    const current = wait;
    if (current.stale) clearTimeout(current.stale);
    const arm = (delay: number): void => {
      current.stale = setTimeout(() => {
        current.stale = null;
        if (waits.get(conversationId) !== current) return;
        // A timer may fire a moment early. Pushed then, the list would still say waiting, and
        // nothing would push again: wait out what is left of the freshness window first.
        const left = current.seenAt + APPROVAL_FRESH_MS - Date.now();
        if (left > 0) { arm(left); return; }
        try { deps.changed?.(); } catch { /* as above */ }
      }, delay);
      current.stale.unref?.();
    };
    arm(APPROVAL_FRESH_MS);
  }
  if (card) {
    // Another card replaces this one: an answer filed for the old card must never reach it.
    if (wait.card && wait.card.id !== card.id) wait.answer = null;
    wait.card = card;
    answerByScope(conversationId, wait, card, now, deps.log);
  }
  if (sessionId && !wait.sessionId) {
    wait.sessionId = sessionId;
    const current = wait;
    const own = `${APPROVAL_PROGRESS_PREFIX}${conversationId}:`;
    current.row = (async () => {
      // Only this chat's row: after Compact & Resume the session's earlier rows belong to the chat it left.
      const earlier = deps.previous ? await deps.previous(sessionId).catch(() => null) : null;
      if (earlier?.progressId.startsWith(own)) {
        current.progressId = earlier.progressId;
        return earlier.anchor;
      }
      return deps.record(sessionId, current.progressId, APPROVAL_WAITING_TEXT).catch(() => null);
    })();
    await current.row;
  }
  if (wait.sessionId && !wait.noticed && now - wait.since >= APPROVAL_NOTICE_GRACE_MS) {
    wait.noticed = true;
    try { deps.notify(wait.sessionId); } catch { /* The row still says it. */ }
  }
}

/** The card a person can answer in the app, with the last answer filed for it. */
export function approvalCardView(conversationId: string, now = Date.now()): ApprovalCardView | null {
  const wait = waits.get(conversationId);
  if (!wait?.card || now - wait.seenAt >= APPROVAL_FRESH_MS) return null;
  expire(wait, now);
  return { id: wait.card.id, lines: [...wait.card.lines], allow: wait.card.allow, scopeOffer: scopeOffered(wait.card),
    answer: wait.answer ? { choice: wait.answer.choice, outcome: wait.answer.outcome } : null };
}

/**
 * A card can be allowed for its chat only when the app holds its whole request: ChatGPT lets Allow
 * once be pressed, nothing sits behind a Details button, and the words were not cut by the page's
 * limits. The exact words then stand for the exact request the person saw.
 */
function scopeOffered(card: ApprovalCardFacts): boolean {
  return card.allow && card.more === false && card.lines.length >= 1 && card.lines.length <= SCOPE_MAX_LINES &&
    card.lines.every(line => line.length <= SCOPE_MAX_LINE);
}

/** The chat's scope if it still stands; one that went idle is dropped here, with its log line. */
function liveGrant(conversationId: string, now: number, log?: (message: string) => void): ScopeGrant | null {
  const grant = grants.get(conversationId);
  if (!grant) return null;
  if (now - grant.lastUsed >= APPROVAL_SCOPE_IDLE_MS) {
    grants.delete(conversationId);
    log?.(`approval card: the chat scope for ${conversationId} ended after ${Math.round(APPROVAL_SCOPE_IDLE_MS / 60_000)} idle minutes (${grant.uses} used); the next card asks`);
    return null;
  }
  return grant;
}

/** The chat scope's state for the app to show and revoke; null when the chat has none. */
export function approvalScopeFor(conversationId: string, now = Date.now(), log?: (message: string) => void): ApprovalScopeView | null {
  const grant = liveGrant(conversationId, now, log);
  return grant ? { uses: grant.uses, max: APPROVAL_SCOPE_MAX_USES, idleMinutes: Math.round(APPROVAL_SCOPE_IDLE_MS / 60_000) } : null;
}

/**
 * The person's click on "Allow in this chat": Allow once for this exact card, and the same for later
 * cards of this chat whose words are identical, up to `APPROVAL_SCOPE_MAX_USES` times, until
 * `revokeApprovalScope`, `APPROVAL_SCOPE_IDLE_MS` without a use, or the app closes. Another chat, other
 * words, a card that hides details or that ChatGPT disabled Allow on is never covered. Deny is never
 * answered for the person.
 */
export function grantApprovalScope(conversationId: string, cardId: string, now: number, log: (message: string) => void):
  { ok: true; token: string } | { ok: false; error: 'no_card' | 'card_changed' | 'allow_unavailable' | 'answer_pending' | 'bad_choice' | 'scope_unavailable' } {
  const result = tryGrantApprovalScope(conversationId, cardId, now, log);
  if (!result.ok) log(`approval card: the chat scope was refused for ${conversationId} (${result.error}); nothing was pressed`);
  return result;
}

function tryGrantApprovalScope(conversationId: string, cardId: string, now: number, log: (message: string) => void):
  { ok: true; token: string } | { ok: false; error: 'no_card' | 'card_changed' | 'allow_unavailable' | 'answer_pending' | 'bad_choice' | 'scope_unavailable' } {
  const wait = waits.get(conversationId);
  if (!wait?.card || now - wait.seenAt >= APPROVAL_FRESH_MS) return { ok: false, error: 'no_card' };
  if (wait.card.id !== cardId) return { ok: false, error: 'card_changed' };
  if (!scopeOffered(wait.card)) return { ok: false, error: 'scope_unavailable' };
  const answered = requestApprovalAnswer(conversationId, cardId, 'allow', now);
  if (!answered.ok) return answered;
  grants.set(conversationId, { lines: [...wait.card.lines], since: now, lastUsed: now, uses: 0, decided: new Set([cardId]) });
  log(`approval card: the user allowed identical requests in chat ${conversationId} (up to ${APPROVAL_SCOPE_MAX_USES}, ended by revoke, ${Math.round(APPROVAL_SCOPE_IDLE_MS / 60_000)} idle minutes or a restart)`);
  return answered;
}

/** One click ends the chat's scope. */
export function revokeApprovalScope(conversationId: string, log: (message: string) => void): boolean {
  const grant = grants.get(conversationId);
  if (!grant) return false;
  grants.delete(conversationId);
  log(`approval card: the user revoked the chat scope for ${conversationId} (${grant.uses} used); the next card asks`);
  return true;
}

/** A standing scope answers a new card with exactly the words it was chosen on; any other card asks the person. */
function answerByScope(conversationId: string, wait: Wait, card: ApprovalCardFacts, now: number, log: (message: string) => void): void {
  if (wait.answer) return;
  const grant = liveGrant(conversationId, now, log);
  if (!grant || grant.decided.has(card.id)) return;
  grant.decided.add(card.id);
  const same = scopeOffered(card) && card.lines.length === grant.lines.length && card.lines.every((line, index) => line === grant.lines[index]);
  if (!same) {
    log(`approval card: the chat scope for ${conversationId} does not cover this card (other words, or it hides details); it asks the user`);
    return;
  }
  grant.uses += 1;
  grant.lastUsed = now;
  wait.answer = { token: randomUUID(), cardId: card.id, choice: 'allow', at: now, outcome: null };
  log(`approval card: allowed it by the chat scope the user chose for chat ${conversationId} (use ${grant.uses} of ${APPROVAL_SCOPE_MAX_USES})`);
  if (grant.uses >= APPROVAL_SCOPE_MAX_USES) {
    grants.delete(conversationId);
    log(`approval card: the chat scope for ${conversationId} ended after ${grant.uses} used; the next card asks`);
  }
}

/** A person's click in the app: one answer for exactly the card they were shown. */
export function requestApprovalAnswer(conversationId: string, cardId: string, choice: ApprovalChoice, now = Date.now()):
  { ok: true; token: string } | { ok: false; error: 'no_card' | 'card_changed' | 'allow_unavailable' | 'answer_pending' | 'bad_choice' } {
  if (choice !== 'allow' && choice !== 'deny') return { ok: false, error: 'bad_choice' };
  const wait = waits.get(conversationId);
  if (!wait?.card || now - wait.seenAt >= APPROVAL_FRESH_MS) return { ok: false, error: 'no_card' };
  if (wait.card.id !== cardId) return { ok: false, error: 'card_changed' };
  if (choice === 'allow' && !wait.card.allow) return { ok: false, error: 'allow_unavailable' };
  expire(wait, now);
  if (wait.answer && wait.answer.outcome === null) return { ok: false, error: 'answer_pending' };
  wait.answer = { token: randomUUID(), cardId, choice, at: now, outcome: null };
  return { ok: true, token: wait.answer.token };
}

/** The answer this chat's page should carry out on its next poll, if one is waiting. */
export function approvalAnswerFor(conversationId: string, now = Date.now()): { token: string; cardId: string; choice: ApprovalChoice } | null {
  const wait = waits.get(conversationId);
  if (!wait?.answer) return null;
  expire(wait, now);
  const answer = wait.answer;
  return answer && answer.outcome === null ? { token: answer.token, cardId: answer.cardId, choice: answer.choice } : null;
}

/** The page's report on an answer it was given: pressed, or why not. Unknown tokens are ignored. */
export function settleApprovalAnswer(conversationId: string, token: string, outcome: Exclude<ApprovalOutcome, 'expired'>): boolean {
  const answer = waits.get(conversationId)?.answer;
  if (!answer || answer.token !== token || answer.outcome !== null) return false;
  answer.outcome = outcome;
  return true;
}

/** The page's card report from its activity poll; anything malformed is no card at all. */
export function parseApprovalCard(raw: string | null): ApprovalCardFacts | null {
  if (!raw || raw.length > 8_000) return null;
  try {
    const value = JSON.parse(raw) as Partial<ApprovalCardFacts>;
    if (typeof value?.id !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(value.id) || typeof value.allow !== 'boolean' || !Array.isArray(value.lines)) return null;
    // A line that reached the page's 300-character cap may have lost its end, and the trim below can
    // hide that (299 characters, a space, then the cut part); such a card counts as hiding detail.
    let cut = false;
    const lines = value.lines.filter((line): line is string => typeof line === 'string')
      .map(line => {
        // Whitespace inside a line can be part of a command (`a  b.txt` is not `a b.txt`); collapsing it
        // below would make different requests equal, so such a card counts as not fully shown.
        if (/[^\S ]| {2}/.test(line.trim())) cut = true;
        const text = line.replace(/\s+/g, ' ').replace(/^ /, '');
        if (text.length >= 300) cut = true;
        return text.slice(0, 300).trim();
      }).filter(Boolean).slice(0, 8);
    return { id: value.id, lines, allow: value.allow, more: cut || value.more === true ? true : value.more === false ? false : undefined };
  } catch { return null; }
}

/** The page's report on an answer it was given, from its activity poll. */
export function parseApprovalResult(raw: string | null): { token: string; outcome: Exclude<ApprovalOutcome, 'expired'> } | null {
  if (!raw || raw.length > 500) return null;
  try {
    const value = JSON.parse(raw) as { token?: unknown; outcome?: unknown };
    if (typeof value?.token !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(value.token)) return null;
    return value.outcome === 'clicked' || value.outcome === 'card_changed' || value.outcome === 'unavailable'
      ? { token: value.token, outcome: value.outcome } : null;
  } catch { return null; }
}

function expire(wait: Wait, now: number): void {
  if (wait.answer && wait.answer.outcome === null && now - wait.answer.at >= APPROVAL_ANSWER_MS) wait.answer.outcome = 'expired';
}

export function resetApprovalWaits(): void {
  for (const wait of waits.values()) if (wait.stale) clearTimeout(wait.stale);
  waits.clear();
  answered.clear();
  grants.clear();
}
