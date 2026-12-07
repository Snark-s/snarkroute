import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config } from "dotenv";
import { envPath } from "../src/server-paths";
import { writeEnvValue } from "../src/services/env";

const ORG = "bpflde423or5d2u8ltaj";
const SERVER_URL = "https://mcp.forms.yandex.net";

async function main() {
  const setup = process.argv.includes("--setup");
  if (!setup) config({path: envPath});
  const value = (setup ? readFileSync(0, "utf8") : process.env.YANDEX_FORMS_OAUTH_TOKEN ?? "").trim().replace(/^OAuth\s+/i, "");
  if (!/^y0_[A-Za-z0-9_-]{15,}$/.test(value)) {
    console.log("YANDEX_FORMS_TOKEN_MISSING_OR_INVALID"); process.exitCode = 2; return;
  }
  const client = new Client({name: "snarkroute-forms", version: "1.0.0"});
  const transport = new StreamableHTTPClientTransport(new URL(SERVER_URL), {
    requestInit: {headers: {Authorization: "OAuth " + value, "X-Cloud-Org-Id": ORG}, redirect: "error"}
  });
  try {
    await client.connect(transport);
    const list = await client.listTools();
    if (!Array.isArray(list.tools) || !list.tools.length) throw new Error("No tools");
    if (setup) await writeEnvValue("YANDEX_FORMS_OAUTH_TOKEN", value);
    console.log(JSON.stringify({ok:true, saved:setup, tools:list.tools.map(t=>t.name)}));
    if (process.argv.includes('--ball-form')) {
      const result = await client.callTool({name:'get_survey',arguments:{survey_id:'6b144ba2c45c074754c9be32'}});
      console.log(JSON.stringify({ballForm:result}));
    }
    if (process.argv.includes('--schema')) console.log(JSON.stringify(list.tools.filter(t=>['create_survey','create_question','create_question_condition','modify_survey','list_surveys','get_questions'].includes(t.name)).map(t=>({name:t.name,inputSchema:t.inputSchema}))));
  } catch {
    console.log("YANDEX_FORMS_CONNECTION_OR_SAVE_FAILED"); process.exitCode = 3;
  } finally { await client.close().catch(()=>{}); }
}
main().catch(()=>{ console.log("YANDEX_FORMS_SETUP_FAILED"); process.exitCode=3; });
