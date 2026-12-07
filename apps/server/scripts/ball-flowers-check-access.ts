import {config} from "dotenv";
import {envPath} from "../src/server-paths";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3";
async function get(path:string,auth:boolean){
 const r=await fetch(base+path,{headers:auth?{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj"}:{},signal:AbortSignal.timeout(12000)});
 const j=await r.json().catch(()=>null);
 console.log(JSON.stringify({path,auth,status:r.status,result:path==="/access"?j?.map((x:any)=>({action:x.action,access:x.access})):path==="/form"?(r.ok?{id:j.id,iframe:j.iframe,pages:j.pages?.length}:j):{is_public:j?.is_public,is_published:j?.is_published,iframe:j?.iframe,need_auth:j?.need_auth,max_count:j?.max_count}}));
}
async function main(){await get("",true);await get("/access",true);await get("/form",false)}
main().catch(e=>{console.log(e.message);process.exitCode=1;});
