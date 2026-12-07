import {config} from "dotenv";
import {envPath} from "../src/server-paths";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3";
async function api(path:string,method="GET",body?:unknown){
 const r=await fetch(base+path,{method,headers:{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj","Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000),redirect:"error"});
 if(!r.ok){console.log(JSON.stringify({path,status:r.status,detail:(await r.text()).slice(0,700)}));throw Error("API failure");}return r.status===204?null:r.json();
}
async function main(){
 if(!token)throw Error("No token");
 const f=await api("");if(f.is_public!==false||f.id!=="6b1476feff846534ab8cc8d3")throw Error("Unexpected form state");
 const intro=await api("/questions/148080425");
 console.log(JSON.stringify({before:{iframe:f.iframe,need_auth:f.need_auth,max_count:f.max_count,intro}}));
 await api("/questions/148080425","PATCH",{type:"comment",label:"Бал цветов · ТЕСТ",comment:"Тестовая регистрация. Используйте только вымышленные имена, в поле контакта напишите ТЕСТ. Это не заявка на участие в бале. Оплата не требуется."});
 await api("","PATCH",{iframe:true,need_auth:false,max_count:10,share:false,stats:false,allow_multiple_answers:true,show_last_answer:false});
 const updated=await api("");const banner=await api("/questions/148080425");
 if(updated.iframe!==true||updated.need_auth!==false||updated.max_count!==10||!banner.label.includes("ТЕСТ"))throw Error("Test safeguards not confirmed");
 const res=await api("/publish","POST");
 const after=await api("");
 console.log(JSON.stringify({after:{is_public:after.is_public,is_published:after.is_published,iframe:after.iframe,need_auth:after.need_auth,max_count:after.max_count},publish:res&&typeof res==="object"?Object.keys(res):res}));
 if(after.is_public!==true||after.iframe!==true||after.need_auth!==false)throw Error("Publication not confirmed");
}
main().catch(e=>{console.log("STOP "+e.message);process.exitCode=1;});
