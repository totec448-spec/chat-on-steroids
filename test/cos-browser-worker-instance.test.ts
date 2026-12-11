import { afterEach, expect, it } from 'vitest';
import { isWorkerInstance, mintWorkerInstance, releaseWorkerInstance, resetWorkerInstances } from '../src/main/cos-browser/worker-instance.js';

afterEach(() => resetWorkerInstances());

it('accepts only a proof the app minted and has not released', () => {
  const first = mintWorkerInstance();
  const second = mintWorkerInstance();
  expect(first).not.toBe(second);
  expect(isWorkerInstance(first)).toBe(true);
  expect(isWorkerInstance(second)).toBe(true);
  releaseWorkerInstance(first);
  expect(isWorkerInstance(first)).toBe(false);
  expect(isWorkerInstance(second)).toBe(true);
});

it('refuses a guessed, empty or non-string value', () => {
  mintWorkerInstance();
  for (const value of ['', 'cos', '00000000-0000-4000-8000-000000000000', undefined, null, 7, ['x'], {}]) expect(isWorkerInstance(value)).toBe(false);
});

it('forgets every proof on reset', () => {
  const proof = mintWorkerInstance();
  resetWorkerInstances();
  expect(isWorkerInstance(proof)).toBe(false);
});
