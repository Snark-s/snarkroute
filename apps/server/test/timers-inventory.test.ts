import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** Every interval of the server and what it is for. Recurring work of agents belongs to WorkshopScheduler, not here. */
const TIMERS: Record<string, string> = {
  "agent-ops/acceptor-reviewer.ts": "продлевает резерв ресурсов, пока идёт проверка моделью",
  "agent-ops/activity.ts": "замер нагрузки компьютера для режима владельца",
  "agent-ops/goldfish.ts": "продлевает резерв, пока идёт рецензия",
  "agent-ops/index.ts": "PID приложений, замер ресурсов и продление резерва локального запуска",
  "agent-ops/schedules.ts": "единственный такт расписаний Мастерской",
  "agent-ops/tasks.ts": "такт очереди и продление резервов исполнителя и проверки",
  "billing/model-pricing-refresh-scheduler.ts": "обновление цен моделей",
  "buzha/service.ts": "опрос состояния поручений Бужи",
  "libraries/service.ts": "удаление просроченных продолжений холста",
  "routes/after-effects.ts": "закрытие пропавших сессий After Effects",
  "routes/jabberwock-supervisor.ts": "поддерживает открытый ответ во время долгого маршрута",
  "routes/persona-agent.ts": "сторож зависшего запуска Джабервока",
  "secretary/service.ts": "разбор сообщений, принятых Секретарём",
  "services/background-process.ts": "ждёт выхода программы, остановленной владельцем",
  "services/qwen-edit-local.ts": "выгружает модель после простоя",
  "services/qwen4-local.ts": "следит за запасом памяти, пока модель загружена",
  "services/radar.ts": "расписание радаров; хранится рядом с их настройками",
  "services/sentinel.ts": "собственный такт Смотрителя для запуска без Мастерской",
  "services/service-logs.ts": "обрезает разросшиеся журналы",
  "services/snarkbrowser/service.ts": "память и нагрузка браузера, пока он запущен",
  "services/sentinel-runtime.ts": "запасной такт Смотрителя, если общих часов нет",
};

describe("inventory of server timers", () => {
  const source = resolve(__dirname, "../src");
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.ts"], { cwd: source, encoding: "utf8" }).split(/\r?\n/).filter(name => name && !/\.test\.ts$/.test(name));
  it("lists every file that starts an interval, with its purpose", () => {
    const using = files.filter(name => /(?<!async |[.\w])setInterval\(/.test(readFileSync(join(source, name), "utf8"))).sort();
    expect(using.filter(name => !TIMERS[name])).toEqual([]);
    expect(Object.keys(TIMERS).filter(name => !using.includes(name))).toEqual([]);
  });
});
