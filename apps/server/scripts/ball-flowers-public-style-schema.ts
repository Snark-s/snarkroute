import {config} from "dotenv";
import {envPath} from "../src/server-paths";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
config({path:envPath});
const token=process.env.SNARKROUTE_MCP_TOKEN?.trim();if(!token)throw Error("MCP unavailable");
const client=new Client({name:"chatgpt",version:"1"});
await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"),{requestInit:{headers:{Authorization:"Bearer "+token}}}));
try{
const r=await client.callTool({name:"snarkbrowser_evaluate",arguments:{url:"https://forms.yandex.ru/cloud/6b1476feff846534ab8cc8d3/?iframe=1&theme=dark",waitForSelector:"form.SurveyPage",script:"JSON.stringify(['html','body','#root','form.SurveyPage','form.SurveyPage > div.g-card','#guest_name','#intro-label','.g-color-text_color_secondary','.g-button','.SurveyPage-Footer','footer'].map(s=>{const e=document.querySelector(s);if(!e)return {s,missing:true};const c=getComputedStyle(e);return {s,bg:c.backgroundColor,background:c.backgroundImage,color:c.color,opacity:c.opacity,width:c.width,theme:e.className}}))",timeoutMs:25000}});
const b=JSON.parse((r.content as Array<{text?:string}>)[0]?.text??"{}");
if(!b.ok) {console.log(JSON.stringify({error:b.error,code:b.code}));process.exitCode=1;}
else {
 console.log(JSON.stringify({keys:Object.keys(b),scriptResult:b.scriptResult??b.evaluation??b.value??b.script}));
}
}finally{await client.close();}
