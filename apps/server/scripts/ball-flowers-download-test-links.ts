import {config} from "dotenv";
import {envPath} from "../src/server-paths";
import {writeFile} from "node:fs/promises";
config({path:envPath});
const token=(process.env.YANDEX_FORMS_OAUTH_TOKEN??"").trim().replace(/^OAuth\s+/i,"");
const url="https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3/keysets/77608/download/";
async function main(){
 if(!token)throw Error("No token");
 const r=await fetch(url,{headers:{Authorization:"OAuth "+token,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj"},signal:AbortSignal.timeout(20000),redirect:"error"});
 if(!r.ok)throw Error("Download HTTP "+r.status);
 const b=Buffer.from(await r.arrayBuffer());
 if(b.subarray(0,2).toString()!=="PK")throw Error("Not XLSX");
 await writeFile("Y:/Процесс/Бал цветов/Сайт/Тестовые ссылки.xlsx",b,{flag:"wx"});console.log(JSON.stringify({saved:true,bytes:b.length}));
}
main().catch(e=>{console.log(e.message);process.exitCode=1;});
