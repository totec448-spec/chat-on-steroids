/**
 * Max helpers: the message box switch that has a chat share its work among as many helpers as the app allows.
 *
 * Helpers belong to the chat that starts them and need a task each, which only that chat can write. So the switch does not
 * open empty chats: it adds one instruction to what is sent, and Goal repeats it on its own follow-ups. How many helpers
 * can work at once stays the person's own setting (Settings, Workers).
 */
import { getConfig } from './config.js';
import { readDurable, writeDurableSoon } from './durable.js';

export const MAX_HELPERS_STATE = 'max-helpers';
const MAX_ROWS = 400;
/** Keyed by local session, so the switch stays on when Compact & Resume moves the work to a new chat. */
const on = new Set<string>();

export async function restoreMaxHelpers(): Promise<void> {
  const saved = await readDurable<{ version: 1; sessions: string[] }>(MAX_HELPERS_STATE);
  on.clear();
  if (saved?.version !== 1 || !Array.isArray(saved.sessions)) return;
  for (const id of saved.sessions.slice(-MAX_ROWS)) if (typeof id === 'string' && /^[\w-]{8,64}$/.test(id)) on.add(id);
}
export function maxHelpersFor(sessionId: string | null | undefined): boolean { return !!sessionId && on.has(sessionId); }
export function setMaxHelpers(sessionId: string, enabled: boolean): void {
  if (on.has(sessionId) === enabled) return;
  if (enabled) {
    on.add(sessionId);
    while (on.size > MAX_ROWS) on.delete(on.values().next().value!);
  } else on.delete(sessionId);
  writeDurableSoon(MAX_HELPERS_STATE, { version: 1, sessions: [...on] });
}
export function resetMaxHelpersForTests(): void { on.clear(); }

/** The instruction added to a message; empty while sub-agents are off in Settings. */
export function maxHelpersInstruction(): string {
  const { enabled, maxWorkers } = getConfig().multiAgent;
  if (!enabled) return '';
  const helpers = maxWorkers === 1 ? '1 helper' : `${maxWorkers} helpers`;
  return `\n\nMax helpers is on. Before doing the work yourself, divide it and have ${helpers} working at the same time, the most this app allows: ` +
    `wake suitable sleeping helpers with the Chat On Steroids Core tool \`agents\` (action "message"), and start the rest in one \`agents\` call (action "spawn", one entry in \`workers\` for each). ` +
    'Give every helper its own complete task and its own files, so that no two edit the same file; use spare helpers for research, tests and review. ' +
    'When a helper reports, check its result and give it the next piece while work remains. Keep working yourself meanwhile.';
}
