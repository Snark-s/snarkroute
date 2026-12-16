// Compare the fixed recipe with the identical local core using generated pixels.
import sharp from "sharp";
import { runImageLab } from "../src/services/image-lab.ts";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
const mode=process.argv[2]||"local";
if(!["local","cloud"].includes(mode))throw Error("Unknown mode");
const w=2048,h=2048,raw=Buffer.alloc(w*h*3);
for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=(y*w+x)*3;raw[p]=((x>>5)*13+(y>>4)*7)&255;raw[p+1]=(x^y)&255;raw[p+2]=((x+y)>>3)&255;}
const png=await sharp(raw,{raw:{width:w,height:h,channels:3}}).png().toBuffer();
const operations=[{id:"color",params:{brightness:1.1,saturation:1.15,contrast:1.1,hue:12}},{id:"canny",params:{low:40,high:100}},{id:"invert"}];
const input={dataBase64:"data:image/png;base64,"+png.toString("base64"),operations};
let t=performance.now();const local=await runImageLab(input);const localMs=performance.now()-t;
let result,remoteMs; t=performance.now();
if(mode==="local"){
 const runner=fileURLToPath(new URL("../src/services/snarkcompute-image-lab-runner.mjs",import.meta.url));
 const p=spawnSync(process.execPath,["--experimental-strip-types",runner],{input:JSON.stringify(input),encoding:"utf8",maxBuffer:12*1024*1024,timeout:30000,windowsHide:true});
 if(p.status!==0)throw Error("Recipe entrypoint failed: "+p.status);
 result=JSON.parse(p.stdout);
}else{
 const key=process.env.SNARKCOMPUTE_JOB_KEY;
 if(!/^[a-f0-9]{64}$/i.test(key||""))throw Error("Job credential missing");
 const status=await fetch("https://snarks-snarkcompute.ms.fun/health",{redirect:"error",signal:AbortSignal.timeout(10000)});
 const health=await status.json();if(!status.ok||health.version!==3||!health.operations?.includes("image_lab")||health.execution_enabled!==true)throw Error("Recipe not advertised");
 const r=await fetch("https://snarks-snarkcompute.ms.fun/jobs",{method:"POST",headers:{"Content-Type":"application/json","X-SnarkCompute-Key":key},body:JSON.stringify({op:"image_lab",data:png.toString("base64"),operations}),redirect:"error",signal:AbortSignal.timeout(35000)});
 if(!r.ok)throw Error("Recipe HTTP "+r.status);const j=await r.json();
 if(j.ok!==true||j.metadata?.recipe!=="image-lab/v1")throw Error("Invalid recipe receipt");
 result={...j,width:j.metadata.width,height:j.metadata.height,operations:j.metadata.operations};remoteMs=j.seconds*1000;
}
const totalMs=performance.now()-t;
const b=Buffer.from(result.data,"base64");
if(createHash("sha256").update(b).digest("hex")!==result.sha256||result.width!==w||result.height!==h||JSON.stringify(result.operations)!==JSON.stringify(operations.map(o=>o.id)))throw Error("Recipe metadata or hash mismatch");
const expected=await sharp(Buffer.from(local.dataBase64.split(",")[1],"base64")).ensureAlpha().raw().toBuffer();
const actual=await sharp(b).ensureAlpha().raw().toBuffer();
if(!expected.equals(actual))throw Error("Pixel parity failed");
console.log(JSON.stringify({mode,recipe:"image-lab/v1",pixels:w*h,stages:operations.map(x=>x.id),inputBytes:png.length,outputBytes:b.length,pixelParity:true,localMs:Math.round(localMs),totalMs:Math.round(totalMs),remoteMs:remoteMs===undefined?null:Math.round(remoteMs),sha256:result.sha256,costUsd:0}));
