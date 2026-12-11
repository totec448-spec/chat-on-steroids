import { pathToFileURL } from 'node:url';

const API = 'https://api.github.com';
const DAY = 86_400_000;
export const REMIND_AFTER_DAYS = 3;
export const CLOSE_AFTER_REMINDER_DAYS = 3;
export const DRAFT_QUIET_DAYS = 14;
export const DRAFT_CLOSE_AFTER_REMINDER_DAYS = 7;
export const MARK = '<!-- waiting-on-author -->';
export const DRAFT_MARK = '<!-- quiet-draft -->';
const MAINTAINER = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * What to do with one open PR from an outside contributor: nothing, one reminder, or close.
 *
 * It waits on its author when a maintainer's review or comment, or a failed check, is newer than the
 * author's last push or comment. Only quiet time counts: any word or push from the author resets it.
 * `events` are { at, by: 'author' | 'maintainer' | 'checks' | 'reminder' }.
 */
export function decide(events, now) {
  const last = kind => Math.max(0, ...events.filter(event => event.by === kind).map(event => Date.parse(event.at)));
  const author = last('author');
  const ask = Math.max(last('maintainer'), last('checks'));
  if (ask <= author) return null;
  const reminder = last('reminder');
  if (reminder > ask) return now - reminder >= CLOSE_AFTER_REMINDER_DAYS * DAY ? 'close' : null;
  return now - ask >= REMIND_AFTER_DAYS * DAY ? 'remind' : null;
}

/** Contributor PRs this check follows: ready ones, and drafts the not-ready bot made from red ones. */
export function watched(pr) {
  if (MAINTAINER.has(pr.author_association) || pr.user?.type === 'Bot') return false;
  return !pr.draft || (pr.labels ?? []).some(label => label.name === 'not-ready');
}

/**
 * What to do with a plain contributor draft: nothing, one reminder, or close. A draft is not reviewed, so nobody
 * is waiting on a maintainer; only the author's own push, comment or review counts as activity. 14 quiet days earn
 * one reminder, 7 more days close it, and any word from the author starts over.
 */
export function decideQuiet(events, now) {
  const last = kind => Math.max(0, ...events.filter(event => event.by === kind).map(event => Date.parse(event.at)));
  const author = last('author');
  // Only a reminder sent by this rule counts: the 3-day reminder of the other rule says something else.
  const reminder = last('draftReminder');
  if (reminder > author) return now - reminder >= DRAFT_CLOSE_AFTER_REMINDER_DAYS * DAY ? 'close' : null;
  return now - author >= DRAFT_QUIET_DAYS * DAY ? 'remind' : null;
}

/** Contributor drafts the quiet-draft rule follows: not maintainers, not bots, and not the red-PR drafts `watched` already follows. */
export function quietDraft(pr) {
  if (MAINTAINER.has(pr.author_association) || pr.user?.type === 'Bot') return false;
  return pr.draft === true && !(pr.labels ?? []).some(label => label.name === 'not-ready');
}

export const REMINDER = `${MARK}
Friendly nudge: this PR has been waiting for an answer or a fix for ${REMIND_AFTER_DAYS} days. Anything from you (a push, a reply, or "I need more time") keeps it open. Without that it will be closed in ${CLOSE_AFTER_REMINDER_DAYS} days. It can be reopened any time, nothing is lost.`;
export const DRAFT_REMINDER = `${DRAFT_MARK}
Friendly nudge: this draft has had no push or reply from you for ${DRAFT_QUIET_DAYS} days. Anything from you (a push, a reply, or "I need more time") keeps it open. Without that it will be closed in ${DRAFT_CLOSE_AFTER_REMINDER_DAYS} days. You can reopen it whenever you pick it up again; add a reply or a push when you do, otherwise the next daily check closes it again.`;
export const DRAFT_CLOSING = 'Closing this draft for now since it has been quiet for a while. Thanks for the work! Reopen it whenever you pick it up again, and add a reply or a push when you do, otherwise the next daily check closes it again.';
export const CLOSING = 'Closing this for now since it has been quiet for a while. Thanks for the work! Reopen it whenever you pick it up again, or push to the branch and ask us to reopen.';

async function github(path, token, init = {}) {
  const response = await fetch(`${API}${path}`, { ...init, headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'chat-on-steroids-waiting-prs', ...(init.headers ?? {}) } });
  if (!response.ok) throw new Error(`GitHub ${path} failed with HTTP ${response.status}`);
  return response.status === 204 ? null : response.json();
}

/** Every page of a list: a reply on page 2 is still the author's reply. */
async function all(path, token) {
  const rows = [];
  for (let page = 1; page <= 50; page++) {
    const batch = await github(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, token);
    rows.push(...batch);
    if (batch.length < 100) break;
  }
  return rows;
}

export async function eventsFor(repository, pr, token) {
  const [commits, comments, reviews, inline, checks] = await Promise.all([
    all(`/repos/${repository}/pulls/${pr.number}/commits`, token),
    all(`/repos/${repository}/issues/${pr.number}/comments`, token),
    all(`/repos/${repository}/pulls/${pr.number}/reviews`, token),
    all(`/repos/${repository}/pulls/${pr.number}/comments`, token),
    github(`/repos/${repository}/commits/${pr.head.sha}/check-runs?per_page=100`, token)
  ]);
  const events = [{ at: pr.created_at, by: 'author' }];
  for (const commit of commits) events.push({ at: commit.commit.committer.date, by: 'author' });
  for (const comment of comments) {
    // The author's own words always count as activity, whatever they quote; a reminder marker counts only from the workflow's bot.
    if (comment.user.login === pr.user.login) events.push({ at: comment.created_at, by: 'author' });
    else if (comment.body?.includes(DRAFT_MARK) && comment.user.type === 'Bot') events.push({ at: comment.created_at, by: 'draftReminder' });
    else if (comment.body?.includes(MARK)) events.push({ at: comment.created_at, by: 'reminder' });
    else if (MAINTAINER.has(comment.author_association)) events.push({ at: comment.created_at, by: 'maintainer' });
  }
  for (const review of reviews) {
    if (review.user.login === pr.user.login) events.push({ at: review.submitted_at, by: 'author' });
    else if (MAINTAINER.has(review.author_association) && review.state !== 'APPROVED') events.push({ at: review.submitted_at, by: 'maintainer' });
  }
  // Replies in a diff thread are not issue comments: an author who answers a review only there is not quiet.
  for (const comment of inline) {
    if (comment.user.login === pr.user.login) events.push({ at: comment.created_at, by: 'author' });
    else if (MAINTAINER.has(comment.author_association)) events.push({ at: comment.created_at, by: 'maintainer' });
  }
  for (const run of checks.check_runs) if (run.conclusion === 'failure' && run.completed_at) events.push({ at: run.completed_at, by: 'checks' });
  return events;
}

/** The decision for one open PR under whichever rule currently applies to it: { action, draft } or null. */
export async function check(repository, pr, token, now) {
  const draft = !watched(pr) && quietDraft(pr);
  if (!draft && !watched(pr)) return null;
  const action = (draft ? decideQuiet : decide)(await eventsFor(repository, pr, token), now);
  return action ? { action, draft } : null;
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  if (!repository || !token) throw new Error('GITHUB_REPOSITORY and GH_TOKEN are required');
  const prs = await all(`/repos/${repository}/pulls?state=open`, token);
  for (const listed of prs) {
    let decision = await check(repository, listed, token, Date.now());
    if (!decision) continue;
    // Before a PR is closed, read it again: the author may have replied, pushed or marked it ready since the listing.
    if (decision.action === 'close') {
      decision = await check(repository, await github(`/repos/${repository}/pulls/${listed.number}`, token), token, Date.now());
      if (decision?.action !== 'close') continue;
    }
    const { action, draft } = decision;
    const body = action === 'remind' ? (draft ? DRAFT_REMINDER : REMINDER) : (draft ? DRAFT_CLOSING : CLOSING);
    await github(`/repos/${repository}/issues/${listed.number}/comments`, token, { method: 'POST', body: JSON.stringify({ body }) });
    if (action === 'close') await github(`/repos/${repository}/pulls/${listed.number}`, token, { method: 'PATCH', body: JSON.stringify({ state: 'closed' }) });
    console.log(`#${listed.number}: ${action}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
