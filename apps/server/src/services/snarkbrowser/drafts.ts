import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { z } from "zod";
import { atomicWrite, protectedData } from "./sessions";
import { readBrowserPolicy } from "../snarkbridge-policy";

const fieldSchema = z.object({
  form: z.number().int().min(0).max(1000),
  name: z.string().max(500), id: z.string().max(500),
  kind: z.enum(["text", "email", "tel", "url", "number", "search", "date", "time", "textarea", "radio", "select-one"]),
  option: z.string().max(8000).optional(), value: z.string().max(8000)
}).strict();
const draftSchema = z.object({ version: z.literal(1), url: z.string().url().max(4096), at: z.string(), fields: z.array(fieldSchema).max(150) }).strict();
type Field = z.infer<typeof fieldSchema>;
type Draft = z.infer<typeof draftSchema>;
const RETENTION = 7 * 24 * 60 * 60 * 1000;
type DraftStage = "page" | "policy" | "extract" | "validate" | "mkdir" | "acl" | "encrypt" | "write" | "read" | "decrypt";
const stageMessage: Record<DraftStage, string> = {
  page: "Для черновика нужна точная открытая HTTP-страница без параметров и фрагмента.",
  policy: "Не удалось загрузить правила исключения защищённых полей.",
  extract: "Chromium не вернул поля открытой формы.",
  validate: "Черновик превышает лимиты или содержит неподдерживаемые поля.",
  mkdir: "Сервер не смог создать каталог form-drafts.",
  acl: "Windows не смогла установить или подтвердить ACL каталога form-drafts.",
  encrypt: "Windows DPAPI не смогла зашифровать черновик для учётной записи сервера.",
  write: "Сервер не смог записать зашифрованный черновик.",
  read: "Сервер не смог прочитать сохранённый файл черновика.",
  decrypt: "Windows DPAPI не смогла открыть черновик для учётной записи сервера.",
};
export class DraftError extends Error {
  constructor(readonly stage: DraftStage, readonly code?: string) {
    super(stageMessage[stage] + (code ? ` (${code})` : ""));
  }
}
async function draftStage<T>(stage: DraftStage, operation: () => T | Promise<T>) {
  try { return await operation(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    throw new DraftError(stage, typeof code === "string" && /^[A-Z0-9_]{1,25}$/.test(code) ? code : undefined);
  }
}

export function draftPageKey(pageUrl: string) {
  const url = new URL(pageUrl);
  // No query / fragment based forms: URL parameters can carry tokens or distinguish records.
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return undefined;
  return url.href;
}

/** Only ordinary, identifiable, visible form controls. Never save a whole DOM, hidden fields,
 * checkboxes (including consent), password/OTP/payment fields, cookies or private tabs. */
export async function formDraft(page: Page, restore?: Field[]) {
  const policy = await draftStage("policy", () => readBrowserPolicy());
  return draftStage("extract", () => page.evaluate(({ privatePattern, protectedPattern, restore }) => {
    const privateRe = new RegExp(privatePattern, "i"), protectedRe = new RegExp(protectedPattern, "i");
    const extra = /password|passcode|passwd|one.time|otp|secret|token|cvv|cvc|credit.card|card.number|cc-|security.code|pin.code|consent|agree.?(?:ment|privacy)|парол|пин.код|код подтверждения|плат[её]ж|согласи/i;
    const forms = Array.from(document.forms);
    const entries: Array<{ field: { form: number; name: string; id: string; kind: string; option?: string; value: string }; element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement }> = [];
    let limited = 0;
    for (const [formIndex, form] of forms.entries()) {
      if (formIndex > 1000) break;
      for (const node of Array.from(form.elements)) {
        if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement)) continue;
        const kind = node instanceof HTMLTextAreaElement ? "textarea" : node.type;
        if (!["text","email","tel","url","number","search","date","time","textarea","radio","select-one"].includes(kind) ||
            node.disabled || ("readOnly" in node && node.readOnly) || !node.getClientRects().length ||
            getComputedStyle(node).visibility !== "visible" || (!node.name && !node.id)) continue;
        const identity = [node.name, node.id, node.autocomplete, node.getAttribute("aria-label"),
          node.getAttribute("placeholder"), node.closest("fieldset")?.querySelector("legend")?.textContent,
          ...Array.from(node.labels ?? [], l => l.textContent)].join(" ");
        if (privateRe.test(identity) || protectedRe.test(identity) || extra.test(identity)) continue;
        if (node.name.length > 500 || node.id.length > 500 || node.value.length > 8000 || entries.length >= 150) {
          limited++;
          continue;
        }
        const field = { form: formIndex, name: node.name, id: node.id, kind,
          ...(kind === "radio" ? { option: node.value, value: (node as HTMLInputElement).checked ? "1" : "0" } : { value: node.value }) };
        entries.push({ field, element: node });
      }
    }
    if (!restore) return { fields: entries.map(e => e.field), restored: 0, limited };
    let restored = 0;
    for (const old of restore) {
      const matches = entries.filter(({ field }) => field.form === old.form && field.name === old.name &&
        field.id === old.id && field.kind === old.kind && field.option === old.option);
      if (matches.length !== 1) continue;
      const { element, field } = matches[0];
      if (field.kind === "radio") {
        (element as HTMLInputElement).checked = old.value === "1";
      } else {
        if (element instanceof HTMLSelectElement && !Array.from(element.options).some(o => o.value === old.value)) continue;
        const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype :
          element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, old.value);
      }
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      restored++;
    }
    return { fields: [], restored, limited };
  }, { privatePattern: policy.privateFieldPattern.source, protectedPattern: policy.protectedPattern.source, restore }));
}

export class DraftStore {
  readonly directory: string;
  private prepared?: Promise<unknown>;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(dataDir: string) { this.directory = join(dataDir, "form-drafts"); }
  private prepare() {
    this.prepared ??= (async () => {
      await draftStage("mkdir", () => mkdir(this.directory, { recursive: true }));
      await draftStage("acl", () => protectedData("Acl", Buffer.from(this.directory, "utf8")));
    })().catch(error => { this.prepared = undefined; throw error; });
    return this.prepared;
  }
  private serialize<T>(fn: () => Promise<T>) {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
  private prefix(url: string) { return createHash("sha256").update(url).digest("hex"); }
  private file(url: string, tabId: string) {
    if (!/^[a-f0-9-]{36}$/.test(tabId)) throw new Error("Некорректный ID черновика.");
    return join(this.directory, this.prefix(url) + "-" + tabId + ".bin");
  }
  async save(url: string, tabId: string, raw: unknown, replace = false) {
    const draft = await draftStage("validate", () => draftSchema.parse({ version: 1, url, at: new Date().toISOString(), fields: raw }));
    const { fields } = draft;
    if (!fields.length || !replace && !fields.some(f => f.kind === "radio" ? f.value === "1" : f.value.trim())) return;
    return this.serialize(async () => {
      await this.prepare();
      const clear = Buffer.from(JSON.stringify(draft));
      if (clear.length > 256_000) { clear.fill(0); throw new DraftError("validate"); }
      try {
        const cipher = await draftStage("encrypt", () => protectedData("Protect", clear));
        await draftStage("write", () => atomicWrite(this.file(url, tabId), cipher));
      }
      finally { clear.fill(0); }
      await this.prune();
      return { at: draft.at, count: fields.length };
    });
  }
  private async candidates(url?: string) {
    const names = await draftStage("read", () => readdir(this.directory).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    }));
    const matches = names.filter(n => /^[a-f0-9]{64}-[a-f0-9-]{36}\.bin$/.test(n) && (!url || n.startsWith(this.prefix(url) + "-")));
    const files = await Promise.all(matches.map(async name => ({ name, mtime: (await stat(join(this.directory, name)).catch(() => undefined))?.mtimeMs ?? 0 })));
    return files.sort((a,b) => b.mtime - a.mtime);
  }
  private async prune() {
    const files = await this.candidates();
    await Promise.all(files.filter((f,i) => Date.now() - f.mtime > RETENTION || i >= 50).map(f => rm(join(this.directory, f.name), { force: true }).catch(() => undefined)));
  }
  async available(url: string) {
    return (await this.candidates(url)).some(file => Date.now() - file.mtime <= RETENTION);
  }
  async latest(url: string) {
    return this.serialize(async () => {
      await this.prepare();
      await this.prune();
      for (const file of await this.candidates(url)) {
        const encrypted = await draftStage("read", () => readFile(join(this.directory, file.name)));
        const clear = await draftStage("decrypt", () => protectedData("Unprotect", encrypted));
        try {
          const draft = await draftStage("validate", () => draftSchema.parse(JSON.parse(clear.toString("utf8"))));
          if (draft.url !== url || Date.now() - Date.parse(draft.at) > RETENTION) continue;
          return draft;
        } finally { clear.fill(0); }
      }
    });
  }
  forget(url: string, tabId: string) {
    return this.serialize(async () => { await rm(this.file(url, tabId), { force: true }); });
  }
}
