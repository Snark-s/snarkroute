/**
 * «Возьми Codex вместо Гидрогена» as the owner's answer to «выберите другого исполнителя» (28.12.2026: the queue asked
 * exactly that, and his answer became a note while the old choice stayed). Read by rules, never by a model, and only for
 * that question. Several names, a refusal or a request to wait are not a switch.
 */
export type NamedExecutor = { executor: string; model?: string };

const NAMES: Array<[RegExp, NamedExecutor]> = [
  [/кодекс[а-я]*|codex|ча.{0,2}(?:жпт|гпт)|chat\s?-?gpt|чат\s?-?gpt/giu, { executor: "codex_cli" }],
  [/клод[а-я]*|claude/giu, { executor: "claude_code" }],
  [/г[ие]дроген[а-я]*|hydrogen/giu, { executor: "gemini_free", model: "gemini-4-hydrogen" }],
  [/гели(?:й|я|ю|ем|ум[а-я]*)|helium/giu, { executor: "gemini_free", model: "gemini-helium" }]
];

export function namedExecutor(note: string | undefined): NamedExecutor | undefined {
  // The Secretary appends the discussion link and the receipt after the answer itself.
  let text = (note ?? "").split(/\n\s*Обсуждение и обоснование:/u)[0]!.trim().toLowerCase();
  if (!text || text.length > 300) return undefined;
  NAMES.forEach(([pattern], index) => { text = text.replace(pattern, ` @${index} `); });
  // What he leaves is not what he picks: «вместо X», «с X на Y», «не X».
  text = text.replace(/\s+/gu, " ").replace(/(?:вместо|кроме|(?<![а-я])не(?: через| на| в)?|(?<![а-я])без|(?<![а-я])с(?= @\d+ на )) @\d+/gu, " ");
  if (/подожд|отлож|отмен|(?<![а-я])жд[иё]|(?<![а-я])не (?:надо|нужно|переключ|меня|бери|трогай)/u.test(text)) return undefined;
  const found = new Set([...text.matchAll(/@(\d+)/gu)].map(match => Number(match[1])));
  return found.size === 1 ? { ...NAMES[[...found][0]!]![1] } : undefined;
}
