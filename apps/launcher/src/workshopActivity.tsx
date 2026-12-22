import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { WorkshopResource, type DataSnapshot } from "./workshopResource";

export const WorkshopPanelActivity = createContext(true);

function subscribeVisibility(refresh: () => void) {
  document.addEventListener("visibilitychange", refresh);
  return () => document.removeEventListener("visibilitychange", refresh);
}

export function useWorkshopActive() {
  const panelActive = useContext(WorkshopPanelActivity);
  return useSyncExternalStore(subscribeVisibility, () => !document.hidden, () => false) && panelActive;
}

/** A folded block. Its content is created on the first opening, keeps its input afterwards and stops polling when folded again. */
export function Folded({ summary, className = "secretaryArchive", children }: { summary: ReactNode; className?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false), [used, setUsed] = useState(false), outer = useContext(WorkshopPanelActivity);
  return <details className={className} onToggle={event => { if (event.target !== event.currentTarget) return; setOpen(event.currentTarget.open); if (event.currentTarget.open) setUsed(true); }}>
    <summary>{summary}</summary>
    {used ? <WorkshopPanelActivity.Provider value={outer && open}>{children}</WorkshopPanelActivity.Provider> : null}
  </details>;
}

const cache = new Map<string, WorkshopResource<unknown>>();

function resourceFor<T>(key: string, load: (signal: AbortSignal) => Promise<T>, empty?: (value: T) => boolean) {
  let resource = cache.get(key);
  if (!resource) {
    if (cache.size >= 128) {
      for (const [id, entry] of cache) {
        if (!entry.active) { cache.delete(id); break; }
      }
    }
    resource = new WorkshopResource(load, empty) as WorkshopResource<unknown>;
    cache.set(key, resource);
  }
  return resource as WorkshopResource<T>;
}

type Options<T> = {
  enabled?: boolean;
  interval: number | ((data?: T) => number);
  changeEvent?: string;
  empty?: (data: T) => boolean;
};
const inactive: DataSnapshot<never> = { state: "idle" };

export function useWorkshopResource<T>(key: string, load: (signal: AbortSignal) => Promise<T>, { enabled = true, interval, changeEvent, empty }: Options<T>) {
  const active = useWorkshopActive() && enabled;
  const source = resourceFor(key, load, empty);
  const cadence = useRef(interval);
  cadence.current = interval;
  const subscribe = useCallback((notify: () => void) => {
    if (!active) return () => {};
    return source.subscribe(notify, value => typeof cadence.current === "number" ? cadence.current : cadence.current(value));
  }, [active, source]);
  const snapshot = useSyncExternalStore(subscribe, source.getSnapshot, () => inactive);
  useEffect(() => {
    if (!active) return;
    const refresh = () => source.invalidate();
    window.addEventListener("online", refresh);
    if (changeEvent) window.addEventListener(changeEvent, refresh);
    return () => {
      window.removeEventListener("online", refresh);
      if (changeEvent) window.removeEventListener(changeEvent, refresh);
    };
  }, [active, source, changeEvent]);
  const refresh = useCallback(() => source.invalidate(), [source]);
  return { ...(enabled ? snapshot : inactive), refresh };
}

/**
 * The only way a panel repeats a request: it stops in a hidden tab, a closed section and while disabled, never overlaps
 * itself, slows down after a failure (the job must throw) and starts anew when `scope` names another subject.
 * polling-inventory.test.ts refuses a timer of one's own.
 */
export function usePanelPolling(job: (signal: AbortSignal) => Promise<unknown>, interval: number, enabled = true, changeEvent?: string, scope = "") {
  const active = useWorkshopActive() && enabled;
  const run = useRef(job);
  run.current = job;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const tick = async () => {
      if (controller.signal.aborted || running) return;
      clearTimeout(timer);
      running = true;
      try { await run.current(controller.signal); failures = 0; }
      catch { failures++; }
      finally {
        running = false;
        if (!controller.signal.aborted && Number.isFinite(interval)) timer = setTimeout(tick, Math.min(300_000, interval * 2 ** Math.min(5, failures)));
      }
    };
    const refresh = () => void tick();
    refresh();
    window.addEventListener("online", refresh);
    if (changeEvent) window.addEventListener(changeEvent, refresh);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("online", refresh);
      if (changeEvent) window.removeEventListener(changeEvent, refresh);
    };
  }, [active, interval, changeEvent, scope]);
}
