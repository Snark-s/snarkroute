/**
 * Share a read-only probe across concurrent callers. The lifetime starts when the
 * probe succeeds. Invalidation leaves existing callers alone and retires their result.
 * With `staleMs` an expired value is still answered at once for that long while one refresh runs behind it: a slow
 * source is then waited for only by the first reader. Such a source must say when it was checked (`updatedAt`).
 * A probe that never answers is let go after `waitMs`: its readers get an error and the next one asks anew. On
 * 23.12.2026 one hung reading of the local runtimes was shared for an hour and held the tools page and a task's start.
 */
export function createStatusProbe<T>(
  load: () => T | Promise<T>,
  maxAgeMs: number | ((value: T) => number),
  now: () => number = Date.now,
  staleMs = 0,
  waitMs = 90_000
) {
  let value: { data: T; at: number; expiresAt: number } | undefined;
  let pending: Promise<T> | undefined;

  const refresh = (): Promise<T> => {
    if (pending) return pending;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`Источник не ответил за ${Math.round(waitMs / 1000)} с.`)), waitMs); timer.unref?.(); });
    const request = Promise.race([Promise.resolve().then(load), late]).then(data => {
        if (pending === request) {
          const lifetime = typeof maxAgeMs === "number" ? maxAgeMs : maxAgeMs(data);
          value = { data, at: now(), expiresAt: now() + lifetime };
        }
        return data;
    }).finally(() => {
        clearTimeout(timer);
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
