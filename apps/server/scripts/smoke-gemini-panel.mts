/**
 * Live check of the Workshop Gemini panel: the real routes in a real server, the real built UI in real Chrome.
 *
 *   node apps/server/node_modules/.bin/tsx apps/server/scripts/smoke-gemini-panel.mts            # local stand-in for Google
 *   node apps/server/node_modules/.bin/tsx apps/server/scripts/smoke-gemini-panel.mts --live     # real read-only /models of Google
 *
 * It never generates anything: the only Google request it may make is the read-only model listing, and the
 * check fails loudly if any `:generateContent` call is attempted. The stand is isolated — its own data
 * directory, its own queue, its own owner session — so the running Workshop, its budget and its tasks are
 * untouched. `--live` needs a real GEMINI_API_KEY in the repository .env and sends nothing but that listing.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import Fastify from "fastify";
import { chromium } from "playwright-core";
import { startAgentOps, type AgentOps } from "../src/agent-ops/index";
import { ActivityMonitor } from "../src/agent-ops/activity";
import { OwnerLoginCodes, ownerEpoch, registerAgentOpsRoutes } from "../src/routes/agent-ops";
import { registerGeminiWorkshopRoutes } from "../src/routes/gemini-workshop";
import { GEMINI_PAID_CONFIRM, GEMINI_PAID_KEY_ENV } from "../src/routes/gemini-workshop-policy";

const live = process.argv.includes("--live");
const repoRoot = resolve(import.meta.dirname, "../../..");
const reportDirectory = resolve(process.env.GEMINI_SMOKE_OUTPUT || join(repoRoot, "reports/gemini-panel"));
/** Exactly the ids the adapter claims; the stand-in lists them plus models the panel must leave as «обнаружена». */
const ADAPTER_IDS = [
  "gemini-4-neon", "gemini-4-carbon", "gemini-helium",
  "gemini-3.1-pro-preview", "gemini-3.8-flash", "gemini-3.5-flash-lite",
  "gemini-3-pro-image-preview", "gemini-3-pro-image", "gemini-3.1-flash-image-preview",
  "gemini-3.1-flash-image", "gemini-3.1-flash-lite-image"
];
const EXTRA_IDS = ["veo-3.1-generate-preview", "gemini-embedding-001", "gemini-2.5-flash"];
const lines: string[] = [];
const failures: string[] = [];
let generationAttempts = 0;
let listingCalls = 0;

function note(text: string) { lines.push(text); console.log(text); }
function check(ok: boolean, text: string) {
  note(`${ok ? "OK  " : "FAIL"} ${text}`);
  if (!ok) failures.push(text);
}

async function freePort(): Promise<number> {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address() as { port: number };
  await new Promise(done => socket.close(done));
  return port;
}

async function repoEnvValue(name: string): Promise<string | undefined> {
  const text = await readFile(join(repoRoot, ".env"), "utf8").catch(() => "");
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (match?.[1] === name) return match[2].trim().replace(/^["']|["']$/g, "");
  }
  return undefined;
}

/** Google stand-in: only the read-only listing answers; a generation attempt is recorded and refused. */
function installStandIn() {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes("generativelanguage.googleapis.com")) return real(input as RequestInfo, init);
    if (url.includes(":generateContent")) {
      generationAttempts += 1;
      throw new Error("Проверка запрещает генерацию: панель не должна вызывать generateContent сама.");
    }
    listingCalls += 1;
    const models = [
      ...ADAPTER_IDS.map(id => ({ name: `models/${id}`, displayName: id, supportedGenerationMethods: ["generateContent"], inputTokenLimit: 1_048_576, outputTokenLimit: 65_536 })),
      { name: "models/veo-3.1-generate-preview", displayName: "Veo 3.1", supportedGenerationMethods: ["predictLongRunning"] },
      { name: "models/gemini-embedding-001", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
      { name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash", supportedGenerationMethods: ["generateContent"] }
    ];
    return new Response(JSON.stringify({ models }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

/** The real listing, watched for the same forbidden call. */
function watchLiveCalls() {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("generativelanguage.googleapis.com")) {
      if (url.includes(":generateContent")) { generationAttempts += 1; throw new Error("Проверка запрещает генерацию."); }
      listingCalls += 1;
    }
    return real(input as RequestInfo, init);
  }) as typeof fetch;
}

const stand = await mkdtemp(join(tmpdir(), "gemini-panel-stand-"));
const uiDirectory = join(stand, "ui");
process.env.SNARKROUTE_SERVER_DATA_DIR = join(stand, "data");
const paidKey = live ? (await repoEnvValue(GEMINI_PAID_KEY_ENV))?.trim() : `AIza${"S".repeat(16)}stand-in`;
if (live && !paidKey) throw new Error(`--live требует ${GEMINI_PAID_KEY_ENV} в .env репозитория.`);
process.env[GEMINI_PAID_KEY_ENV] = paidKey;
const freeKey = live ? (await repoEnvValue("GEMINI_FREE_API_KEY"))?.trim() ?? "" : "";
process.env.GEMINI_FREE_API_KEY = freeKey;
const secrets = [paidKey!, freeKey].filter(Boolean);
const port = await freePort();
const origin = `http://127.0.0.1:${port}`;

let ops: AgentOps | undefined;
const app = Fastify({ logger: false });
const browser = await chromium.launch({ channel: "chrome", headless: !process.env.GEMINI_SMOKE_HEADED });
try {
  note(`# Живая проверка панели Gemini${live ? " (живой список Google)" : " (локальная подмена перечня Google)"}`);
  note(`Начало: ${new Date().toISOString()} · стенд ${origin}`);

  // 1. The real UI, built against this stand so the page and the API share one origin.
  const build = spawn(process.execPath, [join(repoRoot, "apps/launcher/node_modules/vite/bin/vite.js"), "build", "--outDir", uiDirectory, "--emptyOutDir"], {
    cwd: join(repoRoot, "apps/launcher"), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, VITE_API_BASE_URL: origin }
  });
  build.stdout.on("data", () => {});
  build.stderr.on("data", data => process.stderr.write(data));
  const [buildCode] = await once(build, "exit");
  check(buildCode === 0, `интерфейс Мастерской собран для стенда (vite build → ${uiDirectory})`);

  // 2. The real routes, with an isolated queue that holds no real task, budget or secret.
  if (live) watchLiveCalls(); else installStandIn();
  ops = await startAgentOps({
    directory: join(stand, "queue"), workspaceRoots: [stand], adapters: [], automaticTaskProcessing: false,
    activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 0, processes: [], renders: [] }), 60_000)
  });
  const codes = new OwnerLoginCodes();
  registerAgentOpsRoutes(app, { ops: Promise.resolve(ops), codes });
  await registerGeminiWorkshopRoutes(app);
  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith("/api/")) return reply.code(404).send({ ok: false, error: "not found" });
    const path = decodeURIComponent(request.url.split("?")[0]);
    const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png", ".webmanifest": "application/manifest+json" };
    const file = await readFile(join(uiDirectory, path)).catch(() => undefined);
    if (file) return reply.type(types[extname(path)] ?? "application/octet-stream").send(file);
    return reply.type("text/html").send(await readFile(join(uiDirectory, "index.html")));
  });
  await app.listen({ port, host: "127.0.0.1" });
  const session = ops.registry.issueOwnerSession(10 * 60_000, ownerEpoch(ops));
  const owner = { "x-snarkroute-owner-session": session, origin };

  const call = async (method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = owner) => {
    const response = await fetch(`${origin}/api/workshop/gemini/${path}`, {
      method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60_000)
    });
    return { status: response.status, text: await response.clone().text(), body: await response.json().catch(() => ({})) as Record<string, any> };
  };

  // 3. The guard, live over HTTP rather than injected.
  const guarded = await call("GET", "status", undefined, { origin });
  check(guarded.status === 403, `без сессии владельца статус закрыт (HTTP ${guarded.status})`);

  const status = await call("GET", "status");
  check(status.status === 200 && status.body.ok === true, `владелец видит статус (HTTP ${status.status})`);
  check(status.body.channels?.paid?.configured === true, "платный канал: ключ настроен и так и подписан");
  const freeModels: string[] = (status.body.channels?.free?.models ?? []).map((item: any) => item.id);
  check(status.body.channels?.free?.selectable === Boolean(freeKey) && freeModels.length > 0 === Boolean(freeKey), `бесплатный канал: ${status.body.channels?.free?.status}, ${freeModels.join(", ") || status.body.channels?.free?.note}`);
  check(status.body.budget?.limitSet === false, "недельный лимит на стенде не задан — платный вызов обязан быть заблокирован");
  const unsupported = (status.body.modalities ?? []).filter((item: any) => item.status === "unsupported").map((item: any) => item.id);
  check(unsupported.join(",") === "tts", `невозможные модальности помечены честно: ${unsupported.join(", ")}`);

  // 4. The full read-only listing and its three availability states.
  const models = await call("GET", "models");
  check(models.status === 200, `живой перечень получен (HTTP ${models.status})`);
  const rows: any[] = models.body.models ?? [];
  const supported = rows.filter(row => row.availability !== "discovered").map(row => row.id).sort();
  const discovered = rows.filter(row => row.availability === "discovered").map(row => row.id);
  check(rows.length > ADAPTER_IDS.length, `перечень шире каталога: ${rows.length} моделей Google, из них ${supported.length} поддержаны адаптером`);
  check(ADAPTER_IDS.every(id => supported.includes(id)), `точные ID поддержаны: ${supported.join(", ")}`);
  check(discovered.length > 0, `остальные остаются «обнаружена» без обещаний: ${discovered.slice(0, 6).join(", ")}`);
  check(rows.every(row => row.availability !== "verified"), "ни одна модель не помечена «проверена вызовом» без вызова");
  const unknownPriced = rows.filter(row => row.price?.status === "unknown").map(row => row.id);
  const confirmedPriced = rows.filter(row => row.price?.status !== "unknown").map(row => `${row.id} (${row.price.status})`);
  check(confirmedPriced.length > 0, `подтверждённые цены: ${confirmedPriced.join(", ") || "нет"}`);
  check(unknownPriced.length > 0, `цена неизвестна и так и написана: ${unknownPriced.length} моделей`);
  check(!secrets.some(secret => models.text.includes(secret)) && !/AIza[0-9A-Za-z_-]{10,}/.test(models.text), "ключ в ответе перечня не встречается");

  // 5. Money: an estimate costs nothing, and a paid call is refused without a limit.
  const estimate = await call("POST", "chat/estimate", { channel: "paid", model: "gemini-3.8-flash", prompt: "Привет, посчитай стоимость", maxTokens: 256 });
  check(estimate.status === 200 && estimate.body.estimatedUsd > 0, `оценка запроса: ${estimate.body.estimatedUsd} ${estimate.body.price?.currency}`);
  check(estimate.body.allowed === false, `платный запуск заблокирован: ${estimate.body.reason}`);
  const unpriced = await call("POST", "image/estimate", { channel: "paid", model: "gemini-3-pro-image", prompt: "кот" });
  check(unpriced.body.allowed === false && unpriced.body.estimatedUsd > 0.1, `картинка посчитана (${unpriced.body.estimatedUsd} USD), но без лимита заблокирована: ${unpriced.body.reason}`);
  const noPage = await call("POST", "image/estimate", { channel: "paid", model: "gemini-3-pro-image-preview", prompt: "кот" });
  check(noPage.body.allowed === false && noPage.body.price?.status === "unknown", `модель не со страницы цен заблокирована: ${noPage.body.reason}`);
  const chat = await call("POST", "chat", { channel: "paid", model: "gemini-3.8-flash", prompt: "Привет", maxTokens: 64, confirm: GEMINI_PAID_CONFIRM });
  check(chat.status === 402, `даже с подтверждающей фразой платный чат отклонён (HTTP ${chat.status}): ${chat.body.error}`);
  const freeRun = await call("POST", "chat", { channel: "free", model: "gemini-3.8-flash", prompt: "Привет", maxTokens: 64 });
  check(freeRun.status >= 400 && /ключ|недоступен|Бесплатно доступны/i.test(String(freeRun.body.error)), `бесплатный канал не падает на платный ключ: ${freeRun.body.error}`);

  // 5b. A weekly envelope that cannot be read at all: the panel must stay open and honest, not blank.
  const realSpendStatus = ops.providerSpend.status.bind(ops.providerSpend);
  ops.providerSpend.status = (async () => { throw new Error("Служба задач останавливается."); }) as typeof ops.providerSpend.status;
  const blind = await call("GET", "status");
  check(blind.status === 200 && blind.body.ok === true, `статус отвечает и с нечитаемым конвертом (HTTP ${blind.status}), а не роняет всю страницу`);
  check(blind.body.budget?.available === false && /не читается/.test(String(blind.body.budget?.note)),
    `конверт честно помечен неизвестным: ${blind.body.budget?.note}`);
  const blindRun = await call("POST", "chat", { channel: "paid", model: "gemini-3.8-flash", prompt: "Привет", maxTokens: 64, confirm: GEMINI_PAID_CONFIRM });
  check(blindRun.status === 402 && /конверт/.test(String(blindRun.body.error)), `платный запуск при нечитаемом конверте отклонён: ${blindRun.body.error}`);
  ops.providerSpend.status = realSpendStatus;
  check((await call("GET", "status")).body.budget?.available === true, "как только конверт снова читается, статус перестаёт быть неизвестным");

  // 6. The real page in real Chrome.
  const page = await browser.newPage({ viewport: { width: 1480, height: 1200 } });
  const pageErrors: string[] = [];
  const requests: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("request", request => requests.push(`${request.method()} ${request.url()}`));
  await page.goto(`${origin}/gemini`, { waitUntil: "domcontentloaded" });
  await page.locator(".geminiPage").waitFor({ timeout: 20_000 });
  check(requests.every(entry => !entry.includes("/gemini/chat") && !entry.includes("/gemini/image")),
    "страница без входа владельца не отправляет ни одного запроса к чату или изображениям");
  await page.evaluate(token => localStorage.setItem("snarkroute.ownerSession", token), session);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".geminiChannels").waitFor({ timeout: 20_000 });
  await page.locator(".geminiTabs button", { hasText: "Живой список моделей" }).click();
  await page.locator(".geminiTable tbody tr").nth(1).waitFor({ timeout: 30_000 });
  const tableRows = await page.locator(".geminiTable tbody tr").count();
  check(tableRows === rows.length, `таблица показывает весь перечень: ${tableRows} строк`);
  const text = await page.locator(".geminiPage").innerText();
  check(/обнаружена/.test(text) && /поддержана адаптером/.test(text), "в таблице видны состояния «обнаружена» и «поддержана адаптером»");
  check(/цена неизвестна/.test(text), "неизвестная цена подписана прямо в таблице");
  await page.locator(".geminiAbout summary").click();
  check(/Google AI Pro/.test(await page.locator(".geminiAbout").innerText()), "про кредиты подписки и бесплатный канал сказано на странице");
  await page.locator(".geminiAbout summary").click();
  check(!secrets.some(secret => text.includes(secret)) && !/AIza[0-9A-Za-z_-]{10,}/.test(text), "ключ на странице не показан");
  check(pageErrors.length === 0, `ошибок страницы нет${pageErrors.length ? `: ${pageErrors.join("; ")}` : ""}`);
  await page.screenshot({ path: join(reportDirectory, live ? "panel-live-catalog.png" : "panel-stand-catalog.png"), fullPage: true });
  await page.locator(".geminiTabs button", { hasText: "Чат и вложения" }).click();
  await page.locator(".geminiPrimary").waitFor({ timeout: 10_000 });
  await page.locator(".geminiComposer textarea").fill("Проверка интерфейса без запуска");
  // The estimate is a server round-trip of its own: the page must show a real sum, not an invented one.
  const estimateLine = page.locator(".geminiPrice");
  await estimateLine.filter({ hasText: /\d+\.\d{4}\s*USD/ }).waitFor({ timeout: 20_000 }).catch(() => undefined);
  const estimateText = await estimateLine.innerText();
  check(/\d+\.\d{4}\s*USD/.test(estimateText), `интерфейс показал посчитанную сервером стоимость: ${estimateText.split("·")[0].trim()}`);
  check(await page.locator(".geminiComposer input[type=checkbox]").count() === 0, "галочки перед платным запросом нет");
  // A picture pasted from the clipboard or dropped on the page becomes an attachment.
  for (const kind of ["paste", "drop"]) {
    await page.evaluate(type => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array([137, 80, 78, 71])], type + ".png", { type: "image/png" }));
      window.dispatchEvent(type === "paste"
        ? new ClipboardEvent("paste", { clipboardData: data, cancelable: true })
        : new DragEvent("drop", { dataTransfer: data, cancelable: true }));
    }, kind);
  }
  await page.locator(".geminiThumbs figure").nth(1).waitFor({ timeout: 5_000 }).catch(() => undefined);
  check(await page.locator(".geminiThumbs figure").count() === 2, "картинка добавляется вставкой и перетаскиванием");
  await page.locator(".geminiFileButton input").setInputFiles([
    { name: "doc.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7 << /Type /Page >>") },
    { name: "shader.glsl", mimeType: "", buffer: Buffer.from("void main(){}") }
  ]);
  await page.locator(".geminiThumbs figure").nth(3).waitFor({ timeout: 5_000 }).catch(() => undefined);
  check(await page.locator(".geminiThumbs figure").count() === 4, "PDF и текстовый файл прикладываются");
  await page.locator(".geminiPrice").filter({ hasText: /USD/ }).waitFor({ timeout: 20_000 }).catch(() => undefined);
  check(/USD/.test(await page.locator(".geminiPrice").innerText()), "сервер принял и оценил запрос с файлами");
  await page.locator(".geminiFullButton").click();
  check(await page.locator(".geminiPage--full").count() === 1 && !(await page.locator(".geminiChannels").isVisible()), "на всё окно остаётся только разговор");
  await page.screenshot({ path: join(reportDirectory, "panel-full.png") });
  await page.locator(".geminiFullButton").click();
  check(await page.locator(".geminiChannels").isVisible(), "свернуть возвращает обычный вид");
  await page.screenshot({ path: join(reportDirectory, live ? "panel-live-chat.png" : "panel-stand-chat.png"), fullPage: true });
  check(await page.locator(".geminiPrimary").isDisabled(),
    `без недельного лимита кнопка заблокированной: ${(await page.locator(".geminiBlocked").innerText().catch(() => "")) || "нет причины"}`);
  const chatRequests = requests.filter(entry => /\/gemini\/(chat|image)$/.test(entry));
  check(chatRequests.length === 0, `за весь сеанс интерфейса не отправлено ни одного запроса на генерацию (${requests.length} запросов всего)`);
  check(generationAttempts === 0, "к generateContent панель не обращалась ни разу");
  note(`Запросов к перечню моделей Google: ${listingCalls}${live ? " (настоящих, read-only)" : " (к локальной подмене)"}`);
  await page.close();
} finally {
  await browser.close().catch(() => undefined);
  await app.close().catch(() => undefined);
  ops?.close();
  await ops?.tasks.drain().catch(() => undefined);
  await ops?.store.flush().catch(() => undefined);
  await mkdir(reportDirectory, { recursive: true });
  await writeFile(join(reportDirectory, live ? "live-check.md" : "stand-check.md"), `${lines.join("\n")}\n\nИтог: ${failures.length === 0 ? "все проверки пройдены" : `не пройдено ${failures.length}`}\n`, "utf8");
  await rm(stand, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
}
if (failures.length > 0) {
  console.error(`Не пройдено ${failures.length}:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`Все проверки пройдены. Отчёт: ${reportDirectory}`);
