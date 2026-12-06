#!/usr/bin/env node
/**
 * check-mcp-parity.mjs — everything the console can reach should be reachable over MCP, and
 * until #610 nothing measured whether it was.
 *
 * ── Why this exists
 *
 * The console and the MCP server are two clients of ONE API. So every capability the console has
 * is structurally available to MCP, and where MCP falls short it is either a deliberate exclusion
 * or an accident — with no way to tell which. Three accidents were found in one week, all the
 * same shape (the console had it, MCP dropped it):
 *
 *   · `coding_session_capture` stripped `runnerConnected`/`alive`/`ready`/`authPrompt` (#593)
 *   · `instance_board` dropped `updatedAt`, which was on `BoardItemView` all along (#592)
 *   · `instance_board` dropped `reasoning` entirely (#574)
 *
 * and the one that produced this ticket: an owner watching a stuck agent could read the terminal
 * in the web UI while their assistant, over MCP, was told the session did not exist.
 *
 * Three in one week is an unguarded boundary, not bad luck.
 *
 * ── What it compares, and the risk that was named before it was written
 *
 * #610 recorded as INFERRED that console calls and MCP tool routes are statically comparable, and
 * asked for that to be reported rather than forced. It is comparable, with two caveats that were
 * found by measuring rather than by reasoning, and both are handled in `lib/api-calls.mjs`:
 *
 *   1. A nested template literal. `agent_trace` builds
 *      `` `/v1/instances/${id}/trace${qs ? `?${qs}` : ""}` `` and the first prototype reported it
 *      as MISSING, because a regex ends the string at the inner backtick. A false gap is the worst
 *      output this check can produce, so the literal reader tracks interpolation nesting.
 *   2. A path that is a variable. Seven MCP call sites pass one — `instance_runtime_status` picks
 *      `/runtime/status` or `/runtime` by argument, and the Drive/WorkDrive grant tools build the
 *      prefix from a lookup table. Unresolved, those alone accounted for 14 false gaps out of 103.
 *
 * What remains genuinely unmeasurable is counted and PRINTED rather than swallowed: a call whose
 * path is a member expression off a data table (`entry.flow.start`) is a capability this check
 * cannot see, and "0 gaps" over a tree where six calls were skipped is the empty-set-passes trap.
 *
 * ── The two inventories, which are NOT the same thing
 *
 * {@link EXCLUSIONS} is a DECISION: MCP will not have this, and here is why. `platform-docs/mcp.md`
 * is rendered from it (`--write`), so the published list and the enforced list cannot be two
 * hand-maintained copies — which is exactly how #585 and #602 happened.
 *
 * {@link KNOWN_GAPS} is a RATCHET: the console can do this and MCP cannot, nobody has decided that
 * is right, and it is recorded so a NEW one fails the build. The first run found 81 capabilities
 * with no MCP path — 10 of them deliberate, leaving 71 recorded here across 14 groups. That 71 is
 * the number #610 AC5 asked for and the reason this file is not simply a green check; the whole
 * inventory is on #613, and `--gaps` reprints it. Entries leave by being CLOSED — a gap that no
 * longer exists FAILS as dead config, the same rule `UNBACKED_CLAIMS`, `PINS` and
 * `KNOWN_DUPLICATES` all carry.
 *
 * Usage:
 *   node scripts/check-mcp-parity.mjs            # check
 *   node scripts/check-mcp-parity.mjs --write    # regenerate the doc's exclusion table
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractCalls, MCP_API_CALL_FUNCTIONS } from "./lib/api-calls.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DOC = join(ROOT, "platform-docs/mcp.md");
const BEGIN = "<!-- BEGIN generated: mcp-exclusions (scripts/check-mcp-parity.mjs --write) -->";
const END = "<!-- END generated: mcp-exclusions -->";

// ─────────────────────────────────────────────────────────────────────────────
// EXCLUSIONS — capabilities MCP deliberately does not have.
//
// `match` is a RegExp over the normalised "METHOD /path" key, or `null` for a row that is a
// STATEMENT about the surface rather than a rule about routes ("no shell tool"). The two are
// counted separately on purpose: a route rule is enforced and a statement is not, and a list that
// blurred them would report enforcement it does not perform.
//
// A route rule matching nothing FAILS. Dead config in a guard is how the guard stops being
// believed — and an exclusion that matches nothing usually means the console screen it was
// written for is gone.
// ─────────────────────────────────────────────────────────────────────────────
const EXCLUSIONS = [
	{
		label: "The Needs you nav badge count (#1640)",
		why: "A number for the console's nav badge, polled by the layout. The MCP `inbox` tool returns the same waiting set with `counts.total` and the per-kind counts beside the items, so a second tool for the bare number would add nothing.",
		match: /^GET \/v1\/inbox\/count$/,
	},
	{
		label: "Deciding or withdrawing an account approval (#1268)",
		why: "Approving or denying a change the account approval gate is holding is the OWNER's act, at the console or from the push link. An MCP tool for it would let the agent that asked for a change approve its own request with the owner's token, which is exactly what the gate exists to prevent; the API also refuses an approve or deny that arrives with MCP's client marker. MCP follows a held change with `approval_status` and changes the gate's settings with `set_approval_gate` (weakening an enabled gate is itself held).",
		match: /^POST \/v1\/approvals\/\{\}\/\{\}$/,
	},
	{
		label: "The fleet telemetry feed (#1259)",
		why: "A live chart feed for the console's Fleet page: every machine's points in one response, polled about every 30 seconds. MCP keeps the same data per machine and in an agent-sized shape (`list_runner_nodes` for the fleet's latest readings, `runner_resource_history` for one machine's series, paged to the wire budget); a 12,000-point multi-machine payload is not something to hand a model.",
		match: /^GET \/v1\/terminals\/resources$/,
	},
	{
		label: "The live takeover frame",
		why:
			"A live frame feed for the person driving an active takeover or exact-run Application Runner handoff in the console (#1100, #1105). Both ordinary and read-only reconciliation handoffs require the owner-authenticated opaque continuity id. This rule excludes only GET frame transport, never handoff creation, input, resume or end. MCP can inspect retained replay screenshots with `browser_run_screenshots` and `browser_run_screenshot`, and keeps the takeover's record and its moves (`browser_takeover_*`, `resume_instance_takeover`, `end_instance_takeover`).",
		match: /^GET \/v1\/instances\/\{\}\/(?:takeover\/\{\}\/frame|application-runs\/\{\}\/(?:reconciliation\/)?handoff\/frame)$/,
	},
	{
		label: "Approving a machine's device sign-in (`pags login --device`)",
		why:
			"Approving mints a full account session for another machine (#1157). That decision belongs to the person signed in on the console, looking at which machine asked and from where — never to an agent holding an MCP token, which could otherwise sign in any machine that showed it a code.",
		match: /^(GET|POST) \/v1\/auth\/device\/requests\/\{\}$/,
	},
	{
		label: "The credentials vault — site logins, passwords, PINs, recovery codes",
		why: "Secrets. Console → Knowledge → Credentials.",
		match: /^[A-Z]+ \/v1\/instances\/\{\}\/credentials/,
	},
	{
		label: "API-key **values**",
		why:
			"`keys_status` returns provider names only. There is no reveal tool and no route that returns a stored key, and no tool writes a provider key slot — a key sent through a tool call is a secret in a transcript. The two deliberate exceptions take a credential IN and never return it: `create_http_profile` / `rotate_http_profile_secret` (#1123) and `connect_discord_bot`, which Discord verifies before storing (#1132). Gmail refresh tokens are never revealable at all.",
		match: /^(PUT|DELETE) \/v1\/keys\/\{\}$/,
	},
	{
		label: "Credentials for an outbound MCP server",
		why:
			"Same rule as the vault, on the newer surface: the console stores the bearer or OAuth secret an instance uses to reach someone else's MCP server, and it is never read back or written over MCP. `list_instance_tools` reports whether a connection HAS one.",
		match: /^[A-Z]+ \/v1\/instances\/\{\}\/mcp\/credentials$/,
	},
	{
		label: "Browser sign-in and account-link redirects",
		why:
			"An OAuth start returns a URL for a human to open in a browser with cookies. A headless caller cannot complete one, so returning the URL would be an invitation to a dead end. Slack's \"Add to Slack\" start (#1217) is the same; over MCP the Slack bot connects with `connect_slack_bot` instead.",
		match: /^[A-Z]+ \/v1\/(?:auth\/[a-z]+\/link|slack\/oauth)\/start$/,
	},
	{
		label: "PAS remote sign-in requests (#1005)",
		why:
			"The request page exists to hand the OWNER to ProAppStore's own approval page in their own browser, where they sign in and consent. Giving its approval link to a model tool would invite an agent to drive another store's sign-in, which the design forbids; the request is relayed by the owner's machine with the `pags` CLI, not by an agent.",
		match: /^[A-Z]+ \/v1\/remote-auth\//,
	},
	{
		label: "Web Push subscription plumbing",
		why:
			"A push subscription is a browser object (a VAPID key and an endpoint minted by the user's own browser). There is nothing for a server-side caller to subscribe WITH.",
		match: /^[A-Z]+ \/v1\/push\//,
	},
	{
		label: "Permission writes on instance state",
		why:
			"`get_instance_state` is read-only for the permission block; toggles stay in the console. The one carve-out is `set_instance_model`, which writes the `model` field and nothing else.",
		match: null,
	},
	{
		label: "Stripe checkout and the customer portal",
		why: "Browser redirects — a redirect URL is useless to a headless caller. `billing_status` reads; nothing writes.",
		match: null,
	},
	{
		label: "Binary routes — voice-audio, R2 multipart upload parts, non-text files",
		why:
			"`read_instance_file` reads original private UTF-8 text with bounded downloads and hash-bound pages; it refuses binary files. Browser screenshots use an MCP image block. Voice streams, multipart byte parts and arbitrary binary-file downloads remain outside the text file reader.",
		match: null,
	},
	{
		label: "Arbitrary shell execution, or a generic API proxy",
		why:
			"No shell tool, no open proxy. `call_instance_tool` reaches only the connector tools an instance declares and its owner has left enabled.",
		match: null,
	},
	{
		label: "The MCP audit log over HTTP",
		why:
			"MCP already reads these events, through `mcp_audit_log`. `GET /v1/mcp-audit` (#704) is the console's path to the SAME KV, and its whole reason to exist is that it needs no MCP connection — when the MCP connection is what broke, a tool that wraps it answers nothing. A second tool over the same bytes would add a surface, not a capability.",
		match: /^GET \/v1\/mcp-audit$/,
	},
	{
		label: "Writing a supervisor's DIRECTION",
		why:
			"`PUT /v1/instances/:id/supervision/:sid/direction` is the only path that stamps `setBy: \"user\"`, and that is a security boundary rather than a detail of the URL: a direction is durable and reaches the supervisor's prompt on every later turn, so something able to write its own would turn one prompt injection — in a repo file, an issue body, a remote MCP resource — into a standing instruction. Provenance may only move agent → owner: the agent proposes through its own `set_direction` (recorded as `setBy: \"agent\"`, surfaced as `proposedDirection`) and the OWNER confirms by re-sending the text in the console. A tool here would be the injection path that route exists to close. `list_supervision` reads the direction and the proposal; nothing writes either.",
		match: null,
	},
	{
		label: "Under-message translation and durable system-message injection",
		why:
			"`translate` is an under-message UI gloss: it invokes AI and persists a cache solely to render translated transcript text. `system-message` is console-only status persistence, but its arbitrary content becomes durable `role:system` history forwarded into later model prompts. MCP exposes the translation configuration and reads cached glosses with messages, but exposes neither renderer-only work nor a prompt/provenance injection channel. #613 owner guidance (2026-09-20).",
		match: /^(POST \/v1\/instances\/\{\}\/(system-message|translate))$/,
	},
	{
		label: "User deletion",
		why: "Not modelled.",
		match: null,
	},
	{
		label: "Another user's data",
		why:
			"Every instance route is owner-scoped server-side. `list_errors` with `scope: \"all\"` is the only cross-user read and is admin-only.",
		match: null,
	},
	{
		label: "Secure input submission — owner-facing UI only (#906, #908)",
		why:
			"The console UI lets the owner submit secret values for agent requests. The agent requests secure input via `secure_input_request` MCP tool and reads status via `secure_input_status`. Only the console UI calls these endpoints to fetch and submit values.",
		match: /^(GET|POST) \/v1\/instances\/\{\}\/secure-inputs/,
	},
	{
		label: "Read-only application reconciliation browser handoff (#1013)",
		why:
			"This is an owner-authenticated, opaque-id browser handoff to the exact retained local page. MCP may report durable reconciliation state, but it cannot safely render or operate the owner\u2019s mobile sign-in/CAPTCHA surface; exposing it would turn a bounded human browser step into an agent-controlled input channel.",
		match: /^GET \/v1\/instances\/\{\}\/application-reconciliation-handoffs\/\{\}$/,
	},
	{
		label: "Permission-recovery decisions and continuation (#1009)",
		why:
			"The exact Permissions & Connections control is an explicit owner-facing consent decision. MCP may create a verified `get_console_link(permission_request_id)` handoff, but must not approve, deny, inspect a pending call's arguments, or resume it: an agent-controlled MCP client is not the owner standing at that control, and Ask retains its independent per-call board approval.",
		match: /^(GET|POST) \/v1\/instances\/\{\}\/permission-requests\//,
	},
];

// ─────────────────────────────────────────────────────────────────────────────
// KNOWN_GAPS — the console can do it, MCP cannot, and nobody has decided that is right.
//
// This is the first run's measurement, grouped by the console screen the capability belongs to.
// It is a ceiling, not a permission: adding a tool deletes an entry, and an entry that matches
// nothing fails. Each group carries the issue tracking it where one exists.
// ─────────────────────────────────────────────────────────────────────────────
const KNOWN_GAPS = [
	{
		label: "Read one collection record by id (#1602)",
		why: "The console's Data tab opens one job lead from a decision push's deep link (`?lead=<id>`) with a direct read. MCP reads records with `query_instance_records`, which filters on field values, not on the record id, so there is no read-one-by-id tool yet.",
		match: /^GET \/v1\/instances\/\{\}\/collections\/\{\}\/records\/\{\}$/,
	},
	{
		label: "Board lanes projection (#1698)",
		why: "The board's Lanes view reads the shared four-lane projection (`GET /v1/instances/:id/board/projection`: one card per resumable session or real application / scan attempt, plus accepted objectives with no session yet, each classified by one function). MCP's `instance_board` still reads the older board (columns and job-keyed cards), so an agent cannot yet read the lanes. Giving MCP the same read is the next cutover step; it adds a tool, which moves the pinned tool count and its docs, so it is its own change rather than part of the console view.",
		match: /^GET \/v1\/instances\/\{\}\/board\/projection$/,
	},
	{
		label: "Outside apps' grants on an instance (#1752)",
		why: "The console's Permissions & Connections lists the FreeAppStore apps allowed to run web.extract on an instance and revokes one. The grant itself is made by the owner on the consent screen, not by an agent; MCP has no tool to list or revoke one yet. File one when an agent needs it.",
		match: /^(GET|DELETE) \/v1\/instances\/\{\}\/app-grants(\/\{\})?$/,
	},
	{
		label: "Original Finder budget, scope and queue (#1616)",
		why: "Settings -> Agent sets the Finder's daily research budget and scope, and Activity -> History lists its queue. MCP has no tool for either yet (the routes landed in #1608 REST-only); file one when an agent needs to read or change them.",
		match: /^(GET \/v1\/instances\/\{\}\/original-finder|PUT \/v1\/instances\/\{\}\/original-finder\/settings)$/,
	},
];

// ─────────────────────────────────────────────────────────────────────────────
// Inventory
// ─────────────────────────────────────────────────────────────────────────────

/** Every non-test `.ts`/`.tsx` under `dir`. */
function sources(dir, out = []) {
	for (const entry of readdirSync(dir)) {
		const p = join(dir, entry);
		if (statSync(p).isDirectory()) sources(p, out);
		else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(p);
	}
	return out;
}

/** `METHOD /path` → the files that call it, plus the call sites that could not be read. */
function inventory(dir, fns) {
	const map = new Map();
	const unresolved = [];
	for (const file of sources(join(ROOT, dir))) {
		const short = file.slice(ROOT.length + 1);
		const { calls, unresolved: skipped } = extractCalls(readFileSync(file, "utf8"), fns);
		for (const c of calls) {
			const key = `${c.method} ${c.path}`;
			if (!map.has(key)) map.set(key, new Set());
			map.get(key).add(short);
		}
		for (const s of skipped) unresolved.push(`${short}: ${s}`);
	}
	return { map, unresolved };
}

const consoleSide = inventory("store/console/src", ["api", "useApi"]);
const mcpSide = inventory("workers/mcp/src", MCP_API_CALL_FUNCTIONS);

// G1/G3 — an extractor that stopped working must fail as a broken guard, not pass as a clean
// tree. Floors, not equalities: both surfaces grow, and only a COLLAPSE is a defect.
const problems = [];
if (consoleSide.map.size < 120) {
	problems.push(`only ${consoleSide.map.size} console capabilities found — the extractor has stopped measuring`);
}
if (mcpSide.map.size < 100) {
	problems.push(`only ${mcpSide.map.size} MCP routes found — the extractor has stopped measuring`);
}

const excluded = [];
const known = [];
const gaps = [];
const routeRules = EXCLUSIONS.filter((e) => e.match);
const hits = new Map();

for (const [key, files] of consoleSide.map) {
	if (mcpSide.map.has(key)) continue;
	const rule = routeRules.find((e) => e.match.test(key)) ?? KNOWN_GAPS.find((g) => g.match.test(key));
	if (!rule) {
		gaps.push({ key, files: [...files] });
		continue;
	}
	hits.set(rule, (hits.get(rule) ?? 0) + 1);
	(EXCLUSIONS.includes(rule) ? excluded : known).push({ key, files: [...files] });
}

// The shrink arm. An entry that matches nothing has been closed (or was never right), and must
// leave — otherwise both inventories rot into allowlists nobody reads.
for (const rule of [...routeRules, ...KNOWN_GAPS]) {
	if (!hits.has(rule)) {
		problems.push(
			`dead entry in ${EXCLUSIONS.includes(rule) ? "EXCLUSIONS" : "KNOWN_GAPS"}: ${rule.match} matches no gap. ` +
				"If the capability is now reachable over MCP, delete the entry in this commit.",
		);
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// The doc renders FROM the exclusion list (#610 AC4)
// ─────────────────────────────────────────────────────────────────────────────

function renderTable() {
	const rows = EXCLUSIONS.map(
		(e) => `| ${e.label} | ${e.why} | ${e.match ? "`check-mcp-parity.mjs`" : "—" } |`,
	);
	return [
		BEGIN,
		"",
		"<!-- Generated from EXCLUSIONS in scripts/check-mcp-parity.mjs. Do not edit by hand: the",
		"     check regenerates this block and fails when it drifts. -->",
		"",
		"| Not available via MCP | Why | Enforced by |",
		"|---|---|---|",
		...rows,
		"",
		"A row with no enforcer is a statement about the surface rather than a rule about routes —",
		"there is no console call for the check to compare it against. The rows that name the check",
		"are compared, every run, to what the console actually calls.",
		"",
		END,
	].join("\n");
}

const doc = readFileSync(DOC, "utf8");
const start = doc.indexOf(BEGIN);
const stop = doc.indexOf(END);
const rendered = renderTable();

if (process.argv.includes("--write")) {
	if (start === -1 || stop === -1) {
		console.error(`✗ ${DOC} has no generated block. Add the BEGIN/END markers first.`);
		process.exit(1);
	}
	writeFileSync(DOC, doc.slice(0, start) + rendered + doc.slice(stop + END.length));
	console.log(`✓ wrote the exclusion table into platform-docs/mcp.md (${EXCLUSIONS.length} rows)`);
	process.exit(0);
}

if (start === -1 || stop === -1) {
	problems.push("platform-docs/mcp.md has no generated exclusion block — the doc cannot render from the code.");
} else if (doc.slice(start, stop + END.length) !== rendered) {
	problems.push(
		"platform-docs/mcp.md's exclusion table does not match EXCLUSIONS. Run " +
			"`node scripts/check-mcp-parity.mjs --write`. The doc is generated so the published list " +
			"and the enforced list cannot be two hand-maintained copies (#585, #602).",
	);
}

// ─────────────────────────────────────────────────────────────────────────────
// Report — with the denominator, per ADR 0002
// ─────────────────────────────────────────────────────────────────────────────

const total = consoleSide.map.size;
const reachable = total - excluded.length - known.length - gaps.length;
const pct = (n) => (total === 0 ? "0.0" : ((n / total) * 100).toFixed(1));

console.log("MCP parity — what the console can reach vs what MCP can (#610)\n");
console.log(`  console capabilities : ${total}   (distinct METHOD + path, ${consoleSide.unresolved.length} call site(s) unreadable)`);
console.log(`  MCP routes           : ${mcpSide.map.size}   (${mcpSide.unresolved.length} call site(s) unreadable)`);
console.log(`  reachable over MCP   : ${reachable}/${total} (${pct(reachable)}%)`);
console.log(`  deliberately excluded: ${excluded.length} across ${routeRules.length} route rule(s) + ${EXCLUSIONS.length - routeRules.length} statement row(s)`);
console.log(`  known gaps (ratchet) : ${known.length} across ${KNOWN_GAPS.length} group(s)`);
console.log(`  UNLISTED gaps        : ${gaps.length}`);

// `--gaps` prints the ratchet's contents grouped by entry. The inventory is the record of what
// MCP cannot do, and a record only readable by reading a regex is a record nobody consults.
if (process.argv.includes("--gaps")) {
	console.log("\nRecorded gaps, by group:\n");
	for (const g of KNOWN_GAPS) {
		const rows = known.filter((k) => g.match.test(k.key)).map((k) => k.key).sort();
		console.log(`### ${rows.length} route(s)\n${g.why}\n`);
		for (const r of rows) console.log(`  ${r}`);
		console.log("");
	}
}

if (consoleSide.unresolved.length || mcpSide.unresolved.length) {
	console.log("\nNot measured — the path is a variable this check cannot resolve:");
	for (const u of [...consoleSide.unresolved, ...mcpSide.unresolved]) console.log(`  · ${u}`);
	console.log("  (counted rather than hidden: a percentage over a tree with skipped calls is not a coverage figure)");
}

if (gaps.length) {
	console.log(`\n✗ ${gaps.length} console capability(ies) have no MCP path and no entry:\n`);
	for (const g of gaps.sort((a, b) => a.key.localeCompare(b.key))) {
		console.log(`  ${g.key}   [${g.files.join(", ")}]`);
	}
	console.log(
		"\nEither add a tool that calls it, or record it: EXCLUSIONS if MCP should never have it" +
			"\n(the doc renders from that list), KNOWN_GAPS if it simply does not yet.",
	);
}

if (problems.length) {
	console.log(`\n✗ ${problems.length} problem(s) with the check's own inventory:\n`);
	for (const p of problems) console.log(`  · ${p}`);
}

if (gaps.length || problems.length) process.exit(1);

console.log(
	`\n✓ Parity holds: ${reachable} of ${total} console capabilities are reachable over MCP, ` +
		`${excluded.length} are deliberately excluded and ${known.length} are recorded gaps.\n` +
		"  The recorded gaps are a CEILING — a new one fails this check, and closing one deletes its entry.",
);
