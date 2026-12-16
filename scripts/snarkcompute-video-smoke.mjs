// Generated test footage only; no owner files are read or uploaded.
import {execFileSync} from "node:child_process";
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
const key=process.env.SNARKCOMPUTE_JOB_KEY;
if(!/^[a-f0-9]{64}$/i.test(key||""))throw Error("Missing job key");
const dir=mkdtempSync(join(tmpdir(),"snarkcompute-video-smoke-"));
try{
 const source=join(dir,"source.mp4");
 execFileSync("ffmpeg",["-hide_banner","-loglevel","error","-f","lavfi","-i","testsrc2=size=960x540:rate=30","-t","3","-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-movflags","+faststart",source],{timeout:15000,windowsHide:true});
 const input=readFileSync(source),start=performance.now();
 const response=await fetch("https://snarks-snarkcompute.ms.fun/jobs",{method:"POST",headers:{"Content-Type":"application/json","X-SnarkCompute-Key":key},body:JSON.stringify({op:"video_proxy",data:input.toString("base64"),profile:"preview_720"}),redirect:"error",signal:AbortSignal.timeout(45000)});
 if(!response.ok)throw Error("HTTP "+response.status);
 const j=await response.json(),output=Buffer.from(j.data,"base64");
 if(j.ok!==true||j.mime!=="video/mp4"||createHash("sha256").update(output).digest("hex")!==j.sha256||output.length>8*1024*1024)throw Error("Invalid result");
 const path=join(dir,"out.mp4");writeFileSync(path,output);
 const probe=JSON.parse(execFileSync("ffprobe",["-v","error","-show_entries","stream=codec_type,codec_name,width,height,avg_frame_rate,duration","-of","json",path],{encoding:"utf8",timeout:5000,windowsHide:true}));
 const s=probe.streams[0];if(probe.streams.length!==1||s.codec_name!=="h264"||s.width!==1280||s.height!==720||s.avg_frame_rate!=="24/1"||Math.abs(Number(s.duration)-3)>0.15)throw Error("Independent probe failed");
 console.log(JSON.stringify({verified:true,inputBytes:input.length,outputBytes:output.length,computeSeconds:j.seconds,totalSeconds:(performance.now()-start)/1000,codec:s.codec_name,width:s.width,height:s.height,fps:s.avg_frame_rate,duration:s.duration,sha256:j.sha256,costUsd:0}));
}finally{rmSync(dir,{recursive:true,force:true});}
