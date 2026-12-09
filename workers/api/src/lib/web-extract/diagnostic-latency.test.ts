import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "../d1-sqlite.js";
import { readActionLog } from "../task-action-log.js";
import { createDiagnosticManifest, recordDiagnosticStep, setCaptureSettings, purgeDiagnosticArtifacts } from "./diagnostic-store.js";
import { readDiagnosticSteps } from "./diagnostic-read.js";
import type { Env } from "../../types.js";

let db: RealSchemaD1, env: Env;
const scope = { taskId: "task", instanceId: "instance", userId: "owner" };
beforeEach(async () => {
 db = realSchemaD1(); seedTenant(db, { userId: "owner", instanceIds: ["instance"] });
 env = { DB: db.DB } as unknown as Env;
 db.exec("INSERT INTO instance_runtime_tasks(id,instance_id,user_id,type,status,payload,created_at,updated_at) VALUES('task','instance','owner','web.extract','running','{}',datetime('now'),datetime('now')); INSERT INTO web_extract_runs(id,instance_id,user_id,status,created_at,updated_at) VALUES('task','instance','owner','running',datetime('now'),datetime('now'))");
});
afterEach(() => db.close());

/** Count transport operations while every statement still executes against the migrated SQLite schema. */
function measuredDatabase(failBatch=false) {
 let calls = 0;
 const raw = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
 const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
  const wrapped = new Proxy(statement, { get(target, property) {
   if (property === "bind") return (...args: unknown[]) => wrap(target.bind(...args));
   const member = Reflect.get(target, property);
   if (typeof member !== "function") return member;
   return (...args: unknown[]) => { calls++; return member.apply(target, args); };
  } });
  raw.set(wrapped, statement); return wrapped;
 };
 const DB = new Proxy(db.DB, { get(target, property) {
  if (property === "prepare") return (sql: string) => wrap(target.prepare(sql));
  if (property === "batch") return async (statements: D1PreparedStatement[]) => {
   calls++; db.sqlite.exec("BEGIN");
   try {
    if(failBatch){if(statements[0])await target.batch([raw.get(statements[0])??statements[0]]);throw new Error("Synthetic journal outage");}
    const result = await target.batch(statements.map(s => raw.get(s) ?? s)); db.sqlite.exec("COMMIT"); return result;
   }
   catch (error) { db.sqlite.exec("ROLLBACK"); throw error; }
  };
  const member = Reflect.get(target, property); return typeof member === "function" ? member.bind(target) : member;
 } });
 return { env: { DB } as unknown as Env, calls: () => calls };
}
async function actions(){const log=await readActionLog(env,scope);if("error" in log)throw new Error(log.error);return log.entries;}

describe("lookup diagnostic transport cost (#1773)", () => {
 it.each([false, true])("keeps metadata/action/checkpoint durable with at most two round trips (payload=%s)", async payload => {
  await createDiagnosticManifest(env, scope, {}, {});
  const measured = measuredDatabase();
  await recordDiagnosticStep(measured.env, scope, { key: "step", kind: "snapshot.acquired", metadata: { step: 2 }, ...(payload ? { payloads: { page: { text: "Synthetic private page" }, receipt: { text: "Synthetic receipt" } } } : {}) }, { visited: ["https://example.com/page"], steps: 2 });
  // This is a latency bound: with a synthetic 100ms D1 RTT, default-off observation costs at most 200ms.
  expect(measured.calls()).toBeLessThanOrEqual(payload ? 2 : 1);
  expect(db.sqlite.prepare("SELECT steps,visited FROM web_extract_runs WHERE id='task'").get()).toEqual({ steps: 2, visited: '["https://example.com/page"]' });
  const read = await readDiagnosticSteps(env, scope);
  expect(read.steps.find(s => s.key === "step")).toMatchObject({ kind: "snapshot.acquired", metadata: { step: 2 } });
  expect((await actions()).filter(e => e.actionType === "snapshot.acquired")).toHaveLength(1);
  expect(JSON.stringify(read)).not.toContain("Synthetic private page");
  if (payload) expect(read.steps.find(s => s.key === "step")?.artifacts).toEqual(expect.arrayContaining([expect.objectContaining({ state: "capture_disabled", notReplayable: true })]));
 });

 it("keeps replay checkpoints monotonic and never updates another owner", async () => {
  await createDiagnosticManifest(env, scope, {}, {});
  const input = { key: "step", kind: "action.completed" };
  await recordDiagnosticStep(env, scope, input, { visited: ["https://example.com/one", "https://example.com/two"], steps: 4 });
  await recordDiagnosticStep(env, scope, input, { visited: ["https://example.com/one"], steps: 2 });
  await recordDiagnosticStep(env, { ...scope, userId: "someone-else" }, { ...input, key: "wrong-owner" }, { visited: ["https://example.com/other"], steps: 99 });
  expect(db.sqlite.prepare("SELECT steps,visited FROM web_extract_runs WHERE id='task'").get()).toEqual({ steps: 4, visited: '["https://example.com/one","https://example.com/two"]' });
  expect((await readDiagnosticSteps(env, scope)).steps.filter(s => s.key === "step")).toHaveLength(1);
 });

 it("rolls back a failed journal transaction, marks the gap and independently retains crash progress",async()=>{
  await createDiagnosticManifest(env,scope,{},{});
  const measured=measuredDatabase(true);
  expect(await recordDiagnosticStep(measured.env,scope,{key:"failed",kind:"snapshot.acquired",payloads:{page:"Synthetic page"}},{steps:3,visited:["https://example.com/page"]})).toBe(false);
  expect(db.sqlite.prepare("SELECT status,steps,visited FROM web_extract_runs WHERE id='task'").get()).toEqual({status:"running",steps:3,visited:'["https://example.com/page"]'});
  expect((await readDiagnosticSteps(env,scope)).coverage.recordingGap).toBe(true);
  expect((await readDiagnosticSteps(env,scope)).steps.some(s=>s.key==="failed")).toBe(false);
  expect((await actions()).some(e=>e.actionType==="snapshot.acquired")).toBe(false);
 });

 it("keeps enabled, revoked, purged and expired artifact states truthful", async () => {
  await setCaptureSettings(env, "instance", "owner", true); await createDiagnosticManifest(env, scope, {}, {});
  const write = (key: string) => recordDiagnosticStep(env, scope, { key, kind: "snapshot.acquired", payloads: { page: { text: "Synthetic page" } } });
  await write("enabled"); await setCaptureSettings(env, "instance", "owner", false); await write("revoked");
  await purgeDiagnosticArtifacts(env, scope); await write("purged");
  const read = await readDiagnosticSteps(env, scope);
  // Read-time purge marks all old refs purged; the revoked-at-write observation remains in the stored journal.
  const stored = db.sqlite.prepare("SELECT event_key,artifacts FROM web_extract_diagnostic_steps WHERE event_key IN ('enabled','revoked','purged') ORDER BY seq").all() as {event_key:string;artifacts:string}[];
  expect(stored.map(r => [r.event_key, JSON.parse(r.artifacts)[0].state])).toEqual([["enabled", "retained"], ["revoked", "revoked"], ["purged", "purged"]]);
  expect(JSON.parse(stored[1].artifacts)[0]).toMatchObject({notReplayable:true,parseStatus:"not_captured"});
  expect(read.capture?.purged).toBe(true);
  db.exec("UPDATE web_extract_diagnostics SET purged=0,payload_until=0 WHERE task_id='task'"); await write("expired");
  const expired = db.sqlite.prepare("SELECT artifacts FROM web_extract_diagnostic_steps WHERE event_key='expired'").get() as {artifacts:string};
  expect(JSON.parse(expired.artifacts)[0]).toMatchObject({ state: "expired", notReplayable: true });
 });
});
