import {describe,it,expect,vi,afterEach} from "vitest";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {advertisedPortableRecipes,choosePortablePlacement} from "./portable-compute";
import {prepareVideoProxy,parseVideoProxy,loadApprovedVideo,verifyVideoMetadata} from "./portable-video";
let dir:string|undefined;
afterEach(async()=>{vi.unstubAllEnvs();if(dir){await rm(dir,{recursive:true,force:true});dir=undefined;}});
describe("portable compute placement",()=>{
 const r={recipe:"video-proxy/v1" as const,requested:"auto" as const,allowCloudTransfer:true,cloudReady:true,inputBytes:1000,computeHeavy:true,localBusy:true};
 it("prefers useful available cloud capacity but respects consent and limits",()=>{
  expect(choosePortablePlacement(r).node).toBe("cloud");
  expect(choosePortablePlacement({...r,cloudBusy:true}).node).toBe("local");
  expect(choosePortablePlacement({...r,allowCloudTransfer:false}).node).toBe("local");
  expect(choosePortablePlacement({...r,requested:"cloud",allowCloudTransfer:false}).node).toBe("unavailable");
  expect(choosePortablePlacement({...r,requested:"cloud",inputBytes:65*1024*1024}).node).toBe("unavailable");
  expect(choosePortablePlacement({...r,requested:"cloud",inputBytes:9*1024*1024,cloudMaxBytes:8*1024*1024}).node).toBe("unavailable");
  expect(choosePortablePlacement({...r,requested:"cloud",inputBytes:9*1024*1024}).node).toBe("cloud");
  expect(advertisedPortableRecipes(["image_lab"]).find(x=>x.id==="video-proxy/v1")?.cloudAdvertised).toBe(false);
 });
 it("stages one owner-selected MP4, routes both executors, rejects altered bytes",async()=>{
  dir=await mkdtemp(join(tmpdir(),"portable-video-test-"));vi.stubEnv("AGENT_OPS_DATA_DIR",dir);
  const bytes=Buffer.from("0000ftyp00000000"),body={dataBase64:"data:video/mp4;base64,"+bytes.toString("base64"),profile:"preview_720",allowCloudTransfer:true};
  await expect(prepareVideoProxy({...body,allowCloudTransfer:false},"cloud")).rejects.toThrow();
  const local=await prepareVideoProxy({...body,allowCloudTransfer:false},"local");
  const cloud=await prepareVideoProxy(body,"cloud");
  expect(local.spec).toMatchObject({executor:"portable_cpu_local",permissions:{network:false}});
  expect(cloud.spec).toMatchObject({executor:"snarkcompute_cpu",permissions:{network:true}});
  const job=parseVideoProxy(JSON.parse(cloud.spec.inputs![0]));
  expect(await loadApprovedVideo(cloud.spec.workspace!,job,"owner")).toEqual(bytes);
  await expect(loadApprovedVideo(cloud.spec.workspace!,job,"agent")).rejects.toThrow();
  expect(()=>verifyVideoMetadata(job,bytes,{recipe:"video-proxy/v1",profile:job.profile,width:1280,height:720,codec:"h264",audio:false,fps:24,duration:3,sourceDuration:3})).not.toThrow();
  await writeFile(join(cloud.spec.workspace!,"selected-video.mp4"),Buffer.from("changed"));
  await expect(loadApprovedVideo(cloud.spec.workspace!,job,"owner")).rejects.toThrow();
 });
});
