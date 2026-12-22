import { open, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { workspaceAllowed } from "./agents";
import { validBytes } from "./handoff-files";
import type { AgentTask } from "./types";

const HEAD = 65_536;
/** First bytes of formats the hand-over check does not know; text formats need no signature. */
const SIGNS: Record<string, (head: Buffer) => boolean> = {
  docx: head => head.subarray(0, 4).toString("latin1") === "PK\x03\x04", xlsx: head => SIGNS.docx!(head), pptx: head => SIGNS.docx!(head),
  psd: head => head.subarray(0, 4).toString("latin1") === "8BPS", glb: head => head.subarray(0, 4).toString("latin1") === "glTF",
  // A saved .blend may be packed (zstd or gzip).
  blend: head => head.subarray(0, 7).toString("latin1") === "BLENDER" || head.readUInt32LE(0) === 0xfd2fb528 || head.readUInt16BE(0) === 0x1f8b,
  svg: head => /<svg[\s>]/i.test(head.toString("utf8")), html: head => /<(?:!doctype html|html|body|head)\b/i.test(head.toString("utf8")),
  stl: head => head.length > 83 || /^\s*solid\b/i.test(head.toString("latin1", 0, 100)),
};
/** Names come from the server's comparison of the folder, never from the executor's report; the extension alone proves nothing. */
export async function formatFiles(task: AgentTask, extensions: string[]): Promise<{ good: string[]; wrong: string[] }> {
  const good: string[] = [], wrong: string[] = [], wanted = new Set(extensions), root = task.workdir ? await realpath(task.workdir).catch(() => undefined) : undefined;
  if (!root) return { good, wrong };
  for (const name of new Set(task.attempts.flatMap(attempt => attempt.changedFiles ?? []))) {
    const ext = extname(name).slice(1).toLowerCase();
    if (!wanted.has(ext) || isAbsolute(name)) continue;
    const path = await realpath(join(root, name)).catch(() => undefined);
    if (!path || !workspaceAllowed(path, [root]) || !(await stat(path)).isFile()) continue;
    const file = await open(path, "r");
    try {
      const buffer = Buffer.alloc(HEAD), { bytesRead } = await file.read(buffer, 0, HEAD, 0), head = buffer.subarray(0, bytesRead);
      // A long text may be cut inside a letter; the last three bytes are not judged.
      const real = bytesRead > 3 && (SIGNS[ext] ? SIGNS[ext]!(head) : validBytes(ext, bytesRead === HEAD ? textSafe(ext, head) : head));
      (real ? good : wrong).push(name);
    } finally { await file.close(); }
  }
  return { good, wrong };
}
function textSafe(ext: string, head: Buffer): Buffer {
  if (!["md", "txt", "csv", "json", "yaml", "yml"].includes(ext)) return head;
  let end = head.length; while (end > 0 && (head[end - 1]! & 0xc0) === 0x80) end -= 1;
  return head.subarray(0, Math.max(0, end - 1));
}
