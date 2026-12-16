// Same Image Lab implementation on both nodes. Fixed entrypoint, JSON on stdin.
// No user-supplied executable, path, URL or source code.
import { runImageLab } from "./image-lab.ts";
import { createHash } from "node:crypto";
const LIMIT=12*1024*1024;
try {
 const parts=[];let n=0;
 for await(const chunk of process.stdin){n+=chunk.length;if(n>LIMIT)throw Error("Input exceeds recipe limit");parts.push(chunk);}
 const input=JSON.parse(Buffer.concat(parts).toString("utf8"));
 if(!input||Object.keys(input).some(k=>!["dataBase64","operations"].includes(k))||!Array.isArray(input.operations)||input.operations.length<1||input.operations.length>8)throw Error("Invalid recipe");
 for(const o of input.operations){if(!o||Object.keys(o).some(k=>!["id","params"].includes(k))||o.params&&(typeof o.params!=="object"||Array.isArray(o.params)||Object.values(o.params).some(v=>typeof v!=="number"||!Number.isFinite(v))))throw Error("Invalid operation");}
 const result=await runImageLab(input);
 const bytes=Buffer.from(result.dataBase64.split(",")[1],"base64");
 if(bytes.length>8*1024*1024)throw Error("Output exceeds recipe limit");
 process.stdout.write(JSON.stringify({data:bytes.toString("base64"),sha256:createHash("sha256").update(bytes).digest("hex"),width:result.width,height:result.height,operations:result.operations.map(o=>o.id)}));
}catch{process.stderr.write("Image Lab recipe rejected\n");process.exitCode=1;}
