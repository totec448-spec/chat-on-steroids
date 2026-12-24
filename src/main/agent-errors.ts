/** Shared broker error class. Kept separate so project/workspace helpers can throw typed
 * refusal codes without importing the broker module that already depends on them. */
export class AgentError extends Error {}
