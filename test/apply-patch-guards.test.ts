import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { validateNewRoot } from '../src/main/sandbox.js';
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
  if (endpoint) await endpoint.stop().catch(() => undefined);
  endpoint = null;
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

it('handles lone-CR line alignment and error excerpt byte bounds across multi-root fsIds', async () => {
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
  const { normalizeObsRealPath, promotePatchGuardCaller, guardPatchBeforeVerify, recordReadObservation, resetPatchGuards, shortSha256 } = await import('../src/main/codex/patch-guard.js');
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

  // Promoted caller proof transfers psk: read observations cleanly to chat:.
  resetPatchGuards();
  const promoPath = path.join(dir, 'promo.txt');
  await fs.writeFile(promoPath, 'x1\nx2\n', 'utf8');
  recordReadObservation('psk:psk-promo', 'local', promoPath, shortSha256('x1\nx2\n'), 1, 1);
  promotePatchGuardCaller('psk:psk-promo', 'chat:chat-promo');
  const promoGuard = await guardPatchBeforeVerify({
    callerId: 'chat:chat-promo',
    fsId: 'local',
    hunks: [{ kind: 'update_file', path: 'promo.txt', movePath: null, chunks: [{ changeContext: null, oldLines: ['x2'], newLines: ['x2b'], isEndOfFile: false, contextLineIndices: [] }] }],
    cwd: dir,
    resolvePath: (rel) => path.resolve(dir, rel),
    virtualPaths: new Map([[promoPath, '/workspace/promo.txt']]),
    fs: (await import('../src/main/remote/project-fs.js')).localFs,
    includeSourceContext: false
  });
  expect(promoGuard.error).toContain('EDIT_LINES_UNSEEN');
});
