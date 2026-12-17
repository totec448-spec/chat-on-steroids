#!/usr/bin/env node
/**
 * One automatic rerun for a CI run whose jobs were lost on the runner side (2026-12-15).
 *
 * A macOS job that never gets a runner ends `cancelled` with no steps after a quarter of an hour or more
 * ("The job was not acquired by Runner of type hosted even after multiple attempts"). The maintainer reran
 * those by hand with `gh run rerun <id> --failed`. This does the same, once per run, and only when EVERY job
 * that did not pass looks lost: a job with a started step, a real failure, a timeout or a short wait is a
 * result somebody has to read, so nothing is rerun then. A job that fits the shape must also carry the platform's
 * own "not acquired by Runner" annotation, because a job cancelled by hand while it was queued looks the same.
 * `decideRerun` is the pure part. The workflow runs this
 * in the base repository after CI finishes; it never checks out or runs code of the pull request.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const API = 'https://api.github.com';
const RERUN_CONCLUSIONS = new Set(['failure', 'cancelled']);
const PASSED = new Set(['success', 'skipped', 'neutral']);
/** The shortest wait seen on a lost job is 15 minutes; a job cancelled sooner was most likely replaced by a newer push or stopped by a person. */
const MIN_LOST_WAIT_MINUTES = 14;
export const MIN_LOST_WAIT_MS = MIN_LOST_WAIT_MINUTES * 60_000;
const MAX_JOB_PAGES = 10;
const JOBS_PER_PAGE = 100;
const MAX_RUN_PAGES = 10;
const RUNS_PER_PAGE = 100;
/** The check run annotation GitHub writes on a job that never got a runner. A cancel by a person or by a newer push says "The operation was canceled." or "Canceling since a higher priority waiting request ... exists". */
const LOST_RUNNER_ANNOTATION = /was not acquired by Runner/i;

/** A step counts as started once it has a start time or is running; steps of a job that never had a runner do not exist. */
const stepStarted = step => Boolean(step?.started_at) || step?.status === 'in_progress';

/**
 * Cancelled, no step ever started, no runner assigned, and queued for at least MIN_LOST_WAIT_MS before it was cancelled.
 * The job object does not say who or what cancelled it, so this shape is only a candidate: `rerunLostRunners` also requires
 * `hasLostRunnerAnnotation` for every job it would rerun.
 */
export function isLostJob(job) {
  if (job?.conclusion !== 'cancelled') return false;
  if ((job.steps ?? []).some(stepStarted)) return false;
  if (job.runner_id) return false;
  const waited = Date.parse(job.completed_at ?? '') - Date.parse(job.created_at ?? '');
  return Number.isFinite(waited) && waited >= MIN_LOST_WAIT_MS;
}

/** Why a run is not even looked at (null when its attempt and conclusion allow a rerun). */
function skipReason(attempt, conclusion) {
  if (attempt !== 1) return `attempt ${attempt} is not the first, at most one automatic rerun`;
  if (!RERUN_CONCLUSIONS.has(conclusion)) return `conclusion ${conclusion} is not failure or cancelled`;
  return null;
}

/**
 * `{ rerun, jobIds, reason }` for one finished run. `jobIds` are the lost jobs (the rerun-failed-jobs endpoint
 * reruns every failed job of the run and the jobs that depend on them; the ids are for the log and the tests).
 */
export function decideRerun({ attempt, conclusion, jobs }) {
  const none = reason => ({ rerun: false, jobIds: [], reason });
  const skipped = skipReason(attempt, conclusion);
  if (skipped) return none(skipped);
  if (!Array.isArray(jobs) || jobs.length === 0) return none('no jobs listed');
  const unsuccessful = jobs.filter(job => !PASSED.has(job.conclusion));
  if (unsuccessful.length === 0) return none('every job passed or was skipped');
  const real = unsuccessful.filter(job => !isLostJob(job));
  if (real.length > 0) return none(`${real.length} of ${unsuccessful.length} unsuccessful jobs are a real failure, a stop by a person or too short a wait to be a lost runner`);
  return { rerun: true, jobIds: unsuccessful.map(job => job.id), reason: `all ${unsuccessful.length} unsuccessful jobs never got a runner (cancelled, no step started, waited ${MIN_LOST_WAIT_MINUTES} minutes or more)` };
}

/**
 * A newer run of the same workflow, branch and head repository replaced this one (the concurrency group cancels the older run);
 * rerunning it would only queue stale work. Branch and event are in the query; the head repository is compared here because
 * two fork pull requests can both use a branch named `main` while CI cancels per pull request.
 */
export function isSuperseded(run, runs) {
  return (runs ?? []).some(other => other.id > run.id && other.head_repository?.id === run.head_repository?.id);
}

/** The platform's own reason for a job that never got a runner. A job that never ran a step cannot write an annotation itself. */
export function hasLostRunnerAnnotation(annotations) {
  return Array.isArray(annotations) && annotations.some(annotation => LOST_RUNNER_ANNOTATION.test(String(annotation?.message ?? '')));
}

/** Names come from the workflow file of the run, which a fork's pull request can change: keep them to one printable line that cannot start a log command. */
const clean = text => String(text ?? '').replace(/[^\x20-\x7e]/g, ' ').replace(/::/g, ': :').slice(0, 80);

export function logLine({ runId, attempt, conclusion, jobs, decision }) {
  const unsuccessful = jobs.filter(job => !PASSED.has(job.conclusion));
  const names = unsuccessful.slice(0, 6).map(job => `${clean(job.name)} (${clean(job.conclusion)}, ${(job.steps ?? []).filter(stepStarted).length} steps started)`);
  return `rerun-lost-runners: run ${runId} attempt ${attempt} ${clean(conclusion)}, ${jobs.length} jobs examined, ${unsuccessful.length} unsuccessful`
    + `${names.length ? `: ${names.join('; ')}${unsuccessful.length > names.length ? '; ...' : ''}` : ''}. Decision: ${decision.rerun ? 'rerun failed jobs' : 'no rerun'} because ${decision.reason}`;
}

/** A list a decision depends on: a body without it (an empty or unreadable response) is an error, never an empty list. */
function listOf(body, key, path) {
  const list = key ? body?.[key] : body;
  if (!Array.isArray(list)) throw new Error(`GitHub GET ${path} returned no ${key ?? 'array'}`);
  return list;
}

/**
 * Every page of a list endpoint, each checked against the response's own `total_count`: the first page and every later one must hold exactly
 * what the count says is left (at most `perPage`, at most `maxPages * perPage` in all, the most GitHub lets a filtered search return). A short
 * page, an empty later page, a missing or changing count is an error, never the end of the list: an omitted row would otherwise be decided
 * without. `stopWhen(batch)` ends the search early once a page holds what was looked for.
 * Returns `{ items, complete, stopped }`; `complete` is false when `maxPages` ended the search before the count was reached.
 */
async function readPages(request, pathFor, key, { perPage, maxPages, stopWhen }) {
  const items = [];
  let total = null;
  for (let page = 1; page <= maxPages; page++) {
    const path = pathFor(page);
    const body = await request(path);
    const batch = listOf(body, key, path);
    if (!Number.isInteger(body.total_count) || (total !== null && body.total_count !== total)) throw new Error(`GitHub GET ${path} returned no consistent total_count`);
    total = body.total_count;
    const expected = Math.min(perPage, Math.min(total, maxPages * perPage) - items.length);
    if (batch.length !== expected) throw new Error(`GitHub GET ${path} listed ${batch.length} ${key} but total_count ${total} expects ${expected} on this page`);
    items.push(...batch);
    if (stopWhen?.(batch)) return { items, complete: false, stopped: true };
    if (items.length >= total) return { items, complete: true, stopped: false };
  }
  return { items, complete: false, stopped: false };
}

/** The jobs of this attempt (not of a later one), every page; more jobs than the pages read is an error, not a decision. */
async function readJobs(request, repository, runId, attempt) {
  const { items, complete } = await readPages(request, page => `/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=${JOBS_PER_PAGE}&page=${page}`, 'jobs',
    { perPage: JOBS_PER_PAGE, maxPages: MAX_JOB_PAGES });
  if (!complete) throw new Error(`Run ${runId} has more than ${MAX_JOB_PAGES * JOBS_PER_PAGE} jobs; they are not all read, so nothing is decided`);
  return items;
}

/**
 * Whether a newer run of the same head repository replaced this run. Runs come newest first, so the search follows the pages until it finds
 * a replacement, reaches this run (everything after it is older) or reads the last page. 'unknown' when MAX_RUN_PAGES pages were not enough:
 * the caller skips the rerun then.
 */
async function findSuperseded(request, repository, run) {
  const pathFor = page => {
    const query = new URLSearchParams({ branch: run.head_branch ?? '', event: run.event ?? '', per_page: String(RUNS_PER_PAGE), page: String(page) });
    return `/repos/${repository}/actions/workflows/${run.workflow_id}/runs?${query}`;
  };
  const { items, complete, stopped } = await readPages(request, pathFor, 'workflow_runs',
    { perPage: RUNS_PER_PAGE, maxPages: MAX_RUN_PAGES, stopWhen: batch => isSuperseded(run, batch) || batch.some(other => other.id <= run.id) });
  if (isSuperseded(run, items)) return 'yes';
  return complete || stopped ? 'no' : 'unknown';
}

/** Reads the jobs and the newer runs, decides, posts at most one rerun. Returns the line that was logged. Any failed read or post rejects. */
export async function rerunLostRunners(request, { repository, run }) {
  const attempt = run.run_attempt;
  const conclusion = run.conclusion;
  // Cheap checks first: a run that cannot qualify costs no further API calls.
  const skipped = skipReason(attempt, conclusion);
  if (skipped) return logLine({ runId: run.id, attempt, conclusion, jobs: [], decision: { rerun: false, jobIds: [], reason: skipped } });
  const jobs = await readJobs(request, repository, run.id, attempt);
  const decision = decideRerun({ attempt, conclusion, jobs });
  const stop = reason => logLine({ runId: run.id, attempt, conclusion, jobs, decision: { rerun: false, jobIds: [], reason } });
  if (!decision.rerun) return logLine({ runId: run.id, attempt, conclusion, jobs, decision });

  const superseded = await findSuperseded(request, repository, run);
  if (superseded === 'yes') return stop('a newer run of this branch and head repository exists, so this one was replaced');
  if (superseded === 'unknown') return stop(`the newer runs of this branch were not searched to the end (${MAX_RUN_PAGES * RUNS_PER_PAGE} runs read), so a replacement cannot be ruled out`);

  // The job object does not say who cancelled it; the platform's annotation does. The list has no total_count; a missing second page can only
  // hide a match, which means no rerun, never an extra one.
  for (const jobId of decision.jobIds) {
    const path = `/repos/${repository}/check-runs/${jobId}/annotations?per_page=100`;
    if (!hasLostRunnerAnnotation(listOf(await request(path), null, path))) {
      return stop(`job ${jobId} has no "not acquired by Runner" annotation, so it was cancelled for another reason than a lost runner`);
    }
  }

  // A maintainer may have rerun the run while this handler waited; a rerun request would then hit the newer attempt.
  const currentPath = `/repos/${repository}/actions/runs/${run.id}`;
  const current = (await request(currentPath))?.run_attempt;
  if (!Number.isInteger(current)) throw new Error(`GitHub GET ${currentPath} returned no run_attempt`);
  if (current !== attempt) return stop(`the run is already on attempt ${current}, so attempt ${attempt} is not rerun`);

  await request(`/repos/${repository}/actions/runs/${run.id}/rerun-failed-jobs`, { method: 'POST' });
  return logLine({ runId: run.id, attempt, conclusion, jobs, decision });
}

/** One GitHub API call. A body that cannot be read or parsed rejects; only a valid empty body (the rerun POST, a 204) is `null`. */
export async function github(path, token, init = {}, fetchImpl = fetch) {
  const response = await fetchImpl(`${API}${path}`, { ...init, headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'chat-on-steroids-rerun-lost-runners' } });
  if (!response.ok) throw new Error(`GitHub ${init.method ?? 'GET'} ${path} failed with HTTP ${response.status}`);
  const text = await response.text();
  return text.trim() === '' ? null : JSON.parse(text);
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!repository || !token || !eventPath) throw new Error('GITHUB_REPOSITORY, GH_TOKEN and GITHUB_EVENT_PATH are required');
  // The run's fields come from the event file, never through the shell.
  const run = JSON.parse(readFileSync(eventPath, 'utf8')).workflow_run;
  if (!run?.id) throw new Error('The event has no workflow_run');
  console.log(await rerunLostRunners((path, init) => github(path, token, init), { repository, run }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
