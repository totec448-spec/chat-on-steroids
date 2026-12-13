import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

let base: string | null = null;
const originalResourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;

function mockPackagedExtension(resources: string, userData: string): void {
  Object.defineProperty(process, 'resourcesPath', { configurable: true, writable: true, value: resources });
  vi.doMock('electron', () => ({ app: {
    isPackaged: true,
    getPath: (name: string) => (name === 'userData' ? userData : ''),
    getAppPath: () => base!
  } }));
}

afterEach(async () => {
  vi.resetModules();
  vi.doUnmock('electron');
  vi.doUnmock('node:fs');
  if (base) await removeTempDir(base);
  base = null;
  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    writable: true,
    value: originalResourcesPath
  });
});

it('materializes a packaged extension into a stable per-user folder', async () => {
  base = await makeTempDir('clf-extension-path-');
  const resources = path.join(base, 'ephemeral-appimage-mount', 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  await fs.mkdir(path.join(bundled, 'icons'), { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '9.9.9' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'current package');
  await fs.writeFile(path.join(bundled, 'icons', 'icon128.png'), 'icon');

  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    writable: true,
    value: resources
  });
  vi.doMock('electron', () => ({
    app: {
      isPackaged: true,
      getPath: (name: string) => (name === 'userData' ? userData : ''),
      getAppPath: () => path.join(base!, 'not-used')
    }
  }));

  const { extensionDir } = await import('../src/main/extension-path.js');
  const first = extensionDir();
  expect(first).toBe(path.join(userData, 'extension'));
  expect(first).not.toContain('ephemeral-appimage-mount');
  expect(await fs.readFile(path.join(first!, 'background.js'), 'utf8')).toBe('current package');
  expect(await fs.readFile(path.join(first!, 'icons', 'icon128.png'), 'utf8')).toBe('icon');
  const publishedInode = (await fs.stat(first!)).ino;

  // An app update refreshes files at the same Chrome-visible path rather than asking the user
  // to Load unpacked again from a new versioned directory.
  await fs.writeFile(path.join(bundled, 'background.js'), 'updated package');
  expect(extensionDir()).toBe(first);
  expect((await fs.stat(first!)).ino).toBe(publishedInode);
  expect(await fs.readFile(path.join(first!, 'background.js'), 'utf8')).toBe('updated package');

  // Once a complete stable copy exists, later package damage must not make the Finder/Chrome
  // path disappear. The source is used to refresh; the stable copy is what the user loaded.
  await fs.rm(path.join(bundled, 'manifest.json'));
  expect(extensionDir()).toBe(first);
  expect(await fs.readFile(path.join(first!, 'background.js'), 'utf8')).toBe('updated package');
});

it('repairs a stale destination shape with a complete staged extension instead of failing mid-copy', async () => {
  base = await makeTempDir('clf-extension-repair-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  await fs.mkdir(path.join(bundled, 'icons'), { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.2' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'new background');
  await fs.writeFile(path.join(bundled, 'icons', 'icon128.png'), 'new icon');

  // This is a deterministic failure for the previous direct `cpSync(bundled, stable)` design:
  // the destination has `icons` as a file while the package has it as a directory. A fresh staged
  // tree has no such type collision and replaces the old copy only after the whole copy succeeds.
  await fs.mkdir(stable, { recursive: true });
  await fs.writeFile(path.join(stable, 'manifest.json'), JSON.stringify({ version: '1.0.0' }));
  await fs.writeFile(path.join(stable, 'background.js'), 'old background');
  await fs.writeFile(path.join(stable, 'icons'), 'stale file where a directory belongs');
  const publishedInode = (await fs.stat(stable)).ino;

  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    writable: true,
    value: resources
  });
  vi.doMock('electron', () => ({
    app: {
      isPackaged: true,
      getPath: (name: string) => (name === 'userData' ? userData : ''),
      getAppPath: () => path.join(base!, 'not-used')
    }
  }));

  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(publishedInode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('new background');
  expect(await fs.readFile(path.join(stable, 'icons', 'icon128.png'), 'utf8')).toBe('new icon');
  await expect(fs.access(`${stable}.new`)).rejects.toBeDefined();
  await expect(fs.access(`${stable}.old`)).rejects.toBeDefined();
});

it('recovers an interrupted promotion from the valid old copy before trusting stale new or package data', async () => {
  base = await makeTempDir('clf-extension-crash-recovery-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const backup = `${stable}.old`;
  const stage = `${stable}.new`;

  // Model a crash after the previous good directory was renamed to `.old`: `stable` has since
  // become a corrupt/incomplete directory, `.old` is the only known-good published copy and
  // `.new` is stale staging. Also damage the package source so recovery cannot rely on a recopy.
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'background.js'), 'package without manifest');
  await fs.mkdir(stable, { recursive: true });
  await fs.writeFile(path.join(stable, 'background.js'), 'corrupt stable');
  const publishedInode = (await fs.stat(stable)).ino;
  await fs.mkdir(backup, { recursive: true });
  await fs.writeFile(path.join(backup, 'manifest.json'), JSON.stringify({ version: '1.9.9' }));
  await fs.writeFile(path.join(backup, 'background.js'), 'last known good');
  await fs.mkdir(stage, { recursive: true });
  await fs.writeFile(path.join(stage, 'manifest.json'), JSON.stringify({ version: '2.0.2' }));
  await fs.writeFile(path.join(stage, 'background.js'), 'uncommitted staging');

  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    writable: true,
    value: resources
  });
  vi.doMock('electron', () => ({
    app: {
      isPackaged: true,
      getPath: (name: string) => (name === 'userData' ? userData : ''),
      getAppPath: () => path.join(base!, 'not-used')
    }
  }));

  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(publishedInode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('last known good');
  expect(JSON.parse(await fs.readFile(path.join(stable, 'manifest.json'), 'utf8'))).toEqual({ version: '1.9.9' });
  await expect(fs.access(backup)).rejects.toBeDefined();
  await expect(fs.access(stage)).rejects.toBeDefined();
});

it('restores an interrupted in-place update even when the mixed published tree still has a manifest', async () => {
  base = await makeTempDir('clf-extension-in-place-recovery-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const backup = `${stable}.old`;
  const stage = `${stable}.new`;

  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.3' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'next package');

  await fs.mkdir(stable, { recursive: true });
  await fs.writeFile(path.join(stable, 'manifest.json'), JSON.stringify({ version: '2.0.2' }));
  await fs.writeFile(path.join(stable, 'background.js'), 'partially replaced');
  const publishedInode = (await fs.stat(stable)).ino;

  await fs.mkdir(backup, { recursive: true });
  await fs.writeFile(path.join(backup, 'manifest.json'), JSON.stringify({ version: '2.0.2' }));
  await fs.writeFile(path.join(backup, 'background.js'), 'last complete package');
  await fs.mkdir(stage, { recursive: true });
  await fs.writeFile(path.join(stage, 'manifest.json'), JSON.stringify({ version: '2.0.3' }));
  await fs.writeFile(path.join(stage, 'background.js'), 'next package');
  await fs.writeFile(path.join(stage, '.chat-on-steroids-source'), 'complete-stage');

  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    writable: true,
    value: resources
  });
  vi.doMock('electron', () => ({
    app: {
      isPackaged: true,
      getPath: (name: string) => (name === 'userData' ? userData : ''),
      getAppPath: () => path.join(base!, 'not-used')
    }
  }));

  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(publishedInode);
  // Recovery first restores the complete old copy, then this same startup safely applies the
  // complete bundled update. The important invariant is that neither step replaces the root.
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('next package');
  expect(JSON.parse(await fs.readFile(path.join(stable, 'manifest.json'), 'utf8'))).toEqual({ version: '2.0.3' });
  await expect(fs.access(backup)).rejects.toBeDefined();
  await expect(fs.access(stage)).rejects.toBeDefined();
});

for (const suffix of ['old', 'new'] as const) {
  it(`does not restore an incomplete .${suffix} extension tree over a complete published copy`, async () => {
    base = await makeTempDir(`clf-extension-incomplete-${suffix}-`);
    const resources = path.join(base, 'resources');
    const bundled = path.join(resources, 'extension');
    const userData = path.join(base, 'user-data');
    const stable = path.join(userData, 'extension');
    await fs.mkdir(bundled, { recursive: true });
    await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.4' }));
    await fs.writeFile(path.join(bundled, 'background.js'), 'complete published worker');
    Object.defineProperty(process, 'resourcesPath', { configurable: true, writable: true, value: resources });
    vi.doMock('electron', () => ({ app: {
      isPackaged: true,
      getPath: (name: string) => (name === 'userData' ? userData : ''),
      getAppPath: () => base!
    } }));
    const { extensionDir } = await import('../src/main/extension-path.js');
    expect(extensionDir()).toBe(stable);
    const marker = await fs.readFile(path.join(stable, '.chat-on-steroids-source'), 'utf8');

    // A crash during recursive copy can leave a manifest and even the marker in the
    // recovery folder without the corresponding worker. The package is unavailable
    // on this restart, so the complete published copy must remain authoritative.
    const partial = `${stable}.${suffix}`;
    await fs.mkdir(partial);
    await fs.copyFile(path.join(stable, 'manifest.json'), path.join(partial, 'manifest.json'));
    await fs.writeFile(path.join(partial, '.chat-on-steroids-source'), marker);
    await fs.rm(path.join(bundled, 'manifest.json'));
    expect(extensionDir()).toBe(stable);
    expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('complete published worker');
    expect(await fs.readFile(path.join(stable, '.chat-on-steroids-source'), 'utf8')).toBe(marker);
    const { getLog } = await import('../src/main/logger.js');
    expect(getLog().some((entry) => entry.level === 'warn' &&
      entry.message.includes(`ignored incomplete .${suffix} copy`))).toBe(true);
  });
}

it('does not roll back from a partial .old copy when the synchronous backup copy throws', async () => {
  base = await makeTempDir('clf-extension-copy-crash-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const backup = `${stable}.old`;
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.4' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'previous known good');
  mockPackagedExtension(resources, userData);

  let interruptCopy = false;
  vi.doMock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual, cpSync: (from: string, to: string, options: Parameters<typeof actual.cpSync>[2]) => {
      if (interruptCopy && from === stable && (to === backup || to === `${backup}.tmp`)) {
        actual.mkdirSync(to, { recursive: true });
        actual.copyFileSync(path.join(stable, 'manifest.json'), path.join(to, 'manifest.json'));
        actual.copyFileSync(path.join(stable, '.chat-on-steroids-source'), path.join(to, '.chat-on-steroids-source'));
        throw new Error('injected interrupted backup copy');
      }
      actual.cpSync(from, to, options);
    } };
  });
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  const inode = (await fs.stat(stable)).ino;
  const marker = await fs.readFile(path.join(stable, '.chat-on-steroids-source'), 'utf8');
  await fs.writeFile(path.join(bundled, 'background.js'), 'new package');
  interruptCopy = true;
  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(inode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('previous known good');
  expect(await fs.readFile(path.join(stable, '.chat-on-steroids-source'), 'utf8')).toBe(marker);
});

it('uses a verified staged extension instead of a corrupt marked backup when published files are damaged', async () => {
  base = await makeTempDir('clf-extension-stage-authority-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const stage = `${stable}.new`;
  const backup = `${stable}.old`;
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.4' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'complete staged worker');
  mockPackagedExtension(resources, userData);
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  const inode = (await fs.stat(stable)).ino;
  const validMarker = await fs.readFile(path.join(stable, '.chat-on-steroids-source'), 'utf8');
  await fs.cp(stable, stage, { recursive: true });
  await fs.rm(path.join(stable, 'background.js'));
  await fs.mkdir(backup);
  await fs.copyFile(path.join(stable, 'manifest.json'), path.join(backup, 'manifest.json'));
  await fs.writeFile(path.join(backup, '.chat-on-steroids-source'), validMarker);
  await fs.rm(path.join(bundled, 'manifest.json'));

  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(inode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('complete staged worker');
  expect(await fs.readFile(path.join(stable, '.chat-on-steroids-source'), 'utf8')).toBe(validMarker);
  await expect(fs.access(stage)).rejects.toBeDefined();
  await expect(fs.access(backup)).rejects.toBeDefined();
});

it('refuses an invalid marked recovery copy when no verified source remains', async () => {
  base = await makeTempDir('clf-extension-no-authority-');
  const resources = path.join(base, 'resources');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const backup = `${stable}.old`;
  await fs.mkdir(path.join(resources, 'extension'), { recursive: true });
  await fs.mkdir(backup, { recursive: true });
  await fs.writeFile(path.join(backup, 'manifest.json'), JSON.stringify({ version: '2.0.4' }));
  await fs.writeFile(path.join(backup, '.chat-on-steroids-source'), '0'.repeat(64));
  mockPackagedExtension(resources, userData);
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBeNull();
  await expect(fs.access(stable)).rejects.toBeDefined();
});

it('retains the verified published copy after a restart finds a partial .old.tmp', async () => {
  base = await makeTempDir('clf-extension-partial-tmp-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const temporary = `${stable}.old.tmp`;
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.5' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'complete worker');
  mockPackagedExtension(resources, userData);
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  const inode = (await fs.stat(stable)).ino;
  await fs.mkdir(temporary);
  await fs.copyFile(path.join(stable, 'manifest.json'), path.join(temporary, 'manifest.json'));
  await fs.rm(path.join(bundled, 'manifest.json'));
  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(inode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('complete worker');
  await expect(fs.access(temporary)).rejects.toBeDefined();
});

it('prefers a verified stage to an unmarked legacy backup when the published tree is damaged', async () => {
  base = await makeTempDir('clf-extension-stage-over-legacy-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const backup = `${stable}.old`;
  const stage = `${stable}.new`;
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.5' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'verified staged worker');
  mockPackagedExtension(resources, userData);
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  const inode = (await fs.stat(stable)).ino;
  await fs.cp(stable, stage, { recursive: true });
  await fs.mkdir(backup);
  await fs.writeFile(path.join(backup, 'manifest.json'), JSON.stringify({ version: '1.0.0' }));
  await fs.writeFile(path.join(backup, 'background.js'), 'legacy unverified worker');
  await fs.rm(path.join(stable, 'background.js'));
  await fs.rm(path.join(bundled, 'manifest.json'));
  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(inode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('verified staged worker');
  await expect(fs.access(stage)).rejects.toBeDefined();
  await expect(fs.access(backup)).rejects.toBeDefined();
});

it('recovers a verified stage when legacy fingerprinting hits an unreadable entry', async () => {
  base = await makeTempDir('clf-extension-unreadable-legacy-recovery-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const stage = `${stable}.new`;
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.5' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'verified replacement worker');
  mockPackagedExtension(resources, userData);
  const initial = await import('../src/main/extension-path.js');
  expect(initial.extensionDir()).toBe(stable);
  await fs.rename(stable, stage);
  await fs.mkdir(stable);
  await fs.writeFile(path.join(stable, 'manifest.json'), JSON.stringify({ version: '1.0.0' }));
  await fs.writeFile(path.join(stable, 'background.js'), 'unverified legacy worker');
  const inode = (await fs.stat(stable)).ino;
  await fs.rm(path.join(bundled, 'manifest.json'));

  let unreadable = true;
  vi.doMock('node:fs', async importOriginal => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual, readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (unreadable && args[0] === path.join(stable, 'background.js')) {
        unreadable = false;
        throw new Error('injected unreadable legacy entry');
      }
      return actual.readFileSync(...args);
    } };
  });
  vi.resetModules();
  const recovered = await import('../src/main/extension-path.js');
  expect(recovered.extensionDir()).toBe(stable);
  expect(unreadable).toBe(false);
  expect((await fs.stat(stable)).ino).toBe(inode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('verified replacement worker');
  await expect(fs.access(stage)).rejects.toBeDefined();
  await expect(fs.access(`${stable}.recovery-incomplete`)).rejects.toBeDefined();
});

it('repairs a same-version published extension whose files no longer match its marker', async () => {
  base = await makeTempDir('clf-extension-same-build-corruption-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.4' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'complete shipped worker');
  mockPackagedExtension(resources, userData);
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  const inode = (await fs.stat(stable)).ino;
  const marker = await fs.readFile(path.join(stable, '.chat-on-steroids-source'), 'utf8');
  await fs.writeFile(path.join(stable, 'background.js'), 'damaged file');
  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(inode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('complete shipped worker');
  expect(await fs.readFile(path.join(stable, '.chat-on-steroids-source'), 'utf8')).toBe(marker);
});

it('does not undo a fully verified publication if backup cleanup fails afterward', async () => {
  base = await makeTempDir('clf-extension-post-commit-cleanup-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const backup = `${stable}.old`;
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.5' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'previous worker');
  mockPackagedExtension(resources, userData);
  let denyCleanup = false;
  vi.doMock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual, rmSync: (target: string, options: Parameters<typeof actual.rmSync>[1]) => {
      if (denyCleanup && target === backup && actual.existsSync(backup) &&
          actual.readFileSync(path.join(stable, 'background.js'), 'utf8') === 'new worker') {
        throw new Error('injected post-publication cleanup failure');
      }
      return actual.rmSync(target, options);
    } };
  });
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  const inode = (await fs.stat(stable)).ino;
  await fs.writeFile(path.join(bundled, 'background.js'), 'new worker');
  denyCleanup = true;
  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(inode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('new worker');
  // The stale verified .old must not win on the next browser lookup, even while
  // the same cleanup failure persists (publication B already became authoritative).
  expect(await fs.readFile(path.join(backup, 'background.js'), 'utf8')).toBe('previous worker');
  await fs.rm(path.join(bundled, 'manifest.json'));
  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(inode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('new worker');
  const { getLog } = await import('../src/main/logger.js');
  expect(getLog().some((entry) => entry.message.includes('verified publication retained despite cleanup failure'))).toBe(true);
});

it('rejects an oversized recovery marker without reading it as unbounded text', async () => {
  base = await makeTempDir('clf-extension-huge-marker-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), '{}');
  await fs.writeFile(path.join(bundled, 'background.js'), 'verified published worker');
  mockPackagedExtension(resources, userData);
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  await fs.cp(stable, `${stable}.old`, { recursive: true });
  await fs.writeFile(path.join(`${stable}.old`, '.chat-on-steroids-source'), 'a'.repeat(1024 * 1024));
  await fs.rm(path.join(bundled, 'manifest.json'));
  let unboundedRead = false;
  vi.doMock('node:fs', async importOriginal => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual, readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (args[0] === path.join(`${stable}.old`, '.chat-on-steroids-source')) unboundedRead = true;
      return actual.readFileSync(...args);
    } };
  });
  vi.resetModules();
  const recovered = await import('../src/main/extension-path.js');
  expect(recovered.extensionDir()).toBe(stable);
  expect(unboundedRead).toBe(false);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('verified published worker');
});

it('promotes a verified stage by rename when stable is absent, never copying a partial tree', async () => {
  base = await makeTempDir('clf-extension-rename-stage-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const stage = `${stable}.new`;
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), '{}');
  await fs.writeFile(path.join(bundled, 'background.js'), 'verified worker');
  mockPackagedExtension(resources, userData);
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  await fs.rename(stable, stage);
  const stagedInode = (await fs.stat(stage)).ino;
  await fs.rm(path.join(bundled, 'manifest.json'));
  let copyingIntoMissingStable = false;
  vi.doMock('node:fs', async importOriginal => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual, cpSync: (from: string, to: string, options: Parameters<typeof actual.cpSync>[2]) => {
      if (from === stage && to === stable) {
        copyingIntoMissingStable = true;
        throw new Error('injected partial recursive copy');
      }
      return actual.cpSync(from, to, options);
    } };
  });
  vi.resetModules();
  const recovered = await import('../src/main/extension-path.js');
  expect(recovered.extensionDir()).toBe(stable);
  expect(copyingIntoMissingStable).toBe(false);
  expect((await fs.stat(stable)).ino).toBe(stagedInode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('verified worker');
});

it('recovers verified stage when abandoned .old.tmp cleanup fails', async () => {
  base = await makeTempDir('clf-extension-tmp-cleanup-failure-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const stage = `${stable}.new`;
  const tmp = `${stable}.old.tmp`;
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), '{}');
  await fs.writeFile(path.join(bundled, 'background.js'), 'verified staged worker');
  mockPackagedExtension(resources, userData);
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  await fs.cp(stable, stage, { recursive: true });
  await fs.rm(path.join(stable, 'background.js'));
  await fs.mkdir(tmp);
  await fs.rm(path.join(bundled, 'manifest.json'));
  vi.doMock('node:fs', async importOriginal => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual, rmSync: (target: string, options: Parameters<typeof actual.rmSync>[1]) => {
      if (target === tmp) throw new Error('injected .old.tmp cleanup failure');
      return actual.rmSync(target, options);
    } };
  });
  vi.resetModules();
  const recovered = await import('../src/main/extension-path.js');
  expect(recovered.extensionDir()).toBe(stable);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('verified staged worker');
});

it('returns a verified rollback even if cleaning its stage and backup fails', async () => {
  base = await makeTempDir('clf-extension-rollback-cleanup-failure-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const stage = `${stable}.new`;
  const backup = `${stable}.old`;
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), '{}');
  await fs.writeFile(path.join(bundled, 'background.js'), 'previous worker');
  mockPackagedExtension(resources, userData);
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  await fs.writeFile(path.join(bundled, 'background.js'), 'new worker');
  let interrupt = true;
  vi.doMock('node:fs', async importOriginal => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual,
      copyFileSync: (from: string, to: string, mode?: number) => {
        if (interrupt && from === path.join(stage, 'background.js') && to.includes('.cos-next-')) {
          interrupt = false;
          throw new Error('injected publication copy failure');
        }
        return actual.copyFileSync(from, to, mode);
      },
      rmSync: (target: string, options: Parameters<typeof actual.rmSync>[1]) => {
        if ((target === stage || target === backup) && actual.existsSync(backup)) throw new Error('injected rollback cleanup failure');
        return actual.rmSync(target, options);
      }
    };
  });
  vi.resetModules();
  const recovered = await import('../src/main/extension-path.js');
  expect(recovered.extensionDir()).toBe(stable);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('previous worker');
});

it('reports update not ready when the shipped build stamp remains but publication is unverified', async () => {
  base = await makeTempDir('clf-extension-update-false-ready-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.5' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'complete worker');
  await fs.writeFile(path.join(bundled, 'build-stamp.txt'), 'bbbbbbbbbbbb\n');
  mockPackagedExtension(resources, userData);
  let denyCopy = false;
  vi.doMock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual, cpSync: (from: string, to: string, options: Parameters<typeof actual.cpSync>[2]) => {
      if (denyCopy && from === bundled && to === `${stable}.new`) throw new Error('injected package copy failure');
      return actual.cpSync(from, to, options);
    } };
  });
  const { extensionDir, prepareExtensionUpdate, setShippedExtensionBuildForTest } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  setShippedExtensionBuildForTest('bbbbbbbbbbbb');
  await fs.writeFile(path.join(stable, 'background.js'), 'damaged worker');
  denyCopy = true;
  expect(prepareExtensionUpdate('aaaaaaaaaaaa')).toEqual({ build: 'bbbbbbbbbbbb', ready: false });
});

it('never upgrades an incomplete legacy backup into a trusted ready-to-reload build', async () => {
  base = await makeTempDir('clf-extension-legacy-unverified-backup-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const stage = `${stable}.new`;
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.5' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'complete worker');
  await fs.writeFile(path.join(bundled, 'build-stamp.txt'), 'bbbbbbbbbbbb\n');
  mockPackagedExtension(resources, userData);
  let denyPublication = false;
  vi.doMock('node:fs', async importOriginal => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual, copyFileSync: (from: string, to: string, mode?: number) => {
      if (denyPublication && from === path.join(stage, 'background.js') && to.includes('.cos-next-'))
        throw new Error('injected publication failure after backup staging');
      return actual.copyFileSync(from, to, mode);
    } };
  });
  const { extensionDir, prepareExtensionUpdate, setShippedExtensionBuildForTest } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  setShippedExtensionBuildForTest('bbbbbbbbbbbb');
  // An old unmarked folder has the right manifest and build stamp but no worker.
  await fs.rm(path.join(stable, '.chat-on-steroids-source'));
  await fs.rm(path.join(stable, 'background.js'));
  denyPublication = true;
  expect(prepareExtensionUpdate('aaaaaaaaaaaa')).toEqual({ build: 'bbbbbbbbbbbb', ready: false });
  expect(extensionDir()).toBe(stable);
  await expect(fs.access(path.join(stable, '.chat-on-steroids-source'))).rejects.toBeDefined();
  await expect(fs.access(path.join(stable, 'background.js'))).rejects.toBeDefined();
});

for (const failingFile of ['background.js', 'worker.js'] as const) {
  it(`does not expose a partially restored legacy tree when ${failingFile} copy fails`, async () => {
    base = await makeTempDir('clf-extension-recover-legacy-failure-');
    const resources = path.join(base, 'resources');
    const bundled = path.join(resources, 'extension');
    const userData = path.join(base, 'user-data');
    const stable = path.join(userData, 'extension');
    const stage = `${stable}.new`;
    await fs.mkdir(bundled, { recursive: true });
    await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.5' }));
    await fs.writeFile(path.join(bundled, 'background.js'), 'fresh background');
    await fs.writeFile(path.join(bundled, 'worker.js'), 'fresh worker');
    mockPackagedExtension(resources, userData);
    const initial = await import('../src/main/extension-path.js');
    expect(initial.extensionDir()).toBe(stable);
    await fs.cp(stable, stage, { recursive: true });
    await fs.rm(path.join(stable, '.chat-on-steroids-source'));
    await fs.writeFile(path.join(stable, 'background.js'), 'legacy background');
    await fs.rm(path.join(bundled, 'manifest.json'));
    let interrupted = true;
    vi.doMock('node:fs', async importOriginal => {
      const actual = await importOriginal<typeof import('node:fs')>();
      return { ...actual, copyFileSync: (from: string, to: string, mode?: number) => {
        if (interrupted && from === path.join(stage, failingFile) && to.includes('.cos-next-'))
          throw new Error('injected in-place restore interruption');
        return actual.copyFileSync(from, to, mode);
      } };
    });
    vi.resetModules();
    const recovered = await import('../src/main/extension-path.js');
    // The first file failing has not changed legacy; the second has already
    // replaced background.js, and must fail closed instead of opening a mixed tree.
    expect(recovered.extensionDir()).toBe(failingFile === 'background.js' ? stable : null);
    expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8'))
      .toBe(failingFile === 'background.js' ? 'legacy background' : 'fresh background');
    expect(await fs.readFile(path.join(stage, 'background.js'), 'utf8')).toBe('fresh background');
    // Repeated failures must not promote a previously rejected mixed legacy tree.
    // On the first-file failure, by contrast, untouched legacy remains usable.
    expect(recovered.extensionDir()).toBe(failingFile === 'background.js' ? stable : null);
    if (failingFile === 'worker.js') {
      await fs.access(`${stable}.recovery-incomplete`);
      const { getLog } = await import('../src/main/logger.js');
      expect(getLog().some(entry => entry.message.includes('refused incomplete legacy publication') &&
        entry.message.includes('injected in-place restore interruption'))).toBe(true);
      vi.resetModules(); // Simulate process reinitialization with the same on-disk recovery state.
      const restarted = await import('../src/main/extension-path.js');
      expect(restarted.extensionDir()).toBeNull();
    } else {
      await expect(fs.access(`${stable}.recovery-incomplete`)).rejects.toBeDefined();
    }
    interrupted = false;
    expect(recovered.extensionDir()).toBe(stable);
    expect(await fs.readFile(path.join(stable, 'worker.js'), 'utf8')).toBe('fresh worker');
    await expect(fs.access(`${stable}.recovery-incomplete`)).rejects.toBeDefined();
  });
}

it('offers a newer extension build without touching the folder until an idle extension asks', async () => {
  base = await makeTempDir('clf-extension-offer-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '9.9.9' }));
  await fs.writeFile(path.join(bundled, 'build-stamp.txt'), 'bbbbbbbbbbbb\n');
  Object.defineProperty(process, 'resourcesPath', { configurable: true, writable: true, value: resources });
  vi.doMock('electron', () => ({ app: { isPackaged: true, getPath: (name: string) => (name === 'userData' ? userData : ''), getAppPath: () => base! } }));
  const { extensionUpdateOffer, prepareExtensionUpdate, materializedExtensionBuild } = await import('../src/main/extension-path.js');
  expect(extensionUpdateOffer(null)).toBeNull(); // an unstamped checkout cannot be compared
  expect(extensionUpdateOffer('bbbbbbbbbbbb')).toBeNull();
  expect(extensionUpdateOffer('aaaaaaaaaaaa')).toEqual({ build: 'bbbbbbbbbbbb' });
  // Offering must not replace the folder a live service worker still runs from.
  expect(materializedExtensionBuild()).toBeNull();
  expect(prepareExtensionUpdate('bbbbbbbbbbbb')).toBeNull();
  expect(prepareExtensionUpdate('aaaaaaaaaaaa')).toEqual({ build: 'bbbbbbbbbbbb', ready: true });
  expect(materializedExtensionBuild()).toBe('bbbbbbbbbbbb');
});
