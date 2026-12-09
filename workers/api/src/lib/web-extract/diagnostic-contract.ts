/** #1773: metadata is not a transcript. Payloads live only in separately authorized artifacts. */
import { redactSecrets } from "../redact.js";
import { redactText, traceUrl } from "../local-browser/contract.js";
import { clipMarked } from "../clip-marked.js";

export const CAPTURE_DISCLOSURE = "web_extract_diagnostics_v1";
export const DIAGNOSTIC_LIMITS = { payloadDays: 7, metadataDays: 14, taskBytes: 2 * 1024 * 1024, accountBytes: 20 * 1024 * 1024, pageSize: 25, chunkChars: 6000 } as const;
export const CAPTURE_DESCRIPTION = "Optional private diagnostic capture retains sanitized lookup instructions, model inputs/tool responses and public-page snapshots for up to 7 days (2 MiB/task, 20 MiB/account). They may contain personal or copyrighted text. Default off. Enabling affects new tasks; disabling stops further capture in active tasks. Artifacts are owner-only, may be incomplete/redacted, and are never hidden model reasoning.";
export const bytes = (v: string) => new TextEncoder().encode(v).length;
export async function digest(v: string): Promise<string> {
 const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v));
 return [...new Uint8Array(hash)].map(n => n.toString(16).padStart(2,"0")).join("");
}
/** Existing credential-shape and URL sanitizers plus fail-closed depth limit. No credentials are read for logging. */
export function sanitizePayload(v: unknown, depth = 0): unknown {
 if (depth > 12) return "[depth omitted]";
 if (typeof v === "string") return redactText(v).replace(/https?:\/\/[^\s"<>]+/gi, url => traceUrl(url) || "[url removed]");
 if (Array.isArray(v)) return v.map(x => sanitizePayload(x, depth + 1));
 if (v && typeof v === "object") {
  const redacted = Object.fromEntries(Object.entries(v).map(([k,x])=>[k,typeof x==="number"&&/^(max_?tokens|input_?tokens|output_?tokens)$/i.test(k)?x:(redactSecrets({[k]:x}) as Record<string,unknown>)[k]]));
  return Object.fromEntries(Object.entries(redacted).map(([k,x]) => [redactText(k), sanitizePayload(x, depth + 1)]));
 }
 return v;
}
export const safeId = (v: unknown): string | null => typeof v === "string" && /^[A-Za-z0-9._:@~-]{1,200}$/.test(v) ? v : null;
export type DiagnosticScope = { taskId: string; instanceId: string; userId: string };
export type CapturePolicy = { enabled: boolean; generation: number };
export type ArtifactRef = { kind: string; state: string; digest?: string; originalBytes: number; capturedBytes?: number; sanitized?: boolean; notReplayable: boolean; format: "json"; parseStatus: string };
export type StepInput = { key: string; kind: string; at?: number; metadata?: Record<string, unknown>; payloads?: Record<string, unknown> };
/** A bounded name inventory always carries its full count; shortened labels say exactly what was cut. */
export function diagnosticNames(names:string[],limit=40,maxChars=100){
 const values:string[]=[];let clipped=0;
 for(const name of names){if(values.length===limit)break;if(name.length>maxChars)clipped++;values.push(clipMarked(name,maxChars));}
 return {values,total:names.length,shown:values.length,omitted:names.length-values.length,clipped,truncated:names.length>values.length||clipped>0};
}
/** Metadata is internally selected measurements/closed codes; payload sanitization must not destroy a SHA or numeric token count. */
export function sanitizeMetadata(v:unknown,key="",depth=0):unknown {
 if(depth>8)return {state:"depth_omitted",limit:8};
 if(typeof v==="number")return Number.isFinite(v)?v:null;
 if(typeof v==="boolean"||v===null)return v;
 if(typeof v==="string"){
  if(/digest|hash/i.test(key)&&/^[a-f0-9]{64}$/.test(v))return v;
  return sanitizePayload(v);
 }
 if(Array.isArray(v))return v.length>100?{state:"over_item_limit",kind:"array",total:v.length,limit:100,retained:0}:v.map(x=>sanitizeMetadata(x,key,depth+1));
 if(v&&typeof v==="object"){
  const entries=Object.entries(v);
  return entries.length>100?{state:"over_item_limit",kind:"object",total:entries.length,limit:100,retained:0}:Object.fromEntries(entries.map(([k,x])=>[k,sanitizeMetadata(x,k,depth+1)]));
 }
 return null;
}

export function diagnosticAttribution(value:{app?:string;grantId?:string;requestId?:string;attemptId?:string}|undefined){
 if(!value)return null;
 const uuid=(v:unknown)=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v)?v:null;
 const requestId=uuid(value.requestId),attemptId=uuid(value.attemptId);
 return {app:safeId(value.app),grantId:safeId(value.grantId),correlationHints:{...(requestId?{requestId}:{}),...(attemptId?{attemptId}:{})}};
}
