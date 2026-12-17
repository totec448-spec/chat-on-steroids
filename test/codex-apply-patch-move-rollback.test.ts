import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const removeFailure = vi.hoisted(() => ({ path: '', mutateDestination: '', mutateContent: '' }));
const readFailure = vi.hoisted(() => ({ path: '' }));

function permissionDenied(): NodeJS.ErrnoException {
  const error = new Error('permission denied while reading destination') as NodeJS.ErrnoException;
  error.code = 'EACCES';
  return error;
}

vi.mock('../src/main/codex/filesystem.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/codex/filesystem.js')>();
  const nodeFs = await import('node:fs/promises');
  return {
    ...actual,
    readFile: async (target: string, maxBytes?: number) => {
      if (readFailure.path && target === readFailure.path) throw permissionDenied();
      return actual.readFile(target, maxBytes);
    },
    readFileText: async (target: string) => {
      if (readFailure.path && target === readFailure.path) throw permissionDenied();
      return actual.readFileText(target);
    },
    remove: async (target: string, options: Parameters<typeof actual.remove>[1]) => {
      if (removeFailure.path && target === removeFailure.path) {
        if (removeFailure.mutateDestination) {
          await nodeFs.writeFile(removeFailure.mutateDestination, removeFailure.mutateContent, 'utf8');
        }
        const error = new Error('sharing violation while deleting source') as NodeJS.ErrnoException;
        error.code = 'EPERM';
        throw error;
      }
      return actual.remove(target, options);
    }
  };
});

import { executeApplyPatch } from '../src/main/codex/apply-patch/index.js';

const roots: string[] = [];

describe('apply_patch move rollback', () => {
  afterEach(async () => {
    removeFailure.path = '';
    readFailure.path = '';
    removeFailure.mutateDestination = '';
    removeFailure.mutateContent = '';
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('restores an occupied destination when source deletion fails after the destination write', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'clf-patch-move-rollback-'));
    roots.push(root);
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'destination.txt');
    await writeFile(source, 'source-before\n', 'utf8');
    await writeFile(destination, 'destination-before\n', 'utf8');
    removeFailure.path = source;

    const result = await executeApplyPatch({
      cwd: root,
      patch: `*** Begin Patch
*** Update File: source.txt
*** Move to: destination.txt
@@
-source-before
+source-after
*** End Patch`
    });

    expect(result.exitCode).toBe(1);
    await expect(readFile(source, 'utf8')).resolves.toBe('source-before\n');
    await expect(readFile(destination, 'utf8')).resolves.toBe('destination-before\n');
    expect(result.delta.changes).toEqual([]);
    expect(result.delta.exact).toBe(true);
  });

  it('does not overwrite a newer destination edit while rolling back a failed move', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'clf-patch-move-rollback-race-'));
    roots.push(root);
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'destination.txt');
    await writeFile(source, 'source-before\n', 'utf8');
    await writeFile(destination, 'destination-before\n', 'utf8');
    removeFailure.path = source;
    removeFailure.mutateDestination = destination;
    removeFailure.mutateContent = 'external-newer-edit\n';

    const result = await executeApplyPatch({
      cwd: root,
      patch: `*** Begin Patch
*** Update File: source.txt
*** Move to: destination.txt
@@
-source-before
+source-after
*** End Patch`
    });

    expect(result.exitCode).toBe(1);
    await expect(readFile(source, 'utf8')).resolves.toBe('source-before\n');
    await expect(readFile(destination, 'utf8')).resolves.toBe('external-newer-edit\n');
    expect(result.delta.exact).toBe(false);
  });

  const MOVE_PATCH = `*** Begin Patch
*** Update File: source.txt
*** Move to: destination.bin
@@
-source-before
+source-after
*** End Patch`;
  const BINARY = Buffer.from([0xff, 0xfe, 0x80]);

  it('restores the exact bytes of a binary destination when source deletion fails', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'clf-patch-move-rollback-bin-'));
    roots.push(root);
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'destination.bin');
    await writeFile(source, 'source-before\n', 'utf8');
    await writeFile(destination, BINARY);
    removeFailure.path = source;

    const result = await executeApplyPatch({ cwd: root, patch: MOVE_PATCH });

    expect(result.exitCode).toBe(1);
    await expect(readFile(source, 'utf8')).resolves.toBe('source-before\n');
    expect((await readFile(destination)).equals(BINARY)).toBe(true);
    expect(result.delta.changes).toEqual([]);
  });

  it('still removes a destination that did not exist when source deletion fails', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'clf-patch-move-rollback-missing-'));
    roots.push(root);
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'destination.bin');
    await writeFile(source, 'source-before\n', 'utf8');
    removeFailure.path = source;

    const result = await executeApplyPatch({ cwd: root, patch: MOVE_PATCH });

    expect(result.exitCode).toBe(1);
    await expect(readFile(source, 'utf8')).resolves.toBe('source-before\n');
    await expect(readFile(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(result.delta.exact).toBe(true);
  });

  it('still moves onto a binary destination when nothing fails', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'clf-patch-move-binary-ok-'));
    roots.push(root);
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'destination.bin');
    await writeFile(source, 'source-before\n', 'utf8');
    await writeFile(destination, BINARY);

    const result = await executeApplyPatch({ cwd: root, patch: MOVE_PATCH });

    expect(result.exitCode).toBe(0);
    await expect(readFile(source, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(destination, 'utf8')).resolves.toBe('source-after\n');
  });

  it('refuses a move onto a destination it cannot read, before writing anything', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'clf-patch-move-unreadable-'));
    roots.push(root);
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'destination.bin');
    await writeFile(source, 'source-before\n', 'utf8');
    await writeFile(destination, BINARY);
    readFailure.path = destination;

    const result = await executeApplyPatch({ cwd: root, patch: MOVE_PATCH });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('destination.bin');
    expect(result.stderr).toContain('changed neither its source nor its destination');
    expect(result.stderr).not.toContain('Nothing was changed');
    await expect(readFile(source, 'utf8')).resolves.toBe('source-before\n');
    readFailure.path = '';
    expect((await readFile(destination)).equals(BINARY)).toBe(true);
    expect(result.delta.changes).toEqual([]);
  });

  // Mirrors MOVE_DESTINATION_BACKUP_MAX_BYTES in src/main/codex/apply-patch/index.ts.
  const BACKUP_LIMIT = 64 * 1024 * 1024;

  it('refuses a UTF-8 text destination just over the backup limit, before writing anything', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'clf-patch-move-too-big-'));
    roots.push(root);
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'destination.bin');
    await writeFile(source, 'source-before\n', 'utf8');
    await writeFile(destination, Buffer.alloc(BACKUP_LIMIT + 1, 0x61));

    const result = await executeApplyPatch({ cwd: root, patch: MOVE_PATCH });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('destination.bin');
    expect(result.stderr).toContain('changed neither its source nor its destination');
    await expect(readFile(source, 'utf8')).resolves.toBe('source-before\n');
    expect((await stat(destination)).size).toBe(BACKUP_LIMIT + 1);
    expect(result.delta.changes).toEqual([]);
  });

  it('accepts a UTF-8 text destination of exactly the backup limit and restores it when the move fails', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'clf-patch-move-at-limit-'));
    roots.push(root);
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'destination.bin');
    const original = Buffer.alloc(BACKUP_LIMIT, 0x61);
    await writeFile(source, 'source-before\n', 'utf8');
    await writeFile(destination, original);
    removeFailure.path = source;

    const result = await executeApplyPatch({ cwd: root, patch: MOVE_PATCH });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Failed to remove original');
    await expect(readFile(source, 'utf8')).resolves.toBe('source-before\n');
    expect((await readFile(destination)).equals(original)).toBe(true);
  });

  it('restores the exact bytes of a destination that starts with a byte-order mark', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'clf-patch-move-rollback-bom-'));
    roots.push(root);
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'destination.bin');
    const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('bom-before\r\n', 'utf8')]);
    await writeFile(source, 'source-before\n', 'utf8');
    await writeFile(destination, original);
    removeFailure.path = source;

    const result = await executeApplyPatch({ cwd: root, patch: MOVE_PATCH });

    expect(result.exitCode).toBe(1);
    await expect(readFile(source, 'utf8')).resolves.toBe('source-before\n');
    expect((await readFile(destination)).equals(original)).toBe(true);
    expect(result.delta.changes).toEqual([]);
  });

  it('refuses a directory as destination, before its source or the directory changes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'clf-patch-move-dir-destination-'));
    roots.push(root);
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'destination.bin');
    await writeFile(source, 'source-before\n', 'utf8');
    await mkdir(destination);

    const result = await executeApplyPatch({ cwd: root, patch: MOVE_PATCH });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('destination.bin');
    expect(result.stderr).toContain('changed neither its source nor its destination');
    await expect(readFile(source, 'utf8')).resolves.toBe('source-before\n');
    expect((await stat(destination)).isDirectory()).toBe(true);
    await expect(readdir(destination)).resolves.toEqual([]);
    expect(result.delta.changes).toEqual([]);
  });
});
