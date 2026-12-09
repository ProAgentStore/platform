import type { Context, Hono } from "hono";
import { HttpError, requireUser } from "../lib/auth.js";
import { requireOwnedInstance } from "./instances-runtime.js";
import type { Env } from "../types.js";
import { CAPTURE_DISCLOSURE } from "../lib/web-extract/diagnostic-contract.js";
import { captureSettings, setCaptureSettings, purgeDiagnosticArtifacts } from "../lib/web-extract/diagnostic-store.js";
import { diagnosticSummary, readDiagnosticArtifact, readDiagnosticSteps } from "../lib/web-extract/diagnostic-read.js";

/** These owner routes are deliberately outside the app-grant allowlist. */
export function registerWebExtractDiagnosticRoutes(router:Hono<{Bindings:Env}>){
 const owner=async(c:Context<{Bindings:Env}>)=>{const {uid}=await requireUser(c),instanceId=c.req.param("instanceId")??"";await requireOwnedInstance(c.env,instanceId,uid);return {userId:uid,instanceId,taskId:c.req.param("taskId")??""};};
 router.get("/:instanceId/web-extract-capture",async c=>{const s=await owner(c);return c.json(await captureSettings(c.env,s.instanceId,s.userId),200,{"Cache-Control":"no-store"});});
 router.put("/:instanceId/web-extract-capture",async c=>{
  const s=await owner(c),body=await c.req.json().catch(()=>null);
  if(!body||typeof body.enabled!=="boolean"||Object.keys(body).some(k=>!["enabled","accept"].includes(k)))throw new HttpError(400,"enabled boolean is required");
  if(body.enabled&&body.accept!==CAPTURE_DISCLOSURE)throw new HttpError(400,`Enablement requires accept: ${CAPTURE_DISCLOSURE}`);
  return c.json(await setCaptureSettings(c.env,s.instanceId,s.userId,body.enabled));
 });
 router.get("/:instanceId/web-extract-diagnostics/:taskId",async c=>{const s=await owner(c);return c.json(await readDiagnosticSteps(c.env,s,c.req.query("cursor"),Number(c.req.query("limit")??25)),200,{"Cache-Control":"no-store"});});
 router.get("/:instanceId/web-extract-diagnostics/:taskId/artifacts/:digest",async c=>{const s=await owner(c);return c.json(await readDiagnosticArtifact(c.env,s,c.req.param("digest"),Number(c.req.query("offset")??0)),200,{"Cache-Control":"no-store"});});
 router.delete("/:instanceId/web-extract-diagnostics/:taskId/artifacts",async c=>{const s=await owner(c);await diagnosticSummary(c.env,s);await purgeDiagnosticArtifacts(c.env,s);return c.json({taskId:s.taskId,purged:true});});
}
