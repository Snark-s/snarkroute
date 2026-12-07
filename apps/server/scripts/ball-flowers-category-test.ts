import {config} from "dotenv";
import {envPath} from "../src/server-paths";
import {spawn} from "node:child_process";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3";
async function api(path:string,method="GET",body?:unknown){
 const r=await fetch(base+path,{method,headers:{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj","Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000),redirect:"error"});
 if(!r.ok){console.log(JSON.stringify({status:r.status,detail:(await r.text()).slice(0,1800)}));throw Error("Forms HTTP "+r.status);}return r.json();
}
const path="/questions/148080429";
function payload(q:any,hide?:boolean){return {type:"enum",widget:"radio",validators:[{type:"required"}],items:q.items.map((i:any)=>({id:i.id,slug:i.slug,label:i.label,hidden:hide!==undefined&&String(i.id)==="400058295"?hide:i.hidden,...(i.image?{image:{id:i.image.id,links:{},name:i.image.name}}:{})}))};}
const snapshot=(q:any)=>q.items.map((i:any)=>({id:i.id,label:i.label,hidden:i.hidden,image:i.image?.id}));
async function main(){
 if(!token)throw Error("No token");const form=await api("");console.log(JSON.stringify({is_public:form.is_public}));if(form.is_public!==false)throw Error("Form not confirmed unpublished");
 const original=await api(path);if(original.slug!=="ticket_type"||original.items.length!==4||original.items.some((i:any)=>i.hidden))throw Error("Unexpected initial state");
 const before=snapshot(original);
 try {
   await api(path,"PATCH",payload(original,true));const changed=snapshot(await api(path));
   if(JSON.stringify(changed)!==JSON.stringify(before.map((i:any)=>String(i.id)==="400058295"?{...i,hidden:true}:i)))throw Error("Category state mismatch");
   console.log("LADY_HIDDEN_OTHER_THREE_UNCHANGED_ICONS_PRESERVED");
 }finally{
   await api(path,"PATCH",payload(original));const restored=snapshot(await api(path));
   if(JSON.stringify(restored)!==JSON.stringify(before))throw Error("RESTORE_FAILED");
   console.log("RESTORED_ALL_FOUR_CATEGORIES");
 }
}
main().catch(e=>{console.log("TEST_FAILED: "+e.message);process.exitCode=1;});
