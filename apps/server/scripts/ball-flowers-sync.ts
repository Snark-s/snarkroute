import {config} from "dotenv";
import {envPath} from "../src/server-paths";
import {spawn} from "node:child_process";
config({path:envPath});
const survey="6b1476feff846534ab8cc8d3";
const endpoint="https://api.forms.yandex.net/v1/surveys/"+survey+"/answers";
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
const types:Record<string,string>={"400058295":"lady","400058296":"cavalier","400058297":"couple","400058298":"studio"};
function row(a:any){
 const d=a.data;
 const type=types[String(d?.ticket_type?.value?.[0]?.slug??d?.ticket_type?.value?.[0]?.key??"")];
 const name=d?.guest_name?.value,contact=d?.contact?.value,comment=d?.comment?.value??"";
 let pairs=0;
 if(!Number.isSafeInteger(a.id)||typeof a.created!=="string"||!type||typeof name!=="string"||!name.trim()||typeof contact!=="string"||!contact.trim()||typeof comment!=="string") throw new Error("Invalid application schema");
 const checked=(slug:string,id:string)=>Array.isArray(d?.[slug]?.value)&&d[slug].value.some((x:any)=>String(x?.slug??x?.key??x?.id)===id);
 if(!checked("data_consent_v1","400059214")) throw new Error("Missing personal data consent");
 if((type==="studio"||type==="couple")&&!checked("others_permission","400059208")) throw new Error("Missing participant permission");
 const notes:string[]=[];
 if(type==="couple"){
   const partner=d?.partner_name?.value;
   if(typeof partner!=="string"||!partner.trim()) throw new Error("Missing partner name");
   notes.push("Партнёр: "+partner.trim());
 }
 if(type==="studio"){
   const readName=(x:any)=>{const v=typeof x==="string"?x:x?.value;return typeof v==="string"?v.trim():"";};
   const names=new Map<number,{lady?:string,cavalier?:string}>();
   for(const n of [1,2,3]){
     const lady=readName(d?.["studio_fixed_"+n+"_lady"]),cavalier=readName(d?.["studio_fixed_"+n+"_cavalier"]);
     if(!lady||!cavalier)throw new Error("Missing required studio pair");
     names.set(n,{lady,cavalier});
   }
   for(const [key,x] of Object.entries(d??{})){
     const m=key.match(/^(studio_lady|studio_cavalier|148080794|148080796)(?:__(\d+))?$/);
     if(!m)continue;
     const n=4+Number(m[2]??0), role=(m[1]==="studio_lady"||m[1]==="148080794")?"lady":"cavalier";
     const v=readName(x);if(!v)continue;
     const p=names.get(n)??{};
     if(p[role]&&p[role]!==v)throw new Error("Ambiguous studio series");
     p[role]=v;names.set(n,p);
   }
   const ordered=[...names.entries()].sort(([a],[b])=>a-b);
   if(ordered.length<3||ordered.length>35||!names.has(3)||ordered.some(([,p])=>!p.lady||!p.cavalier))throw new Error("Invalid studio pairs");
   pairs=ordered.length;
   ordered.forEach(([,p],i)=>notes.push("Пара "+(i+1)+": "+p.lady+" / "+p.cavalier));
 }
 notes.push("Согласие на обработку данных: да (версия 1).");
 if(type==="couple"||type==="studio")notes.push("Разрешение участников: подтверждено заявителем.");
 if(comment)notes.push("Комментарий: "+comment);
 return {id:a.id,created:a.created,name,contact,type,pairs,comment:notes.join("\n")};
}
async function main(){
 if(!token)throw new Error("Missing token");
 let url=new URL(endpoint+"?format=raw&use_slugs=true&page_size=100");
 const rows=[];const seen=new Set<string>();
 for(let page=0;page<100;page++){
  if(url.origin!=="https://api.forms.yandex.net"||url.pathname!==new URL(endpoint).pathname||seen.has(url.href))throw new Error("Invalid pagination");
  seen.add(url.href);
  const r=await fetch(url,{headers:{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj"},signal:AbortSignal.timeout(20000),redirect:"error"});
  if(!r.ok){console.log("FORMS_HTTP_"+r.status);process.exitCode=1;return;}
  const data=await r.json();
  if(!Array.isArray(data.answers))throw new Error("Unexpected response");
  rows.push(...data.answers.map(row));
  if(!data.next?.next_url)break;
  if(page===99)throw new Error("Pagination limit");
  url=new URL(data.next.next_url,url);
 }
 const child=spawn("ssh",["-o","BatchMode=yes","-o","ConnectTimeout=15","beget-wp","cd /home/s/sirano/immersivebal/public_html && wp ball-applications import"],{stdio:["pipe","pipe","pipe"],windowsHide:true});
 let out="";child.stdout.on("data",b=>{out+=b.toString()});child.stderr.resume();
 child.stdin.on("error",()=>{});
 const finished=new Promise<number|null>((resolve,reject)=>{child.on("error",reject);child.on("close",resolve)});
 child.stdin.end(JSON.stringify({survey,rows}),"utf8");
 const status=await finished;
 if(status!==0||!/Imported \d+ new applications; processed \d+/.test(out))throw new Error("Import failed");
 console.log(out.match(/Imported \d+ new applications; processed \d+/)?.[0]);
}
function selfTest(){
 const select=(slug:string)=>({value:[{slug}]});
 const field=(value:string)=>({value});
 const make=(slug:string)=>({id:1,created:"2026-12-05T00:00:00Z",data:{guest_name:field("Тест"),contact:field("ТЕСТ"),ticket_type:select(slug),data_consent_v1:select("400059214"),others_permission:select("400059208"),partner_name:field("Тест партнёр"),...Object.fromEntries([1,2,3].flatMap(n=>[["studio_fixed_"+n+"_lady",field("Д"+n)],["studio_fixed_"+n+"_cavalier",field("К"+n)]]))} as Record<string,any>});
 let ladies=0,cavaliers=0;
 for(const [slug,expected] of [["400058295",0],["400058296",0],["400058297",0],["400058298",3]] as const){
  const a=make(slug);const r=row(a);if(r.pairs!==expected)throw Error("pair count");
  if(r.type==="lady")ladies++;else if(r.type==="cavalier")cavaliers++;else {const n=r.type==="couple"?1:r.pairs;ladies+=n;cavaliers+=n;}
 }
 const a=make("400058298");a.data.studio_extra=select("400066538");a.data.studio_lady=field("Д4");a.data.studio_cavalier=field("К4");a.data.studio_lady__1=field("Д5");a.data.studio_cavalier__1=field("К5");
 if(row(a).pairs!==5)throw Error("additional pairs");
 delete a.data.studio_cavalier__1;let rejected=false;try{row(a)}catch{rejected=true}if(!rejected)throw Error("incomplete pair accepted");
 const b=make("400058298");delete b.data.studio_fixed_3_lady;rejected=false;try{row(b)}catch{rejected=true}if(!rejected)throw Error("minimum not enforced");
 const c=make("400058295");delete c.data.data_consent_v1;rejected=false;try{row(c)}catch{rejected=true}if(!rejected)throw Error("consent not enforced");
 console.log(JSON.stringify({ok:true,ladies,cavaliers,seats:ladies+cavaliers,studioThree:6,studioFive:10,incompleteRejected:true,missingThirdRejected:true,missingConsentRejected:true}));
}
if(process.argv.includes("--self-test")){try{selfTest()}catch(e){console.log("SELF_TEST_FAILED",String(e));process.exitCode=1;}}else main().catch(()=>{console.log("SYNC_FAILED");process.exitCode=1;});
