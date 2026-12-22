/** Typed HTTP refusal shared by control routes and the worker admission boundary. */
export class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, readonly detail?: string) {
    super(code);
  }
}
