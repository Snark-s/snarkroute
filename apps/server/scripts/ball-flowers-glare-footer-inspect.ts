import {config} from "dotenv";
import {envPath} from "../src/server-paths";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
config({path:envPath});
const formsToken=process.env.YANDEX_FORMS_OAUTH_TOKEN?.trim().replace(/^OAuth\s+/i,"");
const token=process.env.SNARKROUTE_MCP_TOKEN?.trim();
if(!formsToken||!token)throw Error("Configured credentials unavailable");
const f=await fetch("https://api.forms.yandex.net/v1/surveys/6b1476feff846534ab8cc8d3",{headers:{Authorization:"OAuth "+formsToken,"X-Cloud-Org-Id":"bpflde423or5d2u8ltaj"},signal:AbortSignal.timeout(15000),redirect:"error"});
if(!f.ok)throw Error("Forms HTTP "+f.status);
const d=await f.json(); console.log(JSON.stringify({styles:d.styles,footer:d.footer}));
const client=new Client({name:"chatgpt",version:"1"});
await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"),{requestInit:{headers:{Authorization:"Bearer "+token}}}));
try{
const r=await client.callTool({name:"snarkbrowser_evaluate",arguments:{url:"https://forms.yandex.ru/cloud/6b1476feff846534ab8cc8d3/?iframe=1&theme=dark",waitForSelector:"footer",script:"JSON.stringify(Array.from(document.querySelectorAll('footer,footer *')).slice(0,35).map(e=>{const c=getComputedStyle(e),b=getComputedStyle(e,'::before');return {tag:e.tagName,cls:typeof e.className==='string'?e.className:'svg',bg:c.backgroundColor,gradient:c.backgroundImage,color:c.color,before:b.backgroundColor}}))",timeoutMs:25000}});
const b=JSON.parse((r.content as Array<{text?:string}>)[0]?.text??"{}");console.log(JSON.stringify({ok:b.ok,result:b.scriptResult,error:b.error}));
}finally{await client.close();}
