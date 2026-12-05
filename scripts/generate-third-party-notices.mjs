import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
const notices = [
  'Chat On Steroids — Third-party Notices',
  '',
  'CoS remains MIT licensed; see LICENSE. This inventory preserves the license and notice texts',
  'of the production npm components present when this build was prepared. Platform-specific',
  'Electron/Chromium, native image libraries, ripgrep and tunnel-client notices also accompany',
  'their respective packaged binaries. Linux image processing uses Sharp’s official WebAssembly',
  'backend; Windows and macOS retain their platform-native Sharp packages. Optional packages for other targets are supplied by',
  'the packaging pipeline together with their notices.',
  '',
  'Catalog artwork: Copyright (c) 2026 Chat On Steroids contributors. MIT licensed, see LICENSE.',
  'Original illustrations are not official product logos. Product names identify independent',
  'integrations and do not imply affiliation or endorsement. External plugins installed by users',
  'are not bundled with CoS; their package directories retain their own licenses and notices.',
  ''
];
const missing = [];
notices.push('='.repeat(80), 'OpenAI Codex — adapted coding instructions and update_plan contract',
  'Source: https://github.com/openai/codex/tree/1a4096e273e80da30947e57fdfa45be92858ca91',
  'CoS adapts identity and available tools, removes Codex-specific facilities and adds bounded plan details and session storage.', '');
for (const file of ['LICENSE', 'NOTICE']) {
  notices.push(`--- Codex ${file} ---`, await fs.readFile(path.join(root, 'docs/licenses/codex', file), 'utf8'), '');
}
notices.push('='.repeat(80), 'MCP Bundles (MCPB) — manifest schemas and launch-config resolution',
  'Source: https://github.com/modelcontextprotocol/mcpb/tree/2a788100a60db19a6b1c018fb1cf84ae85de9537 (@anthropic-ai/mcpb 2.1.2)',
  'CoS ports the v0.1–v0.4 manifest schemas and getMcpConfigForManifest to its own Zod 4 in src/main/plugins/mcpb-manifest.ts; the npm package is not bundled.', '');
notices.push('--- MCPB LICENSE ---', await fs.readFile(path.join(root, 'docs/licenses/mcpb/LICENSE'), 'utf8'), '');
notices.push('='.repeat(80), 'Phosphor Icons — interface icons (Regular and Fill weights)',
  'Source: https://www.npmjs.com/package/@phosphor-icons/core/v/2.1.1',
  'CoS embeds the SVG paths of the icons it uses in its renderer sprite, scaled to a 24-unit grid.', '');
notices.push('--- Phosphor LICENSE ---', await fs.readFile(path.join(root, 'docs/licenses/phosphor/LICENSE'), 'utf8'), '');
notices.push('='.repeat(80), 'Atkinson Hyperlegible Next — the Appearance font "Atkinson Hyperlegible"',
  'Source: https://www.npmjs.com/package/@fontsource-variable/atkinson-hyperlegible-next/v/5.2.6',
  'CoS bundles its unmodified Latin and Latin Extended variable-weight WOFF2 files, upright and italic.', '');
notices.push('--- Atkinson Hyperlegible Next LICENSE ---', await fs.readFile(path.join(root, 'docs/licenses/atkinson-hyperlegible-next/LICENSE'), 'utf8'), '');
let count = 0;
for (const [relative, entry] of Object.entries(lock.packages).sort(([a], [b]) => a.localeCompare(b))) {
  if (!relative || entry.dev === true) continue;
  const directory = path.join(root, relative);
  let manifest;
  try { manifest = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8')); }
  catch (error) { if (entry.optional && error.code === 'ENOENT') continue; throw new Error(`Missing or invalid production dependency: ${relative}`); }
  if (manifest.version !== entry.version) throw new Error(`Production dependency version differs from lockfile: ${relative}`);
  const files = [];
  // Include package-supplied notices in subdirectories too. Nested dependencies are inventoried
  // separately, avoiding accidentally attributing a dependency's license to its parent package.
  async function walk(folder, depth = 0) {
    for (const item of await fs.readdir(folder, { withFileTypes: true })) {
      if (item.isDirectory() && !['node_modules', '.git'].includes(item.name) && depth < 4) await walk(path.join(folder, item.name), depth + 1);
      else if (item.isFile() && /^(licen[sc]e|notice|copying|copyright)([._-].*)?$/i.test(item.name)) files.push(path.join(folder, item.name));
    }
  }
  await walk(directory);
  if (manifest.name.startsWith('@koromix/koffi-') && !files.length) {
    // Optional binaries omit the license file; the same-version parent carries it.
    const parent = JSON.parse(await fs.readFile(path.join(root, 'node_modules/koffi/package.json'), 'utf8'));
    if (parent.version !== manifest.version || parent.license !== manifest.license) throw new Error(`Koffi binary license/version mismatch: ${relative}`);
    files.push(path.join(root, 'node_modules/koffi/LICENSE.txt'));
  }
  if (manifest.name === 'flora-colossus' && !files.length) files.push(path.join(root, 'docs/licenses/flora-colossus-LICENSE'));
  if (manifest.name.startsWith('@napi-rs/canvas-') && !files.length) {
    // Platform binary packages are published from the @napi-rs/canvas repository but omit the
    // repository's MIT LICENSE from the npm tarball. Preserve the upstream license explicitly.
    files.push(path.join(root, 'docs/licenses/napi-rs-canvas-LICENSE'));
  }
  if (manifest.name.startsWith('@img/')) {
    // libvips distributions publish their composite attribution in README.md.
    try { await fs.access(path.join(directory, 'README.md')); files.push(path.join(directory, 'README.md')); } catch { /* package has separate licenses */ }
  }
  if (!files.length) missing.push(`${manifest.name}@${manifest.version}`);
  const license = typeof manifest.license === 'string' ? manifest.license : JSON.stringify(manifest.license ?? manifest.licenses ?? 'Not declared');
  notices.push('='.repeat(80), `${manifest.name}@${manifest.version}`, `Declared license: ${license}`, `Package: https://www.npmjs.com/package/${manifest.name}/v/${manifest.version}`, '');
  for (const file of files.sort()) notices.push(`--- ${file.startsWith(directory + path.sep) ? path.relative(directory, file).replaceAll('\\', '/') : manifest.name.startsWith('@koromix/koffi-') ? 'koffi/LICENSE.txt (same-version binary distribution)' : 'Upstream license supplement (see docs/licenses/README.md)'} ---`, await fs.readFile(file, 'utf8'), '');
  count++;
}
if (missing.length) throw new Error(`Missing license texts for production packages: ${missing.join(', ')}`);
notices.push('='.repeat(80), 'Native image-library license supplements', 'The following texts accompany the LGPL/MPL components listed in the platform-specific sharp/libvips notices. They do not replace component copyright notices or corresponding-source obligations.', '');
for (const file of ['README.md', 'COMPONENT-NOTICES.txt', 'LGPL-3.0.txt', 'GPL-3.0.txt', 'MPL-2.0.txt']) {
  notices.push(`--- ${file} ---`, await fs.readFile(path.join(root, 'docs/licenses/native', file), 'utf8'), '');
}
// Catalog packages are optional downloads, but their reviewed license texts must
// also be reachable from the app's Legal Notices action before installation.
const catalogLicenses = JSON.parse(await fs.readFile(path.join(root, 'docs/licenses/plugins/inventory.json'), 'utf8'));
notices.push('='.repeat(80), 'Optional plugin catalog — separate installations and hosted services', 'Reviewed package licenses and hosted-service references follow. External server code is not bundled with CoS; custom installations and updates retain their own notices.', '');
for (const entry of catalogLicenses) {
  notices.push('='.repeat(80), entry.name ?? `${entry.package}@${entry.version}`, `License: ${entry.license}`, `Source: ${entry.repository}`);
  if (entry.endpoint) notices.push(`MCP endpoint: ${entry.endpoint}`);
  if (entry.terms) notices.push(`Service terms: ${entry.terms}`);
  notices.push('');
  for (const notice of entry.notices) {
    const bytes = await fs.readFile(path.join(root, 'docs/licenses/plugins', notice.file));
    if (createHash('sha256').update(bytes).digest('hex') !== notice.sha256) throw new Error(`Catalog license hash mismatch: ${notice.file}`);
    notices.push(`--- ${notice.file} ---`, bytes.toString('utf8'), '');
  }
}
// Each CI host inventories its own optional native packages. Packaging regenerates the
// shipped file on that host; comparing against another platform's text is not meaningful.
if (!process.argv.includes('--check')) await fs.writeFile(path.join(root, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n'));
console.log(`Validated license notices for ${count} production packages and ${catalogLicenses.length} catalog entries.`);
