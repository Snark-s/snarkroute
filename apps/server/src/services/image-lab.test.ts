import {describe,it,expect} from "vitest";
import sharp from "sharp";
import {runImageLab,IMAGE_LAB_OPERATIONS} from "./image-lab";
async function fixture(){const a=Buffer.alloc(81);for(let i=0;i<81;i++)a[i]=i%9<4?0:255;return "data:image/png;base64,"+(await sharp(a,{raw:{width:9,height:9,channels:1}}).png().toBuffer()).toString("base64");}
async function pixels(dataBase64:string){return sharp(Buffer.from(dataBase64.split(",")[1],"base64")).toColourspace("b-w").raw().toBuffer();}
describe("Image Lab",()=>{
 const depth=IMAGE_LAB_OPERATIONS.find(o=>o.id==="depth")!;
 it.skipIf(!depth.available)("builds a 16-bit depth map of the source size",async()=>{const r=await runImageLab({dataBase64:await fixture(),operations:[{id:"depth",params:{size:266}}]});const m=await sharp(Buffer.from(r.dataBase64.split(",")[1],"base64")).metadata();expect([m.width,m.height,m.depth]).toEqual([9,9,"ushort"]);expect(r.provenance.depth).toBe("vitb");},180000);
 const has=(id:string)=>IMAGE_LAB_OPERATIONS.some(o=>o.id===id&&o.available);
 for(const id of ["depth_small","normals","segmentation","stereo","relight","psd"])
  it.skipIf(!has(id))("runs "+id,async()=>{const r=await runImageLab({dataBase64:await fixture(),operations:[{id,params:id==="segmentation"?{}:{size:266}}]});expect([r.width,r.height]).toEqual([id==="stereo"?18:9,9]);expect(r.attachments.length).toBe(id==="psd"?1:0);},300000);
 it("never spends money without the owner flag",async()=>{await expect(runImageLab({dataBase64:await fixture(),operations:[{id:"banana",params:{prompt:"x"}}]})).rejects.toThrow("владельцем");});
 it("processes real grayscale edges",async()=>{const r=await runImageLab({dataBase64:await fixture(),operations:[{id:"sobel"}]});const p=await pixels(r.dataBase64);expect(p[4*9+3]).toBe(255);expect(p[4*9+1]).toBe(0);});
 it("preserves ordering across stages",async()=>{const source=await fixture();const a=await runImageLab({dataBase64:source,operations:[{id:"sobel"}]});const b=await runImageLab({dataBase64:a.dataBase64,operations:[{id:"invert"}]});const c=await runImageLab({dataBase64:source,operations:[{id:"sobel"},{id:"invert"}]});expect(await pixels(c.dataBase64)).toEqual(await pixels(b.dataBase64));});
 it("rejects unsupported operation and invalid params",async()=>{const dataBase64=await fixture();await expect(runImageLab({dataBase64,operations:[{id:"nonsense"}]})).rejects.toThrow("unavailable");await expect(runImageLab({dataBase64,operations:[{id:"threshold",params:{threshold:300}}]})).rejects.toThrow("parameter");});
});
