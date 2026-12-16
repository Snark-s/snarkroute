import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
export const studio = "Y:/Приложения/code-to-video-cpp";
export const installed = () => ["scripts/styles.py","library/index.sqlite"].every(p=>existsSync(studio+"/"+p));
export async function lookup(action: "find"|"show"|"code", value: string) {
  const key = value.trim();
  if (!["find","show","code"].includes(action) || !key || key.startsWith("-") || key.length>240 || key.includes("\0")) throw new Error("Invalid style query");
  if (action!=="find" && (!/^[1-9][0-9]{0,2}$/.test(key) || Number(key)>630)) throw new Error("Expected style ID 1–630");
  const {stdout} = await promisify(execFile)("python",["-I","-X","utf8","scripts/styles.py",action,key],{cwd:studio,timeout:15000,windowsHide:true,encoding:"utf8",maxBuffer:65536});
  return stdout.trim();
}
