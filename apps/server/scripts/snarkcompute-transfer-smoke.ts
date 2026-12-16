// Synthetic footage only. Simulate a lost acknowledgement after the first stored chunk.
import {execFileSync} from "node:child_process";
import {mkdtemp,readFile,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {transferVideo} from "../src/services/snarkcompute-transfer";
import {verifyComputeResult} from "../src/agent-ops/snarkcompute-executor";
import {snarkcomputeStatus} from "../src/services/snarkcompute-workshop";
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const key=process.env.SNARKCOMPUTE_JOB_KEY;
if(!key)throw Error("Job key absent");
const status=await snarkcomputeStatus();
if(!status.videoProxyReady||status.videoTransferMaxBytes!==64*1024*1024)throw Error("Large transfer not ready");
const dir=await mkdtemp(join(tmpdir(),"snarkcompute-transfer-smoke-"));
try{
 const path=join(dir,"input.mp4");
 execFileSync("ffmpeg",["-hide_banner","-loglevel","error","-f","lavfi","-i","testsrc2=size=960x540:rate=30","-t","2","-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-movflags","+faststart",path],{timeout:15000,windowsHide:true});
 const original=await readFile(path);
 // Legal MP4 free box padding, to test transport beyond 8 MiB without using owner footage.
 const n=9*1024*1024, padding=Buffer.alloc(n);padding.writeUInt32BE(n);padding.write("free",4);
 const input=Buffer.concat([original,padding]);
 const job={op:"video_proxy",format:"mp4",profile:"preview_360",inputSha256:sha(input)} as const;
 let lost=false,chunks=0,runs=0;
 const transport:typeof fetch=async (url,opts)=>{
  const res=await fetch(url,opts);
  if(String(url).endsWith("/run"))runs++;
  if(String(url).endsWith("/chunk")){
   chunks++;
   if(!lost&&res.ok){lost=true;await res.arrayBuffer();throw Error("Simulated lost acknowledgement");}
  }
  return res;
 };
 const start=performance.now();
 const t=await transferVideo(job,input,"synthetic-transfer-smoke-20261213",key,AbortSignal.timeout(165000),transport);
 const result=verifyComputeResult(job,t.result);
 const out=join(dir,"output.mp4");await writeFile(out,result.bytes);
 const probe=JSON.parse(execFileSync("ffprobe",["-v","error","-show_entries","stream=codec_name,width,height,avg_frame_rate,duration","-of","json",out],{encoding:"utf8",timeout:5000,windowsHide:true}));
 const s=probe.streams[0];
 if(!lost||runs!==1||s.codec_name!=="h264"||s.width!==640||s.height!==360||s.avg_frame_rate!=="24/1"||Math.abs(Number(s.duration)-2)>0.15)throw Error("Transfer or independent verification failed");
 await t.cleanup();
 console.log(JSON.stringify({verified:true,syntheticPaddedMp4:true,inputBytes:input.length,outputBytes:result.bytes.length,chunks,lostAckRecovered:lost,remoteRuns:runs,sha256:result.sha256,seconds:Math.round((performance.now()-start)/100)/10,costUsd:0}));
}finally{await rm(dir,{recursive:true,force:true});}
