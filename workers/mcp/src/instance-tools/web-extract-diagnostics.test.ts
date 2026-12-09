import { afterEach,expect,it,vi } from "vitest";
import { z } from "zod";
import { registerWebExtractDiagnosticTools } from "./web-extract-diagnostics.js";
const {audits}=vi.hoisted(()=>({audits:vi.fn()}));
vi.mock("../safety.js",async()=>({...await vi.importActual<typeof import("../safety.js")>("../safety.js"),audit:audits}));
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks();});
it.each(["set_web_extract_capture","purge_web_extract_capture"])("%s does not audit rejected API mutations as completed",async name=>{
 const handlers=new Map<string, (p:Record<string,unknown>)=>Promise<unknown>>();
 registerWebExtractDiagnosticTools({tool:(n:string,_d:string,_s:z.ZodRawShape,h:(p:Record<string,unknown>)=>Promise<unknown>)=>handlers.set(n,h)} as never,{env:{API_BASE:"https://api.test"},tokenFor:()=>"session",safetyFor:()=>({env:{},subject:"u",scopes:["read","write","destructive"]}),groups:new Set()} as never);
 vi.stubGlobal("fetch",async()=>Response.json({error:"Synthetic owner refusal"},{status:400}));
 await handlers.get(name)!({instance_id:"i",task_id:"t",enabled:true,confirm:"purge_web_extract_capture"});
 expect(audits).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({tool:name,action:"failed"}));
 expect(audits.mock.calls.some(([,e])=>e.action==="completed")).toBe(false);
});
