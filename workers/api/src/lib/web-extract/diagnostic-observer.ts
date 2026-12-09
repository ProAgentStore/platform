import type { AiCallObserver } from "../ai-call-observation.js";
import { WEB_EXTRACT_TOOL_NAMES } from "./sandbox.js";
import type { Env } from "../../types.js";
import { bytes, digest, diagnosticNames, type DiagnosticScope } from "./diagnostic-contract.js";
import { recordDiagnosticStep } from "./diagnostic-store.js";

function generationSettings(request:unknown){
 const r=request&&typeof request==="object"?request as Record<string,unknown>:{};
 const payload=r.payload&&typeof r.payload==="object"?r.payload as Record<string,unknown>:r;
 const settings:Record<string,unknown>={};
 for(const k of ["max_tokens","maxTokens","temperature","top_p","top_k","stream"])if(typeof payload[k]==="number"||typeof payload[k]==="boolean")settings[k]=payload[k];
 const deadlines=r.deadlines&&typeof r.deadlines==="object"?r.deadlines as Record<string,unknown>:{};
 for(const k of ["firstTokenMs","silenceMs","totalMs"])if(typeof deadlines[k]==="number")settings[k]=deadlines[k];
 return settings;
}
/** The shared provider seam supplies actual model/provider, not the nominal model requested by the caller. */
export function diagnosticModelObserver(env:Env,scope:DiagnosticScope,round:number):AiCallObserver {
 return async e=>{
  const calls=Array.isArray(e.toolCalls)?e.toolCalls as {name?:unknown;arguments?:unknown}[]:[];
  await recordDiagnosticStep(env,scope,{
   key:`model:${round}:${e.callId}:${e.phase}`,kind:`model.${e.phase}`,at:e.at,
   metadata:{round,callId:e.callId,provider:e.provider,model:e.model,durationMs:e.durationMs??null,code:e.code??null,usageId:e.usageId??null,usage:e.usage??null,
    tools:calls.map(c=>({name:typeof c.name==="string"&&WEB_EXTRACT_TOOL_NAMES.some(n=>n===c.name)?c.name:"unknown",argumentKeys:diagnosticNames(c.arguments&&typeof c.arguments==="object"?Object.keys(c.arguments):[],40,60),argumentBytes:bytes(JSON.stringify(c.arguments??null))})),
    ...(e.request?{settings:generationSettings(e.request),requestBytes:bytes(JSON.stringify(e.request)),requestDigest:await digest(JSON.stringify(e.request))}:{})},
   payloads:{...(e.request?{model_request:e.request}:{}),...(e.toolCalls?{tool_response:e.toolCalls}:{})}
  });
 };
}
