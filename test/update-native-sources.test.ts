import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
// @ts-expect-error The helper is a plain Node script without type declarations.
import * as script from '../scripts/update-native-sources.mjs';

const { expandUrl, parseVersions, parseCargoLock, posixDownloads, posixPatches, isNoticeFile, renderSection, mirrored,
  writeAtomic, loadVersions, noticeState, needsSection, publish, removeOnSignal, pendingTemporaries } = script as {
  expandUrl: (template: string, versions: Record<string, string>) => string;
  parseVersions: (text: string) => Record<string, string>;
  parseCargoLock: (text: string) => Array<{ name: string; version: string; sha256: string }>;
  posixDownloads: (script: string) => Map<string, string>;
  posixPatches: (script: string) => string[];
  isNoticeFile: (name: string) => boolean;
  renderSection: (entry: Record<string, string>, files: Array<[string, string]>) => string;
  mirrored: (url: string) => string;
  writeAtomic: (file: string, data: string | Buffer, remove?: (target: string, options: unknown) => Promise<void>) => Promise<void>;
  loadVersions: (url: string, fetchImpl: (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>) => Promise<Record<string, string>>;
  noticeState: (text: string) => { checksums: Set<string>; evidence: Set<string> };
  needsSection: (source: Record<string, string>, state: { checksums: Set<string>; evidence: Set<string> }, supplements: Array<{ id: string }>) => boolean;
  publish: (directory: string, notices: string, inventory: Record<string, unknown>, write?: (file: string, data: string) => Promise<void>) => Promise<void>;
  pendingTemporaries: Set<string>;
  removeOnSignal: (work: string, processLike: EventEmitter, remove: (work: string, options: unknown) => void, exit: (code: number) => void) => void;
};
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('native source inventory update (#2453)', () => {
  const versions = parseVersions('VERSION_GLIB=2.91.0\nVERSION_EXPAT=2.11.0\nVERSION_FREETYPE=2.15.0\nVERSION_VIPS=8.18.8-rc1\nVERSION_FONTCONFIG=2.18.4\n# VERSION_X=1\n');

  it('reads versions.properties lines', () => {
    expect(versions).toMatchObject({ GLIB: '2.91.0', EXPAT: '2.11.0', VIPS: '8.18.8-rc1' });
    expect(versions).not.toHaveProperty('X');
  });
  it('expands the shell templates of the recipe URLs', () => {
    expect(expandUrl('https://download.gnome.org/sources/glib/$(without_patch $VERSION_GLIB)/glib-${VERSION_GLIB}.tar.xz', versions))
      .toBe('https://download.gnome.org/sources/glib/2.91/glib-2.91.0.tar.xz');
    expect(expandUrl('https://github.com/libexpat/libexpat/releases/download/R_${VERSION_EXPAT//./_}/expat-${VERSION_EXPAT}.tar.xz', versions))
      .toBe('https://github.com/libexpat/libexpat/releases/download/R_2_11_0/expat-2.11.0.tar.xz');
    expect(expandUrl('https://github.com/freetype/freetype/archive/VER-${VERSION_FREETYPE//./-}.tar.gz', versions))
      .toBe('https://github.com/freetype/freetype/archive/VER-2-15-0.tar.gz');
    expect(expandUrl('https://x/vips-$(without_prerelease $VERSION_VIPS).tar.xz', versions)).toBe('https://x/vips-8.18.8.tar.xz');
  });
  it('finds each component download and each patch in posix.sh', () => {
    const recipe = [
      '$CURL https://download.gnome.org/sources/glib/$(without_patch $VERSION_GLIB)/glib-${VERSION_GLIB}.tar.xz | tar xJC ${DEPS}/glib --strip-components=1',
      '$CURL https://github.com/zlib-ng/zlib-ng/archive/${VERSION_ZLIB_NG}.tar.gz | tar xzC ${DEPS}/zlib-ng --strip-components=1',
      '$CURL https://github.com/google/libultrahdr/commit/7ffee24f286b40109f73fb32c17d9d8775d6c90b.patch | patch -p1'
    ].join('\n');
    expect([...posixDownloads(recipe).keys()]).toEqual(['glib', 'zlib-ng']);
    expect(posixPatches(recipe)).toEqual(['https://github.com/google/libultrahdr/commit/7ffee24f286b40109f73fb32c17d9d8775d6c90b.patch']);
  });
  it('records the GitHub tag archive where GitLab refuses scripted downloads', () => {
    expect(mirrored('https://gitlab.freedesktop.org/fontconfig/fontconfig/-/archive/2.18.4/fontconfig-2.18.4.tar.gz'))
      .toBe('https://github.com/fontconfig/fontconfig/archive/refs/tags/2.18.4.tar.gz');
    expect(mirrored('https://download.gnome.org/sources/glib/2.91/glib-2.91.0.tar.xz')).toBe('https://download.gnome.org/sources/glib/2.91/glib-2.91.0.tar.xz');
  });
  it('lists only registry crates that carry a checksum from a Cargo.lock', () => {
    const lock = [
      '[[package]]\nname = "librsvg"\nversion = "2.63.4"\n',
      '[[package]]\nname = "adler2"\nversion = "2.0.1"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "320119579fcad9c21884f5c4861d16174d0e06250625266f50fe6898340abefa"\n',
      '[[package]]\nname = "local"\nversion = "0.1.0"\nsource = "git+https://example.com/x"\n'
    ].join('\n');
    expect(parseCargoLock(lock)).toEqual([{ name: 'adler2', version: '2.0.1', sha256: '320119579fcad9c21884f5c4861d16174d0e06250625266f50fe6898340abefa' }]);
  });
  it('picks license-like files only', () => {
    for (const name of ['x/LICENSE', 'x/LICENSE-MIT', 'x/COPYING.LIB', 'x/Copyright', 'x/NOTICE', 'x/AUTHORS.md', 'x/license.rst', 'x/LICENSE_iccjpeg'])
      expect(isNoticeFile(name), name).toBe(true);
    for (const name of ['x/LicenseRef-old-glib-tests.txt', 'x/README.md', 'x/licensed.rs', 'x/noticeboard.md'])
      expect(isNoticeFile(name), name).toBe(false);
  });
  it('renders a section the way the existing notices are written', () => {
    expect(renderSection({ id: 'zlib-ng', version: '2.3.3', url: 'https://u', sha256: 'ab' }, [['zlib-ng-2.3.3/LICENSE.md', 'text\n'], ['zlib-ng-2.3.3/NOTICE', 'more\n']]))
      .toBe(`${'='.repeat(80)}\nzlib-ng 2.3.3\nSource: https://u\nSource SHA-256: ab\n\n--- zlib-ng-2.3.3/LICENSE.md ---\ntext\n\n\n--- zlib-ng-2.3.3/NOTICE ---\nmore\n\n\n`);
  });

  describe('publication and notice matching (#2463 review)', () => {
    const directory = () => fs.mkdtemp(path.join(os.tmpdir(), 'nsu-test-'));

    it('leaves no temporary file behind when the rename fails, and keeps the original error', async () => {
      const dir = await directory();
      try {
        // A non-empty directory in the way makes the rename fail after the data was written.
        await fs.mkdir(path.join(dir, 'target'));
        await fs.writeFile(path.join(dir, 'target', 'keep'), 'x');
        await expect(writeAtomic(path.join(dir, 'target'), 'data')).rejects.toThrow();
        expect((await fs.readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([]);
        expect([...pendingTemporaries]).toEqual([]);
        await writeAtomic(path.join(dir, 'fine.txt'), 'ok');
        expect(await fs.readFile(path.join(dir, 'fine.txt'), 'utf8')).toBe('ok');
        expect((await fs.readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([]);
      } finally { await fs.rm(dir, { recursive: true, force: true }); }
    });

    it('keeps a temporary file registered until its removal has finished', async () => {
      const dir = await directory();
      try {
        await fs.mkdir(path.join(dir, 'target'));
        await fs.writeFile(path.join(dir, 'target', 'keep'), 'x');
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        let removing!: () => void;
        const started = new Promise<void>(resolve => { removing = resolve; });
        const write = writeAtomic(path.join(dir, 'target'), 'data', async (target, options) => { removing(); await held; await fs.rm(target, options as object); });
        const settled = write.catch(error => error);
        await started;
        // The removal has begun but not finished: a signal now must still find the file.
        expect([...pendingTemporaries]).toHaveLength(1);
        release();
        expect(await settled).toBeInstanceOf(Error);
        expect([...pendingTemporaries]).toEqual([]);
      } finally { await fs.rm(dir, { recursive: true, force: true }); }
    });

    it('stops on an HTTP error loading the previous release instead of reading an empty list', async () => {
      await expect(loadVersions('https://example.test/versions.properties', async () => ({ ok: false, status: 404, text: async () => '404: Not Found' }))).rejects.toThrow('HTTP 404');
      await expect(loadVersions('https://example.test/versions.properties', async () => ({ ok: true, status: 200, text: async () => 'VERSION_VIPS=8.18.6\n' }))).resolves.toEqual({ VIPS: '8.18.6' });
    });

    it('matches sections to archives by checksum, so two archives of one id and version are both covered', () => {
      const first = { id: 'png', version: '1.6.59', type: 'archive', sha256: sha('github archive') };
      const second = { id: 'png', version: '1.6.59', type: 'archive', sha256: sha('sourceforge archive') };
      const text = renderSection({ ...first, url: 'https://u1' }, [['libpng/LICENSE', 'text\n']]);
      const state = noticeState(text);
      expect(needsSection(first, state, [])).toBe(false);
      expect(needsSection(second, state, [])).toBe(true);
      expect(needsSection({ ...first, type: 'build-repo', sha256: sha('x') }, state, [])).toBe(false);
    });

    it('lets a supplement cover its own crate release only', () => {
      const state = noticeState('');
      const crate = (version: string) => ({ id: `crate-selectors-${version}`, version, type: 'rust-crate', sha256: sha(version) });
      const supplements = [{ id: 'crate-selectors-0.38.0/SOURCE-HEADER-EVIDENCE.rs' }];
      expect(needsSection(crate('0.38.0'), state, supplements)).toBe(false);
      expect(needsSection(crate('0.40.0'), state, supplements)).toBe(true);
    });

    it('finds evidence sections that an interrupted run wrote without their supplement entry', () => {
      const text = `${'='.repeat(80)}\ncrate-selectors-0.40.0/SOURCE-HEADER-EVIDENCE.rs\nSource: https://u\nSHA-256: ${sha('0.40.0')}\n\nheader\n`;
      const state = noticeState(text);
      expect(state.evidence.has('crate-selectors-0.40.0')).toBe(true);
      expect(state.checksums.has(sha('0.40.0'))).toBe(true);
    });

    it('repairs the notices hash when a run stopped between the two writes', async () => {
      const dir = await directory();
      try {
        const inventory: Record<string, unknown> = { format: 1, sources: [], componentNoticesSha256: 'stale' };
        const writes: string[] = [];
        const failing = async (file: string, data: string) => {
          writes.push(path.basename(file));
          if (file.endsWith('sources.json')) throw new Error('interrupted');
          await writeAtomic(file, data);
        };
        await expect(publish(dir, 'notices one\n', inventory, failing)).rejects.toThrow('interrupted');
        expect(writes).toEqual(['COMPONENT-NOTICES.txt', 'sources.json']);
        expect(await fs.readFile(path.join(dir, 'COMPONENT-NOTICES.txt'), 'utf8')).toBe('notices one\n');
        await fs.writeFile(path.join(dir, 'sources.json'), JSON.stringify({ format: 1, componentNoticesSha256: 'stale' }));
        // The same run again: the notices are unchanged (no section is added twice), the hash is recomputed and written.
        await publish(dir, 'notices one\n', { ...inventory }, writeAtomic);
        const written = JSON.parse(await fs.readFile(path.join(dir, 'sources.json'), 'utf8'));
        expect(written.componentNoticesSha256).toBe(sha('notices one\n'));
      } finally { await fs.rm(dir, { recursive: true, force: true }); }
    });

    it('removes the extraction directory when the process is interrupted', () => {
      const emitter = new EventEmitter();
      const removed: string[] = [];
      const exits: number[] = [];
      pendingTemporaries.add('/cache/archive.123.tmp');
      removeOnSignal('/tmp/work', emitter, work => removed.push(work), code => exits.push(code));
      emitter.emit('SIGINT');
      // A cache write in flight is removed with it; completed cache entries are not touched.
      expect(removed).toEqual(['/cache/archive.123.tmp', '/tmp/work']);
      pendingTemporaries.clear();
      expect(exits).toEqual([130]);
      emitter.emit('SIGTERM');
      expect(exits).toEqual([130, 143]);
    });
  });
});
