import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createActivityLifecycle } from '../extension/activity-lifecycle.mjs';

const identity = { tab: 4, documentId: 'document', conversation: 'a', epoch: 1 };
function deferred() {
  let resolve;
  const promise = new Promise(value => { resolve = value; });
  return { promise, resolve };
}
function fixture(markers = new Map()) {
  return { markers, worker: createActivityLifecycle({
    id: () => 'worker-issued-id',
    readMarker: async tab => markers.get(tab),
    writeMarker: async (tab, value) => markers.set(tab, value),
    clearMarker: async tab => markers.delete(tab)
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
  assert.deepEqual(markers.get(identity.tab), {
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
