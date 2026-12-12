import {config} from "dotenv";
import {envPath} from "../src/server-paths";
config({path:envPath});
const token=process.env.YANDEX_DISK_OAUTH_TOKEN?.trim().replace(/^OAuth\s+/i,"");
if(!token)throw Error("Disk not connected");
const path="app:/Бал цветов — статистика.xlsx";
const r=await fetch("https://cloud-api.yandex.net/v1/disk/resources?path="+encodeURIComponent(path),{headers:{Authorization:"OAuth "+token},signal:AbortSignal.timeout(15000),redirect:"error"});
if(!r.ok){console.log(JSON.stringify({status:r.status}));process.exitCode=1;}else{const d=await r.json();console.log(JSON.stringify({status:r.status,type:d.type,name:d.name,path:d.path,public:!!d.public_url,publicKey:!!d.public_key,modified:d.modified,share:d.share?{isRoot:d.share.is_root,isOwned:d.share.is_owned,rights:d.share.rights}:null,sha256:d.sha256,size:d.size}));}
