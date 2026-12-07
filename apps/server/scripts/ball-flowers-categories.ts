import { config } from "dotenv";
import { envPath } from "../src/server-paths";
import { spawn } from "node:child_process";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
const url="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3/questions/148080429";
const ids:Record<string,string>={lady:"400058295",cavalier:"400058296",couple:"400058297",studio:"400058298"};
const keys=Object.keys(ids);
async function api(method="GET",body?:unknown){
 const r=await fetch(url,{method,headers:{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj","Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000),redirect:"error"});
 if(!r.ok)throw Error("Forms HTTP "+r.status);
 return r.json();
}
async function wp(command:string,input?:unknown):Promise<string>{
 const p=spawn("ssh",["-o","BatchMode=yes","-o","ConnectTimeout=15","beget-wp","cd /home/s/sirano/immersivebal/public_html && wp ball-applications "+command],{stdio:["pipe","pipe","pipe"],windowsHide:true});
 let out="";p.stdout.on("data",b=>out+=b.toString());p.stderr.resume();p.stdin.on("error",()=>{});
 const done=new Promise<number|null>((resolve,reject)=>{p.on("error",reject);p.on("close",resolve)});
 p.stdin.end(input===undefined?undefined:JSON.stringify(input),"utf8");
 if(await done!==0)throw Error("WP command failed");
 return out.trim();
}
function state(q:any):Record<string,boolean>{
 if(q.slug!=="ticket_type"||!Array.isArray(q.items)||q.items.length!==4)throw Error("Unexpected ticket question");
 const v:Record<string,boolean>={};
 for(const k of keys){const item=q.items.find((i:any)=>String(i.id)===ids[k]);if(!item||typeof item.hidden!=="boolean")throw Error("Invalid category");v[k]=!item.hidden;}
 return v;
}
function valid(s:any){return s&&keys.every(k=>typeof s[k]==="boolean")&&Object.keys(s).length===4;}
function same(a:any,b:any){return valid(a)&&valid(b)&&keys.every(k=>a[k]===b[k]);}
async function main(){
 if(!token)throw Error("No token");
 const control=JSON.parse(await wp("categories"));
 let q=await api();let actual=state(q);
 const pending=control.desired?.revision&&control.desired.revision!==control.actual?.revision;
 let revision=control.actual?.revision??"";
 if(pending){
  const target=control.desired.items;if(!valid(target)||!keys.some(k=>target[k]))throw Error("Invalid desired state");
  if(!same(actual,target)){
   const items=q.items.map((i:any)=>{const k=keys.find(k=>ids[k]===String(i.id))!;return {id:i.id,slug:i.slug,label:i.label,hidden:!target[k],...(i.image?{image:{id:i.image.id,links:{},name:i.image.name}}:{})};});
   await api("PATCH",{type:"enum",widget:"radio",items,validators:[{type:"required"}]});
   q=await api();actual=state(q);
   if(!same(actual,target))throw Error("Yandex did not confirm category state");
  }
  revision=control.desired.revision;
 }
 await wp("categories-confirm",{revision,items:actual});
 console.log(JSON.stringify({ok:true,applied:!!pending,open:actual}));
}
main().catch(e=>{console.log("CATEGORY_SYNC_FAILED: "+e.message);process.exitCode=1;});
