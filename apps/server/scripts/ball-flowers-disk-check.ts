import {config} from "dotenv";
import {envPath} from "../src/server-paths";
config({path:envPath});
const disk=process.env.YANDEX_DISK_OAUTH_TOKEN?.trim().replace(/^OAuth\s+/i,"");
const forms=process.env.YANDEX_FORMS_OAUTH_TOKEN?.trim().replace(/^OAuth\s+/i,"");
const token=disk||forms;
if(!token){console.log(JSON.stringify({configured:false}));process.exit(0);}
const r=await fetch("https://cloud-api.yandex.net/v1/disk?fields=total_space,used_space",{headers:{Authorization:"OAuth "+token},signal:AbortSignal.timeout(15000),redirect:"error"});
console.log(JSON.stringify({credential:disk?"disk":"forms",diskStatus:r.status,canRead:r.ok}));
if(r.ok){const s=await fetch("https://cloud-api.yandex.net/v1/disk/resources?path=app%3A%2F&fields=type",{headers:{Authorization:"OAuth "+token},signal:AbortSignal.timeout(15000),redirect:"error"});console.log(JSON.stringify({appFolderStatus:s.status}));}
