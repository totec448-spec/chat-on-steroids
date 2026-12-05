import { afterEach, beforeEach, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { makeTempDir, removeTempDir } from './helpers.js';

let root: string;
const icon = (size: number) => path.join(root, 'extension', 'icons', `icon${size}.png`);

function run(): void {
  const result = spawnSync(process.execPath, ['scripts/make-icon.mjs'], { cwd: root, encoding: 'utf8', windowsHide: true });
  expect(result.status, result.stderr).toBe(0);
}

/** Same PNG with its image data recompressed at `level`, as another zlib build would emit it. */
function recompress(png: Buffer, level: number, edit?: (raw: Buffer) => void): Buffer {
  const chunks: Array<[string, Buffer]> = [];
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    chunks.push([png.toString('ascii', offset + 4, offset + 8), png.subarray(offset + 8, offset + 8 + length)]);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(chunks.filter(([type]) => type === 'IDAT').map(([, data]) => data)));
  edit?.(raw);
  // make-icon writes IHDR, a single IDAT and IEND.
  expect(chunks.map(([type]) => type)).toEqual(['IHDR', 'IDAT', 'IEND']);
  const out = [png.subarray(0, 8)];
  for (const [type, data] of chunks) {
    const body = type === 'IDAT' ? deflateSync(raw, { level }) : data;
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), body])));
    out.push(head, body, crc);
  }
  return Buffer.concat(out);
}

beforeEach(async () => {
  root = await makeTempDir('make-icon-');
  await fs.mkdir(path.join(root, 'scripts'), { recursive: true });
  await fs.mkdir(path.join(root, 'artwork'), { recursive: true });
  await fs.copyFile(new URL('../scripts/make-icon.mjs', import.meta.url), path.join(root, 'scripts', 'make-icon.mjs'));
  await fs.copyFile(new URL('../artwork/app-icon-source.png', import.meta.url), path.join(root, 'artwork', 'app-icon-source.png'));
  run();
});
afterEach(async () => { await removeTempDir(root); });

it('keeps an extension icon whose image is unchanged, whatever zlib compressed it', async () => {
  // The icons feed the extension build stamp; a byte change would ask every running Companion to reload.
  const other = recompress(await fs.readFile(icon(32)), 1);
  expect(other.equals(await fs.readFile(icon(32)))).toBe(false);
  await fs.writeFile(icon(32), other);
  run();
  expect((await fs.readFile(icon(32))).equals(other)).toBe(true);
});

it('rewrites an extension icon whose pixels changed or that is damaged', async () => {
  const generated16 = await fs.readFile(icon(16));
  const generated48 = await fs.readFile(icon(48));
  await fs.writeFile(icon(16), recompress(generated16, 9, (raw) => { raw.writeUInt8(raw.readUInt8(raw.length - 1) ^ 0xff, raw.length - 1); }));
  await fs.writeFile(icon(48), generated48.subarray(0, 40));
  run();
  expect((await fs.readFile(icon(16))).equals(generated16)).toBe(true);
  expect((await fs.readFile(icon(48))).equals(generated48)).toBe(true);
});
