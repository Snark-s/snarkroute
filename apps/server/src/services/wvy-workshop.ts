import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, lstat, realpath, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
const run = promisify(execFile);
const home = "Y:/Приложения/WVY-Blender-5m";
const python = join(home, ".venv", "Scripts", "python.exe");
const blender = "C:/Program Files/Blender Foundation/Blender 5.2/blender.exe";
const workspace = join(home, "workspace");
const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let busy = false;
export function wvyStatus() {
  return { installed: [python, blender, join(home,"wvy_blender_v2.pt"),join(home,"infer.py"),join(home,"build_scene.py"),join(home,".venv","Lib","site-packages","torch","__init__.py")].every(existsSync), workspace, busy, device:"cpu", license:"not declared by upstream" };
}
export async function wvyGenerate(input: {prompt:string; previousId?:string}) {
  if (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 500) throw new Error("Use an English prompt of 1–500 characters");
  if (input.previousId !== undefined && !validId.test(input.previousId)) throw new Error("Invalid previous scene ID");
  if (busy) throw new Error("WVY is busy");
  if (!wvyStatus().installed) throw new Error("WVY is not installed");
  busy = true;
  try {
    await mkdir(workspace,{recursive:true});
    const actual = await realpath(workspace);
    if (resolve(actual).toLowerCase() !== resolve(workspace).toLowerCase()) throw new Error("Redirected workspace refused");
    const id = randomUUID();
    const folder = join(actual,id);
    await mkdir(folder);
    const spec = join(folder,"scene.json"), blend = join(folder,"scene.blend");
    const args = ["infer.py","--device","cpu","--output",spec];
    if (input.previousId) {
      const previous = join(actual,input.previousId,"scene.json");
      const stat = await lstat(previous);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024*1024 || resolve(await realpath(previous)).toLowerCase() !== resolve(previous).toLowerCase()) throw new Error("Invalid previous scene");
      args.push("--scene",previous);
    }
    args.push("--",input.prompt.trim());
    const result = await run(python,args,{cwd:home,timeout:60000,maxBuffer:1024*1024,windowsHide:true});
    if (!existsSync(spec)) return {id,mode:"qa",answer:result.stdout.trim(),cost:{provider:0,currency:"USD"}};
    const build = await run(blender,["--background","--factory-startup","--disable-autoexec","--python-exit-code","1","--python",join(home,"build_scene.py"),"--",spec,blend],{cwd:home,timeout:120000,maxBuffer:4*1024*1024,windowsHide:true});
    if (!existsSync(blend) || (await lstat(blend)).size < 1024) throw new Error("Blender did not produce a scene");
    return {id,mode:"scene",blend,spec,scene:JSON.parse(await readFile(spec,"utf8")),report:build.stdout.slice(-3000),cost:{provider:0,currency:"USD"}};
  } finally { busy=false; }
}
