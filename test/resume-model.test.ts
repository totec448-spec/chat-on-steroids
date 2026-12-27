import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  catalogState: 'ready' as string,
  catalogError: null as string | null,
  models: [] as Array<{ id: string; label: string; efforts: string[]; aliases?: string[] }>
}));
const logged = vi.hoisted(() => [] as string[]);
vi.mock('../src/main/chat-models.js', async original => ({ ...(await original<object>()),
  getChatModels: () => ({ state: state.catalogState, models: state.models, error: state.catalogError }) }));
vi.mock('../src/main/logger.js', () => ({ logInfo: (line: string) => { logged.push(line); }, logWarn: (line: string) => { logged.push(line); } }));

const { resetResumeModelForTests, resumeModelSelection, wakeModelSelection } = await import('../src/main/resume-model.js');

beforeEach(() => {
  state.models = [
    { id: 'gpt-5-6-thinking', label: '5.6', efforts: ['medium', 'high'], aliases: ['gpt-5.6-sol'] },
    { id: 'gpt-6-pro', label: '6', efforts: ['pro'] }
  ];
  state.catalogState = 'ready';
  state.catalogError = null;
  logged.length = 0;
  resetResumeModelForTests();
});

// #1766: on a Free plan ChatGPT shows no model picker, so the source chat's model could never be
// confirmed in the new chat and every Compact & Resume was abandoned before it was sent.
it("starts the new chat on ChatGPT's current selection when the account shows no model picker", () => {
  state.models = [];
  state.catalogState = 'unavailable';
  expect(resumeModelSelection({ model: 'gpt-5-6-thinking', reasoningEffort: 'high' })).toEqual({ model: null, reasoningEffort: null });
  expect(logged).toEqual(["resume: this ChatGPT account shows no readable model picker; the new chat uses ChatGPT's current selection"]);
});

it('carries the source model over while the catalog is still loading, and when the account offers it', () => {
  for (const pending of ['unknown', 'pending']) {
    state.catalogState = pending; state.models = [];
    expect(resumeModelSelection({ model: 'gpt-6-pro', reasoningEffort: 'pro' })).toEqual({ model: 'gpt-6-pro', reasoningEffort: 'pro' });
  }
  state.catalogState = 'ready'; state.models = [{ id: 'gpt-6-pro', label: '6', efforts: ['pro'] }];
  expect(resumeModelSelection({ model: 'gpt-6-pro', reasoningEffort: 'pro' })).toEqual({ model: 'gpt-6-pro', reasoningEffort: 'pro' });
  // An alias stays the exact request it was.
  state.models = [{ id: 'gpt-5-6-thinking', label: '5.6', efforts: ['medium', 'high'], aliases: ['gpt-5.6-sol'] }];
  expect(resumeModelSelection({ model: 'gpt-5.6-sol', reasoningEffort: 'high' })).toEqual({ model: 'gpt-5.6-sol', reasoningEffort: 'high' });
  expect(logged).toEqual([]);
});

it('drops a model or reasoning the account does not offer, and says so', () => {
  expect(resumeModelSelection({ model: 'gpt-7', reasoningEffort: 'high' })).toEqual({ model: null, reasoningEffort: null });
  expect(resumeModelSelection({ model: 'gpt-5-6-thinking', reasoningEffort: 'xhigh' })).toEqual({ model: 'gpt-5-6-thinking', reasoningEffort: null });
  expect(logged).toEqual([
    'resume: model "gpt-7" is not offered by this ChatGPT account; the new chat uses ChatGPT\'s current selection',
    'resume: reasoning "xhigh" is not offered for gpt-5-6-thinking by this ChatGPT account; the new chat uses ChatGPT\'s current reasoning'
  ]);
});

it.each([
  ['resume', resumeModelSelection],
  ['worker wake', wakeModelSelection]
] as const)('preserves the requested %s pair while a refresh retains an older negative catalog', (kind, select) => {
  state.catalogState = 'pending';
  const requested = { model: 'gpt-5-6-thinking', reasoningEffort: 'high' as const };
  for (const models of [
    [{ id: 'gpt-5-6-thinking', label: '5.6', efforts: ['medium'] }],
    [{ id: 'gpt-6-pro', label: '6', efforts: ['pro'] }]
  ]) {
    state.models = models;
    expect(select(requested, `${kind}-refresh`)).toEqual(requested);
  }
  expect(logged).not.toEqual(expect.arrayContaining([expect.stringContaining('is not offered')]));
});

it.each([
  ['resume High', resumeModelSelection, { model: 'gpt-5-6-thinking', reasoningEffort: 'high' as const }],
  ['worker wake High', wakeModelSelection, { model: 'gpt-5-6-thinking', reasoningEffort: 'high' as const }],
  ['resume Pro', resumeModelSelection, { model: 'gpt-6-pro', reasoningEffort: 'pro' as const }],
  ['worker wake Pro', wakeModelSelection, { model: 'gpt-6-pro', reasoningEffort: 'pro' as const }]
])('carries %s through a failed Refresh with obsolete retained choices, without claiming confirmation',
  (_name, select, requested) => {
    state.catalogState = 'ready';
    state.catalogError = 'ChatGPT model choices could not be confirmed.';
    state.models = [{ id: 'old-model', label: 'Old', efforts: ['medium'] }];
    expect(select(requested, 'failed-refresh')).toEqual(requested);
    expect(logged).toEqual([expect.stringContaining('model discovery failed; retained choices')]);
    // A later successful native observation, not the cached failed Refresh, may reject this choice.
    state.catalogError = null;
    expect(select(requested, 'fresh-native-observation')).toEqual({ model: null, reasoningEffort: null });
    expect(logged.at(-1)).toContain('is not offered');
  });

it.each([resumeModelSelection, wakeModelSelection])(
  'does not treat an empty or unreadable picker as confirmation of a retained failed Refresh', select => {
    state.catalogState = 'unavailable';
    state.catalogError = 'Picker unavailable';
    state.models = [];
    expect(select({ model: 'gpt-6-pro', reasoningEffort: 'pro' }, 'empty-failure'))
      .toEqual({ model: null, reasoningEffort: null });
  });

it('logs each resume once, however often its command is rendered', () => {
  state.models = [];
  state.catalogState = 'unavailable';
  const requested = { model: 'gpt-5-6-thinking', reasoningEffort: 'high' as const };
  resumeModelSelection(requested, 'resume-a');
  resumeModelSelection(requested, 'resume-a');
  resumeModelSelection(requested, 'resume-b');
  expect(logged).toHaveLength(2);
});

it('asks for nothing when the source chat had no known model', () => {
  expect(resumeModelSelection(null)).toEqual({ model: null, reasoningEffort: null });
  expect(resumeModelSelection(undefined)).toEqual({ model: null, reasoningEffort: null });
});

// #1952: a wake asks for the model and effort its worker was opened with, vetted like a resume's.
it('gives a worker wake its own model and effort, or what the account offers of them', () => {
  expect(wakeModelSelection({ model: 'gpt-5-6-thinking', reasoningEffort: 'high' }, 'wake-a')).toEqual({ model: 'gpt-5-6-thinking', reasoningEffort: 'high' });
  // Opened on the account default: no model to choose, its effort alone still is.
  expect(wakeModelSelection({ model: null, reasoningEffort: 'high' }, 'wake-b')).toEqual({ model: null, reasoningEffort: 'high' });
  expect(wakeModelSelection(null, 'wake-c')).toEqual({ model: null, reasoningEffort: null });
  expect(wakeModelSelection({ model: 'gpt-7', reasoningEffort: 'high' }, 'wake-d')).toEqual({ model: null, reasoningEffort: null });
  expect(wakeModelSelection({ model: 'gpt-5-6-thinking', reasoningEffort: 'xhigh' }, 'wake-e')).toEqual({ model: 'gpt-5-6-thinking', reasoningEffort: null });
  expect(logged).toEqual([
    'worker wake: model "gpt-7" is not offered by this ChatGPT account; the wake uses ChatGPT\'s current selection',
    'worker wake: reasoning "xhigh" is not offered for gpt-5-6-thinking by this ChatGPT account; the wake uses ChatGPT\'s current reasoning'
  ]);
});

it.each(['ready','unavailable','pending'])('never downgrades missing scoped rows or their effort (%s)', status=>{
 state.catalogState=status; state.models=status==='ready'?[{id:'other-model',label:'Other',efforts:['low']}]:[];
 const pair={model:'cos-row-01234567',reasoningEffort:'high' as const};
 expect(resumeModelSelection(pair)).toEqual(pair); expect(wakeModelSelection(pair)).toEqual(pair);
});
