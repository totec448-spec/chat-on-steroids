import { afterEach, expect, it, vi } from 'vitest';

const realProcess = process;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock('node:module');
  vi.resetModules();
});

it.each([
  { name: 'Electron Linux x64', electron: true, platform: 'linux', arch: 'x64', expected: '@janhapke/sharp-electron' },
  { name: 'plain Node Linux x64', electron: false, platform: 'linux', arch: 'x64', expected: 'sharp' },
  { name: 'Electron Linux ARM64', electron: true, platform: 'linux', arch: 'arm64', expected: 'sharp' },
  { name: 'Electron macOS arm64', electron: true, platform: 'darwin', arch: 'arm64', expected: 'sharp' },
  { name: 'Electron Windows x64', electron: true, platform: 'win32', arch: 'x64', expected: 'sharp' }
])('selects $expected for $name', async ({ electron, platform, arch, expected }) => {
  vi.resetModules();
  const runtimeRequire = vi.fn((specifier: string) => ({ specifier }));
  vi.doMock('node:module', () => ({ createRequire: vi.fn(() => runtimeRequire) }));

  const versions = { ...realProcess.versions, electron: electron ? '45.5.0' : '' };
  const processForCase = Object.create(realProcess) as NodeJS.Process;
  Object.defineProperties(processForCase, {
    versions: { value: versions, configurable: true },
    platform: { value: platform, configurable: true },
    arch: { value: arch, configurable: true }
  });
  vi.stubGlobal('process', processForCase);

  const selected = await import('../src/main/sharp.js');
  expect(runtimeRequire).toHaveBeenCalledExactlyOnceWith(expected);
  expect(selected.default).toEqual({ specifier: expected });
});
