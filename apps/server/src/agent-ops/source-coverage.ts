import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { repoRoot } from "../server-paths";

/**
 * Where the work of every installed application lives and how much of it the task list shows (inventory of 22.12.2026,
 * read from the applications' own folders and databases). Keys are the component ids of deploy/snarkdeploy/manifest.json;
 * source-coverage.test.ts fails when a component is added there and not described here.
 *  tasks    work is submitted to agent-ops, or is done by its tools inside a task
 *  partial  a projection or a hand-over shows part of the work, the rest stays in the application
 *  separate the application keeps its own list of work and nothing of it reaches the task list
 *  none     no list of work of its own was found: a program, a library or a model the owner opens by hand
 */
export type Coverage = "tasks" | "partial" | "separate" | "none";
export type SourceCoverage = { coverage: Coverage; /** Where the records are; the key that identifies one. */ store?: string; note: string };

export const SOURCE_COVERAGE: Record<string, SourceCoverage> = {
  snarkroute: { coverage: "tasks", store: "apps/server/data/agent-ops/tasks/<id>/task.json · id поручения", note: "Единый реестр поручений. Здесь же попытки Codex, Claude и локальных моделей, запущенные диспетчером." },
  buzha: { coverage: "partial", store: "outreach-queue-*.json, data/agent-work · адрес и день рассылки", note: "Поручения идут в общий реестр. Каналы и память остаются у Бужи: это не поручения." },
  tove: { coverage: "partial", store: "data/tove.sqlite3: goals, obstacles, actions · id цели", note: "Видны цели и вопросы. Тысячи мелких действий и намерений остаются у Шорька." },
  factory: { coverage: "partial", store: "data/factory.sqlite3: lines, jobs, commands · id задания", note: "Видны линии, препятствия, задания и команды. Законченное старше недели остаётся у Фабрики." },
  personacore: { coverage: "partial", store: "API /api/persona/tasks · task_id", note: "Видны открытые задачи и законченные за три дня." },
  snarkbridge: { coverage: "partial", store: "v1_state/orchestration: agent_*.json · id квитанции", note: "Квитанции видны и связаны с поручениями. Запущенные мостом процессы и их журналы остаются в мосте." },
  "jabberwock-blender": { coverage: "partial", store: "Supervisor в памяти Джабервока · id маршрута", note: "Видны маршруты Supervisor. Сцены и состояние моста Blender остаются в программе." },
  "project-publisher": { coverage: "partial", store: "data/publisher.sqlite3: publications, runs · id публикации", note: "Видны публикации по площадкам. Журнал запусков остаётся в программе." },
  "mixar-local-backend": { coverage: "partial", store: "generation_jobs_state.json · id генерации", note: "Видны генерации. Законченные старше недели остаются в программе." },
  dance2music: { coverage: "partial", store: "data/d2m.sqlite: jobs · id задания", note: "Видны обучение, генерация и оценка. Законченные старше недели остаются в программе." },
  "white-rabbit": { coverage: "partial", store: "registry.json, папка «Заявки» · id опенколла", note: "Видны выбранные опенколлы. Заявка связана с поручением, если оно работает в её папке." },
  editorial: { coverage: "partial", store: "telegram_out_sent.jsonl · чат и номер сообщения", note: "Видны отправленные за неделю публикации. Черновики остаются в папке программы." },
  "text-publishing": { coverage: "partial", store: "папки «Конвейер» и «Раскрутка» · папка текста", note: "Видны тексты по этапам конвейера. Папки «Личное» и «Архив» не читаются." },
  "yue2-studio": { coverage: "partial", store: "data/library.sqlite: music_jobs · id задания", note: "Видна очередь музыки. Настройки и ноты остаются в программе." },
  "after-effects-panel": { coverage: "tasks", note: "Работает инструментами After Effects внутри поручений, своей очереди нет." },
  designos: { coverage: "tasks", note: "Проверки запускаются инструментами Мастерской, результаты лежат в папке builds." },
  forma: { coverage: "tasks", note: "Модели строятся инструментом Мастерской, своей очереди нет." },
  patchy: { coverage: "tasks", note: "Обработка идёт инструментом Мастерской, своей очереди нет." },
  snarksculpt: { coverage: "tasks", note: "Прогоны идут инструментом Мастерской, своей очереди нет." },
  "unlimited-svg": { coverage: "tasks", note: "Векторизация идёт инструментом Мастерской, своей очереди нет." },
  "wvy-blender": { coverage: "tasks", note: "Сцены строятся инструментом Мастерской, своей очереди нет." },
  cozyclay: { coverage: "tasks", note: "Правки сцены идут инструментами Мастерской. Беседы внутри CozyClay остаются в программе." },
  qwen4: { coverage: "tasks", note: "Локальная модель: её запуски видны как попытки поручений." },
  bonsai: { coverage: "tasks", note: "Локальная модель: её запуски видны как попытки поручений." },
  "mixar-program": { coverage: "none", note: "Программа открывается вручную." },
  "mixar-profile": { coverage: "none", note: "Настройки Mixar." },
  "mixar-source": { coverage: "none", note: "Исходники Mixar." },
  arcengine: { coverage: "none", note: "Редактор открывается вручную." },
  hollywood2: { coverage: "none", note: "Программа открывается вручную." },
  freetoken: { coverage: "none", note: "Программа открывается вручную." },
  socialmail: { coverage: "none", note: "Почтовый клиент открывается вручную. Списка работ не найдено." },
  "blender-to-web": { coverage: "none", note: "Набор инструкций, своих запусков не ведёт." },
  "realesrgan-ncnn": { coverage: "none", note: "Программа увеличения изображений, списка работ не ведёт." },
  ember: { coverage: "none", note: "Модели и выпуски Ember. Списка работ не найдено." },
};

let labels: Promise<Record<string, string>> | undefined;
/** Names the owner knows, from the same manifest; the map stays readable without them. */
export function componentLabels(): Promise<Record<string, string>> {
  return labels ??= readFile(join(repoRoot, "deploy/snarkdeploy/manifest.json"), "utf8")
    .then(text => Object.fromEntries((JSON.parse(text) as { components: Array<{ id: string; label?: string }> }).components.map(item => [item.id, item.label ?? item.id])))
    .catch(() => { labels = undefined; return {}; });
}

export function coverageList(labels: Record<string, string> = {}) {
  return Object.entries(SOURCE_COVERAGE).map(([id, item]) => ({ id, label: labels[id] ?? id, ...item }));
}
