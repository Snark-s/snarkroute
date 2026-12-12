// Advanced UEAgent tools are explicit contracts, not an unrestricted MCP proxy.
const ROOT = "/Game/SnarkRoute";
type Rule = { keys: string[]; required: string[]; target?: string; create?: [string,string]; sequence?: boolean; actor?: boolean; heavy?: boolean; read?: boolean };
const r=(keys:string,required:string,more:Partial<Rule>={}):Rule=>({keys:keys.split(" ").filter(Boolean),required:required.split(" ").filter(Boolean),...more});
export const ADVANCED: Record<string,Rule> = {
 create_pcg_graph:r("name package_path","name package_path",{create:["package_path","name"]}),
 get_pcg_graph_info:r("pcg_graph_path","pcg_graph_path",{target:"pcg_graph_path",read:true}),
 list_pcg_node_types:r("offset limit","",{read:true}),
 add_pcg_node:r("pcg_graph_path node_type","pcg_graph_path node_type",{target:"pcg_graph_path"}),
 connect_pcg_nodes:r("pcg_graph_path from_node to_node from_pin to_pin","pcg_graph_path from_node to_node",{target:"pcg_graph_path"}),
 set_pcg_node_properties:r("pcg_graph_path node_name properties","pcg_graph_path node_name properties",{target:"pcg_graph_path",heavy:true}),
 add_pcg_component:r("actor_name pcg_graph_path","actor_name pcg_graph_path",{actor:true,target:"pcg_graph_path",heavy:true}),
 create_niagara_system:r("name package_path","name package_path",{create:["package_path","name"],heavy:true}),
 get_niagara_system_info:r("system_path","system_path",{target:"system_path",read:true}),
 add_niagara_emitter_from_template:r("system_path emitter_asset_path emitter_name","system_path emitter_asset_path",{target:"system_path",heavy:true}),
 set_niagara_user_parameter:r("system_path parameter_name type value vector vec2 vec4 color","system_path parameter_name",{target:"system_path",heavy:true}),
 create_level_sequence:r("sequence_name package_path duration frame_rate","sequence_name package_path",{create:["package_path","sequence_name"],sequence:true}),
 get_sequence_bindings:r("sequence_name kind binding_guid","sequence_name",{sequence:true,read:true}),
 get_sequence_tracks:r("sequence_name","sequence_name",{sequence:true,read:true}),
 add_spawnable_to_sequence:r("sequence_name class_name","sequence_name class_name",{sequence:true}),
 add_transform_track_to_binding:r("sequence_name binding_guid","sequence_name binding_guid",{sequence:true}),
 add_transform_keyframe:r("sequence_name binding_guid time_seconds location rotation scale","sequence_name binding_guid time_seconds",{sequence:true}),
 create_cine_camera_in_sequence:r("sequence_name location rotation","sequence_name",{sequence:true}),
 create_material:r("material_path material_name","material_path material_name",{create:["material_path","material_name"],heavy:true}),
 create_material_instance:r("instance_path instance_name parent_material_path parameter_overrides","instance_path instance_name parent_material_path",{create:["instance_path","instance_name"],heavy:true}),
 get_material_parameters:r("material_instance_path parameter_type parameter_name","material_instance_path",{target:"material_instance_path",read:true}),
 get_material_stats:r("material_path","material_path",{target:"material_path",heavy:true,read:true}),
 set_material_instance_parameter:r("instance_path param_name value param_type","instance_path param_name value param_type",{target:"instance_path",heavy:true}),
 add_graph_node:r("asset_path node_type position_x position_y","asset_path node_type",{target:"asset_path",heavy:true}),
 connect_pins:r("asset_path source_node_id source_pin target_node_id target_pin","asset_path source_node_id source_pin target_node_id target_pin",{target:"asset_path",heavy:true}),
 get_graph_nodes:r("asset_path compact max_nodes","asset_path",{target:"asset_path",read:true}),
 save_asset:r("path","path",{target:"path"})
};
function scoped(v:unknown,folder=false): v is string {
 if(typeof v!=="string"||!/^\/Game\/SnarkRoute(?:\/[A-Za-z0-9_]+)*(?:\.[A-Za-z0-9_]+)?$/.test(v))return false;
 if(folder)return !v.includes(".");
 return v!==ROOT&&v.startsWith(ROOT+"/");
}
const assetName=(v:unknown):v is string=>typeof v==="string"&&/^SnarkRouteTest_[A-Za-z0-9_]{1,64}$/.test(v);
function safeValue(v:unknown,depth=0):boolean {
 if(depth>6)return false;
 if(typeof v==="number")return Number.isFinite(v)&&Math.abs(v)<=1000000;
 if(typeof v==="boolean"||v===null)return true;
 if(typeof v==="string")return v.length<=512&&!/[\x00-\x1f]/.test(v);
 if(Array.isArray(v))return v.length<=100&&v.every(x=>safeValue(x,depth+1));
 if(typeof v==="object"&&v!==null)return Object.keys(v).length<=64&&Object.entries(v).every(([k,x])=>/^[A-Za-z0-9_.]+$/.test(k)&&!["__proto__","constructor","prototype"].includes(k)&&safeValue(x,depth+1));
 return false;
}
export function advancedPolicy(name:string,args:Record<string,unknown>):Rule {
 if(!Object.hasOwn(ADVANCED,name))throw new Error("Tool not enabled in the advanced Unreal gateway");
 const rule=ADVANCED[name];
 if(!safeValue(args)||Object.keys(args).some(k=>!rule.keys.includes(k))||rule.required.some(k=>!Object.hasOwn(args,k)))throw new Error("Invalid or unsupported arguments; consult unreal_describe_tool");
 if(rule.target&&!scoped(args[rule.target]))throw new Error("Target must be a full asset path under /Game/SnarkRoute");
 if(rule.create&&(!scoped(args[rule.create[0]],true)||!assetName(args[rule.create[1]])))throw new Error("Create under /Game/SnarkRoute with a unique SnarkRouteTest_ name");
 if(rule.sequence&&!assetName(args.sequence_name))throw new Error("Sequence must use unique SnarkRouteTest_ asset name");
 if(rule.actor&&!assetName(args.actor_name))throw new Error("Only SnarkRouteTest_ actors");
 if(name==="add_spawnable_to_sequence"&&!["CineCameraActor","StaticMeshActor","PointLight","SpotLight","DirectionalLight","RectLight"].includes(String(args.class_name)))throw new Error("Only built-in camera, mesh and light classes");
 if(name==="add_graph_node"&&!/^MaterialExpression[A-Za-z0-9_]+$/.test(String(args.node_type)))throw new Error("Only material expression nodes; PCG uses add_pcg_node");
 if(name==="add_pcg_node"&&!/^(?:\/Script\/PCG\.)?PCG(?:SurfaceSampler|StaticMeshSpawner|TransformPoints|DensityFilter|PointFilter|BoundsModifier|AttributeFilter|SelfPruning|Merge|Union|Difference|Intersection|CreatePoints|Grid|GetActorData|GetLandscapeData)[A-Za-z0-9_]*Settings$/.test(String(args.node_type)))throw new Error("PCG node not in supported generation subset");
 for(const key of ["emitter_asset_path","parent_material_path"]){if(key in args&&!(typeof args[key]==="string"&&/^\/(?:Game|Engine|Niagara)\/[A-Za-z0-9_/]+(?:\.[A-Za-z0-9_]+)?$/.test(args[key] as string)))throw new Error("Reference must be a full content asset path");}
 if(name==="set_material_instance_parameter"&&!["scalar","vector","texture","static_switch"].includes(String(args.param_type)))throw new Error("Unsupported parameter type");
 if(name==="set_pcg_node_properties"&&(typeof args.properties!=="object"||!args.properties||Array.isArray(args.properties)||Object.keys(args.properties).some(k=>!["PointsPerSquaredMeter","Looseness","bApplyDensityToPoints","PointExtents","DensityThreshold","LowerBound","UpperBound","Seed","bUseSeed","bEnabled"].includes(k))))throw new Error("PCG property not in supported subset");
 return rule;
}
export function advancedCatalog(){return Object.entries(ADVANCED).map(([name,r])=>({name,arguments:r.keys,required:r.required,readOnly:!!r.read,resourceLease:!!r.heavy}));}
