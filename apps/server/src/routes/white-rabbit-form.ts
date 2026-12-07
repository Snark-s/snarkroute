import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { snarkBrowser, type ReadResult } from "../services/snarkbrowser/service";

type Call = { id: string; form_url?: string };
type Reader = (url: string) => Promise<ReadResult>;
export type RabbitFormSnapshot = {
  version: 1; id: string; url: string; checked_at: string;
  state: "read" | "partial" | "unavailable"; final_url?: string;
  form?: ReadResult["form"]; pages?: ReadResult["formPages"];
  frames?: ReadResult["frames"]; note?: string;
  error?: { code: string; message: string }; untrusted: true;
};
const defaultRead: Reader = url => snarkBrowser().read({
  url, include: { text: false, links: false, form: true },
  formPages: true, expandDropdowns: true, timeoutMs: 40_000,
  client: "white-rabbit", tool: "snarkbrowser_form"
});
export function formUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4096) return;
  try { const u = new URL(value); if (["https:", "http:"].includes(u.protocol) && !u.username && !u.password) return value; } catch { /* not a URL */ }
}
export function snapshotFrom(result: ReadResult, call: Call): RabbitFormSnapshot {
  const hasFields = Boolean(result.form?.fields?.length || result.formPages?.some(p => p.form.fields.length) || result.frames?.some(f => f.form?.fields?.length));
  const hasNext = Boolean((result.formPages?.length ? result.formPages[result.formPages.length - 1].form : result.form)?.buttons?.some(b => b.role === "next" && !b.disabled));
  return {
    version: 1, id: call.id, url: call.form_url!, checked_at: new Date().toISOString(),
    state: !result.ok || !hasFields ? "unavailable" : result.formNote || hasNext || result.diagnostics.loadState !== "loaded" ? "partial" : "read",
    final_url: result.finalUrl,
    form: result.form, pages: result.formPages,
    frames: result.frames?.filter(f => f.form?.fields?.length).map(f => ({ url: f.url, title: f.title, form: f.form })),
    note: result.formNote, error: result.error ?? (!hasFields ? {code:"no_fields", message:"Поля формы не распознаны."} : undefined),
    untrusted: true
  };
}
export async function readRabbitForm(home: string, call: Call, reader: Reader = defaultRead, force = false): Promise<RabbitFormSnapshot | undefined> {
  const url = formUrl(call.form_url);
  if (!url || !/^[a-f0-9]{16}$/.test(call.id)) return;
  const dir = join(home, "form-cache"), file = join(dir, call.id + ".json");
  await mkdir(dir, { recursive: true });
  if (!force) {
    try {
      const cached = JSON.parse(await readFile(file, "utf8")) as RabbitFormSnapshot;
      if (cached.version === 1 && cached.id === call.id && cached.url === url && cached.state === "read" && Date.now() - Date.parse(cached.checked_at) < 24 * 3600_000) return cached;
    } catch { /* no cache */ }
  }
  let snap: RabbitFormSnapshot;
  try {
    snap = snapshotFrom(await reader(url), call);
  } catch (error) {
    snap = { version: 1, id: call.id, url, checked_at: new Date().toISOString(), state: "unavailable", error: { code: "read_failed", message: String(error).slice(0,500) }, untrusted: true };
  }
  const tmp = join(dir, call.id + "-" + randomUUID() + ".tmp");
  await writeFile(tmp, JSON.stringify(snap, null, 2), "utf8");
  await rename(tmp, file);
  return snap;
}
