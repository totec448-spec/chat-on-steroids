export const SUPPORTED_PLATFORMS = Object.freeze(['win32', 'darwin', 'linux']);
export const SUPPORTED_ARCHES = Object.freeze(['x64', 'arm64']);

const PLATFORM_ALIASES = Object.freeze({
  win: 'win32',
  windows: 'win32',
  win32: 'win32',
  mac: 'darwin',
  macos: 'darwin',
  darwin: 'darwin',
  linux: 'linux'
});

export const PLATFORM_INFO = Object.freeze({
  win32: Object.freeze({
    builderFlag: '--win',
    upstreamOs: 'windows',
    displayName: 'Windows',
    executableSuffix: '.exe',
    unpackedPrefix: 'win'
  }),
  darwin: Object.freeze({
    builderFlag: '--mac',
    upstreamOs: 'darwin',
    displayName: 'macOS',
    executableSuffix: '',
    unpackedPrefix: 'mac'
  }),
  linux: Object.freeze({
    builderFlag: '--linux',
    upstreamOs: 'linux',
    displayName: 'Linux',
    executableSuffix: '',
    unpackedPrefix: 'linux'
  })
});

export function normalizePlatform(value = process.platform) {
  const normalized = PLATFORM_ALIASES[String(value).toLowerCase()];
  if (!normalized) {
    throw new Error(`Unsupported packaging platform ${value}; expected ${SUPPORTED_PLATFORMS.join(', ')}`);
  }
  return normalized;
}

export function normalizeArch(value = process.arch) {
  const arch = String(value).toLowerCase();
  if (!SUPPORTED_ARCHES.includes(arch)) {
    throw new Error(`Unsupported packaging architecture ${value}; expected ${SUPPORTED_ARCHES.join(', ')}`);
  }
  return arch;
}

export function parseTarget(argv = process.argv.slice(2)) {
  let platform = process.platform;
  let arch = process.arch;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--platform') platform = argv[++index];
    else if (arg.startsWith('--platform=')) platform = arg.slice('--platform='.length);
    else if (arg === '--arch') arch = argv[++index];
    else if (arg.startsWith('--arch=')) arch = arg.slice('--arch='.length);
  }
  return { platform: normalizePlatform(platform), arch: normalizeArch(arch) };
}

export function sharpPackagesFor(platformValue, archValue) {
  const platform = normalizePlatform(platformValue);
  const arch = normalizeArch(archValue);
  if (platform === 'win32') return [`@img/sharp-win32-${arch}`];
  if (platform === 'darwin') return [`@img/sharp-darwin-${arch}`, `@img/sharp-libvips-darwin-${arch}`];
  // Electron's bundled GLib conflicts with the native libvips build on Linux. Use Sharp's
  // official, architecture-independent WASM backend there; keep native payloads on Windows/macOS.
  return ['@img/sharp-wasm32'];
}

/**
 * Verify npm platform metadata for a staged binary package. The official Sharp WASM package
 * is intentionally platform-neutral and omits both fields; every platform-specific Sharp/Koffi
 * package must declare and match both its OS and CPU.
 */
export function packageMetadataMatchesTarget(packageName, metadata, version, platform, arch) {
  if (metadata.version !== version) return false;
  const platformNeutralWasm = packageName === '@img/sharp-wasm32';
  const hasTargetMetadata = Array.isArray(metadata.os) && Array.isArray(metadata.cpu);
  if (!platformNeutralWasm && !hasTargetMetadata) return false;
  if (metadata.os !== undefined && (!Array.isArray(metadata.os) || !metadata.os.includes(platform))) return false;
  if (metadata.cpu !== undefined && (!Array.isArray(metadata.cpu) || !metadata.cpu.includes(arch))) return false;
  return true;
}

export function nativePrebuildDir(platformValue, archValue) {
  return `${normalizePlatform(platformValue)}-${normalizeArch(archValue)}`;
}

/** Host archive tool name. Windows ships bsdtar as tar.exe; POSIX runners expose tar. */
export function tarExecutableForPlatform(platformValue = process.platform) {
  return normalizePlatform(platformValue) === 'win32' ? 'tar.exe' : 'tar';
}

export function unpackedDirectoryPattern(platformValue) {
  const platform = normalizePlatform(platformValue);
  if (platform === 'darwin') return /^mac(?:-[a-z0-9]+)?$/i;
  return new RegExp(`^${PLATFORM_INFO[platform].unpackedPrefix}(?:-[a-z0-9]+)?-unpacked$`, 'i');
}
