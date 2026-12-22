import {expect,it} from "vitest";
import {lookup, installed} from "../services/cpp-styles";
it("rejects options and invalid IDs",async()=>{
 for(const value of ["-h","631","../","1 & dir","0"]) await expect(lookup("code",value)).rejects.toThrow();
 await expect(lookup("find","--help")).rejects.toThrow();
});
// Starts the owner's installed program: only on purpose.
it.skipIf(process.env.SNARKROUTE_TEST_ALLOW_LIVE !== "1" || !installed())("queries installed styles",async()=>{
 for(const action of ["show","code"] as const) expect(await lookup(action,"503")).toContain("Wet streets");
 expect(await lookup("find","rain neon")).toMatch(/#[0-9]/);
},45000);
