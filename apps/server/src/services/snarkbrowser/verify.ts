import type { TaskCheck } from "../../agent-ops/types";
import { snarkBrowser } from "./service";
import { acceptorBrowser } from "./task-access";

export async function verifyBrowserResult(taskId: string, check: Extract<TaskCheck, { type: "browser_read" }>): Promise<boolean> {
  const read = await snarkBrowser().read({ url: check.url, taskId, session: check.session, selector: check.selector, timeoutMs: 25_000,
    caller: { agentId: "service:acceptor", taskId, verification: acceptorBrowser }, client: "service:acceptor",
    include: { text: true, links: false }, frames: false, tool: "snarkbrowser_verify" }).catch(() => undefined);
  return Boolean(read?.ok && (!check.selector || !read.diagnostics.warnings.some(warning => warning.includes("не найден"))) && read.text?.includes(check.text));
}
