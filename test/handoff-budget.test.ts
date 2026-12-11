import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSession, flushSessions, initSessionStore, resetSessionStoreForTests } from '../src/main/session/store.js';
import { briefShortfall, prepareHandoff, resumeBootstrapMatches, resumeBootstrapText } from '../src/main/session/handoff.js';
import { MAX_CHATGPT_MESSAGE_CHARS } from '../src/shared/user-prompt.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir: string;

beforeAll(async () => {
  dir = await makeTempDir('clf-handoff-budget-');
  initSessionStore(dir);
});

afterAll(async () => {
  await flushSessions();
  resetSessionStoreForTests();
  await removeTempDir(dir);
});

function hasBalancedCodeFences(text: string): boolean {
  let open: { char: string; len: number } | null = null;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const fence = match[1]!;
    const rest = match[2]!;
    if (!open) {
      open = { char: fence[0]!, len: fence.length };
    } else if (fence[0] === open.char && fence.length >= open.len && rest.trim() === '') {
      open = null;
    }
  }
  return open === null;
}

describe('section-aware handoff budgeting and brief hygiene', () => {
  it('preserves critical middle sections when large bulk sections exceed the replacement budget', async () => {
    const session = await createSession({ conversationId: 'budget-sections' });
    const doneBulk = Array.from({ length: 700 }, (_, i) => `- Completed migration step ${i + 1} for module alpha-${i + 1}.ts`).join('\n');
    const filesBulk = Array.from({ length: 900 }, (_, i) => `- src/generated/module-${i + 1}.ts: updated helper signatures and exports`).join('\n');
    const text = [
      'TASK — Migrate authentication tokens to rotating sessions without breaking existing clients.',
      'USER SPECIFICATION\n- Must keep backward compatibility for v1 tokens.\n- Never drop existing user preferences.',
      `DONE\n${doneBulk}`,
      'CURRENT STATE\n- CURRENT_STATE_CRITICAL_MARKER: token rotation middleware is wired in src/auth/rotate.ts.',
      'FAILED / UNRESOLVED\n- FAILED_UNRESOLVED_CRITICAL_MARKER: refresh race returns 401 when two tabs refresh simultaneously.',
      `FILES\n${filesBulk}`,
      'NEXT\n1. Add single-flight lock in src/auth/rotate.ts.\n2. Run npm test.',
      'DO NOT\n- Do not revert the v1 token fallback.'
    ].join('\n\n');

    expect(text.length).toBeGreaterThan(MAX_CHATGPT_MESSAGE_CHARS);
    const handoff = await prepareHandoff({ sessionId: session.id, text });
    const bootstrap = resumeBootstrapText(handoff.text);

    expect(bootstrap.length).toBeLessThanOrEqual(MAX_CHATGPT_MESSAGE_CHARS);
    expect(handoff.text).toContain('TASK — Migrate authentication tokens');
    expect(handoff.text).toContain('Must keep backward compatibility for v1 tokens.');
    expect(handoff.text).toContain('CURRENT_STATE_CRITICAL_MARKER');
    expect(handoff.text).toContain('FAILED_UNRESOLVED_CRITICAL_MARKER');
    expect(handoff.text).toContain('Add single-flight lock in src/auth/rotate.ts.');
    expect(handoff.text).toContain('Do not revert the v1 token fallback.');
    expect(handoff.text).toContain('left out');
    expect(handoff.notes.some((note) => /trimmed|budget/i.test(note))).toBe(true);
    expect(resumeBootstrapMatches(bootstrap, handoff.text)).toBe(true);
  });

  it('handles non-English markdown headings without breaking code fences when trimming', async () => {
    const session = await createSession({ conversationId: 'budget-i18n' });
    const longCode = '```ts\n' + Array.from({ length: 1_400 }, (_, i) => `export const valor_${i} = "datos-de-prueba-${i}";`).join('\n') + '\n```';
    const longJapanese = Array.from({ length: 1_200 }, (_, i) => `- 変更ファイル ${i + 1}: src/ja/file_${i + 1}.ts を更新済み`).join('\n');
    const text = [
      '## TAREA\nMigrar el motor de sesiones manteniendo compatibilidad total.',
      `## COMPLETADO\n${longCode}`,
      '## ESTADO ACTUAL\nEl bloque de validación pasa en local pero falta el caso de reconexión.',
      `## 変更ファイル\n${longJapanese}`,
      '## SIGUIENTE\n1. Probar reconexión tras suspensión.',
      '## NO HACER\n- No eliminar los tests de migración.'
    ].join('\n\n');

    expect(text.length).toBeGreaterThan(MAX_CHATGPT_MESSAGE_CHARS);
    const handoff = await prepareHandoff({ sessionId: session.id, text });
    const bootstrap = resumeBootstrapText(handoff.text);

    expect(bootstrap.length).toBeLessThanOrEqual(MAX_CHATGPT_MESSAGE_CHARS);
    expect(handoff.text).toContain('## TAREA');
    expect(handoff.text).toContain('## SIGUIENTE');
    expect(handoff.text).toContain('## NO HACER');
    expect(hasBalancedCodeFences(handoff.text)).toBe(true);
    expect(handoff.text).toContain('left out');
  });

  it('keeps fenced code blocks balanced even when trimming unstructured prose', async () => {
    const session = await createSession({ conversationId: 'budget-unstructured-fence' });
    const prefix = 'TASK — Fix parser crash on large fixtures.\n\n```ts\n';
    const codeBody = Array.from({ length: 1_200 }, (_, i) => `const line_${i} = "sample payload entry ${i} for parser";`).join('\n');
    const proseTail = '\n```\n\n' + Array.from({ length: 1_400 }, (_, i) => `Observed follow-up detail ${i} after the fixture block.`).join('\n') + '\n\nNEXT — Verify with vitest.';
    const text = prefix + codeBody + proseTail;

    expect(text.length).toBeGreaterThan(MAX_CHATGPT_MESSAGE_CHARS);
    const handoff = await prepareHandoff({ sessionId: session.id, text });
    const bootstrap = resumeBootstrapText(handoff.text);

    expect(bootstrap.length).toBeLessThanOrEqual(MAX_CHATGPT_MESSAGE_CHARS);
    expect(handoff.text).toContain('TASK — Fix parser crash on large fixtures.');
    expect(handoff.text).toContain('NEXT — Verify with vitest.');
    expect(hasBalancedCodeFences(handoff.text)).toBe(true);
  });

  it('strips a leading <analysis> scratchpad before storing and preserves inline mentions', async () => {
    const session = await createSession({ conversationId: 'budget-analysis' });
    const body = [
      'TASK — Keep the <analysis> tag discussion inside the technical notes.',
      'CURRENT STATE — Verified that literal `<analysis>` tags inside prose stay untouched.',
      'NEXT — Run npm run verify and open the PR. '.repeat(6).trim()
    ].join('\n\n');
    const withScratchpad = `<analysis>\nChecking every user correction before writing the final brief.\n</analysis>\n\n${body}`;

    const handoff = await prepareHandoff({ sessionId: session.id, text: withScratchpad });
    expect(handoff.text).toBe(body);
    expect(handoff.text).not.toContain('Checking every user correction');
    expect(handoff.text).toContain('literal `<analysis>` tags inside prose stay untouched');
    expect(resumeBootstrapMatches(resumeBootstrapText(handoff.text), handoff.text)).toBe(true);
  });

  it('refuses a response that contains only an <analysis> scratchpad and no brief', async () => {
    const session = await createSession({ conversationId: 'budget-analysis-only' });
    const onlyScratchpad = `<analysis>\n${'Thinking through the session history. '.repeat(20)}\n</analysis>`;
    expect(briefShortfall(onlyScratchpad, 50_000)).toMatch(/nothing/i);
    await expect(prepareHandoff({ sessionId: session.id, text: onlyScratchpad, sourceTokens: 50_000 }))
      .rejects.toThrow(/nothing|empty/i);
  });

  it('keeps an unclosed leading <analysis> tag untouched so valid text is never silently dropped', async () => {
    const session = await createSession({ conversationId: 'budget-analysis-unclosed' });
    const unclosed = `<analysis>\nTASK — Continue the migration work. ${'Verified step details. '.repeat(12).trim()}`;
    const handoff = await prepareHandoff({ sessionId: session.id, text: unclosed });
    expect(handoff.text).toBe(unclosed);
  });

  it('keeps CRLF fenced code blocks balanced when trimming unstructured prose', async () => {
    const session = await createSession({ conversationId: 'budget-crlf-fence' });
    const prefix = 'TASK — Fix parser crash on Windows CRLF fixtures.\r\n\r\n```ts\r\n';
    const codeBody = Array.from({ length: 1_200 }, (_, i) => `const line_${i} = "sample payload entry ${i} for parser";`).join('\r\n');
    const proseTail = '\r\n```\r\n\r\n' + Array.from({ length: 1_400 }, (_, i) => `Observed follow-up detail ${i} after the fixture block.`).join('\r\n') + '\r\n\r\nNEXT — Verify with vitest.';
    const text = prefix + codeBody + proseTail;

    expect(text.length).toBeGreaterThan(MAX_CHATGPT_MESSAGE_CHARS);
    const handoff = await prepareHandoff({ sessionId: session.id, text });
    const bootstrap = resumeBootstrapText(handoff.text);

    expect(bootstrap.length).toBeLessThanOrEqual(MAX_CHATGPT_MESSAGE_CHARS);
    expect(handoff.text).toContain('TASK — Fix parser crash on Windows CRLF fixtures.');
    expect(handoff.text).toContain('NEXT — Verify with vitest.');
    expect(hasBalancedCodeFences(handoff.text)).toBe(true);
  });

  it('absorbs the entire excess from bulk sections without trimming critical sections when bulk capacity is sufficient', async () => {
    const session = await createSession({ conversationId: 'budget-bulk-capacity' });
    const task = `TASK\n${'Original goal requirement. '.repeat(38).trim()}`;
    const done = `DONE\n${'Completed bulk migration item for archive record.\n'.repeat(1_200).trim()}`;
    const currentState = `CURRENT STATE\n${'Exact active branch, symbol, and failure context. '.repeat(80).trim()}`;
    const files = `FILES\n${'src/generated/archive-file-entry-description.ts\n'.repeat(1_250).trim()}`;
    const next = `NEXT\n${'1. Apply single-flight lock and re-run tests. '.repeat(13).trim()}`;
    const doNot = `DO NOT\n${'- Never revert fallback token handling. '.repeat(10).trim()}`;
    const text = [task, done, currentState, files, next, doNot].join('\n\n');

    expect(text.length).toBeGreaterThan(120_000);
    const handoff = await prepareHandoff({ sessionId: session.id, text });
    const bootstrap = resumeBootstrapText(handoff.text);

    expect(bootstrap.length).toBeLessThanOrEqual(MAX_CHATGPT_MESSAGE_CHARS);
    expect(handoff.text).toContain(task);
    expect(handoff.text).toContain(currentState);
    expect(handoff.text).toContain(next);
    expect(handoff.text).toContain(doNot);
    expect(handoff.notes.some((note) => /\(DONE, FILES\)/.test(note))).toBe(true);
  });

  it('keeps long fence delimiters intact when fence overhead exceeds the initial pad', async () => {
    const session = await createSession({ conversationId: 'budget-long-fence' });
    const fence = '`'.repeat(20);
    const text = `${fence}\n${'x'.repeat(38_263)}\n${'x'.repeat(70_000)}\n${fence}\n${'p'.repeat(57_406)}`;

    const handoff = await prepareHandoff({ sessionId: session.id, text });
    const bootstrap = resumeBootstrapText(handoff.text);

    expect(bootstrap.length).toBeLessThanOrEqual(MAX_CHATGPT_MESSAGE_CHARS);
    expect(hasBalancedCodeFences(handoff.text)).toBe(true);
  });

  it('keeps fences balanced even when a section contains 300-backtick fences wider than the initial pad', async () => {
    const session = await createSession({ conversationId: 'budget-300-fence' });
    const fence = '`'.repeat(300);
    const section = [
      'HEAD', 'a'.repeat(350), fence, 'b'.repeat(350), fence,
      'c'.repeat(50), fence, 'd'.repeat(410), fence, 'e'.repeat(50)
    ].join('\n');
    const pad = (heading: string, length: number, char: string) =>
      `${heading}\n${char.repeat(length - heading.length - 1)}`;
    const text = [
      pad('# TASK', 44_000, 't'),
      section,
      pad('# NEXT', 25_000, 'n'),
      pad('# DO NOT', 24_828, 'z')
    ].join('\n\n');

    const handoff = await prepareHandoff({ sessionId: session.id, text });
    const bootstrap = resumeBootstrapText(handoff.text);

    expect(bootstrap.length).toBeLessThanOrEqual(MAX_CHATGPT_MESSAGE_CHARS);
    expect(hasBalancedCodeFences(handoff.text)).toBe(true);
    expect(handoff.text).toContain('# NEXT');
  });
});
