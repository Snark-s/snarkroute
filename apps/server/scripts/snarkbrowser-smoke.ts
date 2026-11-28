/**
 * Live acceptance of SnarkBrowser on the running SnarkRoute (127.0.0.1:4317) through a fresh MCP session,
 * the way any agent sees it. Real public sites, no model calls, no money, nothing is submitted.
 *
 *   tsx apps/server/scripts/snarkbrowser-smoke.ts          -> everything; report JSON and screenshots in data/snarkbrowser/smoke/
 *   tsx apps/server/scripts/snarkbrowser-smoke.ts form     -> only the Yandex Form
 *
 * Reads SNARKROUTE_MCP_TOKEN from the environment or the repo .env. Never prints the token.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const api = "http://127.0.0.1:4317";
const repo = join(import.meta.dirname, "..", "..", "..");
const env = (() => { try { return readFileSync(join(repo, ".env"), "utf8"); } catch { return ""; } })();
const token = process.env.SNARKROUTE_MCP_TOKEN?.trim() || /^SNARKROUTE_MCP_TOKEN=(.+)$/m.exec(env)?.[1]?.trim().replace(/^"|"$/g, "");
if (!token) throw new Error("SNARKROUTE_MCP_TOKEN is not configured");
const out = join(import.meta.dirname, "..", "data", "snarkbrowser", "smoke");
mkdirSync(out, { recursive: true });
const only = process.argv[2];
const report: Record<string, unknown> = { at: new Date().toISOString() };
const failures: string[] = [];
const check = (ok: boolean, label: string) => { console.log(`${ok ? "PASS" : "FAIL"} ${label}`); if (!ok) failures.push(label); };

const client = new Client({ name: "snarkbrowser-smoke", version: "1" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));

async function call(name: string, args: Record<string, unknown>, save?: string) {
  const started = Date.now();
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 }) as { content: Array<{ type: string; text?: string; data?: string }>; isError?: boolean };
  const body = JSON.parse(result.content.find(part => part.type === "text")?.text ?? "{}") as Record<string, any>;
  const image = result.content.find(part => part.type === "image");
  if (image?.data && save) writeFileSync(join(out, `${save}.jpg`), Buffer.from(image.data, "base64"));
  return { body, ms: Date.now() - started, image: Boolean(image), isError: result.isError === true };
}
const brief = (body: Record<string, any>) => { const r = body.result ?? body; return { ok: body.ok, method: body.method, code: r.error?.code ?? body.attempts?.at(-1)?.code, message: r.error?.message, status: r.diagnostics?.status ?? r.status, title: r.title, textChars: r.textChars, links: r.linksTotal, finalUrl: r.finalUrl, warnings: r.diagnostics?.warnings, fallbackReason: body.fallbackReason }; };

// 1. The main test: the Yandex Form.
const form = await call("snarkbrowser_form", { url: "https://forms.yandex.ru/u/6b098590de8ec34062c3df81/", screenshot: true, timeoutMs: 90_000 }, "yandex-form");
report.yandexForm = { ms: form.ms, ok: form.body.ok, form: form.body.form, formPages: form.body.formPages?.length, formNote: form.body.formNote, screenshot: form.body.screenshot, diagnostics: { status: form.body.diagnostics?.status, blocked: form.body.diagnostics?.blockedRequests?.length, warnings: form.body.diagnostics?.warnings } };
check(form.body.ok === true && /SPELLLENS/.test(form.body.form?.title ?? ""), "Yandex Form: title");
check((form.body.form?.fields?.length ?? 0) >= 6 && form.body.form.fields.every((field: any) => field.label && typeof field.required === "boolean"), "Yandex Form: questions with labels and required flags");
check(/PNG|MP4/.test(form.body.form?.description ?? "") && (form.body.form?.fileRequirements?.length ?? 0) > 0, "Yandex Form: description and file conditions");
check(form.image && Boolean(form.body.screenshot?.path), "Yandex Form: full-page screenshot");

if (only !== "form") {
  // 2. Static HTML: plain HTTP is enough.
  const plain = await call("web_read", { url: "https://httpbin.org/html" });
  report.staticPage = { ms: plain.ms, ...brief(plain.body), sample: String(plain.body.result?.text ?? "").slice(0, 200) };
  check(plain.body.ok && plain.body.method === "fetch", "static page read by plain HTTP without the browser");

  // 3. JavaScript-rendered page: Swagger UI of httpbin builds its whole content in the browser.
  const spa = await call("web_read", { url: "https://httpbin.org/" });
  report.dynamicPage = { ms: spa.ms, ...brief(spa.body), sample: String(spa.body.result?.text ?? "").slice(0, 300) };
  check(spa.body.ok && spa.body.method === "browser" && /HTTP Methods|Request inspection/i.test(String(spa.body.result?.text ?? "")), "dynamic JS page: automatic fallback to SnarkBrowser renders the script-built content");

  // 4. The owner's two sites.
  for (const [key, url] of [["artists", "https://artists.ru/projects/ostanovka-v-dolgom-puti-195301"], ["portfolio", "https://snark.myportfolio.com/root-and-crown-from-earth-to-stars"]] as const) {
    const page = await call("snarkbrowser_read", { url, include: { text: true, links: true, screenshot: true }, scroll: true, timeoutMs: 90_000 }, key);
    report[key] = { ms: page.ms, ...brief(page.body), headings: page.body.headings?.slice(0, 12), sample: String(page.body.text ?? "").slice(0, 1500), screenshot: page.body.screenshot && { ...page.body.screenshot } };
    check(page.body.ok && (page.body.textChars ?? 0) > 100, `${key}: text extracted`);
    const web = await call("web_read", { url });
    report[`${key}WebRead`] = { ms: web.ms, ...brief(web.body) };
  }

  // 5. Unreachable pages.
  const dns = await call("web_read", { url: "https://snarkbrowser-no-such-domain-29112026.ru/" });
  report.unknownDomain = brief(dns.body);
  check(!dns.body.ok && /dns_error/.test(JSON.stringify(dns.body.attempts)), "unknown domain → dns_error");
  const missing = await call("snarkbrowser_read", { url: "https://httpbin.org/status/404" });
  report.http404 = brief(missing.body);
  check(missing.body.error?.code === "http_error" && missing.body.diagnostics?.status === 404, "HTTP 404 → http_error with status");
  const refused = await call("snarkbrowser_read", { url: "https://httpbin.org/status/403" });
  report.http403 = brief(refused.body);
  check(refused.body.error?.code === "access_restricted", "HTTP 403 → access_restricted");

  // 6. Endless loading.
  const slow = await call("snarkbrowser_read", { url: "https://httpbin.org/delay/10", timeoutMs: 5000 });
  report.endlessLoading = { ms: slow.ms, ...brief(slow.body), loadState: slow.body.diagnostics?.loadState };
  check(slow.body.error?.code === "timeout" && slow.ms < 15_000, "endless loading → timeout within the limit");

  // 7. Concurrent requests (3 slots, the rest queue).
  const urls = ["https://example.com/", "https://httpbin.org/html", "https://www.iana.org/help/example-domains", "https://httpbin.org/", "https://example.org/", "https://httpbin.org/links/5/0"];
  const startedAll = Date.now();
  const parallel = await Promise.all(urls.map(url => call("snarkbrowser_read", { url, include: { text: true, links: false } })));
  report.concurrent = { totalMs: Date.now() - startedAll, results: parallel.map((entry, index) => ({ url: urls[index], ok: entry.body.ok, code: entry.body.error?.code, ms: entry.ms, queuedMs: entry.body.diagnostics?.timing?.queuedMs })) };
  check(parallel.every(entry => entry.body.ok), "6 concurrent requests all succeed");
  check(parallel.some(entry => (entry.body.diagnostics?.timing?.queuedMs ?? 0) > 0), "concurrent requests above the slot limit waited in the queue");

  // 8. Forbidden local resources.
  const forbidden: Record<string, unknown> = {};
  for (const url of ["http://127.0.0.1:4317/api/health", "http://localhost/", "file:///C:/Windows/win.ini", "http://169.254.169.254/latest/meta-data/", "http://192.168.0.1/", "https://127.0.0.1.nip.io/", "http://[::1]/"]) {
    const result = url.startsWith("file:") ? await client.callTool({ name: "snarkbrowser_read", arguments: { url } }).then(r => ({ body: JSON.parse((r.content as any)[0].text), isError: r.isError })) : await call("snarkbrowser_read", { url });
    forbidden[url] = result.body.error?.code ?? (result.isError ? "rejected_by_schema" : "REACHED");
  }
  const probe = await call("snarkbrowser_evaluate", { url: "https://example.com/", script: "(async () => { const out = {}; for (const u of ['https://127.0.0.1.nip.io/', 'https://10.0.0.1.nip.io/', 'https://localhost/']) { try { await fetch(u, { mode: 'no-cors' }); out[u] = 'REACHED'; } catch (e) { out[u] = 'blocked'; } } return out; })()" });
  forbidden.fromPage = { script: probe.body.scriptResult, failed: probe.body.diagnostics?.failedRequests, blocked: probe.body.diagnostics?.blockedRequests };
  report.forbidden = forbidden;
  check(Object.entries(forbidden).filter(([key]) => key !== "fromPage").every(([, code]) => code !== "REACHED"), "local and private addresses refused");
  check(!JSON.stringify(probe.body.scriptResult ?? {}).includes("REACHED"), "page JavaScript cannot reach local/private addresses");

  // 9. Recovery after Chromium is killed.
  const headers = { Authorization: `Bearer ${token}`, "x-snarkroute-agent": "snarkbrowser-smoke" };
  const before = await (await fetch(`${api}/api/snarkbrowser/status`, { headers })).json() as any;
  const killed = await (await fetch(`${api}/api/snarkbrowser/kill-browser`, { method: "POST", headers })).json() as any;
  await new Promise(resolve => setTimeout(resolve, 2000));
  const recovered = await call("snarkbrowser_read", { url: "https://example.com/" });
  const after = await (await fetch(`${api}/api/snarkbrowser/status`, { headers })).json() as any;
  report.crashRecovery = { killed, crashesBefore: before.stats?.crashes, crashesAfter: after.stats?.crashes, launchesBefore: before.stats?.launches, launchesAfter: after.stats?.launches, recoveredOk: recovered.body.ok, ms: recovered.ms };
  check(killed.killed === true && recovered.body.ok && after.stats.crashes === before.stats.crashes + 1, "Chromium killed → next request relaunches and succeeds");
  report.status = after;
}

await client.close();
report.failures = failures;
writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
console.log(`report: ${join(out, "report.json")}`);
if (failures.length) { console.log(`FAILED: ${failures.join("; ")}`); process.exitCode = 1; }
