// Live check of the YuE2 Studio gateway without generating music or taking the GPU:
// status, catalog size and policy classes, one read call, and a refused blocked call.
import { readYue2StudioStatus } from "../src/services/yue2-studio";
import { Yue2StudioGateway } from "../src/services/yue2-studio-mcp";

const gateway = new Yue2StudioGateway();
const status = await readYue2StudioStatus();
console.log("status", JSON.stringify(status));
const tools = await gateway.tools(true);
const classes = (await gateway.search("", 1000)).tools.reduce<Record<string, number>>((sum, t) => { sum[t.policy.kind] = (sum[t.policy.kind] ?? 0) + 1; return sum; }, {});
console.log("tools", tools.length, JSON.stringify(classes));
const studio = await gateway.call("studio_status", {});
console.log("studio_status", studio.policy.kind, JSON.stringify(studio.structuredContent).slice(0, 200));
try { await gateway.call("journal_clear", {}); console.log("BLOCK_FAILED journal_clear"); process.exitCode = 1; }
catch (error) { console.log("blocked journal_clear:", error instanceof Error ? error.message : error); }
console.log(tools.length > 100 && studio.policy.kind === "read" && process.exitCode !== 1 ? "YUE2_STUDIO_SMOKE_PASS" : "YUE2_STUDIO_SMOKE_FAIL");
