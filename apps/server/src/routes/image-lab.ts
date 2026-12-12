import type { FastifyInstance } from "fastify";
import { IMAGE_LAB_OPERATIONS, runImageLab, type ImageLabRunInput } from "../services/image-lab";
export function registerImageLabRoutes(app:FastifyInstance){
 app.get("/api/image-lab/catalog",async()=>({operations:IMAGE_LAB_OPERATIONS,provider:"cpu"}));
 app.post<{Body:ImageLabRunInput}>("/api/image-lab/run",{bodyLimit:36*1024*1024},async(request,reply)=>{
  try{return await runImageLab(request.body);}catch(e){return reply.code(422).send({error:e instanceof Error?e.message:String(e)});}
 });
}
