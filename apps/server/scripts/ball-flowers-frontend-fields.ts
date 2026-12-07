import {config} from "dotenv";
import {envPath} from "../src/server-paths";
config({path:envPath});
const base="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3/form";
async function main(){
 const r=await fetch(base,{signal:AbortSignal.timeout(12000)});
 if(!r.ok)throw Error("HTTP "+r.status);
 const f=await r.json();
 const summarize=(q:any):any=>({id:q.id,type:q.type,label:q.label,items:q.items?.map((i:any)=>i.type?summarize(i):({id:i.id,label:i.label,hidden:i.hidden})),questions:q.questions?.map(summarize)});
 console.log(JSON.stringify(f.pages.map((p:any)=>p.items.map(summarize))));
}
main().catch(e=>{console.log(e.message);process.exitCode=1;});