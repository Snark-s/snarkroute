import {config} from "dotenv";
import {envPath} from "../src/server-paths";
import {createHash} from "node:crypto";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
if(!token)throw Error("Forms token not configured");
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3";
async function api(path:string,method="GET",body?:unknown,auth=true){
 const r=await fetch(base+path,{method,headers:{...(auth?{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj"}:{}),"Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(18000),redirect:"error"});
 if(!r.ok){console.log(JSON.stringify({path,status:r.status,detail:(await r.text()).slice(0,700)}));throw Error("Forms API failed");}
 return r.json();
}
const custom={bg_color:"#071d22",page_bg_color:"#071d22",form_opacity:0,form_border_radius:0,form_padding:24,question_text_color:"#f1e8d6",answer_text_color:"#f1e8d6",page_title_color:"#f6d99b",controls_color:"#d8a951",brand_color:"#d8a951",brand_color_hover:"#f6d99b",input_background_color:"#0f3034",input_text_color:"#f1e8d6",control_opacity:1,button_border_radius:8};
const styles={type:"custom",name:"Бал цветов",custom,images:{page:null,form:null}};
const digest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const before=await api("");const front=await api("/form","GET",undefined,false);
if(before.id!=="6b1476feff846534ab8cc8d3"||before.max_count!==10||before.iframe!==true||before.is_published!==true||before.styles!=null)throw Error("Unexpected form state; no change");
const intro=await api("/questions/148080425");if(!intro.label?.includes("ТЕСТ"))throw Error("Not test form");
const beforeQuestions=digest(front.pages);
const access=await api("/access");if(access.find((a:any)=>a.action==="change")?.access!=="restricted")throw Error("Editing access unexpectedly broad");
await api("","PATCH",{styles});
const after=await api("");const next=await api("/form","GET",undefined,false);
const stable=(d:any)=>Object.fromEntries(Object.entries(d).filter(([k])=>!["styles","answers"].includes(k)));
const preserved=JSON.stringify(stable(before))===JSON.stringify(stable(after))&&beforeQuestions===digest(next.pages)&&JSON.stringify(access)===JSON.stringify(await api("/access"));
const persisted=Object.entries(custom).every(([k,v])=>after.styles?.custom?.[k]===v);
console.log(JSON.stringify({persisted,preserved,styles:after.styles,publicStyles:next.styles??null,questionPagesUnchanged:beforeQuestions===digest(next.pages),testLimit:after.max_count,iframe:after.iframe}));
if(!persisted||!preserved)throw Error("Post-update verification failed; inspect before further writes");
