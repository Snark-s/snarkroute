import {config} from "dotenv";
import {envPath} from "../src/server-paths";
import {createHash} from "node:crypto";
config({path:envPath});
const token=process.env.YANDEX_DISK_OAUTH_TOKEN?.trim().replace(/^OAuth\s+/i,"");
if(!token)throw Error("Disk not connected");
const api="https://cloud-api.yandex.net/v1/disk";
const path="app:/Бал цветов — статистика.xlsx";
const r=await fetch(api+"/resources?path="+encodeURIComponent(path),{headers:{Authorization:"OAuth "+token},signal:AbortSignal.timeout(15000),redirect:"error"});
if(!r.ok)throw Error("Metadata HTTP "+r.status);
const d=await r.json();
const result:any={type:d.type,resource_id:d.resource_id,public:!!d.public_url,keyHash:d.public_key?createHash("sha256").update(d.public_key).digest("hex"):null,sharingFields:Object.keys(d).filter(k=>/public|password|share|access/i.test(k))};
if(d.public_key){
 const p=await fetch(api+"/public/resources?public_key="+encodeURIComponent(d.public_key)+"&fields=type",{signal:AbortSignal.timeout(15000),redirect:"error"});
 result.anonymousMetadataStatus=p.status;
 if(!p.ok){const e=await p.json().catch(()=>({}));result.anonymousError=e.error??null;}
}
console.log(JSON.stringify(result));
