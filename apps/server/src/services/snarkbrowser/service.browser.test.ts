import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { BlockList } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import Fastify from "fastify";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Resolver } from "./net-guard";
import { configFromEnv, SnarkBrowserService } from "./service";
import { acceptorBrowser } from "./task-access";
import { registerSnarkBrowserRoutes } from "../../routes/snarkbrowser";

const effects = vi.hoisted(() => ({ target: "", reserved: new Map<string, string>(), observed: new Set<string>(), signals: new Map<string, AbortSignal>() }));
vi.mock("../snarkbridge-policy", async importOriginal => ({
  ...await importOriginal<typeof import("../snarkbridge-policy")>(),
  readBrowserPolicy: () => ({ protectedPattern: /password|payment/i, privateFieldPattern: /secret|otp/i }),
}));
vi.mock("./task-access", async importOriginal => {
  const original = await importOriginal<typeof import("./task-access")>();
  return {
    ...original,
    taskAccess: async (caller: { taskId?: string } | undefined, id: string) => {
      const { BrowserBoundaryError } = await import("./actions");
      if (caller?.taskId !== id || !id) throw new BrowserBoundaryError("task_required", "Task fixture required");
      return {
        agent: "mcp:fixture", id,
        directBrowser: id === "draft" || id.startsWith("manual-"),
        signal: effects.signals.get(id),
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
  if (process.env.SNARKBROWSER_EXECUTABLE && existsSync(process.env.SNARKBROWSER_EXECUTABLE)) return true;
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
  "/dynamic-fields": `<main><form><input type="tel" id="phone" oninput="this.value='+'+this.value.replace(/\\D/g,'')">
    <input id="telegram" oninput="fetch('/validate', {method:'POST',body:this.value}).catch(()=>{})">
    <label style="position:relative;display:inline-block"><input id="radio" type="radio" name="choice" value="fixture"
      style="opacity:0" onchange="fetch('/validate', {method:'POST',body:this.value}).catch(()=>{})"><span style="position:absolute;inset:0">Вариант</span></label>
    </form></main>`,
  "/shared-cors": `<main><form id="form"><input id="name" name="name"><button type="submit" style="position:absolute;left:20px;top:80px;width:170px;height:30px">Отправить</button></form><p id="receipt"></p>
    <script>form.onsubmit = async event => {
      event.preventDefault();
      try {
        const path = location.search ? '/cors-denied' : '/cors-submit';
        const response = await fetch('http://receiver.example:__PORT__' + path, {
          method: 'POST', headers: {'X-Fixture': 'yes'}, body: new URLSearchParams(new FormData(form))
        });
        receipt.textContent = (await response.json()).result;
      } catch { receipt.textContent = 'CORS failed'; }
    };</script></main>`,
  "/shared-form": `<html><title>Ручная анкета</title><body><main><form action="/submit" method="post"><input id="name" name="theme" aria-label="Тема" style="position:absolute;left:20px;top:20px;width:170px;height:30px"><button style="position:absolute;left:20px;top:80px;width:170px;height:30px">Отправить</button></form></main></body></html>`,
  "/shared-cross-origin": `<html><title>Ручная анкета</title><body><main><form onsubmit="event.preventDefault(); fetch('http://receiver.example:__PORT__/submit', { method: 'POST', body: document.getElementById('name').value }).catch(()=>{})"><input id="name" name="name" aria-label="Тема"><button type="submit" style="position:absolute;left:20px;top:80px;width:170px;height:30px">Отправить</button></form></main></body></html>`,
  "/shared-cross-blocked": `<html><title>Посторонний запрос</title><body><main><input id="name" name="name"><button type="button" style="position:absolute;left:20px;top:80px;width:170px;height:30px" onclick="fetch('http://receiver.example:__PORT__/submit', { method:'POST',body:'fixture' }).catch(()=>{})">Действие</button></main></body></html>`,
  "/shared-private-receiver": `<html><title>Закрытый адрес</title><body><main><form onsubmit="event.preventDefault(); fetch('http://inner.example:__PORT__/submit', { method:'POST',body:'fixture' }).catch(()=>{})"><input id="name" name="name"><button type="submit" style="position:absolute;left:20px;top:80px;width:170px;height:30px">Отправить</button></form></main></body></html>`,
  "/shared-draft-recovery": `<html><title>Восстановление</title><body><main><form>
    <input id="name" name="name" style="position:absolute;left:20px;top:20px;width:170px;height:30px"><br><br><br>
    <input id="tel" name="telephone" type="tel" oninput="this.value='+'+this.value.replace(/\\D/g,'')">
    <input id="telegram" name="telegram"><select id="level" name="level"><option>1</option><option>2</option></select>
    <label><input id="r1" type="radio" name="experience" value="basic">Базовый</label><label><input id="r2" type="radio" name="experience" value="advanced">Продвинутый</label>
    <label><input id="consent" type="checkbox" name="consent">Согласие</label><input name="hidden" type="hidden" value="hidden-fixture">
    <input name="otp" aria-label="otp" value="private-fixture"></form></main></body></html>`,
  "/shared-unknown": `<main><form><input id="name" name="name"><button type="submit" style="position:absolute;left:20px;top:80px;width:170px;height:30px">Отправить</button></form>
    <script>document.forms[0].onsubmit = e => { e.preventDefault(); fetch('/manual-unknown', {method:'POST',body:'fixture'}).catch(()=>{}); };</script></main>`,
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
  let newService: () => SnarkBrowserService;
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
      if (path === "/manual-unknown") {
        posts.push(`${request.method} ${path}`);
        response.writeHead(307, { location: "/submit?fixture=never-follow" }).end();
        return;
      }
      if (path === "/cors-denied") {
        posts.push(`${request.method} ${path}`);
        response.writeHead(204).end();
        return;
      }
      if (path === "/cors-submit") {
        const cors = { "access-control-allow-origin": base, "access-control-allow-methods": "POST",
          "access-control-allow-headers": "x-fixture" };
        if (request.method === "OPTIONS") {
          posts.push("OPTIONS /cors-submit");
          response.writeHead(204, cors).end();
          return;
        }
        posts.push("POST /cors-submit");
        let body = "";
        request.setEncoding("utf8");
        request.on("data", value => { body += value; });
        request.on("end", () => {
          const good = request.headers.origin === base && request.headers.referer?.startsWith(base + "/") &&
            request.headers["content-type"]?.startsWith("application/x-www-form-urlencoded") &&
            request.headers["x-fixture"] === "yes" && body === "name=cors-fixture";
          const payload = gzipSync(JSON.stringify({ result: good ? "Принято" : "Неверный запрос" }));
          response.writeHead(good ? 200 : 400, { ...cors, "content-type": "application/json",
            "content-encoding": "gzip", "content-length": payload.length }).end(payload);
        });
        return;
      }
      if (request.method !== "GET") {
        posts.push(`${request.method} ${path}`);
        if (path === "/save") effects.observed.add("save");
        response.writeHead(200, { "content-type": "text/html", "access-control-allow-origin": base }).end("<html><body>Настройки сохранены</body></html>");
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
      if (host === "fixture.example" || host === "receiver.example") return [{ address: "127.0.0.1", family: 4 }];
      if (host === "inner.example") return [{ address: "10.0.0.7", family: 4 }];
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    };
    dataDir = mkdtempSync(join(process.env.SNARKBROWSER_TEST_DATA_PARENT || tmpdir(), "snarkbrowser-test-"));
    newService = () => new SnarkBrowserService({ ...configFromEnv({ SNARKBROWSER_EXECUTABLE: process.env.SNARKBROWSER_EXECUTABLE }), dataDir, actionsEnabled: true, maxConcurrent: 2, maxQueue: 1, queueWaitMs: 20_000, defaultTimeoutMs: 15_000 }, { allowedPorts: new Set([port]), extraAllowed: extra }, resolver);
    service = newService();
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

  it("reports a failed CORS preflight without sending the form body", async () => {
    const task = { taskId: "manual-cors-denied", caller: { agentId: "mcp:fixture", taskId: "manual-cors-denied" } };
    const opened = await service.read({ ...task, browserMode: "shared", url: base + "/shared-cors?deny=1",
      steps: [{ action: "fill", selector: "#name", value: "cors-fixture" }] });
    expect(opened.ok).toBe(true);
    const tabId = opened.tab!.id;
    try {
      const { revision } = await service.liveControl(tabId, "take");
      await service.liveInput(tabId, { revision, type: "down", x: 50, y: 92, button: "left" });
      await service.liveInput(tabId, { revision, type: "up", x: 50, y: 92, button: "left" });
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.pendingSubmit?.url).toContain("/cors-denied"));
      const pending = (await service.liveOwnerStatus()).tabs[0].pendingSubmit!;
      await service.liveInput(tabId, { revision, type: "confirm", requestId: pending.id, send: true });
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.blockedManualRequest?.reason).toContain("OPTIONS HTTP 204"));
      expect(posts).toEqual(["OPTIONS /cors-denied"]);
    } finally { await service.liveControl(tabId, "close"); }
  }, 60_000);

  it("applies a navigable dynamic draft; an owner stop and a missing task both refuse actions", async () => {
    const input = { url: `${base}/draft`, taskId: "draft", caller: { agentId: "task:draft", taskId: "draft" }, include: { screenshot: true },
      steps: [{ action: "fill", selector: "#name", value: "Настройка" }, { action: "select", selector: "#color", label: "Бирюза" },
        { action: "check", selector: "#on", checked: true }, { action: "click", selector: "#expand" }, { action: "wait", selector: "#result" }] } satisfies Parameters<SnarkBrowserService["read"]>[0];
    const result = await service.read(input);
    expect(result.ok).toBe(true);
    expect(result.completed?.map(step => step.action)).toEqual(["fill", "select", "check", "click", "wait"]);
    expect(result.text).toContain("Настройки показаны");
    expect(result.screenshot?.file).toBeTruthy();
    const owner = await service.ownerBrowserStatus();
    expect(owner.journal).toEqual(expect.arrayContaining([expect.objectContaining({ task: "draft", action: "draft_snapshot", screenshot: result.screenshot?.file })]));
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

  it("reports blocked validation requests separately from successful field edits", async () => {
    const result = await service.read({
      url: base + "/dynamic-fields", taskId: "draft", caller: { agentId: "task:draft", taskId: "draft" },
      include: { aria: true },
      steps: [{ action: "fill", selector: "#phone", value: "123456" },
        { action: "fill", selector: "#telegram", value: "@fixture" },
        { action: "check", selector: "#radio", checked: true }],
    });
    expect(result.ok).toBe(true);
    expect(result.completed?.map(step => step.action)).toEqual(["fill", "fill", "check"]);
    expect(result.aria).toContain("+123456");
    expect(result.aria).toContain("@fixture");
    expect(result.diagnostics.blockedRequests).toEqual(expect.arrayContaining([
      expect.objectContaining({ url: base + "/validate" }),
    ]));
    expect(posts).toEqual([]);
  }, 60_000);

  it("keeps the same live DOM across calls and hands the real viewport to the owner", async () => {
    const task = { taskId: "draft", caller: { agentId: "mcp:fixture", taskId: "draft", token: "signed-fixture" } };
    const opened = await service.read({ ...task, browserMode: "shared", url: `${base}/draft`, imagePreview: true,
      steps: [{ action: "fill", selector: "#name", value: "Черновик" }, { action: "click", selector: "#expand" }],
      include: { screenshot: true } });
    expect(opened.ok).toBe(true);
    const tabId = opened.tab!.id;
    try {
      expect(opened.screenshot?.preview?.mimeType).toBe("image/png");
      const continuation = await service.read({ ...task, tabId, include: { aria: true } });
      expect(continuation.aria).toContain("Черновик");
      expect(continuation.text).toContain("Настройки показаны");
      expect((await service.liveFrame(tabId))?.subarray(0, 2)).toEqual(Buffer.from([255, 216]));
      const control = await service.liveControl(tabId, "take");
      expect(control.controller).toBe("owner");
      expect((await service.read({ ...task, tabId })).error?.code).toBe("owner_controlled");
      const input = { revision: control.revision } as const;
      await service.liveInput(tabId, { ...input, type: "down", x: 100, y: 17, button: "left" });
      await service.liveInput(tabId, { ...input, type: "up", x: 100, y: 17, button: "left" });
      await service.liveInput(tabId, { ...input, type: "key", key: "Control+a", phase: "press" });
      await service.liveInput(tabId, { ...input, type: "text", text: "Исправлено" });
      await service.liveControl(tabId, "release");
      expect((await service.read({ ...task, tabId, include: { aria: true } })).aria).toContain("Исправлено");
      await service.liveControl(tabId, "private");
      await expect(service.liveControl(tabId, "release")).rejects.toMatchObject({ code: "private_tab" });
      expect((await service.read({ ...task, tabId, include: { screenshot: true } })).screenshot).toBeUndefined();
    } finally { await service.liveControl(tabId, "close"); }
    expect((await service.read({ ...task, tabId })).error?.code).toBe("tab_lost");
  }, 60_000);

  it("isolates a live tab by task and releases its slot on caller cancellation", async () => {
    const controller = new AbortController();
    effects.signals.set("draft", controller.signal);
    const task = (id: string) => ({ taskId: id, caller: { agentId: "mcp:fixture", taskId: id, token: "signed-fixture" } });
    const opened = await service.read({ ...task("draft"), browserMode: "shared", url: `${base}/draft` });
    try {
      expect(opened.ok).toBe(true);
      const tabId = opened.tab!.id;
      expect((await service.read({ ...task("other"), tabId })).error?.code).toBe("tab_lost");
      const busy = await service.read({ ...task("other"), browserMode: "shared", url: `${base}/draft` });
      expect(busy.error?.code).toBe("tab_limit");
      controller.abort("Поручение отменено.");
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs).toHaveLength(0));
      const next = await service.read({ ...task("other"), browserMode: "shared", url: `${base}/draft` });
      expect(next.ok).toBe(true);
      await service.liveControl(next.tab!.id, "close");
    } finally {
      effects.signals.delete("draft");
      if (opened.tab && (await service.liveOwnerStatus()).tabs.some(tab => tab.id === opened.tab?.id)) {
        await service.liveControl(opened.tab.id, "close");
      }
    }
  }, 60_000);

  it("requires an explicit owner confirmation for the exact pending request and dispatches it once", async () => {
    const task = { taskId: "draft", caller: { agentId: "mcp:fixture", taskId: "draft", token: "signed-fixture" } };
    const opened = await service.read({ ...task, browserMode: "shared", url: `${base}/shared-form`,
      steps: [{ action: "fill", selector: "#name", value: "Тест" }] });
    expect(opened.ok).toBe(true);
    const tabId = opened.tab!.id;
    try {
      expect((await service.read({ ...task, tabId, steps: [{ action: "click", selector: "button" }] })).error?.code).toBe("submit_required");
      expect((await service.read({ ...task, tabId, include: { aria: true } })).aria).toContain("Тест");
      expect(posts).toEqual([]);
      const { revision } = await service.liveControl(tabId, "take");
      await service.liveInput(tabId, { revision, type: "down", x: 50, y: 92, button: "left" });
      await service.liveInput(tabId, { revision, type: "up", x: 50, y: 92, button: "left" });
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.pendingSubmit?.url).toBe(`${base}/submit`));
      const pending = (await service.liveOwnerStatus()).tabs[0].pendingSubmit!;
      expect(posts).toEqual([]);
      await service.liveInput(tabId, { revision, type: "confirm", requestId: pending.id, send: true });
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      expect(posts).toEqual(["POST /submit"]);
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.manualOutcome?.state).toBe("responded"));
      await expect(async () => service.liveInput(tabId, { revision, type: "confirm", requestId: pending.id, send: true })).rejects.toMatchObject({ code: "tab_lost" });
    } finally { await service.liveControl(tabId, "close"); }
  }, 60_000);

  it("requires owner confirmation for a public external form POST and dispatches it once", async () => {
    const task = { taskId: "manual-cross", caller: { agentId: "mcp:fixture", taskId: "manual-cross" } };
    const opened = await service.read({ ...task, browserMode: "shared", url: `${base}/shared-cross-origin`,
      steps: [{ action: "fill", selector: "#name", value: "Черновик" }] });
    expect(opened.ok).toBe(true);
    const tabId = opened.tab!.id;
    try {
      expect((await service.read({ ...task, tabId, steps: [{ action: "click", selector: "button" }] })).error?.code).toBe("submit_required");
      expect(posts).toEqual([]);
      const { revision } = await service.liveControl(tabId, "take");
      const click = async () => {
        await service.liveInput(tabId, { revision, type: "down", x: 50, y: 92, button: "left" });
        await service.liveInput(tabId, { revision, type: "up", x: 50, y: 92, button: "left" });
      };
      await click();
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.pendingSubmit?.url).toBe(`http://receiver.example:${port}/submit`));
      const rejected = (await service.liveOwnerStatus()).tabs[0].pendingSubmit!;
      expect(posts).toEqual([]);
      await service.liveInput(tabId, { revision, type: "confirm", requestId: rejected.id, send: false });
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.pendingSubmit).toBeUndefined());
      expect(posts).toEqual([]);
      await click();
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.pendingSubmit?.url).toBe(`http://receiver.example:${port}/submit`));
      const pending = (await service.liveOwnerStatus()).tabs[0].pendingSubmit!;
      expect(posts).toEqual([]);
      await service.liveInput(tabId, { revision, type: "confirm", requestId: pending.id, send: true });
      await vi.waitFor(() => expect(posts).toEqual(["POST /submit"]));
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.manualOutcome?.state).toBe("responded"));
      await expect(async () => service.liveInput(tabId, { revision, type: "confirm", requestId: pending.id, send: true })).rejects.toMatchObject({ code: "tab_lost" });
      expect(posts).toEqual(["POST /submit"]);
    } finally { await service.liveControl(tabId, "close"); }
  }, 60_000);

  it("preserves CORS preflight, request encoding and the actual response in Chromium", async () => {
    const task = { taskId: "manual-cors", caller: { agentId: "mcp:fixture", taskId: "manual-cors" } };
    const opened = await service.read({ ...task, browserMode: "shared", url: base + "/shared-cors",
      steps: [{ action: "fill", selector: "#name", value: "cors-fixture" }] });
    expect(opened.ok).toBe(true);
    const tabId = opened.tab!.id;
    try {
      const { revision } = await service.liveControl(tabId, "take");
      await service.liveInput(tabId, { revision, type: "down", x: 50, y: 92, button: "left" });
      await service.liveInput(tabId, { revision, type: "up", x: 50, y: 92, button: "left" });
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.pendingSubmit?.url).toContain("/cors-submit"));
      expect(posts).not.toContain("POST /cors-submit");
      const pending = (await service.liveOwnerStatus()).tabs[0].pendingSubmit!;
      await service.liveInput(tabId, { revision, type: "confirm", requestId: pending.id, send: true });
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.manualOutcome).toMatchObject({ state: "responded", status: 200 }));
      expect(posts).toEqual(["OPTIONS /cors-submit", "POST /cors-submit"]);
      await service.liveControl(tabId, "release");
      const result = await service.read({ ...task, tabId, include: { text: true } });
      expect(result.text).toContain("Принято");
    } finally { await service.liveControl(tabId, "close"); }
  }, 60_000);

  it("keeps a draft and refuses a second attempt after an unresolved redirect, including after restart", async () => {
    const task = { taskId: "manual-unknown", caller: { agentId: "mcp:fixture", taskId: "manual-unknown" } };
    const url = base + "/shared-unknown";
    async function attempt() {
      const opened = await service.read({ ...task, browserMode: "shared", url,
        steps: [{ action: "fill", selector: "#name", value: "fixture-before-unknown" }] });
      expect(opened.ok).toBe(true);
      const tabId = opened.tab!.id;
      const { revision } = await service.liveControl(tabId, "take");
      await service.liveInput(tabId, { revision, type: "down", x: 50, y: 92, button: "left" });
      await service.liveInput(tabId, { revision, type: "up", x: 50, y: 92, button: "left" });
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.pendingSubmit).toBeDefined());
      const pending = (await service.liveOwnerStatus()).tabs[0].pendingSubmit!;
      await service.liveInput(tabId, { revision, type: "confirm", requestId: pending.id, send: true });
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.manualOutcome?.state).toBe("unknown"));
      return tabId;
    }
    const first = await attempt();
    expect((await service.liveOwnerStatus()).tabs[0]?.manualOutcome).toMatchObject({ status: 307, redirectOrigin: base });
    expect(posts).toEqual(["POST /manual-unknown"]);
    if (process.platform === "win32") {
      await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.draftSaved).toBeDefined());
    }
    await service.liveControl(first, "close");
    await service.close();
    service = newService();
    const second = await attempt();
    try { expect(posts).toEqual(["POST /manual-unknown"]); }
    finally { await service.liveControl(second, "close"); }
  }, 60_000);

  it("keeps non-form external requests and private receivers blocked", async () => {
    const task = { taskId: "draft", caller: { agentId: "mcp:fixture", taskId: "draft" } };
    for (const path of ["/shared-cross-blocked", "/shared-private-receiver"]) {
      const opened = await service.read({ ...task, browserMode: "shared", url: base + path,
        steps: [{ action: "fill", selector: "#name", value: "Черновик" }] });
      expect(opened.ok).toBe(true);
      const tabId = opened.tab!.id;
      try {
        const { revision } = await service.liveControl(tabId, "take");
        await service.liveInput(tabId, { revision, type: "down", x: 50, y: 92, button: "left" });
        await service.liveInput(tabId, { revision, type: "up", x: 50, y: 92, button: "left" });
        await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.blockedManualRequest).toBeTruthy());
        expect((await service.liveOwnerStatus()).tabs[0]?.pendingSubmit).toBeUndefined();
        expect(posts).toEqual([]);
        await service.liveControl(tabId, "release");
        expect((await service.read({ ...task, tabId, include: { aria: true } })).aria).toContain("Черновик");
      } finally { await service.liveControl(tabId, "close"); }
    }
  }, 60_000);

  it.skipIf(process.platform !== "win32")("restores an encrypted form draft only on the same page without consent or secret fields", async () => {
    const api = Fastify();
    registerSnarkBrowserRoutes(api, () => service);
    const apiUrl = await api.listen({ port: 0, host: "127.0.0.1" }) + "/api/snarkbrowser/owner/live";
    vi.stubEnv("SNARKROUTE_LAUNCHER_TOKEN", "local-dpapi-test");
    const owner = async (path: string, data?: object) => {
      const response = await fetch(apiUrl + path, {
        method: data ? "POST" : "GET",
        headers: { authorization: "Bearer local-dpapi-test", ...(data ? { "content-type": "application/json" } : {}) },
        body: data && JSON.stringify(data),
      });
      const status = await response.json();
      expect(status.ok).toBe(true);
      return status;
    };
    try {
      const task = { taskId: "draft", caller: { agentId: "mcp:fixture", taskId: "draft" } };
      const url = base + "/shared-draft-recovery";
      const first = await service.read({ ...task, browserMode: "shared", url, steps: [
        { action: "fill", selector: "#tel", value: "1234567890" },
        { action: "fill", selector: "#telegram", value: "@draft_fixture" },
        { action: "check", selector: "#r2", checked: true },
        { action: "select", selector: "#level", label: "2" },
      ] });
      expect(first.ok).toBe(true);
      try {
        await vi.waitFor(async () => expect((await service.liveOwnerStatus()).tabs[0]?.draftSaved?.count).toBeGreaterThan(0), { timeout: 8000 });
        const { tab: { revision, draftSaved } } = await owner(`/${first.tab!.id}/control`, { control: "take" });
        const input = (event: object) => owner(`/${first.tab!.id}/input`, { revision, event });
        await input({ type: "down", x: 50, y: 30, button: "left" });
        await input({ type: "up", x: 50, y: 30, button: "left" });
        await input({ type: "text", text: "recovery-fixture" });
        await vi.waitFor(async () => {
          const saved = (await owner("")).tabs[0]?.draftSaved;
          expect(saved).toBeDefined();
          expect(saved?.at).not.toBe(draftSaved?.at);
        }, { timeout: 8000 });
      } finally { await service.liveControl(first.tab!.id, "close"); }
      await service.close();
      service = newService();
      const second = await service.read({ ...task, browserMode: "shared", url });
      expect(second.ok).toBe(true);
      try {
        const { tab: { revision } } = await owner(`/${second.tab!.id}/control`, { control: "take" });
        await owner(`/${second.tab!.id}/input`, { revision, event: { type: "restoreDraft" } });
        await service.liveControl(second.tab!.id, "release");
        const restored = await service.read({ ...task, tabId: second.tab!.id, include: { aria: true, form: true } });
        expect(restored.aria).toContain("recovery-fixture");
        expect(restored.aria).toContain("+1234567890");
        expect(restored.aria).toContain("@draft_fixture");
        expect(restored.form?.fields.find(f => f.name === "experience")?.options?.find(o => o.value === "advanced")?.selected).toBe(true);
        expect(restored.form?.fields.find(f => f.name === "consent")?.options?.some(o => o.selected)).toBeFalsy();
        expect(posts).toEqual([]);
      } finally { await service.liveControl(second.tab!.id, "close"); }
    } finally {
      await api.close();
      vi.unstubAllEnvs();
    }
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
