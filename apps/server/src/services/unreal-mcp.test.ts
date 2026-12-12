import { describe,it,expect,vi } from "vitest";
import { UnrealGateway,isWorkshopProject,editorData,UNREAL_TEST_PROJECT,type EditorClient } from "./unreal-mcp";
import { advancedPolicy,advancedCatalog } from "./unreal-advanced-policy";
const reply=(data:unknown)=>({content:[{type:"text",text:JSON.stringify(data)}]});
function mock(project=UNREAL_TEST_PROJECT) {
 const actors=new Map<string,any>();
 const call=vi.fn(async(name:string,args:Record<string,any>)=>{
  if(name==="execute_python")return reply({success:true,data:{python_success:true,output:project+"\\r\\n".replace(/\\r\\n/,"\r\n")}});
  if(name==="list_toolsets")return reply({toolsets:[]});
  if(name==="find_assets_by_name")return reply({assets:[],results_truncated:false});
  if(name==="describe_tool")return reply({success:true,name:args.name});
  if(["create_pcg_graph","create_niagara_system","create_level_sequence","create_material"].includes(args.name))return reply({success:true,created:true});
  const a=args.arguments??{};
  if(args.name==="get_current_level")return reply({world_type:"Editor",pie_instance:-1});
  if(args.name==="find_actors_by_name")return reply({matching_actors:[...actors.values()].filter(v=>v.name.includes(a.pattern)),results_truncated:false});
  if(args.name==="spawn_actor"){actors.set(a.name,{name:a.name,location:a.location});return reply({success:true});}
  if(args.name==="set_actor_transform"){actors.get(a.name).location=a.location;return reply({success:true});}
  if(args.name==="delete_actor"){actors.delete(a.name);return reply({success:true});}
  if(args.name==="capture_viewport")return {content:[{type:"text",text:'{"width":960}'},{type:"image",data:"YWJj",mimeType:"image/png"}]};
  throw Error("unexpected "+name+":"+args.name);
 });
 const c:EditorClient={call,list:async()=>["call_tool"],close:async()=>{}};
 const lease=vi.fn();
 return {gateway:new UnrealGateway(async()=>c,async run=>{lease();return run();},UNREAL_TEST_PROJECT),call,actors,lease};
}
describe("Unreal gateway",()=>{
 it("supports another project only after owner selection; rejects old target and revocation",async()=>{
  const {gateway}=mock("Y:/Films/City");
  await expect(gateway.spawn("SnarkRouteTest_cube","Cube",[0,0,0],UNREAL_TEST_PROJECT)).rejects.toThrow("selection changed");
  await gateway.selectProject("Y:/Films/City");
  expect(await gateway.spawn("SnarkRouteTest_cube","Cube",[0,0,0],"Y:/Films/City")).toMatchObject({verified:true});
  await expect(gateway.move("SnarkRouteTest_cube",[1,2,3],UNREAL_TEST_PROJECT)).rejects.toThrow("Select and allow");
  gateway.revokeProject();
  await expect(gateway.remove("SnarkRouteTest_cube","Y:/Films/City")).rejects.toThrow("Select and allow");
 });
 it("routes four advanced authoring families to actual upstream command names and leases heavy operations",async()=>{
  const {gateway,call,lease}=mock();
  const package_path="/Game/SnarkRoute";
  for(const [name,args] of [
   ["create_pcg_graph",{name:"SnarkRouteTest_pcg",package_path}],
   ["create_niagara_system",{name:"SnarkRouteTest_fx",package_path}],
   ["create_level_sequence",{sequence_name:"SnarkRouteTest_seq",package_path,duration:3,frame_rate:24}],
   ["create_material",{material_name:"SnarkRouteTest_mat",material_path:package_path}]
  ] as const){
   expect(await gateway.advanced(name,args,UNREAL_TEST_PROJECT)).toMatchObject({tool:name,result:{created:true}});
   expect(call.mock.calls.some(([method,p])=>method==="call_tool"&&p.name===name)).toBe(true);
  }
  expect(lease).toHaveBeenCalledTimes(2);
  expect(advancedCatalog().length).toBe(27);
 });
 it("blocks arbitrary tools, scope escapes, overrides and colliding sequence names",async()=>{
  const {gateway,call}=mock();
  expect(()=>advancedPolicy("execute_python",{command:"print(1)"})).toThrow();
  expect(()=>advancedPolicy("create_pcg_graph",{name:"SnarkRouteTest_pcg",package_path:"/Game/SnarkRoute/../Other"})).toThrow();
  expect(()=>advancedPolicy("save_asset",{path:"/Game/Existing"})).toThrow();
  expect(()=>advancedPolicy("save_asset",{path:"/Game/SnarkRoute/Test",refuse_readonly:false})).toThrow();
  await expect(gateway.advanced("add_transform_track_to_binding",{sequence_name:"SnarkRouteTest_seq",binding_guid:"123"},UNREAL_TEST_PROJECT)).rejects.toThrow("resolve uniquely");
  expect(call.mock.calls.some(([,a])=>a.name==="add_transform_track_to_binding")).toBe(false);
 });
 it("normalizes only the isolated project",()=>{
 expect(isWorkshopProject(UNREAL_TEST_PROJECT+"/")).toBe(true);
 expect(isWorkshopProject(UNREAL_TEST_PROJECT+"-other")).toBe(false);
 });
 it("reads back spawn move and cleanup; refuses duplicate",async()=>{
 const {gateway,actors}=mock();const name="SnarkRouteTest_cube";
 expect(await gateway.spawn(name,"Cube",[0,0,0],UNREAL_TEST_PROJECT)).toMatchObject({verified:true});
 await expect(gateway.spawn(name,"Cube",[0,0,0],UNREAL_TEST_PROJECT)).rejects.toThrow("already exists");
 expect(await gateway.move(name,[200,0,0],UNREAL_TEST_PROJECT)).toMatchObject({actor:{location:[200,0,0]}});
 expect(await gateway.remove(name,UNREAL_TEST_PROJECT)).toMatchObject({verified:true});expect(actors.size).toBe(0);
 });
 it("refuses unrelated project and ordinary actor names",async()=>{
 const {gateway,call}=mock("Y:/Other");
 await expect(gateway.spawn("SnarkRouteTest_cube","Cube",[0,0,0],UNREAL_TEST_PROJECT)).rejects.toThrow("project or owner selection changed");
 await expect(gateway.remove("UserActor",UNREAL_TEST_PROJECT)).rejects.toThrow("uniquely named");
 expect(call.mock.calls.some(([,args])=>args.name==="spawn_actor"||args.name==="delete_actor")).toBe(false);
 });
 it("returns images, rejects failed readback, does not retry ambiguous mutations",async()=>{
 const {gateway,call}=mock();
 expect((await gateway.capture(UNREAL_TEST_PROJECT)).content.some(x=>x.type==="image")).toBe(true);
 expect(()=>editorData(reply({readback:{verdict:"mismatch"}}))).toThrow("readback failed");
 const original=call.getMockImplementation()!;
 call.mockImplementation(async(name,args)=>{if(args.name==="spawn_actor")throw Error("timeout");return original(name,args);});
 await expect(gateway.spawn("SnarkRouteTest_cube","Cube",[0,0,0],UNREAL_TEST_PROJECT)).rejects.toThrow("outcome may be unknown");
 expect(call.mock.calls.filter(([,a])=>a.name==="spawn_actor")).toHaveLength(1);
 });
});
