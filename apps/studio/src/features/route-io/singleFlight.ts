/** Ignores a repeated start of the same work while it is still running (a double click on Run). */
export function createSingleFlight() {
  const active = new Set<string>();
  return async function singleFlight<T>(key: string, run: () => Promise<T>): Promise<T | undefined> {
    if (active.has(key)) return undefined;
    active.add(key);
    try {
      return await run();
    } finally {
      active.delete(key);
    }
  };
}
