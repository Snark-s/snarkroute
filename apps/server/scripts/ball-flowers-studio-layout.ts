import {config} from "dotenv";
import {envPath} from "../src/server-paths";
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
 const studio={type:"question",condition:"eq",question:"ticket_type",value:"400058298"};
 async function ensure(body:any){return (await list()).find((x:any)=>x.slug===body.slug)??await api("/questions","POST",body);}
 async function cond(id:number,items:any[]){
  const old=await api("/questions/"+id+"/conditions");
  if(!old.items?.length)await api("/questions/"+id+"/conditions","POST",{operator:"and",items});
 }
 for(const [suffix,label] of [["lady","Имя дамы"],["cavalier","Имя кавалера"]]){
  const q=await ensure({type:"string",slug:"studio_fixed_3_"+suffix,label:"Пара 3 · "+label,validators:[{type:"required"}]});
  await cond(q.id,[studio]);
 }
 const gate=await ensure({type:"enum",widget:"checkbox",slug:"studio_extra",label:"Дополнительные пары",items:[{label:"Добавить дополнительные пары"}]});
 await cond(gate.id,[studio]);
 const choice=gate.items[0];
 console.log(JSON.stringify({gate:gate.id,choice:choice.slug}));
 const series=await api("/questions/148080793");
 await api("/questions/148080793","PATCH",{type:"series",label:"Дополнительная пара",comment:"Нажмите «Ещё», чтобы добавить следующую пару. Если вы танцуете, включите себя в список."});
 const old=await api("/questions/148080793/conditions");
 const extra={type:"question",condition:"eq",question:"studio_extra",value:String(choice.slug)};
 const already=old.items?.some((g:any)=>g.items?.some((x:any)=>x.question==="studio_extra"));
 if(!already){
  const newGroup=await api("/questions/148080793/conditions","POST",{operator:"and",items:[studio,extra]});
  for(const g of old.items??[])await api("/questions/148080793/conditions/"+g.id,"DELETE");
 }
 const order=["intro","guest_name","contact","ticket_type","partner_name","studio_fixed_1_lady","studio_fixed_1_cavalier","studio_fixed_2_lady","studio_fixed_2_cavalier","studio_fixed_3_lady","studio_fixed_3_cavalier","studio_extra","studio_pairs","others_permission","comment","data_consent_v1","pair_count"];
 for(let i=0;i<order.length;i++){const items=await list();const pos=items.findIndex((x:any)=>x.slug===order[i]);if(pos!==i&&pos>=0)await api("/questions/"+items[pos].id+"/move","POST",{page:1,position:i+1});}
 const all=await list();
 console.log(JSON.stringify(all.map((q:any)=>({slug:q.slug,id:q.id,label:q.label,hidden:q.hidden,validators:q.validators,conditions:q.conditions,items:q.type==="series"||q.slug==="studio_extra"?q.items:undefined}))));
}
main().catch(e=>{console.log("STOP "+e.message);process.exitCode=1;});
