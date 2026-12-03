import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

type Binding = {
  operationId: string;
  tab: number;
  documentId: string;
  conversation: string;
  epoch: number;
  browserNavigation: number | null;
  issuedAt: number;
};
type Outcome = 'COMPLETED' | 'FAILED';
type Entry = { binding: Binding; key: string; outcome?: Outcome; retainedUntil?: number };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const freshFor = 60_000;
const retainFor = 15 * freshFor;

function bindingOf(value: unknown): Binding | null {
  if (!value || typeof value !== 'object') return null;
  const { operationId, tab, documentId, conversation, epoch, browserNavigation, issuedAt } = value as Binding;
  const counter = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  if (typeof operationId !== 'string' || !uuid.test(operationId) || !counter(tab) ||
      typeof documentId !== 'string' || !documentId || documentId.length > 128 ||
      typeof conversation !== 'string' || !conversation || conversation.length > 128 ||
      !counter(epoch) || (browserNavigation !== null && !counter(browserNavigation)) || !counter(issuedAt)) return null;
  return { operationId, tab, documentId, conversation, epoch, browserNavigation, issuedAt };
}

function fields(b: Binding) {
  return [b.operationId, b.tab, b.documentId, b.conversation, b.epoch, b.browserNavigation, b.issuedAt];
}

export function createActivitySettlementLedger(now = Date.now) {
  const instance = randomUUID();
  const entries = new Map<string, Entry>();

  function admit(header: string, conversation: string, tab: string) {
    if (header.length > 1024) return null;
    let value: Record<string, unknown>;
    try { value = JSON.parse(header); } catch { return null; }
    const binding = bindingOf(value);
    if (!binding || value.instance !== instance || typeof value.proofKey !== 'string' ||
        !uuid.test(value.proofKey) || binding.conversation !== conversation || String(binding.tab) !== tab) return null;
    const time = now();
    if (binding.issuedAt > time + 5000 || binding.issuedAt + freshFor <= time) return null;
    for (const [id, entry] of entries) {
      if (entry.retainedUntil !== undefined && entry.retainedUntil <= time) entries.delete(id);
    }
    if (entries.has(binding.operationId) || entries.size >= 20_000) return null;
    const entry: Entry = { binding, key: value.proofKey };
    entries.set(binding.operationId, entry);
    return {
      operationId: binding.operationId,
      settle(outcome: Outcome) {
        if (entry.outcome) return;
        entry.outcome = outcome;
        entry.retainedUntil = Math.max(now() + retainFor, binding.issuedAt + retainFor);
      }
    };
  }

  function proof(value: unknown) {
    const binding = bindingOf(value);
    if (!binding) return null;
    const { challenge, proofKey } = value as { challenge?: unknown; proofKey?: unknown };
    if (typeof challenge !== 'string' || !uuid.test(challenge) ||
        typeof proofKey !== 'string' || !uuid.test(proofKey)) return null;
    const entry = entries.get(binding.operationId);
    if (!entry?.outcome || entry.retainedUntil! <= now() ||
        !timingSafeEqual(Buffer.from(entry.key), Buffer.from(proofKey)) ||
        JSON.stringify(fields(entry.binding)) !== JSON.stringify(fields(binding))) return null;
    const payload = JSON.stringify(['activity-settlement-v1', ...fields(binding), challenge, entry.outcome]);
    return { challenge, outcome: entry.outcome, mac: createHmac('sha256', entry.key).update(payload).digest('hex') };
  }

  return { instance, admit, proof };
}
