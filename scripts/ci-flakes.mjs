#!/usr/bin/env node
/**
 * Which CI jobs failed (or lost their runner) and then passed when the run was rerun.
 *
 * Those are the flakes: the run went green, so nobody looked at them. `findFlakes` is the pure part;
 * `collect` reads the last days of CI runs through the GitHub API (read-only); the weekly digest prints
 * `flakeSection`. By hand: GH_TOKEN=$(gh auth token) GITHUB_REPOSITORY=owner/repo node scripts/ci-flakes.mjs [days]
 */
import { pathToFileURL } from 'node:url';

const API = 'https://api.github.com';
const FAILED = new Set(['failure', 'cancelled', 'timed_out']);

/**
 * A job that failed, timed out or was cancelled in an attempt of a run and passed in a later attempt of the
 * same run. `runs` is [{ id, url, attempts: [{ attempt, jobs: [{ name, conclusion }] }] }].
 */
export function findFlakes(runs) {
  const flakes = [];
  for (const run of runs) {
    const attempts = [...run.attempts].sort((a, b) => a.attempt - b.attempt);
    for (const [index, attempt] of attempts.entries()) {
      for (const job of attempt.jobs) {
        if (!FAILED.has(job.conclusion)) continue;
        const later = attempts.slice(index + 1).some(next => next.jobs.some(other => other.name === job.name && other.conclusion === 'success'));
        if (later) flakes.push({ name: job.name, run: run.id, url: run.url, attempt: attempt.attempt, conclusion: job.conclusion });
      }
    }
  }
  return flakes;
}

/** One Markdown section for the weekly digest: each job once, how often, how it failed and which runs. */
export function flakeSection(flakes, days = 7) {
  const title = `### Jobs that failed and then passed on rerun (last ${days} days)`;
  if (!flakes.length) return [title, '', 'Nothing right now.', ''];
  const byJob = new Map();
  for (const flake of flakes) byJob.set(flake.name, [...(byJob.get(flake.name) ?? []), flake]);
  const rows = [...byJob].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])).map(([name, list]) => {
    const how = [...new Set(list.map(flake => flake.conclusion))].join(', ');
    const links = [...new Map(list.map(flake => [flake.run, flake])).values()].map(flake => `[run ${flake.run}](${flake.url})`).join(', ');
    return `- ${name}: ${list.length} time${list.length === 1 ? '' : 's'} (${how}) ${links}`;
  });
  return [title, '', ...rows, ''];
}

async function github(path, token) {
  const response = await fetch(`${API}${path}`, { headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'chat-on-steroids-ci-flakes' } });
  if (!response.ok) throw new Error(`GitHub ${path} failed with HTTP ${response.status}`);
  return response.json();
}

/** The CI runs of the last `days` days that were run more than once, with the jobs of every attempt. */
export async function collect(repository, token, days = 7, workflow = 'ci.yml') {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const { workflow_runs: listed } = await github(`/repos/${repository}/actions/workflows/${workflow}/runs?per_page=100&status=completed&created=%3E%3D${since}`, token);
  const runs = [];
  for (const run of listed.filter(entry => entry.run_attempt > 1)) {
    const attempts = [];
    for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
      const { jobs } = await github(`/repos/${repository}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`, token);
      attempts.push({ attempt, jobs: jobs.map(job => ({ name: job.name, conclusion: job.conclusion })) });
    }
    runs.push({ id: run.id, url: run.html_url, attempts });
  }
  return runs;
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  if (!repository || !token) throw new Error('GITHUB_REPOSITORY and GH_TOKEN are required');
  const days = Number(process.argv[2]) || 7;
  console.log(flakeSection(findFlakes(await collect(repository, token, days)), days).join('\n'));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
