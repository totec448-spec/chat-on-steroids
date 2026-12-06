# Building and replacing Sharp native and WASM libraries

The release uses Sharp 0.35.6, with libvips 8.18.8 / sharp-libvips 1.3.5. Linux packages the
official architecture-independent `@img/sharp-wasm32` backend because Electron's bundled GLib
conflicts with the native libvips build. macOS and Windows retain their native Sharp packages.
This document records the source and build identities used by those packages; it does not claim
bit-identical output or include prebuilt compiler toolchains.

`sources.json` maps source archives, patches, locked crates and build repositories to their
version, applicable targets, immutable URL, byte length and SHA-256. Check every archive against
that inventory before extraction. Keep embedded subprojects, source notices and patches. Use the
matching package's `README.md` and `versions.json` as the final platform/component list.

## Source preparation

Extract component archives separately with one leading path component removed, as the upstream
recipes do with `tar --strip-components=1`. Filenames in the source inventory contain URL hashes
to avoid collisions. The exact upstream recipes, patches, inline edits and packaging scripts are
preserved in the build-repository archives below.

For the native builds, `versions.properties` in sharp-libvips 1.3.5 is authoritative for the
POSIX dependency set. Windows uses its `build-win64-mxe` recipes and `build/overrides.mk` together
with the pinned MXE source tree; several versions overlap with POSIX, but the target recipes are
the authority for Windows. The source inventory contains both platform sets.

## macOS and Linux

Use sharp-libvips commit `2f980c03e4bdb18da89c4761bfd9828d6b4dd158` (v1.3.5) and Sharp source
commit `7fc8ce09e7ec0f57555ab6dec4f47a0a85a4dea7` (v0.35.6). The build repository's
`build.sh`, `build/posix.sh`, `versions.properties` and `platforms/` define configuration and
installation. Its entry points are:

```sh
./build.sh linux-x64
./build.sh linux-arm64v8
./build.sh darwin-x64
./build.sh darwin-arm64v8
```

Linux uses the supplied Dockerfiles; macOS uses Xcode command-line tools and Homebrew pkg-config.
Supply the retained source bodies to the recipe's downloads instead of resolving moving refs.
Preserve all inline edits, generated `vips.map`, static inner libraries, SONAME changes, external
patches and linker flags from `build/posix.sh`.

## Windows

Use `build-win64-mxe` commit `0b873b8e526fafc41840a4007c123213febf04ea` (v8.18.8) and the
MXE llvm-mingw source commit `ed10e008aa5926ab4aa9fb1226aee9e889f1aa1f`. The exact package pins
and SHA-256 checksums are in `build/overrides.mk`, the MXE recipes, and the generated
`versions.json`. Sharp's `build/win.sh` selects the web variant. The libvips and C++ wrapper remain
DLLs; “static” describes their dependencies.

The targets are `x86_64-w64-mingw32.static` and `aarch64-w64-mingw32.static`. With the build
repository's `build/` mounted at `/data`, the source collection command is:

```sh
make download-vips-web MXE_TARGETS=x86_64-w64-mingw32.static \
  MXE_PLUGIN_DIRS="plugins/llvm-mingw /data /data/plugins/mozjpeg /data/plugins/zlib-ng /data/plugins/web-deps /data/plugins/proxy-libintl"
```

Populate MXE's `pkg` cache from `sources.json`, verifying each recipe digest. Preserve all
build/MXE patches and settings. The source delivery is not a prebuilt Windows toolchain.

## Linux WASM backend

Sharp 0.35.6's published `@img/sharp-wasm32` package reports its runtime component set in
`versions.json`. Its libvips build is `wasm-vips` commit
`ed9b78634ff5aafcee901d300b527d48d2ad55f5`. This identity is tied to the successful
sharp-libvips 1.3.5 `build-dev-wasm32` job in workflow run `46152652708` (28 November 2026):
the job log reports `wasm-vips:master`, libvips 8.18.8, and the Emscripten SDK image. The master
branch has since moved, so use the immutable commit archive in `sources.json`, never the branch.

The build recipe uses the Emscripten source tag 7.0.1 (commit
`ac0578743420bcbe9a4f77d0b6599c25f8d43702`) plus the wasm-vips patch source commit
`358c8a65362149953488886fd400d296ef949f71`. The official SDK repository tag source is also
recorded. The log identifies the exact base image as
`docker.io/emscripten/emsdk:7.0.1@sha256:73aece2e0ab748487945ad117b79fc4d277e9f656e54fc800a9b1a0a6562715b`;
that OCI toolchain image is a build prerequisite, not an archive in this source bundle.

The wasm-vips build recipe uses libvips 8.18.8 plus patch source commit
`4be849910ad633fb93c3978736596c2a19f2094f`. It compiles resvg 0.50.0 from the official release
archive with `cargo --locked`. The release's root `Cargo.lock` (SHA-256
`fb6a08e06cdd89f59e52065154bac9c8fd3054ddf5a5bca122152f5ae3772a37`) has 95 registry crates. Every crate is
mapped to its exact `static.crates.io` archive and checksum in `sources.json`; shared crates from
other targets are marked for `wasm32` as well. License texts omitted by eight crate archives are
supplied from the versioned SPDX license list and linked to the Cargo package metadata in
`COMPONENT-NOTICES.txt`.

The Rust build uses `nightly-2026-11-26` (1.102.0-nightly, commit
`6c709eb428d472a3c3d93681c1ba37d44a1c27cf`) and its exact `rust-src` component archive. The
Emscripten and Rust compiler executables are build tools; their source versions, the rust-src
component, source patches, resvg release and all Cargo crate sources are pinned in the inventory.
The package's `versions.json` includes 19 runtime libraries/toolchains; the source inventory
binds each one to its exact source revision or release archive.

## Replacing the installed library

Close the app and work on a copy. Build for the same OS, CPU and Sharp/libvips ABI, retaining
exported interfaces and library names. Under application resources:

- Windows: `app.asar.unpacked/node_modules/@img/sharp-win32-{x64|arm64}/lib/`, with
  `libvips-42.dll` and `libvips-cpp-8.18.8.dll`.
- Linux: `app.asar.unpacked/node_modules/@img/sharp-wasm32/` and its unpacked WASM runtime.
- macOS: `app.asar.unpacked/node_modules/@img/sharp-libvips-darwin-{x64|arm64}/lib/` under
  `Chat On Steroids.app/Contents/Resources`.

Keep required shared-library links and include license notices for any modification. The
application imposes no additional restriction on modifying libraries or reverse engineering
for debugging those modifications. On macOS, seal the modified app copy again:

```sh
codesign --force --deep --sign - "Chat On Steroids.app"
codesign --verify --deep --strict --verbose=2 "Chat On Steroids.app"
```

On Linux, extract an AppImage or use an installed DEB copy to obtain ordinary writable files.
The release pipeline tests the packaged Sharp runtime for its target OS/CPU. Source delivery does
not assert compiler bit reproducibility or include the pinned OCI toolchain image.
