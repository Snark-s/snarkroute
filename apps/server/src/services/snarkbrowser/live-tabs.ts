import { createHash, randomUUID } from "node:crypto";
import type { BrowserContext, Page, Request, Route } from "playwright-core";
import { z } from "zod";
import { BrowserBoundaryError, draftRequestAllowed, type DraftScope } from "./actions";
import { checkUrl, resolveDestination, type GuardPolicy, type Resolver } from "./net-guard";
import { readBrowserPolicy } from "../snarkbridge-policy";
import { DraftError, DraftStore, draftPageKey, formDraft } from "./drafts";

export const browserModes = z.enum(["background", "shared"]);
export const liveTabId = z.string().uuid();
export const viewport = { width: 1280, height: 900 };
export const liveControlSchema = z.enum(["take", "private", "release", "close"]);
const point = { x: z.number().min(0).max(viewport.width - 1), y: z.number().min(0).max(viewport.height - 1) };
const button = z.enum(["left", "right", "middle"]);
const delta = z.number().min(-3000).max(3000);
export const liveInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("move"), ...point }).strict(),
  z.object({ type: z.enum(["down", "up", "double"]), ...point, button, count: z.union([z.literal(1), z.literal(2)]).optional() }).strict(),
  z.object({ type: z.literal("wheel"), ...point, dx: delta, dy: delta }).strict(),
  z.object({ type: z.literal("key"), key: z.string().min(1).max(40), phase: z.enum(["down", "up", "press"]) }).strict(),
  z.object({ type: z.literal("text"), text: z.string().min(1).max(8000) }).strict(),
  z.object({ type: z.literal("copy") }).strict(),
  z.object({ type: z.literal("reset") }).strict(),
  z.object({ type: z.enum(["saveDraft", "restoreDraft", "extend"]) }).strict(),
  z.object({ type: z.literal("navigate"), url: z.string().url().max(4096) }).strict(),
  z.object({ type: z.enum(["back", "forward", "reload"]) }).strict(),
  z.object({ type: z.literal("confirm"), requestId: liveTabId, send: z.boolean() }).strict(),
]);
export type OwnerInput = z.infer<typeof liveInputSchema> & { revision: number };
type Control = z.infer<typeof liveControlSchema>;
type Limits = { maxTabs: number; idleMs: number; lifetimeMs: number };
type Binding = { agent: string; client: string; task: string };
type Pending = { id: string; method: string; url: string; document: string; resolve: (send: boolean) => void };
type Outcome = {
  url: string; method: string; state: "sending" | "responded" | "accepted" | "rejected" | "unknown";
  status?: number; detail?: string; redirectOrigin?: string;
};

function corsUnsafeHeaders(headers: Record<string, string>) {
  return Object.entries(headers).filter(([name, value]) => {
    if (/^(?:sec-|proxy-)|^(?:accept-encoding|connection|content-length|cookie|dnt|host|origin|referer|user-agent)$/.test(name)) return false;
    if (value.length > 128) return true;
    if (/^(accept-language|content-language)$/.test(name)) return /[^0-9A-Za-z *,.;=\-]/.test(value);
    if (/[\u0000-\u0008\u000a-\u001f\u007f"():<>?@[\]{}\\]/.test(value)) return true;
    if (name === "accept") return false;
    if (name === "range") return !/^bytes=\d+-\d*$/.test(value);
    return name !== "content-type" || !["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"]
      .includes(value.split(";")[0].trim().toLowerCase());
  }).map(([name]) => name).sort();
}

function corsAllows(headers: Record<string, string>, origin: string, credentialed: boolean) {
  const allowed = headers["access-control-allow-origin"];
  return credentialed ? allowed === origin && headers["access-control-allow-credentials"] === "true" : allowed === origin || allowed === "*";
}

export function safeLiveUrl(value: string) {
  try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) ? url.origin + url.pathname : ""; }
  catch { return ""; }
}

export function rejectLiveRequest(route: Route) {
  // A failed top-level navigation can replace the live DOM with Chromium's error page.
  // An empty 204 for a blocked navigation retains the current document and its draft.
  const rejected = route.request().isNavigationRequest()
    ? route.fulfill({ status: 204 })
    : route.abort("blockedbyclient");
  return rejected.catch(() => undefined);
}

export class LiveTab {
  readonly id = randomUUID();
  readonly origin: string;
  readonly createdAt = Date.now();
  readonly draft: DraftScope = { values: [], forms: [] };
  context?: BrowserContext;
  page?: Page;
  closeReason?: string;
  controller: "agent" | "owner" = "agent";
  busy = true;
  requestControl?: "take" | "private";
  privateInput = false;
  ownerEdited = false;
  revision = 0;
  lastActive = this.createdAt;
  loading = true;
  action?: string;
  cursor?: { x: number; y: number };
  manualOutcome?: Outcome;
  private blockedManualRequest?: { url: string; method: string; reason: string };
  private pending?: Pending;
  private manualRequest?: Request;
  private ownerGestureAt = 0;
  private ownerFormGestureAt = 0;
  private explicitNavigation?: string;
  private ownerQueue: Promise<unknown> = Promise.resolve();
  private queuedInputs = 0;
  private releasing = false;
  private pressedButtons = new Set<z.infer<typeof button>>();
  private pressedKeys = new Set<string>();
  private lastFrameAt = 0;
  private frame?: Buffer;
  private capture?: Promise<Buffer | undefined>;
  private timer?: NodeJS.Timeout;
  private draftTimer?: NodeJS.Timeout;
  private draftWrite: Promise<unknown> = Promise.resolve();
  private draftSaved?: { at: string; count: number };
  private draftError?: string;
  private draftAvailable = false;
  private draftRevision = 0;
  private writtenRevision = 0;
  private ownerExtended = false;
  private savedUrl?: string;
  private savedDigest?: string;

  constructor(readonly binding: Binding, readonly initialUrl: string, private readonly limits: Limits,
    private readonly guard: GuardPolicy, private readonly blockMedia: boolean, private readonly onClose: (tab: LiveTab) => void,
    private readonly draftStore?: DraftStore, private readonly resolver?: Resolver, private readonly reserveManual?: (host: string) => Promise<boolean>) {
    this.origin = new URL(initialUrl).origin;
    this.touch();
  }

  private get ownerExtension() { return Math.min(this.limits.idleMs, 600_000); }
  get expiresAt() {
    const lifetime = this.limits.lifetimeMs + (this.ownerExtended ? this.ownerExtension : 0);
    return Math.min(this.createdAt + lifetime, this.lastActive + this.limits.idleMs);
  }

  info(owner = false) {
    const url = this.page?.url() ?? this.initialUrl;
    const pending = owner && this.pending;
    return {
      id: this.id, mode: "shared" as const, url: owner || !this.privateInput ? safeLiveUrl(url) : "",
      controller: this.controller, pendingControl: Boolean(this.requestControl), revision: this.revision,
      busy: this.busy, loading: this.loading, action: this.action, privateInput: this.privateInput,
      viewport, cursor: owner ? this.cursor : undefined, expiresAt: new Date(this.expiresAt).toISOString(),
      hardExpiresAt: owner ? new Date(this.createdAt + this.limits.lifetimeMs + this.ownerExtension).toISOString() : undefined,
      closed: this.closeReason,
      pendingSubmit: pending ? { id: pending.id, method: pending.method, url: pending.url } : undefined,
      manualOutcome: owner ? this.manualOutcome : undefined,
      blockedManualRequest: owner ? this.blockedManualRequest : undefined,
      draftSaved: owner && !this.privateInput && this.savedUrl === draftPageKey(url) ? this.draftSaved : undefined,
      draftError: owner && !this.privateInput ? this.draftError : undefined,
      draftDirty: owner && !this.privateInput && this.draftRevision !== this.writtenRevision,
      draftAvailable: owner && !this.privateInput && this.draftAvailable,
    };
  }

  touch() {
    if (this.closeReason) return;
    this.lastActive = Date.now();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.close("Срок жизни или время бездействия вкладки истекли."); }, Math.max(1, this.expiresAt - Date.now()));
    this.timer.unref();
  }

  async attachContext(context: BrowserContext) {
    this.context = context;
    if (this.closeReason) {
      await context.close().catch(() => undefined);
      throw new BrowserBoundaryError("tab_lost", this.closeReason);
    }
    if (this.draftStore) {
      const changed = "__snarkbrowserDraftChanged";
      await context.exposeBinding(changed, ({ page, frame }) => {
        if (page === this.page && frame === page.mainFrame() && !this.privateInput && !this.closeReason) this.markDraftChanged();
      });
      await context.addInitScript(name => {
        if (window !== window.top) return;
        const notify = (window as unknown as Record<string, () => Promise<unknown>>)[name];
        for (const event of ["input", "change"]) document.addEventListener(event, e => {
          if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) {
            void notify().catch(() => undefined);
          }
        }, true);
      }, changed);
    }
    await context.route("**/*", this.routeOwner);
  }

  attachPage(page: Page) {
    this.page = page;
    page.setDefaultTimeout(3000);
    page.on("close", () => { void this.close("Вкладка Chromium закрылась.", true); });
    page.on("crash", () => { void this.close("Вкладка потеряна из-за сбоя Chromium.", true); });
    page.on("requestfailed", request => {
      if (request !== this.manualRequest || !this.manualOutcome) return;
      const net = request.failure()?.errorText.match(/^net::ERR_[A-Z0-9_]{1,80}$/)?.[0];
      if (this.manualOutcome.state === "sending" || this.manualOutcome.state === "responded") {
        this.manualOutcome = { ...this.manualOutcome, state: "unknown", detail: `Chromium не получил ответ${net ? " (" + net + ")" : ""}.` };
      }
    });
    page.on("framenavigated", frame => {
      if (frame !== page.mainFrame()) return;
      this.frame = undefined;
      this.draftAvailable = false;
      void this.checkDraftAvailable();
    });
  }

  matches(binding: Binding) {
    return this.binding.agent === binding.agent && this.binding.client === binding.client && this.binding.task === binding.task;
  }

  requireAgent() {
    if (this.closeReason) throw new BrowserBoundaryError("tab_lost", this.closeReason);
    if (this.controller === "owner" || this.requestControl || this.releasing) throw new BrowserBoundaryError("owner_controlled", "Управление у владельца или переходит к нему.");
  }

  enterAgent() {
    this.requireAgent();
    if (this.busy) throw new BrowserBoundaryError("tab_busy", "Дождитесь завершения текущего вызова этой вкладки.");
    this.busy = true;
    this.touch();
  }

  finishAgent() {
    this.busy = false;
    this.loading = false;
    this.action = undefined;
    if (this.requestControl) this.takeControl(this.requestControl);
    this.scheduleDraft();
    this.touch();
  }

  private takeControl(control: "take" | "private") {
    if (this.controller !== "owner") this.revision++;
    if (control === "private") {
      this.privateInput = true;
      clearTimeout(this.draftTimer);
      void this.draftWrite.then(() => {
        if (this.savedUrl) return this.draftStore?.forget(this.savedUrl, this.id);
      }).catch(() => undefined);
      this.draftSaved = undefined;
    }
    this.controller = "owner";
    this.requestControl = undefined;
    if (control !== "private") {
      this.scheduleDraft();
      void this.checkDraftAvailable();
    }
  }

  async control(control: Control) {
    if (control === "close") await this.close("Вкладка закрыта.");
    else if (control === "release") {
      if (this.privateInput || this.requestControl === "private") throw new BrowserBoundaryError("private_tab", "Приватная вкладка доступна только владельцу до закрытия.");
      if (this.busy) this.requestControl = undefined;
      else if (this.controller === "owner" && !this.releasing) {
        this.releasing = true;
        this.revision++;
        this.pending?.resolve(false);
        try {
          await this.ownerQueue;
          await this.resetInput();
          clearTimeout(this.draftTimer);
          await this.flushDraft();
          if (this.privateInput || this.manualOutcome?.state === "sending") throw new BrowserBoundaryError("tab_busy", "Дождитесь завершения ручной операции.");
          this.controller = "agent";
        } finally { this.releasing = false; }
      }
    } else if (this.busy) this.requestControl = this.requestControl === "private" ? "private" : control;
    else this.takeControl(control);
    this.touch();
    return this.info(true);
  }

  private scheduleDraft() {
    if (!this.draftStore || this.privateInput || this.closeReason || this.draftRevision === this.writtenRevision) return;
    clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => { void this.flushDraft(); }, 1800);
    this.draftTimer.unref();
  }

  markDraftChanged() {
    this.draftRevision++;
    this.scheduleDraft();
  }

  private async checkDraftAvailable() {
    const url = this.page && draftPageKey(this.page.url());
    if (!url || !this.draftStore || this.privateInput) return;
    try {
      const exists = await this.draftStore.available(url);
      if (!this.privateInput && this.page && draftPageKey(this.page.url()) === url) this.draftAvailable = exists;
    } catch (error) { this.draftError = error instanceof DraftError ? error.message : "Не удалось проверить сохранённые черновики."; }
  }

  async flushDraft(explicit = false) {
    if (!this.draftStore || this.privateInput || !this.page || this.page.isClosed()) return;
    const page = this.page, store = this.draftStore;
    const write = this.draftWrite.then(async () => {
      try {
        if (this.privateInput || page.isClosed()) return;
        const revision = this.draftRevision;
        if (!explicit && revision === this.writtenRevision) return;
        const url = draftPageKey(page.url());
        if (!url) throw new DraftError("page");
        const { fields, limited } = await formDraft(page);
        const limitNotice = limited ? `Поля сверх ограничений черновика пропущены (${limited}).` : undefined;
        if (this.privateInput || page.url() !== url) return;
        const digest = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
        if (url === this.savedUrl && digest === this.savedDigest) {
          this.writtenRevision = revision;
          this.draftError = limitNotice;
          return;
        }
        const saved = await store.save(url, this.id, fields, url === this.savedUrl);
        if (this.privateInput) { await store.forget(url, this.id); return; }
        this.writtenRevision = revision;
        this.draftError = limitNotice ?? (saved ? undefined : explicit ? "Нет заполненных полей, которые можно сохранить." : undefined);
        if (saved) {
          this.savedUrl = url;
          this.savedDigest = digest;
          this.draftSaved = saved;
          this.draftAvailable = true;
        }
      } catch (error) {
        this.draftError = error instanceof DraftError ? error.message : "Не удалось завершить сохранение черновика.";
      }
    });
    this.draftWrite = write.catch(() => undefined);
    await write;
  }

  private async restoreDraft() {
    if (!this.draftStore || this.privateInput || !this.page || this.pending || this.manualOutcome) throw new BrowserBoundaryError("blocked_by_policy", "Восстановление недоступно для этой вкладки.");
    const page = this.page, url = draftPageKey(page.url());
    if (!url) throw new BrowserBoundaryError("blocked_by_policy", "Черновик восстанавливается только на точной странице без параметров.");
    const saved = await this.draftStore.latest(url).catch(error => {
      throw new BrowserBoundaryError("session_corrupt", error instanceof DraftError ? error.message : "Не удалось прочитать черновик.");
    });
    if (!saved) { this.draftError = "Сохранённого черновика этой страницы нет."; return; }
    if (this.privateInput || page.url() !== url || this.controller !== "owner") return;
    // Restoration is not a user submission gesture. Network writes remain blocked.
    this.ownerGestureAt = 0;
    this.ownerFormGestureAt = 0;
    this.ownerEdited = true;
    for (const field of saved.fields) {
      if (field.kind !== "radio" && field.value.length >= 4 && this.draft.values.length < 2048 && !this.draft.values.includes(field.value)) this.draft.values.push(field.value);
    }
    const { restored } = await formDraft(page, saved.fields);
    if (!restored) { this.draftError = "Поля сохранённой формы не совпадают с текущими."; return; }
    this.markDraftChanged();
    await this.flushDraft();
  }

  async close(reason: string, force = false) {
    if (this.closeReason) return;
    this.closeReason = reason;
    clearTimeout(this.timer);
    clearTimeout(this.draftTimer);
    this.pending?.resolve(false);
    if (!force && !this.privateInput) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([this.ownerQueue.then(() => this.flushDraft()), new Promise<void>(resolve => { timer = setTimeout(resolve, 4000); })]);
      } finally { clearTimeout(timer); }
    }
    if (!this.privateInput && this.draftRevision !== this.writtenRevision) {
      this.closeReason += " Последние изменения не подтверждены на диске.";
      if (this.draftError) this.closeReason += " " + this.draftError;
    }
    this.frame = undefined;
    try { await this.context?.close().catch(() => undefined); }
    finally { this.onClose(this); }
  }

  async latestFrame() {
    if (!this.page || this.closeReason) return;
    // Only the owner-only live viewport polls here. A visible owner-controlled page is not idle.
    if (this.controller === "owner" && Date.now() - this.lastActive > 30_000) this.touch();
    if (this.capture) return this.capture;
    if (Date.now() - this.lastFrameAt < 250) return this.frame;
    this.lastFrameAt = Date.now();
    // Playwright hides the insertion caret by default; live frames must preserve native text input feedback.
    this.capture = this.page.screenshot({ type: "jpeg", quality: 62, timeout: 1500, caret: "initial" })
      .then(image => this.closeReason ? undefined : (this.frame = image), () => this.frame)
      .finally(() => { this.capture = undefined; });
    return this.capture;
  }

  ownerInput(input: OwnerInput) {
    this.assertOwner(input.revision);
    if (input.type === "confirm") {
      const pending = this.pending;
      if (!pending || pending.id !== input.requestId || this.page?.url() !== pending.document) throw new BrowserBoundaryError("tab_lost", "Запрос для подтверждения уже недействителен.");
      pending.resolve(input.send);
      return Promise.resolve(this.info(true));
    }
    if (this.queuedInputs >= 20) throw new BrowserBoundaryError("tab_busy", "Очередь ручного ввода заполнена.");
    this.queuedInputs++;
    const operation = this.ownerQueue.then(async () => {
      this.assertOwner(input.revision);
      this.touch();
      return this.handleInput(input);
    });
    this.ownerQueue = operation.catch(() => undefined).finally(() => { this.queuedInputs--; });
    return operation;
  }

  private assertOwner(revision: number) {
    if (!this.page || this.closeReason) throw new BrowserBoundaryError("tab_lost", this.closeReason ?? "Вкладка ещё открывается.");
    if (this.controller !== "owner" || this.releasing || revision !== this.revision) throw new BrowserBoundaryError("blocked_by_policy", "Сначала возьмите управление вкладкой.");
  }

  private async resetInput() {
    const page = this.page;
    if (!page || page.isClosed()) return;
    for (const name of this.pressedButtons) await page.mouse.up({ button: name }).catch(() => undefined);
    for (const key of this.pressedKeys) await page.keyboard.up(key).catch(() => undefined);
    this.pressedButtons.clear();
    this.pressedKeys.clear();
  }

  private async guardOwnerEdit(point?: { x: number; y: number }) {
    if (this.privateInput) return;
    const target = await this.page!.evaluate(point => {
      const element = point ? document.elementFromPoint(point.x, point.y) : document.activeElement;
      const field = element?.closest("input,textarea,select,[contenteditable],iframe,frame") as HTMLInputElement | undefined;
      if (!field) return null;
      return { tag: field.tagName, type: field.type,
        identity: [field.name, field.id, field.autocomplete, field.getAttribute("aria-label"), field.placeholder,
          ...Array.from(field.labels ?? [], label => label.textContent)].join(" ").slice(0, 1000) };
    }, point).catch(() => null);
    if (!target) return;
    this.ownerEdited = true;
    const policy = readBrowserPolicy();
    if (/^(IFRAME|FRAME)$/.test(target.tag) || /^(password|hidden)$/i.test(target.type) || policy.privateFieldPattern.test(target.identity)) {
      this.takeControl("private");
    }
  }

  private async recordFormGesture(point?: { x: number; y: number }) {
    const submit = await this.page!.evaluate(point => {
      const node = point ? document.elementFromPoint(point.x, point.y) : document.activeElement;
      if (point) {
        const button = node?.closest("button,input") as HTMLButtonElement | HTMLInputElement | null;
        return Boolean(button?.form && ["submit", "image"].includes(button.type));
      }
      if (node instanceof HTMLButtonElement) return Boolean(node.form && node.type === "submit");
      return node instanceof HTMLInputElement && Boolean(node.form) && !["button", "reset", "file", "hidden", "checkbox", "radio"].includes(node.type);
    }, point).catch(() => false);
    this.ownerFormGestureAt = submit ? Date.now() : 0;
  }

  private async handleInput(input: OwnerInput) {
    const page = this.page!;
    if ("x" in input) {
      this.cursor = { x: input.x, y: input.y };
      await page.mouse.move(input.x, input.y);
    }
    switch (input.type) {
      case "move": break;
      case "down":
      case "double":
        await this.guardOwnerEdit(input);
        this.ownerFormGestureAt = 0;
        if (input.type === "double" && input.button === "left") await this.recordFormGesture(input);
        this.ownerGestureAt = Date.now();
        if (input.type === "double") await page.mouse.dblclick(input.x, input.y, { button: input.button });
        else { await page.mouse.down({ button: input.button, clickCount: input.count }); this.pressedButtons.add(input.button); }
        break;
      case "up":
        if (input.button === "left" && this.pressedButtons.has("left")) await this.recordFormGesture(input);
        this.ownerGestureAt = Date.now();
        await page.mouse.up({ button: input.button, clickCount: input.count });
        this.pressedButtons.delete(input.button);
        break;
      case "wheel": await page.mouse.wheel(input.dx, input.dy); break;
      case "key":
        if (input.phase !== "up") await this.guardOwnerEdit();
        if (input.key === "Enter" && input.phase !== "up") await this.recordFormGesture();
        else if (input.phase !== "up") this.ownerFormGestureAt = 0;
        this.ownerGestureAt = Date.now();
        if (input.phase === "press") await page.keyboard.press(input.key);
        else if (input.phase === "down") { await page.keyboard.down(input.key); this.pressedKeys.add(input.key); }
        else { await page.keyboard.up(input.key); this.pressedKeys.delete(input.key); }
        break;
      case "text":
        await this.guardOwnerEdit();
        this.ownerFormGestureAt = 0;
        this.ownerGestureAt = Date.now();
        await page.keyboard.insertText(input.text);
        if (!this.privateInput && this.draft.values.length < 2048) {
          const value = await page.evaluate(() => {
            const active = document.activeElement;
            return active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active.value.slice(0, 8000) : "";
          }).catch(() => "");
          if (value.length >= 4 && !this.draft.values.includes(value)) this.draft.values.push(value);
        }
        break;
      case "copy": {
        const text = await page.evaluate(() => {
          const active = document.activeElement;
          if (active instanceof HTMLInputElement && active.type === "password") return "";
          if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return active.value.slice(active.selectionStart ?? 0, active.selectionEnd ?? 0).slice(0, 8000);
          return window.getSelection()?.toString().slice(0, 8000) ?? "";
        });
        return { ...this.info(true), clipboard: text };
      }
      case "reset": await this.resetInput(); break;
      case "saveDraft": await this.flushDraft(true); break;
      case "restoreDraft": await this.restoreDraft(); break;
      case "extend": {
        if (this.createdAt + this.limits.lifetimeMs - Date.now() <= this.limits.idleMs) this.ownerExtended = true;
        this.touch(); // refresh the tab timer without changing the task ticket
        break;
      }
      case "navigate":
      case "back":
      case "forward":
      case "reload": {
        const options = { waitUntil: "domcontentloaded", timeout: 10_000 } as const;
        this.ownerGestureAt = 0;
        this.ownerFormGestureAt = 0;
        clearTimeout(this.draftTimer);
        await this.flushDraft();
        if (!this.privateInput && this.draftRevision !== this.writtenRevision) {
          throw new BrowserBoundaryError("session_write_failed", this.draftError ?? "Сначала дождитесь сохранения черновика.");
        }
        this.loading = true;
        try {
          if (input.type === "navigate") {
            const url = checkUrl(input.url, this.guard);
            if (!url.ok || url.url.origin !== this.origin) throw new BrowserBoundaryError("blocked_by_policy", "Ручная навигация ограничена сайтом этой вкладки.");
            if (!url.url.search) this.explicitNavigation = url.url.href;
            await page.goto(url.url.href, options);
          } else if (input.type === "back") await page.goBack(options);
          else if (input.type === "forward") await page.goForward(options);
          else {
            const current = new URL(page.url());
            if (!current.search) this.explicitNavigation = current.href;
            await page.reload(options);
          }
        } finally { this.loading = false; this.explicitNavigation = undefined; }
        break;
      }
    }
    return this.info(true);
  }

  private routeOwner = async (route: Route) => {
    const request = route.request();
    const checked = checkUrl(request.url(), this.guard);
    const type = request.resourceType(), method = request.method();
    const abort = () => rejectLiveRequest(route);
    const target = { url: this.draft.values.some(value => value.length >= 4 && safeLiveUrl(request.url()).includes(value))
      ? (checked.ok ? checked.url.origin : "") : safeLiveUrl(request.url()), method };
    const block = (reason: string) => {
      if (this.controller === "owner" && !this.privateInput) this.blockedManualRequest = { ...target, reason };
      return abort();
    };
    const formGesture = Date.now() - this.ownerFormGestureAt <= 2500;
    if (this.closeReason || type === "ping" || this.blockMedia && type === "media") return abort();
    if (!checked.ok) return formGesture && method === "POST" ? block(checked.reason) : abort();
    if (request.isNavigationRequest() && (checked.url.origin !== this.origin || this.controller === "agent")) return abort();
    if (request.isNavigationRequest() && method === "GET" && this.explicitNavigation === request.url()) return route.continue().catch(() => undefined);
    if (method === "OPTIONS" && !checked.url.search && !request.postDataBuffer() &&
      request.headers().origin === this.origin && request.headers()["access-control-request-method"] === "POST") {
      return route.continue().catch(() => undefined);
    }
    if (draftRequestAllowed(method, request.url(), this.draft) && !(this.ownerEdited && checked.url.search)) {
      if (request.isNavigationRequest()) {
        await this.flushDraft();
        if (!this.privateInput && this.draftRevision !== this.writtenRevision) return block("Переход остановлен до сохранения изменений формы.");
      }
      return route.continue().catch(() => undefined);
    }
    // Cross-origin form receivers (e.g. hosted form services) are a separate owner-only
    // confirmation, not an extension of agent permissions. Never allow navigation, redirects,
    // URL queries carrying form data, or background requests to qualify.
    const external = checked.url.origin !== this.origin;
    const externalForm = external && method === "POST" && ["xhr", "fetch"].includes(type) &&
      !request.isNavigationRequest() && !checked.url.search && !checked.url.hash &&
      formGesture && Boolean(request.postDataBuffer()?.length) &&
      (checked.url.protocol === "https:" || new URL(this.origin).protocol === "http:");
    if (!this.page || this.controller !== "owner" || this.pending ||
        Date.now() - this.ownerGestureAt > 2500 || !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) return abort();
    try { if (request.frame() !== this.page.mainFrame()) return abort(); } catch { return abort(); }
    if (this.manualOutcome) return formGesture && !this.blockedManualRequest
      ? block("Повтор после ручной отправки заблокирован. Сначала проверьте её исход.") : abort();
    if (external && !externalForm) {
      return block("Внешний запрос требует нажатия кнопки отправки формы и подтверждения POST из основной страницы.");
    }
    if (!formGesture) return abort();
    if (externalForm) {
      const destination = await resolveDestination(checked.url.hostname, checked.port, this.guard, this.resolver);
      if (!destination.ok || this.closeReason || this.controller !== "owner" || this.releasing || this.pending || this.manualOutcome || Date.now() - this.ownerFormGestureAt > 2500) {
        return block(!destination.ok ? destination.reason : "Подтверждение адресата больше недоступно.");
      }
    }
    this.blockedManualRequest = undefined;
    void this.flushDraft();
    const id = randomUUID(), { url } = target, document = this.page.url();
    const approved = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => this.pending?.id === id && this.pending.resolve(false), 30_000);
      this.pending = { id, method, url, document, resolve: send => {
        clearTimeout(timer);
        this.pending = undefined;
        resolve(send);
      } };
    });
    this.ownerFormGestureAt = 0;
    if (!approved || this.closeReason || this.controller !== "owner" || this.releasing || this.page.url() !== document) {
      return block("Запрос отменён, истёк срок подтверждения или страница сменилась. Данные не отправлены.");
    }
    this.manualRequest = request;
    this.manualOutcome = { url, method, state: "sending" };
    let dispatched = false;
    try {
      const headers = await request.allHeaders();
      const body = request.postDataBuffer();
      const cors = external && ["xhr", "fetch"].includes(type);
      const credentialed = Boolean(headers.cookie || headers.authorization);
      if (cors) {
        // Chromium's intercepted request is replayed by Playwright's API client,
        // which does not perform the browser's preflight or enforce its result.
        const names = corsUnsafeHeaders(headers);
        if (headers.origin !== this.origin) {
          this.manualOutcome = undefined;
          return block("Источник запроса формы не совпадает с открытым сайтом.");
        }
        if (names.length) {
          const preflight = await this.context!.request.fetch(request.url(), {
            method: "OPTIONS", maxRedirects: 0, maxRetries: 0, timeout: 7500,
            headers: { origin: headers.origin, cookie: "", "access-control-request-method": method,
              "access-control-request-headers": names.join(",") },
          });
          try {
            const allowed = preflight.headers();
            const methods = (allowed["access-control-allow-methods"] ?? "").split(",").map(item => item.trim());
            const listed = (allowed["access-control-allow-headers"] ?? "").toLowerCase().split(",").map(item => item.trim());
            if (!preflight.ok() || !corsAllows(allowed, headers.origin, credentialed) ||
                (methods.length && methods[0] && !methods.includes(method) && (credentialed || !methods.includes("*"))) ||
                !names.every(name => listed.includes(name) || name !== "authorization" && !credentialed && listed.includes("*"))) {
              this.manualOutcome = undefined;
              return block(`Получатель не разрешил запрос при проверке CORS (OPTIONS HTTP ${preflight.status()}). Анкета не отправлена.`);
            }
          } finally { await preflight.dispose(); }
        }
      }
      if (this.closeReason || this.controller !== "owner" || this.releasing || this.page.url() !== document) {
        this.manualOutcome = undefined;
        return block("Подтверждение перестало действовать до отправки.");
      }
      // Prevent the API client from attaching context cookies that Chromium omitted
      // (for example when the page's cross-origin fetch uses same-origin credentials).
      headers.cookie ??= "";
      if (this.reserveManual && !await this.reserveManual(checked.url.hostname)) {
        this.manualOutcome = { url, method, state: "unknown", detail: "В этой задаче ручная отправка уже зарезервирована. Повтор требует сверки у получателя." };
        return await abort();
      }
      if (this.closeReason || this.controller !== "owner" || this.releasing || this.page.url() !== document) {
        this.manualOutcome = { url, method, state: "unknown", detail: "Вкладка изменилась после записи резерва. Повтор заблокирован." };
        return await abort();
      }
      dispatched = true;
      const response = await route.fetch({ headers, ...(body ? { postData: body } : {}), maxRedirects: 0, maxRetries: 0, timeout: 15_000 });
      try {
        const status = response.status(), responseHeaders = response.headers();
        const location = responseHeaders.location;
        if (status >= 300 && status < 400 && location) {
          let redirectOrigin: string | undefined;
          try { redirectOrigin = new URL(location, request.url()).origin; } catch { /* malformed Location */ }
          this.manualOutcome = { url, method, state: "unknown", status, redirectOrigin,
            detail: "Получено перенаправление. Автоматический переход и повтор POST остановлены." };
          return await abort();
        }
        let result: Outcome = { url, method, state: "responded", status, detail: "Получен ответ HTTP. Проверьте подтверждение на странице." };
        // Tilda's real transaction receipt is an explicit signal. An arbitrary 2xx or JSON
        // body is insufficient. Never expose the transaction identifier or error text.
        if (["forms.tildacdn.com", "forms2.tildacdn.com", "forms.tildaapi.com"].includes(checked.url.hostname) && checked.url.pathname === "/procces/") {
          const data = await response.json().catch(() => undefined);
          if (data && typeof data === "object") {
            if (data.error) result = { ...result, state: "rejected", detail: "Сервис форм сообщил об отклонении данных." };
            else if (data.redirectto || data.needcaptcha) result = { ...result, state: "unknown", detail: "Сервис форм запросил дополнительный шаг. Повтор POST заблокирован." };
            else if (status >= 200 && status < 300 && Array.isArray(data.results) && /^[^:\s]+:[^:\s]+/.test(data.results[0] ?? "")) {
              result = { ...result, state: "accepted", detail: "Сервис форм вернул квитанцию о приёме." };
            }
          }
        }
        if (cors && !corsAllows(responseHeaders, headers.origin, credentialed)) {
          result.detail += " В ответе нет разрешения CORS для страницы.";
          if (result.state === "responded") result.state = "unknown";
          this.manualOutcome = result;
          // Playwright injects Access-Control-Allow-Origin when it is absent.
          // Aborting here preserves the actual browser failure instead.
          return await abort();
        }
        this.manualOutcome = result;
        const decodedBody = await response.body();
        delete responseHeaders["transfer-encoding"];
        delete responseHeaders["content-length"];
        if (/^(gzip|x-gzip|deflate|br)$/i.test(responseHeaders["content-encoding"] ?? "")) {
          delete responseHeaders["content-encoding"]; // Playwright's API client already decoded these bytes
        }
        await route.fulfill({ status, headers: responseHeaders, body: decodedBody });
      } finally { await response.dispose(); }
    } catch (error) {
      const text = error instanceof Error ? error.message : "";
      const networkCode = text.match(/\b(?:ERR_[A-Z0-9_]{1,80}|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT)\b/)?.[0];
      const detail = /timed? ?out|timeout/i.test(text) ? "Истекло время ожидания ответа." :
        `Запрос завершился сетевой ошибкой${networkCode ? " (" + networkCode + ")" : ""}.`;
      if (!dispatched) {
        this.manualOutcome = undefined;
        return block("Запрос остановлен до отправки данных. " + detail);
      }
      this.manualOutcome = { ...this.manualOutcome, url, method, state: "unknown", detail };
      await abort();
    }
  };
}
