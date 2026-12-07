import { config } from "dotenv";
import { envPath } from "../src/server-paths";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3";
async function api(path:string,method="GET",body?:unknown){
 const r=await fetch(base+path,{method,headers:{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj","Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(18000),redirect:"error"});
 if(!r.ok){console.log(JSON.stringify({path,status:r.status,detail:(await r.text()).slice(0,1000)}));throw Error("API failure");}
 return r.status===204?null:r.json();
}
async function main(){
 if(!token)throw Error("No token");
 const f=await api("");if(f.is_published)throw Error("Published form");
 const list=()=>api("/questions").then(x=>x.pages.flatMap((p:any)=>p.items));
 const req=[{type:"required"}];
 for(const n of [1,2])for(const [suffix,label] of [["lady","Имя дамы"],["cavalier","Имя кавалера"]]){
   const slug="studio_fixed_"+n+"_"+suffix;
   const q=(await list()).find((x:any)=>x.slug===slug)??await api("/questions","POST",{type:"string",slug,label:"Пара "+n+" · "+label,validators:req});
   const current=await api("/questions/"+q.id+"/conditions");
   if(!current.items?.length)await api("/questions/"+q.id+"/conditions","POST",{operator:"and",items:[{type:"question",condition:"eq",question:"ticket_type",value:"400058298"}]});
 }
 await api("/questions/148080793","PATCH",{type:"series",label:"Пары начиная с третьей",comment:"Минимум три пары. Для четвёртой и следующих нажмите «Ещё». Укажите имена участников только с их разрешения. Если вы танцуете, включите себя в список."});
 await api("/questions/148080430","PATCH",{type:"integer",hidden:true,validators:[],label:"Количество пар (не используется)"});
 const order=["intro","guest_name","contact","ticket_type","partner_name","studio_fixed_1_lady","studio_fixed_1_cavalier","studio_fixed_2_lady","studio_fixed_2_cavalier","studio_pairs","others_permission","comment","data_consent_v1","pair_count"];
 for(let i=0;i<order.length;i++){const items=await list();const pos=items.findIndex((x:any)=>x.slug===order[i]);if(pos!==i&&pos>=0)await api("/questions/"+items[pos].id+"/move","POST",{page:1,position:i+1});}
 const all=await list(); console.log(JSON.stringify(all.map((q:any)=>({slug:q.slug,id:q.id,label:q.label,hidden:q.hidden,validators:q.validators,conditions:q.conditions,items:q.type==="series"?q.items:undefined}))));
}
main().catch(()=>{console.log("STOP");process.exitCode=1;});
