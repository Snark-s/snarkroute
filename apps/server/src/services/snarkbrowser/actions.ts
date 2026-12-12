import { createHash } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { BrowserContext, Locator, Page } from "playwright-core";
import { z } from "zod";

const selector = z.string().min(1).max(500);
const target = { selector };
export const stepsSchema = z.array(z.discriminatedUnion("action", [
  z.object({ action: z.literal("navigate"), url: z.string().url().max(4096) }).strict(),
  z.object({ action: z.literal("wait"), ...target }).strict(),
  z.object({ action: z.literal("click"), ...target, submits: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("fill"), ...target, value: z.string().max(8000) }).strict(),
  z.object({ action: z.literal("select"), ...target, label: z.string().max(500) }).strict(),
  z.object({ action: z.literal("check"), ...target, checked: z.boolean() }).strict(),
  z.object({ action: z.literal("upload"), ...target, file: z.string().min(1).max(500), submits: z.literal(true) }).strict(),
])).min(1).max(40);
export const browserEffectSchema = z.object({
  url: z.string().url().max(4096), method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  selector, recipient: z.string().min(1).max(320).optional(),
  file: z.object({ path: z.string().min(1).max(500), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
}).strict();
export const browserCheckSchema = z.object({
  type: z.literal("browser_read"), url: z.string().url().max(4096), session: z.string().uuid().optional(),
  selector: z.string().min(1).max(500).optional(), text: z.string().trim().min(1).max(2000),
}).strict();
export type BrowserEffect = z.infer<typeof browserEffectSchema>;
export type Step = z.infer<typeof stepsSchema>[number];
export type Storage = Awaited<ReturnType<BrowserContext["storageState"]>>;
export type DraftScope = { values: string[]; forms: string[] };

export class BrowserBoundaryError extends Error {
  constructor(readonly code: "blocked_by_policy" | "protected_category" | "submit_required" | "task_required" | "effect_required" | "unknown_outcome" | "session_expired" | "session_corrupt" | "session_write_failed" | "external_barrier" | "account_busy" | "rate_limit" | "actions_stopped" | "owner_controlled" | "tab_lost" | "tab_busy" | "tab_limit" | "private_tab", message: string) {
    super(message);
  }
}

export function draftRequestAllowed(method: string, url: string, scope: DraftScope): boolean {
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) return false;
  try {
    const candidate = new URL(url);
    if (scope.forms.some(form => {
      const action = new URL(form);
      return candidate.origin === action.origin && candidate.pathname === action.pathname;
    })) return false;
    if (!scope.values.length) return true;
    // After entering data, queries are ambiguous even when the page encodes/transforms the values.
    if (candidate.search) return false;
    let decoded = candidate.href;
    for (let depth = 0; depth < 4; depth++) {
      if (scope.values.some(value => value && decoded.includes(value))) return false;
      const next = decodeURIComponent(decoded);
      if (next === decoded) return true;
      decoded = next;
    }
    return false;
  } catch { return false; }
}

export function effectRequestMatches(target: Pick<BrowserEffect, "url" | "method">, url: string, method: string): boolean {
  try {
    const expected = new URL(target.url), actual = new URL(url);
    return ["https:", "http:"].includes(expected.protocol) && !expected.username && !expected.password && !expected.hash
      && expected.href === actual.href && target.method === method;
  } catch { return false; }
}

export function siteStorage(state: Storage, host: string): Storage {
  return {
    cookies: state.cookies.filter(cookie => {
      const domain = cookie.domain.toLowerCase().replace(/^\./, "");
      return cookie.secure && (cookie.expires < 0 || cookie.expires > Date.now() / 1000)
        && (domain === host || (cookie.domain.startsWith(".") && host.endsWith("." + domain)));
    }).map(cookie => ({ ...cookie, domain: host })),
    origins: state.origins.filter(item => item.origin === `https://${host}`)
      .map(({ origin, localStorage }) => ({ origin, localStorage })),
  };
}

export async function describeTarget(page: Page, step: Extract<Step, { selector: string }>, timeout: number) {
  // Only CSS in the main frame. Playwright's selector engines and frame chaining are not exposed.
  if (/>>|[\u0000-\u001f]/.test(step.selector)) throw new BrowserBoundaryError("blocked_by_policy", "Требуется CSS-селектор в основной вкладке.");
  const locator = page.locator("css=" + step.selector);
  await locator.waitFor({ state: "visible", timeout });
  const description = await locator.evaluate(element => {
    const control = (element.closest("label") as HTMLLabelElement | null)?.control;
    const field = (control ?? element) as HTMLInputElement;
    const form = field.form ?? element.closest("form");
    const role = element.getAttribute("role") ?? "";
    const label = [element.getAttribute("aria-label"), element.getAttribute("title"), element.getAttribute("placeholder"),
      ...(Array.from(field.labels ?? []).map(item => item.textContent)), element.textContent].filter(Boolean).join(" ").trim().slice(0, 300);
    const href = element.closest("a[href]")?.getAttribute("href") ?? "";
    const formAction = element.getAttribute("formaction") ?? form?.getAttribute("action") ?? (form ? document.URL : "");
    return { tag: field.tagName.toLowerCase(), role, type: field.getAttribute("type") ?? "", name: field.name ?? "",
      id: field.id, label, href, formAction, autocomplete: field.getAttribute("autocomplete") ?? "",
      protectedFields: [...(form?.querySelectorAll("input,textarea,select") ?? [])].filter(input => input.getAttribute("type") !== "hidden").map(input =>
        [input.getAttribute("type"), input.getAttribute("name"), input.getAttribute("autocomplete"), input.getAttribute("aria-label")].join(" ")),
      unacceptedLegal: Boolean(form?.querySelector("input[type=checkbox][required]:not(:checked)")),
    };
  }, undefined, { timeout });
  return { locator, description };
}

const uploadTypes: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", pdf: "application/pdf", txt: "text/plain", csv: "text/csv", mp4: "video/mp4", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
export async function readUpload(workdir: string | undefined, file: string, declared: NonNullable<BrowserEffect["file"]>) {
  if (!workdir || isAbsolute(file) || file.includes(":") || file.split(/[\\/]/).includes("..") || file !== declared.path) {
    throw new BrowserBoundaryError("blocked_by_policy", "Файл должен совпадать с объявленным путём внутри рабочей папки задачи.");
  }
  const root = await realpath(workdir);
  const path = await realpath(resolve(root, file));
  const child = relative(root, path);
  const mimeType = uploadTypes[basename(file).split(".").at(-1)?.toLowerCase() ?? ""];
  if (!child || child === ".." || child.startsWith(".." + sep) || isAbsolute(child) || !mimeType) throw new BrowserBoundaryError("blocked_by_policy", "Путь или тип вложения запрещён.");
  const handle = await open(path, "r");
  try {
    const maxBytes = 20 * 1024 * 1024;
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes || stat.nlink !== 1) throw new BrowserBoundaryError("blocked_by_policy", "Загрузка требует обычный файл до 20 МБ без дополнительных ссылок.");
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const contents = buffer.subarray(0, bytesRead);
    if (bytesRead !== stat.size || createHash("sha256").update(contents).digest("hex") !== declared.sha256) throw new BrowserBoundaryError("blocked_by_policy", "Хэш вложения не совпал с объявленным эффектом.");
    return { name: basename(file), mimeType, buffer: contents };
  } finally { await handle.close(); }
}

export async function runStep(page: Page, step: Step, locator: Locator | undefined, timeout: number, file?: Awaited<ReturnType<typeof readUpload>>) {
  if (step.action === "navigate") return page.goto(step.url, { waitUntil: "domcontentloaded", timeout });
  if (!locator) throw new BrowserBoundaryError("blocked_by_policy", "Цель действия недоступна.");
  if ((step.action === "click" && !step.submits || step.action === "check" && step.checked) &&
      await locator.evaluate(element => element instanceof HTMLInputElement && element.type === "radio", undefined, { timeout })) {
    // Custom radio indicators can cover the native input. Keyboard activation
    // uses normal input/change events without forcing a click through the overlay.
    if (!await locator.isChecked({ timeout })) await locator.press("Space", { timeout });
    if (!await locator.isChecked({ timeout })) throw new BrowserBoundaryError("blocked_by_policy", "Радиокнопка осталась невыбранной после ввода.");
    return;
  }
  switch (step.action) {
    case "wait": return;
    case "click": return locator.click({ timeout });
    case "fill": return locator.fill(step.value, { timeout });
    case "select": await locator.selectOption({ label: step.label }, { timeout }); return;
    case "check": return locator.setChecked(step.checked, { timeout });
    case "upload": if (file) return locator.setInputFiles(file, { timeout });
  }
}
