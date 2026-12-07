import { config } from "dotenv";
import { envPath } from "../src/server-paths";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3";
async function api(path:string,method="GET",body?:unknown){
 const r=await fetch(base+path,{method,headers:{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj","Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000),redirect:"error"});
 if(!r.ok){console.log(JSON.stringify({path,status:r.status,detail:(await r.text()).slice(0,1000)}));throw Error("API failure");}
 return r.status===204?null:r.json();
}
async function main(){
 if(!token)throw Error("No token");
 const f=await api("");if(f.is_published)throw Error("Published form");
 const list=()=>api("/questions").then(x=>x.pages.flatMap((p:any)=>p.items));
 const flat=(items:any[]):any[]=>items.flatMap(q=>[q,...(q.type==="series"?flat(q.items??[]):[])]);
 async function ensure(body:any){const q=flat(await list()).find(x=>x.slug===body.slug);return q??await api("/questions","POST",body);}
 const req=[{type:"required"}];
 const partner=await ensure({type:"string",slug:"partner_name",label:"Имя партнёра",comment:"Укажите имя, которым пользуется ваш партнёр на балу. Только с его разрешения.",validators:req});
 const series=await ensure({type:"series",slug:"studio_pairs",label:"Участники студийной заявки",comment:"Добавьте по одной серии на каждую пару. Укажите имена участников только с их разрешения. Если вы танцуете, включите себя в список."});
 const lady=await ensure({type:"string",slug:"studio_lady",label:"Имя дамы",validators:req});
 const cavalier=await ensure({type:"string",slug:"studio_cavalier",label:"Имя кавалера",validators:req});
 async function move(id:number,body:any){await api("/questions/"+id+"/move","POST",body);}
 const children=(flat(await list()).find(x=>x.id===series.id)?.items??[]).map((x:any)=>x.id);
 if(!children.includes(lady.id))await move(lady.id,{question:series.id,position:1});
 if(!children.includes(cavalier.id))await move(cavalier.id,{question:series.id,position:2});
 const others=await ensure({type:"enum",widget:"checkbox",slug:"others_permission",label:"Разрешение участников",items:[{label:"Подтверждаю, что указанные участники разрешили передать их имена организаторам для регистрации на бал."}],validators:req});
 const consent=await ensure({type:"enum",widget:"checkbox",slug:"data_consent_v1",label:"Согласие на обработку персональных данных",comment:"[Политика обработки персональных данных](https://immersiveball.ru/privacy-policy/) · [Текст согласия](https://immersiveball.ru/ball-data-consent/). Без согласия мы не сможем рассмотреть заявку.",items:[{label:"Даю согласие на обработку моих персональных данных на условиях отдельного текста согласия."}],validators:req});
 async function cond(q:any,values:string[]){
 const current=await api("/questions/"+q.id+"/conditions");
 if(!current.items?.length)await api("/questions/"+q.id+"/conditions","POST",{operator:"or",items:values.map(value=>({type:"question",condition:"eq",question:"ticket_type",value}))});
 }
 await cond(partner,["400058297"]); await cond(series,["400058298"]); await cond(others,["400058297","400058298"]);
 const order=["intro","guest_name","contact","ticket_type","partner_name","pair_count","studio_pairs","others_permission","comment","data_consent_v1"];
 for(let i=0;i<order.length;i++){const items=await list();const pos=items.findIndex((x:any)=>x.slug===order[i]);if(pos!==i&&pos>=0)await move(items[pos].id,{page:1,position:i+1});}
 const all=await list();
 console.log(JSON.stringify(all.map((q:any)=>({slug:q.slug,id:q.id,type:q.type,conditions:q.conditions,validators:q.validators,widget:q.widget,items:q.items?.map((x:any)=>({id:x.id,slug:x.slug,label:x.label,type:x.type}))}))));
}
main().catch(()=>{console.log("STOP");process.exitCode=1;});
