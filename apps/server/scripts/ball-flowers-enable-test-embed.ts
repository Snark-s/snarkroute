import {config} from "dotenv";
import {envPath} from "../src/server-paths";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3";
async function api(path:string,method="GET",body?:unknown,auth=true){
 const r=await fetch(base+path,{method,headers:{...(auth?{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj"}:{}),"Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000),redirect:"error"});
 if(!r.ok){console.log(JSON.stringify({path,status:r.status,detail:(await r.text()).slice(0,800)}));throw Error("API failure");}return r.status===204?null:r.json();
}
async function main(){
 const f=await api("");const b=await api("/questions/148080425");
 if(f.is_published!==true||f.iframe!==true||f.need_auth!==false||f.max_count!==10||!b.label.includes("ТЕСТ"))throw Error("Test safeguards missing");
 const access=await api("/access");if(access.find((a:any)=>a.action==="change")?.access!=="restricted")throw Error("Editing not restricted");
 await api("/access","POST",{action:"submit",access:"public"});
 try{
  const permissions=await api("/access");
  if(permissions.find((a:any)=>a.action==="change")?.access!=="restricted"||permissions.find((a:any)=>a.action==="submit")?.access!=="public")throw Error("Unexpected permissions");
  const anon=await api("/form","GET",undefined,false);
  if(anon.id!=="6b1476feff846534ab8cc8d3"||anon.iframe!==true||!anon.pages?.length)throw Error("Anonymous access failed");
  console.log(JSON.stringify({anonymousForm:true,pages:anon.pages.length,onlyIframe:anon.iframe,editing:"restricted",maxAnswers:f.max_count}));
 }catch(e){await api("/access","POST",{action:"submit",access:"common"});throw e;}
}
main().catch(e=>{console.log("STOP "+e.message);process.exitCode=1;});
