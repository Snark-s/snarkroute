// Synthetic end-to-end check; no user files and no secret output.
import {createHash} from "node:crypto";
const base="https://snarks-snarkcompute.ms.fun";
const key=process.env.SNARKCOMPUTE_JOB_KEY;
if(!/^[a-f0-9]{64}$/i.test(key||"")) throw Error("Local job credential missing");
async function request(path,options={}){
 return fetch(base+path,{...options,redirect:"error",signal:AbortSignal.timeout(20000)});
}
const health=await request("/health");
if(!health.ok)throw Error("Runtime health HTTP "+health.status);
const info=await health.json();
if(info.service!=="snarkcompute"||info.version!==3||info.execution_enabled!==true)throw Error("Authenticated v3 worker not ready");
const job={op:"mesh_box",size:[10,20,30],format:"stl"};
async function submit(credential, payload=job){
 const headers={"Content-Type":"application/json"};
 if(credential) headers["X-SnarkCompute-Key"]=credential;
 return request("/jobs",{method:"POST",headers,body:JSON.stringify(payload)});
}
for(const credential of [null,key==="0".repeat(64)?"1".repeat(64):"0".repeat(64)]){
 const r=await submit(credential);
 if(r.status!==403)throw Error("Unauthenticated request not refused: HTTP "+r.status);
}
console.log("Anonymous and incorrect-key requests refused");
const invalid=await submit(key,{op:"unsupported"});
if(invalid.status!==400)throw Error("Unsupported operation not refused: HTTP "+invalid.status);
const r=await submit(key);
if(!r.ok)throw Error("Authorized job HTTP "+r.status);
const j=await r.json();
const b=Buffer.from(j.data||"","base64");
const hash=createHash("sha256").update(b).digest("hex");
if(j.ok!==true||j.op!==job.op||j.mime!=="model/stl"||hash!==j.sha256||b.length!==684||b.readUInt32LE(80)!==12)throw Error("Artifact validation failed");
console.log(JSON.stringify({status:"verified",version:3,operation:j.op,bytes:b.length,triangles:12,sha256:hash,seconds:j.seconds,costUsd:0}));
