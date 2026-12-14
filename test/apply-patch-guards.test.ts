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
  conversationId = 'conv-patch-guard'
): Promise<{ isError: boolean; text: string }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'OpenAI-Conversation-Id': conversationId
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args }
    })
  });
  expect(response.status).toBe(200);
  const body = sseJson(await response.text()) as {
    result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  };
  const text = (body.result?.content ?? []).map((part) => part.text ?? '').join('\n');
  return { isError: body.result?.isError ?? false, text };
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
