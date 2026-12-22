const KEY = "snarkroute.workshop.start";
/** «last» — where the owner left off; otherwise the id of the section the Workshop always opens with. A link to a section wins over both. */
export function readStartSection(): string { try { return localStorage.getItem(KEY) || "last"; } catch { return "last"; } }
export function saveStartSection(id: string): boolean { try { if (id === "last") localStorage.removeItem(KEY); else localStorage.setItem(KEY, id); return true; } catch { return false; } }
