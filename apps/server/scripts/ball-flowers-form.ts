import {config} from "dotenv";
import {envPath} from "../src/server-paths";
config({path:envPath});
const value=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
const title="Бал цветов · 20 марта 2027 · Заявка на участие";
const base="https://api.forms.yandex.net/v1";
async function api(path:string,method="GET",body?:unknown){
 const r=await fetch(base+path,{method,headers:{Authorization:"OAuth "+value,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj","Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000),redirect:"error"});
 if(!r.ok){console.log(JSON.stringify({stage:path,status:r.status,detail:(await r.text()).slice(0,1000)}));throw new Error("API failed");}
 return r.json();
}
async function main(){
 if(!value)throw new Error("Not configured");
 const list=await api("/surveys?limit=100&name="+encodeURIComponent(title));
 if(!Array.isArray(list.result))throw new Error("Unexpected list");
 const match=list.result.filter((x:any)=>x.name===title);
 if(match.length>1)throw new Error("Duplicate");
 const form=match[0]??await api("/surveys","POST",{name:title,need_auth:false,show_last_answer:false,stats:false,share:false,texts:{submit:"Отправить заявку",title:"Спасибо! Заявка принята.",subtitle:"Организаторы рассмотрят вашу заявку и свяжутся с вами. Не переводите оплату до подтверждения участия."}});
 const id=form.id;
 if(!/^[a-f0-9]{24}$/i.test(id)||form.is_published)throw new Error("Unsafe form state");
 console.log(JSON.stringify({formId:id,name:title,published:false}));
 const existing=await api("/surveys/"+id+"/questions");
 const questions=Array.isArray(existing.pages)?existing.pages.flatMap((p:any)=>p.items??[]):Array.isArray(existing)?existing:existing.result;
 if(!Array.isArray(questions))throw new Error("Unexpected question list");
 const req=[{type:"required"}];
 const fields=[
 {type:"comment",slug:"intro",label:"Бал цветов",comment:"20 марта 2027 года, центр «Внутри». Заполните заявку на участие. Оплата потребуется только после подтверждения организаторами."},
 {type:"string",slug:"guest_name",label:"Как к вам обращаться?",validators:req},
 {type:"string",slug:"contact",label:"Как с вами связаться?",comment:"Укажите ссылку на профиль в социальной сети или имя пользователя в Telegram.",validators:req},
 {type:"enum",slug:"ticket_type",label:"Тип билета",widget:"radio",items:[{label:"Одиночный для дам"},{label:"Одиночный для кавалеров"},{label:"Парный"},{label:"Студийный"}],validators:req},
 {type:"integer",slug:"pair_count",label:"Количество пар",comment:"Для студийной заявки.",validators:req},
 {type:"string",slug:"comment",label:"Комментарии",multiline:true}
 ];
 const bySlug:any={}; 
 for(const field of fields){const q=questions.find((x:any)=>x.slug===field.slug || x.label===field.label)??await api("/surveys/"+id+"/questions","POST",field);bySlug[field.slug]=q;console.log(JSON.stringify({question:q.label,id:q.id,slug:q.slug,items:q.items?.map((x:any)=>({label:x.label,id:x.id,slug:x.slug,value:x.value}))}));}
 const q=bySlug.pair_count,t=bySlug.ticket_type;
 const choice=t.items?.find((x:any)=>x.label==="Студийный");
 if(!choice)throw new Error("No studio choice");
 const old=await api("/surveys/"+id+"/questions/"+q.id+"/conditions");
 console.log(JSON.stringify({conditions:old,studioChoice:choice,ticketSlug:t.slug}));
 if((Array.isArray(old)?old:old.items??old.result)?.length===0){const c=await api("/surveys/"+id+"/questions/"+q.id+"/conditions","POST",{operator:"and",items:[{type:"question",condition:"eq",question:t.slug,value:String(choice.slug??choice.id)}]});console.log(JSON.stringify({condition:c}));}
}
main().catch(e=>{console.log("STOP: "+e.name);process.exitCode=1;});
