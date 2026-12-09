/** Optional, best-effort observation at the actual provider execution seam (#1773). No credentials/hidden reasoning. */
import type { ProviderUsage } from "./provider-adapter.js";
export type AiCallObservation = {
 phase:"started"|"completed"|"failed"; callId:string; at:number; provider:string; model:string;
 durationMs?:number; request?:unknown; toolCalls?:unknown; usage?:ProviderUsage; usageId?:string|null; code?:string;
};
export type AiCallObserver = (event:AiCallObservation)=>Promise<void>;
export async function observeAiCall(observer:AiCallObserver|undefined,event:AiCallObservation):Promise<void>{
 try{await observer?.(event);}catch{/* diagnostics cannot fail an inference */}
}
