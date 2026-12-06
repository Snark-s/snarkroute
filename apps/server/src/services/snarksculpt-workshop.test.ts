import { describe, expect, it } from "vitest";
import { validateSculptJob,validateSculptRevision,snarksculptStatus } from "./snarksculpt-workshop";
describe("SnarkSculpt workspace contract",()=>{
 it("allows only bounded job IDs",()=>{expect(validateSculptJob("test-123")).toBe("test-123");for(const name of ["../x","a/b","a\\b","C:x",".","", "x".repeat(65)])expect(()=>validateSculptJob(name)).toThrow();});
 it("allows only numbered revisions",()=>{expect(validateSculptRevision("fit-0001")).toBe("fit-0001");expect(validateSculptRevision("rev-0001")).toBe("rev-0001");for(const name of ["../fit-0001","fit-1","a-0001","fit-0001/.."])expect(()=>validateSculptRevision(name)).toThrow();});
 it("does not misrepresent vision or native brushes",()=>{expect(snarksculptStatus().visionLlm).toBe(false);expect(snarksculptStatus().backend).toBe("geometric_fallback");});
});

import {brushInputSchema,fitInputSchema,decodeSculptMask} from "./snarksculpt-schema";
describe("SnarkSculpt staging",()=>{
 it("rejects path injection and nonfinite or oversize strokes",()=>{expect(brushInputSchema.safeParse({source:{job:"../x",revision:"fit-0001"},strokes:[]}).success).toBe(false);expect(brushInputSchema.safeParse({strokes:[{kind:"grab",center:[0,0,0],radius:1,delta:[2,0,0]}]}).success).toBe(false);expect(brushInputSchema.safeParse({strokes:[{kind:"inflate",center:[0,0,0],radius:1,strength:.5}]}).success).toBe(true);});
 it("requires a mask and bounded iteration count",()=>{expect(fitInputSchema.safeParse({center:[0,0,0],span:3,iterations:4,masks:{}}).success).toBe(false);expect(fitInputSchema.safeParse({center:[0,0,0],span:3,iterations:13,masks:{front:"A".repeat(40)}}).success).toBe(false);expect(()=>decodeSculptMask("A".repeat(48))).toThrow();});
});
