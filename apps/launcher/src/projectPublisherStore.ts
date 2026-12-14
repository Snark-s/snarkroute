import { useWorkshopActive } from "./workshopActivity";
import { useSyncExternalStore } from "react";
import { changeProjectPublisher, readProjectPublisherStatus, waitForProjectPublisherHealth, type ProjectPublisherStatus } from "./projectPublisherClient";

type Snapshot = { stale: boolean; status?: ProjectPublisherStatus; action: "start" | "stop" | ""; error: string };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** One launch, poller and error state shared by the tile and the top bar. */
export function createProjectPublisherStore(base: string, {
  read = readProjectPublisherStatus,
  change = changeProjectPublisher,
  waitHealthy = waitForProjectPublisherHealth,
  open = (url: string) => { if (!window.open(url, "project-publisher")) window.location.assign(url); }
} = {}) {
  let snapshot: Snapshot = { stale: false, action: "", error: "" };
  let actionError = "";
  let actionRevision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refreshing = false;
  const listeners = new Set<() => void>();
  const publish = (next: Partial<Snapshot>) => {
    snapshot = { ...snapshot, ...next };
    listeners.forEach(listener => listener());
  };

  const schedule = () => {
    clearTimeout(timer);
    if (!listeners.size || snapshot.action || refreshing) return;
    const operation = snapshot.status?.operation?.state;
    const transitioning = !snapshot.stale && (operation === "starting" || operation === "stopping");
    timer = setTimeout(() => void refresh(), transitioning ? 2000 : 60_000);
  };

  const refresh = async () => {
    if (snapshot.action || refreshing) return;
    const revision = actionRevision;
    refreshing = true;
    try {
      const status = await read(base);
      // A poll begun before a click must not overwrite the action's result.
      if (revision === actionRevision) publish({ status, stale: false, error: actionError || (status.operation?.state === "error" ? status.operation.error || "Ошибка Project Publisher" : "") });
    } catch (error) {
      if (revision === actionRevision) publish({ stale: true, error: actionError || message(error) });
    } finally { refreshing = false; schedule(); }
  };

  const perform = async (action: "start" | "stop") => {
    if (snapshot.action) return;
    clearTimeout(timer);
    actionRevision++;
    actionError = "";
    publish({ action, error: "" });
    try {
      let status: ProjectPublisherStatus;
      if (action === "start") {
        status = await read(base);
        if (status.external) throw new Error("Порт Project Publisher занят процессом вне Мастерской");
        if (!status.running || !status.healthy) status = await change(base, "start");
        status = await waitHealthy(base, status);
        publish({ status, stale: false });
        open(status.url);
      } else {
        status = await change(base, "stop");
        publish({ status, stale: false });
      }
    } catch (error) {
      actionError = message(error);
      publish({ error: actionError });
    } finally { publish({ action: "" }); schedule(); }
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (listeners.size === 1) {
        void refresh();
        if (typeof window !== "undefined") window.addEventListener("online", refresh);
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          clearTimeout(timer);
          if (typeof window !== "undefined") window.removeEventListener("online", refresh);
        }
      };
    },
    refresh,
    start: () => perform("start"),
    stop: () => perform("stop")
  };
}

const publisher = createProjectPublisherStore(`http://127.0.0.1:${import.meta.env.VITE_LAUNCHER_CONTROL_PORT || 5176}`);
const inactiveSubscribe = () => () => {};
export function useProjectPublisher() {
  const active = useWorkshopActive();
  return { ...useSyncExternalStore(active ? publisher.subscribe : inactiveSubscribe, publisher.getSnapshot, publisher.getSnapshot), start: publisher.start, stop: publisher.stop };
}
