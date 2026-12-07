import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { getMcpConfigForManifest, MAX_MANIFEST_VALUES, McpbManifestSchema, McpbStoredManifestSchema, type McpbManifest } from '../src/main/plugins/mcpb-manifest.js';

const fixtures = path.join(__dirname, 'fixtures', 'mcpb');
const read = (name: string): unknown => JSON.parse(readFileSync(path.join(fixtures, name), 'utf8'));
const ok = (value: unknown) => McpbManifestSchema.safeParse(value).success;
const base = (version = '0.3', extra: Record<string, unknown> = {}) => ({
  manifest_version: version, name: 'n', version: '1.0.0', description: 'd', author: { name: 'a' },
  server: { type: 'node', entry_point: 'e.js', mcp_config: { command: 'node', args: ['${__dirname}/e.js'] } }, ...extra,
});

describe('MCPB manifest schema (port of @anthropic-ai/mcpb 2.1.2)', () => {
  it('keeps the upstream verdict for every official example and test manifest', () => {
    const verdicts = Object.fromEntries(readdirSync(fixtures).filter((f) => f.endsWith('.json')).map((f) => [f, ok(read(f))]));
    // Verdicts of vAny.McpbManifestSchema from @anthropic-ai/mcpb 2.1.2 itself. Three examples
    // carry keys their declared version does not allow, and the uv example has no mcp_config.
    expect(verdicts).toEqual({
      'examples_chrome-applescript_manifest.json': false,
      'examples_file-manager-python_manifest.json': false,
      'examples_file-system-node_manifest.json': false,
      'examples_hello-world-node_manifest.json': true,
      'examples_hello-world-uv_manifest.json': false,
      'test_invalid-manifest.json': false,
      'test_valid-manifest-0.2.json': true,
      'test_valid-manifest.json': true,
    });
  });

  it('gates fields and server types by manifest version', () => {
    expect(ok(base('0.4', { server: { type: 'uv', entry_point: 'e.py', mcp_config: { command: 'uv' } } }))).toBe(true);
    expect(ok(base('0.3', { server: { type: 'uv', entry_point: 'e.py', mcp_config: { command: 'uv' } } }))).toBe(false);
    expect(ok(base('0.2', { privacy_policies: ['https://p.example'] }))).toBe(true);
    expect(ok(base('0.1', { privacy_policies: ['https://p.example'] }))).toBe(false);
    for (const extra of [{ icons: [{ src: 'i.png', size: '16x16' }] }, { localization: { resources: 'l/${locale}.json', default_locale: 'en' } }, { _meta: { x: { a: 1 } } }]) {
      expect(ok(base('0.3', extra))).toBe(true);
      expect(ok(base('0.2', extra))).toBe(false);
    }
    expect(ok(base('0.5'))).toBe(false);
    const { manifest_version: _ignored, ...noVersion } = base();
    expect(ok(noVersion)).toBe(false);
    expect(ok({ ...noVersion, dxt_version: '0.1' })).toBe(true);
  });

  it('stays strict at every object level', () => {
    expect(ok(base('0.3', { unknown: 1 }))).toBe(false);
    expect(ok(base('0.3', { author: { name: 'a', unknown: 1 } }))).toBe(false);
    expect(ok(base('0.3', { server: { type: 'node', entry_point: 'e', mcp_config: { command: 'c', unknown: 1 } } }))).toBe(false);
    expect(ok(base('0.3', { server: { type: 'node', entry_point: 'e', mcp_config: { command: 'c', platform_overrides: { linux: { shell: 'x' } } } } }))).toBe(false);
    expect(ok(base('0.3', { user_config: { k: { type: 'string', title: 't', description: 'd', secret: true } } }))).toBe(false);
  });

  it('keeps Zod 3 email and URL acceptance', () => {
    const email = (value: string) => ok(base('0.3', { author: { name: 'a', email: value } }));
    expect(['user@example.com', "o'neil+x@ex-ample.org", 'A@B.CD'].map(email)).toEqual([true, true, true]);
    expect(['.a@b.cd', 'a..b@c.de', 'a@b.c', 'a@-b.cd', 'ü@b.cd'].map(email)).toEqual([false, false, false, false, false]);
    const url = (value: string) => ok(base('0.3', { homepage: value }));
    expect(['https://example.com', 'mailto:a@b', 'urn:isbn:1', 'javascript:alert(1)'].map(url)).toEqual([true, true, true, true]);
    expect(['example.com', '//x', 'http://', ''].map(url)).toEqual([false, false, false, false]);
  });

  it('refuses own __proto__ keys in records, non-finite numbers and oversized manifests', () => {
    const proto = (json: string) => ok(JSON.parse(json));
    const head = '{"manifest_version":"0.3","name":"n","version":"1","description":"d","author":{"name":"a"},';
    expect(proto(head + '"server":{"type":"node","entry_point":"e","mcp_config":{"command":"c","env":{"__proto__":"x"}}}}')).toBe(false);
    expect(proto(head + '"server":{"type":"node","entry_point":"e","mcp_config":{"command":"c"}},"user_config":{"__proto__":{"type":"string","title":"t","description":"d"}}}')).toBe(false);
    expect(proto(head + '"server":{"type":"node","entry_point":"e","mcp_config":{"command":"c"}},"user_config":{"k":{"type":"number","title":"t","description":"d","min":1e400}}}')).toBe(false);
    expect(ok(base('0.3', { keywords: Array(MAX_MANIFEST_VALUES - 100).fill('k') }))).toBe(true);
    // `_meta` is `z.any()`: the typed-number check cannot see it, so the import walk must.
    const meta = (value: string) => proto(head + '"server":{"type":"node","entry_point":"e","mcp_config":{"command":"c"}},"_meta":{"vendor":{"amount":' + value + '}}}');
    expect(meta('1e400')).toBe(false);
    expect(meta('-1e400')).toBe(false);
    expect(meta('12.5')).toBe(true);
    expect(meta('-1e300')).toBe(true);
    const infinite = McpbManifestSchema.safeParse(JSON.parse(head + '"server":{"type":"node","entry_point":"e","mcp_config":{"command":"c"}},"_meta":{"vendor":{"amount":1e400}}}'));
    expect(infinite.success).toBe(false);
    expect(infinite.error!.issues).toHaveLength(1);
    expect(infinite.error!.issues[0]!.message).toContain('non-finite');
    const oversized = McpbManifestSchema.safeParse(base('0.3', { keywords: Array(128_000).fill(0) }));
    expect(oversized.success).toBe(false);
    // Refused before element parsing: one issue, not one per failing element.
    expect(oversized.error!.issues).toHaveLength(1);
  });

  it('applies the value limit to imports only, not to manifests the app already saved', () => {
    const large = base('0.3', { keywords: Array(MAX_MANIFEST_VALUES + 500).fill('k') });
    expect(McpbManifestSchema.safeParse(large).success).toBe(false);
    expect(McpbStoredManifestSchema.safeParse(large).success).toBe(true);
    // Structure stays enforced for saved manifests.
    expect(McpbStoredManifestSchema.safeParse({ ...large, unknown_key: 1 }).success).toBe(false);
  });
});

describe('getMcpConfigForManifest', () => {
  const manifest = McpbManifestSchema.parse(base('0.3', {
    server: { type: 'node', entry_point: 'e.js', mcp_config: {
      command: 'node', args: ['${__dirname}${/}e.js', '${user_config.dirs}', '--flag=${user_config.flag}'], env: { K: '${user_config.key}', H: '${HOME}' },
      platform_overrides: { win32: { command: 'node.exe' }, linux: { args: ['linux.js'] } } } },
    user_config: {
      key: { type: 'string', title: 't', description: 'd', required: true },
      dirs: { type: 'directory', title: 't', description: 'd', multiple: true, default: ['/a', '/b'] },
      flag: { type: 'boolean', title: 't', description: 'd', default: false },
    },
  })) as McpbManifest;
  const resolve = (userConfig: Record<string, unknown>, platform: NodeJS.Platform = 'darwin') =>
    getMcpConfigForManifest({ manifest, extensionPath: '/ext', systemDirs: { HOME: '/home/u' }, userConfig, pathSeparator: '/', platform });

  it('applies defaults, user values, array expansion and platform overrides', () => {
    expect(resolve({ key: 'secret' })).toMatchObject({
      command: 'node', args: ['/ext/e.js', '/a', '/b', '--flag=false'], env: { K: 'secret', H: '/home/u' },
    });
    expect(resolve({ key: 'v', flag: true, dirs: ['/x'] })?.args).toEqual(['/ext/e.js', '/x', '--flag=true']);
    expect(resolve({ key: 'v' }, 'win32')?.command).toBe('node.exe');
    expect(resolve({ key: 'v' }, 'linux')?.args).toEqual(['linux.js']);
  });

  it('returns nothing while a required value is missing', () => {
    expect(resolve({})).toBeUndefined();
    expect(resolve({ key: '' })).toBeUndefined();
  });

  it('substitutes keys and values literally', () => {
    const tricky = McpbManifestSchema.parse(base('0.3', {
      server: { type: 'node', entry_point: 'e', mcp_config: { command: 'c', args: ['--a=${user_config.a.b}', '--b=${user_config.aXb}', '--c=${user_config.(x+)+y}'] } },
      user_config: {
        'a.b': { type: 'string', title: 't', description: 'd' },
        '(x+)+y': { type: 'string', title: 't', description: 'd' },
      },
    })) as McpbManifest;
    const result = getMcpConfigForManifest({ manifest: tricky, extensionPath: '/e', systemDirs: {}, userConfig: { 'a.b': '$&$$', '(x+)+y': 'r' }, pathSeparator: '/' });
    // Upstream compiled the key as a RegExp: `.` matched `X`, `(x+)+y` never matched itself,
    // and `$&`/`$$` in the value were expanded as replacement patterns.
    expect(result?.args).toEqual(['--a=$&$$', '--b=${user_config.aXb}', '--c=r']);
  });
});
