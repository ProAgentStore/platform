import type { Env } from "../../types.js";
import { prepareActionEntry } from "../task-action-log.js";
import { logEvent } from "../events.js";
import { sqlTime } from "../sql-time.js";
import { CAPTURE_DESCRIPTION, CAPTURE_DISCLOSURE, DIAGNOSTIC_LIMITS as L, bytes, digest, sanitizePayload, sanitizeMetadata, type CapturePolicy, type DiagnosticScope, type ArtifactRef, type StepInput } from "./diagnostic-contract.js";
export type DiagnosticEnv = Pick<Env, "DB">;
export interface DiagnosticCheckpoint { visited:string[]; steps:number }
const checkpointStatement=(env:DiagnosticEnv,scope:DiagnosticScope,checkpoint:DiagnosticCheckpoint)=>env.DB.prepare("UPDATE web_extract_runs SET visited=CASE WHEN json_array_length(visited)>json_array_length(?1) THEN visited ELSE ?1 END,steps=MAX(steps,?2),updated_at=?3 WHERE id=?4 AND instance_id=?5 AND user_id=?6 AND status IN ('queued','running')").bind(JSON.stringify(checkpoint.visited),checkpoint.steps,sqlTime(),scope.taskId,scope.instanceId,scope.userId);
export async function captureSettings(env: DiagnosticEnv, instanceId: string, userId: string) {
 const r = await env.DB.prepare("SELECT enabled,generation,changed_at,disclosure FROM web_extract_capture_config WHERE instance_id=?1 AND user_id=?2").bind(instanceId,userId).first<{enabled:number;generation:number;changed_at:number;disclosure:string}>();
 return { enabled: !!r?.enabled && r.disclosure===CAPTURE_DISCLOSURE, acceptedDisclosure:r?.enabled?r.disclosure:null, generation:r?.generation ?? 0, changedAt:r?.changed_at ?? null, disclosure:CAPTURE_DISCLOSURE, description:CAPTURE_DESCRIPTION, limits:L };
}
export async function setCaptureSettings(env: DiagnosticEnv, instanceId: string, userId: string, enabled: boolean) {
 await env.DB.prepare(`INSERT INTO web_extract_capture_config(instance_id,user_id,enabled,generation,disclosure,changed_at) VALUES(?1,?2,?3,1,?4,?5)
 ON CONFLICT(instance_id) DO UPDATE SET enabled=excluded.enabled,generation=CASE WHEN web_extract_capture_config.enabled=excluded.enabled AND web_extract_capture_config.disclosure=excluded.disclosure THEN web_extract_capture_config.generation ELSE web_extract_capture_config.generation+1 END,disclosure=excluded.disclosure,changed_at=excluded.changed_at WHERE user_id=excluded.user_id`).bind(instanceId,userId,enabled?1:0,CAPTURE_DISCLOSURE,Date.now()).run();
 return captureSettings(env,instanceId,userId);
}
/** One row contains the bytes and the reservation: quota+generation+payload commit are one atomic SQLite statement. */
export async function captureArtifact(env: DiagnosticEnv, scope: DiagnosticScope, kind: string, value: unknown): Promise<ArtifactRef> {
 const raw=JSON.stringify(value) ?? "null";
 if(bytes(raw)>L.taskBytes)return {kind,state:"over_cap",originalBytes:bytes(raw),notReplayable:true,format:"json",parseStatus:"not_captured"};
 const body=JSON.stringify(sanitizePayload(value)) ?? "null";
 const ref:ArtifactRef={kind,state:"not_recorded",originalBytes:bytes(raw),notReplayable:true,format:"json",parseStatus:"not_captured"};
 const hash=await digest(body), size=bytes(body), now=Date.now();
 if(size>L.taskBytes)return {...ref,state:"over_cap"};
 // Expired account bytes are removed before the atomic admission; DELETE+INSERT serialize in one D1 transaction.
 const insert=env.DB.prepare(`INSERT OR IGNORE INTO web_extract_diagnostic_artifacts(task_id,digest,bytes,original_bytes,sanitized,body)
 SELECT d.task_id,?4,?5,?6,?7,?8 FROM web_extract_diagnostics d JOIN web_extract_capture_config c ON c.instance_id=d.instance_id AND c.user_id=d.user_id
 WHERE d.task_id=?1 AND d.instance_id=?2 AND d.user_id=?3 AND d.capture_enabled=1 AND d.purged=0 AND c.enabled=1 AND c.disclosure=?12 AND c.generation=d.generation AND d.payload_until>?9
 AND COALESCE((SELECT SUM(a.bytes) FROM web_extract_diagnostic_artifacts a WHERE a.task_id=d.task_id),0)+?5<=MIN(?10,COALESCE(json_extract(d.manifest,'$.capturePolicy.limits.taskBytes'),?10))
 AND COALESCE((SELECT SUM(a.bytes) FROM web_extract_diagnostic_artifacts a JOIN web_extract_diagnostics own ON own.task_id=a.task_id WHERE own.user_id=d.user_id),0)+?5<=MIN(?11,COALESCE(json_extract(d.manifest,'$.capturePolicy.limits.accountBytes'),?11))`)
 .bind(scope.taskId,scope.instanceId,scope.userId,hash,size,bytes(raw),raw!==body?1:0,body,now,L.taskBytes,L.accountBytes,CAPTURE_DISCLOSURE);
 const results=await env.DB.batch([env.DB.prepare("DELETE FROM web_extract_diagnostic_artifacts WHERE task_id IN (SELECT task_id FROM web_extract_diagnostics WHERE user_id=?1 AND payload_until<=?2)").bind(scope.userId,now),insert]);
 const inserted=results[1];
 // A replay of a retained artifact uses the same digest, but never returns bytes after revocation/purge/expiry.
 const d=await env.DB.prepare(`SELECT d.capture_enabled,d.purged,d.payload_until,d.generation,c.enabled,c.disclosure,c.generation AS current_generation,
 EXISTS(SELECT 1 FROM web_extract_diagnostic_artifacts a WHERE a.task_id=d.task_id AND digest=?4) AS retained
 FROM web_extract_diagnostics d LEFT JOIN web_extract_capture_config c ON c.instance_id=d.instance_id AND c.user_id=d.user_id
 WHERE d.task_id=?1 AND d.instance_id=?2 AND d.user_id=?3`).bind(scope.taskId,scope.instanceId,scope.userId,hash).first<{capture_enabled:number;purged:number;payload_until:number;generation:number;enabled:number;current_generation:number;disclosure:string;retained:number}>();
 if(!d)return ref;
 if(d.purged)ref.state="purged";
 else if(d.payload_until<=now)ref.state="expired";
 else if(!d.capture_enabled)ref.state="capture_disabled";
 else if(!d.enabled||d.disclosure!==CAPTURE_DISCLOSURE||d.generation!==d.current_generation)ref.state="revoked";
 else if(d.retained || inserted.meta?.changes)Object.assign(ref,{state:raw!==body?"redacted":"retained",digest:hash,capturedBytes:size,sanitized:raw!==body,notReplayable:raw!==body,parseStatus:"valid_json"});
 else ref.state="over_cap";
 return ref;
}
export async function markRecordingGap(env: DiagnosticEnv, scope: DiagnosticScope) {
 await env.DB.prepare("UPDATE web_extract_diagnostics SET recording_gap=1 WHERE task_id=?1 AND instance_id=?2 AND user_id=?3").bind(scope.taskId,scope.instanceId,scope.userId).run().catch(()=>undefined);
}
/** Best-effort diagnostic side effect. Its failure cannot change the task outcome. */
export async function recordDiagnosticStep(env: DiagnosticEnv, scope: DiagnosticScope, input: StepInput, checkpoint?:DiagnosticCheckpoint): Promise<boolean> {
 try {
  const metadata=JSON.stringify(sanitizeMetadata(input.metadata??{}));
  if(bytes(metadata)>8192)throw new Error("diagnostic metadata too large");
  const artifacts:ArtifactRef[]=[],payloads=Object.entries(input.payloads??{});
  // These manifest dispositions are one-way: enabling capture later cannot enable an old task.
  // Read once per event, never sanitize/hash or mutate artifact storage for unavailable capture.
  const disposition=payloads.length?await env.DB.prepare("SELECT capture_enabled,purged,payload_until FROM web_extract_diagnostics WHERE task_id=?1 AND instance_id=?2 AND user_id=?3").bind(scope.taskId,scope.instanceId,scope.userId).first<{capture_enabled:number;purged:number;payload_until:number}>():null;
  const unavailable=!disposition?"not_recorded":disposition.purged?"purged":disposition.payload_until<=Date.now()?"expired":!disposition.capture_enabled?"capture_disabled":null;
  for(const [kind,payload] of payloads){
   if(unavailable){const originalBytes=bytes(JSON.stringify(payload)??"null");artifacts.push({kind,state:originalBytes>L.taskBytes?"over_cap":unavailable,originalBytes,notReplayable:true,format:"json",parseStatus:"not_captured"});}
   else artifacts.push(await captureArtifact(env,scope,kind,payload));
  }
  const at=input.at??Date.now();
  const statement=env.DB.prepare(`INSERT OR IGNORE INTO web_extract_diagnostic_steps(task_id,event_key,at,kind,metadata,artifacts)
 SELECT task_id,?4,?5,?6,?7,?8 FROM web_extract_diagnostics WHERE task_id=?1 AND instance_id=?2 AND user_id=?3 AND metadata_until>?5`)
  .bind(scope.taskId,scope.instanceId,scope.userId,input.key,at,input.kind,metadata,JSON.stringify(artifacts));
  // Stable dedupe key makes a retried projection repair possible without duplicate action entries.
  const terminal=input.kind==="task.finished" ? input.metadata?.status : null;
  const action=prepareActionEntry(env,{...scope,actor:"web-extract",actionType:input.kind,summary:terminal=== "completed"||terminal==="failed"||terminal==="cancelled"?`Web lookup ${terminal}`:`Web lookup: ${input.kind}`,status:terminal==="cancelled"?"skipped":terminal==="failed"||/failed|refused|rejected/.test(input.kind)?"error":/start|dispatch/.test(input.kind)?"running":"ok",at,dedupeKey:`web-extract:${input.key}`,ref:scope.taskId});
  // One awaited D1 transaction retains ordered evidence, its board projection and crash progress.
  const statements=[statement,...(action?[action]:[]),...(checkpoint?[checkpointStatement(env,scope,checkpoint)]:[])];
  await env.DB.batch(statements);
  return true;
 }catch{
  // A failed evidence transaction must not erase the last independently recoverable progress.
  if(checkpoint)await checkpointStatement(env,scope,checkpoint).run().catch(()=>undefined);
  await markRecordingGap(env,scope);
  await logEvent(env as Env,{source:"web-extract",event:"web_extract.diagnostic_gap",level:"warn",message:"Lookup diagnostic evidence could not be retained",userId:scope.userId,instanceId:scope.instanceId,traceId:scope.taskId}).catch(()=>undefined);
  return false;
 }
}
export async function createDiagnosticManifest(env: DiagnosticEnv, scope: DiagnosticScope, manifest: Record<string,unknown>, job:unknown): Promise<CapturePolicy> {
 const c=await captureSettings(env,scope.instanceId,scope.userId), now=Date.now();
 const encoded=JSON.stringify(sanitizeMetadata({...manifest,capturePolicy:{enabledAtStart:c.enabled,generation:c.generation,acceptedDisclosure:c.acceptedDisclosure,disclosure:CAPTURE_DISCLOSURE,limits:L}}));if(bytes(encoded)>8192)throw new Error("Diagnostic manifest too large");
 await env.DB.prepare(`INSERT OR IGNORE INTO web_extract_diagnostics(task_id,instance_id,user_id,created_at,payload_until,metadata_until,capture_enabled,generation,manifest) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)`)
 .bind(scope.taskId,scope.instanceId,scope.userId,now,now+L.payloadDays*86400000,now+L.metadataDays*86400000,c.enabled?1:0,c.generation,encoded).run();
 await recordDiagnosticStep(env,scope,{key:"request",kind:"request.accepted",metadata:{requestBytes:bytes(JSON.stringify(job)),requestDigest:await digest(JSON.stringify(job))},payloads:{job}});
 return {enabled:c.enabled,generation:c.generation};
}
export async function purgeDiagnosticArtifacts(env: DiagnosticEnv, scope: DiagnosticScope) {
 // The fence is changed before DELETE in one transaction; a writer can neither race into nor recreate a purged task.
 await env.DB.batch([
  env.DB.prepare("UPDATE web_extract_diagnostics SET purged=1 WHERE task_id=?1 AND instance_id=?2 AND user_id=?3").bind(scope.taskId,scope.instanceId,scope.userId),
  env.DB.prepare("DELETE FROM web_extract_diagnostic_artifacts WHERE task_id IN (SELECT task_id FROM web_extract_diagnostics WHERE task_id=?1 AND instance_id=?2 AND user_id=?3 AND purged=1)").bind(scope.taskId,scope.instanceId,scope.userId)
 ]);
}
export async function sweepDiagnosticArtifacts(env: DiagnosticEnv, now=Date.now()) {
 await env.DB.batch([
  env.DB.prepare("DELETE FROM web_extract_diagnostic_artifacts WHERE task_id IN (SELECT task_id FROM web_extract_diagnostics WHERE payload_until<=?1)").bind(now),
  env.DB.prepare("DELETE FROM web_extract_diagnostics WHERE metadata_until<=?1").bind(now)
 ]);
}
