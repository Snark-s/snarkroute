// Deploy the bounded authenticated v3 application to the existing owner-approved Protected Studio.
import {spawnSync} from "node:child_process";
import {mkdtempSync,writeFileSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
const key=process.env.MODELSCOPE_API_KEY;
const repo="Snarks/SnarkCompute";
const tier="platform/2v-cpu-16g-mem";
const origin="https://modelscope.ai/openapi/v1";
if(!key) throw Error("Missing local ModelScope token");
async function api(path,method="GET"){
 const r=await fetch(origin+path,{method,headers:{Authorization:"Bearer "+key},redirect:"error",signal:AbortSignal.timeout(15000)});
 const j=await r.json();
 if(!r.ok||!j.success) throw Error("ModelScope "+method+" "+path+" HTTP "+r.status+" "+String(j.code||""));
 return j.data;
}
async function check(){
 const s=await api("/studios/"+repo);
 const h=await api("/studios/hardware?sdk_type=docker&studio="+encodeURIComponent(repo));
 if(s.visibility!=="protected"||s.hardware!==tier||s.sdk_type!=="docker"||!h.hardware?.some(x=>x.name===tier&&x.resource_type==="free"&&x.supported_sdk_types.includes("docker"))) throw Error("Protected free Docker configuration not confirmed");
 return s;
}
const gitEnv={...Object.fromEntries(Object.entries(process.env).filter(([name])=>/^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|PROGRAMFILES|COMSPEC|PATHEXT)$/i.test(name))),GIT_TERMINAL_PROMPT:"0",GCM_INTERACTIVE:"Never",GIT_CONFIG_COUNT:"2",GIT_CONFIG_KEY_0:"http.https://www.modelscope.ai/.extraheader",GIT_CONFIG_VALUE_0:"Authorization: Basic "+Buffer.from("oauth2:"+key).toString("base64"),GIT_CONFIG_KEY_1:"credential.helper",GIT_CONFIG_VALUE_1:"",GIT_TRACE:"0",GIT_CURL_VERBOSE:"0"};
function git(args,cwd){
 const p=spawnSync("git",args,{cwd,env:gitEnv,encoding:"utf8",timeout:25000,windowsHide:true});
 if(p.status!==0){console.log("git "+args[0]+" failed, exit="+p.status+"; "+(p.stderr||"").replaceAll(key,"[REDACTED]").replace(/Authorization:.*$/gim,"[REDACTED]").replace(/https:\/\/[^\s@]+@/g,"https://[REDACTED]@").slice(0,500));throw Error("Git "+args[0]+" failed")}
 return p.stdout.trim();
}
const app=readFileSync(new URL("../workers/snarkcompute/worker.py",import.meta.url),"utf8");
const transfer=readFileSync(new URL("../workers/snarkcompute/artifact_transfer.py",import.meta.url),"utf8");
const video=readFileSync(new URL("../workers/snarkcompute/video_proxy.py",import.meta.url),"utf8");
const core=readFileSync(new URL("../apps/server/src/services/image-lab.ts",import.meta.url),"utf8");
const runner=readFileSync(new URL("../apps/server/src/services/snarkcompute-image-lab-runner.mjs",import.meta.url),"utf8");
const docker=`FROM node:22-bookworm-slim AS recipe
WORKDIR /recipe
RUN npm install --prefix /recipe --omit=dev --no-audit --no-fund sharp@0.34.5
FROM python:3.11-slim-bookworm
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends libstdc++6 libatomic1 ffmpeg && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir Pillow==12.3.0
COPY --from=recipe /usr/local/bin/node /usr/local/bin/node
COPY --from=recipe /recipe/node_modules /recipe/node_modules
COPY image-lab.ts snarkcompute-image-lab-runner.mjs /recipe/
COPY app.py video_proxy.py artifact_transfer.py /app/
ENV PYTHONUNBUFFERED=1
EXPOSE 7860
CMD ["python", "/app/app.py"]
`;
if(!/^[a-f0-9]{64}$/i.test(process.env.SNARKCOMPUTE_JOB_KEY||"")) throw Error("Local application key not configured");
try {
 const s=await check();
 console.log("Protected free tier confirmed; state="+s.status);
 const dir=mkdtempSync(join(tmpdir(),"snarkcompute-"));
 git(["clone","--no-tags","https://www.modelscope.ai/studios/"+repo+".git",dir],process.cwd());
 const branch=git(["branch","--show-current"],dir);
 if(branch!=="master")throw Error("Unexpected branch "+branch);
 writeFileSync(join(dir,"app.py"),app);
 writeFileSync(join(dir,"video_proxy.py"),video);
 writeFileSync(join(dir,"artifact_transfer.py"),transfer);
 writeFileSync(join(dir,"Dockerfile"),docker);
 writeFileSync(join(dir,"image-lab.ts"),core);
 writeFileSync(join(dir,"snarkcompute-image-lab-runner.mjs"),runner);
 git(["add","--","app.py","video_proxy.py","artifact_transfer.py","Dockerfile","image-lab.ts","snarkcompute-image-lab-runner.mjs"],dir);
 if(git(["status","--porcelain"],dir)){
   git(["-c","user.name=SnarkRoute","-c","user.email=snarkroute@users.noreply.modelscope.ai","commit","-m","Deploy bounded resumable video artifact transfer"],dir);
   git(["push","origin","master"],dir);
 }
 console.log("Worker code synced; commit="+git(["rev-parse","HEAD"],dir));
 await check();
 const d=await api("/studios/"+repo+"/deploy","POST");
 console.log("Deploy accepted; response keys="+Object.keys(d||{}).join(","));
} catch(e){console.log(String(e.message).replaceAll(key,"[REDACTED]"));process.exitCode=1}
