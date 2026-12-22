import { useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from "react";

const PREFIX = "snarkroute.workshop.view.";
/** A filter or a search of one browser tab: survives leaving the section and a reload, never leaves this computer. */
export function useRemembered(key: string, initial: boolean): [boolean, Dispatch<SetStateAction<boolean>>];
export function useRemembered(key: string, initial: string): [string, Dispatch<SetStateAction<string>>];
export function useRemembered<T extends string | boolean>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => {
    try { const saved: unknown = JSON.parse(sessionStorage.getItem(PREFIX + key) ?? "null"); return typeof saved === typeof initial ? saved as T : initial; } catch { return initial; }
  });
  useEffect(() => {
    try { if (value === initial) sessionStorage.removeItem(PREFIX + key); else sessionStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* private browsing */ }
  }, [key, value, initial]);
  return [value, setValue];
}

const DETAILS = PREFIX + "open-details", LIMIT = 200;
/** Rows of lists and data notices open for one look; only the blocks of a section are worth remembering. */
const TRANSIENT = "li, article, .taskLine, .todayResult, .opsTask, .workshopDataNotice[role=status], .workshopDiscoveryNotice, dialog";
const title = (details: Element) => (details.querySelector(":scope > summary")?.textContent ?? "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 80);
/** «Система › Смотритель»: stable while the numbers in a title change. No key — not remembered. */
export function detailsKey(details: Element): string | undefined {
  if (details.closest(TRANSIENT)) return undefined;
  const parts: string[] = [];
  for (let node: Element | null = details; node; node = node.parentElement?.closest("details") ?? null) { const name = title(node); if (!name) return undefined; parts.unshift(name); }
  return [details.closest("[role=tabpanel]")?.id ?? "top", ...parts].join(" › ");
}

/** Native <details> of the whole page, without a line in any panel: they report toggles and are reopened when they appear. */
export function useRememberedDetails(root: RefObject<HTMLElement>) {
  useEffect(() => {
    const host = root.current;
    if (!host) return;
    let open = new Set<string>();
    try { const saved: unknown = JSON.parse(sessionStorage.getItem(DETAILS) ?? "[]"); if (Array.isArray(saved)) open = new Set(saved.filter((key): key is string => typeof key === "string")); } catch { /* private browsing */ }
    const restore = (node: Element) => { const key = detailsKey(node); if (key && open.has(key) && !(node as HTMLDetailsElement).open) (node as HTMLDetailsElement).open = true; };
    const toggled = (event: Event) => {
      const node = event.target as HTMLDetailsElement;
      // A block taken off the page is not a block the person closed.
      if (node.tagName !== "DETAILS" || !node.isConnected) return;
      const key = detailsKey(node);
      if (!key || open.has(key) === node.open) return;
      if (node.open) open.add(key); else open.delete(key);
      try { sessionStorage.setItem(DETAILS, JSON.stringify([...open].slice(-LIMIT))); } catch { /* private browsing */ }
    };
    host.querySelectorAll("details").forEach(restore);
    const watcher = new MutationObserver(changes => {
      for (const change of changes) for (const node of change.addedNodes) if (node instanceof Element) { if (node.tagName === "DETAILS") restore(node); node.querySelectorAll("details").forEach(restore); }
    });
    watcher.observe(host, { childList: true, subtree: true });
    host.addEventListener("toggle", toggled, true);
    return () => { watcher.disconnect(); host.removeEventListener("toggle", toggled, true); };
  }, [root]);
}
