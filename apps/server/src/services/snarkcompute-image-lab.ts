import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import sharp from "sharp";
import { agentOpsDataDirectory } from "../agent-ops/ledger-instance";
import { IMAGE_LAB_OPERATIONS } from "./image-lab";
import { choosePortablePlacement,PORTABLE_RECIPES } from "./portable-compute";
import type { TaskSpec } from "../agent-ops/types";
const LIMIT=PORTABLE_RECIPES["image-lab/v1"].inputLimit;
const PIXELS=16_000_000;
const PREFIX="snarkcompute-image-lab-";
export type ImageLabStage={id:string;params?:Record<string,number>};
export type CloudImageLabJob={op:"image_lab";format:"png";inputSha256:string;width:number;height:number;operations:ImageLabStage[]};
export function validateStages(value:unknown):ImageLabStage[]{
 if(!Array.isArray(value)||value.length<1||value.length>8)throw Error("Облачная цепочка: от 1 до 8 операций.");
 return value.map(o=>{
  if(!o||typeof o!=="object"||Array.isArray(o)||Object.keys(o).some(k=>k!=="id"&&k!=="params"))throw Error("Invalid recipe stage");
  const def=IMAGE_LAB_OPERATIONS.find(d=>d.id===o.id&&d.available);
  if(!def)throw Error("Unsupported recipe stage");
  if("localOnly" in def&&def.localOnly)throw Error("Эта операция выполняется только на этом компьютере.");
  const params=o.params??{};
  if(typeof params!=="object"||Array.isArray(params)||Object.keys(params).some(k=>!def.params.some(p=>p.id===k)))throw Error("Invalid recipe parameters");
  for(const [k,v] of Object.entries(params)){const p=def.params.find(x=>x.id===k)!;if(typeof v!=="number"||!Number.isFinite(v)||v<p.min||v>p.max)throw Error("Invalid recipe parameter "+k);}
  if(o.id==="canny"&&(params.low??40)>(params.high??100))throw Error("Invalid Canny thresholds");
  return {id:def.id,params:{...params}} as ImageLabStage;
 });
}
export function parseCloudImageLab(x:any):CloudImageLabJob{
 if(!x||x.op!=="image_lab"||x.format!=="png"||Object.keys(x).some(k=>!["op","format","inputSha256","width","height","operations"].includes(k))||!/^[a-f0-9]{64}$/.test(x.inputSha256??"")||![x.width,x.height].every(n=>Number.isInteger(n)&&n>0)||x.width*x.height>PIXELS)throw Error("Invalid cloud recipe descriptor");
 return {...x,operations:validateStages(x.operations)};
}
function sha(b:Buffer){return createHash("sha256").update(b).digest("hex");}
const root=()=>resolve(agentOpsDataDirectory(),"sandbox");
async function stageDirectory(workdir:string){
 const r=await realpath(root()),d=await realpath(workdir);
 if(dirname(d)!==r||!new RegExp("^"+PREFIX+"[a-f0-9-]{36}$").test(basename(d)))throw Error("Cloud input must be in an owner-selected image staging folder");
 return d;
}
export async function loadApprovedImageLabInput(workdir:string,job:CloudImageLabJob,agentId:string){
 if(agentId!=="owner")throw Error("Only an authenticated owner submission may transfer a selected image");
 const dir=await stageDirectory(workdir);
 const file=join(dir,"selected-image.bin");
 if(await realpath(file)!==file||(await stat(file)).size>LIMIT)throw Error("Invalid staged asset");
 const b=await readFile(file);
 if(b.length>LIMIT||sha(b)!==job.inputSha256)throw Error("Approved image digest mismatch");
 return b;
}
export async function inspectCloudImageLab(body:{dataBase64?:unknown;operations?:unknown;allowCloudTransfer?:unknown}){
 if(body.allowCloudTransfer!==true)throw Error("Нужно явно разрешить отправку выбранного изображения в ModelScope.");
 const operations=validateStages(body.operations);
 if(typeof body.dataBase64!=="string"||body.dataBase64.length>Math.ceil(LIMIT/3)*4+100)throw Error("Облачный вход: максимум 8 МиБ.");
 const m=/^data:image\/(?:png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/i.exec(body.dataBase64);
 if(!m)throw Error("Cloud supports PNG, JPEG and WebP");
 const b=Buffer.from(m[1],"base64");
 if(b.length===0||b.length>LIMIT||b.toString("base64")!==m[1])throw Error("Invalid image bytes");
 const meta=await sharp(b,{limitInputPixels:PIXELS}).metadata();
 if(!meta.width||!meta.height||meta.width*meta.height>PIXELS||(meta.pages??1)>1||!["png","jpeg","webp"].includes(meta.format??""))throw Error("Invalid image dimensions or format");
 return {bytes:b,job:{op:"image_lab",format:"png",inputSha256:sha(b),width:meta.width,height:meta.height,operations} as CloudImageLabJob};
}
export async function prepareCloudImageLab(body:{dataBase64?:unknown;operations?:unknown;allowCloudTransfer?:unknown}):Promise<{spec:TaskSpec}>{
 const {bytes:b,job}=await inspectCloudImageLab(body);
 const id=randomUUID();
 await mkdir(root(),{recursive:true});
 const workspace=join(root(),PREFIX+id);
 await mkdir(workspace);
 await writeFile(join(workspace,"selected-image.bin"),b,{flag:"wx"});
 const verifier=`import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
const expected=${JSON.stringify(job)};
const source=readFileSync("selected-image.bin");
const output=readFileSync("snarkcompute-result.png");
const j=JSON.parse(readFileSync("snarkcompute-receipt.json","utf8"));
const hash=b=>createHash("sha256").update(b).digest("hex");
assert.equal(hash(source),expected.inputSha256);
assert.equal(j.inputSha256,expected.inputSha256);
assert.equal(output.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
assert.equal(output.readUInt32BE(16),expected.width);
assert.equal(output.readUInt32BE(20),expected.height);
assert.equal(hash(output),j.sha256);
assert.equal(j.bytes,output.length);
assert.equal(j.operation,"image_lab");
assert.equal(j.metadata.recipe,"image-lab/v1");
assert.deepEqual(j.metadata.operations,expected.operations.map(o=>o.id));
assert.equal(j.cost.providerCost,0);
console.log("PASS selected input and output digests, dimensions, recipe and zero cost");
`;
 await writeFile(join(workspace,"verify.mjs"),verifier,{flag:"wx"});
 const spec:TaskSpec={title:"Лаборатория изображений · облачный CPU",goal:"Обработать только явно выбранное владельцем изображение через бесплатный ModelScope Studio, по указанному рецепту; сохранить и проверить PNG.",workspace,isolation:"shared",executor:"snarkcompute_cpu",allowedExecutors:["snarkcompute_cpu"],requirements:{kind:"agent_tool",quality:"normal"},permissions:{fileWrite:true,shell:"tests",network:true},inputs:[JSON.stringify(job)],checks:[{type:"file_exists",path:"snarkcompute-result.png"},{type:"command",command:"node",args:["verify.mjs"],timeoutMs:10000}],criteria:[{id:"artifact",description:"Проверены хеши выбранного входа и результата, размер PNG, рецепт и нулевая стоимость.",review:"machine",checkIndexes:[0,1]}],retry:{maxAttempts:1,sameFailureLimit:1},budget:{wallMinutes:10,activeMinutes:3,subscriptionRuns:0,providerCost:0},idempotencyKey:"image-lab-cloud-"+id};
 return {spec};
}
export async function readCloudImageLabResult(workdir:string,job:CloudImageLabJob){
 const dir=await stageDirectory(workdir);
 const file=join(dir,"snarkcompute-result.png");
 if(await realpath(file)!==file||(await stat(file)).size>LIMIT)throw Error("Invalid output path");
 const b=await readFile(file);
 const receiptPath=join(dir,"snarkcompute-receipt.json");
 if(await realpath(receiptPath)!==receiptPath||(await stat(receiptPath)).size>8192)throw Error("Invalid receipt path");
 const receipt=JSON.parse(await readFile(receiptPath,"utf8"));
 if(b.length>LIMIT||sha(b)!==receipt.sha256||receipt.inputSha256!==job.inputSha256||receipt.cost?.providerCost!==0||receipt.metadata?.recipe!=="image-lab/v1")throw Error("Artifact integrity failure");
 return {dataBase64:"data:image/png;base64,"+b.toString("base64"),width:job.width,height:job.height,provenance:{provider:"modelscope",recipe:"image-lab/v1",sha256:receipt.sha256,costUsd:0},operations:job.operations};
}

/** Same placement policy can be reused by other recipe clients. Prefer local for
 * cheap work; cloud is extra capacity, not inherently a faster processor. */
export function chooseImageLabPlacement(input:{requested:"auto"|"cloud";allowCloudTransfer:boolean;cloudReady:boolean;pixels:number;inputBytes:number;operations:ImageLabStage[];localFreeMiB?:number;localBusy:boolean}):{node:"local"|"cloud"|"unavailable";reason:string}{
 const computeHeavy=input.pixels>=1_000_000&&(input.operations.some(o=>["canny","sobel"].includes(o.id))||input.operations.length>=3);
 return choosePortablePlacement({...input,recipe:"image-lab/v1",computeHeavy});
}
