// Deploy a fixed, non-sensitive smoke application to the already-created private Studio.
import {spawnSync} from "node:child_process";
import {mkdtempSync,writeFileSync} from "node:fs";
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
 if(s.visibility!=="private"||s.hardware!==tier||s.sdk_type!=="docker"||!h.hardware?.some(x=>x.name===tier&&x.resource_type==="free"&&x.supported_sdk_types.includes("docker"))) throw Error("Private free Docker configuration not confirmed");
 return s;
}
const gitEnv={...process.env,GIT_TERMINAL_PROMPT:"0",GCM_INTERACTIVE:"Never",GIT_CONFIG_COUNT:"2",GIT_CONFIG_KEY_0:"http.https://www.modelscope.ai/.extraheader",GIT_CONFIG_VALUE_0:"Authorization: Basic "+Buffer.from("oauth2:"+key).toString("base64"),GIT_CONFIG_KEY_1:"credential.helper",GIT_CONFIG_VALUE_1:"",GIT_TRACE:"0",GIT_CURL_VERBOSE:"0"};
function git(args,cwd){
 const p=spawnSync("git",args,{cwd,env:gitEnv,encoding:"utf8",timeout:25000,windowsHide:true});
 if(p.status!==0){console.log("git "+args[0]+" failed, exit="+p.status+"; "+(p.stderr||"").replaceAll(key,"[REDACTED]").replace(/Authorization:.*$/gim,"[REDACTED]").replace(/https:\/\/[^\s@]+@/g,"https://[REDACTED]@").slice(0,500));throw Error("Git "+args[0]+" failed")}
 return p.stdout.trim();
}
const app=`from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib, json, os, time
from pathlib import Path

start = time.monotonic()
digest = hashlib.sha256(b"SnarkCompute smoke v1" * 100000).hexdigest()
elapsed = time.monotonic() - start
def read_int(path):
    try:
        v = Path(path).read_text().strip()
        return int(v) if v != "max" else None
    except (OSError, ValueError):
        return None

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        # ModelScope may mount the private app under a proxy path or add a query.
        # Every GET serves the same harmless diagnostic, never a file or command.
        info = {"service":"snarkcompute","version":2,"ok":True,
                "logical_cpu_visible":os.cpu_count(),
                "memory_limit_bytes":read_int("/sys/fs/cgroup/memory.max") or read_int("/sys/fs/cgroup/memory/memory.limit_in_bytes"),
                "smoke_sha256":digest,"smoke_seconds":round(elapsed,6)}
        data = json.dumps(info).encode()
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.send_header("Content-Length",str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def log_message(self, *args):
        pass

ThreadingHTTPServer(("0.0.0.0",7860),Handler).serve_forever()
`;
const docker=`FROM python:3.11-slim
WORKDIR /app
COPY app.py /app/app.py
ENV PYTHONUNBUFFERED=1
EXPOSE 7860
CMD ["python", "/app/app.py"]
`;
try {
 const s=await check();
 console.log("Private free tier confirmed; state="+s.status);
 const dir=mkdtempSync(join(tmpdir(),"snarkcompute-"));
 git(["clone","--no-tags","https://www.modelscope.ai/studios/"+repo+".git",dir],process.cwd());
 const branch=git(["branch","--show-current"],dir);
 if(branch!=="master")throw Error("Unexpected branch "+branch);
 writeFileSync(join(dir,"app.py"),app);
 writeFileSync(join(dir,"Dockerfile"),docker);
 git(["add","--","app.py","Dockerfile"],dir);
 if(git(["status","--porcelain"],dir)){
   git(["-c","user.name=SnarkRoute","-c","user.email=snarkroute@users.noreply.modelscope.ai","commit","-m","Add fixed CPU health smoke"],dir);
   git(["push","origin","master"],dir);
 }
 console.log("Smoke code synced; commit="+git(["rev-parse","HEAD"],dir));
 await check();
 const d=await api("/studios/"+repo+"/deploy","POST");
 console.log("Deploy accepted; response keys="+Object.keys(d||{}).join(","));
} catch(e){console.log(String(e.message).replaceAll(key,"[REDACTED]"));process.exitCode=1}
