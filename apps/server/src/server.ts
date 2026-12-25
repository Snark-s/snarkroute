import { buildServer } from "./app";
import type { FastifyInstance } from "fastify";
import { localServicePort } from "./services/local-service-endpoints";
import { attachSentinel, workshopDiagnostics } from "./services/sentinel-runtime";
import { agentOpsInstance } from "./agent-ops";
import { operationDiagnostics } from "./services/sentinel-operations";
import { versionDiagnostics } from "./services/workshop-version";
import { repoRoot } from "./services/system-update";
import { serverResponsiveness } from "./services/server-responsiveness";
import { registryDrift } from "./services/workshop-components";
import { autonomousApps } from "./services/autonomous-apps";
import { workshopApply } from "./services/workshop-apply-runtime";
import { partnerOutreachJob } from "./buzha/partner-outreach-schedule";
import { outreachMode, sharedPartnerOutreach } from "./buzha/partner-outreach";
import { outreachBridgeOf } from "./routes/buzha-agent";
import { snarkBridgeWatchJob } from "./services/snarkbridge-watch";
// Local mode has one port authority. API_PORT may only confirm, never override it.
const declaredPort = localServicePort("snarkroute");
if (process.env.API_PORT?.trim() && Number(process.env.API_PORT) !== declaredPort) {
  throw new Error("API_PORT conflicts with SnarkRoute service-endpoints.json");
}
export const port = declaredPort;
if (process.env.HOST?.trim() && process.env.HOST.trim() !== "127.0.0.1") {
  throw new Error("HOST conflicts with SnarkRoute loopback service registry");
}
export const host = "127.0.0.1";
export function startServer() {
  const app = buildServer();
  if (!attachLauncherLifetime(app)) return app;
  attachSentinel(app, { diagnostics: async () => {
    const [health, versions, ops, registries] = await Promise.all([
      workshopDiagnostics(), versionDiagnostics(repoRoot()), agentOpsInstance()?.catch(() => undefined),
      registryDrift(repoRoot(), Object.fromEntries(Object.values(autonomousApps).map(app => [app.id, app.port]))),
    ]);
    const operations = operationDiagnostics(ops && {
      tasks: ops.tasks.list({ limit: Infinity }), incomplete: !!ops.tasks.startupIssues(),
      locks: ops.locks.list(), jobs: ops.scheduler.list().jobs,
    });
    return { ...health, ...versions, ...operations, registries, responsiveness: serverResponsiveness() };
  }, clock: async job => {
    // E2: the Sentinel pulse runs on the Workshop clock (agent_schedules: sentinel).
    const ops = await agentOpsInstance()?.catch(() => undefined);
    if (!ops) return false;
    ops.scheduler.register({ id: "sentinel", title: "Смотритель: пульс плиток, подъём Шорька/Фабрики/Бужи, passport-check", owner: "system",
      cadence: { everyMs: job.everyMs }, firstDelayMs: job.firstDelayMs, class: "light",
      note: "Проверка паспорта — раз в сутки внутри прохода. Без общего такта Смотритель идёт по своему таймеру.", run: job.run });
    return true;
  } });
  // The owner's partner mailing, moved from ChatGPT Automations (28.11.2026), runs on the same Workshop clock.
  void agentOpsInstance()?.then(ops => {
    if (!ops) return;
    // Owner, 02.12.2026: every half hour check SnarkBridge and restart it when it does not answer.
    ops.scheduler.register(snarkBridgeWatchJob({
      restart: async reason => (await import("./agent-ops/service-restart")).serviceRestart(() => ops.tasks.list({ limit: 10000 })).watchRestart(reason),
      notify: (subject, body) => ops.mail.send(ops.registry.app("secretary", "Секретарь"), { to: "owner", subject, body })
    }));
    // 29.11.2026: a day ChatGPT took through SnarkBridge is not submitted to the queue (no Codex spent, one writer a day),
    // and a day task left without an executor is told to the owner instead of waiting silently.
    const bridge = outreachBridgeOf(ops);
    const job = partnerOutreachJob({ submit: (identity, input, internal) => ops.buzha.submitTrusted(identity, input, internal), identity: () => ops.registry.app("buzha", "Бужа"), claimed: day => bridge.claimed(day) });
    ops.scheduler.register(job);
    // Persistent queue uses the existing Workshop clock; no second scheduler or sleeping model.
    ops.scheduler.register({ id: "partner.outreach.dispatch", title: "Рассылка: отправка очереди с интервалом 30 минут", owner: "app:buzha", cadence: { everyMs: 60_000 }, class: "light",
      firstDelayMs: 30_000, enabled: () => outreachMode() === "scheduled" && process.env.PARTNER_OUTREACH_ENABLED !== "0",
      run: async () => { try { return await sharedPartnerOutreach().dispatchDue(); } finally { await bridge.refreshDispatchReport(); } }, note: "Одна попытка за такт, минимум 30 минут между отправками, общий журнал и повторная сверка Gmail." });
    ops.scheduler.register({ id: "partner.outreach.watch", title: "Рассылка: сказать владельцу, если ChatGPT не взял день к 15:00 МСК", owner: "app:secretary", cadence: { everyMs: 15 * 60_000 }, class: "light",
      firstDelayMs: 60_000, enabled: () => outreachMode() === "scheduled" && process.env.PARTNER_OUTREACH_ENABLED !== "0", run: () => bridge.watch(), note: "Письмо Секретаря владельцу, не чаще раза в сутки; молчит, если день взял ChatGPT." });
    // 25.12.2026: a partner's answer without the owner's reply or a draft for three days is told to him once.
    ops.scheduler.register({ id: "partner.outreach.replies", title: "Рассылка: ответы партнёров без продолжения больше трёх суток", owner: "app:secretary", cadence: { everyMs: 60 * 60_000 }, class: "light",
      firstDelayMs: 5 * 60_000, enabled: () => process.env.PARTNER_OUTREACH_ENABLED !== "0", run: () => bridge.watchReplies(), note: "Чтение цепочек не чаще раза в 6 часов; одно письмо Секретаря на ответ; ничего не отправляет партнёрам." });
  }).catch(error => app.log.error(error));
  const listening = listenWithPortRetry(app, { port, host }).catch((error) => {
    app.log.error(error);
    process.exit(1);
  });
  // After start, never during it (D-19: wiring the restart inside agent-ops start hung every request).
  void Promise.allSettled([listening, agentOpsInstance()]).then(preloadRestartPath).catch(error => app.log.error(error));
  // D-37: the owner's remote panel, if he switched it on; its companion process is replaced on every start.
  void Promise.all([listening, agentOpsInstance()]).then(async ([, ops]) => { if (ops) await (await import("./pult/service")).pultService().start(); }).catch(error => app.log.error(error));
  // The run that replaced this server is finished by its successor, once the queue is readable again.
  void Promise.all([listening, agentOpsInstance()]).then(([, ops]) => ops && workshopApply(ops).resume()).catch(error => app.log.error(error));
  return app;
}

/** Keeps the restart available after newer code is merged on disk under this running server. */
export async function preloadRestartPath(): Promise<void> {
  await (await import("./agent-ops/service-restart")).preloadRestart();
}

export const LISTEN_EADDRINUSE_RETRIES = 10;
export const LISTEN_EADDRINUSE_DELAY_MS = 500;

type ListenRetryOptions = {
  port: number;
  host: string;
  retries?: number;
  delayMs?: number;
  wait?: (ms: number) => Promise<void>;
};

function isAddressInUseError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "EADDRINUSE";
}

/** Give a just-shutdown process time to release the API socket before failing startup. */
export async function listenWithPortRetry(app: FastifyInstance, options: ListenRetryOptions): Promise<string> {
  const retries = options.retries ?? LISTEN_EADDRINUSE_RETRIES;
  const delayMs = options.delayMs ?? LISTEN_EADDRINUSE_DELAY_MS;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await app.listen({ port: options.port, host: options.host });
    } catch (error) {
      if (!isAddressInUseError(error) || attempt >= retries) throw error;
      await wait(delayMs);
    }
  }
}

/** Owned API processes close their existing jobs/routes if the launcher dies. */
export function attachLauncherLifetime(app: FastifyInstance, channel = process): boolean {
  if (!process.env.SNARKROUTE_LAUNCHER_TOKEN || !channel.send) return true;
  let closing = false;
  const disconnect = () => {
    if (closing) return; closing = true;
    void app.close().then(() => channel.exit(0)).catch(error => app.log.error(error));
  };
  channel.once("disconnect", disconnect);
  channel.once("SIGINT", disconnect); channel.once("SIGTERM", disconnect);
  app.addHook("onClose", async () => {
    channel.off("disconnect", disconnect); channel.off("SIGINT", disconnect); channel.off("SIGTERM", disconnect);
  });
  if (!channel.connected) { disconnect(); return false; }
  return true;
}
