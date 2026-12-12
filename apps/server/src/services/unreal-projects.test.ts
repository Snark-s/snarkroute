import {describe,it,expect} from "vitest";
import {enableProjectPlugins} from "./unreal-projects";
describe("Unreal project preparation",()=>{
 it("preserves project fields and unrelated plugins, enables three plugins idempotently",()=>{
  const input={EngineAssociation:"5.8",FileVersion:3,Plugins:[{Name:"Other",Enabled:false},{Name:"UEAgent",Enabled:false}]};
  const next=enableProjectPlugins(input);
  expect(next.FileVersion).toBe(3);
  expect(next.Plugins).toEqual([{Name:"Other",Enabled:false},{Name:"UEAgent",Enabled:true},{Name:"ModelContextProtocol",Enabled:true},{Name:"AllToolsets",Enabled:true}]);
  expect(input.Plugins[1].Enabled).toBe(false);
  expect(enableProjectPlugins(next)).toEqual(next);
 });
 it("does not migrate old projects or accept duplicate plugin entries",()=>{
  expect(()=>enableProjectPlugins({EngineAssociation:"5.3"})).toThrow("не привязан");
  expect(()=>enableProjectPlugins({EngineAssociation:"5.8",Plugins:[{Name:"UEAgent"},{Name:"ueagent"}]})).toThrow("Duplicate plugin");
 });
});