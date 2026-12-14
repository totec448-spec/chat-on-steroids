import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { approvedManagedSkillLink, sameSkillLink, type ApprovedSkillLink } from '../src/main/skill-links.js';
import type { Root } from '../src/shared/types.js';

const linkType = process.platform === 'win32' ? 'junction' : 'dir';
let base: string;
let managed: string;
let approved: string;

const root = (name: string, folder: string): Root => ({ name, path: folder });
const link = (target: string, id: string) => fs.symlink(target, path.join(managed, id), linkType);
const makeDir = async (...parts: string[]) => {
  const directory = path.join(base, ...parts);
  await fs.mkdir(directory, { recursive: true });
  return directory;
};

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cos-skill-links-')));
  managed = await makeDir('managed');
  approved = await makeDir('approved');
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

describe('approvedManagedSkillLink', () => {
  it('accepts a link to a directory inside an approved root and reports its canonical target', async () => {
    const target = await makeDir('approved', 'packages', 'review');
    await link(target, 'review');

    const result = await approvedManagedSkillLink(managed, 'review', [root('work', approved)]);

    expect(result).not.toBeNull();
    expect(result!.real).toBe(target);
    const stat = await fs.lstat(path.join(managed, 'review'));
    expect(result!.identity).toEqual({
      dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs
    });
  });

  it('accepts a link whose target is the approved root folder itself', async () => {
    await link(approved, 'whole');
    expect((await approvedManagedSkillLink(managed, 'whole', [root('work', approved)]))?.real).toBe(approved);
  });

  it('follows a chain of links and reports the final directory', async () => {
    const target = await makeDir('approved', 'real');
    const middle = path.join(approved, 'middle');
    await fs.symlink(target, middle, linkType);
    await link(middle, 'chained');

    expect((await approvedManagedSkillLink(managed, 'chained', [root('work', approved)]))?.real).toBe(target);
  });

  it('accepts a target under any one of several approved roots', async () => {
    const other = await makeDir('other');
    const target = await makeDir('other', 'pkg');
    await link(target, 'pkg');

    const result = await approvedManagedSkillLink(managed, 'pkg', [root('work', approved), root('other', other)]);
    expect(result?.real).toBe(target);
  });

  it('refuses a target outside every approved root', async () => {
    const outside = await makeDir('outside', 'review');
    await link(outside, 'review');
    expect(await approvedManagedSkillLink(managed, 'review', [root('work', approved)])).toBeNull();
  });

  it('refuses a sibling folder whose name only starts like an approved root', async () => {
    const evil = await makeDir('approved-evil', 'review');
    await link(evil, 'review');
    expect(await approvedManagedSkillLink(managed, 'review', [root('work', approved)])).toBeNull();
  });

  it('refuses everything when no root is approved', async () => {
    const target = await makeDir('approved', 'review');
    await link(target, 'review');
    expect(await approvedManagedSkillLink(managed, 'review', [])).toBeNull();
  });

  it.each(['skills', 'Skills', 'SKILLS'])('does not let a root named %s authorise a target', async (name) => {
    const target = await makeDir('approved', 'review');
    await link(target, 'review');
    expect(await approvedManagedSkillLink(managed, 'review', [root(name, approved)])).toBeNull();
  });

  it('still uses an ordinary root listed next to the managed skills root', async () => {
    const target = await makeDir('approved', 'review');
    await link(target, 'review');
    const result = await approvedManagedSkillLink(managed, 'review', [root('skills', managed), root('work', approved)]);
    expect(result?.real).toBe(target);
  });

  it('refuses a root whose folder no longer exists, without throwing', async () => {
    const target = await makeDir('gone', 'review');
    await link(target, 'review');
    const roots = [root('gone', path.join(base, 'gone')), root('work', approved)];
    await fs.rm(path.join(base, 'gone'), { recursive: true });
    await expect(approvedManagedSkillLink(managed, 'review', roots)).resolves.toBeNull();
  });

  it('refuses a link that escapes the approved root through a nested link', async () => {
    const outside = await makeDir('outside', 'review');
    const inside = path.join(approved, 'door');
    await fs.symlink(outside, inside, linkType);
    await link(inside, 'review');
    expect(await approvedManagedSkillLink(managed, 'review', [root('work', approved)])).toBeNull();
  });

  // A file symlink needs symlink privilege (Developer Mode) on Windows, unlike the junctions used elsewhere in this file.
  it.skipIf(process.platform === 'win32')('refuses a link to a regular file', async () => {
    const file = path.join(approved, 'SKILL.md');
    await fs.writeFile(file, '# skill');
    await fs.symlink(file, path.join(managed, 'file-skill'), 'file');
    expect(await approvedManagedSkillLink(managed, 'file-skill', [root('work', approved)])).toBeNull();
  });

  it('refuses a dangling link', async () => {
    await link(path.join(approved, 'missing'), 'dangling');
    expect(await approvedManagedSkillLink(managed, 'dangling', [root('work', approved)])).toBeNull();
  });

  it('refuses a link that points at itself', async () => {
    await fs.symlink(path.join(managed, 'loop'), path.join(managed, 'loop'), linkType);
    expect(await approvedManagedSkillLink(managed, 'loop', [root('work', approved)])).toBeNull();
  });

  it('leaves an ordinary package directory to the caller by returning null', async () => {
    await makeDir('managed', 'plain');
    expect(await approvedManagedSkillLink(managed, 'plain', [root('work', approved)])).toBeNull();
  });

  it('returns null for a package directory even when an approved root contains the managed folder', async () => {
    await makeDir('managed', 'plain');
    expect(await approvedManagedSkillLink(managed, 'plain', [root('everything', base)])).toBeNull();
  });

  it('returns null for an id with no entry', async () => {
    expect(await approvedManagedSkillLink(managed, 'absent', [root('work', approved)])).toBeNull();
  });

  it('returns null when the managed folder itself is missing', async () => {
    expect(await approvedManagedSkillLink(path.join(base, 'nowhere'), 'review', [root('work', approved)])).toBeNull();
  });

  describe('skill id check', () => {
    // Each id below names a real, approved link, so only the id check can turn it away.
    it.each([
      ['upper case letters', 'Review'],
      ['a leading dash', '-review'],
      ['a trailing dot', 'review.'],
      ['a space', 'my review'],
      ['an id longer than 64 characters', 'a'.repeat(65)]
    ])('rejects %s even when a link of that name exists', async (_name, id) => {
      const target = await makeDir('approved', 'review');
      await link(target, id);
      expect(await approvedManagedSkillLink(managed, id, [root('work', approved)])).toBeNull();
    });

    it('rejects an id with a separator that would reach a link below the managed folder', async () => {
      const target = await makeDir('approved', 'review');
      await makeDir('managed', 'nested');
      await fs.symlink(target, path.join(managed, 'nested', 'review'), linkType);
      expect(await approvedManagedSkillLink(managed, 'nested/review', [root('work', approved)])).toBeNull();
    });

    it('rejects an id that climbs out of the managed folder', async () => {
      const target = await makeDir('approved', 'review');
      await fs.symlink(target, path.join(base, 'escape'), linkType);
      expect(await approvedManagedSkillLink(managed, '../escape', [root('work', approved)])).toBeNull();
    });

    it.each(['', '.'])('rejects %j even when the managed folder is itself an approved link', async (id) => {
      const target = await makeDir('approved', 'review');
      const aliased = path.join(base, 'aliased');
      await fs.symlink(target, aliased, linkType);
      expect(await approvedManagedSkillLink(aliased, id, [root('work', approved)])).toBeNull();
    });

    it('accepts dots, dashes and underscores inside an id and a 64 character id', async () => {
      const target = await makeDir('approved', 'review');
      for (const id of ['a.b_c-d', 'a'.repeat(64), '9lives']) {
        await link(target, id);
        expect((await approvedManagedSkillLink(managed, id, [root('work', approved)]))?.real).toBe(target);
      }
    });
  });
});

describe('sameSkillLink', () => {
  const identity = { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 };
  const sample = (over: Partial<ApprovedSkillLink['identity']> = {}, real = '/approved/a'): ApprovedSkillLink =>
    ({ real, identity: { ...identity, ...over } });

  it('is true for the same target and identity', () => {
    expect(sameSkillLink(sample(), sample())).toBe(true);
  });

  it.each(['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'] as const)('is false when only %s differs', (field) => {
    expect(sameSkillLink(sample(), sample({ [field]: identity[field] + 1 }))).toBe(false);
  });

  it('is false for a different target with the same identity', () => {
    expect(sameSkillLink(sample(), sample({}, '/approved/b'))).toBe(false);
  });

  it('does not treat a parent and child path as the same target', () => {
    expect(sameSkillLink(sample({}, '/approved'), sample({}, '/approved/a'))).toBe(false);
    expect(sameSkillLink(sample({}, '/approved/a'), sample({}, '/approved'))).toBe(false);
  });

  it('does not treat a folder and a sibling sharing its name prefix as the same target', () => {
    expect(sameSkillLink(sample({}, '/approved/a'), sample({}, '/approved/ab'))).toBe(false);
  });

  it('ignores a trailing separator on the target', () => {
    expect(sameSkillLink(sample({}, '/approved/a'), sample({}, '/approved/a/'))).toBe(true);
  });

  it('tells a link apart from the same link retargeted at another approved folder', async () => {
    const one = await makeDir('approved', 'one');
    const two = await makeDir('approved', 'two');
    const roots = [root('work', approved)];
    await link(one, 'moving');
    const before = await approvedManagedSkillLink(managed, 'moving', roots);
    await fs.unlink(path.join(managed, 'moving'));
    await link(two, 'moving');
    const after = await approvedManagedSkillLink(managed, 'moving', roots);

    expect(before && after).toBeTruthy();
    expect(sameSkillLink(before!, after!)).toBe(false);
    expect(sameSkillLink(before!, before!)).toBe(true);
  });

  it('accepts two reads of an untouched link as the same', async () => {
    const target = await makeDir('approved', 'steady');
    await link(target, 'steady');
    const roots = [root('work', approved)];
    const first = await approvedManagedSkillLink(managed, 'steady', roots);
    const second = await approvedManagedSkillLink(managed, 'steady', roots);
    expect(sameSkillLink(first!, second!)).toBe(true);
  });
});
