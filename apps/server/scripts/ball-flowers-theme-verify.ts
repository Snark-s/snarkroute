import {config} from "dotenv";
import {envPath} from "../src/server-paths";
import {createHash} from "node:crypto";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
if(!token)throw Error("Missing configured token");
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3";
async function get(path:string,auth=true){
const r=await fetch(base+path,{headers:auth?{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj"}:{},signal:AbortSignal.timeout(15000),redirect:"error"});
if(!r.ok)throw Error(path+" HTTP "+r.status);return r.json();
}
const a=await get("/form",false),b=await get("/form",false);
const f=await get(""),access=await get("/access");
const diff:string[]=[];
function cmp(a:any,b:any,p:string){if(diff.length>=40)return;if(typeof a!==typeof b||a===null||b===null||typeof a!=="object"){if(a!==b)diff.push(p);return;}for(const k of new Set([...Object.keys(a),...Object.keys(b)]))cmp(a[k],b[k],p+"."+k);}
cmp(a.pages,b.pages,"pages");
const keys=["id","slug","label","name","type","required","is_required","is_hidden","hidden","choices","items","questions","condition","conditions","show_conditions"];
const qs=await Promise.all([148080425,148080426,148080427,148080429,148080791,148082488,148082489,148082490,148082492,148083601,148083603,148083608,148080793,148080794,148080796,148080797,148080431,148080799].map(async id=>{const q=await get("/questions/"+id);return Object.fromEntries(Object.entries(q).filter(([k])=>keys.includes(k)&&!["choices","items","questions"].includes(k)));}));
console.log(JSON.stringify({test:f.max_count===10&&f.iframe&&f.is_published,access:access.map((x:any)=>({action:x.action,access:x.access})),styles:f.styles?.custom,publicPages:a.pages?.length,repeatGetDifferences:diff,questions:qs}));
