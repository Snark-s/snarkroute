// Grog3D · очистка локальной части стенда (раздел «Очистка» плана проверки).
//
//   node cleanup-local.mjs            # сухой прогон: что удалю и сколько это занимает
//   node cleanup-local.mjs --apply    # удалить локальную папку стенда и журнал прототипа шлюза
//
// Локальная часть — это только папка стенда (по умолчанию I:/AI/trials/grog3d): скачанные со
// Space меши, журнал прототипа шлюза, снятые сигнатуры. Код и данные Мастерской не трогаются;
// отчёт и замеры лежат в папке задачи и этим скриптом не удаляются.

import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const STAND = process.env.GROG3D_STAND ?? "I:/AI/trials/grog3d";
const apply = process.argv.includes("--apply");

function size(path) {
  const st = statSync(path);
  if (!st.isDirectory()) return st.size;
  return readdirSync(path).reduce((sum, name) => sum + size(join(path, name)), 0);
}

const guard = /[\\/](trials)[\\/]grog3d[\\/]?$/i;
if (!guard.test(STAND)) {
  console.log(`отказ: ${STAND} не похож на папку стенда (.../trials/grog3d). Удалять не буду.`);
  process.exit(2);
}
if (!existsSync(STAND)) {
  console.log(`нет папки ${STAND} — удалять нечего`);
  process.exit(0);
}
const bytes = size(STAND);
console.log(`${apply ? "удаляю" : "DRY удалил бы"} ${STAND} — ${(bytes / 2 ** 20).toFixed(1)} МиБ, ${readdirSync(STAND).length} записей`);
for (const name of readdirSync(STAND)) console.log("  ", name);
if (apply) {
  rmSync(STAND, { recursive: true, force: true });
  console.log("удалено");
} else {
  console.log("это сухой прогон; для удаления добавь --apply");
}
