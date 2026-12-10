import { createRequire } from 'node:module';
import type sharp from 'sharp';

const runtimeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);

// Electron's Linux binary exports the system GLib symbols used by GTK. Sharp's
// prebuilt libvips carries another GLib copy, which can corrupt the process on
// the first image decode. Use the symbol-isolated build on Linux x64; keep the
// ordinary Sharp build on Linux ARM64, macOS and Windows.
const implementation = process.versions.electron && process.platform === 'linux' && process.arch === 'x64'
  ? runtimeRequire('@janhapke/sharp-electron')
  : runtimeRequire('sharp');

const sharpRuntime: typeof sharp = implementation as typeof sharp;

export default sharpRuntime;
