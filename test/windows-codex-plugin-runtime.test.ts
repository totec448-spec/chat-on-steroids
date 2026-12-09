import { ChildProcess, spawn, type SpawnOptions } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listInstalledCodexPlugins } from '../src/main/codex-plugin-runtime.js';
import { envValue } from '../src/main/env.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn()
}));

const ARCH_CASES = [
  { arch: 'x64' as const, pkg: 'codex-win32-x64', triple: 'x86_64-pc-windows-msvc' },
  { arch: 'arm64' as const, pkg: 'codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' }
];

const LAYOUT_CASES = [
  { name: 'nested', root: (dir: string, pkg: string, triple: string) => path.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', pkg, 'vendor', triple) },
  { name: 'hoisted', root: (dir: string, pkg: string, triple: string) => path.join(dir, 'node_modules', '@openai', pkg, 'vendor', triple) },
  { name: 'bundled', root: (dir: string, _pkg: string, triple: string) => path.join(dir, 'node_modules', '@openai', 'codex', 'vendor', triple) }
];

const SUBDIR_CASES = ['bin', 'codex'] as const;

describe.runIf(process.platform === 'win32')('Windows vendored codex.exe resolution', () => {
  let directory: string;
  let script: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'cos-win-codex-'));
    script = path.join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(path.join(directory, 'codex.cmd'), '@echo fixture only');
    await writeFile(script, '// synthetic fixture; never executed');
    vi.stubEnv('PATH', directory);
    vi.stubEnv('ELECTRON_RUN_AS_NODE', undefined);
    vi.mocked(spawn).mockImplementation(() => {
      const child = Object.assign(new ChildProcess(), {
        stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn()
      });
      queueMicrotask(() => {
        child.stdout.end('{"installed":[]}');
        child.emit('close', 0);
      });
      return child;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  for (const { arch, pkg, triple } of ARCH_CASES) {
    for (const layout of LAYOUT_CASES) {
      for (const subdir of SUBDIR_CASES) {
        it(`prefers vendored codex.exe (${arch}, ${layout.name}, ${subdir}/codex.exe) with windowsHide: true`, async () => {
          vi.spyOn(process, 'arch', 'get').mockReturnValue(arch);
          const vendored = path.join(layout.root(directory, pkg, triple), subdir, 'codex.exe');
          await mkdir(path.dirname(vendored), { recursive: true });
          await writeFile(vendored, 'synthetic fixture; never executed');

          expect(await listInstalledCodexPlugins(directory, directory)).toEqual([]);
          expect(spawn).toHaveBeenCalledTimes(1);
          const [file, args, options] = vi.mocked(spawn).mock.calls[0] as [string, string[], SpawnOptions];
          expect(file).toBe(vendored);
          expect(args).toEqual(['plugin', 'list', '--json']);
          expect(options).toMatchObject({ cwd: directory, shell: false, windowsHide: true });
          expect(envValue(options.env!, 'ELECTRON_RUN_AS_NODE')).toBeUndefined();
        });
      }
    }
  }

  it('falls back to codex.js in Node mode on an unsupported Windows architecture', async () => {
    vi.spyOn(process, 'arch', 'get').mockReturnValue('ia32');
    const x64Vendored = path.join(directory, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
    await mkdir(path.dirname(x64Vendored), { recursive: true });
    await writeFile(x64Vendored, 'synthetic fixture; never executed');

    expect(await listInstalledCodexPlugins(directory, directory)).toEqual([]);
    expect(spawn).toHaveBeenCalledTimes(1);
    const [file, args, options] = vi.mocked(spawn).mock.calls[0] as [string, string[], SpawnOptions];
    expect(file).toBe(process.execPath);
    expect(args).toEqual([script, 'plugin', 'list', '--json']);
    expect(options).toMatchObject({ cwd: directory, shell: false, windowsHide: true });
    expect(envValue(options.env!, 'ELECTRON_RUN_AS_NODE')).toBe('1');
  });
});
