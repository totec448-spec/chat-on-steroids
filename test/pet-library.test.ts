import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import authoredManifest from '../src/renderer/pet-assets/animations.json';

const durable = vi.hoisted(() => ({ value: null as unknown }));
const probe = vi.hoisted(() => ({ decoded: 0, info: [] as string[], warn: [] as string[] }));
vi.mock('../src/main/logger.js', () => ({
  logInfo: (message: string) => { probe.info.push(message); },
  logWarn: (message: string) => { probe.warn.push(message); }
}));
vi.mock('../src/main/durable.js', () => ({
  readDurable: async () => durable.value,
  writeDurableSoon: (_name: string, value: unknown) => { durable.value = structuredClone(value); }
}));
vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: (bytes: Buffer) => {
      probe.decoded += 1;
      const size = JSON.parse(bytes.toString()) as { width: number; height: number };
      return {
        isEmpty: () => !size.width || !size.height,
        getSize: () => size,
        crop: () => ({ resize: () => ({ toDataURL: () => 'data:image/png;base64,cHJldmlldw==' }) }),
        resize: () => ({ toPNG: () => Buffer.from('preview-sheet') })
      };
    }
  }
}));

import {
  BUILTIN_PET_ID,
  deletePet,
  importPet,
  initPetLibrary,
  loadPetAsset,
  petLibraryState,
  petPositions,
  setPetEnabled,
  setPetFavorite,
  setPetPosition
} from '../src/main/pet-library.js';

let temporary = '';

function packagePet(
  id: string,
  overrides: Record<string, unknown> = {},
  dimensions = { width: 1280, height: 1920 },
  editAnimations?: (manifest: any) => void
): string {
  const folder = path.join(temporary, `source-${id}`); fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'pet.json'), JSON.stringify({ format: 'cos-pet', version: 1, id, displayName: id[0]!.toUpperCase() + id.slice(1), description: `${id} friend`, ...overrides }));
  fs.writeFileSync(path.join(folder, 'atlas.png'), JSON.stringify(dimensions));
  const animations = structuredClone(authoredManifest); editAnimations?.(animations);
  fs.writeFileSync(path.join(folder, 'animations.json'), JSON.stringify(animations));
  fs.writeFileSync(path.join(folder, 'ignored.txt'), 'not imported');
  return folder;
}

beforeEach(async () => {
  durable.value = null;
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-pets-simple-'));
  await initPetLibrary(temporary);
});

afterEach(() => {
  const parent = path.resolve(os.tmpdir()), resolved = path.resolve(temporary);
  if (path.dirname(resolved) !== parent || !path.basename(resolved).startsWith('cos-pets-simple-')) throw new Error('Unexpected test cleanup path.');
  fs.rmSync(resolved, { recursive: true, force: true });
});

describe('simple compatible pet library', () => {
  it('imports only a validated Tur Tur-compatible CoS Pet package into the managed library', () => {
    importPet(packagePet('willow'));
    const state = petLibraryState();
    expect(state.pets).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: BUILTIN_PET_ID, builtin: true }),
      expect.objectContaining({ id: 'willow', kind: 'cos', previewDataUrl: 'data:image/png;base64,cHJldmlldw==' })
    ]));
    expect(fs.readdirSync(path.join(temporary, 'pets', 'willow')).toSorted()).toEqual(['animations.json', 'atlas.png', 'pet.json']);
  });

  it('allows several active pets and keeps favorites as presentation order only', () => {
    importPet(packagePet('willow')); importPet(packagePet('moss'));
    setPetEnabled(BUILTIN_PET_ID, true); setPetEnabled('willow', true); setPetEnabled('moss', true);
    const next = setPetFavorite('moss', true);
    expect(next.pets.filter(pet => pet.enabled).map(pet => pet.id).toSorted()).toEqual([BUILTIN_PET_ID, 'moss', 'willow'].toSorted());
    expect(next.pets[0]).toMatchObject({ id: 'moss', favorite: true, enabled: true });
  });

  it('deletes imported pets and never deletes the bundled pet', () => {
    importPet(packagePet('willow')); setPetEnabled('willow', true); setPetFavorite('willow', true);
    expect(() => deletePet(BUILTIN_PET_ID)).toThrow('cannot be deleted');
    const next = deletePet('willow');
    expect(next.pets.some(pet => pet.id === 'willow')).toBe(false);
    expect(fs.existsSync(path.join(temporary, 'pets', 'willow'))).toBe(false);
  });

  it('rejects legacy v2 packages, wrong atlas dimensions and incomplete Tur Tur hand anchors', () => {
    expect(() => importPet(packagePet('short', {}, { width: 1280, height: 1760 }))).toThrow('1280×1920');
    const legacy = packagePet('legacy');
    fs.writeFileSync(path.join(legacy, 'pet.json'), JSON.stringify({ id: 'legacy', displayName: 'Legacy', description: '', spriteVersionNumber: 2, spritesheetPath: 'spritesheet.webp' }));
    expect(() => importPet(legacy)).toThrow('valid CoS Pets pet.json');
    expect(() => importPet(packagePet('hands', {}, undefined, manifest => { delete manifest.hands['69']; }))).toThrow('frame 69');
    expect(() => importPet(packagePet(BUILTIN_PET_ID))).toThrow('reserved');
  });

  it('loads the same authored manifest with the runtime atlas and smaller preview atlas', () => {
    importPet(packagePet('willow'));
    const runtime = loadPetAsset('willow', false);
    expect(runtime.atlasDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(runtime.manifest.frameCount).toBe(96);
    expect(runtime.manifest.animations.punch.frames).toHaveLength(18);
    expect(loadPetAsset('willow', true).atlasDataUrl).toBe('data:image/png;base64,cHJldmlldy1zaGVldA==');
  });

  it('keeps where a desktop pet was dropped in the app\'s own saved state, cleaned and bounded', async () => {
    importPet(packagePet('willow'));
    expect(petPositions()).toEqual({});
    setPetPosition('willow', 300.4, 200.6);
    setPetPosition(BUILTIN_PET_ID, 12, 34);
    expect(petPositions()).toEqual({ willow: { x: 300, y: 201 }, [BUILTIN_PET_ID]: { x: 12, y: 34 } });
    expect(durable.value).toMatchObject({ version: 1, positions: { willow: { x: 300, y: 201 } } });
    expect(() => setPetPosition('Not A Pet', 1, 1)).toThrow('Invalid pet id');
    expect(() => setPetPosition('ghost', 1, 1)).toThrow('not installed');
    expect(() => setPetPosition('willow', Number.NaN, 1)).toThrow('position');
    expect(() => setPetPosition('willow', 1, 1e9)).toThrow('position');
    expect(petPositions().willow).toEqual({ x: 300, y: 201 });
    await initPetLibrary(temporary);
    expect(petPositions()).toEqual({ willow: { x: 300, y: 201 }, [BUILTIN_PET_ID]: { x: 12, y: 34 } });
  });

  it('starts without positions when the saved state has none, or holds damaged ones', async () => {
    durable.value = { version: 1, enabled: [], favorites: [] };
    await initPetLibrary(temporary);
    expect(petPositions()).toEqual({});
    durable.value = { version: 1, enabled: [], favorites: [], positions: {
      good: { x: 1, y: 2 }, 'BAD ID': { x: 1, y: 2 }, nan: { x: 'a', y: 2 }, far: { x: 1e12, y: 0 }, list: [1, 2], nothing: null
    } };
    await initPetLibrary(temporary);
    expect(petPositions()).toEqual({ good: { x: 1, y: 2 } });
    durable.value = { version: 1, enabled: [], favorites: [], positions: 'broken' };
    await initPetLibrary(temporary);
    expect(petPositions()).toEqual({});
  });

  it('forgets the position of a deleted pet', () => {
    importPet(packagePet('willow'));
    setPetPosition('willow', 10, 10);
    deletePet('willow');
    expect(petPositions()).toEqual({});
  });

  it('keeps a saved position for the built-in pet, every bundled pet and every import', async () => {
    const ids = [BUILTIN_PET_ID, ...Array.from({ length: 100 }, (_, n) => `bundled-${n}`), ...Array.from({ length: 100 }, (_, n) => `import-${n}`)];
    durable.value = { version: 1, enabled: [], favorites: [], positions: Object.fromEntries([...ids, 'one-too-many'].map((id, n) => [id, { x: n, y: n }])) };
    await initPetLibrary(temporary);
    expect(Object.keys(petPositions())).toEqual(ids);
  });

  it('saves a position without reading or decoding the pet package', () => {
    importPet(packagePet('willow'));
    probe.decoded = 0;
    setPetPosition('willow', 40, 50);
    expect(probe.decoded).toBe(0);
    expect(petPositions().willow).toEqual({ x: 40, y: 50 });
    expect(() => setPetPosition('ghost', 1, 1)).toThrow('not installed');
    fs.mkdirSync(path.join(temporary, 'pets', 'plain-folder'));
    expect(() => setPetPosition('plain-folder', 1, 1)).not.toThrow();
    expect(probe.decoded).toBe(0);
  });

  it('writes one log line for a refused position and one for a position that did not change', () => {
    importPet(packagePet('willow'));
    probe.info.length = 0; probe.warn.length = 0;
    expect(() => setPetPosition('willow', 1e9, 0)).toThrow('position');
    expect(probe.warn).toEqual(['pet position save refused: the position is not a usable screen position']);
    setPetPosition('willow', 7, 8);
    expect(probe.info).toEqual([]);
    setPetPosition('willow', 7, 8);
    expect(probe.info).toEqual(['pet position save skipped: the pet already stands there']);
  });

  it('keeps the position just saved when the saved state is already full, dropping the oldest instead', async () => {
    const others = [...Array.from({ length: 100 }, (_, n) => `bundled-${n}`), ...Array.from({ length: 100 }, (_, n) => `import-${n}`), 'extra-one'];
    durable.value = { version: 1, enabled: [], favorites: [], positions: Object.fromEntries(others.map((id, n) => [id, { x: n, y: n }])) };
    await initPetLibrary(temporary);
    expect(Object.keys(petPositions())).toHaveLength(201);
    setPetPosition(BUILTIN_PET_ID, 321, 123);
    expect(Object.keys(petPositions())).toHaveLength(201);
    expect(petPositions()[BUILTIN_PET_ID]).toEqual({ x: 321, y: 123 });
    expect(petPositions()['bundled-0']).toBeUndefined();
    await initPetLibrary(temporary);
    expect(petPositions()[BUILTIN_PET_ID]).toEqual({ x: 321, y: 123 });
    expect(petPositions()['extra-one']).toEqual({ x: 200, y: 200 });
  });

  it('keeps a newly saved pet whose id looks like a number when the saved state is full', async () => {
    const others = [...Array.from({ length: 100 }, (_, n) => `bundled-${n}`), ...Array.from({ length: 100 }, (_, n) => `import-${n}`), BUILTIN_PET_ID];
    durable.value = { version: 1, enabled: [], favorites: [], positions: Object.fromEntries(others.map((id, n) => [id, { x: n, y: n }])) };
    await initPetLibrary(temporary);
    expect(Object.keys(petPositions())).toHaveLength(201);
    importPet(packagePet('0'));
    importPet(packagePet('123'));
    setPetPosition('0', 11, 12);
    setPetPosition('123', 21, 22);
    expect(Object.keys(petPositions())).toHaveLength(201);
    await initPetLibrary(temporary);
    expect(Object.keys(petPositions())).toHaveLength(201);
    expect(petPositions()['0']).toEqual({ x: 11, y: 12 });
    expect(petPositions()['123']).toEqual({ x: 21, y: 22 });
    // The two oldest saved pets made room, in the order they were saved.
    expect(petPositions()['bundled-0']).toBeUndefined();
    expect(petPositions()['bundled-1']).toBeUndefined();
    expect(petPositions()['bundled-2']).toBeDefined();
  });

  it('reads saved state written before the save order was recorded', async () => {
    durable.value = { version: 1, enabled: [], favorites: [], positions: { 'a-pet': { x: 1, y: 2 }, 'b-pet': { x: 3, y: 4 } } };
    await initPetLibrary(temporary);
    expect(petPositions()).toEqual({ 'a-pet': { x: 1, y: 2 }, 'b-pet': { x: 3, y: 4 } });
  });
});
