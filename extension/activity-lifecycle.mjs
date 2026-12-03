// The service worker owns admission. A transport error does not prove settlement.
export function createActivityLifecycle({ readMarker, writeMarker, clearMarker,
  id = () => crypto.randomUUID(), now = () => Date.now() }) {
  const operations = new Map();
  const failed = error => ({ ok: false, error });

  function owned(identity, operationId) {
    const op = operations.get(identity.tab);
    return op?.id === operationId && op.documentId === identity.documentId &&
      op.epoch === identity.epoch && op.conversation === identity.conversation ? op : null;
  }

  async function reserve(identity, current) {
    const existing = operations.get(identity.tab);
    if (existing?.state === 'UNKNOWN') return failed('activity_unknown_blocked');
    if (existing && (existing.state !== 'RESERVED' || existing.expiresAt > now())) return failed('activity_busy');
    const op = { ...identity, id: id(), state: 'RESERVED', expiresAt: Infinity };
    operations.set(identity.tab, op);
    try {
      if (await readMarker(identity.tab)) return failed('activity_unknown_blocked');
      if (!current()) return failed('stale_navigation');
      op.expiresAt = now() + 10_000;
      return { ok: true, operationId: op.id };
    } catch {
      return failed('activity_storage_unavailable');
    } finally {
      if (op.expiresAt === Infinity) operations.delete(identity.tab);
    }
  }

  async function run(identity, operationId, execute) {
    const op = owned(identity, operationId);
    if (!op || op.state !== 'RESERVED') return failed('activity_reservation_invalid');
    if (op.expiresAt <= now()) {
      operations.delete(identity.tab);
      return { ...failed('activity_reservation_expired'), operationId, state: 'SETTLED' };
    }
    op.state = 'RUNNING';
    op.controller = new AbortController();
    let settle;
    op.terminal = new Promise(resolve => { settle = resolve; });
    let pendingDesktop = false;
    const request = {
      signal: op.controller.signal,
      dispatched() { pendingDesktop = true; },
      received() { pendingDesktop = false; }
    };
    let result = failed('activity_failed');
    try {
      await writeMarker(identity.tab, {
        operationId,
        tab: identity.tab,
        documentId: identity.documentId,
        conversation: identity.conversation,
        epoch: identity.epoch,
        browserNavigation: op.browserNavigation ?? null
      });
      if (!request.signal.aborted) result = await execute(request, op);
    } catch {
      // An exception can leave the desktop processing a dispatched request.
    }
    if (!pendingDesktop) {
      try {
        await clearMarker(identity.tab);
        op.state = 'SETTLED';
      } catch {
        op.state = 'UNKNOWN';
      }
    } else {
      op.state = 'UNKNOWN';
    }
    if (op.state === 'SETTLED') operations.delete(identity.tab);
    const terminal = { ...result, operationId, state: op.state };
    settle(terminal);
    return terminal;
  }

  async function cancel(identity, operationId, cancellationId) {
    const op = owned(identity, operationId);
    if (!op) return failed('activity_cancellation_mismatch');
    if (op.state === 'RESERVED' && op.expiresAt !== Infinity) {
      operations.delete(identity.tab);
      return { ok: true, state: 'SETTLED', operationId, cancellationId };
    }
    if (op.state !== 'RUNNING') return failed('activity_cancellation_unavailable');
    op.state = 'CANCELLING';
    op.controller.abort();
    const terminal = await op.terminal;
    if (terminal.ok) return failed('activity_result_pending');
    // The original reply owns any useful data. This reply proves only settlement.
    return { ok: terminal.state === 'SETTLED', state: terminal.state, operationId, cancellationId };
  }

  return { reserve, run, cancel };
}
