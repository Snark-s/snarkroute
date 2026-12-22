export function toolSearchIntent(raw: string): string | undefined {
  const text = raw.trim().replace(/[.!?]+$/, "");
  const match = /^(?:(?:найди|покажи|подбери)\s+(?:инструмент(?:ы)?|способ(?:ы)?|средств[ао])\s+(?:для\s+)?|чем\s+(?:можно\s+)?|с помощью чего\s+)(.+)$/iu.exec(text);
  return match?.[1]?.trim() || undefined;
}

/** «Поставь … на ночь»: the wish without the service words. */
export const nightTask = (raw: string) => raw.trim().replace(/[.!?]+$/, "").replace(/^(?:поставь|запланируй)\s+/iu, "").replace(/\s+на ночь$/iu, "").replace(/^./u, letter => letter.toLocaleUpperCase("ru-RU"));

/** «Открой Boojum», «перейди в Систему»: the name without the verb; the search then looks for the name alone. */
export function openTarget(raw: string): string | undefined {
  return /^(?:открой|открыть|запусти|запустить|перейди|перейти|покажи)\s+(?:(?:в|к|на|раздел|приложение|проект)\s+)*(.{2,})$/iu.exec(raw.trim().replace(/[.!?]+$/, ""))?.[1]?.trim();
}

export function commandIntent(raw: string) {
  const term = raw.trim().toLowerCase().replaceAll("ё", "е").replace(/[.!?]+$/, "").replace(/\s+/g, " ");
  if (/^(?:продолжи|открой) вчерашн(?:юю|ее) (?:задачу|поручение)$/.test(term)) return "yesterday";
  if (/^(?:покажи )?(?:изменения (?:claude(?: code)?|клода) за сегодня|что изменил (?:claude|клод) сегодня)$/.test(term)) return "claude";
  if (/^(?:покажи,? )?почему остановилась фабрика$/.test(term)) return "factory";
  if (/^освобод(?:и|ить) (?:оперативную )?память(?: для .+)?$/.test(term)) return "memory";
  if (/^(?:что (?:требует (?:моего )?внимания|ждет моего решения)|(?:покажи )?(?:мои )?вопросы(?: ко мне)?)$/.test(term)) return "attention";
  if (/^(?:поставь|запланируй) .+ на ночь$/.test(term)) return "night";
}

export function mergePrompt(original: string, incoming: string, mode: "append" | "replace") {
  const next = mode === "append" && original.trim() ? original + "\n\n" + incoming : incoming;
  if (next.length > 12000) throw Error("В поручении может быть до 12 000 символов. Сократите текст или прикрепите файл.");
  return next;
}
