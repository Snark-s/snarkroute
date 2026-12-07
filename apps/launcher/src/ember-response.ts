export type EmberUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  feeSub: number | null;
  settlementState: string | null;
};

export type EmberResponseView = {
  answer: string;
  thinking: string | null;
  thinkingUnclosed: boolean;
  requestId: string | null;
  settlementState: string | null;
  usage: EmberUsage | null;
  receiptRaw: string | null;
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}
function int(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function str(value: unknown): string | null {
  return typeof value === "string" && value.length <= 128 ? value : null;
}
function parseObject(text: string): Record<string, unknown> | null {
  try { return record(JSON.parse(text)); } catch { return null; }
}

/** Remaining output tokens inside this one reply's signed max_tokens cap.
 * This is not a prepaid Spark balance or a global token quota. */
export function remainingOutputTokens(limit: number | null, used: number | null): number | null {
  if (limit === null || !Number.isSafeInteger(limit) || limit < 0 ||
      used === null || !Number.isSafeInteger(used) || used < 0) return null;
  return Math.max(0, limit - used);
}

export function parseEmberResponse(raw: string): EmberResponseView {
  const parts: Record<string, string> = {};
  const lines = [...raw.matchAll(/^=== (RESPONSE|RECEIPT|USAGE) ===[ \t]*\r?$/gm)];
  if (lines.length) {
    lines.forEach((m, i) => {
      const first = (m.index ?? 0) + m[0].length;
      const last = i + 1 < lines.length ? (lines[i + 1].index ?? raw.length) : raw.length;
      parts[m[1]] = raw.slice(first, last).trim();
    });
  }
  const body = parts.RESPONSE ?? raw;
  const thoughts: string[] = [];
  let thinkingUnclosed = false;
  // A model can exhaust max_tokens before closing </think>. Never mistake the
  // unfinished thought stream for an answer to the user.
  const answer = body.replace(/<think>([\s\S]*?)(<\/think>|$)/gi, (_match, contents: string, closing: string) => {
    if (contents.trim()) thoughts.push(contents.trim());
    if (!closing) thinkingUnclosed = true;
    return "";
  }).trim();

  const receipt = parseObject(parts.RECEIPT ?? "");
  const usageObj = parseObject(parts.USAGE ?? "");
  const settle = record(receipt?.settlement);
  const u = usageObj;
  const inputTokens = int(u?.input_tokens);
  const outputTokens = int(u?.output_tokens);
  const reasoningTokens = int(u?.reasoning_tokens);
  const totalTokens = inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null;
  const usage: EmberUsage | null = u && (
    inputTokens !== null || outputTokens !== null || reasoningTokens !== null || int(u.fee_sub) !== null
  ) ? {
    inputTokens, outputTokens, reasoningTokens, totalTokens,
    feeSub: int(u.fee_sub), settlementState: str(u.settlement_state),
  } : null;

  return {
    answer,
    thinking: thoughts.length ? thoughts.join("\n\n") : null,
    thinkingUnclosed,
    requestId: str(receipt?.request_id),
    settlementState: str(usageObj?.settlement_state) ?? str(settle?.state),
    usage,
    receiptRaw: parts.RECEIPT ?? null,
  };
}
