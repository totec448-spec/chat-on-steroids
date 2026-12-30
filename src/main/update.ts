/**
 * Whether a newer Chat On Steroids has been published, and the file that becomes it.
 *
 * This is the whole updater: one pass, run at startup and repeated on a slow timer, that asks
 * GitHub for the latest release, stages the artifact this installation can actually apply, and
 * hands that file to the platform's own installer on the way out. There is no renderer-side
 * download state and no `electron-updater`; the shipping pipeline already publishes exactly the
 * artifacts named below, so the smallest correct updater is the one that fetches them by name.
 *
 * Three rules shape everything here:
 *
 * - **Nothing may wedge startup.** Every failure ends as `stage: 'failed'` plus a log line. The
 *   app is fully usable at the old version, which is why no caller ever awaits this.
 * - **One pass at a time.** Checking and downloading are one operation, deduplicated by one
 *   promise, so a second call while a download is running joins it rather than starting a
 *   second download of the same file. That is what makes the repeat timer free: a pass that
 *   finds the release it already staged stops at the release call.
 * - **The user says when.** A staged update is applied during the ordinary quit sequence, and
 *   `installStagedUpdate` is the button that starts that quit on purpose. Nothing here quits or
 *   interrupts anything on its own.
 * - **A staged artifact outlives the process that fetched it.** It is kept under the version it
 *   belongs to, so the next start recognises the file it already has and reverifies it rather
 *   than spending another hundred megabytes on the same installer.
 *
 * **What updates itself, and what does not.** Windows, and Linux installed as an AppImage. A
 * Linux `.deb` is owned by the system package manager and cannot be replaced without root, and
 * asking for a password during quit is not something this app will do — so a `.deb` install is
 * *told* a new version exists and is given the release page, and nothing is downloaded behind
 * it. That is a real limitation, not parity, and the notice says so rather than implying an
 * update is on its way. macOS is out entirely: those artifacts ship unsigned and unnotarized
 * (see electron-builder.yml), so an app that silently replaced itself there would be handing
 * Gatekeeper a binary the user never chose to trust.
 *
 * What this module does **not** own: the version of the browser extension. The bridge already
 * learns that from the authenticated `x-extension-version` header of a paired extension, and
 * `bridgeStatus()` reports it. A second source for the same fact would be a second thing to be
 * wrong.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { app } from 'electron';
import { logInfo, logWarn } from './logger.js';
import { APP_VERSION } from './version.js';
import { powershellLiteral } from './powershell-quote.js';
import { isNewer, type UpdateStatus } from '../shared/types.js';

const REPO = 'totec448-spec/chat-on-steroids';
const LATEST_RELEASE_API = `https://api.github.com/repos/${REPO}/releases/latest`;

const CHECK_TIMEOUT_MS = 15_000;
/**
 * A download is given up when nothing has arrived for this long, never for taking long overall.
 * A fixed ten-minute limit meant a connection slower than about 1.5 Mbit/s could not finish the
 * installer at all: each pass deleted the partial file and began the same download again.
 */
const DOWNLOAD_STALL_MS = 60_000;
/**
 * A failed check is asked again after these waits, then left to the regular recheck. The app
 * starts at login, often before the network is up, and one failed request used to leave "update
 * check failed" standing for six hours.
 */
const RETRY_AFTER_FAILURE_MS = [60_000, 5 * 60_000, 30 * 60_000];
/**
 * How often the check repeats while the app is open.
 *
 * This app lives in the tray and is routinely left running for days, so "once per start" was in
 * practice "never" for exactly the installations nobody is about to restart to collect a fix.
 * Six hours is slow enough to be invisible, and costs one request whenever there is nothing new.
 */
const RECHECK_MS = 6 * 60 * 60_000;
/** Opening Settings asks again when the last answer is older than this. */
export const STALE_CHECK_MS = 10 * 60_000;

/**
 * The artifact this exact installation can apply to itself, or null for one that cannot.
 *
 * Null is a normal answer, not a failure: macOS is out by policy, a Linux `.deb` belongs to the
 * system package manager and would need root to replace, and an architecture with no published
 * artifact has nothing to fetch. Those installations are still told a newer version exists —
 * that is what `latest` with a stage of `idle` means, and the notice turns it into a download
 * link — they are simply not updated for.
 *
 * `APPIMAGE` is the environment variable the AppImage runtime sets to the path of the file that
 * is running. Its absence is exactly what distinguishes a portable AppImage from a `.deb`
 * install, so it is both the eligibility test and the target of the swap.
 *
 * An unpackaged run — `electron-vite dev`, or a maintainer's working tree — is not an
 * installation. Its version is whatever the source says, so it reads as out of date the moment a
 * release ships, and staging for it would let quitting a dev session silently run an installer
 * over the real per-user install. It is told what is published and replaces nothing.
 */
export function stagedArtifact(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  appImage: string | undefined = process.env.APPIMAGE,
  packaged: boolean = app.isPackaged
): { name: string; kind: 'installer' | 'appimage'; target: string } | null {
  if (!packaged) return null;
  if (arch !== 'x64' && arch !== 'arm64') return null;
  if (platform === 'win32') return { name: `Chat-On-Steroids-Setup-${arch}.exe`, kind: 'installer', target: '' };
  if (platform === 'linux' && appImage) {
    return { name: `Chat-On-Steroids-Linux-${arch}.AppImage`, kind: 'appimage', target: appImage };
  }
  return null;
}

/**
 * The published file an installation that cannot update itself should download, or null.
 *
 * macOS and a Linux `.deb` are told about a release but never replaced from here (see above).
 * Pointing their "Get update" at the exact file for this machine, instead of the release page,
 * saves the search for the right one of thirteen assets. The download still happens in the
 * user's browser, so macOS applies its normal quarantine and Gatekeeper checks to it.
 */
export function manualDownloadName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  appImage: string | undefined = process.env.APPIMAGE,
  packaged: boolean = app.isPackaged
): string | null {
  if (!packaged || (arch !== 'x64' && arch !== 'arm64')) return null;
  if (platform === 'darwin') return `Chat-On-Steroids-macOS-${arch}.dmg`;
  if (platform === 'linux' && !appImage) return `Chat-On-Steroids-Linux-${arch}.deb`;
  return null;
}

/** Where "Get update" sends this installation: its exact file for `version`, else the page. */
export function manualDownloadUrl(version: string | null, name: string | null = manualDownloadName()): string {
  const page = `https://github.com/${REPO}/releases/latest`;
  return version && /^\d+\.\d+\.\d+$/.test(version) && name ? `https://github.com/${REPO}/releases/download/v${version}/${name}` : page;
}

/** `v2.0.3` -> `2.0.3`, and anything that is not a release tag -> null. */
export function releaseVersion(tag: unknown): string | null {
  if (typeof tag !== 'string') return null;
  const version = tag.trim().replace(/^v/, '');
  return /^\d+\.\d+\.\d+$/.test(version) ? version : null;
}

const CLEAR: UpdateStatus = { current: APP_VERSION, latest: null, stage: 'idle', error: null, checkedAt: null };

let status: UpdateStatus = CLEAR;
let staged: { version: string; file: string; kind: 'installer' | 'appimage'; target: string; digest: string } | null = null;
let pass: Promise<void> | null = null;
/** Set by `markInstallOnQuit`: the user pressed Install, so bring the app back afterwards. */
let runAfterInstall = false;
const listeners = new Set<() => void>();
/** Set by `startUpdateChecks`: only a scheduled app retries on its own. */
let recheck: ReturnType<typeof setInterval> | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let failures = 0;

export function onUpdateChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function updateStatus(): UpdateStatus {
  return { ...status };
}

/**
 * Which reset an update pass started under. A pass still waiting on the network when the state is
 * reset (between tests) must not write the next one's status: on Windows a pass left from an earlier
 * test fetched the installer again, failed, and turned a running download to "failed" (#2008).
 */
let generation = 0;
const passGeneration = new AsyncLocalStorage<number>();
const stale = (): boolean => { const own = passGeneration.getStore(); return own !== undefined && own !== generation; };
/** Aborted by the reset: the requests of a pass from before it stop rather than finish. */
let resetSignal = new AbortController();
/**
 * Called after every wait in a pass, before it writes a file or the staged update: a pass that
 * outlived a reset wrote the installer and staged it for the next state (CodeRabbit on #2018).
 */
/** Never shown: the pass that throws it can no longer write the status (`set` and the catch both check). */
class SupersededPass extends Error {}
function stillCurrent(): void {
  if (stale()) throw new SupersededPass('the update state was reset while this pass was waiting');
}

function set(next: Partial<UpdateStatus>): void {
  if (stale()) return;
  status = { ...status, ...next };
  for (const listener of listeners) listener();
}

/**
 * Runs the check at startup, and keeps running it for as long as the app is open.
 *
 * The timer is unreferenced: it is a background courtesy, never a reason for the process to stay
 * alive, and the shutdown sequence does not have to know it exists.
 */
/** The note the handover leaves: which version was given to the installer. */
const handoffNote = () => path.join(app.getPath('userData'), 'updates', 'handoff.json');

/**
 * Says once when the last handover did not install (#1490). An installer that stops silently
 * (a folder that needs an administrator, a blocked unsigned file) left the next start on the old
 * version with nothing said. A start that is still older than the noted version reports it; a
 * start that is that version, or newer, just forgets the note.
 */
export async function restoreUpdateHandoff(): Promise<void> {
  let note: { version?: unknown } | null = null;
  try { note = JSON.parse(await readFile(handoffNote(), 'utf8')); } catch { return; }
  await rm(handoffNote(), { force: true }).catch(() => undefined);
  const version = typeof note?.version === 'string' && /^\d+\.\d+\.\d+$/.test(note.version) ? note.version : null;
  if (version && isNewer(version, APP_VERSION)) {
    set({ notInstalled: version });
    logWarn(`update: ${version} was handed to its installer, but this is still ${APP_VERSION}; it did not install`);
  }
}

export function startUpdateChecks(): void {
  void restoreUpdateHandoff();
  if (recheck) clearInterval(recheck);
  recheck = setInterval(() => void checkForUpdates(), RECHECK_MS);
  recheck.unref();
  void checkForUpdates();
}

/** After a pass: a failure is asked again soon, a success ends the waiting. */
function scheduleRetry(): void {
  if (stale()) return;
  if (retry) { clearTimeout(retry); retry = null; }
  if (!recheck) return;
  if (status.stage !== 'failed') { failures = 0; return; }
  const wait = RETRY_AFTER_FAILURE_MS[failures];
  if (wait === undefined) return;
  failures += 1;
  retry = setTimeout(() => { retry = null; void checkForUpdates(); }, wait);
  retry.unref();
}

/**
 * Asks again when the last answer is old: opening Settings calls this. Settings say "Up to date"
 * on the strength of the last check, and a six-hourly check can say that for hours after a
 * release (2.1.27 did, after 2.1.28 was out). A pass already running is shared, as always.
 */
export function checkForUpdatesIfStale(now = Date.now()): Promise<void> {
  if (status.checkedAt !== null && now - status.checkedAt < STALE_CHECK_MS) return pass ?? Promise.resolve();
  return checkForUpdates();
}

/**
 * Looks for a newer release and, if this installation can apply one, stages it.
 *
 * Concurrent callers get the pass that is already running, which is what keeps a second call
 * from downloading the same installer twice.
 */
export function checkForUpdates(): Promise<void> {
  if (pass) return pass;
  // The pass, its failure and its retry all belong to the reset they started under.
  const run = passGeneration.run(generation, () => runPass()
    .then(async () => {
      // All successful staging paths share this publication boundary, including an
      // already-ready candidate. A failed pass never retires another download.
      stillCurrent();
      if (staged) await pruneUpdateCache(staged.version);
    })
    .catch((err: Error) => {
      // This pass owns GitHub requests; keep its transport failure readable without
      // relabeling HTTP, filesystem or other diagnostics. The log keeps the original.
      const reason = err instanceof TypeError && err.message === 'fetch failed' ? 'GitHub could not be reached' : err.message;
      if (stale()) return;
      set({ stage: 'failed', error: reason });
      logWarn(`update check failed: ${err.message}`);
    })
    .finally(() => {
      if (pass === run) pass = null;
      scheduleRetry();
    }));
  pass = run;
  return run;
}

async function runPass(): Promise<void> {
  set({ stage: 'checking', error: null });
  // Installed downloads are obsolete even when the release server is unreachable.
  if (app.isPackaged) await pruneUpdateCache();
  stillCurrent();
  const release = { version: await latestVersion() };
  stillCurrent();
  // GitHub answered. From here the UI can tell "current" from "not asked yet", whatever the
  // rest of this pass does with the answer.
  set({ checkedAt: Date.now() });
  // A newly published selection retires the previous executable authority before any file replacement.
  if (staged?.version !== release.version || !isNewer(release.version, APP_VERSION)) staged = null;
  if (!isNewer(release.version, APP_VERSION)) {
    // Up to date, or ahead of the published release on a development build. Both mean nothing
    // to offer, and `latest` stays null so nothing in the UI claims otherwise.
    set({ latest: null, stage: 'idle' });
    return;
  }
  logInfo(`update: ${release.version} is available; this app is ${APP_VERSION}`);
  const artifact = stagedArtifact();
  // `latest` and what is being done about it are set in one go. Published separately, the
  // renderer would paint one frame of "a new version exists, and this install updates by
  // hand" for every install, including the ones about to download it themselves.
  if (!artifact) {
    set({ latest: release.version, stage: 'idle' });
    return;
  }
  if (staged?.version === release.version) {
    set({ latest: release.version, stage: 'ready' });
    return;
  }
  // One read of the release's own checksums, for whichever of the two paths below runs. It is
  // both the manifest of what the release contains and the proof of what may be executed, so
  // neither adopting a file nor fetching one happens without it.
  const expected = (await releaseDigests(release.version)).get(artifact.name);
  stillCurrent();
  if (!expected) throw new Error(`release ${release.version} publishes no ${artifact.name}`);
  const carried = await adopt(release.version, artifact.name, expected);
  stillCurrent();
  if (carried) {
    staged = { version: release.version, file: carried, kind: artifact.kind, target: artifact.target, digest: expected };
    set({ latest: release.version, stage: 'ready' });
    logInfo(`update: ${release.version} was already downloaded and is ready to install`);
    return;
  }
  set({ latest: release.version, stage: 'downloading' });
  const file = await download(release.version, artifact.name, expected);
  stillCurrent();
  staged = { version: release.version, file, kind: artifact.kind, target: artifact.target, digest: expected };
  set({ stage: 'ready' });
  logInfo(`update: ${release.version} is downloaded and ready to install`);
}

/** Where one release's artifact is kept. Versioned, so no build is ever taken for another. */
function stagingDir(version: string): string {
  return path.join(app.getPath('userData'), 'updates', version);
}

/** Version directories in the updater-exclusive cache; never scan app copies or backups elsewhere. */
async function pruneUpdateCache(keepVersion?: string): Promise<void> {
  stillCurrent();
  const root = path.join(app.getPath('userData'), 'updates');
  try {
    // A linked cache root is not authority to recursively clean somebody else's directory.
    const stat = await lstat(root);
    stillCurrent();
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      logWarn('update: cache cleanup skipped because the updates root is not an ordinary directory');
      return;
    }
    const entries = await readdir(root, { withFileTypes: true });
    stillCurrent();
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^\d+\.\d+\.\d+$/.test(entry.name) || entry.name === keepVersion) continue;
      if (isNewer(entry.name, APP_VERSION) && !keepVersion) continue;
      try {
        stillCurrent();
        await rm(path.join(root, entry.name), { recursive: true, force: true });
        stillCurrent();
        logInfo(`update: removed obsolete ${entry.name} download from the update cache`);
      } catch (err) {
        if (err instanceof SupersededPass) throw err;
        // Windows may still have its installer open. Leave it for the next ordinary pass.
        logWarn(`update: obsolete ${entry.name} download is still in use or cannot be removed; cleanup deferred`);
      }
    }
  } catch (err) {
    if (err instanceof SupersededPass) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logWarn('update: cache could not be read; cleanup deferred');
  }
}

/** The SHA-256 of a file already on disk. */
async function fileDigest(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * The artifact a previous run of this app already fetched and proved, or null for anything else.
 *
 * Staging is per version, so this is a question the file system alone can answer and there is no
 * second record of it to fall out of step. The digest is checked again, against the release's
 * own published sums rather than anything this app wrote beside the file: what makes an artifact
 * safe to hand to an installer is that it still matches what the release publishes, and a staged
 * update can sit here for days before anyone quits.
 *
 * Reusing it is not an optimisation. This app lives in the tray and is closed to it, so an
 * update staged on Monday is applied whenever the user next really quits — and without this,
 * every start in between refetched the same hundred megabytes to arrive at the same file.
 */
async function adopt(version: string, name: string, expected: string): Promise<string | null> {
  const file = path.join(stagingDir(version), name);
  if (!existsSync(file)) return null;
  try {
    if ((await fileDigest(file)) !== expected) throw new Error('it is not the published file');
    return file;
  } catch (err) {
    logWarn(`update: the staged ${version} download cannot be reused (${(err as Error).message}); fetching it again`);
    return null;
  }
}

/** The one fact the release API is asked for: which version is newest. */
async function latestVersion(): Promise<string> {
  let response: Response;
  try {
    response = await get(LATEST_RELEASE_API, CHECK_TIMEOUT_MS, {
      accept: 'application/vnd.github+json'
    });
  } catch (err) {
    // GitHub's API refuses unauthenticated calls once an address has spent its hourly quota, and
    // some networks get 403 outright (#1253). The public release page has no such quota.
    if (!/ answered (403|429)$/.test((err as Error).message)) throw err;
    return latestVersionFromPage();
  }
  const body = (await response.json()) as { tag_name?: unknown };
  const version = releaseVersion(body.tag_name);
  if (!version) throw new Error('the latest release has no usable version tag');
  return version;
}

/**
 * The newest release from the public page, for when the API declines: `/releases/latest`
 * redirects to `/releases/tag/v<version>`. A HEAD request reads only where it lands, and only a
 * landing on github.com counts.
 */
async function latestVersionFromPage(): Promise<string> {
  const response = await fetch(`https://github.com/${REPO}/releases/latest`, {
    method: 'HEAD',
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    redirect: 'follow',
    headers: { 'user-agent': `chat-on-steroids/${APP_VERSION}` }
  });
  if (!response.ok) throw new Error(`the release page answered ${response.status}`);
  let landed: URL | null = null;
  try { landed = new URL(response.url); } catch { landed = null; }
  const tag = landed?.origin === 'https://github.com' ? /\/releases\/tag\/([^/]+)$/.exec(landed.pathname)?.[1] : undefined;
  const version = releaseVersion(tag ? decodeURIComponent(tag) : undefined);
  if (!version) throw new Error('the release page named no usable version tag');
  return version;
}

/**
 * The SHA-256 of every artifact in a release, from the `SHA256SUMS.txt` the pipeline publishes
 * beside them (see .github/workflows/release.yml, which generates it with `sha256sum` over the
 * exact files it then uploads).
 *
 * This doubles as the manifest of what a release contains: a name that is not in here is not
 * something to download, and a file whose digest is not in here is not something to run.
 */
async function releaseDigests(version: string): Promise<Map<string, string>> {
  const response = await get(assetUrl(version, 'SHA256SUMS.txt'), CHECK_TIMEOUT_MS);
  const digests = new Map<string, string>();
  for (const line of (await response.text()).split('\n')) {
    // `sha256sum` writes "<64 hex>  <name>", with a binary/text marker on the second space.
    const match = /^([0-9a-f]{64})\s+[*\s]?(\S+)\s*$/.exec(line.trim());
    if (match) digests.set(match[2]!, match[1]!);
  }
  return digests;
}

/** The url of one release asset. Built here, never taken from a response body. */
function assetUrl(version: string, name: string): string {
  return `https://github.com/${REPO}/releases/download/v${encodeURIComponent(version)}/${name}`;
}

async function get(url: string, timeout: number | AbortSignal, headers: Record<string, string> = {}): Promise<Response> {
  const response = await fetch(url, {
    signal: typeof timeout === 'number' ? AbortSignal.timeout(timeout) : timeout,
    redirect: 'follow',
    headers: { 'user-agent': `chat-on-steroids/${APP_VERSION}`, ...headers }
  });
  if (!response.ok) throw new Error(`${new URL(url).pathname.split('/').pop()} answered ${response.status}`);
  return response;
}

/**
 * Fetches one release artifact into this app's own data directory, and proves it is that file.
 *
 * Every url here is built from the tag and the file name rather than read out of a response
 * body, for the same reason `extensionDownloadUrl` does it: the app decides what it downloads,
 * and no field in a reply can point it somewhere else.
 *
 * The artifact is then checked against the release's own published SHA-256, hashed as it
 * arrives so nothing is read twice. A length check would only catch a truncated download; this
 * is a file that becomes an executable installer the moment the app quits, so the bar is the
 * one the release pipeline already publishes for it. Anything that does not match is deleted
 * and staged as nothing.
 *
 * `.part` until it has passed: the rename is what publishes it, so a download that was
 * interrupted or is not the right file can never be handed to an installer.
 */
async function download(version: string, name: string, expected: string): Promise<string> {
  stillCurrent();
  const dir = stagingDir(version);
  // Removing the whole cache used to unlink these entries before writing. Preserve
  // that destination boundary without following a relocated root/version directory.
  for (const directory of [path.dirname(dir), dir]) {
    const entry = await lstat(directory).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    stillCurrent();
    if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) {
      throw new Error('the update staging path must use ordinary directories');
    }
  }
  // Keep the previous verified download and handoff note until a successor is verified.
  // An interrupted transfer owns only this version's .part file, never the entire cache.
  await mkdir(dir, { recursive: true });
  stillCurrent();
  const file = path.join(dir, name);
  // Start with a fresh inode: truncating an existing .part could follow a file link.
  // Non-recursive removal never erases an unexpected directory stored at this name.
  await rm(`${file}.part`, { force: true });
  stillCurrent();
  // Stopped when the connection goes quiet, not when the file is simply large for the line.
  const quiet = new AbortController();
  const stalled = new Error(`downloading ${name} stopped: no data for ${DOWNLOAD_STALL_MS / 1000} seconds`);
  const watch = setTimeout(() => quiet.abort(stalled), DOWNLOAD_STALL_MS);
  const hash = createHash('sha256');
  const signal = AbortSignal.any([quiet.signal, resetSignal.signal]);
  try {
    const response = await get(assetUrl(version, name), signal);
    stillCurrent();
    if (!response.body) throw new Error(`downloading ${name} returned no content`);
    const body = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
    body.on('data', (chunk: Buffer) => { hash.update(chunk); watch.refresh(); });
    await pipeline(body, createWriteStream(`${file}.part`, { flags: 'wx' }), { signal });
  } catch (err) {
    throw quiet.signal.aborted ? stalled : err;
  } finally {
    clearTimeout(watch);
  }
  stillCurrent();
  const digest = hash.digest('hex');
  if (digest !== expected) {
    await rm(`${file}.part`, { force: true });
    throw new Error(`${name} is not the published file: sha256 ${digest} instead of ${expected}`);
  }
  await rename(`${file}.part`, file);
  return file;
}

/**
/**
 * Records that the user pressed Install, and says whether there was anything to install.
 *
 * It deliberately installs nothing itself. The handoff belongs at the end of the ordinary
 * shutdown sequence and nowhere else: that is what guarantees the bridge has drained, the child
 * processes are gone and every durable write has landed before an installer starts replacing
 * files underneath them. All this does is record that the user asked — which is also what makes
 * the difference between an update applied on the way out of a quit the user wanted for other
 * reasons, and one they are waiting to come back from.
 *
 * The caller quits. This module still never does.
 */
export function markInstallOnQuit(expectedVersion?: string): boolean {
  if (!staged || (expectedVersion !== undefined && staged.version !== expectedVersion)) return false;
  runAfterInstall = true;
  if (status.notInstalled) set({ notInstalled: null });
  return true;
}

/**
 * Hands a staged update to the platform, during the quit this app is already performing.
 *
 * This is the only thing that installs anything, and it runs at the end of the shutdown
 * sequence — after the bridge, the child processes and every durable flush — so the version the
 * user next starts is the new one and nothing was interrupted to achieve that.
 *
 * Windows gets the NSIS installer in silent mode. It is a per-user install by default
 * (electron-builder.yml sets `perMachine: false`), so `/S` needs no elevation and shows no prompt.
 * But the installer lets people choose the folder, and in one an administrator created (a custom
 * D:\\ path, C:\\Program Files) the silent installer stops on its access step for lack of rights,
 * with nothing said (#1490). There it is started through Windows' own permission prompt instead.
 * Detached, because this process is about to stop existing.
 *
 * An AppImage has no installer: the file that is running is the whole application, so the update
 * is a rename over it. A rename rather than a copy, because the running AppImage is mounted from
 * that path — writing through it would corrupt the process that is still shutting down, while a
 * rename gives the new build a new inode and leaves the old one alive until it exits.
 */
/**
 * Whether the installer's own first step will succeed without an administrator.
 *
 * Every install and update re-grants the Chromium sandbox read access on the app folder
 * (scripts/windows-installer-acl.nsh). Changing a folder's permissions needs more than writing
 * files into it: in a folder an administrator created, a user may write but not re-grant, and the
 * silent installer then stops on that step with nothing said (#1490). So the app repeats exactly
 * that idempotent grant first. An icacls exit code means the installer would fail the same way;
 * an icacls that cannot start at all says nothing, and the update keeps the silent path.
 */
const probeInstallFolder = (folder: string): Promise<boolean> => new Promise(resolve => {
  const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
  execFile(icacls, [folder, '/grant', '*S-1-15-2-2:(OI)(CI)(RX)', '/Q'], { windowsHide: true, timeout: 15_000 },
    err => resolve(!err || typeof (err as NodeJS.ErrnoException & { code?: unknown }).code !== 'number'));
});
let installFolderAccess = probeInstallFolder;

/** Test seam: answers whether the installer could re-grant the app folder's access by itself. */
export function setInstallFolderAccessForTests(probe: (folder: string) => Promise<boolean>): void {
  installFolderAccess = probe;
}

/**
 * Starts the installer through Windows' permission prompt and resolves once Windows has an answer:
 * true when the elevated installer started. Detached, PowerShell gets no console and runs nothing;
 * attached, it ends with this app, so the handoff waits here. The installer Windows starts is not
 * this app's child and outlives it (#1492, measured on the Windows VM 2026-10-15). Unanswered after
 * ten minutes, the prompt is withdrawn so a hidden, quitting app cannot hold the next start.
 */
/** How long the quitting app waits for an answer to Windows' permission prompt. */
export const ELEVATION_ANSWER_MS = 10 * 60_000;

function startElevated(file: string, args: string[]): Promise<boolean> {
  return new Promise(resolve => {
    const prompt = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
      `Start-Process -FilePath ${powershellLiteral(file)} -ArgumentList ${args.map(powershellLiteral).join(',')} -Verb RunAs`],
      { stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => { prompt.kill(); resolve(false); }, ELEVATION_ANSWER_MS);
    const settle = (started: boolean) => { clearTimeout(timer); resolve(started); };
    prompt.on('error', (err: Error) => { logWarn(`update: the permission prompt did not start: ${err.message}`); settle(false); });
    prompt.on('exit', (code: number | null) => settle(code === 0));
  });
}

/** The version this quit installs for a person waiting to get the app back, or null. */
export function installingVersion(): string | null {
  return staged && runAfterInstall ? staged.version : null;
}

/** What the handoff is doing now, for the app's "Installing" window (update-progress.ts). */
export type UpdateHandoffStep = 'permission' | 'installer';
let handoffStep: (step: UpdateHandoffStep) => void = () => undefined;
export function onUpdateHandoffStep(listener: (step: UpdateHandoffStep) => void): void {
  handoffStep = listener;
}

/**
 * A shown installer takes over from the app's Installing window: the app waits for it, so nothing
 * on screen goes blank in between (measured on Windows: seconds to minutes until it showed).
 */
let installerTakeover: () => Promise<void> = async () => undefined;
export function onInstallerTakeover(wait: () => Promise<void>): void {
  installerTakeover = wait;
}

export async function applyStagedUpdate(): Promise<void> {
  const ready = staged;
  const relaunch = runAfterInstall;
  staged = null;
  runAfterInstall = false;
  if (!ready) return;
  try {
    if ((await fileDigest(ready.file)) !== ready.digest) throw new Error('the staged artifact changed after verification');
    if (ready.kind === 'installer') {
      // `--updated` tells the assisted NSIS installer this is an upgrade of the install it
      // already owns, so it keeps the location and the shortcuts instead of asking about them.
      // `--force-run` is added only when the user pressed Install and is waiting for the app to
      // come back; an update applied on the way out of an ordinary quit must not reopen it.
      // That person also sees the installer's progress window, which closes and starts the app
      // by itself (scripts/windows-installer-acl.nsh); before 2.1.38 the app just vanished for
      // about 100 s. An ordinary quit stays silent.
      const args = relaunch ? ['--updated', '--force-run'] : ['/S', '--updated'];
      const elevate = process.platform === 'win32' && !(await installFolderAccess(path.dirname(process.execPath)));
      await writeFile(handoffNote(), JSON.stringify({ version: ready.version, at: Date.now() })).catch(() => undefined);
      if (elevate) {
        logInfo(`update: the install folder needs an administrator; Windows asks for permission to install ${ready.version}`);
        handoffStep('permission');
        if (!(await startElevated(ready.file, args))) {
          logWarn(`update: Windows did not give permission, so ${ready.version} was not installed; the next start says so`);
          return;
        }
        handoffStep('installer');
        if (relaunch) await installerTakeover();
      } else {
        handoffStep('installer');
        // windowsHide would hide the installer's own window as well (measured on Windows).
        const installer = spawn(ready.file, args, { detached: true, stdio: 'ignore', windowsHide: !relaunch });
        // An installer that cannot start reports it asynchronously, and an unhandled 'error' on a
        // child process would take the quit down with it.
        installer.on('error', (err: Error) => logWarn(`the ${ready.version} installer did not start: ${err.message}`));
        installer.unref();
        if (relaunch) await installerTakeover();
      }
    } else {
      const next = `${ready.target}.new`;
      await copyFile(ready.file, next);
      await chmod(next, 0o755);
      await rename(next, ready.target);
      handoffStep('installer');
      // No installer to hand the "start it again" to, so this process arranges its own successor.
      // Electron spawns it as this one exits, which is the app.exit() that ends the shutdown.
      if (relaunch) app.relaunch({ execPath: ready.target });
    }
    logInfo(
      relaunch
        ? `update: installing ${ready.version} now; the app starts itself again as the new version`
        : `update: ${ready.version} handed over; the next start of this app is the new version`
    );
  } catch (err) {
    // Nothing is retried and nothing is left half-applied. The next app start checks again.
    logWarn(`could not apply the staged ${ready.version} update: ${(err as Error).message}`);
  }
}

/** Test seam: forgets the pass, the staged file and everything reported about them. */
export function resetUpdateForTests(): void {
  generation += 1;
  resetSignal.abort();
  resetSignal = new AbortController();
  installFolderAccess = probeInstallFolder;
  status = CLEAR;
  staged = null;
  pass = null;
  runAfterInstall = false;
  listeners.clear();
  if (recheck) clearInterval(recheck);
  if (retry) clearTimeout(retry);
  recheck = null; retry = null; failures = 0;
}
