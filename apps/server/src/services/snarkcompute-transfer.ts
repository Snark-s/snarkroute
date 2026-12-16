import {createHash} from "node:crypto";
import type {VideoProxyJob} from "./portable-video";
export const TRANSFER_CHUNK=1024*1024;
export const TRANSFER_LIMIT=64*TRANSFER_CHUNK;
export const INLINE_LIMIT=8*TRANSFER_CHUNK;
const BASE="https://snarks-snarkcompute.ms.fun/transfer/";
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
type TransferState={id:string;size:number;sha256:string;offset:number;state:string;result?:any};
export async function transferVideo(job:VideoProxyJob,input:Buffer,taskId:string,key:string,signal:AbortSignal,fetcher:typeof fetch=fetch,checkpoint?:(data:Record<string,unknown>)=>Promise<void>){
 if(!/^[a-f0-9]{64}$/i.test(key)||input.length>TRANSFER_LIMIT||input.length<12||sha(input)!==job.inputSha256)throw Error("Invalid approved transfer");
 const id=sha(Buffer.from(taskId+":"+job.inputSha256+":"+job.profile)).slice(0,32);
 const headers={"X-SnarkCompute-Key":key};
 async function request(path:string,body:unknown,chunk?:{offset:number;sha:string},timeout=12000){
  const response=await fetcher(BASE+path,{method:"POST",redirect:"error",headers:{...headers,"Content-Type":chunk?"application/octet-stream":"application/json",...(chunk?{"X-Chunk-Offset":String(chunk.offset),"X-Chunk-Sha256":chunk.sha}:{})},body:chunk?new Uint8Array(body as Buffer):JSON.stringify(body),signal:AbortSignal.any([signal,AbortSignal.timeout(timeout)])});
  if(!response.ok)throw Error("Artifact transfer HTTP "+response.status);
  return response;
 }
 async function state(path:string,body:unknown={},timeout=12000):Promise<TransferState>{
  const r=await request(path,body,undefined,timeout);
  const v=await r.json() as TransferState;
  if(v.id!==id||v.sha256!==job.inputSha256||v.size!==input.length||!Number.isSafeInteger(v.offset)||v.offset<0||v.offset>input.length||(v.offset!==input.length&&v.offset%TRANSFER_CHUNK))throw Error("Invalid transfer receipt");
  return v;
 }
 async function retry<T>(f:()=>Promise<T>):Promise<T>{
  let error:unknown;
  for(let n=0;n<3;n++){if(signal.aborted)throw Error("Transfer cancelled");try{return await f();}catch(e){error=e;if(e instanceof Error&&e.message.startsWith("Artifact transfer HTTP 4"))throw e;}}
  throw error;
 }
 let s=await retry(()=>state("begin",{id,size:input.length,sha256:job.inputSha256,profile:job.profile}));
 if(s.state==="uploading"){
  for(let offset=s.offset;offset<input.length;){
   const part=input.subarray(offset,offset+TRANSFER_CHUNK);
   const next=await retry(async()=>{
    const r=await request(id+"/chunk",part,{offset,sha:sha(part)});
    const v=await r.json() as TransferState;
    if(v.id!==id||v.sha256!==job.inputSha256||v.size!==input.length||v.state!=="uploading"||v.offset!==offset+part.length)throw Error("Invalid chunk receipt");
    return v.offset;
   });
   offset=next;
   if(checkpoint)await checkpoint({phase:"uploading",transferId:id,offset,total:input.length});
  }
  if(checkpoint)await checkpoint({phase:"remote_execution",transferId:id,offset:input.length,total:input.length});
  // No repeated execution after an ambiguous response. Reconcile by status only.
  try{s=await state(id+"/run",{},45000);}catch(e){s=await retry(()=>state(id+"/status"));if(s.state!=="done")throw e;}
 }
 if(s.state!=="done"||!s.result||!Number.isSafeInteger(s.result.size)||s.result.size<12||s.result.size>INLINE_LIMIT||!/^[a-f0-9]{64}$/.test(s.result.sha256))throw Error("Remote execution incomplete; reconcile before replay");
 const result=s.result,parts:Buffer[]=[];
 for(let offset=0;offset<result.size;offset+=TRANSFER_CHUNK){
  const expected=Math.min(TRANSFER_CHUNK,result.size-offset);
  const part=await retry(async()=>{
   const r=await request(id+"/download",{offset});
   if(Number(r.headers.get("content-length"))!==expected)throw Error("Invalid download length");
   const b=Buffer.from(await r.arrayBuffer());if(b.length!==expected)throw Error("Incomplete download chunk");
   return b;
  });
  parts.push(part);
 }
 const output=Buffer.concat(parts);
 if(sha(output)!==result.sha256)throw Error("Downloaded digest mismatch");
 // Result is kept on the remote node until the caller has saved and checked it.
 return {result:{...result,data:output.toString("base64")},transferId:id,cleanup:async()=>{await request(id+"/delete",{});}};
}
