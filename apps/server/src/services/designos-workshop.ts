import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
const home="Y:/Приложения/DesignOS-3D-Blender";
const python=join(home,".venv","Scripts","python.exe"),runner=join(home,"snarkroute-runner.py");
const blender="C:/Program Files/Blender Foundation/Blender 5.2/blender.exe";
let busy=false;
export function designosStatus(){return {installed:[python,runner,blender,join(home,"knowledge/catalog.json"),join(home,"snarkroute-inspect.py")].every(existsSync),version:"0.2.0",workspace:join(home,"workspace"),busy,license:"PolyForm Shield 1.0.0",device:"cpu"};}
export type DesignosOp="status"|"knowledge"|"spec"|"smoke"|"inspect";
export async function designosRun(op:DesignosOp,data:Record<string,unknown>={}){
 if(!["status","knowledge","spec","smoke","inspect"].includes(op))throw Error("Invalid DesignOS operation");
 if(!designosStatus().installed)throw Error("DesignOS not installed");
 const payload=JSON.stringify(data);if(payload.length>12000)throw Error("Input exceeds 12000 characters");
 if(busy)throw Error("DesignOS busy");busy=true;
 try{
 const {stdout}=await promisify(execFile)(python,["-u",runner,op,payload],{cwd:home,windowsHide:true,timeout:80000,maxBuffer:512*1024});
 const result=JSON.parse(stdout.trim());if(result.error)throw Error(result.error);return result;
 }finally{busy=false;}
}
