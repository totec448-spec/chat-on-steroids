import { describe, expect, it } from 'vitest';
// @ts-expect-error The helper is a plain Node script without type declarations.
import * as script from '../scripts/update-native-sources.mjs';

const { expandUrl, parseVersions, parseCargoLock, posixDownloads, posixPatches, isNoticeFile, renderSection, mirrored } = script as {
  expandUrl: (template: string, versions: Record<string, string>) => string;
  parseVersions: (text: string) => Record<string, string>;
  parseCargoLock: (text: string) => Array<{ name: string; version: string; sha256: string }>;
  posixDownloads: (script: string) => Map<string, string>;
  posixPatches: (script: string) => string[];
  isNoticeFile: (name: string) => boolean;
  renderSection: (entry: Record<string, string>, files: Array<[string, string]>) => string;
  mirrored: (url: string) => string;
};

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
});
