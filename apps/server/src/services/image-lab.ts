import sharp from "sharp";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const numberParam = (id: string, label: string, value: number, min: number, max: number, step = 1) => ({id, label, type: "number" as const, default: value, min, max, step});
const repoFile = (path: string) => fileURLToPath(new URL("../../../../" + path, import.meta.url));
const VISION_WORKER = repoFile("workers/depth/vision_worker.py");
const VISION_PYTHON = process.env.SNARKROUTE_DEPTH_PYTHON ?? repoFile("workers/local-upscale/.venv/Scripts/python.exe");
const DEPTH_ROOT = process.env.SNARKROUTE_DEPTH_ROOT ?? "I:\\AI\\models";
const DEPTH_WEIGHTS = {
  vits: DEPTH_ROOT + "\\depth_anything_v2\\depth_anything_v2_vits.pth",
  vitb: DEPTH_ROOT + "\\depth_anything_v2\\depth_anything_v2_vitb.pth",
  vitl: DEPTH_ROOT + "\\ControlNetPreprocessor\\depth_anything_v2\\depth_anything_v2_vitl.safetensors",
};
const MASK_WEIGHTS = process.env.SNARKROUTE_U2NET ?? join(homedir(), ".u2net", "u2net.onnx");
type Vision = { op: "depth"|"normals"|"segmentation"|"stereo"|"relight"|"psd"; encoder?: keyof typeof DEPTH_WEIGHTS; mask?: boolean };
const VISION: Record<string, Vision> = {
  depth_small: { op: "depth", encoder: "vits" }, depth: { op: "depth", encoder: "vitb" }, depth_large: { op: "depth", encoder: "vitl" },
  normals: { op: "normals", encoder: "vits" }, segmentation: { op: "segmentation", mask: true },
  stereo: { op: "stereo", encoder: "vits" }, relight: { op: "relight", encoder: "vits" }, psd: { op: "psd", encoder: "vits", mask: true },
};
type LabParam = { id: string; label: string; type: "number"|"text"; default: number|string; min: number; max: number; step: number };
type LabOperation = { id: string; title: string; description?: string; reason?: string; available: boolean; localOnly?: boolean; labOnly?: boolean; params: LabParam[] };
const size = () => numberParam("size", "Детализация", 518, 266, 1036, 14);
function visionOperation(id: string, title: string, description: string, params: LabParam[], labOnly = false): LabOperation {
  const v = VISION[id];
  const files = [VISION_WORKER, VISION_PYTHON, ...(v.encoder ? [DEPTH_WEIGHTS[v.encoder]] : []), ...(v.mask ? [MASK_WEIGHTS] : [])];
  const available = files.every(path => existsSync(path));
  return { id, title, description, available, localOnly: true, labOnly, params,
    reason: available ? undefined : "Не найдены веса модели или Python-окружение." };
}
export const IMAGE_LAB_OPERATIONS: LabOperation[] = [
  { id: "sobel", title: "Контуры Sobel", description: "Градиент яркости", available: true, params: [] },
  { id: "canny", title: "Контуры Canny", description: "Сглаживание, подавление немаксимумов и двойной порог", available: true, params: [numberParam("low","Нижний порог",40,1,255),numberParam("high","Верхний порог",100,1,255)] },
  { id: "threshold", title: "Маска яркости", description: "Бинарная маска по яркости", available: true, params: [numberParam("threshold","Порог",128,0,255)] },
  { id: "invert", title: "Инверсия", description: "Инвертировать RGB, сохраняя альфу", available: true, params: [] },
  { id: "grayscale", title: "Оттенки серого", description: "Перевод в чёрно-белое изображение", available: true, params: [] },
  { id: "color", title: "Цветокоррекция", description: "Яркость, насыщенность, контраст", available: true, params: [numberParam("brightness","Яркость",1,0,3,.05),numberParam("saturation","Насыщенность",1.15,0,3,.05),numberParam("contrast","Контраст",1,0,3,.05),numberParam("hue","Тон",0,-180,180)] },
  visionOperation("depth_small", "Карта глубины · Small", "Быстрая, 16 бит. Можно в коммерцию (Apache 2.0)", [size(), numberParam("invert","Инвертировать (0/1)",0,0,1)]),
  visionOperation("depth", "Карта глубины", "Base, 16 бит, белое — ближе. Только некоммерческое (CC-BY-NC)", [size(), numberParam("invert","Инвертировать (0/1)",0,0,1)]),
  visionOperation("depth_large", "Карта глубины · Large", "16 бит. Только некоммерческое (CC-BY-NC)", [size(), numberParam("invert","Инвертировать (0/1)",0,0,1)]),
  visionOperation("normals", "Карта нормалей", "Из глубины Depth Small (не NormalBAE)", [size(), numberParam("strength","Сила рельефа",1,0.1,5,0.1), numberParam("directx","DirectX (0/1)",0,0,1)]),
  visionOperation("segmentation", "Сегментация", "Главный объект против фона (U²-Net)", [numberParam("cutout","0 — маска, 1 — вырезка",0,0,1)]),
  visionOperation("stereo", "Стереоскопия", "Стереопара из одной картинки, глубина считается сама", [size(), numberParam("strength","Параллакс, % ширины",2.5,0.5,8,0.5), numberParam("mode","0 — пара рядом, 1 — анаглиф",0,0,1)]),
  visionOperation("relight", "Переосвещение", "Новый направленный свет по рельефу", [size(), numberParam("azimuth","Откуда свет, ° (90 — сверху)",135,0,360,5), numberParam("elevation","Высота света, °",40,5,90,5), numberParam("intensity","Яркость света",1,0,3,0.1), numberParam("ambient","Заполняющий свет",0.45,0.05,2,0.05), numberParam("relief","Сила рельефа",1,0.1,5,0.1)]),
  visionOperation("psd", "PSD", "Слои: оригинал, фон, передний план, глубина, нормали (до 6 Мп)", [size()], true),
  { id: "banana", title: "Nano Banana · редактирование", description: "Платно: облачный Gemini через Model Gateway, только из этой лаборатории", available: true, localOnly: true, labOnly: true,
    params: [{ id: "prompt", label: "Что изменить", type: "text", default: "", min: 0, max: 4000, step: 0 }] },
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
function runVisionWorker(id: string, png: Buffer, params: Record<string, number>): Promise<Buffer> {
  const v = VISION[id];
  const args = [VISION_WORKER, "--op", v.op, "--params", JSON.stringify(params)];
  if (v.encoder) args.push("--encoder", v.encoder, "--weights", DEPTH_WEIGHTS[v.encoder]);
  if (v.mask) args.push("--mask-weights", MASK_WEIGHTS);
  return new Promise((resolve, reject) => {
    const child = spawn(VISION_PYTHON, args, { windowsHide: true });
    const out: Buffer[] = []; let err = "";
    const timer = setTimeout(() => child.kill(), 600_000);
    child.stdout.on("data", chunk => out.push(chunk));
    child.stderr.on("data", chunk => { err = (err + chunk).slice(-2000); });
    child.on("error", e => { clearTimeout(timer); reject(e); });
    child.on("close", code => { clearTimeout(timer); if (code === 0 && out.length) resolve(Buffer.concat(out)); else reject(new Error("Vision worker failed: " + (err.trim().split("\n").pop() || "timeout"))); });
    child.stdin.on("error", () => {});
    child.stdin.end(png);
  });
}
// One model in memory at a time.
let visionQueue: Promise<unknown> = Promise.resolve();
function queuedVision(id: string, png: Buffer, params: Record<string, number>): Promise<Buffer> {
  const job = visionQueue.then(() => runVisionWorker(id, png, params));
  visionQueue = job.catch(() => {});
  return job;
}
async function runBananaEdit(png: Buffer, prompt: string): Promise<Buffer> {
  const { modelGatewayJobService } = await import("../model-gateway-jobs/service");
  const dir = await mkdtemp(join(tmpdir(), "image-lab-banana-")), path = join(dir, "source.png");
  await writeFile(path, png);
  const created = await modelGatewayJobService.create({
    capability: "image.edit", nodeType: "ai.image.generate", outputMediaType: "image",
    modelId: "image.nano-banana", providerModelId: "image.nano-banana", provider: "auto", prompt, parameters: {},
    inputs: [{ kind: "image", role: "reference", index: 0, assetId: "local:source.png", path }],
    hostType: "api", sourceContext: { client: "image-lab" }, routingPolicy: { allowPaid: true },
  });
  const deadline = Date.now() + 600_000;
  for (;;) {
    const job = await modelGatewayJobService.get(created.id);
    if (job?.status === "completed") {
      const result = job.outputs?.[0]?.path ?? job.result?.path;
      if (!result) throw new Error("Nano Banana не вернула изображение.");
      return sharp(await readFile(result)).png().toBuffer();
    }
    if (!job || job.status === "failed" || job.status === "cancelled") throw new Error("Nano Banana: " + (job?.error ?? "задача не выполнена") + " (" + created.id + ")");
    if (Date.now() > deadline) throw new Error("Nano Banana не ответила за 10 минут; задача " + created.id);
    await new Promise(done => setTimeout(done, 1500));
  }
}
export async function runImageLab(input:ImageLabRunInput,options:{allowPaid?:boolean}={}){
  const attachments:Array<{name:string;mimeType:string;dataBase64:string}>=[];
  if(!Array.isArray(input.operations)||input.operations.length<1||input.operations.length>20)throw new Error("Select 1–20 operations.");
  const unavailable=input.operations.find(o=>!o||!IMAGE_LAB_OPERATIONS.some(c=>c.id===o.id&&c.available));
  if(unavailable!==undefined || input.operations.some(o=>!o))throw new Error("Image operation unavailable: "+(unavailable?.id??"invalid"));
  let buf=decodeDataUrl(input.dataBase64); const metadata=await sharp(buf,{limitInputPixels:MAX_PIXELS}).metadata();
  if(!metadata.width||!metadata.height||metadata.width*metadata.height>MAX_PIXELS)throw new Error("Maximum 16 megapixels.");
  for(const o of input.operations){
    if(o.id==="banana"){
      const prompt=typeof o.params?.prompt==="string"?o.params.prompt.trim():"";
      if(!prompt||prompt.length>4000)throw new Error("Invalid parameter prompt: напиши, что изменить.");
      if(!options.allowPaid)throw new Error("Nano Banana платная: запуск только владельцем из Лаборатории.");
      buf=await runBananaEdit(await sharp(buf,{limitInputPixels:MAX_PIXELS}).png().toBuffer(),prompt);
      continue;
    }
    const vision=VISION[o.id];
    if(vision){
      const definition=IMAGE_LAB_OPERATIONS.find(c=>c.id===o.id)!;
      const params=Object.fromEntries(definition.params.map(p=>[p.id,param(o.params,p.id,p.default as number,p.min,p.max)]));
      const source=await sharp(buf,{limitInputPixels:MAX_PIXELS}).png().toBuffer();
      const output=await queuedVision(o.id,source,params);
      // A PSD is a download; the chain keeps the picture itself.
      if(vision.op==="psd")attachments.push({name:"image-lab.psd",mimeType:"image/vnd.adobe.photoshop",dataBase64:"data:image/vnd.adobe.photoshop;base64,"+output.toString("base64")});
      else buf=output;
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
  const encoder=input.operations.map(o=>VISION[o.id]?.encoder).find(Boolean)??"not-used";
  const provider=input.operations.some(o=>o.id==="banana")?"model-gateway":input.operations.some(o=>VISION[o.id])?"local":"cpu";
  const result=await sharp(buf).metadata();
  return {dataBase64:"data:image/png;base64,"+buf.toString("base64"),mimeType:"image/png",width:result.width,height:result.height,attachments,operations:input.operations,provenance:{provider,operations:input.operations.map(o=>o.id),depth:encoder}};
}
