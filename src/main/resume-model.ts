/**
 * The model a Compact & Resume chat asks ChatGPT for: the source chat's, when this account offers it.
 *
 * The new chat refuses to start on a model it cannot confirm. On a Free plan ChatGPT shows no model
 * picker at all, so carrying the source model over abandoned every resume before it was sent
 * (#1766), the same failure the Goal helper had (#1282). Like the helper, a resume then starts on
 * ChatGPT's current selection, and a model or reasoning the account does not offer is dropped.
 * Until discovery supplies fresh choices, carry the source pair over as is. A pending or failed
 * refresh retains old choices for display; they are not a new answer about what is unavailable.
 */
import { getChatModels } from './chat-models.js';
import { logInfo } from './logger.js';
import { resolveChatModel } from '../shared/chat-models.js';
import type { ReasoningEffort } from '../shared/session.js';

type Selection = { model: string | null; reasoningEffort: ReasoningEffort | null };

/** Decisions already logged, per resume: each resume's command is rendered twice, one line says it. */
const logged = new Set<string>();
let key = '';
function note(line: string): void {
  const entry = `${key}\u0000${line}`;
  if (logged.has(entry)) return;
  logged.add(entry);
  // Bounded: a long-running app only needs to dedupe the resumes still being handed out.
  if (logged.size > 64) logged.delete(logged.values().next().value!);
  logInfo(line);
}

/** `resume` names the resume being handed out, so each one logs its own decision once. */
export function resumeModelSelection(requested: { model: string; reasoningEffort: ReasoningEffort | null } | null | undefined, resume = ''): Selection {
  return offeredSelection(requested, resume, 'resume', 'the new chat');
}

/**
 * The model a sleeping worker's wake asks for: the one it was opened with (#1952). Without it the
 * wake was typed on whatever ChatGPT's message box held, often its default model and effort, so a
 * worker opened on GPT-5.6 high went on in GPT-6 medium. Vetted against this account exactly as a
 * resume is. `wake` names the wake command, so each logs its decision once.
 */
export function wakeModelSelection(requested: { model: string | null; reasoningEffort: ReasoningEffort | null } | null | undefined, wake = ''): Selection {
  // A worker opened on the account default has no model to choose; its reasoning alone still is.
  if (!requested?.model) return { model: null, reasoningEffort: requested?.reasoningEffort ?? null };
  return offeredSelection({ model: requested.model, reasoningEffort: requested.reasoningEffort }, wake, 'worker wake', 'the wake');
}

function offeredSelection(requested: { model: string; reasoningEffort: ReasoningEffort | null } | null | undefined, which: string, what: string, target: string): Selection {
  key = which;
  if (!requested) return { model: null, reasoningEffort: null };
  if (/^cos-row-[0-9a-f]{8}(?:-[a-zA-Z0-9._-]+)?$/.test(requested.model)) return { model: requested.model, reasoningEffort: requested.reasoningEffort };
  const catalog = getChatModels();
  const retainedAfterFailure = catalog.state === 'ready' && Boolean(catalog.error) && catalog.models.length > 0;
  if (catalog.state === 'unknown' || catalog.state === 'pending' || retainedAfterFailure) {
    if (catalog.models.length) note(`${what}: model discovery ${retainedAfterFailure ? 'failed' : `is ${catalog.state}`}; retained choices do not remove the requested model or reasoning before native confirmation`);
    return { model: requested.model, reasoningEffort: requested.reasoningEffort };
  }
  if (!catalog.models.length) {
    if (catalog.state !== 'unavailable') return { model: requested.model, reasoningEffort: requested.reasoningEffort };
    note(`${what}: this ChatGPT account shows no readable model picker; ${target} uses ChatGPT's current selection`);
    return { model: null, reasoningEffort: null };
  }
  const offered = resolveChatModel(catalog.models, requested.model);
  if (!offered) {
    note(`${what}: model "${requested.model}" is not offered by this ChatGPT account; ${target} uses ChatGPT's current selection`);
    return { model: null, reasoningEffort: null };
  }
  if (requested.reasoningEffort && !offered.efforts.includes(requested.reasoningEffort)) {
    note(`${what}: reasoning "${requested.reasoningEffort}" is not offered for ${requested.model} by this ChatGPT account; ${target} uses ChatGPT's current reasoning`);
    return { model: requested.model, reasoningEffort: null };
  }
  return { model: requested.model, reasoningEffort: requested.reasoningEffort };
}

export function resetResumeModelForTests(): void { logged.clear(); }
