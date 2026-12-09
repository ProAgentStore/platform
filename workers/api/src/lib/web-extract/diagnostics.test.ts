import { beforeEach, afterEach, describe, it, expect } from "vitest";
import { realSchemaD1, type RealSchemaD1 } from "../d1-sqlite.js";
import { captureArtifact, captureSettings, createDiagnosticManifest, recordDiagnosticStep, purgeDiagnosticArtifacts, setCaptureSettings, sweepDiagnosticArtifacts } from "./diagnostic-store.js";
import { readDiagnosticSteps, readDiagnosticArtifact, diagnosticSummary, diagnosticEnvelopeBytes } from "./diagnostic-read.js";
import { DIAGNOSTIC_LIMITS as L, sanitizePayload, digest, diagnosticAttribution, diagnosticNames } from "./diagnostic-contract.js";
import { diagnosticModelObserver } from "./diagnostic-observer.js";
import type { Env } from "../../types.js";
import { readActionLog } from "../task-action-log.js";
let d1:RealSchemaD1,env:Env;
const s={userId:"u",instanceId:"i",taskId:"task_test"};
beforeEach(()=>{
 d1=realSchemaD1();env={DB:d1.DB} as unknown as Env;
 d1.exec(`INSERT INTO users(id,github_login) VALUES('u','u'),('other','other'); INSERT INTO agents(id,owner_id,slug,name,config) VALUES('a','u','a','A','{}'); INSERT INTO agent_instances(id,agent_id,user_id,status,config) VALUES('i','a','u','active','{}'),('i2','a','u','active','{}');
 INSERT INTO instance_runtime_tasks(id,instance_id,user_id,type,status,payload,created_at,updated_at) VALUES('task_test','i','u','web.extract','running','{}',datetime('now'),datetime('now'));`);
});
afterEach(()=>d1.close());
const make=async(enabled=false)=>{if(enabled)await setCaptureSettings(env,"i","u",true);return createDiagnosticManifest(env,s,{version:1,platformPromptDigest:await digest("prompt"),budgets:{maxTokens:300000}}, {instruction:"Synthetic original",schema:{type:"object"}});};

describe("private lookup diagnostics (#1773)",()=>{
 it("marks bounded capability and tool-key inventories with counts and visible label cuts",async()=>{
  const names=["long".repeat(40),...Array.from({length:44},(_,n)=>`capability_${n}`)];
  const inventory=diagnosticNames(names);expect(inventory).toMatchObject({total:45,shown:40,omitted:5,clipped:1,truncated:true});expect(inventory.values[0]).toContain("[cut: showing the first 100 of 160 characters]");
  await createDiagnosticManifest(env,s,{runnerCapabilities:inventory},{});
  await diagnosticModelObserver(env,s,1)({phase:"completed",callId:"synthetic",at:Date.now(),provider:"synthetic",model:"synthetic",toolCalls:[{name:"unknown",arguments:Object.fromEntries(names.map(k=>[k,true]))}]});
  const read=await readDiagnosticSteps(env,s);expect(read.manifest).toMatchObject({runnerCapabilities:{total:45,omitted:5,clipped:1}});
  expect(read.steps.find(x=>x.kind==="model.completed")?.metadata).toMatchObject({tools:[{argumentKeys:{total:45,shown:40,omitted:5,clipped:1}}]});
  expect(JSON.stringify(read.steps)).toContain("[cut: showing the first 60 of 160 characters]");
 });
 it("refuses oversized metadata containers with explicit evidence counts rather than silent prefixes",async()=>{
  await make();await recordDiagnosticStep(env,s,{key:"bounded",kind:"snapshot.acquired",metadata:{array:Array.from({length:101},(_,n)=>n),object:Object.fromEntries(Array.from({length:102},(_,n)=>[`k${n}`,n]))}});
  const read=await readDiagnosticSteps(env,s);expect(read.steps.find(x=>x.key==="bounded")?.metadata).toEqual({array:{state:"over_item_limit",kind:"array",total:101,limit:100,retained:0},object:{state:"over_item_limit",kind:"object",total:102,limit:100,retained:0}});
 });
 it("defaults off, preserves manifest/hash/measurements, and projects steps once without payload bodies",async()=>{
  expect(await captureSettings(env,"i","u")).toMatchObject({enabled:false,generation:0});await make();
  await recordDiagnosticStep(env,s,{key:"same",kind:"action.completed",metadata:{code:"ok"},payloads:{page:"Synthetic words"}});
  await recordDiagnosticStep(env,s,{key:"same",kind:"action.completed",metadata:{code:"ok"},payloads:{page:"Synthetic words"}});
  const r=await readDiagnosticSteps(env,s);expect(r.count).toBe(2);expect(r.coverage.state).toBe("capture_disabled");
  expect(r.manifest).toMatchObject({budgets:{maxTokens:300000},platformPromptDigest:await digest("prompt"),capturePolicy:{enabledAtStart:false,generation:0,acceptedDisclosure:null,disclosure:"web_extract_diagnostics_v1",limits:L}});
  expect(r.steps[1].artifacts[0]).toMatchObject({state:"capture_disabled"});
  expect(JSON.stringify(r)).not.toContain("Synthetic original");
  expect((await readActionLog(env,{...s}))).toMatchObject({total:2});
 });
 it("retains original sanitized input independently of later source changes, dedupes bytes and pages artifact text",async()=>{
  await make(true);const raw={text:"synthetic words ".repeat(1000),password:"never retain",url:"https://user:pass@example.test/page?token=private#secret"};
  const a=await captureArtifact(env,s,"snapshot",raw),b=await captureArtifact(env,s,"snapshot",raw);expect(a.digest).toBe(b.digest);expect(a.state).toBe("redacted");
  expect(d1.sqlite.prepare("SELECT count(*) AS n FROM web_extract_diagnostic_artifacts WHERE digest=?").get(a.digest!)).toMatchObject({n:1});
  let text="",off=0;for(;;){const part=await readDiagnosticArtifact(env,s,a.digest!,off);text+=part.content;if(!part.hasMore)break;off=part.nextOffset!;}
  expect(text).not.toContain("never retain");expect(text).not.toContain("user:pass");expect(text).not.toContain("token=private");expect(JSON.parse(text)).toMatchObject({url:"https://example.test/page"});
  const steps=await readDiagnosticSteps(env,s);const job=steps.steps[0].artifacts[0];expect((await readDiagnosticArtifact(env,s,job.digest as string)).content).toContain("Synthetic original");
 });
 it("enablement only affects future tasks; disable/re-enable revokes active generations; purge fences concurrent writes",async()=>{
  await make();await setCaptureSettings(env,"i","u",true);expect((await captureArtifact(env,s,"late",{})).state).toBe("capture_disabled");
  const next={...s,taskId:"task_next"};await createDiagnosticManifest(env,next,{},{});expect((await captureArtifact(env,next,"one",{value:"one"})).state).toBe("retained");
  await setCaptureSettings(env,"i","u",false);await setCaptureSettings(env,"i","u",true);expect((await captureArtifact(env,next,"two",{value:"two"})).state).toBe("revoked");
  await purgeDiagnosticArtifacts(env,next);
  await Promise.all([captureArtifact(env,next,"racing",{value:"racing"}),purgeDiagnosticArtifacts(env,next)]);
  expect(d1.sqlite.prepare("SELECT count(*) AS n FROM web_extract_diagnostic_artifacts WHERE task_id='task_next'").get()).toMatchObject({n:0});
  expect((await captureArtifact(env,next,"later",{})).state).toBe("purged");
 });
 it("checks task/account quota atomically across concurrent inserts, and purge/expiry release it",async()=>{
  await make(true);const other={...s,taskId:"task_other",instanceId:"i2"};await setCaptureSettings(env,"i2","u",true);await createDiagnosticManifest(env,other,{},{});
  // Model the already-reserved standing byte count; the actual capture inserts and quota predicate execute in real SQLite.
  const existing=(d1.sqlite.prepare("SELECT SUM(bytes) AS n FROM web_extract_diagnostic_artifacts").get() as {n:number}).n;
  d1.exec(`INSERT INTO web_extract_diagnostic_artifacts(task_id,digest,bytes,original_bytes,sanitized,body) VALUES('task_test','quota',${L.accountBytes-existing-50},${L.accountBytes-existing-50},0,'{}')`);
  const results=await Promise.all([captureArtifact(env,other,"a",{value:"synthetic one"}),captureArtifact(env,other,"b",{value:"synthetic second"}),captureArtifact(env,other,"c",{value:"synthetic third"})]);
  expect(results.some(r=>r.state==="over_cap")).toBe(true);
  const sum=d1.sqlite.prepare("SELECT SUM(bytes) AS n FROM web_extract_diagnostic_artifacts").get() as {n:number};expect(sum.n).toBeLessThanOrEqual(L.accountBytes);
  await purgeDiagnosticArtifacts(env,s);expect((await captureArtifact(env,other,"released",{value:"free"})).state).toBe("retained");
  d1.exec("UPDATE web_extract_diagnostics SET payload_until=0 WHERE task_id='task_other'");await sweepDiagnosticArtifacts(env);expect(d1.sqlite.prepare("SELECT count(*) AS n FROM web_extract_diagnostic_artifacts").get()).toMatchObject({n:0});
  expect((await readDiagnosticArtifact(env,other,results[0].digest??"a".repeat(64))).state).toBe("expired");
 });
 it("separates owner/instance/task identity, legacy coverage and expired metadata",async()=>{
  expect((await diagnosticSummary(env,s)).coverage.state).toBe("not_recorded");await make(true);
  await expect(readDiagnosticSteps(env,{...s,userId:"other"})).rejects.toThrow("not found");
  await expect(readDiagnosticSteps(env,{...s,instanceId:"i2"})).rejects.toThrow("not found");
  await expect(readDiagnosticArtifact(env,{...s,instanceId:"i2"},"a".repeat(64))).rejects.toThrow("not found");
  d1.exec("UPDATE web_extract_diagnostics SET metadata_until=0");expect((await readDiagnosticSteps(env,s)).steps).toEqual([]);await sweepDiagnosticArtifacts(env);expect((await diagnosticSummary(env,s)).coverage.state).toBe("not_recorded");
 });
 it("uses append-stable task-bound cursors while new steps arrive",async()=>{
  await make();for(let n=0;n<6;n++)await recordDiagnosticStep(env,s,{key:`e${n}`,kind:"snapshot.acquired",metadata:{step:n}});
  const first=await readDiagnosticSteps(env,s,undefined,2);await recordDiagnosticStep(env,s,{key:"new",kind:"task.finished"});
  let cursor=first.nextCursor!,ids=first.steps.map(x=>x.seq);for(;;){const p=await readDiagnosticSteps(env,s,cursor,2);ids.push(...p.steps.map(x=>x.seq));if(!p.hasMore)break;cursor=p.nextCursor!;}
  expect(ids).toHaveLength(8);expect(new Set(ids).size).toBe(8);
  await expect(readDiagnosticSteps(env,s,btoa(JSON.stringify({taskId:"other",after:0})))).rejects.toThrow("Invalid");
 });
 it("bounds excessive payloads/depth and marks redaction non-replayable",async()=>{
  await make(true);expect((await captureArtifact(env,s,"large","words ".repeat(L.taskBytes))).state).toBe("over_cap");
  let nested:unknown={password:"hidden"};for(let n=0;n<20;n++)nested={nested};expect(JSON.stringify(sanitizePayload(nested))).not.toContain("hidden");
 });
 it("FK cascades erase diagnostics and artifacts with an instance",async()=>{
  await make(true);d1.exec("DELETE FROM instance_runtime_task_events WHERE instance_id='i'; DELETE FROM instance_runtime_tasks WHERE instance_id='i'; DELETE FROM agent_instances WHERE id='i'");
  expect(d1.sqlite.prepare("SELECT count(*) AS n FROM web_extract_diagnostics").get()).toMatchObject({n:0});expect(d1.sqlite.prepare("SELECT count(*) AS n FROM web_extract_diagnostic_artifacts").get()).toMatchObject({n:0});
 });
 it("marks diagnostic-write gaps while leaving canonical task execution independent",async()=>{
  await make();const DB=new Proxy(d1.DB,{get(target,key){if(key==="prepare")return (sql:string)=>{if(sql.startsWith("INSERT OR IGNORE INTO web_extract_diagnostic_steps"))throw new Error("Synthetic evidence write outage");return target.prepare(sql);};const v=Reflect.get(target,key);return typeof v==="function"?v.bind(target):v;}});
  expect(await recordDiagnosticStep({DB},s,{key:"failed-write",kind:"action.completed"})).toBe(false);
  expect((await diagnosticSummary(env,s)).coverage.recordingGap).toBe(true);
 });

 it("budgets the full duplicated MCP envelope and walks every usage row together with append-stable steps",async()=>{
  await make();
  for(let n=0;n<30;n++)d1.sqlite.prepare("INSERT INTO web_extract_diagnostic_steps(task_id,event_key,at,kind,metadata,artifacts) VALUES(?,?,?,?,?,?)").run(s.taskId,`large${n}`,Date.now(),"snapshot.acquired",JSON.stringify({measured:"quoted \" value ".repeat(500)}),JSON.stringify([{kind:"snapshot",state:"capture_disabled",notReplayable:true,originalBytes:40000,format:"json",parseStatus:"valid_json"}]));
  for(let n=0;n<123;n++)d1.sqlite.prepare("INSERT INTO ai_usage(id,user_id,instance_id,trace_id,provider,model,kind,input_tokens,output_tokens,cost_micros) VALUES(?,'u','i','task_test','synthetic','synthetic','chat',1,2,3)").run(`usage-${n}`);
  let cursor: string|undefined, seqs:number[]=[],usageIds:string[]=[];
  for(let page=0;page<100;page++){
   const r=await readDiagnosticSteps(env,s,cursor,25);expect(diagnosticEnvelopeBytes(r)).toBeLessThanOrEqual(48000);expect(r.usage.total).toBe(123);
   seqs.push(...r.steps.map(x=>x.seq));usageIds.push(...r.usage.rows.map(x=>x.id));if(!r.hasMore)break;cursor=r.nextCursor!;
   if(page===0)await recordDiagnosticStep(env,s,{key:"appended",kind:"task.finished"});
  }
  expect(seqs).toHaveLength(32);expect(new Set(seqs).size).toBe(32);expect(usageIds).toHaveLength(123);expect(new Set(usageIds).size).toBe(123);
 });
 it("reclaims expired account quota in the same capture transaction without waiting for cron",async()=>{
  await make(true);d1.exec(`INSERT INTO web_extract_diagnostic_artifacts(task_id,digest,bytes,original_bytes,sanitized,body) VALUES('task_test','expired',${L.accountBytes},${L.accountBytes},0,'{}'); UPDATE web_extract_diagnostics SET payload_until=0 WHERE task_id='task_test'`);
  const next={...s,taskId:"fresh"};await createDiagnosticManifest(env,next,{},{});
  expect((await captureArtifact(env,next,"snapshot",{synthetic:"fresh"})).state).toBe("retained");expect(d1.sqlite.prepare("SELECT count(*) AS n FROM web_extract_diagnostic_artifacts WHERE task_id='task_test'").get()).toMatchObject({n:0});
 });

 it("keeps authenticated attribution separate from strictly UUID-shaped optional correlation hints",()=>{
  const id="a66f513c-a817-4b31-8abc-123456789012";
  expect(diagnosticAttribution({app:"fas:chordbook",grantId:"grant123",requestId:id,attemptId:"arbitrary-prose-or-token"})).toEqual({app:"fas:chordbook",grantId:"grant123",correlationHints:{requestId:id}});
  expect(diagnosticAttribution({app:"fas:chordbook",requestId:"not-a-uuid"})).toMatchObject({correlationHints:{}});
 });

 it("a repeated identical enable is idempotent and does not revoke the active task's frozen policy",async()=>{
  await make(true);const before=await captureSettings(env,"i","u");await setCaptureSettings(env,"i","u",true);const after=await captureSettings(env,"i","u");
  expect(after.generation).toBe(before.generation);expect((await captureArtifact(env,s,"continued",{synthetic:"continued"})).state).toBe("retained");
 });

 it("an obsolete disclosure cannot silently enable a changed capture policy",async()=>{
  await make(true);d1.exec("UPDATE web_extract_capture_config SET disclosure='obsolete_disclosure'");
  expect((await captureSettings(env,"i","u")).enabled).toBe(false);expect((await captureArtifact(env,s,"revision",{synthetic:true})).state).toBe("revoked");
 });

 it("retains accepted disclosure/limits independently of later mutable owner configuration",async()=>{
  await make(true);const before=await diagnosticSummary(env,s);await setCaptureSettings(env,"i","u",false);
  const after=await diagnosticSummary(env,s);expect(after.manifest).toEqual(before.manifest);
  expect(after.manifest).toMatchObject({capturePolicy:{enabledAtStart:true,acceptedDisclosure:"web_extract_diagnostics_v1",disclosure:"web_extract_diagnostics_v1",limits:L}});
 });

 it("projects failed terminal outcomes as failed actions rather than marking task.finished successful",async()=>{
  await make();await recordDiagnosticStep(env,s,{key:"terminal-failed",kind:"task.finished",metadata:{status:"failed",code:"budget_time"}});
  const log=await readActionLog(env,s);expect(log).toMatchObject({entries:expect.arrayContaining([expect.objectContaining({actionType:"task.finished",summary:"Web lookup failed",status:"error"})])});
 });

});
