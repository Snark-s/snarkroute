import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { BlockList } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Resolver } from "./net-guard";
import { configFromEnv, SnarkBrowserService } from "./service";
import { acceptorBrowser } from "./task-access";

const effects = vi.hoisted(() => ({ target: "", reserved: new Map<string, string>(), observed: new Set<string>() }));
vi.mock("./task-access", async importOriginal => {
  const original = await importOriginal<typeof import("./task-access")>();
  return {
    ...original,
    taskAccess: async (caller: { taskId?: string } | undefined, id: string) => {
      const { BrowserBoundaryError } = await import("./actions");
      if (caller?.taskId !== id || !id) throw new BrowserBoundaryError("task_required", "Task fixture required");
      return {
        agent: "mcp:fixture", id,
        authorize: (url: string) => {
          if (new URL(url).hostname !== "fixture.example") throw new BrowserBoundaryError("blocked_by_policy", "Outside fixture");
          return { protectedPattern: /password|payment/i, privateFieldPattern: /secret|otp/i };
        },
        effect: (key: string) => {
          if (!["save", "uncertain"].includes(key)) throw new BrowserBoundaryError("effect_required", "Fixture has no declared effect");
          return { url: effects.target + "/" + key, method: "POST", selector: "#apply" };
        },
        reserve: async (key: string) => {
          const previous = effects.reserved.get(key);
          if (previous) return { execute: false, effect: { state: previous } };
          effects.reserved.set(key, "started");
          return { execute: true, effect: { state: "started" } };
        },
        reconcile: async (key: string) => {
          const state = effects.observed.has(key) ? "confirmed" : "unknown";
          effects.reserved.set(key, state);
          return { execute: false, effect: { state } };
        },
      };
    },
  };
});

// Real headless Chromium against loopback fixtures served as "fixture.example" (a fake resolver maps it to 127.0.0.1,
// and the test policy treats exactly 127.0.0.1 as public). "inner.example" maps to 10.0.0.7 and must stay unreachable.
const hasChromium = (() => {
  try { if (existsSync(chromium.executablePath())) return true; } catch { /* fall through */ }
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || join(process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? "", "AppData", "Local"), "ms-playwright");
  try { return readdirSync(root).some(name => name.startsWith("chromium_headless_shell-")); } catch { return false; }
})();

const PAGES: Record<string, string> = {
  "/status-only": "<html><body><p id=\"status\">Сохранено</p></body></html>",
  "/static": `<html lang="ru"><head><title>Статика</title><meta name="description" content="Простая страница"></head><body><nav><a href="/a">Меню</a></nav><main><h1>Заголовок</h1><p>Первый абзац статической страницы.</p><ul><li>пункт один</li><li>пункт два</li></ul><a href="/static#x">Сюда</a> <a href="https://example.org/page">Наружу</a></main></body></html>`,
  "/spa": `<html><head><title>SPA</title></head><body><div id="root"></div><noscript>Включите JavaScript</noscript><script>
    setTimeout(async () => { const data = await (await fetch('/api/data')).json(); document.getElementById('root').innerHTML = '<h1>' + data.title + '</h1><p>' + data.body + '</p>'; }, 700);
  </script></body></html>`,
  "/form": `<html><head><title>Анкета</title></head><body><main><form action="/submit" method="post">
    <h1>Заявка на выставку</h1><p>Расскажите о себе. Файлы: PNG или MP4 до 60 секунд, не больше 20 МБ.</p>
    <div class="q"><label for="name">Имя <span>*</span></label><input id="name" name="name" required aria-describedby="name-hint"><div id="name-hint">Как подписать работу</div></div>
    <fieldset><legend>Формат работы *</legend><label><input type="radio" name="fmt" value="img" required> Изображение</label><label><input type="radio" name="fmt" value="vid"> Видео</label></fieldset>
    <fieldset><legend>Площадки</legend><label><input type="checkbox" name="pl" value="tg"> Telegram</label><label><input type="checkbox" name="pl" value="vk"> VK</label></fieldset>
    <div><label for="city">Город</label><select id="city" name="city"><option value="">—</option><option>Москва</option><option>Казань</option></select></div>
    <div><label for="file">Файл работы</label><input type="file" id="file" name="file" accept=".png,.mp4" multiple></div>
    <div><span id="genre-l">Жанр</span><div role="combobox" tabindex="0" aria-labelledby="genre-l" aria-expanded="false" aria-controls="genre-list" id="genre" onclick="document.getElementById('genre-list').innerHTML='<div role=option>Графика</div><div role=option>3D</div>'; this.setAttribute('aria-expanded','true')">Выберите</div><div role="listbox" id="genre-list"></div></div>
    <div id="p1-extra"><button type="button" onclick="document.getElementById('page2').hidden=false; this.closest('form').querySelectorAll('.p1').forEach(e=>e.remove()); this.remove()">Далее</button></div>
    <div id="page2" hidden><div><label for="about">О работе</label><textarea id="about" name="about" aria-required="true"></textarea></div><button type="submit">Отправить</button></div>
  </form></main></body></html>`,
  "/form-post-next": `<html><head><title>Анкета 2</title></head><body><form><label for="n">Имя</label><input id="n" name="n"><button type="button" onclick="fetch('/validate',{method:'POST',body:'x'})">Далее</button></form></body></html>`,
  "/form-get": `<html><title>GET</title><body><form action="/receive"><label>Имя <input id="n" name="n"></label><button id="next">Далее</button></form></body></html>`,
  "/draft": `<html><title>Черновик</title><body><main><label>Тема <input id="name" name="theme"></label><label>Цвет <select id="color"><option>Бирюза</option></select></label><label><input type="checkbox" id="on"> Включить</label><button id="expand" onclick="document.getElementById('result').hidden=false">Показать</button><p id="result" hidden>Настройки показаны</p></main></body></html>`,
  "/edit": `<html><title>Настройки</title><body><form method="post" action="/save"><label>Тема <input id="theme" name="theme"></label><button id="apply">Сохранить</button></form></body></html>`,
  "/edit-uncertain": `<html><title>Настройки</title><body><form method="post" action="/uncertain"><button id="apply">Сохранить</button></form></body></html>`,
  "/auto-submit": `<html><body><p>Страница сама отправляет форму.</p><form id="f" action="/submit" method="post"><input name="a" value="1"></form><script>setTimeout(() => document.getElementById('f').submit(), 100)</script></body></html>`,
  "/private-probe": `<html><body><p id="r">ждём</p><script>fetch('http://inner.example:__PORT__/secret').then(() => r.textContent = 'REACHED').catch(() => r.textContent = 'blocked')</script></body></html>`,
  "/captcha": `<html><head><title>Проверка</title></head><body><h1>Подтвердите, что запросы отправляли вы, а не робот</h1><p>Я не робот</p></body></html>`
};

describe.skipIf(!hasChromium)("SnarkBrowser in a real headless Chromium", () => {
  let server: Server;
  let port = 0;
  let base = "";
  let service: SnarkBrowserService;
  let dataDir = "";
  const posts: string[] = [];

  beforeEach(() => {
    posts.length = 0;
    effects.reserved.clear();
    effects.observed.clear();
  });

  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = (request.url ?? "/").split("?")[0];
      if (request.method !== "GET") {
        posts.push(`${request.method} ${path}`);
        if (path === "/save") effects.observed.add("save");
        response.writeHead(200, { "content-type": "text/html" }).end("<html><body>Настройки сохранены</body></html>");
        return;
      }
      if (path === "/api/data") { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ title: "Динамический заголовок", body: "Текст, отрисованный скриптом после загрузки." })); return; }
      if (path === "/hang") return; // never answers
      if (path === "/drip") { response.writeHead(200, { "content-type": "text/html; charset=utf-8" }); response.write("<html><body><p>Начало бесконечной страницы уже видно читателю.</p>"); return; } // never ends
      if (path === "/slow") { setTimeout(() => response.writeHead(200, { "content-type": "text/html" }).end("<html><body><p>Медленная страница готова, текст есть.</p></body></html>"), 1500); return; }
      const page = PAGES[path];
      if (!page) { response.writeHead(404, { "content-type": "text/html" }).end("<html><body><h1>Не найдено</h1></body></html>"); return; }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page.replace("__PORT__", String(port)));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as { port: number }).port;
    base = `http://fixture.example:${port}`;
    effects.target = base;
    const extra = new BlockList();
    extra.addAddress("127.0.0.1");
    const resolver: Resolver = async host => {
      if (host === "fixture.example") return [{ address: "127.0.0.1", family: 4 }];
      if (host === "inner.example") return [{ address: "10.0.0.7", family: 4 }];
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    };
    dataDir = mkdtempSync(join(tmpdir(), "snarkbrowser-test-"));
    service = new SnarkBrowserService({ ...configFromEnv({}), dataDir, actionsEnabled: true, maxConcurrent: 2, maxQueue: 1, queueWaitMs: 20_000, defaultTimeoutMs: 15_000 }, { allowedPorts: new Set([port]), extraAllowed: extra }, resolver);
  }, 30_000);

  afterAll(async () => {
    await service?.close();
    server.closeAllConnections(); // /hang and /drip never finish on their own
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  }, 30_000);

  it("reads a static page: title, main text, headings, absolute links", async () => {
    const result = await service.read({ url: `${base}/static`, include: { text: true, links: true } });
    expect(result.ok).toBe(true);
    expect(result.title).toBe("Статика");
    expect(result.text).toContain("Первый абзац статической страницы.");
    expect(result.text).not.toContain("Меню"); // main, not the navigation
    expect(result.headings).toEqual([{ level: 1, text: "Заголовок" }]);
    expect(result.links?.map(link => link.url)).toEqual(expect.arrayContaining([`${base}/static`, "https://example.org/page"]));
    expect(result.untrusted).toBe(true);
  }, 60_000);

  it("applies a navigable dynamic draft; an owner stop and a missing task both refuse actions", async () => {
    const input = { url: `${base}/draft`, taskId: "draft", caller: { agentId: "task:draft", taskId: "draft" },
      steps: [{ action: "fill", selector: "#name", value: "Настройка" }, { action: "select", selector: "#color", label: "Бирюза" },
        { action: "check", selector: "#on", checked: true }, { action: "click", selector: "#expand" }, { action: "wait", selector: "#result" }] } satisfies Parameters<SnarkBrowserService["read"]>[0];
    const result = await service.read(input);
    expect(result.ok).toBe(true);
    expect(result.completed?.map(step => step.action)).toEqual(["fill", "select", "check", "click", "wait"]);
    expect(result.text).toContain("Настройки показаны");
    expect((await service.read({ ...input, caller: undefined })).error?.code).toBe("task_required");
    service.stopActions(true);
    try {
      expect((await service.read(input)).error?.code).toBe("actions_stopped");
      expect((await service.read({ url: `${base}/static` })).ok).toBe(true);
    } finally { service.stopActions(false); }
  }, 60_000);

  it("blocks POST and GET form transitions in a draft and refuses an undeclared submit", async () => {
    const task = { taskId: "draft", caller: { agentId: "task:draft", taskId: "draft" } };
    const get = await service.read({ ...task, url: `${base}/form-get`, steps: [{ action: "fill", selector: "#n", value: "Имя" }, { action: "click", selector: "#next" }] });
    expect(get.error?.code).toBe("submit_required");
    expect(get.diagnostics.blockedRequests.some(request => request.url.endsWith("/receive"))).toBe(true);
    const post = await service.read({ ...task, url: `${base}/form-post-next`, steps: [{ action: "click", selector: "button" }] });
    expect(post.error?.code).toBe("submit_required");
    expect(posts).not.toContain("POST /validate");
    const undeclared = await service.read({ ...task, url: `${base}/form-get`, steps: [{ action: "click", selector: "#next", submits: true }] });
    expect(undeclared.error?.code).toBe("effect_required");
  }, 60_000);

  it("dispatches exactly one reserved request and never repeats confirmed or unknown effects", async () => {
    const task = { taskId: "writer", caller: { agentId: "task:writer", taskId: "writer" } };
    const save = { ...task, effectKey: "save", url: `${base}/edit`, steps: [
      { action: "fill", selector: "#theme", value: "Бирюза" },
      { action: "click", selector: "#apply", submits: true },
    ] } satisfies Parameters<SnarkBrowserService["read"]>[0];
    const saved = await service.read(save);
    expect(saved.effect).toMatchObject({ state: "confirmed", responseStatus: 200 });
    expect(saved.ok).toBe(true);
    expect((await service.read(save)).error?.code).toBe("effect_required");
    expect(posts.filter(request => request === "POST /save")).toHaveLength(1);
    const broken = { ...task, effectKey: "uncertain", url: `${base}/edit-uncertain`, steps: [
      { action: "click", selector: "#apply", submits: true },
    ] } satisfies Parameters<SnarkBrowserService["read"]>[0];
    expect((await service.read(broken)).error?.code).toBe("unknown_outcome");
    expect((await service.read(broken)).error?.code).toBe("unknown_outcome");
    expect(posts.filter(request => request === "POST /uncertain")).toHaveLength(1);
  }, 60_000);

  it("returns a short literal confirmation to the independent verifier", async () => {
    const result = await service.read({ url: `${base}/status-only`, selector: "#status",
      caller: { agentId: "service:acceptor", verification: acceptorBrowser } });
    expect(result.ok).toBe(true);
    expect(result.text).toBe("Сохранено");
  }, 60_000);

  it("waits for JavaScript-rendered content and falls back from plain fetch to the browser", async () => {
    const web = await service.webRead({ url: `${base}/spa` });
    expect(web.ok).toBe(true);
    expect(web.method).toBe("browser");
    expect(web.fallbackReason?.join(" ")).toMatch(/JavaScript|мало текста|корневой/);
    expect((web.result as { text?: string }).text).toContain("Текст, отрисованный скриптом после загрузки.");
    const plain = await service.webRead({ url: `${base}/static` });
    expect(plain).toMatchObject({ ok: true, method: "fetch" });
  }, 60_000);

  it("recognises a form: required flags, options, file rules, hidden dropdown options and a client-side second page", async () => {
    const result = await service.read({ url: `${base}/form`, include: { form: true, text: false, links: false } });
    expect(result.ok).toBe(true);
    const form = result.form!;
    expect(form.title).toBe("Заявка на выставку");
    expect(form.description).toContain("PNG или MP4 до 60 секунд");
    expect(form.closingText ?? "").not.toMatch(/Далее|Отправить/); // button captions are not text
    const byLabel = Object.fromEntries(form.fields.map(field => [field.label, field]));
    expect(byLabel["Имя"]).toMatchObject({ kind: "text", required: true, description: "Как подписать работу" });
    expect(byLabel["Формат работы"]).toMatchObject({ kind: "radio", required: true });
    expect(byLabel["Формат работы"].options?.map(option => option.label)).toEqual(["Изображение", "Видео"]);
    expect(byLabel["Площадки"]).toMatchObject({ kind: "checkboxes", required: false });
    expect(byLabel["Город"].options?.map(option => option.label)).toEqual(["—", "Москва", "Казань"]);
    expect(byLabel["Файл работы"]).toMatchObject({ kind: "file", accept: ".png,.mp4", multiple: true });
    expect(byLabel["Жанр"].options?.map(option => option.label)).toEqual(["Графика", "3D"]);
    expect(form.fileRequirements.join("\n")).toMatch(/20 МБ/);
    expect(form.buttons).toEqual(expect.arrayContaining([expect.objectContaining({ text: "Далее", role: "next" })]));
    expect(result.formPages).toHaveLength(2);
    expect(result.formPages![1].form.fields.map(field => field.label)).toContain("О работе");
    expect(result.formPages![1].form.buttons).toEqual(expect.arrayContaining([expect.objectContaining({ text: "Отправить", role: "submit" })]));
    expect(posts).toEqual([]); // nothing was submitted
  }, 60_000);

  it("never sends data: a Next that POSTs and a page that auto-submits are both blocked", async () => {
    const next = await service.read({ url: `${base}/form-post-next`, include: { form: true } });
    expect(next.formNote).toMatch(/требует отправки данных/);
    const auto = await service.read({ url: `${base}/auto-submit`, waitMs: 800 });
    expect(auto.diagnostics.blockedRequests.map(entry => entry.reason).join(" ")).toMatch(/отправка формы/);
    expect(posts).toEqual([]);
  }, 60_000);

  it("keeps the page away from private addresses and reports why", async () => {
    const probe = await service.read({ url: `${base}/private-probe`, waitMs: 800 });
    expect(probe.text).toContain("blocked");
    expect(probe.diagnostics.failedRequests.map(entry => entry.error).join(" ")).toMatch(/непубличный адрес 10\.0\.0\.7/);
    const direct = await service.read({ url: `http://inner.example:${port}/` });
    expect(direct).toMatchObject({ ok: false, error: { code: "blocked_by_policy" } });
    const file = await service.read({ url: "file:///C:/Windows/win.ini" });
    expect(file).toMatchObject({ ok: false, error: { code: "blocked_by_policy" } });
  }, 60_000);

  it("diagnoses 404, unknown hosts, captcha walls and endless loading", async () => {
    expect(await service.read({ url: `${base}/missing` })).toMatchObject({ ok: false, error: { code: "http_error" }, diagnostics: { status: 404 } });
    expect(await service.read({ url: `http://nowhere.example:${port}/` })).toMatchObject({ ok: false, error: { code: "dns_error" } });
    expect(await service.read({ url: `${base}/captcha` })).toMatchObject({ ok: false, error: { code: "captcha" } });
    const hang = await service.read({ url: `${base}/hang`, timeoutMs: 4000 });
    expect(hang).toMatchObject({ ok: false, error: { code: "timeout" }, diagnostics: { loadState: "timeout" } });
    expect(hang.diagnostics.timing.totalMs).toBeLessThan(9000);
    const drip = await service.read({ url: `${base}/drip`, timeoutMs: 4000 });
    expect(drip.text).toContain("Начало бесконечной страницы уже видно читателю.");
    expect(drip.diagnostics.warnings.join(" ")).toMatch(/частичный|не загрузилась/);
    expect(drip.diagnostics.timing.totalMs).toBeLessThan(9000);
  }, 60_000);

  it("queues concurrent requests within its slots and refuses beyond the queue", async () => {
    const results = await Promise.all([1, 2, 3, 4].map(n => service.read({ url: `${base}/slow?n=${n}` })));
    const codes = results.map(result => result.ok ? "ok" : result.error?.code);
    expect(codes.filter(code => code === "ok")).toHaveLength(3);
    expect(codes).toContain("queue_full");
    expect(results.some(result => result.diagnostics.timing.queuedMs > 500)).toBe(true);
  }, 60_000);

  it("takes a full-page screenshot with a preview", async () => {
    const result = await service.read({ url: `${base}/static`, include: { screenshot: true } });
    expect(result.screenshot).toMatchObject({ truncated: false });
    expect(result.screenshot!.width).toBeGreaterThan(100);
    expect(existsSync(result.screenshot!.path)).toBe(true);
    expect(result.screenshot!.preview!.data.length).toBeGreaterThan(1000);
  }, 60_000);

  it("recovers after Chromium is killed", async () => {
    await service.read({ url: `${base}/static` });
    const pid = await service.browserPid();
    expect(pid).toBeGreaterThan(0);
    const crashesBefore = service.status().stats.crashes;
    process.kill(pid!, "SIGKILL");
    await new Promise(resolve => setTimeout(resolve, 1500));
    const after = await service.read({ url: `${base}/static` });
    expect(after.ok).toBe(true);
    expect(service.status().stats.crashes).toBe(crashesBefore + 1);
    expect(after.diagnostics.browser.launchedNow || after.diagnostics.browser.recoveredAfterCrash).toBe(true);
  }, 60_000);
});
