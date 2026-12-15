import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { localFs, type ProjectFs } from '../src/main/remote/project-fs.js';
import { validateNewRoot } from '../src/main/sandbox.js';
import {
  observeRequestCorrelation,
  resetCorrelationRegistryForTests
} from '../src/main/session/correlation.js';
import { flushRecorder, resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  flushSessions,
  initSessionStore,
  resetSessionStoreForTests,
  unsetSessionRootForTests
} from '../src/main/session/store.js';
import { removeTempDir } from './helpers.js';

let dir = '';
let endpoint: McpEndpoint | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  if (endpoint) await endpoint.stop().catch(() => undefined);
  endpoint = null;
  resetCorrelationRegistryForTests();
  await flushRecorder();
  await Promise.all([flushSessions(), flushDurable()]);
  resetRecorderForTests();
  resetSessionStoreForTests();
  unsetSessionRootForTests();
  resetDurableForTests();
  if (dir) await removeTempDir(dir);
  dir = '';
});

function sseJson(body: string): unknown {
  const data = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trimStart())
    .join('\n');
  return JSON.parse(data === '' ? body : data);
}

async function serve(): Promise<McpEndpoint> {
  dir = await validateNewRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'clf-patch-guard-')), []);
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  await saveConfig({ ...cfg, roots: [{ name: 'workspace', path: dir }], readOnly: false });
  return startMcpServer(() => ({
    roots: [{ name: 'workspace', path: dir }],
    caps: cfg.capabilities,
    readOnly: false,
    sessionTools: false,
    agentTools: false
  }));
}

async function callCore(
  url: string,
  name: string,
  args: Record<string, unknown>,
  conversationId: string | null = 'conv-patch-guard'
): Promise<{ isError: boolean; text: string }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(conversationId ? { 'x-request-id': `req-${conversationId}-${Date.now()}-${Math.random()}` } : {})
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        ...(conversationId ? { _meta: { 'openai/session': conversationId, 'openai/subject': 'test-user' } } : {})
      }
    })
  });
  expect(response.status).toBe(200);
  const body = sseJson(await response.text()) as {
    error?: unknown;
    result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  };
  expect(body.error).toBeUndefined();
  expect(body.result).toBeDefined();
  const text = (body.result!.content ?? []).map((part) => part.text ?? '').join('\n');
  return { isError: body.result!.isError ?? false, text };
}

it('records file sha256 on read and appends a ±32 post-edit context window after apply_patch', async () => {
  endpoint = await serve();
  const lines = Array.from({ length: 80 }, (_, index) => `line-${index + 1}`);
  await fs.writeFile(path.join(dir, 'sample.txt'), `${lines.join('\n')}\n`, 'utf8');

  const readReply = await callCore(endpoint.url, 'read', {
    paths: ['/workspace/sample.txt'],
    start_line: 1,
    end_line: 80
  });
  expect(readReply.isError).toBe(false);
  expect(readReply.text).toMatch(/sha256 [A-Za-z0-9_-]{22}/);

  const patch = [
    '*** Begin Patch',
    '*** Update File: /workspace/sample.txt',
    '@@',
    ' line-40',
    '-line-41',
    '+line-41-updated',
    ' line-42',
    '*** End Patch'
  ].join('\n');
  const patchReply = await callCore(endpoint.url, 'apply_patch', { patch });
  expect(patchReply.isError, patchReply.text).toBe(false);
  expect(patchReply.text).toContain('Success. Updated the following files:');
  expect(patchReply.text).toContain('--- Post-edit context: /workspace/sample.txt');
  expect(patchReply.text).toContain('line-41-updated');
  expect(patchReply.text).toContain('10: line-10');
  expect(patchReply.text).toContain('70: line-70');
});

it('fails with E_STALE_CHECKSUM and fresh excerpt when the file changes on disk after read', async () => {
  endpoint = await serve();
  await fs.writeFile(path.join(dir, 'stale.txt'), 'alpha\nbeta\ngamma\n', 'utf8');

  const readReply = await callCore(endpoint.url, 'read', { paths: ['/workspace/stale.txt'] });
  expect(readReply.isError).toBe(false);

  await fs.writeFile(path.join(dir, 'stale.txt'), 'alpha\nbeta-external\ngamma\n', 'utf8');
  const patch = [
    '*** Begin Patch',
    '*** Update File: /workspace/stale.txt',
    '@@',
    ' alpha',
    '-beta',
    '+beta-mine',
    '*** End Patch'
  ].join('\n');
  const patchReply = await callCore(endpoint.url, 'apply_patch', { patch });
  expect(patchReply.isError).toBe(true);
  expect(patchReply.text).toContain('E_STALE_CHECKSUM');
  expect(patchReply.text).toContain('beta-external');
});

it('blocks patching unseen line ranges with EDIT_LINES_UNSEEN until those lines are read', async () => {
  endpoint = await serve();
  const lines = Array.from({ length: 60 }, (_, index) => `row-${index + 1}`);
  await fs.writeFile(path.join(dir, 'partial.txt'), `${lines.join('\n')}\n`, 'utf8');

  const headRead = await callCore(endpoint.url, 'read', {
    paths: ['/workspace/partial.txt'],
    start_line: 1,
    end_line: 10
  });
  expect(headRead.isError).toBe(false);

  const patch = [
    '*** Begin Patch',
    '*** Update File: /workspace/partial.txt',
    '@@',
    ' row-54',
    '-row-55',
    '+row-55-edited',
    ' row-56',
    '*** End Patch'
  ].join('\n');
  const blocked = await callCore(endpoint.url, 'apply_patch', { patch });
  expect(blocked.isError).toBe(true);
  expect(blocked.text).toContain('EDIT_LINES_UNSEEN');
  expect(blocked.text).toContain('55: row-55');

  const tailRead = await callCore(endpoint.url, 'read', {
    paths: ['/workspace/partial.txt'],
    start_line: 50,
    end_line: 60
  });
  expect(tailRead.isError).toBe(false);

  const allowed = await callCore(endpoint.url, 'apply_patch', { patch });
  expect(allowed.isError, allowed.text).toBe(false);
  expect(allowed.text).toContain('row-55-edited');
});

it('guards generated files marked with DO NOT EDIT before applying changes', async () => {
  endpoint = await serve();
  await fs.writeFile(
    path.join(dir, 'schema.gen.ts'),
    '// Code generated by schema-gen. DO NOT EDIT.\nexport const version = 1;\n',
    'utf8'
  );

  const patch = [
    '*** Begin Patch',
    '*** Update File: /workspace/schema.gen.ts',
    '@@',
    '-export const version = 1;',
    '+export const version = 2;',
    '*** End Patch'
  ].join('\n');
  const reply = await callCore(endpoint.url, 'apply_patch', { patch });
  expect(reply.isError).toBe(true);
  expect(reply.text).toContain('GENERATED_FILE_GUARD');
  expect(await fs.readFile(path.join(dir, 'schema.gen.ts'), 'utf8')).toContain('version = 1');
});

it('guards generated markers past line 10 (up to 30 header lines) after long license blocks', async () => {
  endpoint = await serve();
  const license = Array.from({ length: 18 }, (_, i) => `// Copyright line ${i + 1}`);
  await fs.writeFile(
    path.join(dir, 'licensed.gen.ts'),
    `${license.join('\n')}\n// DO NOT EDIT — generated by build\nexport const x = 1;\n`,
    'utf8'
  );

  const reply = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/licensed.gen.ts\n@@\n-export const x = 1;\n+export const x = 2;\n*** End Patch'
  });
  expect(reply.isError).toBe(true);
  expect(reply.text).toContain('GENERATED_FILE_GUARD');
});

it('catches unseen fuzzy seekSequence matches (trailing whitespace / typographic dash)', async () => {
  endpoint = await serve();
  const lines = Array.from({ length: 60 }, (_, i) => `item-${i + 1}`);
  lines[49] = 'const title = "dash \u2014 demo";   ';
  await fs.writeFile(path.join(dir, 'fuzzy.ts'), `${lines.join('\n')}\n`, 'utf8');

  expect((await callCore(endpoint.url, 'read', {
    paths: ['/workspace/fuzzy.ts'],
    start_line: 1,
    end_line: 10
  })).isError).toBe(false);

  const blocked = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/fuzzy.ts\n@@\n-const title = "dash - demo";\n+const title = "updated";\n*** End Patch'
  });
  expect(blocked.isError).toBe(true);
  expect(blocked.text).toContain('EDIT_LINES_UNSEEN');
});

it('preserves intermediate seen ranges across multi-hunk updates and keeps BOM+CRLF checksums in sync', async () => {
  endpoint = await serve();
  const lines = Array.from({ length: 240 }, (_, i) => `row-${i + 1}`);
  const crlfBom = `\uFEFF${lines.join('\r\n')}\r\n`;
  await fs.writeFile(path.join(dir, 'multi.txt'), crlfBom, 'utf8');

  // Read top, middle, and bottom segments separately.
  for (const [s, e] of [[1, 15], [100, 140], [210, 240]] as const) {
    const r = await callCore(endpoint.url, 'read', {
      paths: ['/workspace/multi.txt'],
      start_line: s,
      end_line: e
    });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/sha256 [A-Za-z0-9_-]{22}/);
  }

  // Multi-hunk patch editing line 5 (+1 line) and line 220 in one call.
  const firstPatch = await callCore(endpoint.url, 'apply_patch', {
    patch: [
      '*** Begin Patch',
      '*** Update File: /workspace/multi.txt',
      '@@',
      ' row-4',
      '-row-5',
      '+row-5-a',
      '+row-5-b',
      ' row-6',
      '@@',
      ' row-219',
      '-row-220',
      '+row-220-updated',
      ' row-221',
      '*** End Patch'
    ].join('\n')
  });
  expect(firstPatch.isError, firstPatch.text).toBe(false);
  expect(firstPatch.text).toContain('--- Post-edit context: /workspace/multi.txt');

  // Consecutive edit on the preserved middle range (shifted by +1 from the first hunk) succeeds without re-read or false E_STALE_CHECKSUM.
  const secondPatch = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/multi.txt\n@@\n row-119\n-row-120\n+row-120-ok\n row-121\n*** End Patch'
  });
  expect(secondPatch.isError, secondPatch.text).toBe(false);
  expect(secondPatch.text).toContain('row-120-ok');
});

it('omits post-edit context on >300 line rewrites, blocks direct unread non-generated Update, preserves split intervals after small edits, and guards >1 MiB + Move destinations', async () => {
  endpoint = await serve();

  // Direct Update on unread non-generated file passes (first read wasn't taken), whereas past-EOF empty read blocks unseen line edits.
  await fs.writeFile(path.join(dir, 'direct.txt'), 'alpha\nbeta\n', 'utf8');
  const directOk = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/direct.txt\n@@\n-beta\n+beta2\n*** End Patch'
  });
  expect(directOk.isError, directOk.text).toBe(false);
  expect(await fs.readFile(path.join(dir, 'direct.txt'), 'utf8')).toContain('beta2');

  // Rewrite >300 lines omits post-edit context window.
  const bulk = Array.from({ length: 320 }, (_, i) => `bulk-${i + 1}`);
  await fs.writeFile(path.join(dir, 'bulk.txt'), `${bulk.join('\n')}\n`, 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/bulk.txt'], start_line: 1, end_line: 320 })).isError).toBe(false);
  const bulkPatch = [
    '*** Begin Patch',
    '*** Update File: /workspace/bulk.txt',
    '@@',
    ...bulk.map(l => `-${l}`),
    ...bulk.map(l => `+${l}-v2`),
    '*** End Patch'
  ].join('\n');
  const bulkReply = await callCore(endpoint.url, 'apply_patch', { patch: bulkPatch });
  expect(bulkReply.isError, bulkReply.text).toBe(false);
  expect(await fs.readFile(path.join(dir, 'bulk.txt'), 'utf8')).toContain('bulk-320-v2');
  expect(bulkReply.text).not.toContain('--- Post-edit context:');

  // Small edit inside a large read range preserves the untouched suffix beyond winEnd ([1,200] edit line 5 -> [180,200] stays seen).
  const wide = Array.from({ length: 200 }, (_, i) => `w-${i + 1}`);
  await fs.writeFile(path.join(dir, 'wide.txt'), `${wide.join('\n')}\n`, 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/wide.txt'], start_line: 1, end_line: 200 })).isError).toBe(false);
  expect((await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/wide.txt\n@@\n-w-5\n+w-5-a\n+w-5-b\n*** End Patch'
  })).isError).toBe(false);
  const suffixEdit = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/wide.txt\n@@\n-w-190\n+w-190-ok\n*** End Patch'
  });
  expect(suffixEdit.isError, suffixEdit.text).toBe(false);

  // Move to: existing generated destination is blocked by GENERATED_FILE_GUARD.
  await fs.writeFile(path.join(dir, 'src.txt'), 'src-line\n', 'utf8');
  await fs.writeFile(path.join(dir, 'out.gen.ts'), '// @generated\nexport const y = 1;\n', 'utf8');
  const moveGen = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/src.txt\n*** Move to: /workspace/out.gen.ts\n@@\n-src-line\n+next\n*** End Patch'
  });
  expect(moveGen.isError).toBe(true);
  expect(moveGen.text).toContain('GENERATED_FILE_GUARD');

  // Past-EOF read leaves ranges=[] so subsequent edit triggers EDIT_LINES_UNSEEN; >1 MiB generated file still guarded; anonymous calls stay isolated.
  await fs.writeFile(path.join(dir, 'eof.txt'), 'one\ntwo\nthree\n', 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/eof.txt'], start_line: 100, end_line: 120 })).isError).toBe(false);
  const eofEdit = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/eof.txt\n@@\n-two\n+two2\n*** End Patch'
  });
  expect(eofEdit.isError).toBe(true);
  expect(eofEdit.text).toContain('EDIT_LINES_UNSEEN');

  await fs.writeFile(path.join(dir, 'huge.gen.ts'), `// DO NOT EDIT\n${'x'.repeat(1100 * 1024)}\n`, 'utf8');
  const hugeGen = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/huge.gen.ts\n@@\n-// DO NOT EDIT\n+// edited\n*** End Patch'
  });
  expect(hugeGen.isError).toBe(true);
  expect(hugeGen.text).toContain('GENERATED_FILE_GUARD');

  // Previously observed <=1 MiB file growing >1 MiB triggers E_STALE_CHECKSUM rather than bypassing guard.
  await fs.writeFile(path.join(dir, 'grew.txt'), 'line1\nline2\n', 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/grew.txt'] })).isError).toBe(false);
  await fs.writeFile(path.join(dir, 'grew.txt'), `line1\n${'z'.repeat(1100 * 1024)}\nline2\n`, 'utf8');
  const grewPatch = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/grew.txt\n@@\n-line1\n+line1b\n*** End Patch'
  });
  expect(grewPatch.isError).toBe(true);
  expect(grewPatch.text).toContain('E_STALE_CHECKSUM');

  // Unread >1 MiB file whose header lines exceed 64 KiB before line 30 surfaces GENERATED_HEADER_SCAN_INCOMPLETE.
  await fs.writeFile(path.join(dir, 'long-hdr.txt'), `// license\n${'h'.repeat(1100 * 1024)}\nline3\n`, 'utf8');
  const incompleteHdr = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/long-hdr.txt\n@@\n-line3\n+line3b\n*** End Patch'
  });
  expect(incompleteHdr.isError).toBe(true);
  expect(incompleteHdr.text).toContain('GENERATED_HEADER_SCAN_INCOMPLETE');

  // Anonymous calls (no caller identity) do not share observations.
  await fs.writeFile(path.join(dir, 'anon.txt'), 'row-1\nrow-2\n', 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/anon.txt'], start_line: 1, end_line: 1 }, null)).isError).toBe(false);
  const anonPatch = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/anon.txt\n@@\n-row-2\n+row-2b\n*** End Patch'
  }, null);
  expect(anonPatch.isError, anonPatch.text).toBe(false);
  expect(await fs.readFile(path.join(dir, 'anon.txt'), 'utf8')).toContain('row-2b');
});

it('handles lone-CR line alignment and isolates observations across distinct root fsIds', async () => {
  const { fsIdOfRoot, guardPatchBeforeVerify, recordReadObservation, resetPatchGuards, shortSha256 } = await import('../src/main/codex/patch-guard.js');
  expect(fsIdOfRoot({ name: 'a', path: '/srv/app', remote: { host: 'host-a.example', path: '/srv/app' } })).toBe('ssh:host-a.example:22');
  expect(fsIdOfRoot({ name: 'b', path: '/srv/app', remote: { host: 'host-b.example', path: '/srv/app' } })).toBe('ssh:host-b.example:22');

  resetPatchGuards();
  const sharedRemotePath = '/srv/shared/file.txt';
  recordReadObservation('chat:multi', 'ssh:host-a.example:22', sharedRemotePath, shortSha256('one\ntwo\n'), 1, 1);
  const remoteFs = (content: string): ProjectFs => ({
    ...localFs,
    path: path.posix,
    getMetadata: async () => ({ isDirectory: false, isFile: true, isSymlink: false, size: content.length, createdAtMs: 0, modifiedAtMs: 0 }),
    readFile: async () => Buffer.from(content, 'utf8'),
    readFileText: async () => content
  });
  const hunkTwo = [{ kind: 'update_file' as const, path: 'file.txt', movePath: null, chunks: [{ changeContext: null, oldLines: ['two'], newLines: ['two2'], isEndOfFile: false, contextLineIndices: [] }] }];
  const sameRoot = await guardPatchBeforeVerify({
    callerId: 'chat:multi',
    fsId: 'ssh:host-a.example:22',
    hunks: hunkTwo,
    cwd: '/srv/shared',
    resolvePath: () => sharedRemotePath,
    virtualPaths: new Map([[sharedRemotePath, '/a/file.txt']]),
    fs: remoteFs('one\ntwo\n'),
    includeSourceContext: false
  });
  expect(sameRoot.error).toContain('EDIT_LINES_UNSEEN');
  const otherRoot = await guardPatchBeforeVerify({
    callerId: 'chat:multi',
    fsId: 'ssh:host-b.example:22',
    hunks: hunkTwo,
    cwd: '/srv/shared',
    resolvePath: () => sharedRemotePath,
    virtualPaths: new Map([[sharedRemotePath, '/b/file.txt']]),
    fs: remoteFs('one\nmodified-on-b\n'),
    includeSourceContext: false
  });
  expect(otherRoot.error).toBeNull();

  endpoint = await serve();
  await fs.writeFile(path.join(dir, 'cr.txt'), 'alpha\rbeta\ngamma\n', 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/cr.txt'], start_line: 1, end_line: 1 })).isError).toBe(false);
  const blockedCr = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/cr.txt\n@@\n-gamma\n+gamma2\n*** End Patch'
  });
  expect(blockedCr.isError).toBe(true);
  expect(blockedCr.text).toContain('EDIT_LINES_UNSEEN');

  const okCr = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/cr.txt\n@@\n-alpha\n+alpha2\n*** End Patch'
  });
  expect(okCr.isError, okCr.text).toBe(false);
});

it('caps post-edit context and error excerpts at 4 KiB without crediting unrendered lines', async () => {
  endpoint = await serve();

  // 1) Post-edit context 4 KiB budget exhaustion: read lines 44-46, edit line 45 -> window truncates < line 72, so line 72 remains unseen.
  const pad = 'b'.repeat(110);
  const lines = Array.from({ length: 90 }, (_, i) => `line-${i + 1}-${pad}`);
  await fs.writeFile(path.join(dir, 'budget.txt'), `${lines.join('\n')}\n`, 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/budget.txt'], start_line: 44, end_line: 46 })).isError).toBe(false);

  const edit45 = await callCore(endpoint.url, 'apply_patch', {
    patch: `*** Begin Patch\n*** Update File: /workspace/budget.txt\n@@\n-line-45-${pad}\n+line-45-edited-${pad}\n*** End Patch`
  });
  expect(edit45.isError, edit45.text).toBe(false);
  const postIdx = edit45.text.indexOf('--- Post-edit context:');
  expect(postIdx).toBeGreaterThan(-1);
  const postSection = edit45.text.slice(postIdx);
  expect(Buffer.byteLength(postSection, 'utf8')).toBeLessThanOrEqual(4096);
  expect(postSection).not.toContain('line-72-');

  const unseenAfterCap = await callCore(endpoint.url, 'apply_patch', {
    patch: `*** Begin Patch\n*** Update File: /workspace/budget.txt\n@@\n-line-72-${pad}\n+line-72-edited\n*** End Patch`
  });
  expect(unseenAfterCap.isError).toBe(true);
  expect(unseenAfterCap.text).toContain('EDIT_LINES_UNSEEN');

  // 2) Error excerpt byte cap: 25 context lines x ~310 bytes exceeds 4 KiB -> excerpt itself is bounded <= 4096 bytes.
  const longPad = 'c'.repeat(300);
  const wideLines = Array.from({ length: 30 }, (_, i) => `row-${i + 1}-${longPad}`);
  await fs.writeFile(path.join(dir, 'wide-excerpt.txt'), `${wideLines.join('\n')}\n`, 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/wide-excerpt.txt'], start_line: 1, end_line: 1 })).isError).toBe(false);

  const unseenWide = await callCore(endpoint.url, 'apply_patch', {
    patch: `*** Begin Patch\n*** Update File: /workspace/wide-excerpt.txt\n@@\n-row-15-${longPad}\n+row-15-edited\n*** End Patch`
  });
  expect(unseenWide.isError).toBe(true);
  expect(unseenWide.text).toContain('EDIT_LINES_UNSEEN');
  const ctxMarker = 'Current context (/workspace/wide-excerpt.txt lines ';
  const ctxStart = unseenWide.text.indexOf(ctxMarker);
  expect(ctxStart).toBeGreaterThan(-1);
  const excerptBody = unseenWide.text.slice(unseenWide.text.indexOf(':\n', ctxStart) + 2);
  expect(Buffer.byteLength(excerptBody, 'utf8')).toBeLessThanOrEqual(4096);
  expect(excerptBody).not.toContain('row-26-');
});

it('handles SFTP case-sensitive keys, CR-ending unseen line isolation, Add->Update preimage replacement, multi-hunk Updates, and clipped-row non-crediting', async () => {
  const { normalizeObsRealPath, resetPatchGuards } = await import('../src/main/codex/patch-guard.js');
  expect(normalizeObsRealPath('ssh:host:22', '/srv/App.ts')).not.toBe(normalizeObsRealPath('ssh:host:22', '/srv/app.ts'));

  endpoint = await serve();

  // CR replacement must not widen read range to unseen trailing text on same LF line.
  await fs.writeFile(path.join(dir, 'cr-multi.txt'), 'a\rb\nc\n', 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/cr-multi.txt'], start_line: 1, end_line: 1 })).isError).toBe(false);
  const crBlocked = await callCore(endpoint.url, 'apply_patch', {
    patch: [
      '*** Begin Patch',
      '*** Update File: /workspace/cr-multi.txt',
      '@@',
      ' a',
      '-b',
      '+b1',
      '*** Update File: /workspace/cr-multi.txt',
      '@@',
      ' b1',
      '-c',
      '+c1',
      '*** End Patch'
    ].join('\n')
  });
  expect(crBlocked.isError).toBe(true);
  expect(crBlocked.text).toContain('EDIT_LINES_UNSEEN');

  // Separate Add File -> Update File hunks in one patch resolve against the newly added text.
  await fs.writeFile(path.join(dir, 'readd.txt'), 'keep\nold\n', 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/readd.txt'], start_line: 1, end_line: 1 })).isError).toBe(false);
  const addThenUpdate = await callCore(endpoint.url, 'apply_patch', {
    patch: [
      '*** Begin Patch',
      '*** Add File: /workspace/readd.txt',
      '+old',
      '*** Update File: /workspace/readd.txt',
      '@@',
      '-old',
      '+fresh',
      '*** End Patch'
    ].join('\n')
  });
  expect(addThenUpdate.isError, addThenUpdate.text).toBe(false);
  expect(await fs.readFile(path.join(dir, 'readd.txt'), 'utf8')).toBe('fresh\n');

  // Two separate Update File headers touching lines 5, 220, and 230 preserve middle read line 120.
  const multi = Array.from({ length: 240 }, (_, i) => `m-${i + 1}`);
  await fs.writeFile(path.join(dir, 'two-updates.txt'), `${multi.join('\n')}\n`, 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/two-updates.txt'], start_line: 1, end_line: 240 })).isError).toBe(false);
  expect((await callCore(endpoint.url, 'apply_patch', {
    patch: [
      '*** Begin Patch',
      '*** Update File: /workspace/two-updates.txt',
      '@@',
      '-m-5',
      '+m-5-x',
      '@@',
      '-m-220',
      '+m-220-x',
      '*** Update File: /workspace/two-updates.txt',
      '@@',
      '-m-230',
      '+m-230-x',
      '*** End Patch'
    ].join('\n')
  })).isError).toBe(false);
  expect((await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/two-updates.txt\n@@\n-m-120\n+m-120-ok\n*** End Patch'
  })).isError).toBe(false);

  // Clipped >512-char neighboring line in post-edit context is NOT credited as fully read.
  const hugeLine = 'q'.repeat(700);
  await fs.writeFile(path.join(dir, 'clipped.txt'), `line1\nline2\n${hugeLine}\n`, 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/clipped.txt'], start_line: 1, end_line: 2 })).isError).toBe(false);
  expect((await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/clipped.txt\n@@\n-line2\n+line2b\n*** End Patch'
  })).isError).toBe(false);
  const editClipped = await callCore(endpoint.url, 'apply_patch', {
    patch: `*** Begin Patch\n*** Update File: /workspace/clipped.txt\n@@\n-${hugeLine}\n+short\n*** End Patch`
  });
  expect(editClipped.isError).toBe(true);
  expect(editClipped.text).toContain('EDIT_LINES_UNSEEN');

  // Promoted caller proof transfers psk: read observations cleanly through real MCP dispatch (setCallerConversation) and restart clears in-memory guards.
  const promoPath = path.join(dir, 'promo.txt');
  await fs.writeFile(promoPath, 'x1\nx2\n', 'utf8');
  const pskRead = await callCore(endpoint.url, 'read', { paths: ['/workspace/promo.txt'], start_line: 1, end_line: 1 }, 'psk-dispatch');
  expect(pskRead.isError).toBe(false);
  observeRequestCorrelation({
    requestId: 'native-anchor-promo',
    conversationId: 'chat-dispatch-promo',
    sessionId: 'sess-dispatch-promo',
    messageId: 'msg-anchor-promo',
    tool: 'read',
    observedAt: Date.now(),
    providerSessionKeys: ['psk-dispatch']
  });
  observeRequestCorrelation({
    requestId: 'req-promo-patch',
    conversationId: 'chat-dispatch-promo',
    sessionId: 'sess-dispatch-promo',
    messageId: 'msg-promo-patch',
    tool: 'apply_patch',
    observedAt: Date.now(),
    providerSessionAnchor: 'native-anchor-promo'
  });
  const promoRes = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-request-id': 'req-promo-patch' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: {
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Update File: /workspace/promo.txt\n@@\n-x2\n+x2b\n*** End Patch' },
        _meta: { 'openai/session': 'psk-dispatch', 'openai/subject': 'test-user' }
      }
    })
  });
  const promoBody = sseJson(await promoRes.text()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  expect(promoBody.result?.isError).toBe(true);
  expect(promoBody.result?.content?.[0]?.text).toContain('EDIT_LINES_UNSEEN');

  resetPatchGuards();
  const afterReset = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/promo.txt\n@@\n-x2\n+x2b\n*** End Patch'
  }, 'chat-dispatch-promo');
  expect(afterReset.isError, afterReset.text).toBe(false);
});

it('detects mid-flight disk races before write and enforces binary/EMFILE/30th-line/regrowth/Move/Edit-without-Read/merge guards', async () => {
  const { normalizeObsRealPath, guardPatchBeforeVerify, resetPatchGuards, shortSha256, syncPatchAndBuildPostEditContext, recordReadObservation } = await import('../src/main/codex/patch-guard.js');

  // 1) POSIX trailing spaces remain distinct keys.
  if (process.platform !== 'win32') {
    expect(normalizeObsRealPath('local', '/tmp/a.txt ')).not.toBe(normalizeObsRealPath('local', '/tmp/a.txt'));
  }

  // 2) Pre-execution SHA pinning catches a disk write occurring between guard check and execution.
  dir = await validateNewRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'clf-patch-guard-race-')), []);
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  let allowRead = true;
  await saveConfig({ ...cfg, roots: [{ name: 'workspace', path: dir }], readOnly: false });
  endpoint = await startMcpServer(() => ({
    roots: [{ name: 'workspace', path: dir }],
    caps: { ...cfg.capabilities, read: allowRead },
    readOnly: false,
    sessionTools: false,
    agentTools: false
  }));

  const racePath = path.join(dir, 'race.txt');
  await fs.writeFile(racePath, 'alpha\nbeta\ngamma\n', 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/race.txt'] })).isError).toBe(false);

  const origReadFileText = localFs.readFileText;
  const raceSpy = vi.spyOn(localFs, 'readFileText').mockImplementation(async (target) => {
    const out = await origReadFileText(target);
    if (path.resolve(target) === path.resolve(racePath)) {
      await fs.writeFile(racePath, 'alpha\nbeta-raced\ngamma\n', 'utf8');
    }
    return out;
  });
  const racePatch = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/race.txt\n@@\n alpha\n-beta\n+beta-mine\n gamma\n*** End Patch'
  });
  raceSpy.mockRestore();
  expect(racePatch.isError).toBe(true);
  expect(racePatch.text).toContain('E_STALE_CHECKSUM');
  expect(racePatch.text).toContain('changed on disk before patch execution');
  expect(await fs.readFile(racePath, 'utf8')).toBe('alpha\nbeta-raced\ngamma\n');

  // 3) Observed text file overwritten externally with NUL byte still triggers E_STALE_CHECKSUM.
  await fs.writeFile(path.join(dir, 'nul.txt'), 'hello\nworld\n', 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/nul.txt'] })).isError).toBe(false);
  await fs.writeFile(path.join(dir, 'nul.txt'), Buffer.from('hello\0world\n', 'utf8'));
  const nulReply = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/nul.txt\n@@\n-hello\n+hi\n*** End Patch'
  });
  expect(nulReply.isError).toBe(true);
  expect(nulReply.text).toContain('E_STALE_CHECKSUM');

  // 4) Paths containing "max" failing with EMFILE report E_READ_ERROR rather than oversized E_STALE_CHECKSUM.
  resetPatchGuards();
  const maxDirPath = '/work/max-project/file.ts';
  recordReadObservation('chat:emfile', 'local', maxDirPath, shortSha256('a\n'), 1, 1);
  const emfileFs: ProjectFs = {
    ...localFs,
    path: path.posix,
    getMetadata: async () => ({ isDirectory: false, isFile: true, isSymlink: false, size: 10, createdAtMs: 0, modifiedAtMs: 0 }),
    readFile: async () => {
      throw Object.assign(new Error(`EMFILE: too many open files, open '${maxDirPath}'`), { code: 'EMFILE' });
    }
  };
  const emfileRes = await guardPatchBeforeVerify({
    callerId: 'chat:emfile',
    fsId: 'local',
    hunks: [{ kind: 'update_file', path: 'file.ts', movePath: null, chunks: [{ changeContext: null, oldLines: ['a'], newLines: ['b'], isEndOfFile: false, contextLineIndices: [] }] }],
    cwd: '/work/max-project',
    resolvePath: () => maxDirPath,
    virtualPaths: new Map([[maxDirPath, '/max-project/file.ts']]),
    fs: emfileFs,
    includeSourceContext: false
  });
  expect(emfileRes.error).toContain('E_READ_ERROR');
  expect(emfileRes.error).not.toContain('E_STALE_CHECKSUM');

  // 5) Partial 30th header line cut off at the 64 KiB peek still triggers GENERATED_HEADER_SCAN_INCOMPLETE.
  const pad29 = Array.from({ length: 29 }, (_, i) => `// hdr-${i + 1}-${'x'.repeat(2200)}`).join('\n');
  const line30Prefix = `// ${' '.repeat(2500)}DO NOT EDIT`;
  await fs.writeFile(path.join(dir, 'partial-hdr30.ts'), `${pad29}\n${line30Prefix}\n${'y'.repeat(1100 * 1024)}\n`, 'utf8');
  const hdr30Reply = await callCore(endpoint.url, 'apply_patch', {
    patch: `*** Begin Patch\n*** Update File: /workspace/partial-hdr30.ts\n@@\n-${'y'.repeat(1100 * 1024)}\n+edited\n*** End Patch`
  });
  expect(hdr30Reply.isError).toBe(true);
  expect(hdr30Reply.text).toContain('GENERATED_HEADER_SCAN_INCOMPLETE');

  // 6) File growing past 1 MiB recovers cleanly after re-reading it.
  const normalHeader = Array.from({ length: 32 }, (_, i) => `hdr-${i + 1}`).join('\n');
  await fs.writeFile(path.join(dir, 'regrow.txt'), `head-line\n${normalHeader}\ntail-line\n`, 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/regrow.txt'] })).isError).toBe(false);
  const bigMid = 'm'.repeat(1100 * 1024);
  await fs.writeFile(path.join(dir, 'regrow.txt'), `head-line\n${normalHeader}\n${bigMid}\ntail-line\n`, 'utf8');
  const regrowBlocked = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/regrow.txt\n@@\n-head-line\n+head-line-2\n*** End Patch'
  });
  expect(regrowBlocked.isError).toBe(true);
  expect(regrowBlocked.text).toContain('E_STALE_CHECKSUM');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/regrow.txt'], start_line: 1, end_line: 1 })).isError).toBe(false);
  const regrowRecovered = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/regrow.txt\n@@\n-head-line\n+head-line-2\n*** End Patch'
  });
  expect(regrowRecovered.isError, regrowRecovered.text).toBe(false);

  // 7) Add File -> Update (Move to existing observed Y) -> Update Y simulates against X's moved content.
  await fs.writeFile(path.join(dir, 'move-dest.txt'), 'keep\nold\n', 'utf8');
  expect((await callCore(endpoint.url, 'read', { paths: ['/workspace/move-dest.txt'], start_line: 1, end_line: 1 })).isError).toBe(false);
  const addMoveUpdate = await callCore(endpoint.url, 'apply_patch', {
    patch: [
      '*** Begin Patch',
      '*** Add File: /workspace/move-src.txt',
      '+new',
      '+old',
      '*** Update File: /workspace/move-src.txt',
      '*** Move to: /workspace/move-dest.txt',
      '@@',
      '-new',
      '+new2',
      '*** Update File: /workspace/move-dest.txt',
      '@@',
      '-old',
      '+old2',
      '*** End Patch'
    ].join('\n')
  });
  expect(addMoveUpdate.isError, addMoveUpdate.text).toBe(false);
  expect(await fs.readFile(path.join(dir, 'move-dest.txt'), 'utf8')).toBe('new2\nold2\n');

  // 8) Line-ending deletion/CR never credits unseen lines, and 3rd-revision obs never carries ranges outside post-edit windows.
  resetPatchGuards();
  const crDelFile = path.join(dir, 'cr-del.txt');
  const crDelText = 'line1\nline2\nline3\runseen\n';
  await fs.writeFile(crDelFile, crDelText, 'utf8');
  recordReadObservation('chat:cr', 'local', crDelFile, shortSha256(crDelText), 1, 2);
  await syncPatchAndBuildPostEditContext({
    callerId: 'chat:cr',
    fsId: 'local',
    hunks: [{ kind: 'update_file', path: 'cr-del.txt', movePath: null, chunks: [{ changeContext: null, oldLines: ['line2'], newLines: [], isEndOfFile: false, contextLineIndices: [] }] }],
    cwd: dir,
    resolvePath: (rel) => path.resolve(dir, rel),
    delta: { exact: true, changes: [{ path: crDelFile, change: { kind: 'update', oldContent: crDelText, newContent: 'line1\nline3\runseen\n', movePath: null, overwrittenMoveContent: null } }] },
    virtualPaths: new Map([[crDelFile, '/workspace/cr-del.txt']]),
    fs: localFs,
    includeSourceContext: false,
    checkedShas: new Map([[crDelFile, shortSha256(crDelText)]])
  });
  await fs.writeFile(crDelFile, 'line1\nline3\runseen\n', 'utf8');
  const crAfterDel = await guardPatchBeforeVerify({
    callerId: 'chat:cr',
    fsId: 'local',
    hunks: [{ kind: 'update_file', path: 'cr-del.txt', movePath: null, chunks: [{ changeContext: null, oldLines: ['unseen'], newLines: ['unseen2'], isEndOfFile: false, contextLineIndices: [] }] }],
    cwd: dir,
    resolvePath: (rel) => path.resolve(dir, rel),
    virtualPaths: new Map([[crDelFile, '/workspace/cr-del.txt']]),
    fs: localFs,
    includeSourceContext: false
  });
  expect(crAfterDel.error).toContain('EDIT_LINES_UNSEEN');

  const thirdRevFile = path.join(dir, 'rev3.txt');
  const rev3Before = `${Array.from({ length: 120 }, (_, i) => `r-${i + 1}`).join('\n')}\n`;
  const rev3After = rev3Before.replace('r-5\n', 'r-5-new\n');
  await fs.writeFile(thirdRevFile, rev3After, 'utf8');
  recordReadObservation('chat:rev3', 'local', thirdRevFile, shortSha256('different-rev3\n'), 1, 120);
  await syncPatchAndBuildPostEditContext({
    callerId: 'chat:rev3',
    fsId: 'local',
    hunks: [{ kind: 'update_file', path: 'rev3.txt', movePath: null, chunks: [{ changeContext: null, oldLines: ['r-5'], newLines: ['r-5-new'], isEndOfFile: false, contextLineIndices: [] }] }],
    cwd: dir,
    resolvePath: (rel) => path.resolve(dir, rel),
    delta: { exact: true, changes: [{ path: thirdRevFile, change: { kind: 'update', oldContent: rev3Before, newContent: rev3After, movePath: null, overwrittenMoveContent: null } }] },
    virtualPaths: new Map([[thirdRevFile, '/workspace/rev3.txt']]),
    fs: localFs,
    includeSourceContext: true,
    checkedShas: new Map([[thirdRevFile, shortSha256(rev3Before)]])
  });
  const afterRev3Sync = await guardPatchBeforeVerify({
    callerId: 'chat:rev3',
    fsId: 'local',
    hunks: [{ kind: 'update_file', path: 'rev3.txt', movePath: null, chunks: [{ changeContext: null, oldLines: ['r-110'], newLines: ['r-110-edited'], isEndOfFile: false, contextLineIndices: [] }] }],
    cwd: dir,
    resolvePath: (rel) => path.resolve(dir, rel),
    virtualPaths: new Map([[thirdRevFile, '/workspace/rev3.txt']]),
    fs: localFs,
    includeSourceContext: false
  });
  expect(afterRev3Sync.error).toContain('EDIT_LINES_UNSEEN');

  // 9) Edit enabled + Read disabled: consecutive patches on an unread file stay unblocked.
  allowRead = false;
  await fs.writeFile(path.join(dir, 'edit-only.txt'), 'v1\n', 'utf8');
  expect((await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/edit-only.txt\n@@\n-v1\n+v2\n*** End Patch'
  }, 'chat-edit-only')).isError).toBe(false);
  const editOnlySecond = await callCore(endpoint.url, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: /workspace/edit-only.txt\n@@\n-v2\n+v3\n*** End Patch'
  }, 'chat-edit-only');
  expect(editOnlySecond.isError, editOnlySecond.text).toBe(false);
  expect(await fs.readFile(path.join(dir, 'edit-only.txt'), 'utf8')).toBe('v3\n');
});
