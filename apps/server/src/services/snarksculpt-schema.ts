import { z } from "zod";
const vec=z.tuple([z.number().finite().min(-10000).max(10000),z.number().finite().min(-10000).max(10000),z.number().finite().min(-10000).max(10000)]);
const id=z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const revision=z.string().regex(/^(rev|fit)-[0-9]{4,8}$/);
export const sourceSchema=z.object({job:id,revision}).strict();
export const strokeSchema=z.object({kind:z.enum(["inflate","subtract","grab","smooth","flatten"]),center:vec,radius:z.number().finite().min(.001).max(10000),strength:z.number().finite().min(0).max(1).optional(),delta:vec.optional(),normal:vec.optional(),symmetry:z.boolean().optional()}).strict().superRefine((v,ctx)=>{
 if(v.delta&&Math.hypot(...v.delta)>v.radius)ctx.addIssue({code:"custom",message:"Grab delta exceeds radius"});
 if(v.normal&&Math.hypot(...v.normal)<1e-6)ctx.addIssue({code:"custom",message:"Normal must be nonzero"});
});
export const brushInputSchema=z.object({source:sourceSchema.optional(),strokes:z.array(strokeSchema).max(128)}).strict();
export const maskSchema=z.string().min(32).max(200000).regex(/^[A-Za-z0-9+/]+={0,2}$/);
export const fitInputSchema=z.object({source:sourceSchema.optional(),center:vec,span:z.number().finite().min(.001).max(10000),iterations:z.number().int().min(1).max(12),masks:z.object({front:maskSchema.optional(),right:maskSchema.optional(),back:maskSchema.optional(),left:maskSchema.optional()}).strict().refine(v=>Object.values(v).some(Boolean),"At least one silhouette is required")}).strict();
export function decodeSculptMask(encoded:string):Buffer{
 const data=Buffer.from(maskSchema.parse(encoded),"base64");
 if(data.length<33||!data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||data.toString("ascii",12,16)!=="IHDR"||data.readUInt32BE(16)!==128||data.readUInt32BE(20)!==128)throw Error("Mask must be a 128x128 PNG");
 return data;
}
