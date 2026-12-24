import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The full list of repeating timers in the launcher. Every panel polls through usePanelPolling or useWorkshopResource,
 * which stop in a hidden tab and a closed section. A file is listed here only when it cannot, with the reason.
 */
const INTERVALS: Record<string, string> = {
  "main.tsx": "анимация значка вкладки, пока работает Джабервок; запросов не делает",
  "ServiceTerminals.tsx": "одна сводка журналов на все карточки служб; живёт, пока открыта и видна хотя бы одна",
  "DkNeuroLivePage.tsx": "проигрывание записи по нажатию; запросов не делает",
};
const REPEATING_TIMEOUTS: Record<string, string> = {
  "workshopActivity.tsx": "общий механизм опроса панелей",
  "workshopResource.ts": "общий механизм опроса ресурсов",
  "projectPublisherStore.ts": "одно состояние Publisher на плитку и верхнюю панель; останавливается без подписчиков",
  "ServiceTerminals.tsx": "открытый журнал дочитывается с места остановки; останавливается вместе с панелью",
  "SnarkBrowserPage.tsx": "живая вкладка браузера; останавливается, когда страница скрыта",
  "ImageLabCard.tsx": "ожидание одной облачной обработки, начатой нажатием",
};
const NOT_POLLING = ["AnymoveCard.tsx", "FormaCard.tsx", "GeminiWorkshopCard.tsx", "SnarkSculptPage.tsx", "GoalsPanel.tsx", "ProjectContext.tsx", "AutomationPolicyPanel.tsx", "boojumProject.ts", "projectPublisherClient.ts", "restartClient.ts", "useAttention.ts", "WorkshopCommand.tsx", "ComputerProfiles.tsx"];
const files = readdirSync(__dirname).filter(name => /\.tsx?$/.test(name) && !/\.test\./.test(name)).map(name => ({ name, text: readFileSync(join(__dirname, name), "utf8") }));
const using = (pattern: RegExp) => files.filter(file => pattern.test(file.text)).map(file => file.name).sort();

describe("inventory of repeating timers", () => {
  it("has no interval of its own outside the described exceptions, one per file", () => {
    expect(using(/setInterval\(/)).toEqual(Object.keys(INTERVALS).sort());
    for (const file of files) expect((file.text.match(/setInterval\(/g) ?? []).length, file.name).toBeLessThanOrEqual(1);
  });
  it("knows every file with a timeout: a poller with a reason, or a single delay", () => {
    const known = [...Object.keys(REPEATING_TIMEOUTS), ...NOT_POLLING, "main.tsx"].sort();
    expect(using(/setTimeout\(/)).toEqual(known);
  });
  it("opens no socket or event stream: polling is stopped by the panel, a stream would not be", () => {
    expect(using(/new (EventSource|WebSocket)\(/)).toEqual([]);
  });
  it("lets a failed poll slow down: a job that hides its error would hammer a dead service", () => {
    for (const file of files) for (const job of file.text.matchAll(/usePanelPolling\(async[\s\S]*?\n  \}, /g)) {
      if (/catch/.test(job[0])) expect(job[0], file.name).toMatch(/throw /);
    }
  });
});
