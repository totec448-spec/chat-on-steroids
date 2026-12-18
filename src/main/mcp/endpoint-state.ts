// Owners register once, alongside their in-memory state. Starting the endpoint clears
// every loaded owner; an unloaded module cannot have state to clear.
const resetters = new Set<() => void>();

export function registerEndpointReset(reset: () => void): void {
  resetters.add(reset);
}

export function resetEndpointState(): void {
  for (const reset of resetters) reset();
}
