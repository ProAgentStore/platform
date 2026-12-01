/**
 * #1272 — the machine-scoped Windows runner root: where it lives, the exact ACL, the proof it holds, and that setting it up again
 * changes nothing. Every effect goes through a fake Windows (windows-runner.fixture.ts); the real `icacls` is never run.
 */
import { execFile } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
	aclPlan,
	awaitTaskOutcome,
	assertMachineRoot,
	ensureWindowsRunnerRoot,
	interpretProbeExit,
	interpretProbeOutcome,
	isRetiredArchive,
	isWithin,
	layoutFor,
	machineRoot,
	NETWORK_SERVICE,
	parseIcacls,
	parseLastResult,
	parseTaskRow,
	parseTaskStatus,
	probeScript,
	probeScriptName,
	profileRoots,
	scheduledTaskProbe,
	validateServiceIdentity,
	verifyAcl,
} from "./windows-runner-root.js";
import { fakeMachine, INHERITED_ACL, PROFILE, PROGRAM_DATA } from "./windows-runner.fixture.js";

const ROOT = "C:\\ProgramData\\ProAgentStore\\actions-runner\\proappstore-online";

describe("where a Windows runner lives", () => {
	it("is under ProgramData, one folder per scope", () => {
		expect(machineRoot(PROGRAM_DATA, "proappstore-online")).toBe(ROOT);
		expect(() => machineRoot(PROGRAM_DATA, "..\\..\\Users")).toThrow(/Not a runner folder/);
		expect(() => machineRoot(PROGRAM_DATA, "a b")).toThrow();
	});

	it("never inside a user profile — a path under C:\\Users, however spelled, is refused", () => {
		const profiles = profileRoots({ userProfile: PROFILE });
		expect(profiles).toEqual(["C:\\Users", PROFILE]);
		for (const bad of ["C:\\Users\\admin\\.proagentstore\\actions-runner\\org", "c:/users/ADMIN/.proagentstore/actions-runner/org", "C:\\Users\\other\\ProAgentStore\\actions-runner\\org", "C:\\Users\\..\\Users\\admin\\x\\ProAgentStore\\actions-runner\\o"]) {
			expect(() => assertMachineRoot(bad, profiles), bad).toThrow(/user profile/);
		}
		expect(() => assertMachineRoot(ROOT, profiles)).not.toThrow();
		expect(() => assertMachineRoot("C:\\actions-runner\\org", profiles)).toThrow(/not a ProAgentStore machine runner root/);
	});

	it("isWithin is case-, separator- and trailing-slash-insensitive", () => {
		expect(isWithin("c:/PROGRAMDATA/x/", "C:\\ProgramData")).toBe(true);
		expect(isWithin("C:\\ProgramDataX", "C:\\ProgramData")).toBe(false);
	});
});

describe("the service identity is least-privilege", () => {
	it("accepts the built-in service accounts and a dedicated named account", () => {
		for (const ok of [NETWORK_SERVICE, "NT AUTHORITY\\LOCAL SERVICE", "PINK-LAPTOP\\pags-runner", ".\\svc-runner", "svc-runner"]) expect(() => validateServiceIdentity(ok), ok).not.toThrow();
	});

	it("refuses SYSTEM, administrators and broad groups as the identity the workflow code would run as", () => {
		for (const bad of ["NT AUTHORITY\\SYSTEM", "LocalSystem", "Administrator", "Administrators", "PINK-LAPTOP\\Administrators", "BUILTIN\\Administrators", "Everyone", "Users", "BUILTIN\\Users", "NT AUTHORITY\\Authenticated Users"]) {
			expect(() => validateServiceIdentity(bad), bad).toThrow(/least-privilege/);
		}
		expect(() => validateServiceIdentity("a;b")).toThrow(/Not a Windows account/);
		expect(() => validateServiceIdentity("x".repeat(80))).toThrow();
	});
});

describe("the ACL plan", () => {
	const layout = layoutFor(ROOT);

	it("drops inheritance and grants exactly SYSTEM, Administrators (by SID) and the service identity Modify — on the runner root only", () => {
		const [grant, remove] = aclPlan(layout, NETWORK_SERVICE);
		expect(grant.args).toEqual([ROOT, "/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F", `${NETWORK_SERVICE}:(OI)(CI)M`]);
		expect(remove.args.slice(0, 2)).toEqual([ROOT, "/remove:g"]);
		expect(remove.args).toEqual(expect.arrayContaining(["*S-1-1-0", "*S-1-5-11", "*S-1-5-32-545"]));
	});

	it("never names a profile, a desktop, an SSH folder or any path but the runner root", () => {
		for (const call of aclPlan(layout, "PC\\pags-runner")) {
			expect(call.file).toBe("icacls");
			const paths = call.args.filter((a) => /^[A-Za-z]:\\/.test(a));
			expect(paths).toEqual([ROOT]);
			expect(call.args.join(" ")).not.toMatch(/Users|\.ssh|Desktop|Documents/i);
		}
	});

	it("lays out the folders the runner writes to under the root", () => {
		expect(layout.work).toBe(`${ROOT}\\_work`);
		expect(layout.subdirs).toEqual(["_work", "_diag", "_temp", "_cache", "_logs"].map((d) => `${ROOT}\\${d}`));
	});

	it("refuses to plan for a privileged identity", () => {
		expect(() => aclPlan(layout, "NT AUTHORITY\\SYSTEM")).toThrow(/least-privilege/);
	});
});

describe("reading an ACL back", () => {
	const canonical = [`${ROOT} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)`, "                                                          BUILTIN\\Administrators:(OI)(CI)(F)", `                                                          ${NETWORK_SERVICE}:(OI)(CI)(M)`, "", "Successfully processed 1 files; Failed processing 0 files"].join("\r\n");

	it("parses principals with spaces and backslashes, inheritance flags and rights", () => {
		const aces = parseIcacls(canonical, ROOT);
		expect(aces).toEqual([
			{ principal: "NT AUTHORITY\\SYSTEM", flags: ["OI", "CI"], rights: ["F"] },
			{ principal: "BUILTIN\\Administrators", flags: ["OI", "CI"], rights: ["F"] },
			{ principal: NETWORK_SERVICE, flags: ["OI", "CI"], rights: ["M"] },
		]);
		expect(parseIcacls(`${ROOT} Everyone:(I)(OI)(CI)(RX,W)\n`, ROOT)[0]).toEqual({ principal: "Everyone", flags: ["I", "OI", "CI"], rights: ["RX", "W"] });
		expect(parseIcacls("garbage\n\nSuccessfully processed 1 files", ROOT)).toEqual([]);
	});

	it("verifies the canonical ACL", () => {
		expect(verifyAcl(parseIcacls(canonical, ROOT), NETWORK_SERVICE)).toEqual([]);
	});

	it.each([
		["inherited ACEs", `${ROOT} NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)\n BUILTIN\\Administrators:(OI)(CI)(F)\n ${NETWORK_SERVICE}:(OI)(CI)(M)`, "inherited"],
		["no access for the service identity", `${ROOT} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n BUILTIN\\Administrators:(OI)(CI)(F)`, "missing_identity"],
		["a read-only service identity", `${ROOT} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n BUILTIN\\Administrators:(OI)(CI)(F)\n ${NETWORK_SERVICE}:(OI)(CI)(RX)`, "identity_too_weak"],
		["Users on the root", `${ROOT} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n BUILTIN\\Administrators:(OI)(CI)(F)\n ${NETWORK_SERVICE}:(OI)(CI)(M)\n BUILTIN\\Users:(OI)(CI)(RX)`, "unexpected_principal"],
		["the interactive owner on the root", `${ROOT} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n BUILTIN\\Administrators:(OI)(CI)(F)\n ${NETWORK_SERVICE}:(OI)(CI)(M)\n PINK\\admin:(OI)(CI)(F)`, "unexpected_principal"],
		["a missing SYSTEM", `${ROOT} BUILTIN\\Administrators:(OI)(CI)(F)\n ${NETWORK_SERVICE}:(OI)(CI)(M)`, "missing_system"],
		["no Administrators (recovery impossible)", `${ROOT} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n ${NETWORK_SERVICE}:(OI)(CI)(M)`, "missing_administrators"],
		["a DENY entry", `${ROOT} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n BUILTIN\\Administrators:(OI)(CI)(F)\n ${NETWORK_SERVICE}:(OI)(CI)(M)\n Everyone:(DENY)(W)`, "deny_ace"],
	])("rejects %s", (_n, text, code) => {
		expect(verifyAcl(parseIcacls(text, ROOT), NETWORK_SERVICE).map((v) => v.code)).toContain(code);
	});

	it("an empty read is a failure, not a pass", () => {
		expect(verifyAcl([], NETWORK_SERVICE)[0].code).toBe("unreadable");
	});
});

describe("ensureWindowsRunnerRoot", () => {
	const ensure = (m = fakeMachine(), identity?: string) => ensureWindowsRunnerRoot(m, { folder: "proappstore-online", identity });
	const grants = (m: ReturnType<typeof fakeMachine>) => m.calls.filter((c) => c.file === "icacls" && c.args.includes("/grant:r")).length;

	it("a fresh install creates the root and its folders, sets the ACL, verifies it, and proves it as the service identity", async () => {
		const m = fakeMachine();
		const r = await ensure(m);
		expect(r).toMatchObject({ root: ROOT, changed: true, verified: "effective", identity: NETWORK_SERVICE });
		for (const d of [ROOT, `${ROOT}\\_work`, `${ROOT}\\_diag`]) expect(m.dirs.has(d)).toBe(true);
		expect(verifyAcl(parseIcacls(m.calls.length ? (m.acls.get(ROOT) ?? []).join("\n") : "", ROOT), NETWORK_SERVICE)).toEqual([]);
		// The probe script was written, run as the identity, and removed.
		expect(m.files.has(`${ROOT}\\.acl-probe.cmd`)).toBe(false);
	});

	it("gives no permission on the user profile: not one icacls call touches it", async () => {
		const m = fakeMachine();
		await ensure(m);
		const touched = m.calls.flatMap((c) => c.args).filter((a) => /^[A-Za-z]:\\/.test(a));
		expect(touched.every((a) => a.startsWith(ROOT))).toBe(true);
		expect(touched.some((a) => a.toLowerCase().startsWith(PROFILE.toLowerCase()))).toBe(false);
		expect(m.acls.has(PROFILE)).toBe(false);
	});

	it("is idempotent: running it again verifies and changes nothing", async () => {
		const m = fakeMachine();
		await ensure(m);
		const before = grants(m);
		const again = await ensure(m);
		expect(again.changed).toBe(false);
		expect(again.steps).toContain("ACL already satisfies the policy");
		expect(grants(m)).toBe(before);
		// Three more times (pags up, a restart, a self-update) converge on the same ACL.
		const acl = [...(m.acls.get(ROOT) ?? [])].sort();
		for (let i = 0; i < 3; i++) await ensure(m);
		expect([...(m.acls.get(ROOT) ?? [])].sort()).toEqual(acl);
	});

	it("repairs a root that already exists with inherited, over-broad permissions", async () => {
		const m = fakeMachine();
		m.dirs.add(ROOT);
		m.acls.set(ROOT, [...INHERITED_ACL]);
		const r = await ensure(m);
		expect(r.changed).toBe(true);
		expect((m.acls.get(ROOT) ?? []).some((a) => /Users|Authenticated/.test(a))).toBe(false);
	});

	it("fails — and names why — if the grant did not take, instead of reporting a working install", async () => {
		const m = fakeMachine();
		m.ignoreGrants.value = true;
		await expect(ensure(m)).rejects.toThrow(/does not have the required permissions[\s\S]*no ACL entries/);
	});

	it("fails if the service identity can read the user profile, or cannot use its own root", async () => {
		const profile = fakeMachine();
		profile.probeExit.value = 3;
		await expect(ensure(profile)).rejects.toThrow(/CAN read the user profile/);
		const own = fakeMachine();
		own.probeExit.value = 2;
		await expect(ensure(own)).rejects.toThrow(/cannot list the runner root/);
		const none = fakeMachine();
		none.probeExit.value = null;
		await expect(ensure(none)).rejects.toThrow(/did not complete/);
	});

	it("without a probe it still verifies the ACL, and says the check was static", async () => {
		const m = fakeMachine({ probeAs: undefined });
		expect((await ensure(m)).verified).toBe("static");
	});

	it("works for a dedicated non-administrator service account, granting it and not NETWORK SERVICE", async () => {
		const m = fakeMachine();
		const r = await ensure(m, "PINK-LAPTOP\\pags-runner");
		expect(r.identity).toBe("PINK-LAPTOP\\pags-runner");
		const acl = (m.acls.get(ROOT) ?? []).join("\n");
		expect(acl).toContain("PINK-LAPTOP\\pags-runner:(OI)(CI)(M)");
		expect(acl).not.toContain("NETWORK SERVICE");
		await expect(ensure(fakeMachine(), "Administrators")).rejects.toThrow(/least-privilege/);
	});

	it("refuses off Windows, and refuses a ProgramData that is itself under a profile", async () => {
		await expect(ensure(fakeMachine({ platform: "darwin" }))).rejects.toThrow(/only set up on Windows/);
		await expect(ensureWindowsRunnerRoot(fakeMachine({ programData: "C:\\Users\\admin\\AppData\\ProgramData" }), { folder: "o" })).rejects.toThrow(/user profile/);
	});

	it("an exec failure surfaces its own message and creates no half-configured success", async () => {
		const m = fakeMachine();
		m.failOn((f, a) => f === "icacls" && a.includes("/inheritance:r"), "icacls failed: Access is denied. Run as administrator");
		await expect(ensure(m)).rejects.toThrow(/Access is denied/);
	});
});

describe("the access probe", () => {
	const layout = layoutFor(ROOT);

	it("lists the root, writes and deletes in _work, and must NOT be able to list the profile", () => {
		const s = probeScript(layout, PROFILE);
		expect(s).toContain(`dir "${ROOT}"`);
		expect(s).toContain(`${ROOT}\\_work\\.acl-probe`);
		expect(s).toContain(`dir "${PROFILE}" >nul 2>&1 && exit /b 3`);
	});

	it("maps exit codes to a verdict", () => {
		expect(interpretProbeExit(0).ok).toBe(true);
		expect(interpretProbeExit(2).detail).toMatch(/cannot list/);
		expect(interpretProbeExit(3).detail).toMatch(/CAN read the user profile/);
		expect(interpretProbeExit(null).ok).toBe(false);
	});

	it("reads the task's Last Result from schtasks CSV", () => {
		expect(parseLastResult('"HostName","TaskName","Status","Last Result"\r\n"PC","\\PAGS-AclProbe","Ready","3"\r\n')).toBe(3);
		expect(parseLastResult("")).toBeNull();
		expect(parseLastResult('"A","B"\r\n"1","2"')).toBeNull();
	});

	it("scheduledTaskProbe runs the script as the built-in account, reads the result, and always deletes the task", async () => {
		const calls: string[][] = [];
		const exec = async (file: string, args: string[]) => {
			calls.push([file, ...args]);
			return { stdout: args[0] === "/Query" ? '"TaskName","Status","Last Result"\r\n"x","Ready","0"\r\n' : "", stderr: "" };
		};
		const probe = scheduledTaskProbe(exec, async () => undefined);
		expect(await probe(NETWORK_SERVICE, `${ROOT}\\.acl-probe.cmd`)).toEqual({ kind: "completed", code: 0 });
		expect(calls.map((c) => c[1])).toEqual(["/Create", "/Run", "/Query", "/Delete"]);
		expect(calls[0]).toEqual(expect.arrayContaining(["/RU", NETWORK_SERVICE, "/TR", `"${ROOT}\\.acl-probe.cmd"`]));
		const failing = scheduledTaskProbe(async (_f, a) => {
			if (a[0] === "/Run") throw new Error("run failed");
			return { stdout: "", stderr: "" };
		}, async () => undefined);
		expect(await failing(NETWORK_SERVICE, "x")).toMatchObject({ kind: "launch_failed", step: "run", message: expect.stringMatching(/run failed/) });
	});

	it("a named account is not probed (it would need a password this never asks for)", async () => {
		await expect(scheduledTaskProbe(async () => ({ stdout: "", stderr: "" }))("PC\\svc", "x")).rejects.toThrow(/only as NETWORK SERVICE/);
	});
});

// ── Concurrent and delayed probes (#1739, #1737) ─────────────────────────────────────────────────
//
// Invariant: a probe can only ever create, read and delete what IT made. Two installs ran the access check at the same time under ONE
// fixed task name, so one run's `/Create /F` replaced the other's task and its cleanup deleted it — one failed with a missing task, the
// other with no result. The fake Task Scheduler below keeps tasks by their full name, as the real one does.

const CSV_HEADER =
	'"HostName","TaskName","Next Run Time","Status","Logon Mode","Last Run Time","Last Result","Author","Task To Run","Start In","Comment","Scheduled Task State","Idle Time","Power Management","Run As User","Delete Task If Not Rescheduled","Stop Task If Runs X Hours and X Mins","Schedule","Schedule Type","Start Time","Start Date","End Date","Days","Months","Repeat: Every","Repeat: Until: Time","Repeat: Until: Duration","Repeat: Stop If Still Running"';
const csvRow = (task: string, status: string, last: number | string) =>
	`${CSV_HEADER}\r\n"PC","\\${task}","N/A","${status}","Interactive/Background","11/30/1999 12:00:00 AM","${last}","a","x","N/A","N/A","Enabled","Disabled","Stop On Battery Mode","NETWORK SERVICE","Disabled","72:00:00","Scheduling data is not available in this format.","One Time Only","12:00:00 AM","1/1/2026","N/A","N/A","N/A","Disabled","Disabled","Disabled","Disabled"\r\n`;

interface FakeTask {
	script: string;
	polls: number;
}

/** What a task answers, by name: how many polls it stays `Running`, then its exit code. */
interface TaskPlan {
	runningPolls?: number;
	notYetRunPolls?: number;
	exit?: number;
	runFails?: boolean;
	queryThrows?: boolean;
	/** /Create itself fails (access denied, bad XML, a name that is taken). */
	createFails?: boolean;
	/** Answer every /Query with this text instead of the generated row. */
	csv?: string;
}

function fakeScheduler(plans: Record<string, TaskPlan>) {
	const tasks = new Map<string, FakeTask>();
	const calls: string[][] = [];
	const deleted: string[] = [];
	/** What was in the scheduler at the instant each delete ran — the proof one run's cleanup left the other's task alone. */
	const atDelete: Array<{ deleting: string; others: string[] }> = [];
	const exec = async (file: string, args: string[]) => {
		calls.push([file, ...args]);
		const verb = args[0];
		const task = args[args.indexOf("/TN") + 1];
		const plan = plans[task] ?? {};
		if (verb === "/Create") {
			if (plan.createFails) throw new Error("ERROR: Access is denied.");
			if (tasks.has(task)) throw new Error(`ERROR: Cannot create a file when that file already exists. (${task})`);
			tasks.set(task, { script: (args[args.indexOf("/TR") + 1] ?? "").replace(/^"|"$/g, ""), polls: 0 });
			return { stdout: "", stderr: "" };
		}
		if (!tasks.has(task)) throw new Error(`ERROR: The system cannot find the file specified. (${task})`);
		if (verb === "/Run") {
			if (plan.runFails) throw new Error("ERROR: the task could not be started");
			return { stdout: "", stderr: "" };
		}
		if (verb === "/Query") {
			if (plan.queryThrows) throw new Error("ERROR: query failed");
			if (plan.csv !== undefined) return { stdout: plan.csv, stderr: "" };
			const t = tasks.get(task) as FakeTask;
			t.polls += 1;
			if (t.polls <= (plan.notYetRunPolls ?? 0)) return { stdout: csvRow(task, "Ready", 267011), stderr: "" };
			if (t.polls <= (plan.notYetRunPolls ?? 0) + (plan.runningPolls ?? 0)) return { stdout: csvRow(task, "Running", 267009), stderr: "" };
			return { stdout: csvRow(task, "Ready", plan.exit ?? 0), stderr: "" };
		}
		if (verb === "/Delete") {
			atDelete.push({ deleting: task, others: [...tasks.keys()].filter((k) => k !== task) });
			deleted.push(task);
			tasks.delete(task);
			return { stdout: "", stderr: "" };
		}
		return { stdout: "", stderr: "" };
	};
	return { tasks, calls, deleted, atDelete, exec };
}

const ROOT_B = "C:\\ProgramData\\ProAgentStore\\actions-runner\\heartfull-online";
const yieldTurn = async () => {
	await Promise.resolve();
};

describe("scheduledTaskProbe isolation (#1739)", () => {
	it("two concurrent probes on different roots each get THEIR OWN result, and both clean up", async () => {
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { exit: 0 }, "PAGS-AclProbe-bbbb": { runningPolls: 3, exit: 3 } });
		const probe = scheduledTaskProbe(s.exec, yieldTurn);
		const [a, b] = await Promise.all([probe(NETWORK_SERVICE, `${ROOT}\\.acl-probe-aaaa.cmd`, "aaaa"), probe(NETWORK_SERVICE, `${ROOT_B}\\.acl-probe-bbbb.cmd`, "bbbb")]);
		expect(a).toEqual({ kind: "completed", code: 0 });
		expect(b).toEqual({ kind: "completed", code: 3 });
		expect(s.tasks.size).toBe(0);
		expect(s.deleted.sort()).toEqual(["PAGS-AclProbe-aaaa", "PAGS-AclProbe-bbbb"]);
	});

	it("each task runs ITS OWN script — the one created for it, never the other root's", async () => {
		const s = fakeScheduler({});
		const probe = scheduledTaskProbe(s.exec, yieldTurn);
		await Promise.all([probe(NETWORK_SERVICE, `${ROOT}\\.acl-probe-aaaa.cmd`, "aaaa"), probe(NETWORK_SERVICE, `${ROOT_B}\\.acl-probe-bbbb.cmd`, "bbbb")]);
		const created = s.calls.filter((c) => c[1] === "/Create");
		expect(created.find((c) => c.includes("PAGS-AclProbe-aaaa"))).toEqual(expect.arrayContaining([`"${ROOT}\\.acl-probe-aaaa.cmd"`]));
		expect(created.find((c) => c.includes("PAGS-AclProbe-bbbb"))).toEqual(expect.arrayContaining([`"${ROOT_B}\\.acl-probe-bbbb.cmd"`]));
		// Never `/Create /F`: a name that already exists is an error, not a task to replace.
		expect(created.every((c) => !c.includes("/F"))).toBe(true);
	});

	it("one probe finishing and cleaning up cannot delete the task of another still running", async () => {
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { exit: 0 }, "PAGS-AclProbe-bbbb": { runningPolls: 4, exit: 0 } });
		const probe = scheduledTaskProbe(s.exec, yieldTurn);
		const b = probe(NETWORK_SERVICE, `${ROOT}\\.acl-probe-bbbb.cmd`, "bbbb");
		const a = probe(NETWORK_SERVICE, `${ROOT}\\.acl-probe-aaaa.cmd`, "aaaa");
		await a;
		// A is done and gone; B's task is still there, still running, at the instant A deleted its own.
		expect(s.atDelete[0]).toEqual({ deleting: "PAGS-AclProbe-aaaa", others: ["PAGS-AclProbe-bbbb"] });
		expect(s.tasks.has("PAGS-AclProbe-bbbb")).toBe(true);
		expect(await b).toEqual({ kind: "completed", code: 0 });
		expect(s.tasks.size).toBe(0);
	});

	it("a failed /Run cleans up only its own task and leaves the other probe's result intact", async () => {
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { runningPolls: 2, exit: 0 }, "PAGS-AclProbe-bbbb": { runFails: true } });
		const probe = scheduledTaskProbe(s.exec, yieldTurn);
		const a = probe(NETWORK_SERVICE, `${ROOT}\\.acl-probe-aaaa.cmd`, "aaaa");
		const b = probe(NETWORK_SERVICE, `${ROOT_B}\\.acl-probe-bbbb.cmd`, "bbbb");
		expect(await b).toMatchObject({ kind: "launch_failed", step: "run", message: expect.stringMatching(/could not be started/) });
		expect(await a).toEqual({ kind: "completed", code: 0 });
		expect(s.deleted.sort()).toEqual(["PAGS-AclProbe-aaaa", "PAGS-AclProbe-bbbb"]);
		expect(s.tasks.size).toBe(0);
	});

	it("a probe that throws mid-wait deletes its own task and nothing else, including a task it did not make", async () => {
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { queryThrows: true } });
		s.tasks.set("PAGS-AclProbe-zzzz", { script: "other", polls: 0 }); // somebody else's probe, mid-flight
		s.tasks.set("Nightly-Backup", { script: "unrelated", polls: 0 });
		const probe = scheduledTaskProbe(s.exec, yieldTurn);
		expect(await probe(NETWORK_SERVICE, `${ROOT}\\.acl-probe-aaaa.cmd`, "aaaa")).toMatchObject({ kind: "unreadable", why: expect.stringMatching(/query failed/) });
		expect([...s.tasks.keys()].sort()).toEqual(["Nightly-Backup", "PAGS-AclProbe-zzzz"]);
		expect(s.deleted).toEqual(["PAGS-AclProbe-aaaa"]);
	});

	it("a name collision fails closed instead of replacing the other task", async () => {
		const s = fakeScheduler({});
		s.tasks.set("PAGS-AclProbe-aaaa", { script: "someone-elses", polls: 0 });
		const probe = scheduledTaskProbe(s.exec, yieldTurn);
		expect(await probe(NETWORK_SERVICE, `${ROOT}\\.acl-probe-aaaa.cmd`, "aaaa")).toMatchObject({ kind: "launch_failed", step: "create", message: expect.stringMatching(/already exists/) });
		expect(s.tasks.get("PAGS-AclProbe-aaaa")?.script).toBe("someone-elses");
	});

	it("without an id passed in, it mints its own — two such probes never share a task", async () => {
		const s = fakeScheduler({});
		let n = 0;
		const probe = scheduledTaskProbe(s.exec, yieldTurn, () => `id${++n}`);
		await Promise.all([probe(NETWORK_SERVICE, `${ROOT}\\a.cmd`), probe(NETWORK_SERVICE, `${ROOT_B}\\b.cmd`)]);
		expect(s.deleted.sort()).toEqual(["PAGS-AclProbe-id1", "PAGS-AclProbe-id2"]);
	});
});

describe("ensureWindowsRunnerRoot gives each probe its own script and marker (#1739)", () => {
	it("two probes on the SAME root use different scripts and different marker files, and each removes only its own script", async () => {
		const m = fakeMachine();
		const seen: Array<{ id: string; script: string; body: string; others: string[] }> = [];
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		let arrived = 0;
		const ids = ["aaaa", "bbbb"];
		const run = (id: string) =>
			ensureWindowsRunnerRoot(
				{
					...m,
					newProbeId: () => id,
					probeAs: async (_identity, script, probeId) => {
						seen.push({ id: probeId ?? "", script, body: m.files.get(script) ?? "", others: [...m.files.keys()].filter((f) => f.includes(".acl-probe-") && f !== script) });
						// Both scripts exist at the same time before either finishes.
						if (++arrived === ids.length) release();
						await gate;
						return 0;
					},
				},
				{ folder: "proappstore-online" },
			);
		await Promise.all(ids.map(run));
		const [a, b] = seen.sort((x, y) => x.id.localeCompare(y.id));
		expect(a.script).toBe(`${ROOT}\\${probeScriptName("aaaa")}`);
		expect(b.script).toBe(`${ROOT}\\${probeScriptName("bbbb")}`);
		expect(a.script).not.toBe(b.script);
		expect(a.body).toContain(`${ROOT}\\_work\\.acl-probe-aaaa`);
		expect(b.body).toContain(`${ROOT}\\_work\\.acl-probe-bbbb`);
		expect(a.body).not.toContain("acl-probe-bbbb");
		expect(m.files.has(a.script)).toBe(false);
		expect(m.files.has(b.script)).toBe(false);
	});

	it("a probe that throws removes its own script and leaves another run's script alone", async () => {
		const m = fakeMachine();
		const other = `${ROOT}\\${probeScriptName("zzzz")}`;
		m.files.set(other, "another run's probe");
		await expect(
			ensureWindowsRunnerRoot(
				{
					...m,
					newProbeId: () => "aaaa",
					probeAs: async () => {
						throw new Error("cancelled");
					},
				},
				{ folder: "proappstore-online" },
			),
		).rejects.toThrow(/cancelled/);
		expect(m.files.has(`${ROOT}\\${probeScriptName("aaaa")}`)).toBe(false);
		expect(m.files.get(other)).toBe("another run's probe");
	});

	it("still fails closed: a probe that cannot read the root, or can read the profile, is not an install", async () => {
		for (const exit of [2, 3, null]) {
			const m = fakeMachine();
			m.probeExit.value = exit;
			await expect(ensureWindowsRunnerRoot(m, { folder: "proappstore-online" })).rejects.toThrow(/Effective-access check/);
		}
	});
});

describe("reading the task's result (#1737)", () => {
	it("the CSV HEADER says 'Running' too: only the data row's status decides, so a finished task is read at once", async () => {
		expect(CSV_HEADER).toMatch(/Still Running/);
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { exit: 0 } });
		const probe = scheduledTaskProbe(s.exec, yieldTurn);
		expect(await probe(NETWORK_SERVICE, `${ROOT}\\x.cmd`, "aaaa")).toEqual({ kind: "completed", code: 0 });
		expect(s.calls.filter((c) => c[1] === "/Query")).toHaveLength(1);
	});

	it("reads the Status cell of the data row, not the text of the output", () => {
		expect(parseTaskStatus(csvRow("t", "Ready", 0))).toBe("Ready");
		expect(parseTaskStatus(csvRow("t", "Running", 267009))).toBe("Running");
		expect(parseTaskStatus("")).toBeNull();
		expect(parseTaskStatus('"A","B"\r\n"1","2"')).toBeNull();
	});

	it("a delayed start (still 'not yet run', 267011) is waited for, and then its real result is used", async () => {
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { notYetRunPolls: 3, exit: 3 } });
		const probe = scheduledTaskProbe(s.exec, yieldTurn);
		expect(await probe(NETWORK_SERVICE, `${ROOT}\\x.cmd`, "aaaa")).toEqual({ kind: "completed", code: 3 });
		expect(s.calls.filter((c) => c[1] === "/Query")).toHaveLength(4);
	});

	it("a task that runs for a while is waited for, then its exit code is returned", async () => {
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { runningPolls: 5, exit: 2 } });
		const probe = scheduledTaskProbe(s.exec, yieldTurn);
		expect(await probe(NETWORK_SERVICE, `${ROOT}\\x.cmd`, "aaaa")).toEqual({ kind: "completed", code: 2 });
	});

	it("a task that never finishes is a timeout naming its last state — never a result — and is still deleted", async () => {
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { runningPolls: 1000 } });
		const probe = scheduledTaskProbe(s.exec, yieldTurn);
		const exit = await probe(NETWORK_SERVICE, `${ROOT}\\x.cmd`, "aaaa");
		expect(exit).toMatchObject({ kind: "timeout", lastState: "Running" });
		expect(interpretProbeOutcome(exit).ok).toBe(false);
		expect(s.calls.filter((c) => c[1] === "/Query")).toHaveLength(30);
		expect(s.tasks.size).toBe(0);
	});

	it("an unreadable query (no Last Result column) is reported as unreadable, never a pass", async () => {
		const probe = scheduledTaskProbe(async (_f, a) => ({ stdout: a[0] === "/Query" ? '"TaskName","Status"\r\n"x","Ready"\r\n' : "", stderr: "" }), yieldTurn);
		const exit = await probe(NETWORK_SERVICE, `${ROOT}\\x.cmd`, "aaaa");
		expect(exit).toMatchObject({ kind: "unreadable" });
		expect(interpretProbeOutcome(exit).ok).toBe(false);
	});
});

describe("isRetiredArchive (#1738)", () => {
	it("is true only for `<folder>.stale-<8 digits>`, in any case", () => {
		for (const f of ["proappstore-online.stale-20261105", "HeartFull-online.stale-20261105", "x.STALE-19990101", "owner--repo.stale-20260101"]) expect(isRetiredArchive(f), f).toBe(true);
		for (const f of ["proappstore-online", "owner--repo", "o.stale-2026110", "o.stale-202611055", "o.stale-2026110x", "o-stale-20261105", "stale-20261105", "o.stale-20261105.bak", ""]) expect(isRetiredArchive(f), f).toBe(false);
	});
});

// ── Typed probe outcomes (#1737) ─────────────────────────────────────────────────────────────────
//
// Invariant: a probe says WHAT happened — the task never started, it is still going, it ended with a result, or its result could not be
// read — and only a completed run with exit code 0 proves access. Every other outcome makes `ensureWindowsRunnerRoot` throw.

const LOCALISED_HEADER = CSV_HEADER.replace('"Status"', '"Statut"').replace('"Last Result"', '"Dernier résultat"');
const withHeader = (header: string, task: string, status: string, last: number | string) => csvRow(task, status, last).replace(CSV_HEADER, header);

/** `ensureWindowsRunnerRoot` over the fake scheduler, as the real install runs it. */
const ensureVia = (s: ReturnType<typeof fakeScheduler>) => {
	const m = fakeMachine();
	return ensureWindowsRunnerRoot({ ...m, newProbeId: () => "aaaa", probeAs: scheduledTaskProbe(s.exec, yieldTurn) }, { folder: "proappstore-online" });
};

describe("what the access probe reports (#1737)", () => {
	it("LAUNCH FAILURE at /Create: says it never started, names the step and the schtasks error, and deletes nothing", async () => {
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { createFails: true } });
		const out = await scheduledTaskProbe(s.exec, yieldTurn)(NETWORK_SERVICE, `${ROOT}\\x.cmd`, "aaaa");
		expect(out).toEqual({ kind: "launch_failed", step: "create", message: "ERROR: Access is denied." });
		expect(s.calls.some((c) => c[1] === "/Delete")).toBe(false);
		expect(s.tasks.size).toBe(0);
		await expect(ensureVia(s)).rejects.toThrow(/could not start \(step: create\): ERROR: Access is denied\./);
	});

	it("LAUNCH FAILURE at /Run: the task was created, so it is deleted — and only it", async () => {
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { runFails: true } });
		s.tasks.set("PAGS-AclProbe-other", { script: "not mine", polls: 0 });
		const out = await scheduledTaskProbe(s.exec, yieldTurn)(NETWORK_SERVICE, `${ROOT}\\x.cmd`, "aaaa");
		expect(out).toMatchObject({ kind: "launch_failed", step: "run" });
		expect(s.deleted).toEqual(["PAGS-AclProbe-aaaa"]);
		expect([...s.tasks.keys()]).toEqual(["PAGS-AclProbe-other"]);
	});

	it("IN PROGRESS, then success: waits through Running, reads the result once it ends, and the install goes ahead", async () => {
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { runningPolls: 4, exit: 0 } });
		const out = await scheduledTaskProbe(s.exec, yieldTurn)(NETWORK_SERVICE, `${ROOT}\\x.cmd`, "aaaa");
		expect(out).toEqual({ kind: "completed", code: 0 });
		expect(s.calls.filter((c) => c[1] === "/Query")).toHaveLength(5);
		expect(s.tasks.size).toBe(0);
		expect((await ensureVia(fakeScheduler({ "PAGS-AclProbe-aaaa": { runningPolls: 2, exit: 0 } }))).verified).toBe("effective");
	});

	it("CLEAR FAILURE, exit 2: the service cannot use its own root — the install is refused with that sentence", async () => {
		await expect(ensureVia(fakeScheduler({ "PAGS-AclProbe-aaaa": { exit: 2 } }))).rejects.toThrow(/cannot list the runner root or write to its _work folder/);
	});

	it("CLEAR FAILURE, exit 3: the service CAN read the user profile — the install is refused", async () => {
		await expect(ensureVia(fakeScheduler({ "PAGS-AclProbe-aaaa": { exit: 3 } }))).rejects.toThrow(/CAN read the user profile/);
	});

	it("COMPLETED NON-ZERO: an unexpected result is reported as a result, in decimal and hex, and is not access", async () => {
		await expect(ensureVia(fakeScheduler({ "PAGS-AclProbe-aaaa": { exit: 1 } }))).rejects.toThrow(/completed with result 1 \(0x1\); access was not proved/);
		// An HRESULT-sized code (access denied launching the script) keeps its hex form.
		expect(interpretProbeOutcome({ kind: "completed", code: 2147942405 }).detail).toContain("(0x80070005)");
	});

	it("TIMEOUT: still Running past the poll limit — says so, names the last state, and the task is still deleted", async () => {
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { runningPolls: 1000 } });
		await expect(ensureVia(s)).rejects.toThrow(/timed out; task was last seen as: Running/);
		expect(s.tasks.size).toBe(0);
		expect(s.calls.filter((c) => c[1] === "/Query")).toHaveLength(30);
		// A task that never even began shows that, not "Running".
		const idle = fakeScheduler({ "PAGS-AclProbe-aaaa": { notYetRunPolls: 1000 } });
		await expect(ensureVia(idle)).rejects.toThrow(/last seen as: Ready \(not yet run\)/);
	});

	it("UNREADABLE, row too short: the Last Result cell is missing — reported as unreadable, with the reason", async () => {
		const csv = `${CSV_HEADER}\r\n"PC","\\t","N/A","Ready","x"\r\n`;
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { csv } });
		await expect(ensureVia(s)).rejects.toThrow(/result could not be read: the task row has only 5 cells/);
		expect(s.tasks.size).toBe(0);
	});

	it("UNREADABLE, empty result: an empty Last Result cell is not a result", async () => {
		await expect(ensureVia(fakeScheduler({ "PAGS-AclProbe-aaaa": { csv: csvRow("t", "Ready", "") } }))).rejects.toThrow(/the Last Result cell is empty/);
		await expect(ensureVia(fakeScheduler({ "PAGS-AclProbe-aaaa": { csv: csvRow("t", "Ready", "N/A") } }))).rejects.toThrow(/the Last Result cell is "N\/A", not a number/);
	});

	it("UNREADABLE, query itself fails: reported as unreadable (the task is not there to read), not as a result", async () => {
		const s = fakeScheduler({ "PAGS-AclProbe-aaaa": { queryThrows: true } });
		await expect(ensureVia(s)).rejects.toThrow(/result could not be read: could not query the task/);
		expect(s.deleted).toEqual(["PAGS-AclProbe-aaaa"]);
	});

	it("LOCALISED headers, same cell count: Status and Last Result are read by position, so the real result is used", async () => {
		const csv = withHeader(LOCALISED_HEADER, "t", "Ready", 3);
		expect(csv).not.toContain('"Last Result"');
		expect(parseTaskRow(csv)).toEqual({ ok: true, status: "Ready", lastResult: 3 });
		await expect(ensureVia(fakeScheduler({ "PAGS-AclProbe-aaaa": { csv } }))).rejects.toThrow(/CAN read the user profile/);
		expect((await ensureVia(fakeScheduler({ "PAGS-AclProbe-aaaa": { csv: withHeader(LOCALISED_HEADER, "t", "Ready", 0) } }))).verified).toBe("effective");
	});

	it("LOCALISED headers, cell count mismatch (or a layout it does not know): refused as unreadable, never guessed", async () => {
		const short = CSV_HEADER.replace('"Author",', "").replace('"Last Result"', '"Dernier résultat"').replace('"Status"', '"Statut"');
		const csv = csvRow("t", "Ready", 0).replace(CSV_HEADER, short);
		expect(parseTaskRow(csv)).toMatchObject({ ok: false, why: expect.stringMatching(/column count mismatch/) });
		await expect(ensureVia(fakeScheduler({ "PAGS-AclProbe-aaaa": { csv } }))).rejects.toThrow(/column count mismatch/);
		expect(parseTaskRow('"A","B","C"\r\n"1","2","0"')).toMatchObject({ ok: false, why: expect.stringMatching(/unrecognised column layout \(3 columns/) });
	});

	it("success needs exit code 0 AND a readable result: no other outcome is ever ok", () => {
		const outcomes = [
			{ kind: "completed", code: 1 },
			{ kind: "completed", code: 2 },
			{ kind: "completed", code: 3 },
			{ kind: "completed", code: 267011 },
			{ kind: "timeout", lastState: "Running" },
			{ kind: "unreadable", why: "x" },
			{ kind: "launch_failed", step: "create", message: "x" },
		] as const;
		for (const o of outcomes) expect(interpretProbeOutcome(o).ok, JSON.stringify(o)).toBe(false);
		expect(interpretProbeOutcome({ kind: "completed", code: 0 }).ok).toBe(true);
		// An older caller's bare numbers still read as they did.
		expect(interpretProbeOutcome(0).ok).toBe(true);
		expect(interpretProbeOutcome(null).ok).toBe(false);
	});
});

// ── The real Task Scheduler, opt-in (#1737) ──────────────────────────────────────────────────────
//
// The fake scheduler proves the logic; only the real `schtasks` proves its CSV. This runs two uniquely named tasks as the CURRENT USER
// (never NETWORK SERVICE, never `PAGS-AclProbe-*`), reads them through the same `awaitTaskOutcome` the install uses, and deletes them.
// Off by default: `PAGS_LIVE_SCHTASKS=1 npx vitest run --project integration packages/browser-runner/src/coding/windows-runner-root.test.ts`.
const LIVE = process.platform === "win32" && process.env.PAGS_LIVE_SCHTASKS === "1";
const liveExec = (file: string, args: string[]): Promise<{ stdout: string; stderr: string }> =>
	new Promise((resolve, reject) => {
		execFile(file, args, { encoding: "utf8", windowsHide: true }, (err, stdout, stderr) => (err ? reject(new Error(`${file} ${args[0]} failed: ${(stderr || stdout || err.message).trim()}`)) : resolve({ stdout, stderr })));
	});

describe.skipIf(!LIVE)("the real Task Scheduler, as the current user (#1737)", () => {
	/**
	 * A one-shot task of its own as the CURRENT USER, registered with an S4U logon so it starts without an interactive session or a password
	 * (this shell, like the service, runs in session 0: an "Interactive only" task never starts there and sits at `Ready` / 267011).
	 */
	const register = (name: string, command: string) =>
		liveExec("powershell", [
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			`$a = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c ${command}'; $p = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Limited; Register-ScheduledTask -TaskName '${name}' -Action $a -Principal $p | Out-Null`,
		]);
	const cases = [
		{ label: "exits 0 at once", command: "exit 0", code: 0 },
		{ label: "exits 3 at once", command: "exit 3", code: 3 },
		{ label: "runs for a few seconds, then exits 3 (the Running state is real)", command: "ping -n 4 127.0.0.1 >nul & exit 3", code: 3 },
	];
	for (const c of cases) {
		it(`a one-shot task that ${c.label} is read as completed ${c.code}, from the real /V CSV, and is deleted`, async () => {
			const name = `PAGS-AccessTest-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
			let created = false;
			try {
				await register(name, c.command);
				created = true;
				await liveExec("schtasks", ["/Run", "/TN", name]);
				const outcome = await awaitTaskOutcome(liveExec, (ms) => new Promise((r) => setTimeout(r, ms)), name, 30);
				expect(outcome).toEqual({ kind: "completed", code: c.code });
				// The shape the positional fallback relies on, on this Windows.
				const csv = (await liveExec("schtasks", ["/Query", "/TN", name, "/V", "/FO", "CSV"])).stdout;
				const head = csv.split(/\r?\n/)[0].match(/"((?:[^"]|"")*)"/g) ?? [];
				expect(head).toHaveLength(28);
				expect(head[3]).toBe('"Status"');
				expect(head[6]).toBe('"Last Result"');
			} finally {
				if (created) await liveExec("schtasks", ["/Delete", "/F", "/TN", name]).catch(() => undefined);
			}
			await expect(liveExec("schtasks", ["/Query", "/TN", name])).rejects.toThrow();
		}, 90_000);
	}
});
