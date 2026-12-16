import { expect, it, vi } from 'vitest';
import { CODE_MODE_LIMITS, runCodeMode } from '../src/main/mcp/code-mode-runtime.js';
import type { ToolResult } from '../src/main/mcp/kernel.js';

const result = (value: string): ToolResult => ({ content: [{ type: 'text', text: value }] });
const tools = [{ name: 'lookup', description: 'Fixture lookup.' }, { name: 'store', description: 'Fixture store.' }];
const limits = { ...CODE_MODE_LIMITS, wallMs: 2000, cpuMs: 200 };
type Invoke = (name: string, args: any) => Promise<ToolResult>;
const run = (code: string, invoke: Invoke = async () => result('ok')) => runCodeMode(code, tools, invoke, limits);
const texts = (output: ToolResult) => output.content.map(part => ('text' in part ? part.text : ''));

it('writes a string as it is and any other value as JSON, one item per call', async () => {
  const output = await run('text("plain"); text(7); text({a:[1,"x"]}); text(null); text(true); text(undefined);');
  expect(output.isError).not.toBe(true);
  // undefined has no JSON form, so it is written as its name rather than as an empty item.
  expect(texts(output)).toEqual(['plain', '7', '{"a":[1,"x"]}', 'null', 'true', 'undefined']);
});

it('stops the script at exit() and keeps what was written and dispatched before it', async () => {
  const invoke = vi.fn<Invoke>(async () => result('ok'));
  const output = await run('text("before"); await tools.lookup({}); exit(); text("after"); await tools.store({});', invoke);
  expect(output.isError).not.toBe(true);
  expect(texts(output)).toEqual(['before']);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith('lookup', {});
});

it('offers exactly the declared tools, as a list and as calls, and lets the script change neither', async () => {
  const output = await run(`
    text(Object.keys(tools));
    text(ALL_TOOLS.map(tool => tool.name));
    text(typeof tools.missing);
    text(Object.isFrozen(tools) && Object.isFrozen(ALL_TOOLS) && Object.isFrozen(ALL_TOOLS[0]));
    text(typeof sky);
  `);
  expect(texts(output)).toEqual(['["lookup","store"]', '["lookup","store"]', 'undefined', 'true', 'undefined']);
  // A script that tries to replace a tool or the table stops with an error, and nothing runs.
  const invoke = vi.fn<Invoke>(async () => result('ok'));
  for (const code of ['tools.lookup = async () => "x"; await tools.store({});', 'ALL_TOOLS.push({name:"x"}); await tools.store({});']) {
    const replaced = await run(code, invoke);
    expect(replaced.isError, code).toBe(true);
  }
  expect(invoke).not.toHaveBeenCalled();
  // Replacing the table itself must be refused at the assignment. The script ends there, so a replacement that
  // succeeded would show as a clean finish with the marker written, not as an error raised later by a missing tool.
  const global = await run('globalThis.tools = {}; text("replaced");', invoke);
  expect(texts(global)).not.toContain('replaced');
  expect(global.isError).toBe(true);
  expect(invoke).not.toHaveBeenCalled();
});

it('passes arguments to the host as plain data and returns its result as plain data', async () => {
  const invoke = vi.fn<Invoke>(async (_name, args) => ({
    content: [{ type: 'text' as const, text: `got ${JSON.stringify(args)}` }], structuredContent: { echoed: args.n } }));
  const output = await run('const row = await tools.lookup({n: 5, nested: {list: [1, 2]}}); text([row.content[0].text, row.structuredContent.echoed]);', invoke);
  expect(invoke).toHaveBeenCalledWith('lookup', { n: 5, nested: { list: [1, 2] } });
  expect(texts(output)).toEqual(['["got {\\"n\\":5,\\"nested\\":{\\"list\\":[1,2]}}",5]']);
});
