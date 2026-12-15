import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The re-ask that a Goal sends to the chat about unfinished update_plan steps is a text the main process writes on the
 * person's behalf, so it follows the interface language like every other main-process text (MAIN_TEXTS, #855): the
 * renderer translates the allowlisted sources and main puts the step names and counts in after translation.
 */
const readSessionPlan = vi.fn();
vi.mock('../src/main/session/store.js', () => ({ inspectSessionPlan: (...args: unknown[]) => readSessionPlan(...args) }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock('../src/main/logger.js', () => ({ logInfo: log.info, logWarn: log.warn }));

const { planCloseoutAsk: prepare, resetPlanCloseoutForTests, MAX_TRACKED_CHATS, MAX_PLAN_CLOSEOUT_ASKS } = await import('../src/main/goal-plan-closeout.js');
const { setMainTextTranslations } = await import('../src/main/main-texts.js');
const { MAIN_TEXTS } = await import('../src/shared/main-texts.js');

/** The English sources this text is made of, in the order it is read. */
/** The question as text; the existing tests read it as the string it is. */
const planCloseoutAsk = async (sessionId: string, conversationId: string, model: string): Promise<string | null> =>
  (await prepare(sessionId, conversationId, model)).text;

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
  damage: null,
  plan: { plan: [
    { step: AWKWARD, status: 'pending' },
    { step: 'Write the migration', status: 'in_progress' },
    { step: 'Already done', status: 'completed' },
    ...Array.from({ length: count }, (_, index) => ({ step: `Extra ${index + 1}`, status: 'pending' }))
  ] }
});

function publish(language: string): void {
  const catalog = read(language);
  setMainTextTranslations(Object.fromEntries(SOURCES.map(source => [source, catalog[source] ?? ''])));
}

beforeEach(() => { resetPlanCloseoutForTests(); readSessionPlan.mockReset(); log.info.mockReset(); log.warn.mockReset(); setMainTextTranslations({}); });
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

const warned = (needle: string) => log.warn.mock.calls.filter(call => String(call[0]).includes(needle)).length;
const said = (needle: string) => log.info.mock.calls.filter(call => String(call[0]).includes(needle)).length;

describe('what is counted, and what is said', () => {
  it.each(['unparsable', 'invalid', 'oversized'] as const)('warns about a damaged plan (%s) and accepts the stop', async damage => {
    readSessionPlan.mockResolvedValue({ plan: null, damage });
    expect((await prepare('s', 'c-damaged', 'm')).text).toBeNull();
    expect(warned(`the plan of c-damaged is damaged (${damage})`)).toBe(1);
  });

  it('says nothing alarming about a plan that does not exist, and logs why the stop stands', async () => {
    readSessionPlan.mockResolvedValue({ plan: null, damage: null });
    expect((await prepare('s', 'c-none', 'm')).text).toBeNull();
    expect(log.warn).not.toHaveBeenCalled();
    expect(said('there is no update_plan in c-none')).toBe(1);
    readSessionPlan.mockResolvedValue({ plan: { plan: [{ step: 'a', status: 'completed' }] }, damage: null });
    expect((await prepare('s', 'c-done', 'm')).text).toBeNull();
    expect(said('every update_plan step is completed in c-done')).toBe(1);
  });

  it('counts a question only when the caller commits it', async () => {
    readSessionPlan.mockResolvedValue(plan(0));
    // Prepared and dropped three times: no ask reached the chat, so none is used up.
    for (let index = 0; index < 3; index++) {
      const dropped = await prepare('s', 'c-drop', 'm');
      expect(dropped.text).not.toBeNull();
      dropped.release();
    }
    expect(said('(1/2)')).toBe(0);
    const first = (await prepare('s', 'c-drop', 'm'));
    first.commit(); first.commit();
    expect(said('(1/2)')).toBe(1);
    (await prepare('s', 'c-drop', 'm')).commit();
    expect(said('(2/2)')).toBe(1);
    expect((await prepare('s', 'c-drop', 'm')).text).toBeNull();
    expect(MAX_PLAN_CLOSEOUT_ASKS).toBe(2);
  });

  it('keeps every chat\'s count when the table is full, and accepts the stop of a chat it cannot track', async () => {
    readSessionPlan.mockResolvedValue(plan(0));
    for (let index = 0; index < 2; index++) (await prepare('s', 'c-first', 'm')).commit();
    for (let index = 1; index < MAX_TRACKED_CHATS; index++) (await prepare('s', `c-fill-${index}`, 'm')).commit();
    expect((await prepare('s', 'c-late', 'm')).text).toBeNull();
    expect(said(`${MAX_TRACKED_CHATS} chats already have a plan question open; not asking about 2 unfinished step(s) in c-late`)).toBe(1);
    // The first chat was not forgotten to make room: it has had its two asks.
    expect((await prepare('s', 'c-first', 'm')).text).toBeNull();
    // A chat already in the table still has its own budget.
    expect((await prepare('s', 'c-fill-1', 'm')).text).not.toBeNull();
  });

  it('releases counts left alone for a day when the table is full', async () => {
    readSessionPlan.mockResolvedValue(plan(0));
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    for (let index = 0; index < MAX_TRACKED_CHATS; index++) (await prepare('s', `c-old-${index}`, 'm')).commit();
    expect((await prepare('s', 'c-new', 'm')).text).toBeNull();
    now.mockReturnValue(1_000 + 25 * 60 * 60 * 1000);
    expect((await prepare('s', 'c-new', 'm')).text).not.toBeNull();
    now.mockRestore();
  });

  it('keeps a chat\'s count until the caller accepts the stop, and ends it then', async () => {
    readSessionPlan.mockResolvedValue(plan(0));
    for (let index = 0; index < 2; index++) (await prepare('s', 'c-acc', 'm')).commit();
    // Three results that were discarded (a retired draft): the chat is still at its two asks each time.
    for (let index = 0; index < 3; index++) expect((await prepare('s', 'c-acc', 'm')).text).toBeNull();
    // The plan is read as damaged, and the stop is accepted: only now the count ends.
    readSessionPlan.mockResolvedValue({ plan: null, damage: 'invalid' });
    (await prepare('s', 'c-acc', 'm')).accept();
    readSessionPlan.mockResolvedValue(plan(0));
    expect((await prepare('s', 'c-acc', 'm')).text).not.toBeNull();
  });

  it.each([
    ['an unreadable plan', () => readSessionPlan.mockRejectedValue(new Error('boom'))],
    ['a damaged plan', () => readSessionPlan.mockResolvedValue({ plan: null, damage: 'unparsable' })],
    ['no open step', () => readSessionPlan.mockResolvedValue({ plan: { plan: [{ step: 'a', status: 'completed' }] }, damage: null })]
  ])('does not end the count of a stop that is not accepted yet: %s', async (_name, arrange) => {
    readSessionPlan.mockResolvedValue(plan(0));
    for (let index = 0; index < 2; index++) (await prepare('s', 'c-keep', 'm')).commit();
    arrange();
    expect((await prepare('s', 'c-keep', 'm')).text).toBeNull();
    readSessionPlan.mockResolvedValue(plan(0));
    expect((await prepare('s', 'c-keep', 'm')).text).toBeNull();
  });

  it('holds the last place for the question that prepared first, and gives it back when the question is dropped', async () => {
    readSessionPlan.mockResolvedValue(plan(0));
    for (let index = 0; index < MAX_TRACKED_CHATS - 1; index++) (await prepare('s', `c-fill-${index}`, 'm')).commit();
    const first = await prepare('s', 'c-race-a', 'm');
    const second = await prepare('s', 'c-race-b', 'm');
    expect(first.text).not.toBeNull();
    // The last place is held for the first: the second is told the stop stands, and says why.
    expect(second.text).toBeNull();
    expect(said(`${MAX_TRACKED_CHATS} chats already have a plan question open; not asking about 2 unfinished step(s) in c-race-b`)).toBe(1);
    first.commit();
    expect(said('c-race-a')).toBe(1);
    expect(said('(1/2)')).toBeGreaterThan(0);
    // Once the first is counted the table is full, and a third chat is refused.
    expect((await prepare('s', 'c-race-c', 'm')).text).toBeNull();
  });

  it('gives a reserved place back on release', async () => {
    readSessionPlan.mockResolvedValue(plan(0));
    for (let index = 0; index < MAX_TRACKED_CHATS - 1; index++) (await prepare('s', `c-fill-${index}`, 'm')).commit();
    const held = await prepare('s', 'c-held', 'm');
    expect((await prepare('s', 'c-other', 'm')).text).toBeNull();
    held.release(); held.release();
    const other = await prepare('s', 'c-other', 'm');
    expect(other.text).not.toBeNull();
    other.commit();
    expect(said('(1/2)')).toBeGreaterThan(MAX_TRACKED_CHATS - 1);
  });

  it('counts a prepared question against the chat at once, so two callers cannot send three', async () => {
    readSessionPlan.mockResolvedValue(plan(0));
    // A Goal draft waits on the send check while a finish follow-up of a later turn prepares for the same chat.
    const draft = await prepare('s', 'c-two', 'm');
    const followup = await prepare('s', 'c-two', 'm');
    expect(draft.text).not.toBeNull();
    expect(followup.text).not.toBeNull();
    expect((await prepare('s', 'c-two', 'm')).text).toBeNull();
    expect(said('asked 2 times about 2 unfinished step(s); accepting completion in c-two')).toBe(1);
    followup.commit(); draft.commit();
    expect(said('(1/2)')).toBe(1);
    expect(said('(2/2)')).toBe(1);
    expect(log.warn).not.toHaveBeenCalled();
    expect((await prepare('s', 'c-two', 'm')).text).toBeNull();
  });

  it('gives a held ask back when its question is dropped, and keeps it when another is accepted', async () => {
    readSessionPlan.mockResolvedValue(plan(0));
    const first = await prepare('s', 'c-held', 'm');
    const second = await prepare('s', 'c-held', 'm');
    expect((await prepare('s', 'c-held', 'm')).text).toBeNull();
    second.release(); second.release();
    // A stop accepted meanwhile ends the counted asks, not the one still held for a question on its way.
    readSessionPlan.mockResolvedValue({ plan: null, damage: null });
    (await prepare('s', 'c-held', 'm')).accept();
    readSessionPlan.mockResolvedValue(plan(0));
    first.commit();
    expect(said('(1/2)')).toBe(1);
    const next = await prepare('s', 'c-held', 'm');
    expect(next.text).not.toBeNull();
    next.commit();
    expect(said('(2/2)')).toBe(1);
  });
});
