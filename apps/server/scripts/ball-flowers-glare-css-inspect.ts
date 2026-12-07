import {config} from "dotenv";
import {envPath} from "../src/server-paths";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
config({path:envPath});
const token=process.env.SNARKROUTE_MCP_TOKEN?.trim();if(!token)throw Error("MCP unavailable");
const client=new Client({name:"chatgpt",version:"1"});
await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"),{requestInit:{headers:{Authorization:"Bearer "+token}}}));
try{
const r=await client.callTool({name:"snarkbrowser_evaluate",arguments:{url:"https://forms.yandex.ru/cloud/6b1476feff846534ab8cc8d3/?iframe=1&theme=dark",waitForSelector:"footer",script:"JSON.stringify(Array.from(document.styleSheets).map(s=>s.href).filter(Boolean))",timeoutMs:25000}});
const b=JSON.parse((r.content as Array<{text?:string}>)[0]?.text??"{}");
const urls=JSON.parse(b.scriptResult??"[]");
for(const url of urls.filter((u:string)=>u.startsWith("https://yastatic-net.ru/s3/cloud/forms/"))){
const f=await fetch(url,{signal:AbortSignal.timeout(12000)});if(!f.ok)continue;const s=await f.text();
const rules=s.match(/[^{}]*(?:Footer_|Footer-|\.Footer\b)[^{}]*\{[^{}]*\}/g)??[];
console.log(JSON.stringify({url,rules:rules.filter(x=>/background|color|opacity/.test(x)).slice(0,35)}));
}
}finally{await client.close();}
