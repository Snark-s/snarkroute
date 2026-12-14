import { useEffect, useState } from "react";
import { projectAttention, readDeferrals, type AttentionRow, type Sources } from "./attention";

const key = "snarkroute:workshop:deferred:v1";
function load() {
  try { return readDeferrals(localStorage.getItem(key), Date.now()); } catch { return {}; }
}

export function useAttention(data: Sources) {
  const [saved, setSaved] = useState(load);
  const [localOnly, setLocalOnly] = useState(false);
  const [, tick] = useState(0);
  const view = projectAttention(data, saved, Date.now());
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (!event.key || event.key === key) setSaved(load());
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  useEffect(() => {
    if (!view.wakeAt) return;
    const timer = window.setTimeout(() => tick(n => n + 1), Math.max(1, view.wakeAt - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [view.wakeAt]);
  function defer(rows: AttentionRow[], duration: number) {
    const next = localOnly ? { ...saved } : load();
    for (const r of rows) if (r.canDefer) {
      if (duration) next[r.version] = Date.now() + duration;
      else delete next[r.version];
    }
    setSaved(next);
    try { localStorage.setItem(key, JSON.stringify(next)); setLocalOnly(false); }
    catch { setLocalOnly(true); }
  }
  return { ...view, localOnly, defer };
}
