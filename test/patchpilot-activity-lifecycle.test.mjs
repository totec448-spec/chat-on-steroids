import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createActivitySettlementLedger } from '../src/main/activity-settlement.ts';
import { createActivityLifecycle } from '../extension/activity-lifecycle.mjs';

const identity = { tab: 4, documentId: 'document', conversation: 'a', epoch: 1 };
function deferred() {
  let resolve;
  const promise = new Promise(value => { resolve = value; });
  return { promise, resolve };
}
function fixture(markers = new Map(), options = {}) {
  return { markers, worker: createActivityLifecycle({
    id: () => 'worker-issued-id',
    readMarker: async tab => markers.get(tab),
    writeMarker: async (tab, value) => markers.set(tab, value),
    clearMarker: async tab => markers.delete(tab),
    fetchProof: async () => null,
    ...options
  }) };
}

test('cancellation bypasses a running operation and waits for cleanup', async () => {
  const { worker, markers } = fixture();
  const { operationId } = await worker.reserve(identity, () => true);
  const started = deferred(), cleanup = deferred();
  const run = worker.run(identity, operationId, async ({ signal }) => {
    started.resolve(signal);
    await cleanup.promise;
    return { ok: false };
  });
  const signal = await started.promise;
  assert.equal(markers.has(identity.tab), true);
  const { proofKey, issuedAt, ...binding } = markers.get(identity.tab);
  assert.match(proofKey, /^[a-f0-9-]{36}$/);
  assert.ok(Number.isSafeInteger(issuedAt));
  assert.deepEqual(binding, {
    operationId, tab: identity.tab, documentId: identity.documentId,
    conversation: identity.conversation, epoch: identity.epoch, browserNavigation: null
  });
  assert.equal((await worker.run(identity, operationId, () => assert.fail())).ok, false);
  assert.equal((await worker.cancel({ ...identity, epoch: 2 }, operationId, 'wrong')).ok, false);
  assert.equal((await worker.cancel({ ...identity, documentId: 'other' }, operationId, 'wrong')).ok, false);
  assert.equal((await worker.cancel(identity, 'wrong-id', 'wrong')).ok, false);
  const cancel = worker.cancel(identity, operationId, 'original');
  assert.equal(signal.aborted, true);
  assert.equal((await worker.cancel(identity, operationId, 'duplicate')).ok, false);
  assert.equal((await worker.reserve(identity, () => true)).ok, false);
  cleanup.resolve();
  assert.equal((await run).state, 'SETTLED');
  assert.deepEqual(await cancel, { ok: true, state: 'SETTLED', operationId, cancellationId: 'original' });
  assert.equal(markers.has(identity.tab), false);
  assert.equal((await worker.cancel(identity, operationId, 'replay')).ok, false);
});

test('desktop ledger refuses expired, duplicate and previous-instance dispatches', () => {
  let time = 100_000;
  const ledger = createActivitySettlementLedger(() => time);
  const envelope = { ...identity, operationId: crypto.randomUUID(), proofKey: crypto.randomUUID(),
    instance: ledger.instance, browserNavigation: 7, issuedAt: time };
  const request = JSON.stringify(envelope);
  const proof = { ...envelope, challenge: crypto.randomUUID() };
  assert.equal(ledger.admit(request, 'a', '5'), null);
  assert.equal(ledger.admit(request, 'b', '4'), null);
  const operation = ledger.admit(request, 'a', '4');
  assert.ok(operation);
  assert.equal(ledger.proof(proof), null);
  assert.equal(ledger.admit(request, 'a', '4'), null);
  operation.settle('FAILED');
  operation.settle('COMPLETED');
  assert.equal(ledger.proof(proof).outcome, 'FAILED');
  assert.equal(ledger.proof({ ...proof, challenge: 'not-a-nonce' }), null);
  const restarted = createActivitySettlementLedger(() => time);
  assert.equal(restarted.admit(request, 'a', '4'), null);
  assert.equal(restarted.proof(proof), null);
  time += 16 * 60_000;
  assert.equal(ledger.proof(proof), null);
  assert.equal(ledger.admit(request, 'a', '4'), null);
});

test('reconciliation rejects altered, replayed and foreign proof and fences concurrent admission', async () => {
  const markers = new Map(), receipts = new Map();
  const ledger = createActivitySettlementLedger();
  let mode = 'valid', replay, attempts = 0;
  const held = deferred(), received = deferred();
  const options = {
    id: () => crypto.randomUUID(),
    readReceipt: async tab => receipts.get(tab),
    settleMarker: async ({ proofKey, ...receipt }) => {
      markers.delete(receipt.tab);
      receipts.set(receipt.tab, receipt);
    },
    fetchProof: async query => {
      attempts++;
      assert.equal(Object.hasOwn(query, 'proofKey'), false, 'the proof lookup must not disclose the signing key');
      const proof = ledger.proof(query);
      if (mode === 'forged') return { ...proof, mac: '0'.repeat(64) };
      if (mode === 'mismatched') return ledger.proof({ ...query, browserNavigation: 8 });
      if (mode === 'replay') return replay;
      if (mode === 'capture') {
        replay = proof;
        return { ...proof, outcome: 'UNKNOWN' };
      }
      if (mode === 'held') {
        received.resolve();
        await held.promise;
      }
      return proof;
    }
  };
  const { worker } = fixture(markers, options);
  const { operationId } = await worker.reserve({ ...identity, browserNavigation: 7 }, () => true);
  let desktop;
  await worker.run(identity, operationId, request => {
    request.dispatched();
    desktop = ledger.admit(JSON.stringify({ ...request.marker, instance: ledger.instance }), 'a', '4');
    assert.ok(desktop);
    return { ok: false };
  });
  const restarted = fixture(markers, options).worker;
  assert.equal((await restarted.reconcile(identity, operationId)).ok, false);
  const before = attempts;
  for (const foreign of [{ ...identity, tab: 5 }, { ...identity, documentId: 'other' },
    { ...identity, conversation: 'b' }, { ...identity, epoch: 2 }]) {
    assert.equal((await restarted.reconcile(foreign, operationId)).ok, false);
  }
  assert.equal(attempts, before);
  desktop.settle('COMPLETED');
  for (mode of ['forged', 'mismatched', 'capture', 'replay']) {
    assert.equal((await restarted.reconcile(identity, operationId)).error, 'activity_unknown_blocked', mode);
    assert.ok(markers.has(identity.tab), mode);
  }
  mode = 'held';
  const checking = restarted.reconcile(identity, operationId);
  await received.promise;
  assert.equal((await restarted.reserve(identity, () => true)).error, 'activity_busy');
  assert.equal((await restarted.reconcile(identity, operationId)).error, 'activity_busy');
  held.resolve();
  assert.deepEqual(await checking, { ok: true, operationId, state: 'SETTLED' });
  assert.equal(markers.has(identity.tab), false);
  mode = 'replay';
  const afterCommit = fixture(markers, options).worker;
  const committed = attempts;
  assert.equal((await afterCommit.reconcile(identity, operationId)).ok, true);
  assert.equal(attempts, committed, 'idempotent retry uses the receipt without replaying proof');
  const next = await afterCommit.reserve(identity, () => true);
  assert.ok(next.ok && next.operationId !== operationId);
});

test('legacy marker and failed reconciliation commit stay blocked; a new worker can retry', async () => {
  const markers = new Map([[identity.tab, { operationId: 'legacy', documentId: identity.documentId }]]);
  const ledger = createActivitySettlementLedger();
  const options = {
    id: () => crypto.randomUUID(),
    readReceipt: async () => undefined,
    fetchProof: async query => ledger.proof(query),
    settleMarker: async () => { throw new Error('storage unavailable'); }
  };
  const { worker } = fixture(markers, options);
  assert.equal((await worker.reserve(identity, () => true)).error, 'activity_unknown_blocked');
  assert.equal(markers.get(identity.tab).operationId, 'legacy');
  markers.clear();
  const { operationId } = await worker.reserve(identity, () => true);
  const result = await worker.run(identity, operationId, request => {
    request.dispatched();
    const desktop = ledger.admit(JSON.stringify({ ...request.marker, instance: ledger.instance }), 'a', '4');
    desktop.settle('FAILED');
  });
  assert.equal(result.state, 'UNKNOWN');
  assert.equal((await worker.reconcile(identity, operationId)).ok, false);
  assert.equal(markers.get(identity.tab).operationId, operationId);
  const restarted = fixture(markers, { ...options, settleMarker: async marker => markers.delete(marker.tab) }).worker;
  assert.equal((await restarted.reconcile(identity, operationId)).ok, true);
});

test('restart and aborted dispatched request remain blocked without desktop proof', async () => {
  const { worker, markers } = fixture();
  const { operationId } = await worker.reserve(identity, () => true);
  const dispatched = deferred();
  const run = worker.run(identity, operationId, async ({ signal, dispatched: send }) => {
    send();
    await new Promise(resolve => {
      signal.addEventListener('abort', resolve, { once: true });
      dispatched.resolve();
    });
    return { ok: false };
  });
  await dispatched.promise;
  const restarted = fixture(markers).worker;
  assert.equal((await restarted.reserve(identity, () => true)).error, 'activity_unknown_blocked');
  assert.equal((await restarted.cancel(identity, operationId, 'old')).ok, false);
  assert.equal((await worker.cancel(identity, operationId, 'current')).state, 'UNKNOWN');
  assert.equal((await run).state, 'UNKNOWN');
  assert.equal(markers.has(identity.tab), true);
  assert.equal(markers.get(identity.tab).operationId, operationId);
  assert.equal(markers.get(identity.tab).epoch, identity.epoch);
});

test('the original reply retains useful data when natural completion wins the cancellation race', async () => {
  const { worker } = fixture();
  const { operationId } = await worker.reserve(identity, () => true);
  const started = deferred(), response = deferred();
  const run = worker.run(identity, operationId, async request => {
    request.dispatched();
    started.resolve();
    await response.promise;
    request.received();
    return { ok: true, data: { followOutput: false } };
  });
  await started.promise;
  const cancel = worker.cancel(identity, operationId, 'current');
  response.resolve();
  assert.deepEqual((await run).data, { followOutput: false });
  assert.equal((await cancel).error, 'activity_result_pending');
});
