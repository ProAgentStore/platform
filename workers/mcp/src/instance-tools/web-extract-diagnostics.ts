import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { authRequired, authedCall, jsonText, text } from "../http.js";
import { audit, dryRun, requireConfirmation, requirePermission } from "../safety.js";
import { fitFetchedPage } from "../wire-budget.js";
import type { InstanceToolsCtx } from "./shared.js";
const disclosure="web_extract_diagnostics_v1";
/** Owner diagnostics, not an expansion of a connected app's outcome-only grant. */
export function registerWebExtractDiagnosticTools(server:McpServer,ctx:InstanceToolsCtx){
 const {tokenFor,safetyFor,env}=ctx;
 const address={token:z.string().optional(),instance_id:z.string()};
 const subject={...address,task_id:z.string()};
 const path=(instance:string)=>`/v1/instances/${encodeURIComponent(instance)}`;
 server.tool("get_web_extract_capture","Read owner-controlled diagnostic capture policy/disclosure. Default off. Metadata remains available without payload capture. No runtime or AI call.",address,async({token,instance_id})=>{
  const session=tokenFor(token);if(!session)return authRequired();
  const denied=await requirePermission(safetyFor(token),"read","get_web_extract_capture",{instance_id});if(denied)return denied;
  return jsonText(await authedCall(`${path(instance_id)}/web-extract-capture`,session,{},env));
 });
 server.tool("set_web_extract_capture","Enable or disable optional private lookup payload capture. Read get_web_extract_capture first and preview. Enabling needs owner acceptance web_extract_diagnostics_v1; applies to new tasks. Disabling revokes further active-run capture. Starts no task. Capture may include personal/copyrighted text; 7-day, 2MiB/task, 20MiB/account caps; redaction can prevent exact replay.",{...address,enabled:z.boolean(),accept:z.literal(disclosure).optional(),dry_run:z.boolean().optional()},async({token,instance_id,enabled,accept,dry_run})=>{
  const session=tokenFor(token);if(!session)return authRequired();const input={instance_id,enabled};
  const denied=await requirePermission(safetyFor(token),"write","set_web_extract_capture",input);if(denied)return denied;
  if(dry_run)return dryRun(safetyFor(token),"set_web_extract_capture","change private lookup diagnostic capture",input,{enabled,disclosure});
  const result=await authedCall(`${path(instance_id)}/web-extract-capture`,session,{method:"PUT",body:JSON.stringify({enabled,...(accept?{accept}:{})})},env);
  await audit(safetyFor(token),{tool:"set_web_extract_capture",action:result&&typeof result==="object"&&"error" in result?"failed":"completed",input,result});return jsonText(result);
 });
 server.tool("web_extract_diagnostics","Read a lookup's immutable manifest, ordered observable steps, capture/retention/gap coverage and linked actual model/usage. Legacy missing evidence stays not_recorded. Owner-only; no payloads in this read, no browser/model replay.",{...subject,cursor:z.string().optional(),limit:z.coerce.number().int().min(1).max(25).optional()},async({token,instance_id,task_id,cursor,limit})=>{
  const session=tokenFor(token);if(!session)return authRequired();const denied=await requirePermission(safetyFor(token),"read","web_extract_diagnostics",{instance_id,task_id});if(denied)return denied;
  return text(await fitFetchedPage({limit:limit??25,key:"steps",fetch:n=>{const qs=new URLSearchParams({limit:String(n)});if(cursor)qs.set("cursor",cursor);return authedCall(`${path(instance_id)}/web-extract-diagnostics/${encodeURIComponent(task_id)}?${qs}`,session,{},env);}}));
 });
 server.tool("web_extract_artifact","Read one separately authorized sanitized diagnostic artifact in bounded chunks. Use digest from web_extract_diagnostics and nextOffset until hasMore is false. Disabled, expired, purged, redacted and missing capture are explicit. This cannot recover uncaptured raw content or hidden reasoning.",{...subject,digest:z.string().regex(/^[a-f0-9]{64}$/),offset:z.coerce.number().int().min(0).optional()},async({token,instance_id,task_id,digest,offset})=>{
  const session=tokenFor(token);if(!session)return authRequired();const denied=await requirePermission(safetyFor(token),"read","web_extract_artifact",{instance_id,task_id,digest});if(denied)return denied;
  return jsonText(await authedCall(`${path(instance_id)}/web-extract-diagnostics/${encodeURIComponent(task_id)}/artifacts/${digest}?offset=${offset??0}`,session,{},env));
 });
 server.tool("purge_web_extract_capture","Delete a task's retained diagnostic payloads and prevent any active writer recreating them. Keeps bounded tombstone metadata; cannot be undone. Does not stop or retry its lookup. Preview first.",{...subject,dry_run:z.boolean().optional(),confirm:z.string().optional()},async({token,instance_id,task_id,dry_run,confirm})=>{
  const session=tokenFor(token);if(!session)return authRequired();const input={instance_id,task_id};
  const denied=await requirePermission(safetyFor(token),"destructive","purge_web_extract_capture",input);if(denied)return denied;
  if(dry_run)return dryRun(safetyFor(token),"purge_web_extract_capture","purge private lookup diagnostic payloads",input,{});
  const missing=await requireConfirmation(safetyFor(token),"purge_web_extract_capture",confirm,"purge_web_extract_capture",input);if(missing)return missing;
  const result=await authedCall(`${path(instance_id)}/web-extract-diagnostics/${encodeURIComponent(task_id)}/artifacts`,session,{method:"DELETE"},env);
  await audit(safetyFor(token),{tool:"purge_web_extract_capture",action:result&&typeof result==="object"&&"error" in result?"failed":"completed",input,result});return jsonText(result);
 });
}
