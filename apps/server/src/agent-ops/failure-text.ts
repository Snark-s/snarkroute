/**
 * One failure in one wording. Ids, dates, paths of a task's own worktree and numbers change from attempt to attempt,
 * so the same broken tool used to look like a new error each time.
 */
export function failureText(value: unknown): string {
  return String(value ?? "")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b[tg]-\d{8}-[0-9a-f]{8}\b/gi, "<id>")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{12,}\b/gi, "<id>")
    .replace(/\d+/g, "#")
    .replace(/#(?:[-:.T]#)+Z?/g, "#")
    .replace(/\s+/g, " ").trim().toLowerCase();
}
