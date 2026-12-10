/**
 * Proof that a poll comes from the extension worker inside the app's own browser (#2356).
 *
 * The app mints one per running worker and hands it only to that worker, over the worker's own IPC
 * channel. The worker presents it in a header on its polls; the bridge counts a poll as verified only
 * when the value is one the app minted and has not released. A header such as `x-extension-host`,
 * which any local process can send, never verifies anything.
 */
import { randomUUID } from 'node:crypto';

/** The call the worker makes to ask for its proof. It is answered by the link, never forwarded to `chrome.*`. */
export const WORKER_INSTANCE_CALL = 'cos.workerInstance';

const live = new Set<string>();

export function mintWorkerInstance(): string {
  const proof = randomUUID();
  live.add(proof);
  return proof;
}

export function releaseWorkerInstance(proof: string): void {
  live.delete(proof);
}

export function isWorkerInstance(value: unknown): value is string {
  return typeof value === 'string' && live.has(value);
}

export function resetWorkerInstances(): void {
  live.clear();
}
