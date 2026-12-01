/**
 * #1209 — the macOS Actions system-service LIFECYCLE: adoption, deferral, duplicate refusal, the no-op repeat, drift, rollback and removal.
 *
 * `actions-service.test.ts` covers the helpers (plist content, inventory classification, preflight, process inventory). The two functions the
 * issue's acceptance list is actually about — `installMacActionsService` and `removeMacActionsService` — call `sudo`, `launchctl`, the filesystem
 * and `os.userInfo` directly, so they had no tests at all. This runs the REAL functions against a simulated macOS: an in-memory filesystem, a
 * launchd registry and a process table behind module mocks. Every action is recorded IN ORDER, so the tests can assert sequencing (the old
 * listener is stopped before the new one starts; there are never two listeners at once), not only end state.
 *
 * What it is not: a real launchd. It cannot prove a pre-login reboot (that acceptance is a person on a Mac, tracked under #1368), and `sudo`
 * approval is simulated. `node:path` is pinned to its posix flavour because this code builds macOS paths, so the tests run the same on any host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sim = vi.hoisted(() => {
	type Proc = { pid: number; name: string; cwd: string; unit: string | null };
	const s = {
		files: new Map<string, string>(),
		dirs: new Set<string>(),
		plists: new Map<string, { Label: string; WorkingDirectory?: string; ProgramArguments: string[] }>(),
		loaded: new Set<string>(),
		procs: [] as Proc[],
		log: [] as string[],
		calls: [] as string[],
		fail: new Set<string>(),
		maxListeners: 0,
		workerPgreps: 0,
		workerAppearsAtPgrep: 0,
		nextPid: 4000,
		reset() {
			s.files.clear(); s.dirs.clear(); s.plists.clear(); s.loaded.clear(); s.procs.length = 0; s.log.length = 0; s.calls.length = 0; s.fail.clear();
			s.maxListeners = 0; s.workerPgreps = 0; s.workerAppearsAtPgrep = 0; s.nextPid = 4000;
		},
		listeners: () => s.procs.filter((p) => p.name === "Runner.Listener").length,
		spawn(file: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
			s.calls.push([file, ...args].join(" "));
			const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
			const no = (status = 1) => ({ status, stdout: "", stderr: "" });
			const labelOf = (path: string) => path.split("/").pop()?.replace(/\.plist$/, "") ?? "";
			if (file === "pgrep") {
				const name = args[1];
				if (name === "Runner.Worker") {
					s.workerPgreps += 1;
					if (s.workerAppearsAtPgrep && s.workerPgreps === s.workerAppearsAtPgrep) s.procs.push({ pid: s.nextPid++, name: "Runner.Worker", cwd: [...s.dirs].find((d) => d.endsWith("/proappstore-online")) ?? "", unit: null });
				}
				const pids = s.procs.filter((p) => p.name === name).map((p) => p.pid);
				return pids.length ? ok(pids.join("\n")) : no(1);
			}
			if (file === "lsof") {
				const proc = s.procs.find((p) => String(p.pid) === args[2]);
				return proc ? ok(`p${proc.pid}\nfcwd\nn${proc.cwd}\n`) : no(1);
			}
			if (file === "plutil") {
				const plist = s.plists.get(args[4]);
				return plist ? ok(JSON.stringify(plist)) : no(1);
			}
			if (file === "/usr/bin/env") return s.fail.has("preflight") ? no(1) : ok();
			const launchctl = (a: string[]) => {
				if (a[0] === "print") return s.loaded.has(a[1]) ? ok() : no(1);
				if (a[0] === "bootout") {
					s.loaded.delete(a[1]);
					for (let i = s.procs.length - 1; i >= 0; i--) if (s.procs[i].unit === a[1]) s.procs.splice(i, 1);
					s.log.push(`stop ${a[1]}`);
					return ok();
				}
				if (a[0] === "bootstrap") {
					const plist = s.plists.get(a[2]);
					const key = `${a[1]}/${plist?.Label ?? labelOf(a[2])}`;
					if (s.fail.has(`bootstrap:${key}`)) return no(1);
					s.log.push(`start ${key}`);
					if (s.fail.has(`noload:${key}`)) return ok(); // launchctl said yes, but the unit never loaded
					s.loaded.add(key);
					const cwd = plist?.WorkingDirectory ?? "";
					const pid = s.nextPid++;
					s.procs.push({ pid, name: "Runner.Listener", cwd, unit: key });
					s.maxListeners = Math.max(s.maxListeners, s.listeners());
					if (key.includes("online.proagentstore.actions.")) {
						const now = Date.now();
						s.files.set(`${cwd}/.pags-supervisor/status.json`, JSON.stringify({ version: 1, runnerDir: cwd, health: "ready", supervisorPid: pid + 1, listenerPid: pid, lastRestartAt: now, lastReadyAt: now, updatedAt: now }));
					}
					return ok();
				}
				return no(1);
			};
			if (file === "launchctl") return launchctl(args);
			if (file === "sudo" && args[0] === "launchctl") return launchctl(args.slice(1));
			if (file === "sudo" && args[0] === "install") {
				const src = args[args.length - 2];
				const dst = args[args.length - 1];
				if (s.fail.has("sudo-install")) return no(1);
				const text = s.files.get(src) ?? "";
				s.files.set(dst, text);
				const first = (re: RegExp) => re.exec(text)?.[1] ?? "";
				const programArguments = [...(/<key>ProgramArguments<\/key><array>(.*?)<\/array>/s.exec(text)?.[1] ?? "").matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1]);
				s.plists.set(dst, { Label: first(/<key>Label<\/key><string>([^<]*)<\/string>/), WorkingDirectory: first(/<key>WorkingDirectory<\/key><string>([^<]*)<\/string>/), ProgramArguments: programArguments });
				s.log.push(`install ${dst}`);
				return ok();
			}
			if (file === "sudo" && args[0] === "rm") {
				const path = args[args.length - 1];
				if (s.fail.has(`rm:${path}`)) return no(1);
				s.files.delete(path); s.plists.delete(path);
				s.log.push(`sudo-rm ${path}`);
				return ok();
			}
			return no(1);
		},
	};
	return s;
});

vi.mock("node:child_process", () => ({ spawnSync: (file: string, args: string[] = []) => sim.spawn(file, args) }));
vi.mock("node:os", () => ({ userInfo: () => ({ username: "owner" }) }));
vi.mock("node:path", async () => ({ ...(await vi.importActual<typeof import("node:path")>("node:path")).posix }));
vi.mock("node:fs", () => ({
	existsSync: (p: string) => sim.files.has(p) || sim.dirs.has(p),
	readFileSync: (p: string, enc?: string) => {
		const v = sim.files.get(p);
		if (v === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
		return enc ? v : Buffer.from(v);
	},
	writeFileSync: (p: string, data: string | Buffer) => void sim.files.set(p, String(data)),
	mkdirSync: (p: string) => void sim.dirs.add(p),
	rmSync: (p: string) => { sim.files.delete(p); sim.plists.delete(p); sim.log.push(`rm ${p}`); },
	readdirSync: (root: string) => [...sim.files.keys()].filter((f) => f.startsWith(`${root}/`) && !f.slice(root.length + 1).includes("/")).map((f) => f.slice(root.length + 1)),
}));

import { actionsServiceContent, actionsServiceLabel, actionsServicePlist, installMacActionsService, removeMacActionsService } from "./actions-service.js";
import type { ServiceContext } from "./service-install.js";

const dir = "/Users/former/.proagentstore/actions-runner/proappstore-online";
const ctx: ServiceContext = { platform: "darwin", home: "/Users/former", user: "owner", uid: 501, nodePath: "/old/nvm/node", script: "/opt/homebrew/lib/node_modules/@proagentstore/cli/dist/bootstrap.js", configDir: "/Users/former/.config/proagentstore", pathEnv: "/opt/homebrew/bin:/usr/bin" };
const target = actionsServicePlist(dir);
const label = actionsServiceLabel(dir);
const owned = `system/${label}`;
const legacyLabel = "actions.runner.proappstore-online.pags-tiny-laptop";
const agentPath = `/Users/former/Library/LaunchAgents/${legacyLabel}.plist`;
const daemonPath = `/Library/LaunchDaemons/${legacyLabel}.plist`;
const RUNNER = JSON.stringify({ agentName: "pags-tiny-laptop", gitHubUrl: "https://github.com/proappstore-online" });

/** A configured runner with no service yet: `.runner` + `.credentials` on disk, the bootstrap present, nothing loaded. */
function configuredRunner() {
	for (const d of [dir, "/Library/LaunchDaemons", "/Users/former/Library/LaunchAgents"]) sim.dirs.add(d);
	sim.files.set(`${dir}/.runner`, RUNNER);
	sim.files.set(`${dir}/.credentials`, "credentials-do-not-touch");
	sim.files.set(ctx.script, "// the durable bootstrap");
}
type Prior = "agent" | "daemon";
/** The runner's existing service: GitHub's own user LaunchAgent, or an administrator-installed system LaunchDaemon (tiny/pink). */
function withPrior(kind: Prior, running = true) {
	const path = kind === "agent" ? agentPath : daemonPath;
	const key = `${kind === "agent" ? "gui/501" : "system"}/${legacyLabel}`;
	sim.files.set(path, "<plist/>");
	sim.plists.set(path, { Label: legacyLabel, WorkingDirectory: dir, ProgramArguments: [`${dir}/runsvc.sh`] });
	if (running) { sim.loaded.add(key); sim.procs.push({ pid: 3001, name: "Runner.Listener", cwd: dir, unit: key }); sim.maxListeners = 1; }
	return { path, key };
}
const ranAny = (re: RegExp) => sim.calls.some((c) => re.test(c));
const stopped = () => sim.log.filter((l) => l.startsWith("stop "));
const credentialsIntact = () => { expect(sim.files.get(`${dir}/.runner`)).toBe(RUNNER); expect(sim.files.get(`${dir}/.credentials`)).toBe("credentials-do-not-touch"); };

beforeEach(() => { sim.reset(); configuredRunner(); vi.spyOn(process, "kill").mockImplementation(() => true); });
afterEach(() => vi.restoreAllMocks());

describe("installing the system service (#1209)", () => {
	it("fresh install: a root-owned plist is installed through sudo and bootstrapped, and the runner's own files are untouched", async () => {
		const out = await installMacActionsService(dir, ctx);
		expect(out.join("\n")).toMatch(new RegExp(`Installed ${owned.replace(/[.]/g, "\\.")} as owner`));
		expect(sim.files.get(target)).toBe(actionsServiceContent(dir, ctx));
		expect(ranAny(new RegExp(`^sudo install -o root -g wheel -m 644 ${dir}/\\.pags-supervisor/service\\.plist ${target}$`))).toBe(true);
		expect(ranAny(new RegExp(`^sudo launchctl bootstrap system ${target}$`))).toBe(true);
		expect(sim.loaded.has(owned)).toBe(true);
		expect(JSON.parse(sim.files.get(`${dir}/.pags-supervisor/config.json`) ?? "{}")).toEqual({ version: 1, acRecoveryEnabled: true });
		credentialsIntact(); // no second registration: nothing here reads or writes the runner's identity
		expect(sim.calls.join("\n")).not.toMatch(/token|config\.sh|svc\.sh/);
	});

	it("adopts a RUNNING user LaunchAgent: stops it first, installs the system unit, then retires the old plist — never two listeners", async () => {
		const prior = withPrior("agent");
		const out = await installMacActionsService(dir, ctx);
		const order = sim.log.filter((l) => l.startsWith("stop ") || l.startsWith("install ") || l.startsWith("start ") || l.startsWith("rm "));
		expect(order).toEqual([`stop ${prior.key}`, `install ${target}`, `start ${owned}`, `rm ${agentPath}`]);
		expect(sim.maxListeners).toBe(1);
		expect([...sim.loaded]).toEqual([owned]);
		expect(sim.files.has(agentPath)).toBe(false);
		expect(out.join("\n")).toContain("Existing .runner, .credentials, labels and work directory were retained");
		credentialsIntact();
	});

	it("adopts a RUNNING system LaunchDaemon (the tiny/pink units): bootout, install, bootstrap, then `sudo rm` of the legacy plist", async () => {
		const prior = withPrior("daemon");
		await installMacActionsService(dir, ctx);
		const order = sim.log.filter((l) => /^(stop|install|start|sudo-rm) /.test(l));
		expect(order).toEqual([`stop ${prior.key}`, `install ${target}`, `start ${owned}`, `sudo-rm ${daemonPath}`]);
		expect(sim.maxListeners).toBe(1);
		expect(sim.files.has(daemonPath)).toBe(false);
		credentialsIntact();
	});

	it("adopts an installed-but-stopped prior service without stopping anything, then retires it", async () => {
		withPrior("agent", false);
		await installMacActionsService(dir, ctx);
		expect(stopped()).toEqual([]);
		expect(sim.loaded.has(owned)).toBe(true);
		expect(sim.files.has(agentPath)).toBe(false);
	});

	it("defers while a job is running (Runner.Worker in this folder): nothing is stopped, installed or started", async () => {
		const prior = withPrior("agent");
		sim.procs.push({ pid: 5000, name: "Runner.Worker", cwd: `${dir}/_work/job`, unit: null });
		const out = await installMacActionsService(dir, ctx);
		expect(out[0]).toMatch(/^Deferred: .* has an active Runner\.Worker\. Retry after the job completes\.$/);
		expect(ranAny(/launchctl (?:bootout|bootstrap)|^sudo install|^sudo rm/)).toBe(false);
		expect(sim.loaded.has(prior.key)).toBe(true);
		expect(sim.files.has(target)).toBe(false);
	});

	it("a job in ANOTHER runner folder does not block this one", async () => {
		sim.procs.push({ pid: 5001, name: "Runner.Worker", cwd: "/Users/former/.proagentstore/actions-runner/other-org", unit: null });
		const out = await installMacActionsService(dir, ctx);
		expect(out[0]).toMatch(/^Installed system\//);
	});

	it("a Worker that starts WHILE adopting aborts before the old listener is stopped", async () => {
		const prior = withPrior("agent");
		sim.workerAppearsAtPgrep = 2; // the second Runner.Worker check, inside the transaction
		await expect(installMacActionsService(dir, ctx)).rejects.toThrow(/Runner\.Worker started during service adoption/);
		expect(stopped()).toEqual([]);
		expect(sim.loaded.has(prior.key)).toBe(true);
		expect(sim.maxListeners).toBe(1);
	});

	it("refuses ambiguous ownership (two services name this folder) before touching either", async () => {
		const a = withPrior("agent");
		const b = withPrior("daemon");
		await expect(installMacActionsService(dir, ctx)).rejects.toThrow(/Ambiguous service ownership/);
		expect(ranAny(/launchctl (?:bootout|bootstrap)|^sudo install/)).toBe(false);
		expect(sim.loaded.has(a.key) && sim.loaded.has(b.key)).toBe(true);
	});

	it("refuses an unmanaged listener (running with no service of its own) and two listeners at once", async () => {
		sim.procs.push({ pid: 6000, name: "Runner.Listener", cwd: dir, unit: null });
		await expect(installMacActionsService(dir, ctx)).rejects.toThrow(/unmanaged Runner\.Listener is active/);
		sim.procs.push({ pid: 6001, name: "Runner.Listener", cwd: dir, unit: null });
		await expect(installMacActionsService(dir, ctx)).rejects.toThrow(/Two Runner\.Listener processes are already active/);
		expect(ranAny(/launchctl (?:bootout|bootstrap)|^sudo install/)).toBe(false);
	});

	it("refuses to overwrite a plist at the target that is not the PAGS service for this runner", async () => {
		sim.files.set(target, "<plist>someone else's</plist>");
		sim.plists.set(target, { Label: "com.example.other", WorkingDirectory: "/elsewhere", ProgramArguments: ["/bin/other"] });
		await expect(installMacActionsService(dir, ctx)).rejects.toThrow(/already exists but is not the PAGS service for this runner; refusing to overwrite it/);
		expect(sim.files.get(target)).toBe("<plist>someone else's</plist>");
		expect(ranAny(/launchctl (?:bootout|bootstrap)|^sudo install|^sudo rm/)).toBe(false);
	});

	it("stops before anything else when the launch preflight fails (the old service is never touched)", async () => {
		const prior = withPrior("agent");
		sim.fail.add("preflight");
		await expect(installMacActionsService(dir, ctx)).rejects.toThrow(/could not run the installed PAGS bootstrap/);
		expect(stopped()).toEqual([]);
		expect(sim.loaded.has(prior.key)).toBe(true);
	});

	it("repeated setup on an already-installed, ready service is a no-op: nothing stopped, reinstalled or restarted", async () => {
		await installMacActionsService(dir, ctx); // first install
		sim.calls.length = 0; sim.log.length = 0;
		const out = await installMacActionsService(dir, ctx); // the same request again
		expect(out[0]).toBe(`Already installed and currently ready: ${owned}; configuration and runner credentials retained.`);
		expect(ranAny(/launchctl (?:bootout|bootstrap)|^sudo install|^sudo rm/)).toBe(false);
		expect(sim.log).toEqual([]);
		expect(sim.maxListeners).toBe(1);
		credentialsIntact();
	});

	it("repeated setup RECONCILES drift: an owned plist with stale content is replaced, not skipped", async () => {
		await installMacActionsService(dir, ctx);
		sim.files.set(target, actionsServiceContent(dir, { ...ctx, script: "/old/location/dist/bootstrap.js" })); // e.g. the CLI moved
		sim.log.length = 0;
		const out = await installMacActionsService(dir, ctx);
		expect(out[0]).toMatch(/^Installed system\//);
		expect(sim.files.get(target)).toBe(actionsServiceContent(dir, ctx));
		expect(sim.log.filter((l) => /^(stop|install|start) /.test(l))).toEqual([`stop ${owned}`, `install ${target}`, `start ${owned}`]);
		expect(sim.maxListeners).toBe(1);
		credentialsIntact();
	});
});

describe("rolling back a failed adoption (#1209)", () => {
	it("when the new unit never loads, the old LaunchAgent is running again, the new plist is gone, and the credentials are untouched", async () => {
		const prior = withPrior("agent");
		sim.fail.add(`noload:${owned}`);
		await expect(installMacActionsService(dir, ctx)).rejects.toThrow(/did not load after bootstrap/);
		expect(sim.loaded.has(prior.key)).toBe(true); // restored
		expect(sim.loaded.has(owned)).toBe(false);
		expect(sim.files.has(target)).toBe(false); // the half-installed unit is removed
		expect(sim.files.has(agentPath)).toBe(true); // the old plist was never retired
		expect(sim.listeners()).toBe(1);
		expect(sim.maxListeners).toBe(1); // restored only after the failed unit was confirmed stopped
		credentialsIntact();
	});

	it("when administrator approval is refused (sudo install fails), the old service that was stopped is restarted and nothing new is loaded", async () => {
		const prior = withPrior("agent");
		sim.fail.add("sudo-install");
		await expect(installMacActionsService(dir, ctx)).rejects.toThrow(/Administrator approval or plist installation failed/);
		expect(sim.log.filter((l) => /^(stop|start) /.test(l))).toEqual([`stop ${prior.key}`, `start ${prior.key}`]);
		expect(sim.loaded.has(prior.key)).toBe(true);
		expect(sim.loaded.has(owned)).toBe(false);
		expect(sim.maxListeners).toBe(1);
		credentialsIntact();
	});

	it("restores an administrator-installed LaunchDaemon the same way", async () => {
		const prior = withPrior("daemon");
		sim.fail.add(`noload:${owned}`);
		await expect(installMacActionsService(dir, ctx)).rejects.toThrow(/did not load after bootstrap/);
		expect(sim.loaded.has(prior.key)).toBe(true);
		expect(sim.files.has(daemonPath)).toBe(true);
		expect(sim.maxListeners).toBe(1);
	});

	it("when the old service CANNOT be restarted, the error says the rollback is incomplete and names what to inspect", async () => {
		const prior = withPrior("agent");
		sim.fail.add(`noload:${owned}`);
		sim.fail.add(`bootstrap:${prior.key}`);
		const failure = await installMacActionsService(dir, ctx).then(() => "", (e: Error) => e.message);
		expect(failure).toMatch(/did not load after bootstrap/);
		expect(failure).toMatch(/rollback incomplete: could not safely restart gui\/501\//);
		expect(failure).toMatch(/Inspect both service units locally\./);
		expect(sim.loaded.size).toBe(0); // reported truthfully: nothing is running, and nothing claims to be
	});

	it("a failure restores a replaced owned unit's previous content instead of leaving the new one", async () => {
		await installMacActionsService(dir, ctx);
		const before = actionsServiceContent(dir, { ...ctx, script: "/old/location/dist/bootstrap.js" });
		sim.files.set(target, before);
		sim.plists.set(target, { Label: label, WorkingDirectory: dir, ProgramArguments: ["/usr/bin/env", "node", "/old/location/dist/bootstrap.js", "actions", "supervise", "--dir", dir] });
		sim.fail.add(`noload:${owned}`);
		await expect(installMacActionsService(dir, ctx)).rejects.toThrow(/did not load after bootstrap/);
		expect(sim.files.get(target)).toBe(before);
	});
});

describe("refusing to act outside what it owns (#1209)", () => {
	it.each([
		["not macOS", { ...ctx, platform: "linux" as const }, dir, /macOS only/],
		["a runner outside ~/.proagentstore/actions-runner", ctx, "/Users/former/other/proappstore-online", /must name one managed runner/],
		["running as root", { ...ctx, user: "root" }, dir, /Run as the runner owner|without sudo/],
	])("%s: refuses before running any command", async (_name, c, d, message) => {
		await expect(installMacActionsService(d, c)).rejects.toThrow(message);
		await expect(removeMacActionsService(d, c)).rejects.toThrow(message);
		expect(sim.calls).toEqual([]);
	});

	it("a folder with no .credentials is not a configured runner", async () => {
		sim.files.delete(`${dir}/.credentials`);
		await expect(installMacActionsService(dir, ctx)).rejects.toThrow(/no \.runner and \.credentials pair/);
		expect(sim.calls).toEqual([]);
	});

	it("a .runner whose scope does not match the folder is refused (no servicing someone else's registration)", async () => {
		sim.files.set(`${dir}/.runner`, JSON.stringify({ agentName: "x", gitHubUrl: "https://github.com/another-org" }));
		await expect(installMacActionsService(dir, ctx)).rejects.toThrow(/scope or name does not match this managed directory/);
		expect(sim.calls).toEqual([]);
	});
});

describe("removing the system service (#1209)", () => {
	it("removes only the generated unit and local supervisor state, leaves the credentials, and writes the approval receipt — it never deregisters", async () => {
		await installMacActionsService(dir, ctx);
		sim.files.set(`${dir}/.pags-supervisor/recover.json`, "{}");
		sim.calls.length = 0; sim.log.length = 0;
		const out = await removeMacActionsService(dir, ctx);
		expect(out[0]).toMatch(new RegExp(`^Stopped and removed ${owned.replace(/[.]/g, "\\.")}\\. Runner credentials remain`));
		expect(sim.log.filter((l) => /^(stop|sudo-rm) /.test(l))).toEqual([`stop ${owned}`, `sudo-rm ${target}`]);
		for (const f of ["service.plist", "config.json", "status.json", "recover.json"]) expect(sim.files.has(`${dir}/.pags-supervisor/${f}`)).toBe(false);
		expect(JSON.parse(sim.files.get(`${dir}/.pags-supervisor/removal-approved.json`) ?? "{}")).toMatchObject({ name: "pags-tiny-laptop", url: "https://github.com/proappstore-online" });
		credentialsIntact();
		expect(sim.calls.join("\n")).not.toMatch(/config\.sh|remove|token/);
	});

	it("refuses a legacy (not PAGS-generated) service before stopping or deleting anything", async () => {
		const prior = withPrior("daemon");
		await expect(removeMacActionsService(dir, ctx)).rejects.toThrow(/not a PAGS-generated Actions service/);
		expect(stopped()).toEqual([]);
		expect(sim.files.has(daemonPath)).toBe(true);
		expect(sim.loaded.has(prior.key)).toBe(true);
	});

	it("defers while a job is running", async () => {
		await installMacActionsService(dir, ctx);
		sim.procs.push({ pid: 7000, name: "Runner.Worker", cwd: dir, unit: null });
		sim.calls.length = 0; sim.log.length = 0;
		const out = await removeMacActionsService(dir, ctx);
		expect(out[0]).toMatch(/^Deferred: .* has an active Runner\.Worker/);
		expect(ranAny(/launchctl bootout|^sudo rm/)).toBe(false);
		expect(sim.loaded.has(owned)).toBe(true);
	});

	it("if the plist cannot be deleted, the service that was stopped is started again and the runner stays configured", async () => {
		await installMacActionsService(dir, ctx);
		sim.fail.add(`rm:${target}`);
		sim.log.length = 0;
		await expect(removeMacActionsService(dir, ctx)).rejects.toThrow(/Could not remove .*; the runner remains configured\./);
		expect(sim.log.filter((l) => /^(stop|start) /.test(l))).toEqual([`stop ${owned}`, `start ${owned}`]);
		expect(sim.loaded.has(owned)).toBe(true);
		expect(sim.files.has(`${dir}/.pags-supervisor/removal-approved.json`)).toBe(false); // deregistration is not approved on a failed removal
		credentialsIntact();
	});

	it("with no service at all it still records the receipt and says there was nothing to remove", async () => {
		const out = await removeMacActionsService(dir, ctx);
		expect(out[0]).toMatch(/^Stopped and removed no existing service\./);
		expect(sim.files.has(`${dir}/.pags-supervisor/removal-approved.json`)).toBe(true);
	});
});
