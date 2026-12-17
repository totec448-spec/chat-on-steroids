import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
    await expect(readFile(source, 'utf8')).resolves.toBe('source-before\n');
    readFailure.path = '';
    expect((await readFile(destination)).equals(BINARY)).toBe(true);
    expect(result.delta.changes).toEqual([]);
  });
});
