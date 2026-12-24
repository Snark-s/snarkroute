import sharp from "sharp";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const numberParam = (id: string, label: string, value: number, min: number, max: number, step = 1) => ({id, label, type: "number" as const, default: value, min, max, step});
const repoFile = (path: string) => fileURLToPath(new URL("../../../../" + path, import.meta.url));
const DEPTH_WORKER = repoFile("workers/depth/depth_worker.py");
const DEPTH_PYTHON = process.env.SNARKROUTE_DEPTH_PYTHON ?? repoFile("workers/local-upscale/.venv/Scripts/python.exe");
const DEPTH_MODELS: Record<string, {encoder: string; weights: string}> = {
  depth: { encoder: "vitb", weights: process.env.SNARKROUTE_DEPTH_VITB ?? "I:\\AI\\models\\depth_anything_v2\\depth_anything_v2_vitb.pth" },
  depth_large: { encoder: "vitl", weights: process.env.SNARKROUTE_DEPTH_VITL ?? "I:\\AI\\models\\ControlNetPreprocessor\\depth_anything_v2\\depth_anything_v2_vitl.safetensors" },
};
function depthOperation(id: string, title: string) {
  const available = [DEPTH_WORKER, DEPTH_PYTHON, DEPTH_MODELS[id].weights].every(path => existsSync(path));
  return { id, title, description: "Depth Anything V2 локально, 16 бит, белое — ближе. Только некоммерческое (CC-BY-NC)", available, localOnly: true,
    reason: available ? undefined : "Не найдены веса Depth Anything V2 или Python-окружение.",
    params: [numberParam("size","Детализация",518,266,1036,14), numberParam("invert","Инвертировать (0/1)",0,0,1)] };
}
export const IMAGE_LAB_OPERATIONS = [
  { id: "sobel", title: "Контуры Sobel", description: "Градиент яркости", available: true, params: [] },
  { id: "canny", title: "Контуры Canny", description: "Сглаживание, подавление немаксимумов и двойной порог", available: true, params: [numberParam("low","Нижний порог",40,1,255),numberParam("high","Верхний порог",100,1,255)] },
  { id: "threshold", title: "Маска яркости", description: "Бинарная маска по яркости", available: true, params: [numberParam("threshold","Порог",128,0,255)] },
  { id: "invert", title: "Инверсия", description: "Инвертировать RGB, сохраняя альфу", available: true, params: [] },
  { id: "grayscale", title: "Оттенки серого", description: "Перевод в чёрно-белое изображение", available: true, params: [] },
  { id: "color", title: "Цветокоррекция", description: "Яркость, насыщенность, контраст", available: true, params: [numberParam("brightness","Яркость",1,0,3,.05),numberParam("saturation","Насыщенность",1.15,0,3,.05),numberParam("contrast","Контраст",1,0,3,.05),numberParam("hue","Тон",0,-180,180)] },
  depthOperation("depth", "Карта глубины"),
  depthOperation("depth_large", "Карта глубины · Large"),
  ...[{id:"normals",title:"Карта нормалей",reason:"Нужен проверенный адаптер NormalBAE."},{id:"segmentation",title:"Сегментация",reason:"Нужен адаптер сегментации."},{id:"banana",title:"Nano Banana · редактирование",reason:"Специальные операции ещё не связаны с Model Gateway."},{id:"stereo",title:"Стереоскопия",reason:"Нужны отдельные входы RGB и глубины."},{id:"relight",title:"Переосвещение",reason:"Нужны отдельные входы RGB и нормалей."},{id:"psd",title:"PSD",reason:"Нужен проверенный многослойный экспорт."}].map(o=>({...o,description:o.reason,available:false,params:[]}))
];
export type ImageLabOperationId = string;
export interface ImageLabRunInput { dataBase64: string; operations: Array<{id: string; params?: Record<string,unknown>}> }
const MAX_PIXELS=16_000_000;
const MAX_BYTES=25*1024*1024;
function decodeDataUrl(value: string): Buffer {
  if(typeof value!=="string" || value.length>Math.ceil(MAX_BYTES*4/3)+100) throw new Error("Image too large (25 MiB).");
  const m=/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i.exec(value);
  if(!m) throw new Error("Expected PNG/JPEG/WEBP/GIF data URL.");
  const b=Buffer.from(m[1],"base64"); if(b.length>MAX_BYTES) throw new Error("Image too large.");return b;
}
function param(p: Record<string,unknown>|undefined,id:string,d:number,min:number,max:number){const v=p?.[id]??d;if(typeof v!=="number"||!Number.isFinite(v)||v<min||v>max)throw new Error("Invalid parameter "+id);return v;}
function edges(gray:Buffer,w:number,h:number,canny:boolean,low:number,high:number):Buffer {
  const n=w*h, mag=new Float32Array(n), dir=new Uint8Array(n), out=Buffer.alloc(n);
  for(let y=1;y<h-1;y++) for(let x=1;x<w-1;x++){
    const i=y*w+x;
    const a=gray[i-w-1],b=gray[i-w],c=gray[i-w+1],d=gray[i-1],f=gray[i+1],g=gray[i+w-1],j=gray[i+w],k=gray[i+w+1];
    const gx=c+2*f+k-a-2*d-g,gy=g+2*j+k-a-2*b-c;
    mag[i]=Math.hypot(gx,gy); dir[i]=Math.round((Math.atan2(gy,gx)*180/Math.PI+180)/45)%4;
    if(!canny)out[i]=Math.min(255,mag[i]);
  }
  if(!canny)return out;
  if(low>high)throw new Error("Lower threshold exceeds upper threshold.");
  const pending=new Int32Array(n);let tail=0,head=0;
  for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){
    const i=y*w+x;const delta=[1,w+1,w,w-1][dir[i]];const m=mag[i];
    if(m>=low&&m>=mag[i-delta]&&m>=mag[i+delta]){out[i]=m>=high?255:128;if(out[i]===255)pending[tail++]=i;}
  }
  while(head<tail){const i=pending[head++],x=i%w,y=Math.floor(i/w);
    for(let yy=-1;yy<=1;yy++)for(let xx=-1;xx<=1;xx++){if(x+xx<0||x+xx>=w||y+yy<0||y+yy>=h)continue;const j=i+yy*w+xx;if(out[j]===128){out[j]=255;pending[tail++]=j;}}
  }
  for(let i=0;i<n;i++)if(out[i]!==255)out[i]=0;return out;
}
function runDepthWorker(id: string, png: Buffer, size: number): Promise<Buffer> {
  const model = DEPTH_MODELS[id];
  return new Promise((resolve, reject) => {
    const child = spawn(DEPTH_PYTHON, [DEPTH_WORKER, "--encoder", model.encoder, "--weights", model.weights, "--size", String(Math.round(size))], { windowsHide: true });
    const out: Buffer[] = []; let err = "";
    const timer = setTimeout(() => child.kill(), 600_000);
    child.stdout.on("data", chunk => out.push(chunk));
    child.stderr.on("data", chunk => { err = (err + chunk).slice(-2000); });
    child.on("error", e => { clearTimeout(timer); reject(e); });
    child.on("close", code => { clearTimeout(timer); if (code === 0 && out.length) resolve(Buffer.concat(out)); else reject(new Error("Depth worker failed: " + (err.trim().split("\n").pop() || "timeout"))); });
    child.stdin.on("error", () => {});
    child.stdin.end(png);
  });
}
// One depth model in memory at a time.
let depthQueue: Promise<unknown> = Promise.resolve();
function queuedDepth(id: string, png: Buffer, size: number): Promise<Buffer> {
  const job = depthQueue.then(() => runDepthWorker(id, png, size));
  depthQueue = job.catch(() => {});
  return job;
}
export async function runImageLab(input:ImageLabRunInput){
  if(!Array.isArray(input.operations)||input.operations.length<1||input.operations.length>20)throw new Error("Select 1–20 operations.");
  const unavailable=input.operations.find(o=>!o||!IMAGE_LAB_OPERATIONS.some(c=>c.id===o.id&&c.available));
  if(unavailable!==undefined || input.operations.some(o=>!o))throw new Error("Image operation unavailable: "+(unavailable?.id??"invalid"));
  let buf=decodeDataUrl(input.dataBase64); const metadata=await sharp(buf,{limitInputPixels:MAX_PIXELS}).metadata();
  if(!metadata.width||!metadata.height||metadata.width*metadata.height>MAX_PIXELS)throw new Error("Maximum 16 megapixels.");
  for(const o of input.operations){
    if(DEPTH_MODELS[o.id]){
      const size=param(o.params,"size",518,266,1036), invert=param(o.params,"invert",0,0,1);
      buf=await queuedDepth(o.id,await sharp(buf,{limitInputPixels:MAX_PIXELS}).png().toBuffer(),size);
      // toColourspace("grey16") keeps all 16 bits through negate.
      if(invert>=.5)buf=await sharp(buf).negate().toColourspace("grey16").png().toBuffer();
      continue;
    }
    let image=sharp(buf,{limitInputPixels:MAX_PIXELS});
    if(o.id==="grayscale")image=image.grayscale();
    else if(o.id==="invert")image=image.negate({alpha:false});
    else if(o.id==="color"){const contrast=param(o.params,"contrast",1,0,3);image=image.modulate({saturation:param(o.params,"saturation",1.15,0,3),brightness:param(o.params,"brightness",1,0,3),hue:param(o.params,"hue",0,-180,180)}).linear(contrast,128*(1-contrast));}
    else if(o.id==="threshold")image=image.grayscale().threshold(param(o.params,"threshold",128,0,255));
    else if(o.id==="sobel"||o.id==="canny"){
      if(o.id==="canny")image=image.blur(1);
      const {data,info}=await image.removeAlpha().toColourspace("b-w").raw().toBuffer({resolveWithObject:true});
      if(info.channels!==1)throw new Error("Expected grayscale pixels.");
      const edge=edges(data,info.width,info.height,o.id==="canny",param(o.params,"low",40,1,255),param(o.params,"high",100,1,255));
      image=sharp(edge,{raw:{width:info.width,height:info.height,channels:1}});
    }
    // Materialize each stage; libvips may otherwise reorder or coalesce operations.
    buf=await image.png().toBuffer();
  }
  return {dataBase64:"data:image/png;base64,"+buf.toString("base64"),mimeType:"image/png",width:metadata.width,height:metadata.height,operations:input.operations,provenance:{provider:input.operations.some(o=>DEPTH_MODELS[o.id])?"local":"cpu",operations:input.operations.map(o=>o.id),depth:input.operations.map(o=>DEPTH_MODELS[o.id]?.encoder).find(Boolean)??"not-used"}};
}
