import {config} from "dotenv";
import {envPath} from "../src/server-paths";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
if(!token)throw Error("Forms token not configured");
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3";
async function api(path:string,method="GET",body?:unknown,auth=true){
 const r=await fetch(base+path,{method,headers:{...(auth?{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj"}:{}),"Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(18000),redirect:"error"});
 if(!r.ok){console.log(JSON.stringify({path,status:r.status,detail:(await r.text()).slice(0,600)}));throw Error("Forms API failed");}
 return r.json();
}
const canon=(v:any):any=>Array.isArray(v)?v.map(canon):v&&typeof v==="object"?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canon(v[k])])):v;
const eq=(a:any,b:any)=>JSON.stringify(canon(a))===JSON.stringify(canon(b));
const before=await api("");const front=await api("/form","GET",undefined,false);
if(before.id!=="6b1476feff846534ab8cc8d3"||before.max_count!==10||!before.iframe||!before.is_published||![13,6].includes(before.styles?.id))throw Error("Expected known base and test mode not found");
console.log(JSON.stringify({previousStyle:before.styles}));
const glare={bg_url:"${imagePath}/glare.jpg",bg_gradient:"linear-gradient(to bottom, rgba(0, 0, 0, 0.5), rgba(0, 0, 0, 0.5))",body_padding:"15px",controls_color:"#ffd218",control_opacity:0.5,answer_text_color:"#f9f9f9",question_text_color:"#f9f9f9"};
const intro=await api("/questions/148080425");if(!intro.label?.includes("ТЕСТ"))throw Error("Not test form");
const access=await api("/access");if(access.find((a:any)=>a.action==="change")?.access!=="restricted")throw Error("Editing access unexpectedly broad");
const custom={...glare,bg_color:"#071d22",page_bg_color:"#071d22",bg_gradient:"linear-gradient(to bottom, rgba(7, 29, 34, 0.10), rgba(7, 29, 34, 0.10))",form_opacity:0,form_padding:24,form_border_radius:0,controls_color:"#d8a951",brand_color:"#d8a951",brand_color_hover:"#f6d99b",answer_text_color:"#f1e8d6",question_text_color:"#f1e8d6",page_title_color:"#f6d99b",input_background_color:"#0f3034",input_text_color:"#f1e8d6",control_opacity:0.85,button_border_radius:8};
delete custom.bg_url;
const styles={name:"Бал цветов · Блики",type:"custom",custom,images:{page:null,form:null}};
await api("","PATCH",{styles});
const after=await api("");const next=await api("/form","GET",undefined,false);
const stable=(d:any)=>Object.fromEntries(Object.entries(d).filter(([k])=>!["styles","answers"].includes(k)));
const persisted=Object.entries(custom).every(([k,v])=>after.styles?.custom?.[k]===v);
console.log(JSON.stringify({persisted,name:after.styles?.name,custom:after.styles?.custom,publicTheme:next.styles?.custom,settingsUnchanged:eq(stable(before),stable(after)),questionPagesUnchanged:eq(front.pages,next.pages),permissionsUnchanged:eq(access,await api("/access")),footer:after.footer,testLimit:after.max_count,iframe:after.iframe}));
if(!persisted)throw Error("Style verification failed");
