#!/usr/bin/env node
/**
 * Appends the source inventory of a new sharp / sharp-libvips release to docs/licenses/native/sources.json
 * and writes the matching sections of COMPONENT-NOTICES.txt (#2453).
 *
 *   node scripts/update-native-sources.mjs --sharp 0.35.6 --libvips v1.3.5 --win v8.18.8 \
 *     --previous-libvips v1.3.3 --mxe-branch llvm-mingw-20261105 --unix-rust-dist 2026-11-28 --win-rust-dist 2026-11-05 [--apply]
 *
 * Without --apply it downloads and checks everything and prints the plan, changing no file.
 *
 * Where each fact comes from (the inventory is cumulative: old entries stay, new ones are appended):
 *  - Unix component archives: `build/posix.sh` and `versions.properties` of the sharp-libvips tag.
 *  - Windows component archives: the checksums in the build-win64-mxe recipes and its MXE base. A component whose Unix
 *    archive has a checksum the Windows recipes also name is one entry for all targets; any other is reported to be
 *    added by hand.
 *  - Rust crates: the registry crates of librsvg's own Cargo.lock (the build records `Locking 0 packages`, so it is
 *    used as shipped) and the crates vendored in the dated rust-src archives.
 *  - Notices: for archives and crates, the license-like files of the archive, in the format of the existing sections.
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fetchWithRetry } from './fetch-retry.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nativeDirectory = path.join(root, 'docs', 'licenses', 'native');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const SECTION_RULE = '='.repeat(80);

/** The files an archive contributes to COMPONENT-NOTICES.txt: license-like names, nothing else. */
export const NOTICE_NAME = /^(license|licence|copying|copyright|notice|authors|patents|ftl|unlicense)([-_. ].*)?$/i;
export const isNoticeFile = name => NOTICE_NAME.test(name.split('/').at(-1));

export function renderSection(entry, files) {
  const lines = [SECTION_RULE, `${entry.id} ${entry.version}`, `Source: ${entry.url}`, `Source SHA-256: ${entry.sha256}`, ''];
  for (const [name, text] of files) lines.push(`--- ${name} ---`, text, '');
  return lines.join('\n') + '\n';
}

/** Registry packages (name, version, checksum) of a Cargo.lock. */
export function parseCargoLock(text) {
  const crates = [];
  for (const block of text.split('[[package]]').slice(1)) {
    const field = key => new RegExp(`^${key} = "([^"]*)"`, 'm').exec(block)?.[1];
    if (field('source')?.startsWith('registry+') && field('checksum')) crates.push({ name: field('name'), version: field('version'), sha256: field('checksum') });
  }
  return crates;
}

/** `VERSION_X=1.2` lines. */
export function parseVersions(text) {
  return Object.fromEntries([...text.matchAll(/^VERSION_([A-Z0-9_]+)=(\S+)$/gm)].map(match => [match[1], match[2]]));
}

/** Expands the shell templates of posix.sh's download URLs. */
export function expandUrl(template, versions) {
  return template
    .replace(/\$\(without_patch \$VERSION_([A-Z0-9_]+)\)/g, (_, name) => versions[name].split('.').slice(0, 2).join('.'))
    .replace(/\$\(without_prerelease \$VERSION_([A-Z0-9_]+)\)/g, (_, name) => versions[name].split('-')[0])
    .replace(/\$\{VERSION_([A-Z0-9_]+)\/\/\.\/([^}]*)\}/g, (_, name, to) => versions[name].replaceAll('.', to))
    .replace(/\$\{VERSION_([A-Z0-9_]+)\}/g, (_, name) => versions[name])
    .replace(/\$VERSION_([A-Z0-9_]+)/g, (_, name) => versions[name]);
}

/** `${DEPS}/<dir>` download lines of posix.sh: directory name -> URL template. */
export function posixDownloads(script) {
  const downloads = new Map();
  for (const match of script.matchAll(/\$CURL (https:\/\/.+?) \| tar \S+ \$\{DEPS\}\/([a-z0-9-]+)/g)) downloads.set(match[2], match[1]);
  return downloads;
}

/** GitLab answers HTTP 406 to scripted archive downloads; the byte-for-byte tag archive of the GitHub mirror is recorded instead. */
export const mirrored = url => url.replace(/^https:\/\/gitlab\.freedesktop\.org\/fontconfig\/fontconfig\/-\/archive\/([^/]+)\/.*$/, 'https://github.com/fontconfig/fontconfig/archive/refs/tags/$1.tar.gz');

/** The patches posix.sh applies, by the project they are for. */
export const PATCH_IDS = [[/libultrahdr/, 'uhdr-platform-detection'], [/mozjpeg/, 'mozjpeg-simd-fdct'], [/glib-without-gregex/, 'glib-without-gregex'], [/libvips-cpp-soversion/, 'libvips-cpp-soversion']];
export const posixPatches = script => [...script.matchAll(/\$CURL (https:\/\/\S+) \| patch/g)].map(match => match[1]);

/** Where the Windows recipes download a component the Unix recipe fetches from somewhere else. The checksum check decides. */
export const WINDOWS_URLS = {
  png: version => `https://downloads.sourceforge.net/project/libpng/libpng16/${version}/libpng-${version}.tar.xz`,
  freetype: version => `https://downloads.sourceforge.net/project/freetype/freetype2/${version}/freetype-${version}.tar.xz`,
  fontconfig: version => `https://gitlab.freedesktop.org/api/v4/projects/890/packages/generic/fontconfig/${version}/fontconfig-${version}.tar.xz`,
  harfbuzz: version => `https://github.com/harfbuzz/harfbuzz/releases/download/${version}/harfbuzz-${version}.tar.xz`
};

/** Inventory id and posix.sh directory of every versioned component. */
export const COMPONENTS = [
  ['proxy-libintl', 'proxy-libintl', 'PROXY_LIBINTL'], ['zlib-ng', 'zlib-ng', 'ZLIB_NG'], ['ffi', 'ffi', 'FFI'], ['glib', 'glib', 'GLIB'],
  ['xml2', 'xml2', 'XML2'], ['exif', 'exif', 'EXIF'], ['lcms', 'lcms', 'LCMS'], ['aom', 'aom', 'AOM'], ['heif', 'heif', 'HEIF'],
  ['jpeg', 'jpeg', 'MOZJPEG'], ['png', 'png', 'PNG'], ['imagequant', 'imagequant', 'IMAGEQUANT'], ['webp', 'webp', 'WEBP'], ['tiff', 'tiff', 'TIFF'],
  ['highway', 'highway', 'HIGHWAY'], ['freetype', 'freetype', 'FREETYPE'], ['expat', 'expat', 'EXPAT'], ['archive', 'archive', 'ARCHIVE'],
  ['fontconfig', 'fontconfig', 'FONTCONFIG'], ['harfbuzz', 'harfbuzz', 'HARFBUZZ'], ['pixman', 'pixman', 'PIXMAN'], ['cairo', 'cairo', 'CAIRO'],
  ['fribidi', 'fribidi', 'FRIBIDI'], ['pango', 'pango', 'PANGO'], ['rsvg', 'rsvg', 'RSVG'], ['cgif', 'cgif', 'CGIF'], ['uhdr', 'uhdr', 'UHDR'], ['vips', 'vips', 'VIPS']
];

/** Temporary files being written now, so a signal can remove them too. */
export const pendingTemporaries = new Set();

export async function writeAtomic(file, data, remove = (target, options) => fs.rm(target, options)) {
  const temporary = `${file}.${process.pid}.tmp`;
  pendingTemporaries.add(temporary);
  try {
    await fs.writeFile(temporary, data);
    await fs.rename(temporary, file);
  } finally {
    // After a rename the temporary name is gone; after a failure it is ours to remove, and the original error stays.
    // Registered until the removal has finished: a signal that arrives during it still finds the file.
    await remove(temporary, { force: true, recursive: true }).catch(() => undefined);
    pendingTemporaries.delete(temporary);
  }
}

/** The recipe's versions.properties of one release; an HTTP error is an error, not an empty list. */
export async function loadVersions(url, fetchImpl = fetchWithRetry) {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return parseVersions(await response.text());
}

/** What COMPONENT-NOTICES.txt already holds, keyed by archive checksum (two archives can share an id and version). */
export function noticeState(text) {
  return {
    checksums: new Set([...text.matchAll(/^(?:Source )?SHA-256: ([0-9a-f]{64})$/gm)].map(match => match[1])),
    evidence: new Set([...text.matchAll(/^(crate-[^\n/]+)\/SOURCE-HEADER-EVIDENCE\.rs$/gm)].map(match => match[1]))
  };
}

/** A supplement covers one crate release: crate ids carry their version, so the prefix of its id names exactly one archive. */
export function needsSection(source, state, supplements) {
  if (!['archive', 'rust-crate'].includes(source.type) || state.checksums.has(source.sha256)) return false;
  return !(source.type === 'rust-crate' && supplements.some(item => item.id.split('/')[0] === source.id));
}

/**
 * The notices go first and the inventory, which carries their hash, last. A run that stops between the two is repaired by
 * running it again: sections are matched by checksum, so none is added twice, and the hash is always recomputed.
 */
export async function publish(directory, notices, inventory, write = writeAtomic) {
  await write(path.join(directory, 'COMPONENT-NOTICES.txt'), notices);
  inventory.componentNoticesSha256 = sha256(Buffer.from(notices));
  await write(path.join(directory, 'sources.json'), JSON.stringify(inventory, null, 2) + '\n');
}

/** A signal ends the process without running `finally`, so the extraction directory and any write in flight are removed on SIGINT and SIGTERM as well. */
export function removeOnSignal(work, processLike = process, remove = fsSync.rmSync, exit = code => process.exit(code)) {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    processLike.once(signal, () => {
      for (const temporary of pendingTemporaries) remove(temporary, { force: true });
      remove(work, { recursive: true, force: true });
      exit(code);
    });
  }
}

async function download(url, cache, name = createHash('sha256').update(url).digest('hex')) {
  const file = path.join(cache, name);
  try { return await fs.readFile(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const response = await fetchWithRetry(url, { timeoutMs: 600_000, headers: { 'User-Agent': 'chat-on-steroids-native-sources' } });
  if (!response.ok) throw new Error(`Download failed: ${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  // Published only once complete: an interrupted run must not leave a partial file that the next run takes for a cache hit.
  await writeAtomic(file, bytes);
  return bytes;
}

async function github(apiPath) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'chat-on-steroids-native-sources', ...(process.env.GH_TOKEN ? { Authorization: `Bearer ${process.env.GH_TOKEN}` } : {}) };
  const response = await fetchWithRetry(`https://api.github.com${apiPath}`, { headers });
  if (!response.ok) throw new Error(`GitHub ${apiPath}: HTTP ${response.status}`);
  return response.json();
}
const commitOf = async (repo, ref) => (await github(`/repos/${repo}/commits/${ref}`)).sha;

/** Unpacks an archive into a fresh directory; `names` are its files in archive order, which the notices keep. */
async function unpack(bytes, work) {
  const directory = await fs.mkdtemp(path.join(work, 'x-'));
  const archive = path.join(directory, '.archive');
  await fs.writeFile(archive, bytes);
  const listing = spawnSync('tar', ['-tf', archive], { stdio: 'pipe', maxBuffer: 1 << 28 });
  const result = spawnSync('tar', ['-xf', archive, '-C', directory], { stdio: 'pipe' });
  if (listing.status !== 0 || result.status !== 0) throw new Error(`tar failed: ${listing.stderr}${result.stderr}`);
  await fs.rm(archive);
  const names = listing.stdout.toString('utf8').split('\n').filter(name => name && !name.endsWith('/'));
  return { path: directory, names };
}

async function* walk(directory, prefix = '') {
  for (const item of await fs.readdir(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory()) yield* walk(path.join(directory, item.name), relative);
    else if (item.isFile()) yield relative;
  }
}

async function noticeFiles(directory) {
  const names = [];
  for (const name of directory.names) if (isNoticeFile(name)) names.push(name);
  const files = [];
  for (const name of names) {
    try {
      // A symlink to another notice file is not a notice file of its own.
      if (!(await fs.lstat(path.join(directory.path, name))).isFile()) continue;
      files.push([name, (await fs.readFile(path.join(directory.path, name))).toString('utf8')]);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return files;
}

const EVIDENCE = 'SOURCE-HEADER-EVIDENCE.rs';
/**
 * A crate that ships no license file but declares MPL-2.0 carries the license in its source headers: those headers of
 * the first sources that have one are recorded as the evidence, as for the earlier selectors releases.
 */
async function headerEvidence(source, directory) {
  const root = directory.names[0]?.split('/')[0];
  const manifest = root ? await fs.readFile(path.join(directory.path, root, 'Cargo.toml'), 'utf8').catch(() => '') : '';
  if (!/^license = "MPL-2\.0"/m.test(manifest)) return null;
  const pieces = [];
  for (const name of directory.names.filter(item => item.endsWith('.rs'))) {
    const text = await fs.readFile(path.join(directory.path, name), 'utf8');
    if (/Mozilla Public\s+(?:\*\s*)?License/.test(text)) pieces.push(text);
    if (pieces.length === 3) break;
  }
  if (pieces.length === 0) return null;
  return [SECTION_RULE, `${source.id}/${EVIDENCE}`, `Source: ${source.url}`, `SHA-256: ${source.sha256}`, '', ...pieces, ''].join('\n') + '\n';
}

const fileName = (id, url, extension) => `${id}-${sha256(url).slice(0, 8)}${extension}`;
const extensionOf = url => (/\.(tar\.(?:gz|xz|bz2)|tgz|crate|patch)(?:$|\?)/.exec(url)?.[0].replace(/\?.*/, '') ?? '.tar.gz');

async function main() {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'native-sources-'));
  removeOnSignal(work);
  try { await run(work); } finally { await fs.rm(work, { recursive: true, force: true }); }
}

async function run(work) {
  const args = {};
  for (let index = 2; index < process.argv.length; index++) {
    if (!process.argv[index].startsWith('--')) continue;
    const key = process.argv[index].slice(2);
    const value = process.argv[index + 1];
    if (value === undefined || value.startsWith('--')) args[key] = true; else { args[key] = value; index++; }
  }
  for (const need of ['sharp', 'libvips', 'previous-libvips', 'win', 'mxe-branch', 'unix-rust-dist', 'win-rust-dist']) if (!args[need]) throw new Error(`--${need} is required`);
  const apply = args.apply === true;
  const cache = args.cache || path.join(os.tmpdir(), 'native-sources-cache');
  await fs.mkdir(cache, { recursive: true });
  const inventoryPath = path.join(nativeDirectory, 'sources.json');
  const inventory = JSON.parse(await fs.readFile(inventoryPath, 'utf8'));
  const known = new Set(inventory.sources.map(source => source.url));
  const knownIds = new Set(inventory.sources.map(source => `${source.id} ${source.version}`));
  const added = [];
  const todo = [];
  const add = async (entry, { extension = extensionOf(entry.url), bytes, force = false } = {}) => {
    if (known.has(entry.url) || (!force && knownIds.has(`${entry.id} ${entry.version}`))) return null;
    const body = bytes ?? await download(entry.url, cache);
    if (entry.sha256 && entry.sha256 !== sha256(body)) throw new Error(`Checksum differs from the expected one: ${entry.url}`);
    const complete = { id: entry.id, url: entry.url, version: entry.version, type: entry.type, sha256: sha256(body), targets: entry.targets, file: fileName(entry.id, entry.url, extension), bytes: body.length };
    inventory.sources.push(complete);
    known.add(entry.url);
    added.push({ entry: complete, body });
    return complete;
  };

  // 1. Packages the inventory must agree with.
  const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
  for (const name of Object.keys(inventory.packages)) inventory.packages[name] = lock.packages[`node_modules/${name}`].version;

  // 2. Build repositories.
  const slvCommit = await commitOf('lovell/sharp-libvips', args.libvips);
  const winCommit = await commitOf('libvips/build-win64-mxe', args.win);
  const mxeCommit = await commitOf('kleisauke/mxe', args['mxe-branch']);
  const sharpCommit = await commitOf('lovell/sharp', `v${args.sharp}`);
  const archiveOf = (repo, sha) => `https://github.com/${repo}/archive/${sha}.tar.gz`;
  await add({ id: 'sharp-libvips-build', url: archiveOf('lovell/sharp-libvips', slvCommit), version: `${args.libvips}@${slvCommit}`, type: 'build-repo', targets: ['darwin', 'linux'] });
  await add({ id: 'libvips-windows-build', url: archiveOf('libvips/build-win64-mxe', winCommit), version: `${args.win}@${winCommit}`, type: 'build-repo', targets: ['win32'] });
  await add({ id: 'windows-mxe', url: archiveOf('kleisauke/mxe', mxeCommit), version: mxeCommit, type: 'build-repo', targets: ['win32'] });
  await add({ id: 'sharp-source', url: archiveOf('lovell/sharp', sharpCommit), version: `${args.sharp}@${sharpCommit}`, type: 'build-repo', targets: ['win32', 'linux', 'darwin'] });

  // 3. Unix component archives from the recipe, Windows checksums from its recipes.
  const slvDirectory = await unpack(await download(archiveOf('lovell/sharp-libvips', slvCommit), cache), work);
  const slvRoot = path.join(slvDirectory.path, (await fs.readdir(slvDirectory.path))[0]);
  const versions = parseVersions(await fs.readFile(path.join(slvRoot, 'versions.properties'), 'utf8'));
  const previousVersions = await loadVersions(`https://raw.githubusercontent.com/lovell/sharp-libvips/${args['previous-libvips']}/versions.properties`);
  const downloads = posixDownloads(await fs.readFile(path.join(slvRoot, 'build', 'posix.sh'), 'utf8'));
  const winChecksums = new Set();
  let mxeRoot = '';
  for (const [index, bytes] of [await download(archiveOf('libvips/build-win64-mxe', winCommit), cache), await download(archiveOf('kleisauke/mxe', mxeCommit), cache)].entries()) {
    const directory = (await unpack(bytes, work)).path;
    if (index === 1) mxeRoot = path.join(directory, (await fs.readdir(directory))[0]);
    for await (const name of walk(directory)) if (name.endsWith('.mk')) for (const match of (await fs.readFile(path.join(directory, name), 'utf8')).matchAll(/_CHECKSUM\s*:?=\s*([0-9a-f]{64})/g)) winChecksums.add(match[1]);
  }
  // The Windows toolchain runtimes named by the MXE base: llvm-mingw's LLVM and the pinned mingw-w64 commit.
  const mxeFile = name => fs.readFile(path.join(mxeRoot, 'plugins', 'llvm-mingw', name), 'utf8');
  const llvmMingw = /\$\(PKG\)_VERSION\s*:=\s*(\d+)/.exec(await mxeFile('llvm-mingw.mk'))?.[1];
  const mingwShort = /^mingw-w64_VERSION\s*:=\s*([0-9a-f]+)/m.exec(await mxeFile('overrides.mk'))?.[1];
  const llvmTag = /LLVM_VERSION:=(llvmorg-[0-9.]+)/.exec(await (await fetchWithRetry(`https://raw.githubusercontent.com/mstorsjo/llvm-mingw/${llvmMingw}/build-llvm.sh`)).text())?.[1];
  if (!llvmMingw || !mingwShort || !llvmTag) throw new Error('Could not read the llvm-mingw or mingw-w64 versions from the MXE base');
  const llvmVersion = llvmTag.replace('llvmorg-', '');
  await add({ id: 'llvm-runtime-source', url: `https://github.com/llvm/llvm-project/releases/download/${llvmTag}/llvm-project-${llvmVersion}.src.tar.xz`, version: llvmVersion, type: 'runtime-source', targets: ['win32'] });
  await add({ id: 'mingw-runtime-source', url: `https://github.com/mingw-w64/mingw-w64/tarball/${mingwShort}/mingw-w64-mingw-w64-${mingwShort}.tar.gz`,
    version: await commitOf('mingw-w64/mingw-w64', mingwShort), type: 'runtime-source', targets: ['win32'] });
  for (const [id, directory, key] of COMPONENTS) {
    const version = versions[key];
    if (previousVersions[key] === version) continue;
    const template = downloads.get(directory);
    if (!template || !version) { todo.push(`${id}: no download line or version in the recipe`); continue; }
    const version_ = version;
    const url = mirrored(expandUrl(template, versions));
    const body = await download(url, cache);
    const sharedWithWindows = winChecksums.has(sha256(body));
    await add({ id, url, version: version_, type: 'archive', targets: sharedWithWindows ? ['win32', 'linux', 'darwin'] : ['linux', 'darwin'] }, { bytes: body });
    if (sharedWithWindows) continue;
    const windowsUrl = WINDOWS_URLS[id]?.(version_);
    const windowsBody = windowsUrl ? await download(windowsUrl, cache) : null;
    if (windowsBody && winChecksums.has(sha256(windowsBody))) await add({ id, url: windowsUrl, version: version_, type: 'archive', targets: ['win32'] }, { bytes: windowsBody, force: true });
    else todo.push(`${id} ${version_}: no Windows archive matches the Windows recipes' checksums; add its Windows source by hand`);
  }

  for (const url of posixPatches(await fs.readFile(path.join(slvRoot, 'build', 'posix.sh'), 'utf8'))) {
    const id = PATCH_IDS.find(([pattern]) => pattern.test(url))?.[1];
    const version = /\b([0-9a-f]{40})\b/.exec(url)?.[1];
    if (!id || !version) { todo.push(`Unknown patch in the recipe: ${url}`); continue; }
    await add({ id, url, version, type: 'patch', targets: ['darwin', 'linux'] }, { extension: '.patch' });
  }

  // 4. Rust standard-library sources and the crates.
  const rustVersion = async dist => {
    const toml = (await (await fetchWithRetry(`https://static.rust-lang.org/dist/${dist}/channel-rust-nightly.toml`)).text());
    const match = /\[pkg\.rustc\]\s*\nversion = "(\d+\.\d+\.\d+)-nightly \(([0-9a-f]+) /.exec(toml);
    if (!match) throw new Error(`No nightly version in the ${dist} manifest`);
    return `${match[1]}-nightly-${match[2]}`;
  };
  const crates = new Map();
  const wantCrate = (name, version, checksum, targets) => {
    const id = `crate-${name}-${version}`;
    const have = crates.get(id);
    if (have) { have.targets = [...new Set([...have.targets, ...targets])]; return; }
    crates.set(id, { name, version, checksum, targets });
  };
  for (const [id, dist, targets] of [['rust-unix-standard-library', args['unix-rust-dist'], ['linux', 'darwin']], ['rust-windows-standard-library', args['win-rust-dist'], ['win32']]]) {
    const url = `https://static.rust-lang.org/dist/${dist}/rust-src-nightly.tar.xz`;
    const body = await download(url, cache);
    await add({ id, url, version: await rustVersion(dist), type: 'runtime-source', targets }, { bytes: body });
    const directory = (await unpack(body, work)).path;
    const vendor = path.join(directory, 'rust-src-nightly', 'rust-src', 'lib', 'rustlib', 'src', 'rust', 'library', 'vendor');
    for (const item of await fs.readdir(vendor)) {
      const match = /^(.+?)-(\d+\.\d+\.\d+.*)$/.exec(item);
      const checksum = JSON.parse(await fs.readFile(path.join(vendor, item, '.cargo-checksum.json'), 'utf8')).package;
      if (match && checksum) wantCrate(match[1], match[2], checksum, targets);
    }
  }
  const rsvg = added.find(({ entry }) => entry.id === 'rsvg')?.entry ?? inventory.sources.findLast(source => source.id === 'rsvg');
  const rsvgDirectory = (await unpack(await download(rsvg.url, cache), work)).path;
  const rsvgRoot = path.join(rsvgDirectory, (await fs.readdir(rsvgDirectory))[0]);
  for (const crate of parseCargoLock(await fs.readFile(path.join(rsvgRoot, 'Cargo.lock'), 'utf8'))) wantCrate(crate.name, crate.version, crate.sha256, ['darwin', 'linux', 'win32']);
  const crateIds = [...crates.keys()].sort();
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < crateIds.length) {
      const id = crateIds[next++];
      const crate = crates.get(id);
      const url = `https://static.crates.io/crates/${crate.name}/${crate.name}-${crate.version}.crate`;
      if (known.has(url)) { const old = inventory.sources.find(source => source.url === url); old.targets = [...new Set([...old.targets, ...crate.targets])]; continue; }
      const body = await download(url, cache);
      if (sha256(body) !== crate.checksum) throw new Error(`${id}: the crate does not match its lock checksum`);
      await add({ id, url, version: crate.version, type: 'rust-crate', sha256: crate.checksum, targets: crate.targets }, { bytes: body });
    }
  }));

  // 5. Notice sections for every archive and crate that has none yet.
  const text = await fs.readFile(path.join(nativeDirectory, 'COMPONENT-NOTICES.txt'), 'utf8');
  const state = noticeState(text);
  // A run interrupted after the notices were written: its evidence sections exist, so only the supplement entries are missing.
  for (const source of inventory.sources) {
    if (source.type === 'rust-crate' && state.evidence.has(source.id) && !inventory.noticeSupplements.some(item => item.id === `${source.id}/${EVIDENCE}`))
      inventory.noticeSupplements.push({ id: `${source.id}/${EVIDENCE}`, url: source.url, sha256: source.sha256 });
  }
  const sections = [];
  const without = [];
  for (const source of inventory.sources) {
    if (!needsSection(source, state, inventory.noticeSupplements)) continue;
    const body = added.find(item => item.entry.url === source.url)?.body ?? await download(source.url, cache);
    const directory = await unpack(body, work);
    const files = await noticeFiles(directory);
    if (files.length > 0) { sections.push(renderSection(source, files)); continue; }
    const evidence = await headerEvidence(source, directory);
    if (evidence) { sections.push(evidence); inventory.noticeSupplements.push({ id: `${source.id}/${EVIDENCE}`, url: source.url, sha256: source.sha256 }); }
    else without.push(`${source.id} ${source.version}`);
  }
  if (without.length) todo.push(`No license-like file in: ${without.join(', ')}; add each to noticeSupplements by hand`);

  console.log(`${added.length} new inventory entries, ${sections.length} new notice sections, ${crates.size} crates considered.`);
  for (const line of todo) console.log(`TODO: ${line}`);
  if (!apply) return;
  const notices = text.replace(/\n*$/, '\n') + (sections.length ? '\n' + sections.join('\n') : '');
  await publish(nativeDirectory, notices, inventory);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
