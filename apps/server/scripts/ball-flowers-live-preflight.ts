import {config} from "dotenv";
import {envPath} from "../src/server-paths";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
if(!token)throw Error("Forms token not configured");
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3";
async function get(path:string){const r=await fetch(base+path,{headers:{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj"},signal:AbortSignal.timeout(15000),redirect:"error"});if(!r.ok)throw Error("HTTP "+r.status);return r.json();}
const f=await get(""), intro=await get("/questions/148080425"), access=await get("/access"), data=await get("/answers?format=raw&use_slugs=true&page_size=100");
if(!Array.isArray(data.answers))throw Error("Unexpected answers");
console.log(JSON.stringify({id:f.id,name:f.name,testTitle:intro.label,style:f.styles?.name,max_count:f.max_count,published:f.is_published,iframe:f.iframe,access:access.map((a:any)=>({action:a.action,access:a.access})),answerCount:data.answers.length,next:!!data.next?.next_url,answers:data.answers.map((a:any)=>({id:a.id,created:a.created,explicitTest:/^\s*(ТЕСТ|TEST)\s*$/iu.test(a.data?.contact?.value??"")}))}));
