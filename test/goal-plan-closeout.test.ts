import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The re-ask that a Goal sends to the chat about unfinished update_plan steps is a text the main process writes on the
 * person's behalf, so it follows the interface language like every other main-process text (MAIN_TEXTS, #855): the
 * renderer translates the allowlisted sources and main puts the step names and counts in after translation.
 */
const readSessionPlan = vi.fn();
vi.mock('../src/main/session/store.js', () => ({ readSessionPlan: (...args: unknown[]) => readSessionPlan(...args) }));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }));

const { planCloseoutAsk, resetPlanCloseoutForTests } = await import('../src/main/goal-plan-closeout.js');
const { setMainTextTranslations } = await import('../src/main/main-texts.js');
const { MAIN_TEXTS } = await import('../src/shared/main-texts.js');

/** The English sources this text is made of, in the order it is read. */
const SOURCES = [
  'Before this is finished: update_plan still lists these steps as unfinished:',
  '- {0} (in progress)',
  '- {0} (pending)',
  '- and {0} more',
  'For each one, either finish it and mark it completed in update_plan, or mark it completed and say in one line why it is no longer needed (for example because the request changed).',
  'If only I can do a step, say which one. Then give the final answer.'
] as const;

const LOCALES = readdirSync('src/renderer/locales').filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).sort();
const read = (language: string) => JSON.parse(readFileSync(`src/renderer/locales/${language}.json`, 'utf8')) as Record<string, string>;
const placeholders = (text: string) => (text.match(/\{\d+\}/g) ?? []).sort();

// Step names are the chat's own words: braces, replacement patterns and markdown must reach it unchanged.
const AWKWARD = 'Fix {0} and $& in `src/{1}.ts` \\n';
const plan = (count: number) => ({
  plan: [
    { step: AWKWARD, status: 'pending' },
    { step: 'Write the migration', status: 'in_progress' },
    { step: 'Already done', status: 'completed' },
    ...Array.from({ length: count }, (_, index) => ({ step: `Extra ${index + 1}`, status: 'pending' }))
  ]
});

function publish(language: string): void {
  const catalog = read(language);
  setMainTextTranslations(Object.fromEntries(SOURCES.map(source => [source, catalog[source] ?? ''])));
}

beforeEach(() => { resetPlanCloseoutForTests(); readSessionPlan.mockReset(); setMainTextTranslations({}); });
afterEach(() => { setMainTextTranslations({}); });

describe('the plan re-ask', () => {
  it('is the same English text as before when no translation has arrived', async () => {
    readSessionPlan.mockResolvedValue(plan(11));
    const ask = (await planCloseoutAsk('s', 'c', 'm'))!;
    expect(ask).toBe(
      'Before this is finished: update_plan still lists these steps as unfinished:\n' +
      `- ${AWKWARD} (pending)\n- Write the migration (in progress)\n` +
      Array.from({ length: 10 }, (_, index) => `- Extra ${index + 1} (pending)`).join('\n') +
      '\n- and 1 more' +
      '\nFor each one, either finish it and mark it completed in update_plan, or mark it completed and say in one line why it is no longer needed ' +
      '(for example because the request changed). If only I can do a step, say which one. Then give the final answer.'
    );
  });

  it.each(['de', 'ja', 'ru', 'zh-CN', 'ko', 'vi'])('is written in the interface language: %s', async language => {
    publish(language);
    readSessionPlan.mockResolvedValue(plan(11));
    const ask = (await planCloseoutAsk('s', 'c', 'm'))!;
    const catalog = read(language);
    const lines = ask.split('\n');
    expect(lines[0]).toBe(catalog[SOURCES[0]]);
    expect(lines[1]).toBe(catalog['- {0} (pending)']!.replace('{0}', () => AWKWARD));
    expect(lines[2]).toBe(catalog['- {0} (in progress)']!.replace('{0}', () => 'Write the migration'));
    expect(lines[13]).toBe(catalog['- and {0} more']!.replace('{0}', () => '1'));
    expect(lines[14]).toBe(`${catalog[SOURCES[4]]} ${catalog[SOURCES[5]]}`);
    expect(lines).toHaveLength(15);
    expect(ask).not.toContain('Before this is finished');
    expect(ask).not.toContain('(pending)');
    expect(ask).not.toContain('(in progress)');
    expect(ask).toContain('update_plan');
  });

  it('puts the person back on English when the language is switched back', async () => {
    publish('de');
    readSessionPlan.mockResolvedValue(plan(0));
    expect(await planCloseoutAsk('s', 'c1', 'm')).not.toContain('Before this is finished');
    setMainTextTranslations({});
    expect(await planCloseoutAsk('s', 'c2', 'm')).toContain('Before this is finished');
  });
});

describe('the catalogs for the plan re-ask', () => {
  it('lists every source as a main-process text', () => {
    for (const source of SOURCES) expect(MAIN_TEXTS, source).toContain(source);
  });

  it.each(LOCALES)('%s carries every text, translated, with the same placeholders', language => {
    expect(LOCALES).toHaveLength(12);
    const catalog = read(language);
    for (const source of SOURCES) {
      const value = catalog[source]?.trim();
      expect(value, `${language}: ${source}`).toBeTruthy();
      if (language !== 'en') expect(value, `${language} is still English: ${source}`).not.toBe(source);
      expect(placeholders(value!), `${language}: ${source}`).toEqual(placeholders(source));
      // The tool is named update_plan in every language, and the list keeps its dash.
      if (source.includes('update_plan')) expect(value, `${language}: ${source}`).toContain('update_plan');
      if (source.startsWith('- ')) expect(value, `${language}: ${source}`).toMatch(/^- /);
      expect(value!.length, `${language}: ${source}`).toBeLessThanOrEqual(200);
      expect(value, `${language}: ${source}`).not.toMatch(/\n/);
    }
  });

  it.each(LOCALES)('%s is valid JSON without a repeated key', language => {
    const raw = readFileSync(`src/renderer/locales/${language}.json`, 'utf8');
    expect(() => JSON.parse(raw)).not.toThrow();
    const seen = new Set<string>();
    const repeated: string[] = [];
    for (const match of raw.matchAll(/^ {2}("(?:[^"\\]|\\.)*")\s*:/gm)) {
      const key = JSON.parse(match[1]!) as string;
      if (seen.has(key)) repeated.push(key);
      seen.add(key);
    }
    expect(repeated).toEqual([]);
  });
});
