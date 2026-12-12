import {config} from "dotenv";
import {envPath} from "../src/server-paths";
import {writeEnvValue} from "../src/services/env";
import {spawn} from "node:child_process";
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
config({path:envPath});
const API="https://cloud-api.yandex.net/v1/disk";
const PATH="app:/Бал цветов — статистика.xlsx";
const statuses:Record<string,string>={new:"Новая",wait:"Лист ожидания",approved:"Ожидает оплаты",paid:"Оплачена",rejected:"Отклонена",expired:"Бронь истекла",test:"Тест"};
const types:Record<string,string>={lady:"Дама",cavalier:"Кавалер",couple:"Пара",studio:"Студия"};
const php=`global $wpdb; $t=bf_table(); bf_expire(); $rows=$wpdb->get_results("SELECT answer_id,created,ticket_type,pairs,seats,status,deadline FROM $t WHERE status<>CHAR(116,101,115,116) ORDER BY created ASC,answer_id ASC",ARRAY_A); if(!is_array($rows)) WP_CLI::error("Export failed"); echo wp_json_encode(array("capacity"=>BF_CAPACITY,"active"=>bf_active(),"sync"=>get_option("bf_last_sync"),"rows"=>$rows)).PHP_EOL;`;
async function snapshot(){
 const child=spawn("ssh",["-o","BatchMode=yes","-o","ConnectTimeout=15","beget-wp","cd /home/s/sirano/immersivebal/public_html && wp eval '"+php+"'"],{stdio:["ignore","pipe","pipe"],windowsHide:true});
 let out="";child.stdout.on("data",b=>{out+=b.toString("utf8")});child.stderr.resume();
 const rc=await new Promise<number|null>((res,rej)=>{child.on("error",rej);child.on("close",res);});
 if(rc!==0)throw Error("Admin export failed");
 const s=JSON.parse(out);if(!Array.isArray(s.rows)||!Number.isInteger(s.capacity)||s.rows.length>10000)throw Error("Invalid export");
 return s;
}
// A self-contained XLSX writer for the automated read-only snapshot. No formula execution,
// contact data, names, or untrusted cell formulas. All text is encoded as inline strings.
const esc=(s:unknown)=>String(s??"").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
const crc=(b:Buffer)=>{let n=0xffffffff;for(const v of b){n^=v;for(let j=0;j<8;j++)n=(n>>>1)^((n&1)?0xedb88320:0);}return (n^0xffffffff)>>>0;};
function zip(parts:Record<string,string>){
 const data:Buffer[]=[],central:Buffer[]=[];let offset=0;
 for(const [name,value] of Object.entries(parts)){
  const n=Buffer.from(name),b=Buffer.from(value),c=crc(b),h=Buffer.alloc(30),d=Buffer.alloc(46);
  h.writeUInt32LE(0x04034b50);h.writeUInt16LE(20,4);h.writeUInt16LE(0x800,6);h.writeUInt32LE(c,14);h.writeUInt32LE(b.length,18);h.writeUInt32LE(b.length,22);h.writeUInt16LE(n.length,26);
  d.writeUInt32LE(0x02014b50);d.writeUInt16LE(20,4);d.writeUInt16LE(20,6);d.writeUInt16LE(0x800,8);d.writeUInt32LE(c,16);d.writeUInt32LE(b.length,20);d.writeUInt32LE(b.length,24);d.writeUInt16LE(n.length,28);d.writeUInt32LE(offset,42);
  data.push(h,n,b);central.push(d,n);offset+=h.length+n.length+b.length;
 }
 const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(Object.keys(parts).length,8);end.writeUInt16LE(Object.keys(parts).length,10);end.writeUInt32LE(central.reduce((n,b)=>n+b.length,0),12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...data,...central,end]);
}
const NS="http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const R="http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const P="http://schemas.openxmlformats.org/package/2006/relationships";
const H='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
function sheet(rows:(string|number|null)[][],widths:number[],header:number=1){
 return H+'<worksheet xmlns="'+NS+'"><sheetViews><sheetView workbookViewId="0"><pane ySplit="'+header+'" topLeftCell="A'+(header+1)+'" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>'+widths.map((w,i)=>'<col min="'+(i+1)+'" max="'+(i+1)+'" width="'+w+'" customWidth="1"/>').join("")+'</cols><sheetData>'+rows.map((row,i)=>'<row r="'+(i+1)+'">'+row.map((v,j)=>{const ref=String.fromCharCode(65+j)+(i+1),style=i<header?' s="1"':'';return typeof v==="number"&&Number.isFinite(v)?'<c r="'+ref+'"'+style+'><v>'+v+'</v></c>':'<c r="'+ref+'"'+style+' t="inlineStr"><is><t xml:space="preserve">'+esc(v)+'</t></is></c>';}).join("")+'</row>').join("")+'</sheetData></worksheet>';
}
function workbook(s:any){
 const by:Record<string,{count:number,l:number,c:number}>={};
 for(const x of s.rows){const k=String(x.status),t=String(x.ticket_type),p=Number(x.pairs);if(!statuses[k]||!types[t]||!Number.isInteger(p)||p<0||p>35)throw Error("Invalid row"); const a=by[k]??={count:0,l:0,c:0};a.count++;a.l+=t==="lady"||t==="couple"?1:t==="studio"?p:0;a.c+=t==="cavalier"||t==="couple"?1:t==="studio"?p:0;}
 const value=(k:string)=>by[k]??{count:0,l:0,c:0};
 const paid=value("paid"),reserved=value("approved"),active=paid.l+paid.c+reserved.l+reserved.c;
 if(active!==s.active)throw Error("Active seats reconciliation failed");
 const summary:(string|number|null)[][]=[["Бал цветов · статистика","Значение"],["Лимит",s.capacity],["Оплачено",paid.l+paid.c],["Забронировано",reserved.l+reserved.c],["Свободно",Math.max(0,s.capacity-active)],["Новых заявок",value("new").count],["Дамы (оплачено и бронь)",paid.l+reserved.l],["Кавалеры (оплачено и бронь)",paid.c+reserved.c],["Синхронизация (UTC)",String(s.sync??"")],["Источник","Админка immersiveball.ru"],["Статус","Заявок","Дам","Кавалеров","Мест"],...["new","wait","approved","paid","rejected","expired"].map(k=>{const a=value(k);return [statuses[k],a.count,a.l,a.c,a.l+a.c];})];
 const rows:(string|number|null)[][]=[["Номер заявки","Создана (UTC)","Билет","Пар","Мест","Статус","Бронь до (UTC)"],...s.rows.map((x:any)=>[String(x.answer_id),String(x.created),types[x.ticket_type],x.ticket_type==="couple"?1:x.ticket_type==="studio"?Number(x.pairs):0,Number(x.seats),statuses[x.status],String(x.deadline??"")])];
 return zip({
 "[Content_Types].xml":H+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
 "_rels/.rels":H+'<Relationships xmlns="'+P+'"><Relationship Id="rId1" Type="'+R+'/officeDocument" Target="xl/workbook.xml"/></Relationships>',
 "xl/workbook.xml":H+'<workbook xmlns="'+NS+'" xmlns:r="'+R+'"><sheets><sheet name="Сводка" sheetId="1" r:id="rId1"/><sheet name="Заявки" sheetId="2" r:id="rId2"/></sheets></workbook>',
 "xl/_rels/workbook.xml.rels":H+'<Relationships xmlns="'+P+'"><Relationship Id="rId1" Type="'+R+'/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="'+R+'/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="'+R+'/styles" Target="styles.xml"/></Relationships>',
 "xl/styles.xml":H+'<styleSheet xmlns="'+NS+'"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFF1E8D6"/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0F3034"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs></styleSheet>',
 "xl/worksheets/sheet1.xml":sheet(summary,[38,24,15,15,15]),
 "xl/worksheets/sheet2.xml":sheet(rows,[18,23,18,12,12,23,23])
 });
}
async function get(token:string,path:string){
 return fetch(API+path,{headers:{Authorization:"OAuth "+token},signal:AbortSignal.timeout(20000),redirect:"error"});
}
async function upload(token:string,bytes:Buffer){
 const checkSharing=async (d:any)=>{
  if(d.type!=="file")throw Error("Destination is not a file");
  if(!d.public_url&&!d.public_key)return;
  if(typeof d.public_key!=="string"||!d.public_key)throw Error("Cannot verify password protection");
  const check=await fetch(API+"/public/resources?public_key="+encodeURIComponent(d.public_key)+"&fields=type",{signal:AbortSignal.timeout(15000),redirect:"error"});
  const result=await check.json().catch(()=>({}));
  if(check.status!==403||result.error!=="DiskSymlinkPasswordRequiredError")throw Error("Destination public link is not verified as password protected");
 };
 const meta=await get(token,"/resources?path="+encodeURIComponent(PATH)+"&fields=type,public_url,public_key,resource_id,sha256");
 let old:any=null;
 if(meta.ok){old=await meta.json();await checkSharing(old);}
 else if(meta.status!==404)throw Error("Destination access HTTP "+meta.status);
 const r=await get(token,"/resources/upload?path="+encodeURIComponent(PATH)+"&overwrite=true");
 if(!r.ok)throw Error("Upload link HTTP "+r.status);
 const {href,method}=await r.json();const u=new URL(href);
 if(u.protocol!=="https:"||!/(^|\.)(yandex\.net|yandex\.ru|yandex\.com)$/.test(u.hostname)||method!=="PUT")throw Error("Unexpected upload target");
 const put=await fetch(u,{method:"PUT",body:new Uint8Array(bytes),headers:{"Content-Type":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},signal:AbortSignal.timeout(30000),redirect:"error"});
 if(!put.ok)throw Error("Upload HTTP "+put.status);
 const verify=await get(token,"/resources?path="+encodeURIComponent(PATH)+"&fields=type,size,sha256,public_url,public_key,resource_id");
 if(!verify.ok)throw Error("Upload not verified");
 const v=await verify.json();
 await checkSharing(v);
 if((old&&(old.public_key||null)!==(v.public_key||null))||v.size!==bytes.length||v.sha256!==createHash("sha256").update(bytes).digest("hex"))throw Error("Upload or sharing verification mismatch");
}
async function main(){
 if(process.argv.includes("--setup")){
  const token=readFileSync(0,"utf8").trim().replace(/^OAuth\s+/i,"");
  if(!/^y0_[A-Za-z0-9_-]{15,}$/.test(token))throw Error("Invalid token");
  const r=await get(token,"/resources?path=app%3A%2F&fields=type");
  if(!r.ok)throw Error("Disk app folder access HTTP "+r.status);
  await writeEnvValue("YANDEX_DISK_OAUTH_TOKEN",token);
  console.log("DISK_CONNECTED");return;
 }
 const preview=process.argv.includes("--preview");
 const token=process.env.YANDEX_DISK_OAUTH_TOKEN?.trim().replace(/^OAuth\s+/i,"");
 if(!preview&&!token){console.log("DISK_NOT_CONNECTED; WordPress sync unaffected");return;}
 const s=await snapshot(),b=workbook(s);
 if(preview){console.log(JSON.stringify({preview:true,rows:s.rows.length,active:s.active,capacity:s.capacity,bytes:b.length,sha256:createHash("sha256").update(b).digest("hex"),containsNamesOrContacts:false}));return;}
 await upload(token!,b);console.log(JSON.stringify({uploaded:true,path:PATH,rows:s.rows.length,active:s.active,capacity:s.capacity}));
}
main().catch(e=>{console.log("TABLE_SYNC_FAILED "+(e instanceof Error?e.message:"unknown"));process.exitCode=1;});
