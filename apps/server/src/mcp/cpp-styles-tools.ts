import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { lookup,studio } from "../services/cpp-styles";
export const CPP_GUIDE = " Use cpp_3d_styles to find 3D looks in English, inspect a recipe and get editable C++ scene instructions. Render in the authorized project workspace only.";
export function registerCppStyles(server:McpServer) {
  server.registerTool("cpp_3d_styles",{
    description:"630 C++ 3D styles. find takes English visual keywords, show and code take a decimal ID as a string. Code returns adaptation and render steps.",
    inputSchema:{action:z.enum(["find","show","code"]),value:z.string().min(1).max(240)},
    annotations:{readOnlyHint:true}
  },async ({action,value})=>{
    try {
      const result=await lookup(action,value);
      const guide=action==="code" ? [
        "Source: "+studio+"/SKILL.md. In WSL from an approved writable project folder:",
        'python3 /mnt/y/Приложения/code-to-video-cpp/scripts/styles.py extract '+value.trim()+' ./study-'+value.trim(),
        "Use a new folder per variant. Review README, C++ and build scripts. Adapt the copy and save the recipe with it. For a second style inspect its code separately.",
        "Use existing workspace execution with resource admission. In the copy run bash run.sh --preview 76, review the PNG, then bash run.sh for video. If clang++ is absent check g++ C++20 compatibility in the copy. Verify with ffprobe."
      ].join("\n"):"";
      return {content:[{type:"text" as const,text:[result,guide].filter(Boolean).join("\n")}]};
    } catch(e) { return {isError:true,content:[{type:"text" as const,text:e instanceof Error?e.message.slice(0,500):"Lookup failed"}]}; }
  });
}
