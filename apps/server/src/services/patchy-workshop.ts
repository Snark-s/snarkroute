import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const home = process.env.PATCHY_HOME || "Y:/Приложения/Patchy-1.45/Patchy";
const editor = join(home, "patchy.exe");
const connector = join(home, "patchy-mcp.exe");
const stage = "Y:/Приложения/Patchy-1.45/workspace";
export function patchyStatus() { return { installed: existsSync(editor) && existsSync(connector), editor, connector, stage, mode: "isolated" }; }

export async function openPatchy() {
  if (!patchyStatus().installed) throw new Error("Patchy is not installed");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(editor, [], { cwd: home, detached: true, stdio: "ignore", windowsHide: false });
    child.once("error", reject); child.once("spawn", () => { child.unref(); resolve(); });
  });
}

let busy = false;
async function withPatchy<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  if (busy) throw new Error("Patchy is busy; retry after the current job finishes.");
  if (!patchyStatus().installed) throw new Error("Patchy is not installed");
  busy = true;
  const client = new Client({ name: "snarkroute-patchy", version: "1.0" });
  try {
    await client.connect(new StdioClientTransport({ command: connector, args: [], cwd: home, stderr: "pipe" }));
    return await fn(client);
  } finally { try { await client.close(); } finally { busy = false; } }
}
export function patchyInfo() { return withPatchy(client => client.callTool({ name: "get_info", arguments: {} })); }
export function patchyHelp(topic: string) { return withPatchy(client => client.callTool({ name: "get_help", arguments: { topic } })); }

export type PatchyShape = { name: string; type: "rectangle" | "ellipse"; x: number; y: number; width: number; height: number; fill: string };
export type PatchyJob = { source?: string; width: number; height: number; background?: string; shapes: PatchyShape[]; inspectOnly?: boolean };
async function checkedStage() {
  await mkdir(stage, { recursive: true });
  const info = await lstat(stage);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid Patchy workspace");
  const actual = await realpath(stage);
  if (resolve(actual).toLowerCase() !== resolve(stage).toLowerCase()) throw new Error("Redirected Patchy workspace refused");
  return actual;
}
// File access is deliberately limited to explicitly staged images; no caller-supplied JavaScript.
export async function patchyProcess(input: PatchyJob) {
  const folder = await checkedStage();
  let source: string | undefined;
  if (input.source) {
    if (basename(input.source) !== input.source || !/^[^\\/:*?"<>|\x00-\x1f]+\.(psd|psb|png|jpe?g|tiff?|webp|ora|xcf|kra)$/i.test(input.source)) throw new Error("Use a single staged image filename");
    source = join(folder, input.source);
    const info = await lstat(source);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 512 * 1024 * 1024 || dirname(await realpath(source)).toLowerCase() !== folder.toLowerCase()) throw new Error("Invalid or oversized staged file");
  }
  const id = randomUUID();
  const psd = join(folder, id + ".psd");
  const png = join(folder, id + ".png");
  const data = JSON.stringify({ ...input, source, psd, png });
  const code = `var p = ${data};
var doc = p.source ? app.open(p.source) : app.newDocument(p.width, p.height);
if (doc.width > 8192 || doc.height > 8192 || doc.width * doc.height > 33554432) throw new Error("Canvas exceeds safe workspace limit");
if (!p.inspectOnly) {
  if (p.background) doc.addFillLayer("Background fill", p.background);
  for (var i=0; i<p.shapes.length; i++) { var s=p.shapes[i]; doc.addShape(s.name,{type:s.type,x:s.x,y:s.y,width:s.width,height:s.height},{fill:s.fill}); }
  if (!doc.saveAs(p.psd)) throw new Error("PSD save failed");
}
doc.renderPreview(p.png,{maxWidth:1024,maxHeight:1024});
patchy.setResult({documentId:doc.id,width:doc.width,height:doc.height,psd:p.inspectOnly?null:p.psd,preview:p.png});`;
  return withPatchy(async client => {
    const result = await client.callTool({ name: "execute_script", arguments: { code, name: "SnarkRoute safe image job" } }, undefined, { timeout: 120000 });
    if (result.isError) return result;
    const state = await client.callTool({ name: "get_state", arguments: {} });
    const preview = await client.callTool({ name: "get_preview", arguments: { options: { maxWidth: 768, maxHeight: 768 } } });
    return { content: [...(result.content as any[]), ...(state.content as any[]), ...(preview.content as any[])] };
  });
}
