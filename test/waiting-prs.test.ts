import { expect, it } from 'vitest';
// @ts-expect-error The helper is a plain Node script without type declarations.
import { decide as decideAction } from '../scripts/waiting-prs.mjs';

type Event = { at: string; by: 'author' | 'maintainer' | 'checks' | 'reminder' | 'draftReminder' };
const decide = decideAction as (events: Event[], now: number) => 'remind' | 'close' | null;
const day = (n: number) => new Date(Date.UTC(2026, 9, 1) + n * 86_400_000).toISOString();
const at = (n: number) => Date.parse(day(n));

it('reminds once after three quiet days since a review, and closes three days after the reminder', () => {
  const events: Event[] = [{ at: day(0), by: 'author' }, { at: day(1), by: 'maintainer' }];
  expect(decide(events, at(3.9))).toBeNull();
  expect(decide(events, at(4))).toBe('remind');
  events.push({ at: day(4), by: 'reminder' });
  expect(decide(events, at(6.9))).toBeNull();
  expect(decide(events, at(7))).toBe('close');
});

it('treats failed checks like a review, and any push or reply from the author as an answer', () => {
  expect(decide([{ at: day(0), by: 'author' }, { at: day(0.5), by: 'checks' }], at(3.4))).toBeNull();
  expect(decide([{ at: day(0), by: 'author' }, { at: day(0.5), by: 'checks' }], at(3.5))).toBe('remind');
  const answered: Event[] = [{ at: day(0), by: 'author' }, { at: day(1), by: 'maintainer' }, { at: day(11), by: 'reminder' }, { at: day(12), by: 'author' }];
  expect(decide(answered, at(30))).toBeNull();
});

it('leaves a PR alone that nobody has asked anything of', () => {
  expect(decide([{ at: day(0), by: 'author' }], at(60))).toBeNull();
});

it('starts over when a maintainer asks again after the reminder', () => {
  const events: Event[] = [{ at: day(0), by: 'author' }, { at: day(1), by: 'maintainer' }, { at: day(11), by: 'reminder' },
    { at: day(12), by: 'author' }, { at: day(13), by: 'maintainer' }];
  expect(decide(events, at(15.9))).toBeNull();
  expect(decide(events, at(16))).toBe('remind');
});

// A red PR the not-ready bot turned into a draft still waits on its author; other drafts do not.
// @ts-expect-error The script is plain Node without type declarations.
import { watched as isWatched } from '../scripts/waiting-prs.mjs';
const watched = isWatched as (pr: { draft: boolean; author_association: string; user: { type: string }; labels?: Array<{ name: string }> }) => boolean;

it('watches drafts the not-ready bot made, and still skips other drafts, maintainers and bots', () => {
  const pr = { draft: false, author_association: 'CONTRIBUTOR', user: { type: 'User' }, labels: [] as Array<{ name: string }> };
  expect(watched(pr)).toBe(true);
  expect(watched({ ...pr, draft: true })).toBe(false);
  expect(watched({ ...pr, draft: true, labels: [{ name: 'not-ready' }] })).toBe(true);
  expect(watched({ ...pr, author_association: 'OWNER' })).toBe(false);
  expect(watched({ ...pr, user: { type: 'Bot' } })).toBe(false);
});

// A plain contributor draft nobody has touched for two weeks: one reminder, closed a week later. Only the author's own
// activity counts; a maintainer's comment on a draft does not keep it alive.
// @ts-expect-error The script is plain Node without type declarations.
import { decideQuiet as decideQuietAction, quietDraft as isQuietDraft } from '../scripts/waiting-prs.mjs';
const decideQuiet = decideQuietAction as (events: Event[], now: number) => 'remind' | 'close' | null;
const quietDraft = isQuietDraft as (pr: { draft: boolean; author_association: string; user: { type: string }; labels?: Array<{ name: string }> }) => boolean;

it('reminds a draft after 14 quiet days and closes it 7 days after the reminder', () => {
  const events: Event[] = [{ at: day(0), by: 'author' }, { at: day(3), by: 'maintainer' }];
  expect(decideQuiet(events, at(13.9))).toBeNull();
  expect(decideQuiet(events, at(14))).toBe('remind');
  events.push({ at: day(14), by: 'draftReminder' });
  expect(decideQuiet(events, at(20.9))).toBeNull();
  expect(decideQuiet(events, at(21))).toBe('close');
});
it('lets any push or reply from the author restart the draft clock, a failed check or a maintainer does not', () => {
  const events: Event[] = [{ at: day(0), by: 'author' }, { at: day(14), by: 'draftReminder' }, { at: day(16), by: 'author' }];
  expect(decideQuiet(events, at(29.9))).toBeNull();
  expect(decideQuiet(events, at(30))).toBe('remind');
  expect(decideQuiet([{ at: day(0), by: 'author' }, { at: day(13), by: 'checks' }, { at: day(13), by: 'maintainer' }], at(14))).toBe('remind');
});
it('does not close a draft on the 3-day reminder of the other rule, only on its own', () => {
  const events: Event[] = [{ at: day(0), by: 'author' }, { at: day(1), by: 'maintainer' }, { at: day(4), by: 'reminder' }];
  expect(decideQuiet(events, at(11))).toBeNull();
  expect(decideQuiet(events, at(14))).toBe('remind');
});
it('follows only plain contributor drafts: not ready ones, maintainers, bots and ready PRs have their own rules', () => {
  const pr = { draft: true, author_association: 'CONTRIBUTOR', user: { type: 'User' }, labels: [] as Array<{ name: string }> };
  expect(quietDraft(pr)).toBe(true);
  expect(quietDraft({ ...pr, draft: false })).toBe(false);
  expect(quietDraft({ ...pr, labels: [{ name: 'not-ready' }] })).toBe(false);
  expect(quietDraft({ ...pr, author_association: 'OWNER' })).toBe(false);
  expect(quietDraft({ ...pr, user: { type: 'Bot' } })).toBe(false);
});

// @ts-expect-error The script is plain Node without type declarations.
import { eventsFor as eventsForPr, DRAFT_MARK } from '../scripts/waiting-prs.mjs';
import { vi } from 'vitest';
it('trusts a draft reminder marker only from a bot, and counts the author quoting it as activity', async () => {
  const comments = [
    { body: `${DRAFT_MARK} nudge`, created_at: day(14), user: { login: 'github-actions[bot]', type: 'Bot' }, author_association: 'NONE' },
    { body: `${DRAFT_MARK} fake`, created_at: day(5), user: { login: 'someone', type: 'User' }, author_association: 'NONE' },
    { body: `> ${DRAFT_MARK}\nI am back`, created_at: day(16), user: { login: 'author', type: 'User' }, author_association: 'CONTRIBUTOR' }
  ];
  const answers: Record<string, unknown> = { commits: [], comments, reviews: [], 'check-runs': { check_runs: [] } };
  vi.stubGlobal('fetch', async (url: string) => ({ ok: true, status: 200, json: async () => answers[/commits\/[^/]+\/check-runs/.test(url) ? 'check-runs' : /\/commits\?/.test(url) ? 'commits' : /\/comments\?/.test(url) ? 'comments' : 'reviews'] }));
  try {
    const events = await (eventsForPr as (repository: string, pr: unknown, token: string) => Promise<Event[]>)('o/r',
      { number: 1, created_at: day(0), user: { login: 'author' }, head: { sha: 'abc' } }, 't');
    expect(events.filter(event => event.by === 'draftReminder').map(event => event.at)).toEqual([day(14)]);
    expect(events.filter(event => event.by === 'author').map(event => event.at)).toContain(day(16));
    expect(decideQuiet(events, at(23))).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});

// @ts-expect-error The script is plain Node without type declarations.
import { check as checkPr } from '../scripts/waiting-prs.mjs';
const stubGithub = (comments: (page: number) => unknown[]) => vi.stubGlobal('fetch', async (url: string) => {
  const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1);
  const rows = /\/commits\/[^/]+\/check-runs/.test(url) ? { check_runs: [] } : /\/issues\/\d+\/comments/.test(url) ? comments(page) : [];
  return { ok: true, status: 200, json: async () => rows };
});
const draftPr = { number: 1, draft: true, created_at: day(0), author_association: 'CONTRIBUTOR', user: { login: 'author', type: 'User' }, labels: [], head: { sha: 'abc' } };
const botReminder = { body: `${DRAFT_MARK} nudge`, created_at: day(14), user: { login: 'github-actions[bot]', type: 'Bot' }, author_association: 'NONE' };
it('reads every comment page, so an author reply on page 2 keeps the draft open', async () => {
  const filler = Array.from({ length: 99 }, (_, i) => ({ body: 'ci', created_at: day(2), user: { login: `u${i}`, type: 'User' }, author_association: 'NONE' }));
  stubGithub(page => page === 1 ? [botReminder, ...filler] : [{ body: 'back', created_at: day(20), user: { login: 'author', type: 'User' }, author_association: 'CONTRIBUTOR' }]);
  try { expect(await (checkPr as (...a: unknown[]) => Promise<unknown>)('o/r', draftPr, 't', at(21))).toBeNull(); }
  finally { vi.unstubAllGlobals(); }
});
it('decides a PR marked ready after the listing by the ready rule, not the draft rule', async () => {
  stubGithub(() => [botReminder]);
  const run = checkPr as (...a: unknown[]) => Promise<{ action: string; draft: boolean } | null>;
  try {
    expect(await run('o/r', draftPr, 't', at(21))).toEqual({ action: 'close', draft: true });
    // Ready now, and nobody has asked the author anything: nothing to close.
    expect(await run('o/r', { ...draftPr, draft: false }, 't', at(21))).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});

it('counts an author reply in a diff thread as activity, and a maintainer\'s inline comment as a question', async () => {
  const draft = { ...draftPr, draft: true };
  const inline = [
    { body: 'Please rename this.', created_at: day(1), user: { login: 'maintainer', type: 'User' }, author_association: 'OWNER' },
    { body: 'Renamed.', created_at: day(20), user: { login: 'author', type: 'User' }, author_association: 'CONTRIBUTOR' },
    { body: 'drive-by', created_at: day(21), user: { login: 'someone', type: 'User' }, author_association: 'NONE' }
  ];
  vi.stubGlobal('fetch', async (url: string) => {
    const rows = /\/commits\/[^/]+\/check-runs/.test(url) ? { check_runs: [] } : /\/pulls\/\d+\/comments/.test(url) ? ((/[?&]page=1\b/.test(url)) ? inline : []) : [];
    return { ok: true, status: 200, json: async () => rows };
  });
  try {
    const events = await (eventsForPr as (repository: string, pr: unknown, token: string) => Promise<Event[]>)('o/r', draft, 't');
    expect(events.filter(event => event.by === 'author').map(event => event.at)).toContain(day(20));
    expect(events.filter(event => event.by === 'maintainer').map(event => event.at)).toEqual([day(1)]);
    // 14 quiet days after the reply, not after the opening: the draft is not reminded at day 15.
    expect(decideQuiet(events, at(30))).toBeNull();
    expect(decideQuiet(events, at(34))).toBe('remind');
  } finally { vi.unstubAllGlobals(); }
});
