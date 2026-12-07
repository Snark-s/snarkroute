import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { wvyStatus, wvyGenerate } from "../src/services/wvy-workshop";
async function main(){
  assert.equal(wvyStatus().installed,true);
  await assert.rejects(wvyGenerate({prompt:""}));
  await assert.rejects(wvyGenerate({prompt:"dog",previousId:"../bad"}));
  const first=await wvyGenerate({prompt:"a red dog walking in a blue house"});
  assert.equal(first.mode,"scene");
  assert.ok(first.blend && (await stat(first.blend)).size>1024);
  const second=await wvyGenerate({prompt:"make the dog blue",previousId:first.id});
  assert.equal(second.mode,"scene");
  assert.notEqual(first.id,second.id);
  assert.ok(second.blend && (await stat(second.blend)).size>1024);
  console.log(JSON.stringify({first,second},null,2));
}
main().catch(e=>{console.error(e);process.exitCode=1;});
