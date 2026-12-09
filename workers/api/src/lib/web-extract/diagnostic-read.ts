import { HttpError } from "../auth.js";
import { DIAGNOSTIC_LIMITS as L, sanitizePayload, sanitizeMetadata, bytes, type DiagnosticScope } from "./diagnostic-contract.js";
import type { DiagnosticEnv } from "./diagnostic-store.js";
interface ManifestRow{task_id:string;created_at:number;payload_until:number;metadata_until:number;capture_enabled:number;generation:number;purged:number;recording_gap:number;manifest:string}
async function manifest(env:DiagnosticEnv,s:DiagnosticScope){return env.DB.prepare("SELECT * FROM web_extract_diagnostics WHERE task_id=?1 AND instance_id=?2 AND user_id=?3").bind(s.taskId,s.instanceId,s.userId).first<ManifestRow>();}
const parse=(v:string):unknown=>{try{return JSON.parse(v);}catch{return null;}};
function state(m:ManifestRow|null,now:number){return !m?"not_recorded":m.metadata_until<=now?"expired":m.purged?"purged":m.payload_until<=now?"expired":!m.capture_enabled?"capture_disabled":"available";}
export async function diagnosticSummary(env:DiagnosticEnv,s:DiagnosticScope,usageAfter?:{seq:number}){
 const m=await manifest(env,s),now=Date.now();
 const row=await env.DB.prepare("SELECT 1 AS known FROM web_extract_runs WHERE id=?1 AND instance_id=?2 AND user_id=?3 UNION ALL SELECT 1 AS known FROM instance_runtime_tasks WHERE id=?1 AND instance_id=?2 AND user_id=?3 LIMIT 1").bind(s.taskId,s.instanceId,s.userId).first();
 if(!m&&!row)throw new HttpError(404,"Lookup task not found");
 const usageCount=await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE trace_id=?1 AND instance_id=?2 AND user_id=?3").bind(s.taskId,s.instanceId,s.userId).first<{n:number}>();
 const usage=await env.DB.prepare(`SELECT rowid AS seq,id,provider,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_micros,created_at FROM ai_usage WHERE trace_id=?1 AND instance_id=?2 AND user_id=?3 AND rowid>?4 ORDER BY rowid LIMIT 6`).bind(s.taskId,s.instanceId,s.userId,usageAfter?.seq??0).all<{seq:number;id:string;created_at:string;[key:string]:unknown}>();
 const usageRows=[...(usage.results??[])],usageHasMore=usageRows.length>5;
 if(usageHasMore)usageRows.pop(); // The sixth row is a continuation sentinel, never an omitted ledger receipt.
 const usageLast=usageRows.at(-1);
 const gap=await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE trace_id=?1 AND instance_id=?2 AND user_id=?3 AND event='web_extract.diagnostic_gap'").bind(s.taskId,s.instanceId,s.userId).first<{n:number}>();
 return {version:1,taskId:s.taskId,manifest:m&&m.metadata_until>now?sanitizeMetadata(parse(m.manifest)):null,
  coverage:{state:state(m,now),recordingGap:!!m?.recording_gap||!!gap?.n,metadataUntil:m?.metadata_until??null,payloadUntil:m?.payload_until??null,metadataDays:m?(m.metadata_until-m.created_at)/86400000:L.metadataDays,payloadDays:m?(m.payload_until-m.created_at)/86400000:L.payloadDays,nativeEvidence:"not_collected",usageCoverage:usageCount?.n?"observed_ledger_rows":"unavailable",legacy:!m},
  capture:m?{enabledAtStart:!!m.capture_enabled,generation:m.generation,purged:!!m.purged}:null,usage:{rows:usageRows,costBasis:"list_price_estimate",total:usageCount?.n??0,count:usageRows.length,hasMore:usageHasMore,after:usageLast?{seq:usageLast.seq}:usageAfter??null,limit:5}};
}
/** Measure a conservative full MCP result, including duplicated structured data and text escaping. */
export function diagnosticEnvelopeBytes(value:unknown){return bytes(JSON.stringify({content:[{type:"text",text:JSON.stringify(value)}],structuredContent:value}));}
const PAGE_WIRE_BUDGET=48000;
export async function readDiagnosticSteps(env:DiagnosticEnv,s:DiagnosticScope,cursor?:string,requested=25){
 let after=0, usageAfter:{seq:number}|undefined;
 if(cursor){try{const p=JSON.parse(atob(cursor));if(p.taskId!==s.taskId||!Number.isSafeInteger(p.after)||p.after<0)throw new Error();after=p.after;
  if(p.usageAfter){if(!Number.isSafeInteger(p.usageAfter.seq)||p.usageAfter.seq<0)throw new Error();usageAfter=p.usageAfter;}
 }catch{throw new HttpError(400,"Invalid diagnostic cursor");}}
 const summary=await diagnosticSummary(env,s,usageAfter),m=await manifest(env,s);
 const limit=Math.max(1,Math.min(L.pageSize,Math.floor(requested)||25));
 const rows=await env.DB.prepare("SELECT seq,event_key,at,kind,metadata,artifacts FROM web_extract_diagnostic_steps WHERE task_id=?1 AND seq>?2 AND ?3<=(SELECT metadata_until FROM web_extract_diagnostics WHERE task_id=?1) ORDER BY seq LIMIT ?4").bind(s.taskId,after,Date.now(),limit+1).all<{seq:number;event_key:string;at:number;kind:string;metadata:string;artifacts:string}>();
 const total=await env.DB.prepare("SELECT COUNT(*) AS n FROM web_extract_diagnostic_steps WHERE task_id=?1 AND ?2<=(SELECT metadata_until FROM web_extract_diagnostics WHERE task_id=?1)").bind(s.taskId,Date.now()).first<{n:number}>();
 const candidates=(rows.results??[]).slice(0,limit).map(r=>({seq:r.seq,key:r.event_key,at:r.at,kind:r.kind,metadata:sanitizeMetadata(parse(r.metadata)),artifacts:(parse(r.artifacts) as Record<string,unknown>[]??[]).map((a):Record<string,unknown>=>({...a,...(m&&(m.purged||m.payload_until<=Date.now())?{state:m.purged?"purged":"expired"}:{})})),metadataTruncated:false}));
 const steps:typeof candidates=[];
 const build=()=>{const stepMore=(rows.results??[]).some(r=>r.seq>(steps.at(-1)?.seq??after)),hasMore=stepMore||summary.usage.hasMore;
  const tail=btoa(JSON.stringify({taskId:s.taskId,after:steps.at(-1)?.seq??after,usageAfter:summary.usage.after}));
  return {...summary,steps,total:total?.n??0,count:steps.length,hasMore,nextCursor:hasMore?tail:null,tail};};
 for(const candidate of candidates){
  steps.push(candidate);
  if(diagnosticEnvelopeBytes(build())<=PAGE_WIRE_BUDGET)continue;
  steps.pop();if(steps.length)break;
  // A lone oversized row is represented once with a marked metadata gap, never silently skipped.
  steps.push({...candidate,metadata:{state:"over_budget",originalBytes:bytes(JSON.stringify(candidate.metadata))},metadataTruncated:true});
  break;
 }
 const result=build();
 if(diagnosticEnvelopeBytes(result)>PAGE_WIRE_BUDGET)throw new HttpError(503,"Diagnostic manifest exceeds wire budget; evidence remains retained");
 return result;
}
export async function readDiagnosticArtifact(env:DiagnosticEnv,s:DiagnosticScope,hash:string,offset=0){
 const m=await manifest(env,s);if(!m)throw new HttpError(404,"Diagnostic manifest not found");
 const current=state(m,Date.now());
 if(current!=="available")return {taskId:s.taskId,digest:hash,state:current,content:null};
 if(!/^[a-f0-9]{64}$/.test(hash)||!Number.isSafeInteger(offset)||offset<0)throw new HttpError(400,"Invalid artifact address");
 const r=await env.DB.prepare("SELECT body,bytes,original_bytes,sanitized FROM web_extract_diagnostic_artifacts WHERE task_id=?1 AND digest=?2").bind(s.taskId,hash).first<{body:string;bytes:number;original_bytes:number;sanitized:number}>();
 if(!r)return {taskId:s.taskId,digest:hash,state:"not_recorded",content:null};
 // Defense on read, across the complete artifact before paging: secret shapes cannot straddle chunks.
 const parsed=parse(r.body),body=JSON.stringify(sanitizePayload(parsed));
 if(offset>body.length)throw new HttpError(400,"Artifact offset exceeds content");
 const end=Math.min(body.length,offset+L.chunkChars);
 return {taskId:s.taskId,digest:hash,state:r.sanitized?"redacted":"retained",sanitized:!!r.sanitized||body!==r.body,notReplayable:!!r.sanitized||body!==r.body,format:"json",parseStatus:parsed===null&&r.body!=="null"?"invalid_json":"valid_json",originalBytes:r.original_bytes,capturedBytes:r.bytes,readBytes:bytes(body),totalChars:body.length,offset,content:body.slice(offset,end),hasMore:end<body.length,nextOffset:end<body.length?end:null};
}
