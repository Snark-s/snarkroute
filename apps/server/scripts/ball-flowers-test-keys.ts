import {config} from "dotenv";
import {envPath} from "../src/server-paths";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3";
async function api(path:string,method="GET",body?:unknown){
 const r=await fetch(base+path,{method,headers:{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj","Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000),redirect:"error"});
 if(!r.ok){console.log(JSON.stringify({status:r.status,path,detail:(await r.text()).slice(0,1200)}));throw Error("API failure");}return r.json();
}
async function main(){
 if(!token)throw Error("No token");
 const f=await api("");if(f.is_public!==false)throw Error("Public form");
 const q=await api("/questions/148080429");
 console.log(JSON.stringify({question:q}));
 const set=await api("/keysets","POST",{name:"Тестирование регистрации 06.12.2026",total:5,is_enabled:true});
 console.log(JSON.stringify({testSet:{id:set.id,name:set.name,total:set.total,used:set.used}}));
}
main().catch(e=>{console.log("STOP "+e.message);process.exitCode=1;});
