import {config} from "dotenv";
import {envPath} from "../src/server-paths";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
if(!token)throw Error("No Forms token configured");
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3";
for(const path of ["","/form"]){
 const r=await fetch(base+path,{headers:{"Authorization":"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj"},signal:AbortSignal.timeout(15000),redirect:"error"});
 if(!r.ok){console.log({path,status:r.status});continue;}
 const d=await r.json();
 console.log(JSON.stringify({path,id:d.id,keys:Object.keys(d),styles:d.styles??null,iframe:d.iframe,max_count:d.max_count,is_published:d.is_published}));
}
