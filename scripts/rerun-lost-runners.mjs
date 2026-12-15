#!/usr/bin/env node
/**
 * One automatic rerun for a CI run whose jobs were lost on the runner side (2026-12-15).
 *
 * A macOS job that never gets a runner ends `cancelled` with no steps after a quarter of an hour or more
 * ("The job was not acquired by Runner of type hosted even after multiple attempts"). The maintainer reran
 * those by hand with `gh run rerun <id> --failed`. This does the same, once per run, and only when EVERY job
 * that did not pass looks lost: a job with a started step, a real failure, a timeout or a short wait is a
 * result somebody has to read, so nothing is rerun then. `decideRerun` is the pure part. The workflow runs this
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

/** A step counts as started once it has a start time or is running; steps of a job that never had a runner do not exist. */
const stepStarted = step => Boolean(step?.started_at) || step?.status === 'in_progress';

/** Cancelled, no step ever started, no runner assigned, and queued for at least MIN_LOST_WAIT_MS before it was cancelled. */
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

/** A newer run of the same workflow and branch replaced this one (the concurrency group cancels the older run); rerunning it would only queue stale work. */
export function isSuperseded(runId, runs) {
  return (runs ?? []).some(run => run.id > runId);
}

/** Names come from the workflow file of the run, which a fork's pull request can change: keep them to one printable line that cannot start a log command. */
const clean = text => String(text ?? '').replace(/[^\x20-\x7e]/g, ' ').replace(/::/g, ': :').slice(0, 80);

export function logLine({ runId, attempt, conclusion, jobs, decision }) {
  const unsuccessful = jobs.filter(job => !PASSED.has(job.conclusion));
  const names = unsuccessful.slice(0, 6).map(job => `${clean(job.name)} (${clean(job.conclusion)}, ${(job.steps ?? []).filter(stepStarted).length} steps started)`);
  return `rerun-lost-runners: run ${runId} attempt ${attempt} ${clean(conclusion)}, ${jobs.length} jobs examined, ${unsuccessful.length} unsuccessful`
    + `${names.length ? `: ${names.join('; ')}${unsuccessful.length > names.length ? '; ...' : ''}` : ''}. Decision: ${decision.rerun ? 'rerun failed jobs' : 'no rerun'} because ${decision.reason}`;
}

/** Reads the jobs and the newer runs, decides, posts at most one rerun. Returns the line that was logged. */
export async function rerunLostRunners(request, { repository, run }) {
  const attempt = run.run_attempt;
  const conclusion = run.conclusion;
  // Cheap checks first: a run that cannot qualify costs no further API calls.
  const skipped = skipReason(attempt, conclusion);
  if (skipped) return logLine({ runId: run.id, attempt, conclusion, jobs: [], decision: { rerun: false, jobIds: [], reason: skipped } });
  const jobs = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page++) {
    const batch = (await request(`/repos/${repository}/actions/runs/${run.id}/jobs?filter=latest&per_page=100&page=${page}`))?.jobs ?? [];
    jobs.push(...batch);
    if (batch.length < 100) break;
  }
  const decision = decideRerun({ attempt, conclusion, jobs });
  if (decision.rerun) {
    const query = new URLSearchParams({ branch: run.head_branch ?? '', event: run.event ?? '', per_page: '20' });
    const newer = (await request(`/repos/${repository}/actions/workflows/${run.workflow_id}/runs?${query}`))?.workflow_runs ?? [];
    if (isSuperseded(run.id, newer)) {
      return logLine({ runId: run.id, attempt, conclusion, jobs, decision: { rerun: false, jobIds: [], reason: 'a newer run of this branch exists, so this one was replaced' } });
    }
    await request(`/repos/${repository}/actions/runs/${run.id}/rerun-failed-jobs`, { method: 'POST' });
  }
  return logLine({ runId: run.id, attempt, conclusion, jobs, decision });
}

async function github(path, token, init = {}) {
  const response = await fetch(`${API}${path}`, { ...init, headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'chat-on-steroids-rerun-lost-runners' } });
  if (!response.ok) throw new Error(`GitHub ${init.method ?? 'GET'} ${path} failed with HTTP ${response.status}`);
  return response.status === 204 ? null : response.json().catch(() => null);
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
