/**
 * The machine-scoped root of a Windows Actions runner, its ACLs, and the proof they hold (#1272, epic #1113).
 *
 * ── The decision
 *
 * A service-managed Windows runner lives under `%ProgramData%\ProAgentStore\actions-runner\<scope>`, never under
 * `C:\Users\<user>`. The first design put it in the owner's profile, and the service (`NETWORK SERVICE`) then failed to start:
 * the runner checks that it can read EVERY directory above its own. The tempting repair — grant the service traverse rights
 * through the profile (#1271) — works and is wrong: it makes an account shared by many Windows services able to look into an
 * administrator's profile, for the benefit of a process that executes repository-controlled workflow code. So the profile is
 * never touched, and a path under one is refused outright ({@link assertMachineRoot}).
 *
 * ── The ACL (what {@link aclPlan} applies and {@link verifyAcl} demands)
 *
 *   • inheritance from `%ProgramData%` is REMOVED — nothing writable by `Users` or `Authenticated Users` leaks in;
 *   • SYSTEM and Administrators: full control, so recovery and uninstall never need an ownership dance;
 *   • the service identity: Modify on the runner root tree. The runner self-updates by creating sibling `bin.<version>` and
 *     `externals.<version>` folders IN the root, so a read-only root would break the first update; the root is dedicated to this
 *     one runner, so Modify across it is the boundary, not a leak;
 *   • nobody else. Any other principal on the root — Users, Everyone, the interactive owner — is a verification failure.
 *
 * Nothing here grants anything on a profile, a desktop, an SSH folder or a development checkout; the service is given no
 * reason to need them.
 *
 * ── Why verification is two checks
 *
 * {@link verifyAcl} reads the ACL back (`icacls`) and compares it to the policy: that catches a grant that did not take and one
 * that leaked. It cannot prove what the SERVICE can actually do, so {@link ensureWindowsRunnerRoot} also runs a probe AS the
 * service identity ({@link probeScript}, executed through a one-shot Scheduled Task by {@link scheduledTaskProbe}) that lists
 * the root, writes and deletes a file in `_work`, and confirms the owner's profile is NOT readable. Success is reported only if
 * both hold.
 *
 * Every system effect goes through the injected `exec`/`fs` so this is testable on any OS; it refuses to run off Windows.
 */
import { randomBytes } from "node:crypto";
import { win32 } from "node:path";

/** The built-in account the runner's `--runasservice` uses. Shared by services, so it gets this one root and nothing else. */
export const NETWORK_SERVICE = "NT AUTHORITY\\NETWORK SERVICE";

/** Well-known SIDs, used in GRANTS so a localised Windows (where the names differ) still resolves them. */
const SID = { system: "*S-1-5-18", administrators: "*S-1-5-32-544" } as const;

/** The subfolders the runner writes to. Created up front so the ACL is set before the first job, not discovered during it. */
export const RUNNER_SUBDIRS = ["_work", "_diag", "_temp", "_cache", "_logs"] as const;

export interface RunnerRootLayout {
	root: string;
	work: string;
	subdirs: string[];
}

/** `%ProgramData%\ProAgentStore\actions-runner\<folder>` — `folder` is the scope slug from `runnerDir` (`org` or `owner--repo`). */
/**
 * A runner folder an operator retired by renaming it `<folder>.stale-<YYYYMMDD>` (#1738). It still holds the old `.runner`, but it is not
 * an install: it is neither a service nor a registered runner, so migrating, relabelling or listing it as installed is
 * wrong, and `sc stop` on it fails with 1060 (no such service). A live scope folder is `<org>` or `<owner>--<repo>`, and a GitHub
 * org or user name cannot contain a dot, so this suffix can never be a real one. Matched on the EXACT shape only — not on any dotted name.
 */
export const isRetiredArchive = (folder: string): boolean => /\.stale-\d{8}$/i.test(folder);

export function machineRoot(programData: string, folder: string): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(folder)) throw new Error(`Not a runner folder name: ${folder}`);
	return win32.join(programData, "ProAgentStore", "actions-runner", folder);
}

export function layoutFor(root: string): RunnerRootLayout {
	const subdirs = RUNNER_SUBDIRS.map((d) => win32.join(root, d));
	return { root, work: win32.join(root, "_work"), subdirs };
}

const norm = (p: string) => win32.normalize(p).replace(/[\\/]+$/, "").toLowerCase();

/** Is `path` the directory `dir` or inside it? Case-insensitive, separator-insensitive, `..`-resolved. */
export function isWithin(path: string, dir: string): boolean {
	const p = norm(path);
	const d = norm(dir);
	return p === d || p.startsWith(`${d}\\`);
}

/** User-profile roots on this machine: `%USERPROFILE%`, its parent (`C:\Users`), and any other profile folder named. */
export function profileRoots(input: { userProfile: string; usersDir?: string; extra?: string[] }): string[] {
	const usersDir = input.usersDir ?? win32.dirname(input.userProfile);
	return [...new Set([usersDir, input.userProfile, ...(input.extra ?? [])].filter(Boolean))];
}

/** The prohibition, as code: a service-managed runner is never inside a user profile (or the `C:\Users` tree). */
export function assertMachineRoot(root: string, profiles: readonly string[]): void {
	const hit = profiles.find((p) => isWithin(root, p));
	if (hit) {
		throw new Error(`Refusing to put a service-managed runner at ${root}: it is inside the user profile area ${hit}. Runners live under ProgramData; the service account must never need access to a user's profile.`);
	}
	if (!norm(root).includes("\\proagentstore\\actions-runner\\")) {
		throw new Error(`${root} is not a ProAgentStore machine runner root (…\\ProAgentStore\\actions-runner\\<scope>).`);
	}
}

// ── The service identity ─────────────────────────────────────────────────────────────────────────

const PRIVILEGED = /^(?:nt authority\\system|localsystem|system|builtin\\administrators|administrators?|.*\\administrators?|everyone|users|builtin\\users|authenticated users|nt authority\\authenticated users|creator owner)$/i;

/**
 * A service identity must be least-privilege: the built-in NETWORK SERVICE / LOCAL SERVICE, or a named local/domain account
 * that is not SYSTEM, an Administrator or a broad group. Whether a named account is in the Administrators GROUP cannot be read
 * from its name; the effective-access probe and the owner's account choice carry that, and the docs say so.
 */
export function validateServiceIdentity(identity: string): string {
	const id = identity.trim();
	if (!/^[A-Za-z0-9 ._$-]{1,64}(?:\\[A-Za-z0-9 ._$-]{1,64})?$/.test(id)) throw new Error(`Not a Windows account name: ${JSON.stringify(identity)}`);
	if (PRIVILEGED.test(id)) throw new Error(`${id} is not a least-privilege service identity. Use NT AUTHORITY\\NETWORK SERVICE or a dedicated non-administrator account.`);
	return id;
}

// ── ACL plan ─────────────────────────────────────────────────────────────────────────────────────

export interface IcaclsCall {
	file: "icacls";
	args: string[];
	purpose: string;
}

/** The exact `icacls` calls that give `identity` the root and nothing else. Pure; {@link ensureWindowsRunnerRoot} runs them. */
export function aclPlan(layout: RunnerRootLayout, identity: string): IcaclsCall[] {
	const id = validateServiceIdentity(identity);
	return [
		{
			file: "icacls",
			purpose: "remove inherited ACEs and grant exactly SYSTEM, Administrators and the service identity",
			// /inheritance:r drops everything inherited from %ProgramData%; /grant:r REPLACES any existing ACE for the principal.
			args: [layout.root, "/inheritance:r", "/grant:r", `${SID.system}:(OI)(CI)F`, `${SID.administrators}:(OI)(CI)F`, `${id}:(OI)(CI)M`],
		},
		{
			// Belt and braces for a root that already existed with a stray ACE: take away the broad groups by SID.
			file: "icacls",
			purpose: "remove broad groups that an older or hand-made folder may carry",
			args: [layout.root, "/remove:g", "*S-1-1-0", "*S-1-5-11", "*S-1-5-32-545", "/T", "/C", "/Q"],
		},
	];
}

// ── Reading the ACL back ─────────────────────────────────────────────────────────────────────────

export interface Ace {
	principal: string;
	/** `OI`, `CI`, `IO`, `NP`, `I` (inherited), `DENY`. */
	flags: string[];
	/** `F`, `M`, `RX`, `R`, `W`, `D`, … */
	rights: string[];
}

const INHERIT_FLAGS = new Set(["OI", "CI", "IO", "NP", "I", "DENY"]);

/** Parse `icacls <dir>` output (English principal names) into ACEs. Anything that is not an ACE line is ignored. */
export function parseIcacls(output: string, path: string): Ace[] {
	const aces: Ace[] = [];
	for (const raw of output.split(/\r?\n/)) {
		let line = raw.trim();
		if (!line || /^Successfully processed|^Failed processing/i.test(line)) continue;
		if (line.toLowerCase().startsWith(path.toLowerCase())) line = line.slice(path.length).trim();
		// `<principal>:(flag)(flag)(right,right)` — the principal may contain spaces and a backslash.
		const m = /^(.+?):((?:\([^)]*\))+)\s*$/.exec(line);
		if (!m) continue;
		const groups = [...m[2].matchAll(/\(([^)]*)\)/g)].map((g) => g[1].toUpperCase());
		const flags = groups.filter((g) => INHERIT_FLAGS.has(g));
		const rights = groups.filter((g) => !INHERIT_FLAGS.has(g)).flatMap((g) => g.split(","));
		aces.push({ principal: m[1].trim(), flags, rights });
	}
	return aces;
}

const sameAccount = (a: string, b: string) => a.toLowerCase().replace(/^\.\\/, "") === b.toLowerCase().replace(/^\.\\/, "") || a.toLowerCase().split("\\").pop() === b.toLowerCase().split("\\").pop();
const isSystem = (p: string) => /^nt authority\\system$/i.test(p) || /^system$/i.test(p);
const isAdmins = (p: string) => /^builtin\\administrators$/i.test(p) || /^administrators$/i.test(p);
const FULL = new Set(["F"]);
const MODIFY_OR_FULL = new Set(["F", "M"]);

export interface AclViolation {
	code: "inherited" | "missing_system" | "missing_administrators" | "missing_identity" | "identity_too_weak" | "unexpected_principal" | "deny_ace" | "unreadable";
	message: string;
}

/** Compare a root's ACL to the policy. Empty array = it holds. */
export function verifyAcl(aces: readonly Ace[], identity: string): AclViolation[] {
	const out: AclViolation[] = [];
	if (aces.length === 0) return [{ code: "unreadable", message: "icacls returned no ACL entries for the runner root." }];
	if (aces.some((a) => a.flags.includes("I"))) out.push({ code: "inherited", message: "The runner root still inherits permissions from its parent; they must be removed (icacls /inheritance:r)." });
	for (const a of aces) if (a.flags.includes("DENY")) out.push({ code: "deny_ace", message: `${a.principal} has a DENY entry on the runner root; the policy is grants only.` });
	const has = (pred: (p: string) => boolean, rights: Set<string>) => aces.some((a) => !a.flags.includes("DENY") && pred(a.principal) && a.rights.some((r) => rights.has(r)));
	if (!has(isSystem, FULL)) out.push({ code: "missing_system", message: "SYSTEM does not have full control of the runner root." });
	if (!has(isAdmins, FULL)) out.push({ code: "missing_administrators", message: "Administrators do not have full control of the runner root." });
	const mine = aces.filter((a) => !a.flags.includes("DENY") && sameAccount(a.principal, identity));
	if (mine.length === 0) out.push({ code: "missing_identity", message: `${identity} has no access to the runner root, so the service cannot start.` });
	else if (!mine.some((a) => a.rights.some((r) => MODIFY_OR_FULL.has(r)))) out.push({ code: "identity_too_weak", message: `${identity} cannot modify the runner root (it needs Modify for work, logs and self-update).` });
	for (const a of aces) {
		if (isSystem(a.principal) || isAdmins(a.principal) || sameAccount(a.principal, identity)) continue;
		out.push({ code: "unexpected_principal", message: `${a.principal} has access to the runner root (${a.rights.join(",") || "?"}); only SYSTEM, Administrators and ${identity} may.` });
	}
	return out;
}

// ── Effective access, as the service identity ────────────────────────────────────────────────────

/**
 * The batch script a one-shot task runs AS the service identity (a file, because a Scheduled Task's command line is capped at 261
 * characters and a root path plus quoting would not fit). Exits 0 only if the identity can list the root, create and delete a file
 * in `_work`, and CANNOT list the owner's profile. Exit 2 = cannot use its own root; exit 3 = it can see the profile.
 */
export function probeScript(layout: RunnerRootLayout, profileDir: string, probeId?: string): string {
	const marker = win32.join(layout.work, probeId ? `.acl-probe-${probeId}` : ".acl-probe");
	return [
		"@echo off",
		`dir "${layout.root}" >nul 2>&1 || exit /b 2`,
		`echo x>"${marker}" 2>nul || exit /b 2`,
		`del /q "${marker}" >nul 2>&1 || exit /b 2`,
		`dir "${profileDir}" >nul 2>&1 && exit /b 3`,
		"exit /b 0",
		"",
	].join("\r\n");
}

/** @deprecated The script is per-invocation ({@link probeScriptName}); kept so existing references compile. */
export const PROBE_SCRIPT_NAME = ".acl-probe.cmd";

/**
 * A probe's own identity (#1739). Two installs on one machine ran the access check at the same time and shared ONE task name, so
 * each run's `/Create /F` replaced the other's task and each run's cleanup deleted it. Everything a probe creates — its task, its
 * script, its marker file — is named with this id, so a run can only ever touch what it made.
 */
export const newProbeId = (): string => randomBytes(4).toString("hex");
export const probeScriptName = (probeId: string): string => `.acl-probe-${probeId}.cmd`;
export const probeTaskName = (probeId: string): string => `${PROBE_TASK_PREFIX}-${probeId}`;

export interface ProbeResult {
	ok: boolean;
	detail: string;
}

export const PROBE_TASK_PREFIX = "PAGS-AclProbe";
/** @deprecated Use {@link probeTaskName}: a fixed task name is shared between concurrent runs (#1739). */
export const PROBE_TASK = PROBE_TASK_PREFIX;

/**
 * What one run of the access probe came to (#1737). Each kind is a different problem with a different fix — the task never started, it
 * is still going, it ended with a result, or its result could not be read — so none is folded into a bare "unknown". Only `completed`
 * with code 0 proves access; everything else fails closed.
 */
export type ProbeOutcome =
	| { kind: "completed"; code: number }
	| { kind: "timeout"; lastState: string }
	| { kind: "unreadable"; why: string }
	| { kind: "launch_failed"; step: "create" | "run"; message: string };

/** Interpret the exit code the probe task reported. */
export function interpretProbeExit(code: number | null): ProbeResult {
	if (code === 0) return { ok: true, detail: "The service identity can use the runner root and cannot read the user profile." };
	if (code === 2) return { ok: false, detail: "The service identity cannot list the runner root or write to its _work folder." };
	if (code === 3) return { ok: false, detail: "The service identity CAN read the user profile, which the runner must never be able to do." };
	return { ok: false, detail: `The access probe did not complete (result ${code ?? "unknown"}).` };
}

/** Interpret what a probe came to. A bare number or `null` (an older caller, a fixture) reads as before. */
export function interpretProbeOutcome(outcome: ProbeOutcome | number | null): ProbeResult {
	if (outcome === null || typeof outcome === "number") return interpretProbeExit(outcome);
	switch (outcome.kind) {
		case "completed":
			if (outcome.code === 0 || outcome.code === 2 || outcome.code === 3) return interpretProbeExit(outcome.code);
			return { ok: false, detail: `The access probe completed with result ${outcome.code} (0x${(outcome.code >>> 0).toString(16)}); access was not proved.` };
		case "timeout":
			return { ok: false, detail: `The access probe timed out; task was last seen as: ${outcome.lastState}. Access was not proved.` };
		case "unreadable":
			return { ok: false, detail: `The access probe result could not be read: ${outcome.why}.` };
		case "launch_failed":
			return { ok: false, detail: `The access probe could not start (step: ${outcome.step}): ${outcome.message}` };
	}
}

/** `schtasks /Query /V /FO CSV` prints this many columns; Status is the fourth and Last Result the seventh, whatever the display language. */
const SCHTASKS_V_COLUMNS = 28;
const STATUS_COLUMN = 3;
const LAST_RESULT_COLUMN = 6;

const csvCells = (line: string): string[] => [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1].replace(/""/g, '"'));

/**
 * The Status and Last Result cells of the DATA row. Found by header name first; a localised Windows translates the headers, so then by
 * their fixed positions — but only when the header and the row agree on 28 cells, so a layout this does not know is refused rather than guessed.
 */
function taskCells(csv: string): { ok: true; status: string; last: string } | { ok: false; why: string } {
	const lines = csv.split(/\r?\n/).filter(Boolean);
	if (lines.length < 2) return { ok: false, why: "the query returned no task row" };
	const head = csvCells(lines[0]);
	const row = csvCells(lines[1]);
	let si = head.findIndex((h) => /^status$/i.test(h));
	let li = head.findIndex((h) => /^last result$/i.test(h));
	if (si < 0 || li < 0) {
		if (head.length !== row.length) return { ok: false, why: `column count mismatch (the header has ${head.length} cells, the row has ${row.length})` };
		if (head.length !== SCHTASKS_V_COLUMNS) return { ok: false, why: `unrecognised column layout (${head.length} columns, expected ${SCHTASKS_V_COLUMNS})` };
		si = STATUS_COLUMN;
		li = LAST_RESULT_COLUMN;
	}
	if (row.length <= Math.max(si, li)) return { ok: false, why: `the task row has only ${row.length} cells, so its Last Result is missing` };
	return { ok: true, status: row[si], last: row[li] };
}

/** The task's Status and Last Result, or why they cannot be read. Reads the DATA row — the header also says "Running" (#1737, #1739). */
export function parseTaskRow(csv: string): { ok: true; status: string; lastResult: number } | { ok: false; why: string } {
	const cells = taskCells(csv);
	if (!cells.ok) return cells;
	if (!/^-?\d+$/.test(cells.last.trim())) return { ok: false, why: cells.last.trim() === "" ? "the Last Result cell is empty" : `the Last Result cell is "${cells.last}", not a number` };
	return { ok: true, status: cells.status, lastResult: Number.parseInt(cells.last, 10) };
}

/** Pull the task's "Last Result" out of `schtasks /query /v /fo csv`. */
export function parseLastResult(csv: string): number | null {
	const r = parseTaskRow(csv);
	return r.ok ? r.lastResult : null;
}

/** The task's "Status" cell (`Ready`, `Running`, …) from the same CSV, read from the DATA row. */
export function parseTaskStatus(csv: string): string | null {
	const c = taskCells(csv);
	return c.ok ? c.status : null;
}

/** Task Scheduler's own "Last Result" values for a task that has not produced one: running now, and not yet run (a delayed start). */
const SCHED_S_TASK_RUNNING = 267009;
const SCHED_S_TASK_HAS_NOT_RUN = 267011;

export interface WindowsRootDeps {
	platform: NodeJS.Platform;
	/** `%ProgramData%`. */
	programData: string;
	/** `%USERPROFILE%` of the interactive owner — what the service must NOT be able to read. */
	userProfile: string;
	exists: (path: string) => boolean;
	mkdir: (path: string) => void;
	/** Run a program (no shell); resolves with stdout, rejects with an Error whose message has no secrets. */
	exec: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
	writeText: (path: string, content: string) => void;
	removeFile: (path: string) => void;
	/**
	 * Run the script at `scriptPath` as `identity` and resolve with its exit code. Optional: without it only the static check runs.
	 * `probeId` is this invocation's identity (#1739): the probe names its task with it, so concurrent probes cannot meet.
	 */
	probeAs?: (identity: string, scriptPath: string, probeId?: string) => Promise<number | null | ProbeOutcome>;
	sleep?: (ms: number) => Promise<void>;
	/** Mints a probe id. Injectable for tests; the default is random. */
	newProbeId?: () => string;
}

/** How many one-second polls a probe waits for its task before it reports a timeout. */
export const PROBE_MAX_POLLS = 30;

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Wait for a task that has been started and say what became of it. Never throws: a task that is still running, one that has not started yet
 * (a delayed start) and one that finished are told apart, and a result that cannot be read is reported as that — never as a result.
 */
export async function awaitTaskOutcome(
	exec: WindowsRootDeps["exec"],
	sleep: (ms: number) => Promise<void>,
	task: string,
	maxPolls: number = PROBE_MAX_POLLS,
): Promise<ProbeOutcome> {
	let lastState = "not started";
	for (let i = 0; i < maxPolls; i++) {
		await sleep(1000);
		let stdout: string;
		try {
			stdout = (await exec("schtasks", ["/Query", "/TN", task, "/V", "/FO", "CSV"])).stdout;
		} catch (e) {
			return { kind: "unreadable", why: `could not query the task: ${errText(e)}` };
		}
		const row = parseTaskRow(stdout);
		if (!row.ok) return { kind: "unreadable", why: row.why };
		// Running, or started but not yet run: wait. Task Scheduler's own codes cover a localised Status.
		if (/^running$/i.test(row.status) || row.lastResult === SCHED_S_TASK_RUNNING) {
			lastState = row.status || "Running";
			continue;
		}
		if (row.lastResult === SCHED_S_TASK_HAS_NOT_RUN) {
			lastState = `${row.status || "Ready"} (not yet run)`;
			continue;
		}
		return { kind: "completed", code: row.lastResult };
	}
	return { kind: "timeout", lastState };
}

/** A {@link WindowsRootDeps.probeAs} that uses a one-shot Scheduled Task as the (built-in) service account. Needs elevation. */
export function scheduledTaskProbe(
	exec: WindowsRootDeps["exec"],
	sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
	mintId: () => string = newProbeId,
): NonNullable<WindowsRootDeps["probeAs"]> {
	return async (identity, scriptPath, probeId): Promise<ProbeOutcome> => {
		// The task is this invocation's own: unique name, created WITHOUT /F (a name that already exists is an error, never a task to replace),
		// and deleted by that same name only.
		const task = probeTaskName(probeId ?? mintId());
		const builtin = /^nt authority\\(network service|local service)$/i.test(identity);
		if (!builtin) throw new Error("The effective-access probe runs only as NETWORK SERVICE or LOCAL SERVICE; a named account needs its password, which this never asks for.");
		try {
			await exec("schtasks", ["/Create", "/TN", task, "/SC", "ONCE", "/ST", "00:00", "/RU", identity, "/RL", "LIMITED", "/TR", `"${scriptPath}"`]);
		} catch (e) {
			// Nothing was created, so there is nothing to delete — and a name collision must not delete the OTHER run's task.
			return { kind: "launch_failed", step: "create", message: errText(e) };
		}
		try {
			try {
				await exec("schtasks", ["/Run", "/TN", task]);
			} catch (e) {
				return { kind: "launch_failed", step: "run", message: errText(e) };
			}
			return await awaitTaskOutcome(exec, sleep, task);
		} finally {
			await exec("schtasks", ["/Delete", "/F", "/TN", task]).catch(() => undefined);
		}
	};
}

export interface EnsureResult {
	root: string;
	layout: RunnerRootLayout;
	/** False when the root already satisfied the policy and nothing was changed. */
	changed: boolean;
	identity: string;
	/** `effective` = proven as the service identity; `static` = the ACL was verified but no probe was available. */
	verified: "effective" | "static";
	steps: string[];
}

async function readAcl(deps: WindowsRootDeps, root: string): Promise<Ace[]> {
	const r = await deps.exec("icacls", [root]);
	return parseIcacls(r.stdout, root);
}

/**
 * Create the machine root, set its ACL, and prove it. Idempotent: a root that already satisfies the policy is verified and left
 * alone (`changed: false`), so `pags up`, a service restart and a self-update all converge on the same state. Throws, naming every
 * violation, if the ACL cannot be made to hold — the caller must not report the runner installed.
 */
export async function ensureWindowsRunnerRoot(deps: WindowsRootDeps, input: { folder: string; identity?: string }): Promise<EnsureResult> {
	if (deps.platform !== "win32") throw new Error("The Windows runner root is only set up on Windows.");
	const identity = validateServiceIdentity(input.identity ?? NETWORK_SERVICE);
	const root = machineRoot(deps.programData, input.folder);
	assertMachineRoot(root, profileRoots({ userProfile: deps.userProfile }));
	const layout = layoutFor(root);
	const steps: string[] = [];

	for (const dir of [root, ...layout.subdirs]) {
		if (!deps.exists(dir)) {
			deps.mkdir(dir);
			steps.push(`created ${dir}`);
		}
	}

	let changed = false;
	let violations = verifyAcl(await readAcl(deps, root).catch(() => []), identity);
	if (violations.length > 0) {
		for (const call of aclPlan(layout, identity)) {
			steps.push(`icacls ${call.purpose}`);
			await deps.exec(call.file, call.args);
		}
		changed = true;
		violations = verifyAcl(await readAcl(deps, root), identity);
	} else {
		steps.push("ACL already satisfies the policy");
	}
	if (violations.length > 0) {
		throw new Error(`The runner root ${root} does not have the required permissions after setting them: ${violations.map((v) => v.message).join(" ")}`);
	}

	let verified: EnsureResult["verified"] = "static";
	if (deps.probeAs) {
		const probeId = (deps.newProbeId ?? newProbeId)();
		const script = win32.join(root, probeScriptName(probeId));
		deps.writeText(script, probeScript(layout, deps.userProfile, probeId));
		let exit: number | null | ProbeOutcome;
		try {
			exit = await deps.probeAs(identity, script, probeId);
		} finally {
			deps.removeFile(script);
		}
		const result = interpretProbeOutcome(exit);
		if (!result.ok) throw new Error(`Effective-access check as ${identity} failed for ${root}: ${result.detail}`);
		verified = "effective";
		steps.push(result.detail);
	}
	return { root, layout, changed, identity, verified, steps };
}
