/**
 * Share a read-only probe across concurrent callers. The lifetime starts when the
 * probe succeeds. Invalidation leaves existing callers alone and retires their result.
 */
export function createStatusProbe<T>(
  load: () => T | Promise<T>,
  maxAgeMs: number | ((value: T) => number),
  now: () => number = Date.now
) {
  let value: { data: T; expiresAt: number } | undefined;
  let pending: Promise<T> | undefined;

  return {
    read(): Promise<T> {
      if (value && now() < value.expiresAt) return Promise.resolve(value.data);
      if (pending) return pending;
      const request = Promise.resolve().then(load).then(data => {
        if (pending === request) {
          const lifetime = typeof maxAgeMs === "number" ? maxAgeMs : maxAgeMs(data);
          value = { data, expiresAt: now() + lifetime };
        }
        return data;
      }).finally(() => {
        if (pending === request) pending = undefined;
      });
      pending = request;
      return request;
    },
    invalidate() {
      value = undefined;
      pending = undefined;
    }
  };
}
