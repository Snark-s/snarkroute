import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { evidenceText } from "../src/agent-ops/acceptor";
import type { AcceptanceReviewer } from "../src/agent-ops/acceptor-reviewer";
import type { AdvancedTransport } from "../src/agent-ops/advanced-executors";
import type { ExecutorAdapter } from "../src/agent-ops/executors";

/**
 * The stand's executor and reviewer: plain code instead of models, everything around them is the real queue. The worker
 * writes only what the order it received says, so a missing clarification or remark shows in the file, and the reviewer
 * accepts only from the saved evidence. The names say openly that this is a stand.
 */
const TOPICS = ["Титры", "Озвучка", "Музыка"];
export function journeyWorkers(received: string[]): { adapters: ExecutorAdapter[]; transports: AdvancedTransport[]; reviewer: AcceptanceReviewer } {
  const worker: ExecutorAdapter = {
    id: "codex_cli", label: "Стенд: тестовый исполнитель",
    profile: { kinds: ["code_edit", "code_review", "analysis", "text"], quality: "high", editsFiles: true, shell: true, pause: "none", costTier: "subscription", order: 1, maxContextTokens: 200_000 },
    probe: async () => ({ installed: true, authenticated: true, source: "stand", checkedAt: new Date().toISOString() }),
    resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
    run: async context => {
      const order = context.prompt; received.push(order);
      context.onSession?.(`stand-${received.length}`, context.model);
      await new Promise(resolve => setTimeout(resolve, received.length === 1 ? 7000 : 800)); // the first run is long enough to be seen at work
      const folder = join(context.workdir!, "docs"), file = join(folder, "Сценарий.md");
      await mkdir(folder, { recursive: true });
      const old = await readFile(file, "utf8").catch(() => "# Сценарий\n");
      await writeFile(file, old + TOPICS.filter(topic => order.toLowerCase().includes(topic.toLowerCase()) && !old.includes(`## ${topic}`)).map(topic => `\n## ${topic}\nГотово\n`).join(""), "utf8");
      return { ok: true, message: "Сценарий записан в docs/Сценарий.md", model: context.model, sessionId: `stand-${received.length}`, externalEffects: "none" };
    }
  };
  return {
    adapters: [worker],
    transports: [{ executorId: "codex_cli", transport: "стенд", models: async () => [{ id: "stand-model", label: "Модель стенда", efforts: ["low", "high"], defaultEffort: "high", available: true }] }],
    reviewer: { review: async input => {
      const seen = input.evidence.map(item => evidenceText(item, input.evidence) ?? "").join("\n"), good = seen.includes("## Титры");
      return { status: "reviewed", reviewer: { executor: "stand", level: input.level }, review: { decision: good ? "accept" : "continue", reason: good ? "Раздел «Титры» есть в самом файле" : "В файле нет раздела «Титры»", nextStep: good ? "—" : "Добавить титры",
        criteria: input.task.contract!.criteria.map(criterion => ({ criterionId: criterion.id, status: good ? "confirmed" as const : "missing" as const, reason: good ? "Прочитано в файле" : "Нет в файле",
          evidenceIds: input.evidence.filter(item => item.criterionId === criterion.id && item.ok && evidenceText(item, input.evidence)?.trim()).map(item => item.id) })) } };
    } }
  };
}
