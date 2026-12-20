import { vi } from 'vitest';

/**
 * Fails the next call of one fs method that concerns the path under test and lets every other call
 * through. `mockRejectedValueOnce` fails the next call of the method anywhere in the process, so a
 * background write (the logger, a session store, a recorder) can take the failure first and the test
 * then fails on a busy runner although the code under test is right.
 */
export function failNextFsCall(
  target: object, method: string, concerns: (args: unknown[]) => boolean, error: Error
) {
  const original = (target as Record<string, (...args: unknown[]) => unknown>)[method]!;
  let failed = false;
  return vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, method).mockImplementation((...args: unknown[]) => {
    if (!failed && concerns(args)) { failed = true; return Promise.reject(error); }
    return original.apply(target, args);
  });
}
