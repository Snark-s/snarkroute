/**
 * Share a read-only probe across concurrent callers. The lifetime starts when the
 * probe succeeds. Invalidation leaves existing callers alone and retires their result.
 * With `staleMs` an expired value is still answered at once for that long while one refresh runs behind it: a slow
 * source is then waited for only by the first reader. Such a source must say when it was checked (`updatedAt`).
 */
export function createStatusProbe<T>(
  load: () => T | Promise<T>,
  maxAgeMs: number | ((value: T) => number),
  now: () => number = Date.now,
  staleMs = 0
) {
  let value: { data: T; at: number; expiresAt: number } | undefined;
  let pending: Promise<T> | undefined;

  const refresh = (): Promise<T> => {
    if (pending) return pending;
    const request = Promise.resolve().then(load).then(data => {
        if (pending === request) {
          const lifetime = typeof maxAgeMs === "number" ? maxAgeMs : maxAgeMs(data);
          value = { data, at: now(), expiresAt: now() + lifetime };
        }
        return data;
    }).finally(() => {
        if (pending === request) pending = undefined;
    });
    pending = request;
    return request;
  };

  return {
    read(): Promise<T> {
      if (value && now() < value.expiresAt) return Promise.resolve(value.data);
      if (value && now() < value.at + staleMs) {
        const known = value.data;
        refresh().catch(() => undefined); // a failed refresh leaves the known value until it is too old
        return Promise.resolve(known);
      }
      return refresh();
    },
    /** When the value a reader gets now was really read. */
    updatedAt(): number | undefined { return value?.at; },
    invalidate() {
      value = undefined;
      pending = undefined;
    }
  };
}
