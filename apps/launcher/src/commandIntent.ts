export function toolSearchIntent(raw: string): string | undefined {
  const text = raw.trim().replace(/[.!?]+$/, "");
  const match = /^(?:(?:найди|покажи|подбери)\s+(?:инструмент(?:ы)?|способ(?:ы)?|средств[ао])\s+(?:для\s+)?|чем\s+(?:можно\s+)?|с помощью чего\s+)(.+)$/iu.exec(text);
  return match?.[1]?.trim() || undefined;
}

export function commandIntent(raw: string) {
  const term = raw.trim().toLowerCase().replaceAll("ё", "е").replace(/[.!?]+$/, "").replace(/\s+/g, " ");
  if (/^(?:продолжи|открой) вчерашн(?:юю|ее) (?:задачу|поручение)$/.test(term)) return "yesterday";
  if (/^(?:покажи )?(?:изменения (?:claude(?: code)?|клода) за сегодня|что изменил (?:claude|клод) сегодня)$/.test(term)) return "claude";
  if (/^(?:покажи,? )?почему остановилась фабрика$/.test(term)) return "factory";
  if (/^освобод(?:и|ить) (?:оперативную )?память(?: для .+)?$/.test(term)) return "memory";
  if (/^(?:поставь|запланируй) .+ на ночь$/.test(term)) return "night";
}

export function mergePrompt(original: string, incoming: string, mode: "append" | "replace") {
  const next = mode === "append" && original.trim() ? original + "\n\n" + incoming : incoming;
  if (next.length > 12000) throw Error("В поручении может быть до 12 000 символов. Сократите текст или прикрепите файл.");
  return next;
}
