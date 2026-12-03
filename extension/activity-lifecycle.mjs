// The service worker owns admission. A transport error does not prove settlement.
export function createActivityLifecycle({ readMarker, writeMarker, clearMarker, readReceipt, settleMarker, fetchProof,
  id = () => crypto.randomUUID(), now = () => Date.now() }) {
  const operations = new Map();
  const failed = error => ({ ok: false, error });

  function owned(identity, operationId) {
    const op = operations.get(identity.tab);
    return op?.id === operationId && op.documentId === identity.documentId &&
      op.epoch === identity.epoch && op.conversation === identity.conversation ? op : null;
  }

  function matches(marker, identity, operationId) {
    return marker && marker.operationId === operationId && marker.tab === identity.tab &&
      marker.documentId === identity.documentId && marker.conversation === identity.conversation &&
      marker.epoch === identity.epoch;
  }

  async function reconcileMarker(marker) {
    if (!marker.proofKey || !Number.isSafeInteger(marker.issuedAt) ||
        !Object.hasOwn(marker, 'browserNavigation')) return false;
    const { proofKey, ...binding } = marker;
    const challenge = crypto.randomUUID();
    const proof = await fetchProof({ ...binding, challenge });
    if (proof?.challenge !== challenge || !['COMPLETED', 'FAILED'].includes(proof.outcome) ||
        typeof proof.mac !== 'string' || !/^[0-9a-f]{64}$/.test(proof.mac)) return false;
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encoder.encode(proofKey),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const payload = encoder.encode(JSON.stringify(['activity-settlement-v1', marker.operationId, marker.tab,
      marker.documentId, marker.conversation, marker.epoch, marker.browserNavigation, marker.issuedAt,
      challenge, proof.outcome]));
    const mac = Uint8Array.from(proof.mac.match(/../g), byte => Number.parseInt(byte, 16));
    if (!(await crypto.subtle.verify('HMAC', key, mac, payload))) return false;
    // Per-tab admission stays locked for this entire read, proof and storage transaction.
    const latest = await readMarker(marker.tab);
    if (!matches(latest, marker, marker.operationId) || latest.proofKey !== marker.proofKey ||
        latest.issuedAt !== marker.issuedAt || latest.browserNavigation !== marker.browserNavigation) return false;
    await settleMarker(marker);
    return true;
  }

  async function reconcile(identity, operationId) {
    const existing = operations.get(identity.tab);
    if (existing && existing.state !== 'UNKNOWN') return failed('activity_busy');
    const lock = { state: 'RECONCILING' };
    operations.set(identity.tab, lock);
    try {
      const marker = await readMarker(identity.tab);
      if (matches(marker, identity, operationId) && await reconcileMarker(marker)) {
        return { ok: true, operationId, state: 'SETTLED' };
      }
      if (matches(await readReceipt(identity.tab), identity, operationId)) {
        return { ok: true, operationId, state: 'SETTLED' };
      }
      return failed('activity_unknown_blocked');
    } catch {
      return failed('activity_unknown_blocked');
    } finally {
      operations.delete(identity.tab);
    }
  }

  async function reserve(identity, current) {
    const existing = operations.get(identity.tab);
    if (existing && existing.state !== 'UNKNOWN' &&
        (existing.state !== 'RESERVED' || existing.expiresAt > now())) return failed('activity_busy');
    const op = { ...identity, id: id(), state: 'RESERVED', expiresAt: Infinity };
    operations.set(identity.tab, op);
    try {
      const marker = await readMarker(identity.tab);
      if (!current()) return failed('stale_navigation');
      if (marker && (marker.tab !== identity.tab || !(await reconcileMarker(marker)))) {
        return failed('activity_unknown_blocked');
      }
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
    const marker = {
      operationId, tab: identity.tab, documentId: identity.documentId, conversation: identity.conversation,
      epoch: identity.epoch, browserNavigation: op.browserNavigation ?? null,
      issuedAt: now(), proofKey: crypto.randomUUID()
    };
    const request = {
      marker,
      signal: op.controller.signal,
      dispatched() { pendingDesktop = true; },
      received() { pendingDesktop = false; }
    };
    let result = failed('activity_failed');
    try {
      await writeMarker(identity.tab, marker);
      if (!request.signal.aborted) result = await execute(request, op);
    } catch {
      // An exception can leave the desktop processing a dispatched request.
    }
    if (!pendingDesktop) {
      try {
        if (settleMarker) await settleMarker(marker);
        else await clearMarker(identity.tab);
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

  return { reserve, run, cancel, reconcile };
}
