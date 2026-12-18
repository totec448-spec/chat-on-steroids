# Building and replacing the native image libraries

`sources.json` maps each archive to its URL, version, applicable OS and SHA-256. Verify
`SHA256SUMS.txt` before extracting. Keep embedded subprojects and notices. Source retains
its original licenses. Plain Node, Linux ARM64, macOS and Windows use the published
sharp 0.35.6 / @img packages (libvips 8.18.8). Electron on Linux x64 instead selects
the symbol-isolated `@janhapke/sharp-electron` 0.35.4-electron.1 build (Sharp 0.35.4 / libvips 8.18.6), whose renamed
`sharp-upstream` fallback and target-specific optional packages remain at Sharp 0.35.4 / libvips 1.3.3. The cumulative inventory retains both source
sets; use the build revision that matches the actual runtime selected by the app.

## Source preparation

Extract component archives separately with one leading path component removed, as the
upstream recipes do with `tar --strip-components=1`. Archive filenames contain a URL hash
to avoid collisions; the inventory maps them to recipe downloads. The build repositories
retain platform settings, inline source edits, generated-file recipes, patches and scripts.

The libimagequant v2.4.1 tag moved after the older June builds. The current August
recipes use commit `ce5fdeb1ccd9db288950faa21fd09c42c0a59bbb`; its immutable archive
is included alongside the older source. Use that recorded current commit rather
than resolving the tag again. The commit archive has different directory/compression
bytes from the recipe's tagged archive, so adjust the cache filename/hash accordingly.
TIFF and Fontconfig include mirrored source archives where original download endpoints
were unavailable. Cairo and Pixman list Debian's byte-identical `.orig` archives as `mirrors`,
tried only when cairographics.org fails; the pinned SHA-256 decides either way. Windows libxml2's recipe directory must resolve to `2.15`.
GVDB uses GNOME's GitHub mirror at the same pinned commit after the GitLab archive
endpoint returned HTTP 406. Its archive bytes, size and SHA-256 are unchanged; all
14 archived files also match that commit's Git tree.

## Electron/Linux x64 GLib isolation

The Electron Linux binary loads the host's GLib for GTK. Upstream Sharp's prebuilt
libvips also exports symbols from a bundled GLib, which can collide with Electron's
copy and crash the process on the first compressed-image decode. The app therefore
selects `@janhapke/sharp-electron` 0.35.4-electron.1 on Linux x64. Its source repository
is pinned at `f7afa507bfc6975bad73ed9c6a8ee5c3be88b848` and included as
`sharp-electron-f7afa507.tar.gz`; the `sharp` 0.35.4 and `sharp-libvips` 1.3.3 upstream
source archives above/below supply its git submodules. The package's patches rename
the private GLib symbols in libvips and Sharp before rebuilding the native binding.

Rebuild the patched package from that repository with Docker available:

```sh
git clone --recurse-submodules https://github.com/janhapke/sharp-electron.git
cd sharp-electron
git checkout f7afa507bfc6975bad73ed9c6a8ee5c3be88b848
npm install
npm run build
```

Keep the patched `.node` addon and adjacent `libvips-cpp.so.8.18.6` together. The
application uses this build only on Linux x64; Linux ARM64 and non-Linux targets keep
the upstream Sharp runtime until a matching patched build is available.

## macOS and Linux

Use sharp-libvips commit `2f980c03e4bdb18da89c4761bfd9828d6b4dd158` (v1.3.5).
Its `build.sh`, `build/posix.sh`, `versions.properties` and `platforms/` directories
describe configuration and installation. The entry points are:

```sh
./build.sh linux-x64
./build.sh linux-arm64v8
./build.sh darwin-x64
./build.sh darwin-arm64v8
```

Linux uses the supplied Dockerfiles; macOS uses Xcode command-line tools and Homebrew's
pkg-config. Supply the retained source bodies to the corresponding CURL download steps
instead of resolving moving tags again. Four external patches are included; the UltraHDR
PR patch is pinned to its byte-identical commit patch. Preserve all inline `sed` edits,
generated `vips.map`, static inner libraries, SONAME changes and linker flags in `posix.sh`.

The release logs record Rust `1.102.0-nightly (c82ce1563 2026-11-27)` and cargo-c
`0.10.28+cargo-0.101.0`. Use the 2026-11-28 Rust toolchain rather than today's floating
nightly. Original librsvg 2.63.4 Cargo.lock and source-local workspace are in
its archive. The published build records `Locking 0 packages` after the recipe's edits.
Retained crates include that lock's dependency sources, checked against Cargo.lock hashes.
Retain the lock for `cargo vendor` / `--locked`; do not run an unrestricted update.
GVDB and libnsgif sources are embedded in their parent archives.

Original release logs: https://github.com/lovell/sharp-libvips/actions/runs/46152652527

## Windows

Use build-win64-mxe commit `0b873b8e526fafc41840a4007c123213febf04ea` (v8.18.8) and
MXE base `ed10e008aa5926ab4aa9fb1226aee9e889f1aa1f` (`llvm-mingw-20261105`), both included.
The `container/` Dockerfiles, `build/`, `build.sh` and MXE settings define the Linux
cross-compilation environment. Sharp's `build/win.sh` selects the `web` variant,
`vips-dev-{ARCH}-web-8.18.8-static.zip`, without `-ffi`. The main libvips and C++ wrapper
remain DLLs; “static” describes their dependencies.

The pinned MXE recipes identify Rust nightly 2026-11-05 (`2d20b42b8`), LLVM 23.1.5,
and MinGW-w64 commit `ee9bd87644156c41072a11ad957d1e11831a72df`. Their runtime sources
and the Rust standard-library lock's crate sources are included. The full LLVM source
archive is an inclusive delivery choice; use its compiler-rt, libc++, libc++abi and
libunwind recipes for the relevant runtimes. This does not assert that the whole compiler
is incorporated in the application. The dated Unix Rust standard-library source is
supplied separately, and readable standard-library/runtime notices accompany both sets.

The targets are `x86_64-w64-mingw32.static` and `aarch64-w64-mingw32.static`. With
the build repository's `build/` mounted at `/data`, the source collection command is:

```sh
make download-vips-web MXE_TARGETS=x86_64-w64-mingw32.static \
  MXE_PLUGIN_DIRS="plugins/llvm-mingw /data /data/plugins/mozjpeg /data/plugins/zlib-ng /data/plugins/web-deps /data/plugins/proxy-libintl"
```

Populate MXE's `pkg` cache from the retained inventory. Most archives match recipe
checksums directly; explicit mirror/commit substitutions in `sources.json` need the
corresponding filename/hash adjustment while preserving the recorded source commit.
Do not substitute another libimagequant fork. Preserve all build/MXE patches and settings.
GLib's GVDB and librsvg's workspace plus locked crates are included. Follow the retained
upstream build/packaging scripts after preparation; this archive is source, not a toolchain.

## Replacing the installed library

Close the app and work on a copy. Build for the same OS, CPU and Sharp/libvips ABI,
retaining exported interfaces and library names. Under application resources:

- Windows: `app.asar.unpacked/node_modules/@img/sharp-win32-{x64|arm64}/lib/`, with
  `libvips-42.dll` and `libvips-cpp-8.18.8.dll`.
- Electron/Linux x64: `app.asar.unpacked/node_modules/@janhapke/sharp-electron/linux-x64/sharp/src/build/Release/`, with
  `sharp-linux-x64-0.35.4.node` and adjacent `libvips-cpp.so.8.18.6`.
- Linux ARM64: `app.asar.unpacked/node_modules/@img/sharp-libvips-linux-arm64/lib/`.
- macOS: `app.asar.unpacked/node_modules/@img/sharp-libvips-darwin-{x64|arm64}/lib/`
  under `Chat On Steroids.app/Contents/Resources`.

Replace the corresponding shared libraries and retain required SONAME links. Sharp is
also unpacked; its Apache-licensed binding source/build instructions are in the sharp
source distribution if an ABI change requires rebuilding it. No application hash check
or publisher-key requirement fences these files. On macOS seal the modified copy again:

```sh
codesign --force --deep --sign - "Chat On Steroids.app"
codesign --verify --deep --strict --verbose=2 "Chat On Steroids.app"
```

On Linux extract an AppImage or use an installed DEB copy to obtain ordinary writable
files. Normal OS access controls apply. Preserve source/license notices with modifications.
The application's MIT terms do not prohibit library modification or reverse engineering
for debugging those modifications.

The release pipeline tests the packaged Sharp runtime on each native OS/CPU. It does not
claim bit-identical compiler output or a full offline rebuild of all native dependencies;
those are separate reproducibility properties.
